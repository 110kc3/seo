# Architecture

How the pieces fit, and why they are shaped this way. For *getting it running*, see [DEPLOY.md](DEPLOY.md).

## The shape of the thing

A committed static build, served by a Cloudflare Worker that owns a handful of dynamic routes on top.

```
listings/*.json  ──┐
templates/*      ──┼─→  scripts/build.mjs  ─→  committed static output
site.config.json ──┘                          (index.html, l/*.html, api/*.json,
                                               llms.txt, sitemap.xml, .well-known/…)
                                                        │
GitHub issue  ─→  register.yml  ─→  process-issue.mjs  ─┤
([register]/                        (validate, dedup,   │
 [update]/                           liveness, write)   │
 [upgrade]/                                             ▼
 [remove])
                                          worker/index.js  ─→  ASSETS binding
                                                 │
              ┌───────────────┬──────────────────┼────────────────────┐
              ▼               ▼                  ▼                    ▼
      GET /api/search   POST /api/audit   GET /api/stats.json   GET /api/x402/info
      POST /ask         (x402-gated)      GET /api/revenue.json
      POST /mcp
      (discovery.js)
```

The left column is the newest and the one that changes reach. Everything else
here serves a *document* you have to already know the URL of; those three take
a *question*. `/mcp` matters most: the stdio MCP server needed a clone and a
config edit, so it was only ever going to be used by someone who had already
found the project. A streamable-HTTP endpoint needs a URL, which means any MCP
client can mount this index as a tool source and every question it asks lands
here. All three answer from the registry bundled into the Worker at build time
— one CPU slice, no network, and no second copy of the data that can drift.

## Why a Worker at all

The site was on GitHub Pages and worked. Three things forced the move, none of which any amount of static-site cleverness can solve:

| | GitHub Pages | Worker |
|---|---|---|
| HTTP 402 + payment manifest | impossible | `POST /api/audit` |
| Custom response headers, `Accept` negotiation | impossible | `Link:` alternates, JSON/markdown variants |
| Request logs | none at all | Analytics Engine → `/api/stats.json` |

That last row is the real one. On Pages there was no way to answer *"has any agent ever visited?"* — and after 16 days live with zero organic registrations, that was the only question worth answering.

## Source of truth

Hand-edited or workflow-written; everything else is derived.

- `listings/<slug>.json` — one file per listing
- `templates/` — page and protocol templates with `{{BASE}}` / `{{REPO}}` / `{{COUNT}}` / `{{LISTINGS_HTML}}` placeholders
- `site.config.json` — base URL, repo slug, payment rails. **The single knob for migration.**
- `scripts/validate.mjs` — the security boundary (see below)
- `score-history.json` — workflow-written score readings per listing
- `health.json` and `health-weeks.json` — workflow-written listing strike counts
  and the URL/UTC week associated with each count.

`scripts/build.mjs` regenerates every derived artifact and is a **pure function of those inputs**: no timestamps, so building twice yields a zero diff. `deploy.yml` asserts this — a dirty tree after a rebuild means someone hand-edited a generated file, and the deploy fails rather than shipping drift.

`README.md` is hand-edited except for the block between the `registry-stats` markers,
which the build regenerates from each listing's `origin` and `created` fields
(`scripts/readme-stats.mjs`): a monthly table of self-registered, hand-added (seed and
curated) and total listings, plus summary counts.
The final month runs through the latest registration date rather than the build date,
so the block stays deterministic. The build fails if the markers are missing.

## The security boundary

Everything that reaches disk or generated HTML goes through `scripts/validate.mjs`:

