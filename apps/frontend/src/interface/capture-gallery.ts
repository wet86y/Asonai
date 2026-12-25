import type { InjectionKey } from 'vue'
import type { ImageAttachment } from '../types'

/** imageKey（图片身份）：同名附件在不同会话中分别持有。 */
export const imageKey = (image: ImageAttachment) => `${image.conversation_id}\u0000${image.attachment_id}`
/** imageLabel（图片名称）：沿用截图种类的中文说明。 */
export const imageLabel = (image: ImageAttachment) => image.role === 'global' ? '全局画面' : image.role === 'window' ? '窗口原图' : '局部区域'
/** captureGalleryKey（会话图库入口）：工作台统一持有查看器，缩略图仅负责打开。 */
export const captureGalleryKey: InjectionKey<(image: ImageAttachment) => void> = Symbol('capture-gallery')
