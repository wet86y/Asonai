"""会话内窗口登记：图文连接与框选窗口分别持有代次。"""
import asyncio
from dataclasses import dataclass
import logging
import math
from time import monotonic

from ..agent.display_decision import DisplayDecision
from ..core.events import event
from ..devices.manager import Target
from .display_images import image_reference, prepare_image

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class DisplayTarget:
    connection_id: str  # connection_id（本机实时连接标识）。
    generation: int  # generation（本机窗口交互代次）。
    binding: Target  # binding（窗口所在物理设备的固定核心与连接代次）。
    device: object = None  # device（远端认证连接快照）；本机连接为 None（无远端身份）。
    interaction_generation: int | None = None  # interaction_generation（远端交互占用代次，重选同设备也撤销旧目标）。


@dataclass
class ObservationCard:
    key: tuple  # key（观察代理、任务和委派修订）。
    target: DisplayTarget
    conversation_id: str
    turn_id: str | None
    decision: DisplayDecision
    deadline: float  # deadline（原始单调时钟到期时间）。
    delivery: int
    callback: object


class FloatingDisplaySession:
    def __init__(self, runtime):
        self.runtime = runtime
        self._target: DisplayTarget | None = None
        self._selection_target: DisplayTarget | None = None  # _selection_target（工作台或悬浮窗的框选输入归属）。
        self._delivery = 0  # _delivery（核心投递递增序号）。
        self._status = ""  # _status（最新一条投递的状态）。
        self.feedback = ""  # feedback（供下一次模型决策参考的短回执）。
        self._receipt_callback = None  # _receipt_callback（当前投递的程序结果订阅，不启动模型）。
        self._sequence = 0  # _sequence（含暂未投递观察卡的编号）。
        self._observation: ObservationCard | None = None  # 最新仍有效的观察卡。
        self._active_observation: ObservationCard | None = None  # 当前设备投递的观察归属。
        self._background = set()
        self._ready_image = None  # 只持有当前窗口尚未取走的编码图片，不写入事件历史。

    @staticmethod
    def _notify(callback, delivery, status, reason=None):
        if callback is not None:
            try:
                callback({"delivery": delivery, "status": status, "reason": reason})
            except Exception:
                log.exception("display.receipt_callback_failed")

    def _notify_receipt(self, status, reason=None):
        self._notify(self._receipt_callback, self._delivery, status, reason)
        if status in {"expired", "cleared", "rejected", "superseded"}:
            self._receipt_callback = None

    def _next_number(self):
        self._sequence += 1
        return self._sequence

    def _background_publish(self, coroutine):
        task = asyncio.create_task(coroutine)
        self._background.add(task)
        def finished(value):
            self._background.discard(value)
            if not value.cancelled() and value.exception() is not None:
                log.error("display.background_delivery_failed", exc_info=value.exception())
        task.add_done_callback(finished)

    def _discard_observation(self, status, reason=None):
        card, self._observation = self._observation, None
        if card is not None:
            if card is self._active_observation:
                self._receipt_callback = None
            self._notify(card.callback, card.delivery, status, reason)

    def _reset_observation(self, reason):
        self._ready_image = None
        self._discard_observation("superseded", reason)
        self._active_observation = None

    def revoke_observation(self, key, *, keep_visible=False):
        """撤销旧任务卡，立即失去恢复资格；清除原投递不等待下游。"""
        card = self._observation or self._active_observation
        if card is None or card.key != key:
            return
        active = card is self._active_observation
        if active and keep_visible and self._status == "visible":
            self._observation = None
            return
        if card is self._observation:
            self._discard_observation("cleared", "原观察任务已结束或变更。")
        elif active:
            self._notify_receipt("cleared", "原观察任务已结束或变更。")
        if active:
            self._background_publish(self._clear_observation(card))

    async def _clear_observation(self, card):
        if (self._active_observation is card and self._delivery == card.delivery
                and self.target() == card.target
                and self.runtime.conversation.conversation_id == card.conversation_id):
            await self._publish(card.target, None, DisplayDecision())

    async def _restore_observation(self, delivery):
        # 结束回执与恢复派发之间允许其他来源接管，旧回执不能覆盖新投递。
        if self._delivery != delivery or self._active_observation is not None:
            return
        card = self._observation
        if card is None:
            return
        if self.target() != card.target or self.runtime.conversation.conversation_id != card.conversation_id:
            self._discard_observation("superseded", "原展示目标已失效。")
            return
        if card.deadline <= monotonic():
            self._discard_observation("expired", "原观察卡已到期。")
            return
        card.delivery = self._next_number()
        await self._publish(card.target, card.turn_id, card.decision, on_receipt=card.callback,
                            observation=card)

    @property
    def delivery(self):
        """当前展示投递号，用于观察结果的条件更新。"""
        return self._delivery

    def target(self) -> DisplayTarget | None:
        return self._valid_target(self._target)

    def selection_target(self) -> DisplayTarget | None:
        """框选输入在工作台与悬浮模式都可用，继续校验原设备和交互租约。"""
        return self._valid_target(self._selection_target)

    def _valid_target(self, target: DisplayTarget | None) -> DisplayTarget | None:
        lease = self.runtime.devices.active
        if target is None:
            return None
        try:
            self.runtime.devices.check(target.binding)
        except RuntimeError:
            return None
        if target.device is None:
            return target if lease is None or self.runtime.devices.is_server(lease.device_id) else None
        device = target.device
        return target if (self.runtime.devices.connection(device.device_id) == device
                          and device.connected and lease is not None and lease.device_id == device.device_id
                          and lease.interaction_generation == target.interaction_generation
                          and lease.connection_generation == device.connection_generation
                          and lease.executor_generation == device.executor_generation) else None

    def set_mode(self, connection_id: str, payload: dict, device=None) -> bool:
        # selection_generation（框选窗口代次）独立于图文连接。旧端沿用原登记合同。
        unified = set(payload) == {"selection_generation", "generation"}
        selection = payload.get("selection_generation", payload.get("generation"))
        if type(selection) is not int or not 0 <= selection < 2**53:
            return False
        if unified:
            payload = {"enabled": True, "generation": payload["generation"]}
        if set(payload) != {"enabled", "generation"}:
            return False
        enabled, generation = payload["enabled"], payload["generation"]
        if type(enabled) is not bool or type(generation) is not int or not 0 <= generation < 2**53:
            return False
        lease = self.runtime.devices.active
        if device is not None and (not device.connected or self.runtime.devices.connection(device.device_id) != device
                or lease is None or lease.device_id != device.device_id
                or lease.connection_generation != device.connection_generation
                or lease.executor_generation != device.executor_generation):
            return False
        if device is None and lease is not None and not self.runtime.devices.is_server(lease.device_id):
            return False
        current = self._selection_target
        if (unified and self._target and self._target.connection_id == connection_id
                and self._target.generation > generation):
            return False
        if current and current.connection_id == connection_id and current.generation > selection:
            return False
        interaction = lease.interaction_generation if device is not None else None
        binding = self.runtime.devices.bind(device.device_id if device is not None else "server", purpose="task")
        target = DisplayTarget(connection_id, generation, binding, device, interaction)
        self._selection_target = DisplayTarget(connection_id, selection, binding, device, interaction)
        previous = self._target
        if enabled:
            self._target = target
        elif previous and previous.connection_id == connection_id and previous.generation <= generation:
            self._target = None
        if self._target != previous:
            self._reset_observation("展示窗口或模式已更换。")
            self._notify_receipt("superseded", "展示窗口或模式已更换。")
            self.feedback = self._status = ""
        return True

    def disconnect(self, connection_id: str) -> None:
        if self._selection_target and self._selection_target.connection_id == connection_id:
            self._selection_target = None
        if self._target and self._target.connection_id == connection_id:
            self._reset_observation("原展示连接已断开。")
            self._notify_receipt("superseded", "原展示连接已断开。")
            self._target = None
            self.feedback = self._status = ""

    async def submit(self, target: DisplayTarget, conversation_id: str, turn_id: str | None,
                     decision: DisplayDecision, *, on_receipt=None, observation_key=None) -> int | None:
        # 校验派发时冻结的连接、模式和会话，避免晚到的模型响应污染新窗口。
        if target != self.target() or conversation_id != self.runtime.conversation.conversation_id:
            return
        if decision.error:
            self.feedback = decision.error
            return
        if observation_key is not None:
            if not decision.content:
                card = self._observation
                if card is not None and card.key == observation_key:
                    self.revoke_observation(observation_key)
                number = self._next_number()
                self._notify(on_receipt, number, "cleared")
                return number
            self._discard_observation("superseded", "已有更新的观察卡。")
            card = self._observation = ObservationCard(
                observation_key, target, conversation_id, turn_id, decision,
                monotonic() + decision.duration_seconds, self._next_number(), on_receipt)
            if self._active_observation is None and self._status in {"pending", "visible"}:
                self._notify(on_receipt, card.delivery, "deferred", "临时提示正在展示，保留最新观察卡。")
                return card.delivery
            return await self._publish(target, turn_id, decision, on_receipt=on_receipt, observation=card)
        if not decision.content:
            self._discard_observation("cleared", "其他来源已清除展示。")
        return await self._publish(target, turn_id, decision, on_receipt=on_receipt)

    async def clear(self) -> None:
        self._discard_observation("cleared", "展示已清除。")
        if self._target is not None:
            await self._publish(self._target, None, DisplayDecision())

    async def _publish(self, target: DisplayTarget, turn_id: str | None, decision: DisplayDecision, *, on_receipt=None,
                       observation: ObservationCard | None = None) -> int:
        if self._active_observation is self._observation and self._observation is not None and observation is None:
            self._notify_receipt("deferred", "临时提示接管，保留原观察卡的到期时间。")
        else:
            self._notify_receipt("superseded", "后续投递已接管展示编号，实际画面仍以设备回执为准。")
        self._active_observation = observation
        self._delivery = observation.delivery if observation is not None else self._next_number()
        delivery = self._delivery  # delivery（本次投递编号）：等待期间其他来源可以提交后续内容。
        self._status = "pending"
        self.feedback = ""
        self._receipt_callback = on_receipt
        self._notify_receipt("pending")
        self._ready_image = None
        reference = image_reference(decision.content)
        conversation = self.runtime.conversation.conversation_id
        posting = self._send(target, conversation, turn_id, delivery, decision, observation, reference)
        if reference is None:
            await posting
        else:
            self._background_publish(posting)
        return delivery

    def send_image(self, delivery, send):
        """仅当前定向窗口可以消费一次，分块发送不占用语音事件转发任务。"""
        if delivery != self._delivery or self._ready_image is None:
            return
        encoded, self._ready_image = self._ready_image, None
        self._background_publish(send(encoded))

    async def _send(self, target, conversation, turn_id, delivery, decision, observation, reference):
        fields = {}
        if reference is not None:
            try:
                fields, encoded = await prepare_image(self.runtime, target, conversation, reference)
            except (OSError, KeyError):
                fields, encoded = {"image_error": "无法读取展示图片，请核对文件或归档图片编号。"}, None
            except (ValueError, RuntimeError) as exc:
                fields, encoded = {"image_error": str(exc)}, None
            except Exception:
                log.exception("display.image_prepare_failed")
                fields, encoded = {"image_error": "展示图片准备失败。"}, None
            if (delivery != self._delivery or target != self.target()
                    or conversation != self.runtime.conversation.conversation_id):
                return
            self._ready_image = encoded
        if observation is not None:
            fields["remaining_ms"] = max(0, math.floor((observation.deadline - monotonic()) * 1000))
        try:
            await self.runtime.bus.publish(event(
                "display.command", turn_id, _display_connection=target.connection_id,
                _display_target=target.binding.__dict__, _display_conversation=conversation,
                _display_clear=not bool(decision.content),
                generation=target.generation, delivery=delivery,
                content=decision.content, duration_seconds=decision.duration_seconds,
                **fields,
            ))
        except Exception as error:
            if self._delivery == delivery:
                self._ready_image = None
                self._notify_receipt("failed", str(error))
                self._receipt_callback = None
                self._status = "failed"
                if self._observation is observation:
                    self._observation = None
                elif observation is None and self._observation is not None:
                    self._background_publish(self._restore_observation(delivery))
            raise

    def accepts_command(self, connection_id: str, payload: dict) -> bool:
        """发送前复核原设备、窗口及投递；清屏只清原窗，不重选目标。"""
        if payload.get("_display_connection") != connection_id:
            return False
        try:
            binding = Target(**payload["_display_target"])
            self.runtime.devices.check(binding)
        except (KeyError, TypeError, RuntimeError):
            return False
        if payload.get("_display_clear") is True:
            target = self.target()
            return bool(not target or target.connection_id != connection_id or target.generation != payload.get("generation")
                        or self._delivery == payload.get("delivery"))
        target = self.target()
        return bool(target and target.connection_id == connection_id and target.binding == binding
                    and target.generation == payload.get("generation") and self._delivery == payload.get("delivery")
                    and ("image" not in payload or self._status == "pending")
                    and self.runtime.conversation.conversation_id == payload.get("_display_conversation"))

    def receive(self, connection_id: str, payload: dict) -> bool:
        if (self.target() is None or self._target.connection_id != connection_id
                or set(payload) != {"generation", "delivery", "status", "reason"}):
            return False
        generation, delivery, status, reason = (payload[key] for key in ("generation", "delivery", "status", "reason"))
        if (type(generation) is not int or generation != self._target.generation
                or type(delivery) is not int or delivery != self._delivery
                or not isinstance(status, str) or not (reason is None or isinstance(reason, str))):
            return False
        if self._status == "pending" and status in {"visible", "rejected", "cleared", "expired"}:
            self._status = status
        elif self._status == "visible" and status == "expired":
            self._status = status
        else:
            return False
        self.feedback = {
            "visible": "图文已经显示。", "cleared": "图文已经收起。", "expired": "图文展示已到期。",
            "rejected": "上一条图文无法加载或排版。" + (reason or "请核对图片来源或缩短正文。"),
        }[status]
        self._notify_receipt(status, reason)
        if status in {"expired", "rejected", "cleared"}:
            if self._active_observation is not None:
                if self._observation is self._active_observation:
                    self._observation = None
                self._active_observation = None
            elif self._observation is not None:
                self._background_publish(self._restore_observation(delivery))
        return True
