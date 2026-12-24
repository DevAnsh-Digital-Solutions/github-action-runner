# Changelog

All notable changes to this repo. Versions follow `vX.Y.Z`; the moving major
tag `v1` points at the latest `v1.x.y` (see
[README → Versions](README.md#versions)).

---

## Unreleased — five opt-in checks: format, types, build, image, PR title

Additive: five new checks, **all off by default**, so nothing changes for a
repo that doesn't turn them on (CI Result shows no row for a check that is
off). Each is its own composite action and its own job in `central-ci.yml`.
Built on the same branch as Flutter and Unity; **not yet validated on GitHub
Actions** (see *Validation status*).

- **Format check** (`enable_format_check`, `.github/actions/format/`):
  Prettier (js/ts), `ruff format --check` (python), `dart format
  --set-exit-if-changed` (flutter), `dotnet format whitespace --folder
  --verify-no-changes` (unity, via actions/setup-dotnet). Lists the files
  and the command that fixes them; a formatter that exits with any other
  code (parse error, bad config) is a crash, not a pass.
- **Type check** (`enable_type_check`, `python_type_checker`,
  `.github/actions/type-check/`): `tsc --noEmit` (ts, needs `tsconfig.json`),
  mypy or pyright (python; auto-detected, both installed = asks you to
  choose). js, flutter and unity refuse with the reason and the flag.
  Errors are annotated on the changed lines.
- **Build check** (`enable_build_check`, `build_command`,
  `flutter_build_target`, `unity_build_target`, `.github/actions/build/`):
  the `build` script (js/ts), `pip wheel .` (python), `flutter build apk
  --debug` or `web` (flutter), `game-ci/unity-builder` v4.8.2 (unity, same
  license secrets as the tests). The summary has the last 40 lines of the
  build output.
- **Container image scan** (`enable_image_scan`, `image_dockerfile`,
  `image_context`, `image_target`, `image_severity_threshold`,
  `.github/actions/image-scan/`): `docker build` (never pushed; falls back
  to the classic builder when buildx is missing), `docker save`, then
  osv-scanner v2.5.1 (same pinned checksum as the dependency scan) on the
  image archive. SARIF uploaded with category `image-scan`. Blocks at HIGH
  by default. Needs `security-events: write` (already in the four required
  permission lines).
- **PR title check** (`enable_pr_title_check`, `pr_title_types`,
  `.github/actions/pr-title/`): Conventional Commits `type(scope)!: subject`.
  The title is passed through an environment variable to a file, never into
  a shell command. Passes (and says so) on non-PR events. Re-runs on a
  title edit only if the consumer's trigger includes `edited`.
- New scripts `scripts/tool-findings.mjs` (parsers for prettier, ruff
  format, dart format, dotnet format, tsc, mypy and pyright output) and
  `scripts/check-pr-title.mjs`. CI Result and the AI review read the new
  checks' results; the AI review's sections are now *Lint, format and
  types*, *Unit tests and build*, and *Security (dependencies, image,
  secrets and code scan)*.

**Validation status**
- Done: `tests/test_tool-findings.mjs` (13 tests, parsers fed real tool
  output), `tests/test_check-pr-title.mjs` (8), five new CI Result tests
  (rows hidden when off, row order, image row, bad flag value, docs-only
  skip). All 14 test files pass; actionlint passes; shellcheck passes on
  all 80 composite steps.
- Done locally by running the actions' own `run:` steps against real tools:
  format (Prettier 3, ruff 0.17, dart format, dotnet format 8 in Docker:
  findings, clean, missing tool, parse error = crash); type check (tsc 5,
  mypy, pyright: findings and clean; both installed; bad checker name;
  js/flutter/unity refused); build (ts build script pass/fail, no build
  script, multi-line `build_command`, python wheel, no pyproject, flutter
  web pass/fail, flutter package refused); image scan (a vulnerable
  python:3.12-alpine image at HIGH and CRITICAL, a Dockerfile that fails);
  PR title (valid, invalid, wrong case, injection-like, push event, bad
  types list).
- **Not done:** any run on GitHub Actions; the Unity build (needs a license);
  the image scan's upload-sarif step and a passing (clean) image; an
  `actions/setup-dotnet` run. Needs a pre-release tag and a consumer PR with
  each check green and deliberately failing.

---

## Unreleased — Unity support (phase 4)

Additive: `language: unity`, which was accepted before but stopped every
check with "not yet implemented", now runs **unit tests, coverage, the secret
scan and SAST** (C# scripts). New optional inputs and four new optional
secrets; no new permissions. Nothing changes for js/ts/python/flutter repos.
Built on the same branch as Flutter (phase 3) **before Flutter was reviewed**,
at the developer's request, so CLAUDE.md's "one phase at a time" rule was not
followed here: review both phases together. **Not yet validated on GitHub
Actions** (see *Validation status*).

- **Setup** installs nothing for Unity: it checks for `Assets/`,
  `Packages/manifest.json` and `ProjectSettings/ProjectVersion.txt`, reads
  the editor version, and warns if `Library/` is committed.
- **Unit tests** run in the Unity Editor via `game-ci/unity-test-runner`,
  pinned to the **v4.3.3** commit. v4.4+ download a separate game-ci CLI
  binary at run time (`cliVersion: latest` by default), which a SHA pin would
  not cover, so they are deliberately not used. The result files
  (`<mode>-results.xml`, NUnit 3) are converted by the new
  `scripts/nunit-to-junit.mjs` into `unity-results.xml`, so Unity results get
  the same summary, annotations, CI Result row and AI review input as pytest
  and flutter. The verdict is read from those files, not from game-ci's exit
  status: a missing result file for a test mode (license, Docker or compile
  failure) or a run with no tests is a clear setup error, never a pass or a
  test failure. game-ci's own check run is turned off (`githubToken: ''`),
  because it needs `checks: write`. `Library/` is cached (actions/cache,
  keyed on Assets/Packages/ProjectSettings) when `enable_cache` is on.
  New inputs: **`unity_test_mode`** (`all` | `editmode` | `playmode`) and
  **`unity_coverage_options`** (strictly validated, as it reaches the editor
  command line). New secrets: **`unity_email`**, **`unity_password`**,
  **`unity_license`** (Personal) or **`unity_serial`** (Plus/Pro), passed
  only to the Unit Test job. A missing secret fails early and names it.
- **Coverage** reads the Code Coverage package's lcov report (`Cobertura.xml`
  as a fallback), which the unit-test action copies to `coverage/`. Needs
  `com.unity.testtools.codecoverage` 1.2 or later.
- **SAST** runs Semgrep CE with `p/csharp` (27 rules) on the C# scripts.
- **Lint** and **dependency scan** hard-fail as *not available* (not "not
  yet implemented"), with the flag to turn off. Lint: no `.csproj`/`.sln`
  exists outside the Unity Editor. Dependency scan: Unity packages are not
  in any OSV ecosystem.
- New starter template `templates/ci-unity.yml` and guide
  `docs/consumers/unity.md`.

**Validation status**
- Done: `tests/test_nunit-to-junit.mjs` (11 tests) plus a CI Result case
  reading `unity-results.xml`. The converter was written against the NUnit 3
  format and checked against game-ci v4.3.3's `run_tests.sh` (file names,
  container path `/github/workspace`, exit code 2 = tests failed). **Not yet
  checked against a result file from a real Unity run.**
- Done locally by running the actions' own `run:` steps: setup (good project;
  bad editor version, no `Assets/`, no manifest rejected); input validation
  (bad test mode and injected coverage options rejected); every license secret
  combination; result handling for all pass, a failing PlayMode test, no
  result files, one mode missing, no tests, a non-NUnit file, lcov and
  Cobertura coverage, and no coverage report; coverage resolve; lint and
  dependency scan refusing Unity; SAST with `p/csharp` on a C# fixture
  (Semgrep 1.188.0 found insecure `BinaryFormatter` use: WARNING, so it
  passes at `fail_on: ERROR` and fails at `WARNING`).