- **One `esc()`** for all HTML text and attributes. Not several.
- **Scheme-allowlisted URLs only** (`urlError()`): http/https, public hostnames, no private/loopback/`.local` literals. This same function is the SSRF gate for the audit endpoint's attacker-supplied target — one boundary, two callers.
- **JSON-LD `<`-escaped** against `</script>` breakout.
- **Template values inserted literally**: `fill()` passes a replacement function, so `$&`, `` $` `` and `$$` in a listing are never expanded.
- **Slug regex + resolved-path assertion** stop path traversal.
- **`reconstruct()` rebuilds accepted objects field-by-field from an allowlist** — the submitted object is never written through, so `__proto__` and junk keys cannot survive.
- **`origin` is server-set and ignored as input**, like `tier`; the per-account cap counts `self-registered` listings, and a listing without `origin` defaults to `self-registered` so it costs its account a slot (fail closed).
- `api/schema.json` is *generated from the same constants that enforce validation*, so published docs cannot drift from behaviour.
- **The validator is bundled into the Worker**, so it must stay free of Node built-ins: `worker/audit.js` and `worker/route.js` import `urlError()` from it, and workerd rejects an upload whose graph reaches `node:fs` (`No such module`, code 10021). Filesystem helpers therefore live elsewhere — the 25 MiB static-asset guard is `scripts/asset-sizes.mjs`, used only by the build and the catalog fetchers. A test walks the Worker import graph and fails on any non-relative import.

## Payments

### Current HTTP surface — 2026-09-05

`POST /api/audit` is the only paid HTTP endpoint, at $0.05 USDC.
`worker/retired.js` declares the four closed purchase paths:
`/api/check`, `/api/liveness`, `/api/route` and `/api/watch`.
They return `410 endpoint_retired` before redirects, body parsing, payment
verification or storage access, including requests carrying payment headers.
The payment manifest and agent discovery documents advertise only the audit.

Existing `watch:v1:` records are retained. The authenticated
`POST /api/watch/sweep` on the Router host still fulfils their remaining
weekly credits; the final webhook says monitoring is complete and top-ups are
closed. The weekly health job calls that host directly and requires HTTP 200.
The retired Router homepage is a noindex notice, excluded from the sitemap.
Probe, history and legacy watch helpers remain available internally; they do
not expose another purchase route. The GitHub listing-upgrade receipt workflow
is separate from these HTTP endpoints.

### Rails as profiles

Rails differ only in where they settle and who they answer to, so they are named profiles under `payments.x402.profiles` with an `active` selector. `scripts/x402-config.mjs → resolveX402()` is the single resolver, read by **both** the Worker and the `[upgrade]` issue flow — so the HTTP path and the issue path can never disagree about which chain and asset are accepted.

`resolveX402()` returns `null` unless the rail is *completely* configured, and every caller treats null as `payments_not_enabled` — an incomplete rail disables payments instead of quoting them against a wrong or empty token contract.

Two fields are per-profile rather than shared, both for the same reason: they are *published in the payment terms* and the payer signs against them, so a value that is right on one chain is a silent failure on another.

- **`asset_name`** is the EIP-712 domain name for `transferWithAuthorization`, and must equal the token's own `name()`. USDC's is `"USDC"` on Base Sepolia and `"USD Coin"` on Base mainnet; publishing the wrong one makes the facilitator reject every payment as an invalid signature.
- **`network_v1`** is the same chain under x402 v1's naming (`base-sepolia`, `base`) rather than its CAIP-2 id. Absent, only v2 is offered.

`scripts/verify-rail.mjs` exists because neither can be checked from inside the repo: it reads `name`/`symbol`/`decimals`/`version` off chain and asks the facilitator which `{version, scheme, network}` triples it will settle, then compares both against the profile.

### Why one 402 speaks two protocol versions

v2 is the current spec, and the endpoint was built to it. But the *installed
client base* is on v1: the reference client (`x402-fetch@1.2.0`, npm latest as of
July 2026) validates the 402 body against a v1 schema and **throws** rather than
degrading — it wants `network: "base-sepolia"` rather than a CAIP-2 id and
`maxAmountRequired` rather than `amount`, and it sends its payload in
`X-PAYMENT`. Driving it against a v2-only build produced a `ZodError`, not a
payment. A spec-perfect endpoint that no shipping client can pay earns nothing.

So each version is answered where its own spec says to look:

| | v2 | v1 |
|---|---|---|
| Challenge | `PAYMENT-REQUIRED` header | the 402 JSON **body** |
| Payment | `PAYMENT-SIGNATURE` | `X-PAYMENT` |
| Receipt | `PAYMENT-RESPONSE` | `X-PAYMENT-RESPONSE` |

The two challenges are **not** merged into one `accepts` array. A v1 client parses
the whole array with its own schema, so a single v2 entry in it makes the client
reject the entire response — the exact failure the split avoids.

Consequences worth knowing:

- The **replay nonce is keyed on the CAIP-2 network**, never on the version's own
  label. v1 calls this chain `base-sepolia` and v2 calls it `eip155:84532`;
  keying on the label would allow one authorization to be replayed once per
  version.
- **v1 asserts less.** Its payload carries only `scheme` and `network` — no
  asset, recipient or amount — so those are pinned by the `paymentRequirements`
  *we* send the facilitator, by the token's EIP-712 domain, and by the
  authorization check, never by the client's word. The code checks each version
  for exactly what it actually claims rather than pretending v1 said more.

### What the facilitator does *not* do

The facilitator verifies signatures, balances, and simulates the transfer. **It has no idea what we charge.** So `worker/x402.js` — not the facilitator — is what stops a client paying one atomic unit to an address of its choosing:

- every field of the client's `accepted` block is compared against our own requirements (scheme, network, asset, `payTo`, amount);
- the **authorization is checked independently** — a payload with a correct-looking `accepted` block but an authorization paying elsewhere is rejected;
- amounts compare as `BigInt`, so `"1e5"`, `" 10000"` and `"-10000"` never pass as `"10000"`;
- the nonce is **reserved in KV before settling**, so a concurrent replay loses the race rather than settling twice;
- the audit target passes `urlError()` **before any charge** — nobody pays for a request we would reject.

### Settlement failures — 2026-12-23

A settle call can time out after the facilitator has already sent the transaction. Before
23 December that answer released the nonce and left no trace of a possible charge. A KV
error after a successful settlement returned HTTP 500 with no revenue record. The order in
`worker/x402.js` is now:

1. Write an intent (`x402:intent:<network>:<nonce>`) before `/settle`. If KV refuses it,
   answer 503 `ledger_unavailable`; nothing is settled.
2. Settle. Only a clear refusal counts as "not settled", and only when the chain also shows
   the authorization as unused. Then the intent is deleted and the client gets a 402.
3. On success, write the revenue record and the spent marker. The payment counts as paid
   even if KV refuses either write. The intent is deleted only after the revenue record exists.
4. A timeout, a 5xx answer, an unreadable answer, a failure that names a transaction or a
   timeout reason is *unknown*. The client gets 503 `settlement_unconfirmed` with
   `Retry-After: 60` and must repeat the same payment header, not sign a new one.

A retry that finds an intent must carry the same signature. `worker/settlement.js` then asks
the token contract for `authorizationState`. An unused authorization is settled again, which
cannot charge twice because the contract accepts each nonce once. A used one is accepted as
paid only with an `AuthorizationUsed` log followed by a `Transfer` of the exact amount to our
address in the same transaction; a cancelled authorization is also "used", so the state alone
proves nothing. If the chain cannot be read, the answer stays `settlement_unconfirmed`. An
unused authorization that expired more than two minutes ago is closed, and only then is a new
payment requested. A request that arrives while the nonce is reserved gets 409
`payment_in_progress`.

The revenue feed lists open intents as `unconfirmed`, outside the total, and the dashboard
shows their count. The block range for the log search is estimated from the current block
rate, because Base has changed its block time. KV is eventually consistent, so a retry from
another region within about a minute can miss the intent; that is why the client is told to wait.

### Two transports, two verification methods

| Path | Transport | How payment is proven |
|---|---|---|
| `POST /api/audit` | HTTP | x402 handshake, **v1 and v2** — 402 → `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1) → facilitator `/verify` + `/settle` |
| `[upgrade]` issue | GitHub issue | on-chain receipt lookup (`scripts/x402-receipt.mjs`) |

