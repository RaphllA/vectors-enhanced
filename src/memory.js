const METADATA_KEY = 'world_info';
const GOOGLE_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_GOOGLE_MODEL = 'gemini-2.5-flash';
const DETAIL_RULES = {
    concise: '保持简明扼要，仅保留核心事件与关键转折（约150-300字）',
    brief: '保持简明扼要，仅保留核心事件与关键转折（约150-300字）',
    short: '保持简明扼要，仅保留核心事件与关键转折（约150-300字）',
    normal: '详略得当，保留主要事件、人物关系与必要细节（约300-500字）',
    detailed: '尽量详尽完整，保留关键对话细节、状态变化与因果脉络（约600-1000字）',
    high: '尽量详尽完整，保留关键对话细节、状态变化与因果脉络（约600-1000字）',
    long: '尽量详尽完整，保留关键对话细节、状态变化与因果脉络（约600-1000字）',
};
const DEFAULT_FORMAT = `按时间顺序客观记录关键事件与重要细节，直接陈述事实，不使用XML标签。
- {{length}}
- 保留地点、关键角色与事件脉络`;

function parseMaxTokens(value) {
    if (value == null || value === '') return DEFAULT_MAX_TOKENS;
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 1) throw new Error('最大输出长度配置无效');
    return n;
}

function resolveModel(cfg, fallback = '') {
    const useCustom = Boolean(cfg?.useCustomModel);
    const name = String(useCustom ? (cfg?.customModel ?? '') : cfg?.model || fallback).trim();
    if (!name) throw new Error(useCustom ? '请填写自定义模型名称' : '请先配置模型名称');
    return name;
}

function resolveOpenAiUrl(rawUrl) {
    const text = String(rawUrl ?? '').trim();
    if (!text) throw new Error('请先配置接口地址');
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new Error('接口地址格式无效');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('接口地址仅支持 HTTP/HTTPS');
    if (url.username || url.password || url.search || url.hash) throw Error('请移除地址中的凭据和查询参数');
    const path = url.pathname.replace(/\/+$/, '');
    if (!/\/chat\/completions$/i.test(path)) {
        url.pathname = path ? `${path}/chat/completions` : '/v1/chat/completions';
    }
    return url.toString();
}

function extractCompletionText(data) {
    const content = data?.choices?.[0]?.message?.content;
    let text = '';
    if (typeof content === 'string') {
        text = content;
    } else if (Array.isArray(content)) {
        text = content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
    } else if (typeof data?.choices?.[0]?.text === 'string') {
        text = data.choices[0].text;
    }
    const trimmed = text.trim();
    if (!trimmed) throw new Error('模型返回内容为空');
    return trimmed;
}

function sanitizeName(value) {
    return String(value ?? '')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function buildBaseBookName(ctx) {
    const charName = sanitizeName(ctx?.name2);
    const chatTag = sanitizeName(ctx?.chatId);
    let base = '聊天记忆';
    if (charName && chatTag) {
        base = chatTag.includes(charName) ? `记忆_${chatTag}` : `记忆_${charName}_${chatTag}`;
    } else if (charName || chatTag) {
        base = `记忆_${charName || chatTag}`;
    }
    return base.slice(0, 80).trim() || '聊天记忆';
}

function isValidBook(book) {
    return Boolean(
        book &&
        typeof book === 'object' &&
        book.entries &&
        typeof book.entries === 'object' &&
        !Array.isArray(book.entries),
    );
}

function findEntry(entries, { retryId, chatKey, entryName, content, strict }) {
    for (const [key, item] of Object.entries(entries)) {
        if (!item || typeof item !== 'object') continue;
        const ext = item.extensions;
        const idMatch = ext?.ve2SummaryId === retryId;
        const chatMatch = (ext?.ve2ChatId ?? '') === chatKey;
        if (strict ? idMatch && chatMatch : idMatch || (item.comment === entryName && item.content === content)) {
            return { uid: item.uid ?? key, entry: item };
        }
    }
    return null;
}

export function summaryPrompt(items, memory = {}) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('没有可总结的消息内容');
    const lines = [];
    for (const item of items) {
        const text = String(item?.text ?? '').trim();
        if (!text) continue;
        const tag = item.label || (item.locator != null ? `#${item.locator}` : '');
        const role = item.isUser ? '用户' : '角色';
        lines.push(`${tag ? `[${tag}] ` : ''}${role}: ${text}`);
    }
    if (lines.length === 0) throw new Error('没有可总结的有效正文');
    const detailKey = String(memory?.detailLevel ?? 'normal').toLowerCase();
    const lengthRule = DETAIL_RULES[detailKey] || DETAIL_RULES.normal;
    const rawFormat = String(memory?.summaryFormat ?? '').trim() || DEFAULT_FORMAT;
    const rules = rawFormat.includes('{{length}}')
        ? rawFormat.replaceAll('{{length}}', lengthRule)
        : `${rawFormat}\n- ${lengthRule}`;
    return {
        systemPrompt: `你是剧情记录整理助手。请严格按以下要求用简体中文客观总结对话正文，直接输出总结结果，不要添加额外说明。\n\n${rules}`,
        prompt: `请总结以下对话内容：\n\n${lines.join('\n\n')}`,
        responseLength: parseMaxTokens(memory?.maxTokens),
    };
}

