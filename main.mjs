/**
 * viewer-parity — check every published figure and link from the reader's seat.
 *
 * A figure derived from a permissioned source answers differently depending on who is asking, and
 * the publisher is structurally the last person to find out, because the publisher is always signed
 * in. That is the defect this checks for. Everything network-facing here runs unauthenticated by
 * default, and no published query may be one whose answer depends on the caller's session.
 *
 * Zero dependencies, single file, no build step. Runs on the Node the Actions runner ships.
 */

import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname } from 'node:path';

// Overridable so the test suite can drive every branch — including the private-repository and
// rate-limit paths — against a local server, offline and deterministically. A guard whose failure
// paths can only be exercised against live third-party APIs is a guard whose failure paths do not
// get exercised.
const API = process.env.VIEWER_PARITY_API || 'https://api.github.com';
const UA = 'viewer-parity';

// ---------------------------------------------------------------------------------------------
// Inputs. Reimplemented rather than pulling @actions/core, so this file has no dependency tree.
// ---------------------------------------------------------------------------------------------

const input = (name, fallback = '') =>
  (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim() || fallback;

const boolInput = (name, fallback) => {
  const v = input(name);
  if (!v) return fallback;
  if (['true', 'True', 'TRUE'].includes(v)) return true;
  if (['false', 'False', 'FALSE'].includes(v)) return false;
  throw new Error(`input ${name} must be true or false, got ${JSON.stringify(v)}`);
};

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const argValue = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const CLAIMS_PATH = argValue('claims', input('claims', '.github/published-claims.json'));
const BASE_REF = argValue('base-ref', input('base-ref', process.env.GITHUB_BASE_REF || ''));
const TOKEN = input('token', process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '');
const FAIL_ON_UNVERIFIED = boolInput('fail-on-unverified', true);
const JSON_OUT = flag('json');

// ---------------------------------------------------------------------------------------------
// Results. Three levels, and the WARN level exists for exactly one reason: being unable to ask a
// question is not an answer to it. A guard that reports FAIL because it was rate limited is a guard
// people learn to skip.
// ---------------------------------------------------------------------------------------------

/** @type {{level:'pass'|'warn'|'fail', id:string, check:string, message:string, line?:number}[]} */
const results = [];
const record = (level, id, check, message, line) =>
  results.push({ level, id, check, message, line });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------------------------

/**
 * The GitHub API, with the token. Used only for rate limits and for resolving repository
 * visibility — never as the authority on what a reader sees.
 *
 * Search allows ~30 requests/minute authenticated and ~10 anonymous, which is easy to trip when a
 * run happens twice in quick succession. Honour the reset headers, cap every wait so a bad header
 * cannot hang a job, and surface exhaustion as an unresolved check rather than a failure.
 */
async function api(path, params, attempt = 0) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  const res = await fetch(url, { headers });

  /**
   * 403 IS NOT SYNONYMOUS WITH RATE LIMITED, AND TREATING IT AS IF IT WERE IS A FALSE PASS.
   *
   * GitHub returns 403 from `GET /repos/{owner}/{repo}` for an organisation IP allow list, for SAML
   * SSO enforcement, and for access-blocked repositories. None of those is throttling and none of
   * them clears on retry. Classifying every 403 as rate limiting sent all of them down the
   * `unresolved` path, where `checkViewerInvariance` downgrades to WARN — so a `repo:` scope whose
   * visibility could not be established published its figure and exited 0. That is the precise false
   * pass the resolve-don't-pattern-match rule exists to prevent, reintroduced one layer down.
   *
   * So a 403 counts as throttling only when the response says so. Anything else is an answer, and
   * answers are not retried.
   */
  const rateLimited =
    res.status === 429 ||
    (res.status === 403 &&
      (res.headers.get('x-ratelimit-remaining') === '0' ||
        res.headers.has('retry-after') ||
        /rate limit|secondary rate/i.test(await res.clone().text().catch(() => ''))));

  if (rateLimited) {
    if (attempt >= 3) {
      const err = new Error(`rate limited (${res.status}) after ${attempt} retries`);
      err.unresolved = true;
      throw err;
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    // `>= 0`, not `> 0`. A host answering `retry-after: 0` is saying "immediately", and rejecting
    // that as unset fell through to exponential backoff — thirty seconds of sleeping in this
    // repository's own test suite, which is how the bug was found.
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter >= 0
        ? retryAfter * 1000
        : Number.isFinite(reset) && reset > 0
          ? Math.max(1000, reset * 1000 - Date.now())
          : 2000 * 2 ** attempt;
    await sleep(Math.min(waitMs, 60_000));
    return api(path, params, attempt + 1);
  }

  /**
   * A 5xx from the API is the checker failing to ask, not an answer about the claim — the same
   * category as being rate-limited, and it gets the same treatment after a couple of retries.
   *
   * Note the asymmetry with the link sweep, which DOES fail on 5xx: there the response is what the
   * reader gets, so a 503 means a reader who checks lands on nothing. Here it means only that this
   * process could not reach a third party. Getting this wrong turns an upstream blip, or a proxy
   * between CI and the API, into "your published claim is false".
   */
  if (res.status >= 500) {
    if (attempt < 2) {
      await sleep(1000 * 2 ** attempt);
      return api(path, params, attempt + 1);
    }
    const err = new Error(`${res.status} ${res.statusText} from the API for ${url.pathname}`);
    err.unresolved = true;
    throw err;
  }

  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url.pathname}`);
  return res.json();
}

/**
 * Fetch as a reader: no Authorization header, ever.
 *
 * This is the product, not an implementation detail. Signed in, a link to a private resource
 * returns 200 and a link that is broken for the public stays invisible — which is why the common
 * advice to hand a link checker a token to dodge rate limits quietly defeats the check.
 *
 * A 429 is returned as the sentinel `RATE_LIMITED` rather than a status code, because a FAIL here
 * means "a reader who checks lands on nothing" and being throttled establishes nothing about where
 * the reader lands.
 */

/**
 * A transport error is two different things wearing one exception.
 *
 * "This host does not exist" and "this connection timed out from a CI runner" arrive as the same
 * shape of thrown error, and the file's own doctrine separates them: the first is an answer about
 * where a reader lands, the second is this process failing to ask. Reporting both as "does not
 * resolve signed out" makes a link checker cry wolf on a flaky network, which is how a guard trains
 * people to skip it.
 *
 * Errors naming a destination that is not there stay failures. Transient ones become unverifiable.
 */
const TRANSIENT_TRANSPORT = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|EPIPE|socket hang up|aborted|network|fetch failed/i;
const DEFINITE_TRANSPORT = /ENOTFOUND|ECONNREFUSED|CERT_|ERR_TLS|ERR_SSL|self[- ]signed/i;

function classifyTransportError(err) {
  const message = `${err?.message ?? err} ${err?.cause?.message ?? ''} ${err?.cause?.code ?? ''}`;
  if (DEFINITE_TRANSPORT.test(message)) return { status: `ERR ${err.message}` };
  if (TRANSIENT_TRANSPORT.test(message)) return { status: 'UNREACHABLE', detail: err.message };
  return { status: `ERR ${err.message}` };
}

async function fetchPublic(url, attempt = 0) {
  try {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA } });
    if (res.status === 429) {
      if (attempt >= 2) return { status: 'RATE_LIMITED' };
      const retryAfter = Number(res.headers.get('retry-after'));
      // `>= 0` for the same reason as the API path: `retry-after: 0` means immediately.
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 3000 * 2 ** attempt;
      await sleep(Math.min(waitMs, 60_000));
      return fetchPublic(url, attempt + 1);
    }
    return { status: res.status, res };
  } catch (err) {
    return classifyTransportError(err);
  }
}

// Memoized. Published hrefs collapse to fewer distinct URLs than there are claims, and several
// claims share a search. Without this a run spends its rate-limit budget re-fetching pages it
// already has, then reports its own throttling as broken links.
const memo = (fn) => {
  const cache = new Map();
  return (key, ...rest) => {
    if (!cache.has(key)) cache.set(key, fn(key, ...rest));
    return cache.get(key);
  };
};

const searchCount = memo((q) =>
  api('/search/issues', { q, per_page: '1' }).then((d) => d.total_count)
);

/**
 * Up to ten pages. GitHub's search API refuses to return more than 1000 results regardless of
 * paging, so any resolver built on iterating results is structurally incapable of being correct
 * above that ceiling. Tolerable here only because every such resolver biases DOWNWARD — see
 * `starSum` — so the ceiling can produce a conservative failure and never a false pass.
 */
const searchItems = memo(async (q) => {
  const items = [];
  let truncated = false;
  for (let page = 1; page <= 10; page++) {
    const data = await api('/search/issues', { q, per_page: '100', page: String(page) });
    items.push(...data.items);
    if (items.length >= data.total_count || data.items.length === 0) break;
    if (page === 10 && items.length < data.total_count) truncated = true;
  }
  return { items, truncated };
});

const repoInfo = memo((fullName) => api(`/repos/${fullName}`));
const linkStatus = memo((url) => fetchPublic(url));

const repoOf = (item) => item.repository_url.split('/').slice(-2).join('/');

// ---------------------------------------------------------------------------------------------
// Resolvers. Each must state which way its errors round, and every one of them rounds DOWN.
// A resolver whose errors round up turns a floor assertion into a placebo.
// ---------------------------------------------------------------------------------------------

const RESOLVERS = {
  'search-count': async (claim) => {
    const n = await searchCount(claim.query);
    return { value: n };
  },

  'distinct-repos': async (claim) => {
    const { items, truncated } = await searchItems(claim.query);
    return {
      value: new Set(items.map(repoOf)).size,
      notes: truncated ? ['result set exceeded the 1000-item search ceiling — counted low'] : [],
    };
  },

  'star-sum': async (claim) => {
    const { items, truncated } = await searchItems(claim.query);
    const repos = [...new Set(items.map(repoOf))];
    const notes = truncated
      ? ['result set exceeded the 1000-item search ceiling — counted low']
      : [];
    let total = 0;
    const unresolved = [];
    for (const r of repos) {
      try {
        total += (await repoInfo(r)).stargazers_count ?? 0;
      } catch (err) {
        /**
         * TWO REASONS A REPOSITORY DOES NOT READ, AND ONLY ONE OF THEM IS AN ANSWER.
         *
         * Deleted or gone private (404/410) is a definite answer: the stars are genuinely no longer
         * publicly countable, so contributing zero biases the total DOWN and the assertion stays
         * conservative — a false failure is possible, a false pass is not. That is the case the
         * comment here used to describe.
         *
         * Being rate-limited is not an answer. Counting a throttled read as zero and then comparing
         * the deflated total against the floor produced the loudest string in this file —
         * "CLAIM IS NOW FALSE" — for a claim that is true, on the daily schedule this tool's own
         * README recommends. That is the exact "cries wolf" outcome the WARN tier exists to prevent,
         * asserted in the README two sections above.
         */
        if (err?.unresolved) {
          unresolved.push(r);
        } else {
          notes.push(`could not read stars for ${r} — counted as 0`);
        }
      }
    }
    if (unresolved.length) {
      const err = new Error(
        `could not read ${unresolved.length} of ${repos.length} repositories (${unresolved
          .slice(0, 3)
          .join(', ')}${unresolved.length > 3 ? ', …' : ''}) — a partial sum is not a total`
      );
      err.unresolved = true;
      throw err;
    }
    return { value: total, notes };
  },

  /**
   * Any JSON endpoint, read unauthenticated, with a JSON-pointer path to the number.
   *
   * Present so the abstraction is drawn around the problem rather than around one API. It is also
   * where viewer-parity is enforced by construction instead of by assertion: the fetch carries no
   * credentials, so an endpoint that needs them fails here rather than publishing a number only
   * the author can see.
   */
  'http-json': async (claim) => {
    const { status, res } = await fetchPublic(claim.url);
    if (status === 'RATE_LIMITED') {
      const err = new Error('endpoint rate-limited the anonymous request');
      err.unresolved = true;
      throw err;
    }
    if (status === 'UNREACHABLE') {
      const err = new Error('endpoint unreachable from here — the checker could not ask');
      err.unresolved = true;
      throw err;
    }
    /**
     * A 5xx here is the checker failing to ask, exactly as it is on the GitHub API path — this is an
     * endpoint the tool reads, not a link a reader clicks. The README states that asymmetry
     * explicitly ("a **link** returning 5xx *is* a failure… the **API** returned 5xx" warns) and this
     * branch was the one place the code did not honour it, turning an upstream blip into
     * "your published claim is false".
     */
    if (typeof status === 'number' && status >= 500) {
      const err = new Error(`endpoint returned ${status} — upstream failure, not an answer`);
      err.unresolved = true;
      throw err;
    }
    if (status !== 200) throw new Error(`endpoint returned ${status} to an anonymous request`);
    const body = await res.json();
    const value = jsonPointer(body, claim.pointer);
    if (typeof value !== 'number') {
      throw new Error(`pointer ${claim.pointer} did not resolve to a number (got ${typeof value})`);
    }
    return { value };
  },
};

/**
 * Own properties only. `node[key]` walks the prototype chain, so a pointer such as `/length` or
 * `/constructor/length` resolves to a number on an object that carries no such field — and a number
 * is all the caller checks for. A published figure would then be read off `Object.prototype`.
 */
function jsonPointer(doc, pointer) {
  if (pointer === '' || pointer === '/') return doc;
  let node = doc;
  for (const raw of pointer.replace(/^\//, '').split('/')) {
    if (node == null || (typeof node !== 'object' && typeof node !== 'function')) return undefined;
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!Object.prototype.hasOwnProperty.call(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

// ---------------------------------------------------------------------------------------------
// Check 1 — viewer-dependence. The reason this tool exists.
// ---------------------------------------------------------------------------------------------

/**
 * Split a GitHub search query into qualifier tokens, dropping any that is negated.
 *
 * `NOT is:public` and `-is:public` both mean the opposite of `is:public`, so a naive substring or
 * alternation test reports the query as scoped when it is scoped the wrong way.
 */
function positiveTokens(query) {
  const raw = query.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (t.toUpperCase() === 'NOT') {
      i++; // skip the token it negates
      continue;
    }
    if (t.startsWith('-')) continue;
    out.push(t);
  }
  return out;
}

/**
 * A query is viewer-invariant when its answer cannot depend on the caller's session.
 *
 * Two ways to satisfy it. `is:public` says so directly. Otherwise every `repo:` qualifier must name
 * a repository that is actually public — and that is resolved through the API rather than accepted
 * on sight, because `repo:acme/internal-billing` looks exactly as scoped as `repo:acme/website` and
 * is not. A regex over the query text cannot tell those apart, which makes it a false pass for the
 * most likely first mistake an adopter makes.
 *
 * Asserted on the query's SHAPE rather than by re-deriving the number signed out. Re-deriving only
 * proves the two answers agree today; the shape makes agreement a property of the query, which also
 * catches the claim nobody has written yet. And no vantage point available to a checker is the
 * reader's — a token in CI resolves as the Actions app, which is a third viewer again — so a
 * property of the query is the only thing that can be asserted at all.
 */
async function checkViewerInvariance(claim, line) {
  if (!claim.query) return;
  const tokens = positiveTokens(claim.query);

  if (tokens.some((t) => t === 'is:public')) {
    record('pass', claim.id, 'viewer-invariance', 'query is explicitly scoped to public results', line);
    return;
  }

  const repoTokens = tokens.filter((t) => t.startsWith('repo:')).map((t) => t.slice(5));
  if (repoTokens.length === 0) {
    record(
      'fail',
      claim.id,
      'viewer-invariance',
      'query is viewer-dependent: no is:public and no repo: qualifier, so a signed-out reader ' +
        'can see a smaller number than you do. Add is:public.',
      line
    );
    return;
  }

  for (const full of repoTokens) {
    let info;
    try {
      info = await repoInfo(full);
    } catch (err) {
      if (err.unresolved) {
        record('warn', claim.id, 'viewer-invariance', `could not check ${full}: ${err.message}`, line);
        continue;
      }
      record(
        'fail',
        claim.id,
        'viewer-invariance',
        `repo:${full} could not be read (${err.message}) — a scope you cannot resolve is not a ` +
          'scope you can publish.',
        line
      );
      continue;
    }
    if (info.private) {
      record(
        'fail',
        claim.id,
        'viewer-invariance',
        `repo:${full} is PRIVATE. The query looks scoped and is not: this figure counts results no ` +
          'reader can see. Remove it or add is:public.',
        line
      );
    } else {
      record('pass', claim.id, 'viewer-invariance', `repo:${full} is public`, line);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Check 2 — the link a reader clicks must express the query the number came from.
// ---------------------------------------------------------------------------------------------

/**
 * A column headed "merged" whose link omits the merged filter overstates while contradicting its own
 * label to anyone who clicks. The number can be perfectly true and the proof offered beside it still
 * wrong, which is the failure that makes an honest figure read as invented.
 *
 * `repo:` qualifiers are dropped from both sides before comparison, because a link to a repository's
 * own issues view carries the repository in its path rather than in the query. Derived from the
 * claim rather than hardcoded to any particular repository.
 */
function checkHrefMatchesQuery(claim, line) {
  if (!claim.query || !claim.href) return;
  let url;
  let qs;
  try {
    url = new URL(claim.href);
    qs = url.searchParams.get('q');
  } catch {
    record('fail', claim.id, 'href-query', `href is not a URL: ${claim.href}`, line);
    return;
  }

  /**
   * A repeated `q=` is not a near-miss, it is two different links.
   *
   * `searchParams.get` returns the first; GitHub's own parser has taken the last for years. So the
   * string this check compares and the string the reader's browser sends can differ, and the check
   * would be asserting a correspondence for a query nobody is served.
   */
  if (url.searchParams.getAll('q').length > 1) {
    record(
      'fail',
      claim.id,
      'href-query',
      'href carries more than one q= parameter, so which query a reader actually runs depends on ' +
        'whose parser reads it — this check cannot speak for either',
      line
    );
    return;
  }

  if (!qs) {
    // A path-shaped link cannot express a query. Report rather than skip: an unverifiable link is
    // the thing this check exists to surface.
    record(
      'fail',
      claim.id,
      'href-query',
      'href carries no q= parameter, so a reader cannot recompute the figure from it',
      line
    );
    return;
  }
  /**
   * `repo:` USED TO BE DROPPED FROM BOTH SIDES WITHOUT LOOKING AT THE PATH IT WAS ACCOMMODATING.
   *
   * The accommodation is real: a link to a repository's own pull-request view carries the repository
   * in its PATH (`/owner/name/pulls?q=…`) rather than in the query, so a literal comparison would
   * fail every such link. But dropping the token unconditionally exempted the single qualifier that
   * most determines the answer — so an href naming a DIFFERENT repository than the query counted
   * passed green, and the reader who clicked saw a different number beside the same claim.
   *
   * Now the path is read. A path of the form `/owner/name/...` contributes an implicit
   * `repo:owner/name` to the href side, and `repo:` tokens are compared like every other qualifier.
   * A link whose path scopes to the same repository still passes; one that scopes to another does
   * not.
   */
  // Host-agnostic on purpose: GitHub Enterprise serves the same path shape on another hostname, and
  // a rule that only recognises github.com would silently drop the qualifier there — reintroducing
  // the false pass for exactly the users least able to notice it.
  const implicitRepo = (() => {
    const m = url.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/(?:pulls|issues|commits))?\/?$/);
    if (!m) return null;
    if (['search', 'orgs', 'users', 'settings'].includes(m[1])) return null;
    return `repo:${m[1]}/${m[2]}`;
  })();

  const tokens = (s) => s.split(/\s+/).filter(Boolean);
  const hrefTokens = tokens(qs);
  if (implicitRepo && !hrefTokens.some((t) => t.startsWith('repo:'))) hrefTokens.push(implicitRepo);

  const norm = (list) => [...list].sort().join(' ');
  const normalisedHref = norm(hrefTokens);
  const normalisedQuery = norm(tokens(claim.query));

  if (normalisedHref !== normalisedQuery) {
    record(
      'fail',
      claim.id,
      'href-query',
      `href and query disagree.\n      href:  ${normalisedHref}\n      query: ${normalisedQuery}`,
      line
    );
    return;
  }

  /**
   * `type=` decides which index GitHub searches, and it is not in `q`.
   *
   * A PR count linked with `type=repositories` sends the reader to a much smaller number under the
   * same words — the outcome this check's own preamble describes, reached by a parameter the
   * comparison above never reads.
   */
  if (url.hostname === 'github.com' && url.pathname === '/search') {
    const type = url.searchParams.get('type');
    const wants = hrefTokens.includes('is:pr')
      ? 'pullrequests'
      : hrefTokens.includes('is:issue')
        ? 'issues'
        : null;
    if (wants && type !== wants) {
      record(
        'fail',
        claim.id,
        'href-query',
        `href searches type=${type ?? '(unset)'} while the query is scoped to ${
          wants === 'pullrequests' ? 'pull requests' : 'issues'
        } — a reader following this link sees a different index than the figure came from`,
        line
      );
      return;
    }
  }

  record('pass', claim.id, 'href-query', 'href expresses the same query the figure came from', line);
}

// ---------------------------------------------------------------------------------------------
// Check 3 — the value itself.
// ---------------------------------------------------------------------------------------------

async function checkValue(claim, line) {
  const resolver = RESOLVERS[claim.resolver];
  let live;
  let notes = [];
  try {
    const out = await resolver(claim);
    live = out.value;
    notes = out.notes ?? [];
  } catch (err) {
    record(
      err.unresolved ? 'warn' : 'fail',
      claim.id,
      'value',
      `could not resolve: ${err.message}`,
      line
    );
    return { resolved: false };
  }

  /**
   * EVERY COMPARISON BELOW IS A RELATIONAL OPERATOR, AND THOSE ANSWER `false` IN BOTH DIRECTIONS
   * FOR `undefined` AND `NaN` — WHICH ROUTES TO PASS.
   *
   * `searchCount` returns `d.total_count` without proving it is a number. Any response shape the
   * code does not expect — a GHES instance, an interposing proxy or cache, a partial body, a future
   * API change — therefore produced a green build asserting a claim nobody had measured. A resolver
   * that cannot produce a number has not resolved anything, and this is the one place every
   * resolver's output funnels through.
   */
  if (!Number.isFinite(live)) {
    record(
      'fail',
      claim.id,
      'value',
      `resolver ${claim.resolver} returned ${JSON.stringify(live)} rather than a number — nothing ` +
        'was measured, so nothing can be asserted',
      line
    );
    return { resolved: false };
  }

  for (const n of notes) record('warn', claim.id, 'value', n, line);

  if (claim.mode === 'tracks') {
    const tol = claim.tolerance ?? 0;
    const delta = Math.abs(live - claim.value);
    if (delta > tol) {
      record(
        'fail',
        claim.id,
        'value',
        `published "${claim.display}" as an exact figure; live value is ${live} ` +
          `(drift ${live - claim.value}, tolerance ${tol})`,
        line
      );
    } else {
      record('pass', claim.id, 'value', `${claim.display} matches (live ${live})`, line);
    }
    return { resolved: true };
  }

  if (live < claim.floor) {
    record(
      'fail',
      claim.id,
      'value',
      `CLAIM IS NOW FALSE — published "${claim.display}" but the live value is ${live}`,
      line
    );
  } else if (live >= claim.floor * 2) {
    record(
      'warn',
      claim.id,
      'value',
      `floor is stale-conservative — published "${claim.display}", live is ${live}. Raise it.`,
      line
    );
  } else {
    record('pass', claim.id, 'value', `${claim.display} holds (live ${live})`, line);
  }
  return { resolved: true };
}

// ---------------------------------------------------------------------------------------------
// Check 4 — the published link resolves for somebody with no account.
// ---------------------------------------------------------------------------------------------

/**
 * A host that refuses automated clients is not a broken link, and the two are indistinguishable from
 * out here.
 *
 * Found by running this against real third-party material: `www.npmjs.com` answers 403 to every
 * request that is not a browser, including with a browser User-Agent — it is bot protection, not a
 * dead page, and a human reader lands there fine. Reporting that as FAIL is the "cries wolf" outcome
 * the WARN tier exists to avoid, and it is wrong under this file's own definition: a FAIL means a
 * reader who checks lands on nothing, and a 403 served to a bot says nothing about where a human
 * lands.
 *
 * So 401/403 join 429 as UNVERIFIABLE rather than failing. The message says which, because "I could
 * not check this" and "this is broken" call for different actions from whoever reads the log. 404,
 * 410 and 5xx remain failures: those are answers.
 */
const UNVERIFIABLE = {
  401: 'the host required credentials for an anonymous request — cannot tell what a reader sees',
  403: 'the host refused an automated request (bot protection). A human reader may well land here; ' +
    'this link is unverifiable from CI, not proven broken',
};

async function checkLink(claim, line) {
  if (!claim.href) return;
  const { status } = await linkStatus(claim.href);
  if (status === 'RATE_LIMITED') {
    record('warn', claim.id, 'link', 'link not verified — the host rate-limited an anonymous request', line);
  } else if (UNVERIFIABLE[status]) {
    record('warn', claim.id, 'link', `link not verified — ${UNVERIFIABLE[status]}`, line);
  } else if (status === 'UNREACHABLE') {
    // A timed-out or reset connection from a CI runner is this process failing to ask, not a
    // statement about where a reader lands. A host that does not exist still fails, above.
    record(
      'warn',
      claim.id,
      'link',
      'link not verified — the request did not complete from here (transient transport error)',
      line
    );
  } else if (status !== 200) {
    record('fail', claim.id, 'link', `published link does not resolve signed out: ${status}`, line);
  } else {
    record('pass', claim.id, 'link', 'resolves signed out', line);
  }
}

// ---------------------------------------------------------------------------------------------
// Check 5 — floors only move up.
//
// This is the rule a coverage ratchet cannot have. A ratchet RAISES its own threshold when the
// number improves, which makes the assertion silently track the data. A floor under a published
// claim is a promise a person wrote, and a machine has no standing to edit it — in either
// direction. Lowering one is how a claim that became false is made to look true again, and it is
// the failure this whole file exists to prevent, so it is the one thing that must not be possible
// to do quietly.
// ---------------------------------------------------------------------------------------------

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });

/** The content of a repo-root-relative path at a ref, or null when it is not there. */
function fileAtRef(cwd, ref, path) {
  try {
    return git(cwd, 'show', `${ref}:${path}`);
  } catch {
    return null;
  }
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const claimsIn = (cwd, ref, path) => {
  const claims = parseJson(fileAtRef(cwd, ref, path))?.claims;
  return Array.isArray(claims) ? claims.filter((c) => c && typeof c === 'object') : [];
};

/** Every claims file this change removes — where a moved claims file came from. */
function removedFiles(cwd, ref) {
  return git(cwd, 'diff', '--no-renames', '--no-relative', '--name-only', '--diff-filter=D', '-z', ref)
    .split('\0')
    .filter(Boolean);
}

/**
 * Every claims file at the base ref: a `.json` file holding at least one entry with an id and a
 * resolver this tool knows. A failed search throws; only "no matches" (exit 1) is an empty answer.
 */
function claimsFilesAtRef(cwd, ref) {
  let out;
  try {
    out = git(cwd, 'grep', '-z', '-l', '--full-name', '-F', '-e', '"claims"', ref, '--', ':(top,glob)**/*.json');
  } catch (err) {
    if (err.status === 1) return [];
    throw err;
  }
  return out
    .split('\0')
    .filter(Boolean)
    .map((hit) => hit.slice(ref.length + 1))
    .map((path) => ({
      path,
      claims: claimsIn(cwd, ref, path).filter((c) => typeof c.id === 'string' && RESOLVERS[c.resolver]),
    }))
    .filter((f) => f.claims.length);
}

/**
 * What was published at the base ref, as a list of sets to compare with, or null once the reason it
 * cannot be compared is recorded. A set with `kept` comes from a file that is still there.
 */
function claimsAtBase(path) {
  // Git resolves a symlinked folder itself. The file name stays as given, so that replacing the
  // claims file with a symlink still compares against what was published under that name.
  const cwd = dirname(path);
  const ref = [`origin/${BASE_REF}`, BASE_REF].find((r) => {
    try {
      git(cwd, 'rev-parse', '--verify', '--quiet', `${r}^{commit}`);
      return true;
    } catch {
      return false;
    }
  });
  if (!ref) {
    record(
      'fail',
      'ratchet',
      'floors-only-rise',
      `floors cannot be compared: neither origin/${BASE_REF} nor ${BASE_REF} resolves to a commit. ` +
        'Set fetch-depth: 0 on actions/checkout.'
    );
    return null;
  }

  // `git show ref:path` takes a path from the repository root, whatever `claims` was given as.
  const rel = git(cwd, 'rev-parse', '--show-prefix').replace(/\n$/, '') + basename(path);
  const raw = fileAtRef(cwd, ref, rel);
  if (raw === null) {
    // A file that is new at base was either moved here or added beside the others. A moved file is
    // answerable for everything in it; one that stays is compared claim by claim, because pointing
    // `claims` at a new file must not be a way to publish a lower floor.
    const removed = removedFiles(cwd, ref);
    const moved = removed.flatMap((p) => claimsIn(cwd, ref, p));
    const sets = moved.length ? [{ claims: moved }] : [];
    for (const f of claimsFilesAtRef(cwd, ref)) {
      if (!removed.includes(f.path)) sets.push({ claims: f.claims, kept: f.path });
    }
    if (sets.length) return sets;
    record('warn', 'ratchet', 'floors-only-rise', `no ${path} at ${BASE_REF} — nothing to compare`);
    return null;
  }
  const before = parseJson(raw);
  if (!before) {
    record('warn', 'ratchet', 'floors-only-rise', `could not read ${path} at ${BASE_REF} — comparison skipped`);
    return null;
  }
  return [before];
}

/**
 * A query with the differences that cannot change its answer removed. `is:public` only narrows to
 * what a reader already sees. Token order is ignored only for a query with no grouping, phrase or
 * boolean operator, where order cannot carry meaning.
 */
function canonicalQuery(query) {
  const raw = String(query).split(/\s+/).filter(Boolean);
  const tokens = raw.filter((t, i) => t !== 'is:public' || raw[i - 1]?.toUpperCase() === 'NOT');
  const ordered = /["()]/.test(query) || raw.some((t) => /^(NOT|OR|AND)$/i.test(t));
  return (ordered ? tokens : tokens.sort()).join(' ');
}

/** The text of an allowLowering reason; '' when there is none. */
const reasonOf = (c) => (typeof c.allowLowering === 'string' ? c.allowLowering.trim() : '');

function checkFloorsNotLowered(current, path, lineOf) {
  if (!BASE_REF) return;
  for (const before of claimsAtBase(path) ?? []) compareFloors(current, before, path, lineOf);
}

function compareFloors(current, before, path, lineOf) {
  const report = (level, id, message, line) =>
    record(level, id, 'floors-only-rise', before.kept ? `${message} (compared with ${before.kept})` : message, line);
  /**
   * FOUR QUIETER WAYS TO LOWER A FLOOR THAN LOWERING IT, ALL OF WHICH USED TO EXIT 0.
   *
   * The rule above says a lowering "must not be possible to do quietly". Keying the comparison on
   * `id` alone, and iterating only the CURRENT claims, left four routes open:
   *
   *   rename the id      — the pair never matches, so no comparison happens
   *   delete the claim   — it is not in `current`, so the loop never reaches it. This is the
   *                        classic delete-the-failing-test move and it is strictly easier than
   *                        editing the number
   *   flip mode to tracks — `continue`d before the floor was read
   *   move the file      — a missing base file was a WARN, so moving the claims file in the same
   *                        pull request skipped the ratchet entirely
   *
   * Deletion is a lowering to zero, and identity falls back to what the claim MEASURES — its
   * query, or its url+pointer — so renaming the id does not break the pairing. A moved file is
   * compared against the claims files the change removes, and a new file is also compared with the
   * ones that stay. Pointing `claims` at a file that already existed at base is not detected.
   *
   * Changing what a claim measures keeps the floor and replaces the promise, so it needs a reason
   * too. A reason excuses only the change that introduces it.
   */
  const measurementKey = (c) =>
    c.resolver === 'http-json'
      ? `u:${JSON.stringify([c.url, c.pointer])}`
      : c.query
        ? `q:${c.resolver}:${canonicalQuery(c.query)}`
        : null;

  const prev = new Map((before.claims ?? []).map((c) => [c.id, c]));
  const prevByMeasurement = new Map(
    (before.claims ?? []).flatMap((c) => {
      const k = measurementKey(c);
      return k ? [[k, c]] : [];
    })
  );

  const matchedBaseIds = new Set();

  for (const c of current.claims) {
    const p = prev.get(c.id) ?? prevByMeasurement.get(measurementKey(c));
    if (p) matchedBaseIds.add(p.id);
    if (!p) continue;

    // A floor claim demoted to `tracks` stops asserting a lower bound at all. Silently skipping the
    // pair made that a free way out; it is a change to what is promised and it is reported.
    if (p.mode !== 'tracks' && c.mode === 'tracks') {
      report(
        'fail',
        c.id,
        `claim changed from a floor of ${p.floor} to mode "tracks" — the published lower bound was ` +
          'withdrawn, and allowLowering does not excuse this. To withdraw the floor, set it to 0 with ' +
          'a new allowLowering reason (and a display with no number), merge that, delete the claim ' +
          'in a later change, then add it back as "tracks" in another.',
        lineOf(c.id)
      );
      continue;
    }
    if (p.mode === 'tracks' || c.mode === 'tracks') continue;

    const reason = reasonOf(c);
    const newReason = reason !== '' && reason !== reasonOf(p);
    const stale = reason && !newReason
      ? ' The allowLowering reason was already there at base, so this change needs its own.'
      : '';

    if (measurementKey(p) !== measurementKey(c)) {
      report(
        newReason ? 'warn' : 'fail',
        c.id,
        newReason
          ? `measurement changed with allowLowering set: ${reason}`
          : 'measurement changed (resolver, query, or url+pointer), so the floor now asserts ' +
              `something else. Set allowLowering to a reason if that is intended.${stale}`,
        lineOf(c.id)
      );
    }

    if (typeof p.floor !== 'number' || typeof c.floor !== 'number') continue;
    if (c.floor < p.floor) {
      if (newReason) {
        report(
          'warn',
          c.id,
          `floor lowered ${p.floor} -> ${c.floor} with allowLowering set: ${reason}`,
          lineOf(c.id)
        );
      } else {
        report(
          'fail',
          c.id,
          `floor LOWERED ${p.floor} -> ${c.floor}. A failing claim is a fact about the world, not a ` +
            'problem with the test. Correct the claim, or set allowLowering to a reason if the ' +
            `figure genuinely fell.${stale}`,
          lineOf(c.id)
        );
      }
    }
  }

  /**
   * A claim that was published and is now absent is a floor lowered to zero.
   *
   * This is the quietest route of the four and the most tempting one: the claim stops failing
   * because nothing measures it any more. Only a claim already withdrawn at base — a reason, and
   * either a floor of 0 or mode "tracks" — may be deleted, so the withdrawal is merged and on record
   * before the entry goes.
   */
  const absent = (before.claims ?? []).filter((p) => !matchedBaseIds.has(p.id));

  // The file these came from is still there, so their absence here deletes nothing. It does mean they
  // go unchecked if this file replaced that one, which cannot be told from here.
  if (before.kept) {
    if (absent.length) {
      record(
        'warn',
        'ratchet',
        'floors-only-rise',
        `${absent.length} claim(s) in ${before.kept} are not in ${path} (${absent.map((p) => p.id).join(', ')}). ` +
          'If the workflow now reads this file instead, nothing checks them.'
      );
    }
    return;
  }

  for (const p of absent) {
    if (reasonOf(p) && (p.floor === 0 || p.mode === 'tracks')) {
      report(
        'warn',
        p.id,
        `claim removed since ${BASE_REF}, with allowLowering set: ${reasonOf(p)}`
      );
      continue;
    }
    report(
      'fail',
      p.id,
      `claim "${p.id}" was published at ${BASE_REF} and is gone from this file. Deleting a claim ` +
        'retires the assertion without retiring the number a reader was shown — it is a floor ' +
        'lowered to zero. To withdraw a claim, set floor 0 with a reason, merge that, then delete.'
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Check 6 — the config cannot contradict itself.
// ---------------------------------------------------------------------------------------------

function checkConfigConsistency(config, lineOf) {
  const seen = new Map();
  const byQuery = new Map();
  const byDisplay = new Map();

  for (const c of config.claims) {
    if (seen.has(c.id)) {
      record('fail', c.id, 'config', 'duplicate claim id', lineOf(c.id));
    }
    seen.set(c.id, c);

    if (c.query) {
      const other = byQuery.get(c.query);
      if (other && other.floor !== c.floor) {
        record(
          'fail',
          c.id,
          'config',
          `same query as "${other.id}" but a different floor (${other.floor} vs ${c.floor}) — ` +
            'one of them is wrong and nothing else can tell you which',
          lineOf(c.id)
        );
      }
      byQuery.set(c.query, c);
    }

    if (c.display) {
      const other = byDisplay.get(c.display);
      if (other && other.floor !== c.floor) {
        record(
          'fail',
          c.id,
          'config',
          `same display "${c.display}" as "${other.id}" but a different floor — a reader seeing the ` +
            'same number twice is entitled to assume it means the same thing',
          lineOf(c.id)
        );
      }
      byDisplay.set(c.display, c);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Validation. A malformed claim is a failure, not a skip: a claim nobody checked is exactly the
// state this tool exists to make impossible.
// ---------------------------------------------------------------------------------------------

/**
 * The number inside a `display` string, or null when there is not one.
 *
 * `display` is the thing a reader actually sees. `floor` is a second, independent, hand-typed
 * number that the machine asserts. Nothing tied them together, so the single most likely real
 * defect in a claims file — a typo, or an edit to one and not the other — was the one defect this
 * checker could not see. A claim reading `"display": "5,000+"` over `"floor": 500` passed green
 * while overstating by an order of magnitude, which inverts the tool's headline promise.
 *
 * Deliberately conservative: it parses a leading numeric run with thousands separators and an
 * optional `k`/`M`/`B` suffix, and returns null for anything else. A display that is prose, a
 * percentage, a range or a currency amount is not second-guessed — an unparseable display is not a
 * failure, because a false accusation here would be worse than the gap it closes.
 */
function displayNumber(display) {
  const m = String(display)
    .trim()
    .match(/^[~>≥+]?\s*\$?\s*(\d[\d,_ ]*)(\.\d+)?\s*([kKmMbB])?\b/);
  if (!m) return null;
  const digits = m[1].replace(/[,_ ]/g, '');
  if (!digits) return null;
  const base = Number(`${digits}${m[2] ?? ''}`);
  if (!Number.isFinite(base)) return null;
  const scale = { k: 1e3, m: 1e6, b: 1e9 }[(m[3] ?? '').toLowerCase()] ?? 1;
  return base * scale;
}

function validate(claim, lineOf) {
  // A null or non-object entry reaches here from a hand-edited JSON file, and `lineOf(claim.id)`
  // threw on it — a raw V8 stack trace, and every claim after it went unchecked. Reporting it is
  // the whole point: a claim nobody checked is the state this tool exists to make impossible.
  if (claim === null || typeof claim !== 'object' || Array.isArray(claim)) {
    record('fail', '(malformed)', 'schema', `claim entry is ${claim === null ? 'null' : typeof claim}, not an object`);
    return false;
  }
  const line = lineOf(claim.id);
  const bad = (msg) => {
    record('fail', claim.id ?? '(no id)', 'schema', msg, line);
    return false;
  };
  if (!claim.id || typeof claim.id !== 'string') return bad('claim has no id');
  if (!claim.display) return bad('claim has no display — there is nothing a reader sees');
  if (!RESOLVERS[claim.resolver]) {
    return bad(`unknown resolver ${JSON.stringify(claim.resolver)} (have: ${Object.keys(RESOLVERS).join(', ')})`);
  }
  const mode = claim.mode ?? 'floor';
  if (!['floor', 'tracks'].includes(mode)) return bad(`mode must be floor or tracks, got ${mode}`);
  if (mode === 'floor' && typeof claim.floor !== 'number') return bad('mode floor requires a numeric floor');
  if (mode === 'tracks' && typeof claim.value !== 'number') return bad('mode tracks requires a numeric value');
  if (claim.resolver === 'http-json') {
    if (!claim.url) return bad('http-json requires url');
    if (typeof claim.pointer !== 'string') return bad('http-json requires pointer');
  } else if (!claim.query) {
    return bad(`resolver ${claim.resolver} requires query`);
  }

  // The display must not promise more than the machine asserts.
  const shown = displayNumber(claim.display);
  if (shown !== null) {
    if (mode === 'floor' && shown > claim.floor) {
      return bad(
        `display "${claim.display}" reads as ${shown} but the floor asserted is ${claim.floor} — ` +
          'the figure a reader sees is larger than the one anything checks. Raise the floor to ' +
          'match the display, or lower the display to match the floor.'
      );
    }
    if (mode === 'tracks' && shown !== claim.value) {
      return bad(
        `display "${claim.display}" reads as ${shown} but the tracked value is ${claim.value} — ` +
          'in tracks mode the published figure and the asserted figure are meant to be the same number.'
      );
    }
  }

  claim.mode = mode;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------

const escapeData = (s) =>
  String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProp = (s) =>
  escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/**
 * GitHub renders at most 10 error and 10 warning annotations per step and drops the rest silently,
 * so annotate the most severe and let the log carry the whole list. A truncation notice is emitted
 * rather than leaving the reader to assume ten was all of them.
 */
function annotate(path) {
  if (!process.env.GITHUB_ACTIONS) return;
  // Annotations are workflow commands on stdout. With --json, stdout is a document somebody parses,
  // and interleaving `::error…` lines into it makes that document invalid exactly when the flag is
  // most likely to be used — inside Actions, by a step that wanted the results as data.
  if (JSON_OUT) return;
  const emit = (kind, items) => {
    for (const r of items.slice(0, 10)) {
      const loc = r.line ? `file=${escapeProp(path)},line=${r.line},` : '';
      process.stdout.write(
        `::${kind} ${loc}title=${escapeProp(`viewer-parity: ${r.check}`)}::${escapeData(`${r.id} — ${r.message}`)}\n`
      );
    }
    if (items.length > 10) {
      process.stdout.write(
        `::notice::${escapeData(`${items.length - 10} further ${kind}(s) not annotated — see the log`)}\n`
      );
    }
  };
  emit('error', results.filter((r) => r.level === 'fail'));
  emit('warning', results.filter((r) => r.level === 'warn'));
}

/** The action declares these outputs, so it has to write them. */
function setOutputs(counts) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  appendFileSync(
    file,
    `passed=${counts.pass}\nwarned=${counts.warn}\nfailed=${counts.fail}\n`
  );
}

function summary(counts) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const rows = results
    .filter((r) => r.level !== 'pass')
    .map((r) => `| ${r.level.toUpperCase()} | \`${r.id}\` | ${r.check} | ${r.message.replace(/\n/g, ' ')} |`)
    .join('\n');
  appendFileSync(
    file,
    `### viewer-parity\n\n**${counts.pass} passed, ${counts.warn} warned, ${counts.fail} failed**\n\n` +
      (rows ? `| | claim | check | detail |\n|---|---|---|---|\n${rows}\n` : 'Nothing to report.\n')
  );
}

