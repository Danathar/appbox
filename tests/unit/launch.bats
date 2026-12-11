#!/usr/bin/env bats
# Unit tests for scripts/appbox-launch (/usr/libexec/appbox/launch in the
# image) and scripts/appbox-make-launchers (/usr/libexec/appbox/make-launchers).
#
# Nothing here touches the real system. apt-get, apt-cache, dpkg-query, dpkg,
# sudo, pgrep and gdbus are stubs that record their calls in $CALLS; the app
# itself is a stub that records that it started and with which arguments.
#
# Fake "running app" model, as in helpers.bash: the pgrep stub prints the pid
# of the shell running the tests for each app in $STUB_RUNNING, so the
# script's mount-namespace check sees it as running in this box; apps in
# $STUB_RUNNING_ELSEWHERE get a pid with no /proc entry (another box).

# Under kcov (.github/workflows/coverage-gate.yml) the bats shell itself runs
# with xtrace on. This file does not load helpers.bash, which turns that off,
# and with it on the trace of bats' own internals made kcov drop the scripts'
# lines: appbox-launch showed 45 of 79 lines run and appbox-make-launchers was
# missing from the report. Only the scripts need tracing; they run in a child
# bash that kcov traces through BASH_ENV. Outside kcov this does nothing.
set +x

@test "guarded app lists agree across updater and launcher scripts" {
  list() { sed -n 's/^guarded_apps="\(.*\)"$/\1/p' "$1"; }
  root="${BATS_TEST_DIRNAME}/../.."
  expected="$(list "${root}/host/appbox-update")"
  [ -n "${expected}" ]
  [ "$(list "${root}/scripts/appbox-launch")" = "${expected}" ]
  [ "$(list "${root}/scripts/appbox-make-launchers")" = "${expected}" ]
}

setup() {
  SRC="$(cd "${BATS_TEST_DIRNAME}/../.." && pwd)"
  SANDBOX="$(cd "$BATS_TEST_TMPDIR" && pwd -P)/sandbox"
  STUBS="$SANDBOX/stubs"
  STATE="$SANDBOX/state"
  CALLS="$SANDBOX/calls.log"
  CACHE="$SANDBOX/cache"
  mkdir -p "$STUBS" "$STATE/installed" "$STATE/candidate" "$CACHE/partial" "$SANDBOX/home"
  : >"$CALLS"
  export HOME="$SANDBOX/home" STUB_CALLS="$CALLS" STUB_STATE="$STATE" \
    APPBOX_LAUNCH_CACHE="$CACHE" APPBOX_LAUNCH_LOCK_WAIT=1 \
    STUB_APP_PID=$$ STUB_RUNNING="" STUB_RUNNING_ELSEWHERE="" STUB_SIM_EXTRA="" \
    STUB_INSTALL_EXIT=0 STUB_AUDIT=""
  unset XDG_STATE_HOME
  LAUNCH="$SRC/scripts/appbox-launch"
  LOG="$HOME/.local/state/appbox/launch.log"

  echo 7.0.0 >"$STATE/installed/signal-desktop"
  echo 1.0.0 >"$STATE/installed/claude-desktop"

  cat >"$STUBS/app" <<'S'
#!/usr/bin/env bash
echo "app-started $*" >>"$STUB_CALLS"
S
  cat >"$STUBS/pgrep" <<'S'
#!/usr/bin/env bash
echo "pgrep $*" >>"$STUB_CALLS"
pattern="${*: -1}"
found=1
for name in ${pattern//|/ }; do
  case " $STUB_RUNNING " in *" $name "*) echo "$STUB_APP_PID"; found=0 ;; esac
  case " $STUB_RUNNING_ELSEWHERE " in *" $name "*) echo 2147483646; found=0 ;; esac
done
exit "$found"
S
  cat >"$STUBS/dpkg-query" <<'S'
#!/usr/bin/env bash
echo "dpkg-query $*" >>"$STUB_CALLS"
pkg="${*: -1}"
[ -f "$STUB_STATE/installed/$pkg" ] || exit 1
printf '%s' "$(cat "$STUB_STATE/installed/$pkg")"
S
  cat >"$STUBS/apt-cache" <<'S'
