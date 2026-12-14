// @ts-check
// context-governor / src/organ-client.mjs —— 仅通过公开 HTTP 协议 /api/v1/organ/* 对接 memory-core
//
// 严格零耦合：不触碰 memory-core 的本地目录或 nodes.jsonl；
// 超时自动降级返回空字符串，绝不拖慢主回复延迟。

const TIMEOUT_ERROR_NAMES = new Set(['TimeoutError', 'AbortError']);
const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * 把 recall 失败归一化为可记录的 status（HTTP 状态码或错误码）与 reason。
 * @param {unknown} err
 * @param {number} timeoutMs
 * @returns {{ status: number | string, reason: string }}
 */
function describeRecallFailure(err, timeoutMs) {
  const name = err instanceof Error ? String(err.name || '') : '';
  const code = err && typeof err === 'object' && /** @type {any} */ (err).code != null
    ? String(/** @type {any} */ (err).code)
    : '';
  const message = err instanceof Error ? err.message : String(err);
  const isTimeout = TIMEOUT_ERROR_NAMES.has(name) || TIMEOUT_ERROR_CODES.has(code);
  return {
    status: code || name || 'UNKNOWN',
    reason: isTimeout
      ? `organ recall 请求超时（${timeoutMs}ms）`
      : `organ recall 网络异常：${message}`,
  };
}

/**
 * 向 memory-core 的 `/api/v1/organ/recall` 拉取本轮精简长期记忆块。
 *
 * @param {{
 *   organUrl: string,
 *   query: string,
 *   personaId?: string,
 *   limit?: number,
 *   maxChars?: number,
 *   timeoutMs?: number,
 *   fetchFn?: typeof globalThis.fetch,
 * }} opts
 * @returns {Promise<{
 *   block: string,
 *   hits: number,
 *   ok: boolean,
 *   status: number | string,
 *   reason: string,
 *   latencyMs: number,
 * }>}
 */
export async function fetchMemoryBlock(opts) {
  const base = String(opts.organUrl || '').trim().replace(/\/+$/, '');
  const query = String(opts.query || '').trim();
  if (!base || !query || query.length < 2) {
    return { block: '', hits: 0, ok: true, status: 0, reason: '', latencyMs: 0 };
  }

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const timeoutMs = Math.max(150, Number(opts.timeoutMs) || 600);
  const limit = Math.max(1, Math.min(8, Number(opts.limit) || 4));
  const maxChars = Math.max(120, Number(opts.maxChars) || 480);
  const startedAt = Date.now();

  try {
    const res = await fetchFn(`${base}/api/v1/organ/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        personaId: opts.personaId || 'default',
        limit,
        fidelity: 'essence',
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) {
      return {
        block: '',
        hits: 0,
        ok: false,
        status: res.status,
        reason: `memory-core 返回 HTTP ${res.status}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    const data = await res.json().catch(() => null);
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      return { block: '', hits: 0, ok: true, status: res.status, reason: '', latencyMs: Date.now() - startedAt };
    }

    const lines = ['【长期记忆（来自 memory-core）】'];
    let used = lines[0].length;
    let hits = 0;
    for (const it of items) {
      const txt = String(it?.text || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const salMark = Number(it?.salience) >= 2 ? '★' : Number(it?.salience) >= 1 ? '·' : '-';
      const line = `${salMark} [${it.id || 'mem'}] ${txt.slice(0, 140)}`;
      if (used + line.length + 1 > maxChars && hits > 0) break;
      lines.push(line);
      used += line.length + 1;
      hits += 1;
    }
    return {
      block: hits > 0 ? lines.join('\n') : '',
      hits,
      ok: true,
      status: res.status,
      reason: '',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const detail = describeRecallFailure(err, timeoutMs);
    return {
      block: '',
      hits: 0,
      ok: false,
      status: detail.status,
      reason: detail.reason,
      latencyMs: Date.now() - startedAt,
    };
  }
}
