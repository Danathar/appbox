#!/usr/bin/env bats
# Unit tests for host/appbox-update. See helpers.bash for the sandbox: every
# external command is a stub, and the script runs from a scratch copy of the
# repo, so nothing here touches a real box, image or checkout.

load helpers

setup() { setup_sandbox; }

# has_line TEXT: some line of $output is exactly TEXT.
has_line() { grep -Fxq -- "$1" <<<"$output"; }

# has_config KEY VALUE: --show-config printed "KEY:" padded to 16 columns, then VALUE.
has_config() {
  local line
  line=$(printf '%-16s%s' "$1:" "$2")
  has_line "$line" || {
    echo "missing config line: '$line'" >&2
    echo "$output" >&2
    return 1
  }
}

# A run that rebuilt the box exits 0.
assert_rebuild_exit() {
  [ "$status" -eq 0 ]
}

assert_no_rebuild() {
  [[ "$(calls)" != *"podman pull"* ]]
  [[ "$(calls)" != *"distrobox assemble"* ]]
}

# --- per-machine settings (hosts/<hostname>.env) ----------------------------

@test "no hosts/<hostname>.env: --show-config reports the defaults" {
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "host" "testbox"
  has_config "host settings" "none (defaults)"
  has_config "checkout" "$REPO @ aaaaaaa"
  has_config "self-update" "on"
  has_config "ini" "$REPO/distrobox.ini"
  has_config "box" "apps"
  has_config "image" "ghcr.io/danathar/appbox:latest"
  has_config "max age (days)" "7"
  has_config "guarded apps" "claude-desktop signal-desktop"
  has_config "public key" "$REPO/cosign.pub"
  has_config "cosign" "$STUBS/cosign"
  has_config "state" "$HOME/.local/state/appbox"
}

@test "the settings file is picked by the short hostname" {
  export STUB_HOSTNAME=laptop
  host_env "APPBOX_MAX_AGE_DAYS=3"
  run_update --show-config
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"hostname -s"* ]]
  has_config "host" "laptop"
  has_config "host settings" "$REPO/hosts/laptop.env"
  has_config "max age (days)" "3"
}

@test "another machine's settings file is not read" {
  printf 'APPBOX_MAX_AGE_DAYS=3\n' >"$REPO/hosts/otherhost.env"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "host settings" "none (defaults)"
  has_config "max age (days)" "7"
}

@test "all three known keys are read from the settings file" {
  printf '[apps]\nimage=ghcr.io/danathar/appbox:20260101\n' >"$REPO/hosts/testbox.ini"
  host_env "APPBOX_MAX_AGE_DAYS=10" "APPBOX_INI=hosts/testbox.ini" "APPBOX_SELF_UPDATE=0"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "max age (days)" "10"
  has_config "ini" "$REPO/hosts/testbox.ini"
  has_config "image" "ghcr.io/danathar/appbox:20260101"
  has_config "self-update" "off"
}

@test "comments and blank lines are skipped without a warning" {
  host_env "# a comment" "" "APPBOX_MAX_AGE_DAYS=5" "#APPBOX_MAX_AGE_DAYS=9"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "max age (days)" "5"
  [[ "$output" != *"Ignoring"* ]]
}

@test "an unknown key is ignored with a warning naming the key and the file" {
  host_env "APPBOX_COLOR=blue" "APPBOX_MAX_AGE_DAYS=4"
  run_update --show-config
  [ "$status" -eq 0 ]
  [[ "$output" == *"Ignoring unknown setting 'APPBOX_COLOR' in $REPO/hosts/testbox.env"* ]]
  has_config "max age (days)" "4"
}

@test "a variable already in the environment wins over the settings file" {
  host_env "APPBOX_MAX_AGE_DAYS=4"
  export APPBOX_MAX_AGE_DAYS=12
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "max age (days)" "12"
}

@test "the last line is read even without a trailing newline" {
  printf 'APPBOX_SELF_UPDATE=1\nAPPBOX_MAX_AGE_DAYS=6' >"$REPO/hosts/testbox.env"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "max age (days)" "6"
}

@test "the settings file is never executed: command substitution stays literal text" {
  host_env "APPBOX_INI=\$(touch $SANDBOX/pwned)"
  run_update --show-config
  [ "$status" -eq 1 ]
  [ ! -e "$SANDBOX/pwned" ]
  [[ "$output" == *"distrobox ini not found: $REPO/\$(touch $SANDBOX/pwned)"* ]]
}

@test "the settings file is never executed: shell lines are unknown keys" {
  host_env "touch $SANDBOX/pwned" "export APPBOX_MAX_AGE_DAYS=2" "APPBOX_MAX_AGE_DAYS=3;touch $SANDBOX/pwned"
  run_update --show-config
  [ ! -e "$SANDBOX/pwned" ]
  [[ "$output" == *"Ignoring unknown setting 'touch $SANDBOX/pwned'"* ]]
  [[ "$output" == *"Ignoring unknown setting 'export APPBOX_MAX_AGE_DAYS'"* ]]
  # The whole value is taken as text, so it is rejected as not a number.
  [ "$status" -eq 1 ]
  [[ "$output" == *"APPBOX_MAX_AGE_DAYS must be a whole number, got '3;touch $SANDBOX/pwned'"* ]]
}

@test "a non-numeric APPBOX_MAX_AGE_DAYS stops the run before anything else" {
  host_env "APPBOX_MAX_AGE_DAYS=7d"
  run_update
  [ "$status" -eq 1 ]
  [[ "$output" == *"APPBOX_MAX_AGE_DAYS must be a whole number, got '7d'"* ]]
  [[ "$(calls)" != *"podman"* ]]
  [[ "$(calls)" != *"distrobox"* ]]
}

@test "an empty APPBOX_MAX_AGE_DAYS falls back to the default of 7" {
  host_env "APPBOX_MAX_AGE_DAYS="
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "max age (days)" "7"
}

@test "an absolute APPBOX_INI is used as is" {
  printf '[otherbox]\nimage=example.test/other:latest\n' >"$SANDBOX/other.ini"
  export APPBOX_INI="$SANDBOX/other.ini"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "ini" "$SANDBOX/other.ini"
  has_config "box" "otherbox"
  has_config "image" "example.test/other:latest"
}

@test "a missing ini exits 1 and points at the setting" {
  host_env "APPBOX_INI=hosts/nope.ini"
  run_update
  [ "$status" -eq 1 ]
  [[ "$output" == *"distrobox ini not found: $REPO/hosts/nope.ini (check APPBOX_INI in $REPO/hosts/testbox.env)"* ]]
  [[ "$(calls)" != *"podman"* ]]
}

# --- --show-config ----------------------------------------------------------

@test "--show-config never pulls the checkout or touches the box" {
  run_update --show-config
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"pull --ff-only"* ]]
  [[ "$(calls)" != *"podman"* ]]
  [[ "$(calls)" != *"distrobox"* ]]
  [[ "$(calls)" != *"notify-send"* ]]
  [ ! -e "$(state_dir)" ]
}

