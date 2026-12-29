#!/usr/bin/env node
// PreToolUse hook for Claude Code's Bash tool (wired up in .claude/settings.json).
//
// Threat model: this hook stops an agent that is following the rules in
// AGENTS.md from carelessly or accidentally damaging the machine it runs on,
// or the live `main` branch. It is NOT a sandbox against deliberate
// obfuscation (eval of built strings, variables that hold a command, scripts
// written to disk and then run). The real boundaries are review, the branch
// ruleset on `main`, and the token's repository access.
//
// Why: `main` is live. Every enrolled machine fast-forwards its checkout to it
// and runs host/appbox-update from it on the next timer run, and the developer's
// machine is usually one of them, with the real `apps` box holding Signal and
// Claude Desktop. host/appbox-update deletes and recreates that box and
// upgrades the apps inside it; host/install enables the timer that runs it. An
// agent that runs either "to see what happens" can cut off an open app,
// rebuild the user's real box, or change their notification state.
//
// Protocol (https://docs.anthropic.com/en/docs/claude-code/hooks): the hook
// receives JSON on stdin ({ tool_name, tool_input: { command }, cwd }). Exit 0 lets
// the call proceed; exit 2 blocks it and feeds stderr back to the model. Any
// failure inside the hook blocks (fail closed).
//
// What is blocked:
//   The repository's machine scripts
//   - Running host/appbox-update (also as ./host/appbox-update, by absolute
//     path, ~/claude/appbox/host/appbox-update, behind env/timeout/nohup/exec
//     and other wrappers, through bash/sh/zsh/... with or without -c, source,
//     `.`, bats, systemd-run, find -exec, distrobox-host-exec or inside
//     `distrobox enter`). The one exemption is `--show-config` as the first
//     argument: the script prints its settings and exits before it touches
//     git, podman or the box. The documented throwaway-ini test
//     (APPBOX_SELF_UPDATE=0 APPBOX_INI=/tmp/t.ini ... --force) is NOT exempt:
//     the hook cannot see what the ini says (it may name the real box and
//     image, or be written in the same command), and even a run that stops at
//     the failed pull first reads the real box and writes notification state
//     under ~/.local/state/appbox. That test is for the owner to run by hand.
//   - Running host/install (symlinks the units and enables the timer),
//     scripts/appbox.sh (image build step), scripts/claude-desktop-sync
//     (box-start init hook, which installs a package), scripts/appbox-launch
//     (installs a downloaded update, then starts the app) and
//     scripts/appbox-make-launchers (writes launchers as root in the box),
//     also by their installed paths under /usr/libexec/appbox.
//   - Behind any other program (`setarch x86_64 host/appbox-update`,
//     `prlimit ... host/install`, `script -qc '...'`), a machine script's path
//     is read as the command that program runs, with the same --show-config
//     exception; behind programs that only read or inspect files
//     (FILE_OPERAND_PROGRAMS: shellcheck, wc, cp, ls, gh, ...) it is data.
//     actionlint is one of those, but its -shellcheck/-pyflakes options name a
//     program it runs, so any non-empty value for them is refused.
//   - A shell's own options end at its first operand or `--`: `bash host/install
//     -n` runs host/install with $1=-n, so only `bash -n FILE` is a syntax check.
//   - `bash -n FILE` (syntax check), shellcheck, cat, grep and other readers of
//     those files are fine.
//   Owner switch: when Claude Code itself was started with
//   APPBOX_OWNER_SESSION=1 in its environment (`APPBOX_OWNER_SESSION=1 claude`,
//   the owner setting up or testing a machine per docs/install.md), the hook's
//   own process sees it and allows running host/appbox-update and host/install
//   (directly or through systemd-run), `distrobox assemble create|rm`,
//   `distrobox stop`, and `systemctl --user` changes to appbox units including
//   daemon-reload. Setting the variable inside a command (inline or export)
//   does nothing. Never relaxed by it: secret reads, force pushes and pushes to
//   main, history rewrites, prunes and --all removals, the `apps` box and image
//   removals, distrobox rm/upgrade, pkill of the apps, deleting app data,
//   sudo, rpm-ostree layering and apt/dpkg changes.
//   Boxes, containers and images
//   - distrobox rm|stop|upgrade, and their distrobox-rm/-stop/-upgrade forms, for
//     any box. `distrobox assemble rm`, and `distrobox assemble create` unless
//     it is a --dry-run: the repo's ini sets replace=true, so creating from it
//     deletes an existing box first.
//   - `distrobox enter` with no command (an interactive shell nobody sees);
//     a command given after `--` or `-e` is checked like any other command.
//     distrobox-host-exec and `toolbox run` likewise. toolbox rm/rmi.
//   - podman/docker/nerdctl/buildah rm, rmi, stop, kill, restart, pause of the
//     `apps` box or a ghcr.io/danathar/appbox image, any of them with
//     -a/--all or a name built by a substitution, every prune and
//     `system reset`, `volume rm --all`, and `run|create --replace` of `apps`.
//     `exec` into `apps` checks the command it runs.
//     Targets that xargs fills in at run time count as unseen and are refused.
//   - pkill/killall of Signal or Claude (distrobox shares the host PID
//     namespace, so that kills the user's open app).
//   - rm, rmdir, shred, unlink, mv or truncate of the live app data
//     (~/.config/Signal, ~/.config/Claude), ~/.local/state/appbox, the
//     exported apps-* launchers, ~/.config/systemd/user, or the checkout
//     ~/claude/appbox itself.
//   Host changes
//   - systemctl start/stop/enable/disable/restart/mask/... of any appbox unit,
//     and `systemctl --user daemon-reload` (it loads unit files from the
//     checkout; the owner does that on each machine after a merge).
//   - sudo, doas, pkexec, run0, su, runuser, anywhere in a wrapper chain.
//   - rpm-ostree and bootc subcommands other than status (no layering).
//   - apt, apt-get, apt-mark and dpkg subcommands that change packages (on the
//     host or inside a box); queries are fine.
//   Secrets
//   - Reading a secret file with a program that prints it (cat, less, head,
//     tail, sed, awk, grep, strings, xxd, base64, jq, an editor, ...; the
//     checkers shellcheck, actionlint, bats, shfmt and checkbashisms, which
//     quote the lines they report on; a shell given it as its script, `bash -n`
//     included), as an argument or on stdin: .env and .env.*, *.key
//     (cosign.key), *.pem, *.p12, *.jks, SSH private keys and anything under
//     ~/.ssh other than *.pub, ~/.config/gh, ~/.config/appbox-signing, ~/.docker/config.json, netrc
//     files, git's credential store (~/.git-credentials, ~/.config/git/credentials),
//     ~/.aws/credentials, .npmrc, gcloud's application default credentials
//     (~/.config/gcloud/application_default_credentials.json), kubeconfigs. hosts/*.env are plain settings,
//     not secrets, and stay readable. Moving a secret without reading it
//     (`gh secret set NAME < cosign.key`, cp, ls -l, wc -c) is fine.
//   - A checker (shellcheck, actionlint, bats, shfmt, checkbashisms) given a file
//     outside the checkout: under the home folder (`~/.pypirc`, `$HOME/x`), an
//     absolute path elsewhere, a path that climbs out with `..`, or a word that
//     expands to a path this hook cannot read (a variable other than a leading
//     `$PWD/`, `$(...)`, backticks, `{a,b}`). No list of secret file names covers
//     every credential file, so the location is checked. `bash -n FILE` is held
//     to the same rule, because it prints each line it cannot parse.
//   - Any git command with such a file on stdin (`git log --stdin <.env`
//     prints its first line back) or as an output redirection target
//     (`git diff HEAD >.env` overwrites it), and any git command whose output
//     redirection overwrites or appends to cosign.pub or .claude/settings.json
//     (the signing key users verify images against; the permission rules and the
//     hook registration). A redirection written after a
//     group closer (`{ git log --stdin; } <.env`, `( ... ) >.env`, `fi`,
//     `done`, `esac`, `coproc { ...; } <.env`) counts for every command before
//     it in the line. `exec <.env` (or `exec 3<.env`) is refused, also inside
//     eval or a trap action, because it leaves the file open for every later
//     command of the shell.
//   - git's configuration files and hooks as the target of a git command's output
//     redirection: .git/config (and config.worktree), anything under .git/hooks/,
//     ~/.gitconfig and ~/.config/git/config, a wildcard that can match any of them
//     included (`git log -1 >>.git/config` adds a core.fsmonitor that the next
//     pre-approved git status runs). After a `cd` in the line, a relative `config`
//     counts too, and so does any relative file after a cd into a folder that may
//     be .git/hooks.
//   - Any other file as the target of a git command's output redirection
//     (`git log -1 >notes.txt`, `git log -1 >>.claude/hooks/guard-bash.mjs`,
//     `git show HEAD~1:FILE >FILE`). The pre-approved git reads print text that
//     --format or a revision chooses, so the write could replace this hook,
//     which .claude/settings.json runs before every later Bash call, or any
//     file the Edit and Write rules ask about. A descriptor (`2>&1`, `>&2`,
//     `>&-`), /dev/null, /dev/stdout and /dev/stderr name no file and pass.
//   - shellcheck's --check-sourced (`-a`, in a cluster such as `-xa`, or any prefix
//     of the long option down to `--ch`): it prints every line of a file a script
//     sources, and a here-string script (`shellcheck -x -a - <<<'source ./.env'`)
//     names that file in no operand. `-x` alone stays allowed. An assignment to
//     SHELLCHECK_OPTS, which shellcheck reads as extra options and operands, is
//     refused wherever it stands (in front of a command, through env, as a
//     statement, with export/declare, read, `printf -v`, a for loop variable).
//   - An assignment to BATS_FORMATTER, BATS_PARALLEL_BINARY_NAME,
//     BATS_REPORT_FILENAME or BATS_REPORT_OUTPUT_DIR, wherever it stands
//     (`BATS_FORMATTER=/tmp/x bats tests/unit`, `export BATS_FORMATTER=/tmp/x`):
//     bats runs the first two as programs and writes its report to the third and
//     into the folder the fourth names, so each runs a file outside the checkout
//     or replaces this hook.
//   - An assignment to LD_PRELOAD, LD_AUDIT, LD_LIBRARY_PATH or BASH_ENV, wherever
//     it stands (`LD_PRELOAD=/tmp/x.so git log -1`, `export BASH_ENV=/tmp/x`): the
//     dynamic linker, or bash, loads the file it names before the command starts.
//     So is one to SHELLOPTS or PS4 (`env SHELLOPTS=xtrace 'PS4=$(/tmp/x)' bats
//     tests/unit`): bash traces the script and runs the substitution in PS4. An
//     env operand `BASH_FUNC_name%%=() {...}` is refused too: bash imports the
//     function, and a script runs it in place of the command it names. The same
//     goes for `export -f NAME` and `declare -fx NAME`, and, once the command text
//     turns allexport on anywhere, for a line that defines any function and runs
//     bats or a machine script (directly, as a shell's script operand, or as an
//     `npx bats@VERSION` package).
//   - An `env -S` string holding a backslash or `${`: env decodes its own escapes
//     (`\_` separates words) and variables, so the words here are not the ones it runs.
//   - A `${NAME:=value}` or `${NAME=value}` expansion of a name whose plain
//     assignment is refused (`: ${BASH_ENV:=/tmp/x}`): it assigns NAME with no
//     NAME=value word.
//   - A plain assignment to a variable git or node reads as a risk once the command
//     text turns allexport on anywhere (`set -a; GIT_EXTERNAL_DIFF=/tmp/x; git diff`,
//     `set -o allexport`, `set -ea`, `bash -a -c ...`): bash exports it as `export`
//     does. `set +a` does not take an export back and run order is not text order,
//     so the whole text counts. `declare`, `typeset`, `local`, `readonly`, `read`,
//     `printf -v`, `mapfile`, `for`, `select` and `getopts` export what they assign
//     too, and so do a `${NAME:=value}` expansion and an assignment through a
//     nameref. The option is also read after quote removal (`set "-a"`,
//     `set -o allex''port`), and a `set` or `shopt` with an expanded option word
//     (`o=-a; set $o`) counts as turning it on. `declare -x` and `typeset -x`
//     export as `export` does.
//   - A redirection on eval (`eval git diff HEAD >.env`, `eval '...' <.env`)
//     applies to every command its text runs, and one on the call of a shell
//     function (`f() { git diff HEAD; }; f >.env`, also `function f`, a compound
//     body, a body calling a function defined later, a function defined inside
//     eval text, a call inside eval text) applies to every command its body runs:
//     each segment of the line, and of the eval text in it, is checked again as
//     though the call's redirection were written on it. `2>&1` and /dev/null
//     name no file and pass.
//   git
//   - git push with --force/-f/--force-with-lease/--force-if-includes, a `+`
//     refspec, --mirror, --all, --delete/-d, --prune, a `:ref` refspec, --repo,
//     no explicit remote and branch, a bare HEAD (which may be main), or any
//     refspec whose destination is main. Long options are matched by prefix,
//     since git accepts abbreviations (`--forc`).
//   - git reset --hard, git filter-branch, git filter-repo.
//   - `git -c` keys and GIT_* variables that redirect a push or make git run
//     a program, and options that turn a pre-approved read (git diff/log/show)
//     into a file write or program run (--output, --no-index, --ext-diff, ...).
//   - git diff/show/log/blame/grep/cat-file naming a secret file.
//   - `git --shallow-file FILE`, which reads FILE and can print its first line.
//   - Removing or overwriting the GIT_CONFIG_* variables that .claude/
//     settings.json uses to set safe.bareRepository=explicit: `unset`,
//     `export -n`, `declare`/`typeset`/`local +x`, `env -u`/`--unset` naming
//     one, a `GIT_CONFIG_*=...` statement or such an operand of declare/
//     typeset/local/readonly; and git run behind `env -i`,
//     `--ignore-environment`, a lone `-`, or `exec -c`, which empty its
//     environment.
//   - Assigning HOME, XDG_CONFIG_HOME or PATH, in any spelling: before a
//     command, as a statement of its own, through export/declare/typeset/
//     local/readonly or env. HOME and XDG_CONFIG_HOME pick the folder git reads
//     its global config from and PATH picks the git that runs, so a branch that
//     commits a folder holding a .gitconfig or a program named git could
//     otherwise make a pre-approved git diff/log run a program.
//   - The builtins that assign a variable named as an operand, when the name
//     is one of those or a GIT_CONFIG_* name (or a word the shell rewrites):
//     read, mapfile/readarray, `printf -v`, the variable of a for/select
//     loop, getopts, `wait -p`, and let.
//   - The same names named in an arithmetic command or expansion
//     (`(( PATH = 1 ))`, `: $(( HOME = 1 ))`), which assign with no NAME=value,
//     and in an array subscript (`x[PATH=1]=a`, `x=([HOME=1]=a)`,
//     `${x[HOME=1]}`, `$[HOME=1]`) or an integer-test operand inside `[[ ]]`
//     (`[[ HOME=7 -eq 7 ]]`, `[[ 1 -lt HOME=7 ]]`), which bash also
//     evaluates as arithmetic. So are the offset and length of a substring
//     (`${x:HOME=1}`, `${x:0:HOME=1}`), every value given to an integer
//     variable (`declare -i n; n=HOME=5`, also to an element, and filling one
//     with read, mapfile, printf -v, for, select, getopts or `${n:=...}` is
//     refused whatever the value; OPTIND, RANDOM, SRANDOM and HISTCMD are
//     integer variables already) and a descriptor variable's
//     subscript; the descriptor variable itself is assigned
//     (`exec {HOME}>/dev/null`), and so is element 0 (`PATH[0]=x`) and the
//     variable a nameref names (`declare -n r=HOME; r=/tmp`; a nameref with no
//     target, one that appends to its target with `+=`, or one that names an integer
//     variable, is refused, and so is `for r`
//     when r is a nameref, as each turn points it at the next word). `command`'s own
//     options do not hide the builtin behind them (`command -p printf -v HOME`).
//   - git, node, bats or actionlint after a `cd`, `pushd` or `popd` anywhere in
//     the command line that may leave the checkout: the operand checks resolve
//     paths against the checkout, and `cd /tmp && git diff -- x .env` ran git
//     outside any repository. `cd tests` and `cd "$CLAUDE_PROJECT_DIR"` stay
//     allowed. On a line that mentions ln, mv or cp every cd,
//     pushd or popd counts as leaving, and git with `-C` is refused: they can
//     turn the folder into a link out of the checkout first
//     (`ln -s /tmp t && cd t`, `mv out tests && git -C tests log -p`).
//     `env -C DIR` (`--chdir`) in front of the command counts as a cd to DIR.
//   - git, node, bats or actionlint when the session directory the hook is
//     given (the payload's cwd, kept by the Bash tool from an earlier `cd`) is
//     outside the checkout. A cd in the same command line does not clear it:
//     `cd "$CLAUDE_PROJECT_DIR"` has to run as a command of its own first.
//   - git, node, bats or actionlint started by systemd-run, flatpak-spawn,
//     bwrap, unshare, nsenter or chroot, whatever options they are given: they start it in the home folder
//     or a folder and environment their options name, outside what the operand
//     checks read. Every later word is checked, so a decoy option value or a
//     quoted command string does not hide it, and so is the command a
//     systemd-run Exec* unit property (`-p ExecStartPre=...`) runs.
//   - A git operand that starts with the home folder (`~`, `$HOME`, `${HOME}`,
//     also as the value of a long option): the shell expands it before git
//     runs, and git reads a file outside a repository as a plain file.
//   - A git diff operand holding any other variable (`$PWD/../x`, `$h/x`),
//     which can name such a file. A `$(...)` substitution is not refused for
//     this.
//   node
//   - `node --test` with options outside the test-runner allowlist, and node
//     with NODE_OPTIONS or another NODE_* variable set.
//
// Parsing: the command line is read by the shared shell reader
// (shell-reader.mjs, byte-identical across the repositories that carry this
// guard; see .claude/hooks/tests/shell-reader.test.mjs). It splits segments on
// && || ; | & newlines, subshells and command substitutions, resolves quotes,
// and looks through wrappers (env, timeout, xargs, nohup, exec, flock, watch,
// ...) to the command they run. Shell -c strings, eval, watch, flock -c and
// `find -exec` are checked recursively. So is the text the line itself feeds a
// shell that reads its program from stdin: what `echo` or `printf` pipes into
// it (printf's format string included), a here-string and a here-document.
// Any other quoted here-document body is data. A command name spelled with
// braces or wildcards (`{git,}`, `/usr/bin/g?t`) is read the way the shell
// reads it.
// Quoted text handed to echo/printf/grep is data. Behind any other program,
// each later word that names a command checked here is checked from there on,
// so `setarch x86_64 distrobox rm apps` is caught; a side effect is that a
// `gh ... --body "..."` whose text reads like a blocked command is refused, so
// use --body-file.

import { basename, normalize, resolve } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Reading the command line as the shell would is shared with the other
// repositories that carry this guard; see shell-reader.mjs.
import {
    ANSI_C_ESCAPES,
    ARGUMENT_ONLY_PROGRAMS, braceForms, BUDGET_MS, changesDirectory, CHDIR, closeParen, COMMAND_STRING_SEPARATORS, commandNameReader,
    commandStrings, EXEC_GIT_CONFIG,
    expandWrapperOptions, extractSubstitutions, FIND_EXEC, fishScripts, firstWord, GIT_EXEC_OPTION, GIT_SHORT_UPLOAD_PACK,
    GIT_UPLOAD_PACK_OPTION, GIT_UPLOAD_PACK_SUBCOMMANDS, globMatches, isAssignment, KEYWORDS, MAX_UNLISTED_INNER,
    OverBudget, REFUSED_GIT_OPTION, RISKY_GIT_CONFIG, riskyEnv, SAFE_ENV, SHELLS,
    spend, startBudget, tokenize, unquoted, walkExpanded, WRAPPERS, wrapperTarget,
} from './shell-reader.mjs';

export { BUDGET_MS, tokenize } from './shell-reader.mjs';

const GUIDANCE =
    'Hard rules for appbox (AGENTS.md): main is live on every enrolled machine, so never force-push or push to main; ' +
    'never run host/appbox-update (except --show-config) or host/install, never remove, stop or recreate a box, ' +
    'never touch an open app, and never read secrets. Test the update script with `bats tests/unit` and `tests/e2e`; ' +
    'tests on a real machine are run by the owner.';

const block = (reason) => ({ blocked: true, reason: `${reason}\n${GUIDANCE}` });

// The owner switch. The owner sets up and tests machines with Claude Code
// (docs/new-machine-prompt.md, docs/install.md), which needs a few of the
// commands refused below. A session the owner starts as
// `APPBOX_OWNER_SESSION=1 claude` passes that variable to this hook's own
// process, because hooks inherit Claude Code's environment. A Bash call cannot
// set it here: an inline `APPBOX_OWNER_SESSION=1 cmd` or an `export` only
// reaches the command, never this process, and the hook never reads the
// command's assignments for it. Read on every call so tests can toggle it.
export const OWNER_ENV = 'APPBOX_OWNER_SESSION';
const ownerSession = () => process.env[OWNER_ENV] === '1';
const OWNER_HINT =
    ` In a session the owner started as \`${OWNER_ENV}=1 claude\` (machine setup, docs/install.md) this is allowed; ` +
    'an agent cannot turn that on.';

// ---------------------------------------------------------------------------
// The repository's machine scripts
// ---------------------------------------------------------------------------

