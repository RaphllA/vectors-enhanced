import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, resolveTask, repairReason, rebuildSelection, safeExport } from '../src/config.js';
import { selectMessages, splitItem } from '../src/content.js';
import { buildIndex } from '../src/builder.js';
import { retrieve } from '../src/retrieval.js';
import { summarize, writeSummary } from '../src/memory.js';

test('1.x migration is idempotent and preserves explicit values and sparse sources', () => {
    const original = {
        enabled: false,
        rerank_hybrid_alpha: 0,
        overlap_percent: 0,
        custom: { unknown: 1 },
        selected_content: { chat: { tags: 'story,dialogue - think', apply_tags_to_first_message: true } },
        vector_tasks: {
            a_b: [
                {
                    taskId: 'task_1',
                    settings: { chat: { range: { start: 2, end: 9 }, enabled: true } },
                    actualProcessedItems: {
                        chat: [2, 5, 9],
                        files: [],
                        world_info: [
                            { world: 'A', uid: 0 },
                            { world: 'B', uid: 0 },
                        ],
                    },
                },
            ],
        },
    };
    const s = normalize(original);
    assert.deepEqual(normalize(s), s);
    assert.equal(s.enabled, false);
    assert.equal(s.custom.unknown, 1);
    assert.equal(s.rerank_hybrid_alpha, 0);
    assert.equal(s.selected_content.chat.tag_rules.length, 3);
    assert.equal(original.schema, undefined);
    const t = resolveTask(s, { type: 'external', source: 'a_b_task_1' });
    const pick = rebuildSelection(t);
    assert.deepEqual(
        pick.chat.newRanges.map((x) => x.start),
        [2, 5, 9],
    );
    assert.deepEqual(Object.keys(pick.world_info.selected), ['A', 'B']);
    assert.equal(resolveTask(s, { type: 'external', sourceChat: 'missing', sourceTaskId: 'foo' }), null);
});

test('bad legacy tasks do not become empty builds and exports omit credentials', () => {
    const s = normalize({
        rerank_apiKey: 'sample',
        memory: { openai_compatible: { apiKey: 'sample' } },
        vllm_url: 'https://someone:sample@test.invalid/?key=sample',
    });
    assert.ok(!safeExport(s).includes('sample'));
    assert.ok(repairReason({ taskId: 'x', isPartial: true }));
    assert.ok(repairReason({ taskId: 'x', settings: { files: { selected: ['import_placeholder_42.txt'] } } }));
    const task = { type: 'external', taskId: 'x', sourceChat: 'A', sourceTaskId: 'x' };
    assert.equal(resolveTask({ vector_tasks: { A: [task] } }, task), null);
    assert.throws(() => normalize({ vector_tasks: 'invalid' }));
});

test('first message policy, user text, hidden floors, regex and blacklist', () => {
    const c = normalize({ selected_content: { chat: { enabled: true, tags: 'story - think' } } }).selected_content.chat;
    const messages = [
        { mes: 'intro' },
        { mes: '<story id="3">hello<think>no</think>!</story>{story|ok}' },
        { mes: '<story>hidden</story>', is_system: true },
        { mes: 'user', is_user: true },
    ];
    let items = selectMessages(messages, c, ['ok']);
    assert.deepEqual(
        items.map((x) => x.text),
        ['intro', 'hello!', 'user'],
    );
    c.apply_tags_to_first_message = true;
    c.include_hidden = true;
    c.tag_rules.push({ type: 'regex_exclude', value: '!', enabled: true });
    assert.deepEqual(
        selectMessages(messages, c, ['ok']).map((x) => x.text),
        ['hello', 'hidden', 'user'],
    );
    c.tag_rules.push({ type: 'regex_include', value: '[', enabled: true });
    assert.throws(() => selectMessages(messages, c));
});

test('overlap honors zero and the last chunk never repeats', () => {
    const chunks = (overlap_percent) => [
        ...splitItem({ kind: 'chat', text: '字'.repeat(185) }, { chunk_size: 100, overlap_percent }),
    ];
    assert.deepEqual(
        chunks(0).map((x) => x.length),
        [100, 85],
    );
    assert.deepEqual(
        chunks(10).map((x) => x.length),
        [100, 95],
    );
    const text = '🍂'.repeat(20);
    const parts = [...splitItem({ kind: 'chat', text }, { chunk_size: 7, overlap_percent: 0 })];
    assert.equal(parts.join(''), text);
    assert.ok(parts.every((x) => x.isWellFormed()));
    assert.deepEqual(
        [...splitItem({ kind: 'file', text: '第一章 风\n甲\n第二章 雨\n乙' }, {})],
        ['第一章 风\n甲', '第二章 雨\n乙'],
    );
    assert.deepEqual([...splitItem({ kind: 'chat', text: '甲***乙' }, { force_chunk_delimiter: '***' })], ['甲', '乙']);
});

