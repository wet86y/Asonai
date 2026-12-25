import { describe, it, expect } from 'vitest'
import { readRootPermissions, rootPermissionScope, validRootPermissionRequest } from './root-permissions'
const snapshot = {voice_session_id:'voice',dsh_session_id:'root',epoch:1,revision:3,preset:'workspace-write'}
describe('根权限协议', () => {
  it('未知、错误身份、自动审核和非整数修订不得显示为工作区权限', () => {
    for (const value of [null, {}, {...snapshot,preset:'auto'}, {...snapshot,epoch:0}, {...snapshot,revision:NaN}, {...snapshot,revision:true}, {...snapshot,extra:1}]) expect(readRootPermissions(value)).toBeNull()
    expect(readRootPermissions(snapshot)).toEqual(snapshot)
    expect(rootPermissionScope(readRootPermissions(snapshot))).not.toBe(rootPermissionScope(readRootPermissions({...snapshot,epoch:2})))
  })
  it('写入必须携带原绑定和预期修订，不允许任意会话地址或额外参数', () => {
    const request = {voice_session_id:'voice',dsh_session_id:'root',epoch:1,expected_revision:3,preset:'danger-full-access',request_id:'write-1'}
    expect(validRootPermissionRequest(request)).toBe(true)
    for (const value of [{...request,expected_revision:-1},{...request,preset:'read-only'},{...request,request_id:''},{...request,url:'http://other'}]) expect(validRootPermissionRequest(value)).toBe(false)
  })
})
