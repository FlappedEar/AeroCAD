#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# What the operator runs from a prepared package (`remote … ship --prepare`). Each step can be repeated:
#   install --verify    check the files of the package
#   install --apply     the guarded update of the application
#   install --https     HTTPS in front of the page (docs/web/https.md)
#   install --backups   the scheduled backups and restore drills (docs/web/automated-backup.md)
#   install --all       all of them in this order. The first failure ends it
set -eu
cd "$(dirname "$0")"
root=${AEROCAD_ROOT:-/srv/apps/aerocad-staging}

verify() { sha256sum --quiet -c SHA256SUMS && echo "The files of the package are unchanged"; }
value() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

release() { sudo python3 -I ./aerocad_release.py "$@"; }

apply() {
    commit=$(value manifest.json commit)
    if [ "$(value "$root/state.json" current)" != "$commit" ]; then
        release update . --previous "$(value receipt.json previous)"
    elif ! release check "$commit"; then
        # The state names the new version before that one starts, so a cut-off update looks installed.
        echo "Finishing the installation of $commit"
        release deploy-staging .
        release check "$commit"
    fi
}

# Root runs its own checked copy: nobody else may change these files between the check and their use.
rooted() {
    sudo sh -euc '
        copy=$(mktemp -d /root/aerocad-install.XXXXXXXX)
        trap "rm -rf \"$copy\"" EXIT
        cp -R https backup aerocad_release.py SHA256SUMS "$copy"
        chown -R 0:0 "$copy"
        chmod -R go-w "$copy"
        cd "$copy"
        grep -E " (https/|backup/|aerocad_release.py$)" SHA256SUMS | sha256sum --quiet -c -
        '"$1"
}

https() { rooted 'python3 -I ./https/aerocad_https.py install'; }

backups() {
    rooted '
        # A timer without a usable target would only fail every day.
        mkdir check
        cp aerocad_release.py backup/automated_backup.py check
        python3 -I -S -B -c "if True:
            import sys
            sys.path.insert(0, \"check\")
            import automated_backup as tool
            try:
                tool.configured(tool.Staging(tool.ROOT))
            except (tool.Problem, OSError, ValueError, LookupError) as e:
                sys.exit(f\"No timer was installed: {e}. See docs/web/automated-backup.md\")"
        systemd-analyze verify ./backup/aerocad-backup@backup.service ./backup/*.timer
        python3 -I -S -B ./backup/install.py install
        echo "The first backup and the first restore drill. This takes minutes"
        for job in backup restore-check; do
            systemctl start "aerocad-backup@$job.service" ||
                { journalctl -u "aerocad-backup@$job.service" -n 20 -o cat --no-pager; exit 1; }
        done
        python3 -I -S -B /usr/local/lib/aerocad-backup/automated_backup.py status
        systemctl list-timers "aerocad-*" --no-pager'
}

verify
case "$*" in
    --verify) ;;
    --apply) apply ;;
    --https) https ;;
    --backups) backups ;;
    --all)
        apply
        https
        backups
        ;;
    *)
        sed -n "s/^#   //p" "$(basename "$0")" >&2
        exit 2
        ;;
esac
