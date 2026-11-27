import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startFileOpenerServer } from './file-opener-server.mjs';
import { buildStudioBundle, buildTeardownScript, studioSessionId } from './payload-builder.mjs';

const APP = '/Applications/Antigravity.app';
const windows = process.platform === 'win32';
const DEFAULT_PORT = 9222;
const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const discoveryFiles = (windows
  ? [join(roaming, 'Antigravity'), join(local, 'Antigravity')]
  : [join(homedir(), 'Library', 'Application Support', 'Antigravity')]
).map((directory) => join(directory, 'DevToolsActivePort'));
const run = promisify(execFile);
const help = `Usage: node src/studio-launcher.mjs [--launch | --attach | --restore] [--port=PORT]

  --launch    Attach to Antigravity CDP or start Antigravity with CDP (default).
  --attach    Attach to an existing Antigravity CDP session.
  --restore   Remove Studio from open Antigravity pages and exit.
  --port      Use only this CDP port. Otherwise try 9222 and DevToolsActivePort.
  --help, -h  Show this help.

Requires Node.js 22+. Stop the original AGY Claude Style watcher before starting Studio.
If Antigravity is already open without CDP, quit it normally and retry --launch.`;

function parseArgs(args) {
  let mode;
  let port;
  for (const arg of args) {
    if (['--launch', '--attach', '--restore'].includes(arg) && !mode) {
      mode = arg.slice(2);
    } else if (/^--port=\d+$/.test(arg) && port === undefined) {
      port = Number(arg.slice(7));
      if (port < 1 || port > 65535) throw new Error('CDP port must be between 1 and 65535.');
    } else {
      throw new Error(`Invalid or duplicate argument: ${arg}. See --help.`);
    }
  }
  return { mode: mode ?? 'launch', port };
}

function getPage(target, port) {
  if (target?.type !== 'page') return null;
  try {
    const page = new URL(target.url);
    const socket = new URL(target.webSocketDebuggerUrl);
    if (['http:', 'https:'].includes(page.protocol) && page.hostname === '127.0.0.1' && page.port
      && socket.origin === `ws://127.0.0.1:${port}` && socket.pathname.startsWith('/devtools/page/')
      && !socket.username && !socket.password) {
      return { origin: page.origin, socket: socket.href };
    }
  } catch {}
  return null;
}

