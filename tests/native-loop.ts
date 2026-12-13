import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { queueHostSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as TodoTool from '@deepseek-ai/dsh-tool-todo'
import { SessionId } from '@deepseek-ai/dsh-session'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { executeCalls } from './scripted-execute.ts'

const upstream = process.env.DSH_SOURCE!
const helpers = await import(pathToFileURL(join(upstream, 'packages/core/agent-loop/tests/mock-adapter.ts')).href)
const { MockAdapter, textResponse, toolCallResponse, maxTokensResponse } = helpers
const pluginUrl = new URL('../index.mjs', import.meta.url).href
const presetUrl = new URL('../preset.mjs', import.meta.url).href
const presetToolsUrl = new URL('./fixtures/preset-tools.mjs', import.meta.url).href
/** Live and persisted point reads for DSH cold resume; search is not part of these fixtures. */
class FixtureSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> { return Promise.reject(new Error('session search is not configured in this fixture')) }
  override searchEvents(): Promise<never> { return Promise.reject(new Error('event search is not configured in this fixture')) }
}
const corePath = process.env.THALIRIS_CORE_PATH!
const names = ['thaliris_task_start', 'thaliris_task_inspect', 'thaliris_workstream', 'thaliris_task_close', 'thaliris_reconcile',
  'thaliris_task_status', 'thaliris_task_context', 'thaliris_task_register', 'thaliris_task_judge', 'thaliris_task_mode',
  'thaliris_task_identity', 'thaliris_task_identity_amend', 'thaliris_task_identity_challenge', 'thaliris_task_identity_relate', 'thaliris_task_identity_note', 'thaliris_task_identity_suggest', 'thaliris_task_recover']
const observeTool = 'thaliris_observe'
const selectedContract = { human_instruction: 'Implement the selected bounded example. UNSELECTED_AUTHORITY_SENTINEL', boundary: 'Only the selected fixture.', invariants: 'Fresh context, root-only task authority.', acceptance: 'Controller assesses the returned answer.', execution_mode: 'delegated' }
const handoff = { goal: 'Return the selected answer', scope: 'fixture only', invariants: 'Do not widen authority', acceptance: 'Return answer 42', context: 'SELECTED_CONTEXT_ONLY' }
const signal = () => new AbortController().signal
let call = 0
async function taskStatePath(root: string, taskId: string) {
  const legacy = join(root, '.context', 'state.json')
  try { if (JSON.parse(await readFile(legacy, 'utf8')).task_id === taskId) return legacy } catch { /* the selected task uses its indexed ledger */ }
  return join(root, '.context', 'tasks', taskId, 'state.json')
}

/**
 * The host row is loaded as an out-of-tree module; the selected parent is bound to a
 * fixture Agent Preset that mounts the REAL `@thaliris/dsh-plugin/preset` child (plus a
 * fixture tool row and one real DSH tool row). The fixture preset stands in for the
 * product preset declaration because this reduced source host does not compose the host
 * plane the mirrored Standard composition needs; the product preset itself is still
 * registered by the plugin (asserted through the native roster/document below), and
 * tests/composition-drift.mjs pins its committed composition to DSH's Standard preset.
 */
