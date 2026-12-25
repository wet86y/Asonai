"""版本切换及日记两端读取的隔离回归。"""
import asyncio
import json
from pathlib import Path

from voice_terminal.session import cutover
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.contracts import ToolExchange


def test_archive_resume_and_distinct_current_journal(tmp_path, monkeypatch):
    old = ["history/active-session.sqlite3", "history/archives/.journals/active-session.sqlite3",
           "history/archives/.journals/active-session.sqlite3-wal", "history/active-voice-session.json",
           "dsh/session-mappings.json", "config/voice-mailbox.json", "history/pending-transfer.json"]
    current = tmp_path / "history/session-v2/archives/.journals/active-session.sqlite3"
    for name in [*old, current]:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(str(name))
    archive = tmp_path / cutover._GROUP
    original = Path.rename
    with monkeypatch.context() as patch:
        def interrupt(path, dst):
            if path.name.endswith("-wal"):
                raise PermissionError("模拟中断")
            return original(path, dst)
        patch.setattr(Path, "rename", interrupt)
        cutover.archive_before_diary(tmp_path)
        assert not (archive / "manifest.json").exists()
        assert (tmp_path / old[2]).exists()
    cutover.archive_before_diary(tmp_path)
    cutover.archive_before_diary(tmp_path)
    assert current.read_text() == str(current)
    assert len(json.loads((archive / "manifest.json").read_text(encoding="utf-8"))["items"]) == len(old)
    for name in old:
        assert (archive / name).read_text() == name
        assert not (tmp_path / name).exists()


def test_busy_archive_keeps_originals(tmp_path, monkeypatch):
    identity = tmp_path / "history/active-voice-session.json"
    identity.parent.mkdir()
    identity.write_text("old")
    def busy(path):
        raise PermissionError("占用")
    with monkeypatch.context() as patch:
        patch.setattr(cutover, "_check_idle", busy)
        cutover.archive_before_diary(tmp_path)
        assert identity.exists()
    cutover.archive_before_diary(tmp_path)
    assert (tmp_path / cutover._GROUP / "history/active-voice-session.json").read_text() == "old"


def test_read_checkpoint_only_after_successful_delivery(tmp_path):
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    def publish(n, target="a"):
        return ledger.publish_diary(dict(instance=target, finding_id=str(n), task_id="1", revision=1,
            text=f"发现{n}", worker_id="observer", focus="安装", ranges=[{"from": n, "to": n+0.5}]))
    for n in range(1, 6):
        assert publish(n) == publish(n) == n
    page = ledger.read_diary_page("a")
    exchange = ToolExchange("read_material", {"ref": 1}, {"观察日记": page["items"]},
                            "2026-12-18T00:00:00+00:00", "voice", "read-1")
    assert ledger.commit_diary_page(exchange, "a", 5)
    assert not ledger.commit_diary_page(exchange, "a", 5)
    assert len(ledger.entries) == 1 and not ledger._shadow_frames
    publish(6)
    publish(7, "b")
    assert ledger.close_storage()
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    try:
        pending = ledger.read_diary_page("a")
        assert pending["items"] == page["items"] and pending["more"]
        ledger.confirm_diary_pages({"a": 6})
        assert ledger.diary_slots()[0]["unread"] == 6
        ledger.confirm_diary_pages({"a": 5})
        assert [s["unread"] for s in ledger.diary_slots()] == [1, 1]
        assert ledger.read_diary_page("a")["through"] == 6
        assert ledger.diary_query(instance="b", at=7)["items"][0]["text"] == "发现7"
        assert ledger.diary_query(start=2, end=3, limit=1)["next_offset"] == 1
        assert len(ledger.diary_since(2)) == 5
        assert ledger.diary_latest == 7
        ledger.reset()
        assert not ledger.diary_slots() and ledger.diary_latest == 0
    finally:
        ledger.close_storage()


def test_runtime_does_not_revive_old_handoff_or_archive_new_identity(tmp_path):
    from tests.test_session_resume import make_runtime

    data = tmp_path / "data"
    history = data / "history"
    old = history / "archives/.journals"
    old.mkdir(parents=True)
    (old / "active-session.sqlite3").write_bytes(b"old session, never parse")
    (history / "active-voice-session.json").write_text('{"voice_session_id":"conversation-old"}')
    (history / "pending-transfer.json").write_text("old transfer, never parse")
    first = make_runtime(tmp_path)
    identity = first.conversation.conversation_id
    try:
        assert identity != "conversation-old"
        assert not first._archive_backlog
        assert first.history.diary_latest == 0
        first.history.commit_input("new-turn", "新会话")
    finally:
        assert first.history.close_storage()
    second = make_runtime(tmp_path)
    try:
        assert second.conversation.conversation_id == identity
        assert second.history.has_input("new-turn")
        assert not second._archive_backlog
        archived = data / cutover._GROUP / "history/archives/.journals/active-session.sqlite3"
        assert archived.read_bytes() == b"old session, never parse"
    finally:
        assert second.history.close_storage()


