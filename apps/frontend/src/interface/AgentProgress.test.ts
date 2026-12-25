// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { readShadowProduct } from '../composables/voiceTerminalProjection'
import AgentProgress from './AgentProgress.vue'

const shadow = { trace: [], context: '', cache: '', status: '' }
const root = { id: 'main', role: 'root', run: 'r', title: '根代理', revision: 1, state: 'reported',
  todos: [{ content: '已核实', status: 'completed' }, { content: '继续查证', status: 'in_progress' }] }
const child = { ...root, id: 'other', role: 'research', title: '核对来源', summary: '搜索原文', todos: [] }

describe('最新进展', () => {
  it('根代理优先，保留摘要型子任务，停止后替换根清单并保留剩余工作', async () => {
    const value = readShadowProduct({ available: true, active: true, phase: 'working', user_input_required: false,
      focus: '', summary: '', timeline: [], root_running: false, root_reply: { event_kind: 'result', text: '已交付' },
      agent_checklists: [child, null, root, { ...child, revision: -1 }] })!
    const tasks = value.agent_checklists!
    const wrapper = mount(AgentProgress, { props: { shadow: { ...shadow, running: true, tasks } } })
    expect(wrapper.findAll('article')).toHaveLength(2)
    expect(wrapper.get('article').text()).toContain('根代理')
    expect(wrapper.text()).toContain('1/2')
    expect(wrapper.text()).toContain('继续查证')
    await wrapper.setProps({ shadow: { ...shadow, tasks: [tasks[0]!, { ...tasks[1]!, state: 'partial', summary: '补材料' }],
      running: value.root_running, reply: value.root_reply } })
    expect(wrapper.text()).toContain('已交付')
    expect(wrapper.text()).toContain('剩余工作 · 补材料')
    expect(wrapper.text()).toContain('搜索原文')
    expect(wrapper.text()).not.toContain('继续查证')
    await wrapper.setProps({ shadow })
    expect(wrapper.text()).toBe('等待新的进展')
  })

  it('无清单时可展示问题及旧版事件', async () => {
    const wrapper = mount(AgentProgress, { props: { shadow: { ...shadow, event: '旧版进展' } } })
    expect(wrapper.text()).toBe('旧版进展')
    await wrapper.setProps({ shadow: { ...shadow, reply: { event_kind: 'input_required', text: '请确认目标' } } })
    expect(wrapper.text()).toContain('等你答复')
    expect(wrapper.text()).toContain('请确认目标')
  })
})
