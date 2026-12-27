/**
 * Black-box tests for viewer-parity.
 *
 * Every case runs the real entrypoint as a subprocess against a fixture claims file and asserts the
 * exit code as well as the output, because the exit code is the contract — a checker that prints
 * FAIL and exits 0 is not a checker. Each fixture is written to disk per case rather than committed,
 * so the file a case describes is visible next to the assertion.
 *
 * The GitHub API and every published link are served by a local server, so the private-repository
 * path, the rate-limit path and the broken-link path are all exercised offline. Those are precisely
 * the branches that never run against a healthy live API, which is why the original of this tool
 * shipped with a false pass in one of them.
 *
 *   node test/run.mjs
 */

import { createServer } from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync, mkdtempSync, rmSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The child must be run ASYNCHRONOUSLY. `execFileSync` blocks this process's event loop, so the
 * server below never accepts the child's connection and every case times out — a deadlock that
 * looks exactly like the tool hanging. `git` is still invoked synchronously: it does not talk to
 * the server.
 */
const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, '..', 'main.mjs');

let pass = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass++;
  } else {
    failures.push(`${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

// ---------------------------------------------------------------------------------------------
// A stand-in for the GitHub API and for the destinations claims link to.
// ---------------------------------------------------------------------------------------------

/** Records every request so a test can assert on what was NOT sent. */
const seen = [];

const REPOS = {
  'acme/website': { private: false, stargazers_count: 120 },
  'acme/internal-billing': { private: true, stargazers_count: 4 },
  'acme/docs': { private: false, stargazers_count: 30 },
};

// Search results keyed by the exact q value the fixtures use.
const item = (full) => ({ repository_url: `http://x/repos/${full}` });

const SEARCH = {
  'is:public author:someone': { total_count: 512 },
  'is:public author:someone label:big': { total_count: 4000 },
  'is:public author:someone label:small': { total_count: 3 },
  'repo:acme/website is:pr': { total_count: 88 },
  'repo:acme/internal-billing is:pr': { total_count: 900 },
  'repo:acme/docs is:pr': { total_count: 12 },
  'is:public author:tracked': { total_count: 250 },
  'is:public author:drifted': { total_count: 400 },
  // Negated forms. These have to RESOLVE, or the run exits 1 because the fixture query is unknown
  // and the negation guard is never what decides the exit code — which is precisely how T6 became a
  // test that could not fail.
  'author:someone -is:public': { total_count: 512 },
  'author:someone NOT is:public': { total_count: 512 },
  // Result sets, for the two resolvers that iterate them.
  'is:public author:multi': {
    total_count: 4,
    items: [item('acme/website'), item('acme/docs'), item('acme/website'), item('acme/docs')],
  },
  // One of the repositories in this set is unreadable, which is the downward-rounding case.
  'is:public author:partly-unreadable': {
    total_count: 2,
    items: [item('acme/website'), item('acme/nonexistent')],
  },
  // One of the repositories rate-limits, which is NOT an answer and must not deflate a total.
  'is:public author:throttled-repo': {
    total_count: 2,
    items: [item('acme/website'), item('acme/throttled')],
  },
  // A body with no total_count at all: the shape an unexpected proxy or a future API can return.
  'is:public author:shapeless': { shapeless: true },
  // Rewritten forms of a base query, for the measurement-change cases.
  'is:pr repo:acme/website is:public': { total_count: 88 },
  'is:public author:someone NOT label:x': { total_count: 512 },
  'is:public NOT label:x author:someone': { total_count: 512 },
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  seen.push({ path: url.pathname, q: url.searchParams.get('q'), auth: req.headers.authorization ?? null });

  const send = (code, body, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body ?? {}));
  };

  if (url.pathname === '/search/issues') {
    // A 5xx from the API is the checker failing to ask, not an answer about the claim.
    if (url.searchParams.get('q') === 'is:public author:broken-api') {
      return send(503, { message: 'upstream unavailable' });
    }
    const hit = SEARCH[url.searchParams.get('q')];
    if (!hit) return send(422, { message: 'unknown fixture query' });
    if (hit.shapeless) return send(200, { message: 'no total_count in this body' });
    return send(200, { total_count: hit.total_count, items: hit.items ?? [] });
  }
  if (url.pathname.startsWith('/repos/')) {
    const full = url.pathname.slice('/repos/'.length);
    // 403 WITHOUT rate-limit signals: an IP allow list or SSO enforcement. An answer, not throttling,
    // and it must not be retried into an `unresolved` WARN.
    if (full === 'acme/walled') return send(403, { message: 'Resource protected by organization SAML enforcement' });
    // 403 WITH them: genuine throttling, which is unresolved rather than false.
    if (full === 'acme/throttled') {
      return send(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'retry-after': '0' });
    }
    const r = REPOS[full];
    if (!r) return send(404, { message: 'Not Found' });
    return send(200, r);
  }
  // Endpoints that claims point at.
  if (url.pathname === '/downloads') return send(200, { downloads: 9100 });
  if (url.pathname === '/downloads-5xx') return send(503, { message: 'upstream unavailable' });
  if (url.pathname === '/downloads-shapeless') return send(200, { nothing: 'here' });
  if (url.pathname === '/needs-auth') {
    if (!req.headers.authorization) return send(401, { message: 'auth required' });
    return send(200, { downloads: 1 });
  }
  if (url.pathname === '/link-ok') return send(200, { ok: true });
  // A repository's own pull-request view: the path carries the repository, which is the case the
  // href check's repo: accommodation exists for.
  if (/^\/[^/]+\/[^/]+\/(pulls|issues)$/.test(url.pathname)) return send(200, { ok: true });
  if (url.pathname === '/link-botblocked') return send(403, { message: 'forbidden' });
  if (url.pathname === '/link-server-error') return send(503, { message: 'unavailable' });
  if (url.pathname === '/link-gone') return send(404, { message: 'gone' });
  if (url.pathname === '/link-throttled') return send(429, { message: 'slow down' }, { 'retry-after': '0' });
  if (url.pathname === '/throttled-search') return send(429, { message: 'slow down' }, { 'retry-after': '0' });
  return send(404, { message: 'no route' });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

