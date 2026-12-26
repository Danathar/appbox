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

// Machines pull `latest` and refuse an image without a good signature. Pushed
// before the signing, `latest` stays on such an image whenever a later step
// fails, until the next build.
test('latest moves only after the pushed digest is signed and verified', () => {
    const lines = code.map((l) => l.trim());
    const at = (needle) => {
        const i = lines.findIndex((l) => l.includes(needle));
        assert.notEqual(i, -1, needle);
        return i;
    };
    const step = (name) => {
        const from = at(`- name: ${name}`);
        const next = lines.findIndex((l, i) => i > from && l.startsWith('- name:'));
        return lines.slice(from, next === -1 ? undefined : next);
    };
    assert.ok(step('Image tags').includes('echo "dated=${dated}" >> "$GITHUB_OUTPUT"'));
    const pushed = step('Push To GHCR').filter((l) => l.startsWith('tags:'));
    assert.deepEqual(pushed, ['tags: ${{ steps.tags.outputs.dated }}']);
    const order = ['Push To GHCR', 'Sign container image', 'Verify signature', 'Move latest to the signed image'];
    const positions = order.map((name) => at(`- name: ${name}`));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    const move = step('Move latest to the signed image');
    assert.ok(move.includes('DIGEST: ${{ steps.push.outputs.digest }}'));
    // The default condition is success(); anything else here could run the
    // move after a failed signing.
    assert.deepEqual(move.filter((l) => l.startsWith('if:')), ["if: github.event_name != 'pull_request'"]);
    for (const name of order) {
        assert.ok(!step(name).some((l) => l.startsWith('continue-on-error:')), name);
    }
});
