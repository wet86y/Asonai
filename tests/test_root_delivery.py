"""根代理双向消息使用正式会话投递入口及隔离持久信箱。"""
import asyncio
from types import SimpleNamespace

from voice_terminal.server.websocket import SessionRuntime
from voice_terminal.server.product import ShadowProductProjection
from voice_terminal.shadow_agent.contracts import ShadowEvent
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.runtime import ConversationRuntime
from voice_terminal.shadow_agent.durable_mailbox import DurableVoiceMailbox


def runtime(tmp_path):
    value = object.__new__(SessionRuntime)
    value._session_lock = asyncio.Lock()
    value._voice_mailbox_delivery_lock = asyncio.Lock()
    value._voice_mailbox = DurableVoiceMailbox(tmp_path / 'mailbox.json')
    value.history = SessionLedger()
    value.history.current_clarification = value._current_clarification
    value.conversation = ConversationRuntime()
    value.shadow_session = SimpleNamespace(dsh_session_id='voice-shadow-root', voice_session_id='voice-1', epoch=1)
    value._root_guidance_seen = {}
    value._root_guidance_scope = value.history.secondary_mailbox.new_scope()
    value.state = SimpleNamespace(listening=False)
    value.continuity = SimpleNamespace(user_started=lambda: None)
    value.controller = None
    return value


def payload(event_id, **extra):
    return dict(event_id=event_id, source_session_id='voice-shadow-root', voice_session_id='voice-1',
                epoch=1, text='实际确认的信息', **extra)


def test_workbench_preserves_only_user_notice_on_natural_stop(tmp_path):
    async def scenario():
        value = runtime(tmp_path)
        value.shadow_product = ShadowProductProjection()
        value.shadow_session.activation_id = "current"
        assert await value.publish_voice_event({**payload("notice"), "text": "第一行\n第二行"}) == "accepted"
        assert await value.publish_voice_event(payload("private", delivery="model_guidance")) == "accepted"
        value.shadow_product.update_events([ShadowEvent("end", "no_action", "内部原因", 1, activation_id="current")])
        snapshot = value.shadow_product.snapshot({"activation_id": None})
        assert snapshot["root_reply"] == {"text": "第一行\n第二行", "event_kind": "information"}
        assert "内部原因" not in str(snapshot)
    asyncio.run(scenario())


def test_notices_wait_for_listening_then_deliver_exactly_once(tmp_path):
    async def scenario():
        value = runtime(tmp_path)
        received = []

        async def accept(item):
            received.append(item)

        value.controller = SimpleNamespace(episode=SimpleNamespace(closed=False), accept_durable_voice_event=accept)
        assert await value.publish_voice_event(payload('first')) == 'accepted'
        assert await value.publish_voice_event(payload('second')) == 'accepted'
        assert not received
        assert len(await value._voice_mailbox.pending()) == 2
        value.state.listening = True
        await value._deliver_voice_mailbox()
        await value._deliver_voice_mailbox()
        assert [item.event_id for item in received] == ['first', 'second']
        assert await value.publish_voice_event(payload('first')) == 'duplicate'
        assert len(received) == 2
    asyncio.run(scenario())


def test_guidance_only_enters_secondary_and_old_consumption_keeps_new_version(tmp_path):
    async def scenario():
        value = runtime(tmp_path)
        first = payload('guidance-1', delivery='model_guidance', payload={'topic': 'answer'})
        assert await value.publish_voice_event(first) == 'accepted'
        old = value.history.secondary_mailbox.snapshot()
        second = payload('guidance-2', delivery='model_guidance', payload={'topic': 'answer'})
        assert await value.publish_voice_event(second) == 'accepted'
        value.history.secondary_mailbox.consume(old)
        remaining = value.history.secondary_mailbox.snapshot()
        assert len(remaining) == 1
        assert next(iter(remaining.values()))['payload']['event_id'] == 'guidance-2'
        assert not await value._voice_mailbox.pending()
        assert not value.history.entries
        assert await value.publish_voice_event(first) == 'duplicate'
        assert await value.publish_voice_event({**first, 'text': '变更正文'}) == 'conflict'
    asyncio.run(scenario())


