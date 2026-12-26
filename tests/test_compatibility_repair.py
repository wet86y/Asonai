"""强制兼容处理：无效配置默认回退，故障资料归档，重试幂等。"""
import json
from pathlib import Path
import time
from types import SimpleNamespace

import pytest

from asonai.compatibility import repair
from asonai.config import load_config
from asonai.server.product import _settings_validation_warning, apply_settings_to_config
from asonai.server.handoff_runtime import HandoffRuntimeMixin
from asonai.session.transcripts import Transcript, TranscriptStore


def workspace(tmp_path):
    program, data = tmp_path / "app", tmp_path / "data"
    (program / "config").mkdir(parents=True)
    (program / "config/default.yaml").write_text("{}", encoding="utf-8")
    (data / "config").mkdir(parents=True)
    return program, data


def test_dsh_04_cutover_retries_without_retiring_new_sessions(tmp_path, monkeypatch):
    program, data = workspace(tmp_path)
    lock = program / "config/dsh/runtime.lock.json"
    lock.parent.mkdir()
    lock.write_text('{"version":"0.4.0-alpha.1"}', encoding="utf-8")
    files = ["history/active-voice-session-v3.json", "dsh/session-mappings-v3.json",
             "history/session-v3/archives/.journals/active-session.sqlite3-wal",
             "dsh/sessions/example/child/raw"]
    for name in [*files, "history/session-v3/archives/closed.md", "workspace/keep.txt"]:
        path = data / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"old")
    rename = Path.rename
    def interrupt(path, target):
        if path == data / "dsh/sessions":
            raise PermissionError("模拟会话被占用")
        return rename(path, target)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", interrupt)
        with pytest.raises(PermissionError):
            repair(program, data)
    assert (data / files[-1]).read_bytes() == b"old"
    assert repair(program, data)["ready"]
    group = data / "archives/compatibility/dsh-04"
    for name in files:
        assert (group / name).read_bytes() == b"old"
        assert not (data / name).exists()
    rows = json.loads((group / "manifest.json").read_text(encoding="utf-8"))["items"]
    assert len(rows) == len(files) and all(row["state"] == "archived" for row in rows)
    (data / files[0]).write_bytes(b"new")
    assert repair(program, data)["ready"]
    assert (data / files[0]).read_bytes() == b"new"
    assert (data / "workspace/keep.txt").read_bytes() == b"old"
    assert (data / "history/session-v3/archives/closed.md").read_bytes() == b"old"


def test_fresh_dsh_04_maintenance_leaves_subsequent_sessions_active(tmp_path):
    program, data = workspace(tmp_path)
    lock = program / "config/dsh/runtime.lock.json"
    lock.parent.mkdir()
    lock.write_text('{"version":"0.4.0-alpha.1"}', encoding="utf-8")
    assert repair(program, data)["ready"]
    assert not (data / "archives/compatibility/dsh-04").exists()
    session = data / "dsh/sessions/new/root/raw"
    session.parent.mkdir(parents=True)
    session.write_bytes(b"new")
    assert repair(program, data)["ready"]
    assert session.read_bytes() == b"new"


def _write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def _transcript_runtime(data, voice):
    runtime = HandoffRuntimeMixin()
    runtime._session_root = data / "history/session-v3"
    runtime._session_root.mkdir(parents=True, exist_ok=True)
    runtime._transcript_cleanup = runtime._session_root / "transcript-clear.json"
    runtime.controller = SimpleNamespace()
    runtime.conversation = SimpleNamespace(conversation_id=voice)
    return runtime


