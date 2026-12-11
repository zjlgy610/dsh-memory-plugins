# 功能解读

这份文档解释两个插件**为什么这样设计**。README 讲"怎么用"，这里讲"为什么"。

---

## 一、记忆插件的核心难题

### 1.1 问题定义

DSH 的对话在 token 超限后会触发压缩（compaction），早期消息被摘要替代。
一旦压缩发生，模型就丢失了细节——摘要里不会有"我当时说要带工牌"这种具体约束。

朴素解法是把全部历史都塞回去，但那会让 token 成本线性增长，且大部分内容无关。

真正的需求是：**在有限的 token 预算内，找回与当前问题最相关的那几条历史原话。**

### 1.2 为什么是「召回 + 重注入」而不是「微调」或「长期记忆数据库」

| 方案 | 问题 |
|---|---|
| 微调模型 | 每个用户都要单独训练，成本不可行 |
| 向量数据库 | 需要 embedding 模型，几百 MB 依赖，还要联网下载权重 |
| **召回 + 重注入** | 零依赖、纯本地、可控，代价是语义泛化弱 |

选了第三条。DSH 插件的 profile 环境里没有 `@deepseek-ai/*` 包，
也不适合塞进大型模型，所以纯 Node 内置模块是硬约束。

---

## 二、SimHash 的实现与边界

### 2.1 为什么 CJK 要拆成「单字 + 双字」

英文按空格分词很自然，中文不行。如果整句当一个 token，那"答辩"和"答题"
会被算成完全不同的东西，汉明距离没有意义。

所以中文按两种粒度切：

```js
for (const run of cjkRuns) {
  for (const ch of run) add(ch, 1)                        // 单字，权重 1
  for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i+2), 2)  // 双字，权重 2
}
```

双字权重更高，因为它携带的语义更确定。这样"答辩"和"答题"共享单字但不共享双字，
距离会拉开；而"答辩"和"答辩材料"共享双字"答辩"，距离会很近。

### 2.2 鸽笼原理与分段索引

64 位指纹切成 4 段 16 位。若汉明距离 ≤ 3，最多破坏 3 段，**必然剩 1 段完好**。

查询时对 4 段各查一次哈希桶，取并集。这样避免了 O(N) 全量比较。

**这个性质是精确的，不是近似的。** `verify.mjs` 用 300 条语料做了两两校验，
44751 个距离 ≤ 3 的近邻对中，**零违反**。

但要注意它的实际作用：

> 分段索引只保证"距离 ≤ 3 的不会漏"，它**不提升召回率**。

benchmark 显示它在当前语料上贡献 0 条召回，因为语料里没有逐字重复的句子。
它的价值是**速度**和**对近似重复的零漏报**，不是准确率。

### 2.3 为什么时间戳不能进指纹

原设计把时间戳拼进哈希前缀。这是错的：

```
句子A + 时间戳T1  →  hash1
句子A + 时间戳T2  →  hash2
hash1 与 hash2 的汉明距离被时间戳差异拉大
```

结果就是同一句话在不同时刻算出不同编码，**召回直接失效**。

时间信息应该作为记录字段存在：

- `timePrefix: "20261209214056"` — 供回看和展示
- 排序时 `recency = 0.1 × 2^(−ageHours/halfLifeHours)` — 温和的新旧加权

`recency` 上限只有 0.1，故意做小：新鲜度是加分项，不能盖过相关性本身。

### 2.4 为什么 `nearDistance < 3` 单独不够

实测汉明距离：

| 关系 | 距离 |
|---|---|
| 完全相同 | 0 |
| 只差标点 | 0 |
| 换一个词 | 8 |
| 半句改写 | 19 |
| 同主题换说法 | 24 |
| 无关 | 34 |

`d < 3` 只能抓前两行。真实提问几乎都是"同主题换说法"（距离 24 左右），
所以必须有第二层打分。

---

## 三、三路候选与打分

### 3.1 三路各自覆盖什么

| 来源 | 强项 | 失效场景 |
|---|---|---|
| SimHash 分段索引 | 逐字/近似重复 | 换说法就抓不到 |
| BM25 倒排 | 关键词匹配 | 关键词被同义替换 |
| 近期窗口 | 刚说过的 | 历史被挤出窗口后失效 |

三者失效场景不同，所以合并。`verify.mjs` 第 7 节专门构造了
"历史被挤出近期窗口"的场景，验证 BM25 此时仍能召回。

### 3.2 打分公式与那次 0.605 → 0.967 的修复

```
score = 0.6 × simhash_similarity
      + 0.4 × token_overlap
      + 0.38 × log1p(BM25_score)
```

**这里踩过一个坑。** 最初 BM25 项写成：

```js
0.38 * keywordScore / (1 + keywordScore)   // 错误
```

