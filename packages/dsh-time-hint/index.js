/**
 * Time hint for DeepSeek Harness.
 *
 * 从 dsh-memory-context 中独立出来的「时间提示」显示层：
 *   · 每轮开头给出当前时间、星期、时区；
 *   · 距上次交互超过阈值（默认三小时）时，明确提醒上下文可能已失效；
 *   · 检测到本轮已有内置 dsh-time-context 的时间块时自动退让，避免重复报时。
 *
 * 只依赖 Node 内置模块与传入的 Cordis 上下文，不 import 任何 @deepseek-ai 包。
 */

import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'time-hint'

/** 本插件注入消息的 source.kind，用于自我识别与去重。 */
const SOURCE = 'time-hint'

/**
 * 已知的上下文生产者 source.kind。
 * 它们不是「人的一次交互」，所以不参与空闲计时，否则会把自己注入的时间块
 * 当成用户刚刚说过话，让三小时提示永远不触发。
 */
const NON_HUMAN_KINDS = new Set([
  'time-context',
  'time-hint',
  'memory-context',
  'model-selection',
  'system-prompt',
  'subagent-settled',
  'compaction',
  'session-title',
  'retry',
])

/** @type {{options: object}|null} */
let lastInstance = null

/* ------------------------------------------------------------------ */
/* 格式化                                                              */
/* ------------------------------------------------------------------ */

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

/**
 * 把毫秒差写成便于阅读的中文时长。
 * 只保留两级单位：说「3 天 5 小时」就够了，秒级精度在小时量级上没有意义。
 * 整单位时省略后面的零，避免「3 小时 0 分」这种别扭说法。
 * @param {number} ms @returns {string}
 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
  if (minutes > 0) return `${minutes} 分`
  return `${seconds} 秒`
}

/** @param {string|undefined} timeZone @returns {string} */
function resolveTimeZone(timeZone) {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (typeof timeZone !== 'string' || !timeZone) return fallback
  try {
    new Intl.DateTimeFormat('sv-SE', { timeZone })
    return timeZone
  } catch {
    console.warn(`[time-hint] 无效时区 ${timeZone}，使用 ${fallback}`)
    return fallback
  }
}

/* ------------------------------------------------------------------ */
/* 会话扫描                                                            */
/* ------------------------------------------------------------------ */

/**
 * 找「本轮开始之前」最后一次真人交互的时间。
 *
 * 为什么要卡在 turn/start 上：step 1 时本轮的用户消息往往已经进了 decision，
 * 直接取最新消息会得到「刚刚才说过话」，三小时提示就永远不会触发。
 * 扫描到本轮起点就停，往前找上一条真实消息。
 *
 * @param {any} session @param {number} turn @returns {number|null}
 */
