// test/organ-contract-golden.test.mjs —— context-governor 侧跨仓 Organ 黄金契约

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { fetchAssembledRequest } from '../src/assemble-client.mjs';
import { applyAssembledRequest, countUserTurns } from '../src/window.mjs';

// 此夹具与 memorycore/test/organ-contract-golden.test.mjs 必须保持一致。
const GOLDEN_META = {
  ok: true,
  apiVersion: '1.0',
  fidelityLevels: ['essence', 'balanced', 'verbatim'],
};

const GOLDEN_RESPONSE = {
  apiVersion: '1.0',
  ok: true,
  session_id: 'golden-session',
  fidelity_budget: 'balanced',
  trace_id: 'trace-golden-001',
  cache_breakpoint_at: 1,
  stable_prefix: {
    items: [
      {
        id: 'n-golden-stable',
        kind: 'work',
        text: 'Apollo-9 故障排查固定流程：先检查电源模块',
        stability: 'stable',
      },
    ],
    text: '- [work] Apollo-9 故障排查固定流程：先检查电源模块',
    content: '- [work] Apollo-9 故障排查固定流程：先检查电源模块',
    cache_breakpoint_at: 1,
  },
  mutable_suffix: {
    items: [
      {
        id: 'n-golden-mutable',
        kind: 'work',
        text: 'Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
        stability: 'volatile',
      },
    ],
    text: '- [work] Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
    content: '- [work] Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
    evidence_refs: [
      { sessionId: 'golden-session', rawFile: 'raw/202612/golden-session.jsonl', line: 12 },
    ],
  },
  decisions: [
    { id: 'n-golden-stable', decision: 'include', bucket: 'stable_prefix', reason: 'stable-essence' },
    {
      id: 'n-golden-stable',
      decision: 'exclude',
      bucket: 'mutable_suffix',
      reason: 'already-in-stable-prefix',
    },
    { id: 'n-golden-mutable', decision: 'include', bucket: 'mutable_suffix', reason: 'mutable-recall' },
  ],
};

function makeTempDir(prefix = 'cg-organ-golden-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function startMockOrgan(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      resolve({
        server,
        base: `http://127.0.0.1:${address.port}`,
      });
    });
  });
}

function stopServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections?.();
  });
}

