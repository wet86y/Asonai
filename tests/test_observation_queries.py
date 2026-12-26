"""时间召回与原文读取：只读取已有材料，保留可还原的正文偏移。"""
import pytest

from asonai.screen_observation.queries import interaction_query, observation_query, validate_region
from asonai.session.context_generation import ContextGeneration, HistoryItem
from asonai.session.contracts import DeliveryReport
from asonai.session.ledger import SessionLedger


@pytest.mark.parametrize("options", [
    {}, {"detection": "scene"}, {"detection": "local"}, {"focus_color": "#12aBcD"},
    {"detection": "local", "focus_color": "#123ABC", "color_tolerance": 0},
    {"focus_color": "#000000", "color_tolerance": 127},
])
def test_observation_region_preserves_legacy_geometry_and_explicit_detection_fields(options):
    region = dict(x=0, y=1, width=9, height=9, reference_width=10, reference_height=10, **options)
    validated = validate_region(region)
    expected = dict(region)
    if "focus_color" in expected:
        expected.pop("focus_color")
        expected.pop("color_tolerance", None)
        expected["detection"] = "local"
    assert validated == expected and validated is not region


@pytest.mark.parametrize("options", [
    {"detection": "LOCAL"}, {"detection": None}, {"detection": []}, {"detection": True},
    {"focus_color": None}, {"focus_color": [255, 0, 0]}, {"focus_color": "FF0000"},
    {"focus_color": "#fff"}, {"focus_color": "#GG0000"}, {"focus_color": "#ff000000"},
    {"focus_color": "#123456\n"}, {"focus_color": " #123456"},
    {"detection": "scene", "focus_color": "#123456"},
    {"color_tolerance": 32}, {"detection": "local", "color_tolerance": 32},
    {"focus_color": "#123456", "color_tolerance": True},
    {"focus_color": "#123456", "color_tolerance": -1},
    {"focus_color": "#123456", "color_tolerance": 128},
    {"focus_color": "#123456", "color_tolerance": 2.5},
    {"focus_color": "#123456", "color_tolerance": None},
    {"width": 0}, {"width": 11}, {"reference_width": 65536}, {"x": True},
    {"unexpected": "unknown"},
])
def test_observation_region_rejects_invalid_geometry_or_detection_fields(options):
    region = dict(x=0, y=1, width=9, height=9, reference_width=10, reference_height=10)
    with pytest.raises(ValueError):
        validate_region({**region, **options})


def test_observation_region_rejects_detection_only_without_geometry():
    with pytest.raises(ValueError):
        validate_region({"detection": "local"})


def test_original_time_range_pagination_and_exact_item_roundtrip():
    manager = ContextGeneration()
    manager.append(HistoryItem(1, "user", "甲" * 1100, "2026-11-22T10:00:00+08:00"))
    manager.append(HistoryItem(2, "assistant", "已经完成", "2026-11-22T10:01:00+08:00"))
    manager.append(HistoryItem(3, "user", "后续内容", "2026-11-22T11:00:00+08:00"))
    page = interaction_query(manager, start="2026-11-22T09:59:00+08:00",
                             end="2026-11-22T10:02:00+08:00", limit=1)
    first = page["items"][0]
    assert len(first["text"]) == 1024
    assert '.000' in first['at']
    assert manager.items[0].at == '2026-11-22T10:00:00+08:00'
    exact = interaction_query(manager, item_id=first["item_id"])
    assert exact["items"] == [first]
    rest = interaction_query(manager, start="2026-11-22T09:59:00+08:00",
                             end="2026-11-22T10:02:00+08:00", **page["next_cursor"])
    assert first["text"] + rest["items"][0]["text"] == "甲" * 1100
    assert rest["items"][1]["role"] == "assistant"
    assert all(row["sequence"] != 3 for row in rest["items"])


def test_original_query_rejects_naive_dates_invalid_offsets_and_missing_interval():
    manager = ContextGeneration()
    manager.append(HistoryItem(1, "user", "正文"))
    for arguments in ({"start": "2026-11-22"}, {"item_id": "1:0:999"},
                      {"start": "2026-11-22T00:00:00", "end": "2026-11-23T00:00:00"}):
        with pytest.raises(ValueError):
            interaction_query(manager, **arguments)


def test_observation_query_requires_full_timestamp_and_does_not_capture():
    class ArchiveOnly:
        def query(self, **parameters):
            return {"assets": [], "parameters": parameters}
    result = observation_query(ArchiveOnly(), at="2026-11-22T11:00:00+08:00")
    assert result["parameters"]["at"] == "2026-11-22T11:00:00+08:00"
    with pytest.raises(ValueError):
        observation_query(ArchiveOnly(), at="2026-11-22T11:00:00")


@pytest.mark.parametrize("arguments", [
    {"at": 1}, {"at": False}, {"limit": True}, {"offset": 1000001},
    {"start": []}, {"offset": 1},
])
def test_observation_query_enforces_tool_contract_before_reading_archive(arguments):
    class UnreadArchive:
        def query(self, **parameters):
            pytest.fail("无效工具参数不能进入周期图片库")
    with pytest.raises(ValueError):
        observation_query(UnreadArchive(), **{"at": "2026-11-22T11:00:00+08:00", **arguments})


@pytest.mark.parametrize("arguments", [
    {"limit": True}, {"limit": 0}, {"start_seq": 2147483648},
    {"start_offset": -1}, {"start": False}, {"item_id": []},
])
def test_exact_original_lookup_keeps_same_validation_as_paginated_lookup(arguments):
    manager = ContextGeneration()
    manager.append(HistoryItem(1, "user", "正文"))
    with pytest.raises(ValueError):
        interaction_query(manager, **{"item_id": "1:0:2", **arguments})


def test_speech_original_lookup_reads_unknown_and_completely_unheard_without_model_history(tmp_path):
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, cache_bytes=0, resume=True)
    unknown = DeliveryReport(status="unknown", termination="replaced", uncertain_text="不确定")
    unheard = DeliveryReport(status="none", termination="replaced", unheard_text="全部未听")
    try:
        for report in (unknown, unheard):
            ledger.commit_delivery("speech-1", "全部未听", report)
        ledger.commit_delivery("speech-2", "别的播报", unheard)
        assert not ledger.has_speech("speech-1")
        result = interaction_query(None, speech_id="speech-1", speech_records=ledger.speech_delivery_records)
        assert result["speech_id"] == "speech-1"
        records = result["speech_delivery"]
        assert [row["text"] for row in records] == ["全部未听", "全部未听"]
        assert [row["delivery"]["status"] for row in records] == ["unknown", "none"]
        assert records[0]["delivery"]["uncertain_text"] == "不确定"
        assert records[1]["delivery"]["unheard_text"] == "全部未听"
        assert not any("unheard" in frame.content for frame in ledger.shadow_context_snapshot().frames)
    finally:
        assert ledger.close_storage()
    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        assert interaction_query(None, speech_id="speech-1", speech_records=restored.speech_delivery_records) == result
        for arguments in ({"speech_id": []}, {"speech_id": "missing"},
                          {"speech_id": "speech-1", "item_id": "1:0:1"},
                          {"speech_id": "speech-1", "start_offset": 1}):
            with pytest.raises(ValueError):
                interaction_query(None, speech_records=restored.speech_delivery_records, **arguments)
    finally:
        assert restored.close_storage()
