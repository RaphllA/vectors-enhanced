const KIND_ORDER = Object.freeze({ world_info: 0, file: 1, chat: 2 });
const DEFAULT_TAGS = Object.freeze({
    world_info: 'world_part',
    file: 'databank',
    chat: 'past_chat',
});

function emptyResult(query = '') {
    return { text: '', query, items: [], candidates: 0, tokens: 0, warning: '', reranked: false };
}

function toPositiveInt(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toFiniteNumber(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function normalizeCollections(collections) {
    if (!Array.isArray(collections)) return [];
    const seen = new Set();
    const out = [];
    for (const col of collections) {
        const id = typeof col?.id === 'string' ? col.id.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
            id,
            name: typeof col.name === 'string' && col.name ? col.name : id,
            spans: Array.isArray(col.spans) ? col.spans : [],
        });
    }
    return out;
}

function buildQuery(chat, settings) {
    if (!Array.isArray(chat) || chat.length === 0) return { query: '', searchText: '' };
    const rawLimit = settings.query_messages;
    const limit = rawLimit === undefined || rawLimit === null ? 3 : Math.floor(Number(rawLimit));
    if (!Number.isFinite(limit) || limit <= 0) return { query: '', searchText: '' };
    const query = chat
        .slice(-limit)
        .map((m) => (typeof m?.mes === 'string' ? m.mes : ''))
        .join('\n')
        .trim();
    if (!query) return { query: '', searchText: '' };
    const tpl =
        typeof settings.query_instruction_template === 'string' ? settings.query_instruction_template.trim() : '';
    const searchText = settings.query_instruction_enabled && tpl ? `Instruct: ${tpl}\nQuery:${query}` : query;
    return { query, searchText };
}

function resolveSpan(spans, chunkIndex, fallback) {
    if (spans.length === 0) return fallback;
    let lo = 0;
    let hi = spans.length - 1;
    let match = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const start = Number(spans[mid]?.[0]);
        if (Number.isFinite(start) && start <= chunkIndex) {
            match = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (match < 0) return fallback;
    const [, kind, locator, label] = spans[match];
    return {
        kind: Object.hasOwn(KIND_ORDER, kind) ? kind : fallback.kind,
        locator: typeof locator === 'string' && locator ? locator : fallback.locator,
        label: typeof label === 'string' ? label : '',
    };
}

function dedupItems(items) {
    const result = [];
    const positions = new Map();
    for (const item of items) {
        const key = `${item.kind}\0${item.locator}\0${item.text}`;
        const pos = positions.get(key);
        if (pos === undefined) {
            positions.set(key, result.length);
            result.push(item);
        } else if (item.index < result[pos].index) {
            result[pos] = item;
        }
    }
    return result;
}

function collectCandidates(rawGroups, collections) {
    if (!rawGroups || typeof rawGroups !== 'object') return [];
    const groups = [];
    let maxLen = 0;
    for (let c = 0; c < collections.length; c++) {
        const col = collections[c];
        const metaList = rawGroups[col.id]?.metadata;
        if (!Array.isArray(metaList) || metaList.length === 0) continue;
        const fallback = { kind: 'chat', locator: col.id, label: '' };
        const items = [];
        for (const meta of metaList) {
            if (!meta || typeof meta.text !== 'string' || !meta.text.trim()) continue;
            const idx = Number(meta.index);
            if (!Number.isFinite(idx)) continue;
            const span = resolveSpan(col.spans, idx, fallback);
            items.push({
                kind: span.kind,
                locator: span.locator,
                label: span.label,
                collection: col.name,
                collectionOrder: c,
                index: idx,
                text: meta.text,
            });
        }
        const unique = dedupItems(items);
        if (unique.length > 0) {
            groups.push(unique);
            if (unique.length > maxLen) maxLen = unique.length;
        }
    }
    const interleaved = [];
    for (let i = 0; i < maxLen; i++) {
        for (const group of groups) {
            if (i < group.length) interleaved.push(group[i]);
        }
    }
    return interleaved;
}

function parseRerankResults(data, candidates) {
    if (!data || !Array.isArray(data.results) || data.results.length === 0) return null;
    const seen = new Set();
    const scored = [];
    for (const entry of data.results) {
        if (!entry || typeof entry !== 'object') return null;
        const idx = entry.index;
        if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length || seen.has(idx)) return null;
        const score = entry.relevance_score ?? entry.score;
        if (typeof score !== 'number' || !Number.isFinite(score)) return null;
        seen.add(idx);
        scored.push({ ...candidates[idx], score, _rank: idx });
    }
    scored.sort((a, b) => b.score - a.score || a._rank - b._rank);
    return scored;
}

async function applyRerank(candidates, query, settings, provider, k, signal) {
    const rerankTopN = toPositiveInt(settings.rerank_top_n, k);
    const url = typeof settings.rerank_url === 'string' ? settings.rerank_url.trim() : '';
    if (!url || typeof provider !== 'function') {
        return { items: candidates.slice(0, k), warning: '重排服务未配置，已按各库名次轮流取用', reranked: false };
    }
    if (candidates.reduce((n, x) => n + x.text.length, query.length) > 120000) {
        return { items: candidates.slice(0, k), warning: '候选文本超过重排上限，已采用初筛结果', reranked: false };
    }
    const body = {
        model: typeof settings.rerank_model === 'string' ? settings.rerank_model : '',
        query,
        documents: candidates.map((c) => c.text),
        top_n: Math.min(candidates.length, rerankTopN),
    };
    if (settings.rerank_deduplication_enabled && typeof settings.rerank_deduplication_instruction === 'string') {
        const instruct = settings.rerank_deduplication_instruction.trim();
        if (instruct) body.instruct = instruct;
    }
    let data;
    try {
        data = await provider(url, body, signal);
    } catch (err) {
        if (signal?.aborted) throw err;
        const detail = err.name === 'TimeoutError' ? '超时' : '';
        return {
            items: candidates.slice(0, k),
            warning: `重排请求失败${detail}，已按各库名次轮流取用`,
            reranked: false,
        };
    }
    signal?.throwIfAborted();
    const scored = parseRerankResults(data, candidates);
    if (!scored) {
        return { items: candidates.slice(0, k), warning: '重排返回结果无效，已按各库名次轮流取用', reranked: false };
    }
    return { items: scored.slice(0, Math.min(k, rerankTopN)), warning: '', reranked: true };
}

