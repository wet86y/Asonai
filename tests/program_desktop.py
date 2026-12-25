"""使用隐藏桌面和匿名管道运行独立窗口测试，不接触用户桌面。"""
from contextlib import ExitStack, contextmanager
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import uuid

import pytest


@pytest.fixture
def isolated_desktop():
    """仅在私有桌面启动两个夹具进程，绝不切换用户的输入桌面。"""
    ui = ctypes.WinDLL("user32", use_last_error=True)
    ui.CreateDesktopW.restype = wintypes.HANDLE
    ui.CreateDesktopW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p,
                                  wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    ui.CloseDesktop.argtypes = [wintypes.HANDLE]
    name = "VoxLockWait" + uuid.uuid4().hex
    desktop = ui.CreateDesktopW(name, None, None, 0, 0x01ff, None)
    if not desktop:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield name
    finally:
        assert ui.CloseDesktop(desktop)


@contextmanager
def _readiness_pipes(process):
    """原生进程启动后，专门复制就绪管道的两个子端。"""
    import msvcrt
    import _winapi

    read, write = os.pipe()
    output, response = os.pipe()
    with os.fdopen(write, "wb", buffering=0) as stdin, os.fdopen(output, "rb", buffering=0) as stdout:
        with os.fdopen(read, "rb"), os.fdopen(response, "wb"):
            # DuplicateHandle（句柄复制）只授予目标子进程访问权，子端均不可继承。
            handles = [_winapi.DuplicateHandle(_winapi.GetCurrentProcess(), msvcrt.get_osfhandle(fd),
                                               process, 0, False, _winapi.DUPLICATE_SAME_ACCESS)
                       for fd in (read, response)]
        yield SimpleNamespace(stdin=stdin, stdout=stdout, handles=handles)


@contextmanager
def start_on_desktop(args, directory, desktop, *, readiness=False):
    """固定解释器的启动参数不支持桌面名，直接传递 STARTUPINFO（进程启动信息）。"""
    import msvcrt
    import _winapi

    class Startup(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("reserved", ctypes.c_void_p),
                    ("desktop", wintypes.LPWSTR), ("title", wintypes.LPWSTR),
                    ("position", wintypes.DWORD * 7), ("flags", wintypes.DWORD),
                    ("show", wintypes.WORD), ("size", wintypes.WORD), ("data", ctypes.c_void_p),
                    ("stdin", wintypes.HANDLE), ("stdout", wintypes.HANDLE), ("stderr", wintypes.HANDLE)]

    class Process(ctypes.Structure):
        _fields_ = [("process", wintypes.HANDLE), ("thread", wintypes.HANDLE),
                    ("pid", wintypes.DWORD), ("tid", wintypes.DWORD)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateProcessW
    create.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL,
                       wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(Startup), ctypes.POINTER(Process)]
    read, write = os.pipe()
    output, response = os.pipe()
    info = Process()
    log = directory / "fixture-errors.log"
    with os.fdopen(write, "wb") as stdin, os.fdopen(output, "rb", buffering=0) as stdout:
        with os.fdopen(read, "rb"), os.fdopen(response, "wb"), log.open("ab") as errors:
            handles = [msvcrt.get_osfhandle(fd) for fd in (read, response, errors.fileno())]
            for handle in handles:
                os.set_handle_inheritable(handle, True)
            startup = Startup(cb=ctypes.sizeof(Startup), desktop=desktop, flags=subprocess.STARTF_USESTDHANDLES,
                              stdin=handles[0], stdout=handles[1], stderr=handles[2])
            command = ctypes.create_unicode_buffer(subprocess.list2cmdline(args))
            if not create(str(args[0]), command, None, None, True, subprocess.CREATE_NO_WINDOW, None, str(directory),
                          ctypes.byref(startup), ctypes.byref(info)):
                raise ctypes.WinError(ctypes.get_last_error())
        _winapi.CloseHandle(info.thread)
        try:
            with ExitStack() as stack:
                side = stack.enter_context(_readiness_pipes(info.process)) if readiness else None
                yield SimpleNamespace(stdin=stdin, stdout=stdout, readiness=side, pid=info.pid,
                                      wait=lambda ms: _winapi.WaitForSingleObject(info.process, ms))
        finally:
            try:
                stdin.close()
                if _winapi.WaitForSingleObject(info.process, 6000) != 0:
                    _winapi.TerminateProcess(info.process, 1)
                    pytest.fail("测试子进程未及时退出")
                assert _winapi.GetExitCodeProcess(info.process) == 0, (
                    Path(args[0]).name, log.read_text(encoding="utf8", errors="replace")[-1200:])
            finally:
                _winapi.CloseHandle(info.process)
