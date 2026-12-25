"""统一展示与第二版信道归属。官方状态机另由真实 JavaScript（脚本）测试验证。"""
import asyncio
import json
from types import SimpleNamespace
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from tests.test_device_business_channels import Socket, context
from voice_terminal.devices.window_preview import PreviewHub, Peer
from voice_terminal.devices.manager import Devices
from voice_terminal.server.floating_display import FloatingDisplaySession


class ControlFixture:
    """仅模拟控制信道对端；不模拟官方空闲或激活计时。"""
    def __init__(self):
        self.events=[]; self.authorized=set(); self.lookups={}; self.document=None; self.serial=0

    async def exchange(self, body):
        commands=[]
        for event in body["events"]:
            self.events.append(event)
            if event["kind"]=="authorize": self.authorized.add(event["task"])
            elif event["kind"]=="access":
                assert event["task"] in self.authorized
                self.serial+=1; key="lookup-"+str(self.serial)
                self.lookups[key]=event["window_key"]
                commands.append(dict(kind="resolve",id=key,window_key=event["window_key"]))
            elif event["kind"]=="resolved":
                assert self.lookups.pop(event["id"],None)
                key=event.get("window_key")
                if event["ok"] and key is not None and key!=self.document:
                    self.document=key
                    commands.append(dict(kind="capture",id="cast-"+str(self.serial),window_key=key))
            elif event["kind"]=="close": self.document=None
        return dict(result="accepted",commands=commands)


def test_connection_is_independent_of_selection():
    devices=Devices(); devices.connect("server")
    display=FloatingDisplaySession(SimpleNamespace(devices=devices))
    assert display.set_mode("main",dict(generation=1,selection_generation=0))
    original=display.target()
    assert original and display.set_mode("main",dict(generation=1,selection_generation=2))
    assert original==display.target() and display.selection_target().generation==2
    assert not display.set_mode("main",dict(generation=1,selection_generation=1))
    display.disconnect("main"); assert display.target() is None


async def prepared(hub, connection, task, session):
    request=SimpleNamespace(device_id=connection.device_id,task_id=task,
        connection_generation=connection.connection_generation,executor_generation=connection.executor_generation)
    hub.bind_turn(task,session,session.activation_id)
    hub.authorize(request); hub.prepare(request)


async def cancel_controller(hub):
    hub.stop()
    if hub.controller:
        hub.controller.cancel(); await asyncio.gather(hub.controller,return_exceptions=True)


def test_delayed_subscription_preserves_operation_events_without_waiting():
    async def scenario():
        connection=SimpleNamespace(device_id="host",connection_generation=1,executor_generation=1)
        devices=SimpleNamespace(generation=7,server_id="host",connection=lambda _:connection,
            interaction_snapshot=lambda:(7,None))
        tasks={"batch":True}
        hub=PreviewHub(SimpleNamespace(devices=devices,device_router=SimpleNamespace(_batch_stops=tasks)))
        control=ControlFixture()
        entered=asyncio.Event()
        release=asyncio.Event()
        async def delayed_exchange(body):
            entered.set()
            await release.wait()
            return await control.exchange(body)
        hub._exchange=delayed_exchange
        session=SimpleNamespace(dsh_session_id="session",activation_id="activation")
        source=hub.peers["host"]=Peer(connection)
        try:
            await asyncio.wait_for(prepared(hub,connection,"batch",session),.2)
            await asyncio.wait_for(entered.wait(),1)
            hub.handle(source,json.dumps(dict(kind="start",task="batch",step=1,window_key="window-a")).encode())
            hub.finished("batch")
            tasks.clear()
            assert not control.events
            release.set()
            resolution=json.loads(await asyncio.wait_for(source.queue.get(),1))
            assert resolution["kind"]=="resolve"
            assert [event["kind"] for event in control.events][:3]==["authorize","access","finished"]
            hub.handle(source,json.dumps(dict(kind="resolved",id=resolution["id"],ok=True,document="a"*64)).encode())
            assert json.loads(await asyncio.wait_for(source.queue.get(),1))["kind"]=="route"
        finally:
            release.set()
            await cancel_controller(hub)
    asyncio.run(scenario())


