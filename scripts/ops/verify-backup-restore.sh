#!/usr/bin/env bash
# Proves that a RentTruth PostgreSQL backup restores completely, in a throw-away PostgreSQL cluster.
#
# What it does: checks the backup files and their SHA-256, starts a brand-new temporary cluster that listens
# only on a private Unix socket (or, for tests, on 127.0.0.1 and an explicit port), loads the roles, restores the
# custom-format dump with pg_restore --exit-on-error, runs catalog integrity and row-count checks, writes a
# report, and deletes the temporary cluster. It never connects to the production cluster, never writes into the
# backup directory, and never prints a password, a role password hash or a database URL.
#
# Exit codes: 0 all checks passed, 1 a check or the restore failed, 2 usage or preflight error.
set -Eeuo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage: verify-backup-restore.sh [options]

  --backup-dir DIR      Backup directory (default: ~/renttruth-backups/pre-publication-20261218-074321).
  --dump FILE           pg_dump custom-format archive (default: the only *.dump / *.backup in the directory).
  --roles FILE          pg_dumpall --roles-only (or --globals-only) SQL, optionally .gz. Default: a single
                        *roles*.sql[.gz] or *globals*.sql[.gz] in the directory. Without one, placeholder
                        NOLOGIN roles are created for every role the dump mentions.
  --checksums FILE      sha256sum -c file, or a file with a single SHA-256 of the dump (default: SHA256SUMS or
                        *.sha256 in the directory). Without checksums the run fails unless --allow-no-checksum.
  --allow-no-checksum   Continue without a checksum file (the computed SHA-256 is still reported).
  --pg-bin DIR          Directory with initdb, pg_ctl, pg_restore, psql of PostgreSQL 18 (default: pg_config, then
                        /usr/lib/postgresql/18/bin, then PATH).
  --work-dir DIR        Where the temporary cluster is created (default: ~/renttruth-restore-check/work).
  --report FILE         Report file (default: ~/renttruth-restore-check/report-<UTC time>.txt).
  --jobs N              pg_restore parallel jobs, 1 or 2 (default 1).
  --shared-buffers SIZE shared_buffers of the temporary cluster (default 256MB; the VPS has 8 GB shared with
                        production).
  --min-free-gb N       Required free disk space in GiB (default: 10 x the dump size + 2).
  --timeout-min N       Restore time limit in minutes (default 180).
  --expect NAME=N       Expected row count, repeatable. Names: buildings, addresses, identifiers, evidence,
                        published (buildings with published_at). Defaults for the pre-publication catalog:
                        buildings=1082893 addresses=1064409 identifiers=3248679 evidence=1082893 published=0.
  --no-default-expectations  Drop the defaults above (only --expect values and integrity checks remain).
  --tcp-port N          Use 127.0.0.1:N instead of a Unix socket (for hosts without Unix sockets, e.g. tests).
  --keep                Keep the temporary cluster after the run (it is stopped but not deleted).
  --help                This text.
EOF
}

BACKUP_DIR="${HOME:-/tmp}/renttruth-backups/pre-publication-20261218-074321"
DUMP="" ROLES="" CHECKSUMS="" ALLOW_NO_CHECKSUM=0 PG_BIN_DIR="${PG_BIN:-}"
WORK_BASE="${HOME:-/tmp}/renttruth-restore-check/work"
REPORT="" JOBS=1 SHARED_BUFFERS="256MB" MIN_FREE_GB="" TIMEOUT_MIN=180 TCP_PORT="" KEEP=0
declare -A EXPECT=([buildings]=1082893 [addresses]=1064409 [identifiers]=3248679 [evidence]=1082893 [published]=0)

