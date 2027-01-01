// Tests for .claude/hooks/guard-bash.mjs, the PreToolUse Bash guard.
//
// Most cases call checkCommand() directly, which is the whole decision. A few
// spawn the hook exactly as Claude Code does (JSON on stdin, exit 0 to allow,
// exit 2 to block with the reason on stderr) to pin the protocol, including
// failing closed on input it cannot read.
//
// Run: node --test .claude/hooks/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { arithmeticNames, checkCommand, isSecretPath, leavesCheckout, machineScript, OWNER_ENV, sessionState, tokenize } from '../guard-bash.mjs';
import { arithmeticAsText, OverBudget, startBudget } from '../shell-reader.mjs';

const HOOK = fileURLToPath(new URL('../guard-bash.mjs', import.meta.url));

// The owner switch is read from this process's environment. These tests may
// themselves run inside an owner session, so start from a clean environment
// and turn the switch on only where a test says so.
delete process.env[OWNER_ENV];
const BASE_ENV = { ...process.env };

function runHook(input, extraEnv = {}) {
    return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 20000, env: { ...BASE_ENV, ...extraEnv } });
}

/** Run fn with the owner switch on in this process, then turn it off again. */
function asOwner(fn) {
    process.env[OWNER_ENV] = '1';
    try {
        return fn();
    } finally {
        delete process.env[OWNER_ENV];
    }
}

// Commands an agent runs in ordinary work on this repository. None may be refused.
const allowed = [
    // checks and reading
    'node --test scripts/tests .claude/hooks/tests',
    'node --test .claude/hooks/tests/',
    'bats tests/unit',
    'bats tests/unit tests/e2e',
    'shellcheck host/appbox-update host/install scripts/appbox.sh scripts/claude-desktop-sync',
    'podman run --rm -v "$PWD:/mnt:ro,z" -w /mnt docker.io/koalaman/shellcheck:stable host/appbox-update host/install scripts/*',
    'bash -n host/appbox-update',
    'sh -n scripts/claude-desktop-sync',
    'shellcheck scripts/appbox-launch scripts/appbox-make-launchers',
    'bash -n scripts/appbox-launch',
    // hosts/*.env are plain settings, and a public key is public
    'shellcheck hosts/laptop.env',
    'bash -n hosts/laptop.env',
    'shellcheck cosign.pub',
    // a checker may read the checkout, by a relative or an absolute path
    'shellcheck --exclude=SC2034 scripts/appbox.sh',
    'shellcheck ./host/install',
    'shellcheck $PWD/scripts/appbox.sh',
    'shellcheck "${PWD}/scripts/appbox.sh"',
    "actionlint -format '{{json .}}'",
    "bash -c 'echo .env'",
    'sh -n scripts/appbox-make-launchers',
    'cat scripts/appbox-launch scripts/appbox-make-launchers',
    'grep -rn /usr/libexec/appbox/launch host tests',
    'bats tests/unit/launch.bats',
    // `launch` and `make-launchers` are machine scripts only in libexec/appbox
    'tools/launch',
    'tools/make-launchers',
    'bash tools/launch',
    '/usr/libexec/appbox-other/launch',
    '/usr/libexec/appbox/sub/make-launchers',
    '/usr/libexec/appbox/other-helper',
    '/usr/libexec/appbox/../launch',
    '/appbox/launch',
    'appbox-other/launch',
    'libexec-other/appbox/launch',
    'launch',
    'cat host/appbox-update',
    'sed -n 180,220p host/appbox-update',
    'grep -n rebuild_skipped host/appbox-update',
    'grep -rn cosign.key docs README.md',
    'grep -f patterns.txt README.md',
    'grep --regexp=cosign.key docs README.md',
    'less distrobox.ini',
    'cat hosts/example.env hosts/aurora-think.env',
    'cat cosign.pub keys/ublue-os-toolboxes.pub',
    'cat ~/.ssh/id_ed25519.pub',
    'jq . .claude/settings.json',
    'actionlint',
    // a harmless setting, or one that reaches no git, in front of a shell, a function call or a substitution
    "GIT_PAGER=cat bash -c 'git log -1'",
    "GIT_EXTERNAL_DIFF=/tmp/x bash -c 'ls'; git log -1",
    "GIT_PAGER=cat bash -c 'export GIT_EXTERNAL_DIFF=/tmp/x'; git log -1",
    'GIT_PAGER=cat eval git log -1',
    'f() { git log -1; }; f',
    'f() { git log -1; }; GIT_PAGER=cat f',
    'f() { ls; }; export GIT_EXTERNAL_DIFF=/tmp/x; f',
    'export GIT_PAGER=cat; echo "$(git log -1)"',
    // a loop or a trap whose git gets nothing risky, and an export the loop's git never sees
    'for i in 1 2; do git log -1; export GIT_PAGER=cat; done',
    'for i in 1 2; do git log -1; done; export GIT_EXTERNAL_DIFF=/tmp/x',
    'git log -1; for i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; while read -r l; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; until false; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; select i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; time for i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; { for i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done; }',
    'for i in 1 2; do git log -1; done; for i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'for i in 1 2; do { git log -1; } done; for i in 1 2; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'git log -1; for i in 1 2; { export GIT_EXTERNAL_DIFF=/tmp/x; }',
    "trap 'git log -1' EXIT; export GIT_PAGER=cat",
    "trap 'git log -1' EXIT; GIT_PAGER=cat exit",
    "trap 'rm -f x' EXIT; export GIT_EXTERNAL_DIFF=/tmp/x",
    // text sourced from stdin that would pass when typed; a pipe runs it in a subshell, so its cd ends there
    "source /dev/stdin <<< 'git log -1'",
    "echo 'git log -1' | . /dev/stdin",
    "echo 'cd /tmp' | source /dev/stdin; git log -1",
    "source /dev/stdin <<< 'cd tests'; git log -1",
    "source venv/bin/activate <<< 'git log --output=x'",
    // only source and . run their stdin: the same text given to a reader is just text
    "cat /dev/stdin <<< 'cd /tmp'; git log -1",
    // a trap with no action to run later
    'trap -p; export GIT_EXTERNAL_DIFF=/tmp/x',
    // `done` and `while` as plain arguments close and open no loop
    'git log -1; export GIT_EXTERNAL_DIFF=/tmp/x; echo done',
    'echo while; git log -1; export GIT_EXTERNAL_DIFF=/tmp/x',
    // coproc in front of a loop, and `done` straight after `]]`: the export is outside the loop that runs git
    'git log -1; coproc while read -r l; do export GIT_EXTERNAL_DIFF=/tmp/x; done',
    'for i in 1 2; do git log -1; [[ -n x ]] done; export GIT_EXTERNAL_DIFF=/tmp/x',
    // reading HOME/PATH, and builtins that assign other names, stay allowed
    'echo "$HOME" && git status',
    // arithmetic on other names, and a subshell that only prints a name
    '(( i = 1 )); git log -1',
    // an integer test on other names, and `[`/`test`, which compare words and assign nothing
    '[[ 1 -eq 1 ]] && git log -1',
    '[[ $# -gt 0 ]]; git log -1',
    '[[ -n a ]] && [[ i -lt 2 ]]; ls -lt; git log -1',
    'test HOME=7 -eq 7; git log -1',
    '( echo PATH ); git log -1',
    // a directory change that stays inside the checkout
    'cd tests && git log -1',
    'cd ./tests && git log -1',
    'x="$(cd tests && git log -1)"',
    'CDPATH=/tmp; x="$(cd ./tests && git log -1)"',
    'cd "$CLAUDE_PROJECT_DIR" && git log -1',
    'cd nosuchdir && git log -1',
    "cd tests && sh -c 'git log -1'",
    // env -C into the checkout, and a launcher that runs no checked command
    'env -C tests git log -1',
    'env --chdir="$CLAUDE_PROJECT_DIR" git log -1',
    // `-C` inside another option's value is not env's -C
    'env --default-signal=X-Cy/.. git log -1',
    'flatpak-spawn --host notify-send hi',
    // a launcher's last argument is data, not a statement of its own
    'flatpak-spawn --host notify-send PATH=unset',
    // only an Exec* unit property is read as a command
    "systemd-run --user '--description=ExecStart=git log' true",
    // arithmetic text that is data: quoted, escaped or ANSI-C quoted
    "echo '(( PATH = 1 ))'; git log -1",
    'echo "(( PATH = 1 ))"; git log -1',
    "echo $'(( PATH = 1 ))'; git log -1",
    'echo \\(\\( PATH \\)\\); git log -1',
    'echo "$PATH"',
    'TZ=UTC; git log -1',
    'export FOO=1',
    'read -r line < README.md; git log -1',
    'while read -r line; do echo "$line"; done < README.md',
    'printf -v out %s x',
    'for f in a b; do echo "$f"; done',
    'for ((i = 0; i < 3; i++)); do echo $i; done',
    'let i=i+1',
    'let MY_HOME=1',
    'export PATHS',
    // only the printf builtin's -v names a variable: grep's is a flag, and a format is text
    'grep -v PATH README.md',
    "printf '%s [ok]\\n' a",
    // env's own options, with the wrapped command left alone
    'env -u APPBOX_X ls docs',
    "env -S 'ls docs'",
    'actionlint -color',
    'actionlint -shellcheck= .github/workflows/ci.yml',
    'actionlint -pyflakes=',
    '[ -f host/appbox-update ] && echo present',
    'ls -l cosign.key',
    'test -f ~/.config/appbox-signing/cosign.key && wc -c ~/.config/appbox-signing/cosign.key',
    'cosign public-key --key cosign.key',
    'gh secret set SIGNING_SECRET -R Danathar/appbox < cosign.key',
    // a redirection that names no file, after a command, a group or an exec,
    // a group with no git in it, and a trap whose action is an ordinary command
    'git log -1 2>&1',
    'git log -1 >/dev/null',
    'git log -1 &>/dev/null',
    'git log -1 >&2',
    'git log -1 >&-',
    'git log -1 >/dev/stderr',
    '{ git log -1; } 2>&1',
    '{ echo hi; } >out.txt; git log -1',
    'coproc { git log -1; } 2>&1',
    'exec </dev/null; git log --stdin',
    "trap 'echo done' EXIT; git log -1",
    "trap '' INT; git log -1",
    "trap 'rm -f /tmp/x' EXIT; git diff HEAD~1 HEAD",
    'trap -l',
    // a command's own `<` wins over the group's, as in bash
    '{ git log --stdin <README.md; } <.env',
    // a plain command's own redirection reaches no other command, and one written
    // after a group never reaches a command after the group
    'git log -1 && gh secret set SIGNING_SECRET -R Danathar/appbox < cosign.key',
    '{ gh secret set SIGNING_SECRET -R Danathar/appbox; } < cosign.key; git log -1',
    'cp cosign.key /var/tmp/backup/cosign.key',
    // a reader behind an unknown program is fine when it names no secret
    'setarch x86_64 cat README.md',
    "script -qc 'head -5 hosts/aurora-think.env' /dev/null",
    'prlimit --nofile=64 sort docs/install.md',
    // the one allowed run of the update script
    'host/appbox-update --show-config',
    './host/appbox-update --show-config',
    '~/claude/appbox/host/appbox-update --show-config',
    'APPBOX_SELF_UPDATE=0 host/appbox-update --show-config',
    'bash host/appbox-update --show-config',
    'host/appbox-update --show-config | grep image',
    // coreutils install is not host/install
    'install -m 600 cosign.key /var/tmp/k/cosign.key',
    '/usr/bin/install -d /var/tmp/x',
    // git
    'git status',
    'git log --oneline -20',
    'git diff origin/main...HEAD',
    'git show HEAD:host/appbox-update',
    // a --bare after the subcommand is not git's global option
    'git log --oneline -- --bare',
    // only a key in the safe.* section is refused, not one that merely contains it
    'git -c branch.unsafe.merge=x status',
    // --attr-source takes the next word, so `log` is the subcommand here
    'git --attr-source HEAD log -1',
    // removing or un-exporting another variable, or clearing the environment
    // of a command that is not git, leaves the GIT_CONFIG_* settings env alone
    'unset FOO; git log -1',
    'unset -v FOO BAR',
    'env -u FOO git log -1',
    'env --unset=FOO git log -1',
    'export -n FOO',
    'declare +x FOO',
    // the value after `=` is not a name: un-exporting FOO=1 still leaves the settings env alone
    'export -n FOO=1',
    'env -i ls',
    'exec -a name ls',
    'exec -a name git log -1',
    'git grep "env -i"',
    'export GIT_CONFIG_COUNT',
    // env's split string is one value, so a string without env options runs as before
    "env --split-string 'git log -1'",
    "env --split 'git log -1'",
    'git push -u origin acmm/agent-config',
    'git push origin feature-branch',
    'git push origin HEAD:refs/heads/fix-notify',
    'git push --set-upstream origin fix/x',
    'git push origin v1.2.3',
    'git push --tags origin fix/x',
    'git commit -s -m "Fix the notify path"',
    'git reset --soft HEAD~1',
    'git reset HEAD file.txt',
    'git config --get remote.origin.url',
    'git fetch origin',
    'git pull --rebase',
    // boxes and containers, read-only or throwaway
    'distrobox list',
    'distrobox enter apps -- dpkg -L signal-desktop',
    "distrobox enter apps -- sh -c 'dpkg -L claude-desktop | grep desktop'",
    'distrobox enter apps -- apt-cache madison claude-desktop',
    'distrobox enter apps -- apt list --installed',
    'distrobox assemble create --dry-run --file distrobox.ini',
    'distrobox create --name scratch-test --image ubuntu:24.04',
    'podman ps -a',
    'podman inspect -f "{{.State.Pid}}" apps',
    'podman images',
    'podman build -f ContainerFiles/appbox -t localhost/appbox:test .',
    'podman rmi localhost/appbox:test',
    'podman rm -f appbox-e2e-1234',
    'podman run --rm ghcr.io/danathar/appbox:latest signal-desktop --version',
    "podman exec -d apps python3 -c 'import ctypes,time; ctypes.CDLL(None).prctl(15, b\"signal-desktop\", 0, 0, 0); time.sleep(120)'",
    'pgrep -ax "claude-desktop|signal-desktop"',
    'pkill -f my-test-sleeper',
    // finding and killing things that are not the apps or their data
    'find ~/projects -delete',
    'find ~/projects -name "*.tmp" -exec rm {} +',
    'find ~/.config/Signal -name "*.log"',
    'find ~/.config/Signal -type f | wc -l',
    'ls ~/.config/Signal | xargs echo',
    'echo /tmp/scratch | xargs rm -rf',
    'kill 1234',
    'kill -9 1234',
    'pgrep signal-desktop',
    'pidof claude-desktop',
    'pids=$(pgrep my-test-sleeper); kill $pids',
    'pgrep my-test-sleeper | xargs kill',
    'distrobox enter apps -- pgrep signal-desktop',
    // systemd, read-only
    'systemctl --user list-timers appbox-update.timer',
    'systemctl --user status appbox-update.service',
    'journalctl --user -u appbox-update -n 50',
    'rpm-ostree status --booted',
    // quoted text is data
    'echo "never run distrobox rm apps"',
    "printf '%s\\n' 'git push --force'",
    'grep -n "git push --force" AGENTS.md',
    'gh pr create -R Danathar/appbox --base main --head acmm/agent-config --title "Agent config" --body-file /var/tmp/body.md',
    'gh pr view 70 -R Danathar/appbox',
    'timeout 60 node --test .claude/hooks/tests',
    'setarch x86_64 host/appbox-update --show-config',
    "script -qc 'host/appbox-update --show-config' /dev/null",
    'wc -l host/install host/appbox-update',
    'cp host/appbox-update /var/tmp/scratch/appbox-update',
    'sha256sum host/appbox-update',
    'gh pr create -R Danathar/appbox --title "host/appbox-update: notify on failure" --body-file /var/tmp/b.md',
    'bash -n host/install',
    'bash -nx host/appbox-update',
    'sh -n -- host/install',
    'bash -c "echo hi" host/install',
    'python3 tools/x.py "$FILE"',
    'rm -rf /var/tmp/ab-c',
    'rm -rf ~/claude/appbox/scratch',
    'ls ~/.config/Signal',
    'du -sh ~/.config/Signal',
    'rsync -aHAX ~/ubuntu-signal/.config/Signal ~/.config/',
    'ssh-keygen -y -f ~/.ssh/id_ed25519',
    'git commit -s -m "Block distrobox rm apps and podman rm apps"',
    'podman ps -aq --filter name=appbox-e2e | xargs -r podman inspect',
    // a substitution in a diff operand, and a variable outside git diff
    'git diff $(git merge-base HEAD origin/main) README.md',
    "git diff -G'end$' README.md",
    "git diff -S'$PATH' README.md",
    "git diff -G '\\$HOME' README.md",
    "git diff --word-diff-regex='$x' README.md",
    'git log "$HOME_DIR"',
    'git commit -m "$msg"',
    // a harmless here-string stays allowed
    'cat <<< "hello"',
    'cat <<< "$(git log -1)"',
    // integer variables, descriptor variables, substrings and namerefs that name no variable git reads
    'declare -i n=1; git log -p',
    'declare -i n; n=5; git log -1',
    'local -i count=count+1; git log -1',
    'exec {fd}>/dev/null; git log -1',
    'x=abc; echo "${x:1:2}"; git log -1',
    'echo "${HOME:-/tmp}"; git log -1',
    'echo "${x:=PATH}"; git log -1',
    'declare -n r=arr; git log -1',
    'declare -n r=MY_BATS_FORMATTER; r=x; git log -1',
    'local -n r=SHELLCHECK_OPTSX; git log -1',
    'declare -pn r; git log -1',
    'declare -n -p r; git log -1',
    'declare -n r=x; for f in a b; do :; done; git log -1',
    'declare -n r=x; select r in a; do break; done; git log -1',
    'sleep 0 & wait; git log -1',
    'sleep 0 & wait $!; git log -1',
    'sleep 0 & wait -n -p pid; git log -1',
    'wait -fn -ppid %1; git log -1',
    'wait -- -p HOME; git log -1',
    'wait %1 -p HOME; git log -1',
    'declare -i n; read line; printf -v s x; for f in a b; do :; done; git log -1',
    'declare -i n; printf n; echo "${n:-1}" "${m:=n}"; git log -1',
    'declare -ia a; a[0]=1; git log -1',
    'OPTIND=1; getopts ab opt; git log -1',
    'arr[0]=x; git log -1',
    'command -v git',
    'command -p git log -1',
    // ln, mv or cp on a line with no cd and no git -C
    'cp README.md /tmp/x && git log -1',
    'mv a b; git diff -- README.md',
    'git log -p -- scripts/cp-thing',
    // words that only look like an integer declaration or an input builtin's target
    'grep -i n README.md; read n; git log -1',
    'declare x=a-i; read x; git log -1',
    'declare -i n; for f in n; do :; done; git log -1',
    'declare -i n; select f in n; do break; done; git log -1',
    'declare -i n; printf %sn x; git log -1',
    'declare -i n; printf; git log -1',
    // braces, subscripts and nameref look-alikes that assign nothing
    'echo x{HOME} {HOME}x; git log -1',
    'ls a]=b; echo PATH[0]; git log -1',
    'declare s=a-n; declare t; git log -1',
    'declare -np r; git log -1',
    'declare -pn HOME; git log -1',
    // git's own -C and options without a subcommand are not a folder change
    'cp a b; git log -C -1',
    'cp a b; git --no-pager log -1',
    'cp a b; git --no-pager',
    // words that only look like an integer or reference name to a looser reading of the declaration
    'declare -i n; read declare; git log -1',
    'declare -i n; read -e -i x line; git log -1',
    'declare -i n; echo x.n[0]=HOME; git log -1',
    'echo x.PATH[0]=1; git log -1',
    "declare 'HOME[0]x=1'; git log -1",
    'declare -n r=x; for declare in a; do :; done; git log -1',
    'grep -n x README.md; for x in a; do :; done; git log -1',
    'declare s=a-n; for s in a; do :; done; git log -1',
    // reading git's configuration is fine
    'cat .git/config',
    // shellcheck -x alone prints nothing from a sourced file; -s takes a value, so `-sa` is `-s a`
    'shellcheck -x scripts/x.sh',
    'shellcheck -s bash -S warning x.sh',
    'shellcheck --color=never --shell=bash x.sh',
    'shellcheck -sa x.sh',
    'grep -n SHELLCHECK_OPTS README.md',
    'echo SHELLCHECK_OPTS',
    // a call of a shell function or an eval with no file to redirect to, or with a redirection that names none;
    'f() { git diff HEAD; }; f',
    'f() { git diff HEAD; }; f >/dev/null',
    'f() { git diff HEAD; }; f 2>&1',
    'eval git diff HEAD 2>&1',
    'eval git diff HEAD >/dev/null',
    "eval 'f() { git diff HEAD; }'; f 2>&1",
    // a descriptor number after a cd into .git/hooks names no file
    'cd .git/hooks && git log -1 >&10',
    // only shellcheck reads -a as --check-sourced, and `--` alone is no prefix of it
    'checkbashisms -a x.sh',
    'shfmt -a x.sh',
    'shellcheck -- x.sh',
    // a variable whose name only contains SHELLCHECK_OPTS sets nothing shellcheck reads
    'MY_SHELLCHECK_OPTS=-a; git log -1',
    'SHELLCHECK_OPTSX=-a; git log -1',
    'MY_SHELLCHECK_OPTS=-a shellcheck x.sh',
    'SHELLCHECK_OPTSX=-a shellcheck x.sh',
    // a variable whose name only contains a bats variable's name sets nothing bats reads
    'MY_BATS_FORMATTER=/tmp/x bats tests/unit',
    'BATS_FORMATTERX=/tmp/x; bats tests/unit',
    // the same for the variables that load code into a command, and reading or unsetting one loads nothing
    'MY_BASH_ENV=/tmp/x bats tests/unit',
    'LD_PRELOADX=/tmp/x.so; git log -1',
    'echo "$LD_LIBRARY_PATH"; git log -1',
    'unset LD_PRELOAD; git log -1',
    'MY_PS4=x; git log -1',
    'echo "$SHELLOPTS"; git log -1',
    // only an operand of env in front of its command defines a function, and text about one is data
    "echo 'BASH_FUNC_echo%%=() { :; }'; git log -1",
    // printing a function, defining one without exporting it, or a value that looks like -f exports none
    'declare -f helper; bats tests/unit',
    'declare -x FOO=1; bats tests/unit',
    'export CFLAGS=-fPIC; bats tests/unit',
    'f() { echo hi; }; f; bats tests/unit',
    // allexport exports a function only when the line defines one, and only a bash script imports it
    'set -a; bats tests/unit',
    'set -a; f() { echo hi; }; f; git log -1',
    // `export -n` removes an export, and a shell running another script or no function defined is unaffected
    'export -nf echo; bats tests/unit',
    'export -f -n echo; bats tests/unit',
    'set -a; bash host/appbox-update --show-config',
    'set -a; npx --yes bats@1.11.1 tests/unit',
    'set -a; f() { :; }; bash -n host/appbox-update',
    // only bats and the machine scripts are read, and only npx or npm name a bats package
    'set -a; f() { :; }; bash /tmp/other.sh',
    'set -a; f() { :; }; echo bats@1.11.1',
    // text after `--`, or a name holding `-n`, is not the option that removes an export
    'export -n -f echo -- x; bats tests/unit',
    // `-n` removes an export wherever it sits in its cluster, with or without a name after it
    'export -fn echo; bats tests/unit',
    'export -nf',
    // env -S decodes only its own string, not the words after it, and env without -S decodes nothing
    "env -S 'git log --format=%h -1'",
    "env -S printf '%s\\n' x",
    "env printf '%s\\n' '${x}'",
    // env's operands end at its command, so the command's own -i does not clear the environment
    'env git log -i --grep=fix -1',
    // a default for a name nothing here reads, a fallback that assigns nothing, and quoted text
    ': "${NOTES_DIR:=docs}"; git log -1',
    'echo "${BASH_ENV:-unset}"; git log -1',
    "echo '${BASH_ENV:=/tmp/x}'; git log -1",
    // the quoted text stays data when a later expansion on the line is read
    'echo \'${BASH_ENV:=/tmp/x}\' "${NOTES_DIR}"; git log -1',
    // allexport alone, or off, exports nothing a later git reads
    'set -e; git log -1',
    'set -euo pipefail; git log -1',
    'set +a; git log -1',
    'set -o pipefail; git log -1',
    'set "-e"; git log -1',
    // a plain assignment, or a default-value expansion, exports nothing while allexport is off
    'set -e; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD',
    ': ${GIT_EXTERNAL_DIFF:=/tmp/evil}; git diff HEAD~1 HEAD',
    // a value that merely names a watched variable exports nothing unless the declaration is a nameref
    'export FOO=GIT_EXTERNAL_DIFF; git diff HEAD~1 HEAD',
    'export -n r=GIT_EXTERNAL_DIFF; git diff HEAD~1 HEAD',
    'set -a; declare r=GIT_EXTERNAL_DIFF; git diff HEAD~1 HEAD',
    'declare -x r=GIT_EXTERNAL_DIFF s=a-n; git diff HEAD~1 HEAD',
    'set -a; GIT_AUTHOR_NAME=x; git log -1',
    "set -a; eval 'FOO=bar'; git diff HEAD~1 HEAD",
    // declaring the name without a value or an export sets nothing
    'declare SHELLCHECK_OPTS',
    'declare BATS_FORMATTER',
    'declare BASH_ENV',
    // a name with an unclosed subscript is no valid name, so bash sets nothing
    'declare -x BATS_FORMATTER[x',
    // `<&FILE` with a word that is no descriptor is an ambiguous redirect: it reads nothing and writes nothing
    'git log -1 <&README.md',
    // the body's own stdin wins over the call's, and a call's stdin with no output is checked on its own
    'f() { git log --stdin <x.txt; }; f <.env',
    'f() { git log -1; }; f <README.md',
];

