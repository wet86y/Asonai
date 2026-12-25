"""Shared device snapshots, authorization preferences and dispatch boundaries."""
import asyncio
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from voice_terminal.agent.episode import AgentEpisodeRuntime
from voice_terminal.devices import materials
from voice_terminal.devices.manager import Devices
from voice_terminal.session.reference_materials import ReferenceMaterials


def owner():
    registry = Devices()
    registry.connect("server")
    registry.connect("remote", capabilities=("desktop_materials", "desktop_control", "file_transfer", "screen_capture"))
    lease = registry.prepare_switch("server", registry.generation)
    assert registry.commit_switch(lease)
    scope = materials.DeviceMaterials(SimpleNamespace(devices=registry, _local_desktop_transport=object(),
        history=SimpleNamespace(screen_capture=SimpleNamespace(config=SimpleNamespace(enabled=True),
            generation=1, available_for=lambda device: True))), ReferenceMaterials())
    scope.start("voice")
    return scope


def args(section="processes", device="server", **values):
    return dict(source="device", id=device, section=section, offset=0, limit=10, **values)


@pytest.mark.asyncio
async def test_explicit_read_works_while_passive_off_and_cold_timeout_keeps_refresh(monkeypatch):
    store = owner()
    release = asyncio.Event()
    calls = []
    started = asyncio.Event()
    loop = asyncio.get_running_loop()
    initial = loop.time()
    now = initial
    monkeypatch.setattr(loop, "time", lambda: now)
    async def sample(runtime, connection, section, scope, *, passive, watch=False):
        calls.append((connection.device_id, section, passive, watch))
        started.set()
        await release.wait()
        return {"captured_at": 11, "items": [{"pid": 12}]}
    monkeypatch.setattr(materials, "sample", sample)
    try:
        assert {row["id"] for row in store.directory} == {"server", "remote"}
        assert not store.pending and store._tick is None
        read = asyncio.create_task(store.read(args(device="remote")))
        await started.wait()
        now = initial + 0.399
        await asyncio.sleep(0)
        assert not read.done()
        now = initial + 0.4
        value, _ = await read
        assert value["status"] == "preparing" and value["refresh_pending"]
        assert calls == [("remote", "processes", False, False)]
        task = store.pending["remote", "processes"][0]
        release.set()
        await task
        ready, _ = store.ready(args(device="remote"))
        assert ready["captured_at"] == 11 and ready["items"] == [{"pid": 12}]
        assert store._tick is None and store.runtime.devices.active.device_id == "server"
    finally:
        store.close()


@pytest.mark.asyncio
async def test_pending_old_result_is_selected_at_cutoff_and_fresh_sample_is_published_later(monkeypatch):
    store = owner()
    started, release = asyncio.Event(), asyncio.Event()
    attempts = []
    async def sample(*a, **kw):
        number = len(attempts) + 1
        attempts.append(number)
        if number > 1:
            started.set()
            await release.wait()
        return dict(captured_at=number, items=[{"pid": number}])
    monkeypatch.setattr(materials, "sample", sample)
    monkeypatch.setattr(materials, "READ_WINDOW", 0.005)
    try:
        first = store.prepare(args())
        assert store.prepare(args()) is first
        await first
        result, _ = await store.read(args())
        assert result["items"] == [{"pid": 1}] and result["refresh_pending"]
        next_task = store.prepare(args())
        assert next_task is store.prepare(args())
        release.set()
        await next_task
        assert attempts == [1, 2, 3]
        assert store.ready(args())[0]["captured_at"] == 3
    finally:
        store.close()


@pytest.mark.asyncio
async def test_disable_discards_inflight_automatic_updates_but_keeps_explicit_reads(monkeypatch):
    store = owner()
    release = asyncio.Event()
    calls = []
    async def sample(runtime, connection, section, scope, *, passive=False, watch=False):
        calls.append((section, passive))
        if section == "stop":
            return
        if passive:
            await release.wait()
        return dict(captured_at=7, items=[{"pid": 7}])
    monkeypatch.setattr(materials, "sample", sample)
    try:
        store.configure(True)
        tasks = [t for t, _ in store.pending.values()]
        await asyncio.sleep(0)
        assert {s for s, p in calls if p} == {"cursor", "processes"}
        assert set(store.targets) == {"server"}
        store.configure(False)
        release.set()
        await asyncio.gather(*tasks)
        assert not store.latest and store._tick is None
        data, _ = await store.read(args())
        assert data["items"] == [{"pid": 7}] and ("processes", False) in calls
    finally:
        store.close()


