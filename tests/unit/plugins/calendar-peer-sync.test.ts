import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createMockContext } from '../../helpers/mock-plugin-context'

// mock electron（index → outlook-auth 依赖 BrowserWindow）
vi.mock('electron', () => ({
  app: { getPath: () => '/mock' },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    loadURL() {}
    loadFile() {}
    on() {}
    once() {}
    close() {}
    destroy() {}
    isDestroyed() { return true }
    isVisible() { return false }
    show() {}
    hide() {}
    setSize() {}
    webContents = { send: vi.fn() }
  },
  shell: { openExternal: vi.fn(async () => {}) },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
}))

/**
 * 日历多设备同步：主机端协议（push/pull/merge、冲突、墓碑、去重）与客户端 outbox 行为。
 */
let mock: ReturnType<typeof createMockContext>
let mod: typeof import('../../../calendar/src/main/index')

async function loadPlugin() {
  vi.resetModules()
  const m = await import('../../../calendar/src/main/index')
  m.activate(mock.ctx)
  return m
}

function call(channel: string, payload?: unknown): any {
  const handler = mock.ipc.handlers.get(channel)
  if (!handler) throw new Error(`missing handler: ${channel}`)
  return handler(payload)
}

function makeEventData(id: string, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000)
  return {
    id,
    title: '来自客户端',
    description: '',
    start_at: now + 3600,
    end_at: now + 7200,
    all_day: false,
    tzid: 'Asia/Shanghai',
    color: 'blue',
    recurrence_rule: null,
    reminders: [-10],
    employee_id: null,
    source: 'user',
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function findEvent(id: string): any {
  return call('list-events', { start_at: 1, end_at: 4_000_000_000 }).find((e: any) => e.id === id)
}

function findTodo(id: string): any {
  return call('list-todos', {}).find((t: any) => t.id === id)
}

async function pushChanges(changes: any[]) {
  return call('peer-hub-push', { changes })
}

describe('calendar 多设备同步（主机协议）', () => {
  beforeEach(async () => {
    mock = createMockContext('calendar')
    mod = await loadPlugin()
  })

  afterEach(() => {
    try { mod.deactivate() } catch { /* ignore */ }
  })

  it('主机本地变更分配 seq，可按游标增量拉取', async () => {
    const created = await call('create-event', {
      title: '主机日程', start_at: 1700000000, end_at: 1700003600,
    })
    expect(created.error).toBeUndefined()
    const pull1 = await call('peer-hub-pull', { cursor: 0 })
    expect(pull1.reset).toBe(false)
    expect(pull1.items.length).toBe(1)
    expect(pull1.items[0].id).toBe(created.id)
    expect(pull1.items[0].type).toBe('event')
    expect(pull1.items[0].deleted).toBe(false)
    expect(pull1.items[0].seq).toBeGreaterThan(0)
    expect(pull1.seq).toBe(pull1.items[0].seq)

    const pull2 = await call('peer-hub-pull', { cursor: pull1.seq })
    expect(pull2.items.length).toBe(0)
    expect(pull2.has_more).toBe(false)
  })

  it('推送新记录：applied 并落库；相同内容重复推送为 unchanged', async () => {
    const data = makeEventData('client-ev-0001')
    const res = await pushChanges([
      { type: 'event', id: data.id, op: 'upsert', base_seq: 0, updated_at: data.updated_at, data },
    ])
    expect(res.results.length).toBe(1)
    expect(res.results[0].status).toBe('applied')
    const record = res.results[0].record
    expect(record.deleted).toBe(false)
    expect(record.seq).toBeGreaterThan(0)
    const local = findEvent(data.id)
    expect(local).toBeTruthy()
    expect(local.title).toBe('来自客户端')

    const res2 = await pushChanges([
      { type: 'event', id: data.id, op: 'upsert', base_seq: 0, updated_at: data.updated_at, data },
    ])
    expect(res2.results[0].status).toBe('unchanged')
    expect(res2.results[0].record.seq).toBe(record.seq)
  })

  it('base_seq 匹配时应用改动，并把 updated_at 归一为严格增长', async () => {
    const created = await call('create-event', {
      title: '原始标题', start_at: 1700000000, end_at: 1700003600,
    })
    const pulled = await call('peer-hub-pull', { cursor: 0 })
    const item = pulled.items.find((i: any) => i.id === created.id)
    expect(item).toBeTruthy()

    const data = makeEventData(created.id, {
      title: '客户端改名',
      start_at: 1700000000,
      end_at: 1700003600,
      updated_at: 1,
    })
    const res = await pushChanges([
      { type: 'event', id: created.id, op: 'upsert', base_seq: item.seq, updated_at: 1, data },
    ])
    expect(res.results[0].status).toBe('applied')
    expect(res.results[0].record.updated_at).toBeGreaterThan(created.updated_at)
    const local = findEvent(created.id)
    expect(local.title).toBe('客户端改名')
    expect(local.updated_at).toBe(res.results[0].record.updated_at)
  })

  it('并发冲突 LWW：旧改动被主机拒绝，较新改动胜出', async () => {
    const created = await call('create-event', {
      title: '主机版本', start_at: 1700000000, end_at: 1700003600,
    })
    const pulled = await call('peer-hub-pull', { cursor: 0 })
    const item = pulled.items.find((i: any) => i.id === created.id)
    const hubUpdated = created.updated_at

    // base_seq 不匹配 + updated_at 更旧 → 主机胜出（平局也主机胜出）
    const staleData = makeEventData(created.id, {
      title: '过期编辑', start_at: 1700000000, end_at: 1700003600, updated_at: hubUpdated - 100,
    })
    const res1 = await pushChanges([
      { type: 'event', id: created.id, op: 'upsert', base_seq: item.seq + 99, updated_at: hubUpdated - 100, data: staleData },
    ])
    expect(res1.results[0].status).toBe('conflict-resolved')
    expect(res1.results[0].record.data.title).toBe('主机版本')
    expect(findEvent(created.id).title).toBe('主机版本')

    // base_seq 不匹配但 updated_at 更新 → 客户端胜出
    const freshData = makeEventData(created.id, {
      title: '新编辑', start_at: 1700000000, end_at: 1700003600, updated_at: hubUpdated + 100,
    })
    const res2 = await pushChanges([
      { type: 'event', id: created.id, op: 'upsert', base_seq: item.seq + 99, updated_at: hubUpdated + 100, data: freshData },
    ])
    expect(res2.results[0].status).toBe('applied')
    expect(findEvent(created.id).title).toBe('新编辑')
  })

  it('删除写墓碑并随增量下发；更新的编辑可复活', async () => {
    const created = await call('create-event', {
      title: '将被删除', start_at: 1700000000, end_at: 1700003600,
    })
    const pulled = await call('peer-hub-pull', { cursor: 0 })
    const item = pulled.items.find((i: any) => i.id === created.id)
    const deletedAt = created.updated_at + 10
    const del = await pushChanges([
      { type: 'event', id: created.id, op: 'delete', base_seq: item.seq, updated_at: deletedAt, deleted_at: deletedAt },
    ])
    expect(del.results[0].status).toBe('applied')
    expect(del.results[0].record.deleted).toBe(true)
    expect(findEvent(created.id)).toBeUndefined()

    const pullAfter = await call('peer-hub-pull', { cursor: 0 })
    const tomb = pullAfter.items.find((i: any) => i.id === created.id)
    expect(tomb).toBeTruthy()
    expect(tomb.deleted).toBe(true)

    // 删除之后的新编辑（updated_at 大于 deleted_at）→ 复活
    const revive = makeEventData(created.id, {
      title: '复活标题', start_at: 1700000000, end_at: 1700003600,
      created_at: created.created_at, updated_at: deletedAt + 200,
    })
    const res = await pushChanges([
      { type: 'event', id: created.id, op: 'upsert', base_seq: 0, updated_at: deletedAt + 200, data: revive },
    ])
    expect(res.results[0].status).toBe('applied')
    expect(res.results[0].record.deleted).toBe(false)
    expect(findEvent(created.id).title).toBe('复活标题')
  })

  it('删除冲突：删除时间早于主机编辑时间时保留主机版本', async () => {
    const created = await call('create-event', {
      title: '保留版本', start_at: 1700000000, end_at: 1700003600,
    })
    const pulled = await call('peer-hub-pull', { cursor: 0 })
    const item = pulled.items.find((i: any) => i.id === created.id)
    const oldDelete = created.updated_at - 100
    const res = await pushChanges([
      { type: 'event', id: created.id, op: 'delete', base_seq: item.seq + 7, updated_at: oldDelete, deleted_at: oldDelete },
    ])
    expect(res.results[0].status).toBe('conflict-resolved')
    expect(res.results[0].record.deleted).toBe(false)
    expect(findEvent(created.id)).toBeTruthy()
  })

  it('首次合并：自然键去重 + 新增 + 同 id 取较新版本', async () => {
    const startAt = 1700000000
    const hubEvent = await call('create-event', { title: '重复日程', start_at: startAt, end_at: startAt + 3600 })
    const now = Math.floor(Date.now() / 1000)
    const dupEvent = makeEventData('dup-1', { title: '重复日程', start_at: startAt, end_at: startAt + 3600, updated_at: hubEvent.updated_at - 5 })
    const newEvent = makeEventData('new-1', { title: '客户端独有', start_at: startAt + 7200, end_at: startAt + 10800, updated_at: now + 5 })
    const newTodo = {
      id: 'todo-1', title: '客户端待办', description: '', due_at: startAt + 86400, tzid: 'Asia/Shanghai',
      priority: 'high', status: 'pending', recurrence_rule: null, reminders: [-30],
      started_at: null, completed_at: null, employee_id: null, source: 'user', created_at: now, updated_at: now + 5,
    }
    // 同 id 更新的客户端版本（updated_at 比主机新）
    const hubVersionClient = { ...hubEvent, title: '重复日程-新标题', updated_at: hubEvent.updated_at + 500 }
    const res = await call('peer-hub-merge', {
      items: [
        { type: 'event', id: 'dup-1', updated_at: hubEvent.updated_at - 5, data: dupEvent },
        { type: 'event', id: 'new-1', updated_at: now + 5, data: newEvent },
        { type: 'todo', id: 'todo-1', updated_at: now + 5, data: newTodo },
        { type: 'event', id: hubEvent.id, updated_at: hubEvent.updated_at + 500, data: hubVersionClient },
      ],
    })
    expect(res.summary.deduped).toBe(1)
    expect(res.summary.added).toBe(2)
    expect(res.summary.updated).toBe(1)
    const ids = res.snapshot.map((r: any) => r.id)
    expect(ids).toContain(hubEvent.id)
    expect(ids).toContain('new-1')
    expect(ids).toContain('todo-1')
    expect(ids).not.toContain('dup-1')
    expect(findEvent('dup-1')).toBeUndefined()
    expect(findEvent(hubEvent.id).title).toBe('重复日程-新标题')
    expect(findEvent('new-1')).toBeTruthy()
    expect(findTodo('todo-1').title).toBe('客户端待办')
    expect(res.snapshot.find((r: any) => r.id === 'new-1').data.title).toBe('客户端独有')
  })

  it('首次合并去重时保留较新的重复项内容', async () => {
    const startAt = 1700000000
    const hubEvent = await call('create-event', { title: '去重日程', start_at: startAt, end_at: startAt + 3600 })
    const now = Math.floor(Date.now() / 1000)
    const dup = makeEventData('dup-newer', {
      title: '去重日程',
      description: 'B端较新描述',
      start_at: startAt,
      end_at: startAt + 3600,
      updated_at: hubEvent.updated_at + 50,
    })
    const res = await call('peer-hub-merge', {
      items: [{ type: 'event', id: 'dup-newer', updated_at: hubEvent.updated_at + 50, data: dup }],
    })
    expect(res.summary.deduped).toBe(1)
    expect(res.summary.updated).toBe(1)
    expect(res.summary.added).toBe(0)
    expect(findEvent('dup-newer')).toBeUndefined()
    const merged = findEvent(hubEvent.id)
    expect(merged.description).toBe('B端较新描述')
    const snap = res.snapshot.find((r: any) => r.id === hubEvent.id)
    expect(snap.data.description).toBe('B端较新描述')
  })

  it('游标超过主机 seq 时返回 reset', async () => {
    const res = await call('peer-hub-pull', { cursor: 100 })
    expect(res.reset).toBe(true)
    expect(res.items.length).toBe(0)
  })
})

describe('calendar 多设备同步（客户端配置 / outbox）', () => {
  beforeEach(async () => {
    mock = createMockContext('calendar')
    mod = await loadPlugin()
  })

  afterEach(() => {
    try { mod.deactivate() } catch { /* ignore */ }
  })

  it('配置校验与地址规范化', async () => {
    const bad = await call('peer-set-config', { enabled: true, address: 'invalid address' })
    expect(bad.error).toBeTruthy()

    const ok = await call('peer-set-config', { enabled: true, address: '192.168.1.10:47820/WorkAvatar', interval_min: 5 })
    expect(ok.error).toBeUndefined()
    expect(ok.address).toBe('https://192.168.1.10:47820')
    expect(ok.interval_min).toBe(5)
    expect(ok.enabled).toBe(true)
    expect(ok.paired).toBe(false)
    expect(ok.is_client).toBe(false)

    const syncRes = await call('peer-sync-now')
    expect(syncRes.error).toBeTruthy()

    const noCode = await call('peer-pair', { address: '192.168.1.10:47820', code: '' })
    expect(noCode.error).toBeTruthy()
  })

  it('配对后本地改动进入 outbox，连续编辑逻辑时钟递增，删除记录为 delete', async () => {
    await call('peer-set-config', { enabled: true, address: '192.168.1.10:47820' })
    const raw = mock.dbs.get('index')!
    raw.prepare(
      `INSERT INTO plugin_kv (key, value) VALUES ('calendar_peer_auth', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(JSON.stringify({ cookie: 'wa_web=dev1.secret', user_agent: 'WorkAvatar-CalendarSync/1.0', paired_at: 1 }))

    let status = await call('peer-status')
    expect(status.is_client).toBe(true)
    expect(status.paired).toBe(true)
    expect(status.outbox_count).toBe(0)

    const created = await call('create-event', { title: '本地新增', start_at: 1700000000, end_at: 1700003600 })
    status = await call('peer-status')
    expect(status.outbox_count).toBe(1)
    const first = raw.prepare(
      `SELECT * FROM calendar_peer_outbox WHERE item_type = 'event' AND item_id = ?`
    ).get(created.id) as any
    expect(first.op).toBe('upsert')
    expect(first.base_seq).toBe(0)

    await call('update-event', { id: created.id, title: '本地修改' })
    const second = raw.prepare(
      `SELECT * FROM calendar_peer_outbox WHERE item_type = 'event' AND item_id = ?`
    ).get(created.id) as any
    expect(second.op).toBe('upsert')
    expect(second.updated_at).toBeGreaterThan(first.updated_at)
    expect(second.base_seq).toBe(first.base_seq)
    status = await call('peer-status')
    expect(status.outbox_count).toBe(1)

    await call('delete-event', { id: created.id })
    const third = raw.prepare(
      `SELECT * FROM calendar_peer_outbox WHERE item_type = 'event' AND item_id = ?`
    ).get(created.id) as any
    expect(third.op).toBe('delete')
    expect(third.updated_at).toBeGreaterThan(second.updated_at)
  })

  it('修改地址会清除配对凭证与待推送队列', async () => {
    await call('peer-set-config', { enabled: true, address: '192.168.1.10:47820' })
    const raw = mock.dbs.get('index')!
    raw.prepare(
      `INSERT INTO plugin_kv (key, value) VALUES ('calendar_peer_auth', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(JSON.stringify({ cookie: 'wa_web=dev1.secret', user_agent: 'WorkAvatar-CalendarSync/1.0', paired_at: 1 }))
    await call('create-event', { title: '待推送', start_at: 1700000000, end_at: 1700003600 })
    expect((await call('peer-status')).outbox_count).toBe(1)

    const changed = await call('peer-set-config', { address: '192.168.1.20:47820' })
    expect(changed.address).toBe('https://192.168.1.20:47820')
    expect(changed.paired).toBe(false)
    expect(changed.is_client).toBe(false)
    expect(changed.outbox_count).toBe(0)
  })
})
