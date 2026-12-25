/** ServiceIdentitySource（宿主业务身份来源）：只比较业务端点，不使用其他组件的采样版本。 */
export interface ServiceIdentitySource {
  instance_id: string // instance_id（应用启动身份）。
  remote_mode?: boolean // remote_mode（远程配对模式）。
  host_id?: string | null // host_id（服务端稳定编号）。
  endpoint_revision?: number // endpoint_revision（旧宿主的端点版本）。
  voice_api_url: string // voice_api_url（业务地址）。
  voice_ws_url: string // voice_ws_url（语音实时地址）。
  voice_endpoint_identity?: string // voice_endpoint_identity（已认证远端的完整任务身份）。
  endpoints?: Record<string, {
    url?: string; generation?: string | null; pid?: number | null; created_at?: number | null
  }> // endpoints（端点表）：url（地址）、generation（启动代次）、pid（进程编号）、created_at（启动时间）。
}

export function voiceEndpointIdentity(value: ServiceIdentitySource): string {
  if (value.remote_mode) return value.voice_endpoint_identity
    ?? JSON.stringify([value.host_id, value.endpoint_revision ?? null])
  const voice = value.endpoints?.voice
  return JSON.stringify([value.instance_id, value.voice_api_url, value.voice_ws_url,
    ...(voice ? [voice.generation ?? null, voice.pid ?? null, voice.created_at ?? null]
      : [value.endpoint_revision ?? null])])
}

/** applicationServiceScope（稳定业务范围）：同一端点的周期采样不会撤销在途操作。 */
export function applicationServiceScope(value: ServiceIdentitySource | null | undefined): string {
  return value ? JSON.stringify([value.remote_mode === true, value.host_id ?? '', voiceEndpointIdentity(value)]) : ''
}