@test "--show-config honours APPBOX_PUBKEY and XDG_STATE_HOME" {
  export APPBOX_PUBKEY=/etc/appbox/cosign.pub XDG_STATE_HOME="$SANDBOX/xdg-state"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "public key" "/etc/appbox/cosign.pub"
  has_config "state" "$SANDBOX/xdg-state/appbox"
}

@test "--show-config falls back to Homebrew's cosign when none is on PATH" {
  rm "$STUBS/cosign"
  run_update --show-config
  [ "$status" -eq 0 ]
  has_config "cosign" "/home/linuxbrew/.linuxbrew/bin/cosign"
}

# --- self-update of the checkout --------------------------------------------

@test "self-update fast-forwards with no prompt and a 60 second limit" {
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"timeout 60 git -C $REPO pull --ff-only --quiet"* ]]
  [[ "$(calls)" == *"git-pull-env GIT_TERMINAL_PROMPT=0"* ]]
  [[ "$output" != *"re-running"* ]]
}

@test "a new commit re-runs the updated script once, with the same arguments" {
  export STUB_GIT_PULL=advance
  box_age_days 0
  run_update --force
  assert_rebuild_exit
  [[ "$output" == *"Updated checkout aaaaaaa..bbbbbbb; re-running"* ]]
  [ "$(count_calls '^git .* pull --ff-only')" -eq 1 ]
  # --force reached the second run: a 0-day-old box was rebuilt.
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "a failed fast-forward is logged and the run carries on" {
  export STUB_GIT_PULL=fail
  candidate signal-desktop 7.1.0
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Could not update $REPO; continuing with aaaaaaa"* ]]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
}

@test "self-update checks the remote answers before pulling, without waiting when it does" {
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"timeout 10 git -C $REPO ls-remote origin HEAD"* ]]
  [ "$(count_calls '^git .* ls-remote origin HEAD')" -eq 1 ]
  [[ "$(calls)" != *"sleep 5"* ]]
  # The check comes before the pull.
  first_ls=$(grep -n 'ls-remote origin HEAD' "$CALLS" | head -1 | cut -d: -f1)
  first_pull=$(grep -n 'pull --ff-only' "$CALLS" | head -1 | cut -d: -f1)
  [ "$first_ls" -lt "$first_pull" ]
}

@test "self-update waits for a remote that is not reachable yet, then pulls" {
  export STUB_GIT_REMOTE_UP_AFTER=2 STUB_GIT_PULL=advance
  run_update
  [ "$(count_calls '^git .* ls-remote origin HEAD')" -eq 3 ]
  [ "$(count_calls '^sleep 5$')" -eq 2 ]
  [[ "$output" == *"Updated checkout aaaaaaa..bbbbbbb; re-running"* ]]
  [[ "$output" != *"did not answer"* ]]
}

@test "a remote that never answers is tried 12 times, then the pull is attempted and the run carries on" {
  export STUB_GIT_REMOTE_UP_AFTER=never STUB_GIT_PULL=fail
  candidate signal-desktop 7.1.0
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls '^git .* ls-remote origin HEAD')" -eq 12 ]
  [ "$(count_calls '^sleep 5$')" -eq 11 ]
  [[ "$output" == *"did not answer after waiting; trying the pull anyway"* ]]
  [ "$(count_calls '^git .* pull --ff-only')" -eq 1 ]
  [[ "$output" == *"Could not update $REPO; continuing with aaaaaaa"* ]]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
}

@test "APPBOX_SELF_UPDATE=0 in the settings file skips the pull" {
  host_env "APPBOX_SELF_UPDATE=0"
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"pull --ff-only"* ]]
  [[ "$(calls)" != *"ls-remote"* ]]
}

@test "a re-executed run does not pull again" {
  export APPBOX_REEXECED=1
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"pull --ff-only"* ]]
}

# --- the box --------------------------------------------------------------

@test "a missing box is not created: the run says how and exits 0" {
  export STUB_BOX_EXISTS=0
  run_update --force
  [ "$status" -eq 0 ]
  [[ "$output" == *"Box 'apps' does not exist; create it once with:"* ]]
  [[ "$output" == *"distrobox assemble create --file $REPO/distrobox.ini"* ]]
  [[ "$(calls)" != *"distrobox "* ]]
  [[ "$(calls)" != *"podman pull"* ]]
}

# --- age check and --force --------------------------------------------------

@test "a box younger than APPBOX_MAX_AGE_DAYS is not rebuilt" {
  box_age_days 6
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Box 'apps' is 6 day(s) old; rebuild due at 7."* ]]
  assert_no_rebuild
  [[ "$output" == *"Checking for app updates in 'apps'"* ]]
}

@test "a box at APPBOX_MAX_AGE_DAYS is rebuilt from the verified digest" {
  box_age_days 7
  run_update
  assert_rebuild_exit
  local pinned="ghcr.io/danathar/appbox@$STUB_DIGEST"
  [[ "$(calls)" == *"podman pull -q ghcr.io/danathar/appbox:latest"* ]]
  [[ "$(calls)" == *"cosign verify --key $REPO/cosign.pub $pinned"* ]]
  [[ "$output" == *"Rebuilding 'apps' from $pinned (was 7 day(s) old)"* ]]
  # The box is recreated from the pinned digest, with no second pull.
  grep -Fxq "image=$pinned" "$STATE/assembled.ini"
  grep -Fxq "pull=false" "$STATE/assembled.ini"
  grep -Fxq "init_hooks=/usr/libexec/appbox/claude-desktop-sync" "$STATE/assembled.ini"
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox Updating the apps box"* ]]
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox apps box updated Claude and Signal are ready."* ]]
}

@test "a successful rebuild exits 0 and removes its temporary ini" {
  box_age_days 7
  run_update
  [ "$status" -eq 0 ]
  [ -z "$(ls -A "$SCRIPT_TMP")" ]
}

@test "a rebuild tells Plasma to reload icons and launchers after exporting" {
  box_age_days 7
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged int32:0"* ]]
  [[ "$(calls)" == *"kbuildsycoca6"* ]]
  local assemble refresh
  assemble=$(grep -n 'distrobox assemble' "$CALLS" | cut -d: -f1)
  refresh=$(grep -n '^dbus-send' "$CALLS" | cut -d: -f1)
  [ "$assemble" -lt "$refresh" ]
}

@test "the icon refresh never creates hicolor when it is missing" {
  box_age_days 7
  mkdir -p "$HOME/.local/share/icons"
  run_update
  assert_rebuild_exit
  [ ! -e "$HOME/.local/share/icons/hicolor" ]
}

