import { describe, it, expect, vi } from 'vitest'
import { createMockContext } from '../../helpers/mock-plugin-context'
import type { PluginMainModule } from '@workavatar/plugin-sdk'
import {
  extractText,
  isUserAllowed,
  normalizeAllowedUsers,
  splitText,
  stripMentions,
} from '../../../feishu-bridge/src/main/message-utils'

describe('feishu message utils', () => {
  it('解析文本消息 content', () => {
    expect(extractText(JSON.stringify({ text: '你好' }))).toBe('你好')
    expect(extractText('not-json')).toBe('')
    expect(extractText(undefined)).toBe('')
    expect(extractText(JSON.stringify({ image_key: 'img' }))).toBe('')
  })

  it('去掉群聊 @ 占位符', () => {
    expect(stripMentions('@_user_1 帮我写周报  @_user_2')).toBe('帮我写周报')
    expect(stripMentions('  普通消息  ')).toBe('普通消息')
  })

  it('归一化用户白名单', () => {
    expect(normalizeAllowedUsers('ou_a\nou_b, ou_a;on_c')).toEqual(['ou_a', 'ou_b', 'on_c'])
    expect(normalizeAllowedUsers(['ou_a', ' ou_a ', ''])).toEqual(['ou_a'])
    expect(normalizeAllowedUsers(undefined)).toEqual([])
  })

  it('白名单匹配 open_id / union_id / user_id', () => {
    expect(isUserAllowed({ open_id: 'ou_a' }, [])).toBe(true)
    expect(isUserAllowed({ open_id: 'ou_a' }, ['ou_a'])).toBe(true)
    expect(isUserAllowed({ user_id: 'u_1' }, ['u_1'])).toBe(true)
    expect(isUserAllowed({ open_id: 'ou_b' }, ['ou_a'])).toBe(false)
    expect(isUserAllowed(undefined, ['ou_a'])).toBe(false)
  })

  it('按长度切分长文本', () => {
    expect(splitText('abcdef', 2)).toEqual(['ab', 'cd', 'ef'])
    expect(splitText('', 10)).toEqual([''])
  })
})

async function setup(): Promise<{ mod: PluginMainModule; mock: ReturnType<typeof createMockContext> }> {
  vi.resetModules()
  const mod = await import('../../../feishu-bridge/src/main/index') as PluginMainModule
  const mock = createMockContext('feishu-bridge')
  await mod.activate(mock.ctx)
  return { mod, mock }
}

function handler(mock: ReturnType<typeof createMockContext>, channel: string) {
  return mock.ipc.handlers.get(channel)! as (payload?: unknown) => Promise<unknown> | unknown
}

describe('feishu-bridge activate', () => {
  it('注册配置相关 IPC，默认未启用', async () => {
    const { mock } = await setup()
    expect(handler(mock, 'config-get')).toBeTypeOf('function')
    expect(handler(mock, 'config-save')).toBeTypeOf('function')
    expect(handler(mock, 'test-connection')).toBeTypeOf('function')

    const info = await handler(mock, 'config-get')() as any
    expect(info.config.enabled).toBe(false)
    expect(info.hasSecret).toBe(false)
    expect(info.status.state).toBe('disabled')
  })

  it('保存配置与密钥（密钥不落到插件 KV）', async () => {
    const { mock } = await setup()
    const saved = await handler(mock, 'config-save')({
      appId: ' cli_demo ',
      enabled: true,
      employeeId: 'emp-1',
      allowedUsers: 'ou_a\nou_b',
      appSecret: 's3cret',
    }) as any

    expect(saved.config.appId).toBe('cli_demo')
    expect(saved.config.allowedUsers).toEqual(['ou_a', 'ou_b'])
    expect(saved.hasSecret).toBe(true)
    expect(JSON.stringify(await mock.ctx.storage.get('config'))).not.toContain('s3cret')

    const info = await handler(mock, 'config-get')() as any
    expect(info.hasSecret).toBe(true)
    expect(info.config.employeeId).toBe('emp-1')
  })

  it('清除密钥会同时停用连接', async () => {
    const { mock } = await setup()
    await handler(mock, 'config-save')({
      appId: 'cli_demo',
      enabled: true,
      employeeId: 'emp-1',
      appSecret: 's3cret',
    })
    await handler(mock, 'config-clear-secret')()
    const info = await handler(mock, 'config-get')() as any
    expect(info.hasSecret).toBe(false)
    expect(info.config.enabled).toBe(false)
  })

  it('员工下拉映射 id 与名称', async () => {
    const { mock } = await setup()
    ;(mock.services.data!.query as any).mockResolvedValueOnce([
      { id: 'emp-1', name: '周报助手' },
      { id: 'emp-2', name: '' },
      { name: '缺少 id' },
    ])
    const options = await handler(mock, 'employee-options')() as any[]
    expect(options).toEqual([
      { value: 'emp-1', label: '周报助手' },
      { value: 'emp-2', label: 'emp-2' },
    ])
  })
})
