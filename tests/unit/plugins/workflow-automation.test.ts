import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockContext } from '../../helpers/mock-plugin-context'

/**
 * workflow 插件内的自动化模块单测：验证 IPC 注册、agent 工具与调度接入。
 * 插件入口有模块级状态，用 vi.resetModules + 动态 import 隔离。
 */

async function loadPlugin() {
  vi.resetModules()
  return import('../../../workflow/src/main/index')
}

/** 宿主不会在单测里自动跑 migrations，须手动执行（与生产顺序一致：先迁移后 activate） */
function activateWithMigrations(
  mod: Awaited<ReturnType<typeof loadPlugin>>,
  mock: ReturnType<typeof createMockContext>,
): void {
  for (const m of mod.migrations ?? []) {
    m.run({ storage: mock.ctx.storage, logger: mock.ctx.services.logger })
  }
  mod.activate(mock.ctx)
}

describe('workflow 插件 / 自动化模块 activate', () => {
  let mock: ReturnType<typeof createMockContext>

  beforeEach(() => {
    mock = createMockContext('workflow')
  })

  it('注册 11 个自动化 IPC handler', async () => {
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    const channels = ['list-tasks', 'get-task', 'create-task', 'update-task', 'delete-task', 'toggle-task',
      'run-now', 'preview-runs', 'list-runs', 'delete-run', 'clear-runs']
    for (const c of channels) {
      expect(mock.ipc.handlers.has(c)).toBe(true)
    }
  })

  it('注册 8 个自动化 agent 工具', async () => {
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    const ids = mock.contributions.agentTools.map(t => t.id)
    expect(ids).toContain('automation_task_list')
    expect(ids).toContain('automation_task_create')
    expect(ids).toContain('automation_run_list')
    expect(ids.filter(id => id.startsWith('automation_'))).toHaveLength(8)
  })

  it('订阅 conversation:deleted 和 model:renamed 事件', async () => {
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    const events = mock.events.subscriptions.map(s => s.event)
    expect(events).toContain('conversation:deleted')
    expect(events).toContain('model:renamed')
  })

  it('调用 scheduler.every 启动调度', async () => {
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    // scheduler.start() 是异步的，activate 不 await，需等待微任务完成
    await new Promise((r) => setTimeout(r, 0))
    expect(mock.services.scheduler!.every).toHaveBeenCalled()
  })

  it('deactivate 清理订阅与调度', async () => {
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    expect(() => mod.deactivate()).not.toThrow()
  })
})

describe('workflow 插件 / 自动化 IPC handler', () => {
  let mock: ReturnType<typeof createMockContext>

  beforeEach(async () => {
    mock = createMockContext('workflow')
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
  })

  it('create-task 校验必填字段', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ title: 'x' }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('create-task 成功创建任务', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({
      title: '测试任务',
      prompt: '帮我整理文档',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    }) as { id?: string; error?: string }
    expect(res.error).toBeUndefined()
    expect(res.id).toBeTruthy()
    // 创建后广播 data-changed
    expect(mock.ipc.broadcasts.some(b => b.event === 'data-changed')).toBe(true)
  })

  it('list-tasks 返回已创建任务', async () => {
    const create = mock.ipc.handlers.get('create-task')!
    await create({
      title: '任务A',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    })
    const list = mock.ipc.handlers.get('list-tasks')!
    const res = await list({}) as Array<{ title: string }>
    expect(res.length).toBe(1)
    expect(res[0].title).toBe('任务A')
  })

  it('get-task 返回指定任务', async () => {
    const create = mock.ipc.handlers.get('create-task')!
    const created = await create({
      title: '任务B',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    }) as { id: string }
    const get = mock.ipc.handlers.get('get-task')!
    const res = await get(created.id) as { id?: string; error?: string }
    expect(res.id).toBe(created.id)
  })

  it('create-task 持久化授权目录并去重', async () => {
    const create = mock.ipc.handlers.get('create-task')!
    const created = await create({
      title: '任务目录',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
      allowed_dirs: [' /tmp/work ', '/tmp/work', '/tmp/data'],
    }) as { id: string }
    const get = mock.ipc.handlers.get('get-task')!
    const res = await get(created.id) as { allowed_dirs?: string[] }
    expect(res.allowed_dirs).toEqual(['/tmp/work', '/tmp/data'])
  })

  it('toggle-task 切换启用状态', async () => {
    const create = mock.ipc.handlers.get('create-task')!
    const created = await create({
      title: '任务C',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    }) as { id: string }
    const toggle = mock.ipc.handlers.get('toggle-task')!
    const res = await toggle({ id: created.id, enabled: false }) as { is_enabled?: boolean }
    expect(res.is_enabled).toBe(false)
  })

  it('delete-task 删除任务', async () => {
    const create = mock.ipc.handlers.get('create-task')!
    const created = await create({
      title: '任务D',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    }) as { id: string }
    const del = mock.ipc.handlers.get('delete-task')!
    const res = await del({ id: created.id }) as { success?: boolean }
    expect(res.success).toBe(true)
    const list = mock.ipc.handlers.get('list-tasks')!
    const remaining = await list({}) as unknown[]
    expect(remaining.length).toBe(0)
  })
})

