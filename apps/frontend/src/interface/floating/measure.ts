import { DISPLAY_BOUNDS, type DisplayDocument } from './floating-display'
export function chooseFont(element: HTMLElement, document: DisplayDocument) {
  for (const pixels of [18, 16, 14]) {
    element.style.setProperty('--display-selected-font', pixels + 'px')
    if (element.getBoundingClientRect().height > DISPLAY_BOUNDS.height || element.scrollWidth > DISPLAY_BOUNDS.width) continue
    let lines = 0
    for (const line of element.querySelectorAll('.floating-display-line')) {
      const height = Number.parseFloat(getComputedStyle(line).lineHeight)
      lines += Math.max(1, Math.round(line.getBoundingClientRect().height / height))
    }
    if (lines <= document.lineLimit) return pixels
  }
  throw new Error('在紧凑展示框内排不下，请缩短正文或图注。')
}

export async function decodeImage(image: HTMLImageElement, signal: AbortSignal) {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let interrupt: (() => void) | undefined
  try {
    await Promise.race([
      image.decode(),
      new Promise<never>((_, reject) => {
        interrupt = () => reject(new Error('本次图片加载已取消。'))
        signal.addEventListener('abort', interrupt, { once: true })
        timeout = setTimeout(() => reject(new Error('图片加载超时。')), 3000)
      }),
    ])
  } catch (error) {
    if (error instanceof Error && error.message === '图片加载超时。') throw error
    throw new Error('图片加载失败，请检查图片地址。')
  } finally {
    clearTimeout(timeout)
    if (interrupt) signal.removeEventListener('abort', interrupt)
  }
}
