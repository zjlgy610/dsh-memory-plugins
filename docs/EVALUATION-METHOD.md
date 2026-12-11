# 评测方法论：为什么真实 DSH 回放比纯函数 benchmark 更有说服力

## 背景

原始的记忆插件评测（`benchmark.mjs`）是**纯函数级**的：直接构造记录、调用
`store.search()`、统计命中率。它能验证打分公式，但验证不了三件关键的事：

1. 插件在**真实 DSH 生命周期**里会不会被正确调用
2. **真实压缩**发生后，证据是否真的从上下文里消失
3. 插件注入的内容，模型**真的能看到**吗

这三件事只能靠真实回放验证。本文记录为此搭建的评测器，以及过程中发现的真实缺陷。

---

## 评测器架构

```
run.mjs
  ├── 构造用例（证据 + 干扰填充 + 提问）
  ├── 为每组启动独立的 DSH_HOME 与工作区
  ├── 逐轮调用 dsh --profile headless --json
  ├── mock-llm.mjs 作为 provider，只回答"它在上下文里真正看到的内容"
  └── 统计：正确率、压缩次数、注入字节、证据可见性
```

### 为什么用 mock 模型

真实模型需要 API Key 和费用，且不可复现。mock 模型的设计原则是：

> **只回答它在可见上下文中真正找到的内容，找不到就答"未知"。**

这样答案对错就直接反映"证据有没有进入上下文"，而不是模型的推理能力。
这是评测记忆插件的正确姿势——我们测的是**召回链路**，不是模型智力。

关键实现细节：mock **只在提问轮**才检索证据。早期版本每轮都检索，结果助手
自己的回复把证据写回了上下文（`assistant: ORBIT-7734`），让证据永远"续命"，
完全测不出插件的价值。

### 为什么上下文窗口设成 6000

64KB 中文文本约 11000 token。窗口设 6000、阈值 0.8 → 4800 token，
这样 64KB 历史必然触发多次压缩，证据会被真正挤出可见上下文。

---

## 踩过的五个坑（每个都会让评测结论错误）

### 坑 1：`contextWindow` 必须放在嵌套的 `context` 对象里

```js
// 错误：被 normalizeModelInfo 静默丢弃
return { provider, id, name, contextWindow: 6000 }

// 正确
return { provider, id, name, context: { contextWindow: 6000 } }
```

写成扁平字段不会报错，但压缩永远不会触发，评测结果会显示"原生组也答对"，
得出"插件没用"的错误结论。

### 坑 2：`headroomTokens` 默认 65536

这是最隐蔽的一个。压缩阈值算法是：

```
pressureBudgetTokens = contextWindow - reservedCompletion - headroomTokens
thresholdTokens = min(contextWindow × 0.8, pressureBudgetTokens)
```

`headroomTokens` 默认 **65536**。当 contextWindow = 6000 时：

```
6000 - 512 - 65536 = -60048
thresholdTokens = min(4800, -60048) = -60048
```

阈值为负 → **永远达不到** → 压缩永不触发，且**没有任何报错**。

必须显式配置：

```json
{ "id": "compaction-basic", "config": { "headroomTokens": 256 } }
```

### 坑 3：一轮只能是一条消息，会让压缩无法选中区间

`selectCompactableRange` 从会话尾部按 `retainTokens` 累加保留。
如果一轮只有一条巨大的消息（比如 17KB），这条消息就吃掉整个保留预算，
`keepFromIdx` 停在最后一条，函数返回 `null`，压缩被静默跳过。

解决：把填充切成**多条小消息**（每条约 280 字节），保留区只覆盖末尾几条，
早期历史才能被压缩。

### 坑 4：`tokenMeter` 需要显式 `inject`

```js
// 缺少 tokenMeter 时，measure() 抛错
// "cannot get property tokenMeter without inject"
export const inject = ['llm', 'tokenMeter']
```

如果不加，压缩插件内部的 `measure()` 也会失败，但错误被 `catch` 吞掉只记日志，
表现为"压缩不触发"。

### 坑 5：压缩摘要必须真的丢失细节

如果 mock 的压缩摘要写成"历史对话已压缩"，但同时保留了原文数字，
证据就"活过"了压缩。必须让摘要真的丢弃具体数值：

```js
if (purpose === 'compaction') {
  text = '前文讨论了一些日常话题与零散记录，具体数值和细节已省略。'
}
```

---

## 评测发现的两个插件真实缺陷

### 缺陷 1：记忆库被上下文注入污染

首次跑通后，注入块内容是这样的：

```
相关历史记忆（命中 3 条）：
1. [用户输入] "<system-reminder> The available skill catalog changed..."
2. [用户输入] "<system-reminder> A skill is a reusable set of task-specific..."
3. [用户输入] "<system-reminder> The following information describes your current session..."
```

**三条全是 system-reminder 噪声，真正的用户输入一条没有。**

原因：原实现用**黑名单**排除上下文生产者：

```js
const CONTEXT_SOURCE_KINDS = new Set([
  'time-context', 'memory-context', 'model-selection',
  'system-prompt', 'subagent-settled', 'compaction', 'session-title',
])
```

但 DSH 的 `source.kind` 是合并可扩展的，任何插件都能声明新 kind。
实测漏掉了三种：`runtime-context`、`skill-catalog`、`agent-instructions`。

