/**
 * extension/src/sw/executor.ts — executes wire commands against the real Chrome
 * using chrome.tabs + chrome.scripting (NOT chrome.debugger).
 *
 * Why scripting and not debugger: no "is being debugged" banner, no conflict
 * with other CDP clients, and reads run in an ISOLATED world so page CSP can't
 * block them. Trade-off: clicks/typing are synthetic DOM events, not OS-level
 * trusted input. A trusted-input chrome.debugger backend is a documented future
 * upgrade (see docs/BLUEPRINT.md §10).
 *
 * Tab handles are minted `ext:<session>:<chromeTabId>` so a handle from a prior
 * service-worker session is rejected (STALE/TARGET_GONE) rather than mis-routed.
 */

import {
  drawTimeoutMs,
  type CommandFrame,
  type FillFieldOp,
  type WireMethod,
  type WirePolicy,
} from '../../../shared/protocol';
import { evaluatePolicy, isDomainAllowed, hostOf } from '../../../shared/policy';
import { runFillFields } from '../../../shared/fill-form';
import { inferDownloadName, sanitizeDownloadName } from '../../../shared/download';
import { collectSnapshot } from '../../../shared/snapshot';
import { pageOp, READ_WAIT_MS, type PageOpArgs } from '../../../shared/page-fns';
import { OBSERVER_GLOBAL, readObservers } from '../../../shared/observers';
import {
  DEFAULT_JPEG_QUALITY,
  DEFAULT_SCREENSHOT_FORMAT,
  DEFAULT_SCREENSHOT_SCALE,
  planScreenshot,
  MAX_CAPTURE_PX,
  type ElementRect,
  type PageDims,
  type ScreenshotFormat,
} from '../../../shared/screenshot';
import { KeyedMutex } from '../../../shared/mutex';
import { proxyStatus } from './proxy';
import { requireSitePermission, requireFeaturePermission } from './browser-permissions';

import { CmdError } from './cmd-error';
export { CmdError } from './cmd-error';

/** Max time we wait for a download to finish before reporting failure. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
// Downloads are fetched by the extension without page cookies. Buffering is
// bounded because MV3 service workers cannot write a response stream to disk.
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Resolve when download `id` reaches state `complete`; reject on `interrupted`
 * or timeout. We poll via `chrome.downloads.search` on every change (and once
 * immediately, in case a cached download finished before the listener attached).
 */
function waitForDownloadComplete(id: number): Promise<chrome.downloads.DownloadItem> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(
      () => settle(() => reject(new CmdError('DOWNLOAD_FAILED', 'download timed out'))),
      DOWNLOAD_TIMEOUT_MS,
    );
    const check = async (): Promise<void> => {
      const [item] = await chrome.downloads.search({ id });
      if (!item) return;
      if (item.state === 'complete') settle(() => resolve(item));
      else if (item.state === 'interrupted') {
        settle(() => reject(new CmdError('DOWNLOAD_FAILED', `download interrupted: ${item.error ?? 'unknown'}`)));
      }
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta): void => {
      if (delta.id === id) void check();
    };
    chrome.downloads.onChanged.addListener(onChanged);
    void check();
  });
}

const SESSION = crypto.randomUUID();
const CONTENT_SCHEME = /^(https?|file):/i;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Serializes per-tab debugger sessions (key `dbg:<tabId>`) and the tab_new
 * blank-tab claim (key `tab_new`). Same key → one-at-a-time; different tabs run
 * in parallel.
 */
const locks = new KeyedMutex();

/** Tab ids already handed out by tab_new this SW session — excluded from blank
 *  reuse so two concurrent tab_new calls can never claim the same tab. */
const claimedTabs = new Set<number>();

function mint(tabId: number): string {
  return `ext:${SESSION}:${tabId}`;
}

function parseTabId(wire: string): number {
  const parts = wire.split(':');
  if (parts.length !== 3 || parts[0] !== 'ext') throw new CmdError('TARGET_GONE', `malformed tab handle: ${wire}`);
  if (parts[1] !== SESSION) throw new CmdError('TARGET_GONE', 'tab handle is from a previous session; call tabs_list again');
  const id = Number(parts[2]);
  if (!Number.isInteger(id)) throw new CmdError('TARGET_GONE', `bad tab id: ${wire}`);
  return id;
}

/**
 * Tabs mcp-browser-extension created, so tab_new can reuse its own blank tabs without ever
 * touching one of the person's. Kept in session storage: it survives the service
 * worker being evicted, and is cleared when the browser closes (tab ids are
 * per-session anyway).
 */
async function openedByUs(): Promise<Set<number>> {
  try {
    const { agentTabs } = await chrome.storage.session.get('agentTabs');
    return new Set(Array.isArray(agentTabs) ? (agentTabs as number[]) : []);
  } catch {
    return new Set();
  }
}

async function rememberOpenedByUs(id: number, present: Set<number>): Promise<void> {
  const ours = await openedByUs();
  ours.add(id);
  // Drop tabs that have since closed, so the list stays small.
  const live = [...ours].filter((t) => t === id || present.has(t));
  await chrome.storage.session.set({ agentTabs: live }).catch(() => undefined);
}

async function currentTabId(): Promise<number> {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id !== undefined) return active.id;
  const [any] = await chrome.tabs.query({ active: true });
  if (any?.id !== undefined) return any.id;
  throw new CmdError('NO_TARGET', 'no active tab to operate on');
}

async function targetTab(cmd: CommandFrame): Promise<number> {
  return cmd.tabId ? parseTabId(cmd.tabId) : currentTabId();
}

/** Methods that act on no particular tab (or create one), so there is nothing
 *  to resolve up front. */
const TABLESS: ReadonlySet<WireMethod> = new Set<WireMethod>(['tabs_list', 'tab_new', 'ping_probe', 'site_check', 'download_file', 'proxy_status']);

/**
 * Resolve the Chrome tab a command operates on ONCE, up front. The router
 * gates on it, the executor acts on it, and the result frame reports its URL
 * — three consumers, one `chrome.tabs.query`. `null` for tabless methods.
 * Throws TARGET_GONE for a stale/malformed handle so the caller gets that, not
 * a baffling policy denial against an empty URL.
 */
export async function resolveTab(cmd: CommandFrame): Promise<number | null> {
  if (cmd.method === 'download_file' && typeof cmd.params.url !== 'string') return targetTab(cmd);
  if (TABLESS.has(cmd.method)) return null;
  return targetTab(cmd);
}

/**
 * The URL the policy gate should evaluate for `cmd`: the DESTINATION for
 * `navigate`, otherwise the target/active tab's current URL. Returns '' if it
 * can't be resolved — the gate treats that as not-allowlisted (fail-closed).
 */
export async function urlForCommand(cmd: CommandFrame, tab: number | null): Promise<string> {
  if (cmd.method === 'navigate') {
    const u = cmd.params.url;
    return typeof u === 'string' ? u : '';
  }
  // A download by URL fetches from that URL with the person's cookies, so the
  // URL is what must be allowed, not the tab the agent happens to be on.
  if (cmd.method === 'download_file' && typeof cmd.params.url === 'string') return cmd.params.url;
  return observedTabUrl(cmd, tab);
}

/**
 * Where the target tab actually IS, read straight from `chrome.tabs` — no round
 * trip, we are inside the browser. Unlike `urlForCommand` this never substitutes
 * a navigate DESTINATION, so it reports the post-redirect landing URL; the server
 * caches it to gate the NEXT call without asking for the tab list again.
 * '' when the tab is gone (tab_close) or Chrome won't reveal its URL.
 * `tab` is the id `resolveTab` produced; null means "resolve now" (tab_new's
 * result is the tab it just created/activated).
 */
export async function observedTabUrl(cmd: CommandFrame, tab: number | null): Promise<string> {
  try {
    const tabId = tab ?? (await targetTab(cmd));
    const t = await chrome.tabs.get(tabId);
    return t.url ?? '';
  } catch {
    return '';
  }
}

/**
 * Which frames an injection targets. `undefined` = the top frame only, which is
 * the default and the historical behaviour. A list restricts to exactly those
 * frame ids; every id in it has already been policy-checked against that
 * frame's own URL by `ChromeExecutor.frames()`.
 */
type FrameIds = number[] | undefined;

function scriptTarget(tabId: number, frameIds: FrameIds): chrome.scripting.InjectionTarget {
  return frameIds && frameIds.length > 0 ? { tabId, frameIds } : { tabId };
}

async function execInTab<T>(
  tabId: number,
  func: (...args: unknown[]) => T,
  args: unknown[] = [],
  world?: 'MAIN' | 'ISOLATED',
  frameIds?: FrameIds,
): Promise<T> {
  const [res] = await chrome.scripting.executeScript({
    target: scriptTarget(tabId, frameIds),
    func: func as (...a: unknown[]) => unknown,
    args,
    world,
  });
  return res?.result as T;
}

/** What one frame returned from a `pageOp` injection. */
interface OpOutcome {
  found: boolean;
  frameId: number;
  [key: string]: unknown;
}

/**
 * Run one `pageOp` in the target frame(s) and pick the frame that actually has
 * the element.
 *
 * With several frames in play "did it work" is per-frame, so the winner is the
 * first frame reporting `found` — an element lives in exactly one of them, and
 * scanning is the whole point of `allFrames`. When nothing matches anywhere we
 * still return a frame's outcome (so the caller reports SELECTOR_NOT_FOUND, not
 * an empty-result crash).
 */
async function execOp(
  tabId: number,
  args: PageOpArgs,
  frameIds?: FrameIds,
  world?: 'MAIN' | 'ISOLATED',
): Promise<OpOutcome> {
  const results = await chrome.scripting.executeScript({
    target: scriptTarget(tabId, frameIds),
    func: pageOp as unknown as (...a: unknown[]) => unknown,
    args: [args as unknown as Record<string, unknown>],
    world,
  });
  const outcomes: OpOutcome[] = results.map((r) => ({
    ...((r.result as Record<string, unknown> | undefined) ?? { found: false }),
    frameId: r.frameId ?? 0,
  })) as OpOutcome[];
  if (outcomes.length === 0) throw new CmdError('TARGET_GONE', 'the page returned no result for this command');
  return outcomes.find((o) => o.found === true) ?? outcomes[0];
}

type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';

function waitUntilOf(cmd: CommandFrame): WaitUntil {
  const w = cmd.params.waitUntil;
  return w === 'domcontentloaded' || w === 'networkidle' ? w : 'load';
}

