/** 官方浏览器对象只用 Buffer（字节容器）校验标准 Base64（编码文本），此处不暴露系统对象。 */
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
export const Buffer = {
  from(value: string, encoding: string) {
    const pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
    const tail = value.endsWith('==') ? alphabet.indexOf(value.at(-3)!) % 16 === 0
      : value.endsWith('=') ? alphabet.indexOf(value.at(-2)!) % 4 === 0 : true
    const valid = encoding === 'base64' && pattern.test(value) && tail
    return { toString: () => valid ? value : '' }
  },
}