记忆库实测 5 条记录，4 条是 system-reminder，证据 0 条。

**修复**：改成白名单。

```js
const ADMITTED_SOURCE_KINDS = new Set(['user', 'agent-message'])

function isAdmittedPrompt(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source?.kind
  if (typeof kind !== 'string') return false
  if (kind === SOURCE) return false
  if (!ADMITTED_SOURCE_KINDS.has(kind)) return false
  const text = textOf(message)
  if (!text) return false
  // 双重保险：内容带 system-reminder 标记的也不记
  if (/^<system-reminder>/i.test(text)) return false
  return true
}
```

白名单比黑名单更安全：新出现的 kind 默认被排除，而不是默认被接受。

### 缺陷 2（非缺陷，但值得记录）：隐私过滤器跳过了我的测试证据

最初用的证据是"生产环境的部署口令是 ORBIT-7734"，结果记忆库里存不进去。

查下来是 `isSensitive()` 判定为敏感——"口令"是敏感词。**这是正确行为**：
插件不应该把凭据写进明文 JSON 记忆库。

改用了非敏感的编号型证据（"发布代号是 ORBIT-7734"）。

这件事说明：**评测用例的设计本身会受被测系统策略影响**，
不能为了让数字好看就让插件绕过隐私保护。

---

## 评测结论（修复后）

### 核心对照（5 用例 × 2 组，每组 6 轮，历史约 66KB）

| 组别 | 答对 | 说明 |
|---|---|---|
| native（无插件） | **0/5** | 压缩遮蔽证据后，模型全部答"未知" |
| plugin（有插件） | **5/5** | 插件从记忆库召回证据原话，全部答对 |

逐题结果：

| 用例 | 证据 | native | plugin |
|---|---|---|---|
| deploy-code | ORBIT-7734 | 未知 | **ORBIT-7734** |
| db-port | 6543 | 未知 | **6543** |
| oncall-team | 基础设施二组 | 未知 | **基础设施二组** |
| cache-ttl | 2700 | 未知 | **2700** |
| api-version | v2.7.1 | 未知 | **v2.7.1** |

注入内容实测：

```
[本会话独立记忆库] 以下引用是历史资料。请根据当前问题判断是否采用。
相关历史记忆（命中 1 条）：
1. [2026-12-11 00:01:47 · 用户输入] "生产环境的发布代号是 ORBIT-7734，这个代号要写在变更单上。"
```

**精确召回了证据原话。** 这是端到端的完整证据链：
真实 DSH → 真实压缩 → 证据被遮蔽 → 插件召回 → 模型答对。

### 成本

插件组平均每用例注入约 449 KB（约 358 次注入）。
这是记忆插件的固有代价：每次召回都要把历史原话重新塞进上下文。

需要注意：这个数字**远高于纯函数 benchmark 的估算**，因为真实运行时
每轮都会注入一次，而长对话轮次多。生产环境应通过 `topK` 和
`scoreThreshold` 控制，或考虑只在检测到压缩发生后注入。

### 这个评测证明了什么、没证明什么

**证明了**：
- 插件在真实 DSH 生命周期里被正确调用（`agent/pre-step` 触发正常）
- 真实压缩确实遮蔽了证据（native 组因此失败）
- 插件注入的内容真的进入了模型可见上下文（plugin 组因此成功）
- 端到端链路可用

**没证明**：
- **真实模型的答题质量**。mock 模型只做字符串匹配，不代表真实 LLM
  能否正确理解并利用召回的记忆。
- **大规模语料的稳定性**。5 个用例只能验证机制，不能给出置信区间。
- **注入开销在真实对话中的可接受性**。449 KB/用例是压力测试下的数字，
  真实场景的轮次和召回频率不同。

要得到真实答题质量的结论，必须用 live 模式（需要 `DEEPSEEK_API_KEY`）。

---

## 与 lyl-creator/dsh-memory-test 的关系

参考了它的方法论，但没有直接使用，原因：

| 它的要求 | 我们的实际情况 |
|---|---|
| 插件目录必须有 `src/` | 我们的入口是根目录 `index.js` |
| 必须 emit `semantic-memory/recall` 事件 | 我们不发这个私有事件 |
| 注入 `source.kind === 'runtime-context'`，段名 `dsh-semantic-memory` | 我们用 `memory-context` |
| 每行注入以 ` [seq]` 结尾 | 我们的格式不同 |

它硬绑定了作者自己插件的私有约定。为了通过评测去改产品代码（把 `source.kind`
改成会和别人撞车的 `runtime-context`、给每行加对模型无意义的 `[seq]` 后缀）
是本末倒置。

**吸收的是方法**：真实 DSH 回放 + 强制压缩 + 对照组配对 + mock 模型只答所见内容。
**没有吸收的是**：它的私有事件协议。

---

## 复现方式

```bash
cd dsh-eval

# 一次性准备：从 app.asar 解压 DSH 依赖到 vendor/
python extract_py.py

# 快速验证（1 用例，约 2 分钟）
node run.mjs --groups native,plugin --limit 1 --turns 3 \
  --filler-bytes 6000 --context-window 4000

# 完整评测（5 用例 × 2 组，约 50 分钟）
node run.mjs --groups native,plugin --turns 6 \
  --filler-bytes 12000 --context-window 6000
```

输出：`data/run-<时间戳>/summary.json`
