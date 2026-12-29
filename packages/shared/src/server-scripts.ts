import securityBody from "./security-updates.sh" with { type: "text" };
import type { SecurityMode } from "./server-access.ts";

/**
 * Nearzero's own scripts for a server: the security updates' (spec 46) and the restart's (46.7).
 * They are here, and not with the control plane, because the runner carries its own copy: a
 * server that only lets Nearzero manage apps refuses scripts sent to it and runs these (65.4).
 * Imported as "@nearzero/shared/server-scripts", by the control plane and the runner only.
 */

/** The start of every step script (bash). */
export const STEP_PRELUDE = `set -eEuo pipefail
exec </dev/null
umask 022
export LC_ALL=C LANG=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
trap 'nz_rc=$?; printf "::nz-failed::%s::%s\\n" "$nz_rc" "$BASH_COMMAND" >&2; exit "$nz_rc"' ERR
nz_doing() { printf '::nz-doing::%s\\n' "$*"; }
nz_note() { printf '::nz-note::%s\\n' "$*"; }
nz_skip() { printf '::nz-skip::%s\\n' "$*"; }
nz_has() { command -v "$1" >/dev/null 2>&1; }
nz_sha256() { sha256sum "$1" | cut -d " " -f 1; }
nz_fetch() { curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 900 -o "$2" "$1"; }
nz_verify() {
  local got
  got=$(nz_sha256 "$1")
  if [ "$got" != "$2" ]; then
    echo "The download $1 has checksum $got, not the pinned $2, so it was not installed." >&2
    return 1
  fi
}
nz_lock_held() {
  local inode
  [ -e "$1" ] && [ -r "\${NZ_PROC_LOCKS:-/proc/locks}" ] || return 1
  inode=$(ls -di "$1" 2>/dev/null | awk '{print $1}')
  [ -n "$inode" ] || return 1
  awk -v inode="$inode" '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9a-f]+:[0-9a-f]+:[0-9]+$/) { n = split($i, part, ":"); if (part[n] == inode) found = 1 } } END { exit !found }' "\${NZ_PROC_LOCKS:-/proc/locks}"
}
nz_pkg_busy() {
  local lock procs
  for lock in \${NZ_PKG_LOCKS:-/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/rpm/.rpm.lock /lib/apk/db/lock}; do
    nz_lock_held "$lock" && return 0
  done
  procs=$(ps -e -o comm= 2>/dev/null || true)
  printf '%s\\n' "$procs" | grep -Ex '(apt|apt-get|aptitude|dpkg|dnf|dnf5|yum|rpm|zypper|pacman|apk)' >/dev/null
}
nz_kernel_modules_gone() {
  local running
  running=$(uname -r 2>/dev/null)
  [ -n "$running" ] && [ ! -d "\${NZ_ROOT:-}/usr/lib/modules/$running" ] && [ ! -d "\${NZ_ROOT:-}/lib/modules/$running" ] && [ -n "$(ls -A "\${NZ_ROOT:-}/usr/lib/modules" 2>/dev/null || true)" ]
}
nz_pkg() {
  local attempt=1 waited=0 rc
  while nz_pkg_busy && [ "$waited" -lt 300 ]; do
    if [ "$waited" -eq 0 ]; then nz_note "Another package job is running (a fresh server often runs its automatic updates first); waiting up to 5 minutes for it to finish."; fi
    sleep 5
    waited=$((waited + 5))
  done
  while :; do
    "$@" >/dev/null && return 0
    rc=$?
    if [ "$attempt" -ge 3 ]; then return "$rc"; fi
    nz_note "$1 $2 failed (attempt $attempt/3); retrying in 10s..."
    sleep 10
    attempt=$((attempt + 1))
  done
}
`;

// ---- Security updates

/** Package lists older than this are refreshed by the daily check. */
export const LISTS_AGE_DAILY = 12 * 3_600;

/** The script as root runs it: setup's prelude, the mode, then the body. */
export function securityScript(mode: SecurityMode, listsMaxAgeSeconds = LISTS_AGE_DAILY): string {
  return `${STEP_PRELUDE}nz_mode=${mode}\nnz_lists_max_age=${Math.round(listsMaxAgeSeconds)}\n${securityBody}`;
}

