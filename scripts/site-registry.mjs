/**
 * SITE_PUBLIC_EVENTS in src/index.js is the public website event registry:
 * the platform's public-events.json without its `firstParty` section, which
 * holds Ravensight's and RealitySE's own company events and is accepted only
 * from their own websites. It is never shipped here.
 *
 *   node scripts/site-registry.mjs <public-events.json>          rewrites the registry line
 *   node scripts/site-registry.mjs <public-events.json> --check  exits 1 when it differs
 *
 * Without a path it reads RAVENSIGHT_PLATFORM_PATH or ../game_tracker. After a
 * rewrite run `node scripts/site-types.mjs` and `npm run build`.
 * test/site-registry.test.js runs the check when the platform repo is present.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = join(root, 'src', 'index.js');
const LINE = /^const SITE_PUBLIC_EVENTS = (\{.*\});$/m;

/** Where the platform's registry is, or null when the platform repo is not beside this one. */
export function platformRegistryPath(explicit) {
  const candidates = [
    explicit,
    process.env.RAVENSIGHT_PLATFORM_PATH && join(process.env.RAVENSIGHT_PLATFORM_PATH, 'src/services/coreAnalytics/public-events.json'),
    resolve(root, '../game_tracker/src/services/coreAnalytics/public-events.json'),
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) || null;
}

/** The public subset of the platform's registry, in its own key order. */
export function publicSubset(platform) {
  return Object.fromEntries(Object.entries(platform).filter(([key]) => key !== 'firstParty'));
}

export function readShipped(source = readFileSync(INDEX, 'utf8')) {
  const match = source.match(LINE);
  if (!match) throw new Error('site-registry: SITE_PUBLIC_EVENTS was not found in src/index.js');
  return JSON.parse(match[1]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const path = platformRegistryPath(process.argv.slice(2).find((arg) => !arg.startsWith('--')));
  if (!path) {
    console.error('site-registry: pass the path to the platform public-events.json');
    process.exit(2);
  }
  const expected = publicSubset(JSON.parse(readFileSync(path, 'utf8')));
  const source = readFileSync(INDEX, 'utf8');
  if (process.argv.includes('--check')) {
    if (JSON.stringify(readShipped(source)) !== JSON.stringify(expected)) {
      console.error('SITE_PUBLIC_EVENTS differs from the public subset of ' + path + ': run node scripts/site-registry.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(INDEX, source.replace(LINE, () => 'const SITE_PUBLIC_EVENTS = ' + JSON.stringify(expected) + ';'), 'utf8');
    console.log('updated SITE_PUBLIC_EVENTS from ' + path);
  }
}
