"""Root permissions（根执行权限）：严格线协议校验，不保存权限配置。"""
from typing import Any

PRESETS = frozenset({"workspace-write", "danger-full-access"})
SCOPE_FIELDS = ("voice_session_id", "dsh_session_id", "epoch")

def permission_snapshot(value: Any) -> dict[str, Any]:
    """校验权限快照；revision（权限修订）独立于运行活动序号。"""
    if (not isinstance(value, dict) or set(value) != {*SCOPE_FIELDS, "revision", "preset"}
            or any(not isinstance(value.get(key), str) or not 0 < len(value[key]) <= 160 for key in SCOPE_FIELDS[:2])
            or type(value.get("epoch")) is not int or not 0 < value["epoch"] <= 2**53 - 1
            or type(value.get("revision")) is not int or not 0 <= value["revision"] <= 2**53 - 1
            or not isinstance(value.get("preset"), str) or value["preset"] not in PRESETS):
        raise ValueError("根权限快照字段无效。")
    return dict(value)

def permission_request(value: Any) -> dict[str, Any]:
    """写入仅能以原绑定、原修订及幂等编号修改两档权限。"""
    if (not isinstance(value, dict) or set(value) != {*SCOPE_FIELDS, "expected_revision", "preset", "request_id"}
            or not isinstance(value.get("request_id"), str) or not 0 < len(value["request_id"]) <= 160):
        raise ValueError("根权限修改字段无效。")
    permission_snapshot({key: value[key] for key in (*SCOPE_FIELDS, "preset")} | {"revision": value["expected_revision"]})
    return dict(value)
