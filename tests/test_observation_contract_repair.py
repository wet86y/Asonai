"""观察提交、业务应用与真实显示回执的故障边界。"""
import asyncio
from types import SimpleNamespace

import pytest

from tests.test_observation_delegation import GUIDE, image, setup
from voice_terminal.agent.display_decision import DisplayDecision
from voice_terminal.screen_observation.transport import RemoteObservationTransport
from voice_terminal.server.floating_display import FloatingDisplaySession


async def evaluate(service, episode, gate, sequence=1):
    gate.set()
    await service.task
    await image(service.cycle, sequence)
    service.cycle.receive_state({"sequence": sequence, "major_through": sequence})
    await service.worker.task
    await asyncio.sleep(0)


@pytest.mark.parametrize("fault", ["finding", "bridge", "save", "root"])
def test_observation_failure_has_specific_receipt_and_safe_capture_boundary(tmp_path, monkeypatch, fault):
    async def run():
        service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            with monkeypatch.context() as changes:
                if fault == "finding":
                    decision["finding"] = {"summary": "类型不合约"}
                elif fault == "bridge":
                    original = service.owner.shadow_session.client.call
                    async def rejected(operation, body):
                        result = await original(operation, body)
                        return {"result": "conflict", "code": "INVALID_RESULT", "message": "finding（新发现）预期字符串；实际对象"} if operation == "observation.step" else result
                    changes.setattr(service.owner.shadow_session.client, "call", rejected)
                elif fault == "save":
                    changes.setattr(episode.ledger, "persist_state", lambda: (_ for _ in ()).throw(OSError("注入保存失败")))
                else:
                    decision["wake"] = "root"
                    service.owner.root_mailbox.trigger.side_effect = OSError("注入根调度失败")
                await evaluate(service, episode, gate)
            receipt = service.worker.application_receipt
            assert receipt["materials"] == ("consumed" if fault == "root" else "retained")
            if fault == "root":
                assert service.worker.assignment is not None
                assert receipt["status"] == "running"
                assert receipt["finding_publication"] == "duplicate"
                assert receipt["root_wake"] == "unconfirmed"
            else:
                assert service.worker.assignment is None
                assert service.worker.outcome == "blocked"
                assert not service.status()["requested"]
                assert receipt["capture"] == "stopped"
                if fault in {"finding", "bridge"}:
                    assert "finding" in receipt["error"]
                    assert receipt["validation"] == "rejected"
                if fault == "bridge":
                    assert receipt["error_code"] == "INVALID_RESULT"
            assert receipt["needs_root"] is True
            assert sum(op == "observation.step" for op, _ in calls) == 1
        finally:
            await service.close()
    asyncio.run(run())


@pytest.mark.parametrize("fault", ["invalid", "host_rejected", "delivery", "unavailable"])
def test_display_failure_does_not_erase_completed_observation(tmp_path, monkeypatch, fault):
    async def run():
        service, episode, _, gate, _, _, decision = setup(tmp_path, monkeypatch)
        decision.update(status="completed", finding="窗口已经变绿", wake="voice")
        display = service.owner.floating_display
        if fault == "invalid":
            decision["display"] = [{"content": "错误时长", "duration_seconds": 1}]
        elif fault == "host_rejected":
            decision["display"] = None
        elif fault == "delivery":
            display.submit.side_effect = OSError("展示发送失败")
        else:
            display.target = lambda: None
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await evaluate(service, episode, gate)
            receipt = service.worker.application_receipt
            assert service.worker.outcome == "completed"
            assert receipt["validation"] == "accepted"
            assert receipt["finding_publication"] == "duplicate"
            assert receipt["materials"] == "consumed"
            assert receipt["capture"] == "stopped"
            actions = episode.ledger.observation_diary()["items"][0]["action_receipts"]
            shown = next(row for row in actions if row["action_id"] == "show")
            assert next(row for row in actions if row["action_id"] == "notify")["finding_publication"] == "published"
            assert shown["display"]["state"] == {"invalid": "rejected", "host_rejected": "rejected", "delivery": "failed", "unavailable": "unavailable"}[fault]
            assert shown["needs_root"] is True
            service.owner.root_mailbox.trigger.assert_called_once()
            if fault != "delivery":
                display.submit.assert_not_called()
            if fault == "host_rejected":
                assert "duration_seconds" in shown["display"]["reason"] and "5 至 60" in shown["display"]["reason"]
            episode._wake.assert_called_once_with("OBSERVATION_FINDING_READY")
            assert receipt["voice_wake"] == "requested"
            assert service.status()["observer"]["application_receipt"] == receipt
            episode.ledger.secondary_mailbox.consume(episode.ledger.secondary_mailbox.snapshot())
            assert episode.ledger.secondary_mailbox.snapshot() == {}, "程序回执只进运行快照，不单独产生二等推理"
        finally:
            await service.close()
    asyncio.run(run())


