"""合成设备与真实根询问对象，校验鼠标意图的执行归属。"""
from types import SimpleNamespace

import pytest

from voice_terminal.session.pointer_intents import PointerIntents, pointer_steps


def action(method, **params):
    return {"method": method, "params": {"windowId": "1", **params}}


@pytest.mark.parametrize("method", ["mouseMove", "click", "drag", "toggleMouse", "scroll"])
def test_pointer_classification(method):
    operation = action(method, useSystemInput=True)
    assert list(pointer_steps(operation)) == [operation]
    operation["params"]["useSystemInput"] = False
    assert bool(list(pointer_steps(operation))) == (method == "scroll")
    for key in ("pressKey", "sendKeyEvent", "typeText", "activate", "releaseProgramInputs"):
        assert not list(pointer_steps(action(key, useSystemInput=True)))
    assert not list(pointer_steps(action("toggleMouse", direction="up", useSystemInput=True)))


def test_pointer_scope_and_one_gesture():
    intents = PointerIntents()
    target = SimpleNamespace(device_id="client", connection_generation=3, executor_generation=4, name="设备甲")
    registry = SimpleNamespace(active=SimpleNamespace(device_id="client", interaction_generation=1), interaction=None)
    session = SimpleNamespace(execution_id="root")
    proposals = SimpleNamespace(rows={}, _bound=lambda row: True, _view=lambda row: row)
    def create(payload, seq):
        assert "真实鼠标" in payload["question"]
        proposals.rows["proposal"] = {"reply": None}
        return {"result": "accepted", "proposal_id": "proposal"}
    proposals.create = create
    gesture = {"method":"batch","owner":"one","params":{"steps":[
        action("toggleMouse", direction="down", useSystemInput=True),
        action("mouseMove", x=50, y=10, useSystemInput=True),
        action("toggleMouse", direction="up", useSystemInput=True)]}}
    def check(operation=gesture):
        return intents.check(registry,target,session.execution_id,operation,proposals)
    assert check() is None
    registry.interaction = SimpleNamespace(device_id="other")
    assert check() is None
    registry.interaction = target
    assert "未派发" in check()
    key, = intents.scopes
    def bind():
        return intents.bind(key,session,registry,proposals,{"question":"拖动滑块？"},1)["result"]
    assert bind() == "accepted"
    assert bind() == "duplicate"
    assert "待答" in check()
    proposals.rows["proposal"]["reply"] = "同意"
    assert "未派发" in check(action("drag", useSystemInput=True))
    assert check() is None
    assert "未派发" in check()
    key = list(intents.scopes)[-1]
    assert bind() == "accepted"
    proposals.rows["proposal"]["reply"] = "拒绝"
    assert "未同意" in check()
    assert check()
    key = list(intents.scopes)[-1]
    assert bind() == "accepted"
    proposals.rows["proposal"]["reply"] = "同意"
    registry.active.interaction_generation += 1
    assert bind() == "stale"
    assert check()


@pytest.mark.parametrize("ending", ["complete", "failure", "early_release", "cancel", "reconnect"])
def test_authorized_ordered_gesture_across_requests(ending):
    intents = PointerIntents()
    target = SimpleNamespace(device_id="client", connection_generation=3, executor_generation=4, name="设备甲")
    registry = SimpleNamespace(active=SimpleNamespace(device_id="client", interaction_generation=1), interaction=target)
    proposals = SimpleNamespace(rows={}, _bound=lambda row: True, _view=lambda row: row)
    session = SimpleNamespace(execution_id="root")
    shared = dict(appHandle="a",useSystemInput=True)
    steps = [action("toggleMouse",direction="down",mouseButton="left",**shared),
             action("mouseMove",x=2,y=3,**shared),action("mouseMove",x=5,y=6,**shared),
             action("toggleMouse",direction="up",mouseButton="left",**shared)]
    program = dict(owner="program",generation="first")
    batch = dict(program, method="batch",params={"steps":steps,"feedback":False})
    def check(op,key=None,request="first"):
        return intents.check(registry,target,"root",{**program,**op},proposals,request,key)
    assert check(batch)
    key, = intents.gestures
    assert check(steps[0],key)
    proposals.create = lambda payload, seq: {"result":"accepted","proposal_id":"p"}
    intents.bind(key,session,registry,proposals,{"question":"拖动滑块？"},1)
    proposals.rows["p"] = {"reply":"同意"}
    assert check(steps[1],key)
    assert check(steps[0],key) is None
    assert check(steps[0],key,"dup") and check(batch)
    assert check(steps[1],key,"concurrent")
    intents.settle("first",ending!="failure")
    if ending=="early_release":
        intents.finish("program",held_only=True)
    if ending=="cancel":
        intents.finish("program")
    if ending=="reconnect":
        target.connection_generation+=1
    if ending!="complete":
        assert check(steps[1],key,"second")
        return
    assert check(action("mouseMove",x=12,y=3,**shared),key)
    assert check(dict(steps[1],owner="different"),key)
    assert check(steps[1],key,"second") is None
    intents.settle("second",True)
    assert check(steps[2],key,"third") is None
    intents.settle("third",True)
    assert check(steps[2],key,"repeat")
    assert not list(pointer_steps(steps[-1]))
    assert not intents.gestures
