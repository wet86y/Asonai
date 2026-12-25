import hashlib
import struct
import zlib

import pytest

from voice_terminal.screen_observation import ObservationArchive, ObservationExpired


def add(store, key, times, *, capture=None):
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
    data = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(b'\x00' + bytes([len(key), 0, 0]))) + chunk(b'IEND', b''))
    return store.add({"asset_id": key, "cycle_id": "cycle", "from": min(times), "to": max(times),
                      "frames": [{"captured_at": t} for t in times], "bytes": len(data), "width": 1, "height": 1,
                      "sha256": hashlib.sha256(data).hexdigest(), **({"capture_cycle_id": capture} if capture else {})}, data)


def test_nearest_range_and_lease_survive_close(tmp_path):
    store = ObservationArchive(tmp_path, "cycle")
    add(store, "a", [10, 20]); add(store, "b", [30])
    assert store.query(at=15)["assets"][0]["asset_id"] == "a"
    assert store.query(at=9999)["assets"][0]["asset_id"] == "b"
    assert [r["asset_id"] for r in store.query(start=15, end=30)["assets"]] == ["a", "b"]
    with store.lease(["a"]) as held:
        store.close()
        assert held[0][1].startswith(b'\x89PNG')
        assert store.path.exists()
        with pytest.raises(ObservationExpired): store.query(at=15)
    assert not store.path.exists()


def test_worker_capture_filter_precedes_nearest_selection_and_pagination(tmp_path):
    store = ObservationArchive(tmp_path, 'cycle')
    try:
        add(store, 'old', [10], capture='old-window')
        add(store, 'new', [20], capture='new-window')
        assert store.query(at=10)['assets'][0]['asset_id'] == 'old'
        assert store.query(at=10, capture_cycle_id='new-window')['assets'][0]['asset_id'] == 'new'
        page = store.query(start=1, end=30, offset=0, limit=1, capture_cycle_id='new-window')
        assert [row['asset_id'] for row in page['assets']] == ['new']
        assert page['next_offset'] is None
    finally:
        store.close()


def test_capacity_conflict_and_naive_time_rejected(tmp_path):
    store = ObservationArchive(tmp_path, "cycle", capacity_bytes=100)
    add(store, "a", [10])
    with pytest.raises(BufferError): add(store, "b", [20])
    with pytest.raises(ValueError): store.query(at="2026-11-22T12:00:00")
    with pytest.raises(ValueError): store.add({"asset_id": "a", "cycle_id": "other"}, b'')
    store.close()


def test_archive_and_dsh_copies_share_one_budget_with_idempotent_reservations(tmp_path):
    from tests.test_observation_coordinator import material
    first, raw = material(1)
    credit = len(raw)
    store = ObservationArchive(tmp_path, 'cycle', capacity_bytes=len(raw) + credit)
    store.add(first, raw)
    assert store.reserve_external('host-a', ['1']) == credit
    assert store.reserve_external('host-a', ['1', '1']) == credit
    assert store.status()['external_reserved_bytes'] == credit
    with pytest.raises(BufferError):
        store.reserve_external('host-b', ['1'])
    second, pixels = material(2)
    with pytest.raises(BufferError):
        store.add(second, pixels)
    assert store.status()['assets'] == 1
    assert store.status()['external_reserved_bytes'] == credit
    with store.lease(['1']) as rows:
        assert rows[0][1] == raw
    store.release_external('host-a')
    store.release_external('host-a')
    assert store.status()['external_reserved_bytes'] == 0
    assert store.reserve_external('host-b', ['1']) == credit
    store.release_external('host-a')
    assert store.status()['external_reserved_bytes'] == credit
    store.close()
    assert store.status()['external_reserved_bytes'] == 0


