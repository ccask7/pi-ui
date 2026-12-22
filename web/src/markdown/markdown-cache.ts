/**
 * Bounded LRU cache for completed Markdown render trees.
 *
 * Entries live outside React component lifetimes so switching sessions (which
 * unmounts MessageList) can still reuse parsed React elements. Values contain
 * only stable component descriptors/plain data — never callbacks bound to an
 * old conversation or React state.
 */
export const MARKDOWN_CACHE_MAX_ENTRIES = 200;
export const MARKDOWN_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export interface MarkdownCacheStats {
	hits: number;
	misses: number;
	evictions: number;
	entries: number;
	estimatedBytes: number;
	maxEntries: number;
	maxBytes: number;
	hitRate: number;
}

type CacheValue = unknown;
interface Entry {
	key: string;
	value: CacheValue;
	/** Complete original source text kept for collision-safe hit verification. */
	source: string;
	size: number;
}

let maxEntries = MARKDOWN_CACHE_MAX_ENTRIES;
let maxBytes = MARKDOWN_CACHE_MAX_BYTES;
let estimatedBytes = 0;
let hits = 0;
let misses = 0;
let evictions = 0;
const entries = new Map<string, Entry>();

export function getMarkdownCache(
	key: string,
	expectedSource?: string,
): { hit: true; value: CacheValue } | { hit: false } {
	const entry = entries.get(key);
	if (!entry) {
		misses++;
		return { hit: false };
	}
	// Hash/key collisions must never return another message's content.
	if (expectedSource !== undefined && entry.source !== expectedSource) {
		misses++;
		return { hit: false };
	}
	hits++;
	// Refresh LRU position.
	entries.delete(key);
	entries.set(key, entry);
	return { hit: true, value: entry.value };
}

export function setMarkdownCache(key: string, value: CacheValue, size: number, source = ""): void {
	if (!Number.isFinite(size) || size <= 0) return;
	if (size > maxBytes) return;
	const prev = entries.get(key);
	if (prev) {
		estimatedBytes -= prev.size;
		entries.delete(key);
	}
	while (entries.size > 0 && (entries.size >= maxEntries || estimatedBytes + size > maxBytes)) {
		const oldest = entries.keys().next().value;
		if (oldest === undefined) break;
		const victim = entries.get(oldest);
		if (!victim) break;
		entries.delete(oldest);
		estimatedBytes -= victim.size;
		evictions++;
	}
	entries.set(key, { key, value, source, size });
	estimatedBytes += size;
}

export function clearMarkdownCache(): void {
	entries.clear();
	estimatedBytes = 0;
	hits = 0;
	misses = 0;
	evictions = 0;
}

export function configureMarkdownCache(limits: { maxEntries?: number; maxBytes?: number }): void {
	if (limits.maxEntries !== undefined && limits.maxEntries > 0) maxEntries = limits.maxEntries;
	if (limits.maxBytes !== undefined && limits.maxBytes > 0) maxBytes = limits.maxBytes;
}

export function getMarkdownCacheStats(): MarkdownCacheStats {
	const total = hits + misses;
	return {
		hits,
		misses,
		evictions,
		entries: entries.size,
		estimatedBytes,
		maxEntries,
		maxBytes,
		hitRate: total > 0 ? hits / total : 0,
	};
}