@pytest.mark.parametrize("executor,viewer",[("host","host"),("a","a"),("a","host"),("host","a"),("b","a"),("b",None)])
def test_only_current_viewer_gets_frames(executor,viewer):
    async def run():
        connections={name:SimpleNamespace(device_id=name,connection_generation=1,executor_generation=1) for name in ("host","a","b")}
        devices=SimpleNamespace(generation=7,server_id="host",connection=connections.get,
            interaction_snapshot=lambda:(7,SimpleNamespace(device_id=viewer) if viewer else None))
        hub=PreviewHub(SimpleNamespace(devices=devices,device_router=SimpleNamespace(_batch_stops={"batch":True})))
        control=ControlFixture();hub._exchange=control.exchange
        session=SimpleNamespace(dsh_session_id="session",activation_id="activation")
        hub.peers={name:Peer(conn) for name,conn in connections.items()}
        source=hub.peers[executor];sink=hub.peers[viewer or "host"]
        try:
            await prepared(hub,source.connection,"batch",session)
            start=json.dumps(dict(kind="start",task="batch",step=1,window_key="window-a")).encode()
            hub.handle(next(peer for peer in hub.peers.values() if peer is not source),start)
            assert not hub.current and not any(event["kind"]=="access" for event in control.events)
            hub.handle(source,start)
            resolve=json.loads(await asyncio.wait_for(source.queue.get(),1));assert resolve["kind"]=="resolve"
            hub.handle(source,json.dumps(dict(kind="resolved",id=resolve["id"],ok=True,document="a"*64)).encode())
            route=json.loads(await asyncio.wait_for(source.queue.get(),1));assert route["capture"]
            assert hub.current[:2]==(source,sink)
            if source is not sink:
                remote=json.loads(await asyncio.wait_for(sink.queue.get(),1));assert remote["show"] and not remote["capture"]
                data=hub.serial.to_bytes(8,"big")+(1).to_bytes(8,"big")+b"\xff\xd8"
                hub.handle(source,data);assert sink.queue.get_nowait()==data
                hub.handle(source,data+b"2");hub.handle(source,data+b"3")
                assert sink.queue.empty() and sink.latest==data+b"3"
                hub.handle(sink,json.dumps(dict(kind="ack",preview_id=hub.serial)).encode())
                assert sink.queue.get_nowait()==data+b"3"
            devices.generation+=1;hub.handle(source,start);assert not hub.current
        finally: await cancel_controller(hub)
    asyncio.run(run())


def test_signed_window_preview_channel(context):
    async def scenario():
        runtime=context.runtime;clients=[];hub=runtime.window_preview
        control=ControlFixture();hub._exchange=control.exchange
        session=SimpleNamespace(dsh_session_id="session",activation_id="activation")
        try:
            for name in ("control-a","viewer-b"):
                key=Ed25519PrivateKey.generate();runtime.device_trust_store.approve(name,context._ssh_public_key(key))
                lease=await runtime.open_remote_device_session(name,["audio_stream","desktop_control","window_preview_v2"])
                sock=Socket(context)
                payload=dict(protocol_version=2,cycle_id="window_preview_v2",connection_generation=lease.connection_generation,executor_generation=lease.executor_generation)
                await sock.open(key,name,"/v1/window-preview",**payload);clients.append(sock)
            assert runtime.devices.commit_switch(runtime.devices.prepare_switch("viewer-b",runtime.devices.generation))
            source,viewer=clients;connection=runtime.devices.connection("control-a")
            await prepared(hub,connection,"test-batch",session)
            await source.incoming.put({"type":"websocket.receive","bytes":json.dumps(dict(kind="start",step=1,task="test-batch",window_key="window-a")).encode()})
            resolve=json.loads(await source.receive());assert resolve["kind"]=="resolve"
            await source.incoming.put({"type":"websocket.receive","bytes":json.dumps(dict(kind="resolved",id=resolve["id"],ok=True,document="a"*64)).encode()})
            route=json.loads(await source.receive());assert route["capture"] and not route["show"]
            remote=json.loads(await viewer.receive());assert remote["show"] and not remote["capture"] and remote["preview_id"]==route["preview_id"]
            sample=route["preview_id"].to_bytes(8,"big")+(1).to_bytes(8,"big")+b"\xff\xd8"+bytes(300000)
            await source.incoming.put({"type":"websocket.receive","bytes":sample})
            assert await viewer.receive()==sample and json.loads(await source.receive())["kind"]=="ack"
            assert runtime.devices.commit_switch(runtime.devices.prepare_switch("control-a",runtime.devices.generation))
            assert json.loads(await viewer.receive())["kind"]=="stop"
        finally:
            for client in clients: await client.close()
            await cancel_controller(hub)
    asyncio.run(scenario())


