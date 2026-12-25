/** Context reuse（上下文复用）：仅传递原件身份及就绪投影，不引入模型协议字段。 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
export interface BlockSource {
  scope: string // scope（资料语义范围）：与会话索引独立，不混合不同权限/读取范围。
  text: boolean // text（正文可复用）：图片可独立复用。
  force?: boolean // force（本次强制完整）。
  images?: Record<string, string> // images（生产者验证的图片版本身份）。
  imageSemantic?: string // imageSemantic（生产者验证的裁剪、窗口与坐标语义）。
  paths?: string[][] // paths（生产者声明的独立正文块路径）：未知结构不猜字段。
  prefix?: string // prefix（生产者生成的资料标签）：正文编码外壳的一部分。
}
export interface PreparedSlot {
  key: string // key（完整精确内容摘要）。
  bytes: number // bytes（原始正文字节数）。
  notice: string // notice（指向本块完整原件的确定性引导）。
  original: string // original（已编码字段片段）：拼接时不重新编码正文。
  encodedBytes: number // encodedBytes（准备好的字段编码字节数）。
}
export interface PreparedPart {
  index: number // index（原始内容块位置）。
  slots: PreparedSlot[] // slots（完整正文或图片槽）。
  segments?: string[] // segments（结构化正文的已编码外壳片段）。
  segmentBytes?: number // segmentBytes（编码外壳字节数）：先判断上限再拼接。
}
export interface PreparedMaterial { parts: PreparedPart[] }
export interface BlockOwner {
  id: string // id（本上下文中的稳定出现位置）。
  content: readonly ContentBlock[] // content（不可变完整原件）。
  source: BlockSource // source（生产者声明的读取语义）。
  ready?: PreparedMaterial // ready（后台已经完成的块描述）。
  onReady?: () => void // onReady（旁路发布回调）：不在拼装里扫描待完成历史。
}
export interface BlockDecision {
  version: 1 // version（表示契约版本）。
  replacements: Array<{ part: number; slot: number; anchor: string; anchorPart?: number | undefined; anchorSlot?: number | undefined; text: string }> // replacements（首次采用的引用与完整原件位置）。
  patches?: Array<{ part: number; text: string }> | undefined // patches（有界已发表示）：冷恢复无需现场重新编码。
}
