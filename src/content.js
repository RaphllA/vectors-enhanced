const DEFAULT_CHUNK_SIZE = 768;
const DEFAULT_OVERLAP_PERCENT = 0;
const XML_SCAN_LIMIT = 200;
const CLOSING_QUOTES = '”’"」』）》】)';
const CJK_SENTENCE_END = '。！？…；';
const ASCII_SENTENCE_END = '.!?;';
const CLAUSE_BREAK = '，、：,';

const XML_TAG_START_RE = /^<\/?[A-Za-z_][\w:-]*/;
const HISTORY_STORY_RE = /<history_story(?:\s[^>]*)?>[\s\S]*?<\/history_story>/gi;
const CHAPTER_RE =
    /^[ \t\u3000]*(?:第[ \t\u3000]*(?:[一二三四五六七八九十百千万零壹贰叁肆伍陆柒捌玖拾佰仟萬]+|\d+)[ \t\u3000]*(?:章節|章节|[章节節回話话卷篇部])|(?:Chapter|Part)[ \t]+(?:[一二三四五六七八九十百千万零壹贰叁肆伍陆柒捌玖拾佰仟萬]+|\d+|[IVX]+)\.?(?=$|[ \t]*[:：\-—]|[ \t]+\S)|(?:序章|序言|序|前言|引言|楔子|尾声|尾聲|后记|後記|终章|終章|番外(?:[ \t\u3000]*[一二三四五六七八九十\d]+)?|外传|外傳|Prologue|Epilogue|Preface|Introduction|Afterword|Extra|Side Story)(?=$|[ \t\u3000]*[:：\-—]|[ \t\u3000]+\S))[^\n\r]{0,100}$/gim;

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRegex(pattern) {
    if (typeof pattern !== 'string') throw new TypeError('正则规则必须为字符串');
    try {
        return new RegExp(pattern, 'gi');
    } catch {
        throw new Error('正则规则语法无效');
    }
}

function isWs(code) {
    return code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 0x3000 || code === 0xfeff;
}

function isSplitSurrogate(text, index) {
    if (index <= 0 || index >= text.length) return false;
    const prev = text.charCodeAt(index - 1);
    const curr = text.charCodeAt(index);
    return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function normalizeBlacklist(blacklist) {
    if (blacklist == null) return [];
    if (!Array.isArray(blacklist)) throw new TypeError('黑名单必须为数组');
    const terms = [];
    for (const item of blacklist) {
        if (typeof item === 'string') {
            const cleaned = item.trim().toLowerCase();
            if (cleaned) terms.push(cleaned);
        }
    }
    return terms;
}

function isBlacklisted(text, terms) {
    if (terms.length === 0) return false;
    const lower = text.toLowerCase();
    for (const term of terms) {
        if (lower.includes(term)) return true;
    }
    return false;
}

function extractXmlTag(text, tag) {
    const escaped = escapeRegex(tag);
    const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'gi');
    const results = [];
    for (const match of text.matchAll(regex)) {
        const content = match[1].trim();
        if (content) results.push(content);
    }
    return results;
}

function extractCurlyTag(text, tag) {
    const prefix = `{${tag}|`.toLowerCase();
    const prefixLen = tag.length + 2;
    const stack = [];
    const rawMatches = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '{') {
            stack.push(i);
        } else if (ch === '}' && stack.length > 0) {
            const open = stack.pop();
            if (i - open >= prefixLen && text.slice(open, open + prefixLen).toLowerCase() === prefix) {
                const content = text.slice(open + prefixLen, i).trim();
                if (content) rawMatches.push({ start: open, end: i + 1, content });
            }
        }
    }
    rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
    const results = [];
    let lastEnd = -1;
    for (const match of rawMatches) {
        if (match.start >= lastEnd) {
            results.push(match.content);
            lastEnd = match.end;
        }
    }
    return results;
}

