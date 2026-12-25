from __future__ import annotations

import pytest

from voice_terminal.devices.desktop_transport import LocalDesktopHelperTransport
from voice_terminal.devices.router import DeviceOutcomeUnknown, DeviceRequest, DeviceUnavailable


def request(device_id: str = "host-a") -> DeviceRequest:
    return DeviceRequest(
        request_id="task-1", device_id=device_id, core_session_id="core-1", task_id="task-1",
        connection_generation=3, executor_generation=5, operation="windows", arguments={},
    )


@pytest.mark.asyncio
async def test_local_desktop_transport_preserves_task_and_generation_identity():
    calls = []

    async def send(request_id, operation, arguments, timeout_ms, connection_generation, executor_generation):
        calls.append((request_id, operation, arguments, timeout_ms, connection_generation, executor_generation))
        return {"protocol_version": 1, "request_id": request_id, "ok": True, "result": {"windows": []}}

    transport = LocalDesktopHelperTransport(send, device_id="host-a")
    response = await transport.execute(request())
    assert calls == [("task-1", "windows", {}, 30_000, 3, 5)]
    assert response.request_id == "task-1"
    assert response.device_id == "host-a"
    assert response.core_session_id == "core-1"
    assert response.connection_generation == 3
    assert response.executor_generation == 5
    assert response.succeeded is True


@pytest.mark.asyncio
async def test_local_desktop_transport_does_not_retarget_or_retry_unknown_results():
    calls = []

    async def send(*args):
        calls.append(args)
        raise TimeoutError("unknown")

    transport = LocalDesktopHelperTransport(send, device_id="host-a")
    with pytest.raises(DeviceUnavailable):
        await transport.execute(request("remote-a"))
    assert calls == []
    with pytest.raises(DeviceOutcomeUnknown):
        await transport.execute(request())
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_local_desktop_transport_rejects_mismatched_helper_receipt():
    async def send(*_args):
        return {"protocol_version": 1, "request_id": "another-task", "ok": True, "result": {}}

    transport = LocalDesktopHelperTransport(send, device_id="host-a")
    with pytest.raises(DeviceOutcomeUnknown):
        await transport.execute(request())


@pytest.mark.asyncio
async def test_local_desktop_batch_stops_on_first_failure_and_reports_completed_steps():
    calls = []

    async def send(request_id, operation, arguments, _timeout_ms, _connection_generation, _executor_generation):
        calls.append((request_id, operation, arguments))
        assert operation == "desktop.execute"
        return {"protocol_version":1, "request_id":request_id, "ok":False,
                "error":{"code":"DESKTOP_BATCH_PARTIAL","generation":"fixture","evidence":{"completed_steps":[{"ok":True},{"ok":False,"error":"element not found"}],
                         "completed_count":1,"total_steps":3}}}

    window = {"windowId":99,"processId":10,"className":"Demo","title":"夹具","executablePath":"fixture.exe","rect":{}}
    action = request()
    action = DeviceRequest(
        request_id=action.request_id, device_id=action.device_id, core_session_id=action.core_session_id,
        task_id=action.task_id, connection_generation=action.connection_generation,
        executor_generation=action.executor_generation, operation="desktop.execute",
        arguments={"owner":"fixture","method":"batch","params":{"steps":[
            {"method":"click","target":window,"params":{"elementId":"1.2","button":"left"}},
            {"method":"typeText","target":window,"params":{"elementId":"1.3","text":"hello"}},
            {"method":"pressKey","target":window,"params":{"keys":"ENTER"}},
        ]}},
    )
    response = await LocalDesktopHelperTransport(send, device_id="host-a").execute(action)
    assert response.succeeded is False
    # 步骤顺序与首错即停由共用原生执行器直接断言，本机只跨一次进程边界。
    assert calls == [("task-1","desktop.execute",action.arguments)]
    assert calls[0][2]["params"]["steps"][0]["target"]["windowId"] == 99
    assert [step["ok"] for step in response.result["evidence"]["completed_steps"]] == [True,False]
    assert response.result["evidence"]["completed_count"] == 1
    assert response.result["evidence"]["total_steps"] == 3
