#!/usr/bin/env bash
# tests/test_lib.sh
#
# Unit tests for scripts/lib.sh. Run directly: bash tests/test_lib.sh
# No external test framework: die()/require_cmd()/require_file() all call
# exit() on failure, so each case runs the function under test in its own
# `bash -c` subshell (via run_case) rather than sourcing lib.sh into this
# script's own shell, which would kill the test run on the first failure case.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lib_path="${script_dir}/../scripts/lib.sh"

failures=0
last_output=""

# run_case DESCRIPTION EXPECTED_EXIT COMMAND
# Runs COMMAND (a bash -c string) in a subshell, records its combined
# stdout+stderr in $last_output, and compares the exit code to EXPECTED_EXIT.
run_case() {
  local description="$1"
  local expected_exit="$2"
  local command="$3"
  local exit_code=0
  last_output="$(bash -c "${command}" 2>&1)" || exit_code=$?
  if [ "${exit_code}" -eq "${expected_exit}" ]; then
    echo "PASS: ${description}"
  else
    echo "FAIL: ${description} (expected exit ${expected_exit}, got ${exit_code})"
    echo "  output: ${last_output}"
    failures=$((failures + 1))
  fi
}

# assert_contains DESCRIPTION NEEDLE
# Checks that $last_output, as set by the preceding run_case, contains NEEDLE.
assert_contains() {
  local description="$1"
  local needle="$2"
  case "${last_output}" in
    *"${needle}"*)
      echo "PASS: ${description}"
      ;;
    *)
      echo "FAIL: ${description} (expected output to contain '${needle}')"
      echo "  output: ${last_output}"
      failures=$((failures + 1))
      ;;
  esac
}

# --- die() ---
run_case "die exits 1" 1 "source '${lib_path}'; die 'boom'"
assert_contains "die prints a ::error:: annotation" "::error::boom"

# --- require_cmd() ---
run_case "require_cmd passes for an existing command" 0 \
  "source '${lib_path}'; require_cmd bash"

run_case "require_cmd fails for a missing command" 1 \
  "source '${lib_path}'; require_cmd definitely-not-a-real-command-xyz 'install it from example.test'"
assert_contains "require_cmd's failure includes the install hint" "install it from example.test"

# --- require_file() ---
run_case "require_file passes for an existing file" 0 \
  "source '${lib_path}'; require_file '${script_dir}/test_lib.sh'"

run_case "require_file fails for a missing file" 1 \
  "source '${lib_path}'; require_file '${script_dir}/does-not-exist.txt'"
assert_contains "require_file's failure names the missing file" "does-not-exist.txt"

# --- summary() ---
summary_file="$(mktemp)"
run_case "summary appends when GITHUB_STEP_SUMMARY is set" 0 \
  "source '${lib_path}'; GITHUB_STEP_SUMMARY='${summary_file}' summary 'hello from test'"
if grep -q "hello from test" "${summary_file}"; then
  echo "PASS: summary wrote the line to GITHUB_STEP_SUMMARY"
else
  echo "FAIL: summary did not write the line to GITHUB_STEP_SUMMARY"
  failures=$((failures + 1))
fi
assert_contains "summary also echoes the line to the step's own log" "hello from test"
rm -f "${summary_file}"

run_case "summary no-ops (exit 0) when GITHUB_STEP_SUMMARY is unset" 0 \
  "unset GITHUB_STEP_SUMMARY; source '${lib_path}'; summary 'still visible in the log'"
assert_contains "summary still echoes to the log when GITHUB_STEP_SUMMARY is unset" "still visible in the log"

# --- detect_package_manager() ---
pm_dir="$(mktemp -d)"

touch "${pm_dir}/package-lock.json"
run_case "detect_package_manager finds npm" 0 \
  "source '${lib_path}'; [ \"\$(detect_package_manager '${pm_dir}')\" = npm ]"
rm -f "${pm_dir}/package-lock.json"

touch "${pm_dir}/pnpm-lock.yaml"
run_case "detect_package_manager finds pnpm" 0 \
  "source '${lib_path}'; [ \"\$(detect_package_manager '${pm_dir}')\" = pnpm ]"
rm -f "${pm_dir}/pnpm-lock.yaml"

touch "${pm_dir}/yarn.lock"
run_case "detect_package_manager finds yarn" 0 \
  "source '${lib_path}'; [ \"\$(detect_package_manager '${pm_dir}')\" = yarn ]"
rm -f "${pm_dir}/yarn.lock"

run_case "detect_package_manager dies with no lockfile" 1 \
  "source '${lib_path}'; detect_package_manager '${pm_dir}'"
assert_contains "detect_package_manager names all three accepted lockfiles" "package-lock.json, pnpm-lock.yaml, or yarn.lock"

rm -rf "${pm_dir}"


# --- detect_python_install_source() ---
py_dir="$(mktemp -d)"

run_case "detect_python_install_source dies when neither file exists" 1 \
  "source '${lib_path}'; detect_python_install_source '${py_dir}'"
assert_contains "detect_python_install_source names both accepted files" "requirements.txt or a pyproject.toml"

touch "${py_dir}/pyproject.toml"
run_case "detect_python_install_source finds pyproject.toml" 0 \
  "source '${lib_path}'; [ \"\$(detect_python_install_source '${py_dir}')\" = pyproject.toml ]"

touch "${py_dir}/requirements.txt"
run_case "detect_python_install_source prefers requirements.txt when both exist" 0 \
  "source '${lib_path}'; [ \"\$(detect_python_install_source '${py_dir}')\" = requirements.txt ]"

