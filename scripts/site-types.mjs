/**
 * The website event types in src/site.d.ts, generated from the registry the
 * runtime checks against (SITE_PUBLIC_EVENTS in src/index.js), so the types
 * can never allow a property the runtime refuses, or refuse one it allows.
 *
 *   node scripts/site-types.mjs          rewrites the generated block
 *   node scripts/site-types.mjs --check  exits 1 when the block is stale
 *
 * test/site-types.test.js runs the check with the other tests.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SITE_DTS = join(root, 'src', 'site.d.ts');
const BEGIN = '// BEGIN GENERATED website events: node scripts/site-types.mjs';
const END = '// END GENERATED website events';

export function readRegistry() {
  const source = readFileSync(join(root, 'src', 'index.js'), 'utf8');
  const match = source.match(/^const SITE_PUBLIC_EVENTS = (\{.*\});$/m);
  if (!match) throw new Error('site-types: SITE_PUBLIC_EVENTS was not found in src/index.js');
  return JSON.parse(match[1]);
}

function valueType(registry, spec) {
  const definition = typeof spec === 'string' ? registry.types[spec] : spec;
  if (!definition) throw new Error('site-types: unknown property type ' + JSON.stringify(spec));
  if (definition.type === 'enum') return definition.values.map((value) => JSON.stringify(value).replace(/"/g, "'")).join(' | ');
  if (definition.type === 'string' || definition.type === 'number' || definition.type === 'boolean') return definition.type;
  throw new Error('site-types: unsupported property type ' + definition.type);
}

function properties(registry, schema, indent) {
  const keys = Object.keys(schema);
  if (keys.length === 0) return '{}';
  const lines = keys.map((key) => indent + '  ' + key + '?: ' + valueType(registry, schema[key]) + ';');
  return '{\n' + lines.join('\n') + '\n' + indent + '}';
}

export function generate(registry = readRegistry()) {
  const names = Object.keys(registry.events);
  const outcomes = Object.keys(registry.contextEvents || {});
  const quote = (name) => "'" + name + "'";
  return [
    BEGIN,
    '// From the public events contract, version ' + registry.version + '. Edit the registry, never this block.',
    '',
    '/** Every registered website event name. */',
    'export type SitePublicEvent =\n' + names.map((name) => '  | ' + quote(name)).join('\n') + ';',
    '',
    '/** Outcomes only a tracker made with `outcomesOnly: true` records, through trackOutcome(). */',
    'export type SiteOutcomeEvent = ' + outcomes.map(quote).join(' | ') + ';',
    '',
    '/** Properties any registered event sent with track() may carry. */',
    'export interface SiteCommonProperties ' + properties(registry, registry.common, '') ,
    '',
    "/** Each registered event's own properties. All are optional. */",
    'export interface SiteEventPropertyMap {',
    ...names.map((name) => '  ' + name + ': ' + properties(registry, registry.events[name], '  ') + ';'),
    '}',
    END,
  ].join('\n');
}

export function currentBlock(text = readFileSync(SITE_DTS, 'utf8')) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start < 0 || end < start) throw new Error('site-types: the generated block markers are missing from src/site.d.ts');
  return { start, end: end + END.length, block: text.slice(start, end + END.length) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = readFileSync(SITE_DTS, 'utf8');
  const { start, end, block } = currentBlock(text);
  const next = generate();
  if (process.argv.includes('--check')) {
    if (block !== next) {
      console.error('src/site.d.ts is stale: run node scripts/site-types.mjs');
      process.exit(1);
    }
  } else if (block !== next) {
    writeFileSync(SITE_DTS, text.slice(0, start) + next + text.slice(end), 'utf8');
    console.log('updated src/site.d.ts');
  }
}
