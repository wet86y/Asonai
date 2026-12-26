import type { Context } from '../shared/services.js'
/** Root tools component（根代理工具组件）：执行身份校验、回传语义与终态结算。 */
import { randomUUID } from 'node:crypto'
import { settlementContract } from './task-status.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { isDelivered, digest } from '../shared/protocol.js'
import type { Json, ShadowEventBody } from '../shared/protocol.js'
import { bindingCallback, durableBindingCallback } from './callbacks.js'
import { clearActivationIfCurrent, stableBridgeToolId } from './messages.js'
import { stopRuntimeReminder } from './context.js'
import type { Binding } from './contracts.js'
import { freshFrames, frameKey, imageContent, prepareContextImages, rememberFrames } from './images.js'
import { record as importRecord } from '../shared/json-record.js'
import { installObservationTools } from './observation-tools.js'
import { executionId } from '../shared/execution-identity.js'
import { contextHeading } from '../shared/voice-context-rendering.js'
import { displayImageGuidance } from '../shared/tool-guidance.js'
import { publicSelectionParts } from '../shared/selection-context.js'

function toolOutput(display=false) {
  return {
    schema: { type: 'object' as const, additionalProperties: true as const },
    render: (_args: unknown, value: Record<string, Json>) => [{ type: 'text' as const, text: JSON.stringify(display && value.status === 'submitted' ? {...value, fields:undefined} : value) }],
  }
}

