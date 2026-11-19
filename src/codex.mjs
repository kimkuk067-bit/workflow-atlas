import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

export function codexExecutable() {
  if (process.env.CODEX_BIN) {
    return process.env.CODEX_BIN;
  }

  const installed = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');

  return process.platform === 'win32' && fs.existsSync(installed) ? installed : 'codex';
}

export class Codex extends EventEmitter {
  constructor(executable = codexExecutable(), args = ['app-server', '--listen', 'stdio://']) {
    super();
    this.executable = executable;
    this.args = args;
    this.pending = new Map();
    this.sequence = 0;
    this.child = null;
    this.starting = null;
    this.diagnostics = '';
  }

  async start() {
    if (this.starting) {
      return this.starting;
    }

    this.starting = this.initialize().catch(error => {
      this.close();

      throw error;
    });

    return this.starting;
  }

  async initialize() {
    // Inherit the user's Codex login, MCP, plugins and skills without copying credentials.
    const env = { ...process.env };
    // This standalone process has no desktop package identity. Keep permission settings;
    // only remove the desktop-only launch routing flag inherited from a development tool.
    delete env.CODEX_WINDOWS_REGISTERED_CORE;
    this.child = spawn(this.executable, this.args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });


    const child = this.child;

    const fail = error => {
      if (this.child === child) {
        this.fail(error);
      }
    };

    this.child.on('error', fail);
    this.child.on('exit', (code, signal) => fail(new Error(`Codex 종료 (${code ?? signal})`)));
    this.child.stderr.on('data', chunk => { this.diagnostics = (this.diagnostics + chunk).slice(-8000); });
    this.child.stdin.on('error', fail);

    const lines = readline.createInterface({ input: this.child.stdout });

    lines.on('line', line => {
      let message;

      try {
        message = JSON.parse(line);
      } catch {
        return;
      }

      if (message.method && Object.hasOwn(message, 'id')) {
        this.emit('request', message);
      } else if (message.method) {
        this.emit('notification', message);
      } else {
        const pending = this.pending.get(message.id);

        if (!pending) {
          return;
        }

        clearTimeout(pending.timeout);
        this.pending.delete(message.id);

        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          pending.resolve(message.result);
        }
      }
    });

    const result = await this.request('initialize', {
      clientInfo: { name: 'agent_room_codex_local', title: 'Agent Room Codex', version: '0.2.0' },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });

    this.send({ method: 'initialized', params: {} });

    return result;
  }

  send(message) {
    if (!this.child || this.child.stdin.destroyed) {
      throw new Error('Codex 연결이 종료되었습니다. 연결 확인을 다시 눌러 주세요.');
    }

    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params = {}, timeoutMs = 60_000) {
    const id = ++this.sequence;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex 응답 시간 초과: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timeout });

      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  respond(id, result) {
    this.send({ id, result });
  }

  rejectRequest(id, message) {
    this.send({ id, error: { code: -32601, message } });
  }

  fail(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }

    this.pending.clear();
    this.starting = null;
    this.emit('disconnected', error);
  }

  close() {
    this.fail(new Error('Codex 연결을 종료했습니다.'));

    const child = this.child;
    this.child = null;
    this.starting = null;

    if (child) {
      child.stdin.end();
      child.kill();
    }
  }
}