describe('workflow 插件 / 自动化 IPC 边界 case', () => {
  let mock: ReturnType<typeof createMockContext>

  beforeEach(async () => {
    mock = createMockContext('workflow')
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
  })

  it('create-task 缺 title 拒绝', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ prompt: 'p', employee_id: 'e', provider_id: 'p', start_at: 1 }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('create-task 缺 prompt 拒绝', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ title: 't', employee_id: 'e', provider_id: 'p', start_at: 1 }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('create-task 缺 employee_id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ title: 't', prompt: 'p', provider_id: 'p', start_at: 1 }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('create-task 缺 provider_id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ title: 't', prompt: 'p', employee_id: 'e', start_at: 1 }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('create-task 缺 start_at 拒绝', async () => {
    const handler = mock.ipc.handlers.get('create-task')!
    const res = await handler({ title: 't', prompt: 'p', employee_id: 'e', provider_id: 'p' }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('update-task 缺 id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('update-task')!
    const res = await handler({ title: 'x' }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('delete-task 缺 id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('delete-task')!
    const res = await handler({}) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('toggle-task 缺 id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('toggle-task')!
    const res = await handler({}) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('toggle-task 不存在的任务返回 null', async () => {
    const handler = mock.ipc.handlers.get('toggle-task')!
    const res = await handler({ id: 'nonexistent', enabled: false })
    expect(res).toBeNull()
  })

  it('run-now 缺 id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('run-now')!
    const res = await handler({}) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('preview-runs 缺 task_id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('preview-runs')!
    const res = await handler({}) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('preview-runs 不存在的任务返回错误', async () => {
    const handler = mock.ipc.handlers.get('preview-runs')!
    const res = await handler({ task_id: 'nonexistent' }) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('delete-run 缺 id 拒绝', async () => {
    const handler = mock.ipc.handlers.get('delete-run')!
    const res = await handler({}) as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('get-task 空 id 返回错误', async () => {
    const handler = mock.ipc.handlers.get('get-task')!
    const res = await handler('') as { error?: string }
    expect(res.error).toBeTruthy()
  })

  it('get-task 不存在的任务返回 null', async () => {
    const handler = mock.ipc.handlers.get('get-task')!
    const res = await handler('nonexistent')
    expect(res).toBeNull()
  })

  it('list-runs 空数据返回空数组', async () => {
    const handler = mock.ipc.handlers.get('list-runs')!
    const res = await handler({}) as unknown[]
    expect(res).toEqual([])
  })

  it('clear-runs 无任务时返回 0', async () => {
    const handler = mock.ipc.handlers.get('clear-runs')!
    const res = await handler({}) as { success?: boolean; count?: number }
    expect(res.success).toBe(true)
    expect(res.count).toBe(0)
  })
})

describe('workflow 插件 / 自动化竞态保护（旧 executor 终态 CAS）', () => {
  let mock: ReturnType<typeof createMockContext>
  let service: any

  beforeEach(async () => {
    mock = createMockContext('workflow')
    const mod = await loadPlugin()
    activateWithMigrations(mod, mock)
    const svcMod = await import('../../../workflow/src/main/automation-service')
    service = svcMod.getAutomationService(mock.ctx)
    // conversation 桥 mock：create 返回固定 id（executeOnce 需 conv.id 落库），其余直通
    ;(mock.services.data!.mutate as ReturnType<typeof vi.fn>).mockImplementation(
      async (_entity: unknown, op?: string) => (op === 'create' ? { id: 'conv-race-1' } : {}),
    )
  })

  function createRaceTask() {
    return service.createTask({
      title: '竞态任务',
      prompt: 'p',
      employee_id: 'emp-1',
      provider_id: 'prov-1',
      start_at: Math.floor(Date.now() / 1000),
    } as Parameters<typeof service.createTask>[0]) as { id: string }
  }

  it('执行窗口内被 recoverOrphanRuns 置 failed：成功分支不覆盖 status、不重发通知', async () => {
    const task = createRaceTask()
    ;(mock.services.execute!.execute as ReturnType<typeof vi.fn>).mockImplementation(
      async (_req: unknown, callbacks?: { onChunk?: (s: string) => void }) => {
        // 模拟重启恢复在执行窗口内抢先清理孤儿 run
        await service.recoverOrphanRuns()
        callbacks?.onChunk?.('ok')
        return {} as never
      },
    )
    const res = await mock.ipc.handlers.get('run-now')!({ id: task.id })
    // 终态 CAS 失败：executor 认输返回 null
    expect(res).toBeNull()
    const runs = service.listRuns({ task_id: task.id }) as Array<{ status: string; error_message?: string }>
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('failed')
    expect(runs[0].error_message).toBe('orphan recovered on startup')
    expect(service.getTask(task.id).last_status).toBe('failed')
    expect(mock.services.notification.notify).not.toHaveBeenCalled()
  })

  it('执行窗口内被 recoverOrphanRuns 置 failed：失败分支不重复覆盖、不进入重试', async () => {
    const task = createRaceTask()
    ;(mock.services.execute!.execute as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        await service.recoverOrphanRuns()
        return {} as never
      },
    )
    const res = await mock.ipc.handlers.get('run-now')!({ id: task.id })
    expect(res).toBeNull()
    const runs = service.listRuns({ task_id: task.id }) as Array<{ status: string; error_message?: string }>
    expect(runs[0].status).toBe('failed')
    // 保持恢复侧错误信息，未被 executor 失败文案覆盖
    expect(runs[0].error_message).toBe('orphan recovered on startup')
  })
})