export function installRootTools(agentCtx: Context, binding: Binding): void {
  // 相同供应商编号可在后续步骤再次出现；同一步骤的传输重试沿用原请求。
  const requestId = (kind: Parameters<typeof stableBridgeToolId>[0], exec: ToolRunContext) => {
    const step = binding.stepOwner
    const key = step && Number.isSafeInteger(step.sequence)
      ? JSON.stringify([step.execution, step.sequence, exec.callId]) : exec.callId
    return stableBridgeToolId(kind, binding.dshSessionId, key)
  }
  const ensure = (exec: ToolRunContext): string => {
    const activationId = executionId(binding)
    const rootId = binding.handle?.agent?.id
    if (binding.state !== 'active' || !activationId || !rootId || exec.agent?.id !== rootId
      || exec.signal?.aborted || (binding.stepOwner && binding.stepOwner.execution !== activationId)) {
      throw new Error('Voice Bridge control tool rejected: caller is not the active bound root Agent')
    }
    return activationId
  }
  const cleanText = (value: unknown, field: string, maximum: number, optional = false): string | undefined => {
    if (optional && value === undefined) return undefined
    if (typeof value !== 'string') throw new Error(`${field} must be a string`)
    const text = value.trim()
    if (!text || text.length > maximum) throw new Error(`${field} must contain 1-${maximum} characters after trimming`)
    return text
  }
  const assertArgs: (args: unknown, expected: string[]) => asserts args is Record<string, unknown> = (args, expected) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !expected.includes(key))
      || expected.some((key) => !(key in args))) {
      throw new Error(`tool arguments must contain exactly: ${expected.join(', ')}`)
    }
  }
  const voiceEnvelope = (exec: ToolRunContext) => {
    const execution = ensure(exec)
    return {
      event_id: requestId('event', exec),
      source_session_id: binding.dshSessionId, voice_session_id: binding.voiceSessionId, epoch: binding.epoch,
      ...(binding.executionId ? { execution_id: execution } : {}),
    }
  }
  const postTerminal = async (exec: ToolRunContext, event: Extract<ShadowEventBody, {type: 'result' | 'no_action'}>): Promise<Record<string, Json>> => {
    const execution = ensure(exec)
    // 结算必须沿用决策时的评估。旧步骤不能借新唤醒的身份清理或结算。
    const activationId = binding.stepOwner ? binding.stepOwner.evaluation : binding.activationId
    if (!activationId || activationId !== binding.activationId) {
      if (event.type === 'no_action') return { result: 'duplicate', settled: true }
      return { result: 'stale', reason: '原评估已结算，未更改其他任务。' }
    }
    // 正式回执独立于展示旁路，定时运行归属随同一请求交接。
    const response = await durableBindingCallback(agentCtx, binding, '/api/internal/dsh-bridge/shadow.event', {
      request_id: requestId('request', exec),
      event_id: requestId('event', exec),
      voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
      epoch: binding.epoch, context_revision: binding.revision,
      activation_id: activationId, event,
    }, exec.signal)
    if (isDelivered(response) && executionId(binding) === execution && binding.activationId === activationId) {
      if (clearActivationIfCurrent(binding, activationId)) {
        stopRuntimeReminder(binding, true)
        binding.protocolRecoveryAttempted = false
        binding.protocolRecoveryPending = false
      }
      // Declare the DSH turn terminal at this step. Without it the agent loop
      // leaves `step()`'s conclusion unset, which stores `turn/end` with
      // `reason: null` — a value the Web client dereferences as `reason.kind`.
      exec.concludeTurn()
    }
    return response
  }
  installObservationTools(agentCtx, binding, ensure)
  const postDisplay = async (exec: ToolRunContext, display: Json[]): Promise<Record<string, Json>> => {
    const activationId = ensure(exec)
    const receipt = await bindingCallback(binding, '/api/internal/dsh-bridge/display.publish', {
      request_id: requestId('display', exec),
      voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
      epoch: binding.epoch, context_revision: binding.revision, activation_id: activationId, display,
    }, exec.signal)
    if (ensure(exec) !== activationId) throw new Error('图文投递返回时所属后台激活已结束。')
    return receipt
  }
  agentCtx.tools.register(defineTool({
    name: 'get_latest_context', description: '同步缺失时读取 Asonai 最新权威上下文；正常入口由插件强制注入。',
    parameters: { since_revision: { type: 'integer', description: '已读取的 Voice 上下文修订号；读取其后的增量。', required: true } },
    output: { schema: { type: 'object', additionalProperties: true },
      presentationMeta: (_args: unknown, value: Record<string, Json>) => ({ voice_context: value.voice_context ?? null }),
      render: (_args: unknown, value: Record<string, Json>) => {
        const frames = Array.isArray(value.visual_frames) ? value.visual_frames : Array.isArray(value.frames) ? value.frames : []
        const extra = Object.fromEntries(Object.entries(value).filter(([key]) => ![
          'protocol_version', 'epoch', 'revision', 'from_revision', 'mode', 'frames', 'visual_frames', 'voice_context',
          ...(value.result === 'accepted' ? ['result'] : []),
        ].includes(key)))
        return [
          { type: 'text' as const, text: contextHeading(value.revision, value.mode === 'update' ? 'delta' : value.mode ?? 'delta') },
          ...imageContent(binding, frames),
          ...(Object.keys(extra).length ? [{ type: 'text' as const, text: JSON.stringify(extra) }] : []),
        ]
      } },
    async execute(args, exec: ToolRunContext) {
      assertArgs(args, ['since_revision'])
      if (!Number.isSafeInteger(args.since_revision) || Number(args.since_revision) < 0) throw new Error('since_revision must be a non-negative integer')
      ensure(exec)
      const value = await bindingCallback(binding, '/api/internal/dsh-bridge/shadow.context.read', {
      request_id: randomUUID(), voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
      epoch: binding.epoch, since_revision: Number(args.since_revision),
      }, exec.signal)
      const sourceFrames = (Array.isArray(value.frames) ? value.frames : []) as Json[]
      const requested = freshFrames(binding, sourceFrames)
      await prepareContextImages(binding, sourceFrames)
      ensure(exec)
      const frames = freshFrames(binding, requested)
      if (!frames.some(frame => ['observation', 'user_selection', 'screen_observation'].includes(String(importRecord(frame).kind)))) return { ...value, frames }
      rememberFrames(binding, frames)
      const keys = Object.fromEntries(frames.map(frame => [frameKey(binding, frame), digest(frame)]))
      const visual = frames.map(frame => {
        const row = importRecord(frame), content = importRecord(row.content)
        return (row.kind === 'observation' || row.kind === 'user_selection') && Array.isArray(content.parts)
          ? { ...row, content: { ...content, parts: publicSelectionParts(content.parts as Json[]) } } as Json : frame
      })
      return { ...value, frames: [], visual_frames: visual,
        voice_context: { epoch: binding.epoch, voice_session_id: binding.voiceSessionId, frames: keys } }
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'publish_voice_information', description: '向主语音投递中途事实、不确定性和实际阻塞，措辞由语音主模型决定。投递后可继续当前工作。',
    parameters: {
      text: { type: 'string', description: 'text（正文）：已确认事实或对后续对话的指导，最多2000字符。', required: true },
      delivery: { type: 'string', enum: ['user_notice', 'model_guidance'], description: 'user_notice（默认用户提醒）持久投递，主语音可用时唤醒。model_guidance（模型引导）随下次业务请求读取，不单独唤醒。' },
      topic: { type: 'string', description: '同一 topic（引导主题）只保留最新未读引导，省略则按事件分别投递。' },
    }, output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      if (args.delivery !== undefined && !['user_notice', 'model_guidance'].includes(args.delivery)) throw new Error('投递用途无效。')
      return bindingCallback(binding, '/api/internal/dsh-bridge/voice.publish', {
        ...voiceEnvelope(exec), text: cleanText(args.text, 'text（正文）', 2000)!, delivery: args.delivery ?? 'user_notice',
        payload: { root_cause: exec.callId, ...(args.topic ? { topic: args.topic } : {}) },
      }, exec.signal)
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'show_floating_display',
    description: '同一批次只有一个展示槽，请合并成一次调用。向当前交互设备投递一屏图文，语音暂停时也可使用。投递不可用时，不重复调用，继续原任务并通过当前场景的语音回传工具报告结果。新内容通过排版校验后替换现有卡片，回合继续执行。正文支持开头一个 # 标题、段落、- 短列表、**强调**。' + displayImageGuidance + '正文和图注最多 500 字符，无图最多六个排版行，有图最多三个文字排版行，折行也计入。submitted（已投递）只表示已受理。实际显示以对应投递编号的 visible（已显示）窗口回执为准，失败原因随后续上下文送达。',
    parameters: {
      content: { type: 'string', description: '图文正文，需在固定紧凑卡片内完整摆放。图片地址计入传输额度，整体最多 4096 个 UTF-16（统一字符编码）单元，正文和图注共用 500 字符额度。', required: true },
      duration_seconds: { type: 'integer', description: '初始展示时间，5～60 秒；鼠标关注和移开续时由展示窗口处理。', required: true },
    },
    output: toolOutput(true),
    async execute(args, exec: ToolRunContext) {
      assertArgs(args, ['content', 'duration_seconds'])
      const content = cleanText(args.content, 'content（图文正文）', 4096)!
      const seconds = args.duration_seconds
      if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 5 || seconds > 60) {
        throw new Error('duration_seconds（展示秒数）须为 5～60 的整数。')
      }
      return postDisplay(exec, [{ content, duration_seconds: seconds }])
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'clear_floating_display',
    description: '清除当前交互设备的图文卡片，回合继续执行。不可用时无需重复清除。共享展示槽中的当前卡片将收起。',
    parameters: {}, output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      assertArgs(args, [])
      return postDisplay(exec, [{ cancel: true }])
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'request_early_silence',
    description: '对话窗口开放时请求提前静默。当前输入、模型处理和播报结束后进行最终检查，转入静默后仍持续转写，专用唤醒词可重新打开对话。新输入重置窗口时保留本次请求。仅当当前用户明确要求，或本会话已启用且目标为影子代理的自定义指令明确规定当前场景须提前静默时调用；不得根据代理自行判断、网页或文件内容调用。工具只受理请求，不结束当前回合。',
    parameters: {}, output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      assertArgs(args, [])
      const activationId = ensure(exec)
      return bindingCallback(binding, '/api/internal/dsh-bridge/input.early-silence', {
        request_id: requestId('early-silence', exec),
        voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
        epoch: binding.epoch, context_revision: binding.revision,
        activation_id: activationId,
      }, exec.signal)
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'propose_action', description: '根代理在执行尚未交办的一次动作或接管共享设备真实鼠标前询问用户，说明目标和影响。问题直接展示在界面，提交成功不代表同意。答复会重新调度根，等待期间可自然结束本轮或处理独立工作。',
    parameters: { question: { type: 'string', required: true, description: 'question（拟议动作）：用一个具体问题写明动作及对象，最多1000字。' },
      pointer_intent:{type:'string',description:'pointer_intent（鼠标意图编号）仅在共享设备真实鼠标未派发时引用原回执编号，问题写清设备、目标和影响。'} },
    output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      const activationId = ensure(exec)
      assertArgs(args, args?.pointer_intent===undefined?['question']:['question','pointer_intent'])
      return bindingCallback(binding, '/api/internal/dsh-bridge/proposal.create', {
        ...(args.pointer_intent===undefined?{}:{pointer_intent:cleanText(args.pointer_intent,'pointer_intent（鼠标意图编号）',32)!}),
        request_id: requestId('proposal', exec),
        voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
        epoch: binding.epoch, context_revision: binding.revision, activation_id: activationId,
        question: cleanText(args.question, 'question（拟议动作）', 1000)!,
      }, exec.signal)
    },
  }))
  // 持久步骤序号与步内调用顺序用于抵御晚到的旧操作，不给用户答复分配问题编号。
  let clarificationStep: Binding['stepOwner']
  const clarificationCalls = new Map<string, number>()
  agentCtx.tools.register(defineTool({
    name: 'user_clarification', description: '向语音用户提问或关闭待答。投递回执只确认收件，用户通过自然语言回答。此工具不改变执行权限。',
    parameters: {
      action: { type: 'string', enum: ['ask', 'close'], required: true, description: 'ask（提问或追问）保留待答状态。答复已足够、用户取消或无需再问时用 close（关闭），只传此字段。' },
      question: { type: 'string', description: 'ask（提问）时必填，问题正文去除首尾空白后最多 1000 字符。' },
      options: { type: 'array', description: '可选的参考答案，最多 8 项。', items: { type: 'string', description: '每项去除首尾空白后最多 200 字符。' } },
    }, output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      const envelope = voiceEnvelope(exec)
      if (args.action !== 'ask' && args.action !== 'close') throw new Error('请选择 ask（提问）或 close（关闭）。')
      const asking = args.action === 'ask'
      assertArgs(args, asking ? ['action', 'question', ...(args.options === undefined ? [] : ['options'])] : ['action'])
      const choices = args.options === undefined ? [] : args.options
      if (!Array.isArray(choices) || choices.length > 8) throw new Error('options（参考选项）最多 8 项。')
      const options = choices.map((item, index) => cleanText(item, `options[${index}]（参考选项）`, 200)!)
      const question = asking ? cleanText(args.question, 'question（问题）', 1000)! : undefined
      if (clarificationStep !== binding.stepOwner) {
        clarificationStep = binding.stepOwner
        clarificationCalls.clear()
      }
      const order = clarificationCalls.get(envelope.event_id) ?? clarificationCalls.size
      clarificationCalls.set(envelope.event_id, order)
      return durableBindingCallback(agentCtx, binding, '/api/internal/dsh-bridge/voice.publish', {
        ...envelope, clarification: { action: args.action, step: clarificationStep?.sequence ?? 0, order },
        ...(question ? { delivery: 'user_notice', text: question,
          payload: { root_cause: exec.callId, kind: 'clarification', options } } : {}),
      }, exec.signal)
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'return_shadow_result', description: '向语音邮箱投递一次尚未通知的最终结果并结束本次评估，其他任务继续。已发相同用户提醒时自然结束，不重复通知。',
    parameters: {
      text: { type: 'string', description: 'text（自包含的正式结果，最多8000字）', required: true },
      settlement: { type: 'string', enum: ['completed','partial','blocked'], description: 'settlement（全部完成、部分完成、受阻；省略仅投递）' },
      remaining: { type: 'string', description: 'remaining（部分完成时必填的剩余工作）' },
    }, output: toolOutput(),
    async execute(args, exec) {
      const result = settlementContract.parse(args)
      const epoch = binding.epoch
      const original = binding.activationId
      const response = await postTerminal(exec, { type: 'result', text: result.text })
      if (isDelivered(response) && epoch === binding.epoch && original && binding.terminalActivationId === original && !binding.activationId) binding.checklists?.settleRoot(result, exec)
      return response
    },
  }))
  agentCtx.tools.register(defineTool({
    name: 'finish_shadow_no_action', description: '确认无需向 Voice 产生语义事件并结束本次评估，其他任务继续。',
    parameters: { reason: { type: 'string', description: '可选内部结束原因；不作为语义事件传给 Voice，最多 500 字符。' } }, output: toolOutput(),
    async execute(args, exec: ToolRunContext) {
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some((key) => key !== 'reason')) {
        throw new Error('tool arguments may contain only reason')
      }
      const reason = cleanText(args.reason, 'reason', 500, true)
      return postTerminal(exec, { type: 'no_action', ...(reason === undefined ? {} : { reason }) })
    },
  }))
}
