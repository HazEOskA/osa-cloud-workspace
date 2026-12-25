import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requestJson } from './http.ts';
import { ProviderError } from './types.ts';

export type Versioned<T> = { value: T; version: string };

/** Magazyn klucz-wartość z compare-and-swap. `expected: null` = klucz nie może istnieć. */
export interface StateStore {
  readonly kind: 'gcs' | 'file';
  get<T>(key: string): Promise<Versioned<T> | null>;
  put<T>(key: string, value: T, expected: string | null): Promise<string>;
  remove(key: string, expected: string): Promise<void>;
  /** Klucze rosnąco, najwyżej `limit`. */
  keys(prefix: string, limit: number): Promise<string[]>;
}

export class ConflictError extends Error {
  constructor(key: string) { super(`Konflikt zapisu stanu: ${key}`); this.name = 'ConflictError'; }
}

/** Tylko dla jednego procesu (dev/testy). CAS trzyma się na kolejce w pamięci. */
export class FileStore implements StateStore {
  readonly kind = 'file' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly root: string;
  constructor(root: string) { this.root = root; }

  private file(key: string): string {
    if (!/^[a-z]+\/[A-Za-z0-9._()-]+$/.test(key)) throw new Error(`Nieprawidłowy klucz stanu: ${key}`);
    return path.join(this.root, `${key}.json`);
  }

  private locked<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async get<T>(key: string): Promise<Versioned<T> | null> {
    try {
      return JSON.parse(await readFile(this.file(key), 'utf8')) as Versioned<T>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  put<T>(key: string, value: T, expected: string | null): Promise<string> {
    return this.locked(async () => {
      const file = this.file(key);
      const current = await this.get<T>(key);
      if ((current?.version ?? null) !== expected) throw new ConflictError(key);
      const version = String(Number(expected ?? 0) + 1);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ value, version }));
      await rename(`${file}.tmp`, file);
      return version;
    });
  }

  remove(key: string, expected: string): Promise<void> {
    return this.locked(async () => {
      const current = await this.get(key);
      if (!current) return;
      if (current.version !== expected) throw new ConflictError(key);
      await unlink(this.file(key));
    });
  }

  async keys(prefix: string, limit: number): Promise<string[]> {
    try {
      const names = await readdir(path.join(this.root, prefix));
      return names.filter((name) => name.endsWith('.json')).sort().slice(0, limit).map((name) => `${prefix}/${name.slice(0, -5)}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}

/** Stan produkcyjny: Cloud Storage, CAS przez ifGenerationMatch. */
export class GcsStore implements StateStore {
  readonly kind = 'gcs' as const;
  private readonly bucket: string;
  private readonly token: () => Promise<string>;
  private readonly base: string;
  constructor(input: { bucket: string; token: () => Promise<string>; baseUrl?: string }) {
    this.bucket = encodeURIComponent(input.bucket);
    this.token = input.token;
    this.base = input.baseUrl ?? 'https://storage.googleapis.com';
  }

  private object(key: string): string {
    return `${this.base}/storage/v1/b/${this.bucket}/o/${encodeURIComponent(`${key}.json`)}`;
  }

  async get<T>(key: string): Promise<Versioned<T> | null> {
    const result = await requestJson({ url: `${this.object(key)}?alt=media`, token: await this.token(), allow: [404] });
    if (result.status === 404) return null;
    const version = result.headers.get('x-goog-generation');
    if (!version) throw new Error('Cloud Storage nie zwrócił x-goog-generation.');
    return { value: result.data as T, version };
  }

  async put<T>(key: string, value: T, expected: string | null): Promise<string> {
    const url = `${this.base}/upload/storage/v1/b/${this.bucket}/o?uploadType=media&name=${encodeURIComponent(`${key}.json`)}&ifGenerationMatch=${expected ?? '0'}`;
    const result = await requestJson({ url, method: 'POST', token: await this.token(), body: value, allow: [412] });
    if (result.status === 412) throw new ConflictError(key);
    const generation = (result.data as { generation?: string } | null)?.generation;
    if (!generation) throw new ProviderError('Cloud Storage nie potwierdził generacji zapisu.');
    return generation;
  }

  async remove(key: string, expected: string): Promise<void> {
    const result = await requestJson({ url: `${this.object(key)}?ifGenerationMatch=${expected}`, method: 'DELETE', token: await this.token(), allow: [404, 412] });
    if (result.status === 412) throw new ConflictError(key);
  }

  async keys(prefix: string, limit: number): Promise<string[]> {
    const url = `${this.base}/storage/v1/b/${this.bucket}/o?prefix=${encodeURIComponent(`${prefix}/`)}&maxResults=${limit}&fields=items(name)`;
    const result = await requestJson({ url, token: await this.token() });
    const items = (result.data as { items?: Array<{ name: string }> } | null)?.items ?? [];
    return items.map((item) => item.name.replace(/\.json$/, ''));
  }
}
