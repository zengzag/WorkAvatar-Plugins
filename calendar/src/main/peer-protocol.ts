/**
 * 日历多设备同步协议（主机 / 客户端共用类型与纯函数）。
 * - PeerRecord：线上传输的单条记录（事件/待办 + 同步元数据 seq/rev）
 * - rev：业务字段规范化哈希，用于幂等与「无实际变化」判断
 * - naturalKey：首次合并去重键（事件：标题+开始+结束；待办：标题+截止）
 */
import * as crypto from 'crypto'
import type { CalendarEvent, CalendarTodo, RecurrenceRule } from './calendar-service'

export type PeerItemType = 'event' | 'todo'

export interface PeerRecord {
  type: PeerItemType
  id: string
  deleted: boolean
  /** 删除时间（deleted=true 时有效） */
  deleted_at?: number
  /** 业务数据更新时间（LWW 冲突比较用） */
  updated_at: number
  seq: number
  rev: string
  data?: CalendarEvent | CalendarTodo
}

export interface PeerPushChange {
  type: PeerItemType
  id: string
  op: 'upsert' | 'delete'
  base_seq: number
  updated_at: number
  deleted_at?: number
  data?: CalendarEvent | CalendarTodo
}

export interface PeerPushResult {
  type: PeerItemType
  id: string
  status: 'applied' | 'conflict-resolved' | 'unchanged'
  /** 主机处理后的最终记录（可能是主机版本或删除标记），客户端据此收敛本地数据 */
  record: PeerRecord
}

export interface PeerPushResponse {
  results: PeerPushResult[]
  seq: number
}

export interface PeerPullPayload {
  cursor: number
  limit?: number
}

export interface PeerPullResponse {
  /** 客户端游标超过主机当前 seq（主机数据被重置等），需要重新全量合并 */
  reset?: boolean
  seq: number
  items: PeerRecord[]
  has_more: boolean
}

export interface PeerMergeItem {
  type: PeerItemType
  id: string
  deleted?: boolean
  deleted_at?: number
  updated_at: number
  data?: CalendarEvent | CalendarTodo
}

export interface PeerMergeSummary {
  added: number
  updated: number
  deleted: number
  deduped: number
}

export interface PeerMergeResponse {
  snapshot: PeerRecord[]
  seq: number
  summary: PeerMergeSummary
}

/** 稳定序列化（对象键排序），保证两端对同一业务数据算出相同 rev */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map(v => stableStringify(v)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
}

/** 业务字段指纹（不含 id / created_at / updated_at） */
export function computeRev(type: PeerItemType, raw: any): string {
  const fields = type === 'event'
    ? {
        title: raw?.title ?? '',
        description: raw?.description ?? '',
        start_at: raw?.start_at ?? 0,
        end_at: raw?.end_at ?? 0,
        all_day: !!raw?.all_day,
        tzid: raw?.tzid ?? '',
        color: raw?.color ?? 'default',
        recurrence_rule: raw?.recurrence_rule ?? null,
        reminders: Array.isArray(raw?.reminders) ? raw.reminders : [],
        employee_id: raw?.employee_id ?? null,
        source: raw?.source ?? 'user',
      }
    : {
        title: raw?.title ?? '',
        description: raw?.description ?? '',
        due_at: raw?.due_at ?? null,
        tzid: raw?.tzid ?? '',
        priority: raw?.priority ?? 'none',
        status: raw?.status ?? 'pending',
        recurrence_rule: raw?.recurrence_rule ?? null,
        reminders: Array.isArray(raw?.reminders) ? raw.reminders : [],
        started_at: raw?.started_at ?? null,
        completed_at: raw?.completed_at ?? null,
        employee_id: raw?.employee_id ?? null,
        source: raw?.source ?? 'user',
      }
  return crypto.createHash('sha256').update(stableStringify(fields)).digest('hex').slice(0, 16)
}

/** 首次合并去重键 */
export function naturalKey(type: PeerItemType, raw: any): string {
  if (type === 'event') {
    return `${raw?.title ?? ''}\u0000${raw?.start_at ?? ''}\u0000${raw?.end_at ?? ''}`
  }
  return `${raw?.title ?? ''}\u0000${raw?.due_at ?? ''}`
}

/**
 * 规范化远程地址：接受 `ip:port` / `https://ip:port` / `https://ip:port/WorkAvatar` 等，
 * 输出 `https://host:port`（默认端口 47820）。非法返回 null。
 */
export function normalizePeerAddress(input: string): string | null {
  let raw = String(input || '').trim()
  if (!raw) return null
  raw = raw.replace(/\/+$/, '')
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (!u.hostname) return null
  const host = u.hostname.toLowerCase()
  const port = u.port || '47820'
  return `https://${host}:${port}`
}

const EVENT_COLORS = new Set(['default', 'blue', 'green', 'orange', 'red', 'purple'])
const TODO_PRIORITIES = new Set(['none', 'low', 'medium', 'high'])
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed'])

function sanitizeRule(raw: any): RecurrenceRule | null {
  if (!raw || typeof raw !== 'object') return null
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(raw.freq)) return null
  return raw as RecurrenceRule
}

function sanitizeReminders(raw: any): number[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
}

function nullableNumber(raw: any): number | null {
  if (raw == null) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** 校验并补全远端事件数据；必填缺失返回 null */
export function sanitizeEventData(raw: any, id: string, now: number): CalendarEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title : ''
  if (!title) return null
  const start_at = Number(raw.start_at)
  if (!Number.isFinite(start_at)) return null
  const end_at = Number.isFinite(Number(raw.end_at)) ? Number(raw.end_at) : start_at + 3600
  return {
    id,
    title,
    description: typeof raw.description === 'string' ? raw.description : '',
    start_at,
    end_at,
    all_day: !!raw.all_day,
    tzid: typeof raw.tzid === 'string' ? raw.tzid : '',
    color: EVENT_COLORS.has(raw.color) ? raw.color : 'default',
    recurrence_rule: sanitizeRule(raw.recurrence_rule),
    reminders: sanitizeReminders(raw.reminders),
    employee_id: typeof raw.employee_id === 'string' ? raw.employee_id : null,
    source: raw.source === 'agent' ? 'agent' : 'user',
    created_at: Number.isFinite(Number(raw.created_at)) ? Number(raw.created_at) : now,
    updated_at: Number.isFinite(Number(raw.updated_at)) ? Number(raw.updated_at) : now,
  }
}

/** 校验并补全远端待办数据；必填缺失返回 null */
export function sanitizeTodoData(raw: any, id: string, now: number): CalendarTodo | null {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title : ''
  if (!title) return null
  return {
    id,
    title,
    description: typeof raw.description === 'string' ? raw.description : '',
    due_at: nullableNumber(raw.due_at),
    tzid: typeof raw.tzid === 'string' ? raw.tzid : '',
    priority: TODO_PRIORITIES.has(raw.priority) ? raw.priority : 'none',
    status: TODO_STATUSES.has(raw.status) ? raw.status : 'pending',
    recurrence_rule: sanitizeRule(raw.recurrence_rule),
    reminders: sanitizeReminders(raw.reminders),
    started_at: nullableNumber(raw.started_at),
    completed_at: nullableNumber(raw.completed_at),
    employee_id: typeof raw.employee_id === 'string' ? raw.employee_id : null,
    source: raw.source === 'agent' ? 'agent' : 'user',
    created_at: Number.isFinite(Number(raw.created_at)) ? Number(raw.created_at) : now,
    updated_at: Number.isFinite(Number(raw.updated_at)) ? Number(raw.updated_at) : now,
  }
}