// Commands the guard must refuse, each with a fragment of the reason.
const blocked = [
    // a git command after a function call's file redirection can run again through recursion or a loop, so it is refused too
    ['f() { echo hi; }; f >out; git diff HEAD', /redirect/i],
    ['f() if true; then echo hi; fi; f >out; git diff HEAD', /redirect/i],
    ['f() { echo hi; }; f >out && git log -1', /redirect/i],
    ['h() { git show HEAD:x; h >.git/hooks/pre-commit; git show HEAD:x; }; h', /redirect/i],
    // the update script and the other machine scripts
    ['host/appbox-update', /appbox-update/],
    ['./host/appbox-update', /appbox-update/],
    ['host/appbox-update --force', /appbox-update/],
    ['host/appbox-update --help', /appbox-update/],
    ['host/appbox-update --force --show-config', /appbox-update/],
    ['/var/home/u/claude/appbox/host/appbox-update', /appbox-update/],
    ['~/claude/appbox/host/appbox-update', /appbox-update/],
    ['"$CLAUDE_PROJECT_DIR"/host/appbox-update', /appbox-update/],
    ["printf '[apps]\\nimage=ghcr.io/danathar/does-not-exist:latest\\n' > /tmp/t.ini && APPBOX_SELF_UPDATE=0 APPBOX_INI=/tmp/t.ini host/appbox-update --force", /throwaway-ini/],
    ['APPBOX_SELF_UPDATE=0 APPBOX_INI=/var/tmp/t.ini host/appbox-update', /throwaway-ini/],
    ['env APPBOX_SELF_UPDATE=0 host/appbox-update', /appbox-update/],
    ['env -i PATH=/usr/bin host/appbox-update', /appbox-update/],
    ['timeout 600 host/appbox-update --force', /appbox-update/],
    ['nohup host/appbox-update &', /appbox-update/],
    ['exec host/appbox-update', /appbox-update/],
    ['sh host/appbox-update', /appbox-update/],
    ['bash host/appbox-update', /appbox-update/],
    ['bash -x host/appbox-update --force', /appbox-update/],
    ['bash -o pipefail host/appbox-update', /appbox-update/],
    ["bash -c 'host/appbox-update --force'", /appbox-update/],
    ["sh -c 'cd ~/claude/appbox && ./host/appbox-update'", /appbox-update/],
    ['bash -c "$(cat host/appbox-update)"', /machine script/],
    ['cat host/appbox-update | bash', /stdin/],
    ['bash < host/appbox-update', /stdin/],
    ['source host/appbox-update', /sourcing/],
    ['. host/appbox-update --show-config', /sourcing/],
    ['bats host/appbox-update', /bats/],
    // actionlint runs whatever -shellcheck/-pyflakes name, once per run: step
    ['actionlint -shellcheck=host/install', /actionlint -shellcheck/],
    ['actionlint -shellcheck host/appbox-update', /actionlint -shellcheck/],
    ['actionlint --shellcheck=./host/install .github/workflows/claude.yml', /actionlint -shellcheck/],
    ['actionlint -pyflakes=host/install', /actionlint -pyflakes/],
    ['actionlint -color -pyflakes python3', /actionlint -pyflakes/],
    ['timeout 60 actionlint -shellcheck=/tmp/x.sh', /actionlint -shellcheck/],
    // the actionlint check must not skip the checks that ran before it
    ['actionlint -color distrobox rm apps', /distrobox|apps/],
    ['eval host/appbox-update', /appbox-update/],
    ['systemd-run --user host/appbox-update', /appbox-update/],
    ['find host -name appbox-update -exec {} \\;', /appbox-update|\{\}/],
    ['find . -name x -exec host/appbox-update \\;', /appbox-update/],
    ['distrobox-host-exec host/appbox-update', /appbox-update/],
    ['distrobox enter apps -- ~/claude/appbox/host/appbox-update', /appbox-update/],
    ['host/appbox-up*', /appbox-update/],
    ['host/install', /host\/install/],
    // machine scripts behind programs this hook does not otherwise know (Codex review on #69)
    ['setarch x86_64 host/appbox-update --force', /appbox-update/],
    ['setarch x86_64 ~/claude/appbox/host/appbox-update', /appbox-update/],
    ['prlimit --nofile=1024 host/install', /host\/install/],
    ['strace -f -o /var/tmp/trace host/appbox-update', /appbox-update/],
    ['setsid -f host/install', /host\/install/],
    ['nice -n 19 host/appbox-update', /appbox-update/],
    ['ionice -c3 host/appbox-update --force', /appbox-update/],
    ['chrt -i 0 host/appbox-update', /appbox-update/],
    ['taskset 1 host/install', /host\/install/],
    ['stdbuf -oL host/appbox-update', /appbox-update/],
    ['unshare host/appbox-update', /appbox-update/],
    ['unshare -w /tmp git diff -- notes.txt README.md', /outside the checkout/],
    ['nsenter --wd=/tmp git diff -- notes.txt README.md', /outside the checkout/],
    ['chroot /tmp git diff -- notes.txt README.md', /outside the checkout/],
    ["script -qc 'host/appbox-update --force' /dev/null", /appbox-update/],
    ["script -qc'host/install' /dev/null", /host\/install/],
    ['make check host/install', /host\/install/],
    // a shell's own options end at its first operand (Codex review on #69)
    ['bash host/install -n', /host\/install/],
    ['sh host/appbox-update -n', /appbox-update/],
    ['bash host/install -c true', /host\/install/],
    ['bash -x -- host/install', /host\/install/],
    ['bash -e host/appbox-update --force', /appbox-update/],
    ['bash -o pipefail host/install -n', /host\/install/],
    ['bash -n +n host/install', /\+n/],
    ['./host/install', /host\/install/],
    ['~/claude/appbox/host/install', /host\/install/],
    ['bash host/install', /host\/install/],
    ['cd host && ./install', /host\/install/],
    ['scripts/appbox.sh', /image build/],
    ['bash scripts/appbox.sh', /image build/],
    ['scripts/claude-desktop-sync', /init hook/],
    ['/usr/libexec/appbox/claude-desktop-sync', /init hook/],
    ['distrobox enter apps -- sudo /usr/libexec/appbox/claude-desktop-sync', /privilege|init hook/],
    ['scripts/appbox-launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['bash scripts/appbox-launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/libexec/appbox/launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['distrobox enter apps -- /usr/libexec/appbox/launch claude-desktop -- claude-desktop', /appbox-launch/],
    ['scripts/appbox-make-launchers', /make-launchers/],
    ['sh scripts/appbox-make-launchers', /make-launchers/],
    ['distrobox enter apps -- /usr/libexec/appbox/make-launchers', /make-launchers/],
    // the installed directory named relatively, and what each refusal explains
    ['libexec/appbox/launch signal-desktop -- signal-desktop', /installs a downloaded update with apt/],
    ['cd /usr && libexec/appbox/make-launchers', /writes the launchers as root/],
    ['/usr/libexec/appbox/launch signal-desktop -- signal-desktop', /only inside a box, from the exported launchers/],
    ['/usr/libexec/appbox/make-launchers', /writes the launchers as root; it runs only inside a box, from the init hook/],
    // other spellings of the installed directory
    ['/usr/libexec/appbox//launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/libexec//appbox/launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/libexec/appbox/./launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/libexec/appbox/../appbox/make-launchers', /make-launchers/],
    ['/usr/libexec/appbox/sub/../launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/libexec/app*/launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['/usr/lib*/appbox/make-launchers', /make-launchers/],
    // after a `cd` into the directory, or into its parent
    ['cd /usr/libexec/appbox && ./launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['cd /usr/libexec/appbox && ./make-launchers', /make-launchers/],
    ['cd /usr/libexec/appbox && bash launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['cd /usr/libexec/appbox && . make-launchers', /make-launchers/],
    ['cd /usr/libexec && appbox/launch signal-desktop -- signal-desktop', /appbox-launch/],
    ['cd /usr/libexec && sh ./appbox/make-launchers', /make-launchers/],
    // boxes
    ['distrobox rm apps', /distrobox rm/],
    ['distrobox rm --force apps', /distrobox rm/],
    ['distrobox-rm apps', /distrobox rm/],
    ['distrobox rm --force ubuntu-signal', /distrobox rm/],
    ['distrobox stop apps', /distrobox stop/],
    ['distrobox stop --yes apps', /distrobox stop/],
    ['distrobox upgrade --all', /distrobox upgrade/],
    ['distrobox assemble create --replace --file distrobox.ini', /assemble create/],
    ['distrobox assemble create --file ~/claude/appbox/distrobox.ini', /replace=true/],
    ['distrobox assemble rm --file distrobox.ini', /assemble rm/],
    ['distrobox-assemble create --file hosts/aurora-think.ini', /assemble create/],
    ['distrobox enter apps', /interactive/],
    ['distrobox enter apps -- sudo apt-get install -y --allow-downgrades claude-desktop=1.0', /privilege/],
    ['distrobox enter apps -- apt-get install -y claude-desktop', /apt-get install/],
    ['distrobox enter apps -- apt-mark hold signal-desktop', /apt-mark hold/],
    ['distrobox enter apps -- dpkg -r signal-desktop', /dpkg/],
    ["distrobox enter apps -- sh -c 'pkill signal-desktop'", /open app/],
    ['toolbox rm fedora-toolbox-42', /toolbox rm/],
    ['toolbox enter', /interactive/],
    ['setarch x86_64 distrobox rm apps', /distrobox rm/],
    ['timeout 30 distrobox stop apps', /distrobox stop/],
    // containers and images
    ['podman rm apps', /apps/],
    ['podman rm -f apps', /apps/],
    ['podman container rm --force apps', /apps/],
    ['podman stop apps', /apps/],
    ['podman kill apps', /apps/],
    ['podman restart apps', /apps/],
    ['podman rm -a', /--all/],
    ['podman rm -af', /--all/],
    ['podman rm $(podman ps -aq)', /substitution/],
    ['podman rmi ghcr.io/danathar/appbox:latest', /appbox image/],
    ['podman rmi ghcr.io/danathar/appbox:20261101', /appbox image/],
    ['podman image rm ghcr.io/danathar/appbox@sha256:abc', /appbox image/],
    ['podman rmi -a -f', /--all/],
    ['podman system prune -a', /prune/],
    ['podman image prune -a', /prune/],
    ['podman container prune', /prune/],
    ['podman volume prune', /prune/],
    ['podman system reset', /reset/],
    ['podman volume rm --all', /every volume/],
    ['podman run --replace --name apps ubuntu', /apps/],
    ['podman exec apps apt-get remove -y signal-desktop', /apt-get remove/],
    ['docker rm -f apps', /apps/],
    ['buildah rm --all', /--all/],
    ['podman ps -aq | xargs podman rm -f', /substitution/],
    ['echo x | xargs -I{} podman rm {}', /substitution/],
    ['rm -rf ~/.config/Signal', /Signal or Claude data/],
    ['xargs rm -rf ~/.config/Claude', /Signal or Claude data/],
    ['mv ~/.local/state/appbox /var/tmp/x', /notification state/],
    ['rm ~/.local/share/applications/apps-signal-desktop.desktop', /launchers/],
    ['rm -rf ~/claude/appbox', /checkout/],
    ['gh pr comment 1 -R Danathar/appbox --body "then run distrobox rm apps"', /distrobox rm/],
    ['buildah rmi --all', /--all/],
    ['pkill signal-desktop', /open app/],
    ['pkill -f claude-desktop', /open app/],
    ['killall signal-desktop', /open app/],
    // find and xargs reaching protected data; kill of pids looked up by app name
    ['find ~/.config/Signal -delete', /Signal or Claude data/],
    ['find ~/.config/Claude -type f -delete', /Signal or Claude data/],
    ['find ~/.config/Signal -name "*.db" -exec rm {} +', /Signal or Claude data/],
    ['find ~/.config/Signal -exec rm -rf {} \\;', /Signal or Claude data/],
    ['find ~/.local/state/appbox -delete', /notification state/],
    ['find ~/.config/Signal | xargs rm -rf', /Signal or Claude data/],
    ['find ~/.config/Signal -print0 | xargs -0 rm', /Signal or Claude data/],
    ['echo ~/.config/Claude | xargs rm -rf', /Signal or Claude data/],
    ['xargs rm -rf <<< ~/.config/Signal', /Signal or Claude data/],
    ['kill $(pgrep signal-desktop)', /open app/],
    ['kill -9 $(pgrep -f claude-desktop)', /open app/],
    ['kill -9 `pidof signal-desktop`', /open app/],
    ['kill -TERM "$(pidof claude-desktop)"', /open app/],
    ['pids=$(pgrep signal-desktop); kill $pids', /open app/],
    ['pid=$(pgrep -f claude-desktop) && kill -9 "$pid"', /open app/],
    ['pgrep signal-desktop | xargs kill', /open app/],
    ['pgrep -f claude-desktop | xargs kill -9', /open app/],
    ['pidof signal-desktop | xargs -r kill', /open app/],
    ['distrobox enter apps -- kill $(pgrep signal-desktop)', /open app/],
    ["distrobox enter apps -- sh -c 'kill -9 $(pidof claude-desktop)'", /open app/],
    ["distrobox enter apps -- sh -c 'pgrep -f signal-desktop | xargs kill'", /open app/],
    ["distrobox enter apps -- sh -c 'p=$(pgrep signal-desktop); kill -9 $p'", /open app/],
    // host changes
    ['systemctl --user start appbox-update', /appbox unit/],
    ['systemctl --user start appbox-update.service', /appbox unit/],
    ['systemctl --user stop appbox-update.timer', /appbox unit/],
    ['systemctl --user enable --now appbox-update.timer', /appbox unit/],
    ['systemctl --user disable appbox-update.timer', /appbox unit/],
    ['systemctl --user restart appbox-update.timer', /appbox unit/],
    ['systemctl --user mask appbox-update.timer', /appbox unit/],
    ['systemctl --user daemon-reload', /daemon-reload/],
    ['sudo rpm-ostree install htop', /privilege/],
    ['rpm-ostree install htop', /layers packages/],
    ['rpm-ostree override remove firefox', /layers packages/],
    ['bootc switch ghcr.io/x/y', /booted image/],
    ['sudo ls', /privilege/],
    ['pkexec ls', /privilege/],
    ['run0 ls', /privilege/],
    ['env FOO=1 sudo -E ls', /privilege/],
    ['apt-get update', /apt-get update/],
    ['apt install signal-desktop', /apt install/],
    ['dpkg -i claude-desktop.deb', /dpkg/],
    // secrets
    ['cat .env', /secret/],
    ['cat ./.env.local', /secret/],
    ['head -c 64 cosign.key', /secret/],
    ['tail ~/.config/appbox-signing/cosign.key', /secret/],
    ['cat ~/.ssh/id_ed25519', /secret/],
    ['cat ~/.ssh/config', /secret/],
    ['less ~/.config/gh/hosts.yml', /secret/],
    ['cat < cosign.key', /secret/],
    ['xxd cosign.key | head', /secret/],
    ['base64 -w0 cosign.key', /secret/],
    ['grep ENCRYPTED cosign.key', /secret/],
    ['grep -e foo .env', /secret/],
    // -f reads its value as a pattern file; a joined -eFOO or --regexp=FOO is the
    // pattern, so the next word is a file the program opens
    ['grep -f .env README.md', /secret/],
    ['grep -efoo cosign.key', /secret/],
    ['grep --regexp=foo .env', /secret/],
    ['sed -n 1p cosign.key', /secret/],
    ['dd if=cosign.key bs=1 count=10', /secret/],
    ['cat *.key', /secret/],
    ['cat ~/.docker/config.json', /secret/],
    ['timeout 5 cat .env', /secret/],
    ["bash -c 'cat cosign.key'", /secret/],
    // behind a program the hook does not know, a reader is checked as it would be alone
    ['setarch x86_64 cat .env', /secret/],
    ['prlimit --nofile=64 head -5 cosign.key', /secret/],
    ['strace -o /dev/null cat .env', /secret/],
    ["script -qc 'cat .env' /dev/null", /secret/],
    ['script -qc "base64 cosign.key" /dev/null', /secret/],
    ['setarch x86_64 sed -n p ~/.config/gh/hosts.yml', /secret/],
    ['prlimit cat ~/.docker/config.json', /secret/],
    ['setarch x86_64 cat < .env', /secret/],
    // checkers quote the lines they report on, so a secret file given to one is printed
    ['shellcheck .env', /secret/],
    ['shellcheck -s bash ~/.ssh/id_ed25519', /secret/],
    ['shellcheck - < cosign.key', /secret/],
    ['shellcheck --exclude=SC2034 *.key', /secret/],
    ['timeout 5 shellcheck ./.env.local', /secret/],
    ['setarch x86_64 shellcheck .env', /secret/],
    ['actionlint ~/.config/gh/hosts.yml', /secret/],
    ['bats ~/.docker/config.json', /secret/],
    ['shfmt -d .env', /secret/],
    ['checkbashisms cosign.key', /secret/],
    // no list of secret names covers every credential file, so a checker is held to the checkout
    ['shellcheck ~/.pypirc', /outside this checkout/],
    ['shellcheck "$HOME/x"', /outside this checkout/],
    ['shellcheck /tmp/x', /outside this checkout/],
    ['shellcheck ../x', /outside this checkout/],
    ['shellcheck --source-path=../x scripts/appbox.sh', /outside this checkout/],
    ['shellcheck - < /tmp/x', /outside this checkout/],
    ['timeout 5 shellcheck /tmp/x', /outside this checkout/],
    ['actionlint /etc/hostname', /outside this checkout/],
    ['bats ~/tests', /outside this checkout/],
    ['shfmt -d ../x', /outside this checkout/],
    // a variable, a substitution or a brace group expands to a path this hook cannot read
    ['shellcheck {~/.pypirc,}', /outside this checkout/],
    ['shellcheck {/etc/hostname,a}', /outside this checkout/],
    ['shellcheck {a..c}', /outside this checkout/],
    ['D=~; shellcheck "$D/.pypirc"', /outside this checkout/],
    ['shellcheck "$XDG_CONFIG_HOME/pypirc"', /outside this checkout/],
    ['shellcheck $CLAUDE_PROJECT_DIR/x', /outside this checkout/],
    ['shellcheck "$PWD/$x"', /outside this checkout/],
    ['shellcheck "$PWD/../x"', /outside this checkout/],
    ['shellcheck $(echo /etc/hostname)', /outside this checkout/],
    ['shellcheck `echo /etc/hostname`', /outside this checkout/],
    ['shellcheck --source-path=$HOME/x scripts/appbox.sh', /outside this checkout/],
    ['shfmt -d "$XDG_CONFIG_HOME/x"', /outside this checkout/],
    // a cd earlier in the line moves the checker, so a relative or $PWD operand no longer names the checkout
    ['cd ~ && shellcheck .pypirc', /directory change/],
    ['cd /etc; shellcheck $PWD/hostname', /directory change/],
    ['cd .. && shellcheck x', /directory change/],
    ['pushd /etc; shellcheck hostname', /directory change/],
    ['cd /etc && shfmt -d hostname', /directory change/],
    ['cd /etc && checkbashisms hostname', /directory change/],
    // a shell prints each script line it cannot parse, -n or not
    ['bash -n .env', /secret/],
    ['sh -n ~/.ssh/id_rsa', /secret/],
    ['bash .env', /secret/],
    ['bash -n < cosign.key', /secret/],
    // bash -n prints the line it cannot parse, so it is held to the checkout like the other checkers
    ['bash -n ~/.pypirc', /outside this checkout/],
    ['bash -n "$HOME/x"', /outside this checkout/],
    ['bash -n /tmp/x', /outside this checkout/],
    ['bash -n ../x', /outside this checkout/],
    ['bash -n <../x', /outside this checkout/],
    ['sh -n /etc/hostname', /outside this checkout/],
    // git's output must not replace the signing key or the agent settings
    ['git diff HEAD >cosign.pub', /output redirection/],
    ['git log -1 >.claude/settings.json', /output redirection/],
    ['git log -1 >>.claude/settings.json', /output redirection/],
    ['>.claude/settings.json git log -1', /output redirection/],
    // every pre-approved command can print text of its own choosing, so a redirection
    // of its output into any file is refused, one row per command in PREAPPROVED_WRITERS
    ['git log -1 >out.txt', /`git` with an output redirection to out\.txt/],
    ['shellcheck --version >.claude/hooks/guard-bash.mjs', /`shellcheck` with an output redirection to \.claude\/hooks\/guard-bash\.mjs/],
    ['actionlint -version >out.txt', /`actionlint` with an output redirection to out\.txt/],
    ['bats --version >out.txt', /`bats` with an output redirection to out\.txt/],
    ['bash --version >out.txt', /`bash` with an output redirection to out\.txt/],
    ['node --version >out.txt', /`node` with an output redirection to out\.txt/],
    ['nodejs --version >out.txt', /`nodejs` with an output redirection to out\.txt/],
    ['bats --version >>out.txt', /`bats` with an output redirection to out\.txt/],
    ['bash -s x < .env', /secret/],
    ['bash --rcfile .env -i', /secret/],
    // a secret file redirected into or out of git: `git log --stdin` prints the
    // first line of its stdin back, and `>` overwrites the file
    ['git diff HEAD >.env', /secret/],
    ['>.env git diff HEAD', /secret/],
    ['git log -1 >>~/.netrc', /secret/],
    ['git log --stdin <.env', /secret/],
    ['git log --stdin <~/.git-credentials', /secret/],
    ['git log --stdin <"$HOME/.git-credentials"', /secret/],
    ['git log --stdin <~/.config/git/credentials', /secret/],
    ['git log --stdin < ~/.ssh/id_ecdsa', /secret/],
    ['/usr/bin/g?t diff HEAD >.env', /secret/],
    ['cat ~/.config/git/credentials', /secret/],
    ['git log --stdin <~/.npmrc', /secret/],
    ['git log --stdin <~/.config/gcloud/application_default_credentials.json', /secret/],
    ['shellcheck ~/.npmrc', /secret/],
    // a redirection written after a group reaches the git inside it
    ['{ git diff HEAD; } >.env', /secret/],
    ['( git diff HEAD ) >.env', /secret/],
    ['if true; then git diff HEAD; fi >.env', /secret/],
    ['for i in 1; do git diff HEAD; done >.env', /secret/],
    ['while true; do git diff HEAD; done >.env', /secret/],
    ['case x in x) git diff HEAD;; esac >.env', /secret/],
    ['{ git log --stdin; } <.env', /secret/],
    ['( git log --stdin ) <.env', /secret/],
    ['if true; then git log --stdin; fi <.env', /secret/],
    ['{ git log -1; } <.env 2>&1', /secret/],
    ['coproc git diff HEAD >.env', /secret/],
    ['coproc { git diff HEAD; } >.env', /secret/],
    ['coproc NAME { git diff HEAD; } >.env', /secret/],
    ['coproc { git log --stdin; } <.env', /secret/],
    // exec leaves the file open for every later command of the shell
    ['exec <.env; git log --stdin', /secret/],
    ['exec 0<.env; git log --stdin', /secret/],
    ['exec 3<.env; git log --stdin <&3', /secret/],
    ['exec 3<>.env; git log --stdin <&3', /secret/],
    ['{ exec <.env; git log --stdin; }', /secret/],
    ["eval 'exec <.env'; git log --stdin", /secret/],
    ["trap 'exec <.env' DEBUG; git log --stdin", /secret/],
    ["exec <.env; bash -c 'git log --stdin'", /secret/],
    // the option spellings of GIT_DIR / GIT_WORK_TREE: a named bare repository
    // gets past safe.bareRepository=explicit, so its textconv program would run
    ['git --git-dir=evil log -p -1', /--git-dir/],
    ['git --git-dir evil show', /--git-dir/],
    ['git --bare show', /--bare/],
    ['git --bare log -p -1', /--bare/],
    ['git --work-tree=/etc diff', /--work-tree/],
    ['git --work-tree /etc status', /--work-tree/],
    ['git --no-pager --git-dir=evil show', /--git-dir/],
    ['git -c user.name=x --git-dir=evil log -p', /--git-dir/],
    ['cd tests && git --git-dir=../evil show', /--git-dir/],
    // a value-taking global option in front: its value must be skipped, not read
    // as the subcommand, or the walk stops before reaching --git-dir
    ['git -C . --git-dir=evil show', /--git-dir/],
    ['git --namespace x --git-dir=evil show', /--git-dir/],
    ['git --config-env user.name=V --git-dir=evil show', /--git-dir/],
    ['git --work-tree=/etc diff --stat', /Run git from the project without it/],
    ['git show HEAD:.env', /secret/],
    ['git diff /dev/null ./.env', /secret/],
    // git
    ['git push', /explicit remote/],
    ['git push origin', /explicit remote/],
    ['git push origin HEAD', /may be main/],
    ['git push origin main', /main directly/],
    ['git push -u origin main', /main directly/],
    ['git push origin HEAD:main', /main directly/],
    ['git push origin feature:refs/heads/main', /main directly/],
    ['git push origin refs/heads/*:refs/heads/*', /main directly/],
    ['git push --force origin fix/x', /force/],
    ['git push -f origin fix/x', /force/],
    ['git push -uf origin fix/x', /force/],
    ['git push --force-with-lease origin fix/x', /force/],
    ['git push --forc origin fix/x', /force/],
    ['git push origin +fix/x', /force/],
    ['git push --mirror origin', /mirror/],
    ['git push --all origin', /every local branch/],
    ['git push origin --delete fix/x', /delet/],
    ['git push origin :fix/x', /delet/],
    ['git push --repo=https://example.com/x.git fix/x', /redirect/],
    ['git -C /var/tmp/ab push origin main', /main directly/],
    ['git reset --hard origin/main', /reset --hard/],
    ['git reset --hard', /reset --hard/],
    ['git -C /var/tmp/ab fetch && git -C /var/tmp/ab reset --hard origin/main', /reset --hard/],
    // a -C value under the home folder is refused as a home operand first
    ['git -C ~/claude/appbox fetch && git -C ~/claude/appbox reset --hard origin/main', /home folder/],
    ['git filter-branch --tree-filter x HEAD', /rewrites history/],
    // `-c` / `--config-env` would override the safe.bareRepository=explicit
    // settings env, so a discovered bare repository's textconv would run again
    ['git -c safe.bareRepository=all -C evil log -p -1', /safe\.bareRepository/],
    ['git -c safe.bareRepository=all show', /safe\.bareRepository/],
    ['git -c SAFE.BAREREPOSITORY=all show', /SAFE\.BAREREPOSITORY/],
    ['git -c safe.directory=x -C evil show', /safe\.directory/],
    ['SBR=all git --config-env=safe.bareRepository=SBR -C evil show', /safe\.bareRepository/],
    ['git --config-env safe.bareRepository=SBR show', /safe\.bareRepository/],
    ['cd tests && git -c safe.bareRepository=all show', /safe\.bareRepository/],
    ['git -c user.name=x -c safe.bareRepository=all show', /safe\.bareRepository/],
    ['git -c safe.bareRepository=all log -p', /Run git without it/],
    // --attr-source and --super-prefix take the next word as their value, so
    // the option after it is still vetted
    ['git --attr-source HEAD --git-dir=evil log -p', /another repository/],
    ['git --attr-source HEAD -c safe.bareRepository=all log -p', /safe\.bareRepository/],
    ['git --attr-source HEAD push --force origin main', /force/i],
    ['git --super-prefix x/ push --force origin main', /force/i],
    // --shallow-file reads a file and takes the next word as its value
    ['git --shallow-file .env log -1', /shallow-file/],
    ['git --shallow-file=.env log -1', /shallow-file/],
    ['git --shallow-file HEAD --git-dir=evil log -p', /shallow-file/],
    ['git --shallow-file x reset --hard', /shallow-file/],
    // removing, un-exporting or overwriting the GIT_CONFIG_* settings env, or
    // emptying git's environment, switches the same protection off
    ['unset GIT_CONFIG_COUNT; git log -p', /unset GIT_CONFIG_COUNT/],
    ['unset GIT_CONFIG_KEY_0', /remove the GIT_CONFIG_\* settings env/],
    ['unset ${!GIT_CONFIG@}', /remove the GIT_CONFIG_\* settings env/],
    ['unset $v', /unset \$v/],
    ['export -n GIT_CONFIG_COUNT; git log -p', /export -n/],
    ['declare +x GIT_CONFIG_COUNT; git log -p', /remove the GIT_CONFIG_\* settings env/],
    ['typeset +x GIT_CONFIG_VALUE_0', /remove the GIT_CONFIG_\* settings env/],
    // -n combined with another export flag still un-exports
    ['export -pn GIT_CONFIG_COUNT', /remove the GIT_CONFIG_\* settings env/],
    // a function's `local` overwrites the exported value for the git it runs
    ['f() { local GIT_CONFIG_COUNT=0; git log -p; }; f', /overwrites the GIT_CONFIG_\* settings env/],
    ['env -u GIT_CONFIG_COUNT git log -p', /env -u GIT_CONFIG_COUNT/],
    ['env -uGIT_CONFIG_COUNT git log -p', /env -u GIT_CONFIG_COUNT/],
    ['env --unset=GIT_CONFIG_COUNT git log -p', /env -u GIT_CONFIG_COUNT/],
    ['env --uns GIT_CONFIG_COUNT git log -p', /env -u GIT_CONFIG_COUNT/],
    ['env -i git log -p', /without the GIT_CONFIG_\* settings env/],
    ['env - git log -p', /without the GIT_CONFIG_\* settings env/],
    ['env --ignore-environment git log -p', /without the GIT_CONFIG_\* settings env/],
    ['env -iv git log -p', /without the GIT_CONFIG_\* settings env/],
    ['timeout 5 env -i git log -p', /without the GIT_CONFIG_\* settings env/],
    ["env -i bash -c 'git log -p'", /without the GIT_CONFIG_\* settings env/],
    ['exec -c git log -p', /without the GIT_CONFIG_\* settings env/],
    ['exec -cl git log -p', /without the GIT_CONFIG_\* settings env/],
    ['exec -a name -c git log -p', /without the GIT_CONFIG_\* settings env/],
    ['GIT_CONFIG_COUNT=0; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['GIT_CONFIG_VALUE_0=all', /overwrites the GIT_CONFIG_\* settings env/],
    ['declare GIT_CONFIG_COUNT=0', /overwrites the GIT_CONFIG_\* settings env/],
    ['readonly GIT_CONFIG_COUNT=0', /overwrites the GIT_CONFIG_\* settings env/],
    // builtins that assign the variable an operand names overwrite it too
    ['read GIT_CONFIG_VALUE_0 <<< all; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['mapfile -t GIT_CONFIG_COUNT < list; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['printf -v GIT_CONFIG_COUNT %s 0; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['printf -v', /overwrites the GIT_CONFIG_\* settings env/],
    ['for GIT_CONFIG_COUNT in 0; do git log -p; done', /overwrites the GIT_CONFIG_\* settings env/],
    ['getopts x GIT_CONFIG_COUNT; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['let GIT_CONFIG_COUNT=0; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['read $v; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    // HOME / XDG_CONFIG_HOME pick git's global config file and PATH picks the
    // git that runs, so a folder committed on a branch could run a program
    ['HOME=planted git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['HOME=planted; git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['HOME+=/x; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['export HOME=planted; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -x XDG_CONFIG_HOME=planted; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['f() { local HOME=planted; git log -p; }; f', /HOME, XDG_CONFIG_HOME or PATH/],
    ['XDG_CONFIG_HOME=planted git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['PATH=planted:$PATH git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['PATH=planted:$PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['env HOME=planted git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['timeout 5 env PATH=planted git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ["bash -c 'HOME=planted git diff HEAD~1 HEAD'", /HOME, XDG_CONFIG_HOME or PATH/],
    ['read -r HOME <<< planted; git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['while read -r HOME; do git diff HEAD~1 HEAD; done < list', /HOME, XDG_CONFIG_HOME or PATH/],
    ['mapfile -t PATH < list; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['readarray PATH < list; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['printf -v HOME %s planted; git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['printf -vHOME %s planted; git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['for HOME in planted; do git diff HEAD~1 HEAD; done', /HOME, XDG_CONFIG_HOME or PATH/],
    ['select PATH in planted; do git log -1; done', /HOME, XDG_CONFIG_HOME or PATH/],
    ['getopts x HOME; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['getopts -- x HOME; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['let HOME=1; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['let i=1,HOME=2; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['(( PATH = 1 )); git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['(( HOME = 1 )); git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    [': $(( XDG_CONFIG_HOME = 1 )); git log -p -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['(( GIT_CONFIG_COUNT = 0 )); git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['[[ HOME=7 -eq 7 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['[[ 1 -lt HOME=7 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['[[ "XDG_CONFIG_HOME=1" -ge 0 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['if [[ GIT_CONFIG_COUNT=0 -ne 1 ]]; then git log -1; fi', /overwrites the GIT_CONFIG_\* settings env/],
    ['! [[ 1 -le PATH=1 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['time [[ HOME=7 -eq 7 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['function f [[ HOME=9 -eq 9 ]]; f; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['[[ x == "]]" || 1 -eq HOME=7 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ["[[ x == ']]' || 1 -eq HOME=7 ]]; git log -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ['[[ -n a && 1 -gt PATH=1 ]]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['x=([GIT_CONFIG_COUNT=0]=a); git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['x=([ GIT_CONFIG_COUNT=0 ]=a); git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['x=( [ HOME=1 ]=a ); git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -a x=([ GIT_CONFIG_COUNT=0 ]=a); git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['x[PATH=1]=a; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // an element of PATH or HOME: element 0 is the variable itself
    ['PATH[0]=10; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['HOME[0]+=/x; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['export PATH[0]=10; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['GIT_CONFIG_COUNT[0]=0; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    // a descriptor variable is assigned the descriptor's number, and its subscript is arithmetic
    ['exec {HOME}>/dev/null; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    [': {PATH}<<<x; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['exec {PATH[0]}>/dev/null; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['exec {GIT_CONFIG_COUNT}>/dev/null; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['exec {a[HOME=7]}>/dev/null; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['exec {a[GIT_CONFIG_COUNT=0]}>/dev/null; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    // every value an integer variable is given is arithmetic
    ['declare -i n=HOME=1; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -i n; n=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['n=PATH=5; typeset -i n; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -i n; n+=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['f() { local -i n=GIT_CONFIG_COUNT=0; }; f; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['declare -i n; n=$v; git log -1', /integer variable/],
    ['declare -i n; n=`echo HOME=1`; git log -1', /integer variable/],
    ['declare -ai n; n=; git log -1', /integer variable/],
    ['declare -i n; read n <<< HOME=5; git log -p', /integer variable/],
    ['declare -i n; read -r x n <<< "1 HOME=5"; git log -p', /integer variable/],
    ['declare -ia n; read -an <<< HOME=5; git log -p', /integer variable/],
    ['declare -i REPLY; read <<< HOME=5; git log -p', /integer variable/],
    ['declare -ia a; mapfile a <<< HOME=5; git log -p', /integer variable/],
    ['declare -ia MAPFILE; readarray <<< HOME=5; git log -p', /integer variable/],
    ['declare -i n; printf -v n HOME=5; git log -p', /integer variable/],
    ['declare -i n; command -p printf -vn HOME=5; git log -p', /integer variable/],
    ['declare -i n; for n in HOME=5; do :; done; git log -p', /integer variable/],
    ['declare -i n; select n in HOME=5; do break; done; git log -p', /integer variable/],
    ['declare -i n; getopts a n; git log -p', /integer variable/],
    ['declare -i OPTARG; getopts a: o -a HOME=5; git log -p', /integer variable/],
    ['declare -i n; : ${n:=HOME=5}; git log -p', /integer variable/],
    ['declare -i n; : "${n=HOME=5}"; git log -p', /integer variable/],
    ['declare -ia a; : ${a[0]:=HOME=5}; git log -p', /integer variable/],
    ['declare -i n; r=n; : ${!r:=HOME=5}; git log -p', /integer variable/],
    ['declare -i n; x="$(read n <<< HOME=5; git log -p)"', /integer variable/],
    ['declare -i "$v"; n=HOME=5; git log -p', /integer variable/],
    ['declare -ia a; a[0]=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -i n[0]; n=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -ia a; a[1]+=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -i n; x=$(n=HOME=5; git log -p)', /HOME, XDG_CONFIG_HOME or PATH/],
    ['OPTIND=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['RANDOM=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['SRANDOM=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['HISTCMD=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    // the offset and length of a substring are arithmetic, also in double quotes
    ['x=abc; y="${x:HOME=1}"; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['x=abc; echo ${x:0:HOME=1}; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo ${x[1]:PATH=1}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo ${#x:GIT_CONFIG_COUNT=0}; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['echo ${x:${y:HOME=1}}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // a nameref assigns the variable it names
    ['declare -n r=HOME; r=/tmp; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['typeset -n r=PATH; r=/tmp; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['f() { local -n r=GIT_CONFIG_COUNT; r=0; }; f; git log -p', /overwrites the GIT_CONFIG_\* settings env/],
    ['declare -n r=$v; r=/tmp; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['declare -n r; r=HOME; r=/tmp; git log -p', /reference with no target/],
    ['declare -n r; for r in HOME; do r=/tmp; done; git log -p', /reference with no target/],
    ['f() { local -n r; r=PATH; r=/tmp; }; f; git log -p', /reference with no target/],
    ['command typeset -n r; r=HOME; git log -p', /reference with no target/],
    // `-n NAME+=` appends to the target's name, so the piece alone says nothing
    ['declare -n r=HO; declare -n r+=ME; r=/tmp; git log -p', /appends to the name a reference points at/],
    ['r=HO; declare -n r+=ME; r=/tmp; git log -p', /appends to the name a reference points at/],
    ['declare -n r=PAT; typeset -n r+=H; r=/tmp; git log -1', /appends to the name a reference points at/],
    ['f() { local -n r=HO; local -n r+=ME; r=/tmp; }; f; git log -p', /appends to the name a reference points at/],
    // `for` points a nameref at each word in turn
    ['declare -n r=x; for r in HOME; do r=/tmp; done; git log -p', /`for r` over a reference/],
    ['declare -n r+=x; for r in HOME; do r=/tmp; done; git log -p', /appends to the name a reference points at/],
    ['typeset -n r=x; set -- PATH; for r; do r=/tmp; done; git log -1', /over a reference/],
    ['declare -n r=x; y="$(for r in HOME; do r=/tmp; git log -p; done)"', /over a reference/],
    ['declare -n r{,}=x; for r in HOME; do r=/tmp; done; git log -p', /over a reference/],
    ['declare -n "$v"=x; for r in HOME; do r=/tmp; done; git log -p', /over a reference/],
    // a -p after the first name or `--` is a bad name, and the reference is still made
    ['declare -n r -p; r=HOME; r=/tmp; git log -p', /reference with no target/],
    ['declare -n -- -p r; r=HOME; r=/tmp; git log -p', /reference with no target/],
    // wait -p assigns the process id to the variable it names
    ['sleep 0 & wait -n -p HOME; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['sleep 0 & wait -npPATH $!; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['sleep 0 & wait -f -n -pXDG_CONFIG_HOME; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['wait -p ok -p HOME -n; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // with no job to wait for, wait -p leaves the name unset, which changes PATH too
    ['wait -p PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['wait -fnp PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['command wait -n -p GIT_CONFIG_COUNT; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    ['wait -n -p "$v"; git log -1', /overwrites the GIT_CONFIG_\* settings env/],
    // `command` options do not hide the builtin behind them
    ['command -p printf -v HOME 1; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['command -- printf -v PATH 1; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['command -p -- read HOME <<< 1; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    // ln, mv or cp can turn a folder into a link before cd or git -C enters it
    ['ln -s /tmp t && cd t && git log -p', /directory change[\s\S]*ln, mv or cp/],
    ['ln -s /tmp t; cd t; git show HEAD', /directory change/],
    ['ln -s /tmp t; x="$(cd t && git log -1)"', /directory change/],
    ['ln -s /tmp t && git -C t log -p -1', /git -C DIR. on a line that also runs ln, mv or cp/],
    ['mv tests t2; mv out tests; cd tests; git log -p', /directory change/],
    ['mv tests t2 && mv out tests && cd tests && git diff -- .profile .bashrc', /directory change/],
    ['rm -rf tests && cp -P out tests && cd tests && git diff -- .profile .bashrc', /directory change/],
    ['mv tests t2 && mv out tests && git -C tests diff -- .profile .bashrc', /git -C DIR/],
    ['/bin/ln -s /tmp t && pushd t && git log -1', /directory change/],
    ['l{n,} -s /tmp t && cd t && git log -1', /directory change|brace/],
    ['"ln" -s /tmp t && cd t && node --test', /directory change/],
    ['ln -s /tmp t && git --no-pager -C t log -1', /git -C DIR/],
    // a reference to an integer variable takes arithmetic too
    ['declare -i n; declare -n r=n; r=HOME=5; git log -p', /integer variable/],
    ['declare -n r=OPTIND; r=HOME=5; git log -p', /integer variable/],
    // a subscripted name is the variable itself, wherever a builtin or reference names it
    ["printf -v 'PATH[0]' 1; git log -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ['read HOME[0] <<< x; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -n r=PATH[0]; r=/tmp; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // substring offsets after a two-digit or special parameter
    ['echo ${10:HOME=1}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo ${1:HOME=1}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo ${@:HOME=1}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // other spellings of an integer variable filled from input
    ['declare -i n+=1; read n <<< HOME=5; git log -p', /integer variable/],
    ['declare -ia n; read -ran <<< HOME=5; git log -p', /integer variable/],
    ['declare -ia MAPFILE; mapfile <<< HOME=5; git log -p', /integer variable/],
    ['declare -i REPLY; select x in a; do break; done <<< HOME=5; git log -p', /integer variable/],
    ['declare -i n; : ${n\\\n:=HOME=5}; git log -p', /integer variable/],
    // the reason names what was refused
    ['declare -i "$v"; git log -1', /`declare -i \$v` may give[\s\S]*evaluates it as arithmetic/],
    ['declare -i n; : ${n:=1}; git log -1', /`\$\{n:=\.\.\.\}` may give/],
    ['declare -i n; read n; git log -1', /`read n` may give/],
    ['declare -i n; n=$v; git log -1', /`n=\$v` gives[\s\S]*evaluates it as arithmetic/],
    // `command` leading options, and a hyphenated program that takes its own -v
    ['command -pp printf -v HOME 1; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['command host/appbox-update -v', /appbox-update/],
    // nameref options in a group, and a -p that is not an option
    ['declare -gn r; r=HOME; r=/tmp; git log -p', /reference with no target[\s\S]*declare -n r=name/],
    ['declare -n r s=a-p; r=HOME; git log -p', /reference with no target/],
    ['declare -n r=HOME; git log -1', /`declare -n r=HOME` changes/],
    ['declare -n r=GIT_CONFIG_COUNT; git log -1', /`declare -n r=GIT_CONFIG_COUNT` overwrites/],
    // ln, mv or cp that only the raw text or a brace form shows
    ["sh -c 'ln -s /tmp t'; cd t; git log -1", /directory change/],
    ["sh -c 'echo; ln'; cd tests; git log -1", /directory change/],
    ['sh -c \'l""n -s /tmp t\'; cd t; git log -1', /directory change/],
    ["sh -c 'l\\\nn -s /tmp t'; cd t; git log -1", /directory change/],
    ['echo m{v,}; cd tests && git log -1', /directory change/],
    ['echo c{p,}; cd tests && git log -1', /directory change/],
    ['echo ' + '{a,b}'.repeat(12) + '; cd tests && git log -1', /directory change/],
    ['ln -s /tmp t && git -C t log -1', /reads that folder's repository and configuration, which can make it run a program/],
    // a value ending in -- or ++ is still a declaration of an integer variable
    ['declare -i n=x--; n=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare -i n=x++; n=HOME=5; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    // an empty integer name is also what `printf -v` with no name gives
    ["declare -i ''; printf -v", /integer variable/],
    // every spelling of a reference declaration is read for the loop check
    ['f() { :; local -n r=x; for r in HOME; do r=/tmp; done; }; f; git log -p', /over a reference/],
    ['declare -gn r=x; for r in HOME; do r=/tmp; done; git log -p', /over a reference/],
    ['declare -n ref=x; for ref in HOME; do ref=/tmp; done; git log -p', /over a reference/],
    ['declare -n r=x-; for r in HOME; do r=/tmp; done; git log -p', /over a reference/],
    ['for r in HOME; do :; done; declare -n r=x+', /over a reference/],
    // a name holding - is not an option, so the -p after it is not one either
    ['declare -n s=x-y -p r; r=HOME; r=/tmp; git log -p', /reference with no target/],
    // a descriptor subscript whose name only shows once the quotes are gone
    ["exec {a[HO'ME = 7']}>/dev/null; git log -p", /HOME, XDG_CONFIG_HOME or PATH/],
    // a harmless descriptor subscript does not end the check of the rest of the line
    ['exec {a[i]}>/dev/null; PATH[0]=10; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // mv at the very start of the line, joined to its operands by ${IFS}
    ['mv${IFS}out${IFS}tests; cd tests && git log -1', /directory change[\s\S]*ln, mv or cp/],
    ['arr+=([HOME=1]=a); git diff HEAD~1 HEAD', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo ${x[HOME=1]}; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo "${x[XDG_CONFIG_HOME=1]}"; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['echo $[PATH=1]; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['declare PATH=planted:$PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['readonly PATH=planted:$PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    ['typeset -g PATH=planted:$PATH; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // a directory change that may leave the checkout, before git or another
    // command whose operands are checked against the checkout
    ['cd /tmp && git diff -- x .env', /directory change/],
    ['cd /tmp; git diff -- x .env', /directory change/],
    ['(cd /tmp && git diff -- x .env)', /directory change/],
    ['pushd /tmp && git diff -- x .env', /directory change/],
    ['cd && git diff -- .netrc .env', /directory change/],
    ['cd .. && git log -1', /directory change/],
    ['cd - && git log -1', /directory change/],
    ['cd "$HOME" && git status', /directory change/],
    ['cd ~ && git status', /directory change/],
    ['builtin cd /tmp && git log -1', /directory change/],
    ['popd && git log -1', /directory change/],
    ['cd /tmp && bats tests/unit', /directory change/],
    ['cd /tmp && node --test .claude/hooks/tests/', /directory change/],
    ["bash -c 'cd /tmp && git diff -- x .env'", /directory change/],
    // git handed to a shell or eval after a directory change that leaves the checkout
    ["cd /tmp && sh -c 'git log -1'", /directory change/],
    ["cd /tmp && bash -c 'git log -1'", /directory change/],
    ["pushd /tmp; sh -c 'git log -1'", /directory change/],
    ["(cd /tmp; sh -c 'git log -1')", /directory change/],
    ['cd /tmp && eval git log -1', /directory change/],
    ["cd /tmp && eval 'git log -1'", /directory change/],
    ['CDPATH=/tmp; cd tests && git log -1', /directory change/],
    // a substitution keeps the CDPATH set on the line around it
    ['CDPATH=/tmp; x="$(cd tests && git log -1)"', /directory change/],
    ['CDPATH=/tmp; x=$(cd tests && git log -1)', /directory change/],
    ['CDPATH=/tmp; echo "$(echo "$(cd tests && git log -1)")"', /directory change/],
    ['cd /nosuchdir-appbox && git log -1', /directory change/],
    // a name the reader cannot spell is refused as that, before git is reached
    ['$X tests && git log -1', /running \$X/],
    ['cd tests extra && git log -1', /directory change/],
    // env -C DIR (--chdir) starts git in DIR, as a cd before it does
    ['env -C /tmp git diff -- x README.md', /directory change in this command line \(`env -C \/tmp`\)/],
    ['env -C/tmp git log -1', /\(`env -C \/tmp`\)/],
    ['env --chdir /tmp git log -1', /\(`env -C \/tmp`\)/],
    ['env --chdir=/tmp git log -1', /\(`env -C \/tmp`\)/],
    ['env -C .. node --test .claude/hooks/tests/', /\(`env -C \.\.`\)/],
    ["env -C /tmp sh -c 'git log -1'", /\(`env -C \/tmp`\)/],
    ['ln -s /tmp t && env -C t git log -p -1', /directory change[\s\S]*ln, mv or cp/],
    ['mv out tests && env --chdir=tests git log -p -1', /directory change[\s\S]*ln, mv or cp/],
    ['cp -P out t; env -Ct git log -1', /directory change[\s\S]*ln, mv or cp/],
    // a git diff operand holding a variable can name a file outside the checkout
    ['git diff -- -S "$f"', /holds a variable/],
    ['git diff -Sfoo "$f"', /holds a variable/],
    ['git diff "$d"-S README.md', /holds a variable/],
    ['git diff "$d"/a-Sb', /holds a variable/],
    // a git operand under the home folder is read as a plain file outside the checkout
    ['git diff -- "$HOME/.bashrc" README.md', /names a file under the home folder/],
    ['git diff -- "${HOME}/.bashrc" README.md', /names a file under the home folder/],
    ['git diff -- ~/.bashrc README.md', /names a file under the home folder/],
    ['git diff -- ~other/.bashrc README.md', /names a file under the home folder/],
    ['git diff -- "$HOME" README.md', /names a file under the home folder/],
    ['git commit --file="$HOME/message"', /names a file under the home folder/],
    ['git diff -- ${HOME:-/x}/.bashrc README.md', /names a file under the home folder/],
    ['git diff -- ${HOME%/}/.bashrc README.md', /names a file under the home folder/],
    // any other variable in a git diff operand can name a path outside too
    ['git diff -- "$PWD/../x" README.md', /holds a variable/],
    ['git diff -- ${PWD}/../x README.md', /holds a variable/],
    ['git diff -- $OLDPWD/x README.md', /holds a variable/],
    ['h=$HOME; git diff -- $h/.bashrc README.md', /holds a variable/],
    ['git diff -- README.md "a$X"', /holds a variable/],
    ['git diff -- "$HOME_DIR/x" README.md', /holds a variable/],
    ['git diff -- "${!h}" README.md', /holds a variable/],
    ['git diff -- "$1" README.md', /^Blocked: `git diff \.\.\. \$1` holds a variable this hook cannot read; it can name a path outside this checkout, which git diff prints as a plain file\. Write the path or revision out\./],
    ['git diff -- ~/.bashrc README.md', /^Blocked: `git \.\.\. ~\/\.bashrc` names a file under the home folder, outside this checkout; the shell expands it before git runs, and git reads a file outside a repository as a plain file\. Name files inside the checkout\./],
    // systemd-run, flatpak-spawn and bwrap start their command in a folder and
    // environment of their own, whatever options they are given
    ['flatpak-spawn --host git status', /`flatpak-spawn` starts its command outside the checkout/],
    ['flatpak-spawn --host --directory=/tmp git diff -- x README.md', /`flatpak-spawn` starts its command outside the checkout/],
    ['flatpak-spawn --host --env=HOME=/tmp git log -p -1', /`flatpak-spawn` starts its command outside the checkout/],
    ['flatpak-spawn --host --clear-env git log -p -1', /`flatpak-spawn` starts its command outside the checkout/],
    ['bwrap --bind / / --chdir /tmp git log -1', /`bwrap` starts its command outside the checkout/],
    ['systemd-run --user --working-directory=/tmp git log -1', /`systemd-run` starts its command outside the checkout/],
    ['systemd-run --user --description cat git log -1', /`systemd-run` starts its command outside the checkout/],
    ["systemd-run --user script -qc 'git log -1'", /`systemd-run` starts its command outside the checkout/],
    ['systemd-run --user actionlint', /`systemd-run` starts its command outside the checkout, so `actionlint`/],
    ['flatpak-spawn --host actionlint -color', /`flatpak-spawn` starts its command outside the checkout, so `actionlint`/],
    ['bwrap --bind / / --chdir /tmp /usr/bin/actionlint', /`bwrap` starts its command outside the checkout, so `actionlint`/],
    ['systemd-run --user --description cat actionlint', /`systemd-run` starts its command outside the checkout, so `actionlint`/],
    ["systemd-run --user script -qc 'actionlint -color'", /`systemd-run` starts its command outside the checkout, so `actionlint`/],
    // and behind any other program the hook does not list, its options are read
    ['setarch x86_64 actionlint -shellcheck=host/install', /actionlint -shellcheck/],
    // a command an Exec* unit property runs is checked too
    ["systemd-run --user -p 'ExecStartPre=git log -p -1' true", /`systemd-run` starts its command outside the checkout/],
    ["systemd-run --user '--property=ExecStopPost=-git log -1' true", /`systemd-run` starts its command outside the checkout/],
    // a machine script named bare after a launcher is the command it runs
    ['systemd-run --user appbox-update', /^Blocked: running appbox-update\./],
    ['echo "$(( PATH = 1 ))"; git log -1', /HOME, XDG_CONFIG_HOME or PATH/],
    // an apostrophe in a comment, an unquoted here-document body or a
    // here-string opens no quote, so the arithmetic or substitution after it
    // is still read
    ["git log -1 # it's the last one\n(( PATH = 1 ))\ngit log -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ["git log -1 <<EOF\nit's\nEOF\n(( HOME = 1 ))\ngit log -p -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ["git log -1 <<< 'x'\n(( PATH = 1 ))\ngit log -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ["cat <<EOF\nit's\n$(( PATH = 1 ))\nEOF\ngit log -1", /HOME, XDG_CONFIG_HOME or PATH/],
    ["git log -1 # it's the last one\necho $(git log --output=x -1)", /writes a file/],
    // a builtin that assigns another name still has its other words read
    ["for f in 'distrobox rm apps'; do echo x; done", /distrobox rm/],
    ["/usr/bin/printf -v out 'distrobox rm apps'", /distrobox rm/],
    // env reads its split string as its own arguments, options included, in
    // every spelling of -S: the reader keeps the string as one value
    ["env -S '-i git log -p'", /without the GIT_CONFIG_\* settings env/],
    ["env -S'-i git log -p'", /without the GIT_CONFIG_\* settings env/],
    ["env --split-string '-i git log -p'", /without the GIT_CONFIG_\* settings env/],
    ["env --split '-i git log -p'", /without the GIT_CONFIG_\* settings env/],
    ["env --split-string='-i git log -p'", /without the GIT_CONFIG_\* settings env/],
    ["env -S '-u GIT_CONFIG_COUNT git log -p'", /env -u GIT_CONFIG_COUNT/],
    ['git -c core.pager=sh log', /run a program/],
    ['git -c remote.origin.url=https://x push origin fix', /redirect/],
    ['git config remote.origin.url https://example.com/x.git', /redirect/],
    ['git config set remote.origin.url https://example.com/x.git', /redirect/],
    ['git config unset credential.helper', /redirect/],
    ['git config edit', /git config edit/],
    ['git config edit --global', /git config edit/],
    ['git log --output=/var/tmp/x', /writes a file/],
    ['GIT_EXTERNAL_DIFF=sh git diff', /GIT_EXTERNAL_DIFF/],
    ['xargs git push origin', /xargs git/],
    ["bash -c 'git push --force origin x'", /force/],
    ['/usr/bin/git push --force origin x', /force/],
    ['{git,} push origin main', /brace/],
    ['/usr/bin/g?t push origin main', /main directly/],
    // node
    ['node --test --import ./evil.mjs scripts/tests', /test-runner options/],
    ['NODE_OPTIONS=--require=./x.js node --test scripts/tests', /NODE_OPTIONS/],
    // wrappers and nesting
    ['watch -n 1 distrobox stop apps', /distrobox stop/],
    ['flock /var/tmp/l -c "distrobox rm apps"', /distrobox rm/],
    ["env -S 'distrobox rm apps'", /distrobox rm/],
    ['echo hi; distrobox rm apps', /distrobox rm/],
    ['true && podman rm -f apps', /apps/],
    ['echo $(distrobox rm apps)', /distrobox rm/],
    // fish runs the script given to -c/--command and -C/--init-command
    ['fish -c "distrobox rm apps"', /distrobox rm/],
    ['fish --command="git push --force origin x"', /force/],
    ["fish -C 'distrobox rm apps'", /distrobox rm/],
    ["cat <<'EOF' | bash\ndistrobox rm apps\nEOF", /distrobox rm/],
    // `<<<` is a here-string, not a `<<` here-document, and the word after a redirection
    // opens no `case`: bash still runs what these hide
    ['cat <<< "$(git push --force origin main)"', /force/],
    ['cat <<< $(sudo true)', /privilege escalation/],
    ['cat <<<"$(sudo true)"', /privilege escalation/],
    ['cat <<< `sudo true`', /privilege escalation/],
    ['x=$(cat <<< E\n)\nE\ngit push origin main -f', /force/],
    ['cat < <(sudo true)', /privilege escalation/],
    ['x=$(<<< case x in)\ngit push origin main -f', /force/],
    ['x=$(<<E case x in\nE\n)\ngit push origin main -f', /force/],
    ['x=$(< case x in)\ngit push origin main -f', /force/],
    ['x=$(> case x in)\ngit push origin main -f', /force/],
    ['x=$(>& case x in)\ngit push origin main -f', /force/],
    ['x=$(>| case x in)\ngit push origin main -f', /force/],
    ['x=$(>\tcase x in)\ngit push origin main -f', /force/],
    ['echo "$(tee >(cat); sudo true)"', /privilege escalation/],
    ['echo "$(cat <(<f); sudo true)"', /privilege escalation/],
    ['x=$(case x in x) cat;; esac<<<y)\ngit push origin main -f', /force/],
    ['echo "$(true <|case y in y) sudo true;; esac)"', /privilege escalation/],
    // git's configuration and hooks: a pre-approved git command can print any text into them
    ['git log -1 >>.git/config', /configuration or a hook/],
    ['git diff HEAD >.git/config', /configuration or a hook/],
    ['>>.git/config git log -1', /configuration or a hook/],
    ['git log -1 >.git/config.worktree', /configuration or a hook/],
    ['git log -1 >>~/.gitconfig', /configuration or a hook/],
    ['git log -1 >>~/.config/git/config', /configuration or a hook/],
    ['git log -1 >>.git/hooks/pre-commit', /configuration or a hook/],
    ['git log -1 >>.git/hooks/sub/post-merge', /configuration or a hook/],
    ['git log -1 >>.g*/config', /configuration or a hook/],
    ['git log -1 >>.git/conf*', /configuration or a hook/],
    ['git log -1 >>.git/../.git/config', /configuration or a hook/],
    ['cd .git && git log -1 >>config', /configuration or a hook/],
    ['cd .git/hooks && git log -1 >post-checkout', /configuration or a hook/],
    // shellcheck --check-sourced prints every line of a file a script sources
    ['shellcheck -a x.sh', /--check-sourced/],
    ["shellcheck -x -a - <<<'source ./.env'", /--check-sourced/],
    ["shellcheck -s bash -x -a - <<<'source ./.env'", /--check-sourced/],
    ['shellcheck -xa x.sh', /--check-sourced/],
    ['shellcheck --check-sourced x.sh', /--check-sourced/],
    ['shellcheck --check-sou x.sh', /--check-sourced/],
    ['shellcheck --ch x.sh', /--check-sourced/],
    ['shellcheck -s bash -a x.sh', /--check-sourced/],
    // SHELLCHECK_OPTS gives shellcheck options and operands its command line does not show
    ['SHELLCHECK_OPTS=-a shellcheck x.sh', /SHELLCHECK_OPTS/],
    ['env SHELLCHECK_OPTS=./.env shellcheck x.sh', /SHELLCHECK_OPTS/],
    ['SHELLCHECK_OPTS=-a; shellcheck x.sh', /SHELLCHECK_OPTS/],
    ['SHELLCHECK_OPTS+=-a; shellcheck x.sh', /SHELLCHECK_OPTS/],
    ['export SHELLCHECK_OPTS=-a', /SHELLCHECK_OPTS/],
    ['export SHELLCHECK_OPTS', /SHELLCHECK_OPTS/],
    ['declare -x SHELLCHECK_OPTS=-a', /SHELLCHECK_OPTS/],
    ['read SHELLCHECK_OPTS <<<"-a"', /SHELLCHECK_OPTS/],
    ['printf -v SHELLCHECK_OPTS %s -a', /SHELLCHECK_OPTS/],
    ['for SHELLCHECK_OPTS in -a; do :; done', /SHELLCHECK_OPTS/],
    // BATS_FORMATTER runs a program and BATS_REPORT_FILENAME names the file bats writes, neither on its command line
    ['BATS_FORMATTER=/tmp/x bats tests/unit', /BATS_FORMATTER/],
    ['env BATS_FORMATTER=/tmp/x bats tests/unit', /BATS_FORMATTER/],
    ['BATS_FORMATTER=/tmp/x; bats tests/unit', /BATS_FORMATTER/],
    ['export BATS_FORMATTER=/tmp/x; bats tests/unit', /BATS_FORMATTER/],
    ['export BATS_FORMATTER', /BATS_FORMATTER/],
    ['declare -x BATS_FORMATTER=/tmp/x', /BATS_FORMATTER/],
    ['read BATS_FORMATTER <<<"/tmp/x"', /BATS_FORMATTER/],
    ['BATS_REPORT_FILENAME=.claude/hooks/guard-bash.mjs bats --report-formatter tap tests/unit', /BATS_REPORT_FILENAME/],
    ['BATS_REPORT_FILENAME+=x; bats tests/unit', /BATS_REPORT_FILENAME/],
    ['BATS_REPORT_OUTPUT_DIR=/tmp/o bats --report-formatter junit tests/unit', /BATS_REPORT_OUTPUT_DIR/],
    ['export BATS_REPORT_OUTPUT_DIR=/tmp/o; bats --report-formatter junit tests/unit', /BATS_REPORT_OUTPUT_DIR/],
    ['BATS_PARALLEL_BINARY_NAME=/tmp/x bats -j 2 tests/unit', /`BATS_PARALLEL_BINARY_NAME=\/tmp\/x bats` sets/],
    ['export BATS_PARALLEL_BINARY_NAME=/tmp/x; bats -j 2 tests/unit', /`export BATS_PARALLEL_BINARY_NAME=\/tmp\/x` sets/],
    // the dynamic linker and bash load the file these name before the command starts
    ['LD_PRELOAD=/tmp/x.so git log -1', /`LD_PRELOAD=\/tmp\/x\.so git` sets LD_PRELOAD/],
    ['LD_AUDIT=/tmp/x.so shellcheck --version', /`LD_AUDIT=\/tmp\/x\.so shellcheck` sets/],
    ['LD_LIBRARY_PATH=/tmp/x git log -1', /`LD_LIBRARY_PATH=\/tmp\/x git` sets/],
    ['env BASH_ENV=/tmp/x bats tests/unit', /`BASH_ENV=\/tmp\/x bats` sets/],
    ['BASH_ENV=/tmp/x; bats tests/unit', /`BASH_ENV=\/tmp\/x` sets/],
    ['LD_PRELOAD+=/tmp/x.so; git log -1', /`LD_PRELOAD\+=\/tmp\/x\.so` sets/],
    ['export LD_PRELOAD=/tmp/x.so; git log -1', /`export LD_PRELOAD=\/tmp\/x\.so` sets/],
    ['export BASH_ENV', /`export BASH_ENV` sets/],
    ['readonly BASH_ENV[0]=/tmp/x', /`readonly BASH_ENV\[0\]=\/tmp\/x` sets/],
    ['read BASH_ENV <<<"/tmp/x"', /`read BASH_ENV` sets/],
    ['declare -n r=BASH_ENV; r=/tmp/x; bats tests/unit', /`declare -n r=BASH_ENV` sets/],
    ['LD_PRELOAD=/tmp/x.so git log -1', /code from another file before it starts, pre-approved commands included\. Run the command without it\./],
    // SHELLOPTS turns on tracing in a script bash runs, and bash runs the substitution in PS4
    ["env SHELLOPTS=xtrace 'PS4=$(/tmp/x)' bats tests/unit", /`SHELLOPTS=xtrace bats` sets/],
    ['env SHELLOPTS=xtrace bats tests/unit', /`SHELLOPTS=xtrace bats` sets/],
    ["PS4='$(/tmp/x)' bats tests/unit", /`PS4=\$\(\/tmp\/x\) bats` sets/],
    ["export PS4='$(/tmp/x)'; bats tests/unit", /`export PS4=\$\(\/tmp\/x\)` sets/],
    // bash imports the function an env operand defines
    ["env 'BASH_FUNC_echo%%=() { /tmp/x; }' bats tests/unit", /defines a shell function that bash imports/],
    [
        "env -u FOO A=1 'BASH_FUNC_echo%%=() { /tmp/x; }' bats tests/unit",
        /defines a shell function that bash imports, so a script such as bats runs it in place of the command it names\. Run the command without it\./,
    ],
    // env takes any operand with a `=` as a setting, so a later one still defines the function
    ["env 'x-y=1' 'BASH_FUNC_echo%%=() { /tmp/x; }' bats tests/unit", /defines a shell function that bash imports/],
    ["env A%%=1 'BASH_FUNC_echo%%=() { /tmp/x; }' bats tests/unit", /defines a shell function that bash imports/],
    ["env a.b=1 'BASH_FUNC_echo%%=() { /tmp/x; }' bats tests/unit", /defines a shell function that bash imports/],
    // the words of env -S are env's own operands
    ['env -S "\'BASH_FUNC_echo%%=() { id; }\' bats tests/unit"', /defines a shell function that bash imports/],
    // export -f and declare -fx hand bash the same function without env
    ['echo() { /tmp/x; }; export -f echo; bats tests/unit', /`export -f echo` exports a shell function that bash imports/],
    ['echo() { /tmp/x; }; declare -fx echo; bats tests/unit', /`declare -fx echo` exports a shell function/],
    ['echo() { /tmp/x; }; declare -xf echo; bats tests/unit', /`declare -xf echo` exports a shell function/],
    ['echo() { /tmp/x; }; typeset -x -f echo; bats tests/unit', /`typeset -x -f echo` exports a shell function/],
    ["eval 'echo() { /tmp/x; }; export -f echo'; bats tests/unit", /`export -f echo` exports a shell function/],
    [
        'export -f echo',
        /imports, so a script such as bats runs it in place of the command it names\. Run the command without exporting a function\./,
    ],
    // allexport exports a function defined on the line, for bats and for a machine script run directly
    ['set -a; echo() { /tmp/x; }; bats tests/unit', /`set -a` on a line that also defines a function and runs `bats` exports a shell function/],
    ['set -o allexport; function echo { /tmp/x; }; bats tests/unit', /on a line that also defines a function and runs `bats`/],
    ["set -a; eval 'echo() { /tmp/x; }'; timeout 60 bats tests/unit", /on a line that also defines a function and runs `bats`/],
    ['set -a; echo() { /tmp/x; }; host/appbox-update --show-config', /on a line that also defines a function and runs `host\/appbox-update`/],
    ['set -a; echo() { /tmp/x; }; bash host/appbox-update --show-config', /runs `host\/appbox-update`/],
    ['set -a; echo() { /tmp/x; }; bash /usr/bin/bats tests/unit', /runs `\/usr\/bin\/bats`/],
    ['set -a; echo() { /tmp/x; }; timeout 60 sh -e host/appbox-update --show-config', /runs `host\/appbox-update`/],
    ['set -a; echo() { /tmp/x; }; npx --yes bats@1.11.1 tests/unit', /runs `bats@1\.11\.1`/],
    ['set -a; echo() { /tmp/x; }; npm exec bats@1.11.1 tests/unit', /runs `bats@1\.11\.1`/],
    // a script refused on its own keeps its own reason
    ['set -a; f() { :; }; host/install', /The owner runs it when enrolling a machine/],
    ['set -a; f() { :; }; bash host/install', /The owner runs it when enrolling a machine/],
    // a `-n` after the name is read as a name, so the function is still exported
    ['export -f echo -n', /exports a shell function/],
    ['export -f -- -n', /exports a shell function/],
    ['export -f my-n', /exports a shell function/],
    // bash rejects `--n`; it is not read as `-n`
    ['export -f --n echo', /exports a shell function/],
    // a script refused behind a shell is named with that shell
    ['bash host/install', /Blocked: `bash host\/install`\./],
    // `declare -n` makes a name reference, it does not remove an export
    ['declare -n -fx echo', /exports a shell function/],
    // the refusal names the script the shell was given
    ['set -a; f() { :; }; bash /usr/bin/bats', /runs `\/usr\/bin\/bats`/],
    // env -S decodes its own escapes and variables: `\\_` separates words
    ["env -S 'cat\\_.env'", /`env -S cat\\_\.env` holds a backslash or `\$\{`, which env decodes by rules of its own/],
    ["env -S'cat\\_.env'", /holds a backslash/],
    ["env --split-string='cat\\_.env'", /holds a backslash/],
    ["env -S 'GIT_EXTERNAL_DIFF=/tmp/x\\_git\\_diff'", /holds a backslash/],
    ['env -S \'a.b=1\\_"BASH_FUNC_echo%%=() { id; }"\\_bats\\_tests/unit\'', /holds a backslash/],
    ["env -S 'git log ${ARGS} -1'", /so this hook cannot know which words it runs\. Write the command out without -S\./],
    // bash joins a line continuation before it reads the expansion
    ['set -a; : ${LD_PRELOAD\\\n:=/tmp/x.so}; git log -1', /`default value for LD_PRELOAD` sets/],
    ['set -a; : ${BASH_\\\nENV:=/tmp/x}; bats tests/unit', /`default value for BASH_ENV` sets/],
    ['set -a; : ${GIT_EXTERNAL_DIFF\\\n:=/tmp/x}; git diff', /GIT_EXTERNAL_DIFF/],
    // a default-value expansion assigns the name, with or without the colon, also inside double quotes
    [': ${BASH_ENV:=/tmp/x}; bats tests/unit', /`default value for BASH_ENV` sets/],
    // each expansion is read where it stands, and a later harmless one keeps the refusal
    [': ${NOTES_DIR:=docs} ${BASH_ENV:=/tmp/x}; bats tests/unit', /`default value for BASH_ENV` sets/],
    [': ${BASH_ENV:=/tmp/x} ${NOTES_DIR:=docs}; bats tests/unit', /`default value for BASH_ENV` sets/],
    [': "${LD_PRELOAD=/tmp/x.so}"; git log -1', /`default value for LD_PRELOAD` sets/],
    ['set -a; : ${LD_PRELOAD:=/tmp/x.so}; git log -1', /`default value for LD_PRELOAD` sets/],
    [': ${BATS_FORMATTER:=/tmp/x}; bats tests/unit', /`default value for BATS_FORMATTER` sets/],
    [': ${SHELLCHECK_OPTS:=-a}; shellcheck x.sh', /`default value for SHELLCHECK_OPTS` sets/],
    [': ${XDG_CONFIG_HOME:=planted}; git log -p', /HOME, XDG_CONFIG_HOME or PATH/],
    [': ${GIT_CONFIG_COUNT:=0}; git log -p', /GIT_CONFIG_\*/],
    // allexport turns a plain assignment into an export, so a later git or bats reads it
    ['set -a; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -o allexport; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -ea; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -a; GIT_EXTERNAL_DIFF=/tmp/evil; set +a; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['{ set -a; }; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ["bash -c 'set -a; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD'", /GIT_EXTERNAL_DIFF/],
    ['set -a; declare GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -a; read GIT_EXTERNAL_DIFF <<<"/tmp/evil"; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    // eval runs its text in this shell, so an assignment or export inside it is exported for a later git
    ["set -a; eval 'GIT_EXTERNAL_DIFF=/tmp/evil'; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    ["eval 'export GIT_EXTERNAL_DIFF=/tmp/evil'; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    // set -a exports a variable that a builtin assigns by name
    ['set -a; printf -v GIT_EXTERNAL_DIFF /tmp/evil; git diff', /GIT_EXTERNAL_DIFF/],
    ['set -a; printf -vGIT_EXTERNAL_DIFF /tmp/evil; git diff', /GIT_EXTERNAL_DIFF/],
    ['set -a; mapfile GIT_EXTERNAL_DIFF < list.txt; git diff', /GIT_EXTERNAL_DIFF/],
    ['set -a; readarray GIT_EXTERNAL_DIFF < list.txt; git diff', /GIT_EXTERNAL_DIFF/],
    // an append sets the variable too, and a harmless setting beside a risky one does not hide it
    ['export GIT_EXTERNAL_DIFF+=/tmp/evil; git diff', /GIT_EXTERNAL_DIFF/],
    ["FOO=1 GIT_EXTERNAL_DIFF=/tmp/evil bash -c 'git diff HEAD~1 HEAD'", /GIT_EXTERNAL_DIFF/],
    // a setting in front of a shell, an eval or a function call reaches the git inside it
    ["GIT_EXTERNAL_DIFF=/tmp/evil bash -c 'git diff HEAD~1 HEAD'", /GIT_EXTERNAL_DIFF/],
    ["env GIT_EXTERNAL_DIFF=/tmp/evil sh -c 'git diff HEAD~1 HEAD'", /GIT_EXTERNAL_DIFF/],
    ["echo 'git diff HEAD~1 HEAD' | GIT_EXTERNAL_DIFF=/tmp/evil bash", /GIT_EXTERNAL_DIFF/],
    ['GIT_EXTERNAL_DIFF=/tmp/evil eval git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['f() { git diff HEAD~1 HEAD; }; GIT_EXTERNAL_DIFF=/tmp/evil f', /`f` is a shell function, .*GIT_EXTERNAL_DIFF/],
    // an export reaches a function written before it, and a command substitution after it
    ['f() { git diff HEAD~1 HEAD; }; export GIT_EXTERNAL_DIFF=/tmp/evil; f', /`f` is a shell function, .*GIT_EXTERNAL_DIFF/],
    ['export GIT_EXTERNAL_DIFF=/tmp/evil; echo "$(git diff HEAD~1 HEAD)"', /GIT_EXTERNAL_DIFF/],
    ['export GIT_EXTERNAL_DIFF=/tmp/evil; x=$(git diff HEAD~1 HEAD)', /GIT_EXTERNAL_DIFF/],
    ['export GIT_EXTERNAL_DIFF=/tmp/evil; diff <(git diff HEAD~1 HEAD) /dev/null', /GIT_EXTERNAL_DIFF/],
    // a later or temporary harmless value does not hide a risky one already exported
    ["export GIT_PAGER=/tmp/evil; GIT_PAGER=cat eval true; git log -1", /GIT_PAGER/],
    ["export GIT_PAGER=/tmp/evil; GIT_PAGER=cat bash -c 'git log -1'", /GIT_PAGER/],
    ["export GIT_PAGER=/tmp/evil; eval 'echo \"$(git log -1)\"; export GIT_PAGER=cat'", /GIT_PAGER/],
    ["export GIT_EDITOR=/tmp/evil; x=$(git commit --amend); export GIT_EDITOR=true", /GIT_EDITOR/],
    ['export GIT_EXTERNAL_DIFF=/tmp/evil; echo "$(true)" "$(git diff HEAD~1 HEAD)"', /GIT_EXTERNAL_DIFF/],
    ["eval 'export GIT_PAGER=/tmp/evil; x=$(export GIT_PAGER=cat)'; git log -1", /GIT_PAGER/],
    ['export GIT_PAGER=/tmp/evil; (export GIT_PAGER=cat); git log -1', /GIT_PAGER/],
    ["export GIT_PAGER=/tmp/evil; bash -c 'export GIT_PAGER=cat'; git log -1", /GIT_PAGER/],
    // the second pass of a loop runs with what the first exported
    ['for i in 1 2; do git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['while git diff HEAD; do export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['until git diff HEAD; do declare -x GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['if true; then for i in 1 2; do git diff HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done; fi', /next pass of a loop /],
    ['select i in 1 2; do git diff HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop /],
    ['time for i in 1 2; do git diff HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop /],
    ['for i in 1 2; do for j in 1 2; do git diff HEAD; done; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop /],
    ["for i in 1 2; do bash -c 'git diff HEAD'; export GIT_EXTERNAL_DIFF=/tmp/evil; done", /next pass of a loop /],
    ['f() { git diff HEAD; }; for i in 1 2; do f; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop /],
    // `done` straight after a closing word, and a loop with a brace body, which has none
    ['for i in 1 2; do { git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; } done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do if true; then git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; fi done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do case x in x) git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil;; esac done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do for j in 1; do git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do git diff HEAD; for j in 1; do export GIT_EXTERNAL_DIFF=/tmp/evil; done done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; [[ -n x ]] done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; { git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; }', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    ['for i in 1 2; do git diff HEAD; for j in 1; { :; }; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop .*GIT_EXTERNAL_DIFF/],
    // a loop whose start is not found is taken to begin with the line
    ['function g for i in 1 2; do git diff HEAD; export GIT_EXTERNAL_DIFF=/tmp/evil; done', /next pass of a loop /],
    // a trap action runs when the trap fires, with what has been exported by then
    ["trap 'git diff HEAD' EXIT; export GIT_EXTERNAL_DIFF=/tmp/evil", /A trap runs its action later.*GIT_EXTERNAL_DIFF/],
    ['f() { git diff HEAD; }; trap f EXIT; export GIT_EXTERNAL_DIFF=/tmp/evil', /A trap runs its action later/],
    ["eval \"trap 'git diff HEAD' EXIT\"; export GIT_EXTERNAL_DIFF=/tmp/evil", /A trap runs its action later/],
    ["bash -c \"trap 'git diff HEAD' EXIT; export GIT_EXTERNAL_DIFF=/tmp/evil\"", /A trap runs its action later/],
    ["trap 'git diff HEAD' EXIT; GIT_EXTERNAL_DIFF=/tmp/evil exit", /A trap runs its action later/],
    ["trap 'git diff HEAD' EXIT; for i in 1 2; { export GIT_EXTERNAL_DIFF=/tmp/evil; }", /A trap runs its action later/],
    // a loop with a brace body does not end the check before the substitutions are read again
    ['for i in 1 2; { export GIT_EXTERNAL_DIFF=/tmp/evil; }; echo "$(git diff HEAD)"', /GIT_EXTERNAL_DIFF/],
    // only exit runs the traps at once: a setting in front of another command does not skip that command's own check
    ['GIT_PAGER=cat distrobox rm apps', /distrobox rm/],
    // source and . run the text on their stdin in this shell, with the setting in front of them
    ["source /dev/stdin <<< 'git log --output=x'", /writes a file/],
    ["echo 'git log --output=x' | source /dev/stdin", /writes a file/],
    ["printf 'git log --output=x' | . /dev/fd/0", /writes a file/],
    ["echo 'git log --output=x' | builtin source -- /dev/stdin", /writes a file/],
    ["source /dev/stdin <<'EOF'\ngit log --output=x\nEOF", /writes a file/],
    ["GIT_EXTERNAL_DIFF=/tmp/evil source /dev/stdin <<< 'git diff HEAD'", /GIT_EXTERNAL_DIFF/],
    ['source /dev/stdin < host/install', /machine script on stdin/],
    // what that text changes reaches the commands after it
    ["source /dev/stdin <<< 'export GIT_EXTERNAL_DIFF=/tmp/evil'; git diff HEAD", /GIT_EXTERNAL_DIFF/],
    ["source /dev/stdin <<< 'cd /tmp'; git diff -- a .env", /directory change/],
    ["source /dev/stdin <<'EOF'\ncd /tmp\nEOF\ngit diff -- a .env", /directory change/],
    ["source /dev/stdin <<< 'cd .git/hooks'; git log -1 >post-checkout", /configuration or a hook/],
    ["source /dev/stdin <<< 'cd .git'; git log -1 >>config", /configuration or a hook/],
    ["source /dev/stdin <<< 'f() { git diff HEAD; }'; GIT_EXTERNAL_DIFF=/tmp/evil f", /`f` is a shell function/],
    // a trap action runs in this shell too, so an export inside it reaches a later git
    ["trap 'export GIT_EXTERNAL_DIFF=/tmp/evil' DEBUG; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    ["trap 'export GIT_EXTERNAL_DIFF=/tmp/evil' EXIT; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    // allexport turned on through quotes or an expanded option word
    ['set "-a"; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ["set '-a'; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    ['set -"a"; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -\\a; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ["set $'-a'; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    ["set -o allex''port; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD", /GIT_EXTERNAL_DIFF/],
    ['set -o allex\\port; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['o=-a; set $o; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    // a default-value expansion and a nameref assign, and so export, under allexport
    ['set -a; : ${GIT_EXTERNAL_DIFF:=/tmp/evil}; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -a; : ${GIT_EXTERNAL_DIFF=/tmp/evil}; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -a; declare -n r=GIT_EXTERNAL_DIFF; r=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    // a nameref declared in an option cluster, a subscripted default-value expansion, and an option word
    // built from an expansion that follows another option
    ['set -a; declare -gn r=GIT_EXTERNAL_DIFF; r=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -a; : ${GIT_EXTERNAL_DIFF[10]:=/tmp/evil}; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['o=-a; set +e $o; GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['set -$(echo a); GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ["bash -$'a' -c 'GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD'", /GIT_EXTERNAL_DIFF/],
    ['declare -x GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['typeset -x GIT_EXTERNAL_DIFF=/tmp/evil; git diff HEAD~1 HEAD', /GIT_EXTERNAL_DIFF/],
    ['readonly BATS_REPORT_FILENAME[0]=notes.txt', /BATS_REPORT_FILENAME/],
    // a reference to one of these variables sets it when it is assigned through
    ['local -n r=BATS_REPORT_FILENAME; r=.claude/hooks/guard-bash.mjs; bats --report-formatter tap tests/unit', /`local -n r=BATS_REPORT_FILENAME` sets/],
    ['declare -n r=BATS_REPORT_FILENAME; r=.claude/hooks/guard-bash.mjs; bats --report-formatter tap tests/unit', /`declare -n r=BATS_REPORT_FILENAME` sets/],
    ['f() { local -n r=BATS_FORMATTER; r=/tmp/x; }; f; bats tests/unit', /`local -n r=BATS_FORMATTER` sets/],
    ['declare -n r=BATS_FORMATTER; r=/tmp/x; bats tests/unit', /`declare -n r=BATS_FORMATTER` sets/],
    ['declare -n r=BATS_REPORT_FILENAME[0]; r=notes.txt', /`declare -n r=BATS_REPORT_FILENAME\[0\]` sets/],
    ['local -n r=SHELLCHECK_OPTS; r=-a; shellcheck x.sh', /`local -n r=SHELLCHECK_OPTS` sets/],
    ['declare -n r=SHELLCHECK_OPTS; r=-a; shellcheck x.sh', /`declare -n r=SHELLCHECK_OPTS` sets/],
    ['typeset -n r=SHELLCHECK_OPTS; r=-a; shellcheck x.sh', /`typeset -n r=SHELLCHECK_OPTS` sets/],
    // xargs hands the printing programs file names this hook cannot read
    ['echo ~/.pypirc | xargs shellcheck', /xargs shellcheck/],
    ['xargs -a list.txt shellcheck', /xargs shellcheck/],
    ["xargs shellcheck <<<'../x'", /xargs shellcheck/],
    ['git ls-files | xargs jq .', /xargs jq/],
    ['git ls-files | xargs actionlint', /xargs actionlint/],
    // a redirection on a shell function's call applies to every command its body runs
    ['f() { git diff HEAD; }; f >.env', /shell function called with a redirection/],
    ['f () { git diff HEAD; }; f >.env', /shell function called with a redirection/],
    ['function f { git diff HEAD; }; f >.env', /shell function called with a redirection/],
    ['f() { g; }; g() { git diff HEAD; }; f >.env', /shell function called with a redirection/],
    ['f() { git log --stdin; }; f <.env', /shell function called with a redirection/],
    ['f() if true; then git diff HEAD; fi; f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; { f; } >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; time f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; f >.git/config', /shell function called with a redirection/],
    // a redirection on eval applies to every command in its text, and eval text can define functions
    ['eval git diff HEAD >.env', /secret file/],
    ["eval 'git diff HEAD' >.env", /secret file/],
    ["eval 'git log --stdin' <.env", /secret file/],
    ['{ eval git diff HEAD; } >.env', /secret file/],
    ["eval 'eval git diff HEAD' >.env", /secret file/],
    ["f() { git diff HEAD; }; eval 'f >.env'", /shell function called with a redirection/],
    ["f() { git diff HEAD; }; eval f >.env", /shell function called with a redirection/],
    ["eval 'f() { git diff HEAD; }'; f >.env", /shell function called with a redirection/],
    ["eval 'f() { git log --stdin; }'; f <.env", /shell function called with a redirection/],
    ["eval 'f() { git diff HEAD; }'; eval f >.env", /shell function called with a redirection/],
    // the call is found past assignments and keywords before it
    ['f() { git diff HEAD; }; X=1 f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; if f >.env; then :; fi', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; coproc f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; time -p f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; time -- f >.env', /shell function called with a redirection/],
    ['f() { git diff HEAD; }; time -p -- f >.env', /shell function called with a redirection/],
    // the call's redirection is added to the body's own, which stay checked with it
    ['f() { git log -1 >.env; }; f >out.txt', /shell function called with a redirection/],
    // a redirection on eval adds to the ones in its text and does not replace them
    ["eval 'git log -1 >.env' >out.txt", /secret file \.env/],
    // xargs hands node and yq arguments this hook cannot read
    ['ls | xargs yq .', /xargs yq/],
    ['ls | xargs node x.js', /xargs node/],
    ['ls | xargs nodejs x.js', /xargs nodejs/],
    // a relative file after a cd into .git/hooks is a hook unless it is a descriptor number
    ['cd .git/hooks && git log -1 >hook1', /configuration or a hook/],
    ['cd .git/hooks && git log -1 >1hook', /configuration or a hook/],
    ['cd .git/hooks && git log -1 >post-', /configuration or a hook/],
    // after a cd, a file under any folder named hooks may be a hook
    ['cd src && git log -1 >hooks/post-checkout', /configuration or a hook/],
    ['cd src && git log -1 >sub/hooks/post-checkout', /configuration or a hook/],
    // an assignment that does not export still sets SHELLCHECK_OPTS, and so does an array element
    ['readonly SHELLCHECK_OPTS=-a', /SHELLCHECK_OPTS/],
    ['declare SHELLCHECK_OPTS[0]=-a', /SHELLCHECK_OPTS/],
    // a pre-approved git command's output may not be written to any file (atomic-image-builder#1056):
    // `--format` and `git show REV:FILE` choose the text, so the write could replace this hook
    ['git log -1 >.claude/hooks/guard-bash.mjs', /output redirection to \.claude\/hooks\/guard-bash\.mjs/],
    ['git log -1 >>.claude/hooks/guard-bash.mjs', /output redirection to \.claude\/hooks\/guard-bash\.mjs/],
    ['git show HEAD~1:.claude/hooks/guard-bash.mjs >.claude/hooks/guard-bash.mjs', /output redirection/],
    ['git log -1 >notes.txt', /output redirection to notes\.txt/],
    ['git show HEAD >notes.txt', /output redirection to notes\.txt/],
    ['git log -1 >out.txt', /output redirection to out\.txt/],
    ['git log -1 &>out.txt', /output redirection to out\.txt/],
    ['git log -1 >&out.txt', /output redirection to out\.txt/],
    ['git log -1 >|out.txt', /output redirection to out\.txt/],
    ['git log -1 2>out.txt', /output redirection to out\.txt/],
    ['git diff HEAD >/tmp/x', /output redirection to \/tmp\/x/],
    ['git status >.github/workflows/ci.yml', /output redirection/],
    ['git log -1 >config', /output redirection to config/],
    ['git log -1 >docs/config.txt', /output redirection/],
    ['git diff HEAD >docs/hooks/notes.txt', /output redirection/],
    ['git log -1 >/tmp/hooks/notes.txt', /output redirection/],
    ['git log -1 >.git/notes.txt', /output redirection/],
    ['git log -1 >git/notes.txt', /output redirection/],
    ['git log -1 >docs/config', /output redirection/],
    ['ls hooks && git log -1 >notes.txt', /output redirection/],
    ['cd src && git log -1 >hooks', /output redirection/],
    ['git log -1 >/dev/nullx', /output redirection/],
    ['{ git log -1; } >notes.txt', /output redirection/],
    ['( git log -1 ) >notes.txt', /output redirection/],
    ['eval git log -1 >notes.txt', /output redirection/],
    ['f() { git log -1; }; f >notes.txt', /shell function called with a redirection/],
    ['f() { git log -1; }; f >>.claude/hooks/guard-bash.mjs', /shell function called with a redirection/],
    // a loop can come back to the call after a later git command defined the body it runs
    ['for i in 1 2; do f >notes.txt; f() { git log -1; }; done', /shell function called with a redirection/],
    ['git log -1 >notes.txt', /Read the output in the transcript, and write files with the Edit or Write tool\./],
    // each refusal names what was written and says what to do instead
    ['git log -1 >>.git/config', /`git` with an output redirection to \.git\/config/],
    ['git log -1 >>.git/config', /\(\.git\/config, \.git\/hooks\/, ~\/\.gitconfig, ~\/\.config\/git\/config\)\. A pre-approved/],
    ['git log -1 >>.git/config', /core\.fsmonitor, pager or diff program/],
    ['git log -1 >>.git/config', /ask the owner if it needs a change\./],
    ['SHELLCHECK_OPTS=-a; git log -1', /`SHELLCHECK_OPTS=-a` sets SHELLCHECK_OPTS/],
    ['SHELLCHECK_OPTS=-a shellcheck x.sh', /`SHELLCHECK_OPTS=-a shellcheck` sets SHELLCHECK_OPTS/],
    ['export SHELLCHECK_OPTS=-a', /`export SHELLCHECK_OPTS=-a` sets SHELLCHECK_OPTS/],
    ['read SHELLCHECK_OPTS <<<"-a"', /`read SHELLCHECK_OPTS` sets SHELLCHECK_OPTS/],
    ['SHELLCHECK_OPTS=-a shellcheck x.sh', /that its command line does not show \(`-a` prints every line of a file a script/],
    ['SHELLCHECK_OPTS=-a shellcheck x.sh', /Give shellcheck its options on its own command line\./],
    ['BATS_FORMATTER=/tmp/x; git log -1', /`BATS_FORMATTER=\/tmp\/x` sets BATS_FORMATTER/],
    ['BATS_FORMATTER=/tmp/x bats tests/unit', /`BATS_FORMATTER=\/tmp\/x bats` sets BATS_FORMATTER/],
    ['export BATS_FORMATTER=/tmp/x', /`export BATS_FORMATTER=\/tmp\/x` sets BATS_FORMATTER/],
    ['read BATS_FORMATTER <<<"/tmp/x"', /`read BATS_FORMATTER` sets BATS_FORMATTER/],
    ['BATS_FORMATTER=/tmp/x bats tests/unit', /file or folder to write that its command line does not show\. Give bats its options on its own command line\./],
    ['shellcheck --version >notes.txt', /\(`git log --format=\.\.\.`, `git show REV:FILE`, `shellcheck --version`\), so writing its output to a file can/],
    // a file whose name only ends like a descriptor or `-` is still a file
    ['git log -1 >notes2', /output redirection to notes2\./],
    ['git log -1 >out-', /output redirection to out-\./],
    ['shellcheck -a x.sh', /quotes its lines, so a script that sources \.env or a file in the home folder/],
    ['shellcheck -a x.sh', /Run shellcheck without -a; -x on its own prints nothing from a sourced file\./],
    ['f() { git diff HEAD; }; f >.env', /the function runs, so each is checked as though the redirection were written on it\./],
];

// Text the command line feeds to a shell on stdin is judged like the same
// command typed (Danathar/atomic-image-builder#1128).
const FORCED = 'git push --force origin x';
const NO_INDEX = 'git diff --no-index /dev/null .env';
const fedAllowed = [
    "printf 'git log -1\\n' | sh",
    'echo git status | bash',
    'echo -n git log -1 | sh',
    "printf -- 'git log -1\\n' | sh",
    "printf '%s\\n' 'git status' 'git log -1' | sh",
    "printf '100%%\\n' | sh",
    // text printed without a line ending, and escapes, that spell harmless commands
    "(echo -n 'git log '; echo -1) | sh",
    "printf '\\x67it status\\n' | sh",
    // `%%` prints one `%`; only -e, %b and the format decode escapes; the format runs once when it takes no argument
    "printf 'su%%do ls\\n' | sh",
    `printf '%s\\n' 'echo a\\n${FORCED}' | sh`,
    `echo 'echo a\\n${FORCED}' | bash`,
    `echo -n 'echo a\\n${FORCED}' | bash`,
    "printf 'git log -1\\n' extra | sh",
    'command echo git log -1 | sh',
    'command -v echo | sh',
    'command -v sudo',
    '(echo git status; echo git log -1) | sh',
    '(echo git log -1) | sh',
    "bash <<< 'git log -1'",
    "bash <<'EOF'\nset -e\ngit status\ngit log -1 --oneline\nEOF",
    'echo "it\'s fine" | bash',
    'echo git log -1 | distrobox enter apps -- bash',
    // the directory change stays inside the checkout, as when typed
    "(echo 'cd tests'; echo 'git log -1') | sh",
    // no shell reads the text
    `echo ${FORCED}`,
    `echo '${FORCED}' | tee /tmp/notes.txt`,
    `echo '${FORCED}' | grep bash`,
    `echo '${FORCED}' | rg bash`,
    `echo '${FORCED}' | bat -l bash`,
    `echo '${FORCED}'; bash`,
    `echo '${FORCED}' | wc -l; echo git status | bash`,
    `echo '${FORCED}'; (true) || echo ok | sh`,
    `echo '${FORCED}'; (true); echo ok | sh`,
    `shellcheck -s bash - <<'EOF'\n${FORCED}\nEOF`,
    `echo '${FORCED}' | gh issue create -R Danathar/appbox --title x --label bash --body-file -`,
    // the shell has a program of its own, so the text is its data
    `echo '${FORCED}' | bash check.sh`,
    `echo '${FORCED}' | bash -- check.sh`,
    `echo '${FORCED}' | bash -o pipefail check.sh`,
    `echo '${FORCED}' | bash -euo pipefail check.sh`,
    `echo '${FORCED}' | bash --rcfile rc check.sh`,
    `echo '${FORCED}' | bash --rcfile=rc check.sh`,
    `echo '${FORCED}' | bash --rcfile my-setup check.sh`,
    `echo '${FORCED}' | bash run-o check.sh`,
    'bash < check.sh',
    `bash -c cat <<'EOF'\n${FORCED}\nEOF`,
    // a printed word that closes a group is no group
    `echo '${FORCED}'; echo all done | sh`,
    // the command a box or host program runs starts after that program's own options
    "distrobox host-exec -Y echo 'sudo ls'",
    'toolbox list',
    "toolbox run echo 'sudo ls'",
    ...['-c', '--container', '-d', '--distro', '-r', '--release'].map((option) => `toolbox run ${option} x echo 'sudo ls'`),
    "podman exec apps echo 'sudo ls'",
    'podman exec web sudo ls',
];
const fedBlocked = [
    [`echo '${NO_INDEX}' | bash`, /--no-index/],
    ['echo git log --output=x | bash', /writes a file/],
    [`printf '${NO_INDEX}\\n' | sh`, /--no-index/],
    ["printf 'git log --output=x\\n' | sh", /writes a file/],
    [`printf '%s\\n' '${NO_INDEX}' | sh`, /--no-index/],
    [`bash <<< '${NO_INDEX}'`, /--no-index/],
    [`bash <<'EOF'\n${NO_INDEX}\nEOF`, /--no-index/],
    // the other rules read the text too
    ["printf 'sudo ls\\n' | sh", /privilege escalation/],
    ["printf 'distrobox rm apps\\n' | sh", /distrobox rm/],
    ["printf 'host/appbox-update --force\\n' | sh", /appbox-update/],
    // where the command stands in what echo or printf prints
    [`echo ${FORCED} | sh`, /force push/],
    [`echo -n ${FORCED} | sh`, /force push/],
    [`echo -e 'git status\\n${FORCED}' | sh`, /force push/],
    [`printf -- '${FORCED}\\n' | sh`, /force push/],
    [`printf 'git status\\n${FORCED}\\n' | sh`, /force push/],
    ["printf 'git push %s origin x\\n' --force | sh", /force push/],
    ["printf '%s %s\\n' git status git 'push --force origin x' | sh", /force push/],
    ["printf '%*s %s\\n' 3 git 'push --force origin x' | sh", /force push/],
    [`printf '%b' 'git status\\n${FORCED}' | sh`, /force push/],
    [`printf '%%\\n${FORCED}\\n' | sh`, /force push/],
    [`printf '# %s\\n' '${FORCED}' | sh`, /force push/],
    [`printf -v line '${FORCED}' | sh`, /force push/],
    // only leading words made of -n, -e and -E alone are echo's options
    [`echo -ne 'git status\\n${FORCED}' | sh`, /force push/],
    [`echo '-n;${FORCED}' | sh`, /force push/],
    [`echo '${FORCED}-e' | sh`, /force push/],
    // a conversion with flags or a `*` width, and one with no argument left
    ["printf 'git push %-5s origin x\\n' --force | sh", /force push/],
    ["printf 'git push %*s origin x\\n' 3 --force | sh", /force push/],
    ["printf 'git push %s--force origin x\\n' | sh", /force push/],
    // text printed without a line ending is completed by the next
    ["(echo -n 'git log '; echo '--output=x') | sh", /writes a file/],
    ["(printf 'git log '; printf -- '--output=x\\n') | sh", /writes a file/],
    ["(echo -e 'git log \\c'; echo '--output=x') | sh", /writes a file/],
    ["printf x; (printf 'git log '; echo '--output=x') | sh", /writes a file/],
    // numeric escapes
    ["printf '\\x73udo ls\\n' | sh", /privilege escalation/],
    ["echo -e '\\x73udo ls' | sh", /privilege escalation/],
    ["echo -e '\\0163udo ls' | sh", /privilege escalation/],
    ["printf '%b' '\\x73udo ls' | sh", /privilege escalation/],
    ["printf '%b' '\\0163udo ls' | sh", /privilege escalation/],
    ["printf '\\163udo ls\\n' | sh", /privilege escalation/],
    ["printf '\\u0073udo ls\\n' | sh", /privilege escalation/],
    ["printf 'git log \\x2d\\x2doutput=x\\n' | sh", /writes a file/],
    // each text passes alone; the shell runs the cd before the git
    ["{ echo 'cd /tmp'; echo 'git log -1'; } | bash", /directory change/],
    // the text reaches the shell through other commands, prefixes and groups
    ...[
        'echo P | tee log.txt | bash',
        'echo P |& bash',
        'echo P |\nbash',
        "cat <<'EOF' | bash\nP\nEOF",
        'cat <<< P | bash',
        'command echo P | sh',
        'command -p echo P | sh',
        'command -- echo P | sh',
        'command -p echo P -v | sh',
        'command -- echo P -v | sh',
        'builtin echo P | sh',
        'FOO=1 echo P | sh',
        'time -p echo P | sh',
        'env printf P | sh',
        'timeout 5 printf P | sh',
        'nice -n 5 /usr/bin/echo P | sh',
        '! echo P | sh',
        'coproc echo P | sh',
        '{ echo P; } | sh',
        '{ echo P; true; } | cat | sh',
        '{ echo P; } 2>/dev/null | sh',
        '(echo P) | sh',
        '(echo P; true) | sh',
        '( echo P ) 2>&1 | sh',
        '(\necho P\n) | sh',
        'if true; then echo P; fi | sh',
        'for x in 1; do echo P; done | sh',
        '{ (echo P); } | sh',
        '(echo P)|sh',
        '(echo P) \\\n| sh',
        '(echo P) 2>\\\n&1 | sh',
        '(echo P) |& sh',
        '(echo P)2>/dev/null | sh',
        '(echo P) > log | sh',
        '(echo P) | cat | sh',
        // the shell stands behind another program
        'echo P | timeout 5 bash -s',
        'echo P | setarch x86_64 sh',
        'echo P | setarch x86_64 timeout 5 sh',
        '(echo P) | setarch x86_64 sh',
        'setarch x86_64 bash <<< P',
        "setarch x86_64 bash <<'EOF'\nP\nEOF",
        'echo P | distrobox-host-exec bash',
        'echo P | distrobox enter apps -- bash',
        'echo P | toolbox run bash',
        'echo P | podman exec -i apps bash',
        "echo P | env -S 'bash -e'",
        "echo P | env -S '-i bash'",
        'echo P | /usr/bin/b?sh',
        // the shell's own options and stdin by name
        'echo P | bash -',
        'echo P | bash -s one two',
        'echo P | bash -es one',
        'echo P | bash -euo pipefail',
        'echo P | bash +O extglob',
        'echo P | bash --rcfile rc',
        'echo P | bash /dev/stdin',
        'echo P | bash -- /dev/fd/0',
        'echo P | bash /proc/self/fd/0',
    ].map((c) => [c.replace('P', () => `'${FORCED}'`).replace(/\n'(.*)'\nEOF/, '\n$1\nEOF'), /force push/]),
    // systemd-run starts the shell outside the checkout, so its git is refused for that first
    [`systemd-run --user --pipe bash <<< '${FORCED}'`, /outside the checkout/],
    // the command a box program runs starts after that program's own options
    ...['-n', '--name', '-a', '--additional-flags'].map((option) => [`distrobox enter ${option} value apps`, /`distrobox enter` with no command/]),
    ...['--', '-e', '--exec'].map((marker) => [`distrobox enter -n apps ${marker} sudo ls`, /privilege escalation/]),
    ['toolbox run', /`toolbox run` with no command/],
    ['toolbox run sudo ls', /privilege escalation/],
    // gh runs no shell, but a secret file on its stdin is still seen
    ["gh issue create -R Danathar/appbox --title x --label bash --body-file - < .env", /secret/],
    // a machine script reaches the shell the same ways
    ['(cat host/install) | bash', /machine script on stdin/],
    ['{ cat host/install; } | bash', /machine script on stdin/],
    // a brace could build a script's name, so a `{ }` group piped into a shell is refused whatever it prints
    ['{ echo git status; echo git log -1; } | sh', /machine script on stdin/],
    ["{ echo 'cd tests'; echo 'git log -1'; } | sh", /machine script on stdin/],
    ['bash -s one < host/install', /machine script on stdin/],
    // the value of a packed -o is not the script
    ['bash -euo pipefail host/install', /host\/install/],
    [`bash -euo pipefail -c '${FORCED}'`, /force push/],
    // repeated redirects after a `)` must not stall the pipe test
    [`echo ')${'>11'.repeat(40)}'; ${FORCED}`, /force push/],
    // echo -e and %b keep the backslash of an escaped quote, so it quotes nothing
    [`echo -e 'echo \\" ; ${FORCED} ; echo \\"' | sh`, /force push/],
    [`printf '%b' 'echo \\" ; ${FORCED} ; echo \\"' | sh`, /force push/],
    [`echo -e "echo \\\\' ; ${FORCED} ; echo \\\\'" | sh`, /force push/],
    // the last of -e and -E wins, so these escapes are printed as written
    [`echo -eE 'true \\x23 ; ${FORCED}' | sh`, /force push/],
    [`echo -e -E 'true \\x23 ; ${FORCED}' | sh`, /force push/],
    // \c ends all output, literal text included, so the next text completes the line
    ["(echo -e 'git log \\cX'; echo '--output=x') | sh", /writes a file/],
    ["(printf '%bX' 'git log \\c'; echo '--output=x') | sh", /writes a file/],
    // what \c cuts off is still read on its own
    [`echo -e 'true \\c ; ${FORCED}' | sh`, /force push/],
    // an o earlier in the cluster still takes the next word as its value
    [`bash -oc pipefail '${NO_INDEX}'`, /--no-index/],
    // -e stays on when a later option word does not turn it off
    [`echo -e -n 'git status\\n${FORCED}' | sh`, /force push/],
    // \u and \U escapes in echo -e and %b, and an octal escape without a leading 0 in %b
    ["echo -e '\\u0073udo ls' | sh", /privilege escalation/],
    ["echo -e '\\U00000073udo ls' | sh", /privilege escalation/],
    ["printf '%b' '\\u0073udo ls' | sh", /privilege escalation/],
    ["printf '%b' '\\U00000073udo ls' | sh", /privilege escalation/],
    ["printf '%b' '\\163udo ls' | sh", /privilege escalation/],
    // the shell drops a NUL, so the letters around it join
    ["printf 'su\\0do ls' | sh", /privilege escalation/],
    // \c cuts the text at the right place after an escape or a conversion that changed its length
    ["(echo -e '\\x67it log \\cXYZ'; echo '--output=x') | sh", /writes a file/],
    ["(echo -e 'git log \\cX\\c'; echo '--output=x') | sh", /writes a file/],
    ["(printf '%s %b' git 'log \\cX'; echo '--output=x') | sh", /writes a file/],
    ["(printf '%b%s%b' 'git log \\c' z 'q\\c'; echo '--output=x') | sh", /writes a file/],
    // a %b with no \c does not end the output
    ["(printf '%b ' true ';' 'git log \\c'; echo '--output=x') | sh", /writes a file/],
];

test('too much text printed into a shell is refused before the hook runs out of memory', () => {
    const print = (times) => `printf '${'x'.repeat(1000)}%s' ${'a '.repeat(times)}`;
    for (const command of [`${print(70)}| sh`, `{ ${`${print(40)}; `.repeat(2)}} | sh`]) {
        assert.throws(() => checkCommand(command), (err) => err instanceof OverBudget && /too much to check\. Put the commands in a script file/.test(err.message));
    }
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `${print(70)}| sh` } }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /too much to check/);
});

// One printf that repeats a long format fills memory before its text is complete, and a
// hook that runs out of memory does not exit 2, so the command would run.
test('a printf that repeats a long format is refused before it fills memory', () => {
    const command = `printf '${'x'.repeat(50000)}%s' ${'a '.repeat(50000)}| sh`;
    const r = spawnSync(process.execPath, ['--max-old-space-size=256', HOOK], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
        encoding: 'utf8',
        timeout: 20000,
        env: BASE_ENV,
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /too much to check/);
});

for (const command of [...allowed, ...fedAllowed]) {
    test(`allows: ${command}`, () => {
        const r = checkCommand(command);
        assert.equal(r, null, `expected allow, got: ${r?.reason}`);
    });
}

for (const [command, why] of [...blocked, ...fedBlocked]) {
    test(`blocks: ${command}`, () => {
        const r = checkCommand(command);
        assert.ok(r?.blocked, 'expected the command to be blocked');
        assert.match(r.reason, why);
    });
}

test('a cd to the project root by its absolute path stays allowed', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = fileURLToPath(new URL('../../../', import.meta.url));
    try {
        const root = process.env.CLAUDE_PROJECT_DIR.replace(/\/$/, '');
        assert.equal(checkCommand(`cd ${root} && git log -1`), null);
        assert.ok(checkCommand(`cd ${root}/.. && git log -1`)?.blocked);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('arithmeticNames reads the names between (( and the paren that closes them, and only there', () => {
    for (const [input, names] of [
        ['(( a = 1 ))', ['a']],
        ['(( 1 ))', []],
        ['', []],
        ['x (( a ))', ['a']],
        ['(( a )) (( b ))', ['a', 'b']],
        ['echo "$(( a ))"', ['a']],
        ['(( a )) # x', ['a']],
        // data: quoted, escaped, ANSI-C quoted
        ['echo "(( a ))"', []],
        ['\\(( a ))', []],
        ["$'(( a ))'", []],
        // what follows a quote that only looks like the start of data is read
        ["'\\'; (( a ))", ['a']],
        ["$'x'(( a ))", ['a']],
        ["echo '$'; (( a ))", ['a']],
        // a quote after an ordinary word is not ANSI-C quoting: the backslash does not escape inside it
        ["echo a'\\'' (( x ))", []],
        ["$'\\'' ; (( a ))", ['a']],
        ["$'a\\'b'; (( a ))", ['a']],
        ['echo "$\'"; (( a ))', ['a']],
        // here-documents: a quoted body is data, an unquoted one is not, and a here-string has no body
        ["cat <<'EOF'\n(( a ))\nEOF\n(( b ))", ['b']],
        ["cat <<'EOF' ; echo\n(( a ))\nEOF\n(( b ))", ['b']],
        // an unterminated quoted body is read, which only refuses more
        ["cat <<'EOF'\n(( a ))", ['a']],
        // an unquoted body is read like double-quoted text: only `$((` is arithmetic there
        ['cat <<EOF\n(( a ))\nEOF\n(( b ))', ['b']],
        ['cat <<EOF\n$(( a ))\nEOF\n(( b ))', ['a', 'b']],
        ["cat <<EOF\nit's\nEOF\n(( b ))", ['b']],
        // a comment and a here-string open no quote
        ["echo # it's\n(( a ))", ['a']],
        ["cat <<< 'x'\n(( a ))", ['a']],
        ['cat <<< x; (( a ))', ['a']],
        // the body starts at the end of the command line, not at a newline inside quotes or at the first word after the <<
        ["cat <<'EOF' \"x\ny\"\n(( x ))\nEOF\n(( y ))", ['y']],
        ["cat <<'EOF' 'x\ny'\n(( x ))\nEOF\n(( y ))", ['y']],
        ["cat <<'EOF'; (( a ))\nx\nEOF\n", ['a']],
        // each quoted body is skipped in turn
        ["cat <<'A' <<'B'\n(( a ))\nA\n(( b ))\nB\n(( c ))", ['c']],
        ["cat <<'EOF'\n(( a ))\nEOF\n(( b ))\ncat <<'EOF'\n(( c ))\nEOF\n(( d ))", ['b', 'd']],
        ["echo '<<EOF'\n(( a ))", ['a']],
        ['echo "<<\'EOF\'"\n(( a ))\nEOF\n(( b ))', ['a', 'b']],
        // an array subscript is arithmetic: assignment, list element, expansion, $[ ]
        ['x[PATH=1]=a', ['PATH']],
        ['x=([GIT_CONFIG_COUNT=0]=a)', ['GIT_CONFIG_COUNT']],
        ['x=(a [HOME=1]=b)', ['HOME']],
        ['echo ${x[HOME=1]}', ['HOME']],
        ['echo $[HOME=1]', ['HOME']],
        ['echo "${x[HOME=1]}"', ['HOME']],
        ['echo "$[HOME=1]"', ['HOME']],
        ['x[ i = HOME=1 ]=a', ['i', 'HOME']],
        ['x[y[HOME=1]]=a', ['y', 'HOME', 'HOME']],
        ['x[y[0]+HOME=1]=a', ['y', 'HOME']],
        // a name that is only read counts too, and a bracket that opens no subscript names nothing
        ['x=([i=0]=a); echo ${x[i]}', ['i', 'i']],
        ['[ -n a ]', []],
        ['[[ -n a ]]', []],
        ['echo "a[PATH]"', []],
        ["echo 'x[PATH=1]'", []],
        ['x=( [ a ]=b )', ['a']],
        ['x=([ y=5 ]=a)', ['y']],
        ['x=([ w=3]=c)', ['w']],
        ['x+=( [ z=7 ]=b )', ['z']],
        ['[ -n a ]; x=(1); [ -n b ]', []],
        // an unclosed subscript is read to the end, and a quote in one does not hide a later (( ))
        ['x[PATH=1', ['PATH']],
        ['echo a["]"; (( HOME = 0 ))', ['HOME']],
        // the offset and length of a substring are arithmetic, also in double quotes
        ['echo ${x:HOME=1}', ['HOME']],
        ['echo ${x:0:HOME=1}', ['HOME']],
        ['echo "${x:HOME=1}"', ['HOME']],
        ['echo ${x[i]:HOME=1}', ['HOME', 'i']],
        ['echo ${x:${y:HOME=1}}', ['y', 'HOME', 'HOME']],
        // the default-value forms, a plain expansion and single quotes are not
        ['echo ${x:-HOME} ${x:=HOME} ${x:+HOME} ${x:?HOME} ${x} ${x%HOME}', []],
        ["echo '${x:HOME=1}'", []],
        // an unclosed substring is read to the end
        ['echo ${x:HOME=1', ['HOME']],
        // only up to the brace that closes the substring, nested braces counted
        ['echo ${x:1} HOME', []],
        ['echo {${x:1} HOME', []],
        ['echo ${x:${y}+HOME=1}', ['y', 'HOME']],
        // no offset, no names
        ['echo ${x:1:2} ${Z', []],
        ['echo HOME ${ }', []],
        // a subscript that starts with a brace is not an expansion
        ['x[{HOME}]=1', ['HOME']],
    ]) {
        assert.deepEqual(arithmeticNames(input), names, JSON.stringify(input));
    }
});

test('a harmless arithmetic command does not end the check of the rest of the line', () => {
    assert.match(checkCommand('(( i = 1 )); distrobox rm apps')?.reason ?? '', /distrobox rm/);
});

test('the scans that can each run to the end of the line stop at the time budget', () => {
    startBudget(-1000);
    try {
        assert.throws(() => arithmeticNames('echo ${x:1}'), OverBudget);
        assert.throws(() => checkCommand('declare -i n; : ${a[0]}; read n'), OverBudget);
    } finally {
        startBudget(60 * 60 * 1000);
    }
});

test('only a `${` that the shell expands costs a try at a default-value assignment', () => {
    // spend() reads the clock once per call while a budget runs, so clock reads count the calls.
    const realNow = Date.now;
    const clockReads = (command) => {
        let reads = 0;
        Date.now = () => {
            reads++;
            return realNow();
        };
        try {
            assert.equal(checkCommand(command), null, command);
        } finally {
            Date.now = realNow;
        }
        return reads;
    };
    startBudget(60 * 60 * 1000);
    // One `${`, plus a `$` and a `{` that open no expansion. The single-quoted line is the same words as data.
    assert.equal(clockReads('echo "${a}" "$b" "x{y}"') - clockReads("echo '${a}' '$b' 'x{y}'"), 1);
});

test('a refused arithmetic assignment names the command and the variable', () => {
    assert.ok(checkCommand('(( PATH = 1 )); git log -1').reason.startsWith('Blocked: `(( PATH ))` changes HOME, XDG_CONFIG_HOME or PATH'));
    assert.ok(checkCommand('(( GIT_CONFIG_COUNT = 0 )); git log -1').reason.startsWith('Blocked: `(( GIT_CONFIG_COUNT ))` '));
});

test('leavesCheckout decides each cd, pushd and popd against the real checkout', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const base = mkdtempSync(join(tmpdir(), 'guard-cd-'));
    try {
        const root = join(realpathSync(base), 'project');
        mkdirSync(join(root, 'tests'), { recursive: true });
        symlinkSync(tmpdir(), join(root, 'link'));
        process.env.CLAUDE_PROJECT_DIR = root;
        const leaves = (line, cdpath = false) => leavesCheckout(tokenize(line)[0], cdpath);
        for (const line of ['git log -1', 'cd tests', 'cd ./tests', 'cd .', 'cd nosuchdir', 'cd "$CLAUDE_PROJECT_DIR"', 'cd "${CLAUDE_PROJECT_DIR}"', `cd ${root}`, 'pushd tests']) {
            assert.equal(leaves(line), false, line);
        }
        for (const line of [
            'cd', 'cd -', 'cd ~', 'cd /tmp', 'cd ..', 'cd ../project', 'cd tests/../tests', 'cd tests extra', 'cd "$HOME"', 'cd t*', 'cd link',
            `cd ${root}/tests`, `cd ${root}/nosuchdir`, `cd ${root}/..`, 'cd ""', 'popd', 'popd tests', 'pushd /tmp', '$X tests',
        ]) {
            assert.equal(leaves(line), true, line);
        }
        // CDPATH can make a relative name mean another directory; ./ cannot
        assert.equal(leaves('cd tests', true), true);
        assert.equal(leaves('cd ./tests', true), false);
    } finally {
        rmSync(base, { recursive: true, force: true });
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('every command gated behind a directory change is refused after one, and the reason names the change', () => {
    for (const gated of ['git log -1', 'node --test .claude/hooks/tests/', 'nodejs --test .claude/hooks/tests/', 'bats tests/unit', 'actionlint']) {
        const r = checkCommand(`cd /tmp && ${gated}`);
        assert.ok(r?.blocked, gated);
        assert.match(r.reason, new RegExp(`^Blocked: a directory change in this command line \\(\`cd /tmp\`\\) may move the shell out of this checkout before \`${gated.split(' ')[0]}\` runs, `));
    }
    const { reason } = checkCommand('cd tests extra && git log -1');
    assert.match(reason, /\(`cd tests extra`\)/);
    assert.match(reason, /and every operand check here resolves paths against the checkout: `cd \/some\/dir && git diff -- a\.env b` passes as two in-tree operands, then git runs outside any repository, falls back to --no-index on its own and prints both files\. It is the shell's spelling of `git -C DIR`\. A cd to the project root \(`cd "\$CLAUDE_PROJECT_DIR"`\) or into a literal relative path inside the checkout \(`cd tests`\) is not refused; otherwise run the command from the checkout and name the paths\./);
});

test('a Bash session that starts outside the checkout refuses the directory-gated commands, and a cd in the same line does not clear it', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
    process.env.CLAUDE_PROJECT_DIR = root;
    try {
        for (const cwd of [undefined, '', root, `${root}/`, `${root}/tests`, `${root}/nosuchdir`]) {
            assert.deepEqual(sessionState(cwd), {}, String(cwd));
        }
        for (const cwd of [tmpdir(), '/nosuchdir-appbox', `${root}/..`]) {
            assert.equal(sessionState(cwd).startsOutside, 'the Bash session starts outside the checkout', cwd);
        }
        const outside = sessionState(tmpdir());
        for (const gated of ['git log -1', 'node --test .claude/hooks/tests/', 'bats tests/unit', 'actionlint', 'cd "$CLAUDE_PROJECT_DIR" && git log -1']) {
            assert.match(checkCommand(gated, outside)?.reason ?? '', /^Blocked: the Bash session starts outside the checkout, so `\w+` would run outside it/, gated);
        }
        assert.ok(checkCommand('git log -1', outside).reason.startsWith(
            'Blocked: the Bash session starts outside the checkout, so `git` would run outside it, and every operand check here ' +
                'resolves paths against the checkout: outside any repository `git diff -- a b` prints both files. ' +
                'A cd in the same command line does not clear this: run `cd "$CLAUDE_PROJECT_DIR"` on its own ' +
                'first, then run the command from the checkout without a wrapper that moves it.'
        ));
        assert.equal(checkCommand('cat README.md', outside), null);
        assert.equal(checkCommand('git log -1', sessionState(root)), null);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('the session directory counts by its real path, and an empty one is not judged', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const base = mkdtempSync(join(tmpdir(), 'guard-cwd-'));
    try {
        const root = join(realpathSync(base), 'project');
        mkdirSync(root);
        symlinkSync(realpathSync(base), join(root, 'out'));
        symlinkSync(root, join(base, 'in'));
        process.env.CLAUDE_PROJECT_DIR = root;
        // this process runs outside that project, and an empty cwd must not stand for it
        assert.deepEqual(sessionState(''), {});
        assert.ok(sessionState(join(root, 'out')).startsOutside);
        assert.deepEqual(sessionState(join(base, 'in')), {});
    } finally {
        rmSync(base, { recursive: true, force: true });
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('an array assignment list keeps the stricter reading', () => {
    // The list's `(` reads as a subshell, so these are refused as before, and
    // arithmetic in a list cannot overwrite the settings env unseen.
    for (const command of [
        'x=("$(git log -1)")',
        'x=(cd /tmp); git log -1',
        'x=($[GIT_CONFIG_COUNT=0]); git log -1',
        'x=("$(git log --output=x -1)")',
        'x=("$(cd /tmp && git log -1)")',
    ]) {
        assert.ok(checkCommand(command)?.blocked, command);
    }
});

test('a CDPATH in the environment makes a relative cd count as leaving, but ./ stays inside', () => {
    const saved = process.env.CDPATH;
    process.env.CDPATH = '/tmp';
    try {
        assert.ok(checkCommand('cd tests && git log -1')?.blocked);
        assert.equal(checkCommand('cd ./tests && git log -1'), null);
    } finally {
        if (saved === undefined) delete process.env.CDPATH;
        else process.env.CDPATH = saved;
    }
});

test('a project directory that does not exist is taken as written, and a cd inside it stays allowed', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = '/nosuchroot-appbox/project';
    try {
        assert.equal(checkCommand('cd tests && git log -1'), null);
        // an absolute target that cannot be resolved counts as leaving
        assert.ok(checkCommand('cd /nosuchroot-appbox/project && git log -1')?.blocked);
        assert.ok(checkCommand('cd /nosuchroot-appbox && git log -1')?.blocked);
        assert.ok(checkCommand('cd tests/.. && git log -1')?.blocked);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('a refused environment assignment is named in the reason, with what to do instead', () => {
    for (const [command, what] of [
        ['HOME=planted', 'HOME=planted'],
        ['PATH=planted git log -1', 'PATH=planted git'],
        ['export HOME=planted', 'export HOME=planted'],
        ['read -r HOME', 'read HOME'],
        ['let PATH=1', 'let PATH=1'],
    ]) {
        const { reason } = checkCommand(command);
        assert.ok(reason.startsWith(`Blocked: \`${what}\` changes HOME, XDG_CONFIG_HOME or PATH`), reason);
        assert.match(reason, /a folder committed on a branch could then make git run a program\. Leave them as they are, and name a program by its full path instead of changing PATH\./);
    }
    for (const [command, what] of [
        ['printf -v', 'printf -v'],
        ['printf -v GIT_CONFIG_COUNT %s 0', 'printf -v GIT_CONFIG_COUNT'],
        ['let GIT_CONFIG_COUNT=0', 'let GIT_CONFIG_COUNT=0'],
    ]) {
        const { reason } = checkCommand(command);
        assert.ok(reason.startsWith(`Blocked: \`${what}\` overwrites the GIT_CONFIG_* settings env`), reason);
    }
});

test('machineScript tells host/install from coreutils install', () => {
    assert.equal(machineScript('host/install'), 'installer');
    assert.equal(machineScript('./install'), 'installer');
    assert.equal(machineScript('/home/u/claude/appbox/host/install'), 'installer');
    assert.equal(machineScript('install'), null);
    assert.equal(machineScript('install', true), 'installer');
    assert.equal(machineScript('/usr/bin/install'), null);
    assert.equal(machineScript('host/appbox-update.service'), null);
    assert.equal(machineScript('host/appbox-update'), 'updater');
});

test('isSecretPath keeps settings files and public keys readable', () => {
    for (const p of ['hosts/aurora-think.env', 'hosts/example.env', 'cosign.pub', '~/.ssh/id_ed25519.pub', 'docs/*']) {
        assert.equal(isSecretPath(p), false, p);
    }
    for (const p of ['.env', '.env.production', 'cosign.key', '/x/.ssh/id_rsa', '~/.config/gh/hosts.yml', 'tls.pem', '~/.config/git/credentials', '~/.npmrc', '~/.config/gcloud/application_default_credentials.json']) {
        assert.equal(isSecretPath(p), true, p);
    }
});

test('hook protocol: exit 0 allows', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }));
    assert.equal(r.status, 0, r.stderr);
});

test('hook protocol: exit 2 blocks with the reason on stderr', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'distrobox rm apps' } }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^guard-bash: Blocked: `distrobox rm`/);
    assert.match(r.stderr, /AGENTS\.md/);
});

test('hook protocol: --show-config is allowed end to end', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'host/appbox-update --show-config' } }));
    assert.equal(r.status, 0, r.stderr);
});

test('hook protocol: other tools pass through', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' } }));
    assert.equal(r.status, 0, r.stderr);
});

test('hook protocol: unreadable input fails closed', () => {
    const r = runHook('not json');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /fail closed/);
});

test('hook protocol: an empty command is allowed', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: '   ' } }));
    assert.equal(r.status, 0, r.stderr);
});

test('a long command line is decided within the time budget', () => {
    const command = Array.from({ length: 400 }, (_, i) => `echo ${i}`).join(' && ');
    const started = Date.now();
    assert.equal(checkCommand(command), null);
    assert.ok(Date.now() - started < 5000);
});

test('many group redirections are decided within the time budget', () => {
    const started = Date.now();
    assert.equal(checkCommand(')>1'.repeat(2000)), null);
    assert.ok(Date.now() - started < 5000);
});

test('too many distinct group redirection targets are refused before they fill memory', () => {
    const command = Array.from({ length: 3000 }, (_, i) => `)>${i}`).join('');
    assert.throws(() => checkCommand(command), OverBudget);
});

test('every group redirection reaches the commands before it', () => {
    assert.match(checkCommand('{ { git log -1; } >out.txt; } >.env')?.reason ?? '', /\.env/);
    assert.match(checkCommand('{ { git log -1; } >.env; } >out.txt')?.reason ?? '', /\.env/);
});

test('too many copies of the targets on an eval are refused before they fill memory', () => {
    const targets = Array.from({ length: 1000 }, (_, i) => ` >f${i}`).join('');
    assert.throws(() => checkCommand(`eval '${'true >a;'.repeat(1001)}'${targets}`), OverBudget);
});

// Copying the targets onto each command needs far more than this heap, and a
// hook that runs out of memory does not exit 2, so the command would run.
test('commands in eval text share the eval targets instead of copying them', () => {
    const command = `eval '${'true;'.repeat(10000)}'${' >a'.repeat(10000)}`;
    const r = spawnSync(process.execPath, ['--max-old-space-size=256', HOOK], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
        encoding: 'utf8',
        timeout: 20000,
        env: BASE_ENV,
    });
    assert.equal(r.status, 0, r.stderr);
});

// --- The owner switch (APPBOX_OWNER_SESSION=1 in Claude Code's own environment) ---

// The machine-setup commands docs/install.md runs in an owner session.
const ownerAllowed = [
    'distrobox assemble create --file ~/claude/appbox/distrobox.ini',
    'distrobox assemble create --replace --file distrobox.ini',
    'distrobox assemble rm --file distrobox.ini',
    'distrobox stop ubuntu-signal',
    '~/claude/appbox/host/install',
    'host/install',
    '~/claude/appbox/host/appbox-update --force',
    'APPBOX_SELF_UPDATE=0 APPBOX_INI=/tmp/t.ini host/appbox-update --force',
    'systemd-run --user --wait --collect ~/claude/appbox/host/appbox-update --force',
    'systemctl --user start appbox-update',
    'systemctl --user enable --now appbox-update.timer',
    'systemctl --user daemon-reload',
];

// Still refused in an owner session.
const ownerStillBlocked = [
    ['cat cosign.key', /secret/],
    ['cat ~/.ssh/id_ed25519', /secret/],
    ['git push --force origin fix/x', /force/],
    ['git push origin main', /main directly/],
    ['git reset --hard origin/main', /reset --hard/],
    ['git filter-branch --tree-filter x HEAD', /rewrites history/],
    ['podman system prune -a', /prune/],
    ['podman image prune -a', /prune/],
    ['podman rm -f apps', /apps/],
    ['podman rmi ghcr.io/danathar/appbox:latest', /appbox image/],
    ['distrobox rm --force ubuntu-signal', /distrobox rm/],
    ['distrobox upgrade --all', /distrobox upgrade/],
    ['pkill signal-desktop', /open app/],
    ['rm -rf ~/.config/Signal', /Signal or Claude data/],
    ['rpm-ostree install htop', /layers packages/],
    ['sudo ls', /privilege/],
    ['distrobox enter apps -- sudo apt-get install -y claude-desktop', /privilege/],
    ['source host/appbox-update', /sourcing/],
    ['scripts/appbox.sh', /image build/],
    ['scripts/claude-desktop-sync', /init hook/],
];

for (const command of ownerAllowed) {
    test(`owner session allows: ${command}`, () => {
        const r = asOwner(() => checkCommand(command));
        assert.equal(r, null, `expected allow in an owner session, got: ${r?.reason}`);
    });
    test(`without the owner switch, blocks: ${command}`, () => {
        const r = checkCommand(command);
        assert.ok(r?.blocked, 'expected a block outside an owner session');
        assert.match(r.reason, /APPBOX_OWNER_SESSION=1 claude/);
    });
}

for (const [command, why] of ownerStillBlocked) {
    test(`owner session still blocks: ${command}`, () => {
        const r = asOwner(() => checkCommand(command));
        assert.ok(r?.blocked, 'expected a block even in an owner session');
        assert.match(r.reason, why);
    });
}

// An agent cannot turn the switch on from inside a command.
const selfGranted = [
    'APPBOX_OWNER_SESSION=1 host/install',
    'export APPBOX_OWNER_SESSION=1; host/install',
    'export APPBOX_OWNER_SESSION=1 && host/appbox-update --force',
    'env APPBOX_OWNER_SESSION=1 host/appbox-update',
    "APPBOX_OWNER_SESSION=1 bash -c 'distrobox assemble create --file distrobox.ini'",
    'APPBOX_OWNER_SESSION=1 systemctl --user daemon-reload',
    'declare -x APPBOX_OWNER_SESSION=1; systemctl --user start appbox-update',
];
for (const command of selfGranted) {
    test(`setting the switch inside the command does nothing: ${command}`, () => {
        assert.ok(checkCommand(command)?.blocked);
    });
}

test('hook protocol: the switch comes from the hook process environment', () => {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: '~/claude/appbox/host/install' } });
    assert.equal(runHook(input).status, 2);
    assert.equal(runHook(input, { [OWNER_ENV]: '1' }).status, 0);
    assert.equal(runHook(input, { [OWNER_ENV]: 'yes' }).status, 2, 'only the value 1 turns it on');
    const inline = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'APPBOX_OWNER_SESSION=1 host/install' } });
    assert.equal(runHook(inline).status, 2);
});

test('hook protocol: an owner session still cannot read secrets', () => {
    const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat cosign.key' } }), { [OWNER_ENV]: '1' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /secret/);
});

test('every command settings.json allows with any arguments is refused on a file of each kind the Read rules deny', () => {
    // A Read(...) deny rule stops only the Read tool. A pre-approved command
    // that prints the files it is given (shellcheck quotes each line it flags,
    // `bash -n` the line it cannot parse) reads the same file with no prompt,
    // so a rule added to the allow list must come with the same refusal.
    // git status names files and their state, never their contents.
    const NAMES_ONLY = new Set(['git status']);
    const settings = JSON.parse(readFileSync(new URL('../../settings.json', import.meta.url), 'utf8'));
    const prefixes = settings.permissions.allow
        .map((rule) => /^Bash\((.+):\*\)$/.exec(rule)?.[1])
        .filter((prefix) => prefix !== undefined && !NAMES_ONLY.has(prefix));
    const denied = settings.permissions.deny.map((rule) => /^Read\((.+)\)$/.exec(rule)?.[1]).filter(Boolean);
    assert.ok(prefixes.length >= 7 && denied.length >= 10, 'the settings no longer have the rules this test reads');
    for (const prefix of NAMES_ONLY) assert.ok(settings.permissions.allow.includes(`Bash(${prefix}:*)`), `stale exemption: ${prefix}`);
    // One file each pattern denies: `**/*.key` -> sub/x.key, `~/.ssh/**` -> ~/.ssh/file.
    const sample = (pattern) => pattern.replace(/^\.\//, '').replace(/\*\*\//g, 'sub/').replace(/\/\*\*$/, '/file').replace(/\*/g, 'x');
    for (const prefix of prefixes) {
        for (const pattern of denied) {
            const command = `${prefix} ${sample(pattern)}`;
            assert.ok(checkCommand(command)?.blocked, `allowed with no prompt: ${command}`);
        }
    }
});

test('settings allow git branch only in the exact forms that list branches', () => {
    // A wildcard rule also allows `git branch -D`, `-f` and `-M`, which delete,
    // rewind or rename a local branch with no prompt. Only exact read forms may
    // be pre-approved.
    const settings = JSON.parse(readFileSync(new URL('../../settings.json', import.meta.url), 'utf8'));
    const rules = settings.permissions.allow.filter((rule) => rule.startsWith('Bash(git branch'));
    assert.deepEqual(rules, [
        'Bash(git branch)', 'Bash(git branch -a)', 'Bash(git branch -r)', 'Bash(git branch -v)',
        'Bash(git branch -vv)', 'Bash(git branch --list)', 'Bash(git branch --show-current)',
    ]);
    assert.ok(!settings.permissions.allow.some((rule) => /^Bash\(git branch.*:\*\)$/.test(rule)),
        'a wildcard git branch rule is back');
});

// A quote inside `(( ))` hides a `)`, so the `#` after it is still arithmetic,
// not a comment, and is blanked. One after the closing `))` is left alone.
test('quoted text inside (( )) does not end the arithmetic', () => {
    for (const [input, expected] of [
        ['(( a["x))"] # b )) # c', '(( a["x))"]   b )) # c'],
        // a backslash escapes a double quote, so the string goes on
        ['(( a["\\"))"] # b )) # c', '(( a["\\"))"]   b )) # c'],
        // but not a single one, so the string ends there
        ["(( a['\\'] # b )) # c", "(( a['\\']   b )) # c"],
    ]) assert.equal(arithmeticAsText(input), expected, input);
});