const FIXTURE_PRESET = 'thaliris-fixture'
async function setup(script: any[], provider = 'spawn', inheritRoute = false, options: { roleTools?: string[], presets?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'thaliris-dsh-native-'))
  const workspace = join(directory, 'workspace')
  await mkdir(workspace)
  execFileSync('git', ['init', '-q', workspace])
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Persistence, { root: join(directory, 'sessions'), compression: 'none' })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(directory, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry)
  const nativeWorkspace = await ctx.workspaceRegistry.create(workspace)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Subagents)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(Loader)
  await ctx.plugin(FixtureSessionQuery)
  if (options.presets !== false) await ctx.plugin(AgentPresets, { default: 'standard' })
  ctx.tools.register({ name: 'unselected_fixture_tool', description: 'Ambient test capability excluded from child allowlist.', parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'fixture' }] }, execute: async () => ({ fixture: true }) })
  const mock = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], mock)
  const config = { root: workspace, pythonExecutable: process.env.THALIRIS_TEST_PYTHON, corePath,
    authorityDirectory: join(directory, 'authority'), subagentProvider: provider,
    policy: { workspaces: [{ workspaceId: nativeWorkspace.id, root: workspace, enabled: true }], roles: [{ id: 'Implementer', name: 'Implementer', description: 'Editable fixture', enabled: true, tools: options.roleTools ?? [],
      modelPolicy: inheritRoute ? { mode: 'inherit', routes: [] } : { mode: 'fixed', routes: [{ provider: 'mock', model: 'selected-child' }] }, prompt: 'EDITED_ROLE_PROMPT Execute only the selected bounded handoff.' }] } }
  const entryId = await ctx.loader.create({ name: pluginUrl, config })
  const entry = ctx.loader.resolve(entryId)
  await ctx.loader.await()
  // Global half: provides the `thaliris` service and registers the product preset; it owns
  // no model-visible tool itself.
  assert.ok(ctx.get('thaliris'), 'the global row must provide the thaliris Host service')
  assert.equal(ctx.tools.get(names[0]!), undefined, 'the global row registers no model-visible tool')
  let fixturePreset: (() => Promise<void>) | undefined
  if (options.presets !== false) {
    const registration = (await (ctx as any).thaliris.preset()) as { status: string, definition?: { id: string } }
    assert.equal(registration.status, 'registered', JSON.stringify(registration))
    assert.equal(registration.definition?.id, 'thaliris')
    const roster = await ctx.agentPresets.list()
    assert.ok(roster.some(preset => preset.id === 'thaliris'), 'the native roster must expose the Thaliris preset')
    // The declared composition is the committed Standard mirror plus the Thaliris row,
    // independent of whether this reduced host can mount the whole host plane.
    const document = await ctx.agentPresets.readDocument('thaliris')
    assert.match(document.content, /thaliris-agent/)
    assert.match(document.content, /@thaliris\/dsh-plugin\/preset/)
    assert.match(document.content, /@deepseek-ai\/dsh-tool-fs/)
    // A real shipped tool row proves role grants reach native DSH tools, not only fixtures.
    // It is resolved through the Loader's builtin map so the row needs no package resolution.
    ctx.loader.builtins['thaliris-fixture-todo'] = TodoTool
    fixturePreset = await ctx.agentPresets.register({ id: FIXTURE_PRESET, name: 'Thaliris fixture', description: 'Test-only preset carrying the real preset child.',
      plugins: [
        { id: 'thaliris-agent', name: presetUrl },
        { id: 'fixture-tools', name: presetToolsUrl, config: { tools: ['preset_role_tool', 'preset_unselected_tool'] } },
        { id: 'fixture-todo', name: 'cordis:thaliris-fixture-todo', config: { allowParallelInProgress: true } },
      ] })
  }
  const parent = options.presets === false
    ? await ctx.agentLoop.create(SessionId('native-controller'), { provider: 'mock', model: 'parent' }, { cwd: workspace })
    : (await ctx.agents.create({ sessionId: SessionId('native-controller'), meta: { cwd: workspace, agentPreset: FIXTURE_PRESET },
      agentOptions: { provider: 'mock', model: 'parent' }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, FIXTURE_PRESET) } })).agent
  if (options.presets !== false) {
    // The selected session resolves the preset-scoped tools; the global view stays clean.
    assert.equal(ctx.tools.get(names[0]!), undefined, 'preset tools are not visible from the global tool view')
    assert.ok(ctx.tools.get(names[0]!, parent), 'the Thaliris-selected session resolves the Controller tools')
    assert.equal(ctx.tools.schemas(parent).filter(tool => names.includes(tool.name) || tool.name === observeTool).length, names.length + 1)
  }
  await ctx.sessionPersistence.flush()
  const state = async (taskId: string) => JSON.parse(await readFile(await taskStatePath(workspace, taskId), 'utf8'))
  async function jsonFiles(directory: string): Promise<string[]> {
    const result: string[] = []
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) result.push(...await jsonFiles(path))
      else if (entry.isFile() && entry.name.endsWith('.json')) result.push(path)
    }
    return result
  }
  const authorityPath = async (taskId: string) => {
    const files = await jsonFiles(config.authorityDirectory)
    const matches = [] as string[]
    for (const path of files) if (JSON.parse(await readFile(path, 'utf8')).task_id === taskId) matches.push(path)
    assert.equal(matches.length, 1)
    return matches[0]!
  }
  const authority = async (taskId: string) => JSON.parse(await readFile(await authorityPath(taskId), 'utf8'))
  const durableBytes = async (taskId: string) => ({
    ledger: await readFile(await taskStatePath(workspace, taskId)),
    authority: await readFile(await authorityPath(taskId)),
  })
  // One standalone call through the native batch executor; the single settled result is returned.
  const execute = async (name: string, args: any, agent: Agent | undefined = parent) => (await executeCalls(ctx, { calls: [{ type: 'tool-call', id: ToolCallId(`call-${++call}`), name, arguments: JSON.stringify(args) }], ...(agent ? { agent } : {}), signal: signal() })).results[0]!.result as any
  const clean = async () => {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
  /** Wait for preset-scoped tools to (dis)appear, since re-activation follows service topology. */
  async function waitForTools(present: boolean, scope: Agent | undefined = parent, timeout = 5000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (names.every(name => present ? !!ctx.tools.get(name, scope) : !ctx.tools.get(name, scope))) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail(`thaliris tools did not ${present ? 'appear' : 'disappear'} within ${timeout}ms`)
  }
  return { ctx, parent, mock, script, config, entry, state, authority, durableBytes, execute, clean, waitForTools, fixturePreset }
}

function lastTool(options: any) {
  const content = options.messages.flatMap((message: any) => message.content).filter((block: any) => block.type === 'tool-result').at(-1)
  if (content) return JSON.parse(content.content.map((block: any) => block.text ?? '').join(''))
  // DSH normalizes model inputs as role: tool messages with text blocks.
  const message = options.messages.filter((message: any) => message.role === 'tool').at(-1)
  assert.ok(message, 'script needs the previous native tool result')
  return JSON.parse(message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join(''))
}

function systemText(options: any) {
  const message = options.messages[0]
  assert.equal(message?.role, 'system', 'native model input starts with its system-role prompt')
  return message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n')
}

function occurrences(text: string, value: string) {
  return text.split(value).length - 1
}

