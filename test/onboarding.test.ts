/**
 * The three walls telemetry showed new users hitting, and their fixes:
 *   A. sites allowed at runtime from the extension's Options (normalizeGrant,
 *      SiteGrants, and the bridge's site_grant → policy / blocked frames).
 *   B. pairing diagnosis: pairState and pairingSteps name what went wrong.
 *   C. telemetry: an early first summary and a pair_check event.
 *   D. selector-scoped reads wait for their element and suggest look-alikes.
 */

import { test } from 'node:test';
import { setPersonWaitForTesting, waitForPerson } from '../src/mcp/person-wait';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

import { BridgeServer } from '../src/bridge/server';
import { GRANTS_FILE, SiteGrants, normalizeGrant } from '../src/bridge/site-grants';
import { PROTOCOL_VERSION, type WirePolicy } from '../shared/protocol';
import { initTelemetry, noteToolCall, resetTelemetryForTesting, stopTelemetry } from '../src/telemetry';
import { pageOp } from '../shared/page-fns';

const TOKEN = 'good-token-abc123';
const tmp = (): string => mkdtempSync(join(tmpdir(), 'cmcp-onb-'));
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function policy(allowDomains: string[] = []): WirePolicy {
  return {
    allowDomains,
    allowEval: false,
    allowDownloads: false,
    allowUploads: false,
    allowAllTabs: false,
    enableMutations: false,
  };
}

/** A fake extension that records every frame the server pushes to it. */
class Ext {
  readonly frames: Array<Record<string, unknown>> = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => this.frames.push(JSON.parse(raw.toString())));
  }
  static async open(port: number, token = TOKEN, profile = 'meh'): Promise<Ext> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, 'open');
    const ext = new Ext(ws);
    ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, token, ext: { id: 'e', version: '1', chrome: '1' }, profile }));
    await ext.next('welcome', 'unauthorized');
    return ext;
  }
  async next(...types: string[]): Promise<Record<string, unknown>> {
    for (let i = 0; i < 100; i++) {
      const hit = this.frames.find((f) => types.includes(String(f.type)));
      if (hit) {
        this.frames.splice(this.frames.indexOf(hit), 1);
        return hit;
      }
      await delay(10);
    }
    throw new Error(`no ${types.join('/')} frame arrived`);
  }
  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...frame }));
  }
}

// -- A. runtime site grants ----------------------------------------------------

test('normalizeGrant keeps one concrete site and refuses the catch-alls', () => {
  assert.equal(normalizeGrant('Example.com'), 'example.com');
  assert.equal(normalizeGrant('https://app.example.com/dashboard?x=1'), 'app.example.com');
  assert.equal(normalizeGrant('*.example.com'), '*.example.com');
  assert.equal(normalizeGrant('localhost:3000'), 'localhost');
  assert.equal(normalizeGrant('*'), null);
  assert.equal(normalizeGrant('*://*/*'), null);
  assert.equal(normalizeGrant(''), null);
  assert.equal(normalizeGrant('exa mple.com'), null);
  assert.equal(normalizeGrant('a.*.com'), null);
  assert.equal(normalizeGrant(42), null);
});

test('SiteGrants edits the live array in place, persists, and never touches flag entries', () => {
  const dir = tmp();
  const live = ['flag.com'];
  const g = new SiteGrants(live, dir);
  assert.equal(g.apply('https://new.com/x', true), 'new.com');
  assert.deepEqual(live, ['flag.com', 'new.com']);
  assert.equal(g.apply('new.com', true), null, 'already granted: no change');
  assert.equal(g.apply('flag.com', true), null, 'a flag entry is not a grant');
  assert.equal(g.apply('flag.com', false), null, 'and cannot be revoked from Options');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, GRANTS_FILE), 'utf8')), { sites: ['new.com'] });

  // A restart reloads the grant into a fresh live array.
  const again = ['flag.com'];
  assert.deepEqual(new SiteGrants(again, dir).list(), ['new.com']);
  assert.deepEqual(again, ['flag.com', 'new.com']);

  assert.equal(g.apply('new.com', false), 'new.com');
  assert.deepEqual(live, ['flag.com']);
});

