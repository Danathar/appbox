// Workflows that people start with a comment, a review or a label
// (.github/workflows/claude.yml and ai-fix.yml). Most such events are not
// requests, and the job's `if:` skips them. A concurrency group holds one
// running and one pending run, and a newer run replaces the pending one even
// with cancel-in-progress false. A skipped run in the same group as a waiting
// request therefore cancels it without a word.
//
// The rule checked here: in such a workflow the only `concurrency:` is at the
// top level, the workflow has one job, and the group is
//
//   ${{ (<the job's if:>) && format('<name>-{0}', <number>) || github.run_id }}
//
// so a run that will be skipped gets a group nothing else can join.
//
// The workflow is read as text with comments stripped (yamlCode, the same
// reader scripts/check-policies.mjs uses), so the repository needs no YAML
// dependency for this.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workflowJobs, yamlCode } from '../check-policies.mjs';

const dir = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const read = (name) => readFileSync(`${dir}${name}`, 'utf8');
const workflows = readdirSync(dir).filter((n) => /\.ya?ml$/.test(n));

const lines = (text) => yamlCode(text).filter((l) => l.trim() !== '');
const indentOf = (l) => l.match(/^\s*/)[0].length;

/** The lines nested under the key at line `at`. */
function under(code, at) {
    const out = [];
    for (let j = at + 1; j < code.length && indentOf(code[j]) > indentOf(code[at]); j++) out.push(code[j]);
    return out;
}

/** The value of the key at line `at`, inline or block scalar, on one line. */
function scalar(code, at) {
    const inline = code[at].slice(code[at].indexOf(':') + 1).trim();
    const text = /^[>|][+-]?$/.test(inline) ? under(code, at).join(' ') : inline;
    return text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
}

const COMMENT_EVENTS = /\b(?:issue_comment|pull_request_review_comment|pull_request_review|commit_comment|discussion_comment)\b/;

/** Does a comment, a review or a label start this workflow? */
function startedByRequestEvents(code) {
    const at = code.findIndex((l) => /^["']?on["']?\s*:/.test(l));
    assert.notEqual(at, -1, 'workflow has no top-level on:');
    const body = under(code, at);
    const on = [code[at], ...body].join('\n');
    if (COMMENT_EVENTS.test(on)) return true;
    // `on: issues` or `on: [pull_request]`: no types, so only the defaults.
    if (/:\s*\S/.test(code[at])) return /\b(?:issues|discussion)\b/.test(code[at]);
    return body.some((l, i) => {
        const event = l.match(/^\s+(?:-\s+)?(issues|discussion|pull_request|pull_request_target)\b/)?.[1];
        if (!event) return false;
        const config = under(body, i).join(' ');
        if (/\btypes\s*:/.test(config)) return /\b(?:un)?labeled\b/.test(config);
        // Without types, issues and discussion include labeled; pull_request does not.
        return event === 'issues' || event === 'discussion';
    });
}

/** Why a skipped run could join a waiting request's group, or [] if none can. */
function violations(text) {
    const code = lines(text);
    if (!startedByRequestEvents(code)) return [];
    const keys = code.flatMap((l, i) => (/^\s*concurrency\s*:/.test(l) ? [i] : []));
    if (keys.length === 0) return [];
    if (keys.length > 1 || indentOf(code[keys[0]]) !== 0) return ['concurrency must appear once, at the top level'];
    const jobs = workflowJobs(code);
    if (jobs.length !== 1) return [`expected one job, found ${jobs.length}`];
    const body = under(code, jobs[0].line);
    const ifAt = body.findIndex((l) => indentOf(l) === indentOf(body[0]) && /^\s*if\s*:/.test(l));
    if (ifAt === -1) return ['the job has no if: to repeat in the group'];
    const condition = scalar(body, ifAt);
    const section = under(code, keys[0]);
    const groupAt = section.findIndex((l) => /^\s*group\s*:/.test(l));
    if (groupAt === -1) return ['concurrency has no group:'];
    const group = scalar(section, groupAt);
    const prefix = `\${{ (${condition}) && format(`;
    if (!group.startsWith(prefix) || !/^'[\w-]+-\{0\}', [^()]+\) \|\| github\.run_id \}\}$/.test(group.slice(prefix.length))) {
        return ["group must be ${{ (<the job's if:>) && format('<name>-{0}', <number>) || github.run_id }}"];
    }
    return [];
}

