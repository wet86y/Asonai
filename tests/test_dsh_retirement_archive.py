"""仅对隔离副本投递合成编号，不操作用户窗口。"""
import ctypes
import hashlib
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / ".local/build/tools/dsh-cua/win-x64"


@unittest.skipUnless(sys.platform == "win32" and SOURCE.is_dir(), "需要原生电脑控制组件")
class RetirementArchiveTest(unittest.TestCase):
    def exercise(self, terminate, unavailable=False):
        from scripts.dsh_cua import verify_cua

        verify_cua(SOURCE)
        session = ctypes.c_uint()
        kernel = ctypes.windll.kernel32
        self.assertTrue(kernel.ProcessIdToSessionId(kernel.GetCurrentProcessId(), ctypes.byref(session)))
        if not session.value:
            self.skipTest("需要交互会话")
        with tempfile.TemporaryDirectory(dir=ROOT / ".local/tmp") as folder:
            root = Path(folder)
            target = root / "app/tools/dsh-cua/win-x64"
            shutil.copytree(SOURCE, target)
            helper = target / "dsh-cua-windows.exe"
            digest = hashlib.sha256(helper.read_bytes()).hexdigest()
            nonce = uuid.uuid4().hex
            temp = root / "tmp"
            if unavailable:
                temp.touch()
            with subprocess.Popen([helper, "--private", digest, str(session.value), nonce],
                                  cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  creationflags=subprocess.CREATE_NO_WINDOW) as child:
                def call(owner, method="releaseProgram"):
                    fields = dict(owner=owner, generation=nonce, method=method, params={})
                    request = dict(protocol_version=1, request_id=uuid.uuid4().hex,
                                   op="desktop.execute", args=fields)
                    data = json.dumps(request).encode()
                    child.stdin.write(struct.pack(">I", len(data)) + data)
                    child.stdin.flush()
                    size, = struct.unpack(">I", child.stdout.read(4))
                    result = json.loads(child.stdout.read(size))
                    self.assertEqual(result["request_id"], request["request_id"])
                    if method == "releaseProgram":
                        self.assertTrue(result["ok"], result)
                    return result

                try:
                    prefix = "test:a:12345678-1234-8abc-9abc-0000"
                    for i in range(5000):
                        call(prefix + f"{i:08x}")
                    for i in range(4095):
                        call(f"old-{i}")
                    self.assertEqual(temp.exists(), unavailable)
                    call(prefix + "00002000")
                    if unavailable:
                        self.assertEqual(call("old-0", "getCapabilities")["error"]["native_code"],
                                         "STALE_PROGRAM")
                        temp.unlink()
                        call("during-backoff")
                        self.assertTrue(call("active", "getCapabilities")["ok"])
                        self.assertFalse(temp.exists())
                        return
                    archive, = temp.glob("cua-*.tmp")
                    if terminate:
                        child.kill()
                    else:
                        initial = archive.stat().st_size
                        self.assertGreater(initial, 0)
                        for i in range(4097):
                            call(f"old-{i % 4095}")
                        call("fresh")
                        # 第二批满之前，已经归档的重复编号不应重新占用容量。
                        for i in range(4095):
                            call(f"new-{i}")
                        self.assertEqual(archive.stat().st_size, initial)
                        call("next")
                        self.assertGreater(archive.stat().st_size, initial)
                        for owner in ("old-0", "old-4094", "new-4094", prefix + "00000000",
                                      prefix + "00002000"):
                            self.assertEqual(call(owner, "getCapabilities")["error"]["native_code"],
                                             "STALE_PROGRAM")
                        self.assertTrue(call(prefix + "00001fff", "getCapabilities")["ok"])
                finally:
                    child.stdin.close()
                code = child.wait(timeout=10)
                if not terminate:
                    self.assertEqual(code, 0)
            self.assertFalse(archive.exists())
            self.assertEqual(list(temp.iterdir()), [])

    def test_normal_close(self):
        self.exercise(False)

    def test_process_termination(self):
        self.exercise(True)

    def test_unavailable_storage(self):
        self.exercise(False, unavailable=True)