function compileRules(rules, blacklist) {
    if (rules != null && !Array.isArray(rules)) throw new TypeError('标签规则必须为数组');
    const blackTerms = normalizeBlacklist(blacklist);
    const excludeRegexes = [];
    const includeSpecs = [];
    const cleanupRegexes = [];

    for (const rule of rules || []) {
        if (!rule || typeof rule !== 'object' || !rule.enabled) continue;
        if (rule.type === 'exclude') {
            const tag = typeof rule.value === 'string' ? rule.value.trim() : '';
            if (!tag) continue;
            const escaped = escapeRegex(tag);
            excludeRegexes.push(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, 'gi'));
        } else if (rule.type === 'include') {
            const tag = typeof rule.value === 'string' ? rule.value.trim() : '';
            if (tag) includeSpecs.push({ kind: 'tag', tag });
        } else if (rule.type === 'regex_include') {
            if (rule.value === '') continue;
            includeSpecs.push({ kind: 'regex', regex: compileRegex(rule.value) });
        } else if (rule.type === 'regex_exclude') {
            if (rule.value === '') continue;
            cleanupRegexes.push(compileRegex(rule.value));
        }
    }

    return (text) => {
        const source = text == null ? '' : String(text);
        if (!source) return '';

        let working = source;
        for (const regex of excludeRegexes) working = working.replace(regex, '');

        const extracted = [];
        if (includeSpecs.length > 0) {
            for (const spec of includeSpecs) {
                if (spec.kind === 'tag') {
                    extracted.push(...extractXmlTag(working, spec.tag), ...extractCurlyTag(working, spec.tag));
                } else {
                    for (const match of working.matchAll(spec.regex)) {
                        if (typeof match[1] === 'string' && match[1].trim()) extracted.push(match[1].trim());
                    }
                }
            }
        } else {
            extracted.push(working);
        }

        const kept = [];
        for (let block of extracted) {
            for (const regex of cleanupRegexes) block = block.replace(regex, '');
            const trimmed = block.trim();
            if (trimmed && !isBlacklisted(trimmed, blackTerms)) kept.push(trimmed);
        }

        return kept
            .join('\n\n')
            .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
            .trim();
    };
}

function resolveIndices(length, selection) {
    const ranges =
        Array.isArray(selection?.newRanges) && selection.newRanges.length > 0
            ? selection.newRanges
            : selection?.range
              ? [selection.range]
              : [{ start: 0, end: -1 }];
    const seen = new Set();
    const indices = [];
    for (const r of ranges) {
        if (!r || typeof r !== 'object') continue;
        const rawStart = Number(r.start ?? 0);
        const rawEnd = r.end === undefined || r.end === null ? -1 : Number(r.end);
        if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
        const start = Math.max(0, Math.trunc(rawStart));
        const end = rawEnd === -1 ? length - 1 : Math.min(length - 1, Math.trunc(rawEnd));
        for (let i = start; i <= end; i++) {
            if (!seen.has(i)) {
                seen.add(i);
                indices.push(i);
            }
        }
    }
    return indices;
}

export function selectMessages(chat, selection, blacklist = [], substitute = (x) => x) {
    if (typeof substitute !== 'function') throw new TypeError('模板替换函数无效');
    if (blacklist != null && !Array.isArray(blacklist)) throw new TypeError('黑名单必须为数组');
    if (!Array.isArray(chat) || chat.length === 0 || selection?.enabled === false) return [];

    const includeHidden = Boolean(selection?.include_hidden);
    const types =
        selection?.types && typeof selection.types === 'object' ? selection.types : { user: true, assistant: true };
    const rules = Array.isArray(selection?.tag_rules) ? selection.tag_rules : [];
    const extract = compileRules(rules, blacklist);
    const applyToFirst = Boolean(selection?.apply_tags_to_first_message);
    const results = [];

    for (const index of resolveIndices(chat.length, selection)) {
        const msg = chat[index];
        if (!msg || typeof msg !== 'object') continue;
        if (msg.is_system === true && !includeHidden) continue;
        const isUser = msg.is_user === true;
        if (isUser ? !types.user : !types.assistant) continue;

        const raw = typeof msg.mes === 'string' ? substitute(msg.mes) : '';
        const substituted = typeof raw === 'string' ? raw : String(raw ?? '');
        const processed = isUser || (index === 0 && !applyToFirst) ? substituted : extract(substituted);
        const text = processed.trim();
        if (!text) continue;

        results.push({ kind: 'chat', locator: String(index), label: `#${index}`, text, isUser });
    }
    return results;
}

