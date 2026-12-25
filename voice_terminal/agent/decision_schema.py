"""V0.6（第六版）决策结构：从真实动作合同生成供应方分支，本地验证仍为执行依据。"""
from __future__ import annotations

from copy import deepcopy
from typing import Any, Iterable

from .display_decision import DISPLAY_SCHEMA


# 首次请求与协议纠正共用动作形状说明，具体字段由当步结构决定。
ACTION_SHAPE_GUIDANCE = (
    '按动作结构填写。仅声明 name（动作名）时只发动作名，不附参数。'
    '声明 arguments（参数）时同时提交该动作的参数对象。'
)


def decision_schema(action_definitions: Iterable[dict[str, Any]], *, include_display: bool = False,
                    include_proposal: bool = False) -> dict[str, Any]:
    """Build a stable, provider-compatible schema from the local action catalog.

    每个动作项分别匹配其真实参数；供应方结构与本地合同共用动作定义。
    """

    definitions = [d for d in action_definitions if isinstance(d, dict) and d.get("name")]
    if any(d["name"] == "request_thinking" for d in definitions):
        raise ValueError("request_thinking（追加思考动作）已归档。")
    branches = [{"type": "object", "additionalProperties": False,
                 "required": ["name", "arguments"], "properties": {
                     "name": {"type": "string", "enum": [d["name"]]},
                     "arguments": deepcopy(d["parameters"]),
                 }} for d in definitions]
    for definition, branch in zip(definitions, branches):
        if definition["name"] == "request_shadow":
            branch["required"] = ["name"]
            del branch["properties"]["arguments"]
    actions = {"type": "array", "maxItems": 8 if branches else 0,
               "items": {"anyOf": branches} if branches else {"type": "string"}}

    schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["speak", "actions"],
        "properties": {
            "speak": {
                "type": "object",
                "additionalProperties": False,
                # 供应方播报结构固定声明这些必填字段；空正文在本地解释为等待或取消。
                "required": ["state", "controls", "text"],
                "properties": {
                    # ``revision`` carries only the new tail; the local runtime
                    # stitches it onto the locked prefix.  ``cancel`` may carry
                    # replacement text: empty means stop only, non-empty means
                    # stop and replace.
                    "state": {"type": "string",
                              "enum": ["speak", "revision", "cancel", "wait"]},
                    "controls": {"type": "array", "maxItems": 4, "items": {
                        "type": "object", "additionalProperties": False,
                        "required": ["name", "value"],
                        "properties": {"name": {"type": "string"}, "value": {"type": "string"}},
                    }},
                    "text": {"type": "string"},
                },
            },
            "actions": actions,
        },
    }
    if include_display:
        schema["required"].append("display")
        schema["properties"]["display"] = deepcopy(DISPLAY_SCHEMA)
    if include_proposal:
        schema["required"].append("proposal_reply")
        schema["properties"]["proposal_reply"] = {
            "type": ["string", "null"], "enum": ["同意", "拒绝", "修改", None],
            "description": "本轮用户对指定动作询问的答复。修改只表示提出了不同意见。没有明确答复时为 null（空值）。",
        }
    return schema
