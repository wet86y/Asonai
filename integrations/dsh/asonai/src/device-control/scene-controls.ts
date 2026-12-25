/** 按同一次结构读取的层级构造定位证据。仅在受管进程保留编辑原值摘要。 */
import {randomUUID} from 'node:crypto'
import {row,type Row} from './computer-view.js'

type Part={role:string;name:string;automationId:string}
const records=new Set(['DataItem','ListItem','TreeItem','TabItem'])
const effects=new Set(['invoke','select','expand','collapse','setValue'])
type State={expanded:unknown;selected:unknown;toggle:unknown;editProof:unknown;id:unknown}
const attributes={expanded:'展开状态',selected:'选中状态',toggle:'勾选状态',editProof:'编辑内容'} as const
export class SceneControls {
  private readonly refs=new Map<string,Row>()
  private previous=new Map<string,State>()
  private dirty=false

  invalidate(){this.refs.clear()}
  reset(){this.invalidate();this.previous.clear();this.dirty=false}
  agentInput(){this.dirty=true}
  resolve(ref:string,action:string){
    const proof=this.refs.get(ref)
    if(!proof||!effects.has(action)||action==='setValue'&&!proof.editProof)return
    return proof
  }

  observe(elements:unknown,win:Row,activity:Row,incomplete:boolean){
    this.invalidate()
    const stack:Part[]=[],counts=new Map<string,number>()
    const entries=(Array.isArray(elements)?elements:[]).map(item=>{
      const {editProof,...control}=row(item)
      const {depth,controlType:role,name,automationId}=control
      if(typeof depth!=='number'||!Number.isInteger(depth)||depth<0||depth>stack.length||
         typeof role!=='string'||typeof name!=='string'||typeof automationId!=='string'){
        stack.length=0
        return {control}
      }
      stack.length=depth
      stack.push({role,name,automationId})
      if(depth===0||control.enabled!==true)return {control}
      const path=stack.slice(1)
      // 只凭复用的行号或控件名无法证明业务对象。记录必须有名称，父容器必须有标识。
      if(!path.some(p=>p.automationId.trim())||path.some(p=>records.has(p.role)&&!p.name.trim())||
        (!automationId.trim()&&!path.some(p=>records.has(p.role))))return {control}
      const key=JSON.stringify(path)
      counts.set(key,(counts.get(key)??0)+1)
      return {control,key,path,editProof}
    })
    const current=new Map<string,State>()
    const changes:Row[]=[]
    const controls=entries.map(({control,key,path,editProof})=>{
      if(!key||!path||counts.get(key)!==1)return control
      const ref=randomUUID()
      this.refs.set(ref,{path,processId:win.processId!,className:win.className!,executablePath:win.executablePath??'',
        ...(typeof editProof==='string'?{editProof}:{})})
      const {expanded,selected,toggle}=control
      const state={expanded,selected,toggle,editProof,id:control.elementId}
      const prior=this.previous.get(key)
      current.set(key,state)
      if(prior&&typeof activity.hit==='string'&&activity.hit===prior.id&&activity.hit===state.id){
        for(const field of Object.keys(attributes) as (keyof typeof attributes)[]){
          if(prior[field]!=null&&state[field]!=null&&prior[field]!==state[field])
            changes.push({ref,控件:control.name!,变化:attributes[field]})
        }
      }
      return {...control,ref}
    })
    const sources=activity.sources
    const external=Array.isArray(sources)&&sources.length>0&&sources.every(x=>x==='external-input')
    const notice=external&&!this.dirty&&!incomplete&&changes.length===1?
      {说明:'该控件接收外部输入后状态有变，请结合任务判断，不自动覆盖。',...changes[0]}:undefined
    this.previous=incomplete?new Map():current
    this.dirty=false
    return {controls,notice}
  }
}
