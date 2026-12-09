/**
 * benchmark.mjs — 为 scoreThreshold / nearDistance / 候选预算提供实测依据。
 *
 * 做法：
 *   1. 构造一个带「标准答案」的语料库：每条记录标注它属于哪个话题簇；
 *   2. 对每个查询，按话题簇计算哪些记录算「相关」；
 *   3. 扫描 scoreThreshold，统计 Precision / Recall / F1；
 *   4. 对比三路候选来源（SimHash / 近期窗口 / BM25）各自的贡献。
 *
 * 用法：node benchmark.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, getLastInstance, hammingDistance, simhash64, tokenize } from './index.js'

/* ------------------------------------------------------------------ */
/* 语料：5 个话题簇，每簇若干说法相近但用词不同的句子                  */
/* ------------------------------------------------------------------ */

const TOPICS = {
  发布评审: [
    '我明天要去参加发布评审，记得提醒我带工牌',
    '那个发布评审是几号来着',
    '发布评审材料准备好了吗，工牌别忘了',
    '提醒我发布评审那天带工牌和PPT',
    '关于毕业发布评审的时间安排',
    '发布评审的行程订好了吗',
    '参加发布评审需要带哪些证件',
    '发布评审前要打印几份材料',
  ],
  数据库: [
    '数据库迁移刚通过但慢了零点九秒',
    '迁移方案四十页十二月十号截止',
    '这个迁移脚本不会写，联表逻辑记不住',
    '迁移脚本还剩一半没写完',
    '季度压测的延迟分布问负责人要',
    '缓存和索引哪个更难',
    '索引公式记不住怎么办',
    '负责人布置的练习题',
  ],
  办公区: [
    '同事晚上开会太吵了',
    '办公区没有安静的空间写代码',
    '回工位之后同事还在开视频会',
    '想找一个安静的图书馆角落',
    '办公区熄灯时间是十一点',
    '同事的键盘声音很大',
    '能不能申请换一个安静点的工位',
    '晚上办公区太吵没法专注',
  ],
  内部项目: [
    '内部项目第一百零五号是语义哈希',
    '内部项目要做一个长对话记忆插件',
    '项目发布评审需要准备架构图和开场白',
    '语义哈希能提高缓存命中率省钱',
    '项目的六个点子需要落成PPT',
    '分布式语义哈希怎么设计索引',
    '项目中期检查要交什么材料',
    '项目的创新点怎么提炼',
  ],
  技术规划: [
    '技术规划报告写了嵌入式方向优先',
    '技术规划里我写的是智能硬件',
    '以后想做嵌入式开发',
    '技术规划课要求交一份报告',
    '硬件方向比纯软件更适合我吗',
    '想进实验室做智能硬件项目',
    '技术规划里提到要学一门编程课',
    '未来职业方向还在犹豫',
  ],
}

/** 查询：措辞与语料不完全一致，模拟真实提问 */
const QUERIES = [
  { text: '发布评审要带什么东西', topic: '发布评审' },
  { text: '发布评审什么时候', topic: '发布评审' },
  { text: '数据库任务写不完', topic: '数据库' },
  { text: '数据库题目不会', topic: '数据库' },
  { text: '办公区太吵了', topic: '办公区' },
  { text: '想找个安静的地方', topic: '办公区' },
  { text: '内部项目怎么做', topic: '内部项目' },
  { text: '语义哈希有什么用', topic: '内部项目' },
  { text: '以后做什么技术方向', topic: '技术规划' },
  { text: '嵌入式还是纯软件', topic: '技术规划' },
]

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

function overlapCount(a, b) {
  const ta = tokenize(a)
  const tb = tokenize(b)
  let shared = 0
  for (const k of ta.keys()) if (tb.has(k)) shared += 1
  return { shared, min: Math.min(ta.size, tb.size) }
}

/**
 * 与 index.js 中 search() 完全相同的打分公式，但把阈值作为参数。
 * keywordScore 需要外部传入（benchmark 里单独算 BM25）。
 */
function scoreAgainst(query, record, nowMs, halfLifeHours, keywordScore = 0) {
  const queryHash = simhash64(query)
  const distance = hammingDistance(queryHash, BigInt(`0x${record.hashHex}`))
  const { shared, min } = overlapCount(query, record.text)
  const overlap = min ? shared / min : 0
  const similarity = 1 - distance / 64
  const ageHours = Math.max(0, nowMs - record.lastSeenMs) / 3600000
  const recency = 0.1 * 2 ** (-ageHours / halfLifeHours)
  const keywordWeight = keywordScore > 0 ? Math.log1p(keywordScore) / (1 + Math.log1p(keywordScore)) : 0
  const relevance = 0.6 * similarity + 0.4 * overlap + 0.38 * keywordWeight
  return { distance, similarity, overlap, shared, relevance: relevance + recency }
}

