"""统一整块复用：后台准备、稳定表示、精确类型及本次原件边界。"""
from concurrent.futures import Future
from copy import deepcopy
from pathlib import Path
import json
import threading

from voice_terminal.context_reuse import ContextReuse, _prepare
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.contracts import ToolExchange


def ready(engine, identity, value, **kwargs):
    material = engine.prepare_block(identity, value, f'记录{identity}', **kwargs)
    if material.future:
        material.future.result(timeout=5)
    return material


def test_common_contract_exact_values_and_bounded_guidance():
    contract = json.loads((Path(__file__).parents[1] / 'modules/context-reuse/contract.json').read_text(encoding='utf-8'))
    for case in contract['cases']:
        left = _prepare(case['left'], '原件', 'external')[0][0]
        right = _prepare(case['right'], '副本', 'external')[0][0]
        assert (left.key == right.key) is case['equal']
        assert left.notice == contract['notice'].format(locator=left.locator)


def test_exact_body_keeps_current_metadata_and_raw_facts():
    engine = ContextReuse()
    first = ready(engine, '1', {'body': '独立正文' * 500, 'revision': 1, 'at': 100})
    second = ready(engine, '2', {'body': '独立正文' * 500, 'revision': 2, 'at': 200})
    before = deepcopy(second.value)
    result = engine.freeze_request([first, second])
    assert result[0] is first.value
    assert '记录1' in result[1]['body'] and '内容复用' in result[1]['body']
    assert result[1]['revision'] == 2 and result[1]['at'] == 200
    assert second.value == before
    assert engine.freeze_request([second])[0] == result[1]


def test_type_whitespace_scope_force_and_changes_are_not_collapsed():
    engine = ContextReuse()
    value = ['原始值' * 300]
    materials = [ready(engine, '1', {'body': value}),
                 ready(engine, '2', {'body': json.dumps(value, ensure_ascii=False, separators=(',', ':'))}),
                 ready(engine, '3', {'body': value}, scope='other'),
                 ready(engine, '4', {'body': value}, force=True),
                 ready(engine, '5', {'body': value + ['变化']})]
    assert engine.freeze_request(materials) == [material.value for material in materials]


def test_pending_preparation_never_waits_or_rewrites_a_full_position():
    pending = []
    def submit(fn, *args):
        future = Future(); pending.append((future, fn, args)); return future
    engine = ContextReuse(submit=submit)
    first = engine.prepare_block('1', {'body': '相同资料' * 500}, '记录1')
    second = engine.prepare_block('2', {'body': '相同资料' * 500}, '记录2')
    assert engine.freeze_request([first, second]) == [first.value, second.value]
    for future, fn, args in pending:
        future.set_result(fn(*args))
    assert engine.freeze_request([first, second]) == [first.value, second.value]
    third = engine.prepare_block('3', {'body': '相同资料' * 500}, '记录3')
    future, fn, args = pending[-1]; future.set_result(fn(*args))
    assert '记录1' in engine.freeze_request([third])[0]['body']


def test_preparation_runs_outside_the_dispatch_thread(monkeypatch):
    from voice_terminal import context_reuse
    observed = []
    original = context_reuse._prepare
    def prepare(*args):
        observed.append(threading.get_ident()); return original(*args)
    monkeypatch.setattr(context_reuse, '_prepare', prepare)
    engine = ContextReuse()
    ready(engine, '1', {'body': '线程资料' * 500})
    assert observed and observed[0] != threading.get_ident()


def test_removed_anchor_only_affects_new_choices_and_new_generation():
    engine = ContextReuse()
    first, second = [ready(engine, str(i), {'body': '完整原件' * 500}) for i in (1, 2)]
    result = engine.freeze_request([first, second])
    engine.release(['1'])
    assert engine.freeze_request([second])[0] == result[1], '已冻结的历史提示保持原样'
    third = ready(engine, '3', {'body': '完整原件' * 500})
    assert engine.freeze_request([third])[0] is third.value
    engine.publish_delta(generation='new')
    assert engine.freeze_request([second])[0] is second.value


def test_incremental_checks_do_not_revisit_old_bodies():
    engine = ContextReuse()
    for index in range(100):
        material = ready(engine, str(index), {'body': ('原件' + str(index)) * 200})
        engine.freeze_request([material])
    before = dict(engine.stats)
    extra = ready(engine, 'new', {'body': '原件0' * 200})
    engine.freeze_request([extra])
    assert engine.stats['checked_blocks'] - before['checked_blocks'] == 1