#!/usr/bin/env bash
echo "apt-cache $*" >>"$STUB_CALLS"
[ "${STUB_APT_CACHE_EXIT:-0}" = 0 ] || exit "$STUB_APT_CACHE_EXIT"
pkg="${*: -1}"
inst="(none)"
[ -f "$STUB_STATE/installed/$pkg" ] && inst=$(cat "$STUB_STATE/installed/$pkg")
cand="$inst"
[ -f "$STUB_STATE/candidate/$pkg" ] && cand=$(cat "$STUB_STATE/candidate/$pkg")
printf '%s:\n  Installed: %s\n  Candidate: %s\n' "$pkg" "$inst" "$cand"
S
  # apt-get -s ...: prints what an install would change (the app, plus
  # $STUB_SIM_EXTRA). Otherwise an install from the cache: $STUB_INSTALL_EXIT
  # fakes a failure, and a success installs the candidate.
  cat >"$STUBS/apt-get" <<'S'
#!/usr/bin/env bash
echo "apt-get $*" >>"$STUB_CALLS"
pkg="${*: -1}"
case " $* " in
  *" -s "*)
    [ "${STUB_SIM_EXIT:-0}" = 0 ] || exit "$STUB_SIM_EXIT"
    for p in $STUB_SIM_EXTRA; do echo "Inst $p [1] (2 Ubuntu)"; done
    echo "Inst $pkg [old] (new vendor)"
    ;;
  *)
    [ "$STUB_INSTALL_EXIT" = 0 ] || exit "$STUB_INSTALL_EXIT"
    cat "$STUB_STATE/candidate/$pkg" >"$STUB_STATE/installed/$pkg"
    ;;
esac
S
  cat >"$STUBS/dpkg" <<'S'
#!/usr/bin/env bash
echo "dpkg $*" >>"$STUB_CALLS"
[ "$1" = --audit ] && printf '%s' "$STUB_AUDIT"
[ "$1" = --configure ] && exit "${STUB_CONFIGURE_EXIT:-0}"
# --compare-versions A le B, by sort -V (enough for these versions).
if [ "$1" = --compare-versions ]; then
  [ "$3" = le ] || exit 2
  [ "$(printf '%s\n%s\n' "$2" "$4" | sort -V | head -n1)" = "$2" ]
  exit
fi
exit 0
S
  cat >"$STUBS/sudo" <<'S'
#!/usr/bin/env bash
echo "sudo $*" >>"$STUB_CALLS"
[ "$1" = -n ] && shift
exec "$@"
S
  cat >"$STUBS/gdbus" <<'S'
