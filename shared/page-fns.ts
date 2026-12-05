/**
 * shared/page-fns.ts — the ONE function that runs inside a page for every
 * DOM-touching command.
 *
 * MUST be self-contained: `chrome.scripting.executeScript` serializes it to
 * source, so it may not close over anything from this module. That constraint is
 * exactly why every op lives in one function instead of ten — the shared
 * helpers below (`deepQuery` above all) can then be written once and are
 * automatically used by every op.
 *
 * `deepQuery` is the reason this file exists. `snapshot` deliberately walks open
 * shadow roots and stamps `data-mcp-ref` on what it finds there, but every
 * action used to resolve that ref with a plain `document.querySelector`, which
 * cannot cross a shadow boundary. So the snapshot advertised elements that no
 * click could ever reach — a structural dead end on every web-component site.
 * One resolver, used by every op, is what closes it.
 */

/** Ops the page-side dispatcher understands. */
export type PageOpName =
  | 'probe'
  | 'text'
  | 'html'
  | 'click'
  | 'check'
  | 'type'
  | 'focus'
  | 'point'
  | 'hover'
  | 'select'
  | 'measure'
  | 'scroll'
  | 'storage'
  | 'waitSelector'
  | 'waitFor';

export interface PageOpArgs {
  op: PageOpName;
  selector?: string | null;
  text?: string;
  clear?: boolean;
  /** type: send keydown/keypress/keyup around each character. */
  keyEvents?: boolean;
  /** type: press Enter after the text (submits the field's form like a person would). */
  pressEnter?: boolean;
  /** check: the state a checkbox/radio should end up in. */
  checked?: boolean;
  outer?: boolean;
  values?: string[];
  x?: number | null;
  y?: number | null;
  deltaX?: number | null;
  deltaY?: number | null;
  storageOp?: string;
  key?: string | null;
  value?: string | null;
  session?: boolean;
  textContains?: string | null;
  gone?: boolean;
  timeoutMs?: number;
  interval?: number;
}

/** How long a selector-scoped read (get_text, get_html, screenshot) waits for
 *  its element. Short on purpose: it covers the click-then-read race without
 *  making a genuinely wrong selector slow to report. Longer waits: wait_for. */
export const READ_WAIT_MS = 1_500;

/**
 * Runs IN THE PAGE (or in one frame of it). Returns a plain JSON-able object;
 * `found: false` means the selector matched nothing, which the caller renders as
 * SELECTOR_NOT_FOUND. Never throws across the boundary — a page that blows up
 * inside an op is reported as `{ ok: false, error }`.
 */
