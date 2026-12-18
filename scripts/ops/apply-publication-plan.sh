#!/usr/bin/env bash
# Applies every batch of an existing catalog publication plan through the supported CLI
# (scripts/catalog-publication/cli.mts), one batch at a time, and can be resumed after any stop.
#
# Safe by default: without --execute the script only verifies the plan, its sidecar files, the database and the
# time left, and prints what it would do. It never creates a plan, never compensates, never changes the
# publication rules, and talks only to the loopback publication URL (RENTTRUTH_PUBLICATION_DATABASE_URL).
#
# Exit codes: 0 done / verified, 1 failure, 2 usage or preflight, 3 plan stale or mismatching the database,
#             4 plan expired or too close to expiry (nothing unsafe was done; make a new dry-run),
#             5 verification mismatch (counts, sequence), 75 stopped on request (resume by running it again).
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$SCRIPT_DIR/publication-plan-tool.mjs"

usage() {
  cat <<'EOF'
Usage: apply-publication-plan.sh --plan FILE [options]

  --plan FILE               Publication plan JSON from "catalog:publication --action publish --out FILE".
                            The sidecars FILE.candidates.ndjson and FILE.excluded.ndjson must be next to it.
  --app-dir DIR             Checkout of the application (default: the repository this script is in).
  --env-file FILE           Owner-only file (mode 600) with RENTTRUTH_PUBLICATION_DATABASE_URL=...
                            Default when the variable is not in the environment: ~/.renttruth-operator.env.
                            The URL and the password are never printed.
  --state-dir DIR           Progress, lock and log files (default: ~/renttruth-publication/state).
  --baseline-published N    Buildings already published when the plan was created (default 0).
  --execute                 Really apply batches. Requires both confirmations below.
  --confirm-target DB       Must equal the target database named in the plan.
  --confirm-plan-sha256 H   Must equal "sha256" of the plan.
  --max-batches N           Apply at most N batches in this run (default: all remaining).
  --retries N               Retries of one batch after a transient error (default 3).
  --batch-timeout SEC       Kill one batch after SEC seconds (default 600).
  --min-remaining SEC       Stop before a batch if less than SEC (plus two batch times) is left (default 600).
  --pause-ms N              Pause between batches (default 200).
  --max-load N              Wait while the 1-minute load average is above N (default 3.5 for 2 CPUs).
  --verify-every N          Compare the published count with the expected one every N batches (default 25).
  --help                    This text.

Resuming: run the same command again. The next batch comes from the database, applied batches are never
repeated, and a batch whose commit was not confirmed is re-sent with the same confirmation and is idempotent.
EOF
}

PLAN=""
APP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE=""
STATE_DIR="${HOME:-/tmp}/renttruth-publication/state"
BASELINE=0
EXECUTE=0
CONFIRM_TARGET=""
CONFIRM_SHA=""
MAX_BATCHES=0
RETRIES=3
BATCH_TIMEOUT=600
MIN_REMAINING=600
PAUSE_MS=200
MAX_LOAD="3.5"
VERIFY_EVERY=25

die() { local code="$1"; shift; log "ERROR: $*"; exit "$code"; }

while (($#)); do
  case "$1" in
    --plan) PLAN="${2:-}"; shift 2 ;;
    --app-dir) APP_DIR="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --state-dir) STATE_DIR="${2:-}"; shift 2 ;;
    --baseline-published) BASELINE="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    --confirm-target) CONFIRM_TARGET="${2:-}"; shift 2 ;;
    --confirm-plan-sha256) CONFIRM_SHA="${2:-}"; shift 2 ;;
    --max-batches) MAX_BATCHES="${2:-}"; shift 2 ;;
    --retries) RETRIES="${2:-}"; shift 2 ;;
    --batch-timeout) BATCH_TIMEOUT="${2:-}"; shift 2 ;;
    --min-remaining) MIN_REMAINING="${2:-}"; shift 2 ;;
    --pause-ms) PAUSE_MS="${2:-}"; shift 2 ;;
    --max-load) MAX_LOAD="${2:-}"; shift 2 ;;
    --verify-every) VERIFY_EVERY="${2:-}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

LOG_FILE=""
log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  printf '%s\n' "$line" >&2
  if [[ -n "$LOG_FILE" ]]; then printf '%s\n' "$line" >>"$LOG_FILE"; fi
}

# Removes credentials from anything that is logged.
sanitize() {
  sed -E 's#(postgres(ql)?://[^:/@ ]+):[^@ ]*@#\1:***@#g; s#(password|PGPASSWORD)=[^ ]+#\1=***#Ig'
}

