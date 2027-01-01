import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
    LEGACY_SIGNATURE_PREFIX,
    SIGNATURE_PREFIX,
    auditPr,
    buildReport,
    classify,
    collect,
    findSignature,
    inWindow,
    isRealDate,
    labelAtMerge,
    main,
    parseArgs,
    renderMarkdown,
    requiredCheckGaps,
    requiredFromRules,
    unsignedCommits,
} from '../ai-audit-report.mjs';

const REPO = 'Danathar/appbox';
const SIG = `${SIGNATURE_PREFIX} agent=scanner backend=claude model=opus`;
const HEAD = 'a'.repeat(40);

function pr(overrides = {}) {
    return {
        number: 7,
        title: 'tests: cover the guarded-app path',
        author: { login: 'app/danathar-atomic-hive', is_bot: true },
        body: `Fixes #3\n\nBody.\n\n${SIG}`,
        mergedAt: '2026-11-20T10:00:00Z',
        mergedBy: { login: 'app/danathar-atomic-hive', is_bot: true },
        url: `https://github.com/${REPO}/pull/7`,
        baseRefName: 'main',
        headRefOid: HEAD,
        ...overrides,
    };
}

const commit = (sha, message, parents = 1) => ({
    sha,
    commit: { message },
    parents: Array.from({ length: parents }, (_, i) => ({ sha: `p${i}` })),
});
const SIGNED = 'Add a test\n\nSigned-off-by: scanner <scanner@example.invalid>';

function details(overrides = {}) {
    return {
        commits: [commit('1111111aaaa', SIGNED)],
        events: [],
        checkRuns: [{ id: 10, name: 'test', status: 'completed', conclusion: 'success', completed_at: '2026-11-20T09:30:00Z' }],
        statuses: [],
        ...overrides,
    };
}

const REQUIRED = [{ context: 'test', since: '2026-11-10T00:00:00Z' }];

test('a clean hive pull request merged by the Hive App has no findings', () => {
    assert.deepEqual(auditPr(pr(), details(), REQUIRED), []);
});

test('classify: Hive App author, signature line, Claude Code marker, or nothing', () => {
    assert.equal(classify(pr()), 'hive-app');
    assert.equal(classify(pr({ author: { login: 'danathar-atomic-hive[bot]' } })), 'hive-app');
    assert.equal(classify(pr({ author: { login: 'Danathar' } })), 'hive-signature');
    assert.equal(
        classify(pr({ author: { login: 'Danathar' }, body: 'Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)' })),
        'claude-code'
    );
    assert.equal(classify(pr({ author: { login: 'Danathar' }, body: 'https://claude.ai/code/session_abc' })), 'claude-code');
    assert.equal(classify(pr({ author: { login: 'app/renovate', is_bot: true }, body: 'Update docker/login-action' })), null);
});

test('a signature inside a code fence or without agent= is not a signature', () => {
    assert.equal(findSignature('```\n' + SIG + '\n```'), null);
    assert.equal(findSignature(`${SIGNATURE_PREFIX} nothing here`), null);
    assert.equal(findSignature(`text\n  ${SIG}  \n`), SIG);
});

test('the current -- hive: spelling and the older em dash spelling both count; near misses do not', () => {
    assert.equal(SIGNATURE_PREFIX, '-- hive:');
    assert.equal(LEGACY_SIGNATURE_PREFIX, '\u2014 hive:');
    const current = '-- hive: agent=scanner backend=claude model=claude-sonnet-5-5 effort=high claude=2.1.327';
    const legacy = `${LEGACY_SIGNATURE_PREFIX} agent=scanner backend=claude model=opus`;
    assert.equal(findSignature(`Summary\n\n${current}\n`), current);
    assert.equal(findSignature(`Summary\r\n\r\n${legacy}\r\n`), legacy);
    for (const body of [
        '-- hive:',
        '-- hive: backend=claude model=x',
        `Quoted: ${current}`,
        '```\n' + current + '\n```',
        '--- hive: agent=scanner',
        '- hive: agent=scanner',
        '--hive: agent=scanner',
        '\u2013 hive: agent=scanner',
        `Quoted: ${legacy}`,
    ]) {
        assert.equal(findSignature(body), null, JSON.stringify(body));
    }
    assert.deepEqual(auditPr(pr({ body: `Fixes #3\n\n${current}` }), details(), REQUIRED), []);
    assert.deepEqual(auditPr(pr({ body: `Fixes #3\n\n${legacy}` }), details(), REQUIRED), []);
    assert.equal(classify(pr({ author: { login: 'Danathar' }, body: legacy })), 'hive-signature');
    const f = auditPr(pr({ body: `Fixes #3\n\nQuoted: ${current}` }), details(), REQUIRED);
    assert.deepEqual(f.map((x) => x.rule), ['signature']);
});

