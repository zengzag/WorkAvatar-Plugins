import { describe, it, expect } from 'vitest'
import {
  baseName,
  breadcrumbSegments,
  buildHtmlDocument,
  countWords,
  dirOf,
  dirToAppFileUrl,
  emptyMarkdownTable,
  escapeHtml,
  filterNotes,
  flattenNotes,
  formatBytes,
  formatRelativeTime,
  highlightMatches,
  looksLikeTSV,
  normalizeTsvRows,
  parseTSV,
  pathToAppFileUrl,
  readingMinutes,
  resolveNoteAssetUrl,
  resolveNoteRelPath,
  rowsToMarkdownTable,
  sortNoteTree,
  fuzzyScore,
} from '../../../notes/src/renderer/utils'
import type { FlatNote } from '../../../notes/src/renderer/utils'
import type { NoteNode } from '../../../notes/src/renderer/types'

const tree: NoteNode[] = [
  { name: 'beta.md', relPath: 'beta.md', type: 'file', mtime: 300, size: 2048 },
  {
    name: 'Projects', relPath: 'Projects', type: 'folder', mtime: 900, size: 0, children: [
      { name: 'Zeta.md', relPath: 'Projects/Zeta.md', type: 'file', mtime: 100, size: 512 },
      { name: 'alpha.md', relPath: 'Projects/alpha.md', type: 'file', mtime: 800, size: 4096 },
      {
        name: 'Sub', relPath: 'Projects/Sub', type: 'folder', mtime: 50, size: 0, children: [
          { name: 'deep.md', relPath: 'Projects/Sub/deep.md', type: 'file', mtime: 600, size: 10 },
        ],
      },
    ],
  },
  { name: 'Alpha.md', relPath: 'Alpha.md', type: 'file', mtime: 700, size: 100 },
]

const notes: FlatNote[] = flattenNotes(tree)

describe('notes utils: 路径', () => {
  it('baseName / dirOf 同时兼容正反斜杠', () => {
    expect(baseName('a/b/c.md')).toBe('c.md')
    expect(baseName('C:\\notes\\c.md')).toBe('c.md')
    expect(dirOf('a/b/c.md')).toBe('a/b')
    expect(dirOf('root.md')).toBe('')
    expect(dirOf('C:\\notes\\c.md')).toBe('C:/notes')
  })

  it('breadcrumbSegments 过滤空段', () => {
    expect(breadcrumbSegments('/a//b.md')).toEqual(['a', 'b.md'])
    expect(breadcrumbSegments('C:\\notes\\a.md')).toEqual(['C:', 'notes', 'a.md'])
    expect(breadcrumbSegments('')).toEqual([])
  })
})

describe('notes utils: 展平与排序', () => {
  it('flattenNotes 深度优先且字段完整', () => {
    expect(notes.map((n) => n.relPath)).toEqual([
      'beta.md',
      'Projects/Zeta.md',
      'Projects/alpha.md',
      'Projects/Sub/deep.md',
      'Alpha.md',
    ])
    expect(notes[1]).toEqual({
      relPath: 'Projects/Zeta.md',
      name: 'Zeta.md',
      dir: 'Projects',
      mtime: 100,
      size: 512,
    })
  })

  it('名称升序：文件夹始终优先', () => {
    const sorted = sortNoteTree(tree, 'name', 'asc')
    expect(sorted.map((n) => n.name)).toEqual(['Projects', 'Alpha.md', 'beta.md'])
    expect(sorted[0].children!.map((n) => n.name)).toEqual(['Sub', 'alpha.md', 'Zeta.md'])
  })

  it('名称降序：只在同类型内反向，文件夹仍优先', () => {
    const sorted = sortNoteTree(tree, 'name', 'desc')
    expect(sorted.map((n) => n.name)).toEqual(['Projects', 'beta.md', 'Alpha.md'])
  })

  it('修改时间排序不修改原树', () => {
    const before = JSON.stringify(tree)
    const sorted = sortNoteTree(tree, 'mtime', 'desc')
    expect(sorted.map((n) => n.name)).toEqual(['Projects', 'Alpha.md', 'beta.md'])
    expect(sorted[0].children!.map((n) => n.name)).toEqual(['Sub', 'alpha.md', 'Zeta.md'])
    expect(JSON.stringify(tree)).toBe(before)
  })
})

