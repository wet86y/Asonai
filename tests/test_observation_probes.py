"""主动查证、区域召回和正式交付之间的隔离。"""
import asyncio

import pytest

from tests.test_observation_coordinator import Transport, material
from tests.test_observation_delegation import GUIDE, image, setup
from voice_terminal.screen_observation.archive import ObservationExpired
from voice_terminal.screen_observation.coordinator import ObservationCycle
from voice_terminal.screen_observation.queries import validate_watch_asset
from voice_terminal.screen_observation.worker import ObservationWorker
from voice_terminal.session.ledger import SessionLedger


def region(method="ink"):
    return dict(name="字幕", x=0, y=0, width=80, height=16,
                reference_width=1260, reference_height=720, method=method)


def test_snapshot_and_region_history_do_not_consume_or_replace_primary(tmp_path, monkeypatch):
    async def run():
        service, episode, transport, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running", finding="字幕已核实")
        await service.delegate(episode, "start", target="desktop", assignment={**GUIDE, "record_display": True})
        try:
            await service.task
            cycle, worker = service.cycle, service.worker
            await image(cycle, 1)
            local, data = material(2)
            local["cycle_id"] = cycle.cycle_id
            local["watch_region"] = region()
            local["frames"][0]["device_time_us"] = 2_000_000
            await cycle.receive_image(2, local, data)
            client = service.owner.shadow_session.client
            call = client.call
            async def accept(*args):
                response = await call(*args)
                return {**response, "seen_probes": [key, key]}
            client.call = accept
            worker.major()
            await asyncio.wait_for(started.wait(), 2)
            request = worker.frozen[0]
            original = transport.request
            async def respond(operation, **args):
                if operation != "snapshot":
                    return await original(operation, **args)
                row, pixels = material(3)
                row.update(cycle_id=cycle.cycle_id, snapshot_id=args["snapshot_id"])
                row["frames"][0]["device_time_us"] = 3_000_000
                await cycle.receive_image(3, row, pixels)
                return {"snapshot_id": args["snapshot_id"]}
            transport.request = respond
            sid = episode.episode_id
            with pytest.raises(ValueError):
                await worker.snapshot(request, sid, "不存在")
            with pytest.raises(RuntimeError):
                await worker.snapshot(request, "另一个会话", True)
            result = await worker.snapshot(request, sid, True, offset=0, limit=1)
            key = result["snapshot_id"]
            assert result["assets"][0]["asset_id"] == "3"
            assert cycle.received_through == 3 and cycle.ready_through == 2 and cycle.consumed_through == 0
            assert cycle.archive.query(latest=True)["assets"][0]["asset_id"] == "1"
            assert cycle.archive.query(latest=True, region_name="字幕")["assets"][0]["asset_id"] == "2"
            assert cycle.archive.query(material_id="3")["assets"][0]["snapshot_id"] == key
            assert worker._read_probes([key, key]) == result["assets"]
            with pytest.raises(ValueError):
                worker._read_probes(["过期"])
            await worker.act(request, "notify", "wake_root", {"content": "确认字幕"}, seen_probes=[key, key])
            await asyncio.sleep(0)
            notified = next(body["application_receipt"] for _, body in calls
                            if (body.get("application_receipt") or {}).get("action_id") == "notify")
            assert [r["asset_id"] for r in notified["ranges"]].count("3") == 1
            gate.set()
            await worker.task
            assert [r["asset_id"] for r in worker.application_receipt["ranges"]].count("3") == 1
            assert cycle.consumed_through == 2
            assert not worker.probes
            await image(cycle, 4)
            assert cycle.ready_through == 4
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())


def test_pause_discards_delayed_snapshot_without_publishing_it(tmp_path):
    async def run():
        transport = Transport()
        cycle = ObservationCycle(tmp_path, transport, SessionLedger().secondary_mailbox,
                                 device_id="local", cycle_id="cycle")
        await cycle.start()
        try:
            await transport.push()
            acknowledged = asyncio.get_running_loop().create_future()

            async def respond(operation, **args):
                if operation == "snapshot":
                    acknowledged.set_result(args["snapshot_id"])
                    return args
                return {"state": "paused", "sequence": 1}

            transport.request = respond
            request = asyncio.create_task(cycle.snapshot())
            identity = await asyncio.wait_for(acknowledged, 1)
            await cycle.pause()
            with pytest.raises(ObservationExpired):
                await asyncio.wait_for(request, 1)
            row, data = material(2)
            await cycle.receive_image(2, {**row, "snapshot_id": identity}, data)
            assert cycle.received_through == 2 and cycle.ready_through == 1
            assert not cycle.archive.query(material_id="2")["assets"]
            assert not cycle._snapshots
        finally:
            await cycle.close()
    asyncio.run(run())


