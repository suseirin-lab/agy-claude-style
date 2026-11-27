import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const loopback = '127.0.0.1';
const maxBodyBytes = 64 * 1024;
const guardedExtensions = new Set([
  '.sh', '.command', '.zsh', '.bash', '.app', '.pkg', '.dmg',
  '.workflow', '.scpt', '.applescript', '.exe', '.bat', '.cmd',
]);
const windowsGuardedExtensions = new Set([
  '.msi', '.ps1', '.vbs', '.js', '.jse', '.wsf', '.scr', '.com', '.lnk',
  '.cpl', '.hta', '.msp', '.pif', '.url', '.vb', '.vbe', '.ws', '.wsh', '.msc',
  '.reg', '.sct', '.application', '.appref-ms', '.inf',
]);
const run = promisify(execFile);
const digest = (value) => createHash('sha256').update(value).digest();

function getFontPaths(windows) {
  const filename = 'AnthropicSerifWebText-Multilingual.ttf';
  if (!windows) return ['Library/Fonts', 'Downloads'].map((dir) => posix.join(homedir(), dir, filename));
  const local = process.env.LOCALAPPDATA || win32.join(homedir(), 'AppData', 'Local');
  const system = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return [
    win32.join(local, 'Microsoft', 'Windows', 'Fonts', filename),
    win32.join(system, 'Fonts', filename),
    win32.join(homedir(), 'Downloads', filename),
  ];
}

function resolveTarget(input, windows) {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new TypeError('Expected a local file URL or absolute path');
  }
  const path = /^file:\/\//i.test(input)
    ? fileURLToPath(new URL(input), { windows })
    : input.split(/[?#]/, 1)[0];
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(path) || path.includes('\0')) {
    throw new TypeError('Expected a local file URL or absolute path');
  }
  if (windows && (!/^[a-z]:[\\/]/i.test(path)
    || /[<>:"|?*\x00-\x1f]/.test(path.slice(2))
    || path.slice(3).split(/[\\/]/).some((part) =>
      (part !== '.' && part !== '..' && /[. ]$/.test(part))
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)))) {
    throw new TypeError('Expected a local Windows drive path');
  }
  return paths.resolve(path);
}

function isGuarded(path, realPath, stats, windows) {
  return [path, realPath].some((name) => {
    const extension = (windows ? win32 : posix).extname(name).toLowerCase();
    return guardedExtensions.has(extension) || (windows && windowsGuardedExtensions.has(extension))
      || (!extension && stats.isFile() && (windows || Boolean(stats.mode & 0o111)));
  });
}

async function openWindows(runner, action, target) {
  const system = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const options = { windowsHide: true, windowsVerbatimArguments: true };
  if (action === 'reveal') {
    try {
      await runner(win32.join(system, 'explorer.exe'), ['/select,"' + target + '"'], options);
    } catch (error) {
      // Explorer can return 1 after handing off to the existing desktop process.
      if (error.code !== 1 || !fs.existsSync(target)) throw error;
    }
    return;
  }
  // Delayed expansion keeps path characters out of cmd's command parsing.
  return runner(win32.join(system, 'System32', 'cmd.exe'),
    ['/d', '/s', '/e:on', '/v:on', '/c', '"start "" "!AGY_FILE_OPENER_TARGET!" "'],
    { ...options, env: { ...process.env, AGY_FILE_OPENER_TARGET: target } });
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (size > maxBodyBytes) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
  });
}

export function createFileOpenerServer({
  host = loopback,
  port = Number(process.env.AGY_FILE_OPENER_PORT ?? 0),
  token = process.env.AGY_FILE_OPENER_TOKEN ?? randomBytes(32).toString('hex'),
  runner = run,
  platform = process.platform,
} = {}) {
  if (host !== loopback) throw new TypeError('Host must be 127.0.0.1');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('Port must be an integer between 0 and 65535');
  }
  if (typeof token !== 'string' || !token) throw new TypeError('Token must be a nonempty string');

  const windows = platform === 'win32';
  const fontPaths = getFontPaths(windows);
  const tokenDigest = digest(token);
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-AGY-Token');

    const json = (status, body) => {
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(body));
    };

    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }

    let url;
    try {
      url = new URL(request.url, 'http://127.0.0.1');
    } catch {
      return json(400, { ok: false, error: 'Invalid request URL' });
    }

    const authorization = request.headers.authorization;
    const candidate = authorization === undefined
      ? request.headers['x-agy-token'] ?? url.searchParams.get('token')
      : /^Bearer (\S+)$/i.exec(authorization)?.[1];
    if (typeof candidate !== 'string' || !timingSafeEqual(digest(candidate), tokenDigest)) {
      return json(401, { ok: false, error: 'Unauthorized' });
    }
    if (url.pathname === '/fonts/anthropic-serif.ttf') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET, OPTIONS');
        return json(405, { ok: false, error: 'Method not allowed' });
      }
      for (const path of fontPaths) {
        let font;
        try {
          font = await fs.promises.readFile(path);
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
          return json(500, { ok: false, error: 'Could not read the font' });
        }
        response.writeHead(200, {
          'Content-Type': 'font/ttf',
          'Cache-Control': 'private, max-age=3600',
        });
        return response.end(font);
      }
      return json(404, { ok: false, error: 'Font not found' });
    }
    if (url.pathname !== '/open') return json(404, { ok: false, error: 'Unknown endpoint' });
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST, OPTIONS');
      return json(405, { ok: false, error: 'Method not allowed' });
    }

    let target;
    let mode;
    try {
      const body = await readJson(request);
      target = resolveTarget(body?.path, windows);
      mode = body.mode === undefined ? 'open' : body.mode;
      if (mode !== 'open' && mode !== 'reveal') throw new TypeError('Invalid mode');
    } catch (error) {
      return json(error.status ?? 400, { ok: false, error: error.message });
    }

    if (!fs.existsSync(target)) return json(404, { ok: false, error: 'Path not found' });

    try {
      const realPath = windows ? fs.realpathSync.native(target) : fs.realpathSync(target);
      const stats = fs.statSync(realPath);
      const guarded = isGuarded(target, realPath, stats, windows);
      const action = guarded ? 'reveal' : mode;
      if (windows) await openWindows(runner, action, target);
      else await runner('/usr/bin/open', action === 'reveal' ? ['-R', target] : [target]);
      return json(200, { ok: true, guarded, action, path: target });
    } catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(target)) {
        return json(404, { ok: false, error: 'Path not found' });
      }
      return json(500, { ok: false, error: 'Could not open or reveal the path' });
    }
  });

  return { server, host, port, token };
}

export async function startFileOpenerServer(options) {
  const instance = createFileOpenerServer(options);
  const { server, host, port } = instance;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const actualPort = server.address().port;
  const close = () => new Promise((resolve, reject) => {
    server.close((error) => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    server.closeAllConnections();
  });
  return { ...instance, port: actualPort, baseUrl: `http://${host}:${actualPort}`, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d+$/.test(args[1]))) {
      throw new Error('Usage: node src/file-opener-server.mjs [--port PORT]');
    }
    const { baseUrl, token } = await startFileOpenerServer(
      args.length ? { port: Number(args[1]) } : undefined,
    );
    console.log(JSON.stringify({ baseUrl, token }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
