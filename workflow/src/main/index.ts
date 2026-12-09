/**
 * 模板任务插件 — 主进程入口。
 *
 * 职责：
 * - 模板持久化（插件分库 workflow_templates）
 * - 运行期把画布模型转换为宿主流程定义，经 ctx.services.workflow 驱动内核编排引擎
 * - 自动化任务：定时调度数字员工执行提示词（automation-service / automation-scheduler）
 * - 运行事件经 ctx.ipc.broadcast('run-event') 转发渲染端
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { shell } from 'electron'
import type { PluginContext, PluginMigration, PluginMigrationContext } from '@workavatar/plugin-sdk'
import type { PluginWorkflowGraphSpec, PluginWorkflowNodeSpec, PluginWorkflowRun, PluginWorkflowRunEvent } from '@workavatar/plugin-sdk'
import type { EphemeralRole, WorkflowGraph, WorkflowTemplate } from '../shared/types'
import { createWorkflowTools, validateGraph } from './tools'
import { closeDb, getDb, requireContext, setContext } from './db'
import { getAutomationService, resetAutomationService } from './automation-service'
import AutomationScheduler from './automation-scheduler'
import { createAutomationTools } from './automation-tools'

export const migrations: PluginMigration[] = [
  {
    version: '1-init-schema',
    description: '初始化模板任务表',
    run(ctx: PluginMigrationContext): void {
      ctx.storage.openSqlite('index').exec(`
        CREATE TABLE IF NOT EXISTS workflow_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          variables_json TEXT NOT NULL DEFAULT '[]',
          graph_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
    },
  },
  {
    version: '2-automation-schema',
    description: '初始化自动化任务与执行历史表',
    run(ctx: PluginMigrationContext): void {
      ctx.storage.openSqlite('index').exec(`
        CREATE TABLE IF NOT EXISTS plugin_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS automation_tasks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT DEFAULT '',
          prompt TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT,
          high_permission INTEGER NOT NULL DEFAULT 0,
          start_at INTEGER NOT NULL,
          recurrence_rule TEXT DEFAULT '',
          is_enabled INTEGER NOT NULL DEFAULT 1,
          notify_on_complete INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT DEFAULT '[]',
          last_run_at INTEGER,
          next_run_at INTEGER,
          last_status TEXT NOT NULL DEFAULT 'idle',
          last_error TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE INDEX IF NOT EXISTS idx_automation_tasks_enabled ON automation_tasks(is_enabled, next_run_at);
        CREATE INDEX IF NOT EXISTS idx_automation_tasks_employee ON automation_tasks(employee_id);
        CREATE INDEX IF NOT EXISTS idx_automation_tasks_status ON automation_tasks(last_status);

        CREATE TABLE IF NOT EXISTS automation_runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES automation_tasks(id) ON DELETE CASCADE,
          conversation_id TEXT,
          employee_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT,
          status TEXT NOT NULL DEFAULT 'running',
          triggered_by TEXT NOT NULL DEFAULT 'scheduler',
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          duration_ms INTEGER,
          error_message TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE INDEX IF NOT EXISTS idx_automation_runs_task ON automation_runs(task_id);
        CREATE INDEX IF NOT EXISTS idx_automation_runs_conv ON automation_runs(conversation_id);
        CREATE INDEX IF NOT EXISTS idx_automation_runs_status ON automation_runs(status);
        CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs(started_at DESC);
      `)
    },
  },
  {
    version: '3-automation-allowed-dirs',
    description: '自动化任务增加授权目录列',
    run(ctx: PluginMigrationContext): void {
      const db = ctx.storage.openSqlite('index')
      const columns = db.prepare('PRAGMA table_info(automation_tasks)').all() as Array<{ name: string }>
      if (!columns.some((c) => c.name === 'allowed_dirs_json')) {
        db.exec("ALTER TABLE automation_tasks ADD COLUMN allowed_dirs_json TEXT NOT NULL DEFAULT '[]'")
      }
    },
  },
]

let scheduler: AutomationScheduler | null = null
let unsubRunEvent: (() => void) | null = null
let unsubConversationDeleted: (() => void) | null = null
let unsubModelRenamed: (() => void) | null = null
let unsubEmployeeEvents: Array<() => void> = []

/** 读取模板；不存在返回 null */
function loadTemplate(id: string): WorkflowTemplate | null {
  const row = getDb().prepare('SELECT * FROM workflow_templates WHERE id = ?').get(id) as TemplateRow | undefined
  return row ? rowToTemplate(row) : null
}

