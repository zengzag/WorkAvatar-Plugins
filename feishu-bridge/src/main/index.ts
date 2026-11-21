/**
 * 飞书助手（主进程）：长连接接收飞书消息 → 映射到任务会话 → 触发数字员工 → 回传结果。
 * 长连接为出站 WebSocket，不需要公网回调地址。
 */
import * as Lark from '@larksuiteoapi/node-sdk'
import { randomUUID } from 'crypto'
import type { PluginContext } from '@workavatar/plugin-sdk'
import {
  extractText,
  isUserAllowed,
  normalizeAllowedUsers,
  splitText,
  stripMentions,
} from './message-utils'

const CONFIG_KEY = 'config'
const SECRET_KEY = 'appSecret'
const CONV_PREFIX = 'conv:'
/** 管家员工：选中后飞书与主窗口共用同一个主会话 */
const ONEOVAAR_EMPLOYEE_ID = 'oneavatar:main'
const SEEN_LIMIT = 500
const TEXT_LIMIT = 4000

interface FeishuConfig {
  appId: string
  enabled: boolean
  employeeId: string
  allowedUsers: string[]
}

interface ConnStatus {
  state: 'disabled' | 'connecting' | 'connected' | 'error'
  error?: string
  since?: number
  lastMessageAt?: number
}

interface EmployeeRow {
  id: string
  name?: string
  llm_provider_id?: string | null
  llm_model?: string | null
}

interface ProviderRow {
  id: string
}

let ctx: PluginContext | null = null
let client: any = null
let wsClient: any = null
let status: ConnStatus = { state: 'disabled' }
let starting = false
const seenMessageIds = new Set<string>()
const chatQueues = new Map<string, Promise<void>>()

function t(key: string, params?: Record<string, string | number>): string {
  return ctx?.services.i18n.t(key, params) ?? key
}

function logError(message: string, err: unknown): void {
  ctx?.services.logger.error(message, err)
}

async function readConfig(): Promise<FeishuConfig> {
  const raw = await ctx!.storage.get<Partial<FeishuConfig>>(CONFIG_KEY)
  return {
    appId: String(raw?.appId ?? '').trim(),
    enabled: raw?.enabled === true,
    employeeId: String(raw?.employeeId ?? ''),
    allowedUsers: normalizeAllowedUsers(raw?.allowedUsers),
  }
}

function setStatus(next: ConnStatus): void {
  status = next
  ctx?.ipc.broadcast('status-changed', status)
}

function rememberMessage(messageId: string): void {
  seenMessageIds.add(messageId)
  if (seenMessageIds.size <= SEEN_LIMIT) return
  const oldest = seenMessageIds.values().next().value
  if (oldest) seenMessageIds.delete(oldest)
}

async function stopConnection(): Promise<void> {
  const current = wsClient
  wsClient = null
  client = null
  if (!current) return
  try {
    await current.close()
  } catch (err) {
    logError('关闭飞书长连接失败:', err)
  }
}

async function startConnection(): Promise<void> {
  if (starting) return
  starting = true
  try {
    await stopConnection()
    const config = await readConfig()
    if (!config.enabled) {
      setStatus({ state: 'disabled' })
      return
    }
    const secret = await ctx!.services.secrets!.get(SECRET_KEY)
    if (!config.appId || !secret) {
      setStatus({ state: 'error', error: t('feishu.statusMissingCreds') })
      return
    }
    setStatus({ state: 'connecting' })
    client = new Lark.Client({ appId: config.appId, appSecret: secret })
    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': (data: any) => {
        void handleReceive(data).catch((err) => logError('飞书消息处理失败:', err))
      },
    })
    const nextWs = new Lark.WSClient({
      appId: config.appId,
      appSecret: secret,
      loggerLevel: Lark.LoggerLevel.warn,
    })
    wsClient = nextWs
    await nextWs.start({ eventDispatcher: dispatcher })
    if (wsClient !== nextWs) return
    setStatus({ state: 'connected', since: Date.now() })
    ctx?.services.logger.info('飞书长连接已建立')
  } catch (err: any) {
    setStatus({ state: 'error', error: err?.message || String(err) })
  } finally {
    starting = false
  }
}

async function testConnection(appId: string, appSecret: string): Promise<{ ok: boolean; botName?: string; error?: string }> {
  if (!appId || !appSecret) return { ok: false, error: t('feishu.testMissing') }
  try {
    const probe = new Lark.Client({ appId, appSecret })
    const res: any = await probe.request({ url: '/open-apis/bot/v3/info', method: 'GET' })
    if (typeof res?.code === 'number' && res.code !== 0) {
      return { ok: false, error: res?.msg || `code ${res.code}` }
    }
    return { ok: true, botName: res?.bot?.app_name || res?.data?.bot?.app_name || undefined }
  } catch (err: any) {
    const detail = err?.response?.data?.msg || err?.message || String(err)
    return { ok: false, error: detail }
  }
}

async function sendText(chatId: string, text: string): Promise<{ message_id?: string } | null> {
  if (!client) return null
  try {
    const res: any = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    })
    return res?.data ?? null
  } catch (err) {
    logError('发送飞书消息失败:', err)
    return null
  }
}

