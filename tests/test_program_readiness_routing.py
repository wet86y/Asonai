"""就绪查询的取消、传输失败及设备代次隔离。"""
import asyncio

import pytest

from tests.test_device_cua import OWNER, bridge
from tests.test_device_remote_session import _runtime
from voice_terminal.devices.desktop_cua import CUA_CAPABILITY
from voice_terminal.devices.desktop_transport import LocalDesktopHelperTransport
from voice_terminal.devices.router import DeviceOutcomeUnknown, DeviceUnavailable


@pytest.mark.asyncio
async def test_remote_probe_backlog_does_not_take_action_capacity(tmp_path, monkeypatch):
    from voice_terminal.devices import remote_session

    monkeypatch.setattr(remote_session, "MAX_REMOTE_SESSION_PENDING", 1)
    monkeypatch.setattr(remote_session, "MAX_REMOTE_SESSION_TASKS", 1)
    _, _, router, hub = _runtime(tmp_path)
    connection = await hub.open("client", ["desktop_control", CUA_CAPABILITY])
    identity = ("client", connection.connection_generation, connection.executor_generation)
    session = hub._sessions["client"]
    jobs = []
    try:
        for method in ("programReady", "getCapabilities"):
            params = (dict(ticket="a" * 32, kind="edit", title="", waitMs=460)
                      if method == "programReady" else {})
            jobs.append(asyncio.create_task(router.execute(
                request_id=method, device_id="client", operation="desktop.execute",
                arguments=dict(owner=OWNER, generation="native", method=method, params=params),
                expected_connection=connection, timeout_seconds=5)))
            async with session.ready:
                await asyncio.wait_for(session.ready.wait_for(lambda: method in session.pending), 2)
        assert len(session.queue) == 2
        for method in ("getCapabilities", "programReady"):
            task = await hub.poll(*identity, wait_ms=0)
            assert task.task_id == method
            assert await hub.complete(device_id="client", connection_generation=identity[1],
                executor_generation=identity[2], task_id=task.task_id, sequence=task.sequence,
                core_session_id=task.core_session_id, succeeded=True,
                result={"generation": "native", "value": "ready"}) == "accepted"
        assert all(job.status == "succeeded" for job in await asyncio.gather(*jobs))
    finally:
        await hub.close_all()
        await asyncio.gather(*jobs, return_exceptions=True)


@pytest.mark.asyncio
async def test_remote_lost_probe_releases_slot_but_real_action_keeps_late_receipt(tmp_path):
    _, _, router, hub = _runtime(tmp_path)
    connection = await hub.open("client", ["desktop_control", CUA_CAPABILITY])
    identity = ("client", connection.connection_generation, connection.executor_generation)
    try:
        for method in ("programReady", "typeText"):
            params = (dict(ticket="b" * 32, kind="edit", title="", waitMs=460)
                      if method == "programReady" else dict(text="fixture"))
            pending = asyncio.create_task(router.execute(
                request_id=method, device_id="client", operation="desktop.execute",
                arguments=dict(owner=OWNER, generation="native", method=method, params=params),
                expected_connection=connection, timeout_seconds=3))
            task = await hub.poll(*identity, wait_ms=2000)
            assert task and task.task_id == method
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
            late = dict(device_id="client", connection_generation=identity[1], executor_generation=identity[2],
                        task_id=task.task_id, sequence=task.sequence, core_session_id=task.core_session_id,
                        succeeded=True, result={"generation": "native", "value": "ready"})
            if method == "programReady":
                assert task.task_id not in hub._sessions["client"].pending
                with pytest.raises(DeviceUnavailable):
                    await hub.complete(**late)
            else:
                assert task.task_id in hub._sessions["client"].pending
                assert await hub.complete(**late) == "accepted"
    finally:
        await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["transport", "deadline", "cancel", "replaced", "disconnected"])
async def test_readiness_failure_preserves_original_local_program(bridge, failure):
    runtime, _, _ = bridge
    del runtime.execute_device_task
    runtime.device_router.window_preview = None
    original = runtime.devices.connection("server")
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def send(request_id, operation, args, timeout, connection, executor):
        calls.append((operation, args.get("method"), executor))
        if args.get("method") == "programReady":
            entered.set()
            if failure == "transport":
                raise TimeoutError("模拟就绪查询传输超时")
            await release.wait()
        return dict(protocol_version=1, request_id=request_id, ok=True,
                    result={"generation": "native", "value": "ready"})

    runtime._local_desktop_transport = LocalDesktopHelperTransport(send)

    async def execute(request_id, method, timeout=3, *, expected=original):
        params = (dict(ticket="b" * 32, kind="edit", title="", waitMs=460)
                  if method == "programReady" else {})
        return await runtime.execute_device_task(request_id=request_id, device_id="server",
            operation="desktop.execute", arguments=dict(owner=OWNER, generation="native", method=method, params=params),
            timeout_seconds=timeout, expected_connection=expected)

    assert (await execute("before", "getCapabilities")).status == "succeeded"
    probing = asyncio.create_task(execute("probe", "programReady", .1 if failure == "deadline" else 3))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        if failure == "cancel":
            probing.cancel()
            with pytest.raises(asyncio.CancelledError):
                await probing
        elif failure == "replaced":
            await runtime.device_router.restart_executor("server", original.connection_generation,
                                                         runtime._local_desktop_transport)
            release.set()
            with pytest.raises(DeviceOutcomeUnknown):
                await probing
            with pytest.raises(DeviceUnavailable):
                await execute("wrong-generation", "getCapabilities")
        elif failure == "disconnected":
            assert await runtime.device_router.disconnect("server", original.connection_generation)
            release.set()
            with pytest.raises(DeviceOutcomeUnknown):
                await probing
            with pytest.raises(RuntimeError):
                await execute("wrong-connection", "getCapabilities")
            runtime.devices.connect("server")
        else:
            with pytest.raises(DeviceOutcomeUnknown):
                await probing

        current = runtime.devices.connection("server")
        if failure == "disconnected":
            assert current.connection_generation != original.connection_generation
        else:
            assert current.executor_generation == original.executor_generation + (failure == "replaced")
        assert (await execute("after", "getCapabilities", expected=current)).status == "succeeded"
        assert [operation for operation, _, _ in calls] == ["desktop.execute"] * 3
    finally:
        release.set()
        await asyncio.gather(probing, return_exceptions=True)
        if runtime.device_router._late_batches:
            await asyncio.gather(*runtime.device_router._late_batches, return_exceptions=True)


@pytest.mark.asyncio
async def test_ordinary_local_action_unknown_still_restarts_executor(bridge):
    runtime, _, _ = bridge
    del runtime.execute_device_task
    runtime.device_router.window_preview = None
    original = runtime.devices.connection("server")

    async def send(*_):
        raise TimeoutError("模拟普通动作传输超时")

    runtime._local_desktop_transport = LocalDesktopHelperTransport(send)
    with pytest.raises(DeviceOutcomeUnknown):
        await runtime.execute_device_task(request_id="real-action-failure", device_id="server",
            operation="desktop.execute", arguments=dict(owner=OWNER, generation="native", method="getCapabilities", params={}),
            expected_connection=original)
    assert runtime.devices.connection("server").executor_generation == original.executor_generation + 1