is_int() { [[ "$1" =~ ^[0-9]+$ ]]; }
for pair in "baseline-published:$BASELINE" "max-batches:$MAX_BATCHES" "retries:$RETRIES" "batch-timeout:$BATCH_TIMEOUT" \
            "min-remaining:$MIN_REMAINING" "pause-ms:$PAUSE_MS" "verify-every:$VERIFY_EVERY"; do
  is_int "${pair#*:}" || { echo "--${pair%%:*} needs a non-negative integer" >&2; exit 2; }
done
[[ "$MAX_LOAD" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "--max-load needs a number" >&2; exit 2; }
((BATCH_TIMEOUT >= 30 && VERIFY_EVERY >= 1)) || { echo "--batch-timeout must be >= 30 and --verify-every >= 1" >&2; exit 2; }
[[ -n "$PLAN" && -f "$PLAN" ]] || { echo "--plan FILE is required and must exist" >&2; exit 2; }
PLAN="$(cd "$(dirname "$PLAN")" && pwd)/$(basename "$PLAN")"
[[ -d "$APP_DIR" && -f "$APP_DIR/scripts/catalog-publication/cli.mts" ]] || { echo "--app-dir is not an application checkout" >&2; exit 2; }
command -v node >/dev/null || { echo "node is required" >&2; exit 2; }
command -v psql >/dev/null || { echo "psql is required" >&2; exit 2; }
command -v sha256sum >/dev/null || { echo "sha256sum is required" >&2; exit 2; }

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

# ---- plan ---------------------------------------------------------------------------------------------------
PLAN_ID="" ACTION="" TARGET_DB="" PLAN_SHA="" CAND="" EXCL="" LIMIT="" TOTAL="" EXPIRES_EPOCH="" EXPIRES_AT=""
while IFS== read -r key value; do
  case "$key" in
    plan_id) PLAN_ID="$value" ;; action) ACTION="$value" ;; target_database) TARGET_DB="$value" ;;
    sha256) PLAN_SHA="$value" ;; candidate_count) CAND="$value" ;; excluded_count) EXCL="$value" ;;
    limit) LIMIT="$value" ;; total_batches) TOTAL="$value" ;; expires_at_epoch) EXPIRES_EPOCH="$value" ;;
    expires_at) EXPIRES_AT="$value" ;;
  esac
done < <(node "$TOOL" summary "$PLAN") || exit 2
[[ -n "$PLAN_ID" && -n "$TOTAL" ]] || { echo "Cannot read the plan" >&2; exit 2; }

LOG_FILE="$STATE_DIR/apply-$PLAN_ID.log"
STATE_FILE="$STATE_DIR/$PLAN_ID.state"
LOCK_DIR="$STATE_DIR/$PLAN_ID.lock"
touch "$LOG_FILE"
log "Plan $PLAN_ID: action=$ACTION target=$TARGET_DB candidates=$CAND excluded=$EXCL limit=$LIMIT batches=$TOTAL expires=$EXPIRES_AT"

[[ "$ACTION" == "publish" ]] || die 2 "This script applies only publish plans (got: $ACTION)"
[[ "$TARGET_DB" != "renttruth_full_catalog" ]] || die 2 "The protected renttruth_full_catalog database is never a publication target"
((CAND > 0)) || die 2 "The plan has no candidates"

# ---- lock ---------------------------------------------------------------------------------------------------
LOCK_OWNED=0
release_lock() { if ((LOCK_OWNED)); then rm -rf "$LOCK_DIR"; LOCK_OWNED=0; fi; }
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then :; else
    local other
    other="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ -n "$other" ]] && kill -0 "$other" 2>/dev/null; then
      die 2 "Another run of this script (pid $other) holds the lock for this plan"
    fi
    log "Removing a stale lock left by pid ${other:-unknown}"
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" || die 2 "Cannot take the lock"
  fi
  echo "$$" >"$LOCK_DIR/pid"
  LOCK_OWNED=1
}

STOP=0
trap 'STOP=1; log "Stop requested; the current batch finishes or is rolled back, then the script exits (resumable)."' INT TERM
trap 'release_lock' EXIT

# ---- plan files ---------------------------------------------------------------------------------------------
log "Verifying the plan sidecar files (SHA-256, line counts, ordinals, exclusion reasons)"
node "$TOOL" verify-files "$PLAN" >"$STATE_DIR/$PLAN_ID.files-check" 2>"$STATE_DIR/$PLAN_ID.files-check.err" \
  || { sanitize <"$STATE_DIR/$PLAN_ID.files-check.err" | while IFS= read -r l; do log "  $l"; done; die 3 "Plan files failed verification"; }
