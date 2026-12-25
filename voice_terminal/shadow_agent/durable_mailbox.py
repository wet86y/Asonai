"""Durable DSH-to-Voice event mailbox（持久语音事件信箱）."""

from __future__ import annotations

import asyncio
from dataclasses import asdict
import json
import os
from pathlib import Path
from uuid import uuid4

from .contracts import DurableVoiceEvent


class DurableVoiceMailbox:
    """Persist accepted events before acknowledging their DSH publisher."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = asyncio.Lock()
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            document = {}
        if not isinstance(document, dict):
            raise ValueError("Voice 信箱文件格式无效。")
        self._pending = dict(document.get("pending") or {})
        self._delivered = list(document.get("delivered") or [])
        # clarification（根待答状态）和问题同批落盘。主语音领取问题不结清待答状态。
        self._clarification = document.get("clarification") or {}
        self._clarification_queue = set(document.get("clarification_queue") or ())

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(f".{self.path.name}.{uuid4().hex}.tmp")
        temporary.write_text(json.dumps({
            "schema_version": 1,
            "pending": self._pending,
            "delivered": self._delivered[-4096:],
            "clarification": self._clarification,
            "clarification_queue": sorted(self._clarification_queue),  # 待送问题，随实际投递移除。
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temporary, self.path)

    def clarification(self, execution: str | None) -> dict | None:
        """仅向原执行范围提供当前问题，评估结束不会改变执行范围。"""
        state = self._clarification
        if execution and execution == state.get("execution") and state.get("question"):
            return {"question": state["question"], "options": list(state["options"])}
        return None

    @property
    def has_clarification(self) -> bool:
        return bool(self._clarification.get("question"))

    def clarification_floor(self, execution):
        """提问前的交流修订。旧存档没有时间依据时只沿用已登记的续接。"""
        if self.clarification(execution):
            return self._clarification.get("after")
        return None

    def pending_question(self, event_id: str) -> bool:
        return event_id in self._clarification_queue

    async def update_clarification(self, execution: str, version: tuple[int, int],
                                   event_id: str, question: DurableVoiceEvent | None, *, after=None) -> str:
        """同一次询问可多次追问。关闭只撤下尚未送出的相关问题，保留版本避免旧操作复活。"""
        async with self._lock:
            last = self._clarification
            same = last.get("execution") == execution
            update = {"execution": execution, "version": list(version), "event_id": event_id}
            if question is not None:
                update.update(question=question.text, options=list(question.payload.get("options", [])))
            if same and version <= tuple(last["version"]):
                if version < tuple(last["version"]):
                    return "stale"
                return "duplicate" if {k: v for k, v in last.items() if k != "after"} == update else "conflict"
            if question is not None and after is not None:
                update["after"] = after
            if event_id in self._delivered or event_id in self._pending:
                return "duplicate"
            pending = self._pending.copy()
            previous_queue = self._clarification_queue
            queue = previous_queue.copy()
            if not same or question is None:
                # 只清理本工具登记的待送问题。正式提醒、终态和其他来源不受影响。
                for key in queue:
                    pending.pop(key, None)
                queue.clear()
            if question is not None:
                pending[event_id] = asdict(question)
                queue.add(event_id)
            previous_pending = self._pending
            self._pending, self._clarification, self._clarification_queue = pending, update, queue
            try:
                self._save()
            except BaseException:
                self._pending, self._clarification, self._clarification_queue = previous_pending, last, previous_queue
                raise
            return "accepted"

    def deliverable(self, event_id: str, execution: str | None) -> bool:
        """换代或用户撤销之后，不再播报失效的旧问题。"""
        return event_id in self._pending and (
            event_id not in self._clarification_queue or self.clarification(execution) is not None)

    async def publish(self, event: DurableVoiceEvent) -> str:
        async with self._lock:
            if event.event_id in self._delivered:
                return "duplicate"
            current = self._pending.get(event.event_id)
            value = asdict(event)
            if current is not None:
                return "duplicate" if current == value else "conflict"
            self._pending[event.event_id] = value
            try:
                self._save()
            except BaseException:
                self._pending.pop(event.event_id, None)
                raise
            return "accepted"

    async def pending(self) -> list[DurableVoiceEvent]:
        async with self._lock:
            return [DurableVoiceEvent(**value) for value in self._pending.values()]

    async def acknowledge(self, event_id: str) -> None:
        async with self._lock:
            previous_pending = dict(self._pending)  # previous_pending（落盘失败时恢复的待投递事件）。
            previous_delivered = list(self._delivered)  # previous_delivered（原有已确认事件标识）。
            if self._pending.pop(event_id, None) is not None:
                was_question = event_id in self._clarification_queue
                self._clarification_queue.discard(event_id)
                self._delivered.append(event_id)
                self._delivered = self._delivered[-4096:]
                try:
                    self._save()
                except BaseException:
                    self._pending, self._delivered = previous_pending, previous_delivered
                    if was_question:
                        self._clarification_queue.add(event_id)
                    raise
