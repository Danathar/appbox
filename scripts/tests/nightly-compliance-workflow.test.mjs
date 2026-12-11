// The shell reader and the refusal corpus are byte copies of files kept in
// other repositories. Their tests pin each copy's hash, which cannot notice a
// copy that has fallen behind, so .github/workflows/nightly-compliance.yml
// compares them with the originals. These tests run that step's script against
// a stub `gh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../../.github/workflows/nightly-compliance.yml', import.meta.url));
const workflow = readFileSync(path, 'utf8');
const block =
    /^ {6}- name: Compare the shared guard files with their originals\n(?: {8}.*\n)*? {8}run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(
        workflow,
    );
assert.ok(block, 'nightly-compliance.yml has no step comparing the shared guard files');
const script = block[1].replace(/^ {10}/gm, '');

const READER = '.claude/hooks/shell-reader.mjs';
const CORPUS = 'tests/fixtures/gate-refusal-corpus.json';
const ORIGINALS = { [READER]: 'Danathar/akmods', [CORPUS]: 'Danathar/atomic-image-builder' };

// Serves `gh api <url> -H <raw accept>` from a directory laid out like the URL.
const STUB = `#!/usr/bin/env bash
if [ "$1" != api ] || [ "$3" != -H ] || [ "$4" != 'Accept: application/vnd.github.raw' ]; then
    echo "unexpected gh call: $*" >&2
    exit 2
fi
cat "$REMOTE/$2"
`;

// Runs the step where each file in `behind` differs from its original and each
// file in `unreachable` cannot be fetched.
function compare({ behind = [], unreachable = [] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'nightly-guard-files-'));
    try {
        const write = (name, text, mode) => {
            mkdirSync(dirname(join(dir, name)), { recursive: true });
            writeFileSync(join(dir, name), text, { mode });
        };
        write('bin/gh', STUB, 0o755);
        for (const [file, repo] of Object.entries(ORIGINALS)) {
            write(`checkout/${file}`, `copy of ${file}\n`);
            if (unreachable.includes(file)) continue;
            write(`remote/repos/${repo}/contents/${file}`, `${behind.includes(file) ? 'newer' : 'copy of'} ${file}\n`);
        }
        return spawnSync('bash', ['-e', '-c', script], {
            cwd: join(dir, 'checkout'),
            encoding: 'utf8',
            env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, REMOTE: join(dir, 'remote') },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const errors = (run) => run.stdout.split('\n').filter((l) => l.startsWith('::error::'));

test('copies that match their originals pass', () => {
    const run = compare();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(errors(run), []);
    for (const [file, repo] of Object.entries(ORIGINALS)) {
        assert.ok(run.stdout.includes(`${file} matches ${repo} main (`), run.stdout);
    }
});

for (const [file, repo] of Object.entries(ORIGINALS)) {
    test(`a ${file} that is behind its original fails the step`, () => {
        const run = compare({ behind: [file] });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.equal(errors(run).length, 1, run.stdout);
        assert.ok(errors(run)[0].startsWith(`::error::${file} is `), run.stdout);
        assert.ok(errors(run)[0].includes(`; ${repo} main has `), run.stdout);
    });
}

test('both files are reported when both are behind', () => {
    const run = compare({ behind: [READER, CORPUS] });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(errors(run).length, 2, run.stdout);
});

for (const file of Object.keys(ORIGINALS)) {
    test(`an original of ${file} that cannot be fetched fails the step`, () => {
        const run = compare({ unreachable: [file] });
        assert.notEqual(run.status, 0, run.stdout);
        assert.ok(!run.stdout.includes(`${file} matches `), run.stdout);
    });
}
