import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GET as health } from '@/app/api/health/route';
import * as devices from '@/app/api/devices/route';
import * as device from '@/app/api/devices/[id]/route';
import * as duplicate from '@/app/api/devices/[id]/duplicate/route';
import * as deviceWake from '@/app/api/devices/[id]/wake/route';
import * as exportRoute from '@/app/api/devices/export/route';
import * as importRoute from '@/app/api/devices/import/route';
import * as reorder from '@/app/api/devices/reorder/route';
import * as status from '@/app/api/devices/status/route';
import * as history from '@/app/api/history/route';
import * as settings from '@/app/api/settings/route';
import * as wake from '@/app/api/wake/route';
import { getDb } from '@/server/db';
import { call, resetApp } from '../helpers';

beforeEach(() => resetApp());

/**
 * ConnectWOL has no login: it is meant for a trusted home network or VPN. What keeps *other web
 * pages* from driving it through your browser is the same-origin check on every state-changing
 * request, plus JSON-only bodies. These tests pin that behaviour down.
 */

interface Case {
  name: string;
  handler: unknown;
  method: string;
  path: string;
  params?: Record<string, string>;
  body?: unknown;
}

const validDevice = { name: 'a', mac: 'AA:BB:CC:DD:EE:FF', target: '10.0.0.2' };

const mutating: Case[] = [
  { name: 'POST /api/devices', handler: devices.POST, method: 'POST', path: '/api/devices', body: validDevice },
  { name: 'PATCH /api/devices/:id', handler: device.PATCH, method: 'PATCH', path: '/api/devices/1', params: { id: '1' }, body: { name: 'b' } },
  { name: 'DELETE /api/devices/:id', handler: device.DELETE, method: 'DELETE', path: '/api/devices/1', params: { id: '1' } },
  { name: 'POST /api/devices/:id/duplicate', handler: duplicate.POST, method: 'POST', path: '/api/devices/1/duplicate', params: { id: '1' } },
  { name: 'POST /api/devices/:id/wake', handler: deviceWake.POST, method: 'POST', path: '/api/devices/1/wake', params: { id: '1' } },
  { name: 'POST /api/wake', handler: wake.POST, method: 'POST', path: '/api/wake', body: { ids: [1] } },
  { name: 'POST /api/devices/reorder', handler: reorder.POST, method: 'POST', path: '/api/devices/reorder', body: { ids: [1] } },
  { name: 'POST /api/devices/status', handler: status.POST, method: 'POST', path: '/api/devices/status', body: {} },
  { name: 'POST /api/devices/import', handler: importRoute.POST, method: 'POST', path: '/api/devices/import', body: { devices: [] } },
  { name: 'PUT /api/settings', handler: settings.PUT, method: 'PUT', path: '/api/settings', body: { repeatCount: 2 } },
  { name: 'DELETE /api/history', handler: history.DELETE, method: 'DELETE', path: '/api/history' },
];

describe('there is no account system', () => {
  it('has no auth endpoints or pages', () => {
    for (const gone of ['src/app/api/auth', 'src/app/(auth)', 'src/server/auth']) {
      expect(existsSync(join(process.cwd(), gone)), gone).toBe(false);
    }
  });

  it('the database has no users or sessions tables', () => {
    const tables = (getDb().$client.prepare("select name from sqlite_master where type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['devices', 'wake_log', 'settings']));
    expect(tables).not.toContain('users');
    expect(tables).not.toContain('sessions');
  });

  it('every endpoint works without any credentials', async () => {
    expect((await call(devices.GET, { path: '/api/devices' })).status).toBe(200);
    expect((await call(settings.GET, { path: '/api/settings' })).status).toBe(200);
    expect((await call(history.GET, { path: '/api/history' })).status).toBe(200);
    expect((await call(exportRoute.GET, { path: '/api/devices/export' })).status).toBe(200);
    expect((await call(devices.POST, { method: 'POST', path: '/api/devices', body: validDevice })).status).toBe(201);
  });

  it('health is reachable and leaks nothing', async () => {
    const res = await call(health);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, app: 'ConnectWOL' });
  });

  it('API responses are never cacheable (success and error)', async () => {
    expect((await call(devices.GET, { path: '/api/devices' })).headers.get('cache-control')).toBe('no-store');
    expect((await call(device.GET, { path: '/api/devices/999', params: { id: '999' } })).headers.get('cache-control')).toBe('no-store');
  });
});

