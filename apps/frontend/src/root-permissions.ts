/** RootPermissions（根权限）：只接受有绑定身份的 DSH 权威快照。 */
import type { RootPermissions } from './types'
import { isRecord } from './record'

export function readRootPermissions(value: unknown): RootPermissions | null {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'dsh_session_id,epoch,preset,revision,voice_session_id'
    || typeof value.voice_session_id !== 'string' || !value.voice_session_id || value.voice_session_id.length > 160
    || typeof value.dsh_session_id !== 'string' || !value.dsh_session_id || value.dsh_session_id.length > 160
    || typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 1
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || (value.preset !== 'workspace-write' && value.preset !== 'danger-full-access')) return null
  return { voice_session_id: value.voice_session_id, dsh_session_id: value.dsh_session_id, epoch: value.epoch, revision: value.revision, preset: value.preset }
}
export function rootPermissionScope(value: RootPermissions | null | undefined): string {
  return value ? JSON.stringify([value.voice_session_id, value.dsh_session_id, value.epoch]) : ''
}
export function validRootPermissionRequest(value: unknown): value is RootPermissionsRequest {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'dsh_session_id,epoch,expected_revision,preset,request_id,voice_session_id'
    || typeof value.request_id !== 'string' || !value.request_id || value.request_id.length > 160) return false
  return readRootPermissions({ voice_session_id: value.voice_session_id, dsh_session_id: value.dsh_session_id, epoch: value.epoch, revision: value.expected_revision, preset: value.preset }) !== null
}
export type RootPermissionsRequest = Omit<RootPermissions, 'revision'> & { expected_revision: number; request_id: string } // 预期权限修订与幂等请求编号。
