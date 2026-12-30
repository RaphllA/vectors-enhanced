import { KEY, normalize, safeExport, tasksFor, setTasks } from './src/config.js';
import { context, uid, hash, mapping } from './src/tavern.js';
import { rangeStamp } from './src/tasks.js';
import { App, chatId, summaryProgress, setProgress } from './src/app.js';
import { mount } from './src/ui.js';

let active;
const off = [];
const commandNames = [
    ['vec-preview', 'preview', '预览所选内容'],
    ['vec-export', 'export', '导出所选内容'],
    ['vec-process', 'build', '预览并创建向量任务'],
];

export async function activate() {
    if (active) return;
    const ctx = context();
    const old = ctx.extensionSettings[KEY];
    const settings = normalize(old);
    const app = (active = new App(settings));
    const { eventSource, eventTypes, SlashCommandParser, SlashCommand } = ctx;
    const listen = (name, fn) => {
        eventSource.on(eventTypes[name], fn);
        off.push(() => eventSource.removeListener(eventTypes[name], fn));
    };
    try {
        if (old && old.schema !== 2) {
            settings.backupId = KEY + '_backup_' + uid();
            await SillyTavern.libs.localforage.setItem(settings.backupId, safeExport(old));
        }
        app.ui = await mount(app);
        ctx.extensionSettings[KEY] = settings;
        if (old && old.schema !== 2) ctx.saveSettingsDebounced();
        globalThis.vectors_enhanced_retrieve = (chat, size, abort, type) => app.queryChat(chat, size, type);
        globalThis.vectors_getLastInjectedContent = () => app.last?.text ?? '';

        listen('GENERATION_STOPPED', () => app.cancelQuery());
        listen('CHAT_CHANGED', () => app.reset());
        listen('CHAT_RENAMED', ({ oldFileName, newFileName }) => {
            const from = oldFileName.replace(/\.jsonl$/i, '');
            const to = newFileName.replace(/\.jsonl$/i, '');
            const list = tasksFor(settings, from);
            if (!list.length || tasksFor(settings, to).length) return;
            setTasks(settings, to, list);
            delete settings.vector_tasks[from];
            for (const task of Object.values(settings.vector_tasks).flat()) {
                if (task.type !== 'external') continue;
                if (task.sourceChat === from) task.sourceChat = to;
                const target = list.find((t) => task.source === from + '_' + t.taskId);
                if (target) {
                    task.sourceChat = to;
                    task.sourceTaskId = target.taskId;
                }
            }
            app.save();
        });
        for (const event of ['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED']) {
            listen(event, (index) => {
                const id = Number(index);
                let changed = false;
                for (const task of tasksFor(settings, chatId())) {
                    const ranges = task.settings?.chat?.newRanges;
                    if (!task.index || !task.settings?.chat?.enabled || task.stale) continue;
                    const affected =
                        event === 'MESSAGE_DELETED'
                            ? !ranges?.length || task.chatStamp !== rangeStamp(context().chat, ranges)
                            : !Number.isInteger(id) ||
                              !ranges?.length ||
                              ranges.some((r) => id >= r.start && id <= r.end);
                    if (affected) {
                        task.stale = changed = true;
                    }
                }
                if (changed) app.save();
                if (app.operation) app.operation.abort();
            });
        }
        listen('FILE_ATTACHMENT_DELETED', (url) => {
            for (const t of Object.values(settings.vector_tasks).flat()) {
                if (t.index && t.settings.files?.selected?.includes(url)) {
                    t.stale = true;
                    app.save();
                }
            }
        });
        listen('WORLDINFO_UPDATED', async (name, data) => {
            if (!data?.entries) return;
            for (const t of Object.values(settings.vector_tasks).flat()) {
                if (!t.index || t.stale || !Object.hasOwn(t.settings.world_info.selected, name)) continue;
                try {
                    const { fingerprints } = await mapping(t.index);
                    t.stale = fingerprints.some(([kind, id, old]) => {
                        if (kind !== 'world_info') return false;
                        const [book, uid] = JSON.parse(id);
                        return book === name && hash(data.entries[uid]?.content?.trim() ?? '') !== old;
                    });
                } catch {
                    t.stale = true;
                }
                if (t.stale && active === app) app.save();
            }
        });
        for (const event of ['GROUP_CHAT_DELETED', 'CHAT_DELETED']) {
            listen(event, (id) => {
                const list = tasksFor(settings, String(id).replace(/\.jsonl$/i, ''));
                if (!list.length) return;
                for (const t of list) {
                    t.enabled = false;
                    t.stale = true;
                }
                app.save();
            });
        }
        let pending;
        listen('MESSAGE_RECEIVED', (_, type) => {
            pending = type === 'first_message' ? null : chatId();
        });
        listen('CHAT_CHANGED', () => {
            pending = null;
        });
        listen('GENERATION_ENDED', () => {
            const id = pending;
            pending = null;
            const current = context();
            if (!id || id !== chatId() || app.operation || current.chat.at(-1)?.is_user) return;
            if (!settings.master_enabled || !settings.memory.autoSummarize.enabled) return;
            const start = summaryProgress();
            // Do not send the entire history of a chat first opened after upgrade.
            if (start == null) {
                void setProgress(current.chat.length).catch(app.ui.fail);
            } else if (current.chat.length - start >= settings.memory.autoSummarize.interval) {
                void app.summary(true).catch(app.ui.fail);
            }
        });
        for (const [name, action, helpString] of commandNames) {
            const command = SlashCommand.fromProps({
                name,
                helpString,
                callback: async () => {
                    try {
                        await app.materials(action);
                    } catch (e) {
                        app.ui.fail(e);
                    }
                    return '';
                },
            });
            SlashCommandParser.addCommandObject(command);
            off.push(() => {
                if (SlashCommandParser.commands[name] === command) delete SlashCommandParser.commands[name];
            });
        }
    } catch (e) {
        deactivate();
        toastr.error('向量化增强初始化失败，旧配置已保留。');
        throw e;
    }
}

export function deactivate() {
    if (!active) return;
    for (const unsubscribe of off.splice(0)) unsubscribe();
    active.reset();
    active.ui?.destroy();
    delete globalThis.vectors_enhanced_retrieve;
    delete globalThis.vectors_getLastInjectedContent;
    active = null;
}

export async function clean() {
    deactivate();
    const ctx = context();
    const id = ctx.extensionSettings[KEY]?.backupId;
    if (typeof id === 'string' && /^vectors_enhanced_backup_[0-9a-f]{32}$/.test(id)) {
        await SillyTavern.libs.localforage.removeItem(id);
    }
    delete ctx.extensionSettings[KEY];
    ctx.saveSettingsDebounced();
    toastr.info('已清理插件配置。服务器索引、聊天和世界书已保留。');
}
