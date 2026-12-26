// More tests for .claude/hooks/guard-bash.mjs: the ways the hook could stop
// refusing without any other test noticing. Claude Code blocks a command only
// when the hook exits 2, so a crash, an exhausted time budget or a hook that
// does not recognise it is the program being run would each let every command
// through. The refusals below them are ones no other test reaches.
//
// Run: node --test .claude/hooks/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCommand, OWNER_ENV } from '../guard-bash.mjs';

const HOOK_URL = new URL('../guard-bash.mjs', import.meta.url);
const HOOK = fileURLToPath(HOOK_URL);

// These tests may run inside an owner session; see guard-bash.test.mjs.
delete process.env[OWNER_ENV];

const payload = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });

function run(args, command) {
    return spawnSync(process.execPath, args, { input: payload(command), encoding: 'utf8', timeout: 20000 });
}

/** Run the hook's main() in its own process, with `args` (JavaScript source) as its arguments. */
function runMain(args, command) {
    const script = `import { main } from ${JSON.stringify(HOOK_URL.href)}; main(${args});`;
    return run(['--input-type=module', '-e', script], command);
}

test('hook protocol: a crash while checking blocks the command', () => {
    const r = runMain("() => { throw new Error('boom'); }", 'git status');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /internal error \(boom\); blocking \(fail closed\)/);
});

test('hook protocol: running out of time blocks the command', () => {
    const r = runMain('undefined, -1', 'git status');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /^guard-bash: Blocked: this hook could not finish checking/);
});

test('hook protocol: the hook still runs when its path goes through a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-symlink-'));
    try {
        const link = join(dir, 'guard-bash.mjs');
        symlinkSync(HOOK, link);
        const r = run([link], 'distrobox rm apps');
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /^guard-bash: Blocked: `distrobox rm`/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

const blocked = [
    ['git config --edit', /`git config --edit`/],
    ['git config --global -e', /`git config --edit`/],
    ['git push -d origin fix/x', /deletes remote refs/],
    ['git push origin -- main', /main directly/],
    // a reporter is a module node loads and runs
    ['node --test --test-reporter ./report.mjs', /--test-reporter/],
    ['node --test --test-reporter', /--test-reporter/],
    // -c takes the box name, so no command is left to run
    ['toolbox run -c apps', /interactive shell/],
    ['toolbox run git push --force', /force push/],
];

const allowed = [
    // the value of -o is not a branch
    'git push origin -o main fix/x',
    'git push origin -- fix/x',
    'node --test --test-reporter spec scripts/tests',
    'toolbox run -c apps ls',
    'toolbox run ls',
];

for (const [command, reason] of blocked) {
    test(`blocks: ${command}`, () => {
        const r = checkCommand(command);
        assert.ok(r, 'expected a refusal');
        assert.match(r.reason, reason);
    });
}

for (const command of allowed) {
    test(`allows: ${command}`, () => {
        const r = checkCommand(command);
        assert.equal(r, null, `expected allow, got: ${r?.reason}`);
    });
}
