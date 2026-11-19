import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class Store {
  constructor(directory) {
    this.directory = directory;
    this.filename = path.join(directory, 'workflow-state.json');
    this.lockfile = path.join(directory, 'server.lock');
    this.owner = null;
    this.writes = Promise.resolve();
  }

  async open() {
    await fs.mkdir(this.directory, { recursive: true });

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await fs.open(this.lockfile, 'wx');
        this.owner = { pid: process.pid, token: crypto.randomUUID() };
        await handle.writeFile(JSON.stringify(this.owner));
        await handle.close();

        return;
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }

        const owner = JSON.parse(await fs.readFile(this.lockfile, 'utf8'));

        try {
          process.kill(owner.pid, 0);
        } catch (probe) {
          if (probe.code === 'ESRCH') {
            await fs.unlink(this.lockfile);

            continue;
          }
        }

        throw new Error('이 작업 폴더를 사용하는 Agent Room이 이미 실행 중입니다.');
      }
    }

    throw new Error('작업 폴더 잠금을 얻지 못했습니다.');
  }

  async read() {
    try {
      return JSON.parse(await fs.readFile(this.filename, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null;
      }

      throw new Error('저장된 대기열을 읽을 수 없습니다. 기존 자료를 덮어쓰지 않습니다: ' + error.message);
    }
  }

  write(state) {
    const content = JSON.stringify(state, null, 2);
    this.writes = this.writes.catch(() => {}).then(async () => {
      const temporary = this.filename + '.tmp';
      const handle = await fs.open(temporary, 'w');

      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }

      await fs.rename(temporary, this.filename);
    });

    return this.writes;
  }

  async close() {
    await this.writes;

    if (this.owner) {
      const owner = JSON.parse(await fs.readFile(this.lockfile, 'utf8'));

      if (owner.token === this.owner.token) {
        await fs.unlink(this.lockfile);
      }

      this.owner = null;
    }
  }
}

export function definition(input) {
  const lines = (value, label) => {
    const items = Array.isArray(value) ? value : String(value || '').split(/\r?\n/);
    const result = items.flatMap(item => String(item).trim() ? [String(item).trim()] : []);

    if (result.length > 50 || result.some(item => item.length > 2000)) {
      throw new Error(`${label}는 50개 이하, 항목마다 2,000자 이하로 입력하세요.`);
    }

    return result;
  };

  const maxRetries = Number(input.maxRetries ?? 2);
  const retryDelaySeconds = Number(input.retryDelaySeconds ?? 3);

  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3 || !Number.isInteger(retryDelaySeconds) || retryDelaySeconds < 1 || retryDelaySeconds > 60) {
    throw new Error('재시도는 0~3회, 대기 시간은 1~60초로 설정하세요.');
  }

  return {
    name: String(input.name || '').trim().slice(0, 120),
    procedure: lines(input.procedure, '업무 절차'),
    acceptance: lines(input.acceptance, '완료 조건'),
    maxRetries, retryDelaySeconds, repeatSafe: input.repeatSafe === true,
  };
}

export function identity(input) {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
