/**
 * A map bounded by entry count and by the total length of its keys (in UTF-16 code
 * units). Module-level caches keyed by query text use it, so a stream of distinct
 * (possibly untrusted) paths cannot grow memory without bound. A key longer than the
 * whole key budget is not kept.
 *
 * Eviction approximates least-recently-used with a second chance: a read only marks the
 * entry, and an entry marked since it was last checked is moved to the newest position
 * instead of being evicted. Reads stay as cheap as a plain Map lookup.
 */
export class BoundedCache<V> {
  readonly name: string;
  readonly maxEntries: number;
  readonly maxKeyUnits: number;
  private readonly map = new Map<string, { value: V; used: boolean }>();
  private units = 0;

  constructor(name: string, maxEntries: number, maxKeyUnits: number) {
    this.name = name;
    this.maxEntries = maxEntries;
    this.maxKeyUnits = maxKeyUnits;
    registry.push(this as BoundedCache<unknown>);
  }

  get size(): number {
    return this.map.size;
  }

  /** Total length of the keys held. */
  get keyUnits(): number {
    return this.units;
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (!entry.used) {
      entry.used = true;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    const map = this.map;
    if (map.has(key)) {
      map.delete(key);
      this.units -= key.length;
    }
    if (key.length > this.maxKeyUnits) {
      return;
    }
    // Each pass either evicts an entry or clears one mark, so this ends.
    while (map.size > 0 && (map.size >= this.maxEntries || this.units + key.length > this.maxKeyUnits)) {
      const [oldestKey, oldest] = map.entries().next().value as [string, { value: V; used: boolean }];
      map.delete(oldestKey);
      if (oldest.used) {
        oldest.used = false;
        map.set(oldestKey, oldest);
      } else {
        this.units -= oldestKey.length;
      }
    }
    map.set(key, { value, used: false });
    this.units += key.length;
  }

  clear(): void {
    this.map.clear();
    this.units = 0;
  }
}

const registry: BoundedCache<unknown>[] = [];

/** The module-level caches, for tests and diagnostics. */
export function moduleCaches(): readonly BoundedCache<unknown>[] {
  return registry;
}

/** Bounds for caches keyed by query or expression text. */
export const QUERY_CACHE_ENTRIES = 1000;
export const QUERY_CACHE_KEY_UNITS = 256 * 1024;
