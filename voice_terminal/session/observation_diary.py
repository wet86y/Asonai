"""观察事实独立保存。正式批次视图供产品导出，增量读取按追加顺序。"""
from copy import deepcopy
from bisect import bisect_right
import hashlib
import json


def _identity(value, *, finding=False):
    return (value.get("worker_id"), value.get("task_id"),
            value.get("revision" if finding else "assignment_revision"),
            value.get("finding_id" if finding else "request_id"))


def _submission_finding_key(submission):
    return (submission.get("instance"), submission.get("worker_id"), submission.get("task_id"),
            submission.get("assignment_revision"), submission.get("finding_id"))


def build_diary(submissions, findings, receipts, *, task_id=None, offset=0, limit=None):
    """按提交身份关联发现原文与最新程序回执（版本水位只在同一批次内比较）。"""
    by_finding = {_identity(value, finding=True): value for value in findings}
    by_receipt = {}
    for value in receipts:
        key = _identity(value)
        version = value.get("version")
        if type(version) is int and version >= by_receipt.get(key, {}).get("version", -1):
            by_receipt[key] = value
    actions_by_submission = {}
    for value in by_receipt.values():
        if value.get("parent_request_id"):
            worker, task, revision, _ = _identity(value)
            key = (worker, task, revision, value["parent_request_id"])
            actions_by_submission.setdefault(key, []).append(value)
    unique = {}
    for value in submissions:
        if task_id is None or value.get("task_id") == task_id:
            unique.setdefault(_identity(value), value)
    # 译文按采集时间展开；批次回执仍按原请求关联。追加序列不重排，以免破坏已读水位。
    ordered = []
    for submission in unique.values():
        ids = submission.get("translation_ids", ())
        if not ids or submission.get("finding_id"):
            ordered.append(submission)
        for identity in ids:
            line = by_finding.get((*_identity(submission)[:3], identity))
            if line:
                ordered.append({**submission, "finding_id": identity, "translation_at": line["translation_at"],
                                "ranges": line["ranges"]})
    if any(row.get("translation_at") for row in ordered):
        from ..screen_observation.archive import timestamp
        ordered.sort(key=lambda row: timestamp(row.get("translation_at") or row.get("submitted_at") or 0))
    else:
        ordered.sort(key=lambda row: row.get("submitted_at", ""))
    selected = ordered[offset:] if limit is None else ordered[offset:offset + limit]
    rows = []
    for value in selected:
        row = deepcopy(value)
        worker, task, revision, _ = _identity(value)
        finding = (by_finding.get((worker, task, revision, value["finding_id"]))
                   if value.get("finding_id") else None)
        row["finding"] = deepcopy(finding) if finding is not None else None
        if row["finding"] is not None:
            # 动作先行唤醒使用该步已读材料，正式提交再补全实际领取的证据范围。
            ranges = row["finding"].setdefault("ranges", [])
            for span in value.get("ranges", []):
                if span not in ranges:
                    ranges.append(deepcopy(span))
        row["receipt"] = deepcopy(by_receipt.get(_identity(value)))
        actions = actions_by_submission.get(_identity(value))
        if actions:
            row["action_receipts"] = []
            for action in actions:
                detail = deepcopy(action)
                finding = by_finding.get((worker, task, revision, action.get("finding_id")))
                if finding is not None:
                    detail["finding"] = deepcopy(finding)
                row["action_receipts"].append(detail)
        rows.append(row)
    return {"items": rows, "total": len(ordered), "offset": offset,
            "next_offset": offset + len(rows) if offset + len(rows) < len(ordered) else None}


