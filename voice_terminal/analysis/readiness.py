"""SmartTurn（语音结束判断）的模型加载与真实预热门禁。"""
from collections.abc import Mapping


def endpoint_ready(health) -> bool:
    """endpoint_ready（端点已就绪）：不把接口存活或仅加载成功当作可以推理。"""
    lane = health.get("endpoint") if isinstance(health, Mapping) else None
    return (isinstance(lane, Mapping) and lane.get("status") == "READY"
            and lane.get("model_loaded") is True and lane.get("model_warmed") is True)