def test_tool_projection_persists_without_changing_originals(tmp_path):
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    args = {'source': 'research_card', 'id': 'fixture', 'offset': 0, 'limit': 2000}
    try:
        for index in (1, 2):
            value = {'body': '完整资料正文' * 500, 'revision': index}
            prepared = ledger.prepare_tool_material('read_research_card', args, value)
            prepared.future.result(timeout=5)
            ledger.commit_tool(ToolExchange('read_research_card', args, value, f'2026-12-09T10:00:0{index}+08:00', 'fixture'))
        expected = ledger.model_context_messages()
        assert '内容复用' in expected[1]['content']
        assert '记录1' in expected[1]['content']
        assert ledger.entries[1].content['result']['body'] == '完整资料正文' * 500
        assert ledger.journal.flush()
        restored = SessionLedger()
        restored.attach_storage(tmp_path, resume=True)
        try:
            assert restored.model_context_messages() == expected
        finally:
            restored.close_storage()
    finally:
        ledger.close_storage()


def test_compaction_keeps_raw_text_and_reloads_selected_reference():
    from voice_terminal.session.context_generation import ContextGeneration, HistoryItem
    manager = ContextGeneration()
    manager.append(HistoryItem(1, 'system', '完整原件'))
    manager.append(HistoryItem(2, 'system', '第二份完整原件', request_projection={'epoch': 1, 'anchors': [1], 'text': '旧引用'}))
    assert manager.project()[1]['content'].endswith('旧引用')
    source = manager.freeze(1)
    assert source.items[0].text == '完整原件'
    assert manager.publish(source, {'interaction_summary': '摘要', 'observation_summary': ''})
    assert manager.project()[-1]['content'].endswith('第二份完整原件')


def test_cross_field_reference_names_the_original_field():
    engine = ContextReuse()
    first = ready(engine, '1', {'body': '相同完整资料' * 500})
    second = ready(engine, '2', {'text': '相同完整资料' * 500})
    result = engine.freeze_request([first, second])[1]
    assert '记录1中的body（正文）字段' in result['text']


def test_cold_restore_first_new_duplicate_uses_selected_original(tmp_path):
    args = {'source': 'research_card', 'id': 'fixture', 'offset': 0, 'limit': 2000}
    ledger = SessionLedger()
    ledger.attach_storage(tmp_path, resume=True)
    value = {'body': '恢复后的完整原件' * 500, 'revision': 1}
    prepared = ledger.prepare_tool_material('read_research_card', args, value)
    prepared.future.result(timeout=5)
    ledger.commit_tool(ToolExchange('read_research_card', args, value, '2026-12-09T10:00:01+08:00', 'fixture'))
    original = ledger.model_context_messages()
    assert ledger.journal.flush()
    ledger.close_storage()
    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        assert restored.model_context_messages() == original
        import asyncio
        asyncio.run(restored.prepare_model_context())
        if restored._reuse_seed_future is not None:
            restored._reuse_seed_future.result(timeout=5)  # 仅测试等待旁路就绪；生产装配不等待。
        value = {'body': '恢复后的完整原件' * 500, 'revision': 2}
        prepared = restored.prepare_tool_material('read_research_card', args, value)
        prepared.future.result(timeout=5)
        restored.commit_tool(ToolExchange('read_research_card', args, value, '2026-12-09T10:00:02+08:00', 'fixture'))
        current = restored.model_context_messages()
        assert current[:len(original)] == original
        assert '内容复用' in current[-1]['content'] and '记录1' in current[-1]['content']
        assert restored.entries[-1].content['result']['body'] == value['body']
    finally:
        restored.close_storage()


