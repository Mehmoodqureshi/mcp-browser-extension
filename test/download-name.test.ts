/** download_file names a file the way a browser would when the caller gives no name. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { inferDownloadName, sanitizeDownloadName } from '../shared/download';

test('uses the last URL path segment when there is no Content-Disposition', () => {
  assert.equal(inferDownloadName(null, 'https://example.com/files/report.pdf?x=1'), 'report.pdf');
  assert.equal(inferDownloadName(null, 'https://example.com/a%20b.txt'), 'a b.txt');
});

test('prefers the Content-Disposition filename, including the RFC 5987 form', () => {
  assert.equal(inferDownloadName('attachment; filename="invoice 7.pdf"', 'https://example.com/dl?id=7'), 'invoice 7.pdf');
  assert.equal(inferDownloadName('attachment; filename=plain.csv', 'https://example.com/dl'), 'plain.csv');
  assert.equal(inferDownloadName("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf", 'https://example.com/dl'), 'résumé.pdf');
});

test('returns undefined for a bare origin so the caller falls back to "download"', () => {
  assert.equal(inferDownloadName(null, 'https://example.com/'), undefined);
  assert.equal(sanitizeDownloadName(inferDownloadName(null, 'https://example.com/')), 'download');
});

test('an inferred dangerous or traversing name is still neutralized by sanitizing', () => {
  const name = sanitizeDownloadName(inferDownloadName('attachment; filename="../../evil.sh"', 'https://x.test/'));
  assert.doesNotMatch(name, /[/\\]|\.\./);
  assert.match(name, /evil\.download$/);
});
