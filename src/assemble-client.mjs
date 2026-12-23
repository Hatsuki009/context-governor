// @ts-check
// context-governor / src/assemble-client.mjs —— 消费 memory-core 的 assemble_request 契约
//
// 严格零耦合：只通过公开 HTTP 协议交互，绝不读写 memory-core 本地目录或 nodes.jsonl。
// 失败一律降级返回 { ok: false, degraded: true, reason }，绝不抛异常；
// 调用方必须记录告警，且绝不允许静默回退到独立滚动摘要。

export const DEFAULT_ASSEMBLE_URL = 'http://127.0.0.1:3737/api/v1/organ/assemble_request';
export const DEFAULT_FIDELITY_BUDGET = 'balanced';
export const DEFAULT_ASSEMBLE_TIMEOUT_MS = 800;

/**
 * 把 decisions 归一化为可展示的短字符串数组（不生造字段名，只做截断与拼接）。
 * @param {any} raw
 * @param {number} [maxItems]
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function normalizeDecisions(raw, maxItems = 6, maxChars = 160) {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  /** @type {string[]} */
  const out = [];
  for (const item of list) {
    if (out.length >= maxItems) break;
    let text = '';
    if (typeof item === 'string') {
      text = item;
    } else if (item && typeof item === 'object') {
      const kind = item.type || item.kind || item.op || item.action || '';
      const reason = item.reason || item.detail || item.note || item.summary || item.text || '';
      text = [kind, reason].map((x) => String(x || '').trim()).filter(Boolean).join(': ');
      if (!text) text = JSON.stringify(item);
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    out.push(text.slice(0, maxChars));
  }
  return out;
}

/**
 * 调用 memory-core 的 assemble_request。
 *
 * @param {{
 *   assembleUrl?: string,
 *   sessionId: string,
 *   personaId?: string,
 *   turn: number,
 *   fidelityBudget?: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof globalThis.fetch,
 * }} opts
 * @returns {Promise<{
 *   ok: boolean,
 *   degraded: boolean,
 *   reason: string,
 *   traceId: string,
 *   stablePrefix: string,
 *   mutableSuffix: string,
 *   cacheBreakpointAt: number | null,
 *   decisions: string[],
 *   raw: any,
 * }>}
 */
export async function fetchAssembledRequest(opts) {
  const url = String(opts.assembleUrl || DEFAULT_ASSEMBLE_URL).trim();
  const sessionId = String(opts.sessionId || '').trim();
  const turn = Number.isFinite(Number(opts.turn)) ? Math.max(0, Math.trunc(Number(opts.turn))) : 0;
  const fidelityBudget = String(opts.fidelityBudget || DEFAULT_FIDELITY_BUDGET).trim() || DEFAULT_FIDELITY_BUDGET;
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || DEFAULT_ASSEMBLE_TIMEOUT_MS);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  const degraded = (reason) => ({
    ok: false,
    degraded: true,
    reason,
    traceId: '',
    stablePrefix: '',
    mutableSuffix: '',
    cacheBreakpointAt: /** @type {number | null} */ (null),
    decisions: /** @type {string[]} */ ([]),
    raw: null,
  });

  if (!url) return degraded('未配置 assemble_request 地址');
  if (!sessionId) return degraded('缺少 session_id，无法调用 assemble_request');

  let res;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        ...(opts.personaId ? { personaId: opts.personaId } : {}),
        turn,
        fidelity_budget: fidelityBudget,
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (err) {
    return degraded(`assemble_request 调用失败：${err instanceof Error ? err.message : String(err)}`);
  }

  if (!res.ok) {
    return degraded(`assemble_request 返回 HTTP ${res.status}`);
  }

  const data = await res.json().catch(() => null);
  if (!data || typeof data !== 'object') {
    return degraded('assemble_request 响应不是合法 JSON 对象');
  }

  const traceId = String(data.trace_id || '').trim();
  if (!traceId) {
    return degraded('assemble_request 响应缺少 trace_id，无法关联 memory-core 审计 trace');
  }

  const stable = data.stable_prefix;
  const stableContent = stable && typeof stable.content === 'string' ? stable.content : '';
  if (!stableContent.trim()) {
    return degraded('assemble_request 响应缺少 stable_prefix.content');
  }

  const suffix = data.mutable_suffix;
  const suffixContent = suffix && typeof suffix.content === 'string' ? suffix.content : '';
  const bpRaw = data.cache_breakpoint_at;
  const cacheBreakpointAt = Number.isInteger(bpRaw) ? bpRaw : null;

  return {
    ok: true,
    degraded: false,
    reason: '',
    traceId,
    stablePrefix: stableContent,
    mutableSuffix: suffixContent,
    cacheBreakpointAt,
    decisions: normalizeDecisions(data.decisions),
    raw: data,
  };
}

/**
 * 从 memory-core 审计 trace 中提取实际节省 token 数（真实净值，允许为负）。
 * 找不到数值字段时返回 savedTokens: null，由调用方决定是否回退本地估算并如实标注来源。
 *
 * @param {{
 *   organUrl: string,
 *   traceId: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof globalThis.fetch,
 * }} opts
 * @returns {Promise<{ ok: boolean, savedTokens: number | null, reason: string, trace: any }>}
 */
export async function fetchTraceSavedTokens(opts) {
  const base = String(opts.organUrl || '').trim().replace(/\/+$/, '');
  const traceId = String(opts.traceId || '').trim();
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 600);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  if (!base || !traceId) {
    return { ok: false, savedTokens: null, reason: '缺少 organUrl 或 traceId', trace: null };
  }

  let res;
  try {
    res = await fetchFn(`${base}/api/v1/organ/audit/traces/${encodeURIComponent(traceId)}`, {
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (err) {
    return {
      ok: false,
      savedTokens: null,
      reason: `审计 trace 查询失败：${err instanceof Error ? err.message : String(err)}`,
      trace: null,
    };
  }

  if (!res.ok) {
    return { ok: false, savedTokens: null, reason: `审计 trace 返回 HTTP ${res.status}`, trace: null };
  }

  const data = await res.json().catch(() => null);
  const trace = data && typeof data === 'object' ? (data.trace || data) : null;
  if (!trace || typeof trace !== 'object') {
    return { ok: false, savedTokens: null, reason: '审计 trace 响应不是合法 JSON 对象', trace: null };
  }

  const candidates = [
    trace.savedTokens,
    trace.saved_tokens,
    trace.tokens && typeof trace.tokens === 'object' ? trace.tokens.saved : undefined,
    trace.metrics && typeof trace.metrics === 'object' ? trace.metrics.savedTokens : undefined,
    trace.result && typeof trace.result === 'object' ? trace.result.savedTokens : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) {
      // 真实净值：允许负值，绝不截断为 0
      return { ok: true, savedTokens: c, reason: '', trace };
    }
  }

  return { ok: false, savedTokens: null, reason: '审计 trace 中未找到节省 token 数值字段', trace };
}