@pytest.mark.asyncio
async def test_pages_remain_on_first_revision_and_reconnect_discards_old_material(monkeypatch):
    store = owner()
    counter = 0
    async def sample(*a, **kw):
        nonlocal counter
        counter += 1
        return dict(captured_at=counter, items=[counter * 10 + n for n in range(4)])
    monkeypatch.setattr(materials, "sample", sample)
    query = {**args(device="remote"), "limit": 2}
    try:
        first, _ = await store.read(query)
        # The voice checkpoint can hold the same page as the bound DSH reader.
        assert store.ready(query)[0]["revision"] == first["revision"]
        second, _ = await store.read(query)
        assert first["revision"] != second["revision"]
        page, _ = await store.read({**query, "revision": first["revision"], "offset": first["next_offset"]})
        assert page["revision"] == first["revision"] and page["items"] == [12, 13]
        continuation = {**query, "revision": first["revision"], "offset": first["next_offset"]}
        assert store.ready(continuation)[0]["items"] == [12, 13]
        assert not any(key[2] == first["revision"] for key in store.pages)
        old = store.runtime.devices.connection("remote")
        store.runtime.devices.disconnect("remote", old.connection_generation)
        store.sync()
        with pytest.raises(ValueError):
            store.ready(query)
        assert not any(key[0] == "remote" for key in store.pages)
    finally:
        store.close()


@pytest.mark.asyncio
async def test_reconnect_starts_a_new_sample_before_the_retired_executor_replies(monkeypatch):
    store = owner()
    device = "remote"
    registry = store.runtime.devices
    original = registry.connection(device)
    started, release = asyncio.Event(), asyncio.Event()

    async def sample(runtime, connection, *args, **kwargs):
        if connection == original:
            started.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                # A reply can already be on the wire when the old task is retired.
                await release.wait()
            return dict(captured_at=99, items=["old executor"])
        return dict(captured_at=50, items=["new executor"])

    monkeypatch.setattr(materials, "sample", sample)
    try:
        previous = store.prepare(args(device=device))
        await started.wait()
        registry.disconnect(device, original.connection_generation)
        registry.connect(device, capabilities=original.capabilities)
        value, _ = await store.read(args(device=device))
        assert value["items"] == ["new executor"]
        release.set()
        await previous
        assert store.ready(args(device=device))[0]["revision"] == value["revision"]
    finally:
        release.set()
        store.close()


@pytest.mark.asyncio
async def test_voice_freezes_at_dispatch_and_late_write_does_not_wake_twice(monkeypatch):
    store = owner()
    release = asyncio.Event()
    async def sample(*a, **kw):
        await release.wait()
        return dict(captured_at=3, items=[3])
    monkeypatch.setattr(materials, "sample", sample)
    identity = ("voice", "step")
    episode = SimpleNamespace(registry=SimpleNamespace(device_materials=store, supports_images=True),
        _wake=Mock(), ledger=Mock(), listening=SimpleNamespace(scope=2), closed=False, input_scope_closed=False,
        last_turn_id="turn", episode_id="voice")
    try:
        await AgentEpisodeRuntime._read_research_card(episode, identity, "turn", args(), input_scope=2)
        episode._wake.assert_called_once_with("RESEARCH_CARD_READY", turn_id="turn")
        AgentEpisodeRuntime._freeze_device_read(episode)
        assert episode.ledger.commit_tool.call_args.args[0].result["status"] == "preparing"
        t = store.pending["server", "processes"][0]
        release.set()
        await t
        AgentEpisodeRuntime._freeze_device_read(episode)
        episode.ledger.commit_tool.assert_called_once()
        episode._wake.assert_called_once()
        assert store.ready(args())[0]["captured_at"] == 3
    finally:
        store.close()


