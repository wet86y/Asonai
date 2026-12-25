"""Contracts for the session-scoped single Shadow Agent runtime."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal


ShadowEventKind = Literal[
    "progress", "information", "input_required", "result", "no_action", "failed",
]
ShadowInformationSource = Literal["agent", "observer"]
ContextOrigin = Literal["user", "main_agent", "external_system", "runtime"]
WakeResult = Literal["started", "coalesced", "already_current", "unavailable"]


@dataclass(frozen=True)
class ShadowContextFrame:
    revision: int
    origin: ContextOrigin
    kind: str
    content: Any


@dataclass(frozen=True)
class ShadowContextSnapshot:
    epoch: int
    revision: int
    frames: tuple[ShadowContextFrame, ...]


@dataclass(frozen=True)
class ShadowContextUpdate:
    epoch: int
    from_revision: int
    to_revision: int
    frames: tuple[ShadowContextFrame, ...]


@dataclass(frozen=True)
class ShadowEvent:
    event_id: str  # 事件标识：用于 Bridge 回调幂等去重。
    kind: ShadowEventKind  # 事件类型：区分界面进度、可替换信息及终态语义。
    text: str  # 文本正文：按事件类型采用相应长度上限。
    based_on_context_revision: int  # 上下文修订号：表示事件依据的权威输入版本。
    activation_id: str = ""  # 激活标识：将事件限制在一次有效任务激活内。
    source: ShadowInformationSource = "agent"  # 来源：根 Agent 或状态观察器。
    options: tuple[str, ...] = ()  # 选项列表：仅供需要用户输入的终态使用。
    failure_code: str | None = None  # 失败代码：仅供失败终态记录。
    infrastructure: bool = False  # 基础设施标记：指示失败是否属于基础设施故障。


@dataclass(frozen=True)
class DurableVoiceEvent:
    """A persisted ordinary DSH event, independent of Shadow activation state."""

    event_id: str  # 事件标识：用于持久信箱的幂等确认。
    text: str  # 事件文本：独立投递给语音主线的正文。
    source_session_id: str  # 来源会话标识：记录生成该持久事件的 DSH 会话。
    payload: dict[str, Any] = field(default_factory=dict)  # 附加数据：只属于持久语音事件，不属于 Bridge 终态。


def parse_shadow_wake(value: Any) -> bool:
    if value != {}:
        raise ValueError("request_shadow（请求根代理）只传动作名")
    return True


def request_shadow_action_definition() -> dict[str, Any]:
    return {
        "name": "request_shadow",
        "description": (
            "只输出动作名，不附参数。"
            "提醒根代理查看最新交流和环境事实，由根代理自主判断。"
            "每份决策最多一次，可与其他动作并用。调用不表示当前必须向用户说话，也不代表任务已经完成。"
        ),
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "required": [], "properties": {},
        },
    }