function parseSettings(settings) {
    const cfg = settings && typeof settings === 'object' ? settings : {};
    const rawSize = cfg.chunk_size;
    let chunkSize = DEFAULT_CHUNK_SIZE;
    if (rawSize === 0 || rawSize === Infinity) {
        chunkSize = 0;
    } else if (typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0) {
        chunkSize = Math.max(1, Math.floor(rawSize));
    }

    const rawOverlap = cfg.overlap_percent;
    let overlapPercent = DEFAULT_OVERLAP_PERCENT;
    if (rawOverlap !== undefined && rawOverlap !== null) {
        overlapPercent =
            typeof rawOverlap === 'number' && Number.isFinite(rawOverlap) ? Math.min(50, Math.max(0, rawOverlap)) : 0;
    }

    const rawDelim = typeof cfg.force_chunk_delimiter === 'string' ? cfg.force_chunk_delimiter : '';
    const delimiter = rawDelim.trim() ? rawDelim.trim() : rawDelim.includes('\n') ? rawDelim : '';
    return { chunkSize, overlapPercent, delimiter };
}

function splitByHistoryStory(text) {
    const parts = [];
    let cursor = 0;
    for (const match of text.matchAll(HISTORY_STORY_RE)) {
        if (match.index > cursor) {
            const before = text.slice(cursor, match.index).trim();
            if (before) parts.push(before);
        }
        const block = match[0].trim();
        if (block) parts.push(block);
        cursor = match.index + match[0].length;
    }
    if (parts.length === 0) return [text];
    if (cursor < text.length) {
        const tail = text.slice(cursor).trim();
        if (tail) parts.push(tail);
    }
    return parts;
}

function splitByChapters(text) {
    const starts = [];
    for (const match of text.matchAll(CHAPTER_RE)) {
        if (starts.length === 0 || match.index > starts[starts.length - 1]) starts.push(match.index);
    }
    if (starts.length === 0) return [text];
    const sections = [];
    let cursor = 0;
    for (const pos of starts) {
        if (pos > cursor) {
            const slice = text.slice(cursor, pos).trim();
            if (slice) sections.push(slice);
        }
        cursor = pos;
    }
    const tail = text.slice(cursor).trim();
    if (tail) sections.push(tail);
    return sections.length > 0 ? sections : [text];
}

function findXmlTagSpan(text, pos, minPos) {
    const backMin = Math.max(minPos, pos - XML_SCAN_LIMIT);
    let lt = -1;
    for (let i = pos - 1; i >= backMin; i--) {
        const ch = text[i];
        if (ch === '>') return null;
        if (ch === '<') {
            lt = i;
            break;
        }
    }
    if (lt < 0 || !XML_TAG_START_RE.test(text.slice(lt, pos))) return null;
    const fwdMax = Math.min(text.length, pos + XML_SCAN_LIMIT);
    for (let i = pos; i < fwdMax; i++) {
        const ch = text[i];
        if (ch === '<') return null;
        if (ch === '>') return { start: lt, end: i + 1 };
    }
    return null;
}

function adjustEndForUtf16(text, start, end) {
    if (isSplitSurrogate(text, end)) {
        return end - 1 > start ? end - 1 : Math.min(text.length, end + 1);
    }
    return end;
}

