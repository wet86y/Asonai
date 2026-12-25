"""显式启用的本机实测。使用独立窗体的消息输入和原生就绪事件，不发送全局按键。"""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import time
import uuid
from ctypes import wintypes

import pytest

from scripts.dsh_cua import ARTIFACT, verify_cua
from tests.program_desktop import isolated_desktop, start_on_desktop


@pytest.mark.skipif(os.name != "nt" or os.environ.get("VOICE_WAIT_LIVE") != "1",
                    reason="须显式开启独立窗体输入实测")
def test_refresh_control_appearance_focus_and_single_input(tmp_path, isolated_desktop):
    """控件先出现、获得焦点，再从只读转为可写。两种查找方式都只向夹具输入一次。"""
    import _winapi
    import msvcrt

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.restype = ctypes.c_void_p
    kernel.OpenEventW.argtypes = [ctypes.c_uint, ctypes.c_bool, ctypes.c_wchar_p]
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    session = ctypes.c_uint()
    assert kernel.ProcessIdToSessionId(kernel.GetCurrentProcessId(), ctypes.byref(session))
    assert session.value
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    form = tmp_path / "VoxLockInputFixture.exe"
    source = Path(__file__).parent / "fixtures/ProgramInputForm.cs"
    subprocess.run([compiler, "/nologo", "/codepage:65001", "/target:winexe", "/out:" + str(form),
                    "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll", source], cwd=tmp_path, check=True, timeout=30)
    verify_cua(ARTIFACT)
    exe = ARTIFACT / "dsh-cua-windows.exe"
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    generation = uuid.uuid4().hex
    with start_on_desktop([form, isolated_desktop], tmp_path, isolated_desktop), start_on_desktop(
        [exe, "--private", digest, str(session.value), generation], tmp_path, isolated_desktop,
        readiness=True) as child:
        initial = True
        pid = child.pid
        side = child.readiness

        def request(method, params, readiness_pipe=None):
            request_id = uuid.uuid4().hex
            args = dict(owner="isolated-input", generation=generation, method=method, params=params)
            message = dict(protocol_version=1, request_id=request_id, op="desktop.execute", args=args)
            if readiness_pipe is not None:
                message["readiness_pipe"] = readiness_pipe
            data = json.dumps(message).encode()
            return request_id, struct.pack(">I", len(data)) + data

        def available(stream):
            count, _ = _winapi.PeekNamedPipe(msvcrt.get_osfhandle(stream.fileno()), 0)
            return count

        def read_exact(stream, length, deadline):
            # PeekNamedPipe（匿名管道探测）让半帧回归失败时也能有界退出。
            data = bytearray()
            while len(data) < length:
                assert time.monotonic() < deadline, "读取原生回执超时"
                count = available(stream)
                if count:
                    chunk = stream.read(min(length-len(data), count))
                    assert chunk, "原生回执管道关闭"
                    data.extend(chunk)
                else:
                    time.sleep(.005)
            return data

        def receive(stream, request_id, method):
            deadline = time.monotonic() + 6
            while True:
                size, = struct.unpack(">I", read_exact(stream, 4, deadline))
                assert 0 < size <= 8 * 1024 * 1024
                reply = json.loads(read_exact(stream, size, deadline))
                assert reply["protocol_version"] == 1
                assert reply["request_id"] == request_id
                if "preview_target" not in reply:
                    break
            assert reply["ok"], (method, reply.get("error"))
            assert reply["result"]["generation"] == generation
            return reply["result"]

        def send(stream, data):
            assert stream.write(data) == len(data)
            stream.flush()

        def call(method, **params):
            nonlocal initial
            channel = side if method == "programReady" else child
            assert not initial or channel is child
            request_id, data = request(method, params, side.handles if initial else None)
            initial = False
            send(channel.stdin, data)
            return receive(channel.stdout, request_id, method)

        def probe_fields(receipt, kind, **extra):
            return dict(ticket=receipt["readinessId"], kind=kind, title="", waitMs=2000, **extra)

        def ready(receipt, kind, **extra):
            start = time.perf_counter()
            ticket = receipt["readinessId"]
            fields = probe_fields(receipt, kind, **extra)
            status = call("programReady", **fields)["value"]
            end = time.monotonic() + 2
            while status == "listening" and time.monotonic() < end:
                event = kernel.OpenEventW(0x100000, False, "Local\\VoxLock.Readiness." + ticket)
                assert event
                try:
                    signal = kernel.WaitForSingleObject(event, max(1, int((end-time.monotonic())*1000)))
                    if signal:
                        view = call("getState", **observation)["value"]
                        class Info(ctypes.Structure):
                            _fields_ = [("size", wintypes.DWORD), ("flags", wintypes.DWORD),
                                        ("active", wintypes.HWND), ("focus", wintypes.HWND),
                                        ("other", wintypes.HWND * 4), ("rect", wintypes.RECT)]
                        info = Info()
                        info.size = ctypes.sizeof(info)
                        ui = ctypes.windll.user32
                        ui.GetGUIThreadInfo(ui.GetWindowThreadProcessId(int(hwnd), None), ctypes.byref(info))
                        pytest.fail(f"{kind} 未在期限内就绪，测试窗处于前台 {ctypes.windll.user32.GetForegroundWindow()==int(hwnd)}，"
                                    f"线程激活 {info.active==int(hwnd)}，子窗焦点 {bool(ui.IsChild(int(hwnd), info.focus))}，"
                                    f"焦点标记 {'focused' in view['tree']}，目标可见 {'Fixture search' in view['tree']}")
                finally:
                    kernel.CloseHandle(event)
                status = call("programReady", **fields)["value"]
            assert status == "ready", (kind, status)
            return round((time.perf_counter()-start)*1000)

        window = tmp_path / "window.txt"
        evidence = tmp_path / "input.txt"
        try:
            deadline = time.monotonic() + 6
            while (not window.exists() or not window.stat().st_size) and time.monotonic() < deadline:
                time.sleep(.02)
            hwnd = window.read_text().strip()
            assert hwnd.isdigit()
            assert ctypes.windll.user32.GetForegroundWindow() != int(hwnd)
            app = call("getApp", selector=str(form))["value"]["appHandle"]
            target = dict(appHandle=app, windowId=hwnd)
            observation = dict(**target, maxElements=2000, maxDepth=25)
            call("getState", **observation)
            for index, kind in enumerate(("control", "freshEdit"), 1):
                start = time.monotonic()
                receipt = call("pressKey", **target, key="F5", modifiers=[])
                if kind == "control":
                    selector = dict(role="Edit", name="Fixture search")
                    first = ready(receipt, kind, selector=selector)
                    found = call("batch", steps=[dict(method="findControl", params={**target, **selector})], feedback=True)
                else:
                    first = ready(receipt, kind)
                    found = call("getState", **observation)
                located = time.monotonic()
                second = ready(found, "edit")
                writable = time.monotonic()
                if index == 1:
                    # 保持旧票的旁路请求为半帧，模拟读取就绪请求长期停滞。
                    old_id, old_frame = request("programReady", probe_fields(found, "edit"))
                    midpoint = len(old_frame) // 2
                    send(side.stdin, old_frame[:midpoint])
                written = call("typeText", **target, text="7")
                if index == 1:
                    # 正常动作已经完成，旁路仍等待旧帧剩余字节。
                    assert available(side.stdout) == 0
                    assert written["readinessId"] != found["readinessId"]
                    send(side.stdin, old_frame[midpoint:])
                    obsolete = receive(side.stdout, old_id, "programReady")
                    assert obsolete["value"] == "unavailable"
                ready(written, "submit")
                verified = time.monotonic()
                result = call("batch", steps=[
                    dict(method="findControl", params={**target, "role": "Edit", "name": "Fixture search"}),
                    dict(fromStep=0, method="waitControl", params=dict(condition="enabled")),
                    dict(fromStep=1, method="waitControl", params=dict(condition="value", value="7")),
                ], feedback=False)["value"]["completed_steps"]
                assert result[1]["result"]["enabled"] is True
                assert result[2]["result"]["value"] == "7"
                assert ctypes.windll.user32.GetForegroundWindow() != int(hwnd)
                assert evidence.read_text().splitlines() == [f"{i} ok" for i in range(1, index+1)]
                print("实机轮次", index, "两段就绪等待毫秒", first, second, "定位耗时毫秒", round((located-start)*1000),
                      "可输入耗时毫秒", round((writable-start)*1000), "读回耗时毫秒", round((verified-start)*1000))
            assert (tmp_path / "steps.txt").read_text().splitlines() == ["refresh", "added", "writable"] * 2
            # 同一设备会话内原生辅助进程、程序及代次持续有效。
            current_session = ctypes.c_uint()
            assert child.wait(0) == _winapi.WAIT_TIMEOUT
            assert kernel.ProcessIdToSessionId(pid, ctypes.byref(current_session))
            assert current_session.value == session.value
            # 同一个原生程序的释放请求放入旁路也只能得到不可用，不能注销控制对象。
            foreign_id, foreign = request("releaseProgram", {})
            send(side.stdin, foreign)
            assert receive(side.stdout, foreign_id, "releaseProgram")["value"] == "unavailable"
            # 畸形前缀只切断探测。确认旁路已关闭后再让同一程序读取能力并正常释放。
            send(side.stdin, struct.pack(">I", 0))
            deadline = time.monotonic() + 3
            while True:
                try:
                    assert available(side.stdout) == 0
                except BrokenPipeError:
                    break
                assert time.monotonic() < deadline, "畸形帧未关闭探测管道"
                time.sleep(.005)
            assert call("getCapabilities")["generation"] == generation
            assert call("releaseProgram")["value"]["released"]
        finally:
            child.stdin.close()