test('a Hive App pull request without the signature line is a finding; a Claude Code one is not', () => {
    const f = auditPr(pr({ body: 'Fixes #3' }), details(), REQUIRED);
    assert.deepEqual(f.map((x) => x.rule), ['signature']);
    const human = pr({ author: { login: 'Danathar' }, body: 'Generated with [Claude Code](x)' });
    assert.deepEqual(auditPr(human, details(), REQUIRED), []);
});

test('unsigned commits are findings, merge commits are skipped', () => {
    const commits = [
        commit('1111111aaaa', SIGNED),
        commit('2222222bbbb', 'Fix typo'),
        commit('3333333cccc', "Merge branch 'main' into feature", 2),
        commit('4444444dddd', 'Mentions Signed-off-by: in prose only'),
    ];
    assert.deepEqual(unsignedCommits(commits), ['2222222', '4444444']);
    const f = auditPr(pr(), details({ commits }), REQUIRED);
    assert.equal(f.length, 1);
    assert.equal(f[0].rule, 'dco');
    assert.match(f[0].detail, /2222222, 4444444/);
});

const BEFORE = '2026-11-20T09:30:00Z';
const AFTER = '2026-11-20T11:00:00Z';
const run = (id, conclusion, completed_at = BEFORE) => ({ id, name: 'test', status: 'completed', conclusion, completed_at });

test('required check missing, failing, or green on the head commit at merge time', () => {
    const at = '2026-11-20T10:00:00Z';
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [], []), [{ context: 'test', state: 'missing (no result before the merge)' }]);
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'failure')], []), [{ context: 'test', state: 'failure' }]);
    // Still running at merge: no completed result existed.
    assert.deepEqual(
        requiredCheckGaps(REQUIRED, at, [{ id: 1, name: 'test', status: 'in_progress', conclusion: null, completed_at: null }], []),
        [{ context: 'test', state: 'missing (no result before the merge)' }]
    );
    // The newest result before the merge decides: a passing re-run clears an older failure.
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'failure', '2026-11-20T09:00:00Z'), run(2, 'success')], []), []);
    // Newest by time, not by id.
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(2, 'success', '2026-11-20T09:00:00Z'), run(1, 'failure')], []), [
        { context: 'test', state: 'failure' },
    ]);
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [], [{ context: 'test', state: 'success', created_at: BEFORE }]), []);
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'skipped')], []), []);
});

test('results that arrived after the merge neither hide nor invent a violation', () => {
    const at = '2026-11-20T10:00:00Z';
    // Failed at merge, passed on a re-run afterwards: still a finding.
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'failure'), run(2, 'success', AFTER)], []), [
        { context: 'test', state: 'failure' },
    ]);
    // Green at merge, failed on a re-run afterwards: not a finding.
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'success'), run(2, 'failure', AFTER)], []), []);
    // Only a post-merge result: missing at merge time.
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [run(1, 'success', AFTER)], []), [
        { context: 'test', state: 'missing (no result before the merge)' },
    ]);
    // Commit statuses follow the same rule.
    const statuses = [
        { context: 'test', state: 'failure', created_at: BEFORE },
        { context: 'test', state: 'success', created_at: AFTER },
    ];
    assert.deepEqual(requiredCheckGaps(REQUIRED, at, [], statuses), [{ context: 'test', state: 'failure' }]);
});