@test "the icon refresh bumps the hicolor directory's mtime" {
  box_age_days 7
  mkdir -p "$HOME/.local/share/icons/hicolor"
  touch -d '2000-01-01' "$HOME/.local/share/icons/hicolor"
  run_update
  assert_rebuild_exit
  [ "$(stat -c %Y "$HOME/.local/share/icons/hicolor")" -gt 946771200 ]
}

@test "a failed icon refresh does not fail the rebuild" {
  box_age_days 7
  export STUB_DESKTOP_FAIL=1
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"apps box updated"* ]]
}

@test "a desktop without dbus-send or kbuildsycoca6 still rebuilds" {
  box_age_days 7
  rm -f "$STUBS/dbus-send" "$STUBS/kbuildsycoca6"
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"apps box updated"* ]]
}

@test "in-place upgrades do not refresh desktop caches" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  notify_entry_installed
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"dbus-send"* ]]
  [[ "$(calls)" != *"kbuildsycoca6"* ]]
}

@test "the order is pull, verify, then replace the box" {
  box_age_days 8
  run_update
  assert_rebuild_exit
  local pull verify assemble
  pull=$(grep -n 'podman pull' "$CALLS" | cut -d: -f1)
  verify=$(grep -n 'cosign verify' "$CALLS" | cut -d: -f1)
  assemble=$(grep -n 'distrobox assemble' "$CALLS" | cut -d: -f1)
  [ "$pull" -lt "$verify" ]
  [ "$verify" -lt "$assemble" ]
}

@test "after a rebuild there is no in-place upgrade in the same run" {
  box_age_days 7
  candidate signal-desktop 7.1.0
  run_update
  assert_rebuild_exit
  [[ "$output" != *"Checking for app updates"* ]]
  [[ "$(calls)" != *"--only-upgrade"* ]]
}

@test "APPBOX_MAX_AGE_DAYS from the settings file sets when the rebuild is due" {
  host_env "APPBOX_MAX_AGE_DAYS=3"
  box_age_days 3
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "--force rebuilds a box that is not due yet" {
  box_age_days 0
  run_update --force
  assert_rebuild_exit
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "a failed signature check aborts before the box is touched" {
  box_age_days 7
  export STUB_COSIGN_EXIT=1
  run_update
  [ "$status" -ne 0 ]
  [[ "$(calls)" != *"distrobox assemble"* ]]
  [[ "$output" != *"apps box updated"* ]]
}

@test "a failed signature check notifies critically once a day and leaves the box alone" {
  box_age_days 7
  export STUB_COSIGN_EXIT=1
  run_update
  [ "$status" -ne 0 ]
  [ "$(count_calls 'notify-send .*-u critical apps update blocked: image signature check failed')" -eq 1 ]
  [[ "$(calls)" == *"See: journalctl --user -u appbox-update"* ]]
  [[ "$(calls)" != *"distrobox assemble"* ]]
  [[ "$(calls)" != *"Updating the apps box"* ]]
  [ -e "$(state_dir)/sigfail-$(date +%F)" ]
  # The next hourly retry fails the same way and says nothing more today.
  rm -f "$(state_dir)/rebuild-attempt"
  run_update
  [ "$status" -ne 0 ]
  [ "$(count_calls '^cosign verify')" -eq 2 ]
  [ "$(count_calls 'notify-send .*apps update blocked')" -eq 1 ]
  # Yesterday's notice does not count for today.
  rm -f "$(state_dir)/rebuild-attempt" "$(state_dir)/sigfail-$(date +%F)"
  touch "$(state_dir)/sigfail-2000-01-01"
  run_update
  [ "$(count_calls 'notify-send .*apps update blocked')" -eq 2 ]
}

@test "a failed pull does not notify" {
  box_age_days 7
  export STUB_PULL_EXIT=125
  run_update
  [ "$status" -ne 0 ]
  [[ "$(calls)" != *"notify-send"* ]]
  [ ! -e "$(state_dir)/sigfail-$(date +%F)" ]
}

@test "a rebuild clears the signature failure markers" {
  box_age_days 7
  mkdir -p "$(state_dir)"
  touch "$(state_dir)/sigfail-2000-01-01"
  run_update
  assert_rebuild_exit
  [ ! -e "$(state_dir)/sigfail-2000-01-01" ]
}

@test "a failed pull aborts before the box is touched" {
  box_age_days 7
  export STUB_PULL_EXIT=125
  run_update
  [ "$status" -ne 0 ]
  [[ "$(calls)" != *"cosign verify"* ]]
  [[ "$(calls)" != *"distrobox assemble"* ]]
}

@test "the previous image is removed when the rebuild changed it" {
  box_age_days 7
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"podman rmi oldimage"* ]]
}

@test "the image is kept when the rebuild did not change it" {
  box_age_days 7
  export STUB_NEW_IMAGE=oldimage
  run_update
  assert_rebuild_exit
  [[ "$(calls)" != *"podman rmi"* ]]
}

@test "a rebuild clears the nudge and offer markers" {
  box_age_days 7
  mkdir -p "$(state_dir)"
  touch "$(state_dir)/nudged-0123456789ab" "$(state_dir)/offered-signal-desktop-7.1.0"
  run_update
  assert_rebuild_exit
  # The timestamps and shared lock remain; a fresh box has the newest apps.
  [ "$(find "$(state_dir)" -mindepth 1 -printf '%f\n' | sort | tr '\n' ' ')" = "last-app-check last-self-update launch.lock " ]
}

@test "a launcher missing after the rebuild is reinstalled and re-exported" {
  box_age_days 7
  export STUB_ASSEMBLE_MISSING="com.anthropic.Claude.desktop"
  run_update
  assert_rebuild_exit
  [[ "$output" == *"Launcher for /usr/local/share/applications/com.anthropic.Claude.desktop is missing; retrying install and export"* ]]
  [[ "$(calls)" == *"distrobox enter apps -- sudo sh -c /usr/libexec/appbox/claude-desktop-sync"* ]]
  [[ "$(calls)" == *"distrobox enter apps -- distrobox-export --app /usr/local/share/applications/com.anthropic.Claude.desktop"* ]]
  [[ "$(calls)" != *"--app /usr/local/share/applications/signal-desktop.desktop"* ]]
  [ -e "$HOME/.local/share/applications/apps-com.anthropic.Claude.desktop" ]
  [[ "$(calls)" == *"apps box updated Claude and Signal are ready."* ]]
}

@test "a launcher that still cannot be exported fails the run with a critical notification" {
  box_age_days 7
  export STUB_ASSEMBLE_MISSING="com.anthropic.Claude.desktop" STUB_EXPORT_FAIL=1
  run_update
  [ "$status" -eq 1 ]
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox -u critical apps box updated, but a launcher is missing"* ]]
  [[ "$(calls)" != *"Claude and Signal are ready."* ]]
}

