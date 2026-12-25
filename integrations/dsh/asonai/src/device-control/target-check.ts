/** 只在插件内保存目标证据。整窗摘要仅用于快速判断完全相同的帧。 */
type Row = Record<string, unknown>
type Point = {x:number,y:number}
export function samePatch(before:unknown, after:unknown, point:Point):boolean {
  const old=before as {bounds:Point & {width:number,height:number},rgb:string}
  const fresh=after as typeof old
  if (!old?.bounds || !fresh?.bounds || typeof old.rgb!=='string' || typeof fresh.rgb!=='string') return false
  const r=old.bounds
  if (r.width!==fresh.bounds.width || r.height!==fresh.bounds.height ||
      r.x!==fresh.bounds.x || r.y!==fresh.bounds.y || !(r.width>0 && r.height>0)) return false
  const x=Math.floor((point.x-r.x)*256/r.width), y=Math.floor((point.y-r.y)*160/r.height)
  if (!(x>=0 && x<256 && y>=0 && y<160)) return false
  const a=Buffer.from(old.rgb,'base64'), b=Buffer.from(fresh.rgb,'base64')
  if (a.length!==256*160*3 || b.length!==a.length) return false
  // 中心及周边分别核验，容忍压缩噪声和少量闪烁，不能用大片空白稀释按钮变更。
  for (const radius of [2,9]) {
    let changed=0, total=0
    for(let j=Math.max(0,y-radius);j<=Math.min(159,y+radius);j++)
      for(let i=Math.max(0,x-radius);i<=Math.min(255,x+radius);i++){
        const k=(j*256+i)*3
        total++
        if ([0,1,2].some(d=>Math.abs(a[k+d]!-b[k+d]!)>20)) changed++
      }
    if(changed>Math.max(1,total*.045)) return false
  }
  return true
}

export function checkTarget(old:Row, fresh:Row, steps:Row[]):string | undefined {
  const elements=(r:Row)=>Array.isArray(r.elements)?r.elements as Row[]:[]
  const identity=(item:Row)=>JSON.stringify([item.elementId,item.controlType,item.automationId,item.name])
  for(const step of steps){
    const input=step.input as Row
    if (step.kind==='probe'||step.kind==='window_control'||['activate','show'].includes(String(input.action))) continue
    if (typeof input.elementId==='string') {
      const source=elements(old).find(e=>e.elementId===input.elementId)
      const target=elements(fresh).find(e=>e.elementId===input.elementId)
      if(source && (!target || !target.enabled || identity(source)!==identity(target))) return '目标控件已变化或不可操作'
      continue
    }
    if(typeof input.x!=='number'||typeof input.y!=='number') continue
    const drag=(input.drag??input) as Row
    const points=[{x:input.x,y:input.y}]
    if(typeof drag.toX==='number'&&typeof drag.toY==='number') points.push({x:drag.toX,y:drag.toY})
    for(const point of points){
      const hit=(r:Row)=>elements(r).filter(e=>{
        const box=e.rect as Record<string,number>
        return box && !['Window','Group','Pane','Document','Text'].includes(String(e.controlType)) &&
          point.x>=box.x! && point.y>=box.y! && point.x<box.x!+box.width! && point.y<box.y!+box.height!
      }).at(-1)
      const prior=hit(old), now=hit(fresh)
      if(!!prior!==!!now) return "点位命中对象已改变"
      if(prior && now && (identity(prior)!==identity(now)||!now.enabled)) return '点位命中目标已变化'
      if(!old.shotHash || old.shotHash!==fresh.shotHash){
        if(!samePatch(old.preview,fresh.preview,point)) return '目标局部画面需要重新定位'
      }
    }
  }
}