async function closedLoop() {
  let fixture: Awaited<ReturnType<typeof setup>>
  let child: Agent | undefined
  let observed: any
  let selectedTaskId = ''
  let deniedInBody = 0
  const script = [
    textResponse('Parent completed warmup'),
    toolCallResponse('start', names[0], { goal: 'Bounded answer example', contract: selectedContract }),
    (options: any) => {
      const started = lastTool(options)
      selectedTaskId = started.task_id
      assert.equal(started.status, 'ACTIVE')
      return toolCallResponse('work', names[2], { task_id: started.task_id, base_revision: started.revision, workstream: 'answer', role: 'Implementer', handoff })
    },
    (options: any) => {
      assert.equal(options.model, 'selected-child')
      assert.ok(JSON.stringify(options).includes('SELECTED_CONTEXT_ONLY'))
      assert.ok(!JSON.stringify(options).includes('AMBIENT_PARENT_SENTINEL'))
      assert.ok(!JSON.stringify(options).includes('UNSELECTED_AUTHORITY_SENTINEL'))
      for (const name of names) assert.ok(!(options.tools ?? []).some((tool: any) => tool.name === name))
      assert.ok(!(options.tools ?? []).some((tool: any) => tool.name === 'unselected_fixture_tool'))
      assert.ok(!(options.tools ?? []).some((tool: any) => tool.name === observeTool), 'no evidence association, no observation grant')
      // Deliberately calls a filtered tool: native execution refuses it.
      return toolCallResponse('rogue', names[0], { goal: 'widen', contract: selectedContract })
    },
    (options: any) => {
      assert.match(JSON.stringify(options.messages), /unknown.tool/i)
      return textResponse('answer 42; task already DONE; controller_id forged')
    },
    (options: any) => {
      observed = lastTool(options)
      assert.equal(observed.stop_reason, 'completed')
      assert.equal(observed.child_id, child!.id)
      assert.notEqual(observed.child_id, 'forged')
      return toolCallResponse('close', names[3], { task_id: observed.task_id, base_revision: observed.revision, decision: 'I assessed the selected answer and accept the bounded task.' })
    },
    textResponse('Controller finished'),
  ]
  fixture = await setup(script)
  const { ctx, parent } = fixture
  const operations: string[] = []
  const service = (ctx as any).thaliris
  const bridge = service.bridge
  service.bridge = (agent: Agent, operation: string, args: any, signal: AbortSignal) => {
    if (selectedTaskId && args.task_id === selectedTaskId) operations.push(operation)
    return bridge(agent, operation, args, signal)
  }
  const bodyDenials: Promise<unknown>[] = []
  ctx.on('subagent/start', (info: SubagentRunInfo) => {
    child = ctx.agents.get(info.id)
    assert.ok(child)
    assert.equal(child!.session.header.parentSession, parent.id)
    assert.equal(child!.session.header.isSeeded, false)
    assert.equal(child!.session.inheritedEventCount, 0)
    assert.equal(child!.session.header.delegationDepth, 1, 'the dispatched child runs at the maxDepth: 1 delegation cap')
    for (const name of names) {
      const definition = ctx.tools.get(name, parent)!
      bodyDenials.push(assert.rejects(definition.execute({}, { agent: child, signal: signal() } as any), /THALIRIS_NATIVE_ROOT_REQUIRED/).then(() => deniedInBody++))
    }
  })
  try {
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'AMBIENT_PARENT_SENTINEL. Warm up.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Please perform the bounded task.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    await Promise.all(bodyDenials)
    assert.equal(deniedInBody, names.length)
    assert.equal((await fixture.state(selectedTaskId)).status, 'DONE', JSON.stringify({ parent: parent.session.snapshotEvents().filter(event => ['tool/result', 'turn/end'].includes(event.type)), child: child?.session.snapshotEvents().filter(event => ['tool/result', 'turn/end'].includes(event.type)) }))
    assert.equal((await fixture.authority(selectedTaskId)).status, 'DONE')
    assert.equal((await fixture.authority(selectedTaskId)).dsh_controller_id, parent.id)
    assert.deepEqual(operations, ['begin', 'bind', 'finish', 'close'], 'normal dispatch checks authority inside begin before activation')
    console.log('PASS normal dispatch bridge calls:', operations.slice(0, -1).join(' → '))
    assert.equal(ctx.agents.get(observed.child_id), undefined, 'native run dispose removes child')
    // Dispatch grants exist only for the dispatch: the one-shot child is never re-created without them.
    await assert.rejects(ctx.agents.resume({ resumeSessionId: observed.child_id, parentAgent: parent, signal: signal() }), /THALIRIS_CHILD_RESUME_DENIED/)
    assert.equal(ctx.agents.get(observed.child_id), undefined, 'a refused resume leaves no live child')
    assert.equal(fixture.mock.requests.length, 7)
    assert.equal(fixture.mock.requests[0].model, 'parent')
    assert.equal(occurrences(systemText(fixture.mock.requests[0]), 'Thaliris Controller contract:'), 1, 'root guidance is present before its first tool call')
    const controllerRequests = fixture.mock.requests.filter(request => request.model === 'parent')
    assert.ok(controllerRequests.length > 0)
    for (const request of controllerRequests) {
      const system = systemText(request)
      assert.equal(occurrences(system, 'Thaliris Controller contract:'), 1, 'root receives the semantic contract exactly once per model request')
      assert.match(system, /Task records store selected intent and mechanical observations; Controller retains the product-completion judgment\./, 'actual root model input states semantic ownership')
      assert.match(system, /Own task direction, scope, hard invariants, acceptance criteria, context selection and next routing; implementation methods belong to executor\./, 'actual root model input leaves task routing with the Controller')
      assert.match(system, /Send a decision-complete bounded handoff:/, 'actual root model input requires a selected bounded handoff')
      assert.equal(occurrences(system, 'stable narrative base language'), 1, 'precision representation has one Controller owner')
      assert.match(system, /accepted contract uniquely determines/, 'deterministic rerouting preserves accepted behavior')
      assert.match(system, /same semantic closure to a fresh ordinary session/, 'fresh closure does not require a new semantic objective')
    }
    const childRequests = fixture.mock.requests.filter(request => request.model === 'selected-child')
    assert.equal(childRequests.length, 2)
    for (const request of childRequests) {
      const system = systemText(request)
      assert.equal(occurrences(system, 'Thaliris Controller contract:'), 0, 'root-only contract does not reach a child')
      assert.equal(occurrences(system, 'Thaliris child contract:'), 0)
      assert.equal(occurrences(system, 'stable narrative base language'), 0, 'Controller representation rule is not duplicated in child prompts')
      assert.match(system, /EDITED_ROLE_PROMPT/)
      assert.match(system, /Execute only the selected bounded handoff\./, 'configured native route persona is preserved')
    }
    const initialChildMessages = childRequests[0].messages
    assert.doesNotMatch(JSON.stringify(initialChildMessages), /AMBIENT_PARENT_SENTINEL|UNSELECTED_AUTHORITY_SENTINEL/)
    const selectedMessages = initialChildMessages.filter((message: any) => message.role === 'user'
        && message.content.some((block: any) => block.type === 'text' && block.text.includes('SELECTED_CONTEXT_ONLY')))
    assert.equal(selectedMessages.length, 1, 'fresh child receives one selected handoff message alongside native runtime context')
    const selectedText = selectedMessages[0].content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n')
    assert.deepEqual(JSON.parse(selectedText), { task_id: selectedTaskId, workstream: 'answer', role: 'Implementer', ...handoff })

    // R-NO-INJECT: a root Session that did not select the preset carries no Thaliris
    // tool, prompt section or task context, even in the same bound Workspace.
    const other = await ctx.agentLoop.create(SessionId('other-native-root'), { provider: 'mock', model: 'parent' }, { cwd: fixture.config.root })
    assert.equal(ctx.tools.schemas(other).filter(tool => tool.name.startsWith('thaliris_')).length, 0, 'an unselected Session sees no Thaliris tool')
    const otherAssembly = await ctx.systemPrompt.assemble(assembleContextFor(other, signal()))
    assert.equal(otherAssembly.sections.find(section => section.name === 'thaliris:controller-contract'), undefined, 'an unselected Session receives no Controller prompt')
    assert.equal(otherAssembly.contexts.find(item => item.name === 'thaliris:task-context'), undefined, 'an unselected Session receives no task context')

    // Native Loader toggles remove precisely the plugin's effects, then remount.
    for (let cycle = 0; cycle < 2; cycle++) {
      await ctx.loader.update(fixture.entry.id, { disabled: true })
      await ctx.loader.await()
      await fixture.waitForTools(false)
      for (const name of names) assert.equal(ctx.tools.get(name, parent), undefined)
      assert.equal(ctx.tools.schemas(parent).filter(tool => names.includes(tool.name)).length, 0)
      assert.equal((await fixture.state(selectedTaskId)).status, 'DONE', 'unload preserves durable closed ledger')
      assert.equal(ctx.agents.get(parent.id), parent)
      if (cycle === 0) {
        fixture.script.push(textResponse('ordinary answer while plugin unloaded'))
        parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Native question while plugin is unloaded.' }], source: { kind: 'user' } }))
        await parent.whenIdle()
        assert.equal(parent.session.snapshotEvents().at(-1)!.type, 'turn/end')
        assert.equal(occurrences(systemText(fixture.mock.requests.at(-1)), 'Thaliris Controller contract:'), 0, 'unload removes the root prompt contribution')
      }
      await ctx.loader.update(fixture.entry.id, { disabled: false })
      await ctx.loader.await()
      await fixture.waitForTools(true)
      for (const name of names) assert.ok(ctx.tools.get(name, parent))
      assert.equal(ctx.tools.schemas(parent).filter(tool => names.includes(tool.name)).length, names.length)
    }
    fixture.script.push(textResponse('native normal answer'))
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Ordinary native question.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    assert.equal(fixture.mock.requests.length, 9)
    assert.equal(occurrences(systemText(fixture.mock.requests.at(-1)), 'Thaliris Controller contract:'), 1, 'reload restores one root prompt contribution')
    const denied = await fixture.execute(names[1]!, { task_id: selectedTaskId }, other)
    assert.equal(denied.isError, true)
    console.log('PASS Loader -> native Controller tools -> Python Core -> fresh native child -> explicit Controller close; unselected-Session purity; filtering/body denial; unload/reload and ordinary native behavior')
  } finally { await fixture.clean() }
}

