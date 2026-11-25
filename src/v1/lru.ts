/**
 * A bounded LRU cache (Ch 8 Ex 3: the fix for an unbounded module-level Map).
 * A JS Map iterates in insertion order, so "delete then set" moves a key to the
 * most-recent end, and the first key is always the least recently used.
 * Memory is bounded by `maxEntries`, whatever the key cardinality.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  hits = 0;
  misses = 0;

  constructor(readonly maxEntries: number) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer');
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(key); // refresh recency
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next(); // least recently used (Map keeps insertion order)
      if (!oldest.done) this.map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }
}
