#!/usr/bin/env bash
# =====================================================================
#  게시글 투표용 DB 업데이트(supabase/sfaclan_update_2026-12-13_polls.sql)를 한 번에 적용
#  (Codespaces 터미널 또는 PC Git Bash. 여러 번 실행해도 안전)
#
#  실행 (Codespaces 터미널):
#    cd /workspaces/community-web && git fetch -q origin twoapple08/스파커뮤 && bash <(git show origin/twoapple08/스파커뮤:scripts/codespaces-apply-polls-sql.sh)
#
#  준비물: Supabase Project URL, Supabase 액세스 토큰(sbp_...)
#    토큰 만들기: https://supabase.com/dashboard/account/tokens → Generate new token (끝나면 지워도 됨)
#  입력한 토큰은 화면에 보이지 않고, 파일로 남지 않습니다.
# =====================================================================
set -euo pipefail

BRANCH="${1:-twoapple08/스파커뮤}"
SQL_PATH="supabase/sfaclan_update_2026-12-13_polls.sql"

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
fail() { printf '\n[중단] %s\n' "$*" >&2; exit 1; }

for cmd in git node curl; do
  command -v "$cmd" >/dev/null || fail "$cmd 명령이 없습니다."
done

# 비어 있으면 다시 묻는 입력 (q 입력 시 중단). $2 = -s 면 화면에 안 보이게
ask() {
  local prompt="$1" secret="${2:-}" value=""
  while :; do
    if [ "$secret" = "-s" ]; then
      read -r -s -p "$prompt" value || fail "입력을 받지 못했습니다."
      echo >&2
    else
      read -r -p "$prompt" value || fail "입력을 받지 못했습니다."
    fi
    value="$(printf '%s' "$value" | tr -d '[:space:]')"
    [ "$value" = "q" ] && fail "사용자가 중단했습니다."
    [ -n "$value" ] && break
    echo "  (비어 있습니다. 다시 붙여넣어 주세요. 그만두려면 q)" >&2
  done
  printf '%s' "$value"
}

git show "origin/$BRANCH:$SQL_PATH" >"$WORK/polls.sql" 2>/dev/null || fail "origin/$BRANCH 에서 $SQL_PATH 를 찾지 못했습니다. git fetch 를 먼저 해 주세요."

echo "==== 게시글 투표 DB 업데이트"
URL="$(ask 'Supabase Project URL (https://xxxx.supabase.co): ')" || exit 1
REF="$(printf '%s' "$URL" | sed -nE 's#^(https?://)?([a-z0-9]{20})(\.supabase\.co.*)?$#\2#p')"
[ -n "$REF" ] || fail "주소 모양이 다릅니다. 예: https://abcdefghijklmnopqrst.supabase.co"
TOKEN="$(ask '액세스 토큰 (sbp_..., 화면에 안 보임): ' -s)" || exit 1
case "$TOKEN" in sbp_*) ;; *) fail "토큰은 sbp_ 로 시작해야 합니다." ;; esac

node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({query:fs.readFileSync(0,"utf8")}))' <"$WORK/polls.sql" >"$WORK/body.json"

echo "적용하는 중..."
# 토큰은 명령 인자(프로세스 목록)에 보이지 않도록 표준 입력으로 전달
CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS -K - -o "$WORK/out.json" -w '%{http_code}' --max-time 120 \
  -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
  -H 'Content-Type: application/json' --data-binary "@$WORK/body.json")" || fail "Supabase 에 연결하지 못했습니다. 다시 실행해 주세요."
case "$CODE" in
  2*) ;;
  401 | 403) fail "토큰이 잘못되었거나 이 프로젝트 권한이 없습니다. (HTTP $CODE)" ;;
  *) fail "적용하지 못했습니다. 바뀐 내용은 없거나 다시 실행하면 이어집니다. (HTTP $CODE) $(head -c 600 "$WORK/out.json")" ;;
esac

# SQL 마지막의 확인용 결과가 모두 true 인지 검사
node -e '
  const rows = JSON.parse(require("fs").readFileSync(0, "utf8"))
  const row = Array.isArray(rows) ? rows[rows.length - 1] : null
  const entries = Object.entries(row || {})
  for (const [name, value] of entries) console.log(`  ${value === true ? "✓" : "✗"} ${name}`)
  process.exit(entries.length > 0 && entries.every(([, value]) => value === true) ? 0 : 1)
' <"$WORK/out.json" || fail "확인 결과가 이상합니다. 이 화면을 그대로 AI 에게 보여 주세요."

echo
echo "완료! 투표용 DB 준비가 끝났습니다. 사이트 배포까지 끝나면 글쓰기 화면에 [투표] 버튼이 보입니다."
