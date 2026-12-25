"""原生电脑操控第八版的设备合同。只准入有界发现、已发现应用启动和固定窗口动作。"""
from __future__ import annotations

from typing import Any

from .desktop_contract import CUA_CAPABILITY, CUA_OPERATIONS, NATIVE_DEVICE_OPERATIONS


# 受管电脑程序沿用锁定的官方 Windows（微软桌面系统）传输默认值。
PROGRAM_REQUEST_BYTES = 1024 * 1024  # 电脑程序请求字节数
PROGRAM_RESPONSE_BYTES = 32 * 1024 * 1024  # 电脑程序回执字节数
PROGRAM_TIMEOUT_MS = 60_000  # 电脑程序外层通信时限（毫秒），含助手冷启动


def is_program_readiness_query(operation: str, arguments: Any) -> bool:
    """就绪查询只观察原程序，派发后的动作及取消策略与普通电脑操作不同。"""
    return operation == "desktop.execute" and isinstance(arguments, dict) and arguments.get("method") == "programReady"


def _text(value: Any, limit: int) -> bool:
    return isinstance(value, str) and 0 < len(value) <= limit and "\0" not in value


def _int(value: Any) -> bool:
    return type(value) is int and -(2**31) <= value < 2**31


def validate_program_steps(method: str, params: dict[str, Any]) -> None:
    """仅校验批次结构和步骤引用，实际方法由原生组件解析。"""
    if method == "batch":
        steps = params.get("steps")
        if (not isinstance(steps, list) or not 1 <= len(steps) <= 32
                or any(not isinstance(step, dict) or not {"method", "params"} <= set(step) or set(step)-{"method", "params", "fromStep"}
                       or not isinstance(step["method"], str) or step["method"] in {"batch", "getApp", "launchApp"}
                       or not isinstance(step["params"], dict) for step in steps)):
            raise ValueError("电脑批次需要一至三十二个非嵌套步骤。")
        for index, step in enumerate(steps):
            if "fromStep" in step and (type(step["fromStep"]) is not int or not 0 <= step["fromStep"] < index):
                raise ValueError("批次目标必须引用前序结果。")


def valid_cua_action(operation: str, args: dict[str, Any]) -> bool:
    """valid_cua_action（校验动作）：拒绝跨动作字段、任意程序路径、参数和脚本入口。"""
    if operation == "desktop.execute":
        if is_program_readiness_query(operation, args):  # 只允许查询上一动作的原生就绪状态
            params = args.get("params")
            if not isinstance(params, dict):
                return False
            fields = {"ticket", "kind", "title"}
            if "waitMs" in params:  # waitMs（本次可用的事件监听毫秒数）
                fields.add("waitMs")
                if not _int(params["waitMs"]) or not 1 <= params["waitMs"] <= 3000:
                    return False
            if params.get("kind") == "control":
                fields.add("selector")  # selector（控件查找条件）只接受原批次的类型与名称
                selector = params.get("selector")
                if (not isinstance(selector, dict) or set(selector) != {"role", "name"}
                        or not _text(selector["role"], 80) or not selector["role"].isascii()
                        or not selector["role"].isalpha() or not _text(selector["name"], 256)):
                    return False
            title = params.get("title")
            terms = title if isinstance(title, list) else [title]
            return (set(args) == {"method", "params", "owner", "generation"}
                    and _text(args["owner"], 256) and _text(args["generation"], 128)
                    and set(params) == fields
                    and isinstance(params["ticket"], str) and len(params["ticket"]) == 32
                    and all(c in "0123456789abcdef" for c in params["ticket"])
                    and params["kind"] in ("edit", "submit", "read", "window", "title", "control", "freshEdit")
                    and 1 <= len(terms) <= 8 and all(isinstance(term, str) and "\0" not in term
                        and len(term) <= 128 and bool(term) == (params["kind"] == "title") for term in terms))
        methods = {"getCapabilities","listApps","findApps","getApp","launchApp","activate","show","listWindows","getState",
                   "listActions","getActionSchema","performAction","invoke","mouseMove","toggleMouse","click","setValue",
                   "selectText","typeText","paste","pressKey","sendKeyEvent","scroll","drag","screenshot",
                   "getHeldInputs","releaseHeldInputs","takeWindowActivity","releaseProgram","releaseProgramInputs","inspectWindow",
                   "readText","readTable","manageWindow","waitWindow","findControl","waitControl","replaceTextVerified","batch"}
        return (not (set(args) - {"method","params","generation","owner","delivery_ticket","delivery_tickets","transfer_id"}) and set(args) >= {"method","params","owner"}
                and isinstance(args.get("method"),str) and args["method"] in methods
                and _text(args.get("owner"),256) and isinstance(args["params"],dict)
                and ("generation" not in args or _text(args["generation"],128))
                and ("transfer_id" not in args or isinstance(args["transfer_id"],str) and len(args["transfer_id"])==32 and all(c in "0123456789abcdef" for c in args["transfer_id"]))
                and ("delivery_ticket" not in args or _text(args["delivery_ticket"],32))
                and ("delivery_tickets" not in args or isinstance(args["delivery_tickets"],dict)
                     and len(args["delivery_tickets"])<=32 and all(isinstance(key,str) and key.isdigit() and 0<=int(key)<32 and _text(value,32) for key,value in args["delivery_tickets"].items())))
    return False


def observation_cua(data: Any, window_id: int) -> dict[str, Any] | None:
    """observation_cua（窗口活动与变化）：辅助证据无效时保留基础结构与截图。"""
    if not isinstance(data, dict) or not _text(data.get("generation"), 128):
        return None
    activity = data.get("activity")
    if (not isinstance(activity, dict) or type(activity.get("windowId")) is not int
            or activity["windowId"] != window_id or not isinstance(activity.get("sources"), list)
            or len(activity["sources"]) > 32 or any(not _text(item, 80) for item in activity["sources"])):
        return None
    changes = data.get("changes")
    origin = data.get("origin")
    proof = {"origin": origin} if (_text(origin, 32) and len(origin) == 32
                                   and all(c in "0123456789abcdef" for c in origin)) else {}
    if type(data.get("capturedAt")) is int:
        proof["capturedAt"] = data["capturedAt"]
    hit = activity.get("hit")
    return {**proof, "generation": data["generation"], "activity": {"windowId": window_id, "sources": activity["sources"],
            **({"hit":hit} if _text(hit,256) else {})},
            "changes": changes[:8192] if isinstance(changes, str) else "",
            "truncated": data.get("truncated") is True or isinstance(changes, str) and len(changes) > 8192,
            "incomplete": data.get("incomplete") is True}