function lastActivityBeforeTurn(session, turn) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session.eventAt !== 'function') return null

  let boundary = -1
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'turn/start' && event.data?.turn === turn) {
      boundary = i
      break
    }
  }

  const start = boundary >= 0 ? boundary - 1 : nodes.length - 1
  for (let i = start; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (!event) continue
    if (event.type !== 'user/message'
      && event.type !== 'assistant/message'
      && event.type !== 'tool/result') continue
    const kind = event.data?.source?.kind ?? event.data?.message?.source?.kind
    if (typeof kind === 'string' && NON_HUMAN_KINDS.has(kind)) continue
    if (typeof event.time === 'number') return event.time
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 文本与消息                                                          */
/* ------------------------------------------------------------------ */

/**
 * 组装本轮提示文本。
 * @param {{nowMs: number, lastMs: number|null, options: any, withTime: boolean}} input
 * @returns {string|null} 无内容可补时返回 null
 */
function buildText({ nowMs, lastMs, options, withTime }) {
  const lines = []

  if (withTime) {
    const date = new Date(nowMs)
    const stamp = `${formatDateTime(date, options.timeZone)} ${formatWeekday(date, options.timeZone)}`
    lines.push(`[时间提示] 当前 ${stamp}（${options.timeZone}）。`)
  }

  if (typeof lastMs === 'number' && Number.isFinite(lastMs)) {
    const gap = nowMs - lastMs
    if (gap >= options.idleThresholdMs) {
      lines.push(
        `[时间提示] 距上次交互 ${formatDuration(gap)}，已超过 ${options.idleLabel} 阈值：`
        + '中间可能发生过你没看到的事情，先确认对方是否还在同一话题上，不要直接接续旧上下文。',
      )
    } else if (!withTime) {
      // 内置时间块已覆盖当前时间，且未超阈值 —— 本轮无需补充任何内容。
      return null
    }
  } else if (!withTime) {
    return null
  }

  return lines.length > 0 ? lines.join('\n') : null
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

function integerOption(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback
}

/* ------------------------------------------------------------------ */
/* 插件                                                                */
/* ------------------------------------------------------------------ */

/**
 * @param {any} ctx
 * @param {object} [config]
 */
export async function apply(ctx, config = {}) {
  config ??= {}
  const idleHours = Number.isFinite(config.idleThresholdHours) && config.idleThresholdHours > 0
    ? config.idleThresholdHours
    : 3
  const options = {
    timeZone: resolveTimeZone(config.timeZone),
    idleThresholdMs: Number.isFinite(config.idleThresholdMs) && config.idleThresholdMs > 0
      ? config.idleThresholdMs
      : idleHours * 3600 * 1000,
    // 阈值文案要跟着实际阈值走，否则用 idleThresholdMs 覆盖时会说出错误的时长。
    idleLabel: Number.isFinite(config.idleThresholdMs) && config.idleThresholdMs > 0
      ? formatDuration(config.idleThresholdMs)
      : (Number.isFinite(config.idleThresholdHours) && config.idleThresholdHours > 0
        ? `${config.idleThresholdHours} 小时`
        : '3 小时'),
    injectAtStep: integerOption(config.injectAtStep, 1, 1),
    enabled: config.enabled !== false,
    // 自适应共存：本轮若已有内置 dsh-time-context 的时间块，就只补空闲提醒。
    detectTimeContext: config.detectTimeContext !== false,
    debug: config.debug === true,
    debugFile: typeof config.debugFile === 'string' && config.debugFile ? config.debugFile : '',
  }

  let disposed = false
  /** @type {Map<string, number>} 会话 -> 上次见到的时刻（日志扫描失败时的兜底） */
  const lastSeen = new Map()
  /** @type {Set<string>} 每轮只注入一次 */
  const markers = new Set()
  const MARKER_LIMIT = 512

  ctx.effect?.(() => () => {
    disposed = true
    lastSeen.clear()
    markers.clear()
    if (lastInstance?.options === options) lastInstance = null
  })

  const remember = (marker) => {
    markers.add(marker)
    if (markers.size > MARKER_LIMIT) {
      const oldest = markers.values().next().value
      markers.delete(oldest)
    }
  }

  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next()
      if (disposed || !options.enabled) return decision
      if (step !== options.injectAtStep) return decision
      if (signal?.aborted || decision.kind !== 'enter') return decision
      if (!Array.isArray(decision.messages)) return decision

      const sessionId = agent?.session?.id
      if (typeof sessionId !== 'string' || !sessionId) return decision
      const marker = `${sessionId}:${turn}:${step}`
      if (markers.has(marker)) return decision

      const nowMs = Date.now()
      const session = agent.session
      let lastMs = lastActivityBeforeTurn(session, turn)
      if (lastMs === null) lastMs = lastSeen.get(sessionId) ?? null

      const hasBuiltInTime = options.detectTimeContext
        && decision.messages.some((message) => message?.source?.kind === 'time-context')

      const text = buildText({ nowMs, lastMs, options, withTime: !hasBuiltInTime })
      lastSeen.set(sessionId, nowMs)
      remember(marker)

      if (options.debug) {
        const line = `[${new Date().toISOString()}] session=${sessionId} turn=${turn} step=${step} `
          + `builtIn=${hasBuiltInTime} lastMs=${lastMs} `
          + `gapMs=${lastMs === null ? 'n/a' : nowMs - lastMs} `
          + `thresholdMs=${options.idleThresholdMs} inject=${text ? 'yes' : 'no'}`
        console.warn(`[time-hint][debug] ${line}`)
        if (options.debugFile) appendFile(options.debugFile, `${line}\n`, 'utf8').catch(() => {})
      }

      if (!text) return decision
      return { ...decision, messages: [createContextMessage(text), ...decision.messages] }
    },
    { prepend: true },
  )

  lastInstance = { options }

  // 启动标记：用来确认模块代次与 apply 是否真的执行过。
  // 这个文件由测试探针读取，不属于运行期功能。
  if (options.debug) {
    const marker = `[${new Date().toISOString()}] apply() 执行 pid=${process.pid} `
      + `threshold=${options.idleThresholdMs} detect=${options.detectTimeContext} `
      + `zone=${options.timeZone}\n`
    appendFile(options.debugFile || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'time-hint-startup.log'), marker, 'utf8')
      .catch(() => {})
  }
}

/** 测试用：取最近一次 apply 的实例。 @returns {{options: object}|null} */
export function getLastInstance() {
  return lastInstance
}
