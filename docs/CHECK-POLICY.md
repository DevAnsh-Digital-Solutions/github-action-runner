# Check Policy

This is the source of truth for when each check runs and whether it blocks
a PR. Composite actions and the reusable workflow (`central-ci.yml`) must
implement defaults that match this table. If you change a default, update
this file in the same PR.

| Check | Runs on | Blocking? |
|---|---|---|
| Lint | Every PR, all target branches | Blocking |
| Unit tests | Every PR, all target branches | Blocking |
| Coverage threshold | Every PR, all target branches | Blocking |
| Secret scan | Every PR + push to `main` | Blocking |
| Dependency scan (SCA) | Every PR + nightly on `main` | Blocking on HIGH/CRITICAL |
| SAST | PRs targeting `main`/`release/*` + nightly | Blocking on CRITICAL, advisory below |
| IaC scan | PRs touching IaC paths only | Blocking |
| LLM PR review | PRs, on the branches a consumer opts in (recommended: targeting `main`) | Advisory — never blocking |
| Notion ticket link | PRs, where a consumer opts in (`enable_notion_ticket`, default off) | Advisory by default; blocking on a missing ticket only with `notion_require_ticket`. The AI's per-criterion verdict is advisory — never blocking |
| SBOM generation | Push/tag on `main` | Non-blocking artifact |

## Why each row is scoped the way it is

**Lint, unit tests, coverage threshold** run on every PR against every
target branch and block merge. These are cheap, deterministic, and catch
the class of bug or regression that should never reach any branch,
including short-lived feature branches. There's no scope where skipping
them is safe.

**Secret scan** runs on every PR and on push to `main`. A leaked secret is
damaging the moment it lands in history, not just when it reaches `main`,
so PRs are covered too. The push-to-`main` trigger catches anything that
slips in via a route that bypasses PR review (e.g. a direct push with
admin override).

**Dependency scan (SCA)** blocks on HIGH/CRITICAL findings on every PR, plus
a nightly run on `main`. PR-time scanning stops a vulnerable dependency
from being introduced; the nightly run catches vulnerabilities newly
disclosed in dependencies that were already merged and clean at the time.
Only HIGH/CRITICAL block, so the check doesn't become noisy enough to get
ignored.

**SAST** is scoped to PRs targeting `main`/`release/*`, plus nightly, because
static analysis is comparatively slow and most valuable at the point code
is about to become shippable. Feature-branch iteration stays fast; the
check still runs before code reaches a branch that matters. Only CRITICAL
findings block — everything else is advisory so the check doesn't stall
merges on findings that need human judgment to triage.

How this is implemented (`enable_sast`, Semgrep Community Edition):

- **CRITICAL means Semgrep's `ERROR`.** Semgrep rates findings ERROR, WARNING
  or INFO and has no level above ERROR, so `sast_fail_on` defaults to `ERROR`.
  WARNING and INFO findings are shown (table, annotations, ⚠️ in CI Result) and
  never block unless a consumer lowers `sast_fail_on`.
- **Trigger scope is the consumer's.** `enable_sast` defaults to `false`; the
  PR-to-`main`/`release/*` scope and the nightly run are expressions and a
  `schedule:` job in the consumer's `ci.yml` (architecture rule 4), shown in
  README Scenario 9.
- **A scan that did not run is not a pass.** A ruleset that cannot be
  downloaded, Semgrep exiting non-zero, or 0 files scanned fails the check with
  a message that says it is an infrastructure or configuration problem, not a
  finding.

**IaC scan** runs only on PRs that touch IaC paths, and blocks. Scoping to
touched paths keeps the check cheap and relevant; it blocks because
infrastructure misconfiguration (e.g. an open security group) is as
consequential as an application bug and deterministic to detect.

**LLM PR review** runs only on pull requests, only where a consumer opts in
(`enable_llm_review`, default `false`), and is always advisory, never
blocking. Which target branches get it is one expression in the consumer's
own `ci.yml` (for example `github.base_ref == 'main'`), so the central
workflow stays branch-agnostic. The recommended scope is PRs targeting `main`
(the PRs that matter most, and the cost stays bounded), but a repo may enable
it for every branch or any subset. LLM output is non-deterministic — gating
merges on it would make CI flaky and erode trust in the check. It reviews the
PR diff together with the lint, unit-test and coverage results, and posts one
comment. A missing or rejected `AI_TOKEN` is reported by a separate
token-check job and fails only that LLM job; no other check is affected.

**Notion ticket link** runs only on pull requests, only where a consumer opts
in (`enable_notion_ticket`, default `false`). Whether a PR names a ticket that
exists in the database is deterministic, so a consumer may make it blocking
(`notion_require_ticket: true`); by default a missing ticket is a warning. A
setup problem (missing or rejected `NOTION_TOKEN`, database not shared with
the integration, ambiguous ID property) always fails, because it will not fix
itself and would otherwise hide the check. Notion being unreachable fails only
when a ticket is required (fail-open while advisory). The comparison of the
diff against the ticket's acceptance criteria is done by the LLM, so it is
part of the LLM PR review and is advisory like the rest of it. On public
repos the ticket's content is kept out of comments, summaries and artifacts
by default (`notion_ticket_details: auto`). The ticket comment (laid out as a
PR template) is posted by the deterministic job; the AI review only fills in
its Description and tests, which never affect the check's result.

**SBOM generation** runs on push/tag to `main` and produces a non-blocking
artifact. It's a compliance/traceability output, not a gate — generating it
after merge, on the code that actually shipped, is more meaningful than
generating one for every in-flight PR.

## Language specifics (Phase 2: Python)

The table above is language-independent; each composite action dispatches on
`language` internally, so blocking behavior and trigger scope are identical
for `js`/`ts` and `python`. What differs is the tool behind each check and
what it needs from the project:

| Check | Python tool | Needs from the consumer project | Fails (blocking) when |
|---|---|---|---|
| Lint | `ruff check` (SARIF) | `ruff` in `requirements.txt` / pyproject extras | any ruff finding; ruff crashing or a bad config is reported as a crash, not a finding |
| Unit tests | `pytest` | `pytest` installed; at least one collectable test | a test fails or errors; no tests collected; pytest missing |
| Coverage | `pytest-cov` → Cobertura XML | `pytest-cov` installed; `[tool.coverage.run] source` set so tests themselves aren't counted | lines coverage < `coverage_threshold` (input, default 80); no report produced |
| Secret scan | Gitleaks | nothing | any finding (unchanged from js/ts) |
| Dependency scan | `osv-scanner` | exact-pinned `requirements.txt`, `poetry.lock` or `Pipfile.lock` | a finding at/above `severity_threshold` (default HIGH); no dependency file present |
| SAST | Semgrep CE (`p/python`) | nothing: no installed dependencies | a finding at/above `sast_fail_on` (default ERROR); a ruleset that cannot be downloaded; 0 files scanned |

Notes specific to the dependency scan:

- `osv-scanner` reads `requirements.txt` literally and does not resolve
  version ranges, so a requirements file must pin exact versions, transitive
  dependencies included (for example from `pip freeze`), to be scanned
  fully. A lockfile is better.
- The scan's own findings table (Severity | Package | Installed |
  Vulnerability | Fixed in, highest first) is the same for every language.

## General rationale

Deterministic tools block; non-deterministic (LLM) tools comment only.
Expensive or slow checks are reserved for `main`-targeting PRs so
feature-branch iteration stays fast.