/** 建一个「查询 -> 记录 id -> BM25 分」的查询级缓存，供打分复用 */
function makeKeywordScores(store, queryText) {
  return store.keywords.search(tokenize(queryText))
}

function metrics(tp, fp, fn) {
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp)
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn)
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)
  return { precision, recall, f1 }
}

/* ------------------------------------------------------------------ */
/* 建库                                                               */
/* ------------------------------------------------------------------ */

const dir = await mkdtemp(join(tmpdir(), 'bench-'))
const ctx = {
  on() { return () => {} },
  effect() { return () => {} },
  inject() {},
}
await apply(ctx, { memoryDir: dir, timeZone: 'Asia/Shanghai', injectWhenEmpty: false })
const api = getLastInstance()
const options = api.options

const store = await api.manager.get('bench')
const nowMs = Date.now()
const label = new Map() // record.id -> topic

let index = 0
for (const [topic, sentences] of Object.entries(TOPICS)) {
  for (const sentence of sentences) {
    // 让记录时间错开，避免全在同一毫秒
    const record = store.add(sentence, nowMs - (1000 - index) * 60_000)
    if (record) label.set(record.id, topic)
    index += 1
  }
}

console.log('='.repeat(70))
console.log('语料库')
console.log('='.repeat(70))
console.log(`记录数: ${store.records.length}  话题簇: ${Object.keys(TOPICS).length}`)
const perTopic = {}
for (const topic of label.values()) perTopic[topic] = (perTopic[topic] || 0) + 1
console.log('每簇条数:', JSON.stringify(perTopic, null, 0))
console.log()

/* ------------------------------------------------------------------ */
/* 实验 1：scoreThreshold 扫描                                        */
/* ------------------------------------------------------------------ */

console.log('='.repeat(70))
console.log('实验 1：scoreThreshold 扫描（topK=3，nearDistance=3）')
console.log('='.repeat(70))
console.log(`${'阈值'.padEnd(8)}${'Precision'.padStart(11)}${'Recall'.padStart(9)}${'F1'.padStart(8)}${'命中数'.padStart(8)}`)
console.log('-'.repeat(70))

const sweep = []
for (const threshold of [0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.78, 0.80, 0.82, 0.85, 0.90]) {
  let tp = 0
  let fp = 0
  let fn = 0
  for (const query of QUERIES) {
    // 全量打分，按当前阈值筛，再取 topK
    const kw = makeKeywordScores(store, query.text)
    const scored = []
    for (const record of store.records) {
      const s = scoreAgainst(query.text, record, nowMs, options.halfLifeHours, kw.get(record.id)?.score ?? 0)
      if (s.distance <= 3 || s.relevance >= threshold) {
        scored.push({ record, ...s })
      }
    }
    scored.sort((a, b) => b.relevance - a.relevance)
    const top = scored.slice(0, options.topK)
    const expected = store.records.filter((r) => label.get(r.id) === query.topic)
    const expectedIds = new Set(expected.map((r) => r.id))
    for (const hit of top) {
      if (label.get(hit.record.id) === query.topic) tp += 1
      else fp += 1
    }
    // 该查询期望召回的条数（受 topK 限制）
    const shouldRecall = Math.min(options.topK, expected.length)
    fn += Math.max(0, shouldRecall - top.filter((h) => label.get(h.record.id) === query.topic).length)
  }
  const m = metrics(tp, fp, fn)
  sweep.push({ threshold, ...m, hits: tp + fp })
  console.log(
    `${threshold.toFixed(2).padEnd(8)}${m.precision.toFixed(3).padStart(11)}`
    + `${m.recall.toFixed(3).padStart(9)}${m.f1.toFixed(3).padStart(8)}${String(tp + fp).padStart(8)}`,
  )
}

const best = sweep.reduce((a, b) => (b.f1 > a.f1 ? b : a))
console.log('-'.repeat(70))
console.log(`最佳 F1: ${best.f1.toFixed(3)} @ threshold=${best.threshold.toFixed(2)}`)
const actualDefault = options.scoreThreshold
const defaultRow = sweep.find((s) => Math.abs(s.threshold - actualDefault) < 1e-9)
console.log(`当前默认值 ${actualDefault.toFixed(2)} 的 F1: ${defaultRow ? defaultRow.f1.toFixed(3) : '（不在扫描范围内）'}`)

// 找出「最优平台的边界」：F1 开始下降的第一个阈值
const plateau = sweep.filter((s) => Math.abs(s.f1 - best.f1) < 1e-9)
const plateauMax = Math.max(...plateau.map((s) => s.threshold))
console.log(`最优平台区间: ${Math.min(...plateau.map((s) => s.threshold)).toFixed(2)} ~ ${plateauMax.toFixed(2)}`
  + `（共 ${plateau.length} 个阈值并列）`)
