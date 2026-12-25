"""受托结构条件、短引用与独立订阅。仅处理原始结构采样中的只读属性。"""
from copy import deepcopy
import math
import re
from time import monotonic
from uuid import uuid4

PROPERTIES = ("name", "value", "enabled", "focused", "selected", "toggle", "expansion")
COMBINATIONS = ("all", "any")
MISSING = object()


def numeric(value):
    if isinstance(value, bool) or value is MISSING or value is None:
        return None
    try:
        result = float(str(value).rstrip("%"))
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def validate_condition(value, depth=0):
    if value is None:
        return {"type": "change"}
    if not isinstance(value, dict) or depth > 3:
        raise ValueError("结构条件格式无效")
    kind = value.get("type")
    fields = {"change": (), "subtree": (), "appear": (), "disappear": (),
              "equals": ("value",), "range": ("min", "max"), "stall": ("seconds",),
              "regress": (), "all": ("conditions",), "any": ("conditions",)}
    if not isinstance(kind, str) or kind not in fields or set(value) - {"type", *fields[kind]}:
        raise ValueError("结构条件类型或参数无效")
    condition = deepcopy(value)
    if kind == "equals" and (type(value.get("value")) not in (str, int, float, bool) or
                             isinstance(value["value"], str) and len(value["value"]) > 160 or
                             type(value["value"]) in (int, float) and numeric(value["value"]) is None):
        raise ValueError("指定值无效")
    if kind == "range":
        lower, upper = value.get("min"), value.get("max")
        if all(v is None for v in (lower, upper)) or any(v is not None and (type(v) not in (int, float) or
                numeric(v) is None) for v in (lower, upper)) or lower is not None and upper is not None and lower > upper:
            raise ValueError("数值范围无效")
        condition = {key: val for key, val in condition.items() if val is not None}
    if kind == "stall" and (type(value.get("seconds")) not in (int, float) or
                              not 1 <= value["seconds"] <= 86400):
        raise ValueError("停滞时间须为1至86400秒")
    if kind in COMBINATIONS:
        children = value.get("conditions")
        if not isinstance(children, list) or not 1 <= len(children) <= 8:
            raise ValueError("组合条件须包含1至8项")
        condition["conditions"] = [validate_condition(c, depth+1) for c in children]
    return condition


def match(condition, old, new, age):
    kind = condition["type"]
    if kind in COMBINATIONS:
        matches = [match(c, old, new, age) for c in condition["conditions"]]
        return all(matches) if kind == "all" else any(matches)
    if kind == "appear":
        return old is MISSING and new is not MISSING
    if kind == "disappear":
        return old is not MISSING and new is MISSING
    if new is MISSING:
        return False
    if kind in ("change", "subtree"):
        return old is not MISSING and old != new
    if kind == "equals":
        target = condition["value"]
        if isinstance(target, bool) or isinstance(new, bool):
            return new is target
        return new == target or type(target) in (int, float) and numeric(new) == numeric(target)
    if kind == "stall":
        return old is not MISSING and age >= condition["seconds"]
    number, previous = numeric(new), numeric(old)
    if number is None:
        return False
    if kind == "regress":
        return previous is not None and number < previous
    return condition.get("min", -math.inf) <= number <= condition.get("max", math.inf)


def identity(row):
    value = row.get("elementId", "")
    return value if isinstance(value, str) and len(value) <= 512 and re.fullmatch(r"-?[0-9]+(?:\.-?[0-9]+)*", value) else None


def signature(rows, key):
    """重建时要求稳定自动化标识和父级业务线索；同名兄弟禁止猜测。"""
    seen, lineage = set(), []
    while key in rows and key not in seen:
        seen.add(key)
        raw = rows[key]
        automation = raw.get("automationId", "")
        lineage.append((automation, raw.get("controlType"), "" if automation else raw.get("name")))
        key = raw.get("parentId")
    return tuple(lineage)


