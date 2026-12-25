"""Immutable device processing evidence shared by capture and voice decisions."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class AudioProcessingStatus:
    """Same-frame AEC/near-end evidence; wire validation belongs to the adapter."""

    state: str
    near_end_voice: bool | None
    protected_interruption_available: bool
    reverse_generation: int
    error: str | None = None

    @classmethod
    def unavailable(cls) -> "AudioProcessingStatus":
        return cls("unavailable", None, False, 0, "设备未提供前处理状态")

    def without_reverse_reference(self, current_generation: int) -> "AudioProcessingStatus":
        """保留有效采样，但隔离迟到播放参考产生的保护证据。"""
        return AudioProcessingStatus(
            self.state if self.state in {"error", "unavailable"} else "degraded",
            None,
            False,
            current_generation,
            self.error or "设备播放参考代次迟到，本帧无有效保护证据",
        )

    def to_wire(self) -> dict:
        return {
            "state": self.state,
            "near_end_voice": self.near_end_voice,
            "protected_interruption_available": self.protected_interruption_available,
            "reverse_generation": self.reverse_generation,
            "error": self.error,
        }
