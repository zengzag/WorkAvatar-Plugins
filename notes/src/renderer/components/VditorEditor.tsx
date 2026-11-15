import { memo, useEffect, useMemo, useRef, useCallback, useState } from 'react'
import { theme, Dropdown, App, Modal, Input, InputNumber, Switch, Button, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import {
  InsertRowAboveOutlined,
  InsertRowBelowOutlined,
  InsertRowLeftOutlined,
  InsertRowRightOutlined,
  DeleteRowOutlined,
  DeleteColumnOutlined,
  CopyOutlined,
  BoldOutlined,
  ItalicOutlined,
  StrikethroughOutlined,
  CodeOutlined,
  LinkOutlined,
} from '@ant-design/icons'
import Vditor from 'vditor'
import 'vditor/dist/index.css'
import { useAppearance, hostT, saveImage, getAbsolutePath, openExternal } from '../store'
import { VDITOR_CDN } from '../constants'
import EditorToolbar from './EditorToolbar'
import {
  dirOf,
  dirToAppFileUrl,
  resolveNoteAssetUrl,
  resolveNoteRelPath,
  parseTSV,
  looksLikeTSV,
  normalizeTsvRows,
  rowsToMarkdownTable,
  emptyMarkdownTable,
} from '../utils'
import type { NoteEditorMode } from '../types'

interface Props {
  tabId: string
  content: string
  mode: NoteEditorMode
  saveStatus: 'saved' | 'saving' | 'dirty'
  locateText: string | null
  relPath: string | null
  externalAbsPath: string | null
  onContentChange: (content: string) => void
  onSave: () => void
  onLocateHandled: () => void
  onSelectionChange?: (count: number) => void
  onOpenNote?: (relPath: string) => void
}

const AUTOSAVE_DELAY = 800

function toVditorMode(mode: NoteEditorMode): 'ir' | 'sv' {
  return mode === 'split' ? 'sv' : 'ir'
}

/** 从 Vditor IR 链接节点文本中提取目标地址（[text](url) 或裸 url） */
function extractIrLinkHref(element: HTMLElement): string {
  const text = (element.textContent || '').trim()
  const md = /\]\(([^)\s]+)\)/.exec(text)
  if (md) return md[1]
  const paren = /\(([^)\s]+)\)/.exec(text)
  if (paren) return paren[1]
  const anchor = element.querySelector('a')?.getAttribute('href')
  return anchor || ''
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5-]/g, '')
}

