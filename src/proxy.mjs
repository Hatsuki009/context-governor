// @ts-check
// context-governor / src/proxy.mjs —— 出口 A：透明 OpenAI 上下文窗口编排代理（默认 127.0.0.1:3740）
//
// 职责：
//   1. 接收任意 OpenAI 客户端（DSH / Cherry Studio / OpenWebUI / 酒馆）发来的超长 messages[]；
//   2. 锁死开头静态 system 前缀（吃满上游 KV Cache）、按安全滑动短窗折叠旧历史；
//   3. 将异步滚动摘要 + memory-core 公开协议召回的精简长期记忆贴到末尾注入；
//   4. 零首字延迟透传 SSE 流式响应，同时在后台异步触发滚动摘要，绝不阻塞回复；
//   5. 绝不落盘、绝不打印 Authorization / API Key。

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ASSEMBLE_URL,
  DEFAULT_FIDELITY_BUDGET,
  fetchAssembledRequest,
  fetchTraceSavedTokens,
} from './assemble-client.mjs';
import { fetchMemoryBlock } from './organ-client.mjs';
import { createSessionStore, safeSessionId } from './state.mjs';
import {
  applyAssembledRequest,
  countUserTurns,
  enforceHardTokenBudget,
  estimateMessagesTokens,
  extractText,
  governMessages,
  lastUserText,
  stripSystemReminders,
  trailingUserCommandText,
} from './window.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_HTML_PATH = path.join(__dirname, 'dashboard.html');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3740;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const CG_CMD_RE = /^\/cg(?:\s+(status|\?|reset|keep\s+\d+))?$/i;
// 通用行首元数据外壳（不写死「管理员」或特定时间格式）：循环剥离成对括号标签 [...]/【...】/(...)/（...） 及短发送者前缀 / @提及
const LEADING_BRACKET_TAG_RE = /^(?:(?:\[[^\]\r\n]{1,36}\]|【[^】\r\n]{1,36}】|\([^)\r\n]{1,36}\)|（[^）\r\n]{1,36}）)\s*)+/;
const LEADING_SPEAKER_RE = /^[^\s/\\:：]{1,16}\s*[:：]\s*/;
const LEADING_AT_RE = /^(?:@[^\s/\\]{1,24}\s+)+/;
// 极短对话/低原始 Token 时改用紧凑保真度预算，并跳过与 assemble_request 重复叠加的召回注入
const COMPACT_FIDELITY_BUDGET = 'essence';
const COMPACT_MAX_USER_TURNS = 2;
const COMPACT_MAX_ORIGINAL_TOKENS = 1200;
// 极小探活/心跳请求（无 system 前缀、单轮且 ≤ 40 tokens，如「只回两个字：在」）：直接零增耗透传，不触发 assemble/recall
const PROBE_MAX_ORIGINAL_TOKENS = 40;
// 磁盘会话列表缓存（避免上千会话文件时每次 /api/dashboard 全盘同步读卡顿）
const DISK_SCAN_TTL_MS = 10_000;
const DISK_SCAN_MAX_READ = 60;

/**
 * 从可能带任意说明性前置行与元数据标签的消息中，仅检查最后一个非空行是否为显式斜杠指令。
 * 若消息处于 Markdown 代码块中，绝不触发。
 * @param {string} text
 * @param {RegExp} cmdRe
 */
