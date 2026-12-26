"""根信箱的业务时序：控制时钟，不接真实模型或用户资料。"""
import asyncio
import time
from types import SimpleNamespace

from asonai.agent.root_scheduler import RootMailbox
from asonai.shadow_agent.contracts import ShadowContextFrame, parse_shadow_wake


def mailbox(*, blocked=lambda: False, delivery=None):
    calls = []

    async def wake():
        calls.append(True)
        if delivery:
            await delivery()
        return "started"

    box = RootMailbox(SimpleNamespace(request_wake=wake), blocked, now=0)
    box._now = lambda: 0
    box.epoch = 1
    box.session.activation_id = "root"
    box.session.context_source = SimpleNamespace(shadow_context_epoch=1)
    return box, calls


def confirm_write(box, revision):
    assert box.claimed < revision
    box.session.last_applied_revision = revision
    assert box.step_exchange(box.session, 1, "root", written=[revision]) == {}


def advance(box, at):
    box._now = lambda: at
    box._advance()


async def settled(box):
    if box.task is not None:
        await box.task


def test_formal_diary_completion_wakes_after_same_finding_was_already_confirmed(tmp_path):
    from asonai.session.ledger import SessionLedger
    from tests.test_observation_diary import submission

    async def scenario():
        ledger = SessionLedger()
        ledger.attach_storage(tmp_path, resume=True)
        box, calls = mailbox()
        box.ledger = ledger
        try:
            seq = ledger.publish_diary({"instance": "target", "worker_id": "observer", "task_id": "1",
                                        "revision": 1, "finding_id": "same", "text": "安装完成"})
            box.diary(seq)
            advance(box, 4)
            await settled(box)
            assert calls == []
            first = box.step_exchange(box.session, 1, "root")
            assert first["diary_through"] == seq and first["diary_settlements"] == []
            assert box.step_exchange(box.session, 1, "root", diary_through=seq) == {}
            ledger.commit_runtime_context("observation_submission", {
                **submission("completed", "1", 1, "same"), "status": "completed", "instance": "target"})
            # 正式结算不依赖另一条普通发现触发，也不受普通交流暂缓控制。
            box.set_auto_exchange(False)
            advance(box, 8)
            await settled(box)
            assert calls == [True]
            completed = box.step_exchange(box.session, 1, "root")
            assert [row["settlement_id"] for row in completed["diary_settlements"]] == ["completed"]
            assert box.step_exchange(box.session, 1, "root", diary_settlement_ids=["completed"]) == {}
            advance(box, 12)
            await settled(box)
            assert calls == [True]
        finally:
            await box.close()
            assert ledger.close_storage()

        # 同一记录确认持久化后，重启也不会再次唤醒根代理。
        restored = SessionLedger()
        restored.attach_storage(tmp_path, resume=True)
        resumed, calls = mailbox()
        resumed.ledger = restored
        resumed.diary_pending = resumed.diary_claimed = seq
        try:
            advance(resumed, 4)
            await settled(resumed)
            assert calls == []
        finally:
            await resumed.close()
            assert restored.close_storage()

    asyncio.run(scenario())