@test "a failed assemble fails the run with a critical notification" {
  box_age_days 7
  export STUB_ASSEMBLE_EXIT=1
  run_update
  [ "$status" -eq 1 ]
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox -u critical apps box rebuild failed The old box may be gone."* ]]
  [[ "$(calls)" == *"See: journalctl --user -u appbox-update."* ]]
  [[ "$(calls)" == *"recreate it with: distrobox assemble create --file $REPO/distrobox.ini"* ]]
  [[ "$(calls)" != *"apps box updated"* ]]
  [[ "$(calls)" != *"distrobox enter"* ]]
  [ -z "$(ls -A "$SCRIPT_TMP")" ]
}

# --- guarded apps block the rebuild ---------------------------------------

@test "the running-app check looks for exactly the guarded apps" {
  box_age_days 7
  run_update
  [[ "$(calls)" == *"pgrep -x claude-desktop|signal-desktop"* ]]
}

@test "a due rebuild is skipped while Signal runs in the box" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"(pid $STUB_APP_PID) is running in 'apps'. Will retry next run."* ]]
  assert_no_rebuild
}

@test "a due rebuild is skipped while Claude runs in the box" {
  box_age_days 7
  export STUB_RUNNING="claude-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild: "*"(pid $STUB_APP_PID) is running in 'apps'"* ]]
  assert_no_rebuild
}

@test "--force does not override the running-app check" {
  box_age_days 0
  export STUB_RUNNING="signal-desktop"
  run_update --force
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild:"* ]]
  assert_no_rebuild
}

@test "an app running in another box does not block the rebuild" {
  box_age_days 7
  export STUB_RUNNING_ELSEWHERE="signal-desktop claude-desktop"
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "an app in this box blocks even when another box runs one too" {
  box_age_days 7
  export STUB_RUNNING_ELSEWHERE="signal-desktop" STUB_RUNNING="claude-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild:"* ]]
  assert_no_rebuild
}

@test "a stopped box is rebuilt without looking for apps" {
  box_age_days 7
  export STUB_BOX_PID=0 STUB_RUNNING="signal-desktop"
  run_update
  assert_rebuild_exit
  [[ "$(calls)" != *"pgrep"* ]]
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "if podman cannot say whether the box runs, an app is assumed open" {
  box_age_days 7
  export STUB_INSPECT_PID_FAIL=1
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild: unknown (could not inspect 'apps') is running in 'apps'"* ]]
  assert_no_rebuild
}

@test "a non-numeric pid from podman also counts as an app open" {
  box_age_days 7
  export STUB_BOX_PID="<no value>"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"unknown (could not inspect 'apps')"* ]]
  assert_no_rebuild
}

@test "an app opened during the pull cancels the rebuild and falls back to in-place upgrades" {
  box_age_days 7
  export STUB_RUNNING_AFTER_PULL="signal-desktop"
  candidate claude-desktop 1.1.0
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"started in 'apps' during the pull."* ]]
  [[ "$(calls)" == *"podman pull"* ]]
  [[ "$(calls)" != *"distrobox assemble"* ]]
  [[ "$output" == *"Upgrading claude-desktop 1.0.0 -> 1.1.0"* ]]
  [[ "$(calls)" != *"--only-upgrade signal-desktop"* ]]
}

# --- the 7-day and 14-day notifications -------------------------------------

@test "the first skipped rebuild notifies once and leaves a marker" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls 'Weekly apps update is waiting')" -eq 1 ]
  [ -e "$(state_dir)/nudged-0123456789ab" ]
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls 'Weekly apps update is waiting')" -eq 1 ]
}

@test "a new box id gets its own first notification" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  mkdir -p "$(state_dir)"
  touch "$(state_dir)/nudged-ffffffffffff"
  run_update
  [ "$(count_calls 'Weekly apps update is waiting')" -eq 1 ]
}

@test "just under twice the maximum age there is no repeat notification" {
  box_age_days 13
  export STUB_RUNNING="signal-desktop"
  mkdir -p "$(state_dir)"
  touch "$(state_dir)/nudged-0123456789ab"
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"notify-send"* ]]
}

@test "at twice the maximum age a skipped run notifies once a day" {
  box_age_days 14
  export STUB_RUNNING="signal-desktop"
  run_update
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls 'notify-send .*apps box is 14 days old')" -eq 1 ]
  [ -e "$(state_dir)/nudged-0123456789ab-$(date +%F)" ]
  # Yesterday's notice does not count for today.
  rm -f "$(state_dir)/nudged-0123456789ab-$(date +%F)"
  touch "$(state_dir)/nudged-0123456789ab-2000-01-01"
  run_update
  [ "$(count_calls 'notify-send .*apps box is 14 days old')" -eq 2 ]
}

@test "the age notices say the update runs by itself, with no command to type" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  run_update
  [[ "$(calls)" == *"Weekly apps update is waiting It runs by itself within about 15 minutes after Claude and Signal are closed (tray > Quit)."* ]]
  box_age_days 14
  run_update
  [[ "$(calls)" == *"apps box is 14 days old It updates by itself within about 15 minutes after Claude and Signal are closed (tray > Quit)."* ]]
  [[ "$(calls)" != *"systemctl"* ]]
}

@test "twice the maximum age follows APPBOX_MAX_AGE_DAYS" {
  host_env "APPBOX_MAX_AGE_DAYS=3"
  box_age_days 6
  export STUB_RUNNING="claude-desktop"
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls 'apps box is 6 days old')" -eq 1 ]
}

@test "markers go under XDG_STATE_HOME when it is set" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop" XDG_STATE_HOME="$SANDBOX/xdg-state"
  run_update
  [ -e "$SANDBOX/xdg-state/appbox/nudged-0123456789ab" ]
}

@test "a failing notify-send (no desktop session) does not fail the run" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop" STUB_NOTIFY_FAIL=1
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"notify-send"* ]]
  [[ "$output" == *"Skipping rebuild:"* ]]
}

# --- keeping notifications in Plasma's history -------------------------------

@test "notifications name appbox's launcher so Plasma keeps them in its history" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox Weekly apps update is waiting"* ]]
}

@test "a run installs the hidden appbox launcher and refreshes Plasma's launchers" {
  box_age_days 1
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$REPO/host/appbox.desktop")" = "$(cat "$HOME/.local/share/applications/appbox.desktop")" ]
  grep -Fxq "NoDisplay=true" "$HOME/.local/share/applications/appbox.desktop"
  [[ "$output" == *"Installed $HOME/.local/share/applications/appbox.desktop"* ]]
  [ "$(count_calls '^kbuildsycoca6')" -eq 1 ]
}

@test "the launcher is installed before the first notification of the run" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  local refresh notice
  refresh=$(grep -n '^kbuildsycoca6' "$CALLS" | head -n 1 | cut -d: -f1)
  notice=$(grep -n '^notify-send' "$CALLS" | head -n 1 | cut -d: -f1)
  [ "$refresh" -lt "$notice" ]
}

