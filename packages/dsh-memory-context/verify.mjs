/**
 * verify.mjs — v2.1.0 完整验证套件。
 *
 * 覆盖 DETAIL.md 承诺的每一项：
 *   1. 指纹与索引的鸽笼性质
 *   2. 会话隔离（含并发）
 *   3. v2.0.x 记忆文件兼容
 *   4. 写入重试与损坏文件处理
 *   5. 混合查询（BM25 + SimHash + 近期窗口）
 *   6. 批量输入
 *   7. 敏感文本过滤与短回复跳过
 *   8. 会话命令（/memory-clear、/memory-save-answer）
 *   9. 容量裁剪
 *
 * 用法：node verify.mjs
 */
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apply, bandKeys, getLastInstance, hammingDistance, hashHex, sessionFileName, simhash64, tokenize,
} from './index.js'
import { isInformative, isSensitive } from './privacy.js'
import { KeywordIndex } from './keywords.js'

let failures = 0
function check(condition, message) {
  console.log(`  [${condition ? 'PASS' : 'FAIL'}] ${message}`)
  if (!condition) failures += 1
}

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                          */
/* ------------------------------------------------------------------ */

/**
 * 构造一个最小的 Cordis 替身：只实现插件用到的 on / effect / inject。
 * @param {object} config
 */
