import { useEffect, useMemo, useState, useCallback } from 'react'
import { Button, Segmented, Tooltip, Spin, theme, App, Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import {
  PlusOutlined,
  EditOutlined,
  ColumnHeightOutlined,
  EyeOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  FolderOpenOutlined,
  CheckOutlined,
  LoadingOutlined,
  SettingOutlined,
  CloseOutlined,
  ScheduleOutlined,
  SearchOutlined,
  FileAddOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
  MoreOutlined,
  ExportOutlined,
  CopyOutlined,
  FileTextOutlined,
  ImportOutlined,
  FolderOutlined,
} from '@ant-design/icons'
import { useNotes } from './useNotes'
import {
  useNotesStore,
  hostT,
  openVault,
  openDiary,
  getPathForFile,
  subscribeExternalFiles,
  registerCloseGuard,
  openInExplorer,
  copyText,
} from './store'
import NotesTree from './components/NotesTree'
import VditorEditor from './components/VditorEditor'
import NoteOutline, { parseOutline } from './components/NoteOutline'
import NotesSettingsDrawer from './components/NotesSettingsDrawer'
import SearchPalette from './components/SearchPalette'
import type { SearchPaletteMode } from './components/SearchPalette'
import { breadcrumbSegments, countWords, readingMinutes } from './utils'
import type { NoteEditorMode, NotesEditorFont } from './types'

const SIDEBAR_MIN = 180
const SIDEBAR_MAX = 480
const OUTLINE_MIN = 160
const OUTLINE_MAX = 480

const EDITOR_FONT_FAMILIES: Record<NotesEditorFont, string> = {
  system: 'inherit',
  serif: 'Georgia, "Times New Roman", "Songti SC", "SimSun", serif',
  mono: '"JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace',
}

const SidebarResizer: React.FC<{ onResize: (deltaX: number) => void; onResizeEnd?: () => void }> = ({ onResize, onResizeEnd }) => {
  const { token } = theme.useToken()
  const draggingRef = { current: false }
  const startXRef = { current: 0 }
  const onResizeEndRef = { current: onResizeEnd }
  onResizeEndRef.current = onResizeEnd

  const onMove = useCallback((e: MouseEvent) => {
    if (!draggingRef.current) return
    onResize(e.clientX - startXRef.current)
    startXRef.current = e.clientX
  }, [onResize])

  const onUp = useCallback(() => {
    draggingRef.current = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    onResizeEndRef.current?.()
  }, [onMove])

  const onDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    draggingRef.current = true
    startXRef.current = e.clientX
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [onMove, onUp])

  return (
    <div
      className="notes-resizer"
      onMouseDown={onDown}
      style={{ borderLeft: `1px solid ${token.colorBorderSecondary}` }}
      onMouseEnter={(e) => { e.currentTarget.style.background = token.colorPrimaryBorder }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
    />
  )
}

const NotesPage: React.FC = () => {
  const t = hostT
  const { token } = theme.useToken()
  const { message } = App.useApp()
  const notes = useNotes()

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches)
  const [sidebarWidth, setSidebarWidth] = useState<number>(notes.settings.sidebar_width || 260)
  const [outlineWidth, setOutlineWidth] = useState<number>(notes.settings.outline_width || 260)
  const [selectedCount, setSelectedCount] = useState(0)
  const [externalDragOver, setExternalDragOver] = useState(false)
  const [palette, setPalette] = useState<{ open: boolean; mode: SearchPaletteMode; query: string }>({
    open: false, mode: 'files', query: '',
  })

  const openPalette = useCallback((mode: SearchPaletteMode, query = '') => {
    setPalette({ open: true, mode, query })
  }, [])

  useEffect(() => {
    notes.init()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const mql = window.matchMedia('(max-width: 768px)')
    const onChange = () => setNarrow(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])

  // 订阅宿主"打开方式"传入的外部 .md 文件（能力未注入时为 no-op）
  useEffect(() => {
    return subscribeExternalFiles((absPath) => {
      notes.openExternal(absPath)
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 注册关闭守卫：当前 tab 窗口有脏内容时宿主弹确认框
  useEffect(() => {
    return registerCloseGuard(() => {
      const state = useNotesStore.getState()
      return state.tabs.some((tab) => tab.saveStatus === 'dirty')
    })
  }, [])

  useEffect(() => {
    if (notes.settings.sidebar_width) setSidebarWidth(notes.settings.sidebar_width)
  }, [notes.settings.sidebar_width])

  useEffect(() => {
    if (notes.settings.outline_width) setOutlineWidth(notes.settings.outline_width)
  }, [notes.settings.outline_width])

  // 全局快捷键：Ctrl/Cmd+P 快速打开；Ctrl/Cmd+Shift+F 全文搜索；Ctrl/Cmd+W 关闭当前标签
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const key = e.key.toLowerCase()
      if (!e.shiftKey && key === 'p') {
        e.preventDefault()
        openPalette('files')
      } else if (e.shiftKey && key === 'f') {
        e.preventDefault()
        const selected = window.getSelection()?.toString().trim() || ''
        openPalette('content', selected)
      } else if (!e.shiftKey && key === 'w' && !palette.open) {
        e.preventDefault()
        if (notes.activeTabId) notes.closeTab(notes.activeTabId)
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [notes, openPalette, palette.open])

  const handleExpandedFoldersChange = useCallback((keys: string[]) => {
    notes.updateSettings({ expanded_folders: keys })
  }, [notes.updateSettings])

  const handleCreateNoteAtRoot = useCallback(async () => {
    if (!notes.activeTabId) {
      await notes.newTab()
    }
    const defaultName = t('untitledNote')
    const node = await notes.createNote('', defaultName)
    if (node) {
      await notes.openNote((node as any).relPath, notes.activeTabId || undefined)
    }
  }, [notes, t])

  const handleOpenVault = useCallback(async () => {
    try {
      await openVault()
    } catch { /* ignore */ }
  }, [])

  const handleOpenDiary = useCallback(async () => {
    try {
      const res = await openDiary()
      if (res && (res as any).error) {
        message.error((res as any).error)
        return
      }
      const relPath = (res as any)?.relPath as string | undefined
      if (relPath) {
        await notes.refreshTree()
        await notes.openNote(relPath)
      }
    } catch (err: any) {
      message.error(err?.message || t('openFailed'))
    }
  }, [notes, message, t])

  const handleModeChange = useCallback((mode: NoteEditorMode) => {
    notes.updateSettings({ editor_mode: mode })
  }, [notes])

  const handleToggleSidebar = useCallback(() => {
    notes.updateSettings({ sidebar_collapsed: !notes.settings.sidebar_collapsed })
  }, [notes.settings.sidebar_collapsed, notes])

  const handleToggleOutline = useCallback(() => {
    notes.updateSettings({ outline_collapsed: !notes.settings.outline_collapsed })
  }, [notes.settings.outline_collapsed, notes])

  const handleToggleFocus = useCallback(() => {
    const entering = !(notes.settings.sidebar_collapsed && notes.settings.outline_collapsed)
    notes.updateSettings({ sidebar_collapsed: entering, outline_collapsed: entering })
  }, [notes])

  const handleJumpToText = useCallback((text: string) => {
    notes.setLocateText(text)
  }, [notes])

  const handleSidebarResize = useCallback((deltaX: number) => {
    setSidebarWidth((prev) => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, prev + deltaX)))
  }, [])

  const handleSidebarResizeEnd = useCallback(() => {
    notes.updateSettings({ sidebar_width: sidebarWidth })
  }, [notes, sidebarWidth])

  const handleOutlineResize = useCallback((deltaX: number) => {
    setOutlineWidth((prev) => Math.min(OUTLINE_MAX, Math.max(OUTLINE_MIN, prev - deltaX)))
  }, [])

  const handleOutlineResizeEnd = useCallback(() => {
    notes.updateSettings({ outline_width: outlineWidth })
  }, [notes, outlineWidth])

  const editorMaxWidth = notes.settings.editor_max_width ?? 820
  const editorFontSize = notes.settings.editor_font_size ?? 15
  const editorLineHeight = notes.settings.editor_line_height ?? 1.7
  const editorFontFamily = EDITOR_FONT_FAMILIES[notes.settings.editor_font_family || 'system']
  const editorContainerStyle = useMemo(() => ({
    '--notes-editor-max-width': editorMaxWidth > 0 ? `${editorMaxWidth}px` : '100%',
    '--notes-editor-font-size': `${editorFontSize}px`,
    '--notes-editor-line-height': String(editorLineHeight),
    '--notes-editor-font-family': editorFontFamily,
  } as React.CSSProperties), [editorMaxWidth, editorFontSize, editorLineHeight, editorFontFamily])

  const sidebarCollapsed = notes.settings.sidebar_collapsed
  const outlineCollapsed = notes.settings.outline_collapsed
  const editorMode = notes.settings.editor_mode

  useEffect(() => {
    if (notes.currentRelPath || notes.currentExternalAbsPath) {
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    }
  }, [notes.activeTabId, notes.currentRelPath, notes.currentExternalAbsPath])

  const fileName = useMemo(() => {
    if (notes.currentExternalAbsPath) {
      const parts = notes.currentExternalAbsPath.replace(/\\/g, '/').split('/')
      return parts[parts.length - 1] || notes.currentExternalAbsPath
    }
    if (!notes.currentRelPath) return ''
    return notes.currentRelPath.split('/').pop() || notes.currentRelPath
  }, [notes.currentRelPath, notes.currentExternalAbsPath])

  // 拖拽 .md 文件到编辑区临时打开
  const handleEditorDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setExternalDragOver(true)
  }, [])

  const handleEditorDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    const related = e.relatedTarget as HTMLElement | null
    if (related && e.currentTarget.contains(related)) return
    setExternalDragOver(false)
  }, [])

  const handleEditorDrop = useCallback(async (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.stopPropagation()
    setExternalDragOver(false)
    const files = Array.from(e.dataTransfer.files)
    for (const file of files) {
      if (!file.name.toLowerCase().endsWith('.md')) continue
      try {
        const absPath = getPathForFile(file)
        await notes.openExternal(absPath)
      } catch { /* ignore */ }
    }
  }, [notes])

  const wordCount = useMemo(() => countWords(notes.currentContent), [notes.currentContent])
  const minutes = useMemo(() => readingMinutes(wordCount), [wordCount])
  const outlineCount = useMemo(() => parseOutline(notes.currentContent).length, [notes.currentContent])

  const saveStatusNode = useMemo(() => {
    switch (notes.saveStatus) {
      case 'saving':
        return (
          <span className="notes-status-item" style={{ color: token.colorTextTertiary }}>
            <LoadingOutlined style={{ marginRight: 4 }} />{t('saving')}
          </span>
        )
      case 'dirty':
        return (
          <span className="notes-status-item" style={{ color: token.colorWarning }}>
            {t('unsaved')}
          </span>
        )
      default:
        return (
          <span className="notes-status-item" style={{ color: token.colorTextTertiary }}>
            <CheckOutlined style={{ marginRight: 4, color: token.colorSuccess }} />{t('saved')}
          </span>
        )
    }
  }, [notes.saveStatus, token, t])

  const hasOpenFile = !!notes.currentRelPath || !!notes.currentExternalAbsPath
  const emptyEditor = notes.tabs.length === 0 || !hasOpenFile
  const focusMode = sidebarCollapsed && outlineCollapsed
  const pathSegments = useMemo(() => {
    if (notes.currentExternalAbsPath) return breadcrumbSegments(notes.currentExternalAbsPath)
    return notes.currentRelPath ? breadcrumbSegments(notes.currentRelPath) : []
  }, [notes.currentRelPath, notes.currentExternalAbsPath])

  const handleExportHtml = useCallback(async () => {
    const ok = await notes.exportCurrentAsHtml()
    if (ok) message.success(t('exportSuccess'))
  }, [notes, message, t])

  const handleCopyContent = useCallback(async () => {
    const ok = await copyText(notes.currentContent)
    if (ok) message.success(t('contentCopied'))
    else message.error(t('copyFailed'))
  }, [notes.currentContent, message, t])

  const handleOpenCurrentInExplorer = useCallback(async () => {
    if (!notes.currentRelPath) return
    try {
      await openInExplorer(notes.currentRelPath)
    } catch (err: any) {
      message.error(err?.message || t('openFailed'))
    }
  }, [notes.currentRelPath, message, t])

  const moreMenuItems: MenuProps['items'] = useMemo(() => [
    { key: 'export', icon: <ExportOutlined />, label: t('exportHtml'), disabled: !hasOpenFile, onClick: handleExportHtml },
    { key: 'copy', icon: <CopyOutlined />, label: t('copyContent'), disabled: !hasOpenFile, onClick: handleCopyContent },
    { type: 'divider' },
    {
      key: 'explorer',
      icon: <FolderOpenOutlined />,
      label: t('openInExplorer'),
      disabled: !notes.currentRelPath,
      onClick: handleOpenCurrentInExplorer,
    },
  ], [t, hasOpenFile, handleExportHtml, handleCopyContent, notes.currentRelPath, handleOpenCurrentInExplorer])

  const getTabMenu = useCallback((tabId: string): MenuProps => ({
    items: [
      { key: 'close', label: t('closeTab'), onClick: () => notes.closeTab(tabId) },
      {
        key: 'close-others',
        label: t('closeOthers'),
        onClick: () => notes.closeManyTabs(notes.tabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id)),
      },
      { key: 'close-all', label: t('closeAll'), onClick: () => notes.closeManyTabs(notes.tabs.map((tab) => tab.id)) },
    ],
  }), [t, notes])

  const handlePaletteOpenNote = useCallback(async (relPath: string, locate?: string) => {
    setPalette((prev) => ({ ...prev, open: false }))
    await notes.openNote(relPath, undefined, locate)
  }, [notes])

  return (
    <div className="notes-page">
      <div className="notes-topbar">
        <div className="notes-topbar-side">
          <Tooltip title={sidebarCollapsed ? t('showSidebar') : t('hideSidebar')}>
            <Button
              type="text"
              size="small"
              icon={sidebarCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={handleToggleSidebar}
            />
          </Tooltip>
          <div className="notes-brand">
            <FileTextOutlined className="notes-brand-icon" />
            <span>{t('navLabel')}</span>
          </div>
          <span className="notes-topbar-divider" style={{ background: token.colorBorderSecondary }} />
          <Tooltip title={t('openVault')}>
            <Button type="text" size="small" icon={<FolderOpenOutlined />} onClick={handleOpenVault} />
          </Tooltip>
          {notes.settings.diary_enabled && (
            <Tooltip title={t('openDiary')}>
              <Button type="text" size="small" icon={<ScheduleOutlined />} onClick={handleOpenDiary} />
            </Tooltip>
          )}
          <Tooltip title={t('importMarkdown')}>
            <Button
              type="text"
              size="small"
              icon={<ImportOutlined />}
              onClick={() => notes.importFiles('')}
            />
          </Tooltip>
        </div>

        <div className="notes-topbar-center">
          <Segmented
            size="small"
            value={editorMode}
            onChange={(v) => handleModeChange(v as NoteEditorMode)}
            options={[
              { value: 'edit', icon: <EditOutlined />, label: t('modeLive') },
              { value: 'split', icon: <ColumnHeightOutlined />, label: t('modeSplit') },
              { value: 'preview', icon: <EyeOutlined />, label: t('modeRead') },
            ]}
          />
        </div>

        <div className="notes-topbar-side notes-topbar-right">
          <Tooltip title={focusMode ? t('exitFocusMode') : t('enterFocusMode')}>
            <Button
              type="text"
              size="small"
              icon={focusMode ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
              onClick={handleToggleFocus}
            />
          </Tooltip>
          <Tooltip title={t('searchCommand')}>
            <Button
              type="text"
              size="small"
              icon={<SearchOutlined />}
              data-testid="notes-open-search"
              onClick={() => openPalette('content')}
            />
          </Tooltip>
          <Dropdown menu={{ items: moreMenuItems }} trigger={['click']} placement="bottomRight">
            <Button type="text" size="small" icon={<MoreOutlined />} data-testid="notes-more-actions" />
          </Dropdown>
          <Tooltip title={t('settings')}>
            <Button type="text" size="small" icon={<SettingOutlined />} onClick={() => setSettingsOpen(true)} />
          </Tooltip>
        </div>
      </div>

      <div className="notes-main">
        {!sidebarCollapsed && narrow && (
          <div className="notes-sidebar-backdrop" onClick={handleToggleSidebar} />
        )}
        {!sidebarCollapsed && (
          <>
            <div className="notes-sidebar" style={{ width: sidebarWidth, background: 'var(--wa-panel)' }}>
              {notes.treeLoading && notes.tree.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center' }}>
                  <Spin size="small" />
                </div>
              ) : (
                <NotesTree
                  tree={notes.tree}
                  loading={notes.treeLoading}
                  currentRelPath={notes.currentRelPath}
                  expandedFolders={notes.settings.expanded_folders || []}
                  settingsLoading={notes.settingsLoading}
                  sort={notes.settings.tree_sort}
                  sortDir={notes.settings.tree_sort_dir}
                  onExpandedFoldersChange={handleExpandedFoldersChange}
                  onOpen={(relPath) => {
                    if (narrow && !notes.settings.sidebar_collapsed) {
                      notes.updateSettings({ sidebar_collapsed: true })
                    }
                    notes.openNote(relPath)
                  }}
                  onRefresh={notes.refreshTree}
                  onCreateNote={notes.createNote}
                  onCreateFolder={notes.createFolder}
                  onRename={notes.renameItem}
                  onDelete={notes.deleteItem}
                  onMove={notes.moveItem}
                  onCopy={notes.copyItem}
                  onOpenSearch={(query) => openPalette('content', query)}
                  onSortChange={(sort, dir) => notes.updateSettings({ tree_sort: sort, tree_sort_dir: dir })}
                />
              )}
            </div>
            <SidebarResizer onResize={handleSidebarResize} onResizeEnd={handleSidebarResizeEnd} />
          </>
        )}

        <div className="notes-editor-column" style={editorContainerStyle}>
          {notes.tabs.length > 0 && (
            <div className="notes-tabs">
              {notes.tabs.map((tab) => {
                const isActive = tab.id === notes.activeTabId
                const tabPath = tab.externalAbsPath || tab.relPath || ''
                const tabFileName = tab.externalAbsPath
                  ? (tab.externalAbsPath.replace(/\\/g, '/').split('/').pop() || tab.externalAbsPath)
                  : tab.relPath
                    ? (tab.relPath.split('/').pop() || tab.relPath)
                    : t('newTab')
                const isExternal = !!tab.externalAbsPath
                return (
                  <Dropdown key={tab.id} menu={getTabMenu(tab.id)} trigger={['contextMenu']}>
                    <div
                      className={`notes-tab${isActive ? ' is-active' : ''}`}
                      title={tabPath || t('newTab')}
                      data-testid="notes-tab"
                      onClick={() => notes.switchTab(tab.id)}
                      onAuxClick={(e) => { if (e.button === 1) notes.closeTab(tab.id) }}
                    >
                      {isExternal
                        ? <Tooltip title={t('externalFileTab')}><span className="notes-tab-external">⬡</span></Tooltip>
                        : <FileTextOutlined className="notes-tab-icon" />}
                      <span className="notes-tab-name">{tabFileName}</span>
                      {tab.saveStatus === 'dirty' && <span className="notes-tab-dot" title={t('tabUnsavedIndicator')} />}
                      <CloseOutlined
                        className="notes-tab-close"
                        onClick={(e) => { e.stopPropagation(); notes.closeTab(tab.id) }}
                      />
                    </div>
                  </Dropdown>
                )
              })}
              <Tooltip title={t('newTab')}>
                <Button
                  type="text"
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={notes.newTab}
                  className="notes-tab-add"
                />
              </Tooltip>
            </div>
          )}

          <div className="notes-editor-area">
            {notes.tabs.map((tab) => {
              const isActive = tab.id === notes.activeTabId
              const isEditable = !!tab.relPath || !!tab.externalAbsPath
              return (
                <div
                  key={tab.id}
                  className="notes-editor-pane"
                  onDragOver={isActive ? handleEditorDragOver : undefined}
                  onDragLeave={isActive ? handleEditorDragLeave : undefined}
                  onDrop={isActive ? handleEditorDrop : undefined}
                  style={{ display: isActive ? 'flex' : 'none' }}
                >
                  {isEditable ? (
                    <VditorEditor
                      tabId={tab.id}
                      content={tab.content}
                      mode={editorMode}
                      saveStatus={tab.saveStatus}
                      locateText={tab.locateText}
                      relPath={tab.relPath}
                      externalAbsPath={tab.externalAbsPath}
                      onContentChange={(content) => notes.updateTabContent(tab.id, content)}
                      onSave={() => notes.saveTabContent(tab.id)}
                      onLocateHandled={() => notes.clearTabLocateText(tab.id)}
                      onSelectionChange={isActive ? setSelectedCount : undefined}
                      onOpenNote={(relPath) => notes.openNote(relPath)}
                    />
                  ) : (
                    <div className="notes-empty">
                      <div className="notes-empty-icon"><FileAddOutlined /></div>
                      <div className="notes-empty-title">{t('emptyEditorTitle')}</div>
                      <div className="notes-empty-desc">{t('emptyEditorDesc')}</div>
                      <div className="notes-empty-actions">
                        <Button type="primary" icon={<PlusOutlined />} onClick={handleCreateNoteAtRoot}>
                          {t('createNewNote')}
                        </Button>
                        <Button icon={<ImportOutlined />} onClick={() => notes.importFiles('')}>
                          {t('importMarkdown')}
                        </Button>
                      </div>
                      <div className="notes-empty-hints">
                        <span><kbd className="notes-kbd">Ctrl</kbd>+<kbd className="notes-kbd">P</kbd> {t('hintQuickOpen')}</span>
                        <span><kbd className="notes-kbd">Ctrl</kbd>+<kbd className="notes-kbd">Shift</kbd>+<kbd className="notes-kbd">F</kbd> {t('hintSearch')}</span>
                      </div>
                    </div>
                  )}
                  {isActive && externalDragOver && (
                    <div className="notes-drop-overlay">{t('dropMdToOpen')}</div>
                  )}
                </div>
              )
            })}

            {emptyEditor && notes.tabs.length === 0 && (
              <div
                className="notes-empty notes-empty-full"
                onDragOver={handleEditorDragOver}
                onDragLeave={handleEditorDragLeave}
                onDrop={handleEditorDrop}
              >
                <div className="notes-empty-icon"><FileTextOutlined /></div>
                <div className="notes-empty-title">
                  {notes.tree.length === 0 ? t('emptyVaultTitle') : t('emptyEditorTitle')}
                </div>
                <div className="notes-empty-desc">
                  {notes.tree.length === 0 ? t('emptyVaultDesc') : t('emptyEditorDesc')}
                </div>
                <div className="notes-empty-actions">
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={handleCreateNoteAtRoot}
                    onMouseDown={(e) => e.preventDefault()}
                    data-testid="notes-create-first"
                  >
                    {t('createFirstNote')}
                  </Button>
                  <Button icon={<ImportOutlined />} onClick={() => notes.importFiles('')}>
                    {t('importMarkdown')}
                  </Button>
                </div>
                <div className="notes-empty-hints">
                  <span><kbd className="notes-kbd">Ctrl</kbd>+<kbd className="notes-kbd">P</kbd> {t('hintQuickOpen')}</span>
                  <span><kbd className="notes-kbd">Ctrl</kbd>+<kbd className="notes-kbd">Shift</kbd>+<kbd className="notes-kbd">F</kbd> {t('hintSearch')}</span>
                </div>
                {externalDragOver && (
                  <div className="notes-drop-overlay">{t('dropMdToOpen')}</div>
                )}
              </div>
            )}
          </div>
        </div>

        {!outlineCollapsed && hasOpenFile && (
          <>
            <SidebarResizer onResize={handleOutlineResize} onResizeEnd={handleOutlineResizeEnd} />
            <div className="notes-outline" style={{ width: outlineWidth, background: token.colorBgContainer }}>
              <div className="notes-outline-head">
                <span className="notes-outline-title">{t('outline')}</span>
                {outlineCount > 0 && <span className="notes-outline-count">{outlineCount}</span>}
                <span style={{ flex: 1 }} />
                <Tooltip title={t('hideOutline')}>
                  <Button type="text" size="small" icon={<MenuUnfoldOutlined />} onClick={handleToggleOutline} />
                </Tooltip>
              </div>
              <div style={{ flex: 1, overflow: 'auto' }}>
                <NoteOutline content={notes.currentContent} onJump={handleJumpToText} />
              </div>
            </div>
          </>
        )}

        {outlineCollapsed && hasOpenFile && (
          <Tooltip title={t('showOutline')} placement="left">
            <Button
              type="text"
              size="small"
              icon={<MenuFoldOutlined />}
              onClick={handleToggleOutline}
              className="notes-outline-toggle"
              style={{ color: token.colorTextTertiary }}
            />
          </Tooltip>
        )}
      </div>

      {hasOpenFile && (
        <div className="notes-statusbar" style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, background: token.colorBgContainer }}>
          <Tooltip title={notes.currentExternalAbsPath || notes.currentRelPath || ''}>
            <div className="notes-breadcrumb">
              <FolderOutlined />
              {pathSegments.map((segment, idx) => (
                <span key={`${segment}-${idx}`} className={idx === pathSegments.length - 1 ? 'notes-crumb-current' : 'notes-crumb'}>
                  {idx > 0 && <span className="notes-crumb-sep">/</span>}
                  {segment}
                </span>
              ))}
            </div>
          </Tooltip>
          <div className="notes-statusbar-right">
            {saveStatusNode}
            <span className="notes-status-item">{t('wordCount', { count: wordCount })}</span>
            {wordCount > 0 && <span className="notes-status-item">{t('readingTime', { minutes })}</span>}
            {selectedCount > 0 && (
              <span className="notes-status-item">{t('selectedCount', { count: selectedCount })}</span>
            )}
          </div>
        </div>
      )}

      <SearchPalette
        open={palette.open}
        mode={palette.mode}
        initialQuery={palette.query}
        tree={notes.tree}
        onModeChange={(mode) => setPalette((prev) => ({ ...prev, mode }))}
        onClose={() => setPalette((prev) => ({ ...prev, open: false }))}
        onOpenNote={handlePaletteOpenNote}
      />

      <NotesSettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={notes.settings}
        tree={notes.tree}
        onSave={async (patch) => {
          await notes.updateSettings(patch)
        }}
      />
    </div>
  )
}

export default NotesPage
