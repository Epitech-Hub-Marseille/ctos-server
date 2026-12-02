/** Records of one kind, addressed by a string key. */
export interface Collection<T extends object> {
  all(): Promise<T[]>;
  get(key: string): Promise<T | null>;
  put(key: string, record: T): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Database {
  collection<T extends object>(name: string): Collection<T>;
  close(): Promise<void>;
}

/** Keeps everything in memory. Used by the tests, the server itself runs on MongoDB. */
export class MemoryDatabase implements Database {
  private readonly collections = new Map<string, Map<string, object>>();

  collection<T extends object>(name: string): Collection<T> {
    const records = this.collections.get(name) ?? new Map<string, object>();
    this.collections.set(name, records);
    return {
      all: async () => [...records.values()].map((record) => structuredClone(record) as T),
      get: async (key) => (records.has(key) ? (structuredClone(records.get(key)) as T) : null),
      put: async (key, record) => void records.set(key, structuredClone(record)),
      delete: async (key) => void records.delete(key),
    };
  }

  async close(): Promise<void> {}
}
