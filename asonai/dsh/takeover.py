"""离线接管旧受管配置档。只在宿主启动前处理旧数据，不恢复运行队列。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import uuid
import zipfile

from ..local_files import remove_tree, reparse
from ..paths import atomic_json


def _read(path: Path, default=None):
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.is_file() else default


def _files(path: Path):
    if reparse(path):
        raise ValueError("归档范围包含外部联接")
    if path.is_file():
        yield path
    elif path.is_dir():
        for child in path.iterdir():
            yield from _files(child)


def _backup(home: Path, paths: list[Path]) -> None:
    archive = home.parent / "archives"
    if not archive.is_dir() or reparse(archive):
        archive = home.parent
    target = archive / f"asonai-dsh-{uuid.uuid4().hex}.zip"
    with zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED) as out:
        for path in paths:
            if not path.exists():
                continue
            if path.resolve() != path or not path.is_relative_to(home):
                raise ValueError("归档路径越界")
            for file in _files(path):
                out.write(file, file.relative_to(home).as_posix())
    with zipfile.ZipFile(target) as saved:
        if saved.testzip() is not None:
            raise OSError("旧配置档归档校验失败")


def _import_research(source: Path, target: Path, redirects: dict[str, str]) -> None:
    # 旧的通知、缓存、请求幂等记录与运行边界只保存在归档中。
    with sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=0) as old:
        if old.execute("pragma user_version").fetchone()[0] > 1:
            raise ValueError("未知调研库版本")
        with sqlite3.connect(target, timeout=0) as current:
            if current.execute("pragma user_version").fetchone()[0] > 1:
                raise ValueError("目标调研库版本过新")
            current.execute("BEGIN")
            current.execute("CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY,workspace TEXT NOT NULL,data TEXT NOT NULL)")
            current.execute("CREATE TABLE IF NOT EXISTS jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,workspace TEXT NOT NULL,root TEXT NOT NULL,data TEXT NOT NULL)")
            for table in ("cards", "jobs"):
                for key, workspace, raw in old.execute(f"SELECT id,workspace,data FROM {table} ORDER BY rowid"):
                    row = json.loads(raw)
                    row["workspace"] = redirects.get(workspace, workspace)
                    if table == "jobs" and row.get("status") not in ("completed", "failed", "interrupted", "cancelled"):
                        row["status"] = "interrupted"
                    values = (key, row["workspace"], json.dumps(row, ensure_ascii=False))
                    if table == "cards":
                        current.execute("INSERT INTO cards VALUES(?,?,?) ON CONFLICT(id) DO NOTHING", values)
                    else:
                        current.execute("INSERT INTO jobs(id,workspace,data,root) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
                                        (*values, row["root"]))
            if current.execute("pragma quick_check").fetchone()[0] != "ok":
                raise ValueError("调研库校验失败")
        current.close()
    old.close()


def _import_wake(old: Path, new: Path) -> None:
    source = _read(old)
    result = _read(new, {"schema_version": 1, "tasks": [], "deleted_task_ids": []})
    if source.get("schema_version") != 1 or result.get("schema_version") != 1:
        raise ValueError("未知任务格式")
    known = {row["task_id"] for row in result["tasks"]} | set(result.get("deleted_task_ids", []))
    known.update(source.get("deleted_task_ids", []))
    for row in source["tasks"]:
        if row["task_id"] in known or row["status"] not in ("cancelled", "archived"):
            continue
        result["tasks"].append(row)
        known.add(row["task_id"])
    atomic_json(new, result)


def _retire_indexes(state: dict, redirects: dict, archived: set[str]) -> None:
    """工作区实体、显示顺序和会话索引必须在同一份登记中提交。"""
    indexes = state.get("global", {})
    for name, removed in (("workspaceIds", redirects), ("archivedSessionIds", archived), ("pinnedSessionIds", archived)):
        if name in indexes:
            indexes[name] = [value for value in indexes[name] if value not in removed]


def migrate_home(directory: Path) -> None:
    """迁移本机旧数据。新工作区只检查旧文件是否仍在。"""
    home = directory.absolute()
    db = home / "storages"
    old_db, old_tasks = db / "voice-terminal-presearch.sqlite", db / "voice-terminal-wake-tasks.json"
    preset = home / ".agent-presets/shadow-agent"
    settings = [home / "settings.yaml.imported", home / "settings.yaml.pre-reimport"]
    registry = db / "workspace.json"
    if not (old_db.is_file() or old_tasks.is_file() or (preset / "preset.yml").is_file()
            or any(path.is_file() for path in settings)
            or (registry.is_file() and "Voice Terminal" in registry.read_text(encoding="utf-8-sig"))):
        return
    if home.resolve() != home or db.resolve() != db:
        raise ValueError("配置档根目录不是本机实体目录")
    usage = home / "token-usage/sessions.json"
    state = _read(registry, {})
    rows = state.get("tables", {}).get("workspaces", {})
    workspace = home.parent / "workspace"
    selected = next((k for k, v in rows.items() if Path(v["path"]) == workspace), None)
    rename_title = selected is not None and rows[selected].get("title") == "Voice Terminal"
    redirects, roots = {}, {}
    retired = []
    archived = set()
    old_roots = set()
    projects = home / "pnpm/bin/store/v11/projects"
    obsolete_links = {}
    if projects.is_dir() and projects.resolve() == projects:
        for link in projects.iterdir():
            if (link.is_junction() or link.is_symlink()) and not link.exists():
                target = Path(os.readlink(link).removeprefix("\\\\?\\"))
                if target.parts[-4:] == ("data", "dsh", "profiles", "web") and len(target.parents) >= 4:
                    old_roots.add(target.parents[3])
                    obsolete_links[link] = target.parents[3]
    for key, row in list(rows.items()):
        path = Path(row["path"])
        if path == workspace:
            if row.get("title") == "Voice Terminal":
                row["title"] = "Asonai"
            continue
        if (not path.is_absolute() or path.parts[-2:] != ("data", "workspace") or ".." in path.parts
                or path.exists() or len(path.parents) < 3 or path.parent.parent.name != home.parent.parent.name
                or (path.parents[1] not in old_roots and path.parents[2].name not in ("语音前端", "VoxLock")
                    and row.get("title") != "Voice Terminal")):
            continue
        roots[path.parent.parent] = home.parent.parent
        if path.parent.parent.name == ".local":
            roots[path.parents[2]] = home.parents[2]
        ids = set(row.get("sessionIds", []))
        archived.update(ids)
        if selected is None:
            selected = key
            row.update(path=str(workspace), title="Asonai", sessionIds=[])
        else:
            redirects[key] = selected
            del rows[key]
        sessions = home / "sessions"
        if sessions.is_dir() and not reparse(sessions):
            for folder in sessions.iterdir():
                if folder.is_dir() and not reparse(folder) and any(item.name in ids for item in folder.iterdir()):
                    retired.append(folder)
                    for item in folder.iterdir():
                        archived.add(item.name)
                        cache = db / "session_projcache/sessions" / (item.name + ".json")
                        if cache.is_file():
                            retired.append(cache)
    if (preset / "preset.yml").is_file() and "Voice Terminal" in (preset / "preset.yml").read_text(encoding="utf-8-sig"):
        retired.append(preset)
    retired.extend(x for x in settings
                   if x.is_file() and "voice-terminal" in x.read_text(encoding="utf-8-sig").lower())
    new_db, new_tasks = db / "asonai-presearch.sqlite", db / "asonai-wake-tasks.json"
    sources = [x for x in (old_db, Path(str(old_db)+"-wal"), Path(str(old_db)+"-shm"), old_tasks) if x.is_file()]
    if not sources and not retired and not roots and not rename_title:
        return
    patch = home / "profiles/web/cordis.patch.yml"
    _backup(home, [*retired, *sources, registry, usage, new_db, Path(str(new_db)+"-wal"), new_tasks, patch])
    if old_db.is_file():
        _import_research(old_db, new_db, redirects)
    if old_tasks.is_file():
        _import_wake(old_tasks, new_tasks)
    if roots and usage.exists():
        index = _read(usage)
        for row in index.values():
            cwd = Path(row.get("cwd") or "")
            for previous, current in roots.items():
                if cwd.is_relative_to(previous) and ".." not in cwd.parts:
                    row["cwd"] = str(current / cwd.relative_to(previous))
                    break
        atomic_json(usage, index)
    if redirects and patch.is_file():
        import re
        text = patch.read_text(encoding="utf-8-sig")
        for previous, current in redirects.items():
            text = re.sub(r"(?m)^([ \t]+(?:workspaceId|defaultWorkspaceId):[ \t]*['\"]?)" + re.escape(previous)
                          + r"(?=['\"]?[ \t]*$)", lambda match: match[1] + current, text)
        if text != patch.read_text(encoding="utf-8-sig"):
            temporary = patch.with_name(".workspace-" + uuid.uuid4().hex)
            temporary.write_text(text, encoding="utf-8")
            os.replace(temporary, patch)
    for link, previous in obsolete_links.items():
        if previous in roots and (link.is_junction() or link.is_symlink()) and not link.exists():
            remove_tree(link, home)
    for path in retired:
        remove_tree(path, home)
    if rows:
        _retire_indexes(state, redirects, archived)
        atomic_json(registry, state)
    for path in sources:
        remove_tree(path, home)