const next = sweep.find((s) => s.threshold > plateauMax)
if (next) console.log(`平台右边界之后（${next.threshold.toFixed(2)}）F1 降至 ${next.f1.toFixed(3)}`)
console.log()

// 真实候选集的分数分布：这才是阈值该落在哪里
console.log('真实候选集的相关度分布（用于定位阈值）')
console.log('-'.repeat(70))
const relevantScores = []
const irrelevantScores = []
for (const query of QUERIES) {
  const kw = makeKeywordScores(store, query.text)
  for (const record of store.records) {
    const s = scoreAgainst(query.text, record, nowMs, options.halfLifeHours, kw.get(record.id)?.score ?? 0)
    const isRelevant = label.get(record.id) === query.topic
    // 只看真实会进候选池的记录（有词面证据）
    if (s.overlap === 0 && s.distance > 3) continue
    ;(isRelevant ? relevantScores : irrelevantScores).push(s.relevance)
  }
}
const stat = (arr) => {
  if (!arr.length) return '（空）'
  const sorted = [...arr].sort((a, b) => a - b)
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
  return `n=${arr.length}  min=${sorted[0].toFixed(3)}  p25=${q(0.25).toFixed(3)}  `
    + `median=${q(0.5).toFixed(3)}  p75=${q(0.75).toFixed(3)}  max=${sorted[sorted.length - 1].toFixed(3)}`
}
console.log(`相关记录  : ${stat(relevantScores)}`)
console.log(`无关记录  : ${stat(irrelevantScores)}`)
if (relevantScores.length && irrelevantScores.length) {
  const relMin = Math.min(...relevantScores)
  const irrMax = Math.max(...irrelevantScores)
  console.log(`相关最小值 ${relMin.toFixed(3)}  无关最大值 ${irrMax.toFixed(3)}  `
    + `${relMin > irrMax ? '两者完全可分' : '存在重叠区间'}`)
  const mid = (relMin + irrMax) / 2
  console.log(`若取两者中点作为阈值: ${mid.toFixed(3)}`)
}
console.log()

/* ------------------------------------------------------------------ */
/* 实验 2：nearDistance 的作用                                        */
/* ------------------------------------------------------------------ */

console.log('='.repeat(70))
console.log('实验 2：仅用 nearDistance 能召回多少（不使用 BM25/重合）')
console.log('='.repeat(70))
for (const near of [0, 1, 2, 3, 4, 6, 8]) {
  let tp = 0
  let fp = 0
  let fn = 0
  for (const query of QUERIES) {
    const scored = []
    for (const record of store.records) {
      const s = scoreAgainst(query.text, record, nowMs, options.halfLifeHours)
      if (s.distance <= near) scored.push({ record, ...s })
    }
    scored.sort((a, b) => a.distance - b.distance)
    const top = scored.slice(0, options.topK)
    const expected = store.records.filter((r) => label.get(r.id) === query.topic)
    for (const hit of top) {
      if (label.get(hit.record.id) === query.topic) tp += 1
      else fp += 1
    }
    const shouldRecall = Math.min(options.topK, expected.length)
    fn += Math.max(0, shouldRecall - top.filter((h) => label.get(h.record.id) === query.topic).length)
  }
  const m = metrics(tp, fp, fn)
  console.log(`near<=${near}   P=${m.precision.toFixed(3)}  R=${m.recall.toFixed(3)}  命中=${tp + fp}`)
}
console.log()

/* ------------------------------------------------------------------ */
/* 实验 3：三路候选来源的贡献                                          */
/* ------------------------------------------------------------------ */

console.log('='.repeat(70))
console.log(`实验 3：三路候选来源各自的贡献（threshold=${options.scoreThreshold}, topK=${options.topK}）`)
console.log('='.repeat(70))

const threshold = options.scoreThreshold
const recallBySource = { simhash: 0, recent: 0, bm25: 0, union: 0 }