// ---------------------------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'viewer-parity-test-'));

/** Run the checker against a config object. Returns { code, out }. */
async function run(config, { env = {}, args = [], dir = work, file = 'claims.json' } = {}) {
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify(config, null, 2));
  return runRaw([MAIN, `--claims=${path}`, ...args], { cwd: dir, env });
}

async function runRaw(args, { cwd = work, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      encoding: 'utf8',
      cwd,
      env: {
        ...process.env,
        VIEWER_PARITY_API: BASE,
        GITHUB_ACTIONS: '',
        GITHUB_STEP_SUMMARY: '',
        GITHUB_OUTPUT: '',
        GITHUB_BASE_REF: '',
        GITHUB_TOKEN: '',
        GH_TOKEN: '',
        ...env,
      },
    });
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (err) {
    return { code: err.code ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

/**
 * `display` tracks `floor` unless a case sets it explicitly.
 *
 * The checker now rejects a claim whose displayed figure promises more than its floor asserts, so a
 * fixture that overrode `floor` alone became schema-invalid and stopped exercising whatever it was
 * written for. Deriving the default keeps every case testing its own subject; passing `display`
 * explicitly (including `undefined`) still overrides, which is what T21 and T24 rely on.
 */
const claim = (over = {}) => {
  const base = {
    id: 'merged',
    label: 'Merged pull requests',
    floor: 500,
    resolver: 'search-count',
    query: 'is:public author:someone',
    href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:someone')}`,
  };
  const merged = { ...base, ...over };
  if (!('display' in over)) {
    merged.display = typeof merged.floor === 'number' ? `${merged.floor}+` : '500+';
  }
  return merged;
};

// --- the happy path -------------------------------------------------------------------------

{
  const { code, out } = await run({ claims: [claim()] });
  check('T1 clean config exits 0', code === 0, `code=${code}\n${out}`);
  check('T1 reports the live value', out.includes('live 512'), out);
  check('T1 no failures', out.includes('0 failed'), out);
}

// --- viewer-dependence, the reason the tool exists -------------------------------------------

{
  const { code, out } = await run({
    claims: [claim({ query: 'author:someone', href: `${BASE}/link-ok?q=author%3Asomeone` })],
  });
  check('T2 unscoped query fails', code === 1, `code=${code}`);
  check('T2 names the cause', out.includes('viewer-dependent'), out);
}

{
  // The defect a regex over the query text cannot see: repo: naming a PRIVATE repository looks
  // exactly as scoped as one naming a public repository.
  const q = 'repo:acme/internal-billing is:pr';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 10, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T3 repo: on a private repo fails', code === 1, `code=${code}\n${out}`);
  check('T3 says which repo and that it is private', out.includes('internal-billing') && out.includes('PRIVATE'), out);
}

{
  const q = 'repo:acme/website is:pr';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 50, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T4 repo: on a public repo passes', code === 0, `code=${code}\n${out}`);
  check('T4 confirms the repo is public', out.includes('is public'), out);
}

{
  // NOT is:public means the opposite of is:public. A substring test reports this as scoped.
  const q = 'author:someone NOT is:public';
  const { code, out } = await run({
    claims: [claim({ query: q, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T5 negated is:public still fails', code === 1, `code=${code}\n${out}`);
  check('T5 does not treat NOT is:public as scoped', out.includes('viewer-dependent'), out);
}

{
  /**
   * T6 USED TO BE A PLACEBO, AND THIS REPOSITORY ADVERTISES THE STANDARD IT BROKE.
   *
   * It asserted only `code === 1`, on a query the fixture server did not know — so the 422 decided
   * the exit code and the negation guard was never what was being tested. Inverting the guard so
   * that `-is:public` reads as `is:public` left the whole suite green: a test that cannot fail,
   * inside the one project claiming every check has a case proving it can.
   *
   * The query now resolves, so only the guard can produce the failure, and the message is asserted.
   */
  const q = 'author:someone -is:public';
  const { code, out } = await run({ claims: [claim({ query: q, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })] });
  check('T6 minus-prefixed is:public still fails', code === 1, `code=${code}\n${out}`);
  check('T6 fails for the negation, not for an unresolvable query', out.includes('viewer-dependent'), out);
}

{
  const q = 'repo:acme/nonexistent is:pr';
  const { code, out } = await run({ claims: [claim({ query: q, floor: 1, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })] });
  check('T7 unreadable repo scope fails rather than passing', code === 1, `code=${code}`);
  check('T7 explains why', out.includes('not a scope you can publish'), out);
}

// --- the token must never reach a published link ---------------------------------------------

{
  seen.length = 0;
  const { code } = await run({ claims: [claim()] }, { env: { GITHUB_TOKEN: 'secret-token' } });
  const linkReqs = seen.filter((s) => s.path === '/link-ok');
  check('T8 the link was actually fetched', linkReqs.length > 0, JSON.stringify(seen));
  check(
    'T8 no Authorization header on the published link',
    linkReqs.every((s) => s.auth === null),
    JSON.stringify(linkReqs)
  );
  const apiReqs = seen.filter((s) => s.path === '/search/issues');
  check(
    'T8 the API call DID carry the token',
    apiReqs.every((s) => s.auth === 'Bearer secret-token'),
    JSON.stringify(apiReqs)
  );
  check('T8 still exits 0', code === 0);
}

// --- href must express the query -------------------------------------------------------------

{
  const { code, out } = await run({
    claims: [claim({ href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:someone-else')}` })],
  });
  check('T9 href/query disagreement fails', code === 1, `code=${code}`);
  check('T9 prints both sides', out.includes('href and query disagree'), out);
}

{
  const { code, out } = await run({ claims: [claim({ href: `${BASE}/link-ok` })] });
  check('T10 href with no q= fails', code === 1, `code=${code}`);
  check('T10 says a reader cannot recompute it', out.includes('recompute'), out);
}

{
  // repo: may live in the href's PATH rather than its query — a repository's own pull-request view.
  // That is the case the accommodation exists for, and the path is what justifies it.
  const q = 'repo:acme/website is:pr';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 50, href: `${BASE}/acme/website/pulls?q=${encodeURIComponent('is:pr')}` })],
  });
  check('T11 repo: carried by the href path is accepted', code === 0, `code=${code}\n${out}`);
}

{
  // The blocker the accommodation used to hide: repo: was dropped from BOTH sides without ever
  // reading the path it was accommodating, so an href naming a DIFFERENT repository passed green
  // and the reader who clicked saw another repository's number under the same claim.
  const q = 'repo:acme/website is:pr';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 50, href: `${BASE}/acme/docs/pulls?q=${encodeURIComponent('is:pr')}` })],
  });
  check('T11b href naming a different repository fails', code === 1, `code=${code}\n${out}`);
  check('T11b shows both sides', out.includes('href and query disagree'), out);
}

