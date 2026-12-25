"""设备权限复核：只使用隔离会话和模拟设备回执。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.test_dsh_floating_display import display_runtime, local_client
from tests.test_root_proposals import service
from tests.test_voice_interaction import runtime as voice_runtime
from voice_terminal.agent.root_scheduler import RootMailbox
from voice_terminal.application.desktop import DesktopControl
from voice_terminal.devices.desktop_transport import LocalDesktopHelperTransport
from voice_terminal.devices.router import DeviceRequest
from voice_terminal.devices.manager import DeviceConnection


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["同意", "拒绝", "修改", "撤回", "换代", "断开", "超时"])
async def test_review_lifetime(decision):
    proposals,runtime=service()
    session=runtime.shadow_session
    session.activation_id='current'
    assert not hasattr(proposals,'review_permission')
    assert not proposals._bound(dict(permission_review=True,reply=decision))
    voice=voice_runtime()
    voice.root_proposals=proposals
    info=voice.interaction.freeze(voice,"t",{"DEVICE_PERMISSION_REVIEW"},None, None)
    assert not info["待确认事项"]
    assert not voice.interaction.view.targets
    assert not proposals.pending()


@pytest.mark.parametrize("decision,focus", [
    ("同意", False), ("拒绝", False), ("同意", True), ("拒绝", True), ("撤销", True), ("撤销提权", True),
    ("系统授权已取消", True), ("本机拒绝", True), ("结果未知", True), ("不支持", True),
])
def test_review_api(display_runtime, decision, focus):
    verify_retired_request(display_runtime,'focus_once' if focus else 'request',decision)


@pytest.mark.parametrize("mode", ["释放", "任务结束", "本机取消", "用户拒绝", "迟到授权", "旧客户端", "断线"])
def test_window_assist_is_single_purpose_and_activation_bound(display_runtime, mode):
    verify_retired_request(display_runtime,'stop_assist' if mode=='释放' else 'elevate',mode)


@pytest.mark.parametrize("decision", ["同意", "拒绝", "已提升", "登记后失效", "合并", "确认未知", "系统取消", "释放"])
def test_on_demand_device_elevation_requires_verified_administrator_grant(display_runtime, decision):
    verify_retired_request(display_runtime,'release_elevation' if decision=='释放' else 'request_elevation',decision)


@pytest.mark.asyncio
async def test_local_permission_transport_uses_private_desktop_control():
    control = DesktopControl(SimpleNamespace())
    sent = []

    def reply(kind, **payload):
        assert kind == "device_helper_request"
        sent.append(payload)
        control._settle_device_helper({"request_id":payload["request_id"], "ok":True,
            "response":{"protocol_version":1, "request_id":payload["request_id"], "ok":True, "result":{}}})

    control.send = reply

    async def send(request_id, operation, arguments, timeout_ms, connection_generation, executor_generation):
        return await control.call_device_helper(dict(request_id=request_id, device_id="server", operation=operation,
            arguments=arguments, timeout_ms=timeout_ms, connection_generation=connection_generation,
            executor_generation=executor_generation))

    transport = LocalDesktopHelperTransport(send)
    for op in ("desktop.permission","desktop.focus_once","desktop.assist_start","desktop.assist_stop"):
        with pytest.raises(ValueError, match="操作"):
            await send("req",op,{"action":"accept","connection":3,"ticket":7},100,3,4)
    assert not sent
    task=DeviceRequest("req","server","core","req",3,4,"desktop.identity",{})
    assert (await transport.execute(task)).succeeded
    assert len(sent)==1
    assert sent[0]["timeout_ms"]==30_000
    assert sent[0]["connection_generation"]==3 and sent[0]["executor_generation"]==4


@pytest.mark.asyncio
@pytest.mark.parametrize("continuous", [False, True])
async def test_administrator_release_follows_existing_approval_scope(continuous):
    from tests.legacy_approvals import DshApprovalPolicy
    policy = DshApprovalPolicy()
    policy.window_provider = lambda: ("voice", 1)
    if continuous:
        policy.set_leases([{"device_id":"client", "category":"administrator_access", "window_id":"voice"}])
    signal = policy.dispatch_guard("client", {"administrator_access"})
    release = AsyncMock(return_value=SimpleNamespace(status="succeeded", result={"state":"standard"}))
    policy.release_on_stop(signal, release)
    policy.stop_dispatches("other", "administrator_access")
    assert not signal.is_set()
    policy.stop_dispatches(ending_activation=True)
    assert signal.is_set() is not continuous
    if continuous:
        policy.window_provider = lambda: None
        assert not policy.continuous_active
    await asyncio.sleep(0)
    release.assert_awaited_once()
    assert policy.privilege_dispatch("client") is None


@pytest.mark.parametrize("continuous", [False, True])
def test_approved_control_blocks_other_callers_and_releases_once(display_runtime, continuous):
    verify_retired_request(display_runtime,'request_elevation','旧授权',continuous)


@pytest.mark.asyncio
async def test_unconfirmed_release_keeps_control_closed_until_verified():
    from tests.legacy_approvals import DshApprovalPolicy
    policy = DshApprovalPolicy()
    signal = policy.dispatch_guard("client", {"administrator_access"})
    release = AsyncMock(return_value=SimpleNamespace(status="unknown", result=None))
    policy.release_on_stop(signal, release)
    with policy.revoking("client", "administrator_access"):
        await policy.release_task(signal)
    assert policy.privilege_dispatch("client").is_set()
    policy.stop_dispatches()
    release.assert_awaited_once()
    policy.forget_privilege(signal)
    assert policy.privilege_dispatch("client") is None


def test_administrator_revoke_route_uses_existing_classified_approval():
    from voice_terminal.server.http_api import _remote_management_request_spec
    for category in ["window_control","process_control","administrator_access","elevated_run","file_write"]:
        with pytest.raises(ValueError):
            _remote_management_request_spec("approval.revoke",dict(device_id="client",category=category))

def verify_retired_request(display_runtime,action,scenario,continuous=False):
    """覆盖旧设备、普通启动及管理员启动，旧接口不得产生任何设备任务。"""
    runtime,session,payload=display_runtime
    conn=runtime.devices.server or runtime.devices.connect(runtime.devices.server_id)
    payload.pop('display')
    # 旧评估编号不能替代设备执行身份，同一控制代次的根绑定仍可查询。
    payload['activation_id'] = session.execution_id
    payload.update(device_id=conn.device_id,connection_generation=conn.connection_generation,
                   executor_generation=conn.executor_generation,action='status')
    path='/api/internal/dsh-bridge/device.permission'
    headers={'Authorization':'Bearer isolated-display-token'}
    elevated=scenario=='已提升'
    runtime.execute_device_task=AsyncMock(return_value=SimpleNamespace(status='succeeded',result={'elevated':elevated}))
    with local_client(runtime) as client:
        assert client.post(path,json=payload).status_code==401
        assert client.post(path,json={**payload,'command':'bad'},headers=headers).status_code==422
        assert client.post(path,json={**payload,'executor_generation':999},headers=headers).status_code==409
        assert client.post(path,json={**payload,'activation_id':'wrong-scope'},headers=headers).status_code==409
        runtime.execute_device_task.assert_not_awaited()
        result=client.post(path,json=payload,headers=headers)
        assert result.status_code==200,result.text
        assert result.json()['status']==('管理员权限' if elevated else '普通权限')
        assert result.json()['pending'] is False
        assert runtime.execute_device_task.await_args.kwargs['operation']=='desktop.identity'
        assert runtime.execute_device_task.await_args.kwargs['expected_connection']==conn
        fields=dict(action=action,reason=scenario)
        if action=='focus_once':fields.update(window_id=10,process_id=20)
        if continuous:fields['administrator_token']=42
        for _ in range(2):
            response=client.post(path,json={**payload,**fields},headers=headers)
            assert response.status_code==410,response.text
            assert '重启' in response.json()['detail']
        assert not runtime.root_proposals.pending()
        assert not hasattr(session,'approvals')
        runtime.execute_device_task.assert_awaited_once()
