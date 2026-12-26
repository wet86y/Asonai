/** 周期观察引用只含元数据；真实ImageBlock（图片块）仅由请求适配器生成。 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Json } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import { publicObservation } from '../shared/region-parameters.js'

export const OBSERVATION_MARKER = 'ASONAI_SCREEN_OBSERVATION_REFERENCE\n'
export const OBSERVATION_PROVIDER = 'voice-observation-deepseek' // OBSERVATION_PROVIDER（语音专用官方附件路由）。

export function observationReference(content: Json): ContentBlock {
  return { type: 'text', text: OBSERVATION_MARKER + JSON.stringify(publicObservation(content)) }
}

export interface ObservationAsset {
  readonly short_id?: string // short_id（本批图片短号）。
  readonly asset_id: string // asset_id（周期图片标识）。
  readonly bytes: number // bytes（成品图片字节数）。
  readonly sha256: string // sha256（原件摘要）。
  readonly from: number // from（开始采集墙钟时间）。
  readonly to: number // to（结束采集墙钟时间）。
  readonly source_region?: Json // source_region（来源区域：名称、位置及检测方式）。
  readonly width?: number // width（交付图片实际宽度）。
  readonly height?: number // height（交付图片实际高度）。
  readonly original_width?: number // original_width（源图片宽度）。
  readonly original_height?: number // original_height（源图片高度）。
  readonly layout_version?: Json // layout_version（坐标映射版本）。
  readonly content_rect?: Json // content_rect（图片有效内容区）。
  readonly frames?: Json[] // frames（逐格采集时间、位置和来源区域）。
}
export interface ObservationReference {
  readonly cycle_id: string // cycle_id（运行周期）。
  readonly assets: readonly ObservationAsset[] // assets（已经封定的拼图）。
}

export function parseObservationReference(text: string): ObservationReference | undefined {
  if (!text.startsWith(OBSERVATION_MARKER)) return undefined
  const value = record(JSON.parse(text.slice(OBSERVATION_MARKER.length)))
  if (typeof value.cycle_id !== 'string' || !value.cycle_id || value.cycle_id.length > 128 || !Array.isArray(value.assets)) {
    throw new Error('周期观察引用无效')
  }
  const assets = value.assets.map(raw => {
    const row = record(publicObservation(raw))
    if (typeof row.asset_id !== 'string' || !row.asset_id || row.asset_id.length > 128
      || typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes <= 0 || row.bytes > 4 * 1024 ** 2
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256)
      || typeof row.from !== 'number' || !Number.isFinite(row.from)
      || typeof row.to !== 'number' || !Number.isFinite(row.to) || row.from > row.to) throw new Error('周期拼图元数据无效')
    const dimensions=Object.fromEntries(['width','height','original_width','original_height'].flatMap(key=>
      Number.isSafeInteger(row[key]) && Number(row[key])>0 ? [[key,Number(row[key])]] : []))
    return { asset_id: row.asset_id, ...(typeof row.short_id === 'string' ? {short_id:row.short_id} : {}), bytes: row.bytes, sha256: row.sha256, from: row.from, to: row.to, ...dimensions,
      ...(row.source_region ? { source_region: row.source_region as Json } : {}),
      ...(row.layout_version !== undefined ? {layout_version:row.layout_version as Json} : {}),
      ...(row.content_rect !== undefined ? {content_rect:row.content_rect as Json} : {}),
      ...(Array.isArray(row.frames) ? {frames:row.frames as Json[]} : {}) }
  })
  return { cycle_id: value.cycle_id, assets }
}
