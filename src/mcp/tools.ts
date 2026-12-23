import { createClientIdentity, currentClientIdentity, withClientIdentity, type ClientIdentity } from '../bridge/client-identity';
/**
 * src/mcp/tools.ts — the MCP tool surface: the advertised catalog
 * (`TOOL_DEFINITIONS`, each with a zod `inputSchema`), the name→handler dispatch
 * (`TOOL_HANDLERS`), the never-throw firewall (`dispatchToolCall`), and
 * `registerTools()` which registers every tool on an `McpServer` via
 * `registerTool` — the SDK validates the zod schema before dispatch runs.
 *
 * Each handler: validate args → **policy-gate against the relevant URL** → call
 * the active Executor (or a server-side helper) → serialize via an envelope.
 * Nothing here throws to the transport: `dispatchToolCall` renders any thrown
 * `Error` as an `isError` result.
 */

import { existsSync, realpathSync, renameSync } from 'node:fs';
import { basename, dirname, join, resolve as pathResolve, sep } from 'node:path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { DrawStroke, WireMethod } from '../../shared/protocol';
import type { DialogPolicy, Executor, FrameOpts, TabInfo, Target, WaitUntil } from '../executor/types';
import { ExecutorError } from '../executor/types';
import { getManager } from '../executor/manager';
import { assertUrlAllowed, hostOf, isDomainAllowed, isUrlGated, type Policy } from '../security/policy';
import { evaluatePolicy, isMutatingMethod } from '../../shared/policy';
import { errorResult, imageResult, jsonResult, textResult } from './envelopes';
import {
  capHtml,
  capText,
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_OUTPUT_BYTES,
  MIN_OUTPUT_BYTES,
  truncationMeta,
} from './limits';
import { runBatch } from './batch';
import { personStep, waitForPerson } from './person-wait';
import { extractLinks, fillForm, readAsMarkdown } from './helpers';
import { compileRedactionPattern, NO_REDACTION, redactHtml, redactText, type RedactionConfig } from './redact';
import { resolveLocator, hasLocator, type Locator } from './locate';
import { diffSnapshots, lastSnapshot, rememberSnapshot, resetSnapshots, scopeOf } from './snapdiff';
import { compareWatch, createWatch, listWatches, readWatch, removeWatch, safeSnapshot } from './page-watch';
import { describeAuthWall, detectAuthWall, type AuthWall } from '../../shared/auth-wall';
import { noteBytes, noteGate, noteRedactions, withAudit, type CallAudit } from './audit';
import { logDebug, logErr } from './log';
import { listTasks } from '../bridge/tasks';
import { noteMcpModel, noteToolCall } from '../telemetry';
import type { BridgeServer } from '../bridge/server';
import { resolveDataDir, resolveProfileDir, sanitizeName } from '../config';
import { requireAccess } from '../access';
import {
  appendHistory,
  getActiveWorkspace,
  peekActiveWorkspace,
  saveBinary,
  saveResult,
  saveScreenshot,
  switchWorkspace,
} from '../bridge/workspace';
import {
  asArgs,
  MAX_TEXT_LEN,
  McpToolError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  optionalTarget,
  requireString,
  requireTarget,
  requireWithinLength,
} from './validators';

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface ToolDefinition {
  name: string;
  description: string;
  /** zod raw shape passed to `McpServer.registerTool`; the SDK validates it before dispatch. */
  inputSchema: z.ZodRawShape;
}

/**
 * Element targeting, defined ONCE and spread whole by every tool that acts on
 * an element. `TARGET_PROPS` is the plain selector|ref pair (for tools whose
 * handler resolves a node and nothing else); `LOCATOR_PROPS` is the full block
 * — selector | ref | role+name, in any frame — and is what click/type/hover/
 * select_option spread as a single object.
 *
 * Keeping the block in one place is also what keeps `tools/list` cheap: these
 * seven fields repeat across a dozen tools, so every byte of prose here is paid
 * a dozen times on EVERY turn. Detail an agent does not need on every call
 * belongs in the owning tool's description (`frames_list`, `auth_check`) or the
 * README, not here.
 *
 * A handler that needs a target calls `requireTarget`; ambiguity fails loudly
 * rather than acting on the wrong element.
 */
const TARGET_PROPS = {
  selector: z.string().describe('CSS selector (or pass ref)').optional(),
  ref: z.string().describe('Element ref from a snapshot').optional(),
} as const;

/**
 * Frame targeting. Omitted = the top frame. `allFrames` is the one to reach for
 * when a selector "should" match but does not — the element is almost always
 * inside an iframe. Every frame is authorized against its own URL, so a scan
 * never reaches a site the allowlist does not cover.
 */
const FRAME_PROPS = {
  frameId: z.number().describe('Frame id from frames_list').optional(),
  allFrames: z.boolean().describe('Act on the first match in ANY frame (the element may be in an iframe)').optional(),
} as const;

/**
 * The full locator block. role+name targets an element the way a person reads
 * the page, so an action needs no snapshot first; resolution is server-side.
 */
const LOCATOR_PROPS = {
  ...TARGET_PROPS,
  // These tools take role+name too, so their `selector` says so; the tools that
  // only resolve a node keep the plain TARGET_PROPS wording.
  selector: z.string().describe('CSS selector (or ref, or role+name)').optional(),
  role: z.string().describe('ARIA role, e.g. button|link|textbox (pair with name)').optional(),
  name: z.string().describe('Accessible name / visible label (pair with role)').optional(),
  nth: z.number().describe('0-based index when role+name is ambiguous').optional(),
  ...FRAME_PROPS,
} as const;

const tabIdField = z.string().describe("Tab id (default: agent's tab)").optional();
const authWallField = z.boolean().describe('Error with [AUTH_REQUIRED] if this lands on a sign-in wall (expired session)').optional();

const snapshotAfterField = z
  .boolean()
  .describe('Return what CHANGED on the page after this action instead of making you re-read it')
  .optional();
const maxBytesField = z
  .number()
  .describe(`Cap returned content at N UTF-8 bytes (default ${DEFAULT_MAX_OUTPUT_BYTES}); the full payload still lands in results/`)
  .optional();
