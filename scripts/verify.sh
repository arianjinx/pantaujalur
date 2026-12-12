#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'echo "verify: RED. The failing check is printed above. Fix the code, never the check." >&2' ERR

privacy=(-e "$HOME/")
if [ "$(uname)" = Darwin ]; then privacy+=(-e "$(scutil --get LocalHostName)"); fi
if git grep -nIF "${privacy[@]}" -- . >&2; then
  echo "verify: a tracked file names this computer or its home folder" >&2
  exit 1
fi

agent='(^|[^a-z])(amp|claude|codex|copilot|cursor|devin|agent|bot)([^a-z]|$)|ampcode\.com|anthropic\.com|openai\.com|\[bot\]'
if upstream=$(git rev-parse -q --verify '@{u}' 2>/dev/null); then unpushed=("$upstream..HEAD"); else unpushed=(HEAD --not --remotes); fi
who=$(git log --format='%h %an <%ae> | %cn <%ce> | %(trailers:key=Co-authored-by,valueonly,separator=%x20)' "${unpushed[@]}")
if printf '%s\n' "$who" | grep -iE "$agent" >&2; then
  echo "verify: an unpushed commit names an agent; recommit it as the owner with the goal guide's scripts/commit-as-owner.sh" >&2
  exit 1
fi

if ! command -v gitleaks >/dev/null; then
  echo "verify: install gitleaks (https://github.com/gitleaks/gitleaks) to scan for secrets; .agents/setup installs it" >&2
  exit 1
fi
leak_commits="--log-opts='${unpushed[*]}'"
if [ "${CI:-}" = true ]; then leak_commits=""; fi

bun scripts/together.ts "bun scripts/gate.ts $*" \
  "gitleaks git --no-banner --redact $leak_commits ." \
  "git diff HEAD | gitleaks stdin --no-banner --redact"

echo "verify: green"