def test_terminal_capture_stop_failure_is_published_instead_of_false_completion(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, _, decision = setup(tmp_path, monkeypatch)
        decision.update(status="completed", finding="窗口已变绿", wake=None, display=[])
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            with monkeypatch.context() as changes:
                original = service.control
                async def stop_failed(current, operation, **kwargs):
                    if operation == "stop":
                        raise OSError("采集停止回执失败")
                    return await original(current, operation, **kwargs)
                changes.setattr(service, "control", stop_failed)
                await evaluate(service, episode, gate)
            receipt = service.worker.application_receipt
            assert service.worker.outcome == "blocked"
            assert receipt["capture"] == "stop_failed"
            assert receipt["validation"] == "accepted"
            assert "采集停止" in receipt["error"]
            assert receipt["needs_root"]
        finally:
            await service.close()
    asyncio.run(run())


def test_late_display_receipt_keeps_original_batch_and_frozen_next_input(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
        callbacks = []
        display = service.owner.floating_display
        async def submit(_target, _episode, _request, _card, *, on_receipt, observation_key):
            display.delivery += 1
            callbacks.append((display.delivery, on_receipt))
            on_receipt({"delivery": display.delivery, "status": "pending", "reason": None})
            return display.delivery
        display.submit = submit
        decision.update(wake=None)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await evaluate(service, episode, gate)
            first = service.worker.application_receipt
            decision["display"] = [{"content": "第二批展示", "duration_seconds": 12}]
            await evaluate(service, episode, gate, 2)
            latest = service.worker.application_receipt
            assert latest["step_number"] == 2
            callbacks[0][1]({"delivery": callbacks[0][0], "status": "visible", "reason": None})
            assert service.worker.application_receipt["request_id"] == latest["request_id"]
            requests = [body for op, body in calls if op == "observation.step"]
            assert len(requests) == 2
            assert requests[1]["application_receipt"]["request_id"] == first["request_id"]
            assert requests[1]["application_receipt"]["display"]["state"] == "not_requested"
            shown = next(body["application_receipt"] for op, body in calls
                         if op == "observation.receipt" and body["application_receipt"].get("parent_request_id") == first["request_id"])
            assert shown["display"]["state"] == "pending"
            assert any(row.kind == "observation_receipt_delivery" and row.content["request_id"] == shown["request_id"]
                       and row.content["display"]["state"] == "visible" for row in episode.ledger._diary_receipts)
            assert not any(frame.kind == "observation_notice" for frame in episode.ledger._shadow_frames)
        finally:
            await service.close()
    asyncio.run(run())


@pytest.mark.parametrize("display_fails", [False, True])
def test_revision_during_display_cannot_apply_old_model_wake(tmp_path, monkeypatch, display_fails):
    async def run():
        service, episode, _, gate, _, _, decision = setup(tmp_path, monkeypatch)
        entered, release = asyncio.Event(), asyncio.Event()
        async def waiting_display(*_args, on_receipt, observation_key):
            entered.set()
            await release.wait()
            if display_fails:
                raise OSError("旧展示投递失败")
            return 1
        service.owner.floating_display.submit = waiting_display
        decision.update(status="completed", wake="voice")
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            task = asyncio.create_task(evaluate(service, episode, gate))
            await entered.wait()
            await service.delegate(episode, "update", assignment={**GUIDE, "focus": "只按新方向观察"})
            release.set()
            await task
            assert service.worker.assignment["focus"] == "只按新方向观察"
            episode._wake.assert_not_called()
            service.owner.root_mailbox.trigger.assert_not_called()
            assert service.worker.application_receipt is None
            assert any(row.kind == "observation_receipt_delivery" and row.content["status"] == "superseded"
                       for row in episode.ledger._diary_receipts)
            assert service.status()["requested"]
        finally:
            release.set()
            await service.close()
    asyncio.run(run())


def test_capture_close_failure_does_not_fake_success_on_next_stop(tmp_path, monkeypatch):
    async def run():
        service, episode, transport, gate, _, _, _ = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            cycle = service.cycle
            attempts = []
            async def failing_close():
                attempts.append(True)
                raise OSError("注入传输关闭失败")
            with monkeypatch.context() as changes:
                changes.setattr(transport, "close", failing_close)
                with pytest.raises(OSError, match="关闭失败"):
                    await service.control(episode, "stop")
            assert cycle.capture_stopped is False
            assert service.cycle is cycle
            await service.control(episode, "stop")
            assert len(attempts) == 2, "第一次关闭及兜底均失败，下一次沿原采集传输补做"
            assert cycle.capture_stopped is True
            assert service.cycle is None
            assert any(op == "close" for op, _ in transport.calls)
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_real_display_ack_can_arrive_before_submit_returns_and_old_ack_cannot_replace_new():
    async def run():
        target = SimpleNamespace(connection_id="desktop", generation=7, binding=SimpleNamespace(device_id="server"))
        rows = []
        runtime = SimpleNamespace(conversation=SimpleNamespace(conversation_id="voice"))
        display = FloatingDisplaySession(runtime)
        display._target = target
        display.target = lambda: target
        async def publish(packet):
            assert display.receive("desktop", {"generation": 7, "delivery": packet.payload["delivery"], "status": "visible", "reason": None})
        runtime.bus = SimpleNamespace(publish=publish)
        assert await display.submit(target, "voice", "first", DisplayDecision("绿窗口", 12), on_receipt=rows.append) == 1
        assert [row["status"] for row in rows] == ["pending", "visible"]
        await display.submit(target, "voice", "second", DisplayDecision("新展示", 12))
        assert rows[-1]["status"] == "superseded"
        assert display.receive("desktop", {"generation": 7, "delivery": 1, "status": "rejected", "reason": "旧回执"}) is False
        assert rows[-1]["status"] == "superseded"
    asyncio.run(run())


@pytest.mark.asyncio
async def test_observation_restores_latest_card_without_extending_original_deadline(monkeypatch):
    now = 100.0
    monkeypatch.setattr("voice_terminal.server.floating_display.monotonic", lambda: now)
    target = SimpleNamespace(connection_id="desktop", generation=7, binding=SimpleNamespace(device_id="server"))
    packets, old_rows, new_rows = [], [], []
    async def publish(packet):
        packets.append(packet.payload)
    runtime = SimpleNamespace(conversation=SimpleNamespace(conversation_id="voice"), bus=SimpleNamespace(publish=publish))
    display = FloatingDisplaySession(runtime)
    display._target = target
    display.target = lambda: target
    key = ("agent", "task", 1)
    def ack(number, status):
        return display.receive("desktop", {"generation": 7, "delivery": number, "status": status, "reason": None})

    original = await display.submit(target, "voice", "step1", DisplayDecision("旧观察卡", 12),
                                    on_receipt=old_rows.append, observation_key=key)
    assert ack(original, "visible")
    foreground = await display.submit(target, "voice", "voice1", DisplayDecision("用户提示", 5))
    assert ack(foreground, "visible")
    assert old_rows[-1]["status"] == "deferred"
    now = 102.0
    latest = await display.submit(target, "voice", "step2", DisplayDecision("最新观察卡", 12),
                                  on_receipt=new_rows.append, observation_key=key)
    assert latest != foreground and len(packets) == 2
    assert new_rows[-1]["status"] == "deferred" and old_rows[-1]["status"] == "superseded"
    now = 108.0
    assert ack(foreground, "expired")
    await asyncio.sleep(0)
    restored = packets[-1]
    assert restored["content"] == "最新观察卡" and restored["remaining_ms"] == 6000
    assert restored["delivery"] > latest
    assert not ack(foreground, "rejected")
    assert ack(restored["delivery"], "visible")
    assert new_rows[-1]["status"] == "visible"


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["expired", "revoked", "clear", "target", "completed"])
async def test_hidden_observation_card_is_never_restored_after_invalidation(monkeypatch, invalid):
    now = 100.0
    monkeypatch.setattr("voice_terminal.server.floating_display.monotonic", lambda: now)
    target = SimpleNamespace(connection_id="desktop", generation=7, binding=SimpleNamespace(device_id="server"))
    packets = []
    async def publish(packet):
        packets.append(packet.payload)
    runtime = SimpleNamespace(conversation=SimpleNamespace(conversation_id="voice"), bus=SimpleNamespace(publish=publish))
    display = FloatingDisplaySession(runtime)
    display._target = target
    display.target = lambda: target
    key = ("agent", "task", 1)
    foreground = await display.submit(target, "voice", "voice1", DisplayDecision("用户提示", 12))
    await display.submit(target, "voice", "step1", DisplayDecision("隐藏观察卡", 5), observation_key=key)
    assert len(packets) == 1
    if invalid == "expired":
        now = 106.0
    elif invalid == "revoked":
        display.revoke_observation(key)
    elif invalid == "completed":
        display.revoke_observation(key, keep_visible=True)
    elif invalid == "clear":
        await display.clear()
    elif invalid == "target":
        runtime.conversation.conversation_id = "new"
    assert display.receive("desktop", {"generation": 7, "delivery": display.delivery, "status": "expired", "reason": None})
    await asyncio.sleep(0)
    assert all(packet["content"] != "隐藏观察卡" for packet in packets)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["completed", "invalid", "revoked"])