function extractSlashCommand(text, cmdRe) {
  const raw = stripSystemReminders(text);
  if (!raw) return '';
  // 防误触：整段包含代码块围栏时不把最后一行当指令
  if (/```/.test(raw)) return '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const last = lines[lines.length - 1];
  if (cmdRe.test(last)) return last;
  const noBrackets = last.replace(LEADING_BRACKET_TAG_RE, '').trim();
  if (noBrackets !== last && cmdRe.test(noBrackets)) return noBrackets;
  const noSpeaker = noBrackets.replace(LEADING_SPEAKER_RE, '').trim();
  if (noSpeaker !== noBrackets && cmdRe.test(noSpeaker)) return noSpeaker;
  const noAt = noSpeaker.replace(LEADING_AT_RE, '').trim();
  if (noAt !== noSpeaker && cmdRe.test(noAt)) return noAt;
  return '';
}

/**
 * 过滤逐跳头并原样透传其余请求头（包括 Authorization，绝不解析不记录）。
 * @param {import('node:http').IncomingHttpHeaders} rawHeaders
 * @returns {Record<string, string>}
 */
function forwardHeaders(rawHeaders) {
  /** @type {Record<string, string>} */
  const out = {};
  const skip = new Set([
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'keep-alive',
    'proxy-connection',
    'upgrade',
    'accept-encoding',
    // undici fetch 不支持 Expect: 100-continue（UND_ERR_NOT_SUPPORTED）与其余逐跳头，透传会导致转发 502
    'expect',
    'te',
    'trailer',
  ]);
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const kl = k.toLowerCase();
    if (skip.has(kl) || v == null) continue;
    out[kl] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/**
 * 读取请求体。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('REQUEST_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} data
 */
function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 解析可选客户端/会话路径前缀（URL 路径不会被中间代理剥离）：
 *   - `/c/<client>/s/<session>/v1/...`
 *   - `/c/<client>/v1/...`
 *   - `/s/<session>/v1/...`
 * @param {string} pathname
 */
function parseScopedPath(pathname) {
  const mFull = /^\/c\/([^/]+)\/s\/([^/]+)(\/v1(?:\/.*)?)$/i.exec(pathname);
  if (mFull) {
    return {
      clientId: decodeURIComponent(mFull[1]),
      sessionId: decodeURIComponent(mFull[2]),
      innerPath: mFull[3],
    };
  }
  const mClient = /^\/c\/([^/]+)(\/v1(?:\/.*)?)$/i.exec(pathname);
  if (mClient) {
    return {
      clientId: decodeURIComponent(mClient[1]),
      sessionId: '',
      innerPath: mClient[2],
    };
  }
  const mSess = /^\/s\/([^/]+)(\/v1(?:\/.*)?)$/i.exec(pathname);
  if (mSess) {
    return {
      clientId: '',
      sessionId: decodeURIComponent(mSess[1]),
      innerPath: mSess[2],
    };
  }
  return { clientId: '', sessionId: '', innerPath: pathname };
}

/**
 * 归一化客户端标识（显式路径/请求头 > Origin/Referer 主机 > User-Agent 首段 > generic）。
 * @param {import('node:http').IncomingMessage} req
 * @param {string} scopedClient
 */
function resolveClientId(req, scopedClient) {
  const explicit =
    scopedClient
    || req.headers['x-cg-client']
    || req.headers['x-client-id']
    || req.headers['x-client-name'];
  if (explicit) {
    return safeSessionId(String(Array.isArray(explicit) ? explicit[0] : explicit)).slice(0, 28);
  }
  const originRaw = String(req.headers['origin'] || req.headers['referer'] || '').trim();
  if (originRaw) {
    try {
      const u = new URL(originRaw);
      if (u.host) return safeSessionId(u.host).slice(0, 28);
    } catch {
      /* ignore invalid origin */
    }
  }
  const ua = String(req.headers['user-agent'] || '').trim();
  if (ua) {
    const token = ua.split(/[\s/;()]+/).find((t) => t && !/^mozilla$/i.test(t)) || ua.split(/\s+/)[0];
    if (token) return safeSessionId(token.toLowerCase()).slice(0, 28);
  }
  return 'generic';
}

/**
 * 提取会话锚点（前导静态 system 前缀 + 首个连续 user 轮次的有效文本），
 * 用于在客户端不传 session header 时自动隔离各个会话，跨轮 1..N 保持指纹稳定、零串台。
 * @param {Array<Record<string, any>>} messages
 */
function extractConversationAnchor(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let idx = 0;
  const sysParts = [];
  while (idx < list.length && list[idx]?.role === 'system') {
    const t = extractText(list[idx]?.content).trim();
    if (t) sysParts.push(t);
    idx += 1;
  }
  const staticPrefix = sysParts.join('\n').slice(0, 2000);

  // 找到首个 user 消息并收集该首轮连续的 user 消息（跳过 <system-reminder> 与时间采样垫料）
  while (idx < list.length && list[idx]?.role !== 'user') {
    idx += 1;
  }
  const firstTurnUsers = [];
  while (idx < list.length && list[idx]?.role === 'user') {
    const cleaned = stripSystemReminders(extractText(list[idx]?.content));
    if (cleaned) firstTurnUsers.push(cleaned);
    idx += 1;
  }

  // 生成可读短标签（若首条是 DSH MCP 引导块则优先取后面的真实首句）
  const labelSource =
    firstTurnUsers.find((t) => !/^##\s*MCP\s*服务器/i.test(t))
    || firstTurnUsers[0]
    || '';
  const label = labelSource.replace(/\s+/g, ' ').trim().slice(0, 36);

  return {
    staticPrefix,
    firstSystem: sysParts[0] || '',
    firstTurnKey: firstTurnUsers.join('\n---\n').slice(0, 2000),
    label,
  };
}

/**
 * 0 Token 原地合成 OpenAI 响应（兼容流式 SSE 与非流式 JSON）。
 * @param {import('node:http').ServerResponse} res
 * @param {{ model: string, content: string, stream: boolean, sessionId: string, clientId?: string }} opts
 */
function sendSynthetic(res, opts) {
  if (res.writableEnded) return;
  const id = `chatcmpl-cg-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const headers = {
    'x-cg-command': '1',
    'x-cg-session': opts.sessionId,
    ...(opts.clientId ? { 'x-cg-client': opts.clientId } : {}),
  };
  if (opts.stream) {
    const c1 = JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: opts.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: opts.content }, finish_reason: null }],
    });
    const c2 = JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: opts.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    res.writeHead(200, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.end(`data: ${c1}\n\ndata: ${c2}\n\ndata: [DONE]\n\n`);
    return;
  }
  const body = JSON.stringify({
    id,
    object: 'chat.completion',
    created,
    model: opts.model,
    choices: [{ index: 0, message: { role: 'assistant', content: opts.content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
  res.writeHead(200, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 构造上游 `/v1/chat/completions` 地址。
 * @param {string} upstream
 */
function chatCompletionsUrl(upstream) {
  const base = String(upstream || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

/**
 * 构造上游透传目标 URL。
 * @param {string} upstream
 * @param {string} pathname
 * @param {string} search
 */
function passthroughUrl(upstream, pathname, search) {
  const base = String(upstream || '').trim().replace(/\/+$/, '');
  const originBase = base.replace(/\/v1$/i, '');
  return `${originBase}${pathname}${search || ''}`;
}

/**
 * 创建透明上下文窗口编排代理服务。
 *
 * @param {{
 *   upstream: string,
 *   host?: string,
 *   port?: number,
 *   stateDir?: string,
 *   organUrl?: string,
 *   keepTurns?: number,
 *   maxRecentTokens?: number,
 *   maxTotalTokens?: number,
 *   summaryModel?: string,
 *   summaryUpstream?: string,
 *   summaryBatchSize?: number,
 *   enableOrganRecall?: boolean,
 *   assembleUrl?: string,
 *   enableAssemble?: boolean,
 *   assembleTimeoutMs?: number,
 *   fidelityBudget?: string,
 *   breakpointStyle?: 'anthropic' | 'none',
 *   enableRollingSummary?: boolean,
 *   fetchFn?: typeof globalThis.fetch,
 * }} opts
 */
export function createGovernorProxy(opts) {
  if (!opts?.upstream) {
    throw new TypeError('createGovernorProxy({ upstream }): 必须指定上游 OpenAI 兼容地址');
  }
  const host = String(opts.host || DEFAULT_HOST);
  const port = Number.isInteger(opts.port) ? opts.port : DEFAULT_PORT;
  const upstream = String(opts.upstream).trim().replace(/\/+$/, '');
  const organUrl = String(opts.organUrl || '').trim().replace(/\/+$/, '');
  const enableOrganRecall = opts.enableOrganRecall !== false && Boolean(organUrl);
  const defaultKeepTurns = Math.max(1, Number(opts.keepTurns) || 10);
  const maxRecentTokens = Math.max(500, Number(opts.maxRecentTokens) || 6000);
  const maxTotalTokens = Math.max(160, Number(opts.maxTotalTokens) || 32000);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  // assemble_request 消费配置（默认地址按任务卡为 3739，可通过参数/环境变量覆盖）
  const assembleUrl = String(opts.assembleUrl || DEFAULT_ASSEMBLE_URL).trim();
  const enableAssemble = opts.enableAssemble !== false && Boolean(assembleUrl);
  const assembleTimeoutMs = Math.max(100, Number(opts.assembleTimeoutMs) || 800);
  const fidelityBudget = String(opts.fidelityBudget || DEFAULT_FIDELITY_BUDGET).trim() || DEFAULT_FIDELITY_BUDGET;
  const breakpointStyle = String(opts.breakpointStyle || 'anthropic').trim().toLowerCase() === 'none'
    ? 'none'
    : 'anthropic';

  // 审计 trace 查询基址：优先 organUrl；未配置时回退到 assemble_request 所在 origin
  let assembleOrigin = '';
  try {
    assembleOrigin = new URL(assembleUrl).origin;
  } catch {
    assembleOrigin = '';
  }
  const traceBaseUrl = organUrl || assembleOrigin;

  /**
   * @deprecated 独立滚动摘要已被 assemble_request 取代，默认关闭；仅保留给显式开启的兼容路径。
   */
  const stateDir = opts.stateDir || path.resolve(process.cwd(), 'state', 'sessions');
  const store = createSessionStore({ stateDir });

  const stats = {
    startedAt: new Date().toISOString(),
    requests: 0,
    totalOriginalTokens: 0,
    totalGovernedTokens: 0,
    // 实际采用的净节省（优先来自 memory-core 审计 trace；真实净值，允许为负）
    totalSavedTokens: 0,
    totalTraceSavedTokens: 0,
    totalLocalSavedTokens: 0,
    summariesTriggered: 0,
    organRecalls: 0,
    organHits: 0,
    assembleCalls: 0,
    assembleOk: 0,
    assembleDegraded: 0,
    traceLookups: 0,
    traceHits: 0,
    // 降级路径一律显式计数，绝不静默：organ 召回失败、审计 trace 查不到都属于降级
    organRecallDegraded: 0,
    traceLookupDegraded: 0,
    degradedRequests: 0,
  };
  /** @type {Map<string, { clientId: string, requests: number, totalOriginalTokens: number, totalGovernedTokens: number, totalSavedTokens: number, summariesTriggered: number, sessions: Set<string>, lastAt: string | null }>} */
  const clientStatsMap = new Map();
  /** @type {Map<string, { sessionId: string, clientId: string, label: string, requests: number, totalOriginalTokens: number, totalGovernedTokens: number, totalSavedTokens: number, summariesTriggered: number, lastAt: string | null }>} */
  const sessionStatsMap = new Map();
  /** @type {Array<Record<string, any>>} */
  const recentRequests = [];
  /** @type {Array<Record<string, any>>} */
  const recentTraces = [];
  /** @type {Array<Record<string, any>>} 最近降级明细（含 latencyMs / status / reason），绝不静默 */
  const recentDegradations = [];

  /**
   * 记录一次降级明细（供 stderr、/stats 与 /api/dashboard 排查偶发降级原因）。
   * @param {{ path: string, clientId: string, sessionId: string, latencyMs: number, status: number | string, reason: string }} entry
   */
  function recordDegradation(entry) {
    recentDegradations.unshift({ at: new Date().toISOString(), ...entry });
    if (recentDegradations.length > 30) recentDegradations.length = 30;
  }

  function calcSavedPct(orig, saved) {
    return orig > 0 ? Math.round((saved / orig) * 1000) / 10 : 0;
  }

  // 累计口径：自启动以来出现过降级即标记 degraded: true，并给出累计次数与具体路径
  function degradedSnapshot() {
    /** @type {string[]} */
    const paths = [];
    if (stats.assembleDegraded > 0) paths.push('assemble');
    if (stats.organRecallDegraded > 0) paths.push('organ-recall');
    if (stats.traceLookupDegraded > 0) paths.push('trace-lookup');
    return {
      degraded: paths.length > 0,
      degradedCount: stats.assembleDegraded + stats.organRecallDegraded + stats.traceLookupDegraded,
      degradedPaths: paths,
    };
  }

  /**
   * 按客户端与会话分别累计统计，杜绝跨客户端/跨会话混算。
   * @param {{
   *   clientId: string,
   *   sessionId: string,
   *   label: string,
   *   originalTokens: number,
   *   governedTokens: number,
   *   savedTokens: number,
   *   actualSaved?: number,
   *   savedSource?: string,
   *   traceId?: string,
   *   summaryTriggered?: boolean,
   * }} entry
   */
  function recordScopedStats(entry) {
    const now = new Date().toISOString();
    // 实际净节省：优先采用 memory-core 审计 trace 的数值，缺失时回退本地估算并如实标注来源
    const actual = Number.isFinite(entry.actualSaved) ? Number(entry.actualSaved) : entry.savedTokens;
    const fromTrace = entry.savedSource === 'memory-core-trace';
    let cs = clientStatsMap.get(entry.clientId);
    if (!cs) {
      cs = {
        clientId: entry.clientId,
        requests: 0,
        totalOriginalTokens: 0,
        totalGovernedTokens: 0,
        totalSavedTokens: 0,
        summariesTriggered: 0,
        sessions: new Set(),
        lastAt: now,
      };
      clientStatsMap.set(entry.clientId, cs);
    }
    cs.requests += 1;
    cs.totalOriginalTokens += entry.originalTokens;
    cs.totalGovernedTokens += entry.governedTokens;
    cs.totalSavedTokens += actual;
    if (entry.summaryTriggered) cs.summariesTriggered += 1;
    cs.sessions.add(entry.sessionId);
    cs.lastAt = now;

    let ss = sessionStatsMap.get(entry.sessionId);
    if (!ss) {
      ss = {
        sessionId: entry.sessionId,
        clientId: entry.clientId,
        label: entry.label || '',
        requests: 0,
        totalOriginalTokens: 0,
        totalGovernedTokens: 0,
        totalSavedTokens: 0,
        summariesTriggered: 0,
        lastAt: now,
      };
      sessionStatsMap.set(entry.sessionId, ss);
    }
    ss.requests += 1;
    ss.totalOriginalTokens += entry.originalTokens;
    ss.totalGovernedTokens += entry.governedTokens;
    ss.totalSavedTokens += actual;
    if (entry.summaryTriggered) ss.summariesTriggered += 1;
    if (entry.label && !ss.label) ss.label = entry.label;
    ss.lastAt = now;

    stats.totalSavedTokens += actual;
    if (fromTrace) stats.totalTraceSavedTokens += actual;
    else stats.totalLocalSavedTokens += actual;
  }

  /** @type {{ at: number, totalFiles: number, sessions: Array<Record<string, any>> } | null} */
  let diskScanCache = null;

  /**
   * 带 10s TTL 缓存地读取磁盘上最近活跃的持久化会话（最多读取最近 DISK_SCAN_MAX_READ 个文件），
   * 避免会话文件积累到数百/上千个时拖慢 /api/dashboard 与 /stats。
   */
  function readRecentDiskSessions() {
    const now = Date.now();
    if (diskScanCache && now - diskScanCache.at < DISK_SCAN_TTL_MS) {
      return diskScanCache;
    }
    if (!fs.existsSync(stateDir)) {
      diskScanCache = { at: now, totalFiles: 0, sessions: [] };
      return diskScanCache;
    }
    const entries = [];
    for (const name of fs.readdirSync(stateDir)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(stateDir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs || 0;
      } catch {
        continue;
      }
      entries.push({ sid: name.slice(0, -5), mtimeMs });
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const sessions = entries.slice(0, DISK_SCAN_MAX_READ).map((e) => {
      const s = store.get(e.sid);
      const cid = s.clientId && s.clientId !== 'default'
        ? s.clientId
        : (s.checkpoint || s.mcpStats ? 'antigravity' : 'default');
      return { ...s, clientId: cid };
    });
    diskScanCache = { at: now, totalFiles: entries.length, sessions };
    return diskScanCache;
  }

  function snapshotClientStats() {
    /** @type {Map<string, Record<string, any>>} */
    const merged = new Map();
    for (const c of clientStatsMap.values()) {
      merged.set(c.clientId, {
        clientId: c.clientId,
        mode: 'proxy',
        requests: c.requests,
        sessionsCount: c.sessions.size,
        totalOriginalTokens: c.totalOriginalTokens,
        totalGovernedTokens: c.totalGovernedTokens,
        totalSavedTokens: c.totalSavedTokens,
        avgSavedPct: calcSavedPct(c.totalOriginalTokens, c.totalSavedTokens),
        summariesTriggered: c.summariesTriggered,
        checkpoints: 0,
        resumes: 0,
        lastAt: c.lastAt,
      });
    }
    // 合并磁盘上最近活跃的持久化会话（包含反重力 MCP 写入的工作记忆卡会话）
    const disk = readRecentDiskSessions();
    if (disk.sessions.length) {
      /** @type {Map<string, Set<string>>} */
      const diskSessionsByClient = new Map();
      for (const s of disk.sessions) {
        const cid = s.clientId;
        if (!diskSessionsByClient.has(cid)) diskSessionsByClient.set(cid, new Set());
        diskSessionsByClient.get(cid).add(s.sessionId);

        let item = merged.get(cid);
        if (!item) {
          item = {
            clientId: cid,
            mode: s.checkpoint || s.mcpStats ? 'mcp' : 'proxy',
            requests: 0,
            sessionsCount: 0,
            totalOriginalTokens: 0,
            totalGovernedTokens: 0,
            totalSavedTokens: 0,
            avgSavedPct: 0,
            summariesTriggered: 0,
            checkpoints: 0,
            resumes: 0,
            lastAt: s.updatedAt,
          };
          merged.set(cid, item);
        } else if (s.checkpoint || s.mcpStats) {
          item.mode = item.requests > 0 ? 'hybrid' : 'mcp';
        }
        item.checkpoints += Number(s.mcpStats?.checkpoints || (s.checkpoint ? 1 : 0));
        item.resumes += Number(s.mcpStats?.resumes || 0);
        if (s.updatedAt && (!item.lastAt || Date.parse(s.updatedAt) > Date.parse(item.lastAt))) {
          item.lastAt = s.updatedAt;
        }
      }
      for (const [cid, set] of diskSessionsByClient.entries()) {
        const liveSet = clientStatsMap.get(cid)?.sessions;
        const union = new Set([...set, ...(liveSet ? Array.from(liveSet) : [])]);
        const item = merged.get(cid);
        if (item) item.sessionsCount = union.size;
      }
    }
    return Array.from(merged.values()).sort(
      (a, b) => (Date.parse(b.lastAt || '') || 0) - (Date.parse(a.lastAt || '') || 0),
    );
  }

  function snapshotSessionStats() {
    return Array.from(sessionStatsMap.values())
      .map((s) => ({
        ...s,
        avgSavedPct: calcSavedPct(s.totalOriginalTokens, s.totalSavedTokens),
      }))
      .sort((a, b) => Date.parse(b.lastAt || '') - Date.parse(a.lastAt || ''));
  }

  function listAllSessions() {
    /** @type {Map<string, Record<string, any>>} */
    const byId = new Map();
    for (const s of readRecentDiskSessions().sessions) {
      byId.set(s.sessionId, s);
    }
    for (const live of snapshotSessionStats()) {
      const persisted = byId.get(live.sessionId) || store.get(live.sessionId);
      byId.set(live.sessionId, {
        ...persisted,
        clientId: live.clientId || persisted.clientId || 'default',
        label: live.label || persisted.label || '',
        liveStats: live,
      });
    }
    return Array.from(byId.values()).sort((a, b) => {
      const ta = Date.parse(a.liveStats?.lastAt || a.updatedAt || '') || 0;
      const tb = Date.parse(b.liveStats?.lastAt || b.updatedAt || '') || 0;
      return tb - ta;
    });
  }

  /**
   * 推断 (clientId, sessionId, label)：
   *   1. 优先显式 URL 路径（/c/<client>/s/<session>/v1/...）与显式请求头 / body.user；
   *   2. 未提供显式会话 ID 时，按 `clientId + 静态前缀 + 首轮用户锚点` 自动派生稳定指纹，
   *      保证同一客户端不同会话、以及不同客户端之间彻底隔离、绝不串台。
   * @param {import('node:http').IncomingMessage} req
   * @param {Record<string, any>} body
   * @param {{ clientId: string, sessionId: string }} scoped
   */
  function resolveSessionIdentity(req, body, scoped) {
    const clientId = resolveClientId(req, scoped.clientId);
    const anchor = extractConversationAnchor(body?.messages);
    const explicitSession =
      scoped.sessionId
      || req.headers['x-cg-session-id']
      || req.headers['x-cg-session']
      || req.headers['x-memorycore-session']
      || req.headers['x-memorycore-session']
      || req.headers['x-session-id']
      || req.headers['x-conversation-id']
      || req.headers['x-thread-id']
      || req.headers['x-dsh-session']
      || body?.user;

    if (explicitSession) {
      const rawSess = String(Array.isArray(explicitSession) ? explicitSession[0] : explicitSession).trim();
      const sessionId = scoped.clientId
        ? safeSessionId(`${clientId}--${rawSess}`)
        : safeSessionId(rawSess);
      return { clientId, sessionId, label: anchor.label, autoFingerprinted: false };
    }

    // 零配置自动会话隔离：clientId + 首条 system + 首轮 user 计算 12 位 SHA-256 短指纹
    const digestInput = `${clientId}\n==SYS==\n${anchor.firstSystem}\n==FIRST==\n${anchor.firstTurnKey}`;
    const fp = crypto.createHash('sha256').update(digestInput).digest('hex').slice(0, 12);
    const sessionId = safeSessionId(`auto-${fp}`);
    return { clientId, sessionId, label: anchor.label, autoFingerprinted: true };
  }

  /**
   * 处理 `/cg` 0 Token 诊断与调参指令。
   * @param {string} userText
   * @param {{ res: import('node:http').ServerResponse, body: any, sessionId: string, clientId: string, label: string }} ctx
   */
  function tryHandleCgCommand(userText, ctx) {
    const line = extractSlashCommand(userText, CG_CMD_RE);
    if (!line) return false;
    const m = line.match(CG_CMD_RE);
    if (!m) return false;
    const arg = (m[1] || 'status').trim().toLowerCase();
    const model = String(ctx.body?.model || 'context-governor');
    const stream = ctx.body?.stream === true;

    if (arg === 'reset') {
      store.reset(ctx.sessionId);
      sendSynthetic(ctx.res, {
        model,
        stream,
        sessionId: ctx.sessionId,
        clientId: ctx.clientId,
        content: `✅ 已重置会话 \`${ctx.sessionId}\`（客户端 \`${ctx.clientId}\`）的滚动摘要与窗口覆盖设置（0 Token，不影响其他会话及 memory-core 长期记忆）。`,
      });
      return true;
    }

    const keepMatch = arg.match(/^keep\s+(\d+)$/);
    if (keepMatch) {
      const n = Math.max(1, Math.min(50, Number(keepMatch[1])));
      store.save(ctx.sessionId, {
        clientId: ctx.clientId,
        ...(ctx.label ? { label: ctx.label } : {}),
        keepTurnsOverride: n,
      });
      sendSynthetic(ctx.res, {
        model,
        stream,
        sessionId: ctx.sessionId,
        clientId: ctx.clientId,
        content: `✅ 已将会话 \`${ctx.sessionId}\`（客户端 \`${ctx.clientId}\`）的滑动保留轮数设为 **最近 ${n} 轮**（0 Token，仅作用于本会话）。`,
      });
      return true;
    }

    const st = store.get(ctx.sessionId);
    const ss = sessionStatsMap.get(ctx.sessionId);
    const cs = clientStatsMap.get(ctx.clientId);
    const sessPct = ss ? calcSavedPct(ss.totalOriginalTokens, ss.totalSavedTokens).toFixed(1) : '0.0';
    const clientPct = cs ? calcSavedPct(cs.totalOriginalTokens, cs.totalSavedTokens).toFixed(1) : '0.0';
    const globalPct = calcSavedPct(stats.totalOriginalTokens, stats.totalSavedTokens).toFixed(1);
    const content = [
      `🧭 **context-governor 状态（0 Token · 独立会话隔离）**`,
      `- 客户端：\`${ctx.clientId}\` · 会话：\`${ctx.sessionId}\`${ctx.label ? `（${ctx.label}）` : ''}`,
      `- 窗口规则：保留最近 **${st.keepTurnsOverride || defaultKeepTurns} 轮**（滑动预算 ≤ ${maxRecentTokens} tokens · 全局硬上限 ${maxTotalTokens} tokens）`,
      `- assemble_request：${enableAssemble ? `已启用 → ${assembleUrl}（fidelity_budget=${fidelityBudget}）` : '已关闭'}`,
      `- 净节省口径：优先采用 memory-core 审计 trace 的真实净值（允许为负），缺失时回退本地估算并标注来源`,
      `- 本会话统计：已编排 **${ss?.requests || 0}** 次，估算节省 **${ss?.totalSavedTokens || 0}** tokens（平均 **${sessPct}%**）`,
      `- 本客户端统计（${cs?.sessions.size || 0} 会话）：已编排 **${cs?.requests || 0}** 次，估算节省 **${cs?.totalSavedTokens || 0}** tokens（平均 **${clientPct}%**）`,
      `- 全局汇总：已编排 **${stats.requests}** 次，估算节省 **${stats.totalSavedTokens}** tokens（平均 **${globalPct}%**）`,
      `- 用法：\`/cg status\` 查看 · \`/cg keep 8\` 调整本会话保留轮数 · \`/cg reset\` 清空本会话滚动摘要`,
    ].join('\n');
    sendSynthetic(ctx.res, { model, stream, sessionId: ctx.sessionId, clientId: ctx.clientId, content });
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const scoped = parseScopedPath(url.pathname);
    const pathname = scoped.innerPath;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
      try {
        const html = fs.readFileSync(DASHBOARD_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
        });
        res.end(html);
      } catch {
        sendJson(res, 500, { ok: false, error: '无法加载仪表盘页面' });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/dashboard') {
      const savedPct = calcSavedPct(stats.totalOriginalTokens, stats.totalSavedTokens);
      sendJson(res, 200, {
        ok: true,
        config: {
          port,
          upstream,
          organUrl: enableOrganRecall ? organUrl : null,
          keepTurns: defaultKeepTurns,
          maxRecentTokens,
          maxTotalTokens,
          assembleUrl: enableAssemble ? assembleUrl : null,
          fidelityBudget,
          breakpointStyle,
        },
        stats: { ...stats, ...degradedSnapshot(), avgSavedPct: savedPct },
        clients: snapshotClientStats(),
        recentRequests,
        traces: recentTraces,
        degradations: recentDegradations,
        sessions: listAllSessions(),
      });
      return;
    }

    if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/(?:reset|keep)$/.test(pathname)) {
      const parts = pathname.split('/');
      const sid = safeSessionId(decodeURIComponent(parts[3] || 'default'));
      const action = parts[4];
      if (action === 'reset') {
        store.reset(sid);
        sendJson(res, 200, { ok: true, session: store.get(sid) });
        return;
      }
      try {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw.toString('utf8') || '{}');
        const n = Math.max(1, Math.min(50, Number(parsed?.keepTurns) || defaultKeepTurns));
        const next = store.save(sid, { keepTurnsOverride: n });
        sendJson(res, 200, { ok: true, session: next });
      } catch {
        sendJson(res, 400, { ok: false, error: '无效的 keepTurns 参数' });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'context-governor',
        upstream,
        organUrl: enableOrganRecall ? organUrl : null,
        keepTurns: defaultKeepTurns,
        maxRecentTokens,
        maxTotalTokens,
        assembleUrl: enableAssemble ? assembleUrl : null,
        fidelityBudget,
        breakpointStyle,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/stats') {
      const savedPct = calcSavedPct(stats.totalOriginalTokens, stats.totalSavedTokens);
      sendJson(res, 200, {
        ok: true,
        ...stats,
        ...degradedSnapshot(),
        avgSavedPct: savedPct,
        byClient: snapshotClientStats(),
        bySession: snapshotSessionStats(),
        traces: recentTraces,
        degradations: recentDegradations,
      });
      return;
    }

    let rawBody = Buffer.alloc(0);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        rawBody = await readBody(req);
      } catch (err) {
        sendJson(res, 413, { ok: false, error: err instanceof Error ? err.message : 'BODY_ERROR' });
        return;
      }
    }

    // 非 chat/completions 路由透明透传
    if (req.method !== 'POST' || !/\/chat\/completions$/i.test(pathname)) {
      try {
        const target = passthroughUrl(upstream, pathname, url.search);
        const upRes = await fetchFn(target, {
          method: req.method,
          headers: forwardHeaders(req.headers),
          body: rawBody.length ? rawBody : undefined,
        });
        /** @type {Record<string, string>} */
        const outHeaders = {};
        upRes.headers.forEach((v, k) => {
          if (!['transfer-encoding', 'content-encoding', 'connection'].includes(k.toLowerCase())) {
            outHeaders[k] = v;
          }
        });
        res.writeHead(upRes.status, outHeaders);
        if (upRes.body) {
          Readable.fromWeb(/** @type {any} */ (upRes.body)).pipe(res);
        } else {
          res.end();
        }
      } catch (err) {
        sendJson(res, 502, { ok: false, error: `上游不可达：${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }

    // 解析 chat/completions JSON
    let body = null;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      return;
    }

    const suppliedSessions = ['x-session-id', 'x-cg-session-id', 'x-cg-session', 'x-modelhub-session',
      'x-memorycore-session', 'x-memorycore-session'].map(name => req.headers[name]).filter(v => v !== undefined);
    const roles = [req.headers['x-memorycore-persona'], req.headers['x-memorycore-persona']].filter(v => v !== undefined);
    if (new Set(suppliedSessions).size > 1 || suppliedSessions.some(v => !v || /,/.test(v))
        || new Set(roles).size > 1 || roles.some(v => !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(String(v)))) {
      sendJson(res, 400, { ok: false, error: 'Invalid or conflicting session/persona headers' });
      return;
    }
    const explicitPersonaId = String(roles[0] || '');
    const identity = resolveSessionIdentity(req, body, scoped);
    const { clientId, sessionId, label } = identity;
    const personaId = explicitPersonaId || 'default';
    const userText = lastUserText(body?.messages);
    const cmdText = trailingUserCommandText(body?.messages);

    if (tryHandleCgCommand(cmdText, { res, body, sessionId, clientId, label })) {
      return;
    }

    const sessionState = store.get(sessionId);
    const keepTurns = sessionState.keepTurnsOverride || defaultKeepTurns;

    // 1) 调用 memory-core assemble_request：失败即降级为原窗口逻辑并显式告警，
    //    绝不静默回退到独立滚动摘要。
    let assembled = null;
    let assembleStatus = 'disabled';
    let assembleReason = '';
    /** @type {string[]} 本次请求实际发生降级的路径，显式记录绝不静默 */
    const degradedPaths = [];
    const requestUserTurns = countUserTurns(body?.messages);
    const requestOriginalTokens = estimateMessagesTokens(body?.messages);
    const hasSystemPrefix = Array.isArray(body?.messages) && body.messages[0]?.role === 'system';
    const isTinyProbe = !hasSystemPrefix && requestUserTurns <= 1 && requestOriginalTokens <= PROBE_MAX_ORIGINAL_TOKENS;
    // 极短对话/低原始 Token：向 assemble_request 传更紧凑的预算，克制单轮注入增耗
    const compactBudget = enableAssemble
      && !isTinyProbe
      && requestUserTurns <= COMPACT_MAX_USER_TURNS
      && requestOriginalTokens <= COMPACT_MAX_ORIGINAL_TOKENS;
    const effectiveFidelityBudget = compactBudget ? COMPACT_FIDELITY_BUDGET : fidelityBudget;
    if (enableAssemble && !isTinyProbe) {
      stats.assembleCalls += 1;
      const res = await fetchAssembledRequest({
        assembleUrl,
        ...(explicitPersonaId ? { personaId } : {}),
        sessionId,
        turn: requestUserTurns,
        fidelityBudget: effectiveFidelityBudget,
        timeoutMs: assembleTimeoutMs,
        fetchFn,
      });
      if (res.ok) {
        assembled = res;
        assembleStatus = 'ok';
        stats.assembleOk += 1;
      } else {
        assembleStatus = 'degraded';
        assembleReason = String(res.reason || '').replace(/\s+/g, ' ').trim();
        stats.assembleDegraded += 1;
        degradedPaths.push('assemble');
        process.stderr.write(`⚠ [context-governor] assemble_request 降级（会话 ${sessionId}）：${assembleReason}\n`);
      }
    } else if (isTinyProbe) {
      assembleStatus = 'skipped-probe';
    }

    // 2) 按需通过公开协议 /api/v1/organ/recall 拉取精简长期记忆（超时 600ms 自动降级；极小探活直接跳过）
    let memoryBlock = '';
    let memoryHits = 0;
    if (enableOrganRecall && userText && !isTinyProbe) {
      stats.organRecalls += 1;
      const mem = await fetchMemoryBlock({
        organUrl,
        query: userText,
        personaId,
        fetchFn,
      });
      if (!mem.ok) {
        stats.organRecallDegraded += 1;
        degradedPaths.push('organ-recall');
        recordDegradation({
          path: 'organ-recall',
          clientId,
          sessionId,
          latencyMs: mem.latencyMs,
          status: mem.status,
          reason: mem.reason,
        });
        process.stderr.write(
          `⚠ [context-governor] organ recall 降级（会话 ${sessionId}）：status=${mem.status} · latencyMs=${mem.latencyMs} · reason=${mem.reason}\n`,
        );
      } else if (compactBudget && assembleStatus === 'ok') {
        // assemble_request 已给出本轮上下文：跳过冗余二次召回注入，避免双重叠加推高 Token。
        // 调用本身保留，用于维持降级可观测性与既有统计口径。
      } else {
        memoryBlock = mem.block;
        memoryHits = mem.hits;
        stats.organHits += mem.hits;
      }
    }

    // 3) 核心编排：静态前缀锁死 + 安全滑动短窗 + 动态块后置注入
    const governed = governMessages(body?.messages, {
      keepTurns,
      maxRecentTokens,
      maxTotalTokens,
      memoryBlock,
    });

    // 4) 套用 assemble_request 产物：stable_prefix 作前缀、cache_breakpoint_at 设断点、mutable_suffix 追加在后
    let outMessages = governed.messages;
    let breakpointIndex = -1;
    /** @type {{ budgetLevel: string, budgetLevels: string[], budgetEnforced: boolean, budgetSatisfied: boolean, budgetDroppedCount: number }} */
    let budgetInfo = {
      budgetLevel: governed.budgetLevel || 'none',
      budgetLevels: Array.isArray(governed.budgetLevels) ? governed.budgetLevels : [],
      budgetEnforced: Boolean(governed.budgetEnforced),
      budgetSatisfied: governed.budgetSatisfied !== false,
      budgetDroppedCount: Number(governed.budgetDroppedCount) || 0,
    };
    if (assembled) {
      const applied = applyAssembledRequest(governed.messages, assembled, { breakpointStyle });
      outMessages = applied.messages;
      breakpointIndex = applied.breakpointApplied ? applied.breakpointIndex : -1;
    }

    // assemble 产物（稳定前缀/可变后缀）可能把总量顶超硬预算：再次兜底，开头连续 system 前缀字节级不动
    if (estimateMessagesTokens(outMessages) > maxTotalTokens) {
      let protectedCount = 0;
      while (protectedCount < outMessages.length && outMessages[protectedCount]?.role === 'system') {
        protectedCount += 1;
      }
      const enforced = enforceHardTokenBudget(outMessages, {
        maxTotalTokens,
        protectedPrefixCount: protectedCount,
        optionalSystem: assembled?.mutableSuffix?.trim() ? outMessages.at(-1) : undefined,
      });
      outMessages = enforced.messages;
      budgetInfo = {
        budgetLevel: enforced.budgetLevel,
        budgetLevels: Array.from(new Set([...budgetInfo.budgetLevels, ...enforced.budgetLevels])),
        budgetEnforced: true,
        budgetSatisfied: enforced.budgetSatisfied,
        budgetDroppedCount: budgetInfo.budgetDroppedCount + enforced.dropped.length,
      };
    }

    // 5) 净节省：端到端合并「滑动窗口裁剪省量」与「memory-core 审计 trace 净值」（允许为负，绝不互相覆盖）
    const finalGovernedTokens = estimateMessagesTokens(outMessages);
    const localSavedTokens = governed.originalTokens - finalGovernedTokens;
    const windowSavedTokens = governed.droppedCount > 0
      || (governed.prunedTools || 0) > 0
      || (governed.dedupedTools || 0) > 0
      || (governed.sanitizedTools || 0) > 0
      || Boolean(governed.budgetEnforced)
      ? governed.originalTokens - governed.governedTokens
      : 0;
    let actualSaved = localSavedTokens;
    /** @type {number | null} */
    let traceSavedTokens = null;
    let savedSource = 'local-estimate';
    const traceId = assembled ? assembled.traceId : '';
    const decisions = assembled ? assembled.decisions : [];
    if (traceId) {
      stats.traceLookups += 1;
      const tr = await fetchTraceSavedTokens({
        organUrl: traceBaseUrl,
        traceId,
        fetchFn,
      });
      if (tr.ok && tr.savedTokens !== null) {
        // 真实净值：未发生窗口折叠时直接采用 trace 值；发生窗口折叠/工具瘦身时叠加窗口省量，避免抹掉滑动窗口收益
        traceSavedTokens = tr.savedTokens;
        actualSaved = windowSavedTokens + tr.savedTokens;
        savedSource = 'memory-core-trace';
        stats.traceHits += 1;
      } else {
        stats.traceLookupDegraded += 1;
        degradedPaths.push('trace-lookup');
        process.stderr.write(
          `⚠ [context-governor] 审计 trace 查询降级（会话 ${sessionId}，trace ${traceId}）：${String(tr.reason || '未返回 savedTokens').replace(/\s+/g, ' ').trim()}，回退本地估算\n`,
        );
      }
    }

    if (degradedPaths.length > 0) stats.degradedRequests += 1;

    stats.requests += 1;
    stats.totalOriginalTokens += governed.originalTokens;
    stats.totalGovernedTokens += finalGovernedTokens;

    const reqHeaders = forwardHeaders(req.headers);
    reqHeaders['content-type'] = 'application/json';
    if (explicitPersonaId) reqHeaders['x-memorycore-persona'] = explicitPersonaId;
    if (suppliedSessions.length) reqHeaders['x-session-id'] = suppliedSessions[0];

    recordScopedStats({
      clientId,
      sessionId,
      label,
      originalTokens: governed.originalTokens,
      governedTokens: finalGovernedTokens,
      savedTokens: localSavedTokens,
      actualSaved,
      savedSource,
      traceId,
      summaryTriggered: false,
    });

    recentTraces.unshift({
      at: new Date().toISOString(),
      clientId,
      sessionId,
      traceId,
      decisions,
      savedTokens: actualSaved,
      savedSource,
      assembleStatus,
      degraded: degradedPaths.length > 0,
      degradedPaths: [...degradedPaths],
      breakpointIndex,
    });
    if (recentTraces.length > 30) recentTraces.length = 30;

    const outPayload = JSON.stringify({
      ...body,
      messages: outMessages,
    });

    const t0 = Date.now();
    try {
      const upRes = await fetchFn(chatCompletionsUrl(upstream), {
        method: 'POST',
        headers: reqHeaders,
        body: outPayload,
      });

      const ttftMs = Date.now() - t0;
      const actualSavedPct = governed.originalTokens > 0
        ? Math.round((actualSaved / governed.originalTokens) * 1000) / 10
        : 0;
      recentRequests.unshift({
        at: new Date().toISOString(),
        clientId,
        sessionId,
        label,
        originalTokens: governed.originalTokens,
        governedTokens: finalGovernedTokens,
        savedTokens: actualSaved,
        traceSavedTokens,
        windowSavedTokens,
        savedPct: actualSavedPct,
        savedSource,
        traceId,
        decisions,
        assembleStatus,
        compactBudget,
        fidelityBudget: effectiveFidelityBudget,
        degraded: degradedPaths.length > 0,
        degradedPaths: [...degradedPaths],
        breakpointIndex,
        droppedCount: governed.droppedCount,
        prunedTools: governed.prunedTools || 0,
        dedupedTools: governed.dedupedTools || 0,
        sanitizedTools: governed.sanitizedTools || 0,
        hasSummary: Boolean(governed.summaryInjected),
        maxTotalTokens,
        budgetLevel: budgetInfo.budgetLevel,
        budgetLevels: budgetInfo.budgetLevels,
        budgetEnforced: budgetInfo.budgetEnforced,
        budgetSatisfied: budgetInfo.budgetSatisfied,
        budgetDroppedCount: budgetInfo.budgetDroppedCount,
        memoryHits,
        ttftMs,
      });
      if (recentRequests.length > 30) recentRequests.length = 30;
      /** @type {Record<string, string>} */
      const outHeaders = {
        'x-cg-client': clientId,
        'x-cg-session': sessionId,
        'x-cg-original-tokens': String(governed.originalTokens),
        'x-cg-governed-tokens': String(finalGovernedTokens),
        'x-cg-saved-tokens': String(actualSaved),
        'x-cg-saved-pct': String(actualSavedPct),
        'x-cg-saved-source': savedSource,
        'x-cg-dropped-messages': String(governed.droppedCount),
        'x-cg-pruned-tools': String(governed.prunedTools || 0),
        'x-cg-deduped-tools': String(governed.dedupedTools || 0),
        'x-cg-sanitized-tools': String(governed.sanitizedTools || 0),
        'x-cg-has-summary': governed.summaryInjected ? '1' : '0',
        'x-cg-max-total-tokens': String(maxTotalTokens),
        'x-cg-budget-level': budgetInfo.budgetLevel,
        'x-cg-budget-fallbacks': String(budgetInfo.budgetLevels.length),
        'x-cg-budget-satisfied': budgetInfo.budgetSatisfied ? '1' : '0',
        'x-cg-budget-dropped': String(budgetInfo.budgetDroppedCount),
        'x-cg-memory-hits': String(memoryHits),
        'x-cg-ttft-ms': String(ttftMs),
        'x-cg-assemble': assembleStatus,
        'x-cg-trace-id': traceId,
        'x-cg-breakpoint-index': String(breakpointIndex),
        // HTTP 响应头必须为 ASCII：含中文的摘要做 percent-encoding，完整内容见 /stats 与 /api/dashboard
        'x-cg-decisions': encodeURIComponent(decisions.join(' | ')).slice(0, 240),
      };
      if (assembleStatus === 'degraded' && assembleReason) {
        outHeaders['x-cg-assemble-reason'] = encodeURIComponent(assembleReason).slice(0, 200);
      }
      upRes.headers.forEach((v, k) => {
        if (!['transfer-encoding', 'content-encoding', 'connection', 'content-length'].includes(k.toLowerCase())) {
          outHeaders[k] = v;
        }
      });

      res.writeHead(upRes.status, outHeaders);
      if (upRes.body) {
        Readable.fromWeb(/** @type {any} */ (upRes.body)).pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      sendJson(res, 502, { ok: false, error: `转发上游失败：${err instanceof Error ? err.message : String(err)}` });
    }
  });

  return {
    server,
    store,
    getStats: () => ({ ...stats, ...degradedSnapshot() }),
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ host, port: actualPort, url: `http://${host}:${actualPort}` });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
