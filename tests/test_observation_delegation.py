"""根委派的采集、冻结、消费、停止及回看通过同一正式入口验证。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
import pytest

from asonai.screen_observation.service import ScreenObservationService
from asonai.screen_observation.attention import full_time
from tests.test_observation_service import owner
from tests.test_observation_coordinator import Transport, material


GUIDE = {"focus": "安装结果及进度", "wake_voice_when": "安装完成", "wake_root_when": "出现错误"}
DECISION = {"finding": "正在安装", "wake": "voice", "status": "running",
            "interval_ticks": 1, "display": [{"content": "正在安装", "duration_seconds": 12}]}


def setup(tmp_path, monkeypatch):
    runtime, episode = owner()
    runtime.conversation = SimpleNamespace(conversation_id=episode.episode_id)
    episode._wake = Mock()
    runtime.root_mailbox = Mock(closed=False)
    runtime.floating_display = SimpleNamespace(target=lambda: "window", delivery=0, submit=AsyncMock(return_value=1),
                                               revoke_observation=Mock())
    gate, requested = asyncio.Event(), asyncio.Event()
    calls = []
    decision = dict(DECISION)

    async def call(op, body):
        calls.append((op, body))
        if op == "observation.step":
            requested.set()
            await gate.wait()
        result = dict(decision)
        if op == "observation.step" and "tasks" not in body:
            # 通过独立动作模拟展示及通知，正式结果只提交观察发现和状态。
            worker = service.task_service(body["assignment"]["task_id"]).worker
            request = body["request_id"]
            wake, cards = result.pop("wake", None), result.pop("display", [])
            if cards is None:
                cards = [{"content": "无效展示"}]
            for card in cards:
                await worker.act(request, "show", "show_floating_display", card)
            if wake and worker._current(body["assignment_revision"]) and isinstance(result.get("finding"), str):
                await worker.act(request, "notify", "wake_" + wake, {"content": result["finding"]})
        return {"result": "accepted", "decision": result}

    runtime.shadow_session = SimpleNamespace(client=SimpleNamespace(call=call, retire_observation_cycle=AsyncMock()), voice_session_id=episode.episode_id,
        dsh_session_id="root", epoch=1, observation_material_ready=Mock())
    transport = Transport()
    monkeypatch.setenv("ASONAI_PROCESS_HOST", "synthetic")
    monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport", lambda *a, **kw: transport)
    service = ScreenObservationService(runtime, tmp_path)
    return service, episode, transport, gate, requested, calls, decision


async def image(cycle, sequence):
    metadata, data = material(sequence)
    metadata["frames"][0]["device_time_us"] = sequence * 1_000_000
    metadata["cycle_id"] = cycle.cycle_id
    await cycle.receive_image(sequence, metadata, data)


def test_worker_consumes_backlog_once_and_dispatches_after_material_is_ready(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        worker, ledger = service.worker, episode.ledger
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            cycle = service.cycle
            await image(cycle, 1)
            assert ledger.secondary_mailbox.snapshot() == {}
            worker.tick(episode)
            worker.tick(episode)
            assert worker.task is None
            worker.tick(episode)
            await asyncio.wait_for(requested.wait(), 1)
            assert cycle.consumed_through == 0
            batch, frozen = service.freeze("voice", ledger.secondary_mailbox.snapshot()), service.request_snapshot()
            assert not batch and not frozen["assets"]
            service.consume(batch)
            await image(cycle, 2)
            second_at = full_time(cycle.pending_batches()[-1]["assets"][0]["from"])
            cycle.receive_state({"sequence": 2, "major_through": 2})
            assert sum(op == "observation.step" for op, _ in calls) == 1
            def assert_published(_kind):
                assert ledger.secondary_mailbox.snapshot(), "唤醒前须有材料"
            episode._wake.side_effect = assert_published
            gate.set()
            await worker.task
            assert cycle.consumed_through == 1 and worker.interval == 1
            episode._wake.assert_called_once_with("OBSERVATION_FINDING_READY")
            assert [(r["kind"], r["payload"]["text"]) for r in ledger.secondary_mailbox.snapshot().values()] == [("observation_finding", "正在安装")]
            assert len([r for r in ledger._diary_events if r.kind == "observation_finding"]) == 1
            worker.tick(episode)
            await worker.task
            assert cycle.consumed_through == 2
            assert "checkpoint" not in next(body for op, body in reversed(calls) if op == "observation.step")
            assert episode._wake.call_count == 2 and service.owner.floating_display.submit.await_count == 1
            findings = [r.content for r in ledger._diary_events if r.kind == "observation_finding"]
            assert len(findings) == 2 and findings[0]["finding_id"] != findings[1]["finding_id"]
            assert [f["ranges"][0]["asset_id"] for f in findings] == ["1", "2"]
            # 新图和原图回看各有自己的消费边界。
            recalled = service.query_observation(voice_session_id=episode.episode_id, at=second_at)
            assert recalled["assets"][0]["asset_id"] == "2"
            decision.update(finding="安装失败", wake=None, status="blocked")
            await image(cycle, 3)
            third_at = full_time(cycle.pending_batches()[-1]["assets"][0]["from"])
            worker.tick(episode)
            await worker.task
            assert service.status()["requested"] and worker.outcome == "blocked"
            service.owner.root_mailbox.trigger.assert_called_once()
            assert service.query_observation(voice_session_id=episode.episode_id, at=third_at)["assets"]
            assert not episode.input_scope_closed
        finally:
            await service.close()
    asyncio.run(run())


def test_progress_is_generated_without_checklist_or_extra_notifications(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        decision.update(wake=None, display=[])
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            gate.set()
            await service.task
            worker, cycle = service.worker, service.cycle
            await image(cycle, 1)
            cycle.receive_state({"sequence": 1, "major_through": 1})
            await asyncio.wait_for(requested.wait(), 1)
            await worker.task
            await asyncio.sleep(0)
            assert worker.progress["summary"] == "正在安装"
            reports = [body for op, body in calls if op == "observation.checklist"]
            assert not reports and worker.progress["todos"] == []
            assert worker.progress["title"] == GUIDE["focus"]
            instance = worker.task_instance_id
            await service.control_capture("pause")
            assert worker.progress["state"] == "paused"
            await service.control_capture("resume")
            assert worker.progress["state"] == "running"
            assert worker.task_instance_id == instance
            decision.update(finding="出现新画面", wake=None)
            await image(cycle, 2)
            worker.tick(episode)
            await worker.task
            assert sum(op == "observation.checklist" for op, _ in calls) == 0
            assert worker.progress["summary"] == "出现新画面"
            assert all("todos" not in body for op, body in calls if op == "observation.step")
            notes = [f.content["text"] for f in episode.ledger._diary_events if f.kind == "observation_finding"]
            assert notes == ["正在安装", "出现新画面"]
            await service.delegate(episode, "stop")
            assert worker.progress["state"] == "stopped"
            assert worker.progress["summary"] == "出现新画面"
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
            assert worker.task_instance_id != instance and "summary" not in worker.progress
            assert cycle.consumed_through == 2
        finally:
            await service.close()
    asyncio.run(run())


def test_root_reassigns_or_restarts_and_old_results_have_no_effect(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, _ = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker = service.worker
            session = worker.session_id
            cycle = service.cycle
            await image(cycle, 1)
            cycle.receive_state({"sequence": 1, "major_through": 1})
            await asyncio.wait_for(requested.wait(), 1)
            old_request = worker.task
            await service.delegate(episode, "update", assignment={**GUIDE, "focus": "错误码"})
            assert worker.session_id == session and service.cycle is cycle
            gate.set()
            await old_request
            episode._wake.assert_not_called()
            assert not episode.ledger.secondary_mailbox.snapshot()
            assert cycle.consumed_through == 0
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE, restart=True)
            assert worker.session_id != session and worker.progress.get("summary") is None
            assert any(op == "observation.close" and body["worker_id"] == session for op, body in calls)
            await service.task
            episode.input_scope_closed = True
            service.tick(episode)
            assert not worker.session_id and not service.status()["requested"]
        finally:
            await service.close()
    asyncio.run(run())


@pytest.mark.parametrize("region", [None, dict(x=6, y=4, width=10, height=8, reference_width=100,
    reference_height=100, detection="local", focus_color="#ff3300", color_tolerance=18)])
def test_forced_stop_and_replayed_restart_respect_listening_boundary(tmp_path, monkeypatch, region):
    async def run():
        service, episode, _, gate, requested, calls, _ = setup(tmp_path, monkeypatch)
        try:
            args = dict(target="desktop", assignment=GUIDE, restart=True, request_id="root-delegation")
            if region is not None:
                args["region"] = region
            first = await service.delegate(episode, "start", **args)
            assert await service.delegate(episode, "start", **args) == first
            normalized = {k:v for k,v in region.items() if k not in ("focus_color","color_tolerance")} if region else None
            if region is not None:
                assert first["region"] == normalized
                with pytest.raises(ValueError, match="重复观察委派"):
                    await service.delegate(episode, "start", **{**args, "region": {**region, "color_tolerance": 19}})
            assert sum(op == "observation.open" for op, _ in calls) == 1
            await service.task
            await image(service.cycle, 1)
            service.cycle.receive_state({"sequence": 1, "major_through": 1})
            await asyncio.wait_for(requested.wait(), 1)
            worker = service.worker
            step = worker.task
            request = next(body for op, body in calls if op == "observation.step")
            assert request["assignment"]["region"] == normalized
            paired = worker.frozen_subtitles(request["request_id"], ["1"])[0]
            assert paired["asset_id"] == "1"
            assert not {"frames", "sha256", "capture_cycle_id"} & paired.keys()
            episode.input_scope_closed = True
            service.tick(episode)
            gate.set()
            await asyncio.gather(step, return_exceptions=True)
            assert not service.status()["requested"] and worker.session_id is None
            assert not episode.ledger.secondary_mailbox.snapshot()
            episode._wake.assert_not_called()
            service.owner.root_mailbox.trigger.assert_not_called()
            service.owner.floating_display.submit.assert_not_awaited()
        finally:
            await service.close()
    asyncio.run(run())


def test_intervening_display_is_preserved_and_lost_target_reports_to_root(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, _, _ = setup(tmp_path, monkeypatch)
        try:
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
            await service.task
            await image(service.cycle, 1)
            service.cycle.receive_state({"sequence": 1, "major_through": 1})
            await asyncio.wait_for(requested.wait(), 1)
            service.owner.floating_display.delivery += 1
            gate.set()
            await service.worker.task
            service.owner.floating_display.submit.assert_awaited_once()
            assert service.owner.floating_display.submit.await_args.kwargs["observation_key"] == (
                service.worker.session_id, service.task_id, service.worker.revision)
            service.cycle.receive_state({"sequence": 1, "error": "目标窗口已关闭"})
            service.worker.tick(episode)
            await service.worker.task
            assert service.worker.outcome == "blocked" and not service.status()["requested"]
            findings = [row for row in episode.ledger.secondary_mailbox.snapshot().values() if row["kind"] == "observation_finding"]
            assert "目标窗口已关闭" in findings[-1]["payload"]["text"]
            service.owner.root_mailbox.trigger.assert_called_once()
        finally:
            await service.close()
    asyncio.run(run())


def test_distinct_slots_share_capacity_and_keep_independent_workers(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, calls, _ = setup(tmp_path,monkeypatch)
        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport",
                            lambda *a, **kw: Transport())
        slots = [service.task_service(str(i),create=True) for i in range(1,5)]
        try:
            for slot in slots:
                await slot.delegate(episode,"start",target="desktop",device_id="server",assignment=GUIDE, restart=True)
                await slot.task
            assert len({slot.worker.session_id for slot in slots}) == 4
            assert len({slot.cycle.cycle_id for slot in slots}) == 4
            assert len({id(slot.cycle.archive.storage) for slot in slots}) == 1
            assert len(service.status()["tasks"]) == 3
            try:
                service.task_service("5",create=True)
            except RuntimeError as error:
                assert error.code == "CAPACITY"
            else:
                raise AssertionError("未执行并行目标上限")
            await slots[1].delegate(episode,"stop")
            assert slots[1].cycle is None
            assert all(slot.cycle and not slot.cycle.closed for slot in (service,slots[2],slots[3]))
            assert len([op for op,_ in calls if op=="observation.open"])==4
        finally:
            gate.set()
            await service.close()
        assert all(slot.cycle is None for slot in slots)
    asyncio.run(run())


def test_audio_adjustment_preserves_task_instance_and_bound_scope(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, _, _ = setup(tmp_path, monkeypatch)
        flags = []

        def capture(*args, **kwargs):
            flags.append(kwargs.get("capture_audio", True))
            return Transport()

        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport", capture)
        try:
            await service.delegate(episode, "start", target="desktop", device_id="server", assignment=GUIDE)
            await service.task
            initial = service.worker.session_id, service.cycle.archive, service._bound_device
            instance = service.worker.task_instance_id
            for enabled in (False, True):
                async with service._control_lock:
                    await service.adjust_channels(episode, {"capture_audio": enabled})
                await service.task
                assert initial == (service.worker.session_id, service.cycle.archive, service._bound_device)
                assert service.worker.task_instance_id == instance
            assert flags == [True, False, True]
            assert service.capture_revision == 3
            gate.set()
            await image(service.cycle, 1)
            service.worker.major()
            await service.worker.task
            prior = dict(service.worker.settled)
            assert prior
            await service.delegate(episode, "start", target="desktop", device_id="server", assignment=GUIDE, capture_audio=False)
            await service.task
            assert initial == (service.worker.session_id, service.cycle.archive, service._bound_device)
            assert service.worker.task_instance_id == instance
            assert service.worker.settled == prior
            try:
                await service.adjust_channels(episode, {"capture_audio": True})
            except ValueError:
                pass
            else:
                raise AssertionError("受托任务不能自行扩大采集范围")
            assert flags[-1] is False
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_audio_only_consumes_frozen_subtitles_without_image_references(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        flags = []

        def capture(*args, **kwargs):
            flags.append(kwargs)
            return Transport()

        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport", capture)
        try:
            await service.delegate(episode, "start", target="desktop", device_id="server",
                                   assignment=GUIDE, capture_images=False)
            await service.task
            assert flags == [{"capture_images": False}]
            worker, cycle = service.worker, service.cycle
            assert cycle.consumed_through == 0
            worker.major()
            assert worker.task is None
            row = dict(sequence=1, cycle_id=cycle.cycle_id, text="开始安装", **{"from": 1., "to": 2.})
            service._transcript_ready(row)
            worker.major()
            await asyncio.wait_for(requested.wait(), 2)
            service._transcript_ready({**row, "sequence": 2, "text": "正在复制"})
            first = next(item for op, item in calls if op == "observation.step")
            assert "reference" not in first and not first["model_policy"]["requires_images"]
            assert [r["text"] for r in first["transcripts"]] == ["开始安装"]
            gate.set()
            await worker.task
            assert service.transcript_through == 1 and list(service.pending_transcripts) == [2]
            worker.major()
            await worker.task
            assert service.transcript_through == 2 and not service.pending_transcripts
            service._transcript_ready(row)
            worker.major()
            assert sum(op == "observation.step" for op, _ in calls) == 2
            assert cycle.consumed_through == 0
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_all_nonempty_channel_combinations_freeze_only_changed_materials(tmp_path, monkeypatch):
    async def run(mask):
        service, episode, _, gate, requested, calls, decision = setup(tmp_path / str(mask), monkeypatch)
        structure, images, audio = [bool(mask & bit) for bit in (1, 2, 4)]
        conn = service.owner.devices.connection("server")
        route = dict(device_id="server", connection_generation=conn.connection_generation,
                     executor_generation=conn.executor_generation)
        window = dict(window_id=41, process_id=205, class_name="Fixture")
        data = {"snapshot": {"windowId": 41, "processId": 205, "className": "Fixture"},
                "elements": [{"name": "开始", "controlType": "Button", "enabled": True}],
                "cua": {"subscribed": True, "reliable": False, "interval": 1}}
        async def read(connection, request_id, operation, args, **_):
            assert connection == conn and operation == "cua.watch"
            if args.get("close"):
                return {"closed": True}
            stamp = "a" * 32 if data["elements"][0]["name"] == "开始" else "b" * 32
            return {**data, "capturedAt": 1700000000000, "stamp": stamp, "changed": args["stamp"] != stamp}
        service.owner.device_router = SimpleNamespace(read_transient=AsyncMock(side_effect=read))
        try:
            await service.delegate(episode, "start", assignment=GUIDE, window=window, route=route,
                                   capture_images=images, capture_audio=audio, capture_structure=structure)
            await service.task
            cycle = service.cycle
            assert cycle is not None, service.error
            if structure:
                await cycle.structure.pending
                assert set(service.owner.device_router.read_transient.await_args.args[3]) == {
                    "watchId", "stamp", "windowId", "className", "processId"}
                assert service.status()["structure"]["subscribed"]
            if images:
                await image(cycle, 1)
            if audio:
                service._transcript_ready({"cycle_id": cycle.cycle_id, "sequence": 1, "from": 1., "to": 2., "text": "安装中"})
            service.worker.major()
            await asyncio.wait_for(requested.wait(), 2)
            first = next(value for op, value in calls if op == "observation.step")
            assert ("reference" in first) == images
            assert ("structure" in first) == structure
            assert ("transcripts" in first) == audio
            assert first["assignment"]["capture_audio"] == audio
            gate.set()
            await service.worker.task
            if structure:
                assert cycle.structure.consumed == 1
                cycle.structure.next_read = 0
                cycle.structure.schedule(cycle)
                await cycle.structure.pending
                assert cycle.structure.ready is None
                assert cycle.structure.sequence == 1
                service.worker.major()
                assert sum(op == "observation.step" for op, _ in calls) == 1
                data["elements"][0]["name"] = "完成"
                cycle.structure.next_read = 0
                cycle.structure.schedule(cycle)
                await cycle.structure.pending
                assert cycle.structure.sequence == 2
                service.worker.major()
                await service.worker.task
                assert cycle.structure.consumed == 2
                assert cycle.archive.status()["structures"] == 2
                observed = await service.query_material(voice_session_id=episode.episode_id,
                    material="structure", start="1970-01-01T00:00:00Z", end="2100-01-01T00:00:00Z")
                assert [row["controls"][0]["name"] for row in observed["items"]] == ["开始", "完成"]
                if mask == 7:
                    identity = service.worker.session_id
                    async with service._control_lock:
                        await service.adjust_channels(episode, {"capture_images": False, "capture_audio": False})
                    await service.task
                    assert service.worker.session_id == identity and service.cycle.structure
                    async with service._control_lock:
                        await service.adjust_channels(episode, {"capture_structure": False, "capture_audio": True})
                    await service.task
                    assert service.worker.session_id == identity and not service.cycle.structure
                    assert not service.capture_images and service.capture_audio
        finally:
            gate.set()
            await service.close()
    for mask in range(1, 8):
        asyncio.run(run(mask))


def test_mixed_transcripts_arrive_after_consumption_without_replaying_images(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        try:
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
            await service.task
            cycle, worker = service.cycle, service.worker
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(requested.wait(), 2)
            row = {"cycle_id": cycle.cycle_id, "from": 1., "to": 2., "sequence": 1, "text": "字幕迟到"}
            service._transcript_ready(row)
            gate.set()
            await worker.task
            worker.major()
            await worker.task
            batches = [value for op, value in calls if op == "observation.step"]
            assert len(batches) == 2 and "transcripts" not in batches[0]
            assert "reference" not in batches[1] and not batches[1]["model_policy"]["requires_images"]
            assert batches[1]["transcripts"][0]["text"] == "字幕迟到"
            service._transcript_ready({**row, "cycle_id": cycle.archive.cycle_id, "capture_cycle_id": cycle.cycle_id})
            service._transcript_ready({**row, "sequence": 2, "capture_cycle_id": "another"})
            worker.major()
            assert not service.pending_transcripts and not service._recalls
            assert sum(op == "observation.step" for op, _ in calls) == 2
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_model_change_blocks_only_incompatible_material_and_recovers_without_reset(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        client = service.owner.shadow_session.client
        original = client.call
        blocked = []

        async def route(op, body):
            if op == "observation.step" and body["model_policy"]["requires_images"] and not blocked:
                blocked.append(body)
                return {"result": "not_started", "code": "OBSERVATION_MODEL_UNAVAILABLE", "message": "缺少图片能力"}
            return await original(op, body)

        client.call = route
        gate.set()
        try:
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
            await service.task
            cycle, worker = service.cycle, service.worker
            identity = worker.session_id
            await image(cycle, 1)
            worker.major()
            await worker.task
            assert worker.model_block and service.status()["observer"]["model_block"] == "缺少图片能力"
            assert cycle.consumed_through == 0 and worker.application_receipt["materials"] == "retained"
            task = worker.task
            for _ in range(10):
                worker.tick(episode)
            assert worker.task is task
            service._transcript_ready({"cycle_id": cycle.cycle_id, "sequence": 1, "from": 1., "to": 2., "text": "新字幕"})
            worker.major()
            await worker.task
            assert worker.model_block and service.transcript_through == 1 and cycle.consumed_through == 0
            assert "reference" not in next(body for op, body in calls if op == "observation.step")
            service.bind_provider(episode.provider)
            worker.major()
            await worker.task
            assert not worker.model_block and worker.session_id == identity and service.cycle is cycle
            assert cycle.consumed_through == 1 and worker.progress["summary"] == "正在安装"
            delivered = [body for op, body in calls if op == "observation.step"]
            assert len(delivered) == 2 and "transcripts" not in delivered[1]
        finally:
            await service.close()
    asyncio.run(run())


def test_pause_during_channel_handover_blocks_new_capture_until_resume(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, _, _ = setup(tmp_path, monkeypatch)
        opened, closing, release = [], asyncio.Event(), asyncio.Event()

        def capture(*args, **kwargs):
            opened.append(kwargs)
            return Transport()

        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport", capture)
        try:
            await service.delegate(episode, "start", target="desktop", device_id="server", assignment=GUIDE)
            await service.task
            old = service.cycle
            finish = old.finish_capture

            async def delayed():
                closing.set()
                await release.wait()
                await finish()

            old.finish_capture = delayed

            async def change():
                async with service._control_lock:
                    await service.adjust_channels(episode, {"capture_audio": False})

            swap = asyncio.create_task(change())
            await asyncio.wait_for(closing.wait(), 2)
            pause = asyncio.create_task(service.control_capture("pause"))
            await asyncio.sleep(0)
            release.set()
            await swap
            assert (await pause)["state"] == "paused"
            for _ in range(4):
                service.tick(episode)
            assert len(opened) == 1 and service.cycle is None and old.capture_stopped
            await service.control_capture("resume")
            await service.task
            assert len(opened) == 2 and opened[-1]["capture_audio"] is False
            assert service.status()["state"] == "running"
        finally:
            gate.set()
            release.set()
            await service.close()
    asyncio.run(run())


def test_transient_structure_failure_retries_and_local_loss_preserves_media(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, _ = setup(tmp_path, monkeypatch)
        conn = service.owner.devices.connection("server")
        route = dict(device_id="server", connection_generation=conn.connection_generation,
                     executor_generation=conn.executor_generation)
        window = dict(window_id=41, process_id=205, class_name="Fixture")
        data = {"snapshot": {"windowId": 41, "processId": 205, "className": "Fixture"},
                "elements": [{"name": "进度", "controlType": "ProgressBar", "enabled": True}],
                "stamp": "a" * 32, "changed": True, "capturedAt": 1700000000000,
                "cua": {"subscribed": True, "reliable": False, "interval": 1}}
        read = AsyncMock(side_effect=[TimeoutError("模拟暂态故障"), data, RuntimeError("CONTROL_CHANGED"), {"closed": True}])
        service.owner.device_router = SimpleNamespace(read_transient=read)
        try:
            await service.delegate(episode, "start", assignment=GUIDE, window=window, route=route,
                                   capture_images=True, capture_audio=True, capture_structure=True)
            await service.task
            cycle = service.cycle
            channel = cycle.structure
            await channel.pending
            assert channel.error and not cycle.state.get("error")
            for _ in range(2):
                channel.next_read = 0
                channel.schedule(cycle)
                await channel.pending
            assert channel.sequence == 1 and channel.stopped and read.await_count == 4
            assert not cycle.state.get("error") and cycle.state["state"] == "running"
            await image(cycle, 1)
            service._transcript_ready({"cycle_id": cycle.cycle_id, "sequence": 1, "from": 1., "to": 2., "text": "完成"})
            gate.set()
            service.worker.major()
            await service.worker.task
            assert service.cycle is cycle and cycle.consumed_through == 1 and service.transcript_through == 1
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_related_tasks_share_one_inference_but_settle_separately(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport",
                            lambda *a, **kw: Transport())
        slots = [service.task_service(str(i), create=True) for i in range(1, 5)]
        try:
            await asyncio.gather(*(slot.delegate(episode, "start", target="desktop", assignment=GUIDE)
                                   for slot in slots[:2]))
            identity = service.worker.session_id
            await slots[2].delegate(episode, "start", target="desktop", capture_images=False, worker_id=identity,
                                    assignment={**GUIDE, "focus": "播报内容"})
            await slots[3].delegate(episode, "start", target="desktop", assignment={**GUIDE, "focus": "下载任务"})
            await asyncio.gather(*(slot.task for slot in slots))
            assert [slot.worker.session_id for slot in slots[:3]] == [identity] * 3
            assert slots[3].worker.session_id != identity
            assert sum(op == "observation.open" for op, _ in calls) == 2
            assert slots[2].status()["observer"]["worker_id"] == identity
            await asyncio.gather(*(image(slot.cycle, 1) for slot in slots[:2]))
            def transcript(seq):
                slots[2]._transcript_ready({"cycle_id": slots[2].cycle.cycle_id, "sequence": seq,
                                            "from": 1., "to": 2., "text": "播报" + str(seq)})
            transcript(1)
            for slot in slots[:3]:
                slot.worker.major()
            await asyncio.wait_for(requested.wait(), 1)
            steps = [body for op, body in calls if op == "observation.step"]
            assert len(steps) == 1 and steps[0]["worker_id"] == identity
            group = steps[0]["tasks"]
            assert set(group) == {"1", "2", "3"}
            assert len({row["request_id"] for row in group.values()}) == 3
            assert "reference" not in group["3"] and group["3"]["transcripts"][0]["text"] == "播报1"
            for slot in slots[:3]:
                frozen = group[slot.task_id]["request_id"]
                assert service.material_service({"worker_request_id": frozen}) is slot
                assert slot.worker.capture_scope(frozen) == slot.cycle.cycle_id
            transcript(2)
            decision.clear()
            decision.update({key: {"status":"running", "finding": "进度" + key}
                             for key in group})
            await slots[1].delegate(episode, "stop")
            assert [row["keep_worker"] for op, row in calls if op == "observation.close"] == [True]
            gate.set()
            await asyncio.gather(service.worker.task, slots[2].worker.task)
            assert service.worker.progress["summary"] == "进度1" and service.cycle.consumed_through == 1
            assert slots[1].worker.session_id is None and slots[1].worker.progress.get("summary") is None
            assert slots[2].worker.progress["summary"] == "进度3" and slots[2].transcript_through == 1
            assert list(slots[2].pending_transcripts) == [2]
            assert slots[2].worker.application_receipt["task_id"] == "3"
            await image(service.cycle, 2)
            decision["1"] = None
            for slot in (service, slots[2]):
                slot.worker.major()
            await asyncio.gather(service.worker.task, slots[2].worker.task)
            assert service.worker.outcome == "blocked" and service.cycle is None
            assert slots[2].cycle and slots[2].transcript_through == 2
            assert sum(op == "observation.step" for op, _ in calls) == 2
            await slots[2].delegate(episode, "start", target="desktop", monitor_id="monitor-2",
                                    assignment=GUIDE, worker_id=identity)
            assert slots[2].worker.session_id == identity and slots[2].worker.progress.get("summary") is None
            await service.delegate(episode, "stop")
            await slots[2].delegate(episode, "stop")
            assert [row["keep_worker"] for op, row in calls if op == "observation.close"] == [True, True, False]
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_unavailable_group_images_leave_text_tasks_runnable(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
        monkeypatch.setattr("asonai.screen_observation.service.NativeObservationTransport",
                            lambda *a, **kw: Transport())
        other = service.task_service("2", create=True)
        client = service.owner.shadow_session.client
        original = client.call
        async def send(op, body):
            if op == "observation.step" and body["model_policy"]["requires_images"]:
                calls.append((op, body))
                return {"result": "not_started", "code": "OBSERVATION_MODEL_UNAVAILABLE"}
            return await original(op, body)
        client.call = send
        try:
            await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
            await other.delegate(episode, "start", target="desktop", assignment=GUIDE, capture_images=False)
            await asyncio.gather(service.task, other.task)
            await image(service.cycle, 1)
            other._transcript_ready({"cycle_id": other.cycle.cycle_id, "sequence": 1, "from": 1., "to": 2., "text": "安装中"})
            gate.set()
            service.worker.major()
            other.worker.major()
            await asyncio.gather(service.worker.task, other.worker.task)
            batch, text = [body for op, body in calls if op == "observation.step"]
            assert batch["tasks"]["2"]["request_id"] == text["request_id"]
            assert text["step_number"] == 1 and not text["model_policy"]["requires_images"]
            assert other.transcript_through == 1 and other.worker.progress["summary"] == decision["finding"]
            assert service.worker.model_block and service.cycle.consumed_through == 0
            assert not other.worker.model_block and other.worker.session_id == service.worker.session_id
        finally:
            await service.close()
    asyncio.run(run())


def test_observation_capacity_counts_live_members_including_default_and_sparse_slots(tmp_path, monkeypatch):
    async def run():
        service, episode, *_ = setup(tmp_path, monkeypatch)
        other = service.task_service("8", create=True)
        await other.delegate(episode, "start", target="desktop", device_id="server", assignment=GUIDE)
        await other.task
        try:
            monkeypatch.setattr(service.owner.config.screen_observation, "max_targets", 1, raising=False)
            assert service.task_service("8", create=True) is other
            for slot in (service, service.task_service("1")):
                try:
                    await slot.delegate(episode, "start", target="desktop", device_id="server", assignment=GUIDE)
                except RuntimeError as exc:
                    assert exc.code == "CAPACITY"
                else:
                    raise AssertionError("降低并行上限后默认槽仍然开启")
            assert other.status()["requested"]
        finally:
            await other.delegate(episode, "stop")
    asyncio.run(run())


def test_published_action_survives_a_guide_before_formal_submission(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running")
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker = service.worker
            await image(service.cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 2)
            running, request = worker.task, worker.frozen[0]
            await worker.act(request, "notify", "wake_root", {"content": "安装已停止"})
            await service.delegate(episode, "update", assignment={**GUIDE, "focus": "核实错误码"})
            gate.set()
            await running
            worker.major()
            await worker.task
            next_batch = [row for op, row in calls if op == "observation.step"][-1]
            assert next_batch["settled"][request]["发现"] == ["安装已停止"]
            assert next_batch["settled"][request + ":action:notify"]["动作"][0]["动作"] == "wake_root"
            assert not worker.settled
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())
