(function (root) {
  'use strict';

  const STYLE_ID = 'ag-qr-style';
  const GFONT_LINK_ID = 'ag-qr-gfont';
  const GFONT_URL =
    'https://fonts.googleapis.com/css2?family=Google+Sans:wght@400;500;600;700&family=Google+Sans+Flex:opsz,wght@6..144,300..800&display=swap';
  const DOCK_CLASS = 'ag-qr-dock';
  const POPOVER_CLASS = 'ag-qr-popover';
  const SLOT_CLASS = 'ag-qr-slot';
  const MIN_SIDEBAR_WIDTH = 64;
  const STORAGE_PINNED_POOL_KEY = 'ag_qr_pinned_pool';
  const POLL_MS = 30000;
  const QUOTA_TTL_MS = 25000;
  const MODEL_WATCH_MS = 600;

  if (root.__agQuotaRings && typeof root.__agQuotaRings.destroy === 'function') {
    try {
      root.__agQuotaRings.destroy();
    } catch {}
    delete root.__agQuotaRings;
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function toEpochSeconds(ts) {
    if (!ts) return 0;
    if (typeof ts === 'number') return ts > 1e12 ? ts / 1000 : ts;
    if (typeof ts === 'string') {
      const ms = Date.parse(ts);
      return Number.isFinite(ms) ? ms / 1000 : 0;
    }
    if (typeof ts === 'object') {
      const s = Number(ts.seconds ?? ts.sec ?? 0);
      if (Number.isFinite(s) && s > 0) return s;
    }
    return 0;
  }

  function formatReset(bucket) {
    if (!bucket) return '—';
    if (bucket.resetIn) return bucket.resetIn;
    const sec = Number(bucket.resetSeconds || 0);
    if (!sec) return '—';
    const diff = Math.max(0, sec - Math.floor(Date.now() / 1000));
    if (diff <= 0) return '即将重置';
    const d = Math.floor(diff / 86400);
    const h = Math.floor((diff % 86400) / 3600);
    const m = Math.floor((diff % 3600) / 60);
    if (d > 0) return `${d}天${h}小时后重置`;
    if (h > 0) return `${h}小时${m}分后重置`;
    return `${Math.max(1, m)}分钟后重置`;
  }

  function cleanModelDisplayName(rawName) {
    const s = String(rawName || '').trim();
    if (!s) return 'Token 额度';
    return s
      .replace(/\s*\((?:Quota|Pool|Models?|Default)\)\s*/gi, '')
      .replace(/\s+(?:Quota|Pool)\b/gi, '')
      .trim();
  }

  // ── Standalone Quota Provider (works with or without AGY Claude Style) ────
  const standaloneState = {
    svc: null,
    store: null,
    cachedQuotaData: null,
    lastFetchAt: 0,
    inflight: null,
  };

  function isRootAppStore(store) {
    if (!store || typeof store.getState !== 'function') return false;
    try {
      const st = store.getState();
      return Boolean(st && typeof st === 'object' && ('userStatus' in st || 'cascadeModelConfigData' in st || 'credits' in st));
    } catch {
      return false;
    }
  }

  function discoverHooks() {
    if (standaloneState.svc && standaloneState.store) {
      return { svc: standaloneState.svc, store: standaloneState.store };
    }
    const anchors = document.querySelectorAll(
      '[data-testid="conversation-view"], [data-testid="agent-input-box"], [data-testid="agent-response"], [data-testid="conversation-row-sidebar"], [data-testid="new-conversation-button"], [data-testid="home-greeting"]'
    );
    let bestStore = isRootAppStore(standaloneState.store) ? standaloneState.store : null;
    let fallbackStore = standaloneState.store || null;

    for (const el of anchors) {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      for (let f = key && el[key]; f && !(standaloneState.svc && bestStore); f = f.return) {
        const p = f.memoizedProps;
        if (p && p.store && typeof p.store.getState === 'function') {
          if (isRootAppStore(p.store)) bestStore = bestStore || p.store;
          else if (!fallbackStore) fallbackStore = p.store;
        }
        for (let d = f.dependencies && f.dependencies.firstContext; d; d = d.next) {
          const v = d.memoizedValue;
          if (!v || typeof v !== 'object') continue;
          if (!standaloneState.svc && typeof v.retrieveUserQuotaSummary === 'function') {
            standaloneState.svc = v;
          }
          if (v.store && typeof v.store.getState === 'function') {
            if (isRootAppStore(v.store)) bestStore = bestStore || v.store;
            else if (!fallbackStore) fallbackStore = v.store;
          }
        }
      }
      if (standaloneState.svc && bestStore) break;
    }
    standaloneState.store = bestStore || fallbackStore;
    if (standaloneState.svc || standaloneState.store) {
      return { svc: standaloneState.svc, store: standaloneState.store };
    }
    return null;
  }

  function findActiveModelTrigger() {
    const nodes = document.querySelectorAll('[data-testid="model-selector-trigger"]');
    if (!nodes.length) return null;
    if (nodes.length === 1) return nodes[0];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return el;
    }
    return nodes[0];
  }

  function getCurrentModelLabel(triggerEl) {
    const btn = triggerEl || findActiveModelTrigger();
    if (!btn) return '';
    const aria = btn.getAttribute('aria-label') || '';
    const m = aria.match(/(?:当前|目前|现在|現在|Current)[：:]\s*(.+)$/i);
    if (m && m[1]) return m[1].trim();
    const title = btn.getAttribute('title') || '';
    const tm = title.match(/(?:当前|目前|现在|現在|Current)[：:]\s*(.+)$/i);
    if (tm && tm[1]) return tm[1].trim();
    return (btn.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function getConversationKey() {
    const loc = `${window.location?.pathname || ''}${window.location?.search || ''}${window.location?.hash || ''}`;
    const activeRow = document.querySelector(
      '[data-testid="conversation-row-sidebar"][aria-current="page"], [data-testid="conversation-row-sidebar"][data-active="true"], [data-testid="conversation-row-sidebar"][data-selected="true"]'
    );
    const rowId = activeRow
      ? activeRow.getAttribute('data-conversation-id') ||
        activeRow.getAttribute('href') ||
        (activeRow.textContent || '').trim().slice(0, 64)
      : '';
    return `${loc}|${rowId}`;
  }

  function normalizeStandaloneQuota(quotaRes, storeState) {
    const userStatus = storeState?.userStatus ? storeState.userStatus : storeState;
    const rawGroups = quotaRes?.response?.groups || quotaRes?.groups || [];
    const groups = rawGroups.map((g) => {
      const name = String(g.displayName || g.name || '');
      const buckets = (g.buckets || []).map((b) => {
        const resetSeconds = Math.floor(toEpochSeconds(b.resetTime));
        let remainingPct = null;
        if (b.remaining?.case === 'remainingFraction') {
          remainingPct = clamp(Number(b.remaining.value || 0) * 100, 0, 100);
        } else if (typeof b.remainingPct === 'number') {
          remainingPct = clamp(b.remainingPct, 0, 100);
        }
        return {
          id: String(b.bucketId || ''),
          name: String(b.displayName || ''),
          window: String(b.window || ''),
          disabled: Boolean(b.disabled),
          remainingPct,
          resetSeconds,
        };
      });
      const b5h = buckets.find((b) => b.window.toLowerCase() === '5h') || null;
      const bWeek = buckets.find((b) => b.window.toLowerCase() === 'weekly') || buckets.find((b) => b !== b5h) || null;
      const enabledPcts = buckets.filter((b) => !b.disabled && typeof b.remainingPct === 'number').map((b) => b.remainingPct);
      const anyPcts = buckets.filter((b) => typeof b.remainingPct === 'number').map((b) => b.remainingPct);
      const effectiveRemainingPct = enabledPcts.length
        ? Math.min(...enabledPcts)
        : anyPcts.length
        ? Math.min(...anyPcts)
        : null;
      return { name, groupName: name, buckets, b5h, bWeek, effectiveRemainingPct };
    });

    if (groups.length === 0) {
      const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
      const seen = new Map();
      for (const m of configs) {
        if (m.disabled || typeof m.quotaInfo?.remainingFraction !== 'number') continue;
        const label = String(m.label || '');
        const family = label.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || label;
        if (seen.has(family)) continue;
        const pct = clamp(Number(m.quotaInfo.remainingFraction) * 100, 0, 100);
        const resetSeconds = Math.floor(toEpochSeconds(m.quotaInfo?.resetTime));
        const bWeek = { id: String(m.modelId || 'model'), name: family, window: 'weekly', disabled: false, remainingPct: pct, resetSeconds };
        seen.set(family, { name: family, groupName: family, buckets: [bWeek], b5h: null, bWeek, effectiveRemainingPct: pct });
      }
      groups.push(...seen.values());
    }
    return { groups };
  }

  function tokenizeModelName(str) {
    const STOP = new Set(['quota', 'pool', 'model', 'models', 'default', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking']);
    return cleanModelDisplayName(str)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t && !STOP.has(t));
  }

  function matchActiveGroup(quotaData, modelLabel) {
    const groups = quotaData?.groups || [];
    if (!groups.length) return null;
    const rawLower = String(modelLabel || '').trim().toLowerCase();
    const baseLower = cleanModelDisplayName(modelLabel)
      .replace(/\s*(?:\((?:Low|Medium|High|XHigh|Max|Thinking)\)|\b(?:Low|Medium|High|XHigh|Max|Thinking))\s*$/i, '')
      .trim()
      .toLowerCase();
    const lower = baseLower || rawLower;
    const getGName = (g) => String(g.groupName || g.name || '');

    if (lower) {
      if (lower.includes('argon')) {
        const hit = groups.find((g) => /argon/i.test(getGName(g)));
        if (hit) return hit;
      }

      const candidates = lower.includes('argon')
        ? groups
        : groups.filter((g) => !/argon/i.test(getGName(g)));
      const pool = candidates.length > 0 ? candidates : groups;

      // Match explicit model listing in group description (e.g. "Models within this group: Gemini 4 Neon, ...")
      if (lower.length >= 3) {
        const descHit = pool.find((g) => String(g.desc || '').toLowerCase().includes(lower));
        if (descHit) return descHit;
      }

      // Exact or longest cleaned substring match
      let bestSub = null;
      let bestSubLen = 0;
      for (const g of pool) {
        const gn = cleanModelDisplayName(getGName(g)).toLowerCase();
        if (!gn) continue;
        if (lower === gn || lower.includes(gn) || gn.includes(lower)) {
          const scoreLen = Math.min(gn.length, lower.length) + (lower === gn ? 100 : 0);
          if (scoreLen > bestSubLen) {
            bestSub = g;
            bestSubLen = scoreLen;
          }
        }
      }
      if (bestSub) return bestSub;

      // Family matching (prefer dedicated pool before combined Claude/GPT pool)
      if (/claude|sonnet|opus|haiku/i.test(lower)) {
        const hit =
          pool.find((g) => /claude|sonnet|opus|haiku/i.test(getGName(g))) ||
          pool.find((g) => /claude|gpt|sonnet|opus|haiku|codex/i.test(getGName(g)));
        if (hit) return hit;
      }
      if (/\b(?:gpt|codex|o1|o3|o4)\b|gpt-/i.test(lower)) {
        const hit =
          pool.find((g) => /gpt|codex/i.test(getGName(g))) ||
          pool.find((g) => /claude|gpt|sonnet|opus|haiku|codex/i.test(getGName(g)));
        if (hit) return hit;
      }

      // Token-overlap fallback on non-excluded candidates
      const modelTokens = new Set(tokenizeModelName(lower));
      if (modelTokens.size > 0) {
        let bestTok = null;
        let bestScore = 0;
        for (const g of pool) {
          const gTokens = tokenizeModelName(getGName(g));
          if (!gTokens.length) continue;
          let hits = 0;
          for (const t of gTokens) {
            if (modelTokens.has(t)) hits += 1;
          }
          if (hits === 0) continue;
          const score = hits * 10 + hits / gTokens.length;
          if (score > bestScore) {
            bestScore = score;
            bestTok = g;
          }
        }
        if (bestTok) return bestTok;
      }
    }
    return groups.find((g) => /gemini/i.test(getGName(g)) && !/argon/i.test(getGName(g))) || groups[0];
  }

  function getQuotaSnapshot() {
    const modelLabel = getCurrentModelLabel();
    const hostApi = root.__agClaudeStyle;
    if (hostApi && typeof hostApi.getQuotaSnapshot === 'function') {
      const snap = hostApi.getQuotaSnapshot();
      if (snap && snap.quotaData) {
        const effectiveLabel = modelLabel || snap.modelLabel || '';
        const matched = effectiveLabel ? matchActiveGroup(snap.quotaData, effectiveLabel) : null;
        return {
          ...snap,
          modelLabel: effectiveLabel,
          activeQuota: matched || snap.activeQuota,
        };
      }
    }
    return {
      quotaData: standaloneState.cachedQuotaData,
      activeQuota: matchActiveGroup(standaloneState.cachedQuotaData, modelLabel),
      modelLabel,
    };
  }

  async function refreshQuota(force) {
    const hostApi = root.__agClaudeStyle;
    if (hostApi && typeof hostApi.refreshQuota === 'function') {
      try {
        const snap = await hostApi.refreshQuota(Boolean(force));
        if (snap && snap.quotaData) return snap;
      } catch {}
    }

    const now = Date.now();
    if (!force && standaloneState.cachedQuotaData && now - standaloneState.lastFetchAt < QUOTA_TTL_MS) {
      return getQuotaSnapshot();
    }
    if (standaloneState.inflight) return standaloneState.inflight;

    standaloneState.inflight = (async () => {
      try {
        const h = discoverHooks();
        if (!h) return getQuotaSnapshot();
        let raw = null;
        if (typeof h.svc?.retrieveUserQuotaSummary === 'function') {
          raw = await h.svc.retrieveUserQuotaSummary({});
        }
        const st = typeof h.store?.getState === 'function' ? h.store.getState() : null;
        standaloneState.cachedQuotaData = normalizeStandaloneQuota(raw, st);
        standaloneState.lastFetchAt = Date.now();
      } catch {} finally {
        standaloneState.inflight = null;
      }
      return getQuotaSnapshot();
    })();
    return standaloneState.inflight;
  }

  // ── Theme Detection & Material 3 Palette ──────────────────────────────────
  function parseRgbLuminance(colorStr) {
    if (!colorStr || colorStr === 'transparent' || colorStr === 'rgba(0, 0, 0, 0)') return null;
    const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);
    if (!m) return null;
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    if (alpha < 0.15) return null;
    return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  }

  function detectLightTheme() {
    const html = document.documentElement;
    const body = document.body;
    const cls = `${html?.className || ''} ${body?.className || ''}`.toLowerCase();
    const themeAttr = (body?.getAttribute('data-agy-theme') || html?.getAttribute('data-theme') || '').toLowerCase();
    if (themeAttr.includes('light') || /\b(theme-light|light-theme|light)\b/.test(cls)) return true;
    if (themeAttr.includes('dark') || /\b(theme-dark|dark-theme|dark)\b/.test(cls)) return false;
    try {
      const sidebar = findSidebar();
      for (const el of [sidebar, body, html]) {
        if (!el) continue;
        const lum = parseRgbLuminance(getComputedStyle(el).backgroundColor);
        if (lum !== null) return lum > 148;
      }
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return true;
    } catch {}
    return false;
  }

  function ringColor(pct, kind, blockedByWeekly, light) {
    if (blockedByWeekly || pct <= 15 && Number.isFinite(pct)) {
      return `var(--ag-qr-danger, ${light ? '#B84238' : '#D96055'})`;
    }
    if (!Number.isFinite(pct)) return 'var(--qr-track)';
    if (pct <= 35) return `var(--ag-qr-warn, ${light ? '#C97A16' : '#E5A93C'})`;
    if (kind === 'weekly') return `var(--ag-qr-weekly, ${light ? '#B87D3B' : '#E0A96D'})`;
    return `var(--ag-qr-5h, var(--ag-cs-accent, ${light ? '#C96442' : '#D97757'}))`;
  }

  const REFRESH_ICON_SVG = `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`;
  const CHEVRON_DOWN_SVG = `<svg class="ag-qr-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
  const STEP_NEXT_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`;

  function findSidebar() {
    const split = document.querySelector('[data-testid="sidebar-split"]');
    const named = document.querySelector('[data-testid="sidebar"], [data-testid="left-sidebar"], aside[aria-label="Sidebar"], [role="complementary"][aria-label="Sidebar"]');
    if (named) return named;

    const pane = split?.firstElementChild;
    const content = 'main, [role="main"], [data-testid="conversation-view"]';
    return pane && !pane.matches(content) && !pane.querySelector(content) ? pane : null;
  }

  function findDockTarget(sidebar) {
    const footer = sidebar.querySelector('[data-testid="sidebar-footer"], footer');
    const list = sidebar.querySelector('[data-testid="sidebar-conversation-list"], [data-testid="conversation-list"], [data-testid="conversation-row-sidebar"]');
    let target = null;

    // Follow the list wrapper, stopping before entering the scrolling content.
    for (let node = sidebar; node; ) {
      const style = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(style.overflowY) || node === list || node === footer) break;

      const children = [...node.children].filter((child) => !child.classList.contains(SLOT_CLASS));
      const footerBranch = children.find((child) => child.contains(footer));
      const listBranch = children.find((child) => child.contains(list));
      const column = style.display.endsWith('flex') && style.flexDirection === 'column';
      if (column || style.display === 'block') {
        if (footerBranch && footerBranch !== listBranch && (!listBranch ||
            children.indexOf(listBranch) < children.indexOf(footerBranch))) {
          return { parent: node, before: footerBranch };
        }
        target = { parent: node, before: null };
      }

      node = listBranch || footerBranch || (children.length === 1 ? children[0] : null);
    }
    return target;
  }

  function visibleRect(element) {
    if (!element?.isConnected) return null;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (rect.width <= 0 || rect.height <= 0 ||
        rect.right <= 0 || rect.left >= window.innerWidth ||
        rect.bottom <= 0 || rect.top >= window.innerHeight ||
        style.display === 'none' || /^(hidden|collapse)$/.test(style.visibility)) return null;
    return rect;
  }

  function injectStyles() {
    if (!document.getElementById(GFONT_LINK_ID)) {
      const linkEl = document.createElement('link');
      linkEl.id = GFONT_LINK_ID;
      linkEl.rel = 'stylesheet';
      linkEl.href = GFONT_URL;
      (document.head || document.documentElement).appendChild(linkEl);
    }
    let styleEl = document.getElementById(STYLE_ID);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent = `
      .${SLOT_CLASS} {
        box-sizing: border-box;
        display: flex;
        flex: 0 0 40px;
        align-items: center;
        min-width: 0;
        height: 40px;
        margin-top: auto;
        padding-inline: 2px;
      }
      .${SLOT_CLASS}[hidden] {
        display: none;
      }
      .${DOCK_CLASS} {
        --qr-fg: var(--ag-codex-foreground, #FAF9F5);
        --qr-muted: var(--ag-codex-secondary, #A8A49B);
        --qr-base: var(--ag-codex-canvas, #262624);
        --qr-surface: var(--qr-base);
        --qr-surface-hover: color-mix(in srgb, var(--qr-fg) 9%, var(--qr-base));
        --qr-outline: var(--ag-codex-border, #3D3D3A);
        --qr-outline-strong: color-mix(in srgb, var(--qr-fg) 22%, transparent);
        --qr-track: color-mix(in srgb, var(--qr-fg) 12%, transparent);
        --qr-accent: var(--ag-cs-accent, #d97757);

        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 2px;
        height: 34px;
        padding-inline: 1px;
        border-radius: 9999px;
        background: var(--qr-surface);
        border: 1px solid var(--qr-outline);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16), 0 6px 14px rgba(0, 0, 0, 0.12);
        color: var(--qr-fg);
        user-select: none;
        cursor: pointer;
        will-change: transform, opacity;
        transition:
          transform 0.18s cubic-bezier(0.2, 0, 0, 1),
          background-color 0.18s cubic-bezier(0.2, 0, 0, 1),
          border-color 0.18s cubic-bezier(0.2, 0, 0, 1),
          opacity 0.18s cubic-bezier(0.2, 0, 0, 1);
        font-family: "Google Sans", "Google Sans Flex", "Google Sans Text", var(--font-sans, "PingFang SC", "Microsoft YaHei UI", "Segoe UI", -apple-system, sans-serif);
        -webkit-font-smoothing: antialiased;
      }
      .${DOCK_CLASS}[data-light="1"] {
        --qr-fg: var(--ag-codex-foreground, #141413);
        --qr-muted: var(--ag-codex-secondary, #5E5D59);
        --qr-base: var(--ag-codex-canvas, #FAF9F5);
        --qr-surface: var(--qr-base);
        --qr-surface-hover: var(--ag-codex-sidebar, #F0EEE6);
        --qr-outline: var(--ag-codex-border, #E8E6DC);
        --qr-outline-strong: color-mix(in srgb, var(--qr-fg) 22%, transparent);
        --qr-track: color-mix(in srgb, var(--qr-fg) 11%, transparent);
        --qr-accent: var(--ag-cs-accent, #c96442);
        box-shadow: 0 1px 2px rgba(35, 26, 20, 0.14), 0 4px 12px rgba(35, 26, 20, 0.1);
      }
      .${DOCK_CLASS}:hover {
        opacity: 1;
        background: var(--qr-surface-hover);
        border-color: var(--qr-outline-strong);
      }
      .${DOCK_CLASS}:active {
        transform: scale(0.96);
      }
      .${DOCK_CLASS}[data-open="1"] {
        opacity: 1;
        background: var(--qr-surface-hover);
        border-color: color-mix(in srgb, var(--qr-accent) 55%, var(--qr-outline));
      }
      .${DOCK_CLASS} .ag-qr-model-dot {
        width: 4px;
        height: 4px;
        border-radius: 50%;
        background: var(--qr-muted);
      }
      .${DOCK_CLASS} .ag-qr-model-dot[data-model="1"] {
        background: var(--qr-accent);
      }
      .${DOCK_CLASS} .ag-qr-ring-box {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 1;
        pointer-events: none;
      }
      .${DOCK_CLASS} .ag-qr-ring-box.is-5h {
        width: 28px;
        height: 28px;
      }
      .${DOCK_CLASS} .ag-qr-ring-box.is-week {
        width: 20px;
        height: 20px;
      }
      .${DOCK_CLASS} svg,
      .${POPOVER_CLASS} .ag-qr-meter-ring svg {
        display: block;
        transform: rotate(-90deg);
        overflow: visible;
      }
      .${DOCK_CLASS} .ag-qr-track,
      .${POPOVER_CLASS} .ag-qr-track {
        stroke: var(--qr-track);
      }
      .${DOCK_CLASS} .ag-qr-arc,
      .${POPOVER_CLASS} .ag-qr-arc {
        transition:
          stroke-dashoffset 0.38s cubic-bezier(0.2, 0, 0, 1),
          stroke 0.24s cubic-bezier(0.2, 0, 0, 1);
      }
      .${DOCK_CLASS} .ag-qr-num {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-variant-numeric: tabular-nums;
        font-weight: 500;
        letter-spacing: -0.02em;
        transition: color 0.22s ease;
      }
      .${DOCK_CLASS} .ag-qr-ring-box.is-5h .ag-qr-num {
        font-size: 8.5px;
      }
      .${DOCK_CLASS} .ag-qr-ring-box.is-week .ag-qr-num {
        font-size: 7px;
      }

      .${POPOVER_CLASS} {
        --qr-fg: var(--ag-codex-foreground, #FAF9F5);
        --qr-muted: var(--ag-codex-secondary, #A8A49B);
        --qr-card-base: var(--ag-codex-card, #30302E);
        --qr-surface: var(--qr-card-base);
        --qr-seg-bg: color-mix(in srgb, var(--qr-fg) 5.5%, transparent);
        --qr-hover: var(--ag-cs-hover-wash, color-mix(in srgb, var(--qr-fg) 8%, transparent));
        --qr-outline: var(--ag-codex-border, #3D3D3A);
        --qr-track: color-mix(in srgb, var(--qr-fg) 11%, transparent);
        --qr-accent: var(--ag-cs-accent, #d97757);
        --qr-accent-tonal: color-mix(in srgb, var(--qr-accent) 18%, transparent);

        position: fixed;
        z-index: 2147483001;
        box-sizing: border-box;
        width: 240px;
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 24px);
        overflow: visible;
        border-radius: 18px;
        padding: 11px 12px 12px;
        background: var(--qr-surface);
        border: 1px solid var(--qr-outline);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3), 0 10px 28px rgba(0, 0, 0, 0.24);
        color: var(--qr-fg);
        font-family: "Google Sans", "Google Sans Flex", "Google Sans Text", var(--font-sans, "PingFang SC", "Microsoft YaHei UI", "Segoe UI", -apple-system, sans-serif);
        font-size: 11.5px;
        line-height: 1.35;
        -webkit-font-smoothing: antialiased;
        opacity: 0;
        transform: translateX(-6px) scale(0.97);
        transform-origin: left bottom;
        pointer-events: none;
        will-change: transform, opacity;
        transition:
          opacity 0.16s cubic-bezier(0.05, 0.7, 0.1, 1),
          transform 0.2s cubic-bezier(0.05, 0.7, 0.1, 1);
      }
      .${POPOVER_CLASS}[data-visible="1"] {
        opacity: 1;
        transform: translateX(0) scale(1);
        pointer-events: auto;
      }
      .${POPOVER_CLASS}[data-light="1"] {
        --qr-fg: var(--ag-codex-foreground, #141413);
        --qr-muted: var(--ag-codex-secondary, #5E5D59);
        --qr-card-base: var(--ag-codex-sidebar, #F0EEE6);
        --qr-surface: var(--qr-card-base);
        --qr-seg-bg: color-mix(in srgb, var(--qr-fg) 4.5%, transparent);
        --qr-hover: color-mix(in srgb, var(--qr-fg) 6%, transparent);
        --qr-outline: var(--ag-codex-border, #E8E6DC);
        --qr-track: color-mix(in srgb, var(--qr-fg) 10%, transparent);
        --qr-accent: var(--ag-cs-accent, #c96442);
        box-shadow: 0 1px 2px rgba(35, 26, 20, 0.16), 0 6px 20px rgba(35, 26, 20, 0.14);
      }

      .${POPOVER_CLASS} .ag-qr-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
        margin-bottom: 9px;
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger {
        appearance: none;
        border: none;
        background: var(--qr-seg-bg);
        color: var(--qr-fg);
        border-radius: 9999px;
        padding: 4px 9px 4px 10px;
        min-width: 0;
        flex: 1 1 auto;
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        gap: 5px;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition:
          background-color 0.16s cubic-bezier(0.2, 0, 0, 1),
          color 0.16s cubic-bezier(0.2, 0, 0, 1),
          transform 0.14s cubic-bezier(0.2, 0, 0, 1);
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger:hover {
        background: var(--qr-hover);
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger:active {
        transform: scale(0.97);
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger[data-expanded="1"] {
        background: var(--qr-accent-tonal);
        color: var(--qr-accent);
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger[data-single="1"] {
        cursor: default;
        background: transparent;
        padding-left: 2px;
      }
      .${POPOVER_CLASS} .ag-qr-model-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        letter-spacing: -0.01em;
      }
      .${POPOVER_CLASS} .ag-qr-chev {
        flex-shrink: 0;
        opacity: 0.65;
        transition: transform 0.22s cubic-bezier(0.2, 0, 0, 1);
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger[data-expanded="1"] .ag-qr-chev {
        transform: rotate(180deg);
        opacity: 1;
      }
      .${POPOVER_CLASS} .ag-qr-model-trigger[data-single="1"] .ag-qr-chev {
        display: none;
      }
      .${POPOVER_CLASS} .ag-qr-head-actions {
        display: flex;
        align-items: center;
        gap: 1px;
        flex-shrink: 0;
      }
      .${POPOVER_CLASS} .ag-qr-icon-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--qr-muted);
        width: 24px;
        height: 24px;
        border-radius: 9999px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition:
          color 0.15s ease,
          background-color 0.15s ease,
          transform 0.14s cubic-bezier(0.2, 0, 0, 1);
      }
      .${POPOVER_CLASS} .ag-qr-icon-btn:hover {
        color: var(--qr-fg);
        background: var(--qr-hover);
      }
      .${POPOVER_CLASS} .ag-qr-icon-btn:active {
        transform: scale(0.88);
      }
      .${POPOVER_CLASS} .ag-qr-icon-btn[hidden] {
        display: none;
      }
      .${POPOVER_CLASS} .ag-qr-icon-btn.is-spin svg {
        animation: agQrSpin 0.75s linear infinite;
      }
      @keyframes agQrSpin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }

      /* Floating Secondary Model Popover (Zero Layout Shift / Never Jumps Primary Card) */
      .${POPOVER_CLASS} .ag-qr-drawer {
        position: absolute;
        left: 0;
        right: 0;
        bottom: calc(100% + 6px);
        z-index: 10;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: translateY(5px) scale(0.98);
        transform-origin: bottom center;
        will-change: transform, opacity;
        transition:
          opacity 0.16s cubic-bezier(0.05, 0.7, 0.1, 1),
          transform 0.18s cubic-bezier(0.05, 0.7, 0.1, 1),
          visibility 0s linear 0.18s;
      }
      .${POPOVER_CLASS} .ag-qr-drawer[data-open="1"] {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: translateY(0) scale(1);
        transition:
          opacity 0.16s cubic-bezier(0.05, 0.7, 0.1, 1),
          transform 0.18s cubic-bezier(0.05, 0.7, 0.1, 1),
          visibility 0s linear 0s;
      }
      .${POPOVER_CLASS} .ag-qr-drawer-inner {
        max-height: min(260px, calc(100vh - 220px));
        overflow-y: auto;
        border-radius: 15px;
        padding: 4px;
        background: var(--qr-surface);
        border: 1px solid var(--qr-outline);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32), 0 10px 26px rgba(0, 0, 0, 0.24);
      }
      .${POPOVER_CLASS}[data-light="1"] .ag-qr-drawer-inner {
        box-shadow: 0 1px 3px rgba(35, 26, 20, 0.16), 0 6px 18px rgba(35, 26, 20, 0.14);
      }
      .${POPOVER_CLASS} .ag-qr-pool-bar {
        position: relative;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 0;
        border-radius: 11px;
        background: transparent;
      }
      .${POPOVER_CLASS} .ag-qr-pool-slider {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        border-radius: 9px;
        background: var(--qr-accent-tonal);
        pointer-events: none;
        will-change: transform, height;
        transition:
          transform 0.2s cubic-bezier(0.2, 0, 0, 1),
          height 0.2s cubic-bezier(0.2, 0, 0, 1),
          opacity 0.15s ease;
      }
      .${POPOVER_CLASS} .ag-qr-pool-slider[data-instant="1"] {
        transition: none !important;
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab {
        position: relative;
        z-index: 1;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        width: 100%;
        appearance: none;
        border: none;
        background: transparent;
        color: var(--qr-muted);
        border-radius: 9px;
        padding: 5px 9px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
        transition:
          color 0.18s cubic-bezier(0.2, 0, 0, 1),
          transform 0.12s cubic-bezier(0.2, 0, 0, 1);
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab:hover {
        color: var(--qr-fg);
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab:active {
        transform: scale(0.97);
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab.is-active {
        color: var(--qr-accent);
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .${POPOVER_CLASS} .ag-qr-pool-tab-pct {
        flex-shrink: 0;
        font-size: 10px;
        font-variant-numeric: tabular-nums;
        opacity: 0.8;
      }

      .${POPOVER_CLASS} .ag-qr-meter-list {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .${POPOVER_CLASS} .ag-qr-meter {
        display: flex;
        align-items: center;
        gap: 9px;
      }
      .${POPOVER_CLASS} .ag-qr-meter-ring {
        position: relative;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .${POPOVER_CLASS} .ag-qr-meter-body {
        flex: 1;
        min-width: 0;
      }
      .${POPOVER_CLASS} .ag-qr-meter-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 3.5px;
        font-variant-numeric: tabular-nums;
      }
      .${POPOVER_CLASS} .ag-qr-meter-name {
        font-size: 11px;
        font-weight: 500;
      }
      .${POPOVER_CLASS} .ag-qr-meter-val {
        font-size: 11px;
        font-weight: 500;
        transition: color 0.22s ease;
      }
      .${POPOVER_CLASS} .ag-qr-bar {
        height: 3.5px;
        border-radius: 9999px;
        background: var(--qr-track);
        overflow: hidden;
        margin-bottom: 3px;
      }
      .${POPOVER_CLASS} .ag-qr-bar > span {
        display: block;
        height: 100%;
        border-radius: 9999px;
        will-change: width;
        transition:
          width 0.36s cubic-bezier(0.2, 0, 0, 1),
          background-color 0.24s cubic-bezier(0.2, 0, 0, 1);
      }
      .${POPOVER_CLASS} .ag-qr-meter-sub {
        font-size: 9.5px;
        color: var(--qr-muted);
        font-variant-numeric: tabular-nums;
      }
    `;
  }

  function createRingDom(size, radius, strokeWidth, withNum) {
    const NS = 'http://www.w3.org/2000/svg';
    const cx = size / 2;
    const cy = size / 2;
    const circ = 2 * Math.PI * radius;

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('aria-hidden', 'true');

    const track = document.createElementNS(NS, 'circle');
    track.setAttribute('class', 'ag-qr-track');
    track.setAttribute('cx', String(cx));
    track.setAttribute('cy', String(cy));
    track.setAttribute('r', String(radius));
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke-width', String(strokeWidth));

    const arc = document.createElementNS(NS, 'circle');
    arc.setAttribute('class', 'ag-qr-arc');
    arc.setAttribute('cx', String(cx));
    arc.setAttribute('cy', String(cy));
    arc.setAttribute('r', String(radius));
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke-width', String(strokeWidth));
    arc.setAttribute('stroke-dasharray', circ.toFixed(2));
    arc.setAttribute('stroke-dashoffset', circ.toFixed(2));
    arc.setAttribute('stroke-linecap', 'round');

    svg.appendChild(track);
    svg.appendChild(arc);

    let numEl = null;
    if (withNum) {
      numEl = document.createElement('span');
      numEl.className = 'ag-qr-num';
      numEl.textContent = '--';
    }

    return {
      svg,
      numEl,
      update(pct, color) {
        const hasVal = typeof pct === 'number' && Number.isFinite(pct);
        const ratio = hasVal ? clamp(pct, 0, 100) / 100 : 0;
        const offset = circ * (1 - ratio);
        arc.style.stroke = color;
        arc.setAttribute('stroke-dashoffset', offset.toFixed(2));
        if (numEl) {
          numEl.textContent = hasVal ? `${Math.round(pct)}` : '--';
          numEl.style.color = hasVal ? color : 'var(--qr-muted)';
        }
      },
    };
  }

  function selectDisplayGroup(quotaSnap, pinnedGroupName) {
    const groups = Array.isArray(quotaSnap?.quotaData?.groups) ? quotaSnap.quotaData.groups : [];
    if (pinnedGroupName) {
      const pinned = groups.find((g) => g.groupName === pinnedGroupName || g.name === pinnedGroupName);
      if (pinned) return pinned;
    }
    if (quotaSnap?.activeQuota) {
      const matched = groups.find(
        (g) => g.groupName === quotaSnap.activeQuota.groupName || g.name === quotaSnap.activeQuota.groupName
      );
      return matched || quotaSnap.activeQuota;
    }
    if (groups.length > 0) {
      return groups.find((g) => g.b5h && !g.b5h.disabled) || groups[0];
    }
    return null;
  }

  function extractBuckets(group) {
    if (!group) {
      return { b5h: null, bWeek: null, pct5h: null, pctWeek: null, blockedByWeekly: false };
    }
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const b5h =
      (group.b5h && String(group.b5h.window || '').toLowerCase() === '5h' ? group.b5h : null) ||
      buckets.find((b) => String(b.window || '').toLowerCase() === '5h') ||
      null;
    const rawWeek =
      (group.bWeek && group.bWeek !== b5h && String(group.bWeek.window || '').toLowerCase() !== '5h' ? group.bWeek : null) ||
      buckets.find((b) => String(b.window || '').toLowerCase() === 'weekly') ||
      buckets.find((b) => b !== b5h) ||
      null;

    const pct5h =
      b5h && !b5h.disabled && typeof b5h.remainingPct === 'number'
        ? clamp(b5h.remainingPct, 0, 100)
        : null;
    const pctWeek =
      rawWeek && !rawWeek.disabled && typeof rawWeek.remainingPct === 'number'
        ? clamp(rawWeek.remainingPct, 0, 100)
        : !b5h && typeof group.effectiveRemainingPct === 'number'
        ? clamp(group.effectiveRemainingPct, 0, 100)
        : null;

    const blockedByWeekly = pctWeek !== null && pctWeek <= 0.05;
    return { b5h, bWeek: rawWeek, pct5h, pctWeek, blockedByWeekly };
  }

  function createInstance() {
    let destroyed = false;
    let slotEl = null;
    let dockEl = null;
    let modelDot = null;
    let sidebarEl = null;
    let layoutTarget = null;
    let layoutObs = null;
    const dockEvents = new AbortController();
    let popEvents = null;
    let popRaf = 0;
    let dockRing5h = null;
    let dockRingWeek = null;

    let popoverEl = null;
    let popRefs = null;
    let popOpen = false;
    let drawerOpen = false;
    let popCloseTimer = null;

    let pollTimer = null;
    let modelPollTimer = null;
    let modelSyncTimers = [];
    let retryTimer = null;
    let resizeObs = null;
    let themeObs = null;
    let modelBtnObs = null;
    let observedModelBtn = null;
    let mediaQuery = null;
    let posRaf = 0;
    let themeRaf = 0;
    let cachedLight = detectLightTheme();
    let isRefreshing = false;
    let pinnedPool = '';
    let lastModelLabel = '';
    let lastConvKey = '';
    try {
      localStorage.removeItem(STORAGE_PINNED_POOL_KEY);
    } catch {}

    function applyDockPosition() {
      posRaf = 0;
      if (destroyed) return;

      const sidebar = findSidebar();
      const target = sidebar && findDockTarget(sidebar);
      const parent = target?.parent ?? null;
      if (sidebar !== sidebarEl || parent !== layoutTarget) {
        const previous = new Set([sidebarEl, layoutTarget].filter(Boolean));
        const next = new Set([sidebar, parent].filter(Boolean));
        for (const node of previous) {
          if (!next.has(node)) resizeObs?.unobserve(node);
        }
        for (const node of next) {
          if (!previous.has(node)) resizeObs?.observe(node);
        }
        sidebarEl = sidebar;
        layoutTarget = parent;
      }

      if (!target) {
        slotEl.remove();
      } else if (slotEl.parentElement !== target.parent || slotEl.nextElementSibling !== target.before) {
        target.parent.insertBefore(slotEl, target.before);
      }

      const rect = visibleRect(sidebar);
      const hidden = !rect || rect.width < MIN_SIDEBAR_WIDTH || !visibleRect(parent);
      if (slotEl.hidden !== hidden) slotEl.hidden = hidden;
      if (hidden) closePopover(true);
      else if (popOpen) positionPopover();
    }

    function scheduleDockPosition() {
      if (!destroyed && !posRaf) posRaf = requestAnimationFrame(applyDockPosition);
    }

    function positionPopover() {
      if (!popoverEl?.isConnected || !slotEl?.isConnected || slotEl.hidden) return;
      const sidebar = visibleRect(sidebarEl);
      const dock = dockEl.getBoundingClientRect();
      if (!sidebar || sidebar.width < MIN_SIDEBAR_WIDTH || !dock.width || !dock.height ||
          dock.bottom <= 0 || dock.top >= window.innerHeight) {
        closePopover(true);
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 12;
      const left = clamp(sidebar.right + 8, margin, Math.max(margin, vw - popoverEl.offsetWidth - margin));
      const bottom = clamp(vh - dock.bottom, margin, Math.max(margin, vh - popoverEl.offsetHeight - margin));
      popoverEl.style.left = `${left}px`;
      popoverEl.style.bottom = `${bottom}px`;
    }

    function updateSlider(instant) {
      if (!popRefs || !popRefs.poolBar) return;
      const activeBtn = popRefs.poolBar.querySelector('.ag-qr-pool-tab.is-active');
      if (!activeBtn) {
        popRefs.poolSlider.style.opacity = '0';
        return;
      }
      if (instant) {
        popRefs.poolSlider.setAttribute('data-instant', '1');
      }
      popRefs.poolSlider.style.opacity = '1';
      popRefs.poolSlider.style.height = `${activeBtn.offsetHeight}px`;
      popRefs.poolSlider.style.transform = `translate3d(0, ${activeBtn.offsetTop}px, 0)`;
      if (instant) {
        void popRefs.poolSlider.offsetHeight;
        popRefs.poolSlider.removeAttribute('data-instant');
      }
    }

    function stepPool(delta) {
      const quotaSnap = getQuotaSnapshot();
      const groups = Array.isArray(quotaSnap?.quotaData?.groups) ? quotaSnap.quotaData.groups : [];
      if (groups.length <= 1) return;
      const curGroup = selectDisplayGroup(quotaSnap, pinnedPool);
      const curName = curGroup ? curGroup.groupName || curGroup.name || '' : '';
      const idx = groups.findIndex((g) => (g.groupName || g.name) === curName);
      const nextIdx = idx >= 0 ? (idx + delta + groups.length) % groups.length : 0;
      const nextName = groups[nextIdx].groupName || groups[nextIdx].name || '';
      if (!nextName) return;
      const autoName = quotaSnap?.activeQuota ? quotaSnap.activeQuota.groupName || quotaSnap.activeQuota.name || '' : '';
      pinnedPool = nextName === autoName ? '' : nextName;
      updateDockVisuals();
      updatePopoverVisuals();
    }

    function updateDockVisuals() {
      if (destroyed || !dockEl || !dockRing5h || !dockRingWeek) return;
      const quotaSnap = getQuotaSnapshot();
      const group = selectDisplayGroup(quotaSnap, pinnedPool);
      const { b5h, bWeek, pct5h, pctWeek, blockedByWeekly } = extractBuckets(group);

      dockEl.setAttribute('data-light', cachedLight ? '1' : '0');
      const col5h = ringColor(pct5h, '5h', blockedByWeekly, cachedLight);
      const colWeek = ringColor(pctWeek, 'weekly', false, cachedLight);

      modelDot.setAttribute('data-model', group || lastModelLabel ? '1' : '0');
      dockRing5h.update(pct5h, col5h);
      dockRingWeek.update(pctWeek, colWeek);

      const tip = [
        group ? cleanModelDisplayName(group.groupName || group.name) : 'Token 额度',
        pct5h !== null ? `5h 剩余 ${pct5h.toFixed(0)}% · ${formatReset(b5h)}` : '5h 额度: —',
        pctWeek !== null ? `周 剩余 ${pctWeek.toFixed(0)}% · ${formatReset(bWeek)}` : '周额度: —',
      ].join('\n');
      if (dockEl.title !== tip) dockEl.title = tip;
    }

    function buildPopoverDom() {
      const pop = document.createElement('div');
      pop.className = POPOVER_CLASS;
      pop.setAttribute('data-ag-no-i18n', '');
      pop.setAttribute('data-light', cachedLight ? '1' : '0');
      pop.setAttribute('data-visible', '0');

      const head = document.createElement('div');
      head.className = 'ag-qr-head';

      const modelTrigger = document.createElement('button');
      modelTrigger.type = 'button';
      modelTrigger.className = 'ag-qr-model-trigger';
      modelTrigger.setAttribute('data-expanded', '0');
      modelTrigger.title = '点击展开或收起模型列表';

      const modelLabel = document.createElement('span');
      modelLabel.className = 'ag-qr-model-label';
      modelLabel.textContent = 'Token 额度';
      modelTrigger.appendChild(modelLabel);
      modelTrigger.insertAdjacentHTML('beforeend', CHEVRON_DOWN_SVG);

      modelTrigger.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (modelTrigger.getAttribute('data-single') === '1') return;
        drawerOpen = !drawerOpen;
        if (drawerOpen) {
          updateSlider(true);
        }
        modelTrigger.setAttribute('data-expanded', drawerOpen ? '1' : '0');
        drawer.setAttribute('data-open', drawerOpen ? '1' : '0');
      }, { signal: popEvents.signal });

      const headActions = document.createElement('div');
      headActions.className = 'ag-qr-head-actions';

      const stepBtn = document.createElement('button');
      stepBtn.type = 'button';
      stepBtn.className = 'ag-qr-icon-btn';
      stepBtn.title = '切换到下一个模型池';
      stepBtn.setAttribute('aria-label', '下一个模型池');
      stepBtn.innerHTML = STEP_NEXT_SVG;
      stepBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        stepPool(1);
      }, { signal: popEvents.signal });

      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'ag-qr-icon-btn';
      refreshBtn.title = '刷新';
      refreshBtn.setAttribute('aria-label', '刷新');
      refreshBtn.innerHTML = REFRESH_ICON_SVG;
      refreshBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        refreshNow(true);
      }, { signal: popEvents.signal });

      headActions.appendChild(stepBtn);
      headActions.appendChild(refreshBtn);

      head.appendChild(modelTrigger);
      head.appendChild(headActions);

      const drawer = document.createElement('div');
      drawer.className = 'ag-qr-drawer';
      drawer.setAttribute('data-open', '0');

      const drawerInner = document.createElement('div');
      drawerInner.className = 'ag-qr-drawer-inner';

      const poolBar = document.createElement('div');
      poolBar.className = 'ag-qr-pool-bar';

      const poolSlider = document.createElement('div');
      poolSlider.className = 'ag-qr-pool-slider';
      poolBar.addEventListener('click', (ev) => {
        const name = ev.target?.closest?.('.ag-qr-pool-tab')?.getAttribute('data-pool');
        if (!name) return;
        const auto = getQuotaSnapshot()?.activeQuota;
        pinnedPool = name === (auto?.groupName || auto?.name) ? '' : name;
        drawerOpen = false;
        modelTrigger.setAttribute('data-expanded', '0');
        drawer.setAttribute('data-open', '0');
        updateDockVisuals();
        updatePopoverVisuals();
      }, { signal: popEvents.signal });
      poolBar.appendChild(poolSlider);

      drawerInner.appendChild(poolBar);
      drawer.appendChild(drawerInner);

      const meterList = document.createElement('div');
      meterList.className = 'ag-qr-meter-list';

      function makeMeterRow(labelText, ringSize, ringR, ringStroke) {
        const row = document.createElement('div');
        row.className = 'ag-qr-meter';

        const ringWrap = document.createElement('div');
        ringWrap.className = 'ag-qr-meter-ring';
        ringWrap.style.width = '26px';
        ringWrap.style.height = `${ringSize}px`;
        const ring = createRingDom(ringSize, ringR, ringStroke, false);
        ringWrap.appendChild(ring.svg);

        const body = document.createElement('div');
        body.className = 'ag-qr-meter-body';

        const top = document.createElement('div');
        top.className = 'ag-qr-meter-top';
        const nameEl = document.createElement('span');
        nameEl.className = 'ag-qr-meter-name';
        nameEl.textContent = labelText;
        const valEl = document.createElement('span');
        valEl.className = 'ag-qr-meter-val';
        valEl.textContent = '—';
        top.appendChild(nameEl);
        top.appendChild(valEl);

        const bar = document.createElement('div');
        bar.className = 'ag-qr-bar';
        const fill = document.createElement('span');
        fill.style.width = '0%';
        bar.appendChild(fill);

        const subEl = document.createElement('div');
        subEl.className = 'ag-qr-meter-sub';
        subEl.textContent = '—';

        body.appendChild(top);
        body.appendChild(bar);
        body.appendChild(subEl);

        row.appendChild(ringWrap);
        row.appendChild(body);
        meterList.appendChild(row);

        return { ring, valEl, fill, subEl };
      }

      const meter5h = makeMeterRow('5 小时额度', 26, 10.7, 2.3);
      const meterWeek = makeMeterRow('本周额度', 20, 7.8, 2.0);

      pop.appendChild(head);
      pop.appendChild(drawer);
      pop.appendChild(meterList);

      pop.addEventListener('pointerdown', (ev) => ev.stopPropagation(), { signal: popEvents.signal });
      pop.addEventListener('click', (ev) => ev.stopPropagation(), { signal: popEvents.signal });

      return {
        pop,
        modelTrigger,
        modelLabel,
        stepBtn,
        refreshBtn,
        drawer,
        poolBar,
        poolSlider,
        meter5h,
        meterWeek,
        renderedPoolKey: '',
      };
    }

    function updatePopoverVisuals() {
      if (destroyed || !popoverEl || !popRefs || !popoverEl.isConnected) return;
      const quotaSnap = getQuotaSnapshot();
      const group = selectDisplayGroup(quotaSnap, pinnedPool);
      const { b5h, bWeek, pct5h, pctWeek, blockedByWeekly } = extractBuckets(group);
      const groups = Array.isArray(quotaSnap?.quotaData?.groups) ? quotaSnap.quotaData.groups : [];

      popoverEl.setAttribute('data-light', cachedLight ? '1' : '0');
      popRefs.refreshBtn.classList.toggle('is-spin', isRefreshing);

      const poolNames = groups.map((g) => g.groupName || g.name || '').filter(Boolean);
      const poolKey = poolNames.join('|');
      const activeName = group ? group.groupName || group.name || '' : '';
      const displayTitle = activeName ? cleanModelDisplayName(activeName) : 'Token 额度';

      popRefs.modelLabel.textContent = displayTitle;
      popRefs.modelTrigger.title = poolNames.length > 1 ? `${activeName}\n点击展开全部模型池` : activeName || 'Token 额度';
      popRefs.modelTrigger.setAttribute('data-single', poolNames.length <= 1 ? '1' : '0');
      popRefs.stepBtn.hidden = poolNames.length <= 1;

      if (poolNames.length > 1) {
        if (popRefs.renderedPoolKey !== poolKey) {
          popRefs.renderedPoolKey = poolKey;
          popRefs.poolBar.querySelectorAll('.ag-qr-pool-tab').forEach((n) => n.remove());
          for (const g of groups) {
            const name = g.groupName || g.name || '';
            if (!name) continue;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ag-qr-pool-tab';
            btn.title = name;
            btn.setAttribute('data-pool', name);

            const nameSpan = document.createElement('span');
            nameSpan.className = 'ag-qr-pool-tab-name';
            nameSpan.textContent = cleanModelDisplayName(name);

            const pctSpan = document.createElement('span');
            pctSpan.className = 'ag-qr-pool-tab-pct';

            btn.appendChild(nameSpan);
            btn.appendChild(pctSpan);

            popRefs.poolBar.appendChild(btn);
          }
        }
        popRefs.poolBar.querySelectorAll('.ag-qr-pool-tab').forEach((btn) => {
          const pName = btn.getAttribute('data-pool') || '';
          btn.classList.toggle('is-active', pName === activeName);
          const gObj = groups.find((x) => (x.groupName || x.name) === pName);
          const pctEl = btn.querySelector('.ag-qr-pool-tab-pct');
          if (pctEl && gObj) {
            const gb = extractBuckets(gObj);
            const eff = gb.pct5h !== null ? gb.pct5h : gb.pctWeek;
            pctEl.textContent = eff !== null ? `${Math.round(eff)}%` : '';
          }
        });
        updateSlider(!drawerOpen);
      } else {
        drawerOpen = false;
        popRefs.modelTrigger.setAttribute('data-expanded', '0');
        popRefs.drawer.setAttribute('data-open', '0');
      }

      const col5h = ringColor(pct5h, '5h', blockedByWeekly, cachedLight);
      const colWeek = ringColor(pctWeek, 'weekly', false, cachedLight);

      popRefs.meter5h.ring.update(pct5h, col5h);
      popRefs.meter5h.valEl.textContent = pct5h !== null ? `剩余 ${pct5h.toFixed(0)}%` : '—';
      popRefs.meter5h.valEl.style.color = pct5h !== null ? col5h : 'var(--qr-muted)';
      popRefs.meter5h.fill.style.width = `${pct5h !== null ? pct5h.toFixed(1) : 0}%`;
      popRefs.meter5h.fill.style.backgroundColor = col5h;
      popRefs.meter5h.subEl.textContent = blockedByWeekly
        ? '周额度已耗尽'
        : pct5h !== null
        ? formatReset(b5h)
        : '无独立 5h 额度';

      popRefs.meterWeek.ring.update(pctWeek, colWeek);
      popRefs.meterWeek.valEl.textContent = pctWeek !== null ? `剩余 ${pctWeek.toFixed(0)}%` : '—';
      popRefs.meterWeek.valEl.style.color = pctWeek !== null ? colWeek : 'var(--qr-muted)';
      popRefs.meterWeek.fill.style.width = `${pctWeek !== null ? pctWeek.toFixed(1) : 0}%`;
      popRefs.meterWeek.fill.style.backgroundColor = colWeek;
      popRefs.meterWeek.subEl.textContent = pctWeek !== null ? formatReset(bWeek) : '—';
    }

    function closePopover(immediate) {
      popOpen = false;
      if (popRaf) cancelAnimationFrame(popRaf);
      popRaf = 0;
      drawerOpen = false;
      if (dockEl) dockEl.setAttribute('data-open', '0');
      if (!popoverEl) return;
      if (popCloseTimer) {
        clearTimeout(popCloseTimer);
        popCloseTimer = null;
      }
      if (immediate) {
        removePopover();
        return;
      }
      popoverEl.setAttribute('data-visible', '0');
      const target = popoverEl;
      popCloseTimer = setTimeout(() => {
        popCloseTimer = null;
        if (!popOpen && target === popoverEl) {
          removePopover();
        }
      }, 170);
    }

    function removePopover() {
      resizeObs?.unobserve(popoverEl);
      popEvents.abort();
      popEvents = null;
      popoverEl.remove();
      popoverEl = null;
      popRefs = null;
    }

    function openPopover() {
      if (destroyed || !slotEl?.isConnected || slotEl.hidden) return;
      if (popOpen) {
        closePopover(false);
        return;
      }
      if (popCloseTimer) {
        clearTimeout(popCloseTimer);
        popCloseTimer = null;
      }
      if (!popoverEl?.isConnected) {
        if (popoverEl) removePopover();
        popEvents = new AbortController();
        popRefs = buildPopoverDom();
        popoverEl = popRefs.pop;
        document.body.appendChild(popoverEl);
        resizeObs?.observe(popoverEl);
      }
      popOpen = true;
      drawerOpen = false;
      popRefs.modelTrigger.setAttribute('data-expanded', '0');
      popRefs.drawer.setAttribute('data-open', '0');
      dockEl.setAttribute('data-open', '1');
      updatePopoverVisuals();
      positionPopover();
      if (!popOpen) return;
      popRaf = requestAnimationFrame(() => {
        popRaf = 0;
        if (popoverEl && popOpen) {
          popoverEl.setAttribute('data-visible', '1');
          updateSlider();
        }
      });
      refreshNow(false);
    }

    function scheduleThemeCheck() {
      if (themeRaf) return;
      themeRaf = requestAnimationFrame(() => {
        themeRaf = 0;
        if (destroyed) return;
        const nextLight = detectLightTheme();
        if (nextLight !== cachedLight) {
          cachedLight = nextLight;
          updateDockVisuals();
          if (popOpen) updatePopoverVisuals();
        }
      });
    }

    async function refreshNow(force) {
      if (destroyed) return;
      isRefreshing = true;
      if (popOpen && popRefs) popRefs.refreshBtn.classList.add('is-spin');
      try {
        await refreshQuota(Boolean(force));
      } catch {} finally {
        isRefreshing = false;
      }
      if (!destroyed) {
        updateDockVisuals();
        if (popOpen) updatePopoverVisuals();
      }
    }

    const onDocPointerDown = (ev) => {
      if (!popOpen) return;
      if (popoverEl && popoverEl.contains(ev.target)) return;
      if (dockEl && dockEl.contains(ev.target)) return;
      closePopover(false);
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape' && popOpen) closePopover(false);
    };

    function bindModelTriggerObserver(btn) {
      if (btn === observedModelBtn) return;
      if (modelBtnObs) {
        try { modelBtnObs.disconnect(); } catch {}
        modelBtnObs = null;
      }
      observedModelBtn = btn || null;
      if (observedModelBtn && typeof MutationObserver === 'function') {
        modelBtnObs = new MutationObserver(() => {
          syncActiveModel();
        });
        modelBtnObs.observe(observedModelBtn, {
          attributes: true,
          attributeFilter: ['aria-label', 'title'],
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
    }

    function syncActiveModel() {
      if (destroyed) return;
      const btn = findActiveModelTrigger();
      bindModelTriggerObserver(btn);

      const nextModel = getCurrentModelLabel(btn);
      const nextConvKey = getConversationKey();

      const modelChanged = Boolean(nextModel) && nextModel !== lastModelLabel;
      const convChanged = Boolean(lastConvKey) && nextConvKey !== lastConvKey;

      if (nextConvKey) lastConvKey = nextConvKey;
      if (nextModel) lastModelLabel = nextModel;

      if (modelChanged || convChanged) {
        if (pinnedPool) pinnedPool = '';
        updateDockVisuals();
        if (popOpen) updatePopoverVisuals();
        const snap = getQuotaSnapshot();
        if (!snap?.quotaData?.groups?.length) {
          refreshNow(false);
        }
      }
    }

    function clearModelSyncTimers() {
      for (const id of modelSyncTimers) clearTimeout(id);
      modelSyncTimers = [];
    }

    function scheduleModelSync() {
      if (destroyed) return;
      clearModelSyncTimers();
      for (const delay of [60, 280]) {
        const id = setTimeout(() => {
          modelSyncTimers = modelSyncTimers.filter((t) => t !== id);
          syncActiveModel();
        }, delay);
        modelSyncTimers.push(id);
      }
    }

    const onPossibleModelChange = (ev) => {
      const target = ev?.target;
      if (target && ((dockEl && dockEl.contains(target)) || (popoverEl && popoverEl.contains(target)))) return;
      scheduleModelSync();
    };

    const onPossibleModelKey = (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
        scheduleModelSync();
      }
    };

    const onResize = () => scheduleDockPosition();
    const onColorSchemeChange = () => scheduleThemeCheck();

    function mount() {
      if (destroyed || !document.body) return;
      injectStyles();
      document.querySelectorAll(`.${SLOT_CLASS}, .${DOCK_CLASS}, .${POPOVER_CLASS}`).forEach((n) => n.remove());

      slotEl = document.createElement('div');
      slotEl.className = SLOT_CLASS;
      slotEl.hidden = true;
      slotEl.setAttribute('data-ag-no-i18n', '');
      dockEl = document.createElement('div');
      dockEl.className = DOCK_CLASS;
      dockEl.setAttribute('role', 'button');
      dockEl.setAttribute('tabindex', '0');
      dockEl.setAttribute('aria-label', '查看 5 小时与每周 Token 额度');
      dockEl.setAttribute('data-ag-no-i18n', '');
      dockEl.setAttribute('data-open', '0');

      modelDot = document.createElement('span');
      modelDot.className = 'ag-qr-model-dot';
      modelDot.setAttribute('aria-hidden', 'true');

      const box5h = document.createElement('div');
      box5h.className = 'ag-qr-ring-box is-5h';
      dockRing5h = createRingDom(28, 11.4, 2.3, true);
      box5h.appendChild(dockRing5h.svg);
      box5h.appendChild(dockRing5h.numEl);

      const boxWeek = document.createElement('div');
      boxWeek.className = 'ag-qr-ring-box is-week';
      dockRingWeek = createRingDom(20, 7.8, 2.0, true);
      boxWeek.appendChild(dockRingWeek.svg);
      boxWeek.appendChild(dockRingWeek.numEl);

      dockEl.appendChild(box5h);
      dockEl.appendChild(boxWeek);

      dockEl.appendChild(modelDot);
      slotEl.appendChild(dockEl);

      dockEl.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openPopover();
      }, { signal: dockEvents.signal });
      dockEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openPopover();
        }
      }, { signal: dockEvents.signal });

      cachedLight = detectLightTheme();
      syncActiveModel();
      updateDockVisuals();

      document.addEventListener('pointerdown', onDocPointerDown, false);
      document.addEventListener('keydown', onKeyDown, false);
      document.addEventListener('click', onPossibleModelChange, true);
      document.addEventListener('keydown', onPossibleModelKey, true);
      window.addEventListener('popstate', onPossibleModelChange, false);
      window.addEventListener('resize', onResize, { passive: true });

      if (typeof ResizeObserver === 'function') {
        resizeObs = new ResizeObserver(scheduleDockPosition);
        resizeObs.observe(dockEl);
      }
      document.addEventListener('scroll', onResize, { capture: true, passive: true });

      if (typeof MutationObserver === 'function') {
        layoutObs = new MutationObserver((records) => {
          if (records.some(({ target }) => !slotEl.contains(target) && !popoverEl?.contains(target))) {
            scheduleDockPosition();
          }
        });
        layoutObs.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'data-state', 'data-testid'],
        });
        themeObs = new MutationObserver(scheduleThemeCheck);
        themeObs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'data-ag-cs-palette'],
        });
        if (document.body) {
          themeObs.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'data-agy-theme'],
          });
        }
      }

      applyDockPosition();

      try {
        if (window.matchMedia) {
          mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
          if (typeof mediaQuery.addEventListener === 'function') {
            mediaQuery.addEventListener('change', onColorSchemeChange);
          }
        }
      } catch {}

      refreshNow(false);
      retryTimer = setTimeout(() => {
        if (!destroyed) {
          scheduleDockPosition();
          refreshNow(false);
        }
      }, 2800);

      pollTimer = setInterval(() => {
        if (destroyed) return;
        updateDockVisuals();
        refreshNow(false);
      }, POLL_MS);

      modelPollTimer = setInterval(() => {
        syncActiveModel();
        if (!layoutObs || !resizeObs) scheduleDockPosition();
      }, MODEL_WATCH_MS);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      document.removeEventListener('DOMContentLoaded', mount);
      document.removeEventListener('scroll', onResize, true);
      dockEvents.abort();
      layoutObs?.disconnect();
      layoutObs = null;
      if (pollTimer) clearInterval(pollTimer);
      if (modelPollTimer) clearInterval(modelPollTimer);
      clearModelSyncTimers();
      if (retryTimer) clearTimeout(retryTimer);
      if (popCloseTimer) clearTimeout(popCloseTimer);
      if (posRaf) cancelAnimationFrame(posRaf);
      if (themeRaf) cancelAnimationFrame(themeRaf);
      if (resizeObs) {
        try { resizeObs.disconnect(); } catch {}
        resizeObs = null;
      }
      if (themeObs) {
        try { themeObs.disconnect(); } catch {}
        themeObs = null;
      }
      if (modelBtnObs) {
        try { modelBtnObs.disconnect(); } catch {}
        modelBtnObs = null;
      }
      observedModelBtn = null;
      if (mediaQuery && typeof mediaQuery.removeEventListener === 'function') {
        try { mediaQuery.removeEventListener('change', onColorSchemeChange); } catch {}
        mediaQuery = null;
      }
      document.removeEventListener('pointerdown', onDocPointerDown, false);
      document.removeEventListener('keydown', onKeyDown, false);
      document.removeEventListener('click', onPossibleModelChange, true);
      document.removeEventListener('keydown', onPossibleModelKey, true);
      window.removeEventListener('popstate', onPossibleModelChange, false);
      window.removeEventListener('resize', onResize);
      closePopover(true);
      slotEl?.remove();
      slotEl = dockEl = modelDot = dockRing5h = dockRingWeek = sidebarEl = layoutTarget = null;
      const st = document.getElementById(STYLE_ID);
      if (st) st.remove();
      const gf = document.getElementById(GFONT_LINK_ID);
      if (gf) gf.remove();
    }

    if (document.body) {
      mount();
    } else {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
    }

    return {
      version: '1.2.0',
      refresh: () => refreshNow(true),
      destroy,
    };
  }

  root.__agQuotaRings = createInstance();
})(typeof globalThis !== 'undefined' ? globalThis : window);