export async function summarize({ items, memory = {}, provider, generate, signal } = {}) {
    signal?.throwIfAborted();
    const { prompt, systemPrompt, responseLength } = summaryPrompt(items, memory);
    const source = memory?.source || 'main';
    if (source === 'main' || source === 'main_api') {
        if (typeof generate !== 'function') throw new Error('未提供主接口生成函数');
        const raw = await generate({ prompt, systemPrompt, responseLength });
        signal?.throwIfAborted();
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text) throw new Error('主接口返回内容为空');
        return text;
    }
    if (source !== 'openai_compatible' && source !== 'google_openai') {
        throw new Error(`不支持的总结来源: ${source}`);
    }
    if (typeof provider !== 'function') throw new Error('未提供外部模型请求函数');
    const fullUrl = source === 'google_openai' ? GOOGLE_OPENAI_URL : resolveOpenAiUrl(memory?.openai_compatible?.url);
    const model =
        source === 'google_openai'
            ? resolveModel(memory?.google_openai, DEFAULT_GOOGLE_MODEL)
            : resolveModel(memory?.openai_compatible);
    const body = {
        model,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: prompt },
        ],
        max_tokens: responseLength,
    };
    const data = await provider(fullUrl, body, signal);
    signal?.throwIfAborted();
    return extractCompletionText(data);
}