while (($#)); do
  case "$1" in
    --backup-dir) BACKUP_DIR="${2:-}"; shift 2 ;;
    --dump) DUMP="${2:-}"; shift 2 ;;
    --roles) ROLES="${2:-}"; shift 2 ;;
    --checksums) CHECKSUMS="${2:-}"; shift 2 ;;
    --allow-no-checksum) ALLOW_NO_CHECKSUM=1; shift ;;
    --pg-bin) PG_BIN_DIR="${2:-}"; shift 2 ;;
    --work-dir) WORK_BASE="${2:-}"; shift 2 ;;
    --report) REPORT="${2:-}"; shift 2 ;;
    --jobs) JOBS="${2:-}"; shift 2 ;;
    --shared-buffers) SHARED_BUFFERS="${2:-}"; shift 2 ;;
    --min-free-gb) MIN_FREE_GB="${2:-}"; shift 2 ;;
    --timeout-min) TIMEOUT_MIN="${2:-}"; shift 2 ;;
    --expect)
      [[ "${2:-}" =~ ^(buildings|addresses|identifiers|evidence|published)=[0-9]+$ ]] || { echo "Bad --expect value" >&2; exit 2; }
      EXPECT["${2%%=*}"]="${2#*=}"; shift 2 ;;
    --no-default-expectations) EXPECT=(); shift ;;
    --tcp-port) TCP_PORT="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$JOBS" =~ ^[12]$ ]] || { echo "--jobs must be 1 or 2" >&2; exit 2; }
[[ "$TIMEOUT_MIN" =~ ^[0-9]+$ ]] && ((TIMEOUT_MIN >= 1)) || { echo "--timeout-min must be a positive integer" >&2; exit 2; }
[[ "$SHARED_BUFFERS" =~ ^[0-9]+(MB|GB)$ ]] || { echo "--shared-buffers must look like 256MB" >&2; exit 2; }
[[ -z "$MIN_FREE_GB" || "$MIN_FREE_GB" =~ ^[0-9]+$ ]] || { echo "--min-free-gb must be an integer" >&2; exit 2; }
if [[ -n "$TCP_PORT" ]]; then
  [[ "$TCP_PORT" =~ ^[0-9]+$ ]] && ((TCP_PORT >= 1024 && TCP_PORT <= 65535 && TCP_PORT != 5432)) \
    || { echo "--tcp-port must be 1024-65535 and not 5432" >&2; exit 2; }
fi
if [[ "$(id -u)" == "0" ]]; then echo "Run as an unprivileged user: PostgreSQL refuses to start as root." >&2; exit 2; fi

# Nothing from the caller's environment may point the tools at a real server.
for variable in PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGOPTIONS \
                PGSSLMODE PGSSLROOTCERT PGCONNECT_TIMEOUT DATABASE_URL; do
  unset "$variable" || true
done
export PGCONNECT_TIMEOUT=10

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
[[ -n "$REPORT" ]] || REPORT="${HOME:-/tmp}/renttruth-restore-check/report-$STAMP.txt"
mkdir -p "$(dirname "$REPORT")" "$WORK_BASE"
: >"$REPORT"

FAILED=0
say() { printf '%s\n' "$*" | tee -a "$REPORT" >&2; }
log() { say "$(date -u +%H:%M:%S) $*"; }
# Anything copied from a server, psql or pg_restore message into the report passes through this filter:
# role password hashes, passwords and connection URLs are replaced.
mask() {
  sed -E 's#(PASSWORD[[:space:]]+)\x27[^\x27]*\x27#\1\x27***\x27#Ig; s#SCRAM-SHA-256[$][^[:space:]\x27"]+#SCRAM-SHA-256$***#g; s#md5[0-9a-f]{32}#md5***#g; s#(postgres(ql)?://[^:/@ ]+):[^@ ]*@#\1:***@#g'
}
fail() { FAILED=1; say "FAIL: $*"; }
pass() { say "PASS: $*"; }
fatal() { FAILED=1; say "FATAL: $*"; exit 1; }
check_equal() { # name actual expected
  if [[ "$2" == "$3" ]]; then pass "$1 = $2"; else fail "$1 is $2, expected $3"; fi
}

# ---- PostgreSQL binaries --------------------------------------------------------------------------------------
if [[ -z "$PG_BIN_DIR" ]]; then
  if command -v pg_config >/dev/null 2>&1; then PG_BIN_DIR="$(pg_config --bindir)"; fi
  if [[ -z "$PG_BIN_DIR" && -d /usr/lib/postgresql/18/bin ]]; then PG_BIN_DIR=/usr/lib/postgresql/18/bin; fi
