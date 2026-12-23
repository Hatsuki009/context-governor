// @ts-check
// context-governor / src/pruner.mjs —— 纯本地零依赖工具输出智能去噪、去重与超长日志瘦身
//
// 设计约束：
//   1. 绝不删除消息、绝不拆分 assistant(tool_calls) 与 tool 链，只改写 tool 内容；
//   2. 优先保留关键报错行（Error / FAIL / Exception / AssertionError / ✖）与首尾摘要；
//   3. 全部为确定性纯函数，便于单测与缓存稳定性验证。

// ANSI CSI / OSC 转义序列（颜色、光标移动、超链接等）
const ANSI_CSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
const ANSI_OSC_RE = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;

// 关键报错行识别（大小写敏感，按任务卡约定）
const ERROR_LINE_RE = /(?:Error|FAIL|Exception|AssertionError|✖)/;

const DEFAULT_MIN_RUN = 3;
const DEFAULT_MAX_CHARS = 1500;
const DEFAULT_HEAD_CHARS = 420;
const DEFAULT_TAIL_CHARS = 320;
const DEFAULT_MAX_ERROR_LINES = 60;
const DUPLICATE_TOOL_MARKER = '[同内容已由后续工具调用覆盖]';

/**
 * 剥离 ANSI 颜色/光标等转义序列，保留纯文本。
 * @param {string} text
 * @returns {string}
 */
export function stripAnsiCodes(text) {
  return String(text ?? '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '');
}

/**
 * 折叠连续重复行：连续 ≥ minRun 行完全相同的文本合并为「首行 + [重复 N 行已折叠]」。
 * @param {string} text
 * @param {{ minRun?: number }} [opts]
 * @returns {string}
 */
export function collapseRepeatedLines(text, opts = {}) {
  const src = String(text ?? '');
  if (!src) return src;
  const minRun = Math.max(2, Number(opts.minRun) || DEFAULT_MIN_RUN);
  const lines = src.split('\n');
  /** @type {string[]} */
  const out = [];
  let i = 0;
  while (i < lines.length) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j += 1;
    const count = j - i;
    if (count >= minRun) {
      out.push(lines[i]);
      out.push(`[重复 ${count} 行已折叠]`);
    } else {
      for (let k = i; k < j; k += 1) out.push(lines[k]);
    }
    i = j;
  }
  return out.join('\n');
}

/**
 * 提取关键报错行（去重、保序、限量）。
 * @param {string} text
 * @param {{ max?: number }} [opts]
 * @returns {string[]}
 */
