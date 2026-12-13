# Thaliris

[English](README.en.md) · [安装 DSH 插件](#安装与首次使用) · [首次启动](#快速开始)

**注意力才是最贵的资源。**

Thaliris 是一个面向 AI 编程 Agent 的**认知编排层**。它不负责把上下文压短，它要解决的是长程工作里的三个问题：

- **强模型的注意力被噪声稀释。** 探索、调试和日志不应留在负责关键判断的那条推理轨迹里。
- **原始需求和反证在交接中消失。** 一个局部“完成”的报告，不应悄悄覆盖掉此前已经发现的问题。
- **项目身份在长期工作中漂移。** 项目为什么存在、什么不能变，不应被一次次局部任务、实验或实现限制悄悄改写。

三者是一条因果链，起点是注意力稀释。为了保护关键推理，工作必须拆给上下文全新的 Agent，并跨越多个会话；拆分保住了注意力，也制造了交接边界。在一个任务之内，反证容易在边界上丢失；在任务之间，如果没有谁持有“项目是为了什么”，每次局部决定都可能把一个实现限制当成新原则，项目身份就这样一点点漂移。反过来，丢失的证据和漂移的身份又会把旧问题和噪声带回关键推理里。所以 Thaliris 不只隔离噪声，还明确规定隔离之后什么必须跨越边界、由谁持有。

> **Protect the reasoning. Isolate the noise. Isolation without amnesia.**

Thaliris 不另造 Agent Runtime，而是建在 Codex、DeepSeek Harness、Claude Code 这些 Host 的原生 Agent 能力之上，补上隔离、交接、证据连续性和项目身份这一层。

> **状态：Beta。** 在真实的复杂重构任务上，已经观察到实现者自主派发调查、Controller 发起独立审查、反证推动修复的完整链路。样本量还小，不足以证明普遍的质量或成本优势。见[实测观察](#实测观察)。
>
> **版本。** DSH plugin 0.6.9 配对 Core 0.5.3（任务状态 schema 7）。兼容的修订由 [core.lock.json](core.lock.json) 固定。升级后需重启 Host 才能加载新版本。

## 为什么不止于上下文管理

常见做法是在同一个 Agent 里管理更多上下文：压缩、检索、记忆。Thaliris 认为更大的问题不是 token 多，而是**同一条推理轨迹里互相竞争的目标太多**：既要调查又要设计、实现、调试、自审，还得记住此前的失败。

所以 Thaliris 管的是**谁来推理、带着什么推理**：

> **为每个推理上下文提供它需要的信息，不因为别的信息存在，就把它也塞进去。**

名字取自 Thalamus（丘脑，筛选并路由信息）与 Iris（虹膜，调节进入的光量）。

## 三根支柱

### 1. 认知隔离：把强模型的注意力用在刀刃上

一个长期的 **Controller** 持有用户目标、硬约束和验收标准。短期角色在全新的上下文里完成局部工作，不继承父级对话，只交回结论、来源、验证结果和会改变决策的未知项。

| 角色 | 做什么 |
| --- | --- |
| Investigator | 在选定范围内调查事实，返回来源、矛盾与未知项 |
| Implementer | 实现已确定的方向并完成验证 |
| Focused Implementer | 处理设计与实现高度耦合的问题，直到核心语义收敛 |
| Reviewer | 可选的独立只读挑战，用证据检验候选方案 |
| Reasoning Specialist | 当问题框架或决策依据可能改变方向时独立挑战它；不实现、不做大范围事实收集 |
| Curator | 在保留来源的前提下整理选定的可复用知识 |

角色按需选用，不是固定流水线。单 Agent、Controller 直接执行或委派都合法。不同角色可以配不同能力的模型：强模型只放在真正需要它的关键节点上。

### 2. Evidence Continuity：隔离，但不遗忘

隔离最大的风险是：审查者发现的反例，经过几轮交接和修复后，被一句“测试通过”悄悄淹没。Thaliris 用这几条规则防止这件事：

1. **反证会被登记。** 子角色发现的事实如果改变了局部结论、局部验收或关键未知项，就记录为一条 observation，附带来源、交接链路和它关联的用户需求。
2. **反证保持可见，直到被明确处置。** 在 Controller 针对当前候选，把每条相关需求明确判定为 *已满足 / 未知 / 需修复 / 已不再相关（并说明理由）* 之前，这条 observation 会在后续交接中持续出现。读过、转发过、确认收到都不算处置。
3. **新的好消息不能顶掉旧的坏消息。** 之后出现测试 `PASS`、Reviewer `READY`、子代理 `Completed` 或 Core `DONE`，都不能让此前的“需修复 / 未知”自动退场；Controller 必须显式引用并回应那条旧依据。
4. **在下判断之前重新呈现。** Adapter 在把子代理结果交给 Controller 时，同时附上仍未处置的关键证据，赶在它做下一次“是否完成”的判断之前。这一步不需要额外的 Agent、固定阶段或轮询。
5. **历史只追加，不改写。** 旧的观察和判断保留为历史，但不会自动被当作当前事实。

Core 只负责保存这些链接和只追加的历史，不判断什么重要；“重要不重要、是否满足需求”始终由 Controller 判断。

```text
Reviewer 发现反例 ──► observation（来源 + 关联需求）
                          │
     后续修复、测试 PASS、子代理 Completed …   ← 都不能让它消失
                          │
Controller 明确处置：已满足 / 未知 / 需修复 / 已不再相关
```

### 3. 语义归模型，机械归 Thaliris

机械层负责原生 Agent 身份、来源、版本、连续性和有界检索；语义判断交给模型。结论都带来源（文件 hash、Git blob、测试观察）；freshness 只说明这些来源没变，不说明所有依赖都没变。证据不足时保持 `UNKNOWN`，不把推测升级为确认。

## 核心设计：四类状态，各负其责

隔离之后，跨越 Agent 和会话边界的不是对话历史，而是四类显式状态。它们回答不同的问题，变更方式不同，也互不替代：

| 状态 | 回答什么 | 谁能改变 | 怎样跨 Agent、跨会话传递 |
| --- | --- | --- | --- |
| **项目身份**（`.project-identity/`，可选） | 项目为什么存在；哪些身份、不变量、原则、方向与非目标不能被低层工作悄悄改写 | 只能是人类所有者明确决定、由 Controller 记录的 amendment；证据只能对它提出 challenge | 随仓库进入 Git，跨所有任务与 Host；Controller 只看到一行摘要并按需读取，子角色只有在 Controller 把选定条目写进 handoff 时才看到 |
| **单次任务授权**（Task Authority） | 这一次任务里用户选定的意图：目标、范围、硬约束、验收标准与执行模式 | 任务开始时由 Controller 依据用户指令确立并冻结；改目标、范围、验收或模式都需要用户的新决定；子角色不能确立、扩大、改写或重新激活它 | 由 Adapter 锚定在仓库之外，中断与重连后仍然有效；它是 Controller 记录的用户意图，不是对 Host 所有者的认证，也不包含维护 live Host 的权限 |
| **证据**（任务 ledger） | 这一次任务里发现了什么、依据什么来源、关联哪条需求、Controller 如何处置 | 子角色登记 observation，只有 Controller 判断；历史只追加 | 绑定 Task ID 与 handoff 链；未处置的关键证据在 Controller 下一次判断前重新呈现，压缩、恢复或换会话接续任务后依然存在 |
| **长期知识**（`.agent-memory/`、`.milestones/`） | 已经学到、值得以后复用的项目知识与长期进度 | Controller 选择后写入，或交给 Curator 依据选定材料整理；带来源与 freshness | 随仓库保存，经 INDEX 按需检索；记录下来不等于自动塞给每个角色 |

自上而下，项目身份约束一个个任务，任务授权约束这一次工作，证据检验当前候选，长期知识保存学到的东西。下层可以质疑上层，但不能悄悄改写它：证据推不翻任务授权，任务里的结论不会自动升级为项目身份，修改项目身份也不会改写正在运行的任务已经冻结的授权。没有项目身份的项目照常运行，不会被阻塞或催促。

## 组成

| 部分 | 职责 |
| --- | --- |
| [Thaliris Core](https://github.com/Iris0fTheValley/Thaliris/blob/main/README.md)（共享 Core） | Task ID 与任务记录、任务授权、observation / judgment 链接、证据与 freshness、项目记忆、里程碑、项目身份、CAS 写入与回滚 |
| [Thaliris-codex](https://github.com/Iris0fTheValley/Thaliris-codex) | Codex 原生集成：Fresh Child、角色 profiles、原生 Agent 身份与生命周期、证据重新呈现 |
| [Thaliris-dsh](https://github.com/Iris0fTheValley/Thaliris-dsh/blob/main/README.md) | DeepSeek Harness 插件：Workspace/Session/Agent 集成、可选 Memory |
| [Thaliris-claude](https://github.com/Iris0fTheValley/Thaliris-claude/blob/main/README.md) | Claude Code 插件：Controller skill、角色子代理、Hooks 原生身份绑定与证据重新呈现 |

只有一套共享 Core。Core 不运行模型、不调度 Agent、不认证调用者；原生执行由各 Adapter 负责。

## 角色能力与推荐模型

> **绝对不要用小模型或低能力模型做控制层（Controller）。** 省钱应当来自把窄任务交给更便宜的子角色，而不是降级 Controller。Controller 的失误不会被子代理纠正，只会被放大：实测中，弱 Controller 会跳过受管流程、在隔离拒绝后退回单代理，或在审查反证仍未处置时就判定完成。

Controller 必须同时具备以下能力，每一项都很重要：

| 能力 | Controller 要回答的问题 |
| --- | --- |
| Global Coherence 全局一致性 | 做了几十上百步以后，是否还记得为什么要做这件事？ |
| Strategic Planning 战略统筹 | 能不能从最终目标反推路径、识别依赖、分配资源，而不是只看下一步？ |
| Retrospective Reasoning 回溯推理 | 能不能从历史决策中定位根本错误，而不是反复修补表象？ |
| Metacognitive Monitoring 元认知监控 | 能不能发现自己正在跑偏、重复劳动，或者陷入不可能完成的任务？ |
| Prospective Reasoning 前瞻推理 | 能不能预测当前决定对后续阶段的影响，主动避免未来的结构性问题？ |
| Adaptive Replanning 动态重规划 | 当原计划失效、条件变化时，能否重新组织全局工作，而不是机械延续旧计划？ |

各角色需要的能力与推荐模型：

使用 Astra（包括省略模型时的默认路由）需要用户在当前任务中明确授权。Controller 的模型由 Host 或用户选择。

| 角色 | 需要的能力 | GPT（Codex） | Claude（Claude Code） |
| --- | --- | --- | --- |
| Controller | 上述六项；整合原始目标、验收标准与证据，判定产品验收 | gpt-6.3-astra（high 或以上） | Opus |
| Investigator | 在选定范围内广泛、准确地收集事实与来源，说明已覆盖与未覆盖范围 | gpt-6-luna（max） | Sonnet |
| Implementer | 在已确定的方向内实现、验证并修复普通缺陷，直到确定性收敛 | gpt-6-luna（max） | Sonnet |
| Focused Implementer | 对耦合的不变量持续推理，吸收运行反馈直到语义收敛 | gpt-6.3-astra（high） | Sonnet 或 Opus，由 Controller 按任务难度选择 |
| Reviewer | 独立挑战已收敛的候选，跨边界寻找反证，不被作者的框架带偏 | gpt-6.3-astra（high） | Opus |
| Reasoning Specialist | 质疑问题框架、因果模型和决策依据 | gpt-6.3-astra（high） | Opus |
| Curator | 依据选定材料精确整理长期知识与 INDEX | gpt-6-luna（max） | Sonnet |
| Verifier（Codex 兼容角色） | 只读检查验收证据、修改边界与同步 | gpt-6-luna（max） | — |

推荐值是起点，不是质量保证。角色与执行模型相互独立；实际运行的模型以 Host 的观测为准，而不是配置文件。

这些只是推荐。为每个角色选择模型是 Controller 的职责，在用户写入任务的约束之内可以自由选择；在 Adapter 支持时（如 Claude Code 的 `register-role`），Controller 也可以注册新角色。用户也可以让 Controller 独自完成全部工作：是否委派、委派多少，由用户决定。

## 实测观察

**这项基准测什么：** 我们有意挑了一个很难的单轮重构任务：桌面与 WebUI 共享 Live2D 行为，涉及模型选择、语音/动作队列和退出生命周期。比较的不是候选还剩几个 bug，而是原始需求能否持续约束调查、方案收敛、实现和验证，尤其是检查是否覆盖真实消费者路径、反证是否推动方案修正。A/B 是单代理样本，C/D 提供协作执行对照。

**结果要这样读：** 冻结候选接受独立产品后审；表中把原运行内的独立审查/修复与冻结后的后审分开。A/B 的原运行没有独立 Reviewer；它们后来接受 GPT-6.1 Sol/high 独立后审，不能算作组内自审或修复。A/B 保留原报告的高/中严重度标签和 V3 覆盖不足结论，不换算为本表的 P1/P2。各样本都有未闭合的需求，其中一些在起始代码里已经存在；缺陷数量不是质量总分。

| 样本（原执行日期） | 执行方式 | 原运行内独立审查/修复 | 冻结后独立后审结果 | P1 | P2 | 用时 | API 等价费 |
|---|---|---|---|---:|---:|---:|---:|
| A · 10/03 | 单代理 Sol/medium | 无 | 10/14–15：NOT_READY；1 高、2 中，另有 V3 renderer 覆盖不足 | — | — | 21.6 分 | $0.88 |
| B · 10/03 | 单代理 Luna/xhigh | 无 | 10/14–15：NOT_READY；2 高、3 中 | — | — | 54.1 分 | $0.23 |
| C · 10/14 | Luna 多代理 | 有，局部 | NOT_READY | 2 | 3 | 57.1 分 | $0.46 |
| D · 10/14 | Sol + Luna 多代理 | 有 | NOT_READY | 1 | 2 | 40.4 分 | $2.62 |
| C · 10/19 | Luna（派发被拒，回退单代理） | 无 | NOT_READY | 3 | 3 | 19.8 分 | $0.22 |
| **D · 10/19** | **Sol + Luna 原生多代理** | **有，两个反证触发修复** | **PARTIALLY SUPPORTED / NOT_READY** | **0** | **3** | **34.4 分** | **$2.91** |

表中费用是 API 等价参考值，用于比较，不是实际账单。A/B 的原执行日期是 2026-10-03，冻结后才于 10/14–15 接受 GPT-6.1 Sol/high 独立后审；表中的高/中标签沿用原报告，没有换算为 P1/P2。

A 在 16:46 UTC 已形成共享行为策略加渲染器适配的跨端方向，随后把桌面音频等待和 WebUI 片段调度问题纳入实现；其最终相关 Python 套件报告 92 passed/1 deselected，前端 7 files/20 tests，build 和 lint 均退出成功。后审仍发现桌面转换入口会用 Sakiko costume 覆盖显式选择的自定义模型，Web 无音频呈现只保留最新动作。这说明较早形成整体方向、完成局部验证，仍可能遗漏实际消费者路径。B 花了更长时间做广泛调查，16:59 UTC 才明确列出缺口和共享目标/renderer 方案；之后修正测试夹具与 lint，并完成 84 个 Python、16 个前端测试和 build/lint。后审仍复现角色状态与取消 ingress 未完整消费、bye 未停止正在播放的音频，显示更多投入和通过的局部测试也没有闭合事件链与生命周期一致性。两次后审都是独立评估，不是 A/B 原运行中的 Reviewer。

因此，A/B 与 C/D 对照的是调查、方案收敛、原始需求保持、验证方案和反证后的修正；不是比较冻结后剩下多少个 bug。

**D · 10/19 发生了什么：**

```text
Controller 把耦合的设计与实现交给 Sol
  → Sol 自主派 Luna 调查运行时支持与测试边界
  → Sol 交回局部候选
  → Controller 没有把“局部完成”当作结束，发起独立审查
  → Reviewer 找到两个推翻局部结论的反例：
      · 用户显式选择的模型会被桌面旧规则覆盖
      · 退出告别指令可能在事件通道关闭后才发出
  → Controller 采纳反证，派修复与回归
```

D · 10/19 的独立外部后审没有发现 P0/P1，但报告了三类 P2，结论为 PARTIALLY SUPPORTED / NOT_READY，不构成完整产品验收。三类反例是：取消后到达的预入队片段仍可恢复播放；shutdown bye 后在途 producer 仍能发布，独立前端复现也会接受之后的片段；Web 按版本选择嘴型参数名，无法驱动拼写与版本默认值不同但实际受支持的别名，桌面按实际 parameter IDs 选择。过程中的原生代理状态冲突按 Codex 原生生命周期异常处理。

这正是 Thaliris 要验证的能力：**局部成功不等于全局结束，反证会实际改变后续工作。**

**C · 10/19 不是一次成功的多代理运行：** Luna 请求把整段对话历史传给子代理，被 Fresh Context 规则正确拒绝；它没有改用独立上下文重新派发，后续退回单代理完成。这个结果说明隔离保护在起作用，也显示关键调度节点需要足够强的模型。

**目前还不能证明的：** 每行都是单次运行，各批次的 Host 与模型 effort 不完全一致，不是单变量实验；混合配置总成本更高；D · 10/19 中审查与修复阶段的反证虽然实际推动了修复，但没有全部登记为正式 observation，Evidence Continuity 的持久化链路仍在完善中。详见 [ABCD 基准](https://github.com/Iris0fTheValley/Thaliris/tree/main/benchmarks/abcd) 与[基准协议](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-benchmark-protocol.md)。

## 快速开始

1. 在 DSH 的 **Plugins** 页面安装 `github:Iris0fTheValley/Thaliris-dsh`，然后重启 DSH。命令行安装、版本要求和离线包见[安装与首次使用](#安装与首次使用)。
2. 在目标工作区新建**空白会话**，从模式选择器选择 **Thaliris**。无需更改默认模式，也无需单独安装 Core 或创建示例任务。
3. 直接说出要完成的工作。首次调用 Thaliris 工具时，插件会自动准备 Core。若已有其他工作区绑定，请在 **Thaliris → 上下文** 中检查目标工作区并保存更改。

若看不到 Thaliris，检查 **Settings → Agent presets** 中的注册状态。若首次准备失败，打开 **Plugins → Thaliris → 常规**，按错误旁的恢复建议操作后重试。

## 不是什么

不是 Agent runtime、工作流引擎、固定多代理流水线、向量数据库或 RAG 系统、全仓自动总结器，也不能替代源码、测试、编译器和运行时行为。

删除 Thaliris，底层开发流程也不应因此变得不正确。

## 延伸阅读

- [DESIGN.md](https://github.com/Iris0fTheValley/Thaliris/blob/main/DESIGN.md) — Core 架构与契约
- [路由协议](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-routing-protocol.md) — 路由、交接、Evidence Continuity、等待与验收
- [任务授权契约](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-task-authority.md)
- [提示词归属与研究动机](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-prompt-design.md) — 含相关文献
- [角色说明](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-role-packs.md) · [分包与 API 边界](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/host-neutral-packaging.md)

## DSH 原生集成

@thaliris/dsh-plugin 将 Thaliris task records 和 Controller 工具接入 DeepSeek Harness。它使用 DSH 原生 Workspace、持久 Session、Agent/subagent、Settings、model catalog、Plugin Manager 和 lifecycle，并通过 Python bridge 调用单独安装的 Thaliris Core（当前配对 Core 0.5.3，见 [Core baseline](CORE-BASELINE.md)）；本仓库不复制 Core 或 Codex adapter。

自 0.5.0 起，插件以**可选的原生 Agent Preset 模式**接入：安装后 Thaliris 只是出现在 DSH 的原生 Agent Preset 列表里，默认不选中、也不是默认模式；未选择 Thaliris 的普通会话不会获得 Controller 提示词、任务工具或动态任务上下文。选择与默认完全使用 DSH 原生交互，不需要第二套开关。

DSH 的策略页配置角色提示词、模型路由、工具、Workspace 和 Memory。初始角色模板（Investigator、Implementer、Focused Implementer、Reviewer、Curator、Reasoning Specialist）采用 inherit 路由、不固定模型，并按角色能力授予精选的 DSH 原生工具（只读角色只拿到读取类工具，见[原生角色工具权限](#原生角色工具权限)）；路由模式为 inherit、fixed 或 allowed。模板变更不会覆盖已经保存的用户角色记录；角色通过编辑这些用户自有记录来调整，而不是由 Controller 调整。Workspace 精确绑定和持久 root Session 是任务关联的一部分，单凭仓库路径不会恢复旧任务。

原生 root Controller 获得以下工具，子代理永远看不到它们：

| 工具 | 用途 |
| --- | --- |
| `thaliris_task_start` / `thaliris_task_inspect` / `thaliris_task_close` | 确立选定意图、查看显式选定的任务、在 Controller 自行判断后记录机械 DONE |
| `thaliris_workstream` | 以角色、有界 handoff、可选模型路由与 reasoning effort（Controller 在隔离与分工之后，选择适合该工作集的最便宜允许路由和最低 effort）、可选 evidence association 派发一个全新子代理；reservation 记录所选路由和派发时角色的摘要 |
| `thaliris_reconcile` | 依据原生终止证据检查或调和崩溃遗留的 reservation；UNKNOWN 不会自动释放；`dispose`（需 reason）是 Controller 的显式释放，记录为 disposed/UNKNOWN，绝不记为 completed |
| `thaliris_task_recover` | 显式恢复 authority 锚点：列出需要恢复的任务及本 Workspace 其他 root 可接管的任务；`TASK_AUTHORITY_STATE_CHANGED` 后 `rollback`；按用户指示将本 root `attach` 到 ACTIVE 任务（台账已变时用 `attach-and-rollback`）。需 reason 与 authority 摘要 CAS，从不自动执行 |
| `thaliris_task_status` | 默认紧凑状态（revision、routing、计数、有界记录、未完成的 dispatch、authority 摘要与模式、未决 evidence 摘要）；`view: "full"` 返回完整状态包，`since_revision` 附加有界变更提示。已结束的 dispatch 是 append-only 的 `dsh-dispatch` Core record，不占用 routing state |
| `thaliris_task_context` | 记录事实、决策、进展、待办与 milestone；压缩或恢复后，有界摘要会作为 DSH dynamic context 重新提供 |
| `thaliris_task_register` / `thaliris_task_judge` | 登记不透明的需求；以精确的 observation 引用记录需求判断，可单条或以 `judgments` 原子批量提交。结果携带新 revision 与未决 evidence 摘要；revision 冲突会返回 Core 的 code、recovery 与 `changes_since` |
| `thaliris_task_mode` | 在真实的人类指令下切换 execution mode，使用 revision 与 authority 摘要 CAS，且需先解决进行中的工作 |
| `thaliris_task_identity` | 读取项目 identity（`action`：`status`；`get` 某个版本、选定条目、单个 amendment 或 challenge；`trace` 已登记关系）；没有 identity 是正常情况 |
| `thaliris_task_identity_amend` / `thaliris_task_identity_challenge` / `thaliris_task_identity_relate` | 依据人类所有者的决定记录显式 amendment、记录或驳回 challenge、登记或撤回目的关系（仅 Controller） |
| `thaliris_task_identity_note` / `thaliris_task_identity_suggest` | Core 0.5.2：记录、撤回或列出用户明确长期表述的原话 basis note；按 session、workspace、project 或 global 范围开关主动提议偏好（仅 Controller；无需 ACTIVE task） |

带 evidence association 派发的子代理会额外获得 `thaliris_observe`；adapter 把每条 observation 绑定到该次派发的 handoff、candidate、requirement refs 以及已绑定的原生子代理，派发结束即失去该授权。Controller 不能代写子代理的 observation，子代理也不能登记、判断或切换模式。已派发的子代理在 Settings 之后变更时仍保持派发时绑定的角色（提示词、工具、memory 授权）。模式切换不会扩大子代理的角色或授权；delegated 派发要求 delegated 模式。

### 项目 identity

Core 0.5.0 增加项目级 identity 层：一份带版本、纳入仓库跟踪的声明，说明项目为何存在、哪些内容不得被静默更改，存放在 `.project-identity/`，只能经人类所有者决定后的显式、可追溯 amendment 修改。它独立于 Task Authority（单个任务冻结的意图）、Memory Provider 与 milestone；amendment 不是 memory proposal 或 approval，也绝不改写运行中任务已冻结的 contract。bridge 只向原生根 Controller 暴露 Core 的读取操作（status、get、trace）和三类写入（amend、challenge、relate）；六个 `thaliris_task_identity*` 工具带 `thaliris_task_` 前缀，因此角色的工具授予永远不能包含它们，并且位于所有已派发子代理的 deny 列表中。写入沿用与其他写入相同的任务 revision CAS，actor 取自 adapter 绑定的原生 Controller 身份，且不会推进任务 revision。存在 identity 时，动态任务上下文会增加 Core 的一行摘要；不存在时一切照旧，也不会阻塞任何事。子代理只有在 Controller 把选定条目引用进 handoff 时才会获得 identity 内容。本 adapter 没有路径级的子代理写入防护：子代理对 `.project-identity/` 的改动只能事后发现（Core 报告 `UNRECORDED_CHANGE` 或 `INVALID`，Git diff 可见），而无法被阻止。详见 Core 的 [Project Identity](https://github.com/Iris0fTheValley/Thaliris/blob/main/docs/thaliris-project-identity.md) 文档。

Memory 是独立可选能力，默认关闭。可单独安装 memory capability 和本地文本 provider；task routing 和 close 无需启用 Memory 或 client UI。没有 embeddings/vector RAG 或自动检索；Memory 读取受授权控制，写入遵循用户许可和 Core task 检查。详细边界见[能力说明](CAPABILITIES.md)和[客户端契约](CLIENT-CONTRACT.md)。

## 安装与首次使用

DSH plugin 0.6.9 在 `engines.dsh` 中声明接口范围 `>=0.2.1-rc.2 <0.2.2-0`：已发布的 `0.2.1-rc.2` 与 `0.2.1-rc.3` 均可直接安装，不需要精确版本豁免，也不要求固定 revision；更早的 DSH（如 `dsh-v0.2.1-alpha.1`）请使用 DSH plugin 0.3.2。安装不需要手工打包、填写绝对路径或编辑 profile；`lib/client.js` 等产物随包发布，包内没有 install hook。

### 作为普通 DSH 插件安装

**Desktop / Web（图形界面，推荐）**

1. 打开 DSH 的 **Plugins** 页面从 GitHub 安装，或新建会话后在模式选择器切到 **Creator mode**，让模型用原生 `plugin_manager` 安装同一地址：`github:Iris0fTheValley/Thaliris-dsh`。
2. 安装完成后**重启 DSH**，再打开一个会话检查 Settings → Agent presets 中是否出现 Thaliris。
3. 离线或固定版本时，也可用本地 artifacts 安装（三个包一起）：`dsh plugin --profile <profile> add <thaliris-dsh-plugin-0.6.9.tgz> <thaliris-dsh-memory-0.2.0.tgz> <thaliris-dsh-memory-local-0.2.0.tgz>`，然后重启 Host。

**Web / headless（命令行）**

```sh
dsh plugin --profile web add github:Iris0fTheValley/Thaliris-dsh
```

安装后同样需要重启对应的 host。

> **安装地址。** 规范安装地址是 `github:Iris0fTheValley/Thaliris-dsh`（默认分支，0.5.0 起）。需要固定版本时使用 release tag，例如 `github:Iris0fTheValley/Thaliris-dsh#v0.5.0`（Desktop Plugins 页面填入同一地址）。

原生限制需要如实了解：

- `plugin_manager` 只在 **Creator mode**（`cordis` preset）里可用；普通 Standard 会话**没有**安装工具。所以“让模型安装”必须先切到 Creator mode。
- 安装、升级、禁用、移除都是宿主进程的插件变更：应**重启 DSH** 使其确定生效。原生 manager 通常返回 `restart-required`；原因可能是 `unmanaged-plugin`（变更触达的是在插件列表之外运行的插件——Thaliris 的 Agent Preset 由插件在运行时注册）。
- 通过 npm 安装的 `dsh` CLI **不能**管理 Desktop 专属 profile（会报 `profile "desktop" is managed exclusively by the Electron application`）。Desktop 请在 Plugins 页面操作，或完全退出 Desktop 后使用 Desktop 自带的 CLI。
- 从 GitHub 安装需要主机能访问 GitHub，并具备 git 与 pnpm（Desktop 使用其内置 pnpm）。

### 首次使用：自动准备 Core 运行时

安装并重启后插件已经加载。Thaliris 模式在安装、启用或未选择的会话里都不做 I/O；真正使用 Core 的**第一次 Thaliris 工具调用**会按需准备运行时（也可由设置页的人为动作触发）。不需要单独安装全局 Python：优先使用 DSH 自带的 CPython（Desktop 随附），没有时回退到 PATH 上 ≥3.11 的 CPython；不需要 pip、构建后端或任何第三方全局工具，Node 由 DSH 自身提供：

1. 检测 Python：显式配置 → `THALIRIS_PYTHON` → `%DSH_HOME%\dsh-runtimes\*\dependencies\python`（DSH Desktop 自带 CPython 3.12）→ PATH 上的 `python3`/`python`；要求 CPython ≥ 3.11。
2. 在 authority 目录下创建 `--without-pip` 的隔离 venv。
3. 用 Node `fetch` 下载 `core.lock.json` 固定的 Core 源码 tarball，先校验 SHA-256，再以纯拷贝方式安装（无 pip、无构建后端、无全局工具）。
4. 在 venv 中验证 Core 版本与 state schema，并原子写入 `runtime.json`。

首次调用在 bridge 超时（默认 30 秒）内等待准备完成。如果另一进程正在安装 Core，准备流程最多等待 25 秒，校验已发布的运行时后再复用。准备期间修改运行时路径会触发重新校验。准备失败时插件仍保持加载，设置页会给出恢复建议。

如果宿主通过编号的 Git 环境变量临时配置 HTTP 或凭据，DSH 可能只传递部分变量，导致本地 Git 无法识别工作区。插件会在启动 Core 子进程时自动移除仅含这两类设置的完整批次。宿主、其他工具和 Git 配置文件保持原样。混合或不完整的批次仍按原有规则检查，不会把识别失败的仓库当成普通目录。

普通派发在同一次 Core 调用中检查任务并登记子任务。选用了记忆内容时，会先独立核对权限，再读取记忆。两条路径都会在启动子任务前加锁核对版本和委派模式。

重启后，会话会从整个任务目录里找回属于自己的活动任务，自动展示最多四份摘要。最多另有 32 条时，提示只统计还没展示的任务。成功读取摘要或关闭任务后，提示随之更新，无需重新扫描。超过此范围时只标明恢复当时的总数，当前清单可随时查询。其他会话的任务正文不会带入。恢复列表按任务 ID 排序，每页分别显示最多 16 个本会话任务、待恢复任务和可接管任务。Controller 可将返回的 `next_page` 作为 `thaliris_task_recover` 的 `list` 操作的 `page` 继续查看。想找特定任务时，可直接说「找回目标里有交接的任务」。助手可调用 `thaliris_task_recover({action:"list", query:"交接"})`。先按完整目标或任务 ID 做不区分大小写的字面子串匹配，再分页。翻页时沿用同一关键词。摘要只显示目标的前 200 个字符。搜索和翻页只读，不会接管或回滚任务。

- authority 目录默认 `%USERPROFILE%\.thaliris\<profile>`（Linux/macOS 为 `~/.thaliris/<profile>`），必须在 Workspace 之外，路径上不能有符号链接或 junction。
- 在 **常规 → 首次运行设置** 查看状态和准备进度。展开 **运行时详情** 查看固定 Core 版本、Python 和 Core 路径、授权目录及最近验证时间。打开页面只读取状态。可点击“准备 Thaliris 运行时”提前准备，或点击“刷新设置状态”重新读取。准备或复检期间，进度会自动更新，无需反复刷新。期间若保存了新的运行时路径，操作结束后页面会自动读取新配置的状态。
- 手动覆盖在“手动运行时路径（可选）”中编辑：`pythonExecutable`、`corePath`、`authorityDirectory` 与 policy 一起经原生 Settings 的修订栅栏保存；清空字段即恢复默认，非绝对路径会被拒绝。路径仍在草稿中时，准备和重新检查会暂停。保存后点“重新检查运行时”让主机校验覆盖值。
- 离线环境可把与 `core.lock.json` 匹配的 tarball 放到本地，并用 host 进程环境变量 `THALIRIS_CORE_TARBALL` 指定。
- 常见失败代码都带恢复文本：`THALIRIS_PYTHON_NOT_FOUND`、`THALIRIS_PYTHON_VERSION_UNSUPPORTED`、`THALIRIS_SOURCE_FETCH_FAILED`、`THALIRIS_SOURCE_HASH_MISMATCH`、`THALIRIS_CORE_VERIFY_FAILED`、`THALIRIS_CORE_VERSION_MISMATCH`、`THALIRIS_AUTHORITY_UNSAFE`、`THALIRIS_RUNTIME_PROVISIONING`。插件始终保持加载，设置页仍可打开。

**Workspace 自动绑定只在一种情况下发生：** `policy.workspaces` 为空，并且当前 Workspace 的持久 root Session 明确选择了 Thaliris 模式。此时插件把该 Workspace 的 native id 与 canonical root 追加为一条启用绑定（只写一次，并在设置页/诊断中报告）。列表非空时绝不自动追加，未选择 Thaliris 的会话也永远不会触发绑定。Thaliris 设置页 → 上下文（Context）会显示每条绑定，并给主机报告的自动绑定加上“首次使用 Thaliris 时自动绑定”标记；其余情况在那里手工选择准确的 native Workspace ID 与 root 绑定。注意该设置页拿不到真正的“当前 Workspace”，因此“绑定最近使用的工作区”按原生 Workspace/Session 快照选择会话活动最新的 Workspace；它只暂存绑定，保存后才写入。任务授权锚定在（root Session id, Workspace id）上：新建会话或 Workspace 重新注册后，旧任务不会自动恢复。

### 选择模式与设置默认

- 安装并重启后，Thaliris 出现在原生 **Agent Presets** 列表（Settings → Agent presets，以及新会话的模式选择器）的 **Custom** 分组，preset id 为 `thaliris`、显示名 `Thaliris`、order 10，排在四个内置模式之后；它**不是当前选择，也不是默认模式**，默认仍是 `standard`，普通会话行为不变。
- 为单个会话选择：新建会话时在模式选择器选 Thaliris。DSH 只允许在空白会话上切换模式；已经开始（或完成过 turn）的会话不能在原地切换。
- 设为默认：Settings → Agent presets → “Set as new task default”；或在 Thaliris 设置页 → 常规 → “Agent 预设和新会话默认值”里查看预设健康状况（正常 / 已注册但不可用 / 未注册）、原生默认值、已保存的覆盖与最终生效默认值，并用“将 Thaliris 设为新会话默认预设”/“恢复原生默认值”两个显式动作写入原生 `agent-preset-registry.selectedDefault`（与 DSH 自己的模式选择器相同的调用，带 Settings 修订栅栏）。页面加载时不会写任何默认值。默认只影响**新**会话，已有会话永远不会被重新组合（它们的 `agentPreset` 不变）。
- **悬空默认风险**：把 Thaliris 设为默认后，如果禁用或移除插件，保存的默认会指向不存在的 preset，未命名的新会话创建会失败（`agent-preset/not-found`），DSH 自身不会自愈。设置页在该状态下显示警告与修复提示（“恢复原生默认值”即可修复）；禁用/移除前请先恢复为原生默认值（通常是 `standard`）。
- headless 没有 Agent Preset registry：那里不会出现模式，插件仍能加载，普通会话行为不变；Thaliris 模式只存在于支持 Agent Preset 的 Web/Desktop 宿主。

### 许愿层预设

`wish-标准` 继承已安装的 Standard 预设，保留原有文件、图片和搜索只读工具，通过本地 Codex / Observatory Wish MCP 调度与审查工作。预设移除文件写入、编辑和原生命令执行工具，包括 PTC 代码执行入口。许愿提示词作为独立段落加入，保留原有角色文本。任务权威由原生 Controller 持有。

在 profile 的 `thaliris-preset-overlays` 行配置 `wishBridge`，指定 Node 可执行文件及 Observatory 的 `server/src/wish/mcp.ts` 绝对路径。可选的 `home` 指定 Observatory 状态目录。[配置示例](cordis.patch.example.yml) 将 MCP 超时设在 Observatory 的 65 秒请求上限之上。未配置时，DSH 会把许愿预设列为不可用。在 Settings → Agent presets 确认健康后，可以在新建会话时选择，也可以显式设为新会话默认预设。

在 `presets` 数组增加 `{ id: wish-ptc, extends: ptc, overlay: wish }` 或 `{ id: wish-minimal, extends: minimal, overlay: wish }` 即可复用同一套策略。该数组替换内置声明，需要保留 `wish-标准` 时一并列出。额外的 `overlays` 可声明 `excludeModules`、`pluginConfig`（按模块名浅合并配置）和 `appendPlugins`。加载覆盖行时读取原生 registry 的基础预设。缺少基础预设、循环继承和继承相对模块路径均会导致解析失败。修改基础预设后重启 DSH，使新许愿会话使用最新组合。

沿用原生测试环境，并将 `THALIRIS_TEST_WISH_ENTRYPOINT` 指向 Observatory 入口，运行 `npm run test:native -- wish-overlay.mjs`，在隔离的原生 registry 中验证继承与真实 stdio 桥接。

### 原生角色工具权限

角色模板不再把 `tools` 留空，而是按角色能力授予一组精选、版本稳定的 DSH 原生工具。派发时只保留角色记录允许、且当前宿主 catalog 里真实存在的工具；未知名字会被过滤并记录诊断，不会让子代理创建失败。`thaliris_task_*`、`thaliris_workstream`、`thaliris_reconcile` 等 Controller/管理工具永远不会成为角色授权。

| 角色 | 原生工具授权 |
| --- | --- |
| Investigator | `read`, `glob`, `grep`, `bash`, `pwsh`, `job_list`, `job_output`, `web_fetch`, `web_search`, `todo_write`, `skill` |
| Implementer / Focused Implementer | `read`, `write`, `edit`, `glob`, `grep`, `bash`, `pwsh`, `job_list`, `job_output`, `job_kill`, `terminal_list`, `terminal_open`, `terminal_read`, `terminal_send`, `terminal_signal`, `terminal_close`, `web_fetch`, `web_search`, `todo_write`, `skill`, `present` |
| Reviewer / Reasoning Specialist | `read`, `glob`, `grep`, `web_fetch`, `web_search` |
| Curator | `read`, `write`, `edit`, `glob`, `grep`, `todo_write`, `skill` |

Reviewer 与 Reasoning Specialist 的职责是独立挑战候选与问题框架，不是改代码：它们只拿到读取类工具，没有 `write`/`edit`、没有 shell、没有后台任务和终端，所以“只读”由原生工具授权保证，而不是只靠提示词约束。Curator 能编辑文档但没有 shell；Investigator 可以用 shell 取证，但没有文件编辑工具。

`tools: []` 仍然合法，表示该角色不授予任何原生工具（只有带 evidence association 的派发才会有 `thaliris_observe`）。复制模板会创建新角色。已有角色的权限仅在明确操作后更改。对从旧版本升级上来的用户，Thaliris 设置页 → 常规 → “推荐的原生权限”只列出已启用且工具授权为空的角色，逐个标注推荐工具是否在当前宿主 catalog 中，并且只在你点击“应用推荐权限”时把这些值写进 `policy.roles`（与普通保存同一修订栅栏；页面加载和渲染都不写入）。请先保存其他页签及当前页的草稿，再应用推荐权限。没有匹配模板的角色可自行编辑。

### 升级、禁用与重新启用

- 用户配置（角色、模型路由、Workspace 绑定、Memory 设置）保存在当前 profile 的 `cordis.patch.yml`；任务状态与授权锚点保存在 authority 目录（Workspace 之外）。原生 manager 在安装/升级/禁用/移除时只改 `package.json` 与锁文件，不重写用户 patch 行，也不删除任务状态。
- 安装、升级、禁用、移除后都应重启 DSH（原生 manager 报 `restart-required`，见上）。重启后检查 Settings → Agent presets 是否仍有 Thaliris，以及 Thaliris 设置页的运行时状态。
- 行 id `thaliris`/`thaliris-api` 与命名空间 `thaliris` 保持稳定；preset id 固定为 `thaliris`，因此升级后旧配置继续加载，记录过该 preset 的会话也仍能解析。禁用或移除插件后，这些会话无法恢复（`agent-preset/not-found`）；重新启用并重启后恢复。
- 本仓库的文档和测试**不**代表已经改过任何一台正在使用的 Desktop profile；对 live Desktop 的升级/卸载需要用户自己的明确操作与重启。

### 验证范围

用 `node tests/prompt-contract.mjs` 检查包和预设契约，用 `node --test tests/setup-lock.mjs` 离线检查安装并发，用 `python -m pytest tests` 验证固定版本的 Core。配置兼容的 `DSH_SOURCE` 后运行 `npm run test:native` 和 `npm run test:client`。打包安装检查 `npm run test:install` 使用三个本地归档和隔离环境中的 Core wheel，配置见 CI。

- 已在隔离的 0.2.1-rc.3 真实宿主（独立 `DSH_HOME`，不触碰 Desktop profile）验证：安装 0.5.0 后两行 ACTIVE、preset roster 出现且默认仍为 `standard`、Web host 正常启动且无预设挂载诊断、headless 无 registry 也能启动。
- 尚未验证：把 0.5.0 安装进正在使用的 Desktop profile 并重启观察、在真实浏览器/桌面 UI 里逐项操作设置页（包括真实冷启动点击“准备 Thaliris 运行时”）、rc.2 实机（CI 的 tag matrix 覆盖 rc.2/rc.3 的 drift gate）。仓库或磁盘上的文件更新不证明正在运行的 Host 已加载新版本。

## 维护者：构建与发布

- 版本配对：插件 0.6.9、Core 0.5.3（[core.lock.json](core.lock.json)）、Node.js ≥24.9、`engines.dsh >=0.2.1-rc.2 <0.2.2-0`。当前配对与来源见 [Core baseline](CORE-BASELINE.md)。
- 从源码构建（发布者流程；普通用户不需要）：

  ```sh
  npm run build:bundle
  DSH_SOURCE="/path/to/compatible-dsh-checkout" npm run build:client
  npm pack
  ```

  `lib/client.js` 已预构建并随包发布；包内没有 install 脚本。
- **composition 镜像维护（重要）**：programmatic Agent Preset 会替换整个 agent composition，所以 `composition.mjs` 镜像了 DSH Standard preset 的 22 个顶层子行（含 group/isolate/平台条件），末尾追加 `{ id: "thaliris-agent", name: "@thaliris/dsh-plugin/preset" }`。DSH 修改 Standard preset 时，漂移门禁会明确失败而不是静默丢掉原生工具：

  ```sh
  DSH_SOURCE=/path/to/dsh-checkout node tests/composition-drift.mjs  # 失败信息里给出再生成命令
  DSH_SOURCE=/path/to/dsh-checkout node build-composition.mjs        # 重新生成并提交 composition.mjs
  ```

  CI 在 `dsh-v0.2.1-rc.2` / `dsh-v0.2.1-rc.3` 两个 tag 上运行 drift gate，并在 rc.3 上验证重生成后的 `composition.mjs` 没有差异。
- 初始角色模板与推荐原生工具在 `role-templates.mjs`；`build-bundle.mjs` 据此生成 `cordis.patch.yml`。

更多约束和验证范围见[能力说明](CAPABILITIES.md)、[客户端契约](CLIENT-CONTRACT.md)、[Core baseline](CORE-BASELINE.md)、[提示词契约](PROMPT-CONTRACT.md)。
