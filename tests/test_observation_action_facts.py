"""独立观察动作和正式提交的事实归属及双目标通知。"""
import asyncio

from tests.test_observation_delegation import GUIDE, Transport, image, setup
from tests.test_root_scheduler import mailbox, settled


def test_root_notification_survives_newer_preview_and_independent_diary_ack(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, _, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running", finding="返回桌面")
        box, wakes = mailbox()
        service.owner.root_mailbox = box
        ledger = box.ledger = episode.ledger
        ledger.on_shadow_frame = box.observe
        box.session.latest_context = lambda since: {"frames": [
            {"revision": f.revision, "kind": f.kind, "content": f.content}
            for f in ledger.shadow_context_update(since, epoch=box.epoch).frames]}
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker = service.worker
            await image(service.cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            request = worker.frozen[0]
            for action_id in ("first", "same-finding"):
                await worker.act(request, action_id, "wake_root", {"content": "安装失败，请核查"})
            await settled(box)
            gate.set()
            await worker.task
            batch = box.step_exchange(box.session, 1, "root")
            assert len(wakes) == 1
            assert [row["text"] for row in batch["diary_preview"]] == ["返回桌面"]
            notices = [frame["content"] for frame in batch["frames"] if frame["kind"] == "observation_notice"]
            assert [row["text"] for row in notices] == ["安装失败，请核查"]
            assert notices[0]["instance"] == worker.task_instance_id
            assert not any(frame["kind"].startswith("observation_receipt") for frame in batch["frames"])
            assert box.step_exchange(box.session, 1, "root", diary_through=batch["diary_through"]) == {}
            retry = box.step_exchange(box.session, 1, "root")
            assert "diary" not in retry and retry["frames"] == batch["frames"]
            assert box.step_exchange(box.session, 1, "root", written=[f["revision"] for f in retry["frames"]]) == {}
            assert not box.step_exchange(box.session, 1, "root")["frames"]
        finally:
            await service.close()
            await box.close()

    asyncio.run(run())


def test_same_finding_has_one_fact_two_destinations_and_complete_diary(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(finding="窗口已经变绿", status="running", interval_ticks=1)
        original = service.owner.shadow_session.client.call
        updates = []

        async def invoke(op, body):
            if op == "observation.update":
                updates.append(body["request_id"])
            result = await original(op, body)
            if op == "observation.step":
                result["consumed_updates"] = {service.task_id: updates[:1]}
            return result

        service.owner.shadow_session.client.call = invoke
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker, cycle, ledger = service.worker, service.cycle, episode.ledger
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            request_id = worker.frozen[0]
            root_action = (request_id, "root1", "wake_root", {"content": "窗口已经变绿"})
            voice_action = (request_id, "voice1", "wake_voice", {"content": "窗口已经变绿"})
            root_receipt = await worker.act(*root_action)
            assert root_receipt == await worker.act(*root_action)
            await image(cycle, 2)
            worker.major()
            await worker.wakeup.sender
            assert len(updates) == 1
            voice_receipt = await worker.act(*voice_action, transmitted_updates=updates)
            assert voice_receipt == await worker.act(*voice_action, transmitted_updates=updates)
            assert root_receipt["finding_id"] == voice_receipt["finding_id"]
            assert root_receipt["state"] == "queued" and voice_receipt["state"] == "requested"
            episode._wake.assert_called_once()
            service.owner.root_mailbox.trigger.assert_called_once()
            assert worker.application_receipt is None and not worker.task.done()
            # 独立通知先到，正式批次尚未提交，日记正文已能按两种方式领取。
            assert ledger.observation_diary()["total"] == 0
            assert ledger.diary_since(0)[0]["text"] == "窗口已经变绿"
            assert ledger.read_diary_page(worker.task_instance_id)["items"][0]["finding_id"] == root_receipt["finding_id"]
            assert cycle.consumed_through == 0
            gate.set()
            await worker.task
            assert cycle.consumed_through == 2
            episode._wake.assert_called_once()
            service.owner.root_mailbox.trigger.assert_called_once()
            findings = [row.content for row in ledger._diary_events if row.kind == "observation_finding"]
            assert len(findings) == 1 and findings[0]["ranges"][0]["asset_id"] == "1"
            assert len(ledger.secondary_mailbox.snapshot()) == 1
            diary = ledger.observation_diary()["items"][0]
            assert diary["finding_id"] == root_receipt["finding_id"]
            assert [row["asset_id"] for row in diary["finding"]["ranges"]] == ["1", "2"]
            assert diary["receipt"]["request_id"] == request_id
            assert diary["receipt"]["finding_publication"] == "duplicate"
            assert diary["receipt"]["root_wake"] == "queued"
            assert diary["receipt"]["voice_wake"] == "requested"
            assert {row["action_id"] for row in diary["action_receipts"]} == {"root1", "voice1"}
            assert all(row["finding_id"] == diary["finding_id"] for row in diary["action_receipts"])
            action_ranges = {row["action_id"]: [span["asset_id"] for span in row["ranges"]]
                             for row in diary["action_receipts"]}
            assert action_ranges == {"root1": ["1"], "voice1": ["1", "2"]}
        finally:
            await service.close()

    asyncio.run(run())


def test_late_display_action_updates_follow_only_acknowledged_observation_steps(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running", interval_ticks=1)
        callbacks = []
        display = service.owner.floating_display

        async def submit(*args, on_receipt, **kwargs):
            callbacks.append(on_receipt)
            on_receipt({"status": "deferred", "delivery": 1, "reason": "临时展示优先"})
            return 1

        display.submit.side_effect = submit
        original = service.owner.shadow_session.client.call
        attempts = 0

        async def invoke(op, body):
            nonlocal attempts
            if op == "observation.step":
                attempts += 1
            result = await original(op, body)
            if op == "observation.step" and attempts == 2:
                return {"result": "not_started", "code": "OBSERVATION_MODEL_UNAVAILABLE"}
            if op == "observation.step" and attempts == 3:
                error = RuntimeError("原请求回执暂时不可用")
                error.transport = True
                raise error
            if op == "observation.step" and attempts == 4:
                return {"result": "duplicate", "original": result}
            return result

        service.owner.shadow_session.client.call = invoke

        def steps():
            return [body for op, body in calls if op == "observation.step"]

        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker, cycle = service.worker, service.cycle
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            request_id = worker.frozen[0]
            action = (request_id, "show1", "show_floating_display", {"content": "安装中", "duration_seconds": 12})
            original_receipt = await worker.act(*action)
            assert original_receipt["state"] == "deferred"
            assert not worker.action_updates
            assert "action_updates" not in steps()[0]
            gate.set()
            await worker.task
            callbacks[0]({"status": "visible", "delivery": 1})
            callbacks[0]({"status": "visible", "delivery": 1})
            assert len(steps()) == 1 and worker.task.done()
            episode._wake.assert_not_called()
            service.owner.root_mailbox.trigger.assert_not_called()
            assert len(worker.action_updates) == 1

            await image(cycle, 2)
            worker.major()
            await worker.task
            delivered = steps()[1]["action_updates"]
            assert delivered == [{"action_id": "show1", "action": "show_floating_display",
                "state": "visible", "receipt_id": request_id + ":action:show1:receipt:2",
                "parent_request_id": request_id, "delivery": 1}]
            assert worker.application_receipt["request_id"] != delivered[0]["parent_request_id"]
            assert list(worker.action_updates.values()) == delivered
            service.owner.root_mailbox.trigger.assert_called_once()

            # 未开始的模型请求不结算，普通重试期间到账的结果留到后面一轮。
            worker.model_changed()
            gate.clear()
            started.clear()
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            assert steps()[2]["action_updates"] == delivered
            callbacks[0]({"status": "expired", "delivery": 1, "reason": "展示已到结束时间"})
            gate.set()
            await worker.task
            assert steps()[3] == steps()[2]
            assert len(worker.action_updates) == 1
            await image(cycle, 3)
            worker.major()
            await worker.task
            expired = steps()[4]["action_updates"]
            assert len(expired) == 1
            assert expired[0]["state"] == "expired" and expired[0]["reason"] == "展示已到结束时间"
            assert not worker.action_updates

            await image(cycle, 4)
            worker.major()
            await worker.task
            assert "action_updates" not in steps()[5]
            assert display.submit.await_count == 1
            episode._wake.assert_not_called()
            service.owner.root_mailbox.trigger.assert_called_once()
        finally:
            await service.close()

    asyncio.run(run())


def test_late_display_action_updates_do_not_cross_assignment_revision(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        decision.clear()
        decision.update(status="running", interval_ticks=1)
        display = service.owner.floating_display
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        try:
            await service.task
            worker, cycle = service.worker, service.cycle
            await image(cycle, 1)
            worker.major()
            await asyncio.wait_for(started.wait(), 1)
            action = (worker.frozen[0], "show1", "show_floating_display",
                      {"content": "安装中", "duration_seconds": 12})
            result = await worker.act(*action)
            assert result["state"] == "pending"
            callback = display.submit.await_args.kwargs["on_receipt"]
            gate.set()
            await worker.task
            callback({"status": "visible", "delivery": 1})
            assert len(worker.action_updates) == 1
            await service.delegate(episode, "start", target="desktop", assignment={**GUIDE, "focus": "下一目标"})
            assert not worker.action_updates
            callback({"status": "expired", "delivery": 1})
            assert not worker.action_updates
            await image(cycle, 2)
            worker.major()
            await worker.task
            assert "action_updates" not in [body for op, body in calls if op == "observation.step"][-1]
        finally:
            await service.close()

    asyncio.run(run())


def test_late_display_update_belongs_only_to_its_shared_observation_task(tmp_path, monkeypatch):
    async def run():
        service, episode, _, gate, started, calls, decision = setup(tmp_path, monkeypatch)
        monkeypatch.setattr("voice_terminal.screen_observation.service.NativeObservationTransport",
                            lambda *args, **kwargs: Transport())
        slots = [service.task_service(str(i), create=True) for i in range(1, 3)]
        decision.clear()
        decision.update({slot.task_id: {"status": "running", "interval_ticks": 1}
                         for slot in slots})
        try:
            await asyncio.gather(*(slot.delegate(episode, "start", target="desktop", assignment=GUIDE)
                                   for slot in slots))
            await asyncio.gather(*(slot.task for slot in slots))
            await asyncio.gather(*(image(slot.cycle, 1) for slot in slots))
            for slot in slots:
                slot.worker.major()
            await asyncio.wait_for(started.wait(), 1)
            worker = slots[0].worker
            request_id = worker.frozen[0]
            await worker.act(request_id, "show1", "show_floating_display",
                             {"content": "安装中", "duration_seconds": 12})
            callback = service.owner.floating_display.submit.await_args.kwargs["on_receipt"]
            gate.set()
            await asyncio.gather(*(slot.worker.task for slot in slots))
            callback({"status": "visible", "delivery": 1})
            await asyncio.gather(*(image(slot.cycle, 2) for slot in slots))
            for slot in slots:
                slot.worker.major()
            await asyncio.gather(*(slot.worker.task for slot in slots))
            steps = [body for op, body in calls if op == "observation.step"]
            assert len(steps) == 2 and "action_updates" not in steps[1]
            rows = steps[1]["tasks"]
            assert rows["1"]["action_updates"][0]["parent_request_id"] == request_id
            assert "action_updates" not in rows["2"]
            assert not worker.action_updates
        finally:
            gate.set()
            await service.close()

    asyncio.run(run())