describe('notes utils: 模糊匹配', () => {
  it('子序列命中且大小写不敏感', () => {
    expect(fuzzyScore('abc', 'a/b/c.md')).toBeGreaterThan(0)
    expect(fuzzyScore('ALP', 'Alpha.md')).toBeGreaterThan(0)
    expect(fuzzyScore('zzz', 'Alpha.md')).toBe(-1)
    expect(fuzzyScore('', 'Alpha.md')).toBe(0)
  })

  it('文件名命中优先于目录命中', () => {
    const byName = fuzzyScore('alpha', 'Alpha.md')
    const byDir = fuzzyScore('alpha', 'alpha/other.md')
    expect(byName).toBeGreaterThan(byDir)
  })

  it('filterNotes 空查询按修改时间倒序', () => {
    const result = filterNotes(notes, '')
    expect(result.map((n) => n.relPath)).toEqual([
      'Projects/alpha.md',
      'Alpha.md',
      'Projects/Sub/deep.md',
      'beta.md',
      'Projects/Zeta.md',
    ])
  })

  it('filterNotes 精确文件名排在前面并支持 limit', () => {
    const result = filterNotes(notes, 'alpha')
    expect(result[0].name.toLowerCase()).toBe('alpha.md')
    expect(result.slice(0, 2).every((n) => n.name.toLowerCase() === 'alpha.md')).toBe(true)
    expect(result.every((n) => n.relPath.toLowerCase().includes('alpha'))).toBe(true)
    expect(filterNotes(notes, 'a', 2)).toHaveLength(2)
    expect(filterNotes(notes, 'not-exist')).toEqual([])
  })
})

