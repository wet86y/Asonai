/** 统一交互适配器。仅保存可序列化的关联信息，不持有执行实例。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Json } from '../shared/protocol.js'

/** 交互层所需的根会话只读视图。 */
export interface DispatchBinding {
  readonly handle: {agent:Agent} | undefined // 当前根句柄
  readonly state: string // 绑定状态
  readonly stepOwner?: {execution:string;sequence:number} | undefined // 当前执行与步骤
  readonly executionId?: string | undefined // 根执行范围
  readonly activationId?: string | undefined // 兼容早期运行
  readonly audioAvailable?: boolean // 是否有程序音通道
  readonly rootMaterials?: {publish(id:string,version:string,value:Json):void} | undefined // 随步提供关联信息
  readonly checklists?: {
    progressSummary(id: string, run: string): { revision: number; state: string; summary: string } | undefined
  } | undefined // 子任务最新进度摘要，只读取匹配运行编号的版本、状态和摘要。
}

export type Row = Record<string, unknown>
export type Kind = 'delegate' | 'fork' | 'observer' | 'presearch' | 'research'
export type Action = 'create' | 'guide' | 'query' | 'interrupt' | 'resume' | 'stop'
export interface Command {
  id: string // 指令编号，同次重送不变
  action: Action // 操作
  message: string // 正文
  options: Row // 专业配置
  materials: string[] // 资料编号或文件路径
}
export interface Task {
  id: string // 逻辑任务短编号
  type: Kind // 类型
  name: string // 展示标题
  status: string // 当前状态
  agent?: string // 实际子会话编号
  data: Row // 适配器自行维护的可序列化数据
}
export interface DispatchContext {
  root: Agent // 根代理
  binding: DispatchBinding // 当前语音绑定
  exec: ToolRunContext // 原调用上下文
  tasks: Task[] // 当前范围内的任务
  call(name: string, args: Row, suffix?: string): Promise<Row> // 原入口，分项调用传不同后缀
  save(): void // 保存当前关联
}
export interface Outcome extends Row {
  pending?: boolean // 未投递，可在现有事件上重试
  error?: string // 失败原因
}
export type Adapter = (ctx: DispatchContext, task: Task, command: Command) => Promise<Outcome>
