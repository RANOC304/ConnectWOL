import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { closeDb } from '@/server/db';
import { resetAllLimiters } from '@/server/security/rate-limit';

export const BASE_URL = 'http://localhost:3000';

type Handler = (req: Request, ctx: { params: Promise<never> }) => Promise<Response>;

export interface CallOptions {
  method?: string;
  path?: string;
  body?: unknown;
  rawBody?: string;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  /** `null` sends no Content-Type header at all. */
  contentType?: string | null;
}

export interface CallResult<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

/** Calls an exported route handler with a real `Request`, exactly as Next.js would. */
export async function call<T = any>(handler: unknown, options: CallOptions = {}): Promise<CallResult<T>> {
  const method = options.method ?? 'GET';
  const headers = new Headers(options.headers);

  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  else if (method !== 'GET' && method !== 'HEAD') body = '{}';
  if (body !== undefined && options.contentType !== null) {
    headers.set('content-type', options.contentType ?? 'application/json');
  }

  const request = new Request(`${BASE_URL}${options.path ?? '/api/test'}`, { method, headers, body });
  const response = await (handler as Handler)(request, { params: Promise.resolve(options.params ?? {}) as Promise<never> });

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: response.status, body: parsed as T, headers: response.headers };
}

/** Fresh in-memory database and rate-limit counters. Call in `beforeEach`. */
export function resetApp(): void {
  closeDb();
  resetAllLimiters();
  delete process.env.ALLOWED_ORIGINS;
  process.env.TRUST_PROXY = 'false';
}

/** A UDP listener on loopback that records every datagram it receives. */
export async function udpListener() {
  const socket = dgram.createSocket('udp4');
  const received: Buffer[] = [];
  socket.on('message', (msg) => received.push(Buffer.from(msg)));
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    port: (socket.address() as AddressInfo).port,
    received,
    async waitFor(count: number, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (received.length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    },
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** A TCP listener on loopback (stands in for an RDP/SSH port on a running computer). */
export async function tcpListener() {
  const server = net.createServer((s) => s.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