fi
if [[ -n "$PG_BIN_DIR" ]]; then
  [[ -d "$PG_BIN_DIR" ]] || { echo "--pg-bin is not a directory" >&2; exit 2; }
  export PATH="$PG_BIN_DIR:$PATH"
fi
for tool in initdb pg_ctl pg_restore psql postgres sha256sum nice node; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Required tool not found: $tool" >&2; exit 2; }
done
SERVER_VERSION="$(postgres --version | sed -E 's/.* ([0-9]+)(\.([0-9]+))?.*/\1.\3/')"
[[ "${SERVER_VERSION%%.*}" == "18" ]] || { echo "PostgreSQL 18 binaries are required (found $SERVER_VERSION)" >&2; exit 2; }
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$SCRIPT_DIR/publication-plan-tool.mjs"
NICE=(nice -n 15)
if command -v ionice >/dev/null 2>&1; then NICE+=(ionice -c3); fi

# ---- backup files -----------------------------------------------------------------------------------------------
[[ -d "$BACKUP_DIR" ]] || { echo "Backup directory not found: $BACKUP_DIR" >&2; exit 2; }
pick_one() { # description, then glob patterns; prints the single match
  local description="$1"; shift
  local matches=() pattern file
  local -A seen=()
  shopt -s nullglob
  for pattern in "$@"; do
    for file in "$BACKUP_DIR"/$pattern; do
      if [[ -f "$file" && -z "${seen[${file,,}]:-}" ]]; then seen["${file,,}"]=1; matches+=("$file"); fi
    done
  done
  shopt -u nullglob
  if ((${#matches[@]} == 1)); then printf '%s' "${matches[0]}"; return 0; fi
  if ((${#matches[@]} == 0)); then return 1; fi
  echo "More than one candidate for the $description in $BACKUP_DIR; pass it explicitly" >&2
  return 2
}
if [[ -z "$DUMP" ]]; then DUMP="$(pick_one "dump" '*.dump' '*.backup' '*.pgdump')" || { echo "Cannot find the dump (use --dump)" >&2; exit 2; }; fi
[[ -f "$DUMP" ]] || { echo "Dump not found: $DUMP" >&2; exit 2; }
if [[ -z "$ROLES" ]]; then ROLES="$(pick_one "roles file" '*roles*.sql' '*roles*.sql.gz' '*globals*.sql' '*globals*.sql.gz')" || ROLES=""; fi
if [[ -z "$CHECKSUMS" ]]; then CHECKSUMS="$(pick_one "checksum file" 'SHA256SUMS' 'sha256sums' '*.sha256' '*.sha256sum' 'checksums.sha256')" || CHECKSUMS=""; fi

log "Backup directory: $BACKUP_DIR"
name_or_none() { if [[ -n "$1" ]]; then basename "$1"; else echo none; fi; }
log "Dump: $(basename "$DUMP") ($(du -h "$DUMP" | cut -f1)); roles file: $(name_or_none "$ROLES"); checksum file: $(name_or_none "$CHECKSUMS")"
log "PostgreSQL binaries: $SERVER_VERSION"

# ---- checksums --------------------------------------------------------------------------------------------------
DUMP_SHA="$(sha256sum "$DUMP" | cut -d' ' -f1)"
log "Dump SHA-256: $DUMP_SHA"
if [[ -n "$CHECKSUMS" ]]; then
  first_line="$(head -n1 "$CHECKSUMS" | tr -d '\r ')"
  if [[ "$first_line" =~ ^[0-9a-fA-F]{64}$ && "$(wc -l <"$CHECKSUMS")" -le 1 ]]; then
    check_equal "dump SHA-256 against $(basename "$CHECKSUMS")" "$DUMP_SHA" "${first_line,,}"
  else
    if (cd "$(dirname "$CHECKSUMS")" && sha256sum --check --strict "$(basename "$CHECKSUMS")" >"$WORK_BASE/.checksum-output" 2>&1); then
      pass "all files listed in $(basename "$CHECKSUMS") match ($(grep -c ': OK$' "$WORK_BASE/.checksum-output") files)"
    else
      fail "checksum verification failed: $(grep -v ': OK$' "$WORK_BASE/.checksum-output" | head -n 5 | tr '\n' ' ')"
    fi
    rm -f "$WORK_BASE/.checksum-output"
    if ! grep -qE "^[0-9a-fA-F]{64} [ *]?(\./)?$(basename "$DUMP")\$" "$CHECKSUMS"; then fail "the dump is not listed in $(basename "$CHECKSUMS")"; fi
  fi
elif ((ALLOW_NO_CHECKSUM)); then
  say "WARN: no checksum file; the dump integrity is only checked by pg_restore"
else
  fail "no checksum file found (use --allow-no-checksum to accept)"
fi
if ((FAILED)); then fatal "Backup checksums failed; nothing was restored"; fi

# ---- archive table of contents -----------------------------------------------------------------------------------
TOC="$WORK_BASE/.toc-$STAMP"
if ! pg_restore --list "$DUMP" >"$TOC" 2>"$TOC.err"; then
  cat "$TOC.err" >&2; rm -f "$TOC" "$TOC.err"; fatal "pg_restore cannot read the archive (is it a custom-format pg_dump file?)"
fi
rm -f "$TOC.err"
grep -E '^; (Archive created at|dbname|Format|Dumped from database version|Dumped by pg_dump version|Compression|TOC Entries)' "$TOC" | while IFS= read -r line; do say "  $line"; done
grep -q '^; *Format: CUSTOM' "$TOC" || fatal "The archive is not in custom format"
DUMP_MAJOR="$(sed -n -E 's/^; Dumped from database version: ([0-9]+).*/\1/p' "$TOC" | head -n1)"
if [[ -n "$DUMP_MAJOR" ]] && ((DUMP_MAJOR > 18)); then fatal "The dump comes from PostgreSQL $DUMP_MAJOR; the restore server is 18"; fi
for table in "public buildings" "public building_addresses" "public building_identifiers" \
             "catalog_import building_publication_evidence" "catalog_import import_runs" "catalog_import source_watermarks"; do
  if grep -qE "TABLE DATA ${table} " "$TOC"; then pass "the archive contains data of ${table/ /.}"; else fail "the archive has no data of ${table/ /.}"; fi
done
DB_ENTRY="$(sed -n -E 's/^[0-9]+; [0-9]+ [0-9]+ DATABASE - (.+) .*$/\1/p' "$TOC" | head -n1)"
LISTING="$BACKUP_DIR/archive-list.txt"
if [[ -f "$LISTING" ]]; then
  if diff <(grep -v '^;' "$TOC" | tr -d '\r') <(grep -v '^;' "$LISTING" | tr -d '\r') >/dev/null; then
    pass "the table of contents equals archive-list.txt"
  else
    say "WARN: archive-list.txt differs from the table of contents of the dump (it may come from another command)"
  fi
fi
rm -f "$TOC"
((FAILED)) && fatal "The archive does not look like a RentTruth catalog backup"

# ---- disk and memory ---------------------------------------------------------------------------------------------
DUMP_KB="$(( $(wc -c <"$DUMP") / 1024 ))"
if [[ -z "$MIN_FREE_GB" ]]; then NEED_KB=$((DUMP_KB * 10 + 2 * 1048576)); else NEED_KB=$((MIN_FREE_GB * 1048576)); fi
FREE_KB="$(df -Pk "$WORK_BASE" | awk 'NR==2{print $4}')"
log "Free space for the temporary cluster: $((FREE_KB / 1024)) MiB; required: $((NEED_KB / 1024)) MiB"
((FREE_KB >= NEED_KB)) || fatal "Not enough free disk space in $WORK_BASE"
if [[ -r /proc/meminfo ]]; then
  AVAILABLE_KB="$(awk '/MemAvailable/{print $2}' /proc/meminfo)"
  ((AVAILABLE_KB == 0 || AVAILABLE_KB >= 2097152)) || say "WARN: only $((AVAILABLE_KB / 1024)) MiB of memory is available; the production services may be affected"
fi

# ---- temporary cluster ---------------------------------------------------------------------------------------------
RUN_DIR="" DATA="" SERVER_LOG="" SOCK_DIR="" SERVER_STARTED=0
SUPERUSER=postgres

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if ((SERVER_STARTED)) && [[ -n "$DATA" ]]; then pg_ctl -D "$DATA" -m immediate -w -t 60 stop >/dev/null 2>&1 </dev/null || true; fi
  if [[ -n "$RUN_DIR" ]]; then
    if ((KEEP)); then
      say "Temporary cluster kept (stopped): $RUN_DIR (it contains the restored roles and data; delete it yourself)"
    elif [[ -f "$RUN_DIR/.rt-restore-check-marker" && "$RUN_DIR" == "$WORK_BASE"/run-* ]]; then
      rm -rf "$RUN_DIR"
    fi
  fi
  if [[ -n "$SOCK_DIR" && "$SOCK_DIR" == /tmp/rtv.* ]]; then rm -rf "$SOCK_DIR"; fi
  if ((code != 0)) || ((FAILED)); then say "RESULT: FAILED (report: $REPORT)"; ((code == 0)) && code=1; else say "RESULT: PASSED (report: $REPORT)"; fi
  exit "$code"
}
trap cleanup EXIT
trap 'say "Interrupted"; exit 130' INT TERM

RUN_DIR="$(mktemp -d "$WORK_BASE/run-$STAMP-XXXXXX")"
touch "$RUN_DIR/.rt-restore-check-marker"
DATA="$RUN_DIR/data"
SERVER_LOG="$RUN_DIR/server.log"
if [[ -n "$TCP_PORT" ]]; then
  HOST=127.0.0.1; PORT="$TCP_PORT"; LISTEN=127.0.0.1
else
  SOCK_DIR="$(mktemp -d /tmp/rtv.XXXXXX)"; chmod 700 "$SOCK_DIR"
  HOST="$SOCK_DIR"; PORT=$((50000 + RANDOM % 9000)); LISTEN=""
fi

log "Creating a temporary cluster in $RUN_DIR ($([[ -n "$TCP_PORT" ]] && echo "127.0.0.1:$PORT" || echo "private Unix socket only"))"
if [[ -n "$TCP_PORT" ]]; then AUTH=(-A trust); else AUTH=(--auth-local=trust --auth-host=reject); fi
"${NICE[@]}" initdb -D "$DATA" -U "$SUPERUSER" -E UTF8 --locale=C --no-sync "${AUTH[@]}" >"$RUN_DIR/initdb.log" 2>&1 \
  || { tail -n 20 "$RUN_DIR/initdb.log" | mask | while IFS= read -r l; do say "  $l"; done; fatal "initdb failed"; }

SERVER_OPTIONS="-p $PORT -c listen_addresses=$LISTEN -c ssl=off -c max_connections=20 -c shared_buffers=$SHARED_BUFFERS \
-c work_mem=16MB -c maintenance_work_mem=256MB -c wal_level=minimal -c max_wal_senders=0 -c archive_mode=off \
-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c autovacuum=off -c max_wal_size=2GB \
-c checkpoint_timeout=15min -c jit=off -c max_worker_processes=4 -c max_parallel_workers=2 \
-c max_parallel_maintenance_workers=1 -c log_min_messages=warning -c logging_collector=off"
if [[ -n "$SOCK_DIR" ]]; then SERVER_OPTIONS="$SERVER_OPTIONS -c unix_socket_directories=$SOCK_DIR"; fi
"${NICE[@]}" pg_ctl -D "$DATA" -l "$SERVER_LOG" -w -t 120 -o "$SERVER_OPTIONS" start >"$RUN_DIR/pg_ctl.log" 2>&1 </dev/null \
  || { tail -n 20 "$SERVER_LOG" | mask | while IFS= read -r l; do say "  $l"; done; fatal "The temporary server did not start"; }
SERVER_STARTED=1

PSQL=(psql -X -qAt -h "$HOST" -p "$PORT" -U "$SUPERUSER" -v ON_ERROR_STOP=1)
"${PSQL[@]}" -d postgres -c "SELECT 1" >/dev/null || fatal "Cannot connect to the temporary server"
ACTUAL_DATA="$("${PSQL[@]}" -d postgres -c "SHOW data_directory" | tr -d '\r')"
[[ "$ACTUAL_DATA" == *"$(basename "$RUN_DIR")"* ]] || fatal "The server answering on the temporary endpoint is not the temporary cluster ($ACTUAL_DATA); nothing was loaded"
log "Temporary server is up (data directory $ACTUAL_DATA)"

# ---- roles ------------------------------------------------------------------------------------------------------
if [[ -n "$ROLES" ]]; then
  log "Loading roles from $(basename "$ROLES")"
  if [[ "$ROLES" == *.gz ]]; then reader=(gzip -dc "$ROLES"); else reader=(cat "$ROLES"); fi
  # The temporary cluster already has the bootstrap superuser "postgres".
  # The file holds password hashes. It is fed to the temporary server only, its output is kept in a private file
  # that is removed at once, and only masked ERROR lines are ever shown.
  if "${reader[@]}" | sed -E '/^(CREATE|ALTER) ROLE postgres( |;)/d' \
       | "${PSQL[@]}" -d postgres -f - >"$RUN_DIR/roles.log" 2>&1; then
    pass "roles loaded"; rm -f "$RUN_DIR/roles.log"
  else
    grep -E 'ERROR' "$RUN_DIR/roles.log" | mask | head -n 5 | while IFS= read -r l; do say "  $l"; done
    rm -f "$RUN_DIR/roles.log"
    fatal "The roles file did not load"
  fi
else
  log "No roles file: creating placeholder NOLOGIN roles for every role named in the dump"
  say "WARN: without the real roles file the privileges are restored but their membership and attributes are not verified"
  while IFS= read -r role; do
    "${PSQL[@]}" -d postgres -c "CREATE ROLE \"$role\" NOLOGIN" >/dev/null 2>&1 || true
  done < <(pg_restore --schema-only -f - "$DUMP" | node "$TOOL" roles-from-sql)
fi

# ---- restore ----------------------------------------------------------------------------------------------------
if [[ -n "$DB_ENTRY" ]]; then
  DB_NAME="$DB_ENTRY"; RESTORE_TARGET=(-C -d postgres)
  log "Restoring with --create (database $DB_NAME) using $JOBS job(s), time limit ${TIMEOUT_MIN} min"
else
  DB_NAME="restore_check"; RESTORE_TARGET=(-d "$DB_NAME")
  "${PSQL[@]}" -d postgres -c "CREATE DATABASE $DB_NAME" >/dev/null
  log "Restoring into a new database $DB_NAME using $JOBS job(s), time limit ${TIMEOUT_MIN} min"
fi
RESTORE_START="$(date +%s)"
if timeout --kill-after=30 "${TIMEOUT_MIN}m" "${NICE[@]}" pg_restore --exit-on-error --no-password -j "$JOBS" \
     -h "$HOST" -p "$PORT" -U "$SUPERUSER" "${RESTORE_TARGET[@]}" "$DUMP" >"$RUN_DIR/restore.log" 2>&1; then
  pass "pg_restore completed without errors in $(($(date +%s) - RESTORE_START))s"
else
  say "pg_restore output (first lines):"; head -n 15 "$RUN_DIR/restore.log" | mask | while IFS= read -r l; do say "  $l"; done
  fatal "pg_restore failed"
fi
if [[ -s "$RUN_DIR/restore.log" ]]; then say "pg_restore warnings: $(wc -l <"$RUN_DIR/restore.log") line(s)"; head -n 5 "$RUN_DIR/restore.log" | mask | while IFS= read -r l; do say "  $l"; done; fi

# ---- checks -------------------------------------------------------------------------------------------------------
q() { "${PSQL[@]}" -d "$DB_NAME" -c "$1" | tr -d '\r'; }
log "Checking the restored database $DB_NAME"

for name in buildings addresses identifiers evidence; do
  case "$name" in
    buildings) relation=public.buildings ;; addresses) relation=public.building_addresses ;;
    identifiers) relation=public.building_identifiers ;; evidence) relation=catalog_import.building_publication_evidence ;;
  esac
  actual="$(q "SELECT count(*) FROM $relation")"
  if [[ -n "${EXPECT[$name]:-}" ]]; then check_equal "rows in $relation" "$actual" "${EXPECT[$name]}"; else say "INFO: rows in $relation = $actual"; fi
done
published="$(q "SELECT count(*) FILTER (WHERE published_at IS NOT NULL) FROM public.buildings")"
if [[ -n "${EXPECT[published]:-}" ]]; then check_equal "buildings with published_at" "$published" "${EXPECT[published]}"; else say "INFO: buildings with published_at = $published"; fi

check_equal "addresses without a building" "$(q "SELECT count(*) FROM public.building_addresses a LEFT JOIN public.buildings b ON b.id = a.building_id WHERE b.id IS NULL")" 0
check_equal "identifiers without a building" "$(q "SELECT count(*) FROM public.building_identifiers i LEFT JOIN public.buildings b ON b.id = i.building_id WHERE b.id IS NULL")" 0
check_equal "evidence without a building" "$(q "SELECT count(*) FROM catalog_import.building_publication_evidence e LEFT JOIN public.buildings b ON b.id = e.building_id WHERE b.id IS NULL")" 0
check_equal "buildings without a BIN" "$(q "SELECT count(*) FROM public.buildings b WHERE NOT EXISTS (SELECT 1 FROM public.building_identifiers i WHERE i.building_id = b.id AND i.identifier_type = 'bin')")" 0
check_equal "buildings without evidence" "$(q "SELECT count(*) FROM public.buildings b WHERE NOT EXISTS (SELECT 1 FROM catalog_import.building_publication_evidence e WHERE e.building_id = b.id)")" 0
check_equal "duplicate BINs" "$(q "SELECT count(*) FROM (SELECT identifier_value FROM public.building_identifiers WHERE identifier_type = 'bin' GROUP BY 1 HAVING count(*) > 1) d")" 0
check_equal "evidence not from the latest full import run (rules 3)" "$(q "
  WITH latest AS (SELECT id, snapshot_sha256 FROM catalog_import.import_runs WHERE scope = 'full' ORDER BY committed_at DESC, id DESC LIMIT 1)
  SELECT count(*) FROM catalog_import.building_publication_evidence e, latest
  WHERE e.import_run_id <> latest.id OR e.snapshot_sha256 <> latest.snapshot_sha256 OR e.rules_version <> 3")" 0
check_equal "unvalidated constraints" "$(q "SELECT count(*) FROM pg_constraint WHERE NOT convalidated")" 0
check_equal "invalid indexes" "$(q "SELECT count(*) FROM pg_index WHERE NOT indisvalid")" 0
check_equal "publication state rows" "$(q "SELECT count(*) FROM catalog_import.publication_catalog_state")" 1
check_equal "missing schemas (catalog_import, public)" "$(q "SELECT 2 - count(*) FROM pg_namespace WHERE nspname IN ('catalog_import', 'public')")" 0

say "INFO: user tables and exact row counts:"
q "SELECT n.nspname || '.' || c.relname || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 1" \
  | while IFS= read -r l; do say "  $l"; done
say "INFO: content fingerprints (compare with the same query on production before publication):"
q "SELECT 'buildings ' || md5(string_agg(concat_ws('|', id, latitude, longitude, source_name, source_record_id, source_updated_at, retrieved_at, published_at), E'\n' ORDER BY id)) FROM public.buildings
   UNION ALL SELECT 'addresses ' || md5(string_agg(concat_ws('|', id, building_id, borough_code, house_number, street_name, postal_code, is_primary, source_name, source_record_id, source_updated_at, retrieved_at), E'\n' ORDER BY id)) FROM public.building_addresses
   UNION ALL SELECT 'identifiers ' || md5(string_agg(concat_ws('|', building_id, identifier_type, identifier_value, source_name, source_record_id, source_updated_at, retrieved_at, verified_at), E'\n' ORDER BY building_id, identifier_type)) FROM public.building_identifiers
   UNION ALL SELECT 'evidence ' || md5(string_agg(concat_ws('|', building_id, bin, import_run_id, rules_version, snapshot_sha256, expected_addresses::text, expected_identifiers::text, issues::text, verified_address_count), E'\n' ORDER BY building_id)) FROM catalog_import.building_publication_evidence" \
  | while IFS= read -r l; do say "  $l"; done

if ((FAILED)); then exit 1; fi
log "All checks passed. The temporary cluster is removed on exit; production was never contacted."
