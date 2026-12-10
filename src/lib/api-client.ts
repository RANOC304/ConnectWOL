import type { ApiErrorBody } from './types';

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

export type ApiFn = <T = unknown>(path: string, options?: ApiOptions) => Promise<T>;

/**
 * Small fetch wrapper for the ConnectWOL API: JSON in/out and typed errors with per-field
 * messages. Mutating requests are sent as JSON, which the server requires.
 */
export const api: ApiFn = async <T>(path: string, options: ApiOptions = {}): Promise<T> => {
  const method = options.method ?? 'GET';
  const mutating = method !== 'GET';

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal,
      headers: mutating ? { 'Content-Type': 'application/json' } : undefined,
      body: mutating ? JSON.stringify(options.body ?? {}) : undefined,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiClientError(0, 'network', 'Could not reach the ConnectWOL server. Check that it is running and that you are online.');
  }

  if (response.status === 204) return undefined as T;
  const data: unknown = await response.json().catch(() => null);
  if (response.ok) return data as T;

  const error = (data as Partial<ApiErrorBody> | null)?.error;
  throw new ApiClientError(response.status, error?.code ?? 'error', error?.message ?? `The request failed (${response.status}).`, error?.fields);
};

/** Human-friendly message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Something went wrong.';
}