- Done: `actionlint` and `shellcheck` (all composite-action bash steps) clean.
- **Not done:** any run with the real Unity Editor: game-ci's Docker run,
  license activation, real NUnit and Code Coverage output, the `Library/`
  cache, and disk space on a GitHub-hosted runner. Needs a Unity consumer
  repo, Unity license secrets, and the internal refs pinned to a pre-release
  tag.

---

## Unreleased — Flutter support (phase 3)

Additive: `language: flutter`, which was accepted before but stopped every
check with "not yet implemented", now runs lint, unit tests, coverage, the
dependency scan and the secret scan. Two new optional inputs; no new
permissions or secrets. Nothing changes for js/ts/python repos. **Not yet
validated on a real consumer repo** (see *Validation status*). SAST still
hard-fails for Flutter as not yet implemented.

- **Setup** installs the Flutter SDK with `subosito/flutter-action` (pinned
  to the v2.24.0 commit) and runs `flutter pub get --enforce-lockfile`, so CI
  uses exactly the versions `pubspec.lock` pins. `pubspec.yaml` and a
  committed `pubspec.lock` are required. New inputs **`flutter_version`**
  (default empty: the latest release on the channel) and
  **`flutter_channel`** (default `stable`), both strictly validated because
  flutter-action splices them into a shell command. With `enable_cache`, the
  SDK and the pub cache are cached; the pub cache key includes
  `pubspec.lock`'s hash (flutter-action's default key ignores it).
- **Lint** runs `dart analyze --format=machine`. The new
  `scripts/dart-analyze-to-sarif.mjs` converts it to SARIF, so findings get
  the same table, annotations, code-scanning upload, CI Result row and AI
  review input as ESLint and ruff. Errors fail the check; warnings fail it
  only with the lint action's `fail_on: warning` (not exposed by
  `central-ci.yml`, so `error` there); infos never do.
- **Unit tests** run `flutter test --coverage --file-reporter json:...`. The
  new `scripts/flutter-json-to-junit.mjs` converts the report to JUnit XML
  (`flutter-results.xml`), so it is summarized like pytest's and read by CI
  Result and the AI review. A test file that doesn't compile counts as a
  failed test, with the compiler error as its message. No `*_test.dart`
  under `test/` fails clearly (flutter test exits 1 for this too, like a
  test failure).
- **Coverage** reads `coverage/lcov.info` with the existing lcov parser.
- **Dependency scan** runs osv-scanner on `pubspec.lock` (Pub ecosystem).
- **Secret scan** needed no change (language-independent).
- New starter template `templates/ci-flutter.yml` (no SAST).

**Validation status**
- Done: unit tests for both new scripts (`tests/test_dart-analyze-to-sarif.mjs`,
  `tests/test_flutter-json-to-junit.mjs`) plus a CI Result case reading
  `flutter-results.xml`. Both converters were written against real output
  from Flutter 3.47.3 / Dart 3.13.3.
- Done locally, against a real `flutter create` package, by running the
  actions' own `run:` steps: setup (valid inputs; injected and unknown
  `flutter_version`/`flutter_channel` rejected; missing `pubspec.lock`
  rejected); lint clean, warnings-only (passes with `fail_on: error`, fails
  with `warning`) and a real error; tests passing, a failing test, a test file
  that doesn't compile, and no tests; coverage 100% (pass) and 40% vs 80%
  (fail); osv-scanner v2.5.1 reading `pubspec.lock` (26 packages, 0 findings).
- Done: `actionlint` (workflows and templates) and `shellcheck` (all 59
  composite-action bash steps and the shell scripts) clean locally.