def test_observation_worker_formal_completion_resumes_idle_root(tmp_path, monkeypatch):
    from tests.test_observation_delegation import setup, image, GUIDE

    async def scenario():
        service, episode, _, gate, started, _, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(finding="安装完成", status="completed", interval_ticks=1)
        box, wakes = mailbox()
        box.ledger = episode.ledger
        box.ledger.on_shadow_frame = box.observe
        service.owner.root_mailbox = box
        box.session.latest_context = lambda since: {"frames": [
            {"revision": frame.revision, "kind": frame.kind, "origin": frame.origin, "content": frame.content}
            for frame in box.ledger.shadow_context_snapshot().frames if frame.revision > since]}
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker = service.worker
            await image(service.cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            await worker.act(worker.frozen[0], "early", "wake_root", {"content": "安装完成"})
            await settled(box)
            first = box.step_exchange(box.session, 1, "root")
            assert box.step_exchange(box.session, 1, "root", diary_through=first["diary_through"],
                                     written=[frame["revision"] for frame in first["frames"]] or None) == {}
            assert len(wakes) == 1 and first["diary_settlements"] == []
            gate.set()
            await worker.task
            assert worker.application_receipt["status"] == "completed"
            assert box.diary_claimed == box.diary_pending
            advance(box, 4)
            await settled(box)
            assert len(wakes) == 2
            final = box.step_exchange(box.session, 1, "root")
            [completion] = final["diary_settlements"]
            assert completion["text"] == "安装完成"
            assert box.step_exchange(box.session, 1, "root", diary_settlement_ids=[completion["settlement_id"]],
                                     written=[frame["revision"] for frame in final["frames"]] or None) == {}
            advance(box, 8)
            await settled(box)
            assert len(wakes) == 2
        finally:
            await service.close()
            await box.close()

    asyncio.run(scenario())


def test_running_root_reads_passive_exchange_and_confirms_only_written_batch():
    async def scenario():
        box, calls = mailbox()
        session = box.session
        session.activation_id = "root"
        session.context_source = SimpleNamespace(shadow_context_epoch=1)
        frames = []
        session.latest_context = lambda since: {"frames": frames[since:]}

        def publish(kind):
            frame = {"revision": len(frames) + 1, "kind": kind}
            frames.append(frame)
            box.observe(1, ShadowContextFrame(frame["revision"], "user", kind, {}))

        publish("user_input")
        publish("observation")
        publish("delivered_speech")
        box.set_auto_exchange(False)
        advance(box, 4)
        await settled(box)
        assert not calls
        box.set_auto_exchange(False)
        batch = box.step_exchange(session, 1, "root")
        assert batch == {"revision": 3, "frames": [frames[0], frames[2]]}
        assert box.claimed == 0
        publish("asr_refinement")
        assert box.step_exchange(session, 1, "old", written=[1, 3]) is None
        assert box.step_exchange(session, 0, "root", written=[1, 3]) is None
        assert box.step_exchange(session, 1, "root", written=[4]) is None
        assert box.claimed == 0
        assert box.step_exchange(session, 1, "root", written=[1, 3]) == {}
        assert box.step_exchange(session, 1, "root") == {"revision": 4, "frames": [frames[3]]}
        assert box.step_exchange(session, 1, "root", written=[4]) == {}
        assert box.step_exchange(session, 1, "root") == {"frames": []}
        advance(box, 12)
        await settled(box)
        assert not calls and box.claimed == 4

    asyncio.run(scenario())


def test_display_receipt_reaches_next_root_step_without_waking_idle_root():
    async def scenario():
        box, calls = mailbox()
        frame = {"revision": 1, "kind": "display_receipt", "origin": "runtime",
                 "content": {"root_cause": "card-1", "delivery": 8, "status": "visible"}}
        box.session.latest_context = lambda since: {"frames": [frame] if since == 0 else []}
        box.observe(1, ShadowContextFrame(**frame))
        advance(box, 8)
        await settled(box)
        assert not calls and box.pending == 0
        assert box.step_exchange(box.session, 1, "root")["frames"] == [frame]
        confirm_write(box, 1)
        assert not box.step_exchange(box.session, 1, "root")["frames"]

    asyncio.run(scenario())


def test_reenable_requires_new_eligible_input():
    async def scenario():
        box, calls = mailbox()
        advance(box, 4)
        await settled(box)
        assert not calls
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {"text": "寒暄"}))
        box.set_auto_exchange(False)
        box.set_auto_exchange(True)
        box.set_auto_exchange(False)
        advance(box, 8)
        assert not calls and box.pending == 1
        box.set_auto_exchange(False)
        advance(box, 12)
        assert not calls
        box.set_auto_exchange(True)
        advance(box, 16)
        await settled(box)
        assert not calls
        box.observe(1, ShadowContextFrame(2, "user", "user_input", {}))
        advance(box, 20)
        await settled(box)
        confirm_write(box, 1)
        confirm_write(box, 2)
        assert len(calls) == 1 and box.claimed == 2
        advance(box, 24)
        await settled(box)
        assert len(calls) == 1
    asyncio.run(scenario())