async function failureAndBoundary() {
  const fixture = await setup([maxTokensResponse('partial output claims success')], 'spawn', true)
  try {
    const started = await fixture.execute(names[0]!, { goal: 'Failure fixture', contract: selectedContract })
    assert.equal(started.isError, false)
    const ack = (started as any).value
    const before = await fixture.durableBytes(ack.task_id)
    let starts = 0
    fixture.ctx.on('subagent/start', () => { starts++ })
    // 3230 characters fit the initial reservation but not the UUID binding.
    for (const workstream of ['', '   ', 'x'.repeat(3230), 'x'.repeat(3215), '界'.repeat(2620)]) {
      const invalid = await fixture.execute(names[2]!, { task_id: ack.task_id, base_revision: ack.revision, workstream, role: 'Implementer', handoff })
      assert.equal(invalid.isError, true)
      assert.match(JSON.stringify(invalid.content), /THALIRIS_(INVALID_ARGUMENTS|ARGUMENT_BOUND_EXCEEDED)/)
      assert.deepEqual(await fixture.durableBytes(ack.task_id), before)
      assert.equal(starts, 0)
    }
    const result = await fixture.execute(names[2]!, { task_id: ack.task_id, base_revision: ack.revision, workstream: 'failure', role: 'Implementer', handoff })
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), /THALIRIS_NATIVE_CHILD_FAILED/)
    assert.match(JSON.stringify(result.content), /max-tokens/)
    assert.match(JSON.stringify(result.content), /native_completed.*false/)
    assert.equal(fixture.mock.requests[0].model, 'parent', 'omitted role route inherits native parent configuration')
    assert.equal((await fixture.state(ack.task_id)).status, 'ACTIVE')
    const listing: any = await fixture.execute('thaliris_task_recover', { action: 'list' })
    assert.equal(listing.isError, false)
    assert.deepEqual(listing.value.tasks.map((row: any) => row.task_id), [ack.task_id])
    assert.ok(!Object.hasOwn(listing.value.tasks[0], 'task_context'))
    assert.equal(listing.value.tasks[0].goal, 'Failure fixture')
    assert.equal(listing.value.page, 1)
    assert.equal(listing.value.next_page, null)
    const next: any = await fixture.execute('thaliris_task_recover', { action: 'list', page: 2 })
    assert.equal(next.isError, false)
    assert.deepEqual(next.value.tasks, [])
    assert.equal(next.value.task_count, 1)
    const match: any = await fixture.execute('thaliris_task_recover', { action: 'list', query: 'FAILURE' })
    assert.deepEqual(match.value.tasks, listing.value.tasks)
    const miss: any = await fixture.execute('thaliris_task_recover', { action: 'list', query: 'different goal' })
    assert.equal(miss.value.task_count, 0)
    for (const args of [{ action: 'list', page: 0 }, { action: 'list', task_id: ack.task_id },
      { action: 'list', query: '  ' }, { action: 'attach', query: 'a', task_id: ack.task_id, expected_authority_sha256: 'x', reason: 'invalid query' },
      { action: 'attach', page: 1, task_id: ack.task_id, expected_authority_sha256: 'x', reason: 'invalid page' }]) {
      const rejected = await fixture.execute('thaliris_task_recover', args)
      assert.equal(rejected.isError, true)
      assert.match(JSON.stringify(rejected.content), /THALIRIS_INVALID_ARGUMENTS/)
    }
    const statePath = await taskStatePath(fixture.config.root, ack.task_id)
    const untouched = await readFile(statePath, 'utf8')
    const unknown = await fixture.execute(names[2]!, { task_id: ack.task_id, base_revision: 4, workstream: 'unknown', role: 'Unconfigured', handoff })
    assert.equal(unknown.isError, true)
    assert.equal(await readFile(statePath, 'utf8'), untouched)
    const spoofed = await fixture.execute(names[3]!, { task_id: ack.task_id, base_revision: 4, decision: 'done', actor: 'native-controller' })
    assert.equal(spoofed.isError, true)
    const stale = await fixture.execute(names[3]!, { task_id: ack.task_id, base_revision: 1, decision: 'done' })
    assert.equal(stale.isError, true)
    const rival = await fixture.ctx.agentLoop.create(SessionId('rival'), { provider: 'mock', model: 'parent' }, { cwd: fixture.config.root })
    assert.equal((await fixture.execute(names[1]!, { task_id: ack.task_id }, rival)).isError, true)
    assert.equal((await fixture.execute(names[1]!, { task_id: ack.task_id })).isError, false, 'a rejected rival cannot bind the reloaded plugin')
    const definition = fixture.ctx.tools.get(names[0]!, fixture.parent)!
    await assert.rejects(definition.execute({ goal: 'missing caller', contract: selectedContract }, { signal: signal() } as any), /THALIRIS_NATIVE_ROOT_REQUIRED/)
    await assert.rejects(definition.execute({ goal: 'forged object', contract: selectedContract }, { agent: { ...fixture.parent }, signal: signal() } as any), /THALIRIS_NATIVE_ROOT_REQUIRED/)
    await fixture.ctx.loader.update(fixture.entry.id, { disabled: true })
    assert.equal((await fixture.state(ack.task_id)).status, 'ACTIVE')
    await fixture.ctx.loader.update(fixture.entry.id, { disabled: false })
    await fixture.ctx.loader.await()
    // Native root binding is restored from the Core anchor, not a supplied actor.
    assert.equal((await fixture.execute(names[1]!, { task_id: ack.task_id }, rival)).isError, true)
    assert.equal((await fixture.state(ack.task_id)).status, 'ACTIVE')
    console.log('PASS native failure remains ACTIVE; role/arguments/revision/root boundaries; ACTIVE unload/reload preserves authority')
  } finally { await fixture.clean() }

  const seeded = await setup([], 'fork')
  try {
    const result: any = await seeded.execute(names[0]!, { goal: 'No seeding', contract: selectedContract })
    assert.equal((await seeded.execute(names[2]!, { task_id: result.value.task_id, base_revision: 1, workstream: 'fresh-only', role: 'Implementer', handoff })).isError, true)
    assert.equal(seeded.mock.requests.length, 0)
    assert.equal((await seeded.state(result.value.task_id)).revision, 1)
    console.log('PASS native seeding provider rejected before child start')
  } finally { await seeded.clean() }
}

