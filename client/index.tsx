import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from './remote-types.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RoleRecord } from '../remote'
import type { ThalirisSettings } from './policy-controller.ts'
import { remoteContribution } from '../remote.mjs'
import { PolicyEditorController } from './policy-controller.ts'
import { NativeProjectionController } from './native-controller.ts'
import { SetupController } from './setup-controller.ts'
import { ModeController } from './mode-controller.ts'
import { ThalirisPage, type ThalirisPageFace } from './ThalirisPage.tsx'
import { en, NS, zh, type LocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shared Web/Desktop Thaliris product settings page. */
    'settings.thaliris': LocaleKey
  }
}

export const inject = [
  'slots', 'locale', 'remote', 'remote.session', 'sessions', 'workspaces', 'uiWorkspace',
  'pluginNavigation', 'configForms',
]

/** Mount the same product page in the shared Web client used by Desktop. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'thaliris-client: dictionaries')
  ctx.effect(() => ctx.remote.$mount(remoteContribution), 'thaliris-client: native Gateway contribution')
  // The mount creates a traced Cordis service. Consume it from a dependent
  // fiber; requiring it in this mounting fiber would deadlock initialization.
  ctx.inject(['remote.thaliris'], mountPage)
}

function mountPage(ctx: Context): void {
  const policy = new PolicyEditorController(ctx.configForms.get<ThalirisSettings>('thaliris'))
  const native = new NativeProjectionController(ctx)
  const setup = new SetupController(ctx)
  const mode = new ModeController(ctx)
  const face: ThalirisPageFace = {
    hooks: { policy: policy.store, native: native.store, setup: setup.store, mode: mode.store },
    edit: policy.edit.bind(policy),
    editRuntime: policy.editRuntime.bind(policy),
    save: () => {
      const pathsChanged = policy.getSnapshot().dirtyRuntimeFields.length > 0
      void policy.save().then(saved => { if (saved && pathsChanged) void setup.load(true) })
    },
    discard: () => policy.discard(),
    refresh: () => { void native.refresh(); void setup.load(); void mode.load() },
    loadDiagnostics: (sessionId, taskId) => { void native.loadDiagnostics(sessionId, taskId) },
    approveMemory: (sessionId, taskId, proposalId) => { void native.approveMemory(sessionId, taskId, proposalId) },
    loadSetup: () => { void setup.load() },
    prepareRuntime: () => { void setup.prepare() },
    recheckRuntime: () => { void setup.recheck() },
    setThalirisDefault: () => { void mode.setThalirisDefault() },
    restoreNativeDefault: () => { void mode.restoreNativeDefault() },
    applyRecommended: (templates: readonly RoleRecord[]) => { void policy.applyRecommended(templates) },
    openPlugin: packageName => ctx.pluginNavigation.openBundle(packageName),
    openSession: sessionId => ctx.uiWorkspace.openSession(sessionId as SessionId),
  }
  ctx.effect(() => async () => {
    await Promise.all([policy.dispose(), native.dispose(), mode.dispose()])
    setup.dispose()
  }, 'thaliris-client: native projection subscriptions')
  void native.refresh()
  void setup.load()
  void mode.load()
  // The roster namespace may mount after this page; reload it once it appears.
  ctx.inject(['remote.agentPresets'], () => { void mode.load() })
  ctx.effect(() => ctx.configForms.whileServed(['thaliris'], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: 'thaliris',
    order: 40,
    label: () => ctx.locale.bind(NS)('pluginTitle'),
    locale: NS,
    inject: () => face,
  }, ThalirisPage))), 'thaliris-client: shared settings page')
}
