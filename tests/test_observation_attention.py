"""关注式观察：记录点、请求图片寿命和带来源的文字历史。"""
import asyncio
from copy import deepcopy
import json
from types import SimpleNamespace

import pytest

from voice_terminal.agent.decision_envelope import SpeechDecisionEnvelopeStream, EnvelopeError
from voice_terminal.agent.decision_schema import decision_schema
from voice_terminal.screen_observation.attention import full_time, observation_frames
from voice_terminal.screen_observation.coordinator import ObservationCycle
from voice_terminal.screen_observation.service import ScreenObservationService
from voice_terminal.session.ledger import SessionLedger
from tests.test_observation_coordinator import Transport
from tests.test_observation_coordinator import material
from tests.test_observation_main_voice_requests import main_voice, provider


def images(frames):
    return [part for frame in frames if isinstance(frame['content'], list)
            for part in frame['content'] if part.get('type') == 'image']


@pytest.mark.parametrize(("mode", "detection"), [("adaptive", "element_changes"), ("scene", "scene_changes")])
def test_observation_evidence_uses_public_detection_without_modifying_original(mode, detection):
    row, _ = material(1)
    row["watch_region"] = {"name": "字幕", "algorithm": mode, "method": "start"}
    source = deepcopy(row)
    frames = observation_frames({"cycle_id": "cycle", "recalled": [row]})
    text = frames[0]["content"][0]["text"]
    evidence = json.loads(text.split("：", 1)[1])["capture_times（真实采集时间）"][0]
    assert evidence["source_region（来源区域）"] == {"name": "字幕", "detection": detection, "method": "start"}
    assert row == source


def test_old_image_without_source_geometry_does_not_claim_original_coordinates():
    row, _ = material(1)
    row["watch_region"] = dict(name="字幕", method="ink", x=0, y=5, width=60, height=10,
                               reference_width=60, reference_height=20)
    frames = observation_frames({"cycle_id": "cycle", "recalled": [row]})
    text = frames[0]["content"][0]["text"]
    assert "当时主画面" in text and "按原图重新定位" in text
    assert "source_bounds" not in text


@pytest.mark.parametrize('note', [None, '', '无相关变化', '无关注点', '暂无相关发现。', '无相关描述。'])
def test_nullable_note_does_not_create_speech_or_memory(note):
    parser = SpeechDecisionEnvelopeStream(require_controls=True)
    parser.feed(json.dumps({'speak': {'state': 'wait', 'controls': [], 'text': ''},
                            'actions': [], 'observation_note': note}, ensure_ascii=False))
    with pytest.raises(EnvelopeError):
        parser.finish()


def test_note_follows_speech_stream_without_entering_spoken_text():
    parser = SpeechDecisionEnvelopeStream(require_controls=True)
    spoken = parser.feed('{"speak":{"state":"speak","controls":[],"text":"已完成。"},"actions":[],')
    extra = parser.feed('"observation_note":"关注的构建已从运行中转为成功。"}')
    with pytest.raises(EnvelopeError):
        parser.finish()
    assert '已完成。' in spoken and not extra
    for value in [False, {}, []]:
        broken = SpeechDecisionEnvelopeStream()
        broken.feed(json.dumps({'speak': {'state': 'wait', 'text': ''}, 'actions': [], 'observation_note': value}))
        with pytest.raises(EnvelopeError):
            broken.finish()
    assert 'observation_note' not in decision_schema([])['required']


