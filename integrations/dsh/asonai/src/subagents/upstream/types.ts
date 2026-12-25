/** 复用锁定宿主的公开接口，保持类型、错误身份与原生协议一致。 */
export * from '@deepseek-ai/dsh-subagent'

// 官方退役的结构化报告字段由项目本地子代理继续持有。
import type * as Host from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
export interface SubagentResult extends Host.SubagentResult { readonly structured?: unknown }
export interface SubagentActivationSpec extends Host.SubagentActivationSpec { readonly outputSchema?: ObjectJsonSchema }
export interface SubagentStartRequest extends Host.SubagentStartRequest { readonly outputSchema?: ObjectJsonSchema }
