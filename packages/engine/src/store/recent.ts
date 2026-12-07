// A map that keeps the entries that were used last, up to a limit. It bounds
// what the control plane keeps in memory of values that the database holds
// and that can be read again.

export interface RecentlyUsed<K, V> {
  /** The value of a key, which counts as a use, or nothing. */
  get(key: K): V | undefined
  /** Writes a value, and drops the entry that was used longest ago. */
  set(key: K, value: V): void
}

export function recentlyUsed<K, V>(limit: number): RecentlyUsed<K, V> {
  // A Map gives its keys in the order in which they were written, so the
  // first key is the one that was used longest ago.
  const entries = new Map<K, V>()
  return {
    get(key) {
      if (!entries.has(key)) return undefined
      const value = entries.get(key) as V
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key, value) {
      entries.delete(key)
      entries.set(key, value)
      if (entries.size > limit) {
        for (const oldest of entries.keys()) {
          entries.delete(oldest)
          break
        }
      }
    },
  }
}
