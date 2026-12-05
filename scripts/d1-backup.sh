#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/abh-d1-backup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
install -d -m 700 "$work/gpg"
export WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$work/wrangler.log"

fail() { printf '%s\n' "$1" >&2; exit 1; }

backup_phrase=${D1_BACKUP_PASSPHRASE:-}
backup_token=${D1_BACKUP_GITHUB_TOKEN:-}
cf_token=${CLOUDFLARE_API_TOKEN:-}
unset D1_BACKUP_PASSPHRASE D1_BACKUP_GITHUB_TOKEN CLOUDFLARE_API_TOKEN GH_TOKEN GITHUB_TOKEN
[[ ${#backup_phrase} -ge 32 && "$backup_phrase" != *$'\n'* && "$backup_phrase" != *$'\r'* ]] || fail 'A backup passphrase of at least 32 characters is required.'

quiet() {
  local stage=$1
  shift
  "$@" >"$work/command.log" 2>&1 || fail "$stage failed. Command output suppressed to protect backup data."
}

wrangler() { node "$root/node_modules/wrangler/bin/wrangler.js" "$@"; }

crypt() {
  printf '%s\n' "$backup_phrase" | gpg --no-options --homedir "$work/gpg" --batch --no-tty \
    --pinentry-mode loopback --no-symkey-cache --passphrase-fd 0 "$@"
}

seal() {
  local directory=$1 output=$2
  quiet 'Packing the SQL and metadata' tar -czf "$work/plain.tar.gz" -C "$directory" -- database.sql manifest.json
  quiet 'Encryption' crypt --cipher-algo AES256 --compress-algo none --s2k-mode 3 --s2k-digest-algo SHA512 \
    --output "$output" --symmetric "$work/plain.tar.gz"
  rm -- "$work/plain.tar.gz"
}

rehearse() {
  local archive=$1
  quiet 'Decryption and integrity verification' crypt --output "$work/recovery.tar.gz" --decrypt "$archive"
  for entry in database.sql manifest.json; do
    tar -xOzf "$work/recovery.tar.gz" -- "$entry" >"$work/$entry" 2>"$work/command.log" || fail 'Backup package is incomplete.'
  done
  local hash bytes
  hash=$(sha256sum <"$work/database.sql")
  bytes=$(wc -c <"$work/database.sql")
  quiet 'SQL checksum and manifest' node --input-type=module - "$work/manifest.json" "${hash%% *}" "$bytes" <<'JS'
import { readFileSync } from 'node:fs';
const [file, hash, bytes] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(file));
if (manifest.version !== 1 || !/^[\da-f]+(?:-[\da-f]+){3}$/i.test(manifest.bookmark) ||
    manifest.sqlSha256 !== hash || manifest.sqlBytes !== Number(bytes) || Number(bytes) < 1) process.exit(1);
JS

  node --input-type=module - >"$work/recovery.json" <<'JS'
import { randomUUID } from 'node:crypto';
console.log(JSON.stringify({ name: 'abh-isolated-d1-recovery', compatibility_date: '2026-11-29',
  d1_databases: [{ binding: 'RESTORE', database_name: 'abh-isolated-d1-recovery', database_id: randomUUID() }] }));
JS
  local args=(RESTORE --local --persist-to "$work/recovery-state" --config "$work/recovery.json")
  quiet 'Import into a fresh local D1' wrangler d1 execute "${args[@]}" --file "$work/database.sql" --json
  wrangler d1 execute "${args[@]}" --json --command \
    "PRAGMA quick_check; PRAGMA foreign_key_check; SELECT count(*) AS present FROM sqlite_schema WHERE type = 'table' AND name IN ('d1_migrations','organizations','clients','deals','leads','tasks','automation_events','agent_runs'); SELECT (SELECT count(*) FROM organizations) AS organizations, (SELECT count(*) FROM d1_migrations) AS migrations;" \
    >"$work/checks.json" 2>"$work/command.log" || fail 'Recovery integrity queries failed.'
  quiet 'SQLite integrity, foreign keys and required schema' node --input-type=module - "$work/checks.json" <<'JS'
import { readFileSync } from 'node:fs';
const checks = JSON.parse(readFileSync(process.argv[2]));
if (checks.length !== 4 || checks.some((check) => check.success !== true) ||
    Object.values(checks[0].results[0] ?? {})[0] !== 'ok' || checks[1].results.length !== 0 ||
    checks[2].results[0]?.present !== 8 || !(checks[3].results[0]?.organizations > 0) ||
    !(checks[3].results[0]?.migrations >= 4)) process.exit(1);
JS
  printf '%s\n' 'Verified encrypted archive, SQL checksum, isolated Workerd D1 import, integrity and foreign keys.'
}

github() { GH_TOKEN="$backup_token" GH_HOST=github.com gh "$@"; }

require_private_repository() {
  local visibility
  visibility=$(github api "repos/$D1_BACKUP_REPOSITORY" --jq '.visibility' 2>"$work/command.log") || fail 'Private backup repository is unavailable to the storage token.'
  [[ "$visibility" == private ]] || fail 'Backup destination must be a private repository.'
}

production() {
  [[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_REF:-}" == refs/heads/main ]] || fail 'Run production backup from the protected Actions workflow on main.'
  [[ "${D1_BACKUP_REPOSITORY:-}" =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$ && "${D1_BACKUP_REPOSITORY,,}" != "${GITHUB_REPOSITORY,,}" ]] || fail 'Set a separate private backup repository.'
  [[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ && -n "$backup_token" && -n "$cf_token" ]] || fail 'Required backup credentials or run metadata are missing.'
  [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[a-fA-F0-9]{32}$ ]] || fail 'Check the production Cloudflare account ID.'
  require_private_repository
  local tag="d1-backup-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" release_id
  # Verify write access before starting the export. An incomplete attempt stays a draft.
  release_id=$(github api --method POST "repos/$D1_BACKUP_REPOSITORY/releases" -f tag_name="$tag" -f name="$tag" \
    -F draft=true --jq '.id' 2>"$work/command.log") || fail 'Unable to create a private draft release. Check the storage token.'
  [[ "$release_id" =~ ^[0-9]+$ ]] || fail 'GitHub did not return a draft release ID.'

  local config="$work/production.json"
  quiet 'Production D1 configuration' node --input-type=module - "$root/wrangler.jsonc" "$config" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const id = process.env.D1_DATABASE_ID, name = process.env.D1_DATABASE_NAME;
if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id ?? '') || !/^[a-z\d_-]{1,64}$/i.test(name ?? '')) process.exit(1);
const source = JSON.parse(readFileSync(process.argv[2]));
const database = source.d1_databases.find((row) => row.binding === 'DB');
if (!database) process.exit(1);
writeFileSync(process.argv[3], JSON.stringify({ name: source.name, compatibility_date: source.compatibility_date,
  d1_databases: [{ binding: database.binding, database_name: name, database_id: id }] }));
JS
  local bookmark_at started finished hash bytes
  bookmark_at=$(date -u +%FT%TZ)
  CLOUDFLARE_API_TOKEN="$cf_token" wrangler d1 time-travel info DB --json --config "$config" \
    >"$work/bookmark.json" 2>"$work/command.log" || fail 'Time Travel bookmark lookup failed.'
  local bookmark
  bookmark=$(node -e 'const {bookmark} = JSON.parse(require("node:fs").readFileSync(process.argv[1])); if (typeof bookmark !== "string" || !/^[\da-f]+(?:-[\da-f]+){3}$/i.test(bookmark)) process.exit(1); process.stdout.write(bookmark);' \
    "$work/bookmark.json" 2>"$work/command.log") || fail 'Invalid Time Travel bookmark response.'
  printf 'Time Travel bookmark `%s`\n\nBookmark requested at %s. SQL backup and recovery verification are pending.\n' \
    "$bookmark" "$bookmark_at" >"$work/release-notes.md"
  quiet 'Saving the pre-export bookmark in the private draft' github api --method PATCH \
    "repos/$D1_BACKUP_REPOSITORY/releases/$release_id" -F body=@"$work/release-notes.md"

  install -d -m 700 "$work/export"
  started=$(date -u +%FT%TZ)
  # Wrangler writes a signed export URL to its output. Keep that output in the temporary directory.
  CLOUDFLARE_API_TOKEN="$cf_token" quiet 'Full production D1 export' wrangler d1 export DB --remote \
    --skip-confirmation --config "$config" --output "$work/export/database.sql"
  finished=$(date -u +%FT%TZ)
  [[ -s "$work/export/database.sql" ]] || fail 'Cloudflare returned an empty SQL export.'
  hash=$(sha256sum <"$work/export/database.sql")
  bytes=$(wc -c <"$work/export/database.sql")
  node --input-type=module - "$bookmark" "$bookmark_at" "$started" "$finished" "${hash%% *}" "$bytes" >"$work/export/manifest.json" <<'JS'
const [bookmark, bookmarkRequestedAtUtc, exportStartedAtUtc, exportFinishedAtUtc, sqlSha256, sqlBytes] = process.argv.slice(2);
console.log(JSON.stringify({ version: 1, databaseId: process.env.D1_DATABASE_ID, bookmark, bookmarkRequestedAtUtc,
  exportStartedAtUtc, exportFinishedAtUtc, workflowCommit: process.env.GITHUB_SHA, sqlSha256, sqlBytes: Number(sqlBytes) }));
JS
  local name=production-d1.tar.gz.gpg
  seal "$work/export" "$work/$name"
  rm -- "$work/export/database.sql" "$work/export/manifest.json" "$work/bookmark.json"

  require_private_repository
  local asset_id
  asset_id=$(github api --method POST "https://uploads.github.com/repos/$D1_BACKUP_REPOSITORY/releases/$release_id/assets?name=$name" \
    -H 'Content-Type: application/octet-stream' --input "$work/$name" --jq '.id' 2>"$work/command.log") || fail 'Encrypted private upload failed.'
  [[ "$asset_id" =~ ^[0-9]+$ ]] || fail 'GitHub did not return a backup asset ID.'
  github api "repos/$D1_BACKUP_REPOSITORY/releases/assets/$asset_id" -H 'Accept: application/octet-stream' \
    >"$work/download.gpg" 2>"$work/command.log" || fail 'Private download failed.'
  cmp -s "$work/$name" "$work/download.gpg" || fail 'Downloaded encrypted bytes differ from the uploaded file.'
  rehearse "$work/download.gpg"
  require_private_repository
  printf 'Time Travel bookmark `%s`\n\nBookmark requested at %s. SQL export window %s to %s.\n\nVerified by importing the downloaded encrypted backup into an isolated Workerd D1.\n' \
    "$bookmark" "$bookmark_at" "$started" "$finished" >"$work/release-notes.md"
  quiet 'Saving the verified bookmark in the private draft' github api --method PATCH \
    "repos/$D1_BACKUP_REPOSITORY/releases/$release_id" -F body=@"$work/release-notes.md"
  printf '%s\n' 'Private encrypted backup and the isolated recovery check are complete.'
  printf 'Verified private draft release `%s`.\n' "$tag" >>"$GITHUB_STEP_SUMMARY"
}

case "${1:-}" in
  production) production ;;
  seal) [[ $# == 3 && ! -e "$3" ]] || fail 'Usage: seal <directory> <new encrypted file>'; seal "$2" "$3" ;;
  verify) [[ $# == 2 ]] || fail 'Usage: verify <encrypted file>'; rehearse "$2" ;;
  *) fail 'Choose production, seal, or verify.' ;;
esac
