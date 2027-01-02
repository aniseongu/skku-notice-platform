#!/usr/bin/env bash
# 관리자 실시간 그래프용: 60초마다(DB 부담을 줄이려고 12-23 10초에서 늘림) 메모리·스왑·부하만 읽어 DB 함수 admin_record_server_sample로 보낸다.
# Python을 띄우지 않고 awk·curl만 쓴다. 비밀키는 명령줄에 넣지 않고 curl 설정(-K -)을 표준입력으로 넘긴다.
set -u
export LC_ALL=C
# 주소는 Supabase HTTPS 또는 로컬 PostgREST, 키는 sb_secret_ 뒤에 영문·숫자·_·-만 허용한다.
proxy_args=()
if [[ "${SUPABASE_URL:-}" == 'http://127.0.0.1:8000' ]]; then
  proxy_args=(--noproxy 127.0.0.1)
elif [[ ! "${SUPABASE_URL:-}" =~ ^https://[a-z0-9]+\.supabase\.co/?$ ]]; then
  echo "sampler: invalid SUPABASE_URL" >&2
  exit 1
fi
[[ "${SUPABASE_SECRET_KEY:-}" =~ ^sb_secret_[A-Za-z0-9_-]{1,200}$ ]] || { echo "sampler: invalid key" >&2; exit 1; }
number='^[0-9]+(\.[0-9]+)?$'
url="${SUPABASE_URL%/}/rest/v1/rpc/admin_record_server_sample"
interval="${SAMPLE_INTERVAL:-60}"
meminfo="${SAMPLER_MEMINFO:-/proc/meminfo}"
loadavg="${SAMPLER_LOADAVG:-/proc/loadavg}"
fails=0
while :; do
  mem='' swap='' load=''
  read -r mem swap < <(awk '
    /^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} /^SwapTotal:/ {st=$2} /^SwapFree:/ {sf=$2}
    END { if (t > 0) printf "%.1f %s\n", (t-a)*100/t, (st > 0 ? sprintf("%.1f", (st-sf)*100/st) : "null") }' "$meminfo")
  read -r load _ < "$loadavg" || true
  if [[ "$mem" =~ $number ]] && [[ "$load" =~ $number ]] && { [[ "$swap" =~ $number ]] || [ "$swap" = null ]; }; then
    body=$(printf '{"p_mem_used_pct":%s,"p_swap_used_pct":%s,"p_load1":%s}' "$mem" "$swap" "$load")
    if printf 'header = "apikey: %s"\n' "$SUPABASE_SECRET_KEY" \
      | curl -sS -f -o /dev/null --max-time 8 "${proxy_args[@]}" -K - -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "$body" "$url"; then
      fails=0
    else
      fails=$((fails + 1))
    fi
  else
    fails=$((fails + 1))
  fi
  # 실패가 시작될 때 한 번만 남긴다(로그가 10초마다 쌓이지 않게).
  [ "$fails" -eq 1 ] && echo "sampler: sample failed" >&2
  [ "${SAMPLER_ONCE:-}" = 1 ] && exit 0
  # 연달아 3번 실패하면 1분씩 쉬어 DB·네트워크가 막혔을 때 요청을 쌓지 않는다.
  if [ "$fails" -ge 3 ]; then sleep 60; else sleep "$interval"; fi
done
