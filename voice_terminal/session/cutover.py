"""会话版本切换。旧会话文件原样归档，宿主旧根仅按持久映射退役。"""
import json
import logging
import os
from pathlib import Path
import re
from uuid import NAMESPACE_URL, uuid5

from ..compatibility import _safe
from ..paths import atomic_json

logger = logging.getLogger(__name__)
_GROUP = "history/before-diary-v2"
_DIARY_MAPPINGS = ("dsh/session-mappings.json", "session-mappings.json")
_DIARY_STANDALONE_BINDINGS = ("active-voice-session.json", "session-mappings.json")
_SOURCES = (
    "history/active-voice-session.json", "active-voice-session.json",
    *_DIARY_MAPPINGS,
    "history/pending-transfer.json", "history/archive-backlog.json",
    "config/continuity-state.json", "config/continuity-handoff.json", "config/voice-mailbox.json",
    *(prefix + "/active-session" + suffix
      for prefix in ("history", "history/archives/.journals")
      for suffix in (".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".sqlite3-journal", ".md")),
)
SESSION_GENERATION = 3  # SESSION_GENERATION（活动会话存储版本）。
_EXCHANGE_GROUP = "history/before-root-exchange-v3"
_EXCHANGE_MAPPINGS = ("dsh/session-mappings-v2.json", "session-mappings-v2.json")
_STANDALONE_BINDINGS = ("active-voice-session-v2.json", "session-mappings-v2.json")
_EXCHANGE_SOURCES = (
    "history/active-voice-session-v2.json", "active-voice-session-v2.json",
    *_EXCHANGE_MAPPINGS,
    *("history/session-v2/" + name for name in (
        "pending-transfer.json", "archive-backlog.json", "continuity-state.json",
        "continuity-handoff.json", "voice-mailbox.json")),
    *("history/session-v2/archives/.journals/active-session" + suffix
      for suffix in (".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".sqlite3-journal", ".md")),
)


def _check_idle(path: Path):
    """只探测旧文件使用状态，遇到占用则留在原位，下次启动再归档。"""
    if not path.is_file():
        raise ValueError("旧会话归档来源并非普通文件")
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                           wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
        create.restype = wintypes.HANDLE
        handle = create(str(path), 0x80000000, 0, None, 3, 0, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        kernel.CloseHandle(wintypes.HANDLE(handle))


def archive_before_diary(data: Path):
    """固定旧文件白名单。新版本采用独立命名，归档失败不会复活旧会话。"""
    _archive_sources(data, _GROUP, _SOURCES, 2)


def archive_before_root_exchange(data: Path, standalone_bindings: Path | None = None):
    """旧活动会话移入归档，已封存的会话目录及共享日程仍保存在原位置。"""
    archive_before_diary(data)
    _archive_sources(data, _EXCHANGE_GROUP, _EXCHANGE_SOURCES, SESSION_GENERATION)
    if standalone_bindings is not None and standalone_bindings.resolve() != data.resolve():
        _archive_sources(standalone_bindings, _GROUP, _DIARY_STANDALONE_BINDINGS, 2)
        _archive_sources(standalone_bindings, _EXCHANGE_GROUP, _STANDALONE_BINDINGS, SESSION_GENERATION)


def _archive_sources(data: Path, group: str, names: tuple[str, ...], version: int):
    try:
        manifest = _safe(data, group + "/manifest.json")
        if manifest.exists():
            return
        sources = []
        for name in names:
            source = _safe(data, name)
            target = _safe(data, group + "/" + name)
            if source.exists():
                if target.exists():
                    raise FileExistsError("旧会话归档同名文件已存在")
                _check_idle(source)
                sources.append((source, target))
        for source, target in sources:
            target.parent.mkdir(parents=True, exist_ok=True)
            source.rename(target)
        # 归档组本身就是续接位置。中断后重新枚举已归档项目，无需恢复旧数据库。
        items = [{"path": name, "bytes": path.stat().st_size} for name in names
                 if (path := _safe(data, group + "/" + name)).is_file()]
        atomic_json(manifest, {"version": version, "items": items,
                               "fields": {"path": "归档相对路径", "bytes": "文件字节数"}})
    except (OSError, ValueError):
        logger.warning("旧会话归档尚未完成，下次启动续接，当前使用独立新版会话", exc_info=True)


async def retire_archived_roots(data: Path, client, standalone_bindings: Path | None = None) -> None:
    """按旧映射执行冷退役。仅归档，不恢复旧模型运行或投递失败的旧回执。"""
    from ..dsh import BRIDGE_PROTOCOL_VERSION

    try:
        if not _safe(data, _EXCHANGE_GROUP + "/manifest.json").is_file():
            return
        receipts = _safe(data, _EXCHANGE_GROUP + "/retired-roots.json")
        completed = set()
        if receipts.is_file():
            saved = json.loads(receipts.read_text(encoding="utf-8"))
            if (not isinstance(saved, dict) or not isinstance(saved.get("roots"), list)
                    or any(not isinstance(root, str) for root in saved["roots"])):
                raise ValueError("旧根退役回执结构无效")
            completed.update(saved["roots"])
        roots = {}
        # 从旧版直接升级时，两次版本切换的映射都可能存在，同一根选择末次身份。
        mapping_files = [_safe(data, _GROUP + "/" + name) for name in _DIARY_MAPPINGS]
        mapping_files.extend(_safe(data, _EXCHANGE_GROUP + "/" + name) for name in _EXCHANGE_MAPPINGS)
        if standalone_bindings is not None and standalone_bindings.resolve() != data.resolve():
            mapping_files.append(_safe(standalone_bindings, _GROUP + "/session-mappings.json"))
            mapping_files.append(_safe(standalone_bindings, _EXCHANGE_GROUP + "/session-mappings-v2.json"))
        for path in mapping_files:
            if not path.is_file():
                continue
            try:
                value = json.loads(path.read_text(encoding="utf-8"))
                if (not isinstance(value, dict) or value.get("schema_version") != 2
                        or not isinstance(value.get("sessions"), dict)):
                    raise ValueError("旧根映射结构无效")
            except (OSError, ValueError):
                logger.warning("旧根映射读取失败，保留该归档并继续核对其他映射", exc_info=True)
                continue
            for voice_id, row in value["sessions"].items():
                if not isinstance(row, dict) or row.get("voice_session_id") != voice_id:
                    continue
                root_id, epoch = row.get("dsh_session_id"), row.get("epoch")
                if (row.get("backend") != "dsh" or not isinstance(root_id, str)
                        or not re.fullmatch(r"voice-shadow-[0-9a-f-]{36}", root_id, re.I)
                        or not re.fullmatch(r"conversation[-_][A-Za-z0-9-]+", voice_id)
                        or type(epoch) is not int or epoch < 1):
                    continue
                # 同一个根可能经历过多次清除会话，只使用末次绑定身份。
                previous = roots.get(root_id)
                if previous is None or epoch > previous["epoch"]:
                    roots[root_id] = row
        for root_id, row in roots.items():
            if root_id in completed:
                continue
            try:
                voice_id, epoch = row["voice_session_id"], row["epoch"]
                response = await client.call("session.retire", {
                    "protocol_version": BRIDGE_PROTOCOL_VERSION,
                    "request_id": str(uuid5(NAMESPACE_URL, f"root-exchange-v3:{root_id}:{voice_id}:{epoch}")),
                    "voice_session_id": voice_id, "dsh_session_id": root_id, "epoch": epoch,
                    "control_generation": int(row.get("control_generation", 0)) + 1,
                    "archive_only": True,
                })
                if (response.get("result") not in {"accepted", "duplicate"}
                        and not (response.get("result") == "not_found"
                                 and response.get("reason") in {"session_missing", "session_archived"})):
                    raise RuntimeError("旧根退役尚未获得宿主确认")
                completed.add(root_id)
                atomic_json(receipts, {"roots": sorted(completed), "fields": {"roots": "已确认退役的旧根身份"}})
            except Exception:
                logger.warning("旧根退役尚未完成，下次启动续接", exc_info=True)
    except (OSError, ValueError, TypeError, KeyError):
        logger.warning("旧根映射尚未完成归档核对，下次启动续接", exc_info=True)
