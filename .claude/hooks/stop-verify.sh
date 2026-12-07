#!/usr/bin/env bash
# Stop gate: an agent session that changed code cannot end on a type error, failing tests, a failed build
# or a source change without a CHANGELOG.md entry. On a pass it rebuilds dist/ (open pages reload by
# themselves) and, in the checkout the tern-awui service runs from, restarts it after a server change.
# Run by Claude Code (.claude/settings.json Stop hook) and by omp (~/.omp/agent/extensions/stop-verify.ts).
#
# Exit 0: checks pass, or nothing changed since the last pass.
# Exit 2: checks fail. Claude Code and omp block the stop and hand stderr to the agent.
# Exit 1: checks still fail and nothing changed since that block, so the session may end
#         (stderr goes to the user). This caps the loop at one forced attempt per code state.
set -uo pipefail

# Parallel test workers and a concurrent typecheck keep this inside omp's ~25 s stop-handler budget.
TEST_CMD=(sh -c 'bun run typecheck & tc=$!; bun test --parallel; t=$?; wait $tc && [ $t -eq 0 ] && bun run build')
PATHS=(':(glob)**/*.ts' ':(glob)**/*.tsx' ':(glob)**/*.js' ':(glob)web/**' 'package.json' 'bun.lock' 'tsconfig.json' 'CHANGELOG.md')
# Shipped code: a change here needs a CHANGELOG.md entry. Tests, docs and tooling don't.
SHIPPED=('server.ts' 'install.ts' 'build.ts' ':(glob)lib/**' ':(glob)web/**' ':(glob)omp-extension/**' ':(glob)tern-plugin/**'
	':(exclude,glob)**/*.test.ts' ':(exclude,glob)**/*.test.tsx')
SERVER=('server.ts' ':(glob)lib/**' ':(exclude,glob)**/*.test.ts')
SERVICE=tern-awui.service
FAIL_LINES='error TS|\(fail\)|error:'

cd "$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
state="$(git rev-parse --absolute-git-dir)/stop-verify"
fingerprint() {
	{
		git rev-parse HEAD
		git diff HEAD -- "$@"
		git ls-files --others --exclude-standard -z -- "$@" | xargs -0 -r sha1sum
	} | sha1sum | cut -c1-40
}
fp=$(fingerprint "${PATHS[@]}")

restart_service() {
	[ "$(systemctl --user show -p WorkingDirectory --value "$SERVICE" 2>/dev/null)" = "$PWD" ] || return 0
	local sfp
	sfp=$(fingerprint "${SERVER[@]}")
	[ "$(cat "$state.restart" 2>/dev/null)" = "$sfp" ] && return 0
	timeout 30 systemctl --user restart "$SERVICE" && echo "$sfp" >"$state.restart"
}

# Nothing to check: no local edits, and HEAD is already on a remote branch (CI ran there).
if git diff --quiet HEAD -- "${PATHS[@]}" && [ -z "$(git ls-files --others --exclude-standard -- "${PATHS[@]}")" ] &&
	[ -n "$(git branch -r --contains HEAD 2>/dev/null)" ]; then
	exit 0
fi

[ "$(cat "$state.pass" 2>/dev/null)" = "$fp" ] && exit 0
if [ "$(cat "$state.fail" 2>/dev/null)" = "$fp" ]; then
	echo "stop-verify: checks still fail and nothing changed since the last block; letting the session end." >&2
	exit 1
fi

fail() {
	echo "$fp" >"$state.fail"
	echo "$1" >&2
	exit 2
}

changed_shipped=$({ git diff --name-only HEAD -- "${SHIPPED[@]}"; git ls-files --others --exclude-standard -- "${SHIPPED[@]}"; } | head -5)
if [ -n "$changed_shipped" ] && git diff --quiet HEAD -- CHANGELOG.md; then
	fail "stop-verify: shipped code changed ($(echo "$changed_shipped" | paste -sd ' ')) but CHANGELOG.md has no new entry. Add one line under '## Unreleased': what the user sees, plus any action they must take."
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if "${TEST_CMD[@]}" >"$log" 2>&1; then
	echo "$fp" >"$state.pass"
	rm -f "$state.fail"
	restart_service
	exit 0
fi
out=$(grep -E "$FAIL_LINES" "$log" | sort -u | head -40)
[ -n "$out" ] || out=$(tail -40 "$log")
fail "stop-verify: the typecheck, tests (bun test --parallel) or build fail. Fix it before finishing, or tell the user why it cannot pass.
$out"
