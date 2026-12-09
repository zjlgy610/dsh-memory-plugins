/**
 * verify.mjs — dsh-time-hint 自检。
 * 直接构造假的 ctx 与 session，不依赖任何 @deepseek-ai 包。
 *
 * 运行：node verify.mjs
 */

import { apply, getLastInstance, formatDuration } from './index.js'

let pass = 0
let fail = 0

function check(ok, label, extra = '') {
  if (ok) {
    pass += 1
    console.log(`  [PASS] ${label}`)
  } else {
    fail += 1
    console.log(`  [FAIL] ${label}${extra ? ` — ${extra}` : ''}`)
  }
}

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                          */
/* ------------------------------------------------------------------ */

/**
 * 构造一个插件实例。
 * @param {object} config
 * @returns {Promise<{handler: Function, api: any, disposers: Function[]}>}
 */
async function makePlugin(config = {}) {
  let handler = null
  const disposers = []
  const ctx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn
      return () => {}
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
    inject() {},
  }
  await apply(ctx, config)
  return { handler, api: getLastInstance(), disposers }
}

/**
 * 构造一个可控的假会话。
 * @param {Array<{type: string, turn?: number, time: number, kind?: string}>} events
 */
function makeSession(events) {
  return {
    id: 'session-test',
    seq: events.length,
    surface: { nodes: events.map((_, i) => i) },
    eventAt(seq) {
      const e = events[seq]
      if (!e) return undefined
      if (e.type === 'turn/start') return { type: 'turn/start', time: e.time, data: { turn: e.turn } }
      if (e.type === 'user/message') {
        return { type: 'user/message', time: e.time, data: { role: 'user', source: { kind: e.kind ?? 'user' } } }
      }
      if (e.type === 'assistant/message') {
        return { type: 'assistant/message', time: e.time, data: { message: { role: 'assistant' } } }
      }
      if (e.type === 'tool/result') return { type: 'tool/result', time: e.time, data: {} }
      return { type: e.type, time: e.time, data: {} }
    },
  }
}

/** 跑一次 pre-step，返回注入的文本（没有则 null）。 */
async function run(handler, { session, turn, step = 1, messages = [] }) {
  const decision = await handler(
    { agent: { session }, turn, step, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages }),
  )
  const injected = decision.messages.find((m) => m?.source?.kind === 'time-hint')
  return injected ? injected.content[0].text : null
}

function userMsg(text = '随便说点什么', kind = 'user') {
  return { id: `m-${Math.random().toString(16).slice(2)}`, role: 'user', content: [{ type: 'text', text }], source: { kind } }
}

const HOUR = 3600 * 1000

/* ------------------------------------------------------------------ */
/* 1. 时长格式化                                                       */
/* ------------------------------------------------------------------ */

console.log('\n1. 时长格式化')

check(formatDuration(0) === '0 秒', '0 毫秒 -> 0 秒', formatDuration(0))
check(formatDuration(45_000) === '45 秒', '45 秒', formatDuration(45_000))
check(formatDuration(5 * 60_000) === '5 分', '5 分钟', formatDuration(5 * 60_000))
check(formatDuration(3 * HOUR) === '3 小时', '整小时不带零分', formatDuration(3 * HOUR))
check(formatDuration(3 * HOUR + 25 * 60_000) === '3 小时 25 分', '3 小时 25 分', formatDuration(3 * HOUR + 25 * 60_000))
check(formatDuration(50 * HOUR) === '2 天 2 小时', '50 小时 = 2 天 2 小时', formatDuration(50 * HOUR))
check(formatDuration(48 * HOUR) === '2 天', '整两天不带零小时', formatDuration(48 * HOUR))
check(formatDuration(-5000) === '0 秒', '负数钳制为 0', formatDuration(-5000))

/* ------------------------------------------------------------------ */
/* 2. 三小时阈值                                                       */
/* ------------------------------------------------------------------ */

console.log('\n2. 三小时未交互阈值')

{
  // 上一轮在 4 小时前结束，本轮刚开始。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 4 * HOUR - 60_000 },
    { type: 'user/message', time: now - 4 * HOUR, kind: 'user' },
    { type: 'assistant/message', time: now - 4 * HOUR + 30_000 },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 2 })
  check(text !== null, '4 小时间隔触发提示')
  check(text?.includes('已超过 3 小时 阈值'), '文案含阈值说明', text ?? '')
  // 最后一次真实交互是 assistant 那条，在 4 小时前再加 30 秒，故显示 3 小时 59 分。
  check(text?.includes('距上次交互 3 小时 59 分'), '文案含实际间隔', text ?? '')
}

{
  // 只隔了 10 分钟，不应触发空闲提醒。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 20 * 60_000 },
    { type: 'user/message', time: now - 10 * 60_000, kind: 'user' },
    { type: 'assistant/message', time: now - 9 * 60_000 },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 2 })
  check(text !== null, '10 分钟间隔仍有时间提示')
  check(!text?.includes('距上次交互'), '10 分钟不触发空闲提醒', text ?? '')
  check(text?.includes('当前 '), '仍有当前时间', text ?? '')
}

