// @ts-check
// context-governor / src/window.mjs —— 静态前缀锁死 + 安全滑动短窗 + 缓存友好后置注入
//
// 三条核心不变量：
//   1. 静态前缀字节级不动：开头的 system 消息一字不改，最大化上游 Prompt Caching (KV Cache) 命中率；
//   2. 工具链绝不拆散：裁剪历史时绝不把 assistant(tool_calls) 与其对应的 tool 结果拆开；
//   3. 动态上下文后置注入：滚动摘要 + memory-core 召回块贴到最后一条 user 消息之前，绝不污染静态前缀。

import { collapseRepeatedLines, compressLongOutput, foldDuplicateToolContents, stripAnsiCodes, toolContentToText } from './pruner.mjs';

/**
 * 粗略但稳定的中英混合 Token 估算（无需加载重分词器，微秒级）。
 * @param {any} content
 * @returns {number}
 */
export function estimateContentTokens(content) {
  if (content == null) return 0;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') text += part;
      else if (part && typeof part.text === 'string') text += part.text;
      else if (part && part.type === 'image_url') text += ' [IMG] '.repeat(20);
      else text += JSON.stringify(part || '');
    }
  } else {
    text = JSON.stringify(content);
  }
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.7 + other * 0.28);
}

/**
 * 估算整个 messages[] 的 Token 数。
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    total += 4; // role + framing overhead
    total += estimateContentTokens(m.content);
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      total += estimateContentTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

/**
 * 提取消息纯文本（用于摘要、检索和去重）。
 * @param {any} content
 * @returns {string}
 */
export function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

const SYSTEM_REMINDER_RE = /<system[-_]reminder\b[^>]*>[\s\S]*?<\/system[-_]reminder>/gi;
const HARNESS_TIME_META_RE = /^Time sampled while preparing turn\b[\s\S]*$/i;

/**
 * 剥离客户端（如 DSH）附在 user 消息中的 `<system-reminder>...</system-reminder>` 与时间采样垫料。
 * @param {string} text
 * @returns {string}
 */
export function stripSystemReminders(text) {
  const cleaned = String(text || '').replace(SYSTEM_REMINDER_RE, '').trim();
  if (!cleaned || HARNESS_TIME_META_RE.test(cleaned)) return '';
  return cleaned;
}

/**
 * 取出最后一条有效 user 消息的纯文本（自动跳过纯 `<system-reminder>` 外壳消息）。
 * @param {Array<Record<string, any>>} messages
 * @returns {string}
 */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      const cleaned = stripSystemReminders(extractText(messages[i].content));
      if (cleaned) return cleaned;
    }
  }
  return '';
}

/**
 * 仅在当前请求处于“最新一轮用户输入”时返回其纯文本（跳过尾部纯 `<system-reminder>` 块）；
 * 若最新用户输入之后已有 `assistant` 或 `tool` 消息，则返回空串，防止工具调用续轮误触发斜杠指令。
 * @param {Array<Record<string, any>>} messages
 * @returns {string}
 */
export function trailingUserCommandText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === 'system') continue;
    if (role !== 'user') return '';
    const cleaned = stripSystemReminders(extractText(messages[i].content));
    if (cleaned) return cleaned;
  }
  return '';
}

/**
 * 将对话体（去除开头静态 system 前缀后）按“原子消息组”切分，
 * 保证 `assistant(tool_calls)` 及其紧随的所有 `tool` 消息始终在同一个原子组里，绝不被裁断。
 * @param {Array<Record<string, any>>} body
 * @returns {Array<Array<Record<string, any>>>}
 */
function groupAtomicUnits(body) {
  /** @type {Array<Array<Record<string, any>>>} */
  const groups = [];
  let i = 0;
  while (i < body.length) {
    const msg = body[i];
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const unit = [msg];
      i += 1;
      while (i < body.length && body[i]?.role === 'tool') {
        unit.push(body[i]);
        i += 1;
      }
      groups.push(unit);
    } else {
      groups.push([msg]);
      i += 1;
    }
  }
  return groups;
}

