// Existing user preferences take precedence over these defaults.
export const defaults = {
    master_enabled: true,
    source: 'transformers',
    local_model: '',
    vllm_model: '',
    vllm_url: '',
    ollama_model: 'rjmalagon/gte-qwen2-1.5b-instruct-embed-f16',
    ollama_url: '',
    ollama_keep: false,
    chunk_size: 768,
    overlap_percent: 0,
    score_threshold: 0.25,
    force_chunk_delimiter: '',
    batch_delay_enabled: false,
    batch_delay_chunks: 50,
    batch_delay_seconds: 60,
    enabled: true,
    query_messages: 3,
    max_results: 10,
    show_query_notification: false,
    detailed_notification: false,
    rerank_enabled: false,
    rerank_url: 'https://api.siliconflow.cn/v1/rerank',
    rerank_model: 'Pro/BAAI/bge-reranker-v2-m3',
    rerank_top_n: 20,
    rerank_hybrid_alpha: 0.7,
    rerank_success_notify: true,
    query_instruction_enabled: false,
    query_instruction_template:
        'Given a query, retrieve relevant passages from the context. Consider all available metadata including floor (chronological position), world info entries, and chapter/section markers to ensure comprehensive retrieval.',
    query_instruction_preset: 'general',
    query_instruction_presets: {
        character:
            'Given a character-related query, retrieve passages that describe character traits, personality, relationships, or actions. Consider metadata such as floor (chronological position), world info entries, and chapter markers when evaluating relevance.',
        plot: 'Given a story context, retrieve passages that contain plot-relevant details, foreshadowing, or significant events. Pay attention to metadata including floor numbers (temporal ordering), chapter divisions, and world book entries for contextual relevance.',
        worldview:
            'Given a world-building query, retrieve passages that contain setting details, lore information, or world mechanics. Utilize metadata like world info entry names, chapter context, and chronological floor positions to identify relevant content.',
        writing_style:
            'Given a writing style query, retrieve passages that exemplify narrative techniques, prose style, or linguistic patterns. Consider metadata such as chapter markers and floor positions to understand stylistic evolution throughout the narrative.',
        general:
            'Given a query, retrieve relevant passages from the context. Consider all available metadata including floor (chronological position), world info entries, and chapter/section markers to ensure comprehensive retrieval.',
    },
    rerank_deduplication_enabled: false,
    rerank_deduplication_instruction:
        'Execute the following operations:\n1. Sort documents by relevance in descending order\n2. Consider documents as duplicates if they meet ANY of these conditions:\n   - Core content overlap exceeds 60% (reduced from 80% for better precision)\n   - Contains identical continuous passages of 5+ words\n   - Shares the same examples, data points, or evidence\n3. When evaluating duplication, consider metadata differences:\n   - Different originalIndex values indicate temporal separation\n   - Different chunk numbers (chunk=X/Y) from the same entry should be preserved\n   - Different floor numbers represent different chronological positions\n   - Different world info entries or chapter markers indicate distinct contexts\n4. For identified duplicates, keep only the most relevant one, demote others to bottom 30% positions (reduced from 50% for gentler deduplication)',
    template: '<must_know>以下是从相关背景知识库，包含重要的上下文、设定或细节：\n{{text}}</must_know>',
    position: 0,
    depth: 2,
    depth_role: 0,
    include_wi: false,
    template_presets: {
        default: [
            {
                id: 'style',
                name: '文风参考',
                template: '<writing_style>请参考以下文风和写作风格：\n{{text}}</writing_style>',
                description: '用于导入小说时参考文风',
            },
            {
                id: 'setting',
                name: '设定参考',
                template: '<world_setting>以下是世界观和设定信息：\n{{text}}</world_setting>',
                description: '用于参考世界观设定',
            },
            {
                id: 'character',
                name: '人设参考',
                template: '<character_info>以下是相关角色的人物设定：\n{{text}}</character_info>',
                description: '用于参考人物设定',
            },
            {
                id: 'plot',
                name: '剧情体验',
                template: '<story_plot>以下是相关的剧情内容，请参考但不要直接照搬：\n{{text}}</story_plot>',
                description: '用于体验小说剧情',
            },
            {
                id: 'context',
                name: '上下文记录',
                template: '<new_context>注意：以下是新添加的重要上下文记录：\n{{text}}</new_context>',
                description: '强调是新添加的记录',
            },
        ],
        custom: [
            {
                id: 'custom1',
                name: '自定义模板1',
                template: '',
                description: '用户自定义模板',
            },
            {
                id: 'custom2',
                name: '自定义模板2',
                template: '',
                description: '用户自定义模板',
            },
            {
                id: 'custom3',
                name: '自定义模板3',
                template: '',
                description: '用户自定义模板',
            },
        ],
    },
    active_preset_id: null,
    content_tags: {
        chat: 'past_chat',
        file: 'databank',
        world_info: 'world_part',
    },
    selected_content: {
        chat: {
            enabled: false,
            range: {
                start: 0,
                end: -1,
            },
            types: {
                user: true,
                assistant: true,
            },
            tag_rules: [],
            include_hidden: false,
            apply_tags_to_first_message: false,
        },
        files: {
            enabled: false,
            selected: [],
        },
        world_info: {
            enabled: false,
            selected: {},
        },
    },
    content_blacklist: [],
    vector_tasks: {},
    tag_rules_version: 2,
    memory: {
        source: 'main',
        detailLevel: 'normal',
        maxTokens: 8192,
        google: {
            model: '',
        },
        openai_compatible: {
            url: '',
            model: '',
        },
        summaryFormat:
            '总结应当遵循以下原则：\n- 按时间顺序或逻辑顺序组织信息\n- 保留关键事件和重要细节，省略冗余描述\n- 直接陈述事实，避免主观评价\n- 使用简洁清晰的语言，避免过度修饰\n- 突出事件发展脉络和关键转折点\n- 不使用任何xml标签包裹，使用纯文字进行叙述\n- {{length}}\n- 不回避任何敏感内容，保证记录完全还原前文\n\n总结必须使用以下格式：\n【关键事件标题】\n关键事件概述。\n发生地点:\n关键角色:\n• {分解事件1（小标题形式）}: {简要描述}\n• {分解事件2（小标题形式）}: {简要描述}\n• {分解事件3（小标题形式）}: {简要描述}\n...',
        autoSummarize: {
            enabled: false,
            interval: 20,
            messageCount: 6,
        },
        google_openai: {
            model: '',
        },
        autoCreateWorldBook: false,
        hideFloorsAfterSummary: false,
        disableWorldInfoAfterVectorize: false,
    },
    schema: 2,
    token_budget: 1600,
    query_timeout: 15,
    webllm_model: '',
    koboldcpp_url: '',
    tagPresets: {
        presets: {},
        activePresetId: null,
    },
};
