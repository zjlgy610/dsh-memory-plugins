/**
 * Long-conversation memory for DeepSeek Harness.
 *
 * Per-session JSON storage, SimHash band probes for near duplicates,
 * and a BM25 inverted index for lexical matches throughout the session.
 * The plugin runs with Node built-ins and the supplied Cordis context.
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { KeywordIndex } from './keywords.js'
import { isInformative, isSensitive } from './privacy.js'

export const name = 'memory-context'

const SOURCE = 'memory-context'
const SCHEMA_VERSION = 2
const BIGRAM_WEIGHT = 2
const CJK_RUN = /[\u4e00-\u9fff\u3400-\u4dbf]+/g
const WORD = /[a-z0-9]+/g

/** @type {{manager: StoreManager, options: object, flushAll: () => Promise<void>}|null} */
let lastInstance = null

/* ------------------------------------------------------------------ */
/* SimHash                                                             */
/* ------------------------------------------------------------------ */

/**
 * Split text into weighted tokens: Latin words by word, CJK by single
 * character plus adjacent bigram. The bigram is what lets the fingerprint
 * tell "发布评审" from "发型", which a whole-sentence token cannot.
 * @param {string} text
 * @returns {Map<string, number>}
 */
export function tokenize(text) {
  const weights = new Map()
  if (!text) return weights
  const normalized = text.normalize('NFKC').toLowerCase()
  const add = (token, amount) => weights.set(token, (weights.get(token) || 0) + amount)
  for (const word of normalized.match(WORD) || []) add(word, 1)
  for (const run of normalized.match(CJK_RUN) || []) {
    for (const ch of run) add(ch, 1)
    for (let i = 0; i < run.length - 1; i += 1) add(run.slice(i, i + 2), BIGRAM_WEIGHT)
  }
  return weights
}

/** @param {string} token @returns {bigint} 64-bit token hash */
function tokenHash(token) {
  return createHash('md5').update(token, 'utf8').digest().readBigUInt64BE(0)
}

/**
 * 64-bit SimHash of a text.
 * @param {string} text
 * @returns {bigint}
 */
export function simhash64(text) {
  const weights = tokenize(text)
  if (weights.size === 0) return 0n
  const sums = new Array(64).fill(0)
  for (const [token, weight] of weights) {
    const hash = tokenHash(token)
    for (let bit = 0; bit < 64; bit += 1) {
      sums[bit] += ((hash >> BigInt(bit)) & 1n) === 1n ? weight : -weight
    }
  }
  let value = 0n
  for (let bit = 0; bit < 64; bit += 1) {
    if (sums[bit] > 0) value |= 1n << BigInt(bit)
  }
  return value
}

/**
 * @param {bigint} a @param {bigint} b @returns {number}
 */
export function hammingDistance(a, b) {
  let x = BigInt.asUintN(64, a ^ b)
  let count = 0
  while (x !== 0n) {
    x &= x - 1n
    count += 1
  }
  return count
}

/** @param {bigint} value @returns {string} 16 lowercase hex chars */
export function hashHex(value) {
  return BigInt.asUintN(64, value).toString(16).padStart(16, '0')
}

/* ------------------------------------------------------------------ */
/* Multi-index                                                         */
/* ------------------------------------------------------------------ */

/** 4 bands of 16 bits: a distance <= 3 must leave at least one band identical. */
const BAND_COUNT = 4
const BAND_BITS = 16
const BAND_MASK = 0xffffn

/**
 * Band keys of a fingerprint.
 * @param {bigint} hash @returns {string[]}
 */
export function bandKeys(hash) {
  const keys = []
  for (let band = 0; band < BAND_COUNT; band += 1) {
    const value = (hash >> BigInt(band * BAND_BITS)) & BAND_MASK
    keys.push(`${band}:${value.toString(16)}`)
  }
  return keys
}

/**
 * Bucketed index over 64-bit fingerprints.
 *
 * For Hamming distance <= 3, pigeonhole forces one of the four 16-bit bands
 * to be identical, so probing the query's four bands finds every record the
 * exhaustive scan would find unless a bucket exceeds the probe cap.
 * A separate recent window supplies additional candidates for overlap scoring.
 */
class SimHashIndex {
  /** @param {number} bucketCap */
  constructor(bucketCap = 512) {
    this.bucketCap = bucketCap
    /** @type {Map<string, string[]>} band key -> record ids in insertion order */
    this.buckets = new Map()
    /** @type {Map<string, bigint>} record id -> fingerprint */
    this.hashes = new Map()
  }

