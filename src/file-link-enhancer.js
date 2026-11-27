(() => {
  const responseSelector = [
    '[data-testid="conversation-view"]',
    '[data-testid="planner-response-text"]',
    '[data-testid="agent-response"]',
    '.markdown-body',
  ].join(', ');
  const fileAttributes = ['data-uri', 'href', 'data-href', 'data-url', 'data-file-url', 'data-file-path', 'data-path', 'data-file'];
  const marker = 'data-ag-file-enhanced';
  const renderedLinkSelector = [
    'button[data-uri^="file://" i]',
    'a[href^="file://" i]',
  ].join(', ');
  const fileSelector = [
    renderedLinkSelector,
    ...fileAttributes.map((name) => `[${name}^="file://" i]`),
  ].join(', ');
  const fileManager = /^Win/i.test(globalThis.navigator?.platform ?? '') ? 'File Explorer' : 'Finder';
  let unmount;

  function destroy() {
    unmount?.();
    unmount = undefined;
  }

  function mount({ baseUrl, token }) {
    const endpoint = new URL('/open', baseUrl);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
      || endpoint.username || endpoint.password || typeof token !== 'string' || !token) {
      throw new TypeError('Expected a loopback HTTP baseUrl and a nonempty token');
    }
    destroy();

    const inFlight = new AbortController();
    const entries = new Map();
    const style = document.createElement('style');
    style.id = 'ag-file-opener-style';
    style.textContent = `
      .ag-file-actions {
        display: inline-flex;
        align-items: baseline;
        gap: .15em;
        margin-inline-start: .22em;
        white-space: nowrap;
        vertical-align: baseline;
      }
      .ag-file-actions > button {
        appearance: none;
        background: transparent;
        border: 0;
        border-radius: .2em;
        color: var(--vscode-foreground, inherit);
        cursor: pointer;
        font: inherit;
        font-size: .78em;
        line-height: 1;
        padding: .2em;
        opacity: .75;
      }
      .ag-file-actions > button:hover,
      .ag-file-actions > button:focus-visible {
        background: var(--vscode-toolbar-hoverBackground, transparent);
        opacity: 1;
      }
    `;
    (document.head ?? document.documentElement).append(style);

    async function send(path, mode, feedback, label) {
      feedback.title = label;
      feedback.animate?.([{ opacity: .35 }, { opacity: 1 }], { duration: 200 });
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ path, mode }),
          signal: inFlight.signal,
        });
        if (!response.ok) throw new Error(`File opener returned HTTP ${response.status}`);
        const result = await response.json();
        if (result.guarded && mode === 'open') {
          feedback.title = `Revealed in ${fileManager} for safety`;
        }
      } catch (error) {
        if (!inFlight.signal.aborted) {
          feedback.title = error.message;
          console.warn('[AGY File Opener]', error);
        }
      }
    }

    function getFileUrl(element) {
      if (!element.matches(fileSelector) || !element.closest(responseSelector)) return;
      // A card with a rendered file link is handled by that link.
      if (!element.matches(renderedLinkSelector) && element.querySelector(renderedLinkSelector)) return;
      return fileAttributes.map((name) => element.getAttribute(name))
        .find((value) => /^file:\/\//i.test(value ?? ''));
    }

    function enhance(element) {
      const previous = entries.get(element);
      const markedAncestor = element.parentElement?.closest(`[${marker}="1"]`);
      const url = !markedAncestor && getFileUrl(element);
      if (!previous && element.getAttribute(marker) === '1') return;
      const anchor = element.closest('bdi.context-scope-mention') ?? element;
      if (previous && previous.url === url) {
        if (anchor !== previous.anchor || anchor.parentElement !== previous.actions.parentElement
          || anchor.nextSibling?.className !== 'ag-file-actions') {
          anchor.after(previous.actions);
          previous.anchor = anchor;
        }
        return;
      }
      previous?.cleanup();
      if (!url) return;

      const actions = document.createElement('span');
      actions.className = 'ag-file-actions';
      const hasLine = /#L\d+/.test(url);
      function addButton(text, label, mode) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void send(url, mode, button, label);
        }, { capture: true, signal: inFlight.signal });
        actions.append(button);
      }
      if (hasLine) addButton('↗', 'Open in default app', 'open');
      addButton('📂', `Reveal in ${fileManager}`, 'reveal');

      function intercept(event) {
        const control = event.target.closest?.('button, input, select, textarea, [contenteditable="true"]');
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
          || (control && control !== element && element.contains(control))) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void send(url, 'open', actions, '');
      }

      if (!hasLine) element.addEventListener('click', intercept, true);
      anchor.after(actions);
      element.setAttribute(marker, '1');
      entries.set(element, {
        url,
        anchor,
        actions,
        cleanup() {
          element.removeEventListener('click', intercept, true);
          actions.remove();
          element.removeAttribute(marker);
          entries.delete(element);
        },
      });
    }

    function scan(root) {
      if (root.nodeType === Node.ELEMENT_NODE) enhance(root);
      root.querySelectorAll?.(fileSelector).forEach(enhance);
    }

    scan(document);
    const observer = new MutationObserver((mutations) => {
      for (const [element, entry] of entries) {
        if (!element.isConnected) entry.cleanup();
      }
      for (const mutation of mutations) {
        const card = mutation.target.closest?.(fileSelector);
        const parentCard = card?.parentElement?.closest(fileSelector);
        if (parentCard) enhance(parentCard);
        if (card) enhance(card);
        if (mutation.type === 'attributes') {
          scan(mutation.target);
          mutation.target.querySelectorAll(`[${marker}]`).forEach(enhance);
        } else {
          mutation.addedNodes.forEach(scan);
        }
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...fileAttributes, 'class', 'data-testid'],
    });

    unmount = () => {
      observer.disconnect();
      inFlight.abort();
      for (const entry of entries.values()) entry.cleanup();
      style.remove();
    };
  }

  window.__agFileOpener?.destroy?.();
  window.__agFileOpener = { mount, destroy };
})();
