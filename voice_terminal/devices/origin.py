"""Authenticated origin（认证发起设备）：只在核心内部转发上下文中传递。"""
from contextvars import ContextVar
from .manager import Target

origin: ContextVar[Target | None] = ContextVar("device_origin", default=None)  # origin（可信发起设备绑定）。
