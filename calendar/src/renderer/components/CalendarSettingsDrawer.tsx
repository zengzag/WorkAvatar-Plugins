import { useEffect, useMemo, useState, useCallback } from 'react'
import {
  Drawer, Tabs, Switch, Select, Card, Divider, theme, App, Button, Space, Tag, Tooltip, Popconfirm, Input, InputNumber,
} from 'antd'
import {
  BellOutlined, NotificationOutlined, CloudSyncOutlined, LoginOutlined, LogoutOutlined, SyncOutlined,
  ExportOutlined, ImportOutlined, DatabaseOutlined, DeleteOutlined, LaptopOutlined, LinkOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { cal } from '../store'
import SettingsItem from './SettingsItem'
import type { CalendarSettings, OutlookSyncStatus, PeerSyncStatus } from '../types'

interface CalendarSettingsDrawerProps {
  open: boolean
  settings?: CalendarSettings | null
  onClose: () => void
  onSave: (partial: Partial<CalendarSettings>) => Promise<any>
}

const REMINDER_OPTIONS = [0, 5, 15, 30, 60, 120, 1440, 2880]
/** 数据库存负偏移（-10 = 提前10分钟），前端 Select 用正数 */
const toDisplay = (v: number) => Math.abs(v)
const toStore = (v: number) => -v

const formatTime = (unixSec: number): string => {
  const d = new Date(unixSec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
    + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const CalendarSettingsDrawer: React.FC<CalendarSettingsDrawerProps> = ({
  open, settings, onClose, onSave,
}) => {
  const { t } = useTranslation('calendar')
  const { token } = theme.useToken()
  const { message } = App.useApp()

  const [enableSystemNotification, setEnableSystemNotification] = useState<boolean>(settings?.enable_system_notification ?? true)
  const [eventReminders, setEventReminders] = useState<number[]>(() => (settings?.default_event_reminders || []).map(toDisplay))
  const [todoReminders, setTodoReminders] = useState<number[]>(() => (settings?.default_todo_reminders || []).map(toDisplay))
  const [saving, setSaving] = useState(false)

  // Outlook 同步状态
  const [outlook, setOutlook] = useState<OutlookSyncStatus | null>(null)
  const [loginLoading, setLoginLoading] = useState(false)
  const [syncLoading, setSyncLoading] = useState(false)
  const [resetLoading, setResetLoading] = useState(false)

  // 多设备同步（设备同步 tab）
  const [peer, setPeer] = useState<PeerSyncStatus | null>(null)
  const [peerAddress, setPeerAddress] = useState('')
  const [peerCode, setPeerCode] = useState('')
  const [peerInterval, setPeerInterval] = useState(10)
  const [peerBusy, setPeerBusy] = useState(false)
  const [remoteStatus, setRemoteStatus] = useState<any>(null)

  useEffect(() => {
    if (open) {
      setEnableSystemNotification(settings?.enable_system_notification ?? true)
      setEventReminders((settings?.default_event_reminders || []).map(toDisplay))
      setTodoReminders((settings?.default_todo_reminders || []).map(toDisplay))
      cal.outlook.status().then(result => {
        if (result && !result.error) setOutlook(result as OutlookSyncStatus)
      }).catch(() => { /* ignore */ })
      cal.peer.status().then(result => {
        if (result && !result.error) {
          const status = result as PeerSyncStatus
          setPeer(status)
          setPeerAddress(status.address || '')
          setPeerInterval(status.interval_min || 10)
          setPeerCode('')
        }
      }).catch(() => { /* ignore */ })
      // 读取宿主远程访问状态（浏览器会话无该 API 时忽略）
      try {
        const api = (window as any).electronAPI?.remote
        if (api?.getStatus) {
          api.getStatus().then((s: any) => setRemoteStatus(s || null)).catch(() => { /* ignore */ })
        }
      } catch { /* ignore */ }
    }
  }, [open, settings])

  // 同步状态推送（同步开始/结束/登出）
  useEffect(() => {
    const unsubscribe = cal.onSyncChanged((status) => {
      setOutlook(status)
      setSyncLoading(false)
    })
    return () => { unsubscribe() }
  }, [])

  // 多设备同步状态推送
  useEffect(() => {
    const unsubscribe = cal.onPeerSyncChanged((status) => {
      setPeer(status)
    })
    return () => { unsubscribe() }
  }, [])

  const handleLogin = useCallback(async () => {
    setLoginLoading(true)
    try {
      const result = await cal.outlook.login()
      if (result?.error) {
        message.error(result.error)
      } else if (result) {
        setOutlook(result as OutlookSyncStatus)
        message.success(t('calendar.outlookLoginSuccess'))
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.outlookLoginFailed'))
    } finally {
      setLoginLoading(false)
    }
  }, [message, t])

  const handleLogout = useCallback(async () => {
    try {
      const result = await cal.outlook.logout()
      if (result && !result.error) setOutlook(result as OutlookSyncStatus)
    } catch (err: any) {
      message.error(err?.message || t('calendar.logoutFailed'))
    }
  }, [message])

  const handleConfigChange = useCallback(async (partial: Partial<OutlookSyncStatus['config']>) => {
    try {
      const result = await cal.outlook.setConfig(partial)
      if (result?.error) message.error(result.error)
      else if (result) setOutlook(result as OutlookSyncStatus)
    } catch (err: any) {
      message.error(err?.message || t('calendar.saveFailed'))
    }
  }, [message])

  const handleSyncNow = useCallback(async () => {
    setSyncLoading(true)
    try {
      const result = await cal.outlook.syncNow()
      if (result?.error) {
        message.error(result.error)
        setSyncLoading(false)
      } else if (result) {
        setOutlook(result as OutlookSyncStatus)
        const r = (result as OutlookSyncStatus).last_result
        if (r) message.success(t('calendar.outlookSyncDone', { created: r.created, updated: r.updated, deleted: r.deleted, failed: r.failed }))
        setSyncLoading(false)
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.outlookSyncFailed'))
      setSyncLoading(false)
    }
  }, [message, t])

  const [dataLoading, setDataLoading] = useState(false)

  const handleClearRemote = useCallback(async () => {
    setResetLoading(true)
    try {
      const result = await cal.outlook.clearRemote()
      if (result?.error) {
        message.error(result.error)
      } else if (result) {
        const status = result as OutlookSyncStatus
        setOutlook(status)
        if (status.last_error) message.error(status.last_error)
        else message.success(t('calendar.outlookClearRemoteDone'))
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.outlookClearRemoteFailed'))
    } finally {
      setResetLoading(false)
    }
  }, [message, t])

  const handleExport = useCallback(async () => {
    setDataLoading(true)
    try {
      const result = await cal.exportData()
      if (result?.error) {
        message.error(result.error)
      } else if (result?.ok) {
        message.success(t('calendar.exportSuccess', { events: result.events ?? 0, todos: result.todos ?? 0 }))
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.exportFailed'))
    } finally {
      setDataLoading(false)
    }
  }, [message, t])

  const handleImport = useCallback(async () => {
    setDataLoading(true)
    try {
      const result = await cal.importData()
      if (result?.error) {
        message.error(result.error)
      } else if (result?.ok) {
        message.success(t('calendar.importSuccess', {
          events: result.events ?? 0,
          todos: result.todos ?? 0,
          skippedEvents: result.skippedEvents ?? 0,
          skippedTodos: result.skippedTodos ?? 0,
        }))
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.importFailed'))
    } finally {
      setDataLoading(false)
    }
  }, [message, t])

  const reminderLabel = useCallback((m: number): string => {
    if (m === 0) return t('calendar.atStart')
    if (m < 60) return `${m} ${t('calendar.minutesBefore')}`
    if (m < 1440) return `${Math.floor(m / 60)} ${t('calendar.hoursBefore')}`
    return `${Math.floor(m / 1440)} ${t('calendar.daysBefore')}`
  }, [t])

  // ====== 多设备同步操作 ======

  const handlePeerToggle = useCallback(async (checked: boolean) => {
    try {
      const result = await cal.peer.setConfig({ enabled: checked })
      if (result && (result as any).error) {
        message.error((result as any).error)
      } else if (result) {
        setPeer(result as PeerSyncStatus)
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.saveFailed'))
    }
  }, [message, t])

  const handlePeerIntervalChange = useCallback(async (value: number | null) => {
    const n = Math.max(1, Math.min(1440, Math.round(Number(value) || 10)))
    setPeerInterval(n)
    try {
      const result = await cal.peer.setConfig({ interval_min: n })
      if (result && (result as any).error) {
        message.error((result as any).error)
      } else if (result) {
        setPeer(result as PeerSyncStatus)
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.saveFailed'))
    }
  }, [message, t])

  const savePeerAddress = useCallback(async () => {
    const trimmed = peerAddress.trim()
    if (!peer || trimmed === (peer.address || '')) return
    try {
      const result = await cal.peer.setConfig({ address: trimmed })
      if (result && (result as any).error) {
        message.error((result as any).error)
      } else if (result) {
        const status = result as PeerSyncStatus
        setPeer(status)
        setPeerAddress(status.address || '')
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.saveFailed'))
    }
  }, [peer, peerAddress, message, t])

  const handlePeerPair = useCallback(async () => {
    const addr = peerAddress.trim()
    if (!addr) {
      message.warning(t('calendar.peerErrAddressRequired'))
      return
    }
    if (!peerCode.trim()) {
      message.warning(t('calendar.peerErrCodeRequired'))
      return
    }
    setPeerBusy(true)
    try {
      const result = await cal.peer.pair({ address: addr, code: peerCode.trim(), interval_min: peerInterval })
      if (result && (result as any).error) {
        message.error((result as any).error)
      } else if (result) {
        const status = result as PeerSyncStatus
        setPeer(status)
        setPeerAddress(status.address || '')
        setPeerCode('')
        if (status.last_error) {
          message.error(status.last_error)
        } else if (status.last_result && status.last_result.mode === 'merge') {
          message.success(t('calendar.peerMergeDone', {
            added: status.last_result.merged_added,
            updated: status.last_result.merged_updated,
            deduped: status.last_result.merged_deduped,
          }))
        } else {
          message.success(t('calendar.peerPairSuccess'))
        }
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.peerPairFailed'))
    } finally {
      setPeerBusy(false)
    }
  }, [peerAddress, peerCode, peerInterval, message, t])

  const handlePeerSyncNow = useCallback(async () => {
    setPeerBusy(true)
    try {
      const result = await cal.peer.syncNow()
      if (result && (result as any).error) {
        message.error((result as any).error)
        if ((result as any).enabled !== undefined) setPeer(result as PeerSyncStatus)
      } else if (result) {
        const status = result as PeerSyncStatus
        setPeer(status)
        if (status.last_error) {
          message.error(status.last_error)
        } else if (status.last_result) {
          const lr = status.last_result
          if (lr.mode === 'merge') {
            message.success(t('calendar.peerMergeDone', {
              added: lr.merged_added, updated: lr.merged_updated, deduped: lr.merged_deduped,
            }))
          } else {
            message.success(t('calendar.peerSyncDone', {
              pushed: lr.pushed, pulled: lr.pulled, conflicts: lr.conflicts,
            }))
          }
        }
      }
    } catch (err: any) {
      message.error(err?.message || t('calendar.peerSyncFailed'))
    } finally {
      setPeerBusy(false)
    }
  }, [message, t])

  const cardStyle: React.CSSProperties = { borderColor: token.colorBorderSecondary }

  // 保存单个字段，避免多字段聚合失败
  const savePartial = useCallback(async (partial: Partial<CalendarSettings>) => {
    setSaving(true)
    try {
      const result = await onSave(partial)
      if (result && !result.error) {
        // 静默保存，不弹消息
      } else if (result?.error) {
        message.error(result.error)
      }
      return result
    } catch (err: any) {
      message.error(err?.message || t('calendar.saveSettingsFailed'))
    } finally {
      setSaving(false)
    }
  }, [onSave, message])

  const handleSystemNotificationChange = useCallback((checked: boolean) => {
    setEnableSystemNotification(checked)
    savePartial({ enable_system_notification: checked })
  }, [savePartial])

  const handleEventRemindersChange = useCallback((values: number[]) => {
    setEventReminders(values)
    savePartial({ default_event_reminders: (values || []).map(toStore) })
  }, [savePartial])

  const handleTodoRemindersChange = useCallback((values: number[]) => {
    setTodoReminders(values)
    savePartial({ default_todo_reminders: (values || []).map(toStore) })
  }, [savePartial])

  const reminderOptions = useMemo(() => REMINDER_OPTIONS.map((m) => ({
    value: m, label: reminderLabel(m),
  })), [reminderLabel])

  const renderNotificationTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card size="small" style={cardStyle}>
        <SettingsItem
          title={t('calendar.settingsEnableSystemNotification')}
          description={t('calendar.settingsEnableSystemNotificationHint')}
          extra={
            <Switch
              checked={enableSystemNotification}
              onChange={handleSystemNotificationChange}
              loading={saving}
            />
          }
        />
      </Card>
    </div>
  )

  const renderRemindersTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card size="small" style={cardStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <SettingsItem
            title={t('calendar.settingsDefaultEventReminders')}
            description={t('calendar.settingsDefaultEventRemindersHint')}
            extra={
              <Select
                mode="multiple"
                placeholder={t('calendar.addReminder')}
                value={eventReminders}
                onChange={handleEventRemindersChange}
                options={reminderOptions}
                style={{ minWidth: 220, maxWidth: 280 }}
              />
            }
          />
          <Divider style={{ margin: '4px 0' }} />
          <SettingsItem
            title={t('calendar.settingsDefaultTodoReminders')}
            description={t('calendar.settingsDefaultTodoRemindersHint')}
            extra={
              <Select
                mode="multiple"
                placeholder={t('calendar.addReminder')}
                value={todoReminders}
                onChange={handleTodoRemindersChange}
                options={reminderOptions}
                style={{ minWidth: 220, maxWidth: 280 }}
              />
            }
          />
        </div>
      </Card>
    </div>
  )

  const renderOutlookTab = () => {
    // 客户端同步模式下：Outlook 登录与推送由主机负责
    if (peer?.is_client) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card size="small" style={cardStyle}>
            <SettingsItem
              title={t('calendar.outlookHostOnlyTitle')}
              description={t('calendar.outlookHostOnlyHint')}
            />
          </Card>
        </div>
      )
    }
    const signedIn = !!outlook?.signed_in
    const cfg = outlook?.config
    const syncing = outlook?.syncing || syncLoading
    const lastResult = outlook?.last_result ?? null

    const statusText = (() => {
      if (syncing) return <Tag color="processing" icon={<SyncOutlined spin />}>{t('calendar.outlookSyncing')}</Tag>
      if (outlook?.last_error) return <Tag color="error">{outlook.last_error}</Tag>
      if (lastResult) return <Tag color={lastResult.failed > 0 ? 'warning' : 'success'}>
        {t('calendar.outlookSyncResult', {
          created: lastResult.created, updated: lastResult.updated,
          deleted: lastResult.deleted, failed: lastResult.failed,
        })}
      </Tag>
      return <Tag>{t('calendar.outlookNeverSynced')}</Tag>
    })()

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Card size="small" style={cardStyle}>
          <SettingsItem
            title={t('calendar.outlookAccount')}
            description={signedIn
              ? (outlook?.account?.email || outlook?.account?.display_name || '-')
              : t('calendar.outlookAccountHint')}
            extra={
              signedIn ? (
                <Button size="small" icon={<LogoutOutlined />} onClick={handleLogout}>
                  {t('calendar.outlookSignOut')}
                </Button>
              ) : (
                <Button type="primary" size="small" icon={<LoginOutlined />} loading={loginLoading} onClick={handleLogin}>
                  {t('calendar.outlookSignIn')}
                </Button>
              )
            }
          />
        </Card>

        <Card size="small" style={cardStyle}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <SettingsItem
              title={t('calendar.outlookSyncEnable')}
              description={t('calendar.outlookSyncEnableHint')}
              extra={
                <Switch
                  disabled={!signedIn}
                  checked={!!cfg?.enabled}
                  onChange={(checked) => handleConfigChange({ enabled: checked })}
                />
              }
            />
            <Divider style={{ margin: '4px 0' }} />
            <SettingsItem
              title={t('calendar.outlookAutoSync')}
              description={t('calendar.outlookAutoSyncHint')}
              extra={
                <Switch
                  disabled={!signedIn || !cfg?.enabled}
                  checked={!!cfg?.auto_sync}
                  onChange={(checked) => handleConfigChange({ auto_sync: checked })}
                />
              }
            />
            <Divider style={{ margin: '4px 0' }} />
            <SettingsItem
              title={t('calendar.outlookSyncEvents')}
              description={t('calendar.outlookSyncEventsHint')}
              extra={
                <Switch
                  disabled={!signedIn || !cfg?.enabled}
                  checked={!!cfg?.sync_events}
                  onChange={(checked) => handleConfigChange({ sync_events: checked })}
                />
              }
            />
            <Divider style={{ margin: '4px 0' }} />
            <SettingsItem
              title={t('calendar.outlookSyncTodos')}
              description={t('calendar.outlookSyncTodosHint')}
              extra={
                <Switch
                  disabled={!signedIn || !cfg?.enabled}
                  checked={!!cfg?.sync_todos}
                  onChange={(checked) => handleConfigChange({ sync_todos: checked })}
                />
              }
            />
          </div>
        </Card>

        <Card size="small" style={cardStyle}>
          <SettingsItem
            title={t('calendar.outlookSyncNow')}
            description={
              <Space direction="vertical" size={2}>
                <span>{t('calendar.outlookSyncNowHint')}</span>
                {statusText}
                {lastResult && (
                  <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                    {t('calendar.outlookLastSyncAt')}: {formatTime(lastResult.synced_at)}
                  </span>
                )}
              </Space>
            }
            extra={
              <Tooltip title={!signedIn ? t('calendar.outlookSignInFirst') : ''}>
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<CloudSyncOutlined />}
                  disabled={!signedIn}
                  loading={syncing}
                  onClick={handleSyncNow}
                >
                  {t('calendar.outlookSyncNowButton')}
                </Button>
              </Tooltip>
            }
          />
        </Card>

        <Card size="small" style={cardStyle}>
          <SettingsItem
            title={t('calendar.outlookClearRemote')}
            description={t('calendar.outlookClearRemoteHint')}
            extra={
              <Tooltip title={!signedIn ? t('calendar.outlookSignInFirst') : ''}>
                <Popconfirm
                  title={t('calendar.outlookClearRemoteConfirmTitle')}
                  description={t('calendar.outlookClearRemoteConfirmDesc')}
                  okText={t('common.confirm')}
                  cancelText={t('common.cancel')}
                  okButtonProps={{ danger: true }}
                  onConfirm={handleClearRemote}
                >
                  <Button
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={!signedIn}
                    loading={syncing || resetLoading}
                  >
                    {t('calendar.outlookClearRemoteButton')}
                  </Button>
                </Popconfirm>
              </Tooltip>
            }
          />
        </Card>
      </div>
    )
  }

  const renderDataTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card size="small" style={cardStyle}>
        <SettingsItem
          title={t('calendar.exportData')}
          description={t('calendar.exportDataHint')}
          extra={
            <Button size="small" icon={<ExportOutlined />} loading={dataLoading} onClick={handleExport}>
              {t('calendar.exportDataButton')}
            </Button>
          }
        />
      </Card>
      <Card size="small" style={cardStyle}>
        <SettingsItem
          title={t('calendar.importData')}
          description={t('calendar.importDataHint')}
          extra={
            <Button size="small" icon={<ImportOutlined />} loading={dataLoading} onClick={handleImport}>
              {t('calendar.importDataButton')}
            </Button>
          }
        />
      </Card>
    </div>
  )

  const renderPeerTab = () => {
    const remoteOn = !!(remoteStatus?.enabled && remoteStatus?.running)
    const remoteAddresses: string[] = Array.isArray(remoteStatus?.addresses)
      ? remoteStatus.addresses.map((ip: string) => `https://${ip}:${remoteStatus.port || 47820}`)
      : []
    const statusText = (() => {
      if (peer?.syncing) return <Tag color="processing" icon={<SyncOutlined spin />}>{t('calendar.peerSyncing')}</Tag>
      if (peer?.last_error) return <Tag color="error">{peer.last_error}</Tag>
      if (!peer?.paired) return <Tag>{t('calendar.peerStatusUnpaired')}</Tag>
      if (peer?.last_result && peer.last_result.mode === 'delta') {
        return (
          <Tag color={peer.last_result.conflicts > 0 ? 'warning' : 'success'}>
            {t('calendar.peerSyncResult', {
              pushed: peer.last_result.pushed,
              pulled: peer.last_result.pulled,
              conflicts: peer.last_result.conflicts,
            })}
          </Tag>
        )
      }
      if (peer?.last_result && peer.last_result.mode === 'merge') {
        return (
          <Tag color="success">
            {t('calendar.peerMergeResult', {
              added: peer.last_result.merged_added,
              updated: peer.last_result.merged_updated,
              deduped: peer.last_result.merged_deduped,
            })}
          </Tag>
        )
      }
      return <Tag color="success">{t('calendar.peerStatusPaired')}</Tag>
    })()

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Card size="small" style={cardStyle}>
          <SettingsItem
            title={t('calendar.peerHostTitle')}
            description={
              <Space direction="vertical" size={2}>
                <span>{t('calendar.peerHostHint')}</span>
                {remoteStatus ? (
                  remoteOn ? (
                    <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                      {t('calendar.peerHostRemoteOn', { addresses: remoteAddresses.join(' / ') || '-' })}
                    </span>
                  ) : (
                    <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                      {t('calendar.peerHostRemoteOff')}
                    </span>
                  )
                ) : null}
              </Space>
            }
            extra={
              remoteStatus ? (
                <Tag color={remoteOn ? 'success' : 'default'}>
                  {remoteOn ? t('calendar.peerHostAvailable') : t('calendar.peerHostUnavailable')}
                </Tag>
              ) : null
            }
          />
        </Card>

        <Card size="small" style={cardStyle}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <SettingsItem
              title={t('calendar.peerEnable')}
              description={t('calendar.peerEnableHint')}
              extra={
                <Switch
                  checked={!!peer?.enabled}
                  disabled={!!peer?.syncing}
                  onChange={handlePeerToggle}
                />
              }
            />
            <Divider style={{ margin: '4px 0' }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 13 }}>{t('calendar.peerAddress')}</span>
              <Input
                value={peerAddress}
                onChange={(e) => setPeerAddress(e.target.value)}
                onBlur={savePeerAddress}
                placeholder={t('calendar.peerAddressPlaceholder')}
                allowClear
                disabled={!!peer?.syncing}
              />
              <span style={{ fontSize: 12, color: token.colorTextSecondary }}>{t('calendar.peerAddressHint')}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 13 }}>{t('calendar.peerCode')}</span>
              <Space>
                <Input.Password
                  value={peerCode}
                  onChange={(e) => setPeerCode(e.target.value)}
                  placeholder={t('calendar.peerCodePlaceholder')}
                  style={{ width: 220 }}
                  disabled={!!peer?.syncing}
                />
                <Button
                  type="primary"
                  icon={<LinkOutlined />}
                  loading={peerBusy}
                  disabled={!!peer?.syncing}
                  onClick={handlePeerPair}
                >
                  {t('calendar.peerPairButton')}
                </Button>
              </Space>
              <span style={{ fontSize: 12, color: token.colorTextSecondary }}>{t('calendar.peerCodeHint')}</span>
            </div>
            <Divider style={{ margin: '4px 0' }} />
            <SettingsItem
              title={t('calendar.peerInterval')}
              description={t('calendar.peerIntervalHint')}
              extra={
                <InputNumber
                  min={1}
                  max={1440}
                  value={peerInterval}
                  onChange={(v) => handlePeerIntervalChange(v as number | null)}
                  addonAfter={t('calendar.peerIntervalUnit')}
                  style={{ width: 140 }}
                  disabled={!!peer?.syncing}
                />
              }
            />
          </div>
        </Card>

        <Card size="small" style={cardStyle}>
          <SettingsItem
            title={t('calendar.peerSyncNow')}
            description={
              <Space direction="vertical" size={2}>
                <span>{t('calendar.peerSyncNowHint')}</span>
                {statusText}
                {typeof peer?.last_sync_at === 'number' && (
                  <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                    {t('calendar.peerLastSyncAt')}: {formatTime(peer.last_sync_at)}
                  </span>
                )}
                {!!peer?.outbox_count && (
                  <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                    {t('calendar.peerOutboxPending', { count: peer.outbox_count })}
                  </span>
                )}
              </Space>
            }
            extra={
              <Button
                size="small"
                type="primary"
                ghost
                icon={<CloudSyncOutlined />}
                disabled={!peer?.paired || !peer?.enabled}
                loading={!!peer?.syncing || peerBusy}
                onClick={handlePeerSyncNow}
              >
                {t('calendar.peerSyncNowButton')}
              </Button>
            }
          />
        </Card>
      </div>
    )
  }

  const tabItems = [
    {
      key: 'notification',
      label: <span><NotificationOutlined style={{ marginRight: 4 }} />{t('calendar.settingsTabNotification')}</span>,
      children: renderNotificationTab(),
    },
    {
      key: 'reminders',
      label: <span><BellOutlined style={{ marginRight: 4 }} />{t('calendar.settingsTabReminders')}</span>,
      children: renderRemindersTab(),
    },
    {
      key: 'data',
      label: <span><DatabaseOutlined style={{ marginRight: 4 }} />{t('calendar.settingsTabData')}</span>,
      children: renderDataTab(),
    },
    {
      key: 'peer',
      label: <span><LaptopOutlined style={{ marginRight: 4 }} />{t('calendar.settingsTabPeer')}</span>,
      children: renderPeerTab(),
    },
    {
      key: 'outlook',
      label: <span><CloudSyncOutlined style={{ marginRight: 4 }} />{t('calendar.settingsTabOutlook')}</span>,
      children: renderOutlookTab(),
    },
  ]

  return (
    <Drawer
      title={t('calendar.settings')}
      open={open}
      onClose={onClose}
      size={640}
      styles={{ body: { padding: 16, overflow: 'auto' } }}
      destroyOnHidden
    >
      <Tabs
        defaultActiveKey="notification"
        items={tabItems}
        size="small"
        style={{ height: '100%' }}
        tabBarStyle={{ marginBottom: 16 }}
      />
    </Drawer>
  )
}

export default CalendarSettingsDrawer
