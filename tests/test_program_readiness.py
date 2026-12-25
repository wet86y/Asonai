"""原生就绪检测只操作夹具创建的隐藏或不可激活窗口；不连接日常程序，不发送键鼠输入。"""
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

from scripts import dsh_cua
from tests.program_desktop import isolated_desktop, start_on_desktop


@pytest.mark.skipif(os.name != "nt" or not shutil.which("dotnet"), reason="需要微软桌面构建工具")
def test_hidden_window_readiness(tmp_path, isolated_desktop):
    lock = json.loads(dsh_cua.LOCK.read_text(encoding="utf8"))
    packages = dsh_cua.LOCAL / "cache/nuget"
    if not packages.is_dir():
        pytest.skip("未准备仓库内的原生构建依赖")
    dsh_cua._prepare_source(lock, tmp_path / "native")
    entry = tmp_path / "native/entry"
    source = entry / "PrivateEntry.cs"
    original = source.read_text(encoding="utf8")
    marker = 'if (args is ["--check"])'
    assert original.count(marker) == 1
    source.write_text(original.replace(marker, 'if (args is ["--check-waits"]) { '
                                      'try { return DeviceBridge.CheckWaits(); } '
                                      'catch (Exception error) { Console.Error.WriteLine(error); return 1; } '
                                      '}\n            ' + marker), encoding="utf8")
    shutil.copyfile(Path(__file__).with_suffix(".cs"), entry / "CheckWait.cs")
    env = {**os.environ, "NUGET_PACKAGES": str(packages), "DOTNET_CLI_HOME": str(tmp_path),
           "DOTNET_CLI_TELEMETRY_OPTOUT": "1", "DOTNET_NOLOGO": "1", "TEMP": str(tmp_path), "TMP": str(tmp_path)}
    output = tmp_path / "out"
    subprocess.run(["dotnet", "restore", "--locked-mode", "--source", str(packages), "-p:NuGetAudit=false"],
                   cwd=entry, env=env, check=True, timeout=90)
    subprocess.run(["dotnet", "publish", "--no-restore", "-c", "Release", "-r", "win-x64",
                    "--self-contained", "false", "-p:UseSharedCompilation=false", "-o", str(output)],
                   cwd=entry, env=env, check=True, timeout=120)
    with start_on_desktop([output / "dsh-cua-windows.exe", "--check-waits"], output, isolated_desktop) as fixture:
        assert fixture.wait(20000) == 0
        check = fixture.stdout.read()
    result = json.loads(check)
    assert result["closed"] is True
    assert len(result["samples"]) == 8
    assert result["control"]["delayed"] is True
    assert result["control"]["replaced"] is True
    assert result["control"]["ambiguous"] is True
    assert result["control"]["hits"] == ["4821"]
    assert result["control"]["recordPosition"] == 7
    assert result["control"]["selectedName"] == "4821"
    assert result["control"]["cancelled"] is True
    assert 0 <= result["control"]["wakeMilliseconds"] < 1500
