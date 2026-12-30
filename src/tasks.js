import { compactRanges, tasksFor, setTasks, resolveTask, status } from './config.js';
import { selectMessages } from './content.js';
import { buildIndex } from './builder.js';
import { files, readFile, lore, hash, vectorClient, uid, mapping, saveMapping, signature, context } from './tavern.js';

export function worldItem(world, entry) {
    return {
        kind: 'world_info',
        locator: JSON.stringify([world, String(entry.uid)]),
        label: world + ' · ' + (entry.comment || '#' + entry.uid),
        text: entry.content.trim(),
    };
}

export async function collect(selection, blacklist, check, rebuilding = false) {
    const ctx = context();
    const result = selectMessages(ctx.chat, selection.chat, blacklist, ctx.substituteParams);
    if (rebuilding && selection.chat.enabled && selection.chat.newRanges?.length) {
        const expected = selection.chat.newRanges.reduce((sum, r) => sum + r.end - r.start + 1, 0);
        if (expected !== result.length) throw Error('原楼层缺失、已隐藏或提取为空，请核对选区后重新建库');
    }
    if (selection.files.enabled) {
        const available = files();
        for (const url of new Set(selection.files.selected)) {
            check();
            if (!available.has(url) || new URL(url, location.href).origin !== location.origin)
                throw Error('源文件不可用，请重新选择');
            const text = await readFile(url);
            result.push({ kind: 'file', locator: url, label: available.get(url), text });
        }
    }
    if (selection.world_info.enabled) {
        const active = rebuilding ? null : await lore();
        const visible = active && new Map(active.map((e) => [JSON.stringify([e.world, String(e.uid)]), e]));
        for (const [world, ids] of Object.entries(selection.world_info.selected)) {
            check();
            if (!ids.length) continue;
            const book = rebuilding ? await ctx.loadWorldInfo(world) : null;
            for (const id of new Set(ids.map(String))) {
                const entry = rebuilding ? book?.entries?.[id] : visible.get(JSON.stringify([world, id]));
                if (!entry?.content?.trim()) throw Error('条目不可用，请核对 ' + world + ' #' + id);
                result.push(worldItem(world, entry));
            }
        }
    }
    check();
    if (!result.length) throw Error('没有可用正文，请检查选区和标签规则');
    return result;
}

export function describe(items) {
    const chat = items.filter((x) => x.kind === 'chat').map((x) => Number(x.locator));
    const parts = [];
    if (chat.length) parts.push('聊天 #' + chat[0] + (chat.length > 1 ? '–' + chat.at(-1) : ''));
    for (const [key, name] of [
        ['file', '文件'],
        ['world_info', '世界书'],
    ]) {
        const hits = items.filter((x) => x.kind === key);
        if (hits.length) parts.push(hits.length === 1 ? hits[0].label.slice(0, 36) : name + ' × ' + hits.length);
    }
    return parts.join(' · ');
}

function preciseSelection(selection, items) {
    const chat = items.filter((x) => x.kind === 'chat').map((x) => Number(x.locator));
    const selectedFiles = items.filter((x) => x.kind === 'file').map((x) => x.locator);
    const worlds = Object.create(null);
    for (const item of items)
        if (item.kind === 'world_info') {
            const [world, uid] = JSON.parse(item.locator);
            (worlds[world] ??= []).push(uid);
        }
    const saved = structuredClone(selection);
    saved.chat.enabled = !!chat.length;
    saved.chat.newRanges = compactRanges(chat);
    if (chat.length) saved.chat.range = { start: saved.chat.newRanges[0].start, end: saved.chat.newRanges.at(-1).end };
    saved.files = { ...saved.files, enabled: !!selectedFiles.length, selected: selectedFiles };
    saved.world_info = { ...saved.world_info, enabled: !!Object.keys(worlds).length, selected: worlds };
    return saved;
}

// A changed item must replace the old task rather than coexist with its stale copy.
export async function newItems(s, chatId, items, signal) {
    const current = signature(s);
    const seen = new Map();
    for (const task of tasksFor(s, chatId)) {
        if (!task.enabled || task.type === 'external' || task.index?.signature !== current) continue;
        const { fingerprints } = await mapping(task.index, signal);
        for (const [kind, id, fingerprint] of fingerprints) seen.set(kind + ':' + id, { fingerprint, task });
    }
    return items.filter((item) => {
        const old = seen.get(item.kind + ':' + item.locator);
        if (!old) return true;
        if (old.fingerprint !== hash(item.text) || old.task.stale) {
            throw Error('内容已变，请先重建「' + old.task.name + '」');
        }
        return false;
    });
}

