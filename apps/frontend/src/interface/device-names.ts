import { inject, provide, type InjectionKey } from 'vue'

/** 设备名称只作展示，正式入口注入设备层的解析器；展示组件不接入真实连接。 */
const key: InjectionKey<(id: string) => string> = Symbol('device-names')
export function provideDeviceNames(resolve: (id: string) => string) { provide(key, resolve) }
export function useDeviceNames() { return inject(key, id => id === 'server' ? '服务端' : id) }
