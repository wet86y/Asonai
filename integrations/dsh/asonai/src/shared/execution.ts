/** 设备执行作用域。 */
export interface ExecutionWorkspace {
  workspace_id: string; path: string; default: boolean; scope_id: string; temporary_path: string
  // directories（本设备附加目录），path（绝对路径），scope_id（物理身份）。
  directories?: { path: string; scope_id: string }[]
}
export const HOST_PRINCIPAL_PREFIX = 'execution-host:' // 独立执行主机专用授权身份前缀。
export interface ExecutionDevice {
  host_id?: string // host_id（独立计算主机编号，不能用于桌面或语音媒体）。
  display_name?: string // display_name（登记的主机显示名）。
  device_id: string; connected: boolean; connection_generation: number; executor_generation: number
  capabilities: string[]; workspaces: ExecutionWorkspace[]
}
export interface ExecutionTarget extends ExecutionWorkspace {
  host_id?: string // host_id（明确登记的独立计算主机编号）。
  display_name?: string // display_name（审批显示的主机名称）。
  server: boolean // server（是否在服务端执行）。
  core_session_id: string // core_session_id（提交时固定的核心运行编号）。
  cwd: string
  cwd_scope_id?: string
  device_id: string; connected: boolean; connection_generation: number; executor_generation: number
  capabilities: string[]
}
