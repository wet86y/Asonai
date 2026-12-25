"""受权窗口预览。只有桌面执行器可以宣布操作，核心只转发给当前交互端。"""
import asyncio
import json
import hashlib
import secrets
import struct
import time
from collections import OrderedDict
from typing import NamedTuple

from fastapi import WebSocket, HTTPException, WebSocketDisconnect

LIMIT = 2 * 1024 * 1024  # 单帧二进制预算


class Grant(NamedTuple):
    device: str  # 获准执行设备编号
    connection: int  # 连接代次
    executor: int  # 执行器代次
    generation: int  # 交互权代次
    viewer: str  # 唯一接收设备
    issued: float  # 当前批次的单调时钟起点


class Peer:
    """每个接收端最多保留一帧待确认和一帧待发送。"""
    def __init__(self, connection):
        self.connection = connection
        self.device = connection.device_id
        self.queue = asyncio.Queue(8)
        self.busy = False
        self.latest = None
        self.task = asyncio.current_task()

    def control(self, **message):
        if self.queue.full():
            self.task.cancel()
            return
        self.queue.put_nowait(json.dumps(message).encode())

    def frame(self, data):
        if self.busy or self.queue.full():
            self.latest = data
        else:
            self.busy = True
            self.queue.put_nowait(data)


