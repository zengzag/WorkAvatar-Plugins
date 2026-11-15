/** 插件共享分库（模板与自动化共用同一 index.db 连接） */
import type { PluginContext, PluginDatabase } from '@workavatar/plugin-sdk'

let ctxRef: PluginContext | null = null
let db: PluginDatabase | null = null

export function setContext(ctx: PluginContext | null): void {
  ctxRef = ctx
}

export function requireContext(): PluginContext {
  if (!ctxRef) throw new Error('plugin context not ready')
  return ctxRef
}

export function getDb(): PluginDatabase {
  if (!db) db = requireContext().storage.openSqlite('index')
  return db
}

export function closeDb(): void {
  if (db) {
    try { db.close() } catch { /* ignore */ }
    db = null
  }
}
