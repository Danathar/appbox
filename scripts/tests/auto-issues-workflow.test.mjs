// A job stopped by its own `timeout-minutes` ends `cancelled`, and so does its
// run. .github/workflows/auto-issues.yml has to report that for a scheduled
// run, or a check that hangs every night opens no tracking issue. These tests
// run the step's script against a stub `gh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../../.github/workflows/auto-issues.yml', import.meta.url));
const workflow = readFileSync(path, 'utf8');
const block = /^ {8}run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(workflow);
assert.ok(block, 'auto-issues.yml has no run: block');
const script = block[1].replace(/^ {10}/gm, '');

const TITLE = 'Scheduled run failing: Nightly compliance';
const OPEN = `42\t${TITLE}\tapp/github-actions\n`;

// Answers `issue list` with the fixture; records every other call and its stdin.
const STUB = `#!/usr/bin/env bash
if [ "$2" = list ]; then
    cat "$FIXTURE"
    exit 0
fi
printf '%s\\n' "$*" >> "$CALLS"
case " $* " in
    *" --body-file - "*) cat >> "$BODY" ;;
esac
`;

// Runs the step for one completed run; returns the writes it asked `gh` for.
function track(event, conclusion, { open = '' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'auto-issues-'));
    try {
        const file = (name) => join(dir, name);
        writeFileSync(file('gh'), STUB, { mode: 0o755 });
        writeFileSync(file('open.tsv'), open);
        const run = spawnSync('bash', ['-c', script], {
            encoding: 'utf8',
            env: {
                PATH: `${dir}:${process.env.PATH}`,
                FIXTURE: file('open.tsv'),
                CALLS: file('calls'),
                BODY: file('body'),
                REPO: 'Danathar/appbox',
                DEFAULT_BRANCH: 'main',
                WORKFLOW: 'Nightly compliance',
                EVENT: event,
                HEAD_BRANCH: 'main',
                HEAD_SHA: 'abc123',
                CONCLUSION: conclusion,
                RUN_URL: 'https://github.com/Danathar/appbox/actions/runs/7',
            },
        });
        assert.equal(run.status, 0, run.stderr);
        const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
        return { calls: read('calls').split('\n').filter(Boolean), body: read('body') };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('a cancelled scheduled run opens a tracking issue', () => {
    const { calls, body } = track('schedule', 'cancelled');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('issue create '), calls[0]);
    assert.ok(calls[0].includes(TITLE), calls[0]);
    assert.match(body, /workflow was cancelled on `main` \(schedule run\)/);
    assert.match(body, /A job that runs past its time limit ends as cancelled/);
    assert.match(body, /- Conclusion: `cancelled`/);
});

test('a cancelled scheduled run comments on the open issue and does not close it', () => {
    const { calls, body } = track('schedule', 'cancelled', { open: OPEN });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('issue comment 42 '), calls[0]);
    assert.match(body, /Failed again \(`cancelled`, schedule\)/);
});

for (const event of ['push', 'workflow_dispatch', 'pull_request']) {
    test(`a cancelled ${event} run changes nothing`, () => {
        assert.deepEqual(track(event, 'cancelled').calls, []);
        assert.deepEqual(track(event, 'cancelled', { open: OPEN }).calls, []);
    });
}

test('a skipped scheduled run changes nothing', () => {
    assert.deepEqual(track('schedule', 'skipped', { open: OPEN }).calls, []);
});

test('a failed scheduled run still opens an issue that says it failed', () => {
    const { calls, body } = track('schedule', 'failure');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('issue create '), calls[0]);
    assert.match(body, /workflow failed on `main` \(schedule run\)/);
});

test('a successful scheduled run closes the open issue', () => {
    const { calls } = track('schedule', 'success', { open: OPEN });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('issue close 42 '), calls[0]);
});
