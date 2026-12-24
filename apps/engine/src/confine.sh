#!/bin/sh
# Package code runs under a uid of its own, with no network, no other process in sight and no file
# but Bun, the system's libraries and its own read-only code.
#
# The engine runs as root for this alone. Nothing falls back to a weaker confinement: when the
# kernel refuses any part, this ends and the package does not run.
#
#   confine.sh open <code> <bun> <kind>
#       for a test on a machine that refuses it: no confinement at all
#   confine.sh confined <code> <bun> <kind> <uid> <bytes> <place to hide>...
#       itself inside `unshare --mount --net --ipc --uts --propagation private`
set -eu
how=$1 code=$2 bun=$3 kind=$4
shift 4

# The engine is spoken to on 3 and 4, so what the package prints goes to its log.
exec 3<&0 4>&1 </dev/null 1>&2

start() {
  # A smaller reservation than Bun's own, or the limit on memory would leave it without its JIT.
  exec "$@" --no-install --no-env-file inside.ts "$kind"
}

if [ "$how" = open ]; then
  cd "$code"
  start env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/ TZ=UTC \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "$bun"
fi

uid=$1 bytes=$2
shift 2
box=/sandbox
mount -n --bind "$code" "$box"
mount -n --bind "$bun" "$box/bun"
mount -n -o remount,bind,ro,nosuid,nodev "$box/bun"
mount -n -o remount,bind,ro,nosuid,nodev "$box"
# Outermost first, so a place inside another is simply gone with it.
for place in "$@"; do
  if [ -d "$place" ]; then
    mount -n -t tmpfs -o nosuid,nodev,size=16m,mode=755 tmpfs "$place"
  fi
done
mount -n -t proc -o nosuid,nodev,noexec,hidepid=invisible proc /proc
cd "$box"
start nice -n 5 \
  prlimit --data="$bytes" --nproc=32 --nofile=256 --fsize=16777216 --core=0 \
  setpriv --reuid="$uid" --regid="$uid" --clear-groups --no-new-privs \
  --inh-caps=-all --bounding-set=-all \
  env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/ TZ=UTC \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 BUN_JSC_jitMemoryReservationSize=67108864 "$box/bun"
