#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The solver service of AeroCAD Web: runs one prepared OpenFOAM case after another.
# It sees only the job folder, has no network and starts nothing but `Allrun` of a case.
# docs/web/solver.md describes the files; every file has one writer.
#
#   queue/<number>.<project>.<run>    written by the app, removed here
#   <project>/<run>/aerocad.cancelled  written by the app: the user wants to stop
#   <project>/<run>/solver.json        written here: what happened to the run
#   solver.json                        written here every few seconds: the service is alive
#   claim.lock                         locked here while a run is taken and solved, and by the release
#                                      tool while it replaces this service: never both
set -uo pipefail
jobs=${AEROCAD_JOBS:-/jobs}
bashrc=${AEROCAD_OPENFOAM_BASHRC:-/usr/lib/openfoam/openfoam2506/etc/bashrc}
min_free=${AEROCAD_MIN_FREE:-5368709120}
max_seconds=${AEROCAD_MAX_SECONDS:-43200}
max_processes=${AEROCAD_MAX_PROCESSES:-4}
alive_every=5

put() { # <file> <text>, all or nothing
  printf '%s\n' "$2" > "$1.new" && mv -f "$1.new" "$1"
}
# What became of a run has to last before anything else happens, also through a power cut. Tried
# until it is on the disk; fails only when the service is to stop.
record() { # <folder> <text>
  local file=$1/solver.json said=''
  until { printf '%s\n' "$2" > "$file.new" && sync "$file.new" && mv -fT "$file.new" "$file" && sync "$1"; } 2> /dev/null; do
    [ -n "$said" ] || say "$(basename "$1"): cannot write solver.json, trying again"
    said=1
    [ -n "$stopping" ] && return 1
    alive 2> /dev/null
    nap 1
  done
}
say() { echo "$(date -u +%FT%TZ) $*"; }
free() { df --output=avail -B1 "$jobs" | tail -1; }

if [ "${1:-}" = health ]; then
  [ $(($(date +%s) - $(stat -c %Y "$jobs/solver.json"))) -lt 30 ]
  exit
fi

exec 9> "$jobs/solver.lock"
flock -w 3 9 || { echo "Another solver works on this folder" >&2; exit 1; }
version=$(set +u; . "$bashrc" > /dev/null 2>&1; echo "${WM_PROJECT_VERSION:-}") # OpenFOAM reads unset variables
[ -n "$version" ] || { echo "No OpenFOAM at $bashrc" >&2; exit 1; }

current='' pid='' stopping='' last_alive=0
alive() {
  [ $((SECONDS - last_alive)) -lt $alive_every ] && [ "$last_alive" -gt 0 ] && return
  put "$jobs/solver.json" "{\"openfoam\":\"$version\",\"run\":\"$current\"}" && last_alive=$((SECONDS + 1))
}
# In the background, so that a signal is handled at once; without the lock, or it would outlive this script.
nap() { sleep "$1" 8<&- 9>&- & wait $!; }
trap 'stopping=1' TERM INT

# The final word on a run. Only `finished` means that there are results.
report() { # <folder> <state> <reason>
  local ended disk
  ended=$(date +%s)
  disk=$(du -sb "$1" 2> /dev/null | cut -f1)
  record "$1" "{\"state\":\"$2\",\"reason\":\"$3\",\"openfoam\":\"$version\",\"processes\":${processes:-0},\
\"started\":${started:-null},\"ended\":$ended,\"peakMemoryBytes\":${peak:-0},\"diskBytes\":${disk:-0}}" || return
  say "$(basename "$1"): $2${3:+, $3}"
}

# Everything the run started, also what mpirun put into process groups of its own.
end_session() {
  pkill -TERM -s "$pid"
  for _ in {1..20}; do pgrep -s "$pid" > /dev/null || return 0; sleep 0.5; done
  pkill -KILL -s "$pid"
  while pgrep -s "$pid" > /dev/null; do sleep 0.1; done
}

memory() { awk '/^(anon|shmem) /{s+=$2} END{print s+0}' /sys/fs/cgroup/memory.stat 2> /dev/null || echo 0; }