这个归一化把分数压得太平：BM25 = 0.5 时得 0.333，BM25 = 5 时得 0.833。
在 topK 截断的边界上，两个本该拉开差距的记录变得几乎持平。

实测后果：一个 0.544 分的干扰项挤掉了 0.525 分的正确答案，
导致三路合并（27 条）反而**低于** BM25 单路（28 条）——合并应该只会更好，
出现倒退说明打分函数坏了。

改成 `log1p` 后：

| 版本 | Precision | Recall | F1 |
|---|---|---|---|
| 旧（`x/(1+x)`） | — | — | 0.605 |
| 新（`log1p`） | 0.967 | 0.967 | **0.967** |

合并恢复到 29/30，不再低于任何单路。

### 3.3 阈值为什么定 0.55

扫描结果是个平台：

```
0.40 → 0.967
0.55 → 0.967   ← 默认
0.60 → 0.966
0.75 → 0.929
0.90 → 0.605
```

相关记录最小值 0.450，无关记录最大值 0.901，两者有重叠，中点 0.675。

取 0.55 而不是中点 0.675 的理由：在平台内偏召回侧。记忆插件的失败代价不对称——
漏掉一条相关记忆，模型就答错；多注入一条无关记忆，只是浪费几十个 token。
所以宁可多召回。

---

## 四、时间插件的关键判断

### 4.1 「上次交互」取哪条消息

这是整个插件最容易写错的地方。

**错误做法**：取会话里最新的消息时间。

**为什么错**：`agent/pre-step` 触发时，本轮用户消息往往**已经在**
`decision.messages` 里了。取最新会得到"刚刚才说过话"，间隔永远是 0，
三小时提示**永远不会触发**。

**正确做法**：先定位本轮的 `turn/start` 事件位置，从它**往前**找最近一条真实消息。

```js
// 找到本轮起点
let boundary = -1
for (let i = nodes.length - 1; i >= 0; i--) {
  if (eventAt(nodes[i])?.type === 'turn/start' && turn === 本轮的turn) {
    boundary = i; break
  }
}
// 从起点前一条开始往前扫
const start = boundary >= 0 ? boundary - 1 : nodes.length - 1
```

### 4.2 为什么必须排除上下文生产者

插件自己每轮都会注入一条 user-role 消息。如果扫描时不排除它：

```
上一轮结束于 5 小时前
→ 但插件注入的时间块时间是 1 分钟前
→ 扫描到注入块，认为"1 分钟前刚交互过"
→ 三小时提示永远不触发
```

所以维护了一个排除名单：

```js
const NON_HUMAN_KINDS = new Set([
  'time-context', 'time-hint', 'memory-context',
  'model-selection', 'system-prompt', 'subagent-settled',
  'compaction', 'session-title', 'retry',
])
```

`verify.mjs` 第 5 节专门验证了这个场景：上一轮结束于 5 小时前，
之后只有注入块，断言提示仍按 5 小时计算。

### 4.3 为什么要和内置插件共存

DSH 自带的 `dsh-time-context` 每轮已经在注入：

```
Time sampled while preparing turn 1, step 1: 2026-12-09T21:42:39+08:00[Asia/Shanghai]
Browser time zone for this request: ...
```

两套同时报时间会浪费 token，还可能互相矛盾。所以本插件检测
`decision.messages` 里有没有 `source.kind === 'time-context'`：

- 有，且未超阈值 → **什么都不注入**（零成本）
- 有，但超阈值 → 只补空闲提醒，不重复报时间
- 没有 → 自己提供完整时间

### 4.4 开发中修掉的一个 bug

阈值文案没跟随 `idleThresholdMs`。

配置成 `idleThresholdMs: 5000` 时，判定用的是 5 秒，但文案仍说
"已超过 3 小时 阈值"——实际 5 秒却说 3 小时，自相矛盾。

原因：`idleLabel` 只从 `idleThresholdHours` 取值。改为优先从实际生效的
毫秒值反推，并加了测试 `文案跟随 idleThresholdMs`。

---

## 五、存储与并发

### 5.1 会话隔离

路径：`$DSH_HOME/memory-context/sessions/<safe-sessionId>-<sha256[:12]>.json`

两层防护：

- `safeSessionId` 把路径分隔符等危险字符替换掉，防路径穿越
- `sha256[:12]` 后缀防止不同会话 ID 规范化后碰撞到同一文件

`verify.mjs` 第 3 节包含并发写入的交叉污染检查。

### 5.2 写入防抖

早期每次 `add()` 都重写整个 JSON。N 条记录、每条都重写 → O(N²) 写入量。

改为 250ms 防抖（`saveDelayMs`），把一束写入合并成一次落盘；
插件卸载时 `flushAll()` 强制落盘，避免丢数据。

