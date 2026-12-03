// A newer build-appbox run must not cancel one that is publishing: stopped
// between the push and the signing, it leaves an image in GHCR that no
// enrolled machine will accept. Only pull request runs, which never push,
// may be cancelled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { yamlCode } from '../check-policies.mjs';

const path = fileURLToPath(new URL('../../.github/workflows/build-appbox.yml', import.meta.url));
const code = yamlCode(readFileSync(path, 'utf8'));

test('only a pull request build is cancelled by a newer run', () => {
    const cancel = code.map((l) => l.trim()).filter((l) => l.startsWith('cancel-in-progress:'));
    assert.deepEqual(cancel, ["cancel-in-progress: ${{ github.event_name == 'pull_request' }}"]);
});
