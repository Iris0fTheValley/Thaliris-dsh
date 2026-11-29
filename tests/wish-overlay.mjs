import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import { load } from 'js-yaml'
import { Config, resolveOverlayPresets } from '../preset-overlays.mjs'
import { DEFAULT_WISH_PRESETS, wishOverlay } from '../wish-overlay.mjs'

const source = process.env.DSH_SOURCE
const entrypoint = process.env.THALIRIS_TEST_WISH_ENTRYPOINT
assert.ok(entrypoint && isAbsolute(entrypoint), 'Set THALIRIS_TEST_WISH_ENTRYPOINT to the Observatory server/src/wish/mcp.ts absolute path')
const presetUrl = new URL('../preset-overlays.mjs', import.meta.url).href
const readPreset = async id => load(await readFile(join(source, `packages/bundle/web-app/presets/${id}.patch.yml`), 'utf8'), { schema: entryListSchema })[0].insert[0].config
const testDeclarations = [
  ...DEFAULT_WISH_PRESETS,
  { id: 'wish-ptc', extends: 'ptc', overlay: 'wish' },
  { id: 'wish-minimal', extends: 'minimal', overlay: 'wish' },
]
const fixtures = new Map()
for (const { extends: base } of testDeclarations) fixtures.set(base, await readPreset(base))

const bridge = { command: process.execPath, entrypoint }
const layers = { wish: wishOverlay(bridge) }
const full = await resolveOverlayPresets(testDeclarations, layers, id => fixtures.get(id).plugins)
assert.deepEqual(Config({}).presets.map(preset => preset.id), ['wish-标准'])
for (const definition of full) {
  assert.equal(definition.plugins.at(-1).id, 'wish-mcp')
  assert.equal(definition.plugins.find(row => row.id === 'tool-fs').config.write, false)
  assert.equal(definition.plugins.find(row => row.id === 'tool-fs').config.edit, false)
  for (const id of ['persistent-shell', 'tool-bash', 'tool-pwsh', 'delegation', 'tool-presentation', 'tool-schedule']) {
    assert.ok(!definition.plugins.some(row => row.id === id), `${definition.id} excludes ${id}`)
  }
}
assert.ok(full[0].plugins.some(row => row.id === 'tool-fs-search'))
assert.equal(full[2].plugins.find(row => row.id === 'persona').config.complete, false)
assert.equal(fixtures.get('minimal').plugins.find(row => row.id === 'persona').config.complete, true)
const chained = await resolveOverlayPresets([
  { id: 'child', extends: 'common', overlay: 'wish' },
  { id: 'common', extends: 'standard', overlay: 'rename-config' },
], { ...layers, 'rename-config': { pluginConfig: { '@deepseek-ai/dsh-tool-fs': { readLimit: 32 } } } }, id => fixtures.get(id).plugins)
assert.deepEqual(chained.map(preset => preset.id), ['common', 'child'])
assert.deepEqual(chained[1].plugins.find(row => row.id === 'tool-fs').config, { readLimit: 32, write: false, edit: false })
await assert.rejects(resolveOverlayPresets([
  { id: 'one', extends: 'two', overlay: 'wish' }, { id: 'two', extends: 'one', overlay: 'wish' },
], layers, () => assert.fail('Inheritance cycles fail before reading a native base')), /one -> two -> one/)
await assert.rejects(resolveOverlayPresets(
  [{ id: 'derived', extends: 'base', overlay: 'wish' }], layers, () => [{ name: './group.mjs', group: true, config: [] }],
), /Cannot inherit a relative plugin name/)

const home = await mkdtemp(join(tmpdir(), 'thaliris-wish-native-'))
const ctx = new Context()
ctx.baseUrl = pathToFileURL(join(source, 'package.json')).href

function readyOnToolChange(id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error(`No native registration for ${id}`)) }, 15_000)
    const stop = ctx.on('tools/change', () => {
      ctx.agentPresets.resolve(id).then(preset => {
        clearTimeout(timer)
        stop()
        resolve(preset)
      }, error => {
        if (error.code === 'agent-preset/not-found') return
        clearTimeout(timer)
        stop()
        reject(error)
      })
    })
  })
}

