# github-action-runner

Shared CI for every repository in the **DevAnsh-Digital-Solutions** org.

You add **one small file** (`.github/workflows/ci.yml`) to your repo, switch on
the checks you want, and get:

| Check | What it does | Blocks the merge when… |
|---|---|---|
| **Lint** | Checks code style and common mistakes (ESLint / ruff) | it finds an error |
| **Unit tests** | Runs your tests (Jest, Vitest or pytest) | a test fails |
| **Coverage** | Measures how much code your tests run | it is below your threshold (default 80%) |
| **Dependency scan** | Looks for known security holes in your packages | a HIGH or CRITICAL one is found |
| **Secret scan** | Looks for passwords and keys committed by mistake | anything is found |
| **SAST** (optional) | Reads your code for insecure patterns such as command injection and weak crypto (Semgrep) | an **ERROR**-level finding is found (lower levels are shown, never block) |
| **AI review** (optional) | An AI model explains the results above and reviews the code in a PR comment | **never** — it only comments |
| **Notion ticket** (optional) | Finds the PR's Notion ticket and lists its acceptance criteria; with the AI review on, the AI checks each criterion against the code | only if you turn on `notion_require_ticket` and the PR names no ticket |

All the check logic lives here, so every repo gets the same behaviour, and fixes
reach everyone at once.

**Current version: `v1`** (= `v1.5.0`). Use `@v1` in your `ci.yml`.

---

## Contents

