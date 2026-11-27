import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startFileOpenerServer } from '../src/file-opener-server.mjs';

test('loopback file opener', async (t) => {
  const token = 'test-token';
  const fixturePath = (name) => posix.join('/virtual-agy-test-fixtures', name);
  const document = fixturePath('带 空格的文件#1.txt');
  const fixtureModes = new Map([
    [document, 0o644],
    [fixturePath('script.SH'), 0o644],
    [fixturePath('script.command'), 0o644],
    [fixturePath('App.app'), 0o755],
    [fixturePath('launch'), 0o755],
    [fixturePath('alias.txt'), 0o644],
  ]);
  const alias = fixturePath('alias.txt');
  const script = fixturePath('script.SH');
  t.mock.method(fs, 'existsSync', (path) => fixtureModes.has(path));
  t.mock.method(fs, 'realpathSync', (path) => path === alias ? script : path);
  t.mock.method(fs, 'statSync', (path) => ({
    isFile: () => !path.endsWith('.app'),
    mode: fixtureModes.get(path),
  }));

  const calls = [];
  const { server, baseUrl } = await startFileOpenerServer({
    token,
    port: 0,
    platform: 'darwin',
    runner: async (command, args) => calls.push([command, args]),
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  function post(body, { header = token, query = '' } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (header !== null) headers['X-AGY-Token'] = header;
    return fetch(`${baseUrl}/open${query}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function expectSuccess(response, body, args) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, ...body });
    assert.deepEqual(calls.splice(0), [['/usr/bin/open', args]]);
  }

  const documentUrl = pathToFileURL(document, { windows: false }).href;

  await t.test('handles CORS preflight without a token', async () => {
    const response = await fetch(`${baseUrl}/open`, { method: 'OPTIONS' });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    const allowedHeaders = response.headers.get('access-control-allow-headers').toLowerCase().split(/,\s*/);
    for (const header of ['content-type', 'authorization', 'x-agy-token']) {
      assert.ok(allowedHeaders.includes(header), header);
    }
  });

  await t.test('rejects missing or invalid credentials', async () => {
    for (const header of [null, 'wrong-token']) {
      const response = await post({ path: documentUrl }, { header });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).ok, false);
      assert.deepEqual(calls, []);
    }
  });

  await t.test('returns 404 when the target does not exist', async () => {
    const response = await post({ path: fixturePath('missing.txt') });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).ok, false);
    assert.deepEqual(calls, []);
  });

  await t.test('opens an encoded Chinese file URL with a line range and query', async () => {
    const path = documentUrl.replace('file:///', 'file://localhost/');
    await expectSuccess(await post({ path: `${path}?view=editor#L10-L20` }),
      { guarded: false, action: 'open', path: document }, [document]);
  });

  await t.test('reveals a regular file and accepts a query token', async () => {
    await expectSuccess(await post({ path: documentUrl, mode: 'reveal' }, {
      header: null, query: `?token=${encodeURIComponent(token)}`,
    }), { guarded: false, action: 'reveal', path: document }, ['-R', document]);
  });

  for (const name of ['script.SH', 'script.command', 'App.app', 'launch', 'alias.txt']) {
    await t.test(`reveals guarded target ${name} even in open mode`, async () => {
      const path = fixturePath(name);
      await expectSuccess(await post({ path, mode: 'open' }),
        { guarded: true, action: 'reveal', path }, ['-R', path]);
    });
  }
});

test('serves the local font only to authenticated GET requests', async (t) => {
  const token = 'font-test-token';
  const { baseUrl, close } = await startFileOpenerServer({ port: 0, token, platform: 'darwin' });
  t.after(close);
  const paths = ['Library/Fonts', 'Downloads'].map(
    (dir) => posix.join(homedir(), dir, 'AnthropicSerifWebText-Multilingual.ttf'),
  );
  const font = Buffer.from([0, 1, 0, 0]);
  const available = new Set(paths);
  const readFile = t.mock.method(fs.promises, 'readFile', async (path) => {
    if (available.has(path)) return font;
    throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
  });
  const endpoint = `${baseUrl}/fonts/anthropic-serif.ttf`;
  const authorizedUrl = `${endpoint}?token=${encodeURIComponent(token)}`;

  for (const url of [endpoint, `${endpoint}?token=wrong`]) {
    const response = await fetch(url);
    assert.equal(response.status, 401);
    await response.body.cancel();
  }
  assert.equal(readFile.mock.callCount(), 0);

  async function expectFont(response) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'font/ttf');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()).subarray(0, 4), font);
  }

  await expectFont(await fetch(authorizedUrl));
  assert.deepEqual(readFile.mock.calls.map(({ arguments: args }) => args[0]), [paths[0]]);
  available.delete(paths[0]);
  await expectFont(await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` } }));
  assert.deepEqual(readFile.mock.calls.slice(1).map(({ arguments: args }) => args[0]), paths);
  available.clear();
  assert.equal((await fetch(endpoint, { headers: { 'X-AGY-Token': token } })).status, 404);
  assert.equal((await fetch(authorizedUrl, { method: 'POST' })).status, 405);
});

test('enhances Antigravity file mentions and restores native clicks on destroy', async () => {
  class Element extends EventTarget {
    nodeType = 1;
    attributes = new Map();
    children = [];

    constructor(tag) {
      super();
      this.tag = tag;
    }

    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    get nextSibling() {
      return this.parentElement.children[this.parentElement.children.indexOf(this) + 1];
    }

    append(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }

    after(child) {
      child.remove();
      child.parentElement = this.parentElement;
      this.parentElement.children.splice(this.parentElement.children.indexOf(this) + 1, 0, child);
    }

    remove() {
      if (!this.parentElement) return;
      this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = undefined;
    }

    matches(selectors) {
      return selectors.split(', ').some((selector) => {
        const [, tag, className, name, operator, value, insensitive] =
          /^([\w-]*)(?:\.([\w-]+))?(?:\[([\w-]+)(\^?=)?"?([^"\] ]*)"? ?(i)?\])?$/.exec(selector);
        if (tag && tag !== this.tag) return false;
        if (className && !this.className?.split(' ').includes(className)) return false;
        if (!name) return true;
        const actual = this.getAttribute(name);
        if (operator === '^=') return (insensitive ? actual?.toLowerCase() : actual)?.startsWith(value);
        return operator ? actual === value : actual !== null;
      });
    }

    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector);
    }

    querySelectorAll(selector) {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  }

  // Dispatch along the fixture tree in the same capture/target order as a browser.
  const captureListeners = new Map();
  const addListener = Element.prototype.addEventListener;
  const removeListener = Element.prototype.removeEventListener;
  Element.prototype.addEventListener = function (type, listener, options) {
    if (options === true) captureListeners.set(this, listener);
    else addListener.call(this, type, listener, options);
  };
  Element.prototype.removeEventListener = function (type, listener, options) {
    if (options === true && captureListeners.get(this) === listener) captureListeners.delete(this);
    else removeListener.call(this, type, listener, options);
  };
  function click(target) {
    const path = [];
    for (let node = target; node; node = node.parentElement) path.unshift(node);
    const calls = [];
    const event = {
      button: 0, target,
      preventDefault: () => calls.push('preventDefault'),
      stopPropagation: () => calls.push('stopPropagation'),
      stopImmediatePropagation: () => calls.push('stopImmediatePropagation'),
    };
    for (const node of path) {
      captureListeners.get(node)?.(event);
      if (calls.includes('stopPropagation')) return calls;
    }
    for (const node of path.reverse()) node.dispatchEvent(new Event('click', { cancelable: true }));
    return calls;
  }

  const document = new Element('document');
  document.documentElement = document.append(new Element('html'));
  document.head = document.documentElement.append(new Element('head'));
  document.createElement = (tag) => new Element(tag);
  const response = document.documentElement.append(new Element('div'));
  response.setAttribute('data-testid', 'conversation-view');
  const url = 'file:///Users/example/file.log';
  const rangedUrl = `${url}#L10-L20`;
  let nativeClicks = 0;
  function mention(uri) {
    const wrapper = response.append(new Element('bdi'));
    wrapper.className = 'context-scope-mention';
    wrapper.setAttribute('data-quotable-inline', 'true');
    const button = wrapper.append(new Element('button'));
    button.setAttribute('data-uri', uri);
    button.addEventListener('click', () => nativeClicks++);
    const label = button.append(new Element('span'));
    return { wrapper, button, label };
  }
  const plain = mention(url);
  const ranged = mention(rangedUrl);
  const nested = plain.label.append(new Element('span'));
  nested.setAttribute('data-uri', url);
  const requests = [];
  const fetch = async (endpoint, { method, body }) => {
    requests.push([endpoint.pathname, method, JSON.parse(body)]);
    return { ok: true, json: async () => ({ guarded: true, action: 'reveal' }) };
  };
  const window = {};
  let disconnected = false;
  runInNewContext(fs.readFileSync(new URL('../src/file-link-enhancer.js', import.meta.url), 'utf8'), {
    window, document, fetch, URL, AbortController, console, Node: { ELEMENT_NODE: 1 },
    MutationObserver: class {
      observe() {}
      disconnect() { disconnected = true; }
    },
  });
  window.__agFileOpener.mount({ baseUrl: 'http://127.0.0.1:4400', token: 'test-token' });
  const marker = 'data-ag-file-enhanced';
  const plainActions = plain.wrapper.nextSibling;
  const rangedActions = ranged.wrapper.nextSibling;
  assert.equal(plain.button.getAttribute(marker), '1');
  assert.equal(ranged.button.getAttribute(marker), '1');
  assert.equal(nested.getAttribute(marker), null);
  assert.equal(plain.wrapper.children.length, 1);
  assert.deepEqual(plainActions.children.map((button) => button.textContent), ['📂']);
  assert.deepEqual(rangedActions.children.map((button) => button.textContent), ['↗', '📂']);

  assert.deepEqual(click(plain.label), ['preventDefault', 'stopPropagation', 'stopImmediatePropagation']);
  assert.equal(nativeClicks, 0);
  assert.deepEqual(click(ranged.label), []);
  assert.equal(nativeClicks, 1);
  for (const button of [...plainActions.children, ...rangedActions.children]) click(button);
  assert.deepEqual(requests, [
    ['/open', 'POST', { path: url, mode: 'open' }],
    ['/open', 'POST', { path: url, mode: 'reveal' }],
    ['/open', 'POST', { path: rangedUrl, mode: 'open' }],
    ['/open', 'POST', { path: rangedUrl, mode: 'reveal' }],
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(plainActions.title, /Revealed in Finder/);
  assert.match(rangedActions.children[0].title, /Revealed in Finder/);

  window.__agFileOpener.destroy();
  assert.ok(disconnected);
  assert.equal(captureListeners.size, 0);
  assert.equal(document.head.children.length, 0);
  assert.deepEqual(response.children, [plain.wrapper, ranged.wrapper]);
  assert.equal(plain.button.getAttribute(marker), null);
  assert.equal(ranged.button.getAttribute(marker), null);
  assert.deepEqual(click(plain.label), []);
  assert.equal(nativeClicks, 2);
  click(plainActions.children[0]);
  assert.equal(requests.length, 4);
});

test('Windows file opener decodes drive paths and reveals executable files', async (t) => {
  const token = 'windows-test-token';
  const document = 'C:\\Users\\Example\\带 空格 & %TEMP% !文件#1.txt';
  const calls = [];
  t.mock.method(fs, 'existsSync', () => true);
  t.mock.method(fs.realpathSync, 'native', (path) =>
    path.endsWith('alias.txt') ? 'C:\\Temp\\installer.MSI' : path);
  t.mock.method(fs, 'statSync', () => ({ isFile: () => true, mode: 0o666 }));
  const { baseUrl, close } = await startFileOpenerServer({
    platform: 'win32',
    port: 0,
    token,
    runner: async (...args) => {
      calls.push(args);
      if (win32.basename(args[0]) === 'explorer.exe') {
        throw Object.assign(new Error('Explorer delegated to the desktop'), { code: 1 });
      }
    },
  });
  t.after(close);

  function post(path, mode) {
    return fetch(baseUrl + '/open', {
      method: 'POST',
      headers: { 'X-AGY-Token': token },
      body: JSON.stringify({ path, mode }),
    });
  }

  const url = pathToFileURL(document, { windows: true }).href + '?view=editor#L10-L20';
  const opened = await post(url);
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { ok: true, guarded: false, action: 'open', path: document });
  const [command, args, options] = calls.shift();
  assert.equal(win32.basename(command), 'cmd.exe');
  assert.deepEqual(args, ['/d', '/s', '/e:on', '/v:on', '/c', '"start "" "!AGY_FILE_OPENER_TARGET!" "']);
  assert.equal(options.env.AGY_FILE_OPENER_TARGET, document);
  assert.equal(options.windowsVerbatimArguments, true);
  assert.equal(options.windowsHide, true);

  for (const extension of ['EXE', 'msi', 'ps1', 'vbs', 'js', 'jse', 'wsf', 'scr', 'com', 'lnk', 'bat', 'cmd']) {
    const path = 'C:\\Temp\\test.' + extension;
    const response = await post(path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, guarded: true, action: 'reveal', path });
    const [explorer, explorerArgs] = calls.shift();
    assert.equal(win32.basename(explorer), 'explorer.exe');
    assert.deepEqual(explorerArgs, ['/select,"' + path + '"']);
  }

  for (const [path, mode, guarded] of [
    ['C:\\Temp\\alias.txt', 'open', true],
    [document, 'reveal', false],
  ]) {
    const response = await post(path === document ? url : path, mode);
    assert.deepEqual(await response.json(), { ok: true, guarded, action: 'reveal', path });
    assert.deepEqual(calls.shift()[1], ['/select,"' + path + '"']);
  }

  for (const path of ['file://server/share/file.txt', 'C:\\Temp\\run.exe. ', 'C:\\Temp\\note.txt:run.exe',
    'file:///C:/Temp/bad%22.txt', 'C:\\Temp\\NUL.txt', 'C:relative.txt']) {
    const response = await post(path);
    assert.equal(response.status, 400, path);
    await response.body.cancel();
  }
  assert.deepEqual(calls, []);
});

test('Windows font lookup checks user fonts, system fonts and Downloads in order', async (t) => {
  const filename = 'AnthropicSerifWebText-Multilingual.ttf';
  const paths = [
    win32.join(process.env.LOCALAPPDATA || win32.join(homedir(), 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts', filename),
    win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'Fonts', filename),
    win32.join(homedir(), 'Downloads', filename),
  ];
  const font = Buffer.from([0, 1, 0, 0]);
  const read = t.mock.method(fs.promises, 'readFile', async (path) => {
    if (path === paths[2]) return font;
    throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
  });
  const { baseUrl, close } = await startFileOpenerServer({ platform: 'win32', port: 0, token: 'font-token' });
  t.after(close);
  const response = await fetch(baseUrl + '/fonts/anthropic-serif.ttf', {
    headers: { 'X-AGY-Token': 'font-token' },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), font);
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args[0]), paths);
});