def test_hard_process_exit_leaves_no_cycle_pixels_on_disk(tmp_path):
    import json
    import os
    from pathlib import Path
    import subprocess
    import sys
    from tests.test_observation_coordinator import material
    row, data = material(1)
    script = """import json,os,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from voice_terminal.screen_observation.archive import ObservationArchive
root=Path(sys.argv[2]);archive=ObservationArchive(root,'cycle')
archive.add(json.loads(sys.argv[3]),bytes.fromhex(sys.argv[4]))
(root/'directory.txt').write_text(str(archive.path),encoding='utf-8')
os._exit(0)
"""
    result = subprocess.run([sys.executable, '-I', '-B', '-c', script,
        str(Path(__file__).resolve().parents[1]), str(tmp_path), json.dumps(row), data.hex()],
        capture_output=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    assert result.returncode == 0, result.stderr.decode('utf-8', 'replace')
    directory = Path((tmp_path / 'directory.txt').read_text(encoding='utf-8'))
    assert directory.is_relative_to(tmp_path)
    assert not any(directory.iterdir()), '强制退出后原图应由操作系统随句柄回收'


def test_rolling_reclaim_keeps_pending_and_pinned_evidence_and_reports_missing_period(tmp_path):
    from voice_terminal.screen_observation.storage import ObservationStorage
    storage = ObservationStorage(tmp_path, memory_bytes=0, capacity_bytes=1024, clock=lambda: 1000.)
    archive = ObservationArchive(tmp_path, 'cycle', storage=storage)
    try:
        add(archive, 'evidence', [1]); archive.mark_consumed(['evidence'])
        archive.set_references('point', ['evidence'])
        add(archive, 'pending', [2]); add(archive, 'reading', [3]); archive.mark_consumed(['reading'])
        archive.add_transcript({'cycle_id': 'cycle', 'sequence': 1, 'from': 1, 'to': 2, 'text': '已识别字幕'})
        with archive.pin(['reading']) as reading:
            for number in range(4, 100):
                identity = f'p{number}'
                add(archive, identity, [number]); archive.mark_consumed([identity])
                assert archive.status()['material_bytes'] <= storage.capacity_bytes
            assert reading.read('reading')[0]['asset_id'] == 'reading'
            assert archive.query(material_id='evidence')['assets']
            assert archive.query(material_id='pending')['assets']
            result = archive.query(material_id='p4')
            assert not result['assets'] and result['query_status']['state'] == 'reclaimed_or_unavailable'
            assert result['query_status']['coverage']['reclaimed']
            assert archive.transcripts(0, 100)[0]['text'] == '已识别字幕'
            assert sum(item.stat().st_size for item in storage.path.iterdir()) == storage.status()['disk_bytes']
        archive.set_references('point', [])
        for number in range(100, 140):
            identity = f'p{number}'
            add(archive, identity, [number]); archive.mark_consumed([identity])
        assert not archive.query(material_id='evidence')['assets']
        assert archive.query(material_id='pending')['assets']
    finally:
        archive.close()


def test_retirement_reclaims_only_finished_target_and_waits_for_own_read_lease(tmp_path):
    from voice_terminal.screen_observation.storage import ObservationStorage
    from tests.test_observation_coordinator import material
    storage = ObservationStorage(tmp_path, memory_bytes=0, capacity_bytes=1024, clock=lambda: 1000.)
    first = ObservationArchive(tmp_path, 'cycle', storage=storage)
    second = ObservationArchive(tmp_path, 'second', storage=storage)
    row, data = material(1)
    first.add(row, data)
    second.add({**row, 'cycle_id': 'second'}, data)
    first.reserve_external('external-lease', ['1'])
    with first.pin(['1']) as reading:
        first.close()
        assert storage.status()['material_bytes'] == 2 * len(data)
        assert reading.read('1')[1] == data
    assert storage.status()['material_bytes'] == len(data)
    assert storage.status()['external_reserved_bytes'] == len(data)
    first.release_external('external-lease')
    first.release_external('external-lease')
    assert storage.status()['external_reserved_bytes'] == 0
    with second.pin(['1']) as reading:
        assert reading.read('1')[1] == data
    second.close()
    assert not storage.path.exists()


def test_accepted_read_can_complete_at_full_capacity_then_roll_after_consumption(tmp_path):
    from tests.test_observation_coordinator import material
    first, raw = material(1)
    archive = ObservationArchive(tmp_path, 'cycle', capacity_bytes=len(raw))
    try:
        archive.add(first, raw)
        with archive.pin(['1']) as reading:
            assert reading.read('1')[1] == raw
            archive.charge_external('accepted-read', len(raw))
            assert archive.status()['external_reserved_bytes'] == len(raw)
            archive.mark_consumed(['1'])
        archive.release_external('accepted-read')
        archive.add(*material(2))
        assert archive.query(material_id='2')['assets']
        assert archive.query(material_id='1')['query_status']['state'] == 'reclaimed_or_unavailable'
    finally:
        archive.close()


def test_rolling_reclaim_does_not_expose_rows_inserted_after_frozen_query_boundary(tmp_path):
    from tests.test_observation_coordinator import material
    row, raw = material(1)
    archive = ObservationArchive(tmp_path, 'cycle', capacity_bytes=2 * len(raw))
    try:
        archive.add(row, raw)
        archive.add(*material(2))
        limit = archive.query_limits()['images']
        archive.mark_consumed(['1'])
        archive.add(*material(3))
        assert archive.status()['assets'] == 2
        assert archive.query_limits()['images'] == limit + 1
        assert archive.query(latest=True, snapshot_limit=limit)['assets'][0]['asset_id'] == '2'
        assert archive.query(material_id='3', snapshot_limit=limit)['assets'] == []
        assert archive.query(latest=True)['assets'][0]['asset_id'] == '3'
    finally:
        archive.close()
