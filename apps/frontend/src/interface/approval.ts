import type { WorkbenchModel } from './workbench'

export type ApprovalDecision = 'allowed-once' | 'allowed-until-silence' | 'rejected'
export const approvalCategories: Record<string, string> = {window_control: '窗口控制', process_control: '进程控制', file_write: '文件写入', elevated_run: '提权运行', administrator_access: '管理员权限'}

/** 连续授权覆盖的实际操作范围，审批按钮与已授权列表共用。 */
export const approvalScope: Record<string, string> = {
  window_control: '包含后台输入、真实系统键鼠、应用激活和窗口操作',
  process_control: '包含启动应用、打开新实例、终止或强制终止进程',
  file_write: '包含文件变更和剪贴板替换，系统粘贴还需获得输入授权',
  administrator_access: '仅按需提升目标设备的电脑控制，仍需在目标电脑确认系统授权',
  elevated_run: '包含扩大命令执行范围、访问额外目录和沙箱扩权',
}

export interface ApprovalPrompt {
  approvalId: string
  kind?: 'root_proposal' // kind（动作询问）；省略时为工具权限审批。
  runSeq: number
  text: string
  category?: string | undefined
  deviceId?: string | undefined
}

export function pendingApprovals(trace: WorkbenchModel['shadow']['trace']): ApprovalPrompt[] {
  return trace.flatMap(item => item.kind === 'root_proposal' && item.approvalPending && item.approvalId && item.runSeq !== undefined
    ? [{ approvalId: item.approvalId, runSeq: item.runSeq, text: item.text ?? '', category: item.category, deviceId: item.deviceId,
         ...(item.kind ? { kind: item.kind } : {}) }]
    : [])
}