- **Not done:** a run on GitHub Actions. Needs a Flutter consumer repo (none
  exists yet) with a green PR and a deliberately failing PR per check, and
  the internal refs pinned to a pre-release tag (e.g. `v1.6.0-rc.1`). Not
  yet seen on a real run: `subosito/flutter-action` install and caching, the
  `PUB-CACHE-HIT` output, and a dependency-scan finding on a vulnerable Pub
  package.

---

## v1.5.0 — 2026-12-07 — SAST (Semgrep Community Edition)

Released from `v1.5.0-rc.2` with no code changes; only the internal refs moved
to `@v1.5.0`. `v1` now points here. It is additive and **off by default**: four
new inputs, no new permissions, and the only change for an `@v1` repo that does
not opt in is the new *turned off* row below. Validated on python-private as
`v1.5.0-rc.2` (see *Validation status* below).

- **`enable_sast`** (default `false`) runs Semgrep CE on the source. It needs no
  installed dependencies, so the job has no Setup step. Languages: `js`
  (`p/javascript`, `p/nodejs`), `ts` (`p/typescript`, `p/nodejs`) and `python`
  (`p/python`); `flutter` and `unity` hard-fail as not yet implemented.
- **Blocking level.** `docs/CHECK-POLICY.md` says SAST blocks on CRITICAL.
  Semgrep rates findings ERROR, WARNING or INFO, so CRITICAL is its top level,
  ERROR. **`sast_fail_on`** (default `ERROR`) sets the lowest level that fails
  the check; WARNING and INFO are shown and never block unless it is lowered.
- **`sast_rulesets`** replaces the per-language defaults (registry ids or rule
  files/folders in the repo; URLs and `auto` are refused). **`sast_exclude_paths`**
  adds exclusions to Semgrep's own defaults.
- **Where the branch scope lives.** The central workflow stays branch-agnostic:
  PRs into `main` / `release/*` and the nightly run are an expression and a
  `schedule:` job in the consumer's `ci.yml` (README Scenario 9).
- **Output.** A findings table (severity, rule with link, CWE, location,
  message) in the job summary and in the log of the failing step, up to 15
  annotations, SARIF to code scanning and the `sast-sarif` artifact, and a
  `sast-results` artifact (severity, rule, file, line only) read by CI Result
  and the AI review. Semgrep's embedded source lines are removed from the
  stored SARIF, because a flagged line could hold a credential.
- **CI Result** gets a SAST row and counts SAST among the blocking checks when
  it is on. SAST is never "not needed" on a docs-only PR. The AI review's table
  gets the same row, its security section covers SAST findings (rule, severity,
  file and line, never Semgrep's message), and the section is now titled
  *Security (dependencies, secrets and code scan)*.
- **Install.** Semgrep comes from `.github/actions/sast/requirements.lock`: one
  exact version with a SHA-256 for it and every dependency
  (`pip install --require-hashes --only-binary=:all:`). No account, token or
  usage data goes to Semgrep (metrics and the version check are off). The rules
  themselves are downloaded from semgrep.dev on every run.
- **A scan that did not run is not a pass.** Semgrep exiting non-zero (exit 7
  for a ruleset it cannot download, which still writes a report file), a
  missing report, or **0 files scanned** fails the check and says it is an
  infrastructure or configuration problem rather than a finding.
- **Every consumer sees one new row.** Existing `@v1` repos get a *SAST ➖
  turned off* row in the CI Result and AI review tables.

**Starter templates** now turn SAST on for PRs into `main` / `release/*` and in
the nightly job. A repo that already copied a template is not changed; add the
two `enable_sast` lines to get it.

**Validation status**
- Done: unit tests (`tests/test_parse-semgrep-results.mjs`, plus SAST cases in
  `test_ci-result.mjs` and `test_llm-review.mjs`); the action's `run:` steps
  executed end to end on Linux (WSL) against a small fixture with the pinned
  Semgrep 1.188.0, installed from the lock file with `--require-hashes`, for the
  blocking-findings, advisory-only, `fail_on: WARNING`, missing-ruleset
  (exit 7), 0-files, unsupported-language and URL-ruleset cases. The parser was
  written against that real JSON and SARIF output.
- Done: `actionlint` (workflows, templates, consumer `ci.yml`) and `shellcheck`
  (all 49 composite-action steps and the helper scripts) clean locally.
- Done, on GitHub Actions with `v1.5.0-rc.2`, python-private (the PR-comment
  evidence is from screenshots):
  - **#27 `v1.5.0-test/sast-green`** (md5, WARNING only): all 11 checks passed.
    The AI review's security section listed the md5 finding (Medium) at
    `src/ci_fixture/hashing.py:6`.
  - **#28 `v1.5.0-test/sast-fail`** (`subprocess` with `shell=True`, ERROR):
    `CI / Checks / SAST` failed and so did `CI / Checks / CI Result`; the
    other checks passed. The AI review table showed *SAST ❌ 1 finding(s): 1
    error*, and its security section listed the finding (High) at
    `src/ci_fixture/shell.py:6`.
- Done, on the #28 run page: the SAST job summary shows the counts and the
  findings table (rule link, CWE-78, `shell.py:6`, message); an annotation
  `SAST ERROR: subprocess-shell-true` at `src/ci_fixture/shell.py#L6`; the
  `sast-sarif` (26.2 KB) and `sast-results` (304 B) artifacts are uploaded. The
  SARIF upload to code scanning was refused with "Advanced Security must be
  enabled for this repository", the same as for lint, dependency scan and
  secret scan on this repo; it is `continue-on-error`, so it does not change
  the result, and the table, annotation and artifacts are the parts that work
  without the license.
- Done: the runner repo's own self-check on PR #14 (`actionlint`, `shellcheck`,
  unit tests) is green.