def test_reference_replacement_clear_and_note_retention_across_cycle(tmp_path):
    async def run():
        ledger, transport = SessionLedger(), Transport()
        cycle = ObservationCycle(tmp_path, transport, ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path)
        service.cycle = cycle
        ledger.screen_observation = service
        client = provider()
        runtime, _ = main_voice(client, ledger)
        try:
            await cycle.start(); await cycle.transport.push()
            if service._reference_task is not None:
                await service._reference_task
            batches = service.freeze('first', ledger.secondary_mailbox.snapshot())
            first = service.request_snapshot()
            assert [p['attachment_id'] for p in images(service.request_frames())] == ['1']
            assert not images(runtime.messages(set()))
            assert not images(ledger.model_context_messages())
            assert not any(frame.kind == 'screen_observation' for frame in ledger._shadow_frames)
            service.consume(batches)
            assert not images(runtime.messages(set()))
            def publish(key, view, text):
                from voice_terminal.screen_observation.worker import ObservationWorker
                images = view["assets"] + view["recalled"]
                return ledger.publish_diary(dict(instance="a", worker_id="agent", task_id="1",
                    revision=1, finding_id=key, text=text, ranges=ObservationWorker._ranges(images)))

            assert publish("first", first, "编译开始，关注是否出现失败。") == 1
            assert publish("first", first, "重复重试不新增文字。") == 1
            assert not any(frame.kind == "observation_finding" for frame in ledger._shadow_frames)
            assert ledger.diary_latest == 1
            service.record_point(at=full_time(1), focus='观察编译是否成功')
            transport.sequence = 2; await cycle.transport.push()
            if service._reference_task is not None:
                await service._reference_task
            batches = service.freeze('second', ledger.secondary_mailbox.snapshot())
            frozen = service.request_snapshot()
            assert [p['attachment_id'] for p in images(service.request_frames())] == ['1', '2']
            assert not images(runtime.messages(set()))
            assert not images(ledger.model_context_messages())
            service.consume(batches)
            # 只带一张既定参照，不回放所有已消费图；原冻结副本不受替换影响。
            service.record_point(at=full_time(2), focus='留意构建结果')
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('reference-only', {})
            assert [p['attachment_id'] for p in images(service.request_frames())] == ['2']
            assert not images(runtime.messages(set()))
            assert frozen['points'][0]['asset']['asset_id'] == '1'
            assert publish("second", frozen, "参照编译开始画面，当前结果已完成。") == 2
            assert ledger.diary_since(1)[0]["ranges"][0]["from"] == full_time(2)
            assert full_time(frozen["points"][0]["asset"]["from"]) == full_time(1)
            service.consume([])
            service.record_point(at='', focus='')
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('clear', {})
            assert not images(runtime.messages(set()))
            assert '编译开始' not in json.dumps(ledger.model_context_messages(), ensure_ascii=False)
            assert '编译开始' in ledger.read_diary_page('a')['items'][0]['text']
            before = deepcopy(ledger.model_context_messages())
            await service.close()
            assert ledger.diary_latest == 2 and service.request_snapshot() is None
            assert not service.request_frames()
            assert ledger.model_context_messages() == before
        finally:
            await service.close(); await client.close()
    asyncio.run(run())


def test_recall_is_one_request_only_and_later_queries_survive_consume(tmp_path):
    async def run():
        ledger, transport = SessionLedger(), Transport()
        cycle = ObservationCycle(tmp_path, transport, ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path)
        service.cycle = cycle
        try:
            await cycle.start(); await cycle.transport.push()
            if service._reference_task is not None:
                await service._reference_task
            batches = service.freeze('first', ledger.secondary_mailbox.snapshot())
            service.consume(batches)
            assets = cycle.query(at=full_time(1))['assets']
            assert not hasattr(service, 'queue_recall')
            service._subtitle_pending[assets[0]['asset_id']] = assets[0]
            service._promote_subtitles()
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('recall', {})
            assert len(images([*ledger.model_context_messages(), *service.request_frames()])) == 1
            service._subtitle_pending[assets[0]['asset_id']] = assets[0]
            service._promote_subtitles()
            service.consume([])
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('next', {})
            assert len(images([*ledger.model_context_messages(), *service.request_frames()])) == 1
            service.consume([])
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('done', {})
            assert not images([*ledger.model_context_messages(), *service.request_frames()])
            with pytest.raises(ValueError):
                service.record_point(at='1970-01-01T00:00:01', focus='时间不带时区')
        finally:
            await service.close()
    asyncio.run(run())


