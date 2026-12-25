import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, PropertyMock, patch

import pytest

from tests import test_product_api as product_support
from tests.test_observation_coordinator import material, Transport
from voice_terminal.screen_observation.coordinator import ObservationCycle
from voice_terminal.agent.decision_envelope import Action
from tests.test_observation_main_voice_requests import main_voice


@pytest.fixture
def harness():
    instance = product_support.ProductApiTests()
    instance.setUp()
    try:
        yield instance
    finally:
        instance.tearDown()


def test_observation_diary_api_reads_current_session_with_pagination(harness):
    from tests.test_observation_diary import submission
    async def run():
        history = harness.runtime.history
        history.commit_runtime_context("observation_submission", submission("step1", "desktop", 1))
        history.commit_runtime_context("observation_submission", submission("step2", "window", 2))
        path = "/api/v1/product/screen-observation/diary"
        result = await harness._request("GET", path + "?task_id=window&limit=1")
        assert result.status_code == 200 and result.headers["Cache-Control"] == "no-store"
        assert [item["request_id"] for item in result.json()["items"]] == ["step2"]
        assert result.json()["next_offset"] is None
        result = await harness._request("GET", path + "?limit=101")
        assert result.status_code == 422
    asyncio.run(run())


def test_observation_receipt_recovery_persists_before_wake_and_accepts_passive_late_display(harness):
    from voice_terminal.agent.root_scheduler import RootMailbox
    async def run():
        runtime = harness.runtime
        session = SimpleNamespace(voice_session_id=runtime.conversation.conversation_id, dsh_session_id="receipt-root", epoch=1,
            prepare_callback_binding=AsyncMock(), observation_material_ready=Mock())
        base = {"protocol_version": "2.0", "voice_session_id": session.voice_session_id, "dsh_session_id": session.dsh_session_id,
            "epoch": 1, "source": "screen_observer", "request_id": "late-display-callback", "notification_id": "late-display", "wake_root": False}
        receipt = {"id": "original:receipt:2", "worker_id": "archived-observer", "voice_session_id": session.voice_session_id,
            "dsh_session_id": session.dsh_session_id, "epoch": 1, "display": {"state": "visible", "delivery": 3}}
        body = {**base, "application_receipt": receipt}
        path = "/api/internal/dsh-bridge/root.trigger"
        with patch.object(runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(runtime.dsh.bridge_hub, "resolve", return_value=session):
            runtime.root_mailbox = None
            first = await harness._request("POST", path, json=body)
            assert first.status_code == 200 and first.json()["result"] == "accepted"
            before = len(runtime.history._shadow_frames)
            repeated = await harness._request("POST", path, json=body)
            assert repeated.json()["result"] == "duplicate"
            assert len(runtime.history._shadow_frames) == before
            assert runtime.history.observation_receipt_record(receipt["id"])["display"]["state"] == "visible"
            assert not any(frame.kind.startswith("observation_receipt") for frame in runtime.history._shadow_frames)
            mailbox = runtime.root_mailbox = RootMailbox(session, lambda: False, ready=lambda: False)
            # 旧版成功展示可能继承前一条发现的唤醒状态，仍不应形成新的业务通知。
            visible = {**body, "request_id": "visible-with-old-wake", "wake_root": True,
                       "application_receipt": {**receipt, "id": "another:receipt:1", "action": "show_floating_display",
                                               "root_wake": "queued", "needs_root": True}}
            assert (await harness._request("POST", path, json=visible)).json()["result"] == "accepted"
            assert not mailbox.seen and not any(frame.kind == "observation_notice" for frame in runtime.history._shadow_frames)
            failed = {**body, "request_id": "failed-callback", "notification_id": "failed-application", "wake_root": True,
                "application_receipt": {**receipt, "id": "original:receipt:3", "error": "展示无法加载", "display": {"state": "rejected", "delivery": 3}}}
            result = await harness._request("POST", path, json=failed)
            assert result.status_code == 200
            [notice] = [frame.content for frame in runtime.history._shadow_frames if frame.kind == "observation_notice"]
            assert ("screen_observer", notice["notice_id"]) in mailbox.seen
            assert notice["error"] == "展示无法加载" and notice["display_state"] == "rejected"
            assert "display" not in notice and "version" not in notice
            assert (await harness._request("POST", path, json=failed)).json()["result"] == "duplicate"
            assert len([frame for frame in runtime.history._shadow_frames if frame.kind == "observation_notice"]) == 1
            conflict = {**body, "application_receipt": {**receipt, "display": {"state": "rejected"}}}
            assert (await harness._request("POST", path, json=conflict)).status_code == 409
            await mailbox.close()
    asyncio.run(run())


def test_cold_terminal_http_accepts_original_result_without_restoring_device_authority(harness):
    from tests.test_dsh_bridge import FakeClient, FakeContext
    from voice_terminal.dsh.bridge import DshMappingStore, DshShadowAgentSession
    async def run():
        store = DshMappingStore(harness.root / "terminal-callback.json")
        client, events = FakeClient(), []
        async def received(event):
            events.append(event)
        options = dict(client=client, mapping_store=store, context_source=FakeContext(), voice_session_id="cold-voice",
                       workspace=harness.root, production_sink=received)
        first = DshShadowAgentSession(**options)
        await first.request_wake()
        body = {"protocol_version": "2.0", "voice_session_id": "cold-voice", "dsh_session_id": first.dsh_session_id,
                "epoch": 1, "activation_id": first.activation_id, "context_revision": 2,
                "request_id": "cold-first-terminal", "event_id": "cold-first-terminal", "event": {"type": "result", "text": "原运行已结束"}}
        cold = DshShadowAgentSession(**options)
        with patch.object(harness.runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(harness.runtime.dsh.bridge_hub, "resolve", return_value=cold):
            query = {key: value for key, value in body.items() if key not in {"event", "event_id"}}
            control = await harness._request("POST", "/api/internal/dsh-bridge/device.windows", json={**query, "device_id": "server"})
            assert control.status_code == 409
            accepted = await harness._request("POST", "/api/internal/dsh-bridge/shadow.event", json=body)
            assert accepted.status_code == 200 and accepted.json()["result"] == "accepted"
            assert (await harness._request("POST", "/api/internal/dsh-bridge/shadow.event", json=body)).json()["result"] == "duplicate"
        assert len(events) == 1 and cold.activation_id is None
    asyncio.run(run())


def test_dsh_queries_share_archive_and_originals_then_reject_retired_cycle(harness):
    async def run():
        runtime = harness.runtime
        identity = runtime.conversation.conversation_id
        cycle = ObservationCycle(harness.root, Transport(), runtime.history.secondary_mailbox,
                                 device_id="local", cycle_id="cycle")
        cycle.voice_session_id = identity
        cycle.archive.add_batch([material(1)])
        service = runtime.history.screen_observation
        service.cycle = cycle
        runtime.history.commit_input("turn", "完整交互原文")
        session = SimpleNamespace(voice_session_id=identity, dsh_session_id="dsh-fixture", epoch=1, activation_id="fixture-active",
                                  prepare_callback_binding=AsyncMock())
        base = {"protocol_version": "2.0", "request_id": "fixture-request", "voice_session_id": identity,
                "dsh_session_id": "dsh-fixture", "epoch": 1, "activation_id": "fixture-active"}
        with patch.object(type(service), "audio_available", new_callable=PropertyMock, return_value=True), patch.object(
                runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(
                runtime.dsh.bridge_hub, "resolve", return_value=session):
            state = await harness._request("POST", "/api/internal/dsh-bridge/observation.state", json=base)
            assert state.status_code == 200 and state.json()["cycle_id"] == "cycle"
            service.record_point(at="1970-01-01T00:00:01+00:00", focus="留意构建结果")
            shared_point = await harness._request("POST", "/api/internal/dsh-bridge/observation.query", json={**base,
                "query": "observation_point", "parameters": {"operation": "set", "point_key": "default",
                    "at": "1970-01-01T00:00:01+00:00", "focus": "留意构建结果"}})
            assert shared_point.status_code == 200
            stale_point = await harness._request("POST", "/api/internal/dsh-bridge/observation.query", json={**base,
                "activation_id": "ended-activation", "query": "observation_point",
                "parameters": {"operation": "clear", "point_key": "", "at": "", "focus": ""}})
            assert stale_point.status_code == 409
            assert service.status()['attention_points'][0]['focus'] == '留意构建结果'
            assert shared_point.json()['query_result']['changed'] is False
            point = await harness._request("POST", "/api/internal/dsh-bridge/observation.state", json=base)
            assert point.json()["attention_points"][0]["focus"] == "留意构建结果"
            assert point.json()["attention_points"][0]["reference"]["asset_id"] == "1"
            query = await harness._request("POST", "/api/internal/dsh-bridge/observation.query", json={**base,
                "query": "observation", "parameters": {"at": "1970-01-01T00:00:20+00:00"}})
            assert query.status_code == 200
            assert query.json()["query_result"]["assets"][0]["asset_id"] == "1"
            cycle.archive.add_transcript({"cycle_id": "cycle", "sequence": 8, "from": 19, "to": 21,
                                          "text": "独立字幕", "endpoint": "不可暴露"})
            for kind in ("audio", "structure"):
                history = await harness._request("POST", "/api/internal/dsh-bridge/observation.query", json={**base,
                    "query": "observation", "parameters": {"task_id": "1", "material": kind,
                                                           "at": "1970-01-01T00:00:20+00:00"}})
                assert history.status_code == 200
                page = history.json()["query_result"]
                assert page["task_id"] == "1" and page["material"] == kind and "assets" not in page
                if kind == "audio":
                    assert page["items"][0]["text"] == "独立字幕" and "endpoint" not in page["items"][0]
                else:
                    assert page["items"] == []
            image = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "cycle_id": "cycle", "asset_id": "1"})
            assert image.status_code == 200 and image.content == material(1)[1]
            original = await harness._request("POST", "/api/internal/dsh-bridge/observation.query", json={**base,
                "query": "interaction", "parameters": {}})
            assert original.status_code == 200
            assert original.json()["query_result"]["items"][0]["text"] == "完整交互原文"
            assert cycle.consumed_through == 0 and cycle.received_through == 0
            pin_body = {**base, "cycle_id": "cycle", "asset_ids": ["1"], 'budget_owner': 'a' * 32}
            pinned = await harness._request("POST", "/api/internal/dsh-bridge/observation.pin", json=pin_body)
            assert pinned.status_code == 200
            token = pinned.json()["lease_id"]
            assert pinned.json()['dsh_budget_bytes'] == len(material(1)[1])
            assert cycle.archive.status()['external_reserved_bytes'] == 0
            duplicate = await harness._request("POST", "/api/internal/dsh-bridge/observation.pin", json=pin_body)
            assert duplicate.json()["lease_id"] == token
            import threading
            from voice_terminal.screen_observation.archive import ObservationReadLease
            entered, resume = threading.Event(), threading.Event()
            read = ObservationReadLease.read
            def slow(lease, asset):
                entered.set()
                if not resume.wait(3):
                    raise RuntimeError('合成慢盘等待超时')
                return read(lease, asset)
            with patch.object(ObservationReadLease, 'read', slow):
                reading = asyncio.create_task(harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                    "cycle_id": "cycle", "asset_id": "1", "lease_id": token}))
                try:
                    assert await asyncio.to_thread(entered.wait, 1)
                    assert not reading.done()
                    status = await asyncio.wait_for(harness._request("POST", "/api/internal/dsh-bridge/observation.state", json=base), .5)
                    assert status.status_code == 200 and not reading.done()
                finally:
                    resume.set()
                    fetched = await reading
            assert fetched.status_code == 200
            service._expire_external_read(token)
            assert cycle.archive.status()['external_reserved_bytes'] == len(material(1)[1])
            successor = await harness._request("POST", "/api/internal/dsh-bridge/observation.pin", json=pin_body)
            new_token = successor.json()['lease_id']
            assert new_token != token
            new_image = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "cycle_id": "cycle", "asset_id": "1", "lease_id": new_token})
            assert new_image.status_code == 200
            assert cycle.archive.status()['external_reserved_bytes'] == 2 * len(material(1)[1])
            session.epoch = 2
            for _ in range(2):
                late_release = await harness._request("POST", "/api/internal/dsh-bridge/observation.release", json={**base,
                    "lease_id": token})
                assert late_release.status_code == 200
                assert cycle.archive.status()['external_reserved_bytes'] == len(material(1)[1])
            session.epoch = 1
            token = new_token
            cycle.invalidate()
            expired = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "cycle_id": "cycle", "asset_id": "1"})
            assert expired.status_code == 409
            retained = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "cycle_id": "cycle", "asset_id": "1", "lease_id": token})
            assert retained.status_code == 200 and retained.content == material(1)[1]
            assert cycle.archive.status()['external_reserved_bytes'] == len(material(1)[1])
            repeated = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "cycle_id": "cycle", "asset_id": "1", "lease_id": token})
            assert repeated.status_code == 200 and cycle.archive.status()['external_reserved_bytes'] == len(material(1)[1])
            late_pin = await harness._request("POST", "/api/internal/dsh-bridge/observation.pin", json={**pin_body,
                "request_id": "after-cycle"})
            assert late_pin.status_code == 409
            released = await harness._request("POST", "/api/internal/dsh-bridge/observation.release", json={**base,
                "lease_id": token})
            assert released.status_code == 200
            assert cycle.archive.status()['external_reserved_bytes'] == 0
            duplicate_release = await harness._request("POST", "/api/internal/dsh-bridge/observation.release", json={**base,
                "lease_id": token})
            assert duplicate_release.status_code == 200 and cycle.archive.status()['external_reserved_bytes'] == 0
            gone = await harness._request("POST", "/api/internal/dsh-bridge/observation.asset", json={**base,
                "asset_id": "1", "lease_id": token})
            assert gone.status_code == 409
            state = await harness._request("POST", "/api/internal/dsh-bridge/observation.state", json=base)
            assert state.json()["cycle_id"] is None
            assert "attention_points" not in state.json()
        await service.close()
    asyncio.run(run())


