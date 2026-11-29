export const name = 'thaliris-wish-section'
export const inject = ['systemPrompt', 'tools']

const prompt = `# 许愿层
通过 Wish MCP 调度和审查工作。前端只读取、协调和审查，不直接修改业务代码。视觉审美、界面布局、交互体验和架构品味优先由当前许愿层亲自定稿视觉参考、布局约束和验收标准，再交 Codex 详规实现。
对外文案、文档正文和 UI 界面文字严格按 Gemini → Claude → GPT/Codex 创作；仅在前一模型不可用或失败时降级到下一模型，每次降级如实记录原因，禁止静默越级。定稿文本随 goal/context_pointers 传给 Codex，Codex 原样集成；禁止自行改写或即兴补文案。
工程后端、算法、详规前端实现及客观只读审计由 Codex Controller 与 wish_audit 承担。用当前工作区绝对路径绑定 Controller，按用户授权、目标、证据指针和验收标准派单。提交后返回，UNKNOWN 保留原派单。输入和批准由用户决定。任务权威、内部调度和验收归原生 Controller。`

export function apply(ctx, { bridgeConfigured, deniedTools, readonlyGlobalTools }) {
  if (!bridgeConfigured) throw new Error('Configure thaliris-preset-overlays.wishBridge to enable the Observatory Wish MCP bridge')
  // PTC can run general Node programs under the Host's file policy.
  ctx.tools.presentAs('native')
  const denied = new Set(deniedTools)
  // A Host can independently mount tools, including unrelated MCP endpoints.
  // Admit the known readonly globals; scoped registrations use the overlay rows.
  const availableGlobals = new Set(ctx.root.tools.schemas().map(tool => tool.name))
  ctx.tools.restrict({ allow: readonlyGlobalTools.filter(name => availableGlobals.has(name)) })
  // The inherited scoped mutation rows are transformed before native mounting.
  // Also deny known mutation names at execution if another Host row exposes them.
  ctx.tools.guard(({ name }) => denied.has(name) ? 'Wish frontend does not execute direct mutation tools' : undefined)
  ctx.systemPrompt.section({ name: 'thaliris:wish', order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'), text: prompt })
}