rm -rf "${py_dir}"

# --- detect_python_scan_files() ---
scan_dir="$(mktemp -d)"

run_case "detect_python_scan_files dies when no dependency file exists" 1 \
  "source '${lib_path}'; detect_python_scan_files '${scan_dir}'"
assert_contains "detect_python_scan_files names all three accepted files" "requirements.txt, poetry.lock, or Pipfile.lock"

touch "${scan_dir}/pyproject.toml"
run_case "detect_python_scan_files ignores pyproject.toml (not scannable)" 1 \
  "source '${lib_path}'; detect_python_scan_files '${scan_dir}'"

touch "${scan_dir}/Pipfile.lock"
run_case "detect_python_scan_files finds Pipfile.lock" 0 \
  "source '${lib_path}'; [ \"\$(detect_python_scan_files '${scan_dir}')\" = Pipfile.lock ]"

touch "${scan_dir}/requirements.txt" "${scan_dir}/poetry.lock"
run_case "detect_python_scan_files lists every file present, in a stable order" 0 \
  "source '${lib_path}'; [ \"\$(detect_python_scan_files '${scan_dir}')\" = 'requirements.txt poetry.lock Pipfile.lock' ]"

rm -rf "${scan_dir}"

# --- npm_uses_workspaces() ---
ws_dir="$(mktemp -d)"

run_case "npm_uses_workspaces is false with no package.json" 1 \
  "source '${lib_path}'; npm_uses_workspaces '${ws_dir}'"

echo '{"name":"app","version":"1.0.0"}' > "${ws_dir}/package.json"
run_case "npm_uses_workspaces is false for a single-package project" 1 \
  "source '${lib_path}'; npm_uses_workspaces '${ws_dir}'"

echo '{"name":"mono","workspaces":["packages/*"]}' > "${ws_dir}/package.json"
run_case "npm_uses_workspaces is true when workspaces are declared" 0 \
  "source '${lib_path}'; npm_uses_workspaces '${ws_dir}'"

rm -rf "${ws_dir}"

# --- npm_root_install_scripts() ---
is_dir="$(mktemp -d)"

run_case "npm_root_install_scripts dies when package.json is missing" 1 \
  "source '${lib_path}'; npm_root_install_scripts '${is_dir}'"

echo '{"name":"app","scripts":{"test":"jest","build":"tsc"}}' > "${is_dir}/package.json"
run_case "npm_root_install_scripts is false with only ordinary scripts" 1 \
  "source '${lib_path}'; npm_root_install_scripts '${is_dir}'"

echo '{"name":"app","scripts":{"prepare":"husky","postinstall":"node gen.js","test":"jest"}}' > "${is_dir}/package.json"
run_case "npm_root_install_scripts is true with prepare/postinstall" 0 \
  "source '${lib_path}'; npm_root_install_scripts '${is_dir}'"
assert_contains "npm_root_install_scripts names the scripts it found" "postinstall prepare"

echo '{"name":"app","scripts":{"prepare":""}}' > "${is_dir}/package.json"
run_case "npm_root_install_scripts ignores an empty script" 1 \
  "source '${lib_path}'; npm_root_install_scripts '${is_dir}'"

echo '{"name": broken' > "${is_dir}/package.json"
run_case "npm_root_install_scripts treats unparseable package.json as having scripts" 0 \
  "source '${lib_path}'; npm_root_install_scripts '${is_dir}'"

rm -rf "${is_dir}"

# --- python_deps_fingerprint() ---
fp_dir="$(mktemp -d)"

run_case "python_deps_fingerprint dies when the source file is missing" 1 \
  "source '${lib_path}'; python_deps_fingerprint '${fp_dir}' requirements.txt ''"
assert_contains "python_deps_fingerprint names the missing file" "requirements.txt' not found"

printf 'pytest==8.3.3\n' > "${fp_dir}/requirements.txt"
fp() { bash -c "source '${lib_path}'; python_deps_fingerprint '${fp_dir}' \"\$1\" \"\$2\"" _ "$1" "$2"; }
fp_base="$(fp requirements.txt '')"

run_case "python_deps_fingerprint prints a 64-character hash" 0 \
  "[ \"\$(printf '%s' '${fp_base}' | wc -c)\" -eq 64 ]"
run_case "python_deps_fingerprint is stable for the same inputs" 0 \
  "[ '$(fp requirements.txt '')' = '${fp_base}' ]"
run_case "python_deps_fingerprint changes with the extras list" 0 \
  "[ '$(fp requirements.txt dev)' != '${fp_base}' ]"

printf 'ruff==0.6.9\n' > "${fp_dir}/requirements-dev.txt"
fp_with_dev="$(fp requirements.txt '')"
run_case "python_deps_fingerprint changes when a sibling requirements file appears" 0 \
  "[ '${fp_with_dev}' != '${fp_base}' ]"

mkdir -p "${fp_dir}/requirements"
printf 'black==24.8.0\n' > "${fp_dir}/requirements/lint.txt"
run_case "python_deps_fingerprint includes requirements/*.txt" 0 \
  "[ '$(fp requirements.txt '')' != '${fp_with_dev}' ]"

printf '[project]\nname = "x"\n' > "${fp_dir}/pyproject.toml"
run_case "python_deps_fingerprint differs between source files" 0 \
  "[ '$(fp pyproject.toml '')' != '$(fp requirements.txt '')' ]"

rm -rf "${fp_dir}"

if [ "${failures}" -eq 0 ]; then
  echo "All tests passed."
  exit 0
else
  echo "${failures} test(s) failed."
  exit 1
fi