const waitUntilField = z.enum(['load', 'domcontentloaded', 'networkidle']).describe('When to consider navigation done').optional();

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: 'tabs_list', description: 'List open browser tabs.', inputSchema: {} },
  { name: 'tab_select', description: "Make a tab the agent's tab by tabId, in the background: calls without tabId go to it and the user stays on their own tab. Pass show:true only to bring it to the front for the user.", inputSchema: { tabId: z.string(), show: z.boolean().optional() } },
  { name: 'tab_new', description: "Open a NEW tab (optionally at a URL) in the background, leaving the user's tab alone; it becomes the agent's tab, where calls without tabId go. Pass active:true to show it to the user.", inputSchema: { url: z.string().optional(), active: z.boolean().optional() } },
  { name: 'tab_close', description: 'Close a tab by tabId.', inputSchema: { tabId: z.string() } },

  { name: 'navigate', description: "Open a URL. If that exact page is open, uses it as is (personsTab:true: user's tab, read by tabId, act only if asked); else opens a background tab. tabId loads it there.", inputSchema: { url: z.string(), tabId: tabIdField, waitUntil: waitUntilField, failOnAuthWall: authWallField } },
  { name: 'back', description: 'Go back in history.', inputSchema: { tabId: tabIdField, failOnAuthWall: authWallField } },
  { name: 'forward', description: 'Go forward in history.', inputSchema: { tabId: tabIdField, failOnAuthWall: authWallField } },
  { name: 'reload', description: 'Reload the active (or given) tab.', inputSchema: { tabId: tabIdField, waitUntil: waitUntilField, failOnAuthWall: authWallField } },

  { name: 'click', description: 'Click an element. Target by selector, a snapshot ref, or role+name (e.g. role:"button", name:"Sign in") - the locator needs no snapshot first. trusted=true uses real OS-level input.', inputSchema: { ...LOCATOR_PROPS, tabId: tabIdField, button: z.enum(['left', 'right', 'middle']).optional(), clickCount: z.number().optional(), trusted: z.boolean().optional(), snapshotAfter: snapshotAfterField, failOnAuthWall: authWallField } },
  { name: 'draw', description: 'Draw freehand strokes with real mouse input. Points use CSS pixels from the top-left of the browser viewport; activate the site’s drawing tool first. Each stroke needs at least two points.', inputSchema: { strokes: z.array(z.object({ points: z.array(z.object({ x: z.number().finite(), y: z.number().finite() })).min(2).max(1000) })).min(1).max(100), tabId: tabIdField } },
  { name: 'type', description: 'Type text into an element (target by selector, ref, or role+name). trusted=true sends real keystrokes (works on React/Vue controlled inputs).', inputSchema: { ...LOCATOR_PROPS, text: z.string(), tabId: tabIdField, clear: z.boolean().optional(), pressEnter: z.boolean().optional(), keyEvents: z.boolean().optional(), trusted: z.boolean().optional(), snapshotAfter: snapshotAfterField, failOnAuthWall: authWallField } },
  { name: 'select_option', description: 'Select option(s) of a <select> by value or visible label.', inputSchema: { ...LOCATOR_PROPS, values: z.array(z.string()), tabId: tabIdField, snapshotAfter: snapshotAfterField, failOnAuthWall: authWallField } },
  { name: 'press', description: 'Press a key (with optional modifiers).', inputSchema: { key: z.string(), modifiers: z.array(z.string()).optional(), tabId: tabIdField, failOnAuthWall: authWallField } },
  { name: 'hover', description: 'Hover over an element.', inputSchema: { ...LOCATOR_PROPS, tabId: tabIdField, snapshotAfter: snapshotAfterField } },
  { name: 'scroll', description: 'Scroll the page or to an element.', inputSchema: { ...TARGET_PROPS, ...FRAME_PROPS, x: z.number().optional(), y: z.number().optional(), deltaX: z.number().optional(), deltaY: z.number().optional(), tabId: tabIdField } },

  { name: 'screenshot', description: 'Capture a screenshot (page or element). Default is JPEG (quality 70) at CSS-pixel size, which is several times smaller than PNG and reads fine. Pass format:"png" for lossless, quality 1-100 for JPEG, scale 2 for device pixels on a Retina display or 0.5 to shrink.', inputSchema: { ...TARGET_PROPS, ...FRAME_PROPS, fullPage: z.boolean().optional(), format: z.enum(['jpeg', 'png']).optional(), quality: z.number().optional(), scale: z.number().optional(), tabId: tabIdField } },
  { name: 'get_text', description: 'Get visible text of the page or an element.', inputSchema: { ...TARGET_PROPS, ...FRAME_PROPS, tabId: tabIdField, maxBytes: maxBytesField } },
  { name: 'get_html', description: 'Get HTML of the page or an element. Output is capped (see maxBytes) and cut at a tag boundary; narrow it with `selector` rather than raising the cap when you can. Password field values are always blanked.', inputSchema: { ...TARGET_PROPS, ...FRAME_PROPS, outer: z.boolean().optional(), tabId: tabIdField, maxBytes: maxBytesField } },
  { name: 'snapshot', description: 'Accessibility snapshot: interactive elements with refs to target by `ref` (more reliable than guessing CSS selectors). Pass diff:true to get only what changed since the last snapshot of this tab - far cheaper in a click/read loop. Password fields appear as secret:true with no value.', inputSchema: { interactiveOnly: z.boolean().optional(), max: z.number().optional(), diff: z.boolean().describe('Return added/removed/changed elements since the previous snapshot of this tab instead of the whole tree').optional(), failOnAuthWall: authWallField, ...FRAME_PROPS, tabId: tabIdField } },
  { name: 'page_watch', description: 'Save a local page checkpoint and compare it later. Actions: create (name), compare (watchId), list, delete. Stores accessibility labels and state, never form values. Site allowlist still applies.', inputSchema: { action: z.enum(['create', 'compare', 'list', 'delete']), name: z.string().optional(), watchId: z.string().optional(), tabId: tabIdField } },
  { name: 'get_cookies', description: "Cookies for the tab's URL (or url); values need --enable-cookie-values.", inputSchema: { url: z.string().optional(), tabId: tabIdField } },
  { name: 'storage', description: 'Read/write localStorage (or sessionStorage). op: get|set|remove|clear.', inputSchema: { op: z.enum(['get', 'set', 'remove', 'clear']), key: z.string().optional(), value: z.string().optional(), session: z.boolean().optional(), tabId: tabIdField } },
  { name: 'eval', description: 'Evaluate JavaScript in the page (disabled in safe-mode).', inputSchema: { expression: z.string(), awaitPromise: z.boolean().optional(), ...FRAME_PROPS, tabId: tabIdField } },
  { name: 'wait_for', description: 'Wait for a selector or text to appear/disappear.', inputSchema: { selector: z.string().optional(), textContains: z.string().optional(), gone: z.boolean().optional(), timeoutMs: z.number().optional(), ...FRAME_PROPS, tabId: tabIdField, failOnAuthWall: authWallField } },

  { name: 'extract_links', description: 'Extract anchors from the page or a subtree. dedupe=true collapses links sharing an href (nav/footer noise); limit caps the count.', inputSchema: { selector: z.string().optional(), sameOriginOnly: z.boolean().optional(), dedupe: z.boolean().optional(), limit: z.number().optional(), ...FRAME_PROPS, tabId: tabIdField } },
  { name: 'read_as_markdown', description: 'Read the page (or subtree) as readable markdown.', inputSchema: { selector: z.string().optional(), ...FRAME_PROPS, tabId: tabIdField, maxBytes: maxBytesField } },
  { name: 'fill_form', description: 'Fill multiple fields (keyed by selector) and optionally submit.', inputSchema: { fields: z.record(z.string(), z.union([z.string(), z.boolean()])), submitSelector: z.string().optional(), ...FRAME_PROPS, tabId: tabIdField, failOnAuthWall: authWallField } },
  { name: 'download_file', description: 'Download a file by URL or from a link element.', inputSchema: { url: z.string().optional(), ...TARGET_PROPS, suggestedName: z.string().optional(), tabId: tabIdField } },
  { name: 'upload_file', description: 'Set local file(s) on a file <input> (target by selector or ref) — uploads without the OS dialog. Requires --enable-uploads. `files` are absolute local paths.', inputSchema: { ...TARGET_PROPS, files: z.array(z.string()), tabId: tabIdField } },

  {
    name: 'frames_list',
    description:
      "List the tab's frames (the top document plus every iframe the extension can reach), with each frame's id and URL. Use it when a selector that should match does not: the element is probably in one of these frames, and you can then pass frameId (or allFrames:true) to act inside it.",
    inputSchema: { tabId: tabIdField },
  },
  {
    name: 'console_logs',
    description:
      'Console output and uncaught errors recorded on the page (requires --enable-observers). This is how you find out WHY a page misbehaved rather than only what it looks like afterwards. Pass sinceSeq to poll for what is new, clear:true to drain.',
    inputSchema: {
      level: z.enum(['log', 'info', 'warn', 'error', 'debug', 'exception']).describe('Only entries at this level').optional(),
      ...FRAME_PROPS,
      sinceSeq: z.number().describe('Only entries newer than this seq (from a previous call)').optional(),
      limit: z.number().describe('Max entries to return (default 200)').optional(),
      clear: z.boolean().describe('Empty the buffer after reading').optional(),
      tabId: tabIdField,
    },
  },
  {
    name: 'network_log',
    description:
      "Requests the page made - fetch and XMLHttpRequest with method, URL, status and duration (requires --enable-observers). Set includeResources:true to also list scripts/images/styles from Resource Timing (those carry timing and size but no status). Does not include the document request or headers.",
    inputSchema: {
      urlContains: z.string().describe('Only requests whose URL contains this substring').optional(),
      ...FRAME_PROPS,
      failedOnly: z.boolean().describe('Only requests that errored or returned status >= 400').optional(),
      includeResources: z.boolean().describe('Also include Resource Timing entries (scripts, images, styles)').optional(),
      sinceSeq: z.number().optional(),
      limit: z.number().optional(),
      clear: z.boolean().optional(),
      tabId: tabIdField,
    },
  },
  {
    name: 'dialogs',
    description:
      "Native dialogs (alert/confirm/prompt/beforeunload) the page raised, and how they were answered (requires --enable-observers). With observers on, dialogs are intercepted rather than left to block the renderer - which is what otherwise turns a click that opens a confirm() into a mystery TIMEOUT. Set policy:'accept' to answer confirms with true.",
    inputSchema: {
      policy: z.enum(['dismiss', 'accept']).describe("How to answer future dialogs (default dismiss: confirm->false, prompt->null)").optional(),
      ...FRAME_PROPS,
      promptText: z.string().describe("Text to answer prompt() with when policy is 'accept'").optional(),
      sinceSeq: z.number().optional(),
      limit: z.number().optional(),
      clear: z.boolean().optional(),
      tabId: tabIdField,
    },
  },
  {
    name: 'print_pdf',
    description:
      "Render the page to PDF through Chrome's own print pipeline and save it to the task's results/ dir. Returns the path and size, not the bytes - a PDF is not something to spend context on.",
    inputSchema: {
      landscape: z.boolean().optional(),
      printBackground: z.boolean().describe('Include background graphics (default true)').optional(),
      scale: z.number().describe('0.1 - 2.0').optional(),
      paperWidth: z.number().describe('Inches').optional(),
      paperHeight: z.number().describe('Inches').optional(),
      pageRanges: z.string().describe("e.g. '1-3, 5'").optional(),
      preferCSSPageSize: z.boolean().optional(),
      tabId: tabIdField,
    },
  },

  {
    name: 'proxy_status',
    description:
      "The active profile's proxy and the IP sites see. The user sets it per Chrome profile; for another IP, profile_use another profile.",
    inputSchema: {},
  },
  { name: 'chrome_status', description: 'Report backend/session status: paired browser profiles and how each was named, and flags for switched-off capabilities.', inputSchema: {} },
  { name: 'auth_check', description: 'Is the tab sitting on a sign-in wall? Reads the page (URL, title, password fields, sign-in controls) and returns { authRequired, confidence, signals }. Use it after a navigate, or whenever a step fails unexpectedly, to tell "the session expired" apart from "the agent got lost". Pass failOnAuthWall:true to get an [AUTH_REQUIRED] error instead of a verdict, so a harness can bucket the run as an auth failure.', inputSchema: { failOnAuthWall: authWallField, ...FRAME_PROPS, tabId: tabIdField } },

  { name: 'profile_use', description: 'Switch the active browser profile (identity). Subsequent downloads, results, screenshots, and the action log are stored under profiles/<name>/. Resets the active task to "default" unless you then call task_new.', inputSchema: { name: z.string().describe('Profile name (becomes a folder; sanitized to a safe path segment).') } },
  { name: 'profile_rename', description: 'Rename an automatically named browser profile (e.g. "profile-2" -> "work"). The name sticks across restarts; its saved artifacts move with it.', inputSchema: { from: z.string().describe('Current profile name'), to: z.string().describe('New profile name') } },
  { name: 'task_new', description: 'Start a new task (run) under the active profile. Creates profiles/<profile>/tasks/<name>/ with downloads/, results/, screenshots/ and makes it the active task so all captured artifacts land there.', inputSchema: { name: z.string().describe('Task name (becomes a folder; sanitized to a safe path segment).') } },
  { name: 'tasks_list', description: 'List every task across all profiles under the data dir, with sizes and download counts.', inputSchema: {} },
  { name: 'task_status', description: 'Report the active profile/task and the folder paths where this run\'s artifacts are stored.', inputSchema: {} },

  {
    name: 'batch',
    description:
      'Run multiple tool calls in one request — parallel (default) or serial. Each op is { tool, args } and goes through the same policy gate, rate limit, and error handling as a direct call. In parallel mode, tab-scoped ops MUST pass an explicit tabId (the active-tab default is unsafe under concurrency). Use to drive several tabs at once (e.g. open tabs, then batch get_text across them). Cannot be nested.',
    inputSchema: {
      ops: z
        .array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }))
        .describe('Operations to run; each is a tool name + its args.'),
      mode: z.enum(['parallel', 'serial']).describe('Default "parallel".').optional(),
      stopOnError: z.boolean().describe('Serial mode only: stop after the first failing op (the rest are skipped).').optional(),
      maxConcurrency: z.number().describe('Parallel mode: max ops in flight at once (default 6).').optional(),
      maxResultBytes: z.number().describe('Total payload budget across all ops (default 1048576). Ops past the budget are replaced by a one-line summary instead of their content, so a 50-op screenshot/get_html batch cannot flood the caller.').optional(),
    },
  },
];

// ---------------------------------------------------------------------------
// Tool allowlist (--tools)
// ---------------------------------------------------------------------------

/** Every advertised tool name, in catalog order. */
export const TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.map((d) => d.name);

/** `null` = the whole catalog (the default). */
let toolAllowlist: Set<string> | null = null;

/**
 * Restrict the tool surface to `names` (`--tools`). The catalog is the single
 * largest fixed cost of having this server connected: every tool's JSON Schema
 * is re-sent to the model on EVERY turn. A run that only reads pages has no use
 * for uploads, PDFs or task management, and should not pay for their schemas.
 *
 * Excluded tools are neither advertised in `tools/list` nor callable — a
 * `batch` op naming one is refused exactly like an unknown tool, so hiding a
 * tool is a real restriction and not just a display filter.
 *
 * Passing `null`/`undefined`/`[]` restores the full catalog. Unknown names
 * throw rather than being ignored: a typo that silently drops `click` from the
 * surface is far more expensive to debug than a startup error.
 */
export function setToolAllowlist(names: readonly string[] | null | undefined): void {
  if (!names || names.length === 0) {
    toolAllowlist = null;
    return;
  }
  const known = new Set(TOOL_NAMES);
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(
      `--tools: unknown tool ${unknown.map((n) => JSON.stringify(n)).join(', ')}. ` +
        `Known tools: ${TOOL_NAMES.join(', ')}`,
    );
  }
  toolAllowlist = new Set(names);
}

/** Is `name` on the surface? True for every catalog tool when no allowlist is set. */
export function isToolEnabled(name: string): boolean {
  return toolAllowlist === null || toolAllowlist.has(name);
}