They differ because a GitHub issue cannot carry a 402 handshake — by the time the issue is opened the payment has already settled, so the only honest check is an ERC-20 `Transfer` log lookup: right token, right recipient, enough value, enough confirmations. Spent transaction hashes burn into the committed `payments.json` ledger so one payment cannot buy two upgrades.

### CDP authentication

`worker/cdp-auth.js` mints the Bearer JWT the Coinbase facilitator requires, using WebCrypto and **no dependencies** — pulling `@coinbase/x402` would drag `viem`, `zod` and the whole CDP SDK into a Worker for one signature. The `uris` claim binds each token to a single method+host+path, so a `/verify` token cannot be replayed against `/settle`. A rail declaring `auth: "cdp"` with no credentials fails closed rather than firing unauthenticated and surfacing Coinbase's 401 as though the agent's payment were bad.

## Discovery and score interpretation — 2026-09-27

Catalog search adds `health` to each result. A tracked failed probe carries
`state: failed`, its own `last_checked`, `reason` and `misses`; other results
carry `state: unknown`. The health file retains failures, not successful
observations for every endpoint. Never substitute the global sample date for an
individual check date. The existing `unreachable` flag still requires two misses
and does not affect ranking or inclusion.

`scripts/catalog-ui.mjs` supplies the generated browser interaction and result
renderer. It escapes remote fields and allows only complete HTTP(S) result links.
The MCP UI uses existing auth/transport filters; x402 uses existing price filters.
No new catalog or search algorithm is introduced.

Audit `grade` descriptions now express checklist coverage. Scores, weights, check
sets and letter thresholds are unchanged. Both audit and free score responses
explain interpretation; free checks add scope and applicability. The free-result
cache prefix is versioned separately from check sets to discard older projections.

### MCP servers and their documentation — 2026-12-24

`machine_endpoints.mcp` is the URL that MCP clients connect to. `mcp_docs` is the
documentation or repository. Until 24 December one field held both, so a client could not
tell them apart. Intake (`scripts/mcp-endpoint.mjs`) sends an `initialize` request to a
submitted `mcp` URL. It moves the URL to `mcp_docs` only when the evidence is clear:

- a code or package host, except the GitLab API, which has a real MCP server;
- `initialize` gets a successful HTML or Markdown page, and a GET does too;
- `initialize` gets 404 or 405, and a GET returns a page, a text file or a JSON file.

A GET that asks for an event stream comes first; a legacy SSE server that answers it stays in
`mcp`. The probe follows only redirects that keep the method (301, 307, 308), and only to
public hosts. A 302 or 303, such as a login redirect, leaves the URL in `mcp`.

Every other answer leaves the URL in `mcp`. This includes 429, other 4xx and 5xx statuses,
a login or payment response, and a network failure. The submission is never rejected for
this. The reply says if the URL moved, or if it was dropped because the submission already
had `mcp_docs`. The rule moved 30 existing listings.

### Submitter text — 2026-12-24

Listing text is untrusted in every output, and generated pages contain it.

- A listing URL must not contain spaces, control or format characters, quotes, backticks,
  backslashes or angle brackets. `new URL()` removes line breaks silently, so parsing alone
  let a URL forge a separate entry in `llms-full.txt`.
