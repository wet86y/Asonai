import test from 'node:test'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { executeTool } from '../fixtures/execute-tool.mjs'
import { fixture } from '../fixtures/computer-tools.mjs'
import { installObservationTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/observation-tools.js'
import { deviceQueries, rootDeviceTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/desktop-contract.js'
import { capabilityOf } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/subagents/roles.js'
import { pathToFileURL } from 'node:url'

const host = path => new URL('../../../../../.local/build/dsh/rc3/source/' + path, import.meta.url)
const requireHost = createRequire(host('apps/cli/package.json'))
const loadHost = name => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href)
const { Context } = await loadHost('cordis')
const { default: SystemPrompt } = await loadHost('dsh-system-prompt')
const { default: ToolRuntime, projectToolSchema, validateJsonSchemaValue } = await import(host('packages/core/tools/lib/index.js'))

test('锁定宿主逐项复跑历史故障、全部动作分支、字段互斥与观察投影', async () => {
  const ctx = new Context()
  const rows = []
  const actionRows = []
  const variants = []
  let sequence = 0
  try {
    await ctx.plugin((await loadHost('dsh-agent-loop-testkit')).MemorySessionDataService)
    await ctx.plugin((await loadHost('dsh-session-projection')).default)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(await loadHost('dsh-tool-registry-native'))
    const f = fixture({ expanded:true })
    f.state.native = 'private-fixture'
    f.state.origin = 'a'.repeat(32)
    f.state.windows = 14
    const agent = { ...f.exec.agent, model: { current: () => ({provider: 'fixture', model: 'fixture'}) },
      ctx, session: { id: 'fixture-session', header: { delegationDepth: 0 } } }
    f.binding.handle.agent = agent
    const existing = new Set(ctx.tools.getAll(agent).map(tool => tool.name))
    for (const tool of f.tools.values()) ctx.tools.register(tool)
    installObservationTools(ctx, f.binding, () => f.binding.activationId)
    const desktopNames = ctx.tools.getAll(agent).map(tool => tool.name)
      .filter(name => !existing.has(name) && !['read_interaction_originals', 'read_transcripts'].includes(name)).sort()
    const schemas = new Map(desktopNames.map(name => {
      const definition = ctx.tools.get(name, agent)
      assert.ok(definition, name)
      return [name, projectToolSchema(definition, true).parameters]
    }))
    function schema(name, args) {
      return validateJsonSchemaValue(schemas.get(name), args, '')
    }
    const sideEffects = new Set(['device.action', 'device.auxiliary', 'observation.control', 'device.file'])
    const dispatch = async (name, args) => {
      const cursor = f.calls.length
      const result = await executeTool(ctx.tools, {name, agent, arguments: args, signal: new AbortController().signal,
        callId: 'audit-call-' + (++sequence)})
      const inspected = f.calls.slice(cursor)
      return { error: result.isError === true, message: result.isError ? result.content.map(b => b.text ?? '').join('\n') : undefined,
        value: result.value, calls: inspected.map(p => p.op), mockedMutations: inspected.filter(p => sideEffects.has(p.op)).map(p => p.operation ?? p.action ?? p.op),
        payloads: inspected, images: result.content.filter(b => b.type === 'image').length }
    }
    const list = await dispatch('device_observe', {device_id: 'remote'})
    assert.equal(list.error, false, list.message)
    assert.ok(list.value.next_cursor)
    const w = list.value.windows[0].ref
    const initial = await dispatch('device_observe', {target: w, mode: 'hybrid', include_actions:true})
    assert.equal(initial.error, false, initial.message)
    assert.equal(initial.images, 1)
    const win = initial.value.window.ref
    const ctrl = initial.value.controls[0].ref
    const destination = initial.value.controls[1].ref
    const ready = initial.value.capabilities
    assert.deepEqual(ready, {structure: true, visual: true, native: true})
    assert.deepEqual(desktopNames, [...rootDeviceTools.filter(name=>name!=='execution_context'), ...deviceQueries, 'agent_checklists','research_cards'].sort())
    for (const [name,tool] of fixture({ finishApprovals:false }).tools) assert.equal(capabilityOf(tool)==='device-query',deviceQueries.has(name), name)
    const click = {target: ctrl, action: 'click_control'}
    // schema-reject（参数结构拒绝）与 reject（语义拒绝）都必须在设备回调前终止。
    const test = async (number, label, name, args, expected, verify = () => true) => {
      const violations = schema(name, args)
      const r = await dispatch(name, args)
      const expectedError = expected !== 'accept'
      const semantic = expectedError ? r.error && r.mockedMutations.length === 0 && r.calls.length === 0 : !r.error
      const passed = semantic && verify(r)
      rows.push({number, label, name, expected, passed, schemaAccepted: violations.length === 0,
        schemaViolations: violations, ...r, value: undefined, payloads: undefined})
      return r
    }
    await test('01', '差异开关误填上次引用', 'device_observe', {target:win, show_diff:win}, 'schema-reject')
    await test('02', '差异开关为真但目标是窗口清单', 'device_observe', {target:w, show_diff:true}, 'reject')
    await test('03', '差异开关为真并使用观察窗口引用', 'device_observe', {target:win, show_diff:true}, 'accept',
      r => r.calls.length === 1 && r.payloads[0].show_diff === true && r.value.diff?.changed === 0)
    await test('04', '调研卡兼容旧格式的嵌套设备列表', 'research_cards', {input:'{"source":"device","action":"list"}'}, 'schema-reject')
    await test('04+','新版设备列表', 'device_materials', {action:'list'}, 'accept',
      r => r.payloads[0].op === 'device.materials' && r.payloads[0].input.source === 'device')
    await test('05', '按新版工具显式给设备编号', 'device_materials', {action:'read',device_id:'remote',section:'windows'}, 'accept',
      r => r.payloads[0].input.id === 'remote' && !Object.hasOwn(r.payloads[0].input,'device_id') && typeof r.value.items[0].ref === 'string')
    await test('05-', '调研卡扁平旧设备和来源字段', 'research_cards', {action:'read',source:'device',device_id:'remote',section:'windows'}, 'schema-reject')
    await test('05c','调研卡扁平旧清单来源', 'research_cards', {action:'list',source:'checklist'}, 'schema-reject')
    await test('06', '资料续页给偏移但无修订号', 'device_materials', {action:'read',device_id:'remote',section:'windows',offset:10}, 'reject')
    await test('06+', '资料续页带修订号和偏移', 'device_materials', {action:'read',device_id:'remote',section:'windows',offset:10,revision:5}, 'accept',
      r => r.payloads[0].input.revision === 5 && r.payloads[0].input.offset === 10)
    await test('07', '旧对象同时给按键和点击', 'device_control', {target:win,action:{key:'ENTER',click:{x:2,y:3}}}, 'schema-reject')
    await test('07+', '新步骤混入另一动作字段', 'device_control', {steps:[{action:'press_key',target:win,key:'ENTER',point:{x:2,y:3}}]}, 'schema-reject')
    await test('08', '旧动作对象为空', 'device_control', {target:win,action:{}}, 'schema-reject')
    await test('08+', '新动作步骤为空对象', 'device_control', {steps:[{}]}, 'schema-reject')
    await test('09', '在新公开工具顶层传点击坐标', 'device_control', {steps:[{action:'click_point',target:win,point:{x:2,y:3}}],x:2,y:3}, 'schema-reject')
    await test('09+', '阶段样本以外的任意顶层字段', 'device_control', {steps:[click],fixture_extra:true}, 'schema-reject')
    await test('10', '控件引用用于发送按键', 'device_control', {steps:[{action:'press_key',target:ctrl,key:'ENTER'}]}, 'reject',
      r => r.message.includes(win) && r.message.includes('press_key'))
    await test('11', '普通点击携带滚动量', 'device_control', {steps:[{...click,amount:3}]}, 'schema-reject')
    await test('12', '系统滚轮未给任何滚动量', 'device_control', {steps:[{action:'wheel',target:win,input_mode:'system',point:{x:2,y:3}}]}, 'reject')
    await test('12+', '系统滚轮给正纵向滚动量', 'device_control', {steps:[{action:'wheel',target:win,input_mode:'system',point:{x:2,y:3},delta_y:1}]}, 'accept',
      r => r.mockedMutations.length === 1 && r.mockedMutations[0] === 'desktop.batch')
    await test('13', '空有序批次', 'device_control', {steps:[]}, 'reject')
    await test('13+', '超过三十二步', 'device_control', {steps:Array.from({length:33},()=>click)}, 'reject')
    await test('14', '用控件引用发前台文字', 'device_control', {steps:[{action:'type_text',target:ctrl,text:'合成',input_mode:'system'}]}, 'reject',
      r => r.message.includes(win) && !r.message.includes('press_key'))
    await test('15', '启动应用缺少应用引用', 'device_application', {action:'launch',device_id:'remote'}, 'reject', r=>r.message.includes('需要 app_ref'))
    await test('15+', '启动应用的引用从未签发', 'device_application', {action:'launch',device_id:'remote',app_ref:'expired-fixture'}, 'reject', r=>r.message.includes('引用已失效'))
    await test('16', '查询持续观察状态时附设备编号', 'screen_companion', {operation:'status',device_id:'remote'}, 'reject')
    await test('16+', '只传操作查询持续观察状态', 'screen_companion', {operation:'status'}, 'accept',
      r => r.calls.length === 1 && r.payloads[0].operation === 'status')
    await test('17', '更新持续观察只给观察重点', 'screen_companion', {operation:'update',focus:'观察合成进度'}, 'reject')
    await test('17+', '更新持续观察给观察重点和两类唤醒条件', 'screen_companion',
      {operation:'update',focus:'观察合成进度',wake_voice_when:'完成',wake_root_when:'失败'}, 'accept',
      r => r.payloads[0].assignment.wake_voice_when === '完成')
    await test('18', '通知省略设备编号', 'device_notify', {title:'合成通知',message:'合成内容'}, 'schema-reject')
    await test('18+', '通知使用明确合成设备', 'device_notify', {device_id:'remote',title:'合成通知',message:'合成内容'}, 'accept',
      r => r.mockedMutations.length === 1 && r.mockedMutations[0] === 'notify')
    await test('A1', '结构模式不请求并且不投影图片', 'device_observe', {target:win,mode:'structure'}, 'accept',
      r => r.payloads[0].include_image === false && r.images === 0)
    await test('A2', '旧的附图控制字段不再接受', 'device_observe', {target:win,image:false}, 'schema-reject')
    await test('A3', '按窗口筛选只保留唯一候选', 'device_observe', {device_id:'remote',title:'不存在'}, 'accept',
      r => r.calls.length === 1 && r.value.matched === 0)

    f.binding.checklists = {directory:()=>({items:[]}),read:id=>({id})}
    const contractChecks = []
    for (const [name,args] of [
      ['device_materials',{action:'read',device_id:'remote',section:'windows',fixture_extra:'unexpected'}],
      ['agent_checklists',{action:'list',source:'device'}],
      ['research_cards',{action:'list',input:'{"source":"device","action":"list"}'}],
      ['device_notify',{device_id:'remote',title:'合成',message:'合成',fixture_extra:'unexpected'}]
    ]) {
      const r = await dispatch(name,args)
      contractChecks.push({name,args,schemaRejected:schema(name,args).length>0,
        hostRejected:r.error,calls:r.calls,message:r.message,
        forwardedExtra:r.payloads[0]?.input?.fixture_extra ?? null})
    }
    const omittedPublic = ['capture_screen','device_list','device_windows','device_apps','device_displays','device_cursor','device_terminal',
      'device_observation_image','device_read_text','device_read_table']
    const absent = omittedPublic.map(name => [name, ctx.tools.get(name,agent) === undefined])
    const moment = {x:10,y:10}
    const controlActions = new Set(['double_click_control','middle_click_control','click_control','right_click_control','move_control',
      'wait_control','wait_value','read_control','set_text','drag_to','toggle','invoke','expand','collapse','select','addToSelection',
      'removeFromSelection','scrollIntoView','setValue','setRangeValue','scroll_percent','transform_move','transform_resize','transform_rotate'])
    const probeActions = new Set(['wait_control','wait_value','read_control','find_control','wait_window'])
    const fallback = { point:moment, key:'ENTER', title:'合成弹窗', role:'Edit', name:'备注', condition:'enabled',
      text:'合成内容', input_mode:'system', from:moment, to:destination, direction:'up', x:10, y:10, width:50, height:50, value:'合成值', horizontal:-1, vertical:40.5, degrees:-11.5 }
    const controlDefinition = schemas.get('device_control')
    for (const branch of controlDefinition.properties.steps.items.oneOf) {
      for (const action of branch.properties.action.enum) {
        if (actionRows.length === 20) f.approvalJobs.jobs.cancel()
        const step = {action,target:controlActions.has(action)?ctrl:win}
        for (const field of branch.required.filter(p=>!['action','target'].includes(p))) {
          step[field] = action === 'drag' && field === 'to' ? {x:20,y:20} : action === 'setRangeValue' && field === 'value' ? 1 : fallback[field]
        }
        if (action === 'wheel') step.delta_y = 1
        const minimum = {steps:probeActions.has(action)?[step,click]:[step]}
        const errors = schema('device_control',minimum)
        const extra = {steps:[{...step,_unknown:true},...minimum.steps.slice(1)]}
        const bad = await dispatch('device_control',extra)
        const valid = minimum
        const r = await dispatch('device_control',valid)
        for (const [field, spec] of Object.entries(branch.properties)) {
          if (spec.type !== 'object') continue
          const extraPoint = structuredClone(valid)
          extraPoint.steps[0][field].unexpected = 3
          const nested = await dispatch('device_control',extraPoint)
          variants.push({action,field,projectedSchemaRejected:schema('device_control',extraPoint).length>0,hostRejected:nested.error && !nested.calls.length})
        }
        actionRows.push({action, minimumSchemaAccepted:errors.length===0,
          extraSchemaRejected:schema('device_control',extra).length>0, extraHostRejected:bad.error && !bad.calls.length,
          simulatedExecutionReached:!r.error && isDeepStrictEqual(r.mockedMutations,['desktop.batch']), mock: r.mockedMutations,
          message:r.message})
      }
    }
    const gestureTests = []
    const stamp = {x:10,y:10}
    const ctrlGesture = {action:'click_control',target:destination}
    const pointGesture = {action:'click_point',target:win,point:stamp}
    const rangeShapes = [
      ['底层滚动百分比与不移动轴', {action:'scroll_percent',target:ctrl,horizontal:-1,vertical:65.5},
        'invoke',{pattern:'scroll_percent',value:{horizontalPercent:-1,verticalPercent:65.5}}],
      ['控件物理位置保留负值', {action:'transform_move',target:ctrl,point:{x:-173,y:-12}},
        'invoke',{pattern:'transform_move',value:{x:-173,y:-12}}],
      ['控件尺寸', {action:'transform_resize',target:ctrl,width:80,height:55},
        'invoke',{pattern:'transform_resize',value:{width:80,height:55}}],
      ['控件逆时针旋转', {action:'transform_rotate',target:ctrl,degrees:-12.5},
        'invoke',{pattern:'transform_rotate',value:-12.5}],
      ['普通按钮沿原生控件模式',ctrlGesture,'invoke',{pattern:'invoke'}],
      ['按钮长按下界用鼠标动作',{...ctrlGesture,hold_ms:1},'click',{holdMs:1,button:'left',elementId:'42.5.10'}],
      ['按钮修饰键用鼠标动作',{...ctrlGesture,modifiers:['ctrl','shift','alt']},'click',{modifiers:['ctrl','shift','alt'],elementId:'42.5.10'}],
      ['按钮长按与修饰键并用',{...ctrlGesture,hold_ms:130,modifiers:['shift','alt']},'click',{holdMs:130,modifiers:['shift','alt'],elementId:'42.5.10'}],
      ['右键控件长按及修饰键',{...ctrlGesture,action:'right_click_control',hold_ms:51,modifiers:['ctrl']},'click',{holdMs:51,modifiers:['ctrl'],button:'right'}],
      ['画面坐标长按上界',{...pointGesture,hold_ms:500,modifiers:['alt']},'click',{holdMs:500,modifiers:['alt'],button:'left'}],
      ['画面右键长按及修饰键',{...pointGesture,action:'right_click_point',hold_ms:120,modifiers:['ctrl','shift']},
        'click',{holdMs:120,modifiers:['ctrl','shift'],button:'right'}]
    ]
    for (const [label, step, kind,input] of rangeShapes) {
      const args = {steps:[step]}
      const r = await dispatch('device_control',args)
      const sent = r.payloads.find(p=>p.operation==='desktop.batch')?.arguments?.steps?.[0]
      const subset = Object.fromEntries(Object.keys(input).map(key=>[key,sent?.input[key]]))
      const passed = !r.error && r.mockedMutations.length===1 && sent?.kind===kind && isDeepStrictEqual(subset,input)
      gestureTests.push({label,action:step.action,expected:'accept',passed,schemaAccepted:schema('device_control',args).length===0,
        kind:sent?.kind,input:subset,calls:r.calls,message:r.message})
    }
    const invalidShapes = [
      ['长按零毫秒','reject',{...pointGesture,hold_ms:0}],['长按超过上限','reject',{...pointGesture,hold_ms:501}],
      ['长按不是整数','schema-reject',{...pointGesture,hold_ms:10.5}],['长按用文本','schema-reject',{...pointGesture,hold_ms:'100'}],
      ['没有修饰键','reject',{...pointGesture,modifiers:[]}],['重复修饰键','reject',{...pointGesture,modifiers:['ctrl','ctrl']}],
      ['不支持的修饰键','schema-reject',{...pointGesture,modifiers:['win']}],
      ['修饰键项目是对象','schema-reject',{...pointGesture,modifiers:[{key:'ctrl',extra:1}]}],
      ['系统点按不能组合长按','reject',{...pointGesture,input_mode:'system',hold_ms:100}],
      ['系统点按不能组合修饰键','reject',{...pointGesture,input_mode:'system',modifiers:['ctrl']}],
      ['坐标移动不接受长按','schema-reject',{...pointGesture,action:'move_point',hold_ms:100}],
      ['双击不接受修饰键','schema-reject',{...pointGesture,action:'double_click_point',modifiers:['ctrl']}],
      ['中键不接受长按','schema-reject',{...pointGesture,action:'middle_click_point',hold_ms:200}],
      ['滚动位置大于上界','reject',{action:'scroll_percent',target:ctrl,horizontal:-1,vertical:100.1}],
      ['滚动位置小于下界','reject',{action:'scroll_percent',target:ctrl,horizontal:-2,vertical:100}],
      ['控件零宽','reject',{action:'transform_resize',target:ctrl,width:0,height:60}],
      ['控件负高','reject',{action:'transform_resize',target:ctrl,width:50,height:-1}],
      ['控件点位嵌套额外字段','schema-reject',{action:'transform_move',target:ctrl,point:{x:-173,y:-12,coordinate_space:'image_content'}}],
      ['控件位置用了窗口引用','reject',{action:'transform_move',target:win,point:{x:15,y:18}}],
      ['角度用文本','schema-reject',{action:'transform_rotate',target:ctrl,degrees:'11'}],
      ['拖动起点额外字段','schema-reject',{action:'drag',target:win,from:{x:2,y:3,unexpected:1},to:{x:4,y:5}}],
      ['拖动终点额外字段','schema-reject',{action:'drag',target:win,from:{x:2,y:3},to:{x:4,y:5,unexpected:1}}]
    ]
    for (const [label, expected, step] of invalidShapes) {
      const args = {steps:[step]}
      const r = await dispatch('device_control',args)
      gestureTests.push({label,action:step.action,expected,passed:r.error && !r.calls.length,
        schemaAccepted:schema('device_control',args).length===0,calls:r.calls,message:r.message})
    }
    const details = await dispatch('device_observation_read', {kind:'details',target:ctrl})
    const expectedPatterns = {scroll_percent:'水平和垂直百分比',transform_move:'物理坐标',transform_resize:'宽度及高度',transform_rotate:'角度'}
    const expectedNames = Object.keys(expectedPatterns)
    const facts = controls => (controls?.native_actions ?? [])
      .filter(action => expectedNames.includes(action.action))
      .map(action => [action.action,action.argument]).sort()
    const projectedPatterns = {observed:facts(initial.value.controls[0]),details:facts(details.value?.control),
      moveDescription:controlDefinition.properties.steps.items.oneOf.find(branch=>branch.properties.action.enum.includes('transform_move'))
        .properties.point.description}
    const patternProjection = {passed:isDeepStrictEqual(projectedPatterns.observed,Object.entries(expectedPatterns).sort())
      && isDeepStrictEqual(projectedPatterns.details,projectedPatterns.observed) && /物理/.test(projectedPatterns.moveDescription)
      && !/截图|标尺/.test(projectedPatterns.moveDescription), ...projectedPatterns}
    const finalValidation = {}
    f.approvalJobs.jobs.cancel()
    f.state.modelLookupError = true
    try {
      const r = await dispatch('device_control',{steps:[click]})
      finalValidation.optionalModelLookup = {calls:r.calls, mockedMutations:r.mockedMutations, error:r.error,
        status:r.value?.status, task_id:r.value?.task_id, message:r.message,
        feedback:r.payloads.find(item=>item.operation==='desktop.batch')?.arguments?.feedback}
      const observationModes = {}
      for (const mode of ['auto','hybrid','structure','visual']) {
        const r = await dispatch('device_observe',{target:win,mode})
        const emitted = r.payloads.find(p=>p.op==='device.observe')
        observationModes[mode] = {calls:r.calls,error:r.error,message:r.message,
          structure:r.value?.capabilities?.structure, imageRequested:emitted?.include_image,
          imageError:r.value?.image_error, images:r.images}
      }
      const containsStructure = row => !row.error && row.calls.length===1 && row.structure===true
        && row.imageRequested===false && row.images===0
      finalValidation.optionalObservationImageLookup = {
        passed:['auto','hybrid','structure'].every(mode=>containsStructure(observationModes[mode]))
          && ['auto','hybrid'].every(mode=>observationModes[mode].imageError?.includes('图片能力'))
          && observationModes.visual.error && !observationModes.visual.calls.length
          && observationModes.visual.message?.includes('图片能力'),
        ...observationModes,
      }
    } finally { f.state.modelLookupError = false }
    const inspect = {mode:'structure',target:win,inspect:[{target:ctrl,property:'enabled'},{target:ctrl}]}
    const croppedFacts = await dispatch('device_observe',inspect)
    const refreshed = await dispatch('device_observe',{mode:'structure',target:win})
    const foreignRef = refreshed.value?.controls[0].ref
    const invalidScopes = [
      { ...inspect, inspect:[{target:foreignRef}]},
      { ...inspect, inspect:[{target:ctrl,property:'enabled',unrecognized:'synthetic'}]},
      { ...inspect, inspect:[]},
      { ...inspect, inspect:Array.from({length:17},()=>({target:ctrl}))},
      { ...inspect, mode:'visual'},
      { ...inspect, target:ctrl},
    ]
    const badScopes = []
    for(const args of invalidScopes){
      const r = await dispatch('device_observe',args)
      badScopes.push({passed:r.error&&!r.calls.length, message:r.message})
    }
    finalValidation.inspect = {
      passed:!croppedFacts.error && croppedFacts.calls.length===1 && croppedFacts.payloads[0].inspect.scopes.length===2
        && croppedFacts.value.items[0]?.target===ctrl && croppedFacts.value.items[0]?.controls[0]?.value===true
        && croppedFacts.value.items[1]?.captured_at_ms===1201 && badScopes.every(v=>v.passed),
      badScopes, projected:croppedFacts.value}
    assert.equal(rows.length, 34)
    for (const row of rows) {
      assert.equal(row.schemaAccepted, row.expected !== 'schema-reject', row.label)
      assert.ok(row.passed, JSON.stringify(row))
    }
    for (const [name, missing] of absent) assert.ok(missing, name)
    assert.equal(controlDefinition.additionalProperties, false)
    assert.equal(controlDefinition.properties.steps.items.oneOf.length, 28)
    assert.equal(new Set(actionRows.map(row=>row.action)).size, 45)
    for (const row of actionRows) assert.ok(row.minimumSchemaAccepted && row.extraSchemaRejected && row.extraHostRejected && row.simulatedExecutionReached, JSON.stringify(row))
    assert.equal(variants.length, 9)
    assert.equal(gestureTests.length, 33)
    for (const row of variants) assert.ok(row.projectedSchemaRejected && row.hostRejected, JSON.stringify(row))
    for (const row of contractChecks) assert.ok(row.schemaRejected && row.hostRejected && !row.calls.length, row.name)
    for (const row of gestureTests) assert.ok(row.passed && row.schemaAccepted === (row.expected !== 'schema-reject'), JSON.stringify(row))
    assert.ok(patternProjection.passed)
    const lookup = finalValidation.optionalModelLookup
    assert.deepEqual(lookup.mockedMutations, ['desktop.batch'])
    assert.equal(lookup.status, 'delivered')
    assert.ok(lookup.task_id && !lookup.error)
    assert.ok(finalValidation.optionalObservationImageLookup.passed)
    assert.ok(finalValidation.inspect.passed)
  } finally {
    await ctx.fiber.dispose()
  }
})
