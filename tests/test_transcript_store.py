"""现场转写与正式对话分开，测试只使用独立临时目录。"""
import pytest

from asonai.session.transcripts import DAY_MS, SourceTranscript, Transcript, TranscriptStore


def test_reconcile_ahead_of_capture_and_echo_outside_user_turn():
    source = SourceTranscript("source", "session")
    source.pending.extend([{"audio_start_sample": n, "audio_end_sample": n + 160, "text_delta": text}
                           for n, text in [(0, "助手回声"), (160, "旁人发言"), (320, "用户发言")]])
    source.observe(0, 160, 1000, playback=True, near=False)
    assert source.drain() == []
    source.observe(160, 320, 1010, playback=False, near=True)
    source.observe(320, 480, 1020, playback=True, near=True)
    assert source.drain() == [Transcript("source", 160, 320, 1010, "旁人发言"),
                              Transcript("source", 320, 480, 1020, "用户发言")]
    assert source.drain() == []


def test_rolling_window_across_midnight_and_restart(tmp_path):
    now = 2 * DAY_MS + 1
    path = tmp_path / "transcripts.sqlite"
    store = TranscriptStore(path, "a", clock=lambda: now / 1000)
    rows = [Transcript("local", i, i+1, now - DAY_MS + i, str(i)) for i in range(3)]
    assert store.append("a", rows) == 2
    assert store.append("a", rows) == 0
    now += 1
    assert [x for _, x in store.read("a", 0, now, limit=5)] == rows[2:]
    now += DAY_MS
    store = TranscriptStore(path, "a", clock=lambda: now / 1000)
    assert not store.read("a", 0, now, limit=5)
    assert store.append("a", rows) == 0


def test_cursor_clear_and_late_device_result(tmp_path):
    path = tmp_path / "transcripts.sqlite"
    db = TranscriptStore(path, "first", clock=lambda: 10)
    entries = [Transcript(source, 0, 7680, 1000, text)
               for source, text in [("local", "周三"), ("remote", "预算八万")]]
    assert db.append("first", entries) == 2
    cursor, row = db.read("first", 1000, 1001, limit=1)[0]
    assert row == entries[0]
    assert db.read("first", 1000, 1001, after=cursor, limit=1)[0][1] == entries[1]
    db.clear("first", "second")
    assert not db.read("first", 0, 2000, after=cursor, limit=10)
    assert not db.read("second", 0, 2000, limit=10)
    assert not db.append("first", entries)
    assert db.append("second", entries[:1]) == 1
    db.clear("first", "second")
    with pytest.raises(ValueError):
        db.clear("first", "third")
    assert db.read("second", 0, 2000, limit=10)[0][1] == entries[0]


def test_missing_owner_does_not_relabel_transcripts(tmp_path):
    path = tmp_path / "transcripts.sqlite"
    old = TranscriptStore(path, "first", clock=lambda: 10)
    assert old.append("first", [Transcript("source", 0, 100, 1000, "原文")]) == 1
    with old._transaction() as db:
        db.execute("DELETE FROM owner")
    new = TranscriptStore(path, "second", clock=lambda: 20)
    assert new.conflict and not new.read("second", 0, 10**6, limit=5)
    with new._transaction() as db:
        assert db.execute("SELECT text FROM transcript").fetchall() == [("原文",)]
        assert db.execute("SELECT session FROM owner").fetchone() is None