class PreviewHub:
    def __init__(self, runtime):
        self.runtime = runtime
        self.peers = {}
        self.allowed = OrderedDict()
        self.current = None
        self.turns = OrderedDict()
        self.completed = OrderedDict()
        self.serial = 0
        self.local = None
        self.controller = None
        self.control_events = []
        self.controller_scope = None
        self.windows = OrderedDict()
        self.resolves = {}
        self.cast = None
        self.activation_ended = False

    def ensure_local(self):
        if getattr(self.runtime, "_local_desktop_transport", None) and (not self.local or self.local.done()):
            self.local = asyncio.create_task(self._local())

    async def _local(self):
        # 仅通过受管控制管道交付一次性随机凭证，不在普通接口暴露本机地址。
        device = self.runtime.devices.connection(self.runtime.devices.server_id)
        secret = secrets.token_hex(32)
        accepted = asyncio.get_running_loop().create_future()

        async def accept(reader, writer):
            try:
                if secrets.compare_digest(await asyncio.wait_for(reader.readexactly(64), 2), secret.encode()) and not accepted.done():
                    accepted.set_result((reader, writer))
                    return
            except (OSError, EOFError, TimeoutError):
                pass
            writer.close()

        try:
            server = await asyncio.start_server(accept, "127.0.0.1", 0)
            try:
                await self.runtime.request_local_desktop_operation("preview-"+secrets.token_hex(8),
                    "preview.connect", {"port": server.sockets[0].getsockname()[1], "token": secret},
                    5000, device.connection_generation, device.executor_generation)
                reader, writer = await asyncio.wait_for(accepted, 5)
            finally:
                # 关闭监听后先服务已认证连接，等待所有客户端退出只能在传输结束后进行。
                server.close()
                if not accepted.done():
                    accepted.cancel()
            async def receive():
                size, = struct.unpack(">I", await reader.readexactly(4))
                if not 0 < size <= LIMIT:
                    raise ValueError
                return await reader.readexactly(size)
            async def send(data):
                writer.write(struct.pack(">I",len(data))+data)
                await writer.drain()
            try:
                await self.serve(device, receive, send)
            finally:
                writer.close()
                await writer.wait_closed()
                await server.wait_closed()
        except (RuntimeError, OSError, TimeoutError, ValueError, EOFError, AttributeError):
            return

    def bind_turn(self, task, session, activation):
        self.turns[task] = (session,activation,session.activation_id)
        if len(self.turns)>128:
            self.turns.popitem(last=False)

    def authorize(self, request):
        generation, lease = self.runtime.devices.interaction_snapshot()
        viewer = lease.device_id if lease else self.runtime.devices.server_id
        self.allowed[request.task_id] = Grant(request.device_id, request.connection_generation,
            request.executor_generation, generation, viewer, time.monotonic())
        if len(self.allowed) > 128:
            self.allowed.popitem(last=False)

    def _ensure_controller(self, turn, grant):
        session, activation, evaluation = turn
        scope = (session.dsh_session_id, activation, grant.viewer, grant.generation, evaluation)
        if getattr(self, "business_scope", None) != scope or not self.controller_scope:
            if self.controller:
                self.controller.cancel()
            self.stop()
            self.control_events = []
            self.windows.clear()
            self.resolves.clear()
            self.business_scope = scope
            self.activation_scope = turn
            self.activation_ended = False
            self.controller_scope = secrets.token_hex(16)
            self.controller = asyncio.create_task(self._control(self.controller_scope, scope[0], activation))

    def prepare(self, request):
        """登记原操作的投屏归属，在后台建立官方观看订阅。"""
        turn = self.turns.get(request.task_id)
        grant = self.allowed.get(request.task_id)
        if not turn or not grant:
            return
        self._ensure_controller(turn, grant)
        self._event(kind="authorize", task=request.task_id)

    def stop(self):
        if self.current:
            source, viewer, *_ = self.current
            for peer in {source,viewer}:
                peer.latest = None
                peer.busy = False
                peer.control(kind="stop", preview_id=self.serial)
        self.current = None
        self.cast = None

    def live(self, peer):
        return self.peers.get(peer.device) is peer and not peer.task.done() and self.runtime.devices.connection(peer.device) == peer.connection

    def _event(self, **event):
        if len(self.control_events) >= 64:
            self.stop()
            if self.controller:
                self.controller.cancel()
            return
        self.control_events.append(event)

    async def _exchange(self, body):
        return await self.runtime.dsh.bridge._request("POST", "host.preview.exchange", body)

    def finished(self, task):
        self.completed[task] = time.monotonic()
        if len(self.completed)>128:
            self.completed.popitem(last=False)
        self._event(kind="finished", task=task)

    async def _control(self, identity, session, activation):
        try:
            while self.controller_scope == identity:
                events, self.control_events = self.control_events, []
                reply = await self._exchange({
                    "viewer": identity, "dsh_session_id": session, "activation_id": activation, "events": events})
                if self.controller_scope != identity:
                    break
                if reply.get("result") != "accepted":
                    raise RuntimeError("官方投屏状态机交换未确认")
                for command in reply.get("commands", []):
                    self._command(command)
                if self.controller_scope != identity:
                    break
                self.check()
                await asyncio.sleep(.05)
        except (OSError, RuntimeError, ValueError, KeyError, AttributeError):
            if self.controller_scope == identity:
                self.stop()
        finally:
            try:
                await asyncio.wait_for(self._exchange({
                    "viewer": identity, "dsh_session_id": session, "activation_id": activation,
                    "events": [{"kind": "close"}]}), 2)
            except (Exception, asyncio.CancelledError):
                pass
            if self.controller_scope == identity:
                self.stop()
                self.controller_scope = None

    def _command(self, command):
        kind, cast = command.get("kind"), command.get("id")
        if kind == "resolve":
            entry = self.windows.get(command.get("window_key"))
            if not entry:
                self._event(kind="resolved", id=cast, ok=False)
                return
            peer, viewer, grant, task, step, window_key, document = entry
            if not self.live(peer) or not self.live(viewer) or grant.generation != self.runtime.devices.generation:
                self._event(kind="resolved", id=cast, ok=False)
                return
            self.resolves[cast] = entry
            peer.control(kind="resolve", id=cast, task=task, step=step, window_key=window_key)
        elif kind == "capture":
            entry = self.windows.get(command.get("window_key"))
            if not entry:
                self._event(kind="lost", id=cast)
                return
            peer, viewer, grant, task, step, window_key, document = entry
            if not self.live(peer) or not self.live(viewer) or grant.generation != self.runtime.devices.generation:
                self._event(kind="lost", id=cast)
                return
            self.stop()
            self.serial += 1
            self.cast = cast
            self.active_document = command.get("window_key")
            self.current = peer, viewer, grant.generation, task
            for dest in {viewer, peer}:
                dest.control(kind="route", preview_id=self.serial, task=task, step=step, window_key=window_key, document=document,
                    interaction_generation=grant.generation, execution_device_id=peer.device,
                    delivery_device_id=viewer.device, capture=dest is peer, show=dest is viewer)
        elif kind == "stop" and cast == self.cast:
            self.stop()
        elif kind == "retired":
            self.stop()
            self.controller_scope = None
        elif kind == "state":
            # 窗口状态来自官方状态机；首帧和绘制回执另行记录。
            for state in command.get("windows", []):
                if state.get("status") == "failed" and state.get("id") == self.cast and self.current:
                    self.current[1].control(kind="failure", preview_id=self.serial, code=state.get("failure", {}).get("detail", "capture_failed"))

    def check(self):
        if self.current:
            source, viewer, generation, _ = self.current
            if not self.live(source) or not self.live(viewer) or self.runtime.devices.generation != generation:
                self._event(kind="close")
                self.stop()
                self.controller_scope = None
        if not self.activation_ended and self.controller_scope:
            scope = getattr(self, "activation_scope", None)
            if scope and (getattr(scope[0], "execution_id", scope[0].activation_id) != scope[1]
                          or scope[0].activation_id != scope[2]):
                self.activation_ended = True
                self._event(kind="activation-ended")

    def handle(self, peer, data):
        if not self.live(peer):
            raise ValueError
        if self.current and self.runtime.devices.generation != self.current[2]:
            self.stop()
        if data[:1] != b"{":
            if len(data) < 18 or len(data)>LIMIT or data[16:18]!=b"\xff\xd8":
                raise ValueError
            seq = int.from_bytes(data[:8],"big")
            if (self.current and peer is self.current[0] and peer is not self.current[1]
                    and seq == self.serial and self.live(self.current[1])):
                self.current[1].frame(data)
                peer.control(kind="ack",preview_id=seq)
            return
        if len(data)>1024:
            raise ValueError
        body = json.loads(data)
        if not isinstance(body, dict):
            raise ValueError("预览通知无效")
        kind, task = body["kind"], body.get("task")
        if kind == "start":
            if not isinstance(task, str) or type(body.get("step")) is not int or not 0 < body["step"] < 2**53:
                raise ValueError("预览操作编号无效")
            grant = self.allowed.get(task)
            if (not grant or grant.device != peer.device
                    or grant.connection != peer.connection.connection_generation
                    or grant.executor != peer.connection.executor_generation
                    or grant.generation != self.runtime.devices.generation):
                return
            # 操作事件和任务回执使用不同信道，允许刚结束的批次有短暂的到达时差。
            if task not in self.runtime.device_router._batch_stops and time.monotonic() - self.completed.get(task,grant.issued) > 8:
                return
            viewer = self.peers.get(grant.viewer)
            if not viewer or not self.live(viewer):
                return
            turn = self.turns.get(task)
            window_key = body.get("window_key")
            if not turn or not isinstance(window_key, str) or not 1 <= len(window_key) <= 128:
                return
            previous_scope = self.controller_scope
            self._ensure_controller(turn, grant)
            if self.controller_scope != previous_scope:
                self._event(kind="authorize", task=task)
            opaque = hashlib.sha256(f"{peer.device}:{grant.connection}:{grant.executor}:{window_key}".encode()).hexdigest()
            self.windows[opaque] = peer, viewer, grant, task, body["step"], window_key, None
            while len(self.windows) > 64:
                self.windows.popitem(last=False)
            self._event(kind="access", window_key=opaque, task=task)
            if task not in self.runtime.device_router._batch_stops:
                self._event(kind="finished", task=task)
        elif kind == "resolved":
            entry = self.resolves.pop(body.get("id"), None)
            if not entry or entry[0] is not peer or not self.live(entry[1]):
                return
            document = body.get("document")
            if body.get("ok") is True and isinstance(document, str) and len(document) == 64:
                canonical = hashlib.sha256(f"{peer.device}:{entry[2].connection}:{entry[2].executor}:{document}".encode()).hexdigest()
                self.windows[canonical] = (*entry[:6], document)
                if getattr(self,"active_document",None)==canonical and self.current and self.current[:3]==(entry[0],entry[1],entry[2].generation):
                    self.current=entry[0],entry[1],entry[2].generation,entry[3]
                self._event(kind="resolved", id=body["id"], ok=True, window_key=canonical)
            elif body.get("ok") is True and document is None:
                self._event(kind="resolved", id=body["id"], ok=True, window_key=None)
            else:
                self._event(kind="resolved", id=body["id"], ok=False, code=body.get("code", "capture_failed"))
        elif kind == "finish":
            grant = self.allowed.get(task)
            if grant and grant.device == peer.device and grant.connection == peer.connection.connection_generation:
                self.finished(task)
        elif self.current:
            source,viewer,_,active = self.current
            if body.get("preview_id")==self.serial:
                if kind == "ready" and source is peer:
                    self._event(kind="ready", id=self.cast, width=body.get("width"), height=body.get("height"))
                elif kind == "drawn" and viewer is peer:
                    self.drawn = (self.serial, body.get("sequence"), time.monotonic())
                elif kind == "ack" and viewer is peer:
                    peer.busy = False
                    if peer.latest:
                        frame,peer.latest=peer.latest,None
                        peer.frame(frame)
                elif kind == "lost" and peer is source:
                    self._event(kind="lost", id=self.cast, code=body.get("code", "capture_failed"))
                elif kind == "visible" and peer is viewer:
                    source.control(kind="visible",preview_id=self.serial,visible=body["visible"] is True)

    async def serve(self, connection, receive, send):
        peer = Peer(connection)
        old = self.peers.get(peer.device)
        if old:
            old.task.cancel()
        self.peers[peer.device] = peer
        async def output():
            while True:
                packet = await peer.queue.get()
                if packet[:1] != b"{":
                    if (not self.current or self.current[1] is not peer or not self.live(peer)
                            or self.runtime.devices.generation != self.current[2]
                            or int.from_bytes(packet[:8], "big") != self.serial):
                        continue
                await asyncio.wait_for(send(packet), 5)
        sender=asyncio.create_task(output())
        sender.add_done_callback(lambda _: peer.task.cancel() if not sender.cancelled() else None)
        try:
            while True:
                self.handle(peer,await receive())
        finally:
            sender.cancel()
            await asyncio.gather(sender,return_exceptions=True)
            if self.peers.get(peer.device) is peer:
                self.peers.pop(peer.device, None)
            if self.current and peer in self.current[:2] or self.controller_scope and self.business_scope[2] == peer.device:
                self.stop()
                self.controller_scope = None
            if self.peers.get(peer.device) is peer:
                del self.peers[peer.device]

    def close(self):
        self.stop()
        if self.controller:
            self.controller.cancel()
        if self.local:
            self.local.cancel()
        for peer in self.peers.values():
            peer.task.cancel()


