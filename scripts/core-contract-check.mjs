import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_VERSION, EMBEDDING_MODEL, SCHEMA_VERSION, VECTOR_DIMENSION, VECTOR_METRIC } from '../src/core/contract.js';
import { CORE_MANIFEST } from '../src/core/manifest.js';
import { CORE_SCHEMA_VERSION } from '../src/core/schema.js';
import { ROUTES } from '../src/core/worker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HANDOFF_RELATIVE = 'docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md';
const HANDOFF = path.join(ROOT, HANDOFF_RELATIVE);
const read = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

const sourcePointers = [
  'src/core/worker.js',
  'src/core/manifest.js',
  'src/core/schema.js',
  'schema.sql',
  'migrations/0001_core_foundation.sql',
  'migrations/0002_core_indexes.sql',
  'compatibility/meridian-core.json',
  'wrangler.toml',
  'package.json',
  'scripts/core-contract-check.mjs',
  'test/core/',
];

const validationCommands = [
  'npm ci',
  'npm test',
  'npm run typecheck',
  'npm run dry-run',
  'node scripts/core-contract-check.mjs',
  'git diff --check',
];

function documentedRoutes(document) {
  return [...document.matchAll(/\| `(GET|POST) (\/[^`]+)` \|/g)].map((match) => `${match[1]} ${match[2]}`);
}

function workerRoutes() {
  return Object.entries(ROUTES).map(([name, route]) => (
    name === 'health' || name === 'version' || name === 'diagnostics' ? `GET ${route}` : `POST ${route}`
  ));
}

function sameValues(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function checkManifest() {
  const checkedIn = JSON.parse(read('compatibility/meridian-core.json'));
  return sameValues(CORE_MANIFEST, checkedIn)
    && CORE_MANIFEST.api_version === API_VERSION
    && CORE_MANIFEST.schema_version === SCHEMA_VERSION
    && CORE_MANIFEST.schema_version === CORE_SCHEMA_VERSION
    && CORE_MANIFEST.embedding.model === EMBEDDING_MODEL
    && CORE_MANIFEST.embedding.dimension === VECTOR_DIMENSION
    && CORE_MANIFEST.embedding.metric === VECTOR_METRIC;
}

function checkRoutes(document) {
  const actual = workerRoutes();
  const documented = documentedRoutes(document);
  return actual.length === documented.length && actual.every((route) => documented.includes(route));
}

function checkDeploymentConfig() {
  const config = read('wrangler.toml');
  return config.includes('main = "src/core/worker.js"')
    && config.includes('binding = "DB"')
    && config.includes('binding = "VECTOR_INDEX"')
    && config.includes('binding = "AI"')
    && config.includes('MERIDIAN_CORE_TOKEN')
    && !/\[\[workflows\]\]|BRAIN_WORKFLOW|TELEGRAM_[A-Z_]+|AUTHORIZED_USER_ID|message_logs/i.test(config)
    && !/database_id\s*=\s*"[0-9a-f-]{36}"/i.test(config);
}

function checkPointers(document) {
  return sourcePointers.every((relativePath) => document.includes(`\`${relativePath}\``)
    && existsSync(path.join(ROOT, relativePath)));
}

function checkValidationCommands(document) {
  return validationCommands.every((command) => document.includes(command));
}

function checkSingleHandoffDocument() {
  const specDirectory = path.join(ROOT, 'docs/superpowers/specs');
  const handoffs = readdirSync(specDirectory)
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.join(specDirectory, name))
    .filter((file) => readFileSync(file, 'utf8').includes('Phase 5A design and agent handoff'));
  return handoffs.length === 1 && handoffs[0] === HANDOFF;
}

const checks = [
  ['api-schema-manifest-alignment', () => checkManifest()],
  ['core-worker-routes-documented', () => checkRoutes(read(HANDOFF_RELATIVE))],
  ['core-deployment-configured', checkDeploymentConfig],
  ['handoff-source-pointers', () => checkPointers(read(HANDOFF_RELATIVE))],
  ['validation-commands-documented', () => checkValidationCommands(read(HANDOFF_RELATIVE))],
  ['single-phase5-core-handoff-document', checkSingleHandoffDocument],
];

let failures = 0;
for (const [label, check] of checks) {
  let passed = false;
  try {
    passed = check() === true;
  } catch {
    passed = false;
  }
  if (passed) {
    console.log(`[PASS] ${label}`);
  } else {
    failures += 1;
    console.log(`[FAIL] ${label}`);
  }
}

console.log(`Summary: ${checks.length - failures} passed, ${failures} failure${failures === 1 ? '' : 's'}`);
if (failures > 0) process.exitCode = 1;
