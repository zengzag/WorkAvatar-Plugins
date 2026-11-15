import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Input, Modal, Segmented, Spin, theme } from 'antd'
import type { InputRef } from 'antd'
import {
  FileSearchOutlined,
  FileTextOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { hostT, searchNotes, useAppearance } from '../store'
import { filterNotes, flattenNotes, highlightMatches, formatRelativeTime, baseName, dirOf } from '../utils'
import type { FlatNote } from '../utils'
import type { NoteNode, NoteSearchHit } from '../types'

export type SearchPaletteMode = 'files' | 'content'

interface SearchPaletteProps {
  open: boolean
  mode: SearchPaletteMode
  initialQuery?: string
  tree: NoteNode[]
  onModeChange: (mode: SearchPaletteMode) => void
  onClose: () => void
  onOpenNote: (relPath: string, locate?: string) => void
}

interface ContentRow {
  key: string
  relPath: string
  noteName: string
  noteDir: string
  line?: number
  text?: string
}

const MAX_FILE_RESULTS = 60
const MAX_CONTENT_RESULTS = 80

function Highlighted({ text, query }: { text: string; query: string }) {
  const parts = highlightMatches(text, query)
  return (
    <>
      {parts.map((part, idx) => (
        part.match
          ? <mark key={idx} className="notes-search-mark">{part.text}</mark>
          : <span key={idx}>{part.text}</span>
      ))}
    </>
  )
}

const SearchPalette: React.FC<SearchPaletteProps> = ({
  open, mode, initialQuery, tree, onModeChange, onClose, onOpenNote,
}) => {
  const t = hostT
  const { token } = theme.useToken()
  const { locale } = useAppearance()
  const [query, setQuery] = useState('')
  const [contentHits, setContentHits] = useState<NoteSearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<InputRef | null>(null)
  const seqRef = useRef(0)

  const flatNotes = useMemo(() => flattenNotes(tree), [tree])
  const fileResults = useMemo(
    () => filterNotes(flatNotes, mode === 'files' ? query : '', MAX_FILE_RESULTS),
    [flatNotes, query, mode],
  )

  // 每次打开重置查询与结果，随后聚焦输入框
  useEffect(() => {
    if (!open) return
    setQuery(initialQuery || '')
    setContentHits([])
    setError('')
    setActiveIndex(0)
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialQuery])

  // 全文搜索：防抖 + 请求序号防止旧结果覆盖
  useEffect(() => {
    if (!open || mode !== 'content') return
    const keyword = query.trim()
    if (!keyword) {
      setContentHits([])
      setLoading(false)
      setError('')
      return
    }
    const seq = ++seqRef.current
    setLoading(true)
    setError('')
    const timer = window.setTimeout(async () => {
      try {
        const hits = await searchNotes(keyword, MAX_CONTENT_RESULTS)
        if (seqRef.current !== seq) return
        setContentHits(hits)
      } catch (err: any) {
        if (seqRef.current !== seq) return
        setContentHits([])
        setError(err?.message || t('searchFailed'))
      } finally {
        if (seqRef.current === seq) setLoading(false)
      }
    }, 260)
    return () => window.clearTimeout(timer)
  }, [open, mode, query, t])

  const contentRows = useMemo<ContentRow[]>(() => {
    const rows: ContentRow[] = []
    for (const hit of contentHits) {
      const noteName = baseName(hit.relPath)
      const noteDir = dirOf(hit.relPath)
      if (hit.snippets.length === 0) {
        rows.push({ key: `${hit.relPath}::name`, relPath: hit.relPath, noteName, noteDir })
      } else {
        hit.snippets.forEach((snippet, idx) => {
          rows.push({
            key: `${hit.relPath}::${snippet.line}::${idx}`,
            relPath: hit.relPath,
            noteName,
            noteDir,
            line: snippet.line,
            text: snippet.text,
          })
        })
      }
    }
    return rows
  }, [contentHits])

  const selectableCount = mode === 'files' ? fileResults.length : contentRows.length

  useEffect(() => {
    setActiveIndex(0)
  }, [query, mode, contentHits.length])

  useEffect(() => {
    if (activeIndex >= selectableCount) setActiveIndex(Math.max(0, selectableCount - 1))
  }, [activeIndex, selectableCount])

  const openFileResult = useCallback((note: FlatNote) => {
    onOpenNote(note.relPath)
  }, [onOpenNote])

  const openContentRow = useCallback((row: ContentRow) => {
    onOpenNote(row.relPath, query.trim() || undefined)
  }, [onOpenNote, query])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      onModeChange(mode === 'files' ? 'content' : 'files')
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((prev) => (selectableCount === 0 ? 0 : (prev + 1) % selectableCount))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((prev) => (selectableCount === 0 ? 0 : (prev - 1 + selectableCount) % selectableCount))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (mode === 'files') {
        const note = fileResults[activeIndex]
        if (note) openFileResult(note)
      } else {
        const row = contentRows[activeIndex]
        if (row) openContentRow(row)
      }
    }
  }, [mode, selectableCount, fileResults, activeIndex, contentRows, openFileResult, openContentRow, onClose, onModeChange])

  const modeOptions = [
    {
      value: 'files',
      label: (
        <span data-testid="notes-search-mode-files">
          <FileTextOutlined style={{ marginRight: 5 }} />{t('searchModeFiles')}
        </span>
      ),
    },
    {
      value: 'content',
      label: (
        <span data-testid="notes-search-mode-content">
          <FileSearchOutlined style={{ marginRight: 5 }} />{t('searchModeContent')}
        </span>
      ),
    },
  ]

  const placeholder = mode === 'files' ? t('searchFilesPlaceholder') : t('searchContentPlaceholder')

  let body: React.ReactNode
  if (loading) {
    body = (
      <div className="notes-palette-state">
        <Spin size="small" />
        <span>{t('searchSearching')}</span>
      </div>
    )
  } else if (error) {
    body = <div className="notes-palette-state notes-palette-error">{error}</div>
  } else if (mode === 'files') {
    if (fileResults.length === 0) {
      body = <div className="notes-palette-state">{query.trim() ? t('searchNoResults') : t('searchEmptyFiles')}</div>
    } else {
      body = (
        <div className="notes-palette-list" role="listbox">
          {!query.trim() && <div className="notes-palette-group-label">{t('searchRecent')}</div>}
          {fileResults.map((note, idx) => (
            <div
              key={note.relPath}
              role="option"
              aria-selected={idx === activeIndex}
              className={`notes-palette-row${idx === activeIndex ? ' is-active' : ''}`}
              data-testid="notes-search-result"
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => openFileResult(note)}
            >
              <FileTextOutlined className="notes-palette-row-icon" />
              <span className="notes-palette-row-title">
                <Highlighted text={note.name} query={query.trim()} />
              </span>
              {note.dir && <span className="notes-palette-row-dir">{note.dir}</span>}
              <span className="notes-palette-row-meta">{formatRelativeTime(note.mtime, Date.now(), locale)}</span>
            </div>
          ))}
        </div>
      )
    }
  } else if (!query.trim()) {
    body = <div className="notes-palette-state">{t('searchEmptyContent')}</div>
  } else if (contentRows.length === 0) {
    body = <div className="notes-palette-state">{t('searchNoResults')}</div>
  } else {
    let selectableIdx = -1
    const grouped = contentHits.map((hit) => {
      const noteName = baseName(hit.relPath)
      const noteDir = dirOf(hit.relPath)
      const rows = hit.snippets.length > 0 ? hit.snippets : [null]
      return (
        <div key={hit.relPath} className="notes-palette-group">
          <div className="notes-palette-group-head">
            <FileTextOutlined />
            <span className="notes-palette-group-name">{noteName}</span>
            {noteDir && <span className="notes-palette-group-dir">{noteDir}</span>}
          </div>
          {rows.map((snippet, idx) => {
            selectableIdx++
            const idxInList = selectableIdx
            return (
              <div
                key={`${hit.relPath}-${idx}`}
                role="option"
                aria-selected={idxInList === activeIndex}
                className={`notes-palette-row notes-palette-snippet${idxInList === activeIndex ? ' is-active' : ''}`}
                data-testid="notes-search-result"
                onMouseEnter={() => setActiveIndex(idxInList)}
                onClick={() => onOpenNote(hit.relPath, snippet ? query.trim() : undefined)}
              >
                {snippet ? (
                  <>
                    <span className="notes-palette-line">L{snippet.line + 1}</span>
                    <span className="notes-palette-snippet-text">
                      <Highlighted text={snippet.text} query={query.trim()} />
                    </span>
                  </>
                ) : (
                  <span className="notes-palette-snippet-text">{t('searchFileNameHit')}</span>
                )}
              </div>
            )
          })}
        </div>
      )
    })
    body = <div className="notes-palette-list" role="listbox">{grouped}</div>
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      width={680}
      destroyOnHidden
      className="notes-search-modal"
      style={{ top: 72 }}
      styles={{ body: { padding: 0 } }}
      maskClosable
    >
      <div className="notes-search-palette">
        <div className="notes-search-input-row">
          <Input
            ref={inputRef}
            data-testid="notes-search-input"
            variant="borderless"
            size="large"
            allowClear
            prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
            placeholder={placeholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            suffix={<kbd className="notes-kbd">Esc</kbd>}
          />
        </div>
        <div className="notes-search-mode-row">
          <Segmented
            size="small"
            value={mode}
            onChange={(v) => onModeChange(v as SearchPaletteMode)}
            options={modeOptions}
          />
          <span className="notes-search-count">
            {query.trim() ? t('searchResultsCount', { count: selectableCount }) : ''}
          </span>
        </div>
        <div className="notes-search-body">{body}</div>
        <div className="notes-search-footer">
          <span><kbd className="notes-kbd">↑</kbd><kbd className="notes-kbd">↓</kbd> {t('searchHintNavigate')}</span>
          <span><kbd className="notes-kbd">↵</kbd> {t('searchHintOpen')}</span>
          <span><kbd className="notes-kbd">Tab</kbd> {t('searchHintSwitch')}</span>
        </div>
      </div>
    </Modal>
  )
}

export default SearchPalette