function listTemplates(): WorkflowTemplate[] {
  const rows = getDb()
    .prepare('SELECT * FROM workflow_templates ORDER BY updated_at DESC')
    .all() as TemplateRow[]
  return rows.map(rowToTemplate)
}

function saveTemplate(input: Partial<WorkflowTemplate> & { name?: string }): WorkflowTemplate {
  const now = Date.now()
  const existing = input.id ? loadTemplate(input.id) : null
  const template: WorkflowTemplate = {
    id: existing?.id || input.id || randomUUID(),
    name: String(input.name || existing?.name || '').trim() || 'Untitled',
    description: input.description ?? existing?.description ?? '',
    variables: Array.isArray(input.variables) ? input.variables : existing?.variables ?? [],
    graph: (input.graph as WorkflowGraph) || existing?.graph || { nodes: [], edges: [] },
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  }
  getDb().prepare(`
    INSERT INTO workflow_templates (id, name, description, variables_json, graph_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, description = excluded.description,
      variables_json = excluded.variables_json, graph_json = excluded.graph_json,
      updated_at = excluded.updated_at
  `).run(
    template.id, template.name, template.description,
    JSON.stringify(template.variables), JSON.stringify(template.graph),
    template.createdAt, template.updatedAt,
  )
  return template
}

/** 评审节点输出契约（模板语义持有在插件侧，经 spec 注入内核通用解析器） */
const REVIEW_CONTRACT = [
  '评审输出契约（强制）：先给出评审意见正文，最后必须以如下单行结论收尾，不得省略：',
  'FINAL_VERDICT: PASS 或 FINAL_VERDICT: FAIL',
].join('\n')

/** 画布模型 → 宿主流程定义（仅保留运行所需字段） */
function toGraphSpec(graph: WorkflowGraph): PluginWorkflowGraphSpec {
  const nodes: PluginWorkflowNodeSpec[] = (graph.nodes || []).map((node) => ({
    id: node.id,
    type: node.type,
    label: node.data?.label || node.id,
    employeeId: node.data?.employeeId,
    ephemeralRole: toEphemeralSpec(node.data?.ephemeralRole),
    instruction: buildInstruction(node.data),
    // 节点级模型覆盖（可选）：运行级选择在运行时兜底
    providerId: typeof node.data?.providerId === 'string' ? node.data.providerId : undefined,
    modelId: typeof node.data?.modelId === 'string' ? node.data.modelId : undefined,
    maxRounds: node.data?.maxRounds,
    loopTargetId: typeof node.data?.loopTargetId === 'string' ? node.data.loopTargetId : undefined,
    // 评审/条件节点的判定规则为插件语义，经 spec 注入内核通用解析器
    ...(node.type === 'review'
      ? {
          review: {
            contractSuffix: REVIEW_CONTRACT,
            markedPattern: 'FINAL_VERDICT\\s*[:：]\\s*(PASS|FAIL)',
            failKeywords: ['不通过', '不符合', '未通过', '需修改', 'not pass', 'reject'],
            defaultVerdict: 'pass' as const,
          },
        }
      : {}),
    ...(node.type === 'condition'
      ? { condition: { passKeywords: ['pass', 'true', '1', 'yes', '通过'] } }
      : {}),
  }))
  return {
    nodes,
    edges: (graph.edges || []).map((edge) => ({ from: edge.source, to: edge.target, when: edge.when })),
    entryNodeId: graph.entryNodeId || findEntryNodeId(graph),
  }
}

