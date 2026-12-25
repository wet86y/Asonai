"""统一电脑大结果：保留执行事实，材料只交给原消费者。"""
import asyncio
import hashlib
import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.test_device_cua import _batch
from tests.test_device_remote_session import _runtime
from voice_terminal.application.desktop import DesktopControl
from voice_terminal.devices.desktop_cua import CUA_CAPABILITY
from voice_terminal.devices.desktop_result import restore_result, public_result
from voice_terminal.devices.file_transfer import DeviceFileTransferStore, device_file_transfer_id
from voice_terminal.devices.router import DeviceResponse, DeviceOutcomeUnknown


def descriptor(connection, task_id, full):
    raw=json.dumps(full).encode()
    transfer=device_file_transfer_id(connection,task_id)
    return raw, {"generation":full["generation"],**{name:full[name] for name in ("code","native_code","outcome_unknown") if name in full},
        "format":"desktop-execute-json-v1","transfer_id":transfer,
        "bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),"path":f"transfer:{transfer}","feedback_unavailable":True}


@pytest.mark.asyncio
@pytest.mark.parametrize("corrupt",[False,True])
async def test_large_body_restores_only_matching_native_proof(corrupt):
    conn=SimpleNamespace(device_id="fixture",connection_generation=2,executor_generation=3)
    full={"generation":"g1","value":{"mimeType":"image/png","data":"b"*600_000}}
    raw, proof=descriptor(conn,"screenshot",full)
    store=SimpleNamespace(consume_material=AsyncMock(return_value=raw))
    if corrupt: proof["generation"]="g2"
    if corrupt:
        with pytest.raises(ValueError,match="执行证据"): await restore_result(store,conn,"screenshot",proof)
    else:
        assert await restore_result(store,conn,"screenshot",proof)==full
        assert "data" not in json.dumps(public_result(full))
    store.consume_material.assert_awaited_once()
    with pytest.raises(ValueError,match="原任务"): await restore_result(store,conn,"forged",proof)
    assert store.consume_material.await_count==1


@pytest.mark.asyncio
@pytest.mark.parametrize("ending",["success","unknown","cancelled"])
async def test_remote_material_reservation_is_once_and_cleanup_keeps_release_available(tmp_path,ending):
    _,journal,router,hub=_runtime(tmp_path)
    store=router.material_store=DeviceFileTransferStore(tmp_path/"data")
    conn=await hub.open("fixture",["desktop_control",CUA_CAPABILITY])
    args=dict(request_id="once",device_id="fixture",operation="desktop.execute",arguments=_batch(2,feedback=True),timeout_seconds=2)
    running=asyncio.create_task(router.execute(**args))
    task=await hub.poll("fixture",conn.connection_generation,conn.executor_generation)
    transfer=task.arguments["transfer_id"]
    assert transfer in store._records and "transfer_id" not in args["arguments"]
    if ending=="cancelled":
        running.cancel()
        with pytest.raises(asyncio.CancelledError): await running
        assert transfer not in store._records
        await hub.complete(device_id="fixture",connection_generation=conn.connection_generation,executor_generation=conn.executor_generation,
            task_id=task.task_id,sequence=task.sequence,core_session_id=task.core_session_id,succeeded=False,
            result={"generation":"g1","code":"CANCELLED","dispatched":False})
    else:
        result={"generation":"g1","code":"DESKTOP_OUTCOME_UNKNOWN" if ending=="unknown" else "OK",
            "evidence":{"completed_steps":[{"index":0,"status":"succeeded","dispatched":True}]}}
        await hub.complete(device_id="fixture",connection_generation=conn.connection_generation,executor_generation=conn.executor_generation,
            task_id=task.task_id,sequence=task.sequence,core_session_id=task.core_session_id,succeeded=ending=="success",result=result)
        if ending=="unknown":
            with pytest.raises(DeviceOutcomeUnknown): await running
        else: assert (await running).status=="succeeded"
        assert transfer not in store._records
        assert (await router.execute(**args)).result==result
    # 清理不依赖大材料容量，释放不会申请新材料票。
    released=asyncio.create_task(router.execute(request_id="release",device_id="fixture",operation="desktop.execute",
        arguments={"owner":"test","generation":"g1","method":"releaseProgram","params":{}}))
    task=await hub.poll("fixture",conn.connection_generation,conn.executor_generation)
    assert task.task_id=="release"
    assert "transfer_id" not in task.arguments and not store._records
    await hub.complete(device_id="fixture",connection_generation=conn.connection_generation,executor_generation=conn.executor_generation,
        task_id=task.task_id,sequence=task.sequence,core_session_id=task.core_session_id,succeeded=True,result={"generation":"g1","value":{"released":True}})
    assert (await released).status=="succeeded"
    await hub.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("feedback",[False,True])
async def test_remote_action_survives_unavailable_material_capacity(tmp_path,feedback):
    _,journal,router,hub=_runtime(tmp_path)
    store=router.material_store=DeviceFileTransferStore(tmp_path/"data")
    attempts=[]
    def unavailable(**kwargs):
        attempts.append(kwargs)
        raise OSError("模拟大结果材料容量不可用")
    store.prepare_material_upload=unavailable
    conn=await hub.open("fixture",["desktop_control",CUA_CAPABILITY])
    args=dict(request_id="once",device_id="fixture",operation="desktop.execute",
              arguments=_batch(2,feedback=feedback),timeout_seconds=2)
    running=asyncio.create_task(router.execute(**args))
    try:
        task=await hub.poll("fixture",conn.connection_generation,conn.executor_generation)
        assert "transfer_id" not in task.arguments
        assert len(attempts)==int(feedback)
        result={"generation":"g1","value":{"completed_count":2},"feedback_unavailable":feedback}
        await hub.complete(device_id="fixture",connection_generation=conn.connection_generation,executor_generation=conn.executor_generation,
            task_id=task.task_id,sequence=task.sequence,core_session_id=task.core_session_id,succeeded=True,result=result)
        assert (await running).result==result
        assert journal.get("once").status=="succeeded" and (await router.execute(**args)).result==result
        assert await hub.poll("fixture",conn.connection_generation,conn.executor_generation,wait_ms=0) is None
        assert not store._records
    finally:
        if not running.done():
            running.cancel()
            await asyncio.gather(running,return_exceptions=True)
        await hub.close_all()


@pytest.mark.asyncio
async def test_program_request_preserves_utf8_payload_across_remote_journal(tmp_path):
    _, _, router, hub = _runtime(tmp_path)
    conn = await hub.open("fixture", ["desktop_control", CUA_CAPABILITY])
    # 中文正文约 600 千字节，转成转义序列则超过 1 兆字节。台账摘要仍按旧算法复查。
    args = dict(request_id="unicode", device_id="fixture", operation="desktop.execute", timeout_seconds=5,
                arguments={"method": "typeText", "owner": "fixture", "params": {
                    "appHandle": "a", "windowId": "1", "text": "中文" * 100_000}})
    running = asyncio.create_task(router.execute(**args))
    task = await asyncio.wait_for(hub.poll("fixture", conn.connection_generation, conn.executor_generation), 3)
    assert task.arguments == args["arguments"]
    await hub.complete(device_id="fixture", connection_generation=conn.connection_generation,
                       executor_generation=conn.executor_generation, task_id=task.task_id,
                       sequence=task.sequence, core_session_id=task.core_session_id, succeeded=True,
                       result={"generation": "g1", "value": {"dispatched": True}})
    assert (await running).status == "succeeded"
    assert (await router.execute(**args)).status == "succeeded"
    with pytest.raises(ValueError, match="大小"):
        await router.execute(**{**args, "operation": "windows", "request_id": "ordinary"})


@pytest.mark.parametrize("size", [600_000, 9 * 1024 * 1024])
def test_local_large_response_uses_registered_operation_and_keeps_next_reply(monkeypatch, size):
    class InlineLoop:
        def call_soon_threadsafe(self,callback,*args): callback(*args)
    async def run():
        app=SimpleNamespace(loop=InlineLoop(),exit_event=asyncio.Event())
        control=DesktopControl(app)
        sent=[]
        def send(kind,**payload):
            sent.append(payload)
            if len(sent)!=2:return
            replies=[]
            for index,item in enumerate(sent):
                replies.append(json.dumps({"protocol":1,"kind":"device_helper_response","request_id":item["request_id"],"ok":True,
                    "response":{"protocol_version":1,"request_id":item["request_id"],"ok":True,
                    "result":{"generation":"g1","value":{"data":"b"*size}} if index==0 else {"ready":True}}}))
            monkeypatch.setattr("sys.stdin",io.StringIO("\n".join(replies)+ '\n{"protocol":1,"kind":"shutdown","budget_ms":0}\n'))
            control._read()
        control.send=send
        calls=[control.call_device_helper({"request_id":str(index),"device_id":"server","operation":op,"arguments":{},
            "timeout_ms":1000,"connection_generation":1,"executor_generation":1}) for index,op in enumerate(["desktop.execute","windows"])]
        large,small=await asyncio.gather(*calls)
        assert len(large["result"]["value"]["data"])==size and small["result"]=={"ready":True}
    asyncio.run(run())