function findSplitPoint(text, start, maxEnd) {
    let limit = maxEnd;
    const openTag = findXmlTagSpan(text, maxEnd, start);
    if (openTag && openTag.start > start) limit = openTag.start;
    const minEnd = start + Math.max(1, Math.floor((limit - start) * 0.4));

    for (let i = limit; i >= minEnd; i--) {
        if (i < text.length && text[i - 1] === '\n' && text[i] === '\n') return adjustEndForUtf16(text, start, i);
        if (i >= 2 && text[i - 2] === '\n' && text[i - 1] === '\n') return adjustEndForUtf16(text, start, i);
        if (text[i - 1] === '>' && (i === text.length || text[i] === '\n' || text[i] === '<')) {
            const scanMin = Math.max(start, i - 64);
            for (let j = i - 2; j >= scanMin; j--) {
                if (text[j] === '>' || text[j] === '\n') break;
                if (text[j] === '<') {
                    if (text[j + 1] === '/' && XML_TAG_START_RE.test(text.slice(j, i)))
                        return adjustEndForUtf16(text, start, i);
                    break;
                }
            }
        }
    }

    for (let i = limit; i >= minEnd; i--) {
        if (text[i - 1] === '\n') return adjustEndForUtf16(text, start, i);
    }

    for (let i = limit - 1; i >= minEnd - 1; i--) {
        const ch = text[i];
        const isEnd =
            CJK_SENTENCE_END.includes(ch) ||
            (ASCII_SENTENCE_END.includes(ch) &&
                (i + 1 >= text.length || isWs(text.charCodeAt(i + 1)) || CLOSING_QUOTES.includes(text[i + 1])));
        if (isEnd) {
            let end = i + 1;
            while (end < limit && CLOSING_QUOTES.includes(text[end])) end++;
            if (end >= minEnd) return adjustEndForUtf16(text, start, end);
        }
    }

    for (let i = limit - 1; i >= minEnd; i--) {
        if (CLAUSE_BREAK.includes(text[i]) || isWs(text.charCodeAt(i))) {
            return adjustEndForUtf16(text, start, i + 1);
        }
    }
    return adjustEndForUtf16(text, start, limit);
}

function computeNextStart(text, start, end, overlap) {
    if (overlap <= 0) return end;
    let next = Math.max(start + 1, end - overlap);
    const tag = findXmlTagSpan(text, next, start);
    if (tag) {
        if (tag.end < end) next = tag.end;
        else if (tag.start > start) next = tag.start;
    }
    if (isSplitSurrogate(text, next)) {
        next = next + 1 < end ? next + 1 : next - 1 > start ? next - 1 : Math.min(text.length, next + 1);
    }
    while (next < end && isWs(text.charCodeAt(next))) next++;
    return next > start ? next : end;
}

function* chunkSegment(rawText, chunkSize, overlapPercent) {
    const text = rawText.trim();
    if (!text) return;
    if (chunkSize === 0 || text.length <= chunkSize) {
        yield text;
        return;
    }

    const overlap = Math.min(Math.floor((chunkSize * overlapPercent) / 100), chunkSize - 1);
    let start = 0;
    let prevCovered = 0;

    while (start < text.length) {
        while (start < text.length && isWs(text.charCodeAt(start))) start++;
        if (start >= text.length) break;

        const maxEnd = Math.min(text.length, start + chunkSize);
        const end = maxEnd >= text.length ? text.length : findSplitPoint(text, start, maxEnd);
        let r = end;
        while (r > start && isWs(text.charCodeAt(r - 1))) r--;

        const advanced = r > prevCovered;
        if (advanced) {
            let l = start;
            while (l < r && isWs(text.charCodeAt(l))) l++;
            if (l < r) {
                yield text.slice(l, r);
                prevCovered = r;
            }
        }

        if (end >= text.length) break;
        start = advanced ? computeNextStart(text, start, end, overlap) : end;
    }
}

export function* splitItem(item, settings = {}) {
    if (!item || typeof item !== 'object' || typeof item.text !== 'string') return;
    const normalized = (item.text.includes('\r') ? item.text.replace(/\r\n?/g, '\n') : item.text).trim();
    if (!normalized) return;

    const { chunkSize, overlapPercent, delimiter } = parseSettings(settings);
    const parts =
        delimiter && normalized.includes(delimiter)
            ? normalized
                  .split(delimiter)
                  .map((part) => part.trim())
                  .filter(Boolean)
            : [normalized];

    if (chunkSize === 0) {
        for (const part of parts) yield part;
        return;
    }

    for (const part of parts) {
        for (const storyPart of splitByHistoryStory(part)) {
            const sections =
                item.kind === 'file' || storyPart.length > chunkSize ? splitByChapters(storyPart) : [storyPart];
            for (const section of sections) {
                yield* chunkSegment(section, chunkSize, overlapPercent);
            }
        }
    }
}
