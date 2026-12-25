"""构建缓存只接收锁定源码和脚本运行环境，不建立远程仓库或写入已安装宿主。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / ".local/build/dsh"


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def checked_archive(path: Path, expected: str, url: str | None = None) -> None:
    if path.is_symlink() or path.is_junction():
        raise ValueError("源码包路径不能是链接。")
    if not path.exists() and url is not None:
        with tempfile.TemporaryDirectory(dir=path.parent) as temporary:
            download = Path(temporary) / path.name
            with urllib.request.urlopen(url, timeout=120) as response, download.open("xb") as output:
                shutil.copyfileobj(response, output)
            if digest(download) != expected:
                raise ValueError(f"下载摘要不符，未采用 {path.name}")
            download.rename(path)
    if not path.is_file() or digest(path) != expected:
        raise ValueError(f"缺少通过锁定摘要核验的归档 {path.name}")


def prepare(kind: str, offline: bool = True, verify_only: bool = False) -> None:
    lock = json.loads((ROOT / "config/dsh" / ("node.lock.json" if kind == "node" else "runtime.lock.json")).read_text("utf8"))
    if kind == "node":
        url, expected, prefix = lock["artifact"]["url"], lock["artifact"]["sha256"], lock["archive_root"]
    else:
        prefix = "deepseek-harness-" + lock["commit"]
        url = "https://codeload.github.com/deepseek-ai/deepseek-harness/zip/" + lock["commit"]
        expected = lock["source_zip_sha256"]
    cache = BUILD / ("alpha1" if kind == "source" else "alpha")
    dest = cache / kind
    if dest.resolve() != dest or any(p.is_junction() or p.is_symlink() for p in (dest, cache, cache.parent, cache.parent.parent, ROOT / ".local")):
        raise ValueError("构建路径不能通过目录链接。")
    cache.mkdir(parents=True, exist_ok=True)
    archive = dest.with_suffix(".zip")
    checked_archive(archive, expected, None if offline or verify_only else url)
    with zipfile.ZipFile(archive) as bundle:
        if kind == "source" and bundle.comment.decode("ascii") != lock["commit"]:
            raise ValueError("源码归档的提交身份不符。")
        with tempfile.TemporaryDirectory(dir=cache) as temporary:
            existing = dest.is_dir()
            if not existing and verify_only:
                raise ValueError(f"缺少构建目录 {kind}")
            for entry in bundle.infolist():
                relative = entry.filename.removeprefix(prefix + "/")
                if relative == entry.filename or "\\" in relative or ":" in relative or ".." in relative.split("/") or relative.startswith("/"):
                    raise ValueError("归档含越界路径。")
                if entry.is_dir():
                    continue
                target = (dest if existing else Path(temporary) / kind) / relative
                if existing:
                    if target.resolve() != target or not target.is_file() or digest(target) != hashlib.sha256(bundle.read(entry)).hexdigest():
                        raise ValueError(f"锁定文件缺失或变动，保留现有目录 {relative}")
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.open(entry) as source, target.open("xb") as output:
                        shutil.copyfileobj(source, output)
            if not existing:
                os.rename(Path(temporary) / kind, dest)
    print(f"{kind}（构建依赖）原文及归档摘要核验通过。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="离线核验本地缓存")
    parser.add_argument("--verify-only", action="store_true", help="不解压或下载")
    parser.add_argument("--node-only", action="store_true", help="只准备脚本运行环境")
    options = parser.parse_args()
    prepare("node", options.offline, options.verify_only)
    if not options.node_only:
        prepare("source", options.offline, options.verify_only)
