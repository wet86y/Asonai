"""RootMailbox（根信箱）：事件投递、一次性截止时间与版本认领。"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import logging
import time

from ..session.root_exchange import EXCHANGE_KINDS
from .runtime_events import EpisodeHeartbeatClock

logger = logging.getLogger(__name__)

# 独立事件按接收方分类。手动输入可由不同前端投递，沿用统一交流确认。
_INDEPENDENT_KINDS = frozenset({"observation_notice", "root_action_reply", "user_text", "user_selection"})
_ROOT_EXCHANGE_KINDS = EXCHANGE_KINDS | _INDEPENDENT_KINDS


class SessionHeartbeat:
    """会话持有唯一时钟，语音实例结束只解除自己的订阅。"""

    def __init__(self):
        self.clock = None
        self.listeners = set()

    def subscribe(self, callback):
        self.listeners.add(callback)
        return lambda: self.listeners.discard(callback)

    def start(self):
        if self.clock is None:
            self.clock = EpisodeHeartbeatClock(
                interval=0.4, first_deadline=time.monotonic() + 0.4,
                episode_generation=0, loop=asyncio.get_running_loop(), callback=self._deliver)
            self.clock.start()

    def _deliver(self, pulse):
        for listener in tuple(self.listeners):
            try:
                listener(pulse)
            except Exception:
                logger.exception("session.heartbeat_listener_failed")

    async def close(self):
        if self.clock is not None:
            clock, self.clock = self.clock, None
            clock.stop()
            await asyncio.to_thread(clock.join)
        self.listeners.clear()


class RootMailbox:
    """正文由账本持有。这里只保存待处理版本，不复制另一份对话。"""

    def __init__(self, session, blocked, *, now=None, changed=None, ready=None, clarification=None):
        self.session = session
        self.ledger = getattr(getattr(session, "context_source", None), "ledger", None)
        self.inflight = set()
        self.blocked = blocked
        self.retiring = False
        self.ready = ready or (lambda: True)
        self.clarification = clarification or (lambda: None)  # 当前执行范围中尚未关闭的用户询问。
        self._clarification_input = None
        self._now = time.monotonic
        self.anchor = self._now() if now is None else now
        self.window = 0
        self.auto_exchange = True
        self.auto_floor = 0
        self._timer = None
        self._scheduled = False
        self._recheck = False
        self._offered = None
        self._offered_reply = 0
        self._idle_sequence = 0
        self.unconfirmed = {}  # 未决唤醒请求，按宿主请求编号持久化。
        self._probe_task = self._probe_timer = None
        self._probe_requested = False
        self._last_returned = None
        self._retry_returned_at = 0.0
        self._restored_through = 0
        self._restored_diary = frozenset()
        if hasattr(session, "on_wake_prepared"):
            session.on_mailbox_idle = self.settled
            session.on_mailbox_recovered = self.recovered
        self._submitted_exchange = 0
        self.diary_pending = self.diary_claimed = 0
        self.diary_offer = None
        self.diary_settlement_offer = None  # 独立完成结算的已提供身份及当前执行范围。
        self.pending = 0
        self.claimed = 0
        # 仅记录未连续确认的交流修订，正文仍由账本持有。排队和领取均不能证明已写入。
        self._independent = set()  # 观察通知、动作答复及手动输入，各自有独立启动资格。
        self._admitted = set()  # 显式投递曾覆盖的修订，用于核对终态未读回调。
        self._exchange = OrderedDict()  # 修订号 -> 是否可单独唤醒
        self.written = set()  # 缺口之后已经写入的修订
        self._passive = OrderedDict()  # 观察程序回执：只随真实模型步骤读取
        self._passive_history = set()
        self.passive_claimed = 0
        self.passive_written = set()
        self.step_offer = None
        self.epoch = None
        self.task = None
        self.closed = False
        self.changed = changed or (lambda: None)
        self.backoff_until = 0.0
        self.pending_background = set()
        self.claimed_background = set()
        self.host_background = set()  # 宿主已接管调度、业务尚未消费的原结果。
        self.background_execution = None
        self.direct = {}  # direct（独立事件）：版本化合并，受理后才认领。
        self.seen = set()  # seen（已受理独立事件身份）：回执丢失的重投不能再唤醒。

    def observe(self, epoch, frame, *, restoring=False):
        if self.epoch != epoch:
            self.reset(epoch)
        if frame.kind in {"observation_receipt", "observation_receipt_delivery"}:
            self._passive_history.add(frame.revision)
            if frame.kind == "observation_receipt_delivery" and frame.revision > self.passive_claimed:
                self._passive[frame.revision] = None
        if frame.kind in _ROOT_EXCHANGE_KINDS:
            content = frame.content if isinstance(frame.content, dict) else {}
            if frame.revision <= self.claimed:
                return
            evidence_only = frame.kind == "asr_refinement" and content.get("同次主动输入")
            self._exchange[frame.revision] = not content.get("root_cause") and not evidence_only
            if frame.kind in _INDEPENDENT_KINDS:
                self._independent.add(frame.revision)
            if self._exchange[frame.revision]:
                self.pending = max(self.pending, frame.revision)
                # 主动文字和框选已有独立手势事件。这里只跟随新的正式语音，不把播报或提问当成回答。
                if (not restoring and frame.kind in {"user_input", "asr_refinement"}
                        and frame.revision not in self.written and self.clarification()):
                    self._schedule_clarification_input(frame.revision)
                if not restoring and frame.kind == "observation_notice":
                    self.notify()
                elif not restoring and self.auto_exchange:
                    if self.pending > self.auto_floor and not self._timer:
                        self.window = int(max(0, self._now() - self.anchor) // 4)
                    self.notify()

    def _schedule_clarification_input(self, revision):
        if not self.closed:
            self._clarification_input = (self.epoch, getattr(self.session, "execution_id", None), revision)
            self.changed()
            self.notify()

    def diary(self, seq):
        """日记序号与交流修订独立；只有实际写入宿主消息才确认。"""
        if not self.closed and seq > self.diary_pending:
            self.diary_pending = seq
            self.changed()

    def restore_exchange(self, claimed, written):
        """重启时从账本重建顺序，按检查点恢复缺口。"""
        self.claimed = claimed if claimed in self._exchange else 0
        self._exchange = OrderedDict((rev, wake) for rev, wake in self._exchange.items() if rev > self.claimed)
        self.written = set(written).intersection(self._exchange)
        self._independent.intersection_update(self._exchange)
        self._independent.difference_update(self.written)
        self._restored_through = self.pending
        self._restored_diary = self._signature()[2]

    def restore_passive(self, claimed, written):
        self.passive_claimed = claimed if claimed in self._passive else 0
        self._passive = OrderedDict((rev, None) for rev in self._passive if rev > self.passive_claimed)
        self.passive_written = set(written).intersection(self._passive)

    def restore_observation_notices(self):
        """恢复旧版尚未领取的重要观察事实；普通程序回执只保留在历史。"""
        revisions = sorted(self._passive_history)
        for revision in revisions:
            frame = self.ledger._shadow_frames[revision - 1]
            if (frame.kind == "observation_receipt_delivery"
                    and (frame.revision <= self.passive_claimed or frame.revision in self.passive_written)):
                self.ledger.publish_observation_notice(frame.content,
                    explicit=frame.content.get("root_wake") in {"requested", "queued", "unavailable", "unconfirmed"},
                    legacy_consumed=True)
        for revision in revisions:
            frame = self.ledger._shadow_frames[revision - 1]
            if frame.kind == "observation_receipt_delivery" and frame.revision in self._passive and frame.revision not in self.passive_written:
                self.ledger.publish_observation_notice(frame.content,
                    explicit=frame.content.get("root_wake") in {"requested", "queued", "unavailable", "unconfirmed"})
            elif frame.kind == "observation_receipt":
                receipt = frame.content
                before = str(receipt.get("id", ""))
                if before.endswith(":before-wake") and receipt.get("root_wake") == "requested":
                    if self.ledger.observation_receipt_record(before.removesuffix(":before-wake")) is None:
                        self.ledger.publish_observation_notice(receipt, explicit=True)
        # 旧确认位置继续保留原含义；迁移只是退出模型，不冒充模型消费原始回执。

    def _confirm(self, revisions):
        revisions = set(revisions)
        if self._clarification_input and self._clarification_input[2] in revisions:
            self._clarification_input = None
            self._offered_reply = 0
        self._independent.difference_update(revisions)
        self._admitted.difference_update(revisions)
        self.written.update(rev for rev in revisions if rev in self._exchange)
        self.passive_written.update(rev for rev in revisions if rev in self._passive)
        while self._exchange:
            first = next(iter(self._exchange))
            if first not in self.written:
                break
            self.written.remove(first)
            del self._exchange[first]
            self.claimed = first
        while self._passive:
            first = next(iter(self._passive))
            if first not in self.passive_written:
                break
            self.passive_written.remove(first)
            del self._passive[first]
            self.passive_claimed = first

    def step_exchange(self, session, epoch, activation, *, written=None, diary_through=None, diary_settlement_ids=None):
        """正常推理随步读取交流，持久消息提交后确认本批。"""
        execution = getattr(session, "execution_id", getattr(session, "activation_id", None))
        if (self.closed or not self.ready() or session is not self.session or epoch != self.epoch
                or not activation or activation != execution or epoch != session.context_source.shadow_context_epoch):
            return None
        if diary_through is not None or written is not None or diary_settlement_ids is not None:
            # 各类回执一起校验，禁止部分提交。正式上下文可早于本次随步读取。
            if diary_through is not None and (
                type(diary_through) is not int or not self.diary_offer
                or self.diary_offer[0] != activation or not 0 < diary_through <= self.diary_offer[1]
            ):
                return None
            if written is not None:
                synced = getattr(session, "last_applied_revision", -1)
                offered = self.step_offer[1] if self.step_offer and self.step_offer[0] == activation else 0
                if not isinstance(written, list) or not written or any(
                    type(rev) is not int or not 0 < rev <= max(synced, offered)
                    or (rev > self.claimed and rev not in self._exchange and rev not in self._passive_history)
                    or (rev in self._passive and rev > offered)
                    for rev in written
                ):
                    return None
            if diary_settlement_ids is not None and (
                not isinstance(diary_settlement_ids, list) or not diary_settlement_ids
                or not self.diary_settlement_offer or self.diary_settlement_offer[0] != activation
                or any(not isinstance(identity, str) or identity not in self.diary_settlement_offer[1]
                       for identity in diary_settlement_ids)
            ):
                return None
            if diary_settlement_ids is not None:
                self.ledger.confirm_diary_settlements(diary_settlement_ids)
            if (diary_through or 0) > self.diary_claimed or any(
                (rev in self._exchange and rev not in self.written)
                or (rev in self._passive and rev not in self.passive_written) for rev in written or ()
            ):
                self.diary_claimed = max(self.diary_claimed, diary_through or 0)
                self._confirm(written or ())
                self.changed()
            return {}
        diary = {}
        if question := self.clarification():
            diary["clarification"] = question  # 待答快照，只随真实步骤传递。
        preview = getattr(self.ledger, "diary_preview", None)
        settlements = getattr(self.ledger, "diary_settlements", None)
        if callable(preview) and callable(settlements):
            diary["diary_preview"] = preview()
            diary["diary_settlements"] = settlements()
            if self.diary_settlement_offer is None or self.diary_settlement_offer[0] != activation:
                self.diary_settlement_offer = (activation, set())
            self.diary_settlement_offer[1].update(row["settlement_id"] for row in diary["diary_settlements"])
        if self.diary_pending > self.diary_claimed:
            rows = self.ledger.diary_since(self.diary_claimed)
            if rows:
                seq = rows[-1]["event_seq"]
                self.diary_offer = (activation, seq)
                diary.update(diary_through=seq, diary=rows)
        if not self._exchange:
            return {"frames": [], **diary}
        exchange_through = next(reversed(self._exchange), 0)
        update = session.latest_context(self.claimed)
        self.step_offer = (activation, exchange_through)
        frames = [
            frame for frame in update["frames"] if (
                self.claimed < frame["revision"] <= exchange_through and frame["revision"] not in self.written
                and (frame["kind"] in _ROOT_EXCHANGE_KINDS or frame["kind"] == "speaker_annotation")
            )
        ]
        return {**diary, "revision": exchange_through, "frames": frames}

    def reset(self, epoch):
        self._clarification_input = None
        self.inflight.clear()
        self._exchange.clear()
        self._independent.clear()
        self._admitted.clear()
        self.written.clear()
        self._passive.clear()
        self._passive_history.clear()
        self.passive_written.clear()
        self.passive_claimed = 0
        self.epoch = epoch
        self.pending = self.claimed = 0
        self.diary_pending = self.diary_claimed = 0
        self.diary_offer = None
        self.diary_settlement_offer = None
        self.step_offer = None
        self._cancel_timer()
        self._cancel_probe()
        self.unconfirmed.clear()
        self._probe_requested = False
        self._last_returned = None
        self._retry_returned_at = 0.0
        self._restored_through = 0
        self._restored_diary = frozenset()
        self._offered_reply = 0
        self.auto_floor = 0
        self._offered = None
        self._submitted_exchange = 0
        self.pending_background.clear()
        self.claimed_background.clear()
        self.host_background.clear()
        self.background_execution = None
        self.direct.clear()
        self.seen.clear()
        self.anchor = time.monotonic()
        self.window = 0
        self.backoff_until = 0.0

    def set_auto_exchange(self, enabled):
        """开关只改变新交流的启动资格，保留全部未读。"""
        if enabled != self.auto_exchange:
            self.auto_floor = self.pending
            self.auto_exchange = enabled
            self.changed()
            self.notify()

    def _cancel_timer(self):
        if self._timer:
            self._timer.cancel()
            self._timer = None

    def _dispatch_ready(self):
        # 退役期间仍接收已经写入的回执和原运行的随步读取。
        return not self.retiring and self.ready()

    def recovered(self):
        self._probe_requested = bool(self.unconfirmed)
        self.notify()

    def set_retiring(self, retiring):
        """只标记用户清除中的原作用域。普通停听与维护不触碰调度。"""
        self.retiring = retiring
        if retiring:
            self._cancel_timer()
            self._cancel_probe()
        else:
            self.recovered()

    def restore_unconfirmed(self, entries):
        for key, row in entries.items():
            if row["ticket"]["epoch"] != self.epoch:
                continue
            self.unconfirmed[key] = row
            self._probe_requested = True
            for source, version in row["direct"].items():
                if self.direct.get(source) == version:
                    del self.direct[source]

    def _cancel_probe(self):
        if self._probe_timer:
            self._probe_timer.cancel()
            self._probe_timer = None
        if self._probe_task and not self._probe_task.done():
            self._probe_task.cancel()

    def _probe_later(self):
        if self.unconfirmed and not self.closed and not self._probe_timer:
            self._probe_timer = asyncio.get_running_loop().call_later(4, self._start_probe)

    def _start_probe(self):
        if self._probe_timer:
            self._probe_timer.cancel()
            self._probe_timer = None
        if (self.closed or not self._dispatch_ready() or not self.unconfirmed
                or self._probe_task and not self._probe_task.done()):
            return
        if self.task and not self.task.done():
            self._recheck = self._probe_requested = True
            return
        self._probe_requested = False
        self._probe_task = asyncio.create_task(self._probe(), name="root-wake-reconciliation")

    async def _probe(self):
        """只核对真实未决投递。新业务可以独立运行，旧身份不会占用新代次。"""
        owner = self.epoch
        for key, item in list(self.unconfirmed.items()):
            def current():
                return (not self.closed and owner == self.epoch and self._dispatch_ready()
                        and self.unconfirmed.get(key) is item)
            if not current():
                return
            try:
                result = await self.session.reconcile_mailbox_wake(item["ticket"], current)
                if not current():
                    return
                if result == "retry":
                    self._probe_later()
                    continue
                if result not in {"active", "settled", "retired"}:
                    continue  # 身份仍不明，保留证据，在就绪或绑定变更时再核对。
                del self.unconfirmed[key]
                if result == "active":
                    previous = self._offered or (frozenset(), frozenset(), frozenset())
                    self._offered = tuple(ids.union(saved) for ids, saved in zip(previous, item["signature"]))
                    self._submitted_exchange = max(self._submitted_exchange, item["through"])
                    if self._clarification_input and self._clarification_input[2] <= item["through"]:
                        self._offered_reply = self._clarification_input[2]
                if result == "retired":
                    # 撤销不重新赋予原交流空闲启动资格。
                    self.auto_floor = max(self.auto_floor, item["through"])
                    self._independent.difference_update(item["signature"][0])
                self.changed()
                for action in item["actions"]:
                    if hasattr(self.ledger, "action_fact"):
                        self.ledger.action_fact(action, "请求根代理",
                            {"active": "原请求已受理", "settled": "原请求已结算", "retired": "原执行已退役"}[result],
                            pending=result == "active", activation=item["ticket"]["activation_id"] if result == "active" else None)
                self.notify()
            except Exception:
                logger.warning("根唤醒原请求核对失败，保留待核对身份", exc_info=True)
                if current():
                    self._probe_later()

    def _unconfirmed_through(self):
        return max((row["through"] for row in self.unconfirmed.values()), default=0)

    def settled(self):
        """当前激活退出，解除投递中的去重。宿主接管的结果仍由原通道负责。"""
        if self.closed:
            return
        self._idle_sequence += 1
        if self._offered:
            self._offered = (frozenset(), self._offered[1], frozenset())
        self._offered_reply = 0
        self._note_return()
        self.recovered()

    def _note_return(self):
        # 同一批反复未读时沿用失败退避。独立新工作不受旧批次的退避影响。
        independent, _, diary = self._signature()
        batch = (independent, diary, self._clarification_input)
        self._retry_returned_at = self._now() + 4 if batch == self._last_returned else 0.0
        self._last_returned = batch if any(batch) else None

    def restore_clarification(self, execution, after):
        """恢复问题成立后到达的最新有效语音，不追认旧闲聊。"""
        if (self.closed or not self.clarification() or execution != self.session.execution_id
                or type(after) is not int or after < 0):
            return
        for rev in reversed(self._exchange):
            if rev <= after:
                break
            if self._exchange[rev] and rev not in self.written and self.ledger._shadow_frames[rev - 1].kind in {"user_input", "asr_refinement"}:
                self._schedule_clarification_input(rev)
                break

    def notify(self):
        """将同一轮到达合并到回调之外处理。"""
        if self.closed or self._scheduled:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._scheduled = True
        loop.call_soon(self._advance)

    def _advance(self):
        self._scheduled = False
        self._cancel_timer()
        if self.closed or not self._dispatch_ready():
            return
        if self.task and not self.task.done():
            self._recheck = True
            return
        if self._probe_requested and self.unconfirmed and not self._probe_timer:
            self._start_probe()
        self._reconcile_background_execution()
        now = self._now()
        pending = self._clarification_input
        if pending and getattr(self.session, "_binding_restore_checked", True):
            epoch, execution, rev = pending
            if (epoch != self.epoch or execution != getattr(self.session, "execution_id", None)
                    or not self.clarification() or rev not in self._exchange or rev in self.written):
                self._clarification_input = pending = None
                self.changed()
        elif pending:
            pending = None
        uncertain = self._unconfirmed_through()
        if pending and pending[2] <= max(self._offered_reply, uncertain):
            pending = None
        # 以每件待办的原身份判定新增工作。其他待办的消费或普通交流变化不重发旧结果。
        independent, background, diary = self._signature()
        if self._offered is not None:
            independent -= self._offered[0]
            background -= self._offered[1]
            diary -= self._offered[2]
        urgent = self.direct or pending
        ready = independent or background or diary
        ordinary = self.auto_exchange and any(
            wake and rev > max(self.auto_floor, uncertain) and rev not in self.written and rev not in self._independent
            for rev, wake in self._exchange.items())
        if ordinary and self.pending <= self._submitted_exchange and not (
                getattr(self.session, "written_exchange", None)
                and self.pending <= getattr(self.session, "last_applied_revision", -1)):
            ordinary = False
        if not urgent and (self.blocked() or not (ready or ordinary)):
            return
        deadline = self.backoff_until
        if not self.direct and not background and self._last_returned == (independent, diary, pending):
            deadline = max(deadline, self._retry_returned_at)
        if not urgent and not ready:
            deadline = max(deadline, self.anchor + 4 * (self.window + 1))
        if deadline > now:
            self._timer = asyncio.get_running_loop().call_later(deadline - now, self._advance)
            return
        if not urgent and not ready:
            self.window = int((now - self.anchor) // 4)
        self._dispatch(now=now, exchange_allowed=bool(pending or ordinary or independent))

    def _signature(self):
        settlements = getattr(self.ledger, "pending_diary_ids", None)
        values = (frozenset(self._independent), frozenset(self.pending_background),
                  settlements() if settlements else frozenset())
        for row in self.unconfirmed.values():
            values = tuple(ids.difference(covered) for ids, covered in zip(values, row["signature"]))
        return values

    def _finished(self, task):
        if self.closed or task is not self.task or task.cancelled():
            return
        if error := task.exception():
            logger.error("根信箱交付异常", exc_info=error)
            self.backoff_until = self._now() + 4
        if self._recheck or self.direct or self.backoff_until > self._now():
            self._recheck = False
            self._advance()

    def background_result(self, request_id, *, consumed=False, host_driven=False):
        """普通委派就绪调度。工具由宿主直接续接，接管不等于已消费。"""
        if self.closed:
            return
        self._reconcile_background_execution()
        if request_id in self.claimed_background:
            return
        if consumed:
            self.claimed_background.add(request_id)
            self.pending_background.discard(request_id)
            self.host_background.discard(request_id)
        elif request_id in self.host_background:
            return  # 晚到的旧排队通知不能恢复四秒唤醒。
        elif host_driven:
            self.host_background.add(request_id)
            self.pending_background.discard(request_id)
        elif request_id not in self.pending_background:
            self.pending_background.add(request_id)
        else:
            return
        self.changed()
        self.notify()

    def _reconcile_background_execution(self):
        if self.background_execution is not None and not getattr(self.session, "_binding_restore_checked", True):
            return False  # 冷启动临时会话身份尚不能证明旧执行范围已经失效。
        execution = getattr(self.session, "execution_id", None)
        if self.background_execution == execution:
            return True
        self.background_execution = execution
        if self.pending_background or self.claimed_background or self.host_background:
            # 用户撤销或会话换代使原作业的待领消息失效，旧检查点不能再次唤醒根代理。
            self.pending_background.clear()
            self.claimed_background.clear()
            self.host_background.clear()
        self.changed()
        return True

    def requeue_unread(self, revision):
        # 在终态回调返回后交付。终态回调内不能重入正在结算的运行。
        # 独立交流修订与待答输入在本次激活结束时由 settled 统一恢复资格。
        if self.closed:
            return
        if (revision <= self.claimed or revision in self.written or revision in self._exchange
                or revision in self._passive_history or revision not in self._admitted):
            # 普通交流继续由合并到期或随步读取补齐，不能提升成独立唤醒。
            return
        key = ("unread_context", revision)
        if key not in self.seen:
            self.seen.add(key)
            self.direct[key[0]] = max(revision, self.direct.get(key[0], 0))
            self.changed()
            self.notify()

    def trigger(self, source, version, *, user_turn=None):
        identity = (source, version)
        if self.closed or identity in self.seen or source == "screen_observer" and self.observation_notice_consumed(version):
            return
        self.seen.add(identity)
        revision = getattr(self.ledger, "shadow_input_revision", 0)
        if revision > self.claimed and revision not in self._exchange:
            self._admitted.add(revision)
        prior = self.direct.get(source)
        if prior is not None and (source, prior) not in self.inflight and hasattr(self.ledger, "action_fact"):
            self.ledger.action_fact(f"root:{source}:{prior}", "请求根代理", "已被同源新触发合并，送达待确认")
        self.direct[source] = version
        if hasattr(self.ledger, "action_fact"):
            label = "主语音" if source == "voice_request" else "直接交付"
            origin = self.ledger.action_origin(user_turn)
            self.ledger.action_fact(f"root:{source}:{version}", "请求根代理", "已入根信箱",
                                    source=f"{label} {origin} 同步修订{self.ledger.shadow_input_revision}", pending=True)
        self.changed()
        if self.task and not self.task.done():
            self._recheck = True
        if self.backoff_until > self._now():
            self.notify()
        else:
            self._dispatch()

    def observation_notice_consumed(self, notice_id):
        revision_of = getattr(self.ledger, "observation_notice_revision", None)
        revision = revision_of(notice_id) if callable(revision_of) else None
        return revision is not None and (revision <= self.claimed or revision in self.written)

    def _dispatch(self, *, now=None, exchange_allowed=True):
        now = self._now() if now is None else now
        if self.closed or not self._dispatch_ready() or now < self.backoff_until or self.task is not None and not self.task.done():
            return
        self.task = asyncio.create_task(self._deliver(exchange_allowed=exchange_allowed), name="root-mailbox-delivery")
        self.task.add_done_callback(self._finished)

    async def _deliver(self, *, exchange_allowed=True):
        owner = self.epoch
        if self.closed or not self._dispatch_ready():
            return
        if self.pending_background and not self._reconcile_background_execution():
            try:
                await self.session.ensure_execution_binding()
            except Exception:
                if self.epoch == owner and not self.closed:
                    self.backoff_until = self._now() + 4
                    logger.warning("后台结果执行范围恢复失败，保留待处理结果", exc_info=True)
                return
            if self.epoch != owner or self.closed:
                return
        self._reconcile_background_execution()
        through, direct = self.pending, dict(self.direct)
        signature = self._signature()
        check_diary = getattr(self.session, "written_settlements", None)
        if not direct and not signature[1] and signature[2] and check_diary:
            offered = self.diary_settlement_offer[1] if self.diary_settlement_offer else set()
            known = sorted(signature[2].intersection(offered.union(self._restored_diary)))
            if known:
                confirmed = await check_diary(known)
                if self.closed or owner != self.epoch or not self._dispatch_ready():
                    return
                if confirmed:
                    self.ledger.confirm_diary_settlements(confirmed)
                    signature = self._signature()
        exchange_only = not direct and not signature[1] and not signature[2]
        if exchange_only and (not exchange_allowed or through <= self.claimed):
            return
        reconcile = getattr(self.session, "written_exchange", None)
        if (exchange_only and reconcile and through <= max(self._restored_through,
                getattr(self.session, "last_applied_revision", -1))):
            # 仅空闲重投时核对宿主持久身份。首次调度和显式请求不依赖此检查。
            pending = self._clarification_input
            uncertain = self._unconfirmed_through()
            missing = [rev for rev, wake in self._exchange.items()
                       if wake and uncertain < rev <= through and rev not in self.written
                       and (rev in signature[0] or pending and pending[2] == rev
                            or self.auto_exchange and rev > self.auto_floor)]
            for index in range(0, len(missing), 256):
                batch = missing[index:index + 256]
                try:
                    confirmed = await reconcile(batch)
                except Exception:
                    logger.warning("根交流持久记录核对失败，沿正常调度补送", exc_info=True)
                    break
                if self.closed or owner != self.epoch:
                    return
                if confirmed is None:
                    self.backoff_until = self._now() + 4
                    return
                if confirmed:
                    self._confirm(confirmed)
                    self.changed()
                if len(confirmed) < len(batch):
                    break
            if self.closed or owner != self.epoch or not any(
                    rev > self.claimed and rev not in self.written for rev in missing):
                return
        keys = [f"root:{k}:{v}" for k, v in direct.items()]
        reasons = list(direct)
        if not keys:
            for label, ids in zip(("独立通知", "委派结果", "观察结算"), signature):
                if ids:
                    reasons.append(label)
                    keys.extend(f"auto:{owner}:{label}:{identity}" for identity in sorted(ids))
            if self._clarification_input:
                reasons.append("待答续接")
            if not keys or self._clarification_input:
                keys.append(f"auto:{owner}:{through}")
        source = "、".join(reasons) or "交流合并到期"
        self.inflight = set(direct.items())
        def record(status, pending=False, activation=None):
            if owner == self.epoch and not self.closed and hasattr(self.ledger, "action_fact"):
                for key in keys:
                    self.ledger.action_fact(key, "请求根代理", status, source=f"{source} 同步修订{through}", pending=pending, activation=activation)
        if not self._dispatch_ready() or owner != self.epoch or self.closed:
            return
        if not direct:
            record("自动投递中", True)
        prepared = None
        keep_ticket = False
        idle_sequence = self._idle_sequence
        def prepare(ticket):
            nonlocal prepared
            if self.task is not asyncio.current_task():
                return
            if not self._dispatch_ready() or owner != self.epoch or self.closed:
                raise RuntimeError("本次投递已随会话退役")
            if prepared:  # 原绑定已明确失效，桥接在同次投递内改绑。
                self.unconfirmed.pop(prepared, None)
            prepared = ticket["request_id"]
            self.unconfirmed[prepared] = {
                "ticket": ticket, "through": through, "direct": direct, "actions": keys,
                "signature": [sorted(ids) for ids in signature],
            }
            self.changed()
        if hasattr(self.session, "on_wake_prepared"):
            self.session.on_wake_prepared = prepare
        try:
            result = await self.session.request_wake()
            if owner != self.epoch or self.closed:
                return
            if result == "unavailable":
                record("当前不可用，待重投", True)
                self.backoff_until = self._now() + 4
                return
            # 传输成功只能结算调度，交流需等宿主消息写入回执。
            submitted = getattr(self.session, "last_submitted_revision", through)
            if submitted < through:
                record("未覆盖本次修订，待同步", True)
                self.backoff_until = self._now() + 4
                return
            activation = getattr(self.session, "activation_id", None)
            confirmed = result == "started" or (result == "coalesced" and activation
                and getattr(self.session, "last_applied_revision", -1) >= through
                and not getattr(self.session, "_resync_activation", None))
            # 同轮另有直接事件可能已经带走这次发言。只合并启动机会，写入仍由原回执确认。
            pending_input = self._clarification_input
            if (pending_input and pending_input[0] == owner
                    and pending_input[1] == getattr(self.session, "execution_id", None)
                    and pending_input[2] <= submitted):
                if hasattr(self.session, "on_mailbox_idle"):
                    self._offered_reply = pending_input[2]
                else:
                    self._clarification_input = None
            self._offered = signature
            if idle_sequence != self._idle_sequence:
                # 允许网络响应晚于终态，不能重新盖住已经交还的未读。
                self._offered = (frozenset(), signature[1], frozenset())
                self._offered_reply = 0
                self._note_return()
                self._recheck = True
            self._submitted_exchange = through
            label = "宿主已受理" if result == "started" else "上下文已提交，消费待确认" if confirmed else "交付结果未知"
            record(label + f"（修订{submitted}）", bool(activation and confirmed), activation)
            for key, version in direct.items():
                if self.direct.get(key) == version:
                    del self.direct[key]
            self.changed()
        except Exception as error:
            if owner != self.epoch or self.closed:
                return
            if getattr(error, "transport", False) and getattr(error, "operation", None) == "wake":
                # 宿主已经按原请求查询和重投，不能再以新激活重复未知的操作。
                record("交付结果未知，保留原请求待核对", True)
                keep_ticket = prepared is not None
                if keep_ticket:
                    self._probe_later()
                else:
                    self._offered = signature
                self._submitted_exchange = through
                for key, version in direct.items():
                    if self.direct.get(key) == version:
                        del self.direct[key]
                if not keep_ticket and self._clarification_input and self._clarification_input[2] <= through:
                    self._clarification_input = None
                self.changed()
                return
            self.backoff_until = self._now() + 4
            record("交付异常，待核对", True)
            logger.exception("root.mailbox_delivery_failed")
        finally:
            if getattr(self.session, "on_wake_prepared", None) is prepare:
                self.session.on_wake_prepared = None
            if self.epoch == owner:
                self.inflight.clear()
                if prepared and not keep_ticket and not self.closed:
                    self.unconfirmed.pop(prepared, None)
                    self.changed()

    async def close(self):
        self.closed = True
        self._cancel_timer()
        self._cancel_probe()
        if self._probe_task:
            await asyncio.gather(self._probe_task, return_exceptions=True)
        if self.task is not None:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
