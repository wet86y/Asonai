/** 混合组件缺失时保留明确的电脑入口，避免影响其他原生工具。 */
import { defineTool } from '@deepseek-ai/dsh-tools'
export function computerUnavailable() {
  return defineTool({ name:'computer_run', description:'电脑程序暂时不可用。其他业务工具可以继续执行。',
    parameters:{code:{type:'string',required:true,description:'电脑程序。'}},
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
    async execute() { throw new Error('电脑程序运行资源不可用，请恢复组件后重建会话。') },
  })
}
