import { createRequire } from 'node:module'
const { ToolStep } = createRequire(new URL('../../../../../.local/build/dsh/alpha1/source/apps/cli/package.json',import.meta.url))('@deepseek-ai/dsh-tools/pipeline')
/** Execute one real native batch while keeping assertions focused on its correlated result. */
export async function executeTool(tools, { name, arguments: args, agent, callId, signal }) {
  const toolStep = agent ? ToolStep.capture(tools, agent) : undefined
  const batch = await tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    ...(agent ? { agent } : {}), signal, ...(toolStep ? { toolStep } : {}) })
  const result = batch.results.find(item => item.callId === callId)
  if (!result) throw new Error('Real executor did not settle the requested call')
  return { ...result.result, additionalContexts: batch.additionalContexts }
}