@pytest.mark.asyncio
@pytest.mark.parametrize("upgrade", ["first", "offline", "interrupted", "already_updated", "legacy_start"])
async def test_dsh_04_transcript_handoff_and_replay(tmp_path, upgrade):
    program, data = workspace(tmp_path)
    _write_json(program / "config/dsh/runtime.lock.json", {"version": "0.4.0-alpha.1"})
    current, old = "conversation-new", "conversation-before"
    runtime = _transcript_runtime(data, current)
    group = data / "archives/compatibility/dsh-04"
    marker = data / "state/dsh-04-cutover.json"
    db = runtime._session_root / "transcripts.sqlite"
    offline = upgrade in {"offline", "interrupted"}
    owner = "conversation-earlier" if offline else old
    source = TranscriptStore(db, owner)
    stamp = int(time.time() * 1000)
    assert source.append(owner, [Transcript("stream", 0, 320, stamp, "仅在旧转写库内")]) == 1
    if upgrade == "interrupted":
        # 语音身份已落盘，旧版完整交接尚未来得及写出下一份转写清理记录。
        _write_json(runtime._session_root / "continuity-handoff.json",
                    {"target_voice_session_id": old, "voice_session_id": "conversation-middle"})
        _write_json(runtime._transcript_cleanup, {"target": "conversation-middle", "previous": owner})
    elif offline:
        _write_json(runtime._transcript_cleanup, {"target": old, "previous": "conversation-middle",
                                                  "predecessors": [owner]})
    legacy = upgrade in {"already_updated", "legacy_start"}
    if legacy:
        _write_json(marker, {"archive": "archives/compatibility/dsh-04"})
        _write_json(data / "history/active-voice-session-v3.json", {"voice_session_id": current})
        _write_json(runtime._transcript_cleanup, {"target": current, "previous": "conversation-intermediate",
                                                  "predecessors": []})
    _write_json((group if legacy else data) / "history/active-voice-session-v3.json", {"voice_session_id": old})
    if upgrade != "legacy_start":
        assert repair(program, data)["ready"]
        assert json.loads(marker.read_text(encoding="utf-8"))["retired_transcripts"] == (
            [old, "conversation-middle", owner] if offline else [old])
    assert not (group / "history/session-v3/transcripts.sqlite").exists()
    await runtime._open_transcripts()
    store = runtime.transcript_store
    assert store is runtime.controller.transcript_store and store is not None
    assert not runtime._transcript_cleanup.exists()
    assert not store.read(current, 0, 10**14, limit=5)
    assert not store.append(owner, [Transcript("late", 0, 320, stamp, "迟到")])
    fresh = Transcript("stream", 0, 320, stamp, "新会话")
    assert store.append(current, [fresh]) == 1
    # 模拟数据库事务已提交、删除本次清理记录前中断。重复安装与启动不得清除新正文。
    _write_json(runtime._transcript_cleanup, {"previous": old, "target": current})
    assert repair(program, data)["ready"]
    await runtime._open_transcripts()
    assert [r for _, r in runtime.transcript_store.read(current, 0, 10**14, limit=5)] == [fresh]
    assert not runtime._transcript_cleanup.exists()


@pytest.mark.asyncio
async def test_dsh_04_unknown_transcript_owner_preserved(tmp_path, caplog, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    program, data = workspace(tmp_path)
    _write_json(program / "config/dsh/runtime.lock.json", {"version": "0.4.0-alpha.1"})
    _write_json(data / "history/active-voice-session-v3.json", {"voice_session_id": "conversation-retired"})
    runtime = _transcript_runtime(data, "conversation-current")
    original = TranscriptStore(runtime._session_root / "transcripts.sqlite", "unrelated")
    sample = Transcript("stream", 0, 160, int(time.time() * 1000), "不可误清")
    original.append("unrelated", [sample])
    _write_json(runtime._transcript_cleanup, {"target": "another", "previous": "unrelated"})
    assert repair(program, data)["ready"]
    await runtime._open_transcripts()
    assert runtime.transcript_store is runtime.controller.transcript_store is None
    assert runtime._transcript_conflict and "未找到对应交接记录" in caplog.text
    assert runtime._transcript_cleanup.exists()
    assert original.read("unrelated", 0, 10**14, limit=1)[0][1] == sample
    # 后台仍执行原有过期修剪，不再重复持有会话锁尝试同一份冲突凭据。
    runtime._open_transcripts = AsyncMock()
    runtime._refresh_quiet_policy = AsyncMock()
    runtime._flush_deferred_storage = lambda: None
    runtime._session_lock = asyncio.Lock()
    runtime._handoff_marker = runtime._session_root / "continuity-handoff.json"
    runtime._transcript_conflict.clock = lambda: time.time() + 25 * 3600
    monkeypatch.setattr(asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError))
    with pytest.raises(asyncio.CancelledError):
        await runtime._quiet_clock()
    runtime._open_transcripts.assert_not_awaited()
    assert not original.read("unrelated", 0, 10**14, limit=1)