test('a pull request merged before the ruleset required the check is not held to it', () => {
    assert.deepEqual(requiredCheckGaps(REQUIRED, '2026-11-09T23:59:59Z', [], []), []);
    const f = auditPr(pr({ mergedAt: '2026-11-01T00:00:00Z' }), details({ checkRuns: [] }), REQUIRED);
    assert.deepEqual(f, []);
});

test('hold label state is replayed from events at the merge time', () => {
    const merged = '2026-11-20T10:00:00Z';
    const ev = (event, name, at) => ({ event, label: { name }, created_at: at });
    assert.equal(labelAtMerge([ev('labeled', 'hold', '2026-11-19T00:00:00Z')], merged), true);
    assert.equal(
        labelAtMerge([ev('labeled', 'hold', '2026-11-19T00:00:00Z'), ev('unlabeled', 'hold', '2026-11-19T05:00:00Z')], merged),
        false
    );
    // Added after the merge, or a different label: not a finding.
    assert.equal(labelAtMerge([ev('labeled', 'hold', '2026-11-21T00:00:00Z')], merged), false);
    assert.equal(labelAtMerge([ev('labeled', 'hold-ci', '2026-11-19T00:00:00Z')], merged), false);
    // Removed after the merge still counts: the label was on when it merged.
    const removedLater = [ev('labeled', 'hold', '2026-11-19T00:00:00Z'), ev('unlabeled', 'hold', '2026-11-21T00:00:00Z')];
    const f = auditPr(pr(), details({ events: removedLater }), REQUIRED);
    assert.deepEqual(f.map((x) => x.rule), ['hold']);
});

test('requiredFromRules keeps the earliest ruleset creation time per check', () => {
    const rules = [
        { type: 'pull_request', ruleset_id: 1 },
        { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'test' }] } },
        { type: 'required_status_checks', ruleset_id: 3, parameters: { required_status_checks: [{ context: 'test' }, { context: 'Policy check' }] } },
    ];
    const got = requiredFromRules(rules, { 2: '2026-11-12T00:00:00Z', 3: '2026-11-10T00:00:00Z' });
    assert.deepEqual(got, [
        { context: 'test', since: '2026-11-10T00:00:00Z' },
        { context: 'Policy check', since: '2026-11-10T00:00:00Z' },
    ]);
    // In either order: the later ruleset must not replace the earlier time.
    const later = requiredFromRules(rules, { 2: '2026-11-10T00:00:00Z', 3: '2026-11-12T00:00:00Z' });
    assert.equal(later.find((r) => r.context === 'test').since, '2026-11-10T00:00:00Z');
    assert.throws(() => requiredFromRules(rules, {}), /no creation time/);
});

test('parseArgs validates repo and date', () => {
    assert.deepEqual(parseArgs(['--repo', REPO, '--since', '2026-11-01']), { repo: REPO, since: '2026-11-01', floor: null, output: null });
    assert.throws(() => parseArgs(['--repo', REPO, '--since', '2026-02-30']), /real date/);
    assert.throws(() => parseArgs(['--since', '2026-11-01']), /--repo/);
    assert.throws(() => parseArgs(['--repo', REPO, '--since', '2026-11-01', '--bogus', 'x']), /unknown/);
    assert.equal(isRealDate('2026-11-31'), false);
    assert.equal(parseArgs(['--repo', REPO, '--since', '2026-11-01', '--floor', '2026-11-07T11:34:05-05:00']).floor, '2026-11-07T11:34:05-05:00');
    assert.throws(() => parseArgs(['--repo', REPO, '--since', '2026-11-01', '--floor', '2026-11-07']), /ISO 8601/);
    assert.throws(() => parseArgs(['--repo', REPO, '--since', '2026-11-01', '--floor', '2026-13-45Tnope']), /ISO 8601/);
});

