// Join tests: what the documentation says about the required checks, the agent
// audit, the workflows and the update notifications, compared with the files
// that decide it (#304).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// The text under one heading, up to the next heading of any level. A `#` line
// inside a fenced block is not a heading.
const section = (path, heading) => {
    const out = [];
    let inside = false;
    let fence = '';
    for (const line of read(path).split('\n')) {
        const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
        if (marker && !fence) fence = marker;
        else if (marker && marker.startsWith(fence)) fence = '';
        else if (!fence && /^#{1,6} /.test(line)) {
            if (inside) break;
            inside = line === heading;
            continue;
        }
        if (inside) out.push(line);
    }
    assert.ok(out.length, `${path}: no text under ${heading}`);
    return out.join('\n');
};

const tableRows = (text) => text.split('\n').filter((line) => line.startsWith('|'))
    .map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim()));

const required = JSON.parse(read('.github/rulesets/main.json')).rules
    .find((rule) => rule.type === 'required_status_checks')
    .parameters.required_status_checks.map((check) => check.context);

test('sections about merging name every required check', () => {
    assert.ok(required.length, 'the ruleset requires no checks');
    const sections = [
        ['AGENTS.md', '## Running the checks'],
        ['.claude/skills/run-checks/SKILL.md', '# run-checks'],
        ['docs/agent-boundaries.md', '## No human-merge gate'],
        ['docs/ai-ops-runbook.md', '# AI operations runbook'],
        ['docs/ai-ops-runbook.md', '## Workflows'],
        ['docs/multi-agent.md', '## Rule 1: `main` is live'],
        ['docs/multi-agent.md', '## What decides that a change lands'],
        ['docs/quality.md', '# Quality dashboard'],
        ['docs/review-rubric.md', '# PR review rubric'],
        ['docs/risk-tiers.md', '# Change risk tiers'],
        ['docs/security/SECURITY-AI.md', '## Why appbox is a high-value target'],
        ['docs/security/SECURITY-AI.md', '## 5. Workflow tokens and CI'],
        ['docs/security/SECURITY-AI.md', '## 6. What agents must never do'],
    ];
    for (const [path, heading] of sections) {
        const text = section(path, heading);
        for (const name of required) {
            assert.ok(text.includes(`\`${name}\``), `${path} ${heading}: does not name ${name}`);
        }
    }
});

test('the Signals table marks exactly the ruleset checks as required', () => {
    const [header, , ...rows] = tableRows(section('docs/quality.md', '## Signals'));
    const column = header.indexOf('Blocks merge');
    assert.ok(column >= 0, 'no "Blocks merge" column');
    const named = [];
    for (const row of rows) {
        const cell = row[column];
        const own = cell.match(/required check `([^`]+)`/)?.[1];
        const through = cell.match(/through `([^`]+)`/)?.[1];
        if (cell.startsWith('yes')) {
            assert.ok(own || through, `${row[0]}: blocks merge but names no check`);
            if (through) assert.ok(required.includes(through), `${row[0]}: ${through} is not required`);
            if (own) named.push(own);
        } else {
            assert.ok(cell.startsWith('no') && !own, `${row[0]}: unreadable cell: ${cell}`);
        }
    }
    assert.deepEqual(named.sort(), [...required].sort());
});

test('each audit description names every rule the audit reports', () => {
    const rules = [...new Set([...read('scripts/ai-audit-report.mjs').matchAll(/rule: '([a-z-]+)'/g)]
        .map((match) => match[1]))].sort();
    assert.ok(rules.length, 'no audit rules found in the script');
    const auditRow = (path, heading) => tableRows(section(path, heading))
        .find((row) => row.some((cell) => cell.includes('agent-audit.yml')))?.join(' ');
    const item = section('docs/agent-tasks/README.md', '## Following one change end to end')
        .split(/\n(?=- |\S|\n)/).find((block) => block.startsWith('- **Audit.**'));
    const descriptions = {
        'docs/quality.md': auditRow('docs/quality.md', '## Signals'),
        'docs/ai-ops-runbook.md': auditRow('docs/ai-ops-runbook.md', '## Workflows'),
        'docs/agent-tasks/README.md': item,
    };
    for (const [path, text] of Object.entries(descriptions)) {
        assert.ok(text, `${path}: no audit description`);
        // A rule is written as `name` (what it means).
        const listed = [...text.replace(/\s+/g, ' ').matchAll(/`([a-z-]+)` \(/g)].map((match) => match[1]);
        assert.deepEqual(listed.sort(), rules, path);
    }
});

// The signing key belongs to the production-signing environment, which only
// main can use. A repository secret is readable from every branch (#344).
test('no page stores the signing key as a repository secret', () => {
    const pages = readdirSync(root, { recursive: true })
        .filter((path) => path.endsWith('.md') && !/(^|\/)(\.git|node_modules)\//.test(path));
    assert.ok(pages.includes('docs/ai-ops-runbook.md'), 'pages not found');
    for (const path of pages) {
        const text = read(path).replace(/\s+/g, ' ');
        for (const [command] of text.matchAll(/gh secret set SIGNING_SECRET[^`<]*/g)) {
            assert.match(command, /(--env[ =]|-e )production-signing\b/, `${path}: ${command}`);
        }
        assert.doesNotMatch(text, /SIGNING_SECRET`? repo(sitory)? secret/, path);
    }
});

test('the runbook table lists exactly the workflow files', () => {
    const listed = tableRows(section('docs/ai-ops-runbook.md', '## Workflows'))
        .map((row) => row[0].match(/^`([^`]+\.ya?ml)`$/)?.[1]).filter(Boolean);
    const files = readdirSync(new URL('.github/workflows/', root)).filter((name) => /\.ya?ml$/.test(name));
    assert.deepEqual(listed.sort(), files.sort());
});

test('the README update table names every critical notification the update script sends', () => {
    const titles = [...read('host/appbox-update').matchAll(/notify -u critical "([^"]+)"/g)].map((match) => match[1]);
    assert.ok(titles.length, 'no critical notifications found in the update script');
    const table = section('README.md', '## How updates reach you');
    for (const title of titles) {
        assert.ok(table.includes(`"${title}"`), `README update table does not name "${title}"`);
    }
});