@pytest.mark.parametrize("existing", [False, True])
def test_dsh_04_preserves_archive_consumption_and_new_pending(tmp_path, existing):
    program, data = workspace(tmp_path)
    _write_json(program / "config/dsh/runtime.lock.json", {"version": "0.4.0-alpha.1"})
    group = data / "archives/compatibility/dsh-04"
    key = "history/session-v3/archive-backlog.json"
    old = {"consumed": ["finished"], "pending": ["retired"]}
    _write_json((group if existing else data) / key, old)
    if existing:
        _write_json(data / "state/dsh-04-cutover.json", {"archive": "archives/compatibility/dsh-04"})
        _write_json(data / key, {"consumed": ["recent"], "pending": ["finished", "new"]})
    assert repair(program, data)["ready"]
    expected = {"consumed": (["recent"] if existing else []) + ["finished", "retired"],
                "pending": ["new"] if existing else []}
    assert json.loads((data / key).read_text(encoding="utf-8")) == expected
    assert json.loads((group / key).read_text(encoding="utf-8")) == old
    assert repair(program, data)["ready"]
    assert json.loads((data / key).read_text(encoding="utf-8")) == expected


def test_missing_default_reference_is_valid_and_does_not_archive_imported_audio(tmp_path):
    from asonai.compatibility import Archive, _repair_voices
    from asonai.tts.voices import ModelVoiceLibraries
    from tests.test_tts_voices import _wav_bytes
    data = tmp_path / 'data'
    owner = ModelVoiceLibraries(data / 'tts')
    library = owner.for_model('test-model')
    voice = library.register_default(_wav_bytes(), '转换验收参考。', registered=False)
    archive = Archive(data)
    assert _repair_voices(data, archive, {'test-model': library.active_selection}) == set()
    assert library.index_path.is_file() and library.asset_path(voice['reference_asset_id']).is_file()


def test_hotwords_and_required_punctuation_migrate_without_resetting_other_settings(tmp_path):
    import yaml
    program, data = workspace(tmp_path)
    local = data / "config/local.yaml"
    original = "asr:\n  punctuation_enabled: false\n  punctuation_device: cpu\n  chunk_size: [0, 8, 4]\n"
    local.write_text(original, encoding="utf-8")
    (data / "config/product-settings.json").write_text(json.dumps({"schema_version": 16, "hotwords": {
        "enabled": False, "threshold": .91, "entries": [{"word": "名称", "aliases": ["别名"], "blacklist": ["排除"]}]}}), encoding="utf-8")
    assert repair(program, data)["ready"]
    settings = json.loads((data / "config/product-settings.json").read_text(encoding="utf-8"))
    assert settings["schema_version"] == 20
    assert settings["tts"]["speech_control_enabled"] is True
    assert settings["hotwords"] == {"enabled": False, "stream_enabled": True, "threshold": .91,
                                      "entries": [{"word": "名称", "aliases": ["别名"], "blacklist": ["排除"]}]}
    assert yaml.safe_load(local.read_text(encoding="utf-8")) == {"asr": {"punctuation_device": "cpu", "chunk_size": [0, 8, 4]}}
    assert any(path.read_text(encoding="utf-8") == original for path in (data / "archives").rglob("local.yaml"))
    assert repair(program, data)["archived_items"] == 0