def test_passive_observation_receipts_never_enter_root_even_after_restore():
    async def scenario():
        box, calls = mailbox()
        session = box.session
        session.execution_id = "resident-root"
        session.activation_id = None
        frames = [
            {"revision": 1, "kind": "observation_receipt_delivery"},
            {"revision": 2, "kind": "user_input"},
            {"revision": 3, "kind": "observation_receipt_delivery"},
        ]
        session.latest_context = lambda since: {"frames": frames[since:]}
        for frame in frames:
            box.observe(1, ShadowContextFrame(frame["revision"], "runtime", frame["kind"], {}))
        box.restore_exchange(2, [])  # 旧检查点已经确认交流，但未确认观察程序回执。
        for at in (4, 8, 12):
            advance(box, at)
            await settled(box)
        assert calls == []
        assert box.step_exchange(session, 1, "root") is None
        assert box.step_exchange(session, 1, "resident-root") == {"frames": []}
        assert box.passive_claimed == 0
        restored, _ = mailbox()
        restored.session = session
        for frame in frames:
            restored.observe(1, ShadowContextFrame(frame["revision"], "runtime", frame["kind"], {}))
        restored.restore_exchange(2, [])
        restored.restore_passive(box.passive_claimed, box.passive_written)
        assert restored.step_exchange(session, 1, "resident-root") == {"frames": []}

    asyncio.run(scenario())


def test_host_driven_tool_supersedes_pending_wake_without_claiming_result():
    async def scenario():
        box, calls = mailbox()
        box.background_result("tool")
        box.background_result("tool", host_driven=True)
        box.background_result("tool")
        advance(box, 4)
        await settled(box)
        assert not calls and not box.pending_background and not box.claimed_background
        assert box.host_background == {"tool"}
        box.background_result("tool", consumed=True)
        box.background_result("tool", host_driven=True)
        box.background_result("delegate")
        advance(box, 8)
        await settled(box)
        assert calls == [True] and box.pending_background == {"delegate"}
        assert not box.host_background and box.claimed_background == {"tool"}
    asyncio.run(scenario())


def test_old_observation_receipts_restore_only_unconsumed_business_notice(tmp_path):
    from asonai.session.ledger import SessionLedger

    async def scenario():
        ledger = SessionLedger()
        ledger.attach_storage(tmp_path, resume=True)
        box, calls = mailbox()
        box.ledger = ledger
        seq = ledger.publish_diary({"instance": "target", "worker_id": "observer", "task_id": "1",
                                    "revision": 1, "finding_id": "finding", "text": "重要发现"})
        base = {"worker_id": "observer", "task_id": "1", "assignment_revision": 1,
                "finding_id": "finding", "request_id": "original", "notification_id": "finding",
                "status": "running", "display": {"state": "visible"}}
        # 旧版真实持久格式：重要发现已经确认，普通成功展示以及迟到错误仍未确认。
        old = [
            {**base, "id": "original:receipt:1", "version": 1, "root_wake": "queued", "wake_diary_seq": seq},
            {**base, "id": "original:receipt:2", "version": 2, "root_wake": "queued"},
            {**base, "id": "original:receipt:3", "version": 3, "display": {"state": "failed"}, "error": "显示失效"},
        ]
        for receipt in old:
            ledger._commit_shadow_input("runtime", "observation_receipt_delivery", receipt)
        for frame in ledger._shadow_frames:
            box.observe(1, frame, restoring=True)
        box.restore_passive(1, [])
        ledger.on_shadow_frame = box.observe
        box.session.latest_context = lambda since: {"frames": [
            {"revision": frame.revision, "kind": frame.kind, "content": frame.content}
            for frame in ledger._shadow_frames if frame.revision > since]}
        box.restore_observation_notices()
        box.restore_observation_notices()
        notices = [frame.content for frame in ledger._shadow_frames if frame.kind == "observation_notice"]
        assert len(notices) == 1 and notices[0]["error"] == "显示失效"
        assert notices[0]["text"] == "重要发现"
        assert box.passive_claimed == 1  # 迁移没有伪造模型对旧回执的消费确认。
        advance(box, 4)
        await settled(box)
        assert calls == [True]
        batch = box.step_exchange(box.session, 1, "root")
        assert [frame["kind"] for frame in batch["frames"]] == ["observation_notice"]
        assert box.step_exchange(box.session, 1, "root", written=[batch["frames"][0]["revision"]]) == {}
        # 先经普通步骤领取，再收到原代理可靠补发，不应再唤醒。
        assert box.observation_notice_consumed(notices[0]["notice_id"])
        box.trigger("screen_observer", notices[0]["notice_id"])
        assert ledger.publish_observation_notice(old[0], explicit=True) is None
        advance(box, 8)
        await settled(box)
        assert calls == [True]
        assert ledger.close_storage()
        await box.close()

    asyncio.run(scenario())


