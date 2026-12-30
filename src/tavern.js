import { getDataBankAttachments, getFileAttachment, hideChatMessageRange } from '../../../../chats.js';
import { getSortedEntries, createWorldInfoEntry } from '../../../../world-info.js';
import { getStringHash } from '../../../../utils.js';
import { WebLlmVectorProvider } from '../../../../extensions/vectors/webllm.js';

export { getStringHash as hash, createWorldInfoEntry, hideChatMessageRange };
export const context = () => SillyTavern.getContext();
export const uid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
const web = new WebLlmVectorProvider();

async function post(path, body, signal) {
    const response = await fetch('/api/' + path, {
        method: 'POST',
        headers: context().getRequestHeaders(),
        body: JSON.stringify(body),
        signal,
    });
    if (!response.ok) throw Error(path + ' 请求失败 (HTTP ' + response.status + ')');
    return response;
}

export function cleanUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw Error('请检查服务地址');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw Error('请使用不含凭据和查询参数的 HTTP 服务地址');
    }
    return url.href.replace(/\/$/, '');
}

export const googleUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
export async function provider(url, body, signal) {
    const requests = context().providerRequests;
    url = cleanUrl(url);
    if (!requests.hasKey(url)) throw Error('请在连接设置中绑定 ' + new URL(url).host + ' 的密钥');
    const response = await requests.send({ url, method: body ? 'POST' : 'GET', body, signal });
    if (!response.ok) throw Error('模型请求失败 (HTTP ' + response.status + ')');
    return response.json();
}

export function vectorParams(s) {
    const source = s.source;
    const params = { source };
    if (['ollama', 'vllm', 'koboldcpp'].includes(source)) {
        params.apiUrl =
            s[source + '_url'] ||
            context().textCompletionSettings?.server_urls?.[source] ||
            (source === 'ollama' ? 'http://localhost:11434' : '');
    }
    if (source === 'ollama') params.keep = !!s.ollama_keep;
    if (source !== 'transformers') params.model = s[source + '_model'] || '';
    return params;
}

export function signature(s) {
    const { source, model, apiUrl } = vectorParams(s);
    return String(
        getStringHash(
            JSON.stringify([source, model, apiUrl, s.chunk_size, s.overlap_percent, s.force_chunk_delimiter]),
        ),
    );
}

export function vectorClient(s, expectedModel) {
    const params = vectorParams(s);
    if (!['transformers', 'ollama', 'vllm', 'webllm', 'koboldcpp', 'openai', 'cohere'].includes(s.source))
        throw Error('不支持当前向量来源');
    if ('apiUrl' in params) params.apiUrl = cleanUrl(params.apiUrl);
    if (s.source !== 'transformers' && s.source !== 'koboldcpp' && !params.model.trim()) throw Error('请填写向量模型');
    if (s.source === 'koboldcpp') params.model = expectedModel || '';
    async function api(action, data, signal) {
        signal.throwIfAborted();
        const texts = data.items?.map((x) => x.text) ?? (data.searchText ? [data.searchText] : []);
        const args = { ...data };
        if (texts.length && ['webllm', 'koboldcpp'].includes(params.source)) {
            let vectors;
            if (params.source === 'webllm') vectors = await web.embedTexts(texts, params.model);
            else {
                const result = await (
                    await post('backends/kobold/embed', { items: texts, server: params.apiUrl }, signal)
                ).json();
                if (!result.model || (params.model && params.model !== result.model))
                    throw Error('KoboldCpp 模型已变，请重建任务');
                params.model = result.model;
                vectors = result.embeddings;
            }
            if (
                vectors?.length !== texts.length ||
                !vectors.every((v) => Array.isArray(v) && v.length && v.every(Number.isFinite))
            ) {
                throw Error('嵌入结果无效，请检查模型或减小分块');
            }
            args.embeddings = Object.fromEntries(texts.map((text, i) => [text, vectors[i]]));
        }
        const result = await post('vector/' + action, { ...params, ...args }, signal);
        if (action !== 'insert') return result.json();
    }
    return { api, params };
}

export function files() {
    const map = new Map();
    const add = (f) => {
        if (f?.url) map.set(f.url, f.name || f.url.split('/').at(-1));
    };
    getDataBankAttachments(true).forEach(add);
    for (const msg of context().chat) {
        add(msg.extra?.file);
        msg.extra?.files?.forEach(add);
    }
    return map;
}

export async function lore() {
    const all = await getSortedEntries();
    return all.filter((e) => e.world && e.content && !e.disable);
}

export async function readFile(url) {
    const text = await getFileAttachment(url);
    if (!text?.trim()) throw Error('找不到原文件或文件为空');
    return text;
}

// The standard immediate save does not check HTTP status. Confirm the persisted entry before hiding messages.
export async function saveBook(name, book, verify, check) {
    check();
    await context().saveWorldInfo(name, book, true);
    check();
    await verifyBook(name, verify, check);
}

export async function verifyBook(name, verify, check) {
    const stored = await (await post('worldinfo/get', { name })).json();
    check();
    if (!stored?.entries || !verify(stored)) throw Error('世界书写入未确认，请检查后重试');
}

const cached = new Map();
export function clearCache() {
    cached.clear();
}
const owned = /^ve2_[0-9a-f]{32}$/;
export async function saveMapping(index, signal) {
    const { spans, fingerprints, ...rest } = index;
    const json = JSON.stringify({ spans, fingerprints });
    if (json.length < 8192) return index;
    const reader = new FileReader();
    const encoded = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([json]));
    });
    const { path } = await (await post('files/upload', { name: rest.id + '.json', data: encoded }, signal)).json();
    if (path !== '/user/files/' + rest.id + '.json') throw Error('来源表保存失败');
    return { ...rest, path };
}

export async function mapping(index, signal) {
    if (!owned.test(index.id)) throw Error('索引名称无效');
    if (index.spans && index.fingerprints) return index;
    if (index.path !== '/user/files/' + index.id + '.json') throw Error('来源表地址无效');
    if (cached.has(index.id)) return cached.get(index.id);
    const response = await fetch(index.path, { signal });
    if (!response.ok) throw Error('找不到来源表，请重建任务');
    const value = await response.json();
    if (!Array.isArray(value.spans) || !Array.isArray(value.fingerprints)) throw Error('来源表损坏，请重建任务');
    if (cached.size >= 32) cached.delete(cached.keys().next().value);
    cached.set(index.id, value);
    return value;
}

export async function purgeIndex(index) {
    if (!owned.test(index?.id)) throw Error('仅允许清理 2.0 生成的集合');
    await post('vector/purge', { collectionId: index.id });
    cached.delete(index.id);
    if (index.path === '/user/files/' + index.id + '.json') await post('files/delete', { path: index.path });
}