{
  // And an href with no repository anywhere — not in the query, not in the path — cannot be the
  // proof for a repository-scoped figure. A reader following it runs the query unscoped.
  const q = 'repo:acme/website is:pr';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 50, href: `${BASE}/link-ok?q=${encodeURIComponent('is:pr')}` })],
  });
  check('T11c href that drops the repository scope entirely fails', code === 1, `code=${code}\n${out}`);
}

// --- the value ------------------------------------------------------------------------------

{
  const { code, out } = await run({ claims: [claim({ floor: 900, display: '900+' })] });
  check('T12 live below the floor fails', code === 1, `code=${code}`);
  check('T12 says the claim is now false', out.includes('CLAIM IS NOW FALSE'), out);
}

{
  const q = 'is:public author:someone label:big';
  const { code, out } = await run({
    claims: [claim({ query: q, floor: 100, display: '100+', href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T13 live at 2x the floor warns and does not fail', code === 0, `code=${code}\n${out}`);
  check('T13 tells you to raise it', out.includes('stale-conservative'), out);
}

// --- a metric that goes down ------------------------------------------------------------------

{
  const { code, out } = await run({
    claims: [
      claim({ id: 'tracked', mode: 'tracks', value: 250, display: '250', query: 'is:public author:tracked', floor: undefined,
        href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:tracked')}` }),
    ],
  });
  check('T14 mode tracks passes on an exact match', code === 0, `code=${code}\n${out}`);
}

{
  const { code, out } = await run({
    claims: [
      claim({ id: 'drifted', mode: 'tracks', value: 250, display: '250', query: 'is:public author:drifted', floor: undefined,
        href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:drifted')}` }),
    ],
  });
  check('T15 mode tracks fails when the figure moves either way', code === 1, `code=${code}`);
  check('T15 reports the drift', out.includes('drift'), out);
}

{
  const { code } = await run({
    claims: [
      claim({ id: 'drifted', mode: 'tracks', value: 250, tolerance: 200, display: '~250',
        query: 'is:public author:drifted', floor: undefined,
        href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:drifted')}` }),
    ],
  });
  check('T16 tolerance is honoured', code === 0);
}

// --- the link ---------------------------------------------------------------------------------

{
  const { code, out } = await run({
    claims: [claim({ href: `${BASE}/link-gone?q=${encodeURIComponent('is:public author:someone')}` })],
  });
  check('T17 a link that 404s signed out fails', code === 1, `code=${code}`);
  check('T17 says signed out', out.includes('signed out'), out);
}

{
  const { code, out } = await run({
    claims: [claim({ href: `${BASE}/link-throttled?q=${encodeURIComponent('is:public author:someone')}` })],
  });
  check('T18 a throttled link warns rather than failing', code === 0, `code=${code}\n${out}`);
  check('T18 says it was not verified', out.includes('not verified'), out);
}

{
  // A host that refuses automated clients is unverifiable, not broken. Found against real material:
  // www.npmjs.com answers 403 to every non-browser client, including with a browser User-Agent.
  const { code, out } = await run({
    claims: [claim({ href: `${BASE}/link-botblocked?q=${encodeURIComponent('is:public author:someone')}` })],
  });
  check('T18b a 403 warns rather than failing', code === 0, `code=${code}\n${out}`);
  check('T18b says unverifiable, not broken', out.includes('not proven broken'), out);
}

{
  const { code, out } = await run({
    claims: [claim({ href: `${BASE}/link-server-error?q=${encodeURIComponent('is:public author:someone')}` })],
  });
  check('T18c a 503 still fails', code === 1, `code=${code}`);
  check('T18c reports the status', out.includes('503'), out);
}

{
  // An API 5xx must not read as "your claim is false". A proxy between CI and the API, or an
  // upstream blip, would otherwise fail every claim at once.
  const q = 'is:public author:broken-api';
  const { code, out } = await run({
    claims: [
      claim({ query: q, href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` }),
      claim({ id: 'healthy' }),
    ],
  });
  check('T18d an API 5xx warns rather than failing the claim', code === 0, `code=${code}\n${out}`);
  check('T18d says it came from the API', out.includes('from the API'), out);
  check('T18d and the healthy claim still resolves', out.includes('live 512'), out);
}

// --- the config cannot contradict itself -------------------------------------------------------

{
  const { code, out } = await run({ claims: [claim(), claim()] });
  check('T19 duplicate id fails', code === 1, `code=${code}`);
  check('T19 names the problem', out.includes('duplicate claim id'), out);
}

{
  const { code, out } = await run({
    claims: [claim({ id: 'a', floor: 500 }), claim({ id: 'b', floor: 400, display: '400+' })],
  });
  check('T20 same query with different floors fails', code === 1, `code=${code}`);
  check('T20 says one of them is wrong', out.includes('different floor'), out);
}

{
  const { code, out } = await run({
    claims: [
      // Both displays read as 300, which each claim's own floor supports — so this exercises the
      // duplicate-display rule rather than tripping the display-vs-floor rule first.
      claim({ id: 'a', floor: 500, display: '300+' }),
      claim({ id: 'b', floor: 300, display: '300+', query: 'repo:acme/docs is:pr', href: `${BASE}/link-ok?q=${encodeURIComponent('repo:acme/docs is:pr')}` }),
    ],
  });
  check('T21 same display with different floors fails', code === 1, `code=${code}`);
  check('T21 explains the reader’s assumption', out.includes('same display'), out);
}

// --- schema -----------------------------------------------------------------------------------

{
  const { code, out } = await run({ claims: [claim({ resolver: 'magic' })] });
  check('T22 unknown resolver fails', code === 1, `code=${code}`);
  check('T22 lists the resolvers it has', out.includes('search-count'), out);
}

// --- the display is the published figure, so it is checked too --------------------------------

{
  // The headline hole: `display` is what a reader sees and nothing compared it to anything, so a
  // claim overstating by an order of magnitude passed green.
  const { code, out } = await run({ claims: [claim({ floor: 50, display: '500+' })] });
  check('T50 display promising more than the floor fails', code === 1, `code=${code}\n${out}`);
  check('T50 prints both numbers', out.includes('reads as 500') && out.includes('floor asserted is 50'), out);
}

{
  // A display BELOW the floor is fine and common — publishing conservatively is the whole posture.
  const { code, out } = await run({ claims: [claim({ floor: 500, display: '100+' })] });
  check('T51 display below the floor is allowed', code === 0, `code=${code}\n${out}`);
}

{
  // `tracks` publishes an exact figure, so display and value have to be the same number.
  const { code, out } = await run({
    claims: [claim({ id: 'tracked', mode: 'tracks', value: 250, display: '300', floor: undefined,
      query: 'is:public author:tracked', href: `${BASE}/link-ok?q=${encodeURIComponent('is:public author:tracked')}` })],
  });
  check('T52 tracks display disagreeing with value fails', code === 1, `code=${code}\n${out}`);
}

{
  // Unparseable displays are left alone deliberately: a false accusation here is worse than the gap.
  const { code, out } = await run({ claims: [claim({ floor: 500, display: 'most of them' })] });
  check('T53 a non-numeric display is not second-guessed', code === 0, `code=${code}\n${out}`);
}

{
  // Suffixes and separators, because a real claims file writes "10k" and "1.5M".
  const { code, out } = await run({ claims: [claim({ floor: 500, display: '10k' })] });
  check('T54 a k-suffixed display over the floor fails', code === 1, `code=${code}\n${out}`);
  check('T54 expands the suffix', out.includes('reads as 10000'), out);
}

// --- the link has to point at the query, not merely carry one ---------------------------------

{
  const q = 'is:public author:someone';
  const href = `${BASE}/link-ok?q=${encodeURIComponent(q)}&q=${encodeURIComponent('is:public author:other')}`;
  const { code, out } = await run({ claims: [claim({ href })] });
  check('T55 a repeated q= fails', code === 1, `code=${code}\n${out}`);
  check('T55 says which parser wins is undecidable', out.includes('more than one q='), out);
}

{
  // type= chooses the index. A PR count linked with type=repositories sends the reader to a much
  // smaller number under the same words, through a parameter the q comparison never reads.
  const q = 'is:public author:someone is:pr';
  const { code, out } = await run({
    claims: [claim({
      query: q,
      floor: 1,
      display: '1+',
      href: `https://github.com/search?q=${encodeURIComponent(q)}&type=repositories`,
    })],
  });
  check('T56 type= disagreeing with the query fails', code === 1, `code=${code}\n${out}`);
  check('T56 names the index', out.includes('different index'), out);
}

// --- an answer is not the same thing as a failure to ask --------------------------------------

{
  // 403 from an IP allow list or SSO is an ANSWER: the scope could not be established, so the
  // figure must not publish. Classifying every 403 as throttling downgraded this to a WARN.
  const q = 'repo:acme/walled is:pr';
  const { code, out } = await run({ claims: [claim({ query: q, floor: 1, display: '1+', href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })] });
  check('T57 a non-throttling 403 on a repo scope FAILS', code === 1, `code=${code}\n${out}`);
  check('T57 does not call it rate limiting', !out.includes('rate limited'), out);
}

{
  // Being throttled is not an answer. star-sum used to count a throttled repository as zero and then
  // compare the deflated total against the floor — printing CLAIM IS NOW FALSE for a true claim, on
  // the daily schedule this tool's own README recommends.
  const q = 'is:public author:throttled-repo';
  const { code, out } = await run({
    claims: [claim({ id: 'stars', resolver: 'star-sum', query: q, floor: 100, display: '100+',
      href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T58 a throttled repository does not make star-sum print CLAIM IS NOW FALSE',
    !out.includes('CLAIM IS NOW FALSE'), out);
  check('T58 reports it as unresolved instead', out.includes('WARN') && out.includes('a partial sum is not a total'), out);
  check('T58 the run still fails on coverage rather than on the claim', code === 1, `code=${code}`);
}

{
  // A response shape with no total_count: every comparison in checkValue is relational, and those
  // answer false in both directions for undefined — which used to route to PASS.
  const q = 'is:public author:shapeless';
  const { code, out } = await run({ claims: [claim({ query: q, floor: 1, display: '1+', href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })] });
  check('T59 a resolver returning a non-number fails rather than passing', code === 1, `code=${code}\n${out}`);
  check('T59 says nothing was measured', out.includes('rather than a number'), out);
}

{
  const { code, out } = await run({
    claims: [{ id: 'x', display: '1+', floor: 1, resolver: 'http-json', url: `${BASE}/downloads-5xx`,
      pointer: '/downloads', href: `${BASE}/link-ok?q=x` }],
  });
  check('T60 an http-json endpoint returning 5xx warns rather than failing the claim',
    out.includes('upstream failure'), out);
  check('T60 the claim itself is not called false', !out.includes('CLAIM IS NOW FALSE'), out);
  check('T60 the run fails on coverage, not on the figure', code === 1, `code=${code}`);
}

{
  // A JSON pointer into the prototype chain resolves to a number on an object that has no such
  // field — and a number is all the caller checked for.
  const { code, out } = await run({
    claims: [{ id: 'proto', display: '1+', floor: 1, resolver: 'http-json', url: `${BASE}/downloads`,
      pointer: '/constructor/length', href: `${BASE}/link-ok?q=x` }],
  });
  check('T61 a pointer into the prototype chain does not resolve', code === 1, `code=${code}\n${out}`);
  check('T61 reports it as not a number', out.includes('did not resolve to a number'), out);
}

// --- the resolvers that iterate results -------------------------------------------------------

{
  const q = 'is:public author:multi';
  const { code, out } = await run({
    claims: [claim({ id: 'repos', resolver: 'distinct-repos', query: q, floor: 2, display: '2+',
      href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T62 distinct-repos counts distinct repositories', code === 0, `code=${code}\n${out}`);
  check('T62 reports the distinct count', out.includes('live 2'), out);
}

{
  const q = 'is:public author:multi';
  const { code, out } = await run({
    claims: [claim({ id: 'stars', resolver: 'star-sum', query: q, floor: 150, display: '150+',
      href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T63 star-sum sums the stars of the distinct repositories', code === 0, `code=${code}\n${out}`);
  check('T63 reports the sum', out.includes('live 150'), out);
}

{
  // The downward-rounding property, asserted rather than merely documented: a repository that is
  // definitely gone contributes zero, the total is conservative, and the run says so.
  const q = 'is:public author:partly-unreadable';
  const { code, out } = await run({
    claims: [claim({ id: 'stars', resolver: 'star-sum', query: q, floor: 100, display: '100+',
      href: `${BASE}/link-ok?q=${encodeURIComponent(q)}` })],
  });
  check('T64 an unreadable repository is counted as zero rather than aborting', code === 0, `code=${code}\n${out}`);
  check('T64 warns that it rounded down', out.includes('counted as 0'), out);
  check('T64 the total is the readable repository alone', out.includes('live 120'), out);
}

// --- a malformed entry is reported, and does not silence the rest -----------------------------

{
  const { code, out } = await run({ claims: [null, claim()] });
  check('T65 a null claim entry is reported rather than crashing', code === 1, `code=${code}\n${out}`);
  check('T65 no raw stack trace', !out.includes('at validate') && !out.includes('TypeError'), out);
  check('T65 the following claim is still checked', out.includes('live 512'), out);
}

{
  const { code, out } = await run({ claims: [claim({ floor: undefined })] });
  check('T23 mode floor without a floor fails', code === 1, `code=${code}`);
  check('T23 says what is missing', out.includes('requires a numeric floor'), out);
}

{
  const { code, out } = await run({ claims: [claim({ display: undefined })] });
  check('T24 a claim with no display fails', code === 1, `code=${code}`);
  check('T24 says there is nothing a reader sees', out.includes('nothing a reader sees'), out);
}

// --- a resolver that is not GitHub ------------------------------------------------------------

{
  const { code, out } = await run({
    claims: [
      {
        id: 'downloads',
        display: '9,000+',
        floor: 9000,
        resolver: 'http-json',
        url: `${BASE}/downloads`,
        pointer: '/downloads',
        href: `${BASE}/link-ok?q=x`,
      },
    ],
  });
  check('T25 http-json resolves a number from an endpoint', code === 0, `code=${code}\n${out}`);
  check('T25 reports it', out.includes('live 9100'), out);
}

{
  // Viewer-parity by construction: the fetch carries no credentials, so an endpoint that needs them
  // cannot be used to publish a figure only the author can see.
  const { code, out } = await run(
    {
      claims: [
        { id: 'gated', display: '1+', floor: 1, resolver: 'http-json', url: `${BASE}/needs-auth`,
          pointer: '/downloads', href: `${BASE}/link-ok?q=x` },
      ],
    },
    { env: { GITHUB_TOKEN: 'secret-token' } }
  );
  check('T26 an endpoint requiring auth fails even with a token present', code === 1, `code=${code}\n${out}`);
  check('T26 says it was anonymous', out.includes('anonymous'), out);
}

{
  const { code, out } = await run({
    claims: [
      { id: 'bad-pointer', display: '1+', floor: 1, resolver: 'http-json', url: `${BASE}/downloads`,
        pointer: '/nope', href: `${BASE}/link-ok?q=x` },
    ],
  });
  check('T27 a pointer that misses fails', code === 1, `code=${code}`);
  check('T27 says what it got', out.includes('did not resolve to a number'), out);
}

// --- floors only move up ----------------------------------------------------------------------

{
  const repo = mkdtempSync(join(tmpdir(), 'viewer-parity-git-'));
  mkdirSync(join(repo, '.github'), { recursive: true });
  const rel = join('.github', 'claims.json');
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, rel), JSON.stringify({ claims: [claim({ floor: 500 })] }, null, 2));
  git('add', '-A');
  git('commit', '-qm', 'base');

  // Now lower the floor, as a PR would.
  writeFileSync(join(repo, rel), JSON.stringify({ claims: [claim({ floor: 100, display: '100+' })] }, null, 2));

  const runIn = (extraEnv = {}) =>
    runRaw([MAIN, `--claims=${rel}`, '--base-ref=main'], { cwd: repo, env: extraEnv });

  const lowered = await runIn();
  check('T28 lowering a floor fails', lowered.code === 1, `code=${lowered.code}\n${lowered.out}`);
  check('T28 says a failing claim is a fact about the world', lowered.out.includes('fact about the world'), lowered.out);

  // The escape hatch: a figure that genuinely fell, with a stated reason.
  writeFileSync(
    join(repo, rel),
    JSON.stringify(
      { claims: [claim({ floor: 100, display: '100+', allowLowering: 'upstream repo went private' })] },
      null,
      2
    )
  );
  const excused = await runIn();
  check('T29 allowLowering downgrades it to a warning', excused.code === 0, `code=${excused.code}\n${excused.out}`);
  check('T29 records the stated reason', excused.out.includes('went private'), excused.out);

  // Raising a floor is always fine.
  writeFileSync(join(repo, rel), JSON.stringify({ claims: [claim({ floor: 510, display: '510+' })] }, null, 2));
  const raised = await runIn();
  check('T30 raising a floor passes', raised.code === 0, `code=${raised.code}\n${raised.out}`);

  /**
   * THREE QUIETER WAYS TO LOWER A FLOOR THAN LOWERING IT.
   *
   * Each of these exited 0 while the number a reader had been shown stopped being asserted.
   * Deletion is the one that matters most — it is the delete-the-failing-test move, and it is
   * strictly easier than editing the figure.
   */
  writeFileSync(
    join(repo, rel),
    JSON.stringify(
      { claims: [claim({ id: 'other', floor: 10, display: '10+', query: 'repo:acme/docs is:pr',
        href: `${BASE}/acme/docs/pulls?q=${encodeURIComponent('is:pr')}` })] },
      null,
      2
    )
  );
  const deleted = await runIn();
  check('T71 deleting a published claim fails', deleted.code === 1, `code=${deleted.code}\n${deleted.out}`);
  check('T71 calls it a floor lowered to zero', deleted.out.includes('lowered to zero'), deleted.out);

  writeFileSync(join(repo, rel), JSON.stringify({ claims: [claim({ id: 'renamed', floor: 100, display: '100+' })] }, null, 2));
  const renamed = await runIn();
  check('T72 renaming the id does not escape the ratchet', renamed.code === 1, `code=${renamed.code}\n${renamed.out}`);
  check('T72 pairs on what the claim measures', renamed.out.includes('floor LOWERED'), renamed.out);

  writeFileSync(
    join(repo, rel),
    JSON.stringify({ claims: [claim({ mode: 'tracks', value: 512, display: '512', floor: undefined })] }, null, 2)
  );
  const demoted = await runIn();
  check('T73 demoting a floor to tracks fails', demoted.code === 1, `code=${demoted.code}\n${demoted.out}`);
  check('T73 says the lower bound was withdrawn', demoted.out.includes('lower bound was withdrawn'), demoted.out);

  rmSync(repo, { recursive: true, force: true });
}

{
  const made = [];
  const rel = join('.github', 'claims.json');
  const href = (q) => `${BASE}/link-ok?q=${encodeURIComponent(q)}`;
  const asking = (query, over = {}) => claim({ query, href: href(query), ...over });
  const other = asking('repo:acme/docs is:pr', { id: 'other', floor: 10 });
  const write = (repo, path, claims) =>
    writeFileSync(join(repo, path), JSON.stringify({ claims }, null, 2));

  /** A repository on branch `pr`, whose `main` holds `claims` (or no claims file at all). */
  const makeRepo = (claims) => {
    const repo = mkdtempSync(join(tmpdir(), 'viewer-parity-git-'));
    made.push(repo);
    mkdirSync(join(repo, '.github'), { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    writeFileSync(join(repo, 'README'), 'base\n');
    if (claims) write(repo, rel, claims);
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-q', '-b', 'pr');
    return { repo, git };
  };
  const runIn = (repo, { path = rel, ref = 'main', cwd = repo } = {}) =>
    runRaw([MAIN, `--claims=${path}`, `--base-ref=${ref}`], { cwd });
  const against = async (repo, claims) => {
    write(repo, rel, claims);
    return runIn(repo);
  };

  // A. The same id and floor over a different measurement is a different promise.
  {
    const scoped = asking('repo:acme/website is:pr', { id: 'scoped', floor: 50 });
    const negated = asking('is:public author:someone NOT label:x', { id: 'negated' });
    const { repo } = makeRepo([claim(), scoped]);
    const big = 'is:public author:someone label:big';

    const changed = await against(repo, [asking(big), scoped]);
    check('T74 changing the query fails', changed.code === 1, `code=${changed.code}\n${changed.out}`);
    check('T74 says the measurement changed', changed.out.includes('measurement changed'), changed.out);

    const reasoned = await against(repo, [asking(big, { allowLowering: 'narrowed on purpose' }), scoped]);
    check('T75 a new reason downgrades it to a warning', reasoned.code === 0, `code=${reasoned.code}\n${reasoned.out}`);
    check('T75 records the reason', reasoned.out.includes('narrowed on purpose'), reasoned.out);

    const rewritten = 'is:pr repo:acme/website is:public';
    const same = await against(repo, [claim(), asking(rewritten, { id: 'scoped', floor: 50 })]);
    check('T76 adding is:public and reordering a simple query pass',
      same.code === 0 && !same.out.includes('floors-only-rise'), `code=${same.code}\n${same.out}`);

    const renamed = await against(repo, [claim(), asking(rewritten, { id: 'renamed', floor: 40 })]);
    check('T77 a rename plus reorder still pairs', renamed.code === 1 && renamed.out.includes('floor LOWERED'),
      `code=${renamed.code}\n${renamed.out}`);

    const boolean = makeRepo([negated]);
    const moved = await against(boolean.repo, [asking('is:public NOT label:x author:someone', { id: 'negated' })]);
    check('T78 reordering a query containing NOT fails', moved.code === 1 && moved.out.includes('measurement changed'),
      `code=${moved.code}\n${moved.out}`);
  }

  // B. A base that cannot be read must not read as "nothing changed".
  {
    const lowered = [claim({ floor: 100 })];
    const { repo } = makeRepo([claim()]);
    write(repo, rel, lowered);

    const noRef = await runIn(repo, { ref: 'no-such-branch' });
    check('T79 an unresolvable base ref fails', noRef.code === 1, `code=${noRef.code}\n${noRef.out}`);
    check('T79 says to fetch the history', noRef.out.includes('fetch-depth: 0'), noRef.out);

    const absolute = await runIn(repo, { path: join(repo, rel) });
    check('T80 an absolute claims path is still compared', absolute.code === 1 && absolute.out.includes('floor LOWERED'),
      `code=${absolute.code}\n${absolute.out}`);
    const nested = await runIn(repo, { path: 'claims.json', cwd: join(repo, '.github') });
    check('T81 a run from a subdirectory is still compared', nested.code === 1 && nested.out.includes('floor LOWERED'),
      `code=${nested.code}\n${nested.out}`);

    for (const [name, commit] of [['T82 a committed move', true], ['T83 a staged move', false]]) {
      const r = makeRepo([claim()]);
      r.git('mv', rel, 'moved.json');
      write(r.repo, 'moved.json', lowered);
      r.git('add', '-A');
      if (commit) r.git('commit', '-qm', 'move');
      const res = await runIn(r.repo, { path: 'moved.json' });
      check(`${name} does not hide a lowered floor`, res.code === 1 && res.out.includes('floor LOWERED'),
        `code=${res.code}\n${res.out}`);
    }

    const fresh = makeRepo(null);
    const adopted = await against(fresh.repo, [claim()]);
    check('T84 first adoption does not fail', adopted.code === 0, `code=${adopted.code}\n${adopted.out}`);
    check('T84 says there is nothing to compare', adopted.out.includes('nothing to compare'), adopted.out);

    const linked = makeRepo([claim()]);
    write(linked.repo, 'new.json', lowered);
    rmSync(join(linked.repo, rel));
    symlinkSync(join('..', 'new.json'), join(linked.repo, rel));
    linked.git('add', '-A');
    const viaLink = await runIn(linked.repo);
    check('T88 a symlink in place of the claims file is still compared',
      viaLink.code === 1 && viaLink.out.includes('floor LOWERED'), `code=${viaLink.code}\n${viaLink.out}`);
  }

  // C and D. A reason excuses only the change that brings it, and deletion comes after withdrawal.
  {
    const old = { allowLowering: 'an earlier drop' };
    const { repo } = makeRepo([claim(old), other]);

    const reused = await against(repo, [claim({ floor: 100, ...old }), other]);
    check('T85 a reason already at base does not excuse a new drop', reused.code === 1, `code=${reused.code}\n${reused.out}`);
    check('T85 says the change needs its own', reused.out.includes('needs its own'), reused.out);

    const deleted = await against(repo, [other]);
    check('T86 an old reason does not excuse deletion', deleted.code === 1, `code=${deleted.code}\n${deleted.out}`);
    check('T86 says how to withdraw', deleted.out.includes('set floor 0'), deleted.out);

    const withdrawn = makeRepo([claim({ floor: 0, display: 'withdrawn', ...old }), other]);
    const gone = await against(withdrawn.repo, [other]);
    check('T87 a withdrawn floor-0 entry can be deleted', gone.code === 0, `code=${gone.code}\n${gone.out}`);
    check('T87 records the removal', gone.out.includes('claim removed'), gone.out);
  }

  // The demotion failure names a way to "tracks". A reason does not excuse the demotion itself, and
  // every step of the route it names has to pass.
  {
    const tracks = claim({ mode: 'tracks', value: 512, display: '512', floor: undefined });
    const reason = { allowLowering: 'the figure stopped being monotonic' };
    const other = claim({ id: 'other', floor: 10, display: '10+', query: 'repo:acme/docs is:pr',
      href: `${BASE}/acme/docs/pulls?q=${encodeURIComponent('is:pr')}` });
    const zero = claim({ floor: 0, display: 'withdrawn', ...reason });

    const excused = await against(makeRepo([claim(), other]).repo, [{ ...tracks, ...reason }, other]);
    check('T95 a reason does not excuse demotion', excused.code === 1, `code=${excused.code}\n${excused.out}`);
    check('T95 the failure says so', excused.out.includes('allowLowering does not excuse this'), excused.out);

    const zeroed = await against(makeRepo([claim(), other]).repo, [zero, other]);
    check('T96 the floor can be set to 0 with a reason', zeroed.code === 0, `code=${zeroed.code}\n${zeroed.out}`);
    const removed = await against(makeRepo([zero, other]).repo, [other]);
    check('T96 then the claim can be deleted', removed.code === 0, `code=${removed.code}\n${removed.out}`);
    const back = await against(makeRepo([other]).repo, [tracks, other]);
    check('T96 then added back as tracks', back.code === 0, `code=${back.code}\n${back.out}`);
  }

  // E. A second file, added while the first stays, is compared with it.
  {
    const added = async (claims, base = [claim()]) => {
      const r = makeRepo(base);
      write(r.repo, 'second.json', claims);
      return runIn(r.repo, { path: 'second.json' });
    };

    const lower = await added([claim({ floor: 100 })]);
    check('T89 a new file beside the old cannot lower a floor', lower.code === 1 && lower.out.includes('floor LOWERED'),
      `code=${lower.code}\n${lower.out}`);
    check('T89 names the file it compared with', lower.out.includes(`compared with ${rel.replaceAll('\\', '/')}`), lower.out);

    const demoted = await added([claim({ mode: 'tracks', value: 512, display: '512', floor: undefined })]);
    check('T90 a new file cannot demote a floor', demoted.code === 1 && demoted.out.includes('lower bound was withdrawn'),
      `code=${demoted.code}\n${demoted.out}`);

    const reasoned = await added([claim({ floor: 100, allowLowering: 'the figure fell' })]);
    check('T91 a new reason downgrades it', reasoned.code === 0, `code=${reasoned.code}\n${reasoned.out}`);

    const unrelated = await added([other]);
    check('T92 an unrelated second file passes', unrelated.code === 0, `code=${unrelated.code}\n${unrelated.out}`);
    check('T92 lists what it does not carry', unrelated.out.includes('are not in second.json (merged)'), unrelated.out);

    const r = makeRepo([other]);
    r.git('checkout', '-q', 'main');
    write(r.repo, 'first.json', [claim()]);
    r.git('add', '-A');
    r.git('commit', '-qm', 'two files');
    r.git('checkout', '-q', '-B', 'pr');
    write(r.repo, 'second.json', [claim({ floor: 100 })]);
    const both = await runIn(r.repo, { path: 'second.json' });
    check('T93 every claims file at base is compared', both.code === 1 && both.out.includes('compared with first.json'),
      `code=${both.code}\n${both.out}`);
  }

  // F. A claim dropped while the file moves is still a deletion.
  {
    const r = makeRepo([claim(), other]);
    r.git('mv', rel, 'moved.json');
    write(r.repo, 'moved.json', [claim()]);
    r.git('add', '-A');
    const res = await runIn(r.repo, { path: 'moved.json' });
    check('T94 a move does not hide a deleted claim', res.code === 1 && res.out.includes('is gone from this file'),
      `code=${res.code}\n${res.out}`);
  }

  for (const repo of made) rmSync(repo, { recursive: true, force: true });
}

// --- the WARN doctrine has a closing rule -----------------------------------------------------

{
  const { code, out } = await run({
    claims: [
      { id: 'unresolvable', display: '1+', floor: 1, resolver: 'http-json',
        url: `${BASE}/link-throttled`, pointer: '/x', href: `${BASE}/link-ok?q=x` },
    ],
  });
  check('T31 a run that resolved nothing fails', code === 1, `code=${code}\n${out}`);
  check('T31 says green would mean only that it ran', out.includes('verified nothing'), out);
}

{
  const { code } = await run(
    {
      claims: [
        { id: 'unresolvable', display: '1+', floor: 1, resolver: 'http-json',
          url: `${BASE}/link-throttled`, pointer: '/x', href: `${BASE}/link-ok?q=x` },
      ],
    },
    { env: { 'INPUT_FAIL-ON-UNVERIFIED': 'false' } }
  );
  check('T32 fail-on-unverified=false opts out', code === 0);
}

// --- CI plumbing -------------------------------------------------------------------------------

{
  const outFile = join(work, 'gh-output');
  writeFileSync(outFile, '');
  await run({ claims: [claim()] }, { env: { GITHUB_OUTPUT: outFile } });
  const written = readFileSync(outFile, 'utf8');
  check('T33 declared outputs are actually written', /passed=\d+/.test(written) && /failed=\d+/.test(written), written);
}

{
  const sumFile = join(work, 'gh-summary');
  writeFileSync(sumFile, '');
  await run({ claims: [claim({ floor: 900, display: '900+' })] }, { env: { GITHUB_STEP_SUMMARY: sumFile } });
  const written = readFileSync(sumFile, 'utf8');
  check('T34 the job summary records the failure', written.includes('viewer-parity') && written.includes('FAIL'), written);
}

{
  const { out } = await run(
    { claims: [claim({ floor: 900, display: '900+' })] },
    { env: { GITHUB_ACTIONS: 'true' } }
  );
  check('T35 an annotation is emitted', out.includes('::error '), out);
  check('T35 the annotation is anchored to a line in the claims file', /::error file=[^,]+,line=\d+/.test(out), out);
}

{
  const { out, code } = await run({ claims: [claim()] }, { args: ['--json'] });
  let parsed = null;
  try { parsed = JSON.parse(out); } catch {}
  check('T36 --json emits parseable JSON', parsed !== null, out.slice(0, 300));
  check('T36 with counts', parsed && typeof parsed.pass === 'number' && typeof parsed.fail === 'number');
  check('T36 and exits 0 on a clean config', code === 0);
}

// --- bad inputs --------------------------------------------------------------------------------

{
  const { code, out } = await runRaw([MAIN, '--claims=/nonexistent/claims.json']);
  check('T37 a missing claims file exits 1', code === 1, `code=${code}`);
  check('T37 names the path', out.includes('/nonexistent/claims.json'), out);
}

{
  const path = join(work, 'broken.json');
  writeFileSync(path, '{ "claims": [ ');
  const { code, out } = await runRaw([MAIN, `--claims=${path}`]);
  check('T38 invalid JSON exits 1', code === 1, `code=${code}`);
  check('T38 says it is not valid JSON', out.includes('not valid JSON'), out);
}

{
  const { code, out } = await run({ claims: [] });
  check('T39 an empty claims array exits 1', code === 1, `code=${code}`);
  check('T39 says so', out.includes('no claims'), out);
}

// ---------------------------------------------------------------------------------------------

server.close();
rmSync(work, { recursive: true, force: true });

console.log(`\n${pass} checks passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
