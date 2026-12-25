/**
 * One upstream fetch for however many screens are asking. What is held is never
 * older than its time to live: past that the caller waits for a new one. (Next's
 * data cache hands over the old one first, however old.) A load that throws is
 * not held.
 */
export function cached<T>(load: () => Promise<T>, ttl: (value: T) => number, now: () => number = Date.now): () => Promise<T> {
  let held: { value: T; until: number } | null = null;
  let loading: Promise<T> | null = null;
  return () => {
    if (held && now() < held.until) return Promise.resolve(held.value);
    return loading ??= load()
      .then((value) => { held = { value, until: now() + ttl(value) }; return value; })
      .finally(() => { loading = null; });
  };
}
