"""Device task routing（设备任务路由）：固定目标并保存未知执行结果。"""
from __future__ import annotations
from .. import agent_debug

import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Protocol
from uuid import uuid4

from .desktop_cua import (CUA_CAPABILITY, NATIVE_DEVICE_OPERATIONS, PROGRAM_REQUEST_BYTES,
                          PROGRAM_RESPONSE_BYTES, is_program_readiness_query)
from .manager import DeviceConnection, Devices
from .task_journal import DeviceTaskJournal, TaskConflict, TaskRecord


def _snapshot_json(value: Any, *, maximum_bytes: int = 256 * 1024) -> Any:
    """_snapshot_json（冻结请求内容）：台账与设备执行必须使用同一份数据。"""
    try:
        encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        if len(encoded.encode("utf-8")) > maximum_bytes:
            raise ValueError("设备消息超过允许的大小。")
        return json.loads(encoded)
    except (TypeError, RecursionError) as exc:
        raise ValueError("设备消息不是有效 JSON（结构化数据）。") from exc


class DeviceUnavailable(RuntimeError):
    """DeviceUnavailable（设备不可用）：请求尚未受理或等待原任务结果。"""


class DeviceTargetChanged(DeviceUnavailable):
    """DeviceTargetChanged（执行目标代次已变化）：本次请求尚未派发。"""


class DeviceOutcomeUnknown(RuntimeError):
    """DeviceOutcomeUnknown（设备执行结果未知）：不能自动重做。"""


@dataclass(frozen=True)
class DeviceRequest:
    """DeviceRequest（设备请求）：每个动作绑定固定设备与连接代次。"""

    request_id: str  # request_id（控制请求编号）。
    device_id: str  # device_id（固定设备编号）。
    core_session_id: str  # core_session_id（权威核心运行编号）。
    task_id: str  # task_id（持久设备任务编号，本路由与请求编号一致）。
    connection_generation: int  # connection_generation（设备连接代次）。
    executor_generation: int  # executor_generation（设备执行器代次）。
    operation: str  # operation（操作编号）。
    arguments: Any  # arguments（已冻结的 JSON 参数）。


@dataclass(frozen=True)
class DeviceResponse:
    """DeviceResponse（设备回执）：必须对应原请求与原设备执行器。"""

    request_id: str  # request_id（对应的控制请求编号）。
    device_id: str  # device_id（实际执行设备编号）。
    core_session_id: str  # core_session_id（对应的权威核心运行编号）。
    task_id: str  # task_id（对应的持久设备任务编号）。
    connection_generation: int  # connection_generation（原连接代次）。
    executor_generation: int  # executor_generation（原执行器代次）。
    succeeded: bool  # succeeded（设备操作是否成功）。
    result: Any  # result（纯 JSON 操作结果）。
    recorded: bool = False  # 配对端批次已在确认收存前写入原任务。
    unclaimed: bool = False  # 队列已撤回，设备从未领取。


class DeviceTransport(Protocol):
    """DeviceTransport（设备传输）：由已认证的设备连接实现。"""

    async def execute(self, request: DeviceRequest) -> DeviceResponse: ...


def cancelled_batch(request: DeviceRequest) -> DeviceResponse:
    """已确认未交给执行器的批次，保留首步未派发证据。"""
    args = request.arguments if isinstance(request.arguments, dict) else {}
    total = len(args.get("params", {}).get("steps", [])) if args.get("method") == "batch" else 1
    return DeviceResponse(request.request_id, request.device_id, request.core_session_id, request.task_id,
                          request.connection_generation, request.executor_generation, False, {
        "code": "PROGRAM_NOT_DISPATCHED", "executed": False,
        **({"generation": args["generation"]} if "generation" in args else {}),
        "evidence": {"status": "cancelled", "total_steps": total, "completed_steps": [
            {"index": 0, "status": "cancelled", "dispatched": False, "code": "BATCH_CANCELLED"}]},
    }, unclaimed=True)