/**
 * Arm the listeners for a navigation of `tabId`'s top frame BEFORE the caller
 * triggers it, and return a promise that settles when the navigation reaches
 * the requested stage. Event-driven (chrome.webNavigation + chrome.tabs.onUpdated)
 * rather than polling `chrome.tabs.get` every 100ms, so a page that finishes
 * in 40ms costs 40ms, and `domcontentloaded` really does return before the
 * load event (ads, analytics, late images) fires.
 *
 * Terminal signals, in the order they tend to arrive:
 *   - onDOMContentLoaded (frame 0)              -> done for 'domcontentloaded'
 *   - onCompleted (frame 0)                     -> done for 'load'; +quiet for 'networkidle'
 *   - onHistoryStateUpdated / onReferenceFragmentUpdated -> same-document nav: done
 *   - onErrorOccurred (frame 0)                 -> navigation failed/aborted: done
 *   - tabs.onUpdated status 'complete'          -> belt-and-braces (chrome:// error pages)
 * Stage events count only after this navigation commits: the page being left
 * keeps firing its own until then (see the note in the body).
 * On timeout it resolves anyway (the caller reports whatever the tab shows).
 */
interface NavigationWait {
  /** Resolve once the navigation reaches the requested stage (or the timeout). */
  wait(): Promise<void>;
  /** Drop the listeners without waiting — for a trigger that did not navigate. */
  cancel(): void;
}

export function armNavigationWait(tabId: number, waitUntil: WaitUntil, timeoutMs = 30_000, expectedUrl?: string): NavigationWait {
  const start = Date.now();
  const destination = expectedUrl === undefined ? undefined : new URL(expectedUrl).href;
  const NETWORK_QUIET_MS = 500;
  let done: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });

  const isTop = (d: { tabId: number; frameId: number; timeStamp: number }): boolean =>
    d.tabId === tabId && d.frameId === 0 && d.timeStamp >= start - 1;

  // The page being left keeps loading until the new one commits, so its own
  // DOMContentLoaded / load / "complete" can still arrive after we arm. Only a
  // commit seen here proves the document is the new one; stage events count
  // from then on. An error counts once our navigation has started, except the
  // ERR_ABORTED Chrome reports for the earlier load our navigation cut short.
  let started = false;
  let startUrl = '';
  let committed = false;

  const reached = (): void => {
    if (waitUntil === 'networkidle') setTimeout(done, NETWORK_QUIET_MS);
    else done();
  };
  const onBefore = (d: chrome.webNavigation.WebNavigationParentedCallbackDetails): void => {
    if (!isTop(d)) return;
    // A newly created tab can still be loading its initial about:blank when
    // these listeners are armed. Follow only the requested navigation and its
    // redirects, rather than letting that initial document finish this wait.
    if (destination && !started && d.url !== destination) return;
    started = true;
    startUrl = d.url;
    committed = false;
  };
  const onCommitted = (d: chrome.webNavigation.WebNavigationTransitionCallbackDetails): void => {
    if (!isTop(d)) return;
    const redirected = d.transitionQualifiers.some((q) => q === 'server_redirect' || q === 'client_redirect');
    if (destination && (!started || (d.url !== startUrl && !redirected))) return;
    // HTTP redirects can commit a different URL without another before event.
    startUrl = d.url;
    committed = true;
  };
  const onDom = (d: chrome.webNavigation.WebNavigationFramedCallbackDetails): void => {
    if (isTop(d) && committed && (!destination || d.url === startUrl) && waitUntil === 'domcontentloaded') done();
  };
  const onCompleted = (d: chrome.webNavigation.WebNavigationFramedCallbackDetails): void => {
    if (isTop(d) && committed && (!destination || d.url === startUrl)) reached();
  };
  const onSameDoc = (d: chrome.webNavigation.WebNavigationTransitionCallbackDetails): void => {
    if (isTop(d) && (!destination || d.url === destination)) done();
  };
  const onError = (d: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails): void => {
    if (!isTop(d) || !started) return;
    if (/ERR_ABORTED/.test(d.error) && d.url !== startUrl) return;
    done();
  };
  // Belt and braces for pages webNavigation reports oddly (chrome:// error pages).
  const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo): void => {
    if (id === tabId && info.status === 'complete' && committed) reached();
  };

  chrome.webNavigation.onBeforeNavigate.addListener(onBefore);
  chrome.webNavigation.onCommitted.addListener(onCommitted);
  chrome.webNavigation.onDOMContentLoaded.addListener(onDom);
  chrome.webNavigation.onCompleted.addListener(onCompleted);
  chrome.webNavigation.onHistoryStateUpdated.addListener(onSameDoc);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDoc);
  chrome.webNavigation.onErrorOccurred.addListener(onError);
  chrome.tabs.onUpdated.addListener(onUpdated);

  const cleanup = (): void => {
    chrome.webNavigation.onBeforeNavigate.removeListener(onBefore);
    chrome.webNavigation.onCommitted.removeListener(onCommitted);
    chrome.webNavigation.onDOMContentLoaded.removeListener(onDom);
    chrome.webNavigation.onCompleted.removeListener(onCompleted);
    chrome.webNavigation.onHistoryStateUpdated.removeListener(onSameDoc);
    chrome.webNavigation.onReferenceFragmentUpdated.removeListener(onSameDoc);
    chrome.webNavigation.onErrorOccurred.removeListener(onError);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  };

  return {
    async wait(): Promise<void> {
      const timer = setTimeout(done, timeoutMs);
      try {
        await finished;
      } finally {
        clearTimeout(timer);
        cleanup();
      }
    },
    cancel: cleanup,
  };
}

