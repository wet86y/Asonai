"""官方光标绘制程序独立装配。运行时缺失时电脑输入仍可执行。"""
import json
from pathlib import Path
import shutil
import sys
import tempfile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import dsh_cua as cua

LOCK = cua.ROOT / "config/dsh/cua-animator.lock.json"
ARTIFACT = cua.ARTIFACT.parents[1] / "dsh-cua-animator/win-x64"


def verify(directory):
    lock = json.loads(LOCK.read_bytes())
    files = cua._files(directory)
    actual = {name: cua._digest(path) for name, path in files.items() if not name.startswith("licenses/")}
    if actual != lock["files"] or not (directory / "licenses/sources.json").is_file():
        raise ValueError("官方光标组件文件集合或摘要不匹配。")


def prepare():
    lock = json.loads(LOCK.read_bytes())
    base = json.loads(cua.LOCK.read_bytes())
    source = cua._source(base)
    native = source / "packages/computer-use/cua-animations/native"
    packages = native / "windows/animator/packages.lock.json"
    cua._plain(packages)
    if base["commit"] != lock["commit"] or cua._digest(packages) != lock["packages_sha256"]:
        raise ValueError("光标组件来源与电脑控制基线不一致。")
    files = cua._files(native / "bin/win32-x64")
    cua._plain(ARTIFACT)
    ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ARTIFACT.parent) as work:
        output = Path(work) / "candidate"
        output.mkdir()
        for name, digest in lock["files"].items():
            if cua._digest(files[name]) != digest:
                raise ValueError("官方绘制文件摘要不一致。" + name)
            shutil.copyfile(files[name], output / name)
        cua._licenses(lock, output, cua.LOCAL / "cache/nuget", source / "LICENSE")
        verify(output)
        if ARTIFACT.exists():
            verify(ARTIFACT)
            if {k: cua._digest(v) for k, v in cua._files(output).items()} != {
                    k: cua._digest(v) for k, v in cua._files(ARTIFACT).items()}:
                raise ValueError("现有光标组件目录存在未核实差异，已保留原样。")
        else:
            output.rename(ARTIFACT)


if __name__ == "__main__":
    prepare()
