# Agent-readability score GitHub Action

`action/` is a JavaScript GitHub Action that grades a deployed URL with the free
`GET /api/score` endpoint and can fail a workflow below a score threshold. It was
selected by the owner on 2026-12-13 as a free distribution surface for builders;
it sells nothing and calls no paid endpoint.

## Usage

```yaml
name: agent-readability
on:
  pull_request:
  push:
    branches: [main]

jobs:
  score:
    runs-on: ubuntu-latest
    steps:
      - id: grade
        uses: 110kc3/seo/action@main
        with:
          url: https://your-site.example
          min-score: 55
      - run: echo "Scored ${{ steps.grade.outputs.score }} (${{ steps.grade.outputs.letter }})"
```

Point `url` at a deployed page: production, or the preview URL emitted by an
earlier deployment step. The service fetches that URL over the internet; it
cannot see files in the pull request.

| Input | Default | Meaning |
|---|---|---|
| `url` | required | Absolute http(s) URL to score. |
| `min-score` | `0` | Fail when the score is below this whole number; `0` never fails on the score. |
| `check-set` | `v2` | `v2` scores 20 checks, `v1` the original 13. |
| `fail-on-service-error` | `false` | Fail instead of warning when the service is rate limited, unreachable or answers 5xx. |
| `api-base` | `https://index.percall.dev` | Scoring service; must be https. |

Outputs: `score`, `letter`, `passed`, `total-checks`, `score-url`. The step
summary lists failing checks by weight, each linked to its free guide under
`/checks/`.

## Behaviour

- An unreachable target (`audit_failed`) or an invalid URL fails the step: that is
  a finding about the site or the configuration.
- A rate limit (60 new audits per IP per hour), network error or 5xx from the
  service only warns by default, so an outage of this service does not block
  someone else's pull request.
- Results are cached by the service for up to an hour per URL and check set, so a
  re-run straight after a deployment can report the previous grade.
- The score measures technical checklist coverage, not AI visibility, referrals or
  successful agent tasks. The summary repeats the service's interpretation text.

## Design

The action calls the live endpoint rather than running `worker/audit.js` locally:
the audit parses HTML with Cloudflare's `HTMLRewriter`, which Node lacks, and a
local copy would also drift from the published grade. The action has no
dependencies, so `uses: 110kc3/seo/action@<ref>` runs straight from the
repository checkout. `action/` is excluded from the static-asset upload in
`.assetsignore`.

Pure logic lives in `action/score-check.mjs`; `action/main.mjs` only reads the
environment, writes `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY`, and sets the exit
code. `scripts/score-action.test.mjs` covers input validation, response
classification, the threshold, summary escaping, output-injection safety, the
metadata/input agreement and end-to-end runs of the entry point with a stubbed
`fetch`.

## Marketplace

GitHub Marketplace lists only repositories whose root holds a single
`action.yml` and that contain no workflow files, so this repository cannot be
listed as it is. Listing needs a separate public repository holding a copy of
`action/` and a release tag; that is an owner decision and has not been made.
Until then, reference the subdirectory path shown above, ideally pinned to a
commit SHA.
