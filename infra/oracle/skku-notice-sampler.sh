#!/usr/bin/env bash
# 관리자 실시간 그래프용: 10초마다 메모리·스왑·부하만 읽어 DB 함수 admin_record_server_sample로 보낸다.
# Python을 띄우지 않고 awk·curl만 쓴다. 비밀키는 명령줄에 넣지 않고 curl 설정(-K -)을 표준입력으로 넘긴다.
set -u
case "${SUPABASE_URL:-}" in https://*.supabase.co|https://*.supabase.co/) ;; *) echo "sampler: invalid SUPABASE_URL" >&2; exit 1 ;; esac
case "${SUPABASE_SECRET_KEY:-}" in sb_secret_*) ;; *) echo "sampler: invalid key" >&2; exit 1 ;; esac
url="${SUPABASE_URL%/}/rest/v1/rpc/admin_record_server_sample"
interval="${SAMPLE_INTERVAL:-10}"
meminfo="${SAMPLER_MEMINFO:-/proc/meminfo}"
loadavg="${SAMPLER_LOADAVG:-/proc/loadavg}"
fails=0
while :; do
  read -r mem swap < <(awk '
    /^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} /^SwapTotal:/ {st=$2} /^SwapFree:/ {sf=$2}
    END { if (t > 0) printf "%.1f %s\n", (t-a)*100/t, (st > 0 ? sprintf("%.1f", (st-sf)*100/st) : "null") }' "$meminfo")
  read -r load _ < "$loadavg"
  if [ -n "${mem:-}" ] && [ -n "${load:-}" ]; then
    body=$(printf '{"p_mem_used_pct":%s,"p_swap_used_pct":%s,"p_load1":%s}' "$mem" "$swap" "$load")
    if printf 'header = "apikey: %s"\n' "$SUPABASE_SECRET_KEY" \
      | curl -sS -f -o /dev/null --max-time 8 -K - -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "$body" "$url"; then
      fails=0
    else
      fails=$((fails + 1))
    fi
  fi
  [ "${SAMPLER_ONCE:-}" = 1 ] && exit 0
  # 연달아 3번 실패하면 1분씩 쉬어 DB·네트워크가 막혔을 때 요청을 쌓지 않는다.
  if [ "$fails" -ge 3 ]; then sleep 60; else sleep "$interval"; fi
done