try {
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AttachmentLocal, { dshHome: home })
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(FsTools, { read: false, readImage: false })
  await ctx.plugin(McpClient, {
    serverName: 'external', transport: 'stdio', command: process.execPath, args: [entrypoint],
    env: { OBSERVATORY_HOME: home }, failOnStartupError: true,
  })
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresets, { default: 'standard' })
  // Keep the actual fs/search/persona and execution rows in this reduced host.
  // The full upstream composition is checked above for all three shipped adapters.
  const representativeRows = new Set(['persona', 'tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh', 'persistent-shell', 'tool-presentation'])
  ctx.loader.builtins['agent-preset'] = AgentPreset
  const ready = readyOnToolChange('wish-minimal')
  // Put the overlay before the base declarations to exercise the startup order.
  await ctx.loader.root.update([
    { id: 'thaliris-preset-overlays', name: presetUrl, config: { wishBridge: { ...bridge, home }, presets: testDeclarations } },
    ...[...fixtures.values()].map(preset => ({
      id: `preset-${preset.id}`, name: 'cordis:agent-preset',
      config: { ...preset, plugins: preset.plugins.filter(row => representativeRows.has(row.id)) },
    })),
  ])
  assert.deepEqual(await ready, { id: 'wish-minimal' })
  assert.equal(ctx.agentPresets.defaultId, 'standard')
  const roster = await ctx.agentPresets.remoteExportList()
  assert.ok(roster.presets.find(preset => preset.id === 'standard').isDefault)
  assert.equal(roster.presets.filter(preset => preset.id.startsWith('wish-') && !preset.broken).length, 3)
  await assert.rejects(resolveOverlayPresets([{ id: 'missing', extends: 'does-not-exist', overlay: 'wish' }], layers, async id => {
    const document = await ctx.agentPresets.readDocument(id)
    return load(document.content, { schema: entryListSchema })
  }), /Unknown agent preset: does-not-exist/)

  for (const id of ['wish-标准', 'wish-ptc', 'wish-minimal']) {
    await using lease = await ctx.agentPresets.acquireScope(id)
    const document = await ctx.agentPresets.readDocument(id)
    assert.match(document.content, /@deepseek-ai\/dsh-mcp-client/)
    assert.ok(document.content.includes(entrypoint))
    const assembly = await ctx.systemPrompt.assemble({ scope: lease.key })
    const names = new Set(assembly.tools.map(tool => tool.name))
    for (const name of ['read_image', 'mcp__codex__wish_bind', 'mcp__codex__wish_send', 'mcp__codex__wish_status', 'mcp__codex__wish_events', 'mcp__codex__wish_interrupt', 'mcp__codex__wish_audit', 'mcp__codex__wish_reply']) {
      assert.ok(names.has(name), `${id} can use ${name}`)
    }
    if (id !== 'wish-minimal') for (const name of ['read', 'glob', 'grep']) assert.ok(names.has(name), `${id} retains ${name}`)
    for (const name of ['write', 'edit', 'bash', 'pwsh', 'run_code', 'terminal_open', 'mcp__external__wish_send']) assert.ok(!names.has(name), `${id} cannot use ${name}`)
    assert.match(assembly.sections.find(section => section.name === 'thaliris:wish').text, /不直接修改业务代码/)
    assert.match(assembly.sections.find(section => section.name === 'mcp:codex').text, /许愿层/)
    assert.match(assembly.sections.find(section => section.name === 'deployment:persona-prefix').text, id === 'wish-minimal' ? /helpful software engineer/ : /coding agent/)
    const label = id === 'wish-ptc' ? 'PTC' : id === 'wish-minimal' ? 'Minimal' : 'Standard'
    console.log(`PASS native Wish overlay ${label} (${id})`)
  }
  assert.doesNotMatch((await ctx.agentPresets.readDocument('standard')).content, /wish-section|write: false/)
  assert.ok(ctx.tools.get('write') && ctx.tools.get('edit'), 'Wish leaves Host/global tool registration intact')
  assert.ok(ctx.tools.get('mcp__external__wish_send'), 'Wish masks rather than removes the ambient MCP tools')
  assert.equal(ctx.tools.get('mcp__codex__wish_send'), undefined)
  assert.ok(!(await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'thaliris:wish'))
  await ctx.loader.resolve('thaliris-preset-overlays').fiber.dispose()
  await assert.rejects(ctx.agentPresets.readDocument('wish-标准'), /Unknown agent preset/)
  const unconfigured = readyOnToolChange('wish-标准')
  await ctx.loader.create({ name: presetUrl })
  assert.match((await unconfigured).broken, /Configure thaliris-preset-overlays\.wishBridge/)
  assert.equal(ctx.agentPresets.defaultId, 'standard')
  console.log('PASS native Wish overlay inheritance, real Observatory MCP tools, prompt and tool scoping, missing-base/cycle refusal, and disposal')
} finally {
  await ctx.fiber.dispose()
  await rm(home, { recursive: true, force: true })
}
