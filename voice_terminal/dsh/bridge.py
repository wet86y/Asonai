"""Authenticated Voice Terminal side of the first-party DSH Shadow Bridge."""
from __future__ import annotations
from .. import agent_debug

import asyncio
import hashlib
import json
import logging
import math
import os
import secrets
import time
import urllib.error
from urllib.parse import urlsplit
import urllib.request
import uuid
from collections.abc import Mapping
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Awaitable, Callable, Literal

from ..core.events import utc_now_iso
from ..session.contracts import EVENT_IDEMPOTENCY_WINDOW
from ..shadow_agent.contracts import (
    ShadowContextFrame,
    ShadowContextSnapshot,
    ShadowContextUpdate,
    ShadowEvent,
    WakeResult,
)
from ..shadow_agent.projection import ShadowContextSource
from .activity_observation import DshActivityObservation


BRIDGE_PROTOCOL_VERSION = "2.0"
log = logging.getLogger(__name__)

BridgeResult = Literal[
    "accepted", "duplicate", "stale", "resync_required", "conflict",
    "not_found", "unauthorized",
]
EventSink = Callable[[list[ShadowEvent]], Awaitable[None]]
ActivitySink = Callable[[list[dict[str, Any]]], Awaitable[None]]
AvailabilityWaiter = Callable[[], Awaitable[bool]]


class DshBridgeError(RuntimeError):
    """A protocol or transport failure without sensitive response material."""

    def __init__(
        self, message: str, *, operation: str | None = None,
        request_id: str | None = None, transport: bool = False,
    ) -> None:
        super().__init__(message)
        self.operation = operation
        self.request_id = request_id
        self.transport = bool(transport)


class DshSessionUnavailable(DshBridgeError):
    """原 DSH 会话明确消失或原生归档，允许当前请求重新解析绑定。"""

    def __init__(self, message: str, *, replay_safe: bool = True) -> None:
        super().__init__(message)
        self.replay_safe = replay_safe  # replay_safe（当前请求可安全重发）：回执丢失后原会话失效时为假。


def new_bridge_token() -> str:
    return secrets.token_urlsafe(48)


def _frame(frame: ShadowContextFrame) -> dict[str, Any]:
    return {
        "revision": frame.revision,
        "origin": frame.origin,
        "kind": frame.kind,
        "content": frame.content,
    }


def _safe_identifier(value: str, *, field: str) -> str:
    raw = str(value)
    value = raw.strip()
    if not value or len(value) > 160 or any(char in value for char in "\r\n\0"):
        raise DshBridgeError(f"invalid {field}")
    if value != raw:
        raise DshBridgeError(f"invalid {field}")
    return value


def _safe_activity_text(value: Any, *, limit: int) -> str:
    """Sanitize bounded activity text（净化并限制单槽活动文本长度）。"""
    if not isinstance(value, str):
        return ""
    cleaned = "".join(
        char if char in "\n\r\t" or ord(char) >= 32 else " "
        for char in value
    )
    return cleaned[:limit]


def _strict_text(value: Any, *, field: str, maximum: int) -> str:
    if not isinstance(value, str):
        raise DshBridgeError(f"invalid {field}")
    text = value.strip()
    if not text or len(text) > maximum:
        raise DshBridgeError(f"invalid {field}")
    return text


def _strict_control_request(payload: dict[str, Any], extra_fields: set[str]) -> str:
    """校验控制回调的身份字段，返回 request_id（幂等请求编号）。"""
    expected = {
        "protocol_version", "request_id", "voice_session_id", "dsh_session_id",
        "epoch", "context_revision", "activation_id",
    } | extra_fields
    if set(payload) != expected or payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION:
        raise DshBridgeError("控制回调字段或协议版本无效。")
    for field in ("request_id", "voice_session_id", "dsh_session_id", "activation_id"):
        if not isinstance(payload[field], str):
            raise DshBridgeError("控制回调身份字段无效。")
        _safe_identifier(payload[field], field=field)
    for field, minimum in (("epoch", 1), ("context_revision", 0)):
        if type(payload[field]) is not int or payload[field] < minimum:
            raise DshBridgeError("控制回调的会话代次或上下文修订号无效。")
    return payload["request_id"]


