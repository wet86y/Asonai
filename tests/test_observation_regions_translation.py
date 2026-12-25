"""独立区域选取、拼图来源和字幕追赶，使用隔离的观察任务。"""
import asyncio

import pytest

from tests.test_observation_delegation import GUIDE, image, setup
from tests.test_observation_coordinator import material
from voice_terminal.screen_observation.attention import full_time
from voice_terminal.screen_observation.queries import adjusted_regions, validate_watch_asset, validate_watch_regions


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


def test_translation_backlog_and_late_replay(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, _, _, decision = setup(tmp_path, monkeypatch)
        worker = service.worker
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE, watch_regions=[SUBTITLE])
        try:
            await service.task
            gate.set()
            cycle = service.cycle
            for n in range(1, 5):
                await image(cycle, n)
            rows = [batch["assets"][0] for batch in cycle.pending_batches()]
            lines = [dict(at=full_time(row["from"]), source_id=row["asset_id"], text=text)
                     for row, text in zip(rows, ["甲" * 1100, "乙", "丙" * 1100, "丁"])]
            decision.clear()
            decision.update(status="running", translations=[lines[3], lines[0], lines[2], lines[0]],
                            pending_translation_ids=["2"])
            worker.major()
            await worker.task
            display = service.owner.floating_display
            assert display.submit.await_count == 1
            assert display.submit.await_args.args[3].content == "丁"
            assert worker.translations.pending.keys() == {"2"}
            decision.update(translations=[lines[1]], pending_translation_ids=[])
            worker.major()
            await worker.task
            assert not worker.translations.pending
            assert display.submit.await_count == 1
            diary = episode.ledger.observation_diary()
            assert [row["finding"]["text"] for row in diary["items"]] == [line["text"] for line in lines]
            assert [row["text"] for row in episode.ledger.diary_query()["items"]] == [line["text"] for line in lines]
        finally:
            await service.delegate(episode, "stop")
    asyncio.run(run())
