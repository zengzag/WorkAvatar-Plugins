import { Button, Dropdown, Tooltip, theme } from 'antd'
import type { MenuProps } from 'antd'
import {
  BoldOutlined,
  CheckSquareOutlined,
  CodeOutlined,
  DownOutlined,
  ItalicOutlined,
  LinkOutlined,
  MinusOutlined,
  OrderedListOutlined,
  PictureOutlined,
  RedoOutlined,
  StrikethroughOutlined,
  TableOutlined,
  UndoOutlined,
  UnorderedListOutlined,
  BlockOutlined,
} from '@ant-design/icons'
import { hostT } from '../store'

interface EditorToolbarProps {
  onCommand: (name: string) => void
  onHeading: (tag: string) => void
  onInsertImage: () => void
  onInsertLink: () => void
  onInsertTable: () => void
}

const EditorToolbar: React.FC<EditorToolbarProps> = ({
  onCommand, onHeading, onInsertImage, onInsertLink, onInsertTable,
}) => {
  const t = hostT
  const { token } = theme.useToken()

  const btn = (key: string, label: string, icon: React.ReactNode, onClick: () => void) => (
    <Tooltip title={label} mouseEnterDelay={0.35}>
      <Button
        type="text"
        size="small"
        className="notes-toolbar-btn"
        data-testid={`notes-toolbar-${key}`}
        aria-label={label}
        icon={icon}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClick}
      />
    </Tooltip>
  )

  const sep = <span className="notes-toolbar-sep" style={{ background: token.colorBorderSecondary }} />

  const headingItems: MenuProps['items'] = [1, 2, 3, 4, 5, 6].map((level) => ({
    key: `h${level}`,
    label: (
      <span className="notes-heading-menu-item">
        <span className={`notes-heading-preview notes-heading-preview-${level}`}>H{level}</span>
        <span>{t('tbHeadingLevel', { level })}</span>
      </span>
    ),
    onClick: () => onHeading(`h${level}`),
  }))

  return (
    <div className="notes-editor-toolbar" style={{ borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
      {btn('undo', t('tbUndo'), <UndoOutlined />, () => onCommand('undo'))}
      {btn('redo', t('tbRedo'), <RedoOutlined />, () => onCommand('redo'))}
      {sep}
      <Dropdown menu={{ items: headingItems }} trigger={['click']} placement="bottomLeft">
        <Button
          type="text"
          size="small"
          className="notes-toolbar-btn notes-toolbar-heading"
          data-testid="notes-toolbar-heading"
          aria-label={t('tbHeading')}
          onMouseDown={(e) => e.preventDefault()}
        >
          <span className="notes-toolbar-h">H</span>
          <DownOutlined className="notes-toolbar-caret" />
        </Button>
      </Dropdown>
      {sep}
      {btn('bold', t('ctxBold'), <BoldOutlined />, () => onCommand('bold'))}
      {btn('italic', t('ctxItalic'), <ItalicOutlined />, () => onCommand('italic'))}
      {btn('strike', t('ctxStrike'), <StrikethroughOutlined />, () => onCommand('strike'))}
      {sep}
      {btn('list', t('ctxList'), <UnorderedListOutlined />, () => onCommand('list'))}
      {btn('ordered-list', t('ctxOrderedList'), <OrderedListOutlined />, () => onCommand('ordered-list'))}
      {btn('check', t('ctxCheck'), <CheckSquareOutlined />, () => onCommand('check'))}
      {sep}
      {btn('quote', t('ctxQuote'), <BlockOutlined />, () => onCommand('quote'))}
      {btn('code', t('ctxCode'), <CodeOutlined />, () => onCommand('code'))}
      {sep}
      {btn('link', t('ctxLink'), <LinkOutlined />, onInsertLink)}
      {btn('table', t('ctxTable'), <TableOutlined />, onInsertTable)}
      {btn('image', t('tbImage'), <PictureOutlined />, onInsertImage)}
      {btn('line', t('ctxLine'), <MinusOutlined />, () => onCommand('line'))}
    </div>
  )
}

export default EditorToolbar