def _strict_event(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalize one Bridge 2.0 discriminated event without compatibility aliases."""

    allowed_envelope = {
        "protocol_version", "request_id", "event_id", "voice_session_id",
        "dsh_session_id", "epoch", "context_revision", "activation_id", "event",
    }
    unread = payload.get("unread_revision", 0)
    if (type(unread) is not int or unread < 0 or type(payload.get("context_revision")) is not int
            or unread > payload["context_revision"]):
        raise DshBridgeError("未读上下文修订无效")
    if set(payload) - {"unread_revision"} != allowed_envelope:
        raise DshBridgeError("invalid shadow.event envelope")
    if payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION:
        raise DshBridgeError("unsupported protocol version")
    for field in (
        "request_id", "event_id", "voice_session_id", "dsh_session_id", "activation_id",
    ):
        value = payload.get(field)
        if not isinstance(value, str):
            raise DshBridgeError(f"invalid {field}")
        _safe_identifier(value, field=field)
    for field, minimum in (("epoch", 0), ("context_revision", 0)):
        value = payload.get(field)
        if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
            raise DshBridgeError(f"invalid {field}")
    raw = payload.get("event")
    if not isinstance(raw, dict) or not isinstance(raw.get("type"), str):
        raise DshBridgeError("invalid event")
    event_type = raw["type"]
    if event_type == "progress":
        expected = {"type", "text"}
        event = {"type": event_type, "text": _strict_text(raw.get("text"), field="text", maximum=512)}
    elif event_type == "information":
        expected = {"type", "text"}
        event = {"type": event_type, "text": _strict_text(raw.get("text"), field="text", maximum=2000)}
    elif event_type == "input_required":
        expected = {"type", "question", "options"}
        options = raw.get("options")
        if not isinstance(options, list) or len(options) > 8:
            raise DshBridgeError("invalid options")
        event = {
            "type": event_type,
            "question": _strict_text(raw.get("question"), field="question", maximum=1000),
            "options": [
                _strict_text(item, field=f"options[{index}]", maximum=200)
                for index, item in enumerate(options)
            ],
        }
    elif event_type == "result":
        expected = {"type", "text"}
        event = {"type": event_type, "text": _strict_text(raw.get("text"), field="text", maximum=8000)}
    elif event_type == "no_action":
        expected = {"type"} if "reason" not in raw else {"type", "reason"}
        event = {"type": event_type}
        if "reason" in raw:
            event["reason"] = _strict_text(raw.get("reason"), field="reason", maximum=500)
    elif event_type == "failed":
        expected = {"type", "message", "code", "infrastructure"}
        if not isinstance(raw.get("infrastructure"), bool):
            raise DshBridgeError("invalid infrastructure")
        event = {
            "type": event_type,
            "message": _strict_text(raw.get("message"), field="message", maximum=2000),
            "code": _strict_text(raw.get("code"), field="code", maximum=128),
            "infrastructure": raw["infrastructure"],
        }
    else:
        raise DshBridgeError("unknown event type")
    if set(raw) != expected:
        raise DshBridgeError("event contains unknown or inapplicable fields")
    return event


@dataclass
class DshSessionMapping:
    schema_version: int  # 映射结构版本：固定为 2，不读取旧结构。
    voice_session_id: str  # Voice 会话标识：本地语音会话的主键。
    backend: str  # 后端类型：当前固定为 dsh。
    dsh_session_id: str  # DSH 会话标识：同一语音会话跨进程复用的绑定。
    epoch: int  # 会话代次：与 Voice 权威上下文一致。
    state: str  # 映射状态：active、idle、waiting_user、failed 或 retired。
    last_applied_revision: int  # 已应用修订号：DSH 已同步的最新 Voice 上下文版本。
    last_activation_id: str | None  # 当前激活标识：无活动任务时为空。
    last_terminal_activation_id: str | None  # 最后终态激活标识：供重启后确认终态重放。
    last_terminal_dsh_session_id: str | None  # 终态来源 DSH 会话标识：供旧绑定回执校验。
    last_terminal_event_id: str | None  # 最后终态事件标识：限制仅确认最近一条终态重放。
    last_terminal_event_digest: str | None  # 终态正文摘要：判断重放正文是否完全一致。
    created_at: float  # 创建时间：本地映射创建时间戳。
    updated_at: float  # 更新时间：本地映射最后写入时间戳。
    retired_at: float | None = None  # 退役时间：绑定退役时记录的时间戳。
    control_generation: int = 0  # 控制撤销水位，独立于上下文修订与会话 epoch。
    session_created: bool = True  # session_created（后台身份已创建）：旧映射默认已创建；新候选失败后复用原编号重试。
    recoverable_terminal: dict[str, Any] | None = None  # recoverable_terminal（仅供旧终态首次受理的身份，不授予执行权限）。
    last_cancelled_activation_id: str | None = None  # last_cancelled_activation_id（最近撤销的激活，禁止定时回调重新接管）。


class DshMappingStore:
    """Project-private, non-sensitive, atomic Voice↔DSH binding store."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = asyncio.Lock()

    async def load(self, voice_session_id: str) -> DshSessionMapping | None:
        async with self._lock:
            rows = await asyncio.to_thread(self._read)
            row = rows.get(voice_session_id)
            if not isinstance(row, dict):
                return None
            # 旧门禁的可选水位不再参与运行；保留原绑定和终态回执。
            retired = {"gate_queued_revision", "gate_claimed_revision", "gate_deferred_revision"}
            return DshSessionMapping(**{key: value for key, value in row.items() if key not in retired})

    async def save(self, mapping: DshSessionMapping) -> None:
        async with self._lock:
            rows = await asyncio.to_thread(self._read)
            rows[mapping.voice_session_id] = asdict(mapping)
            await asyncio.to_thread(self._write, rows)

    def _read(self) -> dict[str, Any]:
        if not self.path.is_file():
            return {}
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise DshBridgeError("DSH mapping state is unreadable") from None
        if not isinstance(value, dict) or value.get("schema_version") != 2:
            raise DshBridgeError("DSH mapping schema is unsupported")
        sessions = value.get("sessions")
        if not isinstance(sessions, dict):
            raise DshBridgeError("DSH mapping state is malformed")
        return sessions

    def _write(self, sessions: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(f".{self.path.name}.{uuid.uuid4().hex}.tmp")
        payload = json.dumps(
            {"schema_version": 2, "sessions": sessions},
            ensure_ascii=False, sort_keys=True, indent=2,
        )
        temporary.write_text(payload, encoding="utf-8")
        os.replace(temporary, self.path)


class DshBridgeClient:
    """Small strict client; every DSH operation stays behind the plugin route."""

    def __init__(self, *, origin: str, token: str, timeout_ms: int = 15000) -> None:
        if len(token) < 32:
            raise ValueError("DSH Bridge token is too short")
        self._token = token
        self.timeout_s = timeout_ms / 1000
        self._origin = ""
        self.set_origin(origin)

    @property
    def origin(self) -> str:
        """origin（桥接服务来源）：实际端口由受管 DSH 子进程启动行确定。"""
        return self._origin

    def set_origin(self, origin: str) -> None:
        """Update the authenticated loopback origin（更新受认证的回环来源）after port binding."""
        try:
            address = urlsplit(origin)
            port = address.port
        except ValueError as exc:
            raise ValueError("DSH Bridge origin is invalid") from exc
        if (address.scheme != "http" or address.hostname != "127.0.0.1"
                or port is None or not 1 <= port <= 65535
                or address.username or address.password or address.path not in ("", "/")
                or address.query or address.fragment):
            raise ValueError("DSH Bridge origin must be a loopback HTTP origin with a bound port")
        self._origin = f"http://127.0.0.1:{port}"

    async def health(self) -> dict[str, Any]:
        return await self._request("GET", "health", None)

    async def manage_execution_hosts(self, payload: dict[str, Any]) -> dict[str, Any]:
        """manage_execution_hosts（独立主机管理）不创建语音会话，不记录受管连接配置。"""
        result = await self._request("POST", "host.execution.manage", payload)
        if (result.get("protocol_version") != BRIDGE_PROTOCOL_VERSION
                or result.get("result") != "accepted"
                or not isinstance(result.get("directory"), dict)):
            raise DshBridgeError("独立执行主机管理回执无效", operation="host.execution.manage")
        return result["directory"]

    async def sync_minimax(self, api_key: str, *, initialize: bool) -> dict[str, Any]:
        """sync_minimax（共享凭据同步）：仅通过已认证的本机桥接传递，不返回密钥。"""
        result = await self._request("POST", "host.minimax.sync", {"api_key": api_key, "initialize": initialize})
        if result.get("result") != "accepted" or result.get("bootstrap_version") != 2:
            raise DshBridgeError("MiniMax 配置同步未确认，稍后重试")
        return result

    async def retire_observation_cycle(self, cycle_id: str) -> dict[str, Any]:
        """宿主级观察回收：只传cycle_id（周期标识），不附加普通会话请求外层。"""
        result = await self._request("POST", "host.observation.retire", {"cycle_id": cycle_id})
        log.info("dsh.bridge operation=host.observation.retire cycle_id=%s result=%s",
                 cycle_id, result.get("result"))
        if result.get("protocol_version") != BRIDGE_PROTOCOL_VERSION or result.get("result") != "accepted":
            raise DshBridgeError("DSH（后台代理宿主）观察周期回收未确认", operation="host.observation.retire")
        return result

    @agent_debug.observe_operation
    async def call(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        request_id = str(payload.get("request_id") or uuid.uuid4())
        body = {
            "protocol_version": BRIDGE_PROTOCOL_VERSION,
            "request_id": request_id,
            **payload,
        }
        started = time.monotonic()
        try:
            response = await self._request("POST", operation, body)
        except DshBridgeError as exc:
            elapsed_ms = round((time.monotonic() - started) * 1000, 1)
            log.warning(
                "dsh.bridge operation=%s request_id=%s context_revision=%s "
                "activation_id=%s elapsed_ms=%s result=error transport=%s error=%s",
                operation, request_id, body.get("context_revision"),
                body.get("activation_id"), elapsed_ms, exc.transport, exc,
            )
            if exc.operation is None:
                exc.operation = operation
            if exc.request_id is None:
                exc.request_id = request_id
            raise
        if response.get("protocol_version") != BRIDGE_PROTOCOL_VERSION:
            raise DshBridgeError(
                "DSH Bridge protocol mismatch", operation=operation,
                request_id=request_id,
            )
        log.info(
            "dsh.bridge operation=%s request_id=%s context_revision=%s "
            "activation_id=%s elapsed_ms=%s result=%s",
            operation, request_id, body.get("context_revision"),
            body.get("activation_id"),
            round((time.monotonic() - started) * 1000, 1), response.get("result"),
        )
        return response

    async def task_api(
        self, method: str, path: str, payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call the DSH-owned task catalog（DSH 管理的任务目录）."""
        return await asyncio.to_thread(self._task_api_sync, method, path, payload)

    def _task_api_sync(
        self, method: str, path: str, payload: dict[str, Any] | None,
    ) -> dict[str, Any]:
        if not path.startswith("tasks") or ".." in path:
            raise DshBridgeError("invalid task path")
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            f"{self.origin}/api/voice-terminal-wake/v1/{path}",
            data=data, method=method,
            headers={
                "Authorization": f"Bearer {self._token}",
                "Accept": "application/json",
                **({"Content-Type": "application/json"} if data is not None else {}),
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_s) as response:
                # 任务目录包含各项的有界历史，合计可以超过单条回执的读取上限。
                catalog = method == "GET" and path == "tasks"
                raw = response.read() if catalog else response.read(2 * 1024 * 1024 + 1)
                if not catalog and len(raw) > 2 * 1024 * 1024:
                    raise DshBridgeError("DSH task response exceeds size limit")
                value = json.loads(raw)
        except urllib.error.HTTPError as exc:
            try:
                detail = json.loads(exc.read(8192)).get("detail", "任务请求失败。")
            except (ValueError, AttributeError):
                detail = "任务请求失败。"
            error = DshBridgeError(str(detail)[:500])
            error.status_code = exc.code
            raise error from None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            raise DshBridgeError(f"DSH task API failed: {type(exc).__name__}") from None
        if not isinstance(value, dict):
            raise DshBridgeError("DSH task API returned a non-object response")
        return value

    async def _request(
        self, method: str, operation: str, payload: dict[str, Any] | None,
    ) -> dict[str, Any]:
        if operation == "session.compact" and payload and payload.get("mode") == "manual":
            # 一次连接等待两个真实提交回执；正常桥接的短读取超时不截断全量模型请求。
            import httpx
            timeout = httpx.Timeout(self.timeout_s, read=None)
            try:
                async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                    async with client.stream(method, f"{self.origin}/api/voice-terminal-shadow/v1/{operation}",
                            json=payload, headers={"Authorization": f"Bearer {self._token}"}) as response:
                        if response.status_code >= 500:
                            raise DshBridgeError(f"DSH Bridge HTTP failure: {response.status_code}", transport=True)
                        raw = bytearray()
                        async for block in response.aiter_bytes():
                            raw.extend(block)
                            if len(raw) > 2 * 1024 * 1024:
                                raise DshBridgeError("DSH Bridge response exceeds limit")
                value = json.loads(raw)
                if not isinstance(value, dict):
                    raise DshBridgeError("DSH Bridge returned a non-object response")
                return value
            except (httpx.HTTPError, ValueError) as exc:
                raise DshBridgeError(f"DSH 压缩回执读取失败：{type(exc).__name__}", transport=True) from exc
        return await asyncio.to_thread(self._request_sync, method, operation, payload)

    def _request_sync(
        self, method: str, operation: str, payload: dict[str, Any] | None,
    ) -> dict[str, Any]:
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        content_type = "application/json"
        # 单次上下文修订按字节分片，零长度终止。收齐前不提交任何帧。
        if operation in {"context.snapshot", "context.update"} and data and len(data) > 2_097_152:
            content_type = "application/x-voice-context-chunks"
            size = 262144
            source = memoryview(data)

            def chunks():
                for offset in range(0, len(source), size):
                    part = source[offset:offset + size]
                    yield len(part).to_bytes(4, "big")
                    yield part
                yield bytes(4)

            # 按需传递原字节视图，避免另建与整个正文等长的分片缓冲区。
            length = len(data) + 4 * ((len(data) + size - 1) // size + 1)
            data = chunks()
        research = operation in {"presearch.health", "presearch.catalog", "presearch.operation", "presearch.opportunity"}
        route = (f"/api/voice-terminal-presearch/v1/{operation.split('.', 1)[1]}" if research
                 else f"/api/voice-terminal-shadow/v1/{operation}")
        request = urllib.request.Request(
            f"{self.origin}{route}",
            data=data, method=method,
            headers={
                "Authorization": f"Bearer {self._token}",
                "Accept": "application/json",
                **({"Content-Type": content_type} if data is not None else {}),
                **({"Content-Length": str(length)} if content_type == "application/x-voice-context-chunks" else {}),
            },
        )
        try:
            timeout = max(self.timeout_s, 120) if operation == "observation.step" else self.timeout_s
            with urllib.request.urlopen(request, timeout=timeout) as response:
                # session.export（完整会话导出）按记录数分页；单个工具结果不能按字节截断。
                raw = response.read() if operation == "session.export" else response.read(2 * 1024 * 1024 + 1)
        except urllib.error.HTTPError as exc:
            raw = exc.read(2 * 1024 * 1024 + 1)
            if 400 <= exc.code < 500 and len(raw) <= 2 * 1024 * 1024:
                try:
                    rejected = json.loads(raw)
                except ValueError:
                    rejected = None
                if (isinstance(rejected, dict)
                        and rejected.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
                        and isinstance(rejected.get("result"), str)):
                    if research:
                        error = DshBridgeError(str(rejected.get("message") or "研究操作未受理。")[:1000],
                            operation=operation, request_id=str((payload or {}).get("request_id") or ""))
                        error.status_code = exc.code  # status_code（保留研究业务拒绝的原始状态）。
                        raise error from None
                    return rejected
            request_id = str((payload or {}).get("request_id") or "")
            raise DshBridgeError(
                f"DSH Bridge HTTP failure: {exc.code}", operation=operation,
                request_id=request_id, transport=exc.code >= 500,
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            request_id = str((payload or {}).get("request_id") or "")
            raise DshBridgeError(
                f"DSH Bridge transport failed: {type(exc).__name__}",
                operation=operation, request_id=request_id, transport=True,
            ) from None
        if operation != "session.export" and len(raw) > 2 * 1024 * 1024:
            raise DshBridgeError("DSH Bridge response exceeds limit")
        try:
            value = json.loads(raw)
        except ValueError:
            raise DshBridgeError("DSH Bridge returned invalid JSON") from None
        if not isinstance(value, dict):
            raise DshBridgeError("DSH Bridge returned a non-object response")
        return value


class DshShadowAgentSession:
    """Voice-side session facade for one formal DSH Shadow root Agent."""

    def __init__(
        self,
        *,
        client: DshBridgeClient,
        mapping_store: DshMappingStore,
        context_source: ShadowContextSource,
        voice_session_id: str,
        workspace: Path,
        production_sink: EventSink | None = None,
        activity_sink: ActivitySink | None = None,
        availability_waiter: AvailabilityWaiter | None = None,
        runtime_reminder_interval_ms: int = 0,
    ) -> None:
        if runtime_reminder_interval_ms < 0:
            raise ValueError("runtime_reminder_interval_ms must not be negative")
        self.client = client
        self.mapping_store = mapping_store
        self.context_source = context_source
        from ..session.reference_materials import ReferenceMaterials
        self.reference_materials = ReferenceMaterials()
        from .checklists import VoiceChecklists
        self.checklists = VoiceChecklists()
        self.research_catalog = {"enabled": False, "cards": []}
        self.voice_session_id = _safe_identifier(voice_session_id, field="voice_session_id")
        self.workspace = workspace.resolve()
        self.production_sink = production_sink
        self.activity_sink = activity_sink
        self.availability_waiter = availability_waiter
        self.runtime_reminder_interval_ms = int(runtime_reminder_interval_ms)
        self._activity_observation = DshActivityObservation()
        self.dsh_session_id = f"voice-shadow-{uuid.uuid4()}"
        self.epoch = int(context_source.shadow_context_epoch)
        self.last_applied_revision = -1
        self.last_submitted_revision = -1
        self._last_audio_available_sent = False  # 最近已同步的观察双路精修能力。
        self._operation_generation = 0  # 本地停止／重置水位，使在途响应不能复活旧运行。
        self.needs_power_sync = False  # 空闲会话重开也要恢复宿主开关
        self.power_enabled = lambda: True  # 用户总开关
        self._control_generation = 0
        self._activation_id: str | None = None
        self._host_idle = False
        self._recoverable_terminal: dict[str, Any] | None = None
        self._opened = False
        self._retired = False
        self._wake_lock = asyncio.Lock()
        self._event_lock = asyncio.Lock()
        self._mapping_lock = asyncio.Lock()
        self._saved_mapping: DshSessionMapping | None = None
        self._pending_mapping: DshSessionMapping | None = None
        self._admitted_through = 0  # 显式调度已送达或在途的水位，仅用于防漏投。
        self._activation_floor = 0  # 当前激活开始时已应用的同步水位。
        self.on_unread_context = None
        self.on_mailbox_idle = None  # 根本轮结算或真实转空闲。
        self.on_mailbox_recovered = None  # 绑定恢复时按原请求核对未知投递。
        self.on_wake_prepared = None  # 发出前登记请求身份，不保存设备快照。
        self._wake_scope = None  # 当前宿主实例的去重表身份。
        self._context_inflight: tuple[str, int, int] | None = None
        self._accepted_events: dict[str, str] = {}
        self._accepted_requests: dict[str, str] = {}
        self._accepted_early_silence: dict[str, tuple[str, str]] = {}  # 提前静默受理记录：请求标识对应激活身份与受理状态。
        self._accepted_display: dict[str, tuple[str, dict[str, Any]]] = {}  # _accepted_display（图文受理记录）：绑定请求摘要与原始投递回执。
        self._last_terminal_activation_id: str | None = None
        self._last_cancelled_activation_id: str | None = None
        # 已结算或被后续真实步骤接替的评估，防止迟到的宿主活动重新创建它。
        self._ended_evaluations: dict[str, None] = {}
        self._last_terminal_dsh_session_id: str | None = None
        self._last_terminal_event_id: str | None = None
        self._last_terminal_event_digest: str | None = None
        self._waiting_user = False
        self._created_at = time.time()
        self._mapping_checked = False
        self._binding_restore_checked = False  # 绑定恢复检查：独立于终态回执的加载。
        self._resume_existing = False  # 已有会话恢复：重连使用持久身份而非再次创建。
        self._session_created = False  # _session_created（后台会话已经确认创建）。
        self._candidate_saved = False  # _candidate_saved（新绑定候选已持久化）：创建回执丢失后先检查原候选。
        self._replacement_pending = False  # _replacement_pending（重置替代会话待创建）：提交重试继续原候选。
        self._trace_revision = 0
        self._visible_status = ""
        self._run_seq = 0
        self._last_action_seq = 0  # action_seq（动作序号）：当前激活内已接收的实时动作水位。
        self._pending_terminal_state: str | None = None  # terminal state（终态状态）：等待 DSH 根 Agent 真正空闲后清槽。
        self._context_resync_task: asyncio.Task[None] | None = None
        self._telemetry: dict[str, int | float | str] = {}  # telemetry（桥接插件会话用量与统计口径）：不包含正文或凭据。
        self._telemetry_trace_revision = -1  # telemetry_trace_revision（用量水位）：防止迟到快照覆盖新用量。
        self._permissions: dict[str, Any] | None = None  # permissions（DSH 根会话权威权限快照）。
        self._permissions_lock = asyncio.Lock()  # 网络写入串行，但不持有回调锁。

    @property
    def available(self) -> bool:
        return not self._retired

    def replace_context_source(self, source: ShadowContextSource) -> None:
        self.context_source = source
        if not self._opened:
            self.epoch = int(source.shadow_context_epoch)

    def rotate_voice_session_id(self, voice_session_id: str) -> None:
        if self._opened and voice_session_id != self.voice_session_id:
            raise DshBridgeError("cannot rotate Voice Session while DSH binding is open")
        if voice_session_id != self.voice_session_id:
            self.checklists.clear()
        self.voice_session_id = _safe_identifier(voice_session_id, field="voice_session_id")
        self._created_at = time.time()

    def reload_instructions(self) -> None:
        # The generated DSH preset is synchronized by setup and validated at boot.
        return None

    def _restore_mapping_state(self, mapping: DshSessionMapping) -> None:
        if mapping.state != "retired":
            self.dsh_session_id = mapping.dsh_session_id
            self._created_at = mapping.created_at
            self._resume_existing = self._session_created = mapping.session_created
            self._candidate_saved = True
            self._waiting_user = mapping.state == "waiting_user"
            self._recoverable_terminal = mapping.recoverable_terminal
            if mapping.last_activation_id:
                self._recoverable_terminal = {"dsh_session_id": mapping.dsh_session_id, "epoch": mapping.epoch,
                    "activation_id": mapping.last_activation_id, "context_revision": mapping.last_applied_revision}
        self._control_generation = max(self._control_generation, mapping.control_generation)
        self._last_terminal_activation_id = mapping.last_terminal_activation_id
        self._last_cancelled_activation_id = mapping.last_cancelled_activation_id
        self._last_terminal_dsh_session_id = mapping.last_terminal_dsh_session_id
        self._last_terminal_event_id = mapping.last_terminal_event_id
        self._last_terminal_event_digest = mapping.last_terminal_event_digest

    def matches_recoverable_terminal(self, payload: Mapping[str, Any]) -> bool:
        """只接受原持久激活的终态，不能借此恢复设备、审批或进度权限。"""
        saved, body = self._recoverable_terminal, payload.get("event")
        return bool(saved and self.activation_id is None and not self._retired
            and payload.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
            and payload.get("voice_session_id") == self.voice_session_id
            and payload.get("epoch") == self.epoch == int(self.context_source.shadow_context_epoch)
            and isinstance(body, dict) and body.get("type") in {"result", "failed", "no_action", "input_required"}
            and all(payload.get(key) == saved.get(key) for key in
                ("dsh_session_id", "epoch", "activation_id", "context_revision")))

    async def prepare_callback_binding(self, payload: dict[str, Any], *, allow_terminal_replay: bool = False) -> None:
        """恢复原绑定；定时运行归属随已认证的正式回调交接，不等待展示通知。"""

        if self._mapping_checked and payload.get("run_origin") not in ("schedule", "host"):
            return
        async with self._event_lock:
            if not self._mapping_checked:
                mapping = await self.mapping_store.load(self.voice_session_id)
                self._mapping_checked = True
                if mapping is not None and mapping.backend == "dsh" and mapping.epoch == self.epoch:
                    self._restore_mapping_state(mapping)
                    self._binding_restore_checked = True
            if payload.get("run_origin") in ("schedule", "host") and not (allow_terminal_replay and self.matches_recoverable_terminal(payload)):
                await self._adopt_scheduled_activation(payload)

    def wake(self) -> WakeResult:
        if not self.available:
            return "unavailable"
        asyncio.create_task(self.request_wake(), name="dsh-shadow-wake")
        return "started"

    async def request_wake(self) -> WakeResult:
        for attempt in range(2):
            try:
                return await self._request_wake()
            except DshSessionUnavailable as exc:
                if attempt:
                    raise
                self._opened = False
                if not exc.replay_safe:
                    async with self._wake_lock:
                        await self._ensure_open()
                        await self._sync_context(force_snapshot=True)
                    raise DshBridgeError("DSH（后台代理）原请求结果无法确认，已恢复绑定；为避免重复执行，未自动重发该请求。",
                                         operation="wake", transport=True) from exc
        return "unavailable"

    def _matches_wake(self, ticket):
        return (not self._retired and ticket["epoch"] == self.epoch == self.context_source.shadow_context_epoch
                and ticket["voice_session_id"] == self.voice_session_id
                and ticket["dsh_session_id"] == self.dsh_session_id
                and ticket["control_generation"] == self._control_generation)

    async def reconcile_mailbox_wake(self, ticket, current):
        """按原请求核对。只在同一宿主实例明确未收到时复用原激活。"""
        await self.ensure_execution_binding()
        if not self._matches_wake(ticket) or not current():
            return "retired"
        activation = ticket["activation_id"]
        if activation == self._last_terminal_activation_id:
            return "settled"
        state = await self.client.call("session.state", self._envelope(
            request_id=str(uuid.uuid4()), wake_request_id=ticket["request_id"],
            wake_scope=ticket.get("wake_scope")))
        if not current() or not self._matches_wake(ticket):
            return "retired"
        if state.get("result") != "accepted":
            return "unknown"
        if state.get("control_generation", self._control_generation) != self._control_generation:
            return "retired"
        status = state.get("wake_status")
        if state.get("activation_id") == activation:
            async with self._event_lock:
                if not current() or not self._matches_wake(ticket):
                    return "retired"
                if self._activation_ended(activation):
                    return "settled"
                if self.activation_id is None:
                    self._opened = self._session_created = self._resume_existing = True
                    self._wake_scope = state.get("wake_scope")
                    self.last_applied_revision = int(state.get("context_revision", ticket["context_revision"]))
                    self.last_submitted_revision = ticket["context_revision"]
                    self.activation_id = activation
                    self._recoverable_terminal = None
                    self._last_action_seq = 0
                    self._waiting_user = False
                    await self._save_mapping(state="active")
                    self._notify_runtime_state()
            return "active"
        if status == "accepted" or activation == self._last_terminal_activation_id:
            return "settled"
        if status == "pending":
            return "retry"
        if (status != "missing" or not ticket.get("wake_scope")
                or ticket["wake_scope"] != state.get("wake_scope")):
            return "unknown"
        if state.get("activation_id") or self.root_running:
            return "busy"
        result = await self._request_wake(retry=ticket, current=current)
        if result == "started":
            return "active"
        if result == "coalesced" and activation == self._last_terminal_activation_id:
            return "settled"
        return "retry"

    async def _request_wake(self, *, retry=None, current=None) -> WakeResult:
        if not self.power_enabled() or not self.available:
            return "unavailable"
        requested_generation = self._operation_generation
        async with self._wake_lock:
            if self.availability_waiter is not None and not await self.availability_waiter():
                return "unavailable"
            if requested_generation != self._operation_generation:
                return "coalesced"
            await self._ensure_open()
            if requested_generation != self._operation_generation:
                return "coalesced"
            if retry and (not current() or not self._matches_wake(retry)
                          or self._wake_scope != retry["wake_scope"] or self.root_running
                          or self._activation_ended(retry["activation_id"])):
                return "coalesced"
            if self.activation_id is not None and self._host_idle:
                # 宿主已在正式状态通道确认空闲。自然结束回执暂失时允许下一批独立评估，
                # 迟到旧终态仍按原激活身份拒绝，不能清除后继运行。
                self.activation_id = None
            was_active = self.activation_id is not None
            try:
                await self._sync_context(admit=was_active)
            except DshBridgeError as exc:
                if not was_active or not exc.transport:
                    raise
                log.warning(
                    "dsh.context_sync deferred voice_session_id=%s activation_id=%s "
                    "local_revision=%s target_revision=%s error=%s",
                    self.voice_session_id, self.activation_id,
                    self.last_applied_revision,
                    int(self.context_source.shadow_input_revision), exc,
                )
                self._schedule_context_resync(admit=True)
                return "coalesced"
            if requested_generation != self._operation_generation:
                return "coalesced"
            if self.activation_id is not None:
                self.last_submitted_revision = self.last_applied_revision
                return "coalesced"
            revision = self.last_applied_revision
            activation = retry["activation_id"] if retry else str(uuid.uuid4())
            async with self._event_lock:
                if (requested_generation != self._operation_generation or self.activation_id is not None
                        or retry and (not current() or not self._matches_wake(retry)
                                      or self._wake_scope != retry["wake_scope"] or self._activation_ended(activation))):
                    return "coalesced"
                generation = self._operation_generation
                binding = (self.dsh_session_id, self.epoch)
                # Reserve before sending: the authenticated plugin can callback
                # before its HTTP wake response arrives.
                self.activation_id = activation
                previous_terminal, previous_pending = self._recoverable_terminal, self._pending_mapping
                self._recoverable_terminal = None
                payload = self._envelope(
                    request_id=retry["request_id"] if retry else str(uuid.uuid4()), context_revision=revision,
                    activation_id=activation,
                    audio_available=self.audio_available,
                )
                try:
                    await self._save_mapping(state="active")
                except BaseException:
                    self.activation_id = None  # 准入保存失败，尚未向宿主派发。
                    self._recoverable_terminal, self._pending_mapping = previous_terminal, previous_pending
                    raise
                # 准入落盘后再切换到新运行，原等待用户状态不需要在失败时逐项回滚。
                self._last_action_seq = 0
                self._pending_terminal_state = None
                self._run_seq += 1
                self._waiting_user = False
                self._visible_status = ""
                self._activity_observation.clear()
            try:
                payload["continuous"] = True
                if self.on_wake_prepared and not retry:
                    self.on_wake_prepared({**{key: payload[key] for key in (
                        "voice_session_id", "dsh_session_id", "epoch", "control_generation",
                        "request_id", "activation_id", "context_revision")}, "wake_scope": self._wake_scope})
                if not self.power_enabled() or requested_generation != self._operation_generation:
                    return "coalesced"
                if retry and not current():
                    raise DshBridgeError("原唤醒已随会话退役")
                response = await self._call_reconciled("wake", payload, expected_activation_id=activation)
                self.last_submitted_revision = revision
                code = str(response.get("result"))
                self._check_unavailable(response)
                if code not in {"accepted", "duplicate", "stale"}:
                    raise DshBridgeError(f"DSH wake rejected: {code}")
            except BaseException as error:
                async with self._event_lock:
                    if (binding == (self.dsh_session_id, self.epoch)
                            and generation == self._operation_generation and self.activation_id == activation):
                        self.activation_id = None
                        if getattr(error, "transport", False):
                            # 本地释放活动槽不代表宿主结算。允许原请求核对后接管同一激活。
                            self._ended_evaluations.pop(activation, None)
                        self._recoverable_terminal = ({"dsh_session_id": binding[0], "epoch": binding[1],
                            "activation_id": activation, "context_revision": revision}
                            if getattr(error, "transport", False) else None)
                        self._notify_runtime_state()
                        try:
                            await self._save_mapping(state="idle")
                        except OSError:
                            log.exception("dsh.wake_outcome_mapping_pending")
                raise
            async with self._event_lock:
                if (binding != (self.dsh_session_id, self.epoch)
                        or generation != self._operation_generation or self.activation_id != activation):
                    return "coalesced"  # Cancellation or an early terminal callback already owns the result.
                if code == "stale":
                    self.activation_id = None
                    self._recoverable_terminal = None
                    self._notify_runtime_state()
                    await self._save_mapping(state="idle")
                    return "already_current"
                await self._save_mapping(state="active")
            await self._activity("running", activation_id=activation, context_revision=revision)
            return "started" if code == "accepted" else "coalesced"

    async def reconnect(self) -> None:
        """Rebind bridge（重新绑定桥接）并同步上下文，不重新派发历史动作。"""
        async with self._wake_lock:
            self._resume_existing = self._opened or self._resume_existing
            self._opened = False
            await self._ensure_open()
            await self._sync_context(force_snapshot=True)
        self._notify_runtime_state()
        if self.on_mailbox_recovered:
            self.on_mailbox_recovered()

    async def compact_context(self, *, manual: bool) -> None:
        if not self._opened:
            async with self._wake_lock:
                if not self._opened:
                    await self._ensure_open(compact_only=True)
                    if not self._opened:
                        return
        response = await self.client.call("session.compact", self._envelope(
            request_id=str(uuid.uuid4()), mode="manual" if manual else "idle"))
        if response.get("result") == "duplicate":
            response = response.get("original") or {}
        if response.get("result") != "accepted":
            raise DshBridgeError(f"后台会话压缩未完成：{response.get('message') or response.get('result')}")
        if manual:
            outcomes = response.get("outcomes")
            if (not isinstance(outcomes, dict) or outcomes.get("root") not in {"published", "empty"}
                    or outcomes.get("monitor") not in {"published", "empty", "inactive"}):
                raise DshBridgeError("未收到后台和监控的手动压缩完成回执。")

    async def _restore_binding(self) -> None:
        """调用者持有事件锁。首次打开与取消都沿用已持久创建的绑定。"""
        if self._binding_restore_checked:
            return
        mapping = await self.mapping_store.load(self.voice_session_id)
        if mapping is not None and mapping.backend == "dsh" and mapping.epoch == self.epoch:
            self._restore_mapping_state(mapping)
        elif mapping is not None and mapping.backend == "dsh" and mapping.state != "retired":
            raise DshBridgeError("DSH（后台代理）会话代次与语音恢复状态不一致，保留旧绑定")
        self._binding_restore_checked = self._mapping_checked = True

    async def ensure_execution_binding(self) -> None:
        """根信箱重启恢复时读取持久绑定身份，不打开宿主或唤醒模型。"""
        async with self._event_lock:
            await self._restore_binding()

    async def _ensure_open(self, *, compact_only: bool = False) -> None:
        operation = "session.open"
        if not self._binding_restore_checked:
            async with self._event_lock:
                await self._restore_binding()
        if compact_only and not (self._session_created or self._resume_existing):
            return
        if self._resume_existing or self._opened or self._candidate_saved:
            query_generation = self._operation_generation
            query_binding = (self.dsh_session_id, self.epoch)
            try:
                state = await self.client.call("session.state", self._envelope(include_checklists=not self._opened and not compact_only))
            except DshBridgeError as exc:
                if self._opened and self.activation_id is not None and exc.transport:
                    # 运行中的临时断连继续交给既有上下文对账与暂缓机制，不改绑或丢弃新输入。
                    return
                raise
            if state.get("result") in {"accepted", "duplicate"}:
                if state.get("state") == "retired":
                    raise DshBridgeError("DSH（后台代理）旧绑定已经退役，不能恢复为活动会话")
                async with self._event_lock:
                    if query_binding != (self.dsh_session_id, self.epoch):
                        return
                    if not self._opened and query_generation == self._operation_generation:
                        self.last_applied_revision = int(state.get("context_revision", 0))
                        self._last_audio_available_sent = state.get("audio_available") is True
                        # 查询前已经取消的运行也不得接管。宿主只有处理过撤销水位才可恢复激活。
                        remote_generation = state.get("control_generation", 0)
                        if type(remote_generation) is int and remote_generation >= self._control_generation:
                            self._control_generation = remote_generation
                            candidate = state.get("activation_id") or None
                            self.activation_id = None if self._activation_ended(candidate) else candidate
                        self._last_action_seq = 0
                        self._pending_terminal_state = None
                    self._opened = True
                    if state.get("assistant_paused") is True:
                        self.needs_power_sync = True
                    self._wake_scope = state.get("wake_scope")
                    self._accept_permissions(state.get("permissions"))
                    self._session_created = self._resume_existing = True
                    self._notify_runtime_state()
                    await self._save_mapping(state="active" if self.activation_id else "waiting_user" if self._waiting_user else "idle")
                return
            if state.get("result") != "not_found":
                raise DshBridgeError(f"DSH（后台代理）绑定恢复状态异常：{state.get('result')}")
            if self._is_unavailable(state) and (self._session_created or self._resume_existing):
                if compact_only:
                    return
                await self._replace_unavailable_binding()
            elif self._session_created or self._resume_existing:
                operation = "session.resume"
            self._opened = False
        # 先保存候选身份；创建失败或回执丢失时不连续生成空会话。
        if not self._candidate_saved:
            await self._save_mapping(state="idle")
            self._candidate_saved = True
        paused = not self.power_enabled()
        if paused:
            self.needs_power_sync = True
        response = await self._call_reconciled(
            operation,
            self._envelope(
                request_id=str(uuid.uuid4()), cwd=str(self.workspace),
                runtime_reminder_interval_ms=self.runtime_reminder_interval_ms,
                audio_available=self.audio_available,
                continuous=True, **({"compact_only": True} if compact_only else {}),
                **({"assistant_paused": True} if paused else {}),
            ),
            expected_context_revision=0,
        )
        if response.get("reason") == "model_retired":
            raise DshBridgeError("旧 MiniMax M3 会话已退役，请新建会话；原历史保留。")
        if self._is_unavailable(response):
            if compact_only:
                return
            await self._replace_unavailable_binding()
            return await self._ensure_open()
        if response.get("result") not in {"accepted", "duplicate"}:
            raise DshBridgeError(f"DSH session open rejected: {response.get('result')}")
        self._opened = True
        self._session_created = True
        original = response.get("original") if response.get("result") == "duplicate" else response
        self._accept_permissions(original.get("permissions") if isinstance(original, dict) else None)
        self._wake_scope = original.get("wake_scope") if isinstance(original, dict) else None
        self._replacement_pending = False
        self._resume_existing = True
        # 新宿主只恢复持久历史；旧进程的激活和上下文水位不能沿用。
        self.activation_id = None
        self.last_applied_revision = -1
        self.last_submitted_revision = -1
        self._notify_runtime_state()
        await self._save_mapping(state="waiting_user" if self._waiting_user else "idle")

    @staticmethod
    def _is_unavailable(response: Mapping[str, Any]) -> bool:
        return (response.get("result") == "not_found"
                and response.get("reason") in {"session_missing", "session_archived"})

    @staticmethod
    def _check_unavailable(response: Mapping[str, Any]) -> None:
        if DshShadowAgentSession._is_unavailable(response):
            raise DshSessionUnavailable("DSH（后台代理）原会话已消失或归档，需要重新绑定。",
                                        replay_safe=response.get("ambiguous") is not True)

    def _clear_context_state(self) -> None:
        """清除本代次的临时状态；持久 DSH 身份由调用方单独处理。"""
        self.checklists.clear()
        self._telemetry.clear()
        self._telemetry_trace_revision = -1
        self.last_applied_revision = -1
        self.last_submitted_revision = -1
        self._operation_generation += 1
        self.activation_id = None
        self._recoverable_terminal = None
        self._waiting_user = False
        self._accepted_events.clear()
        self._accepted_requests.clear()
        self._accepted_display.clear()
        self._accepted_early_silence.clear()
        self._last_terminal_activation_id = self._last_terminal_dsh_session_id = None
        self._last_cancelled_activation_id = None
        self._last_terminal_event_id = self._last_terminal_event_digest = None
        self._trace_revision = 0
        self._last_action_seq = 0
        self._pending_terminal_state = None
        self._visible_status = ""
        self._activity_observation.clear()

    async def _replace_unavailable_binding(self) -> None:
        """明确失效时保存旧映射，再持久化唯一的新身份；不重放旧激活。"""
        await self._stop_context_resync()
        async with self._event_lock:
            await self._save_mapping(state="retired", retired=True)
            self.dsh_session_id = f"voice-shadow-{uuid.uuid4()}"
            self._created_at = time.time()
            self._clear_context_state()
            self._opened = self._resume_existing = self._session_created = False
            self._candidate_saved = True
            await self._save_mapping(state="idle")
        self._notify_runtime_state()

    async def _sync_context(self, *, force_snapshot: bool = False, admit: bool = False) -> None:
        current_epoch = int(self.context_source.shadow_context_epoch)
        if current_epoch != self.epoch:
            await self.reset()
            await self._ensure_open()
            force_snapshot = True
        current_revision = int(self.context_source.shadow_input_revision)
        audio_available = self.audio_available
        promote = not force_snapshot and current_revision == self.last_applied_revision
        if promote:
            if self._last_audio_available_sent == audio_available and not (
                admit and self.activation_id and current_revision > self.last_submitted_revision
            ):
                return
            # 能力变化和已排队材料的正式调度不重发历史正文。
            operation = "context.promote"
            payload = self._envelope(context_revision=current_revision)
        else:
            update = self.context_source.shadow_context_update(
                self.last_applied_revision, epoch=self.epoch,
            ) if self.last_applied_revision >= 0 and not force_snapshot else self.context_source.shadow_context_snapshot()
            if isinstance(update, ShadowContextSnapshot):
                operation = "context.snapshot"
                payload = self._envelope(
                    context_revision=update.revision,
                    frames=[_frame(item) for item in update.frames],
                )
            else:
                operation = "context.update"
                payload = self._envelope(
                    context_revision=update.to_revision,
                    from_revision=update.from_revision,
                    frames=[_frame(item) for item in update.frames],
                )
        payload["request_id"] = str(uuid.uuid4())
        payload["audio_available"] = audio_available
        # resume_activation_id（本次正式调度所属激活）。被动材料只合并，不撤回等待。
        if self.activation_id:
            payload["resume_activation_id"] = self.activation_id if admit else None
        async with self._event_lock:
            binding = (self.dsh_session_id, self.epoch, self._operation_generation)
            inflight = (self.dsh_session_id, self.epoch, int(payload["context_revision"]))
            self._context_inflight = inflight
            if admit and self.activation_id:
                payload["resume_activation_id"] = self.activation_id
                # 普通调度可以提升此前被动同步的资料；观察程序回执本身不占据未读唤醒水位。
                since = max(0, self.last_submitted_revision)
                admitted = self.context_source.shadow_context_update(since, epoch=self.epoch)
                self._admitted_through = max(self._admitted_through, max((
                    frame.revision for frame in admitted.frames
                    if since < frame.revision <= inflight[2] and frame.kind not in {"observation_receipt", "observation_receipt_delivery"}
                ), default=0))
            elif not self.activation_id:
                payload.pop("resume_activation_id",None)
        try:
            response = await self._call_reconciled(
                operation, payload, expected_context_revision=None if promote else int(payload["context_revision"]),
            )
            result = response.get("result")
            self._check_unavailable(response)
            if result not in {"accepted", "duplicate", "resync_required"}:
                raise DshBridgeError(f"DSH context rejected: {result}")
            async with self._event_lock:
                if binding != (self.dsh_session_id, self.epoch, self._operation_generation):
                    return
                if result != "resync_required":
                    self._last_audio_available_sent = audio_available
                    self.last_applied_revision = max(self.last_applied_revision, int(payload["context_revision"]))
                    mapping_state = "active" if self.activation_id is not None else (
                        "waiting_user" if self._waiting_user else "idle")
                    await self._save_mapping(state=mapping_state)
        finally:
            if self._context_inflight == inflight:
                self._context_inflight = None
        if result == "resync_required" and operation != "context.snapshot":
            await self._sync_context(force_snapshot=True, admit=admit)
            return
        if result == "resync_required":
            raise DshBridgeError("DSH context snapshot requires resynchronization")

    async def written_settlements(self, identities):
        """按结算原件编号核对宿主持久投影，未知与明确未写入分开处理。"""
        await self.ensure_execution_binding()
        if not self._opened and not self._resume_existing:
            return set()
        owner = self.execution_id
        state = await self.client.call("session.state", self._envelope(
            request_id=str(uuid.uuid4()), settlement_ids=identities))
        confirmed = state.get("written_settlements")
        if owner != self.execution_id or state.get("result") != "accepted" or not isinstance(confirmed, list):
            return None
        return set(identities).intersection(item for item in confirmed if isinstance(item, str))

    async def written_exchange(self, revisions):
        """空闲补投时只核对缺失回执的修订，不传正文，不复活旧绑定。"""
        if not revisions:
            return []
        await self.ensure_execution_binding()
        if not self._opened and not self._resume_existing:
            return []
        owner = (self.dsh_session_id, self.epoch, self._operation_generation)
        try:
            state = await self.client.call("session.state", self._envelope(
                request_id=str(uuid.uuid4()), exchange_revisions=revisions))
        except DshBridgeError as exc:
            if exc.transport:
                return None  # 查询断连不能作为未写入证据。新事件继续独立投递。
            raise
        if owner != (self.dsh_session_id, self.epoch, self._operation_generation):
            return None
        confirmed = state.get("written_revisions")
        if state.get("result") != "accepted" or not isinstance(confirmed, list):
            return []
        requested = set(revisions)
        return sorted({rev for rev in confirmed if type(rev) is int and rev in requested})

    async def _session_state(self, **lookup) -> dict[str, Any]:
        response = await self.client.call(
            "session.state", self._envelope(request_id=str(uuid.uuid4()), **lookup),
        )
        if response.get("result") != "accepted":
            raise DshBridgeError(
                f"DSH state rejected: {response.get('result')}",
                operation="session.state",
            )
        remote_generation = response.get("control_generation")
        self._accept_permissions(response.get("permissions"))
        if type(remote_generation) is int and remote_generation >= self._control_generation:
            self._control_generation = remote_generation
        return response

    @staticmethod
    def _state_confirms(
        state: dict[str, Any], *, expected_context_revision: int | None,
        expected_activation_id: str | None,
    ) -> bool:
        if expected_activation_id is not None:
            return str(state.get("activation_id") or "") == expected_activation_id
        if expected_context_revision is not None:
            revision = state.get("context_revision")
            return (
                isinstance(revision, int) and not isinstance(revision, bool)
                and revision >= expected_context_revision
            )
        return False

    async def _call_reconciled(
        self, operation: str, payload: dict[str, Any], *,
        expected_context_revision: int | None = None,
        expected_activation_id: str | None = None,
    ) -> dict[str, Any]:
        """Retry one ambiguous transport loss with a stable request identity."""

        generation = self._operation_generation
        try:
            return await self.client.call(operation, payload)
        except DshBridgeError as error:
            if not error.transport:
                raise
            last_error = error
        lookup = ({"wake_request_id": payload["request_id"], "wake_scope": self._wake_scope}
                  if operation == "wake" and self._wake_scope else {})
        for attempt in ("state_before_retry", "state_after_retry"):
            if (self._retired or generation != self._operation_generation or payload.get("dsh_session_id") != self.dsh_session_id
                    or payload.get("epoch") != self.epoch):
                raise DshBridgeError("DSH request was superseded before transport reconciliation")
            if expected_activation_id and self._last_terminal_activation_id == expected_activation_id:
                return {"protocol_version": BRIDGE_PROTOCOL_VERSION, "result": "accepted"}
            try:
                state = await self._session_state(**lookup)
            except DshBridgeError:
                state = {}
            if self._state_confirms(
                state,
                expected_context_revision=expected_context_revision,
                expected_activation_id=expected_activation_id,
            ):
                log.info(
                    "dsh.bridge reconciled operation=%s request_id=%s via=%s "
                    "context_revision=%s activation_id=%s",
                    operation, payload.get("request_id"), attempt,
                    expected_context_revision, expected_activation_id,
                )
                return {"protocol_version": BRIDGE_PROTOCOL_VERSION, "result": "accepted",
                        **({"wake_scope": state["wake_scope"]} if state.get("wake_scope") else {})}
            if lookup and (state.get("wake_status") in {"pending", "unknown", "accepted", "rejected"}
                           or state.get("wake_scope", self._wake_scope) != self._wake_scope):
                # 已结算或换代后的查询不能重新派发，交由原身份核对后续。
                raise last_error
            if attempt == "state_before_retry":
                try:
                    retried = await self.client.call(operation, payload)
                    if self._is_unavailable(retried):
                        # 先前传输失败不能证明未执行；失去原会话后只允许重建绑定，禁止重放业务激活。
                        return {**retried, "ambiguous": True}
                    if retried.get("result") == "duplicate":
                        original = retried.get("original")
                        if isinstance(original, dict):
                            return original
                    return retried
                except DshBridgeError as retry_error:
                    if not retry_error.transport:
                        raise
                    last_error = retry_error
        raise last_error

    def observation_material_ready(self) -> None:
        """忙碌根会话可在下一步领取观察材料；空闲时随下一次正式请求同步。"""
        if self.activation_id is not None:
            self._schedule_context_resync()

    def _schedule_context_resync(self, *, admit: bool = False) -> None:
        if admit:
            self._resync_activation = self.activation_id
        if self._context_resync_task is not None and not self._context_resync_task.done():
            return

        async def resync() -> None:
            await asyncio.sleep(0.25)
            try:
                async with self._wake_lock:
                    if self.available and self.activation_id is not None:
                        activation = getattr(self, '_resync_activation', None)
                        self._resync_activation = None
                        await self._sync_context(admit=activation == self.activation_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning(
                    "dsh.context_sync background_failed voice_session_id=%s "
                    "activation_id=%s error=%s",
                    self.voice_session_id, self.activation_id, exc,
                )

        self._context_resync_task = asyncio.create_task(
            resync(), name=f"dsh-context-resync-{self.voice_session_id[:12]}",
        )

    async def reset(self, *, strict: bool = False, target_voice_session_id: str | None = None,
                    target_epoch: int | None = None, retire: bool = False) -> None:
        """同一后台会话持久替换上下文；retire（旧交接退役）只用于恢复已写入的旧事务。"""
        if retire:
            return await self._retire_for_legacy_handoff(strict=strict)
        await self._stop_context_resync()
        target_voice = _safe_identifier(target_voice_session_id or self.voice_session_id, field="target_voice_session_id")
        next_epoch = target_epoch if target_epoch is not None else max(self.epoch + 1, int(self.context_source.shadow_context_epoch))
        if target_epoch is not None and next_epoch == self.epoch and target_voice == self.voice_session_id:
            await self._save_mapping(state="idle")
            if self._replacement_pending:
                await self._ensure_open()
            return
        if type(next_epoch) is not int or next_epoch <= self.epoch:
            raise DshBridgeError("DSH（后台代理）上下文重置目标代次无效。")
        async with self._event_lock:
            self.activation_id = None
            self._notify_runtime_state()
        bound = self._opened or self._resume_existing or self._session_created
        if not bound and not self._binding_restore_checked:
            mapping = await self.mapping_store.load(self.voice_session_id)
            if mapping and mapping.state != "retired" and mapping.session_created:
                self.dsh_session_id, self.epoch = mapping.dsh_session_id, mapping.epoch
                bound = True
        replacement = False
        if bound:
            # 请求编号由目标身份派生；远端已完成而本地进程退出时仍能确认同一个持久边界。
            envelope = self._envelope(
                request_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"voice-context-reset:{self.dsh_session_id}:{target_voice}:{next_epoch}")),
                target_voice_session_id=target_voice, target_epoch=next_epoch,
            )
            response = await self._call_reconciled("session.reset", envelope)
            if response.get("result") == "not_found" and not self._is_unavailable(response):
                resumed = await self.client.call("session.resume", {
                    **self._envelope(), "cwd": str(self.workspace), "archive_only": True,
                })
                if self._is_unavailable(resumed):
                    response = resumed
                elif resumed.get("result") in {"accepted", "duplicate"}:
                    response = await self._call_reconciled("session.reset", envelope)
                else:
                    raise DshBridgeError("DSH（后台代理）重置前恢复原会话失败，保留交接事务。")
            replacement = self._is_unavailable(response)
            if not replacement and response.get("result") not in {"accepted", "duplicate"}:
                raise DshBridgeError("DSH（后台代理）上下文重置未获确认，保留交接事务。")
            await self._save_mapping(state="retired", retired=True)
        self._clear_context_state()
        self.voice_session_id, self.epoch = target_voice, next_epoch
        self._mapping_checked = self._binding_restore_checked = True
        self._retired = False
        self._opened = self._resume_existing = self._session_created = bound and not replacement
        if replacement:
            self.dsh_session_id = f"voice-shadow-{uuid.uuid4()}"
            self._created_at = time.time()
            self._replacement_pending = True
        self._candidate_saved = True
        await self._save_mapping(state="idle")
        if replacement:
            await self._ensure_open()
        self._notify_runtime_state()

    async def _retire_for_legacy_handoff(self, *, strict: bool = False) -> None:
        await self._stop_context_resync()
        async with self._event_lock:
            retire = self._opened and not self._retired
            self._control_generation += 1
            envelope = self._envelope()
            self.activation_id = None
            self._notify_runtime_state()
        # whenIdle（远端结算）可能等待回传；释放事件锁，使旧回传能及时得到 stale（已过期）。
        if retire:
            try:
                response = await self.client.call("session.retire", envelope)
                if strict and response.get("result") not in {"accepted", "duplicate", "not_found"}:
                    raise DshBridgeError("DSH（后台代理）退役未获确认，保留交接事务。")
            except DshBridgeError:
                if strict:
                    raise
            await self._save_mapping(state="retired", retired=True)
        async with self._event_lock:
            self.checklists.clear()
            self.dsh_session_id = f"voice-shadow-{uuid.uuid4()}"
            self._telemetry.clear()
            self._telemetry_trace_revision = -1
            self.epoch = int(self.context_source.shadow_context_epoch)
            self.last_applied_revision = -1
            self.last_submitted_revision = -1
            self._operation_generation += 1
            self.activation_id = None
            self._opened = False
            self._recoverable_terminal = None
            self._mapping_checked = True
            self._binding_restore_checked = True
            self._resume_existing = False
            self._session_created = self._candidate_saved = False
            self._retired = False
            self._waiting_user = False
            self._accepted_events.clear()
            self._accepted_requests.clear()
            self._accepted_display.clear()
            self._last_terminal_activation_id = None
            self._last_cancelled_activation_id = None
            self._last_terminal_dsh_session_id = None
            self._last_terminal_event_id = None
            self._last_terminal_event_digest = None
            self._trace_revision = 0
            self._visible_status = ""
            self._activity_observation.clear()

    async def pause_work(self, work):
        """保留原执行身份和待领取事项，区别于清除会话。"""
        self._operation_generation += 1
        if self._retired or not (self._opened or self._session_created):
            return
        self.needs_power_sync = True
        work["root"] = self.dsh_session_id
        await self._stop_context_resync()
        response = await self.client.call("session.pause", self._envelope(request_id="pause-" + work["ticket"]))
        if response.get("result") == "duplicate":
            response = response["original"]
        if response.get("result") != "accepted":
            raise DshBridgeError("后台暂停尚未确认。")
        if response.get("unfinished"):
            work["activation"] = response.get("activation_id") or work.get("activation") or str(uuid.uuid4())
        else:
            work.pop("activation", None)
        await self._save_mapping(state="idle")
        if response.get("program_cleanup") in {"pending", "unknown"}:
            work["release_pending"] = True

    async def check_program_release(self, work):
        """关机后独立核对原设备释放，不用暂停受理冒充设备确认。"""
        if self.power_enabled() or work.get("root") != self.dsh_session_id:
            return
        response = await self.client.call("session.state", self._envelope())
        if response.get("program_cleanup") == "unknown" and not self.power_enabled():
            response = await self.client.call("session.computer_stop", self._envelope())
        if response.get("program_cleanup") != "released":
            raise DshBridgeError("原设备输入释放尚未确认。")
        work.pop("release_pending", None)

    async def continue_work(self, work):
        if not work.get("root") or not self.power_enabled():
            return
        async with self._wake_lock:
            await self.ensure_execution_binding()
            if self.dsh_session_id != work["root"] or self._retired:
                return
            await self._ensure_open()
            if self.dsh_session_id != work["root"] or not self.power_enabled():
                return
            activation = work.get("activation")
            if activation:
                await self._sync_context(force_snapshot=True)
                if not self.power_enabled():
                    return
                self.activation_id = activation
                self._host_idle = False
            result = await self.client.call("session.continue", self._envelope(
                request_id="continue-" + work["ticket"], activation_id=activation or ""))
            if result.get("result") not in {"accepted", "duplicate"}:
                raise DshBridgeError("后台续办尚未确认。")
            if self.power_enabled():
                self.needs_power_sync = False
            await self._save_mapping(state="active" if self.activation_id else "idle")

    async def stop_computer_program(self) -> None:
        """主动停听只清理电脑程序，保留主语音输出和其他工作。"""
        if self._opened and not self._retired:
            result = await self.client.call("session.computer_stop", self._envelope())
            if result.get("result") not in {"accepted", "duplicate", "not_found"}:
                raise DshBridgeError("电脑程序清理未获确认。")

    async def cancel(self, *, strict: bool = False, release_runtime: bool = False) -> None:
        await self._stop_context_resync()
        async with self._event_lock:
            await self._restore_binding()
            cancel = (self._opened or self._session_created) and not self._retired
            self._control_generation += 1
            envelope = self._envelope()
            if release_runtime:
                envelope["release_runtime"] = True  # release_runtime（归档前结算旧执行作用域及后台工作）。
            cancelled = self.activation_id or (self._recoverable_terminal or {}).get("activation_id")
            if cancelled:
                self._last_cancelled_activation_id = cancelled
            self.activation_id = None
            self._recoverable_terminal = None
            self._waiting_user = False
            self._operation_generation += 1
            self._notify_runtime_state()
        try:
            if cancel:
                response = await self.client.call("session.cancel", envelope)
                if strict and response.get("result") not in {"accepted", "duplicate"} and not (
                    release_runtime and self._is_unavailable(response)
                ):
                    raise DshBridgeError("DSH（后台代理）取消未获确认，保留原会话。")
        except DshBridgeError:
            if strict:
                raise
        finally:
            # 取消失败也须保留撤销水位。网络等待期间已接管的新运行自行保存。
            async with self._event_lock:
                if self.activation_id is None and self._control_generation == envelope["control_generation"]:
                    await self._save_mapping(state="idle")
        await self._activity("cancelled")

    async def close(self) -> None:
        await self._stop_context_resync()
        async with self._event_lock:
            suspend = self._opened and not self._retired and self.power_enabled()
            self._operation_generation += 1
            self._control_generation += 1
            envelope = self._envelope()
            self._retired = True
            self.checklists.clear()
            if self.activation_id is not None:
                self._recoverable_terminal = {"dsh_session_id": self.dsh_session_id, "epoch": self.epoch,
                    "activation_id": self.activation_id, "context_revision": self.last_applied_revision}
            self.activation_id = None
            self._notify_runtime_state()
        if suspend:
            try:
                await self.client.call("session.cancel", envelope)
            except DshBridgeError:
                pass
            # 关闭进程／重建组件仅暂停执行；退役由显式重置和一小时交接拥有。
            await self._save_mapping(state="waiting_user" if self._waiting_user else "idle")

    async def accept_event(self, payload: dict[str, Any]) -> BridgeResult:
        async with self._event_lock:
            try:
                event_body = _strict_event(payload)
            except DshBridgeError:
                return "conflict"
            event_id = str(payload["event_id"])
            encoded = json.dumps(event_body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            digest = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
            request_id = str(payload["request_id"])
            request_digest = hashlib.sha256(json.dumps(
                {"event_id": event_id, "event": event_body},
                ensure_ascii=False, sort_keys=True, separators=(",", ":"),
            ).encode("utf-8")).hexdigest()
            event_type = str(event_body["type"])
            terminal = event_type in {"input_required", "result", "no_action", "failed"}
            if self._last_terminal_event_id == event_id:
                if self._last_terminal_event_digest != digest:
                    return "conflict"
                if not self.is_terminal_replay(payload, normalized_event=event_body):
                    return "stale"
                if self._pending_mapping is not None:
                    state = self._pending_terminal_state or self._pending_mapping.state
                    await self._save_mapping(state=state)
                    await self._activity(state)
                return "duplicate"
            recovering = terminal and self.matches_recoverable_terminal(payload)
            # 同一运行的回执可以与增量同步交错。旧水位不能回滚同步状态。
            if not recovering and not await self._callback_matches_or_reconcile(payload, completed_fact=terminal):
                return "stale"
            self._notify_runtime_state()
            previous_request = self._accepted_requests.get(request_id)
            if previous_request is not None:
                return "duplicate" if previous_request == request_digest else "conflict"
            previous = self._accepted_events.get(event_id)
            if previous is not None:
                return "duplicate" if previous == digest else "conflict"

            activation_id = str(payload["activation_id"] if recovering else self.activation_id or "")
            if event_type == "input_required":
                text = str(event_body["question"])
            elif event_type == "failed":
                text = str(event_body["message"])
            else:
                text = str(event_body.get("text") or event_body.get("reason") or "")
            event = ShadowEvent(
                event_id=event_id,
                kind=event_type,  # type: ignore[arg-type]
                text=text,
                based_on_context_revision=int(payload["context_revision"]),
                activation_id=activation_id,
                source="agent",
                options=tuple(event_body.get("options") or ()),
                failure_code=(str(event_body["code"]) if event_type == "failed" else None),
                infrastructure=bool(event_body.get("infrastructure", False)),
            )
            if event_type == "progress":
                self._visible_status = self._activity_observation.progress(text)
            if self.production_sink is not None:
                await self.production_sink([event])
            self._accepted_events[event_id] = digest
            if len(self._accepted_events) > EVENT_IDEMPOTENCY_WINDOW:
                self._accepted_events.pop(next(iter(self._accepted_events)))
            self._accepted_requests[request_id] = request_digest
            if len(self._accepted_requests) > EVENT_IDEMPOTENCY_WINDOW:
                self._accepted_requests.pop(next(iter(self._accepted_requests)))

            if terminal:
                unread = payload.get("unread_revision", 0)
                if self._admitted_through > payload["context_revision"]:
                    unread = max(unread, self._admitted_through)
                self._last_terminal_activation_id = activation_id
                self._last_terminal_dsh_session_id = str(payload["dsh_session_id"])
                self._last_terminal_event_id = event_id
                self._last_terminal_event_digest = digest
                self._waiting_user = event_type == "input_required"
                self.activation_id = None
                self._recoverable_terminal = None
                state = "waiting_user" if self._waiting_user else (
                    "failed" if event_type == "failed" else "idle"
                )
                self._pending_terminal_state = state
                self._notify_runtime_state()
                if unread and self.on_unread_context and not recovering:
                    self.on_unread_context(unread)
                if self.on_mailbox_idle:
                    self.on_mailbox_idle()
                await self._save_mapping(state=state)
                await self._activity(state)
            else:
                await self._save_mapping(state="active")
            return "accepted"

    async def _control_matches(self, payload: dict[str, Any]) -> bool:
        """根控制按绑定和撤销代次核验，旧连接仍须匹配原评估。"""
        if self.execution_id and payload.get("activation_id") == self.execution_id:
            return (payload.get("voice_session_id") == self.voice_session_id
                    and payload.get("dsh_session_id") == self.dsh_session_id
                    and payload.get("epoch") == self.epoch
                    and 0 <= payload["context_revision"] <= max(
                        self.last_applied_revision, int(self.context_source.shadow_input_revision)))
        return self.activation_id is not None and await self._callback_matches_or_reconcile(payload)

    async def accept_early_silence(
        self, payload: dict[str, Any], request: Callable[[], Awaitable[str]],
    ) -> tuple[BridgeResult, str]:
        """Authorize one root activation's single-purpose silence request."""
        try:
            request_id = _strict_control_request(payload, set())
        except (KeyError, DshBridgeError):
            return "conflict", "invalid_request"
        async with self._event_lock:
            if not await self._control_matches(payload):
                return "stale", "stale_binding"
            identity = f"{payload['activation_id']}:{payload['epoch']}"
            previous = self._accepted_early_silence.get(request_id)
            if previous is not None:
                return ("duplicate", previous[1]) if previous[0] == identity else ("conflict", "request_id_conflict")
            status = await request()
            if status in {"scheduled", "already_pending", "already_finishing"}:
                self._accepted_early_silence[request_id] = (identity, status)
                if len(self._accepted_early_silence) > 4096:
                    self._accepted_early_silence.pop(next(iter(self._accepted_early_silence)))
                return "accepted", status
            return "conflict", status

    async def accept_proposal(self, payload, proposals) -> dict[str, Any]:
        """只允许有效根绑定登记动作询问。登记后由会话持有。"""
        _strict_control_request(payload, {"question", "pointer_intent"} if "pointer_intent" in payload else {"question"})
        question = payload["question"]
        if not isinstance(question, str) or not 1 <= len(question.strip()) <= 1000:
            raise DshBridgeError("动作询问需要 1 至 1000 字的问题。")
        async with self._event_lock:
            if not await self._control_matches(payload):
                return {"result": "stale"}
            if "pointer_intent" in payload:
                key = payload["pointer_intent"]
                if not isinstance(key, str) or len(key) != 32:
                    raise DshBridgeError("真实鼠标意图编号无效。")
                return proposals.pointer_intents.bind(key, self, proposals.runtime.devices, proposals, payload, self._run_seq)
            return proposals.create({**payload, "question": question.strip()}, self._run_seq)

    async def accept_display(
        self, payload: dict[str, Any], publish: Callable[[], Awaitable[dict[str, Any]]],
    ) -> dict[str, Any]:
        """受理当前后台根代理的图文操作，重复请求返回原投递编号。"""
        try:
            request_id = _strict_control_request(payload, {"display"})
            digest = hashlib.sha256(json.dumps(
                payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
            ).encode("utf-8")).hexdigest()
        except (KeyError, DshBridgeError, UnicodeEncodeError):
            return {"result": "conflict", "reason": "图文回调参数无效。"}
        async with self._event_lock:
            if not await self._control_matches(payload):
                return {"result": "stale", "reason": "后台图文请求所属执行范围已失效。"}
            previous = self._accepted_display.get(request_id)
            if previous is not None:
                if previous[0] != digest:
                    return {"result": "conflict", "reason": "同一图文请求编号已绑定其他内容。"}
                return {**previous[1], "result": "duplicate"}
            receipt = await publish()
            if receipt.get("result") == "accepted":
                self._accepted_display[request_id] = (digest, dict(receipt))
                if len(self._accepted_display) > EVENT_IDEMPOTENCY_WINDOW:
                    self._accepted_display.pop(next(iter(self._accepted_display)))
            return receipt

    async def accept_activity(self, payload: dict[str, Any]) -> BridgeResult:
        async with self._event_lock:
            if payload.get("run_origin") == "schedule":
                if not await self._adopt_scheduled_activation(payload):
                    return "stale"
            # 用量属于绑定会话；终态工具结算后仍接收最终供应商计数，不改变激活状态。
            if (payload.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
                    and payload.get("voice_session_id") == self.voice_session_id
                    and payload.get("dsh_session_id") == self.dsh_session_id
                    and payload.get("epoch") == self.epoch
                    and payload.get("context_revision") == self.last_applied_revision
                    and not self._retired):
                self._update_telemetry(payload)
            matched = await self._callback_matches_or_reconcile(payload, completed_fact=False)
            terminal_match = self._matches_pending_terminal_callback(payload)
            # 后台作业可跨越根代理结算；只接受最近结束的同一运行，下一激活会重置序号。
            detail_terminal_match = (self.activation_id is None and not self._retired
                and payload.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
                and payload.get("voice_session_id") == self.voice_session_id
                and payload.get("dsh_session_id") == self._last_terminal_dsh_session_id == self.dsh_session_id
                and payload.get("epoch") == self.epoch
                and payload.get("activation_id") == self._last_terminal_activation_id
                and payload.get("context_revision") == self.last_applied_revision
                and isinstance(payload.get("activity"), Mapping)
                and payload["activity"].get("stream") == "output")
            if not matched and not terminal_match and not detail_terminal_match:
                return "stale"
            if (not matched and terminal_match and "activity" not in payload
                    and payload.get("state", "running") not in {"idle", "cancelled", "waiting_user", "failed"}):
                return "stale"  # 正式终态可先到达，迟到的 running 展示不能重新打开该运行。
            raw_activity = payload.get("activity")
            normalized = None
            if "activity" in payload:
                if not isinstance(raw_activity, Mapping):
                    return "conflict"
                normalized = self._normalize_runtime_activity(raw_activity)
                if normalized is None:
                    return "conflict"
                if self.activation_id is None and (
                        not detail_terminal_match and (not terminal_match or normalized["stream"] != "tool"
                        or normalized["phase"] not in {"completed", "failed"})):
                    return "stale"
            # action_seq（动作序号）也约束空闲状态，避免旧状态清空新动作。
            if "action_seq" in payload or normalized is not None:
                action_seq = payload.get("action_seq")
                if (not isinstance(action_seq, int) or isinstance(action_seq, bool)
                        or not 1 <= action_seq <= 2**53 - 1):
                    return "conflict"
                if action_seq <= self._last_action_seq:
                    if payload.get("run_origin") == "schedule" and action_seq == 1:
                        return "duplicate"  # 首个确认回执丢失时，重放不能创建第二次运行。
                    return "stale"
                self._last_action_seq = action_seq
            if normalized is not None:
                await self._publish_activity_observation(normalized)
                if self.activity_sink is not None:
                    await self.activity_sink([{
                        "backend": "dsh", "state": "running",
                        "run_seq": self._run_seq,
                        "timestamp": utc_now_iso(),
                        "voice_session_id": self.voice_session_id,
                        "dsh_session_id": self.dsh_session_id,
                        "epoch": self.epoch,
                        **normalized,
                    }])
                return "accepted"
            callback_state = str(payload.get("state") or "running")
            if terminal_match and callback_state in {"idle", "cancelled", "waiting_user", "failed"}:
                callback_state = self._pending_terminal_state or callback_state
                self._pending_terminal_state = None
            was_running = self.root_running
            self._host_idle = callback_state in {"idle", "cancelled", "waiting_user", "failed"}
            if was_running and self._host_idle and self.on_mailbox_idle:
                self.on_mailbox_idle()
            await self._activity(callback_state, trace_revision=payload.get("trace_revision"))
            trace_revision = payload.get("trace_revision")
            if isinstance(trace_revision, int) and not isinstance(trace_revision, bool):
                self._trace_revision = max(self._trace_revision, trace_revision)
            return "accepted"

    def _activation_ended(self, activation: str | None) -> bool:
        return activation in self._ended_evaluations or activation in (
            self._last_terminal_activation_id, self._last_cancelled_activation_id)

    async def _adopt_scheduled_activation(self, payload: dict[str, Any]) -> bool:
        """记录真实宿主步骤的评估归属；兼容旧版定时回调。该编号不授予设备权限。"""
        if payload.get("run_origin") == "host" and (
                not self.execution_id or payload.get("execution_id") != self.execution_id):
            return False
        activation = payload.get("activation_id")
        old = self._recoverable_terminal
        if old and all(payload.get(key) == old.get(key) for key in ("dsh_session_id", "epoch", "activation_id")):
            return False  # 原运行只能补终态，普通定时回调不能重建其执行权限。
        # 仅接受宿主已结束、回执尚在途的直接前任。普通并发事件不能覆盖当前评估。
        replacing = (payload.get("run_origin") == "host" and self.activation_id is not None
                     and payload.get("previous_evaluation") == self.activation_id)
        revision = payload.get("context_revision")
        # 宿主已经读取本次在途同步时，其首个正式回调可以先于同步响应到达核心。
        inflight = (payload.get("run_origin") == "host" and type(revision) is int
                    and self.last_applied_revision < revision <= int(self.context_source.shadow_input_revision)
                    and self._context_inflight == (self.dsh_session_id, self.epoch, revision))
        if (self._retired or (self.activation_id is not None and self.activation_id != activation and not replacing)
                or payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION
                or payload.get("voice_session_id") != self.voice_session_id
                or not self.dsh_session_id or payload.get("dsh_session_id") != self.dsh_session_id
                or type(payload.get("epoch")) is not int
                or payload.get("epoch") != self.epoch
                or self.epoch != int(self.context_source.shadow_context_epoch)
                or type(revision) is not int
                or (revision != self.last_applied_revision and not inflight)
                or not isinstance(activation, str) or not activation.strip() or len(activation) > 160
                or self._activation_ended(activation)
                or payload.get("run_origin") not in ("schedule", "host")):
            return False
        if inflight:
            self.last_applied_revision = revision
        if self.activation_id == activation:
            return True
        self.activation_id = activation
        self._recoverable_terminal = None
        self._run_seq += 1
        self._last_action_seq = 0
        self._pending_terminal_state = None
        self._waiting_user = False
        self._visible_status = ""
        self._activity_observation.clear()
        await self._save_mapping(state="active")
        return True

    def _matches_pending_terminal_callback(self, payload: Mapping[str, Any]) -> bool:
        """Accept only late results from this run's terminal tool（只接收本次终态工具的迟到结果）。"""
        return (
            self.activation_id is None
            and self._pending_terminal_state is not None
            and not self._retired
            and payload.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
            and payload.get("voice_session_id") == self.voice_session_id
            and payload.get("dsh_session_id") == self._last_terminal_dsh_session_id == self.dsh_session_id
            and payload.get("epoch") == self.epoch
            and payload.get("activation_id") == self._last_terminal_activation_id
            and payload.get("context_revision") == self.last_applied_revision
        )

    @staticmethod
    def _normalize_runtime_activity(raw: Mapping[str, Any]) -> dict[str, Any] | None:
        """Validate DSH activity before its UI and transient Voice projections."""
        stream = raw.get("stream")
        phase = raw.get("phase")
        item_id = raw.get("item_id")
        if (not isinstance(stream, str) or not isinstance(phase, str)
                or not isinstance(item_id, str) or not item_id.strip() or len(item_id) > 160):
            return None
        if stream == "thinking":
            if phase == "delta":
                if set(raw) != {"stream", "phase", "item_id", "delta"}:
                    return None
                delta = raw.get("delta")
                if not isinstance(delta, str) or not delta or len(delta) > 2000:
                    return None
                return {
                    "item_id": item_id.strip(), "stream": stream, "phase": phase,
                    "delta": _safe_activity_text(delta, limit=2000),
                }
            if phase == "completed":
                if set(raw) != {"stream", "phase", "item_id"}:
                    return None
                return {"item_id": item_id.strip(), "stream": stream, "phase": phase}
            return None
        if stream in {"tool", "output"} and phase in {"started", "delta", "completed", "failed"}:
            if set(raw) - {"stream", "phase", "item_id", "tool_name", "tool_status", "text", "delta"}:
                return None
            raw_name = raw.get("tool_name")
            if not isinstance(raw_name, str) or not raw_name.strip() or len(raw_name) > 160:
                return None
            tool_name = _safe_activity_text(raw_name, limit=160).strip()
            tool_status = raw.get("tool_status")
            if (not tool_name or not isinstance(tool_status, str)
                    or tool_status not in {"running", "completed", "failed"}):
                return None
            if tool_status != phase and not (phase in {"started", "delta"} and tool_status == "running"):
                return None
            normalized = {
                "item_id": item_id.strip(), "stream": stream, "phase": phase,
                "tool_name": tool_name, "tool_status": tool_status,
            }
            for key, limit in (("text", 12000), ("delta", 2000)):
                if key in raw:
                    if not isinstance(raw[key], str) or len(raw[key]) > limit:
                        return None
                    normalized[key] = _safe_activity_text(raw[key], limit=limit)
            return normalized
        return None

    def _update_telemetry(self, payload: dict[str, Any]) -> None:
        """telemetry（插件用量）只允许有限的非负计数及缓存比例。"""
        revision = payload.get("trace_revision")
        value = payload.get("telemetry")
        if (not isinstance(value, dict) or type(revision) is not int
                or revision < 0 or revision < self._telemetry_trace_revision):
            return
        counts = ("context_token_estimate", "context_limit_tokens",
                  "provider_input_tokens", "provider_cached_tokens", "provider_output_tokens")
        safe: dict[str, Any] = {}
        for key in counts:
            count = value.get(key)
            if type(count) is int and 0 <= count <= 2**53 - 1:
                safe[key] = count
        for key in ("context_usage_percent", "provider_cache_hit_ratio"):
            count = value.get(key)
            if (type(count) in (int, float) and math.isfinite(count) and count >= 0
                    and (key != "provider_cache_hit_ratio" or count <= 1)):
                safe[key] = count
        if value.get("provider_usage_scope") == "session":
            safe["provider_usage_scope"] = "session"
        self._telemetry = safe
        self._telemetry_trace_revision = revision

    async def _publish_activity_observation(self, activity: Mapping[str, Any]) -> None:
        """Publish a ready local observation through the existing secondary adapter.

        Called inside the authenticated activity callback's event lock; there
        is no snapshot fetch, model call, timer or dispatch-time preparation.
        """
        if self.activation_id is None:
            return  # Late UI settlements cannot revive a finished observation scope.
        text = self._activity_observation.update(activity)
        if not text or text == self._visible_status:
            return
        self._visible_status = text
        if self.production_sink is not None:
            self._notify_runtime_state()
            await self.production_sink([ShadowEvent(
                event_id=uuid.uuid4().hex,
                kind="progress",
                text=text,
                based_on_context_revision=self.last_applied_revision,
                activation_id=self.activation_id,
                source="observer",
            )])

    def activity_observation_snapshot(self) -> dict[str, str] | None:
        """Read a ready, bounded view without I/O; keep its identity local."""
        if not self.available or self.activation_id is None or not self._visible_status:
            return None
        return {"activation_id": self.activation_id, "text": self._visible_status}

    def latest_context(self, since_revision: int) -> dict[str, Any]:
        value = self.context_source.shadow_context_update(since_revision, epoch=self.epoch)
        if isinstance(value, ShadowContextSnapshot):
            return {"mode": "snapshot", "epoch": value.epoch, "revision": value.revision,
                    "frames": [_frame(item) for item in value.frames]}
        if not value.frames:
            return {"mode": "unchanged", "epoch": value.epoch, "revision": value.to_revision,
                    "frames": []}
        return {"mode": "update", "epoch": value.epoch, "from_revision": value.from_revision,
                "revision": value.to_revision, "frames": [_frame(item) for item in value.frames]}

    def research_context(self) -> dict[str, Any]:
        """research_context（研究权威快照）：复用会话事实生产者，读取已提交完整事实。"""
        source = getattr(self.context_source, "research_context_snapshot", None)
        value = source() if callable(source) else self.context_source.shadow_context_snapshot()
        return {"mode": "snapshot", "epoch": value.epoch, "revision": value.revision,
                "frames": [_frame(item) for item in value.frames]}

    async def start_reference_materials(self):
        # 建立一次既有绑定，资料随后由研究生产者推送，无健康或目录轮询。
        try:
            if self.availability_waiter is not None and not await self.availability_waiter():
                return
            async with self._wake_lock:
                if not self._retired and not self._opened:
                    await self._ensure_open()
        except Exception as exc:
            log.warning("research.initial_binding_unavailable error_type=%s", type(exc).__name__)

    async def research(self, operation: str, **values: Any) -> dict[str, Any]:
        """research（独立模块端口）：业务仍由 DSH 插件处理，Python 只转发和只读投影。"""
        if operation not in {"catalog", "operation", "opportunity"}:
            raise ValueError("无效研究操作")
        async with self._wake_lock:
            if self._retired:
                return {"enabled": False, "cards": []}
            if not self._opened:
                await self._ensure_open()
            envelope = self._envelope(**values)
        response = await self.client.call(f"presearch.{operation}", envelope)
        if response.get("result") != "accepted":
            raise DshBridgeError(str(response.get("message") or "研究操作未受理"))
        return response.get("value") if isinstance(response.get("value"), dict) else {}

    def accept_research_catalog(self, catalog):
        if type(catalog["enabled"]) is not bool:
            raise ValueError("研究目录 enabled 必须为布尔值")
        self.reference_materials.replace("research_card", catalog["cards"], read_action="read_research_card")
        self.research_catalog = catalog

    def accept_checklists(self, snapshot):
        return self.checklists.accept(snapshot, self.context_source.ledger.secondary_mailbox)

    async def read_checklists(self, arguments):
        from .checklists import checklist_page
        async with self._wake_lock:
            if self._retired:
                raise DshBridgeError("代理清单会话已结束")
            if not self._opened:
                await self._ensure_open()
            envelope = self._envelope(**({"id": arguments["id"]} if "id" in arguments else {}))
        snapshot = await self.client.call("checklist.read", envelope)
        if (snapshot.get("result") != "accepted" or self._retired or
                (envelope["voice_session_id"], envelope["dsh_session_id"], envelope["epoch"]) !=
                (self.voice_session_id, self.dsh_session_id, self.epoch)):
            raise DshBridgeError("代理清单读取未确认")
        return checklist_page(snapshot, arguments)

    def _accept_permissions(self, value: Any) -> str:
        from .permissions import permission_snapshot, SCOPE_FIELDS
        if value is None:
            return "stale"
        try:
            current = permission_snapshot(value)
        except ValueError:
            return "conflict"
        if (self._retired or tuple(current[key] for key in SCOPE_FIELDS) !=
                (self.voice_session_id, self.dsh_session_id, self.epoch)):
            return "stale"
        previous = self._permissions
        if previous and all(previous[key] == current[key] for key in SCOPE_FIELDS):
            if current["revision"] < previous["revision"]:
                return "stale"
            if current["revision"] == previous["revision"]:
                return "duplicate" if current == previous else "conflict"
        self._permissions = current
        return "accepted"

    async def accept_permissions(self, payload: dict[str, Any]) -> str:
        """空闲也能采纳权限通知，不接受其他绑定或激活身份替代根身份。"""
        if (payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION
                or (payload.get("voice_session_id"), payload.get("dsh_session_id"), payload.get("epoch")) !=
                (self.voice_session_id, self.dsh_session_id, self.epoch)):
            return "stale"
        async with self._event_lock:
            return self._accept_permissions(payload.get("permissions"))

    async def set_permissions(self, payload: dict[str, Any]) -> dict[str, Any]:
        from .permissions import permission_request, SCOPE_FIELDS
        request = permission_request(payload)
        async with self._permissions_lock:
            scope = tuple(request[key] for key in SCOPE_FIELDS)
            def current():
                return (not self._retired and self._opened and scope ==
                        (self.voice_session_id, self.dsh_session_id, self.epoch))
            if not current():
                raise DshBridgeError("根会话已切换或尚未建立，请刷新后操作。")
            try:
                response = await self.client.call("session.permissions.set", self._envelope(**request))
            except DshBridgeError:
                # 回执未知时只读对账；不重写旧值，也不重复执行新的提权请求。
                if current():
                    try:
                        state = await self.client.call("session.state", self._envelope())
                    except DshBridgeError:
                        pass  # 保留未知结果，由后续会话快照或可靠通知对账。
                    else:
                        if current() and state.get("result") == "accepted":
                            self._accept_permissions(state.get("permissions"))
                raise
            if not current():
                raise DshBridgeError("原根会话权限回执已过期，未应用到当前会话。")
            original = response.get("original") if response.get("result") == "duplicate" else response
            incoming = original.get("permissions") if isinstance(original, dict) else None
            accepted = self._accept_permissions(incoming)
            matching = isinstance(incoming, dict) and tuple(incoming.get(key) for key in SCOPE_FIELDS) == scope
            if (response.get("result") not in {"accepted", "duplicate"} or accepted == "conflict"
                    or not matching or self._permissions is None):
                raise DshBridgeError("根权限已变化或结果未确认，请按最新状态重试。")
            return {"result": response["result"], "permissions": dict(self._permissions)}

    def snapshot(self) -> dict[str, Any]:
        return {
            "permissions": dict(self._permissions) if self._opened and not self._retired and self._permissions
                and (self._permissions["voice_session_id"], self._permissions["dsh_session_id"], self._permissions["epoch"]) ==
                (self.voice_session_id, self.dsh_session_id, self.epoch) else None,
            **self._telemetry,
            "backend": "dsh",
            "available": self.available,
            "active": self.root_running,
            "root_running": self.root_running,
            "user_input_required": self._waiting_user,
            "voice_session_id": self.voice_session_id,
            "dsh_session_id": self.dsh_session_id,
            "epoch": self.epoch,
            "context_revision": self.last_applied_revision,
            "activation_id": self.activation_id,
            "waiting_user": self._waiting_user,
            "status": self._visible_status,
            "checklist_progress": self.checklists.progress(),
            "trace_revision": self._trace_revision,
            "state": "retired" if self._retired else ("active" if self.root_running else "idle"),
        }

    def _callback_matches(self, payload: dict[str, Any]) -> bool:
        return (
            payload.get("protocol_version") == BRIDGE_PROTOCOL_VERSION
            and payload.get("voice_session_id") == self.voice_session_id
            and payload.get("dsh_session_id") == self.dsh_session_id
            and payload.get("epoch") == self.epoch
            and self.epoch == int(self.context_source.shadow_context_epoch)
            and payload.get("activation_id") == self.activation_id
            and payload.get("context_revision") == self.last_applied_revision
            and not self._retired
        )

    async def _callback_matches_or_reconcile(self, payload: dict[str, Any], *, completed_fact=False) -> bool:
        if self._callback_matches(payload):
            return True
        if (
            payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION
            or payload.get("voice_session_id") != self.voice_session_id
            or payload.get("dsh_session_id") != self.dsh_session_id
            or payload.get("epoch") != self.epoch
            or self.epoch != int(self.context_source.shadow_context_epoch)
            or payload.get("activation_id") != self.activation_id
            or self._retired
        ):
            return False
        payload_revision = payload.get("context_revision")
        current_revision = int(self.context_source.shadow_input_revision)
        if (
            not isinstance(payload_revision, int)
            or isinstance(payload_revision, bool)
            or payload_revision < self._activation_floor
            or payload_revision > current_revision
        ):
            return False
        if payload_revision <= self.last_applied_revision:
            return completed_fact and bool(self.activation_id)
        if self._context_inflight == (self.dsh_session_id, self.epoch, payload_revision):
            self.last_applied_revision = payload_revision
            return True
        try:
            state = await self._session_state()
        except DshBridgeError:
            return False
        state_revision = state.get("context_revision")
        if (
            not isinstance(state_revision, int)
            or isinstance(state_revision, bool)
            or state_revision < payload_revision
            or state_revision > current_revision
            or str(state.get("activation_id") or "") != str(self.activation_id or "")
        ):
            return False
        self.last_applied_revision = state_revision
        await self._save_mapping(state="active")
        log.info(
            "dsh.callback reconciled voice_session_id=%s activation_id=%s "
            "payload_revision=%s state_revision=%s",
            self.voice_session_id, self.activation_id,
            payload_revision, state_revision,
        )
        return True

    def is_terminal_replay(
        self, payload: dict[str, Any], *, normalized_event: dict[str, Any] | None = None,
    ) -> bool:
        """Recognize exactly the last persisted terminal callback after restart."""

        if not self.matches_last_terminal_identity(payload):
            return False
        try:
            event_body = normalized_event or _strict_event(payload)
        except DshBridgeError:
            return False
        if event_body.get("type") not in {"input_required", "result", "no_action", "failed"}:
            return False
        encoded = json.dumps(event_body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest() == self._last_terminal_event_digest

    def matches_last_terminal_identity(self, payload: dict[str, Any]) -> bool:
        """Match receipt routing fields, leaving body conflicts to accept_event."""

        if (
            payload.get("protocol_version") != BRIDGE_PROTOCOL_VERSION
            or payload.get("voice_session_id") != self.voice_session_id
            or payload.get("dsh_session_id") != self._last_terminal_dsh_session_id
            or payload.get("epoch") != self.epoch
            or self.epoch != int(self.context_source.shadow_context_epoch)
            or payload.get("activation_id") != self._last_terminal_activation_id
            or payload.get("event_id") != self._last_terminal_event_id
        ):
            return False
        return self.epoch == int(self.context_source.shadow_context_epoch)

    async def _stop_context_resync(self) -> None:
        task = self._context_resync_task
        self._context_resync_task = None
        if task is None or task.done() or task is asyncio.current_task():
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    def _envelope(self, **extra: Any) -> dict[str, Any]:
        execution = getattr(self, "execution_snapshot_provider", None)
        return {
            "voice_session_id": self.voice_session_id,
            "dsh_session_id": self.dsh_session_id,
            "epoch": self.epoch,
            "control_generation": self._control_generation,
            **({"execution_snapshot": execution()} if execution else {}),
            **extra,
        }

    @property
    def audio_available(self) -> bool:
        """audio_available（观察双路精修是否可用），从当前会话运行资源读取。"""
        ledger = getattr(self.context_source, "ledger", self.context_source)
        service = getattr(ledger, "screen_observation", None)
        return getattr(service, "audio_available", False) is True

    async def _save_mapping(self, *, state: str, retired: bool = False) -> None:
        now = time.time()
        mapping = DshSessionMapping(
            schema_version=2,
            voice_session_id=self.voice_session_id,
            backend="dsh",
            dsh_session_id=self.dsh_session_id,
            epoch=self.epoch,
            state=state,
            last_applied_revision=self.last_applied_revision,
            last_activation_id=self.activation_id,
            last_terminal_activation_id=self._last_terminal_activation_id,
            last_cancelled_activation_id=self._last_cancelled_activation_id,
            last_terminal_dsh_session_id=self._last_terminal_dsh_session_id,
            last_terminal_event_id=self._last_terminal_event_id,
            last_terminal_event_digest=self._last_terminal_event_digest,
            created_at=self._created_at,
            updated_at=now,
            retired_at=now if retired else None,
            session_created=self._session_created or self._opened,
            control_generation=self._control_generation,
            recoverable_terminal=self._recoverable_terminal,
        )
        async with self._mapping_lock:
            previous = self._saved_mapping
            if previous is not None and replace(mapping, updated_at=previous.updated_at,
                    retired_at=previous.retired_at) == previous:
                self._pending_mapping = None
                return
            self._pending_mapping = mapping
            await self.mapping_store.save(mapping)
            self._saved_mapping = mapping
            self._pending_mapping = None

    @property
    def execution_id(self) -> str | None:
        """根执行作用域与插件 rootExecutionId 一致。评估终态不撤销会话授权。"""
        if self._retired or not self.dsh_session_id or self.epoch != int(self.context_source.shadow_context_epoch):
            return None
        key = ["root-execution", self.voice_session_id, self.dsh_session_id, self.epoch, self._control_generation]
        return hashlib.sha256(json.dumps(key, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()[:32]

    @property
    def root_running(self) -> bool:
        """根推理忙闲，独立于会话是否存在以及后台任务是否仍在运行。"""
        return not self._retired and self.activation_id is not None and not self._waiting_user and not self._host_idle

    @property
    def activation_id(self) -> str | None:
        return self._activation_id

    @activation_id.setter
    def activation_id(self, value: str | None) -> None:
        if value and value != self._activation_id:
            self._host_idle = False
            self._activation_floor = max(0, self.last_applied_revision)
            self._admitted_through = 0
        if self._activation_id and self._activation_id != value:
            self._ended_evaluations[self._activation_id] = None
            if len(self._ended_evaluations) > EVENT_IDEMPOTENCY_WINDOW:
                self._ended_evaluations.pop(next(iter(self._ended_evaluations)))
        self._activation_id = value

    def _notify_runtime_state(self) -> None:
        """同步 activation_id（有效激活标识），即使没有界面活动订阅也清理旧进度。"""
        if self.activation_id is None:
            self._activity_observation.clear()
            self._visible_status = ""
        if callback := getattr(self, "on_mailbox_change", None):
            callback()
        setter = getattr(self.context_source, "set_shadow_runtime_state", None)
        if callable(setter):
            setter(available=self.available, active=self.root_running,
                   activation_id=self.activation_id or "")

    async def _activity(self, state: str, **extra: Any) -> None:
        self._notify_runtime_state()
        if self.activity_sink is not None:
            if state == "running":
                stream, phase, item_id = "lifecycle", "started", f"run-{self._run_seq}"
            elif state in {"idle", "cancelled", "waiting_user"}:
                stream, phase, item_id = "lifecycle", "completed", f"run-{self._run_seq}"
            elif state == "failed":
                stream, phase, item_id = "lifecycle", "failed", f"run-{self._run_seq}"
            else:
                return
            await self.activity_sink([{
                "backend": "dsh", "state": state,
                "run_seq": self._run_seq,
                "item_id": item_id,
                "stream": stream,
                "phase": phase,
                "timestamp": utc_now_iso(),
                "voice_session_id": self.voice_session_id,
                "dsh_session_id": self.dsh_session_id,
                "epoch": self.epoch,
                **extra,
            }])


class DshBridgeHub:
    """Routes authenticated plugin callbacks to the exact bound Voice session."""

    def __init__(self, token: str) -> None:
        self._token = token
        self._sessions: dict[str, DshShadowAgentSession] = {}

    def register(self, session: DshShadowAgentSession) -> None:
        self._sessions[session.voice_session_id] = session

    def unregister(self, session: DshShadowAgentSession) -> None:
        if self._sessions.get(session.voice_session_id) is session:
            self._sessions.pop(session.voice_session_id, None)

    def authorize(self, authorization: str | None, remote_host: str | None) -> bool:
        if remote_host not in {"127.0.0.1", "::1"} or authorization is None:
            return False
        return secrets.compare_digest(authorization, f"Bearer {self._token}")

    def resolve(self, payload: dict[str, Any]) -> DshShadowAgentSession | None:
        value = payload.get("voice_session_id")
        return self._sessions.get(value) if isinstance(value, str) else None