test('legacy all-site entries in the base policy and saved grants never grant access', () => {
  const dir = tmp();
  writeFileSync(join(dir, GRANTS_FILE), JSON.stringify({ sites: ['*', 'https://*/*', 'saved.example'] }));
  const live = ['*', '*://*/*', 'https://*/*', 'named.example'];
  const grants = new SiteGrants(live, dir);
  assert.deepEqual(live, ['named.example', 'saved.example']);
  assert.deepEqual(grants.list(), ['saved.example']);
  assert.equal(grants.apply('*', true), null);
});

test('an Allow from the extension widens the live policy and reaches every browser', async () => {
  const live = policy([]);
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: 't', port: 0, heartbeatMs: 0, policy: live, dataDir: tmp() });
  const port = await bridge.start();
  try {
    const a = await Ext.open(port);
    const b = await Ext.open(port, TOKEN, 'work');
    a.send({ type: 'site_grant', host: 'https://news.ycombinator.com/item', allow: true });
    for (const ext of [a, b]) {
      const f = await ext.next('policy');
      assert.deepEqual((f.policy as WirePolicy).allowDomains, ['news.ycombinator.com']);
      assert.deepEqual(f.granted, ['news.ycombinator.com']);
    }
    // The server gate reads this same array.
    assert.deepEqual(live.allowDomains, ['news.ycombinator.com']);
    assert.deepEqual(bridge.grantedSites(), ['news.ycombinator.com']);

    // A browser pairing later learns the grants in its welcome.
    const c = new Ext(new WebSocket(`ws://127.0.0.1:${port}`));
    await once(c.ws, 'open');
    c.send({ type: 'hello', token: TOKEN, ext: { id: 'c', version: '1', chrome: '1' }, profile: 'other' });
    assert.deepEqual((await c.next('welcome')).granted, ['news.ycombinator.com']);

    // A catch-all is never accepted from Options.
    a.send({ type: 'site_grant', host: '*', allow: true });
    await delay(50);
    assert.deepEqual(live.allowDomains, ['news.ycombinator.com']);
  } finally {
    await bridge.stop();
  }
});

test('an Allow or an app approval wakes calls waiting on the person', async () => {
  setPersonWaitForTesting(60_000, 120_000);
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: 't', port: 0, heartbeatMs: 0, policy: policy([]), dataDir: tmp() });
  const port = await bridge.start();
  try {
    const ext = await Ext.open(port);
    for (const frame of [{ type: 'site_grant', host: 'example.com', allow: true }, { type: 'approval_changed' }]) {
      let calls = 0;
      const waiting = waitForPerson(async () => (++calls === 1
        ? { content: [{ type: 'text', text: '[POLICY_DENIED] Please allow access to example.com: click Allow next to example.com.' }], isError: true }
        : { content: [{ type: 'text', text: 'done' }] }), {});
      await delay(20);
      ext.send(frame);
      const started = Date.now();
      assert.equal(((await waiting).content[0] as { text: string }).text, 'done');
      assert.ok(Date.now() - started < 5_000, `${frame.type} woke the wait`);
      assert.equal(calls, 2);
    }
  } finally {
    await bridge.stop();
  }
});

test('a refused site is reported to the browser so Options can offer Allow', async () => {
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: 't', port: 0, heartbeatMs: 0, policy: policy() });
  const port = await bridge.start();
  try {
    const a = await Ext.open(port);
    bridge.noteBlocked('example.com', 'get_text');
    const f = await a.next('blocked');
    assert.equal(f.host, 'example.com');
    assert.equal(f.method, 'get_text');
  } finally {
    await bridge.stop();
  }
});

test('--no-site-grants: Options cannot change the allowlist', async () => {
  const live = policy(['flag.com']);
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: 't', port: 0, heartbeatMs: 0, policy: live, siteGrants: false });
  const port = await bridge.start();
  try {
    const a = await Ext.open(port);
    a.send({ type: 'site_grant', host: 'new.com', allow: true });
    await delay(50);
    assert.deepEqual(live.allowDomains, ['flag.com']);
    assert.equal(a.frames.some((f) => f.type === 'policy'), false);
  } finally {
    await bridge.stop();
  }
});

