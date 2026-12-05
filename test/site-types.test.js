// src/site.d.ts's website event types are generated from the registry the
// runtime checks against; a stale block fails here. The compile-time cases
// live in test/types and run with `npm run typecheck` (part of npm test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generate, currentBlock, readRegistry } from '../scripts/site-types.mjs';

test('the generated website event types match the runtime registry', () => {
  assert.equal(currentBlock().block, generate(), 'run: node scripts/site-types.mjs');
});

test('every registered event and outcome is named in the types', () => {
  const registry = readRegistry();
  const block = currentBlock().block;
  for (const name of Object.keys(registry.events)) assert.match(block, new RegExp("\\| '" + name + "'"));
  for (const name of Object.keys(registry.contextEvents)) assert.match(block, new RegExp("'" + name + "'"));
});
