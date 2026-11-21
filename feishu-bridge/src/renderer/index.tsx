/** 飞书助手设置页（设置 → 插件配置）：账号、默认员工、白名单与连接状态 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, App, Button, Card, Form, Input, Select, Space, Switch, Tag, Typography } from 'antd'
import type { PluginRendererEntry, PluginRendererHost } from '@workavatar/plugin-sdk/renderer'

let hostRef: PluginRendererHost | null = null

function t(key: string, options?: Record<string, unknown>): string {
  return hostRef?.i18n.t(key, options) ?? key
}

interface FeishuConfig {
  appId: string
  enabled: boolean
  employeeId: string
  allowedUsers: string[]
}

interface ConnStatus {
  state: 'disabled' | 'connecting' | 'connected' | 'error'
  error?: string
}

interface ConfigInfo {
  config: FeishuConfig
  hasSecret: boolean
  status: ConnStatus
}

interface EmployeeOption {
  value: string
  label: string
}

const EMPTY_CONFIG: FeishuConfig = { appId: '', enabled: false, employeeId: '', allowedUsers: [] }

function StatusTag({ status }: { status: ConnStatus }) {
  if (status.state === 'connected') return <Tag color="success">{t('feishu.statusConnected')}</Tag>
  if (status.state === 'connecting') return <Tag color="processing">{t('feishu.statusConnecting')}</Tag>
  if (status.state === 'error') return <Tag color="error">{t('feishu.statusError')}</Tag>
  return <Tag>{t('feishu.statusDisabled')}</Tag>
}

function FeishuSettings() {
  const { message } = App.useApp()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [config, setConfig] = useState<FeishuConfig>(EMPTY_CONFIG)
  const [hasSecret, setHasSecret] = useState(false)
  const [secret, setSecret] = useState('')
  const [allowedText, setAllowedText] = useState('')
  const [status, setStatus] = useState<ConnStatus>({ state: 'disabled' })
  const [employees, setEmployees] = useState<EmployeeOption[]>([])

  useEffect(() => {
    const bridge = hostRef?.bridge
    if (!bridge) {
      setLoading(false)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const [info, options] = await Promise.all([
          bridge.invoke<ConfigInfo>('config-get'),
          bridge.invoke<EmployeeOption[]>('employee-options'),
        ])
        if (cancelled) return
        setConfig(info.config ?? EMPTY_CONFIG)
        setHasSecret(!!info.hasSecret)
        setStatus(info.status ?? { state: 'disabled' })
        setAllowedText((info.config?.allowedUsers ?? []).join('\n'))
        setEmployees(Array.isArray(options) ? options : [])
      } catch (err: any) {
        if (!cancelled) message.error(err?.message || t('feishu.loadFailed'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    const off = bridge.onEvent('status-changed', (payload) => {
      setStatus((payload as ConnStatus) ?? { state: 'disabled' })
    })
    return () => {
      cancelled = true
      off?.()
    }
  }, [message])

  const save = useCallback(async () => {
    if (!hostRef) return
    setSaving(true)
    try {
      const res = await hostRef.bridge.invoke<{ hasSecret: boolean }>('config-save', {
        appId: config.appId,
        enabled: config.enabled,
        employeeId: config.employeeId,
        allowedUsers: allowedText.split(/\r?\n/),
        appSecret: secret,
      })
      if (secret.trim()) setSecret('')
      setHasSecret(!!res?.hasSecret)
      message.success(t('feishu.saved'))
    } catch (err: any) {
      message.error(err?.message || String(err))
    } finally {
      setSaving(false)
    }
  }, [allowedText, config, message, secret])

  const test = useCallback(async () => {
    if (!hostRef) return
    setTesting(true)
    try {
      const res = await hostRef.bridge.invoke<{ ok: boolean; botName?: string; error?: string }>('test-connection', {
        appId: config.appId,
        appSecret: secret,
      })
      if (res?.ok) message.success(t('feishu.testOk', { name: res.botName || '-' }))
      else message.error(t('feishu.testFailed', { error: res?.error || '' }))
    } catch (err: any) {
      message.error(t('feishu.testFailed', { error: err?.message || String(err) }))
    } finally {
      setTesting(false)
    }
  }, [config.appId, message, secret])

  const clearSecret = useCallback(async () => {
    if (!hostRef) return
    try {
      await hostRef.bridge.invoke('config-clear-secret')
      setHasSecret(false)
      setSecret('')
      setConfig((prev) => ({ ...prev, enabled: false }))
      message.success(t('feishu.clearDone'))
    } catch (err: any) {
      message.error(err?.message || String(err))
    }
  }, [message])

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card
        size="small"
        loading={loading}
        title={(
          <Space size={8}>
            <span>{t('feishu.title')}</span>
            <StatusTag status={status} />
          </Space>
        )}
        extra={(
          <Space>
            <Button size="small" loading={testing} onClick={test}>{t('feishu.test')}</Button>
            <Button size="small" type="primary" loading={saving} onClick={save}>{t('feishu.save')}</Button>
          </Space>
        )}
      >
        <Form layout="vertical" size="small">
          <Form.Item label={t('feishu.enable')} extra={t('feishu.enableDesc')}>
            <Switch checked={config.enabled} onChange={(checked) => setConfig((prev) => ({ ...prev, enabled: checked }))} />
          </Form.Item>
          <Form.Item label={t('feishu.appId')} extra={t('feishu.appIdDesc')}>
            <Input
              value={config.appId}
              placeholder={t('feishu.appIdPlaceholder')}
              onChange={(event) => setConfig((prev) => ({ ...prev, appId: event.target.value }))}
            />
          </Form.Item>
          <Form.Item
            label={t('feishu.appSecret')}
            extra={t('feishu.appSecretDesc')}
          >
            <Space.Compact style={{ width: '100%' }}>
              <Input.Password
                value={secret}
                placeholder={hasSecret ? t('feishu.appSecretSaved') : t('feishu.appSecretPlaceholder')}
                onChange={(event) => setSecret(event.target.value)}
              />
              {hasSecret && (
                <Button danger onClick={clearSecret}>{t('feishu.clearSecret')}</Button>
              )}
            </Space.Compact>
          </Form.Item>
          <Form.Item label={t('feishu.employee')} extra={t('feishu.employeeDesc')}>
            <Select
              value={config.employeeId || undefined}
              options={employees}
              placeholder={employees.length ? t('feishu.employeePlaceholder') : t('feishu.employeeEmpty')}
              disabled={employees.length === 0}
              showSearch
              optionFilterProp="label"
              onChange={(value) => setConfig((prev) => ({ ...prev, employeeId: value }))}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item label={t('feishu.allowedUsers')} extra={t('feishu.allowedUsersDesc')}>
            <Input.TextArea
              value={allowedText}
              placeholder={t('feishu.allowedUsersPlaceholder')}
              autoSize={{ minRows: 2, maxRows: 5 }}
              onChange={(event) => setAllowedText(event.target.value)}
            />
          </Form.Item>
        </Form>
        {status.state === 'error' && status.error && (
          <Alert type="error" showIcon message={status.error} />
        )}
      </Card>

      <Card size="small" title={t('feishu.setupTitle')}>
        <ol style={{ margin: '0 0 8px', paddingLeft: 20 }}>
          <li>{t('feishu.setupStep1')}</li>
          <li>{t('feishu.setupStep2')}</li>
          <li>{t('feishu.setupStep3')}</li>
          <li>{t('feishu.setupStep4')}</li>
          <li>{t('feishu.setupStep5')}</li>
        </ol>
        <Typography.Text type="secondary">{t('feishu.setupNote')}</Typography.Text>
      </Card>
    </Space>
  )
}

const entry: PluginRendererEntry = {
  routes: [],
  views: [{ view: 'settings.tab', component: FeishuSettings }],
  init(host: PluginRendererHost): void {
    hostRef = host
  },
  dispose(): void {
    hostRef = null
  },
}

export default entry