@test "an up-to-date appbox launcher is left alone" {
  box_age_days 1
  notify_entry_installed
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" != *"Installed "*"appbox.desktop"* ]]
  [[ "$(calls)" != *"kbuildsycoca6"* ]]
}

@test "an out-of-date appbox launcher is replaced" {
  box_age_days 1
  mkdir -p "$HOME/.local/share/applications"
  echo "[Desktop Entry]" >"$HOME/.local/share/applications/appbox.desktop"
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$REPO/host/appbox.desktop")" = "$(cat "$HOME/.local/share/applications/appbox.desktop")" ]
}

@test "the appbox launcher goes under XDG_DATA_HOME when it is set" {
  box_age_days 1
  export XDG_DATA_HOME="$SANDBOX/xdg-data"
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$REPO/host/appbox.desktop")" = "$(cat "$SANDBOX/xdg-data/applications/appbox.desktop")" ]
  [ ! -e "$HOME/.local/share/applications/appbox.desktop" ]
}

@test "a launcher that cannot be written does not fail the run" {
  box_age_days 7
  export STUB_RUNNING="signal-desktop"
  mkdir -p "$HOME/.local/share"
  : >"$HOME/.local/share/applications" # a file where the directory should be
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Could not install $HOME/.local/share/applications/appbox.desktop"* ]]
  [[ "$output" == *"Skipping rebuild:"* ]]
  [[ "$(calls)" == *"notify-send"* ]]
}

@test "a checkout without host/appbox.desktop installs nothing and still runs" {
  box_age_days 1
  rm -f "$REPO/host/appbox.desktop"
  run_update
  [ "$status" -eq 0 ]
  [ ! -e "$HOME/.local/share/applications/appbox.desktop" ]
  [[ "$output" != *"Could not install"* ]]
  [[ "$(calls)" != *"kbuildsycoca6"* ]]
}

@test "a desktop without kbuildsycoca6 still gets the launcher" {
  box_age_days 1
  rm -f "$STUBS/kbuildsycoca6"
  run_update
  [ "$status" -eq 0 ]
  [ -f "$HOME/.local/share/applications/appbox.desktop" ]
}

@test "self-update runs at most once an hour, even when it failed" {
  export STUB_GIT_PULL=fail
  run_update
  [ "$(count_calls '^git .* pull --ff-only')" -eq 1 ]
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls '^git .* pull --ff-only')" -eq 1 ]
  [ "$(count_calls '^git .* ls-remote origin HEAD')" -eq 1 ]
  echo $(($(date +%s) - 3600)) >"$(state_dir)/last-self-update"
  run_update
  [ "$(count_calls '^git .* pull --ff-only')" -eq 2 ]
}

@test "--force self-updates even right after a self-update" {
  run_update
  run_update --force
  [ "$(count_calls '^git .* pull --ff-only')" -eq 2 ]
}

# --- pacing: rebuild check every run, app check once a day -------------------

@test "a failed rebuild is not tried again for an hour" {
  box_age_days 7
  export STUB_COSIGN_EXIT=1
  run_update
  [ "$status" -ne 0 ]
  [ -e "$(state_dir)/rebuild-attempt" ]
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"The last rebuild attempt failed less than 1 hour(s) ago; trying again later."* ]]
  [ "$(count_calls '^podman pull')" -eq 1 ]
  echo $(($(date +%s) - 3600)) >"$(state_dir)/rebuild-attempt"
  export STUB_COSIGN_EXIT=0
  run_update
  assert_rebuild_exit
  [ "$(count_calls '^podman pull')" -eq 2 ]
  [ ! -e "$(state_dir)/rebuild-attempt" ]
}

@test "a rebuild attempt that failed half an hour ago waits, and the app check still runs" {
  box_age_days 7
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  echo $(($(date +%s) - 1800)) >"$(state_dir)/rebuild-attempt"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"The last rebuild attempt failed less than 1 hour(s) ago; trying again later."* ]]
  [[ "$(calls)" != *"podman pull"* ]]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
}

@test "--force rebuilds even right after a failed attempt" {
  box_age_days 7
  mkdir -p "$(state_dir)"
  date +%s >"$(state_dir)/rebuild-attempt"
  run_update --force
  assert_rebuild_exit
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "a rebuild skipped because an app started during the pull is tried again next run" {
  box_age_days 7
  export STUB_RUNNING_AFTER_PULL="signal-desktop"
  run_update
  [ ! -e "$(state_dir)/rebuild-attempt" ]
  unset STUB_RUNNING_AFTER_PULL
  run_update
  assert_rebuild_exit
  [ "$(count_calls '^podman pull')" -eq 2 ]
  [[ "$(calls)" == *"distrobox assemble create --replace"* ]]
}

@test "a failed app check is not tried again for an hour" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  export STUB_APT_UPDATE_EXIT=100
  run_update
  [ "$status" -ne 0 ]
  [ -e "$(state_dir)/app-check-attempt" ]
  [ ! -e "$(state_dir)/last-app-check" ]
  export STUB_APT_UPDATE_EXIT=0
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"The last app check failed less than 1 hour(s) ago; trying again later."* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  echo $(($(date +%s) - 3600)) >"$(state_dir)/app-check-attempt"
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
  [ ! -e "$(state_dir)/app-check-attempt" ]
  [ -e "$(state_dir)/last-app-check" ]
}

@test "--force checks apps even right after a failed check" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  date +%s >"$(state_dir)/app-check-attempt"
  # Both apps open, so --force skips the rebuild and goes on to the app check.
  export STUB_RUNNING="signal-desktop claude-desktop"
  run_update --force
  [[ "$(calls)" == *"--download-only signal-desktop"* ]]
}

@test "a run within 20 hours of the last app check does not check apps" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  echo $(($(date +%s) - 19 * 3600)) >"$(state_dir)/last-app-check"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Apps were checked for updates 19 hour(s) ago; next check after 20."* ]]
  [[ "$(calls)" != *"apt-get"* ]]
  [[ "$(calls)" != *"curl"* ]]
}

@test "a run 20 hours after the last app check checks apps and records the time" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  echo $(($(date +%s) - 20 * 3600)) >"$(state_dir)/last-app-check"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
  [ "$(cat "$(state_dir)/last-app-check")" -gt $(($(date +%s) - 60)) ]
}

@test "--force checks apps even right after a check" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  date +%s >"$(state_dir)/last-app-check"
  export STUB_RUNNING="signal-desktop claude-desktop"
  run_update --force
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"--download-only signal-desktop"* ]]
}

@test "a garbled app-check time counts as never checked" {
  box_age_days 1
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  echo "not a number" >"$(state_dir)/last-app-check"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
}

@test "a skipped rebuild still checks apps when the daily check is due" {
  box_age_days 7
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild:"* ]]
  [[ "$(calls)" == *"--download-only signal-desktop"* ]]
  run_update
  [ "$(count_calls 'download-only signal-desktop')" -eq 1 ]
}