async def test_heartbeat_during_stop_preserves_settlement_until_real_revocation(tmp_path, monkeypatch, case):
    service, episode, transport, gate, _, calls, decision = setup(tmp_path, monkeypatch)
    decision.update(status="completed", wake="root", display=[], finding={} if case == "invalid" else "蓝色已变为绿色")
    entered, release = asyncio.Event(), asyncio.Event()
    original = transport.request
    async def pause(op, **params):
        if op == "pause":
            entered.set()
            await release.wait()
        return await original(op, **params)
    transport.request = pause
    await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
    try:
        evaluation = asyncio.create_task(evaluate(service, episode, gate))
        await asyncio.wait_for(entered.wait(), 3)
        if case == "revoked":
            episode.input_scope_closed = True
        service.tick(episode)
        release.set()
        if case == "revoked":
            with pytest.raises(asyncio.CancelledError):
                await evaluation
            service.owner.root_mailbox.trigger.assert_called_once()  # 独立动作已在停止期间撤销之前送达。
            assert not service.worker.session_id
            return
        await evaluation
        receipt = service.worker.application_receipt
        assert receipt["status"] == ("blocked" if case == "invalid" else "completed")
        assert receipt["root_wake"] == "queued" and receipt["capture"] == "stopped"
        service.owner.root_mailbox.trigger.assert_called_once()
        assert sum(op == "observation.receipt" for op, _ in calls) == (1 if case == "invalid" else 2)
        assert service.query_observation(voice_session_id=episode.episode_id, at="1970-01-01T00:00:01+00:00")["assets"]
    finally:
        release.set()
        await service.close()