class DiaryReader:
    """按实例保存位置和目录摘要，完整正文由会话独立序列持有。"""

    def _index_diary(self):
        self._diary_positions = {}
        self._diary_ids = {}
        self._diary_latest_metadata = {}
        self._diary_formal_ranges = {}  # 正式提交对原始发现的补充范围，按发现身份索引。
        self._diary_settlements = {}  # 未领取的正式完成批次，独立于普通日记读取水位。
        self._diary_finding_ids = {}
        self._observation_receipt_ids = {}
        self._observation_notice_ids = {}
        self._legacy_observation_notice_ids = set()
        for position, frame in enumerate(self._shadow_frames):
            if frame.kind == "observation_notice":
                self._observation_notice_ids[frame.content.get("notice_id")] = frame.revision
            elif frame.kind in {"observation_receipt", "observation_receipt_delivery"}:
                if isinstance(frame.content.get("id"), str):
                    self._observation_receipt_ids[frame.content["id"]] = ("_shadow_frames", position)
        for position, row in enumerate(self._diary_receipts):
            if isinstance(row.content.get("id"), str):
                self._observation_receipt_ids[row.content["id"]] = ("_diary_receipts", position)
        for seq, row in enumerate(self._diary_events, 1):
            self._remember_finding(row.content, seq)
        claimed = set(self.session_state.get("diary_settlements_claimed", ()))
        for row in self._observation_submissions:
            self._remember_diary_submission(row.content, claimed=row.content.get("request_id") in claimed)

    def _remember_finding(self, value, seq):
        self._diary_ids[(value["instance"], *_identity(value, finding=True))] = seq
        self._diary_finding_ids[_identity(value, finding=True)] = seq
        self._diary_positions.setdefault(value["instance"], []).append(seq)
        # 正常步骤只读取每个实例最新发现的已准备原文，不冷读历史。
        self._diary_latest_metadata[value["instance"]] = value

    def _remember_diary_submission(self, submission, *, claimed=False):
        if not submission.get("finding_id"):
            return
        ranges = self._diary_formal_ranges.setdefault(_submission_finding_key(submission), [])
        for span in submission.get("ranges", ()):
            if span not in ranges:
                ranges.append(span)
        if not claimed and submission.get("status") == "completed":
            self._diary_settlements[submission["request_id"]] = (submission, self._diary_settlement_row(submission))

    def _diary_ranges(self, value):
        ranges = list(value.get("ranges", ()))
        key = (value["instance"], *_identity(value, finding=True))
        for span in self._diary_formal_ranges.get(key, ()):
            if span not in ranges:
                ranges.append(span)
        return ranges

    def _diary_view(self, value):
        return deepcopy({**value, "ranges": self._diary_ranges(value)})

    def diary_finding(self, seq):
        """按追加序号读取含正式证据的发现，原始通知记录保持不变。"""
        if type(seq) is not int or not 1 <= seq <= self.diary_latest:
            return None
        return self._diary_view(self._diary_events[seq - 1].content)

    def observation_receipt_record(self, identity):
        """回执原件只用于历史查询、可靠补交和冲突核对。"""
        location = self._observation_receipt_ids.get(identity)
        if location is not None:
            source, position = location
            return getattr(self, source)[position].content

    def record_observation_receipt(self, kind, receipt):
        from .ledger import SessionLedgerEntry
        identity = receipt.get("id")
        previous = self.observation_receipt_record(identity) if isinstance(identity, str) else None
        if previous is not None:
            if previous != receipt:
                raise ValueError("同编号观察回执正文冲突")
            return False
        saved = deepcopy(receipt)
        self._diary_receipts.append(SessionLedgerEntry(kind, saved))
        if isinstance(identity, str):
            self._observation_receipt_ids[identity] = ("_diary_receipts", len(self._diary_receipts) - 1)
        return True

    def observation_notice_revision(self, identity):
        return self._observation_notice_ids.get(identity)

    def publish_observation_notice(self, receipt, *, explicit=False, legacy_consumed=False):
        """重要发现或实际异常形成独立业务消息，原始程序回执不进入模型。"""
        if receipt.get("status") == "superseded":
            return None
        display = receipt.get("display")
        display = display if isinstance(display, dict) else {}
        display_failure = display.get("state") in {"failed", "rejected", "unavailable"}
        fault = (receipt.get("status") == "blocked" or bool(receipt.get("error"))
                 or bool(receipt.get("action_error")) or display_failure)
        if not fault and receipt.get("action") in {"show_floating_display", "clear_floating_display"}:
            return None
        explicit = explicit or bool(receipt.get("wake_diary_seq")) or receipt.get("action") == "wake_root"
        if not (fault or explicit or receipt.get("needs_root") is True):
            return None
        worker, task, revision, request = _identity(receipt)
        finding_id = receipt.get("finding_id")
        notification = receipt.get("notification_id") or request or receipt.get("id")
        if not notification:
            return None
        # 故障使用原动作和失败事实独立标识；已唤醒的正常发现不能覆盖迟到的真实错误。
        if fault:
            fault_identity = (request or notification, receipt.get("error_code"), receipt.get("error"),
                              receipt.get("action_error"), display.get("state") if display_failure else None,
                              display.get("reason") if display_failure else None)
            event = ("error", *fault_identity)
        elif explicit:
            event = ("finding", finding_id or notification)
        else:
            event = ("delivery", notification)
        notice_id = "observation:" + hashlib.sha256(json.dumps(
            (worker, task, revision, event), ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
        if notice_id in self._observation_notice_ids:
            return notice_id
        if legacy_consumed:
            # 旧协议已正式确认的同一业务消息不重新构造或唤醒。
            self._legacy_observation_notice_ids.add(notice_id)
            return None
        if notice_id in self._legacy_observation_notice_ids:
            return None
        seq = self._diary_finding_ids.get((worker, task, revision, finding_id))
        finding = self.diary_finding(seq) if seq is not None else None
        notice = {"notice_id": notice_id, "task_id": task, "worker_id": worker,
                  "assignment_revision": revision, "status": receipt.get("status") or ("blocked" if fault else "running")}
        if finding:
            notice.update(text=finding["text"], event_seq=seq, instance=finding["instance"], finding_id=finding_id)
            if finding.get("recorded_at"):
                notice["recorded_at"] = finding["recorded_at"]
            if finding.get("ranges"):
                notice["ranges"] = [{key: row[key] for key in ("from", "to") if key in row}
                                    for row in finding["ranges"]]
        elif explicit and not fault:
            notice["text"] = "观察代理请求根代理关注原任务；请按任务编号核对发现。"
        if fault:
            error = receipt.get("error") or receipt.get("action_error") or display.get("reason")
            if not error:
                error = "观察展示失败" if display_failure else "观察任务受阻"
            notice["error"] = str(error)
            if receipt.get("error_code"):
                notice["error_code"] = str(receipt["error_code"])
            if isinstance(receipt.get("capture"), str):
                notice["capture"] = receipt["capture"]
            if display_failure:
                notice["display_state"] = display["state"]
        elif not explicit:
            notice["error"] = "观察通知交付尚未确认，请核对原任务状态。"
        self._commit_shadow_input("runtime", "observation_notice", notice)
        self._observation_notice_ids[notice_id] = self.shadow_input_revision
        return notice_id

    def _diary_settlement_row(self, submission):
        seq = self._diary_ids.get(_submission_finding_key(submission))
        if seq is None:
            return None
        latest = self._diary_latest_metadata.get(submission.get("instance"), {})
        finding = self._diary_view(latest) if latest.get("event_seq") == seq else self.diary_finding(seq)
        return {**finding, "status": "completed", "settlement_id": submission["request_id"]}

    def diary_preview(self):
        """根代理当前正常步骤的活动任务最新日记，不认领历史。"""
        active = getattr(self.screen_observation, "active_diary_instances", None)
        instances = active() if callable(active) else self._diary_latest_metadata.keys()
        statuses = self.session_state.get("diary_status", {})
        return [self._diary_view(self._diary_latest_metadata[instance]) for instance in instances
                if instance in self._diary_latest_metadata
                and statuses.get(instance, "running") in {"running", "paused", "blocked"}]

    def pending_diary_ids(self):
        """只取齐备的正式结算编号，调度不读取预览或正文。"""
        return frozenset(key for key, (submission, row) in self._diary_settlements.items()
                         if row is not None or _submission_finding_key(submission) in self._diary_ids)

    def has_pending_diary_settlements(self):
        """可交付的未确认完成结算，不遍历原始日记或拷贝结算正文。"""
        return any(row is not None or _submission_finding_key(submission) in self._diary_ids
                   for submission, row in self._diary_settlements.values())

    def diary_settlements(self):
        """独立交付尚未确认的正式完成发现，补全最终提交的证据范围。"""
        rows = []
        for request_id, (submission, row) in self._diary_settlements.items():
            if row is None:
                row = self._diary_settlement_row(submission)
                self._diary_settlements[request_id] = (submission, row)
            if row is not None:
                rows.append(deepcopy(row))
        return rows

    def confirm_diary_settlements(self, request_ids):
        """只在实际结算消息保存后推进独立确认位置。"""
        new = [request_id for request_id in dict.fromkeys(request_ids) if request_id in self._diary_settlements]
        if not new:
            return
        self.session_state.setdefault("diary_settlements_claimed", []).extend(new)
        for request_id in new:
            self._diary_settlements.pop(request_id, None)
        self.persist_state()

    @property
    def diary_latest(self):
        return len(self._diary_events)

    def publish_diary(self, finding):
        """每个已受理发现登记一次，先行通知不依赖正式提交。"""
        from .ledger import SessionLedgerEntry
        from ..core.events import utc_now_iso
        key = (finding["instance"], *_identity(finding, finding=True))
        if key in self._diary_ids:
            return self._diary_ids[key]
        seq = self.diary_latest + 1
        data = deepcopy(finding)
        data.update(event_seq=seq, recorded_at=utc_now_iso())
        self._diary_events.append(SessionLedgerEntry("observation_finding", data))
        self._remember_finding(data, seq)
        if callback := getattr(self, "on_diary_change", None):
            callback()
        return seq

    def diary_since(self, through, limit=32):
        return [deepcopy(row.content) for row in self._diary_events[through:through + limit]]

    def set_diary_status(self, instance, state):
        statuses = self.session_state.setdefault("diary_status", {})
        if statuses.get(instance) != state:
            statuses[instance] = state
            self.persist_state()

    def diary_slots(self):
        slots = []
        for instance, positions in self._diary_positions.items():
            latest = self._diary_latest_metadata[instance]
            read = self.session_state.get("diary_read", {}).get(instance, 0)
            slots.append(dict(instance=instance, task_id=latest["task_id"], focus=latest.get("focus", ""),
                              summary=latest["text"], updated_at=latest["recorded_at"],
                              status=self.session_state.get("diary_status", {}).get(instance, "running"),
                              unread=len(positions) - bisect_right(positions, read)))
        return slots

    def read_diary_page(self, instance):
        positions = self._diary_positions[instance]
        through = self.session_state.get("diary_read", {}).get(instance, 0)
        start = bisect_right(positions, through)
        frozen = self.session_state.get("diary_pending", {}).get(instance)
        stop = bisect_right(positions, frozen) if frozen else start + 8
        page = positions[start:stop]
        items = [self.diary_finding(seq) for seq in page]
        return dict(items=items, through=page[-1] if page else 0, more=start + len(page) < len(positions))

    def diary_query(self, *, task_id="1", instance="", at="", start="", end="", offset=0, limit=8):
        """根回查不认领自动进度。时间点取最近一条，区间按证据实际覆盖筛选。"""
        from ..screen_observation.archive import timestamp
        if type(limit) is not int or not 1 <= limit <= 8 or type(offset) is not int or offset < 0:
            raise ValueError("日记分页范围无效")
        if (at and (start or end)) or bool(start) != bool(end):
            raise ValueError("请指定时间点或完整区间")
        point = timestamp(at) if at else None
        lower, upper = (timestamp(start), timestamp(end)) if start else (None, None)
        if start and lower > upper:
            raise ValueError("日记区间起点晚于终点")
        matches = []
        positions = (self._diary_positions.get(instance, ()) if instance
                     else range(1, self.diary_latest + 1))
        for seq in positions:
            row = self._diary_events[seq - 1].content
            if row["task_id"] != task_id or instance and row["instance"] != instance:
                continue
            spans = [(timestamp(r["from"]), timestamp(r["to"])) for r in self._diary_ranges(row)
                     if "from" in r and "to" in r]
            if start and not any(a <= upper and b >= lower for a, b in spans):
                continue
            if point is not None and not spans:
                continue
            distance = min(max(a - point, point - b, 0) for a, b in spans) if point is not None else 0
            matches.append((distance, seq))
        if any("translation_at" in self._diary_events[seq - 1].content for _, seq in matches):
            def capture_order(match):
                value = self._diary_events[match[1] - 1].content
                return timestamp(value.get("translation_at") or value["recorded_at"])
            matches.sort(key=capture_order)
        if point is not None and matches:
            matches = [min(matches, key=lambda item: item[0])]
        return dict(items=[self.diary_finding(seq) for _, seq in matches[offset:offset + limit]], total=len(matches),
                    next_offset=offset + limit if offset + limit < len(matches) else None)
