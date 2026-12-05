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
import { arithmeticNames, checkCommand, isSecretPath, leavesCheckout, machineScript, OWNER_ENV, sessionState, systemdRunCommandStart, tokenize } from '../guard-bash.mjs';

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
    // reading HOME/PATH, and builtins that assign other names, stay allowed
    'echo "$HOME" && git status',
    // arithmetic on other names, and a subshell that only prints a name
    '(( i = 1 )); git log -1',
    '( echo PATH ); git log -1',
    // a directory change that stays inside the checkout
    'cd tests && git log -1',
    'cd ./tests && git log -1',
    'cd "$CLAUDE_PROJECT_DIR" && git log -1',
    'cd nosuchdir && git log -1',
    "cd tests && sh -c 'git log -1'",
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
];

// Commands the guard must refuse, each with a fragment of the reason.
const blocked = [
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
    ['git -C ~/claude/appbox fetch && git -C ~/claude/appbox reset --hard origin/main', /reset --hard/],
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
    ['cd /nosuchdir-appbox && git log -1', /directory change/],
    // a name the reader cannot spell is refused as that, before git is reached
    ['$X tests && git log -1', /running \$X/],
    ['cd tests extra && git log -1', /directory change/],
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
];

for (const command of allowed) {
    test(`allows: ${command}`, () => {
        const r = checkCommand(command);
        assert.equal(r, null, `expected allow, got: ${r?.reason}`);
    });
}

for (const [command, why] of blocked) {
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
    ]) {
        assert.deepEqual(arithmeticNames(input), names, JSON.stringify(input));
    }
});

test('a harmless arithmetic command does not end the check of the rest of the line', () => {
    assert.match(checkCommand('(( i = 1 )); distrobox rm apps')?.reason ?? '', /distrobox rm/);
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

test('the payload cwd determines whether the session starts outside the checkout', () => {
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const base = mkdtempSync(join(tmpdir(), 'guard-cwd-'));
    try {
        const real = realpathSync(base);
        const root = join(real, 'project');
        mkdirSync(join(root, 'tests'), { recursive: true });
        mkdirSync(join(real, 'project-other'));
        symlinkSync(real, join(root, 'out'));
        symlinkSync(root, join(real, 'in'));
        process.env.CLAUDE_PROJECT_DIR = root;
        for (const cwd of [undefined, null, '', 42]) {
            assert.deepEqual(sessionState(cwd), {}, String(cwd));
        }
        for (const cwd of [root, `${root}/`, join(root, 'tests'), join(root, 'nosuchdir'), join(real, 'in')]) {
            assert.equal(checkCommand('git status', sessionState(cwd)), null, cwd);
        }
        for (const cwd of [real, join(real, 'project-other'), join(root, 'out'), join(real, 'nosuchdir')]) {
            assert.match(checkCommand('git status', sessionState(cwd))?.reason ?? '', /session starts outside/, cwd);
        }
        for (const command of ['echo "$(git status)"', "sh -c 'git status'", 'cd tests && git status']) {
            assert.match(checkCommand(command, sessionState(real))?.reason ?? '', /session starts outside/, command);
        }
        assert.equal(checkCommand('cd "$CLAUDE_PROJECT_DIR"', sessionState(real)), null);
        // A cd to the root in the same line does not clear it; the reason says to cd on its own first.
        const oneLiner = checkCommand('cd "$CLAUDE_PROJECT_DIR" && git status', sessionState(real))?.reason ?? '';
        assert.match(oneLiner, /session starts outside/);
        assert.match(oneLiner, /so `git` would run outside it, and every operand check here resolves paths against the checkout/);
        assert.match(oneLiner, /A cd in the same command line does not clear this/);
        assert.match(oneLiner, /on its own first, then run the command/);
        assert.doesNotMatch(oneLiner, /is not refused/);
        process.env.CLAUDE_PROJECT_DIR = '/';
        assert.deepEqual(sessionState(real), {});
    } finally {
        rmSync(base, { recursive: true, force: true });
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
    }
});

test('hook protocol uses the payload cwd rather than the hook process cwd', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const run = (cwd) =>
        runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd }), { CLAUDE_PROJECT_DIR: root });
    const inside = run(root);
    assert.equal(inside.status, 0, inside.stderr);
    const outside = run('/');
    assert.equal(outside.status, 2, outside.stderr);
    assert.match(outside.stderr, /session starts outside the checkout/);
});

