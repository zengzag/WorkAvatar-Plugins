import { create } from 'zustand'
import type { AutomationTask, AutomationRun, TaskFilters, RunFilters } from './types'

export type AutomationTab = 'tasks' | 'history'

interface AutomationState {
  tasks: AutomationTask[]
  runs: AutomationRun[]
  taskFilters: TaskFilters
  runFilters: RunFilters
  activeTab: AutomationTab
  loadingTasks: boolean
  loadingRuns: boolean
}

interface AutomationActions {
  setTasks: (tasks: AutomationTask[]) => void
  setRuns: (runs: AutomationRun[]) => void
  setTaskFilters: (filters: Partial<TaskFilters>) => void
  setRunFilters: (filters: Partial<RunFilters>) => void
  setActiveTab: (tab: AutomationTab) => void
  setLoadingTasks: (loading: boolean) => void
  setLoadingRuns: (loading: boolean) => void
  resetFilters: () => void
}

const initialState: AutomationState = {
  tasks: [],
  runs: [],
  taskFilters: {},
  runFilters: {},
  activeTab: 'tasks',
  loadingTasks: false,
  loadingRuns: false,
}

export const useAutomationStore = create<AutomationState & AutomationActions>()((set) => ({
  ...initialState,

  setTasks: (tasks) => set({ tasks }),
  setRuns: (runs) => set({ runs }),
  setTaskFilters: (filters) => set((s) => ({ taskFilters: { ...s.taskFilters, ...filters } })),
  setRunFilters: (filters) => set((s) => ({ runFilters: { ...s.runFilters, ...filters } })),
  setActiveTab: (activeTab) => set({ activeTab }),
  setLoadingTasks: (loadingTasks) => set({ loadingTasks }),
  setLoadingRuns: (loadingRuns) => set({ loadingRuns }),
  resetFilters: () => set({ taskFilters: {}, runFilters: {} }),
}))
