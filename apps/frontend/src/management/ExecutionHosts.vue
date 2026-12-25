<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'

import { productApi, type ExecutionHost as Host } from '../product/api'
const props = defineProps<{
  disabled: boolean
  confirm: (value: { title: string; message: string; details?: string; confirmLabel: string }) => Promise<boolean>
}>()
const statuses: Record<Host['preparation_state'], string> = {
  registered:'待核对', inspecting:'检查中', inspected:'待确认准备', preparing:'准备中', ready:'可执行', reprepare:'需重新核对',
}
const capabilities: Record<string,string> = {
  host_read:'读取文件', host_write:'写入文件', host_search:'文件搜索', host_command:'远端命令', host_bwrap:'受限进程沙箱',
  host_checked_command:'普通账户命令（无进程隔离）',
}
const platforms: Record<string,string> = {linux:'Linux（开源系统）',darwin:'macOS（苹果系统）',win32:'Windows（微软系统）'}
const hosts = ref<Host[]>([])
const busy = ref(false)
const error = ref('')
const editing = ref(false)
const loaded = ref(false)
const empty = { display_name:'', address:'', username:'', port:22, host_key_sha256:'', workspaces:'' }
const draft = reactive({...empty})
const paths = computed(() => draft.workspaces.split(/\r?\n/).map(item => item.trim()).filter(Boolean))
const ready = computed(() => draft.display_name && draft.username && draft.address && paths.value.length &&
  /^SHA256:[A-Za-z0-9+/]{43}$/.test(draft.host_key_sha256) && Number.isInteger(draft.port) && draft.port >= 1 && draft.port <= 65535)
let pending: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false

async function request(operation:string, fields: Record<string,unknown> = {}):Promise<boolean> {
  if (disposed || busy.value || (props.disabled && operation !== 'list')) return false
  clearTimeout(timer)
  busy.value = true
  error.value = ''
  pending = new AbortController()
  try {
    const result = await productApi.executionHosts(operation, fields, pending.signal)
    if (disposed) return false
    hosts.value = result.hosts
    loaded.value = true
    if (hosts.value.some(isWorking)) timer = setTimeout(() => { void request('list') },1500)
    return true
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '管理操作未确认，请先刷新。'
    return false
  } finally { busy.value = false; pending = undefined }
}
function isWorking(host:Host):boolean {
  return host.preparation_state === 'inspecting' || host.preparation_state === 'preparing'
}
async function register() {
  if (!ready.value) return
  if (await request('register',{config:{...draft,workspaces:paths.value}})) {
    editing.value = false
    Object.assign(draft,empty)
  }
}
async function prepare(host:Host) {
  if (!host.confirmation || !host.inspection) return
  if (await props.confirm({
    title:'准备独立执行主机',
    message:'将使用登记的普通账户连接 ' + host.display_name + '。确认后方可下载、校验和部署下列组件。',
    details:[host.username + '@' + host.address + ' · 端口 ' + host.port, host.host_key_sha256,
      ...host.workspaces.map(row => '工作区 ' + row.path), ...host.inspection.components].join('\n'),
    confirmLabel:'确认准备',
  })) await request('prepare',{host_id:host.host_id,confirmation:host.confirmation})
}
async function remove(host:Host) {
  if (await props.confirm({
    title:'移除独立执行主机',
    message:'移除 ' + host.display_name + ' 将断开执行连接并清除本机专属凭据。未收到回执的操作需核对实际结果。远端已准备的组件及公钥需在目标机器上另行处理。',
    confirmLabel:'移除主机',
  })) await request('remove',{host_id:host.host_id})
}
onMounted(() => { void request('list') })
onUnmounted(() => { disposed = true; clearTimeout(timer); pending?.abort() })
</script>

