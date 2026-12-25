"""DSH profile（网页配置）迁移：保留用户设置和独立的官方会话调度选择。"""
import json
import os
from pathlib import Path
import subprocess

import pytest

from asonai.dsh.profile import (
    BUNDLES, LEGACY_PACKAGES, PLUGIN_PACKAGE, NATIVE_SCHEDULE_BUNDLE, build_profile,
    link_profile_bundles, merge_profile_package, migrate_plugin_patch, migrate_schedule_patch, native_schedule_enabled,
)


def test_single_bundle_migration_removes_all_legacy_entries_and_keeps_user_choices():
    managed = {"dependencies": {PLUGIN_PACKAGE: "0.2.0"},
               "dsh": {"profile": {"bundles": ["base", PLUGIN_PACKAGE], "patchReload": "live"}}}
    existing = {"dependencies": {**dict.fromkeys(LEGACY_PACKAGES, "0.1.1"), "user-plugin": "3.0"},
                "dsh": {"profile": {"bundles": [*LEGACY_PACKAGES, NATIVE_SCHEDULE_BUNDLE, "user-plugin"], "custom": "保留"}},
                "credentials": {"reference": "用户凭据引用"}}
    migrated = merge_profile_package(managed, existing)
    assert migrated["dependencies"] == {PLUGIN_PACKAGE: "0.2.0", "user-plugin": "3.0"}
    assert migrated["dsh"]["profile"]["bundles"] == ["base", PLUGIN_PACKAGE, NATIVE_SCHEDULE_BUNDLE, "user-plugin"]
    assert migrated["dsh"]["profile"]["custom"] == "保留"
    assert migrated["credentials"] == existing["credentials"]
    assert merge_profile_package(managed, migrated) == migrated


def test_plugin_patch_migration_preserves_settings_comments_and_unrelated_rows(tmp_path: Path):
    path = tmp_path / "cordis.patch.yml"
    original = ('- id: asonai-shadow-bridge\n  name: "@asonai/dsh-shadow-bridge" # 用户设置\n'
                '  config:\n    workspaceId: saved-workspace\n    provider: saved-provider\n'
                "- id: asonai-wake-tasks\n  name: '@asonai/dsh-wake-tasks'\n"
                '- id: user-plugin\n  name: custom-plugin\n')
    path.write_text(original, encoding="utf-8")
    migrate_plugin_patch(path)
    expected = original.replace("@asonai/dsh-shadow-bridge", PLUGIN_PACKAGE).replace("@asonai/dsh-wake-tasks", PLUGIN_PACKAGE + "/wake-tasks")
    assert path.read_text(encoding="utf-8") == expected
    migrate_plugin_patch(path)
    assert path.read_text(encoding="utf-8") == expected


def test_plugin_patch_migration_failure_does_not_modify_original(tmp_path: Path, monkeypatch):
    path = tmp_path / "cordis.patch.yml"
    original = b'- id: asonai-shadow-bridge\n  name: "@asonai/dsh-shadow-bridge"\n'
    path.write_bytes(original)
    def fail(source, destination):
        raise OSError("插件迁移提交失败")
    monkeypatch.setattr("asonai.dsh.profile.os.replace", fail)
    with pytest.raises(OSError, match="迁移提交失败"):
        migrate_plugin_patch(path)
    assert path.read_bytes() == original
    assert list(tmp_path.iterdir()) == [path]


def test_schedule_patch_migration_preserves_settings_and_is_idempotent(tmp_path: Path):
    patch = tmp_path / "cordis.patch.yml"
    settings = "- id: asonai-shadow-bridge\n  config:\n    workspaceId: user-workspace\n"
    defaults = "- id: agent-preset-registry\n  config:\n    default: shadow-agent\n"
    patch.write_text(defaults + "\n- id: schedule\n  disabled: true\n\n"
                     + settings + "\n- id: ui-schedule\n  disabled: true\n", encoding="utf-8")
    migrate_schedule_patch(patch)
    migrated = patch.read_bytes()
    text = patch.read_text(encoding="utf-8")
    assert defaults in text and settings in text
    assert "- id: schedule\n" not in text
    assert "- id: ui-schedule\n" not in text
    migrate_schedule_patch(patch)
    assert patch.read_bytes() == migrated


def test_profile_merge_keeps_user_plugins_and_native_selection():
    managed = {"name": "managed", "dependencies": {"voice-plugin": "0.1.1"},
               "dsh": {"profile": {"bundles": ["base", "voice-plugin"], "patchReload": "live"}}}
    existing = {"dependencies": {"voice-plugin": "0.1.0", "user-plugin": "1.2.3"},
                "dsh": {"profile": {"bundles": ["base", "voice-plugin", NATIVE_SCHEDULE_BUNDLE, "user-plugin"]}}}
    result = merge_profile_package(managed, existing)
    assert result["dependencies"] == {"voice-plugin": "0.1.1", "user-plugin": "1.2.3"}
    assert result["dsh"]["profile"]["bundles"] == ["base", "voice-plugin", NATIVE_SCHEDULE_BUNDLE, "user-plugin"]
    assert existing["dependencies"]["voice-plugin"] == "0.1.0"


