#!/usr/bin/env bash
# Checks the contents of a freshly built appbox image. Runs inside a
# throwaway container of that image, started by tests/e2e/run.sh with this
# repo mounted read-only at /src. Prints PASS or FAIL per check and exits 1 if
# any check failed.
#
# It changes the throwaway container in two ways: it refreshes the apt lists
# (the image ships without them), and at the very end it runs the init hook,
# which installs claude-desktop the way a new box's first start does. Neither
# reaches the published image: this container is never committed or pushed.
set -uo pipefail

src="${SRC:-/src}"
failures=0

pass() { printf 'PASS: %s\n' "$*"; }
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  failures=$((failures + 1))
}
check() {
  local what="$1"
  shift
  if "$@"; then pass "${what}"; else fail "${what}"; fi
}

installed() {
  grep -q 'ok installed' < <(dpkg-query -W -f '${Status}' "$1" 2> /dev/null)
}
not_installed() { ! installed "$1"; }

# key_fingerprint FILE: the primary key fingerprint of every key in an armored
# or binary key file, one per line, so a file with an extra key does not match
# a single pinned fingerprint.
key_fingerprint() {
  gpg --show-keys --with-colons "$1" 2> /dev/null |
    awk -F: '/^pub:/ { primary = 1; next } primary && /^fpr:/ { print $10; primary = 0 }'
}

# Pinned in scripts/appbox.sh (fetch_key). Checked against it below so a key
# rotation there cannot leave this test checking the old key.
claude_fpr=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
signal_fpr=DBA36B5181D0C816F630E889D980A17457F6FB06

echo "== Base"
want_version="$(sed -n 's/^ARG UBUNTU_VERSION=//p' "${src}/ContainerFiles/appbox")"
# shellcheck source=/dev/null
. /etc/os-release
is_pinned_ubuntu() { [ "${ID}" = ubuntu ] && [ "${VERSION_ID}" = "${want_version}" ]; }
check "${ID} ${VERSION_ID} is Ubuntu ${want_version}, the UBUNTU_VERSION in ContainerFiles/appbox" is_pinned_ubuntu

echo "== Signal"
check "signal-desktop is installed" installed signal-desktop
check "Signal's apt source is present" test -s /etc/apt/sources.list.d/signal-desktop.sources
check "Signal's apt source trusts only Signal's keyring" \
  grep -qx 'Signed-By: /usr/share/keyrings/signal-desktop-keyring.gpg' /etc/apt/sources.list.d/signal-desktop.sources
check "Signal's keyring is present" test -s /usr/share/keyrings/signal-desktop-keyring.gpg
check "the test's Signal fingerprint is the one scripts/appbox.sh pins" \
  grep -q "${signal_fpr}" "${src}/scripts/appbox.sh"
check "Signal's keyring holds key ${signal_fpr}" \
  [ "$(key_fingerprint /usr/share/keyrings/signal-desktop-keyring.gpg)" = "${signal_fpr}" ]

echo "== Claude Desktop (repo only, never the package)"
check "claude-desktop is NOT installed (the image is public)" not_installed claude-desktop
claude_list=/etc/apt/sources.list.d/claude-desktop.list
claude_key=/usr/share/keyrings/claude-desktop-archive-keyring.asc
check "Anthropic's apt source is present" test -s "${claude_list}"
check "Anthropic's apt source points at downloads.claude.ai and is signed-by its keyring" \
  grep -Eq "^deb \[[^]]*signed-by=${claude_key}[^]]*\] https://downloads\.claude\.ai/claude-desktop/apt/stable stable main$" "${claude_list}"
check "Anthropic's key is present" test -s "${claude_key}"
check "the test's Anthropic fingerprint is the one scripts/appbox.sh pins" \
  grep -q "${claude_fpr}" "${src}/scripts/appbox.sh"
check "Anthropic's key file holds key ${claude_fpr}" \
  [ "$(key_fingerprint "${claude_key}")" = "${claude_fpr}" ]

echo "== claude-desktop-sync (the init hook in distrobox.ini)"
sync=/usr/libexec/appbox/claude-desktop-sync
check "${sync} exists and is executable" test -x "${sync}"
check "${sync} is scripts/claude-desktop-sync from this checkout" cmp -s "${sync}" "${src}/scripts/claude-desktop-sync"
check "distrobox.ini runs ${sync} as its init hook" grep -qx "init_hooks=${sync}" "${src}/distrobox.ini"

