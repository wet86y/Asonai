"""观察作业回执丢失与共享恢复额度。"""
import asyncio

import pytest

from tests.test_observation_delegation import GUIDE, setup


def test_observation_lookup_never_creates_new_work(tmp_path, monkeypatch):
    from voice_terminal.screen_observation.worker import ObservationControlError

    async def scenario():
        service, episode, _, _, _, calls, _ = setup(tmp_path, monkeypatch)
        try:
            params = dict(target="desktop", assignment=GUIDE, request_id="control-lookup")
            with pytest.raises(ObservationControlError) as error:
                await service.delegate(episode, "start", **params, lookup_only=True)
            assert error.value.code == "OUTCOME_UNKNOWN"
            assert not calls
            original = await service.delegate(episode, "start", **params)
            assert await service.delegate(episode, "start", **params, lookup_only=True) == original
            assert sum(op == "observation.open" for op, _ in calls) == 1
            with pytest.raises(ValueError):
                await service.delegate(episode, "start", **params, restart=True, lookup_only=True)
        finally:
            await service.close()
    asyncio.run(scenario())


@pytest.mark.parametrize("used,expected", [(True, 1), (False, 2)])
def test_observer_open_uses_one_shared_recovery(tmp_path, monkeypatch, used, expected):
    from voice_terminal.screen_observation.worker import ObservationControlError

    async def scenario():
        service, episode, _, _, _, _, _ = setup(tmp_path, monkeypatch)
        attempts = []

        async def decline(op, body):
            if op == "observation.open":
                attempts.append(body["request_id"])
                return {"result": "not_started"}
            return {"result": "accepted"}

        service.owner.shadow_session.client.call = decline
        try:
            with pytest.raises(ObservationControlError) as error:
                await service.delegate(episode, "start", target="desktop", assignment=GUIDE, recovery_used=used)
            assert error.value.code == "OBSERVER_OPEN_FAILED"
            assert len(attempts) == len(set(attempts)) == expected
            assert not service.worker.session_id and not service.status()["requested"]
        finally:
            await service.close()
    asyncio.run(scenario())
