"""每个代理会话一份待办副本、一个修订水位和一个信箱作用域。"""
from copy import deepcopy
import json


class VoiceChecklists:
    def __init__(self):
        self.rows = {}
        self.scopes = {}
        self.mailbox = None
        self.latest = None

    def clear(self):
        if self.mailbox is not None:
            for scope in self.scopes.values():
                self.mailbox.invalidate(scope)
        self.rows.clear()
        self.scopes.clear()
        self.mailbox = self.latest = None

    def accept(self, row, mailbox):
        if (not isinstance(row, dict) or not all(isinstance(row.get(k), str) and row[k]
                for k in ("id", "run", "title", "state")) or row.get("role") not in ("root", "research")
                or ("activation" in row and not isinstance(row["activation"], str))
                or ("basedOn" in row and (type(row["basedOn"]) is not int or row["basedOn"] < 0))
                or type(row.get("revision")) is not int or row["revision"] < 1
                or ("summary" in row and (not isinstance(row["summary"], str) or not row["summary"].strip()))
                or not isinstance(row.get("todos"), list) or any(not isinstance(item, dict)
                or not isinstance(item.get("content"), str) or not item["content"].strip()
                or item.get("status") not in ("pending", "in_progress", "completed", "blocked", "waiting") for item in row["todos"])):
            raise ValueError("单份代理清单字段无效")
        if self.mailbox is not mailbox:
            self.clear()
            self.mailbox = mailbox
        owner = row["id"]
        previous = self.rows.get(owner)
        scope = self.scopes.get(owner)
        if previous:
            if row["revision"] < previous["revision"]:
                return False
            if row["revision"] == previous["revision"]:
                if row != previous:
                    raise ValueError("同一会话清单修订正文不一致")
                if mailbox.scope_valid(scope):
                    return False
            if row["run"] != previous["run"] or row.get("activation") != previous.get("activation"):
                mailbox.invalidate(scope)
        if not mailbox.scope_valid(scope):
            self.scopes[owner] = scope = mailbox.new_scope()
        if previous and row["revision"] > previous["revision"] and all(
                row.get(k) == previous.get(k) for k in ("run", "activation", "title", "summary", "state", "todos")):
            self.rows[owner] = deepcopy(row)
            return True
        # 宿主通过清单分项报告受阻。已交付的正式结算不再追加同一通知。
        def blocked_items(value):
            if not value or value["state"] not in {"reported", "blocked"}:
                return set()
            return {task["content"] for task in value["todos"] if task["status"] == "blocked"}

        blocked = blocked_items(row)
        same_run = previous and previous["run"] == row["run"] and previous.get("activation") == row.get("activation")
        wake = bool(blocked - (blocked_items(previous) if same_run else set()))
        if blocked and not wake:
            wake = mailbox.has_wake(scope)
        history = {k: row[k] for k in ("title", "state", "summary") if k in row}
        mailbox.publish(source="agent_checklists", wake=wake, metadata={"history": history},
                        kind="agent_checklist", scope=scope, coalesce_key=owner,
                        payload={"id": owner, "revision": row["revision"], "role": row["role"]})
        self.rows[owner] = deepcopy(row)
        self.latest = owner
        return True

    def display_rows(self, activation=None):
        """只复制展示字段，排除信箱水位、内部回执及未声明的附加数据。"""
        return [
            {**{k: row[k] for k in ("id", "role", "run", "revision", "title", "state", "summary")
                if k in row},
             "todos": [{"content": item["content"], "status": item["status"]} for item in row["todos"]]}
            for row in sorted(self.rows.values(), key=lambda row: row["role"] != "root")
            if not (activation and row["role"] == "root" and row.get("activation") != activation
                    and row["state"] in {"completed", "cancelled", "failed", "interrupted", "stopped"})
        ]

    def progress(self):
        if self.latest is None:
            return {}
        row = self.rows[self.latest]
        states = {"completed": "已完成", "cancelled": "已取消", "failed": "失败", "interrupted": "已中断",
                  "paused": "已暂停", "blocked": "受阻", "stopped": "已停止"}
        text = states.get(row["state"]) or row.get("summary") or "、".join(
            item["content"] for item in row["todos"] if item["status"] in ("in_progress", "waiting", "blocked"))
        if row["state"] in ("blocked", "paused") and row.get("summary"):
            text += " · " + row["summary"]
        return {"id": row["id"], "revision": row["revision"], "text": (row["title"] + " · " + (text or "清单已更新"))[:512]}


def checklist_page(snapshot, arguments):
    """首页可读目录或单份清单。续页固定该目录或指定会话自己的修订。"""
    revision = snapshot["revision"]
    if arguments.get("revision") not in (None, 0, revision):
        raise ValueError("清单已更新，请从首页读取最新版本")
    key = "checklist" if arguments.get("id") else "entries"
    value = snapshot[key]
    if key == "checklist" and arguments.get("voice_projection"):
        # 只裁剪主语音副本。修订保留在外层，原始清单仍供工作台及读取校验使用。
        value = {k: value[k] for k in ("role", "title", "state", "summary", "todos") if k in value}
    body = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    offset, limit = arguments.get("offset", 0), arguments.get("limit", 2000)
    end = offset + limit
    result = {"source": "checklist", "revision": revision, "next_offset": end if end < len(body) else None}
    if offset == 0 and len(body) <= limit:
        return {**result, key: value}
    return {**result, "body": body[offset:end], "total": len(body)}