<template>
  <section class="execution-hosts" aria-labelledby="execution-hosts-title">
    <header>
      <h3 id="execution-hosts-title">独立执行主机</h3>
      <div class="host-actions">
        <button type="button" class="outline-button" :disabled="disabled || busy" @click="request('list')">刷新主机</button>
        <button type="button" class="outline-button" :disabled="disabled || busy" @click="editing = !editing">{{ editing ? '取消登记' : '登记主机' }}</button>
      </div>
    </header>
    <p class="small-text">独立主机按实测能力处理文件、搜索和命令，不承担语音、屏幕或桌面控制。</p>
    <form v-if="editing" @submit.prevent="register">
      <fieldset :disabled="disabled || busy">
        <legend>安全远程连接</legend>
        <label>显示名称<input v-model.trim="draft.display_name" required maxlength="64" autocomplete="off" /></label>
        <label>连接地址<input v-model.trim="draft.address" required maxlength="253" autocomplete="off" placeholder="主机名或网络地址" /></label>
        <label>远程登录用户<input v-model.trim="draft.username" required maxlength="64" autocomplete="off" /></label>
        <label>端口<input v-model.number="draft.port" required type="number" min="1" max="65535" /></label>
        <label class="wide">已核对的主机公钥指纹
          <input v-model.trim="draft.host_key_sha256" required placeholder="SHA256（安全散列算法）指纹，保留 SHA256: 前缀" autocomplete="off" spellcheck="false" />
        </label>
        <label class="wide">工作区绝对路径，每行一个，首行为默认工作区
          <textarea v-model="draft.workspaces" required rows="3" placeholder="/srv/projects" spellcheck="false"></textarea>
        </label>
        <p class="wide small-text">请从目标主机的可信管理界面单独核对指纹。登记会生成项目专用登录密钥，不读取个人连接配置。远端准备需要再次确认。</p>
        <div class="wide"><button type="submit" class="save-button" :disabled="!ready">保存登记并生成公钥</button></div>
      </fieldset>
    </form>
    <p v-if="error" class="host-error" role="alert">{{ error }}</p>
    <p v-else-if="!loaded || busy" role="status" class="small-text">正在读取主机状态…</p>
    <p v-else-if="hosts.length === 0" class="small-text">尚未登记独立执行主机。</p>
    <article v-for="host in hosts" :key="host.host_id">
      <header><strong>{{ host.display_name }}</strong><span role="status">{{ statuses[host.preparation_state] }}</span></header>
      <p>{{ host.username }}@{{ host.address }} · 端口 {{ host.port }}</p>
      <p class="small-text">{{ host.detail }}</p>
      <ul>
        <li v-for="space in host.workspaces" :key="space.workspace_id">{{ space.default ? '默认工作区' : '工作区' }} · {{ space.path }}</li>
      </ul>
      <template v-if="host.inspection">
        <p>{{ platforms[host.inspection.platform] }} · 处理器架构 {{ host.inspection.arch }}</p>
        <p class="small-text">{{ host.inspection.resources.join('，') }}</p>
        <ul v-if="host.preparation_state !== 'ready'">
          <li v-for="item in host.inspection.components" :key="item">{{ item }}</li>
        </ul>
      </template>
      <p v-if="host.capabilities.includes('host_checked_command')">此主机没有进程沙箱。命令须明确申请无隔离执行，服务端核对权限和初始目录。命令可访问普通账户有权访问的其他位置。</p>
      <p v-if="host.preparation_state === 'ready'">可用能力 · {{ host.capabilities.map(key => capabilities[key]).filter(Boolean).join('、') }}</p>
      <details :open="host.preparation_state === 'registered'">
        <summary>连接身份及项目公钥</summary>
        <p>主机编号 {{ host.host_id }} · 连接代次 {{ host.connection_generation }}</p>
        <p>已核对指纹 {{ host.host_key_sha256 }}</p>
        <label>请将此公钥登记到目标登录账户
          <textarea readonly rows="3" :value="host.public_key" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
        </label>
      </details>
      <div class="host-actions">
        <button v-if="!isWorking(host) && host.preparation_state !== 'ready'" type="button" class="outline-button"
          :disabled="disabled || busy" @click="request('inspect',{host_id:host.host_id})">检查主机</button>
        <button v-if="host.preparation_state === 'inspected'" type="button" class="save-button" :disabled="disabled || busy" @click="prepare(host)">准备环境</button>
        <button type="button" class="outline-button" :disabled="disabled || busy || isWorking(host)" @click="remove(host)">移除主机</button>
      </div>
    </article>
  </section>
</template>

<style scoped>
.execution-hosts { min-width: 0; overflow-wrap: anywhere; }
header,.host-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
header { justify-content: space-between; }
h3 { margin: 0; font-size: var(--font-section); }
article,fieldset { border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin: 14px 0 0; min-width: 0; }
fieldset { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,210px),1fr)); gap: 12px; }
.wide { grid-column: 1 / -1; }
label { display: grid; min-width: 0; gap: 6px; }
input,textarea { width: 100%; box-sizing: border-box; min-width: 0; }
textarea { resize: vertical; padding: 8px; border: 1px solid var(--line); border-radius: 8px; color: inherit; background: transparent; }
p,ul { margin: 9px 0; }
.small-text,details { color: var(--muted); }
details { margin-bottom: 12px; }
summary { cursor: pointer; }
.host-error { color: var(--danger, #bf4747); }
</style>