test('systemd-run may not start a directory-gated command', () => {
    for (const command of [
        'systemd-run --user -P git diff -- .bashrc .profile',
        'systemd-run --user -P --working-directory=/tmp git diff -- x README.md',
        'systemd-run --user -P -p WorkingDirectory=/tmp git diff -- x README.md',
        'systemd-run --user -p Environment=HOME=/tmp git diff',
        'systemd-run --user --property=Environment=HOME=/tmp git diff',
        'systemd-run --user -E XDG_CONFIG_HOME=/tmp git diff',
        'systemd-run --user node -e 1',
        "systemd-run --user bash -c 'git status'",
        // A decoy option value naming a reader, and a command quoted for a program the hook does not check.
        'systemd-run --user -P --description cat git diff -- .bashrc .profile',
        "systemd-run --user -P script -qc 'git diff -- .bashrc .profile' /dev/null",
        'systemd-run --user -P --unit rm git diff -- .bashrc .profile',
        'systemd-run --user -P --description cat node -e 1',
        // A command string the started program runs (sed's `e`) is checked as started by systemd-run.
        "systemd-run --user sed -n '1e git status' README.md",
        "systemd-run --user -P --working-directory=/tmp sed -n '1e node x.js' README.md",
        "systemd-run --user -P -p Environment=GIT_CONFIG_PARAMETERS=x sed -n '1e git status' README.md",
        'systemd-run --user -P sed -n "1e bats tests/unit" README.md',
    ]) {
        const reason = checkCommand(command)?.reason ?? '';
        assert.match(reason, /systemd-run starts `(?:git|node|bats)` as a user service/, command);
        assert.match(
            reason,
            /whose working directory and environment \(home folder by default, or --working-directory, -p WorkingDirectory=, --setenv, -E, -p Environment=\) are outside what this gate checks\./,
            command
        );
        assert.match(reason, /Run the command directly from the project/, command);
    }
    // An option systemd-run's reader does not know may take a value, so every later word may be the command.
    assert.match(checkCommand('systemd-run --user --frob cat git diff')?.reason ?? '', /systemd-run starts `git`/);
    assert.equal(checkCommand('systemd-run --user true'), null);
    assert.equal(checkCommand('git status'), null);
    // git or node named only in an option value or in the started command's own arguments is not started.
    for (const command of [
        'systemd-run --user grep -n node README.md',
        'systemd-run --user --unit=git true',
        'systemd-run --user -u git true',
        'systemd-run --user --description "git sync" true',
        'systemd-run --user -P echo git',
        // An option value that is the last word is not a command to start.
        'systemd-run --user --description git',
        'systemd-run --user --unit=git',
        'systemd-run --user --description "git sync"',
        // An option value that looks like HOME= is not an environment setting.
        'systemd-run --user --unit HOME=x echo hi',
        'systemd-run --user -u HOME=x echo hi',
        'systemd-run --user --frob --description HOME=x true',
    ]) {
        assert.equal(checkCommand(command), null, command);
    }
    // flatpak-spawn starts the command in the caller's directory, so it is not refused as systemd-run is.
    assert.equal(checkCommand('flatpak-spawn --host git status'), null);
    // A command quoted for a program the hook does not check is still checked behind flatpak-spawn.
    assert.match(checkCommand("flatpak-spawn --host script -qc 'git diff -- .env' /dev/null")?.reason ?? '', /secret file \.env/);
});