const GLOB_CHARS = /[*?[]/;

/** Whether `part` (one path component) is `name`, or a pattern the shell could expand to it. */
function partIs(part, name) {
    if (part === name) return true;
    return GLOB_CHARS.test(part) && globMatches(part, name);
}

/**
 * Whether `dir` names /usr/libexec/appbox as the kernel reads it: `//` and `.`
 * add nothing, `..` steps back, and a component may be a glob for its name. A
 * relative `appbox` counts too: a `cd /usr/libexec` before it makes it that one.
 */
function inLibexecAppbox(dir) {
    const parts = [];
    for (const part of dir.split('/')) {
        if (part === '..') parts.pop();
        else if (part !== '' && part !== '.') parts.push(part);
    }
    const n = parts.length;
    if (!partIs(parts[n - 1], 'appbox')) return false;
    return n === 1 ? !dir.startsWith('/') : partIs(parts[n - 2], 'libexec');
}

/**
 * Which machine script this word names, if any: 'updater' (host/appbox-update),
 * 'installer' (host/install), 'build' (scripts/appbox.sh), 'hook'
 * (claude-desktop-sync), 'launcher' (appbox-launch), 'makeLaunchers'
 * (appbox-make-launchers), 'unknown' for a file name the hook cannot see
 * (`$X`, `{a,b}`), or null. `operand` is true when a shell will open the word
 * as a script file (`bash install`), where a bare `install` is the file in the
 * working directory rather than coreutils' install on the PATH.
 */
export function machineScript(word, operand = false) {
    const w = String(word).replace(/\/+$/, '');
    const slash = w.lastIndexOf('/');
    const name = w.slice(slash + 1);
    const dir = slash === -1 ? '' : w.slice(0, slash);
    if (/[{}$`]/.test(name)) return 'unknown';
    if (partIs(name, 'appbox-update')) return 'updater';
    if (partIs(name, 'appbox.sh')) return 'build';
    if (partIs(name, 'claude-desktop-sync')) return 'hook';
    if (partIs(name, 'appbox-launch')) return 'launcher';
    if (partIs(name, 'appbox-make-launchers')) return 'makeLaunchers';
    // The image installs those two under shorter names; only that directory
    // counts, however it is spelled. `./launch`, or `bash launch`, is refused
    // as `./install` is: a `cd` before it may have entered that directory.
    if (dir === '.' || (operand && dir === '') || inLibexecAppbox(dir)) {
        if (partIs(name, 'launch')) return 'launcher';
        if (partIs(name, 'make-launchers')) return 'makeLaunchers';
    }
    if (partIs(name, 'install')) {
        if (operand && dir === '') return 'installer';
        const parent = basename(dir || '.');
        if (dir !== '' && (parent === '.' || partIs(parent, 'host'))) return 'installer';
    }
    return null;
}

const SCRIPT_WHY = {
    updater:
        'host/appbox-update deletes and recreates the `apps` box and upgrades the apps in it, on the real machine. ' +
        'Only `host/appbox-update --show-config` (settings, no changes) is allowed. The throwaway-ini test in ' +
        'docs/working-on-the-repo.md is not exempt: the hook cannot check what the ini names, and the run still reads ' +
        'the real box and writes notification state. Use `bats tests/unit` and `tests/e2e`, or ask the owner to run it.',
    installer:
        'host/install symlinks the units into ~/.config/systemd/user, reloads systemd and enables the update timer on ' +
        'this machine. The owner runs it when enrolling a machine.',
    build: 'scripts/appbox.sh is the image build step; it runs inside the CI image build (ContainerFiles/appbox), never on a machine.',
    hook: 'claude-desktop-sync is the box-start init hook; it installs a package and runs only inside a box, from distrobox-init.',
    launcher:
        'scripts/appbox-launch (/usr/libexec/appbox/launch) installs a downloaded update with apt and starts the app; ' +
        'it runs only inside a box, from the exported launchers. Use `bats tests/unit/launch.bats`.',
    makeLaunchers:
        'scripts/appbox-make-launchers (/usr/libexec/appbox/make-launchers) writes the launchers as root; it runs only ' +
        'inside a box, from the init hook.',
    unknown: 'the script name is built from a variable or brace group the hook cannot read; spell the path out.',
};

/** The refusal for running a machine script with `scriptArgs`, or null for the allowed `--show-config`. */
function checkScriptRun(kind, scriptArgs, what, sourced = false) {
    if (kind === 'updater' && !sourced && scriptArgs[0] === '--show-config') return null;
    const ownerMay = (kind === 'updater' || kind === 'installer') && !sourced;
    if (ownerMay && ownerSession()) return null;
    return block(`Blocked: ${what}. ${SCRIPT_WHY[kind]}${ownerMay ? OWNER_HINT : ''}`);
}

/** The first machine script a list of words names (and its index), as a shell would open it. */
function scriptOperand(words, operand = true) {
    for (let i = 0; i < words.length; i++) {
        const kind = machineScript(words[i], operand);
        if (kind) return { kind, at: i };
    }
    return null;
}

/** True if a tokenized segment names a machine script as an argument or reads one with `<`. */
function segmentReadsScript(seg) {
    return seg.some((a) => machineScript(a, true)) || (seg.stdinFrom !== undefined && machineScript(seg.stdinFrom, true));
}

/** True if a command line (a substitution body) reads or names a machine script. */
function readsScript(commandLine) {
    return tokenize(commandLine).some(segmentReadsScript);
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

// Programs that print (or open for display) the files they are given.
const READERS = new Set([
    'cat', 'tac', 'nl', 'head', 'tail', 'less', 'more', 'most', 'bat', 'batcat', 'view', 'sed', 'awk', 'gawk', 'mawk',
    'grep', 'egrep', 'fgrep', 'rg', 'ag', 'strings', 'xxd', 'od', 'hexdump', 'hd', 'base64', 'base32', 'cut', 'sort',
    'uniq', 'diff', 'cmp', 'comm', 'paste', 'fold', 'fmt', 'pr', 'column', 'jq', 'yq', 'vi', 'vim', 'nvim', 'nano',
    'emacs', 'ed', 'ex', 'dd', 'iconv', 'tr', 'rev', 'expand', 'unexpand', 'look',
]);
// Checkers that quote the files they are given back in their reports:
// shellcheck and checkbashisms print every line they flag, shfmt prints the
// whole file, actionlint quotes the line of each error, and bats prints the
// line it fails to parse or run. settings.json allows shellcheck, actionlint
// and bats outright, so pointed at a secret file they would print it with no
// prompt, past the Read(...) deny rules. Their file operands get the readers'
// check.
const ECHOING_CHECKERS = new Set(['shellcheck', 'checkbashisms', 'shfmt', 'actionlint', 'bats']);
// Programs that print the files they are given. Behind xargs the names arrive on
// stdin at run time, where no check here can read them.
const SECRET_PRINTERS = new Set(['jq', 'yq', ...ECHOING_CHECKERS]);
// Sample secret file names a wildcard is matched against (`cat *.key`).
const SECRET_SAMPLES = ['cosign.key', '.env', '.env.local', 'id_rsa', 'id_ed25519', 'server.pem', 'cert.p12'];

/** Whether a path names a secret file (see the header). */
export function isSecretPath(word) {
    const w = String(word).replace(/\/+$/, '');
    const name = w.slice(w.lastIndexOf('/') + 1);
    if (name === '.env' || name.startsWith('.env.')) return true;
    if (/\.(key|pem|p12|pfx|jks|keystore)$/i.test(name)) return true;
    if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(name)) return true;
    if (/(^|\/)\.ssh(\/|$)/.test(w) && !name.endsWith('.pub')) return true;
    if (/(^|\/)\.config\/(gh|appbox-signing)(\/|$)/.test(w)) return true;
    if (/(^|\/)\.docker\/config\.json$/.test(w) || /(^|\/)\.aws\/credentials$/.test(w)) return true;
    if (/(^|\/)\.kube\/config$/.test(w) || /^kubeconfig/.test(name)) return true;
    if (name === '.netrc' || name === '_netrc' || name === '.git-credentials') return true;
    // ~/.npmrc holds the npm registry _authToken; gcloud keeps a refresh token in its application default credentials.
    if (name === '.npmrc') return true;
    if (/(^|\/)\.config\/gcloud\/(application_default_credentials\.json|credentials\.db|access_tokens\.db)$/.test(w)) return true;
    // git's credential store in its XDG place (~/.config/git/credentials).
    if (/(^|\/)git\/credentials$/.test(w)) return true;
    if (GLOB_CHARS.test(name) && !/^\*+$/.test(name)) return SECRET_SAMPLES.some((s) => globMatches(name, s));
    return false;
}

/** The secret file a word names, as an operand or the value of `--opt=FILE` / `if=FILE`, or undefined. */
function secretIn(word) {
    if (isSecretPath(word)) return word;
    const eq = word.indexOf('=');
    if (eq !== -1 && isSecretPath(word.slice(eq + 1))) return word.slice(eq + 1);
    return undefined;
}

// grep-like programs whose first operand is the search pattern, not a file
// (`grep -rn cosign.key docs` searches docs for the text "cosign.key").
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag']);

/** The words of a reader's arguments that it opens as files (options and values left in; they are harmless). */
function readerFiles(cmd, args) {
    if (!PATTERN_FIRST.has(cmd)) return args;
    const out = [];
    let patternGiven = false;
    let skippedPattern = false;
    for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (['-e', '--regexp'].includes(a)) {
            patternGiven = true;
            k++;
            continue;
        }
        if (['-f', '--file'].includes(a)) {
            patternGiven = true;
            out.push(args[k + 1] ?? '');
            k++;
            continue;
        }
        if (/^-e./.test(a) || a.startsWith('--regexp=')) {
            patternGiven = true;
            continue;
        }
        if (!a.startsWith('-') && !patternGiven && !skippedPattern) {
            skippedPattern = true;
            continue;
        }
        out.push(a);
    }
    return out;
}

/** A secret file handed to `what` by a redirection: on stdin, as a descriptor, or as the target of a write. */
function blockSecretRedirect(what, file) {
    return block(
        `Blocked: \`${what}\` with the secret file ${file} in a redirection. \`<\` hands it to the command, and ` +
            '`git log --stdin` prints its first line back; `>` overwrites it. A redirection written after a group ' +
            '(`{ ...; } <FILE`, `done >FILE`) or opened by `exec <FILE` reaches the commands inside or after it too. ' +
            'Never read secrets; name another file.'
    );
}

function checkReader(cmd, args, stdinFrom) {
    const named = readerFiles(cmd, args).map(secretIn).find((s) => s !== undefined) ?? (stdinFrom !== undefined ? secretIn(stdinFrom) : undefined);
    if (named === undefined) return null;
    return block(
        `Blocked: \`${cmd}\` would print the secret file ${named} into the transcript. Never read secrets; move them ` +
            'without looking (`gh secret set NAME -R Danathar/appbox < FILE`, cp, install -m 600), check them with ' +
            'ls -l, test -f or wc -c, and verify a key through its public half (`cosign public-key --key FILE`).'
    );
}

// Files a git command's output redirection must not replace: the key users
// verify signed images against, and the file holding the permission rules and
// the hook registration.
const PROTECTED_WRITE_TARGETS = /(^|\/)(cosign\.pub|\.claude\/settings(\.local)?\.json)$/;

// Files git reads its configuration from, or runs as hooks: the repository's
// .git/config (and config.worktree), anything under .git/hooks/, ~/.gitconfig
// and the XDG ~/.config/git/config. `git log --format=...` prints any text, so
// `git log -1 >>.git/config` adds a core.fsmonitor or diff driver that the next
// pre-approved git status or git diff runs.
const GIT_CONFIG_NAMES = ['config', 'config.worktree'];

/**
 * Whether `path` may name a git configuration file or hook, a wildcard that can
 * match one included. Once the line has changed directory (`cd .git && ... >>config`)
 * a relative `config`, or any file under a folder that may be `hooks`, counts too.
 */
function writesGitConfig(path, moved = false, inHooks = false) {
    const segs = normalize(path).split('/').filter(Boolean);
    const name = segs[segs.length - 1] ?? '';
    const folder = segs[segs.length - 2];
    const configName = GIT_CONFIG_NAMES.some((n) => partIs(name, n));
    if (partIs(name, '.gitconfig')) return true;
    if (configName && folder !== undefined && (partIs(folder, '.git') || partIs(folder, 'git'))) return true;
    // `.git/hooks/pre-commit`, at any depth below the hooks folder.
    for (let j = 1; j < segs.length - 1; j++) {
        if (partIs(segs[j - 1], '.git') && partIs(segs[j], 'hooks')) return true;
    }
    if (moved && configName) return true;
    // `cd .git/hooks && cp /tmp/x post-checkout`: after a cd into a folder that may be .git/hooks, any relative file is a hook.
    if (inHooks && !/^(\d+|-)$/.test(name)) return true;
    return moved && segs.slice(0, -1).some((s) => partIs(s, 'hooks'));
}

function blockGitConfigRedirect(what, file) {
    return block(
        `Blocked: \`${what}\` with an output redirection to ${file}, which may be git's configuration or a hook ` +
            '(.git/config, .git/hooks/, ~/.gitconfig, ~/.config/git/config). A pre-approved git command can print any ' +
            'text, so the write could add a core.fsmonitor, pager or diff program that the next git status or git diff ' +
            "runs. Leave git's configuration alone; ask the owner if it needs a change."
    );
}

// Output redirection targets that name no file: a descriptor (`2>&1`, `>&10`),
// a closed one (`>&-`), the null device and the terminal streams, and the
// placeholder the reader puts for a process substitution (`> >(cat)`).
const NO_FILE_TARGET = /^(\d+|-|\/dev\/null|\/dev\/stdout|\/dev\/stderr|\/dev\/fd\/N)$/;

/** Whether an output redirection target names a file the shell would create, truncate or extend. */
function writesFile(target) {
    return !NO_FILE_TARGET.test(target);
}

/** Any file that a pre-approved command's output would overwrite or append to, by a redirection. */
function blockFileRedirect(what, file) {
    return block(
        `Blocked: \`${what}\` with an output redirection to ${file}. A pre-approved command can print any text ` +
            '(`git log --format=...`, `git show REV:FILE`, `shellcheck --version`), so writing its output to a file can ' +
            'replace this hook, a script it runs or any file the Edit and Write rules ask about, with no prompt. Read ' +
            'the output in the transcript, and write files with the Edit or Write tool.'
    );
}

// The commands .claude/settings.json allows without a prompt. The shell opens
// an output redirection before the command starts, so each of them can be made
// to write any file with text of its own choosing.
const PREAPPROVED_WRITERS = new Set(['git', 'shellcheck', 'actionlint', 'bats', 'bash', 'node', 'nodejs']);

/** A protected file that git's output would overwrite or append to, by a redirection. */
function blockProtectedRedirect(what, file) {
    return block(
        `Blocked: \`${what}\` with an output redirection to ${file}. The shell truncates or extends the file before ` +
            'git starts: cosign.pub is the key users verify signed images against, and .claude/settings.json holds the ' +
            'permission rules and registers this hook. Name another file.'
    );
}

// shellcheck splits SHELLCHECK_OPTS and puts it in front of its own arguments,
// operands included, so `SHELLCHECK_OPTS=-a shellcheck -x - <<<'source ./.env'`
// prints .env back and `SHELLCHECK_OPTS=./.env shellcheck x.sh` lints .env,
// while the command line names neither. The shell keeps a set variable for
// later calls, so an assignment is refused wherever it stands, whatever its value.
const SHELLCHECK_ENV = /^SHELLCHECK_OPTS\+?$/;

/** Whether a variable name (`n`, `n+`, `n[0]`) assigns SHELLCHECK_OPTS. */
function assignsShellcheckOpts(name) {
    const open = name.endsWith(']') ? name.indexOf('[') : -1;
    return SHELLCHECK_ENV.test(open === -1 ? name : name.slice(0, open));
}

function blockShellcheckEnv(what) {
    return block(
        `Blocked: \`${what}\` sets SHELLCHECK_OPTS, which shellcheck reads as extra options and file operands ` +
            'that its command line does not show (`-a` prints every line of a file a script sources, a secret file ' +
            'included). Give shellcheck its options on its own command line.'
    );
}

// bats runs the program BATS_FORMATTER names as its formatter (the same as
// `-F /tmp/x`) and writes its report to the path BATS_REPORT_FILENAME names, in
// the folder BATS_REPORT_OUTPUT_DIR names (the same as `-o /tmp/o`). With `-j`
// it runs the program BATS_PARALLEL_BINARY_NAME names in place of GNU parallel. So
// `BATS_FORMATTER=/tmp/x bats tests/unit` runs a file outside the checkout and
// `BATS_REPORT_FILENAME=.claude/hooks/guard-bash.mjs bats ...` replaces this
// hook, while the command line names neither. The shell keeps a set variable for
// later calls, so an assignment is refused wherever it stands, whatever its value.
const BATS_ENV = /^BATS_(FORMATTER|PARALLEL_BINARY_NAME|REPORT_FILENAME|REPORT_OUTPUT_DIR)\+?$/;

/** Whether a variable name (`n`, `n+`, `n[0]`) assigns a bats variable that names a program or a file. */
function assignsBatsEnv(name) {
    const open = name.endsWith(']') ? name.indexOf('[') : -1;
    return BATS_ENV.test(open === -1 ? name : name.slice(0, open));
}

function blockBatsEnv(what) {
    return block(
        `Blocked: \`${what}\` sets BATS_FORMATTER, BATS_PARALLEL_BINARY_NAME, BATS_REPORT_FILENAME or BATS_REPORT_OUTPUT_DIR, which bats reads as a program to run and a ` +
            'file or folder to write that its command line does not show. Give bats its options on its own command line.'
    );
}

// The dynamic linker loads the libraries LD_PRELOAD and LD_AUDIT name, and the
// ones it finds first under LD_LIBRARY_PATH, into a program before it starts, and
// bash runs the file BASH_ENV names before the first line of a script such as
// bats. SHELLOPTS=xtrace makes bash trace such a script, and bash runs the
// substitution in PS4 before each line it traces. So `LD_PRELOAD=/tmp/x.so git
// log -1` runs code from outside the checkout through a pre-approved command.
// The shell keeps a set variable for later calls, so an assignment is refused
// wherever it stands, whatever its value.
const LOADER_ENV = new Set(['LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'BASH_ENV', 'SHELLOPTS', 'PS4']);

/** Whether a variable name (`n`, `n+`, `n[0]`) assigns a variable that makes a command load or run other code. */
function assignsLoaderEnv(name) {
    return LOADER_ENV.has(variableName(name));
}

function blockLoaderEnv(what) {
    return block(
        `Blocked: \`${what}\` sets LD_PRELOAD, LD_AUDIT, LD_LIBRARY_PATH, BASH_ENV, SHELLOPTS or PS4, which can make a command run ` +
            'code from another file before it starts, pre-approved commands included. Run the command without it.'
    );
}

// bash imports every exported function when it starts, so a bash script such as
// bats runs one named `echo` in place of the command.
function blockFunctionExport(what) {
    return block(
        `Blocked: \`${what}\` exports a shell function that bash imports, so a script such as bats runs it ` +
            'in place of the command it names. Run the command without exporting a function.'
    );
}

/**
 * The refusal for running `what` (bats or a machine script) when allexport is on and the line defines a
 * function, or null. Allexport exports every function defined under it, as `export -f` does. Both are read
 * from the whole text, whatever the order, so this can only refuse more.
 */
function allexportFunctionRefusal(state, what) {
    if (!state.allexport || !state.functions.size) return null;
    return blockFunctionExport(`set -a\` on a line that also defines a function and runs \`${what}`);
}

// shellcheck's short options that take a value: the rest of a cluster is that value (`-sa` is `-s a`).
const SHELLCHECK_VALUE_LETTERS = 'iefoPsSWC';

/**
 * Whether a shellcheck word turns on --check-sourced (`-a`), which makes
 * shellcheck report on every file a script sources, quoting each line. The
 * sourcing script can be a here-string (`shellcheck -x -a - <<<'source ./.env'`),
 * so no operand names the file it prints. shellcheck takes any unambiguous
 * prefix of a long option, and `--ch` already is one.
 */
function turnsOnCheckSourced(word) {
    if (word.startsWith('--')) {
        const name = word.split('=')[0];
        return name.length >= 4 && '--check-sourced'.startsWith(name);
    }
    if (!word.startsWith('-') || word === '-') return false;
    for (const ch of word.slice(1)) {
        if (ch === 'a') return true;
        if (SHELLCHECK_VALUE_LETTERS.includes(ch)) return false;
    }
    return false;
}

function checkCheckSourced(args) {
    const word = args.find(turnsOnCheckSourced);
    if (word === undefined) return null;
    return block(
        `Blocked: \`shellcheck ${word}\` turns on --check-sourced, which reports on every file a script sources and ` +
            'quotes its lines, so a script that sources .env or a file in the home folder prints it back. ' +
            'Run shellcheck without -a; -x on its own prints nothing from a sourced file.'
    );
}

/**
 * A checker's file operand (or `--opt=VALUE`, or the file on stdin) that names a
 * file outside the checkout: under the home folder (`~/.pypirc`, `$HOME/x`), an
 * absolute path elsewhere, a path that climbs out with `..`, or a word the shell
 * expands to a path this hook cannot read (a variable other than a leading
 * `$PWD/`, a `$(...)` or backtick substitution, a `{a,b}` brace group). The checkers
 * quote the lines they report on and are pre-approved, so the secret-file name
 * list alone cannot cover every credential file a machine holds; the checkout
 * is the only place they are allowed to read from.
 */
function checkCheckerOutside(cmd, args, stdinFrom) {
    const root = checkoutRoot();
    const words = args.map((a) => (a.startsWith('-') && a.includes('=') ? a.slice(a.indexOf('=') + 1) : a));
    if (stdinFrom !== undefined) words.push(stdinFrom);
    const outside = words.find((word) => {
        if (HOME_OPERAND.test(word) || /(^|\/)\.\.(\/|$)/.test(word)) return true;
        // Spellings the shell expands to a path this hook cannot read: a variable
        // (`"$D/.pypirc"`, `"$XDG_CONFIG_HOME/x"`), a substitution (`$(echo /etc/x)`,
        // a backtick pair) and a brace group (`{~/.pypirc,}`, `{/etc/hostname,a}`).
        // Only a leading `$PWD/` or `${PWD}/` is the checkout (a `..` after it is
        // refused above) and only when nothing else in the word expands.
        const rest = word.replace(/^\$(?:PWD|\{PWD\})\//, '');
        if (PARAMETER_EXPANSION.test(rest) || /\$\(|`/.test(rest) || BRACE_EXPANSION.test(rest)) return true;
        if (rest !== word) return false;
        if (!word.startsWith('/')) return false;
        const path = resolve(word);
        return path !== root && !path.startsWith(`${root}/`);
    });
    if (outside === undefined) return null;
    return block(
        `Blocked: \`${cmd} ${outside}\` names a file outside this checkout (under the home folder, an absolute path ` +
            'elsewhere, a path that climbs out with `..`, or a variable, substitution or brace group this hook cannot read). The checkers print the lines they report on and are ' +
            'pre-approved, so nothing would ask first, and no list of secret file names covers every credential file. ' +
            'Name files inside the checkout.'
    );
}

// settings.json allows `actionlint` with any arguments, and actionlint sits in
// FILE_OPERAND_PROGRAMS, so a machine script's path behind it is data. But its
// -shellcheck and -pyflakes options name the program it runs, once per `run:`
// step, with the step's script on stdin: `actionlint -shellcheck=host/install`
// would enable the timer once for every step. Same rule as Danathar/akmods#119.

/** Value of a Go-style flag (`-name v`, `-name=v`, `--name=v`) at args[i], or undefined if args[i] is not that flag. */
function goFlagValue(args, i, name) {
    const m = /^--?([^=]+)(?:=(.*))?$/s.exec(args[i]);
    if (!m || m[1] !== name) return undefined;
    return m[2] !== undefined ? m[2] : (args[i + 1] ?? '');
}

/** actionlint: -shellcheck/-pyflakes name the executable it runs. An empty value disables the integration. */
function checkActionlint(args) {
    for (let i = 0; i < args.length; i++) {
        for (const name of ['shellcheck', 'pyflakes']) {
            const value = goFlagValue(args, i, name);
            if (value === undefined || value === '') continue;
            return block(
                `Blocked: \`actionlint -${name} ${value}\` makes actionlint run "${value}" and feed it the workflows' ` +
                    '`run:` scripts. Run plain `actionlint` (it finds shellcheck on PATH), or pass ' +
                    `\`-${name}=\` to switch the integration off.`
            );
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

// git's global options that take their value as the next word. The walk that
// looks for the subcommand skips that word, so `git --attr-source X log` is
// read as `log`, not `X`, and an option after the value is still vetted.
// `--super-prefix` is gone from git 2.42+, but older git still reads it this
// way. checkGit refuses `--shallow-file` before the walk reaches it.
const GIT_GLOBAL_OPTIONS_WITH_VALUE = [
    '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
    '--shallow-file',
];

// .claude/settings.json sets safe.bareRepository=explicit through
// GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 / GIT_CONFIG_VALUE_0. Removing any of
// them (`unset`, `env -u`) puts git back on its default, and a committed bare
// repository's diff.*.textconv runs again. A name is refused when it contains
// GIT_CONFIG, and so is any word bash rewrites before unset or env sees it
// (`${!GIT_CONFIG@}`, `$v`, a glob): only a plain word of letters, digits,
// `_` and `-` (a name or an option) passes.
function removesSettingsEnv(name) {
    return name.includes('GIT_CONFIG') || /[^\w-]/.test(name);
}

function blockSettingsEnvRemoval(what) {
    return block(
        `Blocked: \`${what}\` can remove the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program. Leave it set.'
    );
}

// A bare `GIT_CONFIG_COUNT=0` statement, or `declare GIT_CONFIG_VALUE_0=all`,
// changes the value and keeps the variable exported, so git reads the new
// value: the same effect as removing it.
function blockSettingsEnvOverwrite(what) {
    return block(
        `Blocked: \`${what}\` overwrites the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program; the variable stays exported, so git reads the ' +
            'new value. Leave it set.'
    );
}

// HOME and XDG_CONFIG_HOME pick the folder git reads its global config from
// (`$HOME/.gitconfig`, `$XDG_CONFIG_HOME/git/config`) and PATH picks the
// program `git` names. All three are already exported, so `HOME=dir; git diff`
// reaches git as surely as `HOME=dir git diff`: a branch that commits dir/
// with a .gitconfig setting diff.external, or a program named git, gets it
// run by a pre-approved git diff/log. `NAME+=` appends and counts the same.
const CONFIG_REACH_ENV = new Set(['HOME', 'XDG_CONFIG_HOME', 'PATH']);

function reachesConfig(name) {
    let base = name.endsWith('+') ? name.slice(0, -1) : name;
    // `PATH[0]=x` assigns element 0, which is PATH itself. No regexp for the
    // subscript: one backtracks quadratically on a long run of `[`.
    const open = base.endsWith(']') ? base.indexOf('[') : -1;
    if (open !== -1) base = base.slice(0, open);
    return CONFIG_REACH_ENV.has(base);
}

function blockConfigReach(what) {
    return block(
        `Blocked: \`${what}\` changes HOME, XDG_CONFIG_HOME or PATH, which pick the git config file and the git ` +
            'program every later git command uses; a folder committed on a branch could then make git run a program. ' +
            'Leave them as they are, and name a program by its full path instead of changing PATH.'
    );
}

// A name assigned by a builtin operand (`read NAME`, `printf -v NAME`,
// `for NAME in`): one of the names above, a GIT_CONFIG_* name, or a word the
// shell rewrites into a name this hook cannot see (`$v`, a glob, braces).
function assignedNameRefusal(cmd, name) {
    if (name === undefined) return blockSettingsEnvOverwrite(`${cmd}`);
    if (reachesConfig(name)) return blockConfigReach(`${cmd} ${name}`);
    if (assignsShellcheckOpts(name)) return blockShellcheckEnv(`${cmd} ${name}`);
    if (assignsBatsEnv(name)) return blockBatsEnv(`${cmd} ${name}`);
    if (assignsLoaderEnv(name)) return blockLoaderEnv(`${cmd} ${name}`);
    if (name.includes('GIT_CONFIG') || /[$`*?[{]/.test(name)) return blockSettingsEnvOverwrite(`${cmd} ${name}`);
    return null;
}

// `(( PATH = 1 ))` and `: $(( HOME = 1 ))` assign as `let PATH=1` does, with no
// NAME=value word for the checks above to see. The reader splits the parens
// off and leaves the plain words `PATH = 1`, so the expression is read here
// from the command line: every whole name between `((` and the paren that
// closes them counts as assigned. A name that is only read counts too, which
// only refuses more. Single-quoted text and quoted here-document bodies are
// data, and inside double quotes only `$((` is arithmetic. A comment, an
// unquoted here-document body and a here-string are read by the shared
// reader's walkExpanded, so an apostrophe in them opens no quote that would
// hide a later `(( PATH = 1 ))`. A single `(` opens a subshell, so
// `( echo PATH )` names nothing.
//
// An array subscript is arithmetic too: `x[PATH=1]=a`, `x=([HOME=1]=a)`,
// `${x[HOME=1]}` and `$[HOME=1]` all assign. A `[` opens one after a name
// character, `]` or `$`, or at the start of a word that is not `[ ` or `[[`
// (the `test` commands) unless it is inside an open `NAME=( ... )` list, where
// any word-start `[` opens one; inside double quotes only `$[` and `${x[` count, as
// `"a[PATH]"` is text there. Its names are read up to the matching `]`, and the
// walk goes on inside it, so a quote there is tracked as bash tracks it and
// cannot hide a later `(( PATH = 1 ))`. A glob such as `ls [HOME]*` is read as a
// subscript too, which only refuses more.
const ARITHMETIC_NAME = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*/g;

// True when index i is inside a compound array assignment (`NAME=(` or
// `NAME+=(`) whose paren is still open. Bash reads a word-start `[` there up to
// the matching `]`, spaces included, so `x=([ HOME=1 ]=a)` assigns.
function inArrayList(text, i) {
    const before = text.slice(0, i);
    const opens = [...before.matchAll(/[\w\]]\+?=\(/g)];
    if (opens.length === 0) return false;
    const last = opens[opens.length - 1];
    let depth = 1;
    for (const c of before.slice(last.index + last[0].length)) {
        if (c === '(') depth++;
        else if (c === ')' && --depth === 0) return false;
    }
    return true;
}

function opensSubscript(text, i, inDouble) {
    if (inDouble && text[i - 1] !== '$' && !/\$\{[^}]*$/.test(text.slice(0, i))) return false;
    if (/[\w\]$]/.test(text[i - 1] ?? ' ')) return true;
    if (/[\s(]/.test(text[i - 1] ?? ' ') && inArrayList(text, i)) return true;
    return /[\s(]/.test(text[i - 1] ?? ' ') && !/[\s[]/.test(text[i + 1] ?? ' ');
}

function subscriptEnd(text, i) {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
        if (text[j] === '[') depth++;
        else if (text[j] === ']' && --depth === 0) return j;
    }
    return text.length;
}

// The `${` and parameter of an expansion: a name, a positional or a special
// parameter, with an optional `!` or `#` in front.
const EXPANDED_PARAMETER = /\$\{(?:[!#](?=[A-Za-z0-9_@*?$#!-]))?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*?$#!-])/y;

/**
 * Where the offset of `${name:offset}` or `${name:offset:length}` starts, for
 * the `${` at `i`, or -1. Both are arithmetic, also inside double quotes, so
 * `${x:HOME=1}` assigns HOME. `:-`, `:=`, `:+` and `:?` are default-value forms
 * whose word is not arithmetic.
 */
function substringOffset(text, i) {
    EXPANDED_PARAMETER.lastIndex = i;
    if (!EXPANDED_PARAMETER.test(text)) return -1;
    let j = EXPANDED_PARAMETER.lastIndex;
    if (text[j] === '[') j = subscriptEnd(text, j) + 1;
    return text[j] === ':' && !'-=+?'.includes(text[j + 1]) ? j + 1 : -1;
}

/** The index of the `}` that closes the `${` at `i`, or the end of the text. */
function braceEnd(text, i) {
    // each call can scan to the end of the text, and a line can hold many unclosed `${`
    spend();
    let depth = 0;
    for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}' && --depth === 0) return j;
    }
    return text.length;
}

export function arithmeticNames(input) {
    const names = [];
    walkExpanded(input, (text, i, inDouble) => {
        // read on after the offset, so a subscript or `${` nested in it is found too
        if (text[i] === '$' && text[i + 1] === '{') {
            const offset = substringOffset(text, i);
            if (offset !== -1) names.push(...(text.slice(offset, braceEnd(text, i)).match(ARITHMETIC_NAME) ?? []));
            return undefined;
        }
        if (text[i] === '[' && opensSubscript(text, i, inDouble)) {
            names.push(...(text.slice(i + 1, subscriptEnd(text, i)).match(ARITHMETIC_NAME) ?? []));
            return undefined;
        }
        if (text[i] !== '(' || text[i + 1] !== '(' || (inDouble && text[i - 1] !== '$')) return undefined;
        const end = closeParen(text, i + 1);
        names.push(...(text.slice(i + 2, end).match(ARITHMETIC_NAME) ?? []));
        return end;
    });
    return names;
}

// A name an arithmetic command or expansion assigns: refused for the names the
// statement `NAME=value` is refused for.
function arithmeticRefusal(name) {
    if (name.includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(`(( ${name} ))`);
    if (reachesConfig(name)) return blockConfigReach(`(( ${name} ))`);
    return null;
}

// Inside `[[ ]]` the operands of -eq, -ne, -lt, -le, -gt and -ge are
// arithmetic too, so `[[ HOME=7 -eq 7 ]]` and `[[ 1 -lt HOME=7 ]]` assign as
// `(( HOME = 7 ))` does. `[` and `test` compare the words as integers and
// assign nothing. Any `[[` word opens the test (after `time` or `function f`
// too) and nothing closes it: the reader strips quotes, so a quoted `"]]"`
// operand is indistinguishable from the closer, and the reader splits `&&` and
// `||` inside it into segments of their own. So an open `[[` carries over to
// every later segment. Every name in both operands counts, as for
// `(( ))`: a name that is only read refuses more, never less.
const INTEGER_TEST = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge']);

function integerTestRefusal(segments) {
    let open = false;
    for (const words of segments) {
        for (let k = 0; k < words.length; k++) {
            if (words[k] === '[[') open = true;
            else if (open && INTEGER_TEST.has(words[k])) {
                const what = `[[ ${words[k - 1] ?? ''} ${words[k]} ${words[k + 1] ?? ''} ]]`;
                for (const name of `${words[k - 1] ?? ''} ${words[k + 1] ?? ''}`.match(ARITHMETIC_NAME) ?? []) {
                    if (name.includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(what);
                    if (reachesConfig(name)) return blockConfigReach(what);
                }
            }
        }
    }
    return null;
}

// Every value given to an integer variable (`declare -i n`) is arithmetic, so
// `declare -i n=HOME=1` and `declare -i n; n=HOME=5` assign HOME. The names are
// collected from the whole line first and every `name=value` word for one is
// read wherever it stands, so the order the line runs in does not matter. A
// substitution inherits the attribute, so the outer line's names are passed in.
// Bash's own integer variables, which need no declare: `OPTIND=HOME=5` assigns HOME.
const BUILTIN_INTEGERS = ['HISTCMD', 'OPTIND', 'RANDOM', 'SRANDOM'];

function integerNames(segments, outer = BUILTIN_INTEGERS) {
    const names = new Set(outer);
    for (const words of segments) {
        const at = words.findIndex((x) => x === 'declare' || x === 'typeset' || x === 'local');
        if (at === -1) continue;
        const args = words.slice(at + 1);
        if (!args.some((a) => /^-[a-zA-Z]*i/.test(a))) continue;
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            const eq = a.indexOf('=');
            names.add(variableName(eq === -1 ? a : a.slice(0, eq)));
        }
    }
    return names;
}

// `for r in HOME` does not assign through a nameref r: each turn points r at the
// next word, so a later `r=/tmp` changes HOME. The names are collected from the
// whole line, and passed into substitutions, as the integer names are.
function namerefNames(segments, outer = []) {
    const names = new Set(outer);
    for (const words of segments) {
        const at = words.findIndex((x) => x === 'declare' || x === 'typeset' || x === 'local');
        if (at === -1) continue;
        const args = words.slice(at + 1);
        if (!args.some((a) => /^-[a-zA-Z]*n/.test(a))) continue;
        for (const a of args) {
            if (!a.startsWith('-') && !a.startsWith('+')) names.add(a.split('=', 1)[0]);
        }
    }
    return names;
}

/** Whether `for NAME` may retarget a nameref; a declared name the shell rewrites may be any name. */
function loopsOverNameref(name, namerefs) {
    return namerefs.has(name) || [...namerefs].some((declared) => /[$`*?[{]/.test(declared));
}

/** The options of declare and its like: bash reads none after the first name or `--`. */
function leadingOptions(args) {
    const end = args.findIndex((a) => a === '--' || !/^[-+]/.test(a));
    return end === -1 ? args : args.slice(0, end);
}

/** The variables `wait -p NAME` assigns, also spelled `-pNAME` or `-npNAME`. */
function waitAssigns(args) {
    const names = [];
    for (let i = 0; i < args.length && args[i].startsWith('-') && args[i] !== '--'; i++) {
        const p = args[i].indexOf('p');
        if (p !== -1) names.push(args[i].slice(p + 1) || args[++i]);
    }
    return names;
}

/** `n`, `n+` and `n[0]` all assign the variable n. */
function variableName(word) {
    const open = word.indexOf('[');
    return open === -1 ? word.replace(/\+$/, '') : word.slice(0, open);
}

// Builtins that assign a variable from input the hook does not read as a
// `name=value` word, and the variable each assigns without naming it.
const INPUT_ASSIGNERS = new Map([
    ['read', 'REPLY'],
    ['mapfile', 'MAPFILE'],
    ['readarray', 'MAPFILE'],
    ['printf', null],
    ['for', null],
    ['select', 'REPLY'],
    ['getopts', 'OPTARG'],
]);

/** The first integer variable these words fill from input, or undefined. */
function filledInteger(words, integers) {
    const at = words.findIndex((x) => INPUT_ASSIGNERS.has(basename(x)));
    if (at === -1) return undefined;
    const cmd = basename(words[at]);
    let operands = words.slice(at + 1);
    if (cmd === 'for' || cmd === 'select') operands = operands.slice(0, 1);
    if (cmd === 'printf') {
        if (!operands[0]?.startsWith('-v')) return undefined;
        operands = [operands[0] === '-v' ? (operands[1] ?? '') : operands[0].slice(2)];
    }
    // `read -an` attaches the array name to its option
    const names = operands.map((a) => variableName(a.replace(/^-[a-zA-Z]*?a(?=.)/, '')));
    return [...names, INPUT_ASSIGNERS.get(cmd)].find((name) => integers.has(name));
}

/** The first integer variable a `${name=word}` or `${name:=word}` assigns, or undefined. */
function defaultedInteger(command, integers) {
    const text = command.replace(/\\\n/g, '');
    for (const m of text.matchAll(/\$\{(!?)([A-Za-z_][A-Za-z0-9_]*)/g)) {
        let j = m.index + m[0].length;
        if (text[j] === '[') {
            // each call can scan to the end of the text
            spend();
            j = subscriptEnd(text, j) + 1;
        }
        if (text[j] === ':') j++;
        // `${!r:=x}` assigns whatever r names, which may be an integer variable
        if (text[j] === '=' && (m[1] || integers.has(m[2]))) return m[2];
    }
    return undefined;
}

/**
 * The refusal for a `${name=word}` or `${name:=word}` that assigns a name whose plain assignment is
 * refused, or null. Single-quoted text is data and is skipped.
 */
function defaultedNameRefusal(command) {
    const assigning = new RegExp(DEFAULT_ASSIGN.source, 'y');
    let refusal = null;
    const visit = (text, i) => {
        if (refusal || text[i] !== '$' || text[i + 1] !== '{') return undefined;
        // each try can scan to the end of the text for a closing `]`
        spend();
        assigning.lastIndex = i;
        const m = assigning.exec(text);
        if (m) refusal = assignedNameRefusal('default value for', m[1]);
        return undefined;
    };
    // bash removes a backslash-newline before it reads `${...}`. The text is also walked as
    // written, since joining misreads an escaped backslash at the end of a line.
    walkExpanded(command, visit);
    const joined = command.replace(/\\\n/g, '');
    if (joined !== command) walkExpanded(joined, visit);
    return refusal;
}

function blockIntegerInput(what) {
    return block(
        `Blocked: \`${what}\` may give an integer variable (\`declare -i\`) a value this hook cannot read, ` +
            'and bash evaluates it as arithmetic, which can assign any variable. Use a variable without -i.'
    );
}

// A descriptor variable (`exec {HOME}>/dev/null`, `: {PATH}<<<x`) is assigned
// the number of the descriptor bash opens, and its subscript is arithmetic.
// The reader keeps `{NAME}` as a word of its own; one that is not before a
// redirection is plain text, and refusing it only refuses more.
const DESCRIPTOR_VARIABLE = /^\{([A-Za-z_][A-Za-z0-9_]*)(?:\[([\s\S]*)\])?\}$/;

/** The refusal for an integer variable's value or a descriptor variable that git would see, or null. */
function assignedArithmeticRefusal(command, segments, integers) {
    const unread = [...integers].find((name) => /[$`]/.test(name));
    if (unread !== undefined) return blockIntegerInput(`declare -i ${unread}`);
    const defaulted = defaultedInteger(command, integers);
    if (defaulted !== undefined) return blockIntegerInput(`\${${defaulted}:=...}`);
    for (const words of segments) {
        const filled = filledInteger(words, integers);
        if (filled !== undefined) return blockIntegerInput(words.join(' '));
        for (const word of words) {
            // `name=value`, `name+=value` or `name[sub]=value`
            const assigned = /^([A-Za-z_][A-Za-z0-9_]*)(?=[+=[])/.exec(word);
            const eq = !assigned ? -1 : isAssignment(word) ? word.indexOf('=') : word.search(/(?<=\]\+?)=/);
            if (eq > 0 && integers.has(assigned[1])) {
                const value = word.slice(eq + 1);
                // a value with an expansion, or an empty one that may open a `(...)` list, cannot be read here
                if (value === '' || /[$`]/.test(value)) {
                    return block(
                        `Blocked: \`${word}\` gives an integer variable (\`declare -i\`) a value this hook cannot read, ` +
                            'and bash evaluates it as arithmetic, which can assign any variable. Use a variable without -i.'
                    );
                }
                for (const name of value.match(ARITHMETIC_NAME) ?? []) {
                    if (name.includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(word);
                    if (reachesConfig(name)) return blockConfigReach(word);
                }
            }
            // `PATH[0]=10` assigns element 0, which is PATH itself; the reader does not
            // take a word with a subscript before its `=` as an assignment.
            const element = /^([A-Za-z_][A-Za-z0-9_]*)\[/.exec(word);
            if (element && /\]\+?=/.test(word)) {
                if (element[1].includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(word);
                if (reachesConfig(element[1])) return blockConfigReach(word);
            }
            const fd = DESCRIPTOR_VARIABLE.exec(word);
            if (fd) {
                if (fd[1].includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(word);
                if (reachesConfig(fd[1])) return blockConfigReach(word);
                for (const name of fd[2]?.match(ARITHMETIC_NAME) ?? []) {
                    const r = arithmeticRefusal(name);
                    if (r) return r;
                }
            }
        }
    }
    return null;
}

// Directory changes. Every operand check here resolves a path against the
// checkout, but a `cd` earlier in the same string moves git (and node, bats,
// actionlint) somewhere those checks no longer hold: `cd /tmp && git diff --
// x .env` passes as two in-tree operands, then git runs outside any
// repository, falls back to --no-index with no flag and prints /tmp/.env. It
// is the shell's spelling of `git -C DIR`. A change stays allowed only when it
// targets the project root or a literal relative path, with no `..`, whose
// real path is inside the checkout (`cd tests`). A bare `cd`, `cd -`, an
// option, a `~`, `$`, backtick or glob target, every `popd`, and a relative
// name while CDPATH is set or assigned in the string all count as leaving.
const PROJECT_DIRECTORY_WORDS = new Set(['$CLAUDE_PROJECT_DIR', '${CLAUDE_PROJECT_DIR}']);
// The echoing checkers are here too: after `cd /etc;` a relative operand or a
// leading `$PWD/` names a file outside the checkout, which they print back.
const DIRECTORY_GATED = new Set(['git', 'node', 'nodejs', ...ECHOING_CHECKERS]);

/**
 * The starting state for the session directory the hook is given: refuses the
 * directory-gated commands when it is outside the checkout (a `cd` made in an
 * earlier Bash call is kept by the tool and reported here). The directory
 * counts by its real path, or by its text when it cannot be resolved.
 */
export function sessionState(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return {};
    const root = checkoutRoot();
    let real = resolve(cwd);
    try {
        real = realpathSync(real);
    } catch {
        // A directory that cannot be resolved is judged by its text.
    }
    return real === root || real.startsWith(`${root}/`) ? {} : { startsOutside: 'the Bash session starts outside the checkout' };
}

function checkoutRoot() {
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    try {
        return realpathSync(dir);
    } catch {
        return resolve(dir);
    }
}

/** True when this tokenized segment runs a cd, pushd or popd that may leave the checkout. */
export function leavesCheckout(words, cdpath) {
    if (!changesDirectory(words)) return false;
    const at = words.findIndex((x) => CHDIR.has(basename(x)));
    // Spelled in a way this cannot read (`$X sub`, `{cd,} sub`, a wildcard).
    if (at === -1) return true;
    const name = basename(words[at]);
    const operands = words.slice(at + 1);
    if (name === 'popd' || operands.length !== 1) return true;
    const target = operands[0];
    if (PROJECT_DIRECTORY_WORDS.has(target)) return false;
    if (target === '' || /^[-+~]/.test(target) || /[$`*?[{]/.test(target)) return true;
    const root = checkoutRoot();
    if (target.startsWith('/')) {
        try {
            return realpathSync(target) !== root;
        } catch {
            return true;
        }
    }
    if (target.split('/').includes('..') || (cdpath && !target.startsWith('./'))) return true;
    const joined = resolve(root, target);
    let real = joined;
    try {
        real = realpathSync(joined);
    } catch {
        // A directory that does not exist cannot be entered; the path is inside.
    }
    return !(real === root || real.startsWith(`${root}/`));
}

// `ln` makes or replaces a link before a later `cd` or `git -C` on the same line
// follows it (`ln -s /tmp t && cd t`), so the folder the hook finds on disk is
// not the one the shell enters. `mv` and `cp` do the same with a committed link
// (`mv out tests && cd tests`, `rm -rf tests && cp -P out tests`). On a line that
// mentions any of them every cd, pushd, popd and `git -C` counts as leaving the
// checkout. The raw text is read with quotes, backslashes and `$` removed, and
// the words by their base name and each brace form (`/bin/ln`, `l{n,}`); a word
// with too many brace forms to list counts as naming one.
const MENTIONS_LINKER = /(?:^|[^\w.+-])(?:ln|mv|cp)(?:$|[^\w.+-])/;
const LINKERS = new Set(['ln', 'mv', 'cp']);

function mentionsLink(command, segments) {
    if (MENTIONS_LINKER.test(command.replace(/\\\n/g, '').replace(/[$"'\\]/g, ''))) return true;
    return segments.some((words) => words.some((w) => (braceForms(w) ?? ['ln']).some((f) => LINKERS.has(basename(f)))));
}

const LINKING_HINT = ' This line also runs ln, mv or cp, which can turn a folder into a link out of the checkout: run those in a call of their own.';

/** Whether git's global options before the subcommand include `-C`. */
function gitChangesFolder(args) {
    for (let i = 0; i < args.length && args[i].startsWith('-'); i += GIT_GLOBAL_OPTIONS_WITH_VALUE.includes(args[i]) ? 2 : 1) {
        if (args[i] === '-C') return true;
    }
    return false;
}

// A git operand that starts with the home folder, spelled `$HOME`, `${HOME}` or `~`
// (also as the value of a long option, `--file=$HOME/x`). Any word starting with
// `~` counts: bash expands `~name` to that user's home folder and `~-` to the
// previous folder.
// `${HOME:-x}` and `${HOME%/}` expand to it too; `$HOME_DIR` is another variable.
const HOME_OPERAND = /^(?:--[\w-]+=)?(?:\$\{?HOME(?![A-Za-z0-9_])|~)/;

// A parameter expansion in a word (`$PWD`, `${X}`, `$1`, `$@`), not a `$(...)`
// substitution or a lone `$`.
const PARAMETER_EXPANSION = /\$[A-Za-z_{0-9@*#?!$-]/;

// A brace group the shell expands (`{a,b}`, `{1..3}`): it needs a comma or `..`
// between the braces. `{x}` and `{{json .}}` stay literal text, so an option value
// such as actionlint's `-format '{{json .}}'` is not refused.
const BRACE_EXPANSION = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;

function checkGit(args, inlineEnv = {}, exported = {}) {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
        const a = args[i];
        let configKey = null;
        if (a === '-c' || a === '--config-env') configKey = (args[i + 1] ?? '').split('=')[0];
        else if (a.startsWith('--config-env=')) configKey = a.slice(13).split('=')[0];
        if (configKey !== null && RISKY_GIT_CONFIG.test(configKey)) {
            return block(`Blocked: \`git ${a} ${configKey}=...\` could redirect pushes or credentials.`);
        }
        if (configKey !== null && EXEC_GIT_CONFIG.test(configKey)) {
            return block(`Blocked: \`git ${a} ${configKey}=...\` makes git run a program or read other config.`);
        }
        // `-c` is read at the same scope as the GIT_CONFIG_* settings env and
        // wins over it, so `-c safe.bareRepository=all` would switch off the
        // protection .claude/settings.json sets. The env spellings are refused
        // through riskyEnv() below; this refuses the option spellings.
        if (configKey !== null && /^safe\./i.test(configKey)) {
            return block(
                `Blocked: \`git ${a} ${configKey}=...\` overrides the safe.* setting in .claude/settings.json ` +
                    'that stops a committed repository folder from running a program. Run git without it.'
            );
        }
        if (a.startsWith('--exec-path=')) return block('Blocked: `git --exec-path=DIR` runs git commands from another directory.');
        // safe.bareRepository=explicit (.claude/settings.json) refuses a bare
        // repository git finds by itself, but allows one that is named, and
        // these options name it: a bare repository committed in a branch could
        // then run its diff.*.textconv program. --work-tree reads outside the
        // project. git matches these global options exactly, not by prefix.
        if (['--git-dir', '--bare', '--work-tree'].includes(a) || /^--(?:git-dir|work-tree)=/.test(a)) {
            return block(
                `Blocked: \`git ${a.split('=')[0]}\` points git at another repository or work tree, ` +
                    'whose config can make git run a program. Run git from the project without it.'
            );
        }
        // `git --shallow-file FILE` reads FILE, a path the index need not hold,
        // and prints its first line when it is not a list of commits
        // (`--shallow-file .env`). Ordinary work never needs it.
        if (a === '--shallow-file' || a.startsWith('--shallow-file=')) {
            return block('Blocked: `git --shallow-file FILE` makes git read FILE and can print its first line.');
        }
        i += GIT_GLOBAL_OPTIONS_WITH_VALUE.includes(a) ? 2 : 1;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    const env = { ...exported, ...inlineEnv };
    if (sub === 'push') {
        const pushKey = Object.keys(env).find((k) => /^(GIT_CONFIG_|GIT_SSH)/i.test(k));
        if (pushKey) return block(`Blocked: \`git push\` with ${pushKey}= could redirect the push.`);
    }
    const envKey = riskyEnv(env);
    if (envKey) {
        return block(
            `Blocked: \`git\` with ${envKey} set; it can make git run a program, write a file or read another repository. ` +
                'Only GIT_AUTHOR_*/GIT_COMMITTER_* identity and PAGER/GIT_PAGER/GIT_EDITOR=cat|true are allowed.'
        );
    }
    const refused = args.find((a) => REFUSED_GIT_OPTION.test(a)) ?? (sub === 'grep' ? rest.find((a) => /^-[a-zA-Z]*O/.test(a)) : undefined);
    if (refused !== undefined) {
        return block(
            `Blocked: \`git ${sub ?? ''} ${refused}\` writes a file, reads outside the repository or runs a program. ` +
                'Read the output on stdout instead.'
        );
    }
    if (GIT_UPLOAD_PACK_SUBCOMMANDS.has(sub)) {
        const program = rest.find(
            (a) =>
                GIT_UPLOAD_PACK_OPTION.test(a) ||
                ((sub === 'ls-remote' || sub === 'archive') && GIT_EXEC_OPTION.test(a)) ||
                ((sub === 'clone' || sub === 'ls-remote') && GIT_SHORT_UPLOAD_PACK.test(a))
        );
        if (program !== undefined) return block(`Blocked: \`git ${sub} ${program}\` runs the program it names.`);
    }
    if (['diff', 'show', 'log', 'blame', 'grep', 'cat-file'].includes(sub)) {
        const secret = rest.map((a) => secretIn(a.replace(/^[^:]*:/, ''))).find((s) => s !== undefined);
        if (secret !== undefined) return block(`Blocked: \`git ${sub}\` would print the secret file ${secret}.`);
    }
    const homeOperand = args.find((a) => HOME_OPERAND.test(a));
    if (homeOperand !== undefined) {
        return block(
            `Blocked: \`git ... ${homeOperand}\` names a file under the home folder, outside this checkout; the shell ` +
                'expands it before git runs, and git reads a file outside a repository as a plain file. Name files inside the checkout.'
        );
    }
    if (sub === 'diff') {
        // The value of a search pattern (-S, -G, --word-diff-regex) is text, not a path:
        // `git diff -S'$PATH'` looks for the literal word.
        // After `--` every word is a path, so `git diff -- -S "$f"` still checks "$f".
        // Array.of() and the loop-local diffWordCount are deliberate: they keep this block unique for the
        // .mutation-survivors.json entry. Do not tidy to [] / rest.length without updating that entry.
        const operands = Array.of();
        let paths = false;
        for (let i = 0, diffWordCount = rest.length; i < diffWordCount; i++) {
            if (paths) operands.push(rest[i]);
            else if (rest[i] === '--') paths = true;
            else if (/^(?:-[SG]|--word-diff-regex)$/.test(rest[i])) i++;
            else if (!/^(?:-[SG].|--word-diff-regex=)/.test(rest[i])) operands.push(rest[i]);
        }
        const variable = operands.find((a) => PARAMETER_EXPANSION.test(a));
        if (variable !== undefined) {
            return block(
                `Blocked: \`git diff ... ${variable}\` holds a variable this hook cannot read; it can name a path outside ` +
                    'this checkout, which git diff prints as a plain file. Write the path or revision out.'
            );
        }
    }
    if (sub === 'push') return checkGitPush(rest);
    if (sub === 'reset' && rest.some((a) => /^--ha(?:rd?)?$/.test(a))) {
        return block(
            'Blocked: `git reset --hard` throws away uncommitted work and can rewind a branch. Use `git stash`, ' +
                '`git switch -c <branch> origin/main` or `git restore <path>` for the one file you mean.'
        );
    }
    if (sub === 'filter-branch' || sub === 'filter-repo') {
        return block(`Blocked: \`git ${sub}\` rewrites history. main is never rewritten (docs/working-on-the-repo.md).`);
    }
    if (sub === 'config') return checkGitConfig(rest);
    return null;
}

/** Writes to push-redirecting config keys (`git config remote.origin.url ...`). */
function checkGitConfig(rest) {
    const readOnly = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'];
    if (rest.some((a) => readOnly.includes(a))) return null;
    const valueFlags = ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url'];
    const positionals = [];
    for (let k = 0; k < rest.length; k++) {
        if (valueFlags.includes(rest[k])) k++;
        else if (!rest[k].startsWith('-')) positionals.push(rest[k]);
    }
    if (positionals.length && ['get', 'list'].includes(positionals[0])) return null;
    let modifies = false;
    if (positionals.length && ['set', 'unset', 'replace-all', 'add', 'rename-section', 'remove-section', 'edit'].includes(positionals[0])) {
        if (positionals[0] === 'edit') return block('Blocked: `git config edit` could redirect pushes or credentials.');
        positionals.shift();
        modifies = true;
    }
    modifies = modifies || positionals.length > 1 || rest.some((a) => /^--(unset|unset-all|add|replace-all|remove-section|rename-section)$/.test(a));
    if (modifies && positionals.some((p) => RISKY_GIT_CONFIG.test(p) || RISKY_GIT_CONFIG.test(`${p}.x`))) {
        return block(`Blocked: \`git config ${positionals[0]}\` write could redirect pushes or credentials.`);
    }
    if (rest.includes('--edit') || rest.includes('-e')) return block('Blocked: `git config --edit` could redirect pushes or credentials.');
    return null;
}

// Long `git push` options that force, mirror, push everything, delete or
// redirect. git accepts any unambiguous abbreviation of a long option, so a word
// that is a prefix (three or more characters with the dashes) of one is refused.
const PUSH_DANGER = [
    ['--force', 'force push'], ['--force-with-lease', 'force push'], ['--force-if-includes', 'force push'],
    ['--mirror', '`git push --mirror` overwrites every ref on the remote, main included'],
    ['--all', '`git push --all` pushes every local branch, main included'],
    ['--branches', '`git push --branches` pushes every local branch, main included'],
    ['--delete', 'deleting remote refs'], ['--prune', 'deleting remote refs (--prune)'],
    ['--repo', '`git push --repo` redirects the push; name the remote instead'],
];

function checkGitPush(rest) {
    const positionals = [];
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (['-o', '--push-option', '--receive-pack', '--exec'].includes(a)) {
            i++;
            continue;
        }
        if (a === '--') {
            positionals.push(...rest.slice(i + 1));
            break;
        }
        if (a.startsWith('--') && a.length > 2) {
            const name = a.split('=')[0];
            const hit = name.length >= 3 ? PUSH_DANGER.find(([full]) => full.startsWith(name)) : undefined;
            if (hit) return block(`Blocked: \`git push ${a}\`: ${hit[1]}. Never force-push or rewrite main.`);
        } else if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
            return block('Blocked: force push (-f). Never force-push; main in particular is never rewritten.');
        } else if (/^-[a-zA-Z]*d[a-zA-Z]*$/.test(a)) {
            return block('Blocked: `git push -d` deletes remote refs.');
        } else if (!a.startsWith('-')) positionals.push(a);
    }
    const [remote, ...refspecs] = positionals;
    if (remote === undefined || !refspecs.length) {
        return block(
            'Blocked: `git push` without an explicit remote and branch pushes whatever is configured, which can be main. ' +
                'Name both: `git push -u origin <branch>`.'
        );
    }
    for (const r of refspecs) {
        if (r.startsWith('+')) return block('Blocked: force push via a "+" refspec.');
        if (r.startsWith(':')) return block(`Blocked: \`git push ${remote} ${r}\` deletes a remote ref.`);
        if (!r.includes(':') && (r === 'HEAD' || r === '@')) {
            return block('Blocked: `git push <remote> HEAD` pushes the current branch, which may be main. Name the branch.');
        }
        const dst = (r.includes(':') ? r.slice(r.lastIndexOf(':') + 1) : r).replace(/^refs\/heads\//, '');
        if (dst === 'main' || dst.includes('*')) {
            return block(
                `Blocked: \`git push ${remote} ${r}\` updates main directly. main is live on every enrolled machine; ` +
                    'push a branch and open a pull request (`gh pr create -R Danathar/appbox`).'
            );
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// node --test
// ---------------------------------------------------------------------------

// `node --test` is pre-approved in .claude/settings.json, but node options load
// and run code or write files. In test mode only these test-runner options are
// allowed. Value: false = flag, null = any value, RegExp = the value must match.
const NODE_TEST_OPTIONS = {
    '--test': false,
    '--test-only': false,
    '--watch': false,
    '--test-force-exit': false,
    '--experimental-test-coverage': false,
    '--no-warnings': false,
    '--enable-source-maps': false,
    '--test-name-pattern': null,
    '--test-skip-pattern': null,
    '--test-coverage-include': null,
    '--test-coverage-exclude': null,
    '--test-concurrency': /^\d+$/,
    '--test-timeout': /^\d+$/,
    '--test-shard': /^\d+\/\d+$/,
    '--test-isolation': /^(process|none)$/,
    '--experimental-test-isolation': /^(process|none)$/,
    '--test-coverage-lines': /^\d+(\.\d+)?$/,
    '--test-coverage-branches': /^\d+(\.\d+)?$/,
    '--test-coverage-functions': /^\d+(\.\d+)?$/,
    '--test-reporter': /^(spec|tap|dot|junit|lcov)$/,
    '--test-reporter-destination': /^(stdout|stderr)$/,
};

function checkNode(cmd, args, env) {
    const envKey = Object.keys(env).find((k) => /^NODE_/.test(k) && !SAFE_ENV.has(k));
    if (envKey) return block(`Blocked: \`${cmd}\` with ${envKey} set; NODE_OPTIONS and other NODE_* variables can load code or write files.`);
    if (!args.includes('--test')) return null;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith('-') || a === '-' || a === '--') continue;
        const eq = a.indexOf('=');
        const name = eq === -1 ? a : a.slice(0, eq);
        const rule = Object.hasOwn(NODE_TEST_OPTIONS, name) ? NODE_TEST_OPTIONS[name] : undefined;
        let ok = rule !== undefined;
        if (ok && rule === false) ok = eq === -1;
        else if (ok) {
            const value = eq === -1 ? args[++i] : a.slice(eq + 1);
            ok = value !== undefined && (rule === null || rule.test(value));
        }
        if (!ok) {
            return block(
                `Blocked: \`${cmd} --test ... ${a}\`; only test-runner options are allowed under the pre-approved ` +
                    '`node --test` rule. Other node options can run code (--import, --require, --loader) or write files.'
            );
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Boxes, containers and images
// ---------------------------------------------------------------------------

const BOX = 'apps';
const PRIVILEGE = new Set(['sudo', 'doas', 'pkexec', 'run0', 'su', 'runuser']);
const DISTROBOX_NAMES = new Set([
    'distrobox', 'distrobox-enter', 'distrobox-rm', 'distrobox-stop', 'distrobox-upgrade', 'distrobox-assemble',
    'distrobox-create', 'distrobox-host-exec', 'distrobox-ephemeral', 'distrobox-list', 'distrobox-export',
]);
const ENGINES = new Set(['podman', 'docker', 'nerdctl', 'buildah']);
const APT = new Set(['apt', 'apt-get', 'apt-mark', 'dpkg']);
const KILLERS = new Set(['pkill', 'killall']);
// `kill` takes pids, not names; the pids may come from a lookup by app name (see checkPidKill).
const PID_KILLERS = new Set(['kill']);
const REMOVERS_LIST = ['rm', 'rmdir', 'shred', 'unlink', 'mv', 'truncate'];
// Words a wrapper or an unlisted program can hide; they are checked wherever they appear as a command.
const LOOKTHROUGH = new Set([
    'git', 'node', 'nodejs', ...SHELLS, 'eval', 'source', 'bats', 'systemctl', 'systemd-run', 'flatpak-spawn', 'toolbox',
    'rpm-ostree', 'bootc', ...PRIVILEGE, ...DISTROBOX_NAMES, ...ENGINES, ...APT, ...KILLERS, ...REMOVERS_LIST,
    'actionlint',
]);

const isBoxName = (a) => a === BOX || a === `${BOX}:latest`;
const isAppboxImage = (a) => /(^|\/)danathar\/appbox(:|@|$)/i.test(a) || /^appbox(:|@|$)/.test(a);
// A target the hook cannot see: built by a substitution, or filled in by xargs (`{}` or appended words).
const isBuilt = (a) => /[$`]/.test(a) || a === '{}';

/** `distrobox SUB ...` or `distrobox-SUB ...`. */
function checkDistrobox(cmd, args, state, words) {
    let sub;
    let rest;
    if (cmd === 'distrobox') {
        const at = args.findIndex((a) => !a.startsWith('-'));
        if (at === -1) return null;
        sub = args[at];
        rest = args.slice(at + 1);
    } else {
        sub = cmd.slice('distrobox-'.length);
        rest = args;
    }
    // install.md step 5 stops the old box (never removes it) before copying app data.
    if (sub === 'stop' && ownerSession()) return null;
    if (sub === 'rm' || sub === 'stop' || sub === 'upgrade') {
        const what = { rm: 'deletes the box (and every launcher whose name starts with its name)', stop: 'stops every app running in the box', upgrade: 'upgrades packages inside boxes, including apps that are open' }[sub];
        return block(`Blocked: \`distrobox ${sub}\` ${what}. Boxes on this machine are the user's; ask the owner.${sub === 'stop' ? OWNER_HINT : ''}`);
    }
    if (sub === 'assemble') {
        const action = rest.find((a) => !a.startsWith('-'));
        const dry = rest.some((a) => a === '--dry-run' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a));
        if ((action === 'rm' || (action === 'create' && !dry)) && !ownerSession()) {
            return block(
                `Blocked: \`distrobox assemble ${action}\` deletes or recreates boxes: distrobox.ini sets replace=true, so ` +
                    'creating from it removes the existing `apps` box first. Use --dry-run to see what it would do; the ' +
                    `owner recreates boxes (after checking that Signal and Claude are closed).${OWNER_HINT}`
            );
        }
        return null;
    }
    if (sub === 'enter') return checkBoxCommand('distrobox enter', rest, words, state, ['-n', '--name', '-a', '--additional-flags'], ['--', '-e', '--exec']);
    if (sub === 'host-exec') {
        const at = rest.findIndex((a) => !a.startsWith('-'));
        if (at === -1) return block('Blocked: `distrobox-host-exec` with no command starts a shell on the host; name the command to run.');
        return checkSegment(carryInput(words, rest.slice(at)), Object.create(state));
    }
    return null;
}

/**
 * A command run inside a box (`distrobox enter BOX -- CMD`, `toolbox run CMD`):
 * the words after one of `markers` (or, with no marker, after the box name when
 * `bareCommand`) are checked like a command of their own. No command at all is
 * an interactive shell that nobody sees, and is refused. The command reads the
 * stdin of the segment `words`.
 */
function checkBoxCommand(what, rest, words, state, valueOpts, markers, bareCommand = false) {
    let inner = null;
    let positional = 0;
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (markers.includes(a)) {
            inner = rest.slice(i + 1);
            break;
        }
        if (valueOpts.includes(a)) {
            i++;
            continue;
        }
        if (a.startsWith('-')) continue;
        positional++;
        if (bareCommand || positional > 1) {
            inner = rest.slice(i);
            break;
        }
    }
    if (!inner || !inner.length) {
        return block(`Blocked: \`${what}\` with no command opens an interactive shell; name the command (\`${what} ${BOX} -- CMD\`).`);
    }
    return checkSegment(carryInput(words, inner), Object.create(state));
}

function checkToolbox(args, state, words) {
    const at = args.findIndex((a) => !a.startsWith('-'));
    const sub = at === -1 ? undefined : args[at];
    if (sub === 'rm' || sub === 'rmi') return block(`Blocked: \`toolbox ${sub}\` deletes the user's containers or images.`);
    if (sub === 'run') return checkBoxCommand('toolbox run', args.slice(at + 1), words, state, ['-c', '--container', '-d', '--distro', '-r', '--release'], ['--'], true);
    if (sub === 'enter') return block('Blocked: `toolbox enter` opens an interactive shell; use `toolbox run CMD`.');
    return null;
}

// Engine global options that take a value, so the subcommand is found after them.
const ENGINE_VALUE_OPTS = ['--root', '--runroot', '--storage-driver', '--url', '--connection', '-c', '--log-level', '--cgroup-manager', '--tmpdir', '--context', '-H', '--host', '--config'];
const ENGINE_GROUPS = new Set(['container', 'image', 'system', 'volume', 'pod', 'network', 'builder', 'manifest']);

function checkEngine(cmd, args, state, words) {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += ENGINE_VALUE_OPTS.includes(args[i]) ? 2 : 1;
    let group = null;
    let sub = args[i];
    let rest = args.slice(i + 1);
    if (ENGINE_GROUPS.has(sub)) {
        group = sub;
        const at = rest.findIndex((a) => !a.startsWith('-'));
        sub = at === -1 ? undefined : rest[at];
        rest = at === -1 ? [] : rest.slice(at + 1);
    }
    const full = `${cmd} ${group ? `${group} ` : ''}${sub ?? ''}`.trim();
    if (sub === 'prune' || (group === 'system' && ['reset', 'migrate', 'renumber'].includes(sub))) {
        return block(`Blocked: \`${full}\` removes or rewrites the user's containers, images or volumes. Clean up only what your task created, by exact name.`);
    }
    const all = rest.some((a) => a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a));
    const positionals = rest.filter((a) => !a.startsWith('-'));
    const removesImages = sub === 'rmi' || (group === 'image' && sub === 'rm') || sub === 'untag';
    const removesContainers =
        (group === null || group === 'container') && ['rm', 'stop', 'kill', 'restart', 'pause'].includes(sub);
    if (group === 'volume' && sub === 'rm' && all) return block(`Blocked: \`${full} --all\` removes every volume.`);
    if (removesImages || removesContainers) {
        if (all) return block(`Blocked: \`${full} --all\` acts on every container or image the user has. Name the ones your task created.`);
        const built = positionals.find(isBuilt);
        if (built !== undefined) return block(`Blocked: \`${full} ${built}\` names its targets through a substitution; name them literally.`);
        const target = positionals.find((a) => (removesImages ? isAppboxImage(a) : isBoxName(a) || isAppboxImage(a)));
        if (target !== undefined) {
            return block(
                `Blocked: \`${full} ${target}\` acts on the user's real ${removesImages ? 'appbox image' : '`apps` box'}. ` +
                    'Rebuilds belong to host/appbox-update on the owner\'s machines; a local test image is tagged localhost/appbox:test.'
            );
        }
        return null;
    }
    if ((sub === 'run' || sub === 'create') && rest.includes('--replace')) {
        const named = rest.some((a, k) => isBoxName(a) && (rest[k - 1] === '--name' || a === `--name=${BOX}`)) || rest.includes(`--name=${BOX}`);
        if (named) return block(`Blocked: \`${full} --replace --name ${BOX}\` deletes the user's \`apps\` box.`);
    }
    if (sub === 'exec') {
        const valueOpts = ['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys', '--preserve-fds'];
        let k = 0;
        while (k < rest.length && rest[k].startsWith('-')) k += valueOpts.includes(rest[k]) ? 2 : 1;
        if (isBoxName(rest[k] ?? '') && rest.length > k + 1) return checkSegment(carryInput(words, rest.slice(k + 1)), Object.create(state));
    }
    return null;
}

// ---------------------------------------------------------------------------
// Host changes
// ---------------------------------------------------------------------------

const SYSTEMCTL_CHANGING = [
    'start', 'stop', 'restart', 'try-restart', 'reload', 'reload-or-restart', 'try-reload-or-restart', 'enable',
    'disable', 'reenable', 'link', 'edit', 'mask', 'unmask', 'preset', 'revert', 'kill', 'isolate', 'set-property',
    'freeze', 'thaw', 'add-wants', 'add-requires',
];

function checkSystemctl(args) {
    if (ownerSession() && args.includes('--user')) return null;
    const { sub } = firstWord(args, ['-H', '--host', '-M', '--machine', '-p', '--property', '-t', '--type', '-s', '--signal', '-n', '--lines', '-o', '--output', '--state', '--root']);
    if (sub !== undefined && SYSTEMCTL_CHANGING.includes(sub) && args.some((a) => /appbox/i.test(a))) {
        return block(
            `Blocked: \`systemctl ${sub}\` of an appbox unit changes when (or whether) host/appbox-update runs on this ` +
                `machine, or runs it now. Only the owner does that.${OWNER_HINT}`
        );
    }
    if ((sub === 'daemon-reload' || sub === 'daemon-reexec') && args.includes('--user')) {
        return block(
            'Blocked: `systemctl --user daemon-reload` loads the unit files the checkout currently holds, including unmerged ' +
                `edits to host/*.service or host/*.timer. The owner runs it on each machine after a unit change is merged.${OWNER_HINT}`
        );
    }
    return null;
}

function checkImageTool(cmd, args) {
    const { sub } = firstWord(args, ['--sysroot']);
    const readOnly = { 'rpm-ostree': ['status', 'db', 'help'], bootc: ['status', 'help'] }[cmd];
    if (sub === undefined || readOnly.includes(sub)) return null;
    return block(`Blocked: \`${cmd} ${sub}\` changes the booted image or layers packages on the host. appbox never layers packages; only ${readOnly.join('/')} is allowed.`);
}

const APT_GET_READ = ['check', 'changelog', 'download', 'source', 'help', 'indextargets'];
const APT_READ = ['list', 'search', 'show', 'showsrc', 'depends', 'rdepends', 'policy', 'changelog', 'help', 'download'];
const APT_MARK_READ = ['showauto', 'showmanual', 'showhold', 'showinstall', 'showremove', 'showpurge', 'help'];

function checkApt(cmd, args) {
    if (cmd === 'dpkg') {
        const writes = args.find(
            (a) =>
                /^--(install|remove|purge|unpack|configure|triggers-only|set-selections|clear-selections|update-avail|merge-avail|force)/.test(a) ||
                /^-[a-zA-Z]*[irPaB][a-zA-Z]*$/.test(a)
        );
        return writes === undefined ? null : block(`Blocked: \`dpkg ${writes}\` changes installed packages. Queries (-l, -L, -s, -S) are fine.`);
    }
    const simulate = args.some((a) => ['-s', '--simulate', '--dry-run', '--just-print', '--no-act', '--recon'].includes(a));
    const { sub } = firstWord(args, ['-o', '--option', '-c', '--config-file', '-t', '--target-release']);
    const readOnly = { 'apt-get': APT_GET_READ, apt: APT_READ, 'apt-mark': APT_MARK_READ }[cmd];
    if (sub === undefined || readOnly.includes(sub) || (simulate && cmd !== 'apt-mark')) return null;
    return block(
        `Blocked: \`${cmd} ${sub}\` changes packages. Inside the \`apps\` box that touches Signal or Claude (only ` +
            'host/appbox-update upgrades them, and only while closed); on the host it is never done. Queries are fine.'
    );
}

// App data and machine state the user's apps and timer depend on.
const PROTECTED_PATHS = [
    [/(^|\/)\.config\/(Signal|Claude)(\/|$)/, "the user's live Signal or Claude data"],
    [/(^|\/)\.local\/state\/appbox(\/|$)/, "host/appbox-update's notification state"],
    [/(^|\/)\.local\/share\/applications\/apps/, 'the exported app launchers'],
    [/(^|\/)\.config\/systemd\/user(\/|$)/, 'the systemd user units (the appbox timer lives there)'],
    [/^~\/claude\/appbox\/?$|(^|\/)claude\/appbox\/?$/, 'the checkout the timer runs from'],
];
const REMOVERS = new Set(REMOVERS_LIST);

function checkRemover(cmd, args) {
    for (const a of args) {
        const hit = PROTECTED_PATHS.find(([re]) => re.test(a));
        if (hit) return block(`Blocked: \`${cmd} ${a}\` changes ${hit[1]}. Ask the owner.`);
    }
    return null;
}

function checkKiller(cmd, args) {
    const target = args.find((a) => /signal|claude/i.test(a));
    if (target === undefined) return null;
    return block(
        `Blocked: \`${cmd} ${target}\`: distrobox shares the host PID namespace, so this kills the user's open app. ` +
            'An open app is never touched. To fake a running app in a test, follow docs/working-on-the-repo.md (prctl).'
    );
}

// pgrep/pidof of Signal or Claude, as text: `$(pgrep -f signal-desktop)`, `pidof claude-desktop`.
const APP_PID_LOOKUP = /\b(pgrep|pidof)\b[^)`]*(signal|claude)/i;
const VAR_REF = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;

/** Does this word carry the pids of Signal or Claude: a lookup written in it, or a variable assigned from one? */
function wordHasAppPids(word, state) {
    if (APP_PID_LOOKUP.test(word)) return true;
    // The reader keeps only a `$()` marker for an unquoted substitution, so the command line's own lookups decide.
    if (state.appLookup && word.includes('$(')) return true;
    const vars = state.appPidVars;
    return vars !== undefined && [...word.matchAll(VAR_REF)].some((m) => vars.has(m[1]));
}

/** Is this pipe feeder a lookup of Signal's or Claude's pids, or does it print a variable holding them? */
function feedsAppPids(seg, state) {
    return seg.some((x, i) => ['pgrep', 'pidof'].includes(basename(x)) && seg.slice(i + 1).some((y) => /signal|claude/i.test(y))) ||
        seg.some((x) => wordHasAppPids(x, state));
}

/** The earlier stages of the pipe this segment reads from. */
function pipedWords(words) {
    const out = [];
    for (let p = words.pipedFrom; p; p = p.pipedFrom) out.push(p);
    return out;
}

/**
 * `kill` / `kill -9` of pids that come from pgrep/pidof of Signal or Claude: as
 * a substitution in its words, through a variable assigned from one, or piped
 * in (`pgrep signal-desktop | xargs kill`). `kill 1234` names no app and passes.
 */
function checkPidKill(cmd, args, words, xargsFed, state) {
    const fed = args.some((a) => wordHasAppPids(a, state)) || (xargsFed && pipedWords(words).some((f) => feedsAppPids(f, state)));
    if (!fed) return null;
    return block(
        `Blocked: \`${cmd}\` of pids found by name for Signal or Claude: distrobox shares the host PID namespace, so this kills the user's open app. ` +
            'An open app is never touched. To fake a running app in a test, follow docs/working-on-the-repo.md (prctl).'
    );
}

/** `xargs rm` and friends fed a protected path by an earlier pipe stage or here-string. */
function checkFedRemover(cmd, words) {
    const sources = [...pipedWords(words).flat(), ...(words.hereString === undefined ? [] : [words.hereString])];
    for (const src of sources) {
        for (const piece of src.split(/\s+/)) {
            const hit = PROTECTED_PATHS.find(([re]) => re.test(piece));
            if (hit) return block(`Blocked: \`${cmd}\` fed \`${piece}\` by xargs changes ${hit[1]}. Ask the owner.`);
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Command names the shell builds, and programs this hook does not know
// ---------------------------------------------------------------------------

// READERS and ECHOING_CHECKERS are here so a secret read behind such a
// program is checked too:
// `setarch x86_64 cat .env` and `script -qc 'cat .env' /dev/null` print the file
// just as `cat .env` does. A reader word that names no secret is still allowed.
const CHECKED_NAMES = new Set([...LOOKTHROUGH, 'find', 'watch', 'flock', ...WRAPPERS, ...READERS, ...ECHOING_CHECKERS]);
const { builtCommandName, namesCheckedCommand } = commandNameReader(CHECKED_NAMES);

// Programs that take file names only to read, list, copy or inspect them and
// never execute them. Behind these a machine script's path is data
// (`shellcheck host/appbox-update`, `wc -l host/install`); behind any other
// program it counts as the command that program runs. `gh` is here so a PR
// title or body may name the scripts; it still has its quoted text checked for
// other commands.
const FILE_OPERAND_PROGRAMS = new Set([
    'shellcheck', 'shfmt', 'checkbashisms', 'actionlint', 'wc', 'ls', 'stat', 'file', 'cp', 'mv', 'ln', 'chmod', 'chown',
    'touch', 'install', 'readlink', 'realpath', 'basename', 'dirname', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum',
    'b2sum', 'cksum', 'du', 'tree', 'test', '[', '[[', 'code', 'gh', 'git-blame', 'meld', 'patch', 'tar', 'zip',
]);

/**
 * For a segment whose command is a program this hook neither checks nor steps
 * over (`setarch x86_64 distrobox rm apps`, `script -qc '...'`), the refusal
 * for a checked command it would run, or null. Each later word naming a
 * checked command is checked from there to the end of the segment, and each
 * command string a word carries is checked as a command line of its own.
 * `input` is the segment whose stdin the program, and so the command behind it, reads.
 */
function checkUnlistedProgram(w, inlineEnv, state, input) {
    const cmd = basename(w[0]);
    if (ARGUMENT_ONLY_PROGRAMS.has(w[0])) return null;
    // A machine script named behind this program is read as the command it runs
    // (`setarch x86_64 host/appbox-update`, `prlimit ... host/install`), unless
    // the program only reads or inspects files (FILE_OPERAND_PROGRAMS).
    const readsScripts = !FILE_OPERAND_PROGRAMS.has(cmd);
    // Only a path counts: a bare name (`journalctl -u appbox-update`) is a unit
    // or a word, and a program would look it up on PATH, where the scripts are not.
    const namesScript = (word) => readsScripts && word.includes('/') && ![null, 'unknown'].includes(machineScript(word));
    const env = Object.entries(inlineEnv).map(([name, value]) => `${name}=${value}`);
    // The program's stdin is the inner command's stdin (`setarch x86_64 cat < .env`).
    // A program that only reads files runs no shell, so text piped to it stays data
    // (`shellcheck -s bash - <<'EOF'`, `gh issue create --label bash --body-file -`).
    const passedOn = readsScripts ? input : { stdinFrom: input.stdinFrom };
    let checked = 0;
    for (let n = 1; n < w.length; n++) {
        spend();
        let refusal = null;
        if (namesCheckedCommand(w[n]) || namesCheckedCommand(unquoted(w[n])) || namesScript(w[n])) {
            if (++checked > MAX_UNLISTED_INNER) {
                return block(`Blocked: more than ${MAX_UNLISTED_INNER} commands this hook checks behind \`${cmd}\`, too many to read. Run them as commands of their own.`);
            }
            let start = n;
            while (start > 1 && isAssignment(w[start - 1])) start--;
            refusal = checkSegment(carryInput(passedOn, [...env, ...w.slice(start)]), Object.create(state));
        }
        if (!refusal) {
            for (const text of commandStrings(w[n])) {
                spend();
                const names = (t) => t.split(COMMAND_STRING_SEPARATORS).some((piece) => piece && (namesCheckedCommand(piece) || namesScript(piece)));
                const segments = tokenize(text);
                if (!names(text) && !names(unquoted(text)) && !segments.some((seg) => seg.length && builtCommandName(seg[0], true) !== null)) continue;
                refusal = checkCommand(text, Object.create(state));
                if (refusal) break;
            }
        }
        if (refusal) {
            return { ...refusal, reason: `\`${cmd}\` runs a command that is refused on its own, so it is checked as though it stood alone. ${refusal.reason}` };
        }
    }
    return null;
}

/** `find ... -exec|-execdir|-ok|-okdir CMD ARGS ;`: each such command is checked like a segment. */
function checkFindExec(args, state) {
    // `find PROTECTED -delete` and `find PROTECTED -exec rm ... {} +` remove what find walks, so the start paths count.
    const starts = [];
    for (const a of args) {
        if (a.startsWith('-') || a === '!' || a === '(') break;
        starts.push(a);
    }
    const hit = starts.map((a) => PROTECTED_PATHS.find(([re]) => re.test(a))).find(Boolean);
    if (hit) {
        const removes = args.includes('-delete') || args.some((a, i) => FIND_EXEC.includes(a) && REMOVERS.has(basename(args[i + 1] ?? '')));
        if (removes) return block(`Blocked: \`find\` deleting under ${hit[1]}. Ask the owner.`);
    }
    for (let i = 0; i < args.length; i++) {
        if (!FIND_EXEC.includes(args[i])) continue;
        let end = i + 1;
        while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
        if (args[i + 1] === '{}') {
            return block(`Blocked: \`find ... ${args[i]} {}\` runs every file find matches, which can be a machine script. Run the file you mean by name.`);
        }
        const r = checkSegment(args.slice(i + 1, end), Object.create(state));
        if (r) return r;
        i = end;
    }
    return null;
}

/** Shell options that take the next word as their value (`bash -o pipefail script`, `bash -euo pipefail script`). */
const SHELL_VALUE_OPTS = /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/;
/** The same with the `o` anywhere in the cluster (`bash -oc pipefail '...'`). `-norc` is a long option. */
const SHELL_PACKED_VALUE_OPTS = /^(?:[-+](?!norc$)[a-zA-Z]*[oO][a-zA-Z]*|--rcfile|--init-file)$/;

/**
 * A shell's own options and its first operand, read as the shell reads them:
 * options stop at the first word that is not one, or after `--` or `-`. Words
 * after the operand are the script's arguments (or, with -c, $0 and the
 * positional parameters), never the shell's options, so `bash host/install -n`
 * runs host/install with $1=-n.
 */
function shellInvocation(args, valueOpts = SHELL_VALUE_OPTS) {
    const options = [];
    let at = -1;
    for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === '--' || a === '-') {
            at = k + 1 < args.length ? k + 1 : -1;
            break;
        }
        if (valueOpts.test(a)) {
            options.push(a, args[k + 1] ?? '');
            k++;
        } else if (/^[-+]./.test(a)) {
            options.push(a);
        } else {
            at = k;
            break;
        }
    }
    return { options, at };
}

function checkShell(cmd, args, words, state) {
    const { stdinFrom } = words;
    if (cmd === 'fish') {
        for (const script of fishScripts(args)) {
            const r = checkCommand(script, Object.create(state));
            if (r) return r;
        }
    }
    const { options, at } = shellInvocation(args);
    // A shell prints each line of its script that it cannot parse, `bash -n`
    // included (`line 1: \`NAME=value ...'`), and runs the rest, so a secret
    // file as the script (its first operand, or stdin), or as an option's file
    // (--rcfile), is read as cat reads it. With -c the operand is a command
    // string, checked as one below.
    if (!options.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) {
        const r = checkReader(cmd, [...options, ...args.slice(at, at + 1)], stdinFrom);
        if (r) return r;
    }
    const syntaxOnly = options.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a));
    if (syntaxOnly) {
        // `bash -n` only parses, but a later +n or `+o noexec` turns that off again.
        const bad = options.find((a) => a.startsWith('+') || /[{}*?[$`]/.test(a));
        if (bad !== undefined) return block(`Blocked: \`${cmd} -n ... ${bad}\`; +n or +o noexec turns the syntax check off, so the script would run.`);
        // It also prints each line it cannot parse, so like the other pre-approved
        // checkers it is held to files inside the checkout (the script operand,
        // an option's file, or stdin).
        if (!options.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) {
            const r = checkCheckerOutside(`${cmd} -n`, [...options, ...args.slice(at, at + 1)], stdinFrom);
            if (r) return r;
        }
    }
    // With -c among the shell's own options, the operand is a command string.
    const commandMode = cmd !== 'fish' && options.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (commandMode) {
        if (at === -1) return null;
        const script = args[at];
        if (/^\$\([\s\S]*\)$|^`[\s\S]*`$/.test(script.trim()) && extractSubstitutions(script).some(readsScript)) {
            return block(`Blocked: \`${cmd} -c\` runs the text of a machine script. ${SCRIPT_WHY.updater}`);
        }
        // With the `o` earlier in a cluster the command string is a later word. Both are
        // checked, so this can only refuse more.
        const later = shellInvocation(args, SHELL_PACKED_VALUE_OPTS).at;
        const r = checkCommand(script, Object.create(state));
        if (r || later === -1 || later === at) return r;
        return checkCommand(args[later], Object.create(state));
    }
    if (syntaxOnly) return null;
    if (cmd === 'fish' && fishScripts(args).length) return null;
    // The first operand is the script; the words after it are its arguments.
    if (at !== -1) {
        const kind = machineScript(args[at], true);
        const refusal = kind ? checkScriptRun(kind, args.slice(at + 1), `\`${cmd} ${args[at]}\``) : null;
        // `bash host/appbox-update --show-config` and `bash /usr/bin/bats` import the functions too.
        const r = refusal ?? (kind || basename(args[at]) === 'bats' ? allexportFunctionRefusal(state, args[at]) : null);
        // With -s the operands are $1..., and /dev/stdin is stdin by name: the program still comes from stdin.
        if (r || !(STDIN_FILES.has(args[at]) || options.some((a) => /^-[a-zA-Z]*s/.test(a)))) return r;
    }
    // No script operand: the shell runs what reaches its stdin.
    return checkFedProgram(cmd, words, state);
}

/** The refusal for the program `cmd` (a shell, or `source /dev/stdin`) reads from its stdin, or null. */
function checkFedProgram(cmd, words, state) {
    const { stdinFrom, hereString } = words;
    const feeders = pipeFeeders(words);
    const reads =
        (hereString !== undefined && extractSubstitutions(hereString).some(readsScript)) ||
        (stdinFrom !== undefined && machineScript(stdinFrom, true));
    const refusal = block(`Blocked: \`${cmd}\` reading a machine script on stdin runs it. ${SCRIPT_WHY.updater}`);
    if (reads) return refusal;
    // The fed text is judged before the feeders' own words: machineScript() counts any
    // word with a brace, so it refuses every `{ ...; } | sh`, and a refusal of the text
    // itself names the real reason.
    for (const text of fedTexts(words, feeders)) {
        const r = checkCommand(text, Object.create(state));
        if (r) return r;
    }
    return feeders.some(segmentReadsScript) ? refusal : null;
}

// ---------------------------------------------------------------------------
// Text fed to a shell on stdin (Danathar/atomic-image-builder#1128)
// ---------------------------------------------------------------------------

// The most text `echo` and `printf` may print into one shell. A printf format
// repeats for the remaining arguments, so a short command can print more than
// Node can hold, and a hook that dies lets the command run.
const MAX_PRINTED = 65536;

// A script operand that is stdin under another name.
const STDIN_FILES = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']);

/** Whether a command, past its wrappers, is `source` or `.` reading its own stdin (`source /dev/stdin <<< TEXT`). */
function sourcesStdin(w) {
    return (w[0] === 'source' || w[0] === '.') && STDIN_FILES.has(w[1] === '--' ? w[2] : w[1]);
}

/**
 * The segments of the here-string or here-document each `source /dev/stdin` runs. They run in this
 * shell, so a folder change or a function in them reaches the commands after it. Text that comes
 * through a pipe runs in a subshell and does not.
 */
function sourcedSegments(segments) {
    const out = [];
    for (const words of segments) {
        const { hereString, heredocBody } = words;
        if ((hereString ?? heredocBody) === undefined || !sourcesStdin(barePrinter(words))) continue;
        for (const text of [hereString, heredocBody]) if (text !== undefined) out.push(...tokenize(text));
    }
    return out;
}

/** Give the segment `to` the stdin of `from`: a program in front of a shell (`setarch x86_64 sh`) hands it on. */
function carryInput(from, to) {
    const { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody } = from;
    return Object.assign(to, { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody });
}

/**
 * The index in `w`, whose first word is the wrapper `cmd`, of the command it runs, or -1.
 * wrapperTarget() reads a -v anywhere in `command ...` as the lookup form, so
 * `command -p printf -v HOME 1` looks like a lookup. Only command's own leading
 * options decide; its target is the first word after them.
 */
function wrappedIndex(cmd, w) {
    const idx = wrapperTarget(w);
    if (cmd !== 'command' || idx !== -1) return idx;
    let k = 1;
    while (k < w.length && /^-[a-zA-Z]+$/.test(w[k]) && !/[vV]/.test(w[k])) k++;
    if (w[k] === '--') k++;
    else if (/^-[a-zA-Z]+$/.test(w[k] ?? '')) return -1; // `command -v NAME` is a lookup
    return k < w.length ? k : -1;
}

/**
 * A segment without the assignments, reserved words and wrappers in front of
 * its command: `{ FOO=1 command echo x` is read as `echo x`.
 */
function barePrinter(words) {
    let w = words.slice();
    for (;;) {
        spend();
        while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]) || w[0] === 'coproc')) w.shift();
        const cmd = basename(w[0] ?? '');
        if (!WRAPPERS.has(cmd)) return w;
        w = expandWrapperOptions(cmd, w);
        const idx = wrappedIndex(cmd, w);
        if (idx === -1) return [];
        w = w.slice(idx);
    }
}

// A `)`, any redirections of the subshell, then a pipe (not `||`). The target is
// taken whole (lookahead and \1): if it could give digits back to the next \d*,
// `)>11>11...` with no pipe would backtrack exponentially, past any spend().
const PIPED_PAREN = /\)(?:\s*\d*(?:>&|&>|>>?|<)\s*(?=([^\s|;&()<>]+))\1)*\s*\|(?!\|)/;

/** Note on each segment what pipeFeeders() needs to know about its line. */
function markPipedGroups(command, segments) {
    const subshellPiped = PIPED_PAREN.test(command.replace(/\\\n/g, ''));
    segments.forEach((words, at) => {
        if (words.every((w) => GROUP_CLOSERS.has(w))) Object.assign(words, { line: segments, at });
        if (subshellPiped) words.subshellLine = segments;
    });
}

/**
 * The segments whose output the shell segment `words` may read through a pipe.
 * When one of them closes a group (`{ ...; }`, `if ...; fi`, `done`), every
 * earlier segment in the line is one too: where the group began is not tracked,
 * as in spreadGroupRedirects(). The reader records no pipe after a `)`, so in a
 * line that pipes a subshell every segment is one.
 */
function pipeFeeders({ pipedFrom, subshellLine }) {
    const feeders = new Set(subshellLine);
    let groupEnd = 0;
    let line;
    for (let p = pipedFrom; p; p = p.pipedFrom) {
        spend();
        feeders.add(p);
        if (p.line && p.at > groupEnd) ({ line, at: groupEnd } = p);
    }
    for (let k = 0; k < groupEnd; k++) feeders.add(line[k]);
    return [...feeders];
}

function tooMuchPrinted() {
    return new OverBudget(
        `Blocked: this command prints more than ${MAX_PRINTED} characters into a shell, too much to check. ` +
            'Put the commands in a script file, or run them as commands of their own.'
    );
}

// A backslash escape: `\xHH`, `\uHHHH`, `\UHHHHHHHH`, octal, or one character.
// printf's format writes octal as `\NNN`, `echo -e` as `\0NNN`, and `%b` takes both.
const FORMAT_ESCAPE = String.raw`\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|[\s\S])`;
const ECHO_ESCAPES = /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|0[0-7]{0,3}|[\s\S])/g;
const PERCENT_B_ESCAPES = /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|0[0-7]{0,3}|[1-7][0-7]{0,2}|[\s\S])/g;
// An escape or a conversion, read in one pass: a `%` that an escape prints starts no conversion.
const FORMAT_PARTS = new RegExp(`${FORMAT_ESCAPE}|%(?:%|([-+ #0-9.*]*)([a-zA-Z]))`, 'g');

/** What the escape `\` + `body` prints. A NUL prints nothing here, as the shell reading it drops it. */
function decodeEscape(body) {
    const numeric = /^(?:[xuU].|[0-7])/.test(body);
    if (!numeric) return ANSI_C_ESCAPES[body] ?? `\\${body}`;
    const hex = /^[xuU]/.test(body);
    const code = hex ? parseInt(body.slice(1), 16) : parseInt(body, 8) & 0xff;
    if (code > 0x10ffff) return `\\${body}`;
    return code ? String.fromCodePoint(code) : '';
}

/**
 * `text` as `echo -e` or `%b` prints it. `stopped` is true after `\c`, which
 * ends all output: `text` ends there, and `whole` keeps the words after it, to
 * be read on their own so that cutting them refuses no less.
 */
function decodeEscapes(text, pattern) {
    let end = -1;
    let grown = 0;
    const whole = text.replace(pattern, (all, body, at) => {
        let out = '';
        if (end === -1) {
            if (body === 'c') end = at + grown;
            // bash keeps the backslash of \" \' and \? here, unlike in $'...' and a printf format
            else out = /['"?]/.test(body) ? all : decodeEscape(body);
        }
        grown += out.length - all.length;
        return out;
    });
    const stopped = end !== -1;
    return { text: stopped ? whole.slice(0, end) : whole, whole, stopped };
}

/**
 * What `printf FORMAT ARGS...` prints, closely enough to read the commands in
 * it: each conversion prints its argument as written, and the format repeats
 * while arguments remain, as the shell does it.
 */
function printfOutput(format, args) {
    let used = 0;
    let printed = '';
    let before;
    let end = -1; // where a `%b` that met `\c` ended all output
    do {
        spend();
        before = used;
        const start = printed.length;
        let grown = 0;
        printed += format.replace(FORMAT_PARTS, (all, escape, flags, type, at) => {
            let out = '';
            // after the end the conversions print nothing; the literal text stays in `whole`
            if (end === -1 && escape !== undefined) {
                out = decodeEscape(escape);
            } else if (end === -1 && all === '%%') {
                out = '%';
            } else if (end === -1) {
                used += flags.split('*').length - 1; // each `*` takes an argument as a width
                out = args[used++] ?? '';
                if (type === 'b') {
                    const decoded = decodeEscapes(out, PERCENT_B_ESCAPES);
                    if (decoded.stopped) end = start + at + grown + decoded.text.length;
                    out = decoded.whole;
                }
            }
            grown += out.length - all.length;
            return out;
        });
        if (printed.length > MAX_PRINTED) throw tooMuchPrinted();
    } while (end === -1 && used > before && used < args.length);
    return { text: end === -1 ? printed : printed.slice(0, end), whole: printed };
}

/**
 * What an `echo` or `printf` segment prints, as `{ text, whole, end, operands }`,
 * or null for any other command. `whole` is `text` with what `\c` cut off.
 * `end` is the newline `echo` prints after `text`, empty with -n or after `\c`;
 * printf's `text` already holds all it prints.
 * `echo` keeps every word after its own leading -n/-e/-E, since a later one is
 * an option of the printed command. `operands` is printf's arguments without
 * the format, read on their own as well, so a format that would hide them
 * (`'# %s'`) refuses no less.
 */
function printedBy(segment) {
    const [name = '', ...rest] = barePrinter(segment);
    if (basename(name) === 'echo') {
        let escapes = false;
        let newline = true;
        while (/^-[neE]+$/.test(rest[0] ?? '')) {
            const option = rest.shift();
            // the last of -e and -E wins
            escapes = /e[^E]*$/.test(option) || (escapes && !option.includes('E'));
            newline &&= !option.includes('n');
        }
        const joined = rest.join(' ');
        const { text, whole, stopped } = escapes
            ? decodeEscapes(joined, ECHO_ESCAPES)
            : { text: joined, whole: joined, stopped: false };
        return { text, whole, end: newline && !stopped ? '\n' : '' };
    }
    if (basename(name) !== 'printf') return null;
    if (rest[0] === '--') rest.shift();
    // `printf -v NAME FORMAT` prints nothing, but it is read as though it did: that can only refuse more.
    if (rest[0] === '-v') rest.splice(0, 2);
    const [format = '', ...args] = rest;
    return { ...printfOutput(format, args), end: '', operands: args.filter((a) => !a.startsWith('-')).join(' ') };
}

/**
 * The texts the command line feeds a shell that reads its program from stdin:
 * its own here-document and here-string, those of the commands piped into it
 * (`cat <<'EOF' | bash`), and what `echo` and `printf` print into it. The shell
 * reads them one after another, so with several the whole is also read, both
 * a text to a line (`{ echo 'cd /tmp'; echo 'git diff -- x .env'; } | sh`) and
 * exactly as printed, where `echo -n` or `printf` leaves a line unfinished for
 * the next to complete. A segment that does not feed the shell may be among
 * them, so the exact text is also read from after each unfinished line.
 */
function fedTexts(words, feeders) {
    const program = [];
    const exact = [];
    const alone = [];
    let printedLength = 0;
    for (const segment of new Set([words, ...feeders])) {
        spend();
        const printed = printedBy(segment);
        printedLength += printed?.whole.length ?? 0;
        if (printedLength > MAX_PRINTED) throw tooMuchPrinted();
        const { heredocBody, hereString } = segment;
        for (const [text, end] of [[heredocBody, ''], [hereString, '\n'], [printed?.text, printed?.end]]) {
            if (text === undefined) continue;
            program.push(text);
            exact.push(text + end);
        }
        if (printed?.operands) alone.push(printed.operands);
        if (printed && printed.whole !== printed.text) alone.push(printed.whole);
    }
    if (program.length > 1) {
        alone.push(program.join('\n'));
        for (let i = 0; i < exact.length; i++) {
            spend();
            if (i === 0 || !exact[i - 1].endsWith('\n')) alone.push(exact.slice(i).join(''));
        }
    }
    return [...program, ...alone];
}

/** The words bash's brace expansion makes of a command word, when they name a checked command (`{git,}`). */
function braceReading(word) {
    const built = builtCommandName(word, true);
    if (!built) return null;
    return built;
}

// Variables whose export a later git or node reads as a risk (`export GIT_EXTERNAL_DIFF=...`).
const EXPORT_WATCHED = /^(GIT_|NODE_|PAGER$|EDITOR$|VISUAL$)/;

/**
 * Whether the command text turns allexport on anywhere: `set -a`, `set -o allexport`, a cluster such as
 * `set -ea`, `shopt -so allexport`, a nested shell started with `-a` or `-o allexport`, also inside quotes
 * or eval text. Bash exports on run order, not text order (a function body defined before `set -a`, a loop
 * iteration before it), and `set +a` does not take an export back, so once the text turns it on anywhere
 * every plain assignment to a watched variable counts as an export. A word that only looks like the option
 * (`bash x.sh -a`) refuses more, never less.
 */
const ALLEXPORT_TEXT = /(?<![\w-])(?:set|shopt|(?:ba|da|z|k|a)?sh|env)\b[^;&|\n]*?\s[-+][A-Za-z]*a|allexport/;
// A `set` or `shopt` whose option word the shell expands (`o=-a; set $o`, `set $(printf -- -a)`) may turn it on too.
const ALLEXPORT_EXPANDED = /(?<![\w-])(?:set|shopt)\b[^;&|\n]*?\s[^\s;&|]*[$`]/;
function mentionsAllexport(command) {
    // The text is read again after quote removal, so `set "-a"`, `set -\a`, `set $'-a'` and `allex''port` count.
    const unquoted = command.replace(/\$(?=['"])/g, '').replace(/["'\\]/g, '');
    return [command, unquoted].some((text) => ALLEXPORT_TEXT.test(text) || ALLEXPORT_EXPANDED.test(text));
}

// `${NAME:=value}` and `${NAME=value}` assign NAME, which allexport exports.
const DEFAULT_ASSIGN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?:?=/g;

/**
 * Record `NAME` (`NAME+` for an append) as exported when git or node would read it as a risk; `value` null when unknown.
 * A risky value is never replaced: subshells, child shells and the order commands run in are not followed, so a
 * later `(export GIT_PAGER=cat)` may not change what git gets.
 */
function recordExport(state, name, value) {
    const bare = name.endsWith('+') ? name.slice(0, -1) : name;
    if (!EXPORT_WATCHED.test(bare)) return;
    const env = (state.exportedEnv ??= {});
    if (Object.hasOwn(env, name) && riskyEnv({ [name]: env[name] }) !== undefined) return;
    env[name] = value;
}

/** Whether any of these settings is one recordExport() keeps. */
function hasWatchedEnv(env) {
    return Object.keys(env).some((name) => EXPORT_WATCHED.test(name.replace(/\+$/, '')));
}

/**
 * The state for a command that starts other commands (a shell, a function call), with the settings
 * written in front of it (`GIT_EXTERNAL_DIFF=/tmp/x bash -c 'git diff'`) counted as exported to them.
 * The map is a copy: what that command exports itself does not reach the rest of the line.
 */
function passingEnv(state, inlineEnv) {
    const inner = Object.assign(Object.create(state), { exportedEnv: { ...state.exportedEnv } });
    for (const [name, value] of Object.entries(inlineEnv)) recordExport(inner, name, value);
    return inner;
}

/** The variable a `read`, `printf -v`, `for`-style operand assigns: its name without a subscript, or null. */
function assignedVariable(operand) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(operand);
    return m ? m[1] : null;
}

/** The operands of a builtin that assign a variable by name (`read NAME`, `printf -v NAME`, `for NAME in`, ...). */
function assignedOperands(cmd, args) {
    if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray') return args;
    if (cmd === 'printf' && args.length && args[0].startsWith('-v')) return [args[0] === '-v' ? (args[1] ?? '') : args[0].slice(2)];
    if (cmd === 'wait') return waitAssigns(args);
    if (cmd === 'for' || cmd === 'select') return args.slice(0, 1);
    if (cmd === 'getopts') return [(args[0] === '--' ? args.slice(1) : args)[1] ?? ''];
    return [];
}

function checkSegment(words, state) {
    spend();
    const { stdinFrom } = words;
    let w = words.slice();
    const inlineEnv = {};
    let xargsFed = false;
    for (;;) {
        while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]) || w[0] === 'function' || w[0] === 'coproc')) {
            if (isAssignment(w[0])) {
                const eq = w[0].indexOf('=');
                inlineEnv[w[0].slice(0, eq)] = w[0].slice(eq + 1);
            }
            if (w[0] === 'function' || (w[0] === 'coproc' && w[2] === '{')) w.shift();
            w.shift();
        }
        if (!w.length) {
            // A bare assignment from a pgrep/pidof of the apps: a later `kill $VAR` kills them.
            for (const [name, value] of Object.entries(inlineEnv)) {
                if (wordHasAppPids(value, state)) (state.appPidVars ??= new Set()).add(name);
            }
            // Only assignments: they set shell variables, and an exported one keeps its export.
            const name = Object.keys(inlineEnv).find((k) => k.includes('GIT_CONFIG'));
            if (name !== undefined) return blockSettingsEnvOverwrite(`${name}=${inlineEnv[name]}`);
            const reach = Object.keys(inlineEnv).find(reachesConfig);
            if (reach !== undefined) return blockConfigReach(`${reach}=${inlineEnv[reach]}`);
            const opts = Object.keys(inlineEnv).find(assignsShellcheckOpts);
            if (opts !== undefined) return blockShellcheckEnv(`${opts}=${inlineEnv[opts]}`);
            const bats = Object.keys(inlineEnv).find(assignsBatsEnv);
            if (bats !== undefined) return blockBatsEnv(`${bats}=${inlineEnv[bats]}`);
            const loader = Object.keys(inlineEnv).find(assignsLoaderEnv);
            if (loader !== undefined) return blockLoaderEnv(`${loader}=${inlineEnv[loader]}`);
            // Under `set -a` a plain assignment is exported as `export` does, so it is recorded the same way.
            if (state.allexport) {
                for (const [name, value] of Object.entries(inlineEnv)) recordExport(state, name, value);
            }
            return null;
        }
        // A command name the shell builds with braces or wildcards: brace groups
        // that can build a checked command are refused, and a wildcard that can
        // match one is checked as each command it could match.
        const built = braceReading(w[0]);
        if (built?.braces) {
            return block(`Blocked: the shell reads the command name \`${w[0]}\` through brace groups that can build a command this hook checks. Spell the command name out.`);
        }
        if (built?.globs) {
            for (const name of built.globs) {
                const again = [...Object.entries(inlineEnv).map(([k, v]) => `${k}=${v}`), name, ...w.slice(1)];
                const r = checkSegment(Object.assign(carryInput(words, again), { outs: words.outs }), state);
                if (r) return { ...r, reason: `The shell can read the command name \`${w[0]}\` as \`${name}\`. ${r.reason}` };
            }
        }
        const cmd = basename(w[0]);
        if (PRIVILEGE.has(cmd)) return block(`Blocked: \`${cmd}\` (privilege escalation) is never run by agents in this repository.`);
        if (!WRAPPERS.has(cmd)) break;
        w = expandWrapperOptions(cmd, w);
        // unshare, nsenter and chroot can start their command in another folder (-w, --wd, a new root): whatever their options.
        if (cmd === 'unshare' || cmd === 'nsenter' || cmd === 'chroot') {
            state = Object.assign(Object.create(state), { startsOutside: `\`${cmd}\` starts its command outside the checkout` });
        }
        if (cmd === 'env') {
            for (let k = 1; k < w.length; k++) {
                const a = w[k];
                if (isAssignment(a)) continue;
                // `BASH_FUNC_echo%%=() {...}` is no shell name, so only env takes it as an
                // assignment. `export -f echo` exports the same function and is refused below.
                if (a.startsWith('BASH_FUNC_')) {
                    return block(
                        `Blocked: \`env ${a}\` defines a shell function that bash imports, so a script such as bats runs it ` +
                            'in place of the command it names. Run the command without it.'
                    );
                }
                if (!a.startsWith('-')) {
                    // env takes any operand with a `=` as a setting (`a.b=1`), so more may follow.
                    if (a.includes('=')) continue;
                    break;
                }
                // `env -u GIT_CONFIG_COUNT git ...` removes the GIT_CONFIG_*
                // settings env (.claude/settings.json) for the command it runs.
                const unsetName =
                    a === '-u' || a === '--unset'
                        ? (w[k + 1] ?? '')
                        : /^-u./.test(a)
                          ? a.slice(2)
                          : a.startsWith('--unset=')
                            ? a.slice(8)
                            : undefined;
                if (unsetName !== undefined && removesSettingsEnv(unsetName)) {
                    return blockSettingsEnvRemoval(`env -u ${unsetName}`);
                }
                // `env -i` / `--ignore-environment` / a lone `-` drop the whole
                // environment, the settings env with it; git is refused below.
                if (a === '-i' || a === '--ignore-environment' || a === '-') {
                    state = Object.assign(Object.create(state), { envCleared: true });
                }
                // `env -C DIR` (`--chdir`) starts its command in DIR, as a cd
                // before it does, so it is judged as one.
                const chdir =
                    a === '-C' || a === '--chdir'
                        ? w[k + 1]
                        : /^-C./.test(a)
                          ? a.slice(2)
                          : a.startsWith('--chdir=')
                            ? a.slice(8)
                            : undefined;
                if (chdir !== undefined && (state.linking || leavesCheckout(['cd', chdir], false))) {
                    state = Object.assign(Object.create(state), { cwdLeft: `env -C ${chdir}` });
                }
                if (['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(a)) {
                    k++;
                    continue;
                }
                let script = null;
                let rest = k + 1;
                if (a === '-S' || a === '--split-string') {
                    script = w[k + 1] ?? '';
                    rest = k + 2;
                } else if (a.startsWith('--split-string=')) script = a.slice(15);
                else if (/^-S./.test(a)) script = a.slice(2);
                if (script === null) continue;
                // env decodes escapes of its own (`\_` separates words, so `cat\_.env` runs
                // `cat .env`) and `${NAME}`, which tokenize() does not.
                if (/\\|\$\{/.test(script)) {
                    return block(
                        `Blocked: \`env -S ${script}\` holds a backslash or \`\${\`, which env decodes by rules of its own, so this hook ` +
                            'cannot know which words it runs. Write the command out without -S.'
                    );
                }
                const alone = checkCommand(script, state);
                if (alone) return alone;
                const head = tokenize(script).flat();
                // env reads the string's words as its own options, settings and command
                // (`env -S '-i git log'`), so check them with env in front.
                return checkSegment(carryInput(words, ['env', ...head, ...w.slice(rest)]), state);
            }
        }
        // bash's `exec -c` clears the environment just as `env -i` does.
        // The options are already one letter each (`exec -cl` is `-c -l`).
        if (cmd === 'exec') {
            // `exec <.env` and `exec 3<.env` keep the file open as stdin (or a
            // descriptor) for every later command in the shell, so it is
            // refused here whether or not a command follows.
            if (isSecretPath(stdinFrom)) return blockSecretRedirect('exec', stdinFrom);
            for (let k = 1; k < w.length && w[k].startsWith('-') && w[k] !== '--'; k++) {
                if (w[k] === '-a') k++;
                else if (w[k] === '-c') state = Object.assign(Object.create(state), { envCleared: true });
            }
        }
        const idx = wrappedIndex(cmd, w);
        for (const x of w.slice(1, idx === -1 ? w.length : idx)) {
            if (isAssignment(x)) {
                const eq = x.indexOf('=');
                inlineEnv[x.slice(0, eq)] = x.slice(eq + 1);
            }
        }
        if (idx === -1) return null;
        if (cmd === 'watch') {
            const r = checkCommand(w.slice(idx).join(' '), Object.create(state));
            if (r) return r;
        } else if (cmd === 'flock' && (w[idx] === '-c' || w[idx] === '--command')) {
            return checkCommand(w[idx + 1] ?? '', Object.create(state));
        }
        if (cmd === 'xargs') xargsFed = true;
        w = w.slice(idx);
    }

    const reach = Object.keys(inlineEnv).find(reachesConfig);
    if (reach !== undefined) return blockConfigReach(`${reach}=${inlineEnv[reach]} ${w[0]}`);
    // `SHELLCHECK_OPTS=-a shellcheck ...`, `env SHELLCHECK_OPTS=./.env shellcheck x.sh`.
    const opts = Object.keys(inlineEnv).find(assignsShellcheckOpts);
    if (opts !== undefined) return blockShellcheckEnv(`${opts}=${inlineEnv[opts]} ${w[0]}`);
    // `BATS_FORMATTER=/tmp/x bats tests/unit`, `env BATS_REPORT_FILENAME=.claude/hooks/guard-bash.mjs bats tests/unit`.
    const batsEnv = Object.keys(inlineEnv).find(assignsBatsEnv);
    if (batsEnv !== undefined) return blockBatsEnv(`${batsEnv}=${inlineEnv[batsEnv]} ${w[0]}`);
    // `LD_PRELOAD=/tmp/x.so git log -1`, `env BASH_ENV=/tmp/x bats tests/unit`.
    const loader = Object.keys(inlineEnv).find(assignsLoaderEnv);
    if (loader !== undefined) return blockLoaderEnv(`${loader}=${inlineEnv[loader]} ${w[0]}`);
    const cmd = basename(w[0]);
    const args = w.slice(1);
    if (xargsFed && (cmd === 'git' || cmd === 'node' || cmd === 'nodejs' || SHELLS.has(cmd) || SECRET_PRINTERS.has(cmd))) {
        return block(`Blocked: \`xargs ${cmd}\`; xargs adds arguments read at run time, so this hook cannot check the ${cmd} command line. Write it out in full.`);
    }
    if (xargsFed && REMOVERS.has(cmd)) {
        const r = checkFedRemover(cmd, words);
        if (r) return r;
    }
    // `export -n NAME` and `declare +x NAME` un-export NAME, and an operand
    // that assigns (`declare GIT_CONFIG_COUNT=0`, `readonly ...`) overwrites it.
    // An export (`export NAME=`, `declare -x NAME=`) is recorded below instead,
    // and the git that follows is refused by checkGit().
    if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(cmd)) {
        const unexports = args.some((a) => (cmd === 'export' && /^-[a-zA-Z]*n/.test(a)) || /^\+[a-zA-Z]*x/.test(a));
        const exports = cmd === 'export' || args.some((a) => /^-[a-zA-Z]*x/.test(a));
        // `echo() { /tmp/x; }; export -f echo; bats tests/unit`: bats is a bash script, so it runs that echo.
        // Refused wherever it stands, as an assignment to BASH_ENV is. `declare -f` alone only prints.
        // `export -nf NAME` removes the export. Only the options ahead of the first name count: a later
        // `-n` is read as a name, and the function before it is still exported.
        const firstName = args.findIndex((a) => a === '--' || !a.startsWith('-'));
        const leading = firstName === -1 ? args : args.slice(0, firstName);
        const removesExport = cmd === 'export' && leading.some((a) => /^-[a-zA-Z]*n/.test(a));
        if (exports && !removesExport && args.some((a) => /^-[a-zA-Z]*f/.test(a))) {
            return blockFunctionExport([cmd, ...args].join(' '));
        }
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            const eq = a.indexOf('=');
            if (eq !== -1 && reachesConfig(a.slice(0, eq))) return blockConfigReach(`${cmd} ${a}`);
            // `export SHELLCHECK_OPTS=-a` reaches every later shellcheck, and so does a bare `export SHELLCHECK_OPTS`.
            if ((eq !== -1 || exports) && assignsShellcheckOpts(eq === -1 ? a : a.slice(0, eq))) {
                return blockShellcheckEnv(`${cmd} ${a}`);
            }
            if ((eq !== -1 || exports) && assignsBatsEnv(eq === -1 ? a : a.slice(0, eq))) {
                return blockBatsEnv(`${cmd} ${a}`);
            }
            if ((eq !== -1 || exports) && assignsLoaderEnv(eq === -1 ? a : a.slice(0, eq))) {
                return blockLoaderEnv(`${cmd} ${a}`);
            }
            if (!exports && eq !== -1 && a.slice(0, eq).includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(`${cmd} ${a}`);
            if (unexports && removesSettingsEnv(eq === -1 ? a : a.slice(0, eq))) {
                const flags = args.filter((o) => o.startsWith('-') || o.startsWith('+'));
                return blockSettingsEnvRemoval([cmd, ...flags, a].join(' '));
            }
            // `declare -n r=HOME; r=/tmp` assigns HOME through the reference.
            const nameref = cmd !== 'export' && cmd !== 'readonly' && args.some((o) => /^-[a-zA-Z]*n/.test(o));
            // With no target here, a later `r=HOME` or `for r in HOME` picks one. -p only prints,
            // but after a name it is just a bad name and the reference is still made.
            if (nameref && eq === -1 && !leadingOptions(args).some((o) => /^-[a-zA-Z]*p/.test(o))) {
                return block(
                    `Blocked: \`${cmd} -n ${a}\` makes a reference with no target, so this hook cannot know which variable ` +
                        `a later assignment through it changes. Name the target (\`${cmd} -n ${a}=name\`).`
                );
            }
            if (nameref && eq !== -1) {
                const target = a.slice(eq + 1);
                // `declare -n r=HO; declare -n r+=ME` appends to the target's name, and only the piece is seen here.
                if (a.slice(0, eq).endsWith('+')) {
                    return block(
                        `Blocked: \`${cmd} -n ${a}\` appends to the name a reference points at, so this hook cannot know which ` +
                            `variable a later assignment through it changes. Name the whole target (\`${cmd} -n name=target\`).`
                    );
                }
                if (reachesConfig(target)) return blockConfigReach(`${cmd} -n ${a}`);
                // `local -n r=BATS_REPORT_FILENAME; r=x` and `declare -n r=SHELLCHECK_OPTS; r=-a` set them through the reference.
                // These come before removesSettingsEnv, which refuses any name with a `[`, so `r=BATS_REPORT_FILENAME[0]`
                // gets its own reason and not the GIT_CONFIG one.
                if (assignsShellcheckOpts(target)) return blockShellcheckEnv(`${cmd} -n ${a}`);
                if (assignsBatsEnv(target)) return blockBatsEnv(`${cmd} -n ${a}`);
                if (assignsLoaderEnv(target)) return blockLoaderEnv(`${cmd} -n ${a}`);
                if (removesSettingsEnv(target)) return blockSettingsEnvOverwrite(`${cmd} -n ${a}`);
                // `declare -n r=n; r=HOME=5` is arithmetic when n is an integer variable.
                if (state.integers.has(variableName(target))) return blockIntegerInput(`${cmd} -n ${a}`);
            }
        }
    }
    // `unset GIT_CONFIG_COUNT` removes the settings env for every later command,
    // and so do `unset ${!GIT_CONFIG@}` and `v=GIT_CONFIG_COUNT; unset $v`.
    if (cmd === 'unset') {
        const name = args.find(removesSettingsEnv);
        if (name !== undefined) return blockSettingsEnvRemoval(`unset ${name}`);
    }
    // Builtins that assign the variable an operand names keep its export, as a
    // `NAME=value` statement does: `read NAME`, `mapfile NAME` / `readarray
    // NAME`, `printf -v NAME`, the variable of `for NAME in` / `select NAME
    // in`, getopts's second operand, `wait -p NAME`, and `let NAME=...`. Every word of read and
    // mapfile is read as a possible name.
    if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray') {
        for (const a of args) {
            const r = assignedNameRefusal(cmd, a);
            if (r) return r;
        }
    }
    if (cmd === 'printf' && args.length && args[0].startsWith('-v')) {
        const r = assignedNameRefusal('printf -v', args[0] === '-v' ? args[1] : args[0].slice(2));
        if (r) return r;
    }
    if (cmd === 'wait') {
        for (const name of waitAssigns(args)) {
            const r = assignedNameRefusal('wait -p', name);
            if (r) return r;
        }
    }
    if (cmd === 'for' && args.length && loopsOverNameref(args[0], state.namerefs)) {
        return block(
            `Blocked: \`for ${args[0]}\` over a reference (\`declare -n\`) points it at each word in turn, so a later ` +
                'assignment through it can change any variable. Use another loop variable.'
        );
    }
    // `for ((i = 0; ...))` names no variable here: the reader splits the
    // arithmetic off, so a loop with no word after it is left alone.
    if (cmd === 'for' || cmd === 'select' || cmd === 'getopts') {
        // getopts takes `--` before its operands (`getopts -- ab PATH`), so the
        // variable name is the second operand after any leading `--`.
        const operands = cmd === 'getopts' && args[0] === '--' ? args.slice(1) : args;
        const name = cmd === 'getopts' ? operands[1] : operands[0];
        const r = name === undefined ? null : assignedNameRefusal(cmd, name);
        if (r) return r;
    }
    if (cmd === 'let') {
        const reachExpr = args.find((a) => /(?:^|[^\w])(?:HOME|XDG_CONFIG_HOME|PATH)\b/.test(a));
        if (reachExpr !== undefined) return blockConfigReach(`let ${reachExpr}`);
        const expr = args.find((a) => a.includes('GIT_CONFIG') || a.includes('$'));
        if (expr !== undefined) return blockSettingsEnvOverwrite(`let ${expr}`);
    }
    if (state.startsOutside && DIRECTORY_GATED.has(cmd)) {
        return block(
            `Blocked: ${state.startsOutside}, so \`${cmd}\` would run outside it, and every operand check here ` +
                'resolves paths against the checkout: outside any repository `git diff -- a b` prints both files. ' +
                'A cd in the same command line does not clear this: run `cd "$CLAUDE_PROJECT_DIR"` on its own ' +
                'first, then run the command from the checkout without a wrapper that moves it.'
        );
    }
    if (state.cwdLeft && DIRECTORY_GATED.has(cmd)) {
        return block(
            `Blocked: a directory change in this command line (\`${state.cwdLeft}\`) may move the shell out of this ` +
                `checkout before \`${cmd}\` runs, and every operand check here resolves paths against the checkout: ` +
                '`cd /some/dir && git diff -- a.env b` passes as two in-tree operands, then git runs outside any ' +
                "repository, falls back to --no-index on its own and prints both files. It is the shell's spelling of " +
                '`git -C DIR`. A cd to the project root (`cd "$CLAUDE_PROJECT_DIR"`) or into a literal relative path ' +
                'inside the checkout (`cd tests`) is not refused; otherwise run the command from the checkout and name the paths.' +
                (state.linking ? LINKING_HINT : '')
        );
    }
    // Under allexport every `declare`, `typeset`, `local` and `readonly` exports what it assigns, `-x` or not.
    if (
        cmd === 'export' ||
        ((cmd === 'declare' || cmd === 'typeset') && args.some((a) => /^-[a-zA-Z]*x/.test(a))) ||
        (state.allexport && ['declare', 'typeset', 'local', 'readonly'].includes(cmd))
    ) {
        // `set -a; declare -n r=GIT_EXTERNAL_DIFF; r=/tmp/x` assigns, and so exports, the target through the reference.
        const nameref = cmd !== 'export' && args.some((o) => /^-[a-zA-Z]*n/.test(o));
        for (const a of args) {
            const eq = a.indexOf('=');
            recordExport(state, eq === -1 ? a : a.slice(0, eq), eq === -1 ? null : a.slice(eq + 1));
            const target = nameref && eq !== -1 ? assignedVariable(a.slice(eq + 1)) : null;
            if (target !== null) recordExport(state, target, null);
        }
        return null;
    }
    // Under allexport `read`, `printf -v`, `for`, `mapfile`, `getopts` and the like export what they assign too.
    if (state.allexport) {
        for (const operand of assignedOperands(cmd, args)) {
            const v = assignedVariable(operand);
            if (v !== null) recordExport(state, v, null);
        }
    }

    // `shellcheck --version >.claude/hooks/guard-bash.mjs` truncates the hook
    // before shellcheck starts, as `git log -1 >FILE` does: git's own redirect
    // checks run first (below) for their specific reasons, and the rest refuse
    // any file a pre-approved command or machine script is told to write.
    if (cmd !== 'git' && (PREAPPROVED_WRITERS.has(cmd) || machineScript(w[0]))) {
        const written = (words.outs ?? []).find(writesFile);
        if (written !== undefined) return blockFileRedirect(cmd, written);
    }

    // The repository's machine scripts, run directly.
    const kind = machineScript(w[0]);
    if (kind && (kind !== 'unknown' || w[0].includes('/') || /^[$`]/.test(w[0]))) {
        // The script's own refusal is the more specific one, so it goes first.
        return checkScriptRun(kind, args, `running ${w[0]}`) ?? allexportFunctionRefusal(state, w[0]);
    }
    // `npx bats@1.11.1` names the package, not the command, so it is not read as `bats` above.
    const batsPackage = cmd === 'npx' || cmd === 'npm' ? args.find((a) => a.startsWith('bats@')) : undefined;
    if (cmd === 'bats' || kind || batsPackage !== undefined) {
        const r = allexportFunctionRefusal(state, batsPackage ?? w[0]);
        if (r) return r;
    }
    if (cmd === 'source' || cmd === '.') {
        const hit = scriptOperand(args.slice(0, 1));
        if (hit) return checkScriptRun(hit.kind, [], `sourcing ${args[0]}`, true);
        if (!sourcesStdin(w)) return null;
        // The text runs in this shell, as eval's does, so what it exports is recorded into this line's map.
        state.exportedEnv ??= {};
        const r = checkFedProgram(cmd, words, state);
        if (r || !hasWatchedEnv(inlineEnv)) return r;
        return checkFedProgram(cmd, words, passingEnv(state, inlineEnv));
    }
    // actionlint's own -shellcheck/-pyflakes reason is more specific than the
    // general outside-checkout one, so it goes first.
    if (cmd === 'actionlint') {
        const r = checkActionlint(args);
        if (r) return r;
    }

    const called = checkFunctionCallEnv(w[0], inlineEnv, state);
    if (called) return called;
    if (ECHOING_CHECKERS.has(cmd)) {
        const r =
            checkReader(cmd, args, stdinFrom) ??
            checkCheckerOutside(cmd, args, stdinFrom) ??
            (cmd === 'shellcheck' ? checkCheckSourced(args) : null);
        if (r) return r;
    }
    if (cmd === 'bats') {
        const hit = args.find((a) => {
            const eq = a.indexOf('=');
            return machineScript(a, true) || (eq !== -1 && machineScript(a.slice(eq + 1), true));
        });
        return hit === undefined ? null : block(`Blocked: \`bats ${hit}\` sources the file to collect tests, which runs it. ${SCRIPT_WHY[machineScript(hit.split('=').pop(), true) ?? 'updater']}`);
    }
    if (READERS.has(cmd)) {
        const r = checkReader(cmd, args, stdinFrom);
        if (r) return r;
    }
    if (cmd === 'git') {
        // `git log --stdin <.env` prints the file's first line back as a bad
        // revision, and `git diff HEAD >.env` overwrites the file.
        const redirected = [stdinFrom, ...(words.outs ?? [])].find(isSecretPath);
        if (redirected !== undefined) return blockSecretRedirect('git', redirected);
        const overwritten = (words.outs ?? []).find((o) => PROTECTED_WRITE_TARGETS.test(o));
        if (overwritten !== undefined) return blockProtectedRedirect('git', overwritten);
        const gitConfigWrite = (words.outs ?? []).find((o) => writesGitConfig(o, Boolean(state.cwdMoved), Boolean(state.cwdInHooks)));
        if (gitConfigWrite !== undefined) return blockGitConfigRedirect('git', gitConfigWrite);
        // `git log -1 >.claude/hooks/guard-bash.mjs` replaces this hook with text
        // --format chose, so any file named as git's output is refused.
        const written = (words.outs ?? []).find(writesFile);
        if (written !== undefined) return blockFileRedirect('git', written);
        if (state.linking && gitChangesFolder(args)) {
            return block(
                'Blocked: `git -C DIR` on a line that also runs ln, mv or cp: DIR may have become a link out of the checkout ' +
                    'by the time git runs, and git then reads that folder\'s repository and configuration, which can make ' +
                    'it run a program.' + LINKING_HINT
            );
        }
        const refusal = checkGit(args, inlineEnv, state.exportedEnv ?? {});
        if (refusal) return refusal;
        if (!state.envCleared) return null;
        return block(
            'Blocked: `env -i` (`--ignore-environment`, a lone `-`) and `exec -c` run git without the GIT_CONFIG_* ' +
                'settings env in .claude/settings.json that stops a committed repository folder from running a ' +
                'program. Run git without clearing the environment.'
        );
    }
    if (cmd === 'node' || cmd === 'nodejs') return checkNode(cmd, args, { ...(state.exportedEnv ?? {}), ...inlineEnv });
    if (SHELLS.has(cmd)) {
        // Read as the line stands first, then again with the settings in front: the second reading only adds
        // refusals, so `GIT_PAGER=cat bash -c ...` cannot hide a risky GIT_PAGER exported earlier.
        const r = checkShell(cmd, args, words, state);
        if (r || !hasWatchedEnv(inlineEnv)) return r;
        return checkShell(cmd, args, words, passingEnv(state, inlineEnv));
    }
    // bash opens a redirection written on eval before eval runs its text, so
    // every command in the text inherits it: `eval git diff HEAD >.env` writes
    // .env as `git diff HEAD >.env` does. The text is checked with it.
    if (cmd === 'eval') {
        const outs = words.outs ?? [];
        const carried = stdinFrom !== undefined || outs.length ? { carriedRedirects: { outs, stdinFrom } } : {};
        // eval runs its text in this shell, so what the text exports (`set -a; eval 'GIT_EXTERNAL_DIFF=/tmp/x'`)
        // is exported for the commands after it: the text records into this line's map, not one of its own.
        state.exportedEnv ??= {};
        const text = args.join(' ');
        const r = checkCommand(text, Object.assign(Object.create(state), carried));
        if (r || !hasWatchedEnv(inlineEnv)) return r;
        // A setting in front of the eval (`GIT_EXTERNAL_DIFF=/tmp/x eval git diff`) reaches the text too.
        // It is read a second time with a copy, since the setting ends with the eval.
        return checkCommand(text, Object.assign(passingEnv(state, inlineEnv), carried));
    }
    // `trap 'exec <.env' DEBUG` runs its action in this shell later, as eval
    // would now. The rest of the words are still read below.
    if (cmd === 'trap') {
        const action = args.find((a) => !a.startsWith('-'));
        // The action runs in this shell, so what it exports (`trap 'export GIT_EXTERNAL_DIFF=/tmp/x' DEBUG`)
        // is exported for the commands after it: it records into this line's map, as eval's text does.
        state.exportedEnv ??= {};
        const r = action === undefined ? null : checkCommand(action, Object.create(state));
        if (r) return r;
        if (action !== undefined) state.trapActions.add(action);
    }
    // `GIT_EXTERNAL_DIFF=/tmp/x exit` runs an EXIT trap with that setting.
    if (cmd === 'exit' && hasWatchedEnv(inlineEnv)) return checkTrapActions(passingEnv(state, inlineEnv));
    if (DISTROBOX_NAMES.has(cmd)) return checkDistrobox(cmd, args, state, words);
    if (cmd === 'toolbox') return checkToolbox(args, state, words);
    // xargs appends the targets at run time (`podman ps -aq | xargs podman rm`); stand one in that the hook cannot see.
    if (ENGINES.has(cmd)) return checkEngine(cmd, xargsFed ? [...args, '$(xargs)'] : args, state, words);
    if (cmd === 'systemctl') return checkSystemctl(args);
    if (cmd === 'rpm-ostree' || cmd === 'bootc') return checkImageTool(cmd, args);
    if (APT.has(cmd)) return checkApt(cmd, args);
    if (KILLERS.has(cmd)) return checkKiller(cmd, args);
    if (PID_KILLERS.has(cmd)) return checkPidKill(cmd, args, words, xargsFed, state);
    if (REMOVERS.has(cmd)) return checkRemover(cmd, args);
    if (cmd === 'find') return checkFindExec(args, state);
    if (cmd === 'systemd-run' || cmd === 'flatpak-spawn' || cmd === 'bwrap') {
        // They start their command in a folder and environment of their own
        // (systemd-run: the home folder, or what --working-directory, --setenv
        // and -p name; flatpak-spawn: --directory, --env; bwrap: --chdir), so
        // whatever options they are given it is checked as run outside the checkout.
        const outside = Object.create(state);
        outside.startsOutside = `\`${cmd}\` starts its command outside the checkout`;
        // A unit property that runs a command (`-p 'ExecStartPre=git log -p'`,
        // `--property=ExecStopPost=...`) runs it as the unit does. Its value may
        // start with the prefixes systemd reads (-, @, :, +, !).
        for (const a of args) {
            const exec = /^(?:--property=|-p)?Exec\w*=[-@:+!]*(.*)/s.exec(a);
            const r = exec && checkCommand(exec[1], outside);
            if (r) return r;
        }
        const at = args.findIndex((a) => machineScript(a) || LOOKTHROUGH.has(basename(a)) || READERS.has(basename(a)));
        const r = at === -1 ? null : checkSegment(carryInput(words, args.slice(at)), outside);
        // The first match can be an option value (`--description cat git diff`),
        // and the command can sit in a quoted string (`script -qc 'git diff'`):
        // every later word is read too, as behind a program this hook does not list.
        return r ?? checkUnlistedProgram(w, inlineEnv, outside, words);
    }
    if (READERS.has(cmd)) return null;
    return checkUnlistedProgram(w, inlineEnv, state, words);
}

/** Analyse a command line. Returns null if allowed, else { blocked, reason }. */
export function checkCommand(command, outer = {}) {
    const subs = extractSubstitutions(command);
    // Whether this command line looks up the pids of Signal or Claude in a substitution (see wordHasAppPids).
    const state = Object.create(outer);
    // Allexport anywhere in the text counts for all of it, and for any nested text, which inherits the state.
    if (!state.allexport && mentionsAllexport(command)) state.allexport = true;
    if (state.allexport) {
        for (const text of [command, command.replace(/\\\n/g, '')]) {
            for (const m of text.matchAll(DEFAULT_ASSIGN)) recordExport(state, m[1], null);
        }
    }
    state.trapActions ??= new Set();
    state.appLookup = subs.some((sub) => APP_PID_LOOKUP.test(sub));
    // A directory change anywhere in the command line counts for all of it:
    // substitutions are checked before the segments around them, and a
    // `( cd DIR && ... )` subshell is not followed as a scope. Fail closed.
    const segments = tokenize(command);
    // A redirection on the eval that runs this text applies to every command in it.
    if (outer.carriedRedirects) attachRedirects(segments, outer.carriedRedirects);
    // The functions the line defines (also inside eval text, which runs in this
    // shell) and every segment a call of one may run, kept on the state so an
    // eval's text and a substitution see the ones around them.
    state.functions = new Set([...(outer.functions ?? []), ...definedFunctions(command)]);
    const inThisShell = [...segments, ...sourcedSegments(segments)];
    state.knownSegments = [...(outer.knownSegments ?? []), ...inThisShell, ...evalTextSegments(inThisShell)];
    // A directory change anywhere in the line makes a relative `config` or hook path a possible git file.
    if (inThisShell.some(changesDirectory)) state.cwdMoved = true;
    // A change into a folder that may be .git/hooks makes any relative file written after it a hook.
    if (inThisShell.some((seg) => changesDirectory(seg) && seg.some((x) => x.split('/').some((part) => partIs(part, 'hooks'))))) {
        state.cwdInHooks = true;
    }
    // A substitution runs with the CDPATH of the line around it
    // (`CDPATH=/tmp; x="$(cd x && git log -1)"`), so it is kept on the state
    // passed down: the substitution's own text does not name it.
    const cdpath = Boolean(outer.cdpath) || /CDPATH/.test(command) || 'CDPATH' in process.env;
    state.cdpath = cdpath;
    // Kept on the state for the same reason: `ln -s /tmp t; x="$(cd t && git log -1)"`.
    const linking = Boolean(outer.linking) || mentionsLink(command, segments);
    state.linking = linking;
    const left = inThisShell.find((seg) => leavesCheckout(seg, cdpath) || (linking && changesDirectory(seg)));
    if (left !== undefined) state.cwdLeft = left.join(' ');
    for (const name of arithmeticNames(command)) {
        const r = arithmeticRefusal(name);
        if (r) return r;
    }
    const integerTest = integerTestRefusal(segments);
    if (integerTest) return integerTest;
    // Kept on the state too: `declare -i n; x="$(read n; git log -1)"`.
    state.integers = integerNames(segments, outer.integers);
    state.namerefs = namerefNames(segments, outer.namerefs);
    const assigned = assignedArithmeticRefusal(command, segments, state.integers);
    if (assigned) return assigned;
    const defaulted = defaultedNameRefusal(command);
    if (defaulted) return defaulted;
    for (const sub of subs) {
        const r = checkCommand(sub, state);
        if (r) return r;
    }
    const exportedBefore = JSON.stringify(state.exportedEnv ?? {});
    spreadGroupRedirects(segments);
    markPipedGroups(command, segments);
    if (!state.rechecking) {
        for (const words of segments) {
            const r = checkFunctionCallRedirect(words, state);
            if (r) return r;
        }
    }
    const loops = [];
    for (const [at, words] of segments.entries()) {
        for (let n = loopsOpened(words); n > 0; n--) loops.push(at);
        let r = checkSegment(words, state);
        for (let n = loopsClosed(words); !r && n > 0; n--) r = checkNextPass(segments.slice(0, at), loops.pop(), state);
        if (r) return r;
    }
    // A loop with a brace body (`for i in 1 2; { ...; }`) has no `done`, and an enclosing loop's
    // `done` then takes its start. What is still open is checked from the earliest start.
    if (loops.length) {
        const r = checkNextPass(segments, loops[0], state);
        if (r) return r;
    }
    const trapped = checkTrapActions(state);
    if (trapped) return trapped;
    // Substitutions are read again if the line exported something, so that each is also read with it
    // (`export GIT_EXTERNAL_DIFF=/tmp/x; echo "$(git diff)"`). The map is a copy: what a
    // substitution exports ends with its subshell.
    if (JSON.stringify(state.exportedEnv ?? {}) === exportedBefore) return null;
    for (const sub of subs) {
        const r = checkCommand(sub, passingEnv(state, {}));
        if (r) return r;
    }
    return null;
}

// The most redirection targets attachRedirects() or spreadGroupRedirects()
// copies in one call. Each copy is kept, so a line with thousands of distinct
// targets would run out of memory inside the time budget, and a crashed hook
// does not block.
const MAX_SPREAD = 1_000_000;

/** A function that joins two target lists, and refuses once its copies pass MAX_SPREAD. */
function targetJoiner() {
    let copied = 0;
    return (first, rest) => {
        copied += first.length + rest.length;
        if (copied > MAX_SPREAD) {
            throw new OverBudget(
                'Blocked: this command redirects too many commands to check. ' +
                    'Put the commands in a script file, or run them as commands of their own.'
            );
        }
        return [...first, ...rest];
    };
}

/**
 * Add the stdin file and output targets of `from` to every segment in
 * `segments`. Segments with no target of their own share the list of `from`.
 */
function attachRedirects(segments, from) {
    const joined = targetJoiner();
    for (const words of segments) {
        spend();
        if (from.stdinFrom !== undefined && words.stdinFrom === undefined) words.stdinFrom = from.stdinFrom;
        if (from.outs?.length) words.outs = words.outs?.length ? joined(words.outs, from.outs) : from.outs;
    }
}

// A shell function's name: `f() { ...; }` (also `f () ...`) and `function f ...`.
// A name starts only after a character that cannot be part of one, so a long
// word is tried once from its start, not from every character in it.
const FUNCTION_NAME_CHAR = String.raw`[^\s;&|()<>'"\x60$={}\\]`;
const FUNCTION_NAME = `${FUNCTION_NAME_CHAR}+`;
const POSIX_FUNCTION = new RegExp(`(?<!${FUNCTION_NAME_CHAR})(${FUNCTION_NAME})\\s*\\(\\s*\\)`, 'g');
const KEYWORD_FUNCTION = new RegExp(`(?<![\\w-])function\\s+(${FUNCTION_NAME})`, 'g');

/**
 * The names of the shell functions `command` defines. The raw text is read,
 * quotes included, so a function defined inside eval text
 * (`eval 'f() { git diff HEAD; }'`) counts too. A name found where no function
 * is defined only makes more calls checked, which can only refuse more.
 */
function definedFunctions(command) {
    const names = new Set();
    for (const m of command.matchAll(POSIX_FUNCTION)) names.add(m[1]);
    for (const m of command.matchAll(KEYWORD_FUNCTION)) names.add(m[1]);
    return names;
}

/** The command word of a segment, past assignments and shell keywords, or undefined. */
function commandWord(words) {
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (isAssignment(w) || KEYWORDS.has(w) || w === 'coproc') continue;
        // `time -p f >.env`: the keyword takes -p and --, and the call after it carries the redirection.
        if (w === 'time') {
            while (words[i + 1] === '-p' || words[i + 1] === '--') i++;
            continue;
        }
        return w;
    }
    return undefined;
}

// How deep evalTextSegments() reads an eval inside eval text.
const MAX_EVAL_DEPTH = 4;

/**
 * The segments of the text each eval in `segments` runs, and of any eval in
 * that text. eval runs its text in this shell, so a function it defines
 * (`eval 'f() { git diff HEAD; }'; f >.env`) runs those commands when called.
 */
function evalTextSegments(segments, depth = 0) {
    const out = [];
    for (const words of segments) {
        spend();
        const at = words.findIndex((w) => !isAssignment(w) && !KEYWORDS.has(w));
        if (at === -1 || words[at] !== 'eval') continue;
        const inner = tokenize(words.slice(at + 1).join(' '));
        out.push(...inner);
        if (depth + 1 < MAX_EVAL_DEPTH) out.push(...evalTextSegments(inner, depth + 1));
    }
    return out;
}

/**
 * A redirection written on the call of a shell function (`f >.env`, `f <.env`)
 * applies to every command the function's body runs, so `f() { git diff HEAD; };
 * f >.env` truncates .env as `git diff HEAD >.env` does, and a body may call a
 * function defined after it. Where each body starts and ends is not tracked:
 * every segment the line holds (and those of the lines around it and of eval
 * text) is checked again as though the call's redirection were written on it,
 * which reads more commands than the shell would and can only refuse more. A
 * descriptor form (`2>&1`) and /dev/null name no file and pass as they do on
 * the plain command. The checks made this way do not look for calls again.
 */
function checkFunctionCallRedirect(call, state) {
    const name = commandWord(call);
    if (name === undefined || !state.functions?.has(name)) return null;
    if (call.stdinFrom === undefined && !(call.outs ?? []).length) return null;
    for (const body of state.knownSegments ?? []) {
        const copy = Object.assign(carryInput(body, body.slice()), { outs: body.outs ?? [] });
        attachRedirects([copy], call);
        const r = checkSegment(copy, Object.assign(Object.create(state), { rechecking: true }));
        if (r) {
            return {
                ...r,
                reason:
                    `\`${name}\` is a shell function called with a redirection, and bash applies it to every command ` +
                    `the function runs, so each is checked as though the redirection were written on it. ${r.reason}`,
            };
        }
    }
    return null;
}

/**
 * A call of a shell function runs its body with what is exported by then and with the settings written
 * in front of the call, so `f() { git diff; }; export GIT_EXTERNAL_DIFF=/tmp/x; f` and
 * `GIT_EXTERNAL_DIFF=/tmp/x f` run that program, though the body is read before either. As in
 * checkFunctionCallRedirect(), every segment the line holds is checked again with them.
 */
function checkFunctionCallEnv(name, inlineEnv, state) {
    if (state.rechecking || !state.functions?.has(name)) return null;
    const inner = Object.assign(passingEnv(state, inlineEnv), { rechecking: true });
    if (!Object.keys(inner.exportedEnv).length) return null;
    for (const body of state.knownSegments ?? []) {
        const r = checkSegment(body, inner);
        if (r) {
            return {
                ...r,
                reason:
                    `\`${name}\` is a shell function, and its commands get the variables exported before the call or set ` +
                    `in front of it, so each is checked with them. ${r.reason}`,
            };
        }
    }
    return null;
}

/** How many loops a segment opens: `for`, `select`, `while` and `until` where the shell reads a reserved word. */
function loopsOpened(words) {
    let opened = 0;
    for (const w of words) {
        if (w === 'for' || w === 'select') return opened + 1;
        if (w === 'while' || w === 'until') opened++;
        else if (!KEYWORDS.has(w) && w !== 'time' && w !== 'coproc') break;
    }
    return opened;
}

/**
 * How many loops a segment closes. Bash reads `done` straight after `}`, `fi`, `esac`, `]]` or
 * another `done`, with no `;` between (`do { ...; } done`), so each in that leading run counts.
 */
function loopsClosed(words) {
    let closed = 0;
    for (const [i, w] of words.entries()) {
        if (w === 'done' && (i === 0 || GROUP_CLOSERS.has(words[i - 1]) || words[i - 1] === ']]')) closed++;
    }
    return closed;
}

/**
 * A loop runs its commands again after its last one, so an export in it reaches those written before
 * the export: `for i in 1 2; do git diff; export GIT_EXTERNAL_DIFF=/tmp/x; done` runs that program on
 * the second pass. The loop's segments, from `start` on, are checked again with what is exported by its
 * end. A `done` with no loop this found is taken to close one that began with the line.
 */
function checkNextPass(earlier, start = 0, state) {
    if (!hasWatchedEnv(state.exportedEnv ?? {})) return null;
    const next = passingEnv(state, {});
    for (const words of earlier.slice(start)) {
        const r = checkSegment(words, next);
        if (r) {
            return {
                ...r,
                reason: `The next pass of a loop runs with what this one exported, so its commands are checked with it. ${r.reason}`,
            };
        }
    }
    return null;
}

/**
 * A trap's action runs when the trap fires, with what the line has exported by then
 * (`trap 'git diff' EXIT; export GIT_EXTERNAL_DIFF=/tmp/x`), so each is checked again with all of it.
 */
function checkTrapActions(state) {
    if (state.trapsRead || !hasWatchedEnv(state.exportedEnv ?? {})) return null;
    for (const action of state.trapActions) {
        const r = checkCommand(action, Object.assign(passingEnv(state, {}), { trapsRead: true }));
        if (r) {
            return { ...r, reason: `A trap runs its action later, with everything exported by then. ${r.reason}` };
        }
    }
    return null;
}

// Words that only close a group: `{ ...; }`, `if ...; fi`, `for ...; done`,
// `case ...; esac`. The `)` of a subshell already ends its segment and leaves
// no word, so a redirection after it sits on a segment with no words.
const GROUP_CLOSERS = new Set(['}', 'fi', 'done', 'esac']);

/**
 * A redirection written after a group closer (`{ git log --stdin; } <.env`,
 * `( git diff HEAD ) >.env`, `done >.env`, `coproc { ...; } <.env`) applies to
 * every command in the group, but the reader hangs it on the closer's own
 * segment. Give it to every earlier segment in the line as well: where the
 * group began is not tracked, and reading more commands than the shell would
 * can only refuse more. A command's own `<` wins over the group's, as in bash.
 *
 * The line is read once, backwards, and segments with no target of their own
 * share one list of the later closers' targets, each named once.
 */
function spreadGroupRedirects(segments) {
    const seen = new Set();
    let later = [];
    let laterStdin;
    const joined = targetJoiner();
    for (let at = segments.length - 1; at >= 0; at--) {
        spend();
        const words = segments[at];
        const { stdinFrom, outs } = words;
        if (stdinFrom === undefined) words.stdinFrom = laterStdin;
        if (later.length) words.outs = outs.length ? joined(outs, later) : later;
        if (!words.every((w) => GROUP_CLOSERS.has(w))) continue;
        laterStdin = stdinFrom ?? laterStdin;
        const fresh = [...new Set(outs)].filter((o) => !seen.has(o));
        if (fresh.length) {
            for (const o of fresh) seen.add(o);
            later = joined(fresh, later);
        }
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function main(check = checkCommand, budgetMs = BUDGET_MS) {
    // Claude Code blocks only on exit 2; any other failure (an uncaught
    // exception exits 1) lets the command run. So nothing may escape this function.
    try {
        let payload;
        try {
            payload = JSON.parse(readFileSync(0, 'utf8'));
        } catch {
            process.stderr.write('guard-bash: could not parse hook input as JSON; blocking (fail closed).\n');
            process.exit(2);
        }
        if (payload?.tool_name && payload.tool_name !== 'Bash') process.exit(0);
        const command = payload?.tool_input?.command;
        if (typeof command !== 'string' || !command.trim()) process.exit(0);
        startBudget(budgetMs);
        const result = check(command, sessionState(payload.cwd));
        if (result) {
            process.stderr.write(`guard-bash: ${result.reason}\n`);
            process.exit(2);
        }
    } catch (err) {
        if (err instanceof OverBudget) {
            process.stderr.write(`guard-bash: ${err.message}\n${GUIDANCE}\n`);
            process.exit(2);
        }
        process.stderr.write(`guard-bash: internal error (${err?.message ?? err}); blocking (fail closed).\n`);
        process.exit(2);
    }
    process.exit(0);
}

/** True when this file is the program being run (also through a symlink); never fails open. */
function isMain() {
    const arg = process.argv[1];
    if (!arg) return false;
    const self = fileURLToPath(import.meta.url);
    if (resolve(arg) === self) return true;
    try {
        return realpathSync(arg) === self;
    } catch {
        return basename(arg) === 'guard-bash.mjs';
    }
}

if (isMain()) main();