echo "== Update on launch"
launch=/usr/libexec/appbox/launch
make_launchers=/usr/libexec/appbox/make-launchers
check "${launch} exists and is executable" test -x "${launch}"
check "${launch} is scripts/appbox-launch from this checkout" cmp -s "${launch}" "${src}/scripts/appbox-launch"
check "${make_launchers} exists and is executable" test -x "${make_launchers}"
check "${make_launchers} is scripts/appbox-make-launchers from this checkout" \
  cmp -s "${make_launchers}" "${src}/scripts/appbox-make-launchers"
check "the download directory for launch exists, with apt's partial/" test -d /var/cache/appbox/archives/partial
# The base image's docker-clean hook empties apt's own archive directory; the
# launcher's downloads must live somewhere it does not touch.
not_cleaned() { ! grep -rqs '/var/cache/appbox' /etc/apt/apt.conf.d/; }
check "no apt hook cleans /var/cache/appbox" not_cleaned
launched_ok() {
  local out
  out="$("${launch}" no-such-package -- echo started 2> /dev/null)"
  [ "${out}" = started ]
}
check "launch starts its command when there is nothing to install" launched_ok

echo "== Opening links"
# The target is not in this container: distrobox provides it when a box starts.
check "/usr/local/bin/xdg-open is a link to /usr/bin/distrobox-host-exec" \
  [ "$(readlink /usr/local/bin/xdg-open)" = /usr/bin/distrobox-host-exec ]

echo "== packages/appbox.packages"
mapfile -t extra < <(grep -Ev '^[[:space:]]*(#|$)' "${src}/packages/appbox.packages")
if [ "${#extra[@]}" -eq 0 ]; then
  pass "no extra packages are listed, nothing to check"
fi
for pkg in "${extra[@]}"; do
  check "${pkg} (from packages/appbox.packages) is installed" installed "${pkg}"
done

echo "== Build leftovers"
check "/tmp/appbox was removed" [ ! -e /tmp/appbox ]

echo "== Box-start install of Claude Desktop"
# scripts/appbox.sh pre-installs claude-desktop's dependencies so the init
# hook installs one package, not ~200. Ask apt (simulate only) what an install
# would add now.
apt_ok=0
if apt-get -qq -o Acquire::Retries=3 update; then
  apt_ok=1
  mapfile -t would_install < <(apt-get install -s claude-desktop 2> /dev/null | awk '/^Inst / { print $2 }')
  check "Anthropic's repo offers claude-desktop" [ "${#would_install[@]}" -gt 0 ]
  only_claude() { [ "${#would_install[@]}" -eq 1 ] && [ "${would_install[0]}" = claude-desktop ]; }
  check "installing claude-desktop adds only claude-desktop (would install: ${would_install[*]:-nothing})" only_claude
else
  fail "apt-get update failed inside the image (network, or a broken apt source)"
fi

