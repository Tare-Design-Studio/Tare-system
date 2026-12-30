#!/usr/bin/env bash
# Copy the whole app database into a NEW, EMPTY Supabase project.
#
#   SOURCE_URL=postgresql://… TARGET_URL=postgresql://… scripts/copy-database.sh
#
# Use the session-mode (port 5432) connection strings. The source is only read.
# The target is refused if its public schema already has tables. Copies the
# public schema, logins (auth.users + identities, passwords included), realtime
# table list and cron jobs. Storage is not copied: files live in Google Drive.
# People have to sign in again, because sessions belong to the old project.
set -euo pipefail
: "${SOURCE_URL:?}" "${TARGET_URL:?}"
[ "$SOURCE_URL" != "$TARGET_URL" ] || { echo "source and target are the same"; exit 1; }

BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
src() { PGOPTIONS='-c default_transaction_read_only=on' "$BIN/psql" "$SOURCE_URL" -XAtq -v ON_ERROR_STOP=1 "$@"; }
dst() { "$BIN/psql" "$TARGET_URL" -Xq -v ON_ERROR_STOP=1 "$@"; }

n=$(dst -Atc "select count(*) from pg_tables where schemaname = 'public'")
[ "$n" = 0 ] || { echo "target already has $n public tables; refusing"; exit 1; }

echo "dumping…"
"$BIN/pg_dump" "$SOURCE_URL" -Fc --no-owner --schema=public -f "$TMP/public.dump" & p1=$!
"$BIN/pg_dump" "$SOURCE_URL" -Fc --no-owner --data-only --table=auth.users --table=auth.identities -f "$TMP/auth.dump" & p2=$!
wait $p1; wait $p2
src > "$TMP/realtime.sql" <<'SQL'
select format('alter publication supabase_realtime add table public.%I;', tablename)
  from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public';
SQL
src > "$TMP/cron.sql" <<'SQL'
select format('select cron.schedule(%L, %L, %L);', jobname, schedule, command) from cron.job where active;
SQL

echo "restoring…"
dst <<'SQL'
create extension if not exists pg_trgm with schema public;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;
-- Roles are per project and not part of a dump (migrations 002, 033).
do $$ declare r text; begin
  foreach r in array array['audit_writer', 'notification_writer', 'public_writer'] loop
    if not exists (select from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop;
end $$;
grant notification_writer to postgres;
SQL
# Logins first: public.users has a foreign key to auth.users.
"$BIN/pg_restore" -d "$TARGET_URL" --no-owner --exit-on-error --single-transaction "$TMP/auth.dump"
# The target already has schema public and pg_trgm, and default privileges of
# supabase_admin can only be set by supabase_admin (new projects have them).
"$BIN/pg_restore" -l "$TMP/public.dump" \
  | grep -vE ' SCHEMA - public | COMMENT - SCHEMA public | EXTENSION | DEFAULT ACL .*supabase_admin' > "$TMP/list"
# Foreign keys go in as NOT VALID and are validated one by one: the live data has
# a few rows pointing at deleted parents, and they must not abort the copy.
"$BIN/pg_restore" --no-owner -L "$TMP/list" "$TMP/public.dump" -f "$TMP/public.sql"
sed -E '/^    ADD CONSTRAINT .* FOREIGN KEY /s/;$/ NOT VALID;/' "$TMP/public.sql" > "$TMP/public-fk.sql"
"$BIN/psql" "$TARGET_URL" -Xq -v ON_ERROR_STOP=1 --single-transaction -f "$TMP/public-fk.sql" >/dev/null
dst <<'SQL'
do $$ declare c record; begin
  for c in select conrelid::regclass t, conname from pg_constraint
            where contype = 'f' and not convalidated and connamespace = 'public'::regnamespace loop
    begin
      execute format('alter table %s validate constraint %I', c.t, c.conname);
    exception when foreign_key_violation then
      raise warning 'kept rows with a missing parent: %', sqlerrm;
    end;
  end loop;
end $$;
SQL
dst -f "$TMP/realtime.sql" >/dev/null
dst -f "$TMP/cron.sql" >/dev/null

echo "comparing row counts…"
counts="select format('select %L, count(*) from %I.%I', schemaname || '.' || tablename, schemaname, tablename)
  from pg_tables where schemaname = 'public' or (schemaname = 'auth' and tablename in ('users','identities'))
  order by schemaname, tablename"
src -c "$counts" | sed 's/$/;/' > "$TMP/counts.sql"
src -f "$TMP/counts.sql" > "$TMP/a"
dst -At -f "$TMP/counts.sql" > "$TMP/b"
if diff "$TMP/a" "$TMP/b"; then
  echo "OK: $(wc -l < "$TMP/a" | tr -d ' ') tables match"
else
  echo "row counts differ (source | target above); a live source can change during the copy"; exit 1
fi
