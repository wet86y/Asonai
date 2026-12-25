/** Request view（冻结消息身份）：仅比较不可变消息对象，不编码/散列历史正文。 */
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
const arrays = new WeakMap<object, number>()
const sessions = new WeakMap<object, Map<string, number>>()
let sequence = 0
export function requestViewId(messages: GenerateOptions['messages']): number {
  const known = arrays.get(messages)
  if (known !== undefined) return known
  const id = ++sequence
  arrays.set(messages, id)
  return id
}
export function inheritRequestView(original: GenerateOptions['messages'], projected: GenerateOptions['messages']): void {
  arrays.set(projected, requestViewId(original))
}
/** 同一宿主步骤的重试会重建数组；使用宿主可信的步骤边界，不遍历正文。 */
export function bindRequestView(options: GenerateOptions, session: object, step: number | null, generation: number): void {
  if (step === null || options.purpose !== undefined) return
  let views = sessions.get(session)
  if (!views) sessions.set(session, views = new Map())
  const key = JSON.stringify([step, generation, options.provider, options.model, options.reasoningEffort])
  let id = views.get(key)
  if (id === undefined) { id = requestViewId(options.messages); views.set(key, id) }
  arrays.set(options.messages, id)
  while (views.size > 16) views.delete(views.keys().next().value!)
}
