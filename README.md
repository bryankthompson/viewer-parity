# viewer-parity

**Check every published figure and link from the reader's seat.**

A number you derive from an API you are signed into is not the number your readers see. GitHub search
returns what the *caller* can see, so `is:pr is:merged author:you` silently counts pull requests in
private repositories you have access to. Publish that figure and it is larger than the one a stranger
gets when they click the link beside it.

The publisher is structurally the last person to find out, because the publisher is always signed in.

That is what this checks. **Every published link and every third-party endpoint is fetched with no
credentials**, and any query whose answer could depend on the caller's session is a hard failure.
The GitHub API is the one thing called with a token, for rate limits and for resolving repository
visibility — see [Token posture](#token-posture), which is where the line is drawn and why.

```
$ node main.mjs --claims=examples/claims.json

ok    typescript-weekly-downloads/value        150,000,000+ holds (live 180404383)
WARN  typescript-weekly-downloads/link         link not verified — the host refused an automated
                                               request (bot protection). A human reader may well
                                               land here; unverifiable from CI, not proven broken
ok    lychee-merged-prs/viewer-invariance      repo:lycheeverse/lychee is public
ok    lychee-merged-prs/href-query             href expresses the same query the figure came from
ok    lychee-merged-prs/value                  1,200+ holds (live 1319)
ok    lychee-merged-prs/link                   resolves signed out
ok    nodejs-org-merged-prs/viewer-invariance  query is explicitly scoped to public results
ok    nodejs-org-merged-prs/href-query         href expresses the same query the figure came from
ok    nodejs-org-merged-prs/value              40,000+ holds (live 42276)
ok    nodejs-org-merged-prs/link               resolves signed out

9 passed, 1 warned, 0 failed
```

That is a real run against `examples/claims.json`, unauthenticated, wrapped to fit. The failures are
the part worth reading, so here is each one's shape:

```
FAIL  merged-prs/viewer-invariance  query is viewer-dependent: no is:public and no repo: qualifier,
                                    so a signed-out reader can see a smaller number than you do.
                                    Add is:public.
FAIL  stars/value                   CLAIM IS NOW FALSE — published "900+" but the live value is 812
FAIL  stars/schema                  display "5,000+" reads as 5000 but the floor asserted is 500 —
                                    the figure a reader sees is larger than the one anything checks.
```

## Quickstart

`.github/workflows/published-claims.yml`

```yaml
name: Published claims
on:
  pull_request:
  schedule:
    - cron: '17 9 * * *'   # figures drift with no commit to trigger on
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # needed to compare floors against the base branch
      - uses: bryankthompson/viewer-parity@v1
        with:
          token: ${{ secrets.GITHUB_TOKEN }}   # rate limits only; never sent to a published link
```

`.github/published-claims.json`

```json
{
  "claims": [
    {
      "id": "merged-prs",
      "label": "Merged pull requests across our repos",
      "display": "500+",
      "floor": 500,
      "resolver": "search-count",
      "query": "org:acme is:pr is:merged is:public",
      "href": "https://github.com/search?q=org%3Aacme+is%3Apr+is%3Amerged+is%3Apublic&type=pullrequests"
    },
    {
      "id": "weekly-downloads",
      "label": "Weekly downloads",
      "display": "10,000+",
      "floor": 10000,
      "resolver": "http-json",
      "url": "https://api.npmjs.org/downloads/point/last-week/acme-widget",
      "pointer": "/downloads",
      "href": "https://www.npmjs.com/package/acme-widget"
    }
  ]
}
```

`display` is what a reader sees. `floor` is what a machine asserts. `href` is where a reader goes to
check you.

### Inputs

| Input | Default | Does |
|---|---|---|
| `claims` | `.github/published-claims.json` | path to the claims file |
| `token` | *(none)* | API rate limits and repository-visibility lookups **only** — never sent to a published link or an `http-json` endpoint |
| `base-ref` | the pull request base | branch to compare floors against, so a lowered floor fails. Needs `fetch-depth: 0` |
| `fail-on-unverified` | `true` | fail when not a single claim could be resolved, so a throttled run cannot exit 0 having checked nothing |

### Outputs

| Output | Is |
|---|---|
| `passed` | checks that passed |
| `warned` | checks that could not be run, or that ask you to raise a floor |
| `failed` | checks that failed. Non-zero fails the step |

## What it checks

These are the names the tool prints in the second column of its output.

| Check | Fails when |
|---|---|
| **viewer-invariance** | the query carries neither `is:public` nor a `repo:` qualifier, or a `repo:` qualifier names a repository that is private or cannot be read |
| **href-query** | the link beside the figure does not express the query the figure came from — including a link scoped to a *different* repository, a repeated `q=`, or a `type=` naming another index |
| **link** | the link does not resolve **signed out** |
| **value** | the live figure fell below the floor, or (`mode: tracks`) drifted beyond tolerance, or the resolver returned something that is not a number |
| **floors-only-rise** | a pull request lowers a floor or changes what it measures without a new reason, deletes a claim not yet withdrawn, or demotes it to `tracks` — or the base ref cannot be resolved |
| **schema** | a claim is malformed, or **`display` promises a larger figure than `floor` asserts** |
| **config** | two claims share an id, or share a query or display with different floors |
| **coverage** | nothing could be resolved at all, so the run verified nothing |

### The displayed figure is checked against the asserted one

`display` is what a reader sees; `floor` is what the machine asserts. They are two hand-typed
numbers, so the likeliest real defect in a claims file is that they disagree — and for a while this
tool could not see the one thing it exists to see:

```json
{ "display": "5,000+", "floor": 500 }
```

That is now a `schema` failure. A display *below* the floor is fine and stays fine — publishing
more conservatively than you assert is the whole posture. A display that is not a number (`"most of
them"`) is left alone rather than second-guessed.

### Warnings never fail the build

Being unable to ask a question is not an answer to it, and a guard that cries wolf is a guard people
learn to skip. So these warn:

| Warning | Why not a failure |
|---|---|
| the figure has grown past twice its floor | the claim is true, just so conservative it stops saying anything — raise it |
| a host rate-limited the anonymous request | says nothing about where a reader lands |
| a link returned **403** | bot protection. `www.npmjs.com`, for one, refuses every non-browser client *including* with a browser User-Agent — a human reader lands there fine, so this is unverifiable from CI rather than proven broken |
| a link returned **401** | cannot tell what an anonymous reader sees |
| a link's request did not complete (timeout, reset) | the checker failed to ask. A host that does not *exist* still fails — that is an answer |
| the **API** or an `http-json` endpoint returned 5xx | the checker failed to ask. Note the asymmetry: a **link** returning 5xx *is* a failure, because that is what the reader gets. An upstream blip, or a proxy between CI and the API, must not read as "your claim is false" |
| one repository in a `star-sum` could not be read because of throttling | a partial sum is not a total. A repository that is definitely *gone* is different — that counts as zero, which biases the total down |

**A 403 from the API is not automatically throttling, and that distinction is load-bearing.** GitHub
answers 403 for an organisation IP allow list, for SAML enforcement, and for access-blocked
repositories — none of which is rate limiting and none of which clears on retry. Treating them all
alike sent an unresolvable `repo:` scope down the warn path and published the figure anyway. A 403
counts as throttling only when the response says so.

The closing rule: if not a single claim could be resolved, the run **fails**. Otherwise a throttled
schedule stays green for a week having verified nothing.

### `repo:` is resolved, not pattern-matched

`repo:acme/internal-billing` looks exactly as scoped as `repo:acme/website`. A regex over the query
text cannot tell them apart, so every `repo:` qualifier is resolved through the API and asserted
public. This is the most likely first mistake, and a text match passes it.

`NOT is:public` and `-is:public` are treated as what they are — the opposite of `is:public` — rather
than as the substring they contain.

### Why the shape of the query and not the number

Re-deriving each figure a second time without a token only proves that today's two answers agree. A
query carrying `is:public` makes agreement a property of the query, which also catches the claim
nobody has written yet. And no vantage point available to a checker *is* the reader's — a token in
Actions resolves as the Actions app, a third viewer again — so a property of the query is the only
thing that can honestly be asserted.

## Floors only rise

A floor is a promise a person published. A machine has no standing to edit it, in either direction —
which is the one thing a coverage ratchet cannot say, because a ratchet raises its own threshold and
so makes the assertion silently track the data.

Lowering a floor in a pull request fails. So does changing what a claim measures — its `resolver`,
`query`, or `url` and `pointer` — because the same number then promises something else. Adding
`is:public` is not a change, nor is reordering a query with no quotes, parentheses, `NOT`, `OR` or
`AND`. When a figure genuinely fell — an upstream repository went private, a package was deprecated —
say so:

```json
{
  "id": "stars",
  "floor": 900,
  "display": "900+",
  "allowLowering": "vendor archived their repo",
  "resolver": "star-sum",
  "query": "org:acme is:pr is:merged is:public",
  "href": "https://github.com/search?q=org%3Aacme+is%3Apr+is%3Amerged+is%3Apublic&type=pullrequests"
}
```

That downgrades it to a warning that records the reason. The reason has to be new: text already in
`allowLowering` at the base ref excuses nothing, so each change states its own.

On pull requests the checkout needs `fetch-depth: 0`. If the base ref cannot be resolved the run
fails, because floors cannot be compared.

**Deleting the claim is not a way out.** A claim that was published at the base ref and is absent
now is a floor lowered to zero, and it fails — because the number a reader was shown does not stop
existing when the assertion does. Demoting it to `mode: tracks` fails for the same reason. Renaming
its id does not hide a lowered floor, because claims are also paired by what they measure, and
moving the claims file does not either, because the removed file is what gets compared.

To withdraw a figure, set its floor to `0` with a reason in `allowLowering` (and a `display` that
claims no number), merge that, then delete the entry in a later change.

A claims file that is new at the base ref is also compared with every claims file already there (any
`.json` file with a `claims` entry this tool can read), so adding a second file cannot publish a
lower floor for the same claim. Claims the new file leaves out are listed in a warning, not failed:
a second file beside the first looks the same from here as a replacement for it.

Known gap: pointing `claims` at a different file that already existed at the base ref is not
detected. Only that file's own history is compared.

For a figure that is not monotonic at all, use `mode: tracks` with `value` and an optional
`tolerance`; it fails on drift in either direction.

## Resolvers

| Resolver | Reads | Needs |
|---|---|---|
| `search-count` | `total_count` from GitHub issue/PR search | `query` |
| `distinct-repos` | distinct repositories across the result set | `query` |
| `star-sum` | summed stars of the distinct repositories | `query` |
| `http-json` | a number at a JSON pointer in any public endpoint | `url`, `pointer` |

`http-json` is fetched with no credentials, so an endpoint that requires them fails here rather than
letting you publish a figure only you can see.

**Every resolver rounds its DEFINITE errors downward, and refuses to round its indefinite ones.** A
repository that was deleted or went private contributes zero to a `star-sum` rather than aborting the
run, so the assertion stays conservative: it can produce a false failure, never a false pass. A
resolver whose errors round up turns a floor into a placebo — keep that property if you add one.

The distinction matters more than it looks. Counting a *throttled* read as zero applies the same
downward rounding to a non-answer, and then compares the deflated total against the floor — which
printed the loudest string in this codebase, `CLAIM IS NOW FALSE`, for a claim that was true, on the
daily schedule recommended above. Rounding down is for answers. A read that did not complete makes
the whole figure unresolved, and unresolved warns.

`distinct-repos` and `star-sum` iterate search results, and GitHub returns at most 1000 regardless of
paging. Above that they count low and say so in a warning.

## Token posture

The token is used for API rate limits and for resolving repository visibility. It is **never** sent
when fetching a published link or an `http-json` endpoint — a token makes a private or gated
destination answer `200`, which hides exactly the links this exists to find. The test suite asserts
the absence of that header.

Do not pass a personal access token in a `pull_request`-triggered workflow. The action works with no
token at all, more slowly.

## What this is not

Be clear about the neighbours. Some of them are better at their own job, and where a comparison
below is a judgment rather than a fact, it says so.

- **Link checking is solved.** [lychee](https://github.com/lycheeverse/lychee-action) is faster and
  far more thorough — it sweeps a whole tree, this sweeps only the links *attached to a figure*.
  The one deliberate divergence is that the sweep here is tokenless: lychee documents
  `GITHUB_TOKEN` as the way to avoid GitHub rate limits, and doing that is what hides a link that is
  broken for everyone without an account. That is a difference in purpose, not a criticism.
- **Verifying that documentation matches the repository** has existing tools —
  [RealityLint](https://github.com/voonterr/realitylint) and others check that a documented script,
  path or link is really there. What none of them does is compare a *number* against live data,
  which is the half this occupies. (Do not read this as a survey: it is the neighbouring work found
  when looking, not an exhaustive one.)
- **Keeping a number current is mostly solved by regeneration.** shields.io endpoint badges and the
  readme-stats family re-derive the value on a cache timer rather than on a commit, so the figure
  largely keeps itself honest. What they cannot do is *tell you the claim became false* — they
  quietly render a smaller number, and nothing goes red — and they cannot cover a figure written in
  prose, in a PDF, or on a page you do not generate. The point here is falsifiability, not
  freshness.
- **Thresholds that only move up** are a long-standing CI pattern; coverage ratchets have shipped it
  for years. The only part that is not standard is *refusing to move the floor automatically* — a
  ratchet raises its own threshold, which makes the assertion silently track the data. A floor under
  a published claim is a promise a person wrote, so a machine has no standing to edit it in either
  direction.

## Local use

```bash
node main.mjs --claims=.github/published-claims.json
node main.mjs --claims=.github/published-claims.json --json
```

Exits `1` on any failure. No dependencies, no build step, no `dist/`.

## Tests

```bash
node test/run.mjs
```

Every check has a case that proves it *fails* — a guard nobody has watched fail is indistinguishable
from a guard that cannot. The GitHub API and all link destinations are served locally, so the
private-repository, rate-limited and broken-link paths are exercised offline rather than depending on
a third party to misbehave on cue. No network, no token, a few seconds.

**A count of passing checks is not evidence that any of them can fail**, so do not take that
paragraph on trust — the harness that proves it ships too:

```bash
node test/mutate.mjs
```

It copies the tool to a scratch directory, breaks exactly one guard, and requires the suite to go
red — once per guard, and it exits non-zero if any mutation survives. A survivor is a guard with no
test behind it, which is the same defect as a claim with no check.

That is not decoration. **A check here asserted only an exit code, on a fixture query the local API
did not know** — so a 422 decided the result and the guard it named was never exercised. Inverting
that guard left the whole suite green: a test that could not fail, inside the one project claiming
none of them are. The mutation run is what found it.

## License

MIT
