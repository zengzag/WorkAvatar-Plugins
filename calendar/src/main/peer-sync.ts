/**
 * 日历多设备同步服务（主机 / 客户端一体，同一套插件代码）。
 * - 主机端（A，通常登录 Outlook 的机器）：始终可用，无需开关。维护本地变更的单调序号 seq 与
 *   删除墓碑，向已配对客户端提供 peer-hub-pull / peer-hub-push / peer-hub-merge 三个通道，
 *   复用宿主「远程访问」网关（HTTPS + WebSocket，设备凭证 Cookie 鉴权）作为传输层。
 * - 客户端（B）：在设置中填写主机远程地址与配对码，经网关 /api/login 换取设备凭证，
 *   本地改动经 outbox 防抖推送，随后拉取主机增量；并按间隔定时同步。
 * - 记录标识：沿用插件原有的 24 位随机 id 作为全局身份；rev 为业务字段规范化哈希（幂等/无变化判断）；
 *   seq 由主机单调分配；冲突采用 LWW（updated_at 比较，主机胜平局）；删除以墓碑传播。
 * - 提醒表（calendar_reminders）为派生数据不参与同步，远端写入后由日历服务重建。
 */
import type { PluginContext, PluginDatabase } from '@workavatar/plugin-sdk'
import { getCalendarService } from './calendar-service'
import type { CalendarChangeEvent, CalendarEvent, CalendarTodo } from './calendar-service'
import {
  computeRev,
  naturalKey,
  normalizePeerAddress,
  sanitizeEventData,
  sanitizeTodoData,
} from './peer-protocol'
import type {
  PeerItemType,
  PeerRecord,
  PeerPushChange,
  PeerPushResult,
  PeerPullResponse,
  PeerMergeItem,
  PeerMergeResponse,
} from './peer-protocol'
import { loginPeer, PeerWsClient, PeerTransportError, PEER_USER_AGENT } from './peer-transport'

const CONFIG_KEY = 'calendar_peer_config'
const AUTH_KEY = 'calendar_peer_auth'
const STATE_KEY = 'calendar_peer_state'
const SEQ_KEY = 'calendar_peer_seq'

const DEFAULT_INTERVAL_MIN = 10
const DEBOUNCE_MS = 1500
const STARTUP_SYNC_DELAY_MS = 4000
const PULL_LIMIT = 500

export interface PeerClientConfig {
  enabled: boolean
  address: string
  interval_min: number
}

interface PeerAuth {
  cookie: string
  user_agent: string
  paired_at: number
}

export interface PeerSyncSummary {
  mode: 'merge' | 'delta'
  pushed: number
  pulled: number
  conflicts: number
  deleted: number
  merged_added: number
  merged_updated: number
  merged_deleted: number
  merged_deduped: number
  synced_at: number
}

interface PeerState {
  cursor: number
  initialized: boolean
  last_sync_at: number | null
  last_error: string | null
  last_result: PeerSyncSummary | null
}

export interface PeerSyncStatus {
  enabled: boolean
  address: string
  interval_min: number
  paired: boolean
  syncing: boolean
  initialized: boolean
  cursor: number
  last_sync_at: number | null
  last_error: string | null
  last_result: PeerSyncSummary | null
  outbox_count: number
  is_client: boolean
}

interface PushOutcome {
  status: 'applied' | 'conflict-resolved' | 'unchanged'
  applied: boolean
  record: PeerRecord
}

const nowSec = () => Math.floor(Date.now() / 1000)

export class PeerSyncService {
  private db: PluginDatabase
  private syncing = false
  private seqCache: number | null = null
  private timerJob: string | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private activeWs: PeerWsClient | null = null
  private pendingEventChanged = false
  private pendingTodoChanged = false
  /** 主机应用了客户端改动后的回调（由 index.ts 注入：触发 Outlook 同步） */
  onHubRemoteApplied: (() => void) | null = null

  constructor(private ctx: PluginContext) {
    this.db = ctx.storage.openSqlite('index')
    this.ensureTables()
  }

  private ensureTables(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS plugin_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_peer_items (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        sync_seq INTEGER NOT NULL DEFAULT 0,
        rev TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (item_type, item_id)
      );
      CREATE TABLE IF NOT EXISTS calendar_peer_tombstone (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (item_type, item_id)
      );
      CREATE TABLE IF NOT EXISTS calendar_peer_outbox (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        op TEXT NOT NULL,
        base_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (item_type, item_id)
      );
    `)
  }

  // ====== KV 持久化 ======

  private readJson<T>(key: string, defaults: T): T {
    try {
      const row = this.db.prepare('SELECT value FROM plugin_kv WHERE key = ?').get(key) as { value?: string } | undefined
      if (!row?.value) return defaults
      const parsed = JSON.parse(row.value)
      if (parsed && typeof parsed === 'object' && defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
        return { ...(defaults as any), ...parsed }
      }
      return parsed as T
    } catch {
      return defaults
    }
  }

  private writeJson(key: string, value: unknown): void {
    this.db.prepare(
      `INSERT INTO plugin_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(key, JSON.stringify(value))
  }

  getConfig(): PeerClientConfig {
    const raw = this.readJson<PeerClientConfig>(CONFIG_KEY, { enabled: false, address: '', interval_min: DEFAULT_INTERVAL_MIN })
    const interval = Number(raw.interval_min)
    return {
      enabled: !!raw.enabled,
      address: typeof raw.address === 'string' ? raw.address : '',
      interval_min: Number.isFinite(interval) ? Math.max(1, Math.min(1440, Math.round(interval))) : DEFAULT_INTERVAL_MIN,
    }
  }

  private saveConfig(cfg: PeerClientConfig): void {
    this.writeJson(CONFIG_KEY, cfg)
  }

  private getAuth(): PeerAuth | null {
    const raw = this.readJson<Partial<PeerAuth> | null>(AUTH_KEY, {} as any)
    if (!raw || typeof raw.cookie !== 'string' || !raw.cookie) return null
    return {
      cookie: raw.cookie,
      user_agent: typeof raw.user_agent === 'string' ? raw.user_agent : PEER_USER_AGENT,
      paired_at: Number(raw.paired_at) || 0,
    }
  }