# --- in-place upgrades of closed apps ---------------------------------------

@test "apt lists are refreshed in the box before checking versions" {
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"distrobox enter apps -- sudo apt-get -qq -o Acquire::Retries=2 update"* ]]
}

@test "apps already at the candidate version are left alone" {
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"claude-desktop 1.0.0 is up to date"* ]]
  [[ "$output" == *"signal-desktop 7.0.0 is up to date"* ]]
  [[ "$(calls)" != *"--only-upgrade"* ]]
}

@test "an app with no install candidate is treated as up to date" {
  candidate signal-desktop "(none)"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"signal-desktop 7.0.0 is up to date"* ]]
  [[ "$(calls)" != *"--only-upgrade"* ]]
}

@test "a closed app with an update is upgraded in place, non-interactively" {
  candidate signal-desktop 7.1.0
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
  # From the launcher's cache, so a download made while it was open is used.
  [[ "$(calls)" == *"distrobox enter apps -- sudo env DEBIAN_FRONTEND=noninteractive apt-get -y -q -o Dir::Cache::archives=/var/cache/appbox/archives --no-download install --only-upgrade signal-desktop"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = "7.1.0" ]
}

@test "an open app's update is only downloaded, with one notification per version" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"signal-desktop 7.1.0 is downloaded, but "*"(pid $STUB_APP_PID) is running; it waits for the next start"* ]]
  # Staged separately from the launcher's install cache.
  [[ "$(calls)" == *"-- sudo env DEBIAN_FRONTEND=noninteractive apt-get -y -q -o Dir::Cache::archives=/var/cache/appbox/downloads install --only-upgrade --download-only signal-desktop"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  [ "$(cat "$STATE/downloaded/signal-desktop")" = 7.1.0 ]
  [[ "$(calls)" == *"notify-send -a appbox -i system-software-update -h string:desktop-entry:appbox Signal 7.1.0 is ready It installs on the daily check after Signal is closed (tray > Quit)."* ]]
  [ -e "$(state_dir)/offered-signal-desktop-7.1.0" ]
  app_check_due
  run_update
  [ "$(count_calls 'Signal 7.1.0 is ready')" -eq 1 ]
  candidate signal-desktop 7.2.0
  app_check_due
  run_update
  [ "$(count_calls 'Signal 7.2.0 is ready')" -eq 1 ]
}

@test "with a launcher that runs launch, the notice says restarting the app installs it" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  mkdir -p "$HOME/.local/share/applications"
  echo "Exec=/usr/bin/distrobox-enter  -n apps  --   /usr/libexec/appbox/launch signal-desktop -- /opt/Signal/signal-desktop  %U" \
    >"$HOME/.local/share/applications/apps-signal-desktop.desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" == *"Signal 7.1.0 is ready It installs the next time Signal starts: quit it (tray > Quit) and open it again. If it does not, it installs within a day after Claude and Signal are closed (log: ~/.local/state/appbox/launch.log)."* ]]
}

@test "another app's launch line does not count for this one" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  mkdir -p "$HOME/.local/share/applications"
  echo "Exec=/usr/bin/distrobox-enter  -n apps  --   /usr/libexec/appbox/launch claude-desktop -- claude-desktop %U" \
    >"$HOME/.local/share/applications/apps-com.anthropic.Claude.desktop"
  run_update
  [[ "$(calls)" == *"Signal 7.1.0 is ready It installs on the daily check after Signal is closed"* ]]
}

@test "the launcher's download directory is made before downloading" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  local made fetched
  made=$(grep -n 'mkdir -p /var/cache/appbox/archives/partial /var/cache/appbox/downloads/partial' "$CALLS" | cut -d: -f1)
  fetched=$(grep -n -- '--download-only' "$CALLS" | cut -d: -f1)
  [ -n "$made" ] && [ "$made" -lt "$fetched" ]
}

@test "a failed download is retried later, without a notification, and the other app is still checked" {
  candidate signal-desktop 7.1.0
  candidate claude-desktop 1.1.0
  export STUB_RUNNING="claude-desktop" STUB_APT_DOWNLOAD_EXIT=100
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Downloading claude-desktop 1.1.0 failed; retrying in 1 hour(s)"* ]]
  [[ "$(calls)" != *"Claude 1.1.0 is ready"* ]]
  [ ! -e "$(state_dir)/offered-claude-desktop-1.1.0" ]
  # The closed app is checked too; its download failed as well, so nothing
  # is installed without a download.
  [[ "$output" == *"Downloading signal-desktop 7.1.0 failed; retrying in 1 hour(s)"* ]]
  [[ "$output" != *"Upgrading signal-desktop"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  [ ! -e "$(state_dir)/last-app-check" ]
  [ -e "$(state_dir)/app-check-attempt" ]
  export STUB_APT_DOWNLOAD_EXIT=0
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"The last app check failed less than 1 hour(s) ago"* ]]
  [ "$(count_calls 'download-only signal-desktop')" -eq 1 ]
  echo $(($(date +%s) - 3600)) >"$(state_dir)/app-check-attempt"
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
  [ -e "$(state_dir)/last-app-check" ]
  [ ! -e "$(state_dir)/app-check-attempt" ]
}

@test "a forced failed download overrides a recent successful check" {
  mkdir -p "$(state_dir)"
  date +%s >"$(state_dir)/last-app-check"
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="signal-desktop" STUB_APT_DOWNLOAD_EXIT=100
  run_update --force
  [ "$status" -eq 0 ]
  [ ! -e "$(state_dir)/last-app-check" ]
  [ -e "$(state_dir)/app-check-attempt" ]
  run_update
  [[ "$output" == *"The last app check failed less than 1 hour(s) ago"* ]]
}

@test "upgrading a closed app then removes the downloads that are installed now" {
  candidate signal-desktop 7.1.0
  run_update
  [ "$status" -eq 0 ]
  local upgraded cleaned
  upgraded=$(grep -n -- '--no-download install --only-upgrade signal-desktop' "$CALLS" | cut -d: -f1)
  cleaned=$(grep -n -F -- "-- sudo sh -c for f in" "$CALLS" | grep ' sh /var/cache/appbox/archives$' | cut -d: -f1)
  [ -n "$upgraded" ] && [ -n "$cleaned" ] && [ "$upgraded" -lt "$cleaned" ]
}

