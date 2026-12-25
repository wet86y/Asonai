/** 程序调用授权记录。身份只由宿主执行上下文登记，脚本不能构造。 */
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

const checks = new Map<ToolExecution["token"], () => boolean>()

/** registerProgramAuthority（登记程序内调用准入），派发时复核原父调用、根绑定和撤销状态。 */
export function registerProgramAuthority(exec: ToolExecution, valid: () => boolean): void {
  checks.set(exec.token, valid)
}

/** programAuthority（取得宿主登记的动态校验）。 */
export function programAuthority(exec: ToolExecution): (() => boolean) | undefined {
  return checks.get(exec.token)
}

/** 清理已结算程序的准入记录。 */
export function clearProgramAuthority(exec: ToolExecution) { checks.delete(exec.token) }


/** 首批根代理私有电脑绑定名称。由设备组件提供定义，根预设决定装配。 */
const computerBindingNames = new Set(['cua','device_permission','device_task_query'])
export function isComputerBinding(name: string) { return computerBindingNames.has(name) }
