#!/usr/bin/env bash
# Read-only experiment environment audit. Does not stop containers or modify services.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
echo "=== EXPERIMENT ENVIRONMENT AUDIT ==="
echo "timestamp: $(date --iso-8601=seconds)"
echo "workspace: $ROOT"
echo
echo "=== OS / kernel ==="
cat /etc/os-release 2>/dev/null || true
uname -a
echo
echo "=== CPU / RAM ==="
nproc 2>/dev/null || true
lscpu 2>/dev/null | sed -n '1,20p' || true
free -h 2>/dev/null || true
echo
echo "=== Disk ==="
df -h "$ROOT"
df -i "$ROOT"
echo
echo "=== Node / npm ==="
node --version 2>/dev/null || true
npm --version 2>/dev/null || true
echo
echo "=== Docker ==="
docker version 2>/dev/null || true
docker info 2>/dev/null | sed -n '1,80p' || true
echo
echo "=== Redis image availability ==="
docker image inspect 'redis@sha256:7b1753b4c5ad8458906c272a8132b8c15f5557b000379eb115fb239706a384b7' --format '{{.Id}} {{.RepoDigests}}' 2>/dev/null || echo "PINNED IMAGE NOT PRESENT"
echo
echo "=== Active containers (read-only listing) ==="
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}' 2>/dev/null || true
echo
 echo "=== Workspace package diagnostics ==="
 echo "Project root: $ROOT"
 echo "Entrypoint: $ROOT/bin/experiment-commands.mjs"
 if [ -f "$ROOT/package.json" ] && [ -f "$ROOT/bin/experiment-commands.mjs" ]; then
   echo "Required package files: PRESENT"
 else
   echo "Required package files: MISSING"
 fi
 echo
 echo "=== Summary ==="
 echo "Environment audit is informational/read-only. Test suite and experiment gates are run separately by run-all."
 exit 0
