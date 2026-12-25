/** 电脑程序运行器固定使用只读进程，设备身份由用户手动设置。 */
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import type { PtcRunRequest, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'

export default class ComputerRuntime extends NodePtcRuntime {
  override get sandboxMode() { return 'read-only' as const }
  override get executionInstructions() {
    return super.executionInstructions.replace(' Approved sandbox escalations use a fresh environment and discard its variables afterward.', '')
  }
  override resolve(request: PtcRunRequest): PtcRunSpec {
    const policy = request.sandboxPolicy ?? { mode:'read-only' as const, workspaceRoot:request.cwd ?? process.cwd() }
    // 私有命名空间由随包可信进程在每轮初始化后撤下，用户源码不能遮蔽该步骤。
    return super.resolve({ ...request,
      sandboxPolicy:{ ...policy, mode:'read-only', additionalWritableRoots:[] } })
  }
}
