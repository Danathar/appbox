// Holds every heading of every tracked documentation page to a row in
// docs/section-map.txt: `joined:` and the test that opens the page, or `prose:`
// and a reason. The gate accepted in Danathar/atomic-image-builder#805.
//
// It does not prove any sentence true, and a `joined:` row only means the test
// names the page: whether it reads that section is the reviewer's call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const MAP = 'docs/section-map.txt';

// Dated records, machine setup records (hosts/*.md) and correction-memory entries
// are history, not descriptions of the automation. Every other tracked Markdown
// file is a page.
const isPage = (path) => path.endsWith('.md')
    && !/(^|\/)\d{4}-\d{2}-\d{2}[^/]*$/.test(path)
    && !/^hosts\/[^/]+\.md$/.test(path)
    && !(path.startsWith('.claude/memory/') && path !== '.claude/memory/README.md');

// Headings of every level, outside fenced blocks.
const headings = (text) => {
    const found = [];
    let fence = '';
    for (const line of text.split('\n')) {
        const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
        if (marker && !fence) fence = marker;
        else if (marker && marker.startsWith(fence)) fence = '';
        else if (!fence && /^#{1,6} /.test(line)) found.push(line.trimEnd());
    }
    return found;
};

// Page -> heading -> {kind, value}. Lines before the first [page] are comments.
const parseMap = (text) => {
    const pages = new Map();
    let rows;
    let heading;
    text.split('\n').forEach((line, index) => {
        const where = `${MAP}:${index + 1}`;
        if (!line.trim() || (!rows && line.startsWith('#'))) return;
        const row = line.match(/^ {2}(joined|prose): *(\S.*)$/);
        if (heading) {
            assert.ok(row, `${where}: ${heading} has no joined:/prose: line under it`);
            rows.set(heading, { kind: row[1], value: row[2].trim() });
            heading = undefined;
            return;
        }
        const page = line.match(/^\[([^\]]+)\]$/)?.[1];
        if (page) {
            assert.ok(!pages.has(page), `${where}: [${page}] is listed twice`);
            rows = new Map();
            pages.set(page, rows);
            return;
        }
        assert.ok(rows && /^#{1,6} /.test(line), `${where}: cannot place: ${line}`);
        assert.ok(!rows.has(line), `${where}: ${line} is listed twice`);
        heading = line;
    });
    assert.ok(!heading, `${MAP}: ${heading} has no joined:/prose: line under it`);
    return pages;
};

// Whether a test names the page in code, not only in a comment.
const opensPage = (source, page) => {
    const code = source.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*|#)/.test(line)).join('\n');
    return [`'${page}'`, `"${page}"`, `\`${page}\``].some((literal) => code.includes(literal));
};

// The tests CI runs.
const CI_TEST = /^(scripts\/tests\/[^/]+\.test\.mjs|\.claude\/hooks\/tests\/[^/]+\.test\.mjs|tests\/unit\/[^/]+\.bats)$/;
const THIS_TEST = 'scripts/tests/docs-section-map.test.mjs';

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: fileURLToPath(root), encoding: 'utf8' })
    .split('\0').filter(isPage).sort();

test('the readers see headings, rows and joins', () => {
    assert.deepEqual(headings('# T\n## A\n```sh\n# no\n```\n#### B\n##no\n'), ['# T', '## A', '#### B']);
    assert.deepEqual([...parseMap('# c\n\n[a.md]\n# T\n  prose: x\n').get('a.md')],
        [['# T', { kind: 'prose', value: 'x' }]]);
    for (const bad of ['[a.md]\n# T\n## U\n  prose: x\n', '[a.md]\n# T\n', '[a.md]\n# T\n  prose:\n',
        '[a.md]\n[a.md]\n', '# T\n  prose: x\n', '[a.md]\n  prose: x\n']) {
        assert.throws(() => parseMap(bad), undefined, bad);
    }
    assert.ok(opensPage("read('docs/a.md');\n", 'docs/a.md'));
    assert.ok(!opensPage("// read('docs/a.md')\n", 'docs/a.md'));
});

test('the map lists exactly the tracked pages', () => {
    assert.deepEqual([...parseMap(read(MAP)).keys()].sort(), tracked,
        `${MAP} must list every tracked page and no other; add or remove its [page] block`);
});

test('every heading has a row and every row has a heading', () => {
    for (const [page, rows] of parseMap(read(MAP))) {
        const found = headings(read(page));
        // A row is keyed by heading text, so a repeat would share the first one's row.
        assert.deepEqual(found.filter((h, i) => found.indexOf(h) !== i), [], `${page}: repeated headings`);
        assert.deepEqual(found.filter((h) => !rows.has(h)), [], `${page}: headings with no row in ${MAP}`);
        assert.deepEqual([...rows.keys()].filter((h) => !found.includes(h)), [], `${page}: rows for missing headings`);
    }
});

test('every joined: row names a test CI runs that opens the page', () => {
    for (const [page, rows] of parseMap(read(MAP))) {
        for (const [heading, { kind, value }] of rows) {
            if (kind !== 'joined') continue;
            const where = `${page} ${heading}: ${value}`;
            assert.ok(value !== THIS_TEST && CI_TEST.test(value), `${where} is not a test CI runs`);
            assert.ok(existsSync(new URL(value, root)), `${where} does not exist`);
            assert.ok(opensPage(read(value), page), `${where} never opens the page`);
        }
    }
});
