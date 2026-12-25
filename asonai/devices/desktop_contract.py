# 由 scripts/desktop_contract.py 生成，修改清单后用 --write 同步。
CUA_VERSION = 8  # 电脑操控协议版本
CUA_CAPABILITY = "desktop_cua_v8"  # 租约能力
CUA_OPERATIONS = frozenset(["desktop.execute"])  # 应用操作
NATIVE_DEVICE_OPERATIONS = frozenset(["desktop.execute", "cua.watch", "cua.visual", "tree", "readText", "readTable"])  # 需要原生租约的设备任务
