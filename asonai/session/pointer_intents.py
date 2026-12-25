"""当前交互端的真实鼠标意图。仅保存动作摘要，许可不跨程序、设备、重连或监听代次。"""
from dataclasses import dataclass
from hashlib import sha256
import json
from uuid import uuid4


def _digest(operation):
    return sha256(json.dumps(operation, ensure_ascii=False, sort_keys=True,
                             separators=(",", ":")).encode()).hexdigest()


def _gesture(operation):
    """仅将同一窗口的完整按下、移动、松开序列拆成原样单步，不能越过批次依赖。"""
    if operation["method"] != "batch":
        return ()
    steps = operation["params"]["steps"]
    if len(steps) < 3 or any("fromStep" in step for step in steps):
        return ()
    first, last = steps[0], steps[-1]
    start, end = first["params"], last["params"]
    if (first["method"] != "toggleMouse" or last["method"] != "toggleMouse"
            or start.get("direction") != "down" or end.get("direction") != "up"
            or start.get("mouseButton") != end.get("mouseButton")
            or not start.get("appHandle") or not start.get("windowId")
            or any(step["method"] != "mouseMove" for step in steps[1:-1])):
        return ()
    for step in steps:
        params = step["params"]
        if (params.get("useSystemInput") is not True or params.get("appHandle") != start["appHandle"]
                or params.get("windowId") != start["windowId"] or "elementId" in params):
            return ()
    # 松开不消耗授权，随时可以提前收尾。
    return tuple(_digest({**operation, **step}) for step in steps[:-1])


def pointer_steps(operation):
    """识别最终坐标滚轮和系统鼠标，松开始终按原持有表清理。"""
    steps = operation["params"]["steps"] if operation["method"] == "batch" else [operation]
    for step in steps:
        method, params = step["method"], step["params"]
        if method == "scroll" or (params.get("useSystemInput") is True and (
                method in {"click", "drag", "mouseMove"} or
                method == "toggleMouse" and params.get("direction") != "up")):
            yield step


def shared_lease(registry, device_id):
    """返回该端当前生效的交互租约。切换准备期不沿用旧端。"""
    active, device = registry.active, registry.interaction
    return active if device and device.device_id == device_id and active and active.device_id == device_id else None


@dataclass(frozen=True)
class Scope:
    execution: str  # 稳定根执行身份
    device: str  # 真实交互端
    connection: int  # 认证连接代次
    executor: int  # 执行器代次
    interaction: int  # 生效的监听代次
    digest: str  # 具体程序、窗口、动作及批次依赖的摘要
    owner: str  # 原生程序所有者


@dataclass
class Gesture:
    steps: tuple[str, ...]  # 用户同意的有序动作摘要
    index: int = 0  # 下一个可派发的位置
    running: str | None = None  # 等待原设备结算的请求


class PointerIntents:
    def __init__(self):
        self.scopes = {}
        self.proposals = {}
        self.gestures = {}

    def check(self, registry, connection, execution, operation, proposals, request_id=None, intent=None):
        steps = list(pointer_steps(operation))
        if not steps:
            return None
        active = registry.active
        device = registry.interaction
        if device is None or device.device_id != connection.device_id:
            return None
        if not active or active.device_id != connection.device_id:
            return "交互设备正在切换，本次真实鼠标操作未派发。"
        digest = _digest(operation)
        scope = Scope(execution, connection.device_id, connection.connection_generation,
                      connection.executor_generation, active.interaction_generation, digest, operation.get("owner", ""))
        if intent is not None:
            gesture = self.gestures.get(intent)
            old = self.scopes.get(intent)
            if not gesture or not old:
                return "原鼠标手势已结束或不可分步，未派发。"
            if (request_id and not gesture.running and old.execution == execution and old.device == scope.device
                    and old.connection == scope.connection and old.executor == scope.executor
                    and old.interaction == scope.interaction and old.owner == scope.owner
                    and gesture.steps[gesture.index] == digest):
                row = proposals.rows.get(self.proposals.get(intent))
                if row and proposals._bound(row) and row["reply"] == "同意":
                    gesture.running = request_id
                    return None
            return "原意图尚未同意、上步未结算或动作与原轨迹不符，未派发。核对原回执，不重放。"
        for key, old in list(self.scopes.items()):
            if old.execution != execution or old.interaction != scope.interaction or (
                    old.device == scope.device and (old.connection, old.executor) != (scope.connection, scope.executor)):
                self.drop(key)
            elif old == scope:
                gesture = self.gestures.get(key)
                if gesture and (gesture.running or gesture.index):
                    return "原手势已开始，整批未重新派发。请核对原请求，禁止重放。"
                row = proposals.rows.get(self.proposals.get(key))
                if row and proposals._bound(row):
                    if row["reply"] == "同意":
                        self.drop(key)
                        return None
                    if row["reply"]:
                        self.drop(key)
                        return "用户未同意该真实鼠标意图，未派发。按最新指令处理。"
                    return "真实鼠标意图待答，未派发。无需重复提问，可继续独立工作。"
                return self.hint(key)
        key = uuid4().hex
        self.scopes[key] = scope
        if path := _gesture(operation):
            self.gestures[key] = Gesture(path)
        return self.hint(key)

    def settle(self, request_id, succeeded):
        for key, gesture in list(self.gestures.items()):
            if gesture.running != request_id:
                continue
            if not succeeded or gesture.index+1 == len(gesture.steps):
                self.drop(key)
            else:
                gesture.index += 1
                gesture.running = None

    def finish(self, owner, *, held_only=False):
        for key, scope in list(self.scopes.items()):
            gesture = self.gestures.get(key)
            if scope.owner == owner and (not held_only or gesture and (gesture.index or gesture.running)):
                self.drop(key)

    @staticmethod
    def hint(key):
        return f"共享设备真实鼠标未派发。可改用后台控件，或用 propose_action（意图询问）携带 pointer_intent（鼠标意图编号）{key} 说明设备、对象、目的和影响。"

    def drop(self, key):
        self.gestures.pop(key, None)
        self.scopes.pop(key, None)
        self.proposals.pop(key, None)

    def stale(self, registry):
        for key, scope in list(self.scopes.items()):
            lease = shared_lease(registry, scope.device)
            if not lease or (lease.connection_generation, lease.executor_generation, lease.interaction_generation) != (
                    scope.connection, scope.executor, scope.interaction):
                yield key

    def bind(self, key, session, registry, proposals, payload, run_seq):
        scope = self.scopes.get(key)
        device, lease = registry.interaction, registry.active
        if not scope or not device or not lease or (
                session.execution_id, device.device_id, device.connection_generation,
                device.executor_generation, lease.interaction_generation) != (
                scope.execution, scope.device, scope.connection, scope.executor, scope.interaction):
            return {"result": "stale"}
        prior = proposals.rows.get(self.proposals.get(key))
        if prior and proposals._bound(prior):
            return {"result": "duplicate", **proposals._view(prior)}
        question = f"允许在当前交互设备 {device.name or device.device_id} 使用真实鼠标吗？" + payload["question"]
        if key in self.gestures:
            question += "（仅本次预定拖动轨迹，可连续分步执行，松开即结束。）"
        receipt = proposals.create({**payload, "question": question}, run_seq)
        if receipt["result"] == "accepted":
            self.proposals[key] = receipt["proposal_id"]
        return receipt
