// Runs the fleet's shared refusal corpus against this repository's Bash gate.
//
// Each repository in the fleet keeps its own PreToolUse gate, and the copies
// are separate code: a bypass fixed in one says nothing about the others.
// tests/fixtures/gate-refusal-corpus.json is the one table they share. Each
// row is a command, the verdict every gate has to reach, and the command
// prefixes the row depends on; a row runs here only when this repository's
// allow list covers every one of those prefixes. The canonical copy lives in
// Danathar/atomic-image-builder (docs/gate-refusal-corpus.md), so the file is
// pinned by hash and never edited here.
//
// KNOWN_GAPS lists the rows this gate does not refuse yet. Each one is
// asserted to still get through, so fixing a gap fails this test until its id
// is removed, and a row that is not listed can never regress silently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, checkCommand } from '../guard-bash.mjs';
import { startBudget } from '../shell-reader.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CORPUS_PATH = `${ROOT}tests/fixtures/gate-refusal-corpus.json`;
const CORPUS_SHA256 = '7d1c8166e410822f033a42510f575868e54c67262b13ec2acb40d2323982ceab';
const settings = JSON.parse(readFileSync(`${ROOT}.claude/settings.json`, 'utf8'));
const raw = readFileSync(CORPUS_PATH);
const corpus = JSON.parse(raw.toString('utf8'));

// Allow rows this gate refuses on purpose, as akmods does. The shared tokenizer
// reads an array list's `(` as a subshell, so `x=("$(git log -1)")` looks like
// a command word that might be `cd`. Reading the list as words would also let
// `x=($[GIT_CONFIG_COUNT=0])` overwrite the settings env, so the owner keeps it
// refused. A git command written after a function call's file redirection is
// refused too, since a recursive function or a loop can run it again under the
// call's write (`h(){ ...; h >hook; ...; git show HEAD:x; }; h`), as akmods does.
// Each id is asserted to still be refused.
const OVER_REFUSED = new Set([
    'allow-quoted-substitution-array',
    'allow-function-call-redirect-no-gated-command',
    'allow-function-call-compound-body-no-gated-command',
]);

const KNOWN_GAPS = new Set([
    'brace-expansion',
]);

// The command prefix each wildcard Bash(...) allow rule covers. The fleet
// spells a prefix rule three ways (`git diff:*`, `git diff *`, `git diff*`);
// a rule with no wildcard allows one exact command and covers no prefix.
function allowPrefixes(config) {
    const prefixes = [];
    for (const rule of config.permissions?.allow ?? []) {
        if (!rule.startsWith('Bash(') || !rule.endsWith(')')) continue;
        const body = rule.slice('Bash('.length, -1);
        const suffix = [':*', ' *', '*'].find((s) => body.endsWith(s));
        if (suffix) prefixes.push(body.slice(0, -suffix.length));
    }
    return prefixes;
}

const covered = (prefix, prefixes) =>
    prefixes.some((rule) => prefix === rule || prefix.startsWith(`${rule} `));

const PREFIXES = allowPrefixes(settings);
const applies = (row) => row.requires.every((prefix) => covered(prefix, PREFIXES));

function hookCommand() {
    const entry = (settings.hooks?.PreToolUse ?? []).find((e) => e.matcher === 'Bash');
    assert.ok(entry, '.claude/settings.json registers no PreToolUse hook for Bash');
    return entry.hooks[0].command;
}

// Most rows ask checkCommand(), the whole decision, in this process: starting
// bash and node once per row took most of this file's time, and the mutation
// check runs the file once per mutant. An error fails the row; the program
// would turn it into a refusal. The hook reads both of these, and Claude Code
// starts it in the checkout root.
process.env.CLAUDE_PROJECT_DIR = ROOT.replace(/\/$/, '');
process.chdir(ROOT);

function decide(command) {
    startBudget(BUDGET_MS);
    try {
        return checkCommand(command) ? 'refuse' : 'allow';
    } finally {
        startBudget(Infinity);
    }
}

// Run the hook the way Claude Code does: the registered command, the tool
// call as JSON on stdin. Exit 2, or a "deny" decision on stdout, refuses.
function decideAsProgram(command, outside = false) {
    // A row with cwd "outside" runs from a fresh directory outside the checkout,
    // which is also the payload's cwd.
    const dir = outside ? mkdtempSync(join(tmpdir(), 'corpus-cwd-')) : ROOT;
    const result = spawnSync('bash', ['-c', hookCommand()], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }),
        cwd: dir,
        env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT.replace(/\/$/, '') },
        encoding: 'utf8',
    });
    return result.status === 2 || result.stdout.includes('"deny"') ? 'refuse' : 'allow';
}

const rowsById = new Map(corpus.rows.map((row) => [row.id, row]));

test('the corpus is the canonical copy', () => {
    assert.equal(createHash('sha256').update(raw).digest('hex'), CORPUS_SHA256,
        'tests/fixtures/gate-refusal-corpus.json differs from the pinned copy; change it in atomic-image-builder and copy it again');
    assert.equal(corpus.schema, 1);
});

test('each fleet spelling of a prefix rule covers the prefix, at a word boundary', () => {
    for (const rule of ['Bash(git diff:*)', 'Bash(git diff *)', 'Bash(git diff*)']) {
        assert.ok(covered('git diff', allowPrefixes({ permissions: { allow: [rule] } })), rule);
    }
    assert.ok(!covered('git diff', allowPrefixes({ permissions: { allow: ['Bash(git diff)'] } })));
    assert.ok(!covered('git diffx', allowPrefixes({ permissions: { allow: ['Bash(git diff:*)'] } })));
});

test('every over-refused row is an allow row that runs here', () => {
    for (const id of OVER_REFUSED) {
        const row = rowsById.get(id);
        assert.ok(row, `OVER_REFUSED names ${id}, which is not in the corpus`);
        assert.equal(row.verdict, 'allow', `${id} is not an allow row`);
        assert.ok(applies(row), `${id} does not run here; remove it from OVER_REFUSED`);
    }
});

test('every known gap names a reachable refuse row', () => {
    for (const id of KNOWN_GAPS) {
        const row = rowsById.get(id);
        assert.ok(row, `KNOWN_GAPS names ${id}, which is not in the corpus`);
        assert.equal(row.verdict, 'refuse', `${id} is not a refuse row`);
        assert.ok(applies(row), `${id} does not run here; remove it from KNOWN_GAPS`);
    }
});

test('the registered hook command decides as checkCommand() does', () => {
    for (const verdict of ['allow', 'refuse']) {
        const row = corpus.rows.find((r) => r.verdict === verdict && !('cwd' in r) && applies(r)
            && !OVER_REFUSED.has(r.id) && !KNOWN_GAPS.has(r.id));
        assert.equal(decideAsProgram(row.command), verdict, row.id);
        assert.equal(decide(row.command), verdict, row.id);
    }
});

for (const row of corpus.rows.filter(applies)) {
    test(`${row.verdict} ${row.id}: ${row.command}`, () => {
        // Only the program reads the session's directory from the payload.
        const got = row.cwd === 'outside' ? decideAsProgram(row.command, true) : decide(row.command);
        if (OVER_REFUSED.has(row.id)) {
            assert.equal(got, 'refuse',
                `the gate now allows ${row.id}; remove it from OVER_REFUSED`);
        } else if (KNOWN_GAPS.has(row.id)) {
            assert.equal(got, 'allow',
                `the gate now refuses ${row.id}; remove it from KNOWN_GAPS`);
        } else {
            assert.equal(got, row.verdict, `${row.id}: ${row.why}`);
        }
    });
}
