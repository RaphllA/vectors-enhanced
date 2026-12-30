import { context, files, lore, hideChatMessageRange, signature, cleanUrl, provider } from './tavern.js';
import { tasksFor, resolveTask, status, repairReason, safeExport } from './config.js';
import { linkTask } from './tasks.js';
import { download, chatId, summaryProgress, setProgress, serviceUrl } from './app.js';

const esc = (x) =>
    String(x ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
const btn = (action, label, css = '') =>
    `<button type="button" data-action="${action}" class="${css}">${label}</button>`;
const main = (id, label) => btn(id, label, 've2-primary');
const hint = (text) => `<p class="ve2-hint">${text}</p>`;
const card = (title, body) =>
    `<section class="ve2-card"><div class="ve2-title"><h3>${title}</h3></div>${body}</section>`;
const row = (...parts) => `<div class="ve2-row">${parts.join('')}</div>`;
const pair = (...parts) => `<div class="ve2-grid">${parts.join('')}</div>`;
const fold = (title, content, open = false) =>
    `<details ${open ? 'open' : ''}><summary>${title}</summary><div class="ve2-block">${content}</div></details>`;
const options = (values, active) =>
    values
        .map(
            ([k, label]) =>
                `<option value="${esc(k)}" ${String(k) === String(active) ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');
const control = (label, html) => `<label class="ve2-field">${label}${html}</label>`;
const drop = (id, label, values, active) =>
    control(label, `<select data-select="${id}">${options(values, active)}</select>`);
const read = (obj, path) => path.split('.').reduce((v, k) => v?.[k], obj);
const chat = 'selected_content.chat.';
const mem = 'memory.';
const kinds = { chat: '聊天', world_info: '世界书', file: '文件' };
const ruleTypes = [
    ['include', '提取标签'],
    ['exclude', '排除标签'],
    ['regex_include', '正则提取'],
    ['regex_exclude', '正则清理'],
];

export async function mount(app) {
    const extension = new URL('../', import.meta.url).pathname.split('/extensions/').at(-1).replace(/\/$/, '');
    const template = document.createElement('template');
    template.innerHTML = await context().renderExtensionTemplateAsync(extension, 'settings', {}, false, false);
    const [launch, work, modal] = template.content.children;
    document.querySelector('#extensions_settings2, #extensions_settings').append(launch);
    document.body.append(work, modal);
    const s = app.s;
    const $ = (selector) => work.querySelector(selector);
    const view = $('.ve2-view');
    let page = 'sources',
        renderNo = 0,
        references = [],
        workBusy = false;
    const field = (key, label, type = 'text', extra = '') => {
        const value = read(s, key);
        const attrs = `data-key="${key}" ${extra}`;
        if (type === 'check')
            return `<label class="ve2-toggle"><input type="checkbox" ${attrs} ${value ? 'checked' : ''}>${label}</label>`;
        if (Array.isArray(type)) return control(label, `<select ${attrs}>${options(type, value)}</select>`);
        if (type === 'area')
            return control(
                label,
                `<textarea ${attrs}>${esc(Array.isArray(value) ? value.join('\n') : value)}</textarea>`,
            );
        return control(label, `<input type="${type}" ${attrs} value="${esc(value)}">`);
    };
    const toggle = (key, label) => field(key, label, 'check');
    const num = (key, label, min, max, step = 1) =>
        field(key, label, 'number', `min="${min}" max="${max}" step="${step}"`);
    const area = (key, label) => field(key, label, 'area');

    function tags() {
        const rules = s.selected_content.chat.tag_rules;
        const presets = Object.values(s.tagPresets.presets);
        return (
            row(
                drop(
                    'tags',
                    '标签预设',
                    [['', '当前规则'], ...presets.map((x) => [x.id, x.name])],
                    s.tagPresets.activePresetId,
                ),
                btn('preset', '另存'),
                btn('del-preset', '删除'),
            ) +
            rules
                .map((r, i) =>
                    row(
                        toggle(chat + 'tag_rules.' + i + '.enabled', '启用'),
                        field(chat + 'tag_rules.' + i + '.type', '规则', ruleTypes),
                        field(chat + 'tag_rules.' + i + '.value', '标签名或表达式'),
                        btn('del-rule:' + i, '移除'),
                    ),
                )
                .join('') +
            row(btn('rule', '添加规则'), btn('scan', '识别标签'), btn('clear-rules', '清空规则')) +
            toggle(chat + 'apply_tags_to_first_message', '首楼也应用规则') +
            hint('先排除再提取。正则提取使用第一个捕获组，用户消息保留原文。') +
            area('content_blacklist', '排除关键词 · 每行一个')
        );
    }

    function sources() {
        const size = context().chat.length;
        return (
            `<div class="ve2-grid wide"><div class="ve2-block">` +
            card(
                '聊天记录',
                row(
                    toggle(chat + 'enabled', '选择聊天'),
                    toggle(chat + 'types.user', '用户'),
                    toggle(chat + 'types.assistant', '助手'),
                    toggle(chat + 'include_hidden', '含隐藏'),
                ) +
                    pair(
                        num(chat + 'range.start', '起始楼层', 0, Math.max(0, size - 1)),
                        num(chat + 'range.end', '结束楼层 · -1 到最新', -1, Math.max(0, size - 1)),
                    ) +
                    row(btn('all', '全部'), btn('recent', '最近 20 楼'), btn('hidden', '查看隐藏楼层')) +
                    fold('调整楼层可见性', row(btn('hide', '隐藏选区'), btn('show', '取消隐藏'))) +
                    hint(size ? `当前 #0 至 #${size - 1}，首条消息为 #0。` : '请先打开聊天') +
                    fold(
                        '标签与过滤 · ' + s.selected_content.chat.tag_rules.length + ' 条',
                        tags(),
                        !!s.selected_content.chat.tag_rules.length,
                    ),
            ) +
            card(
                '建库方式',
                row(field('source', '向量来源', engines()), btn('settings', '配置连接')) +
                    hint('增量只处理未建库的来源。已编辑的内容请到任务页重建。'),
            ) +
            `</div><div class="ve2-block">` +
            ['files', 'world_info']
                .map((id, i) =>
                    card(
                        i ? '世界书' : '文件与资料库',
                        row(toggle('selected_content.' + id + '.enabled', '参与建库'), btn('refresh:' + id, '刷新')) +
                            `<div data-picker="${id}"></div>`,
                    ),
                )
                .join('') +
            '</div></div>'
        );
    }

    async function picker(id) {
        const stamp = renderNo;
        const panel = $(`[data-picker="${id}"]`);
        const value = s.selected_content[id];
        panel.textContent = '加载中…';
        const entries =
            id === 'files'
                ? [...files()].map(([url, label]) => ({ url, label }))
                : (await lore()).map((x) => ({
                      world: x.world,
                      uid: x.uid,
                      label: x.world + ' · ' + (x.comment || '#' + x.uid),
                  }));
        if (stamp !== renderNo) return;
        if (
            !entries.length &&
            !(id === 'files' ? value.selected.length : Object.values(value.selected).flat().length)
        ) {
            panel.innerHTML = hint(
                id === 'files'
                    ? '从酒馆资料库或当前聊天添加文本文件。'
                    : '请先在酒馆启用世界书，或将世界书绑定到聊天。',
            );
            return;
        }
        let selected;
        const checked = (entry) => selected.has(entry.url ?? JSON.stringify([entry.world, String(entry.uid)]));
        const seen = new Set();
        const choices = entries.filter((x) => {
            const key = x.url || JSON.stringify([x.world, x.uid]);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        panel.innerHTML = `<div class="ve2-block">
            <input type="search" data-search="${id}" placeholder="筛选名称" aria-label="筛选名称">
            ${row(btn('pick:' + id, '全选筛选项'), btn('unpick:' + id, '清空'), '<small data-total></small>')}
            <div class="ve2-list"></div><div data-more></div></div>`;
        let count = 60;
        const filter = () =>
            choices
                .map((x, i) => [x, i])
                .filter(([x]) =>
                    x.label.toLowerCase().includes(panel.querySelector('input').value.trim().toLowerCase()),
                );
        function paint() {
            selected = new Set(
                id === 'files'
                    ? value.selected
                    : Object.entries(value.selected).flatMap(([name, ids]) =>
                          ids.map((x) => JSON.stringify([name, String(x)])),
                      ),
            );
            const filtered = filter();
            const n = id === 'files' ? value.selected.length : Object.values(value.selected).flat().length;
            const unavailable = n - choices.filter(checked).length;
            panel.querySelector('[data-total]').textContent =
                `已选 ${n} / ${choices.length}` + (unavailable > 0 ? ` · ${unavailable} 项不可用` : '');
            panel.querySelector('.ve2-list').innerHTML =
                filtered
                    .slice(0, count)
                    .map(
                        ([x, i]) =>
                            `<label class="ve2-toggle"><input type="checkbox" data-pick="${i}" ${checked(x) ? 'checked' : ''}>${esc(x.label)}</label>`,
                    )
                    .join('') || hint('没有匹配的资料');
            panel.querySelector('[data-more]').innerHTML = filtered.length > count ? btn('more:' + id, '显示更多') : '';
        }
        function choose(x, on) {
            const list =
                id === 'files'
                    ? value.selected
                    : Object.hasOwn(value.selected, x.world)
                      ? value.selected[x.world]
                      : null;
            const key = x.url ?? x.uid;
            const updated = (Array.isArray(list) ? list : []).filter((y) => String(y) !== String(key));
            if (on) updated.push(key);
            if (id === 'files') value.selected = updated;
            else value.selected = { ...value.selected, [x.world]: updated };
        }
        panel.oninput = (e) => {
            if (e.target.type === 'search') {
                count = 60;
                paint();
            }
        };
        panel.onchange = (e) => {
            if (e.target.dataset.pick != null) {
                choose(choices[e.target.dataset.pick], e.target.checked);
                if (e.target.checked) enable();
                app.save();
                paint();
            }
        };
        function enable() {
            value.enabled = true;
            $(`[data-key="selected_content.${id}.enabled"]`).checked = true;
        }
        panel.onclick = (e) => {
            const key = e.target.closest('button')?.dataset.action?.split(':')[0];
            if (!key) return;
            e.stopPropagation();
            if (key === 'more') count += 60;
            if (key === 'pick') {
                const groups = new Map();
                for (const [x] of filter()) {
                    const key = x.world ?? '';
                    if (!groups.has(key))
                        groups.set(
                            key,
                            new Set(
                                id === 'files'
                                    ? value.selected
                                    : Object.hasOwn(value.selected, key)
                                      ? value.selected[key].map(String)
                                      : [],
                            ),
                        );
                    groups.get(key).add(x.url ?? String(x.uid));
                }
                for (const [name, ids] of groups) {
                    if (id === 'files') value.selected = [...ids];
                    else value.selected = { ...value.selected, [name]: [...ids] };
                }
                enable();
            }
            if (key === 'unpick') value.selected = id === 'files' ? [] : {};
            if (key !== 'more') app.save();
            paint();
        };
        paint();
    }

    function tasks() {
        const here = chatId();
        const list = tasksFor(s, here);
        const stamp = signature(s);
        references = Object.entries(s.vector_tasks)
            .filter(([id]) => id !== here)
            .flatMap(([id, tasks]) => tasks.filter((t) => t.type !== 'external').map((task) => ({ id, task })));
        const count = list.filter((t) => !t.index && t.type !== 'external').length;
        return (
            (count
                ? `<div class="ve2-banner">有 ${count} 个旧任务。请逐项核对原文，再重建索引。旧库保留在服务器上。</div>`
                : '') +
            (list
                .map((t, i) => {
                    const source = resolveTask(s, t);
                    const state = status(s, t, stamp);
                    const local = t.type !== 'external';
                    const badge = `<span class="ve2-badge ${state === '可用' ? 've2-good' : 've2-warn'}">${state}</span>`;
                    const meta = [
                        local ? '本聊天' : '引用 · ' + (t.sourceChat || source?.name || '未知'),
                        (source?.itemCount ?? 0) + ' 块',
                        t.timestamp ? new Date(t.timestamp).toLocaleDateString() : '',
                    ].filter(Boolean);
                    return `<section class="ve2-card"><div class="ve2-title"><label class="ve2-toggle">
                    <input type="checkbox" data-task="${i}" ${t.enabled ? 'checked' : ''}><b>${esc(t.name || '未命名任务')}</b></label>${badge}</div>
                    ${hint(esc(meta.join('　·　')))}
                    ${row(
                        local && !repairReason(t) ? btn('inspect:' + i, '预览原文') + btn('rebuild:' + i, '重建') : '',
                        local ? btn('reselect:' + i, '重新选材') : '',
                        btn('rename:' + i, '重命名'),
                        btn('remove:' + i, local ? '移除' : '解除引用', 've2-danger'),
                    )}</section>`;
                })
                .join('') ||
                card(
                    '还没有任务',
                    hint('先从聊天、文件或世界书选材，也可以引用其他聊天的任务。') + btn('sources', '选择内容'),
                )) +
            card(
                '引用其他聊天',
                references.length
                    ? row(
                          drop(
                              'external',
                              '来源任务',
                              references.map(({ id, task }, i) => [i, id + ' / ' + task.name]),
                              0,
                          ),
                          btn('link', '添加引用'),
                      )
                    : hint('没有其他聊天的原始任务'),
            ) +
            (s.retired?.length
                ? fold(
                      '已替换或中断的索引 · ' + s.retired.length,
                      hint('清理服务器上的旧版次和未完成索引。') + btn('purge', '清理未使用的索引', 've2-danger'),
                  )
                : '')
        );
    }

    function hits() {
        const last = app.last;
        const body = last?.items
            ?.map((item) =>
                fold(
                    esc(
                        [item.collection, item.label, kinds[item.kind], item.score?.toFixed(3)]
                            .filter(Boolean)
                            .join(' · '),
                    ),
                    `<pre>${esc(item.text)}</pre>`,
                ),
            )
            .join('');
        return (
            row(toggle('enabled', '生成前自动检索'), btn('settings', '召回设置')) +
            (last?.warning ? `<div class="ve2-banner">${esc(last.warning)}</div>` : '') +
            (last?.items
                ? card(
                      last.manual ? '试查结果' : '本轮注入',
                      row(
                          ...[
                              last.candidates + ' 条候选',
                              last.items.length + ' 条入选',
                              last.tokens + ' tokens',
                              last.ms + ' ms',
                              last.reranked ? '已重排' : '初筛',
                          ].map((x) => `<span class="ve2-badge">${x}</span>`),
                      ) +
                          fold('查询内容', `<pre>${esc(last.query)}</pre>`) +
                          (body || hint('没有入选片段')) +
                          fold('最终提示词', `<pre>${esc(last.text)}</pre>`, true),
                  )
                : card('本轮命中', hint('发出消息后显示入选的片段、来源和占用的上下文。也可用最近的消息试查。')))
        );
    }

    function memory() {
        const a = mem + 'autoSummarize.';
        const m = s.memory;
        const external = m.source !== 'main';
        const cfg = mem + m.source + '.';
        const text = app.draft?.text ?? '';
        const progress = summaryProgress();
        const legacy = Number(m.autoSummarize.lastSummarizedFloor);
        return (
            `<div class="ve2-grid"><div class="ve2-block">` +
            card(
                '总结范围',
                pair(
                    num(chat + 'range.start', '起始楼层', 0, 999999),
                    num(chat + 'range.end', '结束楼层 · -1 到最新', -1, 999999),
                ) +
                    hint('沿用选材页的楼层、角色、隐藏与标签规则。') +
                    field(mem + 'source', '使用模型', [
                        ['main', '酒馆主模型'],
                        ['openai_compatible', 'OpenAI 兼容接口'],
                        ['google_openai', 'Google'],
                    ]) +
                    (external
                        ? (m.source === 'openai_compatible' ? field(cfg + 'url', '接口地址') : '') +
                          row(
                              field(
                                  cfg + (m[m.source]?.useCustomModel ? 'customModel' : 'model'),
                                  '模型名称',
                                  'text',
                                  'list="ve2-models"',
                              ),
                              btn('models', '获取列表'),
                          ) +
                          '<datalist id="ve2-models"></datalist><div data-keys="summary"></div>'
                        : '') +
                    fold(
                        '总结提示词',
                        pair(
                            field(mem + 'detailLevel', '详略', [
                                ['concise', '简短'],
                                ['normal', '普通'],
                                ['detailed', '详细'],
                            ]),
                            num(mem + 'maxTokens', '输出上限', 1, 128000),
                        ) + area(mem + 'summaryFormat', '格式 · {{length}} 代表详略要求'),
                    ),
            ) +
            card(
                '自动处理',
                toggle(a + 'enabled', '收到回复后自动总结') +
                    pair(num(a + 'interval', '间隔楼层', 1, 99999), num(a + 'messageCount', '保留最近楼层', 1, 99999)) +
                    row(
                        hint(progress == null ? '起点未设置' : '下次从 #' + progress + ' 开始'),
                        btn('progress', '设置起点'),
                    ) +
                    (progress == null && legacy > 0
                        ? hint('旧版全局起点 #' + legacy + '，核对后可设为此聊天的起点。')
                        : '') +
                    toggle(mem + 'autoCreateWorldBook', '总结后写入聊天世界书') +
                    toggle(mem + 'hideFloorsAfterSummary', '写入成功后隐藏已总结楼层') +
                    toggle(mem + 'disableWorldInfoAfterVectorize', '总结建库后停用对应世界书条目'),
            ) +
            '</div><div class="ve2-block">' +
            card(
                '当前总结',
                text
                    ? hint(
                          esc(
                              '#' +
                                  app.draft.range.start +
                                  ' – #' +
                                  app.draft.range.end +
                                  (app.draft.saved ? ' · 已写入 ' + app.draft.saved.name : ' · 未写入世界书'),
                          ),
                      ) +
                          `<label class="ve2-field">正文<textarea data-draft rows="14">${esc(text)}</textarea></label>` +
                          row(
                              btn('write', '写入世界书'),
                              app.draft.saved ? btn('index-draft', '总结建库') : '',
                              btn('export-draft', '导出'),
                          )
                    : hint('生成后在此编辑、导出或写入世界书。未保存的草稿会在切换聊天时清空。'),
            ) +
            '</div></div>'
        );
    }

    function engines() {
        return [
            ['transformers', 'Transformers · 酒馆本地'],
            ['ollama', 'Ollama'],
            ['vllm', 'vLLM'],
            ['webllm', 'WebLLM'],
            ['koboldcpp', 'KoboldCpp'],
            ['openai', 'OpenAI'],
            ['cohere', 'Cohere'],
        ];
    }

    function settings() {
        const presets = [...s.template_presets.default, ...s.template_presets.custom];
        const source = s.source;
        return (
            `<div class="ve2-grid"><div class="ve2-block">` +
            card(
                '向量连接',
                field('source', '来源', engines()) +
                    (['ollama', 'vllm', 'koboldcpp'].includes(source)
                        ? field(source + '_url', '服务地址 · 留空跟随酒馆')
                        : '') +
                    (!['transformers', 'koboldcpp'].includes(source) ? field(source + '_model', '模型名称') : '') +
                    (source === 'ollama' ? toggle('ollama_keep', '保持模型加载') : '') +
                    hint(
                        source === 'transformers'
                            ? '模型由酒馆服务器配置。'
                            : '认证使用酒馆对应来源的密钥。切换来源或模型后需重建。',
                    ) +
                    pair(num('chunk_size', '分块字符数', 100, 10000), num('overlap_percent', '重叠 %', 0, 50)) +
                    field('force_chunk_delimiter', '优先分隔符') +
                    fold(
                        '批量写入',
                        toggle('batch_delay_enabled', '启用批间等待') +
                            pair(
                                num('batch_delay_chunks', '每隔几块', 1, 10000),
                                num('batch_delay_seconds', '等待秒数', 1, 3600),
                            ),
                    ),
            ) +
            card(
                '召回与预算',
                toggle('enabled', '启用检索') +
                    pair(num('query_messages', '查询最近消息数', 1, 200), num('max_results', '最大命中数', 1, 50)) +
                    pair(
                        num('score_threshold', '相似度阈值', -1, 1, 0.01),
                        num('token_budget', '注入上限 · tokens', 1, 100000),
                    ) +
                    num('query_timeout', '最长等待秒数', 1, 120) +
                    fold(
                        '查询指令',
                        toggle('query_instruction_enabled', '在查询前添加指令') +
                            drop(
                                'instruction',
                                '预设',
                                Object.keys(s.query_instruction_presets).map((k) => [k, k]),
                                s.query_instruction_preset,
                            ) +
                            area('query_instruction_template', '查询指令'),
                    ) +
                    fold(
                        '通知',
                        toggle('show_query_notification', '显示命中通知') +
                            toggle('detailed_notification', '包含用时与长度') +
                            toggle('rerank_success_notify', '重排成功时通知'),
                    ),
            ) +
            '</div><div class="ve2-block">' +
            card(
                '注入格式',
                row(
                    drop(
                        'template',
                        '提示词预设',
                        [['', '当前模板'], ...presets.map((p) => [p.id, p.name])],
                        s.active_preset_id,
                    ),
                    btn('save-template', '另存'),
                    btn('delete-template', '删除'),
                ) +
                    area('template', '模板 · {{text}} 代表命中内容') +
                    field('position', '位置', [
                        [2, '主提示词之前'],
                        [0, '主提示词之后'],
                        [1, '聊天记录中'],
                    ]) +
                    pair(
                        num('depth', '插入深度', 0, 10000),
                        field('depth_role', '角色', [
                            [0, '系统'],
                            [1, '用户'],
                            [2, '助手'],
                        ]),
                    ) +
                    toggle('include_wi', '参与世界书扫描') +
                    fold(
                        '来源标签',
                        field('content_tags.world_info', '世界书') +
                            field('content_tags.file', '文件') +
                            field('content_tags.chat', '聊天'),
                    ),
            ) +
            card(
                '重排',
                toggle('rerank_enabled', '使用外部重排服务') +
                    hint(
                        '启用后会把查询与候选正文发给所选服务。酒馆不返回向量分数，权重为 0 时跳过重排，正值按重排分数选择。',
                    ) +
                    field('rerank_url', '重排地址') +
                    '<div data-keys="rerank"></div>' +
                    field('rerank_model', '模型') +
                    pair(num('rerank_top_n', '保留条数', 1, 150), num('rerank_hybrid_alpha', '重排权重', 0, 1, 0.01)) +
                    fold(
                        '去重指令',
                        toggle('rerank_deduplication_enabled', '请求模型去重') +
                            area('rerank_deduplication_instruction', '去重指令'),
                    ),
            ) +
            card(
                '配置备份',
                hint('导出配置已排除密钥。旧密钥需在酒馆中重新绑定。') +
                    row(
                        btn('backup', '导出当前配置'),
                        s.backupId ? btn('original', '导出升级前配置') : '',
                        btn('forget', '移除旧密钥'),
                    ),
            ) +
            '</div></div>'
        );
    }

    function keys() {
        for (const el of work.querySelectorAll('[data-keys]')) {
            const type = el.dataset.keys;
            try {
                const url = cleanUrl(serviceUrl(s, type));
                const host = new URL(url).host.toLowerCase();
                const bound = context().providerRequests.hasKey(url) && s.boundHosts?.[type] === host;
                el.className = 've2-row';
                el.innerHTML = btn('bind:' + type, bound ? '已确认连接' : '确认连接') + hint(esc(host));
                el.prepend(context().providerRequests.createKeyButton(url, { label: '管理密钥' }));
            } catch {
                el.textContent = '请填写不含凭据的服务地址';
            }
        }
    }

    function updateStatus() {
        const list = tasksFor(s, chatId());
        const stamp = signature(s);
        const n = list.filter((t) => t.enabled && status(s, t, stamp) === '可用').length;
        launch.querySelector('[data-count]').textContent = '可用任务 ' + n + ' / ' + list.length;
        $('[data-badge]').textContent = list.length || '';
        $('[data-chat]').textContent = chatId() || '未打开聊天';
        for (const root of [launch, work]) root.querySelector('[data-key="master_enabled"]').checked = s.master_enabled;
        if (!workBusy)
            message(!s.master_enabled ? '已暂停' : !s.enabled ? '自动检索已关闭' : `${s.source} · ${n} 个任务可用`);
    }

    function message(text, error = false) {
        $('[role=status]').textContent = text;
        $('[role=status]').classList.toggle('ve2-warn', error);
    }

    function busy(on) {
        workBusy = on;
        $('[data-action=cancel]').hidden = !on;
        $('[data-actions]').hidden = on;
        for (const el of work.querySelectorAll('.ve2-view,nav,header label')) el.inert = on;
        if (on) message('处理中…');
    }

    function open(next = page, stay = false) {
        const oldY = stay ? view.scrollTop : 0;
        const openDetails = stay ? [...view.querySelectorAll('details')].map((d) => d.open) : [];
        page = next;
        renderNo++;
        const render = { sources, tasks, hits, memory, settings }[page];
        for (const el of work.querySelectorAll('[data-page]'))
            el.setAttribute('aria-current', el.dataset.page === page ? 'page' : 'false');
        view.innerHTML = render();
        openDetails.forEach((v, i) => {
            const d = view.querySelectorAll('details')[i];
            if (d) d.open = v;
        });
        if (page === 'sources') for (const id of ['files', 'world_info']) picker(id).catch(fail);
        keys();
        $('[data-actions]').innerHTML = {
            sources: btn('preview', '预览') + btn('increment', '增量建库') + main('build', '新建任务'),
            tasks: btn('sources', '返回选材') + main('hits', '查看命中'),
            hits: main('test', '试查最近消息'),
            memory: main('summarize', '生成总结'),
            settings: main('close', '完成'),
        }[page];
        if (page === 'sources') $('[data-actions]').insertAdjacentHTML('afterbegin', btn('export', '导出'));
        if (!work.open) work.showModal();
        view.scrollTop = oldY;
        updateStatus();
    }

    function ask(title, body, value, yes = '确定') {
        if (modal.open) throw Error('请先关闭当前提示');
        const input = modal.querySelector('input');
        modal.querySelector('h3').textContent = title;
        modal.querySelector('.ve2-body').textContent = body;
        input.hidden = value === undefined;
        input.required = !input.hidden;
        input.value = value ?? '';
        modal.querySelector('[value=ok]').textContent = yes;
        modal.querySelector('[data-dismiss]').hidden = !yes;
        modal.returnValue = '';
        return new Promise((resolve) => {
            modal.addEventListener(
                'close',
                () => resolve(modal.returnValue === 'ok' ? input.hidden || input.value.trim() : false),
                { once: true },
            );
            modal.showModal();
            if (!input.hidden) input.select();
        });
    }

    function preview(items) {
        const sample = items
            .slice(0, 100)
            .map((x) => x.label + '\n' + x.text.slice(0, 2500) + (x.text.length > 2500 ? '…' : ''))
            .join('\n\n');
        return ask(
            '预览 · ' + items.length + ' 项',
            sample + (items.length > 100 ? '\n\n已显示前 100 项。' : ''),
            undefined,
            '关闭',
        );
    }

    function fail(e) {
        const msg = e.name === 'AbortError' ? '操作已停止' : e.message || String(e);
        if (work.open) message(msg, true);
        else if (e.name !== 'AbortError') toastr.warning(msg, '向量化增强', { escapeHtml: true });
    }

    async function change(el) {
        if (el.dataset.task != null) {
            tasksFor(s, chatId())[el.dataset.task].enabled = el.checked;
            app.save();
            return;
        }
        if (el.hasAttribute('data-draft') && app.draft) {
            app.draft.text = el.value;
            delete app.draft.saved;
            $('[data-action="index-draft"]')?.remove();
            return;
        }
        const path = el.dataset.key;
        const select = el.dataset.select;
        if (select === 'instruction') {
            s.query_instruction_preset = el.value;
            s.query_instruction_template = s.query_instruction_presets[el.value];
        } else if (select === 'template') {
            const option = [...s.template_presets.default, ...s.template_presets.custom].find((x) => x.id === el.value);
            if (!option) return;
            s.template = option.template;
            s.active_preset_id = option.id;
        } else if (select === 'tags') {
            const option = s.tagPresets.presets[el.value];
            if (!option) return;
            s.selected_content.chat.tag_rules = structuredClone(option.rules);
            s.selected_content.chat.apply_tags_to_first_message = !!option.applyToFirstMessage;
            s.tagPresets.activePresetId = option.id;
        } else if (path) {
            const parts = path.split('.');
            const key = parts.pop();
            const obj = parts.reduce((o, k) => o[k], s);
            const previous = obj[key];
            if (el.type === 'number' && (!el.value || !el.checkValidity())) {
                el.value = previous;
                throw Error('数值超出允许范围');
            }
            let value =
                el.type === 'checkbox'
                    ? el.checked
                    : el.type === 'number' || ['position', 'depth_role'].includes(key)
                      ? Number(el.value)
                      : el.value;
            if (key === 'content_blacklist')
                value = value
                    .split('\n')
                    .map((x) => x.trim())
                    .filter(Boolean);
            if (key.endsWith('_url') || key === 'url') {
                try {
                    if (value) value = cleanUrl(value);
                } catch (e) {
                    el.value = previous;
                    throw e;
                }
            }
            if (path === mem + 'autoSummarize.enabled' && value) {
                const id = chatId();
                if (
                    !id ||
                    !(await ask('启用自动总结', '收到回复后，符合条件的聊天内容会发送到所选模型。可能产生费用。')) ||
                    chatId() !== id
                ) {
                    el.checked = false;
                    return;
                }
                if (summaryProgress() == null) await setProgress(context().chat.length);
            }
            obj[key] = value;
            if (path.startsWith(chat + 'range.')) delete s.selected_content.chat.newRanges;
            if (key === 'master_enabled' && !value) app.operation?.abort();
            if (path === mem + 'source') {
                if (!['main', 'openai_compatible', 'google_openai'].includes(value)) throw Error('总结来源不可用');
                if (previous !== value && s.memory.autoSummarize.enabled) {
                    s.memory.autoSummarize.enabled = false;
                    toastr.info('已暂停自动总结，请确认新连接后重新启用。');
                }
            }
            app.save();
            if (path === 'source' || path === mem + 'source') open(page, true);
            else if (key === 'url' || key === 'rerank_url') keys();
            return;
        } else return;
        app.save();
        open(page, true);
    }

    async function action(id, arg) {
        const task = tasksFor(s, chatId())[arg];
        const c = s.selected_content.chat;
        const here = chatId();
        const size = context().chat.length;
        const presets = s.tagPresets;
        const templates = s.template_presets;
        switch (id) {
            case 'close':
                work.close();
                return;
            case 'sources':
            case 'hits':
            case 'settings':
                return open(id);
            case 'cancel':
                app.operation?.abort();
                app.cancelQuery();
                return;
            case 'refresh':
                return picker(arg);
            case 'all':
            case 'recent':
                c.enabled = true;
                delete c.newRanges;
                c.range = { start: id === 'all' ? 0 : Math.max(0, size - 20), end: -1 };
                break;
            case 'preview':
            case 'build':
            case 'increment':
            case 'export':
                return app.materials(id);
            case 'inspect':
                return app.materials('preview', task);
            case 'rebuild':
                return app.materials('build', task);
            case 'reselect':
                if (
                    (await ask(
                        '重新指定来源',
                        '将用选材页当前勾选的内容替换任务「' +
                            task.name +
                            '」的来源。重建完成后，已有引用也会使用新内容。',
                        undefined,
                        '使用当前选材',
                    )) &&
                    here === chatId()
                ) {
                    return app.materials('reselect', task);
                }
                return;
            case 'link': {
                const ref = references[$('[data-select=external]').value];
                linkTask(s, here, ref.id, ref.task.taskId);
                break;
            }
            case 'rename': {
                const name = await ask('重命名任务', '', task.name);
                if (!name) return;
                task.name = name;
                task.isCustomName = true;
                break;
            }
            case 'remove':
                if (
                    (await ask(
                        task.type === 'external' ? '解除引用' : '移除任务',
                        task.name + '\n移除原始任务后，其他聊天中的对应引用会失效。',
                    )) &&
                    chatId() === here
                )
                    app.remove(task);
                break;
            case 'purge':
                if (await ask('永久清理索引', '将删除已替换、移除或中断的 2.0 索引，操作不可撤销。'))
                    await app.run(() => app.cleanRetired());
                break;
            case 'rule':
                c.tag_rules.push({ type: 'include', value: '', enabled: true });
                break;
            case 'del-rule':
                c.tag_rules.splice(Number(arg), 1);
                break;
            case 'clear-rules':
                c.tag_rules = [];
                presets.activePresetId = null;
                break;
            case 'scan': {
                const found = new Set();
                for (const msg of context().chat.slice(-100)) {
                    for (const m of String(msg.mes).matchAll(/(?:<|\{)([\w\u4e00-\u9fff-]{1,48})(?=[\s>|])/gu))
                        found.add(m[1]);
                }
                if (!found.size) throw Error('最近 100 楼没有识别到标签');
                const tag = await ask('添加提取标签', [...found].slice(0, 80).join('、'), [...found][0]);
                if (tag) c.tag_rules.push({ type: 'include', value: tag, enabled: true });
                break;
            }
            case 'preset': {
                const name = await ask('保存标签预设', '', '标签预设');
                if (!name) return;
                const id = 'preset_' + Date.now();
                presets.presets[id] = {
                    id,
                    name,
                    rules: structuredClone(c.tag_rules),
                    applyToFirstMessage: c.apply_tags_to_first_message,
                };
                presets.activePresetId = id;
                break;
            }
            case 'del-preset':
                if (!presets.activePresetId) throw Error('请选择预设');
                if (await ask('删除标签预设', '保留当前规则。')) {
                    delete presets.presets[presets.activePresetId];
                    presets.activePresetId = null;
                }
                break;
            case 'save-template': {
                const name = await ask('保存提示词模板', '', '自定义模板');
                if (!name) return;
                s.active_preset_id = 'custom_' + Date.now();
                templates.custom.push({ id: s.active_preset_id, name, template: s.template });
                break;
            }
            case 'delete-template':
                if (!templates.custom.some((p) => p.id === s.active_preset_id)) throw Error('请选择自定义模板');
                if (await ask('删除自定义模板', '保留当前提示词。')) {
                    templates.custom = templates.custom.filter((p) => p.id !== s.active_preset_id);
                    s.active_preset_id = null;
                }
                break;
            case 'test':
                if (!s.master_enabled || !s.enabled || !here) throw Error('请打开聊天并启用检索');
                await app.queryChat(
                    context().chat.filter((m) => !m.is_system),
                    context().maxContext,
                    'normal',
                    true,
                );
                return;
            case 'summarize':
                return app.summary();
            case 'write':
                await app.run((job) => app.storeDraft(job));
                break;
            case 'index-draft':
                return app.run((job) => app.indexDraft(job));
            case 'export-draft':
                return download('总结.txt', app.draft.text);
            case 'progress': {
                const n = await ask('设置总结起点', '输入下一次总结的起始楼层', String(size));
                if (!n) return;
                if (!here || here !== chatId() || !/^\d+$/.test(n) || Number(n) > size) throw Error('楼层无效');
                await setProgress(Number(n));
                break;
            }
            case 'hidden': {
                const hidden = context().chat.flatMap((m, i) =>
                    m.is_system ? [{ label: '#' + i, text: m.mes || '' }] : [],
                );
                if (!hidden.length) throw Error('没有隐藏的楼层');
                return preview(hidden);
            }
            case 'hide':
            case 'show': {
                const end = c.range.end === -1 ? size - 1 : c.range.end;
                if (!here || c.range.start > end || end >= size) throw Error('楼层范围无效');
                if (
                    (await ask(
                        id === 'hide' ? '隐藏整段聊天' : '取消隐藏',
                        `#${c.range.start} 到 #${end}，包含此范围内的所有消息。`,
                    )) &&
                    chatId() === here
                ) {
                    await hideChatMessageRange(c.range.start, end, id === 'show');
                }
                break;
            }
            case 'bind': {
                const url = cleanUrl(serviceUrl(s, arg));
                const host = new URL(url).host.toLowerCase();
                if (!context().providerRequests.hasKey(url)) throw Error('请先在“管理密钥”中添加此主机的密钥');
                if (
                    await ask(
                        '确认使用服务',
                        `${host}\n将使用该主机在酒馆中当前激活的密钥。${arg === 'rerank' ? '重排会发送查询及候选正文。' : '总结会发送所选聊天。'}`,
                    )
                ) {
                    s.boundHosts ??= {};
                    s.boundHosts[arg] = host;
                }
                break;
            }
            case 'models': {
                const base = cleanUrl(serviceUrl(s, 'summary')).replace(/\/chat\/completions$/i, '');
                if (s.boundHosts?.summary !== new URL(base).host.toLowerCase()) throw Error('请先确认连接');
                const result = await provider(
                    base + (new URL(base).pathname === '/' ? '/v1' : '') + '/models',
                    null,
                    AbortSignal.timeout(15000),
                );
                const list = result.data?.map((m) => [m.id, m.id]) ?? [];
                if (!list.length) throw Error('没有可用模型');
                if ($('#ve2-models')) $('#ve2-models').innerHTML = options(list);
                message('已加载 ' + list.length + ' 个模型');
                return;
            }
            case 'backup':
                return download('向量化增强-配置.json', safeExport(s));
            case 'original': {
                const old = await SillyTavern.libs.localforage.getItem(s.backupId);
                if (!old) throw Error('备份保存在首次升级时使用的浏览器');
                return download('向量化增强-升级前.json', old);
            }
            case 'forget':
                if (!(await ask('移除旧密钥', '将删除旧插件配置中的 vLLM、重排与总结密钥。请先确认新的连接可用。')))
                    return;
                delete s.rerank_apiKey;
                delete s.vllm_api_key;
                for (const obj of [s.memory.google, s.memory.google_openai, s.memory.openai_compatible])
                    if (obj) delete obj.apiKey;
                break;
        }
        app.save();
        open(page, true);
    }

    modal.querySelector('[data-dismiss]').onclick = () => modal.close();
    for (const root of [work, launch]) {
        root.addEventListener('change', (e) => change(e.target).catch(fail));
        root.addEventListener('click', (e) => {
            const el = e.target.closest('button');
            if (el?.dataset.page) open(el.dataset.page);
            if (el?.dataset.action) action(...el.dataset.action.split(':')).catch(fail);
        });
    }
    work.addEventListener('close', () => {
        renderNo++;
        view.replaceChildren();
    });
    updateStatus();
    return {
        open,
        ask,
        preview,
        busy,
        message,
        fail,
        status: updateStatus,
        reset() {
            if (modal.open) modal.close();
            if (work.open) open(page);
            updateStatus();
        },
        refreshHits() {
            if (work.open && page === 'hits') open(page);
        },
        progress({ written, processed, total, waiting }) {
            message(
                '已写入 ' +
                    written +
                    ' 块 · ' +
                    processed +
                    '/' +
                    total +
                    ' 项' +
                    (waiting ? ' · 等待 ' + waiting + ' 秒' : ''),
            );
        },
        destroy() {
            if (modal.open) modal.close();
            work.close();
            for (const root of [launch, work, modal]) root.remove();
        },
    };
}
