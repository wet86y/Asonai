<script setup lang="ts">
import {nextTick,ref,watch} from 'vue'
import {desktopPort} from './desktop-port'
import type {WindowPreview} from '../interface/floating/floating-display'
const props=defineProps<{preview:WindowPreview}>()
const canvas=ref<HTMLCanvasElement>()
const message=ref('')
const port=desktopPort()
const failures:Record<string,string>={component_missing:'投屏组件未安装',component_mismatch:'投屏组件校验不一致',target_changed:'投屏目标已变化，请重新选择窗口',permission_denied:'投屏权限不足或桌面已锁定',capture_failed:'窗口画面采集失败'}
watch(()=>props.preview.failure,code=>{if(code)message.value=failures[code]??'窗口实时预览暂不可用'},{immediate:true})

async function drawn(id:number,sequence:number,closed:()=>boolean){
  await nextTick()
  await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  if(!closed())await port.floatingWindow?.({kind:'preview_drawn',id,sequence})
}
watch(()=>props.preview.id,async (id,_,cleanup)=>{
  let closed=false
  let after=0
  message.value=props.preview.failure?(failures[props.preview.failure]??'窗口实时预览暂不可用'):'正在连接画面…'
  cleanup(()=>{closed=true})
  try {
    while (!closed && port.floatingWindow) {
      const data=await port.floatingWindow<ArrayBuffer>({kind:'preview_frame',id,after})
      if(closed) return
      after=Number(new DataView(data).getBigUint64(0))
      if (new DataView(data).getUint16(8)!==0xffd8) {
        const header=new DataView(data)
        const width=header.getUint32(8),height=header.getUint32(12)
        if(!canvas.value || width*height*4!==data.byteLength-16) return
        const node=canvas.value
        if(node.width!==width || node.height!==height){node.width=width;node.height=height}
        const context=node.getContext('2d');if(!context)throw Error('画布不可用');context.putImageData(new ImageData(new Uint8ClampedArray(data,16),width,height),0,0)
        message.value=''
        await drawn(id,after,()=>closed)
        continue
      }
      const image=await createImageBitmap(new Blob([data.slice(8)],{type:'image/jpeg'}))
      try {
        if(closed || !canvas.value) return
        const node=canvas.value
        if(node.width!==image.width || node.height!==image.height){node.width=image.width;node.height=image.height}
        const context=node.getContext('2d');if(!context)throw Error('画布不可用');context.drawImage(image,0,0)
        message.value=''
      } finally {image.close()}
      await drawn(id,after,()=>closed)
    }
  } catch {if(!closed) message.value='窗口画面暂不可用'}
},{immediate:true})
</script>
<template>
  <section class="window-preview" aria-label="电脑操控实时预览">
    <header>正在操作 · {{preview.device}}</header>
    <canvas ref="canvas" v-show="!message" />
    <span v-if="message">{{message}}</span>
  </section>
</template>
<style>
.window-preview { min-height:0; min-width:0; display:grid;grid-template-rows:24px minmax(0,1fr);overflow:hidden }
.window-preview header {font-size:12px;line-height:24px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.window-preview canvas {width:100%;height:100%;object-fit:contain}
.window-preview span {place-self:center;font-size:12px;color:var(--muted)}
</style>
