"""In-memory device leases（内存中的设备连接与交互租约）。

此模块不执行认证、保存配置或操作设备。调用方必须先完成身份及能力检查。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from threading import RLock
from collections.abc import Callable


@dataclass(frozen=True)
class DeviceConnection:
    """DeviceConnection（设备连接）：连接或执行器重建后代次递增。"""

    device_id: str  # device_id（真实程序稳定编号）。
    connection_generation: int  # connection_generation（认证连接代次）。
    executor_generation: int  # executor_generation（设备执行器代次）。
    connected: bool  # connected（认证连接仍有效）。
    capabilities: tuple[str, ...] = ()  # capabilities（已认证设备能力编号）。
    name: str = field(default="", compare=False)  # name（设备显示名称）：与认证身份分离。


@dataclass(frozen=True)
class InteractionLease:
    """InteractionLease（交互租约）：只允许一个已连接设备提交主语音。"""

    device_id: str  # device_id（持有语音媒体许可的设备）。
    interaction_generation: int  # interaction_generation（语音许可代次）。
    connection_generation: int  # connection_generation（原认证连接代次）。
    executor_generation: int  # executor_generation（原执行器代次）。


@dataclass(frozen=True)
class Target:
    """Target（固定设备目标）：与设备名称和当前默认选择无关。"""
    core_session_id: str  # core_session_id（创建目标的核心运行编号）。
    device_id: str  # device_id（真实程序稳定编号）。
    connection_generation: int  # connection_generation（固定连接代次）。
    executor_generation: int  # executor_generation（固定执行器代次）。


class Devices:
    """Devices（设备层）：进程内串行化设备连接和手动切换。"""

    def __init__(self, changed: Callable[[], None] = lambda: None, *, server_id: str = "server",
                 server_name: str = "服务端", core_session_id: str = "", listening: Callable[[], bool] = lambda: True) -> None:
        self._validate_id(server_id)
        self.server_id = server_id  # server_id（服务程序的稳定编号）。
        self.server_name = server_name  # server_name（服务程序的既有显示名称）。
        self.core_session_id = core_session_id  # core_session_id（核心运行编号）。
        self._listening = listening  # _listening（读取核心实际监听状态，不复制状态机）。
        self._changed = changed
        self._lock = RLock()
        self._devices: dict[str, DeviceConnection] = {}
        self._interaction_generation = 0
        self._active: InteractionLease | None = None
        self._pending: InteractionLease | None = None


    def identity(self, device_id: str) -> str:
        """identity（解析服务端引用）：名称与发现地址不能用作身份。"""
        if device_id == "local":
            raise ValueError("设备标记无效，请使用 server（服务端）或设备编号。")
        return self.server_id if device_id == "server" else device_id

    def is_server(self, device_id: str | None) -> bool:
        """is_server（判断服务程序设备）：同一记录也可承担语音交互。"""
        return device_id in ("server", self.server_id)

    @property
    def server(self) -> DeviceConnection | None:
        """server（服务端记录）：直接引用设备表，不复制设备。"""
        return self.connection(self.server_id)

    @property
    def interaction(self) -> DeviceConnection | None:
        """interaction（实际监听设备）：待用媒体租约不表示已经监听。"""
        with self._lock:
            return self._devices.get(self._active.device_id) if self._active and self._listening() else None

    def list(self) -> tuple[DeviceConnection, ...]:
        """list（设备列表）：唯一设备表的不可变快照。"""
        return self.snapshot()

    def rename(self, device_id: str, name: str) -> None:
        """rename（更新显示名）：不改变连接、公钥或授权代次。"""
        from dataclasses import replace
        if not isinstance(name, str) or not name.strip() or len(name) > 32 or any(ord(c) < 32 for c in name):
            raise ValueError("设备名称必须为 1 至 32 个可见字符。")
        with self._lock:
            key = self.identity(device_id)
            current = self._devices.get(key)
            if current is None:
                raise ValueError("设备未登记。")
            self._devices[key] = replace(current, name=name.strip())
            self._changed()

    def resolve(self, device_id: str | None = None, *, purpose: str = "output", task_device: str | None = None) -> DeviceConnection:
        """resolve（统一选择）：显式目标、任务目标或交互设备/服务端默认。"""
        with self._lock:
            if device_id is not None:
                self._validate_id(device_id)
                key = self.identity(device_id)
            elif purpose == "server":
                key = self.server_id
            elif purpose == "task" and task_device is not None:
                key = self.identity(task_device)
            elif purpose in ("output", "capture", "task"):
                interaction = self.interaction
                key = interaction.device_id if interaction is not None else self.server_id
            else:
                raise ValueError("设备选择用途无效。")
            result = self._devices.get(key)
            if result is None or not result.connected:
                raise RuntimeError("目标设备未连接；原目标不会改投其他设备。")
            return result

    def bind(self, device_id: str | None = None, *, purpose: str = "output", task_device: str | None = None) -> Target:
        """bind（固定目标）：入队时冻结身份；后续阶段只校验，不重新选端。"""
        with self._lock:
            connection = self.resolve(device_id, purpose=purpose, task_device=task_device)
            return Target(self.core_session_id, connection.device_id, connection.connection_generation,
                          connection.executor_generation)

    def check(self, target: Target) -> DeviceConnection:
        """check（复核目标）：更名不影响已绑定操作，重连和核心切换使其失效。"""
        with self._lock:
            current = self._devices.get(target.device_id)
            if (target.core_session_id != self.core_session_id or current is None or not current.connected
                    or current.connection_generation != target.connection_generation
                    or current.executor_generation != target.executor_generation):
                raise RuntimeError("设备绑定已失效；操作不会改投其他设备。")
            return current

    def select(self, device_id: str, expected_generation: int) -> InteractionLease:
        """select（准备语音目标选择）：保留原先准备、确认和撤销事务。"""
        return self.prepare_switch(self.identity(device_id), expected_generation)

    @staticmethod
    def _validate_id(device_id: str) -> None:
        if not isinstance(device_id, str) or not device_id or len(device_id) > 128 or device_id != device_id.strip():
            raise ValueError("设备编号必须为 1 至 128 个非空字符，首尾不能有空白。")

    def connect(self, device_id: str, *, capabilities: tuple[str, ...] = (), name: str = "") -> DeviceConnection:
        """connect（连接）：重连撤销旧代次的交互授权，不自动接管。"""
        device_id = self.identity(device_id)
        self._validate_id(device_id)
        if (not isinstance(capabilities, tuple) or len(capabilities) > 32
                or any(not isinstance(value, str) or not value or len(value) > 64
                       or value != value.strip() or not value.isascii()
                       or not value[0].islower()
                       or any(not (char.islower() or char.isdigit() or char == "_") for char in value)
                       for value in capabilities)
                or len(set(capabilities)) != len(capabilities)):
            raise ValueError("设备能力必须为不重复的有限编号元组。")
        with self._lock:
            previous = self._devices.get(device_id)
            connection = DeviceConnection(device_id, previous.connection_generation + 1 if previous else 1,
                                          previous.executor_generation + 1 if previous else 1, True,
                                          tuple(sorted(capabilities)), name or (previous.name if previous else self.server_name if self.is_server(device_id) else device_id))
            self._devices[device_id] = connection
            self._invalidate_device(device_id)
            self._changed()
            return connection

    def disconnect(self, device_id: str, connection_generation: int) -> bool:
        """disconnect（断开）：迟到的旧连接关闭不能撤销新连接。"""
        device_id = self.identity(device_id)
        with self._lock:
            current = self._devices.get(device_id)
            if current is None or not current.connected or current.connection_generation != connection_generation:
                return False
            self._devices[device_id] = DeviceConnection(device_id, current.connection_generation,
                                                        current.executor_generation, False, current.capabilities, current.name)
            self._invalidate_device(device_id)
            self._changed()
            return True

    def restart_executor(self, device_id: str, connection_generation: int) -> DeviceConnection:
        """restart_executor（重建执行器）：旧观察和语音租约均失效。"""
        device_id = self.identity(device_id)
        with self._lock:
            current = self._devices.get(device_id)
            if current is None or not current.connected or current.connection_generation != connection_generation:
                raise ValueError("设备连接已失效。")
            current = DeviceConnection(device_id, current.connection_generation, current.executor_generation + 1,
                                       True, current.capabilities, current.name)
            self._devices[device_id] = current
            self._invalidate_device(device_id)
            self._changed()
            return current

    def _invalidate_device(self, device_id: str) -> None:
        if ((self._active is not None and self._active.device_id == device_id)
                or (self._pending is not None and self._pending.device_id == device_id)):
            self._interaction_generation += 1
            if self._active is not None and self._active.device_id == device_id:
                self._active = None
            if self._pending is not None and self._pending.device_id == device_id:
                self._pending = None

    @property
    def active(self) -> InteractionLease | None:
        with self._lock:
            return self._active

    @property
    def pending(self) -> InteractionLease | None:
        """pending（等待目标设备就绪的切换租约）：尚未授予语音输入。"""
        with self._lock:
            return self._pending

    def connection(self, device_id: str) -> DeviceConnection | None:
        """connection（连接快照）：供已授权的设备路由核对当前代次。"""
        with self._lock:
            return self._devices.get(self.identity(device_id))

    def snapshot(self) -> tuple[DeviceConnection, ...]:
        """snapshot（设备快照）：返回不可变连接信息，不暴露连接凭据。"""
        with self._lock:
            return tuple(self._devices[key] for key in sorted(self._devices))

    def snapshot_with_active(self) -> tuple[tuple[DeviceConnection, ...], InteractionLease | None]:
        """snapshot_with_active（设备与占用快照）：避免切换中读取互相矛盾的状态。"""
        with self._lock:
            return tuple(self._devices[key] for key in sorted(self._devices)), self._active

    def state_snapshot(self) -> tuple[tuple[DeviceConnection, ...], int, InteractionLease | None]:
        """state_snapshot（完整设备运行快照）：同一锁内读取设备、交互代次与活跃租约。"""
        with self._lock:
            return tuple(self._devices[key] for key in sorted(self._devices)), self._interaction_generation, self._active

    def interaction_snapshot(self) -> tuple[int, InteractionLease | None]:
        """interaction_snapshot（交互快照）：代次与占用属于同一时刻。"""
        with self._lock:
            return self._interaction_generation, self._active

    @property
    def generation(self) -> int:
        with self._lock:
            return self._interaction_generation

    def prepare_switch(self, device_id: str, expected_generation: int) -> InteractionLease:
        """prepare_switch（准备切换）：撤销旧输入，等待调用方结算与设备就绪。"""
        with self._lock:
            if expected_generation != self._interaction_generation:
                raise ValueError("交互设备状态已变化，请重新选择。")
            if self._pending is not None:
                raise ValueError("另一个交互设备切换尚未完成。")
            device_id = self.identity(device_id)
            target = self._devices.get(device_id)
            if target is None or not target.connected:
                raise ValueError("目标设备未连接。")
            self._interaction_generation += 1
            self._active = None
            self._pending = InteractionLease(device_id, self._interaction_generation,
                                             target.connection_generation, target.executor_generation)
            self._changed()
            return self._pending

    def commit_switch(self, lease: InteractionLease) -> bool:
        """commit_switch（确认切换）：只接受当前准备事务和原设备代次。"""
        with self._lock:
            if self._pending != lease:
                return False
            current = self._devices.get(lease.device_id)
            if (current is None or not current.connected
                    or current.connection_generation != lease.connection_generation
                    or current.executor_generation != lease.executor_generation):
                return False
            self._active, self._pending = lease, None
            self._changed()
            return True

    def abort_switch(self, lease: InteractionLease) -> bool:
        """abort_switch（取消切换）：不自动恢复已撤销的旧占用权。"""
        with self._lock:
            if self._pending != lease:
                return False
            self._pending = None
            self._interaction_generation += 1
            self._changed()
            return True

    def accepts(self, lease: InteractionLease) -> bool:
        """accepts（接纳输入）：只接受当前交互租约。"""
        with self._lock:
            return self._active is not None and self._active == lease
