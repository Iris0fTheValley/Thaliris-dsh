// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import * as Gateway from '@deepseek-ai/dsh-api-gateway/client'
import * as TypertRegistry from '@deepseek-ai/dsh-typert-registry/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { RoleRecord, UserPolicy } from '../remote'
import { NS, en } from '../client/locales.ts'
import { PolicyEditorController, type ThalirisSettings } from '../client/policy-controller.ts'
import type { NativeProjectionState } from '../client/native-controller.ts'
import { NativeProjectionController } from '../client/native-controller.ts'
import type { SetupControllerState } from '../client/setup-controller.ts'
import { SetupController } from '../client/setup-controller.ts'
import type { AgentPresetRegistrySettings, ModeControllerState } from '../client/mode-controller.ts'
import {
  ModeController, danglingDefault, isThalirisDefault, thalirisHealthy,
} from '../client/mode-controller.ts'
import { ThalirisPage, type ThalirisPageFace } from '../client/ThalirisPage.tsx'
import { remoteContribution } from '../remote.mjs'

const role = (id: string): RoleRecord => ({
  id, name: id, description: '', prompt: `full prompt for ${id}`, enabled: true, tools: [],
  modelPolicy: { mode: 'inherit', routes: [] }, memory: { read: [], write: [] },
  context: { handoff: true, memory: false },
})

const policy = (): UserPolicy => ({
  controllerPrompt: 'Visible Controller instructions', workspaces: [], roles: [role('implementer')],
  memory: { mode: 'disabled', autoAuthorized: false, providers: [], controllerRead: [], controllerWrite: [] },
})

function createForm(value = policy(), writable = true) {
  let snapshot: ConfigFormSnapshot<ThalirisSettings> = {
    status: 'ready', value: { policy: structuredClone(value) }, base: {}, user: {}, revision: 8,
    writable, mode: 'host',
  }
  const listeners = new Set<() => void>()
  const publish = (next: ConfigFormSnapshot<ThalirisSettings>): void => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const mutate = vi.fn(async (ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[], expected?: number) => {
    if (!writable || expected !== snapshot.revision) return false
    const next = structuredClone(snapshot.value!)
    for (const op of ops) {
      if (op.path.length === 1) {
        const field = op.path[0] as 'pythonExecutable' | 'corePath' | 'authorityDirectory'
        if (op.op === 'set') next[field] = op.value as string
        else delete next[field]
        continue
      }
      if (op.path[0] !== 'policy') throw new Error(`unexpected path ${op.path.join('.')}`)
      const field = op.path[1] as keyof UserPolicy
      if (op.op === 'set') next.policy[field] = structuredClone(op.value) as never
    }
    publish({ ...snapshot, value: next, revision: snapshot.revision! + 1 })
    return true
  })
  const form: ConfigForm<ThalirisSettings> = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: mutate as ConfigForm<ThalirisSettings>['mutate'],
    set: async () => false,
    unset: async () => false,
  }
  return { form, mutate, publish, getSnapshot: () => snapshot }
}

/** Native Agent Preset registry settings namespace as the page reads it. */
function createRegistryForm(initial: AgentPresetRegistrySettings = { default: 'standard' }) {
  let snapshot: ConfigFormSnapshot<AgentPresetRegistrySettings> = {
    status: 'ready', value: { ...initial }, base: {}, user: {}, revision: 7, writable: true, mode: 'host',
  }
  const listeners = new Set<() => void>()
  const publish = (next: ConfigFormSnapshot<AgentPresetRegistrySettings>): void => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const form: ConfigForm<AgentPresetRegistrySettings> = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: vi.fn(async () => false),
    set: vi.fn(async () => false),
    unset: vi.fn(async () => false),
  }
  return { form, publish, getSnapshot: () => snapshot }
}

const setupState = (patch: Partial<SetupControllerState> = {}) => createSnapshotStore<SetupControllerState>({
  status: 'idle', setup: undefined, error: undefined, action: 'idle', actionError: undefined, ...patch,
})

const modeState = (patch: Partial<ModeControllerState> = {}) => createSnapshotStore<ModeControllerState>({
  status: 'idle', error: undefined, presets: [], registryAvailable: false, writable: false,
  nativeDefault: undefined, selectedDefault: undefined, saving: false, saveError: undefined, ...patch,
})

function failedSetup(): SetupControllerState {
  return {
    status: 'ready', error: undefined, action: 'idle', actionError: undefined,
    setup: {
      state: 'failed', verified: false, code: 'THALIRIS_PYTHON_NOT_FOUND',
      recovery: 'Install CPython 3.11 or newer, then retry.', detail: 'no interpreter was found',
      step: null, attempt: 1, elapsed_ms: 25, progress: null, configured: false, manual_override: false,
      authorityDirectory: 'C:/Users/test/.thaliris/dsh', runtime: null,
      pin: { version: '0.5.2', commit: 'abcdef1234567890', stateSchemaVersion: 7 }, workspaceAutoBind: null,
    },
  }
}

const modelCatalog = {
  default: { provider: 'alpha', model: 'fast' }, routableProviders: ['alpha', 'beta'], failures: [],
  groups: [
    { id: 'alpha', name: 'Alpha', models: [{ id: 'fast', name: 'Fast', reasoning: {
      efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high',
    } }] },
    { id: 'beta', name: 'Beta', models: [{ id: 'accurate', name: 'Accurate' }] },
  ],
} satisfies ModelCatalog

const sessions = {
  ids: ['root-session', 'child-session'],
  byId: {
    'root-session': { id: 'root-session', displayTitle: 'Root workspace', parentId: undefined, origin: undefined },
    'child-session': { id: 'child-session', displayTitle: 'Observed child', parentId: 'root-session', origin: 'subagent' },
  }, phase: 'ready', projectionsBySession: {},
} as unknown as SessionListState

const workspaces = {
  items: [{ workspaceId: 'workspace-1', path: 'C:/repo', title: 'Repo', sessionIds: [], createdAt: '', updatedAt: '' }],
  archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
} satisfies WorkspaceSnapshot

const diagnostics = {
  task: { contract: { execution_mode: 'delegated' }, state: {
    task_id: 'task-1', revision: 4,
    pending_results: [JSON.stringify({ proposal_id: 'proposal-1', provider: 'provider-one', key: 'decision', text: 'proposed note', provenance: { source: 'test' } })],
  } },
  workspace: { workspaceId: 'workspace-1', root: 'C:/repo' }, configurationRevision: 8,
  permissions: { memory: { mode: 'manual', providers: ['provider-one'], controllerRead: [], controllerWrite: ['provider-one'] }, roles: [] },
  providers: [{ id: 'provider-one', name: 'Provider One' }],
  reservations: [{ reservation: { workstream: 'test-slice', correlation: 'thaliris:test' }, native: {
    child_id: 'child-session', outcome: 'completed', terminal_seq: 19, provenance: 'native-session-turn/end',
  } }],
}

