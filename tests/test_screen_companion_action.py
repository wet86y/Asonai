"""主语音陪伴动作：真实动作目录与派发，权限和周期由服务端执行。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from voice_terminal.agent.episode import AgentEpisodeRuntime
from voice_terminal.agent.decision_envelope import Action, ActionContractError, DecisionEnvelope, SpeechDecision
from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
from voice_terminal.session.runtime import ConversationRuntime
from voice_terminal.session.ledger import SessionLedger


def test_main_voice_cannot_control_root_delegated_capture_even_with_an_old_decision():
    async def run():
        service = SimpleNamespace(enabled=True, has_materials=True, control=AsyncMock())
        registry = VoiceShadowRegistry(available=True, supports_images=True)
        ledger = SessionLedger()
        ledger.screen_observation = service
        runtime = AgentEpisodeRuntime(None, registry, SimpleNamespace(status='IDLE'), AsyncMock(),
                                      conversation=ConversationRuntime(), ledger=ledger)
        runtime.episode_id = 'episode'
        names = {row['name'] for row in registry.action_definitions()}
        assert 'screen_companion' not in names
        assert names == {'request_shadow', 'continue_listening', 'read_material', 'resolve_requests', 'display', 'capture_screen'}
        assert registry.service_status('screen_companion') == 'DISABLED'
        for operation in ('start', 'stop', 'status'):
            stale = DecisionEnvelope(SpeechDecision('wait'), (Action('screen_companion', {'operation': operation}),))
            with pytest.raises(ActionContractError):
                await runtime._dispatch_actions_v06(('episode', operation), 'turn', stale)
        service.control.assert_not_awaited()
    asyncio.run(run())


def test_retired_actions_cannot_run_even_from_stale_catalog():
    async def run():
        service = SimpleNamespace(enabled=True, has_materials=True, cycle=SimpleNamespace(closed=False),
            record_point=Mock(return_value={'changed':True,'cycle_id':'internal-cycle','attention_points':[
                {'point_key':'构建','focus':'留意构建结果','at':'2026-11-23T09:00:00+08:00',
                 'reference':{'asset_id':'internal-image','sha256':'internal-digest','bytes':135341}}]}))
        service.active_cycle = lambda: service.cycle
        registry = VoiceShadowRegistry(available=False, supports_images=True)
        ledger = SessionLedger();ledger.screen_observation = service
        runtime = AgentEpisodeRuntime(None, registry, SimpleNamespace(status='IDLE'), AsyncMock(),
            conversation=ConversationRuntime(), ledger=ledger)
        runtime.episode_id = 'episode';runtime._wake = Mock()
        arguments = {'operation': 'set', 'point_key': '构建', 'at': '2026-11-23T09:00:00+08:00', 'focus': '留意构建结果'}
        action = Action('record_observation_point', arguments)
        decision = DecisionEnvelope(SpeechDecision('wait'), (action,))
        assert registry.service_status(action.name) == 'DISABLED'
        assert action.name not in {item["name"] for item in registry.action_definitions()}
        for name in ('record_observation_point', 'recall_observation'):
            runtime._frozen_action_definitions = (dict(name=name, parameters={}),)
            for _ in range(2):
                with pytest.raises(ActionContractError):
                    await runtime._dispatch_actions_v06(('episode','retired'), 'turn',
                        DecisionEnvelope(SpeechDecision('wait'), (Action(name, arguments),)))
        service.record_point.assert_not_called()
        runtime._wake.assert_not_called()
        assert not ledger.entries and not ledger._shadow_frames
    asyncio.run(run())
