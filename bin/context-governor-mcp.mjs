#!/usr/bin/env node
// @ts-check
// context-governor / bin/context-governor-mcp.mjs —— 反重力（Antigravity）MCP stdio 启动入口

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStdioMcpServer } from '../src/mcp-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const stateDir = process.env.CG_STATE_DIR || path.join(ROOT, 'state', 'sessions');
const organUrl = process.env.CG_ORGAN_URL || 'http://127.0.0.1:3737';
const proxyUrl = process.env.CG_PROXY_URL || 'http://127.0.0.1:3740';

startStdioMcpServer({ stateDir, organUrl, proxyUrl });
