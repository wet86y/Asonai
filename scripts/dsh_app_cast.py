"""按锁定官方来源构建 App Cast（应用实时投屏）私有像素输出助手。"""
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

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / 'config/dsh/app-cast.lock.json'
SOURCE = ROOT / '.local/build/dsh/alpha1/source/packages/computer-use/app-cast'
LICENSE = ROOT / '.local/build/dsh/alpha1/source/LICENSE'
ADAPTER = ROOT / 'integrations/dsh/app-cast'
ARTIFACT = ROOT / '.local/build/tools/dsh-app-cast/win-x64'


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def plain(path: Path) -> None:
    for part in (path, *path.parents):
        if part.is_symlink() or part.is_junction():
            raise ValueError(f'投屏组件路径不能经过目录联接：{part}')


def verify(directory: Path) -> None:
    plain(directory)
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    manifest_path = directory / 'app-cast-helper.json'
    if digest(manifest_path) != lock['manifest_sha256']:
        raise ValueError('投屏构建清单摘要与来源锁不符。')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest['source_files'] != lock['source_files'] or manifest['adapter'] != lock['adapter']:
        raise ValueError('投屏组件来源或适配摘要不匹配。')
    files = {p.relative_to(directory).as_posix(): digest(p) for p in directory.rglob('*') if p.is_file() and p.name != 'app-cast-helper.json'}
    for p in directory.rglob('*'):
        plain(p)
    if (set(files) != {'dsh-app-cast-helper.exe','DeepSeek-MIT.txt'}
            or files.get('DeepSeek-MIT.txt') != lock['license_sha256'] or files != manifest['files']):
        raise ValueError('投屏组件缺件、被替换或含额外文件。')


def build(lock: dict, stage: Path) -> Path:
    native = stage / 'source'
    native.mkdir()
    for name in lock['source_files']:
        if name.startswith('native/windows/'):
            shutil.copyfile(SOURCE / name, native / Path(name).name)
    spec = importlib.util.spec_from_file_location('cast_adapter', ADAPTER / 'adapt.py')
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    adapter.apply(native)
    output = stage / 'win-x64'
    output.mkdir()
    subprocess.run(['cl.exe', '/nologo', '/std:c++17', '/EHsc', '/MT', '/O2', '/DNDEBUG', '/experimental:deterministic', '/pathmap:'+str(stage)+'=/_/app-cast', '/utf-8', '/D_WIN32_WINNT=0x0A00',
                    '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS',
                    str(native / 'Main.cpp'), '/Fo' + str(stage / 'Main.obj'), '/Fe' + str(output / 'dsh-app-cast-helper.exe'),
                    '/link', '/Brepro', 'windowsapp.lib', 'd3d11.lib', 'd3dcompiler.lib', 'dxgi.lib', 'user32.lib',
                    'advapi32.lib', 'bcrypt.lib'], check=True, cwd=stage)
    shutil.copyfile(LICENSE, output / 'DeepSeek-MIT.txt')
    manifest = {**{key:value for key,value in lock.items() if key!='manifest_sha256'}, 'files': {p.name: digest(p) for p in output.iterdir() if p.is_file()}}
    (output / 'app-cast-helper.json').write_text(json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2)+'\n', encoding='utf-8')
    return output


def prepare() -> None:
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    if digest(LICENSE) != lock['license_sha256']:
        raise ValueError('官方投屏许可证摘要变化。')
    for location, field in ((SOURCE, 'source_files'), (ADAPTER, 'adapter')):
        for name, expected in lock[field].items():
            path = location / name
            plain(path)
            if digest(path) != expected:
                raise ValueError(f'投屏构建来源变化，需复核：{name}')
    if ARTIFACT.exists():
        try:
            verify(ARTIFACT)
            return
        except ValueError:
            pass
    if not shutil.which('cl.exe') or os.environ.get('VSCMD_ARG_TGT_ARCH') != 'x64':
        raise ValueError('需准备 x64（64位）MSVC（微软编译器）开发环境。')
    ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='app-cast-', dir=ARTIFACT.parent) as temp:
        stage = Path(temp)
        output = build(lock, stage)
        verify(output)
        if ARTIFACT.exists():
            plain(ARTIFACT)
            old = json.loads((ARTIFACT/'app-cast-helper.json').read_text(encoding='utf-8'))
            actual = {p.name:digest(p) for p in ARTIFACT.iterdir() if p.is_file() and p.name!='app-cast-helper.json'}
            if set(actual) != {'dsh-app-cast-helper.exe','DeepSeek-MIT.txt'} or actual != old['files']:
                raise ValueError('旧投屏构建含未知或已变更文件，保留原样。')
            for path in ARTIFACT.iterdir():
                plain(path)
                if not path.is_file(): raise ValueError('旧投屏构建含未知目录。')
            ARTIFACT.rename(stage / 'previous')
        output.rename(ARTIFACT)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true', help='仅核验已有投屏构建')
    args = parser.parse_args()
    verify(ARTIFACT) if args.verify else prepare()
