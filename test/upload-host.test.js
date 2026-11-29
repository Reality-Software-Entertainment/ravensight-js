import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAllowedUploadUrl, UPLOAD_ALLOWED_HOSTS, UPLOAD_LEGACY_HOST_SHA256 } from '../src/index.js';

// Upload host check, version 1: the shared cases from the platform's files domain plan.
const VECTORS = JSON.parse(readFileSync(new URL('./fixtures/upload-host-vectors.json', import.meta.url), 'utf8'));

test('upload host vectors: every shared case', () => {
  assert.equal(VECTORS.version, 1);
  assert.ok(VECTORS.cases.length > 0);
  for (const c of VECTORS.cases) {
    assert.equal(isAllowedUploadUrl(c.url, VECTORS.allowedHosts, [VECTORS.testLegacyHostSha256]), c.ok, c.name);
  }
});

test('upload host vectors: length limit', () => {
  const prefix = 'https://files.ravensight.io/';
  const exact = prefix + 'a'.repeat(VECTORS.maxLength - prefix.length);
  assert.equal(exact.length, VECTORS.maxLength);
  assert.equal(isAllowedUploadUrl(exact), true);
  assert.equal(isAllowedUploadUrl(exact + 'a'), false);
});

test('upload host: anything that is not a string is refused', () => {
  for (const value of [undefined, null, 1, {}, [], new URL('https://files.ravensight.io/')]) assert.equal(isAllowedUploadUrl(value), false);
});

test('upload host: the built-in lists equal the shared file', () => {
  assert.deepEqual([...UPLOAD_ALLOWED_HOSTS], VECTORS.allowedHosts);
  assert.deepEqual([...UPLOAD_LEGACY_HOST_SHA256], VECTORS.legacyHostSha256);
  assert.ok(Object.isFrozen(UPLOAD_ALLOWED_HOSTS) && Object.isFrozen(UPLOAD_LEGACY_HOST_SHA256));
  // The test legacy host is not built in.
  assert.equal(isAllowedUploadUrl('https://' + VECTORS.testLegacyHost + '/'), false);
});

test('upload host: CommonJS build exposes the same check and lists', () => {
  const SDK = createRequire(import.meta.url)('../dist/index.cjs');
  assert.equal(typeof SDK.isAllowedUploadUrl, 'function');
  assert.deepEqual([...SDK.UPLOAD_ALLOWED_HOSTS], VECTORS.allowedHosts);
  assert.deepEqual([...SDK.UPLOAD_LEGACY_HOST_SHA256], VECTORS.legacyHostSha256);
  for (const c of VECTORS.cases) assert.equal(SDK.isAllowedUploadUrl(c.url, VECTORS.allowedHosts, [VECTORS.testLegacyHostSha256]), c.ok, c.name);
});