def test_background_result_waits_for_idle_window_and_actual_consumption():
    async def scenario():
        busy = True
        box, calls = mailbox(blocked=lambda: busy)
        box.background_result("result-a")
        box.background_result("result-a")
        box.background_result("already-written", consumed=True)
        box.background_result("already-written")
        advance(box, 4)
        await settled(box)
        assert calls == [] and box.pending_background == {"result-a"}
        busy = False
        box.notify()
        await asyncio.sleep(0)
        await settled(box)
        assert calls == [True]
        advance(box, 8)
        await settled(box)
        assert calls == [True] and box.pending_background == {"result-a"}
        box.background_result("result-a", consumed=True)
        box.background_result("result-a")
        advance(box, 12)
        await settled(box)
        assert calls == [True] and box.pending_background == set()

    asyncio.run(scenario())


def test_cancelled_background_execution_drops_old_pending_checkpoint_before_wake():
    async def scenario():
        box, calls = mailbox()
        box.session.execution_id = "execution-old"
        box.background_result("queued")
        box.background_result("written", consumed=True)
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        box.set_auto_exchange(False)
        advance(box, 4)
        # 撤销先于已安排的投递任务真正开始执行，旧结果不能触发空模型调用。
        box.session.execution_id = "execution-new"
        await settled(box)
        assert calls == [] and not box.pending_background and not box.claimed_background
        assert box.pending == 1 and box.claimed == 0  # 旧结果失效也不能取消普通交流的本窗暂缓。
        assert box.background_execution == "execution-new"

        restored, restored_calls = mailbox()
        restored.session.execution_id = "execution-new"
        restored.pending_background.add("queued")
        restored.claimed_background.add("written")
        restored.background_execution = "execution-old"
        advance(restored, 4)
        await settled(restored)
        assert restored_calls == [] and not restored.pending_background and not restored.claimed_background
        restored.background_result("current")
        advance(restored, 8)
        await settled(restored)
        assert restored_calls == [True] and restored.pending_background == {"current"}

    asyncio.run(scenario())


def test_root_checkpoint_consumes_exchange_independently_of_voice_activity():
    from asonai.server.websocket import SessionRuntime

    async def scenario():
        root = SimpleNamespace(available=True, activation_id=None, _visible_status="idle")
        runtime = SimpleNamespace(_closed=False, _application_session_ready=True,
                                  shadow_session=root, controller=SimpleNamespace())
        box, calls = mailbox(blocked=lambda: SessionRuntime._root_dispatch_blocked(runtime))
        for revision, (speaking, request, starting) in enumerate([
            (True, None, False), (False, object(), False), (False, None, True),
        ], start=1):
            runtime.controller.episode = SimpleNamespace(
                user_speaking=speaking, active_request=request, _dispatch_starting=starting)
            box.observe(1, ShadowContextFrame(revision, "user", "user_input", {"transcript": "交流"}))
            advance(box, 4 * revision)
            await settled(box)
            confirm_write(box, revision)
            assert len(calls) == box.claimed == revision

        root.activation_id, root._visible_status = "root-1", "running"
        box.observe(1, ShadowContextFrame(4, "main_agent", "delivered_speech", {"text": "已播报"}))
        advance(box, 16)
        await settled(box)
        assert len(calls) == box.claimed == 3 and box.pending == 4
        root._visible_status = "idle"
        advance(box, 20)
        await settled(box)
        confirm_write(box, 4)
        advance(box, 24)
        await settled(box)
        assert len(calls) == box.claimed == 4

    asyncio.run(scenario())


