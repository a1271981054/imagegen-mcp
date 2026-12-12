/**
 * MCP over stdio.
 *
 * Small and dependency-free on purpose: the server has to keep working on a
 * laptop with no package installs, behind whatever proxy is running.
 */

import { sleep } from './cdp.js';

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

export class McpServer {
  constructor({ name, version, tools }) {
    this.name = name;
    this.version = version;
    this.tools = tools;
    this.buffer = '';
    this.inflight = new Set();
  }

  /** Send one JSON-RPC message. Tool results travel as content blocks. */
  send(message) {
    const payload = JSON.stringify(message);
    process.stdout.write(`${payload}\n`);
  }

  reply(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  fail(id, code, message, data) {
    this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
  }

  start() {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) this.handleLine(line);
      }
    });
    process.stdin.on('end', () => {
      Promise.allSettled([...this.inflight]).then(() => process.exit(0));
    });
    // stdout is the protocol channel; logs must never land there.
    console.error(`[imagegen-mcp] ready (${this.tools.length} tools)`);
  }

  async handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.fail(null, -32700, 'Parse error');
    }
    if (Array.isArray(msg)) {
      for (const m of msg) await this.handleMessage(m);
      return;
    }
    await this.handleMessage(msg);
  }

  async handleMessage(msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      switch (method) {
        case 'initialize': {
          const clientVer = params?.protocolVersion;
          return this.reply(id, {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(clientVer) ? clientVer : PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: this.name, version: this.version },
            instructions:
              '生成图片前先调用 image_status 检查登录状态；即梦未登录可调用 image_login 返回二维码截图，Gemini / ChatGPT 需使用同一 Chrome profile 登录。',
          });
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return;
        case 'ping':
          return this.reply(id, {});
        case 'logging/setLevel':
          return this.reply(id, {});
        case 'tools/list':
          return this.reply(id, { tools: this.tools.map((t) => t.spec) });
        case 'tools/call': {
          const tool = this.tools.find((t) => t.spec.name === params?.name);
          if (!tool) return this.fail(id, -32602, `Unknown tool: ${params?.name}`);
          const job = this.runTool(tool, params?.arguments || {});
          this.inflight.add(job);
          try {
            const result = await job;
            return this.reply(id, result);
          } finally {
            this.inflight.delete(job);
          }
        }
        case 'resources/list':
          return this.reply(id, { resources: [] });
        case 'resources/templates/list':
          return this.reply(id, { resourceTemplates: [] });
        case 'prompts/list':
          return this.reply(id, { prompts: [] });
        default:
          if (isNotification) return;
          return this.fail(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (isNotification) return;
      return this.fail(id, -32603, String(err?.message || err));
    }
  }

  async runTool(tool, args) {
    try {
      const out = await tool.run(args);
      return {
        content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }],
        isError: false,
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error: ${err?.message || err}` }],
        isError: true,
      };
    }
  }
}

/** Text result helper: a one-line summary plus structured detail. */
export function textResult(summary, detail) {
  return detail ? `${summary}\n\n${JSON.stringify(detail, null, 2)}` : summary;
}

export { sleep };
