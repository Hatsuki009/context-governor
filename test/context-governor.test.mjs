import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { fetchAssembledRequest, fetchTraceSavedTokens } from '../src/assemble-client.mjs';
import {
  collapseRepeatedLines,
  compressLongOutput,
  extractErrorLines,
  foldDuplicateToolContents,
  stripAnsiCodes,
} from '../src/pruner.mjs';
import { createGovernorProxy } from '../src/proxy.mjs';
import {
  applyAssembledRequest,
  estimateMessagesTokens,
  governMessages,
} from '../src/window.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, '..', 'bin', 'context-governor-mcp.mjs');

function makeLongConversation(turns) {
  const msgs = [
    { role: 'system', content: '你是全栈架构助手，始终保持简洁与准确。这是一段固定的系统前缀。' },
  ];
  for (let i = 1; i <= turns; i += 1) {
    msgs.push({
      role: 'user',
      content: `第 ${i} 轮讨论：我们在排查模块 M${i} 的缓存命中率与接口延迟，需要确认配置项 P${i} 是否生效。`,
    });
    msgs.push({
      role: 'assistant',
      content: `第 ${i} 轮结论：模块 M${i} 已核验，配置项 P${i} 正常，首字延迟控制在预期范围内。`,
    });
  }
  msgs.push({ role: 'user', content: '现在总结一下当前最关键的下一步动作。' });
  return msgs;
}

test('governMessages: 100 轮超长窗口大幅省 Token 且静态前缀字节级不变、动态块后置', () => {
  const input = makeLongConversation(100);
  const res = governMessages(input, {
    keepTurns: 8,
    maxRecentTokens: 4000,
    rollingSummary: '较早讨论已完成 M1~M92 排查，确定了统一接口规范。',
    memoryBlock: '【长期记忆（来自 memory-core）】\n★ [n42] 主人偏好方案简洁、零多余依赖。',
  });

  // 1. 静态前缀字节级一致（保 KV Cache）
  assert.deepEqual(res.messages[0], input[0]);
  // 2. 大幅省 Token（100 轮压到 8 轮应省 > 80%）
  assert.ok(res.savedPct > 80, `期望压缩率 > 80%，实际=${res.savedPct}%`);
  assert.ok(res.droppedCount > 160);
  // 3. 动态块紧贴最后一条 user 消息之前，不污染第 0 条前缀
  const lastIdx = res.messages.length - 1;
  assert.equal(res.messages[lastIdx].role, 'user');
  assert.equal(res.messages[lastIdx - 1].role, 'system');
  assert.match(res.messages[lastIdx - 1].content, /较早对话滚动摘要/);
  assert.match(res.messages[lastIdx - 1].content, /长期记忆/);
});

test('governMessages: 滑动裁剪绝不拆散 assistant(tool_calls) 与后续 tool 消息', () => {
  const input = [
    { role: 'system', content: '固定系统提示' },
    { role: 'user', content: '第1轮' },
    { role: 'assistant', content: '第1轮答复' },
    { role: 'user', content: '第2轮查文件' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '文件内容 OK' },
    { role: 'assistant', content: '已读取完毕' },
    { role: 'user', content: '第3轮继续' },
  ];

  const res = governMessages(input, { keepTurns: 2, maxRecentTokens: 4000 });
  // 如果保留了 tool 消息，其前一条必须是带 tool_calls 的 assistant
  const toolIdx = res.messages.findIndex((m) => m.role === 'tool');
  if (toolIdx >= 0) {
    assert.equal(res.messages[toolIdx - 1].role, 'assistant');
    assert.ok(Array.isArray(res.messages[toolIdx - 1].tool_calls));
  }
  // 绝不能出现首条非 system 消息是孤立 tool
  const firstNonSys = res.messages.find((m) => m.role !== 'system');
  assert.notEqual(firstNonSys?.role, 'tool');
});