def test_busy_exchange_resumes_on_idle_and_pause_never_replays():
    async def scenario():
        state = {"busy": True}
        box, calls = mailbox(blocked=lambda: state["busy"])
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        advance(box, 4)
        state["busy"] = False
        advance(box, 4.4)
        await settled(box)
        assert calls == [True]
        advance(box, 8)
        await settled(box)
        assert len(calls) == 1
        box.observe(1, ShadowContextFrame(2, "user", "user_input", {}))
        advance(box, 100)
        await settled(box)
        assert len(calls) == 2
    asyncio.run(scenario())


def test_direct_event_claims_passive_exchange_but_not_later_versions():
    async def scenario():
        gate = asyncio.Event()
        box, calls = mailbox(delivery=gate.wait)
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        box.set_auto_exchange(False)
        box.trigger("research_completed", "card-1")
        await asyncio.sleep(0)
        box.observe(1, ShadowContextFrame(2, "user", "user_input", {}))
        box.trigger("research_completed", "card-2")
        gate.set()
        await settled(box)
        confirm_write(box, 1)
        assert box.claimed == 1
        assert box.direct == {"research_completed": "card-2"}
        advance(box, 4)
        await settled(box)
        confirm_write(box, 2)
        assert len(calls) == 2 and box.claimed == 2 and not box.direct
        box.trigger("research_completed", "card-2")
        advance(box, 8)
        await settled(box)
        assert len(calls) == 2
    asyncio.run(scenario())


def test_explicit_request_works_after_reenable_without_replaying_old_exchange():
    async def scenario():
        box, calls = mailbox()
        box.set_auto_exchange(False)
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        box.set_auto_exchange(True)
        advance(box, 8)
        await settled(box)
        assert not calls
        box.trigger("voice_request", 7)
        await settled(box)
        assert len(calls) == 1
    asyncio.run(scenario())


def test_root_caused_speech_does_not_trigger_exchange_loop():
    box, _calls = mailbox()
    box.observe(1, ShadowContextFrame(1, "main_agent", "delivered_speech", {"root_cause": True}))
    assert box.pending == 0
    box.observe(1, ShadowContextFrame(2, "main_agent", "delivered_speech", {"text": "实际回答"}))
    assert box.pending == 2
    import pytest
    assert parse_shadow_wake({})
    with pytest.raises(ValueError):
        parse_shadow_wake({"request": True, "defer": True})


def test_shared_heartbeat_survives_voice_unsubscribe():
    from asonai.agent.root_scheduler import SessionHeartbeat
    from asonai.agent.runtime_events import HeartbeatPulse
    from tests.test_scheduler_staircase import _speaking_runtime, _BlockingProvider

    async def scenario():
        heartbeat = SessionHeartbeat()
        runtime = _speaking_runtime(_BlockingProvider())
        runtime.session_heartbeat = heartbeat
        root_pulses = []
        heartbeat.subscribe(root_pulses.append)
        runtime._ensure_runner = lambda: None
        runtime._start_heartbeat_clock_sync()
        assert runtime._heartbeat_clock is None, '语音不再创建第二个计时线程'
        heartbeat._deliver(HeartbeatPulse(0, 1, 0.4))
        assert runtime.heartbeat_queue.qsize() == 1
        await runtime._stop_heartbeat_clock()
        assert runtime.heartbeat_queue.empty(), '旧语音实例的缓冲脉冲不能跨输入生命周期重放'
        heartbeat._deliver(HeartbeatPulse(0, 2, 0.8))
        assert len(root_pulses) == 2
        assert len(heartbeat.listeners) == 1
    asyncio.run(scenario())