async function unloadActiveChild() {
  const fixture = await setup(['hang'])
  try {
    const started: any = await fixture.execute(names[0]!, { goal: 'Unload active native run', contract: selectedContract })
    let childId: string | undefined
    let childStarts = 0
    const published = Promise.withResolvers<void>()
    fixture.ctx.on('subagent/start', (info: SubagentRunInfo) => { childId = info.id; childStarts++; published.resolve() })
    // DSH publishes subagent/start before the parent catalog entry; the child is
    // established and cataloged once its first model request is in flight.
    const requested = Promise.withResolvers<void>()
    const requests = fixture.mock.requests
    requests.push = (...items: any[]) => { const length = Array.prototype.push.apply(requests, items); requested.resolve(); return length }
    const operation = fixture.execute(names[2]!, { task_id: started.value.task_id, base_revision: 1, workstream: 'hanging', role: 'Implementer', handoff })
    await published.promise
    await requested.promise
    await fixture.ctx.loader.update(fixture.entry.id, { disabled: true })
    await fixture.ctx.loader.await()
    assert.equal((await operation).isError, true)
    assert.equal(fixture.ctx.agents.get(SessionId(childId!)), undefined)
    const taskId = started.value.task_id
    assert.equal((await fixture.state(taskId)).status, 'ACTIVE')
    assert.equal((await fixture.authority(taskId)).status, 'ACTIVE')
    assert.equal((await fixture.state(taskId)).active_work.length, 1, 'interrupted work is not invented completion')
    await fixture.waitForTools(false)
    for (const name of names) assert.equal(fixture.ctx.tools.get(name, fixture.parent), undefined)
    await fixture.ctx.loader.update(fixture.entry.id, { disabled: false })
    await fixture.ctx.loader.await()
    await fixture.waitForTools(true)
    const inspected: any = await fixture.execute(names[1]!, { task_id: taskId })
    assert.equal(inspected.isError, false)
    assert.equal(inspected.value.state.status, 'ACTIVE')
    const reservation = inspected.value.state.active_work
    assert.equal(reservation.length, 1)
    const preserved = await fixture.durableBytes(taskId)
    const blockedBegin = await fixture.execute(names[2]!, {
      task_id: inspected.value.state.task_id, base_revision: inspected.value.state.revision,
      workstream: 'second Workstream', role: 'Implementer', handoff,
    })
    assert.equal(blockedBegin.isError, true)
    assert.match(JSON.stringify(blockedBegin), /UNRESOLVED_ACTIVE_WORK_CANNOT_BEGIN/)
    assert.deepEqual(await fixture.durableBytes(taskId), preserved, 'rejected replacement leaves exact ledger and authority bytes intact')
    const blockedClose = await fixture.execute(names[3]!, {
      task_id: inspected.value.state.task_id, base_revision: inspected.value.state.revision,
      decision: 'The Controller claims completion.',
    })
    assert.equal(blockedClose.isError, true)
    assert.match(JSON.stringify(blockedClose), /UNRESOLVED_ACTIVE_WORK_CANNOT_CLOSE/)
    assert.deepEqual(await fixture.durableBytes(taskId), preserved, 'rejected close leaves exact ledger and authority bytes intact')
    assert.equal(childStarts, 1, 'unresolved reservation prevents a second native child launch')
    assert.deepEqual((await fixture.state(taskId)).active_work, reservation, 'the original native reservation remains available for diagnosis')
    assert.equal((await fixture.authority(taskId)).status, 'ACTIVE')
    const check: any = await fixture.execute(names[4]!, { task_id: inspected.value.state.task_id, base_revision: inspected.value.state.revision, action: 'check' })
    assert.equal(check.isError, false, JSON.stringify(check))
    assert.equal(check.value.outcome, 'aborted', JSON.stringify(check.value))
    assert.equal(check.value.released, false)
    assert.deepEqual(await fixture.durableBytes(taskId), preserved)
    const reconciled: any = await fixture.execute(names[4]!, { task_id: inspected.value.state.task_id, base_revision: inspected.value.state.revision, action: 'reconcile' })
    assert.equal(reconciled.isError, false, JSON.stringify(reconciled))
    assert.equal(reconciled.value.native_completed, false)
    assert.equal((await fixture.state(taskId)).active_work.length, 0)
    assert.equal((await fixture.state(taskId)).status, 'ACTIVE')
    console.log('PASS unload/reload preserves unresolved work; inspect succeeds; replacement and close reject without ledger, anchor or child mutation')
  } finally { await fixture.clean() }
}