function sanitizeTag(raw, fallback) {
    if (typeof raw !== 'string') return fallback;
    const cleaned = raw
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[^A-Za-z0-9_.-]/g, '')
        .replace(/^[^A-Za-z_]+/, '');
    return cleaned || fallback;
}

function sortForFormat(items) {
    return [...items].sort(
        (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.collectionOrder - b.collectionOrder || a.index - b.index,
    );
}

function formatPrompt(orderedItems, settings, render) {
    const tags = settings.content_tags && typeof settings.content_tags === 'object' ? settings.content_tags : {};
    const blocks = [];
    for (const kind of ['world_info', 'file', 'chat']) {
        const group = orderedItems.filter((item) => item.kind === kind);
        if (group.length === 0) continue;
        const tag = sanitizeTag(tags[kind], DEFAULT_TAGS[kind]);
        blocks.push(`<${tag}>\n${group.map((item) => item.text).join('\n\n')}\n</${tag}>`);
    }
    const template = typeof settings.template === 'string' && settings.template ? settings.template : '{{text}}';
    return String(render(template, { text: blocks.join('\n\n') }) ?? '');
}

async function fitBudget(prioritized, settings, contextSize, countTokens, render, signal) {
    if (prioritized.length === 0) return { items: [], text: '', tokens: 0 };
    if (typeof countTokens !== 'function') throw new Error('缺少必需的 token 计数函数');
    const budget = toPositiveInt(settings.token_budget, 0);
    const ctxLimit = toPositiveInt(contextSize, 0);
    const limit = budget && ctxLimit ? Math.min(budget, ctxLimit) : budget || ctxLimit || Infinity;

    const measure = async (slice) => {
        signal?.throwIfAborted();
        const ordered = sortForFormat(slice);
        const text = formatPrompt(ordered, settings, render);
        const tokens = Number(await countTokens(text));
        signal?.throwIfAborted();
        if (!Number.isFinite(tokens) || tokens < 0) throw new Error('token 计数结果无效');
        return { items: ordered, text, tokens };
    };

    const full = await measure(prioritized);
    if (full.tokens <= limit) return full;

    let lo = 1;
    let hi = prioritized.length - 1;
    let best = { items: [], text: '', tokens: 0 };
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const attempt = await measure(prioritized.slice(0, mid));
        if (attempt.tokens <= limit) {
            best = attempt;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

function toPublicItem(item, reranked) {
    const out = {
        kind: item.kind,
        label: item.label,
        collection: item.collection,
        index: item.index,
        text: item.text,
    };
    if (reranked && typeof item.score === 'number') out.score = item.score;
    return out;
}

export async function retrieve({
    chat,
    settings = {},
    collections,
    api,
    provider,
    countTokens,
    substitute,
    signal,
    contextSize,
} = {}) {
    signal?.throwIfAborted();
    const cfg = settings && typeof settings === 'object' ? settings : {};
    const cols = normalizeCollections(collections);
    const { query, searchText } = buildQuery(chat, cfg);
    const rawMax = Math.min(50, cfg.max_results ?? 10);
    const k = rawMax === undefined || rawMax === null ? 10 : Math.floor(Number(rawMax));
    if (cols.length === 0 || !query || !Number.isFinite(k) || k <= 0) return emptyResult();
    if (typeof api !== 'function') throw new Error('缺少必需的查询接口 api');
    if (substitute !== undefined && typeof substitute !== 'function') throw new Error('substitute 必须为函数');
    const render = substitute || ((tpl, vars) => String(tpl).replaceAll('{{text}}', vars.text));

    const alpha = toFiniteNumber(cfg.rerank_hybrid_alpha, 1);
    const useRerank = Boolean(cfg.rerank_enabled) && alpha > 0;
    const topK = useRerank ? Math.max(k, Math.min(3 * k, 150)) : k;
    const threshold = toFiniteNumber(cfg.score_threshold, 0);

    const rawGroups = await api(
        'query-multi',
        {
            collectionIds: cols.map((c) => c.id),
            searchText,
            topK,
            threshold,
        },
        signal,
    );
    signal?.throwIfAborted();

    const candidates = collectCandidates(rawGroups, cols);
    if (candidates.length === 0) return emptyResult(query);

    const {
        items: prioritized,
        warning,
        reranked,
    } = useRerank
        ? await applyRerank(candidates, query, cfg, provider, k, signal)
        : { items: candidates.slice(0, k), warning: '', reranked: false };

    const fitted = await fitBudget(prioritized, cfg, contextSize, countTokens, render, signal);
    return {
        text: fitted.text,
        query,
        items: fitted.items.map((item) => toPublicItem(item, reranked)),
        candidates: candidates.length,
        tokens: fitted.tokens,
        warning: warning || (!fitted.items.length ? '首条内容超出注入预算' : ''),
        reranked,
    };
}