@pytest.mark.parametrize("raw", [
    "broken JSON", "[]", '{"schema_version":999,"private_preference":"保留原件"}',
    '{"schema_version":16,"wake":{"enabled":"错误"},"tts":{"backend":[]},"speaker":{"confirm_threshold":false}}',
    '{"schema_version":6,"tts":{"backend":"cosyvoice"},"compute":{"devices":{"wespeaker":"cpu"}}}',
])
def test_invalid_settings_are_repaired_persisted_and_original_is_archived(tmp_path, raw):
    program, data = workspace(tmp_path)
    settings = data / "config/product-settings.json"
    settings.write_text(raw, encoding="utf-8")
    result = repair(program, data)
    assert result["ready"] is True
    value = json.loads(settings.read_text(encoding="utf-8"))
    assert _settings_validation_warning(value) is None
    apply_settings_to_config(load_config(program / "config/default.yaml"), value)
    assert value["schema_version"] == 20
    assert value["tts"]["speech_control_enabled"] is True
    assert any(path.read_text(encoding="utf-8") == raw
               for path in (data / "archives").rglob("product-settings.json"))
    # 默认回退已经落盘；再执行不能再次归档，也不能恢复故障值。
    assert repair(program, data)["archived_items"] == 0
    assert json.loads(settings.read_text(encoding="utf-8")) == value


def test_bad_yaml_profile_and_voice_are_isolated_with_old_active_session(tmp_path):
    program, data = workspace(tmp_path)
    (data / "config/local.yaml").write_text("wake: [broken", encoding="utf-8")
    profile = data / "speaker/campplus-zh-cn-common"
    profile.mkdir(parents=True)
    (profile / "registry.json").write_text("invalid", encoding="utf-8")
    voice = data / "tts/aniflive/voices"
    voice.mkdir(parents=True)
    (voice / "index.json").write_text("invalid", encoding="utf-8")
    history = data / "history"
    history.mkdir()
    for suffix in ("", "-wal", "-shm"):
        (history / f"active-session.sqlite3{suffix}").write_bytes(b"old session")
    (history / "ledger-keep.sqlite3").write_bytes(b"history")
    result = repair(program, data)
    assert result["archived_items"] == 6
    archive = data / result["archive"]
    assert (archive / "speaker/campplus-zh-cn-common/registry.json").read_text() == "invalid"
    assert (archive / "tts/aniflive/voices/index.json").read_text() == "invalid"
    assert not profile.exists() and not voice.exists()
    assert not (history / "active-session.sqlite3").exists()
    assert (history / "ledger-keep.sqlite3").read_bytes() == b"history"
    assert repair(program, data)["archived_items"] == 0


def test_rebuilt_environment_clears_stale_gpu_settings(tmp_path):
    program, data = workspace(tmp_path)
    (data / "config/product-settings.json").write_text(
        json.dumps({"compute": {"devices": {"paraformer": "cuda"}}}), encoding="utf-8")
    (data / "config/gpu-environment.json").write_text('{"old":"gpu"}', encoding="utf-8")
    result = repair(program, data, reset_devices=True)
    value = json.loads((data / "config/product-settings.json").read_text(encoding="utf-8"))
    assert set(value["compute"]["devices"].values()) == {"cpu"}
    assert not (data / "config/gpu-environment.json").exists()
    assert (data / result["archive"] / "config/gpu-environment.json").is_file()


def test_data_links_are_not_followed_or_archived(tmp_path):
    program, data = workspace(tmp_path)
    external = tmp_path / "external"
    external.mkdir()
    sentinel = external / "keep.txt"
    sentinel.write_text("outside", encoding="utf-8")
    try:
        (data / "speaker").symlink_to(external, target_is_directory=True)
    except OSError:
        pytest.skip("本机未启用创建符号链接权限")
    with pytest.raises(ValueError, match="链接"):
        repair(program, data)
    assert sentinel.read_text() == "outside"


def test_voice_archive_interruption_cannot_keep_a_dangling_selection(tmp_path):
    program, data = workspace(tmp_path)
    selected = {"voice_id": "a" * 32, "revision": 1}
    (data / "config/product-settings.json").write_text(
        json.dumps({"tts": {"active_voice_by_model": {"aniflive": selected}}}), encoding="utf-8")
    # 模拟音色目录已归档、设置尚未来得及清理就被中断。
    repair(program, data)
    value = json.loads((data / "config/product-settings.json").read_text(encoding="utf-8"))
    assert value["tts"]["active_voice_by_model"]["aniflive"] is None