def test_schedule_migration_preserves_enabled_native_patch(tmp_path: Path):
    patch = tmp_path / "cordis.patch.yml"
    original = b"- id: schedule\n  disabled: true\n- id: ui-schedule\n  disabled: false\n"
    patch.write_bytes(original)
    migrate_schedule_patch(patch, native_enabled=True)
    assert patch.read_bytes() == original


def test_schedule_migration_preserves_custom_configuration(tmp_path: Path):
    patch = tmp_path / "cordis.patch.yml"
    original = b"- id: schedule\n  disabled: false\n  config:\n    retention: 30\n"
    patch.write_bytes(original)
    migrate_schedule_patch(patch)
    assert patch.read_bytes() == original


def test_schedule_migration_commit_failure_keeps_original_settings(tmp_path: Path, monkeypatch):
    patch = tmp_path / "cordis.patch.yml"
    original = b"- id: llm\n  config:\n    model: saved-model\n- id: schedule\n  disabled: true\n"
    patch.write_bytes(original)

    def reject_commit(source, destination):
        raise OSError("模拟配置提交失败")

    monkeypatch.setattr("asonai.dsh.profile.os.replace", reject_commit)
    with pytest.raises(OSError, match="提交失败"):
        migrate_schedule_patch(patch)
    assert patch.read_bytes() == original
    assert list(tmp_path.iterdir()) == [patch]


def test_managed_profile_updates_bundle_versions_and_migrates_only_old_rows(tmp_path: Path):
    program, bundles, destination = tmp_path / "program", tmp_path / "bundles", tmp_path / "profile"
    (program / "config/dsh").mkdir(parents=True)
    (program / "config/dsh/web-profile.patch.yml").write_text(
        "- id: agent-preset-registry\n  config:\n    default: shadow-agent\n", encoding="utf-8")
    destination.mkdir()
    patch = destination / "cordis.patch.yml"
    patch.write_text("- id: llm\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n"
                     "- id: schedule\n  disabled: true\n", encoding="utf-8")
    for name in BUNDLES:
        artifact = bundles / name
        artifact.mkdir(parents=True)
        (artifact / "package.json").write_text(json.dumps({"name": PLUGIN_PACKAGE, "version": "0.1.1"}), encoding="utf-8")
        (artifact / "plugin.js").write_text("export default {}", encoding="utf-8")
    build_profile(program, bundles, destination)
    package = json.loads((destination / "package.json").read_text())
    assert package["dependencies"] == {PLUGIN_PACKAGE: "link:./bundles/asonai"}
    assert (destination / "bundles/asonai/plugin.js").is_file()
    assert not (destination / "node_modules").exists(), "发行模板不携带开发机联接"
    assert not native_schedule_enabled(destination)
    assert "model: deepseek-flash" in patch.read_text()
    assert "- id: schedule\n" not in patch.read_text()


