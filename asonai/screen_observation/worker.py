"""根代理委派的观察任务。采集材料和模型请求使用独立的消费水位。"""
from __future__ import annotations

import asyncio
import logging
import re
from copy import deepcopy
from datetime import datetime, timezone
from .wakeup import ObservationWake
from uuid import uuid4

from ..agent.display_decision import parse_display
from .attention import full_time
from .translations import TranslationTrack
from .. import request_audit

log = logging.getLogger(__name__)


class ObservationControlError(RuntimeError):
    """观察控制失败的机器分类，保留原中文原因。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class ObserverSession:
    """一个宿主代理只排一条推理队列。同轮已就绪的任务共享调用，材料和结果仍逐项归属。"""

    def __init__(self, identity):
        self.identity = identity
        self.members = set()
        self.pending = {}
        self.sender = None

    async def submit(self, worker, values):
        result = asyncio.get_running_loop().create_future()
        self.pending[worker.service.task_id] = (worker, values, result)
        if self.sender is None or self.sender.done():
            self.sender = asyncio.create_task(self._drain(), name="observation-agent")
        return await result

    async def _drain(self):
        while self.pending:
            queued, self.pending = self.pending, {}
            batch = {}
            for key, (worker, values, result) in queued.items():
                if result.done() or not worker._current(values["assignment_revision"]):
                    result.cancel()
                else:
                    batch[key] = (worker, values, result)
            if not batch:
                continue
            try:
                response = await self._request(batch)
                retry_text = (response.get("code") == "OBSERVATION_MODEL_UNAVAILABLE"
                              and any("reference" in row for _, row, _ in batch.values()))
                for key, (_, values, result) in batch.items():
                    if result.done():
                        continue
                    if retry_text and "reference" not in values:
                        # 本批模型不能读图，未发出推理。无图项可独立走文字路由。
                        self.pending[key] = batch[key]
                    elif len(batch) == 1 or response.get("result") != "accepted":
                        result.set_result(response)
                    elif key in response.get("material_errors", {}):
                        result.set_result({"result": "not_started", "code": "OBSERVATION_MATERIAL_UNAVAILABLE",
                                           "message": response["material_errors"][key]})
                    else:
                        result.set_result({"result": "accepted", "decision": response["decision"].get(key),
                                           "consumed_updates": response.get("consumed_updates", {}),
                                           **response.get("changes_by_task", {}).get(key, {})})
            except Exception as error:
                for _, _, result in batch.values():
                    if not result.done():
                        result.set_exception(error)

    async def _request(self, batch):
        worker, first, _ = next(iter(batch.values()))
        payload = first
        if len(batch) > 1:
            policy = {**first["model_policy"], "requires_images": any("reference" in row for _, row, _ in batch.values())}
            payload = {"request_id": uuid4().hex, "model_policy": policy, "observation_protocol": 2,
                       "tasks": {key: row for key, (_, row, _) in batch.items()}}
        # 复用会话中各目标的就绪时间不同，不能用当次恰好有材料的槽位决定历史边界。
        payload = {**payload, "history_scope": sorted((member.service.task_id, member.history_target)
                   for member in self.members if member.assignment)}
        for attempt in range(2):
            try:
                response = await worker._bridge("step", self.identity, **payload)
                return response["original"] if response.get("result") == "duplicate" else response
            except Exception as error:
                if attempt or not getattr(error, "transport", False) or not self.members:
                    raise


class ObservationWorker:
    def __init__(self, service):
        self.service = service
        self.task_instance_id = uuid4().hex  # 任务实例编号，独立于可复用槽位和采集段。
        self.translations = TranslationTrack()
        self.history_target = uuid4().hex  # 同一受托目标的连续历史身份，通道开关不改变它。
        self.wakeup = ObservationWake(self)
        self.actions = {}
        self.probes = {}  # probes（本批主动查证的原件索引），待模型确认实际读取。
        self.display_target = None
        self.findings = {}
        self.session_id = None
        self.group = None
        self.episode = None
        self.assignment = None
        self.revision = 0
        self.boundary = 0
        self.changing = False
        self.managed = False
        self.model_block = None  # 模型准入受阻的策略及通道，和采集寿命分离。
        self.model_revision = 0
        self.finding_scope = None
        self.interval = 3
        self.elapsed_ticks = 0
        self.urgent = False
        self.task = None
        self.frozen = None
        self.step_number = 0
        self.display_delivery = None
        self.last_display = None
        self._display_token = None  # _display_token（最新观察卡回执归属）。
        self.outcome = None
        self.progress = None  # 仅用于界面展示，不产生清单通知。
        self.application_receipt = None  # application_receipt（上一批程序应用事实）。
        self.settled = {}  # settled（待随下一批交付的已受理结果），按实例隔离。
        self.action_updates = {}  # action_updates（独立展示动作的迟到结果，待下次普通观察确认）。
        self.failure_reason = None

    @staticmethod
    def validate(assignment):
        fields = {"focus", "wake_voice_when", "wake_root_when"}
        if (not isinstance(assignment, dict) or set(assignment) - {"record_display"} != fields
                or type(assignment.get("record_display", False)) is not bool
                or any(not isinstance(assignment[k], str) or not 0 < len(assignment[k].strip()) <= 2000 for k in fields)):
            raise ValueError("委派须明确观察重点、直接唤醒主语音的条件和唤醒根代理的条件，各限2000字")

    def status(self):
        if not self.session_id:
            return {}
        return {"observer": {"worker_id": self.session_id, "revision": self.revision,
                             "assignment": self.assignment, "status": self.outcome or "running",
                             "interval_ticks": self.interval, "error": self.failure_reason,
                             "model_block": self.model_block["message"] if self.model_block else None,
                             "application_receipt": self.application_receipt}}

    def model_changed(self):
        self.model_revision += 1
        self.model_block = None

    def _policy(self):
        config = self.service.owner.config.screen_observation
        return {
            "requires_images": self.service.capture_images,
            "strategy": getattr(config, "model_strategy", "inherit"),
            "candidates": list(getattr(config, "model_candidates", ())),
            "effort": getattr(config, "reasoning_effort", "auto"),
        }

    def _bridge(self, operation, identity, **values):
        session = self.service.owner.shadow_session
        return session.client.call("observation." + operation, {
            "dsh_session_id": session.dsh_session_id, "voice_session_id": session.voice_session_id,
            "epoch": session.epoch, "worker_id": identity, **values})

    def _bind(self, episode, group):
        self.group = group
        group.members.add(self)
        self.session_id = group.identity
        self.episode = episode
        self.application_receipt = None
        self.step_number = 0
        self.managed = True

    async def open(self, episode, *, group=None, recovery_used=False):
        await self.end()
        if group is not None:
            if not group.members:
                raise ObservationControlError("STALE_WORKER", "指定观察代理已经结束")
            self._bind(episode, group)
            return
        identity = str(uuid4())
        token = self.boundary
        policy = self._policy()
        # 一个业务请求最多恢复一次。传输中断只重取原创建身份，已确认释放的失败可新建一次。
        for attempt in range(1 if recovery_used else 2):
            try:
                result = await self._bridge("open", identity, request_id=identity, model_policy=policy)
            except Exception as error:
                if not getattr(error, "transport", False):
                    raise ObservationControlError("OBSERVER_OPEN_FAILED", str(error)[:240]) from error
                if attempt or recovery_used or token != self.boundary or episode.closed or episode.input_scope_closed:
                    raise ObservationControlError("OUTCOME_UNKNOWN", "观察代理创建回执未知，保留原身份核实") from error
                continue
            if result.get("result") == "duplicate":
                result = result["original"]
            if result.get("result") == "accepted":
                break
            if (result.get("result") == "not_started" and not attempt and not recovery_used
                    and token == self.boundary and not episode.closed and not episode.input_scope_closed):
                identity = str(uuid4())
                continue
            raise ObservationControlError("OBSERVER_OPEN_FAILED", str(result.get("message") or "观察代理创建失败")[:240])
        if token != self.boundary or episode.closed or episode.input_scope_closed:
            await self._bridge("close", identity)
            raise RuntimeError("观察任务已过期")
        self._bind(episode, ObserverSession(identity))

    def _progress_row(self, assignment, instance):
        row = {"id": "observation:" + self.service.task_id, "role": "screen", "run": instance,
               "revision": (self.progress or {}).get("revision", 0) + 1, "title": assignment["focus"],
               "todos": [], "state": "paused" if self.service._user_paused else "running"}
        if self.progress and self.progress["run"] == instance and self.progress.get("summary"):
            row["summary"] = self.progress["summary"]
        return row

    def assign(self, assignment):
        self._revoke_display()
        self.model_changed()
        self.revision += 1
        self.assignment = dict(assignment)
        self.outcome = None
        self.failure_reason = None
        self.application_receipt = None
        # 原修订已确认动作并入对应历史，不再作为新修订的当前状态下发。
        for key, update in self.action_updates.items():
            self.settled[key] = {"动作": [{"动作": update["action"], "投递编号": update["delivery"],
                                            "状态": update["state"]}]}
        self.action_updates.clear()
        self.interval = 3
        self.elapsed_ticks = 0
        self.findings.clear()
        self.last_display = None
        self.display_delivery = None
        self._display_token = None
        self.urgent = False
        self.progress = self._progress_row(assignment, self.task_instance_id)
        self.update_progress("running")

    async def sync_assignment(self, assignment, instance):
        """同目标修订沿用持续会话，宿主先撤销旧修订，才允许下一批运行。"""
        receipt = await self._bridge("revise", self.session_id, request_id=uuid4().hex,
                                     progress=self._progress_row(assignment, instance),
                                     task_id=self.service.task_id, step_number=self.step_number, assignment_revision=self.revision + 1)
        if receipt.get("result") not in ("accepted", "duplicate"):
            raise RuntimeError("观察委派修订未获宿主确认")

    def update_progress(self, state, text=None):
        """程序生成观察摘要，不把界面进度发布为待办或调度事件。"""
        if not self.progress:
            return
        if self.service._user_paused and state == "running":
            state = "paused"
        if text:
            self.progress["summary"] = text
        self.progress["state"] = state
        self.progress["revision"] += 1
        try:
            self.service.owner.history.set_diary_status(self.task_instance_id, state)
        except Exception:
            log.exception("observation.progress_save_failed")

    async def _close_binding(self, client, envelope):
        for attempt in range(3):
            try:
                response = await client.call("observation.close", envelope)
                if response.get("result") in ("accepted", "stale", "duplicate", "not_found"):
                    return
                raise RuntimeError("观察会话归档未获确认")
            except Exception:
                if attempt == 2:
                    log.exception("observation.worker_archive_failed")
                    raise
                await asyncio.sleep(.4 * (attempt + 1))

    def _detach(self):
        self.translations.clear()
        self.settled.clear()
        self._revoke_display()
        if self.session_id:
            self.update_progress(self.outcome or "stopped")
        self.model_changed()
        identity, self.session_id = self.session_id, None
        self.revision += 1
        self.frozen = None
        self.wakeup.release()
        self.actions.clear()
        self.probes.clear()
        self.action_updates.clear()
        self.findings.clear()
        self.assignment = None
        self.episode = None
        if self.task is not None and self.task is not asyncio.current_task():
            self.task.cancel()
        self.task = None
        if identity:
            group, self.group = self.group, None
            group.members.remove(self)
            if not group.members and group.sender and not group.sender.done():
                group.sender.cancel()
            root = self.service.owner.shadow_session
            return self._close_binding(root.client, {"request_id": uuid4().hex, "worker_id": identity,
                "task_id": self.service.task_id, "progress": deepcopy(self.progress), "keep_worker": bool(group.members), "assignment_revision": self.revision,
                **({"application_receipt": deepcopy(self.application_receipt)} if self.application_receipt and self.application_receipt["version"] else {}),
                "dsh_session_id": root.dsh_session_id, "voice_session_id": root.voice_session_id, "epoch": root.epoch})
        return None

    async def end(self):
        closing = self._detach()
        if closing is not None:
            await closing

    def invalidate(self):
        self.boundary += 1
        self.managed = False
        if self.finding_scope:
            self.service.owner.history.secondary_mailbox.invalidate(self.finding_scope)
            self.finding_scope = None
        closing = self._detach()
        if closing is not None:
            task = asyncio.create_task(closing, name="observation-worker-close")
            self.service._closing.add(task)
            task.add_done_callback(self.service._closed)

    def _current(self, revision):
        return (revision == self.revision and self.assignment and not self.changing
                and not self.episode.closed and not self.episode.input_scope_closed
                and self.service.owner.state.listening and self.service.owner.state.input_owner == "asr")

    @staticmethod
    def _ranges(sources):
        return [{"asset_id": row["asset_id"], "from": full_time(row["from"]),
                 "to": full_time(row["to"])} for row in sources]

    def _publish(self, note, wake, request_id, sources, receipt=None):
        if not note:
            return "not_requested"
        batch_id = receipt.get("parent_request_id", request_id) if receipt is not None else request_id
        key = (batch_id, note)
        event = self.findings.get(key)
        if event is not None:
            if receipt is not None:
                receipt.update(finding_id=event["id"], finding_publication="duplicate" if event["published"] else "unconfirmed",
                               notification_id=event["id"])
                if wake and event["published"]:
                    if wake in event["wakes"]:
                        receipt[wake + "_wake"] = event["wakes"][wake]
                    else:
                        receipt["_wake"] = wake
            return "duplicate" if event["published"] else "unconfirmed"
        payload = {"text": note, "task_id": self.service.task_id, "worker_id": self.session_id, "revision": self.revision,
                   "focus": self.assignment["focus"], "finding_id": request_id,
                   "instance": self.task_instance_id, "parent_request_id": batch_id,
                   "ranges": self._ranges(sources)}
        # 一个批次同文只提交一个发现事实，根代理、主语音的通知分别结算。
        event = self.findings[key] = {"id": request_id, "published": False, "wakes": {}}
        ledger = self.service.owner.history
        if receipt is not None:
            receipt.update(finding_id=request_id, finding_publication="unconfirmed")
        seq = ledger.publish_diary(payload)
        event["seq"] = seq  # 同批同文共用日记原件，后续才唤醒根时也可定位。
        payload = ledger.diary_since(seq - 1, 1)[0]
        mailbox = getattr(self.service.owner, "root_mailbox", None)
        if callable(getattr(mailbox, "diary", None)):
            mailbox.diary(seq)
        if not self.finding_scope or not ledger.secondary_mailbox.scope_valid(self.finding_scope):
            self.finding_scope = ledger.secondary_mailbox.new_scope()
        ledger.secondary_mailbox.publish(scope=self.finding_scope, source="screen_observer",
            kind="observation_finding", payload=payload,
            coalesce_key=None if wake == "voice" else self.task_instance_id)
        ledger.persist_state()
        event["published"] = True
        # 独立唤醒可能先于正式提交。按发布时机交接，同文重入由上面的批次身份去重。
        self.settled.setdefault(batch_id, {}).setdefault("发现", []).append(note)
        self.update_progress(self.outcome or "running", note)
        if receipt is not None:
            receipt["finding_publication"] = "published"
        if receipt is not None and wake:
            receipt["_wake"] = wake  # 待整批应用及停止结算后才执行调度。
        return "published"

    def _new_receipt(self, request_id, revision):
        root = self.service.owner.shadow_session
        return {"request_id": request_id, "task_id": self.service.task_id, "worker_id": self.session_id, "assignment_revision": revision,
                "step_number": self.step_number, "voice_session_id": root.voice_session_id,
                "dsh_session_id": root.dsh_session_id, "epoch": root.epoch,
                "version": 0, "status": "running", "validation": "not_requested", "capture": "active",
                "finding_publication": "not_requested", "root_wake": "not_requested", "voice_wake": "not_requested",
                "materials": "retained", "display": {"state": "not_requested"}, "needs_root": False,
                "notification_id": request_id}

    def _record_receipt(self, receipt):
        """只记录程序事实；不额外启动模型，也不把投递视为实际消费。"""
        root = self.service.owner.shadow_session
        if (root.voice_session_id, root.epoch, root.dsh_session_id) != (receipt["voice_session_id"], receipt["epoch"], receipt["dsh_session_id"]):
            return
        wake = receipt.pop("_wake", None)
        if self.session_id != receipt["worker_id"] or self.revision != receipt["assignment_revision"] or self.changing:
            if receipt.get("action_id"):
                receipt["status"] = "superseded"
            wake = None  # 旧委派已发生的事实可保存，尚未执行的模型调度不能跨修订执行。
        needs_root = receipt["status"] != "superseded" and (receipt["status"] == "blocked"
            or bool(receipt.get("error")) or receipt["display"]["state"] in {"failed", "rejected", "unavailable"})
        event = next((event for event in self.findings.values() if event["id"] == receipt.get("finding_id")), None)
        previous_root = event["wakes"].get("root") if event and receipt["notification_id"] == event["id"] else None
        notify_root = (wake == "root" and previous_root is None) or needs_root
        receipt["version"] += 1
        if notify_root:
            receipt["root_wake"] = "requested"
        elif previous_root is not None and (wake == "root" or needs_root or not receipt.get("parent_request_id")):
            receipt["root_wake"] = previous_root
        if wake == "voice":
            receipt["voice_wake"] = "requested"
        elif event and not receipt.get("parent_request_id") and "voice" in event["wakes"]:
            receipt["voice_wake"] = event["wakes"]["voice"]
        # 所有展示/停止结果已固定；先入根事实，再请求调度，均无额外模型步骤。
        related_actions = self.frozen and self.frozen[0] == receipt["request_id"] and self.actions
        relevant = (receipt.get("action_id") is not None or related_actions
                    or receipt["finding_publication"] in {"published", "duplicate"} or receipt["status"] != "running"
                    or receipt["display"]["state"] not in {"not_requested", "unchanged"} or receipt.get("error"))
        context_saved = True
        notice_id = None
        if wake or notify_root:
            try:
                before_wake = {**deepcopy(receipt), "id": f'{receipt["request_id"]}:receipt:{receipt["version"]}:before-wake'}
                if notify_root and wake == "root" and event and event["published"]:
                    before_wake["wake_diary_seq"] = event["seq"]
                ledger = self.service.owner.history
                ledger.commit_runtime_context("observation_receipt", before_wake)
                if notify_root:
                    notice_id = ledger.publish_observation_notice(before_wake, explicit=wake == "root")
                ledger.persist_state()
            except Exception:
                context_saved = False
                log.exception("observation.receipt_context_failed")
        if notify_root:
            mailbox = self.service.owner.root_mailbox
            if not context_saved or not notice_id or mailbox is None or mailbox.closed:
                receipt["root_wake"] = "unavailable"
            else:
                try:
                    mailbox.trigger("screen_observer", notice_id)
                    receipt["root_wake"] = "queued"
                except Exception as error:
                    receipt["root_wake"] = "unconfirmed"
                    receipt["notification_error"] = str(error)
                    log.exception("observation.root_wake_failed")
        if wake == "voice":
            try:
                self.episode._wake("OBSERVATION_FINDING_READY")
            except Exception as error:
                receipt["voice_wake"] = "unconfirmed"
                receipt["notification_error"] = str(error)
                log.exception("observation.voice_wake_failed")
        if event and receipt["notification_id"] == event["id"]:
            if notify_root:
                event["wakes"]["root"] = receipt["root_wake"]
            if wake == "voice":
                event["wakes"]["voice"] = receipt["voice_wake"]
        if receipt.get("action") in {"wake_root", "wake_voice"} and receipt.get("finding_id"):
            destination = receipt["action"].removeprefix("wake_")
            receipt["action_state"] = receipt[destination + "_wake"] if receipt[destination + "_wake"] != "not_requested" else receipt["finding_publication"]
        elif receipt.get("action") in {"show_floating_display", "clear_floating_display"} and not receipt.get("action_error"):
            receipt["action_state"] = receipt["display"]["state"]
        receipt["needs_root"] = needs_root or receipt["root_wake"] in {"unavailable", "unconfirmed"} or receipt["voice_wake"] == "unconfirmed"
        receipt["id"] = f'{receipt["request_id"]}:receipt:{receipt["version"]}'
        snapshot = deepcopy(receipt)
        if notice_id:
            snapshot["root_notice_id"] = notice_id
        if notify_root and wake == "root" and event and event["published"]:
            # wake_diary_seq（本次唤醒的日记序号）仅随首次通知，普通回执不重复携带。
            snapshot["wake_diary_seq"] = event["seq"]
        latest = self.application_receipt
        is_latest = self.session_id == receipt["worker_id"] and (
                self.revision == receipt["assignment_revision"] and (latest is None or receipt["step_number"] >= latest["step_number"])
                or latest and latest["request_id"] == receipt["request_id"])
        if is_latest and not receipt.get("parent_request_id"):
            self.application_receipt = snapshot
        if relevant:
            try:
                ledger = self.service.owner.history
                late_notice = None
                if snapshot["needs_root"] and not notice_id:
                    # 例如主语音唤醒失败或根尚未收到原通知，保留待处理的业务事实。
                    late_notice = ledger.publish_observation_notice(snapshot)
                    if late_notice:
                        snapshot["root_notice_id"] = late_notice
                ledger.commit_runtime_context("observation_receipt_delivery", snapshot)
                ledger.persist_state()
                mailbox = getattr(self.service.owner, "root_mailbox", None)
                if late_notice and mailbox is not None and not mailbox.closed:
                    mailbox.trigger("screen_observer", late_notice)
            except Exception:
                log.exception("observation.receipt_context_failed")
        task = asyncio.create_task(self._send_receipt(root.client, snapshot), name="observation-application-receipt")
        self.service._closing.add(task)
        task.add_done_callback(self.service._closed)

    async def _send_receipt(self, client, receipt):
        envelope = {key: receipt[key] for key in ("worker_id", "voice_session_id", "dsh_session_id", "epoch")}
        envelope.update(request_id=receipt["id"], application_receipt=receipt)
        if self.session_id == receipt["worker_id"] and self.revision == receipt["assignment_revision"]:
            envelope["progress"] = deepcopy(self.progress)
        for attempt in range(3):
            try:
                result = await client.call("observation.receipt", envelope)
                if result.get("result") in ("accepted", "duplicate", "stale", "not_found"):
                    return
                raise RuntimeError(str(result.get("message") or "程序应用回执未获确认"))
            except Exception:
                if attempt == 2:
                    log.exception("observation.receipt_delivery_failed")
                    return
                await asyncio.sleep(.4 * (attempt + 1))

    def _revoke_display(self, *, keep_visible=False):
        self._display_token = None
        self.last_display = self.display_delivery = None
        display = getattr(self.service.owner, "floating_display", None)
        if self.session_id and display is not None:
            display.revoke_observation((self.session_id, self.service.task_id, self.revision), keep_visible=keep_visible)

    async def _apply_display(self, display, target, delivery, episode, request_id, card, receipt, revision):
        if card is None:
            return
        if card.error:
            receipt["display"] = {"state": "rejected", "reason": f"display（图文展示）：{card.error}"
                "展示须提供非空正文和 duration_seconds（展示秒数，5 至 60 的整数），清除只传 cancel（清除标记）为真。"}
        elif not target:
            receipt["display"] = {"state": "unavailable", "reason": "本批冻结时没有可用的展示连接。"}
        elif not self._current(revision):
            receipt["display"] = {"state": "superseded", "reason": "原观察任务已失效。"}
        elif card == self.last_display:
            receipt["display"] = {"state": "unchanged", "delivery": self.display_delivery}
        else:
            receipt["display"] = {"state": "pending"}
            token = self._display_token = object()
            terminal = {"rejected", "expired", "cleared", "superseded", "failed"}
            def received(value):
                request_audit.write_record("observation_display", request_id=request_id, status=value["status"])
                previous_state = receipt["display"]["state"]
                receipt["display"] = {"state": value["status"], "delivery": value["delivery"], "reason": value.get("reason")}
                if self._display_token is token and self._current(revision):
                    self.display_delivery = value["delivery"]
                    self.last_display = None if value["status"] in terminal else card
                if value["status"] in {"rejected", "failed"}:
                    receipt["notification_id"] = request_id + ":display"
                if receipt["version"]:
                    prior_version = receipt["version"]
                    self._record_receipt(receipt)
                    # 已给独立工具返回过结果的展示，异步状态变化随下次普通观察交付。
                    if (receipt["version"] > prior_version and previous_state != value["status"]
                            and receipt.get("action") in {"show_floating_display", "clear_floating_display"}
                            and self.session_id == receipt["worker_id"] and self.revision == revision
                            and self.assignment):
                        update = {"action_id": receipt["action_id"], "action": receipt["action"],
                                  "state": value["status"], "receipt_id": receipt["id"],
                                  "parent_request_id": receipt["parent_request_id"], "delivery": value["delivery"]}
                        if value.get("reason"):
                            update["reason"] = str(value["reason"])[:240]
                        self.action_updates[receipt["id"]] = update
            try:
                submitted = await display.submit(target, episode.episode_id, request_id, card, on_receipt=received,
                    observation_key=(self.session_id, self.service.task_id, revision))
            except Exception as error:
                receipt["display"] = {**receipt["display"], "state": "failed", "reason": str(error)}
                if self._display_token is token and self._current(revision):
                    self.display_delivery = receipt["display"].get("delivery")
                    self.last_display = None
                log.exception("observation.display_delivery_failed")
            else:
                if submitted is None:
                    if self._display_token is token:
                        self.last_display = self.display_delivery = None
                    receipt["display"] = {"state": "unavailable", "reason": "投递前原展示目标已失效。"}
                else:
                    receipt["display"].setdefault("delivery", submitted)
                    if self._display_token is token and self._current(revision):
                        self.display_delivery = receipt["display"]["delivery"]
                        self.last_display = None if receipt["display"]["state"] in terminal else card
        if receipt["display"]["state"] in {"failed", "rejected", "unavailable"}:
            receipt["notification_id"] = request_id + ":display"

    @staticmethod
    def _validate_decision(decision, previous_interval):
        """桥接接收边界沿用严格字段校验，错误明确定位字段及实际类型。"""
        def invalid(path, expected, actual):
            raise ValueError(f"{path}（观察字段）：预期 {expected}；实际类型 {type(actual).__name__}（程序类型）")
        if not isinstance(decision, dict):
            invalid("decision", "对象", decision)
        for key in decision.keys() - {"status", "finding", "interval_ticks", "translations"}:
            invalid(str(key), "新版观察提交字段", decision[key])
        if not isinstance(decision.get("translations", []), list):
            invalid("translations", "逐句译文列表", decision["translations"])
        status, note = decision.get("status"), decision.get("finding")
        interval = decision.get("interval_ticks", previous_interval)
        if status not in ("running", "completed", "blocked"):
            invalid("status", "进行中、完成或受阻", status)
        if type(interval) is not int or not 1 <= interval <= 10:
            invalid("interval_ticks", "1至10的整数", interval)
        if note is not None and (not isinstance(note, str) or not 0 < len(note.strip()) <= 2000):
            invalid("finding", "空值或去除首尾空白后1至2000字符的字符串", note)
        if status != "running" and not note:
            invalid("finding", "完成或受阻所需的非空原因", note)
        return status, note.strip() if note else None, interval

    async def snapshot(self, request_id, voice_session_id, snapshot, **parameters):
        """snapshot（主动单帧）复用当前受托采集段和历史原件租约。"""
        if not request_id or (set(parameters) - {"offset", "limit", "transmitted_updates"}
                              or parameters.get("offset", 0) != 0):
            raise ValueError("主动取图只接受受托任务和可选的重点区域名称")
        service = self.service
        capture = self.capture_scope(request_id)
        cycle = service.active_cycle(voice_session_id)
        if (cycle is None or cycle.cycle_id != capture or not service.capture_images
                or service._user_paused or service.bound_archive(voice_session_id) is not cycle.archive):
            raise RuntimeError("受托图片通道未运行")
        name = None if snapshot is True else snapshot
        if name is None and service._watch_regions and "algorithm" in service._watch_regions[0]:
            name = service._watch_regions[0]["name"]
        if snapshot is not True and (not isinstance(name, str) or not name.strip()
                or name not in {r["name"] for r in service.watch_regions_status()["watch_regions"]}):
            raise ValueError("请指定当前有效的区域名称。省略名称时，独立区域任务查证首区，其他任务查证主画面")
        asset = await cycle.snapshot(name)
        if (service.active_cycle(voice_session_id) is not cycle or service._user_paused
                or self.capture_scope(request_id) != capture):
            raise RuntimeError("取图期间观察任务已变化")
        identity = asset["snapshot_id"]
        self.probes[identity] = asset
        return {"cycle_id": cycle.archive.cycle_id, "snapshot_id": identity,
                "assets": [asset], "next_offset": None}

    def _read_probes(self, ids):
        if not isinstance(ids, list) or any(not isinstance(k, str) or k not in self.probes for k in ids):
            raise ValueError("主动查证回执不属于当前观察批次")
        return [self.probes[k] for k in dict.fromkeys(ids)]

    async def act(self, request_id, action_id, action, parameters, *, transmitted_updates=None, seen_probes=None):
        """独立工具只在原受托请求中生效。重复投递返回原执行事实，不自动重做。"""
        if (not self.frozen or self.frozen[0] != request_id or not self._current(self.frozen[1])
                or not isinstance(action_id, str) or not 0 < len(action_id) <= 1024
                or not isinstance(parameters, dict)):
            raise RuntimeError("观察动作的任务身份已失效")
        if action_id in self.actions:
            original, args, result, finished = self.actions[action_id]
            if original != action or args != parameters:
                raise ValueError("同一动作编号不能复用不同参数")
            await asyncio.shield(finished)
            return result
        revision = self.revision
        instance = self.task_instance_id
        receipt = self._new_receipt(f"{request_id}:action:{action_id}", revision)
        receipt.update(parent_request_id=request_id, action_id=action_id, action=action)
        result = {"state": "pending", "action": action}
        finished = asyncio.get_running_loop().create_future()
        self.actions[action_id] = (action, deepcopy(parameters), result, finished)
        try:
            if action in ("show_floating_display", "clear_floating_display"):
                if action == "clear_floating_display" and parameters:
                    raise ValueError("清除展示无需参数")
                if action == "show_floating_display" and "content" not in parameters:
                    raise ValueError("展示缺少正文")
                if (action == "show_floating_display" and isinstance(parameters.get("content"), str)
                        and "](observation:图" in parameters["content"]):
                    # 模型可直接引用本批图号。交给展示模块前恢复真实归档地址。
                    selected = self.wakeup.selected(request_id, transmitted_updates or [])
                    refs = {row["short_id"]: f'{version.view["cycle_id"]}/{row["asset_id"]}'
                            for version in selected for row in version.sources
                            if "sha256" in row and "short_id" in row}
                    parameters = {**parameters, "content": re.sub(r"(?<=\]\(observation:)图[0-9]+(?=\))",
                        lambda match: refs.get(match[0], match[0]), parameters["content"])}
                card = parse_display([parameters if action == "show_floating_display" else {"cancel": True}])
                display = self.service.owner.floating_display
                await self._apply_display(display, self.display_target, display.delivery, self.episode,
                                          receipt["request_id"], card, receipt, revision)
                result.update(receipt["display"])
            elif action in ("wake_root", "wake_voice"):
                text = parameters.get("content")
                if set(parameters) != {"content"} or not isinstance(text, str) or not 0 < len(text.strip()) <= 4096:
                    raise ValueError("唤醒动作须提供有效正文")
                destination = "root" if action == "wake_root" else "voice"
                selected = self.wakeup.selected(request_id, [] if transmitted_updates is None else transmitted_updates)
                sources = [row for version in selected for row in version.sources]
                sources.extend(self._read_probes([] if seen_probes is None else seen_probes))
                receipt["ranges"] = self._ranges(sources)
                self._publish(text.strip(), destination, receipt["request_id"], sources, receipt)
                result["state"] = receipt["finding_publication"]
                result["finding_id"] = receipt["finding_id"]
            elif action in ("structure_query", "structure_watch"):
                # 原生读取可与暂停并行，采集段和委派版本在返回前再次核验。
                if not self._current(revision) or not self.frozen or self.frozen[0] != request_id:
                    raise RuntimeError("观察委派已经修订")
                capture = self.capture_scope(request_id)
                handler = self.service.structure_query if action == "structure_query" else self.service.structure_watch
                data = await handler(**parameters)
                if self.capture_scope(request_id) != capture:
                    raise RuntimeError("控件查证期间受托目标已变化")
                result.update(state="applied")
                result.update(data)
                if action == "structure_query" and data.get("material_id"):
                    result["probe_id"] = action_id
                    self.probes[action_id] = {"asset_id": data["material_id"], "from": data["from"],
                                              "to": data["to"]}
            elif action == "observation_capture":
                async with self.service._control_lock:
                    if not self._current(revision) or not self.frozen or self.frozen[0] != request_id:
                        raise RuntimeError("观察委派已经修订")
                    applied = await self.service.adjust_channels(self.episode, parameters)
                    receipt["capture_revision"] = self.service.capture_revision
                    result.update(state="applied", capture_revision=self.service.capture_revision)
                    if "watch_regions" in parameters:
                        result.update(self.service.watch_regions_status(), state="applied" if applied else "unconfirmed")
                        receipt.update(self.service.watch_regions_status())
            else:
                raise ValueError("未知观察动作")
            receipt["action_state"] = result["state"]
            self._record_receipt(receipt)
            result["receipt_id"] = receipt["id"]
            if receipt.get("notification_error"):
                result["reason"] = receipt["notification_error"]
            if action in ("wake_root", "wake_voice"):
                result["state"] = receipt["action_state"]
            return result
        except (Exception, asyncio.CancelledError) as error:
            result.update(state="unconfirmed", reason="请检查原动作回执，不自动重做。")
            if not receipt["version"]:
                receipt.update(action_state="unconfirmed", action_error=str(error))
                self._record_receipt(receipt)
                result["receipt_id"] = receipt.get("id")
            raise
        finally:
            if instance == self.task_instance_id and self.session_id == receipt["worker_id"] and action != "structure_query":
                # 整批取消也不能抹掉已经执行的动作。独立编号与迟到的展示版本分别交接。
                fact = {"动作": action, "状态": result["state"]}
                if result.get("delivery") is not None:
                    fact["投递编号"] = result["delivery"]
                if result.get("reason"):
                    fact["原因"] = result["reason"]
                self.settled[receipt["request_id"]] = {"动作": [fact]}
            finished.set_result(None)

    def frozen_subtitles(self, request_id, asset_ids):
        if not self.frozen or not self._current(self.frozen[1]):
            raise RuntimeError("观察请求的材料快照已过期")
        update = self.wakeup.versions.get(request_id)
        rows = self.frozen[2] if request_id == self.frozen[0] else update.rows if update else {}
        if not rows or not isinstance(asset_ids, list) or any(not isinstance(k, str) or k not in rows for k in asset_ids):
            raise RuntimeError("观察请求的材料快照已过期")
        # 图片原件已单独冻结。配对字幕不得夹带原件摘要、分格索引与设备几何。
        return [{field: rows[k][field] for field in ("asset_id", "audio_transcripts", "audio_status", "audio_gaps")
                 if field in rows[k]} for k in asset_ids]

    def capture_scope(self, request_id):
        """capture_scope（实际采集段授权）：归档相同也不能跨窗口或跨委派读取。"""
        if not self.frozen or self.frozen[0] != request_id or not self._current(self.frozen[1]):
            raise RuntimeError('历史查询的观察任务已过期')
        captures = {row.get('capture_cycle_id', row['cycle_id']) for row in self.frozen[2].values()}
        cycle = self.service.cycle
        if cycle is None or captures != {cycle.cycle_id}:
            raise RuntimeError('历史查询不属于当前受托采集段')
        return cycle.cycle_id

    def target_lost(self, reason, receipt=None):
        if not self._current(self.revision):
            return
        standalone = receipt is None
        receipt = receipt or self._new_receipt(uuid4().hex, self.revision)
        if standalone:
            receipt["capture"] = "invalidated"
        receipt.update(status="blocked", error=reason, needs_root=True, notification_id=uuid4().hex)
        self.application_receipt = deepcopy(receipt)
        self.outcome = "blocked"
        self.failure_reason = reason
        try:
            receipt["failure_notification"] = self._publish(reason, "root", receipt["notification_id"], [])
            receipt["_wake"] = "root"
        except Exception as error:
            receipt["failure_notification"] = "failed"
            receipt["notification_error"] = str(error)
            log.exception("observation.blocked_notification_failed")
        self.update_progress("blocked", reason)
        self._revoke_display()
        self.assignment = None
        self.revision += 1
        self.action_updates.clear()
        if standalone:
            self._record_receipt(receipt)

    def major(self):
        self.urgent = True
        if self.episode is not None:
            self.tick(self.episode, heartbeat=False)

    def tick(self, episode, *, heartbeat=True):
        self.wakeup.tick(episode, heartbeat=heartbeat)

    async def _stop_blocked(self, error, receipt=None):
        revision = self.revision
        async with self.service._control_lock:
            if self._current(revision):
                receipt = receipt or self._new_receipt(uuid4().hex, revision)
                receipt["capture"] = "stopping"
                try:
                    self.target_lost("无法继续观察：" + error[:2000], receipt)
                finally:
                    try:
                        await self.service.control(self.episode, "stop")
                        receipt["capture"] = "stopped"
                    except Exception as stop_error:
                        receipt["capture"] = "stop_failed"
                        receipt["stop_error"] = str(stop_error)
                        log.exception("observation.blocked_stop_failed")
                    self._record_receipt(receipt)

    def _resume_ready(self, episode, revision):
        if self._current(revision):
            self.tick(episode, heartbeat=False)

    async def _evaluate(self, revision):
        if not self._current(revision):
            return
        service = self.service
        episode = self.episode
        request_id = uuid4().hex
        display = service.owner.floating_display
        target = display.target()
        receipt = self._new_receipt(request_id, revision)
        try:
            initial = self.wakeup.freeze(request_id)
            if initial is None:
                return
            channel = getattr(initial.cycle, "structure", None)
            packet = initial.packet()
            assets = packet.get("reference", {}).get("assets", [])
            self.display_target = target
            self.actions.clear()
            self.probes.clear()
            self.findings.clear()
            assignment = {**self.assignment, "device_id": service.cycle.device_id,
                          "task_id": service.task_id, "capture_structure": service.capture_structure, "capture_images": service.capture_images, "capture_audio": service.capture_audio,
                          "allowed_channels": dict(service.allowed_channels), "capture_revision": service.capture_revision,
                          "window": {"class_name": service._window["class_name"]} if service._window else None,
                          "structure_scope": channel.capabilities["scope"] if channel else None,
                          "structure_property": channel.capabilities.get("property") if channel else None,
                          "region": service._region, "monitor_id": service._monitor_id,
                          **service.watch_regions_status()}
            if not service.audio_available:
                assignment.pop("capture_audio", None)
                assignment["allowed_channels"].pop("capture_audio", None)
            self.frozen = (request_id, revision, initial.rows)
            self.step_number += 1
            receipt["step_number"] = self.step_number
            policy, model_revision = self._policy(), self.model_revision
            values = dict(request_id=request_id, model_policy={**policy, "requires_images": bool(assets)}, step_number=self.step_number, assignment_revision=revision, assignment=assignment,
                          observation_protocol=2, audio_available=service.audio_available, capture_cycle_id=initial.cycle.cycle_id, **packet)
            if self.application_receipt is not None:
                values["application_receipt"] = deepcopy(self.application_receipt)
            settled = dict(self.settled)
            if settled:
                values["settled"] = settled
            action_updates = list(self.action_updates.values())
            if action_updates:
                values["action_updates"] = deepcopy(action_updates)
            request_audit.write_record("observation_dispatch", request_id=request_id,
                images=len(assets), capture_to=max((a["to"] for a in assets), default=None))
            response = await self.group.submit(self, values)
            if response.get("result") == "accepted":
                # 只结算实际获确认的快照，等待响应时新到账的动作事实留给后续观察。
                for key in settled:
                    self.settled.pop(key, None)
                for update in action_updates:
                    self.action_updates.pop(update["receipt_id"], None)
            if not self._current(revision):
                return
            if (response.get("result") == "not_started"
                    and response.get("code") == "OBSERVATION_MODEL_UNAVAILABLE"):
                if self.model_revision != model_revision or policy != self._policy():
                    return
                message = str(response.get("message") or "当前观察模型不兼容")[:240]
                self.model_block = {"policy": policy, "images": bool(assets), "message": message}
                receipt.update(error_code=response["code"], error=message + " 已保留采集和未消费材料，请调整模型或委派。")
                self._record_receipt(receipt)
                return
            receipt["validation"] = "rejected"
            if response.get("result") != "accepted":
                receipt["error_code"] = str(response.get("code") or "OBSERVATION_REQUEST_REJECTED")
                raise ValueError(f'[{receipt["error_code"]}] ' + str(response.get("message") or "观察请求未获确认"))
            decision = response["decision"]
            status, note, interval = self._validate_decision(decision, self.interval)
            receipt.update(validation="accepted", status=status)
            self.interval = interval
            claimed = response.get("consumed_updates", {}).get(service.task_id, [])
            consumed = self.wakeup.selected(request_id, claimed)
            sources = [item for version in consumed for item in version.sources]
            sources.extend(self._read_probes(response.get("seen_probes", [])))
            receipt["consumed_updates"] = claimed
            receipt["ranges"] = self._ranges(sources)
            translations = self.translations.record(self, request_id, sources,
                                                    decision.get("translations", []), receipt)
            request_audit.write_record("observation_result", request_id=request_id,
                translation_count=len(translations), translation_unmatched=receipt.get("translation_unmatched", 0),
                capture_to=max((row["to"] for row in sources), default=None), status=status)
            if translations:
                self.settled.setdefault(request_id, {})["译文"] = [[full_time(at), text] for at, _, text in translations]
            self._publish(note, "root" if status == "blocked" else None, request_id, sources, receipt)
            self.update_progress(status, note or (translations[-1][2] if translations else None))
            for version in consumed:
                version.consume(service)
            receipt["materials"] = "consumed"
            # 日记沿用已发布的正文，未产生新发现的观察也保留结算范围。
            try:
                ledger = service.owner.history
                ledger.commit_runtime_context("observation_submission", {
                    "observation_protocol": 2, "submitted_at": datetime.now(timezone.utc).isoformat(),
                    **{key: receipt[key] for key in ("request_id", "worker_id", "task_id", "assignment_revision",
                        "step_number", "status", "materials", "consumed_updates")},
                    "capture_cycle_id": initial.cycle.cycle_id, "instance": self.task_instance_id,
                    "finding_id": receipt.get("finding_id"),
                    **({"translation_ids": [t[1] for t in translations]} if translations else {}),
                    "ranges": self._ranges(sources),
                })
                ledger.persist_state()
            except Exception:
                log.exception("observation.diary_failed")
            if translations and self._current(revision):
                at, _, latest = translations[-1]
                if self.translations.latest is None or at > self.translations.latest:
                    self.translations.latest = at
                    text = " ".join(latest.splitlines())
                    card = parse_display([{"content": text if len(text) <= 500 else text[:499] + "…",
                                           "duration_seconds": 12}])
                    await self._apply_display(display, target, display.delivery, episode, request_id,
                                              card, receipt, revision)
            if not self._current(revision):
                receipt.update(status="superseded", capture="not_owned")
                receipt.pop("_wake", None)
                self._record_receipt(receipt)
                return
            if status == "running" and "capture_changes" in response:
                async with service._control_lock:
                    if self._current(revision):
                        try:
                            await service.adjust_channels(episode, response["capture_changes"])
                            receipt["capture_revision"] = service.capture_revision
                        except ValueError as error:
                            receipt["capture_error"] = str(error)
            if status == "blocked":
                # 新协议受阻只暂停推理。有效采集独立运行，等待根代理修订。
                self.outcome = status
                self.failure_reason = note
                self._record_receipt(receipt)
                return
            if status != "running":
                async with service._control_lock:
                    if self._current(revision):
                        self._revoke_display(keep_visible=status == "completed")
                        self.assignment = None
                        self.outcome = status
                        try:
                            await service.control(episode, "stop")
                            receipt["capture"] = "stopped"
                        except Exception as error:
                            self.outcome = "blocked"
                            self.failure_reason = str(error)
                            receipt.update(status="blocked", capture="stop_failed", error=str(error), notification_id=request_id + ":stop")
                            self.update_progress("blocked")
                            log.exception("observation.terminal_stop_failed")
            self._record_receipt(receipt)
            if status == "running" and (self.urgent or self.elapsed_ticks >= self.interval):
                # 已到节拍时在本次任务释放后接续。无新材料不调用模型。
                asyncio.get_running_loop().call_soon(self._resume_ready, episode, revision)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.exception("observation.worker_failed")
            if self._current(revision):
                receipt.setdefault("error_code", "OBSERVATION_DECISION_INVALID" if receipt["validation"] == "rejected" else "OBSERVATION_APPLICATION_FAILED")
                await self._stop_blocked(str(error), receipt)
        finally:
            if self.frozen and self.frozen[0] == request_id:
                self.frozen = None
                self.actions.clear()
                self.probes.clear()
                self.findings.clear()
                self.display_target = None
            if request_id in self.wakeup.versions:
                self.wakeup.release()
