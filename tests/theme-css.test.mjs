import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const theme = new URL('../src/theme/claude-codex-theme.css', import.meta.url);

function readTheme() {
  return readFileSync(theme, 'utf8');
}

function checkDelimiters(css) {
  const stack = [];
  const closers = { '{': '}', '[': ']', '(': ')' };
  let quote = '';
  let inComment = false;

  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    const pair = css.slice(index, index + 2);
    const location = `at offset ${index}`;

    if (inComment) {
      if (pair === '*/') {
        inComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        // A CRLF escape is a single CSS newline.
        index += css.slice(index + 1, index + 3) === '\r\n' ? 2 : 1;
      } else if (char === quote) {
        quote = '';
      } else {
        assert.doesNotMatch(char, /[\r\n\f]/, `Unescaped newline in a string ${location}`);
      }
      continue;
    }
    if (pair === '/*') {
      inComment = true;
      index += 1;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '\\') {
      assert.ok(index + 1 < css.length, `Incomplete escape ${location}`);
      index += 1;
    } else if (closers[char]) {
      stack.push(closers[char]);
    } else if ('}])'.includes(char)) {
      assert.equal(char, stack.pop(), `Unexpected ${char} ${location}`);
    } else {
      assert.notEqual(pair, '*/', `Unexpected comment terminator ${location}`);
    }
  }

  assert.equal(inComment, false, 'Unclosed CSS comment');
  assert.equal(quote, '', 'Unclosed CSS string');
  assert.deepEqual(stack, [], 'Unclosed CSS delimiters');
}

function themeRules() {
  const css = readTheme().replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, selectors, declarations]) => ({
    selectors: selectors.trim(),
    declarations,
  }));
}

function assertRule(selector, declarations) {
  assert.ok(themeRules().some((rule) =>
    rule.selectors.includes(selector) &&
    declarations.every((declaration) => rule.declarations.includes(declaration))
  ), `Missing rule for ${selector} with ${declarations.join(', ')}`);
}