#!/usr/bin/env bash
echo "gdbus $*" >>"$STUB_CALLS"
S
  chmod +x "$STUBS"/*
  export PATH="$STUBS:$PATH"
}

calls() { cat "$CALLS"; }
line_of() { grep -n -- "$1" "$CALLS" | head -n 1 | cut -d: -f1; }

# pending PKG VERSION: VERSION is the candidate and its .deb is downloaded.
pending() {
  echo "$2" >"$STATE/candidate/$1"
  : >"$CACHE/${1}_${2}_amd64.deb"
}

launch() { run "$LAUNCH" "$@"; }

# --- the app always starts ----------------------------------------------------

@test "with nothing to install the app starts with its arguments" {
  launch signal-desktop -- app sgnl://link --flag
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"app-started sgnl://link --flag"* ]]
  [[ "$(calls)" != *"apt-get"* ]]
}

@test "without a command it refuses and starts nothing" {
  launch signal-desktop --
  [ "$status" -eq 2 ]
  [[ "$output" == *"usage: launch PACKAGE -- COMMAND"* ]]
  launch
  [ "$status" -eq 2 ]
}

@test "a package that is not installed just starts the command" {
  rm -f "$STATE/installed/signal-desktop"
  launch signal-desktop -- app
  [[ "$(calls)" == *"app-started"* ]]
  [[ "$(calls)" != *"apt-get"* ]]
}

@test "a failing apt-cache still starts the app" {
  pending signal-desktop 7.1.0
  export STUB_APT_CACHE_EXIT=100
  launch signal-desktop -- app
  [[ "$(calls)" == *"app-started"* ]]
  [[ "$(calls)" != *"sudo"* ]]
}

@test "a launch waits beyond the lock timeout until the installation releases it" {
  pending signal-desktop 7.1.0
  mkdir -p "$HOME/.local/state/appbox"
  # Held as host/appbox-update holds it around its apt runs in the box.
  exec 8>>"$HOME/.local/state/appbox/launch.lock"
  flock 8
  (sleep 2; echo "lock-released" >>"$CALLS"; flock -u 8) &
  local holder=$!
  launch signal-desktop -- app 8>&-
  wait "$holder"
  [[ "$(calls)" == *"Finishing an update Signal opens when it is done."* ]]
  [ "$(line_of 'lock-released')" -lt "$(line_of 'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get')" ]
  [ "$(line_of 'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get')" -lt "$(line_of 'app-started')" ]
  grep -q "an update has held the lock a long time" "$LOG"
}

@test "a free lock starts the update without a waiting notice" {
  pending signal-desktop 7.1.0
  launch signal-desktop -- app
  [[ "$(calls)" != *"Finishing an update"* ]]
}

@test "an unreadable state directory does not stop the app" {
  pending signal-desktop 7.1.0
  : >"$HOME/.local" # a file where the directory should be
  launch signal-desktop -- app
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"app-started"* ]]
}

# --- installing a downloaded update -------------------------------------------

@test "a downloaded update is installed from the cache, then the app starts" {
  pending signal-desktop 7.1.0
  launch signal-desktop -- app %U
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -y -q -o Dir::Cache::archives=$CACHE -o DPkg::Lock::Timeout=20 --no-download install --only-upgrade signal-desktop"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
  [ "$(line_of 'no-download install')" -lt "$(line_of app-started)" ]
  [[ "$(calls)" == *"app-started %U"* ]]
  grep -q "installing 7.1.0 over 7.0.0" "$LOG"
  grep -q "installed 7.1.0" "$LOG"
}

@test "the installed download is removed from the cache" {
  pending signal-desktop 7.1.0
  launch signal-desktop -- app
  [ -z "$(ls "$CACHE"/*.deb 2> /dev/null)" ]
}

@test "after an install, installed dependencies go and the other app's pending download stays" {
  pending signal-desktop 7.1.0
  : >"$CACHE/claude-desktop_1.1.0_amd64.deb"
  : >"$CACHE/libfoo_1%3a2.0_amd64.deb"
  echo 1:2.0 >"$STATE/installed/libfoo"
  launch signal-desktop -- app
  [ ! -e "$CACHE/signal-desktop_7.1.0_amd64.deb" ]
  [ ! -e "$CACHE/libfoo_1%3a2.0_amd64.deb" ]
  [ -e "$CACHE/claude-desktop_1.1.0_amd64.deb" ]
}

@test "an older download that a newer one overtook is removed after the install" {
  pending signal-desktop 7.2.0
  : >"$CACHE/signal-desktop_7.1.0_amd64.deb"
  launch signal-desktop -- app
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.2.0 ]
  [ ! -e "$CACHE/signal-desktop_7.1.0_amd64.deb" ]
  [ ! -e "$CACHE/signal-desktop_7.2.0_amd64.deb" ]
}

@test "the install shows a notification that names appbox's launcher" {
  pending claude-desktop 1.1.0
  launch claude-desktop -- app
  [[ "$(calls)" == *"gdbus call --session --dest org.freedesktop.Notifications"*"Installing the Claude update Claude 1.1.0 opens in a few seconds."*"{'desktop-entry': <'appbox'>}"* ]]
}

@test "an update that is not downloaded yet is not installed" {
  echo 7.1.0 >"$STATE/candidate/signal-desktop"
  launch signal-desktop -- app
  [[ "$(calls)" == *"app-started"* ]]
  [[ "$(calls)" != *"sudo"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
}

@test "an older download than the candidate is not installed" {
  pending signal-desktop 7.1.0
  echo 7.2.0 >"$STATE/candidate/signal-desktop"
  launch signal-desktop -- app
  [[ "$(calls)" != *"sudo"* ]]
  [[ "$(calls)" != *"Installing"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  [[ "$(calls)" == *"app-started"* ]]
}

@test "a candidate with an epoch matches apt's file name for it" {
  pending signal-desktop "1%3a7.1.0"
  echo "1:7.1.0" >"$STATE/candidate/signal-desktop"
  launch signal-desktop -- app
  [ "$(cat "$STATE/installed/signal-desktop")" = "1:7.1.0" ]
}

@test "a failed install still starts the installed version" {
  pending signal-desktop 7.1.0
  export STUB_INSTALL_EXIT=100
  launch signal-desktop -- app
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"app-started"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  grep -q "install of 7.1.0 failed; starting 7.0.0" "$LOG"
  # The download stays for the next try.
  [ -e "$CACHE/signal-desktop_7.1.0_amd64.deb" ]
}

@test "a failed simulation starts the installed version" {
  pending signal-desktop 7.1.0
  export STUB_SIM_EXIT=100
  launch signal-desktop -- app
  [[ "$(calls)" == *"app-started"* ]]
  [[ "$(calls)" != *"no-download"* ]]
}

@test "an interrupted earlier install is finished first" {
  pending signal-desktop 7.1.0
  export STUB_AUDIT="The following packages are only half configured"
  launch signal-desktop -- app
  [ "$(line_of 'dpkg --configure -a')" -lt "$(line_of 'no-download install')" ]
  [[ "$(calls)" == *"app-started"* ]]
}

@test "an interrupted install that cannot be finished is logged and the app still starts" {
  pending signal-desktop 7.1.0
  export STUB_AUDIT="The following packages are only half configured" STUB_CONFIGURE_EXIT=1
  launch signal-desktop -- app
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"dpkg --configure -a"* ]]
  grep -q "could not finish it; the weekly rebuild replaces the box" "$LOG"
  [[ "$(calls)" == *"app-started"* ]]
}

@test "an interrupted install is left alone while the other app runs" {
  pending signal-desktop 7.1.0
  export STUB_AUDIT="The following packages are only half configured" STUB_RUNNING="claude-desktop"
  launch signal-desktop -- app
  [[ "$(calls)" != *"--configure"* ]]
  [[ "$(calls)" != *"sudo"* ]]
  grep -q "dpkg has an interrupted install to finish, but claude-desktop is running; starting 7.0.0" "$LOG"
  [[ "$(calls)" == *"app-started"* ]]
}

# --- never under a running app ------------------------------------------------

@test "an app that is already running is not updated, only started again" {
  pending signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  launch signal-desktop -- app
  [[ "$(calls)" != *"sudo"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  [[ "$(calls)" == *"app-started"* ]]
}

@test "the same app running in another box does not block the update" {
  pending signal-desktop 7.1.0
  export STUB_RUNNING_ELSEWHERE="signal-desktop"
  launch signal-desktop -- app
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
}

@test "an update that changes shared packages waits while the other app runs" {
  pending claude-desktop 1.1.0
  export STUB_SIM_EXTRA="libnss3 libgtk-3-0" STUB_RUNNING="signal-desktop"
  launch claude-desktop -- app
  [[ "$(calls)" != *"no-download"* ]]
  [ "$(cat "$STATE/installed/claude-desktop")" = 1.0.0 ]
  grep -q "1.1.0 also changes libnss3 libgtk-3-0 while signal-desktop is running" "$LOG"
  [[ "$(calls)" == *"app-started"* ]]
}

@test "an update that changes shared packages installs when the other app is closed" {
  pending claude-desktop 1.1.0
  export STUB_SIM_EXTRA="libnss3"
  launch claude-desktop -- app
  [ "$(cat "$STATE/installed/claude-desktop")" = 1.1.0 ]
  grep -q "installing 1.1.0 over 1.0.0 (with libnss3)" "$LOG"
}

@test "an update of only the app itself installs while the other app runs" {
  pending claude-desktop 1.1.0
  export STUB_RUNNING="signal-desktop"
  launch claude-desktop -- app
  [ "$(cat "$STATE/installed/claude-desktop")" = 1.1.0 ]
}

# --- make-launchers -----------------------------------------------------------

make_launchers_setup() {
  VENDOR="$SANDBOX/vendor"
  OUT="$SANDBOX/out"
  FAKE_LAUNCH="$SANDBOX/launch"
  mkdir -p "$VENDOR"
  printf '#!/bin/sh\n' >"$FAKE_LAUNCH"
  chmod +x "$FAKE_LAUNCH"
  cat >"$VENDOR/com.anthropic.Claude.desktop" <<'D'
[Desktop Entry]
Name=Claude
Exec=claude-desktop %U
Icon=claude-desktop
Actions=NewChat;

[Desktop Action NewChat]
Name=New Chat
Exec=claude-desktop "claude://claude.ai/new?surface=chat"
D
  cat >"$VENDOR/signal-desktop.desktop" <<'D'
[Desktop Entry]
Name=Signal
Exec=/opt/Signal/signal-desktop %U
D
  cat >"$STUBS/dpkg" <<S
#!/usr/bin/env bash
echo "dpkg \$*" >>"\$STUB_CALLS"
case "\$2" in
  claude-desktop) printf '/usr/bin/claude-desktop\n$VENDOR/com.anthropic.Claude.desktop\n$VENDOR/sub/other.desktop\n' ;;
  signal-desktop) [ -n "\${STUB_NO_SIGNAL:-}" ] && exit 1; printf '$VENDOR/signal-desktop.desktop\n' ;;
esac
S
  export APPBOX_VENDOR_DIR="$VENDOR" APPBOX_LAUNCHER_DIR="$OUT" APPBOX_LAUNCH="$FAKE_LAUNCH"
}

make_launchers() { run "$SRC/scripts/appbox-make-launchers"; }

@test "make-launchers routes every Exec line through launch, keeping the rest" {
  make_launchers_setup
  make_launchers
  [ "$status" -eq 0 ]
  grep -Fxq "Exec=$FAKE_LAUNCH claude-desktop -- claude-desktop %U" "$OUT/com.anthropic.Claude.desktop"
  grep -Fxq "Exec=$FAKE_LAUNCH claude-desktop -- claude-desktop \"claude://claude.ai/new?surface=chat\"" "$OUT/com.anthropic.Claude.desktop"
  grep -Fxq "Exec=$FAKE_LAUNCH signal-desktop -- /opt/Signal/signal-desktop %U" "$OUT/signal-desktop.desktop"
  grep -Fxq "Icon=claude-desktop" "$OUT/com.anthropic.Claude.desktop"
  grep -Fxq "[Desktop Action NewChat]" "$OUT/com.anthropic.Claude.desktop"
  [ "$(grep -c '^Exec=' "$OUT/com.anthropic.Claude.desktop")" -eq 2 ]
}

@test "make-launchers keeps the vendor file names, so exported launchers keep theirs" {
  make_launchers_setup
  make_launchers
  [ "$(ls "$OUT")" = "$(printf 'com.anthropic.Claude.desktop\nsignal-desktop.desktop')" ]
}

@test "make-launchers ignores files outside the vendor directory itself" {
  make_launchers_setup
  make_launchers
  [ ! -e "$OUT/other.desktop" ]
}

@test "without launch, make-launchers writes plain copies so the apps still start" {
  make_launchers_setup
  rm -f "$FAKE_LAUNCH"
  make_launchers
  [ "$status" -eq 0 ]
  [ "$(cat "$VENDOR/signal-desktop.desktop")" = "$(cat "$OUT/signal-desktop.desktop")" ]
}

@test "an app that is not installed gets no launcher" {
  make_launchers_setup
  export STUB_NO_SIGNAL=1
  make_launchers
  [ "$status" -eq 0 ]
  [ ! -e "$OUT/signal-desktop.desktop" ]
  [ -e "$OUT/com.anthropic.Claude.desktop" ]
}

@test "make-launchers exits 0 when it cannot write" {
  make_launchers_setup
  : >"$OUT" # a file where the directory should be
  make_launchers
  [ "$status" -eq 0 ]
}

@test "make-launchers rewrites an existing launcher in place, leaving no temp files" {
  make_launchers_setup
  make_launchers
  make_launchers
  local files=("$OUT"/*)
  [ "${#files[@]}" -eq 2 ]
  [ "$(grep -c "$FAKE_LAUNCH" "$OUT/signal-desktop.desktop")" -eq 1 ]
}

# --- claude-desktop-sync runs make-launchers ------------------------------------

@test "the init hook runs make-launchers on every start and still exits 0" {
  grep -q '^make_launchers=/usr/libexec/appbox/make-launchers$' "$SRC/scripts/claude-desktop-sync"
  [ "$(grep -c '^ *write_launchers$' "$SRC/scripts/claude-desktop-sync")" -eq 2 ]
  [ "$(tail -n 1 "$SRC/scripts/claude-desktop-sync")" = "exit 0" ]
}