def test_session_archive_resumes_the_same_group_after_interruption(tmp_path, monkeypatch):
    from asonai.compatibility import Archive
    program, data = workspace(tmp_path)
    history = data / "history"
    history.mkdir()
    for suffix in ("", "-wal", "-shm"):
        (history / f"active-session.sqlite3{suffix}").write_bytes(suffix.encode() or b"main")
    original = Archive.move

    def interrupted(self, relative, reason):
        if relative.endswith("-wal"):
            raise RuntimeError("模拟归档中断")
        return original(self, relative, reason)

    monkeypatch.setattr(Archive, "move", interrupted)
    with pytest.raises(RuntimeError, match="归档中断"):
        repair(program, data)
    group = json.loads((data / "state/compatibility-session-archive.json").read_text())["archive"]
    monkeypatch.setattr(Archive, "move", original)
    repair(program, data)
    assert not (data / "state/compatibility-session-archive.json").exists()
    for suffix in ("", "-wal", "-shm"):
        assert (data / group / f"history/active-session.sqlite3{suffix}").is_file()
        assert not (history / f"active-session.sqlite3{suffix}").exists()


def test_invalid_resource_policy_is_defaulted_before_startup(tmp_path):
    from asonai.resources import ResourcePolicy
    program, data = workspace(tmp_path)
    path = data / "config/runtime-resources.json"
    path.write_text('{"policy_schema":99,"native_threads":{"voice":false}}', encoding="utf-8")
    repair(program, data)
    assert ResourcePolicy.load(path).native_threads == {}


def test_repair_migrates_legacy_tts_selection_without_recreating_voice_libraries(tmp_path):
    import shutil
    program, data = workspace(tmp_path)
    source = Path(__file__).resolve().parents[1] / "config/resources/assets/tts"
    seed = program / "config/resources/assets/tts"
    seed.mkdir(parents=True)
    for name in ("default.wav", "default.json"):
        shutil.copy2(source / name, seed / name)
    (data / "config/product-settings.json").write_text(
        '{"tts":{"backend":"voxcpm1","local_model":"voxcpm2"}}', encoding="utf-8")
    result = repair(program, data)
    assert result["ready"] is True
    from asonai.tts.settings import DEFAULT_LOCAL_MODEL
    settings = json.loads((data / "config/product-settings.json").read_text(encoding="utf-8"))
    assert settings["schema_version"] == 20
    assert settings["tts"]["backend"] == "aniflive"
    assert settings["tts"]["local_model"] == DEFAULT_LOCAL_MODEL
    assert not (data / "tts/aniflive/voices/index.json").exists()
    for name in ("default.wav", "default.json"):
        assert (seed / name).is_file()
    assert repair(program, data)["archived_items"] == 0


def test_maintenance_preserves_fixed_references_in_registry_with_utf8_signature(tmp_path):
    program, data = workspace(tmp_path)
    registry = data / "config/model-registry.json"
    references = {"deepseek": "credential-language", "minimax": "credential-speech"}
    registry.write_text(json.dumps({"schema_version": 2, "fixed_credentials": references}), encoding="utf-8-sig")
    repair(program, data)
    assert json.loads(registry.read_text(encoding="utf-8-sig"))["fixed_credentials"] == references
    assert not list((data / "archives").rglob("model-registry.json"))


def test_incompatible_model_registry_and_bad_environment_are_archived(tmp_path):
    program, data = workspace(tmp_path)
    registry = data / "config/model-registry.json"
    registry.write_text('{"schema_version":999,"providers":["broken"]}', encoding="utf-8")
    (data / ".env.local").write_bytes(b"\xff\xfeinvalid encoding")
    result = repair(program, data)
    value = json.loads(registry.read_text(encoding="utf-8"))
    assert value["schema_version"] == 2 and value["providers"] == []
    assert not (data / ".env.local").exists()
    assert (data / result["archive"] / ".env.local").read_bytes() == b"\xff\xfeinvalid encoding"