describe('notes utils: 统计与时间', () => {
  it('countWords 统计中英文混合字数', () => {
    expect(countWords('')).toBe(0)
    expect(countWords('你好 world')).toBe(3)
    expect(countWords('中文内容')).toBe(4)
    expect(countWords('hello world 123')).toBe(3)
  })

  it('readingMinutes 至少 1 分钟', () => {
    expect(readingMinutes(0)).toBe(0)
    expect(readingMinutes(1)).toBe(1)
    expect(readingMinutes(300)).toBe(1)
    expect(readingMinutes(301)).toBe(2)
    expect(readingMinutes(900)).toBe(3)
  })

  it('formatRelativeTime 覆盖中文边界', () => {
    const now = new Date('2026-11-15T12:00:00').getTime()
    expect(formatRelativeTime(now - 20 * 1000, now, 'zh-CN')).toBe('刚刚')
    expect(formatRelativeTime(now - 5 * 60 * 1000, now, 'zh-CN')).toBe('5 分钟前')
    expect(formatRelativeTime(now - 2 * 60 * 60 * 1000, now, 'zh-CN')).toBe('2 小时前')
    expect(formatRelativeTime(now - 3 * 24 * 60 * 60 * 1000, now, 'zh-CN')).toBe('3 天前')
    expect(formatRelativeTime(now - 40 * 24 * 60 * 60 * 1000, now, 'zh-CN')).toMatch(/^\d{4}\/\d{2}\/\d{2}$/)
    expect(formatRelativeTime(0, now, 'zh-CN')).toBe('')
  })

  it('formatRelativeTime 英文文案', () => {
    const now = 1_800_000_000_000
    expect(formatRelativeTime(now - 10 * 1000, now, 'en-US')).toBe('just now')
    expect(formatRelativeTime(now - 3 * 60 * 1000, now, 'en-US')).toBe('3 min ago')
    expect(formatRelativeTime(now - 2 * 60 * 60 * 1000, now, 'en-US')).toBe('2 hr ago')
    expect(formatRelativeTime(now - 2 * 24 * 60 * 60 * 1000, now, 'en-US')).toBe('2 d ago')
  })

  it('formatBytes 分级显示', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})

describe('notes utils: 高亮与导出', () => {
  it('highlightMatches 大小写不敏感且保留原文', () => {
    const parts = highlightMatches('Hello hello HELLO', 'hello')
    expect(parts.filter((p) => p.match).map((p) => p.text)).toEqual(['Hello', 'hello', 'HELLO'])
    expect(parts.map((p) => p.text).join('')).toBe('Hello hello HELLO')
    expect(highlightMatches('abc', '')).toEqual([{ text: 'abc', match: false }])
  })

  it('escapeHtml 转义特殊字符', () => {
    expect(escapeHtml('<a href="x">&\'')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;\'')
  })

  it('buildHtmlDocument 生成完整文档并挂载 base', () => {
    const html = buildHtmlDocument('测试 <笔记>', '<h1>hi</h1>', 'file:///C:/notes/')
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('<title>测试 &lt;笔记&gt;</title>')
    expect(html).toContain('<base href="file:///C:/notes/">')
    expect(html).toContain('<h1>hi</h1>')
    expect(html).toContain('prefers-color-scheme: dark')
  })
})

describe('notes utils: 资源 URL 与内链', () => {
  it('pathToAppFileUrl 保留盘符冒号并编码中文/空格', () => {
    const url = pathToAppFileUrl('C:\\Users\\张三\\My Notes\\attachments\\a b.png')
    expect(url).toBe('app-file://local/C:/Users/%E5%BC%A0%E4%B8%89/My%20Notes/attachments/a%20b.png')
  })

  it('dirToAppFileUrl 自动补尾斜杠', () => {
    expect(dirToAppFileUrl('C:\\notes')).toBe('app-file://local/C:/notes/')
    expect(dirToAppFileUrl('C:\\notes\\')).toBe('app-file://local/C:/notes/')
  })

  it('resolveNoteAssetUrl 解析相对图片，跳过外链与绝对路径', () => {
    const base = 'app-file://local/C:/notes/sub/'
    expect(resolveNoteAssetUrl(base, 'attachments/a.png')).toBe('app-file://local/C:/notes/sub/attachments/a.png')
    expect(resolveNoteAssetUrl(base, '../img/b.png')).toBe('app-file://local/C:/notes/img/b.png')
    expect(resolveNoteAssetUrl(base, 'https://x.com/a.png')).toBe('https://x.com/a.png')
    expect(resolveNoteAssetUrl(base, 'data:image/png;base64,abc')).toBe('data:image/png;base64,abc')
    expect(resolveNoteAssetUrl(base, '/root.png')).toBe('/root.png')
    expect(resolveNoteAssetUrl(null, 'a.png')).toBe('a.png')
  })

  it('resolveNoteRelPath 解析相对笔记链接与越界', () => {
    expect(resolveNoteRelPath('a/b.md', 'c.md')).toBe('a/c.md')
    expect(resolveNoteRelPath('a/b.md', './c.md')).toBe('a/c.md')
    expect(resolveNoteRelPath('a/b.md', '../c.md')).toBe('c.md')
    expect(resolveNoteRelPath('a/b.md', '%E4%B8%AD%E6%96%87.md')).toBe('a/中文.md')
    expect(resolveNoteRelPath('a/b.md', '../d/c.md#sec')).toBe('d/c.md')
    expect(resolveNoteRelPath('b.md', '../c.md')).toBeNull()
    expect(resolveNoteRelPath('a/b.md', 'https://x.com/a.md')).toBeNull()
    expect(resolveNoteRelPath('a/b.md', '#anchor')).toBeNull()
    expect(resolveNoteRelPath('a/b.md', 'img.png')).toBeNull()
    expect(resolveNoteRelPath(null, 'c.md')).toBeNull()
  })
})

describe('notes utils: TSV 与表格生成', () => {
  it('parseTSV 兼容 CRLF 并去掉尾随空行', () => {
    expect(parseTSV('a\tb\r\n1\t2\r\n')).toEqual([['a', 'b'], ['1', '2']])
  })

  it('looksLikeTSV 过滤代码缩进等误判', () => {
    expect(looksLikeTSV('a\tb\n1\t2')).toBe(true)
    expect(looksLikeTSV('a\tb\tc')).toBe(true)
    expect(looksLikeTSV('a\tb')).toBe(false)
    expect(looksLikeTSV('no tabs')).toBe(false)
    expect(looksLikeTSV('function\tx() {}')).toBe(false)
  })

  it('normalizeTsvRows 矩形化补空', () => {
    expect(normalizeTsvRows([['a'], ['1', '2', '3']])).toEqual([
      ['a', '', ''],
      ['1', '2', '3'],
    ])
    expect(normalizeTsvRows([])).toEqual([])
  })

  it('rowsToMarkdownTable 生成 GFM 表格并转义竖线', () => {
    const table = rowsToMarkdownTable([['名称', '值'], ['a|b', '1'], ['c']])
    expect(table).toBe([
      '| 名称 | 值 |',
      '| --- | --- |',
      '| a\\|b | 1 |',
      '| c |  |',
    ].join('\n'))
  })

  it('rowsToMarkdownTable 忽略全空行', () => {
    expect(rowsToMarkdownTable([['a'], ['']])).toBe('| a |\n| --- |')
    expect(rowsToMarkdownTable([])).toBe('')
  })

  it('emptyMarkdownTable 保留空行并限制行列范围', () => {
    const table = emptyMarkdownTable(3, 2, true)
    expect(table.split('\n')).toHaveLength(4)
    expect(emptyMarkdownTable(0, 0, false).split('\n')).toHaveLength(2)
  })
})
