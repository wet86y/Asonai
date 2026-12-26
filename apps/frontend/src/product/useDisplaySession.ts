import { nextTick, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import { chooseFont, decodeImage } from '../interface/floating/measure'
import { acquireImageLease } from '../interface/image-channel'
import { parseFloatingDisplay, resolveFloatingImage, setDisplayFocus, startDisplayClock,
  type DisplayClock, type DisplayDocument, type FloatingDisplayDelivery, type FloatingDisplayReceipt, type ProjectedCard } from '../interface/floating/floating-display'

// 主窗口持有计时和回执，界面切换只替换呈现位置。
export function useDisplaySession(surface: Ref<string>, report: (receipt: FloatingDisplayReceipt) => unknown,
  readLocal?: (source: NonNullable<FloatingDisplayDelivery['local_image']>) => Promise<ArrayBuffer>) {
  const card = shallowRef<ProjectedCard | null>(null)
  const candidate = shallowRef<DisplayDocument | null>(null)
  const measure = ref<HTMLElement>()
  const generation = ref(1)
  let last = 0
  let visible = false
  let clock: DisplayClock | undefined
  let observationDeadline: number | undefined // observationDeadline（观察卡原到期时刻）。
  let pending: AbortController | undefined
  let releaseCard: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let confirmation: ReturnType<typeof setTimeout> | undefined
  function receipt(delivery:number, status:FloatingDisplayReceipt['status'], reason:string|null=null) {
    report({generation:generation.value,delivery,status,reason})
  }
  function clear() {
    clearTimeout(timer)
    clearTimeout(confirmation)
    clock = undefined
    observationDeadline = undefined
    card.value = null
    releaseCard?.()
    releaseCard = undefined
    visible = false
  }
  function reset() {
    pending?.abort()
    candidate.value = null
    last = 0
    generation.value++
    clear()
  }
  function schedule() {
    clearTimeout(timer)
    const item = card.value
    if (!clock || !item) return
    const remaining = Math.max(0,Math.min(clock.deadline,observationDeadline ?? Infinity)-performance.now())
    card.value = {...item, focused:clock.focused, until:Date.now()+remaining}
    if (!clock.focused || observationDeadline !== undefined) timer = setTimeout(() => {
      if (item.id !== card.value?.id) return
      clear()
      receipt(item.id,'expired')
    },remaining)
  }
  function event(id:number, state:string) {
    if (card.value?.id !== id || !clock || surface.value === 'settings') return
    if (state === 'visible') {
      clearTimeout(confirmation)
      if (!visible) { visible = true; receipt(id,'visible') }
    } else if (state === 'failed' || state === 'closed') {
      if (visible && state === 'failed') return
      if (!visible) receipt(id,'rejected','展示窗口未完成渲染。')
      else receipt(id,'expired')
      clear()
    } else if (state === 'enter' || state === 'leave') {
      clock = setDisplayFocus(clock,state === 'enter',performance.now())
      schedule()
    }
  }
  watch([surface, () => card.value?.id], ([where,id],previous) => {
    clearTimeout(confirmation)
    if (!id || !clock) return
    if (previous[0] !== where && clock.focused) {
      clock = {...clock,focused:false}
      schedule()
    }
    if (!visible && where !== 'settings') confirmation = setTimeout(() => event(id,'failed'),4000)
  })
  async function receive(value:FloatingDisplayDelivery) {
    const {delivery:id,content,duration_seconds:seconds} = value
    if (value.generation !== generation.value || id <= last) return
    last = id
    pending?.abort()
    candidate.value = null
    if (content === null || seconds === null) { clear(); receipt(id,'cleared'); return }
    const controller = pending = new AbortController()
    const start = performance.now()
    const hidden = surface.value === 'settings'
    let release: (() => void) | undefined
    try {
      if (value.image_error) throw new Error(value.image_error)
      const managed = value.image || value.local_image
      const document = parseFloatingDisplay(content, managed ? () => '' : resolveFloatingImage)
      if (managed) {
        const picture = document.blocks.find(block => block.kind === 'image')
        if (!picture) throw new Error('缺少展示图片位置。')
        if (value.local_image) {
          if (!readLocal) throw new Error('当前客户端不支持本机展示图片。')
          const data = await readLocal(value.local_image)
          if (controller.signal.aborted) return
          const url = URL.createObjectURL(new Blob([data]))
          release = () => URL.revokeObjectURL(url)
          picture.src = url
        } else if (value.image) {
          const {conversation_id, attachment_id, mime_type, bytes, sha256} = value.image
          const lease = acquireImageLease({conversation_id, attachment_id, mime_type, bytes, sha256}, true)
          release = lease.release
          controller.signal.addEventListener('abort', release, {once:true})
          picture.src = await lease.url
          controller.signal.removeEventListener('abort', release)
          if (controller.signal.aborted) return
        }
      }
      candidate.value = document
      await nextTick()
      if (controller.signal.aborted) return
      if (!measure.value) throw new Error('图文排版区域不可用。')
      const font = chooseFont(measure.value,document)
      const image = measure.value.querySelector('img')
      if (image) await decodeImage(image,controller.signal)
      if (controller.signal.aborted) return
      const deadline = value.remaining_ms === undefined ? undefined : start + value.remaining_ms
      if (deadline !== undefined && deadline <= performance.now()) { receipt(id,'expired'); return }
      const focused = clock?.focused ?? false
      clear()
      releaseCard = release
      release = undefined
      clock = startDisplayClock(hidden ? start : performance.now(),seconds,focused)
      observationDeadline = deadline
      card.value = {id,document,font,until:0,focused}
      schedule()
    } catch (error) {
      if (!controller.signal.aborted) receipt(id,'rejected',error instanceof Error ? error.message : String(error))
    } finally {
      release?.()
      if (!controller.signal.aborted) candidate.value = null
    }
  }
  onBeforeUnmount(reset)
  return { card,candidate,measure,generation,receive,reset,event }
}
