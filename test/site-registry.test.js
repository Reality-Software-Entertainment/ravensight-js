// The website event registry this SDK ships is the platform's public subset:
// public-events.json without its `firstParty` section (scripts/site-registry.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { platformRegistryPath, publicSubset, readShipped } from '../scripts/site-registry.mjs';

const shipped = readShipped();

// Ravensight's and RealitySE's own company events, accepted on the collector
// only from their own websites. None may ship in a public registry.
const FIRST_PARTY = [
  'cta_dashboard_clicked', 'cta_docs_clicked', 'sdk_repo_clicked', 'pricing_viewed', 'landing_stage_selected',
  'ad_school_searched', 'ad_school_picked', 'ad_cta_clicked', 'ad_landing_viewed',
];

test('the shipped registry holds no first-party section, event, type or common property', () => {
  assert.equal(shipped.firstParty, undefined);
  for (const name of FIRST_PARTY) assert.equal(Object.hasOwn(shipped.events, name), false, name);
  assert.equal(Object.hasOwn(shipped.common, 'product'), false);
  assert.equal(Object.hasOwn(shipped.types, 'product'), false);
  assert.doesNotMatch(JSON.stringify(shipped), /realityse|ravensight|play_catalog|play_transport/i);
});

test('the standard studio-site events are registered', () => {
  for (const name of ['press_kit_action', 'trailer_played', 'wishlist_clicked', 'landing_cta_clicked', 'content_link_click']) {
    assert.equal(Object.hasOwn(shipped.events, name), true, name);
  }
});

test('the shipped registry equals the platform public subset, when the platform repo is beside this one', (t) => {
  const path = platformRegistryPath();
  if (!path) return t.skip('platform repo not found (set RAVENSIGHT_PLATFORM_PATH)');
  const platform = JSON.parse(readFileSync(path, 'utf8'));
  // An older platform checkout carries an older contract version; compare like with like.
  if (platform.version !== shipped.version) return t.skip('platform registry is version ' + platform.version + ', this SDK ships ' + shipped.version);
  assert.deepEqual(shipped, publicSubset(platform));
});