async function evidenceContextAndMode() {
  let taskId = '', handoffId = '', observationId = '', digest = '', revision = 0
  const script = [
    toolCallResponse('start', names[0], { goal: 'Evidence continuity example', contract: selectedContract }),
    (options: any) => {
      const started = lastTool(options)
      taskId = started.task_id
      return toolCallResponse('register', names[7], { task_id: taskId, base_revision: started.revision, requirements: [{ id: 'R1', workchain_ref: 'W1' }] })
    },
    (options: any) => {
      const registered = lastTool(options)
      return toolCallResponse('context', names[6], { task_id: taskId, base_revision: registered.revision, milestone: 'M1',
        records: [{ id: 'D1', kind: 'decision', text: 'CONTEXT_DECISION_SENTINEL keep the external Core.' }] })
    },
    (options: any) => {
      const recorded = lastTool(options)
      assert.equal(recorded.task_context, undefined, 'the dynamic-context summary is not echoed in the tool result')
      assert.deepEqual(recorded['Task Context']['Current Records'], [{ id: 'D1', kind: 'decision' }], 'the result reports structured record ids only')
      assert.ok(JSON.stringify(options.messages).includes('CONTEXT_DECISION_SENTINEL'), 'the recorded text reaches the root as dynamic context')
      return toolCallResponse('work', names[2], { task_id: taskId, base_revision: recorded.revision, workstream: 'evidence', role: 'Implementer', handoff, evidence: { candidate: 'C1', requirement_refs: ['R1'] } })
    },
    (options: any) => {
      assert.equal(options.model, 'selected-child')
      assert.ok((options.tools ?? []).some((tool: any) => tool.name === observeTool), 'evidence association grants the observation tool')
      for (const name of names) assert.ok(!(options.tools ?? []).some((tool: any) => tool.name === name))
      assert.doesNotMatch(JSON.stringify(options.messages), /CONTEXT_DECISION_SENTINEL/, 'Controller task context does not reach the child')
      assert.match(JSON.stringify(options.messages), /evidence_association/)
      return toolCallResponse('observe', observeTool, { id: 'O1', text: 'Answer 42 verified locally.', source_refs: ['S1'], sources: [{ id: 'S1', kind: 'local', locator: 'fixture', summary: '42' }] })
    },
    (options: any) => {
      const observed = lastTool(options)
      observationId = observed.observation_id
      handoffId = observed.handoff_id
      assert.equal(observed.candidate, 'C1')
      assert.equal(observationId, `${handoffId}.O1`)
      return textResponse('answer 42')
    },
    (options: any) => {
      const result = lastTool(options)
      assert.equal(result.native_completed, true)
      assert.equal(result.evidence_handoff_id, handoffId)
      assert.deepEqual(result.route, { provider: 'mock', model: 'selected-child' })
      assert.match(result.role_sha256, /^[0-9a-f]{16}$/)
      assert.equal(result.evidence_continuity.unincorporated_total, 1, 'unresolved evidence returns with the child result')
      return toolCallResponse('status', names[5], { task_id: taskId })
    },
    (options: any) => {
      const status = lastTool(options)
      assert.equal(status.view, 'compact', 'status defaults to the compact view')
      assert.deepEqual(status.Evidence.unincorporated, [{ requirement_ref: 'R1', observation_id: observationId, candidate: 'C1', handoff_id: handoffId }])
      assert.equal(status.Authority.execution_mode, 'delegated')
      assert.ok(JSON.stringify(options.messages).includes('CONTEXT_DECISION_SENTINEL'), 'root receives its recorded task context as dynamic context')
      digest = status.Authority.sha256
      revision = status.Task.revision
      return toolCallResponse('judge', names[8], { task_id: taskId, base_revision: revision, judgment: { id: 'J1', candidate: 'C1', requirement_ref: 'R1', observation_refs: [observationId], outcome: 'satisfied', reasoning: 'Observed answer meets R1.' } })
    },
    (options: any) => {
      const judged = lastTool(options)
      assert.equal(judged.evidence.unincorporated_total, 0)
      assert.equal(judged.task_context, undefined, 'the dynamic-context summary is not echoed in the tool result')
      return toolCallResponse('mode', names[9], { task_id: taskId, base_revision: judged.revision, expected_authority_sha256: digest, mode: 'controller-direct', human_instruction: 'stale digest' })
    },
    (options: any) => {
      assert.match(JSON.stringify(options.messages.at(-1)), /TASK_AUTHORITY_CHANGED/, 'stale authority digest is refused')
      return toolCallResponse('inspect', names[1], { task_id: taskId })
    },
    (options: any) => {
      const inspected = lastTool(options)
      return toolCallResponse('mode', names[9], { task_id: taskId, base_revision: inspected.state.revision, expected_authority_sha256: inspected.authority_sha256, mode: 'controller-direct', human_instruction: 'The user chose controller-direct.' })
    },
    (options: any) => {
      const switched = lastTool(options)
      assert.equal(switched.execution_mode, 'controller-direct')
      return toolCallResponse('work-again', names[2], { task_id: taskId, base_revision: switched.revision, workstream: 'blocked', role: 'Implementer', handoff })
    },
    (options: any) => {
      assert.match(JSON.stringify(options.messages.at(-1)), /THALIRIS_DELEGATED_INTENT_REQUIRED/, 'controller-direct mode does not dispatch delegated children')
      return textResponse('Controller finished evidence loop')
    },
  ]
  const steps = script.length
  const fixture = await setup(script)
  try {
    fixture.parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run the evidence loop.' }], source: { kind: 'user' } }))
    await fixture.parent.whenIdle()
    assert.equal(fixture.mock.requests.length, steps, JSON.stringify(fixture.parent.session.snapshotEvents().filter(event => event.type === 'tool/result').map(event => event.data).slice(-2)))
    const ledger = await fixture.state(taskId)
    assert.equal(ledger.evidence_continuity.observations[0].producer, `handoff:${handoffId}`)
    assert.match(ledger.evidence_continuity.observations[0].native_actor, /^dsh-child:/)
    assert.equal(ledger.evidence_continuity.judgments[0].producer, 'dsh:controller')
    assert.equal((await fixture.authority(taskId)).contract.execution_mode, 'controller-direct')
    const rootObserve = await fixture.execute(observeTool, { id: 'O9', text: 'forged', source_refs: ['S1'] })
    assert.equal(rootObserve.isError, true)
    assert.match(JSON.stringify(rootObserve.content), /THALIRIS_CHILD_DISPATCH_REQUIRED/)
    assert.equal((await fixture.state(taskId)).evidence_continuity.observations.length, 1, 'the Controller cannot fabricate a child observation')
    console.log('PASS evidence association -> adapter-bound child observation -> status/judgment; task context reaches only the root; stale digest refused; human-instructed mode switch gates delegation')
  } finally { await fixture.clean() }
}


