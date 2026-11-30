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
import { readAnsiC } from '../shell-reader.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const READER_PATH = `${ROOT}.claude/hooks/shell-reader.mjs`;
const READER_SHA256 = '3afbd0ad16f7a5ca2eec13bfc72d153176b289588b1e4710bbcfd3ca1cb1b5c9';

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