def test_multiple_named_points_update_remove_and_shared_image_dedup(tmp_path, monkeypatch):
    async def run():
        ledger = SessionLedger()
        cycle = ObservationCycle(tmp_path, Transport(), ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path)
        service.cycle = cycle;ledger.screen_observation = service
        try:
            await cycle.start()
            cycle.archive.add_batch([material(1), material(2), material(3)])
            service.record_point(point_key='编译', at=full_time(1), focus='是否完成')
            service.record_point(point_key='下载', at=full_time(2), focus='是否中断')
            service.record_point(point_key='错误提示', at=full_time(2), focus='异常窗口')
            if service._reference_task is not None:
                await service._reference_task
            uploads, started = [], []
            replacement = SimpleNamespace(capabilities={'images': 'files'},
                begin_observation_cycle=started.append, upload_images=uploads.append)
            with monkeypatch.context() as changing:
                changing.setattr(cycle.archive, 'lease', lambda *_: pytest.fail('切换只使用已就绪编码，不重读原图'))
                service.bind_provider(replacement)
            service.owner.llm = replacement
            assert started == ['cycle']
            assert not uploads and set(service._reference_images) == {'1', '2'}
            assert all(service._reference_images.values())
            service.freeze('many', {})
            frozen = service.request_snapshot()
            assert len(frozen['points']) == 3
            assert [p['attachment_id'] for p in images([*ledger.model_context_messages(), *service.request_frames()])] == ['1', '2']
            assert not images(ledger.model_context_messages())
            service.consume([])
            service.record_point(point_key='编译', at=full_time(3), focus='结果界面')
            assert [p['point_key'] for p in service.status()['attention_points']] == ['编译', '下载', '错误提示']
            assert frozen['points'][0]['asset']['asset_id'] == '1'
            if service._reference_task is not None:
                await service._reference_task
            assert not uploads and set(service._reference_images) == {'3', '2'}
            service.freeze('updated', {})
            assert [p['attachment_id'] for p in images([*ledger.model_context_messages(), *service.request_frames()])] == ['2', '3']
            service.consume([])
            service.record_point(operation='remove', point_key='下载', at='', focus='')
            assert len(service.status()['attention_points']) == 2
            service.record_point(operation='remove', point_key='错误提示', at='', focus='')
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('single', {})
            assert [p['attachment_id'] for p in images([*ledger.model_context_messages(), *service.request_frames()])] == ['3']
            assert service.record_point(operation='clear', point_key='', at='', focus='')['changed']
            assert not service.record_point(operation='clear', point_key='', at='', focus='')['changed']
            if service._reference_task is not None:
                await service._reference_task
            service.freeze('cleared', {})
            assert not images([*ledger.model_context_messages(), *service.request_frames()])
            assert 'attention_points' not in service.status()
        finally:
            await service.close()
    asyncio.run(run())


def test_reference_capacity_rejects_addition_without_evicting_existing_points(tmp_path, monkeypatch):
    async def run():
        ledger = SessionLedger()
        cycle = ObservationCycle(tmp_path, Transport(), ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path);service.cycle = cycle
        try:
            await cycle.start();cycle.archive.add_batch([material(1), material(2), material(3)])
            monkeypatch.setattr('voice_terminal.providers.request_limits.MAX_IMAGES', 11)
            service.record_point(point_key='A', at=full_time(1), focus='关注A')
            service.record_point(point_key='B', at=full_time(2), focus='关注B')
            with pytest.raises(ValueError, match='容量'):
                service.record_point(point_key='C', at=full_time(3), focus='关注C')
            assert [p['point_key'] for p in service.status()['attention_points']] == ['A', 'B']
            service.record_point(operation='remove', point_key='A', at='', focus='')
            service.record_point(point_key='C', at=full_time(3), focus='关注C')
            assert [p['point_key'] for p in service.status()['attention_points']] == ['B', 'C']
        finally:
            await service.close()
    asyncio.run(run())


def test_frozen_points_survive_changes_and_images_dedup_across_groups(tmp_path):
    async def run():
        ledger, transport = SessionLedger(), Transport()
        cycle = ObservationCycle(tmp_path, transport, ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path); service.cycle = cycle; ledger.screen_observation = service
        try:
            await cycle.start(); await cycle.transport.push()
            service.consume(service.freeze('first', ledger.secondary_mailbox.snapshot()))
            await cycle.transport.push(2)
            service.record_point(point_key='编译', at=full_time(1), focus='何时完成')
            service.record_point(point_key='异常', at=full_time(1), focus='是否报错')
            service._subtitle_pending['2'] = cycle.query(at=full_time(2))['assets'][0]
            service._promote_subtitles()
            await service._reference_task
            transport.sequence=2; await cycle.transport.push()
            batches=service.freeze('second', ledger.secondary_mailbox.snapshot())
            frozen=service.request_snapshot()
            service.record_point(point_key='编译', at=full_time(2), focus='结果核对')
            service.record_point(point_key='下载', at=full_time(2), focus='是否完成')
            assert [p['point_key'] for p in frozen['points']] == ['编译','异常']
            assert all(p['asset']['asset_id']=='1' for p in frozen['points'])
            assert [p['attachment_id'] for p in images([*ledger.model_context_messages(), *service.request_frames()])] == ['1','2']
            text=''.join(frame['content'][0]['text'] for frame in [*ledger.model_context_messages(), *service.request_frames()] if isinstance(frame['content'], list))
            assert text.count('"image_index（图片序号）": 2') == 2
            service.consume(batches)
            await service._reference_task
            service.freeze('third',{})
            assert [p['attachment_id'] for p in images([*ledger.model_context_messages(), *service.request_frames()])] == ['1','2']
            assert len(service.request_snapshot()['points']) == 3
        finally:
            await service.close()
    asyncio.run(run())


