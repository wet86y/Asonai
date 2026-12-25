"""Managed profile（受管配置档）：从自研产物生成默认模板，不读取个人宿主设置。"""
from __future__ import annotations

import json
import hashlib
import logging
from copy import deepcopy
import os
from pathlib import Path
import re
import shutil
import tempfile

from ..distribution import files
from ..paths import atomic_json
from ..local_files import remove_tree, reparse

BUNDLES = ("asonai",)
PLUGIN_PACKAGE = "@asonai/dsh-plugin"
FORMER_PLUGIN = "@voice-terminal/dsh-plugin"  # 改名前的受管包，不包含用户安装的插件。
LEGACY_PACKAGES = frozenset((FORMER_PLUGIN, "@asonai/dsh-shadow-bridge", "@asonai/dsh-shadow-agent-preset", "@asonai/dsh-wake-tasks"))
NATIVE_SCHEDULE_BUNDLE = "@deepseek-ai/dsh-experimental-schedule-bundle"


def retire_desktop_script(profile: Path, lock_file: Path) -> None:
    """定点移除已知旧桌面脚本；自定义内容保留为不再执行的归档。"""
    relative = Path("bundles/asonai/native/win32/device-helper.ps1")
    target = Path(os.path.abspath(profile / relative))
    for path in (target, *target.parents):
        if path.is_symlink() or path.is_junction():
            raise RuntimeError("旧桌面脚本迁移路径经过目录联接，未操作。")
    if not target.exists():
        return
    if not target.is_file():
        raise RuntimeError("旧桌面脚本路径包含未知内容，已保留。")
    lock = json.loads(lock_file.read_text(encoding="utf-8"))
    if lock["path"] != relative.as_posix():
        raise RuntimeError("旧桌面脚本迁移清单不匹配。")
    actual = hashlib.sha256(target.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    if actual == lock["sha256"]:
        target.unlink()
    else:
        archive = target.with_suffix(".ps1.retired")
        if archive.exists() or archive.is_symlink() or archive.is_junction():
            from uuid import uuid4
            archive = target.with_name(target.name+"."+uuid4().hex+".retired")
        if not archive.is_relative_to(Path(os.path.abspath(profile))):
            raise RuntimeError("旧桌面脚本归档目标越界。")
        target.rename(archive)


def migrate_plugin_patch(path: Path) -> None:
    """仅迁移旧插件名称；稳定行标识与保存的工作区、模型等配置原样保留。"""
    if not path.is_file():
        return
    original = path.read_text(encoding="utf-8-sig")
    text = original
    # 同名新旧设置并存时，以新行作为用户当前选择。仅迁移属于原内置包的顶层行。
    for suffix, entry in (("shadow-bridge", ""), ("presearch", "/presearch"), ("wake-tasks", "/wake-tasks")):
        old_id, new_id = "voice-terminal-" + suffix, "asonai-" + suffix
        if old_id not in text:
            continue
        pattern = rf"(?m)^- id: {old_id}[ \t]*\n(?:[ \t]+[^\n]*\n?)*"
        def migrate_row(match: re.Match) -> str:
            block = match.group()
            if not re.search(rf"""(?m)^  name:\s*(['"]?){re.escape(FORMER_PLUGIN + entry)}\1\s*$""", block):
                return block
            if re.search(rf"(?m)^- id: {new_id}[ \t]*$", text):
                return ""
            return (block.replace(old_id, new_id, 1).replace(FORMER_PLUGIN, PLUGIN_PACKAGE, 1)
                    .replace("routePrefix: /api/voice-terminal-shadow/v1", "routePrefix: /api/asonai-shadow/v1"))
        text = re.sub(pattern, migrate_row, text)
    for previous, current in (("@asonai/dsh-shadow-bridge", PLUGIN_PACKAGE),
                              ("@asonai/dsh-wake-tasks", PLUGIN_PACKAGE + "/wake-tasks")):
        pattern = rf"(?m)^([ \t]+name:[ \t]+)(['\"]?){re.escape(previous)}\2([ \t]*(?:#.*)?)$"
        text = re.sub(pattern, lambda match: f"{match[1]}{match[2]}{current}{match[2]}{match[3]}", text)
    if text == original:
        return
    descriptor, temporary = tempfile.mkstemp(prefix=".plugin-migration-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def native_schedule_enabled(profile: Path) -> bool:
    """读取官方会话任务 Bundle（功能包）选择，与项目语音链路任务独立。"""
    path = profile / "package.json"
    if path.is_file():
        package = json.loads(path.read_text(encoding="utf-8-sig"))
        bundles = package.get("dsh", {}).get("profile", {}).get("bundles", [])
        return NATIVE_SCHEDULE_BUNDLE in bundles
    return False


def merge_profile_package(managed: dict, existing: dict) -> dict:
    """更新受管包版本，同时保留用户选择的可选 Bundle（功能包）和其他清单设置。"""
    result = deepcopy(existing)
    result.update({key: value for key, value in managed.items() if key not in ("dependencies", "dsh")})
    previous_dependencies = {key: value for key, value in existing.get("dependencies", {}).items() if key not in LEGACY_PACKAGES}
    result["dependencies"] = {**previous_dependencies, **managed.get("dependencies", {})}
    current_dsh, managed_dsh = existing.get("dsh", {}), managed.get("dsh", {})
    current_profile, managed_profile = current_dsh.get("profile", {}), managed_dsh.get("profile", {})
    selected = [name for name in [*managed_profile.get("bundles", []), *current_profile.get("bundles", [])] if name not in LEGACY_PACKAGES]
    profile = {**current_profile, **managed_profile, "bundles": list(dict.fromkeys(selected))}
    result["dsh"] = {**current_dsh, **managed_dsh, "profile": profile}
    return result


def migrate_schedule_patch(path: Path, *, native_enabled: bool = False) -> None:
    """原生功能包关闭时仅清理旧禁用行；原生功能包启用时保留它的用户补丁。"""
    if native_enabled or not path.is_file():
        return
    original = path.read_text(encoding="utf-8-sig")
    text = original
    for name in ("schedule", "ui-schedule"):
        def remove_legacy(match: re.Match) -> str:
            block = match.group()
            lines = [line.split("#", 1)[0].rstrip() for line in block.splitlines() if line.strip() and not line.lstrip().startswith("#")]
            return "" if len(lines) == 2 and re.fullmatch(r"[ \t]+disabled:[ \t]+true", lines[1]) else block
        text = re.sub(rf"(?ms)^- id: {re.escape(name)}[ \t]*\r?\n.*?(?=^- id:|\Z)", remove_legacy, text)
    if text != original:
        descriptor, temporary = tempfile.mkstemp(prefix=".schedule-migration-", dir=path.parent)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
                stream.write(text.rstrip() + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)


def build_profile(program: Path, bundles: Path, destination: Path) -> None:
    """构建仅含默认补丁及已编译插件的配置档；不复制旧依赖和用户凭据。"""
    manifest_path = destination / "package.json"
    existing = json.loads(manifest_path.read_text(encoding="utf-8-sig")) if manifest_path.is_file() else {}
    dependencies = {}
    for name in BUNDLES:
        source = bundles / name
        package = json.loads((source / "package.json").read_text(encoding="utf-8-sig"))
        package_name = package["name"]
        target = destination / "bundles" / name
        for path in files(source):
            relative = path.relative_to(source)
            if relative == Path("native/win32/device-helper.ps1"):
                continue
            if "node_modules" in relative.parts or relative.suffix == ".map":
                continue
            copy = target / relative
            copy.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, copy)
        dependencies[package_name] = f"link:./bundles/{name}"
    managed = {
        "name": "asonai-managed-profile", "private": True,
        "dependencies": dependencies,
        "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", *dependencies], "patchReload": "live"}},
    }
    atomic_json(manifest_path, merge_profile_package(managed, existing))
    text = (program / "config/dsh/web-profile.patch.yml").read_text(encoding="utf-8-sig")
    patch = destination / "cordis.patch.yml"
    if not patch.exists():
        patch.write_text(text, encoding="utf-8")
    retire_desktop_script(destination, program / "config/dsh/desktop-retirement.json")
    migrate_plugin_patch(patch)
    migrate_schedule_patch(patch, native_enabled=native_schedule_enabled(destination))