/** Step the page's own session history; false when there is no entry that way. */
async function historyStep(tabId: number, step: -1 | 1): Promise<boolean> {
  const went = await execInTab(
    tabId,
    (d) => {
      const nav = (window as unknown as { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
      const can = nav ? ((d as number) < 0 ? nav.canGoBack : nav.canGoForward) : (d as number) < 0 && history.length > 1;
      if (can) history.go(d as number);
      return can;
    },
    [step],
    'MAIN',
  ).catch(() => false);
  return went === true;
}

/** Resolve a CSS selector from `selector`, or a `ref` (minted by snapshot) to its data attribute. */
function resolveSelector(cmd: CommandFrame): string | undefined {
  const s = cmd.params.selector;
  if (typeof s === 'string' && s.length > 0) return s;
  const ref = cmd.params.ref;
  if (typeof ref === 'string' && ref.length > 0) return `[data-mcp-ref="${ref.replace(/["\\]/g, '\\$&')}"]`;
  return undefined;
}

function selectorOf(cmd: CommandFrame): string | undefined {
  return resolveSelector(cmd);
}

/** How long an element op waits in-page for a not-yet-rendered target. */
const ACTION_WAIT_MS = 5_000;

/** Wait-and-act in ONE injection: `pageOp` polls for the selector itself when
 *  `timeoutMs` is set, then runs the op the moment the element appears. */
const withWait = (a: PageOpArgs): PageOpArgs => ({ ...a, timeoutMs: ACTION_WAIT_MS, interval: 120 });

/** The SELECTOR_NOT_FOUND for a page op that missed, naming any look-alike
 *  elements the page offered so the caller's next try is not a blind guess. */
function notFound(sel: string | undefined, out?: Record<string, unknown>): CmdError {
  const raw = out?.suggestions;
  const similar = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  const hint = similar.length > 0 ? `. Similar elements on the page: ${similar.join(', ')}` : '. Call snapshot to see what is on the page';
  return new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}${hint}`);
}

/** Poll the page for a selector (used where the follow-up is not a page op,
 *  e.g. a CDP DOM.setFileInputFiles). Runs INSIDE the page: one executeScript
 *  that resolves when the element appears or the deadline passes. */
async function waitForSelector(tabId: number, selector: string, frameIds: FrameIds, timeoutMs = ACTION_WAIT_MS): Promise<boolean> {
  const out = await execOp(tabId, { op: 'waitSelector', selector, timeoutMs, interval: 120 }, frameIds);
  return out.found === true;
}

/**
 * How long an attached debugger session lingers after its last op. Attach +
 * detach cost a few hundred ms and flash the "is being debugged" bar, and a
 * screenshot → click → screenshot loop would pay that three times. Within the
 * grace window the next op reuses the session; after it the bar clears.
 */
// Chrome shows its "started debugging this browser" bar while attached, and the
// page shifts each time it comes and goes. An agent's steps are often seconds
// apart, so a short grace made the bar (and the page) jump on nearly every
// action. Stay attached through a working session instead.
const DEBUGGER_GRACE_MS = 60_000;

/** Live debugger sessions keyed by tab, each with its pending detach timer. */
const dbgSessions = new Map<number, { detachTimer: ReturnType<typeof setTimeout> | null }>();

function forgetDebugger(tabId: number): void {
  const s = dbgSessions.get(tabId);
  if (s?.detachTimer) clearTimeout(s.detachTimer);
  dbgSessions.delete(tabId);
}

// Chrome (or the user closing DevTools / the tab) can end a session under us.
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) forgetDebugger(source.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => forgetDebugger(tabId));

function scheduleDetach(tabId: number): void {
  const s = dbgSessions.get(tabId);
  if (!s) return;
  if (s.detachTimer) clearTimeout(s.detachTimer);
  s.detachTimer = setTimeout(() => {
    dbgSessions.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => undefined);
  }, DEBUGGER_GRACE_MS);
}

async function ensureAttached(tabId: number): Promise<void> {
  const s = dbgSessions.get(tabId);
  if (s) {
    if (s.detachTimer) clearTimeout(s.detachTimer);
    s.detachTimer = null;
    return;
  }
  await chrome.debugger.attach({ tabId }, '1.3');
  dbgSessions.set(tabId, { detachTimer: null });
}

const DETACHED_RE = /not attached|no target with given id|detached/i;

/** Chrome refuses chrome.debugger on a tab that holds another extension's page. */
const FOREIGN_EXTENSION_RE = /chrome-extension:\/\/ URL of different extension/i;

/** Password managers (iCloud Passwords, 1Password, LastPass, Bitwarden...) and
 *  writing tools put their own chrome-extension:// iframes into pages, often
 *  inside shadow roots, the moment a login field gets focus. While one is in the
 *  page Chrome refuses chrome.debugger, which every trusted click, type, upload,
 *  draw, screenshot and PDF needs. Those overlays are transient (the extension
 *  re-creates them on the next focus), so remove them and attach again.
 *  Returns the ids of the extensions whose frames were removed. */
async function removeForeignExtensionFrames(tabId: number): Promise<string[]> {
  let results: chrome.scripting.InjectionResult<unknown>[] = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (ownId: string) => {
        const removed: string[] = [];
        const open = (globalThis as unknown as { chrome?: { dom?: { openOrClosedShadowRoot?: (el: HTMLElement) => ShadowRoot | null } } })
          .chrome?.dom?.openOrClosedShadowRoot;
        const shadowOf = (el: Element): ShadowRoot | null => {
          try { return (open && el instanceof HTMLElement ? open(el) : null) ?? el.shadowRoot; } catch { return el.shadowRoot; }
        };
        const walk = (root: Document | ShadowRoot): void => {
          for (const el of Array.from(root.querySelectorAll('*'))) {
            const tag = el.tagName;
            if (tag === 'IFRAME' || tag === 'EMBED' || tag === 'OBJECT' || tag === 'FRAME') {
              const src = el.getAttribute('src') ?? el.getAttribute('data') ?? '';
              const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(src);
              if (match && match[1] !== ownId) {
                removed.push(match[1]);
                el.remove();
                continue;
              }
            }
            const inner = shadowOf(el);
            if (inner) walk(inner);
          }
        };
        walk(document);
        return removed;
      },
      args: [chrome.runtime.id],
    });
  } catch {
    return [];
  }
  return [...new Set(results.flatMap((r) => (Array.isArray(r.result) ? (r.result as string[]) : [])))];
}

function foreignExtensionError(ids: string[]): CmdError {
  const who = ids.length ? `another Chrome extension (${ids.join(', ')})` : 'another Chrome extension';
  return new CmdError('TARGET_GONE',
    `Chrome blocks this action because ${who} has put its own frame into this page - usually a password ` +
    'manager\'s autofill box (iCloud Passwords, 1Password, LastPass, Bitwarden). Close that box (press Escape or ' +
    'click elsewhere on the page) or turn that extension off for this site, then retry.');
}

/** Attach, clearing another extension's injected frames once if Chrome refuses. */
async function attachPastForeignFrames(tabId: number): Promise<void> {
  try {
    await ensureAttached(tabId);
    return;
  } catch (err) {
    if (!FOREIGN_EXTENSION_RE.test(String((err as Error)?.message ?? err))) throw err;
  }
  const removed = await removeForeignExtensionFrames(tabId);
  if (removed.length === 0) throw foreignExtensionError([]);
  try {
    await ensureAttached(tabId);
  } catch (err) {
    if (FOREIGN_EXTENSION_RE.test(String((err as Error)?.message ?? err))) throw foreignExtensionError(removed);
    throw err;
  }
}

/** Longest one debugger op may hold its tab's lock. Chrome can leave a command
 *  unanswered (a background tab that is not painting, a page stuck behind
 *  alert()), and an unbounded wait would queue every later trusted click, type
 *  and screenshot on that tab behind it for good. Below the server's 30s call
 *  timeout so the caller hears why, not just that it timed out. */
const DEBUGGER_OP_MS = 20_000;

/** Settle `work` or reject with TIMEOUT after `ms`, running `onExpire` first. */
async function withinMs<T>(work: Promise<T>, ms: number, what: string, onExpire?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire?.();
      reject(new CmdError('TIMEOUT', `${what} within ${ms / 1000}s; it may be showing a dialog (alert/confirm), busy, or not painting`));
    }, ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Bound one debugger op. Giving up detaches the debugger, which rejects the
 *  command Chrome never answered and frees the tab for the next op. */
function withDeadline<T>(tabId: number, work: Promise<T>, ms: number): Promise<T> {
  return withinMs(work, ms, 'Chrome did not answer for the page', () => {
    forgetDebugger(tabId);
    chrome.debugger.detach({ tabId }).catch(() => undefined);
  });
}

/** Shown when Chrome blocks attaching a local file because file access is off. */
const UPLOAD_FILE_ACCESS_MESSAGE =
  'Chrome blocked attaching the file because file access is off for MCP Browser Extension. ' +
  'Open chrome://extensions, click Details on MCP Browser Extension, switch on "Allow access to file URLs", then retry.';

type UploadData = Array<{ name: string; type: string; data: string }>;

function parseUploadData(raw: unknown): UploadData | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ok = raw.every((f) => f && typeof f === 'object'
    && typeof (f as { name?: unknown }).name === 'string'
    && typeof (f as { type?: unknown }).type === 'string'
    && typeof (f as { data?: unknown }).data === 'string');
  return ok ? (raw as UploadData) : null;
}

/** Put files on a file <input> from their bytes (no file-URL access needed). */
async function attachUploadData(tabId: number, selector: string, files: UploadData): Promise<void> {
  // Same website check the debugger route makes before touching the page.
  await requireSitePermission((await chrome.tabs.get(tabId)).url ?? '', tabId);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string, list: UploadData) => {
      const input = document.querySelector(sel);
      if (!(input instanceof HTMLInputElement) || input.type !== 'file') return 'not-file-input';
      const dt = new DataTransfer();
      for (const f of list) {
        const bin = atob(f.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], f.name, { type: f.type }));
      }
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return 'ok';
    },
    args: [selector, files],
  });
  if (res?.result === 'not-file-input') {
    throw new CmdError('BAD_ARGS', `"${selector}" is not a file input; target the <input type="file"> (snapshot lists it with role "file")`);
  }
  if (res?.result !== 'ok') throw new CmdError('TARGET_GONE', 'the page did not accept the file');
}

/** Run one op against an attached debugger, reusing a session that is still
 *  inside its grace window. Serialized per tab: a second attach on the same tab
 *  throws, and one op's detach would yank the debugger from a concurrent op.
 *  Different tabs still run in parallel. A session that Chrome dropped between
 *  ops is re-attached once, transparently. Each attempt is bounded by
 *  `timeoutMs` (see DEBUGGER_OP_MS) so a hung command cannot hold the lock. */
async function withDebugger<T>(
  tabId: number,
  fn: (target: chrome.debugger.Debuggee) => Promise<T>,
  timeoutMs = DEBUGGER_OP_MS,
  retryDetached = true,
): Promise<T> {
  return locks.run(`dbg:${tabId}`, async () => {
    const target: chrome.debugger.Debuggee = { tabId };
    const once = async (): Promise<T> => {
      await requireSitePermission((await chrome.tabs.get(tabId)).url ?? '', tabId);
      await attachPastForeignFrames(tabId);
      return fn(target);
    };
    try {
      return await withDeadline(tabId, once(), timeoutMs);
    } catch (err) {
      if (err instanceof CmdError && err.code === 'TIMEOUT') throw err;
      // A password manager's frame that appeared mid-operation: the op may have
      // half-run (some keystrokes typed), so do not repeat it; explain instead.
      if (FOREIGN_EXTENSION_RE.test(String((err as Error)?.message ?? err))) throw foreignExtensionError([]);
      if (!retryDetached || !DETACHED_RE.test(String((err as Error)?.message ?? err))) throw err;
      forgetDebugger(tabId);
      return await withDeadline(tabId, once(), timeoutMs);
    } finally {
      scheduleDetach(tabId);
    }
  });
}

/** Real keystrokes via CDP Input.insertText — works on React/Vue controlled inputs. */
async function trustedType(
  tabId: number,
  selector: string,
  text: string,
  clear: boolean,
  frameIds: FrameIds,
  pressEnter = false,
): Promise<boolean> {
  // Focus only - never clear through the DOM here. A controlled editor (Draft,
  // Lexical, Quill) re-renders after a DOM-level delete and throws away the
  // selection, so the Input.insertText below would land nowhere and leave the
  // box empty. Clearing is done with Chrome's own selectAll editing command
  // instead, which is what Cmd+A does and which insertText then replaces.
  const focused = await execOp(tabId, withWait({ op: 'focus', selector, clear: false }), frameIds);
  if (!focused.found) return false;
  // One attach serves the select-all, the text, and the Enter that follows it.
  await withDebugger(tabId, async (t) => {
    if (clear) {
      for (const type of ['keyDown', 'keyUp'] as const) {
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', {
          type,
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          modifiers: 8, // Meta
          ...(type === 'keyDown' ? { commands: ['selectAll'] } : {}),
        });
      }
    }
    await chrome.debugger.sendCommand(t, 'Input.insertText', { text });
    if (!pressEnter) return;
    // keyDown with text is what produces the keypress, and the keypress is what
    // makes a browser submit the field's form.
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r',
    });
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  });
  return true;
}

/** Move the real mouse onto the element's center: the only way CSS :hover
 *  menus and tooltips open. Same coordinate rules as trustedClick. */
async function trustedHover(tabId: number, selector: string, frameIds: FrameIds): Promise<'ok' | 'missing' | 'inexact'> {
  const pt = await execOp(tabId, withWait({ op: 'point', selector }), frameIds);
  if (!pt.found) return 'missing';
  if (pt.exact === false) return 'inexact';
  await withDebugger(tabId, async (t) => {
    await chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x as number, y: pt.y as number, button: 'none', buttons: 0 });
  });
  return 'ok';
}

const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, ' ': { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
};
const KEY_ALIASES: Record<string, string> = { esc: 'Escape', return: 'Enter', space: ' ', spacebar: ' ', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };

/** Describe `key` for CDP Input.dispatchKeyEvent, or null when it is not a key we can map. */
export function cdpKey(key: string, mods: string[]): { key: string; code: string; keyCode: number; text?: string; modifiers: number } | null {
  const has = (...names: string[]): boolean => names.some((n) => mods.includes(n));
  const modifiers = (has('alt', 'option') ? 1 : 0) | (has('control', 'ctrl') ? 2 : 0) | (has('meta', 'cmd', 'command') ? 4 : 0) | (has('shift') ? 8 : 0);
  const chord = (modifiers & 7) !== 0; // alt/ctrl/meta: a shortcut, not text
  const named = KEY_ALIASES[key.toLowerCase()] ?? Object.keys(KEY_CODES).find((k) => k.toLowerCase() === key.toLowerCase());
  if (named) {
    const d = KEY_CODES[named];
    return { key: named, code: d.code, keyCode: d.keyCode, ...(d.text && !chord ? { text: d.text } : {}), modifiers };
  }
  const fn = /^f([1-9]|1[0-2])$/i.exec(key);
  if (fn) return { key: key.toUpperCase(), code: key.toUpperCase(), keyCode: 111 + Number(fn[1]), modifiers };
  if ([...key].length !== 1) return null;
  const upper = key.toUpperCase();
  const letter = /^[A-Z]$/.test(upper);
  const digit = /^[0-9]$/.test(key);
  // Shift+letter types the capital; in a shortcut (Ctrl/Alt/Meta) keep the key as given.
  const shown = letter && (modifiers & 8) && !chord ? upper : key;
  return {
    key: shown,
    code: letter ? `Key${upper}` : digit ? `Digit${key}` : '',
    keyCode: letter || digit ? upper.charCodeAt(0) : 0,
    ...(chord ? {} : { text: shown }),
    modifiers,
  };
}

/** A real key press via CDP. Returns false when the key cannot be mapped. */
async function trustedPress(tabId: number, key: string, mods: string[]): Promise<boolean> {
  const d = cdpKey(key, mods);
  if (!d) return false;
  await withDebugger(tabId, async (t) => {
    const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: d.modifiers };
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', d.text
      ? { type: 'keyDown', ...base, text: d.text, unmodifiedText: d.text }
      : { type: 'rawKeyDown', ...base });
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  });
  return true;
}

/** A real mouse click via CDP Input.dispatchMouseEvent at the element's center. */
async function trustedClick(tabId: number, selector: string, frameIds: FrameIds): Promise<'ok' | 'missing' | 'inexact'> {
  const pt = await execOp(tabId, withWait({ op: 'point', selector }), frameIds);
  if (!pt.found) return 'missing';
  // A CDP mouse event is dispatched in TOP-viewport coordinates. An element in a
  // cross-origin iframe cannot report where that frame sits, so clicking the
  // coordinates we have would land somewhere else on the page entirely — worse
  // than not using trusted input. Say so and let the caller fall back.
  if (pt.exact === false) return 'inexact';
  await withDebugger(tabId, async (t) => {
    const base = { x: pt.x as number, y: pt.y as number, button: 'left' as const, clickCount: 1 };
    await chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...base });
    await chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...base });
  });
  return 'ok';
}

/** Measure viewport + content dims, and (if a selector is given) the element's
 *  box in DOCUMENT coordinates. Returns null element when the selector is given
 *  but no element matches, so the caller can raise SELECTOR_NOT_FOUND. */
async function measurePage(
  tabId: number,
  selector?: string,
  frameIds?: FrameIds,
): Promise<{ dims: PageDims; element: ElementRect | null; missing: boolean } | undefined> {
  // With a selector we want the frame that HAS the element; the page dimensions
  // for the clip must still come from the top frame, which is what the
  // screenshot actually captures.
  const found = await execOp(tabId, { op: 'measure', selector: selector ?? null }, frameIds);
  const top =
    selector && frameIds && frameIds.length > 0
      ? await execOp(tabId, { op: 'measure', selector: null })
      : found;
  return {
    dims: { ...(top.dims as PageDims), zoom: await chrome.tabs.getZoom(tabId) },
    element: (found.element ?? null) as ElementRect | null,
    missing: found.missing === true,
  };
}

interface ShotEncoding {
  format: ScreenshotFormat;
  quality: number;
  scale?: number;
}

function encodingOf(cmd: CommandFrame): ShotEncoding {
  const f = cmd.params.format;
  const q = cmd.params.quality;
  const sc = cmd.params.scale;
  return {
    format: f === 'png' || f === 'jpeg' ? f : DEFAULT_SCREENSHOT_FORMAT,
    quality: typeof q === 'number' && q >= 1 && q <= 100 ? Math.round(q) : DEFAULT_JPEG_QUALITY,
    scale: typeof sc === 'number' && sc > 0 ? sc : undefined,
  };
}

/** Capture via CDP (no tab activation). Reports CSS-px logical dimensions. */
async function screenshotViaDebugger(
  tabId: number,
  fullPage: boolean,
  enc: ShotEncoding,
  selector?: string,
  frameIds?: FrameIds,
): Promise<Record<string, unknown>> {
  // A frozen renderer never answers the injected measure; don't wait on it longer
  // than on the capture itself.
  const measured = await withinMs(measurePage(tabId, selector, frameIds), DEBUGGER_OP_MS, 'the page did not answer');
  if (!measured) throw new CmdError('CDP_ERROR', 'could not read page dimensions');
  if (selector && measured.missing) throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${selector}`);

  // The tab the person is looking at: never ask Chrome to clip, scale or
  // capture beyond the viewport there. Each of those re-lays the page out at
  // another size for the capture, which shows as the page jumping, and on
  // scaled Windows displays can leave it drawn small in a corner afterwards.
  if (await chrome.tabs.get(tabId).then((t) => t.active === true, () => false)) {
    return screenshotAsShown(tabId, measured, fullPage, enc);
  }

  const plan = planScreenshot(measured.dims, { fullPage, element: measured.element, scale: enc.scale });
  const params: Record<string, unknown> = {
    format: enc.format,
    captureBeyondViewport: plan.captureBeyondViewport,
    // Skip the slow PNG compression pass; bytes-on-the-wire matter less than latency here.
    optimizeForSpeed: true,
  };
  if (enc.format === 'jpeg') params.quality = enc.quality;
  if (plan.clip) params.clip = plan.clip;
  // Always render the capture fresh. A bare viewport capture of the tab in
  // front hands back the frame last shown on screen, which can predate a style
  // change made just before the call (the tab border taken down for the shot,
  // or a page the window has not repainted yet). A viewport-sized clip with
  // captureBeyondViewport makes Chrome paint the page for this capture.
  if (!plan.clip) {
    const d = measured.dims;
    params.clip = { x: d.scrollX ?? 0, y: d.scrollY ?? 0, width: d.w, height: d.h, scale: 1 / (d.dpr && d.dpr > 0 ? d.dpr : 1) };
  }
  // Background tab (nobody sees it): it needs this to paint at all.
  params.captureBeyondViewport = true;

  const data = await withDebugger(tabId, async (target) => {
    try {
      const res = (await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', params)) as { data?: string };
      return res.data ?? '';
    } finally {
      // Safety net: never leave a capture-time size override on the page.
      await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    }
  });

  return {
    dataBase64: data,
    mimeType: enc.format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: plan.width,
    height: plan.height,
    truncated: plan.truncated,
    fullHeight: plan.fullHeight,
  };
}

/** Longest a screenshot waits for a page that is still loading or switching. */
const SETTLE_MS = 5_000;
/** How long the load state and URL must hold still after the page moved under
 *  a capture. Sites that send you on (a sign-in redirect, a router replacing
 *  the page) do it a beat after load; capturing then gives half of each page. */
const SETTLE_QUIET_MS = 400;

/** Wait until the tab has finished loading and its URL and load state have not
 *  changed for `quietMs`. Bounded: a page that never settles is captured as is. */
async function waitForSettled(tabId: number, quietMs = 0): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  let last = '';
  let since = Date.now();
  while (Date.now() < deadline) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return;
    const state = `${t.status}|${t.url}`;
    if (state !== last) {
      last = state;
      since = Date.now();
    }
    if (t.status === 'complete' && Date.now() - since >= quietMs) return;
    await delay(100);
  }
}

