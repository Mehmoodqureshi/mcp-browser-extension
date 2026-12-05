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

test("a site's home page matches any tab on that site, with or without www", () => {
  assert.equal(findOpenPage(tabs, 'https://youtube.com/')?.tabId, 'yt');
  assert.equal(findOpenPage(tabs, 'https://www.youtube.com')?.tabId, 'yt');
});

test('a different page, query or site is not open', () => {
  assert.equal(findOpenPage(tabs, 'https://www.youtube.com/watch?v=xyz'), undefined);
  assert.equal(findOpenPage(tabs, 'https://example.com/pricing'), undefined);
  assert.equal(findOpenPage(tabs, 'https://github.com/'), undefined);
  assert.equal(findOpenPage(tabs, 'not a url'), undefined);
});