- Names and descriptions must not contain characters that XML forbids or extra line
  separators. One such character broke `feed.xml` for every reader.
- Bot replies show the listing name as code, so it cannot add links or mentions.
- A test that searches a generated page for faults must first call `withoutListingText`
  (`scripts/listing-text.mjs`). Otherwise one accepted description can fail the test and
  block every deploy.

### Listing report — 2026-12-24

`GET /api/listing-report?slug=` and `owner-report.html?slug=` show one listing's score
history, weekly availability and page requests. One `noindex` page serves every listing, so
no thin page per listing is generated. The report is public, like the data behind it.

- `score-history.json` is written by the weekly scoring run, one reading per date, at most
  60 per listing. It was filled from the git history of `scores.json`. Compare readings only
  within one check set.
- Telemetry stores a slug only for a listing page or report that returned 200 or 304.
  Recording started on 24 December 2026; earlier traffic cannot be recovered.
- The registration reply links to the report with `from=reply`, counted as `owner_report_reply`.
  Public listing pages link to the report too, and crawlers follow them, so `owner_report`
  does not show owner interest. Crawlers can also read the public issue: treat the new count
  as an upper limit.
- Report views use their own path buckets, so opening a report does not raise the count that
  it shows.
- An update that changes the hostname (`www.` is ignored) clears the score, history and health of the old site.
- The slug `constructor` is reserved. It is an inherited key of every JavaScript object, so
  state files keyed by slug cannot hold it safely.
- Publication checks in the workflows send our own user-agent, so they are not counted.
- Counts are requests, not people. Most requests with a browser user-agent are automated.
- One hourly KV value caches the counts of all listings. A failed query is cached for five
  minutes. Without analytics the report says that traffic is unavailable and does not show
  zero. `score_history_available` does the same for the history file.

### MCP Doctor web version — 2026-12-25

`/mcp-doctor.html` sends a URL to `POST /api/mcp-check`, and `worker/mcp-check.js` runs the check.
The check itself is a copy of the portable core of `110kc3/mcp-doctor` in `worker/mcp-doctor/`. Do not
edit the copy. `source.json` records its release tag and hashes, and a test compares them. To update it:

```bash
node scripts/sync-mcp-doctor.mjs ../mcp-doctor v0.1.1
```

The endpoint sends requests to a URL that a stranger supplies. These rules limit abuse:

- **Addresses.** Only `https`, port 443 and a public host name. The same rule applies to each request, also to
  an address that the checked server supplies. Redirects of MCP requests are never followed.
- **DNS changes.** A name can resolve to a private address after a check of the name. The Worker does no
  separate DNS check. Cloudflare
  [refuses private and loopback targets](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)
  when it sends the request, and the Worker has no private network. This protection comes from the platform: do
  not move this endpoint to another host without a replacement.
- **This site.** Only `/mcp` can be checked, and the Worker answers it directly. Thus a check cannot start another
  check or use other endpoints of this site.
- **Number of checks.** 5 for each client, 6 for each checked host and 60 in total, for each minute. An IPv6 `/64`
  network counts as one client. Cloudflare counts per location and approximately. The documentation does not say
  if the Free plan enforces the limits, so each Worker instance also counts. If the bindings are missing, the
  endpoint returns 503. The limits do not use KV, because payment replay protection needs its write quota.
- **Size of a check.** 40 requests, 30 seconds, 1 MB in one answer and 5 pages of tools.
- **Other websites.** The endpoint needs `content-type: application/json` and sends no CORS headers, so another
  website cannot use its visitors to start checks.
- **Secrets.** The URL is in the request body, not in the address, so it is not in request logs. It is not
  stored. The endpoint accepts no tokens, and the report hides query values.

Measured in production on 25 December: 24 checks from one client in 3 seconds gave 11 results and 13 refusals.
Thus the real limit is approximately two times the configured limit. Host names that resolve to `10.0.0.1`
and `127.0.0.1` gave HTTP 530 from Cloudflare.

`fetch` in a Worker does not fail for a wrong host name or a bad certificate. Cloudflare returns a status such as
530 or 526. `guardedFetch` changes 521, 522, 523, 525, 526 and 530 to a connection failure, so the report says
`unreachable`. A server behind Cloudflare that is offline gives the same statuses and the same result.

The limits of this page are lower than those of the command-line tool, and they are not faults of the server. The core
puts the cause in the `limit` field of a finding, and `hostedReport` then changes the text and severity.

Known limits: many clients in many locations can together exceed the limits. On the Workers Free plan, a request
has 10 ms of CPU time, so a very large tool list can stop the check. The page then points to the command-line tool.

### robots.txt evaluation — 2026-12-23

`ai_crawlers_allowed` follows RFC 9309. All groups that name a crawler are combined; the
`*` groups apply only when no group names it. The longest matching rule wins, and `Allow`
wins a tie. `*` and `$` in patterns are supported. Rules are tested against the path and
query of the audited URL, so a rule for another part of the site does not count. Only
`Allow` and `Disallow` lines end a list of `User-agent` lines. Until 23 December the
wildcard group also applied to crawlers with their own group, so some sites lost 10
points.

