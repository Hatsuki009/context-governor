// @ts-check
// context-governor / src/mcp-server.mjs —— 出口 B：反重力（Antigravity）工作记忆 MCP Server
//
// 协议：标准 MCP (JSON-RPC 2.0 over stdio，零外部依赖)
// 工具（极简 3 个，低 Token 占用）：
//   1. wm_checkpoint —— 保存/更新当前会话的结构化工作记忆卡（< 400 字），供 /compact 前存锚点；
//   2. wm_resume     —— 压缩后一键拉回工作记忆卡 + 可选通过 /api/v1/organ/recall 拉取 3 条 memory-core 核心记忆；
//   3. wm_status     —— 查看当前工作记忆卡、滚动摘要与 3740 实时省 Token 统计。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { fetchMemoryBlock } from './organ-client.mjs';
import { createSessionStore, safeSessionId } from './state.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'context-governor', version: '0.1.0' };

const TOOLS = [
  {
    name: 'wm_checkpoint',
    description:
      '保存或更新当前会话的紧凑工作记忆卡（建议在 /compact 压缩前或完成阶段里程碑时调用，用于压缩后零失忆恢复，不污染 memory-core 长期记忆）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话标识，如 antigravity-main 或项目名（默认 default）' },
        goal: { type: 'string', description: '当前任务核心目标（一句话）' },
        progress: { type: 'string', description: '已完成进展摘要（极简）' },
        decisions: { type: 'array', items: { type: 'string' }, description: '已锁定的关键决策/约束（最多 5 条）' },
        activeFiles: { type: 'array', items: { type: 'string' }, description: '当前活跃文件路径列表' },
        nextSteps: { type: 'array', items: { type: 'string' }, description: '下一步待办动作（最多 5 条）' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'wm_resume',
    description:
      '在 /compact 压缩后或接续长会话时调用：一次拉回紧凑工作记忆卡（< 400 字），并可选按 query 从 memory-core 公开协议补充最多 3 条相关长期记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话标识（默认 default）' },
        query: { type: 'string', description: '可选：按当前话题向 memory-core 补召回 3 条长期记忆' },
        personaId: { type: 'string', description: '可选：角色 ID（默认 default）' },
      },
    },
  },
  {
    name: 'wm_status',
    description: '查看 context-governor 的工作记忆会话列表与本地 3740 代理实时省 Token 统计。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选：指定查看的会话 ID' },
      },
    },
  },
];

/**
 * 格式化工作记忆卡为极简文本（≤ 400 字左右，极省 Token）。
 * @param {string} sid
 * @param {Record<string, any> | null} cp
 * @param {string} [rollingSummary]
 */
function renderCheckpointText(sid, cp, rollingSummary = '') {
  const lines = [`【工作记忆卡 · ${sid}】`];
  if (cp) {
    if (cp.goal) lines.push(`- 目标：${cp.goal}`);
    if (cp.progress) lines.push(`- 进展：${cp.progress}`);
    if (Array.isArray(cp.decisions) && cp.decisions.length) {
      lines.push(`- 已定约束：${cp.decisions.slice(0, 5).join('；')}`);
    }
    if (Array.isArray(cp.activeFiles) && cp.activeFiles.length) {
      lines.push(`- 活跃文件：${cp.activeFiles.slice(0, 6).join('、')}`);
    }
    if (Array.isArray(cp.nextSteps) && cp.nextSteps.length) {
      lines.push(`- 下一步：${cp.nextSteps.slice(0, 5).join(' → ')}`);
    }
    if (cp.savedAt) lines.push(`- 更新于：${cp.savedAt}`);
  } else {
    lines.push('（当前会话尚无工作记忆卡，可调用 wm_checkpoint 保存）');
  }
  if (rollingSummary) {
    lines.push(`\n【滚动摘要】\n${rollingSummary}`);
  }
  return lines.join('\n');
}

/**
 * 创建 MCP 请求处理器（可独立单测，也可挂到 stdio）。
 * @param {{
 *   stateDir: string,
 *   organUrl?: string,
 *   proxyUrl?: string,
 *   fetchFn?: typeof globalThis.fetch,
 * }} opts
 */
