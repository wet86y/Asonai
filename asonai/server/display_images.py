"""图文卡片的单图来源。交互端文件原位展示，核心图片复用当前连接的会话图片分块。"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ntpath
from pathlib import Path
import re
from uuid import uuid4

from ..devices.file_transfer import DeviceFileTransferStore


def image_reference(content: str | None) -> str | None:
    """只识别独占一行的图片，普通文字和原有网络直链仍交给原排版器。"""
    for line in (content or "").splitlines():
        match = re.fullmatch(r"!\[[^\]]*\]\((.+)\)", line.strip())
        if match:
            reference = match[1].strip()
            if reference.startswith("<") and reference.endswith(">"):
                reference = reference[1:-1]
            if reference.lower().startswith("https:"):
                return None
            return reference
    return None


def _file_path(root, reference):
    # 两端均按目标机器的磁盘解析，不能把未识别的协议或网络共享当成磁盘路径。
    drive, tail = ntpath.splitdrive(reference)
    if (not reference or ":" in tail or (drive and not re.fullmatch(r"[A-Za-z]:", drive))
            or (drive and not tail.startswith(("/", "\\"))) or (not drive and tail.startswith(("/", "\\")))):
        raise ValueError("请使用本机磁盘路径、会话或观察图片引用，或已有的加密图片直链。")
    return ntpath.normpath(ntpath.join(str(root), reference))


def _file_image(path):
    from PIL import Image

    # 文件归属和目录联接规则与现有设备文件通道一致。未识别为图片时不向客户端发送文件。
    with DeviceFileTransferStore._safe_regular_file(path).open("rb") as stream:
        with Image.open(stream) as image:
            mime = image.get_format_mimetype()
            if not mime or not mime.startswith("image/"):
                raise ValueError("该文件不是可展示的图片。")
            stream.seek(0)
            data = stream.read()
    return _encoded(data, mime)


def _encoded(data, mime):
    return {"base64": base64.b64encode(data).decode("ascii"), "mime_type": mime,
            "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def _archive_image(archive, asset):
    with archive.lease([asset]) as rows:
        info, data = rows[0]
        return {"base64": base64.b64encode(data).decode("ascii"), "mime_type": "image/png",
                "bytes": info["bytes"], "sha256": info["sha256"]}


async def prepare_image(runtime, target, conversation, reference):
    """只在展示后台任务中取图。返回窗口描述和可选的分块正文，后者不进入消息总线。"""
    if reference.startswith("attachment:"):
        identity = reference.removeprefix("attachment:")
        item = await asyncio.to_thread(runtime.history.screen_attachment, conversation, identity, materialize=False)
        if item is None:
            raise ValueError("当前会话找不到这张附件图片。")
    elif reference.startswith("observation:"):
        cycle, _, asset = reference.removeprefix("observation:").partition("/")
        service = runtime.history.screen_observation
        if not cycle or not asset or service is None:
            raise ValueError("请提供观察归档周期号和拼图编号。")
        owner = service.material_service({"cycle_id": cycle})
        archive = owner.bound_archive(conversation)
        if archive is None or archive.cycle_id != cycle:
            raise ValueError("观察图片不属于当前会话或归档已失效。")
        item = await asyncio.to_thread(_archive_image, archive, asset)
        if owner.bound_archive(conversation) is not archive:
            raise ValueError("观察归档已经切换。")
    elif target.device is not None and not reference.startswith("server:"):
        workspaces = runtime.device_remote_sessions.execution_workspaces(target.binding.device_id)
        workspace = next((row for row in workspaces if row["default"]), None)
        if not workspace:
            raise ValueError("展示设备尚未提供文件工作区，未改读服务端。")
        return {"local_image": {
            "path": _file_path(workspace["path"], reference),
            "workspace_id": workspace["workspace_id"], "scope_id": workspace["scope_id"],
            **target.binding.__dict__,
        }}, None
    else:
        root = (runtime._runtime_data_dir or runtime.paths.history.parent) / "workspace"
        path = _file_path(root, reference.removeprefix("server:"))
        item = await asyncio.to_thread(_file_image, Path(path))
    # 每次投递单独持有图片，避免同名附件的旧分块写入后续卡片。
    descriptor = {"conversation_id": conversation, "attachment_id": f"display-{uuid4().hex}",
                  **{key: item[key] for key in ("mime_type", "bytes", "sha256")}}
    return {"image": descriptor}, item["base64"]