log "Plan files verified: $(tr '\n' ' ' <"$STATE_DIR/$PLAN_ID.files-check")"

# ---- connection ---------------------------------------------------------------------------------------------
if [[ -z "$ENV_FILE" && -z "${RENTTRUTH_PUBLICATION_DATABASE_URL:-}" && -f "${HOME:-/nonexistent}/.renttruth-operator.env" ]]; then
  ENV_FILE="$HOME/.renttruth-operator.env"
fi
if [[ -n "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" ]] || die 2 "--env-file does not exist"
  DB_SOURCE=("$ENV_FILE")
else
  DB_SOURCE=()
fi
DB_HOST="" DB_PORT="" DB_NAME="" DB_USER=""
while IFS== read -r key value; do
  case "$key" in host) DB_HOST="$value" ;; port) DB_PORT="$value" ;; database) DB_NAME="$value" ;; user) DB_USER="$value" ;; esac
done < <(node "$TOOL" db-info "${DB_SOURCE[@]}") || die 2 "Invalid publication database settings"
RENTTRUTH_PUBLICATION_DATABASE_URL="$(node "$TOOL" db-url "${DB_SOURCE[@]}")" || die 2 "Invalid publication database settings"
PGPASSWORD="$(node "$TOOL" db-password "${DB_SOURCE[@]}")" || die 2 "Invalid publication database settings"
export RENTTRUTH_PUBLICATION_DATABASE_URL PGPASSWORD
export PGHOST="$DB_HOST" PGPORT="$DB_PORT" PGUSER="$DB_USER" PGDATABASE="$DB_NAME"
export PGCONNECT_TIMEOUT=10 PGAPPNAME=renttruth-apply-publication
unset PGSERVICE PGSERVICEFILE PGPASSFILE PGSSLMODE
[[ "$DB_NAME" == "$TARGET_DB" ]] || die 2 "The database in the URL ($DB_NAME) is not the plan target ($TARGET_DB)"
log "Database: $DB_NAME on $DB_HOST:$DB_PORT as $DB_USER (password not logged)"

psql_ro() {
  PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=120000 -c lock_timeout=5000' \
    psql -X -qAt -v ON_ERROR_STOP=1 -c "SET ROLE renttruth_catalog_publisher" "$@" | tr -d '\r'
}

IFS='|' read -r SERVER_NUM DB_CHECK < <(psql_ro -c "SELECT current_setting('server_version_num') || '|' || current_database()") \
  || die 2 "Cannot connect to PostgreSQL with the publication login"
[[ "$SERVER_NUM" =~ ^[0-9]{6}$ ]] && ((SERVER_NUM >= 180006 && SERVER_NUM < 190000)) \
  || die 2 "Unsupported PostgreSQL server_version_num: $SERVER_NUM (needs stable 18.6 or later 18.x)"
[[ "$DB_CHECK" == "$TARGET_DB" ]] || die 2 "Connected to $DB_CHECK, not $TARGET_DB"

published_counts() { psql_ro -c "SELECT (count(*) FILTER (WHERE published_at IS NOT NULL))::text || '|' || count(*)::text FROM public.buildings"; }

# ---- CLI ------------------------------------------------------------------------------------------------------
read -r -a CLI <<<"${RT_PUBLICATION_CLI:-node --disable-warning=ExperimentalWarning scripts/catalog-publication/cli.mts}"
NICE=()
if command -v nice >/dev/null; then NICE+=(nice -n 10); fi
if command -v ionice >/dev/null; then NICE+=(ionice -c2 -n7); fi
ERR_FILE="$(mktemp "$STATE_DIR/cli-err.XXXXXX")"        # stderr of --status calls
APPLY_ERR_FILE="$(mktemp "$STATE_DIR/cli-apply-err.XXXXXX")" # stderr of the last --apply call
trap 'rm -f "$ERR_FILE" "$APPLY_ERR_FILE"; release_lock' EXIT

run_cli() {
  (cd "$APP_DIR" && timeout --kill-after=15 "$BATCH_TIMEOUT" "${NICE[@]}" "${CLI[@]}" "$@")
}

