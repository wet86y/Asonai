// 仅供旧版分类授权回归夹具使用。
export const AUTHORIZATION_CATEGORIES = ['window_control', 'process_control', 'file_write', 'elevated_run', 'administrator_access'] as const
export type AuthorizationCategory = typeof AUTHORIZATION_CATEGORIES[number]
export const CATEGORY_LABELS: Record<AuthorizationCategory, string> = {
  window_control: '窗口控制', process_control: '进程控制', file_write: '文件写入', elevated_run: '提权运行', administrator_access: '管理员权限',
}