test('flatpak-spawn looks through to the command it runs', () => {
    // A machine script or a variable standing for a command is refused behind flatpak-spawn as when run directly.
    for (const command of [
        'flatpak-spawn --host appbox-update',
        'flatpak-spawn --host "$X"',
        'X=host/appbox-update; flatpak-spawn --host "$X"',
        'flatpak-spawn --host host/appbox-update',
    ]) {
        assert.notEqual(checkCommand(command), null, command);
    }
});

test('flatpak-spawn may not change the folder or environment of the command it runs', () => {
    for (const command of [
        'flatpak-spawn --host --directory=/home/u/.config/gh git diff -- x hosts.yml',
        'flatpak-spawn --host --directory /home/u/.config/gh git diff -- x hosts.yml',
        'flatpak-spawn --host --env=HOME=/tmp git diff',
        'flatpak-spawn --host --env HOME=/tmp git diff',
        'flatpak-spawn --host --unset-env=GIT_CONFIG_COUNT git status',
        'flatpak-spawn --host --clear-env git status',
        // A value option read in its separate form does not hide a later option.
        'flatpak-spawn --forward-fd 3 --host --env=HOME=/tmp true',
        // Behind an option this cannot read every word may be an option.
        'flatpak-spawn --frob x --directory=/tmp true',
    ]) {
        const reason = checkCommand(command)?.reason ?? '';
        assert.match(reason, /flatpak-spawn --directory/, command);
        assert.match(reason, /Run the command directly from the project\./, command);
    }
    for (const command of [
        'flatpak-spawn --host --watch-bus true',
        // Words of the started command are its own arguments.
        'flatpak-spawn --host echo --env=HOME=/tmp',
        'flatpak-spawn --host -- echo --directory=/tmp',
        'flatpak-spawn --host --forward-fd=3 echo hi',
    ]) {
        assert.equal(checkCommand(command), null, command);
    }
});

