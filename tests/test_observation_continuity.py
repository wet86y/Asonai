"""观察任务跨推理步骤、跨修订以及独立工具的消费边界。"""
import asyncio

import pytest

from tests.test_observation_delegation import GUIDE, image, setup


@pytest.mark.parametrize("claimed", [True, False])
def test_late_material_is_consumed_only_after_model_claim(tmp_path, monkeypatch, claimed):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(finding="进度变更", status="running", interval_ticks=1)
        original = service.owner.shadow_session.client.call
        received = []

        async def invoke(op, body):
            if op == "observation.update":
                received.append(body)
            result = await original(op, body)
            if op == "observation.step" and claimed and received:
                result["consumed_updates"] = {"1": [received[0]["request_id"]]}
            return result

        service.owner.shadow_session.client.call = invoke
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker, cycle = service.worker, service.cycle
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            initial = next(r for op, r in calls if op == "observation.step")
            assert initial["observation_protocol"] == 2
            await image(cycle, 2)
            worker.major()
            await worker.wakeup.sender
            assert len(received) == 1
            update = received[0]
            assert initial["request_id"] == update["worker_request_id"] != update["request_id"]
            assert [a["asset_id"] for a in update["reference"]["assets"]] == ["2"]
            assert worker.frozen_subtitles(update["request_id"], ["2"])[0]["asset_id"] == "2"
            with pytest.raises(RuntimeError):
                worker.frozen_subtitles(initial["request_id"], ["2"])
            await image(cycle, 3)
            worker.major()
            await worker.wakeup.sender
            assert len(received) == 2
            assert not cycle.consumed_through
            gate.set()
            await worker.task
            assert cycle.consumed_through == (2 if claimed else 1)
            assert worker.frozen is None and not worker.wakeup.versions
            page = episode.ledger.observation_diary()
            assert page["total"] == 1
            assert len(page["items"][0]["finding"]["ranges"]) == (2 if claimed else 1)
            received.clear()
            worker.tick(episode)
            await worker.task
            assert cycle.consumed_through == 3
            assert episode.ledger.observation_diary()["total"] == 2
            assert sum(op == "observation.step" for op, _ in calls) == 2
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_actions_are_independent_and_blocked_worker_resumes_with_materials(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(finding="等待修订", status="blocked")
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker, cycle = service.worker, service.cycle
            original = worker.session_id
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            request_id = worker.frozen[0]
            params = {"content": "请检查窗口", "duration_seconds": 12}
            show = (request_id, "action1", "show_floating_display", params)
            first = await worker.act(*show)
            assert first == await worker.act(*show)
            assert service.owner.floating_display.submit.await_count == 1
            with pytest.raises(ValueError):
                await worker.act(request_id, "action1", "clear_floating_display", {})
            woken = await worker.act(request_id, "action2", "wake_voice", {"content": "观察提醒"})
            assert woken["state"] == "requested"
            episode._wake.assert_called_once()
            assert not worker.task.done()
            gate.set()
            await worker.task
            assert worker.outcome == "blocked" and service.cycle is cycle and worker.assignment
            assert service.owner.root_mailbox.trigger.called
            with pytest.raises(RuntimeError):
                await worker.act(*show)
            await image(cycle, 2)
            worker.major()
            assert worker.task.done() and cycle.consumed_through == 1
            decision.update(finding="目标可用", status="running")
            await service.delegate(episode, "update", assignment={**GUIDE, "focus": "继续观察目标"})
            worker.major()
            await worker.task
            assert worker.session_id == original and worker.outcome is None
            assert cycle.consumed_through == 2
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_subtitle_overflow_recovers_from_archive_without_stopping_other_channels(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            cycle = service.cycle
            service.worker.outcome = "blocked"
            for i in range(1, 132):
                item = {"sequence": i, "cycle_id": cycle.cycle_id, "text": str(i), "from": i*3., "to": i*3.+3}
                cycle.archive.add_transcript(item)
                service._transcript_ready(item)
            assert len(service.pending_transcripts) == 128 and not cycle.state.get("error")
            assert cycle.state["subtitle_backlog"]
            for i in range(1, 9):
                del service.pending_transcripts[i]
            service.transcript_through = 8
            service.tick(episode)
            await service._refilling
            assert list(service.pending_transcripts) == list(range(9, 132))
            assert "subtitle_backlog" not in cycle.state and service.worker.task is None
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_observer_can_query_by_copied_material_time_without_date_guessing():
    from voice_terminal.screen_observation.queries import observer_time_parameters
    from voice_terminal.screen_observation.archive import timestamp
    query = observer_time_parameters({"at": "", "start": "1797516183.3230925", "end": "1797516320"})
    assert abs(timestamp(query["start"]) - 1797516183.3230925) < 1e-6
    assert timestamp(query["end"]) == 1797516320
    for partial in ({"at": "", "start": "", "end": ""}, {"start": "1797516290"}):
        with pytest.raises(ValueError, match="完整时间点"):
            observer_time_parameters(partial)


def test_historical_batch_shape_without_user_data(tmp_path, monkeypatch):
    """复用诊断样本的批次形状，图片和字幕均由夹具独立生成。"""
    pictures = {1, 3, 6, 8, 11, 13, 16, 19, 22, 24, 25}
    counts = [0, 2, 3, 1, 1, 3, 1, 2, 1, 1, 0, 1, 4, 2, 2, 2, 1, 2, 4, 3, 1, 2, 2, 2, 0]

    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            gate.set()
            worker, cycle = service.worker, service.cycle
            picture = subtitle = 0
            decision.clear()
            for step, size in enumerate(counts, 1):
                if step in pictures:
                    picture += 1
                    await image(cycle, picture)
                for _ in range(size):
                    subtitle += 1
                    service._transcript_ready({"cycle_id": cycle.cycle_id, "sequence": subtitle,
                        "from": subtitle * 3., "to": subtitle * 3. + 3, "text": f"合成字幕 {subtitle}"})
                decision.update(finding=f"观察 {step}", status="running", interval_ticks=1)
                worker.major()
                await worker.task
                assert cycle.consumed_through == picture
                assert service.transcript_through == subtitle
                assert not service.pending_transcripts
            steps = [body for op, body in calls if op == "observation.step"]
            assert len(steps) == 25 and subtitle == 43 and picture == 11
            assert len({row["worker_id"] for row in steps}) == 1
            assert [len(row.get("transcripts", [])) for row in steps] == counts
            assert [row["step_number"] for row in steps if "reference" in row] == sorted(pictures)
            assert episode.ledger.observation_diary()["total"] == 25
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())