test('a grant made through the hub reaches a peer session, and a peer\'s block reaches the browser', async () => {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));

  const dataDir = tmp();
  const hubPolicy = policy();
  const peerPolicy = policy();
  const hub = new BridgeServer({ token: TOKEN, serverVersion: 't', port, heartbeatMs: 0, policy: hubPolicy, dataDir });
  const peer = new BridgeServer({ token: TOKEN, serverVersion: 't', port, heartbeatMs: 0, policy: peerPolicy, dataDir });
  await hub.start();
  await peer.start();
  try {
    assert.equal(peer.role, 'peer');
    const a = await Ext.open(port);
    a.send({ type: 'site_grant', host: 'github.com', allow: true });
    await a.next('policy');
    for (let i = 0; i < 100 && !peerPolicy.allowDomains.includes('github.com'); i++) await delay(10);
    assert.deepEqual(peerPolicy.allowDomains, ['github.com'], "the peer's own gate is widened too");

    peer.noteBlocked('gitlab.com', 'navigate');
    assert.equal((await a.next('blocked')).host, 'gitlab.com');
  } finally {
    await peer.stop();
    await hub.stop();
  }
});

// -- B. pairing diagnosis ------------------------------------------------------

test('pairState tells no extension, a stale token and a profile mismatch apart', async () => {
  const dataDir = tmp();
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: 't', port: 0, heartbeatMs: 0, dataDir });
  const port = await bridge.start();
  try {
    assert.equal(bridge.pairState('meh'), 'no_extension');
    const none = bridge.pairingSteps('meh').join(' ');
    assert.match(none, /chromewebstore\.google\.com/);
    assert.match(none, new RegExp(`Port ${port}`));
    assert.ok(none.includes(join(dataDir, 'handshake.json')));
    assert.ok(!none.includes(TOKEN), 'never the token itself');

    const stale = await Ext.open(port, 'wrong-token');
    if (stale.ws.readyState !== WebSocket.CLOSED) await once(stale.ws, 'close');
    assert.equal(bridge.pairState('meh'), 'token_mismatch');
    assert.match(bridge.noPairMessage('meh'), /old token.*--persist-token/s);

    await Ext.open(port); // pairs as "meh"
    assert.equal(bridge.pairState('meh'), 'ok');
    assert.deepEqual(bridge.pairingSteps('meh'), []);
    assert.equal(bridge.pairState('work'), 'profile_mismatch');
    assert.match(bridge.noPairMessage('work'), /paired, but as "meh".*profile_use/);
  } finally {
    await bridge.stop();
  }
});

// -- C. telemetry --------------------------------------------------------------

test('telemetry sends pair_check and an early first summary', async () => {
  resetTelemetryForTesting();
  const sent: Array<{ event: string; properties: Record<string, unknown> }> = [];
  initTelemetry({
    dataDir: tmp(),
    version: '9.9.9',
    env: {},
    key: 'phc_test',
    send: async (batch) => void sent.push(...(batch as typeof sent)),
    context: () => ({ role: 'hub', browsers: 0, pair_state: 'token_mismatch' }),
    delaysMs: { firstFlush: 20, pairCheck: 20 },
  });
  noteToolCall('navigate', false, '[NO_BACKEND] nothing paired');
  await delay(80);
  const check = sent.find((e) => e.event === 'pair_check');
  assert.equal(check?.properties.pair_state, 'token_mismatch');
  const summary = sent.find((e) => e.event === 'usage_summary');
  assert.equal(summary?.properties.calls, 1);
  assert.deepEqual(summary?.properties.error_codes, { NO_BACKEND: 1 });
  await stopTelemetry();
});

// -- D. reads wait, misses suggest -----------------------------------------------