for (const query of QUERIES) {
  const queryHash = simhash64(query.text)
  const bandIds = store.index.probe(queryHash)
  const recentIds = new Set(store.records.slice(-options.candidateBudget).map((r) => r.id))
  const keywordMatches = store.keywords.search(tokenize(query.text))
  const bm25Ids = new Set(
    [...keywordMatches.entries()]
      .filter(([, m]) => m.words && (m.shared >= 3 || m.words >= 2))
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, options.keywordBudget)
      .map(([id]) => id),
  )

  const evaluate = (ids) => {
    const scored = []
    for (const id of ids) {
      const record = store.byId.get(id)
      if (!record) continue
      const s = scoreAgainst(query.text, record, nowMs, options.halfLifeHours, keywordMatches.get(id)?.score ?? 0)
      if (s.distance <= 3 || s.relevance >= threshold) scored.push({ record, ...s })
    }
    scored.sort((a, b) => b.relevance - a.relevance)
    return scored.slice(0, options.topK).filter((h) => label.get(h.record.id) === query.topic).length
  }

  recallBySource.simhash += evaluate(bandIds)
  recallBySource.recent += evaluate(recentIds)
  recallBySource.bm25 += evaluate(bm25Ids)
  recallBySource.union += evaluate(new Set([...bandIds, ...recentIds, ...bm25Ids]))
}

const total = QUERIES.length * options.topK
console.log(`${'候选来源'.padEnd(22)}${'正确召回'.padStart(10)}${'占理论上限'.padStart(14)}`)
console.log('-'.repeat(70))
for (const [key, label2] of [['simhash', 'SimHash 分段索引'], ['recent', '近期窗口'], ['bm25', 'BM25 倒排'], ['union', '三路合并']]) {
  console.log(`${label2.padEnd(22)}${String(recallBySource[key]).padStart(10)}${(recallBySource[key] / total * 100).toFixed(1).padStart(13)}%`)
}
console.log('-'.repeat(70))
console.log(`理论上限: ${total}（${QUERIES.length} 个查询 × topK=${options.topK}）`)

const singleBest = Math.max(recallBySource.simhash, recallBySource.recent, recallBySource.bm25)
console.log(`单路最好成绩: ${singleBest}/${total}`)
console.log(`三路合并:     ${recallBySource.union}/${total}`)
console.log(
  recallBySource.union >= singleBest
    ? `结论: 合并(${recallBySource.union}) >= 单路最好(${singleBest})，三路互补成立。`
    : `警告: 合并(${recallBySource.union}) < 单路最好(${singleBest})，合并逻辑有缺陷。`,
)

// 分别看「合并相对每一路的增量」
for (const [key, label2] of [['simhash', 'SimHash'], ['recent', '近期窗口'], ['bm25', 'BM25']]) {
  const gain = recallBySource.union - recallBySource[key]
  console.log(`  合并相对 ${label2.padEnd(10)} 的增量: ${gain >= 0 ? '+' : ''}${gain}`)
}

// 诊断：合并为何可能低于单路？—— 候选池变大后，topK 被干扰项挤占
console.log()
console.log('诊断：合并相对 BM25 的差异来源')
for (const query of QUERIES) {
  const queryHash = simhash64(query.text)
  const keywordMatches = store.keywords.search(tokenize(query.text))
  const bm25Ids = new Set(
    [...keywordMatches.entries()]
      .filter(([, m]) => m.words && (m.shared >= 3 || m.words >= 2))
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, options.keywordBudget)
      .map(([id]) => id),
  )
  const bandIds = store.index.probe(queryHash)
  const recentIds = new Set(store.records.slice(-options.candidateBudget).map((r) => r.id))
  const unionIds = new Set([...bandIds, ...recentIds, ...bm25Ids])

  const top = (ids) => {
    const scored = []
    for (const id of ids) {
      const record = store.byId.get(id)
      if (!record) continue
      const s = scoreAgainst(query.text, record, nowMs, options.halfLifeHours, keywordMatches.get(id)?.score ?? 0)
      if (s.distance <= 3 || s.relevance >= options.scoreThreshold) scored.push({ record, ...s })
    }
    scored.sort((a, b) => b.relevance - a.relevance)
    return scored.slice(0, options.topK)
  }
  const tBm = top(bm25Ids)
  const tUn = top(unionIds)
  const hitBm = tBm.filter((h) => label.get(h.record.id) === query.topic).length
  const hitUn = tUn.filter((h) => label.get(h.record.id) === query.topic).length
  if (hitUn < hitBm) {
    const bmIds = new Set(tBm.map((h) => h.record.id))
    const displaced = tUn.filter((h) => !bmIds.has(h.record.id) && label.get(h.record.id) !== query.topic)
    console.log(`  「${query.text}」BM25=${hitBm} -> 合并=${hitUn}`)
    for (const d of displaced) {
      console.log(`     被挤入的干扰项: [${d.relevance.toFixed(3)}] ${d.record.text.slice(0, 24)}`)
    }
    const correctInBm = tBm.filter((h) => label.get(h.record.id) === query.topic)
    for (const c of correctInBm) {
      console.log(`     被挤出的正确答案: [${c.relevance.toFixed(3)}] ${c.record.text.slice(0, 24)}`)
    }
  }
}

await rm(dir, { recursive: true, force: true })