ST_STATUS="" ST_NEXT=""
get_status() {
  local out
  out="$(run_cli --status "$PLAN" 2>"$ERR_FILE")" || return 1
  ST_STATUS="" ST_NEXT=""
  local key value
  while IFS== read -r key value; do
    case "$key" in status) ST_STATUS="$value" ;; nextBatch) ST_NEXT="$value" ;; planId) [[ "$value" == "$PLAN_ID" ]] || return 1 ;; esac
  done < <(node "$TOOL" parse-status <<<"$out") || return 1
  [[ -n "$ST_STATUS" && "$ST_NEXT" =~ ^[0-9]+$ ]]
}

log_cli_error() { # optional file, default: the --status error file
  local file="${1:-$ERR_FILE}"
  [[ -s "$file" ]] || return 0
  sanitize <"$file" | head -c 4000 | while IFS= read -r l; do log "  cli: $l"; done
}

sync_status() { # with retries; exits 4 / 3 on a dead plan
  local n=0
  until get_status; do
    log_cli_error
    ((++n > RETRIES)) && die 1 "Cannot read the plan status from the database"
    sleep $((n * 5))
  done
  case "$ST_STATUS" in
    expired) die 4 "The plan is expired in the database; create a new dry-run" ;;
    stale) die 3 "The plan is stale in the database (the catalog changed); create a new dry-run" ;;
  esac
}

sync_status
log "Database plan status: $ST_STATUS, next batch $ST_NEXT of $TOTAL"
[[ "$ST_STATUS" == "ready" || "$ST_STATUS" == "applying" || "$ST_STATUS" == "applied" ]] \
  || die 3 "Unexpected plan status: $ST_STATUS"
((ST_NEXT <= TOTAL)) || die 5 "next batch $ST_NEXT is beyond the $TOTAL batches of the plan"

expected_published() { # $1 = number of batches already applied
  local applied=$(( $1 * LIMIT ))
  ((applied > CAND)) && applied=$CAND
  echo $((BASELINE + applied))
}

verify_published() {
  local want got total
  want="$(expected_published "$1")"
  IFS='|' read -r got total < <(published_counts) || die 1 "Cannot count published buildings"
  if [[ "$got" != "$want" ]]; then
    die 5 "Published buildings: $got, expected $want after $1 batch(es) (baseline $BASELINE)"
  fi
  log "Verified: $got of $total buildings published (expected $want)"
}

verify_published "$ST_NEXT"

REMAINING=$((EXPIRES_EPOCH - $(date +%s)))
log "Time left on the plan: ${REMAINING}s (margin required: ${MIN_REMAINING}s)"
if [[ "$ST_STATUS" != "applied" ]] && ((REMAINING < MIN_REMAINING)); then
  die 4 "The plan expires in ${REMAINING}s; create a new dry-run (published batches stay valid)"
fi

if ((EXECUTE == 0)); then
  log "VERIFIED. Not executing (no --execute). Would apply batches $ST_NEXT..$((TOTAL - 1)) of $TOTAL (limit $LIMIT)."
  exit 0
fi
[[ "$CONFIRM_TARGET" == "$TARGET_DB" ]] || die 2 "--execute needs --confirm-target $TARGET_DB"
[[ "$CONFIRM_SHA" == "$PLAN_SHA" ]] || die 2 "--execute needs --confirm-plan-sha256 equal to the plan sha256"
if [[ "$ST_STATUS" == "applied" ]]; then
  log "Nothing to do: the plan is already fully applied."
  exit 0
fi

acquire_lock