/** 评审节点指令：附加轮次约束（超过上限时要求给出最终结论） */
function buildInstruction(data: WorkflowGraph['nodes'][number]['data']): string {
  const parts: string[] = []
  if (data?.instruction) parts.push(data.instruction)
  if (data?.maxRounds) {
    parts.push(`本步最多迭代 ${data.maxRounds} 轮；若达到上限仍未通过，请直接给出最终结论，不再要求返工。`)
  }
  return parts.join('\n\n')
}

function toEphemeralSpec(role?: EphemeralRole): { key: string; name: string; systemPrompt: string; tools?: string[]; skills?: string[] } | undefined {
  if (!role?.name || !role.systemPrompt) return undefined
  const key = (role.key || role.name)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  return {
    key: key || `role-${randomUUID().slice(0, 8)}`,
    name: role.name,
    systemPrompt: role.systemPrompt,
    tools: role.tools?.length ? role.tools : undefined,
    skills: role.skills?.length ? role.skills : undefined,
  }
}

/** 入口节点：优先显式声明，否则取第一个无入边节点 */
function findEntryNodeId(graph: WorkflowGraph): string | undefined {
  const nodes = graph.nodes || []
  if (nodes.length === 0) return undefined
  const targets = new Set((graph.edges || []).map(e => e.target))
  return (nodes.find(n => !targets.has(n.id)) || nodes[0]).id
}

interface TemplateRow {
  id: string
  name: string
  description: string
  variables_json: string
  graph_json: string
  created_at: number
  updated_at: number
}

