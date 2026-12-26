import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const corpus = JSON.parse(read('tests/fixtures/gate-refusal-corpus.json'));
const settings = JSON.parse(read('.claude/settings.json'));
const corpusTest = read('.claude/hooks/tests/gate-refusal-corpus.test.mjs');

// Keep the gap list authoritative in the corpus test. Fail if its format changes.
const gapBlock = corpusTest.match(/const KNOWN_GAPS = new Set\(\[([\s\S]*?)\]\);/);
assert.ok(gapBlock, 'cannot find KNOWN_GAPS in the corpus test');
const gapLines = gapBlock[1].trim().split('\n').map((line) => line.trim());
assert.ok(gapLines.every((line) => /^'[\w-]+',$/.test(line)), 'unrecognized KNOWN_GAPS entry');
const gaps = new Set(gapLines.map((line) => line.slice(1, -2)));

// Match the wildcard and word-boundary rules in gate-refusal-corpus.test.mjs.
const prefixes = (settings.permissions?.allow ?? []).flatMap((rule) => {
    if (!rule.startsWith('Bash(') || !rule.endsWith(')')) return [];
    const body = rule.slice(5, -1);
    const suffix = [':*', ' *', '*'].find((s) => body.endsWith(s));
    return suffix ? [body.slice(0, -suffix.length)] : [];
});
const applies = (row) => row.requires.every((prefix) =>
    prefixes.some((rule) => prefix === rule || prefix.startsWith(`${rule} `)));

const keywords = {
    'comment': ['apostrophe'],
    'compound command': ['compound'],
    'configuration override': ['safe.bareRepository', '--config-env'],
    'configuration reach': ['`HOME`', 'XDG_CONFIG_HOME', '`PATH`', 'GIT_CONFIG_*', 'printf -v', 'mapfile', 'arithmetic', 'getopts'],
    'configuration removal': ['unset', 'export -n', '+x', 'env -u', 'env -i', '--ignore-environment', 'exec -c', 'GIT_CONFIG'],
    'directory change': ['`cd`', 'pushd', 'env -C'],
    'environment': ['GIT_EXTERNAL_DIFF'],
    'here-document': ['here-document', "<<'EOF'"],
    'name spelling': ['extglob'],
    'named repository': ['--git-dir'],
    'option that reads a file': ['--shallow-file'],
    'plain-file read': ['plain file', '--no-index'],
    'redirection': ['redirection', 'git log --stdin', 'coproc', '`exec <.env`'],
    'shell expansion': ['brace'],
    'shell standard input': ["printf's format string", 'here-string', 'here-document'],
    'test runner file option': ['bats', '--gather-test-outputs-in', '--setup-suite-file'],
    'unlisted program': ['setarch'],
    'wrapper': ['wrapper'],
    'write through git': ['--output='],
};

test('the safety page covers every live refusal class', () => {
    const page = read('docs/security/SECURITY-AI.md').replace(/\s+/g, ' ').toLowerCase();
    const classes = new Set(corpus.rows.filter((row) =>
        row.verdict === 'refuse' && applies(row) && !gaps.has(row.id)).map((row) => row.class));
    assert.ok(classes.size, 'no live refusal classes found');
    for (const name of classes) {
        assert.ok(Object.hasOwn(keywords, name) && keywords[name].length, `no keywords declared for ${name}`);
        for (const keyword of keywords[name]) {
            assert.ok(page.includes(keyword.toLowerCase()), `${name}: missing ${keyword} in safety page`);
        }
    }
});
