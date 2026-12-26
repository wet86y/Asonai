"""轻客户端覆盖带后端的旧工作区时，安装器仍需执行设置兼容维护。"""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[1]


def test_validation_installer_has_separate_outputs_and_state(tmp_path):
    state = runpy.run_path(str(ROOT / "scripts/desktop-build-state.py"))
    variants = [("installer", False), ("installer", True), ("client-validation", False)]
    outputs = [state["paths_for"]("installer", "release", *args)[1] for args in variants]
    assert outputs == [
        [".local/build/desktop/installer/release/AsonaiSetup.exe"],
        [".local/build/desktop/installer-qualification/release/AsonaiSetup.exe"],
        [".local/build/desktop/client-validation/release/AsonaiClientValidationSetup.exe"],
    ]
    assert len({state["state_path"](tmp_path, "installer", "release", *args) for args in variants}) == 3


@pytest.fixture
def package(monkeypatch):
    # 打包脚本为命令行入口调整模块路径，恢复后不影响同进程的其他用例。
    monkeypatch.setattr(sys, "path", sys.path.copy())
    return runpy.run_path(str(ROOT / "scripts/assemble-device-client-package.py"))


def test_client_keeps_only_required_dsh_metadata_and_helper(package):
    keep = package["keep_member"]
    assert keep("app/config/dsh/runtime.lock.json")
    for component in ("dsh-cua/win-x64/dsh-cua-windows.exe", "dsh-app-cast/win-x64/dsh-app-cast-helper.exe",
                      "dsh-cua/win-x64/cua-helper.json", "dsh-app-cast/win-x64/app-cast-helper.json"):
        assert keep("app/tools/" + component)
    assert keep("app/config/dsh/licenses/MIT.txt")
    assert not keep("app/config/dsh/node.lock.json")
    assert not keep("app/config/dsh/runtime.lock.json.bak")
    assert not keep("app/config/dsh/profile/bundles/asonai/lib/plugin.js")
    assert not keep("app/tools/wheels/package.whl")


def test_client_compatibility_worker_reads_packaged_lock_after_update(tmp_path, package):
    # 从临时安装目录导入后端，避免仓库中的完整版本锁掩盖轻客户端裁剪缺件。
    root = tmp_path / "呼应"
    app, data = root / "app", root / "data"
    config = data / "config"
    config.mkdir(parents=True)
    device = config / "device-runtime.json"
    marker = b'{"schema_version":4,"device_id":"fixture","mode":"remote"}'
    device.write_bytes(marker)
    identity = data / "history/active-voice-session-v3.json"
    identity.parent.mkdir()
    identity.write_text('{"voice_session_id":"conversation-retired"}', encoding="utf-8")
    for name in ("pyproject.toml", "config/default.yaml", "config/runtime-resources.json",
                 "config/dsh/runtime.lock.json", "scripts/voice-environment-worker.py"):
        if package["keep_member"]("app/" + name):
            (app / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, app / name)
    shutil.copytree(ROOT / "asonai", app / "asonai", ignore=shutil.ignore_patterns("__pycache__"))
    env = {key: value for key, value in os.environ.items() if not key.startswith("ASONAI_")}
    env.update(ASONAI_LAUNCH_CHANNEL="product", ASONAI_INSTALL_ROOT=str(root),
               ASONAI_PROGRAM_ROOT=str(app), ASONAI_DATA_DIR=str(data))
    cmd = [sys.executable, "-I", "-B", "-X", "utf8", str(app / "scripts/voice-environment-worker.py"),
           "compatibility-repair", "--program", str(app), "--data", str(data)]
    result = subprocess.run(cmd, cwd=app, env=env, capture_output=True, timeout=60)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert json.loads(result.stdout)["result"]["ready"] is True
    cutover = json.loads((data / "state/dsh-04-cutover.json").read_text(encoding="utf-8"))
    assert cutover["retired_transcripts"] == ["conversation-retired"]
    assert device.read_bytes() == marker
    assert not (root / "runtimes/dsh").exists()
    assert not (app / "config/dsh/profile").exists()
