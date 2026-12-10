#!/usr/bin/env node
/**
 * Entry point.
 *   node dist/index.js                 stdio (what Claude Code, Claude Desktop and Codex start locally)
 *   node dist/index.js --http          Streamable HTTP on 127.0.0.1:3920/mcp (APPMCP_HTTP_PORT, APPMCP_HTTP_HOST)
 *   node dist/index.js --list          print the tools this configuration serves, then exit
 *
 * HTTP needs APPMCP_HTTP_TOKEN: listening on localhost is not an access control, any local
 * process (and any web page, through DNS rebinding) can reach the port.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runShutdown } from './kit.js';
import { buildServer, kit } from './server.js';

function log(message: string): void {
    process.stderr.write(`[mcp] ${message}\n`); // never stdout: in stdio mode it carries the protocol
}

function sameToken(given: string, expected: string): boolean {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

let stopping = false;
/** Close what the adapters hold open (a browser keeps the process alive for ever), then exit. */
function stop(): void {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(0), 5000);
    void runShutdown().finally(() => {
        clearTimeout(force);
        process.exit(0);
    });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

function startHttp(): void {
    const token = process.env.APPMCP_HTTP_TOKEN ?? '';
    if (token.length < 16) {
        log('APPMCP_HTTP_TOKEN is missing or shorter than 16 characters. Refusing to start an open HTTP server.');
        process.exit(1);
    }
    const host = process.env.APPMCP_HTTP_HOST ?? '127.0.0.1';
    const port = Number(process.env.APPMCP_HTTP_PORT ?? 3920);
    const local = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const hostOk = localhostHostValidation();
    const originOk = localhostOriginValidation();
    const handle = toNodeHandler(createMcpHandler(() => buildServer()));

    const server = createServer((req, res) => {
        if (new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') {
            res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
            return;
        }
        // When the server is exposed beyond localhost, put a reverse proxy with TLS and real
        // OAuth in front of it (references/safety.md) and replace these two guards with its rules.
        if (local && (!hostOk(req, res) || !originOk(req, res))) return;
        const header = req.headers.authorization ?? '';
        const given = header.startsWith('Bearer ') ? header.slice(7) : '';
        if (!sameToken(given, token)) {
            res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end('{"error":"unauthorized"}');
            return;
        }
        handle(req, res).catch(error => {
            log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
            if (!res.headersSent) res.writeHead(500).end();
        });
    });
    server.listen(port, host, () => log(`listening on http://${host}:${port}/mcp (mode ${kit.mode}, ${kit.available().length} tools)`));
}

if (process.argv.includes('--list')) {
    const rows = kit.available().map(spec => ({ name: spec.name, risk: spec.risk, core: Boolean(spec.core), capabilities: spec.capabilities }));
    process.stdout.write(JSON.stringify({ mode: kit.mode, listing: kit.listing, count: rows.length, tools: rows }, null, 2) + '\n');
} else if (process.argv.includes('--http')) {
    startHttp();
} else {
    serveStdio(() => buildServer(), { onerror: error => log(error.message) });
    // The client closing stdin is the signal to leave: without this a child process keeps the server alive.
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
    log(`stdio ready (mode ${kit.mode}, listing ${kit.listing}, ${kit.available().length} tools)`);
}