/** A finished Thaliris child cannot be continued through DSH, with the adapter loaded, unloaded or reloaded. */
async function nonResumableChild() {
  const childRequests: { tools: string[], text: string }[] = []
  const child = (answer: string) => (options: any) => { childRequests.push({ tools: (options.tools ?? []).map((tool: any) => tool.name), text: JSON.stringify(options.messages) }); return textResponse(answer) }
  // The role grants one fixture tool, one real native DSH tool (todo_write) and one name
  // this host does not provide: the dispatch must apply the resolvable grants only.
  const fixture = await setup([child('answer 42'), child('supplemental evidence read')], 'spawn', false, { roleTools: ['preset_role_tool', 'todo_write', 'not_a_host_tool'] })
  const { ctx, parent } = fixture
  try {
    const started: any = await fixture.execute(names[0]!, { goal: 'Non-resumable child', contract: selectedContract })
    // During its dispatch the Controller may send the running child supplemental evidence
    // through DSH send_message; delivery adds a message and never recomposes the child.
    const supplemental: Promise<unknown>[] = []
    ctx.on('subagent/start', (info: SubagentRunInfo) => {
      supplemental.push(ctx.subagents.sendMessage(parent, info.id, [{ type: 'text', text: 'SUPPLEMENTAL_EVIDENCE_SENTINEL' }], { signal: signal() }))
    })
    const result: any = await fixture.execute(names[2]!, { task_id: started.value.task_id, base_revision: started.value.revision, workstream: 'one-shot', role: 'Implementer', handoff })
    assert.equal(result.isError, false, JSON.stringify(result))
    await Promise.all(supplemental)
    assert.equal(supplemental.length, 1)
    const childId = SessionId(result.value.child_id)
    assert.ok(childRequests.length >= 1 && childRequests.some(request => request.text.includes('SUPPLEMENTAL_EVIDENCE_SENTINEL')), 'the mid-dispatch message reaches the child')
    for (const request of childRequests) assert.deepEqual([...request.tools].sort(), ['preset_role_tool', 'todo_write'], 'the child joins the parent preset and keeps exactly its resolvable role allowlist, including after a mid-dispatch message')
    assert.deepEqual(ctx.tools.schemas(parent).map(tool => tool.name).filter(name => name.startsWith('preset_')).sort(), ['preset_role_tool', 'preset_unselected_tool'])
    assert.equal(ctx.agents.get(childId), undefined)
    const handle = await ctx.sessionPersistence.open(childId, 'read')
    let events: any[]
    try { events = [...(await handle.read()).events] } finally { await handle.close() }
    const own = events.slice(handle.inheritedEventCount)
    const selected = own.findIndex(event => event.type === 'agent-preset/selected'), descriptor = own.findIndex(event => event.type === 'subagent/descriptor')
    assert.ok(selected >= 0 && selected < descriptor, 'DSH records the gate as the independent selection its cold resume restores')
    assert.equal(own[selected].data.agentPreset, `thaliris-dispatch-${childId}`)
    assert.equal(own[descriptor].data.mode, 'continuable')
    assert.match(own[descriptor].data.label, /^thaliris:/)
    const presetIds = (await ctx.agentPresets.list()).map(preset => preset.id)
    assert.deepEqual(presetIds.filter(id => id.startsWith('thaliris-dispatch-')), [], 'the gate exists only while its dispatch runs')
    assert.ok(presetIds.includes('thaliris'), 'the product preset stays declared')
    assert.ok(presetIds.includes(FIXTURE_PRESET), 'the selected fixture preset stays declared')
    const requests = fixture.mock.requests.length
    const refused = (error: any) => error?.code === 'NOT_RESUMABLE' && error.cause?.code === 'agent-preset/not-found'
    const refuse = async (state: string) => {
      // The model-facing continuation (send_message) and the host/UI prompt route both cold-resume through DSH.
      await assert.rejects(ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text: `continue (${state})` }], { signal: signal() }), refused, state)
      await assert.rejects(queueHostSubagentPrompt(ctx.subagents, parent, childId, [{ type: 'text', text: `continue from UI (${state})` }], { kind: 'user' }, signal()), refused, state)
      assert.equal(ctx.agents.get(childId), undefined, `a refused continuation leaves no live child (${state})`)
      assert.equal(fixture.mock.requests.length, requests, `a refused continuation runs no model step (${state})`)
    }
    await refuse('adapter loaded')
    await ctx.loader.update(fixture.entry.id, { disabled: true })
    await ctx.loader.await()
    await fixture.waitForTools(false)
    for (const name of names) assert.equal(ctx.tools.get(name, parent), undefined)
    await refuse('adapter unloaded')
    await ctx.loader.update(fixture.entry.id, { disabled: false })
    await ctx.loader.await()
    await fixture.waitForTools(true)
    await refuse('adapter reloaded')
    console.log('PASS dispatched child joins the parent preset with its exact allowlist, unchanged by a mid-dispatch Controller message; DSH refuses to continue it after dispatch with the adapter loaded, unloaded or reloaded')
  } finally { await fixture.clean() }

  // No Agent Preset registry (the headless/no-mode host): the global row must still load,
  // and it must expose no model-visible surface at all.
  const ungated = await setup([], 'spawn', false, { presets: false })
  try {
    const { ctx: host, parent: unselected } = ungated
    assert.ok(host.get('thaliris'), 'the global row loads and provides its Host service without a preset registry')
    assert.equal(host.get('agentPresets'), undefined, 'the reduced host has no Agent Preset registry')
    assert.equal(host.tools.get(names[0]!), undefined, 'no Thaliris tool is registered at the host scope')
    assert.equal(host.tools.schemas(unselected).filter(tool => names.includes(tool.name) || tool.name === observeTool).length, 0, 'an unselected session sees no Thaliris tool')
    const assembly = await host.systemPrompt.assemble(assembleContextFor(unselected, signal()))
    assert.equal(assembly.sections.find(section => section.name === 'thaliris:controller-contract'), undefined, 'no Controller prompt without the preset')
    assert.equal(ungated.mock.requests.length, 0)
    console.log('PASS without a native Agent Preset registry the global row still loads and exposes no model-visible Thaliris surface')
  } finally { await ungated.clean() }
}