function nativeState(): NativeProjectionState {
  return {
    modelCatalog, modelStatus: 'ready' as const,
    providers: [{ id: 'provider-one', name: 'Provider One' }], providerStatus: 'ready' as const,
    tools: [{ name: 'read_file', description: 'Read one file' }, { name: 'thaliris_task_close', description: 'Reserved' }, { name: 'thaliris_observe', description: 'Dispatch-granted' }], toolStatus: 'ready' as const,
    templates: [role('reviewer')], templateStatus: 'ready' as const,
    sessions, workspaces, diagnosticSessionId: 'root-session', diagnostics, diagnosticStatus: 'ready' as const,
    diagnosticError: undefined, approvalStatus: 'idle', approvalReceipt: undefined, approvalError: undefined,
  }
}

function useStore<T>(store: SnapshotStore<T>) {
  return <S,>(select: (state: T) => S): S => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()), () => select(store.getSnapshot()))
}

function renderPage(editor: PolicyEditorController, native = createSnapshotStore(nativeState()),
  setup = setupState(), mode = modeState()) {
  const actions = {
    save: vi.fn(() => { void editor.save() }), discard: vi.fn(() => editor.discard()), refresh: vi.fn(),
    loadDiagnostics: vi.fn(), openPlugin: vi.fn(), openSession: vi.fn(), approveMemory: vi.fn(),
    editRuntime: vi.fn((field: 'pythonExecutable' | 'corePath' | 'authorityDirectory', value: string) => editor.editRuntime(field, value)),
    loadSetup: vi.fn(), prepareRuntime: vi.fn(), recheckRuntime: vi.fn(),
    setThalirisDefault: vi.fn(), restoreNativeDefault: vi.fn(),
    applyRecommended: vi.fn((templates: readonly RoleRecord[]) => { void editor.applyRecommended(templates) }),
  }
  const face: ThalirisPageFace = {
    hooks: { policy: editor.store, native, setup, mode },
    edit: editor.edit.bind(editor), ...actions,
  }
  const t = (key: keyof typeof en) => en[key]
  render(<ThalirisPage {...face as never} view="page" t={t as never}
    usePolicy={useStore(editor.store)} useNative={useStore(native)}
    useSetup={useStore(setup)} useMode={useStore(mode)} />)
  return { actions, native }
}

function createNativeProjectionController(catalogResponse: unknown): NativeProjectionController {
  const list = <T,>(snapshot: T) => ({ getSnapshot: () => snapshot, subscribe: () => () => {} })
  const ctx = {
    sessions: { list: list(sessions) },
    workspaces: { list: list(workspaces) },
    remote: {
      session: { modelCatalog: vi.fn(async () => catalogResponse) },
      $on: vi.fn(() => () => {}),
    },
    on: vi.fn(() => () => {}),
  }
  return new NativeProjectionController(ctx as never)
}

afterEach(cleanup)

