#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'echo "verify: RED. The failing check is printed above. Fix the code, never the check." >&2' ERR

if upstream=$(git rev-parse -q --verify '@{u}' 2>/dev/null); then
  unpushed=("$upstream..HEAD")
else
  unpushed=(HEAD --not --remotes)
fi

ship_failed=0
ship() { echo "verify: $1" >&2; ship_failed=1; }
gate_text=$(cat scripts/* package.json 2>/dev/null | grep -vE '^[[:space:]]*#|^native ' || true)
for manifest in $(git ls-files -- ':(glob)*/**/package.json' ':(glob)*/**/Cargo.toml' ':(glob)*/**/go.mod' \
  ':(glob)*/**/pyproject.toml' ':(glob)*/**/Package.swift' ':(glob)*/**/settings.gradle*'); do
  dir=$(dirname "$manifest")
  named=0
  while [ "$dir" != . ]; do
    if grep -qF -- "$dir" <<<"$gate_text"; then
      named=1
      break
    fi
    dir=$(dirname "$dir")
  done
  [ "$named" = 1 ] || ship "$manifest is a package the gate never names; check $(dirname "$manifest") in scripts/verify.sh"
done
changed=$(git log --name-only --format= "${unpushed[@]}"; git diff --name-only HEAD; git ls-files --others --exclude-standard)
native() {
  grep -qE "$2" <<<"$(git ls-files)" || return 0
  grep -qE "$4" <<<"$gate_text" || ship "this repo has $1 code but the gate never runs $4"
  if ! command -v "$3" >/dev/null && grep -qE "$2" <<<"$changed"; then
    ship "$1 code changed and this machine has no $3; build it on a Mac or the Mac runner before landing"
  fi
}
native Swift '\.swift$|\.pbxproj$|(^|/)project\.yml$' xcodebuild 'xcodebuild'
native Kotlin '\.kts?$|(^|/)build\.gradle$' java 'gradlew'
[ "$ship_failed" = 0 ] || exit 1

privacy=(-e "$HOME/")
if [ "$(uname)" = Darwin ]; then privacy+=(-e "$(scutil --get LocalHostName)"); fi
if git grep -nIF "${privacy[@]}" -- . >&2; then
  echo "verify: a tracked file names this computer or its home folder" >&2
  exit 1
fi

agent='(^|[^a-z])(amp|antigravity|claude|codex|copilot|cursor|devin|agent|bot)([^a-z]|$)|ampcode\.com|anthropic\.com|openai\.com|\[bot\]'
who=$(git log --format='%h %an <%ae> | %cn <%ce> | %(trailers:key=Co-authored-by,valueonly,separator=%x20)' "${unpushed[@]}")
if printf '%s\n' "$who" | grep -iE "$agent" >&2; then
  echo "verify: an unpushed commit names an agent; recommit it as the owner with the goal guide's scripts/commit-as-owner.sh" >&2
  exit 1
fi

supply_failed=0
supply() { echo "verify: $1" >&2; supply_failed=1; }
setup_paths=(.agents .github scripts ':(glob)**/Dockerfile*' ':(glob)**/*.sh' ':!scripts/verify.sh')
piped='(curl|wget)[^|#]*\|[[:space:]]*(sudo[[:space:]]+)?(ba|z)?sh([[:space:]]|$)'
substituted='(ba|z)?sh[[:space:]]+(-c[[:space:]]+)?["'\'']?(<\(|\$\()[[:space:]]*(curl|wget)'
if git grep --untracked -nIE -e "$piped" -e "$substituted" -- "${setup_paths[@]}" >&2; then
  supply "a download is piped into a shell; save it, check its SHA-256, then run it"
fi
if git grep --untracked -nIE 'https?://[^[:space:]"'\'']*latest' -- "${setup_paths[@]}" >&2; then
  supply "a download comes from a moving latest URL; pin the release"
fi
for file in $(git grep --untracked -lIE '(curl[^|#]*(-[A-Za-z]*[oO][[:space:]]|--output)|wget[[:space:]])' -- .agents ':(glob)**/Dockerfile*' || true); do
  grep -qE 'sha256sum|shasum -a 256' "$file" || supply "$file downloads a file with no SHA-256 check"
done
for wf in $(git ls-files '.github/workflows/*.yml' '.github/workflows/*.yaml'); do
  [ "$(grep -cE 'uses:[[:space:]]*actions/checkout@' "$wf" || true)" -le "$(grep -cE 'persist-credentials:[[:space:]]*false' "$wf" || true)" ] || supply "$wf: add persist-credentials: false to each actions/checkout"
  if grep -oE 'secrets\.[A-Za-z0-9_]+' "$wf" | grep -qvx 'secrets.GITHUB_TOKEN' && ! grep -qE '^[[:space:]]*environment:' "$wf"; then
    supply "$wf reads a secret outside an environment; put the job in environment: production"
  fi
done
if [ -f package.json ] && ! grep -q '"trustedDependencies"' package.json; then
  supply 'package.json needs "trustedDependencies": [] or the packages it trusts'
fi
[ "$supply_failed" = 0 ] || exit 1

if ! command -v gitleaks >/dev/null; then
  echo "verify: install gitleaks (https://github.com/gitleaks/gitleaks) to scan for secrets; .agents/setup installs it" >&2
  exit 1
fi
leak_commits="gitleaks git --no-banner --redact --log-opts='${unpushed[*]}' ."
leak_diff="git diff HEAD | gitleaks stdin --no-banner --redact"
leak_untracked="git ls-files -z --others --exclude-standard | xargs -0 -r -n1 gitleaks dir --no-banner --redact --log-level warn"
checks=("bun scripts/gate.ts $*" "bun scripts/supply.ts --advisories")
stamps=()
if [ "${CI:-}" = true ]; then
  checks+=("gitleaks git --no-banner --redact ." "$leak_diff" "$leak_untracked")
else
  gate_dir="$(git rev-parse --path-format=absolute --git-common-dir)/gate"
  leaks_tool="$(ls -lnL "$(command -v gitleaks)") ${GITLEAKS_CONFIG:-} $(cat .gitleaks.toml .gitleaksignore 2>/dev/null || true)"
  leaks_key() { { printf '%s\n%s\n' "$1" "$leaks_tool"; cat; } | git hash-object --stdin; }
  unless_passed() {
    if [ -e "$gate_dir/leaks-$2" ]; then echo "cached  $1"; else checks+=("$1") && stamps+=("$gate_dir/leaks-$2"); fi
  }
  unless_passed "$leak_commits" "$(git rev-list "${unpushed[@]}" | leaks_key commits)"
  unless_passed "$leak_diff" "$(git diff HEAD | leaks_key diff)"
  unless_passed "$leak_untracked" "$(git ls-files -z --others --exclude-standard | xargs -0 -r git hash-object -- | leaks_key untracked)"
fi

bun scripts/together.ts "${checks[@]}"
if [ ${#stamps[@]} -gt 0 ]; then mkdir -p "$gate_dir" && touch "${stamps[@]}"; fi

echo "verify: green"