function rowToTemplate(row: TemplateRow): WorkflowTemplate {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    variables: safeParse(row.variables_json, []),
    graph: safeParse(row.graph_json, { nodes: [], edges: [] }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function safeParse<T>(json: string, fallback: T): T {
  try {
    const parsed = JSON.parse(json || '')
    return (parsed ?? fallback) as T
  } catch {
    return fallback
  }
}

/** 提供给渲染端的数字员工候选列表（过滤模板内联角色） */
function listEmployeeOptions(): Promise<Array<Record<string, unknown>>> {
  const ctx = requireContext()
  const query = ctx.services.data?.query('employees', { limit: 500 })
  return (query as Promise<Array<Record<string, unknown>>> | undefined) ?? Promise.resolve([])
}

/** 当前真实存在的数字员工 id（与渲染端下拉同源，过滤运行期内联角色） */
async function listEmployeeIds(): Promise<string[]> {
  const rows = await listEmployeeOptions()
  return (rows || [])
    .map(r => String(r.id || ''))
    .filter(id => id && !id.startsWith('inline:'))
}

export function activate(ctx: PluginContext): void {
  setContext(ctx)
  const automation = getAutomationService(ctx)
  scheduler = new AutomationScheduler(ctx)

  /** 启动一次运行的公共路径：结构预检 → 补默认入参 → 调内核编排（run-start IPC 与 agent 工具共用） */
  async function startRun(
    template: WorkflowTemplate,
    variables: Record<string, string>,
    conversationId?: string,
    model?: { providerId?: string; modelId?: string },
  ): Promise<{ run?: PluginWorkflowRun; error?: string }> {
    // 运行前结构校验：把「缺角色/分支缺失/成环」等问题在启动前反馈给用户，而不是跑出半截流程
    const problems = validateGraph(template.graph, await listEmployeeIds())
    if (problems.length > 0) return { error: problems.join('；') }
    if (!ctx.services.workflow) return { error: 'workflow capability not granted' }
    // 统一补齐默认入参：留空/未传的参数用模板声明的 defaultValue 兜底，
    // 避免节点指令里的 {{参数名}} 插值成空串或残留原文（UI 运行与工具运行行为一致）
    const resolved: Record<string, string> = { ...(variables || {}) }
    for (const variable of template.variables || []) {
      if (!String(resolved[variable.name] ?? '').trim() && variable.defaultValue) {
        resolved[variable.name] = variable.defaultValue
      }
    }
    try {
      const run = await ctx.services.workflow.run({
        templateId: template.id,
        templateName: template.name,
        graph: toGraphSpec(template.graph),
        variables: resolved,
        conversationId,
        providerId: model?.providerId || undefined,
        modelId: model?.modelId || undefined,
      })
      return { run }
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ====== 模板 CRUD ======
  // 模板列表经 KeepAlive 缓存的页面持有，LLM 在其它页/窗口经 agent 工具改动模板后
  // 已挂载的「模板任务」页不会重新挂载；所有写操作统一广播 templates-changed 让渲染端刷新
  const notifyTemplatesChanged = () => ctx.ipc.broadcast('templates-changed', {})
  const persistTemplate = (input: Partial<WorkflowTemplate> & { name?: string }): WorkflowTemplate => {
    const template = saveTemplate(input)
    notifyTemplatesChanged()
    return template
  }
  const removeTemplate = (id: string): void => {
    getDb().prepare('DELETE FROM workflow_templates WHERE id = ?').run(id)
    notifyTemplatesChanged()
  }

  ctx.ipc.handle('template-list', () => ({ list: listTemplates() }))
  ctx.ipc.handle('template-get', (payload: unknown) => {
    const id = String((payload as { id?: string })?.id ?? '')
    return { template: loadTemplate(id) }
  })
  ctx.ipc.handle('template-save', (payload: unknown) => {
    const input = (payload ?? {}) as Partial<WorkflowTemplate> & { name?: string }
    return { template: persistTemplate(input) }
  })
  ctx.ipc.handle('template-delete', (payload: unknown) => {
    removeTemplate(String((payload as { id?: string })?.id ?? ''))
    return { ok: true }
  })
  ctx.ipc.handle('template-duplicate', (payload: unknown) => {
    const id = String((payload as { id?: string })?.id ?? '')
    const source = loadTemplate(id)
    if (!source) return { error: 'template not found' }
    const copy = persistTemplate({
      name: `${source.name} (copy)`,
      description: source.description,
      variables: source.variables,
      graph: source.graph,
    })
    return { template: copy }
  })

  // ====== 运行 ======
  ctx.ipc.handle('run-start', async (payload: unknown) => {
    const { templateId, variables, conversationId, providerId, modelId } = (payload ?? {}) as {
      templateId?: string
      variables?: Record<string, string>
      conversationId?: string
      providerId?: string
      modelId?: string
    }
    const template = loadTemplate(String(templateId || ''))
    if (!template) return { error: 'template.required' }
    return startRun(template, variables || {}, conversationId, { providerId, modelId })
  })
  ctx.ipc.handle('run-get', async (payload: unknown) => {
    const runId = String((payload as { runId?: string })?.runId ?? '')
    const run = (await ctx.services.workflow?.getRun(runId)) ?? null
    return { run }
  })
  ctx.ipc.handle('run-list', async (payload: unknown) => {
    const { templateId, conversationId, limit } = (payload ?? {}) as {
      templateId?: string
      conversationId?: string
      limit?: number
    }
    const list = (await ctx.services.workflow?.listRuns({ templateId, conversationId, limit })) ?? []
    return { list }
  })
  ctx.ipc.handle('run-abort', async (payload: unknown) => {
    const runId = String((payload as { runId?: string })?.runId ?? '')
    const ok = (await ctx.services.workflow?.abortRun(runId)) ?? false
    return { ok }
  })
  ctx.ipc.handle('run-delete', async (payload: unknown) => {
    const runId = String((payload as { runId?: string })?.runId ?? '')
    const result = (await ctx.services.workflow?.deleteRun(runId)) ?? { ok: false }
    return result
  })
  ctx.ipc.handle('run-delete-workspace', async (payload: unknown) => {
    const path = String((payload as { path?: string })?.path ?? '')
    if (!path) return { ok: false }
    const ok = (await ctx.services.workflow?.deleteRunWorkspace(path)) ?? false
    return { ok }
  })

  /**
   * 打开产物文件 / 在文件夹中显示：
   * 路径必须命中该运行记录的 artifacts 清单且文件存在，避免渲染端打开任意路径。
   */
  async function resolveArtifactPath(payload: unknown): Promise<{ path?: string; error?: string }> {
    const { runId, path: targetPath } = (payload ?? {}) as { runId?: string; path?: string }
    if (!runId || !targetPath) return { error: 'params_required' }
    const run = (await ctx.services.workflow?.getRun(String(runId))) ?? null
    if (!run) return { error: 'run_not_found' }
    const matched = run.artifacts.some(a => a.path === targetPath)
    if (!matched) return { error: 'not_in_run' }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return { error: 'missing' }
    }
    return { path: targetPath }
  }
  ctx.ipc.handle('run-open-artifact', async (payload: unknown) => {
    const resolved = await resolveArtifactPath(payload)
    if (resolved.error || !resolved.path) return { ok: false, error: resolved.error }
    // shell.openPath 成功返回空串，失败返回错误信息
    const errMsg = await shell.openPath(resolved.path)
    return { ok: !errMsg, error: errMsg || undefined }
  })
  ctx.ipc.handle('run-reveal-artifact', async (payload: unknown) => {
    const resolved = await resolveArtifactPath(payload)
    if (resolved.error || !resolved.path) return { ok: false, error: resolved.error }
    shell.showItemInFolder(resolved.path)
    return { ok: true }
  })

  // ====== 员工候选 ======
  ctx.ipc.handle('employee-options', async () => {
    const rows = await listEmployeeOptions()
    const list = (rows || [])
      .filter((r: Record<string, unknown>) => String(r.id || '').startsWith('inline:') === false)
      .map((r: Record<string, unknown>) => ({
        id: String(r.id || ''),
        name: String(r.name || ''),
        description: String(r.description || ''),
      }))
      .filter(e => e.id && e.name)
    return { list }
  })

  // ====== 自动化任务 IPC ======
  registerAutomationIpc(ctx)

  // ====== agent 工具：模板搭建 + 自动化任务管理 ======
  // 默认按需（onDemand）以免污染其他员工的常驻工具集；「模板设计助手」在 defaultTools 中声明后
  // 经 EmployeeRegistryService.getDefaultToolModes 覆盖为常驻，开箱即用
  ctx.contributions.registerAgentTools([
    ...createWorkflowTools({
      listTemplates: () => listTemplates(),
      getTemplate: (id) => loadTemplate(id),
      saveTemplate: (input) => persistTemplate(input),
      deleteTemplate: (id) => removeTemplate(id),
      listEmployeeIds,
      runTemplate: (template, variables) => startRun(template, variables),
    }).map(tool => ({ ...tool, onDemand: true })),
    ...createAutomationTools(ctx),
  ])

  // ====== 运行事件转发（宿主内核 → 渲染端） ======
  if (ctx.services.workflow) {
    unsubRunEvent = ctx.services.workflow.onRunEvent(undefined, (event: PluginWorkflowRunEvent) => {
      ctx.ipc.broadcast('run-event', event)
    })
  }

  // ====== 自动化事件同步 ======
  // conversation 删除双向同步：内核删除对话 → 清理关联 run 记录
  unsubConversationDeleted = ctx.services.events!.subscribe('conversation:deleted', (conversationId) => {
    try { automation.deleteRunByConversation(conversationId as string) } catch { /* ignore */ }
  })
  // 模型重命名同步：内核重命名模型 → 更新任务/执行历史中的 model_id
  unsubModelRenamed = ctx.services.events!.subscribe('model:renamed', (payload) => {
    try {
      const { providerId, renames } = payload as { providerId: string; renames: Record<string, string> }
      automation.syncModelRenames(providerId, renames)
    } catch { /* ignore */ }
    ctx.ipc.broadcast('meta-changed', { scope: 'providers', ts: Date.now() })
  })
  const subscribeEmployee = (event: string) => {
    unsubEmployeeEvents.push(ctx.services.events!.subscribe(event, () => {
      ctx.ipc.broadcast('meta-changed', { scope: 'employees', ts: Date.now() })
    }))
  }
  subscribeEmployee('employee:created')
  subscribeEmployee('employee:updated')
  subscribeEmployee('employee:deleted')
  unsubEmployeeEvents.push(ctx.services.events!.subscribe('provider:changed', () => {
    ctx.ipc.broadcast('meta-changed', { scope: 'providers', ts: Date.now() })
  }))

  scheduler.start()
}

export function deactivate(): void {
  if (scheduler) {
    scheduler.stop()
    scheduler = null
  }
  if (unsubRunEvent) {
    try { unsubRunEvent() } catch { /* ignore */ }
    unsubRunEvent = null
  }
  if (unsubConversationDeleted) {
    unsubConversationDeleted()
    unsubConversationDeleted = null
  }
  if (unsubModelRenamed) {
    unsubModelRenamed()
    unsubModelRenamed = null
  }
  unsubEmployeeEvents.forEach((unsub) => { try { unsub() } catch { /* ignore */ } })
  unsubEmployeeEvents = []
  resetAutomationService()
  closeDb()
  setContext(null)
}

// ====== 自动化 IPC ======

function registerAutomationIpc(ctx: PluginContext): void {
  const service = getAutomationService(ctx)
  const t = (key: string) => ctx.services.i18n.t(key)
  const broadcastDataChanged = (scope: 'task' | 'run' | 'settings') => {
    ctx.ipc.broadcast('data-changed', { scope, ts: Date.now() })
  }

  // ====== 任务 CRUD ======

  ctx.ipc.handle('list-tasks', (params: any) => {
    return service.listTasks(params || {})
  })

  ctx.ipc.handle('get-task', (payload: unknown) => {
    const id = String(payload ?? '')
    if (!id) return { error: t('automation.errors.idRequired') }
    return service.getTask(id)
  })

  ctx.ipc.handle('create-task', (input: any) => {
    if (!input?.title?.trim()) return { error: t('automation.errors.titleRequired') }
    if (!input?.prompt?.trim()) return { error: t('automation.errors.promptRequired') }
    if (!input?.employee_id) return { error: t('automation.errors.employeeRequired') }
    if (!input?.provider_id) return { error: t('automation.errors.providerRequired') }
    if (typeof input?.start_at !== 'number') return { error: t('automation.errors.startAtRequired') }
    try {
      const task = service.createTask(input)
      broadcastDataChanged('task')
      return task
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })

  ctx.ipc.handle('update-task', (input: any) => {
    if (!input?.id) return { error: t('automation.errors.idRequired') }
    try {
      const task = service.updateTask(input)
      if (task) broadcastDataChanged('task')
      return task
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })

  ctx.ipc.handle('delete-task', async (params: any) => {
    if (!params?.id) return { error: t('automation.errors.idRequired') }
    try {
      const ok = await service.deleteTask(params.id)
      if (ok) broadcastDataChanged('task')
      return { success: ok }
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })

  ctx.ipc.handle('toggle-task', (params: any) => {
    if (!params?.id) return { error: t('automation.errors.idRequired') }
    const task = service.toggleTask(params.id, params.enabled)
    if (task) broadcastDataChanged('task')
    return task
  })

  // ====== 执行 ======

  ctx.ipc.handle('run-now', async (params: any) => {
    if (!params?.id) return { error: t('automation.errors.idRequired') }
    try {
      const run = await service.runTask(params.id, 'manual')
      broadcastDataChanged('run')
      broadcastDataChanged('task')
      return run
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })

  ctx.ipc.handle('preview-runs', (params: any) => {
    if (!params?.task_id) return { error: t('automation.errors.idRequired') }
    const task = service.getTask(params.task_id)
    if (!task) return { error: t('automation.errors.taskNotFound') }
    const count = Math.max(1, Math.min(10, params.count ?? 5))
    const runs = service.previewNextRuns(task, count)
    return { runs }
  })

  // ====== 运行历史 CRUD ======

  ctx.ipc.handle('list-runs', (params: any) => {
    return service.listRuns(params || {})
  })

  ctx.ipc.handle('delete-run', async (params: any) => {
    if (!params?.id) return { error: t('automation.errors.idRequired') }
    try {
      const ok = await service.deleteRun(params.id)
      if (ok) broadcastDataChanged('run')
      return { success: ok }
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })

  ctx.ipc.handle('clear-runs', async (params: any) => {
    try {
      const count = await service.clearRuns(params?.task_id)
      broadcastDataChanged('run')
      return { success: true, count }
    } catch (err: any) {
      return { error: String(err?.message || err) }
    }
  })
}
