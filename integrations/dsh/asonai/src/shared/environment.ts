/** Managed environment（受管环境）：仅由项目 DSH 子进程启动器提供。 */
export const CALLBACK_ORIGIN = process.env.ASONAI_DSH_CALLBACK_ORIGIN ?? ''
export const TOKEN = process.env.ASONAI_DSH_BRIDGE_TOKEN ?? ''
