/** 与根代理指令分别装配，仅在电脑入口可用的步骤注入。 */
import { GENERATED_COMPUTER_GUIDANCE } from '../shared/generated-prompt.js'

export function computerGuidance(): string {
  return GENERATED_COMPUTER_GUIDANCE
}