/** A fake `gh` serving fixtures by path, ignoring per_page/page on page 1. */
function fakeGh({ prs, rules = [], rulesets = {}, perPr = {} }) {
    const calls = [];
    const gh = (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'pr') return prs;
        const [path, query = ''] = args[1].split('?');
        if (/(^|&)page=([2-9]|\d\d)/.test(query)) return path.endsWith('check-runs') ? { check_runs: [] } : [];
        if (path === `repos/${REPO}/rules/branches/main`) return rules;
        let m = /^repos\/[^/]+\/[^/]+\/rulesets\/(\d+)$/.exec(path);
        if (m) return { id: Number(m[1]), created_at: rulesets[m[1]] };
        m = /\/pulls\/(\d+)\/commits$/.exec(path);
        if (m) return perPr[m[1]].commits;
        m = /\/issues\/(\d+)\/events$/.exec(path);
        if (m) return perPr[m[1]].events;
        m = /\/commits\/([0-9a-f]+)\/check-runs$/.exec(path);
        if (m) return { check_runs: Object.values(perPr).find((d) => d.sha === m[1]).checkRuns };
        m = /\/commits\/([0-9a-f]+)\/statuses$/.exec(path);
        if (m) return [];
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
    return { gh, calls };
}

const testRules = [{ type: 'required_status_checks', ruleset_id: 9, parameters: { required_status_checks: [{ context: 'test' }] } }];

test('collect only fetches details for agent pull requests', () => {
    const renovate = pr({ number: 8, author: { login: 'app/renovate', is_bot: true }, body: 'deps' });
    const { gh, calls } = fakeGh({
        prs: [pr(), renovate],
        rules: testRules,
        rulesets: { 9: '2026-11-10T00:00:00Z' },
        perPr: { 7: { sha: HEAD, ...details() } },
    });
    const data = collect(gh, REPO, '2026-11-01');
    assert.deepEqual(Object.keys(data.details), ['7']);
    assert.deepEqual(data.required, [{ context: 'test', since: '2026-11-10T00:00:00Z' }]);
    assert.ok(!calls.some((c) => c.includes('/pulls/8/')));
    // Every check-run attempt and every status, so results can be judged at merge time.
    assert.ok(calls.some((c) => c.includes(`/commits/${HEAD}/check-runs?filter=all&`)));
    assert.ok(calls.some((c) => c.includes(`/commits/${HEAD}/statuses?`)));
});

test('main exits 0 with no findings, 1 with findings, 2 on bad input', () => {
    const out = [];
    const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) } };
    const clean = fakeGh({
        prs: [pr()],
        rules: testRules,
        rulesets: { 9: '2026-11-10T00:00:00Z' },
        perPr: { 7: { sha: HEAD, ...details() } },
    });
    assert.equal(main(['--repo', REPO, '--since', '2026-11-01'], { gh: clean.gh, ...io }), 0);
    assert.match(out.join(''), /Every audited agent pull request kept the rules/);

    out.length = 0;
    const red = fakeGh({
        prs: [pr()],
        rules: testRules,
        rulesets: { 9: '2026-11-10T00:00:00Z' },
        perPr: { 7: { sha: HEAD, ...details({ checkRuns: [{ id: 1, name: 'test', conclusion: 'failure', completed_at: '2026-11-20T09:30:00Z' }] }) } },
    });
    assert.equal(main(['--repo', REPO, '--since', '2026-11-01'], { gh: red.gh, ...io }), 1);
    assert.match(out.join(''), /required-check: required check `test` was failure/);

    out.length = 0;
    const many = fakeGh({ prs: Array.from({ length: 500 }, (_, i) => pr({ number: i + 1 })) });
    assert.equal(main(['--repo', REPO, '--since', '2026-11-01'], { gh: many.gh, ...io }), 2);
    assert.match(out.join(''), /500 limit/);

    assert.equal(main(['--since', 'yesterday'], { gh: clean.gh, ...io }), 2);
});

test('an empty window is reported as nothing audited, not as a pass', () => {
    const report = buildReport({ prs: [], required: [], details: {} }, '2026-11-01');
    const md = renderMarkdown(report);
    assert.match(md, /nothing was audited/);
    assert.match(md, /No required status checks are configured/);
    assert.equal(report.findingCount, 0);
});

