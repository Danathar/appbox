// renovate.json gives routine updates the hive-review label, which is what
// lets the hive merge a green Renovate PR without waiting. Majors and any
// package that opts out of automerge must end up without it. Renovate applies
// packageRules in order and a later rule's `labels` replaces an earlier one's,
// so this file replays the rules the same way for a few sample updates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const config = JSON.parse(readFileSync(fileURLToPath(new URL('../../renovate.json', import.meta.url)), 'utf8'));
const rules = config.packageRules ?? [];
const LABEL = 'hive-review';
const ROUTINE = ['minor', 'patch', 'digest', 'pin', 'pinDigest'];

function matches(rule, update) {
    if (rule.matchUpdateTypes && !rule.matchUpdateTypes.includes(update.updateType)) return false;
    if (rule.matchPackageNames && !rule.matchPackageNames.includes(update.packageName)) return false;
    return true;
}

/** The labels Renovate would put on `update`: the last matching rule that sets labels wins. */
function labelsFor(update) {
    let labels = [];
    for (const rule of rules) {
        if (matches(rule, update) && rule.labels !== undefined) labels = rule.labels;
    }
    return labels;
}

const optedOut = rules.filter((r) => r.automerge === false);
const optedOutPackages = optedOut.flatMap((r) => r.matchPackageNames ?? []);

test('the labelling rule exists and covers exactly the routine update types', () => {
    const labelling = rules.filter((r) => r.labels?.includes(LABEL));
    assert.equal(labelling.length, 1);
    assert.deepEqual([...labelling[0].matchUpdateTypes].sort(), [...ROUTINE].sort());
    assert.match(labelling[0].description, /hive/);
});

test('a routine update of an ordinary package gets hive-review', () => {
    for (const updateType of ROUTINE) {
        assert.deepEqual(labelsFor({ packageName: 'example/ordinary', updateType }), [LABEL], updateType);
    }
});

test('a major update gets no hive-review label', () => {
    assert.ok(!labelsFor({ packageName: 'example/ordinary', updateType: 'major' }).includes(LABEL));
});

test('every package with automerge false ends with no hive-review label, whatever the update type', () => {
    for (const packageName of optedOutPackages) {
        for (const updateType of [...ROUTINE, 'major']) {
            assert.ok(!labelsFor({ packageName, updateType }).includes(LABEL), `${packageName} ${updateType}`);
        }
    }
});

test('a rule that turns automerge off clears labels and comes after the labelling rule', () => {
    const labellingAt = rules.findIndex((r) => r.labels?.includes(LABEL));
    assert.notEqual(labellingAt, -1);
    for (const rule of optedOut) {
        assert.deepEqual(rule.labels, [], 'an automerge:false rule must set "labels": []');
        assert.ok(rules.indexOf(rule) > labellingAt, 'an automerge:false rule must come after the labelling rule');
    }
});

// Tool versions typed into workflows are invisible to Renovate's own managers,
// so each needs a custom manager that also moves the checksum. Versions are not
// repeated here: an update must not have to edit this test.
const workflowDir = new URL('../../.github/workflows/', import.meta.url);
const workflows = readdirSync(workflowDir).map((name) => ({
    path: `.github/workflows/${name}`,
    text: readFileSync(new URL(name, workflowDir), 'utf8'),
}));

for (const [tool, depName] of [['shellcheck', 'koalaman/shellcheck'], ['actionlint', 'rhysd/actionlint']]) {
    test(`every ${tool} pin and download in the workflows is tracked, with its checksum`, () => {
        const manager = (config.customManagers ?? []).find((m) => m.depNameTemplate === depName);
        assert.ok(manager, `a customManager must track ${depName}`);
        assert.equal(manager.datasourceTemplate, 'github-release-attachments');
        // Renovate writes a file pattern that is a regex as "/.../".
        const filePatterns = manager.managerFilePatterns.map((p) => new RegExp(p.slice(1, -1)));
        const prefix = tool.toUpperCase();
        let pins = 0;
        for (const { path, text } of workflows) {
            // A download with the version typed into the URL would be missed.
            for (const [url] of text.matchAll(new RegExp(`${depName}/releases/download/[^\\s"]+`, 'g'))) {
                assert.ok(url.startsWith(`${depName}/releases/download/\${${prefix}_VERSION}/`), `${path}: ${url}`);
                assert.match(text, new RegExp(`${prefix}_VERSION: `), `${path} downloads ${tool} without its pin`);
            }
            const found = text.match(new RegExp(`${prefix}_VERSION: `, 'g'))?.length ?? 0;
            if (!found) continue;
            assert.ok(filePatterns.some((p) => p.test(path)), `${path} is outside managerFilePatterns`);
            const matched = manager.matchStrings.flatMap((s) => [...text.matchAll(new RegExp(s, 'g'))]);
            assert.equal(matched.length, found, `unmatched ${tool} pin in ${path}`);
            for (const { groups } of matched) {
                // Without these named captures the pattern still matches, but
                // Renovate has no version to update or leaves the checksum behind.
                assert.match(groups?.currentValue ?? '', /^v\d/, `${path}: ${tool} version is not captured`);
                assert.match(groups?.currentDigest ?? '', /^[0-9a-f]{64}$/, `${path}: ${tool} checksum is not captured`);
            }
            pins += found;
        }
        assert.ok(pins > 0, `expected at least one ${tool} pin`);
    });
}

test('every Stryker version in the workflows and docs/quality.md is tracked', () => {
    const depName = '@stryker-mutator/core';
    const manager = (config.customManagers ?? []).find((m) => m.depNameTemplate === depName);
    assert.ok(manager, `a customManager must track ${depName}`);
    assert.equal(manager.datasourceTemplate, 'npm');
    const filePatterns = manager.managerFilePatterns.map((p) => new RegExp(p.slice(1, -1)));
    const docs = {
        path: 'docs/quality.md',
        text: readFileSync(new URL('../../docs/quality.md', import.meta.url), 'utf8'),
    };
    for (const { path, text } of [...workflows, docs]) {
        // Any version written next to the package name, with "@" or in prose.
        const found = text.match(/@stryker-mutator\/core(?:@|`? )v?\d[\w.-]*/g)?.length ?? 0;
        if (!found) continue;
        assert.ok(filePatterns.some((p) => p.test(path)), `${path} is outside managerFilePatterns`);
        const matched = manager.matchStrings.flatMap((s) => [...text.matchAll(new RegExp(s, 'g'))]);
        assert.equal(matched.length, found, `unmatched Stryker version in ${path}`);
        for (const { groups } of matched) assert.match(groups?.currentValue ?? '', /^\d+\.\d+\.\d+$/);
    }
});