def test_profile_local_bundle_survives_official_plugin_install_and_relocation(tmp_path: Path):
    """复现旧物理包迁移，再经锁定官方 pnpm 入口安装、重装及失败，最后搬迁工作区。"""
    from asonai.dsh.distribution import discover_node, target_spec
    root = Path(__file__).resolve().parents[1]
    runtime = root / ".local/build/dsh/alpha1/host"
    if not (runtime / "dsh-bootstrap.mjs").is_file():
        runtime = root / ".local/runtimes/dsh"
    if not (runtime / "dsh-bootstrap.mjs").is_file():
        pytest.skip("需要已安装的锁定 DSH 宿主")
    spec = target_spec(root)
    assert json.loads((runtime / "node_modules/@deepseek-ai/dsh/package.json").read_text(encoding="utf-8"))["version"] == spec["version"]
    node, _ = discover_node(spec)
    program, bundles = tmp_path / "program", tmp_path / "build"
    (program / "config/dsh").mkdir(parents=True)
    (program / "config/dsh/web-profile.patch.yml").write_text("[]\n", encoding="utf-8")
    artifact = bundles / "asonai"
    artifact.mkdir(parents=True)
    (artifact / "package.json").write_text(json.dumps({
        "name": PLUGIN_PACKAGE, "version": "0.2.4", "private": True,
        "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
    }), encoding="utf-8")
    (artifact / "cordis.patch.yml").write_text("[]\n", encoding="utf-8")
    home = tmp_path / "home"
    profile = home / "profiles/web"
    old = profile / "node_modules" / PLUGIN_PACKAGE
    old.mkdir(parents=True)
    (old / "old.js").write_text("legacy managed copy", encoding="utf-8")
    (profile / "package.json").write_text(json.dumps({
        "dependencies": {PLUGIN_PACKAGE: "0.2.3"},
        "dsh": {"profile": {"bundles": [PLUGIN_PACKAGE], "custom": "保留"}},
    }), encoding="utf-8")
    user = tmp_path / "user-plugin"
    user.mkdir()
    (user / "package.json").write_text(json.dumps({
        "name": "voice-install-probe", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
    }), encoding="utf-8")
    (user / "cordis.patch.yml").write_text("[]\n", encoding="utf-8")
    build_profile(program, bundles, profile)
    link_profile_bundles(profile)
    env = {**os.environ, "DSH_HOME": str(home), "DSH_TELEMETRY_DISABLED": "1"}

    # 用户添加本地插件后首次安装应生成新锁，随后的冻结重装单独验证。
    env.pop("CI", None)

    def plugin(*args, succeeds=True):
        result = subprocess.run([str(node), str(runtime / "dsh-bootstrap.mjs"), "plugin", "--profile", "web", *args,
                                 f"--store-dir={root / '.local/cache/pnpm'}"],
                                cwd=tmp_path, env=env, capture_output=True, text=True, encoding="utf-8", timeout=45,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        assert (result.returncode == 0) == succeeds, result.stdout + result.stderr
        assert "registry.npm" not in result.stdout + result.stderr
        assert (profile / "node_modules" / PLUGIN_PACKAGE / "package.json").read_bytes() == (artifact / "package.json").read_bytes()

    plugin("add", str(user), "--offline")
    # 首次手工接入的 link 尚未登记到 pnpm 锁；正常 install 接管后再验证冻结重装。
    plugin("install", "--offline")
    plugin("install", "--offline", "--frozen-lockfile")
    # pnpm 的快速重装会复用依赖状态；明确要求重建时也须能从本地来源恢复丢失的链接。
    from asonai.local_files import remove_tree
    remove_tree(profile / "node_modules" / PLUGIN_PACKAGE, profile)
    plugin("install", "--offline", "--frozen-lockfile", "--force")
    plugin("add", str(tmp_path / "missing.tgz"), "--offline", succeeds=False)
    manifest = json.loads((profile / "package.json").read_text(encoding="utf-8"))
    assert manifest["dependencies"][PLUGIN_PACKAGE] == "link:./bundles/asonai"
    assert manifest["dsh"]["profile"]["custom"] == "保留"
    assert "voice-install-probe" in manifest["dsh"]["profile"]["bundles"]
    build_profile(program, bundles, profile)
    link_profile_bundles(profile)
    assert json.loads((profile / "package.json").read_text())["dependencies"]["voice-install-probe"]
    moved = tmp_path / "moved-home"
    home.rename(moved)
    home, profile = moved, moved / "profiles/web"
    env["DSH_HOME"] = str(home)
    link_profile_bundles(profile)
    # 迁移后无需重装，直接交给正式包管理入口卸载隔离的测试插件。
    plugin("remove", "voice-install-probe", "--config.offline=true")
    assert "voice-install-probe" not in json.loads((profile / "package.json").read_text())["dependencies"]
    plugin("install", "--offline", "--frozen-lockfile")


def test_former_profile_keeps_current_settings_and_unrelated_plugins(tmp_path):
    profile = tmp_path / "profiles/web"
    patch = profile / "cordis.patch.yml"
    for name, package in (("bundles/asonai", PLUGIN_PACKAGE), ("bundles/voice-terminal", "@voice-terminal/dsh-plugin"),
                          ("node_modules/.ignored/@voice-terminal/dsh-plugin", "@voice-terminal/dsh-plugin"),
                          ("node_modules/@third/plugin", "@third/plugin")):
        target = profile / name
        target.mkdir(parents=True)
        (target / "package.json").write_text(json.dumps({"name": package}))
    patch.write_text("- id: voice-terminal-shadow-bridge\n  name: '@voice-terminal/dsh-plugin'\n  config:\n    workspaceId: retired\n"
                     "- id: asonai-shadow-bridge\n  name: '@asonai/dsh-plugin'\n  config:\n    workspaceId: current\n"
                     "- id: voice-terminal-presearch\n  name: '@voice-terminal/dsh-plugin/presearch'\n  config:\n    enabled: true\n"
                     "- id: keep\n  name: '@third/plugin'\n  disabled: true\n")
    for _ in range(2):
        migrate_plugin_patch(patch)
        link_profile_bundles(profile)
    assert not (profile / "bundles/voice-terminal").exists()
    assert not (profile / "node_modules/.ignored/@voice-terminal/dsh-plugin").exists()
    assert (profile / "node_modules/@third/plugin/package.json").exists()
    text = patch.read_text()
    assert "voice-terminal" not in text and "workspaceId: current" in text
    assert "asonai-presearch" in text and "enabled: true" in text and "disabled: true" in text


def test_relocate_profile_relinks_only_dependencies_from_local_virtual_store(tmp_path):
    from asonai.dsh.profile import _relocate_dependencies
    home = tmp_path / "old"
    profile = home / "profiles/web"
    modules = profile / "node_modules"
    store = home / "pnpm/bin/store/v11"
    target = modules / ".pnpm/package/node_modules/example"
    target.mkdir(parents=True)
    store.mkdir(parents=True)
    (target / "probe").write_text("local")
    external = tmp_path / "external"
    external.mkdir()
    for name, dest in (("example", target), ("external", external)):
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(dest), str(modules / name))
        else:
            (modules / name).symlink_to(dest, target_is_directory=True)
    (modules / ".modules.yaml").write_text(json.dumps({"virtualStoreDir": str(modules / ".pnpm"),
        "storeDir": str(store), "packageManager": "pnpm@11.28.5"}))
    (modules / ".pnpm-workspace-state-v1.json").write_text(json.dumps({"projects": {str(profile): {"name": "voice-terminal-managed-profile"}}}))
    moved = home.rename(tmp_path / "new")
    profile = moved / "profiles/web"
    modules = profile / "node_modules"
    for _ in range(2):
        _relocate_dependencies(profile)
    assert (modules / "example/probe").read_text() == "local"
    assert (modules / "external").resolve() == external.resolve()
    assert json.loads((modules / ".modules.yaml").read_text())["storeDir"] == str(moved / "pnpm/bin/store/v11")
    assert str(profile) in json.loads((modules / ".pnpm-workspace-state-v1.json").read_text())["projects"]