test('pull requests merged before --since are not audited', () => {
    const old = pr({ mergedAt: '2026-10-01T00:00:00Z' });
    const report = buildReport({ prs: [old], required: REQUIRED, details: {} }, '2026-11-01');
    assert.equal(report.rows.length, 0);
    assert.equal(report.total, 0);
});

test('report cells escape pipes in titles', () => {
    const report = buildReport(
        { prs: [pr({ title: 'a | b' })], required: REQUIRED, details: { 7: details() } },
        '2026-11-01'
    );
    assert.match(renderMarkdown(report), /a \\\| b/);
});

// The audit floor: the commit that added agent-audit.yml to main, 16:34 UTC.
const FLOOR = '2026-11-07T11:34:05-05:00';

test('inWindow compares the floor as a time, not a date', () => {
    // Merged the same day, 48 minutes before the floor (as PR #13 was).
    assert.equal(inWindow(pr({ mergedAt: '2026-11-07T15:46:45Z' }), '2026-11-01', FLOOR), false);
    assert.equal(inWindow(pr({ mergedAt: '2026-11-07T16:34:05Z' }), '2026-11-01', FLOOR), true);
    assert.equal(inWindow(pr({ mergedAt: '2026-11-07T15:46:45Z' }), '2026-11-01'), true);
    assert.equal(inWindow(pr({ mergedAt: '2026-10-31T23:00:00Z' }), '2026-11-01'), false);
});

test('the floor leaves earlier merges out and the report says so', () => {
    const before = pr({ number: 13, author: { login: 'Danathar' }, body: 'Generated with [Claude Code](x)', mergedAt: '2026-11-07T15:46:45Z' });
    const after = pr({ number: 20, mergedAt: '2026-11-20T10:00:00Z' });
    const data = { prs: [before, after], required: REQUIRED, details: { 20: details() } };
    const report = buildReport(data, '2026-11-01', FLOOR);
    assert.deepEqual(report.rows.map((r) => r.number), [20]);
    assert.equal(report.floorCut, true);
    assert.equal(report.beforeFloor, 1);
    const md = renderMarkdown(report);
    assert.match(md, /The audit floor cut the window/);
    assert.match(md, /1 pull request\(s\) merged after 2026-11-01 but before the floor were not audited/);
});

test('a floor earlier than since changes nothing and is not mentioned', () => {
    const report = buildReport({ prs: [pr()], required: REQUIRED, details: { 7: details() } }, '2026-11-15', FLOOR);
    assert.equal(report.floorCut, false);
    assert.equal(report.rows.length, 1);
    assert.doesNotMatch(renderMarkdown(report), /audit floor/);
});

test('main with --floor does not fetch details for pull requests before the floor', () => {
    const before = pr({ number: 13, author: { login: 'Danathar' }, body: 'Generated with [Claude Code](x)', mergedAt: '2026-11-07T15:46:45Z' });
    const { gh, calls } = fakeGh({
        prs: [before, pr()],
        rules: testRules,
        rulesets: { 9: '2026-11-10T00:00:00Z' },
        perPr: { 7: { sha: HEAD, ...details() } },
    });
    const out = [];
    const io = { stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => out.push(x) } };
    // Without the floor, #13 (fixture has no commits) would be fetched and fail the fake.
    assert.equal(main(['--repo', REPO, '--since', '2026-10-07', '--floor', FLOOR], { gh, ...io }), 0);
    assert.ok(!calls.some((c) => c.includes('/pulls/13/')));
    assert.match(out.join(''), /The audit floor cut the window/);
});

/** main() on one agent pull request, with `answer` free to replace any page of any list. */
function runPaged(answer, argv = []) {
    const base = fakeGh({
        prs: [pr()],
        rules: testRules,
        rulesets: { 9: '2026-11-10T00:00:00Z' },
        perPr: { 7: { sha: HEAD, ...details() } },
    });
    const gh = (args) => answer(args[1] ?? '', Number(/[?&]page=(\d+)/.exec(args[1] ?? '')?.[1])) ?? base.gh(args);
    const out = [];
    const err = [];
    const files = {};
    const code = main(['--repo', REPO, '--since', '2026-11-01', ...argv], {
        gh,
        write: (path, text) => { files[path] = text; },
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
    });
    return { code, out: out.join(''), err: err.join(''), files, calls: base.calls };
}