def register_preview(app,runtime,require_gateway,authorize):
    hub = runtime.window_preview = PreviewHub(runtime)
    if getattr(runtime,"device_router",None):
        runtime.device_router.window_preview = hub

    @app.websocket("/v1/window-preview")
    async def preview(websocket:WebSocket):
        try:
            require_gateway(websocket)
            query = websocket.query_params
            if len(query.multi_items())!=4 or set(query)!={"protocol_version","cycle_id","connection_generation","executor_generation"}:
                raise ValueError
            payload={k:v if k=="cycle_id" else int(v) for k,v in query.items()}
            if payload["protocol_version"]!=2 or payload["cycle_id"]!="window_preview_v2":
                raise ValueError
            authorize(runtime,websocket,payload,method="GET")
            device=runtime.devices.connection(websocket.headers.get("x-voice-terminal-device-id",""))
            if (not device or not device.connected or "window_preview_v2" not in device.capabilities
                    or runtime.devices.is_server(device.device_id) or getattr(runtime,"application_initializing",False)
                    or device.connection_generation!=payload["connection_generation"]
                    or device.executor_generation!=payload["executor_generation"]
                    or websocket.headers.get("x-voice-terminal-core-session-id")!=runtime.core_session_id):
                raise ValueError
            await websocket.accept()
            await hub.serve(device,websocket.receive_bytes,websocket.send_bytes)
        except (ValueError,TypeError,KeyError,HTTPException,WebSocketDisconnect):
            pass
        finally:
            try:
                await websocket.close()
            except (RuntimeError,OSError):
                pass
