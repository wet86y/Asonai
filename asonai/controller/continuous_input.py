"""Bind continuous microphone sources to the existing per-turn ASR callbacks."""
from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from uuid import uuid4

from ..asr.protocol import AudioChunk


class ContinuousInputMixin:
    def _continuous_capture_available(self) -> bool:
        direct = getattr(getattr(self, "capture", None), "continuous_asr", False)
        relay = getattr(self, "text_wake", None) and isinstance(getattr(self.asr, "url", None), str)
        return bool((direct or relay)
                    and callable(getattr(getattr(self, "asr", None), "send_stream", None))
                    and getattr(self.asr, "continuous_stream", True) is not False)

    def _grant_asr_stream(self, start_sample: int | None = None) -> None:
        if not self._continuous_capture_available() or getattr(self, "_asr_stream", None):
            return
        stream = {"stream_id": uuid4().hex, "token": uuid4().hex}
        self._asr_stream = stream
        self._asr_prime_start = None
        self._asr_barge_start = self._asr_barge_id = None
        self._asr_result_backlog = deque()
        self._asr_results_task = None
        self._asr_observed_through = -1
        update_url = getattr(self.capture, "set_asr_worker_url", None)
        worker_url = getattr(self.asr, "url", None)
        if callable(update_url) and isinstance(worker_url, str):
            update_url(worker_url)
        if getattr(self.capture, "continuous_asr", False):
            self.capture.set_asr_owner(stream["stream_id"], stream["token"], start_sample)
        else:
            from ..asr.source_stream import AsyncAsrSource

            def failed(stream_id, message):
                if getattr(self, "_asr_stream", None) is stream:
                    self._track(asyncio.create_task(self._on_asr_result({
                        "type": "error", "stream_id": stream_id, "code": "ASR_STREAM_DISCONNECTED",
                        "message": message})))

            self._relay = AsyncAsrSource(worker_url, on_error=failed)
            self._relay.set_owner(stream["stream_id"], stream["token"], start_sample)
        if getattr(self, "transcript_store", None) is not None or getattr(self, "text_wake", None):
            from ..session.transcripts import SourceTranscript
            self._source_text = SourceTranscript(stream["stream_id"], self.conversation.conversation_id)
            self._queue_asr({"type": "stream.observe", **stream})

    def _observe_transcript_frame(self, frame, playing, speech):
        source = getattr(self, "_source_text", None)
        if source is not None:
            captured = time.time() - (time.monotonic() - frame.captured_at)
            source.observe(frame.start_sample, frame.end_sample, int(captured * 1000),
                           playback=playing, near=speech)
            if source.pending:
                self._flush_source_text(source)

    def _flush_source_text(self, source):
        if not getattr(getattr(self, "state", None), "assistant_enabled", True):
            return
        waiting = getattr(self, "text_wake", None) and self.state.silenced
        floor = getattr(self, "_wake_floor", 0) if waiting else 0
        split = set()

        def overlaps(start, end):
            return [(max(s.start, start), min(s.end or end, end)) for s in self._wake_spans.values()
                    if s.start < end and (s.end is None or s.end > start)]

        def isolate(row, start, end, store):
            generation = self._activation_generation
            if not waiting:
                source.slices.append((row, start, end, store, generation))
                return
            left = max(floor, start)
            ranges = overlaps(left, end) if end > left else []
            if store and (start < floor or len(ranges) > 1):
                # 整个近端片段供回查，跨静默或跨人声的文字不能直接触发。
                source.slices.append((row, start, end, True, None))
                store = False
            if not store:
                split.add(row)
            if left < end:
                for a, b in ranges if len(ranges) > 1 else [(left, end)]:
                    source.slices.append((row, a, b, store, generation))

        rows = source.drain(floor=floor, isolate=isolate)
        if waiting:
            if len(self._wake_spans) > 1:
                for row in rows:
                    if row in split:
                        continue
                    if len(overlaps(row.start_sample, row.end_sample)) > 1:
                        isolate(row, row.start_sample, row.end_sample, False)
            self.observe_wake_rows(row for row in rows if row not in split)
        self._write_transcripts(source, rows)
        self._next_transcript_slice(source)

    def _next_transcript_slice(self, source):
        # 使用识别进程现有采样历史。仅一条后台认领，不占用业务轮次，不重送音频。
        if source.reading or not source.slices or not self._asr_stream:
            return
        row, start, end, store, generation = source.slices.popleft()
        claim = {**self._asr_stream, "turn_id": "slice-" + uuid4().hex,
                 "generation": generation if generation is not None else 0}
        source.reading = (claim, row, start, end, store)
        self._queue_asr({"type": "stream.claim", **claim, "start_sample": start})
        self._queue_asr({"type": "stream.finalize", **claim, "end_sample": end, "padding_samples": 3200})

    def _consume_transcript_slice(self, message):
        source = getattr(self, "_source_text", None)
        if not source or not source.reading:
            return False
        claim, row, start, end, store = source.reading
        if message.get("turn_id") != claim["turn_id"] or message.get("stream_id") != source.source:
            return False
        if message.get("type") in {"asr.final", "error"}:
            source.reading = None
            self._queue_asr({"type": "stream.release", **claim})
            text = message.get("text")
            if text and self.state.assistant_enabled:
                from ..session.transcripts import Transcript
                segment = Transcript(row.source, start, end, row.captured_ms + (start - row.start_sample)//16, text)
                if store:
                    self._write_transcripts(source, [segment])
                if self.state.silenced and claim["generation"] == self._activation_generation:
                    self.observe_wake_rows([segment])
            self._next_transcript_slice(source)
        return True

    def _write_transcripts(self, source, rows):
        if not rows:
            return
        store = getattr(self, "transcript_store", None)
        if store is None:
            return

        async def write():
            from ..session.transcripts import TranscriptOwnershipError
            try:
                await asyncio.to_thread(store.append, source.session, rows, report_mismatch=True)
            except TranscriptOwnershipError:
                if self.transcript_store is store and source.session == self.conversation.conversation_id:
                    store.conflict = True
                    self.transcript_store = None
            except Exception:
                logging.getLogger(__name__).exception("现场转写写入失败")

        self._track(asyncio.create_task(write(), name="transcript-write"))

    def _revoke_asr_stream(self) -> None:
        if getattr(self, "text_wake", None):
            self.reset_admission()
        self._source_text = None
        stream, self._asr_stream = getattr(self, "_asr_stream", None), None
        self._asr_prime_start = None
        self._asr_barge_start = self._asr_barge_id = None
        self._asr_result_backlog = deque()
        task, self._asr_results_task = getattr(self, "_asr_results_task", None), None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
        if stream is not None:
            self._queue_asr({"type": "stream.stop", **stream})
            relay = getattr(self, "_relay", None)
            if relay is None:
                self.capture.set_asr_owner(None, None)
            else:
                self._relay = None
                relay.set_owner(None, None)
                self._track(asyncio.create_task(relay.close()))

    def _prime_asr_stream(self, start_sample: int) -> None:
        stream = getattr(self, "_asr_stream", None)
        if stream is None or start_sample == getattr(self, "_asr_prime_start", None):
            return
        self._asr_prime_start = start_sample
        self._queue_asr({"type": "stream.prime", **stream, "start_sample": start_sample})

    def _claim_asr_stream(self, sub_id: str, start_sample: int) -> bool:
        stream = getattr(self, "_asr_stream", None)
        if stream is None:
            return False
        protected_start = getattr(self, "_asr_barge_start", None)
        if protected_start is not None:
            start_sample = max(start_sample, protected_start)
            self._asr_barge_start = self._asr_barge_id = None
        claims = getattr(self, "_asr_claims", None)
        if claims is None:
            claims = self._asr_claims = {}
        claims[sub_id] = {**stream, "generation": self.workspace.generation,
                          "start_sample": start_sample}
        self._sub_origins[sub_id] = start_sample
        self._queue_asr({"type": "stream.claim", **claims[sub_id], "turn_id": sub_id})
        return True

    def _prime_barge_asr(self, decision, frame) -> None:
        if getattr(self, "_asr_stream", None) is None:
            return
        if not decision.candidate:
            self._asr_barge_start = self._asr_barge_id = None
            return
        candidate = getattr(self.barge_in_gate, "candidate_id", None)
        if (getattr(self, "_asr_barge_start", None) is not None
                and getattr(self, "_asr_barge_id", None) == candidate):
            return
        self._asr_barge_id = candidate  # 识别预读起点只属于当前打断候选。
        start = frame.start_sample
        evidence = frame.audio_processing
        if evidence is not None:
            for previous in reversed(self._recent):
                status = previous.audio_processing
                if (status is None or status.state.lower() not in {"ready", "recovered"}
                        or status.near_end_voice is not True
                        or not status.protected_interruption_available
                        or status.reverse_generation != evidence.reverse_generation
                        or previous.processing_identity != frame.processing_identity):
                    break
                start = previous.start_sample
        vad_start = self._speech_start_sample
        self._asr_barge_start = max(start, vad_start if vad_start is not None else start)
        self._prime_asr_stream(self._asr_barge_start)

    def _continuous_asr_command(self, item):
        """Translate legacy final/release calls without sending captured audio twice."""
        sub_id = getattr(item, "turn_id", item if isinstance(item, str) else None)
        claims = getattr(self, "_asr_claims", {})
        claim = claims.get(sub_id)
        if claim is None:
            return item
        identity = {"stream_id": claim["stream_id"], "token": claim["token"],
                    "turn_id": sub_id}
        if isinstance(item, str):
            claims.pop(sub_id)
            return {"type": "stream.release", **identity}
        if isinstance(item, AudioChunk):
            if not item.is_final:
                return None
            frame = self._last_frame
            end = frame.end_sample if frame is not None else claim["start_sample"]
            if getattr(self.workspace, "wake_end", None) and self.workspace.wake_seed[0] == sub_id:
                end = max(claim["start_sample"], self.workspace.wake_end)
            boundary = getattr(self, "_shortcut_end", None)
            if boundary and boundary[0] == sub_id:
                end = boundary[1]
                self._shortcut_end = None
            # The final source frame already includes the normal VAD trailing silence.
            # A hard closure during speech belongs at its current capture edge.
            return {"type": "stream.finalize", **identity,
                    "generation": claim["generation"], "end_sample": end}
        return item

    def _continuous_result_matches(self, message) -> bool:
        if "stream_id" not in message:
            return True
        claim = getattr(self, "_asr_claims", {}).get(message.get("turn_id"))
        return bool(claim is not None and claim["stream_id"] == message["stream_id"]
                    and claim["generation"] == message.get("generation"))

    def _release_observed_asr_results(self, frame) -> None:
        self._asr_observed_through = max(getattr(self, "_asr_observed_through", -1), frame.end_sample)
        self._schedule_asr_results()

    def _schedule_asr_results(self) -> None:
        task = getattr(self, "_asr_results_task", None)
        if not self._asr_result_backlog or (task is not None and not task.done()):
            return
        first = self._asr_result_backlog[0]
        if (self._continuous_result_matches(first)
                and (first["type"] != "asr.partial" or self._active_input)
                and first["end_sample"] > self._asr_observed_through):
            return
        self._asr_results_task = asyncio.create_task(self._deliver_asr_results(), name="continuous-asr-results")
        self._track(self._asr_results_task)

    async def _deliver_asr_results(self) -> None:
        workspace = None
        token = None
        try:
            while self._asr_result_backlog:
                message = self._asr_result_backlog[0]
                if (not self._continuous_result_matches(message)
                        or (message["type"] == "asr.partial" and not self._active_input)):
                    self._asr_result_backlog.popleft()
                    continue
                if message["end_sample"] > self._asr_observed_through:
                    return
                self._asr_result_backlog.popleft()
                workspace = self.workspace
                token = workspace.token if workspace is not None else None
                await self._apply_asr_result(message)
        except Exception as exc:
            if workspace is not None and self.workspace is workspace and workspace.token == token:
                await self._cancel_turn(reason="failed", record=False)
            await self._error("ASR_RESULT_FAILED", str(exc), recoverable=True,
                              turn_id=workspace.turn_id if workspace is not None else None)
        finally:
            if self._asr_results_task is asyncio.current_task():
                self._asr_results_task = None
