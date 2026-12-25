"""原生电脑操控第八版的设备协议与跨版本验证，所有输入和回执均在内存中模拟。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.test_device_remote_session import _runtime
from voice_terminal.devices.desktop_cua import CUA_CAPABILITY, observation_cua, valid_cua_action
from voice_terminal.devices.desktop_transport import LocalDesktopHelperTransport
from voice_terminal.devices.router import DeviceOutcomeUnknown, DeviceTargetChanged, DeviceUnavailable

WINDOW = dict(windowId=12, processId=42, executablePath=r"C:\fixture\demo.exe", title="示例", className="Demo",
              rect=dict(x=-100, y=20, width=100, height=60))
OWNER = "dsh:active:00000000-0000-4000-8000-000000000001"
LAUNCH = dict(method="getApp", params={"selector":"Demo"}, owner=OWNER)


def _batch(count=1, feedback=False):
    return dict(method="batch", owner=OWNER, generation="g1", params={"feedback":feedback,"steps":[
        {"method":"pressKey","params":{"appHandle":"fixture-app","windowId":"17","key":"ENTER"}}
        for _ in range(count)]})


@pytest.mark.parametrize("method", ["getApp","getState","screenshot","batch","waitWindow","findControl","waitControl","replaceTextVerified"])
def test_fixed_controls(method):
    args=dict(method=method,params={},owner=OWNER,generation="g1")
    assert valid_cua_action("desktop.execute",args)
    for fields in ({"extra":True},{"generation":""},{"owner":""},{"params":[]},{"method":"arbitrary"}):
        assert not valid_cua_action("desktop.execute",{**args,**fields})
    for key in ("method","params","owner"):
        assert not valid_cua_action("desktop.execute",{k:v for k,v in args.items() if k!=key})


def test_readiness_probe_bound_to_program_and_ticket():
    params = dict(ticket="a" * 32, kind="title", title="目标")
    args = dict(method="programReady", owner=OWNER, generation="g", params=params)
    assert valid_cua_action("desktop.execute", args)
    assert valid_cua_action("desktop.execute", {**args, "params": {**params, "title": ["目标", "首页"]}})
    assert not valid_cua_action("desktop.execute", {**args, "params": {**params, "title": ["页"] * 9}})
    for fields in ({"ticket": "invalid"}, {"kind": "edit"}, {"script": "x"}, {"title": "a" * 129}):
        assert not valid_cua_action("desktop.execute", {**args, "params": {**params, **fields}})
    assert not valid_cua_action("desktop.execute", {**args, "generation": ""})
    selector = {"role": "Edit", "name": "搜索"}
    control = dict(ticket="b" * 32, kind="control", title="", selector=selector, waitMs=455)
    assert valid_cua_action("desktop.execute", {**args, "params": control})
    assert valid_cua_action("desktop.execute", {**args, "params": dict(params, kind="freshEdit", title="", waitMs=1)})
    for fields in ({"kind": "edit"}, {"waitMs": True}, {"waitMs": 3001}, {"waitMs": 0}, {"selector": {}},
                   {"selector": {**selector, "role": "Edit*"}}, {"selector": {**selector, "name": ""}},
                   {"selector": {**selector, "name": "x" * 257}}, {"selector": {**selector, "windowId": "1"}}):
        assert not valid_cua_action("desktop.execute", {**args, "params": {**control, **fields}})


def test_reject_unregistered_operations_and_invalid_coordinates():
    for op in ("desktop.batch","cua.apps","cua.launch","cua.control","cua.program","cua.health","cua.run","launch"):
        assert not valid_cua_action(op,LAUNCH)
    assert not valid_cua_action("desktop.execute",{**LAUNCH,"transfer_id":"arbitrary-path"})


def _connection(generation=1):
    return SimpleNamespace(device_id="server", connected=True, connection_generation=1, executor_generation=generation)


def _healthy(request_id):
    return dict(protocol_version=1, request_id=request_id, ok=True, result=dict(version=1, generation="g1"))


@pytest.mark.asyncio
@pytest.mark.parametrize("method,fields",[("sendKeyEvent",{"key":"CTRL"}),("toggleMouse",{"mouseButton":"left"})])
async def test_system_release_does_not_require_a_new_live_foreground_target(bridge,method,fields):
    runtime,_,post=bridge
    conn=runtime.devices.connect("client",capabilities=("desktop_control",CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client",SimpleNamespace(execute=AsyncMock()))
    runtime.execute_device_task.return_value=SimpleNamespace(request_id="fixture-call",device_id="client",
        operation="desktop.execute",status="succeeded",result={"generation":"original","value":{"dispatched":True}})
    arguments={"owner":OWNER,"generation":"original","method":method,"params":{
        "appHandle":"original-app","windowId":"999","useSystemInput":True,"direction":"up",**fields}}
    reply=await post("action","client",connection_generation=conn.connection_generation,executor_generation=conn.executor_generation,
        operation="desktop.execute",arguments=arguments,timeout_ms=1000)
    assert reply.status_code==200,reply.text
    runtime.execute_device_task.assert_awaited_once()
    assert runtime.execute_device_task.await_args.kwargs["arguments"]==arguments


@pytest.mark.asyncio
async def test_probe_shared_cached_and_generation_scoped(monkeypatch):
    clock = [0]
    monkeypatch.setattr("voice_terminal.devices.desktop_transport.monotonic", lambda: clock[0])
    gate = asyncio.Event()
    calls = []

    async def send(request_id, operation, arguments, timeout, connection, executor):
        calls.append((operation, arguments, connection, executor))
        if executor == 1:
            await gate.wait()
        return _healthy(request_id)

    local = LocalDesktopHelperTransport(send)
    first, second = _connection(), _connection(2)
    probe = local.probe_cua(first)
    assert not local.cua_ready(first) and local.probe_cua(first) is probe
    assert await local.probe_cua(second)
    gate.set()
    assert await probe
    assert local.cua_ready(second) and not local.cua_ready(first)
    assert await local.probe_cua(second)
    assert calls == [("cua.health", {}, 1, 1), ("cua.health", {}, 1, 2)]
    clock[0] = 30
    assert not local.cua_ready(second)
    assert await local.probe_cua(second) and len(calls) == 3
    second.connected = False
    assert not local.cua_ready(second) and local.probe_cua(second) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [
    dict(request_id="other"), dict(protocol_version=2), dict(protocol_version=True), dict(ok=False),
    dict(result=dict(generation="g1", version=2)), dict(result=dict(generation="g1", version=True)),
    dict(result=dict(generation="", version=1)), dict(result=dict(generation="g\0", version=1)),
    dict(result=dict(generation="g" * 129, version=1)), dict(outcome_unknown=True), None,
])
async def test_invalid_health_does_not_publish_capability(monkeypatch, invalid):
    clock = [0]
    monkeypatch.setattr("voice_terminal.devices.desktop_transport.monotonic", lambda: clock[0])

    async def send(request_id, *_):
        if clock[0] >= 5:
            return _healthy(request_id)
        if invalid is None:
            raise TimeoutError
        return {**_healthy(request_id), **invalid}

    local = LocalDesktopHelperTransport(AsyncMock(side_effect=send))
    connection = _connection()
    initial = local.probe_cua(connection)
    assert not await initial and not local.cua_ready(connection)
    clock[0] = 4
    assert local.probe_cua(connection) is initial
    clock[0] = 5
    assert await local.probe_cua(connection) and local.cua_ready(connection)


@pytest.mark.asyncio
async def test_native_registration_stale_target_and_unknown_receipt_never_replay(tmp_path):
    _, journal, router, hub = _runtime(tmp_path)
    for capabilities in (["desktop_control", "terminal_control"], [CUA_CAPABILITY], ["desktop_control", "desktop_cua_v1"], ["desktop_control", "desktop_cua_v2"], ["desktop_control", "desktop_cua_v3"], ["desktop_control", "desktop_cua_v4"]):
        with pytest.raises(ValueError):
            await hub.open("fixture", capabilities)
    old = await hub.open("fixture", ["desktop_control"])
    new = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    identity = ("fixture", new.connection_generation, new.executor_generation)
    args = dict(request_id="launch-once", device_id="fixture", operation="desktop.execute", arguments=LAUNCH)
    with pytest.raises(DeviceTargetChanged):
        await router.execute(**args, expected_connection=old)
    assert journal.get("launch-once") is None
    running = asyncio.create_task(router.execute(**args, expected_connection=new))
    task = await hub.poll(*identity)
    assert task.operation == "desktop.execute" and task.arguments == LAUNCH
    receipt = dict(device_id="fixture", connection_generation=identity[1], executor_generation=identity[2],
                   task_id=task.task_id, sequence=task.sequence, core_session_id=task.core_session_id,
                   succeeded=False, result={"code": "DESKTOP_OUTCOME_UNKNOWN"})
    assert await hub.complete(**receipt) == "accepted"
    with pytest.raises(DeviceOutcomeUnknown):
        await running
    assert await hub.complete(**receipt) == "already_completed"
    assert await hub.query_completed("fixture", task.task_id) == {"status": "unknown"}
    assert (await router.query(request_id="launch-once", device_id="fixture")).status == "unknown"
    assert (await router.execute(**args)).status == "unknown"
    assert await hub.poll(*identity, wait_ms=0) is None
    await hub.close_all()


def test_evidence_bounded_and_internal_snapshot_removed():
    data = dict(generation="g1", snapshotId="private", changes="文" * 8193, incomplete=True,
                activity=dict(windowId=12, sources=["focus"], private="hidden"))
    assert observation_cua(data, 12) == dict(generation="g1", changes="文" * 8192, truncated=True,
                                            incomplete=True, activity=dict(windowId=12, sources=["focus"]))
    assert observation_cua(data, 13) is None
    for sources in (None, [""], ["x" * 81], ["focus"] * 33):
        assert observation_cua({**data, "activity": dict(windowId=12, sources=sources)}, 12) is None

@pytest.fixture
def bridge():
    """借用现有隔离应用夹具，模拟本机和已认证远端，不连接设备。"""
    from tests.test_product_api import ProductApiTests

    case = ProductApiTests()
    case.setUp()
    runtime = case.runtime
    session = SimpleNamespace(voice_session_id="fixture", dsh_session_id="dsh", epoch=2,
                              activation_id="active", prepare_callback_binding=AsyncMock())
    hub = runtime.dsh.bridge_hub
    hub.register(session)
    runtime.execute_device_task = AsyncMock()
    runtime.history.screen_capture = SimpleNamespace(config=SimpleNamespace(enabled=True), available_for=lambda _: True)

    async def post(method, device, **fields):
        body = dict(protocol_version="2.0", request_id="fixture-call", voice_session_id="fixture",
                    dsh_session_id="dsh", epoch=2, context_revision=1, activation_id="active", device_id=device)
        if method == "program.release":
            body.pop("device_id")
        return await case._request("POST", "/api/internal/dsh-bridge/device." + method,
                                   json={**body, **fields}, headers={"authorization": f"Bearer {hub._token}"})

    post.app = case.app
    try:
        yield runtime, session, post
    finally:
        hub.unregister(session)
        case.tearDown()


@pytest.mark.asyncio
async def test_actual_shared_mouse_admission_and_release(bridge, monkeypatch):
    from voice_terminal.session.pointer_intents import PointerIntents
    runtime, session, post = bridge
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    monkeypatch.setattr(runtime.devices, "_listening", lambda: True)
    lease = runtime.devices.select("client", runtime.devices.generation)
    assert runtime.devices.commit_switch(lease)
    session.execution_id = "active"
    intents = PointerIntents()
    proposals = SimpleNamespace(pointer_intents=intents, rows={}, _bound=lambda row: True)
    runtime.root_proposals = proposals
    runtime.execute_device_task.return_value = SimpleNamespace(request_id="fixture-call",device_id="client",
        operation="desktop.execute",status="succeeded",result={"generation":"g1","value":{"dispatched":True}})
    async def send(arguments):
        return await post("action","client",connection_generation=conn.connection_generation,
                          executor_generation=conn.executor_generation, operation="desktop.execute",
                          arguments=arguments,timeout_ms=1000)
    batch = _batch()
    batch["params"]["steps"].append({"method":"scroll","params":{
        "appHandle":"fixture-app","windowId":"17","x":1,"y":2,"deltaLinesY":1,"deltaLinesX":0}})
    denied = await send(batch)
    assert denied.status_code == 409 and denied.json()["code"] == "DEVICE_NOT_DISPATCHED"
    key, = intents.scopes
    assert key in denied.json()["detail"]
    proposals.create = lambda payload, seq: {"result":"accepted","proposal_id":"p"}
    intents.bind(key, session, runtime.devices, proposals, {"question":"滚动目标？"}, 1)
    proposals.rows["p"] = {"reply":None}
    assert (await send(batch)).status_code == 409
    runtime.execute_device_task.assert_not_awaited()
    proposals.rows["p"]["reply"] = "同意"
    assert (await send(batch)).status_code == 200
    runtime.execute_device_task.assert_awaited_once()

    steps = [{"method":name, "params":{"appHandle":"fixture-app","windowId":"17",
              "useSystemInput":True, **fields}} for name, fields in [
        ("toggleMouse", {"direction":"down","mouseButton":"left"}),
        ("mouseMove", {"x":10,"y":5}), ("mouseMove", {"x":25,"y":5}),
        ("toggleMouse", {"direction":"up","mouseButton":"left"})]]
    async def step(op, request_id, **args):
        return await post("action","client",connection_generation=conn.connection_generation,
                          executor_generation=conn.executor_generation, operation="desktop.execute",
                          arguments={"generation":"g1","owner":OWNER,**op},request_id=request_id,timeout_ms=1000,**args)
    async def result(**kwargs):
        return SimpleNamespace(request_id=kwargs["request_id"],device_id="client",operation="desktop.execute",
                               status="succeeded",result={"generation":"g1","value":{"dispatched":True}})
    runtime.execute_device_task.side_effect=result
    assert (await step({"method":"batch","params":{"steps":steps,"feedback":False}},"plan")).status_code==409
    key, = intents.gestures
    proposals.create=lambda payload,seq: {"result":"accepted","proposal_id":"gesture"}
    intents.bind(key,session,runtime.devices,proposals,{"question":"拖动滑块？"},2)
    proposals.rows["gesture"]={"reply":"同意"}
    assert (await step(steps[1],"wrong",pointer_intent=key)).status_code==409
    for i,op in enumerate(steps):
        assert (await step(op,f"move-{i}",pointer_intent=key)).status_code==200
    assert (await step(steps[0],"again",pointer_intent=key)).status_code==409
    assert runtime.execute_device_task.await_count==5

    for ending in ("early", "not_dispatched"):
        assert (await step({"method":"batch","params":{"steps":steps,"feedback":False}},ending)).status_code==409
        key, = intents.gestures
        intents.bind(key,session,runtime.devices,proposals,{"question":"拖动滑块？"},3)
        async def down(**kwargs):
            record=await result(**kwargs)
            record.result["value"]["dispatched"]=ending=="early"
            return record
        runtime.execute_device_task.side_effect=down
        assert (await step(steps[0],ending+"-down",pointer_intent=key)).status_code==200
        if ending=="early":
            up={**steps[-1],"params":{k:v for k,v in steps[-1]["params"].items() if k!="useSystemInput"}}
            assert (await step(up,"early-up")).status_code==200
        assert (await step(steps[1],ending+"-move",pointer_intent=key)).status_code==409


@pytest.mark.asyncio
async def test_queued_mouse_loses_exclusive_device_when_user_switches(bridge, monkeypatch):
    runtime, _, post = bridge
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    monkeypatch.setattr(runtime.devices, "_listening", lambda: True)
    changed = asyncio.Event()
    async def queued(**kwargs):
        stop = kwargs["batch_stop"]
        assert not stop.is_set()
        lease = runtime.devices.select("client", runtime.devices.generation)
        assert runtime.devices.commit_switch(lease)
        runtime.refresh_pointer_tasks()
        assert stop.is_set()
        changed.set()
        return SimpleNamespace(request_id="fixture-call",device_id="client",operation="desktop.execute",
                               status="failed",result={"dispatched":False})
    runtime.execute_device_task.side_effect = queued
    reply = await post("action","client",connection_generation=conn.connection_generation,
                       executor_generation=conn.executor_generation, operation="desktop.execute",
                       arguments=dict(method="scroll",params={"appHandle":"fixture-app","windowId":"17",
                           "x":1,"y":2,"deltaLinesY":1,"deltaLinesX":0},owner=OWNER,generation="g1"),timeout_ms=1000)
    assert changed.is_set() and reply.status_code == 409


@pytest.mark.asyncio
async def test_program_without_material_skips_cleanup_and_preserves_ticket_rollover(bridge, monkeypatch):
    """模拟无材料动作、票号先行淘汰和跨请求代次的历史轮换。"""
    import inspect
    from uuid import uuid4

    runtime, _, post = bridge
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY, "desktop_identity_v1"))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    endpoint = next(route.endpoint for route in post.app.routes
                    if getattr(route, "path", "") == "/api/internal/dsh-bridge/device.action")
    state = inspect.getclosurevars(endpoint).nonlocals
    history = inspect.getclosurevars(state["dsh_device_action_impl"]).nonlocals["program_requests"]
    cleanup = []
    def fail_close(**kwargs):
        cleanup.append(kwargs)
        raise OSError("模拟材料清理失败")

    def execute(**kwargs):
        return SimpleNamespace(request_id=kwargs["request_id"], device_id="client", operation="desktop.execute",
            status="succeeded", result=dict(generation="native-a", value={"released": True}))

    runtime.execute_device_task = AsyncMock(side_effect=execute)
    monkeypatch.setattr(runtime.device_file_transfer_store, "close", fail_close)
    for i in range(514):
        response = await post("action", "client", request_id=f"request-{i}",
            connection_generation=conn.connection_generation, executor_generation=conn.executor_generation,
            operation="desktop.execute", timeout_ms=1000,
            arguments=dict(owner="dsh:active:" + str(uuid4()), method="getCapabilities", params={}))
        assert response.status_code == 200, response.text
        assert response.json()["task"]["request_id"] == f"request-{i}"
        if i != 1:
            released = await post("program.release", None, release_ticket=response.json()["release_ticket"])
            assert released.status_code == 200, released.text
    assert state["program_action_locks"] == {}
    assert len(history) == 512
    assert "request-0" not in history and "request-2" not in history
    assert "request-1" in history and "request-513" in history
    assert cleanup == []


@pytest.mark.asyncio
async def test_remote_material_cleanup_failure_keeps_original_result(bridge, monkeypatch, caplog):
    runtime, _, post = bridge
    from voice_terminal.devices.file_transfer import device_file_transfer_id
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    transfer = device_file_transfer_id(conn, "fixture-call")
    proof = dict(format="desktop-execute-json-v1",generation="g1",transfer_id=transfer,
                 path=f"transfer:{transfer}",bytes=12,sha256="a"*64)
    runtime.execute_device_task.return_value = SimpleNamespace(request_id="fixture-call",device_id="client",
        operation="desktop.execute",status="succeeded",result=proof)
    cleanup = []
    def fail_close(**kwargs):
        cleanup.append(kwargs)
        raise OSError("模拟材料清理失败")
    monkeypatch.setattr(runtime.device_file_transfer_store, "close", fail_close)
    response = await post("action", "client", connection_generation=conn.connection_generation,
        executor_generation=conn.executor_generation,operation="desktop.execute",timeout_ms=1000,
        arguments=dict(owner=OWNER,method="screenshot",params={}))
    assert response.status_code == 200, response.text
    assert response.json()["task"]["status"] == "succeeded"
    assert response.json()["task"]["result"] == {**proof,"feedback_unavailable":True}
    assert len(cleanup) == 1 and cleanup[0]["transfer_id"] == transfer
    assert "远端电脑材料清理失败" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("native", [False, True])
async def test_mixed_versions_reject_old_client_before_observation_and_actions(bridge, native):
    runtime, _, post = bridge
    capabilities = ("desktop_control", CUA_CAPABILITY) if native else ("desktop_control",)
    runtime.devices.connect("client", capabilities=capabilities)
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    connection = runtime.devices.connection("client")
    execute = runtime.execute_device_task
    snapshot = dict(**WINDOW, foreground=True, treeHash="tree", shotHash="shot", elementCount=1)
    evidence = dict(generation="g1", activity=dict(windowId=12, sources=["focus"]), changes="变化", snapshotId="private")
    result = dict(snapshot=snapshot, elements=[{"name": "示例"}], pixels=[], cua=evidence)
    execute.return_value = SimpleNamespace(status="succeeded", result=result)
    observe = dict(window_id=12, max_elements=10, max_depth=4, include_pixels=False)
    response = await post("observe", "client", **observe)
    if native:
        assert response.status_code == 200 and "cua" in response.json(), response.text
        assert "showDiff" not in execute.await_args.kwargs["arguments"]
    else:
        assert response.status_code == 403 and "更新" in response.json()["detail"]
        execute.assert_not_awaited()
    execute.reset_mock()
    assert (await post("observe", "client", **observe, show_diff=1)).status_code == 422
    execute.assert_not_awaited()
    diff = await post("observe", "client", **observe, show_diff=True)
    if native:
        assert diff.status_code == 200, diff.text
        body = diff.json()
        assert body["elements"] == result["elements"] and body["snapshot"] == snapshot
        assert body["cua"]["changes"] == "变化" and "snapshotId" not in body["cua"]
        assert execute.await_args.kwargs["arguments"] == dict(target=dict(windowId=12), maxElements=10,
                                                             maxDepth=4, includePixels=False, showDiff=True)
        assert execute.await_args.kwargs["expected_connection"] == connection
        evidence["activity"]["windowId"] = 13
        full = (await post("observe", "client", **observe, show_diff=True)).json()
        assert "cua" not in full and full["elements"] == result["elements"]
    else:
        assert diff.status_code == 403
        execute.assert_not_awaited()
    execute.reset_mock()
    action = dict(connection_generation=connection.connection_generation, executor_generation=connection.executor_generation,
                  operation="desktop.execute", arguments=LAUNCH, timeout_ms=1000)
    for forbidden in ("cua.health", "cua.run"):
        assert (await post("action", "client", **{**action, "operation": forbidden})).status_code == 422
    assert (await post("action", "client", **{**action, "arguments": {**LAUNCH, "path": "x"}})).status_code == 422
    assert (await post("action", "client", **{**action, "executor_generation": 9999})).status_code == 409
    execute.assert_not_awaited()
    execute.return_value = SimpleNamespace(status="succeeded", request_id="fixture-call", device_id="client",
                                           operation="desktop.execute", result={"running": True})
    reply = await post("action", "client", **action)
    assert reply.status_code == (200 if native else 403), reply.text
    if native:
        assert execute.await_count == 1 and execute.await_args.kwargs["expected_connection"] == connection
    else:
        execute.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["getApp", "getCapabilities", "releaseHeldInputs"])
@pytest.mark.parametrize("ready", [False, True])
async def test_local_action_does_not_wait_for_health_probe(bridge, method, ready):
    runtime, session, post = bridge
    connection = runtime.devices.connection("server")
    send = AsyncMock(side_effect=TimeoutError)
    runtime._local_desktop_transport = LocalDesktopHelperTransport(send) if ready else None
    execute = runtime.execute_device_task
    execute.return_value = SimpleNamespace(status="succeeded", request_id="fixture-call", device_id="server",
                                           operation="desktop.execute", result={"running": True})
    response = await post("action", "server", connection_generation=connection.connection_generation,
                          executor_generation=connection.executor_generation, operation="desktop.execute",
                          arguments={**LAUNCH, "method":method}, timeout_ms=1000)
    assert response.status_code == (200 if ready else 503), response.text
    send.assert_not_awaited()
    if ready:
        assert execute.await_args.kwargs["expected_connection"] == connection
    else:
        assert response.json()["code"] == "DEVICE_NOT_DISPATCHED"
        execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_local_uncertain_dispatch_is_persisted_without_retry(tmp_path):
    _, _, router, _ = _runtime(tmp_path)

    async def send(request_id, *_):
        return dict(protocol_version=1, request_id=request_id, ok=False, outcome_unknown=True)

    calls = AsyncMock(side_effect=send)
    await router.attach_transport("server", LocalDesktopHelperTransport(calls))
    args = dict(request_id="local-once", device_id="server", operation="desktop.execute", arguments=LAUNCH)
    with pytest.raises(DeviceOutcomeUnknown):
        await router.execute(**args)
    assert (await router.execute(**args)).status == "unknown" and calls.await_count == 1

@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["desktop.execute", "tree", "readText", "readTable"])
async def test_unnegotiated_operation_is_rejected_before_journal_acceptance(tmp_path, operation):
    _, journal, router, hub = _runtime(tmp_path)
    old = await hub.open("fixture", ["desktop_control"])
    try:
        with pytest.raises(DeviceUnavailable, match="未派发"):
            await router.execute(request_id="not-sent", device_id="fixture", operation=operation,
                                 arguments={}, expected_connection=old)
        assert journal.get("not-sent") is None
        assert await router.query(request_id="not-sent", device_id="fixture") is None
    finally:
        await hub.close_all()


@pytest.mark.asyncio
async def test_probe_refresh_preserves_only_unexpired_same_generation_evidence(monkeypatch):
    now = [0.0]
    monkeypatch.setattr("voice_terminal.devices.desktop_transport.monotonic", lambda: now[0])
    unblock = asyncio.Event()

    async def send(request_id, *_):
        if now[0] > 0:
            await unblock.wait()
            raise TimeoutError
        return _healthy(request_id)

    connection = _connection()
    local = LocalDesktopHelperTransport(send)
    assert await local.probe_cua(connection)
    now[0] = 25
    refresh = local.probe_cua(connection)
    assert not refresh.done() and local.cua_ready(connection)
    assert local.probe_cua(connection) is refresh
    assert not local.cua_ready(_connection(2))
    now[0] = 30
    assert not local.cua_ready(connection)
    unblock.set()
    assert not await refresh
    assert not local.cua_ready(connection)


@pytest.mark.asyncio
async def test_retired_observation_expiry_field_is_rejected(bridge):
    runtime, _, post = bridge
    connection = runtime.devices.connection("server")
    response = await post("action", "server", connection_generation=connection.connection_generation,
                          executor_generation=connection.executor_generation, operation="desktop.execute",
                          arguments=_batch(), observation_expires_ms=1, timeout_ms=30000)
    assert response.status_code == 422 and response.json()["code"] == "DEVICE_NOT_DISPATCHED"
    runtime.execute_device_task.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("local", [True, False])
async def test_batch_unknown_preserves_prefix_without_replaying(tmp_path, local):
    _, journal, router, hub = _runtime(tmp_path)
    evidence = {"generation":"g1", "code":"DESKTOP_OUTCOME_UNKNOWN", "evidence":{"status":"unknown", "total_steps":3,
        "completed_steps":[{"index":0,"status":"succeeded","dispatched":True,"result":{"delivered":"posted"}},
                           {"index":1,"status":"unknown","dispatched":True,"code":"NATIVE_REPLY_LOST"}]}}
    device = "server" if local else "fixture"
    args = dict(request_id="partial", device_id=device, operation="desktop.execute", arguments=_batch(3))
    if local:
        calls = AsyncMock(return_value=dict(protocol_version=1, request_id="partial", ok=False,
                                           outcome_unknown=True, error=evidence))
        await router.attach_transport(device, LocalDesktopHelperTransport(calls))
    else:
        conn = await hub.open(device, ["desktop_control", CUA_CAPABILITY])
        identity = (device, conn.connection_generation, conn.executor_generation)
    running = asyncio.create_task(router.execute(**args))
    if not local:
        task = await hub.poll(*identity)
        await hub.complete(device_id=device, connection_generation=identity[1], executor_generation=identity[2],
                           task_id=task.task_id, sequence=task.sequence, core_session_id=task.core_session_id,
                           succeeded=False, result=evidence)
    with pytest.raises(DeviceOutcomeUnknown):
        await running
    for record in [journal.get("partial"), await router.query(request_id="partial", device_id=device),
                   await router.execute(**args)]:
        assert record.status == "unknown" and record.result == evidence
    if local:
        assert calls.await_count == 1
    else:
        assert await hub.poll(*identity, wait_ms=0) is None
    await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("transition", ["legacy", "settled", "new-evaluation", "revoked"])
async def test_activation_change_during_execution_does_not_replay_original_batch(bridge, transition):
    runtime, session, post = bridge
    if transition != "legacy":
        session.execution_id = session.activation_id
    connection = runtime.devices.connection("server")
    entered, release = asyncio.Event(), asyncio.Event()

    async def execute(**kwargs):
        assert kwargs["expected_connection"] == connection
        entered.set()
        await release.wait()
        return SimpleNamespace(status="succeeded", request_id="fixture-call", device_id="server",
                               operation="desktop.execute", result={"running": True})

    send = AsyncMock(side_effect=TimeoutError)
    runtime._local_desktop_transport = LocalDesktopHelperTransport(send)
    runtime.execute_device_task = AsyncMock(side_effect=execute)
    action = asyncio.create_task(post("action", "server", connection_generation=connection.connection_generation,
        executor_generation=connection.executor_generation, operation="desktop.execute",
        arguments=_batch(), timeout_ms=30000))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        session.activation_id = None if transition == "settled" else "stopped"
        if transition == "revoked":
            session.execution_id = "after-cancel"
    finally:
        release.set()
    response = await action
    if transition in {"settled", "new-evaluation"}:
        assert response.status_code == 200, response.text
        assert response.json()["task"]["request_id"] == "fixture-call"
        assert response.json()["task"]["device_id"] == "server"
    else:
        assert response.status_code == 409
        assert "根执行范围已结束" in response.json()["detail"]
    runtime.execute_device_task.assert_awaited_once()
    send.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("reconnect", [False, True])
async def test_late_unknown_batch_keeps_confirmed_evidence_only_for_original_identity(tmp_path, reconnect):
    from voice_terminal.server.websocket import SessionRuntime
    from voice_terminal.devices.router import DeviceUnavailable
    registry, journal, router, hub = _runtime(tmp_path)
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    args = dict(request_id="late-partial", device_id="fixture", operation="desktop.execute",
                arguments=_batch(3), timeout_seconds=.1)
    running = asyncio.create_task(router.execute(**args))
    identity = ("fixture", conn.connection_generation, conn.executor_generation)
    task = await hub.poll(*identity, wait_ms=2000)
    assert task is not None
    with pytest.raises(DeviceOutcomeUnknown):
        await running
    assert journal.get(task.task_id).status == "unknown" and journal.get(task.task_id).result is None
    evidence = {"code": "DESKTOP_OUTCOME_UNKNOWN", "total_steps": 3, "completed_count": 1,
                "completed_steps": [{"index": 0, "ok": True, "result": {"delivered": "posted"}},
                                    {"index": 1, "ok": False, "unknown": True}]}
    receipt = dict(device_id=task.device_id, connection_generation=conn.connection_generation,
                   executor_generation=conn.executor_generation, task_id=task.task_id, sequence=task.sequence,
                   core_session_id=task.core_session_id, succeeded=False, result=evidence)
    if reconnect:
        await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
        runtime = SimpleNamespace(devices=registry, device_router=router, device_task_journal=journal)
        async def recover(**patch):
            return await SessionRuntime.reconcile_remote_device_task_receipt(runtime, **{**receipt, **patch})
        with pytest.raises(DeviceUnavailable):
            await recover(sequence=task.sequence + 1)
        assert await recover() == "reconciled"
        assert await recover() == "reconciled"
        with pytest.raises(DeviceUnavailable):
            await recover(result={**evidence, "completed_count": 0})
    else:
        assert await hub.complete(**receipt) == "accepted"
    assert journal.get(task.task_id).status == "unknown" and journal.get(task.task_id).result == evidence
    again = await router.execute(**args)
    assert again.status == "unknown" and again.result == evidence
    await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("local", [True, False])
async def test_batch_revoke_after_claim_waits_for_original_receipt(tmp_path, local):
    from tests.legacy_approvals import DshApprovalPolicy
    _, journal, router, hub = _runtime(tmp_path)
    device = "server" if local else "fixture"
    policy = DshApprovalPolicy()
    stop = policy.dispatch_guard(device, {"window_control"})
    started, cancelled, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()
    evidence = {"total_steps": 3, "completed_count": 1, "completed_steps": [
        {"index": 0, "ok": True, "result": {"dispatched": True}},
        {"index": 1, "ok": False, "executed": False, "error": {"code": "BATCH_CANCELLED"}}]}
    calls = []

    async def send(request_id, operation, arguments, timeout, connection, executor):
        calls.append(operation)
        if operation == "desktop.cancel":
            assert arguments == {"task_id": "active"} and request_id != "active"
            cancelled.set()
            return {"ok": True, "request_id": request_id, "protocol_version": 1}
        started.set()
        await finish.wait()
        return {"ok": False, "request_id": request_id, "protocol_version": 1, "error": evidence}

    if local:
        await router.attach_transport(device, LocalDesktopHelperTransport(send))
    else:
        conn = await hub.open(device, ["desktop_control", CUA_CAPABILITY])
        identity = (device, conn.connection_generation, conn.executor_generation)
    args = dict(request_id="active", device_id=device, operation="desktop.execute", arguments=_batch(3))
    running = asyncio.create_task(router.execute(**args, batch_stop=stop))
    if local:
        await asyncio.wait_for(started.wait(), 2)
    else:
        task = await hub.poll(*identity)
    with policy.revoking(device, "process_control"):
        assert not stop.is_set()
    with policy.revoking(device, "window_control"):
        assert stop.is_set()
    if local:
        await asyncio.wait_for(cancelled.wait(), 2)
        assert calls == ["desktop.execute", "desktop.cancel"]
    else:
        signal = await hub.poll(*identity)
        assert signal.operation == "desktop.cancel" and signal.arguments == {}
        assert (signal.task_id, signal.sequence, signal.core_session_id) == (task.task_id, task.sequence, task.core_session_id)
    assert not running.done() and journal.get("active").status == "running"
    if local:
        finish.set()
    else:
        await hub.complete(device_id=device, connection_generation=identity[1], executor_generation=identity[2],
                           task_id=task.task_id, sequence=task.sequence, core_session_id=task.core_session_id,
                           succeeded=False, result=evidence)
    record = await running
    assert record.status == "failed" and record.result == evidence
    assert await router.execute(**args) == record
    if not local:
        assert await hub.poll(*identity, wait_ms=0) is None
    await hub.close_all()


@pytest.mark.asyncio
async def test_unclaimed_batch_removed_when_activation_ends(tmp_path):
    from tests.legacy_approvals import DshApprovalPolicy
    from voice_terminal.dsh.bridge import DshShadowAgentSession
    _, _, router, hub = _runtime(tmp_path)
    session = object.__new__(DshShadowAgentSession)
    session._activation_id = "original"
    session._ended_evaluations = {}
    session.approvals = DshApprovalPolicy()
    stop = session.approvals.dispatch_guard("fixture", {"window_control"})
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    running = asyncio.create_task(router.execute(request_id="queued", device_id="fixture",
        operation="desktop.execute", arguments=_batch(), batch_stop=stop))
    async with asyncio.timeout(3):
        while not hub._sessions["fixture"].queue:
            await asyncio.sleep(.005)
        session.activation_id = "original"
        assert not stop.is_set()
        session.activation_id = None
        result = await running
    assert result.result["evidence"]["completed_steps"][0]["dispatched"] is False
    assert result.result["generation"] == "g1" and result.result["evidence"]["total_steps"] == 1
    assert result.result["evidence"]["completed_steps"][0]["code"] == "BATCH_CANCELLED"
    assert await hub.poll("fixture", conn.connection_generation, conn.executor_generation, 0) is None
    await hub.close_all()


@pytest.mark.asyncio
async def test_unknown_batch_must_persist_before_acknowledgement(tmp_path, monkeypatch):
    _, journal, router, hub = _runtime(tmp_path)
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    running = asyncio.create_task(router.execute(request_id="evidence", device_id="fixture",
        operation="desktop.execute", arguments=_batch()))
    task = await hub.poll("fixture", conn.connection_generation, conn.executor_generation)
    fields = dict(device_id="fixture", connection_generation=conn.connection_generation,
                  executor_generation=conn.executor_generation, task_id=task.task_id, sequence=task.sequence,
                  core_session_id=task.core_session_id, succeeded=False, result={"code": "DESKTOP_OUTCOME_UNKNOWN",
                  "total_steps": 1, "completed_count": 0, "completed_steps": [{"index": 0, "ok": False, "unknown": True}]})
    with monkeypatch.context() as patch:
        patch.setattr(journal, "retain_unknown_batch", lambda *_: False)
        with pytest.raises(DeviceUnavailable):
            await hub.complete(**fields)
        assert not running.done()
    assert await hub.complete(**fields) == "accepted"
    with pytest.raises(DeviceOutcomeUnknown):
        await running
    assert journal.get(task.task_id).result == fields["result"]
    assert await hub.complete(**fields) == "already_completed"
    await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("late_receipt", [False, True])
async def test_callback_disconnect_signals_only_original_batch(bridge, monkeypatch, late_receipt):
    from starlette.requests import Request
    from tests.legacy_approvals import DshApprovalPolicy
    runtime, session, post = bridge
    session.approvals = DshApprovalPolicy()
    unrelated = session.approvals.dispatch_guard("client", {"window_control"})
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    entered = asyncio.Event()

    async def disconnect():
        await entered.wait()
        return {"type": "http.disconnect"}

    async def execute(**kwargs):
        if kwargs["arguments"]["method"] == "releaseProgram":
            assert late_receipt and kwargs["arguments"]["owner"] == _batch()["owner"]
            return SimpleNamespace(status="succeeded", result={"generation": "g1", "value": {"released": True}})
        entered.set()
        await asyncio.wait_for(kwargs["batch_stop"].wait(), 2)
        return SimpleNamespace(request_id=kwargs["request_id"], device_id="client", operation="desktop.execute",
                               status="failed", result={"completed_count": 0, **({"generation": "g1"} if late_receipt else {})})

    runtime.execute_device_task.side_effect = execute
    monkeypatch.setattr(Request, "receive", property(lambda self: disconnect))
    response = await post("action", "client", connection_generation=conn.connection_generation,
                          executor_generation=conn.executor_generation, operation="desktop.execute",
                          arguments=_batch(), timeout_ms=30000)
    assert response.status_code == 409 and not unrelated.is_set()
    assert runtime.execute_device_task.await_count == (2 if late_receipt else 1)


@pytest.mark.asyncio
async def test_readiness_disconnect_keeps_original_program_available(bridge, monkeypatch):
    """就绪探测迟到和普通动作的释放相互独立，正常释放仍可复用原票号。"""
    import inspect
    from uuid import uuid4
    from starlette.requests import Request

    runtime, _, post = bridge
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    owner = "dsh:active:" + str(uuid4())
    entered = asyncio.Event()
    disconnected = asyncio.Event()
    calls = []
    recorded = {}
    retired = False

    async def disconnect():
        await entered.wait()
        disconnected.set()
        return {"type": "http.disconnect"}

    async def execute(**kwargs):
        nonlocal retired
        args = kwargs["arguments"]
        method, request_id = args["method"], kwargs["request_id"]
        calls.append(method)
        assert args["owner"] == owner and kwargs["expected_connection"] == conn
        assert not retired, "原程序已被注销，后续动作不能继续"
        if method == "programReady":
            assert "batch_stop" not in kwargs, "就绪查询断开不能取消共享原生连接"
            if request_id == "probe-disconnect":
                entered.set()
                await asyncio.wait_for(disconnected.wait(), 2)
            value = "ready"
        elif method == "releaseProgram":
            assert args["generation"] == "native-a"
            retired = True
            value = {"released": True}
        else:
            value = {"dispatched": True}
        result = dict(generation="native-a", value=value)
        recorded[request_id] = SimpleNamespace(request_id=request_id, device_id="client", operation="desktop.execute",
                                               status="succeeded", result=result)
        return recorded[request_id]

    runtime.execute_device_task = AsyncMock(side_effect=execute)
    runtime.query_device_task = AsyncMock(side_effect=lambda request_id, device_id: recorded.get(request_id))
    target = dict(connection_generation=conn.connection_generation, executor_generation=conn.executor_generation,
                  operation="desktop.execute", timeout_ms=1000)
    action = dict(owner=owner, method="pressKey", params=dict(appHandle="a", windowId="1", key="F5"))
    response = await post("action", "client", request_id="refresh", arguments=action, **target)
    assert response.status_code == 200, response.text
    ticket = response.json()["release_ticket"]

    probe = dict(owner=owner, generation="native-a", method="programReady",
                 params=dict(ticket="a" * 32, kind="edit", title=""))
    response = await post("action", "client", request_id="probe-ready", arguments=probe, **target)
    assert response.status_code == 200 and response.json()["task"]["result"]["value"] == "ready"
    assert "release_ticket" not in response.json()

    with monkeypatch.context() as patch:
        patch.setattr(Request, "receive", property(lambda self: disconnect))
        response = await post("action", "client", request_id="probe-disconnect", arguments=probe, **target)
    assert response.status_code == 409 and not retired
    assert calls == ["pressKey", "programReady", "programReady"]

    repeated = await post("action", "client", request_id="probe-disconnect", arguments=probe, **target)
    assert repeated.status_code == 200 and repeated.json()["task"]["result"]["value"] == "ready"
    assert "release_ticket" not in repeated.json()
    conflict = await post("action", "client", request_id="probe-disconnect", **target,
                          arguments={**probe, "params": {**probe["params"], "kind": "read"}})
    assert conflict.status_code == 409

    endpoint = next(route.endpoint for route in post.app.routes
                    if getattr(route, "path", "") == "/api/internal/dsh-bridge/device.action")
    state = inspect.getclosurevars(inspect.getclosurevars(endpoint).nonlocals["dsh_device_action_impl"]).nonlocals
    assert set(state["program_releases"]) == {ticket}
    assert state["program_requests"]["probe-ready"]["released"] is True
    assert state["program_requests"]["probe-disconnect"]["released"] is True
    assert not state["program_requests"]["refresh"].get("released")
    cleanup = await post("program.release", None, operation_request_id="probe-disconnect")
    assert cleanup.status_code == 200 and not retired

    action = dict(owner=owner, generation="native-a", method="typeText",
                  params=dict(appHandle="a", windowId="1", text="继续输入"))
    response = await post("action", "client", request_id="input", arguments=action, **target)
    assert response.status_code == 200 and response.json()["release_ticket"] == ticket
    repeated = await post("action", "client", request_id="input", arguments=action, **target)
    assert repeated.status_code == 200
    released = await post("program.release", None, release_ticket=ticket)
    assert released.status_code == 200 and retired
    assert (await post("program.release", None, release_ticket=ticket)).json()["result"] == "released"
    assert calls == ["pressKey", "programReady", "programReady", "typeText", "releaseProgram"]


@pytest.mark.asyncio
@pytest.mark.parametrize("end", ["timeout", "disconnect", "replace"])
async def test_unclaimed_remote_batch_never_becomes_unknown(tmp_path, end):
    _, journal, router, hub = _runtime(tmp_path)
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    running = asyncio.create_task(router.execute(request_id="unclaimed", device_id="fixture",
        operation="desktop.execute", arguments=_batch(2), timeout_seconds=.2 if end == "timeout" else 5))
    async with asyncio.timeout(3):
        while not hub._sessions["fixture"].queue:
            await asyncio.sleep(.005)
        if end == "disconnect":
            await hub.close("fixture", conn.connection_generation)
        elif end == "replace":
            await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
        result = await running
    assert result.status == "failed" and result.result["evidence"]["completed_steps"][0]["dispatched"] is False
    assert result.result["generation"] == "g1" and result.result["evidence"]["total_steps"] == 2
    assert journal.get("unclaimed") == result
    await hub.close_all()


@pytest.mark.asyncio
async def test_local_timeout_still_collects_original_batch(tmp_path):
    _, journal, router, _ = _runtime(tmp_path)
    release = asyncio.Event()
    calls = []
    evidence = {"completed_count": 1, "total_steps": 2, "completed_steps": [
        {"index": 0, "ok": True, "result": {"dispatched": True}},
        {"index": 1, "ok": False, "executed": False, "error": {"code": "BATCH_CANCELLED"}}]}

    async def send(request_id, operation, arguments, timeout, connection, executor):
        calls.append(operation)
        if operation == "desktop.execute":
            await release.wait()
            return {"ok": False, "request_id": request_id, "protocol_version": 1, "error": evidence}
        return {"ok": True, "request_id": request_id, "protocol_version": 1}

    await router.attach_transport("server", LocalDesktopHelperTransport(send))
    with pytest.raises(DeviceOutcomeUnknown):
        await router.execute(request_id="late-local", device_id="server", operation="desktop.execute",
                             arguments=_batch(2), timeout_seconds=.1)
    assert journal.get("late-local").status == "unknown"
    release.set()
    async with asyncio.timeout(2):
        while journal.get("late-local").status == "unknown":
            await asyncio.sleep(.01)
    settled = await router.query(request_id="late-local", device_id="server")
    assert settled.status == "failed" and settled.result == evidence
    assert calls == ["desktop.execute", "desktop.cancel"]


@pytest.mark.asyncio
@pytest.mark.parametrize("uncertain", [False, True])
async def test_large_multilingual_batch_receipt_retries_failed_persistence(tmp_path, monkeypatch, uncertain):
    _, journal, router, hub = _runtime(tmp_path)
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    running = asyncio.create_task(router.execute(request_id="many", device_id="fixture",
        operation="desktop.execute", arguments=_batch(32), timeout_seconds=.15))
    task = await hub.poll("fixture", conn.connection_generation, conn.executor_generation)
    with pytest.raises(DeviceOutcomeUnknown):
        await running
    rows = [{"index": 0, "ok": True, "result": {"dispatched": True}}]
    rows.extend({"index": i, "ok": True, "result": {"condition": "read", "value": "读" * 2048}} for i in range(1, 31))
    rows.append({"index": 31, "ok": False, **({"unknown": True} if uncertain else {"executed": False})})
    evidence = {"total_steps": 32, "completed_count": 31, "completed_steps": rows}
    if uncertain:
        evidence["code"] = "DESKTOP_OUTCOME_UNKNOWN"
    receipt = dict(device_id="fixture", connection_generation=conn.connection_generation,
                   executor_generation=conn.executor_generation, task_id=task.task_id, sequence=task.sequence,
                   core_session_id=task.core_session_id, succeeded=False, result=evidence)
    with monkeypatch.context() as patch:
        def fail(*args, **kwargs):
            raise OSError("模拟写盘失败")
        patch.setattr(journal, "retain_unknown_batch" if uncertain else "resolve_unknown", fail)
        with pytest.raises(OSError):
            await hub.complete(**receipt)
        assert journal.get("many").result is None
    assert await hub.complete(**receipt) == "accepted"
    assert await hub.complete(**receipt) == "already_completed"
    settled = journal.get("many")
    assert settled.status == ("unknown" if uncertain else "failed")
    assert settled.result == evidence
    await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [False, True])
async def test_batch_feedback_respects_capture_setting(bridge, enabled):
    runtime, _, post = bridge
    runtime.history.screen_capture.config.enabled = enabled
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    runtime.execute_device_task.return_value = SimpleNamespace(
        request_id="fixture", device_id="client", operation="desktop.execute", status="succeeded", result={})
    response = await post("action", "client", connection_generation=conn.connection_generation,
                          executor_generation=conn.executor_generation, operation="desktop.execute",
                          arguments=_batch(feedback=True), timeout_ms=30000)
    assert response.status_code == 200
    sent = runtime.execute_device_task.await_args.kwargs["arguments"]
    assert sent == _batch(feedback=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["结束", "新激活", "会话换代", "语音换号", "伪造", "连接换代", "原生换代", "未知重试", "失败重试", "持续未知", "原请求对账", "核心降权", "首次原生失败", "未送达取消", "未派发拒绝"])
async def test_program_release_ticket_pins_original_owner_after_lifecycle_changes(bridge, mode):
    from uuid import uuid4
    runtime, session, post = bridge
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY, "desktop_identity_v1"))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    owner = "dsh:active:" + str(uuid4())
    calls = []
    release_attempts = 0
    recorded = {}
    queried = []

    async def query(request_id, device_id):
        queried.append(request_id)
        assert device_id == "client"
        return recorded.get(request_id)

    async def execute(**kwargs):
        nonlocal release_attempts
        if mode == "未送达取消":
            runtime.device_router.journal.begin(request_id=kwargs["request_id"], device_id=kwargs["device_id"],
                operation=kwargs["operation"], arguments=kwargs["arguments"], run_id=runtime.device_router.run_id)
        calls.append(kwargs)
        if kwargs["request_id"] in recorded:
            return recorded[kwargs["request_id"]]
        assert kwargs["expected_connection"] == conn
        args = kwargs["arguments"]
        if kwargs["operation"] == "desktop.permission":
            assert mode == "核心降权" and args == {"action": "release"}
            return SimpleNamespace(status="succeeded", result={"state": "standard"})
        assert args["owner"] == owner
        if args["method"] == "releaseProgram":
            release_attempts += 1
            assert args == dict(method="releaseProgram", params={}, owner=owner, generation="native-a")
            if mode in {"未知重试", "持续未知"} and release_attempts == 1:
                recorded[kwargs["request_id"]] = SimpleNamespace(status="succeeded" if mode == "未知重试" else "unknown",
                    result=dict(generation="native-a", value={"released": True}) if mode == "未知重试" else None)
                raise TimeoutError("模拟释放回执丢失")
            if mode == "失败重试" and release_attempts == 1:
                recorded[kwargs["request_id"]] = SimpleNamespace(status="failed", result={"code": "TEMPORARY"})
                return recorded[kwargs["request_id"]]
            if mode == "原生换代":
                return SimpleNamespace(status="failed", result={"code": "STALE_GENERATION"})
            result = dict(generation="native-a", value={"released": True})
        else:
            assert args["method"] == "getCapabilities"
            result = dict(generation="native-a", value={"accessibility": True})
        if mode == "首次原生失败" and args["method"] == "getCapabilities":
            result = dict(generation="native-a", code="AMBIGUOUS_APP", outcome_unknown=False)
        record = SimpleNamespace(status="failed" if mode == "首次原生失败" and args["method"] == "getCapabilities" else "succeeded",
                               request_id=kwargs["request_id"], device_id="client", operation="desktop.execute", result=result)
        recorded[kwargs["request_id"]] = record
        return record

    runtime.query_device_task = query
    runtime.execute_device_task = execute
    action = dict(connection_generation=conn.connection_generation, executor_generation=conn.executor_generation,
                  operation="desktop.execute", arguments=dict(owner=owner, method="getCapabilities", params={}), timeout_ms=1000)
    if mode == "未送达取消":
        cleanup = await post("program.release", None, operation_request_id="fixture-call")
        assert cleanup.status_code == 200 and cleanup.json()["result"] == "released", cleanup.text
        response = await post("action", "client", **action)
        assert response.status_code == 409 and response.json()["code"] == "DEVICE_NOT_DISPATCHED"
        assert calls == [], "迟到原请求必须保持未派发"
        return
    if mode == "未派发拒绝":
        await runtime.device_router.disconnect("client", conn.connection_generation)
        response = await post("action", "client", **action)
        assert response.status_code == 503 and response.json()["code"] == "DEVICE_NOT_DISPATCHED", response.text
        assert calls == []
        return
    response = await post("action", "client", **action)
    assert response.status_code == 200, response.text
    ticket = response.json()["release_ticket"]
    if mode == "核心降权":
        previous_session = runtime.shadow_session
        session.approvals = SimpleNamespace(privilege_dispatch=lambda _: None)
        runtime.shadow_session = session
        try:
            result = await post("permission", "client", action="release_elevation",
                                connection_generation=conn.connection_generation, executor_generation=conn.executor_generation)
        finally:
            runtime.shadow_session = previous_session
        assert result.status_code == 410 and "重启" in result.json()["detail"], result.text
        assert [call["arguments"].get("method") or call["operation"] for call in calls] == ["getCapabilities"]
    if mode == "结束": session.activation_id = None
    if mode == "新激活": session.activation_id = "next"
    if mode == "会话换代": session.epoch += 1
    if mode == "语音换号":
        runtime.dsh.bridge_hub.unregister(session)
        session.voice_session_id = "next-voice"
        runtime.dsh.bridge_hub.register(session)
    if mode == "连接换代": runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    if mode == "伪造":
        assert (await post("program.release", None, release_ticket="fake")).status_code == 403
        assert (await post("program.release", None, release_ticket=ticket, epoch=999)).status_code == 403
        assert (await post("program.release", None, release_ticket=ticket, arguments={})).status_code == 422
        assert len(calls) == 1
    fields = {"operation_request_id": "fixture-call"} if mode == "原请求对账" else {"release_ticket": ticket}
    released = await post("program.release", None, **fields)
    if mode in {"未知重试", "持续未知", "失败重试"}:
        assert released.status_code == (409 if mode == "失败重试" else 503)
        first_id = calls[-1]["request_id"]
        released = await post("program.release", None, **fields)
        assert queried[-1] == first_id, "先按原释放任务查证，不能重派业务操作"
        if mode == "失败重试":
            assert calls[-1]["request_id"] != first_id and release_attempts == 2
        else:
            assert release_attempts == 1
        if mode == "持续未知":
            assert released.status_code == 503
            return
    if mode in ("连接换代", "原生换代"):
        assert released.status_code == 409
        assert len(calls) == (1 if mode == "连接换代" else 2)
        return
    assert released.status_code == 200 and released.json()["result"] == "released", released.text
    dispatched = len(calls)
    assert (await post("program.release", None, release_ticket=ticket)).json()["result"] == "released"
    assert len(calls) == dispatched, "重复释放必须只复用已确认的回执"


def test_unadmitted_program_cancellation_is_durable_and_atomic_with_admission(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from voice_terminal.devices.task_journal import DeviceTaskJournal, ProgramRequestCancelled, TaskConflict
    path = tmp_path / "program-tasks.sqlite"
    journal = DeviceTaskJournal(path)
    identity = dict(voice_session_id="voice", dsh_session_id="root", epoch=1, activation_id="old")
    def admit(request_id):
        try:
            _, created = journal.begin(request_id=request_id, device_id="remote", operation="desktop.execute",
                                       arguments={"owner": "root:old:unique"}, run_id="run")
            return created
        except ProgramRequestCancelled:
            return False
    assert journal.cancel_unadmitted_program("before-arrival", identity)
    assert not admit("before-arrival")
    recovered = DeviceTaskJournal(path)
    with pytest.raises(ProgramRequestCancelled):
        recovered.begin(request_id="before-arrival", device_id="remote", operation="desktop.execute", arguments={}, run_id="new-run")
    with pytest.raises(TaskConflict):
        recovered.cancel_unadmitted_program("before-arrival", {**identity, "epoch": 2})
    # 不设进程内512条上限；有界作业准入与持久身份台账分开，重启后仍拒绝旧请求。
    for i in range(520):
        assert journal.cancel_unadmitted_program("retired-" + str(i), identity)
    with ThreadPoolExecutor(max_workers=2) as executor:
        for i in range(20):
            barrier = Barrier(2)
            request_id = "race-" + str(i)
            def cancel():
                barrier.wait()
                return journal.cancel_unadmitted_program(request_id, identity)
            def start():
                barrier.wait()
                return admit(request_id)
            cancellation = executor.submit(cancel)
            admission = executor.submit(start)
            assert cancellation.result() != admission.result(), "同一事务边界只能出现取消或准入其中一种结果"


@pytest.mark.asyncio
@pytest.mark.parametrize("remote", [False, True])
async def test_program_unknown_preserves_native_generation_and_never_redispatches(tmp_path, remote):
    _, journal, router, hub = _runtime(tmp_path)
    evidence = dict(code="DESKTOP_OUTCOME_UNKNOWN", generation="native-a", native_code="TIMEOUT", outcome_unknown=True)
    args = dict(request_id="program-unknown", device_id="fixture" if remote else "server",
                operation="desktop.execute", arguments=dict(owner="isolated", method="invoke", params={}))
    calls = AsyncMock(return_value=dict(protocol_version=1, request_id=args["request_id"], ok=False,
                                       outcome_unknown=True, error=evidence))
    try:
        if remote:
            connection = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
            pending = asyncio.create_task(router.execute(**args))
            task = await hub.poll("fixture", connection.connection_generation, connection.executor_generation)
            await hub.complete(device_id="fixture", connection_generation=connection.connection_generation,
                executor_generation=connection.executor_generation, task_id=task.task_id, sequence=task.sequence,
                core_session_id=task.core_session_id, succeeded=False, result=evidence)
        else:
            await router.attach_transport("server", LocalDesktopHelperTransport(calls))
            pending = router.execute(**args)
        with pytest.raises(DeviceOutcomeUnknown):
            await pending
        record = journal.get(args["request_id"])
        assert record.status == "unknown" and record.result == evidence
        assert (await router.execute(**args)).status == "unknown"
        if remote:
            assert await hub.poll("fixture", connection.connection_generation, connection.executor_generation, wait_ms=0) is None
        else:
            assert calls.await_count == 1
    finally:
        await hub.close_all()


@pytest.mark.asyncio
async def test_root_execution_survives_evaluations_and_releases_only_held_inputs(bridge):
    from uuid import uuid4
    runtime, session, post = bridge
    session.execution_id = "root-execution"
    conn = runtime.devices.connect("client", capabilities=("desktop_control", CUA_CAPABILITY))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    owner = f"dsh:root-execution:{uuid4()}"
    methods = []
    retired = False

    async def execute(**kwargs):
        nonlocal retired
        assert kwargs["expected_connection"] == conn
        arguments = kwargs["arguments"]
        method = arguments["method"]
        assert arguments["owner"] == owner
        methods.append(method)
        if method == "releaseProgram":
            retired = True
        else:
            assert not retired
        value = {"released": True} if method.startswith("releaseProgram") else {}
        return SimpleNamespace(status="succeeded", request_id=kwargs["request_id"], device_id="client",
                               operation="desktop.execute", result={"generation": "native", "value": value})

    runtime.execute_device_task = AsyncMock(side_effect=execute)
    target = dict(connection_generation=conn.connection_generation, executor_generation=conn.executor_generation,
                  operation="desktop.execute", timeout_ms=30000, activation_id=session.execution_id)
    first = await post("action", "client", request_id="first", arguments={"owner": owner, "method": "getCapabilities", "params": {}}, **target)
    assert first.status_code == 200
    ticket = first.json()["release_ticket"]
    session.activation_id = None
    held = await post("program.release", None, request_id="cleanup", activation_id="root-execution", release_ticket=ticket, held_only=True)
    assert held.status_code == 200 and not retired
    session.activation_id = "new-evaluation"
    second = await post("action", "client", request_id="second", arguments={"owner": owner, "method": "getCapabilities", "params": {}, "generation":"native"}, **target)
    assert second.status_code == 200 and second.json()["release_ticket"] == ticket
    session.execution_id = "revoked-execution"
    stale = await post("action", "client", request_id="stale", arguments={"owner": owner, "method": "getCapabilities", "params": {}}, **target)
    assert stale.status_code == 409
    release = await post("program.release", None, request_id="cancel", activation_id="root-execution", release_ticket=ticket)
    assert release.status_code == 200 and retired
    assert methods == ["getCapabilities", "releaseProgramInputs", "getCapabilities", "releaseProgram"]


@pytest.mark.asyncio
@pytest.mark.parametrize("change_epoch", [False, True])
async def test_inflight_remote_command_cancel_preserves_original_execution_identity(bridge, change_epoch):
    runtime, session, post = bridge
    session.execution_id = "original-root"
    connection = runtime.devices.connect("client", capabilities=("execution_v1",))
    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=AsyncMock()))
    runtime.device_remote_sessions.execution_workspaces = lambda _: [{"workspace_id": "workspace"}]
    entered, completed = asyncio.Event(), asyncio.Event()
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs)
        assert kwargs["expected_connection"] == connection
        if kwargs["operation"] == "execution.run":
            entered.set()
            await completed.wait()
        else:
            assert kwargs["operation"] == "execution.cancel"
            assert kwargs["arguments"]["job_id"] == "original-command"
            completed.set()
        return SimpleNamespace(status="succeeded", request_id=kwargs["request_id"], device_id="client",
                               operation=kwargs["operation"], result={"cancelled": True})

    runtime.execute_device_task = AsyncMock(side_effect=execute)
    target = dict(connection_generation=connection.connection_generation, executor_generation=connection.executor_generation,
                  activation_id="original-root", workspace_id="workspace", workspace_scope_id="physical", allow_outside_write=False)
    command = asyncio.create_task(post("execution", "client", request_id="original-command", tool="pwsh",
                                       arguments={"command": "test"}, **target))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        session.execution_id = "later-root"
        if change_epoch:
            session.epoch += 1
        forged = await post("execution", "client", request_id="forged-cancel", tool="cancel",
                            arguments={"job_id": "original-command"}, **{**target,"workspace_scope_id":"other"})
        assert forged.status_code == 409
        assert len(calls) == 1
        stale = await post("execution", "client", request_id="later-command", tool="pwsh", arguments={"command": "test"}, **target)
        assert stale.status_code == 409
        settled = await post("execution", "client", request_id="original-cancel", tool="cancel",
                             arguments={"job_id": "original-command"}, **target)
        assert settled.status_code == 200
        assert (await command).status_code == 200
        assert [row["operation"] for row in calls] == ["execution.run", "execution.cancel"]
    finally:
        completed.set()
        await asyncio.gather(command, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("change_epoch", [False, True])
async def test_repeated_remote_command_preserves_original_cancel_and_output(bridge, change_epoch):
    from voice_terminal.devices.router import DeviceResponse

    runtime, session, post = bridge
    session.execution_id = "original-root"
    connection = runtime.devices.connect("client", capabilities=("execution_v1",))
    runtime.device_remote_sessions.execution_workspaces = lambda _: [{"workspace_id": "workspace"}]
    entered, completed = asyncio.Event(), asyncio.Event()
    calls = []

    async def send(request):
        calls.append(request.operation)
        if request.operation == "execution.run":
            entered.set()
            await completed.wait()
        else:
            assert request.operation == "execution.cancel"
            completed.set()
        return DeviceResponse(request.request_id, request.device_id, request.core_session_id, request.task_id,
                              request.connection_generation, request.executor_generation, True, {"ok": True})

    await runtime.device_router.attach_transport("client", SimpleNamespace(execute=send))
    runtime.execute_device_task = runtime.device_router.execute
    target = dict(connection_generation=connection.connection_generation, executor_generation=connection.executor_generation,
                  activation_id="original-root", workspace_id="workspace", workspace_scope_id="physical", allow_outside_write=False)

    def run(command="test"):
        return post("execution", "client", request_id="original-command", tool="pwsh", arguments={"command": command}, **target)

    command = asyncio.create_task(run())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        observers = runtime.device_remote_sessions._execution_observers
        original_queue = observers[("client", "original-command")]
        duplicate = await asyncio.wait_for(run(), 2)
        assert duplicate.status_code == 200 and duplicate.json()["task"]["status"] == "running"
        assert observers.get(("client", "original-command")) is original_queue
        conflicting = await run("different")
        assert conflicting.status_code == 409
        assert observers.get(("client", "original-command")) is original_queue
        original_queue.put_nowait({"phase": "output", "text": "原命令输出"})
        session.execution_id = "later-root"
        if change_epoch:
            session.epoch += 1
        cancel = await post("execution", "client", request_id="original-cancel", tool="cancel",
                            arguments={"job_id": "original-command"}, **target)
        assert cancel.status_code == 200
        response = await command
        assert response.status_code == 200 and "原命令输出" in response.text
        assert calls == ["execution.run", "execution.cancel"]
        assert ("client", "original-command") not in observers
    finally:
        completed.set()
        await asyncio.gather(command, return_exceptions=True)
