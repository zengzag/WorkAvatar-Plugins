/**
 * notes 渲染端纯函数工具：树排序、模糊匹配、字数统计、时间格式化等。
 * 无 React/DOM 依赖，便于单测覆盖。
 */
import type { NoteNode, NotesSortDirection, NotesTreeSort } from './types'

export interface FlatNote {
  relPath: string
  name: string
  dir: string
  mtime: number
  size: number
}

export interface HighlightPart {
  text: string
  match: boolean
}

/** 路径最后一段（文件名） */
export function baseName(relPath: string): string {
  const parts = relPath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || relPath
}

/** 路径所在目录（不含文件名），根目录返回空串 */
export function dirOf(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(0, idx) : ''
}

/** 展平笔记树中的文件节点（深度优先，保持原始顺序） */
export function flattenNotes(tree: NoteNode[]): FlatNote[] {
  const out: FlatNote[] = []
  const walk = (nodes: NoteNode[]) => {
    for (const node of nodes) {
      if (node.type === 'folder') {
        if (node.children) walk(node.children)
      } else {
        out.push({
          relPath: node.relPath,
          name: node.name,
          dir: dirOf(node.relPath),
          mtime: node.mtime,
          size: node.size,
        })
      }
    }
  }
  walk(tree)
  return out
}

const SEPARATOR_RE = /[\s/\-_.()[\]{},]/

/**
 * 模糊匹配打分：按子序列匹配（大小写不敏感），
 * 连续命中、词首命中、驼峰命中得分更高；不匹配返回 -1。
 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const t = target.toLowerCase()
  if (!t) return -1

  let score = 0
  let cursor = 0
  let prevMatch = -2
  let streak = 0

  for (let i = 0; i < q.length; i++) {
    const ch = q[i]
    if (ch === ' ') continue
    let found = -1
    for (let j = cursor; j < t.length; j++) {
      if (t[j] === ch) {
        found = j
        break
      }
    }
    if (found < 0) return -1

    let part = 1
    if (found === prevMatch + 1) {
      streak++
      part += streak * 1.5
    } else {
      streak = 0
    }
    if (found === 0 || SEPARATOR_RE.test(t[found - 1] || '')) part += 6
    const original = target[found] || ''
    if (original && original === original.toUpperCase() && original !== original.toLowerCase()) part += 2
    part -= Math.min(found, 24) * 0.04
    score += part
    cursor = found + 1
    prevMatch = found
  }

  // 目标越短越精确（避免长路径仅因命中位置靠前而排在前面）
  score += Math.max(0, 12 - target.length * 0.08)
  // 文件名命中优先于目录命中
  const nameScore = fuzzySubsequenceScore(q, baseName(target).toLowerCase())
  if (nameScore >= 0) score += nameScore * 0.5
  return score
}

function fuzzySubsequenceScore(q: string, t: string): number {
  let cursor = 0
  let score = 0
  for (const ch of q) {
    if (ch === ' ') continue
    const found = t.indexOf(ch, cursor)
    if (found < 0) return -1
    score += found === 0 || SEPARATOR_RE.test(t[found - 1] || '') ? 3 : 1
    cursor = found + 1
  }
  return score
}

/** 按查询串过滤并排序笔记；空查询返回全部（按修改时间倒序） */
export function filterNotes(notes: FlatNote[], query: string, limit = 50): FlatNote[] {
  const q = query.trim()
  if (!q) {
    return [...notes].sort((a, b) => b.mtime - a.mtime).slice(0, limit)
  }
  const scored: Array<{ note: FlatNote; score: number }> = []
  for (const note of notes) {
    const score = fuzzyScore(q, note.relPath)
    if (score >= 0) scored.push({ note, score })
  }
  scored.sort((a, b) => b.score - a.score || b.note.mtime - a.note.mtime)
  return scored.slice(0, limit).map((item) => item.note)
}

/** 树排序：文件夹始终优先，同类型内按名称/修改时间排序 */
export function sortNoteTree(
  nodes: NoteNode[],
  sort: NotesTreeSort,
  direction: NotesSortDirection,
): NoteNode[] {
  const factor = direction === 'desc' ? -1 : 1
  return nodes
    .map((node) => (node.children ? { ...node, children: sortNoteTree(node.children, sort, direction) } : node))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
      if (sort === 'mtime') {
        const diff = a.mtime - b.mtime
        if (diff !== 0) return diff * factor
        return a.name.localeCompare(b.name, 'zh-CN') * factor
      }
      return a.name.localeCompare(b.name, 'zh-CN') * factor
    })
}

