/**
 * 宿主服务解析（0.39.4）。
 *
 * 背景：DSH 0.2.3 的 fiber 隔离下，插件 fiber 里 `ctx.get('sessions'/'agents')`
 * 可能恒为 undefined（真机日志：boot 期全 undefined；写合成 turn 时 agents 仍不可见）。
 * cordis 的 `ctx.inject(deps, fn)` 回调拿到的是**注入命名空间**，服务一定在其同名
 * 属性上 —— 这是隔离 fiber 下唯一可靠的取法。
 *
 * 这里把「捕获 + 解析」收敛到一处，供 index.js（运行中守卫/flush/游标对齐）与
 * session-trash.js（live 会话判定）共用，避免各处各写一套 ctx.get 兜底
 * （srv-audit D1：只有 resolveSession 用捕获时，运行中守卫在真机形态下失效）。
 */
const captured = { sessions: null, agents: null }

/** 诊断日志出口（0.68.4）：由 `DSH_MESSAGE_OPS_DEBUG` 控制，避免启动期刷屏。 */
function debugLog(message) {
  const raw = process.env.DSH_MESSAGE_OPS_DEBUG
  if (typeof raw !== 'string' || raw === '') return
  const v = raw.trim().toLowerCase()
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return
  console.log(message)
}

function take(scope) {
  if (!scope) return
  let sessions = null
  let agents = null
  try {
    sessions = typeof scope.get === 'function' ? scope.get('sessions') : scope.sessions
    agents = typeof scope.get === 'function' ? scope.get('agents') : scope.agents
  } catch {
    /* 隔离上下文里 get 可能抛 */
  }
  if (sessions && typeof sessions.get === 'function' && captured.sessions !== sessions) {
    captured.sessions = sessions
    debugLog('[message-ops] service captured: sessions')
  }
  if (agents && typeof agents.get === 'function' && captured.agents !== agents) {
    captured.agents = agents
    debugLog('[message-ops] service captured: agents')
  }
}

/**
 * 在 apply 期捕获 sessions/agents：先试探当前 ctx，再各注册一次 inject。
 * @param {object} ctx 宿主 ctx
 * @returns {{sessions: object|null, agents: object|null}} 捕获结果（可能仍为空）
 */
export function captureServices(ctx) {
  take(ctx)
  for (const name of ['sessions', 'agents']) {
    try {
      ctx.inject([name], sub => take(sub))
    } catch {
      /* 老宿主没有该服务 / 已卸载 */
    }
  }
  return captured
}

/**
 * 清空捕获（仅供测试：真实运行期捕获一旦成立就不该丢失）。
 * @returns {void}
 */
export function resetCapturedServicesForTests() {
  captured.sessions = null
  captured.agents = null
}

/**
 * 取宿主服务：捕获实例优先，其次 ctx.get，最后属性访问。
 * @param {object} ctx 宿主 ctx
 * @param {'sessions'|'agents'} name 服务名
 * @returns {object|null} 服务实例
 */
export function serviceOf(ctx, name) {
  const hit = captured[name]
  if (hit && typeof hit.get === 'function') return hit
  try {
    if (ctx && typeof ctx.get === 'function') {
      const svc = ctx.get(name)
      if (svc) return svc
    }
  } catch {
    /* 隔离上下文 / 老宿主 */
  }
  try {
    if (ctx && ctx[name]) return ctx[name]
  } catch {
    /* getter 抛 */
  }
  return null
}
