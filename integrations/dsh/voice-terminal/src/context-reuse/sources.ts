/** Sources（可信读取来源）：只处理有界参数，正文准备由异步内核承担。 */
import { record } from '../shared/json-record.js'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
/** 仅在已校验的观察工具结果中读取 retention（材料保留方式）。 */
export function observationRetention(text: string): 'session' | 'batch' | undefined {
  if (!text.startsWith('{')) return undefined
  try {
    const value = record(JSON.parse(text))
    return value.retention === 'session' || value.retention === 'batch' ? value.retention : undefined
  } catch { return undefined }
}
export interface ReadContextMetadata {
  version: 2 // version（生产者来源契约版本）。
  tool: string // tool（原始读取工具）。
  resource: string // resource（资料范围）。
  force: boolean // force（强制完整装载）。
  text: boolean // text（正文可以精确复用）。
}
export function isReadContextTool(name: string): boolean {
  return ['research_cards', 'device_materials', 'device_file', 'read', 'read_image', 'device_observe', 'device_observation_read',
    'list', 'glob', 'grep', 'read_interaction_originals', 'recall_observation'].includes(name)
}
export function readContextMetadata(name: string, args: unknown, content?: readonly ContentBlock[]): ReadContextMetadata | undefined {
  const values = record(args)
  if (name === 'recall_observation') {
    if (typeof values.at !== 'string' || !values.at || values.start || values.end || values.material && values.material !== 'images'
      || !content?.some(block => block.type === 'text' && observationRetention(block.text) === 'session')) return
    return { version: 2, tool: name, resource: JSON.stringify({ task_id: values.task_id, at: values.at }), force: false, text: false }
  } else if (name === 'research_cards' || name === 'device_materials') {
    if (values.action !== 'read') return
  } else if (name==='device_file') {
    if (values.action !== 'list') return
  } else if (!['read', 'read_image', 'device_observe', 'device_observation_read', 'list', 'glob', 'grep', 'read_interaction_originals'].includes(name)) return
  const resource = Object.fromEntries(['source', 'device_id', 'file_path', 'path', 'id', 'section', 'offset', 'limit', 'cursor', 'target', 'kind', 'original',
    'mode','monitor_id','region','inspect','show_diff','app','title','foreground','include_actions']
    .filter(key => values[key] !== undefined).map(key => [key, values[key]]))
  return { version: 2, tool: name, resource: JSON.stringify(resource), force: values.force_reload === true,
    text: name !== 'read_image' && name !== 'device_observation_read' }
}