test('stylesheet exists and contains complete CSS rules', () => {
  const css = readTheme();
  assert.ok(css.trim().length > 0, 'Stylesheet is empty');
  checkDelimiters(css);
  assert.ok(themeRules().length > 0, 'Stylesheet has no CSS rules');
  assert.match(css.replace(/\/\*[\s\S]*?\*\//g, '').trimEnd(), /\}$/, 'Trailing partial rule');
});

test('light and dark palettes define the warm surfaces and heat colors', () => {
  assertRule('[data-ag-cs-palette="claude-desktop"]', [
    '--ag-codex-canvas: #FAF9F5', '--ag-codex-sidebar: #F0EEE6',
    '--ag-codex-selected: #E8E4DA', '--ag-codex-card: #FFFFFF',
    '--ag-codex-composer: #F5F2EA', '--ag-codex-border: #E8E6DC',
    '--ag-codex-card-border: #DDD9CC', '--ag-codex-foreground: #141413',
    '--ag-codex-secondary: #5E5D59', '--ag-codex-muted: #8E8B82',
    '--ag-codex-accent: #D97757', '--ag-codex-accent-hover: #C46343',
    '--ag-codex-heat-empty: #E8E4DA', '--ag-codex-heat-1: #F3CFC2',
    '--ag-codex-heat-2: #E49A80', '--ag-codex-heat-3: #D97757',
    '--ag-codex-heat-5: #B55535',
  ]);
  const darkColors = [
    '--ag-codex-canvas: #262624', '--ag-codex-sidebar: #1F1E1B',
    '--ag-codex-selected: #2E2D29', '--ag-codex-card: #30302E',
    '--ag-codex-composer: #30302E', '--ag-codex-border: #3D3D3A',
    '--ag-codex-card-border: #4A4945', '--ag-codex-prose: #ECE9E0',
    '--ag-codex-secondary: #A8A49B', '--ag-codex-muted: #7E7B73',
    '--ag-codex-accent-hover: #E38A6C', '--ag-codex-heat-empty: #383734',
    '--ag-codex-heat-1: #633C30', '--ag-codex-heat-2: #8F4F3A',
    '--ag-codex-heat-3: #C46748', '--ag-codex-heat-5: #E38566',
  ];
  for (const trigger of ['[data-ag-cs-theme="dark"]', '[data-theme="dark"]', '.theme-dark', '.dark-theme', '.dark']) {
    assertRule(trigger, darkColors);
  }
  assertRule(':not([data-ag-cs-palette])', [
    '--background: var(--ag-codex-canvas)', '--content: var(--ag-codex-canvas)',
    '--shell: var(--ag-codex-canvas)', '--primary: var(--ag-codex-accent)',
    '--ag-cs-accent: var(--primary)', '--ag-cs-heat-empty: var(--ag-codex-heat-empty)',
  ]);
});

test('the interface uses serif and code uses monospace while icon fonts are preserved', () => {
  assertRule('html[data-ag-cs-style]', [
    '--ag-font-serif: "Anthropic Serif Web", "Anthropic Serif Web Text", "AnthropicSerifWebText", "Anthropic Serif", Georgia, "Songti SC", serif;',
    '--ag-font-mono: "JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace;',
  ]);
  for (const selector of ['[data-testid="user-message-bubble"]', '[data-testid="planner-response-text"]']) {
    assertRule(selector, [
      'font-size: 16px', 'line-height: 1.65',
      '-webkit-font-smoothing: antialiased',
    ]);
  }
  assertRule('> body', [
    '--font-sans: var(--ag-font-serif) !important;',
    'font-family: var(--ag-font-serif) !important;',
  ]);
  assert.doesNotMatch(readTheme(), /--ag-font-sans\b/);

  // The wildcard covers UI controls, shell and dashboard elements, and nested prose.
  const serif = 'font-family: var(--ag-font-serif) !important;';
  const mono = 'font-family: var(--ag-font-mono) !important;';
  assertRule('*:not(:where(', [serif]);
  const codeRoots = [
    'pre', 'code', 'kbd', 'samp', '.code-block', '.code-line',
    '.monaco-diff-editor .view-lines', '.monaco-diff-editor .view-line',
    '[data-testid="code-gutter-diff"]',
    '[data-testid="conversation-view"] .font-mono:has([data-testid="code-gutter-diff"])',
  ];
  const codeScope = `:is(${codeRoots.join(', ')})`;
  assert.ok(themeRules().some(({ selectors, declarations }) =>
    selectors.replace(/\s+/g, ' ').includes(`:is(${codeScope}, ${codeScope} *):not(:where(`) &&
    declarations.includes(mono)
  ), 'Missing monospace rule for code roots or descendants');

  for (const { selectors, declarations } of themeRules()) {
    if (!declarations.includes(serif) && !declarations.includes(mono)) continue;
    if (selectors.endsWith('> body')) continue;
    const iconExclusion = selectors.slice(selectors.indexOf(':not(:where('));
    for (const icon of ['svg', '.codicon', '[class*="codicon"]', '.iconfont', '.material-icons', '.fa']) {
      assert.ok(iconExclusion.includes(icon), `Missing font exclusion for ${icon}`);
    }
    assert.ok(iconExclusion.includes(') *,'), 'Missing exclusion for icon descendants');
  }
});

test('conversation rules style the reading column, turns, process rows and code cards', () => {
  assertRule('[data-testid="conversation-view"] [data-testid="autoscroll-viewport"] > div.mx-auto.w-full', [
    'max-width: var(--ag-codex-col-max, 760px)', 'margin-inline: auto',
  ]);
  assertRule('[data-testid="user-message-bubble"]', [
    'background: var(--ag-cs-bubble)', 'border-radius: 14px', 'padding: 10px 15px', 'box-shadow: none',
  ]);
  assertRule('[data-testid="planner-response-text"]', [
    'background: transparent', 'margin-block: 16px', 'border: 0',
  ]);
  for (const selector of ['worked-for-collapsible', 'thinking-collapsible-trigger', 'tool-group-collapsible']) {
    assertRule(selector, ['min-height: 24px', 'line-height: 16px', 'padding: 4px 8px']);
    assertRule(selector, ['background: var(--ag-cs-hover-wash)']);
  }
  for (const selector of ['.code-block', '[data-testid="code-gutter-diff"]']) {
    assertRule(selector, ['border: 1px solid', 'border-radius: 10px', 'background-color: var(--ag-codex-code)']);
  }
  for (const selector of ['div.rounded-t.border-b', '[data-testid="file-diff-accordion-toggle"]']) {
    assertRule(selector, ['background: var(--ag-cs-composer-bg)', 'border-block-end: 1px solid']);
  }
});

test('per-turn badges keep tabular numbers and warm status colors', () => {
  assertRule('.ag-cs-turn-bar', [
    'font-variant-numeric: tabular-nums',
    'background: var(--ag-cs-pill-bg)', 'border: 1px solid var(--ag-cs-border-2)',
  ]);
  for (const selector of ['.ag-cs-tb-idx', '.ag-cs-tb-item.is-think', '.ag-cs-tb-sub']) {
    assertRule(selector, ['color: var(--link)']);
  }
  for (const selector of ['.ag-cs-tb-model', '.ag-cs-tb-item strong']) {
    assertRule(selector, ['color: var(--foreground)']);
  }
  assertRule('.ag-cs-tb-sep', ['color: var(--muted-foreground)']);
  assertRule('.ag-cs-tb-delta', ['color: var(--ag-codex-turn-delta-ink)']);
  assertRule('.ag-cs-tb-delta.is-mid', ['--ag-codex-turn-delta-ink: var(--ag-codex-turn-delta-mid)']);
  assertRule('.ag-cs-tb-delta.is-high', ['--ag-codex-turn-delta-ink: var(--ag-codex-turn-delta-high)']);
});

test('home tiles, heatmap, mascot and effort consume the theme colors', () => {
  assertRule('.ag-cs-home-stat', ['background: var(--ag-cs-tile-bg)']);
  assertRule('.ag-cs-usage-card', ['background: var(--ag-cs-tile-bg)']);
  assertRule('.ag-cs-home-heat-cell', ['background: var(--ag-cs-current-heat, var(--ag-cs-heat-empty))']);
  for (let level = 1; level <= 5; level += 1) {
    assertRule(`[data-level="${level}"]`, [`--ag-cs-current-heat: var(--ag-cs-heat-${level})`]);
  }
  assertRule('.ag-cs-crab .ag-cs-crab-strip::after', ['background-color: var(--ag-cs-data-ink)']);
  assertRule('.ag-cs-effort-popover', ['--ag-cs-effort-ink: var(--ag-cs-accent)']);
});

test('quota rings use Claude colors in both modes', () => {
  const css = readTheme();
  const rings = readFileSync(new URL('../vendor/quota-rings.js', import.meta.url), 'utf8');
  const palette = [
    ['5h', '#C96442', '#D97757'],
    ['weekly', '#B87D3B', '#E0A96D'],
    ['warn', '#C97A16', '#E5A93C'],
    ['danger', '#B84238', '#D96055'],
  ];
  for (const [mode, index] of [['light', 1], ['dark', 2]]) {
    const declarations = css.split(`--ag-codex-scheme: ${mode};`)[1].split('}')[0];
    for (const entry of palette) {
      assert.ok(declarations.includes(`--ag-qr-${entry[0]}: ${entry[index]};`));
      assert.ok(rings.includes(`var(--ag-qr-${entry[0]},`));
      assert.ok(rings.includes(entry[index]));
    }
  }
  assert.match(rings, /arc\.style\.stroke = color/);
  assert.match(rings, /color-mix\(in srgb, var\(--qr-accent\) 18%, transparent\)/);
  assert.doesNotMatch(css + rings, /#(?:1a73e8|8ab4f8|1e8e3e|81c995)\b/i);
});
