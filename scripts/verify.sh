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
leak_commits="gitleaks git --no-banner --redact --log-opts='${unpushed[*]}' ."
leak_diff="git diff HEAD | gitleaks stdin --no-banner --redact"
checks=("bun scripts/gate.ts $*" "bun scripts/supply.ts --advisories")
stamps=()
if [ "${CI:-}" = true ]; then
  checks+=("gitleaks git --no-banner --redact ." "$leak_diff")
else
  gate_dir="$(git rev-parse --path-format=absolute --git-common-dir)/gate"
  leaks_tool="$(ls -lnL "$(command -v gitleaks)") ${GITLEAKS_CONFIG:-} $(cat .gitleaks.toml .gitleaksignore 2>/dev/null || true)"
  leaks_key() { { printf '%s\n%s\n' "$1" "$leaks_tool"; cat; } | git hash-object --stdin; }
  unless_passed() {
    if [ -e "$gate_dir/leaks-$2" ]; then echo "cached  $1"; else checks+=("$1") && stamps+=("$gate_dir/leaks-$2"); fi
  }
  unless_passed "$leak_commits" "$(git rev-list "${unpushed[@]}" | leaks_key commits)"
  unless_passed "$leak_diff" "$(git diff HEAD | leaks_key diff)"
fi

bun scripts/together.ts "${checks[@]}"
if [ ${#stamps[@]} -gt 0 ]; then mkdir -p "$gate_dir" && touch "${stamps[@]}"; fi

echo "verify: green"
