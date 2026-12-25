"""受托观察的便捷回看及冻结时间基准。"""
import asyncio

import pytest

from tests.test_observation_archive import add
from tests.test_observation_delegation import GUIDE, image, setup
from voice_terminal.screen_observation.archive import ObservationArchive
from voice_terminal.screen_observation.queries import observer_time_parameters


@pytest.mark.parametrize("parameters", [
    {"latest": True, "seconds": 5}, {"seconds": 0}, {"seconds": True},
    {"material_id": "1", "at": "2026-12-18T00:00:00Z"},
    {"latest": True, "offset": 1}, {"latest": "true"},
])
def test_observer_rejects_mixed_or_invalid_relative_parameters(parameters):
    with pytest.raises(ValueError):
        observer_time_parameters(parameters)


def test_query_returns_real_frame_time_and_empty_coverage(tmp_path):
    archive = ObservationArchive(tmp_path, "cycle")
    try:
        add(archive, "a", [10, 20], capture="current")
        add(archive, "b", [30], capture="other")
        match = archive.query(at=16, capture_cycle_id="current")["assets"][0]
        assert match["matched_at"] == 20
        assert match["match_distance_seconds"] == 4
        page = archive.query(material_id="b", capture_cycle_id="current")
        assert not page["assets"] and page["query_status"]["state"] == "empty"
        assert page["query_status"]["coverage"]["to"] == 20
        assert "编号" in page["query_status"]["说明"]
        outside = archive.query(start=1, end=3, capture_cycle_id="current")
        assert "范围之外" in outside["query_status"]["说明"]
        latest = archive.query(latest=True, snapshot_at=25)["assets"]
        assert [row["asset_id"] for row in latest] == ["a"]
    finally:
        archive.close()


def test_channel_queries_by_sequence_and_latest(tmp_path):
    archive = ObservationArchive(tmp_path, "cycle")
    try:
        for n in (1, 2):
            archive.add_transcript({"cycle_id": "capture", "sequence": n,
                                    "from": float(n), "to": float(n), "text": str(n)})
            archive.add_structure({"cycle_id": "capture", "sequence": n,
                                   "from": float(n), "to": float(n), "controls": []})
        for material in ("audio", "structure"):
            latest = archive.material_page(material, capture="capture", latest=True, snapshot_at=1.5)
            assert [row["sequence"] for row in latest["items"]] == [1]
            exact = archive.material_page(material, capture="capture", material_id="2")
            assert [row["sequence"] for row in exact["items"]] == [2]
            empty = archive.material_page(material, capture="other", material_id="2")
            assert empty["query_status"]["state"] == "empty"
    finally:
        archive.close()


def test_relative_query_uses_latest_read_update_without_consuming(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, requested, calls, _ = setup(tmp_path, monkeypatch)
        worker = service.worker
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            cycle = service.cycle
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(requested.wait(), 1)
            body = next(body for op, body in calls if op == "observation.step")
            request_id = body["request_id"]
            assert body["observation_state"]["画面"]["本批数量"] == 1
            first = worker.wakeup.versions[request_id]
            first.observation_state["本步时间"] = first.view["assets"][0]["to"] + 0.1
            # 发生时间早于首步，归档却晚于首步。查询不能把它提前当作当时已知的证据。
            old_time = first.observation_state["本步时间"] - 0.5
            cycle.archive.add_structure({"cycle_id":cycle.cycle_id,"sequence":42,
                                         "from":old_time,"to":old_time,"controls":[]})
            await image(cycle, 2)
            second = worker.wakeup.freeze("increment")
            assert second is not None
            second.observation_state["本步时间"] = second.view["assets"][0]["to"] + 0.1
            assert second.packet()["observation_state"]["画面"]["本批数量"] == 1
            scope = {"voice_session_id": episode.episode_id, "worker_request_id": request_id}
            before = await service.query_material(**scope, material="structure", latest=True)
            after = await service.query_material(**scope, material="structure", latest=True, transmitted_updates=["increment"])
            assert not before["items"] and after["items"][0]["sequence"] == 42
            first_latest = service.query_observation(**scope, latest=True)
            assert [row["asset_id"] for row in first_latest["assets"]] == ["1"]
            recent = service.query_observation(**scope, seconds=1, transmitted_updates=["increment"])
            assert [row["asset_id"] for row in recent["assets"]] == ["2"]
            exact = service.query_observation(**scope, material_id="1")
            assert [row["asset_id"] for row in exact["assets"]] == ["1"]
            assert cycle.consumed_through == 0 and service.transcript_through == 0
        finally:
            gate.set()
            await service.close()
    asyncio.run(run())