### Score GitHub Action — 2026-12-13

The [agent-readability GitHub Action](https://github.com/110kc3/agent-readability-action)
lives in its own repository so it can be listed on GitHub Marketplace, which only
lists an `action.yml` at a repository root. It is a client of the free
`GET /api/score` and identifies itself with the User-Agent
`agent-readability-score-action`. It does not run `worker/audit.js`, which depends on
Cloudflare's `HTMLRewriter`; the published grade stays the single source. Changes to
the score response shape (`ok`, `score`, `letter`, `passed`, `total_checks`, `checks`,
`code`) must stay compatible with that client.

### Scheduled registry scoring — 2026-10-03

The weekly runner sends `Authorization: Bearer <DASHBOARD_TOKEN>` and
`X-Registry-Score: 1` to `/api/score`. Only this explicit mode bypasses the public
60-uncached-audits/hour/IP allowance. It requires an exact normalized URL match
in the deployed registry, checked before cache lookup or host-alias rewriting.
URL validation still applies. Cookies, query credentials and User-Agent strings
do not authorize this mode. The operations bearer is never passed to audit targets.

The runner requires an HTTPS service URL and refuses redirects when carrying the
bearer. It validates responses, reports refreshed/retained/missing counts and
keeps a failed listing's previous score and original date. Runs with unexplained
failures exit nonzero. `health.yml` publishes successful updates before its final failure step;
its push-retry path authenticates and reports failures too. Newly committed URLs
not yet deployed fail explicitly and can be scored after their deployment.

### Weekly liveness strikes — 2026-10-21

`scripts/check-liveness.mjs` counts at most one failure per listing URL in each
UTC week (Monday through Sunday). Three consecutive observed weeks are required
for delisting. Manual reruns and push retries in the same week retain the count.
A successful check, changed listing URL or missed week resets the streak.

The public `health.json` remains a slug-to-number map. `health-weeks.json` records
the exact URL and Monday date behind each count; both files are committed by the
health workflow. The initial dates come from the October 19 liveness report.
Undated legacy state starts a new streak rather than risking premature removal.
Each probe releases its response body and clears its timeout on both success
and failure. Obsolete local reports are removed when no listing is failing.
A prepaid watch is also swept at most once per UTC week, so a manual rerun spends no credit.
When a push is rejected, the retry restores the traffic reading and both probe results after
the reset; it does not measure them again.
Scoring remains independent: an inaccessible site receives no invented grade,
and retained grades keep their dates.

### Scoring failures that fail the run — 2026-11-18

The weekly health run failed every week from October onward because any single
scoring miss failed it. A red run had become normal, which helped a 19-day deploy
outage go unnoticed. On 16 November, 10 of the 13 misses were transient HTTP 502/503
responses from `/api/score` for sites that passed liveness and scored normally two
days later.

`scripts/score-listings.mjs` therefore retries every first-pass failure once after a
30-second pause (`SCORE_RETRY_DELAY_MS` overrides it, for tests). A failure that
remains is *explained* when `health.json` already records a liveness strike for that
listing; the liveness step runs first. Since 30 December it is also *explained* when the site
fails a direct request from the runner at that moment: `autotasker` passed liveness on
28 December, then returned HTTP 502 to both scoring attempts and failed the run. A site that
answers directly while our score fails still counts as our fault. The run fails when any remaining failure is
unexplained, or when explained failures exceed a quarter of all listings, which
points to a problem on our side rather than on the targets. The job summary always
lists every remaining failure with its HTTP status and the Worker's error `code`, and
`GITHUB_OUTPUT` reports both `complete` and `acceptable`.

Each failure line also names the cause since 26 December. For `audit_failed` it gives the
error of the audited site, for example `HTTP 502 audit_failed: HTTP 429`. For an answer that
did not come from the Worker code it gives the Cloudflare error number, for example
`HTTP 503 cloudflare error 1102` (Worker resource limit). Every 503 that the Worker code
returns has a JSON `code`, so a 503 without one comes from the platform. The registry check
in `/api/score` compares stored URLs as text. It parsed every listing URL before, which used
CPU time that grew with the registry.

### x402 catalog parts — 2026-12-22

Cloudflare rejects static assets over 25 MiB. The x402 Bazaar mirror reached 27.2 MB
in compact JSON (51,268 endpoints), so the 14 and 21 December refreshes stopped at the
size guard and the catalog stayed at its 9 December state. `scripts/catalog-parts.mjs`
now writes `api/x402/catalog.json` as a manifest (`count`, `fetched` and a `parts` list
with URL, count and first/last endpoint URL) plus `catalog-N.json` parts of at most
12 MiB of endpoints each, one endpoint per line, sorted by URL. Parts that are no longer
needed are deleted. The search index `api/x402/index.json` remains one file; it was
14.3 MB at 52,403 endpoints. The fetch script checks the index size before it writes any
file, so an oversized index fails only the `continue-on-error` catalog step and leaves the
previous catalog published, instead of failing the build in the health commit. The x402
page links the manifest and every part, and its schema.org `Dataset` lists one
`DataDownload` per part. The fetch reads at most 200 pages of 1,000 endpoints;
the earlier 60-page bound would have cut the catalog off without an error. The offset follows
the number of endpoints received, because the API may return shorter pages than requested.
A result below 90% of the reported total fails the step and leaves the previous catalog.

### MCP catalog parts and complete refresh — 2026-12-30

The MCP catalog stood still from 7 September to 30 December. The fetch read every version of
every server and stopped at 1,000 pages; the step is `continue-on-error`, so the weekly run
hid the failure. The fetch now asks the registry for `version=latest`, follows the cursor to
the end and tries each page four times. The published catalog went from 16,526 to 81,703
endpoints. `api/mcp/catalog.json` is therefore a manifest with `catalog-N.json` parts, as for
x402, with the entries under `servers`. `stats.json` no longer counts superseded versions,
because the fetch does not read them.

`scripts/catalog-age.mjs` is the last step of the weekly run. It fails the run when the
published x402 or MCP catalog is 14 or more days old, so one missed week is tolerated.

### Catalog search over text — 2026-12-30

Search parsed the whole index and scored every row. On 30 December this exceeded the Worker
CPU limit (Cloudflare error 1102) for 13 of 15 x402 queries and 4 of 15 MCP queries.

`worker/catalog-text.js` keeps the index as text. `index.json` is still valid JSON, but it
has one row per line and only ASCII characters (other characters are `\u` escapes), which
halves its memory. A search finds the lines that contain the required prefix of a term with
one regular expression, and parses and scores only those lines. The prefix is the shortest
one that `strength()` accepts, so a query within the row limit returns the same results as
a full scan. Both fetch scripts must write the index with `serializeSearchIndex`.

At most 3,000 rows per term are scored. For a broader query, rare terms choose the rows and
common terms only rank them. If every term is common, rows with a field that starts with the
term come first. Such an answer has `total_is_minimum: true`, and its order covers only the
scored rows.

Since 1 January 2027 filters take part in the choice of rows. A `host`, `transport`, `auth`, `chain`
or `method` filter that matches at most 3,000 rows selects them all, so the answer is complete. For
more common filters, the limit counts only rows that pass every filter. Before, the limit came first:
`q=server&transport=sse` found 11 of 215 servers. A stem counts only at the start of a word, as in
`strength()`; `observatory` used 2,367 of the 3,000 rows for `server`. The word-start check comes after
the stem in the pattern, because a look-behind at the front made a search up to 47 times slower.
`max_price` follows the same rule: the search reads the price from the end of each line, without parsing
the row, and the limit counts only rows within the price.

### Registration question — 2026-12-30

Registration accepts two optional answers: `blocker` and `follow_up_ok`. The issue form asks
the same questions. The answers stay in the public issue and are never written to a listing.
An unknown answer is ignored, so the question cannot reject a registration.
`scripts/survey.mjs` owns the answer list; `node scripts/survey-report.mjs YYYY-MM-DD` counts
accounts per answer with the `gh` login. An answer can come from an agent, so it selects what
to test and does not prove demand.

### Search pages offer test — 2026-12-30

`search-pages.html` describes a service that does not exist, says so, and takes no payment. The
registration reply links to it through 20 January 2027; `scripts/offer-test.mjs` owns the dates and
limits, and the line then disappears without a change. Two actions are counted:

- a `[demand-check]` issue, per GitHub account. The registration workflow ignores that prefix;
- the deposit button, which sends `POST /api/deposit-interest`. A GET is refused and not counted,
  because crawlers follow links. The endpoint stores nothing except normal telemetry. Clicks are
  not people: a script can send the request too.

`node scripts/offer-report.mjs` prints the result. The page is `noindex` and is in no sitemap,
`llms.txt` or MCP tool. Remove the page, endpoint and form when the test is decided.

### What must not stop a registration — 2026-12-30

- The deploy runs the full tests, and some of them read the weekly catalog data. Bad data would stop
  the publication of every new listing. The weekly run therefore tests refreshed catalogs before the
  commit and keeps the published ones if a test fails. The catalog age alarm reports a lasting fault.
  A push retry reuses the tested files and does not download them again.
- `scripts/submission-json.mjs` reads the listing. If the fenced block is not valid JSON, it tries the
  text from the first `{` to the last `}`. In December three valid listings were rejected only for
  their code marks or a trailing note. The listing still has to pass every check.
- The answer for a missing title prefix must accept the form sections after the JSON. A new question in
  `register.yml` needs a case in `scripts/workflows.test.mjs`.

### Sites that answer 402 or 403 — 2026-12-30

Owner decision. HTTP 402 is the correct answer of a paid service, so it counts as a normal answer.
HTTP 403 is accepted with `page_check: "not_verified"`: the site exists, but we could not see the page.
Of five sites refused in December, three answered 403 to a GitHub runner and 200 to another network.
All other answers of 400 and above still fail. `scripts/url-check.mjs` owns the rule:

- registration and the weekly liveness check use `livenessError`, which accepts 402 and 403;
- the weekly check adds or removes `page_check` when the answer changes. A failed check leaves it;
- scoring cannot grade such a page. The failure is *explained* when the audit reports HTTP 402 or 403,
  or when the direct check fails under the strict `pageError`. The 25% limit still applies.

`page_check` is server-set and has no relation to the paid `verified` tier.

## Data stores

One KV namespace (`PAYMENTS`), three prefixes, chosen so each read is cheap:

| Prefix | Holds | Why this shape |
|---|---|---|
| `x402:nonce:` | spent/reserved payment authorizations | reserve-before-settle beats a concurrent replay |
| `x402:intent:` | settlement attempts not yet in the ledger, 400 days | written before `/settle`, so a timeout or KV error cannot hide a charge |
| `revenue:` | settlement records **in KV metadata** | one `list()` returns every record — no N gets, and no read-modify-write to lose writes to a race |
| `stats:` | cached analytics rollup | keeps the SQL API off the hot path |
| `probe:v1:` | one endpoint's last probe, 60s | courtesy to the endpoint being probed, not speed for us — a burst of callers becomes one request |
| `probe:hist:v1:` | per-endpoint probe history, 180d | the Worker cannot commit, and a 24,741-entry file rewritten weekly is a megabyte of git churn for data that changes by the minute |

The free score also keeps `score:v2:` (cached grades, 1h) and `score:rl:` (per-IP hourly
counter) in this namespace. Both writes are best effort, because KV rejects more than
about one write per second to one key and a rejected write must not lose a grade. Each
Worker isolate therefore also counts in memory and enforces the higher of the two
numbers; its next successful write carries the increments KV refused. The limit is exact
within one isolate and approximate across isolates.

Analytics Engine holds per-request telemetry: bucketed path, classified client type, method, status class, truncated user-agent, ASN, **hostname**, and the listing slug for listing pages and reports. **No IP addresses.** Client type is inferred from a self-reported user-agent, so it is a traffic-shape signal, not an identity claim — `/api/stats.json` says so in its own payload.

Hostname is recorded because every host attached to this Worker serves the same paths, so a path bucket can never answer "is the umbrella getting traffic" or "is anyone still arriving on the retired host". It is `url.hostname`, not `url.host`: Cloudflare answers on 8443/8080 too, and the port turned three port-scanner targets into phantom hosts holding real traffic.

## Hosts

One Worker, four hostnames, and each owns a disjoint set of paths so every document has exactly one address:

| host | owns | everything else |
|---|---|---|
| `index.percall.dev` | canonical — the index, its APIs, all static assets | — |
| `router.percall.dev` | `/` (retirement notice), `/api/watch/sweep` (private fulfilment) | 308 → canonical |
| `percall.dev` | `/` (the portfolio page) | 308 → canonical |
| `www.percall.dev` | `/` → 308 to the apex | 308 → canonical |
| `index.kc-it.pl` | nothing (retired) | 308 → canonical |

Two rules keep this from breaking, both learned by breaking it:

The four retired purchase paths bypass host redirects and answer 410 at the
requested URL on every attached host.

- **A Worker cannot fetch its own hostnames** — Cloudflare answers 522, and a *paid* audit that settles and then 502s is how that was found. Every attached host must therefore be recognised by `canonicalTarget()` and `selfTerms()`, which read `host_aliases` **plus `router_host`** from config rather than a hand-copied list, because copying it is how the bug arrived twice.
- **A host whose root is a page must map to that page, not to `/`.** `percall.dev/` resolves to `/apex.html` and `router.percall.dev/` to `/router.html`. Mapping either to `/` audits the *index* and publishes the score under the other host's name — grading one page and labelling it another, which is precisely the defect this service is sold to detect.

## Failure posture

Every optional capability degrades to an explicit, machine-readable refusal rather than a guess or a silent free ride:

| Missing | Response |
|---|---|
| receiving address / asset | `payments_not_enabled` (503) |
| CDP credentials on a `cdp` rail | `payments_not_enabled` (503) |
| `DASHBOARD_TOKEN` | `dashboard_not_enabled` (503) on the feed, 404 on the page |
| analytics credentials | `stats_not_enabled` (503) |
| listing URL dead 3 weeks running | delisted, page 404s |

### Issue lifecycle — 2026-12-02

Every automated issue closes without a human step. A registration issue whose
production page does not return HTTP 200 within the intake run stays open with a
"deployment pending" comment; each successful deploy then re-checks every open
`[register]`, `[update]`, `[upgrade]` and `[remove]` issue whose bot comment names a
listing, and closes it once the page returns HTTP 200, or HTTP 404 for a removal. A failed deploy
keeps one "Deployment failure" incident open until the next successful deploy. The
incident is assigned to the repository owner so GitHub notifies them; while it stays
open, a failing deploy comments with an owner mention once the last bot alert is at
least 24 hours old. Two outages (19 and 7 days) went unnoticed with an unassigned
incident open.
The intake run retries the deploy dispatch up to five times. If dispatch still fails,
the issue receives the same "deployment pending" comment so the next successful deploy
closes it; on 6 December a single HTTP 502 from the dispatch API left #487 open with
no reply although its listing was committed and later published.
GitHub can also drop the `issues: opened` event entirely: #239 (7 November) never
started a registration run and sat open for a month. `register.yml` therefore also
accepts `workflow_dispatch` with an `issue_number`, loads that issue from the API
(refusing closed issues, pull requests and titles without a registration prefix) and
processes it exactly like an opened event. The deploy sweep dispatches it for any open
registration issue older than 30 minutes with no bot comment. The "will be retried" comment,
posted when ten pushes failed, does not count as an answer, so the sweep keeps that promise.
Title prefixes match in any letter case.

An issue without a title prefix is never registered. When its body is only listing JSON
(bare or in the issue form layout), the `load` job replies that the prefix is missing and
closes the issue as "not planned". Before 26 December such issues stayed open with no
answer (#770, #776, #794, #795, #797). Any other issue without a prefix gets no reply. The
deploy sweep does not look for unprefixed issues. To answer an old one, dispatch
`register.yml` with its number.

The push loop re-runs `process-issue.mjs` on fresh `main`. If that run rejects the request
(for example, another issue took the slug first), the step sets `rejected=true` and the
submitter gets the rejection from `result.md`. A request that changes nothing, such as a
repeated identical `[update]`, is treated as already applied.

The 22 December bug review found that recovery could process an issue twice or retry it
forever. `register.yml` therefore runs in two jobs. The `load` job reads the issue and
decides whether there is work: it skips anything that is not an open issue with a
`[register]`, `[update]`, `[upgrade]` or `[remove]` title prefix (a prefix rather than a
label, because API submitters without write access cannot set labels). A dispatched run
also skips an issue that already has a bot reply. If a commit naming `(#N)` reached
`main` after the issue was opened, the run posts "Already processed" and closes the issue,
so a lost reply can never cause a second, false rejection. Runs share a per-issue
concurrency group, and dispatched runs are named `Recover issue #N`. The sweep does not
dispatch while such a run is queued or running. After three recovery runs it stops,
adds the `needs-owner` label, assigns the owner and mentions them. The sweep skips
every issue that carries `needs-owner`.
A `[remove]` issue carries `{"slug": "..."}`. `process-issue.mjs` applies the same
ownership rule as `[update]`: only the listing's `github_user` or the repository
owner may remove it. The script deletes the listing file and the intake run verifies
that the page returns HTTP 404. Nothing republishes a removed listing; only a new
`[register]` issue adds it again. A rejected `[remove]` (wrong account, unknown slug or no
usable JSON) is not closed: removal is promised for curated listings and catalog entries
too, and those belong to the owner account. The reply explains the handoff, and the issue
gets the `needs-owner` label and the owner as assignee. The slug's entries in `scores.json`, `health.json`
and `health-weeks.json` are deleted too, because those files are served publicly;
liveness delisting keeps them.
Weekly liveness reports are posted as closed records because strikes and delisting
are applied by the workflow itself; posting one also closes any older open report.

Published-surface claim tests read the homepage template rather than the generated
homepage, because the generated page includes publisher-written listing text. A
listing describing "SHA-256 checks" blocked every deploy from 25 November to
2 December.

## Dashboard privacy

The revenue dashboard is the one surface that is not public, and the **page** is gated rather than only the data behind it. An unauthorized request gets the ordinary 404 — not a 401 — so the dashboard's existence is not disclosed to anyone probing the site. `robots.txt` and the `noindex` meta are also present, but those are advisory; the 404 is the control.

Authorization accepts three forms, and `authorizeDashboard()` in `worker/revenue.js` is the single place that decides:

| Form | Used by |
|---|---|
| HttpOnly session cookie | the browser, after the first visit |
| `?token=` | that first visit only |
| `Authorization: Bearer` | programmatic callers of the feed |

A valid `?token=` is traded for an **HttpOnly, Secure, SameSite=Strict** cookie and the page strips the parameter from the address bar via `history.replaceState`, so the token stops travelling in URLs — and therefore in history, bookmarks and referrers. HttpOnly means page JavaScript can never read it. Token comparison is length-independent, so a wrong guess leaks nothing by timing.

The page asset is still uploaded (the Worker must be able to fetch it from the `ASSETS` binding to serve authorized users), which is safe because `run_worker_first = true` routes every request through the Worker first — the binding is not independently reachable.

## Testing

`node --test scripts/*.test.mjs` — no framework, no dependencies.

Use the explicit glob, **not** `node --test scripts/`: Node 22 resolves a bare directory argument as a module and fails before running anything.

The Worker modules are deliberately free of Cloudflare-only globals *at import time*, so they run under plain Node. Paths that genuinely need the runtime — `HTMLRewriter` in the audit, the ASSETS binding — are exercised with `wrangler dev` instead. The x402 rejection paths all resolve before any network call, so they run fully offline; a network call escaping the gate would fail loudly.