class DeviceRouter:
    """DeviceRouter（设备路由）：调用者负责认证和动作授权。"""

    def __init__(self, registry: Devices, journal: DeviceTaskJournal, *, run_id: str | None = None, material_store=None) -> None:
        self.registry = registry
        self.journal = journal
        self.run_id = run_id or uuid4().hex
        self.material_store = material_store
        self._connections: dict[str, tuple[DeviceConnection, DeviceTransport]] = {}
        self.on_retire: Callable[[DeviceConnection], None] | None = None
        self._late_batches: set[asyncio.Task] = set()
        self._batch_stops: dict[str, tuple[DeviceConnection, asyncio.Event]] = {}
        self._task_queryers: dict[str, Callable[[str], Awaitable[dict[str, Any]]]] = {}
        self._lock = asyncio.Lock()

    def register_task_queryer(
        self, device_id: str, queryer: Callable[[str], Awaitable[dict[str, Any]]],
    ) -> None:
        """register_task_queryer（绑定只读回执查询）：仅注册查询函数，不派发设备动作。"""
        if not isinstance(device_id, str) or not device_id or device_id != device_id.strip():
            raise ValueError("原任务查询设备编号无效。")
        if not callable(queryer):
            raise TypeError("原任务查询接口必须可调用。")
        self._task_queryers[device_id] = queryer

    async def connect(self, device_id: str, transport: DeviceTransport) -> DeviceConnection:
        """connect（登记连接）：只能由已经验证设备身份的调用者使用。"""
        async with self._lock:
            connection = self.registry.connect(device_id)
            self._bind_transport(connection, transport)
            return connection

    @agent_debug.observe_operation
    async def attach_transport(self, device_id: str, transport: DeviceTransport) -> DeviceConnection:
        """attach_transport（绑定已登记传输）：不改变连接租约或当前交互设备。"""
        # Protocol（协议）未声明 runtime_checkable；检查运行时所需的公开方法。
        if not callable(getattr(transport, "execute", None)):
            raise TypeError("设备传输缺少 execute（执行）接口。")
        async with self._lock:
            connection = self.registry.connection(device_id)
            if connection is None or not connection.connected:
                raise DeviceUnavailable("目标设备未登记或未连接。")
            self._bind_transport(connection, transport)
            return connection

    async def has_transport(self, device_id: str) -> bool:
        """has_transport（查询已认证执行通道）：不创建、续租或切换设备连接。"""
        async with self._lock:
            entry = self._connections.get(device_id)
            if entry is None:
                return False
            connection, transport = entry
            is_connected = getattr(transport, "is_connected", None)
            return (connection.connected
                    and self.registry.connection(device_id) == connection
                    and (not callable(is_connected) or is_connected() is True))

    @agent_debug.observe_operation
    async def disconnect(self, device_id: str, connection_generation: int) -> bool:
        """disconnect（断开连接）：旧连接不能清除已替换的连接。"""
        async with self._lock:
            if not self.registry.disconnect(device_id, connection_generation):
                return False
            current = self._connections.get(device_id)
            if current is not None and current[0].connection_generation == connection_generation:
                self._retire_batches(current[0])
                self._connections.pop(device_id, None)
            return True

    async def restart_executor(self, device_id: str, connection_generation: int,
                               transport: DeviceTransport) -> DeviceConnection:
        """restart_executor（重建执行器）：保留连接，替换执行器并隔离旧回执。"""
        async with self._lock:
            current = self._connections.get(device_id)
            if current is None or current[0].connection_generation != connection_generation:
                raise DeviceUnavailable("目标设备连接已失效。")
            if self.registry.connection(device_id) != current[0]:
                raise DeviceUnavailable("设备连接或执行器状态已变化。")
            connection = self.registry.restart_executor(device_id, connection_generation)
            self._bind_transport(connection, transport)
            return connection

    def _bind_transport(self, connection: DeviceConnection, transport: DeviceTransport) -> None:
        previous = self._connections.get(connection.device_id)
        if previous and previous[0] != connection:
            self._retire_batches(previous[0])
        self._connections[connection.device_id] = (connection, transport)

    def _retire_batches(self, connection: DeviceConnection) -> None:
        if self.on_retire:
            self.on_retire(connection)
        for owner, stop in self._batch_stops.values():
            if owner == connection:
                stop.set()

    async def store_batch_receipt(self, task_id, device_id, run_id, succeeded, result):
        """保存原批次的已知结果或未知前缀。配对端确认和本机迟到收存共用此入口。"""
        if not succeeded and isinstance(result, dict) and result.get("code") == "DESKTOP_OUTCOME_UNKNOWN":
            if not await asyncio.to_thread(self.journal.retain_unknown_batch, task_id, device_id, run_id, result):
                raise DeviceUnavailable("部分批次证据未能登记到原任务。")
        elif not await asyncio.to_thread(self.journal.finish, task_id, run_id, succeeded=succeeded, result=result):
            record = await self.resolve_unknown_from_receipt(
                request_id=task_id, device_id=device_id, succeeded=succeeded, result=result)
            if not record or record.status != ("succeeded" if succeeded else "failed") or record.result != result:
                raise DeviceUnavailable("批次结果未能登记到原任务。")

    async def _save_late_batch(self, request, execution):
        # 本机管道有自己的超时。调用者先结束时仍收存原编号回执，绝不重新执行。
        try:
            response = await execution
            self._check_response(response, request)
            await self.store_batch_receipt(request.task_id, request.device_id, self.run_id,
                                           response.succeeded, _snapshot_json(response.result, maximum_bytes=PROGRAM_RESPONSE_BYTES))
        except (DeviceOutcomeUnknown, DeviceUnavailable, TimeoutError):
            return  # 没有可靠回执，原任务保持未知。

    async def _run_batch(self, transport, request, stop):
        if stop is not None and stop.is_set():
            return cancelled_batch(request)

        async def watch():
            await stop.wait()
            # 信号可能因断线无法送达。是否停止只认原任务回执。
            await asyncio.wait_for(transport.cancel_batch(request), timeout=2)

        watcher = asyncio.create_task(watch()) if stop is not None else None
        local = self.registry.is_server(request.device_id)
        execution = asyncio.create_task(transport.execute(request))
        try:
            return await asyncio.shield(execution) if local else await execution
        except asyncio.CancelledError:
            if stop is not None:
                stop.set()
            if local:
                late = asyncio.create_task(self._save_late_batch(request, execution))
                self._late_batches.add(late)
                late.add_done_callback(self._late_batches.discard)
            if watcher is not None:
                await asyncio.shield(asyncio.gather(watcher, return_exceptions=True))
            raise
        finally:
            if watcher is not None:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)

    @staticmethod
    def _check_response(response, request):
        if (not isinstance(response, DeviceResponse) or type(response.succeeded) is not bool
                or any(getattr(response, k) != getattr(request, k) for k in
                       ("request_id", "device_id", "core_session_id", "task_id", "connection_generation", "executor_generation"))):
            raise DeviceOutcomeUnknown("设备回执与原请求或设备代次不匹配。")

    async def read_transient(self, connection, request_id, operation, arguments, *, timeout_seconds=30, allow_failed=False):
        """Read-only session snapshot. Reuse the authenticated transport without a durable action receipt."""
        async with self._lock:
            entry = self._connections.get(connection.device_id)
            if entry is None or entry[0] != connection or self.registry.connection(connection.device_id) != connection:
                raise DeviceTargetChanged("资料目标设备已变化")
            transport = entry[1]
        request = DeviceRequest(request_id, connection.device_id, self.run_id, request_id,
                                connection.connection_generation, connection.executor_generation,
                                operation, _snapshot_json(arguments))
        scene = operation in {"tree", "window.capture"} and request_id.startswith("scene-")
        if not scene and operation not in {"cua.visual", "cua.watch", "desktop.material", "audio.record", "audio.record.stop"}:
            raise DeviceUnavailable("此操作不属于瞬时材料任务")
        response = await asyncio.wait_for(transport.execute(request), timeout_seconds)
        self._check_response(response, request)
        if self.registry.connection(connection.device_id) != connection:
            raise DeviceTargetChanged("资料回执所属设备已变化")
        if allow_failed:
            return response
        if not response.succeeded:
            raise DeviceUnavailable(str(response.result)[:240])
        return response.result

    async def execute(self, *, request_id: str, device_id: str, operation: str,
                      arguments: Any, timeout_seconds: float = 30.0,
                      expected_connection: DeviceConnection | None = None,
                      batch_stop: asyncio.Event | None = None) -> TaskRecord:
        """execute（执行）：按指定连接快照受理并发送；重复请求只查询既有记录。"""
        indefinite_execution = timeout_seconds is None and operation == 'execution.run' and isinstance(arguments, dict) and arguments.get('tool') in {'pwsh', 'bash'}
        if not indefinite_execution and (isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, (int, float)) or not 0 < timeout_seconds <= 600):
            raise ValueError("设备操作超时必须大于零且不超过 600 秒。")
        arguments = _snapshot_json(arguments, maximum_bytes=PROGRAM_REQUEST_BYTES if operation == "desktop.execute" else 256 * 1024)
        # 已受理的请求在设备断线时仍可查询；begin 同时核对原目标和参数。
        existing = await asyncio.to_thread(self.journal.get, request_id)
        if existing is not None:
            record, _ = await asyncio.to_thread(
                self.journal.begin, request_id=request_id, device_id=device_id, operation=operation,
                arguments=arguments, run_id=self.run_id,
            )
            return record
        if operation.startswith("terminal."):
            raise DeviceUnavailable("device_terminal 新任务已退役，请使用统一命令工具；原任务仍可查询。")
        if operation in {"desktop.batch", "cua.apps", "cua.launch", "cua.program", "cua.control", "cua.validate", "cua.probe"}:
            raise DeviceUnavailable("旧桌面执行入口已退役，请使用官方应用与窗口对象；原任务仍可查询。")
        async with self._lock:
            entry = self._connections.get(device_id)
            if expected_connection is not None and (
                entry is None or entry[0] != expected_connection
                or self.registry.connection(device_id) != expected_connection
            ):
                raise DeviceTargetChanged("固定目标设备的连接或执行器代次已变化。")
            if entry is None:
                raise DeviceUnavailable("目标设备未连接。")
            connection, transport = entry
            # 未协商的客户端从未接收任务。先拒绝，避免将确定未派发误写成结果未知。
            if operation in {"desktop.focus_once","desktop.permission","desktop.assist_start","desktop.assist_stop"}:
                raise DeviceUnavailable("已退役运行时提权，请使用目标程序的启动设置。")
            if operation == "desktop.identity" and (arguments != {} or (
                    not self.registry.is_server(device_id) and "desktop_identity_v1" not in connection.capabilities)):
                raise DeviceUnavailable("身份查询参数无效或客户端不支持，操作未派发。")
            # 已有请求已在上方按原编号和参数查询，本机桌面按独立的就绪探测准入。
            if (operation in NATIVE_DEVICE_OPERATIONS and not self.registry.is_server(device_id)
                    and CUA_CAPABILITY not in connection.capabilities):
                raise DeviceUnavailable("目标客户端未登记原生电脑操控能力，操作未派发。")
        begin_task = asyncio.create_task(asyncio.to_thread(
            self.journal.begin, request_id=request_id, device_id=device_id, operation=operation,
            arguments=arguments, run_id=self.run_id,
        ))
        try:
            record, created = await asyncio.shield(begin_task)
        except asyncio.CancelledError:
            # 数据库线程不能被取消；先确认是否受理，避免留下永远无法结算的已受理任务。
            try:
                _, created = await asyncio.shield(begin_task)
                if created:
                    await asyncio.shield(asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id))
            finally:
                raise
        if not created:
            return record
        start_task = asyncio.create_task(asyncio.to_thread(self.journal.start, request_id, self.run_id))
        try:
            started = await asyncio.shield(start_task)
        except asyncio.CancelledError:
            try:
                await asyncio.shield(start_task)
                await asyncio.shield(asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id))
            finally:
                raise
        except Exception as exc:
            try:
                await asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id)
            except Exception:
                pass  # 台账不可用时不假定任务尚未执行；调用方必须查询原请求。
            raise DeviceOutcomeUnknown("任务执行状态写入失败，请查询原请求。") from exc
        if not started:
            raise DeviceOutcomeUnknown("任务无法确认执行状态，请查询原请求。")
        material_binding = None
        dispatch_arguments = arguments
        needs_material = False
        if operation == "desktop.execute":
            method = arguments.get("method")
            needs_material = isinstance(method, str) and method in {"screenshot", "getState", "readText", "readTable", "listActions"}
            if method == "batch" and isinstance(arguments.get("params"), dict):
                params = arguments["params"]
                steps = params.get("steps")
                compact_actions = {"pressKey", "sendKeyEvent", "toggleMouse", "mouseMove", "click", "drag", "scroll"}
                needs_material = (params.get("feedback") is not False or not isinstance(steps, list) or any(
                    not isinstance(step, dict) or not isinstance(step.get("method"), str)
                    or step["method"] not in compact_actions for step in steps))
        if needs_material and not self.registry.is_server(device_id) and self.material_store is not None:
            from .file_transfer import device_file_transfer_id
            material_binding = dict(transfer_id=device_file_transfer_id(connection, request_id), device_id=device_id,
                connection_generation=connection.connection_generation, executor_generation=connection.executor_generation)
            preparation = asyncio.create_task(asyncio.to_thread(self.material_store.prepare_material_upload,
                **material_binding, maximum_bytes=PROGRAM_RESPONSE_BYTES))
            try:
                await asyncio.shield(preparation)
            except asyncio.CancelledError:
                await asyncio.gather(preparation, return_exceptions=True)
                try:
                    await asyncio.shield(asyncio.to_thread(self.material_store.close, **material_binding, missing_ok=True))
                except Exception:
                    logging.getLogger(__name__).warning("取消后的电脑结果材料清理失败。", exc_info=True)
                await asyncio.shield(asyncio.to_thread(self.journal.finish, request_id, self.run_id, succeeded=False,
                    result=cancelled_batch(DeviceRequest(request_id,device_id,self.run_id,request_id,
                        connection.connection_generation,connection.executor_generation,operation,arguments)).result))
                raise
            except Exception:
                # 远端没有材料票据仍能返回原操作证据，大正文由远端标记为不可用。
                logging.getLogger(__name__).warning("电脑结果材料容量未就绪，继续原操作。", exc_info=True)
                material_binding = None
            if material_binding:
                dispatch_arguments = {**arguments, "transfer_id": material_binding["transfer_id"]}
        request = DeviceRequest(request_id, device_id, self.run_id, request_id,
                                connection.connection_generation, connection.executor_generation,
                                operation, dispatch_arguments)
        readiness_query = is_program_readiness_query(operation, arguments)
        material_handed_off = False
        try:
            async with self._lock:
                current = self._connections.get(device_id)
                if (current is None or current[0] != connection
                        or self.registry.connection(device_id) != connection):
                    raise DeviceOutcomeUnknown("设备连接已变化，任务结果未知。")
                if operation == "desktop.execute":
                    if not readiness_query:
                        batch_stop = batch_stop or asyncio.Event()
                        self._batch_stops[request_id] = (connection, batch_stop)
                    if getattr(self, "window_preview", None):
                        self.window_preview.authorize(request)
            if operation == "desktop.execute":
                try:
                    if getattr(self, "window_preview", None):
                        self.window_preview.prepare(request)
                    if self.registry.connection(device_id) != connection:
                        if readiness_query:
                            raise DeviceOutcomeUnknown("就绪查询所属设备代次已失效。")
                        batch_stop.set()
                    # 只读就绪查询保留原代次和迟到回执，但不向共享原生程序发出取消命令。
                    response = await asyncio.wait_for(self._run_batch(transport, request, None if readiness_query else batch_stop),
                                                      timeout=float(timeout_seconds))
                finally:
                    if getattr(self,"window_preview",None):
                        self.window_preview.finished(request_id)
                    self._batch_stops.pop(request_id, None)
            else:
                response = await transport.execute(request) if indefinite_execution else await asyncio.wait_for(transport.execute(request), timeout=float(timeout_seconds))
            self._check_response(response, request)
            if not response.unclaimed:
                async with self._lock:
                    current = self._connections.get(device_id)
                    if (current is None or current[0] != connection
                            or self.registry.connection(device_id) != connection):
                        raise DeviceOutcomeUnknown("设备连接已变化，不能确认旧回执。")
            result = _snapshot_json(response.result, maximum_bytes=PROGRAM_RESPONSE_BYTES if operation == "desktop.execute" else 256*1024)
            if (operation == "desktop.execute" and not response.succeeded and isinstance(result, dict)
                    and result.get("code") == "DESKTOP_OUTCOME_UNKNOWN"):
                await asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id, evidence=result)
                material_handed_off = bool(material_binding and result.get("format") == "desktop-execute-json-v1")
                raise DeviceOutcomeUnknown("批次部分步骤已派发，后续结果未知，请查询原任务。")
            if not response.recorded and not await asyncio.to_thread(
                    self.journal.finish, request_id, self.run_id, succeeded=response.succeeded, result=result):
                raise DeviceOutcomeUnknown("任务结果未能写入原记录。")
            settled = await asyncio.to_thread(self.journal.get, request_id)
            if settled is None:
                raise DeviceOutcomeUnknown("任务结算记录不可用。")
            material_handed_off = bool(material_binding and isinstance(result, dict)
                                       and result.get("format") == "desktop-execute-json-v1")
            return settled
        except asyncio.CancelledError:
            await asyncio.shield(asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id))
            raise
        except Exception as exc:
            await asyncio.to_thread(self.journal.mark_unknown, request_id, self.run_id)
            if isinstance(exc, DeviceOutcomeUnknown):
                raise
            raise DeviceOutcomeUnknown("设备执行结果未确认，请查询原任务后再操作。") from exc
        finally:
            if material_binding and not material_handed_off:
                try:
                    await asyncio.shield(asyncio.to_thread(self.material_store.close, **material_binding, missing_ok=True))
                except Exception:
                    logging.getLogger(__name__).warning("电脑结果材料清理失败，保留原操作回执。", exc_info=True)

    async def query(self, *, request_id: str, device_id: str) -> TaskRecord | None:
        """query（只读原任务查询）：读台账及已缓存设备回执，不重派原操作。"""
        if (not isinstance(request_id, str) or not request_id or len(request_id) > 128
                or request_id != request_id.strip()):
            raise ValueError("请求编号无效。")
        if (not isinstance(device_id, str) or not device_id or len(device_id) > 128
                or device_id != device_id.strip()):
            raise ValueError("设备编号无效。")
        record = await asyncio.to_thread(self.journal.get, request_id)
        if record is not None and record.device_id != device_id:
            raise TaskConflict("原请求编号属于其他设备，拒绝跨设备查询。")
        if record is not None and record.status == "unknown":
            async with self._lock:
                entry = self._connections.get(device_id)
                transport = entry[1] if entry is not None else None
                registered_queryer = self._task_queryers.get(device_id)
            query_completed = registered_queryer or getattr(transport, "query_completed", None)
            if callable(query_completed):
                try:
                    remote = await query_completed(request_id)
                    if (isinstance(remote, dict) and remote.get("status") == "completed"
                            and type(remote.get("succeeded")) is bool):
                        result = _snapshot_json(remote.get("result"))
                        await asyncio.to_thread(
                            self.journal.resolve_unknown, request_id, device_id=device_id,
                            request_digest=record.request_digest,
                            succeeded=remote["succeeded"], result=result,
                        )
                        record = await asyncio.to_thread(self.journal.get, request_id)
                except Exception:
                    # 原设备没有可查询回执、连接已变或台账结算失败时仍保留 unknown。
                    record = await asyncio.to_thread(self.journal.get, request_id)
        return record

    async def resolve_unknown_from_receipt(
        self, *, request_id: str, device_id: str, succeeded: bool, result: Any,
    ) -> TaskRecord | None:
        """resolve_unknown_from_receipt（提交原设备晚到回执）：匹配设备及原请求摘要后更新未知行。"""
        if type(succeeded) is not bool:
            raise ValueError("原设备回执状态必须为布尔值。")
        for attempt in range(20):
            record = await asyncio.to_thread(self.journal.get, request_id)
            if record is None:
                return None
            if record.device_id != device_id:
                raise TaskConflict("晚到设备回执目标与原任务不匹配。")
            result = _snapshot_json(result, maximum_bytes=PROGRAM_RESPONSE_BYTES if record.operation == "desktop.execute" else 256*1024)
            if record.status == "unknown":
                await asyncio.to_thread(
                    self.journal.resolve_unknown, request_id, device_id=device_id,
                    request_digest=record.request_digest, succeeded=succeeded, result=result,
                )
                return await asyncio.to_thread(self.journal.get, request_id)
            if record.status in {"succeeded", "failed"}:
                return record
            # The original router waiter may still be committing its result or timeout state.
            if attempt < 19:
                await asyncio.sleep(0.005)
        return await asyncio.to_thread(self.journal.get, request_id)