/** 中英文混合字数统计（CJK 按字、拉丁按词） */
export function countWords(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u4e00-\u9fa5\u3040-\u30ff]/g) || []).length
  const en = (text.replace(/[\u4e00-\u9fa5\u3040-\u30ff]/g, ' ').match(/\b\w+\b/g) || []).length
  return cjk + en
}

/** 阅读时长（分钟，按 300 字/分钟估算，至少 1 分钟） */
export function readingMinutes(words: number): number {
  if (words <= 0) return 0
  return Math.max(1, Math.ceil(words / 300))
}

/** 匹配高亮切分：大小写不敏感，返回按命中拆分的文本段 */
export function highlightMatches(text: string, query: string): HighlightPart[] {
  const q = query.trim()
  if (!q) return [{ text, match: false }]
  const lowerText = text.toLowerCase()
  const lowerQ = q.toLowerCase()
  const parts: HighlightPart[] = []
  let cursor = 0
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerQ, cursor)
    if (idx < 0) {
      parts.push({ text: text.slice(cursor), match: false })
      break
    }
    if (idx > cursor) parts.push({ text: text.slice(cursor, idx), match: false })
    parts.push({ text: text.slice(idx, idx + q.length), match: true })
    cursor = idx + q.length
  }
  return parts.length > 0 ? parts : [{ text, match: false }]
}

/** 相对时间文案（刚刚 / x 分钟前 / x 小时前 / x 天前 / 日期） */
export function formatRelativeTime(
  timestamp: number,
  now: number = Date.now(),
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  if (!timestamp) return ''
  const diff = now - timestamp
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  const zh = locale === 'zh-CN'
  if (diff < minute) return zh ? '刚刚' : 'just now'
  if (diff < hour) {
    const n = Math.floor(diff / minute)
    return zh ? `${n} 分钟前` : `${n} min ago`
  }
  if (diff < day) {
    const n = Math.floor(diff / hour)
    return zh ? `${n} 小时前` : `${n} hr ago`
  }
  if (diff < 7 * day) {
    const n = Math.floor(diff / day)
    return zh ? `${n} 天前` : `${n} d ago`
  }
  const date = new Date(timestamp)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return locale === 'zh-CN' ? `${y}/${m}/${d}` : `${m}/${d}/${y}`
}

/** 面包屑路径段：目录段 + 文件名 */
export function breadcrumbSegments(relPath: string): string[] {
  return relPath.replace(/\\/g, '/').split('/').filter(Boolean)
}

/** 文件大小格式化（B/KB/MB） */
export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 绝对路径 → app-file:// URL（宿主协议，可在渲染进程加载本地图片）。
 *  使用固定 host `local`，避免 Chromium 把 `app-file:///C:/...` 规范化成 `app-file://c/...` 丢失盘符。 */
export function pathToAppFileUrl(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((seg, idx) => {
      const value = encodeURIComponent(seg)
      return idx === 0 ? value.replace(/%3A/i, ':') : value
    })
    .join('/')
  return `app-file://local/${encoded}`
}

/** 目录绝对路径 → 以 / 结尾的 app-file:// 基础 URL（供 new URL 解析相对图片） */
export function dirToAppFileUrl(absDir: string): string {
  const url = pathToAppFileUrl(absDir)
  return url.endsWith('/') ? url : `${url}/`
}

const ABSOLUTE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

/** 解析笔记中的相对图片路径为 app-file:// 绝对 URL；外链/data/blob 原样返回 */
export function resolveNoteAssetUrl(baseUrl: string | null | undefined, src: string): string {
  if (!src || ABSOLUTE_URL_RE.test(src) || src.startsWith('/') || !baseUrl) return src
  try {
    return new URL(src, baseUrl).href
  } catch {
    return src
  }
}

/** 将相对 Markdown 链接解析为 vault 内 relPath；非 .md / 外链 / 越界返回 null */
export function resolveNoteRelPath(fromRelPath: string | null, href: string): string | null {
  if (!fromRelPath || !href) return null
  if (ABSOLUTE_URL_RE.test(href) || href.startsWith('#')) return null
  let clean = href
  try {
    clean = decodeURI(href)
  } catch { /* 保持原文 */ }
  clean = clean.split('#')[0].split('?')[0].replace(/\\/g, '/')
  if (!clean.toLowerCase().endsWith('.md')) return null
  const segments = [...dirOf(fromRelPath).split('/').filter(Boolean), ...clean.split('/')]
  const out: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (out.length === 0) return null
      out.pop()
    } else {
      out.push(segment)
    }
  }
  return out.length > 0 ? out.join('/') : null
}