def test_exact_material_note_dedup_keeps_corrections_and_late_transcripts():
    ledger = SessionLedger()
    row = {'asset_id': 'one', 'device_id': 'test', 'capture_cycle_id': 'segment', 'from': 1, 'to': 2}
    def write(identity, text):
        return ledger.publish_diary(dict(instance="a", worker_id="agent", task_id="1",
            revision=1, finding_id=identity, text=text, ranges=[row]))
    assert write("r1", "状态改变") == write("r1", "状态改变") == 1
    assert write("r3", "更正：这是活动页") == 2
    row = {**row, "audio_transcripts": [{"sequence": 1, "text": "新的字幕"}]}
    assert write("r4", "状态改变") == 3
    assert ledger.diary_latest == 3 and ledger.diary_since(2)[0]["ranges"] == [row]


def test_baseline_ready_without_transcription_and_reference_only_does_not_record(tmp_path):
    async def run():
        ledger = SessionLedger()
        cycle = ObservationCycle(tmp_path, Transport(), ledger.secondary_mailbox, device_id='local', cycle_id='cycle')
        service = ScreenObservationService(SimpleNamespace(history=ledger), tmp_path)
        service.cycle = cycle; ledger.screen_observation = service; service._archive = cycle.archive; cycle.on_ready = service._capture_ready
        try:
            await cycle.start(); await cycle.transport.push()
            assert service._baseline['asset']['asset_id'] == '1'
            await service._reference_task
            service.consume(service.freeze('first', ledger.secondary_mailbox.snapshot()))
            service.freeze('no-new-material', {})
            view = service.request_snapshot()
            assert images([*ledger.model_context_messages(), *service.request_frames()])
            assert not view['assets'] and ledger.diary_latest == 0
            service.consume([])
            await service._retain_capture()
            await service._reference_task
            service.freeze('stopped', {})
            assert not images([*ledger.model_context_messages(), *service.request_frames()])
            assert service.query_observation(at=full_time(1))['assets'][0]['asset_id'] == '1'
        finally:
            await service.close()
    asyncio.run(run())


def test_late_transcript_frozen_from_ready_resupply_not_mutable_cycle_cache(tmp_path):
    async def run():
        ledger=SessionLedger()
        cycle=ObservationCycle(tmp_path,Transport(),ledger.secondary_mailbox,device_id='test',cycle_id='cycle')
        service=ScreenObservationService(SimpleNamespace(history=ledger, asr=SimpleNamespace(offline_ready=True), config=SimpleNamespace(
            audio_enhancements=SimpleNamespace(dual_pass=True))),tmp_path)
        service.cycle=cycle;service._archive=cycle.archive;ledger.screen_observation=service
        cycle.on_ready=service._capture_ready
        try:
            await cycle.start();await cycle.transport.push();await service._reference_task
            service.consume(service.freeze('first',ledger.secondary_mailbox.snapshot()))
            line={'cycle_id':'cycle','sequence':1,'from':1,'to':1.5,'text':'尚未提交预约'}
            cycle.archive.add_transcript(line)
            cycle.archive.add_transcript({**line,'capture_cycle_id':'other-target','text':'另一个目标的台词'})
            service._transcript_ready(line)
            if service._closing:await asyncio.gather(*service._closing)
            if service._reference_task:await service._reference_task
            # 后台其他版本仍可能留下旧缓存；已就绪的补交必须保持自己的内容。
            cycle._subtitles['1']={'audio_transcripts':[],'audio_status':{'state':'pending'}}
            service.freeze('late',{})
            frozen=service.request_snapshot()
            assert [line['text'] for line in frozen['recalled'][0]['audio_transcripts']]==['尚未提交预约']
            assert frozen['points'][0]['asset']['audio_transcripts'][0]['text']=='尚未提交预约'
            assert frozen['recalled'][0]['delivery_source']=='转写补交'
            assert '尚未提交预约' in json.dumps(service.request_frames(),ensure_ascii=False)
        finally:await service.close()
    asyncio.run(run())