// ---------------------------------------------------------------------------
// Policy-dead tools (capability gates)
// ---------------------------------------------------------------------------

/**
 * The wire method each tool is gated on, mirroring the `gate(ctx, ...)` call in
 * its handler. `null` = the tool touches no page and no capability (tab listing,
 * status, task bookkeeping, `batch` itself), so no policy can disable it.
 *
 * This exists so the catalog can drop tools the policy has switched off. The
 * catalog is re-sent to the model on EVERY turn, and a tool whose capability is
 * off can only ever answer POLICY_DENIED — so describing it is pure waste, and
 * it also invites the model to spend a call discovering that.
 *
 * Kept in step with the handlers by `assertNoDrift`, which fails startup if a
 * tool is missing an entry.
 */
const TOOL_GATE: Readonly<Record<string, WireMethod | null>> = {
  // no gate — always usable
  tabs_list: null,
  chrome_status: null,
  proxy_status: null,
  batch: null,
  profile_use: null,
  profile_rename: null,
  task_new: null,
  task_status: null,
  tasks_list: null,
  storage: null,
  // tab management (mutation-gated)
  tab_select: 'tab_select',
  tab_new: 'tab_new',
  tab_close: 'tab_close',
  // navigation (mutation-gated)
  navigate: 'navigate',
  back: 'back',
  forward: 'forward',
  reload: 'reload',
  // interaction (mutation-gated)
  click: 'click',
  draw: 'draw',
  type: 'type',
  select_option: 'type',
  press: 'press',
  hover: 'hover',
  scroll: 'scroll',
  fill_form: 'type',
  // reads (domain-gated only)
  screenshot: 'screenshot',
  get_text: 'get_text',
  get_html: 'get_html',
  snapshot: 'get_text',
  page_watch: 'get_text',
  get_cookies: 'get_text',
  extract_links: 'get_text',
  read_as_markdown: 'get_text',
  auth_check: 'get_text',
  wait_for: 'wait_for',
  frames_list: 'frames_list',
  print_pdf: 'print_pdf',
  // capability-gated
  eval: 'eval',
  download_file: 'download_file',
  upload_file: 'upload_file',
  console_logs: 'observers',
  network_log: 'observers',
  dialogs: 'observers',
};

/**
 * Would `method` be refused on EVERY page under this policy?
 *
 * Runs the REAL `evaluatePolicy` — the same function the gate and the extension
 * router run, so this can never disagree with them — but with the domain
 * allowlist set to the single probe host. Only the capability gates (eval / downloads /
 * uploads / observers / mutations) can then reject, which is exactly the
 * question we want: a tool blocked merely because the current tab is off the
 * allowlist stays advertised, since another tab may well be on it.
 */
function isCapabilityDenied(method: WireMethod, policy: Policy): boolean {
  return !evaluatePolicy('https://probe.invalid/', method, { ...policy, allowDomains: ['probe.invalid'] }).ok;
}

/**
 * Is `name` usable at all under `policy`? Undefined policy = advertise
 * everything (tests and any caller that builds a server without one).
 */
export function isToolPolicyUsable(name: string, policy?: Policy): boolean {
  if (!policy) return true;
  const method = TOOL_GATE[name];
  if (!method) return true;
  return !isCapabilityDenied(method, policy);
}

/**
 * The switchable capabilities, the flag that turns each on, and which wire
 * methods it covers. `probe` is any one method it gates, fed to the real
 * `isCapabilityDenied` so this can never disagree with the catalog filter.
 */
const CAPABILITIES: ReadonlyArray<{
  capability: string;
  flag: string;
  probe: WireMethod;
  covers: (m: WireMethod) => boolean;
}> = [
  { capability: 'mutations', flag: '--enable-mutations', probe: 'click', covers: isMutatingMethod },
  { capability: 'eval', flag: '--unsafe-enable-eval', probe: 'eval', covers: (m) => m === 'eval' },
  { capability: 'downloads', flag: '--enable-downloads', probe: 'download_file', covers: (m) => m === 'download_file' },
  { capability: 'uploads', flag: '--enable-uploads', probe: 'upload_file', covers: (m) => m === 'upload_file' },
  { capability: 'observers', flag: '--enable-observers', probe: 'observers', covers: (m) => m === 'observers' },
];

export interface DisabledCapability {
  capability: string;
  flag: string;
  hiddenTools: string[];
}

/**
 * Which capabilities the policy has switched off, the flag for each, and the
 * tools that left the catalog because of it. Surfaced by `chrome_status`: once
 * `navigate` is hidden the model cannot learn about it from a POLICY_DENIED
 * any more, so without this it would tell the user it "can't browse" instead
 * of naming the one flag that fixes it. Tools already cut by `--tools` are not
 * listed, since the flag would not bring them back.
 */
export function disabledCapabilities(policy: Policy): DisabledCapability[] {
  const out: DisabledCapability[] = [];
  for (const c of CAPABILITIES) {
    if (!isCapabilityDenied(c.probe, policy)) continue;
    const hiddenTools = enabledToolNames().filter((n) => {
      const m = TOOL_GATE[n];
      return m != null && c.covers(m);
    });
    if (hiddenTools.length > 0) out.push({ capability: c.capability, flag: c.flag, hiddenTools });
  }
  return out;
}

/** The `chrome_status` fields describing switched-off capabilities, or nothing. */
function capabilityStatus(policy: Policy): Record<string, unknown> {
  const off = disabledCapabilities(policy);
  if (off.length === 0) return {};
  return {
    disabledCapabilities: off,
    capabilityHint:
      'These tools are not available in this session because their capability is off. ' +
      'If the user asks for one of them, tell them to add the listed flag to the MCP Browser Extension ' +
      "server's entry (mcp-browser-extension) in their MCP config and restart the client.",
  };
}