describe('cross-site protection on every state-changing endpoint', () => {
  it.each(mutating)('$name rejects a cross-site browser request (403)', async (route) => {
    const res = await call(route.handler, {
      method: route.method,
      path: route.path,
      params: route.params,
      body: route.body,
      headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('bad_origin');
  });

  it('a blocked request changes nothing', async () => {
    const blocked = await call(devices.POST, {
      method: 'POST',
      path: '/api/devices',
      body: validDevice,
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(blocked.status).toBe(403);
    expect((await call(devices.GET, { path: '/api/devices' })).body.devices).toEqual([]);
  });

  it('cross-site GETs cannot read data (no CORS headers are ever sent)', async () => {
    const res = await call(devices.GET, { path: '/api/devices', headers: { origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('same-origin rules', () => {
  const post = (headers: Record<string, string>) => call(devices.POST, { method: 'POST', path: '/api/devices', body: validDevice, headers });

  it('allows same-origin browser requests', async () => {
    expect((await post({ 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3000' })).status).toBe(201);
  });

  it('allows requests from tools that send no browser headers (curl, scripts)', async () => {
    expect((await post({})).status).toBe(201);
  });

  it('blocks same-site-but-cross-origin requests', async () => {
    expect((await post({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
  });

  it('falls back to comparing Origin with Host for older browsers', async () => {
    const bad = await post({ origin: 'https://evil.example', host: 'localhost:3000' });
    expect(bad.status).toBe(403);
    expect(bad.body.error.message).toMatch(/TRUST_PROXY|ALLOWED_ORIGINS/);
    expect((await post({ origin: 'http://localhost:3000', host: 'localhost:3000' })).status).toBe(201);
  });

  it('rejects the opaque "null" origin', async () => {
    expect((await post({ origin: 'null' })).status).toBe(403);
  });

  it('honours ALLOWED_ORIGINS', async () => {
    process.env.ALLOWED_ORIGINS = 'https://wol.example.com/';
    expect((await post({ origin: 'https://wol.example.com', 'sec-fetch-site': 'cross-site' })).status).toBe(201);
  });

  it('uses X-Forwarded-Host only when the proxy is trusted', async () => {
    const headers = { origin: 'https://wol.example.com', host: 'internal:3000', 'x-forwarded-host': 'wol.example.com' };
    expect((await post(headers)).status).toBe(403);
    resetApp();
    process.env.TRUST_PROXY = 'true';
    expect((await post(headers)).status).toBe(201);
  });
});

describe('request body rules', () => {
  const create = (init: Parameters<typeof call>[1]) => call(devices.POST, { method: 'POST', path: '/api/devices', ...init });

  it('requires a JSON content type', async () => {
    expect((await create({ rawBody: 'name=a&mac=b', contentType: 'application/x-www-form-urlencoded' })).status).toBe(415);
    expect((await create({ rawBody: '{}', contentType: 'text/plain' })).status).toBe(415);
    expect((await create({ rawBody: '{}', contentType: null })).status).toBe(415);
  });

  it('rejects malformed JSON and oversized bodies', async () => {
    expect((await create({ rawBody: '{not json' })).status).toBe(400);
    expect((await create({ rawBody: JSON.stringify({ name: 'x'.repeat(100_000) }) })).status).toBe(413);
  });

  it('rejects non-object bodies', async () => {
    for (const body of [null, 'text', 42, []]) {
      expect((await create({ rawBody: JSON.stringify(body) })).status).toBe(400);
    }
  });
});

describe('rate limiting', () => {
  it('limits batch wakes per client', async () => {
    let last = 0;
    for (let i = 0; i < 13; i++) {
      last = (await call(wake.POST, { method: 'POST', path: '/api/wake', body: { ids: [1] } })).status;
    }
    expect(last).toBe(429);
  });

  it('tells the client when to retry', async () => {
    let res = await call(wake.POST, { method: 'POST', path: '/api/wake', body: { ids: [1] } });
    for (let i = 0; i < 12; i++) res = await call(wake.POST, { method: 'POST', path: '/api/wake', body: { ids: [1] } });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('rate_limited');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('uses the proxy-provided client address when TRUST_PROXY is on, so clients are limited separately', async () => {
    process.env.TRUST_PROXY = 'true';
    const hit = (ip: string) => call(wake.POST, { method: 'POST', path: '/api/wake', body: { ids: [1] }, headers: { 'x-forwarded-for': `203.0.113.200, ${ip}` } });
    for (let i = 0; i < 12; i++) await hit('198.51.100.1');
    expect((await hit('198.51.100.1')).status).toBe(429);
    expect((await hit('198.51.100.2')).status).not.toBe(429);
  });

  it('ignores X-Forwarded-For when the proxy is not trusted (clients cannot dodge the limit by spoofing it)', async () => {
    const hit = (ip: string) => call(wake.POST, { method: 'POST', path: '/api/wake', body: { ids: [1] }, headers: { 'x-forwarded-for': ip } });
    for (let i = 0; i < 12; i++) await hit(`198.51.100.${i}`);
    expect((await hit('198.51.100.99')).status).toBe(429);
  });
});
