"""独立区域选取、拼图来源和字幕追赶，使用隔离的观察任务。"""
import asyncio

import pytest

from tests.test_observation_delegation import GUIDE, image, setup
from tests.test_observation_coordinator import material
from asonai.screen_observation.attention import full_time
from asonai.screen_observation.queries import adjusted_regions, validate_watch_asset, validate_watch_regions


SUBTITLE = dict(name="字幕", algorithm="adaptive", x=459, y=1061, width=1138, height=152,
                reference_width=2560, reference_height=1380)


def test_independent_regions_use_source_coordinates_and_preserve_delegation():
    regions = [dict(name="整体", algorithm="scene"), SUBTITLE]
    assert validate_watch_regions(regions) == regions
    lower = dict(SUBTITLE, relative_to="字幕", x=0, y=38, width=569, height=38,
                 reference_width=569, reference_height=76)
    assert adjusted_regions([lower], [SUBTITLE], [SUBTITLE]) == [dict(SUBTITLE, y=1137, height=76)]
    assert adjusted_regions([dict(SUBTITLE, algorithm="scene")], [SUBTITLE], [SUBTITLE])[0]["x"] == 459
    for bad in [[], [regions[0]], [dict(SUBTITLE, x=458)], [dict(SUBTITLE, algorithm="local")]]:
        with pytest.raises(ValueError):
            adjusted_regions(bad, [SUBTITLE], [SUBTITLE])


def test_adaptive_collage_keeps_frame_identity():
    area = dict(SUBTITLE, method="ink", region_revision=2)
    frames = [dict(watch_region=dict(area, method="local" if not n else "ink"),
                   cell=dict(x=0, y=152*n, width=1138, height=152)) for n in range(8)]
    row = dict(watch_region=area, frames=frames, width=1138, height=1216)
    validate_watch_asset(row)
    frames[3]["watch_region"]["region_revision"] = 1
    with pytest.raises(ValueError, match="配置版本"):
        validate_watch_asset(row)
    frames[3]["watch_region"]["region_revision"] = 2
    frames[6]["cell"]["y"] = 0
    with pytest.raises(ValueError, match="重叠"):
        validate_watch_asset(row)


