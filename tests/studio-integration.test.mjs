import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFileOpenerServer, startFileOpenerServer } from '../src/file-opener-server.mjs';
import { buildStudioBundle, buildStudioSegments, buildTeardownScript } from '../src/payload-builder.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const runtimePath = 'vendor/agy-claude-style/ui-runtime.js';
const options = { baseUrl: 'http://127.0.0.1:12345', token: 'abc' };
const steps = buildStudioSegments(options);
const bundle = buildStudioBundle(options);

test('bundle parses and installs both styles, runtime dependencies, and enhancements in order', () => {
  assert.doesNotThrow(() => new Function(bundle));
  assert.deepEqual(steps.map(({ id }) => id), [
    'ag-cs-base-style', 'ag-cc-theme-style', 'studio-config',
    'crab-assets.js', 'mascot-core.js', 'ripple-core.js', 'perf-assets.js',
    'i18n-locales.js', 'i18n-core.js', 'usage-core.js', 'effort-core.js',
    'ui-runtime.js', 'studio-runtime', 'quota-rings.js', 'file-link-enhancer.js', 'studio-fonts',
  ]);
  const baseOffset = bundle.indexOf('putStyle("ag-cs-base-style"');
  assert.ok(baseOffset >= 0 && baseOffset < bundle.indexOf('putStyle("ag-cc-theme-style"'));
  assert.ok(steps[0].script.includes(JSON.stringify(read('vendor/agy-claude-style/style.css'))));
  assert.ok(steps[1].script.includes(JSON.stringify(read('src/theme/claude-codex-theme.css'))));
  assert.ok(bundle.includes(read('vendor/quota-rings.js')));
  assert.ok(bundle.includes(read('src/file-link-enhancer.js')));
  assert.ok(bundle.includes(`window.__agFileOpener.mount(${JSON.stringify(options)})`));
});

test('bundle loads both Anthropic fonts once and teardown removes them, including during loading', async () => {
  const fontStep = steps.at(-1);
  assert.ok(bundle.includes(fontStep.script));
  assert.ok(!buildStudioSegments({ token: options.token }).some(({ id }) => id === fontStep.id));
  const load = new Function('window', 'document', 'fetch', 'FontFace',
    `return ${fontStep.script}`);
  const teardown = new Function('window', 'document', `return ${buildTeardownScript()}`);
  const window = {};
  const document = { fonts: new Set(), querySelectorAll: () => [] };
  const buffer = new ArrayBuffer(4);
  const requests = [];
  const fetch = (url) => {
    const request = Promise.withResolvers();
    requests.push({ url, ...request });
    return request.promise;
  };
  class FontFace {
    constructor(family, source, descriptors) {
      this.family = family;
      assert.equal(source, buffer);
      assert.deepEqual(descriptors, { weight: '100 900', style: 'normal' });
    }
    async load() {
      return this;
    }
  }
  const response = { ok: true, arrayBuffer: async () => buffer };
  const start = () => load(window, document, fetch, FontFace);
  const pending = start();
  start();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:12345/fonts/anthropic-serif.ttf?token=abc');
  requests[0].resolve(response);
  await pending;
  assert.deepEqual([...document.fonts].map(({ family }) => family),
    ['Anthropic Serif Web', 'Anthropic Serif Web Text']);
  assert.equal(window.__agFontLoaded, true);
  start();
  assert.equal(requests.length, 1);
  teardown(window, document);
  assert.equal(document.fonts.size, 0);
  assert.deepEqual(window, {});

  const inFlight = start();
  teardown(window, document);
  requests[1].resolve(response);
  await inFlight;
  assert.equal(document.fonts.size, 0);
  assert.deepEqual(window, {});
});

