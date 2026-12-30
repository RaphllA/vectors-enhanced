import { defaults } from './defaults.js';

export const KEY = 'vectors_enhanced';
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function supply(shape, old) {
    if (Array.isArray(shape)) return structuredClone(Array.isArray(old) ? old : shape);
    if (!isRecord(shape)) return old ?? shape;
    const result = isRecord(old) ? structuredClone(old) : {};
    for (const [key, fallback] of Object.entries(shape)) {
        result[key] = supply(fallback, result[key]);
    }
    return result;
}

export function selection(raw) {
    const value = supply(defaults.selected_content, raw);
    const chat = value.chat;
    if (typeof chat.tags === 'string' && !Array.isArray(raw?.chat?.tag_rules)) {
        chat.tag_rules = chat.tags.split(' - ').flatMap((part, index) =>
            part
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)
                .map((value) => ({ type: index ? 'exclude' : 'include', value, enabled: true })),
        );
    }
    for (const role of ['user', 'assistant']) {
        chat.types[role] = raw?.chat?.types?.[role] ?? raw?.chat?.[role] ?? true;
    }
    return value;
}

export function normalize(old = {}) {
    if (!isRecord(old) || Number(old.schema) > 2) throw Error('配置版本不兼容，已保留原配置');
    if (old.vector_tasks != null && !isRecord(old.vector_tasks)) throw Error('任务列表格式错误，已保留原配置');
    const s = supply(defaults, old);
    s.schema = 2;
    s.selected_content = selection(old.selected_content);
    s.tag_rules_version = 2;
    if (typeof old.content_blacklist === 'string')
        s.content_blacklist = old.content_blacklist
            .split(/[,，\n]/)
            .map((x) => x.trim())
            .filter(Boolean);
    if (s.memory.source === 'main_api') s.memory.source = 'main';
    if (s.memory.source === 'google') s.memory.source = 'google_openai';
    if (old.memory?.google_openai?.model == null)
        s.memory.google_openai.model = s.memory.google?.model || 'gemini-2.5-flash';
    if (!Array.isArray(s.retired)) s.retired = [];
    for (const tasks of Object.values(s.vector_tasks)) {
        if (!Array.isArray(tasks) || tasks.some((t) => !isRecord(t))) throw Error('任务格式错误，已保留原配置');
        for (const task of tasks) {
            task.enabled ??= true;
            if (task.settings && task.type !== 'external') task.settings = selection(task.settings);
        }
    }
    return s;
}

export function tasksFor(s, chatId) {
    return chatId && Object.hasOwn(s.vector_tasks, chatId) ? s.vector_tasks[chatId] : [];
}

export function setTasks(s, chatId, tasks) {
    if (!chatId) throw Error('请先打开聊天');
    Object.defineProperty(s.vector_tasks, chatId, {
        value: tasks,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

export function resolveTask(s, task, visited = new Set()) {
    if (!task || visited.has(task)) return null;
    if (task.type !== 'external') return task;
    visited.add(task);
    if (task.sourceChat && task.sourceTaskId) {
        const source = tasksFor(s, task.sourceChat).find((t) => t.taskId === task.sourceTaskId);
        return resolveTask(s, source, visited);
    }
    if (!task.source) return null;
    const matches = Object.entries(s.vector_tasks).flatMap(([id, list]) =>
        list.filter((t) => id + '_' + t.taskId === task.source),
    );
    return matches.length === 1 ? resolveTask(s, matches[0], visited) : null;
}

export function repairReason(task) {
    if (!task) return '引用失效';
    const files = task.settings?.files?.selected ?? [];
    if (files.some((name) => /^import_placeholder_\d+\.txt$/.test(name)) || task.taskType === 'import_task')
        return '需补原文';
    if (!task.settings || task.isPartial || !task.taskId) return '需重新选材';
    if (
        task.actualProcessedItems?.world_info?.some((x) => !x?.world) &&
        !Object.keys(task.settings.world_info?.selected ?? {}).length
    )
        return '需核对世界书';
    return '';
}

export function status(s, task, signature) {
    const source = resolveTask(s, task);
    return (
        repairReason(source) ||
        (!source.index
            ? '待重建'
            : source.index.signature !== signature
              ? '配置已变'
              : source.stale
                ? '内容已变'
                : '可用')
    );
}

export function compactRanges(numbers) {
    const result = [];
    for (const n of [...new Set(numbers)].sort((a, b) => a - b)) {
        const last = result.at(-1);
        if (last && last.end + 1 === n) last.end = n;
        else result.push({ start: n, end: n });
    }
    return result;
}

// Rebuild the exact historic selection. Never widen an incremental task to min..max.
export function rebuildSelection(task) {
    const reason = repairReason(task);
    if (reason) throw Error(reason);
    const value = selection(task.settings);
    const actual = task.actualProcessedItems;
    if (!actual) return value;
    if (Array.isArray(actual.chat)) {
        const ids = actual.chat.map(Number);
        if (ids.some((x) => !Number.isSafeInteger(x) || x < 0)) throw Error('请核对原任务的楼层');
        value.chat.enabled = !!ids.length;
        value.chat.newRanges = compactRanges(ids);
    }
    if (Array.isArray(actual.files)) {
        value.files.selected = [...actual.files];
        value.files.enabled = !!actual.files.length;
    }
    if (Array.isArray(actual.world_info)) {
        const byWorld = Object.create(null);
        for (const entry of actual.world_info) {
            const uid = entry?.uid ?? entry;
            const matches = entry?.world
                ? [entry.world]
                : Object.keys(value.world_info.selected).filter((name) =>
                      value.world_info.selected[name].some((x) => String(x) === String(uid)),
                  );
            if (matches.length !== 1) throw Error('世界书条目来源不明，请重新选材');
            (byWorld[matches[0]] ??= []).push(uid);
        }
        value.world_info = { ...value.world_info, enabled: !!actual.world_info.length, selected: byWorld };
    }
    return value;
}

export function safeExport(value) {
    return JSON.stringify(
        value,
        (key, item) => {
            if (/api_?key|token$|password|secret|authorization|credential/i.test(key)) return undefined;
            if (typeof item === 'string' && /url$/i.test(key))
                return item.replace(/(https?:\/\/)[^/]+@/i, '$1').split(/[?#]/)[0];
            return item;
        },
        2,
    );
}