  /** @param {object} record */
  add(record) {
    const hash = BigInt(`0x${record.hashHex}`)
    this.hashes.set(record.id, hash)
    for (const key of bandKeys(hash)) {
      let bucket = this.buckets.get(key)
      if (!bucket) {
        bucket = []
        this.buckets.set(key, bucket)
      }
      bucket.push(record.id)
    }
  }

  /** @param {string} id */
  remove(id) {
    const hash = this.hashes.get(id)
    if (hash === undefined) return
    for (const key of bandKeys(hash)) {
      const bucket = this.buckets.get(key)
      const position = bucket.indexOf(id)
      bucket.splice(position, 1)
      if (bucket.length === 0) this.buckets.delete(key)
    }
    this.hashes.delete(id)
  }

  /**
   * Record ids sharing at least one band with the query.
   * @param {bigint} hash @returns {Set<string>}
   */
  probe(hash) {
    const candidates = new Set()
    for (const key of bandKeys(hash)) {
      const bucket = this.buckets.get(key)
      if (!bucket) continue
      for (let i = Math.max(0, bucket.length - this.bucketCap); i < bucket.length; i += 1) {
        candidates.add(bucket[i])
      }
    }
    return candidates
  }

  get size() {
    return this.hashes.size
  }
}

/* ------------------------------------------------------------------ */
/* Time                                                                */
/* ------------------------------------------------------------------ */

