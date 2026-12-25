"""持续结构的瞬时路由、设备隔离、材料分页及换代回收。"""
import asyncio
from types import SimpleNamespace

import pytest

from voice_terminal.devices.manager import Devices
from voice_terminal.devices.router import DeviceRouter, DeviceTargetChanged, DeviceUnavailable
from voice_terminal.devices.task_journal import DeviceTaskJournal
from voice_terminal.screen_observation.archive import ObservationArchive
from voice_terminal.screen_observation.structure import StructureChannel
from tests.test_device_router import _response


def test_transient_watch_skips_job_journal_and_rejects_changed_device(tmp_path):
    async def run():
        router = DeviceRouter(Devices(), DeviceTaskJournal(tmp_path / "watch.sqlite"))
        calls = []

        class Transport:
            async def execute(self, request):
                calls.append(request.operation)
                if len(calls) == 2:
                    await router.disconnect(request.device_id, request.connection_generation)
                return _response(request)

        bound = await router.connect("B", Transport())
        assert await router.read_transient(bound, "read1", "cua.watch", {}) == {"ok": True}
        assert router.journal.get("read1") is None
        with pytest.raises(DeviceUnavailable):
            await router.read_transient(bound, "write", "cua.control", {})
        with pytest.raises(DeviceTargetChanged):
            await router.read_transient(bound, "read2", "cua.watch", {})
        with pytest.raises(DeviceTargetChanged):
            await router.read_transient(bound, "read3", "cua.watch", {})
        assert calls == ["cua.watch", "cua.watch"]
        assert router.journal.get("read2") is None
    asyncio.run(run())


def test_structure_retry_pause_rebind_and_closed_window(tmp_path):
    async def run():
        archive = ObservationArchive(tmp_path, "archive", memory_bytes=0)
        cycle = SimpleNamespace(archive=archive, state={"state": "running"}, closed=False,
                                capture_stopped=False, cycle_id="segment")
        window = {"window_id": 50, "process_id": 100, "class_name": "test"}
        target = {"windowId": 50, "processId": 100, "className": "test"}
        connection = SimpleNamespace(device_id="server")
        calls = []
        data = {"snapshot": target, "stamp": "a" * 32, "capturedAt": 1700000000000,
                "cua": {"subscribed": True, "reliable": True, "interval": 1},
                "elements": [{"name": "复制", "value": "40", "controlType": "ProgressBar", "elementId": "private"}]}

        async def read(bound, request, operation, args, **_):
            assert bound is connection and operation == "cua.watch"
            calls.append(args)
            if args.get("close"):
                return {"closed": True}
            if len(calls) == 2:
                raise TimeoutError("模拟一次回执丢失")
            return {**data, "changed": data["stamp"] != args["stamp"]}

        channel = StructureChannel(read, connection, window, 4)

        async def sample():
            channel.next_read = 0
            channel.schedule(cycle)
            await channel.pending

        try:
            await sample()
            initial = channel.watch_id
            assert channel.capabilities["reliable"] and channel.ready["sequence"] == 1
            assert "elementId" not in channel.ready["controls"][0]
            data["elements"][0]["value"] = "80"
            data["stamp"] = "b" * 32
            await sample()
            assert channel.sequence == 1 and channel.error and not cycle.state.get("error")
            await sample()
            assert calls[1]["stamp"] == calls[2]["stamp"] == "a" * 32
            assert channel.sequence == 2 and not channel.error
            await sample()
            assert channel.sequence == 2
            await channel.pause()
            assert calls[-1] == {"watchId": initial, "close": True}
            data["cua"].update(subscribed=False, reliable=False, interval=5)
            await sample()
            assert channel.watch_id != initial and channel.interval == 5 and channel.sequence == 2
            assert channel.capabilities["mode"] == "calibration"
            target["processId"] += 1
            await sample()
            assert channel.stopped and cycle.state["error"] and channel.sequence == 2
            await channel.close()
            await channel.close()
            assert sum(bool(item.get("close")) for item in calls) == 2
            query = dict(start="1970-01-01T00:00:00Z", end="2100-01-01T00:00:00Z", limit=1)
            page = archive.material_page("structure", **query, capture="segment")
            assert page["next_offset"] == 1 and page["items"][0]["controls"][0]["value"] == "40"
            assert page["items"][0]["device_time_ms"] == 1700000000000
            other = archive.material_page("structure", **query, capture="other")
            assert not other["items"]
            page = archive.material_page("structure", **query, offset=1)
            assert page["items"][0]["revision"] == 4 and page["next_offset"] is None
            assert page["items"][0]["controls"][0]["value"] == "80"
        finally:
            await channel.close()
            archive.close()
    asyncio.run(run())


