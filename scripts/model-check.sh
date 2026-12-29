#!/usr/bin/env bash
# formal/ のモデルを TLC で検査し、モデルの遷移を実際のコードで再生して照合する。使い方と結果の読み方は docs/verification.md にある。
set -euo pipefail

[ $# -le 3 ] || { echo "使い方: scripts/model-check.sh [<モデル> [tlc|conform [グループ]]]" >&2; exit 1; }

cd "$(dirname "${BASH_SOURCE[0]}")/.."
readonly root=$PWD

readonly version=1.7.4
readonly sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
readonly jar="${XDG_CACHE_HOME:-$HOME/.cache}/ratatoskr/tla2tools-$version.jar"

command -v java >/dev/null || { echo "TLC の実行に Java 11 以降が要る" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# macOS の標準の環境でも動くように、sha256sum、sed -i、${name,} だけに頼らない。
digest() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
verified() { [ -f "$1" ] && [ "$(digest "$1")" = "$sha256" ]; }
if ! verified "$jar"; then
  curl -fsSL --proto '=https' --retry 3 --retry-all-errors --connect-timeout 30 --max-time 300 -o "$work/tla2tools.jar" \
    "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
  verified "$work/tla2tools.jar" || { echo "tla2tools.jar の SHA-256 が一致しない" >&2; exit 1; }
  mkdir -p "$(dirname "$jar")"
  mv -f "$work/tla2tools.jar" "$jar"
fi

# モデル、基本の設定から変える定数 (無ければ -)、期待する結果。
# 期待する結果は、違反が無い (pass)、性質の名前 (その性質だけを検査して、違反すること)、
# safety (時相の性質を除いて、違反が無いこと)、conform (違反が無く、出力した遷移がコードと一致すること) のどれかである。
# 末尾の列は CI で一緒に動かす検査を表す。
# 4 つずつ並べて実行するので、長くかかるものを先に書く。
readonly expectations="
Delivery -                          pass all
Backlog  MaxPosts=8                 pass progress
Backlog  -                          safety safety
Backlog  NumReceivers=2,MaxCrashes=1 safety safety
Delivery DUMP=TRUE                  conform all
Backlog  DUMP=TRUE,MaxCrashes=1     conform single
Backlog  DUMP=TRUE,NumReceivers=2,MaxPosts=5,MaxCrashes=0 conform pair
Delivery MUT_RECOVER_FRESH=TRUE     NoUnexcusedDuplicate all
Delivery MUT_RECOVER_OWN=TRUE       NoUnexcusedDuplicate all
Delivery MUT_CLAIM_SENDING=TRUE     NoUnexcusedDuplicate all
Delivery MUT_FAIL_ANY_ATTEMPT=TRUE  NoUnexcusedDuplicate all
Delivery MUT_FORGET_UNSAVED=TRUE    NoUnexcusedDuplicate all
Delivery MUT_SENT_SAME_ATTEMPT=TRUE SavedSuccessIsFinal all
Delivery MUT_NO_RECOVER=TRUE        EventuallySent all
Backlog  MUT_STARTUP_ONLY=TRUE      NoGap safety
Backlog  MUT_KEEP_CURSOR=TRUE       NoGap safety
Backlog  MUT_KEEP_CURSOR=TRUE       NoGapBeyondCursor safety
Backlog  MUT_MOVE_BOUNDARY=TRUE     NoGap safety
Backlog  MUT_SAVE_ANY_CURSOR=TRUE,NumReceivers=2,MaxCrashes=1 NoGap safety
Backlog  MUT_BASELINE_NOW=TRUE      NoGap safety
Backlog  MUT_NO_BACKFILL=TRUE       EventuallyQueued progress
Backlog  MUT_SAVE_UNQUEUED=TRUE     NoGap safety
Backlog  MUT_COVER_UNQUEUED=TRUE    NoGap safety
"

edit() { sed "$1" "$2" >"$2.new" && mv "$2.new" "$2"; }

# 遷移を実際のコードで再生する。1 つのプロセスでは長くかかるので、道筋を分けて並べて動かす。
conform() {
  local spec=$1 transitions=$2 shards=4 shard file pids=() failed=0
  file=./tests/model/$(tr '[:upper:]' '[:lower:]' <<<"$spec").conformance.ts
  cd "$root"
  for ((shard = 0; shard < shards; shard++)); do
    MODEL_TRANSITIONS=$transitions MODEL_SHARD=$shard MODEL_SHARDS=$shards bun test "$file" &
    pids+=($!)
  done
  for shard in "${pids[@]}"; do wait "$shard" || failed=1; done
  return "$failed"
}

check() {
  local spec=$1 overrides=$2 expected=$3
  local dir="$work/$spec-$overrides-$expected" status=0 pair name
  mkdir "$dir"
  cp "$root/formal/$spec.tla" "$root/formal/$spec.cfg" "$dir/"
  cd "$dir"
  if [ "$overrides" != - ]; then
    for pair in ${overrides//,/ }; do
      name=${pair%%=*}
      grep -q "^  $name = " "$spec.cfg" || { echo "NG   $spec $overrides: 定数 $name が無い"; return 1; }
      edit "s/^  $name = .*/  $name = ${pair#*=}/" "$spec.cfg"
    done
  fi
  case $expected in
    pass) ;;
    safety | conform) edit '/^PROPERTIES /d' "$spec.cfg" ;;
    Eventually*) edit '/^INVARIANTS /d; s/^PROPERTIES .*/PROPERTIES '"$expected/" "$spec.cfg" ;;
    *) edit '/^PROPERTIES /d; s/^INVARIANTS .*/INVARIANTS '"$expected/" "$spec.cfg" ;;
  esac
  # 遷移の出力は、行が混ざらないように 1 つのスレッドで行う。
  # TLC は標準モジュールを一時ディレクトリに同じ名前で展開するので、同時に動かすと互いのファイルを壊す。
  java -Djava.io.tmpdir="$dir" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -config "$spec.cfg" -deadlock \
    -workers "$([ "$expected" = conform ] && echo 1 || echo 2)" "$spec.tla" >out.log 2>&1 || status=$?

  # TLC の終了コードは、違反が無ければ 0、不変条件の違反なら 12、時相の性質の違反なら 13 である。
  local ok=false
  case $expected in
    pass | safety | conform) [ "$status" -eq 0 ] && grep -q 'No error has been found' out.log && ok=true ;;
    Eventually*) [ "$status" -eq 13 ] && grep -q 'Temporal properties were violated' out.log && ok=true ;;
    *) [ "$status" -eq 12 ] && grep -q "Invariant $expected is violated" out.log && ok=true ;;
  esac
  if [ "$ok" = true ] && [ "$expected" = conform ]; then
    (conform "$spec" "$dir/out.log") >conformance.log 2>&1 || {
      echo "NG   $spec $overrides: コードがモデルと一致しない"
      cat conformance.log
      return 1
    }
  fi
  if [ "$ok" = true ]; then
    echo "ok   $spec $overrides $expected ($(grep -oE '[0-9]+ distinct states' out.log | tail -n1))"
  else
    echo "NG   $spec $overrides: $expected にならなかった (TLC の終了コード $status)"
    grep -v '^"EDGE' out.log
    return 1
  fi
}