@test "the cache clean-up removes installed downloads and keeps pending ones" {
  local cache="$SANDBOX/cache" bin="$SANDBOX/cleanbin" script
  mkdir -p "$cache" "$bin"
  touch "$cache/signal-desktop_7.1.0_amd64.deb" "$cache/libfoo_1%3a2.0_amd64.deb" \
    "$cache/claude-desktop_1.1.0_amd64.deb" "$cache/notes.txt"
  # dpkg-query: signal-desktop 7.1.0 and libfoo 1:2.0 are installed, Claude is still 1.0.0.
  # shellcheck disable=SC2016 # $4 is the stub's own argument
  printf '#!/bin/sh\ncase "$4" in signal-desktop) echo 7.1.0 ;; libfoo) echo 1:2.0 ;; claude-desktop) echo 1.0.0 ;; esac\n' >"$bin/dpkg-query"
  chmod +x "$bin/dpkg-query"
  cat >"$bin/dpkg" <<'S'
#!/bin/sh
[ "$1" = --compare-versions ] && [ "$3" = le ] || exit 2
[ "$(printf '%s\n%s\n' "$2" "$4" | sort -V | head -n1)" = "$2" ]
S
  chmod +x "$bin/dpkg"
  script=$(sed -n "s/^clean_cache_sh='\(.*\)'$/\1/p" "$REPO/host/appbox-update")
  [ -n "$script" ]
  PATH="$bin:$PATH" sh -c "$script" sh "$cache"
  [ ! -e "$cache/signal-desktop_7.1.0_amd64.deb" ]
  [ ! -e "$cache/libfoo_1%3a2.0_amd64.deb" ]
  [ -e "$cache/claude-desktop_1.1.0_amd64.deb" ]
  [ -e "$cache/notes.txt" ]
}

@test "a closed app is downloaded first, then installed from the download under the launcher's lock" {
  candidate signal-desktop 7.1.0
  run_update
  [ "$status" -eq 0 ]
  local fetched installed
  fetched=$(grep -n -- '--download-only signal-desktop' "$CALLS" | cut -d: -f1)
  installed=$(grep -n -- '--no-download install --only-upgrade signal-desktop' "$CALLS" | cut -d: -f1)
  [ -n "$fetched" ] && [ -n "$installed" ] && [ "$fetched" -lt "$installed" ]
  # It checked again that the app is closed, after a pause, before installing.
  [ "$(grep -n '^sleep 2$' "$CALLS" | cut -d: -f1)" -lt "$installed" ]
  [ "$(count_calls 'pgrep -x signal-desktop')" -eq 2 ]
}

@test "the closed-app install waits while the launcher holds the lock" {
  candidate signal-desktop 7.1.0
  mkdir -p "$(state_dir)"
  # Held by a launch; released after a moment, as a launch would.
  (exec 7>>"$(state_dir)/launch.lock"; flock 7; sleep 3) &
  local holder=$!
  /usr/bin/sleep 0.5
  run_update
  wait "$holder"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
}

@test "a closed app whose lock never frees waits for the next check" {
  candidate signal-desktop 7.1.0
  # shellcheck disable=SC2016 # expanded by the stub when it runs
  printf '#!/usr/bin/env bash\necho "flock $*" >>"$STUB_CALLS"\nexit 1\n' >"$STUBS/flock"
  chmod +x "$STUBS/flock"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Could not get $(state_dir)/launch.lock; signal-desktop 7.1.0 waits for the next check"* ]]
  [[ "$(calls)" == *"flock -w 600 8"* ]]
  [[ "$(calls)" != *"--no-download"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
}

@test "an app opened while its install waited for the lock is not installed over" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING_AFTER_SLEEP="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"started meanwhile; signal-desktop 7.1.0 waits for the next start"* ]]
  [[ "$(calls)" != *"--no-download"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
  [[ "$(calls)" == *"Signal 7.1.0 is ready"* ]]
}

@test "an update its launcher installed while the install waited for the lock is not offered" {
  candidate signal-desktop 7.1.0
  export STUB_INSTALLED_AFTER_SLEEP="signal-desktop 7.1.0" STUB_RUNNING_AFTER_SLEEP="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"signal-desktop 7.1.0 was installed meanwhile (by its launcher)"* ]]
  [[ "$(calls)" != *"--no-download"* ]]
  [[ "$(calls)" != *"Signal 7.1.0 is ready"* ]]
}

@test "a rebuild waits for a launcher install and cancels if its app starts" {
  box_age_days 7
  mkdir -p "$(state_dir)"
  cat >"$STUBS/flock" <<'S'
#!/bin/sh
touch "$STUB_STATE/flock-attempted"
exec /usr/bin/flock "$@"
S
  chmod +x "$STUBS/flock"
  # Handshake with real flock, not a timing assumption about the updater.
  (
    exec 7>>"$(state_dir)/launch.lock"
    flock 7
    touch "$STATE/lock-held"
    while [ ! -e "$STATE/flock-attempted" ]; do /usr/bin/sleep 0.01; done
    [ ! -e "$STATE/assembled.ini" ] || exit 1
    touch "$STATE/launcher-started"
  ) &
  local holder=$!
  while [ ! -e "$STATE/lock-held" ]; do /usr/bin/sleep 0.01; done
  # The process check will see the app only after the holder releases.
  export STUB_RUNNING_AFTER_LAUNCH="signal-desktop"
  run_update
  wait "$holder"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild:"* ]]
  [ ! -e "$STATE/assembled.ini" ]
}

@test "a rebuild whose launch lock cannot be acquired leaves the box intact" {
  box_age_days 7
  printf '#!/bin/sh\nexit 1\n' >"$STUBS/flock"
  chmod +x "$STUBS/flock"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping rebuild: could not get $(state_dir)/launch.lock"* ]]
  [ ! -e "$STATE/assembled.ini" ]
}

@test "completed downloads are published without touching an install archive lock" {
  local stage="$SANDBOX/downloads" cache="$SANDBOX/archives" script
  mkdir -p "$stage/partial" "$cache"
  echo package >"$stage/signal-desktop_7.1.0_amd64.deb"
  echo incomplete >"$stage/partial/unfinished.deb"
  script=$(sed -n "s/^publish_downloads_sh='\(.*\)'$/\1/p" "$REPO/host/appbox-update")
  exec 7>>"$cache/lock"
  flock 7
  sh -c "$script" sh "$stage" "$cache"
  [ "$stage/signal-desktop_7.1.0_amd64.deb" -ef "$cache/signal-desktop_7.1.0_amd64.deb" ]
  [ ! -e "$cache/unfinished.deb" ]
  # Repeated publication is safe; cleaning staging cannot remove the ready file.
  sh -c "$script" sh "$stage" "$cache"
  rm "$stage/signal-desktop_7.1.0_amd64.deb"
  [ "$(cat "$cache/signal-desktop_7.1.0_amd64.deb")" = package ]
  exec 7>&-
}

@test "only the open app is held back; the closed one is upgraded" {
  candidate signal-desktop 7.1.0
  candidate claude-desktop 1.1.0
  export STUB_RUNNING="claude-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
  [[ "$output" == *"claude-desktop 1.1.0 is downloaded, but "*"is running; it waits for the next start"* ]]
  [[ "$(calls)" != *"install --only-upgrade claude-desktop"* ]]
  [ "$(cat "$STATE/installed/claude-desktop")" = 1.0.0 ]
  [[ "$(calls)" == *"Claude 1.1.0 is ready"* ]]
  # The per-app check asks about that one app only.
  [[ "$(calls)" == *"pgrep -x claude-desktop"$'\n'* ]]
}

@test "a closed app's update that changes shared packages waits while the other app is open" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="claude-desktop"
  export STUB_SIM_LINES=$'Inst libnss3 [1] (2)\nRemv libold [1]\nConf libnss3 (2)'
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"signal-desktop 7.1.0 also changes libnss3 libold while "*"(pid $STUB_APP_PID) is running; it waits"* ]]
  [[ "$(calls)" != *"--no-download"* ]]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.0.0 ]
}