- Done, after the release, once the runner repo was made public: python-public
  PR #3 on `@v1` (passing path). The jobs started (before, they ended with
  "workflow was not found"), 10 checks succeeded and 4 were skipped as
  expected, and GitHub posted its code-scanning set-up notice on the PR, so the
  SARIF upload is accepted on a public repo.
- **Not done:** a run on a TypeScript consumer; SARIF alerts seen under
  Security → Code scanning (the public run had clean code); a failing path and
  a fork PR on a public repo.

---

## v1.4.1 — 2026-12-04

Released from `v1.4.1-rc.1` with no code changes; only the internal refs
moved to `@v1.4.1`. `v1` now points here.

Two fixes found when reviewing `v1.4.0`. No new inputs and no permission
changes. Both only make the workflow do more: fewer PRs skip checks, and
less is sent to the AI provider.

**Committed secrets no longer reach the AI provider.** Since `v1.0.0` the AI
review sent the PR diff as it is, so a committed key went to the provider
(python-private #22 sent a fake AWS key to `gpt-4o`). The prompt only told the
model not to repeat it. Now:

- **Files the secret scan flagged are withheld whole** from the diff the model
  sees. Whole files, because the scan's line numbers can point at an earlier
  commit in the PR. The model still gets the scan's rule, file and line, so it
  still explains the finding.
- **Well-known key formats are masked** in everything sent, as
  `[REDACTED:<kind>]`, including keys the scan missed or with the scan off:
  private-key blocks, AWS access keys, GitHub, Slack, Stripe, OpenAI and
  Anthropic tokens, Google API keys, JWTs, passwords in URLs, and quoted values
  assigned to names ending in `password`, `secret`, `token`, `api_key` and the
  like. The model is told a masked value is still a committed credential.
- **Fail closed:** with the secret scan on but no readable report (it crashed,
  was cancelled or skipped), no model is called. The comment says *AI model:
  not called: the secret scan results are unavailable*.
- The **AI model** line counts withheld files and masked values.
- `summarizeSecrets` now lists every flagged file, not only the first 25
  findings.

**The docs-only skip list no longer skips code or test data.** `v1.4.0`'s
default (`*.md`, `docs/**`, `*.png`, …) matched `docs/examples/app.ts`,
`docs/package-lock.json`, `docs/conf.py`, `tests/fixtures/expected.md`,
`tests/__snapshots__/a.png`, `src/locales/en.md` and `src/assets/logo.png`, so
a PR changing only those skipped lint, tests and coverage, and CI Result
passed. The starter templates turn this on. Now:

- **A leading `/` anchors a glob at the repo root** (`/*.md` is `README.md`,
  not `docs/x.md`). This applies to `llm_exclude_paths` too.
- **New default `skip_unchanged_paths`:** Markdown, MDX, reStructuredText,
  `LICENSE*` and `CODEOWNERS` at the root only; Markdown, MDX,
  reStructuredText and images inside `docs/` only; issue and PR templates and
  `.github/CODEOWNERS`.
- **Test folders never skip, whatever the list says:** a changed file under a
  folder named `test`, `tests`, `__tests__`, `spec`, `specs`, `fixtures`,
  `__fixtures__`, `__snapshots__`, `__mocks__` or `testdata` runs every check.
  The Validate inputs summary says when this forced a full run.
- The default is kept in `scripts/changed-files.mjs` too, and a test checks
  the two match.

**Upgrade note:** a repo with its own `skip_unchanged_paths` keeps it, but its
test-folder files now always run every check. If a key was reviewed by the AI
before this release and was real, rotate it.

**Validated (`rc.1`, 2026-12-04)**:
- **Runner PR #12:** self-check green, including `actionlint`.
- **python-private, PRs into `release/v1.4.1-test`:**
  - **#24** (fixture-only: `tests/fixtures/expected.md` plus `src/ci_fixture/README.md`): lint, unit tests and coverage **ran**. All 10 checks are green.
  - **#25** (readme-only: root `README.md`): lint, unit tests and coverage were skipped as ⏭️ *not needed*, and CI Result is green. The AI comment says *AI model: not called: only docs or other skip-listed files changed*.
  - **The `v1.4.1-test/secret` PR** (secret: a fake AWS key in `config/aws.env`, and a password in `config/app.ini`):
    - The secret scan ❌ flagged `config/aws.env`.
    - The AI model line reads *reviewed 1 of 2 changed file(s), 1 withheld because the secret scan flagged them, 1 value(s) that look like credentials masked*.
    - The model still raised both as **High** items (`config/aws.env:2` and `config/app.ini:3`), working from the scan finding and the `[REDACTED:credential]` marker. Neither value appears in the comment.

---

## v1.4.0 — 2026-12-03

Phase 3 of the improvement plan: skip the checks a docs-only PR cannot
affect. It is additive and off by default: two new inputs, no permission
changes, and nothing changes for `@v1` repos until they opt in.

- **`enable_skip_unchanged`** (default `false`). On a pull request whose
  changed files all match `skip_unchanged_paths`, lint, unit tests and
  coverage are skipped. The secret scan and dependency scan always run.
  Pushes, nightly runs and manual runs never skip.
- **`skip_unchanged_paths`**. The default covers:
  - Markdown and reStructuredText: `*.md`, `*.mdx`, `*.rst`
  - `docs/**`, `LICENSE`, `LICENSE.*`, `CODEOWNERS`, `.github/ISSUE_TEMPLATE/**`
  - Images: `*.png`, `*.jpg`, `*.jpeg`, `*.gif`, `*.webp`
- **CI Result counts the skipped checks as not needed.** They show ⏭️
  *not needed* and do not fail it, so a required CI Result check never leaves a
  docs PR waiting. The AI review table words them the same way, and the
  model is told they were not needed.
- **No AI model call on a docs-only PR** (`rc.2`). The AI review comment says
  *AI model: not called: only docs or other skip-listed files changed*, lists
  the changed files, and keeps the check table. Its verdict comes from the
  checks, so a secret in a doc still reads *Needs changes*.
- **Every AI review comment states whether a model ran** (`rc.2`): either
  *AI model: `gpt-4o` reviewed N of M changed file(s)* or *AI model: not
  called: …* (docs-only or lockfile-only). From `rc.3` it is said once, at
  the top: the footer no longer repeats the model, provider or file count.
- **The safe direction is always "run everything":** a file not on the list,
  no changed files, a checkout that is not the PR's merge commit, or a git
  error all mean every check runs (with a warning for the errors). Renames
  count both paths (`--no-renames`), so moving code into `docs/` doesn't
  skip.
- How it works: `validate-inputs` checks out the PR's merge commit with
  `fetch-depth: 2` (only when the flag is on and the run is a PR), and the new
  `changes` action lists `HEAD^1..HEAD` and outputs `skip_unchanged`. New
  script `scripts/changed-files.mjs` with `tests/test_changed-files.mjs`
  (12 tests). There are 7 new tests across `test_ci-result.mjs` and
  `test_llm-review.mjs`.
- **Shorter check names in the starter templates.** The calling jobs are
  now named `PR`, `After merge` and `Nightly`, so checks read
  `CI / PR / Lint` instead of `CI / pr-checks / Lint`, and the one check to
  require is `PR / CI Result`. The README explains the three-part name
  (workflow / calling job / check) and why `CI / CI / …` happens. A repo
  already requiring `pr-checks / CI Result` that copies the new template
  must update its branch rule. Nothing changes in `central-ci.yml`.
- The starter templates turn it on (`enable_skip_unchanged: true`) for their
  PR job. Repos that already copied a template keep it off until they add
  the line.

### Validation (`v1.4.0-rc.1` to `rc.3`, 2026-12-03)

All on python-private PRs into `release/v1.4-test`, with `enable_skip_unchanged: true`:

- **#20, docs only** (`README.md`, `docs/setup.md`):
  - Lint, Unit Test and Coverage were skipped.
  - CI Result passed, with "3 skipped, 7 successful".
  - The AI table showed ⏭️ *not needed*.
  - With `rc.2`, the comment said *AI model: not called* and listed "Changed file(s) (2)".
- **#21, docs and code** (`README.md` and a `.py` file): every check ran and passed. With `rc.3`, the comment showed *AI model: `gpt-4o` via `openai-compatible` reviewed 2 of 2 changed file(s)* once at the top, and the footer no longer repeats it.
- **#22, docs with a fake AWS key:** lint, tests and coverage were skipped, but Secret Scan failed and CI Result failed, so the scans still run on docs-only PRs. The AI comment said *not called* with *Needs changes* from the checks.
- `self-check` was green on runner PR #9 (actionlint, shellcheck, unit tests), and python-private #23 (`release/v1.4-test` → `main`) ran every check green.

---

## v1.3.0 — 2026-12-03

> **Released together with v1.1.0 and v1.2.0.** Those two versions never got
> tags of their own, so `v1.3.0` is the first release that contains them. `v1`
> moves from `v1.0.0` straight to `v1.3.0`. Their sections below list what
> `@v1` consumers gain.

### Upgrading from `v1.0.0`

- On `@v1`, nothing needs to change. No input was renamed or removed, and no
  new permission is needed. CI Result uses `contents: read` and
  `pull-requests: write`, which `v1.0.0` already requires.
- New: a **CI Result** status check appears on every run. To make it the one
  required check, add `<job id> / CI Result` in branch protection, for example
  `pr-checks / CI Result`.
- Dependency caching (`enable_cache`) is on by default from `v1.2.0`. Set
  `enable_cache: false` to opt out.


Phase 2 of the improvement plan: one combined result, and no AI spend on
PRs with nothing to review. Builds on `v1.2.0-rc.1`. Additive: one new input
with a default, and one new job that needs only permissions consumers
already grant (`contents: read`, `pull-requests: write`).

- **CI Result job** (always on). Runs last, after every check, even when
  checks failed. Writes one table to its job summary with every check's
  outcome and key numbers (findings, test counts, coverage %, vulnerable
  packages), and **fails when any turned-on check did not pass**: failed,
  cancelled, or never ran (e.g. coverage skipped because tests failed). The
  decision uses the jobs' results only; the parsed files only add detail.
  The advisory AI review is not part of it. Repos can now require this one
  status check instead of one per check.
- **`enable_summary_comment`** (default `false`): also posts the CI Result
  table as one PR comment, edited on each push. Not posted when
  `enable_llm_review` is on: the AI review comment already shows the same
  table, so a PR gets one comment, not two (`rc.2`).
- **The AI review's check table now uses the CI Result wording** (`rc.3`).
  - A turned-off check reads ➖ "turned off".
  - A turned-on check that did not pass is ❌ with the reason. For example, Coverage after failing tests now reads ❌ "did not run because Unit tests did not pass" instead of ➖ "not run".
  - With one comment per PR, that comment no longer looks milder than the check that blocks.
  - `central-ci.yml` passes the five on/off flags to the AI review. `row()` moved to `check-results.mjs` and is shared.
- **AI review skips the model call** when every file a PR changes matches
  `llm_exclude_paths`, e.g. a lockfile-only Dependabot bump. The comment
  then says there was nothing to review, lists those files, and still shows
  the check results.
- **More generated files excluded from the AI review by default:** `uv.lock`,
  `*.g.dart`, `*.freezed.dart`, `*_pb2.py`, `*_pb2.pyi`, `*.snap`,
  `**/__generated__/**`.
- **Fix from the Phase 1 review:** `node_modules` is no longer cached for
  npm projects whose `package.json` has its own install scripts (`prepare`,
  `postinstall`, …). A cache hit skips `npm ci` and so skipped those scripts,
  which can create files outside `node_modules` (a `prepare` that runs
  `tsc`, generated code, git hooks). Such projects still get npm's download
  cache. New helper `npm_root_install_scripts` in `scripts/lib.sh`.
- The check-result parsing that the AI review used moved to a shared
  `scripts/check-results.mjs`, used by both the AI review and the new
  `scripts/ci-result.mjs`. New tests: `tests/test_ci-result.mjs` (18),
  4 more in `tests/test_llm-review.mjs`, 6 more in `tests/test_lib.sh`.
- `self-check` now also runs every helper-script test suite.
- Starter templates suggest requiring `pr-checks / CI Result` in branch
  protection.

### Validation (`v1.3.0-rc.1` to `rc.3`, 2026-12-03)

- `self-check` is green on runner PR #7. That includes the new "Unit tests (helper scripts)" job.
- **python-private PR #17** (green path):
  - All 10 checks passed.
  - With `rc.1`, CI Result was ✅ with "all 5 blocking check(s) passed", and both comments were posted.
  - With `rc.2`, CI Result stayed ✅.
- **python-private PR #18** (red path, with a deliberately wrong assertion):
  - CI Result and Unit Test failed, and Coverage was skipped.
  - With `rc.1`, the CI Result comment said "2 of 5 blocking check(s) did not pass". Unit tests showed "4 passed, 1 failed", and Coverage said "did not run because Unit tests did not pass".
  - With `rc.2`, CI Result is still ❌, the AI review comment was updated, and the old CI Result comment was left as it was (the AI review is on).
  - With `rc.3` (commit `bef0b63`), the AI review table reads Coverage ❌ "did not run because Unit tests did not pass", the same as CI Result. Before, it read ➖ "not run".
- **python-private PR #19** (only `uv.lock` changed): the AI review comment said "Nothing for the AI to review" and listed the excluded file. It read "no model call", and its verdict came from the checks only. It still worked with `rc.3` (commit `701edbb`), and all 10 checks passed.
- Not exercised on a real consumer: the `npm_root_install_scripts` path, which means npm with `prepare` or `postinstall`. Unit tests cover it.

---

## v1.2.0 — released as part of v1.3.0 (test version `v1.2.0-rc.1`)

Phase 1 of the improvement plan: faster runs and an easier start. Builds on
`v1.1.0-rc.4`. Additive only: one new input with a default, no permission
changes, so `@v1` consumers need to do nothing.

- **Dependency caching** (`enable_cache`, default `true`). The setup action
  saves installed dependencies and reuses them on an exact match:
  `node_modules` for single-package npm projects (skips `npm ci`), the
  download store for pnpm, yarn and npm workspaces, and a virtualenv for
  Python (skips `pip install`; rebuilt weekly so loose version ranges still
  update). Keys include OS, exact runtime version and a hash of every
  dependency file. A cache outage only warns. Each job's summary says
  whether it restored or installed.
- **Python now installs into a virtualenv** (`$RUNNER_TEMP/ci-python-venv`,
  first on `PATH`) instead of the runner's global Python. Tools are still
  found as `ruff`, `pytest`, `python -m pytest`.
- **pnpm and yarn are now cached** (their store was never cached before).
  pnpm installs with `--prefer-offline`.
- **Starter templates**: `templates/ci-ts.yml`, `ci-js.yml`,
  `ci-python.yml`, complete org-policy `ci.yml` files with `CHANGE ME`
  markers. `self-check` runs actionlint on them.
- **Cancel old runs**: documented `concurrency:` block (in the templates and
  the README). It lives in the consumer's `ci.yml`, never cancels pushes to
  `main` or nightly runs.
- ESLint's own cache was considered and left out on purpose: with
  type-aware rules it can reuse a stale result and let an error through.
- New `scripts/lib.sh` helpers `npm_uses_workspaces` and
  `python_deps_fingerprint`, with 11 new cases in `tests/test_lib.sh`.

### Validation (`v1.2.0-rc.1`, 2026-12-02)

- `self-check` green, including actionlint on the templates.
- **python-private PR #15**:
  - Cache reuse: the second push restored the virtualenv (exact match), so `pip install` was skipped and Setup took about 3 s.
  - Cache miss: adding `six` to `requirements.txt` produced a new key.
  - Cancel old runs: the run for `602c32b` showed "1 successful and 8 cancelled checks", and the newer push ran green.
- **python-private PR #16**: a deliberately wrong assertion kept Unit Test red on both the first run and a cache-restored second run (exact match, `pip install` skipped). Coverage was skipped after the failure.
- **ts-private PR #2**: the second push restored `node_modules` (exact match), so `npm ci` was skipped and Unit Test passed. Coverage and Dependency Scan fail on purpose in that fixture (coverage below 80%, `lodash@4.17.15` CVE); caching does not affect them.
- Not exercised on a real consumer: pnpm and yarn store caching, and npm workspaces.

---

## v1.1.0 — released as part of v1.3.0 (test version `v1.1.0-rc.4`)

> `rc.4` because `v1.1.0-rc.1` … `rc.3` already exist: they were the
> candidates for `v1.0.0`, tagged before that version name was settled.

AI review fixes found while validating `v1.0.0` on python-private (PRs #13,
#14). No input or permission changes; consumers on `@v1` get this once
`v1.1.0` is released and `v1` moves.

- **The AI review now reads the dependency scan and secret scan too.** Two
  new rows in the results table, a new **Security** section, and the review
  job waits for both scans. Dependency findings carry package, installed
  version, advisory and fixed version. From the secret scan only the rule,
  file and line are used — never the (already redacted) message or any part
  of a secret.
- **The verdict follows the checks.** A failed secret or dependency scan
  now means "Needs changes" (#14 said "Looks good" on a committed AWS key).
- **No "Nothing to flag" under a failed check.** If a check failed and the
  model listed no points for it, the section says so instead.
- **Stricter prompt:** every concern in an assessment must also be a
  checkbox item; anything shaped like a credential is High even when the
  code labels it fake or a test value; dependency items take the scanner's
  severity (#13 rated a HIGH advisory "Medium").
- `dependency-scan` also uploads osv-scanner's JSON as the
  `dependency-scan-results` artifact (additive). `llm-review` has two new
  inputs, `dependency_scan_result` and `secret_scan_result`, wired by
  `central-ci.yml`.
- Tests: 7 new cases in `tests/test_llm-review.mjs` (35 total).

---

## v1.0.0 — 2026-10-27

> Released by the repo owner on 2026-10-27 with some validation items still
> open (see the checklist at the bottom). The `v1.1.0-rc.*` tags were its
> release candidates; they were named before the first stable version was
> settled. `v1` points at this release.

The first stable release of the org's central CI. A consumer repo calls one
reusable workflow, turns checks on with boolean flags, and gets five
blocking checks for **JavaScript, TypeScript and Python** with the same
summaries, annotations and SARIF output everywhere, plus an optional,
advisory **AI review** of each pull request.

```yaml
jobs:
  ci:
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: python   # js | ts | python
```

### What v1.0.0 contains

#### Reusable workflow: `central-ci.yml`

- The single entry point for consumers (`workflow_call`).
- Inputs: `language`, `working_dir`, `runner_label`, `enable_lint`,
  `enable_unit_test`, `enable_coverage`, `enable_dependency_scan`,
  `enable_secret_scan`, `coverage_threshold` (default `80`),
  `python_version` (default `3.12`), and the AI review inputs below.
- Every check sits behind its own flag. Enabling exactly one check runs
  exactly that check.
- A `validate-inputs` job fails fast on an unsupported `language` (and lists
  the supported ones) or on coverage enabled without unit tests.
- Branch-agnostic. Each consumer owns its triggers and branch policy.

#### Languages

| Language | Support |
|---|---|
| `js`, `ts` | All five checks |
| `python` | All five checks |
| `flutter`, `unity` | Accepted as values; every check hard-fails with "not yet implemented" |

#### Checks

| Check | JS / TS | Python | Blocks on |
|---|---|---|---|
| Setup | `actions/setup-node`; installs from the npm / pnpm / yarn lockfile | `actions/setup-python` with pip cache; installs `requirements.txt`, or `pyproject.toml` with the `dev` extra | missing lockfile / dependency file, failed install |
| Lint | ESLint → SARIF (`@microsoft/eslint-formatter-sarif` 3.1.0) | `ruff check` → SARIF, paths made repo-relative | findings (ESLint: `error` and up) |
| Unit test | Jest or Vitest, auto-detected | `pytest`, JUnit summary + per-failure annotations | failing tests, no tests collected, runner missing |
| Coverage | lcov / Istanbul json-summary | `pytest-cov` Cobertura XML | line coverage < `coverage_threshold` |
| Dependency scan | osv-scanner 2.5.1 on the lockfile | osv-scanner on `requirements.txt` / `poetry.lock` / `Pipfile.lock` | HIGH or CRITICAL vulnerability |
| Secret scan | Gitleaks 8.30.1 | same | any finding |

Behaviour shared by every check:

- **Findings and crashes are kept apart.** A real problem and a broken
  tool / config / network both fail the job, but the message says which one
  it was. Nothing passes because a tool was missing or produced no output.
- **Readable output.** A job-summary table, up to 15 inline annotations on
  the PR diff, and a final *Enforce* step that says what to do.
- **SARIF.** Lint, dependency scan and secret scan upload SARIF to the
  Security tab (where GitHub Code Security is available; otherwise the step
  warns and continues), and always as a downloadable artifact:
  `lint-sarif`, `dependency-scan-sarif`, `secret-scan-sarif` (30 days).
  Unit test publishes `coverage-report` (7 days) for the coverage job.

Dependency-scan specifics:

- One row per real vulnerability: GHSA / PYSEC / CVE records that alias each
  other are merged.
- A table of **Severity | Package | Installed | Vulnerability | Fixed in**,
  highest severity first, appears in the job summary *and* in the *Enforce*
  step's log, under a failure message that says which command fixes it
  (npm / pnpm / yarn, or pip / poetry / pipenv).
- Advisories with no usable severity are listed as `UNKNOWN` and never block.

Secret-scan specifics:

- `pull_request`: scans only the PR's commits (`base..head`).
- `push`: scans the full history reachable from the pushed commit, never
  other branches.
- Matched values are always redacted (`--redact`).

#### Advisory AI review (optional, off by default)

- `enable_llm_review` (default `false`) adds two jobs: `llm-preflight`
  checks the `ai_token` secret and the provider settings within seconds, and
  `llm-review` reviews the PR diff together with the lint, unit-test and
  coverage results, then posts **one** PR comment (updated on each push) with
  a verdict, a results table and a checkbox per point.
- Never blocks: both jobs are `continue-on-error`; the review job gets
  `pull-requests: write` at most. Pull requests only; pushes skip it with a
  notice.
- Any model: `llm_provider` (`openai-compatible`, `anthropic`, `gemini`),
  `llm_base_url`, `llm_model`. Groq, OpenRouter, Ollama, Gemini's OpenAI
  endpoint etc. work through `openai-compatible`. Validated live with Gemini.
- Other inputs: `llm_max_output_tokens`, `llm_timeout_seconds`,
  `llm_max_diff_kb`, `llm_max_findings`, `llm_exclude_paths`. New optional
  secret: `ai_token`.
- PR content is treated as untrusted: fenced in the prompt, reply validated
  against a fixed shape, posted text escaped, mentions and links defused.
- Scripts `llm-client.mjs` and `llm-review.mjs` with unit tests.
  `unit-test` also uploads the raw runner report as `unit-test-results`.

#### Security

- Every third-party action pinned to a full commit SHA:
  `actions/checkout` v7.0.1, `actions/setup-node` v7.0.0,
  `actions/setup-python` v7.0.0, `actions/upload-artifact` v7.0.1,
  `actions/download-artifact` v8.0.1,
  `github/codeql-action/upload-sarif` v4.37.8.
- Downloaded binaries (osv-scanner, gitleaks) are pinned by version and
  verified against a SHA-256 before they run.
- Least-privilege `permissions:` on every job (`contents: read`, plus
  `security-events: write` / `actions: read` only where SARIF is uploaded).
- Inputs and event data reach shell only through `env:`. No
  `pull_request_target`. No secrets needed beyond `GITHUB_TOKEN`, except the
  optional `ai_token` for the AI review.

#### Repo tooling and docs

- `self-check.yml`: actionlint on workflows, plus shellcheck on `scripts/`,
  `tests/` and every composite action's `run:` blocks.
- Helper scripts with unit tests: `parse-coverage.mjs`,
  `parse-osv-results.mjs`, `summarize-sarif.mjs`, `summarize-junit.mjs`,
  `lib.sh`.
- README, `docs/CHECK-POLICY.md`, and copy-paste consumer workflows in
  `docs/consumers/typescript.md` and `docs/consumers/python.md`.

### Fixed during the release candidates

- **rc.2:** the secret scan on `push` scanned every branch, so a secret on
  an unrelated, unmerged branch failed the scan of `main`. It now scans only
  the pushed commit's ancestry. **Do not use `v1.1.0-rc.1`.**

### Known limitations

- Linux x64 runners only (the downloaded scanner binaries are linux_amd64).
- Some action inputs are not exposed through `central-ci.yml` yet and run at
  their defaults: `fail_on` (`error`), `severity_threshold` (`HIGH`),
  `test_command`, `coverage_file`, `node_version` (`20`), `pip_extras`
  (`dev`).
- osv-scanner reads `requirements.txt` literally. Unpinned or missing
  transitive dependencies are not scanned, so pin with `pip freeze` or use a
  lockfile.
- Advisories that carry only a CVSS vector (no label or score) are reported
  as `UNKNOWN` and do not block.
- The workflow's internal action refs are pinned to this release's own tag,
  not to whatever ref the consumer called.
- `self-check.yml` does not run the script unit tests yet. They run locally.
- **Public repositories can't use this release** while this repo is private:
  GitHub refuses with "workflow was not found" before any job starts.
- AI review: a wrong `llm_base_url` / `llm_model` passes the token check and
  only fails in the review job; the review does not read dependency-scan or
  secret-scan results, so its verdict can say "Looks good" on a PR those
  scans block; line numbers it cites can be off by a few lines (it reads the
  diff, not whole files); PRs from forks and Dependabot get no review (no
  secrets).
- Not included yet (later phases): SAST, IaC scan, SBOM, Flutter, Unity.

### Upgrading

- From `@main` or `@v1.1.0-rc.*`: change the ref to `@v1` (automatic
  `v1.x.y` fixes) or `@v1.0.0` (fixed). No input changes are needed.
- **Required:** add `pull-requests: write` to your `ci.yml`'s `permissions:`
  (next to `contents: read`, `security-events: write`, `actions: read`), even
  if you don't use the AI review. GitHub checks every nested job's
  permissions before the run starts, including jobs whose check is turned
  off, so without it the run fails at once with *"nested job 'llm-review' is
  requesting 'pull-requests: write', but is only allowed 'pull-requests:
  none'"*. Found on python-private after release.
- Private consumers need this repo's Settings → Actions → General → Access
  set to "Accessible from repositories in the organization".

### Validation status at release

- [x] actionlint + shellcheck green (run locally on `Feature/LLM-Review`)
- [x] Script unit tests pass locally (7 suites)
- [x] python-private: PR into `main`, all five checks green
- [x] python-private: push to `dev` runs lint only, green
- [x] ts-private: AI review on every branch with Gemini; comment checked
      against the code (lint, tests, coverage facts all correct)
- [x] ts-private: a rejected `AI_TOKEN` is caught by the token check
- [x] Release approved; merged to `main`
- [x] python-private on `@v1` (2026-10-27, PRs #9–#14 into `main`):
      #9 all green; #10 fails only Lint; #11 fails only Unit Test (Coverage
      skipped, as designed); #12 fails only Coverage; #13 fails only
      Dependency Scan; #14 fails only Secret Scan
- [x] AI review with OpenAI (`gpt-4o`), scoped to PRs into `main`: ran and
      commented on #9–#14; the results table matched every run
- [x] Nightly-scan rationale confirmed for real: `certifi==2026.7.22` passed
      in early October and was flagged CRITICAL (GHSA-6q48-6c7w-9gw2) on
      2026-10-20; fixed in python-private by bumping to 2026.10.23
- [ ] python-private: push to `main`, all five green (confirms the secret-scan fix)
- [ ] python-private: manual run with a single check runs only that check
- [ ] AI review: skipped on a PR into a branch that isn't opted in (`dev`);
      missing `AI_TOKEN`
- [ ] ~~python-public~~: not possible while this repo is private (see Known limitations)

Observed AI review quality (advisory, not blocking): on #11 it named the
right failing test and cause but linked line 12 instead of 10; on #14 it said
"Looks good" although the PR adds a fake AWS key, because the review does not
see secret-scan or dependency-scan results (see Known limitations).