/** 文档内锚点跳转：优先 id，其次按标题文本/ slug 匹配 */
function scrollToAnchor(root: HTMLElement, fragment: string): void {
  let id = fragment
  try {
    id = decodeURIComponent(fragment)
  } catch { /* 保持原文 */ }
  const byId = root.querySelector(`[id="${id.replace(/"/g, '\\"')}"]`) as HTMLElement | null
  if (byId) {
    byId.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  const normalized = id.replace(/[-_]+/g, ' ').toLowerCase()
  const headings = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
  const target = headings.find((heading) => {
    const text = (heading.textContent || '').trim()
    return text.toLowerCase() === normalized || slugifyHeading(text) === id.toLowerCase()
  })
  target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

/** 链接输入归一化：无协议且非锚点/相对路径时补 https:// */
function normalizeLinkUrl(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value
  if (value.startsWith('#') || value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return value
  return `https://${value}`
}

/** 从剪贴板 HTML 中提取第一个表格为二维文本（用于贴入已有表格） */
function htmlTableToRows(html: string): string[][] {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const table = doc.querySelector('table')
    if (!table) return []
    return Array.from(table.querySelectorAll('tr')).map((tr) =>
      Array.from(tr.querySelectorAll('th, td')).map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim())
    )
  } catch {
    return []
  }
}

// 表格区域选择辅助：计算矩形范围内所有单元格
function computeTableCells(start: HTMLTableCellElement, end: HTMLTableCellElement): HTMLTableCellElement[] {
  const table = start.closest('table')
  if (!table || !table.contains(end)) return [start]
  const rows = Array.from(table.querySelectorAll('tr'))
  const startRow = start.closest('tr')
  const endRow = end.closest('tr')
  if (!startRow || !endRow) return [start]
  const startRowIndex = rows.indexOf(startRow)
  const endRowIndex = rows.indexOf(endRow)
  if (startRowIndex < 0 || endRowIndex < 0) return [start]
  const minRow = Math.min(startRowIndex, endRowIndex)
  const maxRow = Math.max(startRowIndex, endRowIndex)
  const minCol = Math.min(start.cellIndex, end.cellIndex)
  const maxCol = Math.max(start.cellIndex, end.cellIndex)
  const cells: HTMLTableCellElement[] = []
  for (let r = minRow; r <= maxRow; r++) {
    const row = rows[r]
    if (!row) continue
    const rowCells = Array.from(row.querySelectorAll('td, th'))
    for (let c = minCol; c <= maxCol; c++) {
      const cell = rowCells[c] as HTMLTableCellElement | undefined
      if (cell) cells.push(cell)
    }
  }
  return cells
}

// 表格区域选择辅助：将矩形区域转为 TSV（可粘贴到 Excel）
function tableCellsToTSV(start: HTMLTableCellElement, end: HTMLTableCellElement): string {
  const table = start.closest('table')
  if (!table || !table.contains(end)) return (start.textContent || '').trim()
  const rows = Array.from(table.querySelectorAll('tr'))
  const startRow = start.closest('tr')!
  const endRow = end.closest('tr')!
  const startRowIndex = rows.indexOf(startRow)
  const endRowIndex = rows.indexOf(endRow)
  const minRow = Math.min(startRowIndex, endRowIndex)
  const maxRow = Math.max(startRowIndex, endRowIndex)
  const minCol = Math.min(start.cellIndex, end.cellIndex)
  const maxCol = Math.max(start.cellIndex, end.cellIndex)
  const lines: string[] = []
  for (let r = minRow; r <= maxRow; r++) {
    const row = rows[r]
    if (!row) continue
    const rowCells = Array.from(row.querySelectorAll('td, th'))
    const parts: string[] = []
    for (let c = minCol; c <= maxCol; c++) {
      const cell = rowCells[c] as HTMLTableCellElement | undefined
      parts.push(cell ? (cell.textContent || '').replace(/\t/g, ' ').replace(/\n/g, ' ').trim() : '')
    }
    lines.push(parts.join('\t'))
  }
  return lines.join('\n')
}

// 解析 TSV 为二维数组（去掉 Excel 尾随空行）见 utils.parseTSV

function cleanWordHtml(html: string): string {
  let cleaned = html
  cleaned = cleaned.replace(/<\!--\[if[\s\S]*?endif\]-->/gi, '')
  cleaned = cleaned.replace(/<\!--[\s\S]*?-->/g, '')
  cleaned = cleaned.replace(/<style[\s\S]*?<\/style>/gi, '')
  cleaned = cleaned.replace(/<xml[\s\S]*?<\/xml>/gi, '')
  cleaned = cleaned.replace(/<o:[\w]+[^>]*>[\s\S]*?<\/o:[\w]+>/gi, '')
  cleaned = cleaned.replace(/<o:[\w]+[^>]*\/>/gi, '')
  cleaned = cleaned.replace(/<w:[\w]+[^>]*>[\s\S]*?<\/w:[\w]+>/gi, '')
  cleaned = cleaned.replace(/<m:[\w]+[^>]*>[\s\S]*?<\/m:[\w]+>/gi, '')
  cleaned = cleaned.replace(/ class=(['"])(?:Mso|mso)[^'"]*\1/gi, '')
  cleaned = cleaned.replace(/\s+style=(['"])(?:mso-|font-|text-|tab-|margin|padding)[^'"]*\1/gi, '')
  cleaned = cleaned.replace(/<(\w+)(?:\s+xmlns:\w+="[^"]*")+/g, '<$1')
  cleaned = cleaned.replace(/<\/?(?:html|head|body|meta|link|title)[^>]*>/gi, '')
  // 复选框（Notion/GitHub/网页）→ 任务列表文本，列表项前缀由 li 转换补上 "- "
  cleaned = cleaned.replace(/<input\b[^>]*type=["']?checkbox["']?[^>]*>/gi, (tag) =>
    /\bchecked\b/i.test(tag) ? '[x] ' : '[ ] '
  )
  return cleaned
}

function htmlToMarkdown(html: string): string {
  const cleanedHtml = cleanWordHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(cleanedHtml, 'text/html')
  let result = nodeToMarkdown(doc.body)
  result = result.replace(/\n{3,}/g, '\n\n')
  result = result.replace(/^\s+|\s+$/g, '')
  return result
}

function getStyle(element: HTMLElement, prop: string): string {
  return element.style.getPropertyValue(prop) || ''
}

function isBold(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === 'strong' || tag === 'b') return true
  const weight = getStyle(element, 'font-weight')
  return ['bold', 'bolder', '700', '800', '900'].includes(weight)
}

function isItalic(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === 'em' || tag === 'i') return true
  const style = getStyle(element, 'font-style')
  return style === 'italic' || style === 'oblique'
}

function isStrike(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === 's' || tag === 'strike' || tag === 'del') return true
  const decoration = getStyle(element, 'text-decoration')
  return decoration.includes('line-through')
}

function isUnderline(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === 'u') return true
  const decoration = getStyle(element, 'text-decoration')
  return decoration.includes('underline')
}

function nodeToMarkdown(node: Node, listIndent = ''): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent || ''
    return text.replace(/\s+/g, ' ')
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return ''

  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  if (tag === 'script' || tag === 'style' || tag === 'xml' || tag.startsWith('o:') || tag.startsWith('w:') || tag.startsWith('m:')) {
    return ''
  }

  let children = ''
  if (tag === 'ul' || tag === 'ol') {
    const items = Array.from(el.children)
      .filter((li) => li.tagName.toLowerCase() === 'li')
      .map((li, i) => {
        const prefix = tag === 'ol' ? `${i + 1}. ` : '- '
        const content = Array.from(li.childNodes)
          .map((child) => {
            if (child.nodeType === Node.ELEMENT_NODE) {
              const childTag = (child as HTMLElement).tagName.toLowerCase()
              if (childTag === 'ul' || childTag === 'ol') {
                return '\n' + nodeToMarkdown(child, listIndent + '  ')
              }
            }
            return nodeToMarkdown(child, listIndent)
          })
          .join('')
        return `${listIndent}${prefix}${content.trim()}`
      })
      .join('\n')
    return `\n${items}\n\n`
  } else if (tag === 'li') {
    return Array.from(el.childNodes)
      .map((child) => {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const childTag = (child as HTMLElement).tagName.toLowerCase()
          if (childTag === 'ul' || childTag === 'ol') {
            return '\n' + nodeToMarkdown(child, listIndent + '  ')
          }
        }
        return nodeToMarkdown(child, listIndent)
      })
      .join('')
  } else {
    children = Array.from(el.childNodes)
      .map((child) => nodeToMarkdown(child, listIndent))
      .join('')
  }

  switch (tag) {
    case 'h1': return `\n# ${children.trim()}\n\n`
    case 'h2': return `\n## ${children.trim()}\n\n`
    case 'h3': return `\n### ${children.trim()}\n\n`
    case 'h4': return `\n#### ${children.trim()}\n\n`
    case 'h5': return `\n##### ${children.trim()}\n\n`
    case 'h6': return `\n###### ${children.trim()}\n\n`
    case 'p': {
      const align = getStyle(el, 'text-align')
      if (align === 'center') return `\n<center>${children.trim()}</center>\n\n`
      return `\n${children}\n\n`
    }
    case 'div': {
      if (children.trim().length === 0) return ''
      return `\n${children}\n\n`
    }
    case 'br':
      return '\n'
    case 'strong':
    case 'b':
      return children ? `**${children.trim()}**` : ''
    case 'em':
    case 'i':
      return children ? `*${children.trim()}*` : ''
    case 'u':
      return children ? `<u>${children}</u>` : ''
    case 's':
    case 'strike':
    case 'del':
      return children ? `~~${children.trim()}~~` : ''
    case 'a': {
      const href = el.getAttribute('href') || ''
      return href ? `[${children}](${href})` : children
    }
    case 'img': {
      const src = el.getAttribute('src') || ''
      const alt = el.getAttribute('alt') || ''
      if (!src) return ''
      return `![${alt || hostT('imageAltText')}](${src})\n`
    }
    case 'blockquote':
      return `\n> ${children.trim().split('\n').join('\n> ')}\n\n`
    case 'code':
      if (el.parentElement?.tagName.toLowerCase() === 'pre') {
        return children
      }
      return children ? `\`${children}\`` : ''
    case 'pre': {
      const codeEl = el.querySelector('code')
      const lang = codeEl?.className.match(/language-(\w+)/)?.[1] || ''
      const code = codeEl ? codeEl.textContent || '' : el.textContent || ''
      return `\n\`\`\`${lang}\n${code.trim()}\n\`\`\`\n\n`
    }
    case 'hr':
      return '\n---\n\n'
    case 'table': {
      return convertTableToMarkdown(el)
    }
    case 'thead':
    case 'tbody':
    case 'tfoot':
      return children
    case 'tr':
    case 'td':
    case 'th':
      return children
    case 'span':
    case 'font':
    case 'label':
    case 'mark': {
      let result = children
      if (isBold(el)) result = `**${result.trim()}**`
      if (isItalic(el)) result = `*${result.trim()}*`
      if (isStrike(el)) result = `~~${result.trim()}~~`
      if (isUnderline(el)) result = `<u>${result}</u>`
      return result
    }
    case 'sup':
      return children ? `<sup>${children.trim()}</sup>` : ''
    case 'sub':
      return children ? `<sub>${children.trim()}</sub>` : ''
    default:
      return children
  }
}

function convertTableToMarkdown(tableEl: HTMLElement): string {
  const rows: string[][] = []
  const alignments: ('left' | 'center' | 'right' | null)[] = []
  const trs = Array.from(tableEl.querySelectorAll('tr'))

  trs.forEach((tr) => {
    const cells: string[] = []
    const cellAligns: ('left' | 'center' | 'right' | null)[] = []
    tr.querySelectorAll('th, td').forEach((cell, idx) => {
      const cellEl = cell as HTMLElement
      const align = cellEl.getAttribute('align') || getStyle(cellEl, 'text-align')
      let colAlign: 'left' | 'center' | 'right' | null = null
      if (align === 'center') colAlign = 'center'
      else if (align === 'right') colAlign = 'right'
      else if (align === 'left') colAlign = 'left'

      cellAligns[idx] = colAlign
      cells.push((cell.textContent || '').trim().replace(/\|/g, '\\|').replace(/\n/g, ' '))
    })
    if (cells.length > 0) {
      rows.push(cells)
      if (rows.length === 1 || alignments.length === 0) {
        for (let i = 0; i < cells.length; i++) {
          alignments[i] = cellAligns[i] || null
        }
      }
    }
  })

  if (rows.length === 0) return ''

  const colCount = Math.max(...rows.map((r) => r.length))
  const header = rows[0]
  while (header.length < colCount) header.push('')

  const sep = Array(colCount).fill(0).map((_, i) => {
    const a = alignments[i]
    if (a === 'center') return ':---:'
    if (a === 'right') return '---:'
    return '---'
  })

  const body = rows.slice(1).map((row) => {
    while (row.length < colCount) row.push('')
    return `| ${row.join(' | ')} |`
  })

  return `\n| ${header.join(' | ')} |\n| ${sep.join(' | ')} |\n${body.join('\n')}\n\n`
}

const VditorEditorInner: React.FC<Props> = ({
  content, mode, saveStatus, locateText, relPath, externalAbsPath,
  onContentChange, onSave, onLocateHandled, onSelectionChange, onOpenNote,
}) => {
  const { token } = theme.useToken()
  const t = hostT
  const { isDark, locale } = useAppearance()
  const { message } = App.useApp()

  const containerRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const vditorRef = useRef<Vditor | null>(null)
  const isReadOnly = mode === 'preview'
  const vditorMode = toVditorMode(mode)

  const lastExternalContent = useRef(content)
  const lastInternalContent = useRef(content)
  const onContentChangeRef = useRef(onContentChange)
  const onSaveRef = useRef(onSave)
  const onSelectionChangeRef = useRef(onSelectionChange)
  useEffect(() => { onContentChangeRef.current = onContentChange }, [onContentChange])
  useEffect(() => { onSaveRef.current = onSave }, [onSave])
  useEffect(() => { onSelectionChangeRef.current = onSelectionChange }, [onSelectionChange])

  // 笔记相对图片（attachments/...）需要 app-file:// 绝对 URL 才能在渲染进程显示
  const [assetBaseUrl, setAssetBaseUrl] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const resolveBase = async () => {
      if (externalAbsPath) {
        if (!cancelled) setAssetBaseUrl(dirToAppFileUrl(dirOf(externalAbsPath)))
        return
      }
      if (!relPath) {
        if (!cancelled) setAssetBaseUrl(null)
        return
      }
      try {
        const abs = await getAbsolutePath(relPath)
        if (!cancelled) setAssetBaseUrl(dirToAppFileUrl(dirOf(abs)))
      } catch {
        if (!cancelled) setAssetBaseUrl(null)
      }
    }
    resolveBase()
    return () => { cancelled = true }
  }, [relPath, externalAbsPath])

  const resolveImages = useCallback((root: HTMLElement | null) => {
    if (!root || !assetBaseUrl) return
    root.querySelectorAll('img').forEach((node) => {
      const img = node as HTMLImageElement
      const src = img.getAttribute('src') || ''
      const resolved = resolveNoteAssetUrl(assetBaseUrl, src)
      if (resolved !== src) img.setAttribute('src', resolved)
    })
  }, [assetBaseUrl])

  useEffect(() => {
    if (!assetBaseUrl) return
    const roots = [containerRef.current, previewRef.current].filter((el): el is HTMLDivElement => !!el)
    if (roots.length === 0) return
    const run = () => roots.forEach((root) => resolveImages(root))
    run()
    const observer = new MutationObserver(run)
    roots.forEach((root) => observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    }))
    return () => observer.disconnect()
  }, [assetBaseUrl, resolveImages, isReadOnly])

  // 链接点击：阅读模式直接打开；编辑模式 Ctrl/Cmd+点击打开（避免干扰光标编辑）
  useEffect(() => {
    const roots = [containerRef.current, previewRef.current].filter((el): el is HTMLDivElement => !!el)
    if (roots.length === 0) return
    const handleClick = (e: MouseEvent) => {
      const modified = e.ctrlKey || e.metaKey
      if (!isReadOnly && !modified) return
      const target = e.target as HTMLElement
      const anchor = target.closest('a') as HTMLAnchorElement | null
      const irLink = target.closest('[data-type="a"]') as HTMLElement | null
      if (!anchor && !irLink) return
      const href = anchor?.getAttribute('href') || (irLink ? extractIrLinkHref(irLink) : '')
      if (!href) return
      if (href.startsWith('#')) {
        e.preventDefault()
        scrollToAnchor(e.currentTarget as HTMLElement, href.slice(1))
        return
      }
      if (/^(https?:|mailto:)/i.test(href)) {
        e.preventDefault()
        openExternal(href).catch(() => { /* ignore */ })
        return
      }
      if (relPath) {
        const targetRel = resolveNoteRelPath(relPath, href)
        if (targetRel) {
          e.preventDefault()
          onOpenNote?.(targetRel)
        }
      }
    }
    roots.forEach((root) => root.addEventListener('click', handleClick, true))
    return () => roots.forEach((root) => root.removeEventListener('click', handleClick, true))
  }, [isReadOnly, relPath, onOpenNote])

  // 表格矩形选区状态：拖动 td/th 生成，仅在 IR 模式生效
  const tableSelRef = useRef<{ start: HTMLTableCellElement; end: HTMLTableCellElement } | null>(null)
  // 右键/光标命中的表格单元格，用于行/列操作
  const [tableCell, setTableCell] = useState<HTMLTableCellElement | null>(null)
  const [tableToolbar, setTableToolbar] = useState<{ top: number; left: number } | null>(null)
  const tableToolbarHoverRef = useRef(false)
  const [selectionBubble, setSelectionBubble] = useState<{ top: number; left: number } | null>(null)
  const selectionBubbleHoverRef = useRef(false)

  const [linkModalOpen, setLinkModalOpen] = useState(false)
  const [linkText, setLinkText] = useState('')
  const [linkUrl, setLinkUrl] = useState('')
  const [tableModalOpen, setTableModalOpen] = useState(false)
  const [tableRows, setTableRows] = useState(3)
  const [tableCols, setTableCols] = useState(3)
  const [tableHeader, setTableHeader] = useState(true)
  const [imageDragOver, setImageDragOver] = useState(false)

  /** 当前光标所在的表格单元格（用于表格工具栏、Tab 导航与粘贴） */
  const getCurrentCell = useCallback((): HTMLTableCellElement | null => {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return null
    const node = sel.getRangeAt(0).startContainer
    const element = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement
    const cell = element?.closest('td, th') as HTMLTableCellElement | null
    return cell && containerRef.current?.contains(cell) ? cell : null
  }, [])

  /** 光标是否位于代码块/行内代码中（此时粘贴保持原始文本，不做表格/链接转换） */
  const isCursorInCodeBlock = useCallback((): boolean => {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return false
    const node = sel.getRangeAt(0).startContainer
    const element = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement
    if (!element) return false
    if (element.closest('code')) return true
    const root = containerRef.current?.querySelector('.vditor-ir pre.vditor-reset') as HTMLElement | null
    const pre = element.closest('pre')
    return !!pre && !!root && pre !== root && root.contains(pre)
  }, [])

  const clearTableSelection = useCallback(() => {
    // 编辑器容器与预览容器都可能存在选中单元格，需同时清理
    ;[containerRef.current, previewRef.current].forEach((c) => {
      if (!c) return
      c.querySelectorAll('.vditor-table-selected').forEach((el) => {
        el.classList.remove('vditor-table-selected')
      })
    })
    tableSelRef.current = null
  }, [])

  const updateTableHighlight = useCallback((start: HTMLTableCellElement, end: HTMLTableCellElement) => {
    ;[containerRef.current, previewRef.current].forEach((c) => {
      if (!c) return
      c.querySelectorAll('.vditor-table-selected').forEach((el) => {
        el.classList.remove('vditor-table-selected')
      })
    })
    const cells = computeTableCells(start, end)
    cells.forEach((cell) => cell.classList.add('vditor-table-selected'))
  }, [])

  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (saveStatus !== 'dirty') return
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current)
    autosaveTimer.current = setTimeout(() => onSaveRef.current(), AUTOSAVE_DELAY)
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current)
    }
  }, [content, saveStatus])

  useEffect(() => {
    if (isReadOnly) return
    const handler = () => {
      const sel = window.getSelection()
      const text = sel?.toString() || ''
      onSelectionChangeRef.current?.(text.length)
    }
    document.addEventListener('selectionchange', handler)
    return () => document.removeEventListener('selectionchange', handler)
  }, [isReadOnly, vditorMode])

  // 表格矩形选区：在 td/th 上按下并拖动超过阈值进入选区模式，
  // 单击不触发（编辑模式保留 Vditor 原生光标编辑，预览模式不干扰文本选择）。
  // 编辑模式（IR）与预览模式均生效。根容器随模式切换：IR→编辑器，预览→预览容器。
  useEffect(() => {
    if (vditorMode === 'sv') return // SV 源码模式不生效
    const root = isReadOnly ? previewRef.current : containerRef.current
    if (!root) return

    let dragStarted = false
    let startCell: HTMLTableCellElement | null = null
    let startX = 0
    let startY = 0

    const onMouseMove = (me: MouseEvent) => {
      if (!startCell) return
      const dx = Math.abs(me.clientX - startX)
      const dy = Math.abs(me.clientY - startY)
      if (!dragStarted && (dx > 4 || dy > 4)) {
        dragStarted = true
        const sel = window.getSelection()
        sel?.removeAllRanges()
        const table = startCell.closest('table')
        if (table) table.style.userSelect = 'none'
      }
      if (dragStarted) {
        me.preventDefault()
        const elem = document.elementFromPoint(me.clientX, me.clientY) as HTMLElement | null
        const newEnd = elem?.closest('td, th') as HTMLTableCellElement | null
        if (newEnd && root.contains(newEnd) && startCell.closest('table') === newEnd.closest('table')) {
          updateTableHighlight(startCell, newEnd)
          tableSelRef.current = { start: startCell, end: newEnd }
        }
      }
    }

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      if (startCell) {
        const table = startCell.closest('table')
        if (table) table.style.userSelect = ''
      }
      if (dragStarted) {
        // 拖拽选区后恢复编辑器焦点与一个折叠光标位，保证后续 Ctrl+C/V 落在编辑器上，
        // 也避免 Vditor 自身 paste 处理器因 selection 为空而抛 getRangeAt 错误。
        const editorEl = containerRef.current?.querySelector('.vditor-ir pre.vditor-reset') as HTMLElement | null
        if (editorEl && startCell) {
          editorEl.focus()
          const range = document.createRange()
          range.setStart(startCell, 0)
          range.collapse(true)
          const sel = window.getSelection()
          sel?.removeAllRanges()
          sel?.addRange(range)
        }
      } else {
        // 单击未拖动：清除选区
        clearTableSelection()
      }
      startCell = null
      dragStarted = false
    }

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement
      const cell = target.closest('td, th') as HTMLTableCellElement | null
      if (!cell || !root.contains(cell) || !cell.closest('table')) {
        clearTableSelection()
        return
      }
      startCell = cell
      startX = e.clientX
      startY = e.clientY
      dragStarted = false
      tableSelRef.current = { start: cell, end: cell }
      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
    }

    root.addEventListener('mousedown', onMouseDown, true)
    return () => {
      root.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
    }
  }, [isReadOnly, vditorMode, clearTableSelection, updateTableHighlight])

  // 光标进入表格时展示浮动操作条（增删行列、复制表格）
  useEffect(() => {
    if (isReadOnly || vditorMode !== 'ir') {
      setTableToolbar(null)
      return
    }
    const container = containerRef.current
    if (!container) return
    let raf = 0
    const update = () => {
      if (tableToolbarHoverRef.current) return
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed) {
        setTableToolbar(null)
        return
      }
      const cell = getCurrentCell()
      if (!cell) {
        setTableCell(null)
        setTableToolbar(null)
        return
      }
      setTableCell(cell)
      const containerRect = container.getBoundingClientRect()
      const cellRect = cell.getBoundingClientRect()
      const tableRect = (cell.closest('table') as HTMLTableElement | null)?.getBoundingClientRect() || cellRect
      const toolbarWidth = 250
      const left = Math.min(
        Math.max(tableRect.left - containerRect.left, 4),
        Math.max(4, containerRect.width - toolbarWidth),
      )
      // 优先放在整张表格上方，空间不足时放在当前单元格下方
      let top = tableRect.top - containerRect.top - 36
      if (top < 2) top = cellRect.bottom - containerRect.top + 6
      setTableToolbar({ top, left })
    }
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(update)
    }
    const hide = () => {
      cancelAnimationFrame(raf)
      setTableToolbar(null)
    }
    document.addEventListener('selectionchange', schedule)
    container.addEventListener('click', schedule)
    container.addEventListener('keyup', schedule)
    const scrollEl = container.querySelector('.vditor-ir') as HTMLElement | null
    scrollEl?.addEventListener('scroll', hide, { passive: true })
    schedule()
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('selectionchange', schedule)
      container.removeEventListener('click', schedule)
      container.removeEventListener('keyup', schedule)
      scrollEl?.removeEventListener('scroll', hide)
    }
  }, [isReadOnly, vditorMode, getCurrentCell])

  // 选中文本时展示浮动格式工具条（加粗/斜体/删除线/行内代码/链接）
  useEffect(() => {
    if (isReadOnly || vditorMode !== 'ir') {
      setSelectionBubble(null)
      return
    }
    const container = containerRef.current
    if (!container) return
    let raf = 0
    const update = () => {
      if (selectionBubbleHoverRef.current) return
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        setSelectionBubble(null)
        return
      }
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) {
        setSelectionBubble(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setSelectionBubble(null)
        return
      }
      const containerRect = container.getBoundingClientRect()
      const width = 190
      const left = Math.min(
        Math.max(rect.left - containerRect.left + rect.width / 2, width / 2 + 4),
        Math.max(width / 2 + 4, containerRect.width - width / 2 - 4),
      )
      let top = rect.top - containerRect.top - 36
      if (top < 2) top = rect.bottom - containerRect.top + 8
      setSelectionBubble({ top, left })
    }
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(update)
    }
    const hide = () => {
      if (!selectionBubbleHoverRef.current) setSelectionBubble(null)
    }
    document.addEventListener('selectionchange', schedule)
    container.addEventListener('mouseup', schedule)
    container.addEventListener('keyup', schedule)
    const scrollEl = container.querySelector('.vditor-ir') as HTMLElement | null
    scrollEl?.addEventListener('scroll', hide, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('selectionchange', schedule)
      container.removeEventListener('mouseup', schedule)
      container.removeEventListener('keyup', schedule)
      scrollEl?.removeEventListener('scroll', hide)
    }
  }, [isReadOnly, vditorMode])

  // 通过隐藏 textarea + execCommand 写入剪贴板（不依赖焦点与异步权限）
  const writeClipboardText = useCallback((text: string): boolean => {
    if (!text) return false
    const activeEl = document.activeElement as HTMLElement | null
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { /* ignore */ }
    document.body.removeChild(textarea)
    if (activeEl && typeof activeEl.focus === 'function') {
      activeEl.focus()
    }
    return ok
  }, [])

  // 表格选区复制：拖拽选区会清空文本选区，浏览器默认 copy 事件不会触发，故用 keydown 拦截。
  const copyTableSelectionToClipboard = useCallback(() => {
    const sel = tableSelRef.current
    if (!sel) return false
    return writeClipboardText(tableCellsToTSV(sel.start, sel.end))
  }, [writeClipboardText])

  /** 复制整张表格为 TSV（可直接粘贴到 Excel） */
  const copyWholeTable = useCallback(() => {
    const table = getCurrentCell()?.closest('table')
    if (!table) return
    const tsv = Array.from(table.querySelectorAll('tr'))
      .map((tr) => Array.from(tr.querySelectorAll('td, th'))
        .map((cell) => (cell.textContent || '').replace(/\t/g, ' ').replace(/\n/g, ' ').trim())
        .join('\t'))
      .join('\n')
    if (writeClipboardText(tsv)) message.success(t('tableCopied'))
  }, [getCurrentCell, writeClipboardText, message])

  // 表格行/列操作：基于右键命中的单元格生成操作上下文，
  // 若存在同表矩形选区则作用于整个选中区域。
  const getTableOpContext = useCallback(() => {
    const cell = tableCell
    if (!cell || !cell.isConnected) return null
    const table = cell.closest('table')!
    const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tr'))
    let startCell = cell
    let endCell = cell
    const sel = tableSelRef.current
    if (sel && sel.start.closest('table') === table) {
      startCell = sel.start
      endCell = sel.end
    }
    const startRowIdx = rows.indexOf(startCell.closest('tr')!)
    const endRowIdx = rows.indexOf(endCell.closest('tr')!)
    if (startRowIdx < 0 || endRowIdx < 0) return null
    return {
      table,
      rows,
      minRow: Math.min(startRowIdx, endRowIdx),
      maxRow: Math.max(startRowIdx, endRowIdx),
      minCol: Math.min(startCell.cellIndex, endCell.cellIndex),
      maxCol: Math.max(startCell.cellIndex, endCell.cellIndex),
    }
  }, [tableCell])

  // 表格 DOM 变更后同步到 Vditor 内容与 store
  const commitTableChange = useCallback((table: HTMLTableElement) => {
    table.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }))
    clearTableSelection()
    setTableCell(null)
    setTableToolbar(null)
    try {
      const value = vditorRef.current?.getValue() || ''
      lastInternalContent.current = value
      if (value !== lastExternalContent.current) {
        onContentChangeRef.current(value)
      }
    } catch { /* ignore */ }
  }, [clearTableSelection])

  const insertRow = useCallback((where: 'above' | 'below') => {
    const ctx = getTableOpContext()
    if (!ctx) return
    const src = where === 'above' ? ctx.rows[ctx.minRow] : ctx.rows[ctx.maxRow]
    if (!src) return
    const newTr = src.cloneNode(true) as HTMLTableRowElement
    newTr.querySelectorAll('td, th').forEach((c) => { c.textContent = '' })
    if (where === 'above') {
      src.before(newTr)
    } else {
      src.after(newTr)
    }
    commitTableChange(ctx.table)
  }, [getTableOpContext, commitTableChange])

  const insertColumn = useCallback((where: 'left' | 'right') => {
    const ctx = getTableOpContext()
    if (!ctx) return
    const colIndex = where === 'left' ? ctx.minCol : ctx.maxCol
    ctx.rows.forEach((tr) => {
      const refCell = tr.cells[colIndex]
      if (!refCell) return
      const newCell = document.createElement(refCell.tagName)
      if (where === 'left') {
        refCell.before(newCell)
      } else {
        refCell.after(newCell)
      }
    })
    commitTableChange(ctx.table)
  }, [getTableOpContext, commitTableChange])

  const deleteRow = useCallback(() => {
    const ctx = getTableOpContext()
    if (!ctx) return
    for (let r = ctx.maxRow; r >= ctx.minRow; r--) {
      ctx.rows[r]?.remove()
    }
    if (ctx.table.querySelectorAll('tr').length === 0) ctx.table.remove()
    commitTableChange(ctx.table)
  }, [getTableOpContext, commitTableChange])

  const deleteColumn = useCallback(() => {
    const ctx = getTableOpContext()
    if (!ctx) return
    ctx.rows.forEach((tr) => {
      for (let c = ctx.maxCol; c >= ctx.minCol; c--) {
        tr.cells[c]?.remove()
      }
    })
    if (ctx.table.querySelectorAll('tr').length === 0) ctx.table.remove()
    commitTableChange(ctx.table)
  }, [getTableOpContext, commitTableChange])

  /** Tab / Shift+Tab 在表格单元格间移动（末尾 Tab 自动补行），贴近 Excel/Typora 习惯 */
  const moveTableCell = useCallback((cell: HTMLTableCellElement, backwards: boolean) => {
    const table = cell.closest('table') as HTMLTableElement | null
    const row = cell.closest('tr')
    if (!table || !row) return
    const rows = Array.from(table.querySelectorAll('tr'))
    const rowIndex = rows.indexOf(row)
    if (rowIndex < 0) return
    const cells = Array.from(row.querySelectorAll<HTMLTableCellElement>('td, th'))
    const cellIndex = cells.indexOf(cell)
    let target: HTMLTableCellElement | null = null
    let appendedRow = false

    if (backwards) {
      if (cellIndex > 0) {
        target = cells[cellIndex - 1]
      } else if (rowIndex > 0) {
        const prevCells = Array.from(rows[rowIndex - 1].querySelectorAll<HTMLTableCellElement>('td, th'))
        target = prevCells[prevCells.length - 1] || null
      }
    } else if (cellIndex < cells.length - 1) {
      target = cells[cellIndex + 1]
    } else if (rowIndex < rows.length - 1) {
      target = rows[rowIndex + 1].querySelector('td, th') as HTMLTableCellElement | null
    } else {
      const template = rows[rows.length - 1]
      if (template) {
        const newTr = template.cloneNode(true) as HTMLTableRowElement
        newTr.querySelectorAll('td, th').forEach((node) => { node.textContent = '' })
        table.appendChild(newTr)
        target = newTr.querySelector('td, th') as HTMLTableCellElement | null
        appendedRow = true
      }
    }
    if (!target) return

    if (appendedRow) {
      table.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }))
      try {
        const value = vditorRef.current?.getValue() || ''
        lastInternalContent.current = value
        if (value !== lastExternalContent.current) onContentChangeRef.current(value)
      } catch { /* ignore */ }
    }

    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(target)
    range.collapse(backwards)
    selection?.removeAllRanges()
    selection?.addRange(range)
    ;(target.closest('.vditor-ir') as HTMLElement | null)?.focus()
    setTableCell(target)
  }, [])

  const toolbar = useMemo(() => [
    'undo', 'redo', '|',
    'headings', 'bold', 'italic', 'strike', '|',
    'line', 'quote', 'list', 'ordered-list', 'check', 'outdent', 'indent', '|',
    'code', 'inline-code', 'link', 'table',
  ], [])

  const lang = locale === 'en-US' ? 'en_US' : 'zh_CN'

  const insertTextAtCursor = useCallback((text: string) => {
    const vditor = vditorRef.current
    if (!vditor) return
    const container = containerRef.current
    const savedCursor = savedCursorRef.current

    // 恢复文件选择/异步操作前缓存的光标
    if (savedCursor) {
      if (savedCursor.kind === 'sv') {
        const textarea = container?.querySelector('.vditor-sv textarea') as HTMLTextAreaElement | null
        if (textarea) {
          textarea.focus()
          textarea.selectionStart = savedCursor.start
          textarea.selectionEnd = savedCursor.end
        }
      } else {
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(savedCursor.range)
        const irEl = container?.querySelector('.vditor-ir pre.vditor-reset') as HTMLElement | null
        irEl?.focus()
      }
      savedCursorRef.current = null
    }

    // 无有效编辑器选区时（例如直接选择图片文件后焦点在文件框上），落到文末
    const currentSelection = window.getSelection()
    const hasEditorRange = !!(currentSelection && currentSelection.rangeCount > 0
      && container?.contains(currentSelection.getRangeAt(0).commonAncestorContainer))
    if (!hasEditorRange) {
      const irEl = container?.querySelector('.vditor-ir pre.vditor-reset') as HTMLElement | null
      const svTextarea = container?.querySelector('.vditor-sv textarea') as HTMLTextAreaElement | null
      if (irEl) {
        irEl.focus()
        const range = document.createRange()
        range.selectNodeContents(irEl)
        range.collapse(false)
        currentSelection?.removeAllRanges()
        currentSelection?.addRange(range)
      } else if (svTextarea) {
        svTextarea.focus()
        svTextarea.selectionStart = svTextarea.selectionEnd = svTextarea.value.length
      }
    }

    try {
      // insertMD 走 Lute 渲染，表格/图片/链接/多段文本都能正确生成 IR 结构
      vditor.insertMD(text)
      const value = vditor.getValue()
      lastInternalContent.current = value
      if (value !== lastExternalContent.current) {
        onContentChangeRef.current(value)
      }
      return
    } catch { /* 回退到纯文本插入 */ }

    try {
      document.execCommand('insertText', false, text)
    } catch {
      vditor.setValue((vditor.getValue() || '') + text)
    }
    const value = vditor.getValue()
    lastInternalContent.current = value
    if (value !== lastExternalContent.current) {
      onContentChangeRef.current(value)
    }
  }, [])

  const imageInputRef = useRef<HTMLInputElement | null>(null)
  // 文件选择框会抢走焦点，插入图片前先缓存编辑器光标，插入时恢复
  const savedCursorRef = useRef<
    | { kind: 'sv'; start: number; end: number }
    | { kind: 'ir'; range: Range }
    | null
  >(null)

  const captureEditorCursor = useCallback(() => {
    const container = containerRef.current
    const svTextarea = container?.querySelector('.vditor-sv textarea') as HTMLTextAreaElement | null
    if (svTextarea && document.activeElement === svTextarea) {
      savedCursorRef.current = { kind: 'sv', start: svTextarea.selectionStart, end: svTextarea.selectionEnd }
      return
    }
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && container?.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      savedCursorRef.current = { kind: 'ir', range: sel.getRangeAt(0).cloneRange() }
    } else {
      savedCursorRef.current = null
    }
  }, [])

  const handlePickImage = useCallback(() => {
    captureEditorCursor()
    imageInputRef.current?.click()
  }, [captureEditorCursor])

  const handleImageInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue
      try {
        const arrayBuffer = await file.arrayBuffer()
        const relPath = await saveImage(arrayBuffer, file.name || 'pasted-image.png')
        if (relPath) {
          const alt = file.name.replace(/\.[^.]+$/, '') || hostT('imageAltText')
          insertTextAtCursor(`![${alt}](${relPath})\n`)
        }
      } catch (err: any) {
        message.error(err?.message || hostT('imageInsertFailed'))
      }
    }
  }, [insertTextAtCursor, message])

  const handleImageDragOver = useCallback((e: React.DragEvent) => {
    if (isReadOnly) return
    const hasImage = Array.from(e.dataTransfer.items || []).some(
      (item) => item.kind === 'file' && item.type.startsWith('image/')
    )
    if (!hasImage) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    setImageDragOver(true)
  }, [isReadOnly])

  const handleImageDragLeave = useCallback((e: React.DragEvent) => {
    const related = e.relatedTarget as Node | null
    if (related && e.currentTarget.contains(related)) return
    setImageDragOver(false)
  }, [])

  const handleImageDrop = useCallback(async (e: React.DragEvent) => {
    if (isReadOnly) return
    const files = Array.from(e.dataTransfer.files).filter((file) => file.type.startsWith('image/'))
    if (files.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    setImageDragOver(false)
    // 将光标移动到拖放位置，图片插入到用户预期的位置
    const caretApi = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null
    }
    const range = caretApi.caretRangeFromPoint?.(e.clientX, e.clientY)
    const container = containerRef.current
    if (range && container?.contains(range.startContainer)) {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      ;(container.querySelector('.vditor-ir') as HTMLElement | null)?.focus()
    }
    for (const file of files) {
      try {
        const relPath = await saveImage(await file.arrayBuffer(), file.name || 'dropped-image.png')
        if (relPath) {
          const alt = file.name.replace(/\.[^.]+$/, '') || hostT('imageAltText')
          insertTextAtCursor(`![${alt}](${relPath})\n`)
        }
      } catch (err: any) {
        message.error(err?.message || hostT('imageInsertFailed'))
      }
    }
  }, [isReadOnly, insertTextAtCursor, message])

  const handleOpenLink = useCallback(() => {
    captureEditorCursor()
    setLinkText(window.getSelection()?.toString().trim() || '')
    setLinkUrl('')
    setLinkModalOpen(true)
  }, [captureEditorCursor])

  const handleConfirmLink = useCallback(() => {
    const url = normalizeLinkUrl(linkUrl)
    if (!url) {
      message.warning(t('linkUrlRequired'))
      return
    }
    const label = linkText.trim() || url
    insertTextAtCursor(`[${label}](${url})`)
    setLinkModalOpen(false)
    setLinkText('')
    setLinkUrl('')
  }, [linkText, linkUrl, insertTextAtCursor, message])

  const handleOpenTable = useCallback(() => {
    setTableRows(3)
    setTableCols(3)
    setTableHeader(true)
    setTableModalOpen(true)
  }, [])

  const handleConfirmTable = useCallback(() => {
    insertTextAtCursor(`\n${emptyMarkdownTable(tableRows, tableCols, tableHeader)}\n`)
    setTableModalOpen(false)
  }, [tableRows, tableCols, tableHeader, insertTextAtCursor])

  /** HTML 粘贴中的 data:image 内联图片落盘为 attachments，避免笔记体积膨胀 */
  const persistEmbeddedImages = useCallback(async (markdown: string): Promise<string> => {
    if (!markdown.includes('data:image/')) return markdown
    const regex = /!\[([^\]]*)\]\((data:image\/[a-z0-9.+-]+;base64,[^)]+)\)/gi
    const matches = Array.from(markdown.matchAll(regex))
    let result = markdown
    for (const match of matches) {
      const [full, alt, dataUrl] = match
      try {
        const blob = await (await fetch(dataUrl)).blob()
        const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*$/, '')
        const relPath = await saveImage(await blob.arrayBuffer(), `pasted-image.${ext}`)
        if (relPath) result = result.replace(full, `![${alt}](${relPath})`)
      } catch { /* 保留原 data URL */ }
    }
    return result
  }, [])

  /** 从指定单元格开始填充二维数据，行列不足时自动扩展（Excel 风格粘贴） */
  const fillTableFromCell = useCallback((
    table: HTMLTableElement,
    startCell: HTMLTableCellElement,
    inputRows: string[][],
  ): HTMLTableCellElement | null => {
    const tsvRows = normalizeTsvRows(inputRows)
    if (tsvRows.length === 0) return null
    const rows = Array.from(table.querySelectorAll('tr'))
    const startRow = startCell.closest('tr')
    if (!startRow) return null
    const startRowIndex = rows.indexOf(startRow)
    const startCol = startCell.cellIndex
    let endRowIdx = startRowIndex
    let endColIdx = startCol
    for (let r = 0; r < tsvRows.length; r++) {
      let rowIndex = startRowIndex + r
      if (rowIndex >= rows.length) {
        const template = rows[rows.length - 1]
        if (!template) break
        const newTr = template.cloneNode(true) as HTMLTableRowElement
        newTr.querySelectorAll('td, th').forEach((cell) => { cell.textContent = '' })
        table.appendChild(newTr)
        rows.push(newTr)
        rowIndex = rows.length - 1
      }
      const rowCells = Array.from(rows[rowIndex].querySelectorAll<HTMLTableCellElement>('td, th'))
      for (let c = 0; c < tsvRows[r].length; c++) {
        const colIndex = startCol + c
        let cell = rowCells[colIndex]
        if (!cell) {
          cell = document.createElement((rows[rowIndex] as HTMLTableRowElement).cells[0]?.tagName || 'td') as HTMLTableCellElement
          rows[rowIndex].appendChild(cell)
          rowCells.push(cell)
        }
        cell.textContent = tsvRows[r][c]
        endRowIdx = rowIndex
        endColIdx = Math.max(endColIdx, colIndex)
      }
    }
    table.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    const endRow = rows[endRowIdx]
    const endCells = endRow ? Array.from(endRow.querySelectorAll<HTMLTableCellElement>('td, th')) : []
    const endCell = endCells[endColIdx] || null
    try {
      const value = vditorRef.current?.getValue() || ''
      lastInternalContent.current = value
      if (value !== lastExternalContent.current) {
        onContentChangeRef.current(value)
      }
    } catch { /* ignore */ }
    return endCell
  }, [])

  // 表格选区内粘贴：将剪贴板 TSV 填充到选区起始位置（Excel 风格"贴入"）。
  // 返回是否已处理，供 document 级 paste 拦截（拖拽选区后编辑器失焦，需全局兜底）。
  const pasteTableSelection = useCallback((e: ClipboardEvent): boolean => {
    const tableSel = tableSelRef.current
    if (!tableSel) return false
    const cbd = e.clipboardData
    if (!cbd) return false
    const text = cbd.getData('text/plain') || ''
    if (!text) return false
    const table = tableSel.start.closest('table')
    if (!table) return false
    const newEnd = fillTableFromCell(table, tableSel.start, parseTSV(text))
    if (newEnd) {
      updateTableHighlight(tableSel.start, newEnd)
      tableSelRef.current = { start: tableSel.start, end: newEnd }
    }
    return true
  }, [fillTableFromCell, updateTableHighlight])

  const handlePaste = useCallback((e: ClipboardEvent) => {
    if (!vditorRef.current) return
    const container = containerRef.current
    if (!container) return
    const target = e.target as Node | null
    // document 级监听：仅处理落在编辑器内的粘贴，避免劫持搜索框等其他输入
    if (!target || !container.contains(target)) return

    // 粘贴以当前光标为准，清理可能残留的文件选择缓存
    savedCursorRef.current = null
    const cbd = e.clipboardData
    if (!cbd) return

    const imageFiles = Array.from(cbd.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file)
    if (imageFiles.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      // 串行落盘并插入，避免多张图片同时 insertMD 争抢同一光标
      void (async () => {
        for (const blob of imageFiles) {
          try {
            const relPath = await saveImage(await blob.arrayBuffer(), blob.name || 'pasted-image.png')
            if (relPath) {
              insertTextAtCursor(`![${blob.name?.replace(/\.[^.]+$/, '') || hostT('imageAltText')}](${relPath})\n`)
            }
          } catch (err) {
            console.error('Save image error:', err)
          }
        }
      })()
      return
    }

    const html = cbd.getData('text/html')
    const text = cbd.getData('text/plain')
    const rtf = cbd.getData('text/rtf')
    const inCode = isCursorInCodeBlock()

    // 1) 表格内粘贴：HTML 表格或 TSV 直接按单元格填充（Excel/Word 兼容）
    const currentCell = getCurrentCell()
    const currentTable = currentCell?.closest('table') as HTMLTableElement | null
    if (currentCell && currentTable && !inCode) {
      if (html && /<table[\s>]/i.test(html)) {
        const rows = normalizeTsvRows(htmlTableToRows(html))
        if (rows.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          fillTableFromCell(currentTable, currentCell, rows)
          return
        }
      }
      if (looksLikeTSV(text)) {
        e.preventDefault()
        e.stopPropagation()
        fillTableFromCell(currentTable, currentCell, parseTSV(text))
        return
      }
    }

    // 2) URL 覆盖选中文本 → Markdown 链接
    const trimmed = text.trim()
    const isSingleUrl = !html && !/\s/.test(trimmed) && /^(https?:\/\/|mailto:)\S+$/i.test(trimmed)
    if (isSingleUrl && !inCode) {
      const selected = window.getSelection()?.toString().trim() || ''
      if (selected && selected !== trimmed) {
        e.preventDefault()
        e.stopPropagation()
        insertTextAtCursor(`[${selected}](${trimmed})`)
        return
      }
    }

    // 3) 表格外粘贴纯 TSV → 生成 Markdown 表格
    if (!html && looksLikeTSV(text) && !inCode) {
      const table = rowsToMarkdownTable(normalizeTsvRows(parseTSV(text)))
      if (table) {
        e.preventDefault()
        e.stopPropagation()
        insertTextAtCursor(`\n${table}\n`)
        return
      }
    }

    const hasWordContent = html && (
      /class=(['"])(?:Mso|mso)/i.test(html) ||
      /xmlns:o="urn:schemas-microsoft-com/i.test(html) ||
      /<meta[^>]+content=WordDocument/i.test(html) ||
      /mso-/i.test(html) ||
      (rtf && rtf.length > 0)
    )

    const hasTable = html && /<table[\s>]/i.test(html)
    const hasDataImage = html && /<img[^>]+src=["']data:image/i.test(html)

    if (hasWordContent || hasTable || hasDataImage) {
      e.preventDefault()
      e.stopPropagation()

      const md = html && html.length > 0 ? htmlToMarkdown(html) : (text || '')
      if (!md.trim()) return
      if (hasDataImage) {
        // 先缓存光标：内联图片落盘为异步操作，期间焦点可能变化
        captureEditorCursor()
        persistEmbeddedImages(md).then((finalMd) => {
          if (finalMd.trim()) insertTextAtCursor(finalMd)
        })
      } else {
        insertTextAtCursor(md)
      }
    }
  }, [insertTextAtCursor, getCurrentCell, fillTableFromCell, isCursorInCodeBlock, captureEditorCursor, persistEmbeddedImages])

  // 统一在 document 捕获阶段处理粘贴：Vditor 自身监听注册更早，
  // 只有提前拦截才能识别 TSV/HTML 表格/URL 等扩展格式。
  useEffect(() => {
    if (isReadOnly) return
    const handler = (e: ClipboardEvent) => {
      if (pasteTableSelection(e)) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      handlePaste(e)
    }
    document.addEventListener('paste', handler, true)
    return () => document.removeEventListener('paste', handler, true)
  }, [isReadOnly, pasteTableSelection, handlePaste])

  // 表格选区复制兜底：拖拽选区后若焦点未完全恢复，container 级 keydown 可能收不到，
  // 用 document 级 capture 拦截 Ctrl/Cmd+C，命中表格选区则主动写入 TSV。
  useEffect(() => {
    if (isReadOnly || vditorMode === 'sv') return
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (copyTableSelectionToClipboard()) {
          e.preventDefault()
          e.stopPropagation()
        }
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [isReadOnly, vditorMode, copyTableSelectionToClipboard])

  useEffect(() => {
    if (isReadOnly || !containerRef.current) return

    const container = containerRef.current
    container.innerHTML = ''

    let vditor: Vditor | null = null
    let cancelled = false
    let rafId1: number
    let rafId2: number
    const resizeTimers: ReturnType<typeof setTimeout>[] = []

    const triggerResize = () => {
      window.dispatchEvent(new Event('resize'))
    }

    const initVditor = () => {
      if (cancelled || !container) return
      vditor = new Vditor(container, {
        value: content,
        mode: vditorMode,
        theme: isDark ? 'dark' : 'classic',
        icon: 'ant',
        lang,
        cdn: VDITOR_CDN,
        toolbar,
        height: '100%',
        minHeight: 200,
        placeholder: t('placeholder'),
        cache: { enable: false },
        counter: { enable: false },
        toolbarConfig: { pin: true },
        upload: {
          url: '',
          accept: 'image/*',
          multiple: false,
          base64ToLink: (base64: string) => base64,
          handler: (files: File[]) => {
            void (async () => {
              for (const file of files) {
                try {
                  const relPath = await saveImage(await file.arrayBuffer(), file.name || 'upload-image.png')
                  if (relPath) {
                    insertTextAtCursor(`![${file.name.replace(/\.[^.]+$/, '')}](${relPath})\n`)
                  }
                } catch (err) {
                  console.error('Save image error:', err)
                }
              }
            })()
            return null
          },
        },
        preview: {
          delay: 200,
          actions: [],
          hljs: { lineNumber: false, style: isDark ? 'github-dark' : 'github' },
          theme: { current: isDark ? 'dark' : 'light' },
          math: { inlineDigit: true, engine: 'KaTeX' },
        },
        outline: { enable: false, position: 'right' },
        hint: { delay: 200 },
        input: (value: string) => {
          lastInternalContent.current = value
          if (value !== lastExternalContent.current) {
            onContentChangeRef.current(value)
          }
        },
        after: () => {
          if (cancelled) return
          vditor!.setTheme(isDark ? 'dark' : 'classic', isDark ? 'dark' : 'light', isDark ? 'github-dark' : 'github')
          triggerResize()
          resizeTimers.push(setTimeout(triggerResize, 50))
          resizeTimers.push(setTimeout(triggerResize, 150))
        },
      })
      vditorRef.current = vditor
      lastInternalContent.current = content
    }

    // 失焦时同步最新内容到 store，避免切换文件时编辑未保存
    const handleFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as Node | null
      if (related && container.contains(related)) return
      if (!vditor) return
      try {
        const value = vditor.getValue()
        lastInternalContent.current = value
        if (value !== lastExternalContent.current) {
          onContentChangeRef.current(value)
        }
      } catch { /* ignore */ }
    }
    container.addEventListener('focusout', handleFocusOut)

    rafId1 = requestAnimationFrame(() => {
      rafId2 = requestAnimationFrame(initVditor)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(rafId1)
      cancelAnimationFrame(rafId2)
      resizeTimers.forEach(clearTimeout)
      container.removeEventListener('focusout', handleFocusOut)
      if (vditor) {
        try { vditor.destroy() } catch { /* ignore */ }
      }
      vditorRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReadOnly, vditorMode])

  useEffect(() => {
    if (!vditorRef.current) return
    try {
      vditorRef.current.setTheme(
        isDark ? 'dark' : 'classic',
        isDark ? 'dark' : 'light',
        isDark ? 'github-dark' : 'github',
      )
    } catch { /* ignore */ }
  }, [isDark])

  useEffect(() => {
    if (!vditorRef.current || isReadOnly) return
    if (content === lastInternalContent.current) return
    lastExternalContent.current = content
    try {
      vditorRef.current.setValue(content, true)
      lastInternalContent.current = content
    } catch { /* ignore */ }
  }, [content, isReadOnly])

  useEffect(() => {
    if (!isReadOnly || !previewRef.current) return
    const el = previewRef.current
    Vditor.preview(el, content, {
      cdn: VDITOR_CDN,
      mode: isDark ? 'dark' : 'light',
      hljs: { lineNumber: false, style: isDark ? 'github-dark' : 'github' },
      theme: { current: isDark ? 'dark' : 'light' },
      math: { inlineDigit: true, engine: 'KaTeX' },
    }).catch(() => { /* ignore */ })
    return () => {
      el.innerHTML = ''
    }
  }, [content, isReadOnly, isDark])

  useEffect(() => {
    if (isReadOnly) return
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        e.stopPropagation()
        onSaveRef.current()
      }
      // 表格内 Tab / Shift+Tab：按单元格移动，末尾自动补行
      if (e.key === 'Tab' && vditorMode === 'ir' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const cell = getCurrentCell()
        if (cell) {
          e.preventDefault()
          e.stopPropagation()
          moveTableCell(cell, e.shiftKey)
          return
        }
      }
      // Ctrl/Cmd+K 插入链接
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && vditorMode === 'ir') {
        e.preventDefault()
        e.stopPropagation()
        handleOpenLink()
        return
      }
      // 表格选区清空：Delete/Backspace 清空选中单元格内容（仅多格选区）
      if ((e.key === 'Delete' || e.key === 'Backspace') && vditorMode === 'ir') {
        const sel = tableSelRef.current
        if (sel && sel.start !== sel.end) {
          e.preventDefault()
          e.stopPropagation()
          const cells = computeTableCells(sel.start, sel.end)
          cells.forEach((cell) => { cell.textContent = '' })
          const table = sel.start.closest('table')
          if (table) {
            table.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContent' }))
          }
          clearTableSelection()
          try {
            const value = vditorRef.current?.getValue() || ''
            lastInternalContent.current = value
            if (value !== lastExternalContent.current) {
              onContentChangeRef.current(value)
            }
          } catch { /* ignore */ }
        }
      }
      // 表格选区复制：Ctrl/Cmd+C 主动写入 TSV 到剪贴板（仅 IR 编辑模式）
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && vditorMode === 'ir') {
        if (copyTableSelectionToClipboard()) {
          e.preventDefault()
          e.stopPropagation()
        }
      }
    }
    const el = containerRef.current
    el?.addEventListener('keydown', handler, true)
    return () => { el?.removeEventListener('keydown', handler, true) }
  }, [isReadOnly, vditorMode, clearTableSelection, copyTableSelectionToClipboard, getCurrentCell, moveTableCell, handleOpenLink])

  // Ctrl+A 全选：限制在当前编辑/预览容器内，避免选中笔记区域外的内容
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'a') return
      const activeEl = document.activeElement as HTMLElement | null
      const isEditableElsewhere = !!activeEl &&
        (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)

      if (isReadOnly) {
        const previewEl = previewRef.current
        if (!previewEl) return
        if (isEditableElsewhere && !previewEl.contains(activeEl)) return
        e.preventDefault()
        e.stopPropagation()
        const range = document.createRange()
        range.selectNodeContents(previewEl)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
        return
      }

      const container = containerRef.current
      if (!container) return
      if (isEditableElsewhere && !container.contains(activeEl)) return

      if (vditorMode === 'sv') {
        const textarea = container.querySelector('.vditor-sv textarea') as HTMLTextAreaElement | null
        if (!textarea) return
        e.preventDefault()
        e.stopPropagation()
        textarea.focus()
        textarea.select()
      } else {
        const editorEl = container.querySelector('.vditor-ir pre.vditor-reset') as HTMLElement | null
        if (!editorEl) return
        e.preventDefault()
        e.stopPropagation()
        const range = document.createRange()
        range.selectNodeContents(editorEl)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [isReadOnly, vditorMode])

  // 预览模式表格选区复制：预览容器非可编辑元素无 keydown 焦点，
  // 用 document 级别 keydown 监听 Ctrl/Cmd+C，通过 execCommand 主动写入剪贴板。
  useEffect(() => {
    if (!isReadOnly || vditorMode === 'sv') return
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (copyTableSelectionToClipboard()) {
          e.preventDefault()
          e.stopPropagation()
        }
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [isReadOnly, vditorMode, copyTableSelectionToClipboard])

  useEffect(() => {
    if (!locateText) return
    const root = isReadOnly ? previewRef.current : containerRef.current
    if (root) {
      const headings = root.querySelectorAll('h1, h2, h3, h4, h5, h6')
      let target: Element | null = null
      for (const h of Array.from(headings)) {
        if ((h.textContent || '').trim().includes(locateText)) { target = h; break }
      }
      if (!target) {
        const all = root.querySelectorAll('p, li, td, th, pre, span, div')
        for (const el of Array.from(all)) {
          if ((el.textContent || '').trim().includes(locateText)) { target = el; break }
        }
      }
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    onLocateHandled()
  }, [locateText, isReadOnly, vditorMode, onLocateHandled])

  const savedRangeRef = useRef<Range | null>(null)
  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    const target = e.target as HTMLElement
    const cell = target.closest('td, th') as HTMLTableCellElement | null
    setTableCell(cell && cell.closest('table') ? cell : null)
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0)
      const container = containerRef.current
      if (container && container.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange()
      }
    }
  }, [])

  const restoreSelection = useCallback(() => {
    const sel = window.getSelection()
    if (sel && savedRangeRef.current) {
      sel.removeAllRanges()
      sel.addRange(savedRangeRef.current)
    }
    vditorRef.current?.focus()
  }, [])

  /** 浮动工具条 mousedown 时暂存选区，避免点击按钮导致选区丢失 */
  const captureSelectionForCommand = useCallback(() => {
    const selection = window.getSelection()
    const container = containerRef.current
    if (selection && selection.rangeCount > 0 && container?.contains(selection.getRangeAt(0).commonAncestorContainer)) {
      savedRangeRef.current = selection.getRangeAt(0).cloneRange()
    }
  }, [])

  const triggerToolbarItem = useCallback((name: string) => {
    const container = containerRef.current
    if (!container) return
    restoreSelection()
    const btn = container.querySelector<HTMLElement>(`[data-type="${name}"]`)
    btn?.click()
  }, [restoreSelection])

  const triggerHeading = useCallback((tag: string) => {
    const container = containerRef.current
    if (!container) return
    restoreSelection()
    const headingsBtn = container.querySelector<HTMLElement>('[data-type="headings"]')
    const panelBtn = headingsBtn?.parentElement?.querySelector<HTMLElement>(`[data-tag="${tag}"]`)
    panelBtn?.click()
  }, [restoreSelection])

  const contextMenuItems: MenuProps['items'] = useMemo(() => {
    const tableSection: MenuProps['items'] = tableCell
      ? [
        { type: 'divider' },
        {
          key: 'table-ops', label: t('ctxTableOps'), children: [
            { key: 'row-above', label: t('ctxRowAbove'), onClick: () => insertRow('above') },
            { key: 'row-below', label: t('ctxRowBelow'), onClick: () => insertRow('below') },
            { key: 'col-left', label: t('ctxColLeft'), onClick: () => insertColumn('left') },
            { key: 'col-right', label: t('ctxColRight'), onClick: () => insertColumn('right') },
            { type: 'divider' },
            { key: 'del-row', label: t('ctxDelRow'), onClick: () => deleteRow() },
            { key: 'del-col', label: t('ctxDelCol'), onClick: () => deleteColumn() },
          ],
        },
      ]
      : []
    const items: MenuProps['items'] = [
      ...tableSection,
      {
        key: 'headings', label: t('ctxHeadings'), children: [
          { key: 'h1', label: 'H1', onClick: () => triggerHeading('h1') },
          { key: 'h2', label: 'H2', onClick: () => triggerHeading('h2') },
          { key: 'h3', label: 'H3', onClick: () => triggerHeading('h3') },
          { key: 'h4', label: 'H4', onClick: () => triggerHeading('h4') },
          { key: 'h5', label: 'H5', onClick: () => triggerHeading('h5') },
          { key: 'h6', label: 'H6', onClick: () => triggerHeading('h6') },
        ],
      },
      { type: 'divider' },
      {
        key: 'format', label: t('ctxFormat'), children: [
          { key: 'bold', label: t('ctxBold'), onClick: () => triggerToolbarItem('bold') },
          { key: 'italic', label: t('ctxItalic'), onClick: () => triggerToolbarItem('italic') },
          { key: 'strike', label: t('ctxStrike'), onClick: () => triggerToolbarItem('strike') },
        ],
      },
      {
        key: 'list', label: t('ctxListGroup'), children: [
          { key: 'list', label: t('ctxList'), onClick: () => triggerToolbarItem('list') },
          { key: 'ordered-list', label: t('ctxOrderedList'), onClick: () => triggerToolbarItem('ordered-list') },
          { key: 'check', label: t('ctxCheck'), onClick: () => triggerToolbarItem('check') },
          { type: 'divider' },
          { key: 'outdent', label: t('ctxOutdent'), onClick: () => triggerToolbarItem('outdent') },
          { key: 'indent', label: t('ctxIndent'), onClick: () => triggerToolbarItem('indent') },
        ],
      },
      {
        key: 'insert', label: t('ctxInsert'), children: [
          { key: 'quote', label: t('ctxQuote'), onClick: () => triggerToolbarItem('quote') },
          { key: 'line', label: t('ctxLine'), onClick: () => triggerToolbarItem('line') },
          { key: 'table', label: t('ctxTable'), onClick: () => triggerToolbarItem('table') },
          { type: 'divider' },
          { key: 'code', label: t('ctxCode'), onClick: () => triggerToolbarItem('code') },
          { key: 'inline-code', label: t('ctxInlineCode'), onClick: () => triggerToolbarItem('inline-code') },
          { key: 'link', label: t('ctxLink'), onClick: () => triggerToolbarItem('link') },
        ],
      },
    ]
    return items
  }, [t, triggerToolbarItem, triggerHeading, tableCell, insertRow, insertColumn, deleteRow, deleteColumn])

  const editorContent = (
    <div
      onContextMenu={handleContextMenu}
      onDragOver={isReadOnly ? undefined : handleImageDragOver}
      onDragLeave={isReadOnly ? undefined : handleImageDragLeave}
      onDrop={isReadOnly ? undefined : handleImageDrop}
      style={{
        flex: 1,
        minHeight: 0,
        position: 'relative',
        background: token.colorBgContainer,
      }}
    >
      <div
        ref={containerRef}
        className="notes-vditor-container"
        style={{
          position: 'absolute',
          inset: 0,
          visibility: isReadOnly ? 'hidden' : 'visible',
          zIndex: isReadOnly ? 1 : 2,
        }}
      />
      <div
        ref={previewRef}
        className="vditor-reset notes-preview"
        style={{
          position: 'absolute',
          inset: 0,
          overflow: 'auto',
          padding: '32px 32px 80px',
          color: token.colorText,
          visibility: isReadOnly ? 'visible' : 'hidden',
          zIndex: isReadOnly ? 2 : 1,
        }}
      />
      {tableToolbar && !isReadOnly && (
        <div
          className="notes-table-toolbar"
          data-testid="notes-table-toolbar"
          style={{ top: tableToolbar.top, left: tableToolbar.left }}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => { tableToolbarHoverRef.current = true }}
          onMouseLeave={() => { tableToolbarHoverRef.current = false }}
        >
          <Tooltip title={t('tableRowAbove')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<InsertRowAboveOutlined />} data-testid="notes-table-row-above" onClick={() => insertRow('above')} />
          </Tooltip>
          <Tooltip title={t('tableRowBelow')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<InsertRowBelowOutlined />} data-testid="notes-table-row-below" onClick={() => insertRow('below')} />
          </Tooltip>
          <span className="notes-table-toolbar-sep" />
          <Tooltip title={t('tableColLeft')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<InsertRowLeftOutlined />} data-testid="notes-table-col-left" onClick={() => insertColumn('left')} />
          </Tooltip>
          <Tooltip title={t('tableColRight')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<InsertRowRightOutlined />} data-testid="notes-table-col-right" onClick={() => insertColumn('right')} />
          </Tooltip>
          <span className="notes-table-toolbar-sep" />
          <Tooltip title={t('tableDeleteRow')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" danger icon={<DeleteRowOutlined />} data-testid="notes-table-row-delete" onClick={() => deleteRow()} />
          </Tooltip>
          <Tooltip title={t('tableDeleteColumn')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" danger icon={<DeleteColumnOutlined />} data-testid="notes-table-col-delete" onClick={() => deleteColumn()} />
          </Tooltip>
          <span className="notes-table-toolbar-sep" />
          <Tooltip title={t('tableCopy')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<CopyOutlined />} data-testid="notes-table-copy" onClick={copyWholeTable} />
          </Tooltip>
        </div>
      )}
      {selectionBubble && !isReadOnly && (
        <div
          className="notes-selection-toolbar"
          data-testid="notes-selection-toolbar"
          style={{ top: selectionBubble.top, left: selectionBubble.left }}
          onMouseDown={(e) => { e.preventDefault(); captureSelectionForCommand() }}
          onMouseEnter={() => { selectionBubbleHoverRef.current = true }}
          onMouseLeave={() => { selectionBubbleHoverRef.current = false }}
        >
          <Tooltip title={t('ctxBold')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<BoldOutlined />} data-testid="notes-bubble-bold" onClick={() => triggerToolbarItem('bold')} />
          </Tooltip>
          <Tooltip title={t('ctxItalic')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<ItalicOutlined />} data-testid="notes-bubble-italic" onClick={() => triggerToolbarItem('italic')} />
          </Tooltip>
          <Tooltip title={t('ctxStrike')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<StrikethroughOutlined />} data-testid="notes-bubble-strike" onClick={() => triggerToolbarItem('strike')} />
          </Tooltip>
          <Tooltip title={t('ctxInlineCode')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<CodeOutlined />} data-testid="notes-bubble-code" onClick={() => triggerToolbarItem('inline-code')} />
          </Tooltip>
          <span className="notes-table-toolbar-sep" />
          <Tooltip title={t('ctxLink')} mouseEnterDelay={0.3}>
            <Button type="text" size="small" icon={<LinkOutlined />} data-testid="notes-bubble-link" onClick={handleOpenLink} />
          </Tooltip>
        </div>
      )}
      {imageDragOver && (
        <div className="notes-image-drop-overlay">{t('dropImageToInsert')}</div>
      )}
    </div>
  )

  if (isReadOnly) {
    return editorContent
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <EditorToolbar
        onCommand={triggerToolbarItem}
        onHeading={triggerHeading}
        onInsertImage={handlePickImage}
        onInsertLink={handleOpenLink}
        onInsertTable={handleOpenTable}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        data-testid="notes-image-input"
        onChange={handleImageInputChange}
      />
      <Dropdown menu={{ items: contextMenuItems }} trigger={['contextMenu']}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {editorContent}
        </div>
      </Dropdown>

      <Modal
        open={linkModalOpen}
        title={t('dialogInsertLink')}
        okText={t('dialogConfirm')}
        cancelText={t('common.cancel')}
        onOk={handleConfirmLink}
        onCancel={() => setLinkModalOpen(false)}
        destroyOnHidden
        width={420}
        className="notes-dialog"
      >
        <div className="notes-dialog-field">
          <label>{t('linkTextLabel')}</label>
          <Input
            data-testid="notes-link-text"
            value={linkText}
            placeholder={t('linkTextPlaceholder')}
            onChange={(e) => setLinkText(e.target.value)}
          />
          <label>{t('linkUrlLabel')}</label>
          <Input
            data-testid="notes-link-url"
            value={linkUrl}
            placeholder={t('linkUrlPlaceholder')}
            onChange={(e) => setLinkUrl(e.target.value)}
            onPressEnter={handleConfirmLink}
          />
        </div>
      </Modal>

      <Modal
        open={tableModalOpen}
        title={t('dialogInsertTable')}
        okText={t('dialogConfirm')}
        cancelText={t('common.cancel')}
        onOk={handleConfirmTable}
        onCancel={() => setTableModalOpen(false)}
        destroyOnHidden
        width={380}
        className="notes-dialog"
      >
        <div className="notes-dialog-row">
          <span>{t('tableRowsLabel')}</span>
          <InputNumber
            data-testid="notes-table-rows"
            min={1}
            max={30}
            value={tableRows}
            onChange={(value) => setTableRows(value || 1)}
          />
        </div>
        <div className="notes-dialog-row">
          <span>{t('tableColsLabel')}</span>
          <InputNumber
            data-testid="notes-table-cols"
            min={1}
            max={12}
            value={tableCols}
            onChange={(value) => setTableCols(value || 1)}
          />
        </div>
        <div className="notes-dialog-row">
          <span>{t('tableHeaderLabel')}</span>
          <Switch checked={tableHeader} onChange={setTableHeader} />
        </div>
      </Modal>
    </div>
  )
}

export const VditorEditor = memo(VditorEditorInner)
export default VditorEditor
