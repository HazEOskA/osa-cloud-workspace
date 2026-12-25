import { ProviderError } from './types.ts';

export type HttpResult = { status: number; data: unknown; headers: Headers };
export type JsonObject = Record<string, any>;

const TIMEOUT_MS = 20_000;

/** Wywołanie REST z limitem czasu. Statusy z `allow` wracają do wywołującego, reszta >=400 rzuca. */
export async function requestJson(input: {
  url: string;
  method?: string;
  token: string;
  body?: unknown;
  allow?: number[];
  headers?: Record<string, string>;
}): Promise<HttpResult> {
  let response: Response;
  let raw: string;
  try {
    response = await fetch(input.url, {
      method: input.method ?? 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: 'application/json',
        ...(input.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...input.headers,
      },
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    });
    raw = await response.text();
  } catch (error) {
    throw new ProviderError(`Brak odpowiedzi API: ${error instanceof Error ? error.message : String(error)}`, { retryable: true });
  }

  let data: any = null;
  if (raw.trim()) {
    try { data = JSON.parse(raw); } catch { data = raw.slice(0, 500); }
  }
  if (response.status >= 400 && !input.allow?.includes(response.status)) {
    const detail = data?.error?.message ?? (typeof data === 'string' ? data : 'brak szczegółów');
    throw new ProviderError(`HTTP ${response.status}: ${detail}`, {
      status: response.status,
      retryable: [408, 409, 412, 429].includes(response.status) || response.status >= 500,
    });
  }
  return { status: response.status, data, headers: response.headers };
}

export function lastSegment(value: unknown): string {
  return typeof value === 'string' && value ? value.split('/').at(-1) ?? value : 'UNKNOWN';
}

export function list(value: string | undefined): string[] {
  return [...new Set((value ?? '').split(',').map((item) => item.trim()).filter(Boolean))];
}
