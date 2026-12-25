"""观察日记读取、重试去重、保存恢复与历史导出。"""
from voice_terminal.session.ledger import SessionLedger
from types import SimpleNamespace


def submission(request, task, step, finding_id=None):
    return {"request_id": request, "worker_id": "observer", "task_id": task,
            "assignment_revision": 1, "step_number": step, "status": "running",
            "finding_id": finding_id, "submitted_at": f"2026-12-18T00:00:{step:02d}+00:00",
            "ranges": [{"asset_id": str(step)}], "materials": "consumed",
            "consumed_updates": ["update-1"], "observation_protocol": 2}


def test_diary_owns_facts_and_joins_latest_receipt_without_crossing_task(tmp_path):
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    first = submission("step1", "desktop", 1, "step1")
    second = submission("step2", "window", 2)
    original_root = ledger.shadow_context_snapshot()
    original_voice = ledger.model_context_messages()
    ledger.commit_runtime_context("observation_submission", first)
    ledger.commit_runtime_context("observation_submission", first)
    ledger.commit_runtime_context("observation_submission", second)
    assert ledger.shadow_context_snapshot() == original_root
    assert ledger.model_context_messages() == original_voice
    assert not ledger.entries
    finding = {"instance": "target", "finding_id": "step1", "worker_id": "observer", "task_id": "desktop",
               "revision": 1, "text": "确认窗口变绿", "ranges": first["ranges"]}
    ledger.commit_runtime_context("observation_finding", finding)
    assert ledger.shadow_context_snapshot() == original_root
    assert ledger.diary_latest == 1
    finding = ledger.diary_since(0)[0]
    receipt = {key: first[key] for key in ("request_id", "worker_id", "task_id", "assignment_revision")}
    ledger.commit_runtime_context("observation_receipt_delivery", {**receipt, "version": 3, "display": {"state": "visible"}})
    ledger.commit_runtime_context("observation_receipt_delivery", {**receipt, "version": 2, "display": {"state": "pending"}})
    ledger.commit_runtime_context("observation_receipt_delivery", {**receipt, "task_id": "other", "version": 9})
    page = ledger.observation_diary(limit=1)
    assert page["total"] == 2 and page["next_offset"] == 1
    assert page["items"][0]["finding"] == finding
    assert page["items"][0]["receipt"]["version"] == 3
    assert page["items"][0]["consumed_updates"] == ["update-1"]
    assert ledger.observation_diary(task_id="window")["items"] == [{**second, "finding": None, "receipt": None}]
    page["items"][0]["finding"]["text"] = "读取方修改"
    assert ledger.observation_diary(limit=1)["items"][0]["finding"] == finding
    complete = ledger.observation_diary()
    assert ledger.close_storage()
    document = (tmp_path / "active-session.md").read_text(encoding="utf-8")
    assert "## 正式观察日记" in document and "确认窗口变绿" in document

    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        assert restored.observation_diary() == complete
        assert restored.model_context_messages() == original_voice
        restored.reset()
        assert restored.observation_diary()["total"] == 0
    finally:
        assert restored.close_storage()
    assert "## 正式观察日记" in (tmp_path / "active-session.md").read_text(encoding="utf-8")


def test_latest_active_preview_and_completion_confirmation_are_independent(tmp_path):
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)

    def publish(instance, finding_id, task_id="1", ranges=None):
        return ledger.publish_diary({"instance": instance, "worker_id": "observer", "task_id": task_id,
                                     "revision": 1, "finding_id": finding_id, "text": finding_id,
                                     "ranges": ranges or []})

    publish("old-instance", "以前任务")
    publish("first", "新任务起点")
    publish("first", "新任务最新", ranges=[{"asset_id": "early"}])
    publish("second", "并行任务", task_id="2")
    active = ["first", "second"]
    ledger.screen_observation = SimpleNamespace(active_diary_instances=lambda: active)
    assert [row["text"] for row in ledger.diary_preview()] == ["新任务最新", "并行任务"]
    assert ledger.diary_preview() == ledger.diary_preview()
    assert ledger.diary_slots()[1]["unread"] == 2

    finished = {**submission("completed-batch", "1", 3, "新任务最新"), "status": "completed", "instance": "first"}
    ledger.set_diary_status("first", "completed")
    ledger.commit_runtime_context("observation_submission", finished)
    ledger.commit_runtime_context("observation_submission", finished)
    active.remove("first")
    assert [row["text"] for row in ledger.diary_preview()] == ["并行任务"]
    [settled] = ledger.diary_settlements()
    assert settled["text"] == "新任务最新" and settled["status"] == "completed"
    assert settled["settlement_id"] == "completed-batch" and settled["event_seq"] == 3
    assert settled["ranges"] == [{"asset_id": "early"}, {"asset_id": "3"}]
    assert ledger.diary_since(2, 1)[0]["ranges"] == [{"asset_id": "early"}]
    assert ledger.close_storage()

    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        assert restored.diary_settlements() == [settled]
        restored.confirm_diary_settlements(["completed-batch", "completed-batch"])
        assert restored.diary_settlements() == []
    finally:
        assert restored.close_storage()
    reloaded = SessionLedger()
    reloaded.attach_storage(tmp_path, resume=True)
    try:
        assert reloaded.diary_settlements() == []
        assert reloaded.diary_since(2, 1)[0]["text"] == "新任务最新"
        reloaded.reset()
        assert "diary_settlements_claimed" not in reloaded.session_state
    finally:
        assert reloaded.close_storage()


def test_formal_ranges_extend_model_reads_without_rewriting_original_findings(tmp_path):
    def span(i):
        time = f"2026-12-19T00:00:0{i}Z"
        return {"asset_id": str(i), "from": time, "to": time}

    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    first, second, foreign = span(1), span(2), span(3)
    ledger.publish_diary({"instance": "first", "worker_id": "observer", "task_id": "1",
                          "revision": 1, "finding_id": "early", "text": "安装完成", "ranges": [first]})
    assert ledger.read_diary_page("first")["items"][0]["ranges"] == [first]
    ledger.commit_runtime_context("observation_submission", {
        **submission("done", "1", 1, "early"), "instance": "first", "ranges": [first, second]})
    ledger.commit_runtime_context("observation_submission", {
        **submission("foreign", "1", 2, "early"), "instance": "another", "ranges": [foreign]})

    def verify(value):
        value.screen_observation = SimpleNamespace(active_diary_instances=lambda: ["first"])
        assert value.diary_since(0)[0]["ranges"] == [first]
        assert value.diary_preview()[0]["ranges"] == [first, second]
        assert value.read_diary_page("first")["items"][0]["ranges"] == [first, second]
        query = value.diary_query(instance="first", start=second["from"], end=second["to"])
        assert query["total"] == 1 and query["items"][0]["ranges"] == [first, second]
        assert value.diary_query(instance="first", at=second["from"])["items"] == query["items"]
        assert value.diary_query(instance="first", start=foreign["from"], end=foreign["to"])["total"] == 0

    try:
        verify(ledger)
    finally:
        assert ledger.close_storage()
    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        verify(restored)
    finally:
        assert restored.close_storage()