{
  // 恰好卡在阈值边界（3 小时 + 1 秒）应触发。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 3 * HOUR - 2000 },
    { type: 'user/message', time: now - 3 * HOUR - 1000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 2 })
  check(text?.includes('距上次交互'), '刚过 3 小时即触发', text ?? '')
}

{
  // 差 1 秒没到阈值，不应触发。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 3 * HOUR },
    { type: 'user/message', time: now - 3 * HOUR + 2000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 2 })
  check(!text?.includes('距上次交互'), '差 2 秒不触发（边界正确）', text ?? '')
}

/* ------------------------------------------------------------------ */
/* 3. 自定义阈值                                                       */
/* ------------------------------------------------------------------ */

console.log('\n3. 自定义阈值')

{
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 40 * 60_000 },
    { type: 'user/message', time: now - 35 * 60_000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false, idleThresholdHours: 0.5 })
  const text = await run(handler, { session, turn: 2 })
  check(text?.includes('距上次交互'), '0.5 小时阈值下 35 分钟即触发', text ?? '')
  check(text?.includes('已超过 0.5 小时 阈值'), '文案反映自定义阈值', text ?? '')
}

{
  // 直接用 idleThresholdMs 覆盖时，文案必须跟着毫秒值走，不能说成默认的 3 小时。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 30_000 },
    { type: 'user/message', time: now - 20_000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler, api } = await makePlugin({
    timeZone: 'Asia/Shanghai', detectTimeContext: false, idleThresholdMs: 5_000,
  })
  check(api.options.idleThresholdMs === 5_000, 'idleThresholdMs 生效', String(api.options.idleThresholdMs))
  const text = await run(handler, { session, turn: 2 })
  check(text?.includes('距上次交互'), '5 秒阈值下 20 秒即触发', text ?? '')
  check(text?.includes('已超过 5 秒 阈值'), '文案跟随 idleThresholdMs', text ?? '')
  check(!text?.includes('3 小时'), '文案未错误沿用默认 3 小时', text ?? '')
}

/* ------------------------------------------------------------------ */
/* 4. 自适应共存                                                       */
/* ------------------------------------------------------------------ */

console.log('\n4. 与内置 time-context 共存')

{
  // 内置时间块存在，且未超阈值 -> 本轮什么都不补。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 10 * 60_000 },
    { type: 'user/message', time: now - 5 * 60_000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai' })
  const text = await run(handler, {
    session,
    turn: 2,
    messages: [userMsg('Time sampled while preparing turn 2', 'time-context'), userMsg('新问题')],
  })
  check(text === null, '内置时间块存在且未超阈值 -> 不注入', String(text))
}

{
  // 内置时间块存在，但已超三小时 -> 只补空闲提醒，不重复报时间。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 5 * HOUR },
    { type: 'user/message', time: now - 5 * HOUR + 60_000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai' })
  const text = await run(handler, {
    session,
    turn: 2,
    messages: [userMsg('Time sampled while preparing turn 2', 'time-context'), userMsg('新问题')],
  })
  check(text !== null, '内置时间块存在但超阈值 -> 仍注入')
  check(text?.includes('距上次交互'), '补了空闲提醒', text ?? '')
  check(!text?.includes('当前 '), '未重复报当前时间', text ?? '')
}

{
  // detectTimeContext: false 时忽略内置块，总是报时间。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 10 * 60_000 },
    { type: 'user/message', time: now - 5 * 60_000, kind: 'user' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, {
    session,
    turn: 2,
    messages: [userMsg('Time sampled while preparing turn 2', 'time-context'), userMsg('新问题')],
  })
  check(text?.includes('当前 '), '关闭检测后照常报时间', text ?? '')
}

/* ------------------------------------------------------------------ */
/* 5. 上下文生产者不算「交互」                                          */
/* ------------------------------------------------------------------ */

console.log('\n5. 上下文生产者不算交互')

{
  // 上一轮结束于 5 小时前，之后只有插件注入的时间块。
  // 若把注入块当成交互，间隔会被算成 0，三小时提示就永远不触发。
  const now = Date.now()
  const session = makeSession([
    { type: 'turn/start', turn: 1, time: now - 5 * HOUR - 60_000 },
    { type: 'user/message', time: now - 5 * HOUR, kind: 'user' },
    { type: 'user/message', time: now - 60_000, kind: 'time-context' },
    { type: 'user/message', time: now - 30_000, kind: 'memory-context' },
    { type: 'turn/start', turn: 2, time: now },
  ])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 2 })
  check(text?.includes('距上次交互'), '插件注入块未被误算为交互', text ?? '')
  check(text?.includes('5 小时'), '间隔按真实交互计算', text ?? '')
}

/* ------------------------------------------------------------------ */
/* 6. 幂等与步数                                                       */
/* ------------------------------------------------------------------ */

