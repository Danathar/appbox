// Pins the Bash guard's shared shell reader by hash.
//
// .claude/hooks/shell-reader.mjs is the part of the PreToolUse Bash guard that
// reads a command line the way the shell would (words, quotes, `$'...'`,
// brace and wildcard names, wrappers, command strings, git option rules, the
// time budget). Several repositories carry this guard; each keeps its own
// policy in guard-bash.mjs, and all of them import the same reader. The
// canonical copy lives in Danathar/akmods: a reading fix lands there first,
// with a new hash, and is then copied byte-identical into this repository
// together with the new hash below. A copy edited here only, or one left
// behind, fails this test.
//
// The guard's behaviour is tested in guard-bash.test.mjs and by the shared
// refusal corpus (gate-refusal-corpus.test.mjs), both next to this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    OverBudget,
    braceForms,
    braceSequence,
    closeParen,
    globMatches,
    readAnsiC,
    readHeredocStart,
    skipHeredocBody,
    spend,
    startBudget,
} from '../shell-reader.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const READER_PATH = `${ROOT}.claude/hooks/shell-reader.mjs`;
const READER_SHA256 = '98b78d8dc4f6c97fcd73905362100ca5c54b6d441214d5cda9128ff0e91a52bd';

test('the shell reader is the canonical copy', () => {
    assert.equal(createHash('sha256').update(readFileSync(READER_PATH)).digest('hex'), READER_SHA256,
        '.claude/hooks/shell-reader.mjs differs from the pinned copy; a reading fix changes the canonical copy in ' +
            'Danathar/akmods and this hash together, then the file is copied byte-identical to the other repositories');
});

test('the guard reads commands through the shared reader', () => {
    const guard = readFileSync(`${ROOT}.claude/hooks/guard-bash.mjs`, 'utf8');
    assert.match(guard, /from '\.\/shell-reader\.mjs';/);
});

// readAnsiC decodes the body of `$'...'`. The refusal corpus reaches the numeric
// and `\c` branches only through a child process, which the coverage run does
// not always count, so they are pinned here in-process.
test('readAnsiC decodes numeric escapes and reports where the string ends', () => {
    assert.deepEqual(readAnsiC("\\x67it'", 0), { text: 'git', next: 7 });
    assert.deepEqual(readAnsiC("\\147\\u0069\\U00000074'", 0), { text: 'git', next: 21 });
    // An octal escape keeps its low byte; a code point past U+10FFFF stays as written.
    assert.equal(readAnsiC("\\777'", 0).text, '\xff');
    assert.equal(readAnsiC("\\U00110000'", 0).text, '\\U00110000');
});

test('readAnsiC decodes control escapes, named escapes and unknown escapes', () => {
    assert.equal(readAnsiC("\\cA'", 0).text, '\x01');
    // `\c\\` is one backslash's control character and takes both backslashes.
    assert.equal(readAnsiC("\\c\\\\x'", 0).text, '\x1cx');
    assert.equal(readAnsiC("a\\tb\\q'", 0).text, 'a\tb\\q');
    // A NUL ends the string; what follows it is dropped.
    assert.equal(readAnsiC("ab\\0cd'", 0).text, 'ab');
});

// The tests below pin reader branches that the refusal corpus reaches only
// through a child process. The coverage run does not always credit a child
// process, so the unrun-line count of shell-reader.mjs swung between runs and
// failed the Node coverage gate. Reaching them in-process makes the count
// stable.
test('spend throws OverBudget once the budget has run out', () => {
    startBudget(-1000);
    try {
        assert.throws(() => spend(), OverBudget);
    } finally {
        startBudget(60000);
    }
    assert.doesNotThrow(() => spend());
});

test('braceSequence expands numeric, lettered, stepped, padded and negative sequences', () => {
    assert.deepEqual(braceSequence('1..3'), ['1', '2', '3']);
    assert.deepEqual(braceSequence('a..c'), ['a', 'b', 'c']);
    assert.deepEqual(braceSequence('3..1..2'), ['3', '1']);
    assert.deepEqual(braceSequence('01..03'), ['01', '02', '03']);
    assert.deepEqual(braceSequence('-2..0'), ['-2', '-1', '0']);
});

test('braceSequence returns undefined for a non-sequence and null for one that is too long', () => {
    assert.equal(braceSequence('x'), undefined);
    assert.equal(braceSequence('a,b'), undefined);
    assert.equal(braceSequence('1..100'), null);
    assert.equal(braceSequence('1..99999999999999999999'), null);
});

test('braceForms expands sequences and comma groups, and reads a too-long sequence as a wildcard', () => {
    const files = braceForms('file{1..3}.txt');
    for (const name of ['file{1..3}.txt', 'file1.txt', 'file2.txt', 'file3.txt']) assert.ok(files.includes(name), name);
    assert.ok(braceForms('file{1..100}.txt').includes('file*.txt'));
    const commas = braceForms('a{b,c}d');
    assert.ok(commas.includes('abd') && commas.includes('acd'));
    // A group that is neither is left as written and also read with its braces gone.
    const kept = braceForms('g{i}t');
    assert.ok(kept.includes('g{i}t') && kept.includes('git'));
    assert.equal(braceForms('{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}'), null);
});

test('globMatches reads bracket expressions: ranges, negation, POSIX classes and unreadable ranges', () => {
    assert.equal(globMatches('[a-c]x', 'bx'), true);
    assert.equal(globMatches('[a-c]x', 'dx'), false);
    assert.equal(globMatches('[!a-c]x', 'dx'), true);
    assert.equal(globMatches('[!a-c]x', 'bx'), false);
    assert.equal(globMatches('[[:digit:]]x', '5x'), true);
    assert.equal(globMatches('[[:digit:]]x', 'ax'), false);
    // A class that is not listed matches any character, and so does a reversed range.
    assert.equal(globMatches('[[:foo:]]x', 'zx'), true);
    assert.equal(globMatches('[c-a]x', 'zx'), true);
});

test('closeParen follows case clauses to the paren that closes the substitution', () => {
    const plain = 'case $x in a) git push;; b) ls;; esac) echo';
    assert.equal(closeParen(plain, 0), plain.indexOf('esac)') + 5);
    const opened = 'case $x in (a) ls;& (b) pwd;;& esac) tail';
    assert.equal(closeParen(opened, 0), opened.indexOf('esac)') + 5);
});

test('closeParen skips a heredoc body, whose parens close nothing', () => {
    const text = 'cat <<EOF\nfoo)\nEOF\n) rest';
    assert.equal(closeParen(text, 0), text.indexOf('\n)') + 2);
});

test('readHeredocStart decodes a $\'...\' or backslash-quoted delimiter', () => {
    assert.deepEqual(readHeredocStart("<<$'\\x45OF' x", 0), { delim: 'EOF', quoted: true, next: 11 });
    assert.deepEqual(readHeredocStart('<<\\EOF x', 0), { delim: 'EOF', quoted: true, next: 6 });
});

test('skipHeredocBody returns the index past the closing line, or past the input when none closes', () => {
    assert.equal(skipHeredocBody('a\nEOF\nrest', 0, 'EOF'), 6);
    assert.equal(skipHeredocBody('a\n\tEOF\nrest', 0, 'EOF'), 7);
    assert.equal(skipHeredocBody('a\nb', 0, 'EOF'), 4);
});