1. [Will it work for my repo?](#1-will-it-work-for-my-repo)
2. [First-time setup (5 steps)](#2-first-time-setup-5-steps)
3. [Pick your scenario (copy-paste)](#3-pick-your-scenario-copy-paste)
4. [Rules for combining checks](#4-rules-for-combining-checks)
5. [Setting up the AI review](#5-setting-up-the-ai-review)
6. [What your project must contain](#6-what-your-project-must-contain)
7. [Reading the results](#7-reading-the-results)
8. [All settings](#8-all-settings)
9. [Troubleshooting](#9-troubleshooting)
10. [Under the hood](#10-under-the-hood) (how it works, security, versions, contributing)

---

## 1. Will it work for my repo?

Check this first. If any row says **No**, the CI will not run for you.

| Your repo is… | Works? | Why / what to do |
|---|---|---|
| A **private** or **internal** repo in the DevAnsh-Digital-Solutions org | ✅ Yes | — |
| A **public** repo | ✅ Yes | This runner repo is public. Read the notes for public repos below. |
| A repo **outside the org** (personal account, another org, a fork in your account) | ✅ Yes | Any repo can call a public workflow. It runs on your Actions minutes with your own secrets. |
| Written in **JavaScript / TypeScript** | ✅ Yes | `language: js` or `ts` |
| Written in **Python** | ✅ Yes | `language: python` |
| Written in **Flutter / Unity** | ❌ Not yet | Accepted as a value, but every check stops with "not yet implemented". |
| Using **self-hosted Windows / macOS / ARM** runners | ❌ No | The tools are Linux x64 only. Use the default `ubuntu-latest`. |
| A **monorepo** (project in a subfolder) | ✅ Yes | Set `working_dir` (see [Scenario 7](#scenario-7-project-in-a-subfolder-monorepo)). |

Two smaller limits, only for the **AI review**:

- It does **not** run on PRs opened **from forks** or by **Dependabot**: GitHub does not give those PRs your secrets.
- It only runs on **pull requests**, not on plain pushes.

For **public** repos:

- PRs from forks get no secrets and a read-only token, so the AI review does
  not run and the CI Result comment cannot be posted. The result is still in
  the job summary.
- Keep `runner_label` on a GitHub-hosted runner. On a self-hosted runner, code
  from a stranger's fork PR would run on your machine.

---

## 2. First-time setup (5 steps)

**Step 1 — Check that Actions may use it.** Usually there is nothing to do,
because this runner repo is public. Only if your repo or org limits which
actions may run (Settings → Actions → General → **Actions permissions**), allow
`DevAnsh-Digital-Solutions/github-action-runner` and the actions from
`actions/` and `github/` that it uses.

**Step 2 — Make sure your project has what the checks need.** For example, a
committed lockfile and a test runner. The short list is in
[section 6](#6-what-your-project-must-contain).

**Step 3 — Add the CI file.** Create `.github/workflows/ci.yml` in your repo
and paste one of the [scenarios below](#3-pick-your-scenario-copy-paste).
[Scenario 1](#scenario-1-all-checks-on-every-pr-recommended-start) is the
usual starting point. Keep its `permissions:` block exactly as it is — all
four lines are required, or nothing runs.

**Step 4 — Open a pull request.** The checks appear at the bottom of the PR as
`CI / ci / Lint`, `CI / ci / Unit Test`, and so on. Click **Details** on any of
them, then **Summary**, to see tables of what was found.

**Step 5 (recommended) — Make the checks required.** Settings → Branches →
add a rule for `main` → *Require status checks to pass* → tick the `CI / …`
checks you want to block merges. Don't tick the AI review checks: they are
advice only.

---

## 3. Pick your scenario (copy-paste)

**Fastest start: copy a starter template.** Each is a complete, commented
`ci.yml` that follows the org policy (Scenario 9 below) and already includes
[cancel old runs](#cancel-old-runs). Copy it to `.github/workflows/ci.yml` and
change the lines marked `CHANGE ME`.

| Project | Template |
|---|---|
| TypeScript | [templates/ci-ts.yml](templates/ci-ts.yml) |
| JavaScript | [templates/ci-js.yml](templates/ci-js.yml) |
| Python | [templates/ci-python.yml](templates/ci-python.yml) |

Want something smaller? Every scenario below is a complete `ci.yml`. Change
`language:` to `js`, `ts` or `python`.

| # | Scenario | Lint | Tests | Coverage | Dep. scan | Secret scan | AI review |
|---|---|:-:|:-:|:-:|:-:|:-:|:-:|
| 1 | [All checks on every PR](#scenario-1-all-checks-on-every-pr-recommended-start) | ✅ | ✅ | ✅ | ✅ | ✅ | – |
| 2 | [Lint only](#scenario-2-lint-only) | ✅ | – | – | – | – | – |
| 3 | [Tests and coverage only](#scenario-3-tests-and-coverage-only) | – | ✅ | ✅ | – | – | – |
| 4 | [Security only](#scenario-4-security-only) | – | – | – | ✅ | ✅ | – |
| 5 | [All checks + AI review on every PR](#scenario-5-all-checks--ai-review-on-every-pr) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 6 | [AI review only on PRs into `main`](#scenario-6-ai-review-only-on-prs-into-main) | ✅ | ✅ | ✅ | ✅ | ✅ | `main` only |
| 7 | [Project in a subfolder (monorepo)](#scenario-7-project-in-a-subfolder-monorepo) | ✅ | ✅ | ✅ | ✅ | ✅ | – |
| 8 | [Different checks per branch](#scenario-8-different-checks-per-branch) | ✅ | `main` | `main` | `main` | ✅ | `main` |
| 9 | [Org-recommended full setup (PR + push + nightly)](#scenario-9-org-recommended-full-setup) | ✅ | ✅ | ✅ | ✅ + nightly | ✅ + push to `main` | `main` |

> **Good to know:** every check is **on by default** except the AI review.
> So write `false` for the checks you *don't* want.

### Scenario 1: all checks on every PR (recommended start)

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts            # js | ts | python
      coverage_threshold: 80  # minimum % of lines your tests must run
```

### Scenario 2: lint only

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_lint: true
      enable_unit_test: false
      enable_coverage: false
      enable_dependency_scan: false
      enable_secret_scan: false
```

### Scenario 3: tests and coverage only

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: python
      enable_lint: false
      enable_unit_test: true
      enable_coverage: true     # needs enable_unit_test: true
      enable_dependency_scan: false
      enable_secret_scan: false
      coverage_threshold: 70
```

Want tests **without** a coverage gate? Set `enable_coverage: false`.

### Scenario 4: security only

Secret scan and dependency scan on every PR. Nothing else.

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_lint: false
      enable_unit_test: false
      enable_coverage: false
      enable_dependency_scan: true
      enable_secret_scan: true
```

### Scenario 5: all checks + AI review on every PR

First add the `AI_TOKEN` secret ([section 5](#5-setting-up-the-ai-review)).

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_llm_review: true
      llm_provider: gemini           # see section 5 for OpenAI, Claude, others
      llm_model: gemini-2.5-flash
    secrets:
      ai_token: ${{ secrets.AI_TOKEN }}
```

### Scenario 6: AI review only on PRs into `main`

Same as Scenario 5, but the AI review only runs when the PR **targets** `main`.
PRs into other branches still get all the normal checks.

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: python
      enable_llm_review: ${{ github.base_ref == 'main' }}
      llm_provider: openai-compatible
      llm_model: gpt-4o
    secrets:
      ai_token: ${{ secrets.AI_TOKEN }}
```

Other ways to pick branches — replace the `enable_llm_review` line:

| You want the AI review on PRs into… | Write |
|---|---|
| every branch | `enable_llm_review: true` |
| one branch, e.g. `develop` | `enable_llm_review: ${{ github.base_ref == 'develop' }}` |
| a few branches | `enable_llm_review: ${{ contains(fromJSON('["main","develop"]'), github.base_ref) }}` |
| every `release/…` branch | `enable_llm_review: ${{ startsWith(github.base_ref, 'release/') }}` |

The same trick works for **any** `enable_…` flag.

### Scenario 7: project in a subfolder (monorepo)

If your code is in, say, `services/api/` instead of the repo root:

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  api:
    name: API
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      working_dir: services/api
```

Two projects in one repo? Add a second job (for example `web:` with
`working_dir: apps/web`). Give each job a different name.

### Scenario 8: different checks per branch

Quick checks on feature branches, everything on PRs into `main`:

```yaml
name: CI

on:
  pull_request:

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  ci:
    name: Checks
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_lint: true                                       # every PR
      enable_secret_scan: true                                # every PR
      enable_unit_test: ${{ github.base_ref == 'main' }}      # PRs into main
      enable_coverage: ${{ github.base_ref == 'main' }}       # PRs into main
      enable_dependency_scan: ${{ github.base_ref == 'main' }}
      enable_llm_review: ${{ github.base_ref == 'main' }}
      llm_provider: gemini
      llm_model: gemini-2.5-flash
    secrets:
      ai_token: ${{ secrets.AI_TOKEN }}
```

> The org's [check policy](docs/CHECK-POLICY.md) asks for lint, tests and
> coverage on **every** PR. Use this scenario only if your team agrees, and
> make sure everything reaching `main` gets the full set.

For rules that depend on both the event and the branch, see
[policy job pattern](#policy-job-pattern-advanced).

### Scenario 9: org-recommended full setup

This matches [docs/CHECK-POLICY.md](docs/CHECK-POLICY.md): all checks on
every PR, AI review and [SAST](#sast-code-scan) on PRs into `main` or
`release/*`, secret scan again after merging to `main`, and a nightly
dependency scan and SAST run (to catch newly published vulnerabilities and
newly added rules in code that was already merged).

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '0 3 * * *'   # every night at 03:00 UTC (runs on the default branch)

permissions:            # all four are required, even for checks you turn off
  contents: read
  security-events: write
  actions: read
  pull-requests: write

jobs:
  pr-checks:
    name: PR
    if: github.event_name == 'pull_request'
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      coverage_threshold: 80
      enable_sast: ${{ github.base_ref == 'main' || startsWith(github.base_ref, 'release/') }}
      enable_llm_review: ${{ github.base_ref == 'main' }}
      llm_provider: gemini
      llm_model: gemini-2.5-flash
    secrets:
      ai_token: ${{ secrets.AI_TOKEN }}

  after-merge-secret-scan:
    name: After merge
    if: github.event_name == 'push'
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_lint: false
      enable_unit_test: false
      enable_coverage: false
      enable_dependency_scan: false
      enable_secret_scan: true

  nightly-dependency-scan:
    name: Nightly
    if: github.event_name == 'schedule'
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: ts
      enable_lint: false
      enable_unit_test: false
      enable_coverage: false
      enable_dependency_scan: true
      enable_secret_scan: false
      enable_sast: true
```

#### Why a nightly run?

The `schedule:` trigger runs the **dependency scan** (and **SAST**, if you
turn it on, see [SAST](#sast-code-scan)) once a day, even when nobody pushes
any code.

- **The problem it solves:** security holes are found in popular packages
  every day. A package that was safe when you merged it last month can be
  listed as dangerous today. Your PR checks only run when code changes, so
  without a nightly run nobody would notice until the next PR.
- **Why daily:** new advisories are published continuously, and a daily scan
  means you hear about one within 24 hours. The scan takes about a minute, so
  it costs very little.
- **What it does:** it scans the lockfile on your **default branch** (usually
  `main`) and fails if it finds a HIGH or CRITICAL issue. Watch the *Actions*
  tab, or turn on GitHub's failed-workflow email notifications, so a red
  nightly run gets seen.
- **Changing the time:** `cron: '0 3 * * *'` means 03:00 **UTC** every day.
  For example, `'30 1 * * 1-5'` is 01:30 UTC on weekdays only. Runs can start
  a few minutes late when GitHub is busy.
- **Only the dependency scan and SAST run at night.** Lint, tests and coverage
  can't change unless code changes, so they don't need a nightly run, and the
  AI review never runs on a schedule. SAST runs nightly because Semgrep's
  rules are updated, so code that was clean last week can get a finding.
- **Good to know:** GitHub only runs schedules from the default branch, and
  pauses them in public repos after 60 days without activity.

The same reasoning is why the secret scan runs again on **push to `main`**:
it catches a secret that reached `main` without a PR, for example a direct
push by an admin.

#### Cancel old runs

When you push to a PR again while its CI is still running, the old run keeps
going and uses runner minutes for a commit nobody cares about any more. Add
this block to your `ci.yml`, next to `permissions:`, to stop it:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true
```

- **On a PR:** every run of that PR shares one group, so a new push cancels
  the older run. The cancelled run shows as *Cancelled* (grey), not failed.
- **Push to `main` and nightly runs:** each gets its own group (`run_id`), so
  they are **never** cancelled, and every commit on `main` is still scanned.
- It lives in **your** `ci.yml`, not in the central workflow, because your
  repo owns its triggers. The starter templates already include it.

More language-specific examples: [docs/consumers/typescript.md](docs/consumers/typescript.md),
[docs/consumers/python.md](docs/consumers/python.md).

---

## 4. Rules for combining checks

| Rule | What happens if you break it |
|---|---|
| **Coverage needs unit tests.** Coverage reads the test run's report; it never runs tests itself. | The run stops at once with *"enable_coverage requires enable_unit_test"*. |
| **Your `ci.yml` must always grant all four permissions** (`contents: read`, `security-events: write`, `actions: read`, `pull-requests: write`) — even if you only use one check. GitHub checks every job's permissions *before* anything runs, including jobs for checks you turned off. Each job still only gets what it needs. | **Nothing runs.** The run fails at once with *"Invalid workflow file … is requesting 'pull-requests: write', but is only allowed 'pull-requests: none'"* (or the same for `security-events`). |
| **AI review needs** `AI_TOKEN` and `llm_model`. | The *AI Review (token check)* job fails with a message naming what's missing. Your other checks are not affected. |
| **AI review only runs on pull requests.** | On a push it is skipped with a notice. |
| **AI review reads every check that ran** (lint, tests, coverage, dependency scan, secret scan, SAST). | Checks you turned off show as "not run"; if all are off, it reviews only the code changes. |
| **Every check except the AI review, SAST and the Notion ticket is on by default.** | Leaving a flag out means *on*. Write `false` to turn a check off. The AI review, SAST and the Notion ticket are **off** until you write `true`. |
| **The Notion ticket needs** `notion_database_id` and the `NOTION_TOKEN` secret. | Without the ID, *Validate inputs* stops the run at once. Without the secret, the *Notion Ticket* job fails with a message saying how to add it. |
| **One check alone is fine.** Turning on just one check runs just that check. | — |

---

## 5. Setting up the AI review

The AI review sends the pull request's code changes, plus the results of the
other checks, to an AI model. It then posts **one comment** on the PR with
a verdict and a to-do list. It **never blocks** a merge.

### Step 1: get an API key and save it as a secret

1. Get a key from your provider (for example
   [Google AI Studio](https://aistudio.google.com/apikey) for Gemini, or
   [OpenAI](https://platform.openai.com/api-keys)).
2. In your repo: Settings → Secrets and variables → Actions → **New repository
   secret**.
3. Name: **`AI_TOKEN`**. Value: **only the key** — no quotes, no spaces.

### Step 2: choose the provider and model

Copy the two (or three) lines for your provider into `with:`:

| Provider | Lines to add |
|---|---|
| **Google Gemini** | `llm_provider: gemini`<br>`llm_model: gemini-2.5-flash` |
| **OpenAI** | `llm_provider: openai-compatible`<br>`llm_model: gpt-4o` |
| **Anthropic Claude** | `llm_provider: anthropic`<br>`llm_model:` *a Claude model name* |
| **Groq, OpenRouter, Mistral, DeepSeek, Together, Ollama, LiteLLM…** | `llm_provider: openai-compatible`<br>`llm_base_url:` *that provider's API address*<br>`llm_model:` *its model name* |

- `llm_model` has **no default**: write the exact name your provider uses.
- Only set `llm_base_url` for the last row. Do **not** set it for `gemini`,
  `anthropic` or plain OpenAI — a wrong address gives an HTTP 404.

### Step 3: turn it on and pass the secret

```yaml
    with:
      enable_llm_review: true      # or a branch rule, see Scenario 6
      llm_provider: gemini
      llm_model: gemini-2.5-flash
    secrets:
      ai_token: ${{ secrets.AI_TOKEN }}   # or replace the whole block with: secrets: inherit
```

Your `permissions:` block must include `pull-requests: write` (every scenario
above already has it).

### What happens on a PR

```mermaid
flowchart LR
    pre["AI Review (token check)<br/>key present? key accepted?"] -->|ok| rev
    lint["Lint"] --> rev
    ut["Unit Test"] --> rev
    cov["Coverage"] --> rev
    dep["Dependency Scan"] --> rev
    sec["Secret Scan"] --> rev
    sast["SAST (if on)"] --> rev
    rev["AI Review<br/>results + code changes → AI → one PR comment"]
```

1. **AI Review (token check)** runs first, in a few seconds. If the key is
   missing or wrong, it stops here with a clear message — before any code is
   sent anywhere.
2. All the other checks run as usual.
3. When they finish (**pass or fail**), **AI Review** sends their results and
   the code changes to the model and posts the comment. From the secret scan
   it only sends the rule name, file and line — **never the secret itself**.
   From SAST it sends the rule name, severity, file and line, not Semgrep's
   message.

### What the comment looks like

```text
🤖 AI review
Verdict: ❌ Needs changes — 2 high · 1 medium
AI model: gpt-4o via openai-compatible reviewed 5 of 6 changed file(s), 1 excluded by path.

| Check           | Result | Details                                  |
| Lint            | ✅     | no findings                              |
| Unit tests      | ✅     | 12 passed, 0 failed (12 total)           |
| Coverage        | ❌     | 66.67% lines vs 80% required             |
| Dependency scan | ❌     | 1 vulnerable finding(s): 1 high          |
| Secret scan     | ✅     | no secrets found                         |

1. Lint          ✅ Nothing to flag.
2. Unit tests    ✅ Nothing to flag.
3. Coverage
   - [ ] 🔴 High · src/multiply.ts — no tests cover this file
         💡 Fix: add a test that calls multiply()
4. Security (dependencies, secrets and code scan)
   - [ ] 🔴 High · requirements.txt — urllib3 1.26.4 has GHSA-q2q7-5pp4-w6pg
         💡 Fix: upgrade to 1.26.5 or later
5. Code review
   - [ ] 🟠 Medium · .github/workflows/ci.yml:4 — push trigger removed
         💡 Fix: …
```

- The **results table** and the **verdict** come from the real check results,
  not from the AI: if any check failed, the verdict is "Needs changes" no
  matter what the AI says, and a failed check is never shown as "Nothing to
  flag".
- The AI must turn every concern into a checkbox item, and must flag anything
  that looks like a credential as **High** — even if the code says it's fake.
- The **AI model** line says, once, which model read how many files. When no
  model was called (a docs-only or lockfile-only PR, or the secret scan left
  no report), it says *not called* and why. It also says how many files were
  withheld for a secret-scan finding and how many key-like values were masked.
- Each point is a **checkbox** you can tick as you fix it.
- There is **one comment per PR**. Each new push **edits** that same comment
  (it shows "edited"); GitHub does not send a notification for edits, and
  ticked boxes reset.
- The full review is also on the run's **Summary** page.

### Before using it on real projects

- **Your code leaves GitHub.** The PR's changes are sent to the provider you
  choose. Check that your clients' contracts allow that. Google's **free**
  Gemini tier may use what you send to improve its products; use a paid tier
  for private code.
- **Committed secrets are held back from the provider** (from `v1.4.1`):
  - every file the **secret scan** flagged is left out of what the AI sees,
    whole, and the comment says *N withheld because the secret scan flagged
    them*;
  - well-known key formats are **masked** everywhere before sending, even
    ones the scan missed: private keys, AWS keys, GitHub, Slack, Stripe,
    OpenAI and Anthropic tokens, Google API keys, JWTs, passwords in URLs, and
    quoted values assigned to names like `password`, `secret`, `token` or
    `api_key`. The comment says how many values were masked;
  - if the secret scan is **on but didn't finish** (or its report can't be
    read), the AI is **not called** and the comment says why.
- **Keep the secret scan on with the AI review.** With
  `enable_secret_scan: false`, only the masking above protects you, and it
  only knows common formats: a password in an unusual shape would be sent.
- **A secret that was reviewed before `v1.4.1`** went to your provider. If it
  was real, rotate it.
- **It costs money** per push on every reviewed PR. Limiting it to PRs into
  `main` (Scenario 6) keeps the cost down.
- **AI can be wrong.** Treat it as a second pair of eyes, never as the
  reason to merge.

---

## 6. What your project must contain

The CI uses **your** tools at **your** versions; it never installs extra ones.

**JavaScript / TypeScript**

| For | You need |
|---|---|
| any check | a committed lockfile: `package-lock.json`, `pnpm-lock.yaml` or `yarn.lock` |
| lint | an ESLint config file and `eslint` in `devDependencies` |
| unit tests | `jest` **or** `vitest` (not both) in `devDependencies` |
| coverage | Jest: nothing extra. Vitest: `@vitest/coverage-v8` |

**Python**

| For | You need |
|---|---|
| any check | `requirements.txt` (preferred) or `pyproject.toml` (with dev tools in a `dev` extra) |
| lint | `ruff` installed |
| unit tests | `pytest` installed and at least one `test_*.py` file |
| coverage | `pytest-cov` installed, and `[tool.coverage.run] source = ["src"]` |
| dependency scan | exact versions (`==`) for **every** package, e.g. from `pip freeze`, or a `poetry.lock` / `Pipfile.lock` |

**SAST** (both languages) needs nothing from your project: no lockfile, no
installed dependencies, no config. Semgrep reads the source files.

A minimal Python `pyproject.toml` that works:

```toml
[tool.ruff]
line-length = 100

[tool.pytest.ini_options]
testpaths = ["tests"]
pythonpath = ["src"]

[tool.coverage.run]
source = ["src"]
branch = true
```

---

## 7. Reading the results

| Where | What you see |
|---|---|
| **PR → checks list** | One line per check: ✅ passed, ❌ failed, ⊘ skipped (turned off), plus **CI Result** |
| **CI Result → Summary** | One table for the whole run: every check's outcome with its key numbers |
| **PR → conversation** | The AI review comment (if on) |
| **PR → Files changed** | Notes on the exact lines with problems (up to 15 per check) |
| **Check → Details → Summary** | A table for each check: what was found, test totals, coverage %, vulnerable packages |
| **Check → Details → last step** | Why it failed and what to do next |
| **Run → Artifacts** | Downloadable full reports (`lint-sarif`, `coverage-report`, `llm-review`, …) |
| **Security → Code scanning** | Lint and scan findings, if your plan includes GitHub Code Security |

### CI Result: one check to rule them all

The last job of every run, **CI Result**, waits for all the checks and then:

- writes one table with every check: ✅ passed, ⚠️ passed with findings below
  the blocking level, ❌ did not pass, ➖ turned off, ⏭️ not needed (see
  [Skip docs-only PRs](#skip-docs-only-prs)), with test counts,
  coverage %, findings and vulnerable packages;
- **fails if any turned-on check did not pass**, including a check that never
  ran (for example coverage, which is skipped when tests fail);
- ignores the AI review, which is advisory.

**Require just this one check.** In the repo's branch protection (Settings →
Branches → *Require status checks to pass*), add **CI Result** instead of
listing every check. Turning a check on or off later then needs no change
there. The name to add is `<calling job's name> / CI Result`, for example
`PR / CI Result` with the starter templates.

**Why check names have three parts.** GitHub names each check from a reusable
workflow as *your workflow's `name:`* / *your calling job's `name:`* (or its id
if it has none) / *the check*. The starter templates show **`CI / PR / Lint`**:
the workflow is called `CI`, the calling job is called `PR`, and the check is
`Lint`. Both of the first two parts come from your own `ci.yml`, so to rename
them, change `name:` there. Avoid giving the job the same name as the
workflow, otherwise you get `CI / CI / Lint`.

Want the table on the PR itself? Set `enable_summary_comment: true`: the bot
posts it once and edits it on every push. With the AI review on, this comment
is not posted: the AI review comment already shows the same table, so a PR
gets one comment, not two.

### SAST (code scan)

SAST ("static application security testing") reads your source for insecure
patterns: `eval` on user input, `subprocess(..., shell=True)`, weak hashes,
unsafe YAML loading, SQL built from strings, and so on. It runs
[Semgrep](https://semgrep.dev/) Community Edition. It is **off by default**:
write `enable_sast: true` to turn it on.

```yaml
    with:
      language: python
      enable_sast: ${{ github.base_ref == 'main' || startsWith(github.base_ref, 'release/') }}
```

- **When to run it.** The org [check policy](docs/CHECK-POLICY.md) runs SAST on
  PRs into `main` / `release/*` and nightly, because it is slower than lint.
  The central workflow does not know your branches, so the expression above
  (and a `schedule:` job, see [Scenario 9](#scenario-9-org-recommended-full-setup))
  lives in **your** `ci.yml`.
- **What blocks.** Semgrep rates each finding **ERROR**, **WARNING** or
  **INFO**. Only **ERROR** (what the policy calls CRITICAL) fails the check, so
  a finding that needs a human to judge does not stall every merge. WARNING and
  INFO findings still appear in the table, as notes on the changed lines, and
  as ⚠️ in CI Result. To be stricter, set `sast_fail_on: WARNING` (or `INFO`).
- **Where the findings are.** The job summary has a table (severity, rule with
  a link, CWE, file and line, message, most severe first); the first 15 also
  show on **Files changed**; the full report is the `sast-sarif` artifact and,
  with GitHub Code Security, in **Security → Code scanning**.
- **A false positive.** Fix the code, or add a comment on that line and say why
  in the PR: `# nosemgrep: <rule id>` in Python, `// nosemgrep: <rule id>` in
  JS/TS. To skip whole folders, use `sast_exclude_paths`. Semgrep already
  skips `node_modules`, test folders, minified files and anything in
  `.gitignore` or `.semgrepignore`.
- **Which rules.** Defaults: `js` uses `p/javascript` and `p/nodejs`; `ts` uses
  `p/typescript` and `p/nodejs`; `python` uses `p/python`. Change them with
  `sast_rulesets` (registry ids such as `p/owasp-top-ten`, or a rule file or
  folder in your repo). URLs and `auto` are refused.
- **The rules come from the internet on every run** (semgrep.dev), so a rule
  update can add a finding without any change in your code. That is why the
  nightly run is useful, and why a rules-download failure ends the check with
  a clear *"a ruleset could not be downloaded"* message instead of passing.
- **A scan that looked at nothing fails.** If Semgrep scans 0 files (wrong
  `working_dir`, everything excluded) the check stops with that message.
- **Nothing is sent to Semgrep.** No account, token or usage data: metrics and
  the version check are off. Semgrep itself is installed from a lock file with
  a SHA-256 for every package.

### Notion ticket

Each PR can be linked to its ticket in a Notion database. The **Notion Ticket**
check finds the ticket, shows its status and its **acceptance criteria as a
checklist**, and — with the AI review on — the AI checks **each criterion**
against the code and says which are met. It is **off by default**.

**How a PR names its ticket** (first match wins):

1. the ticket ID in the **PR title**: `[TASK-142] Fix login on Safari`
2. the ticket ID in the **branch name**: `feature/task-142-login`
3. a **Notion link** to the ticket in the PR description
4. the ticket ID anywhere in the PR description

The ID is the database's **ID** property (Notion's "Unique ID": a prefix and a
number, such as `TASK-142`). Upper or lower case and `-` or `_` both match.

**Setup (once per database, then once per repo):**

1. In Notion, add an **ID** property to the ticket database if it has none, and
   give it a prefix (for example `TASK`).
2. Create an integration at
   [notion.so/profile/integrations](https://www.notion.so/profile/integrations)
   (type *Internal*). Under *Capabilities*, **Read content** is all it needs:
   untick *Update* and *Insert content*. Copy its **Internal Integration
   Secret**.
3. Open the ticket database in Notion → **•••** → **Connections** → add the
   integration. Without this step Notion answers "not found".
4. In your repo: Settings → Secrets and variables → Actions → new secret
   **`NOTION_TOKEN`** with the integration secret.
5. Copy the database ID: the 32 characters in the database's URL before `?v=`
   (`https://www.notion.so/acme/`**`0123456789abcdef0123456789abcdef`**`?v=…`).
6. Turn it on in your `ci.yml`:

```yaml
    with:
      enable_notion_ticket: true
      notion_database_id: 0123456789abcdef0123456789abcdef   # CHANGE ME
      notion_require_ticket: false     # true: block PRs that name no ticket
    secrets:
      notion_token: ${{ secrets.NOTION_TOKEN }}
      ai_token: ${{ secrets.AI_TOKEN }}         # if the AI review is on
```

**Acceptance criteria** are the list items (bullets, numbers or to-dos) under
a heading containing *Acceptance criteria* in the ticket. Change the heading
with `notion_criteria_heading`. A ticket with no such heading uses its to-do
items instead.

**What you get on the PR: two comments.**

**1. The ticket comment**, laid out like a PR template. It comes first, is
edited on each push, and keeps the boxes you tick under *Checklist* (and
under *Type of Change* when the bot left that to you):

```text
## Description
Adds slugify() to turn titles into URL slugs, as TASK-1 asks.   ← AI review
Fixes TASK-1 — Add slugify for URL slugs · Notion status: In progress

## Type of Change
- [ ] Bug fix (non-breaking change that fixes an issue)
- [x] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (…)
- [ ] Documentation update / Refactoring
Ticked from the PR title (`feat:`)

## How Has This Been Tested?
- [x] tests/test_basic.py — slugify lowercases and hyphenates   ← AI review
Ticked because the Unit tests check passed on this commit.

## Acceptance criteria (4)
- [ ] Converts text to lowercase and replaces spaces with hyphens
- …                                                   (ticks come from Notion)

## Checklist
- [ ] My code follows the style guidelines of this project
- [ ] I have performed a self-review of my own code
- [ ] I have commented my code, particularly in hard-to-understand areas
- [ ] I have made corresponding changes to the documentation
```

| Part | Filled in from |
|---|---|
| Description | the AI review (with it off: left for the PR description) |
| Fixes | the Notion ticket: its ID, link and status |
| Type of Change | the PR title prefix (`feat:` → New feature, `fix:` → Bug fix, `docs:`/`refactor:` → Documentation, `!:` or `BREAKING CHANGE` → Breaking), else the ticket's **Type** property (`notion_type_property`), else the AI's suggestion, else left for you |
| How Has This Been Tested? | the tests the AI review finds in the diff, ticked when **Unit tests** passed (with it off: left for the PR description) |
| Acceptance criteria | the ticket, with Notion's own ticks |
| Checklist | always left for you |

The Notion Ticket job posts it straight away. When the AI review is on, the
review job fills in the Description and tests a few minutes later. If the AI
review doesn't run, the placeholders stay. Ticking boxes in a bot comment
needs write access to the repo.

**2. The AI review comment** (with the AI review on) gets a ticket line and a
sixth section that judges each criterion from the code:

```text
Ticket: TASK-142 — Fix login on Safari · Notion status: In progress · 1 of 3 acceptance criteria met (AI)
…
6. Ticket requirements
   The PR fixes the Safari login but not the error message.
   - ✅ Met — Login works on Safari 17
       src/auth/session.ts now sets SameSite=None.
   - ❌ Missing — Error message shown on a bad password
       No change to the login form.
   - ❔ Unclear — Session survives a page reload
   - [ ] 🟠 Medium — Show an error on a bad password
         💡 Fix: …
```

- **What blocks.** By default nothing: a PR with no ticket gets a warning and
  ⚠️ in CI Result. With `notion_require_ticket: true`, a PR that names no
  ticket, or one that isn't in the database, fails **Notion Ticket** and so
  **CI Result**. The AI's verdict on the criteria **never** blocks, like the
  rest of the AI review. A setup problem (wrong secret, database not shared,
  two ID properties) always fails, so it can't go unnoticed.
- **Public repos.** Comments, job summaries and artifacts of a public repo
  are readable by anyone. On a public repo the ticket's **title, criteria and
  the AI's notes about them are not shown**: only the ID, the link, and ✅/❌
  per criterion number. Set `notion_ticket_details: full` to show them anyway,
  or `link` to hide them on a private repo too. The AI still reads the ticket
  either way.
- **Your ticket leaves Notion.** With the AI review on, the ticket's text goes
  to your AI provider together with the code changes (key-like values are
  masked first, as for code).
- **Bots and forks.** PRs by `dependabot[bot]` and `renovate[bot]` are skipped
  (`notion_exempt_authors`). GitHub does not give fork PRs your secrets, so a
  fork PR is skipped too; with `notion_id_prefix` set, a required ticket ID is
  still checked in the title, just not looked up in Notion.
- **Fixed the title?** The `pull_request` trigger does not re-run on a title
  edit by default. Push again, re-run the job, or add
  `types: [opened, synchronize, reopened, edited]` to your trigger (that
  re-runs every check on each title or description edit).
- **Notion API version.** The check uses Notion's API version `2022-06-28`.
  A database with more than one data source (a newer Notion feature) may be
  refused by that version; use a database with one data source.

### Skip docs-only PRs

A PR that only changes a README or other docs can skip lint, unit tests and
coverage, since none of them can change. Turn it on with
`enable_skip_unchanged: true`. It is **off by default**, but the starter
templates turn it on for PRs.

- **It only skips when every changed file is on the skip list**
  (`skip_unchanged_paths`). The default list is narrow on purpose:
  - Markdown, MDX and reStructuredText files, `LICENSE*` and `CODEOWNERS`
    **at the repo root only** (`README.md` yes, `src/locales/en.md` no);
  - Markdown, MDX, reStructuredText and image files (`png`, `jpg`, `jpeg`,
    `gif`, `webp`) **inside `docs/`** (`docs/examples/app.ts`,
    `docs/conf.py` and `docs/package-lock.json` are not on it);
  - issue and PR templates, and `.github/CODEOWNERS`.
- **If even one file isn't on the list, every check runs.** The same goes for
  a dependency file, a workflow, a `.txt` file, or an image outside `docs/`.
- **Test folders always run every check**, even with your own list. A file
  under a folder named `test`, `tests`, `__tests__`, `spec`, `specs`,
  `fixtures`, `__fixtures__`, `__snapshots__`, `__mocks__` or `testdata` never
  skips: a fixture or snapshot that is "just a `.md` or `.png`" still changes
  what the tests compare against.
- **Do your tests read files under `docs/`** (doctests over Markdown, a docs
  build test)? Then set your own `skip_unchanged_paths` without `docs/`, or
  leave `enable_skip_unchanged` off.
- **The secret scan, dependency scan and SAST always run.** A key pasted into
  a `.md` file is still a leak.
- **CI Result passes.** The skipped checks show ⏭️ *not needed*, so a
  required **CI Result** check never blocks a docs PR.
- **No AI call.** With the AI review on, the comment says *AI model: not
  called* and shows the check table, so you can still see that the scans
  passed. Every AI review comment starts with an **AI model** line, which says
  either which model reviewed the PR or why no model was called.
- **Only pull requests skip.** Pushes, nightly runs and manual runs always run
  everything.
- **If the changed files can't be listed, every check runs**, and the run
  shows a warning.

```yaml
    with:
      enable_skip_unchanged: true
      # Optional: your own list (replaces the default; paths from the repo
      # root). A leading / matches at the root only; a pattern without any /
      # matches in every folder, so prefer '/*.md' over '*.md'.
      # skip_unchanged_paths: '/*.md,docs/**/*.md,website/**/*.md'
```

This is not the trigger's `paths-ignore`. That setting starts no run at all, so a
required check would sit at *"Expected — waiting for status"* forever.

On a **private repo without GitHub Code Security**, an *Upload SARIF* step
shows a warning and carries on. That is normal; all results are still in the
summary and artifacts.

---

## 8. All settings

Everything goes under `with:` in your `ci.yml`.

**Main settings**

| Setting | Default | What it does |
|---|---|---|
| `language` | *required* | `js`, `ts` or `python` |
| `working_dir` | `.` | Folder of your project inside the repo |
| `enable_lint` | `true` | Lint check on/off |
| `enable_unit_test` | `true` | Unit tests on/off |
| `enable_coverage` | `true` | Coverage gate on/off (needs unit tests) |
| `enable_dependency_scan` | `true` | Dependency scan on/off |
| `enable_secret_scan` | `true` | Secret scan on/off |
| `enable_sast` | `false` | SAST (Semgrep) on/off. Off by default: turn it on for PRs into `main` / `release/*` and a nightly run ([how](#sast-code-scan)) |
| `sast_fail_on` | `ERROR` | Lowest Semgrep severity that fails SAST: `ERROR`, `WARNING` or `INFO` |
| `sast_rulesets` | per language (`p/javascript p/nodejs`, `p/typescript p/nodejs`, `p/python`) | Semgrep rulesets, comma or space separated: registry ids, or rule files/folders in your repo. No URLs |
| `sast_exclude_paths` | none | Extra globs SAST should not scan (comma or newline separated) |
| `coverage_threshold` | `80` | Minimum % of lines your tests must run |
| `python_version` | `3.12` | Python version (Python projects only) |
| `enable_cache` | `true` | Reuse installed dependencies from earlier jobs and runs when nothing changed ([how](#dependency-caching)) |
| `enable_skip_unchanged` | `false` | On a PR that changes only skip-listed files, skip lint, unit tests and coverage ([how](#skip-docs-only-prs)) |
| `skip_unchanged_paths` | root Markdown and licence, Markdown and images in `docs/`, templates | Files that cannot affect lint, tests or coverage (comma-separated globs, repo-root relative; leading `/` = root only). Test folders never skip |
| `enable_summary_comment` | `false` | Also post the [CI Result](#ci-result-one-check-to-rule-them-all) table as a PR comment, updated on each push. Not posted when `enable_llm_review` is on (that comment already has the table) |
| `runner_label` | `ubuntu-latest` | Machine type; must be Linux x64 |

**AI review settings**

| Setting | Default | What it does |
|---|---|---|
| `enable_llm_review` | `false` | AI review on/off |
| `llm_provider` | `openai-compatible` | `gemini`, `openai-compatible` or `anthropic` |
| `llm_model` | *none — required* | Exact model name |
| `llm_base_url` | the provider's own | Only for other OpenAI-compatible providers |
| `llm_max_findings` | `20` | Most points in the comment |
| `llm_max_diff_kb` | `200` | Largest code change sent; bigger ones are cut (the comment says so) |
| `llm_exclude_paths` | lockfiles, build output, generated code (`*.g.dart`, `*_pb2.py`, `*.snap`, `**/__generated__/**`, …) | Files never sent to the AI (comma-separated; a pattern without `/` matches in every folder, a leading `/` at the root only). A PR that changes **only** these gets no AI call: the comment says *nothing to review*. Files the secret scan flags are always kept out too |
| `llm_timeout_seconds` | `120` | How long to wait for the AI |
| `llm_max_output_tokens` | `4096` | Reply length limit (used by Anthropic only) |

**Notion ticket settings** ([how](#notion-ticket))

| Setting | Default | What it does |
|---|---|---|
| `enable_notion_ticket` | `false` | Notion ticket check on/off (pull requests only) |
| `notion_database_id` | *none — required* | The ticket database: the 32 characters in its URL |
| `notion_require_ticket` | `false` | `true`: fail when the PR names no ticket, names one not in the database, or Notion can't be reached |
| `notion_id_property` | the database's only ID property | Name of the Unique ID property, if it has more than one |
| `notion_id_prefix` | the ID property's prefix | Ticket prefix (`TASK`). Also lets fork PRs be checked for an ID |
| `notion_status_property` | the database's only Status property | Status shown next to the ticket |
| `notion_criteria_heading` | `Acceptance criteria` | Heading whose list items are the criteria |
| `notion_max_criteria` | `20` | Most criteria listed and judged |
| `notion_max_ticket_kb` | `16` | Most ticket text read (and sent to the AI) |
| `notion_ticket_details` | `auto` | `full`, `link` (ID and link only) or `auto` (`link` on public repos) |
| `notion_exempt_authors` | `dependabot[bot],renovate[bot]` | PR authors that are not checked (and get no ticket comment) |
| `notion_type_property` | `Type` | Select / Multi-select / Status property with the ticket's type (Bug, Feature …), for Type of Change. Optional |

**Secrets:** `ai_token` — only needed for the AI review. `notion_token` — only
needed for the Notion ticket.

**Fixed for now** (not changeable from `ci.yml` yet): ESLint fails on errors
only (not warnings); the dependency scan blocks on HIGH and CRITICAL; tests and
coverage files are auto-detected; Node.js 20; Python dev extra `dev`.

---

## 9. Troubleshooting

| You see | Why | Fix |
|---|---|---|
| *"workflow was not found"* and **no jobs run** | A typo in the `uses:` path or tag | Copy the `uses:` line from a [scenario](#3-pick-your-scenario-copy-paste) |
| *"… is not allowed to be used"* and **no jobs run** | Your repo or org limits which actions may run | See Step 1 of [setup](#2-first-time-setup-5-steps) |
| `unsupported language '…'` | Typo in `language` | Use `js`, `ts` or `python` |
| `language 'flutter' is not yet implemented` | Not built yet | Turn the check off or wait for that phase |
| `enable_coverage requires enable_unit_test` | Coverage on, tests off | Turn tests on, or coverage off |
| `no lockfile found` | No lockfile committed | Commit `package-lock.json` / `pnpm-lock.yaml` / `yarn.lock` |
| `no Python dependency file found` | No `requirements.txt` / `pyproject.toml` | Commit the file the message names |
| `required command 'ruff' not found` / `pytest is not installed` | Tool missing from your dependencies | Add it to `requirements.txt` |
| `pytest collected no tests` | No `test_*.py` files found | Add tests, or fix `testpaths` |
| Coverage: `no coverage file was produced` | `pytest-cov` missing, or tests crashed | Add `pytest-cov`; look at the Unit Test job |
| Coverage lower than expected | Tests themselves are being counted | Set `[tool.coverage.run] source = ["src"]` |
| Lint says *crash*, not *findings* | Broken linter config | Read the *Run linter* step |
| Dependency scan misses a known issue | Version ranges in `requirements.txt` | Pin exact versions (`pip freeze`) or use a lockfile |
| SAST: `semgrep exited with code 7` / *a ruleset could not be downloaded* | A name in `sast_rulesets` doesn't exist, or semgrep.dev couldn't be reached | Check the ruleset names; re-run if it was a network blip |
| SAST: `semgrep scanned 0 files` | Wrong `working_dir`, or `sast_exclude_paths` / `.semgrepignore` leaves nothing | Fix the folder or the exclusions |
| SAST: *installing Semgrep … failed (download or hash check)* | pypi.org unreachable, or a package no longer matches the lock file | Re-run for a network error. For a hash mismatch, do **not** bypass it: tell the maintainers |
| SAST finding on code that didn't change | Semgrep's rules are downloaded fresh each run and a new rule matched | Fix it, or add `nosemgrep` with a reason. Rules are not frozen: a run can see rules published since the last one |
| Something works with `enable_cache: false` but not with caching on | A stale or unusual cached install | Set `enable_cache: false` and tell the maintainers; bumping a dependency file also forces a fresh install |
| Lint, Unit Test and Coverage show *Skipped* on a PR | `enable_skip_unchanged` is on and only skip-listed files changed | Expected. CI Result shows ⏭️ *not needed* and passes. The Validate inputs job's summary lists the files |
| A docs PR still runs every check | A changed file isn't on `skip_unchanged_paths`, is in a test folder, or `enable_skip_unchanged` is off | The Validate inputs summary names the file that caused the full run |
| CI Result is ❌ but every check looks green | A turned-on check was **skipped** (e.g. coverage after failing tests) or **cancelled** | Read the CI Result table; it names the check and why |
| AI comment says *"Nothing for the AI to review"* | Every changed file is a lockfile or generated file (`llm_exclude_paths`) | Expected: no AI call was made, so nothing was spent |
| *"Failed to save: Unable to reserve cache"* warning | Two jobs of the same run tried to save the same cache at once | Normal, nothing to do; one of them saved it |
| *Upload SARIF* warning about Advanced Security | Private repo without Code Security | Normal, nothing to do |
| `AI_TOKEN is not set` | Secret missing, not passed (`secrets:`), or PR from a fork / Dependabot | Add the secret and the `secrets:` block |
| `AI_TOKEN was rejected` / HTTP 401 / "API key not valid" | Wrong or expired key, or key for another provider | Make a new key and update the secret |
| AI Review: HTTP 404 | Wrong `llm_model`, or an `llm_base_url` that doesn't match `llm_provider` | Fix the model name; remove `llm_base_url` for `gemini` / `anthropic` / OpenAI |
| AI Review: HTTP 429 / quota | Rate limit or no credit left | Wait and re-run, or add billing credit |
| `llm_model is empty` | AI review on without a model | Add `llm_model` |
| *"Invalid workflow file … nested job '…' is requesting 'pull-requests: write' (or 'security-events: write'), but is only allowed '…: none'"* and **no jobs run** | Your `ci.yml`'s `permissions:` block is missing one of the four required lines. GitHub checks this even for checks you turned off | Copy the `permissions:` block from any [scenario](#3-pick-your-scenario-copy-paste) (all four lines) |
| AI review ran, but no comment | PR from a fork (its token is read-only) | Expected; the review is still on the Summary page |
| `NOTION_TOKEN is not set` | Secret missing or not passed in `secrets:` | Add the secret and `notion_token: ${{ secrets.NOTION_TOKEN }}` |
| Notion: *token was rejected (HTTP 401)* | Wrong or revoked integration secret | Copy the secret again from the integration's page |
| Notion: *the ticket database … was not found* | The database is not shared with the integration, or the ID is wrong | Database → ••• → Connections → add the integration; check the 32 characters |
| Notion: *2 Unique ID properties* | The database has more than one ID property | Set `notion_id_property` |
| Notion: *TASK-142 … is not in the ticket database* | A typo, or the ticket lives in another database | Fix the ID in the title or branch |
| Notion ticket found but *no acceptance criteria* | No heading matching `notion_criteria_heading` with a list under it, and no to-dos | Add an *Acceptance criteria* heading with bullet points or to-dos |
| Edited the PR title but the ticket check still fails | A title edit doesn't re-run `pull_request` workflows by default | Push again or re-run the job ([details](#notion-ticket)) |
| AI review says *"no output available"* for a check | That check crashed before saving its report | Open that check's log |
| "I pushed but the AI comment didn't change" | It **edits** the same comment | Scroll up to the comment; it shows "edited" and the new commit at the bottom |

---

## 10. Under the hood

### How it works

Your `ci.yml` decides **when** CI runs and **which** checks are on. It calls
[`central-ci.yml`](.github/workflows/central-ci.yml), which checks your
settings and starts one job per check. Each job runs one action from
[`.github/actions/`](.github/actions).

```mermaid
flowchart LR
    subgraph consumer["Your repo"]
        ci["ci.yml<br/>when + which checks"]
    end

    subgraph runner["github-action-runner"]
        central["central-ci.yml"]
        validate["validate-inputs"]
        lint["Lint"]
        unit["Unit Test"]
        cov["Coverage"]
        dep["Dependency Scan"]
        sec["Secret Scan"]
        pre["AI Review (token check)"]
        ai["AI Review"]
        central --> validate
        validate --> lint & unit & dep & sec & pre
        unit -- "coverage report" --> cov
        pre --> ai
        lint & unit & cov & dep & sec --> ai
    end

    ci -- "uses: …central-ci.yml@v1" --> central
```

Every check behaves the same way:

```mermaid
flowchart TD
    A["Check settings<br/>unsupported language = stop"] --> B["Check the tool and files exist<br/>missing = clear error naming the fix"]
    B --> C["Run the tool"]
    C --> D{"Result"}
    D -- "clean" --> P["pass"]
    D -- "real problems" --> F["findings"]
    D -- "tool broke / no output" --> X["crash"]
    P --> S["Summary table + reports"]
    F --> S
    F --> N["Notes on the lines"]
    X --> FAIL
    S --> E{"Enforce"}
    N --> E
    E -- "pass" --> OK["✅ green"]
    E -- "findings" --> FAIL["❌ red, message says what to do"]
```

A **finding** is a real problem in your code. A **crash** is a setup problem
(bad config, missing tool, network). Both fail the check, and the message says
which one it was. A check never passes just because a tool was missing.

### Dependency caching

Every check job (lint, unit test, coverage, dependency scan) runs on a fresh
machine and installs your dependencies first. Without caching, one run
installs them four times, and every new push installs them all again. With
`enable_cache: true` (the default), a job that had to install saves what it
installed, and the next jobs that start (the coverage job, which waits for
the tests, and every later run) restore it instead of installing again. The
jobs that start together in the very first run still each install once.

| Project | What is saved | Saved copy is used only when… | On a match |
|---|---|---|---|
| npm (one package, no install scripts of its own) | `node_modules` | `package-lock.json`, `package.json`, OS and exact Node version are identical | `npm ci` is skipped |
| npm workspaces, or a `package.json` with `prepare` / `postinstall` / other install scripts | npm's download cache | Same lockfile | `npm ci` runs (so your scripts run), but doesn't re-download |
| pnpm, yarn | The download store | Same lockfile (an older one is used too, as a head start) | Install runs, but doesn't re-download |
| Python | The virtualenv | Every `requirements*.txt` / `constraints*.txt` / `pyproject.toml`, pip extras, OS, exact Python version **and week** are identical | `pip install` is skipped |

- **Safe by design:** a saved install is only skipped-to on an *exact* match,
  so a changed dependency file always installs fresh. Python saves are also
  rebuilt every week, so loose ranges like `requests>=2` still pick up new
  releases.
- **Can't leak between branches:** GitHub only lets a PR read caches from its
  own branch and the base branch. A PR's cache never reaches `main`.
- **Never breaks a run:** if the cache service is down, the job just installs
  as before.
- Each job's summary says *restored from cache* or *installed*.
- GitHub keeps up to 10 GB of caches per repo and drops ones unused for 7
  days.
- ESLint's own result cache is deliberately **not** used: with type-aware
  rules it can reuse results for a file whose imported types changed, which
  could let a real error through a blocking check.

### What each check uses

| Check | JS / TS | Python | Notes |
|---|---|---|---|
| Lint | ESLint | `ruff check` | Uses your own config |
| Unit tests | Jest or Vitest (auto-detected) | `pytest` | Failing tests are listed with their messages |
| Coverage | lcov / Istanbul summary | `pytest-cov` | Gates on **lines**; branches are reported only |
| Dependency scan | osv-scanner on the lockfile | osv-scanner on `requirements.txt` / `poetry.lock` / `Pipfile.lock` | Duplicate advisories are merged into one row; the failure message shows the fix command |
| Secret scan | Gitleaks | Gitleaks | PRs: only the PR's commits. Push: history of the pushed commit. Values are always hidden |
| SAST | Semgrep CE (`p/javascript`, `p/typescript`, `p/nodejs`) | Semgrep CE (`p/python`) | Off by default. Blocks on ERROR. Needs no installed dependencies. Source lines are removed from the stored SARIF |

### Policy job pattern (advanced)

When the checks depend on **both** the event (PR, push, nightly) and the
branch, a small `policy` job can turn them into one true/false per check,
which a single `ci` job then passes on. `python-private` uses this; see its
`ci.yml` for the full version.

```yaml
jobs:
  policy:
    runs-on: ubuntu-latest
    permissions: {}
    outputs:
      lint: ${{ steps.resolve.outputs.lint }}
      full: ${{ steps.resolve.outputs.full }}
    steps:
      - id: resolve
        shell: bash
        env:
          EVENT: ${{ github.event_name }}
          TARGET: ${{ github.event_name == 'pull_request' && github.base_ref || github.ref_name }}
        run: |
          set -euo pipefail
          lint=false; full=false
          case "${EVENT}:${TARGET}" in
            pull_request:main|push:main) lint=true; full=true ;;
            pull_request:dev|push:dev)   lint=true ;;
          esac
          printf '%s\n' "lint=$lint" "full=$full" >> "$GITHUB_OUTPUT"

  ci:
    name: Checks
    needs: policy
    if: needs.policy.outputs.lint == 'true'
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: python
      enable_lint: true
      enable_unit_test: ${{ needs.policy.outputs.full == 'true' }}
      enable_coverage: ${{ needs.policy.outputs.full == 'true' }}
      enable_dependency_scan: ${{ needs.policy.outputs.full == 'true' }}
      enable_secret_scan: ${{ needs.policy.outputs.full == 'true' }}
```

### Permissions and security

- Your `ci.yml`'s `permissions:` is the **maximum** the checks can use; each
  job asks for less. Lint, the scans and SAST need `security-events: write` and
  `actions: read`; the AI review and the Notion ticket need `pull-requests: write`. GitHub checks
  every job against this maximum before the run starts, *even jobs whose check
  is turned off*, which is why all four lines are always required. Nothing
  ever gets `contents: write`.
- Every third-party action is pinned to an exact commit. Downloaded tools
  (osv-scanner, gitleaks) are checked against a known SHA-256 before running.
  Semgrep is a Python package, so it is installed from
  `.github/actions/sast/requirements.lock`: an exact version, and a SHA-256 for
  it and every dependency, with source builds disallowed.
- Settings and PR data reach scripts only through environment variables,
  never pasted into commands. `pull_request_target` is never used.
- Secret-scan results always hide the matched value.
- The AI never receives a file the secret scan flagged, and well-known key
  formats are masked in everything it receives; with the scan on but no
  report, no AI call is made ([details](#before-using-it-on-real-projects)).
- `NOTION_TOKEN` is sent only to `api.notion.com`, in a request header, and
  is removed from every error message; a read-only integration is enough. The
  ticket is treated as untrusted like the PR (the AI is told to ignore
  instructions inside it), only Notion page URLs are ever linked, and the
  `notion-ticket-result` artifact holds the status, ID and URL only, never the
  ticket's content.
- `AI_TOKEN` is sent only in a request header, only to an `https://` address,
  and is removed from every error message. PR content is treated as untrusted:
  the AI is told to ignore instructions inside it, its reply must match a
  fixed format, and the posted text is cleaned (HTML escaped, `@mentions` and
  links disabled, file references checked against the real changes).

### Versions

| Use | When |
|---|---|
| `@v1` | **Recommended.** Always the latest `v1.x.y`; you get fixes automatically. |
| `@v2.0.0` | Adds the Notion ticket check (opt-in). Not yet validated on a consumer repo; `v1` does not include it. |
| `@v2.1.0-rc.1` | Test version: the ticket comment in the PR-template shape. Not validated yet. |
| `@v1.5.0` | You want nothing to change until you update it yourself (latest `v1` release). |
| `@v1.4.1` | Previous release; no SAST. |
| `@v1.4.0` | Don't: its docs-only skip list skips code and test data, and its AI review sends committed secrets to the provider. Fixed in `v1.4.1`. |
| `@v1.3.0` | Previous release; no skipping on docs-only PRs. |
| `@v1.0.0` | Previous release; no CI Result, caching or the AI review's scan rows. |
| `@main` | Don't — it can change at any time. |
| `@v1.1.0-rc.1` … `rc.3` | Don't — old test versions from before `v1.0.0`. |
| `@v1.1.0-rc.4`, `@v1.2.0-rc.1`, `@v1.3.0-rc.1` … `rc.3` | Don't: old test versions, all included in `v1.3.0`. |
| `@v1.4.0-rc.1` … `rc.3` | Don't: old test versions, all included in `v1.4.0`. |
| `@v1.4.1-rc.1` | Don't: old test version, included in `v1.4.1`. |
| `@v1.5.0-rc.1`, `rc.2` | Don't: old test versions, included in `v1.5.0`. |

A breaking change gets a new major version (`v2`); `v1` keeps working.

**Releasing (maintainers).** `central-ci.yml` refers to its own actions by tag
(a local `./` path would point inside *your* repo, and `uses:` can't take a
variable), so every release edits those lines:

1. Make and test the change on a branch (unit tests, `self-check` green).
2. Set every internal `uses: …@vX.Y.Z` in `central-ci.yml` to the new tag.
3. Commit, tag (e.g. `v1.0.1`, or `v1.1.0-rc.1` for a test version), push.
4. Test on a real consumer repo: a passing PR and a deliberately failing one.
5. With approval: merge to `main`, then move `v1` to the new tag.

Merging to `main` and moving `v1` always need human approval.

### Working on this repo

Read [CLAUDE.md](CLAUDE.md) first: one action per check, language handled with
a `case` inside each action, `set -euo pipefail` in every shell step, clear
error messages, pinned actions, minimal permissions, and a comment header on
every `action.yml`.

Run the unit tests (Node 20+ and bash):

```bash
for t in tests/test_*.mjs; do node "$t"; done; bash tests/test_lib.sh
```

Lint the YAML and shell. `self-check.yml` runs actionlint, shellcheck and
these unit tests on every PR to this repo. Locally:

```bash
actionlint
```

**Adding a language** means adding a branch to the `case` in each action,
extending `scripts/` and `tests/` if a new report format appears, and adding
`docs/consumers/<language>.md`. It is done only when tested on a real consumer
repo, with both a passing and a deliberately failing PR for every check.

### Roadmap

| Phase | Scope | State |
|---|---|---|
| 1 | JS / TS: lint, tests, coverage, dependency scan, secret scan | Released in `v1.0.0` |
| 2 | Python: the same five checks | Released in `v1.0.0` |
| 2+ | Advisory AI review | Released in `v1.0.0` |
| — | Caching, starter templates, cancel old runs, CI Result, AI review skips lockfile-only PRs | Released in `v1.3.0` |
| — | Skip lint, tests and coverage on docs-only PRs | Released in `v1.4.0` |
| — | Fixes: narrower docs-only skip list, secrets kept from the AI | Released in `v1.4.1` |
| — | SAST (Semgrep CE; opt-in) | Released in `v1.5.0` |
| — | Notion ticket link, acceptance criteria and AI criteria check (opt-in) | Tagged `v2.0.0`; not validated on a consumer repo yet |
| 3 | Flutter | Not started |
| 4 | Unity | Not started |
| later | IaC scan, SBOM | Not started; rules already in [CHECK-POLICY.md](docs/CHECK-POLICY.md) |

Full release notes: [CHANGELOG.md](CHANGELOG.md).