describe('shared Thaliris settings client', () => {
  it('unwraps the native model catalog result and renders while the catalog is still empty at startup', async () => {
    const controller = createNativeProjectionController({ ok: true, value: modelCatalog })
    const editor = new PolicyEditorController(createForm().form)
    renderPage(editor, controller.store)

    expect(controller.getSnapshot().modelCatalog).toBeUndefined()
    fireEvent.click(screen.getByRole('tab', { name: en.tabRoles }))
    fireEvent.change(screen.getByLabelText(en.modelPolicy), { target: { value: 'fixed' } })
    expect(screen.getByRole('option', { name: en.noModels })).toBeTruthy()

    await act(async () => { await controller.loadModels() })

    expect(controller.getSnapshot().modelCatalog).toEqual(modelCatalog)
    expect(controller.getSnapshot().modelStatus).toBe('ready')
    expect(screen.getByRole('option', { name: 'Alpha / Fast' })).toBeTruthy()
  })

  it('keeps the focused role ID input and its draft through consecutive keystrokes', async () => {
    const editor = new PolicyEditorController(createForm().form)
    renderPage(editor)
    const roles = screen.getByRole('tab', { name: en.tabRoles })
    fireEvent.click(roles)
    expect(screen.getByRole('tabpanel', { name: en.tabRoles }).id).toBe(roles.getAttribute('aria-controls'))
    fireEvent.click(screen.getByRole('button', { name: en.addRole }))
    const input = screen.getAllByLabelText(en.roleId)[1] as HTMLInputElement
    input.focus()
    for (const char of 'writer-2') {
      fireEvent.change(input, { target: { value: input.value + char } })
      expect(document.activeElement).toBe(input)
    }
    expect(editor.getSnapshot().draft?.roles[1]?.id).toBe('writer-2')
    await editor.dispose()
  })

  it('renders the shared editable Web/Desktop page and persists complete role, route, Workspace, and memory policy through native CAS', async () => {
    const backing = createForm()
    const editor = new PolicyEditorController(backing.form)
    const { actions } = renderPage(editor)

    expect(screen.getByRole('tab', { name: en.tabGeneral })).toBeTruthy()
    expect((screen.getByLabelText(en.controllerPrompt) as HTMLTextAreaElement).value).toBe('Visible Controller instructions')
    fireEvent.click(screen.getByRole('tab', { name: en.tabRoles }))
    fireEvent.click(screen.getByRole('button', { name: en.addRole }))
    let roleIds = screen.getAllByLabelText(en.roleId) as HTMLInputElement[]
    fireEvent.change(roleIds[1]!, { target: { value: 'custom-writer' } })
    fireEvent.change((screen.getAllByLabelText(en.roleName) as HTMLInputElement[])[1]!, { target: { value: 'Custom writer' } })
    fireEvent.change((screen.getAllByLabelText(en.rolePrompt) as HTMLTextAreaElement[])[1]!, { target: { value: 'The entire user-written persona.' } })
    fireEvent.change(screen.getAllByLabelText(en.modelPolicy)[1]!, { target: { value: 'fixed' } })
    fireEvent.change(screen.getByLabelText(en.selectedModel), { target: { value: JSON.stringify(['alpha', 'fast']) } })
    fireEvent.change(screen.getByLabelText(en.reasoningEffort), { target: { value: 'high' } })
    fireEvent.change(screen.getAllByLabelText(en.modelPolicy)[1]!, { target: { value: 'allowed' } })
    const allowedHigh = screen.getByRole('checkbox', { name: 'Alpha / Fast (High)' }) as HTMLInputElement
    const allowedDefault = screen.getByRole('checkbox', { name: 'Alpha / Fast (Native default)' })
    expect(allowedHigh.checked).toBe(true)
    fireEvent.click(allowedDefault)
    expect(editor.getSnapshot().draft?.roles[1]?.modelPolicy.routes).toHaveLength(2)
    fireEvent.click(allowedDefault)
    expect(editor.getSnapshot().draft?.roles[1]?.modelPolicy.routes).toEqual([{ provider: 'alpha', model: 'fast', reasoningEffort: 'high' }])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Beta / Accurate (Native default)' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'read_file — Read one file' })[1]!)
    expect(screen.queryAllByRole('checkbox', { name: /thaliris_task_close|thaliris_observe/ })).toEqual([])
    fireEvent.click(screen.getAllByRole('button', { name: en.duplicateRole })[1]!)
    roleIds = screen.getAllByLabelText(en.roleId) as HTMLInputElement[]
    expect(roleIds[2]!.value).toBe('custom-writer-copy')
    fireEvent.click(screen.getAllByRole('button', { name: en.duplicateRole })[1]!)
    roleIds = screen.getAllByLabelText(en.roleId) as HTMLInputElement[]
    expect(roleIds[2]!.value).toBe('custom-writer-copy-2')
    expect(roleIds[3]!.value).toBe('custom-writer-copy')
    fireEvent.click(screen.getAllByRole('button', { name: en.deleteRole })[2]!)
    fireEvent.click(screen.getAllByRole('button', { name: en.deleteRole })[0]!)
    expect(editor.getSnapshot().draft?.roles.map(item => item.id)).toEqual(['custom-writer', 'custom-writer-copy'])
    expect(editor.getSnapshot().draft?.roles[0]?.prompt).toBe('The entire user-written persona.')
    expect(editor.getSnapshot().draft?.roles[0]?.modelPolicy).toEqual({ mode: 'allowed', routes: [
      { provider: 'alpha', model: 'fast', reasoningEffort: 'high' }, { provider: 'beta', model: 'accurate' },
    ] })
    expect(editor.getSnapshot().draft?.roles[0]?.tools).toEqual(['read_file'])

    fireEvent.click(screen.getByRole('tab', { name: en.tabContext }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'workspace-1' } })
    fireEvent.click(screen.getByRole('button', { name: en.bindWorkspace }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: en.roleMemoryContext })[0]!)
    expect(editor.getSnapshot().draft?.workspaces).toEqual([{ workspaceId: 'workspace-1', root: 'C:/repo', enabled: true }])
    expect(editor.getSnapshot().draft?.roles[0]?.context.memory).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: en.tabMemory }))
    expect(screen.getByRole('heading', { name: `${en.roleMemory}: Custom writer (custom-writer)` })).toBeTruthy()
    expect(screen.getByRole('heading', { name: `${en.roleMemory}: Custom writer (custom-writer-copy)` })).toBeTruthy()
    fireEvent.change(screen.getByLabelText(en.memoryMode), { target: { value: 'manual' } })
    expect(editor.getSnapshot().draft?.memory.mode).toBe('manual')
    fireEvent.change(screen.getByLabelText(en.memoryMode), { target: { value: 'suggest-review' } })
    expect(editor.getSnapshot().draft?.memory.mode).toBe('suggest-review')
    fireEvent.change(screen.getByLabelText(en.memoryMode), { target: { value: 'auto' } })
    fireEvent.click(screen.getByRole('checkbox', { name: en.autoAuthorized }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Provider One \(provider-one\).*Enabled for Thaliris/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: `${en.controllerRead}: Provider One` }))
    fireEvent.click(screen.getByRole('checkbox', { name: `${en.controllerWrite}: Provider One` }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: `${en.roleRead}: Provider One` })[0]!)
    fireEvent.click(screen.getAllByRole('checkbox', { name: `${en.roleWrite}: Provider One` })[0]!)
    expect(editor.getSnapshot().draft?.memory).toEqual({
      mode: 'auto', autoAuthorized: true, providers: ['provider-one'],
      controllerRead: ['provider-one'], controllerWrite: ['provider-one'],
    })
    expect(editor.getSnapshot().draft?.roles[0]?.memory).toEqual({ read: ['provider-one'], write: ['provider-one'] })

    await act(async () => { await editor.save() })
    expect(backing.mutate).toHaveBeenCalledTimes(1)
    expect(backing.mutate.mock.calls[0]?.[1]).toBe(8)
    expect(backing.getSnapshot().value?.policy.roles).toHaveLength(2)
    expect(backing.getSnapshot().value?.policy.workspaces[0]?.workspaceId).toBe('workspace-1')
    expect(backing.getSnapshot().value?.policy.memory.autoAuthorized).toBe(true)
    expect(actions.save).not.toHaveBeenCalled()

    const restarted = new PolicyEditorController(backing.form)
    expect(restarted.getSnapshot().draft?.roles.map(item => item.id)).toEqual(['custom-writer', 'custom-writer-copy'])
    editor.edit('roles', [])
    await act(async () => { await editor.save() })
    const afterRestart = new PolicyEditorController(backing.form)
    expect(afterRestart.getSnapshot().draft?.roles).toEqual([])
    await Promise.all([editor.dispose(), restarted.dispose(), afterRestart.dispose()])
  })

  it('shows a conflict reload action that discards the draft and uses refreshed native Settings', async () => {
    const backing = createForm()
    const editor = new PolicyEditorController(backing.form)
    renderPage(editor)
    editor.edit('controllerPrompt', 'draft')
    const refreshed = policy()
    refreshed.controllerPrompt = 'Host refreshed guidance'
    backing.publish({ ...backing.getSnapshot(), value: { policy: refreshed }, revision: 9 })
    expect(editor.getSnapshot().conflict).toBe(true)
    expect(await editor.save()).toBe(false)
    expect(backing.mutate).not.toHaveBeenCalled()
    expect((screen.getByLabelText(en.controllerPrompt) as HTMLTextAreaElement).value).toBe('draft')
    expect(screen.getByText(en.conflict)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.discard }))
    expect(editor.getSnapshot().conflict).toBe(false)
    expect(editor.getSnapshot().draft?.controllerPrompt).toBe('Host refreshed guidance')
    expect((screen.getByLabelText(en.controllerPrompt) as HTMLTextAreaElement).value).toBe('Host refreshed guidance')
    await editor.dispose()
  })

  it('keeps memory-provider removal visible as editable native grants', async () => {
    const missing = policy()
    missing.memory = { mode: 'disabled', autoAuthorized: false, providers: ['gone'], controllerRead: ['gone'], controllerWrite: ['gone'] }
    const withMissingProvider = new PolicyEditorController(createForm(missing).form)
    renderPage(withMissingProvider)
    fireEvent.click(screen.getByRole('tab', { name: en.tabMemory }))
    expect(screen.getByText(`${en.providerMissing}: gone`)).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: `${en.controllerRead}: gone` })).toBeTruthy()
    await withMissingProvider.dispose()
  })

  it('shows a stale allowed model route as removable when it disappears from the native catalog', async () => {
    const stale = policy()
    stale.roles[0]!.modelPolicy = { mode: 'allowed', routes: [{ provider: 'retired', model: 'old-model', reasoningEffort: 'legacy' }] }
    const editor = new PolicyEditorController(createForm(stale).form)
    renderPage(editor)
    fireEvent.click(screen.getByRole('tab', { name: en.tabRoles }))
    const retired = screen.getByRole('checkbox', { name: /retired\/old-model/ }) as HTMLInputElement
    expect(retired.checked).toBe(true)
    fireEvent.click(retired)
    expect(editor.getSnapshot().draft?.roles[0]?.modelPolicy.routes).toEqual([])
    await editor.dispose()
  })

  it('shows only native root Sessions for diagnostics, exposes proven terminal facts, and sends proposal approval only on an explicit click', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const { actions, native } = renderPage(editor)
    fireEvent.click(screen.getByRole('tab', { name: en.tabDiagnostics }))
    const sessionSelect = screen.getByRole('combobox')
    expect(within(sessionSelect).getByRole('option', { name: /Root workspace/ })).toBeTruthy()
    expect(within(sessionSelect).queryByRole('option', { name: /Observed child/ })).toBeNull()
    fireEvent.change(sessionSelect, { target: { value: 'root-session' } })
    const taskInput = screen.getByRole('textbox', { name: en.selectTaskId })
    fireEvent.change(taskInput, { target: { value: 'task-1' } })
    fireEvent.click(screen.getByRole('button', { name: en.refreshDiagnostics }))
    fireEvent.change(taskInput, { target: { value: 'another-task' } })
    expect(screen.getByText(new RegExp(en.diagnosticsTaskChanged))).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.approveProposal })).toBeNull()
    fireEvent.change(taskInput, { target: { value: 'task-1' } })
    fireEvent.click(screen.getByRole('button', { name: en.openChildSession }))
    expect(actions.openSession).toHaveBeenCalledWith('child-session')
    expect(screen.getByText(/"action": "reconcile"/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.approveProposal }))
    expect(actions.approveMemory).toHaveBeenCalledWith('root-session', 'task-1', 'proposal-1')
    act(() => native.update(state => { state.approvalStatus = 'saving' }))
    expect((screen.getByRole('button', { name: en.approveProposal }) as HTMLButtonElement).disabled).toBe(true)
    act(() => native.update(state => { state.approvalStatus = 'error'; state.approvalError = 'provider-write-observed: receipt unavailable' }))
    expect(screen.getByText('provider-write-observed: receipt unavailable')).toBeTruthy()
    expect(screen.getByText(en.approvalUncertain)).toBeTruthy()
    expect(screen.getByText(en.reconcileGuide)).toBeTruthy()
    await editor.dispose()
  })

  it('keeps the same Task ID in different root Sessions separate and prevents read-only approval', async () => {
    const editor = new PolicyEditorController(createForm(policy(), false).form)
    const { actions, native } = renderPage(editor)
    act(() => native.update(state => {
      state.sessions = { ...sessions, ids: [...sessions.ids, 'second'], byId: {
        ...sessions.byId, second: { ...sessions.byId['root-session'], id: 'second' },
      } } as unknown as SessionListState
    }))
    fireEvent.click(screen.getByRole('tab', { name: en.tabDiagnostics }))
    const session = screen.getByLabelText(en.selectSession)
    const task = screen.getByLabelText(en.selectTaskId) as HTMLInputElement
    fireEvent.change(session, { target: { value: 'root-session' } })
    fireEvent.change(task, { target: { value: 'task-1' } })
    const approve = screen.getByRole('button', { name: en.approveProposal }) as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    fireEvent.click(approve)
    expect(actions.approveMemory).not.toHaveBeenCalled()
    fireEvent.change(session, { target: { value: 'second' } })
    expect(task.value).toBe('')
    fireEvent.change(task, { target: { value: 'task-1' } })
    expect(screen.queryByText(en.taskEvidence)).toBeNull()
    expect(screen.queryByText(en.proposalText)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.loadDiagnostics }))
    expect(actions.loadDiagnostics).toHaveBeenCalledWith('second', 'task-1')
    await editor.dispose()
  })

  it('renders a recorded approval receipt as evidence without creating a second proposal card', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const { native } = renderPage(editor)
    const withReceipt = structuredClone(diagnostics)
    withReceipt.task.state.pending_results.push(JSON.stringify({
      approval_id: 'approval-1', proposal_id: 'proposal-1', provider: 'provider-one', workspaceId: 'workspace-1',
      outcome: 'provider-write-observed', provenance: 'native-client-approval',
    }))
    act(() => native.update(state => { state.diagnostics = withReceipt }))
    fireEvent.click(screen.getByRole('tab', { name: en.tabDiagnostics }))
    fireEvent.change(screen.getByLabelText(en.selectSession), { target: { value: 'root-session' } })
    fireEvent.change(screen.getByRole('textbox', { name: en.selectTaskId }), { target: { value: 'task-1' } })
    expect(screen.getAllByText(en.proposalText)).toHaveLength(1)
    expect(screen.getByText(en.alreadyApproved)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.approveProposal })).toBeNull()
    const receiptCard = screen.getByText(en.approvalReceipts).closest('article')
    expect(receiptCard?.textContent).toContain('approval-1')
    await editor.dispose()
  })

  it('reads approval receipts from adapter dsh-memory-approval records', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const { native } = renderPage(editor)
    const withRecord = structuredClone(diagnostics) as any
    const receipt = { approval_id: 'approval-2', proposal_id: 'proposal-1', provider: 'provider-one', workspaceId: 'workspace-1', outcome: 'provider-write-observed', provenance: 'native-client-approval' }
    withRecord.task.state.records = [
      { id: 'forged', kind: 'dsh-memory-approval', producer: 'dsh:controller', revision: 3, text: JSON.stringify({ receipt: { ...receipt, approval_id: 'forged-approval' } }) },
      { id: 'dsh-memory-approval.r4', kind: 'dsh-memory-approval', producer: 'dsh:adapter', revision: 4, text: JSON.stringify({ receipt, proposal: null }) },
    ]
    act(() => native.update(state => { state.diagnostics = withRecord }))
    fireEvent.click(screen.getByRole('tab', { name: en.tabDiagnostics }))
    fireEvent.change(screen.getByLabelText(en.selectSession), { target: { value: 'root-session' } })
    fireEvent.change(screen.getByRole('textbox', { name: en.selectTaskId }), { target: { value: 'task-1' } })
    expect(screen.getByText(en.alreadyApproved)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.approveProposal })).toBeNull()
    const receiptCard = screen.getByText(en.approvalReceipts).closest('article')
    expect(receiptCard?.textContent).toContain('approval-2')
    expect(receiptCard?.textContent).not.toContain('forged-approval')
    await editor.dispose()
  })

  it('renders unavailable and process-local forms as read-only', () => {
    const editor = new PolicyEditorController(createForm(policy(), false).form)
    renderPage(editor)
    expect(screen.getByText(en.readOnly)).toBeTruthy()
    expect(screen.getByLabelText(en.controllerPrompt).matches(':disabled')).toBe(true)
    expect((screen.getByRole('button', { name: en.save }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('renders the first-run setup status, recovery text and only explicit prepare/re-check actions', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const failed = setupState(failedSetup())
    const { actions } = renderPage(editor, createSnapshotStore(nativeState()), failed)

    expect(screen.getByText(en.stateFailed)).toBeTruthy()
    expect(screen.queryByText(en.setupFirstUse)).toBeNull()
    expect(screen.getByText(en.setupDetails).closest('details')?.open).toBe(false)
    expect(screen.getByText(en.setupOverridesTitle).closest('details')?.open).toBe(false)
    expect(screen.getByText('THALIRIS_PYTHON_NOT_FOUND')).toBeTruthy()
    expect(screen.getByText(/Install CPython 3\.11 or newer/)).toBeTruthy()
    expect(screen.getByText(/no interpreter was found/)).toBeTruthy()
    expect(screen.getByText(/0\.5\.2 @ abcdef123456/)).toBeTruthy()
    expect(screen.getByText('C:/Users/test/.thaliris/dsh')).toBeTruthy()
    expect(actions.prepareRuntime).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: en.setupRetry }))
    expect(actions.prepareRuntime).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.setupRecheck }))
    expect(actions.recheckRuntime).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.setupRefresh }))
    expect(actions.loadSetup).toHaveBeenCalledTimes(1)

    act(() => failed.update(state => { state.action = 'preparing' }))
    const preparing = screen.getByRole('button', { name: en.setupPreparing }) as HTMLButtonElement
    expect(preparing.disabled).toBe(true)
    expect((screen.getByRole('button', { name: en.setupRecheck }) as HTMLButtonElement).disabled).toBe(true)
    await editor.dispose()
  })

  it('saves optional runtime path overrides with revision CAS, validates absolute paths and unsets cleared fields', async () => {
    const backing = createForm()
    const editor = new PolicyEditorController(backing.form)
    renderPage(editor)

    fireEvent.click(screen.getByText(en.setupOverridesTitle))
    fireEvent.change(screen.getByLabelText(en.setupPythonOverride), { target: { value: 'C:/python/python.exe' } })
    expect(screen.getByText(en.setupPending)).toBeTruthy()
    expect((screen.getByRole('button', { name: en.setupRecheck }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(en.setupAuthorityOverride), { target: { value: 'C:/thaliris' } })
    expect(editor.getSnapshot().dirtyRuntimeFields).toEqual(['pythonExecutable', 'authorityDirectory'])
    expect(editor.getSnapshot().dirty).toBe(true)
    await act(async () => { await editor.save() })
    expect(backing.mutate).toHaveBeenCalledTimes(1)
    expect(backing.mutate.mock.calls[0]?.[0]).toEqual([
      { op: 'set', path: ['pythonExecutable'], value: 'C:/python/python.exe' },
      { op: 'set', path: ['authorityDirectory'], value: 'C:/thaliris' },
    ])
    expect(backing.mutate.mock.calls[0]?.[1]).toBe(8)
    expect(backing.getSnapshot().value?.pythonExecutable).toBe('C:/python/python.exe')

    fireEvent.change(screen.getByLabelText(en.setupCoreOverride), { target: { value: 'relative/core' } })
    expect(screen.getByText(en.setupInvalidLocation)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en.tabRoles }))
    expect(screen.getByText(en.setupInvalidTab)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en.tabGeneral }))
    expect(screen.getByText(en.setupOverridesTitle).closest('details')?.open).toBe(true)
    expect(await editor.save()).toBe(false)
    expect(backing.mutate).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByLabelText(en.setupCoreOverride), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText(en.setupPythonOverride), { target: { value: '' } })
    await act(async () => { await editor.save() })
    const ops = backing.mutate.mock.calls[1]?.[0] as { op: string; path: string[] }[]
    expect(ops).toHaveLength(2)
    expect(ops).toEqual(expect.arrayContaining([
      { op: 'unset', path: ['corePath'] }, { op: 'unset', path: ['pythonExecutable'] },
    ]))
    expect(backing.getSnapshot().value?.pythonExecutable).toBeUndefined()
    await editor.dispose()
  })

  it('shows native preset health and the new-Session default, writes only on click and warns about a dangling default', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const mode = modeState({
      status: 'ready', registryAvailable: true, writable: true, nativeDefault: 'standard',
      presets: [{ id: 'standard', isDefault: true }, { id: 'thaliris', name: 'Thaliris', isDefault: false }],
    })
    const { actions } = renderPage(editor, createSnapshotStore(nativeState()), setupState(), mode)

    expect(screen.getByText(en.modeHealthy)).toBeTruthy()
    expect(screen.getByText(en.modeIsOtherDefault)).toBeTruthy()
    expect(screen.getAllByText('standard').length).toBeGreaterThan(0)
    expect(actions.setThalirisDefault).not.toHaveBeenCalled()
    expect(actions.restoreNativeDefault).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.modeSetDefault }))
    expect(actions.setThalirisDefault).toHaveBeenCalledTimes(1)

    act(() => mode.update(state => {
      state.selectedDefault = 'thaliris'
      state.presets = [{ id: 'standard' }, { id: 'thaliris', name: 'Thaliris', isDefault: true }]
    }))
    expect(screen.getByText(en.modeIsDefault)).toBeTruthy()
    expect(screen.getByText(en.modeDanglingWarning)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.modeRestoreDefault }))
    expect(actions.restoreNativeDefault).toHaveBeenCalledTimes(1)

    act(() => mode.update(state => {
      state.selectedDefault = 'removed-preset'
      state.presets = [{ id: 'standard' }, { id: 'thaliris', name: 'Thaliris' }]
    }))
    expect(screen.getByText(en.modeNoDefault)).toBeTruthy()
    expect(screen.getByText(en.modeDanglingResolve)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.modeRestoreDefault }))
    expect(actions.restoreNativeDefault).toHaveBeenCalledTimes(2)
    await editor.dispose()
  })

  it('shows the reported first-use auto-binding and binds the most recent native Workspace only on click', async () => {
    const editor = new PolicyEditorController(createForm().form)
    const setup = setupState({
      status: 'ready',
      setup: {
        ...failedSetup().setup!, state: 'ready', verified: true, code: null, recovery: null, detail: null, step: 'ready',
        workspaceAutoBind: { workspaceId: 'workspace-1', root: 'C:/repo', enabled: true, at: '2026-10-25T12:00:00.000Z' },
      },
    })
    const native = createSnapshotStore(nativeState())
    act(() => native.update(state => {
      state.workspaces = {
        ...workspaces,
        items: [{ workspaceId: 'workspace-2', path: 'C:/next', title: 'Next', sessionIds: ['root-session'], createdAt: '2026-10-20T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z' }],
      }
      state.sessions = {
        ...sessions,
        byId: { ...sessions.byId, 'root-session': { ...sessions.byId['root-session']!, updatedAt: 1_760_000_000_000 } },
      }
    }))
    renderPage(editor, native, setup)
    fireEvent.click(screen.getByRole('tab', { name: en.tabContext }))

    expect(screen.getByText(en.workspaceAutoBoundTitle)).toBeTruthy()
    expect(screen.getByText(`${en.workspaceAutoBindAt}: 2026-10-25T12:00:00.000Z`)).toBeTruthy()
    expect(screen.getByText(en.workspaceAutoBindStale)).toBeTruthy()
    expect(editor.getSnapshot().dirty).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: en.workspaceBindRecent }))
    expect(editor.getSnapshot().draft?.workspaces).toEqual([{ workspaceId: 'workspace-2', root: 'C:/next', enabled: true }])
    expect(editor.getSnapshot().dirty).toBe(true)
    await editor.dispose()
  })

  it('never includes another pending change in a permission recommendation write', async () => {
    const backing = createForm()
    const editor = new PolicyEditorController(backing.form)
    const templates = [{ ...role('implementer'), tools: ['read'] }]
    renderPage(editor, createSnapshotStore({ ...nativeState(), templates } as NativeProjectionState))
    fireEvent.change(screen.getByLabelText(en.controllerPrompt), { target: { value: 'unsaved' } })
    expect(screen.getByText(en.recommendedPending)).toBeTruthy()
    expect((screen.getByRole('button', { name: en.recommendedApply }) as HTMLButtonElement).disabled).toBe(true)
    expect(await editor.applyRecommended(templates)).toBe(false)
    expect(backing.mutate).not.toHaveBeenCalled()
    expect(editor.getSnapshot().draft?.controllerPrompt).toBe('unsaved')
    expect(editor.getSnapshot().draft?.roles[0]?.tools).toEqual([])
    await editor.dispose()
  })

  it('lists enabled roles with empty grants and applies the shipped recommendation only on click', async () => {
    const backing = createForm()
    const editor = new PolicyEditorController(backing.form)
    const native = createSnapshotStore(nativeState())
    act(() => native.update(state => {
      state.templates = [{ ...role('implementer'), tools: ['read', 'bash'] }]
    }))
    renderPage(editor, native)

    expect(backing.mutate).not.toHaveBeenCalled()
    expect(screen.getByText(en.recommendedTools)).toBeTruthy()
    const card = screen.getByText(en.recommendedTools).closest('article')!
    expect(within(card).getByText('bash')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.recommendedApply }))
    await act(async () => { await Promise.resolve() })
    expect(backing.mutate).toHaveBeenCalledTimes(1)
    expect(backing.mutate.mock.calls[0]?.[0]).toEqual([
      { op: 'set', path: ['policy', 'roles'], value: [{ ...editor.getSnapshot().draft!.roles[0], tools: ['read', 'bash'] }] },
    ])
    expect(backing.getSnapshot().value?.policy.roles[0]?.tools).toEqual(['read', 'bash'])
    expect(screen.getByText(en.recommendedNone)).toBeTruthy()
    await editor.dispose()
  })
})

