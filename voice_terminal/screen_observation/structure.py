"""持续窗口结构通道。原生订阅与操作快照隔离，仅接收确认有变化的结构。"""
import asyncio
import re
from copy import deepcopy
from time import monotonic, time
from uuid import uuid4
from .structure_conditions import identity, numeric, PROPERTIES, signature, Subscription, validate_condition


def validate_scope(value):
    """校验内部控件范围。设备和原生组件还会分别核验连接与真实控件。"""
    if (not isinstance(value, dict) or set(value) not in ({"elementId", "generation"},
                                                        {"elementId", "generation", "property"})
            or not isinstance(value["elementId"], str) or not 1 <= len(value["elementId"]) <= 512
            or not re.fullmatch(r"-?[0-9]+(?:\.-?[0-9]+)*", value["elementId"])
            or not isinstance(value["generation"], str) or not re.fullmatch("[0-9a-f]{32}", value["generation"])
            or "property" in value and value["property"] not in
            ("name", "value", "enabled", "focused", "selected", "toggle", "expansion")):
        raise ValueError("局部结构委派的控件身份、原生代次或属性无效")
    return dict(value)


def _control(row):
    # 严格投影。不把内部标识、句柄或界面文字作为可操作引用。
    if not isinstance(row, dict) or not isinstance(row.get("controlType"), str):
        raise ValueError("原生结构控件类型无效")
    result = {"role": row["controlType"][:64], "name": str(row.get("name", ""))[:160],
              "enabled": row.get("enabled") is True}
    readable = str(row.get("readable", "")).split(",")
    for key in ("value", "toggle", "expansion"):
        if isinstance(row.get(key), str) and (row[key] or key in readable):
            result[key] = row[key][:160]
    for key in ("focused", "selected"):
        if row.get(key) is True or key in readable and type(row.get(key)) is bool:
            result[key] = row[key]
    return result


def structure_controls(data, field=None):
    """单次局部读取和持续订阅使用相同的脱敏与属性类型。"""
    if not isinstance(data.get("elements"), list) or not 1 <= len(data["elements"]) <= 128:
        raise RuntimeError("原生结构超出采集范围或缺失")
    if data.get("property", "") != (field or ""):
        raise RuntimeError("原生属性范围与委派不符")
    if field:
        el = data["elements"][0]
        if (len(data["elements"]) != 1 or not isinstance(el, dict) or el.get("controlType") != "Property"
                or not isinstance(el.get("value"), str)):
            raise RuntimeError("原生属性回执无效")
        value = el["value"][:160]
        if field in ("focused", "selected", "enabled"):
            if value not in ("true", "false"):
                raise RuntimeError("原生逻辑属性值无效")
            value = value == "true"
        current = [{field: value}]
    else:
        current = [_control(e) for e in data["elements"]]
    return current


