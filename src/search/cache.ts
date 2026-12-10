/**
 * Short-lived in-memory cache for read-only iFood search responses.
 *
 * Assistants often call ifood_compare_prices repeatedly for the same product
 * while adjusting sortBy, exclude, or limit. Caching raw iFood responses per
 * (user, endpoint alias, rounded coordinates, size, normalized term) for a
 * couple of minutes cuts latency from ~10–30s to <1ms and avoids 429 limits.
 */

import { normalize } from "./compare.js";

type CacheEntry = { data: unknown; expiresAt: number };

const DEFAULT_TTL_MS = 2 * 60_000;
const MAX_ENTRIES = 100;

function envTtlMs(): number {
  const raw = process.env.IFOOD_SEARCH_CACHE_TTL_MS;
  if (raw === undefined || raw === "") return DEFAULT_TTL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TTL_MS;
}

function roundCoord(v: unknown): string {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(4) : "";
}

export class SearchCache {
  private entries = new Map<string, CacheEntry>();

  constructor(
    private readonly ttlMs: () => number = envTtlMs,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = MAX_ENTRIES
  ) {}

  key(parts: {
    userKey: string;
    alias: string;
    term: string;
    latitude: unknown;
    longitude: unknown;
    size: unknown;
  }): string {
    return [
      parts.userKey,
      parts.alias,
      roundCoord(parts.latitude),
      roundCoord(parts.longitude),
      String(parts.size ?? ""),
      normalize(parts.term).trim().replace(/\s+/g, " "),
    ].join("|");
  }

  get(key: string): unknown | undefined {
    if (this.ttlMs() <= 0) return undefined;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return structuredClone(hit.data);
  }

  set(key: string, data: unknown): void {
    const ttl = this.ttlMs();
    if (ttl <= 0) return;
    const t = this.now();
    // Opportunistic expiry sweep before evicting live entries.
    if (this.entries.size >= this.maxEntries) {
      for (const [k, v] of this.entries) if (v.expiresAt <= t) this.entries.delete(k);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { data: structuredClone(data), expiresAt: t + ttl });
  }

  clearUser(userKey: string): void {
    const prefix = `${userKey}|`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const ifoodSearchCache = new SearchCache();