@pytest.mark.asyncio
async def test_clipboard_is_session_scoped_bounded_and_consecutive_duplicates_collapse():
    store = owner()
    try:
        rows = [{"text": str(i), "captured_at": i} for i in range(24)]
        rows.extend([{"text": "23", "captured_at": 24}, {"text": "22", "captured_at": 25}])
        store._publish("server", "clipboard", {"captured_at": 25, "items": rows})
        result, _ = store.ready({**args("clipboard"), "limit": 20})
        assert [r["text"] for r in result["items"]] == ["22"] + [str(i) for i in range(23, 4, -1)]
        store.start("next")
        store.select("server")
        assert store.ready(args("clipboard"))[0]["status"] == "preparing"
    finally:
        store.close()


@pytest.mark.asyncio
async def test_frozen_cursor_is_one_image_on_first_dispatchable_voice_heartbeat(monkeypatch):
    import io
    from PIL import Image
    from tests.test_scheduler_staircase import _BlockingProvider, _finish_blocking_request, _speaking_runtime
    from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
    from voice_terminal.devices.material_capture import _prepare
    from voice_terminal import request_audit

    class Provider(_BlockingProvider):
        def stream_events(self, messages, **kwargs):
            self.messages = messages
            self.assembly = request_audit.current().counters["assembly_ms"]
            return super().stream_events(messages, **kwargs)

    provider = Provider()
    runtime = _speaking_runtime(provider)
    store = owner()
    store.start(runtime.episode_id)
    runtime.registry = VoiceShadowRegistry(available=False, supports_images=True, device_materials=store)
    runtime._ensure_runner = lambda: None
    runtime.scheduler.start_heartbeat(0)
    runtime.scheduler.arm(0, turn_id="turn-a")
    jpeg = io.BytesIO()
    Image.new("RGB", (1280, 720)).save(jpeg, "JPEG")
    facts = dict(captured_at=1701200000, width=1280, height=720, center_point=[-10, 120],
                 monitor_bounds=[-1280, 0, 0, 720], content_rect=[0, 0, 1280, 720], image_point=[1270, 120])
    old = _prepare("cursor", jpeg.getvalue(), facts, "a" * 32)
    old["screen_generation"] = 1
    store._publish("server", "cursor", old)
    release = asyncio.Event()
    async def fresh(*a, **kw):
        await release.wait()
        return _prepare("cursor", jpeg.getvalue(), {**facts, "captured_at": facts["captured_at"] + 1}, "b" * 32)
    monkeypatch.setattr(materials, "sample", fresh)
    try:
        await runtime._read_research_card((runtime.episode_id, "read-material"), "turn-a", args("cursor"))
        await runtime._on_heartbeat(0.4)
        await asyncio.sleep(0)
        assert provider.calls == 1
        images = [part for msg in provider.messages if isinstance(msg["content"], list)
                  for part in msg["content"] if part.get("type") == "image"]
        assert len(images) == 1 and images[0]["attachment_id"] == "a" * 32 + "-cursor"
        assert provider.assembly >= 0
        await _finish_blocking_request(runtime, provider)
        job = store.pending["server", "cursor"][0]
        release.set()
        await job
        await runtime._on_heartbeat(.8)
        assert provider.calls == 1
        assert store.ready(args("cursor"))[0]["captured_at"] == facts["captured_at"] + 1
    finally:
        release.set()
        store.close()
        await runtime.end("test")