export function createMcpHandler(opts) {
  const stateDir = path.resolve(opts.stateDir);
  const organUrl = String(opts.organUrl || '').trim().replace(/\/+$/, '');
  const proxyUrl = String(opts.proxyUrl || 'http://127.0.0.1:3740').trim().replace(/\/+$/, '');
  const mcpClientId = safeSessionId(String(opts.clientId || process.env.CG_MCP_CLIENT || 'antigravity')).slice(0, 28);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const store = createSessionStore({ stateDir, fetchFn });

  /**
   * @param {string} name
   * @param {Record<string, any>} args
   */
  async function callTool(name, args = {}) {
    const sid = safeSessionId(String(args?.sessionId || 'default'));

    if (name === 'wm_checkpoint') {
      const goal = String(args?.goal || '').trim().slice(0, 200);
      if (!goal) {
        return { isError: true, content: [{ type: 'text', text: '缺少必填参数 goal（当前任务目标）。' }] };
      }
      const cleanList = (arr, max = 5) =>
        Array.isArray(arr)
          ? arr.map((x) => String(x || '').trim().slice(0, 120)).filter(Boolean).slice(0, max)
          : [];
      const now = new Date().toISOString();
      const checkpoint = {
        goal,
        progress: String(args?.progress || '').trim().slice(0, 260),
        decisions: cleanList(args?.decisions, 5),
        activeFiles: cleanList(args?.activeFiles, 6),
        nextSteps: cleanList(args?.nextSteps, 5),
        savedAt: now,
      };
      const prev = store.get(sid);
      const prevMcp = prev.mcpStats || { checkpoints: 0, resumes: 0, lastCheckpointAt: null, lastResumeAt: null };
      store.save(sid, {
        clientId: mcpClientId,
        label: goal.slice(0, 36),
        checkpoint,
        mcpStats: {
          checkpoints: (prevMcp.checkpoints || 0) + 1,
          resumes: prevMcp.resumes || 0,
          lastCheckpointAt: now,
          lastResumeAt: prevMcp.lastResumeAt || null,
        },
      });
      const text = `✅ 已保存工作记忆卡（\`${sid}\`）：\n${renderCheckpointText(sid, checkpoint)}`;
      return { content: [{ type: 'text', text }] };
    }

    if (name === 'wm_resume') {
      const st = store.get(sid);
      if (st.checkpoint || st.rollingSummary || st.mcpStats) {
        const now = new Date().toISOString();
        const prevMcp = st.mcpStats || { checkpoints: 0, resumes: 0, lastCheckpointAt: null, lastResumeAt: null };
        store.save(sid, {
          clientId: st.clientId && st.clientId !== 'default' ? st.clientId : mcpClientId,
          mcpStats: {
            checkpoints: prevMcp.checkpoints || 0,
            resumes: (prevMcp.resumes || 0) + 1,
            lastCheckpointAt: prevMcp.lastCheckpointAt || null,
            lastResumeAt: now,
          },
        });
      }
      const parts = [renderCheckpointText(sid, st.checkpoint, st.rollingSummary)];
      const q = String(args?.query || st.checkpoint?.goal || '').trim();
      if (organUrl && q) {
        const mem = await fetchMemoryBlock({
          organUrl,
          query: q,
          personaId: String(args?.personaId || 'default'),
          limit: 3,
          maxChars: 420,
          fetchFn,
        });
        if (mem.block) parts.push(mem.block);
      }
      return { content: [{ type: 'text', text: parts.join('\n\n') }] };
    }

    if (name === 'wm_status') {
      const lines = ['🧭 **context-governor 工作记忆状态**'];
      if (args?.sessionId) {
        const st = store.get(sid);
        lines.push(renderCheckpointText(sid, st.checkpoint, st.rollingSummary));
      } else {
        const files = fs.existsSync(stateDir)
          ? fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'))
          : [];
        lines.push(`- 持久化会话数：${files.length}`);
        for (const f of files.slice(0, 8)) {
          const s = store.get(f.slice(0, -5));
          const goal = s.checkpoint?.goal ? `目标：${s.checkpoint.goal.slice(0, 40)}` : '无工作记忆卡';
          const sum = s.rollingSummary ? ` · 已折叠 ${s.summarizedCount} 条` : '';
          const tag = s.clientId && s.clientId !== 'default' ? `[${s.clientId}] ` : '';
          const lbl = s.label ? `（${s.label}）` : '';
          lines.push(`  - ${tag}\`${s.sessionId}\`${lbl}：${goal}${sum}`);
        }
      }
      // 可选探测本地 3740 实时省 Token 统计（失败静默跳过）
      if (proxyUrl) {
        try {
          const r = await fetchFn(`${proxyUrl}/stats`, {
            signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(400) : undefined,
          });
          if (r.ok) {
            const j = await r.json();
            lines.push(
              `- 本地 3740 代理：已编排 ${j.requests} 次，累计节省 ${j.totalSavedTokens} tokens（平均 ${j.avgSavedPct}%）`,
            );
            if (Array.isArray(j.byClient) && j.byClient.length) {
              for (const c of j.byClient.slice(0, 5)) {
                lines.push(
                  `  - 客户端 \`${c.clientId}\`（${c.sessionsCount} 会话）：${c.requests} 次，省 ${c.totalSavedTokens} tokens（${c.avgSavedPct}%）`,
                );
              }
            }
          }
        } catch {
          /* 3740 未启动时静默跳过 */
        }
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    return { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] };
  }

  /**
   * 处理单条 JSON-RPC 2.0 消息。
   * @param {Record<string, any>} msg
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // Notification（无 id）不需要响应
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      try {
        const res = await callTool(String(params?.name || ''), params?.arguments || {});
        return { jsonrpc: '2.0', id, result: res };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `工具执行失败：${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }

    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
    return null;
  }

  return { handleMessage, callTool };
}

/**
 * 启动 stdio MCP 服务（每行一条 JSON-RPC 2.0 消息）。
 * @param {{ stateDir: string, organUrl?: string, proxyUrl?: string }} opts
 */
export function startStdioMcpServer(opts) {
  const handler = createMcpHandler(opts);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      return;
    }
    const resp = await handler.handleMessage(parsed);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
