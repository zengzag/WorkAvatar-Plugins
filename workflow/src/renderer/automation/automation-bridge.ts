/**
 * 自动化模块的宿主桥接封装：复用模板插件的通用 IPC 桥。
 */
import { invoke, onEvent } from '../host'
import type {
  AutomationTask,
  AutomationRun,
  CreateAutomationTaskInput,
  UpdateAutomationTaskInput,
  PreviewRunsParams,
  ListAutomationTasksParams,
  ListAutomationRunsParams,
} from './types'

type ResultWithError<T> = (T & { error?: string }) | { error: string }

export const auto = {
  // 任务 CRUD
  listTasks: (params?: ListAutomationTasksParams) => invoke<AutomationTask[]>('list-tasks', params),
  getTask: (id: string) => invoke<AutomationTask | { error: string }>('get-task', id),
  createTask: (input: CreateAutomationTaskInput) => invoke<ResultWithError<AutomationTask>>('create-task', input),
  updateTask: (input: UpdateAutomationTaskInput) => invoke<ResultWithError<AutomationTask>>('update-task', input),
  deleteTask: (id: string) => invoke<ResultWithError<{ success: boolean }>>('delete-task', { id }),
  toggleTask: (id: string, enabled: boolean) => invoke<ResultWithError<AutomationTask>>('toggle-task', { id, enabled }),
  // 执行
  runNow: (id: string) => invoke<ResultWithError<AutomationRun>>('run-now', { id }),
  previewRuns: (params: PreviewRunsParams) => invoke<ResultWithError<{ runs: number[] }>>('preview-runs', params),
  // 运行历史 CRUD
  listRuns: (params?: ListAutomationRunsParams) => invoke<AutomationRun[]>('list-runs', params),
  deleteRun: (id: string) => invoke<ResultWithError<{ success: boolean }>>('delete-run', { id }),
  clearRuns: (params?: { task_id?: string }) => invoke<ResultWithError<{ success: boolean; count: number }>>('clear-runs', params),
  // 事件订阅
  onDataChanged: (cb: (payload: { scope: 'task' | 'run' | 'settings'; ts: number }) => void): (() => void) =>
    onEvent('data-changed', (payload) => cb(payload as { scope: 'task' | 'run' | 'settings'; ts: number })),
  onMetaChanged: (cb: (payload: { scope: 'employees' | 'providers'; ts: number }) => void): (() => void) =>
    onEvent('meta-changed', (payload) => cb(payload as { scope: 'employees' | 'providers'; ts: number })),
}