/** Did the tab start loading, or land somewhere else, since `url`? */
async function pageMoved(tabId: number, url: string | undefined): Promise<boolean> {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  return !!t && (t.status === 'loading' || t.url !== url);
}

/** Marks pinned elements hidden during a joined capture, holding their old inline visibility. */
const PINNED_ATTR = 'data-mbe-pinned-visibility';

/** Waits for two painted frames (or 300 ms in a tab that is not painting). */
const NEXT_PAINT = 'new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(1))); setTimeout(() => r(0), 300); })';

async function canvasBase64(canvas: OffscreenCanvas, enc: ShotEncoding): Promise<string> {
  const blob = await canvas.convertToBlob(
    enc.format === 'jpeg' ? { type: 'image/jpeg', quality: enc.quality / 100 } : { type: 'image/png' },
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Screenshot of the tab the person is looking at, taken exactly as it is on
 * screen: a plain Page.captureScreenshot (no clip, no scale, no capture beyond
 * the viewport), so Chrome never changes the page's size to take it. Cropping,
 * scaling and joining happen here on a canvas. An element is cut out of the
 * viewport it was scrolled into; a full page is joined from one capture per
 * screen, and the scroll position is put back afterwards.
 */
async function screenshotAsShown(
  tabId: number,
  measured: { dims: PageDims; element: ElementRect | null },
  fullPage: boolean,
  enc: ShotEncoding,
): Promise<Record<string, unknown>> {
  const scale = enc.scale ?? DEFAULT_SCREENSHOT_SCALE;
  // Attach first: Chrome's "started debugging" bar can appear now and shorten
  // the viewport, so measure it after that, not before.
  await withDebugger(tabId, async () => undefined);
  const view = (await execInTab(tabId, () => ({ w: window.innerWidth, h: window.innerHeight }), [])) as { w: number; h: number } | undefined;
  const d = { ...measured.dims, ...(view && view.w > 0 && view.h > 0 ? view : {}) };
  // Where the person was before measuring scrolled an element into view.
  const home = { x: measured.dims.scrollX ?? 0, y: measured.dims.scrollY ?? 0 };
  const readScroll = async (): Promise<{ x: number; y: number }> =>
    ((await execInTab(tabId, () => ({ x: window.scrollX, y: window.scrollY }), [])) as { x: number; y: number } | undefined) ?? { x: 0, y: 0 };
  const grab = async (): Promise<ImageBitmap> => {
    const data = await withDebugger(tabId, async (t) => {
      await chrome.debugger.sendCommand(t, 'Runtime.evaluate', { expression: NEXT_PAINT, awaitPromise: true }).catch(() => undefined);
      const res = (await chrome.debugger.sendCommand(t, 'Page.captureScreenshot', { format: 'png' })) as { data?: string };
      return res.data ?? '';
    });
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  };

  const start = await readScroll();
  const el = measured.element;
  const fullH = Math.max(d.fullH, d.h);
  const region = el
    ? { x: el.x, y: el.y, w: el.w, h: Math.min(el.h, MAX_CAPTURE_PX) }
    : fullPage
      ? { x: start.x, y: 0, w: d.w, h: Math.min(fullH, MAX_CAPTURE_PX) }
      : { x: start.x, y: start.y, w: d.w, h: d.h };
  const realH = el ? el.h : fullPage ? fullH : d.h;
  const outW = Math.max(1, Math.round(region.w * scale));
  const outH = Math.max(1, Math.round(region.h * scale));
  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new CmdError('CDP_ERROR', 'could not prepare the screenshot image');

  const moves = !!el || fullPage;
  let hidPinned = false;
  try {
    let top = region.y;
    const end = region.y + region.h;
    for (let step = 0; top < end && step < 400; step++) {
      if (moves) await execInTab(tabId, (x, y) => window.scrollTo(x as number, y as number), [start.x, top]);
      const at = moves ? await readScroll() : start;
      const bmp = await grab();
      const k = bmp.width / Math.max(1, d.w); // device pixels per CSS pixel
      const from = Math.max(top, at.y);
      const to = Math.min(end, at.y + d.h);
      if (to <= from) break;
      ctx.drawImage(
        bmp,
        (region.x - at.x) * k, (from - at.y) * k, region.w * k, (to - from) * k,
        0, (from - region.y) * scale, region.w * scale, (to - from) * scale,
      );
      bmp.close();
      top = to;
      if (!moves) break;
      // Headers and side panels pinned with position:fixed/sticky would repeat
      // in every screen of the joined image: show them once, at the top.
      if (step === 0 && top < end) {
        await execInTab(tabId, (attr) => {
          for (const node of Array.from(document.querySelectorAll('body *'))) {
            const pos = getComputedStyle(node).position;
            if ((pos === 'fixed' || pos === 'sticky') && node instanceof HTMLElement) {
              node.setAttribute(attr as string, node.style.getPropertyValue('visibility') + '|' + node.style.getPropertyPriority('visibility'));
              node.style.setProperty('visibility', 'hidden', 'important');
            }
          }
        }, [PINNED_ATTR]).catch(() => undefined);
        hidPinned = true;
      }
    }
  } finally {
    if (hidPinned) {
      await execInTab(tabId, (attr) => {
        for (const node of Array.from(document.querySelectorAll(`[${attr as string}]`))) {
          if (!(node instanceof HTMLElement)) continue;
          const [value, priority] = (node.getAttribute(attr as string) ?? '|').split('|');
          if (value) node.style.setProperty('visibility', value, priority);
          else node.style.removeProperty('visibility');
          node.removeAttribute(attr as string);
        }
      }, [PINNED_ATTR]).catch(() => undefined);
    }
    if (moves) await execInTab(tabId, (x, y) => window.scrollTo(x as number, y as number), [home.x, home.y]).catch(() => undefined);
  }

  return {
    dataBase64: await canvasBase64(canvas, enc),
    mimeType: enc.format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: Math.round(region.w),
    height: Math.round(region.h),
    truncated: realH > region.h,
    fullHeight: el || fullPage ? Math.round(realH) : undefined,
  };
}

/** Resize a captureVisibleTab image (device pixels) to the requested size. */
async function scaleShot(dataUrl: string, width: number, height: number, enc: ShotEncoding): Promise<string> {
  const raw = dataUrl.split(',')[1] ?? '';
  if (!(width > 0 && height > 0)) return raw;
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  if (Math.abs(bitmap.width - width) <= 1) return raw;
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height);
  const blob = await canvas.convertToBlob(
    enc.format === 'jpeg' ? { type: 'image/jpeg', quality: enc.quality / 100 } : { type: 'image/png' },
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Fallback: captureVisibleTab grabs the ACTIVE visible tab, so activate the
 *  target first. Used only when the debugger can't attach. The window is never
 *  focused and the person's tab is put back straight after the capture, so the
 *  switch is a brief flash rather than taking them off their work. */
async function screenshotViaVisibleTab(tabId: number, fullPage: boolean, enc: ShotEncoding): Promise<Record<string, unknown>> {
  let t = await chrome.tabs.get(tabId);
  let restore: number | undefined;
  if (!t.active) {
    const [previous] = await chrome.tabs.query({ active: true, windowId: t.windowId });
    restore = previous?.id;
    await chrome.tabs.update(tabId, { active: true });
    await delay(150); // let the activated tab paint
    t = await chrome.tabs.get(tabId);
  }
  try {
    return await captureActiveTab(tabId, t.windowId, fullPage, enc);
  } finally {
    if (restore !== undefined) await chrome.tabs.update(restore, { active: true }).catch(() => undefined);
  }
}

async function captureActiveTab(tabId: number, windowId: number, fullPage: boolean, enc: ShotEncoding): Promise<Record<string, unknown>> {
  const dims = (await execInTab(
    tabId,
    () => ({ w: window.innerWidth, h: window.innerHeight, full: document.documentElement.scrollHeight }),
    [],
  )) as { w: number; h: number; full: number } | undefined;
  const dataUrl = await chrome.tabs.captureVisibleTab(
    windowId,
    enc.format === 'jpeg' ? { format: 'jpeg', quality: enc.quality } : { format: 'png' },
  );
  const viewportH = dims?.h ?? 0;
  const fullH = dims?.full ?? viewportH;
  // captureVisibleTab returns device pixels; the debugger path returns CSS px
  // times `scale`, so match it rather than hand back a 2x image on Retina.
  const scale = enc.scale ?? DEFAULT_SCREENSHOT_SCALE;
  const out = Math.round((dims?.w ?? 0) * scale);
  const outH = Math.round(viewportH * scale);
  return {
    dataBase64: await scaleShot(dataUrl, out, outH, enc).catch(() => dataUrl.split(',')[1] ?? ''),
    mimeType: enc.format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: dims?.w ?? 0,
    height: viewportH,
    truncated: fullPage && fullH > viewportH,
    fullHeight: fullPage ? fullH : undefined,
  };
}

async function tabInfo(tab: chrome.tabs.Tab, index = 0): Promise<Record<string, unknown>> {
  return {
    tabId: mint(tab.id ?? -1),
    url: tab.url ?? '',
    title: tab.title ?? '',
    active: tab.active ?? false,
    index: tab.index ?? index,
  };
}

export const HANDLED: ReadonlySet<WireMethod> = new Set<WireMethod>([
  'tabs_list', 'tab_select', 'tab_new', 'tab_close',
  'navigate', 'back', 'forward', 'reload',
  'click', 'draw', 'type', 'press', 'hover', 'scroll',
  'screenshot', 'get_text', 'get_html', 'snapshot',
  'select_option', 'get_cookies', 'storage', 'eval', 'wait_for',
  'download_file', 'upload_file', 'ping_probe', 'site_check',
  'frames_list', 'observers', 'print_pdf', 'fill_form', 'proxy_status',
]);

export class ChromeExecutor {
  /**
   * The live wire policy, so frame-scoped commands can be gated against the
   * FRAME's origin rather than the tab's. The router gates the tab; only this
   * side knows which frames an injection would actually reach, and an
   * allowlisted page embedding a third-party iframe is the ordinary case, not an
   * exotic one.
   */
  constructor(
    private readonly getPolicy: () => WirePolicy | null = () => null,
    private readonly onBlocked?: (host: string, method: string) => void,
  ) {}

  /** The absolute URL a link (or img/source) element points at, for a download
   *  by element. Gated like a download by URL: the router only checked the tab
   *  the link sits in, and the link can lead to any site. */
  private async linkTarget(cmd: CommandFrame): Promise<string> {
    const id = await targetTab(cmd);
    const sel = requireSelector(cmd);
    const frameIds = await this.frames(cmd, id);
    if (!(await waitForSelector(id, sel, frameIds))) throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
    const url = await execInTab(
      id,
      (s) => {
        const el = document.querySelector(s as string);
        const raw = el?.getAttribute('href') ?? el?.getAttribute('src');
        try {
          return raw ? new URL(raw, document.baseURI).href : '';
        } catch {
          return '';
        }
      },
      [sel],
      undefined,
      frameIds,
    );
    if (!url) throw new CmdError('DOWNLOAD_FAILED', `the element ${sel} has no href or src to download`);
    await this.assertAllowed(url, 'download_file');
    return url;
  }

  private allowed(url: string, method: WireMethod): boolean {
    const policy = this.getPolicy();
    return !!policy && evaluatePolicy(url, method, policy).ok;
  }

  /** Gate a URL the router could not see (it gates the tab, not arguments). */
  private async assertAllowed(url: string, method: WireMethod): Promise<void> {
    const policy = this.getPolicy();
    const verdict = policy ? evaluatePolicy(url, method, policy) : { ok: false as const, reason: 'no policy has arrived yet' };
    if (!verdict.ok) {
      const host = hostOf(url);
      if (policy && host && !isDomainAllowed(url, policy)) this.onBlocked?.(host, method);
      throw new CmdError('POLICY_DENIED', verdict.reason);
    }
    try { await requireSitePermission(url); }
    catch (err) {
      const host = hostOf(url);
      if (host) this.onBlocked?.(host, method);
      throw err;
    }
  }

  /**
   * Resolve `frameId` / `allFrames` params into the frame ids an injection may
   * touch, dropping any whose own URL the policy does not allow for this method.
   * `undefined` means the top frame only (the default, and every call that
   * predates frame support).
   *
   * The URL probe is a separate round-trip on purpose: filtering AFTER running
   * the command would mean a mutation had already fired inside a frame nobody
   * authorized.
   */
  private async frames(cmd: CommandFrame, tabId: number): Promise<FrameIds> {
    const explicit = typeof cmd.params.frameId === 'number' ? (cmd.params.frameId as number) : undefined;
    const all = cmd.params.allFrames === true;
    if (explicit === undefined && !all) return undefined;

    const probes = await chrome.scripting
      .executeScript({
        target: explicit !== undefined ? { tabId, frameIds: [explicit] } : { tabId, allFrames: true },
        func: pageOp as unknown as (...a: unknown[]) => unknown,
        args: [{ op: 'probe' } as unknown as Record<string, unknown>],
      })
      .catch(() => []);

    const seen = probes.map((r) => ({
      frameId: r.frameId ?? 0,
      url: String((r.result as { url?: string } | undefined)?.url ?? ''),
    }));
    if (seen.length === 0) {
      throw new CmdError(
        'FRAME_NOT_FOUND',
        explicit !== undefined
          ? `frame ${explicit} is not in this tab (or the extension cannot inject into it) — call frames_list`
          : 'no injectable frames in this tab',
      );
    }

    const policy = this.getPolicy();
    if (!policy) throw new CmdError('POLICY_DENIED', 'no policy has arrived yet, so no frame is authorized');

    const allowed: number[] = [];
    const denied: string[] = [];
    for (const f of seen) {
      if (evaluatePolicy(f.url, cmd.method, policy).ok) {
        try {
          await requireSitePermission(f.url, tabId, f.frameId);
          allowed.push(f.frameId);
        } catch (err) {
          if (err instanceof CmdError && err.code === 'POLICY_DENIED') denied.push(f.url);
          else throw err;
        }
      } else denied.push(f.url || `frame ${f.frameId}`);
    }
    if (allowed.length === 0) {
      throw new CmdError(
        'POLICY_DENIED',
        `no targeted frame is on the allowed-sites list (skipped: ${denied.slice(0, 5).join(', ')})`,
      );
    }
    return allowed;
  }

  /**
   * Execute one command. `tab` is the id `resolveTab` already produced for it
   * (the router resolves once and shares it); omitted → resolve here.
   */
  async run(cmd: CommandFrame, tab: number | null = null): Promise<unknown> {
    const targetTab = async (c: CommandFrame): Promise<number> => tab ?? (c.tabId ? parseTabId(c.tabId) : currentTabId());
    switch (cmd.method) {
      case 'ping_probe':
        return {};

      case 'proxy_status':
        return proxyStatus();

      // -- tabs --
      case 'tabs_list': {
        const tabs = (await chrome.tabs.query({})).filter((t) => CONTENT_SCHEME.test(t.url ?? ''));
        return Promise.all(tabs.map((t, i) => tabInfo(t, i)));
      }
      case 'tab_select': {
        const id = parseTabId(String(cmd.tabId));
        const t = await chrome.tabs.update(id, { active: true });
        const selected = t ?? (await chrome.tabs.get(id));
        await chrome.windows.update(selected.windowId, { focused: true });
        return tabInfo(selected);
      }
      case 'tab_new': {
        const url = typeof cmd.params.url === 'string' ? cmd.params.url : undefined;
        // Opening at a URL loads it like navigate: the URL must be allowed.
        if (url !== undefined) await this.assertAllowed(url, 'navigate');
        // Focus the new tab by default (so "open X" behaves like opening a link);
        // batch/parallel callers pass active:false to avoid fighting over focus.
        const active = cmd.params.active !== false;
        // Reuse an existing blank tab (about:blank / new-tab page) instead of
        // spawning a fresh one, so callers don't pile up tabs. `reused: true`
        // tells the caller to RESET (not close) the tab when finished.
        //
        // The claim (query → pick/create → mark) is serialized and tracked in
        // `claimedTabs`, so two concurrent tab_new calls can never collapse onto
        // the same tab. Navigation/activation happens AFTER releasing the lock.
        const BLANK = /^(about:blank|chrome:\/\/newtab|chrome:\/\/new-tab-page|edge:\/\/newtab)/i;
        const claim = await locks.run('tab_new', async () => {
          const tabs = await chrome.tabs.query({});
          // Prune ids that no longer exist so the set stays bounded.
          const present = new Set(tabs.map((t) => t.id).filter((id): id is number => id !== undefined));
          for (const id of claimedTabs) if (!present.has(id)) claimedTabs.delete(id);

          // Only a blank tab mcp-browser-extension opened itself may be reused. A New Tab
          // page the person opened is theirs, often the one they are about to
          // type into, and must never be taken over.
          const ours = await openedByUs();
          const blank = tabs.find(
            (t) =>
              t.id !== undefined &&
              ours.has(t.id) &&
              !claimedTabs.has(t.id) &&
              (BLANK.test(t.url ?? '') || (t.url ?? '') === '' || t.pendingUrl === 'about:blank'),
          );
          if (blank?.id !== undefined) {
            claimedTabs.add(blank.id);
            return { id: blank.id, reused: true, needsNav: url !== undefined };
          }
          // Create in the background; we focus below (one activation path for both).
          // With a url, start blank and navigate below like a reused tab, so the
          // call returns once the page has loaded rather than before it commits.
          const created = await chrome.tabs.create({ url: url === undefined ? undefined : 'about:blank', active: false });
          if (created.id === undefined) throw new CmdError('TARGET_GONE', 'failed to create a tab');
          claimedTabs.add(created.id);
          await rememberOpenedByUs(created.id, present);
          return { id: created.id, reused: false, needsNav: url !== undefined };
        });

        if (claim.needsNav) {
          // Under the server's 30s timeout for tab_new.
          const nav = armNavigationWait(claim.id, 'load', 25_000, url);
          await chrome.tabs.update(claim.id, { url }).catch((err: unknown) => {
            nav.cancel();
            throw err;
          });
          await nav.wait();
        }
        if (active) {
          const t = await chrome.tabs.get(claim.id);
          await chrome.tabs.update(claim.id, { active: true }).catch(() => undefined);
          await chrome.windows.update(t.windowId, { focused: true }).catch(() => undefined);
        }
        return { ...(await tabInfo(await chrome.tabs.get(claim.id))), reused: claim.reused };
      }
      case 'tab_close': {
        const id = parseTabId(String(cmd.tabId));
        await chrome.tabs.remove(id);
        return { closed: true, tabId: cmd.tabId };
      }

      // -- navigation --
      case 'navigate': {
        const id = await targetTab(cmd);
        const url = String(cmd.params.url);
        // Arm BEFORE triggering so a fast page cannot finish before we listen.
        const nav = armNavigationWait(id, waitUntilOf(cmd), 30_000, url);
        await chrome.tabs.update(id, { url }).catch((err: unknown) => {
          nav.cancel();
          throw err;
        });
        await nav.wait();
        const t = await chrome.tabs.get(id);
        // A redirect can land off the allowed sites: report where, not what it says.
        const landed = t.url ?? url;
        return { url: landed, title: this.allowed(landed, 'get_text') ? (t.title ?? '') : '' };
      }
      case 'back':
      case 'forward': {
        const id = await targetTab(cmd);
        const step = cmd.method === 'back' ? -1 : 1;
        const nav = armNavigationWait(id, 'load', 15_000);
        // chrome.tabs.goBack skips entries made without a user gesture, and our
        // own navigations (tabs.update) are exactly that, so it refuses after a
        // plain navigate. The page's own history still has them: step there.
        const moved =
          (await (step < 0 ? chrome.tabs.goBack(id) : chrome.tabs.goForward(id)).then(() => true, () => false)) ||
          (await historyStep(id, step));
        if (moved) await nav.wait();
        else nav.cancel();
        const t = await chrome.tabs.get(id);
        return { url: t.url ?? '', title: t.title ?? '', moved };
      }
      case 'reload': {
        const id = await targetTab(cmd);
        const nav = armNavigationWait(id, waitUntilOf(cmd));
        await chrome.tabs.reload(id).catch((err: unknown) => {
          nav.cancel();
          throw err;
        });
        await nav.wait();
        const t = await chrome.tabs.get(id);
        return { url: t.url ?? '', title: t.title ?? '' };
      }

      // -- reads (isolated world; CSP-safe) --
      case 'get_text': {
        const id = await targetTab(cmd);
        const frameIds = await this.frames(cmd, id);
        const out = await execOp(
          id,
          { op: 'text', selector: selectorOf(cmd) ?? null, timeoutMs: READ_WAIT_MS, interval: 120 },
          frameIds,
        );
        if (!out.found) throw notFound(selectorOf(cmd), out);
        return { text: String(out.text ?? ''), frameId: out.frameId };
      }
      case 'get_html': {
        const id = await targetTab(cmd);
        const frameIds = await this.frames(cmd, id);
        const out = await execOp(
          id,
          {
            op: 'html',
            selector: selectorOf(cmd) ?? null,
            outer: cmd.params.outer === true,
            timeoutMs: READ_WAIT_MS,
            interval: 120,
          },
          frameIds,
        );
        if (!out.found) throw notFound(selectorOf(cmd), out);
        return { html: String(out.html ?? ''), frameId: out.frameId };
      }

      // -- accessibility snapshot (tags elements with data-mcp-ref so refs work) --
      case 'snapshot': {
        const id = await targetTab(cmd);
        const interactiveOnly = cmd.params.interactiveOnly !== false;
        const max = typeof cmd.params.max === 'number' ? cmd.params.max : 200;
        const loc = cmd.params.locator;
        const locator =
          loc && typeof loc === 'object'
            ? {
                role: typeof (loc as { role?: unknown }).role === 'string' ? (loc as { role: string }).role : undefined,
                name: typeof (loc as { name?: unknown }).name === 'string' ? (loc as { name: string }).name : undefined,
              }
            : null;
        const frameIds = await this.frames(cmd, id);
        const raw = await execInTab(
          id,
          collectSnapshot as unknown as (...a: unknown[]) => unknown,
          [interactiveOnly, max, locator],
          undefined,
          frameIds,
        );
        return raw ?? { url: '', title: '', nodes: [], truncated: false };
      }

      // -- <select> option(s) by value or visible label --
      case 'select_option': {
        const id = await targetTab(cmd);
        const sel = requireSelector(cmd);
        const frameIds = await this.frames(cmd, id);
        const values = Array.isArray(cmd.params.values) ? cmd.params.values.map(String) : [];
        const out = await execOp(id, withWait({ op: 'select', selector: sel, values }), frameIds);
        if (!out.found) throw notFound(sel, out);
        if (out.matched !== true) throw new CmdError('SELECTOR_NOT_FOUND', `no <select> option matched for ${sel}`);
        return { ok: true, frameId: out.frameId };
      }

      // -- cookies for the tab's URL (chrome.cookies; needs "cookies" permission) --
      case 'get_cookies': {
        const id = await targetTab(cmd);
        const t = await chrome.tabs.get(id);
        const url = typeof cmd.params.url === 'string' ? cmd.params.url : t.url;
        if (!url) throw new CmdError('BAD_ARGS', 'no url to read cookies for');
        // The router gated the tab; cookies for another URL are that site's.
        if (url !== t.url) await this.assertAllowed(url, 'get_cookies');
        await requireFeaturePermission('cookies');
        const cookies = await chrome.cookies.getAll({ url });
        return {
          cookies: cookies.map((c) => ({
            name: c.name, value: c.value, domain: c.domain, path: c.path,
            secure: c.secure, httpOnly: c.httpOnly, expires: c.expirationDate,
          })),
        };
      }

      // -- localStorage / sessionStorage (isolated world) --
      case 'storage': {
        const id = await targetTab(cmd);
        const op = String(cmd.params.op);
        const key = typeof cmd.params.key === 'string' ? cmd.params.key : null;
        const value = typeof cmd.params.value === 'string' ? cmd.params.value : null;
        const session = cmd.params.session === true;
        if (op !== 'get' && !this.getPolicy()?.enableMutations) {
          throw new CmdError('POLICY_DENIED', `storage "${op}" changes the page and is disabled (safe-mode). Pass --enable-mutations to allow it.`);
        }
        const frameIds = await this.frames(cmd, id);
        const out = await execOp(id, { op: 'storage', storageOp: op, key, value, session }, frameIds);
        const { found: _found, frameId: _frameId, ...rest } = out;
        return Object.keys(rest).length > 0 ? rest : { ok: false };
      }

      // -- interaction (synthetic events in the isolated world) --
      case 'click': {
        const id = await targetTab(cmd);
        const sel = requireSelector(cmd);
        const frameIds = await this.frames(cmd, id);
        if (cmd.params.trusted === true) {
          const verdict = await trustedClick(id, sel, frameIds);
          if (verdict === 'missing') throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
          // 'inexact': the element is in a cross-origin frame whose position we
          // cannot map. Fall through to the synthetic click rather than
          // dispatching a real mouse event at the wrong pixel.
          if (verdict === 'ok') return { ok: true };
        }
        const out = await execOp(id, withWait({ op: 'click', selector: sel }), frameIds);
        if (!out.found) throw notFound(sel, out);
        return { ok: true, frameId: out.frameId, ...(cmd.params.trusted === true ? { trusted: false } : {}) };
      }
      case 'draw': {
        const id = await targetTab(cmd);
        const raw = cmd.params.strokes;
        if (!Array.isArray(raw) || raw.length < 1 || raw.length > 100) {
          throw new CmdError('BAD_ARGS', 'draw needs 1 to 100 strokes');
        }
        const strokes = raw.map((stroke: unknown) => {
          if (!stroke || typeof stroke !== 'object' || !Array.isArray((stroke as { points?: unknown }).points)) {
            throw new CmdError('BAD_ARGS', 'each stroke needs a points array');
          }
          const points = (stroke as { points: unknown[] }).points;
          if (points.length < 2 || points.length > 1000) throw new CmdError('BAD_ARGS', 'each stroke needs 2 to 1000 points');
          return points.map((point) => {
            if (!point || typeof point !== 'object') throw new CmdError('BAD_ARGS', 'each point needs numeric x and y');
            const { x, y } = point as { x?: unknown; y?: unknown };
            if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
              throw new CmdError('BAD_ARGS', 'each point needs finite numeric x and y');
            }
            return { x, y };
          });
        });
        const pointCount = strokes.reduce((sum, stroke) => sum + stroke.length, 0);
        if (pointCount > 5000) throw new CmdError('BAD_ARGS', 'draw is limited to 5000 total points per call');
        // Healthy input events can collectively take longer than 20 seconds.
        // Honor an older caller's shorter deadline and leave time for the reply.
        const budget = Math.max(1, Math.min(drawTimeoutMs(pointCount, strokes.length), cmd.timeoutMs) - 1000);
        const deadline = Date.now() + budget;
        let completed = 0;
        try { await withDebugger(id, async (t) => {
          const sendMouse = async (params: Record<string, unknown>): Promise<void> => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new CmdError('TIMEOUT', 'Drawing ran out of time');
            await withDeadline(id, chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', params), Math.min(DEBUGGER_OP_MS, remaining));
          };
          for (const stroke of strokes) {
            const first = stroke[0];
            await sendMouse({
              type: 'mouseMoved', x: first.x, y: first.y, buttons: 0,
            });
            await sendMouse({
              type: 'mousePressed', x: first.x, y: first.y, button: 'left', buttons: 1, clickCount: 1,
            });
            for (const point of stroke.slice(1)) {
              await sendMouse({
                type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1,
              });
            }
            const last = stroke[stroke.length - 1];
            await sendMouse({
              type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1,
            });
            completed++;
          }
        }, budget, false); } catch (err) {
          // Never replay a partially drawn canvas after debugger detachment.
          const code = err instanceof CmdError ? err.code : 'CDP_ERROR';
          throw new CmdError(code, `Drawing interrupted after ${completed} of ${strokes.length} complete strokes. Some marks may already be visible; inspect the canvas before continuing. ${err instanceof Error ? err.message : 'Browser input failed.'}`);
        }
        return { ok: true, strokes: strokes.length, points: pointCount };
      }
      case 'type': {
        const id = await targetTab(cmd);
        const sel = requireSelector(cmd);
        const frameIds = await this.frames(cmd, id);
        const text = String(cmd.params.text ?? '');
        const clear = cmd.params.clear === true;
        if (cmd.params.trusted === true) {
          // Trusted keystrokes: works on React/Vue controlled inputs that ignore direct value-sets.
          if (!(await trustedType(id, sel, text, clear, frameIds, cmd.params.pressEnter === true))) {
            throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
          }
          return { ok: true };
        }
        const out = await execOp(
          id,
          withWait({ op: 'type', selector: sel, text, clear, keyEvents: cmd.params.keyEvents === true, pressEnter: cmd.params.pressEnter === true }),
          frameIds,
        );
        if (!out.found) throw notFound(sel, out);
        return { ok: true, frameId: out.frameId };
      }
      case 'fill_form': {
        // Every field in one command: the same page ops `type` (cleared, no key
        // events) and `click` run, in order, stopping at the first failure so
        // the server can report which field broke and how many landed before it.
        //
        // The gate and the stop-at-first-failure sequencing live in
        // shared/fill-form.ts — see there for why a batched fill has to re-gate
        // per field. This side only supplies the chrome-specific pieces.
        const id = await targetTab(cmd);
        const raw = Array.isArray(cmd.params.ops) ? (cmd.params.ops as Array<{ selector?: unknown; value?: unknown }>) : [];
        const ops: FillFieldOp[] = raw.map((f) => ({
          selector: String(f.selector ?? ''),
          value: typeof f.value === 'boolean' ? f.value : String(f.value ?? ''),
        }));
        // Stop starting fields once the server has stopped waiting (it scales
        // timeoutMs with the field count); a small margin lets the partial
        // result still reach it in time.
        const deadline = typeof cmd.timeoutMs === 'number' && cmd.timeoutMs > 0 ? Date.now() + cmd.timeoutMs - 1_000 : undefined;
        return runFillFields(ops, {
          deadline,
          currentUrl: () => observedTabUrl(cmd, id),
          policy: () => this.getPolicy(),
          // Frame ids are re-probed per field too: an iframe that navigates
          // mid-batch must not keep a grant the policy would no longer give it.
          write: async (op) => {
            await requireSitePermission(await observedTabUrl(cmd, id), id);
            const out = await execOp(
              id,
              withWait(
                typeof op.value === 'boolean'
                  ? { op: 'check', selector: op.selector, checked: op.value }
                  : { op: 'type', selector: op.selector, text: op.value, clear: true },
              ),
              await this.frames(cmd, id),
            );
            if (!out.found) throw notFound(op.selector, out);
          },
          toError: (err) => ({
            code: err instanceof CmdError ? err.code : 'CDP_ERROR',
            message: err instanceof Error ? err.message : String(err),
          }),
        });
      }
      case 'press': {
        const id = await targetTab(cmd);
        const key = String(cmd.params.key ?? '');
        const modifiers = Array.isArray(cmd.params.modifiers) ? cmd.params.modifiers.map((m) => String(m).toLowerCase()) : [];
        // Real key input first: pages ignore synthetic keys for Enter-to-submit,
        // Tab focus moves and typing. The synthetic events stay as a fallback.
        try {
          if (await trustedPress(id, key, modifiers)) return { ok: true };
        } catch (err) {
          if (err instanceof CmdError && (err.code === 'POLICY_DENIED' || err.code === 'TIMEOUT')) throw err;
        }
        await execInTab(
          id,
          (k, mods) => {
            const m = mods as string[];
            const has = (...names: string[]): boolean => names.some((n) => m.includes(n));
            const init = {
              key: k as string,
              bubbles: true,
              cancelable: true,
              ctrlKey: has('control', 'ctrl'),
              shiftKey: has('shift'),
              altKey: has('alt', 'option'),
              metaKey: has('meta', 'cmd', 'command'),
            };
            const el = (document.activeElement as HTMLElement) ?? document.body;
            for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, init));
          },
          [key, modifiers],
        );
        return { ok: true };
      }
      case 'hover': {
        const id = await targetTab(cmd);
        const sel = requireSelector(cmd);
        const frameIds = await this.frames(cmd, id);
        try {
          const verdict = await trustedHover(id, sel, frameIds);
          if (verdict === 'missing') throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
          if (verdict === 'ok') return { ok: true };
        } catch (err) {
          if (err instanceof CmdError && (err.code === 'SELECTOR_NOT_FOUND' || err.code === 'POLICY_DENIED' || err.code === 'TIMEOUT')) throw err;
        }
        const out = await execOp(id, withWait({ op: 'hover', selector: sel }), frameIds);
        if (!out.found) throw notFound(sel, out);
        return { ok: true, frameId: out.frameId, trusted: false };
      }
      case 'scroll': {
        const id = await targetTab(cmd);
        const frameIds = await this.frames(cmd, id);
        await execOp(
          id,
          {
            op: 'scroll',
            selector: selectorOf(cmd) ?? null,
            x: (cmd.params.x as number | null) ?? null,
            y: (cmd.params.y as number | null) ?? null,
            deltaX: (cmd.params.deltaX as number | null) ?? null,
            deltaY: (cmd.params.deltaY as number | null) ?? null,
          },
          frameIds,
        );
        return { ok: true };
      }

      // -- screenshot --
      // Primary path: chrome.debugger Page.captureScreenshot, which captures a
      // SPECIFIC tab WITHOUT activating it (no focus-stealing → safe under
      // concurrent batches) and supports true full-page + element capture.
      // Falls back to captureVisibleTab only if the debugger can't attach.
      case 'screenshot': {
        const id = await targetTab(cmd);
        const fullPage = cmd.params.fullPage === true;
        const selector = selectorOf(cmd);
        const enc = encodingOf(cmd);
        const frameIds = await this.frames(cmd, id);
        // An element shot right after a click races the render just like a read.
        if (selector && !(await waitForSelector(id, selector, frameIds, READ_WAIT_MS))) {
          throw notFound(selector, await execOp(id, { op: 'waitSelector', selector, timeoutMs: 0 }, frameIds));
        }
        // Never capture a page in the middle of loading or of sending us on:
        // that is how a shot ends up half the old page and half the new one.
        await waitForSettled(id);
        const shoot = async (): Promise<Record<string, unknown>> => {
          const at = (await chrome.tabs.get(id)).url;
          // The gate checked the URL the call started on; a redirect since may
          // have landed somewhere that is not allowed.
          if (at) await this.assertAllowed(at, 'screenshot');
          const shot = await screenshotViaDebugger(id, fullPage, enc, selector, frameIds).catch(async (err: unknown) => {
            if (!(await pageMoved(id, at))) throw err;
            return null; // the page navigated under the capture
          });
          if (shot && !(await pageMoved(id, at))) return shot;
          await waitForSettled(id, SETTLE_QUIET_MS);
          const now = (await chrome.tabs.get(id)).url;
          if (now) await this.assertAllowed(now, 'screenshot');
          return await screenshotViaDebugger(id, fullPage, enc, selector, frameIds);
        };
        try {
          return await shoot();
        } catch (err) {
          if (err instanceof CmdError && err.code === 'POLICY_DENIED') throw err;
          // A genuinely missing element is a real failure — don't mask it with a fallback.
          // Nor is a page that stopped answering: the fallback would wait on the
          // same frozen renderer, and flash the person's tab while it did.
          if (err instanceof CmdError && (err.code === 'SELECTOR_NOT_FOUND' || err.code === 'TIMEOUT')) throw err;
          return await screenshotViaVisibleTab(id, fullPage, enc);
        }
      }

      // -- eval (MAIN world; may be blocked by strict page CSP) --
      case 'eval': {
        const id = await targetTab(cmd);
        const expr = String(cmd.params.expression ?? '');
        const result = await execInTab(
          id,
          async (e, wait) => {
            try {
              // eslint-disable-next-line no-eval
              let v = (0, eval)(e as string);
              // executeScript awaits a returned promise, never one inside an object.
              if (wait && v && typeof (v as { then?: unknown }).then === 'function') v = await v;
              return { ok: true, value: v, type: typeof v };
            } catch (err) {
              return { ok: false, error: String(err) };
            }
          },
          [expr, cmd.params.awaitPromise === true],
          'MAIN',
          await this.frames(cmd, id),
        );
        return result ?? { ok: false, error: 'no result' };
      }

      // -- wait_for (poll the isolated world) --
      // One injection that polls IN-PAGE until the condition holds or the deadline
      // passes, rather than one executeScript round-trip per tick.
      case 'wait_for': {
        const id = await targetTab(cmd);
        const frameIds = await this.frames(cmd, id);
        const timeout = typeof cmd.params.timeoutMs === 'number' ? cmd.params.timeoutMs : 30_000;
        const start = Date.now();
        const out = await execOp(
          id,
          {
            op: 'waitFor',
            selector: (cmd.params.selector as string | null) ?? null,
            textContains: (cmd.params.textContains as string | null) ?? null,
            gone: cmd.params.gone === true,
            timeoutMs: timeout,
            interval: 150,
          },
          frameIds,
        );
        return { matched: out.matched === true, waitedMs: Date.now() - start };
      }

      // -- download (saved to the user's Downloads dir; the server then moves it
      //    into the active task's downloads/). We wait for completion and report
      //    the absolute on-disk path so the server can relocate it. --
      case 'download_file': {
        const url = typeof cmd.params.url === 'string' ? cmd.params.url : await this.linkTarget(cmd);
        await this.assertAllowed(url, 'download_file');
        await requireFeaturePermission('downloads');
        const requestedName = typeof cmd.params.suggestedName === 'string' && cmd.params.suggestedName.trim()
          ? cmd.params.suggestedName : undefined;
        // chrome.downloads.download follows redirects with browser credentials.
        // Refuse redirects entirely and omit cookies so a download cannot make
        // even an anonymous request to an unapproved intermediate host.
        let response: Response;
        try {
          response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        } catch {
          throw new CmdError('DOWNLOAD_FAILED', 'download request failed or its redirect was not permitted');
        }
        if (!response.url) {
          await response.body?.cancel().catch(() => undefined);
          throw new CmdError('DOWNLOAD_FAILED', 'download did not resolve to a valid address');
        }
        try { await this.assertAllowed(response.url, 'download_file'); }
        catch (err) { await response.body?.cancel().catch(() => undefined); throw err; }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new CmdError('DOWNLOAD_FAILED', `download returned HTTP ${response.status}`);
        }
        // The bytes reach Chrome as a data: URL, so Chrome cannot name the file
        // itself: use the server's filename or the URL's last path segment.
        const name = sanitizeDownloadName(requestedName ?? inferDownloadName(response.headers.get('content-disposition'), response.url));
        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > MAX_DOWNLOAD_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new CmdError('DOWNLOAD_FAILED', 'download exceeds the 50 MiB extension limit');
        }
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        const reader = response.body?.getReader();
        if (reader) {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              totalBytes += value.byteLength;
              if (totalBytes > MAX_DOWNLOAD_BYTES) {
                await reader.cancel();
                throw new CmdError('DOWNLOAD_FAILED', 'download exceeds the 50 MiB extension limit');
              }
              chunks.push(value);
            }
          } catch (err) {
            await reader.cancel().catch(() => undefined);
            throw err;
          }
        }
        const bytesView = new Uint8Array(totalBytes);
        let copied = 0;
        for (const chunk of chunks) { bytesView.set(chunk, copied); copied += chunk.byteLength; }
        const encoded: string[] = [];
        // Keep each temporary binary string small and align chunks to complete
        // Base64 triplets so padding appears only at the end.
        const base64ChunkBytes = 0x6000;
        for (let offset = 0; offset < bytesView.length; offset += base64ChunkBytes) {
          const end = Math.min(bytesView.length, offset + base64ChunkBytes);
          let binary = '';
          for (let i = offset; i < end; i += 0x4000) {
            binary += String.fromCharCode(...bytesView.subarray(i, Math.min(end, i + 0x4000)));
          }
          encoded.push(btoa(binary));
        }
        const dataUrl = `data:application/octet-stream;base64,${encoded.join('')}`;
        const downloadId = await chrome.downloads.download({ url: dataUrl, filename: name, saveAs: false });
        const item = await waitForDownloadComplete(downloadId);
        const bytes = item.fileSize > 0 ? item.fileSize : item.bytesReceived;
        return {
          path: item.filename,
          sourcePath: item.filename,
          downloadId,
          backend: 'extension',
          bytes,
          suggestedName: name,
        };
      }

      // -- upload: set local file(s) on a file <input> via CDP DOM.setFileInputFiles --
      case 'upload_file': {
        const id = await targetTab(cmd);
        const sel = requireSelector(cmd);
        const files = Array.isArray(cmd.params.files) ? cmd.params.files.map(String) : [];
        if (files.length === 0) throw new CmdError('BAD_ARGS', 'upload_file requires a non-empty "files" array');
        if (!(await waitForSelector(id, sel, undefined))) {
          throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
        }
        // Chrome refuses DOM.setFileInputFiles ("Not allowed") unless the person
        // has switched on file access for this extension. Without it, attach the
        // bytes the server sent instead; only large files still need the setting.
        const fileData = parseUploadData(cmd.params.fileData);
        if (!(await chrome.extension.isAllowedFileSchemeAccess())) {
          if (!fileData) throw new CmdError('POLICY_DENIED', UPLOAD_FILE_ACCESS_MESSAGE);
          await attachUploadData(id, sel, fileData);
          return { ok: true, via: 'bytes' };
        }
        try { await withDebugger(id, async (t) => {
          const doc = (await chrome.debugger.sendCommand(t, 'DOM.getDocument', { depth: 0 })) as { root?: { nodeId: number } };
          const rootId = doc.root?.nodeId;
          if (!rootId) throw new CmdError('CDP_ERROR', 'could not read the document root');
          const found = (await chrome.debugger.sendCommand(t, 'DOM.querySelector', { nodeId: rootId, selector: sel })) as { nodeId?: number };
          if (!found.nodeId) throw new CmdError('SELECTOR_NOT_FOUND', `no element for selector: ${sel}`);
          try {
            await chrome.debugger.sendCommand(t, 'DOM.setFileInputFiles', { files, nodeId: found.nodeId });
          } catch (err) {
            if (/Not allowed/i.test(String((err as Error)?.message ?? err))) throw new CmdError('POLICY_DENIED', UPLOAD_FILE_ACCESS_MESSAGE);
            throw err;
          }
        }); } catch (err) {
          // Chrome refused the path route (file access, or a page Chrome will not
          // let the debugger into): attach the bytes when the server sent them.
          // Only those two refusals: a site or permission refusal must stand.
          const blocked = err instanceof CmdError
            && (err.message === UPLOAD_FILE_ACCESS_MESSAGE || err.message.includes('has put its own frame into this page'));
          if (!fileData || !blocked) throw err;
          await attachUploadData(id, sel, fileData);
          return { ok: true, via: 'bytes' };
        }
        return { ok: true };
      }

      // -- frames: the ids an injection can target, plus each frame's URL.
      //    Read via a probe injection rather than chrome.webNavigation so no
      //    extra host-level permission is needed to see them. --
      case 'frames_list': {
        const id = await targetTab(cmd);
        const probes = await chrome.scripting
          .executeScript({
            target: { tabId: id, allFrames: true },
            func: pageOp as unknown as (...a: unknown[]) => unknown,
            args: [{ op: 'probe' } as unknown as Record<string, unknown>],
          })
          .catch(() => []);
        const frames = probes.map((r) => {
          const res = (r.result ?? {}) as { url?: string; title?: string };
          return {
            frameId: r.frameId ?? 0,
            top: (r.frameId ?? 0) === 0,
            url: res.url ?? '',
            title: res.title ?? '',
          };
        });
        return { frames, count: frames.length };
      }

      // -- observers: read (and configure) the in-page console/network/dialog
      //    buffers. The hook is normally registered at document_start; a page
      //    that loaded before registration gets it injected here, and the caller
      //    is told capture only starts from that moment. --
      case 'observers': {
        const id = await targetTab(cmd);
        const frameIds = await this.frames(cmd, id);
        const opts = {
          console: cmd.params.console === true,
          network: cmd.params.network === true,
          dialogs: cmd.params.dialogs === true,
          sinceSeq: typeof cmd.params.sinceSeq === 'number' ? (cmd.params.sinceSeq as number) : 0,
          limit: typeof cmd.params.limit === 'number' ? (cmd.params.limit as number) : 200,
          clear: cmd.params.clear === true,
          setPolicy: typeof cmd.params.setPolicy === 'string' ? (cmd.params.setPolicy as string) : null,
          promptText: typeof cmd.params.promptText === 'string' ? (cmd.params.promptText as string) : null,
          includeResources: cmd.params.includeResources === true,
        };

        // The hook records per FRAME (it is registered in all of them), so a
        // read spans exactly the frames this command is authorized for — the
        // top one by default, like every other tool.
        const read = async (): Promise<Array<{ frameId: number; out: Record<string, unknown> }>> => {
          const results = await chrome.scripting.executeScript({
            target: scriptTarget(id, frameIds),
            func: readObservers as unknown as (...a: unknown[]) => unknown,
            args: [OBSERVER_GLOBAL, opts],
            world: 'MAIN',
          });
          return results.map((r) => ({
            frameId: r.frameId ?? 0,
            out: ((r.result as Record<string, unknown> | undefined) ?? { installed: false }),
          }));
        };

        let frames = await read();
        let justInstalled = false;
        if (!frames.some((f) => f.out.installed === true)) {
          // Late install: everything from here on is captured, nothing before it.
          await chrome.scripting
            .executeScript({ target: scriptTarget(id, frameIds), files: ['page-hook.js'], world: 'MAIN' })
            .catch(() => undefined);
          frames = await read();
          justInstalled = frames.some((f) => f.out.installed === true);
        }

        const live = frames.filter((f) => f.out.installed === true);
        if (live.length === 0) return { installed: false };

        // Merge across frames, tagging each entry with the frame it came from and
        // ordering by time so a cross-frame story reads in the order it happened.
        const merge = (key: string): unknown[] => {
          const all: Array<Record<string, unknown>> = [];
          for (const f of live) {
            for (const e of (f.out[key] as Array<Record<string, unknown>>) ?? []) {
              all.push(f.frameId === 0 ? e : { ...e, frameId: f.frameId });
            }
          }
          return all.sort((a, b) => Number(a.ts ?? 0) - Number(b.ts ?? 0));
        };

        const top = live.find((f) => f.frameId === 0) ?? live[0];
        return {
          installed: true,
          hookVersion: top.out.hookVersion,
          dialogPolicy: top.out.dialogPolicy,
          dropped: live.some((f) => f.out.dropped === true),
          ...(opts.console ? { console: merge('console') } : {}),
          ...(opts.network ? { network: merge('network') } : {}),
          ...(opts.dialogs ? { dialogs: merge('dialogs') } : {}),
          ...(live.length > 1 ? { frames: live.length } : {}),
          ...(justInstalled
            ? {
                justInstalled: true,
                note:
                  'the observer hook was installed just now, so these buffers start empty - ' +
                  'reload the page to capture what happens during load',
              }
            : {}),
        };
      }

      // -- print_pdf: Page.printToPDF over the same one-op debugger attach the
      //    screenshot path uses. Returns base64; the server writes the file. --
      case 'print_pdf': {
        const id = await targetTab(cmd);
        const params: Record<string, unknown> = {
          printBackground: cmd.params.printBackground !== false,
          landscape: cmd.params.landscape === true,
          preferCSSPageSize: cmd.params.preferCSSPageSize === true,
        };
        if (typeof cmd.params.scale === 'number') params.scale = cmd.params.scale;
        if (typeof cmd.params.paperWidth === 'number') params.paperWidth = cmd.params.paperWidth;
        if (typeof cmd.params.paperHeight === 'number') params.paperHeight = cmd.params.paperHeight;
        if (typeof cmd.params.pageRanges === 'string') params.pageRanges = cmd.params.pageRanges;

        const data = await withDebugger(id, async (t) => {
          const res = (await chrome.debugger.sendCommand(t, 'Page.printToPDF', params)) as { data?: string };
          return res.data ?? '';
        }, 25_000); // a long document takes a while to lay out; still under the 30s call timeout
        if (!data) throw new CmdError('CDP_ERROR', 'Chrome returned an empty PDF');
        const t = await chrome.tabs.get(id);
        return { dataBase64: data, mimeType: 'application/pdf', url: t.url ?? '', title: t.title ?? '' };
      }

      default:
        throw new CmdError('UNKNOWN_METHOD', `unhandled method: ${cmd.method}`);
    }
  }
}

function requireSelector(cmd: CommandFrame): string {
  const sel = resolveSelector(cmd);
  if (!sel) {
    throw new CmdError('BAD_ARGS', 'this command needs a "selector" or a "ref" from snapshot()');
  }
  return sel;
}
