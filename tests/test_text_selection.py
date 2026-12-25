"""主动文字交付和轮次归属。"""
import asyncio
from datetime import datetime
import pytest
from tests.test_region_selection import fixture, message
from voice_terminal.server.text_selection import TextInbox


@pytest.mark.asyncio
async def test_manual_text_without_speech():
    runtime, ep, provider, wakes, _ = fixture()
    inbox = TextInbox(runtime, "fixture")
    assert not ep.input_scope_closed
    runtime.llm.supports_images = False
    try:
        await inbox.receive(message(runtime, "release"))
        row = message(runtime, "text")
        first = '  abc\n\t"中文"\\'
        await inbox.receive(dict(row, index=0, final=False, text=first))
        assert not wakes
        assert await inbox.receive(dict(row, index=1, final=True, text="def  ")) == "accepted"
        calls = await asyncio.wait_for(provider.calls.get(), 3)
        [entry] = [e for e in ep.ledger.entries if e.kind == "input"]
        assert entry.content == entry.metadata["history_content"] == first + "def  "
        # 会话统一在模型历史正文前展示编号和本地时间。
        stamp = datetime.fromisoformat(entry.metadata["occurred_at"]).astimezone().isoformat(timespec="milliseconds")
        assert [m["content"] for m in calls if m["role"] == "user"] == [f"【记录1】[{stamp}] " + first + "def  "]
        assert await inbox.receive(message(runtime, "release")) == "duplicate"
        assert wakes == [("voice_request", "aff-1")]
        assert ep.ledger.conversation.entries[-1]["text_inputs"][0]["text"] == first + "def  "
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_same_turn_preserves_manual_text_after_final_and_reconnect():
    from types import SimpleNamespace
    runtime, ep, provider, wakes, _ = fixture()
    inbox = TextInbox(runtime, "fixture")
    runtime.state.listening = True
    runtime.controller.workspace = SimpleNamespace(turn_id="turn-a")
    try:
        for key in ("aaa-1", "aaa-2"):
            await inbox.receive(message(runtime, "release", key))
            await inbox.receive(dict(message(runtime, "text", key), index=0, final=True, text="代码"))
        ep._wake("USER_SEGMENT_UPDATED", turn_id="turn-a")
        await ep._on_heartbeat(0.4)
        await asyncio.wait_for(provider.calls.get(), 3)
        assert ep.active_request_source_turn_id == "turn-a"
        assert not ep.region_input.pending
        log = ep.ledger.conversation
        log.append("user_turn", conversation_id=ep.episode_id, turn_id="turn-a", text="检查")
        log.restore(log.snapshot())
        assert [x["text"] for x in log.entries[-1]["text_inputs"]] == ["代码", "代码"]
        assert log.entries[-1]["text"] == "检查"
        assert [f.kind for f in ep.ledger.shadow_context_snapshot().frames] == ["user_text"] * 2
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_reject_incomplete_and_stale_text():
    runtime, ep, provider, wakes, _ = fixture()
    inbox = TextInbox(runtime, "fixture")
    await inbox.receive(message(runtime, "release"))
    with pytest.raises(ValueError):
        await inbox.receive(dict(message(runtime, "text"), index=1, final=True, text="尾片"))
    await inbox.receive(message(runtime, "release"))
    runtime.floating_display.disconnect("fixture")
    with pytest.raises(ValueError):
        await inbox.receive(dict(message(runtime, "text"), index=0, final=True, text="过期"))
    assert not wakes


@pytest.mark.asyncio
async def test_manual_text_replay_after_episode_error_and_restart(tmp_path):
    from types import SimpleNamespace
    from voice_terminal.session.ledger import SessionLedger
    runtime, ep, provider, wakes, _ = fixture()
    ep.ledger.attach_storage(tmp_path, resume=True)
    inbox = TextInbox(runtime, "fixture")
    runtime.state.listening = True
    runtime.controller.workspace = SimpleNamespace(turn_id="turn-a")
    try:
        release = message(runtime, "release")
        body = dict(message(runtime, "text"), index=0, final=True, text="示例")
        await inbox.receive(release)
        assert await inbox.receive(body) == "accepted"
        assert ep.ledger.journal.flush()
        recovered = SessionLedger()
        recovered.attach_storage(tmp_path, resume=True)
        try:
            assert recovered.has_manual_text("aff-1")
            assert recovered.conversation.entries[-1]["text_inputs"][0]["status"] == "送达未确认"
        finally:
            recovered.close_storage()
        await ep.end("fatal_error")
        assert await inbox.receive(release) == "duplicate"
        assert await inbox.receive(body) == "duplicate"
        assert len(wakes) == 1
        assert len(ep.ledger.shadow_context_snapshot().frames) == 1
    finally:
        await ep.stop()
        ep.ledger.close_storage()


@pytest.mark.asyncio
async def test_abort_partial_text_releases_only_its_own_buffers():
    runtime, ep, provider, wakes, _ = fixture()
    inbox = TextInbox(runtime, "fixture")
    try:
        for key in ("first", "second"):
            await inbox.receive(message(runtime, "release", key))
            await inbox.receive(dict(message(runtime, "text", key), index=0, final=False, text="首片"))
        await inbox.receive(message(runtime, "abort", "first"))
        assert list(inbox.releases) == ["second"]
        inbox.close()
        assert not inbox.releases and not wakes and provider.calls.empty()
    finally:
        await ep.stop()
