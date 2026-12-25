"""启用 SmartTurn（语音结束判断）时，实际开麦必须等待模型完成加载与预热。"""
import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from unittest.mock import patch

import pytest

from tests.test_realtime_input_concurrency import _controller, _stop


@pytest.mark.parametrize("enabled,status,loaded,warmed,expected", [
    (True, "ERROR", False, False, False),
    (True, "READY", False, True, False),
    (True, "READY", True, False, False),
    (True, "READY", True, True, True),
    (False, "ERROR", False, False, True),
])
def test_actual_microphone_start_requires_enabled_endpoint(enabled, status, loaded, warmed, expected):
    async def scenario():
        controller, capture, _events, _frame = await _controller()
        controller.options = replace(controller.options, smart_turn=enabled)
        controller.state.smart_turn_required = enabled
        controller.analysis = SimpleNamespace(health=AsyncMock(return_value={"endpoint": {
            "status": status, "model_loaded": loaded, "model_warmed": warmed}}))
        controller.state.listening = False
        for name in ("audio", "asr", "llm", "tts"):
            controller.state.set_service(name, "READY")
        controller.state.set_service("kws", "DISABLED")
        capture.start = AsyncMock(wraps=capture.start)
        try:
            await controller.start_listening()
            assert bool(capture.start.await_count) is expected, "未加载或未预热的断句模型不得开放音频采集"
            assert controller.state.listening is expected
            if enabled:
                assert controller.state.services["analysis"] == ("READY" if expected else "ERROR")
        finally:
            await _stop(controller)

    asyncio.run(scenario())


def test_failed_session_survives_probes_and_retry_rebuilds_only_voice(tmp_path):
    from voice_terminal.application.supervisor import ApplicationHost

    async def scenario():
        host = ApplicationHost(tmp_path)
        host.voice_entry_ready = host.voice_local_ready = True
        host.state.component("setup", state="ready")
        host.state.component("analysis", state="ready")
        host.state.component("asr", state="ready")
        host.manifest.update(analysis_lanes=["endpoint"])
        services = dict(audio="READY", asr="READY", llm="READY", tts="READY", analysis="READY")
        data = {"services": services, "speaker": {"state": "disabled"}, "dsh": {"state": "disabled"},
                "capabilities": [{"id": "analysis", "state": "OFFLINE", "blocking": True}]}
        control = AsyncMock(side_effect=[
            {"ok": False, "session_initialized": False, "message": "语音会话初始化失败"},
            {"ok": True}, {"ok": True}])
        old = Mock()
        old.poll.return_value = None
        old.request_stop.side_effect = lambda reason: setattr(old.poll, "return_value", 0)
        host.processes["voice"] = old
        async def start(key, *, entry_only):
            assert key == "voice" and entry_only
            host.voice_startup_failure = None
            host.voice_entry_ready = True
        try:
            with patch.object(host, "http", AsyncMock(return_value=data)), patch.object(host, "voice_control", control), \
                 patch.object(host, "_refresh_resource_issues", return_value={}), patch.object(host, "stop_group") as stop, \
                 patch.object(host, "start_service", start), patch.object(host, "start_delegated", AsyncMock()):
                await host.finish_voice_startup()
                host.state.finish()
                await host.probe("voice")
                await host.delegated_status()
                snapshot = host.state.snapshot()
                voice = next(c for c in snapshot["components"] if c["id"] == "voice")
                assert voice["retry_allowed"] and voice["error"] == "语音会话初始化失败"
                assert not snapshot["core_available"] and not snapshot["unavailable_capabilities"]
                await host.retry("voice")
                old.request_stop.assert_called_once_with("component-retry:voice")
                stop.assert_called_once_with("voice")
                assert host.state.snapshot()["core_available"]
                assert [call.args[0] for call in control.await_args_list] == ["initialize-session", "initialize-local", "initialize-session"]
        finally:
            host.outer_job.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("target,other", [("analysis", "asr"), ("asr", "analysis")])
def test_retry_attributes_unrelated_failure_to_its_own_channel(tmp_path, target, other):
    from voice_terminal.application.supervisor import ApplicationHost

    async def scenario():
        host = ApplicationHost(tmp_path)
        host.manifest.update(analysis_lanes=["endpoint"])
        voice = Mock()
        voice.poll.return_value = None
        host.processes["voice"] = voice
        async def start(key):
            host.state.component(key, state="ready")
        response = {"ok": False, "session_initialized": True, f"{target}_ready": True, f"{other}_ready": False}
        try:
            with patch.object(host, "_refresh_resource_issues", return_value={}), patch.object(host, "start_service", start), \
                 patch.object(host, "voice_control", AsyncMock(side_effect=[{"ok": True}, response])), \
                 patch.object(host, "probe", AsyncMock(return_value=True)), patch.object(host, "delegated_status", AsyncMock()):
                await host.retry(target)
                assert next(c for c in host.state.snapshot()["components"] if c["id"] == target)["state"] == "ready"
                voice.request_stop.assert_not_called()
        finally:
            host.outer_job.close()

    asyncio.run(scenario())


def test_disconnected_analysis_can_retry_without_marking_loading_or_recovered_state_failed():
    from voice_terminal.application.state import ApplicationState

    state = ApplicationState()
    state.component("setup", state="ready")
    state.component("voice", state="ready", pid=123)
    state.component("analysis", state="ready")
    for service, allowed in (("STARTING", False), ("ERROR", True), ("OFFLINE", True), ("READY", False)):
        state.update(startup_complete=True, unavailable_capabilities=[{"id": "analysis", "state": service}])
        assert next(c for c in state.snapshot()["components"] if c["id"] == "analysis")["retry_allowed"] is allowed


def test_host_blocks_unwarmed_endpoint_and_refreshes_recovered_voice_state(tmp_path):
    from voice_terminal.application.supervisor import ApplicationHost

    async def scenario():
        host = ApplicationHost(tmp_path)
        host.manifest.update(analysis_url="ws://127.0.0.1:8767/analysis", analysis_lanes=["endpoint"])
        host.analysis_broadcast_enabled = {"endpoint": True, "emotion": False, "acoustic": False}
        services = dict(audio="READY", asr="READY", llm="READY", tts="READY", kws="DISABLED", analysis="ERROR")
        try:
            for loaded, warmed in ((False, False), (True, False), (True, True)):
                with patch.object(host, "http", AsyncMock(return_value={"endpoint": {
                    "status": "READY", "model_loaded": loaded, "model_warmed": warmed}})):
                    assert await host.probe("analysis") is (loaded and warmed)
            refresh = AsyncMock(return_value={"ok": True, "analysis": "READY"})
            with patch.object(host, "http", AsyncMock(return_value={"services": services})), \
                 patch.object(host, "voice_control", refresh):
                assert await host.probe("voice")
            refresh.assert_awaited_once_with("analysis-refresh", timeout=3.0)
            assert host.state.snapshot()["core_available"] is True
            with patch.object(host, "http", AsyncMock(return_value={"services": services})), \
                 patch.object(host, "voice_control", AsyncMock(side_effect=TimeoutError("模拟次要刷新超时"))):
                assert await host.probe("voice") is True
            assert host.state.snapshot()["voice_api_ready"] is True
            assert host.state.snapshot()["core_available"] is False
            host.manifest["analysis_lanes"] = ["emotion"]
            with patch.object(host, "http", AsyncMock(return_value={"services": services})):
                assert await host.probe("voice")
            assert host.state.snapshot()["core_available"] is True, "关闭断句模型时，情绪失败不应阻塞语音"
        finally:
            host.outer_job.close()

    asyncio.run(scenario())