describe('Organ v1 跨仓黄金契约（context-governor 消费端）', () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('解析黄金响应并保持 trace_id、stable_prefix.content 与 1 基断点不变', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    let receivedBody = null;
    const { server, base } = await startMockOrgan(async (req, res) => {
      if (req.method === 'GET' && req.url === '/api/v1/organ/meta') {
        sendJson(res, 200, GOLDEN_META);
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/organ/assemble_request') {
        receivedBody = await readJsonBody(req);
        sendJson(res, 200, GOLDEN_RESPONSE);
        return;
      }
      sendJson(res, 404, { apiVersion: GOLDEN_META.apiVersion, ok: false, error: 'not found' });
    });

    try {
      const metaRes = await fetch(`${base}/api/v1/organ/meta`);
      const meta = await metaRes.json();
      assert.equal(metaRes.status, 200);
      assert.equal(meta.ok, true);
      assert.deepEqual(meta.fidelityLevels, GOLDEN_META.fidelityLevels);

      const messages = [
        { role: 'user', content: '第 1 轮问题' },
        { role: 'assistant', content: '第 1 轮回答' },
        { role: 'user', content: '第 2 轮问题' },
      ];
      const turn = countUserTurns(messages);
      assert.equal(turn, 2);

      const assembled = await fetchAssembledRequest({
        assembleUrl: `${base}/api/v1/organ/assemble_request`,
        sessionId: GOLDEN_RESPONSE.session_id,
        turn,
        fidelityBudget: GOLDEN_RESPONSE.fidelity_budget,
        timeoutMs: 1000,
      });

      assert.deepEqual(receivedBody, {
        session_id: GOLDEN_RESPONSE.session_id,
        turn: 2,
        fidelity_budget: GOLDEN_RESPONSE.fidelity_budget,
      });
      assert.equal(assembled.ok, true);
      assert.equal(assembled.degraded, false);
      assert.equal(assembled.traceId, GOLDEN_RESPONSE.trace_id);
      assert.equal(assembled.raw.trace_id, GOLDEN_RESPONSE.trace_id);
      assert.equal(assembled.stablePrefix, GOLDEN_RESPONSE.stable_prefix.content);
      assert.equal(assembled.mutableSuffix, GOLDEN_RESPONSE.mutable_suffix.content);
      assert.equal(assembled.cacheBreakpointAt, GOLDEN_RESPONSE.cache_breakpoint_at);
      assert.deepEqual(assembled.decisions, [
        'stable-essence',
        'already-in-stable-prefix',
        'mutable-recall',
      ]);

      const applied = applyAssembledRequest(messages, assembled);
      assert.equal(applied.prefixIndex, 0);
      assert.equal(applied.breakpointIndex, GOLDEN_RESPONSE.cache_breakpoint_at - 1);
      assert.equal(applied.messages[0].content, GOLDEN_RESPONSE.stable_prefix.content);
      assert.deepEqual(applied.messages[0].cache_control, { type: 'ephemeral' });
      assert.deepEqual(applied.messages[1], messages[0]);
      assert.equal(applied.messages.at(-1).content, GOLDEN_RESPONSE.mutable_suffix.content);
    } finally {
      await stopServer(server);
    }
  });

  it('缺 trace_id、缺 content、非法断点与 HTTP 错误均安全处理', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const missingTrace = { ...GOLDEN_RESPONSE };
    delete missingTrace.trace_id;
    const missingContent = {
      ...GOLDEN_RESPONSE,
      stable_prefix: {
        ...GOLDEN_RESPONSE.stable_prefix,
        content: undefined,
      },
    };
    const invalidBreakpoint = {
      ...GOLDEN_RESPONSE,
      cache_breakpoint_at: '1',
    };

    const { server, base } = await startMockOrgan(async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 404, { apiVersion: GOLDEN_META.apiVersion, ok: false, error: 'not found' });
        return;
      }
      if (req.url === '/missing-trace') {
        sendJson(res, 200, missingTrace);
        return;
      }
      if (req.url === '/missing-content') {
        sendJson(res, 200, missingContent);
        return;
      }
      if (req.url === '/invalid-breakpoint') {
        sendJson(res, 200, invalidBreakpoint);
        return;
      }
      sendJson(res, 400, {
        apiVersion: GOLDEN_META.apiVersion,
        ok: false,
        error: 'fidelity_budget 非法',
      });
    });

    try {
      const noTrace = await fetchAssembledRequest({
        assembleUrl: `${base}/missing-trace`,
        sessionId: 'golden-session',
        turn: 1,
        timeoutMs: 1000,
      });
      assert.equal(noTrace.ok, false);
      assert.equal(noTrace.degraded, true);
      assert.match(noTrace.reason, /trace_id/);

      const noContent = await fetchAssembledRequest({
        assembleUrl: `${base}/missing-content`,
        sessionId: 'golden-session',
        turn: 1,
        timeoutMs: 1000,
      });
      assert.equal(noContent.ok, false);
      assert.equal(noContent.degraded, true);
      assert.match(noContent.reason, /stable_prefix\.content/);

      const badBreakpoint = await fetchAssembledRequest({
        assembleUrl: `${base}/invalid-breakpoint`,
        sessionId: 'golden-session',
        turn: 1,
        timeoutMs: 1000,
      });
      assert.equal(badBreakpoint.ok, true);
      assert.equal(badBreakpoint.cacheBreakpointAt, null);
      const applied = applyAssembledRequest([{ role: 'user', content: '测试' }], badBreakpoint);
      assert.equal(applied.breakpointIndex, 0);
      assert.deepEqual(applied.messages[0].cache_control, { type: 'ephemeral' });

      const httpError = await fetchAssembledRequest({
        assembleUrl: `${base}/http-error`,
        sessionId: 'golden-session',
        turn: 1,
        timeoutMs: 1000,
      });
      assert.equal(httpError.ok, false);
      assert.equal(httpError.degraded, true);
      assert.match(httpError.reason, /HTTP 400/);
    } finally {
      await stopServer(server);
    }
  });
});