def test_startup_transaction_holds_direct_events_until_session_ready():
    async def scenario():
        box, calls = mailbox()
        state = {"ready": False}
        box.ready = lambda: state["ready"]
        box.trigger("research_restored", "saved-job")
        await asyncio.sleep(0)
        assert not calls and box.direct
        state["ready"] = True
        box.notify()
        await asyncio.sleep(0)
        await settled(box)
        assert len(calls) == 1 and not box.direct
    asyncio.run(scenario())


def test_voice_request_recovery_reuses_logical_delivery_identity():
    from tests.test_scheduler_staircase import _speaking_runtime, _BlockingProvider
    from asonai.server.websocket import SessionRuntime
    from asonai.agent.decision_envelope import Action

    async def scenario():
        box, calls = mailbox()
        host = object.__new__(SessionRuntime)
        host.root_mailbox = box
        host.shadow_session = SimpleNamespace(available=True)
        voice = _speaking_runtime(_BlockingProvider())
        voice.shadow_waker = host._wake_shadow
        actions = (Action('request_shadow', {}),)
        assert await voice._submit_shadow_actions(('voice', 'first'), 'turn', actions, request_key='logical-request')
        await settled(box)
        assert await voice._submit_shadow_actions(('voice', 'recovery'), 'turn', actions, request_key='logical-request')
        await settled(box)
        assert len(calls) == 1
    asyncio.run(scenario())


def test_child_status_updates_secondary_mailbox_without_root_wake():
    from asonai.dsh.checklists import VoiceChecklists
    from asonai.session.ledger import SessionLedger

    async def scenario():
        box, calls = mailbox()
        lists = VoiceChecklists()
        ledger = SessionLedger()
        box.ledger = ledger
        row = {"id": "a", "role": "research", "run": "task-a", "title": "调研",
               "state": "reported", "revision": 1, "summary": "核对资料", "todos": []}
        assert lists.accept(row, ledger.secondary_mailbox)
        assert lists.accept({**row, "id": "b", "run": "task-b"}, ledger.secondary_mailbox)
        assert lists.accept({**row, "revision": 2, "summary": "更新进度"}, ledger.secondary_mailbox)
        assert not lists.accept(row, ledger.secondary_mailbox)
        advance(box, 3.9)
        assert not calls and box.task is None
        advance(box, 4)
        assert not calls and box.task is None
        assert {item["id"]: item["revision"] for item in lists.display_rows()} == {"a": 2, "b": 1}
        assert len(ledger.secondary_mailbox.snapshot()) == 2
        advance(box, 8)
        assert not calls and box.task is None
    asyncio.run(scenario())


def test_child_status_does_not_interfere_with_independent_completion_delivery():
    from asonai.dsh.checklists import VoiceChecklists
    from asonai.session.ledger import SessionLedger

    async def scenario():
        busy = [True]
        box, calls = mailbox(blocked=lambda: busy[0])
        lists = VoiceChecklists()
        box.ledger = ledger = SessionLedger()
        row = {"id": "research", "role": "research", "run": "research-task", "title": "调研",
               "state": "reported", "revision": 5, "summary": "等待来源", "todos": []}
        assert lists.accept(row, ledger.secondary_mailbox)
        advance(box, 4)
        assert box.task is None
        box.trigger("research_completed", "task")
        await settled(box)
        assert len(calls) == 1
        busy[0] = False
        assert lists.accept({**row, "revision": 6, "summary": "来源已找到"}, ledger.secondary_mailbox)
        advance(box, 8)
        await settled(box)
        assert len(calls) == 1
        assert lists.display_rows()[0]["revision"] == 6
        advance(box, 12)
        await settled(box)
        assert len(calls) == 1
    asyncio.run(scenario())