test('a finding on the second page of a list is still found', () => {
    const noise = Array.from({ length: 100 }, () => ({ event: 'subscribed', created_at: '2026-11-19T00:00:00Z' }));
    const held = [{ event: 'labeled', label: { name: 'hold' }, created_at: '2026-11-19T00:00:00Z' }];
    const r = runPaged((path, page) => (path.includes('/issues/7/events') ? [noise, held][page - 1] : undefined));
    assert.equal(r.code, 1);
    assert.match(r.out, /\| hold: merged while labeled `hold` \|/);
    assert.match(r.out, /1 finding\(s\) in 1 pull request\(s\)\./);
});

test('a list GitHub cuts off, or an answer that is not a list, stops the audit', () => {
    // GET /pulls/{n}/commits ends at 250, so an unsigned commit after that is never seen.
    const commits = (n) => Array.from({ length: n }, () => commit('1111111aaaa', SIGNED));
    const at = (pages) => (path, page) => (path.includes('/pulls/7/commits') ? commits(pages[page - 1]) : undefined);
    const full = runPaged(at([100, 100, 50]));
    assert.equal(full.code, 2);
    assert.match(full.err, /reached 250 items; it cannot be audited in full/);
    assert.equal(runPaged(at([100, 100, 49])).code, 0);

    const odd = runPaged((path) => (path.includes('/statuses') ? { message: 'Server Error' } : undefined));
    assert.equal(odd.code, 2);
    assert.match(odd.err, /unexpected response from repos\/.*\/statuses/);
});

test('the audit asks for merged pull requests with the fields it judges', () => {
    const list = runPaged(() => undefined).calls[0];
    assert.match(list, new RegExp(`^pr list --repo ${REPO} --state merged --limit 500 --search merged:>=2026-11-01 --json `));
    const fields = list.split(' ').at(-1).split(',');
    for (const field of ['number', 'author', 'body', 'mergedAt', 'headRefOid']) assert.ok(fields.includes(field), field);
});

test('--output writes the report to the file and prints nothing', () => {
    const r = runPaged(() => undefined, ['--output', 'report.md']);
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.match(r.files['report.md'], /\| \[#7\]\(.*\) .* \| ok \|/);
});

test('a pull request no agent wrote is counted but gets no row', () => {
    const renovate = pr({ number: 8, author: { login: 'app/renovate', is_bot: true }, body: 'deps' });
    const report = buildReport({ prs: [pr(), renovate], required: REQUIRED, details: { 7: details() } }, '2026-11-01');
    assert.deepEqual(report.rows.map((r) => r.number), [7]);
    assert.equal(report.total, 2);
});

test('only a matching fence closes a code block', () => {
    assert.equal(findSignature('```\nexample\n```\n' + SIG), SIG);
    for (const [name, inner] of [['shorter', '```'], ['other character', '~~~~'], ['info string', '````sh']]) {
        assert.equal(findSignature(`\`\`\`\`\n${inner}\n${SIG}`), null, name);
    }
});

test('parseArgs refuses a missing value and a repo that is not owner/name', () => {
    assert.throws(() => parseArgs(['--repo', REPO, '--since']), /--since needs a value/);
    assert.throws(() => parseArgs(['--repo', REPO]), /--since must be a real date/);
    for (const repo of ['appbox', `${REPO}/pulls`, `x ${REPO}`]) {
        assert.throws(() => parseArgs(['--repo', repo, '--since', '2026-11-01']), /--repo owner\/name/, repo);
    }
});

test('run as a command, the script does the audit and hands back its exit code', () => {
    const script = fileURLToPath(new URL('../ai-audit-report.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [script, '--since', '2026-11-01'], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^ai-audit-report: --repo owner\/name is required/);
});
