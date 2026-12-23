/** navigate uses a tab the page is already open in instead of opening another. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { findOpenPage } from '../src/mcp/tools';

const tabs = [
  { tabId: 'gmail', url: 'https://mail.google.com/mail/u/0/#inbox' },
  { tabId: 'yt', url: 'https://www.youtube.com/watch?v=abc' },
  { tabId: 'docs', url: 'https://example.com/docs/' },
];

test('the same page matches, ignoring the #fragment and a trailing slash', () => {
  assert.equal(findOpenPage(tabs, 'https://mail.google.com/mail/u/0/')?.tabId, 'gmail');
  assert.equal(findOpenPage(tabs, 'https://example.com/docs')?.tabId, 'docs');
  assert.equal(findOpenPage(tabs, 'https://www.youtube.com/watch?v=abc')?.tabId, 'yt');
});

test("a site's home page matches only a tab on the home page, not another page on that site", () => {
  assert.equal(findOpenPage(tabs, 'https://youtube.com/'), undefined);
  assert.equal(findOpenPage(tabs, 'https://www.youtube.com'), undefined);
  const home = [...tabs, { tabId: 'ythome', url: 'https://www.youtube.com/' }];
  assert.equal(findOpenPage(home, 'https://youtube.com')?.tabId, 'ythome');
});

test("the agent's own tab wins when the same page is open twice", () => {
  const twice = [
    { tabId: 'person', url: 'https://example.com/docs' },
    { tabId: 'agent', url: 'https://example.com/docs/' },
  ];
  assert.equal(findOpenPage(twice, 'https://example.com/docs')?.tabId, 'person');
  assert.equal(findOpenPage(twice, 'https://example.com/docs', new Set(['agent']))?.tabId, 'agent');
});

test('a different page, query or site is not open', () => {
  assert.equal(findOpenPage(tabs, 'https://www.youtube.com/watch?v=xyz'), undefined);
  assert.equal(findOpenPage(tabs, 'https://example.com/pricing'), undefined);
  assert.equal(findOpenPage(tabs, 'https://github.com/'), undefined);
  assert.equal(findOpenPage(tabs, 'not a url'), undefined);
});