@test "a closed app's update waits while apt has another package to finish and the other app is open" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="claude-desktop" STUB_SIM_LINES="Conf libnss3 (2)"
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"--no-download"* ]]
}

@test "a closed app's update that cannot be simulated waits while the other app is open" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING="claude-desktop" STUB_SIM_EXIT=100
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"also changes packages that could not be listed while "* ]]
  [[ "$(calls)" != *"--no-download"* ]]
}

@test "a closed app's update that changes shared packages installs when the other app is closed" {
  candidate signal-desktop 7.1.0
  export STUB_SIM_LINES="Inst libnss3 [1] (2)"
  run_update
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE/installed/signal-desktop")" = 7.1.0 ]
}

@test "an app open in another box does not hold back the upgrade" {
  candidate signal-desktop 7.1.0
  export STUB_RUNNING_ELSEWHERE="signal-desktop"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"Upgrading signal-desktop 7.0.0 -> 7.1.0"* ]]
}

@test "an upgrade clears that app's offer markers" {
  candidate signal-desktop 7.2.0
  mkdir -p "$(state_dir)"
  touch "$(state_dir)/offered-signal-desktop-7.1.0" "$(state_dir)/offered-claude-desktop-1.1.0"
  run_update
  [ "$status" -eq 0 ]
  [ ! -e "$(state_dir)/offered-signal-desktop-7.1.0" ]
  [ -e "$(state_dir)/offered-claude-desktop-1.1.0" ]
}

@test "an app that is not installed in the box is skipped" {
  not_installed claude-desktop
  candidate claude-desktop 1.1.0
  run_update
  [ "$status" -eq 0 ]
  [[ "$(calls)" != *"apt-cache policy claude-desktop"* ]]
  [[ "$(calls)" != *"--only-upgrade claude-desktop"* ]]
  [[ "$output" == *"signal-desktop 7.0.0 is up to date"* ]]
}

@test "a failed upgrade fails the run" {
  candidate signal-desktop 7.1.0
  export STUB_APT_INSTALL_EXIT=100
  run_update
  [ "$status" -ne 0 ]
}

# --- waiting for the network ------------------------------------------------

@test "a network that comes up after a few tries is waited for" {
  export STUB_NET_DOWN_FOR=3
  run_update
  [ "$status" -eq 0 ]
  [ "$(count_calls '^curl ')" -eq 4 ]
  [ "$(count_calls '^sleep 5')" -eq 3 ]
  [[ "$output" == *"Checking for app updates"* ]]
}

@test "no network after 24 tries fails the run so systemd retries it" {
  export STUB_NET_DOWN_FOR=1000
  run_update
  [ "$status" -eq 1 ]
  [[ "$output" == *"Network not reachable after 2 minutes"* ]]
  [ "$(count_calls '^curl ')" -eq 24 ]
  [ "$(count_calls '^sleep 5')" -eq 23 ]
  [[ "$(calls)" != *"distrobox enter"* ]]
}

@test "no network blocks a due rebuild before the pull" {
  box_age_days 7
  export STUB_NET_DOWN_FOR=1000
  run_update
  [ "$status" -eq 1 ]
  assert_no_rebuild
}

# --- one box per ini, init hook retry, notification texts -------------------

@test "an ini with more than one section is refused before any podman or network call" {
  printf '[apps]\nimage=ghcr.io/danathar/appbox:latest\n[work]\nimage=ghcr.io/example/other:latest\n' >"$REPO/hosts/testbox.ini"
  host_env "APPBOX_INI=hosts/testbox.ini"
  box_age_days 7
  run_update --force
  [ "$status" -eq 1 ]
  [[ "$output" == *"$REPO/hosts/testbox.ini has 2 [sections]; appbox-update manages one box per ini"* ]]
  [[ "$(calls)" != *"podman"* ]]
  [[ "$(calls)" != *"distrobox"* ]]
  [[ "$(calls)" != *"curl"* ]]
}

@test "a launcher missing after the rebuild retries the ini's own init hook" {
  printf '%s\n' '[apps]' 'image=ghcr.io/danathar/appbox:latest' 'init_hooks=/usr/libexec/appbox/other-sync' \
    'exported_apps=/usr/share/applications/other.desktop' >"$REPO/hosts/testbox.ini"
  host_env "APPBOX_INI=hosts/testbox.ini"
  box_age_days 7
  export STUB_ASSEMBLE_MISSING="other.desktop"
  run_update
  assert_rebuild_exit
  [[ "$(calls)" == *"distrobox enter apps -- sudo sh -c /usr/libexec/appbox/other-sync"* ]]
  [[ "$(calls)" != *"claude-desktop-sync"* ]]
  [[ "$(calls)" == *"distrobox-export --app /usr/share/applications/other.desktop"* ]]
}

@test "an ini without init_hooks only re-exports a missing launcher" {
  printf '%s\n' '[apps]' 'image=ghcr.io/danathar/appbox:latest' \
    'exported_apps=/usr/share/applications/signal-desktop.desktop' >"$REPO/hosts/testbox.ini"
  host_env "APPBOX_INI=hosts/testbox.ini"
  box_age_days 7
  export STUB_ASSEMBLE_MISSING="signal-desktop.desktop"
  run_update
  assert_rebuild_exit
  [[ "$(calls)" != *"sudo sh -c"* ]]
  [[ "$(calls)" != *"claude-desktop-sync"* ]]
  [[ "$(calls)" == *"distrobox-export --app /usr/share/applications/signal-desktop.desktop"* ]]
}

@test "the notification texts name the apps from guarded_apps" {
  sed -i 's/^guarded_apps=.*/guarded_apps="signal-desktop claude-desktop foo-app"/' "$REPO/host/appbox-update"
  box_age_days 14
  export STUB_RUNNING="signal-desktop"
  run_update --force
  [[ "$(calls)" == *"after Signal, Claude and foo-app are closed (tray > Quit)"* ]]
  box_age_days 7
  export STUB_RUNNING=""
  run_update --force
  [[ "$(calls)" == *"Updating the apps box Signal, Claude and foo-app will be back"* ]]
  [[ "$(calls)" == *"apps box updated Signal, Claude and foo-app are ready."* ]]
}
