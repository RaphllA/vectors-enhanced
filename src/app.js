import { KEY, tasksFor, rebuildSelection, selection, setTasks } from './config.js';
import {
    context,
    hash,
    hideChatMessageRange,
    createWorldInfoEntry,
    provider,
    saveBook,
    verifyBook,
    clearCache,
    vectorClient,
    purgeIndex,
    googleUrl,
} from './tavern.js';
import { collect, newItems, publish, activeCollections, describe, retire, worldItem } from './tasks.js';
import { selectMessages, splitItem } from './content.js';
import { retrieve } from './retrieval.js';
import { summarize, writeSummary } from './memory.js';

const PROMPT = 'vectors_enhanced_context';
const expired = () => new DOMException('任务已取消', 'AbortError');
export const chatId = () => context().getCurrentChatId();
export const download = (name, text) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export function summaryProgress() {
    return context().chatMetadata?.extensions?.[KEY]?.lastSummarizedFloor;
}

export async function setProgress(value) {
    const metadata = context().chatMetadata;
    metadata.extensions ??= {};
    metadata.extensions[KEY] ??= {};
    metadata.extensions[KEY].lastSummarizedFloor = value;
    await context().saveMetadata();
}

function boundProvider(s, type) {
    return async (url, body, signal) => {
        const host = new URL(url).host.toLowerCase();
        if (s.boundHosts?.[type] !== host) throw Error('请先确认连接的密钥归属');
        return provider(url, body, signal);
    };
}

export function serviceUrl(s, type) {
    if (type === 'rerank') return s.rerank_url;
    return s.memory.source === 'google_openai' ? googleUrl : s.memory.openai_compatible.url;
}

export class App {
    constructor(settings) {
        this.s = settings;
        this.epoch = 0;
    }

    save() {
        this.cancelQuery();
        context().saveSettingsDebounced();
        this.ui?.status();
    }

    cancelQuery() {
        this.query?.abort();
        this.query = null;
        this.last = null;
        const s = this.s;
        context().setExtensionPrompt(PROMPT, '', s.position, s.depth, s.include_wi, s.depth_role);
    }

    reset() {
        this.epoch++;
        this.cancelQuery();
        this.operation?.abort();
        this.draft = null;
        clearCache();
        this.ui?.reset();
    }

    async run(work) {
        if (this.operation) throw Error('请等待当前任务结束');
        const id = chatId();
        if (!id) throw Error('请先打开聊天');
        const epoch = this.epoch;
        const controller = (this.operation = new AbortController());
        const check = () => {
            if (controller.signal.aborted || this.epoch !== epoch || chatId() !== id) throw expired();
        };
        this.ui.busy(true);
        try {
            return await work({ chatId: id, signal: controller.signal, check });
        } finally {
            this.operation = null;
            this.ui.busy(false);
            this.ui.status();
        }
    }