def test_reset_rejects_late_delivery_and_cannot_deliver_queued_old_notice(tmp_path):
    async def scenario():
        value = runtime(tmp_path)
        assert await value.publish_voice_event(payload('old')) == 'accepted'
        value.shadow_session.epoch = 2
        assert await value.publish_voice_event(payload('late')) == 'stale'

        async def reject(_item):
            raise AssertionError('旧代次提醒不能进入新会话')

        value.controller = SimpleNamespace(episode=SimpleNamespace(closed=False), accept_durable_voice_event=reject)
        value.state.listening = True
        await value._deliver_voice_mailbox()
        assert not await value._voice_mailbox.pending()
    asyncio.run(scenario())


def test_root_execution_survives_natural_stop_and_rejects_inflight_delivery_after_revoke(tmp_path):
    async def scenario():
        value = runtime(tmp_path)
        value.shadow_session.execution_id = "original"
        value.shadow_session.activation_id = None  # 自然结束不撤销已受理工作。
        assert await value.publish_voice_event(payload("before", execution_id="original")) == "accepted"
        assert await value.publish_voice_event(payload("before-guidance", execution_id="original", delivery="model_guidance")) == "accepted"

        async with value._session_lock:
            pending = [asyncio.create_task(value.publish_voice_event(payload(event_id, execution_id="original", delivery=delivery)))
                       for event_id, delivery in [("late-notice", "user_notice"), ("late-guidance", "model_guidance")]]
            await asyncio.sleep(0)
            value.shadow_session.execution_id = "successor"  # 同一代次的显式撤销。
        assert await asyncio.gather(*pending) == ["stale", "stale"]
        assert "late-guidance" not in str(value.history.secondary_mailbox.snapshot())
        assert [event.event_id for event in await value._voice_mailbox.pending()] == ["before"]
        assert await value.publish_voice_event(payload("after", execution_id="successor")) == "accepted"
        assert await value.publish_voice_event(payload("after-guidance", execution_id="successor", delivery="model_guidance")) == "accepted"
        assert "after-guidance" in str(value.history.secondary_mailbox.snapshot())
        assert await value.publish_voice_event(payload("after", execution_id="successor")) == "duplicate"

    asyncio.run(scenario())


def test_device_slot_change_and_independent_trigger_share_interface(tmp_path):
    value = runtime(tmp_path)
    events = []
    value.root_mailbox = SimpleNamespace(trigger=lambda source, revision: events.append((source, revision)))
    value.root_device_changed('desktop', 'windows', 1)
    assert not events
    value.root_device_changed('desktop', 'windows', 2, trigger=True)
    assert events == [('device:desktop:windows', 2)]
    assert value.history.shadow_context_snapshot().frames[-1].content == {'device': 'desktop', 'section': 'windows', 'revision': 2}


def test_root_guidance_and_notice_reenter_actual_voice_model_once(tmp_path):
    from tests.test_secondary_mailbox import CapturingProvider, request_snapshot, wait_for_calls
    from tests.test_scheduler_staircase import _speaking_runtime, _finish_blocking_request

    async def scenario():
        owner = runtime(tmp_path)
        provider = CapturingProvider()
        voice = _speaking_runtime(provider)
        voice.ledger = owner.history
        voice._ensure_runner = lambda: None
        voice.scheduler.start_heartbeat(0.0)
        voice.scheduler.arm(0.0, turn_id="turn-a")
        owner.controller = SimpleNamespace(episode=voice, accept_durable_voice_event=voice.accept_durable_voice_event)
        owner.state.listening = True
        try:
            assert await owner.publish_voice_event(payload("guidance", delivery="model_guidance")) == "accepted"
            await voice._on_heartbeat(3.6)
            assert provider.calls == 0
            await voice._on_heartbeat(4.0)
            assert provider.calls == 0
            voice.pending.add("USER_INPUT_FINALIZED")
            await voice._on_heartbeat(4.1)
            await wait_for_calls(provider, 1)
            rows = request_snapshot(provider.messages[-1])["runtime"]["secondary_items"]
            assert any(row["kind"] == "model_guidance" and row["payload"]["text"] == "实际确认的信息" for row in rows)
            await _finish_blocking_request(voice, provider)
            assert await owner.publish_voice_event(payload("notice")) == "accepted"
            await voice._on_heartbeat(4.4)
            await wait_for_calls(provider, 2)
            assert "实际确认的信息" in str(provider.messages[-1])
            await _finish_blocking_request(voice, provider)
            await voice._on_heartbeat(8.0)
            assert provider.calls == 2
            assert not await owner._voice_mailbox.pending()
        finally:
            await voice.stop()

    asyncio.run(scenario())