/** 解析 TSV 文本为二维数组（去掉 Excel 尾随空行） */
export function parseTSV(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => line.split('\t'))
}

/** 是否像从 Excel/表格软件复制出的 TSV（多行含制表符，或单行至少 3 列） */
export function looksLikeTSV(text: string): boolean {
  if (!text || !text.includes('\t')) return false
  const lines = text.replace(/\r\n?/g, '\n').split('\n').filter((line) => line !== '')
  if (lines.length === 0) return false
  if (lines.length >= 2) return lines.some((line) => line.includes('\t'))
  return (lines[0].split('\t').length || 0) >= 3
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

/** 二维数组 → GFM Markdown 表格（首行作为表头） */
export function rowsToMarkdownTable(rows: string[][], keepEmptyRows = false): string {
  const data = keepEmptyRows ? rows : rows.filter((row) => row.some((cell) => cell.trim() !== ''))
  if (data.length === 0) return ''
  const columns = Math.max(...data.map((row) => row.length))
  const normalized = data.map((row) => {
    const next = row.map(escapeTableCell)
    while (next.length < columns) next.push('')
    return next
  })
  const header = normalized[0]
  const body = normalized.slice(1)
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${Array(columns).fill('---').join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
  ]
  return lines.join('\n')
}

/** 生成空表格 Markdown（withHeader=false 时表头为空） */
export function emptyMarkdownTable(rows: number, columns: number, withHeader = true): string {
  const safeRows = Math.max(1, Math.min(30, Math.floor(rows)))
  const safeCols = Math.max(1, Math.min(12, Math.floor(columns)))
  const header = withHeader ? Array(safeCols).fill('表头') : Array(safeCols).fill(' ')
  const data = [header, ...Array(Math.max(0, safeRows - 1)).fill(Array(safeCols).fill(' '))]
  return rowsToMarkdownTable(data, true)
}

/** 统一 TSV 行列矩形化（不足补空串） */
export function normalizeTsvRows(rows: string[][]): string[][] {
  if (rows.length === 0) return []
  const columns = Math.max(...rows.map((row) => row.length))
  return rows.map((row) => {
    const next = [...row]
    while (next.length < columns) next.push('')
    return next
  })
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 生成独立 HTML 文档（导出用），baseHref 用于解析笔记中的相对图片路径 */
export function buildHtmlDocument(title: string, bodyHtml: string, baseHref?: string): string {
  const base = baseHref ? `\n  <base href="${escapeHtml(baseHref)}">` : ''
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${base}
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 48px 24px 96px;
      background: #fff;
      color: #1f2328;
      font: 16px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    main { max-width: 820px; margin: 0 auto; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin: 1.6em 0 0.6em; font-weight: 600; }
    h1 { font-size: 2em; } h2 { font-size: 1.5em; } h3 { font-size: 1.25em; }
    p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
    a { color: #1677ff; }
    img { max-width: 100%; height: auto; border-radius: 6px; }
    blockquote { margin-left: 0; padding: 0.2em 1em; color: #57606a; border-left: 3px solid #d0d7de; }
    code { padding: 0.15em 0.4em; border-radius: 4px; background: #f6f8fa; font-family: "JetBrains Mono", Consolas, monospace; font-size: 0.9em; }
    pre { padding: 14px 16px; overflow: auto; border-radius: 8px; background: #f6f8fa; }
    pre code { padding: 0; background: transparent; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 8px 12px; border: 1px solid #d0d7de; text-align: left; }
    th { background: #f6f8fa; }
    hr { border: 0; border-top: 1px solid #d0d7de; margin: 2em 0; }
    @media (prefers-color-scheme: dark) {
      body { background: #16181d; color: #e6edf3; }
      a { color: #58a6ff; }
      blockquote { color: #9da7b3; border-left-color: #30363d; }
      code, pre, th { background: #1f242c; }
      th, td, hr { border-color: #30363d; }
    }
  </style>
</head>
<body>
  <main>
${bodyHtml}
  </main>
</body>
</html>
`
}