  private saveAuth(auth: PeerAuth): void {
    this.writeJson(AUTH_KEY, auth)
  }

  private clearAuth(): void {
    this.db.prepare('DELETE FROM plugin_kv WHERE key = ?').run(AUTH_KEY)
  }

  private getState(): PeerState {
    const raw = this.readJson<PeerState>(STATE_KEY, {
      cursor: 0, initialized: false, last_sync_at: null, last_error: null, last_result: null,
    })
    return {
      cursor: Number(raw.cursor) || 0,
      initialized: !!raw.initialized,
      last_sync_at: typeof raw.last_sync_at === 'number' ? raw.last_sync_at : null,
      last_error: typeof raw.last_error === 'string' ? raw.last_error : null,
      last_result: raw.last_result && typeof raw.last_result === 'object' ? raw.last_result : null,
    }
  }

  private saveState(state: PeerState): void {
    this.writeJson(STATE_KEY, state)
  }

  // ====== 主机序号 ======

  private getSeq(): number {
    if (this.seqCache != null) return this.seqCache
    try {
      const row = this.db.prepare('SELECT value FROM plugin_kv WHERE key = ?').get(SEQ_KEY) as { value?: string } | undefined
      const n = Number(row?.value || 0)
      this.seqCache = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    } catch {
      this.seqCache = 0
    }
    return this.seqCache
  }

