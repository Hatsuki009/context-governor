#!/usr/bin/env node
// @ts-check
// context-governor / bin/context-governor.mjs —— 命令行启动入口

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGovernorProxy } from '../src/proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port || process.env.CG_PORT || 3740);
const host = String(args.host || process.env.CG_HOST || '127.0.0.1');
const upstream = String(args.upstream || process.env.CG_UPSTREAM || 'http://127.0.0.1:3739/v1');
const organUrl = args['no-organ']
  ? ''
  : String(args['organ-url'] || process.env.CG_ORGAN_URL || 'http://127.0.0.1:3737');
const keepTurns = Number(args['keep-turns'] || process.env.CG_KEEP_TURNS || 10);
const maxRecentTokens = Number(args['max-recent-tokens'] || process.env.CG_MAX_RECENT_TOKENS || 6000);
const maxTotalTokens = Number(args['max-total-tokens'] || process.env.CG_MAX_TOTAL_TOKENS || 32000);
const stateDir = String(args['state-dir'] || process.env.CG_STATE_DIR || path.join(ROOT, 'state', 'sessions'));
const assembleUrl = args['no-assemble']
  ? ''
  : String(
    args['assemble-url']
    || process.env.CG_ASSEMBLE_URL
    || 'http://127.0.0.1:3739/api/v1/organ/assemble_request',
  );
const assembleTimeoutMs = Number(args['assemble-timeout'] || process.env.CG_ASSEMBLE_TIMEOUT_MS || 800);
const fidelityBudget = String(args['fidelity-budget'] || process.env.CG_FIDELITY_BUDGET || 'balanced');
const breakpointStyle = String(args['breakpoint-style'] || process.env.CG_BREAKPOINT_STYLE || 'anthropic');

const proxy = createGovernorProxy({
  host,
  port,
  upstream,
  organUrl,
  keepTurns,
  maxRecentTokens,
  maxTotalTokens,
  stateDir,
  assembleUrl,
  assembleTimeoutMs,
  fidelityBudget,
  breakpointStyle,
});

const info = await proxy.start();
console.log(
  `[context-governor] 已启动：${info.url}/v1 → 上游 ${upstream}`
  + `${organUrl ? ` · memory-core=${organUrl}` : ' · 无外部记忆库'}`
  + ` · 保留最近 ${keepTurns} 轮（滑动 ≤ ${maxRecentTokens} tokens · 硬上限 ${maxTotalTokens} tokens）`,
);
console.log(
  `[context-governor] assemble_request：${assembleUrl ? `${assembleUrl}（fidelity_budget=${fidelityBudget} · 断点=${breakpointStyle}）` : '已关闭'}`,
);