class StructureChannel:
    def __init__(self, read, connection, window, revision, scope=None, *, has_media=False, seed=None):
        self.seed = seed
        self.has_media = has_media
        self.scope = validate_scope(scope) if scope is not None else {}
        self.read, self.connection = read, connection
        self.window, self.revision = dict(window), revision
        self.previous = None
        self.ready = None
        self.sequence = self.consumed = 0
        self.next_read = 0
        self.interval = 1
        self.failures = 0
        self.pending = None
        self.stopped = False
        self.error = None
        self.watch_id = None
        self.stamp = ""
        self.raw = {}
        self.details = {}
        self.refs = {}
        self.ref_signatures = {}
        self.subscriptions = {}
        self.events = []
        self.signals = 0
        self.checked_at = 0
        self.extended = False
        self.availability = "pending"
        self._publication = asyncio.Lock()
        self._gap = False
        self.capabilities = {"scope": "property" if "property" in self.scope else "subtree" if self.scope else "window",
                             "property": self.scope.get("property"), "device_supported": None, "target_supported": None, "subscribed": False,
                             "reliable": False, "mode": "pending"}

    def reference(self, key):
        fingerprint = signature({**self.details, **self.raw}, key)
        if key not in self.refs or self.ref_signatures.get(key) != fingerprint:
            self.refs[key] = "s-" + uuid4().hex[:12]
            self.ref_signatures[key] = fingerprint
        return self.refs[key]

    def resolve(self, ref):
        for key, value in self.refs.items():
            if value == ref and (key in self.raw or key in self.details) and (
                    self.ref_signatures.get(key) == signature({**self.details, **self.raw}, key)):
                return key
        raise ValueError("结构短引用已失效或不属于当前委派，请重新查询")

    def _target(self):
        return {"windowId": self.window["window_id"], "processId": self.window["process_id"],
                "className": self.window["class_name"]}

    def _valid(self, cycle):
        return not self.stopped and not cycle.closed and not cycle.capture_stopped and cycle.state.get("state") == "running"

    async def _record(self, cycle, captured, content, *, deliver=False):
        async with self._publication:
            at = time()
            row = {"device_time_ms": captured, "sequence": self.sequence + 1, "revision": self.revision,
                   "cycle_id": cycle.cycle_id, "device_id": self.connection.device_id, "from": at, "to": at,
                   **content}
            archived = {key: value for key, value in row.items() if key != "ref"}
            if "candidates" in row.get("event", {}):
                archived["event"] = {key: value for key, value in row["event"].items() if key != "candidates"}
                archived["event"]["candidate_count"] = len(row["event"]["candidates"])
            commit = asyncio.create_task(asyncio.to_thread(cycle.archive.add_structure, archived))
            try:
                await asyncio.shield(commit)
            except asyncio.CancelledError:
                await commit
            self.sequence += 1
            if deliver and self._valid(cycle):
                # 普通数值变化合并为最新值；明确条件命中、失效、恢复等事件独立保留。
                if content.get("event", {}).get("kind") == "ordinary_progress":
                    self.events = [event for event in self.events if not (
                        event.get("subscription_id") == content.get("subscription_id") and
                        event.get("event", {}).get("kind") == "ordinary_progress")]
                self.events.append(row)
            return row

    def pending_rows(self):
        return ([self.ready] if self.ready else []) + list(self.events)

    def consume_rows(self, rows):
        sequences = {row["sequence"] for row in rows}
        self.consumed = max([self.consumed, *sequences])
        if self.ready is not None and self.ready["sequence"] in sequences:
            self.ready = None
        self.events = [row for row in self.events if row["sequence"] not in sequences]

    async def _extended_read(self, cycle, data, meta, stamp):
        self.extended = True
        captured = data.get("capturedAt")
        if type(captured) is not int or not 0 < captured < 253402300800000:
            raise ValueError("原生结构缺少设备采集时间")
        signals = meta.get("signals", 0)
        signal = type(signals) is int and signals > self.signals
        self.signals = signals if type(signals) is int else 0
        checked_at = meta.get("checkedAt")
        verified = type(checked_at) is int and checked_at > self.checked_at
        if verified:
            self.checked_at = checked_at
        elif checked_at is None:
            # 早期设备只提供变更时间；允许原有定期读取语义继续运行。
            verified = True
            checked_at = captured
        if stamp != self.stamp:
            controls = structure_controls(data, self.scope.get("property"))
            self.raw = {key: raw for raw in data["elements"] if (key := identity(raw))}
            self.previous = controls, meta.get("incomplete") is True
        incomplete = meta.get("incomplete") is True
        capability = ("partial" if incomplete else "available") if self.previous and (
            self.scope.get("property") or len(self.raw) > 1 or any(
                row.get("value") or row.get("controlType") not in ("Window", "Pane", "Other")
                for row in self.raw.values())) else "unavailable"
        if capability != self.availability:
            self.availability = capability
            self.capabilities["availability"] = capability
            hints = {"available": "控件可读，建议按需查询进度条、文本或状态。",
                     "partial": "部分控件可读，查询时注意截断和属性可用性。",
                     "unavailable": "未取得有用的控件，已有画面或程序音可继续。"}
            await self._record(cycle, captured, {"kind": "availability", "availability": capability,
                "controls": [], "incomplete": incomplete, "说明": hints[capability]}, deliver=True)
        if self.scope and stamp != self.stamp and self.previous:
            await self._record(cycle, captured, {"kind": "delegated_scope", "controls": self.previous[0],
                "incomplete": incomplete}, deliver=True)
        if self._gap:
            self._gap = False
            # 恢复后的首个实测值重新起算停滞时间，缺测时长不能算作无变化。
            for item in self.subscriptions.values():
                item.changed_at = monotonic()
            await self._record(cycle, captured, {"kind": "gap", "controls": [],
                "incomplete": incomplete, "说明": "结构观察恢复，期间存在采样缺口"}, deliver=True)
        for subscription in tuple(self.subscriptions.values()):
            if subscription.id not in self.subscriptions:
                continue
            current = self.raw
            event_time = checked_at if verified else captured
            target_in_scope = subscription.search is None and subscription.key in self.details and subscription.key not in self.raw
            if target_in_scope:
                try:
                    detail = await self.read(self.connection, uuid4().hex, "cua.watch", {"watchId": self.watch_id,
                        "query": {"elementId": subscription.key}}, timeout_seconds=5.)
                    if detail.get("snapshot") != self._target():
                        raise RuntimeError("原子树窗口身份已变化")
                    current = {**self.raw, **{key: raw for raw in detail.get("elements", []) if (key := identity(raw))}}
                    event_time = detail.get("capturedAt", captured)
                except Exception:
                    # 根树截断时局部查询失效不能据此声称控件消失。
                    if subscription.state != "unresolved":
                        subscription.state = "unresolved"
                        await self._record(cycle, captured, {"kind": "subscription", "subscription_id": subscription.id,
                            "event": {"kind": "invalidated", "reason": "局部控件失效，需要重新查询"},
                            "controls": [], "incomplete": True}, deliver=True)
                    continue
            elif not verified and not signal:
                continue
            if subscription.id not in self.subscriptions or not self._valid(cycle):
                continue
            affected = (signal and (meta.get("signalUnknown", True) or subscription.key is None or
                         subscription.key in meta.get("signalIds", [])))
            event = subscription.observe(current, incomplete, affected, self.reference)
            if event:
                if event["kind"] == "unverified" and type(meta.get("signalAt")) is int and meta["signalAt"] > 0:
                    event_time = meta["signalAt"]
                if (event["kind"] == "condition" and subscription.condition["type"] == "change"
                        and numeric(event.get("previous")) is not None and numeric(event.get("current")) is not None
                        and numeric(event["current"]) > numeric(event["previous"])):
                    event["kind"] = "ordinary_progress"
                await self._record(cycle, event_time, {"kind": "subscription", "subscription_id": subscription.id,
                      "event": event, "ref": subscription.ref, "property": subscription.field,
                      "condition": subscription.condition,
                    "controls": [], "incomplete": incomplete}, deliver=True)
        self.stamp = stamp

    async def query(self, cycle, *, ref=None, search=None, property=None):
        if property is not None and property not in PROPERTIES or search is not None and (
                not isinstance(search, str) or not 1 <= len(search) <= 160):
            raise ValueError("结构查询参数无效")
        if not self._valid(cycle):
            raise RuntimeError("当前结构观察未运行")
        if not self.extended or not self.watch_id:
            return {"availability": self.availability, "controls": [], "说明": "设备尚未完成结构能力探测"}
        key = self.resolve(ref) if ref is not None else None
        if self.scope.get("property"):
            if ref is not None or property not in (None, self.scope["property"]):
                raise ValueError("当前委派仅限指定控件属性")
            property = self.scope["property"]
        watch = self.watch_id
        data = await self.read(self.connection, uuid4().hex, "cua.watch", {"watchId": watch,
            "query": {**({"elementId": key} if key else {}), **({"property": property} if property else {})}},
            timeout_seconds=5.)
        if not self._valid(cycle) or watch != self.watch_id or data.get("snapshot") != self._target():
            raise RuntimeError("结构查证期间原委派范围失效")
        controls = structure_controls(data, property)
        captured = data.get("capturedAt")
        if type(captured) is not int or not 0 < captured < 253402300800000:
            raise RuntimeError("原生结构缺少设备采集时间")
        incomplete = data.get("cua", {}).get("incomplete") is True
        if not property:
            for control, raw in zip(controls, data["elements"]):
                key = identity(raw)
                if key:
                    if key not in self.raw:
                        if len(self.details) >= 512 and key not in self.details:
                            self.details.pop(next(iter(self.details)))
                        self.details[key] = raw
                    control["ref"] = self.reference(key)
                parent = raw.get("parentId")
                if parent in self.raw or parent in self.details:
                    control["parent"] = self.reference(parent)
                control["readable"] = [p for p in PROPERTIES if p in str(raw.get("readable", "")).split(",")]
            if search:
                controls = [row for row in controls if search.casefold() in
                            " ".join(str(row.get(k, "")) for k in ("role", "name", "value")).casefold()]
        # 归档只读证据，短引用仅在当前查询回执中出现。
        row = await self._record(cycle, captured, {"kind": "query", "incomplete": incomplete,
            "controls": [{k: v for k, v in control.items() if k not in ("ref", "parent")} for control in controls]})
        if not self._valid(cycle) or watch != self.watch_id:
            raise RuntimeError("结构查证期间原委派范围失效")
        return {"controls": controls, "availability": self.availability, "incomplete": incomplete,
                "captured_at": captured, "from": row["from"], "to": row["to"],
                "material_id": f"structure:{cycle.cycle_id}:{row['sequence']}", "sequence": row["sequence"],
                "cycle_id": cycle.cycle_id, "说明": "短引用仅属于当前任务和采集段；归档材料不能作为当前控件引用。"}

    async def watch(self, cycle, *, operation, subscription_id=None, ref=None, search=None, property=None, condition=None):
        if not self._valid(cycle):
            raise RuntimeError("当前结构观察未运行")
        if operation == "list":
            return {"subscriptions": [item.status() for item in self.subscriptions.values()]}
        if operation == "remove":
            if subscription_id not in self.subscriptions:
                raise ValueError("订阅编号无效或不属于当前任务")
            del self.subscriptions[subscription_id]
        elif operation == "add":
            if not self.extended or not self.watch_id:
                raise RuntimeError("设备尚未完成结构能力探测")
            if len(self.subscriptions) >= 16:
                raise ValueError("当前任务最多可维护16项条件订阅")
            if self.scope.get("property"):
                raise ValueError("固定属性委派已按原指定范围订阅")
            if search is not None and (ref is not None or not isinstance(search, str) or not 1 <= len(search) <= 160):
                raise ValueError("精确名称订阅须提供非空名称，且不得同时指定短引用")
            key = self.resolve(ref) if ref is not None else None
            if property is not None and (property not in PROPERTIES or key is None and search is None):
                raise ValueError("属性订阅需要当前任务明确的控件短引用")
            rows = self.raw if search is not None else {**self.details, **self.raw}
            item = Subscription(ref, key, property, validate_condition(condition), rows, search=search)
            # 当前已确认值作为起始基线；命中事件须等下一次实际核实，不能凭旧值直接发布。
            item.observe(rows, bool(self.previous and self.previous[1]), False, self.reference)
            item.matched = False
            self.subscriptions[item.id] = item
            return {"subscription_id": item.id, "subscriptions": [x.status() for x in self.subscriptions.values()]}
        else:
            raise ValueError("结构订阅仅支持add（添加）、remove（撤销）、list（列表）")
        return {"subscriptions": [item.status() for item in self.subscriptions.values()]}

    def schedule(self, cycle):
        if (self.stopped or cycle.closed or cycle.capture_stopped or cycle.state.get("state") != "running"
                or self.pending and not self.pending.done() or monotonic() < self.next_read):
            return
        self.watch_id = self.watch_id or uuid4().hex
        self.pending = asyncio.create_task(self._read(cycle, self.watch_id), name="observation-structure")

    async def _read(self, cycle, identity):
        try:
            data = await self.read(self.connection, uuid4().hex, "cua.watch", {
                **({"seed": self.seed} if self.seed else {}), **self.scope, "watchId": identity, "stamp": self.stamp, "windowId": self.window["window_id"],
                "processId": self.window["process_id"], "className": self.window["class_name"]}, timeout_seconds=5.)
            if (self.stopped or cycle.closed or cycle.capture_stopped or cycle.state.get("state") != "running"
                    or identity != self.watch_id):
                return
            if not isinstance(data, dict) or not isinstance(data.get("cua"), dict):
                raise RuntimeError("设备未能提供原生窗口结构")
            snapshot = data["snapshot"]
            if any(snapshot.get(k) != self.window[v] for k, v in (
                    ("windowId", "window_id"), ("processId", "process_id"), ("className", "class_name"))):
                self.capabilities.update(subscribed=False, reliable=False, target_supported=False, mode="stopped")
                self.error = "观察窗口身份已变化"
                if self.extended:
                    self.availability = "unavailable"
                    self.capabilities["availability"] = self.availability
                    await self._record(cycle, int(time()*1000), {"kind": "invalidated", "availability": "unavailable",
                        "controls": [], "incomplete": True, "说明": self.error}, deliver=True)
                else:
                    cycle.state["error"] = self.error
                self.stopped = True
                if self.extended:
                    await self._release()
                return
            if self.seed:
                self.capabilities["reused"] = data.get("reused") is True
                self.seed = None
            meta = data["cua"]
            stamp = data.get("stamp")
            if (not isinstance(stamp, str) or len(stamp) != 32 or not all(c in "0123456789abcdef" for c in stamp)
                    or data.get("changed") is not (stamp != self.stamp)
                    or type(meta.get("subscribed")) is not bool or type(meta.get("reliable")) is not bool
                    or type(meta.get("interval")) is not int or not 1 <= meta["interval"] <= 5):
                raise RuntimeError("原生结构订阅回执无效")
            self.capabilities.update(device_supported=True, target_supported=True, subscribed=meta["subscribed"],
                                     reliable=meta["subscribed"] and meta["reliable"],
                                     mode="events" if meta["subscribed"] else "calibration")
            self.failures = 0
            self.interval = meta["interval"]
            self.error = None
            if meta.get("version") == 2:
                await self._extended_read(cycle, data, meta, stamp)
                return
            if stamp == self.stamp:
                return
            current = structure_controls(data, self.scope.get("property"))
            incomplete = meta.get("incomplete") is True
            if (current, incomplete) == self.previous:
                self.stamp = stamp
                return
            captured = data.get("capturedAt")
            if type(captured) is not int or not 0 < captured < 253402300800000:
                raise ValueError("原生结构缺少设备采集时间")
            at = time()
            row = {"device_time_ms": captured, "sequence": self.sequence + 1, "revision": self.revision, "cycle_id": cycle.cycle_id,
                   "device_id": self.connection.device_id, "from": at, "to": at,
                   "controls": current, "incomplete": incomplete}
            # 并发暂停不取消已经开始的归档事务，避免同一序号重入时冲突。
            commit = asyncio.create_task(asyncio.to_thread(cycle.archive.add_structure, row))
            try:
                await asyncio.shield(commit)
            except asyncio.CancelledError:
                await commit
            self.sequence += 1
            if self.stopped or cycle.closed or cycle.capture_stopped:
                return
            self.ready = row
            self.stamp = stamp
            self.previous = current, incomplete
        except BufferError as error:
            self.error = cycle.state["error"] = str(error)[:240]
        except Exception as error:
            if self.stopped or identity != self.watch_id:
                return
            self.error = str(error)[:240]
            if self.extended:
                self._gap = True
                if self.availability != "unavailable":
                    self.availability = "unavailable"
                    self.capabilities["availability"] = "unavailable"
                    await self._record(cycle, int(time()*1000), {"kind": "availability", "availability": "unavailable",
                        "controls": [], "incomplete": True, "说明": "结构暂不可用，正在尝试恢复", "error": self.error},
                        deliver=True)
            self.capabilities.update(subscribed=False, reliable=False, mode="retry")
            self.interval = min(5, self.interval + 1)
            self.failures += 1
            lost_window = "WINDOW_CHANGED" in self.error
            permanent = any(code in self.error for code in ("CONTROL_CHANGED", "STALE_GENERATION",
                                                             "PROPERTY_UNAVAILABLE", "PERMISSION_DENIED"))
            only_structure = not self.has_media
            if lost_window or permanent or only_structure and self.failures >= 3 and not self.extended:
                self.capabilities.update(target_supported=False if permanent or lost_window else None, mode="stopped")
                if self.extended:
                    await self._record(cycle, int(time()*1000), {"kind": "invalidated", "availability": "unavailable",
                        "controls": [], "incomplete": True, "说明": self.error}, deliver=True)
                elif lost_window or only_structure:
                    cycle.state["error"] = self.error
                self.stopped = True
                await self._release()
        finally:
            self.next_read = monotonic() + self.interval

    def abort(self):
        self.stopped = True
        if self.pending:
            self.pending.cancel()

    async def pause(self):
        identity, self.watch_id = self.watch_id, None
        if self.pending:
            self.pending.cancel()
            await asyncio.gather(self.pending, return_exceptions=True)
        self.next_read = 0
        self.stamp = ""
        self.signals = 0
        self.checked_at = 0
        self._gap = self.extended
        self.capabilities.update(subscribed=False, reliable=False, mode="stopped" if self.stopped else "paused")
        if identity:
            await self._release(identity)

    async def _release(self, identity=None):
        if identity is None:
            identity, self.watch_id = self.watch_id, None
        if identity:
            try:
                await self.read(self.connection, uuid4().hex, "cua.watch", {"watchId": identity, "close": True},
                                timeout_seconds=2.)
            except Exception as error:
                # 断线时由原执行器的空闲租约回收，不向新设备发送旧订阅编号。
                self.error = str(error)[:240]

    async def close(self):
        self.abort()
        await self.pause()


class StructureTransport:
    """无声音及图像时只启动结构校准，沿用采集段的暂停和回收接口。"""
    def __init__(self, channel):
        self.channel = channel

    def bind(self, cycle):
        self.cycle = cycle

    async def open(self, cycle_id):
        return {"cycle_id": cycle_id, "state": "running"}

    def activate_receivers(self):
        self.channel.schedule(self.cycle)

    async def request(self, operation, **_):
        if operation not in ("pause", "resume"):
            raise ValueError("结构通道只支持暂停或恢复")
        return {"state": "paused" if operation == "pause" else "running"}

    def abort(self):
        self.channel.abort()

    async def close(self):
        await self.channel.close()

    stop_capture = close