describe('Thaliris setup and mode controllers', () => {
  const baseStatus = {
    state: 'unconfigured', verified: false, code: 'THALIRIS_NOT_CONFIGURED', recovery: 'Open Settings',
    detail: null, step: null, attempt: 0, elapsed_ms: null, progress: null, configured: false,
    manual_override: false, authorityDirectory: 'C:/auth', runtime: null,
    pin: { version: '0.5.2', commit: 'abc', stateSchemaVersion: 7 },
  }

  it('keeps one slow progress read in flight and ignores a late reply after completion', async () => {
    vi.useFakeTimers()
    const slow = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const action = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const setupStatus = vi.fn(() => slow.promise)
    const prepareRuntime = vi.fn(() => action.promise)
    const controller = new SetupController({ get: () => ({ setupStatus, prepareRuntime }) } as never)
    try {
      const ready = controller.prepare()
      await vi.advanceTimersByTimeAsync(8000)
      expect(setupStatus).toHaveBeenCalledTimes(1)
      expect(await controller.prepare()).toBe(false)
      expect(prepareRuntime).toHaveBeenCalledTimes(1)
      action.resolve({ ok: true, value: { state: 'ready', verified: true } })
      expect(await ready).toBe(true)
      slow.resolve({ ok: true, value: baseStatus })
      await vi.advanceTimersByTimeAsync(1600)
      expect(controller.getSnapshot().setup?.verified).toBe(true)
      expect(setupStatus).toHaveBeenCalledTimes(1)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })

  it('ignores global refresh during recheck, including a late failed read', async () => {
    const slow = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const action = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const setupStatus = vi.fn(() => slow.promise)
    const controller = new SetupController({ get: () => ({ setupStatus, recheckRuntime: () => action.promise }) } as never)
    const ready = controller.recheck()
    const refresh = controller.load()
    action.resolve({ ok: true, value: { state: 'ready', verified: true } })
    await ready
    slow.resolve({ ok: false, value: null })
    await refresh
    expect(controller.getSnapshot().status).toBe('ready')
    expect(controller.getSnapshot().setup?.verified).toBe(true)
    expect(setupStatus).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('shares repeated refreshes and keeps a newer path save ahead of older reads', async () => {
    const slow = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const setupStatus = vi.fn(() => slow.promise)
    const controller = new SetupController({ get: () => ({ setupStatus }) } as never)
    const initial = controller.load()
    const repeated = controller.load()
    setupStatus.mockResolvedValueOnce({ ok: true, value: { state: 'ready', verified: true } })
    await controller.load(true)
    slow.resolve({ ok: true, value: baseStatus })
    await Promise.all([initial, repeated])
    expect(controller.getSnapshot().setup?.verified).toBe(true)
    expect(setupStatus).toHaveBeenCalledTimes(2)
    controller.dispose()
  })


  it('reads saved paths once after the old action settles without repeating it', async () => {
    const action = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const setupStatus = vi.fn(async () => ({ ok: true, value: baseStatus }))
    const prepareRuntime = vi.fn(() => action.promise)
    const controller = new SetupController({ get: () => ({ setupStatus, prepareRuntime }) } as never)
    const pending = controller.prepare()
    await controller.load(true)
    await controller.load(true)
    expect(setupStatus).not.toHaveBeenCalled()
    action.resolve({ ok: true, value: { state: 'ready', verified: true } })
    expect(await pending).toBe(false)
    expect(controller.getSnapshot().setup?.state).toBe('unconfigured')
    expect(setupStatus).toHaveBeenCalledTimes(1)
    expect(prepareRuntime).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('resumes progress after a transient failure and stops on disposal', async () => {
    vi.useFakeTimers()
    const action = Promise.withResolvers<{ ok: boolean; value: unknown }>()
    const setupStatus = vi.fn(async () => ({ ok: true, value: { state: 'verifying' } }))
      .mockRejectedValueOnce(new Error('offline'))
    const controller = new SetupController({ get: () => ({ setupStatus, recheckRuntime: () => action.promise }) } as never)
    try {
      const pending = controller.recheck()
      await vi.advanceTimersByTimeAsync(1600)
      expect(controller.getSnapshot().setup?.state).toBe('verifying')
      expect(controller.getSnapshot().actionError).toBeUndefined()
      controller.dispose()
      const before = controller.getSnapshot()
      action.resolve({ ok: true, value: { state: 'ready', verified: true } })
      await pending
      await vi.advanceTimersByTimeAsync(2400)
      expect(controller.getSnapshot()).toBe(before)
      expect(setupStatus).toHaveBeenCalledTimes(2)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })


  it('reads setup status without provisioning, reports the auto-bound row and runs explicit actions', async () => {
    const setupStatus = vi.fn(async () => ({ ok: true, value: {
      ...baseStatus, workspaceAutoBind: { workspaceId: 'workspace-1', root: 'C:/repo', enabled: true, at: '2026-10-25T00:00:00.000Z' },
    } }))
    const prepareRuntime = vi.fn(async () => ({ ok: true, value: {
      ...baseStatus, state: 'ready', verified: true, code: null, recovery: null, step: 'ready',
      ok: true, already: false, provisioned: true, runtime: { pythonExecutable: 'C:/runtime/python.exe', corePath: 'C:/runtime/site-packages' },
    } }))
    const recheckRuntime = vi.fn(async () => ({ ok: true, value: { ...baseStatus, state: 'ready', verified: true, code: null, recovery: null, step: 'ready' } }))
    const controller = new SetupController({
      get: (name: string) => name === 'remote.thaliris' ? { setupStatus, prepareRuntime, recheckRuntime } : undefined,
    } as never)

    await controller.load()
    expect(prepareRuntime).not.toHaveBeenCalled()
    expect(recheckRuntime).not.toHaveBeenCalled()
    expect(controller.getSnapshot().status).toBe('ready')
    expect(controller.getSnapshot().setup?.workspaceAutoBind).toEqual({
      workspaceId: 'workspace-1', root: 'C:/repo', enabled: true, at: '2026-10-25T00:00:00.000Z',
    })

    expect(await controller.prepare()).toBe(true)
    expect(prepareRuntime).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().setup?.state).toBe('ready')
    expect(controller.getSnapshot().setup?.runtime?.pythonExecutable).toBe('C:/runtime/python.exe')
    expect(controller.getSnapshot().action).toBe('idle')

    expect(await controller.recheck()).toBe(true)
    expect(recheckRuntime).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('reports a transport failure from an explicit action without losing the last status', async () => {
    const setupStatus = vi.fn(async () => ({ ok: true, value: baseStatus }))
    const prepareRuntime = vi.fn(async () => { throw new Error('gateway/invocation-unavailable') })
    const controller = new SetupController({
      get: (name: string) => name === 'remote.thaliris' ? { setupStatus, prepareRuntime, recheckRuntime: setupStatus } : undefined,
    } as never)

    await controller.load()
    expect(await controller.prepare()).toBe(false)
    expect(controller.getSnapshot().action).toBe('idle')
    expect(controller.getSnapshot().actionError).toContain('gateway/invocation-unavailable')
    expect(controller.getSnapshot().setup?.state).toBe('unconfigured')
    await controller.load()
    expect(controller.getSnapshot().actionError).toBeUndefined()
    controller.dispose()
  })

  it('writes the native preset default with revision CAS, restores the recorded default and never writes on load', async () => {
    const registry = createRegistryForm()
    const update = vi.fn(async (_namespace: string, patch: Record<string, unknown>) => {
      const current = registry.getSnapshot()
      registry.publish({ ...current, value: { ...current.value, ...patch }, revision: current.revision! + 1 })
      return { ok: true, value: {} }
    })
    const list = vi.fn(async () => ({ ok: true, value: { presets: [
      { id: 'standard', isDefault: true }, { id: 'thaliris', name: 'Thaliris', isDefault: false },
    ] } }))
    const controller = new ModeController({
      configForms: { get: () => registry.form },
      get: (name: string) => name === 'remote.agentPresets' ? { list }
        : name === 'remote.settings' ? { update }
          : name === 'remote' ? { $on: () => () => {} } : undefined,
      on: () => () => {},
    } as never)

    await controller.load()
    expect(update).not.toHaveBeenCalled()
    expect(controller.getSnapshot().presets).toHaveLength(2)
    expect(controller.getSnapshot().nativeDefault).toBe('standard')
    expect(thalirisHealthy(controller.getSnapshot())).toBe(true)
    expect(isThalirisDefault(controller.getSnapshot())).toBe(false)
    expect(danglingDefault(controller.getSnapshot())).toBe(false)

    expect(await controller.setThalirisDefault()).toBe(true)
    expect(update).toHaveBeenCalledWith('agent-preset-registry', { selectedDefault: 'thaliris' }, 7)
    expect(registry.getSnapshot().value?.selectedDefault).toBe('thaliris')

    expect(await controller.restoreNativeDefault()).toBe(true)
    expect(update).toHaveBeenLastCalledWith('agent-preset-registry', { selectedDefault: 'standard' }, 8)
    controller.dispose()
  })

  it('treats a missing native preset registry as unavailable and never writes', async () => {
    const update = vi.fn(async () => ({ ok: true, value: {} }))
    const controller = new ModeController({
      configForms: { get: () => createRegistryForm().form },
      get: (name: string) => name === 'remote.settings' ? { update }
        : name === 'remote' ? { $on: () => () => {} } : undefined,
      on: () => () => {},
    } as never)
    await controller.load()
    expect(controller.getSnapshot().status).toBe('unavailable')
    expect(await controller.setThalirisDefault()).toBe(false)
    expect(update).not.toHaveBeenCalled()
    controller.dispose()
  })
})

interface MountOptions {
  /** Override the page-namespace watch; the default registers immediately. */
  whileServed?: (namespaces: readonly string[], register: () => () => void) => () => void
}

/** Mount the real client plugin over the real Gateway and primitives with fixture RPC answers. */
async function mountSharedClient(options: MountOptions = {}) {
  const { apply, inject } = await import('../client/index.tsx')
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const removeRoot = slots.register({
    name: 'root', children: { 'plugins.item': { kind: 'list', scope: 'root' } },
  } as never, () => null)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  const backing = createForm()
  const configForms = {
    get: () => backing.form,
    whileServed(namespaces: readonly string[], register: () => () => void) {
      return options.whileServed === undefined ? register() : options.whileServed(namespaces, register)
    },
  }
  const emptySessions = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
  const emptyWorkspaces = { ...workspaces, items: [] }
  const source = <T,>(initial: T) => ({ getSnapshot: () => initial, subscribe: () => () => {} })
  // Use the real Gateway namespace services: a plain remote.thaliris object
  // bypasses Cordis dependency tracing and hid the production injection bug.
  const call = vi.fn(async (_path: string, endpoint: string) => {
    const values: Record<string, unknown> = {
      'session/modelCatalog': modelCatalog,
      'thaliris/templates': [role('reviewer')],
      'thaliris/providers': [{ id: 'local', name: 'Local' }],
      'thaliris/toolCatalog': [{ name: 'read_file', description: 'Read one file' }],
      'thaliris/diagnostics': diagnostics,
      'thaliris/approveMemory': { approval_id: 'approval-1' },
      'thaliris/setupStatus': {
        state: 'ready', verified: true, code: null, recovery: null, detail: null, step: 'ready',
        attempt: 0, elapsed_ms: 12, progress: null, configured: false, manual_override: false,
        authorityDirectory: 'C:/authority',
        runtime: { pythonExecutable: 'C:/runtime/python.exe', corePath: 'C:/runtime/site-packages', version: '0.5.2' },
        pin: { version: '0.5.2', commit: 'abc', stateSchemaVersion: 7 }, workspaceAutoBind: null,
      },
    }
    if (!(endpoint in values)) throw new Error(`Unexpected endpoint: ${endpoint}`)
    return { ok: true, value: values[endpoint] }
  })
  // A UI client answers forwarded interactions, which is what enables remote events
  // ($on). The fixture socket never opens (RPC calls go through `call`) and reports
  // its close so Gateway teardown settles.
  const idleSocket = () => {
    const closers = new Set<(event: object) => void>()
    const socket = { readyState: 0, send: () => {},
      close: () => { if (socket.readyState === 3) return; socket.readyState = 3; for (const listener of [...closers]) listener({}) },
      addEventListener: (event: string, listener: (event: object) => void) => { if (event === 'close') closers.add(listener) },
      removeEventListener: (event: string, listener: (event: object) => void) => { if (event === 'close') closers.delete(listener) } }
    return socket
  }
  const idleStore = { getSnapshot: () => undefined, subscribe: () => () => {} }
  ctx.provide('connection', {
    interactions: 'answer', openWebSocket: idleSocket, isLoopback: true, generation: idleStore, state: idleStore, reconnect: () => {},
    rpc: { call }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
  })
  await ctx.plugin(TypertRegistry)
  const gateway = ctx.plugin(Gateway)
  await gateway
  const unmountSession = await ctx.remote.$mount({ package: '@fixture/session', descriptors: [{
    ...remoteContribution.descriptors[0], id: '@fixture/session#session/modelCatalog',
    service: 'sessionController', namespace: 'session', method: 'modelCatalog',
  }] })
  ctx.provide('locale', locale)
  ctx.provide('configForms', configForms)
  ctx.provide('sessions', { list: source(emptySessions), using: vi.fn(async (_id, _options, callback) => callback()) })
  ctx.provide('workspaces', { list: source(emptyWorkspaces) })
  ctx.provide('uiWorkspace', { openSession: vi.fn() })
  ctx.provide('pluginNavigation', { openBundle: vi.fn() })
  const plugin = ctx.plugin({ inject, apply })
  await plugin.await()
  return {
    ctx, slots, call, backing, plugin, gateway, unmountSession, removeRoot,
    entry: () => slots.entries('plugins.item')[0],
    dispose: async () => {
      await plugin.dispose()
      await unmountSession()
      await gateway.dispose()
      removeRoot()
    },
  }
}

describe('shared client lifecycle', () => {
  it('mounts while native settings are served and removes the slot and native Gateway contribution on unload', async () => {
    const client = await mountSharedClient()
    await waitFor(() => expect(client.slots.entries('plugins.item')).toHaveLength(1))
    const entry = client.entry()!
    expect(entry.options).toMatchObject({ id: 'thaliris', order: 40 })
    const face = entry.inject!() as ThalirisPageFace
    await waitFor(() => {
      expect(face.hooks.native.getSnapshot()).toMatchObject({
        modelStatus: 'ready', modelCatalog, templateStatus: 'ready', templates: [role('reviewer')],
        providerStatus: 'ready', providers: [{ id: 'local', name: 'Local' }],
        toolStatus: 'ready', tools: [{ name: 'read_file', description: 'Read one file' }],
      })
    })
    await waitFor(() => {
      expect(face.hooks.setup.getSnapshot()).toMatchObject({
        status: 'ready', setup: { state: 'ready', verified: true, authorityDirectory: 'C:/authority' },
      })
    })
    expect(face.hooks.mode.getSnapshot().status).toBe('unavailable')
    face.loadDiagnostics('root-session', 'task-1')
    await waitFor(() => expect(face.hooks.native.getSnapshot()).toMatchObject({ diagnosticStatus: 'ready', diagnostics }))
    face.approveMemory('root-session', 'task-1', 'proposal-1')
    await waitFor(() => expect(face.hooks.native.getSnapshot()).toMatchObject({ approvalStatus: 'ready', approvalReceipt: { approval_id: 'approval-1' } }))
    expect(client.call).toHaveBeenCalledWith('/api', 'thaliris/diagnostics', { args: { sessionId: 'root-session', taskId: 'task-1' } }, expect.any(AbortSignal))
    expect(client.call).toHaveBeenCalledWith('/api', 'thaliris/approveMemory', { args: { sessionId: 'root-session', taskId: 'task-1', proposalId: 'proposal-1' } }, expect.any(AbortSignal))
    expect(client.call).toHaveBeenCalledWith('/api', 'thaliris/setupStatus', { args: {} }, expect.any(AbortSignal))
    expect(typeof entry.options.label === 'function' ? entry.options.label() : entry.options.label).toBe('Thaliris')
    await client.plugin.dispose()
    expect(client.slots.entries('plugins.item')).toHaveLength(0)
    expect(client.ctx.get('remote.thaliris')).toBeUndefined()
    await client.unmountSession()
    await client.gateway.dispose()
    client.removeRoot()
  })

  it('does not render the page when the Thaliris settings namespace is absent', async () => {
    const client = await mountSharedClient({ whileServed: () => () => {} })
    expect(client.slots.entries('plugins.item')).toHaveLength(0)
    expect(client.ctx.get('remote.thaliris')).toBeDefined()
    await client.dispose()
  })
})
