"""根代理动作询问。会话保存待答问题，新卡片可唤醒，界面决定随步送达。"""
import asyncio
from uuid import uuid4
import logging
from .pointer_intents import PointerIntents


class RootActionProposals:
    def __init__(self, runtime):
        self.pointer_intents = PointerIntents()
        self.runtime = runtime
        self.ledger = runtime.history
        self.mailbox = self.ledger.secondary_mailbox
        self.mailbox.on_consume(self._acknowledge)

    @property
    def rows(self):
        return self.ledger.session_state.get("root_proposals", {})

    def _bound(self, row):
        session = self.runtime.shadow_session
        if row.get("permission_review"):
            return False
        return (session is not None and not row.get("desktop_handoff")
                and row["root_id"] == session.dsh_session_id
                and row["epoch"] == self.ledger.shadow_context_epoch == session.epoch
                and row["voice_id"] == session.voice_session_id)

    def pending(self):
        return [{"proposal_id": row["id"], "question": row["question"], "run_seq": row["run_seq"]}
                for row in self.rows.values() if row["reply"] is None and self._bound(row)]

    def cancel_pointer_intents(self, keys=None):
        """原答复保留，尚未答复的鼠标询问在主动停听时退役。"""
        changed = False
        for key in list(self.pointer_intents.scopes if keys is None else keys):
            row = self.rows.get(self.pointer_intents.proposals.get(key))
            self.pointer_intents.drop(key)
            if row and row["reply"] is None:
                self.mailbox.invalidate(row["scope"])
                row.update(reply="已取消", unread=False)
                changed = True
        if changed:
            self.ledger.persist_state()

    @staticmethod
    def _view(row):
        return {"proposal_id": row["id"], "question": row["question"],
                "status": row["reply"] or "待答", "source": row["source"]}


    def _publish(self, row):
        row["scope"] = self.mailbox.new_scope()
        self.mailbox.publish(source="root", kind="action_proposal", payload=self._view(row),
                             scope=row["scope"], coalesce_key=row["id"], wake=row["reply"] is None)

    def restore_unread(self):
        """录音结束会清理临时信箱，新语音实例只补投还没读过的版本。"""
        for row in self.rows.values():
            if row["unread"] and self._bound(row) and not self.mailbox.scope_valid(row["scope"]):
                self._publish(row)

    def _acknowledge(self, captured):
        changed = False
        for item in captured.values():
            if item["kind"] != "action_proposal":
                continue
            row = self.rows.get(item["payload"]["proposal_id"])
            if row and row["scope"] == item["scope"] and row["unread"]:
                row["unread"] = False
                changed = True
        if changed:
            self.ledger.persist_state()

    def create(self, payload, run_seq):
        question = payload["question"]
        rows = self.ledger.session_state.setdefault("root_proposals", {})
        for row in rows.values():
            if row["request_id"] == payload["request_id"] and self._bound(row):
                if row["question"] != question or row["activation"] != payload["activation_id"]:
                    return {"result": "conflict"}
                return {"result": "duplicate", **self._view(row)}
        row = {"id": uuid4().hex, "request_id": payload["request_id"],
               "root_id": payload["dsh_session_id"], "voice_id": payload["voice_session_id"],
               "epoch": payload["epoch"], "activation": payload["activation_id"], "run_seq": run_seq,
               "watermark": self.ledger.conversation.latest_seq, "question": question,
               "reply": None, "source": "根代理", "unread": True}
        rows[row["id"]] = row
        self._publish(row)
        # 已送达的终态只保留近期重试回执。待答及主语音尚未看到的决定继续保留。
        settled = [key for key, item in rows.items() if item["reply"] and not item["unread"]
                   and item["run_seq"] != run_seq]
        for key in settled[:-128]:
            self.mailbox.invalidate(rows.pop(key)["scope"])
        self.ledger.persist_state()
        return {"result": "accepted", **self._view(row)}

    def voice_target(self, turn_id, *, arriving=False):
        return next(iter(self.voice_targets(turn_id, arriving=arriving)), None)

    def voice_targets(self, turn_id, *, arriving=False):
        """冻结本次可答的原询问。提问前的话和同一发言的重复精修均不能决定下一项。"""
        if not turn_id or not self.rows:
            return []
        # 识别事件可以先于控制器向交流列表提交用户行。首次收到原话时就固定当时的对象。
        user_seq = next((entry["seq"] for entry in reversed(self.ledger.conversation.entries)
                         if entry.get("kind") == "user_turn" and entry.get("turn_id") == turn_id),
                        self.ledger.conversation.latest_seq + 1 if arriving else None)
        targets = []
        if user_seq is None:
            return targets
        for row in self.rows.values():
            if self._bound(row) and row["watermark"] < user_seq:
                # 用户说话时排在前面的卡片若已被点击，同一发言的迟到精修不能顺延到下一张。
                if row["reply"] is not None:
                    if row["settled_seq"] >= user_seq:
                        return targets
                    continue
                targets.append({"proposal_id": row["id"], "question": row["question"], "run_seq": row["run_seq"]})
        return targets

    def is_pending(self, target):
        row = self.rows.get(target["proposal_id"])
        return row is not None and row["reply"] is None and self._bound(row)

    async def reply(self, proposal_id, run_seq, decision, *, turn_id=None, voice_receipt=None):
        row = self.rows.get(proposal_id)
        if not row or row["run_seq"] != run_seq or not self._bound(row):
            return {"result": "stale"}
        if row["reply"] is not None:
            return {"result": "duplicate" if row["reply"] == decision else "stale"}
        root_mailbox = self.runtime.root_mailbox
        if root_mailbox is None or root_mailbox.closed:
            return {"result": "unavailable"}
        if decision not in ("同意", "拒绝", "修改") or (decision == "修改" and not turn_id):
            return {"result": "conflict"}
        # 到第一个 await（异步让出点）前完成唯一决定、账本写入和根信箱触发。
        self.mailbox.invalidate(row["scope"])
        row.update(reply=decision, source="主语音" if turn_id else "界面", unread=not turn_id,
                   settled_seq=self.ledger.conversation.latest_seq)
        if not turn_id:
            self._publish(row)
        fact = self._view(row)
        if turn_id:
            fact["turn_id"] = turn_id
        self.ledger.commit_root_proposal_reply(fact, root_mailbox)
        if voice_receipt is not None:
            voice_receipt({"result": "accepted"})
        try:
            await self.runtime.publish_shadow_product()
        except Exception:
            logging.getLogger(__name__).exception("root_proposal.product_projection_failed")
        return {"result": "accepted"}