def test_upgrade_archives_old_workspace_and_never_replays_tasks(tmp_path):
    import sqlite3
    import zipfile
    from asonai.dsh.takeover import migrate_home
    data = tmp_path / "Asonai/.local/data"
    home = data / "dsh"
    db = home / "storages"
    db.mkdir(parents=True)
    old = tmp_path / "语音前端/.local/data/workspace"
    registry = db / "workspace.json"
    registry.write_text(json.dumps({"global":{"workspaceIds":["prior","active","other"],"archivedSessionIds":["abc","now"],"pinnedSessionIds":["abc"]},"tables":{"workspaces":{
        "prior":{"path":str(old),"sessionIds":["abc"]},
        "active":{"path":str(data/"workspace"),"sessionIds":["now"],"title":"Voice Terminal"},
        "other":{"path":str(tmp_path/"another/.local/data/workspace"),"sessionIds":[]}}}}))
    sessions = home/"sessions/old/abc"
    sessions.mkdir(parents=True)
    (sessions/"raw").write_bytes(b"old")
    old_db = db / "voice-terminal-presearch.sqlite"
    with sqlite3.connect(old_db) as conn:
        conn.executescript("create table cards(id,workspace,data);create table jobs(id,workspace,data);")
        conn.execute("insert into cards values('c','prior',?)",(json.dumps({"workspace":"prior","archived":True}),))
        conn.execute("insert into jobs values('j','prior',?)",(json.dumps({"workspace":"prior","root":"r","status":"running"}),))
    conn.close()
    (db/"voice-terminal-wake-tasks.json").write_text(json.dumps({"schema_version":1,"tasks":[
        {"task_id":"one","status":"pending"},{"task_id":"two","status":"archived"}]}))
    usage = home/"token-usage/sessions.json"
    usage.parent.mkdir()
    usage.write_text(json.dumps({"first":{"cwd":str(old)}}))
    migrate_home(home)
    migrate_home(home)
    assert not sessions.exists() and not old_db.exists()
    assert json.loads(registry.read_text())["global"] == {
        "workspaceIds":["active","other"], "archivedSessionIds":["now"], "pinnedSessionIds":[]}
    assert set(json.loads(registry.read_text())["tables"]["workspaces"]) == {"active","other"}
    assert json.loads(usage.read_text())["first"]["cwd"] == str(data/"workspace")
    assert [x["task_id"] for x in json.loads((db/"asonai-wake-tasks.json").read_text())["tasks"]] == ["two"]
    with sqlite3.connect(db/"asonai-presearch.sqlite") as conn:
        assert conn.execute("select workspace from cards").fetchall()==[("active",)]
        assert json.loads(conn.execute("select data from jobs").fetchone()[0])["status"]=="interrupted"
    conn.close()
    archives = list(data.glob("asonai-dsh-*.zip"))
    assert len(archives)==1
    with zipfile.ZipFile(archives[0]) as archive:
        assert archive.read("sessions/old/abc/raw")==b"old"