/** The names actually advertised, in catalog order. */
export function enabledToolNames(): readonly string[] {
  return TOOL_NAMES.filter(isToolEnabled);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

interface ToolCtx {
  ex: Executor;
  policy: Policy;
}

type ToolHandler = (args: Record<string, unknown>, ctx: ToolCtx) => Promise<CallToolResult>;

const GATE_CONTEXT = 'cannot resolve the target tab URL for the policy gate';
/** How long the gate waits for a just-opened background tab to report its URL. */
const OPENING_TAB_WAIT_MS = 5_000;

/** What `get_cookies` returns in place of a value unless --enable-cookie-values is set. */
const COOKIE_VALUE_HIDDEN = '[hidden]';

/**
 * Resolve the URL the policy should be evaluated against: the URL of the tab
 * this very call will act on — the explicit `tabId` when the caller gave one,
 * the active tab only when they didn't.
 *
 * Gating on the ACTIVE tab regardless of `tabId` is an authorization bypass:
 * park an allowlisted page as active and every `tabId`-addressed read (get_text,
 * get_html, screenshot, eval, …) sails through against a tab whose origin was
 * never checked. The tab that gets touched is the tab that must be authorized.
 *
 * NEVER substitutes a placeholder URL, and never falls back to some *other*
 * tab. If the real origin is unknown, evaluating the policy against a stand-in
 * would silently allow or deny against the wrong origin with no signal to the
 * caller. So a `tabsList` failure (or a browser reporting no tabs at all)
 * propagates — the dispatch firewall renders it as an error carrying the code.
 *
 * Prefers a URL the backend already reported over asking again: the extension
 * rides the tab's landing URL home on every result frame, which is what keeps a
 * gated call to ONE round-trip instead of two. The active-tab cache serves calls
 * without a `tabId`; the per-tab cache (fed by results for that tab and by any
 * `tabs_list`) serves explicitly-targeted ones, so a parallel batch over N tabs
 * gates on the one listing that opened it rather than N more.
 */
async function gatedUrl(ex: Executor, tabId?: string): Promise<string> {
  const known = tabId ? ex.cachedTabUrl?.(tabId) : ex.cachedActiveUrl?.();
  if (known) return known;

  let tabs: TabInfo[];
  try {
    tabs = await ex.tabsList();
    // A tab opened a moment ago in the background has no URL until its
    // navigation commits (Chrome leaves it out of the list until then). Wait
    // for it rather than refusing the very next call aimed at it.
    if (tabId && ex.isOpeningTab?.(tabId)) {
      const deadline = Date.now() + OPENING_TAB_WAIT_MS;
      while (!tabs.find((t) => t.tabId === tabId)?.url && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        tabs = await ex.tabsList();
      }
    }
  } catch (err) {
    // Keep the underlying code (TIMEOUT / EXTENSION_DISCONNECTED / …) so the
    // caller can tell a transient bridge failure from a policy decision — the
    // rendered message is prefixed with it, since only the text crosses MCP.
    if (err instanceof ExecutorError) throw new ExecutorError(err.code, `${GATE_CONTEXT}: ${err.message}`);
    throw err; // an internal fault, not a browser one — don't relabel it
  }

  if (tabs.length === 0) {
    throw new ExecutorError('TAB_NOT_FOUND', `${GATE_CONTEXT}: the browser reports no open tabs`);
  }
  // The agent's tab was closed (by the person, say) and this call only reached
  // it by default. Never fall back to the tab the person is on: that is their
  // page (their inbox, say), not ours to click or type in.
  // Keep pointing at the closed tab, so the NEXT call is refused too, until the
  // agent opens or picks another (tab_new, navigate, tab_select).
  if (tabId && tabId === workTab && !tabs.some((t) => t.tabId === tabId)) {
    workTabClosed = true;
    throw new ExecutorError('TAB_NOT_FOUND',
      'The tab you were working in was closed. Open a new one with tab_new (or navigate, which opens one in the background), ' +
      'or pass a tabId from tabs_list to act on a specific tab.');
  }
  const target = tabId ? tabs.find((t) => t.tabId === tabId) : tabs.find((t) => t.active);
  if (!target) {
    throw new ExecutorError(
      'TAB_NOT_FOUND',
      tabId
        ? `${GATE_CONTEXT}: no open tab has id ${tabId} — call tabs_list for the current ids`
        : `${GATE_CONTEXT}: the browser reports open tabs but none active — pass an explicit tabId`,
    );
  }
  // An empty URL is Chrome declining to reveal one (a chrome:// page, or a tab
  // the extension has no host access to) — NOT an origin. Gating on '' would
  // produce a baffling "blocked on " denial that reads like a policy decision.
  if (!target.url) {
    throw new ExecutorError(
      'TAB_NOT_FOUND',
      `${GATE_CONTEXT}: the target tab (id ${target.tabId}) reports no URL. Chrome hides it for ` +
        `internal pages (chrome://, the Web Store) and until the extension has access to that site — ` +
        `switch to a normal page, or open the target site in a new tab.`,
    );
  }
  return target.url;
}

/**
 * Policy chokepoint. `opts.url` is the destination for navigation (it governs
 * instead of any current tab URL); `opts.tabId` is the tab the call will act on,
 * and MUST be threaded through by every URL-gated handler that accepts one —
 * omitting it silently authorizes the call against the active tab instead.
 *
 * Only resolves a tab URL for methods whose verdict actually depends on one
 * (`isUrlGated`). Tab management and the capability gates — eval, downloads,
 * uploads, mutations — are decided without any URL, so making them wait on the
 * tab list bought nothing and, worse, made `tab_new` fail exactly when the tab
 * list was unreadable: the one call that could dig you out.
 */
async function gate(ctx: ToolCtx, method: WireMethod, opts: { url?: string; tabId?: string } = {}): Promise<void> {
  const url = opts.url ?? (isUrlGated(method) ? await gatedUrl(ctx.ex, opts.tabId) : '');
  // New extensions own the local site mode and warning decisions. Check the
  // capability gates here first, then ask that exact paired browser to authorise
  // the URL. The browser checks again against the live page before execution.
  if (isUrlGated(method) && /^https?:\/\//i.test(url) && ctx.ex.checkSiteAccess) {
    assertUrlAllowed(url, method, { ...ctx.policy, allowDomains: [hostOf(url)] });
    if (await ctx.ex.checkSiteAccess(url)) { noteGate(url, true); return; }
  }
  try {
    assertUrlAllowed(url, method, ctx.policy);
  } catch (err) {
    noteGate(url, false);
    // Refused for its site (not for a switched-off capability): let the paired
    // browser offer the person a one-click Allow on its Options page.
    if (isUrlGated(method) && hostOf(url) && !isDomainAllowed(url, ctx.policy)) {
      profileBridge?.noteBlocked(hostOf(url), method);
    }
    throw err;
  }
  noteGate(url, true);
}

/**
 * The agent's tab: the one this session last opened (tab_new, or navigate
 * with no tab of its own yet) or picked (tab_select). Calls without a tabId go
 * there, not to whatever tab the person happens to be looking at, so working in
 * the background never disturbs the page they are on. Null until the agent opens
 * one; until then, reads still see the person's active tab ("look at this page").
 */
let workTab: string | null = null;
/** True once the agent's tab has closed: workTab still names it, so calls
 *  without a tabId are refused rather than reaching the person's tab. */
let workTabClosed = false;
function setWorkTab(id: string | null): void {
  workTab = id;
  workTabClosed = false;
  if (id) agentTabs.add(id);
}
/** Tabs this session opened (tab_new, navigate) or was pointed at (tab_select).
 *  Every other tab is the person's: navigate may find a page open there, but
 *  never adopts that tab, so later clicks and typing do not land in it. */
const agentTabs = new Set<string>();

/** An open tab already showing `url`: the same page, ignoring the #fragment and
 *  a trailing slash (www or not). Only that exact page counts: another page on
 *  the same site is not the one asked for. Tabs in `prefer` win a tie. */
export function findOpenPage<T extends { url: string; tabId?: string }>(tabs: T[], url: string, prefer?: Set<string>): T | undefined {
  let want: URL;
  try { want = new URL(url); } catch { return undefined; }
  const host = (h: string): string => h.replace(/^www\./i, '').toLowerCase();
  const path = (u: URL): string => u.pathname.replace(/\/+$/, '') || '/';
  const same = tabs.filter((t) => {
    try {
      const u = new URL(t.url);
      return u.protocol === want.protocol && host(u.host) === host(want.host) && path(u) === path(want) && u.search === want.search;
    } catch {
      return false;
    }
  });
  return same.find((t) => t.tabId !== undefined && prefer?.has(t.tabId)) ?? same[0];
}

/** Test seam, and what a profile switch does: forget the agent's tab. */
export function resetWorkTab(): void {
  setWorkTab(null);
  agentTabs.clear();
}

/** The tab a call acts on: the one it names, else the agent's tab, else (undefined) the active tab. */
const tabId = (args: Record<string, unknown>): string | undefined => optionalString(args, 'tabId') ?? workTab ?? undefined;

/** Frame targeting pulled off the raw args. */
const frameOpts = (args: Record<string, unknown>): FrameOpts => ({
  frameId: optionalNumber(args, 'frameId', { min: 0 }),
  allFrames: optionalBoolean(args, 'allFrames'),
});

const locatorOf = (args: Record<string, unknown>): Locator => ({
  role: optionalString(args, 'role'),
  name: optionalString(args, 'name'),
  nth: optionalNumber(args, 'nth', { min: 0, max: 999 }),
});

/**
 * Resolve whatever the caller used to point at an element: a CSS selector, a
 * snapshot ref, or a role+name locator. Exactly one of the three — mixing them
 * is a mistake worth reporting rather than silently preferring one.
 */
async function resolveTargetArg(ctx: ToolCtx, a: Record<string, unknown>): Promise<Target> {
  const direct = optionalString(a, 'selector') !== undefined || optionalString(a, 'ref') !== undefined;
  const loc = locatorOf(a);
  if (direct && hasLocator(loc)) {
    throw new McpToolError('give exactly one of selector | ref | role+name — not several at once');
  }
  if (!direct && hasLocator(loc)) {
    const found = await resolveLocator(ctx.ex, loc, { tabId: tabId(a), ...frameOpts(a) });
    return found.target;
  }
  // No locator: keep the original exactly-one-of validation and its message.
  return requireTarget(a);
}

/** Re-parse a redacted JSON string, falling back to the string when the
 *  substitution broke its syntax (a marker inside a string literal never does,
 *  but a caller is better served by the scrubbed text than by a throw). */
function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** Compiled redaction config per policy object (compiling per call is waste). */
const redactionCache = new WeakMap<Policy, RedactionConfig>();
function redaction(policy: Policy): RedactionConfig {
  if (!policy.redact) return NO_REDACTION;
  const hit = redactionCache.get(policy);
  if (hit) return hit;
  const cfg: RedactionConfig = {
    enabled: true,
    extra: (policy.redactPatterns ?? []).map(compileRedactionPattern),
  };
  redactionCache.set(policy, cfg);
  return cfg;
}

/** The scope a tab's remembered snapshot lives under. */
/**
 * Throw `[AUTH_REQUIRED]` when the caller asked for it and the page is a
 * high-confidence sign-in wall. Medium-confidence verdicts never fail a call: a
 * lone password field on an otherwise ordinary page is not worth aborting over.
 */
function failIfAuthWall(wall: AuthWall | null, url: string, a: Record<string, unknown>, policy: Policy): void {
  if (!wall || wall.confidence !== 'high') return;
  if (!authGuardOn(a, policy)) return;
  throw new ExecutorError('AUTH_REQUIRED', describeAuthWall(wall, url));
}

/** The guard is on for this call when the caller asked, or the server runs with `--fail-on-auth-wall`. */
function authGuardOn(a: Record<string, unknown>, policy: Policy): boolean {
  return optionalBoolean(a, 'failOnAuthWall') === true || policy.failOnAuthWall === true;
}

/**
 * After an action or history move: when the guard is on, look at the page the
 * tab landed on and fail with `AUTH_REQUIRED` if it is a sign-in wall. Costs
 * one snapshot round-trip, and only when the guard is on. The snapshot is
 * remembered for this tab so a later `snapshot { diff: true }` stays coherent.
 */
async function guardAuthWall(ctx: ToolCtx, a: Record<string, unknown>): Promise<void> {
  if (!authGuardOn(a, ctx.policy)) return;
  const snap = await ctx.ex.snapshot({ tabId: tabId(a), interactiveOnly: true, max: 200 });
  rememberSnapshot(snapScope(a), snap);
  failIfAuthWall(detectAuthWall(snap), snap.url, a, ctx.policy);
}

/**
 * A wait that timed out on a page that has become a sign-in wall is an auth
 * failure, not a slow page. With the guard on, reclassify it.
 */
async function reclassifyTimeout(ctx: ToolCtx, a: Record<string, unknown>, err: unknown): Promise<never> {
  if (err instanceof ExecutorError && err.code === 'TIMEOUT' && authGuardOn(a, ctx.policy)) {
    await guardAuthWall(ctx, a);
  }
  throw err;
}

/** The `authWall` field to spread onto a page-read result: present only when detected. */
function authWallOf(
  ctx: ToolCtx,
  snap: { url: string; title: string; nodes: Array<{ role: string; name: string; tag: string; secret?: boolean }> },
  a: Record<string, unknown>,
): { authWall?: AuthWall } {
  const wall = detectAuthWall(snap);
  failIfAuthWall(wall, snap.url, a, ctx.policy);
  return wall ? { authWall: wall } : {};
}

const snapScope = (a: Record<string, unknown>): string =>
  scopeOf(peekActiveWorkspace()?.profile ?? 'default', tabId(a));

/**
 * Render an action's result, optionally with what the action CHANGED on the
 * page. One extra round-trip buys the caller the delta instead of a full
 * re-read, which is the expensive half of every click-then-look loop.
 */
async function actionResult(
  ctx: ToolCtx,
  a: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<CallToolResult> {
  const wantDiff = optionalBoolean(a, 'snapshotAfter') === true;
  const guard = authGuardOn(a, ctx.policy);
  if (!wantDiff && !guard) return jsonResult(payload);
  const scope = snapScope(a);
  const previous = lastSnapshot(scope);
  const snap = await ctx.ex.snapshot({ tabId: tabId(a), max: 200, ...frameOpts(a) });
  // One snapshot serves both: the auth guard reads it first (and aborts the
  // call if the action landed on a sign-in wall), then the diff is built.
  failIfAuthWall(detectAuthWall(snap), snap.url, a, ctx.policy);
  const stored = rememberSnapshot(scope, snap);
  if (!wantDiff) return jsonResult(payload);
  const diff = diffSnapshots(previous, snap);
  return jsonResult({ ...payload, changed: { ...diff, snapshotId: stored.id, url: snap.url } });
}

/**
 * Shared body of console_logs / network_log / dialogs: one gate, one read, and
 * a straight answer when the hook is not there rather than an empty list that
 * reads like "nothing happened".
 */
async function readObservers(
  ctx: ToolCtx,
  a: Record<string, unknown>,
  which: { console?: boolean; network?: boolean; dialogs?: boolean },
  extra: { setPolicy?: DialogPolicy; promptText?: string; includeResources?: boolean } = {},
): Promise<Record<string, unknown>> {
  await gate(ctx, 'observers', { tabId: tabId(a) });
  if (!ctx.ex.observers) {
    throw new ExecutorError('UNSUPPORTED', 'this backend cannot read in-page observers');
  }
  const res = await ctx.ex.observers({
    tabId: tabId(a),
    ...frameOpts(a),
    ...which,
    ...extra,
    sinceSeq: optionalNumber(a, 'sinceSeq', { min: 0 }),
    limit: optionalNumber(a, 'limit', { min: 1, max: 1000 }),
    clear: optionalBoolean(a, 'clear'),
  });
  if (!res.installed) {
    throw new McpToolError(
      'the observer hook is not present on this page. It is registered for allowlisted sites when the ' +
        'server runs with --enable-observers; if it is on, reload the page so the hook is installed at load.',
    );
  }
  return res as unknown as Record<string, unknown>;
}
/** The caller's output cap for a content read, or the default. */
const maxBytes = (args: Record<string, unknown>): number =>
  optionalNumber(args, 'maxBytes', { min: MIN_OUTPUT_BYTES, max: MAX_OUTPUT_BYTES }) ?? DEFAULT_MAX_OUTPUT_BYTES;
const waitUntil = (args: Record<string, unknown>): WaitUntil | undefined =>
  optionalString(args, 'waitUntil') as WaitUntil | undefined;

/** Tools that don't act on a single tab (so `tabId` is irrelevant) — exempt from
 *  the parallel-batch explicit-tabId requirement. Everything else falls back to
 *  the active tab when `tabId` is omitted, which races under concurrency. */
const PARALLEL_TAB_EXEMPT = new Set([
  'tabs_list', 'tab_new', 'chrome_status', 'proxy_status', 'batch',
  'profile_use', 'profile_rename', 'task_new', 'tasks_list', 'task_status',
]);

/** Server-side tools that manage the task workspace and need no browser backend. */
const NO_BACKEND_TOOLS = new Set([
  'profile_use', 'profile_rename', 'task_new', 'tasks_list', 'task_status',
  // Must answer even when the active profile has no browser — that is exactly
  // when you need it to see which profiles ARE paired.
  'chrome_status',
]);

/** The bridge, for the profile tools that need live connection state. Set by
 *  the CLI once the bridge is up; null in tests that don't run one. */
let profileBridge: BridgeServer | null = null;
export function setProfileBridge(bridge: BridgeServer | null): void {
  profileBridge = bridge;
}

/** Project a Workspace to the path fields worth returning to the caller. */
function workspaceView(w: ReturnType<typeof getActiveWorkspace>): Record<string, unknown> {
  return {
    profile: w.profile,
    task: w.task,
    taskDir: w.taskDir,
    downloadDir: w.downloadDir,
    resultsDir: w.resultsDir,
    screenshotsDir: w.screenshotsDir,
    historyPath: w.historyPath,
  };
}

/** A known tool that operates on a specific tab — needs an explicit tabId in a parallel batch. */
function requiresExplicitTab(tool: string): boolean {
  return tool in TOOL_HANDLERS && !PARALLEL_TAB_EXEMPT.has(tool);
}

export const TOOL_HANDLERS: Record<string, ToolHandler> = {
  tabs_list: async (_a, ctx) => jsonResult(await ctx.ex.tabsList()),

  tab_select: async (a, ctx) => {
    await gate(ctx, 'tab_select');
    const id = requireString(a, 'tabId');
    // Showing the tab pulls the person off whatever they are doing, so only on request.
    if (optionalBoolean(a, 'show') === true) {
      const tab = await ctx.ex.tabSelect(id);
      setWorkTab(tab.tabId); // an explicit pick: later calls follow it
      return jsonResult(tab);
    }
    const tab = (await ctx.ex.tabsList()).find((t) => t.tabId === id);
    if (!tab) throw new McpToolError(`no open tab with tabId ${id}; call tabs_list for the current ids`);
    setWorkTab(tab.tabId); // an explicit pick: later calls follow it
    return jsonResult({ ...tab, shown: false });
  },
  tab_new: async (a, ctx) => {
    await gate(ctx, 'tab_new');
    // Opening a tab at a URL loads it like navigate does, so gate it the same way.
    const url = optionalString(a, 'url');
    if (url !== undefined) await gate(ctx, 'navigate', { url });
    // Background unless asked: focusing it would pull the person off their tab.
    const tab = await ctx.ex.tabNew(url, { active: optionalBoolean(a, 'active') ?? false });
    setWorkTab(tab.tabId);
    return jsonResult(tab);
  },
  tab_close: async (a, ctx) => {
    await gate(ctx, 'tab_close');
    const id = requireString(a, 'tabId');
    const res = await ctx.ex.tabClose(id);
    if (workTab === id) workTabClosed = true;
    // Closing the agent's own tab does not hand later calls to the person's
    // active tab: they stay aimed at the closed one and are refused until the
    // agent opens or picks another.
    return jsonResult(res);
  },

  navigate: async (a, ctx) => {
    const url = requireString(a, 'url');
    await gate(ctx, 'navigate', { url });
    // A tab named in the call: the person (or agent) chose it, so load it there.
    // Otherwise never replace a page that is already open, the agent's own
    // included: if this exact page is already open in some tab, use that tab as
    // it is; if not, open it in a new background tab.
    let extra: Record<string, unknown> = {};
    let nav: Record<string, unknown>;
    // The tab the page ended up in, for the sign-in check below.
    let navTab = tabId(a);
    if (optionalString(a, 'tabId')) {
      nav = { ...(await ctx.ex.navigate({ url, tabId: tabId(a), waitUntil: waitUntil(a) })) };
    } else {
      const open = findOpenPage(await ctx.ex.tabsList(), url, agentTabs);
      if (open && agentTabs.has(open.tabId)) {
        setWorkTab(open.tabId);
        nav = { url: open.url, title: open.title };
        extra = { tabId: open.tabId, alreadyOpen: true };
        navTab = open.tabId;
      } else if (open) {
        // The person's own tab: report it so the agent can read it by tabId,
        // but do not make it the agent's tab. Calls without a tabId keep going
        // to the agent's tab, so nothing is clicked or typed into the person's
        // page by default.
        nav = { url: open.url, title: open.title };
        extra = {
          tabId: open.tabId, alreadyOpen: true, personsTab: true,
          note: "This page is open in the person's own tab. Pass this tabId to read it; click or type there only if the person asked you to.",
        };
        navTab = open.tabId;
      } else {
        await gate(ctx, 'tab_new');
        const opened = (await ctx.ex.tabNew(undefined, { active: false })).tabId;
        setWorkTab(opened);
        nav = { ...(await ctx.ex.navigate({ url, tabId: opened, waitUntil: waitUntil(a) })) };
        extra = { tabId: opened, openedNewTab: true };
        navTab = opened;
      }
    }
    nav = { ...nav, ...extra };
    if (!authGuardOn(a, ctx.policy)) return jsonResult(nav);
    // Guard on: the check costs one snapshot round-trip after the navigation.
    const snap = await ctx.ex.snapshot({ tabId: navTab, interactiveOnly: true, max: 200 });
    rememberSnapshot(snapScope({ ...a, tabId: navTab }), snap);
    return jsonResult({ ...nav, ...authWallOf(ctx, snap, a) });
  },
  back: async (a, ctx) => {
    await gate(ctx, 'back', { tabId: tabId(a) });
    const res = await ctx.ex.back(tabId(a));
    await guardAuthWall(ctx, a);
    return jsonResult(res);
  },
  forward: async (a, ctx) => {
    await gate(ctx, 'forward', { tabId: tabId(a) });
    const res = await ctx.ex.forward(tabId(a));
    await guardAuthWall(ctx, a);
    return jsonResult(res);
  },
  reload: async (a, ctx) => {
    await gate(ctx, 'reload', { tabId: tabId(a) });
    const res = await ctx.ex.reload({ tabId: tabId(a), waitUntil: waitUntil(a) });
    await guardAuthWall(ctx, a);
    return jsonResult(res);
  },

  click: async (a, ctx) => {
    await gate(ctx, 'click', { tabId: tabId(a) });
    const t = await resolveTargetArg(ctx, a);
    const res = await ctx.ex.click(t, {
      tabId: tabId(a),
      ...frameOpts(a),
      button: optionalString(a, 'button') as 'left' | 'right' | 'middle' | undefined,
      clickCount: optionalNumber(a, 'clickCount', { min: 1, max: 3 }),
      trusted: optionalBoolean(a, 'trusted'),
    });
    return actionResult(ctx, a, res as unknown as Record<string, unknown>);
  },
  draw: async (a, ctx) => {
    await gate(ctx, 'draw', { tabId: tabId(a) });
    const strokes = a.strokes as DrawStroke[];
    const pointCount = strokes.reduce((sum, stroke) => sum + stroke.points.length, 0);
    if (pointCount > 5000) throw new McpToolError('draw is limited to 5000 total points per call');
    const res = await ctx.ex.draw(strokes, { tabId: tabId(a) });
    return actionResult(ctx, a, res as unknown as Record<string, unknown>);
  },
  type: async (a, ctx) => {
    await gate(ctx, 'type', { tabId: tabId(a) });
    const t = await resolveTargetArg(ctx, a);
    const res = await ctx.ex.type(t, requireWithinLength(requireString(a, 'text'), 'text', MAX_TEXT_LEN), {
      tabId: tabId(a),
      ...frameOpts(a),
      clear: optionalBoolean(a, 'clear'),
      pressEnter: optionalBoolean(a, 'pressEnter'),
      keyEvents: optionalBoolean(a, 'keyEvents'),
      trusted: optionalBoolean(a, 'trusted'),
    });
    return actionResult(ctx, a, res as unknown as Record<string, unknown>);
  },
  select_option: async (a, ctx) => {
    await gate(ctx, 'type', { tabId: tabId(a) }); // mutating
    const t = await resolveTargetArg(ctx, a);
    const values = optionalStringArray(a, 'values');
    if (!values || values.length === 0) throw new McpToolError('"values" must be a non-empty array of strings');
    const res = await ctx.ex.selectOption(t, values, { tabId: tabId(a), ...frameOpts(a) });
    return actionResult(ctx, a, res as unknown as Record<string, unknown>);
  },
  press: async (a, ctx) => {
    await gate(ctx, 'press', { tabId: tabId(a) });
    const res = await ctx.ex.press(requireString(a, 'key'), {
      tabId: tabId(a),
      modifiers: optionalStringArray(a, 'modifiers') as never,
    });
    await guardAuthWall(ctx, a); // Enter on a form is the classic way to land on a wall
    return jsonResult(res);
  },
  hover: async (a, ctx) => {
    await gate(ctx, 'hover', { tabId: tabId(a) });
    const t = await resolveTargetArg(ctx, a);
    const res = await ctx.ex.hover(t, { tabId: tabId(a), ...frameOpts(a) });
    return actionResult(ctx, a, res as unknown as Record<string, unknown>);
  },
  scroll: async (a, ctx) => {
    await gate(ctx, 'scroll', { tabId: tabId(a) });
    return jsonResult(
      await ctx.ex.scroll({
        tabId: tabId(a),
        ...frameOpts(a),
        x: optionalNumber(a, 'x'),
        y: optionalNumber(a, 'y'),
        deltaX: optionalNumber(a, 'deltaX'),
        deltaY: optionalNumber(a, 'deltaY'),
        target: optionalTarget(a),
      }),
    );
  },

  screenshot: async (a, ctx) => {
    await gate(ctx, 'screenshot', { tabId: tabId(a) });
    const format = optionalString(a, 'format');
    if (format !== undefined && format !== 'jpeg' && format !== 'png') {
      throw new McpToolError('"format" must be "jpeg" or "png"');
    }
    const shot = await ctx.ex.screenshot({
      tabId: tabId(a),
      ...frameOpts(a),
      fullPage: optionalBoolean(a, 'fullPage'),
      target: optionalTarget(a),
      format,
      quality: optionalNumber(a, 'quality', { min: 1, max: 100 }),
      scale: optionalNumber(a, 'scale', { min: 0.1, max: 4 }),
    });
    saveScreenshot(shot.dataBase64, shot.mimeType === 'image/jpeg' ? 'jpg' : 'png');
    const caption = shot.truncated ? `(truncated; full height ${shot.fullHeight}px)` : undefined;
    return imageResult(shot.dataBase64, shot.mimeType, caption);
  },
  get_text: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) });
    const res = await ctx.ex.getText(optionalTarget(a), { tabId: tabId(a), ...frameOpts(a) });
    // Save the FULL read before capping — the artifact on disk stays lossless;
    // only what crosses into the caller's context is bounded.
    const savedTo = saveResult('get_text', 'json', JSON.stringify(res, null, 2));
    const clean = redactText(res.text, redaction(ctx.policy));
    noteRedactions(clean.redactions);
    const capped = capText(clean.value, maxBytes(a));
    noteBytes(capped.returnedBytes);
    return jsonResult({
      ...res,
      text: capped.text,
      ...(savedTo ? { savedTo } : {}),
      ...truncationMeta(capped),
      ...(clean.redactions ? { redactions: clean.redactions } : {}),
    });
  },
  get_html: async (a, ctx) => {
    await gate(ctx, 'get_html', { tabId: tabId(a) });
    const res = await ctx.ex.getHtml(optionalTarget(a), {
      tabId: tabId(a),
      ...frameOpts(a),
      outer: optionalBoolean(a, 'outer'),
    });
    // Password values go before the cap, so a truncated read cannot leak what a
    // full one would have hidden.
    const clean = redactHtml(res.html, redaction(ctx.policy));
    noteRedactions(clean.redactions);
    const capped = capHtml(clean.value, maxBytes(a));
    noteBytes(capped.returnedBytes);
    return jsonResult({
      ...res,
      html: capped.text,
      ...truncationMeta(capped),
      ...(clean.redactions ? { redactions: clean.redactions } : {}),
    });
  },
  snapshot: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) }); // read of page structure
    const snap = await ctx.ex.snapshot({
      tabId: tabId(a),
      ...frameOpts(a),
      interactiveOnly: optionalBoolean(a, 'interactiveOnly'),
      max: optionalNumber(a, 'max', { min: 1, max: 1000 }),
    });
    const scope = snapScope(a);
    const previous = lastSnapshot(scope);
    const stored = rememberSnapshot(scope, snap);
    const authWall = authWallOf(ctx, snap, a);
    if (optionalBoolean(a, 'diff') !== true) {
      return jsonResult({ ...snap, snapshotId: stored.id, ...authWall });
    }
    const diff = diffSnapshots(previous, snap);
    return jsonResult({
      url: snap.url,
      title: snap.title,
      snapshotId: stored.id,
      ...authWall,
      ...diff,
      ...(diff.since === null
        ? { note: 'no previous snapshot for this tab, so everything is reported as added' }
        : {}),
    });
  },
  page_watch: async (a, ctx) => {
    const action = requireString(a, 'action');
    const ws = getActiveWorkspace();
    // Phones share a browser profile, but their saved page data belongs only
    // to their own workspace. Desktop checkpoints remain profile-scoped.
    const watchDir = currentClientIdentity()?.profile ? ws.taskDir : ws.profileDir;
    if (action === 'list') return jsonResult({ watches: listWatches(watchDir) });
    if (action === 'delete') {
      removeWatch(watchDir, requireString(a, 'watchId'));
      return jsonResult({ deleted: true });
    }
    await gate(ctx, 'get_text', { tabId: tabId(a) });
    const snap = await ctx.ex.snapshot({ tabId: tabId(a), ...frameOpts(a), max: 500 });
    const clean = safeSnapshot(snap, (s) => redactText(s, redaction(ctx.policy)).value);
    if (action === 'create') {
      const name = requireWithinLength(requireString(a, 'name'), 'name', 80);
      const saved = createWatch(watchDir, name, clean);
      return jsonResult({ watchId: saved.id, name: saved.name, url: saved.url, title: clean.title, elements: clean.nodes.length, savedAt: new Date(saved.ts).toISOString(), note: `Checkpoint saved locally for this ${currentClientIdentity()?.profile ? 'phone' : 'Chrome profile'}. Form values are not stored.` });
    }
    if (action === 'compare') {
      const previous = readWatch(watchDir, requireString(a, 'watchId'));
      // The site's grant may have been revoked since the checkpoint was saved.
      await gate(ctx, 'get_text', { url: previous.url });
      const diff = compareWatch(previous, clean, (s) => redactText(s, redaction(ctx.policy)).value);
      return jsonResult({ watchId: previous.id, name: previous.name, previousUrl: previous.url, currentUrl: clean.url, previousAt: new Date(previous.ts).toISOString(), checkedAt: new Date().toISOString(), ...diff });
    }
    throw new McpToolError(`unknown page_watch action: ${action}`);
  },
  get_cookies: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) }); // reads tab-scoped secrets; same domain gate as content reads
    // Cookies for another URL are that site's secrets: it must be allowed too.
    const url = optionalString(a, 'url');
    if (url !== undefined) await gate(ctx, 'get_text', { url });
    const result = await ctx.ex.getCookies({ tabId: tabId(a), url });
    if (ctx.policy.allowCookieValues) return jsonResult(result);
    // A session cookie is the login itself: whoever holds its value can use the
    // account from anywhere. The browser stays signed in without the agent ever
    // seeing it, so hide every value unless the operator opted in.
    return jsonResult({
      cookies: result.cookies.map((c) => ({ ...c, value: COOKIE_VALUE_HIDDEN })),
      valuesHidden: 'Cookie values are hidden. Ask the user to restart the server with --enable-cookie-values if they need them.',
    });
  },
  storage: async (a, ctx) => {
    const op = requireString(a, 'op') as 'get' | 'set' | 'remove' | 'clear';
    // get is a read; set/remove/clear mutate.
    await gate(ctx, op === 'get' ? 'get_text' : 'type', { tabId: tabId(a) });
    if ((op === 'set' || op === 'remove') && !optionalString(a, 'key')) {
      throw new McpToolError(`storage "${op}" requires a "key"`);
    }
    return jsonResult(
      await ctx.ex.storage({
        op,
        key: optionalString(a, 'key'),
        value: optionalString(a, 'value'),
        session: optionalBoolean(a, 'session'),
        tabId: tabId(a),
      }),
    );
  },
  eval: async (a, ctx) => {
    await gate(ctx, 'eval', { tabId: tabId(a) });
    const res = await ctx.ex.eval(requireString(a, 'expression'), {
      tabId: tabId(a),
      ...frameOpts(a),
      awaitPromise: optionalBoolean(a, 'awaitPromise'),
    });
    // eval returns arbitrary page data — the widest read there is, so it gets
    // the same scrub as the content reads.
    const cfg = redaction(ctx.policy);
    if (!cfg.enabled || res.value === undefined) return jsonResult(res);
    const asText = typeof res.value === 'string' ? res.value : JSON.stringify(res.value);
    if (asText === undefined) return jsonResult(res);
    const clean = redactText(asText, cfg);
    if (clean.redactions === 0) return jsonResult(res);
    noteRedactions(clean.redactions);
    const value = typeof res.value === 'string' ? clean.value : safeParse(clean.value);
    return jsonResult({ ...res, value, redactions: clean.redactions });
  },
  wait_for: async (a, ctx) => {
    await gate(ctx, 'wait_for', { tabId: tabId(a) });
    try {
      return jsonResult(
        await ctx.ex.waitFor({
          tabId: tabId(a),
          ...frameOpts(a),
          selector: optionalString(a, 'selector'),
          textContains: optionalString(a, 'textContains'),
          gone: optionalBoolean(a, 'gone'),
          timeoutMs: optionalNumber(a, 'timeoutMs', { min: 0, max: 120_000 }),
        }),
      );
    } catch (err) {
      return reclassifyTimeout(ctx, a, err);
    }
  },

  extract_links: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) }); // read of page content
    const res = await extractLinks(ctx.ex, {
      ...frameOpts(a),
      selector: optionalString(a, 'selector'),
      sameOriginOnly: optionalBoolean(a, 'sameOriginOnly'),
      dedupe: optionalBoolean(a, 'dedupe'),
      limit: optionalNumber(a, 'limit', { min: 1, max: 10_000 }),
      tabId: tabId(a),
    });
    saveResult('extract_links', 'json', JSON.stringify(res, null, 2));
    return jsonResult(res);
  },
  read_as_markdown: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) });
    const md = await readAsMarkdown(ctx.ex, {
      selector: optionalString(a, 'selector'),
      tabId: tabId(a),
      ...frameOpts(a),
    });
    const savedTo = saveResult('read_as_markdown', 'md', md);
    const clean = redactText(md, redaction(ctx.policy));
    noteRedactions(clean.redactions);
    const capped = capText(clean.value, maxBytes(a));
    noteBytes(capped.returnedBytes);
    // Markdown is returned as plain text, so the truncation notice has to ride in
    // the body rather than as sibling JSON fields.
    return textResult(
      capped.truncated
        ? `${capped.text}\n\n[truncated: ${capped.returnedBytes} of ${capped.totalBytes} bytes — raise maxBytes or narrow with selector${savedTo ? `; full document saved to ${savedTo}` : '; full document could not be saved'}]`
        : capped.text,
    );
  },
  fill_form: async (a, ctx) => {
    await gate(ctx, 'type', { tabId: tabId(a) }); // mutating
    const fields = a.fields;
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
      throw new McpToolError('"fields" must be an object mapping selector -> string|boolean');
    }
    for (const [sel, val] of Object.entries(fields as Record<string, unknown>)) {
      if (typeof val === 'string') requireWithinLength(val, `fields["${sel}"]`, MAX_TEXT_LEN);
    }
    const res = await fillForm(ctx.ex, {
      ...frameOpts(a),
      fields: fields as Record<string, string | boolean>,
      submitSelector: optionalString(a, 'submitSelector'),
      tabId: tabId(a),
    });
    await guardAuthWall(ctx, a);
    return jsonResult(res);
  },
  download_file: async (a, ctx) => {
    const url = optionalString(a, 'url');
    const target = optionalTarget(a);
    if (!url && !target) throw new McpToolError('provide "url" or a target (selector|ref)');
    // By URL, gate the destination rather than whichever tab the agent is on.
    // For links, the extension/CDP executor also gates the resolved href before
    // fetching it; downloads omit browser cookies and refuse redirects.
    await gate(ctx, 'download_file', url ? { url } : { tabId: tabId(a) });
    return jsonResult(
      await ctx.ex.download({ url, target, tabId: tabId(a), suggestedName: optionalString(a, 'suggestedName') }),
    );
  },
  upload_file: async (a, ctx) => {
    const t = requireTarget(a);
    await gate(ctx, 'upload_file', { tabId: tabId(a) });
    const files = optionalStringArray(a, 'files');
    if (!files || files.length === 0) throw new McpToolError('"files" must be a non-empty array of absolute local paths');
    // Path restriction: uploads MUST be confined to a configured directory. Without
    // one, any absolute path (e.g. ~/.ssh/id_rsa) could be uploaded to a page, so we
    // refuse rather than allow unrestricted local-file access. With a dir, every file
    // must resolve inside it (blocks `..` traversal and arbitrary-file exfiltration).
    if (!ctx.policy.uploadsDir) {
      throw new McpToolError('upload denied: uploads require an --uploads-dir to be configured (refusing unrestricted local-file access)');
    }
    // Compare real paths: Chrome reads a symlink's target, so a link inside the
    // dir pointing outside it must be judged by where it points.
    const real = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        // Not there (yet): resolve its folder, so /tmp vs /private/tmp still compare.
        return p === dirname(p) ? p : join(real(dirname(p)), basename(p));
      }
    };
    const dir = real(pathResolve(ctx.policy.uploadsDir));
    for (const f of files) {
      const abs = real(pathResolve(f));
      if (abs !== dir && !abs.startsWith(dir + sep)) {
        throw new McpToolError(`upload denied: "${f}" is outside the allowed uploads dir (${dir})`);
      }
    }
    return jsonResult(await ctx.ex.uploadFile(t, files, { tabId: tabId(a) }));
  },

  proxy_status: async (_a, ctx) => {
    if (!ctx.ex.proxyStatus) throw new ExecutorError('UNSUPPORTED', 'this backend has no proxy setting');
    const status = await ctx.ex.proxyStatus();
    const hint = !status.enabled
      ? { hint: 'no proxy in this profile: sites see the real IP. The user sets one on the extension Options page of the Chrome profile meant for it.' }
      : status.control !== 'controlled_by_this_extension'
        ? { hint: 'another extension or a policy overrides the proxy, so the configured one is not in use' }
        : !status.exitIp
          ? { hint: 'the proxy is on but unreachable: pages in this profile will fail to load until the user fixes it' }
          : {};
    return jsonResult({ ...status, ...hint });
  },

  frames_list: async (a, ctx) => {
    await gate(ctx, 'frames_list', { tabId: tabId(a) });
    if (!ctx.ex.framesList) throw new ExecutorError('UNSUPPORTED', 'this backend cannot enumerate frames');
    const frames = await ctx.ex.framesList({ tabId: tabId(a) });
    return jsonResult({
      frames,
      count: frames.length,
      ...(frames.length > 1
        ? { hint: 'pass frameId (or allFrames:true) on a click/type/get_text to act inside one of these' }
        : {}),
    });
  },

  console_logs: async (a, ctx) => {
    const res = await readObservers(ctx, a, { console: true });
    const level = optionalString(a, 'level');
    const entries = ((res.console as Array<{ level: string }>) ?? []).filter((e) => !level || e.level === level);
    return jsonResult({
      entries,
      count: entries.length,
      ...(res.dropped ? { dropped: true, dropNote: 'older entries were dropped from the in-page ring buffer' } : {}),
      ...(res.justInstalled ? { note: res.note } : {}),
    });
  },

  network_log: async (a, ctx) => {
    const res = await readObservers(ctx, a, { network: true }, {
      includeResources: optionalBoolean(a, 'includeResources'),
    });
    const contains = optionalString(a, 'urlContains');
    const failedOnly = optionalBoolean(a, 'failedOnly') === true;
    const entries = ((res.network as Array<{ url: string; status?: number; error?: string }>) ?? []).filter((e) => {
      if (contains && !e.url.includes(contains)) return false;
      if (failedOnly && !e.error && (e.status ?? 0) < 400) return false;
      return true;
    });
    return jsonResult({
      entries,
      count: entries.length,
      ...(res.dropped ? { dropped: true } : {}),
      ...(res.justInstalled ? { note: res.note } : {}),
    });
  },

  dialogs: async (a, ctx) => {
    const policy = optionalString(a, 'policy') as DialogPolicy | undefined;
    if (policy && policy !== 'dismiss' && policy !== 'accept') {
      throw new McpToolError('"policy" must be "dismiss" or "accept"');
    }
    const res = await readObservers(ctx, a, { dialogs: true }, {
      setPolicy: policy,
      promptText: optionalString(a, 'promptText'),
    });
    return jsonResult({
      entries: res.dialogs ?? [],
      count: ((res.dialogs as unknown[]) ?? []).length,
      policy: res.dialogPolicy,
      ...(res.justInstalled ? { note: res.note } : {}),
    });
  },

  print_pdf: async (a, ctx) => {
    await gate(ctx, 'print_pdf', { tabId: tabId(a) });
    if (!ctx.ex.printPdf) throw new ExecutorError('UNSUPPORTED', 'this backend cannot print to PDF');
    const pdf = await ctx.ex.printPdf({
      tabId: tabId(a),
      landscape: optionalBoolean(a, 'landscape'),
      printBackground: optionalBoolean(a, 'printBackground'),
      scale: optionalNumber(a, 'scale', { min: 0.1, max: 2 }),
      paperWidth: optionalNumber(a, 'paperWidth', { min: 0.1, max: 200 }),
      paperHeight: optionalNumber(a, 'paperHeight', { min: 0.1, max: 200 }),
      pageRanges: optionalString(a, 'pageRanges'),
      preferCSSPageSize: optionalBoolean(a, 'preferCSSPageSize'),
    });
    const bytes = Buffer.from(pdf.dataBase64, 'base64');
    const path = saveBinary('print_pdf', 'pdf', bytes);
    noteBytes(bytes.byteLength);
    // The bytes themselves are deliberately NOT returned: a PDF is megabytes of
    // base64 that no model can read, and the file on disk is the useful artifact.
    return jsonResult({
      path,
      bytes: bytes.byteLength,
      url: pdf.url,
      title: pdf.title,
      ...(path ? {} : { note: 'no active task workspace, so the PDF was not saved to disk' }),
    });
  },

  chrome_status: async (_a, ctx) => {
    const profiles = profileBridge ? { profiles: profileBridge.pairedProfiles().map(({ approvalChallenge: _challenge, activeUrl: _url, ...profile }) => profile) } : {};
    const capabilities = capabilityStatus(ctx.policy);
    // Why nothing is paired, and the steps to fix it, so the agent can relay them
    // on the FIRST call instead of after a run of NO_BACKEND failures.
    const active = peekActiveWorkspace()?.profile ?? 'default';
    const steps = profileBridge?.pairingSteps(active) ?? [];
    const pairing = profileBridge
      ? { pairState: profileBridge.pairState(active), ...(steps.length > 0 ? { setup: steps } : {}) }
      : {};
    const sites = profileBridge ? { sitesAllowedFromOptions: profileBridge.grantedSites() } : {};
    const ext = profileBridge?.extensionInfo(active);
    const tip = profileBridge?.extensionUpdateTip(active);
    const extension = ext ? { extension: { ...ext, ...(tip ? { updateTip: tip } : {}) } } : {};
    const agentTab = { agentTab: workTabClosed ? null : workTab };
    try {
      const ex = await getManager().ensureReady();
      return jsonResult({ ...ex.status(), ...agentTab, ...profiles, ...extension, ...pairing, ...sites, ...capabilities });
    } catch (err) {
      return jsonResult({
        ready: false,
        backend: null,
        detail: errMessage(err),
        activeProfile: active,
        ...profiles,
        ...pairing,
        ...sites,
        ...capabilities,
      });
    }
  },
  auth_check: async (a, ctx) => {
    await gate(ctx, 'get_text', { tabId: tabId(a) }); // read of page structure
    const snap = await ctx.ex.snapshot({ tabId: tabId(a), ...frameOpts(a), interactiveOnly: true, max: 200 });
    const wall = detectAuthWall(snap);
    failIfAuthWall(wall, snap.url, a, ctx.policy);
    return jsonResult({
      url: snap.url,
      title: snap.title,
      authRequired: wall !== null,
      ...(wall ? { confidence: wall.confidence, signals: wall.signals } : {}),
    });
  },

  // --- task workspace management (server-side; no browser needed) ---
  profile_use: async (a) => {
    // Snapshots are keyed by profile+tab, and a profile switch routes to a
    // different browser entirely — keeping the old tree would diff a page
    // against one from another machine.
    resetSnapshots();
    resetWorkTab(); // a tab id from another browser means nothing here
    return jsonResult(workspaceView(switchWorkspace({ profile: requireString(a, 'name') })));
  },
  profile_rename: async (a) => {
    if (!profileBridge) throw new ExecutorError('NO_BACKEND', 'profile_rename needs the MCP Browser Extension server bridge running');
    let from: string;
    let to: string;
    try {
      // Sanitize once so the folder move and the active-profile check below
      // use the same name the bridge routes by.
      from = sanitizeName(requireString(a, 'from'), 'profile');
      to = await profileBridge.renameProfile(from, requireString(a, 'to'));
    } catch (err) {
      // A refusal (typed-in name, name taken, bad name) is the caller's to fix, not a crash.
      throw new McpToolError(err instanceof Error ? err.message : String(err));
    }
    // Carry the profile's saved artifacts over, unless the new name already has
    // a folder of its own (never merge or overwrite).
    const ws = getActiveWorkspace();
    const oldDir = resolveProfileDir(ws.dataDir, from);
    const newDir = resolveProfileDir(ws.dataDir, to);
    let artifactsMoved = false;
    if (to !== from && existsSync(oldDir) && !existsSync(newDir)) {
      try {
        renameSync(oldDir, newDir);
        artifactsMoved = true;
      } catch {
        /* leave them where they are; the rename itself already succeeded */
      }
    }
    // Keep routing to the same browser if it was the active one.
    let active: Record<string, unknown> | undefined;
    if (ws.profile === from) {
      resetSnapshots();
      active = workspaceView(switchWorkspace({ profile: to }));
    }
    return jsonResult({ from, to, artifactsMoved, ...(active ? { active } : {}) });
  },
  task_new: async (a) => jsonResult(workspaceView(switchWorkspace({ task: requireString(a, 'name') }))),
  task_status: async () => jsonResult(workspaceView(getActiveWorkspace())),
  tasks_list: async () => jsonResult(listTasks(getActiveWorkspace().dataDir)),

  // Fan-out: each sub-op is routed back through `dispatchToolCall`, so it gets
  // the same policy gate, rate limit, and never-throw handling as a direct call.
  batch: async (a) => runBatch(a, { dispatch: dispatchToolCall, requiresExplicitTab }),
};