/**
 * 找到最后一条 user 消息（优先真实文本，跳过纯 `<system-reminder>` 外壳）。
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
function lastUserIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user' && stripSystemReminders(extractText(messages[i].content)).trim()) {
      return i;
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

/**
 * 把字符串截断到不超过 maxTokens（按 estimateContentTokens 口径）。
 * @param {string} text
 * @param {number} maxTokens
 * @returns {string}
 */
function truncateStringToTokens(text, maxTokens) {
  const src = String(text ?? '');
  if (maxTokens <= 0) return '';
  if (estimateContentTokens(src) <= maxTokens) return src;
  let lo = 0;
  let hi = src.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateContentTokens(src.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return src.slice(0, lo);
}

/**
 * 把任意消息 content 截断到不超过 maxTokens（极端预算兜底用）。
 * @param {any} content
 * @param {number} maxTokens
 * @returns {any}
 */
function truncateContentToTokens(content, maxTokens) {
  if (typeof content === 'string') return truncateStringToTokens(content, maxTokens);
  if (Array.isArray(content)) {
    const text = extractText(content);
    if (estimateContentTokens(text) <= maxTokens) return content;
    return [{ type: 'text', text: truncateStringToTokens(text, maxTokens) }];
  }
  if (content == null) return content;
  const text = typeof content === 'object' ? JSON.stringify(content) : String(content);
  return truncateStringToTokens(text, maxTokens);
}

/**
 * 把动态后置块插到最后一条真实 user 消息之前（缓存友好注入位）。
 * @param {Array<Record<string, any>>} messages
 * @param {string} dynamicText
 * @returns {Array<Record<string, any>>}
 */
function insertDynamicBeforeLastUser(messages, dynamicText) {
  const idx = lastUserIndex(messages);
  const dynamicMsg = { role: 'system', content: dynamicText };
  if (idx >= 0) {
    return [...messages.slice(0, idx), dynamicMsg, ...messages.slice(idx)];
  }
  return [...messages, dynamicMsg];
}

/**
 * 全局硬 Token 预算三级兜底：
 *   l1 压缩旧工具 → l2 瘦身当轮超长工具 → l3 缩减保留轮数（最少保留最近 1 轮）；
 *   仍超限时进入 emergency（丢弃动态块、硬压缩工具、只保留最近 1 轮、必要时截断）。
 * 开头 `protectedPrefixCount` 条消息字节级不动，确保静态前缀与 assemble 稳定前缀不被污染。
 *
 * @param {Array<Record<string, any>>} messages
 * @param {{ maxTotalTokens?: number, protectedPrefixCount?: number }} [opts]
 * @returns {{
 *   messages: Array<Record<string, any>>,
 *   dropped: Array<Record<string, any>>,
 *   budgetLevels: string[],
 *   budgetLevel: string,
 *   budgetEnforced: boolean,
 *   budgetSatisfied: boolean,
 *   maxTotalTokens: number,
 *   governedTokens: number,
 * }}
 */
export function enforceHardTokenBudget(messages, opts = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const maxTotalTokens = Math.max(1, Number(opts.maxTotalTokens) || 32000);
  let protectedPrefixCount;
  if (Number.isInteger(opts.protectedPrefixCount)) {
    protectedPrefixCount = Math.max(0, Math.min(Number(opts.protectedPrefixCount), input.length));
  } else {
    protectedPrefixCount = 0;
    while (protectedPrefixCount < input.length && input[protectedPrefixCount]?.role === 'system') {
      protectedPrefixCount += 1;
    }
  }

  const prefix = input.slice(0, protectedPrefixCount);
  const prefixTokens = estimateMessagesTokens(prefix);
  let body = input.slice(protectedPrefixCount);
  /** @type {Array<Record<string, any>>} */
  const dropped = [];
  /** @type {string[]} */
  const budgetLevels = [];
  let budgetLevel = 'none';

  const total = () => prefixTokens + estimateMessagesTokens(body);

  if (!input.length || total() <= maxTotalTokens) {
    return {
      messages: input.slice(),
      dropped,
      budgetLevels,
      budgetLevel: 'none',
      budgetEnforced: false,
      budgetSatisfied: true,
      maxTotalTokens,
      governedTokens: total(),
    };
  }

  /** @param {string} level */
  const pushLevel = (level) => {
    budgetLevel = level;
    if (!budgetLevels.includes(level)) budgetLevels.push(level);
  };

  /**
   * 压缩 body 指定范围内的 tool 内容。
   * @param {number} startIdx
   * @param {number} endIdx
   * @param {number} maxChars
   * @returns {number}
   */
  function compressToolRange(startIdx, endIdx, maxChars) {
    let changed = 0;
    const from = Math.max(0, Math.min(startIdx, body.length));
    const to = Math.max(from, Math.min(endIdx, body.length));
    for (let i = from; i < to; i += 1) {
      const m = body[i];
      if (!m || m.role !== 'tool') continue;
      const text = toolContentToText(m.content);
      if (!text || text.length <= maxChars) continue;
      const pruned = compressLongOutput(text, {
        maxChars,
        headChars: Math.max(120, Math.floor(maxChars * 0.4)),
        tailChars: Math.max(100, Math.floor(maxChars * 0.3)),
      });
      if (pruned.text !== text) {
        body[i] = { ...m, content: pruned.text };
        changed += 1;
      }
    }
    return changed;
  }

  function finish() {
    const finalMessages = [...prefix, ...body];
    const governedTokens = estimateMessagesTokens(finalMessages);
    return {
      messages: finalMessages,
      dropped,
      budgetLevels,
      budgetLevel,
      budgetEnforced: true,
      budgetSatisfied: governedTokens <= maxTotalTokens,
      maxTotalTokens,
      governedTokens,
    };
  }

  // l1：压缩旧工具（最后一条 user 之前的工具输出）
  let lastUserIdx = lastUserIndex(body);
  if (compressToolRange(0, lastUserIdx < 0 ? body.length : lastUserIdx, 600) > 0) pushLevel('l1');
  if (total() <= maxTotalTokens) return finish();

  // l2：瘦身当轮超长工具输出
  if (compressToolRange(lastUserIdx < 0 ? 0 : lastUserIdx, body.length, 800) > 0) pushLevel('l2');
  if (total() <= maxTotalTokens) return finish();

  // l3：缩减保留轮数，最少保留最近 1 轮（按原子组整体丢弃，绝不拆散工具链）
  let units = groupAtomicUnits(body);
  let userTurns = units.reduce((n, unit) => n + (unit.some((m) => m?.role === 'user') ? 1 : 0), 0);
  let reduced = false;
  while (userTurns > 1 && total() > maxTotalTokens) {
    const removedUnit = units.shift();
    if (!removedUnit) break;
    dropped.push(...removedUnit);
    if (removedUnit.some((m) => m?.role === 'user')) userTurns -= 1;
    reduced = true;
    body = units.flat();
  }
  if (reduced) pushLevel('l3');
  if (total() <= maxTotalTokens) return finish();

  // emergency 1：丢弃非前缀动态 system 块（滚动摘要 / 召回块）
  for (let i = body.length - 1; i >= 0 && total() > maxTotalTokens; i -= 1) {
    if (body[i]?.role === 'system') {
      dropped.push(body[i]);
      body.splice(i, 1);
    }
  }
  if (total() <= maxTotalTokens) {
    pushLevel('emergency');
    return finish();
  }

  // emergency 2：硬压缩所有工具输出
  compressToolRange(0, body.length, 240);
  if (total() <= maxTotalTokens) {
    pushLevel('emergency');
    return finish();
  }

  // emergency 3：只保留最近 1 轮（从最后一条真实 user 到末尾），再按原子组从尾部丢弃
  lastUserIdx = lastUserIndex(body);
  if (lastUserIdx > 0) {
    dropped.push(...body.slice(0, lastUserIdx));
    body = body.slice(lastUserIdx);
  }
  const latestUnits = groupAtomicUnits(body);
  while (latestUnits.length > 1 && total() > maxTotalTokens) {
    const removedUnit = latestUnits.pop();
    if (!removedUnit) break;
    dropped.push(...removedUnit);
  }
  body = latestUnits.flat();
  if (total() <= maxTotalTokens) {
    pushLevel('emergency');
    return finish();
  }

  // emergency 4：截断最近一条 user 内容以适配剩余预算（静态前缀仍不动）
  const idx = lastUserIndex(body);
  if (idx >= 0) {
    const othersTokens = estimateMessagesTokens(body) - estimateMessagesTokens([body[idx]]);
    const avail = maxTotalTokens - prefixTokens - othersTokens - 4;
    body[idx] = { ...body[idx], content: truncateContentToTokens(body[idx].content, Math.max(0, avail)) };
  }
  pushLevel('emergency');
  return finish();
}

/**
 * 核心滑动窗口编排：
 * 1. 分离开头连续的静态 system 消息（字节级锁死不动，保护上游 KV Cache）；
 * 2. 对剩余对话体保留最近 `keepTurns` 个 user 轮次（且总消息数/预算受控，不拆散工具调用链）；
 * 3. 对保留窗口内较旧轮次（超过 `keepFullToolTurns` 轮）的超大 `tool` 输出做安全瘦身，大幅省 Token；
 * 4. 若有动态块（滚动摘要 + 长期记忆 + 心境），插在最后一条 user 消息之前（缓存友好注入位）。
 *
 * @param {Array<Record<string, any>>} messages
 * @param {{
 *   keepTurns?: number,
 *   maxRecentTokens?: number,
 *   maxTotalTokens?: number,
 *   keepFullToolTurns?: number,
 *   maxOldToolChars?: number,
 *   rollingSummary?: string,
 *   memoryBlock?: string,
 * }} [opts]
 */
export function governMessages(messages, opts = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const originalTokens = estimateMessagesTokens(input);
  const maxTotalTokens = Math.max(1, Number(opts.maxTotalTokens) || 32000);
  if (!input.length) {
    return {
      messages: [],
      dropped: [],
      prefixCount: 0,
      keptCount: 0,
      droppedCount: 0,
      prunedTools: 0,
      dedupedTools: 0,
      sanitizedTools: 0,
      originalTokens: 0,
      governedTokens: 0,
      savedTokens: 0,
      savedPct: 0,
      maxTotalTokens,
      budgetLevel: 'none',
      budgetLevels: [],
      budgetEnforced: false,
      budgetSatisfied: true,
      budgetDroppedCount: 0,
    };
  }

  const keepTurns = Math.max(1, Number(opts.keepTurns) || 10);
  const maxRecentTokens = Math.max(500, Number(opts.maxRecentTokens) || 6000);
  const keepFullToolTurns = Math.max(1, Number(opts.keepFullToolTurns) || 2);
  const maxOldToolChars = Math.max(200, Number(opts.maxOldToolChars) || 800);

  // 1. 分离开头静态 system 前缀（一字不改，吃满 Prompt Cache）
  let prefixEnd = 0;
  while (prefixEnd < input.length && input[prefixEnd]?.role === 'system') {
    prefixEnd += 1;
  }
  const staticPrefix = input.slice(0, prefixEnd);
  const body = input.slice(prefixEnd);

  // 2. 从末尾往前挑选保留的原子组：最多 keepTurns 个 user 轮次，且超 maxRecentTokens 时停止（至少保留最新 1 轮）
  const units = groupAtomicUnits(body);
  /** @type {Array<Array<Record<string, any>>>} */
  const keptUnits = [];
  let userTurns = 0;
  let recentTokens = 0;

  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    const unitTokens = estimateMessagesTokens(unit);
    const hasUser = unit.some((m) => m?.role === 'user');
    const mustKeep = keptUnits.length === 0 || userTurns === 0;
    if (!mustKeep) {
      if (hasUser && userTurns >= keepTurns) break;
      if (recentTokens + unitTokens > maxRecentTokens) break;
    }
    keptUnits.unshift(unit);
    recentTokens += unitTokens;
    if (hasUser) userTurns += 1;
  }

  const droppedUnits = units.slice(0, units.length - keptUnits.length);
  const dropped = droppedUnits.flat();
  const keptRaw = keptUnits.flat();

  // 2.5 旧轮超大 tool 输出自动瘦身（保留最近 keepFullToolTurns 个 user 轮次内的 tool 原文）
  let prunedTools = 0;
  let seenUserFromEnd = 0;
  /** @type {Array<Record<string, any>>} */
  let kept = new Array(keptRaw.length);
  for (let i = keptRaw.length - 1; i >= 0; i -= 1) {
    const m = keptRaw[i];
    if (m?.role === 'user') {
      seenUserFromEnd += 1;
      kept[i] = m;
      continue;
    }
    if (m?.role === 'tool' && seenUserFromEnd >= keepFullToolTurns && typeof m.content === 'string') {
      const txt = m.content;
      if (txt.length > maxOldToolChars) {
        const head = txt.slice(0, 260);
        const tail = txt.slice(-180);
        const omitted = txt.length - head.length - tail.length;
        kept[i] = {
          ...m,
          content: `${head}\n... [context-governor 已瘦身旧工具输出：省略 ${omitted} 字符，原长 ${txt.length}] ...\n${tail}`,
        };
        prunedTools += 1;
        continue;
      }
    }
    kept[i] = m;
  }

  // 2.6 工具输出智能去噪与去重：剥离 ANSI、折叠连续重复行、折叠完全相同的历史 tool 内容
  let sanitizedTools = 0;
  kept = kept.map((m) => {
    if (m?.role === 'tool') {
      const text = toolContentToText(m.content);
      const cleaned = collapseRepeatedLines(stripAnsiCodes(text));
      if (cleaned !== text) {
        sanitizedTools += 1;
        return { ...m, content: cleaned };
      }
    }
    return m;
  });
  const foldedTools = foldDuplicateToolContents(kept);
  kept = foldedTools.messages;
  const dedupedTools = foldedTools.folded;

  // 3. 拼装动态后置块（不污染开头 staticPrefix！）
  // 只有当本轮真的折叠掉了旧消息（dropped.length > 0）时，才注入 rollingSummary，避免短窗平白多花 Token
  const dynamicParts = [];
  const summary = dropped.length > 0 ? String(opts.rollingSummary || '').trim() : '';
  const memoryBlock = String(opts.memoryBlock || '').trim();
  if (summary) {
    dynamicParts.push(`【较早对话滚动摘要（原话已归档，需要细节可按需追溯）】\n${summary}`);
  }
  if (memoryBlock) {
    dynamicParts.push(memoryBlock);
  }
  const dynamicText = dynamicParts.join('\n\n').trim();

  /** @type {Array<Record<string, any>>} */
  let finalBody = kept;
  if (dynamicText) {
    // 动态上下文紧贴最后一条真实 user 消息之前，绝不污染静态前缀
    finalBody = insertDynamicBeforeLastUser(kept, dynamicText);
  }

  // 4. 全局硬 Token 预算三级兜底：压缩旧工具 → 瘦身当轮超长工具 → 缩减保留轮数（最少最近 1 轮）
  const enforced = enforceHardTokenBudget([...staticPrefix, ...finalBody], {
    maxTotalTokens,
    protectedPrefixCount: staticPrefix.length,
  });
  const outMessages = enforced.messages;
  const allDropped = [...dropped, ...enforced.dropped];
  const governedTokens = estimateMessagesTokens(outMessages);
  // 如实计算净节省（可能为负，绝不截断为 0，保证单轮与累计统计口径严格一致）
  const savedTokens = originalTokens - governedTokens;
  const savedPct = originalTokens > 0 ? Math.round((savedTokens / originalTokens) * 1000) / 10 : 0;
  const summaryInjected = Boolean(summary)
    && outMessages.some((m) => m?.role === 'system' && String(m.content || '').includes('较早对话滚动摘要'));

  return {
    messages: outMessages,
    dropped: allDropped,
    prefixCount: staticPrefix.length,
    keptCount: Math.max(0, outMessages.length - staticPrefix.length),
    droppedCount: allDropped.length,
    prunedTools,
    dedupedTools,
    sanitizedTools,
    summaryInjected,
    originalTokens,
    governedTokens,
    savedTokens,
    savedPct,
    maxTotalTokens,
    budgetLevel: enforced.budgetLevel,
    budgetLevels: enforced.budgetLevels,
    budgetEnforced: enforced.budgetEnforced,
    budgetSatisfied: enforced.budgetSatisfied,
    budgetDroppedCount: enforced.dropped.length,
  };
}