def test_source_only_delivery_catches_up_across_host_limit(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running", finding=None)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE, watch_regions=[SUBTITLE])
        try:
            await service.task
            cycle = service.cycle
            cycle.receive_state(dict(watch_regions_requested=[SUBTITLE], watch_regions=[SUBTITLE],
                                     watch_region_details=[dict(SUBTITLE, actual_width=1138, actual_height=152)]))
            assert service.status()["watch_region_details"][0]["actual_width"] == 1138
            row, pixels = material(1)
            for n in range(1, 602):
                frame = dict(row["frames"][0], sequence=n, device_time_us=1_000_000 + n * 1000)
                await cycle.receive_image(n, dict(row, frames=[frame], cycle_id=cycle.cycle_id, asset_id=str(n),
                                                  watch_region=dict(SUBTITLE, method="ink")), pixels)
            assert not cycle._encoded and not cycle._encoded_bytes
            gate.set()
            for through in (600, 601):
                service.worker.major()
                await service.worker.task
                assert cycle.consumed_through == through
            ids = [a["asset_id"] for op, body in calls if op == "observation.step" for a in body["reference"]["assets"]]
            assert ids == [str(n) for n in range(1, 602)]
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_translation_settles_once_and_late_audio_does_not_replay_images(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, decision = setup(tmp_path, monkeypatch)
        worker = service.worker
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE, watch_regions=[SUBTITLE])
        try:
            await service.task
            cycle = service.cycle
            for n in range(1, 5):
                await image(cycle, n)
            rows = [batch["assets"][0] for batch in cycle.pending_batches()]
            lines = [dict(at=full_time(row["from"]), source_id=row["asset_id"], text=text)
                     for row, text in zip(rows, ["甲" * 1100, "乙", "丙" * 1100, "丁"])]
            decision.clear()
            worker.major()
            await asyncio.wait_for(requested.wait(), 2)
            first = next(value for op, value in calls if op == "observation.step")
            assets = first["reference"]["assets"]
            ids = [row["short_id"] for row in assets]
            assert len(set(ids)) == 4 and all(k.startswith("图") for k in ids)
            earlier = dict(source_id=ids[0], cell=1, text=lines[0]["text"])
            decision.update(status="running", translations=[
                lines[3], earlier, lines[2], earlier,
                dict(source_id=ids[1], cell=2, text="格号越界"),
                dict(source_id=ids[1], at=lines[0]["at"], text="时间错位"),
                dict(source_id="图0", text="未知")])
            gate.set()
            await worker.task
            display = service.owner.floating_display
            assert display.submit.await_count == 1
            assert display.submit.await_args.args[3].content == "丁"
            receipt = worker.application_receipt
            assert receipt["translation_count"] == 3 and receipt["translation_unmatched"] == 3
            assert [err["index"] for err in receipt["translation_errors"]] == [5, 6, 7]
            worker.major()
            assert len([op for op, _ in calls if op == "observation.step"]) == 1
            gate.clear()
            requested.clear()
            service._transcript_ready(dict(cycle_id=cycle.cycle_id, sequence=1, text="迟到",
                                           **{"from": rows[1]["from"], "to": rows[1]["to"]}))
            worker.major()
            await asyncio.wait_for(requested.wait(), 2)
            second = [value for op, value in calls if op == "observation.step"][-1]
            assert "reference" not in second
            assert [line[1] for line in second["settled"][first["request_id"]]["译文"]] == [
                lines[k]["text"] for k in (0,2,3)]
            audio = second["transcripts"][0]["short_id"]
            assert audio.startswith("音")
            decision.update(translations=[dict(source_id=audio, text="乙"), earlier])
            gate.set()
            await worker.task
            assert worker.application_receipt["translation_count"] == 1
            assert worker.application_receipt["translation_unmatched"] == 1
            assert display.submit.await_count == 1
            diary = episode.ledger.observation_diary()
            assert [row["finding"]["text"] for row in diary["items"]] == [line["text"] for line in lines]
            assert [row["text"] for row in episode.ledger.diary_query()["items"]] == [line["text"] for line in lines]
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_short_image_display_restores_the_original_archive_address(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, _ = setup(tmp_path, monkeypatch)
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            await image(service.cycle, 1)
            worker = service.worker
            worker.major()
            await asyncio.wait_for(started.wait(), 2)
            body = next(value for op, value in calls if op == "observation.step")
            ref = body["reference"]
            asset = ref["assets"][0]
            content = f'![原图](observation:{asset["short_id"]})'
            action = (body["request_id"], "show", "show_floating_display", {"content": content, "duration_seconds": 10})
            first = await worker.act(*action)
            assert await worker.act(*action) == first
            display = service.owner.floating_display
            assert display.submit.await_count == 1
            assert display.submit.await_args.args[3].content == f'![原图](observation:{ref["cycle_id"]}/{asset["asset_id"]})'
            gate.set()
            await worker.task
        finally:
            gate.set()
            await service.delegate(episode, "stop")
    asyncio.run(run())


def test_translation_cells_intervals_and_multiple_sources():
    from asonai.screen_observation.translations import TranslationTrack
    image_row = {"asset_id": "original", "short_id": "图7", "from": 1., "to": 3.,
                 "frames": [{"captured_at": at} for at in [1., 2., 3.]]}
    audio = {"asset_id": "audio:cycle:2", "short_id": "音8", "from": 2., "to": 4.}
    rows = [image_row, audio]
    def resolve(**line):
        return TranslationTrack.resolve(line, rows, {row[key]: row for row in rows for key in ("short_id", "asset_id")})
    assert resolve(source_id="图7", cell=2) == (image_row, 2.)
    assert resolve(source_id="图7", at=full_time(2.125)) == (image_row, 2.125)
    assert resolve(source_id="音8") == (audio, 2.)
    assert resolve(source_id="original", at=full_time(2.)) == (image_row, 2.)
    for invalid in [dict(source_id="图7"), dict(source_id="图7", cell=0),
                    dict(source_id="图7", cell=2, at=full_time(3.)), dict(at=full_time(2.)),
                    dict(source_id="图8", at=full_time(2.)), dict(source_id="音8", cell=1)]:
        with pytest.raises(ValueError):
            resolve(**invalid)