class Subscription:
    def __init__(self, ref, key, field, condition, rows, search=None):
        self.id = uuid4().hex
        self.ref, self.key, self.field, self.condition = ref, key, field, condition
        self.search = search
        self.signature = signature(rows, key)
        self.value = MISSING
        self.changed_at = monotonic()
        self.matched = False
        self.state = "pending"
        self.gap = False

    def status(self):
        return {"subscription_id": self.id, "ref": self.ref, "property": self.field,
                "condition": self.condition, "state": self.state, "search": self.search,
                "latest": None if self.value is MISSING else self.value}

    def observe(self, rows, incomplete, signal, reference):
        now = monotonic()
        old = self.value
        if self.search is not None:
            candidates = [key for key, row in rows.items() if row.get("name") == self.search]
            if incomplete:
                # 截断时不能证明唯一性或不存在。
                return None
            if len(candidates) > 1:
                if self.state == "ambiguous":
                    return None
                self.state = "ambiguous"
                self.value = MISSING
                self.matched = False
                return {"kind": "invalidated", "previous": None if old is MISSING else old,
                        "current": None, "reason": "名称匹配多项，未自动绑定",
                        "candidates": [reference(key) for key in candidates]}
            if not candidates:
                self.key, self.ref = None, None
                self.value = MISSING
                self.matched = False
                self.state = "waiting"
                if match(self.condition, old, MISSING, 0):
                    return {"kind": "condition", "previous": old, "current": None,
                            "reason": "已核实控件消失"}
                return None
            self.key = candidates[0]
            self.ref = reference(self.key)
            if self.state == "ambiguous":
                self.gap = True
        elif self.key is not None and self.key in rows and self.field == "name" and self.signature and (
                (current_signature := signature(rows, self.key)) and
                current_signature[0][:2] == self.signature[0][:2] and
                current_signature[1:] == self.signature[1:]):
            # 名称正是所订阅属性时，原代次相同运行时身份可继续读取该变化。
            self.signature = current_signature
            self.ref = reference(self.key)
        elif self.key is not None and (self.key not in rows or
                self.signature and signature(rows, self.key) != self.signature):
            if incomplete:
                return None
            candidates = [key for key in rows if self.signature and self.signature[0][0] and
                          signature(rows, key) == self.signature]
            if len(candidates) == 1:
                self.key = candidates[0]
                self.ref = reference(self.key)
                self.gap = True
            else:
                if self.state != "unresolved":
                    self.state = "unresolved"
                    self.value = MISSING
                    self.matched = False
                    return {"kind": "disappeared" if match(self.condition, old, MISSING, 0) else "invalidated",
                            "previous": None if old is MISSING else old, "current": None,
                            "reason": "原控件不再可读且没有唯一匹配", "candidates": [reference(k) for k in candidates]}
                return None
        raw = rows.get(self.key, {})
        if self.field:
            if ("readable" in raw and self.field not in str(raw["readable"]).split(",")) or self.field not in raw:
                if self.state != "property_unavailable":
                    self.state = "property_unavailable"
                    return {"kind": "invalidated", "previous": None if old is MISSING else old,
                            "current": None, "reason": "目标属性暂不可读取"}
                return None
            current = raw.get(self.field, MISSING)
        else:
            descendants = {self.key}
            for key, row in rows.items():
                if row.get("parentId") in descendants or self.key is None:
                    descendants.add(key)
            current = [{k: row.get(k) for k in ("controlType", "name", "value", "enabled", "focused", "selected", "toggle", "expansion")}
                       for key, row in rows.items() if key in descendants]
        if self.state in ("unresolved", "property_unavailable"):
            self.gap = True
        if self.gap or old is MISSING or current != old:
            self.changed_at = now
        self.value = current
        hit = match(self.condition, old, current, now-self.changed_at)
        previous_match, self.matched = self.matched, hit
        self.state = "active"
        result = {"previous": None if old is MISSING else old, "current": current}
        if self.gap:
            self.gap = False
            return {"kind": "recovered", **result, "condition_met": hit,
                    "reason": "同一业务线索唯一匹配，重新连接后存在采样缺口" + ("，当前条件已命中" if hit else "")}
        if hit and (not previous_match or self.condition["type"] in ("change", "subtree", "regress")):
            return {"kind": "condition", **result, "reason": "已核实条件命中"}
        if signal and current == old and self.condition["type"] == "change":
            return {"kind": "unverified", **result, "reason": "发生过变化，内容未核实"}
        return None