def test_root_exchange_version_isolates_v2_active_data_and_keeps_shared_receipts(tmp_path):
    from tests.test_session_resume import make_runtime

    data = tmp_path / "data"
    voice_id = "conversation-old-v2"
    root_id = "voice-shadow-00000000-0000-4000-8000-000000000001"
    old = {
        "history/active-voice-session-v2.json": json.dumps({"voice_session_id": voice_id}),
        "dsh/session-mappings-v2.json": json.dumps({"schema_version": 2, "sessions": {
            voice_id: {"voice_session_id": voice_id, "dsh_session_id": root_id, "epoch": 2, "backend": "dsh"}}}),
        "history/session-v2/archives/.journals/active-session.sqlite3": "不得恢复的旧数据库",
        "history/session-v2/archives/.journals/active-session.sqlite3-wal": "旧日志",
        "history/session-v2/continuity-handoff.json": "旧交接不得恢复",
        "history/session-v2/continuity-state.json": "旧衔接文档不得恢复",
        "history/session-v2/voice-mailbox.json": "旧通知不得重新投递",
        "history/session-v2/pending-transfer.json": "旧待传达材料不得恢复",
        "history/session-v2/archive-backlog.json": "旧待整理目录不得恢复",
    }
    preserved = {
        "history/session-v2/archives/sealed/manifest.json": "已封存档案",
        "dsh/storages/voice-terminal-wake-tasks.json": "独立项目日程",
    }
    # 独立测试运行时使用源码式配置目录，投递回执独立于历史目录。
    receipts = tmp_path / "config/dsh-task-deliveries.json"
    receipt_text = json.dumps({"schema_version": 1, "receipts": {
        "old-occurrence": {"result": "accepted", "dsh_session_id": root_id}}})
    receipts.parent.mkdir(parents=True)
    receipts.write_text(receipt_text, encoding="utf-8")
    for name, text in {**old, **preserved}.items():
        path = data / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    first = make_runtime(tmp_path)
    new_id = first.conversation.conversation_id
    try:
        assert new_id != voice_id
        assert first._session_root == data / "history/session-v3"
        assert first._voice_identity_path.name == "active-voice-session-v3.json"
        assert not first._archive_backlog and not first._handoff_marker.exists()
        assert not first.continuity.document and not first.pending_transfer.entry_ids()
        assert first._task_deliveries["old-occurrence"]["dsh_session_id"] == root_id
        assert asyncio.run(first.publish_voice_event({"source_session_id": root_id, "voice_session_id": voice_id,
            "epoch": 2, "event_id": "late-old", "text": "旧根迟到回执"})) == "stale"
        assert not asyncio.run(first._voice_mailbox.pending())
        first.history.commit_input("new-input", "新版内容")
    finally:
        assert first.history.close_storage()
    second = make_runtime(tmp_path)
    try:
        assert second.conversation.conversation_id == new_id
        assert second.history.has_input("new-input")
        assert not second._archive_backlog
        archive = data / cutover._EXCHANGE_GROUP
        for name, text in old.items():
            assert not (data / name).exists()
            assert (archive / name).read_text(encoding="utf-8") == text
        for name, text in preserved.items():
            assert (data / name).read_text(encoding="utf-8") == text
        assert receipts.read_text(encoding="utf-8") == receipt_text
    finally:
        assert second.history.close_storage()


def test_root_cutover_retires_once_using_latest_mapping_and_retries_uncertain_result(tmp_path):
    root_id = "voice-shadow-00000000-0000-4000-8000-000000000001"
    mapping = tmp_path / "dsh/session-mappings-v2.json"
    mapping.parent.mkdir(parents=True)
    rows = {voice: {"voice_session_id": voice, "dsh_session_id": root_id, "backend": "dsh", "epoch": epoch,
                    "control_generation": epoch} for voice, epoch in (("conversation-a", 1), ("conversation-b", 2))}
    mapping.write_text(json.dumps({"schema_version": 2, "sessions": rows}), encoding="utf-8")
    cutover.archive_before_root_exchange(tmp_path)

    class Client:
        calls = []

        async def call(self, operation, payload):
            self.calls.append((operation, payload))
            return {"result": "conflict"} if len(self.calls) == 1 else {"result": "accepted"}

    client = Client()
    for _ in range(3):
        asyncio.run(cutover.retire_archived_roots(tmp_path, client))
    assert [name for name, _ in client.calls] == ["session.retire", "session.retire"]
    first, second = [payload for _, payload in client.calls]
    assert first == second
    assert first["voice_session_id"] == "conversation-b" and first["epoch"] == 2
    assert first["archive_only"] is True and first["control_generation"] == 3