/**
 * 统计 messages 中的 user 轮次数，作为 assemble_request 的 turn。
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
export function countUserTurns(messages) {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    if (m?.role === 'user') n += 1;
  }
  return n;
}

/**
 * 把 assemble_request 的产物套用到已编排的 messages 上。
 *
 * 语义约定：
 *   - stable_prefix.content 作为请求前缀置于最前（role: system）；
 *   - cache_breakpoint_at 为 1 基整数：前 N 条消息属于稳定区，缓存断点落在第 N 条消息末尾；
 *     缺失或越界时回退为 1（即断点落在稳定前缀末尾）；
 *   - mutable_suffix.content 追加在最后（role: system），绝不进入稳定区；
 *   - 断点只以 Anthropic cache_control 字段附加在目标消息对象上，绝不修改任何 content。
 *
 * @param {Array<Record<string, any>>} messages
 * @param {{ stablePrefix: string, mutableSuffix?: string, cacheBreakpointAt?: number | null }} assembled
 * @param {{ breakpointStyle?: 'anthropic' | 'none' }} [opts]
 * @returns {{ messages: Array<Record<string, any>>, prefixIndex: number, breakpointIndex: number, breakpointApplied: boolean, style: string }}
 */
export function applyAssembledRequest(messages, assembled, opts = {}) {
  const base = Array.isArray(messages) ? messages : [];
  const style = String(opts.breakpointStyle || 'anthropic').trim().toLowerCase() || 'anthropic';

  /** @type {Array<Record<string, any>>} */
  const out = [{ role: 'system', content: String(assembled?.stablePrefix ?? '') }, ...base];
  const suffix = String(assembled?.mutableSuffix ?? '');
  if (suffix.trim()) {
    out.push({ role: 'system', content: suffix });
  }

  const rawBp = assembled?.cacheBreakpointAt;
  let bp = Number.isInteger(rawBp) ? Number(rawBp) : 1;
  if (bp < 1) bp = 1;
  if (bp > out.length) bp = out.length;
  const breakpointIndex = bp - 1;

  let breakpointApplied = false;
  if (style === 'anthropic') {
    out[breakpointIndex] = {
      ...out[breakpointIndex],
      cache_control: { type: 'ephemeral' },
    };
    breakpointApplied = true;
  }

  return { messages: out, prefixIndex: 0, breakpointIndex, breakpointApplied, style };
}
