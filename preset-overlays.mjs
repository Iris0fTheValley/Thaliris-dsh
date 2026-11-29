import { isAbsolute } from 'node:path'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import z from '@deepseek-ai/schemastery'
import { load } from 'js-yaml'
import { DEFAULT_WISH_PRESETS, wishOverlay } from './wish-overlay.mjs'

export const name = 'thaliris-preset-overlays'

const Overlay = z.object({
  excludeModules: z.array(z.string()).default([]),
  pluginConfig: z.dict(z.dict(z.any())).default({}),
  appendPlugins: z.array(z.any()).default([]),
})
const Preset = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  order: z.number(),
  extends: z.string().required(),
  overlay: z.string().required(),
})

export const Config = z.object({
  presets: z.array(Preset).default(DEFAULT_WISH_PRESETS),
  overlays: z.dict(Overlay).default({}),
  wishBridge: z.object({
    command: z.string(),
    entrypoint: z.string(),
    home: z.string(),
    toolCallTimeoutMs: z.number().min(1).step(1),
  }),
})

const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isGroup = row => row.group === true || ['cordis:group', '@deepseek-ai/cordis-plugin-group'].includes(row.name)

function transformRows(rows, overlay) {
  if (!Array.isArray(rows)) throw new Error('Expected a Cordis plugin list')
  return rows.flatMap(row => {
    if (!isMap(row) || typeof row.name !== 'string') throw new Error('Expected a named Cordis plugin row')
    if (overlay.excludeModules?.includes(row.name)) return []
    const { name, config } = row
    // readDocument does not publish the declaring row's module resolution base.
    if (name.startsWith('.') || name.startsWith('#')) throw new Error(`Cannot inherit a relative plugin name: ${name}`)
    const override = own(overlay.pluginConfig ?? {}, name)
    if (isGroup(row)) {
      if (override !== undefined) throw new Error(`Cannot merge plugin config into a group: ${name}`)
      const children = transformRows(config, overlay)
      return children.length || config.length === 0 ? [{ ...row, config: children }] : []
    }
    if (override === undefined) return [row]
    if (config !== undefined && (!isMap(config) || Object.hasOwn(config, '__jsExpr'))) {
      throw new Error(`Cannot merge plugin config into a non-mapping config: ${name}`)
    }
    return [{ ...row, config: { ...config, ...override } }]
  })
}

/** Flatten declarations into the exact native registry definition shape before mounting any. */
export async function resolveOverlayPresets(presets, overlays, readBase) {
  const declarations = new Map()
  const resolved = new Map()
  const bases = new Map()
  for (const preset of presets) {
    if (!preset.id.trim() || declarations.has(preset.id)) throw new Error(`Invalid or duplicate overlay preset id: ${preset.id}`)
    declarations.set(preset.id, preset)
  }
  async function resolve(id, chain) {
    if (chain.includes(id)) throw new Error(`Preset inheritance cycle: ${[...chain, id].join(' -> ')}`)
    if (resolved.has(id)) return resolved.get(id).plugins
    const declaration = declarations.get(id)
    if (!declaration) {
      if (!bases.has(id)) bases.set(id, await readBase(id))
      return bases.get(id)
    }
    const { extends: base, overlay: overlayId, ...metadata } = declaration
    const overlay = own(overlays, overlayId)
    if (!overlay) throw new Error(`Unknown overlay ${overlayId} for preset ${id}`)
    const inherited = await resolve(base, [...chain, id])
    const plugins = [...transformRows(inherited, overlay), ...structuredClone(overlay.appendPlugins ?? [])]
    const rowIds = plugins.flatMap(row => row.id === undefined ? [] : [row.id])
    if (new Set(rowIds).size !== rowIds.length) throw new Error(`Duplicate Cordis plugin id in overlay preset ${id}`)
    resolved.set(id, { ...metadata, plugins })
    return plugins
  }
  for (const id of declarations.keys()) await resolve(id, [])
  return [...resolved.values()]
}

export function apply(ctx, config) {
  ctx.inject(['agentPresets', 'loader'], (host) => {
    host.effect(() => {
      const disposers = []
      const stopping = Promise.withResolvers()
      let disposed = false, pending
      const timer = setTimeout(() => {
        pending = register().catch(error => {
          if (!disposed) host.logger.warn(`preset overlays: ${error.message}`)
        })
      }, 0)
      async function register() {
        // Native YAML declarations also register during Host load. Wait off the
        // declaring fiber's activation path, then snapshot their actual documents.
        await Promise.race([host.loader.await(), stopping.promise])
        if (disposed || !config.presets.length) return
        const bridge = Object.values(config.wishBridge ?? {}).some(value => value !== undefined) ? config.wishBridge : undefined
        if (bridge && (!bridge.command?.trim() || !bridge.entrypoint || !isAbsolute(bridge.entrypoint))) {
          throw new Error('wishBridge requires a Node command and the absolute path to Observatory server/src/wish/mcp.ts')
        }
        if (Object.hasOwn(config.overlays, 'wish')) throw new Error('Overlay id wish is reserved for the built-in policy')
        const overlays = { ...config.overlays, wish: wishOverlay(bridge) }
        const definitions = await resolveOverlayPresets(config.presets, overlays, async id => {
          const document = await host.agentPresets.readDocument(id)
          return load(document.content, { schema: entryListSchema })
        })
        try {
          for (const definition of definitions) {
            if (disposed) break
            disposers.push(await host.agentPresets.register(definition))
          }
        } catch (error) {
          for (const dispose of disposers.splice(0).reverse()) await dispose()
          throw error
        }
      }
      return async () => {
        disposed = true
        clearTimeout(timer)
        stopping.resolve()
        await pending
        for (const dispose of disposers.reverse()) await dispose()
      }
    }, 'thaliris.preset-overlays')
  })
}