kind_of() { if [ "$1" = conform ]; then echo conform; else echo tlc; fi; }

# CI は matrix の引数に当たる検査だけを実行するので、足し忘れると検査されないまま成功する。
matrix=$(sed -n 's/^ *check: \[\(.*\)\]$/\1/p' .github/workflows/ci.yml)
matches_case() {
  case $1 in
    "$spec" | "$spec $kind" | "$spec $kind $group") return 0 ;;
    *) return 1 ;;
  esac
}

IFS=, read -ra checks <<<"$matrix"
while read -r spec overrides expected group; do
  [ -n "$spec" ] || continue
  kind=$(kind_of "$expected")
  matches=0
  for check in "${checks[@]}"; do
    if matches_case "${check# }"; then matches=$((matches + 1)); fi
  done
  if [ "$matches" -ne 1 ]; then
    echo "$spec $overrides $expected の割り当てが .github/workflows/ci.yml の matrix に ${matches} 件ある (1 件必要)" >&2
    exit 1
  fi
done <<<"$expectations"

pids=()
while read -r spec overrides expected group; do
  [ -n "$spec" ] || continue
  kind=$(kind_of "$expected")
  matches_case "${*:-$spec}" || continue
  while [ "$(jobs -rp | wc -l)" -ge 4 ]; do sleep 0.1; done
  (check "$spec" "$overrides" "$expected") >"$work/${#pids[@]}.result" 2>&1 &
  pids+=($!)
done <<<"$expectations"

[ "${#pids[@]}" -gt 0 ] || { echo "$* に当たる検査が無い" >&2; exit 1; }
failed=0
for index in "${!pids[@]}"; do
  wait "${pids[$index]}" || failed=1
  cat "$work/$index.result"
done
exit "$failed"