def test_diary_is_passive_and_uses_separate_step_confirmation():
    async def scenario():
        box, calls = mailbox()
        session = box.session
        session.activation_id = "root"
        session.context_source = SimpleNamespace(shadow_context_epoch=1)
        rows = [{"event_seq": 1}, {"event_seq": 2}]
        box.ledger = SimpleNamespace(diary_since=lambda seq: rows[seq:])
        box.diary(2)
        box.set_auto_exchange(False)
        advance(box, 3)
        assert not calls
        advance(box, 4)
        await settled(box)
        assert calls == [] and box.diary_claimed == 0
        assert box.step_exchange(session, 1, "root") == {"frames": [], "diary": rows, "diary_through": 2}
        rows.append({"event_seq": 3})
        box.diary(3)
        assert box.step_exchange(session, 1, "root", diary_through=3) is None
        assert box.step_exchange(session, 1, "old", diary_through=2) is None
        assert box.step_exchange(session, 1, "root", diary_through=2, written=[500]) is None
        assert box.diary_claimed == 0
        assert box.step_exchange(session, 1, "root", diary_through=2) == {}
        assert box.step_exchange(session, 1, "root")["diary"] == rows[2:]
        box.step_exchange(session, 1, "root", diary_through=3)
        advance(box, 8)
        await settled(box)
        assert calls == [] and box.claimed == 0
        box.reset(2)
        assert box.diary_claimed == box.diary_pending == 0
    asyncio.run(scenario())


def test_unwritten_exchange_retries_and_restores_sparse_confirmations():
    async def scenario():
        box, calls = mailbox()
        session = box.session
        rows = [ShadowContextFrame(i, "user", kind, {}) for i, kind in
                enumerate(("user_input", "observation", "delivered_speech"), 1)]
        session.latest_context = lambda since: {"frames": [vars(row) for row in rows[since:]]}
        for row in rows:
            box.observe(1, row)
        advance(box, 4)
        await settled(box)
        assert calls == [True] and box.claimed == 0
        session.last_applied_revision = 3
        assert box.step_exchange(session, 1, "root", written=[1, 2]) is None
        assert box.step_exchange(session, 1, "root", written=[3]) == {}
        assert box.claimed == 0 and box.written == {3}
        saved = (box.claimed, sorted(box.written))
        box.reset(1)
        box.anchor = 0
        for row in rows:
            box.observe(1, row, restoring=True)
        box.restore_exchange(*saved)
        assert [row["revision"] for row in box.step_exchange(session, 1, "root")["frames"]] == [1]
        advance(box, 4)
        await settled(box)
        assert len(calls) == 2 and box.claimed == 0
        assert box.step_exchange(session, 1, "root", written=[1]) == {}
        assert box.step_exchange(session, 1, "root", written=[1]) == {}
        assert box.claimed == 3 and not box.written
        advance(box, 8)
        await settled(box)
        assert len(calls) == 2
    asyncio.run(scenario())


def test_lost_confirmation_recovers_without_waking_again():
    async def scenario():
        box, calls = mailbox()
        checked = []
        async def reconcile(revisions):
            checked.append(revisions)
            return revisions
        box.session.written_exchange = reconcile
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        advance(box, 4)
        await settled(box)
        assert len(calls) == 1 and box.claimed == 0
        box.session.last_applied_revision = 1
        advance(box, 8)
        await settled(box)
        assert checked == [[1]] and box.claimed == 1 and len(calls) == 1
    asyncio.run(scenario())


