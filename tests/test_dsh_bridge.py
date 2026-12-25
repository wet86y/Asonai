from __future__ import annotations

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

from voice_terminal.dsh.bridge import DshBridgeClient, DshBridgeError, DshMappingStore, DshShadowAgentSession
from voice_terminal.shadow_agent.contracts import (
    ShadowContextFrame,
    ShadowContextSnapshot,
    ShadowContextUpdate,
)


def test_task_api_keeps_configured_timeout_and_long_observation_uses_its_own_route():
    client = DshBridgeClient(origin="http://127.0.0.1:3081", token="isolated-test-token" * 2, timeout_ms=2500)
    calls = []

    def response(request, *, timeout):
        calls.append((request.full_url, timeout))
        return io.BytesIO(b'{"protocol_version":"2.0","result":"accepted"}')

    with patch("urllib.request.urlopen", side_effect=response):
        assert asyncio.run(client.task_api("PATCH", "tasks/example", {"text": "稍后再检查"}))["result"] == "accepted"
        asyncio.run(client.call("observation.step", {}))
        asyncio.run(client.health())
    assert calls == [(client.origin + "/api/voice-terminal-wake/v1/tasks/example", 2.5),
                     (client.origin + "/api/voice-terminal-shadow/v1/observation.step", 120),
                     (client.origin + "/api/voice-terminal-shadow/v1/health", 2.5)]


def test_large_context_keeps_complete_escaped_unicode_payload():
    client = DshBridgeClient(origin="http://127.0.0.1:3081", token="isolated-test-token" * 2, timeout_ms=2500)
    sample = "代码🙂\\n" * 200000

    def receive(request, *, timeout):
        assert request.get_header("Content-type") == "application/x-voice-context-chunks"
        chunks = list(request.data)
        assert any(isinstance(chunk, memoryview) for chunk in chunks)
        data = io.BytesIO(b"".join(chunks))
        assert len(data.getbuffer()) == int(request.get_header("Content-length"))
        pieces = []
        while True:
            length = data.read(4)
            assert len(length) == 4
            n = int.from_bytes(length, "big")
            if not n:
                break
            pieces.append(data.read(n))
        assert len(pieces) > 1 and not data.read()
        assert json.loads(b"".join(pieces))["text"] == sample
        return io.BytesIO(b'{"protocol_version":"2.0","result":"accepted"}')

    with patch("urllib.request.urlopen", side_effect=receive):
        asyncio.run(client.call("context.update", {"text": sample}))


class FakeContext:
    shadow_context_epoch = 1
    shadow_input_revision = 2

    def shadow_context_snapshot(self) -> ShadowContextSnapshot:
        return ShadowContextSnapshot(
            epoch=1,
            revision=2,
            frames=(ShadowContextFrame(2, "user", "transcript", "do the work"),),
        )

    def shadow_context_update(self, since_revision: int, *, epoch: int):
        if epoch != 1:
            return self.shadow_context_snapshot()
        return ShadowContextUpdate(
            epoch=1,
            from_revision=since_revision,
            to_revision=2,
            frames=() if since_revision >= 2 else self.shadow_context_snapshot().frames,
        )