// ---------------------------------------------------------------------------------------------

async function main() {
  if (!existsSync(CLAIMS_PATH)) {
    console.error(`viewer-parity: no claims file at ${CLAIMS_PATH}`);
    process.exit(1);
  }
  const raw = readFileSync(CLAIMS_PATH, 'utf8');
  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    console.error(`viewer-parity: ${CLAIMS_PATH} is not valid JSON — ${err.message}`);
    process.exit(1);
  }
  if (!Array.isArray(config.claims) || config.claims.length === 0) {
    console.error(`viewer-parity: ${CLAIMS_PATH} has no claims array`);
    process.exit(1);
  }

  // Line numbers for annotations. JSON.parse reports an offset only for syntax errors, and the
  // file here is valid, so the line is found by scanning the raw text for the id.
  const lines = raw.split('\n');
  const lineOf = (id) => {
    if (!id) return undefined;
    const needle = new RegExp(`"id"\\s*:\\s*"${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
    const i = lines.findIndex((l) => needle.test(l));
    return i === -1 ? undefined : i + 1;
  };

  const valid = config.claims.filter((c) => validate(c, lineOf));
  checkConfigConsistency({ claims: valid }, lineOf);
  checkFloorsNotLowered({ claims: valid }, CLAIMS_PATH, lineOf);

  let resolvedAny = false;
  for (const claim of valid) {
    const line = lineOf(claim.id);
    await checkViewerInvariance(claim, line);
    checkHrefMatchesQuery(claim, line);
    const { resolved } = await checkValue(claim, line);
    if (resolved) resolvedAny = true;
    await checkLink(claim, line);
  }

  // Closing rule of the WARN doctrine. Without it a throttled run exits 0 having verified nothing,
  // and a daily schedule stays green for a week while the claims rot.
  if (!resolvedAny && FAIL_ON_UNVERIFIED) {
    record(
      'fail',
      '(run)',
      'coverage',
      'not a single claim could be resolved — this run verified nothing. Green here would mean ' +
        'only that the checker ran.'
    );
  }

  const counts = {
    pass: results.filter((r) => r.level === 'pass').length,
    warn: results.filter((r) => r.level === 'warn').length,
    fail: results.filter((r) => r.level === 'fail').length,
  };

  if (JSON_OUT) {
    console.log(JSON.stringify({ results, ...counts }, null, 2));
  } else {
    for (const r of results) {
      const tag = r.level === 'fail' ? 'FAIL' : r.level === 'warn' ? 'WARN' : 'ok  ';
      console.log(`${tag}  ${`${r.id}/${r.check}`.padEnd(38)} ${r.message}`);
    }
    console.log(`\n${counts.pass} passed, ${counts.warn} warned, ${counts.fail} failed`);
  }

  annotate(CLAIMS_PATH);
  setOutputs(counts);
  summary(counts);
  process.exit(counts.fail ? 1 : 0);
}

main().catch((err) => {
  console.error(`viewer-parity: ${err.stack ?? String(err)}`);
  process.exit(1);
});
