"""持续观察设置；工程采样和容量基线集中在模块内。"""
from dataclasses import dataclass


@dataclass(frozen=True)
class ScreenObservationConfig:
    enabled: bool = True  # enabled（内置观察能力可用，由模型按需启动采集）。
    model_strategy: str = "inherit"  # inherit（跟随）、dedicated（专用）、auto（仅允许列表内自动选择）。
    model_candidates: tuple[str, ...] = ()  # 观察模型，按用户选择的顺序尝试。
    reasoning_effort: str = "auto"  # 推理强度，自动优先低延迟。
    max_targets: int = 4  # 每个语音会话可增开的观察目标总上限。
    memory_window_seconds: int = 600  # memory_window_seconds（近期成品内存驻留秒数）。
    memory_limit_mib: int = 50  # memory_limit_mib（拼图及字幕内存上限，兆二进制字节）。
    archive_limit_mib: int = 1024  # archive_limit_mib（回合成品及外部副本总容量上限）。

    def __post_init__(self):
        if self.model_strategy not in ("inherit", "dedicated", "auto"):
            raise ValueError("观察模型选择方式无效")
        if self.reasoning_effort not in ("auto", "low", "medium", "high"):
            raise ValueError("观察推理强度无效")
        if (not isinstance(self.model_candidates, (list, tuple)) or len(self.model_candidates) > 2
                or any(x not in ("minimax", "deepseek") for x in self.model_candidates)
                or len(set(self.model_candidates)) != len(self.model_candidates)
                or self.model_strategy == "dedicated" and len(self.model_candidates) != 1
                or self.model_strategy == "auto" and not self.model_candidates):
            raise ValueError("请选择可用于观察的模型")
        object.__setattr__(self, "model_candidates", tuple(self.model_candidates))
        if type(self.enabled) is not bool:
            raise ValueError("持续屏幕观察开关必须是布尔值")
        for name, low, high in (("max_targets", 1, 8), ("memory_window_seconds", 0, 86400),
                                ("memory_limit_mib", 0, 1024), ("archive_limit_mib", 1, 65536)):
            value = getattr(self, name)
            if type(value) is not int or not low <= value <= high:
                raise ValueError(f"{name}（观察存储配置）须为{low}至{high}的整数")
        if self.memory_limit_mib > self.archive_limit_mib:
            raise ValueError("观察内存上限不能超过回合总容量")