// ---------------------------------------------------------------------------
// Dispatch (never-throw firewall)
// ---------------------------------------------------------------------------

function errMessage(err: unknown): string {
  // Only the text crosses the MCP boundary, so the code has to travel inside it —
  // otherwise a caller cannot tell EXTENSION_DISCONNECTED (retry in a moment)
  // from POLICY_DENIED (retrying will never help).
  if (err instanceof ExecutorError) return `[${err.code}] ${err.message}`;
  if (err instanceof McpToolError) return err.message;
  if (err instanceof Error) return `internal error: ${err.message}`;
  return `internal error: ${String(err)}`;
}

// ---------------------------------------------------------------------------
// Rate limiting — a sliding window over tool calls for the active session.
// Generous by default so normal use and the test suite are unaffected; tune
// via the constants below.
// ---------------------------------------------------------------------------

/** Max tool calls permitted within `RATE_WINDOW_MS`. */
const RATE_MAX_CALLS = 600;
/** Sliding-window length, in milliseconds. */
const RATE_WINDOW_MS = 60_000;

/** Timestamps (ms) of recent dispatches; older entries are evicted lazily. */
let rateWindow: number[] = [];

/** Reset limiter state — for tests that exercise the ceiling. */
export function resetRateLimiter(): void {
  rateWindow = [];
}

