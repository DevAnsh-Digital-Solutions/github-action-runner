# Consumer workflow: Unity

> **Quickest start:** copy [`templates/ci-unity.yml`](../../templates/ci-unity.yml):
> the full org-recommended setup with comments, including
> [cancel old runs](../../README.md#cancel-old-runs). Use a variant below
> only if you want fewer checks.

Copy one of the variants below into your repo as `.github/workflows/ci.yml`.
Before you start, check [Will it work for my repo?](../../README.md#1-will-it-work-for-my-repo).

Unity gets unit tests, coverage, the secret scan and SAST (a scan of your C#
scripts). **Lint and the dependency scan are not available for Unity**, so
turn them off (`enable_lint: false`, `enable_dependency_scan: false`). Both are
on by default and would otherwise stop with a message saying so:

- **Lint:** Unity writes the `.csproj`/`.sln` files a C# analyzer needs only
  inside the Unity Editor, so there is nothing to lint on a plain checkout.
- **Dependency scan:** Unity packages (`Packages/packages-lock.json`) aren't
  covered by any vulnerability database that osv-scanner reads.

## What your project needs

| For | You need |
|---|---|
| any check | `Assets/`, `Packages/manifest.json` and `ProjectSettings/ProjectVersion.txt` (tests run with the editor version it names) |
| unit tests | tests in a Unity Test Framework test assembly (EditMode, PlayMode or both), and the Unity license secrets below |
| coverage | the **Code Coverage** package, `com.unity.testtools.codecoverage` 1.2 or later (Window → Package Manager) |
| SAST | nothing extra |

Keep `Library/`, `Temp/`, `Logs/` and `UserSettings/` out of git (Unity's
standard `.gitignore` does that). CI caches `Library/` on its own.

### The Unity license

The tests run in the real Unity Editor ([game-ci](https://game.ci)'s Docker
image), and the editor won't start without an activated license. Add these
**repository secrets** (Settings → Secrets and variables → Actions):

| Secret | Personal license | Plus / Pro license |
|---|---|---|
| `UNITY_EMAIL` | ✅ your Unity account email | ✅ |
| `UNITY_PASSWORD` | ✅ its password | ✅ |
| `UNITY_LICENSE` | ✅ the contents of your `.ulf` license file | — |
| `UNITY_SERIAL` | — | ✅ the serial key |

game-ci explains how to get the `.ulf` file:
[game.ci/docs/github/activation](https://game.ci/docs/github/activation).
Then pass the secrets on in the `secrets:` block, as in the variants below.

When a secret is missing, the Unit Test job fails at once and names it
before downloading anything. Pull requests from **forks** get no secrets, so
their unit tests fail that way too.

## Variant 1: unit tests and coverage on every PR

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
    uses: DevAnsh-Digital-Solutions/github-action-runner/.github/workflows/central-ci.yml@v1
    with:
      language: unity
      coverage_threshold: 60      # CHANGE ME to your team's minimum
      enable_lint: false          # not available for Unity
      enable_dependency_scan: false
      enable_secret_scan: false
    secrets:
      unity_email: ${{ secrets.UNITY_EMAIL }}
      unity_password: ${{ secrets.UNITY_PASSWORD }}
      unity_license: ${{ secrets.UNITY_LICENSE }}   # or unity_serial for Plus/Pro
```

## Variant 2: everything available

```yaml
    with:
      language: unity
      coverage_threshold: 60      # CHANGE ME
      enable_lint: false
      enable_dependency_scan: false
      enable_sast: true
    secrets:
      unity_email: ${{ secrets.UNITY_EMAIL }}
      unity_password: ${{ secrets.UNITY_PASSWORD }}
      unity_license: ${{ secrets.UNITY_LICENSE }}
```

## Settings for Unity

| Setting | Default | What it does |
|---|---|---|
| `unity_test_mode` | `all` | `all` runs EditMode and PlayMode tests; `editmode` or `playmode` runs one kind. With `all`, a project that has only one kind fails with "wrote no result file" or "ran no tests", so set the one you use. |
| `unity_coverage_options` | `generateAdditionalMetrics;generateAdditionalReports;assemblyFilters:+<assets>` | Passed to the Code Coverage package. Keep `generateAdditionalReports`: it writes the report the coverage check reads. `assemblyFilters:+<assets>` measures only your own code under `Assets/`, not Unity's packages. |
| `enable_cache` | `true` | Also caches `Library/`, so later runs skip re-importing every asset. |

## What fails the checks

| Check | Fails on |
|---|---|
| Unit tests | a failing test (a failed assertion or an exception). Ignored and inconclusive tests are listed as skipped and don't fail |
| Coverage | `lines` coverage below `coverage_threshold` |
| Secret scan | anything that looks like a committed credential |
| SAST | a Semgrep `p/csharp` finding at `sast_fail_on` or above (default `ERROR`; for example, insecure `BinaryFormatter` use is a `WARNING`) |

Problems with the setup itself fail with a message saying what to do, and are
never shown as failing tests:
- a missing license secret
- a license that won't activate, C# compile errors or a Docker problem: the
  editor writes no result file, and the job says to check the editor log
- a test mode that has no tests
- no Code Coverage report (when coverage is on)

## How long it takes

The first run downloads the Unity Editor image (several GB) and imports the
whole project, so expect 10–20 minutes or more for a big project. Later runs
reuse the cached `Library/` folder, so they are faster, but the image still
downloads each time. Docs-only PRs skip the tests entirely
(`enable_skip_unchanged`).

## Monorepo

If the Unity project is in a subfolder (for example `game/` next to a
backend), set `working_dir: game`. Use only letters, digits, `_`, `-` and `/`
in the folder path: game-ci rejects other characters (a `.` inside a folder
name, too).