export async function writeSummary({ ctx, summary, range, check, createEntry, saveWorldInfo, hashText } = {}) {
    check();
    if (!ctx || typeof ctx !== 'object' || !ctx.chatMetadata || typeof ctx.chatMetadata !== 'object') {
        throw new Error('当前聊天上下文不可用');
    }
    const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
    if (!cleanSummary) throw new Error('总结内容不能为空');
    if (
        !range ||
        !Number.isInteger(range.start) ||
        !Number.isInteger(range.end) ||
        range.start < 0 ||
        range.end < range.start
    ) {
        throw new Error('总结楼层范围无效');
    }
    const saveBook = saveWorldInfo || ctx.saveWorldInfo;
    if (typeof saveBook !== 'function') throw new Error('缺少世界书保存接口');
    if (typeof ctx.loadWorldInfo !== 'function') throw new Error('缺少世界书读取接口');
    if (typeof ctx.saveMetadata !== 'function') throw new Error('缺少元数据保存接口');
    if (typeof createEntry !== 'function') throw new Error('缺少世界书条目创建函数');

    const entryName = range.start === range.end ? `楼层 #${range.start}` : `楼层 #${range.start}-${range.end}`;
    const content = `<history_story>${cleanSummary}</history_story>`;
    const chatKey = String(ctx.chatId ?? '').trim();
    const retryId = `ve2:${range.start}-${range.end}:${cleanSummary.length}:${hashText(cleanSummary)}`;
    const boundName = typeof ctx.chatMetadata[METADATA_KEY] === 'string' ? ctx.chatMetadata[METADATA_KEY].trim() : '';

    let name = boundName;
    let workingData = null;
    let existing = null;
    let isNew = false;
    let bookSaved = false;

    if (boundName) {
        const loaded = await ctx.loadWorldInfo(boundName);
        check();
        if (!ctx.getWorldInfoNames().includes(boundName) || !isValidBook(loaded))
            throw new Error('无法加载已绑定的世界书，请先检查绑定');
        workingData = structuredClone(loaded);
        existing = findEntry(workingData.entries, { retryId, chatKey, entryName, content, strict: false });
        bookSaved = Boolean(existing);
    } else {
        if (typeof ctx.getWorldInfoNames !== 'function') throw new Error('缺少世界书列表接口');
        const rawNames = await ctx.getWorldInfoNames();
        check();
        if (!Array.isArray(rawNames) && !(rawNames instanceof Set)) throw new Error('世界书列表格式无效');
        const nameSet = new Map([...rawNames].map((n) => [n.toLowerCase(), n]));
        const baseName = buildBaseBookName(ctx);
        isNew = true;
        for (let i = 1; i <= 1000; i += 1) {
            const candidate = i === 1 ? baseName : `${baseName} (${i})`;
            if (!nameSet.has(candidate.toLowerCase())) {
                name = candidate;
                workingData = { entries: {} };
                break;
            }
            const probe = await ctx.loadWorldInfo(nameSet.get(candidate.toLowerCase()));
            check();
            if (isValidBook(probe)) {
                const hit = findEntry(probe.entries, { retryId, chatKey, entryName, content, strict: true });
                if (hit) {
                    name = nameSet.get(candidate.toLowerCase());
                    workingData = structuredClone(probe);
                    existing = findEntry(workingData.entries, { retryId, chatKey, entryName, content, strict: true });
                    bookSaved = true;
                    break;
                }
            }
        }
        if (!name) throw new Error('无法生成唯一世界书名称');
    }

    let uid;
    let entry;
    if (existing) {
        ({ uid, entry } = existing);
    } else {
        const nextOrder =
            Object.values(workingData.entries).reduce((m, item) => Math.max(m, Number(item?.order) || 0), 0) + 1;
        check();
        entry = await createEntry(name, workingData);
        check();
        if (!entry || typeof entry !== 'object') throw new Error('创建世界书条目失败');
        entry.comment = entryName;
        entry.content = content;
        entry.key = [entryName];
        entry.addMemo = true;
        entry.constant = true;
        entry.selective = true;
        entry.order = nextOrder;
        entry.position = 1;
        entry.probability = 100;
        entry.useProbability = true;
        entry.extensions = {
            ...(entry.extensions && typeof entry.extensions === 'object' ? entry.extensions : {}),
            ve2SummaryId: retryId,
            ve2ChatId: chatKey,
        };
        uid = entry.uid ?? Object.keys(workingData.entries).find((k) => workingData.entries[k] === entry);
    }

    if (!bookSaved) {
        check();
        await saveBook(name, workingData, true);
        check();
    }

    if (ctx.chatMetadata[METADATA_KEY] !== name) {
        check();
        const hadPrev = Object.prototype.hasOwnProperty.call(ctx.chatMetadata, METADATA_KEY);
        const prevBound = ctx.chatMetadata[METADATA_KEY];
        ctx.chatMetadata[METADATA_KEY] = name;
        try {
            await ctx.saveMetadata();
        } catch (err) {
            if (hadPrev) ctx.chatMetadata[METADATA_KEY] = prevBound;
            else delete ctx.chatMetadata[METADATA_KEY];
            throw err;
        }
        check();
        if (isNew && typeof ctx.updateWorldInfoList === 'function') {
            await ctx.updateWorldInfoList();
            check();
        }
    }

    return { name, uid, entry };
}