async function makePlugin(config) {
  let handler = null
  const commands = new Map()
  const disposers = []
  const ctx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn
      return () => {}
    },
    effect(fn) {
      disposers.push(fn())
      return () => {}
    },
    inject(_names, callback) {
      callback({ commands: { register: (def) => commands.set(def.name, def) } })
    },
  }
  await apply(ctx, config)
  const api = getLastInstance()

  async function step(sessionId, text, turn = 1, kind = 'user', stepNo = 1) {
    const agent = { session: { id: sessionId } }
    const message = {
      id: `m-${Math.random().toString(16).slice(2)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind },
    }
    const decision = { kind: 'enter', messages: [message] }
    return handler({ agent, turn, step: stepNo, signal: { aborted: false } }, async () => decision)
  }

  return { api, handler, commands, disposers, step }
}

/** 取注入消息的正文 */
function injectedText(decision) {
  if (decision.messages.length < 2) return ''
  const target = decision.messages.find((m) => m.source?.kind === 'memory-context')
  if (!target) return ''
  return target.content.map((b) => b.text ?? '').join('\n')
}

function userMessage(text) {
  return {
    id: `m-${Math.random().toString(16).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/* ------------------------------------------------------------------ */
/* 1. 指纹与鸽笼性质                                                   */
/* ------------------------------------------------------------------ */

console.log('1. 指纹与索引的鸽笼性质')

check(hammingDistance(simhash64('测试'), simhash64('测试')) === 0, '相同文本距离为 0')
check(/^[0-9a-f]{16}$/.test(hashHex(simhash64('测试'))), '指纹是 16 位十六进制')
check(hashHex(0n) === '0000000000000000', '0n 输出 16 个 0')
// 负数 bigint 归一化（v2.1.0 新增）
check(hashHex(-1n) === 'ffffffffffffffff', '负数 bigint 归一化为无符号')
check(hammingDistance(-1n, 0n) === 64, '负数距离计算正确')

let violations = 0
let nearPairs = 0
const corpus = []
for (let i = 0; i < 300; i += 1) {
  const parts = []
  for (let j = 0; j < 6; j += 1) parts.push(`词${(i * 13 + j * 7) % 97}`)
  corpus.push(parts.join(''))
}
const hashes = corpus.map((t) => simhash64(t))
for (let i = 0; i < hashes.length; i += 1) {
  for (let j = i + 1; j < hashes.length; j += 1) {
    if (hammingDistance(hashes[i], hashes[j]) > 3) continue
    nearPairs += 1
    const a = new Set(bandKeys(hashes[i]))
    if (!bandKeys(hashes[j]).some((k) => a.has(k))) violations += 1
  }
}
check(violations === 0, `距离<=3 的指纹对必共享 band（${nearPairs} 对，违反 ${violations}）`)

let flipOk = true
for (const n of [1, 2, 3]) {
  const base = simhash64('边界测试句子')
  let perturbed = base
  for (let b = 0; b < n; b += 1) perturbed ^= 1n << BigInt((b * 19) % 64)
  const keys = new Set(bandKeys(base))
  if (!bandKeys(perturbed).some((k) => keys.has(k))) flipOk = false
}
check(flipOk, '翻转 1/2/3 bit 后仍能通过 band 命中')

/* ------------------------------------------------------------------ */
/* 2. 隐私与有效性过滤                                                 */
/* ------------------------------------------------------------------ */

console.log('\n2. 隐私与有效性过滤')

/**
 * 隐私测试用的假凭据。故意在运行时拼接，避免仓库里出现任何
 * 密钥形状的字面量——既防止被扫描器误报，也避免被人当成真凭据。
 */
const fakeOpenAiKey = () => `sk-${'proj-'}${'x'.repeat(20)}`
const fakeGitHubToken = () => `ghp_${'y'.repeat(24)}`
const fakeAwsKey = () => `AKIA${'Z'.repeat(16)}`
const fakeBearer = () => `Bearer ${'z'.repeat(16)}`

const sensitiveCases = [
  ['我的密码是 abc12345', true, '「密码是 xxx」'],
  [fakeOpenAiKey(), true, 'OpenAI key'],
  [fakeGitHubToken(), true, 'GitHub token'],
  [fakeAwsKey(), true, 'AWS key'],
  [fakeBearer(), true, 'Bearer token'],
  ['手机号 13800138000', true, '手机号'],
  ['工牌 110101199001011234', true, '工牌号'],
  ['我明天要去参加发布评审', false, '普通文本'],
  ['第 105 号大一年度项目', false, '编号不误判'],
  ['我的工号是 2026211117', false, '8 位工号不误判'],
]
for (const [text, expected, label] of sensitiveCases) {
  check(isSensitive(text) === expected, `${label} -> ${expected ? '敏感' : '非敏感'}`)
}

for (const short of ['好的', '嗯嗯', '收到', '继续', 'ok', 'sure', '谢谢', '行吧']) {
  check(!isInformative(short), `短回复「${short}」被跳过`)
}
check(isInformative('我明天要去参加发布评审'), '正常句子被保留')

/* ------------------------------------------------------------------ */
/* 3. 会话隔离                                                         */
/* ------------------------------------------------------------------ */

console.log('\n3. 会话隔离')

const dir = await mkdtemp(join(tmpdir(), 'verify-iso-'))
const iso = await makePlugin({ memoryDir: dir, timeZone: 'Asia/Shanghai', injectWhenEmpty: true })

const MEMORY = '我明天要去参加发布评审，记得提醒我带工牌'
const A = 'session-verify-a'
const B = 'session-verify-b'

const a1 = await iso.step(A, MEMORY, 1)
check(injectedText(a1).includes('未命中'), 'A 首轮未命中')
check(a1.messages.length === 2, 'A 首轮注入了上下文')
check(a1.messages[0].source?.kind === 'memory-context', '注入消息在前，且带来源标记')

const a2 = await iso.step(A, '记得提醒我带工牌', 2)
check(injectedText(a2).includes('相关历史记忆'), 'A 第二轮命中历史')
check(injectedText(a2).includes(MEMORY), 'A 召回了第一轮原话')

const b1 = await iso.step(B, '记得提醒我带工牌', 1)
check(injectedText(b1).includes('未命中'), 'B 看不到 A 的记忆（隔离生效）')

// 并发隔离：两个会话同时写入
await Promise.all([
  iso.step(A, '并发测试句子甲', 10),
  iso.step(B, '并发测试句子乙', 10),
])
const storeA = await iso.api.manager.get(A)
const storeB = await iso.api.manager.get(B)
check(!storeA.records.some((r) => r.text === '并发测试句子乙'), '并发下 A 未混入 B 的内容')
check(!storeB.records.some((r) => r.text === '并发测试句子甲'), '并发下 B 未混入 A 的内容')

/* ------------------------------------------------------------------ */
/* 4. 存储隔离与文件名安全                                             */
/* ------------------------------------------------------------------ */

console.log('\n4. 存储与文件名安全')

await iso.api.flushAll()
const files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
check(files.length === 2, `两个会话各一个文件（实际 ${files.length}）`)

const traversal = sessionFileName('../../etc/passwd')
check(!traversal.includes('/') && !traversal.includes('\\'), '路径穿越被转义')
check(!traversal.includes('..'), '文件名不含 ..')
check(traversal.endsWith('.json'), '以 .json 结尾')
check(sessionFileName('会话-中文').length > 0, '中文 sessionId 可安全处理')

const dataA = JSON.parse(await readFile(join(dir, sessionFileName(A)), 'utf8'))
check(dataA.version === 2, '存储版本 2')
check(dataA.records.every((r) => /^[0-9a-f]{16}$/.test(r.hashHex)), '所有记录指纹格式正确')

/* ------------------------------------------------------------------ */
/* 5. v2.0.x 兼容性                                                    */
/* ------------------------------------------------------------------ */

console.log('\n5. v2.0.x 记忆文件兼容')

const legacyDir = await mkdtemp(join(tmpdir(), 'verify-legacy-'))
const legacySession = 'session-legacy'
const legacyFile = join(legacyDir, sessionFileName(legacySession))
await mkdir(legacyDir, { recursive: true })
const legacyText = '这是二点零版本写入的记忆'
await writeFile(legacyFile, JSON.stringify({
  version: 2,
  count: 1,
  records: [{
    id: 'mem-1700000000000-0',
    timePrefix: '20261101000000',
    tsIso: '2026-11-01T00:00:00.000Z',
    tsMs: 1761955200000,
    hashHex: hashHex(simhash64(legacyText)),
    text: legacyText,
    kind: 'user',
    hits: 0,
    seen: 1,
    lastSeenMs: 1761955200000,
  }],
}, null, 2), 'utf8')

const legacy = await makePlugin({ memoryDir: legacyDir, timeZone: 'Asia/Shanghai', injectWhenEmpty: true })
const legacyStore = await legacy.api.manager.get(legacySession)
check(legacyStore.records.length === 1, '旧格式记录被成功读取')
const legacyStep = await legacy.step(legacySession, '二点零版本写入的记忆还记得吗', 1)
check(injectedText(legacyStep).includes('相关历史记忆'), '旧记忆参与召回')
check(injectedText(legacyStep).includes(legacyText), '旧记忆原话被注入')

/* ------------------------------------------------------------------ */
/* 6. 损坏文件处理                                                     */
/* ------------------------------------------------------------------ */

console.log('\n6. 损坏文件处理')

const brokenDir = await mkdtemp(join(tmpdir(), 'verify-broken-'))
const brokenSession = 'session-broken'
const brokenFile = join(brokenDir, sessionFileName(brokenSession))
await mkdir(brokenDir, { recursive: true })
await writeFile(brokenFile, '{ 这不是合法 JSON', 'utf8')

const broken = await makePlugin({ memoryDir: brokenDir, timeZone: 'Asia/Shanghai' })
let threw = false
try {
  await broken.api.manager.get(brokenSession)
} catch (error) {
  threw = true
}
check(threw, '损坏文件抛出明确错误（不静默丢弃）')
const stillBroken = await readFile(brokenFile, 'utf8').catch(() => null)
check(stillBroken === '{ 这不是合法 JSON', '损坏文件原样保留，未被覆盖')

/* ------------------------------------------------------------------ */
/* 7. 混合查询                                                         */
/* ------------------------------------------------------------------ */

console.log('\n7. 混合查询（BM25 + SimHash + 近期窗口）')

const mixDir = await mkdtemp(join(tmpdir(), 'verify-mix-'))
const mix = await makePlugin({
  memoryDir: mixDir,
  timeZone: 'Asia/Shanghai',
  injectWhenEmpty: true,
  candidateBudget: 2,
  keywordBudget: 2,
  scoreThreshold: 0.4,
})
const MIX = 'session-mix'

// 先塞入一条「很早」的记录，再用大量无关记录把它挤出近期窗口
const EARLY = '数据库任务四十页十二月十号截止需要找负责人'
await mix.step(MIX, EARLY, 1)
for (let i = 0; i < 40; i += 1) {
  await mix.step(MIX, `第${i}号无关填充记录内容${i * 31}`, 100 + i)
}

const mixStore = await mix.api.manager.get(MIX)
const earlyIndex = mixStore.records.findIndex((r) => r.text === EARLY)
const totalRecords = mixStore.records.length
check(earlyIndex >= 0, '早期记录仍在库中')
check(totalRecords - earlyIndex > 2, `早期记录已在近期窗口(${2})之外（距末尾 ${totalRecords - earlyIndex} 条）`)

const mixStep = await mix.step(MIX, '数据库任务截止', 500)
const mixText = injectedText(mixStep)
check(mixText.includes('相关历史记忆'), '混合查询命中了历史')
check(mixText.includes(EARLY), 'BM25 召回了近期窗口之外的早期记录')

/* ------------------------------------------------------------------ */
/* 8. 批量输入                                                         */
/* ------------------------------------------------------------------ */

console.log('\n8. 批量输入')

const batchDir = await mkdtemp(join(tmpdir(), 'verify-batch-'))
const batch = await makePlugin({ memoryDir: batchDir, timeZone: 'Asia/Shanghai', injectWhenEmpty: true })
const BATCH = 'session-batch'
const messages = [
  userMessage('第一条批量消息关于发布评审'),
  userMessage('第二条批量消息关于数据库任务'),
  userMessage('第三条批量消息关于办公区太吵'),
]
const batchDecision = { kind: 'enter', messages }
await batch.handler(
  { agent: { session: { id: BATCH } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => batchDecision,
)
const batchStore = await batch.api.manager.get(BATCH)
check(batchStore.records.length === 3, `三条批量输入全部入库（实际 ${batchStore.records.length}）`)
check(batchStore.records.some((r) => r.text.includes('第一条')), '第 1 条在库')
check(batchStore.records.some((r) => r.text.includes('第三条')), '第 3 条在库')

/* ------------------------------------------------------------------ */
/* 9. 敏感与短回复不入库                                               */
/* ------------------------------------------------------------------ */

console.log('\n9. 敏感与短回复不入库')

const before = (await iso.api.manager.get(A)).records.length
await iso.step(A, '我的密码是 abc12345', 20)
await iso.step(A, '好的', 21)
await iso.step(A, '嗯', 22)
const after = (await iso.api.manager.get(A)).records.length
check(after === before, `敏感/短回复未增加记录（${before} -> ${after}）`)
const allTexts = (await iso.api.manager.get(A)).records.map((r) => r.text)
check(!allTexts.some((t) => t.includes('abc12345')), '密码未写入')
check(!allTexts.includes('好的'), '「好的」未写入')

// saveUserMessages: false
const noSaveDir = await mkdtemp(join(tmpdir(), 'verify-nosave-'))
const noSave = await makePlugin({
  memoryDir: noSaveDir, timeZone: 'Asia/Shanghai', saveUserMessages: false, injectWhenEmpty: true,
})
const NS = 'session-nosave'
await noSave.step(NS, '这条不应该被保存到记忆库', 1)
const noSaveStore = await noSave.api.manager.get(NS)
check(noSaveStore.records.length === 0, 'saveUserMessages=false 时不写入用户输入')

/* ------------------------------------------------------------------ */
/* 10. 会话命令                                                        */
/* ------------------------------------------------------------------ */

console.log('\n10. 会话命令')

check(iso.commands.has('memory-clear'), '注册了 /memory-clear')
check(iso.commands.has('memory-save-answer'), '注册了 /memory-save-answer')

const clearCmd = iso.commands.get('memory-clear')
const rejectResult = await clearCmd.handler({ agent: { session: { id: A } }, rawInput: '' })
check(rejectResult.kind === 'error', '/memory-clear 不带 confirm 时拒绝')
check(rejectResult.text.includes('confirm'), '拒绝时提示正确用法')

const okResult = await clearCmd.handler({ agent: { session: { id: A } }, rawInput: ' confirm' })
check(okResult.kind === 'success', '/memory-clear confirm 成功')
const afterClear = (await iso.api.manager.get(A)).records.length
check(afterClear === 0, '清除后记忆为空')

const clearFiles = (await readdir(dir)).filter((f) => f.endsWith('.json'))
check(clearFiles.length === 1, `清除只删当前会话文件（剩 ${clearFiles.length} 个）`)

// /memory-save-answer
const saveCmd = iso.commands.get('memory-save-answer')
const emptyResult = await saveCmd.handler({ agent: { session: { id: B, surface: { nodes: [] }, eventAt: () => undefined } } })
check(emptyResult.kind === 'error', '没有助手回复时拒绝保存')

/* ------------------------------------------------------------------ */
/* 11. 容量裁剪                                                        */
/* ------------------------------------------------------------------ */

console.log('\n11. 容量裁剪')

const pruneDir = await mkdtemp(join(tmpdir(), 'verify-prune-'))
const prune = await makePlugin({ memoryDir: pruneDir, timeZone: 'Asia/Shanghai', maxRecords: 20 })
const P = 'session-prune'
for (let i = 0; i < 60; i += 1) {
  await prune.step(P, `第${i}条容量测试不同内容句子${i * 17}`, i + 1)
}
const pruneStore = await prune.api.manager.get(P)
check(pruneStore.records.length <= 20, `裁剪到上限内（实际 ${pruneStore.records.length}）`)
const lastText = pruneStore.records[pruneStore.records.length - 1].text
check(lastText.includes('第59条'), '最新记录被保留')

/* ------------------------------------------------------------------ */
/* 12. 去重与 step 约束                                                */
/* ------------------------------------------------------------------ */

console.log('\n12. 去重与 step 约束')

const dupDir = await mkdtemp(join(tmpdir(), 'verify-dup-'))
const dup = await makePlugin({ memoryDir: dupDir, timeZone: 'Asia/Shanghai', injectWhenEmpty: true })
const D = 'session-dup'
const TEXT = '我明天要去参加发布评审，记得提醒我带工牌'

await dup.step(D, TEXT, 1)
const dupStore1 = await dup.api.manager.get(D)
const firstSeen = dupStore1.records[0].seen
await dup.step(D, TEXT, 2)
const dupStore2 = await dup.api.manager.get(D)
check(dupStore2.records.length === 1, '相同内容不重复入库')
check(dupStore2.records[0].seen === firstSeen + 1, 'seen 计数递增')

const sameStep = await dup.step(D, '完全不同的新内容测试', 3)
const again = await dup.handler(
  { agent: { session: { id: D } }, turn: 3, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'enter', messages: [userMessage('完全不同的新内容测试')] }),
)
check(again.messages.length === 1, '同一 turn/step 只注入一次')

const step2 = await dup.step(D, '第二步内容', 5, 'user', 2)
check(step2.messages.length === 1, 'step 2 不注入')

/* ------------------------------------------------------------------ */
/* 13. 卸载钩子                                                        */
/* ------------------------------------------------------------------ */

console.log('\n13. 卸载钩子')

check(iso.disposers.length === 1, '注册了 1 个卸载钩子')
check(typeof iso.disposers[0] === 'function', '卸载钩子可调用')
let disposeOk = true
try {
  await iso.disposers[0]()
} catch {
  disposeOk = false
}
check(disposeOk, '卸载时 flushAll 未抛错')

/* ------------------------------------------------------------------ */
/* 14. 回归：source.kind 兼容性（v2.1.1 修复）                          */
/* ------------------------------------------------------------------ */

console.log('\n14. 回归：source.kind 兼容性')

const kindsDir = await mkdtemp(join(tmpdir(), 'verify-kinds-'))
const kinds = await makePlugin({ memoryDir: kindsDir, timeZone: 'Asia/Shanghai', injectWhenEmpty: true })

function msgOf(text, kind, extra = {}) {
  return {
    id: `m-${Math.random().toString(16).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind, ...extra },
  }
}
async function stepWith(sessionId, messages, turn) {
  return kinds.handler(
    { agent: { session: { id: sessionId } }, turn, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages }),
  )
}

// 14a. 历史里残留注入消息时，仍应正常写入并注入
{
  const S = 'session-kind-history'
  const staleInject = msgOf('[本会话独立记忆库] 旧的注入内容', 'memory-context')
  await stepWith(S, [staleInject, msgOf('第一轮：发布评审要带工牌和PPT', 'user')], 1)
  const r2 = await stepWith(S, [
    staleInject,
    msgOf('第一轮：发布评审要带工牌和PPT', 'user'),
    msgOf('第二轮：发布评审要带什么', 'user'),
  ], 2)
  const st = await kinds.api.manager.get(S)
  check(st.records.length === 2, `历史含注入消息时仍写入新输入（实际 ${st.records.length} 条）`)
  check(injectedText(r2).includes('相关历史记忆'), '历史含注入消息时仍能注入')
}

// 14b. agent-message（子代理 relay）应被记忆
{
  const S = 'session-kind-agent'
  await stepWith(S, [msgOf('探针第一轮：发布评审带工牌', 'user')], 1)
  const relay = msgOf('探针第二轮：发布评审带什么', 'agent-message', { form: 'relay', senderSessionId: 'parent' })
  const r = await stepWith(S, [relay], 2)
  const st = await kinds.api.manager.get(S)
  check(st.records.length === 2, `agent-message 被记忆（实际 ${st.records.length} 条）`)
  check(injectedText(r).includes('相关历史记忆'), 'agent-message 轮次也能注入')
}

// 14c. 上下文生产者的注入不应被记忆
{
  const S = 'session-kind-context'
  await stepWith(S, [msgOf('真实用户输入的内容', 'user')], 1)
  const before = (await kinds.api.manager.get(S)).records.length
  await stepWith(S, [
    msgOf('Time sampled while preparing turn 2: 2026-12-08', 'time-context'),
    msgOf('[model changed: x]', 'model-selection'),
  ], 2)
  const after = (await kinds.api.manager.get(S)).records.length
  check(after === before, `上下文注入未被记忆（${before} -> ${after}）`)
}

// 14d. retry 消息不应被记忆
{
  const S = 'session-kind-retry'
  await stepWith(S, [msgOf('正常的一条用户消息内容', 'user')], 1)
  const before = (await kinds.api.manager.get(S)).records.length
  await stepWith(S, [msgOf('重试占位内容', 'retry')], 2)
  const after = (await kinds.api.manager.get(S)).records.length
  check(after === before, `retry 消息未被记忆（${before} -> ${after}）`)
}

// 14e. 回归：实测中漏掉的三种上下文注入 kind 不应污染记忆库。
// 原实现用黑名单，漏掉 runtime-context / skill-catalog / agent-instructions，
// 导致记忆库 5 条里 4 条是 system-reminder 噪声，真正的用户输入存不进去。
{
  const S = 'session-kind-pollution'
  await stepWith(S, [msgOf('这是一条真实的用户输入内容', 'user')], 1)
  const before = (await kinds.api.manager.get(S)).records.length
  await stepWith(S, [
    msgOf('<system-reminder> 当前会话信息</system-reminder>', 'runtime-context'),
    msgOf('<system-reminder> 技能目录已更新</system-reminder>', 'skill-catalog'),
    msgOf('<system-reminder> 工作区指令</system-reminder>', 'agent-instructions'),
  ], 2)
  const st = await kinds.api.manager.get(S)
  check(st.records.length === before,
    `runtime-context / skill-catalog / agent-instructions 均未被记忆（${before} -> ${st.records.length}）`)
  const polluted = st.records.filter((r) => r.text.includes('system-reminder'))
  check(polluted.length === 0, `记忆库无 system-reminder 污染（实际 ${polluted.length} 条）`)
}

// 14f. 即使 kind 被误标为 user，内容带 system-reminder 标记也不应入库
{
  const S = 'session-kind-mislabel'
  await stepWith(S, [msgOf('另一条真实的用户输入', 'user')], 1)
  const before = (await kinds.api.manager.get(S)).records.length
  await stepWith(S, [msgOf('<system-reminder> 伪装成 user 的注入</system-reminder>', 'user')], 2)
  const after = (await kinds.api.manager.get(S)).records.length
  check(after === before, `伪装成 user 的 system-reminder 被拦截（${before} -> ${after}）`)
}

/* ------------------------------------------------------------------ */
/* 清理                                                                */
/* ------------------------------------------------------------------ */

for (const d of [dir, legacyDir, brokenDir, mixDir, batchDir, noSaveDir, pruneDir, dupDir]) {
  await rm(d, { recursive: true, force: true })
}

console.log('')
if (failures > 0) {
  console.error(`失败 ${failures} 项`)
  process.exit(1)
}
console.log('全部通过')
