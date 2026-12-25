"""统一桌面结果的材料正文还原；持久台账始终保留原动作描述符。"""
from __future__ import annotations

import json
from .desktop_cua import PROGRAM_RESPONSE_BYTES
from .file_transfer import device_file_transfer_id

FORMAT = "desktop-execute-json-v1"
MAX_BYTES = PROGRAM_RESPONSE_BYTES


def public_result(value):
    """public_result（历史回执投影）：保留动作证明，移除图像正文及内部目标凭据。"""
    if isinstance(value, list):
        return [public_result(item) for item in value]
    if not isinstance(value, dict):
        return value
    if value.get("mimeType") == "image/png" and isinstance(value.get("data"), str):
        return {"feedback_unavailable": True, "code": "IMAGE_HISTORY_REDACTED"}
    return {key: public_result(item) for key, item in value.items()
            if key not in {"appHandle", "snapshotId", "delivery_ticket", "delivery_tickets", "owner", "readinessId"}}


async def restore_result(store, connection, request_id: str, descriptor: dict):
    """restore_result（还原原请求正文）：消费一次材料，核对原生代次及执行事实。"""
    if descriptor.get("format") != FORMAT:
        return descriptor
    transfer = device_file_transfer_id(connection, request_id)
    if (descriptor.get("transfer_id") != transfer or descriptor.get("path") != f"transfer:{transfer}"
            or type(descriptor.get("bytes")) is not int or not 0 < descriptor["bytes"] <= MAX_BYTES):
        raise ValueError("电脑结果材料与原任务不匹配。")
    raw = await store.consume_material(transfer_id=transfer, device_id=connection.device_id,
        connection_generation=connection.connection_generation, executor_generation=connection.executor_generation,
        expected_bytes=descriptor["bytes"], expected_sha256=descriptor.get("sha256"))
    def unique(pairs):
        out = {}
        for name, item in pairs:
            if name in out:
                raise ValueError("电脑结果正文包含重复字段。")
            out[name] = item
        return out
    def invalid(_):
        raise ValueError("电脑结果正文包含非有限数字。")
    try:
        value = json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)
    except RecursionError as error:
        raise ValueError("电脑结果正文嵌套过深。") from error
    def verify(proof, full):
        if not isinstance(full, dict):
            raise ValueError("电脑结果正文格式无效。")
        for name, item in proof.items():
            if name in {"format", "transfer_id", "path", "bytes", "sha256", "feedback_unavailable", "result"}:
                continue
            if name in {"value", "evidence"}:
                verify(item, full.get(name))
            elif name == "completed_steps":
                steps = full.get(name)
                if not isinstance(steps, list) or len(steps) != len(item):
                    raise ValueError("电脑结果正文的完成前缀不匹配。")
                for left, right in zip(item, steps):
                    verify(left, right)
            elif name not in full or type(full[name]) is not type(item) or full[name] != item:
                raise ValueError("电脑结果正文的执行证据不匹配。")
    verify(descriptor, value)
    return value
