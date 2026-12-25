"""电脑控制原生会话回归。仅调用合成程序的查询和清理，不访问用户窗口、输入或剪贴板。"""
import ctypes
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
import uuid

import pytest


ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / ".local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe"


def test_window_chord_dispatch_matches_official_source(tmp_path):
    """完整组合键保留官方投递循环及按键状态更新，单条显式输入保留失败反馈。"""
    from scripts import dsh_cua

    lock = json.loads(dsh_cua.LOCK.read_text(encoding="utf-8"))
    official = dsh_cua._prepare_source(lock, tmp_path).parent / dsh_cua.SOURCE

    def dispatch(root):
        source = (root / "entry/Input.cs").read_text(encoding="utf-8")
        start = source.index("private static nint SendWindowKeyEvents(")
        return source[start:source.index("\n    }", start)]

    actual = dispatch(tmp_path)
    assert actual == dispatch(official)
    assert "if (posted) context?.Posted(window, keyboard: true);\n                else if (events.Length == 1) return 0;" in actual
    assert "else window.PressedKeys.Remove(key.Key);" in actual


def test_background_input_preserves_official_targets_and_full_sequences(tmp_path):
    """对照构建后的官方接收者、编辑框选区和完整消息顺序，不接触真实桌面。"""
    from scripts import dsh_cua

    lock = json.loads(dsh_cua.LOCK.read_bytes())
    official = dsh_cua._prepare_source(lock, tmp_path).parent / dsh_cua.SOURCE / "entry"
    generated = tmp_path / "entry"

    def section(root, file, start, stop):
        source = (root / file).read_text(encoding="utf-8")
        begin = source.index(start)
        return source[begin:source.index(stop, begin)]

    for file, start, stop in [
        ("Input.cs", "private static T WithWindowInputThread", "private static nint WindowInputRecipient"),
        ("Accessibility.cs", "var hasSelection = false;", "var bounds = Property(element"),
    ]:
        assert section(generated, file, start, stop) == section(official, file, start, stop)
    for name in ("ResolveClickWindowMouse", "ResolveDragWindowMouse"):
        method = section(generated, "Input.cs", "internal static Action " + name, "\n    }")
        assert method.index("if (!delivered)") > method.index("finally { ReleaseWindowModifiers")
        restored = method.replace("bool delivered = true;\n            ", "").replace("delivered &= ", "")
        if name == "ResolveDragWindowMouse":
            assert "last = screen; else delivered = false;" in method
            restored = restored.replace("last = screen; else delivered = false;", "last = screen;")
        restored = restored[:restored.index("\n            if (!delivered)")] + "\n        };"
        assert restored == section(official, "Input.cs", "internal static Action " + name, "\n    }")
    text = section(generated, "Input.cs", "internal static Func<Task> ResolveType", "\n    }")
    assert text.index("if (delivered != text.Length)") > text.index("await Task.Delay")
    assert "delivered == 0 ?" in text
    recipient = section(generated, "Input.cs", "private static nint WindowInputRecipient", "// For a single event")
    assert recipient.index("return info.Focus;") < recipient.index("return WithWindowInputThread(")
    assert "Win32.IsChild(window.Handle, info.Focus)" in recipient
    assert "window.IsCurrent" in recipient and "== thread && pid == recipientPid" in recipient
    assert "SetFocus(" not in recipient and "AttachThreadInput(" not in recipient
    assert "config.InputGap.For(request.Method, request.Params)" in (generated / "DesktopExecutor.cs").read_text(encoding="utf-8")
    config = (generated / "PrivateEntry.cs").read_text(encoding="utf-8")
    assert "new(null, null, null)" in config
    assert "1024 * 1024, 32 * 1024 * 1024, ActionMs, 0, ActionMs, ActionMs, 60000, 25" in config
    assert "const int ActionMs = 4_000;" in config
    assert "new CancellationTokenSource(StartupMs)" in config
    assert "int budget = RequestTimeout(op, arguments);" in config
    assert "if (!reported) Write(output, response);" in config


@pytest.mark.skipif(sys.platform != "win32" or not HELPER.is_file(), reason="需要本仓库构建的微软桌面电脑控制组件")
def test_native_program_owns_input_records_and_rejects_retired_generations(tmp_path):
    from scripts.dsh_cua import verify_cua

    verify_cua(HELPER.parent)
    subprocess.run([HELPER, "--check"], check=True, cwd=tmp_path, timeout=30)
    digest = hashlib.sha256(HELPER.read_bytes()).hexdigest()
    session = ctypes.c_uint()
    kernel = ctypes.windll.kernel32
    assert kernel.ProcessIdToSessionId(kernel.GetCurrentProcessId(), ctypes.byref(session))
    if not session.value:
        pytest.skip("服务会话没有交互桌面")
    generation = uuid.uuid4().hex
    with subprocess.Popen(
        [HELPER, "--private", digest, str(session.value), generation],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=tmp_path, creationflags=subprocess.CREATE_NO_WINDOW,
    ) as child:
        def call(method, nonce=generation, owner="fixture"):
            request_id = uuid.uuid4().hex
            args = {"owner": owner, "generation": nonce, "method": method, "params": {}}
            data = json.dumps({"protocol_version": 1, "request_id": request_id,
                               "op": "desktop.execute", "args": args}).encode()
            child.stdin.write(struct.pack(">I", len(data)) + data)
            child.stdin.flush()
            size, = struct.unpack(">I", child.stdout.read(4))
            assert 0 < size <= 8 * 1024 * 1024
            reply = json.loads(child.stdout.read(size))
            assert reply["request_id"] == request_id and reply["protocol_version"] == 1
            return reply

        try:
            assert call("getCapabilities")["result"]["generation"] == generation
            assert call("getHeldInputs")["result"]["value"] == []
            assert call("getCapabilities", uuid.uuid4().hex)["error"]["native_code"] == "STALE_GENERATION"
            assert call("releaseHeldInputs")["result"]["value"] == []
            assert call("releaseProgram")["result"]["value"] == {"released": True}
            assert call("getCapabilities")["error"]["native_code"] == "STALE_PROGRAM"
            # 连续区间中的空档仍可用，补齐后首尾及中间编号都不能重新创建。
            prefix = "root:a:12345678-1234-8abc-9abc-0000"
            for number in (1, 3, 3, 0, 4):
                assert call("releaseProgram", owner=prefix + f"{number:08x}")["ok"]
            assert call("getCapabilities", owner=prefix + "00000002")["ok"]
            assert call("releaseProgram", owner=prefix + "00000002")["ok"]
            for number in range(5):
                assert call("getCapabilities", owner=prefix + f"{number:08x}")["error"]["native_code"] == "STALE_PROGRAM"
            assert call("getCapabilities", owner=prefix + "00000005")["ok"]
            # 在同一原生会话中保持九个独立实例，逐个确认可用后再释放。
            owners = [prefix + f"{number:08x}" for number in range(5, 14)]
            for owner in owners[1:]:
                assert call("getCapabilities", owner=owner)["ok"]
            for owner in owners:
                assert call("getHeldInputs", owner=owner)["result"]["value"] == []
            for owner in owners:
                assert call("releaseProgram", owner=owner)["result"]["value"] == {"released": True}
                assert call("getCapabilities", owner=owner)["error"]["native_code"] == "STALE_PROGRAM"
        finally:
            child.stdin.close()
        assert child.wait(timeout=10) == 0