### 5.3 损坏文件不覆盖

读取到损坏的 JSON 时报错并**保留原文件**，不静默重置。
静默重置等于用户数据无声消失，比报错更糟。

---

## 六、DSH 插件 API 的几个坑

写插件过程中遇到并记录的：

1. **`apply()` 不能返回值**。Cordis 把返回值当 disposer，返回对象会报
   `TypeError: Invalid effect`。
2. **`ctx` 是密封的**。不能 `ctx.myThing = ...`，否则报
   `cannot set property ... without provide`。改用模块级变量 + `getLastInstance()`。
3. **不能 import `@deepseek-ai/*`**。profile 的 `node_modules` 里没有这些包，
   一 import 就加载失败。全部用 Node 内置模块。
4. **`source.kind` 不止 `'user'` 一种**。子代理收到的是 `'agent-message'`，
   只认 `'user'` 会导致子代理会话永远只有第一条记忆。
5. **注入消息会留在历史里**。若用"历史里有注入就跳过本轮"的守卫，
   第二轮之后会永久不再注入。必须逐条筛选而不是整轮跳过。

第 4、5 条都是实际踩到的 bug，`verify.mjs` 第 14 节做了回归覆盖。

6. **`source.kind` 是可扩展的，必须用白名单**。任何插件都能声明新 kind，
   黑名单永远列不全。实测漏掉 `runtime-context`、`skill-catalog`、
   `agent-instructions`，导致记忆库被 system-reminder 噪声灌满。

---

## 七、评测发现的一个真实缺陷：记忆库被上下文注入污染

首次真实 DSH 回放跑通后，注入块内容是这样的：

```
相关历史记忆（命中 3 条）：
1. [用户输入] "<system-reminder> The available skill catalog changed..."
2. [用户输入] "<system-reminder> A skill is a reusable set of task-specific..."
3. [用户输入] "<system-reminder> The following information describes your current session..."
```

**三条全是 system-reminder 噪声，真正的用户输入一条没有。**
记忆库实测 5 条记录，4 条是 system-reminder，证据 0 条。

原实现用黑名单排除上下文生产者：

```js
const CONTEXT_SOURCE_KINDS = new Set([
  'time-context', 'memory-context', 'model-selection',
  'system-prompt', 'subagent-settled', 'compaction', 'session-title',
])
```

但 `source.kind` 可扩展，实测漏掉了 `runtime-context`、`skill-catalog`、
`agent-instructions` 三种。

**修复**：改成白名单 + 内容标记双重保险。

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
  if (/^<system-reminder>/i.test(text)) return false
  return true
}
```

白名单比黑名单安全：新出现的 kind 默认被排除，而不是默认被接受。

**这个缺陷只有在真实 DSH 回放中才能发现**——纯函数 benchmark 不会产生
`runtime-context` 这类消息，永远测不出来。`verify.mjs` 第 14e/14f 节
已补回归覆盖。

### 另一个值得记录的事：隐私过滤器拦住了测试证据

最初用的证据是"生产环境的部署口令是 ORBIT-7734"，结果存不进记忆库。
查下来是 `isSensitive()` 判定为敏感——"口令"是敏感词。

**这是正确行为**：插件不该把凭据写进明文 JSON。改用非敏感证据
（"发布代号是 ORBIT-7734"）后正常。

教训：**评测用例设计本身会受被测系统策略影响**，不能为了让数字好看
就让插件绕过隐私保护。

---

## 八、评测方法论

详细的评测设计、五个致命坑（`contextWindow` 必须嵌套在 `context` 里、
`headroomTokens` 默认 65536 会让阈值变负数、单条大消息导致无法选中压缩区间、
`tokenMeter` 需要显式 inject、压缩摘要必须真丢细节）见
[EVALUATION-METHOD.md](EVALUATION-METHOD.md)，实测结果见 [EVALUATION.md](EVALUATION.md)。

---

## 七、与原始需求的偏离说明

原始需求是"用 MD5 做语义哈希 + 时间戳当前缀 + 汉明距离 < 3 召回"。
实现上偏离了三处，理由如下：

| 原始需求 | 实际实现 | 理由 |
|---|---|---|
| MD5 做语义哈希 | SimHash 64 位 | MD5 是密码学哈希，输入变一个字符输出全变，**不具备相似性保持能力**，无法用于语义召回 |
| 时间戳拼进哈希前缀 | 时间作为记录字段 | 会拉大汉明距离，破坏召回（见 2.3） |
| 汉明距离 < 3 召回 | 三路候选 + 加权打分 | `< 3` 只能召回逐字重复，换说法就漏（见 2.4） |

这三处偏离不是简化，是因为原方案在语义召回这个目标上**不成立**。
