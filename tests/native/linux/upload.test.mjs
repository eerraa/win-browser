import assert from 'node:assert/strict';
import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateUploadFiles } from '../../../src/browser/common/host-common.mjs';

test('Linux file selection accepts a local regular file and refuses protected, linked, special and non-local paths', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-upload-linux-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.txt'), alias = path.join(root, 'alias');
  await writeFile(file, 'sample');
  const check = name => validateUploadFiles([name], false, { dataRoot: root });
  assert.deepEqual(await check(file), [file]);
  await symlink(file, alias);
  for (const blocked of [alias, root, 'relative', '//host/share', '/proc/self/environ', '/dev/null']) {
    await assert.rejects(check(blocked), { code: 'INVALID_UPLOAD_FILE' });
  }
  const prefs = path.join(root, 'user-preferences.json');
  await writeFile(prefs, '{}');
  await assert.rejects(check(prefs), { code: 'INVALID_UPLOAD_FILE' });
  await link(prefs, path.join(root, 'second-name'));
  await assert.rejects(check(path.join(root, 'second-name')), { code: 'INVALID_UPLOAD_FILE' });
});
