"""主语音交互合同。短号仅定位本次冻结对象，执行仍须经过原服务复核。"""
import asyncio
from copy import deepcopy
from dataclasses import dataclass, field
import json

from .decision_envelope import ActionContractError, _validate_schema_subset
from .display_decision import DISPLAY_SCHEMA, parse_display
from ..core.events import utc_now_iso
from ..session.contracts import ToolExchange


def fields(**props):
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def diary_text(row):
    """仅向主语音公开采集时间与观察事实。"""
    ranges = [{k: span[k] for k in ("from", "to") if k in span}
              for span in row.get("ranges", [])]
    return {"记录时间": row["recorded_at"], "采集时间": ranges, "观察发现": row["text"]}


def extra_definitions():
    ref = {"type": "integer", "minimum": 1, "description": "本次短编号"}
    return [
        {"name": "read_material", "description": "按ref（资料短号）读取一页。观察日记按任务只返回上次正式读取后的新记录，已读原文进入交流历史。更多内容用续页短号。",
         "parameters": fields(ref=ref)},
        {"name": "resolve_requests", "description": "按用户原话答复本次可答的动作询问，未列询问不处理。",
         "parameters": fields(decisions={"type": "array", "minItems": 1, "items": fields(
             id=ref, decision={"type": "string", "enum": ["同意", "拒绝", "修改"]})})},
        {"name": "display", "description": "独立展示或清除图文，不操作时省略。",
         "parameters": deepcopy(DISPLAY_SCHEMA["items"])},
    ]


@dataclass
class View:
    turn: str
    revision: int
    speech_epoch: int
    text: tuple
    refs: dict = field(default_factory=dict)
    targets: dict = field(default_factory=dict)
    display: object = None
    active: dict = field(default_factory=dict)
    materials: dict = field(default_factory=dict)
    scope: str = ""
    sources: dict = field(default_factory=dict)  # 识别来源与冻结正文。
    changes: tuple = ()  # 本次环境事实。
    user_input_required: bool = False  # 本次冻结的待答标记。


