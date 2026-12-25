"""Recovery signals and the thread-backed episode heartbeat clock."""
from __future__ import annotations

import math
import time
from dataclasses import dataclass
from threading import Event, Lock, Thread
from uuid import uuid4

@dataclass(frozen=True)
class RootRequest:
    """根委派在纠正和传输重试中沿用最初的会话代次与请求编号。"""
    epoch: int  # 会话代次
    request_id: str  # 原请求编号


@dataclass
class RecoverySignal:
    """One model-correctable protocol failure.

    A signal is consumed exactly once by the immediate recovery lane.  A
    failed recovery returns to the single scheduler; it must never create an
    independent retry/watchdog loop.  Later ordinary or forced windows may
    still re-evaluate the live episode under the bounded recovery rules.
    """

    code: str
    message: str
    source_request_id: str | None = None
    source_turn_id: str | None = None
    occurred_at: float = 0.0
    received_at: float = 0.0
    delivery_feedback: dict | None = None
    system_check_id: str | None = None
    owner_scope: str | None = None
    dispatch_context: dict | None = None
    shadow_information: dict | None = None
    secondary_context: dict | None = None  # 二等进度冻结快照，只供原请求的协议恢复使用。
    listening_context: dict | None = None  # 持续倾听状态及输入作用域的冻结快照。
    contract_feedback: dict | None = None  # contract_feedback（动作错误码与字段路径，不含模型正文）。
    error_id: str = ""
    consumed: bool = False
    queued_at_monotonic: float = 0.0
    response_scope: str | None = None  # response_scope（原请求诊断归属），不进入模型协议。
    shadow_observation: dict | None = None  # 原请求冻结的 DSH 临时进度；不进入历史或恢复提示正文。
    interaction_view: object | None = None  # 当前请求实际冻结的短号和目标
    proposal_target: dict | None = None  # 原语音请求实际展示的可答询问。
    logical_request_id: str | None = None  # logical_request_id（原逻辑请求）：纠正与传输重试共用预算。
    retained_speech_id: str | None = None  # retained_speech_id（已受理语音）：续作不得重播或修改。
    actions_locked: bool = False  # actions_locked（禁止重交动作）：执行边界之后的结果须查询原请求。
    root_request: RootRequest | None = None  # 根委派的原始身份。
    heartbeat_deferred: bool = False  # heartbeat_deferred（心跳后处理）：最后一次主动处理机会。
    heartbeat_after: float = 0.0  # heartbeat_after（最早心跳水位）：旧脉冲不能触发新纠正。
    input_owner: tuple | None = None  # input_owner（冻结输入归属）：新发言或精修使旧续作失效。

    def __post_init__(self):
        if not self.occurred_at:
            self.occurred_at = time.time()
        if not self.received_at:
            self.received_at = time.time()
        if not self.error_id:
            self.error_id = uuid4().hex
        if not self.queued_at_monotonic:
            self.queued_at_monotonic = time.monotonic()


@dataclass(frozen=True)
class HeartbeatPulse:
    """One absolute clock pulse delivered to the asyncio scheduler loop."""

    episode_generation: int
    sequence: int
    scheduled_at: float
    coalesced_count: int = 0


class EpisodeHeartbeatClock:
    """Maintain a fixed monotonic heartbeat without touching runtime state.

    The timer thread owns only its deadline, sequence, and one coalescing
    mailbox.  The callback always runs on the owning asyncio event loop.
    """

    def __init__(self, *, interval: float, first_deadline: float, episode_generation: int, loop, callback):
        self.interval = max(0.001, float(interval))
        self._first_deadline = first_deadline
        self.episode_generation = int(episode_generation)
        self.loop = loop
        self.callback = callback
        self._stop = Event()
        self._lock = Lock()
        self._pending: HeartbeatPulse | None = None
        self._callback_scheduled = False
        self._thread = Thread(
            target=self._run,
            name=f"agent-heartbeat-{self.episode_generation}",
            daemon=True,
        )

    @property
    def alive(self) -> bool:
        return self._thread.is_alive()

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def join(self, timeout: float = 1.0) -> None:
        if self._thread.is_alive():
            self._thread.join(timeout=timeout)

    def _run(self) -> None:
        deadline = self._first_deadline
        sequence = 0
        while True:
            remaining = max(0.0, deadline - time.monotonic())
            if self._stop.wait(remaining):
                return
            now = time.monotonic()
            periods = max(1, int(math.floor((now - deadline) / self.interval)) + 1)
            sequence += periods
            scheduled_at = deadline + (periods - 1) * self.interval
            pulse = HeartbeatPulse(
                episode_generation=self.episode_generation,
                sequence=sequence,
                scheduled_at=scheduled_at,
                coalesced_count=periods - 1,
            )
            should_schedule = False
            with self._lock:
                if self._pending is not None:
                    pulse = HeartbeatPulse(
                        episode_generation=pulse.episode_generation,
                        sequence=pulse.sequence,
                        scheduled_at=pulse.scheduled_at,
                        coalesced_count=(self._pending.coalesced_count
                                         + pulse.coalesced_count + 1),
                    )
                self._pending = pulse
                if not self._callback_scheduled:
                    self._callback_scheduled = True
                    should_schedule = True
            if should_schedule:
                try:
                    self.loop.call_soon_threadsafe(self._deliver)
                except RuntimeError:
                    return
            # Keep the absolute axis.  A suspended process may wake after many
            # deadlines; advance directly to the first future one.
            deadline += periods * self.interval

    def _deliver(self) -> None:
        with self._lock:
            pulse = self._pending
            self._pending = None
            self._callback_scheduled = False
        if pulse is not None and not self._stop.is_set():
            self.callback(pulse)
        should_schedule = False
        with self._lock:
            if self._pending is not None and not self._callback_scheduled and not self._stop.is_set():
                self._callback_scheduled = True
                should_schedule = True
        if should_schedule:
            self.loop.call_soon(self._deliver)