console.log('\n6. 幂等与步数')

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const first = await run(handler, { session, turn: 1, step: 1 })
  const second = await run(handler, { session, turn: 1, step: 1 })
  check(first !== null, '首次注入成功')
  check(second === null, '同一 turn/step 重复调用不重复注入', String(second))
}

{
  // step 2 默认不注入。
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 1, step: 2 })
  check(text === null, 'step 2 默认不注入', String(text))
}

{
  // injectAtStep: 2 时改在 step 2 注入。
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false, injectAtStep: 2 })
  const at1 = await run(handler, { session, turn: 1, step: 1 })
  const at2 = await run(handler, { session, turn: 1, step: 2 })
  check(at1 === null, 'injectAtStep=2 时 step 1 不注入', String(at1))
  check(at2 !== null, 'injectAtStep=2 时 step 2 注入', String(at2))
}

/* ------------------------------------------------------------------ */
/* 7. 停用与中止                                                       */
/* ------------------------------------------------------------------ */

console.log('\n7. 停用与中止')

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', enabled: false })
  const text = await run(handler, { session, turn: 1 })
  check(text === null, 'enabled=false 不注入', String(text))
}

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai' })
  const decision = await handler(
    { agent: { session }, turn: 1, step: 1, signal: { aborted: true } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  check(decision.messages.length === 0, 'signal 已中止时不注入')
}

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai' })
  const decision = await handler(
    { agent: { session }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'reject', reason: 'test' }),
  )
  check(decision.kind === 'reject', 'decision.kind=reject 时原样返回')
}

/* ------------------------------------------------------------------ */
/* 8. 消息结构                                                         */
/* ------------------------------------------------------------------ */

console.log('\n8. 消息结构')

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const decision = await handler(
    { agent: { session }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMsg('原始消息')] }),
  )
  const injected = decision.messages[0]
  check(decision.messages.length === 2, '注入后消息数 +1')
  check(injected.source.kind === 'time-hint', 'source.kind 正确')
  check(injected.source.form === 'snapshot', 'source.form 为 snapshot')
  check(injected.source.sections[0].name === 'time-hint', 'sections 名称正确')
  check(injected.role === 'user', 'role 为 user')
  check(Array.isArray(injected.content) && injected.content[0].type === 'text', 'content 为 text 块')
  check(Object.isFrozen(injected), '注入消息已冻结')
  check(decision.messages[1].content[0].text === '原始消息', '原有消息顺序保持在后')
}

/* ------------------------------------------------------------------ */
/* 9. 时区                                                             */
/* ------------------------------------------------------------------ */

console.log('\n9. 时区处理')

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler, api } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  check(api.options.timeZone === 'Asia/Shanghai', '显式时区被采用', api.options.timeZone)
  const text = await run(handler, { session, turn: 1 })
  check(text?.includes('Asia/Shanghai'), '文案标注时区', text ?? '')
}

{
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler, api } = await makePlugin({ timeZone: 'Not/AZone', detectTimeContext: false })
  check(api.options.timeZone !== 'Not/AZone', '非法时区回退到系统时区', api.options.timeZone)
  const text = await run(handler, { session, turn: 1 })
  check(text !== null, '非法时区下仍能注入')
}

{
  // 时间文本里应带星期。
  const now = Date.now()
  const session = makeSession([{ type: 'turn/start', turn: 1, time: now }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 1 })
  check(/星期[日一二三四五六]/.test(text ?? ''), '文案含星期', text ?? '')
}

/* ------------------------------------------------------------------ */
/* 10. 卸载                                                            */
/* ------------------------------------------------------------------ */

console.log('\n10. 卸载')

{
  const { disposers } = await makePlugin({ timeZone: 'Asia/Shanghai' })
  check(disposers.length === 1, '注册了 1 个卸载钩子', String(disposers.length))
  check(typeof disposers[0] === 'function', '卸载钩子可调用')
  let ok = true
  try {
    await disposers[0]()
  } catch {
    ok = false
  }
  check(ok, '卸载未抛错')
}

/* ------------------------------------------------------------------ */
/* 11. 无会话历史的兜底                                                 */
/* ------------------------------------------------------------------ */

console.log('\n11. 无会话历史')

{
  const session = makeSession([{ type: 'turn/start', turn: 1, time: Date.now() }])
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  const text = await run(handler, { session, turn: 1 })
  check(text !== null, '首轮无历史仍给出当前时间')
  check(!text?.includes('距上次交互'), '首轮不误报空闲', text ?? '')
}

{
  // session 完全没有 surface / eventAt 时也不能崩。
  const bare = { id: 'session-bare' }
  const { handler } = await makePlugin({ timeZone: 'Asia/Shanghai', detectTimeContext: false })
  let ok = true
  let text = null
  try {
    text = await run(handler, { session: bare, turn: 1 })
  } catch {
    ok = false
  }
  check(ok, '裸会话对象不崩溃')
  check(text !== null, '裸会话仍给出当前时间', String(text))
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('存在失败项')
  process.exitCode = 1
} else {
  console.log('全部通过')
}