solve() { # <folder>
  local folder=$1 why='' state='' used code
  started=$(date +%s) peak=0
  processes=$(sed -n 's/^numberOfSubdomains *\([0-9]*\);.*/\1/p' "$folder/system/decomposeParDict" 2> /dev/null)
  processes=${processes:-1}
  if [ -e "$folder/aerocad.cancelled" ]; then report "$folder" cancelled ''; return; fi
  if [ "$processes" -gt "$max_processes" ]; then
    report "$folder" failed "The run wants $processes processes, $max_processes are allowed"; return
  fi
  if [ "$(free)" -lt "$min_free" ]; then report "$folder" failed "Not enough free space on the server"; return; fi
  # From here on the run is never started again. Without this on the disk it must not start at all.
  record "$folder" "{\"state\":\"running\",\"openfoam\":\"$version\",\"processes\":$processes,\"started\":$started}" || return
  rm -f "$entry"
  say "$(basename "$folder"): started with $processes processes"
  # The same command as the desktop's local engine. The kernel ends it before this script when memory runs out.
  setsid /bin/bash -c "echo 500 > /proc/self/oom_score_adj; cd '$folder' && . '$bashrc' && exec ./Allrun" \
    > "$folder/log.aerocad" 2>&1 8<&- 9>&- < /dev/null &
  pid=$!
  while kill -0 "$pid" 2> /dev/null; do
    alive
    used=$(memory); [ "$used" -gt "$peak" ] && peak=$used
    if [ -n "$stopping" ]; then state=interrupted why="The solver was stopped"
    elif [ -e "$folder/aerocad.cancelled" ]; then state=cancelled
    elif [ "$(free)" -lt $((min_free / 2)) ]; then state=failed why="The server ran out of free space"
    elif [ $(($(date +%s) - started)) -gt "$max_seconds" ]; then state=failed why="The run took longer than allowed"
    fi
    if [ -n "$state" ]; then end_session; break; fi
    nap 1
  done
  wait "$pid"; code=$?
  end_session # nothing of this run outlives it
  if [ -n "$state" ]; then report "$folder" "$state" "$why"
  elif [ "$code" = 0 ] && [ "$(head -1 "$folder/aerocad.status" 2> /dev/null)" = finished ]; then
    report "$folder" finished ''
  else report "$folder" failed "OpenFOAM ended with code $code"
  fi
}

mkdir -p "$jobs/queue"
rm -f "$jobs"/*.new "$jobs"/*/*/solver.json.new
# A run that was going on when the service ended, however it ended, is over. It is never taken up
# again by itself: the user decides.
for file in "$jobs"/*/*/solver.json; do
  grep -q '"state":"running"' "$file" 2> /dev/null || continue
  started=$(sed -n 's/.*"started":\([0-9]*\).*/\1/p' "$file")
  processes=$(sed -n 's/.*"processes":\([0-9]*\).*/\1/p' "$file")
  report "$(dirname "$file")" interrupted "The solver restarted while this run was going on"
done
[ -e "$jobs/claim.lock" ] || : > "$jobs/claim.lock"
exec 8< "$jobs/claim.lock"
say "OpenFOAM $version, waiting for runs in $jobs"

while [ -z "$stopping" ]; do
  alive
  entry=$(find "$jobs/queue" -maxdepth 1 -type f -name '*.*.*' | sort | head -1)
  if [ -z "$entry" ] || ! flock -n 8; then nap 1; continue; fi
  name=$(basename "$entry")
  if [[ $name =~ ^[0-9]{20}\.([a-z0-9]{20})\.([A-Za-z0-9_-]{1,120})$ ]]; then
    folder="$jobs/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    # A run with a report was started before: at most once, whatever happened in between.
    if [ -x "$folder/Allrun" ] && [ ! -e "$folder/solver.json" ]; then
      current=${BASH_REMATCH[2]} last_alive=0
      solve "$folder"
      current='' pid='' last_alive=0
      # Nothing about it is on the disk, so nothing was started: it stays in the queue.
      if [ ! -e "$folder/solver.json" ]; then flock -u 8; continue; fi
    fi
  else say "Ignored: $name"
  fi
  rm -f "$entry"
  flock -u 8
done
say "Stopped"