export function extractErrorLines(text, opts = {}) {
  const max = Math.max(1, Number(opts.max) || DEFAULT_MAX_ERROR_LINES);
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const line of String(text ?? '').split('\n')) {
    if (!line || !ERROR_LINE_RE.test(line)) continue;
    const trimmed = line.replace(/[ \t]+$/g, '');
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 压缩超长日志/测试输出：保留首部、关键报错行、尾部，并明确标注省略量。
 * @param {string} text
 * @param {{
 *   maxChars?: number,
 *   headChars?: number,
 *   tailChars?: number,
 *   maxErrorLines?: number,
 * }} [opts]
 * @returns {{
 *   text: string,
 *   changed: boolean,
 *   compressed: boolean,
 *   originalChars: number,
 *   compressedChars: number,
 *   omittedChars: number,
 *   errorLines: string[],
 * }}
 */
export function compressLongOutput(text, opts = {}) {
  const raw = String(text ?? '');
  const cleaned = collapseRepeatedLines(stripAnsiCodes(raw), opts);
  const maxChars = Math.max(200, Number(opts.maxChars) || DEFAULT_MAX_CHARS);
  if (cleaned.length <= maxChars) {
    return {
      text: cleaned,
      changed: cleaned !== raw,
      compressed: false,
      originalChars: raw.length,
      compressedChars: cleaned.length,
      omittedChars: 0,
      errorLines: [],
    };
  }

  const headChars = Math.max(0, Number(opts.headChars) || DEFAULT_HEAD_CHARS);
  const tailChars = Math.max(0, Number(opts.tailChars) || DEFAULT_TAIL_CHARS);
  const allErrors = extractErrorLines(cleaned, { max: opts.maxErrorLines });
  const headLen = Math.min(headChars, Math.max(60, Math.floor(maxChars * 0.3)));
  const tailLen = Math.min(tailChars, Math.max(40, Math.floor(maxChars * 0.2)));
  const head = cleaned.slice(0, headLen);
  const tail = cleaned.slice(-tailLen);
  const omitted = Math.max(0, cleaned.length - head.length - tail.length);

  // 关键报错行优先：至少预留 160 字符，再按剩余预算逐行裁剪
  const errorBudget = Math.max(160, maxChars - headLen - tailLen - 110);
  /** @type {string[]} */
  const keptErrors = [];
  let used = 0;
  for (const line of allErrors) {
    if (used >= errorBudget) break;
    const remain = errorBudget - used;
    const clipped = line.length > remain ? `${line.slice(0, Math.max(0, remain - 20))}…` : line;
    if (!clipped) continue;
    keptErrors.push(clipped);
    used += clipped.length + 1;
  }

  /** @type {string[]} */
  const blocks = [];
  if (head) blocks.push(head);
  if (keptErrors.length) {
    blocks.push(`... [context-governor 关键报错 ${keptErrors.length} 行] ...\n${keptErrors.join('\n')}`);
  }
  blocks.push(`... [context-governor 已折叠 ${omitted} 字符，原长 ${cleaned.length}] ...`);
  if (tail) blocks.push(tail);
  let compressedText = blocks.join('\n');
  if (compressedText.length >= cleaned.length) {
    // 兜底：极端情况下仍保证压缩后更短
    compressedText = `${cleaned.slice(0, Math.max(80, maxChars - 120))}\n... [context-governor 已折叠 ${cleaned.length} 字符] ...`;
  }

  return {
    text: compressedText,
    changed: true,
    compressed: compressedText.length < cleaned.length,
    originalChars: raw.length,
    compressedChars: compressedText.length,
    omittedChars: Math.max(0, cleaned.length - compressedText.length),
    errorLines: keptErrors,
  };
}

/**
 * 把工具消息 content 归一化为纯文本（兼容字符串与文本分片数组）。
 * @param {any} content
 * @returns {string}
 */
export function toolContentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

/**
 * 对单个工具输出执行去噪 + 去重行 + 超长压缩，返回最终文本。
 * @param {any} content
 * @param {Parameters<typeof compressLongOutput>[1]} [opts]
 * @returns {string}
 */
export function pruneToolContent(content, opts = {}) {
  return compressLongOutput(toolContentToText(content), opts).text;
}

/**
 * 折叠窗口内「完全相同」的历史 tool 内容：保留最后一次，旧条目替换为覆盖标记。
 * 绝不删除消息，只改写 content，保证 assistant(tool_calls) 与 tool 链完整。
 * @template {{ role?: string, content?: any }} T
 * @param {T[]} messages
 * @param {{ marker?: string, protectedMessages?: ReadonlySet<T> }} [opts]
 * @returns {{ messages: T[], folded: number }}
 */
export function foldDuplicateToolContents(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const marker = String(opts.marker || DUPLICATE_TOOL_MARKER);
  const seen = new Set();
  /** @type {T[]} */
  const out = new Array(list.length);
  let folded = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== 'tool') {
      out[i] = m;
      continue;
    }
    const normalized = collapseRepeatedLines(stripAnsiCodes(toolContentToText(m.content)));
    if (!normalized.trim()) {
      out[i] = m;
      continue;
    }
    if (seen.has(normalized) && !opts.protectedMessages?.has(m)) {
      out[i] = /** @type {T} */ ({ ...m, content: marker });
      folded += 1;
    } else {
      seen.add(normalized);
      out[i] = m;
    }
  }
  return { messages: out, folded };
}

export { ANSI_CSI_RE, ANSI_OSC_RE, ERROR_LINE_RE, DUPLICATE_TOOL_MARKER };
