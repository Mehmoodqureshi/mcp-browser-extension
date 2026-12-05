/** upload_file sends small files' bytes so the extension can attach them without file-URL access. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readUploadData, UPLOAD_DATA_MAX_BYTES } from '../src/executor/extension-executor';

test('reads names, types and Base64 bytes of small files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbe-upload-'));
  try {
    writeFileSync(join(dir, 'note.txt'), 'hello');
    writeFileSync(join(dir, 'shot.PNG'), Buffer.from([1, 2, 3]));
    const data = readUploadData([join(dir, 'note.txt'), join(dir, 'shot.PNG')]);
    assert.deepEqual(data, [
      { name: 'note.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') },
      { name: 'shot.PNG', type: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') },
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sends nothing when the total is over the limit or a file is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbe-upload-'));
  try {
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(UPLOAD_DATA_MAX_BYTES + 1));
    assert.equal(readUploadData([join(dir, 'big.bin')]), undefined);
    assert.equal(readUploadData([join(dir, 'missing.txt')]), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
