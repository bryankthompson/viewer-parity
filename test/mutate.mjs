/**
 * MUTATION HARNESS — break one guard at a time and require the suite to notice.
 *
 * `node test/run.mjs` reports a number of passing checks. That number says nothing about whether
 * any of them can fail, and this repository has already shipped one check that could not: it
 * asserted an exit code on a fixture query the local API did not know, so a 422 decided the result
 * and the guard it named was never exercised. Inverting that guard left the suite fully green.
 *
 * A count of passing tests is not evidence. This is the evidence.
 *
 *   node test/mutate.mjs
 *
 * Each entry copies the tool to a scratch directory, reverts exactly one guard, runs the suite
 * there, and requires it to go red. A mutation that SURVIVES is a guard with no test behind it —
 * the same defect as a claim with no check, which is the thing this tool exists to find. Exits
 * non-zero if any survive. Nothing outside the scratch directory is touched.
 *
 * When you add a check, add its mutation here. If you cannot think of a mutation that kills it, you
 * have found out something important about the check.
 */
import { cpSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** [description, file, find, replace-with] */
const MUTATIONS = [
  ['display-vs-floor check removed', 'main.mjs',
    "if (mode === 'floor' && shown > claim.floor) {", 'if (false && shown > claim.floor) {'],
  ['tracks display/value check removed', 'main.mjs',
    "if (mode === 'tracks' && shown !== claim.value) {", 'if (false && shown !== claim.value) {'],
  ['non-numeric resolver output accepted', 'main.mjs',
    'if (!Number.isFinite(live)) {', 'if (false) {'],
  ['every 403 treated as rate limiting', 'main.mjs',
    'res.status === 429 ||\n    (res.status === 403 &&', 'res.status === 429 || res.status === 403 ||\n    (false &&'],
  ['star-sum swallows an unresolved read again', 'main.mjs',
    'if (err?.unresolved) {\n          unresolved.push(r);', 'if (false) {\n          unresolved.push(r);'],
  ['href repo: dropped without reading the path', 'main.mjs',
    "if (implicitRepo && !hrefTokens.some((t) => t.startsWith('repo:'))) hrefTokens.push(implicitRepo);",
    "hrefTokens.push(...hrefTokens.splice(0).filter((t) => !t.startsWith('repo:')));"],
  ['type= check removed', 'main.mjs',
    'if (wants && type !== wants) {', 'if (false && type !== wants) {'],
  ['repeated q= accepted', 'main.mjs',
    "if (url.searchParams.getAll('q').length > 1) {", 'if (false) {'],
  ['prototype-chain JSON pointer allowed', 'main.mjs',
    'if (!Object.prototype.hasOwnProperty.call(node, key)) return undefined;', ''],
  ['malformed claim entry unguarded', 'main.mjs',
    "if (claim === null || typeof claim !== 'object' || Array.isArray(claim)) {", 'if (false) {'],
  ['negation handling inverted, so -is:public reads as is:public', 'main.mjs',
    "if (t.startsWith('-')) continue;", "if (t.startsWith('-')) { out.push(t.slice(1)); continue; }"],
  ['deleting a published claim no longer fails', 'main.mjs',
    'for (const p of absent) {', 'for (const p of []) {'],
  ['demoting a floor to tracks no longer fails', 'main.mjs',
    "if (p.mode !== 'tracks' && c.mode === 'tracks') {", 'if (false) {'],
  ['renaming an id escapes the ratchet again', 'main.mjs',
    'const p = prev.get(c.id) ?? prevByMeasurement.get(measurementKey(c));', 'const p = prev.get(c.id);'],
  ['changing what a claim measures passes again', 'main.mjs',
    'if (measurementKey(p) !== measurementKey(c)) {', 'if (false) {'],
  ['unresolvable base ref back to a warning', 'main.mjs',
    "'fail',\n      'ratchet',", "'warn',\n      'ratchet',"],
  ['moved claims file escapes the ratchet again', 'main.mjs',
    "'--diff-filter=D'", "'--diff-filter=X'"],
  ['a reason already at base excuses again', 'main.mjs',
    "const newReason = reason !== '' && reason !== reasonOf(p);", "const newReason = reason !== '';"],
  ['any reason at base excuses deletion again', 'main.mjs',
    " && (p.floor === 0 || p.mode === 'tracks')", ''],
  ['token order ignored in a query with NOT/OR', 'main.mjs',
    '(ordered ? tokens : tokens.sort())', 'tokens.sort()'],
  ['a new file beside the old escapes again', 'main.mjs',
    'if (!removed.includes(f.path)) sets.push', 'if (false) sets.push'],
  ['absent claims in a kept file fail as deletions', 'main.mjs',
    'if (before.kept) {', 'if (false) {'],
  ['http-json 5xx back to a hard failure', 'main.mjs',
    "if (typeof status === 'number' && status >= 500) {", 'if (false) {'],
];

const survivors = [];

for (const [name, file, from, to] of MUTATIONS) {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-parity-mutation-'));
  try {
    cpSync(SRC, dir, { recursive: true });
    const path = join(dir, file);
    const before = readFileSync(path, 'utf8');
    if (!before.includes(from)) {
      survivors.push([name, 'PATTERN NOT FOUND — this mutation has gone stale, fix it']);
      continue;
    }
    writeFileSync(path, before.replace(from, to));
    try {
      execFileSync('node', [join(dir, 'test', 'run.mjs')], { encoding: 'utf8' });
      survivors.push([name, 'SURVIVED — the suite stayed green with this guard broken']);
      console.log(`✗ ${name}\n    SURVIVED`);
    } catch (err) {
      const out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
      const killers = out.match(/^ {2}- (.+)$/gm)?.map((s) => s.trim().slice(2)) ?? [];
      console.log(`✓ ${name}\n    killed by: ${killers.slice(0, 3).join(' | ') || '(suite failed)'}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${MUTATIONS.length - survivors.length}/${MUTATIONS.length} mutations killed`);
if (survivors.length) {
  console.log('\nSURVIVORS — each of these is a guard with no test behind it:');
  for (const [name, why] of survivors) console.log(`  - ${name}: ${why}`);
  process.exit(1);
}