async function discover(port, signal) {
  const ports = [port ?? DEFAULT_PORT];
  if (port === undefined) {
    const contents = await Promise.all(discoveryFiles.map((file) => readFile(file, 'utf8').catch(() => '')));
    for (const content of contents) {
      const activePort = Number(content.split('\n', 1)[0]);
      if (Number.isInteger(activePort) && activePort > 0 && activePort <= 65535 && !ports.includes(activePort)) {
        ports.push(activePort);
      }
    }
  }
  const results = await Promise.all(ports.map(async (candidate) => {
    try {
      const base = `http://127.0.0.1:${candidate}`;
      const options = {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
      };
      const [version, response] = await Promise.all([
        fetch(base + '/json/version', options),
        fetch(base + '/json/list', options),
      ]);
      if (!version.ok || !response.ok) return null;
      const product = await version.json();
      if (!/\bAntigravity\//i.test(product?.['User-Agent'] ?? '')) return null;
      const targets = await response.json();
      if (!Array.isArray(targets)) return null;
      return { port: candidate, pages: targets.map((target) => getPage(target, candidate)).filter(Boolean) };
    } catch {
      return null;
    }
  }));
  return results.find((result) => result?.pages.length) ?? results.find(Boolean);
}

function evaluate(page, expressions, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(page.socket);
    const timer = setTimeout(() => finish(new Error('CDP evaluation timed out.')), 5000);
    let step = 0;
    let finished = false;

    function abort() {
      finish(signal.reason);
    }
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (ws.readyState < WebSocket.CLOSING) ws.close();
      if (error) reject(error);
      else resolve(value);
    }
    function send() {
      try {
        ws.send(JSON.stringify({
          id: step + 1,
          method: 'Runtime.evaluate',
          params: {
            expression: `location.origin === ${JSON.stringify(page.origin)} ? (${expressions[step]}) : "navigating"`,
            returnByValue: true,
          },
        }));
      } catch (error) {
        finish(error);
      }
    }

    signal.addEventListener('abort', abort, { once: true });
    ws.addEventListener('open', send);
    ws.addEventListener('close', () => finish(new Error('CDP connection closed.')));
    ws.addEventListener('error', () => finish(new Error('CDP connection failed.')));
    ws.addEventListener('message', ({ data }) => {
      try {
        const message = JSON.parse(data);
        if (message.id !== step + 1) return;
        if (message.error || message.result?.exceptionDetails) {
          finish(new Error(message.error?.message ?? message.result.exceptionDetails.text));
          return;
        }
        const value = message.result?.result?.value;
        if (value === 'inject' && step + 1 < expressions.length) {
          step += 1;
          send();
        } else {
          finish(null, value);
        }
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function launchAntigravity(port, signal) {
  const args = ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`];
  if (process.platform === 'darwin') {
    await run('/usr/bin/open', ['-a', APP, '--args', ...args], { signal });
    return;
  }
  if (!windows) throw new Error('--launch requires macOS or Windows.');
  const override = process.env.AGY_ANTIGRAVITY_EXE;
  const candidates = override ? [override] : [
    join(local, 'Programs', 'Antigravity', 'Antigravity.exe'),
    join(local, 'Programs', 'Google', 'Antigravity', 'Antigravity.exe'),
    join(local, 'Antigravity', 'Antigravity.exe'),
    ...[process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
      .filter(Boolean)
      .flatMap((dir) => [join(dir, 'Antigravity', 'Antigravity.exe'), join(dir, 'Google', 'Antigravity', 'Antigravity.exe')]),
  ];
  for (const candidate of new Set(candidates)) {
    if (!isAbsolute(candidate) || !await access(candidate).then(() => true, () => false)) continue;
    signal.throwIfAborted();
    const child = spawn(candidate, args, { stdio: 'ignore', detached: true, windowsHide: true });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return;
  }
  throw new Error('Antigravity.exe was not found. Install Antigravity or set AGY_ANTIGRAVITY_EXE to its full path.');
}

async function runStudio({ mode, port }, signal) {
  const opener = mode === 'restore' ? null
    : await startFileOpenerServer({ token: randomBytes(32).toString('hex') });
  try {
    let cdp = await discover(port, signal);
    signal.throwIfAborted();
    if (mode === 'launch' && !cdp) {
      await launchAntigravity(port ?? DEFAULT_PORT, signal);
    }

    const deadline = Date.now() + (mode === 'launch' ? 30000 : 3000);
    while (!cdp?.pages.length && Date.now() < deadline) {
      await delay(500, undefined, { signal });
      cdp = await discover(port, signal);
    }
    signal.throwIfAborted();
    if (mode === 'restore' && !cdp?.pages.length && process.env.AGY_STUDIO_UNINSTALL === '1') return;
    if (!cdp?.pages.length) {
      throw new Error('No Antigravity CDP page found. If Antigravity is open without CDP, quit it normally and retry with --launch.');
    }

    if (mode === 'restore') {
      const teardown = buildTeardownScript();
      const results = await Promise.allSettled(cdp.pages.map((page) => evaluate(page, [teardown], signal)));
      const restored = results.filter((result) => result.status === 'fulfilled' && result.value === 'restored').length;
      console.log(`Restored ${restored}/${cdp.pages.length} Antigravity page(s).`);
      if (restored !== cdp.pages.length) throw new Error('Some pages disconnected during restore. Retry --restore.');
      return;
    }

    const bundle = buildStudioBundle(opener);
    const id = JSON.stringify(studioSessionId(opener.token));
    const probe = `window.__agStudioRestored === ${id} ? 'restored'
      : window.__agStudioSession === ${id} && window.__agClaudeStyle && window.__agQuotaRings
        && window.__agFileOpener && document.getElementById('ag-cs-base-style')
        && document.getElementById('ag-cc-theme-style') ? 'ready' : 'inject'`;
    console.log(`Watching Antigravity CDP at 127.0.0.1:${cdp.port}. Press Ctrl+C to stop.`);
    let previousError;
    while (!signal.aborted) {
      const results = await Promise.allSettled((cdp?.pages ?? []).map(
        (page) => evaluate(page, [probe, bundle], signal),
      ));
      if (results.some((entry) => entry.value === 'restored')) {
        console.log('Studio was restored. Stopping the watcher.');
        return;
      }
      const error = results.find((entry) => entry.status === 'rejected')?.reason.message;
      if (error && error !== previousError && !signal.aborted) console.warn(`CDP: ${error}`);
      previousError = error;
      if (results.some((entry) => entry.value === 'installed')) console.log('Studio injected.');
      await delay(1500, undefined, { signal });
      cdp = await discover(port, signal);
    }
  } finally {
    await opener?.close();
  }
}

if (process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h')) {
  console.log(help);
} else {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stopFile = windows && process.env.AGY_STUDIO_STOP_FILE;
  const stopPoll = stopFile && setInterval(() => {
    void access(stopFile).then(stop, () => {});
  }, 250).unref();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ is required.');
    await runStudio(parseArgs(process.argv.slice(2)), controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } finally {
    clearInterval(stopPoll);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
