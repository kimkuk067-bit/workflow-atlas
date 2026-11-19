import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Codex } from './src/codex.mjs';
import { Room } from './src/room.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function createServer(root = HERE, codex = new Codex()) {
  const room = new Room(codex, root);
  await room.init();

  const token = crypto.randomBytes(32).toString('hex');
  const workspaceReal = await fs.realpath(room.workspace);
  const previews = new Map();
  const publicFiles = new Map([['/', 'index.html'], ['/app.js', 'app.js'], ['/style.css', 'style.css']]);
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

  function send(res, status, body, type = 'application/json', preview = false) {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': preview
        ? "sandbox allow-scripts allow-forms; default-src http: https: data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'"
        : "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;

    for await (const chunk of req) {
      size += chunk.length;

      if (size > 12_000_000) {
        throw new Error('요청 크기는 12 MB 이하여야 합니다.');
      }

      chunks.push(chunk);
    }

    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');

    if (!body || Object.getPrototypeOf(body) !== Object.prototype) {
      throw new Error('잘못된 요청 형식');
    }

    return body;
  }

  async function safeFile(name) {
    const resolved = path.resolve(room.workspace, name);
    const real = await fs.realpath(resolved);
    const relative = path.relative(workspaceReal, real);

    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
      throw new Error('작업 폴더 밖 파일은 열 수 없습니다.');
    }

    return real;
  }

  async function listFiles(directory = room.workspace, depth = 0, result = []) {
    const entries = await fs.readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
      if (result.length >= 500) {
        break;
      }

      if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const filename = path.join(directory, entry.name);

      if (entry.isDirectory() && depth < 4) {
        await listFiles(filename, depth + 1, result);
      } else if (entry.isFile()) {
        result.push(path.relative(room.workspace, filename).replaceAll('\\', '/'));
      }
    }

    return result;
  }

  const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

    if (!origins.has('http://' + req.headers.host) || (req.headers.origin && !origins.has(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
      return send(res, 403, { error: '허용되지 않은 출처' });
    }

    try {
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { app: 'agent-room-codex', version: '0.2.0' });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/preview/')) {
        const preview = previews.get(url.pathname);

        if (!preview || Date.now() > preview.expires) {
          return send(res, 404, '미리보기가 만료되었습니다.', 'text/plain');
        }

        return send(res, 200, preview.content, 'text/html; charset=utf-8', true);
      }

      if (req.method === 'GET' && publicFiles.has(url.pathname)) {
        const name = publicFiles.get(url.pathname);
        let content = await fs.readFile(path.join(HERE, 'web', name), 'utf8');

        if (name === 'index.html') {
          content = content.replace('ROOM_TOKEN', token);
        }

        return send(res, 200, content, mime[path.extname(name)]);
      }

      if (req.headers['x-room-token'] !== token) {
        return send(res, 401, { error: '화면을 새로고침해 다시 연결하세요.' });
      }

      if (req.method === 'GET') {
        switch (url.pathname) {
          case '/api/state':
            return send(res, 200, { run: room.run, inventory: room.inventory, workspace: room.workspace, queue: room.queueState(), queueError: room.queueError, workflows: room.state.workflows });

          case '/api/workflows':
            return send(res, 200, room.state.workflows);

          case '/api/history':
            return send(res, 200, await room.history());

          case '/api/run':
            return send(res, 200, await room.load(url.searchParams.get('id')));

          case '/api/files':
            return send(res, 200, await listFiles());

          case '/api/file': {
            const filename = await safeFile(url.searchParams.get('path') || '');
            const stat = await fs.stat(filename);

            if (!stat.isFile() || stat.size > 8_000_000) {
              throw new Error('미리보기·다운로드는 8 MB 이하의 파일을 지원합니다.');
            }

            const content = await fs.readFile(filename);

            return send(res, 200, content, 'application/octet-stream');
          }
        }
      }

      if (req.method === 'POST') {
        const body = await readBody(req);

        switch (url.pathname) {
          case '/api/connect':
            return send(res, 200, await room.connect());

          case '/api/integrations':
            return send(res, 200, await room.integrations());

          case '/api/start':
            return send(res, 202, await room.start(body));

          case '/api/workflows':
            return send(res, 200, await room.saveWorkflow(body));

          case '/api/queue':
            await room.pause(body.paused);

            return send(res, 200, room.queueState());

          case '/api/resume':
            return send(res, 202, await room.resume(body.id));

          case '/api/cancel':
            await room.cancel(body.id);

            return send(res, 200, { ok: true });

          case '/api/stop':
            await room.stop();

            return send(res, 200, { ok: true });

          case '/api/answer':
            await room.answer(body.id, body);

            return send(res, 200, { ok: true });

          case '/api/upload': {
            const name = String(body.name || '');

            if (!/^[^<>:"/\\|?*\u0000-\u001f]{1,160}$/.test(name) || name.startsWith('.') || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) {
              throw new Error('지원하지 않는 파일 이름');
            }

            const bytes = Buffer.from(String(body.content || ''), 'base64');

            if (bytes.length > 8_000_000) {
              throw new Error('첨부 파일은 8 MB 이하여야 합니다.');
            }

            const relative = 'input-' + crypto.randomBytes(4).toString('hex') + '-' + name;
            await fs.writeFile(path.join(room.workspace, relative), bytes, { flag: 'wx' });

            return send(res, 200, { path: relative });
          }

          case '/api/preview': {
            const filename = await safeFile(String(body.path || ''));

            if (!/\.html?$/i.test(filename) || (await fs.stat(filename)).size > 2_000_000) {
              throw new Error('HTML 미리보기는 2 MB 이하를 지원합니다.');
            }

            if (previews.size >= 20) {
              previews.delete(previews.keys().next().value);
            }

            const previewUrl = '/preview/' + crypto.randomBytes(24).toString('hex');
            previews.set(previewUrl, { content: await fs.readFile(filename), expires: Date.now() + 600_000 });

            return send(res, 200, { url: previewUrl });
          }
        }
      }

      return send(res, 404, { error: '요청을 찾을 수 없습니다.' });
    } catch (error) {
      return send(res, error.code === 'ENOENT' ? 404 : 400, { error: error.message });
    }
  });

  return { server, room, token, close: () => room.close() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createServer(process.env.AGENT_ROOM_ROOT || HERE);
  const port = Number(process.env.PORT) || 8791;
  app.server.listen(port, '127.0.0.1', () => console.log(`Agent Room Codex: http://127.0.0.1:${port}`));
  app.server.on('error', async error => {
    console.error(error.message);
    await app.close();
    process.exitCode = 1;
  });

  let closing = false;

  async function shutdown() {
    if (closing) {
      return;
    }

    closing = true;
    app.server.close();
    await app.close().catch(error => console.error(error.message));
    process.exit();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
