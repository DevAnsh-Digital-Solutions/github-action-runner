# Consumer workflow: Flutter

> **Quickest start:** copy [`templates/ci-flutter.yml`](../../templates/ci-flutter.yml):
> the full org-recommended setup with comments, including
> [cancel old runs](../../README.md#cancel-old-runs). Use a variant below
> only if you want fewer checks.

Copy one of the variants below into your repo as `.github/workflows/ci.yml`.
They work for a Flutter **app** and a Flutter or Dart **package**. Before you
start, check [Will it work for my repo?](../../README.md#1-will-it-work-for-my-repo).

Flutter gets lint, unit tests, coverage, the dependency scan and the secret
scan. **SAST is not available for Flutter yet**: leave `enable_sast` off (it
is off by default), or the SAST job stops with "not yet implemented".

## What your project needs

| For | You need |
|---|---|
| any check | `pubspec.yaml` and a **committed** `pubspec.lock` |
| lint | nothing extra: `dart analyze` reads your `analysis_options.yaml` |
| unit tests | at least one `*_test.dart` under `test/`, and `flutter_test` in `dev_dependencies` |
| coverage | nothing extra |
| dependency scan | the committed `pubspec.lock` |

`flutter create` gives you all of this except the committed lockfile: run
`flutter pub get` and commit `pubspec.lock`. A package usually leaves it out
of git; this CI needs it, so it installs and scans exactly what you tested.

Set `flutter_version` to the version your team uses (`flutter --version`).
Left empty, CI installs the newest release on `flutter_channel` (default
`stable`), so a Flutter release can change lint or test results with no
change on your side.

## Variant 1: lint and tests on every PR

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
      language: flutter
      flutter_version: '3.27.1'   # CHANGE ME to your Flutter version
      enable_lint: true
      enable_unit_test: true
      enable_coverage: false
      enable_dependency_scan: false
      enable_secret_scan: false
```

## Variant 2: everything (no SAST)

Every check on by default except SAST and the AI review, so this is enough:

```yaml
    with:
      language: flutter
      flutter_version: '3.27.1'   # CHANGE ME
      coverage_threshold: 70      # CHANGE ME to your team's minimum
```

## What fails the checks

| Check | Fails on |
|---|---|
| Lint | an analyzer **error** (code that won't compile, wrong types). Warnings (unused import, dead code) and infos (lint hints) are listed but don't fail |
| Unit tests | a failing test, or a test file that doesn't compile (listed as a failed test with the compiler error) |
| Coverage | `lines` coverage below `coverage_threshold` (from `coverage/lcov.info`) |
| Dependency scan | a HIGH or CRITICAL advisory for a package in `pubspec.lock` |
| Secret scan | anything that looks like a committed credential |

Problems that are setup, not findings, fail with a message saying what to do:
no `pubspec.lock`, `pubspec.lock` out of date with `pubspec.yaml`, or no test
files.

## Monorepo

If the Flutter project is in a subfolder (for example `app/` next to a
backend), set `working_dir: app`. Annotations still point at the right
files.