def test_observation_internal_query_requires_authenticated_binding(harness):
    async def run():
        response = await harness._request("POST", "/api/internal/dsh-bridge/observation.query",
            json={"query": "observation", "parameters": {"at": "2026-11-22T10:00:00+08:00"}})
        assert response.status_code == 401
    asyncio.run(run())


@pytest.mark.parametrize("operation", ["state", "control", "action", "query", "pin", "release", "asset"])
def test_every_observation_callback_enforces_transport_and_binding_before_business(harness, operation):
    async def run():
        hub = harness.runtime.dsh.bridge_hub
        identity = harness.runtime.conversation.conversation_id
        session = SimpleNamespace(voice_session_id=identity, dsh_session_id="binding-a", epoch=1,
                                  prepare_callback_binding=AsyncMock())
        hub.register(session)
        path = "/api/internal/dsh-bridge/observation." + operation
        base = {"protocol_version": "2.0", "request_id": "boundary-test",
                "voice_session_id": identity, "dsh_session_id": "binding-a", "epoch": 1}
        auth = {"authorization": "Bearer " + hub._token}
        unauthorized = await harness._request("POST", path, json=base)
        assert unauthorized.status_code == 401
        wrong_type = await harness._request("POST", path, content="{}", headers=auth)
        assert wrong_type.status_code == 415
        malformed = await harness._request("POST", path, content="{", headers={**auth, "content-type": "application/json"})
        assert malformed.status_code == 400
        for patch_body, status in (({"protocol_version": "1.0"}, 409),
                                   ({"voice_session_id": "missing"}, 404),
                                   ({"dsh_session_id": "other-binding"}, 409),
                                   ({"epoch": 2}, 409)):
            response = await harness._request("POST", path, json={**base, **patch_body}, headers=auth)
            assert response.status_code == status, (operation, patch_body, response.text)
        assert harness.runtime.history.screen_observation.cycle is None
        hub.unregister(session)
    asyncio.run(run())


