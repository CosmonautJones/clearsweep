#!/bin/bash
# Full local proof of the simulator on a throw-away database.
#
#   supabase/sim/tests/local.sh [database] [seed]        (defaults: cs_sim 42)
#
# What it does:
#   1. builds a fresh database: template "cs" (Supabase stub + migrations 1-14) + migrations 15-23,
#      then reset_demo() as the demo owner and one pass of the three cron functions
#   2. installs supabase/sim/install.sql and runs the smoke test (tests/sim.sql, rolled back)
#   3. setup -> run_days(10) x 18 -> finish -> check   (every check must pass)
#   4. teardown: every app table must be back at its row count from step 1
#   5. the same seed again: the simulated history must come out identical
#   6. leaves the second run in place for inspection
#
# Local harness assumptions (override with the environment): a PostgreSQL 16 with the Supabase
# stub listening on $PGHOST:$PGPORT, user postgres, base database "cs".
set -euo pipefail
DB=${1:-cs_sim}; SEED=${2:-42}
export PGHOST=${PGHOST:-/tmp/pglocal} PGPORT=${PGPORT:-54329} PGUSER=${PGUSER:-postgres}
export PGOPTIONS='-c client_min_messages=warning'
HERE=$(cd "$(dirname "$0")" && pwd); SIM=$(dirname "$HERE"); ROOT=$(cd "$SIM/../.." && pwd)
q() { psql -d "$DB" -v ON_ERROR_STOP=1 -At "$@"; }

echo "== 1. fresh database $DB"
psql -d postgres -q -v ON_ERROR_STOP=1 -c "drop database if exists $DB" -c "create database $DB template ${BASE_DB:-cs}"
for f in "$ROOT"/supabase/migrations/2026112900001[56]*.sql "$ROOT"/supabase/migrations/2026113*.sql "$ROOT"/supabase/migrations/202612*.sql; do
  q -q -1 -f "$f" >/dev/null
done
q -q <<'SQL'
begin;
select set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated"}', true);
select public.reset_demo();
commit;
select public.notify_due(), public.auto_approve_due(), public.generate_recurring_visits();
SQL
counts() {
  q -c "select string_agg(format('select %L as t, count(*) from %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname), ' union all ' order by 1)
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'r' and (n.nspname = 'public' or (n.nspname = 'auth' and c.relname in ('users', 'identities', 'sessions')) or n.nspname = 'private')" \
  | q -f - | sort
}
BEFORE=$(counts)

echo "== 2. install + smoke test"
q -q -f "$SIM/install.sql"
# enable-signin.sql (for databases populated before 0.8.1) must be install.sql's function, word for word.
[ "$(q -c "select md5(prosrc) from pg_proc where oid = 'sim.enable_signin(text)'::regprocedure")" = \
  "$(q -q -f "$SIM/enable-signin.sql" -c "select md5(prosrc) from pg_proc where oid = 'sim.enable_signin(text)'::regprocedure")" ] \
  || { echo "FAIL: enable-signin.sql differs from install.sql"; exit 1; }
q -q -f "$HERE/sim.sql" | grep -q SIM_SMOKE_PASS && echo "smoke test passed"
[ "$(counts)" = "$BEFORE" ] || { echo "FAIL: the smoke test left rows behind"; exit 1; }

run() {
  q -c "select sim.setup(seed => $SEED)" >/dev/null
  local out left ms
  while :; do
    out=$(q -c "select sim.run_days(10)")
    ms=$(echo "$out" | sed 's/.*"ms": \([0-9]*\).*/\1/'); left=$(echo "$out" | sed 's/.*"days_left_before_today": \([0-9]*\).*/\1/')
    printf '%s ' "$ms"
    [ "$left" = "0" ] && break
  done
  echo
  q -c "select 'finish: ' || (sim.finish() ->> 'ms') || ' ms'"
  local bad
  bad=$(q -c "select name || ' -- ' || detail from sim.check() where not ok")
  if [ -n "$bad" ]; then echo "FAIL: sim.check()"; echo "$bad"; exit 1; fi
  echo "sim.check(): all $(q -c 'select count(*) from sim.check()') rows ok"
}
# The simulated history up to yesterday (today depends on the hour the script runs at).
digest() {
  q -c "select md5(string_agg(row(u.email, j.booking_type, j.status, j.service_tier, j.scheduled_window, j.created_at, j.estimated_price, j.crew_payout,
                                 j.accepted_at, j.started_at, j.submitted_at, j.completed_at, j.cancelled_at, cu.email,
                                 (select count(*) from job_photos ph where ph.job_id = j.id), (select count(*) from messages m where m.job_id = j.id),
                                 (select count(*) from notifications n where n.job_id = j.id), (select sum(amount) from payments p where p.job_id = j.id))::text, '|'
                             order by u.email, j.created_at, j.scheduled_window))
        from jobs j join sim.jobs s on s.job_id = j.id join auth.users u on u.id = j.customer_id left join auth.users cu on cu.id = j.crew_id
        where j.scheduled_window < sim.ts(sim.today(), '0') and j.status in ('completed', 'cancelled')"
}

echo "== 3. first run (seed $SEED): ms per run_days(10) call"
run
D1=$(digest)
q -c "select 'jobs by status: ' || string_agg(status || ' ' || n, ', ' order by status) from (select j.status, count(*) n from jobs j join sim.jobs s on s.job_id = j.id group by 1) x"

echo "== 4. teardown"
q -c "select sim.teardown() ->> 'row_counts_back_to_before_setup'"
AFTER=$(counts)
if [ "$AFTER" != "$BEFORE" ]; then echo "FAIL: row counts differ after teardown"; diff <(echo "$BEFORE") <(echo "$AFTER") || true; exit 1; fi
echo "every table is back at its row count from before setup"
q -c "select 'rate card restored: ' || (deep_base = 450 and cleaner_pay_pct = 0.75 and updated_by is null) from rate_card" \
  -c "select 'vetting gate off: ' || (not require_crew_vetting) from app_settings" -c "select 'hubs: ' || count(*) from hubs"

echo "== 5. second run, same seed"
run
D2=$(digest)
[ "$D1" = "$D2" ] && echo "history identical to the first run ($D1)" || { echo "FAIL: the same seed gave a different history ($D1 vs $D2)"; exit 1; }

echo "== 6. left in place in $DB"
q -c "select name || ': ' || detail from sim.check() where name in ('scale and mix', 'people', 'today looks like a running business')"
q -c "select 'expected refusals: ' || sum(n) filter (where kind = 'refusal') || ', unexpected errors: ' || coalesce(sum(n) filter (where kind = 'error'), 0) from sim.log"
echo "LOCAL_PROOF_PASS"
