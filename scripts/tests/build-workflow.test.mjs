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

// The nightly run is where new Ubuntu and Signal packages arrive and no pull
// request has checked them, so the image is checked before anything is
// pushed or signed.
test('the image is checked after it is built and before it is published', () => {
    const lines = code.map((l) => l.trim());
    const at = (needle) => lines.findIndex((l) => l.includes(needle));
    const build = at('name: Build Image');
    const check = at('name: Check the image contents');
    const login = at('name: Login to GitHub Container Registry');
    const push = at('name: Push To GHCR');
    assert.ok(build !== -1 && check !== -1 && login !== -1 && push !== -1);
    assert.ok(build < check && check < login && check < push);
    const step = lines.slice(check, login).join('\n');
    assert.match(step, /if: github\.event_name != 'pull_request'/);
    assert.match(step, /E2E_IMAGE: \$\{\{ steps\.build_image\.outputs\.image-with-tag \}\}/);
    assert.match(step, /E2E_SKIP_BUILD: '1'/);
    assert.match(step, /run: bash tests\/e2e\/run\.sh/);
});
