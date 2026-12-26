"""兼容性组件的业务资料处理器：修复、归档故障来源、恢复当前默认值。

仅由持有工作区互斥锁的安装器调用；不启动业务、不恢复归档资料。
设置沿用正式程序的合并和校验入口，避免维护另一套字段定义。
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
import hashlib
import json
import logging
import os
from pathlib import Path
import threading
import tempfile
import wave
from uuid import uuid4

from .local_files import reparse
from .paths import atomic_json

logger = logging.getLogger(__name__)
_DSH_04_GROUP = "archives/compatibility/dsh-04"


def record_settings_validation(path: Path, schema: int) -> None:
    """记录权威设置入口刚完成校验的文件身份；外部修改不能沿用成功结论。"""
    if path.name != "product-settings.json" or path.parent.name != "config":
        return
    data = path.parent.parent
    receipt = _safe(data, "state/settings-validation.json")
    atomic_json(receipt, {"schema": 1, "settings_schema": schema,
                         "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                         "fields": {"settings_schema": "权威入口校验过的设置格式", "sha256": "实际落盘配置内容摘要"}})


def _safe(root: Path, relative: str) -> Path:
    """逐级核对本机数据路径，归档不穿透链接。"""
    parts = Path(relative)
    if parts.is_absolute() or ".." in parts.parts or ":" in relative:
        raise ValueError("兼容处理路径越出数据目录")
    current = root
    for part in ("", *parts.parts):
        current = current / part
        if os.path.lexists(current) and reparse(current):
            raise ValueError("兼容处理路径不能包含目录联接或链接")
    return current


class Archive:
    """Archive（故障归档）：同卷移走并逐项记账，中断后不会重新参与启动。"""

    def __init__(self, data: Path):
        self.data = data
        self.relative = f"archives/compatibility/{uuid4().hex}"
        self.rows: list[dict] = []

    def move(self, relative: str, reason: str) -> bool:
        source = _safe(self.data, relative)
        if not source.exists():
            return False
        # 目录内部也先全量检查；不移动含外部链接的资料树。
        if source.is_dir():
            for entry in source.rglob("*"):
                if reparse(entry):
                    raise ValueError("故障资料目录包含链接，不能穿透归档")
        target = _safe(self.data, f"{self.relative}/{relative}")
        target.parent.mkdir(parents=True, exist_ok=True)
        self.rows.append({"path": relative, "reason": reason, "state": "prepared"})
        self._save()  # 先写意图；故障中断也可定位原资料。
        source.rename(target)
        self.rows[-1]["state"] = "archived"
        self._save()
        return True

    def _save(self):
        atomic_json(_safe(self.data, f"{self.relative}/manifest.json"), {
            "schema": 1, "items": self.rows,
            "fields": {"items": "已隔离的启动故障来源", "path": "原数据相对路径",
                       "reason": "归档原因，不含原始配置值", "state": "准备或已归档"},
        })


def _valid_settings(defaults: dict, raw: object) -> dict:
    from .server.product import _merge_settings, _settings_validation_warning
    from .speaker.settings import validate_tuning
    from .screen_capture import ScreenCaptureConfig
    from .quiet_hours import QuietHoursConfig
    from .audio_enhancements import AudioEnhancements
    candidate = _merge_settings(defaults, raw)
    # 合并入口有兼容回退；落盘前还须严格检查，不能只相信“没有抛错”。
    if _settings_validation_warning(candidate):
        raise ValueError("合并后的产品设置未通过校验")
    validate_tuning(candidate["speaker"])
    ScreenCaptureConfig(**candidate["screen_capture"])
    QuietHoursConfig(**candidate["quiet_hours"])
    AudioEnhancements.from_mapping(candidate["audio_enhancements"])
    return candidate


def _repair_settings(program: Path, data: Path, archive: Archive, *, reset_devices: bool) -> dict:
    import yaml
    from .config import load_config
    from .server.product import PRODUCT_SETTINGS_SCHEMA_VERSION, _default_settings, apply_settings_to_config
    default_path = program / "config/default.yaml"
    local = _safe(data, "config/local.yaml")
    if local.is_file() and local.stat().st_size <= 4 * 1024 * 1024:
        try:
            legacy = yaml.safe_load(local.read_text(encoding="utf-8-sig"))
            asr = legacy.get("asr") if isinstance(legacy, dict) else None
            if isinstance(asr, dict) and "punctuation_enabled" in asr:
                asr.pop("punctuation_enabled")
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=local.parent, prefix=".punctuation-", suffix=".yaml", delete=False) as stream:
                    stream.write(yaml.safe_dump(legacy, allow_unicode=True, sort_keys=False))
                    stream.flush()
                    os.fsync(stream.fileno())
                    temporary = Path(stream.name)
                try:
                    archive.move("config/local.yaml", "标点升级为必需组件，移除旧标点开关并保留其余配置")
                    temporary.replace(local)
                finally:
                    temporary.unlink(missing_ok=True)
        except (UnicodeError, yaml.YAMLError, RecursionError):
            pass  # 下方权威加载入口统一归档损坏配置。
    try:
        if local.is_file() and local.stat().st_size > 4 * 1024 * 1024:
            raise ValueError("本机覆盖配置超过兼容处理大小限制")
        config = load_config(default_path, local if local.is_file() else None)
        defaults = _default_settings(config)
        _valid_settings(defaults, defaults)
    except (ValueError, TypeError, KeyError, UnicodeError, AttributeError, OverflowError, RecursionError, yaml.YAMLError):
        archive.move("config/local.yaml", "本机覆盖配置无法加载，回退新版默认配置")
        config = load_config(default_path)
        defaults = _default_settings(config)
    path = _safe(data, "config/product-settings.json")
    raw = None
    try:
        if path.is_file() and path.stat().st_size <= 4 * 1024 * 1024:
            raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        pass
    supported = (isinstance(raw, dict) and type(raw.get("schema_version", 1)) is int
                 and 1 <= raw.get("schema_version", 1) <= PRODUCT_SETTINGS_SCHEMA_VERSION)
    try:
        candidate = _valid_settings(defaults, raw if supported else {})
        apply_settings_to_config(config, candidate)
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
        candidate = _valid_settings(defaults, {})
        apply_settings_to_config(config, candidate)
    if reset_devices:
        # 环境被强制重建时先恢复中央处理器路径，不能沿用失效显卡能力登记。
        candidate["compute"] = deepcopy(_default_settings(load_config(default_path))["compute"])
        for field in candidate["compute"].values():
            field.update({name: "cpu" for name in field})
        archive.move("config/gpu-environment.json", "运行环境重建，原显卡能力登记已失效")
    if raw != candidate:
        archive.move("config/product-settings.json", "迁移或默认回退前的原产品设置")
        atomic_json(path, candidate)
    return candidate


def _repair_registry(program: Path, data: Path, archive: Archive) -> None:
    from .config import load_config
    from .model_registry.service import ModelRegistryService, ModelRegistryError
    from .model_registry.vault import WindowsCredentialVault
    path = _safe(data, "config/model-registry.json")
    if not path.is_file():
        return
    service = ModelRegistryService(config=load_config(program / "config/default.yaml"),
                                   registry_path=path, vault=WindowsCredentialVault())
    try:
        service._load()  # 复用注册表格式迁移；此入口不读取或删除系统密钥。
    except (ModelRegistryError, ValueError, TypeError, KeyError, AttributeError, UnicodeError, RecursionError):
        archive.move("config/model-registry.json", "模型注册配置无法迁移，恢复新版空配置；系统凭据保持原位")
        atomic_json(path, service._empty())
        service._load()


def _repair_speaker(data: Path, archive: Archive) -> None:
    from .speaker.registry import SpeakerProfileStore
    root = _safe(data, "speaker")
    if not root.is_dir():
        return
    archive.move("speaker/wespeaker-cnceleb-resnet34", "已退役声纹模型的注册资料，不再参与新版识别")
    for directory in list(root.iterdir()):
        if not directory.is_dir() or not (directory / "registry.json").exists():
            continue
        relative = directory.relative_to(data).as_posix()
        _safe(data, relative)
        for entry in directory.rglob("*"):
            _safe(data, entry.relative_to(data).as_posix())
        store = SpeakerProfileStore(directory, model_id=directory.name)
        raw = json.loads(store.path.read_text(encoding="utf-8")) if not store.warning else {}
        invalid = bool(store.warning or store.stale)
        invalid |= len(store.templates) != len(raw.get("templates", []))
        if not invalid and store.templates:
            import numpy as np
            for identifier in store.templates:
                try:
                    vector = np.load(_safe(data, f"{relative}/templates/{identifier}.npy"), allow_pickle=False)
                    invalid |= vector.size != store.vector_dim or not bool(np.isfinite(vector).all())
                except (ValueError, OSError):
                    invalid = True
        if invalid:
            archive.move(relative, "声纹注册资料损坏、模板缺失或特征格式不兼容，恢复未注册状态")


def migrate_tts_voice_index(root: Path, old: dict, index_path: Path) -> dict:
    """将旧共享音色索引转换为按基础模型隔离的格式，原索引先归档。"""
    from .tts.voices import VoiceLibraryError
    from .tts.settings import valid_local_model
    data = Path(root).parent
    registry_path = _safe(data, 'config/aniflive-models.json')
    try:
        registry = json.loads(registry_path.read_text(encoding='utf-8')) if registry_path.is_file() else {}
        models = list(registry.get('models', {}))
    except (OSError, ValueError, TypeError) as exc:
        raise VoiceLibraryError('模型登记无法读取，音色迁移未执行。') from exc
    if any(not valid_local_model(model) for model in models):
        raise VoiceLibraryError('模型登记包含无效编号，音色迁移未执行。')
    if not models:
        models = ['aniflive']
    bucket = {key: deepcopy(value) for key, value in old.items() if key not in {'schema_version', 'assets'}}
    if models != ['aniflive']:
        bucket['active_voice'] = bucket.get('active_voice') or bucket.get('default_voice')
        bucket.pop('default_voice', None)
    if index_path.is_file():
        archive = _safe(data, 'archives/compatibility/tts-voices-' + uuid4().hex)
        archive.mkdir(parents=True, exist_ok=False)
        with (archive / 'index-v1.json').open('xb') as target:
            target.write(index_path.read_bytes())
            target.flush()
            os.fsync(target.fileno())
    migrated = {}
    for model in models:
        model_bucket = deepcopy(bucket)
        for voice_id, voice in model_bucket.get('voices', {}).items():
            reference_id = hashlib.sha256(('base-reference:' + voice_id).encode()).hexdigest()[:32]
            for revision in voice.get('revisions', {}).values():
                revision.setdefault('default_reference_id', reference_id)
                revision['base_model_id'] = model
                revision.setdefault('references', [])
        migrated[model] = model_bucket
    return {'schema_version': 2, 'assets': old['assets'], 'migrations': {'legacy_v1': True}, 'models': migrated}


def _repair_voices(data: Path, archive: Archive, selections: dict) -> set[str]:
    from .tts.voices import VoiceLibrary, VoiceLibraryError, _ScopedVoiceLibrary
    affected = set()
    for model in ("aniflive",):
        relative = f"tts/{model}/voices"
        root = _safe(data, relative)
        index = _safe(data, f"{relative}/index.json")
        if not index.is_file():
            if selections.get(model):
                affected.add(model)  # 归档后中断的重试也必须清除悬空选择。
            continue
        for entry in root.rglob("*"):
            _safe(data, entry.relative_to(data).as_posix())
        try:
            # 只读索引；构造 VoiceLibrary 会执行回收，因此不能用于故障探测。
            library = VoiceLibrary.__new__(VoiceLibrary)
            library.root, library.assets_dir, library.index_path, library.model = root, root / "assets", index, model
            library._lock = threading.RLock()
            library._leases = {}
            value = library._read_index()
            for identifier, asset in value["assets"].items():
                if not isinstance(asset, dict):
                    raise VoiceLibraryError("音频素材登记格式无效")
            library._index = value
            for identifier in value["assets"]:
                if value['assets'][identifier].get('format') == 'source':
                    if not library._source_path(identifier).is_file():
                        raise VoiceLibraryError('来源参考录音缺失')
                    continue
                with wave.open(str(library.asset_path(identifier)), "rb") as audio:
                    if audio.getnframes() <= 0:
                        raise VoiceLibraryError("音色参考音频为空")
            if value['schema_version'] == 2:
                from types import SimpleNamespace
                for model_id, bucket in value['models'].items():
                    if not isinstance(bucket, dict) or not isinstance(bucket.get('voices'), dict):
                        raise VoiceLibraryError('模型音色集合无效')
                    scoped = _ScopedVoiceLibrary(SimpleNamespace(shared=library), model_id)
                    scoped.list_voices()
                    for selected in (scoped.active_selection, selections.get(model_id)):
                        if selected:
                            voice = scoped.get_voice(selected.get('voice_id', ''), selected.get('revision'))
                            # 无默认参考是合法的已导入状态，不把转换验收录音当默认，也不归档用户资料。
                            if voice.get('default_reference_registered') is not False:
                                scoped.resolve(model_id, selected)
            else:
                library.list_voices()
                selection = library.active_selection
                if selection:
                    library.resolve(model, selection)
                if selections.get(model):
                    library.resolve(model, selections[model])
        except (VoiceLibraryError, ValueError, TypeError, KeyError, AttributeError, OSError, wave.Error, EOFError):
            archive.move(relative, "音色索引、已选音色版本或引用素材不兼容，恢复默认音色")
            affected.add(model)
    return affected


def _repair_policy(program: Path, data: Path, archive: Archive) -> None:
    from .resources import ResourcePolicy
    path = _safe(data, "config/runtime-resources.json")
    try:
        ResourcePolicy.load(path)
    except (ValueError, TypeError, UnicodeError, AttributeError):
        archive.move("config/runtime-resources.json", "运行资源策略无效，恢复新版线程及检测后端默认值")
        value = asdict(ResourcePolicy.load(program / "config/runtime-resources.json"))
        value["policy_schema"] = 2
        atomic_json(path, value)
        ResourcePolicy.load(path)


def _archive_session(data: Path, archive: Archive) -> None:
    pending = _safe(data, "state/compatibility-session-archive.json")
    if pending.exists():
        try:
            value = json.loads(pending.read_text(encoding="utf-8"))
            relative = value.get("archive", "")
            token = relative.removeprefix("archives/compatibility/")
            if not relative.startswith("archives/compatibility/") or len(token) != 32 or any(ch not in "0123456789abcdef" for ch in token):
                raise ValueError("会话归档恢复记录无效")
            manifest = _safe(data, f"{relative}/manifest.json")
            rows = json.loads(manifest.read_text(encoding="utf-8"))["items"] if manifest.exists() else []
            if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
                raise ValueError("会话归档清单无效")
            archive.relative, archive.rows = relative, rows
        except (ValueError, UnicodeError, KeyError, TypeError, AttributeError):
            archive.move("state/compatibility-session-archive.json", "会话归档派生记录损坏，保留原件并重新归档现存文件")
    elif not any(_safe(data, f"history/active-session.sqlite3{suffix}").exists() for suffix in ("", "-wal", "-shm")):
        return
    atomic_json(pending, {"schema": 1, "archive": archive.relative,
                          "fields": {"archive": "同组会话主库和日志的归档目录，中断后继续"}})
    # 主库与日志始终使用同一个可重放归档组，主库已移走也不能跳过剩余日志。
    for suffix in ("", "-wal", "-shm"):
        archive.move(f"history/active-session.sqlite3{suffix}", "升级后重新建立活动会话，旧会话保留供恢复查阅")
    pending.unlink()


def _archive_dsh_04(program: Path, data: Path) -> None:
    """仅在分发器切换宿主资料格式时归档，后续同版维护不触碰新会话。"""
    lock = program / "config/dsh/runtime.lock.json"
    marker = _safe(data, "state/dsh-04-cutover.json")
    if marker.is_file() or not lock.is_file():
        return
    if not json.loads(lock.read_text(encoding="utf-8-sig"))["version"].startswith("0.4."):
        return
    group = _DSH_04_GROUP
    archive = Archive(data)
    archive.relative = group
    manifest = _safe(data, group + "/manifest.json")
    if manifest.exists():
        archive.rows = json.loads(manifest.read_text(encoding="utf-8"))["items"]
    # 仅切换活动资料。已封存的历史、工作文件、共享日程及用户设置保留原位。
    sources = (
        "history/active-voice-session-v3.json", "dsh/session-mappings-v3.json",
        "history/session-v3/archives/.journals",
        *("history/session-v3/" + name + ".json" for name in (
            "pending-transfer", "archive-backlog", "continuity-state", "continuity-handoff", "voice-mailbox")),
        "dsh/sessions", "dsh/storages/session_projcache",
    )
    for name in sources:
        target = _safe(data, f"{group}/{name}")
        source = _safe(data, name)
        if target.exists():
            if source.exists():
                raise FileExistsError(f"升级归档与活动资料同名，保留两份原件：{name}")
            continue
        # 上次在写入准备记录后、实际移动前中断。复用该条目的位置。
        archive.rows = [row for row in archive.rows
                        if row["path"] != name or row["state"] != "prepared"]
        archive.move(name, "代理宿主 0.4 升级，保留旧会话原件")
    # 移动完成后、清单提交前中断时，沿原位置补记，不重复移动。
    for row in archive.rows:
        if row["state"] == "prepared" and row["path"] in sources and _safe(data, group + "/" + row["path"]).exists():
            row["state"] = "archived"
    if archive.rows:
        archive._save()
    atomic_json(marker, {"archive": group if archive.rows else None,
                         "fields": {"archive": "旧会话归档目录，空值表示没有旧会话"}})


def _session_json(data: Path, relative: str):
    path = _safe(data, relative)
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None


def transcript_predecessors(pending: dict | None, target: str) -> tuple[str, ...]:
    """只承接指向指定目标的清理凭据，不跨越无关会话。"""
    if not pending or pending.get("target") != target:
        return ()
    previous = pending.get("previous")
    earlier = pending.get("predecessors", [])
    if (not isinstance(earlier, list) or not isinstance(previous, str) or not previous
            or not all(isinstance(item, str) and item for item in earlier)):
        raise ValueError("转写清理记录的前任会话无效")
    return (previous, *earlier)


def _retired_voices(data: Path, pending: dict | None) -> tuple[str, ...]:
    # 旧安装器只记录了归档位置。按固定位置找回身份，不能把库中任意归属当成前任。
    root = f"{_DSH_04_GROUP}/history"
    old = _session_json(data, f"{root}/active-voice-session-v3.json")
    voice = old.get("voice_session_id") if isinstance(old, dict) else None
    if not isinstance(voice, str) or not voice.startswith(("conversation-", "conversation_")):
        return ()
    retired = [voice]
    # 旧程序可能刚提交新语音身份，还未切换转写库就退出。只沿相连的交接恢复。
    handoff = _session_json(data, f"{root}/session-v3/continuity-handoff.json")
    if isinstance(handoff, dict) and handoff.get("target_voice_session_id") == voice:
        previous = handoff.get("voice_session_id")
        if isinstance(previous, str) and previous:
            retired.append(previous)
    if pending and pending.get("target") in retired:
        retired.extend(transcript_predecessors(pending, pending["target"]))
    return tuple(dict.fromkeys(retired))


def retired_transcript_sessions(data: Path, pending: dict | None) -> tuple[str, ...]:
    """仅在转写归属冲突时使用已完成的换代记录，兼容旧分发器未补登记的现场。"""
    marker = _session_json(data, "state/dsh-04-cutover.json")
    if not marker or marker.get("archive") != _DSH_04_GROUP:
        return ()
    saved = marker.get("retired_transcripts")
    if isinstance(saved, list) and saved and all(isinstance(item, str) and item for item in saved):
        return tuple(saved)
    return _retired_voices(data, pending)


def _restore_archive_index(data: Path) -> None:
    """老归档目录保留在原位，已处理或随换代封存的旧编号不能被扫描成新待办。"""
    name = "history/session-v3/archive-backlog.json"
    old = _session_json(data, f"{_DSH_04_GROUP}/{name}")
    if not old:
        return
    retired = old if isinstance(old, list) else [*old["consumed"], *old["pending"]]
    active = _session_json(data, name)
    if active is None or isinstance(active, list):
        active = {"pending": active or [], "consumed": []}
    consumed = list(dict.fromkeys([*active["consumed"], *retired]))
    done = set(consumed)
    pending = [item for item in active["pending"] if item not in done]
    if pending != active["pending"] or consumed != active["consumed"]:
        atomic_json(_safe(data, name), {**active, "pending": pending, "consumed": consumed})


def _finish_dsh_04_sessions(data: Path) -> None:
    """在换代标记提交后补齐关联状态。旧安装器已完成的工作区也走同一入口。"""
    name = "state/dsh-04-cutover.json"
    marker = _session_json(data, name)
    if not marker or marker.get("archive") != _DSH_04_GROUP or marker.get("session_links_restored"):
        return
    # 此时可能尚无新语音身份。仅交接可证明的编号，转写原文永不进入长期归档。
    _restore_archive_index(data)
    pending = _session_json(data, "history/session-v3/transcript-clear.json")
    retired = _retired_voices(data, pending)
    if retired:
        marker["retired_transcripts"] = list(retired)
        marker.setdefault("fields", {})["retired_transcripts"] = "允许转写库接续的已退役会话编号"
    marker["session_links_restored"] = True
    marker.setdefault("fields", {})["session_links_restored"] = "换代关联资料已交接"
    atomic_json(_safe(data, name), marker)


def repair(program: Path, data: Path, *, reset_devices: bool = False) -> dict:
    """repair（强制修复）：执行后只返回已验证配置，不返回无法确认。"""
    _safe(data, "")
    _archive_dsh_04(program, data)
    try:
        _finish_dsh_04_sessions(data)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        logger.warning("旧会话关联资料尚未完成交接，保留原件供下次维护恢复", exc_info=True)
    archive = Archive(data)
    _archive_session(data, archive)
    environment = _safe(data, ".env.local")
    if environment.is_file():
        try:
            environment.read_text(encoding="utf-8")
        except UnicodeError:
            archive.move(".env.local", "环境配置编码损坏，退出当前加载；原件保密归档，不写入日志")
    _repair_policy(program, data, archive)
    candidate = _repair_settings(program, data, archive, reset_devices=reset_devices)
    _repair_registry(program, data, archive)
    _repair_speaker(data, archive)
    affected = _repair_voices(data, archive, candidate["tts"]["active_voice_by_model"])
    for model in affected:
        candidate["tts"]["active_voice_by_model"][model] = None
    if affected:
        # 音色索引是选择的依据；不能保留指向已归档音色的产品设置引用。
        atomic_json(_safe(data, "config/product-settings.json"), candidate)
    record_settings_validation(_safe(data, "config/product-settings.json"), candidate["schema_version"])
    return {"ready": True, "settings_schema": candidate["schema_version"],
            "archived_items": len(archive.rows), "archive": archive.relative if archive.rows else None,
            "fields": {"ready": "配置及启动资料已处理", "settings_schema": "修复后的设置格式",
                       "archived_items": "隔离项目数量", "archive": "故障资料归档位置"}}