echo "== Running claude-desktop-sync"
# Runs the init hook itself, last, because it installs claude-desktop and
# every check above needs it absent. distrobox-init runs with errexit, so the
# hook must exit 0 even when the install fails, and it must never upgrade an
# installed claude-desktop (AGENTS.md, hard rules). A fake apt-get first on
# PATH stands in for a broken network and records any call.
if [ "${apt_ok}" = 1 ]; then
  fakebin="$(mktemp -d)"
  hook_out="$(mktemp)"
  apt_called="${fakebin}/apt-get-called"
  printf '#!/bin/sh\n: > %s\nexit 100\n' "${apt_called}" > "${fakebin}/apt-get"
  chmod +x "${fakebin}/apt-get"

  # run_hook [PATH-prefix]: runs the hook, output to $hook_out, status to $hook_status.
  run_hook() {
    hook_status=0
    PATH="${1:+$1:}${PATH}" "${sync}" > "${hook_out}" 2>&1 || hook_status=$?
  }
  hook_exited_0() { [ "${hook_status}" -eq 0 ]; }

  run_hook "${fakebin}"
  check "the hook exits 0 when the install fails (exit ${hook_status})" hook_exited_0
  check "the hook warns that a failed install is retried on next box start" \
    grep -q 'WARNING: claude-desktop install failed; it will be retried' "${hook_out}"
  check "a failed install leaves claude-desktop uninstalled" not_installed claude-desktop

  rm -f "${apt_called}"
  run_hook
  check "the hook exits 0 on a new box (exit ${hook_status})" hook_exited_0
  check "the hook installs claude-desktop on a new box" installed claude-desktop
  if ! hook_exited_0 || not_installed claude-desktop; then cat "${hook_out}" >&2; fi

  if installed claude-desktop; then
    run_hook "${fakebin}"
    check "with claude-desktop installed the hook exits 0 (exit ${hook_status})" hook_exited_0
    check "with claude-desktop installed the hook never calls apt-get (install only, never upgrade)" \
      [ ! -e "${apt_called}" ]

    # The hook also writes the launchers distrobox.ini exports, every start.
    for desktop in signal-desktop.desktop com.anthropic.Claude.desktop; do
      written="/usr/local/share/applications/${desktop}"
      check "the hook wrote ${written}" test -s "${written}"
      all_exec_launch() {
        grep -q '^Exec=' "$1" && ! grep -qv "^Exec=${launch} [a-z-]* -- " < <(grep '^Exec=' "$1")
      }
      check "every Exec line of ${written} goes through ${launch}" all_exec_launch "${written}"
      same_exec_count() {
        [ "$(grep -c '^Exec=' "$1")" = "$(grep -c '^Exec=' "/usr/share/applications/${desktop}")" ]
      }
      check "${written} keeps every Exec line of the vendor's file" same_exec_count "${written}"
    done
    check "Signal's launcher runs launch for signal-desktop" \
      grep -q "^Exec=${launch} signal-desktop -- " /usr/local/share/applications/signal-desktop.desktop
    check "Claude's launcher runs launch for claude-desktop" \
      grep -q "^Exec=${launch} claude-desktop -- " /usr/local/share/applications/com.anthropic.Claude.desktop

    # host/appbox-update and launch find an open app with `pgrep -x PACKAGE`.
    # If a vendor renamed its program, or started it from a wrapper script, an
    # open app would look closed and be upgraded or rebuilt under its user.
    # The kernel names a process after the file it was started from, cut to 15
    # characters.
    is_elf() { [ "$(head -c 4 "$1" | tail -c 3)" = ELF ]; }
    runs_as() {
      local pkg="$1" programs program path
      [ "${#pkg}" -le 15 ] || return 1
      programs="$(dpkg -L "${pkg}" | grep -E '^/usr/share/applications/[^/]+\.desktop$' |
        xargs -r sed -n 's/^Exec="\{0,1\}\([^" ]*\).*/\1/p' | sort -u)"
      [ -n "${programs}" ] || return 1
      for program in ${programs}; do
        path="$(command -v "${program}")" || return 1
        # A link's own name, and the name an app that restarts itself gets.
        [ "$(basename "${path}")" = "${pkg}" ] || return 1
        path="$(readlink -f "${path}")"
        [ "$(basename "${path}")" = "${pkg}" ] && is_elf "${path}" || return 1
      done
    }
    guarded_apps="$(sed -n 's/^guarded_apps="\(.*\)"$/\1/p' "${src}/host/appbox-update")"
    check "host/appbox-update guards some apps" [ -n "${guarded_apps}" ]
    for app in ${guarded_apps}; do
      check "${app} runs as a process named ${app}, so an open one is noticed" runs_as "${app}"
    done

    # distrobox assemble exports exactly these paths right after the box's
    # first start, so each must exist once the hook has run.
    exported_apps="$(sed -n 's/^exported_apps=//p' "${src}/distrobox.ini")"
    check "distrobox.ini exports some apps" [ -n "${exported_apps}" ]
    for exported in ${exported_apps}; do
      check "distrobox.ini exports ${exported}, which exists after the hook" test -s "${exported}"
      check "the exported ${exported} starts its app through ${launch}" \
        grep -q "^Exec=${launch} [a-z-]* -- " "${exported}"
    done
  else
    fail "cannot check the already-installed case: the hook did not install claude-desktop"
  fi
else
  fail "claude-desktop-sync was not run: apt-get update failed above"
fi

echo
if [ "${failures}" -ne 0 ]; then
  echo "${failures} check(s) failed" >&2
  exit 1
fi
echo "All image checks passed."
