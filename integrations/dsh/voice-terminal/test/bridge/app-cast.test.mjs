/** 直接运行锁定官方状态机的产品分支；不使用 Electron（桌面宿主）或真实桌面。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {ManagedAppCast,nativeCaptureError} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/app-cast-state.js'
import {ManagedPreviews} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/app-cast.js'
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
test('官方状态机真实单槽换窗、任务活动与取消独立于宿主子轮次',async()=>{
  const running=new Map(),stopped=[]
  const state=new ManagedAppCast({logger:{warn(){}}},{check:async()=>{},resolveWindow:async key=>key,closeIfIdle:async()=>{},
    run:async(id,key,signal,callbacks)=>{running.set(key,id);callbacks.ready({kind:'project-pixels'},{title:'',width:320,height:200});await new Promise(resolve=>signal.addEventListener('abort',()=>{stopped.push(key);running.delete(key);resolve()},{once:true}))}})
  assert.equal(state.config.maxWindowsPerSession,1)
  assert.equal(state.config.idleTimeoutMs,8000)
  const lifetime=new AbortController(),events=state.events('viewer',lifetime.signal)
  assert.deepEqual((await events.next()).value,[])
  let finish
  const finished=new Promise(resolve=>{finish=resolve})
  await state.access('viewer',{windowId:'first',appName:'合成窗口',finished})
  assert.deepEqual([...running.keys()],['first'])
  await state.access('viewer',{windowId:'second',appName:'合成窗口',finished})
  await sleep(0)
  assert.deepEqual([...running.keys()],['second'])
  assert.deepEqual(stopped,['first'])
  assert.equal(state.captures.size,1)
  finish();await sleep(0)
  assert.equal([...state.captures.values()][0].state.active,false)
  lifetime.abort();await events.return();await state.dispose()
  assert.deepEqual(stopped,['first','second'])
})

test('受管投屏按冻结任务准入，重复窗口访问只共享一次真实任务完成，旧观看器可显式释放',async()=>{
  const binding={state:'active',activationId:'activation'}
  const service=new ManagedPreviews(new Map([['session',binding]]),{warn(){}})
  const viewer='a'.repeat(32)
  const exchange=events=>service.exchange({viewer,dsh_session_id:'session',activation_id:'activation',events})
  await exchange([{kind:'authorize',task:'task'}])
  binding.activationId=undefined // 已派发的极短操作可以先于窗口通知结束激活。
  let reply=await exchange([{kind:'access',task:'task',window_key:'window'}])
  await sleep(0);reply=await exchange([])
  const resolve=reply.commands.find(item=>item.kind==='resolve')
  assert.ok(resolve)
  await exchange([{kind:'resolved',id:resolve.id,ok:true,window_key:'document'}])
  await sleep(0);reply=await exchange([])
  const capture=reply.commands.find(item=>item.kind==='capture')
  assert.ok(capture)
  await exchange([{kind:'ready',id:capture.id,width:320,height:200},{kind:'access',task:'task',window_key:'window'}])
  await sleep(0)
  const owned=service.viewers.get(viewer)
  assert.equal(owned.finished.size,1)
  assert.equal([...owned.state.captures.values()][0].state.active,true)
  await exchange([{kind:'finished',task:'task'}]);await sleep(0)
  assert.equal([...owned.state.captures.values()][0].state.active,false)
  await exchange([{kind:'close'}]);await service.dispose()
  assert.equal(nativeCaptureError('component_missing').message,'component_missing')
})

test('官方生命周期取空闲8秒与真实激活结束3秒的较早期限，长任务与失败态均受约束',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let now=0
  t.mock.method(performance,'now',()=>now)
  const flush=async()=>{for(let n=0;n<8;n++)await Promise.resolve()}
  const tick=async delay=>{now+=delay;t.mock.timers.tick(delay);await flush()}
  for(const finishAt of [0,1000]){
    let stopped=false,finish
    const state=new ManagedAppCast({logger:{warn(){}}},{check:async()=>{},resolveWindow:async key=>key,closeIfIdle:async()=>{},
      run:async(id,key,signal,callbacks)=>{callbacks.ready({kind:'project-pixels'},{title:'',width:320,height:200});await new Promise(resolve=>signal.addEventListener('abort',()=>{stopped=true;resolve()},{once:true}))}})
    const lifetime=new AbortController(),events=state.events('viewer',lifetime.signal)
    await events.next()
    const finished=new Promise(resolve=>{finish=resolve})
    await state.access('viewer',{windowId:'window',appName:'合成窗口',finished})
    if(finishAt===0){finish();await flush();await tick(6000)}
    const ended=state.endActivation('viewer')
    if(finishAt){await tick(1000);finish();await flush();await tick(1999)}else await tick(1999)
    assert.equal(stopped,false)
    await tick(1);assert.equal(stopped,true)
    if(finishAt===0)await tick(1000)
    await ended;lifetime.abort();await events.return();await state.dispose()
    assert.equal(state.captures.size,0)
  }
})
