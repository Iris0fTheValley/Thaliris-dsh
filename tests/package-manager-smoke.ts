import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { boot, createRuntimeResolution, initProfile, PluginPackages, readProfilePatches, readProfileManifest, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Hmr from '@deepseek-ai/dsh-hmr'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'

const packDirectory = process.env.THALIRIS_PACK_DIR!
const temporaryRoot = process.env.THALIRIS_TEST_TMP_ROOT!
const pythonExecutable = process.env.THALIRIS_TEST_PYTHON!
const corePath = process.env.THALIRIS_TEST_CORE_PATH!
assert.ok(temporaryRoot, 'THALIRIS_TEST_TMP_ROOT must keep package smoke files in the task-owned work directory')
assert.ok(pythonExecutable && existsSync(pythonExecutable), 'THALIRIS_TEST_PYTHON must name the isolated runtime Python')
assert.ok(corePath && existsSync(join(corePath, '__init__.py')), 'THALIRIS_TEST_CORE_PATH must name the installed Core wheel package')
const pythonCore = execFileSync(pythonExecutable, ['-I', '-c', 'import sys, thaliris; print(f"{sys.version_info.major}.{sys.version_info.minor}|{thaliris.__file__}")'], { encoding: 'utf8' }).trim()
const separator = pythonCore.indexOf('|')
const [pythonMajor, pythonMinor] = pythonCore.slice(0, separator).split('.').map(Number)
assert.ok(separator > 0 && (pythonMajor > 3 || pythonMajor === 3 && pythonMinor >= 11), 'installed Core wheel smoke requires Python 3.11 or newer')
assert.equal(resolve(pythonCore.slice(separator + 1)), resolve(corePath, '__init__.py'), 'runtime Python must import the installed Core wheel, not the source checkout')
// Regression: an ordinary POSIX venv's bin/python is a symlink to the base
// interpreter, which cannot see the venv's site-packages. The plugin must launch
// the bridge through the configured venv path, not the resolved base interpreter.
if (process.platform === 'win32') {
  console.log('SKIP symlinked-venv precondition: Windows venvs copy python.exe, so there is no symlink to resolve')
} else {
  assert.ok(lstatSync(pythonExecutable).isSymbolicLink(), 'THALIRIS_TEST_PYTHON must be an ordinary (symlinked) venv interpreter, not a --copies venv')
  const baseImport = spawnSync(realpathSync(pythonExecutable), ['-I', '-c', 'import thaliris'], { encoding: 'utf8' })
  assert.notEqual(baseImport.status, 0, 'the resolved base interpreter must not import Core, or this smoke cannot detect a lost venv')
}

mkdirSync(temporaryRoot, { recursive: true })
const home = mkdtempSync(join(temporaryRoot, 'thaliris-local-bundle-profile-'))
const profileDirectory = join(home, 'profiles', 'product')
const packSource = join(home, 'packages')
const anchor = join(home, 'package.json')
const workspaceRoot = join(home, 'workspace')
const authorityDirectory = join(home, 'authority')
const workspace = { id: 'native-workspace-smoke', path: workspaceRoot }
const tools = new Map<string, any>()
let rootAgent: any
mkdirSync(packSource, { recursive: true })
mkdirSync(workspaceRoot, { recursive: true })
mkdirSync(authorityDirectory, { recursive: true })
execFileSync('git', ['init', '-q', workspaceRoot])
writeFileSync(anchor, JSON.stringify({ name: 'thaliris-isolated-installation', private: true, dependencies: {} }, null, 2))
// The installed package resolves its DSH peer modules from the host installation in a real
// profile; this fixture profile has no host packages, so expose the version-matched ones the
// plugin imports (schemastery/dsh-tools/dsh-typert-protocol) one level above the profile.
// Resolve each package from a host consumer instead of assuming a hoisted layout: CI installs
// DSH with pnpm's isolated linker, where only consumer-scoped links exist.
const sourceRoot = process.env.DSH_SOURCE!
const { createRequire } = await import('node:module')
const { dirname } = await import('node:path')
const hostPackageDirectory = (name: string): string => {
  // Workspace/vendor locations are stable across linkers; prefer them over consumer resolution.
  const direct: Record<string, string> = {
    '@deepseek-ai/cordis': 'vendor/cordis',
    '@deepseek-ai/cordis-plugin-include': 'vendor/include',
    '@deepseek-ai/schemastery': 'vendor/schemastery',
    '@deepseek-ai/dsh-mcp-client': 'packages/mcp/mcp-client',
    '@deepseek-ai/dsh-tools': 'packages/core/tools',
    '@deepseek-ai/dsh-typert-protocol': 'packages/typert/protocol',
    '@deepseek-ai/dsh-storage-domain': 'packages/storage/storage-domain',
  }
  const directDirectory = direct[name]
  if (directDirectory !== undefined && existsSync(join(sourceRoot, directDirectory, 'package.json'))) return resolve(sourceRoot, directDirectory)
  const bases = [
    resolve(sourceRoot, 'package.json'),
    resolve(sourceRoot, 'packages/core/tools/package.json'),
    resolve(sourceRoot, 'packages/api/gateway/package.json'),
    resolve(sourceRoot, 'packages/boot/app-boot/package.json'),
    resolve(sourceRoot, 'packages/preset/agent-preset-registry/package.json'),
  ]
  for (const base of bases) {
    try { return dirname(createRequire(base).resolve(`${name}/package.json`)) } catch { /* try the next consumer */ }
  }
  throw new Error(`cannot resolve host package ${name} from the DSH source checkout`)
}
mkdirSync(join(home, 'node_modules', '@deepseek-ai'), { recursive: true })
for (const dependency of ['cordis', 'cordis-plugin-include', 'schemastery', 'dsh-mcp-client', 'dsh-tools', 'dsh-typert-protocol', 'dsh-storage-domain']) {
  symlinkSync(hostPackageDirectory(`@deepseek-ai/${dependency}`), join(home, 'node_modules', '@deepseek-ai', dependency), 'junction')
}
mkdirSync(profileDirectory, { recursive: true })
writeFileSync(join(profileDirectory, '.npmrc'), 'auto-install-peers=false\noffline=true\n')
initProfile(profileDirectory, ['core'])
// The fixture bundle hosting the native Plugin Manager is a declared linked
// dependency: profile installs (pnpm) prune undeclared node_modules entries.
const coreSource = join(home, 'core-bundle')
const core = join(profileDirectory, 'node_modules', 'core')
mkdirSync(coreSource, { recursive: true })
writeFileSync(join(coreSource, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
writeFileSync(join(coreSource, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager' }] }]))
mkdirSync(join(profileDirectory, 'node_modules'), { recursive: true })
symlinkSync(coreSource, core, 'junction')
const profileManifest = readProfileManifest('product', profileDirectory)
profileManifest.dependencies = { core: `link:${coreSource.replaceAll(sep, '/')}` }
writeFileSync(join(profileDirectory, 'package.json'), JSON.stringify(profileManifest, null, 2))
writeFileSync(join(profileDirectory, 'cordis.yml'), '[]\n')

// Archive names follow each package's own manifest version, as `npm pack` names them.
const archiveFor = (manifestPath: string) => {
  const manifest = JSON.parse(readFileSync(new URL(manifestPath, import.meta.url), 'utf8'))
  return [manifest.name as string, `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`] as const
}
const archives = [archiveFor('../package.json'), archiveFor('../components/memory/package.json'), archiveFor('../components/memory-local/package.json')]
for (const [, filename] of archives) {
  const path = join(packDirectory, filename)
  assert.ok(existsSync(path), `missing local package archive: ${path}`)
  cpSync(path, join(packSource, filename))
}

const initialProfile = loadProfileDirectory('dsh', profileDirectory, anchor)
assert.deepEqual(initialProfile.skippedBundles, [], 'the fixture core bundle must load')
const profile = {
  name: 'product',
  startedBundles: initialProfile.layers.map(layer => layer.packageName),
  dir: profileDirectory,
  patchPath: join(profileDirectory, 'cordis.patch.yml'),
  installAnchor: anchor,
  cwd: home,
  home,
  overlays: [],
  telemetryDisabledEnv: undefined,
}
let owner: Awaited<ReturnType<typeof boot>> | undefined
let stopHmr: (() => Promise<void>) | undefined
let stage = 'boot'

const assertApplied = (result: { application: string; error?: unknown }, action: string): void => {
  assert.equal(result.application, 'applied', `${action} failed: ${JSON.stringify(result)}`)
}
// The mode preset is registered from the loaded plugin (outside the profile plugin list), so a
// package/lifecycle change that reaches it is reported as restart-required/unmanaged-plugin
// instead of hot-applied. The saved profile state must still change immediately; the restart
// requirement is documented product behavior, not a failed operation.
const assertManagedChange = (result: { application: string; changed?: boolean; restartReason?: string; error?: unknown }, action: string): void => {
  if (result.application === 'applied') return
  assert.equal(result.application, 'restart-required', `${action} failed: ${JSON.stringify(result)}`)
  assert.equal(result.restartReason, 'unmanaged-plugin', `${action} has an unexpected restart reason: ${JSON.stringify(result)}`)
}
const manager = async () => {
  const service = owner!.get('pluginManager')
  if (service) return service
  // Diagnose an absent native Plugin Manager instead of failing on undefined.
  await (owner as any).loader.await?.()
  const entries = [...(owner as any).loader.entries()].map((entry: any) => ({ id: entry.id, name: entry.options?.name, disabled: entry.disabled, state: entry.fiber?.state, error: entry.fiber?.error ? String(entry.fiber.error?.stack ?? entry.fiber.error).slice(0, 600) : undefined }))
  assert.ok(owner!.get('pluginManager'), `native Plugin Manager unavailable: ${JSON.stringify({ startedBundles: profile.startedBundles, patches: readProfilePatches('product', profile as never), now: loadProfileDirectory('dsh', profileDirectory, anchor), coreManifest: existsSync(join(core, 'package.json')), coreDir: existsSync(core), modules: existsSync(join(profileDirectory, 'node_modules')) ? readdirSync(join(profileDirectory, 'node_modules')) : null, entries })}`)
  return owner!.get('pluginManager')!
}
const bundle = async (name: string) => (await (await manager()).listBundles()).find(row => row.name === name)
const install = async (name: string, filename: string) => {
  const result = await (await manager()).installBundle(`file:./packages/${filename}`, { enabled: false })
  assertApplied(result, `install ${name}`)
  assert.equal(result.bundle, name)
  assert.equal((await bundle(name))?.enabled, false)
  assert.equal((await bundle(name))?.installed, true)
}
const enableDisableRemove = async (name: string) => {
  assertManagedChange(await (await manager()).setBundleEnabled(name, true), `enable ${name}`)
  assert.equal((await bundle(name))?.enabled, true)
  assertManagedChange(await (await manager()).setBundleEnabled(name, false), `disable ${name}`)
  assert.equal((await bundle(name))?.enabled, false)
  const removed = await (await manager()).removeBundle(name)
  assert.equal(removed.changed, true, `remove ${name} changed nothing: ${JSON.stringify(removed)}`)
  assertManagedChange(removed, `remove ${name}`)
  assert.equal(await bundle(name), undefined)
}

try {
  owner = await boot('product', join(profileDirectory, 'cordis.yml'), readProfilePatches('product', profile as never), async ctx => {
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('profileContext', profile as never)
    ctx.provide('agents', { get: (id: string) => id === rootAgent?.id ? rootAgent : undefined, roots: () => rootAgent ? [rootAgent] : [] })
    ctx.provide('systemPrompt', { getSectionOrder: () => 0, section: () => {}, getContextOrder: () => 0, context: () => {} })
    ctx.provide('tools', {
      register: (tool: any) => { tools.set(tool.name, tool) },
      schemas: () => [...tools.values()].map(({ name, description }) => ({ name, description })),
    })
    ctx.provide('workspaceRegistry', {
      resolveByPath: async (path: string) => resolve(path) === workspaceRoot ? workspace : undefined,
      get: (id: string) => id === workspace.id ? workspace : undefined,
    })
    ctx.provide('sessionPersistence', {
      stat: async (id: string) => id === rootAgent?.id ? { header: rootAgent.session.header } : undefined,
    })
    ctx.provide('subagents', { getProvider: () => undefined })
    ctx.provide('llm', { resolveModelInfo: async () => undefined })
    // Native Agent Preset registry: it is what makes the packed plugin declare its
    // persistent `thaliris` preset (the mode) and what proves the default is untouched.
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentPresets, { default: 'standard' })
    ctx.loader.builtins.manager = PluginManager
  })
  await owner.plugin(Timer)
  const hmr = await owner.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  stopHmr = () => hmr.dispose()
  await owner.hmr.runExclusive(async () => {})
  await owner.plugin(LocalSubprocess)
  await owner.plugin(Storage)
  await owner.plugin(StorageJson, { root: join(home, 'storage') })
  await owner.plugin(StorageDomain, { backend: 'json' })
  await owner.plugin(Registry)
  await owner.plugin(RemoteAccess)
  await owner.plugin(Gateway)
  // Every in-process Gateway call names its Peer; the smoke acts as the local owner.
  const ownerPeer = new Peer(owner.root, { principal: { kind: 'owner' } })
  stage = 'install packages'

  rootAgent = {
    id: 'persistent-native-root-smoke',
    session: { header: { id: 'persistent-native-root-smoke', isSeeded: false, delegationDepth: 0, cwd: workspaceRoot } },
  }

  await install('@thaliris/dsh-plugin', archives[0][1])
  const installedClientRoot = join(profileDirectory, 'node_modules', '@thaliris', 'dsh-plugin')
  const installedManifest = JSON.parse(readFileSync(join(installedClientRoot, 'package.json'), 'utf8'))
  assert.equal(installedManifest.version, '0.6.6')
  assert.equal(installedManifest.exports['./client'], './lib/client.js')
  assert.equal(installedManifest.exports['./preset'], './preset.mjs', 'the installed package exposes the preset-scoped half')
  assert.ok(installedManifest.files.includes('preset.mjs') && installedManifest.files.includes('composition.mjs'))
  assert.equal(installedManifest.exports['./preset-overlays'], './preset-overlays.mjs')
  assert.ok(installedManifest.files.includes('wish-overlay.mjs') && installedManifest.files.includes('wish-section.mjs'))
  assert.equal(installedManifest.dsh.client.platform, 'web')
  assert.ok(installedManifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.match(readFileSync(join(installedClientRoot, 'lib', 'client.js'), 'utf8'), /window\.__ModuleLoader__\.load/)
  assert.ok(!('disabled' in JSON.parse(readFileSync(join(installedClientRoot, 'cordis.patch.yml'), 'utf8'))[0].insert[0]), 'the shipped global row is enabled')

  await install('@thaliris/dsh-memory', archives[1][1])
  await install('@thaliris/dsh-memory-local', archives[2][1])
  assert.deepEqual([...tools.keys()], [], 'an installed-but-unselected bundle registers no model-visible tool')
  for (const name of ['@thaliris/dsh-plugin', '@thaliris/dsh-memory', '@thaliris/dsh-memory-local']) {
    assertApplied(await (await manager()).setBundleEnabled(name, true), `select ${name} bundle`)
  }
  const runtimeProfile = loadProfileDirectory('dsh', profileDirectory, anchor)
  const resolution = await createRuntimeResolution({
    installAnchor: join(process.env.DSH_SOURCE!, 'apps', 'cli', 'package.json'),
    profile: runtimeProfile,
    home,
  })
  await owner.plugin(PluginPackages, { resolution })
  stage = 'activate runtime'

  const runtimePatch = JSON.parse(readFileSync(join(installedClientRoot, 'cordis.patch.yml'), 'utf8'))[0].insert[0]
  assert.equal(runtimePatch.id, 'thaliris')

  const profileRows = new Map<string, any>()
  const savePluginOverrides = () => writeFileSync(profile.patchPath, JSON.stringify([...profileRows.values()], null, 2))
  const setPluginEnabled = async (moduleName: string, enabled: boolean, config?: unknown) => {
    const entry = owner!.loader.entries().find(item => item.options.name === moduleName)
    assert.ok(entry, `native Loader entry was not composed for ${moduleName}`)
    const id = entry.options.id
    assert.ok(id, `native Loader entry has no persistent id for ${moduleName}`)
    const prior = profileRows.get(id) ?? {}
    profileRows.set(id, { ...prior, id, name: moduleName, disabled: !enabled, ...(config === undefined ? {} : { config }) })
    savePluginOverrides()
    const listed = (await (await manager()).listPlugins()).find(row => row.moduleName === moduleName)
    assert.ok(listed, `native Plugin Manager did not expose ${moduleName}`)
    assert.ok(listed.patchId, `native Plugin Manager did not expose a persistent control for ${moduleName}`)
    const result = await (await manager()).setPluginEnabled(listed.entryId, enabled)
    assertManagedChange(result, `${enabled ? 'enable' : 'disable'} ${moduleName}`)
    assert.equal((await (await manager()).listPlugins()).find(row => row.entryId === listed.entryId)?.enabled, enabled)
  }

  const runtimeConfig = {
    ...runtimePatch.config,
    pythonExecutable: resolve(pythonExecutable),
    corePath: resolve(corePath),
    authorityDirectory,
    policy: {
      ...runtimePatch.config.policy,
      workspaces: [{ workspaceId: workspace.id, root: workspaceRoot, enabled: true }],
    },
  }
  await setPluginEnabled('@thaliris/dsh-plugin', true, runtimeConfig)
  stage = 'register the packed preset'
  assert.ok(owner.get('thaliris'), 'enabling the packed runtime must provide its native Host service')
  const presetState: any = await (owner.get('thaliris') as any).preset()
  assert.equal(presetState.status, 'registered', JSON.stringify(presetState))
  assert.equal(presetState.definition?.id, 'thaliris')
  const roster = await (owner as any).agentPresets.list()
  assert.ok(roster.some((preset: any) => preset.id === 'thaliris' && preset.name === 'Thaliris'), 'the packed plugin declares the Thaliris mode on the native roster')
  assert.equal((owner as any).agentPresets.defaultId, 'standard', 'the shipped plugin must not select Thaliris for new sessions')
  const document = await (owner as any).agentPresets.readDocument('thaliris')
  assert.match(document.content, /thaliris-agent/)
  assert.match(document.content, /@thaliris\/dsh-plugin\/preset/)
  assert.match(document.content, /@deepseek-ai\/dsh-tool-fs/, 'the declared composition mirrors the Standard native tools')
  assert.match(document.content, /@deepseek-ai\/dsh-tool-bash/)
  // The reduced smoke host cannot mount the whole mirrored Standard composition (its host
  // plane is stubbed), so the model-visible half is exercised through a fixture declaration
  // that mounts the installed package's real `./preset` subpath. The absolute file URL keeps
  // row resolution independent of the registering context's baseUrl.
  const installedPresetUrl = pathToFileURL(join(installedClientRoot, 'preset.mjs')).href
  await (owner as any).agentPresets.register({ id: 'thaliris-smoke-fixture', name: 'Thaliris smoke fixture',
    plugins: [{ id: 'thaliris-agent', name: installedPresetUrl }] })
  stage = 'await the packed preset child'
  for (let attempt = 0; attempt < 250 && tools.size === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual([...tools.keys()].filter(name => name.startsWith('thaliris_')).sort(), [
    'thaliris_memory_propose', 'thaliris_memory_read', 'thaliris_memory_search', 'thaliris_observe', 'thaliris_reconcile',
    'thaliris_task_close', 'thaliris_task_context', 'thaliris_task_identity', 'thaliris_task_identity_amend', 'thaliris_task_identity_challenge',
    'thaliris_task_identity_note', 'thaliris_task_identity_relate', 'thaliris_task_identity_suggest', 'thaliris_task_inspect', 'thaliris_task_judge', 'thaliris_task_mode',
    'thaliris_task_recover', 'thaliris_task_register', 'thaliris_task_start', 'thaliris_task_status', 'thaliris_workstream',
  ], 'the installed preset child registers the 17 Controller, 3 memory and dispatch-granted evidence tools')

  stage = 'activate API and optional memory'
  await setPluginEnabled('@thaliris/dsh-plugin/api', true)
  await setPluginEnabled('@thaliris/dsh-memory', true)
  await setPluginEnabled('@thaliris/dsh-memory-local', true)
  const api = owner as any
  const apiTemplates = await api.typertGateway.invoke({ peer: ownerPeer, namespace: 'thaliris', method: 'templates', args: {} })
  assert.ok(apiTemplates.some((value: any) => value.id === 'curator'), 'the packed API bundle must register its native Gateway service')
  const apiTools = await api.typertGateway.invoke({ peer: ownerPeer, namespace: 'thaliris', method: 'toolCatalog', args: {} })
  assert.ok(Array.isArray(apiTools))
  assert.ok(!apiTools.some((value: any) => value.name.startsWith('thaliris_')), 'preset-scoped tools never leak into the global Gateway catalog')
  assert.deepEqual(await api.typertGateway.invoke({ peer: ownerPeer, namespace: 'thaliris', method: 'providers', args: {} }), [
    { id: 'thaliris-local', name: 'Local Thaliris memory' },
  ])

  stage = 'start packed Core task'
  const execute = async (name: string, args: any) => {
    const tool = tools.get(name)
    assert.ok(tool, `runtime did not register ${name}`)
    stage = `Core ${name}`
    return tool.execute(args, { agent: rootAgent, signal: new AbortController().signal })
  }
  const started = await execute('thaliris_task_start', {
    goal: 'Packed native activation smoke',
    contract: {
      human_instruction: 'Verify the locally packed activation path', boundary: 'Task-owned temporary Git repository only',
      invariants: 'The installed Core wheel owns task intent', acceptance: 'The packed runtime can inspect and explicitly close this task',
      execution_mode: 'single-agent',
    },
  })
  assert.ok(started)
  let task: any = await execute('thaliris_task_inspect', { task_id: started.task_id })
  assert.equal(task.state.status, 'ACTIVE')

  stage = 'remove optional memory and inspect task'
  await setPluginEnabled('@thaliris/dsh-plugin/api', false)
  await setPluginEnabled('@thaliris/dsh-memory-local', false)
  assert.deepEqual((owner.get('thaliris') as any).providers(), [])
  assertApplied(await (await manager()).setBundleEnabled('@thaliris/dsh-memory-local', false), 'remove local provider from profile')
  await setPluginEnabled('@thaliris/dsh-memory', false)
  assertApplied(await (await manager()).setBundleEnabled('@thaliris/dsh-memory', false), 'remove memory capability from profile')
  assert.ok(owner.get('thaliris'), 'the Core runtime must remain active after optional memory removal')
  task = await execute('thaliris_task_inspect', { task_id: started.task_id })
  assert.equal(task.state.status, 'ACTIVE')
  const closed = await execute('thaliris_task_close', {
    task_id: task.state.task_id, base_revision: task.state.revision,
    decision: 'Packed runtime inspected and closed the installed-wheel task',
  })
  assert.equal(closed.status, 'DONE', 'removing default memory modules must not block close')

  stage = 'remove main runtime and bundles'
  await setPluginEnabled('@thaliris/dsh-plugin', false)
  assert.equal(owner.get('thaliris'), undefined, 'native Plugin Manager disable must unload the packed runtime')
  await enableDisableRemove('@thaliris/dsh-plugin')
  assert.equal((await bundle('@thaliris/dsh-memory-local'))?.installed, true, 'removing memory capability must not remove the local provider package')
  await enableDisableRemove('@thaliris/dsh-memory')
  await enableDisableRemove('@thaliris/dsh-memory-local')
  process.stdout.write('PASS packed bundle activation: native Plugin Manager loaded runtime, Gateway API, memory capability, and provider; task start/inspect/close used installed Core wheel and local subprocess; optional memory removal did not block close\n')
} catch (error) {
  process.stderr.write(`packed activation smoke failed during: ${stage}\n`)
  throw error
} finally {
  await stopHmr?.()
  await owner?.fiber.dispose()
  rmSync(home, { recursive: true, force: true })
}
