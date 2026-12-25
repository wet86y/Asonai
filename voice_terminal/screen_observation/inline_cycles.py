"""InlineCycles（周期内联租约）：只持有请求生命周期，不创建云文件。"""
from contextlib import contextmanager
from .archive import ObservationExpired


class InlineCycles:
    def __init__(self, scope):
        self.scope = scope
        self.active, self.retired, self.tasks = set(), set(), set()
        self.leases = {}

    def start_cycle(self, cycle_id):
        if not isinstance(cycle_id, str) or not cycle_id or len(cycle_id) > 128 or cycle_id in self.retired:
            raise ValueError("周期标识无效或已退役")
        self.active.add(cycle_id)

    @contextmanager
    def lease(self, cycle_id):
        if cycle_id not in self.active:
            raise ObservationExpired("观察周期已失效，不能建立新的附件引用")
        self.leases[cycle_id] = self.leases.get(cycle_id, 0) + 1
        try:
            yield
        finally:
            self.leases[cycle_id] -= 1
            if not self.leases[cycle_id]:
                self.leases.pop(cycle_id)

    def retire_cycle(self, cycle_id):
        self.active.discard(cycle_id)
        self.retired.add(cycle_id)

    async def flush(self):
        """内联附件无上传、删除或落盘工作；租约由请求作用域释放。"""
        return None