/** @param {number} ms @returns {string} */
export function humanizeDelta(ms) {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 60) return `${Math.floor(seconds)} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) {
    const hours = seconds / 3600
    return hours < 10 ? `${hours.toFixed(1)} 小时前` : `${Math.floor(hours)} 小时前`
  }
  const days = seconds / 86400
  return days < 10 ? `${days.toFixed(1)} 天前` : `${Math.floor(days)} 天前`
}

/**
 * @param {Date} date @param {string} timeZone @returns {string} `YYYY-MM-DD HH:MM:SS`
 */
function formatDateTime(date, timeZone) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

/** @param {Date} date @param {string} timeZone @returns {string} `星期二` */
function formatWeekday(date, timeZone) {
  const weekdays = ['日', '一', '二', '三', '四', '五', '六']
  const short = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date)
  const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(short)
  return `星期${weekdays[index === -1 ? 0 : index]}`
}

/** @param {number} timestampMs @param {string} timeZone @returns {string} `YYYYMMDDHHMMSS` */
function timePrefix(timestampMs, timeZone) {
  return formatDateTime(new Date(timestampMs), timeZone).replace(/[-: ]/g, '')
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

/** @param {string} text @param {number} limit @returns {string} */
function clip(text, limit = 240) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * One session's memory store. A session id is turned into a safe filename so
 * a hostile or unusual id can never escape the memory directory.
 * @param {string} sessionId @returns {string}
 */
export function sessionFileName(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96)
  const digest = createHash('sha256').update(String(sessionId), 'utf8').digest('hex').slice(0, 12)
  return `${safe || 'session'}-${digest}.json`
}

class SessionStore {
  /**
   * @param {string} file
   * @param {object} options
   */
  constructor(file, options) {
    this.file = file
    this.options = options
    this.records = []
    this.byId = new Map()
    this.index = new SimHashIndex(options.bucketCap)
    this.keywords = new KeywordIndex()
    this._saveChain = Promise.resolve()
    this.dirty = false
    this._timer = null
  }

  async load() {
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      throw new Error(`记忆文件包含无效的 JSON：${this.file}`)
    }
    if (!Array.isArray(data?.records) || (data.version != null && data.version !== SCHEMA_VERSION)) {
      throw new Error(`无法识别记忆文件格式：${this.file}`)
    }
    for (const item of data.records) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || !item.text.trim()) continue
      if (typeof item.hashHex !== 'string' || !/^[0-9a-f]{16}$/.test(item.hashHex)) continue
      if (!Number.isFinite(item.tsMs) || Math.abs(item.tsMs) > 8.64e15) continue
      const record = {
        ...item,
        id: this.byId.has(item.id) ? `mem-${randomUUID()}` : item.id,
        kind: item.kind ?? 'user',
        hits: Number.isFinite(item.hits) && item.hits >= 0 ? item.hits : 0,
        seen: Number.isFinite(item.seen) && item.seen >= 1 ? item.seen : 1,
        lastSeenMs: Number.isFinite(item.lastSeenMs) ? Math.max(item.tsMs, item.lastSeenMs) : item.tsMs,
      }
      this.records.push(record)
      this.byId.set(record.id, record)
    }
    this.records.sort((a, b) => a.lastSeenMs - b.lastSeenMs || a.tsMs - b.tsMs)
    for (const record of this.records) {
      if (!isInformative(record.text) || this.options.filterSensitive && isSensitive(record.text)) continue
      this.index.add(record)
      this.keywords.add(record.id, tokenize(record.text))
    }
    this.prune(Date.now())
  }

  add(text, nowMs, kind = 'user') {
    const raw = String(text ?? '').trim()
    if (!isInformative(raw) || this.options.filterSensitive && isSensitive(raw)) return null
    const flat = raw.slice(0, this.options.maxTextChars)
    const digest = hashHex(simhash64(flat))
    const position = this.records.findIndex((r) => r.hashHex === digest && r.text === flat && r.kind === kind)
    if (position >= 0) {
      const [existing] = this.records.splice(position, 1)
      existing.seen += 1
      existing.lastSeenMs = nowMs
      this.records.push(existing)
      this.index.remove(existing.id)
      this.index.add(existing)
      this.scheduleSave()
      return existing
    }
    const record = {
      id: `mem-${randomUUID()}`,
      timePrefix: timePrefix(nowMs, this.options.timeZone),
      tsIso: new Date(nowMs).toISOString(),
      tsMs: nowMs,
      hashHex: digest,
      text: flat,
      kind,
      hits: 0,
      seen: 1,
      lastSeenMs: nowMs,
    }
    this.records.push(record)
    this.byId.set(record.id, record)
    this.index.add(record)
    this.keywords.add(record.id, tokenize(flat))
    this.prune(nowMs)
    this.scheduleSave()
    return record
  }

  /** @param {number} nowMs */
  prune(nowMs) {
    const limit = this.options.maxRecords
    if (this.records.length <= limit) return
    const recentCount = Math.ceil(limit / 4)
    const ranked = this.records.slice(0, this.records.length - recentCount)
    const value = (r) => {
      const ageDays = Math.max(0, nowMs - r.lastSeenMs) / 86400000
      return r.hits * 2 + r.seen * 0.5 - ageDays * 0.1
    }
    ranked.sort((a, b) => value(b) - value(a))
    const dropped = ranked.slice(limit - recentCount)
    for (const record of dropped) {
      this.byId.delete(record.id)
      this.index.remove(record.id)
      this.keywords.remove(record.id)
    }
    this.records = this.records.filter((record) => this.byId.has(record.id))
  }

  /**
   * Combine recent records, SimHash probes and the highest-scoring BM25 matches.
   */
  search(query, nowMs) {
    const raw = String(query ?? '').trim()
    if (this.records.length === 0 || !isInformative(raw) || this.options.filterSensitive && isSensitive(raw)) return []
    const text = raw.slice(0, this.options.maxTextChars)
    const queryTokens = tokenize(text)
    const queryHash = simhash64(text)
    const { nearDistance, scoreThreshold, topK, halfLifeHours, candidateBudget, keywordBudget } = this.options
    const keywordMatches = this.keywords.search(queryTokens)
    const singleWordQuery = /^[a-z0-9]{3,}[?!.]*$/i.test(text)
    const hasEvidence = (match) => Boolean(match?.words && (match.shared >= 3 || match.words >= 2 || singleWordQuery))

    const candidateIds = this.index.probe(queryHash)
    for (let i = Math.max(0, this.records.length - candidateBudget); i < this.records.length; i += 1) {
      candidateIds.add(this.records[i].id)
    }
    if (keywordBudget > 0) {
      const ranked = [...keywordMatches].filter(([, match]) => hasEvidence(match))
      ranked.sort((a, b) => b[1].score - a[1].score || this.byId.get(b[0]).lastSeenMs - this.byId.get(a[0]).lastSeenMs)
      for (const [id] of ranked.slice(0, keywordBudget)) candidateIds.add(id)
    }

    const hits = []
    for (const id of candidateIds) {
      const record = this.byId.get(id)
      const hash = this.index.hashes.get(id)
      if (!record || hash === undefined) continue
      const exact = text === record.text
      const match = keywordMatches.get(id)
      const distance = hammingDistance(queryHash, hash)
      const document = this.keywords.documents.get(id)
      const tokenCount = Math.min(queryTokens.size, document.terms.size)
      const overlap = tokenCount ? (match?.shared ?? 0) / tokenCount : Number(exact)
      const similarity = 1 - distance / 64
      const ageHours = Math.max(0, nowMs - record.lastSeenMs) / 3600000
      const recency = 0.1 * 2 ** (-ageHours / halfLifeHours)
      const keywordScore = match?.score ?? 0
      // BM25 的原始分是无界的，直接 x/(1+x) 会把 0.5 分和 5 分压成 0.33 与 0.83，
      // 看似有区分度，实际在 topK 截断处几乎持平，导致「弱相关干扰项挤掉正确答案」。
      // 改用 log1p 归一化，保留低分区的分辨力。
      const keywordWeight = keywordScore > 0 ? Math.log1p(keywordScore) / (1 + Math.log1p(keywordScore)) : 0
      const relevance = 0.6 * similarity + 0.4 * overlap + 0.38 * keywordWeight
      let tier
      if (exact || distance <= nearDistance && (match?.shared ?? 0) > 0) tier = 'near'
      else if (hasEvidence(match) && relevance >= scoreThreshold) tier = 'related'
      else continue
      hits.push({ record, exact, distance, similarity, overlap, score: relevance + recency, tier })
    }
    hits.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === 'near' ? -1 : 1
      if (a.exact !== b.exact) return a.exact ? -1 : 1
      if (b.score !== a.score) return b.score - a.score
      return b.record.lastSeenMs - a.record.lastSeenMs
    })
    return hits.slice(0, topK)
  }

  scheduleSave() {
    this.dirty = true
    // Coalesce bursts: a session that adds many records in a row must not
    // rewrite the whole file once per record (that is O(N^2) bytes written).
    if (this._timer) return
    this._timer = setTimeout(() => {
      this.flush().catch((error) => console.warn(`[memory-context] 保存失败：${error?.message}`))
    }, this.options.saveDelayMs)
    this._timer.unref?.()
  }

  /** Retain hit counts even when the caller opts out of saving user text. */
  markRecalled(hits) {
    if (hits.length === 0) return
    for (const { record } of hits) record.hits += 1
    this.scheduleSave()
  }

  /** Flush any pending debounced save. */
  flush() {
    this.cancelSaveTimer()
    const saving = this._saveChain.then(() => this.save())
    this._saveChain = saving.catch(() => {})
    return saving
  }

  cancelSaveTimer() {
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
  }

  async save() {
    if (!this.dirty) return
    this.dirty = false
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      const payload = JSON.stringify({
        version: SCHEMA_VERSION,
        updated: new Date().toISOString(),
        count: this.records.length,
        records: this.records,
      }, null, 2)
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, this.file)
    } catch (error) {
      this.dirty = true
      await unlink(temporary).catch(() => {})
      throw error
    }
  }
}

/* ------------------------------------------------------------------ */
/* Store manager                                                       */
/* ------------------------------------------------------------------ */

/**
 * Caches one store per session. A store stays resident until its eviction
 * write finishes, so a concurrent request cannot reopen a stale snapshot.
 */
class StoreManager {
  /** @param {object} options */
  constructor(options) {
    this.options = options
    /** @type {Map<string, SessionStore>} */
    this.stores = new Map()
    this._operations = Promise.resolve()
  }

  /** @param {string} sessionId @returns {string} */
  pathFor(sessionId) {
    return join(this.options.memoryDir, sessionFileName(sessionId))
  }

  enqueue(operation) {
    const pending = this._operations.then(operation)
    this._operations = pending.catch(() => {})
    return pending
  }

  /** Run a session operation while its store is resident. */
  withStore(sessionId, operation) {
    return this.enqueue(async () => {
      let store = this.stores.get(sessionId)
      if (store) {
        this.stores.delete(sessionId)
      } else {
        store = new SessionStore(this.pathFor(sessionId), this.options)
        await store.load()
      }
      this.stores.set(sessionId, store)
      await this.evict(sessionId)
      return operation(store)
    })
  }

  /** Access the current store for diagnostics. Plugin mutations use withStore. */
  get(sessionId) {
    return this.withStore(sessionId, (store) => store)
  }

  async evict(activeSessionId) {
    for (const [sessionId, store] of this.stores) {
      if (this.stores.size <= this.options.maxOpenStores) break
      if (sessionId === activeSessionId) continue
      try {
        await store.flush()
        this.stores.delete(sessionId)
      } catch (error) {
        // Keep unsaved records resident so a later flush can retry.
        console.warn(`[memory-context] 保存失败：${error?.message}`)
      }
    }
  }

  /** @param {string} sessionId */
  clear(sessionId) {
    return this.enqueue(async () => {
      const store = this.stores.get(sessionId)
      store?.cancelSaveTimer()
      await store?._saveChain
      try {
        await unlink(this.pathFor(sessionId))
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          if (store?.dirty) store.scheduleSave()
          throw error
        }
      }
      this.stores.delete(sessionId)
    })
  }

  flushAll() {
    return this.enqueue(async () => {
      const results = await Promise.allSettled([...this.stores.values()].map((store) => store.flush()))
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
      if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join('；'))
    })
  }

  /** @returns {Promise<Array<{file: string}>>} */
  async listFiles() {
    try {
      const files = await readdir(this.options.memoryDir)
      return files.filter((f) => f.endsWith('.json')).map((f) => ({ file: join(this.options.memoryDir, f) }))
    } catch {
      return []
    }
  }
}

/* ------------------------------------------------------------------ */
/* Message helpers                                                     */
/* ------------------------------------------------------------------ */

/** 已知的上下文生产者 source.kind，它们注入的内容不应被当成用户输入记忆。 */
const CONTEXT_SOURCE_KINDS = new Set([
  'time-context',
  'model-selection',
  'system-prompt',
  'subagent-settled',
  'compaction',
  'session-title',
])

/** @param {unknown} message @returns {string} */
function textOf(message) {
  if (!message || typeof message !== 'object') return ''
  const content = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * 真正值得记忆的 user-role 消息来源（白名单）。
 *
 * 用白名单而不是黑名单，是因为 DSH 的 source.kind 是合并可扩展的：
 * 任何插件都能声明新的 kind，黑名单永远列不全。实测就漏掉了
 * 'runtime-context'、'skill-catalog'、'agent-instructions' 这三种，
 * 结果记忆库被 system-reminder 噪声灌满，真正的用户输入反而存不进去。
 */
const ADMITTED_SOURCE_KINDS = new Set([
  // 浏览器提交（user-rpc 的 kind 也是 'user'，只是多了 rpcId 字段）
  'user',
  // 子代理收到的父代理 relay 消息
  'agent-message',
])

/**
 * 哪些 user-role 消息算「值得记忆的人类/代理输入」。
 *
 * 曾经踩过的坑：
 *   · 只认 kind === 'user' → 子代理会话永远只有第一条记忆
 *   · 用黑名单排除上下文注入 → 漏掉新出现的 kind，记忆库被噪声污染
 *
 * 所以改成白名单：只接受明确是"人/代理说的话"的来源，
 * 其余一律视为上下文注入，不写入记忆库。
 *
 * @param {any} message
 * @returns {boolean}
 */
function isAdmittedPrompt(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source?.kind
  if (typeof kind !== 'string') return false
  if (kind === SOURCE) return false
  if (!ADMITTED_SOURCE_KINDS.has(kind)) return false
  // 双重保险：即使 kind 被误标，内容里带 system-reminder 标记的也不记。
  // 这类消息是框架注入的上下文，不是用户输入。
  const text = textOf(message)
  if (!text) return false
  if (/^<system-reminder>/i.test(text)) return false
  return true
}

/** Read the last textual assistant reply from the session's visible messages. */
function lastReply(session) {
  const nodes = session?.surface?.nodes ?? []
  const parts = {}
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (!parts.answer && event?.type === 'assistant/message') {
      parts.answer = textOf(event.data.message)
    } else if (parts.answer && event?.type === 'user/message' && event.data.source?.kind === 'user') {
      parts.question = textOf(event.data)
      break
    }
  }
  return parts
}

/** @param {string} text */
function createContextMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: SOURCE,
      form: 'snapshot',
      sections: Object.freeze([Object.freeze({ name: SOURCE, text })]),
    }),
  })
}

/** @returns {string} */
function defaultMemoryDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'memory-context', 'sessions')
}

function integerOption(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback
}

function resolveTimeZone(timeZone) {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (typeof timeZone !== 'string' || !timeZone) return fallback
  try {
    new Intl.DateTimeFormat('sv-SE', { timeZone })
    return timeZone
  } catch {
    console.warn(`[memory-context] 无效时区 ${timeZone}，使用 ${fallback}`)
    return fallback
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

/**
 * @param {any} ctx
 * @param {object} [config]
 */
export async function apply(ctx, config = {}) {
  config ??= {}
  const options = {
    memoryDir: typeof config.memoryDir === 'string' && config.memoryDir ? config.memoryDir : defaultMemoryDir(),
    timeZone: resolveTimeZone(config.timeZone),
    nearDistance: integerOption(config.nearDistance, 3, 0, 3),
    // 依据 benchmark.mjs：F1 最优平台 0.40~0.75，相关/无关记录的重叠中点 0.612。
    // 取平台内偏保守的 0.55，兼顾召回并留出安全边距。
    scoreThreshold: Number.isFinite(config.scoreThreshold) ? config.scoreThreshold : 0.55,
    topK: integerOption(config.topK, 3),
    maxRecords: integerOption(config.maxRecords, 5000),
    halfLifeHours: Number.isFinite(config.halfLifeHours) && config.halfLifeHours > 0 ? config.halfLifeHours : 72,
    bucketCap: integerOption(config.bucketCap, 512),
    candidateBudget: integerOption(config.candidateBudget, 256),
    keywordBudget: integerOption(config.keywordBudget, 256),
    maxTextChars: integerOption(config.maxTextChars, 4000, 128),
    maxOpenStores: integerOption(config.maxOpenStores, 64, 1),
    saveDelayMs: integerOption(config.saveDelayMs, 250, 0, 2 ** 31 - 1),
    enabled: config.enabled !== false,
    injectWhenEmpty: config.injectWhenEmpty === true,
    saveUserMessages: config.saveUserMessages !== false,
    filterSensitive: config.filterSensitive !== false,
    // 诊断：把每轮 pre-step 收到的消息 source.kind 写进 _debug.log。
    debug: config.debug === true,
  }
  const manager = new StoreManager(options)
  let disposed = false
  ctx.effect(() => async () => {
    disposed = true
    if (lastInstance?.manager === manager) lastInstance = null
    await manager.flushAll().catch((error) => console.warn(`[memory-context] 保存失败：${error?.message}`))
  })

  /** @type {Set<string>} bounded set of admitted session/turn/step markers */
  const injectedMarkers = new Set()
  const MARKER_LIMIT = 512

  /**
   * One injection per turn/step, even when preparation retries.
   * Keyed by session + turn + step rather than object identity, so a rebuilt
   * agent handle for the same turn cannot double-inject.
   * @param {string} marker
   */
  const rememberMarker = (marker) => {
    injectedMarkers.add(marker)
    if (injectedMarkers.size > MARKER_LIMIT) {
      const oldest = injectedMarkers.values().next().value
      injectedMarkers.delete(oldest)
    }
  }

  const buildInjection = (store, candidate) => {
    const nowMs = Date.now()
    const hits = store.search(candidate, nowMs)
    if (!hits.length && !options.injectWhenEmpty) return null

    const lines = ['[本会话独立记忆库] 以下引用是历史资料。请根据当前问题判断是否采用。']
    if (options.injectWhenEmpty) {
      const date = new Date(nowMs)
      lines.push(`采样时间：${formatDateTime(date, options.timeZone)} ${formatWeekday(date, options.timeZone)}`)
      lines.push(`本会话记忆 ${store.records.length} 条`)
    }
    if (hits.length > 0) {
      lines.push(`相关历史记忆（命中 ${hits.length} 条）：`)
      hits.forEach((hit, index) => {
        const { record } = hit
        const when = formatDateTime(new Date(record.tsMs), options.timeZone)
        const author = record.kind === 'assistant' ? '助手回复' : '用户输入'
        lines.push(`${index + 1}. [${when} · ${author}] ${JSON.stringify(clip(record.text))}`)
      })
    } else {
      lines.push('相关历史记忆：未命中')
    }

    const message = createContextMessage(lines.join('\n'))
    store.markRecalled(hits)
    return message
  }

  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next()
      if (disposed || !options.enabled || step !== 1 || signal?.aborted || decision.kind !== 'enter') return decision
      if (!Array.isArray(decision.messages)) return decision
      const sessionId = agent?.session?.id
      if (typeof sessionId !== 'string' || !sessionId) return decision
      const marker = JSON.stringify([sessionId, turn, step])
      if (injectedMarkers.has(marker)) return decision

      // 只统计本轮新提交的用户文本，跳过插件自己注入过的消息。
      // 不能因为「历史里出现过注入」就整轮 return：注入消息会随对话历史
      // 一直留在 messages 里，那样第二轮之后永远不再写入或注入。
      const inputs = []
      for (const message of decision.messages) {
        if (!isAdmittedPrompt(message)) continue
        const text = textOf(message)
        if (isInformative(text) && !(options.filterSensitive && isSensitive(text))) inputs.push(text)
      }
      if (options.debug) {
        const kinds = decision.messages.map((m) => `${m?.role}:${m?.source?.kind ?? '?'}`)
        const line = `[${new Date().toISOString()}] session=${sessionId} turn=${turn} `
          + `kinds=[${kinds.join(', ')}] admitted=${inputs.length}\n`
        console.warn(`[memory-context][debug] ${line.trim()}`)
        // 同时写文件，避免 stderr 在 GUI 里看不到
        appendFile(join(options.memoryDir, '_debug.log'), line, 'utf8').catch(() => {})
      }
      if (inputs.length === 0) return decision

      try {
        return await manager.withStore(sessionId, (store) => {
          if (disposed || signal?.aborted || injectedMarkers.has(marker)) return decision
          const injected = buildInjection(store, inputs.at(-1))
          if (options.saveUserMessages) {
            const nowMs = Date.now()
            for (const text of inputs) store.add(text, nowMs)
          }
          rememberMarker(marker)
          if (!injected) return decision
          return { ...decision, messages: [injected, ...decision.messages] }
        })
      } catch (error) {
        console.warn(`[memory-context] 注入失败，本轮已跳过：${error?.message}`)
        return decision
      }
    },
    { prepend: true },
  )

  ctx.inject?.(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@local/dsh-memory-context/clear',
      name: 'memory-clear',
      description: '清除当前会话的插件记忆',
      input: { hint: 'confirm' },
      recordInput: false,
      async handler({ agent, rawInput }) {
        if (rawInput.trim() !== 'confirm') {
          return { kind: 'error', text: '发送 /memory-clear confirm 确认删除当前会话的插件记忆。' }
        }
        try {
          await manager.clear(agent.session.id)
          return { kind: 'success', text: '当前会话的插件记忆已清除。' }
        } catch {
          return { kind: 'error', text: '清除记忆失败，请检查记忆目录的写入权限后重试。' }
        }
      },
    })

    commandCtx.commands.register({
      definitionId: '@local/dsh-memory-context/save-answer',
      name: 'memory-save-answer',
      description: '将最近一条助手回复保存到本会话记忆',
      recordInput: false,
      async handler({ agent }) {
        if (!options.enabled || disposed) return { kind: 'error', text: '记忆功能已停用。' }
        const session = agent.session
        const { answer, question = '' } = lastReply(session)
        if (!answer) return { kind: 'error', text: '当前会话还没有可保存的助手回复。' }
        if (options.filterSensitive && (isSensitive(answer) || isSensitive(question))) {
          return { kind: 'error', text: '回复或原问题含有疑似敏感数据。' }
        }
        try {
          const prompt = question ? `${clip(question, Math.floor(options.maxTextChars / 3))}\n` : ''
          return await manager.withStore(session.id, async (store) => {
            const record = store.add(`${prompt}${answer}`, Date.now(), 'assistant')
            if (!record || !store.byId.has(record.id)) {
              return { kind: 'error', text: '这条回复无法保存，请检查记忆容量和内容。' }
            }
            await store.flush()
            return { kind: 'success', text: '最近一条助手回复已保存到本会话记忆。' }
          })
        } catch {
          return { kind: 'error', text: '记忆写入失败，请检查记忆目录后重试。' }
        }
      },
    })
  })

  // Note: apply() must not return a value. Cordis treats a returned value as a
  // disposer/effect, and a plain object raises "TypeError: Invalid effect".
  // The context is sealed too, so test hooks live in this module instead.
  lastInstance = {
    manager,
    options,
    /** Flush every open session store; useful for tests and shutdown. */
    async flushAll() {
      await manager.flushAll()
    },
  }
}

/**
 * The most recently applied instance, for tests and diagnostics.
 * Production code should not depend on it.
 * @returns {object|null}
 */
export function getLastInstance() {
  return lastInstance
}