class FakeClient:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def call(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((operation, payload))
        return {"protocol_version": "2.0", "result": "accepted"}


class MutableContext:
    shadow_context_epoch = 1

    def __init__(self) -> None:
        self.frames = [ShadowContextFrame(2, "user", "transcript", "do the work")]
        self.shadow_input_revision = 2

    def advance(self, content: str) -> None:
        self.shadow_input_revision += 1
        self.frames.append(ShadowContextFrame(
            self.shadow_input_revision, "user", "transcript", content,
        ))

    def shadow_context_snapshot(self) -> ShadowContextSnapshot:
        return ShadowContextSnapshot(
            epoch=1, revision=self.shadow_input_revision, frames=tuple(self.frames),
        )

    def shadow_context_update(self, since_revision: int, *, epoch: int):
        if epoch != 1:
            return self.shadow_context_snapshot()
        return ShadowContextUpdate(
            epoch=1, from_revision=since_revision,
            to_revision=self.shadow_input_revision,
            frames=tuple(frame for frame in self.frames if frame.revision > since_revision),
        )


class ReconciliationClient(FakeClient):
    def __init__(self) -> None:
        super().__init__()
        self.state_revision = 0
        self.activation_id = ""
        self.fail_after_apply: set[str] = set()
        self.fail_without_apply: set[str] = set()

    async def call(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((operation, payload))
        if operation == "session.state":
            if operation in self.fail_without_apply:
                raise DshBridgeError(
                    "DSH Bridge transport failed: TimeoutError",
                    operation=operation, request_id=str(payload.get("request_id")),
                    transport=True,
                )
            return {
                "protocol_version": "2.0", "result": "accepted",
                "context_revision": self.state_revision,
                "activation_id": self.activation_id,
                "terminal": False, "agent_state": "running" if self.activation_id else "idle",
            }
        if operation in {"context.snapshot", "context.update", "context.promote"}:
            if operation not in self.fail_without_apply:
                self.state_revision = int(payload["context_revision"])
        if operation == "wake" and operation not in self.fail_without_apply:
            self.activation_id = str(payload["activation_id"])
        if operation in self.fail_after_apply or operation in self.fail_without_apply:
            raise DshBridgeError(
                "DSH Bridge transport failed: TimeoutError",
                operation=operation, request_id=str(payload.get("request_id")),
                transport=True,
            )
        return {"protocol_version": "2.0", "result": "accepted"}


class RetryOnceClient(ReconciliationClient):
    def __init__(self) -> None:
        super().__init__()
        self.fail_once_operation: str | None = None
        self._failed_once = False

    async def call(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        if operation == self.fail_once_operation and not self._failed_once:
            self._failed_once = True
            self.calls.append((operation, payload))
            raise DshBridgeError(
                "DSH Bridge transport failed: TimeoutError",
                operation=operation, request_id=str(payload.get("request_id")),
                transport=True,
            )
        return await super().call(operation, payload)



class DshBridgeSessionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.client = FakeClient()
        self.events = []
        self.mapping_store = DshMappingStore(Path(self.temp.name) / "mappings.json")
        self.session = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=self.mapping_store,
            context_source=FakeContext(),
            voice_session_id="voice-session",
            workspace=Path(self.temp.name),
            production_sink=self._events,
        )

    async def asyncTearDown(self) -> None:
        self.temp.cleanup()

    async def _events(self, values) -> None:
        self.events.extend(values)

    async def test_manual_compaction_requires_published_receipts_including_on_replay(self):
        self.session._opened = True
        async def command(operation, body):
            self.assertEqual(operation, "session.compact")
            self.assertEqual(body["mode"], "manual")
            return {"result": "duplicate", "original": response}
        self.client.call = command
        for response in ({"result": "conflict"},
                         {"result": "accepted", "outcomes": {"root": "published", "monitor": "dispatched"}}):
            with self.assertRaises(DshBridgeError):
                await self.session.compact_context(manual=True)
        response = {"result": "accepted", "outcomes": {"root": "published", "monitor": "empty"}}
        await self.session.compact_context(manual=True)

    def _permission(self, revision=1, preset="workspace-write"):
        return {"voice_session_id": self.session.voice_session_id, "dsh_session_id": self.session.dsh_session_id,
                "epoch": self.session.epoch, "revision": revision, "preset": preset}

    async def test_permissions_idle_callbacks_are_scoped_ordered_and_not_activity(self):
        self.session._opened = True
        def callback(value):
            return {"protocol_version": "2.0", **{key: value[key] for key in ("voice_session_id", "dsh_session_id", "epoch")}, "permissions": value}
        first = self._permission(2)
        self.assertIsNone(self.session.activation_id)
        self.assertEqual(await self.session.accept_permissions(callback(first)), "accepted")
        self.assertEqual(await self.session.accept_permissions(callback(first)), "duplicate")
        self.assertEqual(await self.session.accept_permissions(callback(self._permission(1))), "stale")
        self.assertEqual(await self.session.accept_permissions(callback(self._permission(2, "danger-full-access"))), "conflict")
        self.assertEqual(await self.session.accept_permissions(callback({**first, "epoch": 2})), "stale")
        self.assertEqual(await self.session.accept_permissions(callback({**first, "preset": "auto"})), "conflict")
        self.assertEqual(self.session.snapshot()["permissions"], first)
        self.assertEqual(self.events, [])
        self.session.epoch = 2
        self.assertIsNone(self.session.snapshot()["permissions"])

    async def test_permission_write_accepts_callback_before_response_without_deadlock(self):
        self.session._opened = True
        before = self._permission()
        self.session._accept_permissions(before)
        target = self._permission(4, "danger-full-access")
        async def call(operation, body):
            self.assertEqual(operation, "session.permissions.set")
            self.assertEqual(body["expected_revision"], 1)
            payload = {"protocol_version": "2.0", **{key: target[key] for key in ("voice_session_id", "dsh_session_id", "epoch")}, "permissions": target}
            self.assertEqual(await self.session.accept_permissions(payload), "accepted")
            return {"result": "accepted", "permissions": target}
        self.client.call = call
        request = {key: value for key, value in before.items() if key != "revision"}
        reply = await asyncio.wait_for(self.session.set_permissions({**request, "preset": "danger-full-access", "expected_revision": 1, "request_id": "permission-write"}), 2)
        self.assertEqual(reply["permissions"], target)

    async def test_permission_timeout_only_reconciles_without_rewriting_old_value(self):
        self.session._opened = True
        before = self._permission()
        request = {key: value for key, value in before.items() if key != "revision"}
        calls = []
        async def call(operation, body):
            calls.append(operation)
            if operation == "session.permissions.set":
                raise DshBridgeError("timeout", transport=True)
            return {"result": "accepted", "permissions": self._permission(4, "danger-full-access")}
        self.client.call = call
        with self.assertRaises(DshBridgeError):
            await self.session.set_permissions({**request, "preset": "danger-full-access", "expected_revision": 1, "request_id": "timeout"})
        self.assertEqual(calls, ["session.permissions.set", "session.state"])
        self.assertEqual(self.session.snapshot()["permissions"]["preset"], "danger-full-access")

    async def test_permission_late_response_cannot_change_new_binding(self):
        self.session._opened = True
        before = self._permission()
        async def call(operation, body):
            self.session.epoch += 1
            return {"result": "accepted", "permissions": before}
        self.client.call = call
        request = {key: value for key, value in before.items() if key != "revision"}
        with self.assertRaises(DshBridgeError):
            await self.session.set_permissions({**request, "expected_revision": 1, "request_id": "late"})
        self.assertIsNone(self.session.snapshot()["permissions"])

    async def test_permission_missing_or_wrong_binding_receipt_cannot_use_cached_value_as_success(self):
        self.session._opened = True
        before = self._permission()
        self.session._accept_permissions(before)
        async def call(operation, body):
            return {"result": "accepted", "permissions": response}
        self.client.call = call
        request = {key: value for key, value in before.items() if key != "revision"}
        for response in (None, {**before, "dsh_session_id": "another-root"}):
            with self.assertRaises(DshBridgeError):
                await self.session.set_permissions({**request, "expected_revision": 1, "request_id": "invalid"})
        self.assertEqual(self.session.snapshot()["permissions"], before)

    def _runtime_activity_payload(self, action_seq: int = 1) -> dict[str, Any]:
        """Runtime activity envelope（实时活动信封），使用当前有效绑定。"""
        return {
            "protocol_version": "2.0", "request_id": f"runtime-action-{action_seq}",
            "voice_session_id": self.session.voice_session_id,
            "dsh_session_id": self.session.dsh_session_id, "epoch": self.session.epoch,
            "context_revision": self.session.last_applied_revision,
            "activation_id": self.session.activation_id, "action_seq": action_seq,
            "activity": {"stream": "thinking", "phase": "delta", "item_id": "thinking-a", "delta": " 思考\n"},
        }

    async def test_wake_allows_early_terminal_callback_without_resurrecting_activation(self) -> None:
        original = self.client.call
        async def call(operation, payload):
            if operation == "session.state":
                return {"result": "accepted", "context_revision": 2, "activation_id": "", "ready_for_handoff": True}
            if operation == "wake":
                event = {**self._runtime_activity_payload(), "request_id": "early-wake",
                         "event_id": "early-wake", "event": {"type": "result", "text": "done"}}
                event.pop("activity")
                event.pop("action_seq")
                self.assertEqual(await self.session.accept_event(event), "accepted")
            return await original(operation, payload)
        self.client.call = call
        await asyncio.wait_for(self.session.request_wake(), 2)
        self.assertIsNone(self.session.activation_id)
        self.assertEqual(len(self.events), 1)
        self.assertEqual([name for name, _ in self.client.calls].count("wake"), 1)

    async def test_cancel_during_wake_does_not_wait_for_network_or_revive_old_run(self) -> None:
        entered, release = asyncio.Event(), asyncio.Event()
        original = self.client.call
        async def call(operation, payload):
            if operation == "wake":
                entered.set()
                await release.wait()
            return await original(operation, payload)
        self.client.call = call
        wake = asyncio.create_task(self.session.request_wake())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            await asyncio.wait_for(self.session.cancel(), 2)
            self.assertIsNone(self.session.activation_id)
        finally:
            release.set()
            await asyncio.wait_for(wake, 2)
        self.assertIsNone(self.session.activation_id)

    async def test_cancel_during_context_sync_cannot_start_a_successor_wake(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        initial_wakes = sum(operation == "wake" for operation, _ in self.client.calls)
        context.advance("pending sync")
        entered, release = asyncio.Event(), asyncio.Event()
        original = self.client.call
        async def call(operation, payload):
            if operation == "context.update":
                entered.set()
                await release.wait()
            return await original(operation, payload)
        self.client.call = call
        pending = asyncio.create_task(self.session.request_wake())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            await asyncio.wait_for(self.session.cancel(), 2)
        finally:
            release.set()
            await asyncio.wait_for(pending, 2)
        self.assertIsNone(self.session.activation_id)
        self.assertEqual(sum(operation == "wake" for operation, _ in self.client.calls), initial_wakes)

    async def test_old_terminal_preserves_new_admitted_context(self):
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        event = {**self._runtime_activity_payload(), "context_revision": 2,
                 "request_id": "unread", "event_id": "unread", "event": {"type": "result", "text": "完成"}}
        event.pop("activity")
        event.pop("action_seq")
        unread = []
        self.session.on_unread_context = unread.append
        context.advance("追加要求")
        await self.session._sync_context(admit=True)
        self.assertEqual(await self.session.accept_event(event), "accepted")
        self.assertEqual(unread, [3])
        self.assertEqual(await self.session.accept_event(event), "duplicate")
        self.assertEqual(unread, [3])
        self.assertEqual(len(self.events), 1)

    async def test_mixed_admission_ignores_passive_receipt_when_requeueing_unread_context(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        event = {**self._runtime_activity_payload(), "context_revision": 2,
                 "request_id": "mixed-unread", "event_id": "mixed-unread",
                 "event": {"type": "result", "text": "完成"}}
        event.pop("activity")
        event.pop("action_seq")
        unread = []
        self.session.on_unread_context = unread.append
        context.advance("真正需要处理的新资料")
        context.shadow_input_revision += 1
        context.frames.append(ShadowContextFrame(context.shadow_input_revision, "runtime",
                                                   "observation_receipt_delivery", {"id": "receipt"}))
        # 先同步程序事实，再由正式请求提升实际未读资料。
        await self.session._sync_context()
        await self.session._sync_context(admit=True)
        self.assertEqual(await self.session.accept_event(event), "accepted")
        self.assertEqual(unread, [3])

    async def test_background_result_checkpoint_waits_for_real_cold_binding_identity(self) -> None:
        from voice_terminal.agent.root_scheduler import RootMailbox

        await self.session.request_wake()
        original_execution = self.session.execution_id

        async def restore_mailbox():
            client = FakeClient()
            cold = DshShadowAgentSession(client=client, mapping_store=self.mapping_store,
                context_source=self.session.context_source, voice_session_id=self.session.voice_session_id,
                workspace=Path(self.temp.name))
            calls = []

            async def wake():
                calls.append(True)
                return "started"

            cold.request_wake = wake
            box = RootMailbox(cold, lambda: False, now=0)
            box.epoch = cold.epoch
            box.background_execution = original_execution
            box.pending_background.add("durable-result")
            self.assertNotEqual(cold.execution_id, original_execution)
            box.notify()
            self.assertEqual(box.pending_background, {"durable-result"})
            await asyncio.sleep(0)
            if box.task:
                await box.task
            self.assertEqual(client.calls, [])  # 本地身份恢复无需任何宿主网络请求。
            return cold, box, calls

        cold, box, calls = await restore_mailbox()
        self.assertEqual(cold.execution_id, original_execution)
        self.assertEqual(calls, [True])
        self.assertEqual(box.pending_background, {"durable-result"})

        await self.session.cancel()
        cold, box, calls = await restore_mailbox()
        self.assertNotEqual(cold.execution_id, original_execution)
        self.assertEqual(calls, [])
        self.assertEqual(box.pending_background, set())

    async def test_context_sync_accepts_early_new_revision_terminal_without_state_roundtrip(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        context.advance("new revision")
        original = self.client.call
        before = len(self.client.calls)
        async def call(operation, payload):
            if operation == "context.update":
                event = {**self._runtime_activity_payload(), "context_revision": 3,
                         "request_id": "early-context", "event_id": "early-context",
                         "event": {"type": "result", "text": "done"}}
                event.pop("activity")
                event.pop("action_seq")
                self.assertEqual(await self.session.accept_event(event), "accepted")
            return await original(operation, payload)
        self.client.call = call
        await asyncio.wait_for(self.session._sync_context(), 2)
        self.assertEqual(self.session.last_applied_revision, 3)
        self.assertEqual(len(self.events), 1)
        self.assertFalse(any(operation == "session.state" for operation, _ in self.client.calls[before:]))

    async def test_unchanged_mapping_is_not_rewritten_and_terminal_save_retries_without_redelivery(self) -> None:
        await self.session.request_wake()
        saved = self.mapping_store.path.read_bytes()
        await self.session._save_mapping(state="active")
        self.assertEqual(self.mapping_store.path.read_bytes(), saved)
        original = self.mapping_store.save
        failures = 0
        async def save(mapping):
            nonlocal failures
            if mapping.last_terminal_event_id and failures == 0:
                failures += 1
                raise OSError("disk unavailable")
            await original(mapping)
        self.mapping_store.save = save
        event = {**self._runtime_activity_payload(), "request_id": "disk-terminal",
                 "event_id": "disk-terminal", "event": {"type": "result", "text": "done"}}
        event.pop("activity")
        event.pop("action_seq")
        with self.assertRaises(OSError):
            await self.session.accept_event(event)
        self.assertEqual(await self.session.accept_event(event), "duplicate")
        self.assertEqual(len(self.events), 1)
        row = json.loads(self.mapping_store.path.read_text(encoding="utf-8"))["sessions"]["voice-session"]
        self.assertEqual(row["last_terminal_event_id"], "disk-terminal")
        self.assertIsNone(self.session._pending_mapping)

    async def test_approval_activity_and_decision_keep_the_original_activation(self) -> None:
        await self.session.request_wake()
        payload = self._runtime_activity_payload()
        payload["activity"] = {"stream": "approval", "phase": "started", "item_id": "approval-demo",
                               "approval_id": "request-demo", "tool_name": "bash", "text": "echo demo\n需要授权"}
        before = list(self.client.calls)
        self.assertEqual(await self.session.accept_activity(payload), "conflict")
        self.assertEqual(await self.session.accept_activity(payload), "conflict")
        self.assertEqual(self.session.activation_id, payload["activation_id"])
        self.assertFalse(hasattr(self.session,"decide_approval"))
        self.assertEqual(self.client.calls,before)

    async def test_runtime_activity_orders_ui_and_transient_voice_observations(self) -> None:
        await self.session.request_wake()
        received: list[dict[str, Any]] = []

        async def sink(values) -> None:
            received.extend(values)

        self.session.activity_sink = sink
        first = self._runtime_activity_payload()
        self.assertEqual(await self.session.accept_activity(first), "accepted")
        self.assertEqual(received[-1]["delta"], " 思考\n")
        self.assertIn("timestamp", received[-1])
        self.assertEqual(await self.session.accept_activity(first), "stale")
        tool = {**first, "action_seq": 2, "activity": {
            "stream": "tool", "phase": "started", "item_id": "tool-a",
            "tool_name": "read_file", "tool_status": "running",
        }}
        self.assertEqual(await self.session.accept_activity(tool), "accepted")
        settled = {**tool, "action_seq": 3, "activity": {
            **tool["activity"], "phase": "completed", "tool_status": "completed",
        }}
        self.assertEqual(await self.session.accept_activity(settled), "accepted")
        idle = {key: value for key, value in first.items() if key != "activity"}
        self.assertEqual(await self.session.accept_activity({**idle, "action_seq": 4, "state": "idle"}), "accepted")
        self.assertEqual(received[-1]["phase"], "completed")
        self.assertEqual(await self.session.accept_activity({**idle, "action_seq": 5, "state": "running"}), "accepted")
        before = list(received)
        self.assertEqual(await self.session.accept_activity({**idle, "action_seq": 4, "state": "idle"}), "stale")
        self.assertEqual(received, before, "旧空闲回调不能清空更新的动作")
        self.assertEqual(len(self.events), 3)
        self.assertTrue(all(item.kind == "progress" and item.source == "observer" for item in self.events))
        self.assertIn("工具返回 · read_file", self.events[-1].text)
        self.assertNotIn("tool-a", self.events[-1].text, "本地活动身份不投喂模型")
        mapping = json.loads(self.mapping_store.path.read_text(encoding="utf-8"))
        self.assertNotIn("思考", json.dumps(mapping, ensure_ascii=False), "实时正文不写入会话映射")

    async def test_runtime_activity_rejects_invalid_fields_without_advancing_sequence(self) -> None:
        await self.session.request_wake()
        payload = self._runtime_activity_payload()
        invalid = [
            {**payload, "action_seq": value} for value in (None, True, 0, -1, 1.5, 2**53)
        ]
        invalid.extend([
            {key: value for key, value in payload.items() if key != "action_seq"},
            {**payload, "activity": None},
            {**payload, "activity": {**payload["activity"], "arguments": "不能透传"}},
            {**payload, "activity": {**payload["activity"], "delta": "x" * 2001}},
            {**payload, "activity": {**payload["activity"], "item_id": " "}},
            {**payload, "activity": {"stream": "tool", "phase": "completed", "item_id": "tool-a", "tool_name": "read", "tool_status": "running"}},
            {**payload, "activity": {"stream": "tool", "phase": "started", "item_id": "tool-a", "tool_name": "x" * 161, "tool_status": "running"}},
            {**payload, "activity": {"stream": "tool", "phase": "completed", "item_id": "tool-a", "tool_name": "read", "tool_status": "completed", "result": "不能透传"}},
        ])
        for body in invalid:
            with self.subTest(body=body):
                self.assertEqual(await self.session.accept_activity(body), "conflict")
        self.assertEqual(await self.session.accept_activity(payload), "accepted", "非法正文不能占用合法动作序号")

    async def test_runtime_activity_rejects_old_bindings_and_accepts_new_activation_sequence(self) -> None:
        await self.session.request_wake()
        payload = self._runtime_activity_payload()
        for field, value in (("voice_session_id", "foreign"), ("dsh_session_id", "foreign"),
                             ("epoch", 99), ("activation_id", "old-activation"), ("protocol_version", "1.0")):
            with self.subTest(field=field):
                self.assertEqual(await self.session.accept_activity({**payload, field: value}), "stale")
        self.assertEqual(await self.session.accept_activity(payload), "accepted")
        await self.session.cancel()
        await self.session.request_wake()
        self.assertNotEqual(self.session.activation_id, payload["activation_id"])
        self.assertEqual(await self.session.accept_activity({**payload, "action_seq": 100}), "stale")
        self.assertEqual(await self.session.accept_activity(self._runtime_activity_payload()), "accepted")

    async def test_terminal_runtime_activity_only_settles_tool_before_final_idle(self) -> None:
        await self.session.request_wake()
        payload = self._runtime_activity_payload()
        terminal = {key: value for key, value in payload.items() if key not in {"activity", "action_seq"}}
        terminal.update(event_id="runtime-terminal-event", event={"type": "result", "text": "正式终态"})
        self.assertEqual(await self.session.accept_event(terminal), "accepted")
        self.assertEqual(await self.session.accept_activity(payload), "stale", "终态后不能重新建立思考项")
        tool = {**payload, "activity": {"stream": "tool", "phase": "completed", "item_id": "tool-terminal", "tool_name": "return_shadow_result", "tool_status": "completed"}}
        self.assertEqual(await self.session.accept_activity(tool), "accepted")
        idle = {key: value for key, value in payload.items() if key != "activity"}
        self.assertEqual(await self.session.accept_activity({**idle, "action_seq": 2, "state": "idle"}), "accepted")
        self.assertEqual(await self.session.accept_activity({**tool, "action_seq": 3}), "stale", "最终空闲后不能恢复旧工具项")
        self.assertEqual(await self.session.accept_activity({**payload, "activation_id": None, "action_seq": 4}), "stale", "空激活不能创建新的思考项")

    async def test_plugin_telemetry_keeps_latest_watermark_and_rejects_foreign_session(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "voice_session_id": "voice-session",
                   "dsh_session_id": self.session.dsh_session_id, "epoch": self.session.epoch,
                   "context_revision": self.session.last_applied_revision,
                   "activation_id": self.session.activation_id, "trace_revision": 8,
                   "state": "running", "telemetry": {"context_token_estimate": 12000,
                   "context_limit_tokens": 100000, "context_usage_percent": 12,
                   "provider_input_tokens": 10000, "provider_cached_tokens": 8000,
                   "provider_output_tokens": 900, "provider_usage_scope": "session",
                   "provider_cache_hit_ratio": 0.8, "api_key": "do-not-export"}}
        self.assertEqual(await self.session.accept_activity(payload), "accepted")
        self.assertEqual(self.session.snapshot()["provider_cache_hit_ratio"], 0.8)
        self.assertEqual(self.session.snapshot()["provider_output_tokens"], 900)
        self.assertEqual(self.session.snapshot()["provider_usage_scope"], "session")
        self.assertNotIn("api_key", self.session.snapshot())
        self.session._update_telemetry({"trace_revision": 7, "telemetry": {"provider_cache_hit_ratio": 0}})
        self.assertEqual(self.session.snapshot()["provider_cache_hit_ratio"], 0.8)
        await self.session.accept_activity({**payload, "dsh_session_id": "foreign", "trace_revision": 9, "telemetry": {"provider_cache_hit_ratio": 0}})
        self.assertEqual(self.session.snapshot()["provider_cache_hit_ratio"], 0.8)
        # 终态后相同会话的最终用量仍可接收，但不恢复已结束的激活。
        self.session.activation_id = None
        await self.session.accept_activity({**payload, "activation_id": "", "trace_revision": 10,
                                           "telemetry": {"provider_cache_hit_ratio": 0.9}})
        self.assertEqual(self.session.snapshot()["provider_cache_hit_ratio"], 0.9)
        self.assertIsNone(self.session.activation_id)

    async def test_wake_opens_injects_snapshot_then_sends_content_free_activation(self) -> None:
        self.assertEqual(await self.session.request_wake(), "started")
        self.assertEqual([name for name, _ in self.client.calls], [
            "session.open", "context.snapshot", "wake",
        ])
        opened = self.client.calls[0][1]
        self.assertEqual(opened["runtime_reminder_interval_ms"], 0)
        wake = self.client.calls[-1][1]
        self.assertNotIn("text", wake)
        self.assertNotIn("frames", wake)
        self.assertEqual(wake["context_revision"], 2)

    async def test_active_duplicate_wake_does_not_send_context_or_second_activation(self) -> None:
        self.assertEqual(await self.session.request_wake(), "started")
        self.assertEqual(await self.session.request_wake(), "coalesced")
        names = [name for name, _ in self.client.calls]
        self.assertEqual(names.count("context.snapshot"), 1)
        self.assertEqual(names.count("context.update"), 0)
        self.assertEqual(names.count("wake"), 1)

    async def test_written_exchange_queries_only_missing_revisions_and_ignores_foreign_reply(self):
        from unittest.mock import AsyncMock
        await self.session.request_wake()
        self.client.call = AsyncMock(return_value={
            "result": "accepted", "written_revisions": [True, 2, 2, 9],
        })
        self.assertEqual(await self.session.written_exchange([1, 2]), [2])
        op, body = self.client.call.await_args.args
        self.assertEqual(op, "session.state")
        self.assertEqual(body["exchange_revisions"], [1, 2])
        self.assertNotIn("frames", body)

    async def test_passive_promotion_and_increment_do_not_resend_large_history(self):
        from voice_terminal.session.ledger import SessionLedger
        from voice_terminal.shadow_agent.context import ShadowContextProjector
        from voice_terminal.session.contracts import DeliveryReport
        ledger = SessionLedger()
        self.session.context_source = ShadowContextProjector(ledger)
        full = DeliveryReport(status="full", termination="completed", heard_text="测试")
        previous = 0
        for count in (100, 10000):
            for i in range(previous, count):
                ledger.commit_delivery(str(i), "测试", full)
            if not previous:
                await self.session.request_wake()
            else:
                await self.session._sync_context()
            before = len(self.client.calls)
            await self.session._sync_context()
            self.assertEqual(len(self.client.calls), before)
            ledger.commit_input(str(count), "新内容")
            await self.session._sync_context()
            operation, body = self.client.calls[-1]
            self.assertEqual(operation, "context.update")
            self.assertEqual(len(body["frames"]), 1)
            self.assertEqual(body["frames"][0]["content"]["transcript"], "新内容")
            await self.session.request_wake()
            operation, body = self.client.calls[-1]
            self.assertEqual(operation, "context.promote")
            self.assertNotIn("frames", body)
            self.assertEqual(body["resume_activation_id"], self.session.activation_id)
            previous = count
        self.assertEqual(sum(name == "context.snapshot" for name, _ in self.client.calls), 1)

    async def test_root_audio_capability_changes_sync_without_new_context_revision(self):
        self.session.context_source = MutableContext()
        self.session.context_source.screen_observation = SimpleNamespace(audio_available=False)
        self.assertEqual(await self.session.request_wake(), "started")
        self.assertEqual([body["audio_available"] for _, body in self.client.calls], [False, False, False])
        self.session.context_source.screen_observation.audio_available = True
        await self.session._sync_context()
        operation, body = self.client.calls[-1]
        self.assertEqual(operation, "context.promote")
        self.assertNotIn("frames", body)
        self.assertEqual(body["context_revision"], 2)
        self.assertIs(body["audio_available"], True)
        self.session.context_source.screen_observation.audio_available = False
        await self.session._sync_context()
        self.assertIs(self.client.calls[-1][1]["audio_available"], False)
        self.session.context_source.advance("继续观察")
        self.session.context_source.screen_observation.audio_available = True
        await self.session._sync_context()
        operation, body = self.client.calls[-1]
        self.assertEqual(operation, "context.update")
        self.assertEqual(body["context_revision"], 3)
        self.assertIs(body["audio_available"], True)

    async def test_early_silence_requires_current_activation_and_is_idempotent(self) -> None:
        self.assertEqual(await self.session.request_wake(), "started")
        payload = {
            "protocol_version": "2.0", "request_id": "early-request-1",
            "voice_session_id": self.session.voice_session_id,
            "dsh_session_id": self.session.dsh_session_id,
            "epoch": self.session.epoch,
            "context_revision": self.session.last_applied_revision,
            "activation_id": self.session.activation_id,
        }
        calls = []

        async def request() -> str:
            calls.append(True)
            return "scheduled"

        self.assertEqual(await self.session.accept_early_silence(payload, request),
                         ("accepted", "scheduled"))
        self.assertEqual(await self.session.accept_early_silence(payload, request),
                         ("duplicate", "scheduled"))
        self.assertEqual(len(calls), 1)
        self.assertEqual(await self.session.accept_early_silence(
            {**payload, "activation_id": "old-activation", "request_id": "early-request-2"}, request,
        ), ("stale", "stale_binding"))
        self.assertEqual(await self.session.accept_early_silence(
            {**payload, "request_id": "early-request-3", "target": "asr"}, request,
        ), ("conflict", "invalid_request"))
        self.assertEqual(len(calls), 1)

        for invalid in (None, "", 1):
            self.assertEqual(await self.session.accept_early_silence(
                {**payload, "activation_id": invalid}, request,
            ), ("conflict", "invalid_request"))
        self.session.activation_id = None
        self.assertEqual(await self.session.accept_early_silence(payload, request),
                         ("stale", "stale_binding"))
        self.assertEqual(len(calls), 1)

    async def test_running_context_updates_are_direct_and_duplicate_wakes_coalesce(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        self.assertEqual(await self.session.request_wake(), "started")
        activation = self.session.activation_id
        context.advance("unrelated while working")
        self.assertEqual(await self.session.request_wake(), "coalesced")
        self.assertEqual(await self.session.request_wake(), "coalesced")
        context.advance("user answer changes the task")
        self.assertEqual(await self.session.request_wake(), "coalesced")
        updates = [payload for name, payload in self.client.calls if name == "context.update"]
        self.assertEqual([row["context_revision"] for row in updates], [3, 4])
        self.assertEqual([row["from_revision"] for row in updates], [2, 3])
        self.assertEqual([row["frames"][0]["content"] for row in updates],
                         ["unrelated while working", "user answer changes the task"])
        self.assertTrue(all("guidance_delivery" not in row for row in updates))
        self.assertEqual([name for name, _ in self.client.calls].count("wake"), 1)
        self.assertEqual(self.session.activation_id, activation)

    async def test_one_direct_update_contains_the_complete_new_context_interval(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        context.advance("first condition")
        context.advance("second condition")
        await asyncio.wait_for(self.session.request_wake(), 1)
        update = next(payload for name, payload in self.client.calls if name == "context.update")
        self.assertEqual(update["from_revision"], 2)
        self.assertEqual(update["context_revision"], 4)
        self.assertEqual([frame["content"] for frame in update["frames"]],
                         ["first condition", "second condition"])
        self.assertNotIn("guidance_delivery", update)
        self.assertNotIn("context_gate", self.session.snapshot())

    async def test_lost_direct_update_response_reconciles_without_replaying_context(self) -> None:
        context = MutableContext()
        client = ReconciliationClient()
        self.session.context_source = context
        self.session.client = client
        await self.session.request_wake()
        activation = self.session.activation_id
        client.fail_after_apply.add("context.update")
        context.advance("keep the applied update after a lost response")
        self.assertEqual(await self.session.request_wake(), "coalesced")
        self.assertEqual(self.session.last_applied_revision, 3)
        self.assertEqual(self.session.activation_id, activation)
        self.assertEqual([name for name, _ in client.calls].count("context.update"), 1)
        self.assertNotIn("context.guidance", [name for name, _ in client.calls])

    async def test_terminal_kinds_do_not_start_another_activation_after_direct_updates(self) -> None:
        terminal_bodies = [
            {"type": "result", "text": "Done"},
            {"type": "no_action", "reason": "No action"},
            {"type": "failed", "message": "Infrastructure error", "code": "fixture", "infrastructure": True},
            {"type": "input_required", "question": "Need an answer?", "options": []},
        ]
        for index, body in enumerate(terminal_bodies):
            context, client = MutableContext(), FakeClient()
            session = DshShadowAgentSession(
                client=client, mapping_store=DshMappingStore(Path(self.temp.name) / f"terminal-{index}.json"),
                context_source=context, voice_session_id=f"terminal-{index}", workspace=Path(self.temp.name),
            )
            await session.request_wake()
            context.advance("new condition delivered directly")
            await session.request_wake()
            event = {
                "protocol_version": "2.0", "request_id": f"request-kind-{index}",
                "event_id": f"event-kind-{index}", "voice_session_id": session.voice_session_id,
                "dsh_session_id": session.dsh_session_id, "epoch": 1,
                "context_revision": 3, "activation_id": session.activation_id, "event": body,
            }
            self.assertEqual(await session.accept_event(event), "accepted")
            self.assertEqual(await session.accept_event(event), "duplicate")
            await asyncio.sleep(0)
            self.assertIsNone(session.activation_id)
            self.assertEqual([name for name, _ in client.calls].count("wake"), 1)
            self.assertEqual(session.snapshot()["waiting_user"], body["type"] == "input_required")
            await session.close()

    async def test_legacy_mapping_watermarks_do_not_autowake_or_replace_the_binding(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        old_binding, old_activation = self.session.dsh_session_id, self.session.activation_id
        context.advance("keep all facts across restart")
        await self.session.request_wake()
        await self.session.close()
        data = json.loads(self.mapping_store.path.read_text(encoding="utf-8"))
        row = data["sessions"][self.session.voice_session_id]
        row.update(gate_queued_revision=2, gate_claimed_revision=2, gate_deferred_revision=3)
        self.mapping_store.path.write_text(json.dumps(data), encoding="utf-8")
        client = ReconciliationClient()
        client.state_revision = 3
        restored = DshShadowAgentSession(
            client=client, mapping_store=self.mapping_store, context_source=context,
            voice_session_id=self.session.voice_session_id, workspace=Path(self.temp.name),
        )
        await asyncio.sleep(0)
        self.assertEqual(client.calls, [])
        context.advance("new user request")
        self.assertEqual(await restored.request_wake(), "started")
        self.assertEqual(restored.dsh_session_id, old_binding)
        self.assertNotEqual(restored.activation_id, old_activation)
        update = next(payload for name, payload in client.calls if name == "context.update")
        self.assertEqual(update["frames"][0]["content"], "new user request")
        self.assertNotIn("guidance_delivery", update)
        stored = json.loads(self.mapping_store.path.read_text(encoding="utf-8"))["sessions"][restored.voice_session_id]
        self.assertFalse(any(key.startswith("gate_") for key in stored))
        await restored.close()

    async def test_context_delivery_never_invokes_the_voice_approval_model(self) -> None:
        context = MutableContext()
        self.session.context_source = context
        await self.session.request_wake()
        context.advance("straight through without auxiliary inference")
        await asyncio.wait_for(self.session.request_wake(), 1)
        self.assertFalse(hasattr(self.session, "approval_provider"))
        self.assertNotIn("observer.snapshot", [name for name, _ in self.client.calls])
        self.assertNotIn("context.guidance", [name for name, _ in self.client.calls])
        update = next(payload for name, payload in self.client.calls if name == "context.update")
        self.assertNotIn("guidance_delivery", update)

    async def test_custom_runtime_reminder_interval_is_sent_when_opening(self) -> None:
        session = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "reminder-mappings.json"),
            context_source=FakeContext(),
            voice_session_id="reminder-session",
            workspace=Path(self.temp.name),
            runtime_reminder_interval_ms=12345,
        )

        await session.request_wake()

        opened = next(payload for name, payload in self.client.calls if name == "session.open")
        self.assertEqual(opened["runtime_reminder_interval_ms"], 12345)

    async def test_negative_runtime_reminder_interval_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            DshShadowAgentSession(
                client=self.client,  # type: ignore[arg-type]
                mapping_store=DshMappingStore(Path(self.temp.name) / "negative-reminder-mappings.json"),
                context_source=FakeContext(),
                voice_session_id="negative-reminder-session",
                workspace=Path(self.temp.name),
                runtime_reminder_interval_ms=-1,
            )

    async def test_active_wake_syncs_new_revision_without_second_activation(self) -> None:
        context = MutableContext()
        session = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "mutable-mappings.json"),
            context_source=context,
            voice_session_id="mutable-session",
            workspace=Path(self.temp.name),
        )
        self.assertEqual(await session.request_wake(), "started")
        context.advance("new guidance")
        self.assertEqual(await session.request_wake(), "coalesced")
        names = [name for name, _ in self.client.calls]
        self.assertEqual(names.count("wake"), 1)
        self.assertEqual(names.count("context.update"), 1)
        update = next(payload for name, payload in self.client.calls if name == "context.update")
        self.assertEqual(update["from_revision"], 2)
        self.assertEqual(update["context_revision"], 3)

    async def test_concurrent_active_wakes_collapse_to_latest_revision(self) -> None:
        context = MutableContext()
        session = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "concurrent-mappings.json"),
            context_source=context,
            voice_session_id="concurrent-session",
            workspace=Path(self.temp.name),
        )
        await session.request_wake()
        context.advance("revision three")
        context.advance("revision four")

        results = await asyncio.gather(*(
            session.request_wake() for _ in range(3)
        ))

        self.assertEqual(results, ["coalesced", "coalesced", "coalesced"])
        updates = [payload for name, payload in self.client.calls if name == "context.update"]
        self.assertEqual(len(updates), 1)
        self.assertEqual(updates[0]["from_revision"], 2)
        self.assertEqual(updates[0]["context_revision"], 4)
        self.assertEqual([frame["revision"] for frame in updates[0]["frames"]], [3, 4])
        self.assertEqual([name for name, _ in self.client.calls].count("wake"), 1)

    async def test_context_response_loss_reconciles_from_session_state(self) -> None:
        context = MutableContext()
        client = ReconciliationClient()
        session = DshShadowAgentSession(
            client=client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "context-timeout.json"),
            context_source=context,
            voice_session_id="context-timeout-session",
            workspace=Path(self.temp.name),
        )
        self.assertEqual(await session.request_wake(), "started")
        context.advance("arrived while running")
        client.fail_after_apply.add("context.update")

        self.assertEqual(await session.request_wake(), "coalesced")
        self.assertEqual(session.last_applied_revision, 3)
        names = [name for name, _ in client.calls]
        self.assertEqual(names.count("context.update"), 1)
        self.assertEqual(names.count("session.state"), 2)

    async def test_transport_retry_reuses_the_original_request_id(self) -> None:
        context = MutableContext()
        client = RetryOnceClient()
        session = DshShadowAgentSession(
            client=client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "stable-request-id.json"),
            context_source=context,
            voice_session_id="stable-request-id-session",
            workspace=Path(self.temp.name),
        )
        await session.request_wake()
        context.advance("retry this exact update")
        client.fail_once_operation = "context.update"

        self.assertEqual(await session.request_wake(), "coalesced")
        updates = [payload for name, payload in client.calls if name == "context.update"]
        self.assertEqual(len(updates), 2)
        self.assertEqual(updates[0]["request_id"], updates[1]["request_id"])
        self.assertEqual(session.last_applied_revision, 3)

    async def test_wake_response_loss_reconciles_matching_activation(self) -> None:
        client = ReconciliationClient()
        client.fail_after_apply.add("wake")
        session = DshShadowAgentSession(
            client=client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "wake-timeout.json"),
            context_source=MutableContext(),
            voice_session_id="wake-timeout-session",
            workspace=Path(self.temp.name),
        )

        self.assertEqual(await session.request_wake(), "started")
        self.assertEqual(session.activation_id, client.activation_id)
        self.assertEqual([name for name, _ in client.calls].count("wake"), 1)

    async def test_active_unconfirmed_transport_loss_is_coalesced_not_failed(self) -> None:
        context = MutableContext()
        client = ReconciliationClient()
        session = DshShadowAgentSession(
            client=client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "deferred-timeout.json"),
            context_source=context,
            voice_session_id="deferred-timeout-session",
            workspace=Path(self.temp.name),
            production_sink=self._events,
        )
        self.assertEqual(await session.request_wake(), "started")
        context.advance("latest guidance")
        client.fail_without_apply.update({"context.update", "session.state"})

        self.assertEqual(await session.request_wake(), "coalesced")
        self.assertEqual(self.events, [])
        self.assertIsNotNone(session.activation_id)
        await session.cancel()

    async def test_forward_revision_callback_reconciles_before_accepting_result(self) -> None:
        context = MutableContext()
        client = ReconciliationClient()
        events = []

        async def sink(values) -> None:
            events.extend(values)

        session = DshShadowAgentSession(
            client=client,  # type: ignore[arg-type]
            mapping_store=DshMappingStore(Path(self.temp.name) / "callback-reconcile.json"),
            context_source=context,
            voice_session_id="callback-reconcile-session",
            workspace=Path(self.temp.name),
            production_sink=sink,
        )
        await session.request_wake()
        activation = session.activation_id
        context.advance("accepted by plugin but response was lost")
        client.state_revision = 3
        payload = {
            "protocol_version": "2.0", "request_id": "request-forward-revision",
            "event_id": "event-forward-revision",
            "voice_session_id": "callback-reconcile-session",
            "dsh_session_id": session.dsh_session_id,
            "epoch": 1, "context_revision": 3, "activation_id": activation,
            "event": {"type": "result", "text": "done"},
        }

        self.assertEqual(await session.accept_event(payload), "accepted")
        self.assertEqual(session.last_applied_revision, 3)
        self.assertEqual(len(events), 1)

    async def test_callback_identity_window_is_bounded_and_recent_replays_still_deduplicate(self) -> None:
        await self.session.request_wake()
        for index in range(4100):
            payload = {
                "protocol_version": "2.0", "request_id": f"request-window-{index}",
                "event_id": f"event-window-{index}", "voice_session_id": "voice-session",
                "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
                "context_revision": 2, "activation_id": self.session.activation_id,
                "event": {"type": "progress", "text": f"进度 {index}"},
            }
            self.assertEqual(await self.session.accept_event(payload), "accepted")
        self.assertEqual(len(self.session._accepted_events), 4096)
        self.assertEqual(len(self.session._accepted_requests), 4096)
        self.assertNotIn("event-window-0", self.session._accepted_events)
        self.assertEqual(await self.session.accept_event(payload), "duplicate")
        self.assertEqual(await self.session.accept_event({**payload, "event": {"type": "progress", "text": "冲突正文"}}), "conflict")

    async def test_event_requires_exact_binding_epoch_revision_and_activation(self) -> None:
        await self.session.request_wake()
        payload = {
            "protocol_version": "2.0",
            "request_id": "request-0001",
            "event_id": "event-0001",
            "voice_session_id": "voice-session",
            "dsh_session_id": self.session.dsh_session_id,
            "epoch": 1,
            "context_revision": 2,
            "activation_id": self.session.activation_id,
            "event": {"type": "result", "text": "done"},
        }
        self.assertEqual(await self.session.accept_event(payload), "accepted")
        self.assertEqual(await self.session.accept_event(payload), "duplicate")
        self.assertEqual(len(self.events), 1)
        stale = {**payload, "event_id": "event-0002", "epoch": 0}
        self.assertEqual(await self.session.accept_event(stale), "stale")

    async def test_no_action_is_terminal_without_semantic_mailbox_event(self) -> None:
        await self.session.request_wake()
        payload = {
            "protocol_version": "2.0", "request_id": "request-no-action",
            "event_id": "event-no-action",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id,
            "epoch": 1, "context_revision": 2, "activation_id": self.session.activation_id,
            "event": {"type": "no_action", "reason": "nothing pending"},
        }
        self.assertEqual(await self.session.accept_event(payload), "accepted")
        self.assertEqual([item.kind for item in self.events], ["no_action"])
        self.assertIsNone(self.session.activation_id)

    async def test_concurrent_terminal_events_have_exactly_one_winner_and_persist_receipt(self) -> None:
        await self.session.request_wake()
        activation = self.session.activation_id

        def terminal(event_id: str, text: str) -> dict[str, Any]:
            return {
                "protocol_version": "2.0", "request_id": f"request-{event_id}",
                "event_id": event_id, "voice_session_id": "voice-session",
                "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
                "context_revision": 2, "activation_id": activation,
                "event": {"type": "result", "text": text},
            }

        first = terminal("event-terminal-a", "result A")
        second = terminal("event-terminal-b", "result B")
        outcomes = await asyncio.gather(
            self.session.accept_event(first), self.session.accept_event(second),
        )

        self.assertCountEqual(outcomes, ["accepted", "stale"])
        accepted_payload = first if outcomes[0] == "accepted" else second
        self.assertEqual(await self.session.accept_event(accepted_payload), "duplicate")
        conflicting = {
            **accepted_payload,
            "event": {"type": "result", "text": "different body"},
        }
        self.assertEqual(await self.session.accept_event(conflicting), "conflict")
        mapping = json.loads(
            (Path(self.temp.name) / "mappings.json").read_text(encoding="utf-8"),
        )
        row = mapping["sessions"]["voice-session"]
        self.assertEqual(mapping["schema_version"], 2)
        self.assertEqual(row["state"], "idle")
        self.assertIsNone(row["last_activation_id"])
        self.assertEqual(row["last_terminal_activation_id"], activation)
        self.assertEqual(row["last_terminal_event_id"], accepted_payload["event_id"])
        self.assertTrue(row["last_terminal_event_digest"])

    async def test_terminal_replay_receipt_survives_new_dsh_binding_and_process_restart(self) -> None:
        await self.session.request_wake()
        payload = {
            "protocol_version": "2.0", "request_id": "request-persisted-terminal",
            "event_id": "event-persisted-terminal", "voice_session_id": "voice-session",
            "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id,
            "event": {"type": "result", "text": "self-contained result"},
        }
        self.assertEqual(await self.session.accept_event(payload), "accepted")

        # 进程恢复前先确认旧回执；打开绑定时再接回同一个持久会话。
        second = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=self.mapping_store,
            context_source=FakeContext(),
            voice_session_id="voice-session",
            workspace=Path(self.temp.name),
        )
        old_dsh_session = payload["dsh_session_id"]
        self.assertNotEqual(second.dsh_session_id, old_dsh_session)
        await second.prepare_callback_binding(payload)
        self.assertTrue(second.is_terminal_replay(payload))
        self.assertEqual(await second.accept_event(payload), "duplicate")
        conflicting_replay = {
            **payload, "event": {"type": "result", "text": "different result"},
        }
        self.assertTrue(second.matches_last_terminal_identity(conflicting_replay))
        self.assertEqual(await second.accept_event(conflicting_replay), "conflict")

        # 恢复已有 DSH（后台代理）会话后，终态回执继续可用于下次重启。
        await second.request_wake()
        self.assertEqual(second.dsh_session_id, old_dsh_session)
        third = DshShadowAgentSession(
            client=self.client,  # type: ignore[arg-type]
            mapping_store=self.mapping_store,
            context_source=FakeContext(),
            voice_session_id="voice-session",
            workspace=Path(self.temp.name),
        )
        await third.prepare_callback_binding(payload)
        self.assertTrue(third.is_terminal_replay(payload))
        self.assertEqual(await third.accept_event(payload), "duplicate")

    async def test_unreceived_terminal_survives_two_cold_restarts_without_execution_authority(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "first-terminal-request", "event_id": "first-terminal-event",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id,
            "event": {"type": "result", "text": "原运行已完成，但首次受理尚未发生"}}
        def restored():
            return DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
                voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        second = restored()
        await second.prepare_callback_binding(payload, allow_terminal_replay=True)
        self.assertTrue(second.matches_recoverable_terminal(payload))
        self.assertIsNone(second.activation_id)
        self.assertFalse(second._callback_matches(payload), "旧身份不能取得普通控制权限")
        self.assertFalse(second.matches_recoverable_terminal({**payload, "event": {"type": "progress", "text": "旧进度"}}))
        async def cold_host(operation, body):
            self.client.calls.append((operation, body))
            return {"result": "not_found"} if operation == "session.state" else {"result": "accepted"}
        self.client.call = cold_host
        await second._ensure_open()
        self.assertIsNone(second.activation_id)
        third = restored()
        await third.prepare_callback_binding({**payload, "run_origin": "schedule"}, allow_terminal_replay=True)
        self.assertIsNone(third.activation_id, "补旧终态不能接管成定时执行激活")
        self.assertEqual(await third.accept_event(payload), "accepted")
        self.assertEqual(await third.accept_event(payload), "duplicate")
        self.assertEqual(len(self.events), 1)
        self.assertEqual(self.events[0].activation_id, payload["activation_id"])
        self.assertIsNone(third.activation_id)
        conflict = {**payload, "event": {"type": "result", "text": "不同正文"}}
        self.assertEqual(await third.accept_event(conflict), "conflict")

    async def test_new_activation_invalidates_unreceived_old_terminal(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "late-request", "event_id": "late-event",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id,
            "event": {"type": "failed", "message": "旧运行失败", "code": "agent_execution_error", "infrastructure": True}}
        second = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        await second.prepare_callback_binding(payload, allow_terminal_replay=True)
        await second.request_wake()
        current = second.activation_id
        self.assertTrue(current)
        self.assertNotEqual(current, payload["activation_id"])
        self.assertEqual(await second.accept_event(payload), "stale")
        self.assertEqual(second.activation_id, current)
        self.assertEqual(self.events, [])

    async def test_recovery_state_snapshot_cannot_revive_an_already_accepted_terminal(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "state-race", "event_id": "state-race",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id, "event": {"type": "result", "text": "原运行已完成"}}
        second = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        entered, release = asyncio.Event(), asyncio.Event()
        async def stale_snapshot(operation, body):
            self.assertEqual(operation, "session.state")
            entered.set()
            await release.wait()
            return {"result": "accepted", "context_revision": 2, "activation_id": payload["activation_id"]}
        self.client.call = stale_snapshot
        opening = asyncio.create_task(second._ensure_open())
        await entered.wait()
        try:
            self.assertEqual(await second.accept_event(payload), "accepted")
        finally:
            release.set()
            await opening
        self.assertIsNone(second.activation_id)
        self.assertFalse(second._callback_matches(payload))
        self.assertEqual((await self.mapping_store.load("voice-session")).state, "idle")

    async def test_recovery_snapshot_cannot_undo_explicit_cancel(self) -> None:
        await self.session.request_wake()
        old = self.session.activation_id
        second = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        entered, release = asyncio.Event(), asyncio.Event()
        async def stale_snapshot(operation, body):
            if operation == "session.cancel":
                self.assertEqual(body["dsh_session_id"], self.session.dsh_session_id)
                return {"result": "accepted"}
            self.assertEqual(operation, "session.state")
            entered.set()
            await release.wait()
            return {"result": "accepted", "context_revision": 2, "activation_id": old}
        self.client.call = stale_snapshot
        opening = asyncio.create_task(second._ensure_open())
        await entered.wait()
        try:
            await second.cancel()
        finally:
            release.set()
            await opening
        self.assertIsNone(second.activation_id)
        self.assertIsNone(second._recoverable_terminal)
        self.assertEqual((await self.mapping_store.load("voice-session")).state, "idle")

    async def test_cold_cancel_precedes_state_query_and_survives_restart(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "old", "event_id": "old",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id, "event": {"type": "result", "text": "旧结果"}}
        def restore():
            return DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
                voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        calls = []
        async def delayed_state(operation, body):
            calls.append(operation)
            self.assertEqual(body["dsh_session_id"], payload["dsh_session_id"])
            self.assertEqual(body["control_generation"], 1)
            return {"result": "accepted", "context_revision": 2, "activation_id": payload["activation_id"], "control_generation": 0}
        self.client.call = delayed_state
        cold = restore()
        await cold.prepare_callback_binding(payload, allow_terminal_replay=True)
        await cold.cancel(strict=True)
        for session in (cold, restore()):
            await session._ensure_open()
            await session.prepare_callback_binding({**payload, "run_origin": "schedule"}, allow_terminal_replay=True)
            self.assertIsNone(session.activation_id)
            self.assertFalse(session._callback_matches(payload))
            self.assertEqual(await session.accept_event(payload), "stale")
        self.assertEqual(calls, ["session.cancel", "session.state", "session.state"])
        self.assertEqual(self.events, [])
        await session.prepare_callback_binding({**payload, "activation_id": "new-timer", "run_origin": "schedule"})
        self.assertEqual(session.activation_id, "new-timer")

    async def test_failed_activation_save_keeps_waiting_for_user(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "ask", "event_id": "ask",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id,
            "event": {"type": "input_required", "question": "继续吗？", "options": []}}
        self.assertEqual(await self.session.accept_event(payload), "accepted")
        sequence = self.session._run_seq
        with patch.object(self.mapping_store, "save", side_effect=OSError("准入写入失败")):
            with self.assertRaisesRegex(OSError, "准入写入失败"):
                await self.session.request_wake()
        self.assertTrue(self.session._waiting_user)
        self.assertEqual(self.session._run_seq, sequence)
        self.assertEqual(sum(op == "wake" for op, _ in self.client.calls), 1)
        await self.session.close()
        self.assertEqual((await self.mapping_store.load("voice-session")).state, "waiting_user")

    async def test_recoverable_terminal_survives_normal_close_and_cannot_adopt_schedule_control(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "close-recovery", "event_id": "close-recovery",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id, "event": {"type": "result", "text": "已完成的原结果"}}
        second = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name))
        await second.prepare_callback_binding(payload)
        await second._ensure_open()
        second.last_applied_revision = 2
        self.assertFalse(await second._adopt_scheduled_activation({**payload, "run_origin": "schedule"}))
        self.assertIsNone(second.activation_id)
        await second.close()
        third = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        await third.prepare_callback_binding(payload, allow_terminal_replay=True)
        self.assertEqual(await third.accept_event(payload), "accepted")

    async def test_failed_new_activation_admission_preserves_original_terminal_eligibility(self) -> None:
        await self.session.request_wake()
        payload = {"protocol_version": "2.0", "request_id": "admission-recovery", "event_id": "admission-recovery",
            "voice_session_id": "voice-session", "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id, "event": {"type": "result", "text": "原结果仍可确认"}}
        second = DshShadowAgentSession(client=self.client, mapping_store=self.mapping_store, context_source=FakeContext(),
            voice_session_id="voice-session", workspace=Path(self.temp.name), production_sink=self._events)
        await second.prepare_callback_binding(payload)
        save = self.mapping_store.save
        async def failed_admission(mapping):
            if mapping.state == "active" and mapping.last_activation_id != payload["activation_id"]:
                raise OSError("新任务准入保存失败")
            await save(mapping)
        with patch.object(self.mapping_store, "save", failed_admission):
            with self.assertRaisesRegex(OSError, "准入保存失败"):
                await second.request_wake()
        self.assertIsNone(second.activation_id)
        self.assertTrue(second.matches_recoverable_terminal(payload))
        self.assertEqual(await second.accept_event(payload), "accepted")

    async def test_information_is_nonterminal_and_late_information_is_stale(self) -> None:
        await self.session.request_wake()
        activation = self.session.activation_id
        base = {
            "protocol_version": "2.0", "voice_session_id": "voice-session",
            "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": activation,
        }
        information = {
            **base, "request_id": "request-information", "event_id": "event-information",
            "event": {"type": "information", "text": " newest fact "},
        }
        self.assertEqual(await self.session.accept_event(information), "accepted")
        self.assertEqual(self.events[-1].text, "newest fact")
        self.assertEqual(self.events[-1].source, "agent")
        terminal = {
            **base, "request_id": "request-result", "event_id": "event-result",
            "event": {"type": "result", "text": "self-contained result"},
        }
        self.assertEqual(await self.session.accept_event(terminal), "accepted")
        late = {
            **base, "request_id": "request-late", "event_id": "event-late",
            "event": {"type": "information", "text": "too late"},
        }
        self.assertEqual(await self.session.accept_event(late), "stale")

    async def test_strict_event_union_rejects_unknown_and_inapplicable_fields(self) -> None:
        await self.session.request_wake()
        base = {
            "protocol_version": "2.0", "request_id": "request-invalid",
            "event_id": "event-invalid", "voice_session_id": "voice-session",
            "dsh_session_id": self.session.dsh_session_id, "epoch": 1,
            "context_revision": 2, "activation_id": self.session.activation_id,
        }
        invalid = {**base, "event": {"type": "progress", "text": "ok", "options": []}}
        self.assertEqual(await self.session.accept_event(invalid), "conflict")
        blank = {**base, "event_id": "event-blank", "event": {"type": "information", "text": "  "}}
        self.assertEqual(await self.session.accept_event(blank), "conflict")
        legacy = {**base, "event_id": "event-legacy", "kind": "result", "text": "legacy"}
        self.assertEqual(await self.session.accept_event(legacy), "conflict")
        invalid_envelope = {**base, "event_id": "event-bool-epoch", "epoch": True,
                            "event": {"type": "progress", "text": "ok"}}
        self.assertEqual(await self.session.accept_event(invalid_envelope), "conflict")

    async def test_reset_preserves_dsh_session_and_advances_context_epoch(self) -> None:
        await self.session.request_wake()
        old = self.session.dsh_session_id
        await self.session.reset()
        self.assertEqual(old, self.session.dsh_session_id)
        self.assertIn("session.reset", [name for name, _ in self.client.calls])
        self.assertNotIn("session.retire", [name for name, _ in self.client.calls])
        self.assertEqual(self.session.epoch, 2)
        self.assertEqual(self.session.last_applied_revision, -1)

    async def test_activity_observation_never_fetches_snapshot_or_calls_summary_model(self) -> None:
        await self.session.request_wake()
        first = self._runtime_activity_payload()
        self.assertEqual(await self.session.accept_activity(first), "accepted")
        for step in (5, 10):
            body = {key: value for key, value in first.items() if key != "activity"}
            self.assertEqual(await self.session.accept_activity({
                **body, "action_seq": step, "state": "running",
                "trace_revision": step, "committed_steps": step,
            }), "accepted")
        await asyncio.sleep(0)
        self.assertFalse(hasattr(self.session, "approval_provider"))
        self.assertNotIn("observer.snapshot", [name for name, _ in self.client.calls])
        self.assertEqual(self.session.snapshot()["trace_revision"], 10)
        self.assertIn("思考中：思考", self.session.snapshot()["status"])
        self.assertEqual(len(self.events), 1)
        self.assertEqual(self.events[0].kind, "progress")
        self.assertEqual(self.events[0].source, "observer")

    async def test_activity_observation_coalesces_deduplicates_and_bounds_real_callbacks(self) -> None:
        await self.session.request_wake()
        base = self._runtime_activity_payload()
        tool = {"stream": "tool", "phase": "started", "item_id": "tool-current",
                "tool_name": "read_file", "tool_status": "running", "text": "核对  文件"}
        self.assertEqual(await self.session.accept_activity({**base, "activity": tool}), "accepted")
        self.assertEqual(await self.session.accept_activity({**base, "action_seq": 2,
            "activity": {**tool, "text": "核对\n文件"}}), "accepted")
        self.assertEqual(len(self.events), 1, "仅空白改变不重复发布")
        for sequence in range(3, 16):
            activity = {**tool, "item_id": f"tool-{sequence}", "phase": "failed",
                        "tool_status": "failed", "text": f"目标{sequence}：" + "长资料" * 2000 + "明确失败原因"}
            self.assertEqual(await self.session.accept_activity({**base, "action_seq": sequence,
                "activity": activity}), "accepted")
        text = self.events[-1].text
        self.assertLessEqual(len(text), 2000)
        self.assertIn("目标15", text)
        self.assertIn("明确失败原因", text)
        self.assertIn("工具失败", text)
        self.assertNotIn("目标3：", text, "旧条目按有界窗口淘汰")
        self.assertNotIn("长资料" * 300, text)
        self.assertNotIn("tool-15", text)
        count = len(self.events)
        report = {**tool, "tool_name": "publish_progress", "text": "正式进度"}
        self.assertEqual(await self.session.accept_activity({**base, "action_seq": 16,
            "activity": report}), "accepted")
        self.assertEqual(len(self.events), count, "正式回传工具不另包装一份观察")
        await self.session.cancel()
        self.assertEqual(self.session.snapshot()["status"], "")
        self.assertEqual(await self.session.accept_activity({**base, "action_seq": 17,
            "activity": tool}), "stale")
        await self.session.request_wake()
        fresh = self._runtime_activity_payload()
        self.assertEqual(await self.session.accept_activity(fresh), "accepted")
        self.assertNotIn("明确失败原因", self.events[-1].text)

    async def test_activity_observation_merges_stream_chunks_and_ignores_late_settlement(self) -> None:
        await self.session.request_wake()
        base = self._runtime_activity_payload()
        first = {"stream": "output", "phase": "delta", "item_id": "message-a",
                 "tool_name": "DSH 回复", "tool_status": "running", "delta": "正在核"}
        await self.session.accept_activity({**base, "activity": first})
        await self.session.accept_activity({**base, "action_seq": 2,
            "activity": {**first, "delta": "对文件"}})
        await self.session.accept_activity({**base, "action_seq": 3,
            "activity": {key: value for key, value in {
                **first, "phase": "completed", "tool_status": "completed"}.items() if key != "delta"}})
        self.assertIn("输出片段结束 · DSH 回复：正在核对文件", self.events[-1].text)
        self.assertEqual(self.events[-1].text.count("正在核对文件"), 1)
        terminal = {key: value for key, value in base.items() if key not in {"activity", "action_seq"}}
        await self.session.accept_event({**terminal, "request_id": "finished", "event_id": "finished",
                                        "event": {"type": "result", "text": "正式最终结果"}})
        count = len(self.events)
        self.assertEqual(await self.session.accept_activity({**base, "action_seq": 4,
            "activity": {**first, "delta": "迟到输出"}}), "accepted")
        self.assertEqual(len(self.events), count, "终态后的展示回调不能重建观察信箱")
        self.assertEqual(self.session.snapshot()["status"], "")

    async def test_activity_observation_has_five_slots_and_one_pinned_plan_or_progress(self) -> None:
        await self.session.request_wake()
        base = self._runtime_activity_payload()
        sequence = 0

        async def activity(body):
            nonlocal sequence
            sequence += 1
            self.assertEqual(await self.session.accept_activity({**base, "action_seq": sequence,
                "activity": body}), "accepted")

        tool = {"stream": "tool", "phase": "completed", "tool_status": "completed", "tool_name": "read_file"}
        for index in range(6):
            await activity({**tool, "item_id": f"tool-{index}", "text": f"文件{index}"})
        text = self.session.activity_observation_snapshot()["text"]
        self.assertEqual(len(text.splitlines()), 6, "说明和五个活动槽")
        self.assertNotIn("文件0", text)
        self.assertIn("文件1", text)

        await activity({**tool, "tool_name": "todo_write", "item_id": "plan-1",
                        "text": "先检查资料，再修复并验证。" + "计划细节" * 200})
        for index in range(6, 12):
            await activity({**tool, "item_id": f"tool-{index}", "text": f"文件{index}" + "详细资料" * 200})
        rows = self.session.activity_observation_snapshot()["text"].splitlines()
        self.assertEqual(len(rows), 6)
        self.assertIn("计划/进度 · todo_write", rows[1])
        self.assertIn("先检查资料", rows[1], "计划不会被后续工具挤走")
        self.assertLessEqual(len(rows[1]), 500)
        self.assertTrue(all(len(row) <= 300 for row in rows[2:]))
        self.assertIn("文件8", rows[2])
        self.assertIn("文件11", rows[-1])
        self.assertLessEqual(len("\n".join(rows)), 2000)

        event = {key: value for key, value in base.items() if key not in {"activity", "action_seq"}}
        self.assertEqual(await self.session.accept_event({**event, "request_id": "plan-progress",
            "event_id": "plan-progress", "event": {"type": "progress", "text": "已进入验证阶段"}}), "accepted")
        rows = self.session.activity_observation_snapshot()["text"].splitlines()
        self.assertEqual(len(rows), 6)
        self.assertIn("publish_progress：已进入验证阶段", rows[1])
        self.assertNotIn("todo_write", "\n".join(rows), "计划和进度共用一个专槽")

        thinking = {"stream": "thinking", "phase": "delta", "item_id": "thinking-live", "delta": "正在核"}
        await activity(thinking)
        await activity({**thinking, "delta": "对各项结果"})
        rows = self.session.activity_observation_snapshot()["text"].splitlines()
        self.assertEqual(len(rows), 6)
        self.assertIn("publish_progress：已进入验证阶段", rows[1])
        self.assertEqual(sum("思考中" in row for row in rows), 1)
        self.assertIn("正在核对各项结果", rows[-1])
        await activity({**thinking, "delta": "思考细节" * 500})
        self.assertLessEqual(len(self.session.activity_observation_snapshot()["text"].splitlines()[-1]), 300)
        await self.session.reset()
        self.assertIsNone(self.session.activity_observation_snapshot())


if __name__ == "__main__":
    unittest.main()
