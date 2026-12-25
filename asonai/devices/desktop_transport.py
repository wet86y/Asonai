"""Desktop helper transport（桌面辅助传输）：本机动作经 Tauri（桌面框架）受管进程执行。"""
from __future__ import annotations

import asyncio
from time import monotonic
from uuid import uuid4
from collections.abc import Awaitable, Callable
from typing import Any

from .desktop_cua import PROGRAM_TIMEOUT_MS
from .file_transfer import DeviceFileTransferError, DeviceFileTransferStore, device_file_transfer_id
from .router import DeviceOutcomeUnknown, DeviceRequest, DeviceResponse, DeviceUnavailable

HelperRequest = Callable[[str, str, dict[str, Any], int, int, int], Awaitable[dict[str, Any]]]


class LocalDesktopHelperTransport:
    """LocalDesktopHelperTransport（本机桌面传输）：不读取凭据或回退到其他设备。"""

    def __init__(self, send: HelperRequest, *, device_id: str = "server", timeout_ms: int | None = None,
                 file_store: DeviceFileTransferStore | None = None) -> None:
        if not callable(send) or not isinstance(device_id, str) or not device_id or device_id != device_id.strip():
            raise ValueError("本机桌面传输入口或设备编号无效。")
        if timeout_ms is not None and (type(timeout_ms) is not int or not 1 <= timeout_ms <= 600_000):
            raise ValueError("本机桌面操作时限必须为 1 至 600000 毫秒。")
        self._send = send
        self._file_store = file_store
        self.device_id = device_id
        self.timeout_ms = timeout_ms or 30_000
        self.program_timeout_ms = timeout_ms or PROGRAM_TIMEOUT_MS
        self._cua_probe: asyncio.Task[bool] | None = None
        self._cua_target: tuple[int, int] | None = None
        self._cua_until = 0.0
        self._cua_ready = False

    def cua_ready(self, connection: Any) -> bool:
        """cua_ready（电脑操控可用）：只发布当前设备和执行器代次通过健康检查的能力。"""
        return (connection.device_id == self.device_id and connection.connected and self._cua_ready
                and self._cua_target == (connection.connection_generation, connection.executor_generation)
                and monotonic() < self._cua_until)

    def probe_cua(self, connection: Any) -> asyncio.Task[bool] | None:
        """probe_cua（后台就绪探测）：不阻塞媒体、普通桌面能力及设备页面。"""
        if not connection or not connection.connected or connection.device_id != self.device_id:
            return None
        key = (connection.connection_generation, connection.executor_generation)
        if self._cua_target == key and self._cua_probe is not None:
            # 同代成功结果提前五秒刷新。沿用旧证据只到原到期时刻，失败立即撤销。
            refresh_at = self._cua_until - (5 if self._cua_ready else 0)
            if not self._cua_probe.done() or monotonic() < refresh_at:
                return self._cua_probe
        else:
            self._cua_target, self._cua_ready, self._cua_until = key, False, 0.0

        async def probe() -> bool:
            request_id = uuid4().hex
            try:
                reply = await self._send(request_id, "cua.health", {}, self.timeout_ms, *key)
                data = reply.get("result")
                generation = data.get("generation") if isinstance(data, dict) else None
                ready = (type(reply.get("protocol_version")) is int and reply["protocol_version"] == 1
                         and reply.get("request_id") == request_id and reply.get("ok") is True
                         and reply.get("outcome_unknown", False) is False and isinstance(data, dict)
                         and type(data.get("version")) is int and data["version"] == 1
                         and isinstance(generation, str) and 0 < len(generation) <= 128 and "\0" not in generation)
            except Exception:
                ready = False
            if self._cua_probe is asyncio.current_task():
                self._cua_ready = ready
                self._cua_until = monotonic() + (30 if ready else 5)
            return ready

        self._cua_probe = asyncio.create_task(probe())
        return self._cua_probe

    @staticmethod
    def _response(request: DeviceRequest, *, succeeded: bool, result: Any) -> DeviceResponse:
        return DeviceResponse(
            request_id=request.request_id,
            device_id=request.device_id,
            core_session_id=request.core_session_id,
            task_id=request.task_id,
            connection_generation=request.connection_generation,
            executor_generation=request.executor_generation,
            succeeded=succeeded,
            result=result,
        )

    async def _send_step(self, request: DeviceRequest, request_id: str, operation: str,
                         arguments: dict[str, Any]) -> dict[str, Any]:
        try:
            timeout = self.program_timeout_ms if operation == "desktop.execute" else self.timeout_ms
            response = await self._send(request_id, operation, arguments, timeout,
                                        request.connection_generation, request.executor_generation)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            raise DeviceOutcomeUnknown("本机桌面操作未能取得回执，结果未知。") from exc
        if (not isinstance(response, dict)
                or type(response.get("protocol_version")) is not int or response["protocol_version"] != 1
                or response.get("request_id") != request_id
                or type(response.get("ok")) is not bool):
            raise DeviceOutcomeUnknown("本机桌面回执与原任务编号不匹配，结果未知。")
        if response.get("outcome_unknown") is True:
            if (operation == "desktop.execute" and not response["ok"] and isinstance(response.get("error"), dict)
                    and response["error"].get("code") == "DESKTOP_OUTCOME_UNKNOWN"
                    and isinstance(response["error"].get("generation"), str)):
                return response  # 保留原生代次和未知证据，由统一台账持久化，不重派。
            raise DeviceOutcomeUnknown("桌面执行已派发但结果未知，请查询原任务，不要重做。")
        return response

    async def cancel_batch(self, request: DeviceRequest) -> None:
        if request.operation != "desktop.execute" or request.device_id != self.device_id:
            raise DeviceUnavailable("只能中止本设备原批次。")
        await self._send(uuid4().hex, "desktop.cancel", {"task_id": request.task_id}, 1500,
                         request.connection_generation, request.executor_generation)

    async def execute(self, request: DeviceRequest) -> DeviceResponse:
        """execute（执行）：使用原任务编号，迟到、畸形及断线结果均不重发。"""
        if request.device_id != self.device_id:
            raise DeviceUnavailable("本机桌面传输拒绝其他设备目标。")
        if not isinstance(request.arguments, dict):
            raise DeviceUnavailable("本机桌面操作参数必须是对象。")
        if request.operation == "file.write":
            args = request.arguments
            if (self._file_store is None or request.device_id != self.device_id
                    or set(args) != {"transfer_id", "path", "bytes", "sha256"}
                    or args["transfer_id"] != device_file_transfer_id(request, request.request_id)):
                raise DeviceUnavailable("缺少与本机原任务匹配的文件票据。")
            try:
                result = await asyncio.to_thread(self._file_store.commit_local_file,
                    transfer_id=args["transfer_id"], device_id=request.device_id,
                    connection_generation=request.connection_generation, executor_generation=request.executor_generation,
                    target_path=args["path"], expected_bytes=args["bytes"], expected_sha256=args["sha256"])
            except DeviceFileTransferError as exc:
                return self._response(request, succeeded=False, result={"error": str(exc)})
            return self._response(request, succeeded=True, result=result)
        response = await self._send_step(request, request.task_id, request.operation, request.arguments)
        return self._response(request, succeeded=response["ok"],
                              result=response.get("result") if response["ok"] else response.get("error"))