def _relocate_dependencies(profile: Path) -> None:
    """仅工作区搬迁时修复包管理器自身保存的绝对路径，不重装或改变第三方版本。"""
    modules = profile / "node_modules"
    layout = modules / ".modules.yaml"
    if not modules.is_dir() or reparse(modules) or not layout.is_file() or reparse(layout):
        return
    # 锁定的 pnpm 11（包管理器）使用 JSON 格式记录布局。其他布局留给原包管理器。
    text = layout.read_text(encoding="utf-8-sig")
    if not text.lstrip().startswith("{"):
        return
    state = json.loads(text)
    virtual = Path(state.get("virtualStoreDir") or "")
    if (not virtual.is_absolute() or virtual == modules / ".pnpm"
            or virtual.parts[-4:] != ("profiles", "web", "node_modules", ".pnpm")
            or ".." in virtual.parts or not (modules / ".pnpm").is_dir() or reparse(modules / ".pnpm")):
        return
    old_profile = virtual.parent.parent
    home, old_home = profile.parents[1], old_profile.parents[1]
    store = Path(state.get("storeDir") or "")
    if store.is_relative_to(old_home / "pnpm") and ".." not in store.parts:
        replacement = home / store.relative_to(old_home)
        if not replacement.is_dir():
            return
        state["storeDir"] = str(replacement)
    # 只处理原依赖树内的绝对联接。不遍历联接，不改外部开发包和相对符号链接。
    pending = [modules]
    while pending:
        for item in pending.pop().iterdir():
            if not reparse(item):
                if item.is_dir():
                    pending.append(item)
                continue
            if not (item.is_junction() or item.is_symlink()):
                continue
            target = Path(os.readlink(item).removeprefix("\\\\?\\"))
            if not target.is_relative_to(virtual.parent) or ".." in target.parts:
                continue
            local = modules / target.relative_to(virtual.parent)
            if not local.is_dir() or not local.resolve().is_relative_to(modules):
                continue
            if item.is_junction():
                import _winapi
                item.rmdir()
                try:
                    _winapi.CreateJunction(str(local), str(item))
                except OSError:
                    _winapi.CreateJunction(str(target), str(item))
                    raise
            else:
                item.unlink()
                try:
                    item.symlink_to(local, target_is_directory=True)
                except OSError:
                    item.symlink_to(target, target_is_directory=True)
                    raise
    workspace = modules / ".pnpm-workspace-state-v1.json"
    if workspace.is_file() and not reparse(workspace):
        info = json.loads(workspace.read_text(encoding="utf-8-sig"))
        projects = info.get("projects", {})
        if str(old_profile) in projects:
            project = projects.pop(str(old_profile))
            if project.get("name") == "voice-terminal-managed-profile":
                project["name"] = "asonai-managed-profile"
            projects.setdefault(str(profile), project)
            atomic_json(workspace, info)
    # 最后提交布局。若被中断，已修复的联接会在下次搬迁检查时被跳过。
    state["virtualStoreDir"] = str(modules / ".pnpm")
    atomic_json(layout, state)