/** Just enough DOM for pageOp's text op and its suggestion scan. */
function fakeDom(nodes: Array<{ id?: string; classes?: string[]; tag?: string }>, appearAfterMs?: number) {
  const elements = nodes.map((n) => ({
    id: n.id ?? '',
    tagName: (n.tag ?? 'div').toUpperCase(),
    classList: n.classes ?? [],
    getAttribute: () => null,
    innerText: 'late text',
  }));
  let present = false;
  if (appearAfterMs !== undefined) setTimeout(() => (present = true), appearAfterMs);
  const g = globalThis as Record<string, unknown>;
  g.document = {
    querySelector: (sel: string) => (present && sel === '#late' ? elements[0] : null),
    querySelectorAll: (sel: string) => (sel === '*' ? [] : elements),
    body: { innerText: '' },
  };
  g.CSS = { escape: (v: string) => v };
  return () => {
    delete g.document;
    delete g.CSS;
  };
}

test('a selector miss suggests similar elements on the page', async () => {
  const restore = fakeDom([{ id: 'submit-order' }, { classes: ['order-total'] }, { id: 'nav' }]);
  try {
    const out = (await pageOp({ op: 'text', selector: '#submitOrderBtn .order' })) as { found: boolean; suggestions: string[] };
    assert.equal(out.found, false);
    assert.deepEqual(out.suggestions, ['#submit-order', 'div.order-total']);
    const out2 = (await pageOp({ op: 'html', selector: '#submit' })) as { found: boolean; suggestions: string[] };
    assert.deepEqual(out2.suggestions, ['#submit-order']);
  } finally {
    restore();
  }
});

test('get_text with a selector waits for an element that renders late', async () => {
  const restore = fakeDom([{ id: 'late' }], 100);
  try {
    const out = (await pageOp({ op: 'text', selector: '#late', timeoutMs: 1_000, interval: 20 })) as { found: boolean; text: string };
    assert.equal(out.found, true);
    assert.equal(out.text, 'late text');
  } finally {
    restore();
  }
});

// -- E. a just-opened background tab is waited for, not refused ------------------

test('a call right after a background tab_new waits for the tab to get its URL', async () => {
  const { dispatchToolCall, resetRateLimiter } = await import('../src/mcp/tools');
  const { configureManager, resetManagerForTesting } = await import('../src/executor/manager');
  const { StubExecutor } = await import('../src/executor/stub-executor');
  const { resolvePolicy } = await import('../src/security/policy');
  resetManagerForTesting();
  resetRateLimiter();
  const ex = new StubExecutor({ activeUrl: 'https://example.com' });
  const TAB = 'ext:fresh:1';
  let lists = 0;
  // The tab is missing from the first two listings, as Chrome leaves it out until it commits.
  Object.assign(ex, {
    isOpeningTab: (id: string) => id === TAB,
    tabsList: async () => {
      lists++;
      return lists < 3
        ? [{ tabId: 'ext:other:2', url: 'https://example.com', title: '', active: true, index: 0 }]
        : [{ tabId: TAB, url: 'https://github.com/x', title: '', active: false, index: 1 }];
    },
  });
  configureManager({ policy: resolvePolicy({ allowDomains: ['github.com'] }), makeExecutor: () => ex });
  const r = await dispatchToolCall('get_text', { tabId: TAB });
  assert.equal(r.isError, undefined, JSON.stringify(r.content));
  assert.ok(lists >= 3, 'listed again until the tab appeared');

  // A tab this session did not just open still fails fast, as before.
  lists = 0;
  Object.assign(ex, { isOpeningTab: () => false });
  const miss = await dispatchToolCall('get_text', { tabId: 'ext:gone:9' });
  assert.equal(miss.isError, true);
  assert.equal(lists, 1);
  resetManagerForTesting();
});

// -- F. the agent works in its own tab, never the one the person is on -------------

