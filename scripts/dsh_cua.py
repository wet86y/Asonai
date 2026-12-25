"""构建并核验 DSH（代理执行宿主）的项目专用电脑控制组件。"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"
LOCK = ROOT / "config/dsh/cua-windows.lock.json"
ADAPTER = ROOT / "integrations/dsh/cua-windows"
ARTIFACT = LOCAL / "build/tools/dsh-cua/win-x64"
MANIFEST = "cua-helper.json"
SOURCE = "packages/computer-use/cua-windows/native"
NUGET = "https://api.nuget.org/v3/index.json"


def _digest(file: Path) -> str:
    return hashlib.sha256(file.read_bytes()).hexdigest()


def _plain(path: Path) -> None:
    for part in (path, *path.parents):
        if part.is_symlink() or part.is_junction():
            raise ValueError(f"拒绝使用链接或目录联接。{part}")


def _files(directory: Path) -> dict[str, Path]:
    _plain(directory)
    if not directory.is_dir():
        raise ValueError(f"缺少电脑控制组件目录。{directory}")
    files = {}
    for path in directory.rglob("*"):
        _plain(path)
        if path.is_file():
            files[path.relative_to(directory).as_posix()] = path
        elif not path.is_dir():
            raise ValueError(f"电脑控制组件含特殊文件。{path}")
    return files


def _json(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2) + "\n", encoding="utf-8", newline="\n")


def verify_cua(directory: Path) -> None:
    """核验内层文件集合和摘要，外层程序包仍按既有规则独立核验。"""
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    files = _files(directory)
    manifest = files.pop(MANIFEST, None)
    if not manifest or _digest(manifest) != lock["manifest_sha256"]:
        raise ValueError("电脑控制组件清单与项目来源锁不符。")
    expected = json.loads(manifest.read_text(encoding="utf-8"))
    actual = {name: _digest(path) for name, path in files.items()}
    if actual != expected["files"] or expected["commit"] != lock["commit"]:
        raise ValueError("电脑控制组件缺失、被替换或含额外文件。")


def _source(lock: dict) -> Path:
    for path in (LOCAL / "build/dsh/alpha1/source", LOCAL / "build/dsh/source"):
        if not (path / SOURCE).is_dir():
            continue
        _plain(path)
        for name, expected in lock["source_files"].items():
            file = path / name
            _plain(file)
            if not file.is_file() or _digest(file) != expected:
                break
        else:
            return path
    raise ValueError("缺少与提交和来源摘要一致的官方源码，请先准备项目锁定的 DSH（代理宿主）源码。")


def _prepare_source(lock: dict, target: Path) -> Path:
    root = _source(lock)
    for name in lock["source_files"]:
        if name == "LICENSE":
            continue
        output = target / Path(name).relative_to(SOURCE)
        output.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(root / name, output)
    spec = importlib.util.spec_from_file_location("cua_adapter", ADAPTER / "adapt.py")
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    adapter.apply(target / "entry")
    return root / "LICENSE"


def _licenses(lock: dict, result: Path, packages: Path, license_file: Path) -> None:
    licenses = result / "licenses"
    licenses.mkdir()
    shutil.copyfile(license_file, licenses / "DeepSeek-MIT.txt")
    mit = packages / "system.componentmodel.annotations/5.0.0/LICENSE.TXT"
    shutil.copyfile(mit, licenses / "MIT.txt")
    metadata = []
    checked = set()
    for package in lock["dependencies"]:
        folder = packages / package["name"].lower() / package["version"]
        _plain(folder)
        local = json.loads((folder / ".nupkg.metadata").read_text(encoding="utf-8-sig"))
        if local["contentHash"] != package["content_hash"] or local["source"] != NUGET:
            raise ValueError(f"原生依赖来源或锁定摘要不符。{package['name']}")
        xml = ET.parse(next(folder.glob("*.nuspec"))).find("{*}metadata")
        license = xml.find("{*}license")
        if license.text != package["license"]:
            raise ValueError(f"依赖许可已变化。{package['name']}")
        if license.attrib.get("type") == "file":
            if license.text not in {"OSMFEULA.txt", "License.md"}:
                raise ValueError("未知的原生依赖许可文件。")
            shutil.copyfile(folder / license.text, licenses / (package["name"] + "-" + license.text))
        for notice in folder.glob("*THIRD-PARTY-NOTICES.TXT"):
            if _digest(notice) not in checked:
                checked.add(_digest(notice))
                shutil.copyfile(notice, licenses / f"NOTICES-{len(checked)}.txt")
        metadata.append({**package, "authors": xml.findtext("{*}authors"),
                         "copyright": xml.findtext("{*}copyright"), "url":
                         f"https://www.nuget.org/packages/{package['name']}/{package['version']}"})
    _json(licenses / "sources.json", {
        "source": lock["source"], "commit": lock["commit"], "dependencies": metadata,
        "fields": {"source": "原生源码地址", "commit": "源码提交编号", "dependencies": "随包依赖",
                   "name": "依赖名称", "version": "精确版本", "url": "包来源", "authors": "作者",
                   "copyright": "版权声明", "license": "许可类型或随包协议名", "content_hash": "官方依赖锁内容摘要"},
    })


def _build(lock: dict, stage: Path) -> Path:
    source = stage / "native"
    output = stage / "win-x64"
    packages = LOCAL / "cache/nuget"
    for folder in (packages, LOCAL / "cache/nuget-http"):
        _plain(folder)
    license_file = _prepare_source(lock, source)
    config = stage / "NuGet.Config"
    config.write_text(f'<configuration><packageSources><clear/><add key="nuget.org" value="{NUGET}"/>'
                      '</packageSources></configuration>', encoding="ascii")
    env = {**os.environ, "DOTNET_CLI_HOME": str(stage), "DOTNET_CLI_TELEMETRY_OPTOUT": "1", "DOTNET_NOLOGO": "1",
           "NUGET_PACKAGES": str(packages), "NUGET_HTTP_CACHE_PATH": str(LOCAL / "cache/nuget-http"),
           "NUGET_PLUGINS_CACHE_PATH": str(stage / "plugins"), "TEMP": str(stage), "TMP": str(stage)}
    if subprocess.check_output(["dotnet", "--version"], cwd=source, env=env, text=True).strip() != lock["sdk"]:
        raise ValueError("本机 .NET（原生程序构建工具）版本与来源锁不符。")
    project = "entry/CuaWindows.csproj"
    subprocess.run(["dotnet", "restore", project, "--locked-mode", "--configfile", str(config), "-p:NuGetAudit=false"],
                   cwd=source, env=env, check=True)
    subprocess.run(["dotnet", "publish", project, "--no-restore", "-c", "Release", "-r", "win-x64",
                    "--self-contained", "false", "-p:ContinuousIntegrationBuild=true", "-p:Deterministic=true",
                    "-p:UseSharedCompilation=false", "-p:DebugType=None", "-p:DebugSymbols=false",
                    "-p:PathMap=" + str(source) + "=/_/native", "-o", str(output)], cwd=source, env=env, check=True)
    files = _files(output)
    dependencies = {name: _digest(path) for name, path in files.items()
                    if name.lower().endswith(".dll") and name != "CuaProtocol.dll"}
    if dependencies != lock["published_libraries"]:
        raise ValueError("重建产物中的第三方动态库与官方发布样本不一致。")
    _licenses(lock, output, packages, license_file)
    _json(output / MANIFEST, {
        "source": lock["source"], "commit": lock["commit"], "version": lock["version"], "sdk": lock["sdk"],
        "adapter": lock["adapter"], "files": {name: _digest(path) for name, path in _files(output).items()},
        "fields": {"source": "官方源码", "commit": "源码提交编号", "version": "来源版本", "sdk": "构建工具版本",
                   "adapter": "项目适配源码摘要", "files": "项目构建文件的 SHA-256（安全散列算法）摘要"},
    })
    return output


def prepare(force: bool = False) -> None:
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    files = _files(ADAPTER)
    actual = {name: hashlib.sha256(file.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
              for name, file in files.items() if file.suffix in {".cs", ".py"}}
    if actual != lock["adapter"]:
        raise ValueError("原生适配源码与已审核的组件锁不符。")
    _plain(ARTIFACT)
    if ARTIFACT.exists() and not force:
        try:
            verify_cua(ARTIFACT)
            return
        except ValueError:
            pass
    ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="cua-", dir=ARTIFACT.parent) as work:
        stage = Path(work)
        output = _build(lock, stage)
        verify_cua(output)
        subprocess.run([str(output / "dsh-cua-windows.exe"), "--check"], cwd=output, check=True, timeout=30)
        old = stage / "previous"
        if ARTIFACT.exists():
            # 在移入受管临时目录前，确认旧目录不含重解析点或非组件文件。
            old_files = _files(ARTIFACT)
            if not set(old_files).issubset(_files(output)):
                raise ValueError("原生组件构建目录有未知文件，已保留原样。")
            ARTIFACT.rename(old)
        try:
            output.rename(ARTIFACT)
        except Exception:
            if old.exists():
                old.rename(ARTIFACT)
            raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rebuild", action="store_true", help="按来源锁重新构建并逐文件核验")
    parser.add_argument("--verify", action="store_true", help="仅验证已有组件")
    options = parser.parse_args()
    if options.verify:
        verify_cua(ARTIFACT)
    else:
        prepare(options.rebuild)
