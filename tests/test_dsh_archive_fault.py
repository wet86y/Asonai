"""仅编译隔离测试夹具，执行原生注销及派发源码，不生成安装产物。"""
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.name != "nt" or not shutil.which("dotnet"), reason="需要本机微软开发工具")
def test_archive_read_failure_and_release_retry(tmp_path):
    sdk = json.loads((ROOT / "config/dsh/cua-windows.lock.json").read_text(encoding="utf8"))["sdk"]
    base = Path(shutil.which("dotnet")).resolve().parent
    compiler = base / "sdk" / sdk / "Roslyn/bincore/csc.dll"
    major = sdk.split(".")[0]
    framework = f"net{major}.0"
    refs = list((base / "packs/Microsoft.NETCore.App.Ref").glob(f"{major}.0.*/ref/{framework}"))
    if not compiler.is_file() or not refs:
        pytest.skip("未安装锁定的编译器或测试引用程序集")
    reference = max(refs, key=lambda p: int(p.parents[1].name.split(".")[-1]))
    source = ROOT / "integrations/dsh/cua-windows"
    code = (source / "DeviceProgram.cs").read_text(encoding="utf8")
    folder = tmp_path / "app/tools/dsh-cua/win-x64"
    folder.mkdir(parents=True)
    # 保留真实的注销表、归档读写和派发流程，只替换系统输入等无关依赖。
    members = code[code.index("    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, (DeviceBridge"):code.index("    // 字符消息")]
    dispatch = code[code.index("    private async Task<object> ProgramDispatch"):code.index("    internal async Task ClosePrograms")]
    template = Path(__file__).with_suffix(".cs").read_text(encoding="utf8")
    (folder / "check.cs").write_text(
        template + "\ninternal sealed partial class DeviceBridge {\n" + members + dispatch + "}\n", encoding="utf8")
    (folder / "check.runtimeconfig.json").write_text(json.dumps({"runtimeOptions": {
        "tfm": framework, "framework": {"name": "Microsoft.NETCore.App", "version": f"{major}.0.0"}}}))
    env = dict(os.environ, DOTNET_CLI_HOME=str(tmp_path), DOTNET_CLI_TELEMETRY_OPTOUT="1",
               DOTNET_NOLOGO="1", TEMP=str(tmp_path), TMP=str(tmp_path))
    subprocess.run(["dotnet", compiler, "-nologo", "-nullable:enable", "-out:check.dll",
                    *["-r:" + str(r) for r in reference.glob("*.dll")], "check.cs", source / "RetirementArchive.cs"],
                   cwd=folder, env=env, check=True, timeout=30)
    subprocess.run(["dotnet", "check.dll"], cwd=folder, env=env, check=True, timeout=30)