@pytest.mark.asyncio
async def test_rejected_revision_does_not_replace_active_focus_or_cursor(tmp_path, monkeypatch):
    service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
    decision.update(display=[], wake=None)
    await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
    try:
        await evaluate(service, episode, gate)
        revision, receipt = service.worker.revision, service.worker.application_receipt
        original = service.owner.shadow_session.client.call
        async def rejected(op, body):
            if op == "observation.revise":
                assert body["assignment_revision"] == revision + 1
                return {"result": "conflict"}
            return await original(op, body)
        service.owner.shadow_session.client.call = rejected
        with pytest.raises(RuntimeError, match="未获宿主确认"):
            await service.delegate(episode, "update", assignment={**GUIDE, "focus": "已被拒绝的新重点"})
        assert service.worker.application_receipt == receipt
        await evaluate(service, episode, gate, 2)
        latest = [body for op, body in calls if op == "observation.step"][-1]
        assert latest["assignment"]["focus"] == GUIDE["focus"] and latest["assignment_revision"] == revision
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_failed_restart_never_archives_previous_receipt_under_new_worker(tmp_path, monkeypatch):
    service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
    decision.update(display=[], wake=None)
    await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
    try:
        await evaluate(service, episode, gate)
        old = service.worker.session_id
        original = service.owner.shadow_session.client.call
        async def reject_new_revision(op, body):
            if op == "observation.revise":
                return {"result": "conflict"}
            return await original(op, body)
        service.owner.shadow_session.client.call = reject_new_revision
        with pytest.raises(RuntimeError, match="未获宿主确认"):
            await service.delegate(episode, "start", target="desktop", restart=True, assignment=GUIDE)
        previous, rejected = [body for op, body in calls if op == "observation.close"]
        assert previous["worker_id"] == old == previous["application_receipt"]["worker_id"]
        assert rejected["worker_id"] != old and "application_receipt" not in rejected
        assert not service.status()["requested"]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_failed_remote_stop_does_not_count_local_teardown_as_device_confirmation(tmp_path, monkeypatch):
    service, episode, transport, gate, _, _, decision = setup(tmp_path, monkeypatch)
    decision.update(status="completed", wake=None, display=[])
    await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
    try:
        await service.task
        cycle = service.cycle
        connection = SimpleNamespace(connected=True)
        remote = RemoteObservationTransport(None, service.streams, SimpleNamespace(connection=lambda _: connection), "remote", connection)
        attempts = []
        async def fail(packet):
            attempts.append(packet["operation"])
            raise OSError("控制帧未送达")
        remote._socket = SimpleNamespace(send_json=fail)
        remote._connected.set()
        remote.bind(cycle)
        remote.cycle_id = cycle.cycle_id
        service.streams.register(remote)
        await transport.close()
        cycle.transport = remote
        await evaluate(service, episode, gate)
        assert attempts == ["pause", "stop"]
        assert not cycle.capture_stopped and service.cycle is cycle
        assert service.worker.outcome == "blocked"
        assert service.worker.application_receipt["capture"] == "stop_failed"
        service.owner.root_mailbox.trigger.assert_called_once()
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_next_display_after_own_failed_send_can_use_original_slot(tmp_path, monkeypatch):
    service, episode, _, gate, _, _, decision = setup(tmp_path, monkeypatch)
    decision.update(wake=None)
    sent = []
    async def publish(packet):
        sent.append(packet.payload["delivery"])
        if len(sent) == 2:
            raise OSError("第二次展示发布失败")
    service.owner.bus = SimpleNamespace(publish=publish)
    display = service.owner.floating_display = FloatingDisplaySession(service.owner)
    display.target = lambda: SimpleNamespace(connection_id="test", generation=1, binding=SimpleNamespace(device_id="server"))
    await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
    try:
        for batch, state in enumerate(["pending", "failed", "pending"], start=1):
            decision["display"] = [{"content": f"第{batch}批", "duration_seconds": 12}]
            await evaluate(service, episode, gate, batch)
            assert episode.ledger.observation_diary()["items"][-1]["action_receipts"][0]["display"]["state"] == state
        assert sent == [1, 2, 3]
        assert service.worker.display_delivery == display.delivery == 3
    finally:
        await service.close()
