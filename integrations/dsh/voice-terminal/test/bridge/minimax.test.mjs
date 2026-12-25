import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
process.env.VOICE_DSH_BRIDGE_TOKEN = randomUUID()
const build = '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib'
const { syncMiniMax, assertMiniMaxSessionActive, RetiredMiniMaxSessionError, validateMiniMaxImages } = await import(`${build}/bridge/minimax.js`)
const { createBridgeRoute } = await import(`${build}/bridge/http.js`)
const { TOKEN } = await import(`${build}/shared/protocol.js`)
const target='DeepSeek-Flash', retired='MiniMax-M3.1-Flash'

function harness(previous, selection={provider:'untouched',model:'keep-global'}) {
  let revision=0, globalRevision=0
  let providers={untouched:{models:[{id:'keep-global'}]},...(previous?{'minimax-cn':structuredClone(previous)}:{})}
  const globalSelection=structuredClone(selection), writes=[], credentials=[]
  const ctx={
    credentials:{async set(ref,key){credentials.push([ref,key])}},
    settings:{
      describe(){return [{ns:'llm-pi-ai',revision,value:{providers:structuredClone(providers)}},{ns:'agent-default-model',revision:globalRevision,value:{...globalSelection}}]},
      async mutate(ns,operations,expected){
        if(ns==='agent-default-model'){assert.equal(expected,globalRevision);for(const op of operations) globalSelection[op.path[0]]=op.value;globalRevision++;return}
        assert.equal(ns,'llm-pi-ai');assert.equal(expected,revision)
        assert.deepEqual(operations[0].path,['providers','minimax-cn'])
        providers['minimax-cn']=structuredClone(operations[0].value)
        // 模拟真实配置模式补齐默认值，读回不能机械比较候选全对象。
        providers['minimax-cn'].modelOverrides ??= {}
        for(const model of providers['minimax-cn'].models??[]) if(model.compat) model.compat={chatTemplateArgs:{},chatTemplateKwargs:{},...model.compat}
        revision++;writes.push(structuredClone(providers['minimax-cn']))
      },
    },
    llm:{async listModels(){return providers['minimax-cn']?.models??[{id:'MiniMax-M2.7'},{id:'MiniMax-M3'}]}},
    agentDefaultModel:{currentSelection:()=>({...globalSelection})},
  }
  return {ctx,writes,credentials,globalSelection,read:()=>structuredClone(providers)}
}

test('受管新注册保留其他模型和供应商，自定义代理地址不覆盖',async()=>{
  const oldModel={id:'private',contextWindow:9999,maxTokens:888,compat:{supportsTemperature:false}}
  const h=harness({api:'anthropic-messages',baseURL:'https://proxy.invalid',models:[oldModel],timeoutMs:7654})
  await syncMiniMax(h.ctx,'synthetic-secret',true)
  const route=h.read()['minimax-cn'], model=route.models.find(row=>row.id===target)
  assert.deepEqual(route.models[0],{...oldModel,compat:{chatTemplateArgs:{},chatTemplateKwargs:{},...oldModel.compat}})
  assert.equal(route.baseURL,'https://proxy.invalid');assert.equal(route.timeoutMs,7654)
  assert.equal(route.apiKeyEnv,'MINIMAX_API_KEY');assert.equal(route.api,'anthropic-messages')
  assert.equal(model.contextWindow,1_000_000);assert.equal(model.maxTokens,393_216)
  assert.equal(model.name,'DeepSeek Flash（MiniMax 提供）');assert.deepEqual(model.input,['text','image'])
  assert.deepEqual(model.reasoningEfforts,{off:null,low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:'max'})
  assert.equal(model.compat.forceAdaptiveThinking,true)
  assert.equal(route.maxRequestImages,50);assert.equal(route.requestImageMaxBytes,1024**2)
  assert.deepEqual(h.read().untouched,{models:[{id:'keep-global'}]})
  assert.deepEqual(h.globalSelection,{provider:'untouched',model:'keep-global'})
})

test('旧受管注册直接淘汰，已有新条目的名称预算和无关参数保留',async()=>{
  const h=harness({baseURL:'https://api.minimaxi.com/anthropic',models:[{id:retired,maxTokens:9000},{id:target,name:'自定义名称',maxTokens:4321,contextWindow:12345,compat:{supportsTemperature:false}}]})
  await syncMiniMax(h.ctx,'synthetic',true)
  const route=h.read()['minimax-cn']
  assert.equal(route.baseURL,'https://api.minimax.cn/anthropic')
  assert.equal(route.models.length,1);assert.equal(route.models[0].id,target)
  assert.equal(route.models[0].name,'自定义名称');assert.equal(route.models[0].maxTokens,4321)
  assert.equal(route.models[0].contextWindow,12345);assert.equal(route.models[0].compat.supportsTemperature,false)
  const writes=h.writes.length
  await syncMiniMax(h.ctx,'synthetic',true)
  assert.equal(h.writes.length,writes)
  assert.equal(h.read()['minimax-cn'].models.length,1)
})

test('目录模式保留无关目录覆盖，不保留已退役目标',async()=>{
  const h=harness({modelOverrides:{'MiniMax-M3':{maxTokens:12345}}})
  await syncMiniMax(h.ctx,'synthetic',true)
  const route=h.read()['minimax-cn']
  assert.deepEqual(route.models[0],{id:'MiniMax-M2.7'})
  assert.deepEqual(route.models[1],{id:'MiniMax-M3',maxTokens:12345})
  assert.equal(route.models.length,3)
})

