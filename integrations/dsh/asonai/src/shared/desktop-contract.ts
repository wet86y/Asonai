// 由 scripts/desktop_contract.py 生成，修改清单后用 --write 同步。
export const nativeCapability = 'desktop_cua_v8' // 租约能力
export const rootDeviceTools = ["execution_context", "device_materials", "screen_companion", "record_observation_point", "device_application", "device_control", "device_clipboard", "device_process", "device_audio", "device_notify", "device_permission", "recall_observation"] as const // 根业务入口
export const deviceQueries: ReadonlySet<string> = new Set(["device_observe", "device_observation_read", "device_file", "device_task_query"]) // 委派只读查询
export const observerTools = {"observation_capture": "observation_capture", "recall_observation": "recall_observation"} as const // 受托观察入口