export function retire(s, index) {
    if (!index?.id) return;
    s.retired ??= [];
    if (!s.retired.some((x) => x.id === index.id)) s.retired.push({ id: index.id, path: index.path });
}

export function rangeStamp(chat, ranges) {
    const values = [];
    for (const { start, end } of ranges) {
        if (start < 0 || end >= chat.length) return null;
        for (let i = start; i <= end; i++) values.push(hash(chat[i]?.mes ?? ''));
    }
    return hash(values.join(','));
}

export async function publish({ s, job, items, selection, name, previous, onProgress, incremental }) {
    const { chatId, check, signal } = job;
    const params = { ...s };
    const stamp = signature(params);
    const client = vectorClient(params);
    const id = 've2_' + uid();
    const verify = () => {
        check();
        if (signature(s) !== stamp) throw Error('向量配置已更改，本次建库已停止');
    };
    verify();
    let index;
    try {
        const data = await buildIndex({
            id,
            items,
            settings: params,
            api: client.api,
            hash,
            check: verify,
            signal,
            onProgress,
        });
        verify();
        index = await saveMapping({ ...data, signature: stamp, model: client.params.model }, signal);
        verify();
        const list = tasksFor(s, chatId);
        if (previous && !list.includes(previous)) throw Error('原任务已变更');
        const task = {
            ...previous,
            name,
            taskId: previous?.taskId || uid(),
            timestamp: Date.now(),
            enabled: previous?.enabled ?? true,
            version: '2.0.0',
            itemCount: index.itemCount,
            originalItemCount: items.length,
            settings: preciseSelection(selection, items),
            index,
            stale: false,
            isIncremental: incremental,
        };
        if (task.settings.chat.enabled) task.chatStamp = rangeStamp(context().chat, task.settings.chat.newRanges);
        delete task.actualProcessedItems;
        if (task.taskType === 'import_task') delete task.taskType;
        delete task.isPartial;
        delete task.completionRate;
        if (previous) retire(s, previous.index);
        setTasks(s, chatId, previous ? list.map((t) => (t === previous ? task : t)) : [...list, task]);
        context().saveSettingsDebounced();
        return task;
    } catch (error) {
        retire(s, index ?? { id });
        context().saveSettingsDebounced();
        throw error;
    }
}

export async function activeCollections(s, chatId, signal) {
    const groups = new Map();
    const stamp = signature(s);
    let model;
    for (const task of tasksFor(s, chatId)) {
        if (!task.enabled || status(s, task, stamp) !== '可用') continue;
        const { index } = resolveTask(s, task);
        if (groups.has(index.id)) continue;
        if (s.source === 'koboldcpp' && model && index.model !== model) throw Error('任务使用的 KoboldCpp 模型不一致');
        model = index.model;
        groups.set(index.id, { index, name: task.name });
    }
    const unique = [...groups.values()];
    const collections = [];
    // Bound cold-cache file reads. Only the compact source tables are loaded here.
    for (let i = 0; i < unique.length; i += 4) {
        signal.throwIfAborted();
        const batch = await Promise.all(
            unique
                .slice(i, i + 4)
                .map(async ({ index, name }) => ({ id: index.id, name, spans: (await mapping(index, signal)).spans })),
        );
        collections.push(...batch);
    }
    return { collections, model };
}

export function linkTask(s, chatId, sourceChat, sourceTaskId) {
    const source = tasksFor(s, sourceChat).find((x) => x.taskId === sourceTaskId);
    if (!source || source.type === 'external' || chatId === sourceChat) throw Error('请选择其他聊天中的原始任务');
    const tasks = tasksFor(s, chatId);
    if (tasks.some((x) => resolveTask(s, x) === source)) throw Error('已引用此任务');
    setTasks(s, chatId, [
        ...tasks,
        {
            taskId: uid(),
            type: 'external',
            sourceChat,
            sourceTaskId,
            enabled: true,
            timestamp: Date.now(),
            name: '外挂 · ' + source.name,
        },
    ]);
}