async function replyText(messageId: string, text: string): Promise<void> {
  if (!client) return
  try {
    await client.im.message.reply({
      path: { message_id: messageId },
      data: { msg_type: 'text', content: JSON.stringify({ text }) },
    })
  } catch (err) {
    logError('回复飞书消息失败:', err)
  }
}

/** 解析员工绑定的模型；未绑定则回退工作台默认模型，最后回退首个供应商 */
async function resolveModel(employee: EmployeeRow): Promise<{ providerId?: string; modelId?: string }> {
  const providers = await ctx!.services.data!.query<ProviderRow>('llmProviders')
  if (employee.llm_provider_id && providers.some((item) => item.id === employee.llm_provider_id)) {
    return { providerId: employee.llm_provider_id, modelId: employee.llm_model || undefined }
  }
  let fallbackProvider = ''
  let fallbackModel: string | undefined
  try {
    const rows = await ctx!.services.data!.query<{ key: string; value?: string }>('settings', {
      filter: { key: 'default_model_workbench' },
    })
    const raw = rows[0]?.value
    if (raw) {
      const parsed = JSON.parse(raw) as { provider_id?: string; model_id?: string }
      fallbackProvider = parsed.provider_id || ''
      fallbackModel = parsed.model_id || undefined
    }
  } catch {
    // 默认模型缺失时继续回退首个供应商
  }
  const providerId = fallbackProvider && providers.some((item) => item.id === fallbackProvider)
    ? fallbackProvider
    : providers[0]?.id
  return { providerId, modelId: fallbackModel }
}

function enqueue(chatId: string, job: () => Promise<void>): void {
  const previous = chatQueues.get(chatId) ?? Promise.resolve()
  const next = previous
    .then(job)
    .catch((err) => logError('飞书任务执行失败:', err))
    .finally(() => {
      if (chatQueues.get(chatId) === next) chatQueues.delete(chatId)
    })
  chatQueues.set(chatId, next)
}

async function handleReceive(data: any): Promise<void> {
  const message = data?.message
  const sender = data?.sender
  if (!message || !sender) return
  if (sender.sender_type && sender.sender_type !== 'user') return
  const messageId = String(message.message_id || '')
  if (!messageId || seenMessageIds.has(messageId)) return
  rememberMessage(messageId)
  status = { ...status, lastMessageAt: Date.now() }

  const config = await readConfig()
  if (!config.enabled) return
  const chatId = String(message.chat_id || '')
  if (!chatId) return
  if (message.message_type !== 'text') {
    await replyText(messageId, t('feishu.bot.unsupported'))
    return
  }
  const text = stripMentions(extractText(message.content))
  if (!text) return
  if (!isUserAllowed(sender.sender_id, config.allowedUsers)) {
    await replyText(messageId, t('feishu.bot.noPermission'))
    return
  }
  if (!config.employeeId) {
    await replyText(messageId, t('feishu.bot.noEmployee'))
    return
  }
  enqueue(chatId, () => runTask(config, chatId, messageId, text))
}