def test_full_archive_resume_returns_explained_conflict_and_preserves_cycle(harness):
    async def run():
        service = harness.runtime.history.screen_observation
        cycle = ObservationCycle(harness.root, Transport(), harness.runtime.history.secondary_mailbox,
                                 device_id='local', cycle_id='cycle')
        cycle.voice_session_id = harness.runtime.conversation.conversation_id
        service.cycle = cycle
        cycle.archive.add_batch([material(1)])
        cycle.storage_full = True
        response = await harness._request('POST', '/api/v1/product/screen-observation/control',
                                          json={'operation': 'resume'})
        assert response.status_code == 409
        assert '预算已满' in response.json()['detail']
        assert not cycle.closed and cycle.query(at=1)['assets'][0]['asset_id'] == '1'
        await service.close()
    asyncio.run(run())


@pytest.mark.parametrize("operation", [[], {}, None, True, "start"])
def test_capture_controls_reject_invalid_operations_without_server_error(harness, operation):
    async def run():
        response = await harness._request("POST", "/api/v1/product/screen-observation/control",
                                          json={"operation": operation})
        assert response.status_code == 422
        assert harness.runtime.history.screen_observation.cycle is None
    asyncio.run(run())


@pytest.mark.parametrize("source", ["research_completed", "research_stage"])
def test_research_trigger_requires_live_mailbox_and_durable_receipt(harness, source):
    async def run():
        from voice_terminal.agent.root_scheduler import RootMailbox
        runtime = harness.runtime
        identity = runtime.conversation.conversation_id
        session = SimpleNamespace(voice_session_id=identity, dsh_session_id="dsh-trigger", epoch=1,
                                  prepare_callback_binding=AsyncMock())
        body = {"protocol_version": "2.0", "request_id": "research-task-1", "voice_session_id": identity,
                "dsh_session_id": "dsh-trigger", "epoch": 1, "source": source}
        with patch.object(runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(
                runtime.dsh.bridge_hub, "resolve", return_value=session):
            runtime.root_mailbox = None
            unavailable = await harness._request("POST", "/api/internal/dsh-bridge/root.trigger", json=body)
            assert unavailable.status_code == 503
            assert unavailable.json()["result"] == "unavailable"
            mailbox = runtime.root_mailbox = RootMailbox(session, lambda: False, ready=lambda: False)
            mailbox.epoch = 1
            journal = runtime.history.journal
            if journal is None:
                runtime.history.journal = SimpleNamespace(flush=Mock(side_effect=[False, True]))
            else:
                original = journal.flush
                journal.flush = Mock(side_effect=[False, True])
            try:
                pending = await harness._request("POST", "/api/internal/dsh-bridge/root.trigger", json=body)
                assert pending.status_code == 503 and pending.json()["result"] == "pending"
                repeated = await harness._request("POST", "/api/internal/dsh-bridge/root.trigger", json=body)
                assert repeated.status_code == 200 and repeated.json()["result"] == "duplicate"
                assert mailbox.direct == {source: "research-task-1"}
                assert len(mailbox.seen) == 1
            finally:
                if journal is None:
                    runtime.history.journal = None
                else:
                    journal.flush = original
                await mailbox.close()
    asyncio.run(run())


def test_observation_settings_are_fixed_and_legacy_write_api_is_removed(harness):
    from voice_terminal.server.product import ProductSettingsStore, apply_settings_to_config
    from voice_terminal.config import AppConfig
    import json

    fixed = {'enabled': True, 'max_targets': 4, 'model_strategy':'inherit', 'model_candidates':(), 'reasoning_effort':'auto', 'memory_window_seconds': 600,
             'memory_limit_mib': 50, 'archive_limit_mib': 1024}
    legacy = {'screen_observation': {'enabled': False, 'memory_window_seconds': 300,
                                   'memory_limit_mib': 32, 'archive_limit_mib': 2048}}
    path = harness.root / 'legacy-observation-settings.json'
    path.write_text(json.dumps(legacy), encoding='utf-8')
    store = ProductSettingsStore(path=path, config=harness.runtime.config)
    assert store.settings_only()['screen_observation'] == {**fixed, 'model_candidates': []}
    assert vars(store.effective_config().screen_observation) == fixed
    assert vars(apply_settings_to_config(harness.runtime.config, legacy).screen_observation) == fixed
    assert vars(AppConfig.from_mapping(legacy).screen_observation) == fixed

    async def run():
        response = await harness._request('PUT', '/api/v1/product/settings/screen-observation',
                                          json={'enabled': False})
        assert response.status_code == 404
        current = await harness._request('GET', '/api/v1/product/snapshot')
        assert current.json()['settings']['screen_observation'] == {**fixed, 'model_candidates': []}
        url = '/api/v1/product/settings/observation-policy'
        policy = dict(max_targets=6, model_strategy='dedicated', model_candidates=['minimax'], reasoning_effort='medium')
        for invalid in (dict(max_targets=9), dict(model_candidates=[]), dict(enabled=False)):
            assert (await harness._request('PUT', url, json={**policy, **invalid})).status_code == 422
        response = await harness._request('PUT', url, json=policy)
        assert response.status_code == 200, response.text
        saved = (await harness._request('GET', '/api/v1/product/snapshot')).json()['settings']['screen_observation']
        assert saved == {**fixed, **policy}
    asyncio.run(run())


def test_voice_dsh_and_settings_share_one_cycle_and_query_contract(harness):
    async def run():
        runtime = harness.runtime
        identity = runtime.conversation.conversation_id
        service = runtime.history.screen_observation
        transport = Transport()
        cycle = ObservationCycle(harness.root, transport, runtime.history.secondary_mailbox,
                                 device_id="local", cycle_id="shared-cycle")
        cycle.voice_session_id = identity
        service.cycle = cycle
        row, pixels = material(1)
        row["cycle_id"] = cycle.cycle_id
        cycle.archive.add(row, pixels)
        session = SimpleNamespace(voice_session_id=identity, dsh_session_id="dsh-fixture", epoch=1,
                                  prepare_callback_binding=AsyncMock())
        base = {"protocol_version": "2.0", "request_id": "shared-request", "voice_session_id": identity,
                "dsh_session_id": "dsh-fixture", "epoch": 1}
        voice, _ = main_voice(runtime.llm, runtime.history)
        voice.episode_id = identity
        voice._wake = Mock()
        parameters = {"at": "1970-01-01T00:00:01+00:00", "start": "", "end": "", "offset": 0, "limit": 8}
        try:
            await cycle.start()
            with patch.object(runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(
                    runtime.dsh.bridge_hub, "resolve", return_value=session):
                response = await harness._request("POST", "/api/internal/dsh-bridge/observation.query",
                    json={**base, "query": "observation", "parameters": parameters})
                assert response.status_code == 200
                assert not service._recalls
                assert response.json()["query_result"]["assets"][0]["asset_id"] == row["asset_id"]
                assert not hasattr(voice, "_execute_observation_query")
                assert not service._recalls
                assert cycle.consumed_through == cycle.received_through == 0

                # 暂停和恢复均由共享服务处理，不重新创建周期，也不消费图片。
                for operation in ("pause", "resume"):
                    response = await harness._request("POST", "/api/v1/product/screen-observation/control",
                                                      json={"operation": operation})
                    assert response.status_code == 200
                    assert response.json()["screen_observation"] == service.status()
                    assert response.json()["screen_observation"]["cycle_id"] == cycle.cycle_id
                assert [operation for operation, _ in transport.calls] == ["pause", "resume"]

                # 旧会话绑定不能读取新周期；拒绝后当前周期仍保持有效。
                cycle.voice_session_id = "next-voice-session"
                runtime.conversation.conversation_id = "next-voice-session"
                response = await harness._request("POST", "/api/internal/dsh-bridge/observation.query",
                    json={**base, "query": "observation", "parameters": parameters})
                assert response.status_code == 422 and not cycle.closed
                assert not hasattr(voice, "_execute_observation_actions")
                voice._wake.assert_not_called()
                assert not service._attention_points
                assert service.active_cycle("next-voice-session") is cycle
        finally:
            await service.close()
    asyncio.run(run())

def test_window_companion_callback_requires_current_activation_and_explicit_target(harness):
    async def run():
        runtime = harness.runtime
        identity = runtime.conversation.conversation_id
        episode = SimpleNamespace(episode_id=identity)
        session = SimpleNamespace(voice_session_id=identity, dsh_session_id="fixture", epoch=1,
                                  activation_id="active", prepare_callback_binding=AsyncMock())
        base = {"protocol_version": "2.0", "voice_session_id": identity, "dsh_session_id": "fixture",
                "epoch": 1, "activation_id": "active", "operation": "start"}
        route = {"device_id": "local", "connection_generation": 1, "executor_generation": 1}
        assignment = {"focus": "检查结果", "wake_voice_when": "完成", "wake_root_when": "失败"}
        base.update(assignment=assignment, request_id="control-test")
        window = {"window_id": 12, "process_id": 22, "class_name": "Fixture"}
        path = "/api/internal/dsh-bridge/observation.control"
        control = AsyncMock(return_value={"state": "running", "requested": True, "window": window})
        with patch.object(runtime, "controller", SimpleNamespace(episode=episode)), patch.object(
                runtime.dsh.bridge_hub, "authorize", return_value=True), patch.object(
                runtime.dsh.bridge_hub, "resolve", return_value=session), patch.object(
                runtime.history.screen_observation, "delegate", control):
            assert (await harness._request("POST", path, json=base)).status_code == 422
            assert (await harness._request("POST", path, json={**base, "activation_id": "old"})).status_code == 409
            result = await harness._request("POST", path, json={**base, "window": window, "route": route})
            assert result.status_code == 200 and result.json()["companion"]["scope"] == "指定窗口"
            control.assert_awaited_once_with(episode, "start", assignment=assignment, restart=False, request_id="control-test", window=window, route=route)
            control.return_value = {"state": "running", "requested": True}
            result = await harness._request("POST", path, json={**base, "target": "desktop"})
            assert result.status_code == 200 and result.json()["companion"]["scope"] == "桌面"
            control.assert_awaited_with(episode, "start", assignment=assignment, restart=False, request_id="control-test", target="desktop")
            region = dict(x=2, y=4, width=20, height=12, reference_width=100, reference_height=100,
                          focus_color="#aabb00", color_tolerance=32)
            control.return_value["region"] = region
            result = await harness._request("POST", path, json={**base, "target": "desktop", "region": region})
            assert result.status_code == 200 and result.json()["companion"]["region"] == region
            control.assert_awaited_with(episode, "start", assignment=assignment, restart=False,
                                        request_id="control-test", target="desktop", region=region)
            result = await harness._request("POST", path, json={**base, "operation": "update", "region": region})
            assert result.status_code == 422  # 改变采集范围须重新明确选择目标。
            assert (await harness._request("POST", path, json={**base, "target": "desktop", "window": window})).status_code == 422
            control.return_value["observer"] = {"worker_id": "related"}
            result = await harness._request("POST", path, json={**base, "target": "desktop", "worker_id": "related"})
            assert result.json()["companion"]["observer"]["worker_id"] == "related"
            assert control.await_args.kwargs["worker_id"] == "related"
            control.return_value.update(capture_audio=True, transcript_through=4,
                tasks=[{"task_id": "2", "capture_images": True, "capture_audio": True, "transcript_through": 2}])
            service = runtime.history.screen_observation
            with patch.object(type(service), "audio_available", new_callable=PropertyMock) as available:
                available.return_value = False
                result = await harness._request("POST", path, json={**base, "operation": "status"})
                facts = result.json()["companion"]
                assert "capture_audio" not in facts and "transcript_through" not in facts
                assert facts["tasks"] == [{"task_id": "2", "capture_images": True}]
                available.return_value = True
                result = await harness._request("POST", path, json={**base, "operation": "status"})
                facts = result.json()["companion"]
                assert facts["capture_audio"] is True and facts["transcript_through"] == 4
                assert facts["tasks"][0]["capture_audio"] is True
    asyncio.run(run())