@pytest.mark.parametrize("field,value,expected", [
    ("value", "68", "68"), ("name", "总进度", "总进度"), ("focused", "false", False),
    ("selected", "true", True), ("enabled", "false", False), ("toggle", "On", "On"),
    ("expansion", "Collapsed", "Collapsed"),
])
def test_scoped_watch_exposes_only_requested_property(tmp_path, field, value, expected):
    async def run():
        archive = ObservationArchive(tmp_path, "history")
        cycle = SimpleNamespace(archive=archive, state={"state": "running"}, closed=False,
                                capture_stopped=False, cycle_id="segment")
        scope = {"elementId": "42.-3.1", "generation": "e" * 32, "property": field}
        window = {"window_id": 15, "process_id": 12, "class_name": "Fixture"}
        calls = []

        async def read(bound, request, operation, args, **kwargs):
            if args.get("close"):
                return {"closed": True}
            assert all(args.get(key) == val for key, val in scope.items())
            calls.append(args)
            if len(calls) == 2:
                raise DeviceUnavailable("CONTROL_CHANGED")
            return {"snapshot": {"windowId": 15, "processId": 12, "className": "Fixture"},
                    "stamp": "1" * 32, "changed": True, "capturedAt": 1700000000000,
                    "cua": {"subscribed": True, "reliable": False, "interval": 1}, "property": field,
                    "elements": [{"controlType": "Property", "value": value, "elementId": "private", "name": "无关"}]}

        channel = StructureChannel(read, SimpleNamespace(device_id="server"), window, 1, scope)
        try:
            channel.schedule(cycle)
            await channel.pending
            assert channel.ready["controls"] == [{field: expected}]
            assert channel.capabilities["scope"] == "property"
            channel.next_read = 0
            channel.schedule(cycle)
            await channel.pending
            assert cycle.state["error"] and not channel.capabilities["target_supported"]
            assert channel.stopped and len(calls) == 2
        finally:
            await channel.close()
            archive.close()
    asyncio.run(run())


def test_invalid_scope_never_falls_back_to_window():
    from voice_terminal.screen_observation.structure import validate_scope
    subtree = {"elementId": "4.1.2", "generation": "a" * 32}
    assert validate_scope(subtree) == subtree
    for patch in ({"elementId": ""}, {"generation": "old"}, {"elementId": "arbitrary"}, {"property": None},
                  {"property": "unknown"}, {"extra": "bad"}):
        with pytest.raises(ValueError):
            validate_scope({**subtree, **patch})