def test_cold_restore_resends_only_missing_exchange_without_unheard_text(tmp_path):
    """落盘再建根信箱，确认缺口时不得读出本地保留的未播正文。"""
    from asonai.dsh.bridge import DshShadowAgentSession
    from asonai.server.websocket import SessionRuntime
    from asonai.session import DeliveryReport, SessionLedger
    from asonai.shadow_agent.context import ShadowContextProjector

    def open_session():
        ledger = SessionLedger()
        ledger.attach_storage(tmp_path, resume=True)
        owner = SimpleNamespace(history=ledger)
        session = SimpleNamespace(context_source=ShadowContextProjector(ledger),
                                  epoch=ledger.shadow_context_epoch, activation_id="root")
        session.latest_context = lambda since: DshShadowAgentSession.latest_context(session, since)
        box = owner.root_mailbox = RootMailbox(session, lambda: False,
            changed=lambda: SessionRuntime._save_root_mailbox(owner))
        box.reset(session.epoch)
        for frame in ledger.shadow_context_snapshot().frames:
            box.observe(session.epoch, frame, restoring=True)
        saved = ledger.session_state.get("root_mailbox", {})
        box.restore_exchange(saved.get("claimed", 0), saved.get("written", []))
        ledger.on_shadow_frame = box.observe
        return ledger, box, lambda **kw: box.step_exchange(session, session.epoch, "root", **kw)

    ledger, box, step = open_session()
    try:
        ledger.commit_delivery("s", "前半句未播标记", DeliveryReport(
            "partial", "interrupted", heard_text="前半句", unheard_text="未播标记"))
        ledger.commit_input("next", "下一项")
        assert len(step()["frames"]) == 2
        assert step(written=[2]) == {}
        assert box.claimed == 0
    finally:
        assert ledger.close_storage()

    ledger, box, step = open_session()
    try:
        batch = step()
        assert [f["revision"] for f in batch["frames"]] == [1]
        assert "未播标记" not in str(batch)
        assert "未播标记" not in str(ledger.shadow_context_snapshot())
        assert ledger.speech_delivery_records("s")[0]["delivery"]["unheard_text"] == "未播标记"
        assert step(written=[1]) == {}
        assert box.claimed == 2 and step()["frames"] == []
    finally:
        assert ledger.close_storage()


def test_no_pulse_delivery_recovers_clarification_and_inflight_events():
    async def scenario():
        ready, gate = False, asyncio.Event()
        box, calls = mailbox(delivery=gate.wait)
        box.ready = lambda: ready
        box.clarification = lambda: {"question": "什么时候？"}
        box.set_auto_exchange(False)
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        await asyncio.sleep(0)
        assert not calls and box._clarification_input
        ready = True
        box.notify()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert calls == [True]
        box.trigger("research_completed", "late")
        gate.set()
        for _ in range(6):
            await asyncio.sleep(0)
        assert len(calls) == 2 and not box.direct and not box._clarification_input
        assert box._timer is None
        await box.close()
    asyncio.run(scenario())


def test_off_switch_cannot_suppress_independent_notice_or_replay_passive_content():
    async def scenario():
        box, calls = mailbox()
        box.set_auto_exchange(False)
        box.observe(1, ShadowContextFrame(1, "user", "user_input", {}))
        box.requeue_unread(1)
        box.requeue_unread(2)
        await asyncio.sleep(0)
        assert not calls and not box.direct
        box.observe(1, ShadowContextFrame(3, "runtime", "observation_notice", {}))
        await asyncio.sleep(0)
        await settled(box)
        assert len(calls) == 1
        confirm_write(box, 1)
        confirm_write(box, 3)
        box.requeue_unread(1)
        box.notify()
        await asyncio.sleep(0)
        assert len(calls) == 1 and not box.direct and not box._timer
        await box.close()
    asyncio.run(scenario())


def test_unavailable_uses_one_retry_and_ambiguous_wake_never_replays():
    from asonai.dsh.bridge import DshBridgeError
    async def scenario():
        box, calls = mailbox()
        box._now = time.monotonic
        async def wake():
            calls.append(True)
            if len(calls) == 1:
                return "unavailable"
            raise DshBridgeError("回执丢失", operation="wake", transport=True)
        box.session.request_wake = wake
        box.trigger("voice_request", "one")
        await settled(box)
        await asyncio.sleep(0)
        assert box._timer and box.direct
        box.backoff_until = 0
        box._advance()
        await settled(box)
        box.notify()
        await asyncio.sleep(0)
        assert len(calls) == 2 and not box._timer and not box.direct
        await box.close()
    asyncio.run(scenario())
