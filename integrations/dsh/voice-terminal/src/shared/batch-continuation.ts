/** 识别真实作业的未结算回执，供原件投影与资源顺序管理使用。 */
import { record } from './json-record.js'

export function pendingReceipt(value: unknown): boolean {
  const data = record(value)
  return typeof data.job_id === 'string' && ['waiting_approval', 'running', 'stopping'].includes(String(data.status))
    || typeof data.jobId === 'string' && (data.kind === 'background' || data.kind === 'promoted')
}