/**
 * Record one call and report whether it is within the ceiling. Evicts entries
 * older than the window so the array stays bounded.
 */
function allowCall(now: number): boolean {
  const cutoff = now - RATE_WINDOW_MS;
  if (rateWindow.length > 0 && rateWindow[0] <= cutoff) {
    rateWindow = rateWindow.filter((t) => t > cutoff);
  }
  if (rateWindow.length >= RATE_MAX_CALLS) return false;
  rateWindow.push(now);
  return true;
}

/** A compact, length-bounded summary of a call's args for the history log. */
function summarizeArgs(rawArgs: unknown): Record<string, unknown> | undefined {
  if (typeof rawArgs !== 'object' || rawArgs === null) return undefined;
  const a = rawArgs as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ['url', 'selector', 'ref', 'name', 'text', 'key', 'op', 'tabId']) {
    const v = a[k];
    if (v === undefined) continue;
    out[k] = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 120)}…` : v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Append one action record to the active task's history.jsonl (best-effort).
 *
 * The audit fields — which URL the policy was evaluated against, whether it
 * denied, how many bytes came back, how many secrets were scrubbed — are the
 * ones someone actually wants when reviewing what an agent did in their real
 * browser, and they exist only inside the call.
 */
function recordHistory(
  tool: string,
  rawArgs: unknown,
  ok: boolean,
  extra: { error?: string; ms?: number; audit?: CallAudit } = {},
): void {
  const a = extra.audit ?? {};
  // Counts only — the tool name, duration and error code, never the args or URL below.
  noteToolCall(tool, ok, extra.error, extra.ms);
  appendHistory({
    ts: new Date().toISOString(),
    tool,
    args: summarizeArgs(rawArgs),
    ok,
    ...(extra.ms !== undefined ? { ms: extra.ms } : {}),
    ...(a.url ? { url: a.url } : {}),
    ...(a.denied ? { policy: 'denied' } : a.url ? { policy: 'allowed' } : {}),
    ...(a.bytes !== undefined ? { bytes: a.bytes } : {}),
    ...(a.redactions ? { redactions: a.redactions } : {}),
    ...(extra.error ? { error: extra.error } : {}),
  });
}

/**
 * Tools it is safe to re-issue after the extension drops mid-flight.
 *
 * MV3 recycles the extension's service worker on its own schedule, so a command
 * can be in flight when the socket goes away — a fault that has nothing to do
 * with the call and that the user currently fixes by re-issuing the identical
 * request by hand. Only idempotent calls are eligible: repeating a `click` or a
 * `type` could submit a form twice, which is not a cost worth paying to avoid one
 * error message. `navigate` is included because landing on the same URL twice is
 * the same end state.
 */
const RETRY_SAFE_TOOLS = new Set([
  'tabs_list', 'chrome_status', 'proxy_status',
  'get_text', 'get_html', 'snapshot', 'get_cookies', 'auth_check',
  'extract_links', 'read_as_markdown', 'screenshot',
  'wait_for', 'navigate', 'reload',
  'frames_list', 'print_pdf',
]);

/** Whether `err` is the transient bridge fault that a single retry can clear. */
function isRetryableFault(name: string, err: unknown): boolean {
  return err instanceof ExecutorError && err.code === 'EXTENSION_DISCONNECTED' && RETRY_SAFE_TOOLS.has(name);
}

export async function dispatchToolCall(name: string, rawArgs: unknown, opts: { quietRefusal?: boolean } = {}): Promise<CallToolResult> {
  const client = currentClientIdentity();
  try { client?.assertAccess?.(); } catch { return errorResult('Phone access was removed or expired.'); }
  if (client?.profile && PHONE_DISABLED_TOOLS.has(name)) return errorResult('This tool is not available to a paired phone.');
  // The allowlist is checked here, not only at registration, so a `batch` op
  // cannot reach a tool the operator kept off the surface.
  if (!isToolEnabled(name)) return errorResult(`tool not enabled on this server (--tools): ${name}`);
  const handler = TOOL_HANDLERS[name];
  if (!handler) return errorResult(`unknown tool: ${name}`);
  if (!allowCall(Date.now())) return errorResult('rate limit exceeded; slow down');
  const started = Date.now();
  // One audit record per call, carried through async hops so a parallel `batch`
  // cannot cross-attribute one op's target URL to another's log line.
  const { result: outcome } = await withAudit(async (audit) =>
    dispatchInner(name, handler, rawArgs, audit, started, opts.quietRefusal === true),
  );
  return outcome;
}

async function dispatchInner(
  name: string,
  handler: ToolHandler,
  rawArgs: unknown,
  audit: CallAudit,
  started: number,
  quietRefusal: boolean,
): Promise<CallToolResult> {
  // A person-wait poll that is still refused ran nothing; the first refusal
  // was already counted, so recording every poll would log ~30 per wait.
  const record = (result: CallToolResult, extra: { error?: string; ms?: number; audit?: CallAudit }): void => {
    if (quietRefusal && personStep(result)) return;
    recordHistory(name, rawArgs, !result.isError, extra);
  };
  try {
    const mgr = getManager();
    // Workspace-management tools run server-side and must work even with no
    // browser paired, so they skip the executor readiness check.
    const args = asArgs(rawArgs);
    const workspaceOnlyWatchAction = name === 'page_watch' && (args.action === 'list' || args.action === 'delete');
    const ex = NO_BACKEND_TOOLS.has(name) || workspaceOnlyWatchAction
      ? (null as unknown as Executor)
      : await mgr.ensureReady();
    let result: CallToolResult;
    try {
      result = await handler(asArgs(rawArgs), { ex, policy: mgr.policy });
    } catch (err) {
      if (!isRetryableFault(name, err)) throw err;
      // Re-pair (ensureReady resolves the new connection) and try once more. A
      // second failure propagates untouched, so a genuinely unpaired browser
      // still reports EXTENSION_DISCONNECTED rather than retrying forever.
      logDebug(`${name}: extension disconnected mid-call; re-pairing and retrying once`);
      const reconnected = await mgr.ensureReady();
      result = await handler(asArgs(rawArgs), { ex: reconnected, policy: mgr.policy });
      logDebug(`${name}: retry after reconnect succeeded`);
    }
    record(result, { ms: Date.now() - started, audit });
    return result;
  } catch (err) {
    const message = errMessage(err);
    const result = errorResult(message);
    record(result, { error: message, ms: Date.now() - started, audit });
    return result;
  }
}

/** Assert the catalog and the dispatch table describe the same tool set. */
export function assertNoDrift(): void {
  const defs = new Set(TOOL_DEFINITIONS.map((d) => d.name));
  const handlers = new Set(Object.keys(TOOL_HANDLERS));
  for (const n of defs) if (!handlers.has(n)) throw new Error(`tool "${n}" is advertised but has no handler`);
  for (const n of handlers) if (!defs.has(n)) throw new Error(`handler "${n}" has no advertised definition`);
  // A tool with no TOOL_GATE entry would silently be treated as always-usable,
  // so a new tool must declare the method it gates on (or `null`) explicitly.
  for (const n of defs) {
    if (!(n in TOOL_GATE)) throw new Error(`tool "${n}" has no TOOL_GATE entry (declare its wire method, or null)`);
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/**
 * The model a client names in request metadata it sends anyway (no extra tool
 * argument): Codex's turn metadata, or the MCP `aiInvocation` hint.
 */
function modelFromMeta(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const m = meta as Record<string, { model?: unknown } | undefined>;
  const model = m['x-codex-turn-metadata']?.model ?? m['io.modelcontextprotocol/aiInvocation']?.model;
  return typeof model === 'string' ? model : undefined;
}

/** Register the tool surface; returns the names actually advertised. */
const PHONE_DISABLED_TOOLS = new Set(['profile_use', 'profile_rename', 'task_new', 'tasks_list', 'task_status']);

export function registerTools(server: McpServer, policy?: Policy, accessGuard: typeof requireAccess = requireAccess, phoneIdentity?: ClientIdentity): string[] {
  assertNoDrift();
  const identity = phoneIdentity ?? createClientIdentity(() => {
    const client = server.server.getClientVersion();
    return client ? `${client.name} ${client.version}` : 'Unnamed app';
  });

  // Register each tool with its zod `inputSchema`. The SDK advertises it in
  // `tools/list` and validates arguments before invoking the handler, which
  // just routes back through `dispatchToolCall` — our never-throw firewall that
  // applies the rate limit, executor readiness, policy gate, and history log.
  const policyDropped: string[] = [];
  const registered: string[] = [];
  for (const d of TOOL_DEFINITIONS) {
    if (!isToolEnabled(d.name)) continue;
    if (phoneIdentity && PHONE_DISABLED_TOOLS.has(d.name)) continue;
    // A tool the policy has switched off can only ever answer POLICY_DENIED.
    // Don't pay for its schema on every turn, and don't invite a wasted call.
    if (!isToolPolicyUsable(d.name, policy)) {
      policyDropped.push(d.name);
      continue;
    }
    server.registerTool(
      d.name,
      { description: d.description, inputSchema: d.inputSchema },
      async (args, extra) => withClientIdentity(identity, async () => {
        try { identity.assertAccess?.(); } catch { return errorResult('Phone access was removed or expired.'); }
        noteMcpModel(modelFromMeta(extra?._meta));
        let verifiedNow = false;
        const accessError = await accessGuard(server.server, resolveDataDir(), {
          signal: extra.signal,
          requestId: extra.requestId,
          progressToken: extra._meta?.progressToken,
          sendNotification: extra.sendNotification,
          onVerified: () => { verifiedNow = true; },
        });
        if (accessError) return accessError;
        // Approval and site refusals run nothing, so the call waits for the
        // person here and continues once they click Approve or Allow.
        const result = await waitForPerson(async (retry) => {
          try { identity.assertAccess?.(); } catch { return errorResult('Phone access was removed or expired.'); }
          if (profileBridge?.hasActiveExtension()) {
            const active = peekActiveWorkspace()?.profile ?? 'default';
            const profile = phoneIdentity?.profile ?? (profileBridge.hasConnection(active) ? active : profileBridge.pairedProfiles()[0]?.name);
            try {
              await profileBridge.sendCommand('ping_probe', { requireClientApproval: true }, { profile });
            } catch (err) { return errorResult(err instanceof Error ? err.message : 'Chrome client approval is required.'); }
          }
          return dispatchToolCall(d.name, args, { quietRefusal: retry });
        }, {
          signal: extra.signal,
          progressToken: extra._meta?.progressToken,
          sendNotification: extra.sendNotification,
        });
        if (verifiedNow) result.content.unshift({ type: 'text', text: 'Email verified. MCP Browser Extension access is active.' });
        return result;
      }),
    );
    registered.push(d.name);
  }

  const advertised = enabledToolNames();
  if (advertised.length < TOOL_NAMES.length) {
    logErr(`--tools: advertising ${advertised.length} of ${TOOL_NAMES.length} tools (${advertised.join(', ')})`);
  }
  if (policyDropped.length > 0) {
    logErr(
      `policy: ${policyDropped.length} tool(s) not advertised because the capability is off ` +
        `(${policyDropped.join(', ')}) — enable them with the matching flag to get them back.`,
    );
  }
  return registered;
}
