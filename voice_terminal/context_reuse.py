"""Context reuse（上下文整块复用）：后台准备，增量索引，拼装只取就绪结果。"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from collections import OrderedDict
from dataclasses import dataclass
from weakref import WeakSet
import hashlib
import json
from itertools import count
from threading import Lock, BoundedSemaphore
from uuid import uuid4
from typing import Any

VERSION = 1  # VERSION（行为契约版本）。
NOTICE = "【内容复用】本块与上文{locator}完全相同，请直接使用该完整原件。本次时间、来源及操作条件以本条元数据为准。"
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="context-reuse")
_capacity = BoundedSemaphore(128)  # _capacity（后台排队上限）：过载全文放行。
_BODY_FIELDS = {"body", "text", "lines", "items", "elements", "windows", "processes"}
_PRUNED = "[... tool result middle pruned ...]"
_exact_groups = OrderedDict()
_exact_lock = Lock()
_exact_sequence = count(1)
_exact_bytes = 0
_EXACT_LIMIT = 32 * 1024 ** 2  # _EXACT_LIMIT（后台逐字核验缓存上限）。


def _submit_background(fn, *args):
    if not _capacity.acquire(blocking=False):
        return None
    try:
        future = _executor.submit(fn, *args)
        future.add_done_callback(lambda _future: _capacity.release())
        return future
    except Exception:
        _capacity.release()
        return None


def _exact_identity(scope, kind, value):
    """摘要分组后逐字核验；缓存淘汰只会让新资料保留全文。"""
    global _exact_bytes
    digest = hashlib.sha256((scope + '\0' + kind + '\0' + value).encode('utf-8')).hexdigest()
    size = len(value.encode('utf-8'))
    with _exact_lock:
        group = _exact_groups.get(digest, ())
        for original, key, _ in group:
            if original == value:
                _exact_groups.move_to_end(digest)
                return key
        key = digest + ':' + str(next(_exact_sequence))
        if size > _EXACT_LIMIT:
            return key
        while _exact_groups and (_exact_bytes + size > _EXACT_LIMIT or len(_exact_groups) >= 8192):
            _, expired = _exact_groups.popitem(last=False)
            _exact_bytes -= sum(item[2] for item in expired)
        current = _exact_groups.setdefault(digest, [])
        current.append((value, key, size)); _exact_bytes += size
        return key


@dataclass(frozen=True)
class PreparedBlock:
    """PreparedBlock（已准备块）：精确正文及原件定位；无模型可见的内部摘要。"""
    key: str
    value: str
    locator: str
    notice: str
    path: tuple = ()
    bytes: int = 0  # bytes（完整主体字节数）：不在拼装时重新编码计量。
    encoded: str = ''  # encoded（生产端完成的字段编码）。
    encoded_bytes: int = 0  # encoded_bytes（已编码字段字节数）。


@dataclass
class Material:
    """Material（资料所有者）：原件与后台任务；原件生命周期仍由生产者持有。"""
    identity: Any
    value: Any
    locator: str
    scope: str
    force: bool = False
    future: Any = None
    blocks: tuple[PreparedBlock, ...] | None = None
    segments: tuple[str, ...] = ()  # segments（后台准备的编码外壳）。
    segment_bytes: int = 0  # segment_bytes（外壳字节数）。


def _encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _prepare(value, locator, scope):
    """仅由后台执行器调用：按完整字段分块，不切段、不规范正文。"""
    blocks = []
    markers = []
    from copy import deepcopy
    rendered = deepcopy(value)

    def add(body, path, kind="text"):
        encoded = body if isinstance(body, str) else _encoded(body)
        if _PRUNED in encoded or "【内容复用】" in encoded:
            return
        kind = kind if isinstance(body, str) else 'json'
        key = _exact_identity(scope, kind, encoded)
        label = locator + ("中的" + '.'.join(map(str, path)) + "（正文）字段" if path else "中的正文")
        serialized = _encoded(body)
        blocks.append(PreparedBlock(key, encoded, label, NOTICE.format(locator=label), tuple(path), len(encoded.encode("utf-8")), serialized, len(serialized.encode('utf-8'))))
        marker = '\0context-reuse-' + uuid4().hex + '\0'
        markers.append(_encoded(marker))
        return marker

    def visit(item, path=()):
        if isinstance(item, dict):
            # 先保留外壳，再登记明确的资料正文/桌面列表。审批与执行状态不是正文。
            for name, body in item.items():
                if name in _BODY_FIELDS and isinstance(body, (str, list, dict)):
                    marker = add(body, (*path, name))
                    if marker is not None:
                        item[name] = marker
                elif name in {"result", "data", "facts"} and isinstance(body, dict):
                    visit(body, (*path, name))
        elif isinstance(item, str):
            return add(item, path)

    scalar = visit(rendered)
    if scalar is not None:
        rendered = scalar
    encoded = _encoded(rendered)
    segments, start = [], 0
    for marker in markers:
        at = encoded.index(marker, start)
        segments.append(encoded[start:at])
        start = at + len(marker)
    segments.append(encoded[start:])
    return tuple(blocks), tuple(segments), sum(len(piece.encode('utf-8')) for piece in segments)


class ContextReuse:
    """ContextReuse（单一接收上下文）：注册与选择增量处理，不扫描旧正文。"""
    def __init__(self, *, submit=None):
        self._submit = submit or _submit_background
        self.materials = {}
        self.active = {}
        self.pending = {}
        self.anchors = {}
        self.decisions = {}
        self.outputs = {}
        self.generation = None
        self.base = None  # base（后台一次发布的恢复全文索引）：前台只读取。
        self._prepared_tasks = WeakSet()
        self.stats = {"prepared_blocks": 0, "checked_blocks": 0, "references": 0}

    def prepare_block(self, identity, value, locator, *, scope="external", force=False):
        """prepare_block（登记后台准备）：最多64个未完成任务，过载原件照常可用。"""
        previous = self.materials.get(identity)
        if previous is not None:
            return previous
        material = Material(identity, value, locator, scope, force)
        self.materials[identity] = material
        self._collect()
        if len(self.pending) < 64:
            material.future = self._submit(_prepare, value, locator, scope)
            if material.future is not None:
                self.pending[identity] = material
        return material

    def _collect(self):
        # 仅检查有界待完成队列，不遍历历史或等待 Future（后台任务）。
        for identity, material in tuple(self.pending.items()):
            if not material.future.done():
                continue
            del self.pending[identity]
            try:
                material.blocks, material.segments, material.segment_bytes = material.future.result()
                if material.future not in self._prepared_tasks:
                    self._prepared_tasks.add(material.future)
                    self.stats["prepared_blocks"] += len(material.blocks)
            except Exception:
                material.blocks = ()
            if identity in self.active:
                self._index_full(material)

    def _index_full(self, material):
        if material.identity not in self.decisions:
            return
        decision = self.decisions.get(material.identity, {})
        for block in material.blocks or ():
            if block.path in decision:
                continue  # 短引导不能成为原件。
            self.anchors.setdefault(block.key, {})[material.identity] = block

    def publish_delta(self, *, added=(), removed=(), generation=None):
        """publish_delta（更新有效位置）：换代时只重建身份索引，不重算正文摘要。"""
        if generation is not None and generation != self.generation:
            self.generation = generation
            self.active.clear()
            self.anchors.clear()
            self.decisions.clear()
            self.outputs.clear()
            self.base = None
            for material in self.pending.values():
                material.future.cancel()
            self.materials.clear()
            self.pending.clear()
        for identity in removed:
            material = self.active.pop(identity, None)
            if material:
                for block in material.blocks or ():
                    self.anchors.get(block.key, {}).pop(identity, None)
            self.decisions.pop(identity, None)
        self._collect()
        for material in added:
            self.active[material.identity] = material

    def occurrence(self, identity, prepared, value):
        """occurrence（登记新的出现位置）：复用生产者任务，保留本次最新外壳。"""
        material = Material(identity, value, prepared.locator, prepared.scope, prepared.force,
                            prepared.future, prepared.blocks, prepared.segments, prepared.segment_bytes)
        self.materials[identity] = material
        if material.future is not None and material.blocks is None:
            self.pending[identity] = material
        return material

    def freeze_request(self, materials, *, saved=None):
        """freeze_request（冻结选择）：首次全文永久保持；仅新增位置参加判重。"""
        self._collect()
        result = []
        for material in materials:
            if material.identity in self.outputs:
                result.append(self.outputs[material.identity])
                continue
            self.active[material.identity] = material
            decision = self.decisions.get(material.identity)
            if decision is None:
                decision = {}
                persisted = (saved or {}).get(material.identity)
                for block in material.blocks or ():
                    self.stats["checked_blocks"] += 1
                    layers = (self, self.base) if self.base is not None else (self,)
                    anchor = next(((identity, candidate, layer) for layer in layers
                                   for identity, candidate in layer.anchors.get(block.key, {}).items()
                                   if identity != material.identity and identity in layer.active), None)
                    if anchor and not material.force:
                        identity, candidate, layer = anchor
                        if persisted is not None and persisted.get("mode") == "full":
                            continue
                        if len(candidate.notice.encode("utf-8")) < block.bytes:
                            label = layer.materials[identity].locator + ('中的' + '.'.join(map(str, candidate.path)) + '（正文）字段' if candidate.path else '中的正文')
                            decision[block.path] = {"anchor": identity, "text": NOTICE.format(locator=label)}
                            self.stats["references"] += 1
                self.decisions[material.identity] = decision
            value = material.value
            if decision:
                replacements = [_encoded(decision[block.path]['text']) if block.path in decision else block.encoded
                                for block in material.blocks]
                # 超过有界外壳上限时首发全文；从不在拼装中复制或重新编码大正文。
                size = material.segment_bytes + sum(len(replacements[index].encode('utf-8')) if block.path in decision else block.encoded_bytes
                                                    for index, block in enumerate(material.blocks))
                if size <= 16384:
                    pieces = []
                    for index, replacement in enumerate(replacements):
                        pieces.extend((material.segments[index], replacement))
                    pieces.append(material.segments[-1])
                    value = json.loads(''.join(pieces))
                else:
                    self.stats['references'] -= len(decision)
                    decision.clear()
            self._index_full(material)
            self.outputs[material.identity] = value
            result.append(value)
        return result

    def release(self, identities):
        """release（释放退出有效上下文的所有者）：不保留全局已读账本。"""
        self.publish_delta(removed=identities)
        for identity in identities:
            self.materials.pop(identity, None)
            self.pending.pop(identity, None)

    def force_full(self, material):
        """force_full（最终准入回退）：索引与实际完整输出保持一致。"""
        self.decisions[material.identity] = {}
        self.outputs[material.identity] = material.value
        self._index_full(material)

    def admit_full(self, material):
        """admit_full（恢复有效全文）：只登记原件身份，任务仍在旁路准备。"""
        self.active[material.identity] = material
        self.decisions[material.identity] = {}
        self._index_full(material)


def verified_image_identity(part, scope=''):
    """verified_image_identity（可信图片身份）：沿用生产者摘要，只组合有界版本字段。"""
    digest = part.get('content_sha256', part.get('sha256'))
    if not isinstance(digest, str) or len(digest) != 64 or any(char not in '0123456789abcdef' for char in digest):
        return None
    identity = (scope, digest, *(part.get(key) for key in ('mime_type', 'width', 'height', 'bytes', 'original_width',
            'original_height', 'image_variant', 'coordinate_space', 'detail')))
    try:
        hash(identity)
    except TypeError:
        return None
    return identity


def prepare_detached(identity, value, locator, *, scope, force=False):
    """prepare_detached（生产页旁路准备）：所有权只属于生产者缓存，未入账不占会话索引。"""
    return Material(identity, value, locator, scope, force, _submit_background(_prepare, value, locator, scope))


def submit_existing(builder, *args):
    """submit_existing（恢复索引旁路任务）：请求不等待，完成后整体只读发布。"""
    return _submit_background(builder, *args)


def valid_projection(value, epoch, through, sequence):
    """valid_projection（本地表示准入）：结构不可靠时始终完整装载。"""
    if not isinstance(value, dict) or value.get('epoch') != epoch:
        return {}
    anchors = value.get('anchors')
    if (not isinstance(anchors, (list, tuple)) or not anchors
            or not all(type(seq) is int and through < seq < sequence for seq in anchors)):
        return {}
    text, images = value.get('text'), value.get('images')
    if text is not None and (not isinstance(text, str) or len(text) > 16384):
        return {}
    if images is not None and (not isinstance(images, dict) or any(not isinstance(key, str) or not key.isdecimal()
            or not isinstance(text, str) or len(text) > 4096 for key, text in images.items())):
        return {}
    return value