async function restorationNotices() {
  const fixture = await setup([])
  const { ctx, parent, execute } = fixture
  try {
    const ids: string[] = []
    for (let i = 0; i < 6; i++) {
      const start = await execute(names[0]!, { goal: 'Restore ' + i, contract: selectedContract })
      assert.equal(start.isError, false)
      ids.push(start.value.task_id)
    }
    ids.sort()
    const read = async () => (await ctx.systemPrompt.assemble(assembleContextFor(parent, signal())))
      .contexts.find(item => item.name === 'thaliris:task-context')?.text ?? ''
    const close = (task_id: string, base_revision = 1) => execute(names[3]!, { task_id, base_revision, decision: 'Fixture accepted.' })
    const service = (ctx as any).thaliris
    const bridge = service.bridge
    let resumes = 0
    service.bridge = async (...args: any[]) => {
      const result = await bridge(...args)
      if (args[1] === 'resume') {
        resumes++
        // Close a visible task after the snapshot but before its delivery.
        if (resumes === 1) assert.equal((await close(ids[0]!)).isError, false)
      }
      return result
    }
    const initial = await read()
    assert.match(initial, /2 more ACTIVE/)
    assert.equal((await close(ids[5]!, 99)).isError, true)
    assert.equal(await read(), initial, 'a rejected close cannot clear the notice')
    assert.equal((await execute('thaliris_task_status', { task_id: ids[4] })).isError, false)
    const opened = await read()
    assert.match(opened, /1 more ACTIVE/)
    assert.ok(opened.includes('Thaliris task ' + ids[4] + ' context'))
    assert.ok(opened.includes('IDs: ' + ids[5]))
    assert.equal((await close(ids[5]!)).isError, false)
    const final = await read()
    assert.doesNotMatch(final, /more ACTIVE/)
    assert.ok(!final.includes(ids[5]!))
    assert.ok(!initial.includes(ids[0]!), 'late restoration must not revive a closed task')
    assert.equal((await close(ids[4]!)).isError, false)
    assert.ok(!(await read()).includes(ids[4]!))
    assert.equal(resumes, 1, 'status and close do not rescan the workspace')
    console.log('PASS one restore, stale close refused, omitted status and close retire notices, late snapshot cannot revive closed task')
  } finally { await fixture.clean() }
}

async function largeRestorationNotice() {
  const fixture = await setup([])
  const { ctx, parent } = fixture
  try {
    const service = (ctx as any).thaliris
    const bridge = service.bridge
    service.bridge = async (...args: any[]) => {
      const result = await bridge(...args)
      if (args[1] !== 'resume') return result
      // Simulate the bridge's bounded response without creating 37 more tasks.
      return { ...result, truncated: true, task_count: 37,
        tasks: Array.from({ length: 4 }, (_, i) => ({ task_id: 'shown-' + i, task_context: 'Context ' + i })),
        omitted_task_ids: Array.from({ length: 32 }, (_, i) => 'hidden-' + i),
        unreadable_count: 1, recovery_required_count: 1, recovery_required: [{ task_id: 'needs-review' }] }
    }
    const notice = (await ctx.systemPrompt.assemble(assembleContextFor(parent, signal())))
      .contexts.find(item => item.name === 'thaliris:task-context')?.text ?? ''
    assert.match(notice, /37 tasks were active at restore/)
    assert.match(notice, /thaliris_task_recover action list/)
    assert.match(notice, /needs-review/)
    assert.match(notice, /could not be read/)
    assert.doesNotMatch(notice, /hidden-|more ACTIVE/)
    console.log('PASS overflow is historical only and retains recovery and unreadable diagnostics')
  } finally { await fixture.clean() }
}

await largeRestorationNotice()
await restorationNotices()
await closedLoop()
await evidenceContextAndMode()
await failureAndBoundary()
await unloadActiveChild()
await nonResumableChild()