def _retire_former_plugin(profile: Path) -> None:
    """只回收已接管的原内置包和包管理器保存的同名副本。"""
    modules = profile / "node_modules"
    for path in (modules / FORMER_PLUGIN, modules / ".ignored" / FORMER_PLUGIN, profile / "bundles/voice-terminal"):
        if any(reparse(p) for p in path.parents if p != profile and p.is_relative_to(profile) and p.exists()):
            continue
        if path.is_junction() or path.is_symlink():
            if path == modules / FORMER_PLUGIN:
                remove_tree(path, profile)
            continue
        manifest = path / "package.json"
        if manifest.is_file() and not reparse(manifest) and json.loads(manifest.read_text(encoding="utf-8-sig")).get("name") == FORMER_PLUGIN:
            remove_tree(path, profile)


def link_profile_bundles(profile: Path) -> None:
    """在运行配置档接入本地功能包；发行模板保持普通文件，不携带机器绝对联接。"""
    profile = profile.resolve()
    if (profile / "bundles/asonai/package.json").is_file():
        for migrate in (_relocate_dependencies, _retire_former_plugin):
            try:
                migrate(profile)
            except (OSError, ValueError, TypeError, AttributeError) as exc:
                logging.getLogger(__name__).warning("代理配置档迁移未完成，保留重试：%s，%s", migrate.__name__, type(exc).__name__)
    for name in BUNDLES:
        target = profile / "bundles" / name
        if not (target / "package.json").is_file():
            continue
        link = profile / "node_modules" / PLUGIN_PACKAGE
        if (link.is_symlink() or link.is_junction()) and link.resolve() == target.resolve():
            continue
        # 只替换本项目受管包的旧副本或联接；不穿透联接，不清理用户插件。
        remove_tree(link, profile)
        link.parent.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(target.absolute()), str(link.absolute()))
        else:
            link.symlink_to(Path(os.path.relpath(target, link.parent)), target_is_directory=True)