    async queryChat(chat, contextSize, type, manual = false) {
        this.cancelQuery();
        const s = this.s,
            id = chatId();
        if (!s.master_enabled || !s.enabled || type === 'quiet' || !id || !chat?.length) return;
        const controller = (this.query = new AbortController());
        const begin = performance.now();
        const ms = Math.max(1000, Math.min(Number(s.query_timeout) || 15, 120) * 1000);
        const timeout = setTimeout(() => controller.abort(new DOMException('检索超时', 'TimeoutError')), ms);
        const { signal } = controller;
        const valid = () => this.query === controller && chatId() === id;
        try {
            const { collections, model } = await activeCollections(s, id, signal);
            if (!collections.length) {
                if (valid()) this.last = { warning: '没有启用且可用的任务，请检查任务状态' };
                return;
            }
            const ctx = context();
            const cancelled = new Promise((_, reject) => {
                signal.throwIfAborted();
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            const result = await Promise.race([
                cancelled,
                retrieve({
                    chat,
                    settings: s,
                    collections,
                    signal,
                    contextSize,
                    api: vectorClient(s, model).api,
                    provider: (url, body) =>
                        boundProvider(s, 'rerank')(
                            url,
                            body,
                            AbortSignal.any([signal, AbortSignal.timeout(Math.floor(ms / 2))]),
                        ),
                    countTokens: (text) => ctx.getTokenCountAsync(text, 0),
                    substitute: ctx.substituteParamsExtended,
                }),
            ]);
            signal.throwIfAborted();
            if (!valid()) return;
            this.last = { ...result, manual, ms: Math.round(performance.now() - begin) };
            if (!manual && result.text)
                context().setExtensionPrompt(
                    PROMPT,
                    result.text,
                    Number(s.position),
                    Number(s.depth),
                    !!s.include_wi,
                    Number(s.depth_role),
                );
            if (!manual && (s.show_query_notification || (result.reranked && s.rerank_success_notify))) {
                const detail = s.detailed_notification
                    ? ' · ' + result.tokens + ' tokens · ' + this.last.ms + ' ms'
                    : '';
                toastr.info('记忆命中 ' + result.items.length + ' 条' + detail);
            }
        } catch (err) {
            if (valid()) this.last = { warning: signal.aborted ? '检索超时' : err.message };
        } finally {
            clearTimeout(timeout);
            if (valid()) {
                this.query = null;
                this.ui?.refreshHits();
                if (!manual && this.last?.warning && s.show_query_notification)
                    toastr.warning(this.last.warning, '', { escapeHtml: true });
            }
        }
    }

    async materials(action, previous) {
        return this.run(async (job) => {
            const s = this.s;
            const rebuilding = !!previous && action !== 'reselect';
            const choice = rebuilding ? rebuildSelection(previous) : structuredClone(s.selected_content);
            const items = await collect(choice, s.content_blacklist, job.check, rebuilding);
            if (action === 'export') {
                download('向量化选材.txt', items.map((x) => x.label + '\n' + x.text).join('\n\n'));
                return;
            }
            if (action === 'preview') return this.ui.preview(items);
            const selected = action === 'increment' ? await newItems(s, job.chatId, items, job.signal) : items;
            job.check();
            if (!selected.length) throw Error('所选内容已全部建库');
            return this.build(job, selected, choice, previous, action === 'increment', action === 'reselect');
        });
    }

    async build(job, items, choice, previous, incremental = false, reselect = false) {
        const s = this.s;
        if (!s.master_enabled) throw Error('请先开启向量化增强');
        const client = vectorClient(s);
        let count = 0;
        for (const item of items) for (const _ of splitItem(item, s)) count++;
        const service = [s.source, client.params.model, client.params.apiUrl].filter(Boolean).join(' · ');
        const question = items.length + ' 项 · ' + count + ' 块\n' + service + '\n将向所选服务发送正文，可能产生费用。';
        const title = reselect ? '用当前选材替换任务来源' : previous ? '重建任务' : '新建任务';
        const name = await this.ui.ask(title, question, previous?.name || describe(items), '开始建库');
        job.check();
        if (!name) return;
        const task = await publish({
            job,
            s,
            items,
            selection: choice,
            name,
            previous,
            incremental,
            onProgress: (progress) => this.ui.progress(progress),
        });
        this.cancelQuery();
        this.ui.open('tasks');
        this.ui.message('已核对 ' + task.itemCount + ' 个分块');
        return task;
    }

    async summary(auto = false) {
        const s = this.s,
            mem = s.memory;
        if (!s.master_enabled) throw Error('请先开启向量化增强');
        return this.run(async (job) => {
            const ctx = context();
            const pick = structuredClone(s.selected_content.chat);
            pick.enabled = true;
            const count = ctx.chat.length;
            if (auto) {
                const autoCfg = mem.autoSummarize;
                const start = summaryProgress() ?? 0;
                if (count - start < Math.max(1, autoCfg.interval)) return;
                const end = count - Math.max(1, autoCfg.messageCount) - 1;
                if (end < start) return;
                pick.range = { start, end };
                pick.newRanges = [];
            }
            const items = selectMessages(ctx.chat, pick, s.content_blacklist, ctx.substituteParams);
            if (!items.length) throw Error('没有可总结的消息');
            const range = { start: Number(items[0].locator), end: Number(items.at(-1).locator) };
            const mark = () =>
                hash(
                    JSON.stringify(
                        context()
                            .chat.slice(range.start, range.end + 1)
                            .map((x) => [x.mes, x.swipe_id]),
                    ),
                );
            const fingerprint = mark();
            const check = () => {
                job.check();
                if (fingerprint !== mark() || !s.master_enabled) throw Error('消息或设置已变化，请重新总结');
            };
            if (
                !auto &&
                !(await this.ui.ask(
                    '生成总结',
                    items.length +
                        ' 条消息将发送到 ' +
                        (mem.source === 'main' ? '当前主模型' : new URL(serviceUrl(s, 'summary')).host),
                ))
            )
                return;
            check();
            const text = await summarize({
                items,
                memory: mem,
                provider: boundProvider(s, 'summary'),
                generate: ctx.generateRaw,
                signal: AbortSignal.any([job.signal, AbortSignal.timeout(180000)]),
            });
            check();
            this.draft = { text, range, fingerprint, mark };
            if (mem.autoCreateWorldBook) await this.storeDraft({ ...job, check });
            check();
            if (auto) await setProgress(range.end + 1);
            check();
            if (mem.hideFloorsAfterSummary && this.draft.saved)
                await hideChatMessageRange(range.start, range.end, false);
            if (!auto) this.ui.open('memory');
            else this.ui.message('自动总结已生成');
        });
    }

    async storeDraft(job) {
        const draft = this.draft;
        if (!draft?.text || draft.fingerprint !== draft.mark()) throw Error('楼层已变更，请重新总结');
        const check = () => {
            job.check();
            if (draft !== this.draft || draft.fingerprint !== draft.mark()) throw expired();
        };
        check();
        const verify = (entry) => (data) => data.entries[entry.uid]?.content === entry.content;
        let savedNow = false;
        const saved = await writeSummary({
            ctx: context(),
            summary: draft.text,
            range: draft.range,
            check,
            createEntry: createWorldInfoEntry,
            hashText: hash,
            saveWorldInfo: async (name, book) => {
                await saveBook(name, book, (data) => Object.values(book.entries).every((x) => verify(x)(data)), check);
                savedNow = true;
            },
        });
        check();
        if (!savedNow) await verifyBook(saved.name, verify(saved.entry), check);
        draft.saved = saved;
        this.ui.message('已写入 ' + saved.name);
    }

    async indexDraft(job) {
        const saved = this.draft?.saved;
        if (!saved) throw Error('请先把总结写入世界书');
        const item = worldItem(saved.name, saved.entry);
        const task = await this.build(job, [item], selection({}));
        job.check();
        if (task && this.s.memory.disableWorldInfoAfterVectorize) {
            const data = structuredClone(await context().loadWorldInfo(saved.name));
            job.check();
            const entry = data?.entries?.[saved.uid];
            if (entry?.content !== saved.entry.content) throw Error('世界书已变化，请手动停用该条目');
            entry.disable = true;
            await saveBook(saved.name, data, (savedBook) => savedBook.entries[saved.uid]?.disable, job.check);
        }
    }

    remove(task) {
        const s = this.s;
        if (task.type !== 'external') retire(s, task.index);
        setTasks(
            s,
            chatId(),
            tasksFor(s, chatId()).filter((x) => x !== task),
        );
        this.save();
    }

    async cleanRetired() {
        const bound = new Set(
            Object.values(this.s.vector_tasks)
                .flat()
                .map((t) => t.index?.id),
        );
        for (const index of [...(this.s.retired ?? [])]) {
            if (bound.has(index.id)) continue;
            await purgeIndex(index);
            this.s.retired = this.s.retired.filter((x) => x.id !== index.id);
            this.save();
        }
    }
}
