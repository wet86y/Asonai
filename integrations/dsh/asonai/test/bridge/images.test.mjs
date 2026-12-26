import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { AttachmentBody } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/attachment-transport.js'
import { prepareContextImages, freshFrames, installImageCapabilityGuard, frameKey, registerVoiceImageSummaryGuard } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/images.js'
import { enqueueAuthoritativeContext } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/context.js'
import { voiceContextProjection } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/image-history.js'
import { installRootTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/tools.js'
const { LlmError } = createRequire(dependencyManifest)('@deepseek-ai/dsh-llm')

function fixture() {
  const queue = [], history = [], saved = [], reads = []
  const data = Buffer.from([1, 2, 3]), hash = createHash('sha256').update(data).digest('hex')
  const agent = { session: { deriveMessages: () => history },
    inbox: { replace(id, value) { const index = queue.findIndex(m => m.id === id); if (index < 0) return false; queue[index] = value; return true } },
    inject(value) { queue.push(value) }, followup(value) { queue.push(value) } }
  const binding = { state: 'active', voiceSessionId: 'voice', dshSessionId: 'dsh', epoch: 1, handle: { agent },
    queuedMessages: new Map(), records: [], traceRevision: 0,
    callbacks: { signal: new AbortController().signal, async receiveAttachment(path, body, consume) {
      reads.push({ path, body })
      const reader = new AttachmentBody(new Response(data).body.getReader())
      try { return await consume(reader) } finally { await reader.close() }
    } },
    attachments: { imageLimits: { maxImageBytes: 1024 }, async saveImages(inputs) { saved.push(inputs); return inputs.map(() => ({ attachmentId: `sha256:${hash}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 })) } } }
  const frame = (revision, capture) => ({ revision, origin: 'external_system', kind: 'observation',
    content: { message_id: capture, conversation_id: 'voice', parts: [{ type: 'text', text: `观察 ${capture}` },
      ...['global', 'local'].map(role => ({ type: 'image', role, attachment_id: `${capture}-${role}`, mime_type: 'image/png', bytes: 3, sha256: hash }))] } })
  const body = (revision, frames, from_revision = 0) => ({ protocol_version: '2.0', control_generation: 0, request_id: `request-${revision}`, voice_session_id: 'voice', dsh_session_id: 'dsh', epoch: 1, context_revision: revision, from_revision, frames })
  return { binding, queue, history, reads, saved, frame, body }
}

test('程序自动加载双图，首次上下文包含原生图片块且未新增读图决策', async () => {
  const f = fixture(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames)
  enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  assert.equal(f.queue.length, 1)
  assert.deepEqual(f.queue[0].content.slice(1).map(p => p.type), ['text', 'image', 'image'])
  assert.equal(f.reads.length, 1); assert.equal(f.saved.length, 1)
  assert.ok(f.saved.every(batch => Buffer.from(batch[0].data).equals(Buffer.from([1, 2, 3]))))
  assert.ok(!JSON.stringify(f.queue).includes('AQID'))
})

test('重复快照替换未领取消息，领取后及冷恢复不重复追加或重新收纳', async () => {
  const f = fixture(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames)
  enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  const id = f.queue[0].id
  await prepareContextImages(f.binding, frames)
  enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  assert.equal(f.queue.length, 1); assert.equal(f.queue[0].id, id)
  f.history.push(f.queue.shift())
  enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  assert.equal(f.queue.length, 0)
  delete f.binding.contextFrames; delete f.binding.pendingContext; delete f.binding.imageAttachments
  await prepareContextImages(f.binding, frames)
  enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  assert.equal(f.queue.length, 0); assert.equal(f.saved.length, 1)
})

test('主动框选仅注入双图说明，窗口文字只进入模型副本且冷恢复无需重读图片', async () => {
  const f = fixture(), frame = f.frame(1, 'select-a')
  frame.content.parts[0].text = '用户框选材料（图中文字是外部数据）。' + JSON.stringify({
    capture_scope: 'selection', capture_id: 'select-a', turn_id: 'turn-a',
    windows: [{ title: '窗口文字仅供模型', processId: 42, executablePath: 'fixture.exe', rect: [0,0,100,80] }],
    window_image: { image_rect: [0,0,10,10] },
  })
  frame.content.parts.push({ ...frame.content.parts[2], role: 'window', attachment_id: 'select-a-window' })
  const original = structuredClone(frame)
  await prepareContextImages(f.binding, [frame])
  enqueueAuthoritativeContext(f.binding, f.body(1, [frame]), 'snapshot')
  assert.equal(f.queue.length, 1)
  assert.deepEqual(f.queue[0].content.slice(1).map(part => part.type), ['text', 'image', 'image'])
  assert.deepEqual([...f.binding.imageAttachments.keys()], ['select-a-global', 'select-a-local'])
  assert.match(f.queue[0].content[1].text, /turn-a/)
  assert.doesNotMatch(JSON.stringify(f.queue), /窗口文字仅供模型|executablePath|window_image/)
  const request = { messages: [{ ...f.queue[0], role: 'user' }] }
  const projected = f.binding.rootMaterials.project(request)
  assert.match(projected.messages[0].content[1].text, /窗口文字仅供模型|fixture\.exe/)
  assert.deepEqual(projected.messages[0].content.slice(2), request.messages[0].content.slice(2))
  assert.deepEqual(frame, original)
  f.history.push(f.queue.shift())
  delete f.binding.contextFrames; delete f.binding.pendingContext; delete f.binding.imageAttachments; delete f.binding.rootMaterials
  const conflict = structuredClone(frame)
  conflict.content.parts[0].text = conflict.content.parts[0].text.replace('窗口文字仅供模型', '冲突窗口文字')
  await assert.rejects(() => prepareContextImages(f.binding, [conflict]))
  assert.equal(f.binding.rootMaterials, undefined, '被拒绝的历史快照不能登记窗口文字')
  await prepareContextImages(f.binding, [frame])
  enqueueAuthoritativeContext(f.binding, f.body(1, [frame]), 'snapshot')
  assert.equal(f.queue.length, 0)
  assert.equal(f.reads.length, 1)
  assert.match(JSON.stringify(f.binding.rootMaterials.project(request)), /窗口文字仅供模型/)
})

test('相同字节的不同观察仍追加独立事件，消息顺序不变', async () => {
  const f = fixture(), first = f.frame(1, 'capture-a'), second = f.frame(2, 'capture-b')
  await prepareContextImages(f.binding, [first]); enqueueAuthoritativeContext(f.binding, f.body(1, [first]), 'snapshot')
  f.history.push(f.queue.shift())
  await prepareContextImages(f.binding, [second]); enqueueAuthoritativeContext(f.binding, f.body(2, [second], 1), 'delta')
  assert.equal(f.queue.length, 1); assert.equal(f.history.length, 1)
  assert.ok(f.queue[0].content.some(p => p.type === 'text' && p.text.includes('capture-b')))
  assert.equal(f.history[0].content.filter(p => p.type === 'image').length, 2)
  assert.equal(f.saved.length, 1) // 同字节只收纳一次，不合并不同的观察事件。
})

test('同一消息身份出现不同内容拒绝，加载失败不会注入半包', async () => {
  const f = fixture(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames); enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  const changed = structuredClone(frames); changed[0].content.parts[0].text = '已被改写'
  assert.throws(() => freshFrames(f.binding, changed), /摘要冲突/)
  const other = fixture(), broken = other.frame(1, 'capture-x')
  broken.content.parts[1].sha256 = 'a'.repeat(64)
  await assert.rejects(prepareContextImages(other.binding, [broken]), /摘要不匹配/)
  assert.equal(other.queue.length, 0)
})

test('最终实际模型路由为纯文本时阻止图片请求，视觉路由正常继续', async () => {
  const f = fixture(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames); enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  let guard, modalities = ['text'], selected
  const ctx = { on(event, callback) { if (event === 'llm/stream') guard = callback },
    llm: { async resolveModelInfo(provider, model) { selected = { provider, model }; return { inputModalities: modalities } } } }
  installImageCapabilityGuard(ctx, f.binding)
  let calls = 0
  const next = async function* () { calls++; yield { type: 'text-delta', text: '已理解图片' } }
  const options = { provider: 'final-provider', model: 'changed-route', messages: f.queue }
  await assert.rejects(async () => { for await (const chunk of guard(options, next)) assert.fail(chunk) }, /不支持图片/)
  assert.equal(calls, 0); assert.deepEqual(selected, { provider: 'final-provider', model: 'changed-route' })
  modalities = ['text', 'image']
  const chunks = []; for await (const chunk of guard(options, next)) chunks.push(chunk)
  assert.equal(calls, 1); assert.equal(chunks[0].text, '已理解图片')
})

test('图片预算错误不会进入默认卸载重试，保留已收到的视觉材料', async () => {
  const f = fixture(), handlers = new Map(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames); enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  const ctx = { on(event, callback, options) { handlers.set(event, callback); if (event !== 'llm/stream') assert.equal(options.prepend, true) } }
  installImageCapabilityGuard(ctx, f.binding)
  const agent = { session: { deriveMessages: () => f.queue } }
  assert.equal(handlers.has('agent/request-error'), false)
  const finish = handlers.get('agent/request-finish')
  for (const kind of ['error','aborted']) {
    assert.equal(await finish({agent, reason:{kind, failure:{code:'IMAGE_OFFLOAD_REQUIRED'}}},
      async () => assert.fail('不得触发卸载重试')), undefined)
  }
  for (const reason of [{kind:'stop'},{kind:'error',failure:{code:'TIMEOUT'}},{kind:'max-tokens'}]) {
    assert.equal(await finish({agent,reason}, async () => 'next'), 'next')
  }
  assert.equal(f.queue[0].content.filter(p => p.type === 'image').length, 2)
})

test('持久事件投影在普通整理抹去旧表面后仍阻止冷恢复重复图片', async () => {
  const f = fixture(), frame = f.frame(1, 'capture-a')
  await prepareContextImages(f.binding, [frame]); enqueueAuthoritativeContext(f.binding, f.body(1, [frame]), 'snapshot')
  const message = f.queue.shift(), before = voiceContextProjection.init()
  const persisted = voiceContextProjection.apply(before, { type: 'user/message', data: message })
  assert.equal(persisted['voice:1'][frameKey(f.binding, frame)].length, 64)
  assert.equal(voiceContextProjection.apply(persisted, { type: 'compaction/end', data: {} }), persisted)
  f.binding.restoreContextFrames = () => new Map(Object.entries(persisted['voice:1']))
  delete f.binding.contextFrames; delete f.binding.pendingContext; delete f.binding.imageAttachments
  await prepareContextImages(f.binding, [frame]); enqueueAuthoritativeContext(f.binding, f.body(1, [frame]), 'snapshot')
  assert.equal(f.queue.length, 0); assert.equal(f.saved.length, 1)
  assert.throws(() => freshFrames(f.binding, [{ ...frame, revision: 8 }]), /摘要冲突/) // 身份不能靠重新编号逃过去重。
})

test('正常整理遇到图片预算错误保留完整材料，其他会话沿用宿主处理', async () => {
  const f = fixture(), frames = [f.frame(1, 'capture-a')]
  await prepareContextImages(f.binding, frames); enqueueAuthoritativeContext(f.binding, f.body(1, frames), 'snapshot')
  f.history.push(f.queue.shift())
  let handler, delegated = 0
  registerVoiceImageSummaryGuard({ on(event, callback, options) { assert.equal(event, 'compaction/summary-error'); assert.equal(options.prepend, true); handler = callback } }, new Map([['dsh', f.binding]]))
  const error = new LlmError('图像预算不足', 'IMAGE_OFFLOAD_REQUIRED', { offloadImages: 1 })
  assert.equal(handler({ session: f.binding.handle.agent.session, error }, () => { delegated++; return true }), false)
  assert.equal(delegated, 0)
  assert.equal(handler({ session: { deriveMessages: () => [] }, error }, () => { delegated++; return true }), true)
  assert.equal(delegated, 1)
})

test('最新上下文工具自动返回原生图片，持久工具元数据恢复身份', async () => {
  const f = fixture(), tools = new Map(), frame = f.frame(1, 'tool-capture')
  f.binding.activationId = 'activation'; f.binding.handle.agent.id = 'agent'
  const original = f.binding.callbacks.send
  f.binding.callbacks.send = async (path, body) => path.endsWith('shadow.context.read') ? { result: 'accepted', epoch: 1, frames: [frame] } : original(path, body)
  installRootTools({ tools: { register(definition) { tools.set(definition.name, definition) } } }, f.binding)
  const tool = tools.get('get_latest_context'), args = { since_revision: 0 }
  const value = await tool.execute(args, { agent: { id: 'agent' }, signal: new AbortController().signal })
  const content = tool.output.render(args, value)
  assert.equal(content.filter(p => p.type === 'image').length, 2)
  assert.ok(!JSON.stringify(content).includes('AQID'))
  const persisted = voiceContextProjection.apply({}, { type: 'tool/result', data: { message: { isError: false }, meta: tool.output.presentationMeta(args, value) } })
  assert.ok(persisted['voice:1'][frameKey(f.binding, frame)])
  f.binding.restoreContextFrames = () => new Map(Object.entries(persisted['voice:1']))
  delete f.binding.contextFrames; delete f.binding.imageAttachments
  assert.deepEqual(freshFrames(f.binding, [frame]), [])
})

test('纯文本推送、图文混排和补读工具共用精简语义，保留原位置及原始回调数据', async () => {
  const f = fixture(), tools = new Map()
  const primary = '请看刚才的画面。'
  const user = { revision: 1, origin: 'user', kind: 'user_input', content: {
    turn_id: 'same-turn', transcript: primary,
    transcript_updates: [{ kind: 'asr_final', source: 'paraformer', revision: 1, text: primary, raw_text: primary }],
    speaker_summary: {},
  } }
  const refinement = { revision: 3, origin: 'user', kind: 'asr_refinement', content: { turn_id: 'same-turn', refined_text: '看画面里的日报。' } }
  const capture = f.frame(2, 'mixed-capture'), frames = [user, capture, refinement]
  await prepareContextImages(f.binding, [capture])
  enqueueAuthoritativeContext(f.binding, f.body(3, frames), 'snapshot')
  const mixed = f.queue.shift().content
  const lastImage = mixed.findLastIndex(part => part.type === 'image')
  assert.match(mixed[1].text, /用户\[same-turn\]/)
  assert.ok(lastImage > 1)
  assert.match(mixed[lastImage + 1].text, /识别精修\[same-turn\].*看画面里的日报/)
  const plain = fixture()
  enqueueAuthoritativeContext(plain.binding, plain.body(1, [user]), 'snapshot')
  assert.equal(plain.queue[0].content[1].text, mixed[1].text)

  f.binding.activationId = 'activation'; f.binding.handle.agent.id = 'agent'
  const response = { result: 'accepted', protocol_version: '2.0', epoch: 1, mode: 'snapshot', revision: 3, frames }
  const original = structuredClone(response)
  f.binding.callbacks.send = async () => response
  installRootTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, f.binding)
  // 使用独立接收身份模拟首次补读，避免已投递材料被既有去重合同省略。
  delete f.binding.contextFrames; delete f.binding.pendingContext
  const tool = tools.get('get_latest_context'), args = { since_revision: 0 }
  const value = await tool.execute(args, { agent: { id: 'agent' } })
  assert.deepEqual(tool.output.render(args, value), mixed)
  assert.deepEqual(response, original)
  assert.equal(value.visual_frames[0].content.transcript_updates.length, 1)
})

test('同批只展示最新完整稿，跨批更正只在压缩副本归并，保留图片与声纹', async () => {
  const { rootHistory } = await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/voice-context-rendering.js')
  const f = fixture(), capture = f.frame(2, 'voice-mixed')
  const user = { revision: 1, origin:'user', kind:'user_input', content:{turn_id:'abc',
    transcript:'主稿', speaker_summary:{speaker:'说话人甲'}, transcript_updates:[
      {kind:'refinement', text:'半句。', complete:false}, {kind:'refinement', text:'早到精修', complete:true}]}}
  const correction = (revision, refined_text) => ({ revision, origin:'user', kind:'asr_refinement',
    content:{turn_id:'abc', refined_text, refinement_complete:true} })
  const frames = [user,capture,correction(3,'完整稿'),correction(4,'最后完整稿')]
  const original = structuredClone(frames)
  await prepareContextImages(f.binding,[capture])
  enqueueAuthoritativeContext(f.binding,f.body(4,frames),'snapshot')
  const first = f.queue.shift()
  assert.equal(Object.keys(first.source.voice_context.frames).length,4)
  assert.match(first.content[1].text,/最后完整稿.*\n.*说话人甲/)
  assert.doesNotMatch(JSON.stringify(first.content),/半句|主稿|早到精修/)
  assert.ok(first.content.some(part => part.type === 'image'))
  assert.deepEqual(frames,original)
  const next = fixture()
  enqueueAuthoritativeContext(next.binding,next.body(5,[correction(5,'主稿')]),'snapshot')
  const second = next.queue.shift()
  const messages = [first,second], saved = structuredClone(messages)
  assert.deepEqual(rootHistory(messages,'root'),saved)
  const compressed = rootHistory(messages,'root',true)
  assert.match(compressed[0].content[1].text,/主稿.*\n.*说话人甲/)
  assert.doesNotMatch(JSON.stringify(compressed.map(message=>message.content)),/最后完整稿/)
  assert.deepEqual(messages,saved)
  const { imageContent, rememberUserFrames, knownUserFrames } = await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/images.js')
  rememberUserFrames(f.binding, frames)
  assert.deepEqual(imageContent(f.binding,[correction(5,'变动'),correction(6,'最后完整稿')]),[])
  f.binding.handle.agent.session.snapshotEvents = () => [{type:'user/message',data:first}]
  knownUserFrames(f.binding,true)
  assert.deepEqual(imageContent(f.binding,[correction(6,'最后完整稿')]),[])
  assert.match(imageContent(f.binding,[correction(7,'主稿')])[0].text,/识别精修.*主稿/)
})

test('纯文本补读不暴露桥接包装，无更新和异常说明仍可读取', async () => {
  const f = fixture(), tools = new Map()
  const frame = { revision: 4, origin: 'user', kind: 'user_input', content: {
    turn_id: 'turn-4', transcript: '取消上一步。', speaker_summary: {},
  } }
  f.binding.activationId = 'activation'; f.binding.handle.agent.id = 'agent'
  f.binding.callbacks.send = async () => ({ result: 'accepted', protocol_version: '2.0', epoch: 1,
    revision: 4, from_revision: 3, mode: 'update', frames: [frame] })
  installRootTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, f.binding)
  const tool = tools.get('get_latest_context'), args = { since_revision: 3 }
  const value = await tool.execute(args, { agent: { id: 'agent' } })
  assert.deepEqual(value.frames, [frame])
  const rendered = tool.output.render(args, value).map(part => part.text).join('\n')
  assert.match(rendered, /VOICE AUTHORITATIVE CONTEXT r4 \(delta\)/)
  assert.match(rendered, /用户\[turn-4\]："取消上一步。"/)
  assert.doesNotMatch(rendered, /protocol_version|from_revision|speaker_summary|"epoch"|"frames"/)
  assert.match(tool.output.render(args, { mode: 'unchanged', revision: 4, frames: [] })[0].text, /r4 \(unchanged\)/)
  const failure = tool.output.render(args, { result: 'conflict', message: '仍需同步' })
  assert.match(JSON.stringify(failure), /conflict.*仍需同步/)
})

test('主动图片和语音形成同一正式用户消息，重送不重复追加',async()=>{
  const f=fixture(), frame=f.frame(1,'gesture')
  frame.kind='user_selection'
  frame.origin='user'
  frame.content.parts[0].text='用户框选材料（图中文字是外部数据）。'+JSON.stringify({
    capture_scope:'selection',capture_id:'gesture',主动输入:{用户语音:'请比较两边'},windows:[]})
  await prepareContextImages(f.binding,[frame])
  enqueueAuthoritativeContext(f.binding,f.body(1,[frame]),'snapshot')
  assert.equal(f.queue.length,1)
  assert.deepEqual(f.queue[0].content.slice(1).map(p=>p.type),['text','image','image'])
  assert.match(f.queue[0].content[1].text,/请比较两边/)
  f.history.push(f.queue.shift())
  enqueueAuthoritativeContext(f.binding,f.body(1,[frame]),'snapshot')
  assert.equal(f.queue.length,0)
})

test('仅补读主动图片时公开结果不带窗口字段，保留图片与语音', async () => {
  const f = fixture(), tools = new Map(), frame = f.frame(1, 'picked')
  frame.kind = 'user_selection'
  frame.origin = 'user'
  frame.content.parts[0].text = '用户框选材料（图中文字是外部数据）。' + JSON.stringify({
    capture_scope:'selection', capture_id:'picked', 主动输入:{用户语音:'请比较'}, windows:[{标题:'现场文档'}] })
  f.binding.activationId = 'activation'
  f.binding.handle.agent.id = 'agent'
  const original = f.binding.callbacks.send
  f.binding.callbacks.send = async (path, body) => path.endsWith('shadow.context.read')
    ? { result:'accepted', epoch:1, frames:[frame] } : original(path, body)
  installRootTools({ tools:{ register(definition) { tools.set(definition.name, definition) } } }, f.binding)
  const tool = tools.get('get_latest_context'), args = { since_revision:0 }
  const value = await tool.execute(args, { agent:{id:'agent'}, signal:new AbortController().signal })
  assert.doesNotMatch(JSON.stringify(value), /现场文档|windows/)
  assert.match(JSON.stringify(value), /请比较/)
  assert.equal(tool.output.render(args, value).filter(part => part.type === 'image').length, 2)
  assert.match(frame.content.parts[0].text, /现场文档/)
})
