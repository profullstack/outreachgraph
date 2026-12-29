#!/usr/bin/env sh
# The `check` job of .github/workflows/ci.yml, for a machine instead of GitHub Actions.
#
#   gh-local-gate -- scripts/ci-local.sh
#
# GitHub will not start workflows for this org (billing lock, 2026-12), so a pull
# request's checks are red without anything having been tested. This runs the same
# steps here and gh-local-gate posts the result on the head commit.
#
# Needs bun and docker (a throwaway Postgres 17 on 127.0.0.1:$CI_PG_PORT, default 55440).
# The `image` job (docker build + boot) is not part of this script.
set -eu
cd "$(dirname "$0")/.."

name="og-ci-pg-$$"
port="${CI_PG_PORT:-55440}"
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=ci -p "127.0.0.1:${port}:5432" postgres:17-alpine >/dev/null
cleanup() {
  docker stop "$name" >/dev/null 2>&1 || true
  rm -f ./ci.db ./ci.db-shm ./ci.db-wal
}
trap cleanup EXIT
trap 'exit 130' INT TERM

tries=0
until docker exec "$name" pg_isready -U postgres >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -gt 30 ]; then
    echo "ci-local: Postgres did not become ready" >&2
    exit 1
  fi
  sleep 2
done
pg="postgres://postgres:ci@127.0.0.1:${port}/postgres"

step() { printf '\n== %s\n' "$1"; }

step "Install"
bun install --frozen-lockfile
step "Format"
bun run format:check
step "Typecheck"
bun run typecheck
step "Test"
TEST_DATABASE_URL="$pg" bun test
step "Build the PWA"
bun run --filter '@outreachgraph/web' build
step "Migrations apply cleanly (Postgres)"
DATABASE_URL="$pg" bun run db:migrate
DATABASE_URL="$pg" bun run db:status
step "Migrations apply cleanly (SQLite)"
DATABASE_URL="file:./ci.db" bun run db:migrate
DATABASE_URL="file:./ci.db" bun run db:status

printf '\nci-local: all checks passed\n'