def test_watch_evidence_and_assignment_are_strict():
    row, _ = material(1)
    row["watch_region"] = region()
    validate_watch_asset(row)
    row.update(watch_region=region("snapshot"))
    with pytest.raises(ValueError):
        validate_watch_asset(row)
    row["snapshot_id"] = "0" * 32
    validate_watch_asset(row)
    row["frames"] *= 2
    with pytest.raises(ValueError):
        validate_watch_asset(row)
    for invalid in ["true", 1, None]:
        with pytest.raises(ValueError):
            ObservationWorker.validate({**GUIDE, "record_display": invalid})


def test_legacy_region_reference_survives_repeated_delivery(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        main = dict(x=459, y=1061, width=1138, height=152, reference_width=2560, reference_height=1380)
        boxes = [dict(name="字幕", x=0, y=76, width=1138, height=76, reference_width=1138, reference_height=152)]
        decision.clear()
        decision.update(status="running", finding=None)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE, region=main, watch_regions=boxes)
        try:
            await service.task
            service.cycle.receive_state(dict(watch_regions_requested=boxes, watch_regions=boxes))
            await image(service.cycle, 1)
            service.worker.major()
            await asyncio.wait_for(started.wait(), 2)
            body = next(body for op, body in calls if op == "observation.step")
            for source in (body["assignment"], body["observation_state"], service.watch_regions_status()):
                assert source["region"] == main and source["watch_regions"] == boxes
        finally:
            gate.set()
            await service.close()

    asyncio.run(run())


def test_watch_regions_follow_device_confirmation_and_keep_last_effective_set(tmp_path, monkeypatch):
    async def run():
        service, episode, transport, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        first = region()
        first.pop("method")
        second = {**first, "name": "状态", "y": 100}
        decision.clear()
        decision.update(status="running", finding=None)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE, watch_regions=[first])
        try:
            await service.task
            cycle = service.cycle
            assert service.watch_regions_status()["watch_regions"] == []
            cycle.receive_state(dict(watch_regions_requested=[first], watch_regions=[first],
                                     source_width=1920, source_height=1080, last_sample_device_time_us=1500000,
                                     watch_region_status={"字幕": {"changes": 4, "last_retained_device_time_us": 1200000}}))
            assert service.watch_regions_status() == {"watch_regions": [first]}
            await image(cycle, 1)
            service.worker.major()
            await asyncio.wait_for(started.wait(), 2)
            body = next(body for op, body in calls if op == "observation.step")
            sample = body["observation_state"]["画面"]["采样与留帧"]
            assert sample["原始宽高"] == [1920, 1080]
            assert sample["局部"]["字幕"] == {"累计留帧": 4, "距采样毫秒": 300}
            original = transport.request

            async def change(operation, **args):
                if operation != "watch_regions":
                    return await original(operation, **args)
                if args["watch_regions"] == [second]:
                    raise RuntimeError("设备未确认")
                return args

            transport.request = change
            for index, (requested, expected) in enumerate([
                    ([first, second], [first, second]), ([second], [first, second]), ([], [])]):
                reply = await service.worker.act(body["request_id"], str(index), "observation_capture",
                                                 {"watch_regions": requested})
                assert reply["watch_regions"] == expected
                assert reply["state"] == ("applied" if requested == expected else "unconfirmed")
            assert service.cycle is cycle
            # 同一音频段随图交付和独立交付必须保留同一修订，局部框调整不应让字幕重复。
            assert service.capture_revision > cycle.capture_revision
            row = {"cycle_id": cycle.cycle_id, "from": 1., "to": 2., "text": "正在处理"}
            service._transcript_ready({**row, "sequence": 1, "revision": cycle.capture_revision})
            service._transcript_ready({**row, "sequence": 2})
            assert [s["revision"] for s in service.pending_transcripts.values()] == [cycle.capture_revision] * 2
            gate.set()
            await service.worker.task
        finally:
            gate.set()
            await service.close()

    asyncio.run(run())