test('连接初次挂载中断后重入不重复登记模型',async()=>{
  const h=harness(), mutate=h.ctx.settings.mutate;let interrupted=false
  h.ctx.settings.mutate=async(...args)=>{if(h.writes.length===1&&!interrupted){interrupted=true;throw new Error('中断')}return mutate(...args)}
  await assert.rejects(syncMiniMax(h.ctx,'synthetic',true),/中断/)
  assert.equal(h.writes[0].models,undefined)
  await syncMiniMax(h.ctx,'synthetic',true)
  assert.equal(h.read()['minimax-cn'].models.filter(row=>row.id===target).length,1)
})

test('后续同步仅轮换密钥，不重置用户新模型参数或选择',async()=>{
  const h=harness({models:[{id:target,name:'用户名称',maxTokens:4321}]})
  const before=h.read();await syncMiniMax(h.ctx,'new-secret',false)
  assert.deepEqual(h.read(),before);assert.equal(h.writes.length,0)
  assert.equal(h.credentials.at(-1)[1],'new-secret')
})

test('旧默认只改变目标模型且补缺省低档，显式关闭保持',async()=>{
  for(const effort of [undefined,'off','high']){
    const selection={provider:'minimax-cn',model:retired,...(effort?{reasoningEffort:effort}:{})}
    const h=harness({models:[{id:retired}]},selection)
    await syncMiniMax(h.ctx,'synthetic',true)
    assert.deepEqual(h.globalSelection,{provider:'minimax-cn',model:target,reasoningEffort:effort??'low'})
  }
})

test('近似旧模型名和其他供应商的默认选择不变',async()=>{
  for(const selection of [{provider:'other',model:retired},{provider:'minimax-cn',model:'private'}]) {
    const h=harness({models:[{id:'private'}]},selection)
    await syncMiniMax(h.ctx,'synthetic',true);assert.deepEqual(h.globalSelection,selection)
  }
})

test('目录不可读时不确认初始化',async()=>{
  const h=harness({timeoutMs:1000});h.ctx.llm.listModels=async()=>[]
  await assert.rejects(syncMiniMax(h.ctx,'synthetic',true),/目录/);assert.equal(h.writes.length,0)
})

test('修订冲突重新合并，保留同时新增的模型',async()=>{
  const h=harness({models:[{id:'old'}]}), mutate=h.ctx.settings.mutate;let conflict=true
  h.ctx.settings.mutate=async(...args)=>{if(conflict){conflict=false;args[1][0].value.models=[{id:'old'},{id:'concurrent'}];await mutate(...args);throw Object.assign(new Error('冲突'),{code:'SETTINGS_CONFLICT'})}await mutate(...args)}
  await syncMiniMax(h.ctx,'synthetic',true)
  assert.ok(h.read()['minimax-cn'].models.some(row=>row.id==='concurrent'))
})

test('旧会话明确退役，无选择改写或历史操作；官方和新模型正常',()=>{
  assert.throws(()=>assertMiniMaxSessionActive({provider:'minimax-cn',model:retired}),RetiredMiniMaxSessionError)
  for(const selection of [{provider:'minimax-cn',model:target},{provider:'deepseek-official',model:'deepseek-flash'},{provider:'other',model:retired},undefined]) assert.doesNotThrow(()=>assertMiniMaxSessionActive(selection))
})

test('完整请求图片数量宽高比拒绝但原件不变，官方不套MiniMax阈值',()=>{
  const image={type:'image',attachment:{attachmentId:'sha256:'+'a'.repeat(64),mediaType:'image/png',bytes:1,width:200,height:1}}
  const options={provider:'minimax-cn',model:target,messages:[{role:'user',content:[image]}]}
  validateMiniMaxImages(options)
  assert.throws(()=>validateMiniMaxImages({...options,messages:[{role:'user',content:[image,...Array(200).fill(image)]}]}),/数量/)
  assert.throws(()=>validateMiniMaxImages({...options,messages:[{role:'user',content:[{...image,attachment:{...image.attachment,width:201}}]}]}),/宽高比/)
  assert.doesNotThrow(()=>validateMiniMaxImages({...options,provider:'deepseek-official',messages:[{role:'user',content:Array(201).fill(image)}]}))
  assert.equal(image.attachment.width,200)
})

test('同步接口沿用本机令牌，回执版本2且不回显凭据',async()=>{
  const h=harness({models:[{id:'private'}]})
  const route=createBridgeRoute(h.ctx,{routePrefix:'/bridge',maxBodyBytes:8192},new Map(),Promise.resolve({}),()=>undefined)
  async function call(token,extra={}){
    const body={api_key:'synthetic-secret',initialize:true,...extra}
    const req={url:'/bridge/host.minimax.sync',method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},socket:{remoteAddress:'127.0.0.1'},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body))}}
    const res={statusCode:0,setHeader(){},end(value){this.body=JSON.parse(String(value))}}
    await route.handler(req,res);return res
  }
  assert.equal((await call('invalid')).statusCode,401);assert.equal(h.credentials.length,0)
  assert.equal((await call(TOKEN,{bootstrap_version:1})).statusCode,422)
  const response=await call(TOKEN)
  assert.equal(response.body.result,'accepted');assert.equal(response.body.bootstrap_version,2)
  assert.ok(!JSON.stringify(response.body).includes('synthetic-secret'))
})
