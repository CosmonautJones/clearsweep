#!/bin/bash
# 0.8.1: the overlap rule (CS012) under real concurrency. Two database sessions at a time try to
# give one cleaner two cleans in the same arrival window; exactly one may win, nobody deadlocks.
#
#   tests/sim-findings-race.sh <database>      (a disposable, migrated *demo* database)
#
# Connection from the usual PG* variables. Leaves nothing behind.
set -euo pipefail
DB=${1:?database name}
q() { psql -d "$DB" -v ON_ERROR_STOP=1 -qAt "$@"; }
CREW=c9100000-0000-4000-8000-000000000002; BOSS=c9100000-0000-4000-8000-000000000003; CUST=c9100000-0000-4000-8000-000000000001
as() { echo "select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\"}', false);"; }
cleanup() { q -c "delete from jobs where customer_id = '$CUST'" -c "delete from auth.users where id in ('$CREW', '$BOSS', '$CUST')" >/dev/null; }
trap cleanup EXIT
cleanup
q <<SQL
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('$CUST', 'race-cust@example.invalid', now(), '{"full_name":"Race Customer"}'),
  ('$CREW', 'race-crew@example.invalid', now(), '{"full_name":"Race Cleaner"}'),
  ('$BOSS', 'race-boss@example.invalid', now(), '{"full_name":"Race Owner"}');
update profiles set role = 'crew', crew_active = true where id = '$CREW';
update profiles set role = 'owner' where id = '$BOSS';
SQL
mk() { # mk <status> <crew|null> <hours from base> -> job id
  q -c "insert into jobs (customer_id, crew_id, status, booking_type, service_tier, scheduled_window, scheduled_end, address, estimated_price)
        values ('$CUST', $2, '$1', 'one_time', 'standard', date_trunc('hour', now()) + interval '30 days' + interval '$3 hours',
                date_trunc('hour', now()) + interval '30 days' + interval '$3 hours' + interval '3 hours', '1 Race St', 100) returning id"
}
held() { q -c "select count(*) from jobs where customer_id = '$CUST' and crew_id = '$CREW' and status = 'accepted'"; }
reset() { q -c "delete from jobs where customer_id = '$CUST'" >/dev/null; }
# run <sqlA> <sqlB>: A holds its transaction open for a moment after its call; B starts while A is open.
OUT=$(mktemp -d)
pair() {
  ( { echo "begin;"; echo "$1"; echo "select pg_sleep(${HOLD:-1});"; echo "commit;"; } | psql -d "$DB" -qAt >"$OUT/a" 2>&1 || true ) &
  sleep ${GAP:-0.3}
  ( echo "$2" | psql -d "$DB" -qAt >"$OUT/b" 2>&1 || true ) &
  wait
}
fail() { echo "FAIL: $1"; echo "--- A"; cat "$OUT/a"; echo "--- B"; cat "$OUT/b"; exit 1; }
nodeadlock() { ! grep -qi "deadlock" "$OUT/a" "$OUT/b" || fail "deadlock in: $1"; }

echo "1. two accepts of overlapping cleans"
J1=$(mk open null 0); J2=$(mk open null 1)
pair "$(as $CREW) select accept_job('$J1');" "$(as $CREW) select accept_job('$J2');"
nodeadlock accept/accept
grep -q "You already have a clean in this arrival window" "$OUT/b" || fail "the second accept was not refused"
[ "$(held)" = 1 ] || fail "expected exactly one clean held, got $(held)"

echo "2. an accept and an owner assignment"
reset; J1=$(mk open null 0); J2=$(mk open null 1)
pair "$(as $CREW) select accept_job('$J1');" "$(as $BOSS) select assign_job('$J2', '$CREW');"
nodeadlock accept/assign
grep -q "This cleaner already has a clean in this arrival window" "$OUT/b" || fail "the assignment was not refused"
[ "$(held)" = 1 ] || fail "expected exactly one clean held, got $(held)"

echo "3. a move onto a window and an accept in that window"
reset; X=$(mk accepted "'$CREW'" 100); J1=$(mk open null 1)
pair "$(as $BOSS) select reschedule_job('$X', date_trunc('hour', now()) + interval '30 days', date_trunc('hour', now()) + interval '30 days 3 hours');" \
     "$(as $CREW) select accept_job('$J1');"
nodeadlock reschedule/accept
grep -q "You already have a clean in this arrival window" "$OUT/b" || fail "the accept was not refused"
[ "$(held)" = 1 ] || fail "expected exactly one clean held, got $(held)"

echo "4. the same clean: owner assigns it while the cleaner accepts it (lock order)"
reset; J1=$(mk open null 0)
pair "$(as $BOSS) select assign_job('$J1', '$CREW');" "$(as $CREW) select accept_job('$J1');"
nodeadlock assign/accept-same
[ "$(held)" = 1 ] || fail "expected the clean to be held once, got $(held)"
reset; J1=$(mk open null 0)
pair "$(as $CREW) select accept_job('$J1');" "$(as $BOSS) select assign_job('$J1', '$CREW');"
nodeadlock accept/assign-same
[ "$(held)" = 1 ] || fail "expected the clean to be held once, got $(held)"

echo "5. twenty-five rounds of two accepts at the same instant"
for i in $(seq 1 25); do
  reset; J1=$(mk open null 0); J2=$(mk open null 2)
  HOLD=0 GAP=0 pair "$(as $CREW) select accept_job('$J1');" "$(as $CREW) select accept_job('$J2');"
  nodeadlock "round $i"
  [ "$(held)" = 1 ] || fail "round $i: expected exactly one clean held, got $(held)"
done

echo "6. non-overlapping cleans are both accepted, and other cleaners are not held up"
reset; J1=$(mk open null 0); J2=$(mk open null 3)
pair "$(as $CREW) select accept_job('$J1');" "$(as $CREW) select accept_job('$J2');"
[ "$(held)" = 2 ] || fail "two cleans that only touch should both be held, got $(held)"
rm -rf "$OUT"
echo RACE_PASS