def test_root_cutover_keeps_standalone_shared_resources_while_archiving_actual_binding_path(tmp_path):
    data, bindings = tmp_path / "data", tmp_path / ".local/data"
    root = "voice-shadow-00000000-0000-4000-8000-000000000002"
    mapping = bindings / "session-mappings-v2.json"
    voice_id = "conversation-old"
    shared = bindings / "dsh/storages/voice-terminal-wake-tasks.json"
    shared.parent.mkdir(parents=True)
    shared.write_text("独立日程", encoding="utf-8")
    mapping.write_text(json.dumps({"schema_version": 2, "sessions": {voice_id: {
        "voice_session_id": voice_id, "dsh_session_id": root, "epoch": 1, "backend": "dsh"}}}), encoding="utf-8")
    cutover.archive_before_root_exchange(data, bindings)
    assert not mapping.exists() and shared.read_text(encoding="utf-8") == "独立日程"
    assert (bindings / cutover._EXCHANGE_GROUP / mapping.name).is_file()

    class Client:
        async def call(self, operation, payload):
            assert operation == "session.retire" and payload["dsh_session_id"] == root
            return {"result": "not_found", "reason": "session_archived"}

    asyncio.run(cutover.retire_archived_roots(data, Client(), bindings))
    assert json.loads((data / cutover._EXCHANGE_GROUP / "retired-roots.json").read_text(encoding="utf-8"))["roots"] == [root]


def test_root_exchange_archive_interruption_does_not_consume_new_session(tmp_path, monkeypatch):
    old = tmp_path / "history/session-v2/archives/.journals/active-session.sqlite3"
    wal = old.with_name(old.name + "-wal")
    current = tmp_path / "history/session-v3/archives/.journals/active-session.sqlite3"
    for path in (old, wal, current):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(str(path).encode())
    original = Path.rename
    with monkeypatch.context() as patch:
        def interrupt(path, destination):
            if path == wal:
                raise PermissionError("模拟中断")
            return original(path, destination)
        patch.setattr(Path, "rename", interrupt)
        cutover.archive_before_root_exchange(tmp_path)
        assert wal.exists()
        assert not (tmp_path / cutover._EXCHANGE_GROUP / "manifest.json").exists()
    cutover.archive_before_root_exchange(tmp_path)
    cutover.archive_before_root_exchange(tmp_path)
    assert not old.exists() and not wal.exists()
    assert current.read_bytes() == str(current).encode()


def test_direct_upgrade_retires_legacy_roots_and_deduplicates_across_binding_locations(tmp_path):
    data, bindings = tmp_path / "data", tmp_path / "bindings"
    root_a = "voice-shadow-00000000-0000-4000-8000-000000000001"
    root_b = "voice-shadow-00000000-0000-4000-8000-000000000002"
    root_c = "voice-shadow-00000000-0000-4000-8000-000000000003"

    def mapping(path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"schema_version": 2, "sessions": {
            voice: {"voice_session_id": voice, "dsh_session_id": root, "backend": "dsh",
                    "epoch": epoch, "control_generation": epoch} for voice, root, epoch in rows}}), encoding="utf-8")

    mapping(data / "dsh/session-mappings.json", [("conversation-a", root_a, 1), ("conversation-b", root_b, 1)])
    mapping(data / "dsh/session-mappings-v2.json", [("conversation-c", root_a, 2)])
    mapping(bindings / "session-mappings.json", [("conversation-d", root_c, 1)])
    shared = bindings / "dsh/storages/voice-terminal-wake-tasks.json"
    shared.parent.mkdir(parents=True)
    shared.write_text("独立日程", encoding="utf-8")
    cutover.archive_before_root_exchange(data, bindings)

    calls = []

    class Client:
        async def call(self, operation, payload):
            assert operation == "session.retire"
            calls.append(payload)
            return {"result": "accepted"}

    for _ in range(2):
        asyncio.run(cutover.retire_archived_roots(data, Client(), bindings))
    assert not (bindings / "session-mappings.json").exists()
    assert (bindings / cutover._GROUP / "session-mappings.json").is_file()
    assert shared.read_text(encoding="utf-8") == "独立日程"
    assert len(calls) == 3
    by_root = {row["dsh_session_id"]: row for row in calls}
    assert by_root[root_a]["epoch"] == 2
    assert by_root[root_a]["voice_session_id"] == "conversation-c"
    assert by_root[root_b]["epoch"] == by_root[root_c]["epoch"] == 1


def test_unreadable_legacy_mapping_does_not_hide_valid_newer_archive(tmp_path):
    legacy = tmp_path / "dsh/session-mappings.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("旧映射损坏", encoding="utf-8")
    root = "voice-shadow-00000000-0000-4000-8000-000000000001"
    current = legacy.with_name("session-mappings-v2.json")
    current.write_text(json.dumps({"schema_version": 2, "sessions": {"conversation-v2": {
        "voice_session_id": "conversation-v2", "dsh_session_id": root, "backend": "dsh", "epoch": 1}}}), encoding="utf-8")
    cutover.archive_before_root_exchange(tmp_path)
    calls = []

    class Client:
        async def call(self, method, payload):
            calls.append((method, payload["dsh_session_id"]))
            return {"result": "accepted"}

    asyncio.run(cutover.retire_archived_roots(tmp_path, Client()))
    assert calls == [("session.retire", root)]
    assert (tmp_path / cutover._GROUP / "dsh/session-mappings.json").read_text(encoding="utf-8") == "旧映射损坏"
