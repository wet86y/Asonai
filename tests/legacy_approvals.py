"""历史协议对照夹具，DSH（代理执行宿主）授权：精确请求绑定、语音确认与录音窗口内的连续同意。"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from weakref import WeakKeyDictionary
from contextlib import contextmanager
from typing import Any, Callable

AUTHORIZATION_LABELS = {"window_control":"窗口控制", "process_control":"进程控制", "file_write":"文件写入", "elevated_run":"提权运行",
                        "administrator_access":"管理员权限"}


@dataclass(frozen=True)
class PendingApproval:
    approval_id: str  # approval_id（待决审批标识）：只用于内部映射。
    activation_id: str  # activation_id（原执行激活标识）。
    run_seq: int  # run_seq（原执行序号）。
    text: str  # text（请求理由与实际操作）。
    item_id: str = ""  # item_id（原权限卡片标识）。
    tool_name: str = ""  # tool_name（待授权工具名称）。
    voice_eligible: bool = True
    category: str = ""
    device_id: str = ""

    voice_summary: str = ""  # 只供语音播报的短摘要

    @property
    def spoken_operation(self) -> str:
        """只采用工具提供的口语摘要；详细参数留工作台。"""
        return self.voice_summary.strip() if self.voice_eligible and len(self.voice_summary) <= 280 else ""


class DshApprovalPolicy:
    """保存短期授权；持久设置仅表示确认方式，不能恢复已经结束的连续授权。"""

    def __init__(self) -> None:
        self.continuous_voice = False  # continuous_voice（录音窗口内分类连续审批偏好）。
        # 仅追踪正在等待设备就绪的请求，窗口或类别撤销后不保存失效记录。
        self._dispatches = WeakKeyDictionary()
        self._revoking = {}
        self.window_provider: Callable[[], Any | None] = lambda: None  # window_provider（权威录音窗口身份）。
        self.notified = set()  # 当前窗口已通知的申请。
        self.receipts: dict[str, tuple[int, str, str]] = {}
        self.unconfirmed_submissions: set[tuple[int, str, str]] = set()  # unconfirmed_submissions（原审批受理未知）：不同发言也不能自动重交。
        self.pending: dict[str, PendingApproval] = {}  # pending（当前执行的待决审批）。
        self._lease: Any | None = None  # _lease（当前窗口的临时连续授权）。
        self.leases: list[dict[str, str]] = []  # 仅消费插件租约投影，不据此自动批准任何请求。

    @property
    def continuous_active(self) -> bool:
        window = self.window_provider()
        if window is None or window != self._lease:
            self.revoke()
        return bool(self.leases)

    def configure(self, continuous_voice: bool) -> None:
        self.continuous_voice = continuous_voice

    def dispatch_guard(self, device_id: str, categories: set[str]) -> asyncio.Event:
        """返回本次派发及后续步骤共用的撤销信号，不颁发授权。"""
        signal = asyncio.Event()
        self._dispatches[signal] = device_id, frozenset(categories), None
        for device, category in self._revoking.values():
            if (device is None or device == device_id) and (category is None or category in categories):
                signal.set()
        return signal

    def privilege_dispatch(self, device_id):
        """从在途派发中查找按需宿主的回收任务，不能据此签发授权。"""
        for signal, (device, _, task) in self._dispatches.items():
            if task is not None and device == device_id:
                return signal
        return None

    def release_task(self, signal):
        return self._dispatches[signal][2]

    def forget_privilege(self, signal):
        entry = self._dispatches.pop(signal, None)
        if entry and entry[2] and not signal.is_set():
            entry[2].cancel()

    def release_on_stop(self, signal, release):
        device, categories, _ = self._dispatches[signal]

        async def finish():
            try:
                await signal.wait()
                result = await release()
                if (result is not None and result.status == "succeeded" and isinstance(result.result, dict)
                        and result.result.get("state") == "standard"):
                    self._dispatches.pop(signal, None)
                # 弱键表中的信号由未确认回执持有，直到状态复核或连接退役。
                return signal, result
            except asyncio.CancelledError:
                self._dispatches.pop(signal, None)
                raise

        self._dispatches[signal] = device, categories, asyncio.create_task(finish())

    def stop_dispatches(self, device_id=None, category=None, *, ending_activation=False) -> None:
        for signal, (device, categories, cleanup) in list(self._dispatches.items()):
            if ending_activation and cleanup and self._lease is not None and self.window_provider() == self._lease and any(
                    row["device_id"] == device and row["category"] == "administrator_access" for row in self.leases):
                continue
            if (device_id is None or device_id == device) and (category is None or category in categories):
                signal.set()

    @contextmanager
    def revoking(self, device_id=None, category=None):
        token = object()
        self._revoking[token] = device_id, category
        try:
            self.stop_dispatches(device_id, category)
            yield
        finally:
            self._revoking.pop(token, None)

    def revoke(self) -> None:
        for row in self.leases:
            if row["category"] == "administrator_access":
                self.stop_dispatches(row["device_id"], "administrator_access")
        self._lease = None
        self.leases = []

    def set_leases(self, value, *, expected_window=...) -> None:
        if (expected_window is not ... and expected_window != self.window_provider()) or not isinstance(value, list):
            return
        previous = self.leases
        self.leases = [dict(row) for row in value if isinstance(row, dict)
                       and set(row) == {"device_id", "category", "window_id"}
                       and all(isinstance(item, str) and item for item in row.values())]
        self._lease = self.window_provider() if self.leases else None
        for row in previous:
            if row["category"] == "administrator_access" and row not in self.leases:
                self.stop_dispatches(row["device_id"], "administrator_access")

    def clear_requests(self) -> None:
        self.pending.clear()
        self.notified.clear()
        self.receipts.clear()
        self.unconfirmed_submissions.clear()

    def remember_receipt(self, request: PendingApproval, decision: str) -> None:
        self.receipts[request.approval_id] = (request.run_seq, request.activation_id, decision)
        if len(self.receipts) > 128:
            self.receipts.pop(next(iter(self.receipts)))

    def schedule_voice_prompt(self) -> bool:
        window = self.window_provider()
        current = {(window, key) for key in self.pending} if window else set()
        changed = bool(current - self.notified)
        self.notified = current
        return changed

    def voice_context(self) -> dict | None:
        window = self.window_provider()
        if not window or not self.pending:
            return None
        rows = [r for r in self.pending.values() if r.spoken_operation]
        return {"window": window, "items": rows, "workbench_notice": len(self.pending) - len(rows),
                "continuous": self.continuous_voice and len(rows) == 1}
