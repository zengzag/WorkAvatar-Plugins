/** 飞书消息解析与白名单判断（纯函数，便于单测） */

/** 解析飞书文本消息 content（JSON 字符串，形如 {"text":"你好"}） */
export function extractText(content: unknown): string {
  if (typeof content !== 'string' || !content) return ''
  try {
    const parsed = JSON.parse(content) as { text?: unknown }
    return typeof parsed?.text === 'string' ? parsed.text : ''
  } catch {
    return ''
  }
}

/** 去掉群聊里的 @_user_N 占位符并压缩空白 */
export function stripMentions(text: string): string {
  return text.replace(/@_user_\d+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 用户白名单归一化：兼容数组与换行/逗号分隔字符串 */
export function normalizeAllowedUsers(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : []
  const values = list.map((item) => String(item).trim()).filter(Boolean)
  return [...new Set(values)]
}

/** 发送者是否命中白名单（空名单表示不限制） */
export function isUserAllowed(
  senderId: Record<string, string | undefined> | undefined,
  allowed: string[],
): boolean {
  if (allowed.length === 0) return true
  if (!senderId) return false
  const candidates = [senderId.open_id, senderId.union_id, senderId.user_id]
  return candidates.some((value) => !!value && allowed.includes(value))
}

/** 按长度切分文本，避免超过飞书单条消息上限 */
export function splitText(text: string, limit: number): string[] {
  if (limit <= 0) return [text]
  const parts: string[] = []
  for (let i = 0; i < text.length; i += limit) parts.push(text.slice(i, i + limit))
  return parts.length ? parts : ['']
}