def test_image_identity_keeps_capture_scope_and_latest_facts():
    from voice_terminal.session.ledger import SessionLedgerEntry
    ledger = SessionLedger()
    def append(sequence, scope, digest='a' * 64):
        entry = SessionLedgerEntry('observation', {'parts': [
            {'type': 'text', 'text': f'采集时间{sequence}，本次窗口条件'},
            {'type': 'image', 'attachment_id': str(sequence), 'sha256': digest, 'mime_type': 'image/png',
             'width': 100, 'height': 80, 'bytes': 1000, 'role': 'window'}]}, {'reuse_image_scope': scope})
        ledger._append_entry(entry)
        return entry
    first = append(1, '窗口100/选区1')
    second = append(2, '窗口100/选区1')
    assert not first.metadata.get('request_projection')
    assert '记录1' in second.metadata['request_projection']['images']['1']
    assert second.content['parts'][0]['text'].startswith('采集时间2')
    assert not append(3, '窗口200/选区1').metadata.get('request_projection')
    assert not append(4, '窗口100/选区2').metadata.get('request_projection')
    assert not append(5, '窗口100/选区1', 'b' * 64).metadata.get('request_projection')


def test_hidden_attention_point_cannot_suppress_recall_without_visible_original():
    from voice_terminal.screen_observation.attention import observation_frames
    asset = {'asset_id': 'same-id', 'from': 1, 'to': 2, 'bytes': 1000, 'width': 10, 'height': 10,
             'data': 'synthetic', 'sha256': 'a' * 64, 'device_id': 'device', 'capture_cycle_id': 'segment',
             'frames': [{'captured_at': 1, 'sequence': 1}]}
    view = {'cycle_id': 'cycle', 'points': [{'point_key': 'point', 'asset': asset}], 'recalled': [asset]}
    frames = observation_frames(view, include_history=False)
    assert sum(part.get('type') == 'image' for frame in frames for part in frame['content']) == 1
    retained = observation_frames({'cycle_id': 'cycle', 'points': view['points']})
    frames = observation_frames(view, include_history=False, visible_history=retained)
    assert not any(part.get('type') == 'image' for frame in frames for part in frame['content'])


def test_digest_collision_still_requires_exact_equality(monkeypatch):
    from voice_terminal import context_reuse
    class Digest:
        def hexdigest(self): return 'synthetic-collision'
    monkeypatch.setattr(context_reuse.hashlib, 'sha256', lambda _data: Digest())
    left = _prepare('碰撞测试甲', '1', 'collision')[0][0]
    right = _prepare('碰撞测试乙', '2', 'collision')[0][0]
    same = _prepare('碰撞测试甲', '3', 'collision')[0][0]
    assert left.key != right.key and left.key == same.key


def test_restore_index_over_queue_capacity_is_prepared_outside_assembly(monkeypatch):
    from voice_terminal import context_reuse
    from voice_terminal.session.ledger import SessionLedgerEntry
    pending = Future()
    monkeypatch.setattr(context_reuse, 'submit_existing', lambda *_args: pending)
    ledger = SessionLedger()
    for sequence in range(1, 81):
        ledger._remember_reuse_entry(sequence, SessionLedgerEntry('tool', {'tool': 'read', 'arguments': {},
            'result': {'body': f'资料{sequence}' * 500}}))
    ledger._reuse_boundary()
    assert not pending.done() and ledger.context_reuse.base is None
    # 测试显式执行旁路；生产请求只会读取已完成结果，不运行这个循环。
    pending.set_result(ledger._build_reuse_seed(ledger._reuse_seed_source, 1, 0))
    ledger._reuse_boundary()
    assert len(ledger.context_reuse.base.active) == 80
    assert len(ledger.context_reuse.base.anchors) == 80


def test_uncommitted_producer_pages_are_not_held_by_the_ledger():
    ledger = SessionLedger()
    materials = [ledger.prepare_tool_material('read_research_card', {'source': 'device', 'id': 'fixture'},
        {'body': str(index) * 1000}, detached=True) for index in range(100)]
    assert not ledger.context_reuse.materials and not ledger._reuse_results
    for material in materials:
        if material.future is not None:
            material.future.result(timeout=5)


def test_invalid_saved_projection_keeps_full_content():
    from voice_terminal.session.context_generation import ContextGeneration, HistoryItem
    for projection in ({'epoch': 1, 'anchors': [], 'text': '无原件的提示'},
                       {'epoch': 1, 'anchors': ['bad'], 'text': '错误序号'},
                       {'epoch': 1, 'anchors': [1], 'images': ['不是图片引用表']}):
        manager = ContextGeneration()
        manager.append(HistoryItem(1, 'system', '原件'))
        manager.append(HistoryItem(2, 'system', '当前完整内容', request_projection=projection))
        assert manager.project()[-1]['content'].endswith('当前完整内容')