test('the scan finds both request workflows and their concurrency', () => {
    // Guard the guard: the check below passes if nothing is recognized.
    const found = workflows.filter((n) => {
        const code = lines(read(n));
        return startedByRequestEvents(code) && code.some((l) => /^concurrency\s*:/.test(l));
    });
    for (const name of ['ai-fix.yml', 'claude.yml']) assert.ok(found.includes(name), `${name} not in ${found}`);
});

test('no skipped comment, review or label run can join a waiting request', () => {
    assert.deepEqual(workflows.flatMap((n) => violations(read(n)).map((v) => `${n}: ${v}`)), []);
});

const IF = "github.event.sender.type != 'Bot' && contains(github.event.comment.body, '@claude')";
const GUARDED = `\${{ (${IF}) && format('x-{0}', github.event.issue.number) || github.run_id }}`;
const sample = ({ on = '  issue_comment:\n    types: [created]', group = GUARDED, condition = IF, job = '' } = {}) =>
    `on:\n${on}\nconcurrency:\n  group: >-\n    ${group}\n  cancel-in-progress: false\njobs:\n  a:\n    if: >-\n      ${condition}\n    runs-on: ubuntu-latest\n${job}`;

test('a guarded group passes, however it is wrapped', () => {
    assert.deepEqual(violations(sample()), []);
    assert.deepEqual(violations(sample({ group: GUARDED.replace('(github', '(\n      github').replace("')) &&", "')\n    ) &&") })), []);
});

test('a group that skipped runs can join is reported', () => {
    const bad = {
        'keyed on the number only': sample({ group: 'x-${{ github.event.issue.number }}' }),
        'condition narrower in the job': sample({ condition: `${IF} && github.event.issue.pull_request` }),
        'condition narrower in the group': sample({ group: GUARDED.replace(" != 'Bot' && contains", " != 'Bot' || contains") }),
        'extra alternative after the condition': sample({ group: GUARDED.replace(') && format', ') || true && format') }),
        'shared fallback': sample({ group: GUARDED.replace('github.run_id', "'x'") }),
        'job-level concurrency too': sample({ job: '    concurrency: x\n' }),
        'a second job': sample({ job: '  b:\n    runs-on: ubuntu-latest\n' }),
        'shorthand': 'on: issue_comment\nconcurrency: x\njobs:\n  a:\n    runs-on: ubuntu-latest\n',
    };
    for (const [name, text] of Object.entries(bad)) assert.equal(violations(text).length, 1, name);
});

test('which triggers count as comment or label triggers', () => {
    const counts = (on) => startedByRequestEvents(lines(on));
    for (const on of [
        'on: issue_comment',
        'on: [push, pull_request_review]',
        'on: issues',
        'on:\n  pull_request_review_comment:\n    types: [created]',
        'on:\n  issues:',
        'on:\n  - issues',
        'on:\n  pull_request:\n    types: [labeled]',
        'on:\n  pull_request_target:\n    types:\n      - opened\n      - unlabeled',
    ]) assert.ok(counts(on), on);
    for (const on of [
        'on: [push, pull_request]',
        'on:\n  pull_request:\n    branches: [main]',
        'on:\n  pull_request:\n    types: [opened, edited]',
        'on:\n  issues:\n    types: [opened]',
        'on:\n  schedule:\n    - cron: "1 1 * * *"',
    ]) assert.ok(!counts(on), on);
});

test('a refused AI fix request still has its label cleared', () => {
    // The auth step is skipped after a refusal, so its output is empty, not
    // 'true'. Only 'false' (no credential) keeps the label.
    const code = lines(read('ai-fix.yml'));
    const at = code.findIndex((l) => /-\s+name: Clear the request label$/.test(l));
    assert.notEqual(at, -1, 'ai-fix.yml has no "Clear the request label" step');
    const step = under(code, at);
    assert.equal(
        scalar(step, step.findIndex((l) => /^\s+if\s*:/.test(l))),
        "always() && steps.auth.outputs.configured != 'false' && (github.event_name == 'issues' || github.event_name == 'pull_request')",
    );
});