test('createGovernorProxy: 端到端折叠、memory-core 公开协议召回、SSE 透传与 /cg 指令', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-e2e-'));
  /** @type {Array<any>} */
  const upstreamCalls = [];
  let organCalls = 0;

  // 1. Mock 上游 OpenAI 服务（同时处理主聊 + 后台摘要请求）
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push({ url: req.url, body });

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ id: 's1', choices: [{ delta: { content: '流式回复OK' } }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }

      const isSummary = String(body.messages?.[0]?.content || '').includes('上下文摘要器');
      const replyText = isSummary
        ? '已滚动摘要：前期完成了 M1~M30 联调，核心约束为保持零依赖与低延迟。'
        : '收到，继续下一步。';
      const out = JSON.stringify({
        id: 'c1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(out);
    });
  });

  // 2. Mock memory-core 公开 HTTP 协议 /api/v1/organ/recall
  const mockOrgan = http.createServer((req, res) => {
    if (req.url === '/api/v1/organ/recall') {
      organCalls += 1;
      const out = JSON.stringify({
        ok: true,
        items: [{ id: 'n100', salience: 2, text: '项目约束：memory-core 只做基础核心，外设独立解耦。' }],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(out);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockOrgan.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const orgPort = /** @type {any} */ (mockOrgan.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${orgPort}`,
    keepTurns: 6,
    maxRecentTokens: 3000,
    summaryBatchSize: 4,
    stateDir: tmpDir,
    enableAssemble: false,
    enableRollingSummary: true,
  });

  const info = await proxy.start();
  try {
    // 轮次 1：发送 40 轮超长历史（非流式）→ 验证大幅省 Token + 触发后台异步滚动摘要
    const longMsgs = makeLongConversation(40);
    const r1 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-cg-session': 'dsh-main',
        authorization: 'Bearer test-token-never-logged',
      },
      body: JSON.stringify({ model: 'deepseek-chat', messages: longMsgs }),
    });
    assert.equal(r1.status, 200);
    const savedPct = Number(r1.headers.get('x-cg-saved-pct'));
    assert.ok(savedPct > 70, `第 1 轮应省 > 70% Token，实际=${savedPct}%`);
    assert.equal(r1.headers.get('x-cg-memory-hits'), '1');
    assert.equal(organCalls, 1);

    // 轮次 2：流式 SSE 请求 → 静态前缀不动，并带上 memory-core 公开协议召回块
    const r2 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'dsh-main' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: longMsgs }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cg-has-summary'), '0');
    const sseBody = await r2.text();
    assert.match(sseBody, /流式回复OK/);

    // 验证发给上游的第 2 轮主请求里确实保留了静态前缀，并把长期记忆贴在末尾
    const lastChatCall = upstreamCalls.filter((c) => c.body.stream === true)[0];
    assert.deepEqual(lastChatCall.body.messages[0], longMsgs[0]);
    const tailSys = lastChatCall.body.messages[lastChatCall.body.messages.length - 2];
    assert.match(tailSys.content, /memory-core 只做基础核心/);

    // /cg status 与 /cg keep 4 零 Token 指令
    const rStatus = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'dsh-main' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '/cg status' }] }),
    });
    const jStatus = await rStatus.json();
    assert.match(jStatus.choices[0].message.content, /context-governor 状态/);
    assert.equal(jStatus.usage.total_tokens, 0);

    const rKeep = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'dsh-main' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '/cg keep 4' }] }),
    });
    const jKeep = await rKeep.json();
    assert.match(jKeep.choices[0].message.content, /最近 4 轮/);
    assert.equal(proxy.store.get('dsh-main').keepTurnsOverride, 4);

    // DSH QQ 桥接实机形态：真实用户消息带时间戳与角色括号前缀，且后面紧跟一条 DSH 注入的 <system-reminder> user 消息
    const rQqReset = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'dsh-main' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: '固定前缀' },
          { role: 'user', content: [{ type: 'text', text: '[12-09 08:42] 【管理员】/cg reset' }] },
          { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nCurrent working directory: "/workspace/tmp"\n</system-reminder>' }] },
        ],
      }),
    });
    assert.equal(rQqReset.headers.get('x-cg-command'), '1');
    const jQqReset = await rQqReset.json();
    assert.match(jQqReset.choices[0].message.content, /已重置会话/);
    assert.equal(jQqReset.usage.total_tokens, 0);
    assert.equal(proxy.store.get('dsh-main').keepTurnsOverride, null);

    // 合并在同一条 user 消息里的 <system-reminder> 与群聊 @提及前缀
    const rAtStatus = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'dsh-main' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '[12-09 08:42] 【管理员】@鱼予 /cg status' },
              { type: 'text', text: '<system-reminder>session meta</system-reminder>' },
            ],
          },
        ],
      }),
    });
    assert.equal(rAtStatus.headers.get('x-cg-command'), '1');
    const jAtStatus = await rAtStatus.json();
    assert.match(jAtStatus.choices[0].message.content, /context-governor 状态/);

    // /stats 统计接口
    const rStats = await fetch(`${info.url}/stats`);
    const jStats = await rStats.json();
    assert.equal(jStats.ok, true);
    assert.equal(jStats.requests, 2);
    assert.ok(jStats.totalSavedTokens > 1000);
    assert.ok(jStats.avgSavedPct > 70);
  } finally {
    await proxy.stop();
    mockUpstream.close();
    mockOrgan.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('governMessages: 旧轮超大 tool 输出自动瘦身，最近 2 轮 tool 原文 100% 保留', () => {
  const hugeOldLog = 'OLD_LOG_HEADER ' + 'x'.repeat(3000) + ' OLD_LOG_TAIL';
  const hugeRecentLog = 'RECENT_LOG_HEADER ' + 'y'.repeat(2500) + ' RECENT_LOG_TAIL';
  const input = [
    { role: 'system', content: '固定前缀' },
    { role: 'user', content: '第1轮读大日志' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: hugeOldLog },
    { role: 'assistant', content: '第1轮完成' },
    { role: 'user', content: '第2轮继续聊' },
    { role: 'assistant', content: '第2轮回复' },
    { role: 'user', content: '第3轮再读一个日志' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c2', content: hugeRecentLog },
    { role: 'assistant', content: '第3轮完成' },
    { role: 'user', content: '第4轮总结' },
  ];

  const res = governMessages(input, { keepTurns: 8, maxRecentTokens: 8000, keepFullToolTurns: 2, maxOldToolChars: 800 });
  assert.equal(res.prunedTools, 1);
  const oldTool = res.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  const recentTool = res.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c2');
  assert.match(oldTool.content, /context-governor 已瘦身旧工具输出/);
  assert.match(oldTool.content, /OLD_LOG_HEADER/);
  assert.match(oldTool.content, /OLD_LOG_TAIL/);
  assert.equal(recentTool.content, hugeRecentLog);
});

test('governMessages: 未发生折叠时不注入滚动摘要；外部记忆导致 token 增加时如实返回负值', () => {
  const shortMsgs = [
    { role: 'system', content: '固定前缀' },
    { role: 'user', content: '你好' },
  ];
  // 1. 虽有残留 rollingSummary，但本轮未折叠（droppedCount=0）→ 不应注入，0 增耗
  const r1 = governMessages(shortMsgs, {
    keepTurns: 10,
    rollingSummary: '较早会话的旧摘要内容不应该在短窗里平白塞进去。',
  });
  assert.equal(r1.droppedCount, 0);
  assert.equal(r1.summaryInjected, false);
  assert.equal(r1.savedTokens, 0);

  // 2. 若显式注入了 memoryBlock 导致编排后 token 略高于原始 → 如实返回负 savedTokens 与负 savedPct
  const r2 = governMessages(shortMsgs, {
    keepTurns: 10,
    memoryBlock: '【长期记忆】\n★ [n1] 一条较长的长期记忆背景说明内容。',
  });
  assert.ok(r2.governedTokens > r2.originalTokens);
  assert.equal(r2.savedTokens, r2.originalTokens - r2.governedTokens);
  assert.ok(r2.savedTokens < 0);
  assert.ok(r2.savedPct < 0);
});

test('MCP stdio (出口 B): 反重力工作记忆 wm_checkpoint / wm_resume / wm_status 全链路', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mcp-'));
  const mockOrgan = http.createServer((req, res) => {
    if (req.url === '/api/v1/organ/recall') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          items: [{ id: 'n88', salience: 2, text: '核心约束：反重力工作记忆与 memory-core 解耦。' }],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockOrgan.listen(0, '127.0.0.1', r));
  const orgPort = /** @type {any} */ (mockOrgan.address()).port;

  const child = spawn(process.execPath, [MCP_BIN], {
    env: {
      ...process.env,
      CG_STATE_DIR: tmpDir,
      CG_ORGAN_URL: `http://127.0.0.1:${orgPort}`,
      CG_PROXY_URL: 'http://127.0.0.1:1', // 不可达时应静默跳过
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
      idx = buf.indexOf('\n');
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', {});
    assert.equal(init.result.serverInfo.name, 'context-governor');

    const listed = await rpc(2, 'tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['wm_checkpoint', 'wm_resume', 'wm_status']);

    const cp = await rpc(3, 'tools/call', {
      name: 'wm_checkpoint',
      arguments: {
        sessionId: 'agy-main',
        goal: '完成出口 B 反重力工作记忆 MCP 接入',
        progress: '已完成核心窗口引擎与 DSH 代理',
        decisions: ['零外部依赖', '对 memory-core 零侵入'],
        activeFiles: ['src/mcp-server.mjs'],
        nextSteps: ['在反重力配置 MCP'],
      },
    });
    assert.match(cp.result.content[0].text, /已保存工作记忆卡/);

    const resumed = await rpc(4, 'tools/call', {
      name: 'wm_resume',
      arguments: { sessionId: 'agy-main', query: '反重力工作记忆' },
    });
    const resumeText = resumed.result.content[0].text;
    assert.match(resumeText, /完成出口 B 反重力工作记忆 MCP 接入/);
    assert.match(resumeText, /核心约束：反重力工作记忆与 memory-core 解耦/);

    const st = await rpc(5, 'tools/call', { name: 'wm_status', arguments: {} });
    assert.match(st.result.content[0].text, /agy-main/);
    assert.match(st.result.content[0].text, /\[antigravity\]/);

    // 验证持久化文件已标记 clientId=antigravity 与 mcpStats 计数
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, 'agy-main.json'), 'utf8'));
    assert.equal(persisted.clientId, 'antigravity');
    assert.equal(persisted.mcpStats.checkpoints, 1);
    assert.equal(persisted.mcpStats.resumes, 1);
  } finally {
    child.kill();
    mockOrgan.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createGovernorProxy: 多客户端与多会话自动指纹隔离，省 Token 统计绝不串台', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-iso-'));
  /** @type {Array<{ tag: string, messages: any[] }>} */
  const seen = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const isSummary = String(body.messages?.[0]?.content || '').includes('上下文摘要器');
      if (isSummary) {
        const prompt = String(body.messages?.[1]?.content || '');
        const tag = prompt.includes('黑话学习') ? '摘要-黑话学习器' : '摘要-3740诊断';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'sum',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }],
          }),
        );
        return;
      }
      seen.push({ tag: String(body.model || ''), messages: body.messages });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    summaryBatchSize: 2,
    stateDir: tmpDir,
    enableAssemble: false,
    enableRollingSummary: true,
  });
  const info = await proxy.start();

  const buildDshSession = (firstMsg, turns, reminder) => {
    const msgs = [
      { role: 'system', content: 'DSH 固定系统前缀' },
      { role: 'user', content: '## MCP 服务器（按需加载）\n- memorycore' },
      { role: 'user', content: firstMsg },
      { role: 'user', content: '<system-reminder>initial cwd</system-reminder>' },
      { role: 'user', content: 'Time sampled while preparing turn 1, step 1: 2026-12-09T09:00:00+08:00' },
      { role: 'assistant', content: '首轮收到' },
    ];
    for (let i = 2; i <= turns; i += 1) {
      msgs.push({ role: 'user', content: `${firstMsg} 第${i}轮详细讨论内容`.repeat(6) });
      msgs.push({ role: 'assistant', content: `第${i}轮回复结论`.repeat(6) });
    }
    msgs.push({ role: 'user', content: `最新问题 ${turns}` });
    msgs.push({ role: 'user', content: `<system-reminder>${reminder}</system-reminder>` });
    return msgs;
  };

  try {
    // 1. 同一客户端（无显式 session 头）两个不同 DSH 会话：系统前缀和 MCP 首条完全一致，仅真实首句不同
    const rA1 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'dsh-agent/1.0' },
      body: JSON.stringify({ model: 'qq-chat', messages: buildDshSession('黑话学习：分析群聊热词', 12, 'turn12-A') }),
    });
    const sidA1 = rA1.headers.get('x-cg-session');
    const cidA1 = rA1.headers.get('x-cg-client');

    const rB1 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'dsh-agent/1.0' },
      body: JSON.stringify({ model: 'qq-chat', messages: buildDshSession('3740诊断：检查端口状态', 12, 'turn12-B') }),
    });
    const sidB1 = rB1.headers.get('x-cg-session');

    assert.equal(cidA1, 'dsh-agent');
    assert.ok(sidA1 && sidB1 && sidA1 !== sidB1, `两个会话必须分桶：A=${sidA1}, B=${sidB1}`);

    // 2. 会话 A 下一轮（尾部 system-reminder 变了）：必须命中同一 sidA1，且绝不串入会话 B 的内容
    const rA2 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'dsh-agent/1.0' },
      body: JSON.stringify({ model: 'qq-chat', messages: buildDshSession('黑话学习：分析群聊热词', 13, 'turn13-A-changed') }),
    });
    assert.equal(rA2.headers.get('x-cg-session'), sidA1);
    const lastSentA = JSON.stringify(seen[seen.length - 1].messages);
    assert.match(lastSentA, /黑话学习/);
    assert.doesNotMatch(lastSentA, /3740诊断/);

    // 3. 另一客户端（Cherry Studio，哪怕消息一模一样）必须分到不同 clientId 和 sessionId
    const rCherry = await fetch(`${info.url}/c/cherry-studio/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'CherryStudio/1.2' },
      body: JSON.stringify({ model: 'qq-chat', messages: buildDshSession('黑话学习：分析群聊热词', 12, 'cherry') }),
    });
    assert.equal(rCherry.headers.get('x-cg-client'), 'cherry-studio');
    assert.notEqual(rCherry.headers.get('x-cg-session'), sidA1);

    // 4. /stats 按客户端与按会话分别记账
    const jStats = await (await fetch(`${info.url}/stats`)).json();
    assert.equal(jStats.byClient.length, 2);
    assert.equal(jStats.bySession.length, 3);
    const dshClient = jStats.byClient.find((c) => c.clientId === 'dsh-agent');
    const cherryClient = jStats.byClient.find((c) => c.clientId === 'cherry-studio');
    assert.equal(dshClient.sessionsCount, 2);
    assert.equal(dshClient.requests, 3);
    assert.equal(cherryClient.sessionsCount, 1);
    assert.equal(cherryClient.requests, 1);
  } finally {
    await proxy.stop();
    mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assemble-client: 解析固定结构；缺 trace_id / 缺 stable_prefix / 非 2xx / 网络失败一律降级并给出 reason', async () => {
  const fixed = {
    ok: true,
    trace_id: 'tr-abc123',
    stable_prefix: { content: '【稳定前缀】项目约束：零依赖、跨项目解耦。' },
    mutable_suffix: { content: '【可变后缀】本轮临时上下文。' },
    cache_breakpoint_at: 2,
    decisions: [{ type: 'fold', reason: '折叠 12 轮历史' }, '保留工具链'],
  };

  const jsonRes = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  // 1. 正常解析 + 请求体字段
  let sentBody = null;
  const okRes = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: 's9',
    turn: 7,
    fidelityBudget: 'balanced',
    fetchFn: async (_url, init) => {
      sentBody = JSON.parse(String(init.body));
      return jsonRes(fixed);
    },
  });
  assert.deepEqual(sentBody, { session_id: 's9', turn: 7, fidelity_budget: 'balanced' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.degraded, false);
  assert.equal(okRes.traceId, 'tr-abc123');
  assert.equal(okRes.stablePrefix, fixed.stable_prefix.content);
  assert.equal(okRes.mutableSuffix, fixed.mutable_suffix.content);
  assert.equal(okRes.cacheBreakpointAt, 2);
  assert.deepEqual(okRes.decisions, ['fold: 折叠 12 轮历史', '保留工具链']);

  // 2. 缺 trace_id → 降级（无法关联审计 trace）
  const noTrace = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: 's9',
    turn: 1,
    fetchFn: async () => jsonRes({ stable_prefix: { content: 'x' } }),
  });
  assert.equal(noTrace.ok, false);
  assert.equal(noTrace.degraded, true);
  assert.match(noTrace.reason, /trace_id/);

  // 3. 缺 stable_prefix.content → 降级
  const noPrefix = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: 's9',
    turn: 1,
    fetchFn: async () => jsonRes({ trace_id: 'tr-1', stable_prefix: {} }),
  });
  assert.equal(noPrefix.ok, false);
  assert.match(noPrefix.reason, /stable_prefix\.content/);

  // 4. 非 2xx → 降级
  const http500 = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: 's9',
    turn: 1,
    fetchFn: async () => jsonRes({ ok: false }, 500),
  });
  assert.equal(http500.ok, false);
  assert.match(http500.reason, /HTTP 500/);

  // 5. 网络失败 → 降级，绝不抛异常
  const netFail = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: 's9',
    turn: 1,
    fetchFn: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(netFail.ok, false);
  assert.match(netFail.reason, /ECONNREFUSED/);

  // 6. 缺 session_id → 降级
  const noSession = await fetchAssembledRequest({
    assembleUrl: 'http://127.0.0.1:1/api/v1/organ/assemble_request',
    sessionId: '',
    turn: 1,
    fetchFn: async () => jsonRes(fixed),
  });
  assert.equal(noSession.ok, false);
  assert.match(noSession.reason, /session_id/);
});

test('assemble-client: 审计 trace 提取实际节省 token（真实净值，允许负值，绝不截断为 0）', async () => {
  const jsonRes = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  const neg = await fetchTraceSavedTokens({
    organUrl: 'http://127.0.0.1:1',
    traceId: 'tr-1',
    fetchFn: async () => jsonRes({ ok: true, trace: { traceId: 'tr-1', savedTokens: -320 } }),
  });
  assert.equal(neg.ok, true);
  assert.equal(neg.savedTokens, -320);

  const snake = await fetchTraceSavedTokens({
    organUrl: 'http://127.0.0.1:1',
    traceId: 'tr-2',
    fetchFn: async () => jsonRes({ trace: { saved_tokens: 512 } }),
  });
  assert.equal(snake.savedTokens, 512);

  const missing = await fetchTraceSavedTokens({
    organUrl: 'http://127.0.0.1:1',
    traceId: 'tr-3',
    fetchFn: async () => jsonRes({ trace: { traceId: 'tr-3' } }),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.savedTokens, null);

  const notFound = await fetchTraceSavedTokens({
    organUrl: 'http://127.0.0.1:1',
    traceId: 'tr-4',
    fetchFn: async () => jsonRes({ ok: false }, 404),
  });
  assert.equal(notFound.ok, false);
  assert.match(notFound.reason, /HTTP 404/);
});

test('applyAssembledRequest: stable_prefix 内容不被修改、断点落在 cache_breakpoint_at、mutable_suffix 追加在后', () => {
  const base = [
    { role: 'system', content: '客户端静态前缀' },
    { role: 'user', content: '第 1 轮' },
    { role: 'assistant', content: '第 1 轮答复' },
  ];

  const out = applyAssembledRequest(base, {
    stablePrefix: '【稳定前缀】约束 A',
    mutableSuffix: '【可变后缀】本轮上下文',
    cacheBreakpointAt: 2,
  });

  // 稳定前缀作为请求前缀，内容一字不改
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[0].content, '【稳定前缀】约束 A');
  // cache_breakpoint_at=2 → 前 2 条为稳定区，断点落在索引 1
  assert.equal(out.breakpointIndex, 1);
  assert.deepEqual(out.messages[1].cache_control, { type: 'ephemeral' });
  assert.equal(out.messages[0].cache_control, undefined);
  // 客户端原静态前缀内容未被修改
  assert.equal(out.messages[1].content, '客户端静态前缀');
  // mutable_suffix 追加在后
  const last = out.messages[out.messages.length - 1];
  assert.equal(last.role, 'system');
  assert.equal(last.content, '【可变后缀】本轮上下文');
  // 原数组不被就地修改
  assert.deepEqual(base[0], { role: 'system', content: '客户端静态前缀' });

  // breakpointStyle: 'none' → 不加 cache_control
  const none = applyAssembledRequest(base, { stablePrefix: 'P', mutableSuffix: '' }, { breakpointStyle: 'none' });
  assert.equal(none.breakpointApplied, false);
  assert.equal(none.messages[0].cache_control, undefined);
  assert.equal(none.messages.length, base.length + 1);

  // cache_breakpoint_at 缺失 → 默认断点落在稳定前缀末尾
  const def = applyAssembledRequest(base, { stablePrefix: 'P' });
  assert.equal(def.breakpointIndex, 0);
  assert.deepEqual(def.messages[0].cache_control, { type: 'ephemeral' });
});

test('createGovernorProxy: 消费 assemble_request（缓存断点位置、前缀不被修改、trace 关联净节省含负值）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-assemble-'));
  /** @type {Array<any>} */
  const upstreamCalls = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  const mockMemory = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          trace_id: 'tr-neg-1',
          stable_prefix: { content: '【稳定前缀】项目约束：零依赖。' },
          mutable_suffix: { content: '【可变后缀】本轮临时上下文。' },
          cache_breakpoint_at: 2,
          decisions: [{ type: 'fold', reason: '折叠历史' }],
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/v1/organ/audit/traces/tr-neg-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, trace: { traceId: 'tr-neg-1', savedTokens: -128 } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/organ/recall') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: [] }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockMemory.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const memPort = /** @type {any} */ (mockMemory.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: tmpDir,
  });
  const info = await proxy.start();

  try {
    const longMsgs = makeLongConversation(20);
    const r = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'asm-1' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: longMsgs }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-cg-assemble'), 'ok');
    assert.equal(r.headers.get('x-cg-trace-id'), 'tr-neg-1');
    assert.equal(r.headers.get('x-cg-saved-source'), 'memory-core-trace');
    // 长窗发生折叠时，净节省 = 滑动窗口省量 + trace 净值（-128），不再被 trace 单独的 -128 抹掉窗口收益
    const longSaved = Number(r.headers.get('x-cg-saved-tokens'));
    assert.ok(longSaved > 0, `长窗折叠后净节省应为正，实际=${longSaved}`);
    assert.equal(r.headers.get('x-cg-breakpoint-index'), '1');

    const sent = upstreamCalls[upstreamCalls.length - 1].messages;
    // 稳定前缀作为请求前缀，内容不被修改
    assert.equal(sent[0].role, 'system');
    assert.equal(sent[0].content, '【稳定前缀】项目约束：零依赖。');
    assert.equal(sent[0].cache_control, undefined);
    // 断点落在第 2 条消息末尾（索引 1），且客户端原静态前缀内容未被修改
    assert.deepEqual(sent[1].cache_control, { type: 'ephemeral' });
    assert.equal(sent[1].content, longMsgs[0].content);
    // mutable_suffix 追加在后
    assert.equal(sent[sent.length - 1].role, 'system');
    assert.equal(sent[sent.length - 1].content, '【可变后缀】本轮临时上下文。');

    // 未折叠短窗请求：windowSaved=0，真实负值 -128 不得被截断
    const rShort = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'asm-short' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: '固定系统前缀' },
          { role: 'user', content: '短窗测试请求' },
        ],
      }),
    });
    assert.equal(rShort.status, 200);
    assert.equal(rShort.headers.get('x-cg-saved-tokens'), '-128');

    // 极小探活请求（无 system、单轮 ≤ 40 tokens）：直接跳过 assemble_request，零增耗透传
    const rProbe = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'asm-probe' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: '只回两个字：在' }],
      }),
    });
    assert.equal(rProbe.status, 200);
    assert.equal(rProbe.headers.get('x-cg-assemble'), 'skipped-probe');
    assert.equal(rProbe.headers.get('x-cg-saved-tokens'), '0');

    // 统计为真实净值，看板带 trace_id 与 decisions
    const jStats = await (await fetch(`${info.url}/stats`)).json();
    assert.equal(jStats.totalSavedTokens, longSaved - 128);
    assert.equal(jStats.totalTraceSavedTokens, longSaved - 128);
    assert.equal(jStats.assembleCalls, 2);
    assert.equal(jStats.assembleOk, 2);
    assert.equal(jStats.traceLookups, 2);
    assert.equal(jStats.traceHits, 2);
    assert.equal(jStats.traces[0].assembleStatus, 'skipped-probe');
    assert.equal(jStats.traces[1].traceId, 'tr-neg-1');
    assert.deepEqual(jStats.traces[1].decisions, ['fold: 折叠历史']);
    assert.equal(jStats.traces[1].savedTokens, -128);
    assert.equal(jStats.traces[1].savedSource, 'memory-core-trace');
    assert.equal(jStats.traces[1].assembleStatus, 'ok');
    assert.equal(jStats.traces[0].degraded, false);
    assert.deepEqual(jStats.traces[0].degradedPaths, []);
    assert.equal(jStats.assembleDegraded, 0);
    // 全链路无降级时 /stats 必须如实标记 degraded: false 且累计次数为 0
    assert.equal(jStats.degraded, false);
    assert.equal(jStats.degradedCount, 0);
    assert.deepEqual(jStats.degradedPaths, []);
    assert.equal(jStats.organRecallDegraded, 0);
    assert.equal(jStats.traceLookupDegraded, 0);
    assert.equal(jStats.degradedRequests, 0);

    const jDash = await (await fetch(`${info.url}/api/dashboard`)).json();
    assert.equal(jDash.stats.assembleDegraded, 0);
    assert.equal(jDash.stats.degraded, false);
    assert.equal(jDash.stats.degradedCount, 0);
    assert.deepEqual(jDash.stats.degradedPaths, []);
    assert.equal(jDash.traces[0].degraded, false);
    assert.equal(jDash.recentRequests[0].degraded, false);
  } finally {
    await proxy.stop();
    mockUpstream.close();
    mockMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createGovernorProxy: assemble_request 失败时降级告警，绝不静默回退到独立滚动摘要', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-degraded-'));
  /** @type {Array<any>} */
  const upstreamCalls = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push({ body, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  const mockMemory = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not implemented' }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockMemory.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const memPort = /** @type {any} */ (mockMemory.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: tmpDir,
  });
  const info = await proxy.start();

  try {
    const r = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'deg-1' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: makeLongConversation(20) }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-cg-assemble'), 'degraded');
    assert.match(decodeURIComponent(String(r.headers.get('x-cg-assemble-reason'))), /HTTP 500/);
    assert.equal(r.headers.get('x-cg-has-summary'), '0');

    // 降级后仍按原窗口逻辑转发，但绝不注入任何滚动摘要
    const sentJson = JSON.stringify(upstreamCalls[upstreamCalls.length - 1].body.messages);
    assert.doesNotMatch(sentJson, /滚动摘要/);
    const st = proxy.store.get('deg-1');
    assert.equal(st.rollingSummary, '');
    assert.equal(st.summarizedCount, 0);

    // 客户端带 Expect: 100-continue（如 PowerShell / .NET）时不得导致转发 502，且该逐跳头不得透传给上游
    const expectPayload = JSON.stringify({ model: 'deepseek-chat', messages: makeLongConversation(20) });
    const expectStatus = await new Promise((resolve, reject) => {
      const req2 = http.request(
        {
          host: '127.0.0.1',
          port: Number(new URL(info.url).port),
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(expectPayload),
            'x-cg-session': 'deg-1',
            expect: '100-continue',
          },
        },
        (res2) => {
          res2.resume();
          res2.on('end', () => resolve(res2.statusCode));
        },
      );
      req2.on('continue', () => req2.end(expectPayload));
      req2.on('error', reject);
      req2.flushHeaders();
    });
    assert.equal(expectStatus, 200);
    assert.equal(upstreamCalls[upstreamCalls.length - 1].headers.expect, undefined);

    const jStats = await (await fetch(`${info.url}/stats`)).json();
    assert.equal(jStats.assembleCalls, 2);
    assert.equal(jStats.assembleDegraded, 2);
    assert.equal(jStats.assembleOk, 0);
    assert.equal(jStats.summariesTriggered, 0);
    // 降级记录显式标记 degraded: true，便于联合验收识别 assemble_request 是否真的走通
    assert.equal(jStats.traces[0].assembleStatus, 'degraded');
    assert.equal(jStats.traces[0].degraded, true);
    assert.equal(jStats.traces[1].degraded, true);
    assert.deepEqual(jStats.traces[0].degradedPaths, ['assemble', 'organ-recall']);
    // 累计降级次数：2 次 assemble 降级 + 2 次 organ 召回降级，绝不静默
    assert.equal(jStats.organRecalls, 2);
    assert.equal(jStats.organRecallDegraded, 2);
    assert.equal(jStats.degradedRequests, 2);
    assert.equal(jStats.degraded, true);
    assert.equal(jStats.degradedCount, 4);
    assert.deepEqual(jStats.degradedPaths, ['assemble', 'organ-recall']);

    const jDash = await (await fetch(`${info.url}/api/dashboard`)).json();
    assert.equal(jDash.stats.assembleDegraded, 2);
    assert.equal(jDash.stats.degraded, true);
    assert.equal(jDash.stats.degradedCount, 4);
    assert.deepEqual(jDash.stats.degradedPaths, ['assemble', 'organ-recall']);
    assert.equal(jDash.traces[0].degraded, true);
    assert.equal(jDash.recentRequests[0].degraded, true);
  } finally {
    await proxy.stop();
    mockUpstream.close();
    mockMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createGovernorProxy: organ 召回失败与审计 trace 缺失一律显式标记 degraded 并累计次数，真实净值负值不被截断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-degrade-paths-'));

  const mockUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  const mockMemory = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          trace_id: 'tr-miss-1',
          stable_prefix: { content: '【稳定前缀】项目约束：零依赖。' },
          mutable_suffix: { content: '【可变后缀】本轮临时上下文。' },
          cache_breakpoint_at: 2,
          decisions: [],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/organ/recall') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'recall down' }));
      return;
    }
    // 审计 trace 查不到 → 降级回退本地估算
    res.writeHead(404).end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockMemory.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const memPort = /** @type {any} */ (mockMemory.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: tmpDir,
  });
  const info = await proxy.start();

  try {
    // 短窗口：assemble 注入前缀与后缀后编排后 token 高于原始 → 本地估算净值必须为负
    const shortMsgs = [
      { role: 'system', content: '固定前缀' },
      { role: 'user', content: '请给一句结论' },
    ];
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-cg-session': 'deg-paths' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: shortMsgs }),
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-cg-assemble'), 'ok');
      assert.equal(r.headers.get('x-cg-saved-source'), 'local-estimate');
      assert.ok(Number(r.headers.get('x-cg-saved-tokens')) < 0, '真实净值负值不得被截断');
    }

    const jStats = await (await fetch(`${info.url}/stats`)).json();
    assert.equal(jStats.ok, true);
    assert.equal(jStats.degraded, true);
    assert.equal(jStats.degradedCount, 4);
    assert.deepEqual(jStats.degradedPaths, ['organ-recall', 'trace-lookup']);
    assert.equal(jStats.assembleCalls, 2);
    assert.equal(jStats.assembleOk, 2);
    assert.equal(jStats.assembleDegraded, 0);
    assert.equal(jStats.organRecalls, 2);
    assert.equal(jStats.organRecallDegraded, 2);
    assert.equal(jStats.traceLookups, 2);
    assert.equal(jStats.traceHits, 0);
    assert.equal(jStats.traceLookupDegraded, 2);
    assert.equal(jStats.degradedRequests, 2);
    assert.equal(jStats.traces[0].degraded, true);
    assert.deepEqual(jStats.traces[0].degradedPaths, ['organ-recall', 'trace-lookup']);
    assert.equal(jStats.traces[0].savedSource, 'local-estimate');
    // 真实净值累计：两次负值相加仍是负值，绝不截断为 0
    assert.ok(jStats.totalSavedTokens < 0, `累计净值必须保持负值，实际=${jStats.totalSavedTokens}`);
    assert.ok(jStats.avgSavedPct < 0);
    assert.equal(jStats.totalLocalSavedTokens, jStats.totalSavedTokens);

    const jDash = await (await fetch(`${info.url}/api/dashboard`)).json();
    assert.equal(jDash.stats.degraded, true);
    assert.equal(jDash.stats.degradedCount, 4);
    assert.deepEqual(jDash.stats.degradedPaths, ['organ-recall', 'trace-lookup']);
    assert.equal(jDash.stats.degradedRequests, 2);
    assert.equal(jDash.stats.totalSavedTokens, jStats.totalSavedTokens);
    assert.equal(jDash.recentRequests[0].degraded, true);
    assert.deepEqual(jDash.recentRequests[0].degradedPaths, ['organ-recall', 'trace-lookup']);
    assert.equal(jDash.traces[0].degraded, true);
    assert.deepEqual(jDash.traces[0].degradedPaths, ['organ-recall', 'trace-lookup']);
  } finally {
    await proxy.stop();
    mockUpstream.close();
    mockMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createGovernorProxy: 短对话走紧凑预算且不叠加冗余召回，长对话保持正常预算，真实负值净节省不被截断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-compact-'));
  /** @type {Array<any>} */
  const upstreamCalls = [];
  /** @type {Array<any>} */
  const assembleBodies = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  const mockMemory = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
        assembleBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            trace_id: 'tr-compact-1',
            stable_prefix: { content: '【稳定前缀】项目约束：零依赖。' },
            mutable_suffix: { content: '【可变后缀】本轮临时上下文。' },
            cache_breakpoint_at: 2,
            decisions: [],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/organ/recall') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            items: [{ id: 'n900', salience: 2, text: '项目约束：memory-core 只做基础核心，外设独立解耦。' }],
          }),
        );
        return;
      }
      // 审计 trace 查不到 → 回退本地估算，真实净值（含负值）不被截断
      res.writeHead(404).end();
    });
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockMemory.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const memPort = /** @type {any} */ (mockMemory.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: tmpDir,
  });
  const info = await proxy.start();

  try {
    // 1) 极短对话：紧凑预算 + 不再叠加冗余召回块
    const shortMsgs = [
      { role: 'system', content: '固定前缀' },
      { role: 'user', content: '请给一句结论' },
    ];
    const rShort = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'cmp-1' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: shortMsgs }),
    });
    assert.equal(rShort.status, 200);
    assert.equal(rShort.headers.get('x-cg-assemble'), 'ok');
    assert.equal(rShort.headers.get('x-cg-trace-id'), 'tr-compact-1');
    // 真实净值负值不得被截断
    assert.ok(Number(rShort.headers.get('x-cg-saved-tokens')) < 0, '短对话真实负值净节省不得被截断');
    // 紧凑预算已真实传给 assemble_request
    assert.equal(assembleBodies[0].fidelity_budget, 'essence');
    // 不重复叠加冗余召回块
    const sentShort = JSON.stringify(upstreamCalls[upstreamCalls.length - 1].messages);
    assert.doesNotMatch(sentShort, /长期记忆（来自 memory-core）/);
    assert.equal(rShort.headers.get('x-cg-memory-hits'), '0');

    // 2) 长对话：保持原有 balanced 预算与召回注入行为
    const rLong = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'cmp-1' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: makeLongConversation(20) }),
    });
    assert.equal(rLong.status, 200);
    assert.equal(assembleBodies[1].fidelity_budget, 'balanced');
    const sentLong = JSON.stringify(upstreamCalls[upstreamCalls.length - 1].messages);
    assert.match(sentLong, /长期记忆（来自 memory-core）/);
    assert.equal(rLong.headers.get('x-cg-memory-hits'), '1');

    // 3) 看板如实暴露本轮预算决策
    const jDash = await (await fetch(`${info.url}/api/dashboard`)).json();
    assert.equal(jDash.recentRequests[0].compactBudget, false);
    assert.equal(jDash.recentRequests[0].fidelityBudget, 'balanced');
    assert.equal(jDash.recentRequests[1].compactBudget, true);
    assert.equal(jDash.recentRequests[1].fidelityBudget, 'essence');
  } finally {
    await proxy.stop();
    mockUpstream.close();
    mockMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createGovernorProxy: organ-recall 降级明细记录准确 latencyMs / status / reason（HTTP 500 与超时），原有 degraded 口径不变', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-recall-detail-'));

  const mockUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  const mockMemory = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          trace_id: 'tr-detail-1',
          stable_prefix: { content: '【稳定前缀】项目约束：零依赖。' },
          mutable_suffix: { content: '' },
          cache_breakpoint_at: 1,
          decisions: [],
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/v1/organ/audit/traces/tr-detail-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, trace: { traceId: 'tr-detail-1', savedTokens: -64 } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/organ/recall') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'recall down' }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockMemory.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;
  const memPort = /** @type {any} */ (mockMemory.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: tmpDir,
  });
  const info = await proxy.start();

  // 超时实例：recall 走注入的 fetchFn，抛出与 AbortSignal.timeout 相同的 TimeoutError
  const timeoutFetch = async (url, init) => {
    if (String(url).includes('/api/v1/organ/recall')) {
      await new Promise((r) => setTimeout(r, 25));
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    return fetch(url, init);
  };
  const proxyTimeout = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    organUrl: `http://127.0.0.1:${memPort}`,
    assembleUrl: `http://127.0.0.1:${memPort}/api/v1/organ/assemble_request`,
    keepTurns: 4,
    maxRecentTokens: 2000,
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cg-recall-timeout-')),
    fetchFn: /** @type {any} */ (timeoutFetch),
  });
  const infoTimeout = await proxyTimeout.start();

  /** @type {string[]} */
  const stderrChunks = [];
  const originalStderrWrite = process.stderr.write;

  try {
    process.stderr.write = /** @type {any} */ ((chunk, ...rest) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    // 1) HTTP 500 降级
    const r = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'detail-1' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: makeLongConversation(6) }),
    });
    assert.equal(r.status, 200);

    const jStats = await (await fetch(`${info.url}/stats`)).json();
    const detail = jStats.degradations[0];
    assert.equal(detail.path, 'organ-recall');
    assert.equal(detail.sessionId, 'detail-1');
    assert.equal(detail.status, 500);
    assert.match(detail.reason, /HTTP 500/);
    assert.equal(typeof detail.latencyMs, 'number');
    assert.ok(detail.latencyMs >= 0, `latencyMs 必须为非负实测值，实际=${detail.latencyMs}`);
    // 原有降级口径完全不变
    assert.equal(jStats.degraded, true);
    assert.equal(jStats.degradedCount, 1);
    assert.deepEqual(jStats.degradedPaths, ['organ-recall']);
    assert.equal(jStats.organRecalls, 1);
    assert.equal(jStats.organRecallDegraded, 1);
    assert.equal(jStats.degradedRequests, 1);
    assert.deepEqual(jStats.traces[0].degradedPaths, ['organ-recall']);

    const jDash = await (await fetch(`${info.url}/api/dashboard`)).json();
    assert.equal(jDash.degradations[0].path, 'organ-recall');
    assert.equal(jDash.degradations[0].status, 500);
    assert.match(jDash.degradations[0].reason, /HTTP 500/);
    assert.equal(typeof jDash.degradations[0].latencyMs, 'number');
    assert.deepEqual(jDash.stats.degradedPaths, ['organ-recall']);

    // stderr 显式日志同样带 status / latencyMs / reason
    const recallLog = stderrChunks.find((c) => c.includes('organ recall 降级'));
    assert.ok(recallLog, 'stderr 必须显式打印 organ recall 降级日志');
    assert.match(recallLog, /status=500/);
    assert.match(recallLog, /latencyMs=\d+/);
    assert.match(recallLog, /HTTP 500/);

    // 2) 超时降级
    const rTimeout = await fetch(`${infoTimeout.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cg-session': 'detail-timeout' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: makeLongConversation(6) }),
    });
    assert.equal(rTimeout.status, 200);

    const jStatsTimeout = await (await fetch(`${infoTimeout.url}/stats`)).json();
    const timeoutDetail = jStatsTimeout.degradations[0];
    assert.equal(timeoutDetail.path, 'organ-recall');
    assert.equal(timeoutDetail.status, 'TimeoutError');
    assert.match(timeoutDetail.reason, /超时/);
    assert.equal(typeof timeoutDetail.latencyMs, 'number');
    assert.ok(timeoutDetail.latencyMs >= 0);
    assert.equal(jStatsTimeout.degraded, true);
    assert.equal(jStatsTimeout.degradedCount, 1);
    assert.deepEqual(jStatsTimeout.degradedPaths, ['organ-recall']);
    assert.equal(jStatsTimeout.organRecallDegraded, 1);
  } finally {
    process.stderr.write = originalStderrWrite;
    await proxy.stop();
    await proxyTimeout.stop();
    mockUpstream.close();
    mockMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pruner: 剥离 ANSI、折叠连续重复行、识别关键报错行并压缩超长日志', () => {
  const ansi = '\u001b[31mError: boom\u001b[0m\n\u001b[32mok\u001b[0m';
  assert.equal(stripAnsiCodes(ansi), 'Error: boom\nok');

  const repeated = ['start', ...Array(5).fill('same line'), 'end'].join('\n');
  const folded = collapseRepeatedLines(repeated);
  assert.match(folded, /\[重复 5 行已折叠\]/);
  assert.equal((folded.match(/same line/g) || []).length, 1);

  assert.deepEqual(
    extractErrorLines('a\nError: x\nFAIL suite\nException y\nAssertionError z\n✖ test\nb'),
    ['Error: x', 'FAIL suite', 'Exception y', 'AssertionError z', '✖ test'],
  );

  const longLog = ['boot', ...Array(40).fill('noise'), 'Error: critical', ...Array(300).fill('tail')].join('\n');
  const res = compressLongOutput(longLog, { maxChars: 320 });
  assert.ok(res.text.length < longLog.length, '压缩后必须显著变短');
  assert.match(res.text, /Error: critical/);
  assert.match(res.text, /已折叠/);
});

test('pruner: 窗口内完全相同的历史 tool 内容折叠为覆盖标记，最新一条保留原文', () => {
  const msgs = [
    { role: 'tool', tool_call_id: 'a', content: 'same output' },
    { role: 'assistant', content: 'x' },
    { role: 'tool', tool_call_id: 'b', content: 'same output' },
    { role: 'tool', tool_call_id: 'c', content: 'other' },
  ];
  const { messages, folded } = foldDuplicateToolContents(msgs);
  assert.equal(folded, 1);
  assert.equal(messages[0].content, '[同内容已由后续工具调用覆盖]');
  assert.equal(messages[2].content, 'same output');
  assert.equal(messages[3].content, 'other');
});

test('governMessages: 自动剥离 tool 输出 ANSI、折叠连续重复行与重复工具内容', () => {
  const repeated = ['line', ...Array(4).fill('dup'), 'line2'].join('\n');
  const ansi = '\u001b[31mError: boom\u001b[0m';
  const input = [
    { role: 'system', content: '固定前缀' },
    { role: 'user', content: '第一轮运行' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: repeated },
    { role: 'user', content: '第二轮再运行' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: repeated },
    { role: 'user', content: '第三轮看报错' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: ansi },
    { role: 'user', content: '总结' },
  ];
  const res = governMessages(input, { keepTurns: 10, maxRecentTokens: 100000, maxTotalTokens: 32000 });
  const tools = res.messages.filter((m) => m?.role === 'tool');
  assert.equal(tools.length, 3);
  assert.equal(tools[0].content, '[同内容已由后续工具调用覆盖]');
  assert.match(tools[1].content, /\[重复 4 行已折叠\]/);
  assert.equal(tools[2].content, 'Error: boom');
  assert.ok(res.dedupedTools >= 1);
  assert.ok(res.sanitizedTools >= 1);
});

function makeToolHeavyConversation(turns) {
  const msgs = [
    { role: 'system', content: '固定系统前缀：保持简洁与准确。' },
  ];
  for (let i = 1; i <= turns; i += 1) {
    msgs.push({ role: 'user', content: `第 ${i} 轮：跑测试并检查日志 ${i}` });
    msgs.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: 'run_tests', arguments: `{"turn":${i}}` } }],
    });
    msgs.push({
      role: 'tool',
      tool_call_id: `call_${i}`,
      content: [
        `LOG turn ${i}`,
        ...Array(80).fill(`noise-${i}`),
        `Error: failure in turn ${i}`,
        ...Array(80).fill(`tail-${i}`),
      ].join('\n'),
    });
    msgs.push({ role: 'assistant', content: `第 ${i} 轮结论` });
  }
  return msgs;
}

test('Task 3: 36K 单轮指令穿过 DSH 元数据、短窗和二次预算，23 个工具完整透传', async (t) => {
  const system = { role: 'system', content: 'Follow the tool contract.'.padEnd(5129, 's') };
  const rows = Array.from({ length: 50 }, (_, seq) =>
    JSON.stringify({ seq, site: ['NORTH', 'SOUTH', 'EAST', 'WEST'][seq % 4], value: (seq * 7 + 3) % 97 }));
  const ending = '\nReturn rowCount, firstValue, lastValue.';
  const task = {
    role: 'user',
    content: ['Use pwsh once to verify synthetic_telemetry.jsonl against these 50 rows:', ...rows]
      .join('\n').padEnd(123257 - ending.length, 'x') + ending,
  };
  const messages = [
    system, task,
    { role: 'user', content: '<system-reminder>Current runtime context: local</system-reminder>' },
    { role: 'user', content: 'Time sampled while preparing turn 1, step 1: 2026-12-18T08:40:00+08:00' },
  ];
  const tools = Array.from({ length: 23 }, (_, i) => ({
    type: 'function',
    function: {
      name: i === 0 ? 'pwsh' : 'tool_' + i,
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  }));
  assert.equal(estimateMessagesTokens(messages), 36004);
  const original = structuredClone({ messages, tools });
  for (const options of [
    { keepTurns: 1, maxTotalTokens: 50000 },
    { maxRecentTokens: 50000, maxTotalTokens: 32000 },
    { maxTotalTokens: 32000 },
  ]) {
    const result = governMessages(messages, options);
    assert.ok(result.messages.includes(task));
    assert.ok(!result.dropped.includes(task));
    assert.deepEqual(result.messages.slice(0, 2), original.messages.slice(0, 2));
    assert.equal(result.budgetSatisfied, options.maxTotalTokens === 50000);
  }

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-task3-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let forwarded;
  const mock = http.createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/assemble_request')) {
      res.end(JSON.stringify({
        ok: true, trace_id: 'offline', cache_breakpoint_at: 1, decisions: [],
        stable_prefix: { content: 'P'.repeat(1725) }, mutable_suffix: { content: 'local' },
      }));
    } else if (req.url.endsWith('/chat/completions')) {
      forwarded = JSON.parse(raw);
      res.end(JSON.stringify({ choices: [] }));
    } else {
      res.end(JSON.stringify({ ok: true, items: [], trace: { savedTokens: 0 } }));
    }
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mock.close(resolve)));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const proxy = createGovernorProxy({
    port: 0, stateDir, upstream: base + '/v1', organUrl: base,
    assembleUrl: base + '/api/v1/organ/assemble_request', maxTotalTokens: 32000,
  });
  const { url } = await proxy.start();
  t.after(() => proxy.stop());
  const response = await fetch(url + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'offline', messages, tools }),
  });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cg-assemble'), 'ok');
  assert.equal(response.headers.get('x-cg-budget-level'), 'required-overflow');
  assert.equal(response.headers.get('x-cg-budget-satisfied'), '0');
  assert.deepEqual(forwarded.messages.slice(1, 3), original.messages.slice(0, 2));
  assert.deepEqual(forwarded.tools, original.tools);
});

test('硬预算超限保留系统约束、真实多段输入、并行未闭合调用及待消费结果', () => {
  const task = { role: 'user', content: [{ type: 'text', text: 'Read both files.'.repeat(500) }] };
  const constraint = { role: 'system', content: 'Read only.' };
  const calls = {
    role: 'assistant', content: null,
    tool_calls: ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } })),
  };
  const results = ['a', 'b'].map(id => ({
    role: 'tool', tool_call_id: id, content: 'exact data\n'.repeat(500),
  }));
  for (const count of [0, 1, 2]) {
    const required = [constraint, task, calls, ...results.slice(0, count)];
    const input = [{ role: 'user', content: 'old' }, ...required];
    const result = governMessages(input, { keepTurns: 1, maxTotalTokens: 100 });
    assert.deepEqual(result.messages, required);
    assert.deepEqual(result.dropped, [input[0]]);
    assert.equal(result.budgetSatisfied, false);
  }
  const pending = [calls, results[0], { role: 'user', content: 'Continue.' }];
  assert.deepEqual(governMessages(pending, { maxRecentTokens: 500, maxTotalTokens: 100 }).messages, pending);
});

test('governMessages: maxTotalTokens 硬预算三级兜底永不超限、静态前缀不动、工具链不拆散', () => {
  const input = makeToolHeavyConversation(20);
  const res = governMessages(input, { keepTurns: 10, maxRecentTokens: 6000, maxTotalTokens: 700 });
  assert.ok(
    estimateMessagesTokens(res.messages) <= 700,
    `编排后必须 ≤ 700 tokens，实际=${estimateMessagesTokens(res.messages)}`,
  );
  assert.deepEqual(res.messages[0], input[0], '静态前缀必须字节级不变');
  assert.equal(res.budgetEnforced, true);
  assert.ok(res.budgetLevels.length >= 1, '必须记录触发的降档级别');
  assert.equal(res.budgetSatisfied, true);

  for (let i = 0; i < res.messages.length; i += 1) {
    const m = res.messages[i];
    if (m?.role === 'tool') {
      assert.equal(res.messages[i - 1]?.role, 'assistant', 'tool 前一条必须是 assistant(tool_calls)');
      assert.ok(Array.isArray(res.messages[i - 1].tool_calls));
    }
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      assert.equal(res.messages[i + 1]?.role, 'tool', 'assistant(tool_calls) 后必须紧跟 tool');
    }
  }
});

test('governMessages: 极小硬预算进入 emergency 仍不超限，且超长测试日志优先保留关键报错行', () => {
  const input = makeToolHeavyConversation(6);
  const res = governMessages(input, { keepTurns: 8, maxRecentTokens: 8000, maxTotalTokens: 140 });
  assert.ok(
    estimateMessagesTokens(res.messages) <= 140,
    `emergency 后必须 ≤ 140 tokens，实际=${estimateMessagesTokens(res.messages)}`,
  );
  assert.deepEqual(res.messages[0], input[0], '静态前缀必须字节级不变');
  assert.equal(res.budgetSatisfied, true);

  const toolMsgs = res.messages.filter((m) => m?.role === 'tool');
  if (toolMsgs.length) {
    assert.match(String(toolMsgs[0].content), /Error: failure in turn/);
  }
});

test('createGovernorProxy: 零配置自动会话指纹（auto-12hex）、--max-total-tokens 响应头与硬预算端到端', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-budget-'));
  /** @type {Array<any>} */
  const upstreamBodies = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upPort = /** @type {any} */ (mockUpstream.address()).port;

  const proxy = createGovernorProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    keepTurns: 8,
    maxRecentTokens: 4000,
    maxTotalTokens: 600,
    stateDir: tmpDir,
    enableAssemble: false,
  });
  const info = await proxy.start();

  try {
    const payload = { model: 'deepseek-chat', messages: makeToolHeavyConversation(12) };
    const r1 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r1.status, 200);
    const sid1 = r1.headers.get('x-cg-session');
    assert.match(String(sid1), /^auto-[0-9a-f]{12}$/, `零配置自动会话指纹格式应为 auto-12hex，实际=${sid1}`);
    assert.equal(r1.headers.get('x-cg-max-total-tokens'), '600');
    assert.notEqual(r1.headers.get('x-cg-budget-level'), 'none');
    assert.equal(r1.headers.get('x-cg-budget-satisfied'), '1');

    const sent = upstreamBodies[upstreamBodies.length - 1].messages;
    assert.ok(
      estimateMessagesTokens(sent) <= 600,
      `转发上游的 messages 必须 ≤ 600 tokens，实际=${estimateMessagesTokens(sent)}`,
    );

    // 同内容再次请求：自动指纹稳定命中同一会话
    const r2 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r2.headers.get('x-cg-session'), sid1);

    // 显式 x-memorycore-session 必须优先于自动指纹
    const r3 = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'mem-explicit' },
      body: JSON.stringify(payload),
    });
    assert.equal(r3.headers.get('x-cg-session'), 'mem-explicit');

    const jStats = await (await fetch(`${info.url}/stats`)).json();
    assert.equal(jStats.ok, true);
    assert.equal(jStats.requests, 3);
    assert.ok(jStats.totalGovernedTokens <= 600 * 3, '累计编排后 token 必须受硬预算约束');
  } finally {
    await proxy.stop();
    mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
