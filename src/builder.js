import { splitItem } from './content.js';

const DEFAULT_BATCH_SIZE = 50;
const abortError = () => Object.assign(new Error('索引构建已取消'), { name: 'AbortError' });

function assertActive(check, signal) {
    if (signal?.aborted) throw abortError();
    check?.();
}

function computeHash(hash, input) {
    const value = hash(input);
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('哈希函数必须返回安全整数');
    return value === 0 ? 0 : value;
}

function resolveBatchConfig(settings) {
    const cfg = settings ?? {};
    const b = Number(cfg.batch_size),
        c = Number(cfg.batch_delay_chunks),
        s = Number(cfg.batch_delay_seconds);
    const base = Number.isFinite(b) && b >= 1 ? Math.min(DEFAULT_BATCH_SIZE, Math.floor(b)) : DEFAULT_BATCH_SIZE;
    const active =
        Boolean(cfg.batch_delay_enabled) && Number.isFinite(c) && Math.floor(c) >= 1 && Number.isFinite(s) && s > 0;
    const delayChunks = active ? Math.floor(c) : 0;
    return { maxBatch: active ? Math.min(base, delayChunks) : base, delayChunks, delaySeconds: active ? s : 0 };
}

function waitSeconds(seconds, signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, seconds * 1000);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

function verifyStoredHashes(saved, expectedHashes) {
    if (!Array.isArray(saved)) throw new Error('向量列表响应格式无效');
    const seen = new Set();
    for (const raw of saved) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw new Error('向量列表包含无效哈希');
        const h = raw === 0 ? 0 : raw;
        if (seen.has(h)) throw new Error(`向量列表存在重复哈希：${h}`);
        if (!expectedHashes.has(h)) throw new Error(`向量列表包含未预期哈希：${h}`);
        seen.add(h);
    }
    if (seen.size !== expectedHashes.size)
        throw new Error(`向量写入不完整，缺失 ${expectedHashes.size - seen.size} 个分块`);
}

export async function buildIndex(options = {}) {
    const { items, settings, api, hash, check, signal, onProgress, id } = options;
    const { maxBatch, delayChunks, delaySeconds } = resolveBatchConfig(settings);
    const spans = [],
        fingerprints = [],
        expectedHashes = new Set(),
        total = items.length;
    let batch = [],
        nextIndex = 0,
        written = 0,
        processed = 0,
        sinceDelay = 0;
    const flush = async (hasMore) => {
        assertActive(check, signal);
        const payload = batch;
        batch = [];
        await api('insert', { collectionId: id, items: payload }, signal);
        assertActive(check, signal);
        written += payload.length;
        sinceDelay += payload.length;
        const shouldWait = hasMore && delayChunks > 0 && sinceDelay >= delayChunks;
        if (shouldWait) sinceDelay = 0;
        onProgress?.({ written, processed, total, waiting: shouldWait ? delaySeconds : 0 });
        if (shouldWait) {
            await waitSeconds(delaySeconds, signal);
            assertActive(check, signal);
        }
    };
    assertActive(check, signal);
    for (const item of items) {
        assertActive(check, signal);
        if (!item || typeof item !== 'object') throw new Error('源条目格式无效');
        const { kind, locator, text } = item,
            label = item.label ?? '';
        if (
            typeof kind !== 'string' ||
            !kind.trim() ||
            locator == null ||
            locator === '' ||
            typeof label !== 'string' ||
            typeof text !== 'string'
        )
            throw new Error('源条目字段无效');
        fingerprints.push([kind, locator, computeHash(hash, text)]);
        if (text.trim()) {
            let firstChunkIndex = -1;
            for (const chunk of splitItem(item, settings)) {
                assertActive(check, signal);
                if (typeof chunk !== 'string') throw new Error('分块内容必须为字符串');
                if (!chunk.trim()) continue;
                const limit = delayChunks > 0 ? Math.min(maxBatch, delayChunks - sinceDelay) : maxBatch;
                if (batch.length >= limit) await flush(true);
                const index = nextIndex++,
                    chunkHash = computeHash(hash, `${index}\0${chunk}`);
                if (expectedHashes.has(chunkHash)) throw new Error(`分块哈希冲突：${chunkHash}`);
                expectedHashes.add(chunkHash);
                if (firstChunkIndex === -1) firstChunkIndex = index;
                batch.push({ index, text: chunk, hash: chunkHash });
            }
            if (firstChunkIndex === -1) throw Error('切分后没有正文，请检查分隔符');
            spans.push([firstChunkIndex, kind, locator, label]);
        }
        processed += 1;
    }
    if (!nextIndex) throw Error('没有可写入的内容');
    if (batch.length > 0) await flush(false);
    if (written !== nextIndex || expectedHashes.size !== nextIndex) throw new Error('分块计数校验失败');
    if (expectedHashes.size > 0) {
        assertActive(check, signal);
        const saved = await api('list', { collectionId: id }, signal);
        assertActive(check, signal);
        verifyStoredHashes(saved, expectedHashes);
    }
    return { id, spans, fingerprints, itemCount: written, originalItemCount: total };
}