const hash = (str) => [...str].reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 0);
const build = {
    id: 'new',
    hash,
    settings: { chunk_size: 100, overlap_percent: 0 },
    items: [{ kind: 'chat', locator: '0', label: '#0', text: 'x'.repeat(185) }],
};
test('publish only after matching hashes and count, with compact spans', async () => {
    let saved = [];
    const api = async (action, body) => {
        if (action === 'insert') saved.push(...body.items);
        if (action === 'list') return saved.map((x) => x.hash).reverse();
    };
    const out = await buildIndex({ ...build, api });
    assert.equal(out.itemCount, 2);
    assert.deepEqual(out.spans, [[0, 'chat', '0', '#0']]);
    assert.deepEqual(
        saved.map((x) => x.text.length),
        [100, 85],
    );
    assert.ok(!JSON.stringify(out).includes('xxxxx'));
    await assert.rejects(buildIndex({ ...build, api: async () => [1, 1] }));
    await assert.rejects(buildIndex({ ...build, api, hash: () => 1 }));
    await assert.rejects(buildIndex({ ...build, api, items: [] }));
});

test('stops before next batch or commit when cancelled', async () => {
    const controller = new AbortController();
    const calls = [];
    const api = async (action) => {
        calls.push(action);
        controller.abort();
    };
    await assert.rejects(
        buildIndex({ ...build, settings: { ...build.settings, batch_size: 1 }, api, signal: controller.signal }),
        { name: 'AbortError' },
    );
    assert.deepEqual(calls, ['insert']);
});

const query = {
    chat: [{ mes: 'q' }],
    settings: { ...normalize(), max_results: 2, token_budget: 1000, template: '{{text}}' },
    collections: ['a', 'b'].map((id) => ({ id, name: id, spans: [[0, 'chat', id, '#0']] })),
    countTokens: async (t) => t.length,
    contextSize: 1000,
    api: async () => ({
        a: {
            metadata: [
                { index: 0, text: 'X' },
                { index: 1, text: 'Z' },
            ],
        },
        b: { metadata: [{ index: 0, text: 'Y' }] },
    }),
};
const rerank = { ...query, settings: { ...query.settings, rerank_enabled: true, rerank_top_n: 1 } };
test('one multi-query and no scores invented; empty input performs no request', async () => {
    let n = 0;
    const api = async (action, body) => {
        n++;
        assert.equal(action, 'query-multi');
        assert.equal(body.topK, 2);
        assert.deepEqual(body.collectionIds, ['a', 'b']);
        return {
            b: {
                metadata: [
                    { index: 1, text: 'B' },
                    { index: 0, text: 'A' },
                ],
            },
        };
    };
    const result = await retrieve({ ...query, api, collections: [...query.collections, query.collections[0]] });
    assert.deepEqual(
        result.items.map((i) => i.text),
        ['A', 'B'],
    );
    assert.ok(!('score' in result.items[0]));
    assert.equal((await retrieve({ ...query, api, chat: [] })).text, '');
    assert.equal(n, 1);
});
test('partial rerank results are mapped by index and not array offset', async () => {
    const res = await retrieve({
        ...rerank,
        provider: async (url, body) => {
            assert.deepEqual(body.documents, ['X', 'Y', 'Z']);
            return { results: [{ index: 2, relevance_score: 0.99 }] };
        },
    });
    assert.deepEqual(
        res.items.map((i) => i.text),
        ['Z'],
    );
    assert.equal(res.items[0].score, 0.99);
    assert.ok(res.reranked);
});
test('malformed rerank falls back to per-group rotation; budget remains strict', async () => {
    const res = await retrieve({ ...rerank, provider: async () => ({ results: [{ index: 3, score: 1 }] }) });
    assert.ok(res.warning);
    assert.deepEqual(
        res.items.map((x) => x.text),
        ['X', 'Y'],
    );
    const tiny = await retrieve({ ...query, contextSize: 2 });
    assert.equal(tiny.text, '');
    assert.equal(tiny.tokens, 0);
});

test('external summary never sends settings or legacy keys, checks for empty text', async () => {
    const args = {
        items: [{ text: 'test' }],
        memory: {
            source: 'openai_compatible',
            openai_compatible: { url: 'https://example.invalid/v1', model: 'test', apiKey: 'old-value' },
        },
    };
    const result = await summarize({
        ...args,
        provider: async (url, data) => {
            assert.equal(url, 'https://example.invalid/v1/chat/completions');
            assert.ok(!JSON.stringify(data).includes('old-value'));
            return { choices: [{ message: { content: 'summary' } }] };
        },
    });
    assert.equal(result, 'summary');
    await assert.rejects(summarize({ ...args, provider: async () => ({}) }));
});

test('world info save is ordered, repeatable and rejects stale writes', async () => {
    const names = [],
        books = {},
        order = [];
    const ctx = {
        name2: 'test',
        chatId: 'demo',
        chatMetadata: {},
        getWorldInfoNames: () => names,
        loadWorldInfo: async (name) => books[name],
        saveWorldInfo: async (name, book) => {
            books[name] = book;
            names.push(name);
            order.push('book');
        },
        saveMetadata: async () => order.push('chat'),
        updateWorldInfoList: async () => {},
    };
    const args = {
        ctx,
        summary: 'ok',
        range: { start: 0, end: 3 },
        check() {},
        createEntry: (name, book) => (book.entries[0] = { uid: 0 }),
        hashText: hash,
    };
    await writeSummary(args);
    await writeSummary(args);
    assert.deepEqual(order, ['book', 'chat']);
    await assert.rejects(
        writeSummary({
            ...args,
            check() {
                throw Error('stale');
            },
        }),
    );
    assert.deepEqual(order, ['book', 'chat']);
});
