"""主语音本轮可用的后台委派和会话动作。"""
from __future__ import annotations

from voice_terminal.shadow_agent.contracts import request_shadow_action_definition
from .listening import LISTENING_ACTION
from copy import deepcopy
import asyncio
from voice_terminal.session.reference_materials import ReferenceMaterials


class VoiceShadowRegistry:
    """Publish action definitions for the capabilities attached to this session."""

    def __init__(self, *, available: bool, capture_service=None, supports_images=False, research_port=None, device_materials=None) -> None:
        self.available = available
        self.capture_service = capture_service
        self.supports_images = supports_images
        self.research_port = research_port  # research_port（独立研究模块转发端口）。
        self.device_materials = device_materials
        self.reference_materials = (device_materials.references if device_materials is not None else
                                    research_port.reference_materials if research_port is not None else ReferenceMaterials())
        self._research_task = None

    def begin_turn(self, _episode_id: str) -> None:
        if self.research_port is not None and self._research_task is None:
            self._research_task = asyncio.create_task(self.research_port.start_reference_materials(), name="research-initial-snapshot")

    def cancel_turn(self, _episode_id: str) -> None:
        return None

    def close(self) -> None:
        if self.device_materials is not None:
            self.device_materials.close()
        if self._research_task is not None:
            self._research_task.cancel()

    def action_definitions(self) -> list[dict]:
        result = [request_shadow_action_definition()] if self.available else []
        result.append(deepcopy(LISTENING_ACTION))
        if self.supports_images:
            request = {"request": {"type": "boolean", "const": True, "description": "请求执行标记，固定为真"}}
            target = {"target": {"type": "string", "minLength": 1, "maxLength": 512, "description": "desktop（全局）或唯一完整窗口标题"}}
            result.append({"name": "capture_screen", "description": "默认截取鼠标所在屏幕的同帧全局图与局部图，指定唯一完整窗口标题时返回该窗口原图。",
                "parameters": {"anyOf": [{"type": "object", "properties": fields, "required": list(fields),
                                         "additionalProperties": False} for fields in (request, {**request, **target})]}})
        from .interaction import extra_definitions
        return result + extra_definitions()

    def service_status(self, name: str) -> str:
        if name == "read_research_card":  # 旧版资料生产者的服务状态，不注册为模型动作。
            return "READY" if (self.device_materials is not None or self.research_catalog.get("enabled")
                               or self.available and callable(getattr(self.research_port, "read_checklists", None))) else "DISABLED"
        if name in {"resolve_requests", "read_material", "display"}:
            return "READY"  # 本次目标资格由冻结目录决定。
        if name == "continue_listening":
            return "READY"
        if name == "capture_screen":
            return "READY" if self.supports_images and self.capture_service and self.capture_service.available else "DISABLED"
        return "READY" if name == "request_shadow" and self.available else "DISABLED"

    @property
    def research_catalog(self):
        return self.research_port.research_catalog if self.research_port is not None else {"enabled": False, "cards": []}

    def shadow_observation_snapshot(self) -> dict | None:
        """Read the bound DSH producer’s ready view."""
        reader = getattr(self.research_port, "activity_observation_snapshot", None)
        return reader() if callable(reader) else None

    async def read_research(self, arguments: dict, request_id: str) -> dict:
        if self.research_port is None:
            raise RuntimeError("研究模块不可用")
        if arguments.get("source") == "checklist":
            return await self.research_port.read_checklists(arguments)
        return await self.research_port.research("operation", request_id=request_id,
                                                 input={"action": "read", **{k: v for k, v in arguments.items() if k != "source"}})