test('systemd-run with only options, or nothing after --, starts no command', () => {
    assert.deepEqual(systemdRunCommandStart(['--user', '-E', 'A=1', '--wait']), { at: -1, sure: true, env: ['A=1'] });
    assert.deepEqual(systemdRunCommandStart(['--user', '--']), { at: -1, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart([]), { at: -1, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--user', '--', 'git']), { at: 2, sure: true, env: [] });
});

test('systemd-run reads every option it knows, and gives up on any other', () => {
    const valueLong = [
        '--unit', '--property', '--description', '--slice', '--uid', '--gid', '--nice', '--working-directory', '--setenv',
        '--machine', '--host', '--capsule', '--service-type', '--on-active', '--on-boot', '--on-startup', '--on-unit-active',
        '--on-unit-inactive', '--on-calendar', '--path-property', '--socket-property', '--timer-property',
    ];
    const flagLong = [
        '--user', '--system', '--scope', '--remain-after-exit', '--send-sighup', '--pty', '--pipe', '--quiet', '--collect',
        '--wait', '--no-block', '--no-ask-password', '--same-dir', '--shell', '--on-clock-change', '--on-timezone-change',
        '--slice-inherit', '--help', '--version',
    ];
    for (const option of valueLong) {
        const env = option === '--setenv' ? ['git'] : [];
        assert.deepEqual(systemdRunCommandStart([option, 'git', 'true']), { at: 2, sure: true, env }, option);
        assert.deepEqual(systemdRunCommandStart([`${option}=git`, 'true']), { at: 1, sure: true, env }, option);
    }
    for (const option of flagLong) {
        assert.deepEqual(systemdRunCommandStart([option, 'echo']), { at: 1, sure: true, env: [] }, option);
    }
    for (const letter of 'upEMHC') {
        const env = letter === 'E' ? ['git'] : [];
        assert.deepEqual(systemdRunCommandStart([`-${letter}`, 'git', 'true']), { at: 2, sure: true, env }, letter);
        assert.deepEqual(systemdRunCommandStart([`-${letter}git`, 'true']), { at: 1, sure: true, env }, letter);
    }
    for (const letter of 'rtPqGSdh') {
        assert.deepEqual(systemdRunCommandStart([`-${letter}`, 'echo']), { at: 1, sure: true, env: [] }, letter);
    }
    // A cluster of flags, then a value option with its value attached or in the next word.
    assert.deepEqual(systemdRunCommandStart(['-Pq', 'echo']), { at: 1, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-Pqu', 'x', 'echo']), { at: 2, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-PqEHOME=1', 'echo']), { at: 1, sure: true, env: ['HOME=1'] });
    assert.deepEqual(systemdRunCommandStart(['-PE', 'HOME=1', 'echo']), { at: 2, sure: true, env: ['HOME=1'] });
    assert.deepEqual(systemdRunCommandStart(['-PEHOME=1', 'echo']), { at: 1, sure: true, env: ['HOME=1'] });
    // Only --setenv and -E set the environment; the value of any other value option is not an assignment.
    assert.deepEqual(systemdRunCommandStart(['--unit', 'HOME=1', 'echo']), { at: 2, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-u', 'HOME=1', 'echo']), { at: 2, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--setenv']), { at: -1, sure: true, env: [''] });
    assert.deepEqual(systemdRunCommandStart(['-E']), { at: -1, sure: true, env: [''] });
    // A long option may be abbreviated to a prefix that names one option, not to one that names several.
    assert.deepEqual(systemdRunCommandStart(['--descr', 'git', 'true']), { at: 2, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--slice-i', 'echo']), { at: 1, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--slic', 'git', 'true']), { at: -1, sure: false, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--s', 'git', 'true']), { at: -1, sure: false, env: [] });
    // The first word that is not an option, or a lone `-`, is the command.
    assert.deepEqual(systemdRunCommandStart(['echo', 'git']), { at: 0, sure: true, env: [] });
    assert.deepEqual(systemdRunCommandStart(['--user', '-', 'echo']), { at: 1, sure: true, env: [] });
    // An option this does not know leaves the start unknown.
    assert.deepEqual(systemdRunCommandStart(['--frob', 'echo', 'git']), { at: -1, sure: false, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-Z', 'echo', 'git']), { at: -1, sure: false, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-PZ', 'echo', 'git']), { at: -1, sure: false, env: [] });
    assert.deepEqual(systemdRunCommandStart(['-E', 'HOME=1', '--ignore-failure', 'echo']), { at: -1, sure: false, env: ['HOME=1'] });
});

test('systemd-run behind an option it does not know is checked as starting every word', () => {
    assert.match(checkCommand('systemd-run --user --frob echo git')?.reason ?? '', /systemd-run starts `git`/);
    assert.match(checkCommand('systemd-run --user -Z echo git')?.reason ?? '', /systemd-run starts `git`/);
    // A lone `-` is the command, so what follows is its arguments.
    assert.match(checkCommand('systemd-run --user - echo git')?.reason ?? '', /systemd-run starts `git`/);
    assert.equal(checkCommand('systemd-run --user -Pq echo git'), null);
    assert.equal(checkCommand('systemd-run --user --descr git true'), null);
    assert.equal(checkCommand('systemd-run --user --slice git true'), null);
});

test('systemd-run may not add an Exec* command through a property', () => {
    for (const command of [
        "systemd-run --user -P -p 'ExecStartPre=/usr/bin/git diff -- .bashrc .profile' true",
        "systemd-run --user -P -p 'ExecStopPost=/usr/bin/git diff -- .bashrc .profile' true",
        "systemd-run --user -P -p 'ExecCondition=/usr/bin/git diff -- .bashrc .profile' true",
        "systemd-run --user -P -p 'ExecStartPost=/usr/bin/node x.js' true",
        "systemd-run --user -P -p'ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user -P --property='ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user -P --property 'ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user --socket-property='ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user --path-property 'ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user --timer-property='ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user -Pp 'ExecStopPost=/usr/bin/git status' true",
        // An option the reader cannot read leaves every word a possible Exec* property value.
        "systemd-run --user --frob -p 'ExecStartPre=/usr/bin/git status' true",
        "systemd-run --user --frob 'ExecStartPre=/usr/bin/git status' true",
        // With no command the property is the last option word.
        "systemd-run --user -S -p 'ExecStartPre=/usr/bin/git diff -- .bashrc .profile'",
        // A property value joined to -p behind another flag.
        'systemd-run --user -PpExecStartPre=/usr/bin/git\\ status true',
    ]) {
        const reason = checkCommand(command)?.reason ?? '';
        assert.match(reason, /systemd-run -p Exec\.\.\.=/, command);
        assert.match(reason, /Run the command directly from the project\./, command);
    }
    for (const command of [
        "systemd-run --user -p 'Environment=A=1' true",
        // A word of the started command is its own argument, not a property.
        "systemd-run --user echo ExecStartPre=x",
        "systemd-run --user -P echo -p ExecStartPre=x",
        // An option value that only contains Exec is not a property.
        'systemd-run --user --description=noExec true',
    ]) {
        assert.equal(checkCommand(command), null, command);
    }
});

test('systemd-run may not replace HOME for the command it starts', () => {
    // getopt_long takes a unique prefix of a long option (`--set`, `--sete`), and an unreadable option leaves HOME= anywhere refused.
    for (const option of ['--setenv=HOME=/tmp', '--setenv HOME=/tmp', '-E HOME=/tmp', '-EHOME=/tmp', '-PE HOME=/tmp', '-PEHOME=/tmp', '--set=HOME=/tmp', '--sete HOME=/tmp', '--frob -E HOME=/tmp',
        '--frob --setenv=HOME=/tmp', '--frob --setenv HOME=/tmp', '--ignore-failure --setenv=HOME=/tmp', '--ignore-failure --setenv HOME=/tmp',
        '--frob --set HOME=/tmp', '--frob -PE HOME=/tmp', '--frob -EHOME=/tmp', '--frob -PEHOME=/tmp',
        // A decoy option value naming a reader does not hide the HOME= setting after it.
        '-P --description cat --set=HOME=/tmp']) {
        const command = `systemd-run --user ${option} git diff`;
        const reason = checkCommand(command)?.reason ?? '';
        assert.match(reason, /systemd-run --setenv HOME/, command);
        assert.match(
            reason,
            /replaces the home folder, and with it the settings environment this hook relies on, for the command it starts\. Run the command directly from the project\./,
            command
        );
    }
    for (const command of [
        'systemd-run --user --setenv=MYHOME=/tmp true',
        'systemd-run --user --setenv MYHOME=/tmp true',
        'systemd-run --user -E LANG=C true',
        'systemd-run --user echo x--setenv=HOME=1',
        'systemd-run --user echo x--setenv HOME=1',
        'systemd-run --user echo -Ex HOME=1',
        // The same words are only data when an unknown option makes every word a candidate.
        'systemd-run --user --frob echo x--setenv=HOME=1',
        'systemd-run --user --frob echo x--setenv HOME=1',
        'systemd-run --user --frob echo x-E HOME=1',
        'systemd-run --user --frob echo -Ex HOME=1',
        'systemd-run --user --frob --setenv XHOME=1 true',
        'systemd-run --user --frob -E NOTHOME=1 true',
        'flatpak-spawn --host grep -E HOME= README.md',
        // HOME= in the started command's own arguments is not a systemd-run option.
        'systemd-run --user grep -E HOME= README.md',
    ]) {
        assert.equal(checkCommand(command), null, command);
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
    for (const p of ['.env', '.env.production', 'cosign.key', '/x/.ssh/id_rsa', '~/.config/gh/hosts.yml', 'tls.pem']) {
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