async function runTask(config: FeishuConfig, chatId: string, messageId: string, text: string): Promise<void> {
  const employees = await ctx!.services.data!.query<EmployeeRow>('employees', { limit: 500 })
  const employee = employees.find((item) => item?.id === config.employeeId)
  if (!employee) {
    await replyText(messageId, t('feishu.bot.noEmployee'))
    return
  }
  const { providerId, modelId } = await resolveModel(employee)
  if (!providerId) {
    await replyText(messageId, t('feishu.bot.noProvider'))
    return
  }

  const shared = config.employeeId === ONEOVAAR_EMPLOYEE_ID
  const conversationKey = CONV_PREFIX + chatId
  let conversationId = ''
  if (shared) {
    // 管家主会话：与主窗口、小秘书共用同一份上下文与记忆
    const session = await ctx!.services.data!.mutate<{ conversationId: string }>('conversations', 'ensure-oneavatar', {})
    conversationId = session.conversationId
  } else {
    conversationId = (await ctx!.storage.get<string>(conversationKey)) || ''
    if (!conversationId) {
      const conversation = await ctx!.services.data!.mutate<{ id: string }>('conversations', 'create', {
        employeeId: config.employeeId,
        title: `飞书 · ${employee.name || chatId}`.slice(0, 80),
      })
      conversationId = conversation.id
      await ctx!.storage.set(conversationKey, conversationId)
    }
  }

  const userMessageId = randomUUID()
  if (shared) {
    await ctx!.services.data!.mutate('messages', 'append', {
      conversationId,
      message: { id: userMessageId, role: 'user', content: text, timestamp: Date.now(), source: 'feishu' },
    }).catch((err) => logError('飞书用户消息落库失败:', err))
  }

  // 共享主会话：把已有对话历史一起送入模型，保持与主窗口同一份上下文
  let chatMessages: Array<{ role: string; content: string }> = [{ role: 'user', content: text }]
  if (shared) {
    try {
      const all = await ctx!.services.data!.query<any>('messages', { filter: { conversationId } })
      const history = all
        .filter((item) => (item?.role === 'user' || item?.role === 'assistant')
          && typeof item.content === 'string' && item.content.trim().length > 0 && item.isError !== true)
        .map((item) => ({ role: item.role, content: item.content }))
      if (history.length > 0) chatMessages = history
    } catch (err) {
      logError('飞书读取共享会话历史失败:', err)
    }
  }

  await sendText(chatId, t('feishu.bot.processing'))
  let answer = ''
  let errorText = ''
  try {
    await ctx!.services.execute!.execute(
      {
        kind: 'agent-chat',
        employeeId: config.employeeId,
        providerId,
        modelId,
        messages: chatMessages,
        conversationId,
        useSkills: true,
        enableThinking: false,
        minimalMode: false,
        highPermission: false,
      },
      {
        onChunk: (chunk: string) => {
          answer += chunk
        },
        onToolCall: (toolCall) => {
          if (toolCall?.name) ctx?.services.logger.info(`飞书任务工具调用: ${toolCall.name}`)
        },
        onError: (error: string) => {
          errorText = error
          ctx?.services.logger.warn(`飞书任务执行出错: ${error}`)
        },
      },
    )
  } catch (err: any) {
    errorText = err?.message || String(err)
    ctx?.services.logger.error('飞书任务执行失败:', err)
  }

  if (!answer.trim()) {
    const failure = errorText ? `${t('feishu.bot.error')}${errorText}` : t('feishu.bot.empty')
    if (shared) {
      await ctx!.services.data!.mutate('messages', 'upsert', {
        conversationId,
        message: { id: randomUUID(), role: 'assistant', content: failure, timestamp: Date.now(), isError: true, source: 'feishu' },
      }).catch((err) => logError('飞书失败结果落库失败:', err))
    }
    await replyText(messageId, splitText(failure, TEXT_LIMIT)[0])
    return
  }
  if (shared) {
    await ctx!.services.data!.mutate('messages', 'upsert', {
      conversationId,
      message: { id: randomUUID(), role: 'assistant', content: answer, timestamp: Date.now(), source: 'feishu' },
    }).catch((err) => logError('飞书回答落库失败:', err))
  }
  const parts = splitText(answer, TEXT_LIMIT)
  await replyText(messageId, parts[0])
  for (let index = 1; index < parts.length; index += 1) {
    await sendText(chatId, parts[index])
  }
  if (errorText) await sendText(chatId, splitText(`${t('feishu.bot.error')}${errorText}`, TEXT_LIMIT)[0])
}

export async function activate(context: PluginContext): Promise<void> {
  ctx = context
  const logger = context.services.logger

  ctx.ipc.handle('status', () => status)

  ctx.ipc.handle('config-get', async () => {
    const config = await readConfig()
    const hasSecret = !!(await context.services.secrets!.get(SECRET_KEY))
    return { config, hasSecret, status }
  })

  ctx.ipc.handle('employee-options', async () => {
    const employees = await context.services.data!.query<EmployeeRow>('employees', { limit: 500 })
    return employees
      .filter((item) => !!item?.id)
      .map((item) => ({ value: item.id, label: item.name || item.id }))
  })

  ctx.ipc.handle('config-save', async (payload) => {
    const patch = (payload ?? {}) as {
      appId?: unknown
      enabled?: unknown
      employeeId?: unknown
      allowedUsers?: unknown
      appSecret?: unknown
    }
    const config: FeishuConfig = {
      appId: String(patch.appId ?? '').trim(),
      enabled: patch.enabled === true,
      employeeId: String(patch.employeeId ?? ''),
      allowedUsers: normalizeAllowedUsers(patch.allowedUsers),
    }
    if (typeof patch.appSecret === 'string' && patch.appSecret.trim()) {
      await context.services.secrets!.set(SECRET_KEY, patch.appSecret.trim())
    }
    await context.storage.set(CONFIG_KEY, config)
    logger.info(`飞书配置已保存（enabled=${config.enabled}）`)
    void startConnection()
    const hasSecret = !!(await context.services.secrets!.get(SECRET_KEY))
    return { config, hasSecret }
  })

  ctx.ipc.handle('config-clear-secret', async () => {
    await context.services.secrets!.delete(SECRET_KEY)
    const config = await readConfig()
    await context.storage.set(CONFIG_KEY, { ...config, enabled: false })
    await stopConnection()
    setStatus({ state: 'disabled' })
    return { ok: true }
  })

  ctx.ipc.handle('test-connection', async (payload) => {
    const input = (payload ?? {}) as { appId?: unknown; appSecret?: unknown }
    const appId = String(input.appId ?? '').trim()
    const typedSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : ''
    const appSecret = typedSecret || (await context.services.secrets!.get(SECRET_KEY)) || ''
    return testConnection(appId, appSecret)
  })

  void startConnection()
}

export async function deactivate(): Promise<void> {
  await stopConnection()
  chatQueues.clear()
  seenMessageIds.clear()
  ctx = null
}