def test_structure_extended_conditions_and_unverified_signals(tmp_path, monkeypatch):
    async def run():
        archive = ObservationArchive(tmp_path, "history")
        cycle = SimpleNamespace(archive=archive, state={"state": "running"}, closed=False,
                                capture_stopped=False, cycle_id="segment")
        window = {"window_id": 15, "process_id": 12, "class_name": "Fixture"}
        rows = [{"controlType": "Window", "elementId": "1", "name": "下载"},
                {"controlType": "ProgressBar", "elementId": "2", "parentId": "1", "automationId": "p",
                 "name": "进度", "value": "10", "readable": "name,value"},
                {"controlType": "Text", "elementId": "3", "parentId": "1", "automationId": "e",
                 "name": "状态", "value": "正常", "readable": "name,value"}]
        stamp, signals, checked_at = "1" * 32, 0, None

        async def read(bound, request, operation, args, **kwargs):
            if args.get("close"):
                return {"closed": True}
            query = args.get("query")
            selected = rows if not query or not query.get("elementId") else [
                row for row in rows if row["elementId"] == query["elementId"]]
            changed = query is not None or args["stamp"] != stamp
            return {"snapshot": {"windowId": 15, "processId": 12, "className": "Fixture"},
                    "stamp": stamp, "changed": changed, "capturedAt": 1700000000000,
                    "cua": {"subscribed": True, "reliable": True, "interval": 1, "version": 2, "signals": signals,
                            "checkedAt": checked_at},
                    "elements": selected if changed else []}

        channel = StructureChannel(read, SimpleNamespace(device_id="server"), window, 1)

        async def sample():
            channel.next_read = 0
            channel.schedule(cycle)
            await channel.pending

        try:
            await sample()
            assert [row["kind"] for row in channel.pending_rows()] == ["availability"]
            channel.consume_rows(channel.pending_rows())
            query = await channel.query(cycle, search="进度")
            assert len(query["controls"]) == 1
            ref = query["controls"][0]["ref"]
            status_query = await channel.query(cycle, search="状态")
            status_ref = status_query["controls"][0]["ref"]
            progress = (await channel.watch(cycle, operation="add", ref=ref, property="value",
                                            condition={"type": "range", "min": 100}))["subscription_id"]
            status = (await channel.watch(cycle, operation="add", ref=status_ref, property="value",
                                          condition={"type": "change"}))["subscription_id"]
            assert not channel.pending_rows()
            await sample()
            rows[1]["value"] = "100"
            stamp = "2" * 32
            signals = 1
            await sample()
            rows[2]["value"] = "失败"
            stamp = "3" * 32
            signals = 2
            await sample()
            rows[2]["value"] = "正常"
            stamp = "4" * 32
            signals = 3
            await sample()
            signals = 4
            await sample()
            events = channel.pending_rows()
            assert [r["event"]["current"] for r in events if r.get("subscription_id") == progress] == ["100"]
            assert [r["event"]["current"] for r in events if r.get("subscription_id") == status and
                    r["event"]["kind"] == "condition"] == ["失败", "正常"]
            assert any(r["event"]["kind"] == "unverified" for r in events)
            channel.consume_rows(events[:1])
            assert events[1:] == channel.pending_rows()
            rows[1]["elementId"] = "20"
            stamp = "5" * 32
            await sample()
            assert any(r["event"]["kind"] == "recovered" and r["event"]["condition_met"] is True
                       and r["condition"] == {"type": "range", "min": 100} for r in channel.pending_rows()
                       if r.get("subscription_id") == progress)
            with pytest.raises(ValueError):
                await channel.query(cycle, ref=ref)
            assert len((await channel.watch(cycle, operation="list"))["subscriptions"]) == 2
            await channel.watch(cycle, operation="remove", subscription_id=progress)
            assert len((await channel.watch(cycle, operation="list"))["subscriptions"]) == 1
            appearance = (await channel.watch(cycle, operation="add", search="下载完成",
                condition={"type": "appear"}))["subscription_id"]
            rows.append({"controlType": "Text", "name": "下载完成", "elementId": "4", "parentId": "1"})
            stamp = "6" * 32
            await sample()
            events = [r["event"] for r in channel.pending_rows() if r.get("subscription_id") == appearance]
            assert len(events) == 1 and events[0]["kind"] == "condition"
            rows.append({"controlType": "Text", "name": "下载完成", "elementId": "5", "parentId": "1"})
            stamp = "7" * 32
            await sample()
            events = [r["event"] for r in channel.pending_rows() if r.get("subscription_id") == appearance]
            assert events[-1]["kind"] == "invalidated" and len(events[-1]["candidates"]) == 2
            from voice_terminal.screen_observation import structure_conditions
            clock = [100.]
            monkeypatch.setattr(structure_conditions, "monotonic", lambda: clock[0])
            checked_at = 1700000000100
            await sample()
            stall = (await channel.watch(cycle, operation="add", ref=status_ref, property="value",
                    condition={"type": "stall", "seconds": 5}))["subscription_id"]
            clock[0] += 8.
            await sample()
            assert not any(r.get("subscription_id") == stall for r in channel.pending_rows())
            checked_at += 8000
            await sample()
            events = [r for r in channel.pending_rows() if r.get("subscription_id") == stall]
            assert len(events) == 1 and events[0]["device_time_ms"] == checked_at
        finally:
            await channel.close()
            archive.close()
    asyncio.run(run())