class Interaction:
    def __init__(self):
        self.numbers = {}
        self.serial = 0
        self.pages = {}
        self.pending = set()
        self.temporary = {}
        self.applied = {}

    def number(self, key):
        if len(self.numbers) > 4096 and key not in self.numbers:
            self.numbers.pop(next(iter(self.numbers)))
        if key not in self.numbers:
            self.serial += 1
            self.numbers[key] = self.serial
        return self.numbers[key]

    def freeze(self, ep, turn, kinds, shadow, activity):
        current = ep.inputs.get(turn, {})
        view = View(turn, current.get("input_revision", 0), ep._user_speech_epoch,
                    (current.get("text", ""), current.get("refined_text", "")))
        view.scope = ep.listening.scope
        if turn and current and set(kinds) & {"USER_SEGMENT_UPDATED", "USER_INPUT_FINALIZED", "USER_INPUT_REFINED"}:
            view.sources[turn] = view.text
        reg = ep.registry
        catalog = []
        def add(title, spec, summary=""):
            number = self.number(("资料", json.dumps(spec, sort_keys=True, ensure_ascii=False)))
            view.refs[number] = spec
            catalog.append({"ref": number, "title": title, "summary": summary})
            return number

        refs = getattr(reg, "reference_materials", None)
        for row in refs.snapshot()["items"] if refs else ():
            if row["source"] == "device":
                continue
            if row["has_body"]:
                add(row["title"], dict(source=row["source"], id=row["id"], revision=row["revision"],
                    offset=0, limit=2000), row["summary"])
            else:
                catalog.append({"title": row["title"], "summary": row["summary"]})
        device = getattr(reg, "device_materials", None)
        for row in getattr(device, "directory", []):
            sections = {}
            for section in row["sections"]:
                spec = dict(source="device", id=row["id"], section=section, revision=0, offset=0,
                            limit=1 if section == "clipboard" else 100)
                number = self.number(("设备", row["id"], section, row["revision"]))
                view.refs[number] = spec
                sections[section] = number
            catalog.append({"设备": row["title"], "摘要": row["summary"], "分项短号": sections})
        states = {"running": "进行中", "completed": "已完成", "blocked": "受阻", "stopped": "已停止", "paused": "已暂停"}
        for row in ep.ledger.diary_slots():
            add(f"观察日记 · 任务{row['task_id']} · {row['focus']}",
                dict(source="diary", instance=row["instance"]),
                f"{states.get(row['status'], row['status'])}，未读{row['unread']}条，最近更新{row['updated_at']}")
        port = getattr(reg, "research_port", None)
        rows = getattr(getattr(port, "checklists", None), "rows", {})
        states = []
        for row in sorted(rows.values(), key=lambda r: r["role"] != "root"):
            spec = dict(source="checklist", id=row["id"], revision=row["revision"],
                        activation=row.get("activation"), run=row.get("run"))
            if not self._current_checklist(ep, spec):
                continue
            number = add(row["title"], spec)
            if len(states) < 4:
                states.append({"来源": row["title"], "ref": number, "状态": row["state"],
                    "摘要": row.get("summary", "")[:240],
                    "分项": [[t["status"], t["content"][:96]] for t in row["todos"][:5]]})
        if shadow is not None:
            view.user_input_required = bool(shadow.get("user_input_required"))
            if shadow.get("active") and not any(r.get("role") == "root" and
                    r.get("activation") == getattr(port, "execution_id", ep.ledger.shadow_activation_id) and r.get("activation")
                    for r in rows.values()):
                states.insert(0, {"来源": "根代理", "状态": "后台运行中，尚无已确认进度"})
            shadow["任务状态"] = states
        if activity and activity.get("activation_id") == ep.ledger.shadow_activation_id:
            add("本次后台活动详情", dict(source="activity", activation=activity["activation_id"]))
        for number, spec in list(self.pages.items()):
            if spec.get("source") == "checklist" and not self._current_checklist(ep, spec):
                del self.pages[number]
                continue
            view.refs[number] = spec
            catalog.append({"ref": number, "名称": "续页"})
        can_answer = bool(any(view.text) and ep.evidence_admitted(turn))
        questions = []
        if getattr(ep, "root_proposals", None):
            for target in current.get("_proposal_targets", []):
                if not ep.root_proposals.is_pending(target):
                    continue
                num = self.number(("询问", target["proposal_id"]))
                if can_answer:
                    view.targets[num] = ("询问", target)
                questions.append({"id": num, "询问": target["question"], "可答": bool(can_answer),
                                  "允许": ["同意", "拒绝", "修改"]})
        info = {"items": catalog, "待确认事项": questions}
        # 读取完成到本次冻结之间，清单可能已换运行或修订。
        temp = []
        for key, (scope, value, checklist) in list(self.temporary.items()):
            if (checklist is None and scope != ep.ledger.shadow_activation_id) or (
                    checklist is not None and not self._current_checklist(ep, checklist)):
                del self.temporary[key]
                continue
            temp.append(value)
        if temp:
            info["本次临时资料"] = temp
        view.active = {"read_material": bool(view.refs), "resolve_requests": bool(view.targets),
                       "display": getattr(ep, "floating_display", None) is not None}
        view.materials = deepcopy(info)
        self.view = view
        return info

    @staticmethod
    def _current_checklist(ep, spec):
        port = getattr(ep.registry, "research_port", None)
        row = getattr(getattr(port, "checklists", None), "rows", {}).get(spec["id"])
        return bool(row and row.get("revision") == spec["revision"]
                    and row.get("run") == spec.get("run") and row.get("activation") == spec.get("activation")
                    and (row.get("role") != "root" or
                         (row.get("activation") and row["activation"] == getattr(port, "execution_id", ep.ledger.shadow_activation_id))))

    async def read(self, ep, identity, view, args, key):
        spec = dict(view.refs.get(args.get("ref"), {}))
        source = spec.get("source")
        if not source or set(args) != {"ref"}:
            raise ValueError("请使用本次有效资料短号")
        token = json.dumps(spec, sort_keys=True)
        if token in self.pending:
            return "已有同页读取在途"
        if ep.closed or ep.input_scope_closed or ep.episode_id != identity[0] or ep.listening.scope != view.scope:
            return "读取作用域失效"
        activation = ep.ledger.shadow_activation_id
        if source == "checklist" and not self._current_checklist(ep, spec):
            return "清单已更新或运行已结束"
        self.pending.add(token)
        try:
            port = ep.registry
            if source == "activity":
                data = port.shadow_observation_snapshot()
                if not data or data["activation_id"] != spec["activation"]:
                    raise ValueError("活动已失效")
                self.temporary[key] = (data["activation_id"], data["text"], None)
                ep._wake("RESEARCH_CARD_READY", turn_id=view.turn)
                return "活动详情就绪，仅供本次读取"
            if source == "diary":
                instance = spec["instance"]
                page = ep.ledger.read_diary_page(instance)
                result = {"观察日记": [diary_text(row) for row in page["items"]] or "暂无新增记录"}
                if page["more"]:
                    result["续页短号"] = args["ref"]
                exchange = ToolExchange("read_material", args, result, utc_now_iso(), identity[0], key)
                ep.ledger.commit_diary_page(exchange, instance, page["through"])
                ep._wake("RESEARCH_CARD_READY", turn_id=view.turn)
                return "观察日记已返回"
            if source == "device":
                device = port.device_materials
                task = device.prepare(spec)
                await asyncio.wait_for(asyncio.shield(task), 10)
                if ep.input_scope_closed or ep.closed or ep.episode_id != identity[0] or ep.listening.scope != view.scope:
                    return "读取作用域失效"
                result, image = device.ready(spec, target=task.device_target)
                if result.get("status") != "ready" or result.get("refresh_error"):
                    raise ValueError(result.get("refresh_error") or result.get("error") or "设备资料尚未就绪")
                if image and ep.episode_id == identity[0] and not ep.closed:
                    packet = ep.ledger.live_screen_capture(image["packet"]["capture_id"])
                    ep.ledger.commit_screen_capture(packet or ep.ledger.store_screen_capture(image["packet"], ep.episode_id, view.turn))
            else:
                query = {k: v for k, v in spec.items() if k not in ("activation", "run")}
                if source == "checklist":
                    query["voice_projection"] = True  # 主语音清单先裁去内部标识，再按同一正文分页。
                result = await asyncio.wait_for(port.read_research(query, key), 15)
                if source == "checklist" and (not self._current_checklist(ep, spec) or result.get("revision", spec["revision"]) != spec["revision"]):
                    return "清单已更新或运行已结束"
            if ep.closed or ep.episode_id != identity[0] or ep.input_scope_closed or ep.listening.scope != view.scope:
                return "读取作用域失效"
            result = dict(result)
            offset = result.pop("next_offset", None)
            if offset is not None:
                page = dict(spec, offset=offset, revision=result.get("revision", spec.get("revision", 0)))
                self.serial += 1
                self.pages[self.serial] = page
                result["续页短号"] = self.serial
                if len(self.pages) > 16:
                    self.pages.pop(next(iter(self.pages)))
            if source == "checklist":
                self.temporary[key] = (activation, result, spec)
                ep._wake("RESEARCH_CARD_READY")
                return "清单详情就绪，仅供本次读取"
            ep.ledger.commit_tool(ToolExchange("read_material", args, result, utc_now_iso(), identity[0], key))
            ep._wake("RESEARCH_CARD_READY")
            return "读取已返回"
        finally:
            self.pending.discard(token)

    async def resolve(self, ep, identity, view, choices, key):
        current = ep.inputs.get(view.turn, {})
        if (ep.closed or ep.input_scope_closed or view.scope != ep.listening.scope or not any(view.text)
                or not ep.evidence_admitted(view.turn) or
                (current.get("text", ""), current.get("refined_text", "")) != view.text):
            return "原答复已失效"
        if not choices or len({x["id"] for x in choices}) != len(choices):
            return "缺少决定或目标重复"
        replies, results = [], []
        for item in choices:
            target = view.targets.get(item["id"])
            if not target or target[0] != "询问" or item["decision"] not in {"同意", "拒绝", "修改"}:
                return "无有效答复资格"
            replies.append((target[1], item["decision"]))
        for target, decision in replies:
            if ep.closed or ep.input_scope_closed or view.scope != ep.listening.scope:
                results.append("原答复已失效")
                continue
            reply = await ep.root_proposals.reply(target["proposal_id"], target["run_seq"], decision,
                turn_id=view.turn)
            ep._record_proposal_result(identity, view.turn, target, reply, action_key=key)
            results.append(reply["result"])
        return "、".join(results)

    async def dispatch(self, ep, identity, view, envelope, logical):
        definitions = {d["name"]: d["parameters"] for d in ep._session_action_definitions()}
        names = [item.name for item in envelope.actions]
        validated = []
        for item in envelope.actions:
            valid = item.name in definitions and _validate_schema_subset(item.arguments, definitions[item.name])[0]
            if item.name not in definitions or item.name != "display" and (not valid or item.name != "read_material" and names.count(item.name) > 1):
                raise ActionContractError("动作未登记、重复或参数无效：" + item.name)
            validated.append(valid and (item.name != "display" or names.count(item.name) == 1))
        root_request = ep._root_requests.get(identity)
        ep._actions_started_identity = identity
        # 冻结动作位置，不把旧请求的临时资料短号当作重开后的可执行参数。
        ep.action_progress = progress = {
            f"{logical}:{i}": {"动作": action.name, "状态": "尚未提交"}
            for i, action in enumerate(envelope.actions)}
        epoch = ep.ledger.shadow_context_epoch
        def fact(key, name, state, pending=False):
            if epoch == ep.ledger.shadow_context_epoch and identity[0] == ep.episode_id:
                ep.ledger.action_fact(key, name, state, source=f"{ep.ledger.action_origin(view.turn)} 第{view.revision}版", pending=pending)
        def track_pending(task, key):
            pending = ep.pending_voice_actions
            pending[key] = (tuple(view.sources) or (view.turn,), progress[key])
            task.add_done_callback(lambda _: pending.pop(key, None))
            ep._track_background_tool(task)

        async def read_page(args, key):
            try:
                status = await self.read(ep, identity, view, args, key)
            except asyncio.CancelledError:
                fact(key, "读取资料", "已取消")
                raise
            except Exception as exc:
                status = "读取超时" if isinstance(exc, TimeoutError) else "读取失败：" + str(exc)[:160]
                if not ep.closed and ep.episode_id == identity[0] and ep.listening.scope == view.scope:
                    ep._wake("RESEARCH_CARD_READY", turn_id=view.turn)
            fact(key, "读取资料", status)

        # 对外投递先绑定本轮版本，避免展示等异步等待期间改读另一份输入。
        indexed = sorted(enumerate(envelope.actions), key=lambda pair: pair[1].name != "request_shadow")
        for index, action in indexed:
            name, args = action.name, action.arguments
            key = f"{logical}:{index}"
            if key in self.applied:
                continue
            self.applied[key] = True
            progress[key]["状态"] = "提交中，按原回执核实"
            if len(self.applied) > 2048:
                self.applied.pop(next(iter(self.applied)))
            try:
                if name == "request_shadow":
                    if root_request and not ep.root_request_valid(root_request.epoch):
                        fact(key, name, "来源已过期，未提交")
                    else:
                        if view.changes:
                            ep.ledger.commit_runtime_context("environment_changes", {
                                "来源": "环境资料，非用户授权", "变化": list(view.changes)})
                        request_key = root_request.request_id if root_request else logical
                        if ep.region_input.active:
                            request_key = ep.region_input.active[-1]["capture_id"]
                        elif (ep.resumed_actions and view.sources
                              and set(view.sources) <= set(ep.resumed_actions["turns"])):
                            # 同一次委派复用原信箱去重编号。新增发言或改口仍按新要求处理。
                            request_key = next((v["委派编号"] for v in ep.resumed_actions["progress"].values()
                                                if v.get("委派编号")), request_key)
                        progress[key]["委派编号"] = request_key
                        if not await ep._submit_shadow_actions(identity, next(reversed(view.sources), ""), (action,), request_key=request_key):
                            fact(key, name, "提交失败，未交付")
                elif name == "continue_listening":
                    if ep.closed or ep.input_scope_closed:
                        fact(key, name, "输入已关闭")
                        continue
                    result = ep.listening.request(args["count"], scope=ep._listening_by_identity[identity]["scope"],
                                                  logical_id=logical)
                    fact(key, name, f"新增{result['accepted']}次")
                elif name == "display":
                    decision = parse_display([args])
                    if not validated[index] or not view.display or decision.error:
                        fact(key, name, "展示不可用或参数无效")
                    else:
                        number = await ep.floating_display.submit(view.display, identity[0], view.turn, decision,
                            on_receipt=lambda row, k=key: fact(k, "展示", row["status"], row["status"] == "pending"))
                        if number is None:
                            fact(key, name, "展示目标失效")
                elif name == "capture_screen":
                    target = args.get("target", "desktop")
                    if ep._screen_task and not ep._screen_task.done():
                        fact(key, name, "同目标合并" if getattr(ep, "_screen_target", None) == target else "其他目标在途，未提交")
                    else:
                        ep._screen_target = target
                        fact(key, name, "已请求截图", True)
                        async def capture(k=key, t=target):
                            try:
                                await ep._capture_screen_action(identity, view.turn, t)
                            finally:
                                fact(k, "截图", "已返回" if ep._screen_pending else "未取得新图")
                        ep._screen_task = asyncio.create_task(capture())
                        track_pending(ep._screen_task, key)
                elif name == "resolve_requests":
                    fact(key, name, "正在提交逐项答复", True)
                    outcome = await self.resolve(ep, identity, view, args["decisions"], key)
                    fact(key, name, outcome)
                elif name == "read_material":
                    fact(key, name, f"读取中 {args['ref']}", True)
                    track_pending(asyncio.create_task(read_page(args, key)), key)
                progress[key]["状态"] = "已处理，结果以回执为准"
            except Exception as exc:
                fact(key, name, "结果未确认：" + type(exc).__name__)
                await ep.log("ACTION_FAILED", identity=identity, action=name, error=str(exc)[:200])