test('config, runtime fallback, and palette selector default to the requested Studio features', () => {
  const config = JSON.parse(read('vendor/agy-claude-style/config.json'));
  const injected = new Function(`${steps[2].script}\nreturn config;`)();
  assert.deepEqual(injected, config);
  const runtime = read(runtimePath);
  const defaults = new Function(`return ${runtime.match(/const DEFAULT_CONFIG = (\{[^}]+\})/)[1]}`)();
  const expected = {
    palette: 'claude-desktop', language: 'zh-CN', homeLayout: 'studio',
    homeRipple: true, mascot: 'crab', turnBadges: true, inlineStats: true,
    effortSliderStyle: 'claude', sidebarRestyle: true,
  };
  assert.deepEqual(defaults, expected);
  for (const [key, value] of Object.entries(expected)) assert.equal(config[key], value, key);
  assert.match(runtime, /new Set\(\['claude-desktop', 'obsidian', 'claude', 'host'\]\)/);
  assert.match(runtime, /PALETTES\.has\(cfg\.palette\) \? cfg\.palette : DEFAULT_CONFIG\.palette/);
  assert.match(runtime, /\['claude-desktop', ui\.optClaudeDesktop/);
  const locales = read('vendor/agy-claude-style/i18n-locales.js');
  assert.ok(locales.includes('Claude 桌面端（暖色）') && locales.includes('Claude Desktop (Warm)'));
});

test('teardown calls component destroy hooks and is safe to repeat', () => {
  const script = buildTeardownScript();
  const teardown = new Function('window', 'document', `return ${script}`);
  const destroyed = [];
  const components = ['__agFileOpener', '__agQuotaRings', '__agClaudeStyle', '__agCsI18n'];
  const window = Object.fromEntries(components.map((key) => [key, { destroy: () => destroyed.push(key) }]));
  window.__agStudioSession = 'session';
  const nodes = new Set(['#ag-cs-base-style', '#ag-cc-theme-style', '#ag-file-opener-style', '#ag-qr-style',
    '.ag-cs-crab', '.ag-cs-home-panel-seat', '.ag-cs-ripple-host', '.ag-cs-turn-bar']);
  const attributes = new Set(['data-ag-cs-style', 'data-ag-cs-palette', 'data-host']);
  const document = {
    querySelectorAll: (selector) => selector.split(', ').filter((id) => nodes.has(id))
      .map((id) => ({ remove: () => nodes.delete(id) })),
    documentElement: { getAttributeNames: () => [...attributes], removeAttribute: (attr) => attributes.delete(attr) },
  };
  assert.equal(teardown(window, document), 'restored');
  assert.equal(teardown(window, document), 'restored');
  assert.deepEqual(destroyed, components);
  assert.deepEqual(window, { __agStudioRestored: 'session' });
  assert.equal(nodes.size, 0);
  assert.deepEqual([...attributes], ['data-host']);
});

test('Studio sends a Bearer token to the loopback file opener', async (t) => {
  const calls = [];
  const opener = await startFileOpenerServer({ port: 0, token: options.token, runner: (...args) => calls.push(args) });
  t.after(opener.close);
  assert.throws(() => createFileOpenerServer({ host: '0.0.0.0' }), /127\.0\.0\.1/);
  const endpoint = new URL('/open', opener.baseUrl);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: fileURLToPath(import.meta.url), mode: 'reveal' }),
  });
  assert.equal(response.status, 200);
  if (process.platform === 'win32') {
    assert.match(calls[0][0], /\\explorer\.exe$/i);
    assert.deepEqual(calls[0][1], ['/select,"' + fileURLToPath(import.meta.url) + '"']);
  } else {
    assert.equal(calls[0][0], '/usr/bin/open');
    assert.equal(calls[0][1][0], '-R');
  }
});

test('launcher help exits successfully and documents the three modes', () => {
  const output = execFileSync(process.execPath, ['src/studio-launcher.mjs', '--help'], {
    cwd: root, encoding: 'utf8',
  });
  for (const flag of ['--launch', '--attach', '--restore']) assert.ok(output.includes(flag), flag);
});

test('workspace JavaScript passes node --check', () => {
  const files = ['vendor/quota-rings.js'];
  for (const directory of ['src', 'tests', 'vendor/agy-claude-style']) {
    for (const name of readdirSync(new URL(directory + '/', root))) {
      if (/\.m?js$/.test(name)) files.push(`${directory}/${name}`);
    }
  }
  for (const file of files) {
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', file], { cwd: root }), file);
  }
});

test('keeps the quota popover unclipped and scrolls the model drawer', () => {
  const css = read('vendor/quota-rings.js');
  const popover = css.match(/\.\$\{POPOVER_CLASS\}\s*\{([^}]+)\}/)?.[1];
  const drawer = css.match(/\.\$\{POPOVER_CLASS\} \.ag-qr-drawer-inner\s*\{([^}]+)\}/)?.[1];
  assert.ok(popover);
  assert.match(popover, /\boverflow:\s*visible\s*;/);
  assert.doesNotMatch(popover, /\boverflow:\s*(?:auto|hidden)\b/);
  assert.ok(drawer);
  assert.match(drawer, /\bmax-height:\s*min\(260px, calc\(100vh - 220px\)\)\s*;/);
  assert.match(drawer, /\boverflow-y:\s*auto\s*;/);
});