  private nextSeq(): number {
    const next = this.getSeq() + 1
    this.seqCache = next
    this.db.prepare(
      `INSERT INTO plugin_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(SEQ_KEY, String(next))
    return next
  }

  /** 由客户端模式切回主机模式时，保证本地序号不低于既有元数据序号，避免新变更被旧游标跳过 */
  private ensureSeqFloor(): void {
    try {
      const m1 = (this.db.prepare('SELECT COALESCE(MAX(sync_seq), 0) AS m FROM calendar_peer_items').get() as any)?.m || 0
      const m2 = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM calendar_peer_tombstone').get() as any)?.m || 0
      const floor = Math.max(Number(m1) || 0, Number(m2) || 0, this.getSeq())
      if (floor > this.getSeq()) {
        this.seqCache = floor
        this.db.prepare(
          `INSERT INTO plugin_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run(SEQ_KEY, String(floor))
      }
    } catch { /* ignore */ }
  }

  // ====== 状态 / 生命周期 ======

  isClientActive(): boolean {
    const cfg = this.getConfig()
    return !!(cfg.enabled && cfg.address && this.getAuth()?.cookie)
  }

  getStatus(): PeerSyncStatus {
    const cfg = this.getConfig()
    const auth = this.getAuth()
    const st = this.getState()
    return {
      enabled: cfg.enabled,
      address: cfg.address,
      interval_min: cfg.interval_min,
      paired: !!auth?.cookie,
      syncing: this.syncing,
      initialized: st.initialized,
      cursor: st.cursor,
      last_sync_at: st.last_sync_at,
      last_error: st.last_error,
      last_result: st.last_result,
      outbox_count: this.countOutbox(),
      is_client: !!(cfg.enabled && cfg.address && auth?.cookie),
    }
  }

  private broadcastStatus(): void {
    try {
      this.ctx.ipc.broadcast('peer-sync-changed', this.getStatus())
    } catch { /* ignore */ }
  }

  start(): void {
    this.rescheduleTimer()
    if (this.isClientActive()) {
      const t: any = setTimeout(() => {
        this.startupTimer = null
        if (this.isClientActive()) this.runClientSync('startup').catch(() => { /* ignore */ })
      }, STARTUP_SYNC_DELAY_MS)
      t?.unref?.()
      this.startupTimer = t
    }
  }

  stop(): void {
    this.cancelDebounce()
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.timerJob) {
      try { this.ctx.services.scheduler?.cancel(this.timerJob) } catch { /* ignore */ }
      this.timerJob = null
    }
    try { this.activeWs?.close() } catch { /* ignore */ }
    this.activeWs = null
  }

  private rescheduleTimer(): void {
    if (this.timerJob) {
      try { this.ctx.services.scheduler?.cancel(this.timerJob) } catch { /* ignore */ }
      this.timerJob = null
    }
    const cfg = this.getConfig()
    if (!cfg.enabled || !cfg.address) return
    if (!this.ctx.services.scheduler) return
    const ms = Math.max(1, Math.min(1440, cfg.interval_min || DEFAULT_INTERVAL_MIN)) * 60_000
    this.timerJob = this.ctx.services.scheduler.every(ms, () => {
      if (this.isClientActive()) this.runClientSync('timer').catch(() => { /* ignore */ })
    })
  }

  private scheduleDebouncedSync(): void {
    this.cancelDebounce()
    const t: any = setTimeout(() => {
      this.debounceTimer = null
      if (this.isClientActive()) this.runClientSync('change').catch(() => { /* ignore */ })
    }, DEBOUNCE_MS)
    t?.unref?.()
    this.debounceTimer = t
  }

  private cancelDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  private clearPeerMeta(): void {
    this.db.exec('DELETE FROM calendar_peer_items; DELETE FROM calendar_peer_tombstone;')
  }

  // ====== 客户端配置 / 配对 ======

  setClientConfig(params: any): PeerSyncStatus | { error: string } {
    return this.applyConfig({
      enabled: params?.enabled,
      address: params?.address,
      interval_min: params?.interval_min,
    })
  }

  private applyConfig(partial: { enabled?: boolean; address?: unknown; interval_min?: unknown }): PeerSyncStatus | { error: string } {
    const i18n = this.ctx.services.i18n
    const prev = this.getConfig()
    const next: PeerClientConfig = { ...prev }
    if (partial.enabled !== undefined) next.enabled = !!partial.enabled
    if (partial.interval_min !== undefined) {
      const n = Number(partial.interval_min)
      if (Number.isFinite(n)) next.interval_min = Math.max(1, Math.min(1440, Math.round(n)))
    }
    let addressChanged = false
    if (partial.address !== undefined) {
      const raw = String(partial.address ?? '').trim()
      if (!raw) {
        addressChanged = prev.address !== ''
        next.address = ''
      } else {
        const normalized = normalizePeerAddress(raw)
        if (!normalized) return { error: i18n.t('calendar.peerErrAddressInvalid') }
        addressChanged = prev.address !== normalized
        next.address = normalized
      }
    }
    this.saveConfig(next)
    if (addressChanged) {
      this.clearAuth()
      this.clearOutbox()
      this.clearPeerMeta()
      this.saveState({ cursor: 0, initialized: false, last_sync_at: null, last_error: null, last_result: null })
      this.cancelDebounce()
    }
    if (!next.enabled) {
      this.cancelDebounce()
      this.ensureSeqFloor()
    }
    this.rescheduleTimer()
    if (next.enabled && !addressChanged && this.isClientActive()) this.scheduleDebouncedSync()
    return this.getStatus()
  }

  /** 配对登录并执行首次同步（主机地址 + 一次性/固定配对码） */
  async pair(params: any): Promise<PeerSyncStatus | { error: string }> {
    const i18n = this.ctx.services.i18n
    const cfg = this.getConfig()
    const addressInput = params?.address !== undefined ? params.address : cfg.address
    const normalized = normalizePeerAddress(String(addressInput || ''))
    if (!normalized) return { error: i18n.t('calendar.peerErrAddressInvalid') }
    const code = String(params?.code ?? '').trim()
    if (!code) return { error: i18n.t('calendar.peerErrCodeRequired') }
    const cfgRes = this.applyConfig({ address: normalized, interval_min: params?.interval_min })
    if ('error' in cfgRes) return cfgRes
    try {
      const res = await loginPeer(normalized, code, PEER_USER_AGENT)
      this.saveAuth({ cookie: res.cookie, user_agent: PEER_USER_AGENT, paired_at: nowSec() })
      const cur = this.getConfig()
      if (!cur.enabled) this.saveConfig({ ...cur, enabled: true })
      // 每次配对视为首次连接：重置游标，走一次双向合并（本地数据作为快照参与合并）
      this.saveState({ cursor: 0, initialized: false, last_sync_at: null, last_error: null, last_result: null })
      this.rescheduleTimer()
      await this.runClientSync('pair')
      return this.getStatus()
    } catch (err: any) {
      const msg = this.describeError(err)
      this.saveState({ ...this.getState(), last_error: msg })
      this.broadcastStatus()
      return { error: msg }
    }
  }

  // ====== 客户端同步主流程 ======

  async runClientSync(trigger = 'manual'): Promise<PeerSyncSummary | null> {
    if (this.syncing) return null
    if (!this.isClientActive()) return null
    const cfg = this.getConfig()
    const auth = this.getAuth()
    if (!cfg.address || !auth?.cookie) return null

    this.syncing = true
    this.broadcastStatus()
    const summary: PeerSyncSummary = {
      mode: this.getState().initialized ? 'delta' : 'merge',
      pushed: 0,
      pulled: 0,
      conflicts: 0,
      deleted: 0,
      merged_added: 0,
      merged_updated: 0,
      merged_deleted: 0,
      merged_deduped: 0,
      synced_at: nowSec(),
    }
    let client: PeerWsClient | null = null
    try {
      client = await PeerWsClient.connect(cfg.address, auth.cookie, auth.user_agent || PEER_USER_AGENT)
      this.activeWs = client
      if (!this.getState().initialized) {
        await this.runMerge(client, summary)
      } else {
        await this.pushOutbox(client, summary)
        const pullRes = await this.pullDelta(client, summary)
        if (pullRes.reset) {
          summary.mode = 'merge'
          await this.runMerge(client, summary)
        }
      }
      summary.synced_at = nowSec()
      const st = this.getState()
      this.saveState({
        ...st,
        last_sync_at: summary.synced_at,
        last_error: null,
        last_result: { ...summary },
      })
      this.ctx.services.logger.info(
        `Calendar peer sync (${trigger}) done: mode=${summary.mode} pushed=${summary.pushed} pulled=${summary.pulled} conflicts=${summary.conflicts}`
      )
    } catch (err: any) {
      const isAuth = err instanceof PeerTransportError && err.code === 'AUTH'
      if (isAuth) {
        this.clearAuth()
        this.saveState({
          ...this.getState(),
          initialized: false,
          cursor: 0,
          last_error: this.ctx.services.i18n.t('calendar.peerErrAuthExpired'),
        })
      } else {
        const msg = this.describeError(err)
        this.ctx.services.logger.warn(`Calendar peer sync (${trigger}) failed:`, msg, err?.message || '')
        this.saveState({ ...this.getState(), last_error: msg })
      }
      return null
    } finally {
      this.activeWs = null
      try { client?.close() } catch { /* ignore */ }
      this.syncing = false
      this.flushPendingDataChanged()
      this.broadcastStatus()
    }
    return summary
  }

  private flushPendingDataChanged(): void {
    if (this.pendingEventChanged) {
      this.pendingEventChanged = false
      try { this.ctx.ipc.broadcast('data-changed', { scope: 'event', ts: Date.now() }) } catch { /* ignore */ }
    }
    if (this.pendingTodoChanged) {
      this.pendingTodoChanged = false
      try { this.ctx.ipc.broadcast('data-changed', { scope: 'todo', ts: Date.now() }) } catch { /* ignore */ }
    }
  }

  private markRemoteApplied(type?: PeerItemType): void {
    if (!type || type === 'event') this.pendingEventChanged = true
    if (!type || type === 'todo') this.pendingTodoChanged = true
  }

  /** 首次连接/重新配对：上传本地全量快照与主机双向合并，去重后用主机快照替换本地数据 */
  private async runMerge(client: PeerWsClient, summary: PeerSyncSummary): Promise<void> {
    const calendar = getCalendarService(this.ctx)
    const events = calendar.listAllEvents()
    const todos = calendar.listAllTodos()
    const outbox = this.db.prepare('SELECT * FROM calendar_peer_outbox').all() as any[]
    const outboxByKey = new Map<string, any>()
    for (const o of outbox) outboxByKey.set(`${o.item_type}:${o.item_id}`, o)

    const items: PeerMergeItem[] = []
    for (const ev of events) {
      const ob = outboxByKey.get(`event:${ev.id}`)
      items.push({
        type: 'event', id: ev.id, updated_at: ob ? Math.max(ob.updated_at, ev.updated_at) : ev.updated_at, data: ev,
      })
    }
    for (const td of todos) {
      const ob = outboxByKey.get(`todo:${td.id}`)
      items.push({
        type: 'todo', id: td.id, updated_at: ob ? Math.max(ob.updated_at, td.updated_at) : td.updated_at, data: td,
      })
    }
    const liveIds = new Set<string>([
      ...events.map(e => `event:${e.id}`),
      ...todos.map(t => `todo:${t.id}`),
    ])
    for (const o of outbox) {
      const key = `${o.item_type}:${o.item_id}`
      if (o.op === 'delete' && !liveIds.has(key)) {
        items.push({
          type: o.item_type, id: o.item_id, deleted: true, deleted_at: o.updated_at, updated_at: o.updated_at,
        })
      }
    }

    const res = await client.invoke<PeerMergeResponse>('peer-hub-merge', { items }, 120000)
    const snapEvents: CalendarEvent[] = []
    const snapTodos: CalendarTodo[] = []
    const metaRows: Array<[PeerItemType, string, number, string]> = []
    for (const rec of res?.snapshot || []) {
      if (!rec || rec.deleted || !rec.data) continue
      if (rec.type === 'event') snapEvents.push(rec.data as CalendarEvent)
      else snapTodos.push(rec.data as CalendarTodo)
      metaRows.push([rec.type, rec.id, Number(rec.seq) || 0, rec.rev || ''])
    }
    calendar.replaceAllData(snapEvents, snapTodos)
    this.clearOutbox()
    this.clearPeerMeta()
    for (const [type, id, seq, rev] of metaRows) this.upsertMeta(type, id, seq, rev)
    this.markRemoteApplied()

    const s = res?.summary || { added: 0, updated: 0, deleted: 0, deduped: 0 }
    summary.mode = 'merge'
    summary.merged_added = Number(s.added) || 0
    summary.merged_updated = Number(s.updated) || 0
    summary.merged_deleted = Number(s.deleted) || 0
    summary.merged_deduped = Number(s.deduped) || 0
    const now = nowSec()
    this.saveState({
      ...this.getState(),
      cursor: Number(res?.seq) || 0,
      initialized: true,
      last_sync_at: now,
      last_error: null,
      last_result: { ...summary, synced_at: now },
    })
  }

  /** 推送本地 outbox（按 updated_at 升序），并用主机返回的最终记录收敛本地数据 */
  private async pushOutbox(client: PeerWsClient, summary: PeerSyncSummary): Promise<void> {
    const rows = this.db.prepare('SELECT * FROM calendar_peer_outbox ORDER BY updated_at ASC').all() as any[]
    if (!rows.length) return
    const calendar = getCalendarService(this.ctx)
    const changes: PeerPushChange[] = []
    const pushedAt = new Map<string, number>()
    for (const row of rows) {
      const baseSeq = Number(row.base_seq) || 0
      const updatedAt = Number(row.updated_at) || 0
      pushedAt.set(`${row.item_type}:${row.item_id}`, updatedAt)
      if (row.op === 'delete') {
        changes.push({
          type: row.item_type, id: row.item_id, op: 'delete', base_seq: baseSeq, updated_at: updatedAt, deleted_at: updatedAt,
        })
        continue
      }
      const data = row.item_type === 'event' ? calendar.getEvent(row.item_id) : calendar.getTodo(row.item_id)
      if (!data) {
        // 行已不存在：降级为删除，避免重复推送幽灵记录
        changes.push({
          type: row.item_type, id: row.item_id, op: 'delete', base_seq: baseSeq, updated_at: updatedAt, deleted_at: updatedAt,
        })
        continue
      }
      changes.push({
        type: row.item_type, id: row.item_id, op: 'upsert', base_seq: baseSeq, updated_at: updatedAt, data,
      })
    }
    if (!changes.length) return

    const res = await client.invoke<{ results?: PeerPushResult[]; seq?: number }>('peer-hub-push', { changes }, 60000)
    for (const r of res?.results || []) {
      const key = `${r.type}:${r.id}`
      const pushed = pushedAt.get(key) ?? 0
      summary.pushed++
      if (r.status === 'conflict-resolved') summary.conflicts++
      const pending = this.getOutbox(r.type, r.id)
      const newerPending = pending && pending.updated_at > pushed
      const finalRec = r.record
      if (newerPending) continue
      if (finalRec?.deleted) {
        calendar.applyRemoteDelete(r.type, r.id)
        this.deleteMeta(r.type, r.id)
        summary.deleted++
        this.markRemoteApplied(r.type)
      } else if (finalRec?.data) {
        if (r.type === 'event') calendar.applyRemoteEvent(finalRec.data as CalendarEvent)
        else calendar.applyRemoteTodo(finalRec.data as CalendarTodo)
        this.upsertMeta(r.type, r.id, Number(finalRec.seq) || 0, finalRec.rev || computeRev(r.type, finalRec.data))
        this.markRemoteApplied(r.type)
      }
      this.db.prepare('DELETE FROM calendar_peer_outbox WHERE item_type = ? AND item_id = ? AND updated_at = ?')
        .run(r.type, r.id, pushed)
    }
  }

  /** 拉取主机增量（seq > cursor），逐条应用并推进游标；主机返回 reset 时由调用方重新合并 */
  private async pullDelta(client: PeerWsClient, summary: PeerSyncSummary): Promise<{ reset: boolean }> {
    let cursor = this.getState().cursor
    let guard = 0
    while (guard++ < 50) {
      const res = await client.invoke<PeerPullResponse>('peer-hub-pull', { cursor, limit: PULL_LIMIT }, 60000)
      if (!res) break
      if (res.reset) return { reset: true }
      for (const rec of res.items || []) {
        this.applyPulledRecord(rec, summary)
        cursor = Math.max(cursor, Number(rec.seq) || 0)
      }
      if (!res.has_more) cursor = Math.max(cursor, Number(res.seq) || 0)
      this.saveState({ ...this.getState(), cursor })
      if (!res.has_more) break
    }
    return { reset: false }
  }

  private applyPulledRecord(rec: PeerRecord, summary: PeerSyncSummary): void {
    if (!rec || (rec.type !== 'event' && rec.type !== 'todo') || typeof rec.id !== 'string' || !rec.id) return
    const calendar = getCalendarService(this.ctx)
    const pending = this.getOutbox(rec.type, rec.id)
    // 本地有更新的待推送改动：暂不应用，交由下一次推送按 LWW 解决冲突
    if (pending && pending.updated_at > (Number(rec.updated_at) || 0)) return
    if (pending) this.deleteOutbox(rec.type, rec.id)
    if (rec.deleted) {
      const exists = rec.type === 'event' ? calendar.getEvent(rec.id) : calendar.getTodo(rec.id)
      if (exists) {
        calendar.applyRemoteDelete(rec.type, rec.id)
        summary.pulled++
        summary.deleted++
        this.markRemoteApplied(rec.type)
      }
      this.deleteMeta(rec.type, rec.id)
      return
    }
    if (!rec.data) return
    const now = nowSec()
    const data = rec.type === 'event'
      ? sanitizeEventData(rec.data, rec.id, now)
      : sanitizeTodoData(rec.data, rec.id, now)
    if (!data) return
    const updatedAt = Number(rec.updated_at) || Number(data.updated_at) || now
    data.updated_at = updatedAt
    const rev = rec.rev || computeRev(rec.type, data)
    const meta = this.getMeta(rec.type, rec.id)
    const exists = rec.type === 'event' ? calendar.getEvent(rec.id) : calendar.getTodo(rec.id)
    if (meta && meta.rev === rev && meta.sync_seq === (Number(rec.seq) || 0) && exists) return
    if (rec.type === 'event') calendar.applyRemoteEvent(data as CalendarEvent)
    else calendar.applyRemoteTodo(data as CalendarTodo)
    this.upsertMeta(rec.type, rec.id, Number(rec.seq) || 0, rev)
    summary.pulled++
    this.markRemoteApplied(rec.type)
  }

  // ====== 本地变更入口 ======

  handleLocalChange(evt: CalendarChangeEvent): void {
    if (!evt || (evt.type !== 'event' && evt.type !== 'todo') || !evt.id) return
    if (this.isClientActive()) {
      this.enqueueOutbox(evt)
      this.scheduleDebouncedSync()
    } else {
      this.updateHubIndex(evt)
    }
  }

  /** 主机：本地修改时分配新 seq 并记录 rev；删除写墓碑 */
  private updateHubIndex(evt: CalendarChangeEvent): void {
    const calendar = getCalendarService(this.ctx)
    const now = nowSec()
    if (evt.op === 'upsert') {
      const data = evt.type === 'event' ? calendar.getEvent(evt.id) : calendar.getTodo(evt.id)
      if (!data) return
      const rev = computeRev(evt.type, data)
      const meta = this.getMeta(evt.type, evt.id)
      if (meta && meta.rev === rev) return
      const seq = this.nextSeq()
      this.upsertMeta(evt.type, evt.id, seq, rev)
      this.deleteTombstone(evt.type, evt.id)
      return
    }
    const seq = this.nextSeq()
    this.deleteMeta(evt.type, evt.id)
    this.upsertTombstone(evt.type, evt.id, evt.deleted_at ?? now, seq)
  }

  /** 客户端：本地修改写入 outbox（保留首次编辑时的 base_seq，逻辑时钟单调递增） */
  private enqueueOutbox(evt: CalendarChangeEvent): void {
    const calendar = getCalendarService(this.ctx)
    const now = nowSec()
    const existing = this.getOutbox(evt.type, evt.id)
    const meta = this.getMeta(evt.type, evt.id)
    const baseSeq = existing ? existing.base_seq : (meta?.sync_seq ?? 0)
    let updatedAt: number
    if (evt.op === 'upsert') {
      const row = evt.type === 'event' ? calendar.getEvent(evt.id) : calendar.getTodo(evt.id)
      if (!row) return
      updatedAt = Math.max(now, row.updated_at, existing ? existing.updated_at + 1 : 0)
    } else {
      updatedAt = Math.max(evt.deleted_at ?? now, now, existing ? existing.updated_at + 1 : 0)
    }
    this.db.prepare(
      `INSERT INTO calendar_peer_outbox (item_type, item_id, op, base_seq, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item_type, item_id) DO UPDATE SET op = excluded.op, base_seq = excluded.base_seq, updated_at = excluded.updated_at`
    ).run(evt.type, evt.id, evt.op, baseSeq, updatedAt)
  }

  // ====== 主机端协议处理 ======

  /** 拉取 seq > cursor 的变更（含删除墓碑），按 seq 升序分页 */
  handleHubPull(payload: any): PeerPullResponse {
    const cursor = Math.max(0, Number(payload?.cursor) || 0)
    const limitRaw = Number(payload?.limit)
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(1000, Math.round(limitRaw))) : PULL_LIMIT
    const latestSeq = this.getSeq()
    if (cursor > latestSeq) {
      return { reset: true, seq: latestSeq, items: [], has_more: false }
    }
    const calendar = getCalendarService(this.ctx)
    const metaRows = this.db.prepare(
      'SELECT item_type, item_id, sync_seq, rev FROM calendar_peer_items WHERE sync_seq > ? ORDER BY sync_seq ASC LIMIT ?'
    ).all(cursor, limit + 1) as any[]
    const tombRows = this.db.prepare(
      'SELECT item_type, item_id, deleted_at, seq FROM calendar_peer_tombstone WHERE seq > ? ORDER BY seq ASC LIMIT ?'
    ).all(cursor, limit + 1) as any[]
    const items: PeerRecord[] = []
    for (const m of metaRows) {
      const data = m.item_type === 'event' ? calendar.getEvent(m.item_id) : calendar.getTodo(m.item_id)
      if (!data) continue
      items.push({
        type: m.item_type,
        id: m.item_id,
        deleted: false,
        updated_at: data.updated_at,
        seq: Number(m.sync_seq) || 0,
        rev: m.rev || computeRev(m.item_type, data),
        data,
      })
    }
    for (const t of tombRows) {
      const live = t.item_type === 'event' ? calendar.getEvent(t.item_id) : calendar.getTodo(t.item_id)
      if (live) continue
      items.push({
        type: t.item_type,
        id: t.item_id,
        deleted: true,
        deleted_at: Number(t.deleted_at) || 0,
        updated_at: Number(t.deleted_at) || 0,
        seq: Number(t.seq) || 0,
        rev: '',
      })
    }
    items.sort((a, b) => a.seq - b.seq)
    const has_more = items.length > limit
    const page = has_more ? items.slice(0, limit) : items
    return { reset: false, seq: latestSeq, items: page, has_more }
  }

  /** 接收客户端推送的改动，按 base_seq / LWW 处理并发冲突，返回每条最终记录 */
  handleHubPush(payload: any): { results: PeerPushResult[]; seq: number } {
    const changes: PeerPushChange[] = Array.isArray(payload?.changes) ? payload.changes : []
    const results: PeerPushResult[] = []
    let appliedAny = false
    let touchedEvent = false
    let touchedTodo = false
    for (const ch of changes) {
      if (!ch || (ch.type !== 'event' && ch.type !== 'todo') || typeof ch.id !== 'string' || !ch.id) continue
      const outcome = this.applyPushedChange(ch)
      results.push({ type: ch.type, id: ch.id, status: outcome.status, record: outcome.record })
      if (outcome.applied) {
        appliedAny = true
        if (ch.type === 'event') touchedEvent = true
        else touchedTodo = true
      }
    }
    if (appliedAny) this.notifyHubRemoteApplied(touchedEvent, touchedTodo)
    return { results, seq: this.getSeq() }
  }

  private applyPushedChange(ch: PeerPushChange): PushOutcome {
    const calendar = getCalendarService(this.ctx)
    const now = nowSec()
    const live = ch.type === 'event' ? calendar.getEvent(ch.id) : calendar.getTodo(ch.id)
    const meta = this.getMeta(ch.type, ch.id)
    const tomb = this.getTombstone(ch.type, ch.id)

    if (ch.op === 'upsert') {
      const data = ch.type === 'event'
        ? sanitizeEventData(ch.data, ch.id, now)
        : sanitizeTodoData(ch.data, ch.id, now)
      if (!data) {
        if (live) return { status: 'unchanged', applied: false, record: this.buildLiveRecord(ch.type, live, meta) }
        if (tomb) return { status: 'unchanged', applied: false, record: this.buildTombstoneRecord(ch.type, ch.id, tomb) }
        return {
          status: 'unchanged', applied: false,
          record: { type: ch.type, id: ch.id, deleted: false, updated_at: Number(ch.updated_at) || now, seq: 0, rev: '' },
        }
      }
      const rawUpdatedAt = Math.max(Number(ch.updated_at) || 0, Number(data.updated_at) || 0)
      const newRev = computeRev(ch.type, data)
      if (live) {
        const hubSeq = meta?.sync_seq ?? 0
        const hubRev = meta?.rev || computeRev(ch.type, live)
        if (newRev === hubRev) {
          return { status: 'unchanged', applied: false, record: this.buildLiveRecord(ch.type, live, meta) }
        }
        const baseMatches = (Number(ch.base_seq) || 0) === hubSeq
        if (baseMatches || rawUpdatedAt > live.updated_at) {
          const normalized = Math.max(rawUpdatedAt, now, live.updated_at + 1)
          return this.applyHubUpsert(ch.type, data, normalized)
        }
        return { status: 'conflict-resolved', applied: false, record: this.buildLiveRecord(ch.type, live, meta) }
      }
      if (tomb) {
        if (rawUpdatedAt > tomb.deleted_at) {
          const normalized = Math.max(rawUpdatedAt, now, tomb.deleted_at + 1)
          return this.applyHubUpsert(ch.type, data, normalized)
        }
        return { status: 'conflict-resolved', applied: false, record: this.buildTombstoneRecord(ch.type, ch.id, tomb) }
      }
      const normalized = Math.max(rawUpdatedAt, now)
      return this.applyHubUpsert(ch.type, data, normalized)
    }

    if (ch.op === 'delete') {
      const rawDeletedAt = Math.max(Number(ch.deleted_at) || 0, Number(ch.updated_at) || 0)
      if (live) {
        const hubSeq = meta?.sync_seq ?? 0
        const baseMatches = (Number(ch.base_seq) || 0) === hubSeq
        if (baseMatches || rawDeletedAt > live.updated_at) {
          const deletedAt = Math.max(rawDeletedAt, now)
          const seq = this.nextSeq()
          calendar.applyRemoteDelete(ch.type, ch.id)
          this.deleteMeta(ch.type, ch.id)
          this.upsertTombstone(ch.type, ch.id, deletedAt, seq)
          return {
            status: 'applied', applied: true,
            record: { type: ch.type, id: ch.id, deleted: true, deleted_at: deletedAt, updated_at: deletedAt, seq, rev: '' },
          }
        }
        return { status: 'conflict-resolved', applied: false, record: this.buildLiveRecord(ch.type, live, meta) }
      }
      if (tomb) return { status: 'unchanged', applied: false, record: this.buildTombstoneRecord(ch.type, ch.id, tomb) }
      const deletedAt = rawDeletedAt || now
      return {
        status: 'unchanged', applied: false,
        record: { type: ch.type, id: ch.id, deleted: true, deleted_at: deletedAt, updated_at: deletedAt, seq: 0, rev: '' },
      }
    }

    // 未知 op：返回当前状态
    if (live) return { status: 'unchanged', applied: false, record: this.buildLiveRecord(ch.type, live, meta) }
    if (tomb) return { status: 'unchanged', applied: false, record: this.buildTombstoneRecord(ch.type, ch.id, tomb) }
    return {
      status: 'unchanged', applied: false,
      record: { type: ch.type, id: ch.id, deleted: false, updated_at: now, seq: 0, rev: '' },
    }
  }

  private applyHubUpsert(type: PeerItemType, data: CalendarEvent | CalendarTodo, normalizedUpdatedAt: number): PushOutcome {
    const calendar = getCalendarService(this.ctx)
    const seq = this.nextSeq()
    const rev = computeRev(type, data)
    const nextData: any = { ...data, updated_at: normalizedUpdatedAt }
    if (type === 'event') calendar.applyRemoteEvent(nextData as CalendarEvent)
    else calendar.applyRemoteTodo(nextData as CalendarTodo)
    this.deleteTombstone(type, data.id)
    this.upsertMeta(type, data.id, seq, rev)
    return {
      status: 'applied',
      applied: true,
      record: { type, id: data.id, deleted: false, updated_at: normalizedUpdatedAt, seq, rev, data: nextData },
    }
  }

  /** 首次合并：合并客户端全量快照（同 id 取 LWW、自然键去重），返回合并后的主机全量快照 */
  handleHubMerge(payload: any): PeerMergeResponse {
    const calendar = getCalendarService(this.ctx)
    const incoming: PeerMergeItem[] = Array.isArray(payload?.items) ? payload.items : []
    const summary = { added: 0, updated: 0, deleted: 0, deduped: 0 }
    let appliedAny = false
    let touchedEvent = false
    let touchedTodo = false
    const now = nowSec()

    const keyMap = new Map<string, string>()
    for (const ev of calendar.listAllEvents()) keyMap.set(`event:${naturalKey('event', ev)}`, ev.id)
    for (const td of calendar.listAllTodos()) keyMap.set(`todo:${naturalKey('todo', td)}`, td.id)

    for (const item of incoming) {
      if (!item || (item.type !== 'event' && item.type !== 'todo') || typeof item.id !== 'string' || !item.id) continue
      const live = item.type === 'event' ? calendar.getEvent(item.id) : calendar.getTodo(item.id)
      const tomb = this.getTombstone(item.type, item.id)
      if (item.deleted) {
        const deletedAt = Math.max(Number(item.deleted_at) || Number(item.updated_at) || 0, 0)
        if (live) {
          if (deletedAt > live.updated_at) {
            const normDeleted = Math.max(deletedAt, now)
            const seq = this.nextSeq()
            keyMap.delete(`${item.type}:${naturalKey(item.type, live)}`)
            calendar.applyRemoteDelete(item.type, item.id)
            this.deleteMeta(item.type, item.id)
            this.upsertTombstone(item.type, item.id, normDeleted, seq)
            summary.deleted++
            appliedAny = true
            if (item.type === 'event') touchedEvent = true
            else touchedTodo = true
          }
        } else if (tomb && deletedAt > tomb.deleted_at) {
          const seq = this.nextSeq()
          this.upsertTombstone(item.type, item.id, deletedAt, seq)
          summary.deleted++
          appliedAny = true
          if (item.type === 'event') touchedEvent = true
          else touchedTodo = true
        }
        continue
      }
      const data = item.type === 'event'
        ? sanitizeEventData(item.data, item.id, now)
        : sanitizeTodoData(item.data, item.id, now)
      if (!data) continue
      const rawUpdatedAt = Math.max(Number(item.updated_at) || 0, Number(data.updated_at) || 0)
      if (live) {
        const hubRev = this.getMeta(item.type, item.id)?.rev || computeRev(item.type, live)
        if (rawUpdatedAt > live.updated_at && computeRev(item.type, data) !== hubRev) {
          const oldKey = `${item.type}:${naturalKey(item.type, live)}`
          const normalized = Math.max(rawUpdatedAt, now, live.updated_at + 1)
          this.applyHubUpsert(item.type, data, normalized)
          keyMap.delete(oldKey)
          keyMap.set(`${item.type}:${naturalKey(item.type, data)}`, item.id)
          summary.updated++
          appliedAny = true
          if (item.type === 'event') touchedEvent = true
          else touchedTodo = true
        }
        continue
      }
      if (tomb) {
        if (rawUpdatedAt > tomb.deleted_at) {
          const normalized = Math.max(rawUpdatedAt, now, tomb.deleted_at + 1)
          this.applyHubUpsert(item.type, data, normalized)
          keyMap.set(`${item.type}:${naturalKey(item.type, data)}`, item.id)
          summary.added++
          appliedAny = true
          if (item.type === 'event') touchedEvent = true
          else touchedTodo = true
        }
        continue
      }
      const nk = `${item.type}:${naturalKey(item.type, data)}`
      const existingId = keyMap.get(nk)
      if (existingId) {
        summary.deduped++
        // 同一自然键去重：保留主机记录 id，但若客户端副本内容更新则采用其内容
        const existing = item.type === 'event' ? calendar.getEvent(existingId) : calendar.getTodo(existingId)
        if (existing && rawUpdatedAt > existing.updated_at && computeRev(item.type, data) !== computeRev(item.type, existing)) {
          const mergedData: any = { ...data, id: existingId }
          const normalized = Math.max(rawUpdatedAt, now, existing.updated_at + 1)
          this.applyHubUpsert(item.type, mergedData, normalized)
          summary.updated++
          appliedAny = true
          if (item.type === 'event') touchedEvent = true
          else touchedTodo = true
        }
        continue
      }
      const normalized = Math.max(rawUpdatedAt, now)
      this.applyHubUpsert(item.type, data, normalized)
      keyMap.set(nk, item.id)
      summary.added++
      appliedAny = true
      if (item.type === 'event') touchedEvent = true
      else touchedTodo = true
    }

    if (appliedAny) this.notifyHubRemoteApplied(touchedEvent, touchedTodo)

    const snapshot: PeerRecord[] = []
    for (const ev of calendar.listAllEvents()) snapshot.push(this.buildLiveRecord('event', ev, this.getMeta('event', ev.id)))
    for (const td of calendar.listAllTodos()) snapshot.push(this.buildLiveRecord('todo', td, this.getMeta('todo', td.id)))
    return { snapshot, seq: this.getSeq(), summary }
  }

  private buildLiveRecord(type: PeerItemType, data: CalendarEvent | CalendarTodo, meta?: { sync_seq: number; rev: string } | null): PeerRecord {
    return {
      type,
      id: data.id,
      deleted: false,
      updated_at: data.updated_at,
      seq: meta?.sync_seq ?? 0,
      rev: meta?.rev || computeRev(type, data),
      data,
    }
  }

  private buildTombstoneRecord(type: PeerItemType, id: string, tomb: { deleted_at: number; seq: number }): PeerRecord {
    return {
      type,
      id,
      deleted: true,
      deleted_at: tomb.deleted_at,
      updated_at: tomb.deleted_at,
      seq: tomb.seq,
      rev: '',
    }
  }

  /** 主机应用了客户端改动：广播刷新 + 通知宿主触发 Outlook 同步 */
  private notifyHubRemoteApplied(events: boolean, todos: boolean): void {
    try {
      if (events) this.ctx.ipc.broadcast('data-changed', { scope: 'event', ts: Date.now() })
      if (todos) this.ctx.ipc.broadcast('data-changed', { scope: 'todo', ts: Date.now() })
    } catch { /* ignore */ }
    try {
      this.onHubRemoteApplied?.()
    } catch { /* ignore */ }
  }

  // ====== 元数据表操作 ======

  private getMeta(type: PeerItemType, id: string): { sync_seq: number; rev: string } | null {
    const row = this.db.prepare(
      'SELECT sync_seq, rev FROM calendar_peer_items WHERE item_type = ? AND item_id = ?'
    ).get(type, id) as any
    if (!row) return null
    return { sync_seq: Number(row.sync_seq) || 0, rev: String(row.rev || '') }
  }

  private upsertMeta(type: PeerItemType, id: string, seq: number, rev: string): void {
    this.db.prepare(
      `INSERT INTO calendar_peer_items (item_type, item_id, sync_seq, rev) VALUES (?, ?, ?, ?)
       ON CONFLICT(item_type, item_id) DO UPDATE SET sync_seq = excluded.sync_seq, rev = excluded.rev`
    ).run(type, id, seq, rev)
  }

  private deleteMeta(type: PeerItemType, id: string): void {
    this.db.prepare('DELETE FROM calendar_peer_items WHERE item_type = ? AND item_id = ?').run(type, id)
  }

  private getTombstone(type: PeerItemType, id: string): { deleted_at: number; seq: number } | null {
    const row = this.db.prepare(
      'SELECT deleted_at, seq FROM calendar_peer_tombstone WHERE item_type = ? AND item_id = ?'
    ).get(type, id) as any
    if (!row) return null
    return { deleted_at: Number(row.deleted_at) || 0, seq: Number(row.seq) || 0 }
  }

  private upsertTombstone(type: PeerItemType, id: string, deletedAt: number, seq: number): void {
    this.db.prepare(
      `INSERT INTO calendar_peer_tombstone (item_type, item_id, deleted_at, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT(item_type, item_id) DO UPDATE SET deleted_at = excluded.deleted_at, seq = excluded.seq`
    ).run(type, id, deletedAt, seq)
  }

  private deleteTombstone(type: PeerItemType, id: string): void {
    this.db.prepare('DELETE FROM calendar_peer_tombstone WHERE item_type = ? AND item_id = ?').run(type, id)
  }

  // ====== outbox 表操作 ======

  private getOutbox(type: PeerItemType, id: string): { op: string; base_seq: number; updated_at: number } | null {
    const row = this.db.prepare(
      'SELECT op, base_seq, updated_at FROM calendar_peer_outbox WHERE item_type = ? AND item_id = ?'
    ).get(type, id) as any
    if (!row) return null
    return { op: String(row.op), base_seq: Number(row.base_seq) || 0, updated_at: Number(row.updated_at) || 0 }
  }

  private deleteOutbox(type: PeerItemType, id: string): void {
    this.db.prepare('DELETE FROM calendar_peer_outbox WHERE item_type = ? AND item_id = ?').run(type, id)
  }

  private countOutbox(): number {
    try {
      return Number((this.db.prepare('SELECT COUNT(*) AS n FROM calendar_peer_outbox').get() as any)?.n) || 0
    } catch {
      return 0
    }
  }

  private clearOutbox(): void {
    this.db.exec('DELETE FROM calendar_peer_outbox')
  }

  // ====== 错误文案 ======

  private describeError(err: any): string {
    const i18n = this.ctx.services.i18n
    const code = err instanceof PeerTransportError ? err.code : ''
    const map: Record<string, string> = {
      REMOTE_PAIR_CODE_INVALID: 'calendar.peerErrCodeInvalid',
      REMOTE_PAIR_CODE_EXPIRED: 'calendar.peerErrCodeExpired',
      REMOTE_PAIR_LOCKED: 'calendar.peerErrCodeLocked',
      REMOTE_TOO_MANY_ATTEMPTS: 'calendar.peerErrTooManyAttempts',
      PAIR_FAILED: 'calendar.peerPairFailed',
      AUTH: 'calendar.peerErrAuthExpired',
      HOST_DISABLED: 'calendar.peerErrHostDisabled',
      NETWORK: 'calendar.peerErrNetwork',
      TIMEOUT: 'calendar.peerErrTimeout',
      HTTP: 'calendar.peerErrHttp',
      PROTOCOL: 'calendar.peerErrHttp',
      RPC: 'calendar.peerErrHttp',
    }
    const key = map[code]
    return i18n.t(key || 'calendar.peerErrNetwork')
  }
}

// ====== 单例 ======

let _instance: PeerSyncService | null = null

export function getPeerSyncService(ctx?: PluginContext): PeerSyncService {
  if (!_instance) {
    if (!ctx) throw new Error('PeerSyncService 未初始化：缺少 PluginContext')
    _instance = new PeerSyncService(ctx)
  }
  return _instance
}

/** 供 Outlook 同步引擎判断当前是否处于「客户端同步」模式（此时不执行 Outlook 推送） */
export function isPeerClientActive(ctx?: PluginContext): boolean {
  if (!ctx) return false
  try {
    return getPeerSyncService(ctx).isClientActive()
  } catch {
    return false
  }
}
