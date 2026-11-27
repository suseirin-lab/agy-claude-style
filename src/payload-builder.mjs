import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const vendor = '../vendor/agy-claude-style/';
const runtimeFiles = [
  'crab-assets.js', 'mascot-core.js', 'ripple-core.js', 'perf-assets.js',
  'i18n-locales.js', 'i18n-core.js', 'usage-core.js', 'effort-core.js', 'ui-runtime.js',
];

const cleanup = `
  for (const face of window.__agFontFaces ?? []) document.fonts.delete(face);
  delete window.__agFontFaces;
  delete window.__agFontLoading;
  delete window.__agFontLoaded;

  for (const name of ['__agFileOpener', '__agQuotaRings', '__agClaudeStyle', '__agCsI18n']) {
    try { window[name]?.destroy?.(); } catch {}
    delete window[name];
  }
  if (Array.isArray(window.__agCsCleanups)) {
    for (const fn of window.__agCsCleanups.splice(0).reverse()) {
      try { fn(); } catch {}
    }
  }
  for (const name of [
    '__agCsCleanups', '__agCsOverrideConfig', '__agCsUiMain', '__agCsCrabAssets',
    '__agCsMascotCore', '__agCsRippleCore', '__agCsPerfAssets', '__agCsLocales',
    '__agCsI18nCore', '__agCsUsageCore', '__agCsEffortCore', '__agStudioSession',
  ]) delete window[name];

  const selectors = [
    '#ag-cs-base-style', '#ag-cc-theme-style', '#ag-claude-style-css',
    '#ag-token-hud-style', '#ag-cs-settings-sec', '#ag-file-opener-style',
    '#ag-qr-style', '#ag-qr-gfont', '.ag-qr-slot', '.ag-qr-dock', '.ag-qr-popover',
    '.ag-file-actions', '.ag-cs-home-panel-seat', '.ag-cs-ripple-host',
    '.ag-cs-ripple-canvas', '.ag-cs-crab', '.ag-cs-inline-stats', '.ag-cs-context-ring',
    '.ag-cs-ctx-popover', '.ag-cs-effort-popover', '.ag-cs-perf-backdrop',
    '.ag-cs-smooth-caret', '.ag-cs-turn-bar', '.ag-cs-hud-top-bar',
    '.ag-cs-hud-bottom-bar', '.ag-cs-hud-rim-progress', '.ag-cs-hud-footer-chip',
  ];
  document.querySelectorAll(selectors.join(', ')).forEach((node) => node.remove());
  document.querySelectorAll('[data-ag-file-enhanced]').forEach((node) => {
    node.removeAttribute('data-ag-file-enhanced');
  });
  const html = document.documentElement;
  for (const attr of html?.getAttributeNames() ?? []) {
    if (attr.startsWith('data-ag-cs-')) html.removeAttribute(attr);
  }
`;

function loadStudioFonts(baseUrl, token) {
  if (window.__agFontLoaded || window.__agFontLoading) return;
  const loading = (async () => {
    const response = await fetch(baseUrl + '/fonts/anthropic-serif.ttf?token=' + encodeURIComponent(token));
    if (!response.ok) throw new Error(`Font request failed (${response.status})`);
    const buf = await response.arrayBuffer();
    const faces = await Promise.all(['Anthropic Serif Web', 'Anthropic Serif Web Text'].map(
      (family) => new FontFace(family, buf, { weight: '100 900', style: 'normal' }).load(),
    ));
    if (window.__agFontLoading !== loading) return;
    window.__agFontFaces = [];
    for (const face of faces) {
      document.fonts.add(face);
      window.__agFontFaces.push(face);
    }
    window.__agFontLoaded = true;
  })();
  window.__agFontLoading = loading;
  return loading.catch((error) => {
    if (window.__agFontLoading === loading) console.warn('Studio could not load Anthropic Serif:', error);
  }).finally(() => {
    if (window.__agFontLoading === loading) delete window.__agFontLoading;
  });
}

export function studioSessionId(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** Return ordered { id, script } entries. Run them inside the bundle's browser IIFE. */
export function buildStudioSegments({ baseUrl, token }) {
  const config = JSON.parse(read(vendor + 'config.json'));
  const style = (id, path) => ({
    id,
    script: `putStyle(${JSON.stringify(id)}, ${JSON.stringify(read(path))});`,
  });

  return [
    style('ag-cs-base-style', vendor + 'style.css'),
    style('ag-cc-theme-style', './theme/claude-codex-theme.css'),
    { id: 'studio-config', script: `const config = ${JSON.stringify(config)};` },
    ...runtimeFiles.map((name) => ({ id: name, script: read(vendor + name) })),
    {
      id: 'studio-runtime',
      script: `window.__agCsUiMain({ ...config, codeHash: 'agy-claude-codex-studio' });`,
    },
    { id: 'quota-rings.js', script: read('../vendor/quota-rings.js') },
    {
      id: 'file-link-enhancer.js',
      script: read('./file-link-enhancer.js') +
        `\nwindow.__agFileOpener.mount(${JSON.stringify({ baseUrl, token })});`,
    },
    ...(baseUrl && token ? [{
      id: 'studio-fonts',
      script: `(${loadStudioFonts})(${JSON.stringify(baseUrl)}, ${JSON.stringify(token)});`,
    }] : []),
  ];
}

/** Return an executable browser IIFE string. Re-evaluation in the same session is a no-op. */
export function buildStudioBundle({ baseUrl, token }) {
  const session = JSON.stringify(studioSessionId(token));
  const steps = buildStudioSegments({ baseUrl, token });
  return `(() => {
    if (!document.documentElement || !document.body) return 'loading';
    const session = ${session};
    if (window.__agStudioRestored === session) return 'restored';
    if (window.__agStudioSession === session
        && window.__agClaudeStyle && window.__agQuotaRings && window.__agFileOpener
        && document.getElementById('ag-cs-base-style') && document.getElementById('ag-cc-theme-style')) {
      return 'ready';
    }

    const clearStudio = () => { ${cleanup} };
    clearStudio();
    const module = undefined; // Select the browser exports of the vendored UMD modules.
    function putStyle(id, css) {
      const style = document.createElement('style');
      style.id = id;
      style.textContent = css;
      (document.head ?? document.documentElement).append(style);
    }
    try {
      ${steps.map(({ id, script }) => `\n// ${id}\n${script}\n`).join('\n')}
      window.__agStudioSession = session;
      return 'installed';
    } catch (error) {
      clearStudio();
      throw error;
    }
  })()`;
}

/** Return an executable browser IIFE string that removes the current Studio installation. */
export function buildTeardownScript() {
  return `(() => {
    if (window.__agStudioSession) window.__agStudioRestored = window.__agStudioSession;
    ${cleanup}
    return 'restored';
  })()`;
}