/**
 * The script for the runner, which runs it as the setup user (root on the Nearzero host): it runs
 * itself again as root, through `sudo -n` when it isn't. The script is held in a single-quoted
 * variable, which every shell reads the same way (a here-document inside $(…) trips older bash
 * on the ")" of a case pattern).
 */
export function securityRunnerScript(
  mode: SecurityMode,
  listsMaxAgeSeconds = LISTS_AGE_DAILY,
): string {
  const inner = securityScript(mode, listsMaxAgeSeconds).replaceAll("'", "'\\''");
  return [
    `nz_body='${inner}'`,
    'if [ "$(id -u)" = 0 ]; then exec bash -c "$nz_body"; fi',
    'if ! command -v sudo >/dev/null 2>&1; then echo "::nz-sudo::missing"; exit 3; fi',
    'exec sudo -n -- bash -c "$nz_body"',
    "",
  ].join("\n");
}

// ---- Restarting the server

/** A POSIX script, run as root: by itself, or through `sudo -n` (as securityRunnerScript does). */
function asRoot(body: string): string {
  return [
    `nz_body='${body.replaceAll("'", "'\\''")}'`,
    'if [ "$(id -u)" = 0 ]; then exec sh -c "$nz_body"; fi',
    'if ! command -v sudo >/dev/null 2>&1; then echo "::nz-sudo::missing"; exit 3; fi',
    'exec sudo -n -- sh -c "$nz_body"',
    "",
  ].join("\n");
}

const INIT = [
  "nz_init=none",
  "if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then nz_init=systemd",
  "elif [ -d /run/openrc ] && command -v rc-update >/dev/null 2>&1; then nz_init=openrc; fi",
].join("\n");

/** Which boot this is: the kernel's, and process 1's start (a container keeps its host's kernel). */
const BOOT =
  "echo \"::nz::boot $(cat /proc/sys/kernel/random/boot_id)-$(sed 's/^.*) //' /proc/1/stat | cut -d' ' -f20)\"";

/** Everything that has to be true before the server is asked: it changes only what starts at boot. */
const PREPARE = `${INIT}
if [ "$nz_init" = none ]; then echo "::nz::refused no-init"; exit 4; fi
nz_at_boot() {
  if [ "$nz_init" = openrc ]; then rc-update show default 2>/dev/null | grep -qw "$1"; return; fi
  case "$(systemctl is-enabled "$1" 2>/dev/null)" in
    enabled|static|indirect|generated|alias) return 0 ;;
  esac
  return 1
}
nz_set_at_boot() {
  if [ "$nz_init" = openrc ]; then rc-update add "$1" default >/dev/null 2>&1; return; fi
  systemctl enable "$1" >/dev/null 2>&1
}
nz_there() {
  if [ "$nz_init" = openrc ]; then [ -e "/etc/init.d/$1" ]; return; fi
  systemctl cat "$1" >/dev/null 2>&1
}
for nz_unit in docker nearzero-runner; do
  nz_there "$nz_unit" || continue
  nz_at_boot "$nz_unit" || nz_set_at_boot "$nz_unit" || true
  nz_at_boot "$nz_unit" || { echo "::nz::refused $nz_unit"; exit 5; }
done
${BOOT}`;

/**
 * Asks for the restart: a few seconds from now where systemd can time it, so this script's answer
 * arrives, else right away after answering. Nothing is left in the background: on the Nearzero
 * host this runs in a helper container, and what outlives its script is ended with it.
 */
const RESTART = `${INIT}
if [ "$nz_init" = systemd ]; then
  if systemd-run --on-active=3 --timer-property=AccuracySec=500ms systemctl reboot -i >/dev/null 2>&1; then
    echo "::nz::restarting"; exit 0
  fi
  echo "::nz::restarting"
  systemctl --no-block reboot -i
else
  echo "::nz::restarting"
  reboot
fi`;

export const restartScripts = {
  prepare: asRoot(PREPARE),
  restart: asRoot(RESTART),
  boot: asRoot(BOOT),
};