def test_local_handshake_and_reuse():
    async def scenario():
        devices=Devices();connection=devices.connect("server");connected=asyncio.get_running_loop().create_future()
        async def helper(request,operation,args,timeout,generation,executor):
            assert operation=="preview.connect" and (generation,executor)==(connection.connection_generation,connection.executor_generation)
            reader,writer=await asyncio.open_connection("127.0.0.1",args["port"]);writer.write(args["token"].encode());await writer.drain();connected.set_result((reader,writer))
        tasks={"first":True,"second":True};session=SimpleNamespace(dsh_session_id="session",activation_id="activation")
        hub=PreviewHub(SimpleNamespace(devices=devices,device_router=SimpleNamespace(_batch_stops=tasks),request_local_desktop_operation=helper,_local_desktop_transport=object()))
        control=ControlFixture();hub._exchange=control.exchange;hub.ensure_local()
        reader,writer=await asyncio.wait_for(connected,3)
        async def send(**body):
            data=json.dumps(body).encode();writer.write(len(data).to_bytes(4,"big")+data);await writer.drain()
        async def read():
            size=int.from_bytes(await asyncio.wait_for(reader.readexactly(4),2),"big");return json.loads(await asyncio.wait_for(reader.readexactly(size),2))
        for task in tasks:await prepared(hub,connection,task,session)
        try:
            await send(kind="start",task="first",step=1,window_key="window-a")
            resolve=await read();await send(kind="resolved",id=resolve["id"],ok=True,document="a"*64)
            first=await read();assert first["capture"] and first["show"]
            await send(kind="start",task="second",step=1,window_key="window-a")
            resolve=await read();await send(kind="resolved",id=resolve["id"],ok=True,document="a"*64)
            await send(kind="finish",task="first")
            await send(kind="visible",preview_id=first["preview_id"],visible=False)
            assert await read()==dict(kind="visible",preview_id=first["preview_id"],visible=False)
            await asyncio.sleep(.1);assert hub.current[3]=="second"
            await send(kind="start",task="second",step=2,window_key="window-b")
            resolve=await read();await send(kind="resolved",id=resolve["id"],ok=True,document="b"*64)
            assert (await read())["kind"]=="stop"
            second=await read();assert second["preview_id"]>first["preview_id"]
            await send(kind="lost",preview_id=first["preview_id"])
            await send(kind="finish",task="second")
            await send(kind="visible",preview_id=second["preview_id"],visible=True)
            assert (await read())["visible"]
            await asyncio.sleep(.1);assert any(event==dict(kind="finished",task="second") for event in control.events)
        finally:
            writer.close();await writer.wait_closed();await asyncio.wait_for(hub.local,3)
            assert hub.current is None
            await cancel_controller(hub)
    asyncio.run(scenario())