export function pageOp(a: PageOpArgs): unknown {
  // -- shared helpers (must stay INSIDE: this function is serialized alone) --

  /** querySelector that descends into open shadow roots, breadth-ish first. */
  const deepQuery = (sel: string): Element | null => {
    const roots: Array<Document | ShadowRoot> = [document];
    const seen = new Set<Document | ShadowRoot>();
    while (roots.length > 0) {
      const root = roots.shift() as Document | ShadowRoot;
      if (seen.has(root)) continue;
      seen.add(root);
      let hit: Element | null = null;
      try {
        hit = root.querySelector(sel);
      } catch {
        return null; // malformed selector — same answer for every root
      }
      if (hit) return hit;
      let hosts: Element[] = [];
      try {
        hosts = Array.from(root.querySelectorAll('*'));
      } catch {
        hosts = [];
      }
      for (const host of hosts) {
        const sr = (host as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
        if (sr && !seen.has(sr)) roots.push(sr);
      }
    }
    return null;
  };

  /**
   * Where this frame sits inside the TOP document, so a CDP mouse event (which
   * is dispatched in top-viewport coordinates) lands on an element that lives in
   * an iframe. `window.frameElement` is readable only when the parent is
   * same-origin, so a cross-origin ancestor yields `exact: false` and the caller
   * falls back to a synthetic click rather than clicking the wrong pixel.
   */
  const frameOffset = (): { dx: number; dy: number; exact: boolean; scrollX: number; scrollY: number } => {
    let dx = 0;
    let dy = 0;
    let win: Window = window;
    try {
      while (win.parent && win.parent !== win) {
        const fe = win.frameElement as HTMLElement | null;
        if (!fe) return { dx, dy, exact: false, scrollX: window.scrollX, scrollY: window.scrollY };
        const r = fe.getBoundingClientRect();
        dx += r.left;
        dy += r.top;
        win = win.parent;
      }
    } catch {
      return { dx, dy, exact: false, scrollX: window.scrollX, scrollY: window.scrollY };
    }
    return { dx, dy, exact: true, scrollX: win.scrollX, scrollY: win.scrollY };
  };

  const sel = typeof a.selector === 'string' && a.selector.length > 0 ? a.selector : null;

  /**
   * Selectors for elements that look like what a missed selector was after, so
   * a SELECTOR_NOT_FOUND tells the caller what IS there instead of leaving it to
   * guess again. Matches the id, class and attribute-value words in the selector
   * against ids, classes, names, test ids and aria-labels on the page.
   */
  const suggest = (missed: string): string[] => {
    const words = Array.from(
      new Set((missed.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []).filter((w) => !/^(div|span|button|input|nth-child|not|has|first|last|type|data|aria)$/.test(w))),
    );
    if (words.length === 0) return [];
    const esc = (v: string): string => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(v) : v.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
    const out: string[] = [];
    const add = (s: string): void => {
      if (s !== missed && !out.includes(s)) out.push(s);
    };
    let nodes: Element[] = [];
    try {
      nodes = Array.from(document.querySelectorAll('[id],[class],[name],[data-testid],[aria-label]')).slice(0, 5_000);
    } catch {
      return [];
    }
    for (const node of nodes) {
      if (out.length >= 5) break;
      const hit = (v: string | null): boolean => !!v && words.some((w) => v.toLowerCase().includes(w));
      if (hit(node.id)) add(`#${esc(node.id)}`);
      else if (hit(node.getAttribute('data-testid'))) add(`[data-testid="${node.getAttribute('data-testid')}"]`);
      else if (hit(node.getAttribute('name'))) add(`${node.tagName.toLowerCase()}[name="${node.getAttribute('name')}"]`);
      else if (hit(node.getAttribute('aria-label'))) add(`${node.tagName.toLowerCase()}[aria-label="${node.getAttribute('aria-label')}"]`);
      else {
        const cls = Array.from(node.classList).find((c) => hit(c));
        if (cls) add(`${node.tagName.toLowerCase()}.${esc(cls)}`);
      }
    }
    return out;
  };
  /** A miss, with suggestions attached when there was a selector to miss. */
  const miss = (): unknown => (sel ? { found: false, suggestions: suggest(sel) } : { found: false });

  /** Set a value the way React/Vue see it (they patch the instance setter). */
  const setValue = (node: HTMLInputElement | HTMLTextAreaElement, next: string): void => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set;
    if (setter) setter.call(node, next);
    else node.value = next;
    node.dispatchEvent(new Event('input', { bubbles: true }));
  };

  /**
   * Clear a contenteditable host. `setValue` cannot: a div has no `value`
   * setter, so it assigns a meaningless JS property and the visible text
   * survives - which is why `clear` silently did nothing on every rich editor
   * (X, Reddit, LinkedIn) and new text landed beside the old.
   *
   * execCommand is deprecated but remains the only call that emits the
   * beforeinput/input pair React, Quill and Lexical listen for. Assigning
   * textContent leaves their internal model stale and the old text returns on
   * the next keystroke.
   */
  const clearEditable = (host: HTMLElement): void => {
    host.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(host);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete');
  };

  /** Put the caret at the end of a contenteditable so text appends, not prepends. */
  const caretToEnd = (host: HTMLElement): void => {
    host.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(host);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  };

  /** The op proper, against an element already resolved (or null). */
  const perform = (el: HTMLElement | null): unknown => {
    const missing = sel !== null && el === null;

    switch (a.op) {
      case 'probe':
        return { found: true, url: location.href, title: document.title };

      case 'text': {
        if (missing) return { found: false };
        const root = el ?? document.body;
        return { found: true, text: root ? (root as HTMLElement).innerText ?? '' : '' };
      }

      case 'html': {
        if (missing) return { found: false };
        const root = el ?? document.documentElement;
        if (!root) return { found: true, html: '' };
        const outer = a.outer === true || !sel;
        return { found: true, html: outer ? root.outerHTML : (root as HTMLElement).innerHTML };
      }

      case 'click': {
        if (!el) return { found: false };
        el.scrollIntoView({ block: 'center' });
        // A bare el.click() skips what a real click sends first: menus built on
        // pointerdown/mousedown (most component libraries) never open, and the
        // element never takes focus, so a following press() lands elsewhere.
        const r = el.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
        const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
        const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
        el.dispatchEvent(new Pointer('pointerdown', { ...at, ...pointer, buttons: 1 }));
        const focusIt = el.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }));
        if (focusIt && el.isConnected && el.matches('input, select, textarea, button, a[href], [tabindex], [contenteditable]:not([contenteditable="false"])')) {
          (el as HTMLElement).focus({ preventScroll: true });
        }
        el.dispatchEvent(new Pointer('pointerup', { ...at, ...pointer, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...at, buttons: 0 }));
        el.click();
        return { found: true };
      }

      case 'check': {
        if (!el) return { found: false };
        // Click only when the state differs: a click toggles, so clicking an
        // already-checked box to "check" it would clear it.
        const box = el as HTMLInputElement;
        if (box.checked !== (a.checked !== false)) {
          el.scrollIntoView({ block: 'center' });
          el.click();
        }
        return { found: true, checked: box.checked };
      }

      case 'type': {
        if (!el) return { found: false };
        // Rich editors (every social composer) are contenteditable, not inputs.
        if (el.isContentEditable) {
          if (a.clear) clearEditable(el);
          else caretToEnd(el);
          if (a.text) document.execCommand('insertText', false, a.text);
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { found: true };
        }
        const node = el as HTMLInputElement | HTMLTextAreaElement | null;
        if (!node) return { found: false };
        node.focus();
        if (a.keyEvents) {
          // One character at a time, each inside its own key events, for pages
          // that react to keystrokes rather than to the value.
          if (a.clear) setValue(node, '');
          for (const ch of a.text ?? '') {
            const ev = { key: ch, bubbles: true, cancelable: true };
            const go = node.dispatchEvent(new KeyboardEvent('keydown', ev));
            if (go && node.dispatchEvent(new KeyboardEvent('keypress', ev))) setValue(node, (node.value ?? '') + ch);
            node.dispatchEvent(new KeyboardEvent('keyup', ev));
          }
        } else {
          setValue(node, (a.clear ? '' : node.value ?? '') + (a.text ?? ''));
        }
        node.dispatchEvent(new Event('change', { bubbles: true }));
        if (a.pressEnter) {
          const ev = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          const go = node.dispatchEvent(new KeyboardEvent('keydown', ev)) && node.dispatchEvent(new KeyboardEvent('keypress', ev));
          node.dispatchEvent(new KeyboardEvent('keyup', ev));
          // Synthetic key events never trigger implicit submission; do what the
          // browser would for Enter in a single-line field of a form.
          if (go && node instanceof HTMLInputElement && node.form) node.form.requestSubmit();
        }
        return { found: true };
      }

      case 'focus': {
        if (!el) return { found: false };
        // trustedType() clears through this op before sending real keystrokes,
        // so contenteditable has to be handled here too or `trusted: true`
        // appends to whatever was already in the box.
        if (el.isContentEditable) {
          el.focus();
          if (a.clear) {
            clearEditable(el);
            // The editor re-renders after the delete and drops the selection.
            // trustedType() sends CDP Input.insertText straight after this, and
            // without a caret to land on the keystrokes go nowhere — the box
            // ends up cleared but empty.
            caretToEnd(el);
          }
          return { found: true };
        }
        const node = el as HTMLInputElement | HTMLTextAreaElement | null;
        if (!node) return { found: false };
        node.focus();
        if (a.clear) setValue(node, '');
        return { found: true };
      }

      case 'point': {
        if (!el) return { found: false };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const off = frameOffset();
        return {
          found: true,
          x: r.left + r.width / 2 + off.dx,
          y: r.top + r.height / 2 + off.dy,
          // false => this frame's coordinates cannot be mapped to the top viewport.
          exact: off.exact,
        };
      }

      case 'hover': {
        if (!el) return { found: false };
        // Fallback only: the extension moves the real mouse first, which is the
        // only thing that applies CSS :hover. Send the full event set listeners use.
        const r = el.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
        const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
        el.dispatchEvent(new Pointer('pointerover', { ...at, ...pointer }));
        el.dispatchEvent(new Pointer('pointerenter', { ...at, ...pointer, bubbles: false }));
        el.dispatchEvent(new MouseEvent('mouseover', at));
        el.dispatchEvent(new MouseEvent('mouseenter', { ...at, bubbles: false }));
        el.dispatchEvent(new Pointer('pointermove', { ...at, ...pointer }));
        el.dispatchEvent(new MouseEvent('mousemove', at));
        return { found: true };
      }

      case 'select': {
        const node = el as unknown as HTMLSelectElement | null;
        if (!node || !node.options) return { found: false };
        const want = new Set(a.values ?? []);
        let matched = false;
        for (const opt of Array.from(node.options)) {
          const on = want.has(opt.value) || want.has(opt.label) || want.has(opt.text);
          opt.selected = on;
          if (on) matched = true;
        }
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        return { found: true, matched };
      }

      case 'measure': {
        const d = document.documentElement;
        const dims = {
          w: window.innerWidth,
          h: window.innerHeight,
          fullW: Math.max(d.scrollWidth, d.clientWidth),
          fullH: Math.max(d.scrollHeight, d.clientHeight),
          dpr: window.devicePixelRatio || 1,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
        };
        if (!sel) return { found: true, dims, element: null, missing: false };
        if (!el) return { found: true, dims, element: null, missing: true };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const off = frameOffset();
        // viewport rect + this frame's offset + the TOP document's scroll ->
        // document coordinates of the page the screenshot actually captures.
        return {
          found: true,
          dims,
          element: {
            x: r.left + off.dx + off.scrollX,
            y: r.top + off.dy + off.scrollY,
            w: r.width,
            h: r.height,
          },
          missing: false,
          exact: off.exact,
        };
      }

      case 'scroll': {
        if (el) el.scrollIntoView({ block: 'center' });
        else if (a.x != null || a.y != null) window.scrollTo(a.x ?? 0, a.y ?? 0);
        else window.scrollBy(a.deltaX ?? 0, a.deltaY ?? 0);
        return { found: !missing };
      }

      case 'storage': {
        const store = a.session ? window.sessionStorage : window.localStorage;
        const op = a.storageOp;
        if (op === 'set') {
          store.setItem(String(a.key), String(a.value ?? ''));
          return { found: true, ok: true };
        }
        if (op === 'remove') {
          store.removeItem(String(a.key));
          return { found: true, ok: true };
        }
        if (op === 'clear') {
          store.clear();
          return { found: true, ok: true };
        }
        if (a.key) return { found: true, ok: true, value: store.getItem(a.key) };
        const entries: Record<string, string> = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k) entries[k] = store.getItem(k) ?? '';
        }
        return { found: true, ok: true, entries };
      }

      // -- the two polling ops: one injection that resolves in-page, rather than
      //    one executeScript round-trip per tick --
      case 'waitSelector': {
        const deadline = Date.now() + (a.timeoutMs ?? 5_000);
        const every = a.interval ?? 120;
        return new Promise<unknown>((resolve) => {
          const tick = (): void => {
            if (sel && deepQuery(sel)) return resolve({ found: true });
            if (Date.now() > deadline) return resolve(miss());
            setTimeout(tick, every);
          };
          tick();
        });
      }

      case 'waitFor': {
        const deadline = Date.now() + (a.timeoutMs ?? 30_000);
        const every = a.interval ?? 150;
        const want = typeof a.textContains === 'string' && a.textContains.length > 0 ? a.textContains : null;
        const gone = a.gone === true;
        return new Promise<unknown>((resolve) => {
          const hit = (): boolean => {
            let present: boolean;
            if (sel) present = !!deepQuery(sel);
            else if (want) present = (document.body?.innerText ?? '').includes(want);
            else present = true;
            return gone ? !present : present;
          };
          const tick = (): void => {
            if (hit()) return resolve({ found: true, matched: true });
            if (Date.now() > deadline) return resolve({ found: true, matched: false });
            setTimeout(tick, every);
          };
          tick();
        });
      }

      default:
        return { found: false, error: `unknown page op: ${String(a.op)}` };
    }
  };

  const el = sel ? (deepQuery(sel) as HTMLElement | null) : null;

  // Element ops wait for their target IN THIS SAME injection when `timeoutMs`
  // is set: a not-yet-rendered button costs a few in-page ticks, not a second
  // executeScript round-trip (the old waitSelector-then-act pair).
  const waits =
    a.op === 'click' ||
    a.op === 'type' ||
    a.op === 'focus' ||
    a.op === 'point' ||
    a.op === 'hover' ||
    a.op === 'select' ||
    a.op === 'text' ||
    a.op === 'html';
  if (waits && sel && !el && a.timeoutMs && a.timeoutMs > 0) {
    const deadline = Date.now() + a.timeoutMs;
    const every = a.interval ?? 120;
    return new Promise<unknown>((resolve) => {
      const tick = (): void => {
        const hit = deepQuery(sel) as HTMLElement | null;
        if (hit) return resolve(perform(hit));
        if (Date.now() > deadline) return resolve(miss());
        setTimeout(tick, every);
      };
      setTimeout(tick, every);
    });
  }
  const result = perform(el) as { found?: unknown } | Promise<unknown>;
  if (sel && !el && result && !(result instanceof Promise) && result.found === false) return miss();
  return result;
}