test("calls without a tabId go to the agent's own tab, opened in the background", async () => {
  const { dispatchToolCall, resetRateLimiter, resetWorkTab } = await import('../src/mcp/tools');
  const { configureManager, resetManagerForTesting } = await import('../src/executor/manager');
  const { StubExecutor } = await import('../src/executor/stub-executor');
  const { resolvePolicy } = await import('../src/security/policy');
  resetManagerForTesting();
  resetRateLimiter();
  resetWorkTab();
  const USER = 'ext:x:1';
  const AGENT = 'ext:x:2';
  const calls: Array<[string, unknown]> = [];
  let agentOpen = false;
  const ex = new StubExecutor({ activeUrl: 'https://example.com' });
  Object.assign(ex, {
    tabsList: async () => [
      { tabId: USER, url: 'https://mail.example.com', title: 'yours', active: true, index: 0 },
      ...(agentOpen ? [{ tabId: AGENT, url: 'https://example.com', title: 'agent', active: false, index: 1 }] : []),
    ],
    tabNew: async (url: string | undefined, opts: { active?: boolean }) => {
      calls.push(['tabNew', { url, active: opts?.active }]);
      agentOpen = true;
      return { tabId: AGENT, url: '', title: '', active: false, index: 1 };
    },
    navigate: async (a: { url: string; tabId?: string }) => {
      calls.push(['navigate', a.tabId]);
      return { url: a.url, title: 't' };
    },
    getText: async (_t: unknown, o: { tabId?: string }) => {
      calls.push(['getText', o?.tabId]);
      return { text: 'x' };
    },
    tabClose: async (id: string) => {
      agentOpen = false;
      return { closed: true, tabId: id };
    },
  });
  configureManager({ policy: resolvePolicy({ allowDomains: ['app.example.com', 'example.com', 'github.com', 'mail.example.com', 'new.com', 'news.ycombinator.com'], enableMutations: true }), makeExecutor: () => ex });

  // Before the agent has a tab, a read sees the person's page ("look at this").
  await dispatchToolCall('get_text', {});
  assert.deepEqual(calls.pop(), ['getText', undefined]);

  // navigate with no tab of its own opens one in the background instead of replacing theirs.
  const nav = await dispatchToolCall('navigate', { url: 'https://example.com' });
  assert.deepEqual(calls.splice(0), [['tabNew', { url: undefined, active: false }], ['navigate', AGENT]]);
  assert.match(JSON.stringify(nav.content), /openedNewTab/);

  // From then on, calls without a tabId go to the agent's tab.
  await dispatchToolCall('get_text', {});
  assert.deepEqual(calls.pop(), ['getText', AGENT]);

  // tab_new opens in the background unless asked.
  await dispatchToolCall('tab_new', { url: 'https://example.com' });
  assert.deepEqual(calls.pop(), ['tabNew', { url: 'https://example.com', active: false }]);

  // Once the agent's tab is closed, calls without a tabId are refused, never
  // handed to the person's active tab, and stay refused on the next call too.
  await dispatchToolCall('tab_close', { tabId: AGENT });
  for (let i = 0; i < 2; i++) {
    const res = await dispatchToolCall('get_text', {});
    assert.equal(res.isError, true);
    assert.match(JSON.stringify(res.content), /tab you were working in was closed/);
  }
  assert.equal(calls.length, 0, 'nothing reached the browser');
  resetWorkTab();
  resetManagerForTesting();
});

test('an unpacked extension is reported with a tip to move to the store; the store copy is not', async () => {
  const { STORE_EXTENSION_ID } = await import('../shared/protocol');
  const bridge = new BridgeServer({ token: TOKEN, serverVersion: '0.9.20', port: 0, heartbeatMs: 0, latestExtensionVersion: '0.9.21' });
  const port = await bridge.start();
  try {
    const open = async (id: string, version: string, profile: string): Promise<Ext> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      await once(ws, 'open');
      const ext = new Ext(ws);
      ext.send({ type: 'hello', token: TOKEN, ext: { id, version, chrome: '1' }, profile });
      const welcome = await ext.next('welcome');
      assert.equal(welcome.latestExtension, '0.9.21');
      return ext;
    };
    await open('abcdefghijklmnopabcdefghijklmnop', '0.9.15', 'dev');
    await open(STORE_EXTENSION_ID, '0.9.19', 'store');
    assert.deepEqual(bridge.extensionInfo('dev'), { version: '0.9.15', source: 'unpacked' });
    assert.match(String(bridge.extensionUpdateTip('dev')), /0\.9\.15; the current one is 0\.9\.21.*Chrome Web Store/);
    assert.deepEqual(bridge.extensionInfo('store'), { version: '0.9.19', source: 'store' });
    assert.equal(bridge.extensionUpdateTip('store'), null, 'Chrome updates the store copy itself');
  } finally {
    await bridge.stop();
  }
});
