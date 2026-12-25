"""运行时接入：当前交互客户端选路、周期切换及主语音请求冻结。"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from contextlib import nullcontext
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from .coordinator import ObservationCycle
from .structure import StructureChannel, StructureTransport, validate_scope
from .transport import NativeObservationTransport, RemoteObservationTransport
from .clock import ObservationClock
from .archive import ObservationArchive, timestamp
from .storage import ObservationStorage
from .settings import ScreenObservationConfig
from .stream import ObservationStreamHub
from ..session.secondary_mailbox import SecondaryMailbox
from .worker import ObservationControlError, ObservationWorker
from .queries import adjusted_regions, independent, validate_watch_regions

logger = logging.getLogger(__name__)


class ScreenObservationService:
    def __init__(self, owner, root: Path):
        self.owner, self.root = owner, root
        self.cycle = None
        self.target = None
        self._bound_device = None  # 委派确认的原执行设备，不随语音交互设备迁移。
        self.task = None
        self.error = None
        self._generation = 0
        self._selection_revision = 0  # 后发的目标选择优先，包括再次选择当前目标。
        self._closing = set()
        self._retry_at = 0.
        self._failures = 0
        self._external = {}
        self._external_keys = {}
        self._lease_reaper = None
        self._region = None
        self._watch_regions = []  # 局部跟踪的任务配置，确认水位独立于设备支持情况。
        self._delegated_regions = []  # 根委派原始范围，观察代理的缩框不改变此范围。
        self._applied_watch_regions = []
        self._watch_regions_error = None
        self._monitor_id = None
        self._window = None  # 当前观察周期绑定的窗口身份，来源为执行层。
        self._requested_episode_id = None  # _requested_episode_id（模型主动开启持续观察的语音周期，不持久化）。
        self._attention_points = {}  # _attention_points（按名称管理的多个关注目标及时间参照）。
        self._baseline = None  # 当前观察段首张就绪拼图，不等待字幕。
        self._ready_points = None
        self._recalls = {}  # _recalls（仅等待下一次请求消费的召回材料）。
        self._recall_revisions = {}
        self._request_view = None  # _request_view（本次冻结图片视图，不进入累计历史）。
        self._archive = None  # _archive（持续语音回合共用的成品库）。
        self._archive_context = None
        self._retained = {}  # _retained（已结束采集但尚可消费的观察段）。
        self._voice_session_id = None
        self._retired_archives = set()
        self._audio_delivered = {}  # 已交付图片到冻结字幕版本，用于迟到字幕随原图补交。
        self._audio_delivered_subtitles = {}  # 实际已交付的字幕身份，防止后台初次快照重复补交。
        self._subtitle_pending = {}  # 超出当前图片预算的补交继续等待普通请求。
        self._maintenance = None
        self._reference_images = {}
        self._reference_revision = 0
        self._reference_task = None
        self.streams = ObservationStreamHub()
        self.ready_materials = SecondaryMailbox()  # 就绪材料槽：周期仅发布拼图的版本水位。
        self.worker = ObservationWorker(self)
        self._structure_seed = None
        self.structure_scope = None  # 仅保留经原生观察确认的控件范围，不对模型投影内部标识。
        self.capture_structure = False  # 仅对显式委派窗口开启结构通道
        self.capture_images = True  # 关闭时不打开图像捕获源
        self._overflow_cycle = None
        self._refilling = None
        self.pending_transcripts = {}  # 独立程序音就绪材料，按采集段和通道序号去重
        self.transcript_through = 0  # 当前采集段最后消费的语句
        self._audio_requested = self.audio_available  # 委派内最后一次选择，不因双路开关扩大范围。
        self.capture_audio = self._audio_requested
        self._audio_change = None
        self._last_audio_available = self.audio_available
        self.allowed_channels = {"capture_audio": self.capture_audio, "capture_images": True, "capture_structure": False}  # 根委派范围
        self.capture_revision = 0  # 任务内的采集配置版本
        self.task_id = "1"  # 会话内观察槽位编号，第一槽为默认目标。
        self._slots = {}
        self._pool = self
        self._agent_lock = asyncio.Lock()
        self._shared_storage = None
        self._control_lock = asyncio.Lock()
        self._user_paused = False  # 用户暂停绑定槽位，采集段换代和更新委派不得隐式恢复。
        self._control_receipts = {}

    @property
    def enabled(self):
        """enabled（功能授权）：设置只允许模型使用，不代表已经开始采集。"""
        return bool(getattr(getattr(getattr(self.owner, 'config', None), 'screen_observation', None), 'enabled', False))

    @property
    def audio_available(self):
        """双路配置由设置事务核验通过后发布，识别进程另行核验模型就绪状态。"""
        settings = getattr(getattr(self.owner, "config", None), "audio_enhancements", None)
        client = getattr(self.owner, "asr", None) or getattr(getattr(self.owner, "controller", None), "asr", None)
        return bool(getattr(settings, "dual_pass", False) and getattr(client, "offline_ready", False) is True)

    def refresh_audio(self):
        """在现有采集控制锁内串行交接，设置提交不等待设备或模型回执。"""
        for slot in (self, *self._slots.values()):
            slot._last_audio_available = slot.audio_available
            if not slot.audio_available:
                slot.pending_transcripts.clear()
                slot._overflow_cycle = None
                for cycle in slot._cycles():
                    if cycle.audio is not None and not cycle.audio.closed:
                        cycle.audio.invalidate()
                        closing = asyncio.create_task(cycle.audio.close())
                        slot._closing.add(closing)
                        closing.add_done_callback(slot._closed)
            if slot._requested_episode_id is None:
                continue
            if slot.capture_audio == (slot._audio_requested and slot.audio_available):
                continue
            if slot._audio_change is None or slot._audio_change.done():
                slot._audio_change = asyncio.create_task(slot._switch_audio(slot._selection_revision))
                slot._closing.add(slot._audio_change)
                slot._audio_change.add_done_callback(slot._closed)

    async def _switch_audio(self, selection_revision):
        async with self._control_lock:
            episode = self.worker.episode or getattr(getattr(self.owner, "controller", None), "episode", None)
            if (not episode or self._requested_episode_id != episode.episode_id
                    or selection_revision != self._selection_revision):
                self._audio_change = None
                return
            worker = self.worker
            try:
                if not self.capture_images and not self.capture_structure:
                    worker.target_lost("双路精修已关闭，纯程序音观察已结束。重新开启后请重新委派。")
                    await self.control(episode, "stop")
                    worker.invalidate()
                    return
                worker.changing = True
                if worker.task and not worker.task.done():
                    worker.task.cancel()
                await self._retain_capture()
                if self._requested_episode_id != episode.episode_id or episode.closed or episode.input_scope_closed:
                    return
                self.capture_audio = self._audio_requested and self.audio_available
                self.capture_revision += 1
                self.tick(episode)
            except Exception:
                logger.exception("双路切换时观察采集段交接失败")
                worker.changing = False
                worker.target_lost("双路切换时无法交接观察采集段")
                self._invalidate_target()
            finally:
                worker.changing = False
                self._audio_change = None

    def task_service(self, task_id=None, *, create=False):
        """在同一会话中分配独立的采集、检查点和推理水位，共用存储与认证通道。"""
        if task_id is None or task_id == "1":
            if create:
                self._check_capacity("1")
            return self
        if not isinstance(task_id, str) or task_id not in tuple(map(str, range(2, 9))):
            raise ValueError("观察任务编号须为 1 至 8 的数字字符串")
        if create:
            self._check_capacity(task_id)
        if task_id not in self._slots:
            if not create:
                raise ValueError("指定观察任务尚未建立")
            slot = ScreenObservationService(self.owner, self.root)
            slot.task_id, slot._pool, slot.streams = task_id, self, self.streams
            self._slots[task_id] = slot
        return self._slots[task_id]

    def _check_capacity(self, task_id):
        active = {slot.task_id for slot in (self, *self._slots.values()) if slot._requested_episode_id is not None}
        if task_id not in active and len(active) >= getattr(self.owner.config.screen_observation, "max_targets", 4):
            raise ObservationControlError("CAPACITY", "观察任务超出当前并行上限")

    def material_service(self, payload):
        """按冻结请求、租约或归档身份路由。未知身份交给原有校验拒绝。"""
        request = payload.get("worker_request_id") or payload.get("worker_history_request_id")
        token = payload.get("lease_id")
        cycle = payload.get("cycle_id")
        for slot in self._slots.values():
            if request:
                if slot.worker.frozen and (slot.worker.frozen[0] == request or request in slot.worker.wakeup.versions):
                    return slot
            elif isinstance(token, str) and token in slot._external:
                return slot
            elif cycle and slot._archive and slot._archive.cycle_id == cycle:
                return slot
        return self

    async def delegate(self, episode, operation, *, assignment=None, restart=False, request_id=None,
                       recovery_used=False, lookup_only=False, **selection):
        """根代理唯一委派入口。切换期间不接纳旧推理结果。"""
        async with self._control_lock:
            if request_id is not None and request_id in self._control_receipts:
                original, result = self._control_receipts[request_id]
                if original != (operation, assignment, restart, selection):
                    raise ValueError("重复观察委派的内容不一致")
                return deepcopy(result)
            if lookup_only:
                raise ObservationControlError("OUTCOME_UNKNOWN", "原观察请求没有可确认回执，禁止重复派发")
            result = await self._delegate(episode, operation, assignment, restart, selection, recovery_used)
            if request_id is not None:
                self._control_receipts[request_id] = ((operation, assignment, restart, selection), deepcopy(result))
                if len(self._control_receipts) > 64:
                    del self._control_receipts[next(iter(self._control_receipts))]
            return result

    async def _delegate(self, episode, operation, assignment, restart, selection, recovery_used):
        selection = dict(selection)
        if "watch_regions" in selection:
            if operation not in ("start", "update"):
                raise ValueError("局部跟踪列表仅用于启动或更新观察")
            selection["watch_regions"] = validate_watch_regions(selection["watch_regions"])
        elif restart or operation == "start" and not self.worker.session_id:
            selection["watch_regions"] = []
        worker_id = selection.pop("worker_id", None)
        if worker_id is not None and (operation != "start" or restart):
            raise ValueError("仅新委派可指定复用观察代理，不能同时要求重建")
        if operation == "status":
            return self.status()
        if operation == "stop":
            try:
                await self.worker.end()
            finally:
                await self.control(episode, "stop")
            return self.status()
        if operation not in ("start", "update"):
            raise ValueError("观察委派操作无效")
        if operation == "update" and self._requested_episode_id != episode.episode_id:
            raise ValueError("没有活动目标，重新引导须明确选择目标")
        self.worker.validate(assignment)

        def related_agent():
            for slot in (self._pool, *self._pool._slots.values()):
                peer = slot.worker
                if peer.episode is not episode or not peer.assignment:
                    continue
                if worker_id is not None:
                    if peer.session_id == worker_id:
                        return peer.group
                elif peer is not self.worker and peer.assignment["focus"].strip() == assignment["focus"].strip():
                    return peer.group
            if worker_id is not None:
                raise ObservationControlError("STALE_WORKER", "指定观察代理不属于当前活跃委派")

        selected = related_agent() if worker_id is not None else None
        boundary = self.worker.boundary
        def require_owner():
            if (episode.closed or episode.input_scope_closed or self.worker.boundary != boundary
                    or self._requested_episode_id != episode.episode_id):
                raise RuntimeError("观察委派已失效")

        self.worker.changing = True
        try:
            previous = self.cycle
            new_task = restart or self._requested_episode_id != episode.episode_id or not self.worker.session_id
            previous_target = (self._bound_device, self._window, self._region, self._monitor_id)
            await self.control(episode, "start", **selection)
            if restart and previous is not None and previous is self.cycle:
                await self._retain_capture()
                self.tick(episode)
            resume = self.worker.outcome == "blocked" and self.worker.episode is episode and not restart
            rebind = (restart or (previous is not self.cycle and not resume) or not self.worker.session_id
                      or selected is not None and selected is not self.worker.group)
            # 同时发起的同一重点只创建一个宿主会话。已有任务修订不占用分配锁。
            async with self._pool._agent_lock if rebind else nullcontext():
                require_owner()
                if rebind:
                    group = None if restart else selected or related_agent()
                    if group is None or group is not self.worker.group:
                        await self.worker.open(episode, group=group, recovery_used=recovery_used)
                        require_owner()
                changed_target = previous_target != (self._bound_device, self._window, self._region, self._monitor_id)
                instance = uuid4().hex if new_task or changed_target else self.worker.task_instance_id
                await self.worker.sync_assignment(assignment, instance)
                require_owner()
                if previous is not self.cycle:
                    self.worker.history_target = uuid4().hex
                self.worker.task_instance_id = instance
                self.worker.assign(assignment)
            return self.status()
        except Exception as error:
            # 同目标明确拒绝时原方向继续有效。修订传输中断时双方水位未知，停止原绑定。
            if self.worker.boundary == boundary and (not self.worker.assignment or previous is not self.cycle
                    or getattr(error, "transport", False)):
                try:
                    await self.worker.end()
                finally:
                    await self.control(episode, "stop")
            raise
        finally:
            self.worker.changing = False

    async def control(self, episode, operation, *, target=None, window=None, route=None, region=None, monitor_id=None, device_id=None, capture_audio=None, capture_images=None, capture_structure=None, structure_scope=None, structure_seed=None, watch_regions=None):
        """采集端的目标选择、暂停恢复和权限核对。"""
        current_id = getattr(getattr(self.owner, 'conversation', None), 'conversation_id', episode.episode_id)
        if current_id != episode.episode_id:
            raise ObservationControlError('SESSION_MISMATCH', '持续观察控制不属于当前正在运行的语音会话')
        if structure_scope is not None:
            if operation != "start" or window is None or capture_structure is not True:
                raise ValueError("局部结构需要已委派的窗口和结构通道")
            structure_scope = validate_scope(structure_scope)
        if operation in ('status', 'stop'):
            if any(item is not None for item in (target, window, route, region, monitor_id, device_id)):
                raise ValueError("状态与停止作用于当前周期，无需观察目标")
            cycle = self.active_cycle()
            requested_id = self._requested_episode_id
            if ((cycle is not None and getattr(cycle, 'voice_session_id', None) != episode.episode_id)
                    or (requested_id is not None and requested_id != episode.episode_id)):
                raise RuntimeError('持续观察控制不属于当前观察周期的语音会话')
        if operation == 'status':
            return self.status()
        if operation == 'stop':
            if self.worker.assignment:
                self.worker._revoke_display()
            self._user_paused = False
            self._requested_episode_id = None
            self._clear_watch_regions()
            await self._retain_capture()
            return self.status()
        if operation != 'start':
            raise ValueError('持续观察控制仅支持start（开启）、stop（退出）或status（状态）')
        if not self.enabled:
            raise ObservationControlError('DISABLED', '持续观察功能已在设置中关闭，模型不能自行授权开启')
        if (episode.closed or episode.input_scope_closed or not episode.episode_id
                or not self.owner.state.listening or self.owner.state.input_owner != 'asr'):
            raise ObservationControlError('SESSION_MISMATCH', '仅能在当前已唤醒的语音运行周期中开启持续观察')
        registry = self.owner.devices
        selecting = window is not None or target is not None
        if capture_audio is not None and (type(capture_audio) is not bool or not selecting):
            raise ValueError("程序音设置只能在选择观察目标时传入布尔值")
        if capture_images is not None and (type(capture_images) is not bool or not selecting):
            raise ValueError("图片设置只能在选择观察目标时传入布尔值")
        desired_images = capture_images if capture_images is not None else True if selecting else self.capture_images
        if watch_regions is not None:
            watch_regions = validate_watch_regions(watch_regions)
            if independent(watch_regions) and (region if selecting else self._region) is not None:
                raise ValueError("独立观察区域直接使用来源坐标，不能叠加主选区")
            if watch_regions and not desired_images:
                raise ValueError("局部跟踪需要已开启的图片采集")
        if capture_structure is not None and (type(capture_structure) is not bool or not selecting):
            raise ValueError("结构设置只能在选择观察目标时传入布尔值")
        structure = bool(capture_structure) if selecting else self.capture_structure
        if structure and (window is None and selecting or region is not None or monitor_id is not None):
            raise ValueError("控件结构需要明确的完整窗口委派")
        if not desired_images and (not structure and capture_audio is False or region is not None or monitor_id is not None):
            raise ValueError("至少开启一种采集通道，关闭图片时不能指定图片范围")
        requested_audio = self._audio_requested
        if selecting:
            requested_audio = self.audio_available and capture_audio is not False
        desired_audio = requested_audio and self.audio_available
        if not (desired_images or structure or desired_audio):
            raise ValueError("程序音需要已就绪的双路精修，未启动纯音频观察")
        source = route.get("device_id") if isinstance(route, dict) else None
        if source is not None and device_id is not None and registry.identity(source) != registry.identity(device_id):
            raise ObservationControlError("STALE_TARGET", "设备编号与观察窗口不一致")
        explicit = device_id if device_id is not None else source
        bound = self._bound_device if not selecting else None
        if explicit is not None:
            bound = registry.bind(explicit, purpose="capture")
        if bound is not None:
            lease, connection = bound, registry.check(bound)
        else:
            _, lease = registry.interaction_snapshot()
            connection = registry.connection(lease.device_id) if lease else None
        if connection is None or not connection.connected:
            raise RuntimeError('当前交互客户端尚未连接，无法开启持续观察')
        if desired_images and not self.worker.changing and getattr(episode.provider, 'capabilities', {}).get('images') not in {'files', 'inline'}:
            raise RuntimeError('当前模型不支持图片附件观察')
        if region is not None:
            from .queries import validate_region
            region = validate_region(region)
            if window is None and target is None:
                raise ValueError("选区必须绑定到整屏或指定窗口")
        if monitor_id is not None and (target != "desktop" or not isinstance(monitor_id, str)
                                       or not 0 < len(monitor_id) <= 128):
            raise ValueError("显示器标识仅用于绑定整屏目标")
        self._selection_revision += 1
        if target is not None:
            if not isinstance(target, str) or not target.strip() or len(target) > 512 or window is not None or route is not None:
                raise ValueError("观察目标应为 desktop（整屏）或执行层可唯一识别的窗口标题")
            if target != 'desktop':
                # 主语音没有后台代理的短引用表。通过同一设备执行层解析完整标题，重名时不猜。
                generation, revision = self._generation, self._selection_revision
                from ..devices.window_observation import resolve_window_title
                window = await resolve_window_title(self.owner.execute_device_task, connection, target)
                if (self._generation != generation or self._selection_revision != revision
                        or getattr(getattr(self.owner, 'conversation', None), 'conversation_id', episode.episode_id) != episode.episode_id
                        or (bound is None and self.owner.devices.interaction_snapshot()[1] != lease)
                        or self.owner.devices.connection(lease.device_id) != connection
                        or episode.closed or episode.input_scope_closed or not self.enabled):
                    raise RuntimeError("解析窗口期间观察周期或设备已变化")
                route = {"device_id": lease.device_id, "connection_generation": connection.connection_generation,
                         "executor_generation": connection.executor_generation}
        if window is not None:
            if bound is None:
                bound = registry.bind(connection.device_id, purpose="capture")
                if registry.check(bound) != connection:
                    raise ObservationControlError("STALE_TARGET", "窗口设备连接已变化")
            if (not isinstance(window, dict) or set(window) != {"window_id", "process_id", "class_name"}
                    or any(type(window[key]) is not int or not 0 < window[key] <= limit
                           for key, limit in (("window_id", 2**53 - 1), ("process_id", 2**32 - 1)))
                    or not isinstance(window["class_name"], str) or not 0 < len(window["class_name"]) <= 160):
                raise ValueError("指定窗口身份无效，请重新通过执行层观察")
            if (not isinstance(route, dict) or self.owner.devices.identity(route.get("device_id")) != lease.device_id
                    or any(type(route.get(k)) is not int or route[k] != getattr(connection, k)
                           for k in ("connection_generation", "executor_generation"))):
                raise ObservationControlError("STALE_TARGET", "所选窗口不属于指定设备或连接已变化")
        changed_target = (self._requested_episode_id != episode.episode_id
                          or selecting and (self._bound_device, self._window, self._region, self._monitor_id)
                          != (bound, window, region, monitor_id))
        if self._voice_session_id not in (None, episode.episode_id):
            self.invalidate()
        elif ((window is not None or target == 'desktop')
                and (self._bound_device, self._window, self._region, self._monitor_id, self.capture_audio, self.capture_images, self.capture_structure, self.structure_scope) != (bound, window, region, monitor_id, desired_audio, desired_images, structure, structure_scope)):
            await self._retain_capture()
        if bound is not None:
            registry.check(bound)
        # 目标解析及原采集段回收可能让出事件循环。在此检查并登记，无异步间隙。
        self._pool._check_capacity(self.task_id)
        if not selecting and self._requested_episode_id is None:
            self.capture_audio = self._audio_requested = self.audio_available
            self.allowed_channels["capture_audio"] = self.capture_audio
        if window is not None or target == "desktop":
            if self.cycle is None:
                self.capture_revision += 1
            self.capture_structure = structure
            self.structure_scope = structure_scope
            self._structure_seed = structure_seed
            self.capture_images = desired_images
            self._audio_requested = requested_audio
            self.capture_audio = desired_audio
            self.allowed_channels = {"capture_audio": requested_audio, "capture_images": desired_images, "capture_structure": structure}
            self._bound_device = bound
            self._window = dict(window) if window else None
            self._region, self._monitor_id = region, monitor_id
        if changed_target or not self.capture_images:
            self._clear_watch_regions()
        if watch_regions is not None:
            self._delegated_regions = deepcopy(watch_regions)
            await self._set_watch_regions(watch_regions)
        self._requested_episode_id = episode.episode_id
        if self.cycle is None and (self.task is None or self.task.done()):
            self._retry_at = 0.  # 显式开启可立即重试；自动心跳仍遵守失败退避。
        self.tick(episode)
        # 启动认证、时钟准备留在既有后台任务；正式回执如实返回 starting。
        if (not self._user_paused and self.cycle is not None and not self.cycle.closed
                and self.cycle.state.get('state') == 'paused'):
            await self.cycle.resume()
        return self.status()

    def _clear_watch_regions(self):
        self._delegated_regions = []
        self._watch_regions = []
        self._applied_watch_regions = []
        self._watch_regions_error = None

    def watch_regions_status(self):
        # 首帧前设备只能确认收到了请求。后续状态须对应同一份目标列表，
        # 避免旧帧回执覆盖热调整，也允许窗口缩放后恢复暂时不可用的框。
        state = getattr(self.cycle, "state", {})
        if (state.get("watch_regions_requested") == self._watch_regions and "watch_regions" in state
                and (state.get("watch_regions") != self._applied_watch_regions or self._watch_regions_error)):
            self._confirm_watch_regions(self._watch_regions, state)
        details = {}
        if independent(self._watch_regions) and state.get("watch_regions_requested") == self._watch_regions:
            details = {key: deepcopy(state[key]) for key in ("watch_region_details", "watch_region_status")
                       if key in state}
        # 旧委派的附加框相对主裁片定位。所有投影（含后续心跳和调整回执）
        # 都需要原裁片几何，才能一致地换算为来源坐标。
        return {"watch_regions": deepcopy(self._applied_watch_regions), **details,
                **({"region": dict(self._region)} if self._region is not None else {}),
                **({"watch_regions_error": self._watch_regions_error} if self._watch_regions_error else {})}

    def _confirm_watch_regions(self, requested, state):
        if "watch_regions" in state:
            try:
                applied = validate_watch_regions(state["watch_regions"])
                self._applied_watch_regions = applied
                if applied == requested:
                    self._watch_regions_error = None
                    return True
            except ValueError:
                pass
        self._watch_regions_error = str(state.get("watch_regions_error") or "设备未确认局部跟踪列表，原图片采集继续运行。")[:240]
        return False

    async def _apply_watch_regions(self, cycle, requested):
        token = self._generation
        try:
            state = await cycle.transport.request("watch_regions", watch_regions=deepcopy(requested))
        except (OSError, RuntimeError, ValueError, TimeoutError) as error:
            if token == self._generation and cycle is self.cycle and requested == self._watch_regions:
                self._watch_regions_error = "局部跟踪调整未获设备确认：" + str(error)[:180]
            return False
        if token != self._generation or cycle is not self.cycle or requested != self._watch_regions:
            return False
        if self._confirm_watch_regions(requested, state):
            cycle.state.update(watch_regions=deepcopy(requested), watch_regions_requested=deepcopy(requested))
            for key in ("watch_region_details", "watch_region_status"):
                if key in state:
                    cycle.state[key] = deepcopy(state[key])
                else:
                    cycle.state.pop(key, None)
            return True
        return False

    async def _set_watch_regions(self, requested):
        self._watch_regions = deepcopy(requested)
        if self.cycle is None or self.cycle.closed:
            self._applied_watch_regions = []
            self._watch_regions_error = "等待设备确认局部跟踪列表。" if requested else None
            return not requested
        if requested == self._applied_watch_regions and not self._watch_regions_error:
            return True
        if await self._apply_watch_regions(self.cycle, requested):
            self.capture_revision += 1
            return True
        return False

    def _capture_target(self):
        registry = self.owner.devices
        if self._bound_device is not None:
            try:
                return self._bound_device, registry.check(self._bound_device)
            except RuntimeError:
                return self._bound_device, None
        _, lease = registry.interaction_snapshot()
        return lease, registry.connection(lease.device_id) if lease else None

    def tick(self, episode):
        """沿用主心跳；只排队设备控制任务，永不创建主模型请求。"""
        archive = self._current_archive()
        if archive is not None and (self._maintenance is None or self._maintenance.done()):
            self._maintenance = asyncio.create_task(self._maintain_storage(archive))
        if (not self.enabled or episode.closed or episode.input_scope_closed or not episode.episode_id
                or not self.owner.state.listening or self.owner.state.input_owner != "asr"):
            self.invalidate()
            return
        if self is self._pool and self.audio_available != self._last_audio_available and not getattr(self.owner, "_switching_dual", False):
            self.refresh_audio()
        for slot in tuple(self._slots.values()):
            slot.tick(episode)
        if (self.cycle and self._overflow_cycle is self.cycle and len(self.pending_transcripts) < 128
                and (self._refilling is None or self._refilling.done())):
            self._refilling = asyncio.create_task(self._refill_transcripts(self.cycle))
            self._closing.add(self._refilling)
            self._refilling.add_done_callback(self._closed)
        if self._audio_change and not self._audio_change.done() and self._audio_change is not asyncio.current_task():
            return
        self.worker.tick(episode)
        for retained in self._retained.values():
            if retained.audio is not None:
                retained.audio.schedule()
        if self._requested_episode_id != episode.episode_id:
            # 同一回合停止时请求已撤下，采集段仍由停止过程持有。心跳不能撤销其回执与归档。
            if self._requested_episode_id is not None or self._voice_session_id not in (None, episode.episode_id):
                self.invalidate()
            return
        if self._user_paused:
            return
        lease, connection = self._capture_target()
        target = (lease, connection)
        if lease is None or connection is None or not connection.connected:
            self.check_target()
            self._requested_episode_id = None
            return
        if self.target != target:
            if self.target is not None:
                self.check_target()
                return
            self._generation += 1
            self.target = target
            token = self._generation
            self.task = asyncio.create_task(self._start(target, token, episode))
            self.task.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        elif self.cycle is not None and not self.cycle.closed:
            self.cycle.schedule_poll()
            if getattr(self.cycle, "structure", None):
                self.cycle.structure.schedule(self.cycle)
        elif (self.task is None or self.task.done()) and time.monotonic() >= self._retry_at:
            self.task = asyncio.create_task(self._start(target, self._generation, episode))
            self.task.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)

    async def _start(self, target, token, episode):
        lease, connection = target
        cycle = archive = None
        provider = episode.provider
        try:
            if self.capture_images and not (self.worker.managed or self.worker.changing) and getattr(provider, "capabilities", {}).get("images") not in {"files", "inline"}:
                raise RuntimeError("当前模型不支持图片附件观察")
            self.root.mkdir(parents=True, exist_ok=True)
            if self._archive is None:
                config = getattr(getattr(self.owner, "config", None), "screen_observation", None)
                defaults = ScreenObservationConfig()
                storage = self._pool._shared_storage
                if storage is None or storage.closed:
                    storage = ObservationStorage(self.root,
                        memory_seconds=getattr(config, "memory_window_seconds", defaults.memory_window_seconds),
                        memory_bytes=getattr(config, "memory_limit_mib", defaults.memory_limit_mib) * 1024 ** 2,
                        capacity_bytes=getattr(config, "archive_limit_mib", defaults.archive_limit_mib) * 1024 ** 2)
                    self._pool._shared_storage = storage
                self._archive = ObservationArchive(self.root, uuid4().hex,
                    capacity_bytes=storage.capacity_bytes, storage=storage)
                self._voice_session_id = episode.episode_id
                self._archive_context = (episode.ledger, provider)
            archive = self._archive
            options = {"window": dict(self._window)} if self._window is not None else {}
            if not self.capture_images:
                options["capture_images"] = False
            if not self.capture_audio:
                options["capture_audio"] = False
            if self._region is not None:
                options["region"] = dict(self._region)
            if self._monitor_id is not None:
                options["monitor_id"] = self._monitor_id
            requested_regions = deepcopy(self._watch_regions) if self.capture_images else []
            if requested_regions:
                options["watch_regions"] = requested_regions
            media = self.capture_images or self.capture_audio
            channel = StructureChannel(self.owner.device_router.read_transient, connection, self._window,
                                       self.capture_revision, self.structure_scope, has_media=media, seed=self._structure_seed) if self.capture_structure else None
            self._structure_seed = None
            if not media:
                transport = StructureTransport(channel)
            elif self.owner.devices.is_server(lease.device_id):
                host = os.environ.get("ASONAI_PROCESS_HOST")
                if not host:
                    raise RuntimeError("本机持续观察需要原生Windows客户端宿主")
                transport = NativeObservationTransport(Path(host), self.root, **options)
            else:
                if "screen_capture" not in connection.capabilities:
                    raise RuntimeError("当前客户端不支持屏幕观察")
                transport = RemoteObservationTransport(self.owner.device_router,
                    self.streams, self.owner.devices,
                    lease.device_id, connection, lease=None if self._bound_device is not None else lease, **options)
            cycle = ObservationCycle(self.root, transport, self.ready_materials,
                device_id=lease.device_id,
                clock=ObservationClock() if media else None,
                archive=archive, capacity_bytes=archive.capacity_bytes,
                audio_admission=self._audio_admission if self.capture_audio else None,
                on_transcript=self._transcript_ready,
                on_major=self.worker.major,
                on_expire=None)
            cycle.structure = channel
            cycle.reference_delivery = bool(self.worker.managed or self.worker.changing)
            cycle.capture_revision = self.capture_revision
            cycle.voice_session_id = episode.episode_id
            cycle.on_ready = self._capture_ready
            begin = getattr(provider, "begin_observation_cycle", None)
            if self.capture_images and callable(begin):
                await asyncio.to_thread(begin, archive.cycle_id)
            # 目录准备移出事件循环后，迟到完成不能重新激活已关闭的周期。
            if token != self._generation or self._archive is not archive:
                if callable(getattr(provider, "retire_observation_cycle", None)):
                    provider.retire_observation_cycle(archive.cycle_id)
                await cycle.close()
                return
            await cycle.start()
            if token != self._generation or episode.closed or episode.input_scope_closed:
                await cycle.close()
                return
            self.cycle = cycle
            if requested_regions or "watch_regions" in cycle.state:
                self._confirm_watch_regions(requested_regions, cycle.state)
            if requested_regions != self._watch_regions and self.capture_images:
                # 启动握手期间的同目标修订仍通过当前原生周期热更新。
                await self._apply_watch_regions(cycle, self._watch_regions)
            if token != self._generation or cycle is not self.cycle:
                return
            if channel:
                channel.schedule(cycle)
            for batch in cycle.pending_batches():
                if batch['received_ack']:
                    self._capture_ready(cycle, batch)
                    break
            self.error = None
            self._failures = 0
        except BaseException as error:
            if cycle is not None:
                await cycle.close()
            if self.cycle is None and not self._retained and archive is not None and self._archive is archive:
                if self._archive_context is not None:
                    self._expire(self._archive.cycle_id, *self._archive_context)
                await asyncio.to_thread(archive.close)
                if self._archive is archive:
                    self._archive = None
                    self._archive_context = None
            if isinstance(error, asyncio.CancelledError):
                raise
            if token == self._generation:
                self.error = str(error)[:240]
                self._failures = min(self._failures + 1, 6)
                self._retry_at = time.monotonic() + min(30., 2 ** (self._failures - 1))

    def _audio_admission(self):
        controller = getattr(self.owner, "controller", None)
        client = getattr(controller, "asr", None)
        if not getattr(client, "connected", False):
            return None
        if not self.audio_available or not controller.observation_audio_admission():
            return None
        return client.url

    def _expire(self, cycle_id, ledger, provider):
        if cycle_id in self._retired_archives:
            return
        self._retired_archives.add(cycle_id)
        if self.cycle is not None and self.cycle.cycle_id == cycle_id:
            self._attention_points = {}
            self._recalls.clear()
            self._request_view = None
        if ledger._model_generation is not None:
            ledger._model_generation.expire_cycle(cycle_id)
        retire = getattr(provider, "retire_observation_cycle", None)
        if callable(retire):
            retire(cycle_id)
        current = self.owner.llm
        if current is not provider and callable(getattr(current, "retire_observation_cycle", None)):
            current.retire_observation_cycle(cycle_id)
        shadow = getattr(self.owner, "shadow_session", None)
        client = getattr(shadow, "client", None)
        if client is not None:
            task = asyncio.create_task(self._retire_dsh(client, cycle_id))
            self._closing.add(task)
            task.add_done_callback(self._closed)

    async def _retire_dsh(self, client, cycle_id):
        for attempt in range(3):
            try:
                await client.retire_observation_cycle(cycle_id)
                return
            except Exception as error:
                if attempt < 2:
                    await asyncio.sleep(.8 * 2 ** attempt)
                else:
                    logger.warning("dsh.observation_retire_failed cycle_id=%s error_type=%s",
                                   cycle_id, type(error).__name__)

    def check_target(self):
        """设备租约通知立即失效旧周期；无关设备连接变化不重置当前观察。"""
        for slot in tuple(self._slots.values()):
            slot.check_target()
        if self.target is None:
            return
        lease, connection = self._capture_target()
        if self.target != (lease, connection) or connection is None or not connection.connected:
            self._generation += 1
            if self.task is not None and not self.task.done():
                self.task.cancel()
            self.worker.target_lost('观察目标设备或连接已变化')
            cycle, self.cycle = self.cycle, None
            if cycle is not None:
                if self._archive is None:
                    self._archive = cycle.archive
                    self._voice_session_id = getattr(cycle, "voice_session_id", None)
                    cycle._owns_archive = False
                if getattr(cycle, "structure", None):
                    cycle.structure.abort()
                cycle.capture_stopped = True
                self._retire_worker_delivery(cycle)
                self.pending_transcripts.clear()
                self._overflow_cycle = None
                self.transcript_through = 0
                self._retained[cycle.cycle_id] = cycle
                if isinstance(cycle.state.get("audio"), dict):
                    cycle.state["audio"] = {**cycle.state["audio"], "state": "ended"}
                abort = getattr(cycle.transport, "abort", None)
                if callable(abort):
                    abort()
                task = asyncio.create_task(cycle.transport.close())
                self._closing.add(task)
                task.add_done_callback(self._closed)
                if self._baseline is not None:
                    self._baseline = None
                    self._prepare_references()
            self.target = None
            self._requested_episode_id = None
            self._clear_watch_regions()

    def active_cycle(self, voice_session_id=None):
        """active_cycle（当前有效周期）：统一核对客户端、当前语音会话与调用方身份。"""
        self.check_target()
        cycle = self.cycle
        current_id = getattr(getattr(self.owner, "conversation", None), "conversation_id", None)
        if self._voice_session_id is not None and current_id not in (None, self._voice_session_id):
            self.invalidate()
            return None
        if (cycle is not None and not cycle.closed and current_id is not None
                and getattr(cycle, "voice_session_id", None) != current_id):
            self.invalidate()
            return None
        if (cycle is None or cycle.closed or (voice_session_id is not None
                and getattr(cycle, "voice_session_id", None) != voice_session_id)):
            return None
        return cycle

    async def structure_query(self, **parameters):
        cycle = self.active_cycle()
        channel = getattr(cycle, "structure", None)
        if not channel or not self.capture_structure or not self.allowed_channels["capture_structure"]:
            raise ValueError("当前委派未获准窗口结构查询")
        return await channel.query(cycle, **parameters)

    async def structure_watch(self, **parameters):
        cycle = self.active_cycle()
        channel = getattr(cycle, "structure", None)
        if not channel or not self.capture_structure or not self.allowed_channels["capture_structure"]:
            raise ValueError("当前委派未获准窗口结构订阅")
        return await channel.watch(cycle, **parameters)

    async def adjust_channels(self, episode, changes):
        """仅从已验收的观察提交调整本段，保留委派、归档及检查点。调用方持有任务控制锁。"""
        cycle = self.active_cycle()
        if isinstance(changes, dict) and "watch_regions" in changes:
            if (set(changes) != {"watch_regions"} or not cycle or not self.capture_images
                    or not self.allowed_channels["capture_images"]
                    or self._requested_episode_id != episode.episode_id or self._user_paused
                    or cycle.state.get("state") == "paused"):
                raise ValueError("局部跟踪须在受托图片采集开启时单独调整")
            requested = adjusted_regions(changes["watch_regions"], self._applied_watch_regions,
                                         self._delegated_regions)
            if self._region and independent(requested):
                # 旧版主选区是实际采集来源，不能再次套用原窗坐标。
                raise ValueError("旧主选区任务请由根代理改为独立区域委派")
            return await self._set_watch_regions(requested)
        if (not isinstance(changes, dict) or not changes or not cycle
                or self._requested_episode_id != episode.episode_id or self._user_paused or cycle.state.get("state") == "paused"
                or any(key not in self.allowed_channels or type(value) is not bool
                       or value and not self.allowed_channels[key] for key, value in changes.items())):
            raise ValueError("采集调整超出委派范围或采集已暂停")
        if changes.get("capture_audio") and not self.audio_available:
            raise ValueError("程序音需要已就绪的双路精修")
        before = {key: getattr(self, key) for key in self.allowed_channels}
        updated = {**before, **changes}
        if not any(updated.values()) or not updated["capture_images"] and (self._region or self._monitor_id):
            raise ValueError("至少保留一条通道，图片选区任务须保留图片")
        if updated == before:
            if "capture_audio" in changes:
                self._audio_requested = changes["capture_audio"]
            return
        await self._retain_capture()
        if self._requested_episode_id != episode.episode_id or episode.input_scope_closed or episode.closed:
            return
        if "capture_audio" in changes:
            self._audio_requested = changes["capture_audio"]
        for key, value in updated.items():
            setattr(self, key, value)
        if not self.capture_images and not independent(self._watch_regions):
            self._clear_watch_regions()
        self.capture_revision += 1
        self.tick(episode)

    async def control_capture(self, operation):
        """control_capture（界面采集控制）：仅暂停或恢复已有周期，不授予或启动陪伴。"""
        if operation not in ("pause", "resume", "status"):
            raise ValueError("观察控制仅支持pause（暂停）、resume（恢复）或status（状态）")
        if operation == "status":
            return self.status()
        expected = self._requested_episode_id
        if operation == "pause" and expected is not None:
            self._user_paused = True
        async with self._control_lock:
            if expected != self._requested_episode_id or (expected is None and self.cycle is None):
                raise RuntimeError("当前没有正在运行的观察周期")
            if self.task and not self.task.done():
                await asyncio.shield(self.task)
            cycle = self.active_cycle()
            if self._requested_episode_id != expected:
                raise RuntimeError("当前观察周期已结束")
            if operation == "pause":
                self._user_paused = True
                if cycle and cycle.state.get("state") != "paused":
                    await cycle.pause()
                elif cycle is None and self.worker.episode is None:
                    self._user_paused = False
                    raise RuntimeError("当前没有正在运行的观察周期")
            elif cycle:
                await cycle.resume()
                self._user_paused = False
            elif self._user_paused and self.worker.episode is not None:
                self._user_paused = False
                self.tick(self.worker.episode)
            else:
                raise RuntimeError("当前没有正在运行的观察周期")
            self.worker.update_progress(self.worker.outcome or "running")
            return self.status()

    def _observer_query(self, worker_request_id, parameters):
        """以实际收到的本步及增量快照为相对时间基准，查阅不领取材料。"""
        if worker_request_id is None:
            return None, parameters
        from .queries import observer_time_parameters
        capture = self.worker.capture_scope(worker_request_id)
        if set(parameters) - {"at", "start", "end", "offset", "limit", "latest", "seconds",
                              "material_id", "transmitted_updates", "material", "region_name"}:
            raise ValueError("受托观察包含未知的历史查询参数")
        parameters = observer_time_parameters(parameters)
        acknowledged = parameters.pop("transmitted_updates", [])
        if not isinstance(acknowledged, list) or any(not isinstance(key, str) for key in acknowledged):
            raise ValueError("transmitted_updates（已读增量编号）必须是字符串数组")
        versions = self.worker.wakeup.selected(worker_request_id, acknowledged)
        anchor = versions[-1].observation_state["本步时间"]
        seconds = parameters.pop("seconds", None)
        if seconds is not None:
            first = 0 if seconds >= anchor else anchor - seconds
            parameters["start"] = datetime.fromtimestamp(first, timezone.utc).isoformat()
            parameters["end"] = datetime.fromtimestamp(anchor, timezone.utc).isoformat()
            parameters["snapshot_at"] = anchor
        elif parameters.get("latest"):
            parameters["snapshot_at"] = anchor
        if "snapshot_at" in parameters:
            parameters["snapshot_limit"] = versions[-1].query_limits.get(parameters.get("material", "images"))
        return capture, parameters

    def _query_audio_status(self, status, capture):
        """即使匹配不到画面或字幕，也报告当前采集与识别进度。"""
        cycles = [cycle for cycle in self._cycles() if capture is None or cycle.cycle_id == capture]
        audio = []
        for cycle in cycles:
            channel = getattr(cycle, "audio", None)
            native = cycle.state.get("audio")
            native = native if isinstance(native, dict) else {}
            entry = {"capture_cycle_id": cycle.cycle_id,
                     "state": native.get("state", "unknown") if channel else
                     ("disabled" if not self.capture_audio else "unsupported"),
                     "说明": "程序音捕获及识别进度，字幕可能稍晚于画面就绪"}
            if channel:
                facts = channel.status(native)
                entry.update({key: facts[key] for key in ("received_through", "processed_through",
                              "pending_recognition", "recognition_error") if key in facts})
                requested = status.get("requested", {})
                coverage = status.get("coverage", {})
                first = requested.get("from") if requested.get("from") is not None else coverage.get("from")
                last = requested.get("to") if requested.get("to") is not None else coverage.get("to")
                point = requested.get("at")
                if point is not None:
                    first = last = point
                elif first is None or last is None:
                    first = last = requested.get("snapshot_at") or time.time()
                if first is not None and last is not None:
                    entry.update(channel.snapshot_state(first, last))
            audio.append(entry)
        return {**status, "audio": audio,
                "audio_说明": "字幕来自本采集段程序音识别，用于补充画面证据"}

    async def query_material(self, *, voice_session_id, worker_request_id=None, **parameters):
        if parameters.get("material") == "audio" and not self.audio_available:
            raise ValueError("双路精修关闭时不提供程序音字幕")
        archive = self.bound_archive(voice_session_id)
        if archive is None:
            raise ValueError("当前语音会话没有保留的观察材料")
        capture, parameters = self._observer_query(worker_request_id, parameters)
        page = await asyncio.to_thread(archive.material_page, capture=capture, **parameters)
        if (self.bound_archive(voice_session_id) is not archive or
                worker_request_id is not None and self.worker.capture_scope(worker_request_id) != capture):
            raise RuntimeError("读取期间观察委派或语音会话已结束")
        if page["material"] == "audio":
            if not self.audio_available:
                raise RuntimeError("双路精修已关闭")
            page["query_status"] = self._query_audio_status(page["query_status"], capture)
        return {**page, "task_id": self.task_id}

    def query_observation(self, *, voice_session_id=None, worker_request_id=None, **parameters):
        """query_observation（时间召回）：主语音与后台共用周期检查和查询，不消费图片。"""
        from .queries import observation_query
        if self.bound_archive(voice_session_id) is None:
            raise ValueError("当前观察周期没有可召回的图片")
        capture, parameters = self._observer_query(worker_request_id, parameters)
        snapshot_at = parameters.pop("snapshot_at", None)
        return observation_query(self, _capture_cycle_id=capture, _snapshot_at=snapshot_at,
                                 _snapshot_limit=parameters.pop("snapshot_limit", None), **parameters)

    def query(self, **parameters):
        archive = self._current_archive()
        if (parameters.get("latest") and not parameters.get("region_name")
                and independent(self._applied_watch_regions)):
            parameters["region_name"] = self._applied_watch_regions[0]["name"]
        result = archive.query(**parameters)
        capture = parameters.get("capture_cycle_id")
        result.update(cycle_id=archive.cycle_id,
                      device_id=self.cycle.device_id if self.cycle is not None else None,
                      capture_gaps=[deepcopy(row) for cycle in self._cycles()
                                    if capture is None or cycle.cycle_id == capture
                                    for row in cycle.state.get("gap_ranges", [])])
        if not self.audio_available:
            result["assets"] = [{k: v for k, v in row.items() if not k.startswith("audio_")}
                                for row in result["assets"]]
            return result
        assets = [self._with_subtitles(row) for row in result["assets"]]
        transcripts = {(row.get("capture_cycle_id"), row["sequence"]): row
                       for asset in assets for row in asset["audio_transcripts"]}
        return {**result, "assets": assets, "audio_transcripts": list(transcripts.values()),
                "audio_transcript_total": len(transcripts), "audio_next_offset": None,
                "audio_gaps": [gap for asset in assets for gap in asset["audio_gaps"]]}

    def prepare_provider(self, provider):
        """切换准备只操作候选租约，所有失败发生在保存设置之前。"""
        for slot in (self, *self._slots.values()):
            archive = slot._current_archive()
            if archive is None or not slot.capture_images:
                continue
            if getattr(provider, "capabilities", {}).get("images") not in {"files", "inline"}:
                raise RuntimeError("当前模型不支持图片附件观察")
            provider.begin_observation_cycle(archive.cycle_id)

    def bind_provider(self, provider, *, prepared=False):
        if not prepared:
            self.prepare_provider(provider)
        self.worker.model_changed()
        for slot in tuple(self._slots.values()):
            slot.bind_provider(provider, prepared=True)
        if self._current_archive() is None and not (self.worker.managed or self.worker.changing):
            self._invalidate_target()
            self.error = None

    def invalidate(self, *, keep_request=False):
        for slot in tuple(self._slots.values()):
            slot.invalidate(keep_request=keep_request)
        if not keep_request:
            self._shared_storage = None
        self._invalidate_target(keep_request=keep_request)

    def _invalidate_target(self, *, keep_request=False):
        self.pending_transcripts.clear()
        self._overflow_cycle = None
        self.transcript_through = 0
        self._control_receipts.clear()
        self.worker.invalidate()
        self._generation += 1
        if not keep_request:
            self._user_paused = False
            self._bound_device = None
            self._window = None
            self.structure_scope = None
            self._region = self._monitor_id = None
            self._requested_episode_id = None
            self._clear_watch_regions()
        else:
            self._applied_watch_regions = []
            self._watch_regions_error = "等待设备确认局部跟踪列表。" if self._watch_regions else None
        self.error = None
        self._attention_points = {}
        self._baseline = None
        self._ready_points = None
        self._recalls.clear()
        self._recall_revisions.clear()
        self._request_view = None
        self._reference_images.clear()
        self._reference_revision += 1
        if self._reference_task is not None:
            self._reference_task.cancel()
        self.target = None
        self._retry_at = 0.
        self._failures = 0
        if self.task is not None and not self.task.done():
            self.task.cancel()
        self.task = None
        cycles = self._cycles()
        self.cycle = None
        self._retained = {}
        self._voice_session_id = None
        self.worker.progress = None
        self._audio_delivered.clear()
        self._audio_delivered_subtitles.clear()
        self._subtitle_pending.clear()
        closing_cycles = []
        for cycle in cycles:
            cycle.invalidate()
            task = asyncio.create_task(cycle.close())
            closing_cycles.append(task)
            self._closing.add(task)
            task.add_done_callback(self._closed)
        archive, self._archive = self._archive, None
        if archive is not None:
            if self._archive_context is not None:
                self._expire(archive.cycle_id, *self._archive_context)
            archive.invalidate()
            async def collect():
                await asyncio.gather(*closing_cycles, return_exceptions=True)
                await asyncio.to_thread(archive.close)
            task = asyncio.create_task(collect(), name="observation-archive-close")
            self._closing.add(task)
            task.add_done_callback(self._closed)
        self._archive_context = None

    def _cycles(self):
        return list({cycle.cycle_id: cycle for cycle in
            [*self._retained.values(), self.cycle] if cycle is not None and not cycle.closed}.values())

    def _current_archive(self):
        return self._archive or (self.cycle.archive if self.cycle is not None and not self.cycle.closed else None)

    def bound_archive(self, voice_session_id=None):
        """bound_archive（当前语音回合成品库）：采集停止后仍可回看，跨回合不可访问。"""
        self.active_cycle()
        expected = self._voice_session_id or getattr(self.cycle, "voice_session_id", None)
        if voice_session_id is not None and expected is not None and voice_session_id != expected:
            return None
        return self._current_archive()

    @property
    def has_materials(self):
        return self.bound_archive() is not None

    async def _maintain_storage(self, archive):
        try:
            await asyncio.to_thread(archive.maintain)
            if archive is self._current_archive():
                for identity in archive.take_evictions():
                    self._audio_delivered.pop(identity, None)
                    self._audio_delivered_subtitles.pop(identity, None)
        except (OSError, BufferError) as error:
            if archive is self._current_archive():
                self.error = f"观察成品迁移失败：{error}"
                if self.cycle is not None:
                    self.cycle.storage_full = True
                    try:
                        await self.cycle.pause()
                    except Exception:
                        self.error += "；客户端暂停尚未确认"
        except RuntimeError:
            pass  # 回合结束已经关闭存储；旧维护任务不能恢复材料。

    async def _retain_capture(self):
        """切换观察目标只结束采集；同一持续语音回合继续持有原图和字幕。"""
        cycle = self.cycle
        if self.task is not None and not self.task.done():
            self._generation += 1
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None
            self.target = None
        if cycle is None:
            self.target = None
            return
        await cycle.finish_capture()
        if self.cycle is not cycle:
            return
        self._baseline = None
        self._prepare_references()
        self._retire_worker_delivery(cycle)
        self._retained[cycle.cycle_id] = cycle
        self.pending_transcripts.clear()
        self._overflow_cycle = None
        self.transcript_through = 0
        self.cycle = None
        self.target = None
        self._generation += 1
        self._applied_watch_regions = []
        self._watch_regions_error = "等待设备确认局部跟踪列表。" if self._watch_regions else None

    def _retire_worker_delivery(self, cycle):
        self.worker.translations.clear()
        if self.worker.managed:
            cycle.retire_delivery()
            for identity, asset in list(self._audio_delivered.items()):
                if asset.get("capture_cycle_id", asset["cycle_id"]) == cycle.cycle_id:
                    self._audio_delivered.pop(identity)
                    self._audio_delivered_subtitles.pop(identity, None)
                    self._subtitle_pending.pop(identity, None)
                    key = f"subtitle:{identity}"
                    self._recalls.pop(key, None)
                    self._recall_revisions.pop(key, None)

    def _closed(self, task):
        self._closing.discard(task)
        if not task.cancelled():
            task.exception()

    def _capture_ready(self, cycle, batch):
        if (self._baseline is None and batch['assets'] and cycle is self.cycle
                and "watch_region" not in batch['assets'][0]):
            row = batch['assets'][0]
            self._baseline = {'point_key': '__segment_start__', 'focus': '观察段起始画面', 'asset': deepcopy(row)}
            self._reference_images[row['asset_id']] = cycle._encoded[row['asset_id']]
            self._prepare_references()

    def freeze(self, request_id, secondary_context, *, worker=False):
        """检查点只认领已经接收并编码的版本。"""
        archive = self._current_archive()
        if archive is None:
            return ([], {}) if worker else []
        self._promote_subtitles()
        points = deepcopy(self._ready_points or [])
        if self.worker.managed:
            if worker:
                points = [p for p in points if p.get("asset", {}).get("capture_cycle_id") == self.cycle.cycle_id]
            else:
                points = [p for p in points if p["point_key"] != "__segment_start__"]
        for point in points:
            if point.get("asset") and point["asset"]["asset_id"] not in self._reference_images:
                point.pop("asset")
        recalls = {key: rows for key, rows in self._recalls.items()
                   if (not self.worker.managed or key.startswith("subtitle:") == worker)
                   and all(row["asset_id"] in self._reference_images for row in rows)
                   and (not worker or self.cycle and all(row.get("capture_cycle_id", row["cycle_id"]) == self.cycle.cycle_id for row in rows))}
        recall_revisions = {key: self._recall_revisions.get(key, 0) for key in recalls}
        ready_subtitles = {asset['asset_id']: asset for key, rows in recalls.items()
                           if key.startswith('subtitle:') for asset in rows if 'audio_transcripts' in asset}
        selected = []
        images = dict(self._reference_images)
        cycles = [self.cycle] if worker and self.cycle else self._cycles()
        if self.worker.managed and not worker:
            cycles = []
        for cycle in cycles:
            bound = max((row["payload"]["through_seq"] for row in secondary_context.values()
                         if row.get("kind") == "screen_observation"
                         and row.get("payload", {}).get("cycle_id") == cycle.cycle_id),
                        default=cycle.consumed_through)
            if not worker:
                images.update(cycle._encoded)
            image_count = image_bytes = 0
            # 分批交付超过宿主单次图像上限的积压，未选中部分保留原水位。
            for batch in cycle._batches.values():
                if batch["through_seq"] > bound or not batch["received_ack"]:
                    break
                if worker:
                    image_count += len(batch["assets"])
                    image_bytes += sum(row["bytes"] for row in batch["assets"])
                    if image_count > 600 or image_bytes > 200 * 1024 ** 2:
                        break
                selected.append((cycle, batch))
                if not worker:
                    self.owner.history.commit_screen_observation(batch)
                cycle.mark_projected(batch["request_id"])
        subtitle_snapshots = {}  # 同图同时作为参照、新图和召回时只冻结一次字幕版本。
        def frozen_asset(asset):
            identity = asset["asset_id"]
            if identity not in subtitle_snapshots:
                prepared = self._with_subtitles(asset)
                if identity in ready_subtitles:
                    prepared.update({key: deepcopy(value) for key, value in ready_subtitles[identity].items()
                                     if key in ('audio_from', 'audio_to', 'audio_transcripts', 'audio_status', 'audio_gaps')})
                if not self.audio_available:
                    prepared = {k: v for k, v in prepared.items() if not k.startswith("audio_")}
                prepared.pop("data", None)
                if not worker:
                    prepared["data"] = images[identity]
                subtitle_snapshots[identity] = prepared
            return deepcopy(subtitle_snapshots[identity])
        for point in points:
            if point.get("asset"):
                point["asset"] = frozen_asset(point["asset"])
        view = {"cycle_id": archive.cycle_id, "request_id": request_id,
            "points": points,
            "assets": [frozen_asset(asset) for _, batch in selected for asset in batch["assets"]],
            "recalled": [{**frozen_asset(asset), 'delivery_source': '转写补交' if key.startswith('subtitle:') else '应工具调用返回'}
                         for key, row in recalls.items() for asset in row],
            "recall_keys": list(recalls), "recall_revisions": recall_revisions}
        batch_ids = [batch["request_id"] for _, batch in selected]
        if worker:
            return batch_ids, view
        self._request_view = view
        return batch_ids

    def consume(self, batch_ids):
        view, self._request_view = self._request_view, None
        self.consume_view(batch_ids, view)

    def consume_view(self, batch_ids, view):
        latest_subtitles = {}
        archive = self._current_archive()
        if archive is not None:
            for identity in archive.take_evictions():
                self._audio_delivered.pop(identity, None)
                self._audio_delivered_subtitles.pop(identity, None)
        if view is not None:
            for asset in view["assets"] + view["recalled"]:
                latest_subtitles[asset["asset_id"]] = self._with_subtitles(asset)["audio_transcripts"]
        if view is not None:
            for asset in (view["assets"] + view["recalled"]):
                if self.worker.managed:
                    continue  # 独立字幕通道已管理受托任务的补交与消费，不重发原图。
                metadata = {key: deepcopy(value)
                    for key, value in asset.items() if key not in {"audio_transcripts", "audio_gaps", "audio_status", "data"}}
                self._audio_delivered[asset["asset_id"]] = metadata
                self._audio_delivered_subtitles.setdefault(asset["asset_id"], set()).update(
                    (line.get("capture_cycle_id", line.get("cycle_id")), line["sequence"])
                    for line in asset.get("audio_transcripts", []))
                archive = self._current_archive()
                if archive is not None:
                    frozen = {(line.get("capture_cycle_id", line.get("cycle_id")), line["sequence"])
                              for line in asset.get("audio_transcripts", [])}
                    prepared = {(line.get("capture_cycle_id", line.get("cycle_id")), line["sequence"])
                        for line in latest_subtitles.get(asset["asset_id"], [])}
                    if prepared - frozen:
                        self._subtitle_pending[asset["asset_id"]] = metadata
            for key in view["recall_keys"]:
                if self._recall_revisions.get(key, 0) == view["recall_revisions"].get(key, 0):
                    self._recalls.pop(key, None)
                    self._recall_revisions.pop(key, None)
            if self._current_archive() is not None:
                self._prepare_references()
        for cycle in self._cycles():
            for identity in batch_ids:
                if identity in cycle._batches:
                    cycle.consume(identity)
            cycle.republish_pending()

    def record_point(self, *, at, focus, point_key="default", operation="set", voice_session_id=None):
        """record_point（管理观察参照点）：按voice_session_id（调用会话）核验，同名更新、异名并存。"""
        archive = self.bound_archive(voice_session_id)
        if archive is None:
            raise RuntimeError("当前语音会话没有保留的观察材料")
        from .queries import _validate_query_parameters
        _validate_query_parameters('record_observation_point', {
            'at': at, 'focus': focus, 'point_key': point_key, 'operation': operation})
        key = point_key.strip()
        candidate = deepcopy(self._attention_points)
        if operation == "clear":
            if at or focus or key not in {"", "default"}:
                raise ValueError("clear（清空）时记录点名称、时间和关注目标应为空")
            candidate.clear()
        elif operation == "remove":
            if not key or at or focus:
                raise ValueError("remove（移除）需指定记录点名称，时间和关注目标为空")
            candidate.pop(key, None)
        elif operation == "set":
            if not key or len(key) > 64:
                raise ValueError("point_key（记录点名称）须为1至64个字符")
            point = {"point_key": key, "focus": focus.strip(), "at": at}
            if at:
                result = self.query_observation(voice_session_id=voice_session_id, at=at)
                if not result["assets"]:
                    raise ValueError("当前周期还没有已封定的拼图，不能设置图片记录点")
                point["asset"] = {key: value for key, value in result["assets"][0].items()
                                  if key not in {"audio_transcripts", "audio_gaps", "audio_status"}}
            if point["focus"] or point.get("asset"):
                candidate[key] = point
            else:
                candidate.pop(key, None)
        else:
            raise ValueError("记录点操作仅支持set（新增或更新）、remove（移除）、clear（清空）")
        changed = candidate != self._attention_points  # changed（是否发生状态变化），无变化不新增调度。
        if changed and operation == "set" and key in candidate:
            self._check_reference_budget(candidate, self._recalls)
        self._attention_points = candidate
        self._prepare_references()
        return {"cycle_id": archive.cycle_id, "changed": changed, "attention_points": self._point_statuses()}

    def _point_statuses(self):
        from .attention import full_time
        results = []
        for point in self._attention_points.values():
            result = {key: point.get(key, "") for key in ("point_key", "focus", "at")}
            if result['at']:
                result['at'] = full_time(result['at'])
            if point.get("asset"):
                row = point["asset"]
                result.update(matched_from=full_time(row["from"]), matched_to=full_time(row["to"]),
                              match_distance_seconds=row.get("match_distance_seconds", 0))
                result["reference"] = {key: row[key] for key in ("asset_id", "bytes", "sha256", "from", "to")}
            results.append(result)
        return results

    def _check_reference_budget(self, points, recalls):
        """按既有请求硬容量校验；给新图及其他当前图片留空间，超限不修改原记录。"""
        from .attention import observation_frames
        from ..providers.request_limits import image_usage, MAX_IMAGES, MAX_TOTAL_IMAGE_BYTES
        frames = observation_frames({"cycle_id": self._current_archive().cycle_id,
            "points": [*([self._baseline] if self._baseline else []), *points.values()],
            "recalled": [asset for row in recalls.values() for asset in row]})
        count, size = image_usage(frames)
        # 保留既有图片预算，给其他材料与新图留出空间，不以单图限制替代容量保护。
        from .stream import MAX_IMAGE_BYTES
        if count > MAX_IMAGES - 9 or size > MAX_TOTAL_IMAGE_BYTES - 9 * MAX_IMAGE_BYTES:
            raise ValueError("参照和召回图片超过本次请求容量，请移除不再需要的记录点或缩小召回范围；已有记录点保持")

    def _prepare_references(self):
        archive = self._current_archive()
        if archive is not None:
            identities = {row['asset_id'] for row in [
                *([self._baseline['asset']] if self._baseline else []),
                *(point['asset'] for point in self._attention_points.values() if point.get('asset')),
                *(asset for rows in self._recalls.values() for asset in rows),
                *self._subtitle_pending.values()]}
            archive.defer_references('service-references', identities)
        self._reference_revision += 1
        if self._reference_task is None or self._reference_task.done():
            self._reference_task = asyncio.create_task(self._encode_references(), name="observation-references")

    async def _encode_references(self):
        while True:
            revision = self._reference_revision
            archive = self._current_archive()
            if archive is None:
                self._reference_images = {}
                return
            assets = {row["asset_id"]: row for row in [
                *([self._baseline['asset']] if self._baseline else []),
                *(point["asset"] for point in self._attention_points.values() if point.get("asset")),
                *(asset for rows in self._recalls.values() for asset in rows)]}
            try:
                # 字幕已有独立来源，不等本批冷图读取和编码结束才开始准备。
                for cycle in self._cycles():
                    selected = [row for row in assets.values()
                        if row.get("capture_cycle_id", row["cycle_id"]) == cycle.cycle_id]
                    if selected:
                        cycle.schedule_subtitles(selected)
                images = {identity: data for identity, data in self._reference_images.items() if identity in assets}
                for cycle in self._cycles():
                    images.update((identity, data) for identity, data in cycle._encoded.items() if identity in assets)
                missing = assets.keys() - images.keys()
                def encode():
                    from ..providers.request_encoding import prepare_image
                    with archive.lease(list(missing)) as rows:
                        return {row["asset_id"]: prepare_image(data) for row, data in rows}
                if missing:
                    images.update(await asyncio.to_thread(encode))
                if archive is not self._current_archive():
                    return
                if revision == self._reference_revision:
                    points = deepcopy(list(self._attention_points.values()))
                    if self._baseline:
                        points.insert(0, deepcopy(self._baseline))
                    points = await asyncio.to_thread(sorted, points,
                        key=lambda point: point.get('asset', {}).get('to', float('-inf')))
                    for point in points:
                        if point.get('asset'):
                            point['asset']['data'] = images[point['asset']['asset_id']]
                    if revision != self._reference_revision or archive is not self._current_archive():
                        continue
                    self._ready_points = points
                    self._reference_images = images
                    return
            except (OSError, RuntimeError) as exc:
                self.error = str(exc)[:240]
                return

    @property
    def preparation_pending(self):
        return (any(cycle.sequence > cycle.ready_through for cycle in self._cycles())
                or self._reference_task is not None and not self._reference_task.done())

    def request_frames(self, *, visible_history=None):
        from .attention import observation_frames
        if self._current_archive() is None:
            return []
        return observation_frames(self._request_view, visible_history=visible_history)

    def request_snapshot(self):
        return deepcopy(self._request_view) if self._current_archive() is not None else None

    def _with_subtitles(self, row):
        row = deepcopy(row)
        cycle = next((item for item in self._cycles()
                      if item.cycle_id == row.get("capture_cycle_id", row["cycle_id"])), None)
        first, last = row.get("audio_from", row["from"]), row.get("audio_to", row["to"])
        data = cycle.subtitles(row) if cycle is not None else {
            "audio_from": first, "audio_to": last,
            "audio_transcripts": [],
            "audio_gaps": [], "audio_status": {"state": "retained"}}
        # 跨段的同设备台词仍须归属对应采集周期，避免切换应用后混入其他声音。
        data["audio_transcripts"] = [text for text in data["audio_transcripts"]
            if text.get("capture_cycle_id", text.get("cycle_id")) == row.get("capture_cycle_id", row["cycle_id"])]
        return {**row, **data}

    async def _refill_transcripts(self, cycle):
        # 受阻期间保留归档，后台小页回填，不能让新字幕越过尚未补交的旧序号。
        after = max(self.pending_transcripts, default=self.transcript_through)
        limit = min(32, 128 - len(self.pending_transcripts))
        if not limit:
            return
        try:
            rows = await asyncio.to_thread(cycle.archive.transcript_page_after, cycle.cycle_id, after, limit)
        except (OSError, RuntimeError, KeyError):
            if cycle is self.cycle:
                cycle.state["subtitle_error"] = "归档字幕补交失败，保留待处理位置"
            return
        if self.cycle is not cycle or self._overflow_cycle is not cycle:
            return
        for row in rows:
            self._transcript_ready(row, replay=True)
        if max(self.pending_transcripts, default=self.transcript_through) >= self._overflow_through:
            self._overflow_cycle = None
            cycle.state.pop("subtitle_backlog", None)

    def _transcript_ready(self, transcript, *, replay=False):
        if not self.audio_available:
            return
        if self.worker.managed or self.worker.changing or not self.capture_images:
            cycle = self.cycle
            if (not cycle or cycle.closed or not self.capture_audio or cycle.delivery_retired or
                    transcript.get("capture_cycle_id", transcript["cycle_id"]) != cycle.cycle_id):
                return
            seq = transcript["sequence"]
            if seq <= self.transcript_through or seq in self.pending_transcripts:
                return
            if len(self.pending_transcripts) >= 128 or (self._overflow_cycle is cycle and not replay):
                self._overflow_through = max(seq, self._overflow_through if self._overflow_cycle is cycle else 0)
                self._overflow_cycle = cycle
                cycle.state["subtitle_backlog"] = "待处理字幕暂存归档，其他通道继续运行"
                return
            self.pending_transcripts[seq] = {
                "cycle_id": cycle.cycle_id, "sequence": seq, "from": transcript["from"], "to": transcript["to"],
                # 局部框热调整会改变任务配置，字幕仍沿用采集时的修订，以便与随图正文去重。
                "text": transcript["text"][:4000],
                "revision": transcript.get("revision", getattr(cycle, "capture_revision", self.capture_revision)),
            }
            return
        assets = []
        archive = self._current_archive()
        for identity, asset in list(self._audio_delivered.items()):
            if archive is None or not archive.contains(identity):
                self._audio_delivered.pop(identity, None)
                self._audio_delivered_subtitles.pop(identity, None)
                continue
            if (asset.get("capture_cycle_id", asset["cycle_id"]) == transcript["cycle_id"]
                    and (transcript["cycle_id"], transcript["sequence"]) not in self._audio_delivered_subtitles.get(identity, ())
                    and transcript["from"] <= asset.get("audio_to", asset["to"])
                    and transcript["to"] >= asset.get("audio_from", asset["from"])):
                assets.append((identity, asset))
        if not assets:
            return
        cycle = next((item for item in self._cycles() if item.cycle_id == transcript["cycle_id"]), None)
        if cycle is None:
            return
        owner = f'late-subtitle:{uuid4().hex}'
        archive.defer_references(owner, [identity for identity, _ in assets])
        async def prepare():
            prepared = await cycle.prepare_subtitles([asset for _, asset in assets])
            if cycle.closed or cycle.delivery_retired:
                return
            for identity, asset in assets:
                key = f"subtitle:{identity}"
                ready = {**asset, **prepared[identity]}
                ready['audio_transcripts'] = [line for line in ready['audio_transcripts']
                    if line.get('capture_cycle_id', line.get('cycle_id')) == asset.get('capture_cycle_id', asset['cycle_id'])]
                if key in self._recalls:
                    self._recalls[key] = [ready]
                    self._recall_revisions[key] = self._recall_revisions.get(key, 0) + 1
                else:
                    self._subtitle_pending[identity] = ready
            self._promote_subtitles()
        task = asyncio.create_task(prepare(), name="observation-late-subtitles")
        self._closing.add(task)
        task.add_done_callback(self._closing.discard)
        task.add_done_callback(lambda _: archive.defer_references(owner, []))

    def _promote_subtitles(self):
        changed = False
        for identity, asset in list(self._subtitle_pending.items()):
            key = f"subtitle:{identity}"
            candidate = {**self._recalls, key: [asset]}
            try:
                self._check_reference_budget(self._attention_points, candidate)
            except ValueError:
                break
            self._recalls = candidate
            changed = True
            self._recall_revisions[key] = self._recall_revisions.get(key, 0) + 1
            self._subtitle_pending.pop(identity, None)

        if changed:
            self._prepare_references()

    def active_diary_instances(self):
        """当前有效委派的实例，槽位复用及恢复不引入旧实例预览。"""
        return [slot.worker.task_instance_id for slot in (self, *self._slots.values())
                if slot.worker.session_id and slot.worker.assignment]

    def status(self):
        cycle = self.active_cycle()
        facts = {**self.worker.status(), "task_id": self.task_id, "enabled": self.enabled, "requested": self._requested_episode_id is not None}
        facts.update(capture_audio=self.capture_audio, capture_images=self.capture_images, capture_structure=self.capture_structure,
                     capture_revision=self.capture_revision, transcript_through=self.transcript_through)
        if cycle or facts["requested"]:
            facts.update(self.watch_regions_status())
        channel = getattr(cycle, "structure", None)
        if channel:
            facts["structure"] = {**channel.capabilities, "sequence": channel.sequence,
                                  "consumed": channel.consumed, "error": channel.error,
                                  "subscriptions": [item.status() for item in channel.subscriptions.values()]}
        if self._slots:
            facts["tasks"] = [{key: value for key, value in slot.status().items()
                               if key in {"task_id", "device_id", "state", "requested", "error", "observer", "capture_audio", "capture_images", "capture_structure", "capture_revision", "structure", "watch_regions", "watch_regions_error", "watch_region_details", "watch_region_status"}}
                              for slot in self._slots.values()]
        if self._window is not None:
            facts["window"] = dict(self._window)
        if self._region is not None:
            facts["region"] = dict(self._region)
        if self._monitor_id is not None:
            facts["monitor_id"] = self._monitor_id
        if cycle is not None:
            return {**cycle.status(), **facts, "cycle_id": cycle.archive.cycle_id,
                    "capture_cycle_id": cycle.cycle_id,
                    **({"attention_points": self._point_statuses()} if self._attention_points else {})}
        state = ('starting' if self.task is not None and not self.task.done() else 'error') if facts['requested'] else ('idle' if self.enabled else 'disabled')
        if self._user_paused and facts["requested"]:
            state = "paused"
        return {"state": state, "error": self.error, **facts,
                **({"cycle_id": self._archive.cycle_id, "archive": self._archive.status(),
                    "attention_points": self._point_statuses()} if self._archive is not None else {})}

    def pin_external(self, scope, request_id, cycle_id, asset_ids, budget_owner=None, *, capture_cycle_id=None):
        """冻结DSH跨进程读取；作用域为语音会话、DSH会话和绑定代次。"""
        if (not isinstance(request_id, str) or not request_id or len(request_id) > 128
                or not isinstance(cycle_id, str) or not cycle_id or len(cycle_id) > 128
                or not isinstance(asset_ids, list) or not 1 <= len(asset_ids) <= 600
                or any(not isinstance(value, str) or not value or len(value) > 128 for value in asset_ids)):
            raise ValueError("外部观察读取范围无效")
        if budget_owner is not None and (not isinstance(budget_owner, str) or len(budget_owner) != 32
                                        or any(char not in '0123456789abcdef' for char in budget_owner)):
            raise ValueError("外部观察预算所有者无效")
        key = (scope, request_id)
        previous = self._external_keys.get(key)
        if previous in self._external:
            row = self._external[previous]
            if row["expires_at"] <= time.monotonic():
                self._expire_external_read(previous)
                raise RuntimeError("外部观察冻结请求已经过期")
            if row["cycle_id"] != cycle_id or row["assets"] != tuple(asset_ids) or row['budget_owner'] != budget_owner or row.get('capture_cycle_id') != capture_cycle_id:
                raise ValueError("同一外部冻结请求不能更改范围")
            row["expires_at"] = time.monotonic() + 120
            return previous
        self.check_target()
        archive = self._current_archive()
        voice_id = self._voice_session_id or getattr(self.cycle, "voice_session_id", None)
        if archive is None or archive.cycle_id != cycle_id or voice_id != scope[0]:
            raise RuntimeError("外部读取的观察周期已结束")
        if sum(row['pin'] is not None for row in self._external.values()) >= 8:
            raise RuntimeError("外部观察读取租约已满")
        token = uuid4().hex
        pin = archive.pin(asset_ids)
        held = pin.__enter__()
        try:
            if capture_cycle_id is not None and any(row.get('capture_cycle_id', row['cycle_id']) != capture_cycle_id for row in held.rows.values()):
                raise ValueError('历史材料不属于当前委派的采集段')
            budget = sum(row['bytes'] for row in held.rows.values()) if budget_owner is not None else 0
        except BaseException:
            pin.__exit__(None, None, None)
            raise
        self._external[token] = {"scope": scope, "key": key, "cycle_id": cycle_id,
            "assets": tuple(asset_ids), "pin": pin, "reader": held, "expires_at": time.monotonic() + 120, "capture_cycle_id": capture_cycle_id,
            "budget_owner": budget_owner, "budget_bytes": budget, "archive": archive, "copied": {}, "inflight": 0,
            "subtitles": [self._with_subtitles(held.rows[identity]) for identity in asset_ids] if self.audio_available else []}
        self._external_keys[key] = token
        if self._lease_reaper is None or self._lease_reaper.done():
            self._lease_reaper = asyncio.create_task(self._reap_external())
        return token

    def external_cleanup_scope(self, token):
        row = self._external.get(token)
        return row['scope'] if row is not None else None

    def external_info(self, scope, token):
        row = self._external[token]
        if row['scope'] != scope:
            raise ValueError('外部观察预算不属于当前绑定')
        return {'lease_id': token, 'dsh_budget_bytes': row['budget_bytes'], 'subtitles': deepcopy(row['subtitles']) if self.audio_available else []}

    async def read_external(self, scope, token, asset_id):
        row = self._external.get(token)
        if row is None or row["scope"] != scope or row["pin"] is None or row["expires_at"] <= time.monotonic():
            raise RuntimeError("外部观察读取租约已失效")
        row["expires_at"] = time.monotonic() + 120
        row['inflight'] += 1
        task = asyncio.create_task(asyncio.to_thread(row['reader'].read, asset_id))
        try:
            metadata, data = await asyncio.shield(task)
            # 仅磁盘读取进线程。回到事件循环再次核验原编号，防止并行取消或重复记账。
            if self._external.get(token) is not row or row['expires_at'] <= time.monotonic():
                raise RuntimeError("外部观察读取租约已失效")
            if row['budget_owner'] is not None and asset_id not in row['copied']:
                row['archive'].charge_external(token, sum(row['copied'].values()) + len(data))
                row['copied'][asset_id] = len(data)
            return metadata, data
        finally:
            if task.done():
                self._finish_external_read(token, row)
            else:
                # 客户端取消 HTTP 等待也不能让后台读图失去源租约。
                def finish(done):
                    if not done.cancelled():
                        done.exception()
                    self._finish_external_read(token, row)
                task.add_done_callback(finish)

    def _finish_external_read(self, token, row):
        row['inflight'] -= 1
        if not row['inflight'] and row['expires_at'] <= time.monotonic():
            self._expire_external_read(token)

    def release_external(self, scope, token):
        row = self._external.get(token)
        if row is None:
            return
        if row["scope"] != scope:
            raise ValueError("外部观察租约不属于当前绑定")
        if row['budget_owner'] is not None:
            row['archive'].release_external(token)
        row['copied'].clear()
        self._expire_external_read(token)

    def _expire_external_read(self, token):
        row = self._external.get(token)
        if row is None:
            return
        row['expires_at'] = 0
        if self._external_keys.get(row['key']) == token:
            self._external_keys.pop(row['key'], None)
        if row['inflight']:
            return
        pin = row['pin']
        if pin is not None:
            row['pin'] = row['reader'] = None
            pin.__exit__(None, None, None)
        # 过时的读取不能释放已复制到宿主的图片字节；等待原编号的删除确认。
        if not row['copied']:
            self._external.pop(token, None)

    async def _reap_external(self):
        while any(row['pin'] is not None for row in self._external.values()):
            await asyncio.sleep(5)
            for token, row in list(self._external.items()):
                if row['pin'] is not None and row["expires_at"] <= time.monotonic():
                    self._expire_external_read(token)

    async def close(self):
        if self._slots:
            await asyncio.gather(*(slot.close() for slot in self._slots.values()))
            self._slots.clear()
        starting = self.task
        self.invalidate()
        if starting is not None:
            await asyncio.gather(starting, return_exceptions=True)
        await asyncio.gather(*tuple(self._closing), return_exceptions=True)
        if self._reference_task is not None:
            await asyncio.gather(self._reference_task, return_exceptions=True)
        if self._maintenance is not None:
            await asyncio.gather(self._maintenance, return_exceptions=True)
        if self._lease_reaper is not None:
            self._lease_reaper.cancel()
            await asyncio.gather(self._lease_reaper, return_exceptions=True)
        for token, row in list(self._external.items()):
            self._expire_external_read(token)
