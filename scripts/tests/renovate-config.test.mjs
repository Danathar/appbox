// renovate.json gives routine updates the hive-review label, which is what
// lets the hive merge a green Renovate PR without waiting. Majors and any
// package that opts out of automerge must end up without it. Renovate applies
// packageRules in order and a later rule's `labels` replaces an earlier one's,
// so this file replays the rules the same way for a few sample updates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