async def _native_passive_clipboard_scenario(tmp_path):
    """在非交互窗口站执行真实采集、独立占用及清理，使用本轮合成标记。"""
    import json
    import os
    from pathlib import Path
    import subprocess

    plugin = Path(__file__).resolve().parents[1] / "integrations/dsh/voice-terminal"
    from uuid import uuid4
    marker = "VoxLock-material-" + uuid4().hex
    proc = await asyncio.create_subprocess_exec("powershell.exe", "-NoProfile", "-NonInteractive", "-STA",
        "-ExecutionPolicy", "Bypass", "-File", str(plugin / "test/fixtures/computer-local-clipboard.ps1"),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        creationflags=subprocess.CREATE_NO_WINDOW,
        env={**os.environ, "VOXLOCK_FIXTURE_DEVICE_HELPER": str(plugin.parents[2] / ".local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe"),
             "VOXLOCK_FIXTURE_CLIPBOARD": marker,
             "VOXLOCK_FIXTURE_CLIPBOARD_VARIANTS": json.dumps([marker+"-A", marker+"-B"]),
             "VOXLOCK_FIXTURE_CONTENTION_DIR": str(tmp_path)})
    count = 0
    async def send(op, **arguments):
        nonlocal count
        count += 1
        raw = json.dumps(dict(protocol_version=1, request_id=f"test-{count}", op=op, args=arguments)).encode()
        proc.stdin.write(len(raw).to_bytes(4, "big") + raw)
        await proc.stdin.drain()
        # 首次启动包括跨进程互斥等待；后续请求仍保持原有有界等待。
        size = int.from_bytes(await asyncio.wait_for(proc.stdout.readexactly(4), 45 if count == 1 else 15), "big")
        assert 0 < size < 65536
        return json.loads(await proc.stdout.readexactly(size))
    query = dict(section="clipboard", scope="test:1", watch=True)
    try:
        assert (await send("material.metadata", **query))["ok"]
        # Wait for the first OS listener to be attached in this private window station.
        await asyncio.sleep(.2)
        # Repeated copies in one sampling interval must not evict the previous distinct text.
        for text in (marker+"-A", marker+"-B", *([marker] * 22)):
            reply = await send("clipboard", action="set", text=text)
            assert reply["ok"], reply.get("error")
            await asyncio.sleep(.04)
        sample = await send("material.metadata", **query)
        assert sample["ok"], sample.get("error")
        assert [item["text"] for item in sample["result"]["items"]][-3:] == [marker+"-A", marker+"-B", marker]
        # 原生短暂占用必须回报读取失败；释放后原订阅和辅助进程继续可用。
        request, held = tmp_path / "hold-clipboard", tmp_path / "clipboard-held"
        async def wait_for_holder(active):
            deadline = asyncio.get_running_loop().time() + 4
            while held.exists() != active:
                assert asyncio.get_running_loop().time() < deadline, "未观察到预期的测试剪贴板占用状态"
                await asyncio.sleep(.025)
        request.write_text("hold", encoding="utf-8")
        try:
            await wait_for_holder(True)
            busy = await send("material.metadata", **query)
            assert not busy["ok"] and busy["error"]["code"] == "HELPER_ERROR", busy
            assert "剪贴板" in busy["error"]["message"], busy
            assert (await send("health"))["ok"]
        finally:
            request.unlink(missing_ok=True)
        await wait_for_holder(False)
        for text in (marker+"-A", marker+"-B"):
            assert (await send("clipboard", action="set", text=text))["ok"]
            await asyncio.sleep(.04)
        recovered = await send("material.metadata", **query)
        assert recovered["ok"], recovered.get("error")
        assert [item["text"] for item in recovered["result"]["items"]][-2:] == [marker+"-A", marker+"-B"]
        assert (await send("material.metadata", section="stop", scope="test:1"))["ok"]
        assert not (await send("material.metadata", **query))["ok"]
        direct = await send("material.metadata", section="clipboard", scope="test:2", watch=False)
        assert [item["text"] for item in direct["result"]["items"]] == [marker+"-B"]
    finally:
        proc.stdin.close()
        code = await asyncio.wait_for(proc.wait(), 15)
        diagnostic = (await proc.stderr.read()).decode("utf-8", errors="replace")
        assert code == 0, diagnostic


@pytest.mark.skipif(__import__("sys").platform != "win32", reason="需要 Windows（操作系统）非交互窗口站")
@pytest.mark.asyncio
async def test_native_passive_clipboard_captures_changes_between_reads_and_stop_retires_scope(tmp_path):
    await _native_passive_clipboard_scenario(tmp_path)


@pytest.mark.skipif(__import__("sys").platform != "win32", reason="需要 Windows（操作系统）非交互窗口站")
@pytest.mark.asyncio
async def test_native_clipboard_fixtures_keep_concurrent_runs_separate(tmp_path):
    paths = [tmp_path / name for name in ("first", "second")]
    for path in paths:
        path.mkdir()
    # 两轮都完成收尾后再报告失败，防止先失败的一轮让另一轮采集滞留。
    results = await asyncio.gather(*(_native_passive_clipboard_scenario(path) for path in paths), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result