write_state() { # $1 batches_done, $2 last operation
  {
    echo "plan_id=$PLAN_ID"
    echo "batches_done=$1"
    echo "total_batches=$TOTAL"
    echo "last_operation=$2"
    echo "updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } >"$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
}

TRANSIENT='ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|Connection terminated|terminating connection|timeout|could not be confirmed|database system is|too many clients|deadlock|could not serialize|server closed the connection|57P0|40001|40P01|08006|08001'
STARTED=$(date +%s)
APPLIED_NOW=0
batch="$ST_NEXT"
log "Applying batches $batch..$((TOTAL - 1)) of $TOTAL sequentially (limit $LIMIT per batch)"

while ((batch < TOTAL)); do
  if ((STOP)); then log "Stopped before batch $batch (resumable)."; exit 75; fi
  if ((MAX_BATCHES > 0 && APPLIED_NOW >= MAX_BATCHES)); then
    log "Reached --max-batches $MAX_BATCHES; next batch is $batch."; exit 0
  fi
  avg=0
  if ((APPLIED_NOW > 0)); then avg=$(( ($(date +%s) - STARTED) / APPLIED_NOW )); fi
  REMAINING=$((EXPIRES_EPOCH - $(date +%s)))
  if ((REMAINING < MIN_REMAINING + 2 * avg)); then
    die 4 "Only ${REMAINING}s left on the plan before batch $batch (average batch ${avg}s). Create a new dry-run; applied batches stay published."
  fi
  if [[ -r /proc/loadavg ]]; then
    waited=0
    while awk -v l="$(cut -d' ' -f1 /proc/loadavg)" -v m="$MAX_LOAD" 'BEGIN{exit !(l>m)}'; do
      ((waited >= 600)) && die 1 "The system load stayed above $MAX_LOAD for 10 minutes"
      ((STOP)) && { log "Stopped while waiting for load (resumable)."; exit 75; }
      sleep 5; waited=$((waited + 5))
    done
  fi

  count=$((CAND - batch * LIMIT)); ((count > LIMIT)) && count=$LIMIT
  attempt=0
  batch_started=$(date +%s)
  while :; do
    attempt=$((attempt + 1))
    : >"$APPLY_ERR_FILE"
    rc=0
    out="$(run_cli --apply "$PLAN" --batch "$batch" --confirm-target "$TARGET_DB" \
          --confirm-count "$count" --confirm-sha256 "$PLAN_SHA" 2>"$APPLY_ERR_FILE")" || rc=$?
    if ((rc == 0)); then
      R_STATUS="" R_OP="" R_BATCH="" R_COUNT="" R_NEXT=""
      while IFS== read -r key value; do
        case "$key" in status) R_STATUS="$value" ;; operationId) R_OP="$value" ;; appliedBatch) R_BATCH="$value" ;;
          count) R_COUNT="$value" ;; nextBatch) R_NEXT="$value" ;; planId) [[ "$value" == "$PLAN_ID" ]] || die 5 "The CLI answered for another plan" ;; esac
      done < <(node "$TOOL" parse-apply <<<"$out") || die 5 "Unreadable CLI result for batch $batch"
      [[ "$R_BATCH" == "$batch" && "$R_COUNT" == "$count" && "$R_NEXT" == "$((batch + 1))" ]] \
        || die 5 "CLI result mismatch for batch $batch (applied=$R_BATCH count=$R_COUNT next=$R_NEXT, expected count $count)"
      if ((batch + 1 == TOTAL)); then
        [[ "$R_STATUS" == "applied" ]] || die 5 "The last batch ended with status $R_STATUS, not applied"
      else
        [[ "$R_STATUS" == "applying" || "$R_STATUS" == "ready" ]] || die 5 "Unexpected plan status after batch $batch: $R_STATUS"
      fi
      OP="$R_OP"
      break
    fi
    log "Batch $batch attempt $attempt failed (exit $rc)"
    log_cli_error "$APPLY_ERR_FILE"
    sync_status
    if ((ST_NEXT > batch)); then
      log "Batch $batch is already applied in the database (an earlier response was lost); continuing."
      OP="recovered"
      break
    fi
    ((ST_NEXT == batch)) || die 5 "The database next batch ($ST_NEXT) is behind this batch ($batch)"
    if ((STOP)); then log "Stopped after a failed batch $batch (resumable)."; exit 75; fi
    if ((attempt <= RETRIES)) && grep -Eqi "$TRANSIENT" "$APPLY_ERR_FILE"; then
      log "Transient error; retrying the same confirmed batch in $((attempt * 10))s"
      sleep $((attempt * 10))
      continue
    fi
    die 1 "Batch $batch failed and is not retryable. The plan status is $ST_STATUS. See the log: $LOG_FILE"
  done

  APPLIED_NOW=$((APPLIED_NOW + 1))
  batch=$((batch + 1))
  write_state "$batch" "$OP"
  log "Batch $((batch - 1))/$((TOTAL - 1)) applied: $count buildings, operation $OP, $(($(date +%s) - batch_started))s"
  if ((batch % VERIFY_EVERY == 0 && batch < TOTAL)); then verify_published "$batch"; fi
  if ((PAUSE_MS > 0)); then sleep "$(awk -v ms="$PAUSE_MS" 'BEGIN{printf "%.3f", ms/1000}')"; fi
done

sync_status
[[ "$ST_STATUS" == "applied" && "$ST_NEXT" == "$TOTAL" ]] || die 5 "After the last batch the plan status is $ST_STATUS (next $ST_NEXT), expected applied/$TOTAL"
verify_published "$TOTAL"
log "DONE. Plan $PLAN_ID applied: $CAND buildings in $TOTAL batches ($APPLIED_NOW in this run, $(($(date +%s) - STARTED))s)."
