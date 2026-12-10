/**
 * HTTP adapter: one client for the app's API (documented, or the private one its own UI calls).
 *
 *   const api = new HttpApi({
 *       baseUrl: process.env.ACME_URL ?? 'http://127.0.0.1:4310',
 *       headers: () => ({ authorization: `Bearer ${kit.secret(process.env.ACME_TOKEN) ?? ''}` }),
 *   });
 *   const tasks = await api.get('/api/tasks', { query: { status: 'todo' }, signal: ctx.signal });
 *
 *   // a form the UI posts, answered by a redirect: raw() returns status and headers instead of failing
 *   const reply = await api.raw('POST', '/ui/tasks/5/duplicate', { form: {} });
 *   const newId = reply.headers['x-task-id'] ?? reply.headers['location'];
 *
 *   // files: download bytes, upload bytes as the body or as a multipart form
 *   const file = await api.bytes('GET', `/api/photos/${id}/file`);            // { data, contentType, filename }
 *   await api.post('/api/photos', undefined, { query: { name }, upload: { data, contentType: 'image/jpeg' } });
 *   await api.post('/upload', undefined, { multipart: { fields: { album: '3' }, files: [{ field: 'file', data, filename, contentType }] } });
 *
 *   // routes that only accept the browser's session cookie: sign in with a form, cookies are kept
 *   const web = new HttpApi({
 *       baseUrl,
 *       session: {
 *           loginPath: '/login',
 *           login: client => client.raw('POST', '/login', { form: { username: user, password: kit.secret(password) ?? '' } }),
 *       },
 *   });
 *
 * Credentials come from the environment, never from tool arguments: an argument is written by
 * the model, logged by clients, and can be steered by text the model read somewhere.
 */
import * as z from 'zod';
import { ToolFailure, type ToolKit } from '../kit.js';

export interface HttpApiOptions {
    baseUrl: string;
    /** Called before each request, so a refreshed token is picked up. */
    headers?: () => Record<string, string> | Promise<Record<string, string>>;
    timeoutMs?: number;
    /**
     * For routes that want the session cookie a browser gets when it signs in. `login` runs before
     * the first call, and again when the app answers 401 or redirects to `loginPath`. Return the
     * reply of the login request from `login`: its status tells a refusal from a success. Cookies the
     * app sets are kept in memory, for this process only, and sent on every call of this client.
     * One client is one person's session: never share it between users (see references/safety.md).
     */
    session?: { loginPath: string; login: (client: LoginClient) => Promise<unknown> };
}

/** What `session.login` receives: plain calls to the app, with the cookies it sets remembered. */
export interface LoginClient {
    raw(method: string, path: string, options?: RequestOptions): Promise<RawReply>;
}

export interface UploadFile {
    field: string;
    data: Uint8Array;
    filename: string;
    contentType: string;
}

export interface RequestOptions {
    query?: Record<string, string | number | boolean | undefined | null>;
    /** Sent as JSON. */
    body?: unknown;
    /** Sent as application/x-www-form-urlencoded, the way an HTML form posts. */
    form?: Record<string, string>;
    /** Sent as the raw body, for routes that take the file itself. */
    upload?: { data: Uint8Array; contentType: string };
    /** Sent as multipart/form-data, the way an HTML form with a file input posts. */
    multipart?: { fields?: Record<string, string>; files: UploadFile[] };
    signal?: AbortSignal;
    headers?: Record<string, string>;
}

export interface RawReply {
    status: number;
    headers: Record<string, string>;
    text: string;
}

export interface BytesReply {
    data: Buffer;
    contentType: string;
    /** From the content-disposition header, when the app names the file. */
    filename?: string;
}

interface Exchange {
    status: number;
    headers: Record<string, string>;
    data: Buffer;
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** After a refused sign-in, wait this long before trying the login route again. */
const SIGN_IN_COOLDOWN_MS = 30_000;
/** A session refused this soon after it was opened is a refusal, not an expiry. */
const FRESH_SESSION_MS = 5_000;

function hint(status: number): string {
    if (status === 401 || status === 403) return 'The server refused the credentials: check the token in the environment of the MCP server.';
    if (status === 404) return 'Nothing at that address: check the id, or list the records first.';
    if (status === 409) return 'The record changed or already exists: read it again, then retry.';
    if (status === 413) return 'The file or body is larger than the app accepts.';
    if (status === 415) return 'The app does not accept this kind of file or body.';
    if (status === 422 || status === 400) return 'The app rejected the values: fix the arguments named in the message.';
    if (status === 429) return 'The app is rate limiting: wait before calling again.';
    if (status >= 500) return 'The app failed on its side: check that it is running, then retry once.';
    return '';
}

/** Bytes as a Blob: the one binary body both fetch and FormData accept. */
const blobOf = (data: Uint8Array, type: string): Blob => new Blob([new Uint8Array(data)], { type });

function encodeBody(options: RequestOptions): { body?: string | Blob | FormData; contentType?: string } {
    if (options.multipart) {
        const form = new FormData();
        for (const [key, value] of Object.entries(options.multipart.fields ?? {})) form.set(key, value);
        for (const file of options.multipart.files) form.set(file.field, blobOf(file.data, file.contentType), file.filename);
        return { body: form }; // fetch writes the multipart content-type with its boundary
    }
    if (options.upload) return { body: blobOf(options.upload.data, options.upload.contentType), contentType: options.upload.contentType };
    if (options.form !== undefined) return { body: new URLSearchParams(options.form).toString(), contentType: 'application/x-www-form-urlencoded' };
    if (options.body !== undefined) return { body: JSON.stringify(options.body), contentType: 'application/json' };
    return {};
}

const isReply = (value: unknown): value is RawReply => typeof value === 'object' && value !== null && typeof (value as RawReply).status === 'number';

/** Read a body with a hard cap on the decoded bytes: content-length can be missing, wrong, or the compressed size. */
async function readCapped(response: Response, what: string): Promise<Buffer> {
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_DOWNLOAD_BYTES) {
            await reader.cancel();
            throw new ToolFailure(`${what} answers more than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB, the limit of this server.`);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

export class HttpApi {
    private readonly base: URL;
    private readonly cookies = new Map<string, string>();
    private signingIn: Promise<void> | null = null;
    /** Counts the sign-ins that worked. 0 means never signed in. */
    private generation = 0;
    private signedInAt = 0;
    private refusedSignIn: { at: number; error: unknown } | null = null;

    constructor(private readonly options: HttpApiOptions) {
        this.base = new URL(options.baseUrl);
    }

    /** Resolve a path against the base URL and refuse anything that leaves the app's origin. */
    private url(path: string, query?: RequestOptions['query']): URL {
        if (!path.startsWith('/') || path.startsWith('//')) throw new ToolFailure(`Path must start with one "/": ${path}`);
        const url = new URL(this.base.pathname.replace(/\/$/, '') + path, this.base);
        if (url.origin !== this.base.origin) throw new ToolFailure(`Refusing to call another host than ${this.base.origin}.`);
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
        }
        return url;
    }

    private remember(response: Response): void {
        for (const line of response.headers.getSetCookie()) {
            const [pair = ''] = line.split(';');
            const at = pair.indexOf('=');
            if (at < 1) continue;
            const name = pair.slice(0, at).trim();
            const value = pair.slice(at + 1).trim();
            if (value === '' || /max-age=0/i.test(line)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
    }

    /** One HTTP exchange. Redirects are not followed: a redirect could leave the app's origin. */
    private async exchange(verb: string, url: URL, options: RequestOptions): Promise<Exchange> {
        const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 30_000);
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        const { body, contentType } = encodeBody(options);
        const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
        // Built outside the try: a failure raised here (a missing token) must reach the model as it is.
        const headers = {
            accept: 'application/json',
            ...(contentType ? { 'content-type': contentType } : {}),
            ...(cookie ? { cookie } : {}),
            ...(await this.options.headers?.()),
            ...options.headers,
        };
        let response: Response;
        try {
            response = await fetch(url, { method: verb, signal, redirect: 'manual', headers, body });
        } catch (error) {
            const reason = (error instanceof Error ? error.message : String(error)).replace(/\.+$/, '');
            throw new ToolFailure(`Cannot reach ${this.base.origin}: ${reason}.`, 'Check that the app is running and that its address is right.');
        }
        if (this.options.session) this.remember(response);
        const data = await readCapped(response, `${verb} ${url.pathname}`);
        return { status: response.status, headers: Object.fromEntries(response.headers.entries()), data };
    }

    /** True when a reply is a redirect to the sign-in page. A malformed address is not one. */
    private toLogin(status: number, location: string | undefined): boolean {
        const session = this.options.session;
        if (!session || status < 300 || status >= 400) return false;
        try {
            return new URL(location ?? '', this.base).pathname === session.loginPath;
        } catch {
            return false;
        }
    }

    private loggedOut(reply: Exchange): boolean {
        return this.options.session !== undefined && (reply.status === 401 || this.toLogin(reply.status, reply.headers['location']));
    }

    private async runLogin(session: NonNullable<HttpApiOptions['session']>): Promise<void> {
        this.cookies.clear();
        // The login steps talk to the app directly: they must not wait for the sign-in they are part of.
        const answer = await session.login({
            raw: async (method, path, options = {}) => {
                const reply = await this.exchange(method.toUpperCase(), this.url(path, options.query), options);
                return { status: reply.status, headers: reply.headers, text: reply.data.toString('utf8') };
            },
        });
        const fix = 'Check the username and password in the environment of the MCP server.';
        // Many apps set a cookie even when they refuse the password: the answer decides, not the cookie alone.
        if (isReply(answer) && (answer.status >= 400 || this.toLogin(answer.status, answer.headers['location']))) {
            throw new ToolFailure(`Signing in was refused (the app answered ${answer.status}).`, fix);
        }
        if (this.cookies.size === 0) throw new ToolFailure('Signing in did not give a session cookie.', fix);
    }

    /** Sign in, one attempt at a time: calls that arrive meanwhile wait for the same attempt. */
    private signIn(): Promise<void> {
        const session = this.options.session;
        if (!session) return Promise.resolve();
        if (this.signingIn) return this.signingIn;
        // A refused sign-in is not repeated at every call: that is how accounts get locked.
        if (this.refusedSignIn && Date.now() - this.refusedSignIn.at < SIGN_IN_COOLDOWN_MS) return Promise.reject(this.refusedSignIn.error);
        const attempt: Promise<void> = this.runLogin(session)
            .then(
                () => {
                    this.generation += 1;
                    this.signedInAt = Date.now();
                    this.refusedSignIn = null;
                },
                (error: unknown) => {
                    this.refusedSignIn = { at: Date.now(), error };
                    throw error;
                },
            )
            .finally(() => {
                if (this.signingIn === attempt) this.signingIn = null;
            });
        this.signingIn = attempt;
        return attempt;
    }

    /** exchange() plus the session: sign in before the first call, and once more when the session ended. */
    private async send(verb: string, url: URL, options: RequestOptions): Promise<Exchange> {
        if (!this.options.session) return this.exchange(verb, url, options);
        if (this.generation === 0) await this.signIn();
        else if (this.signingIn) await this.signingIn;
        const used = this.generation;
        const reply = await this.exchange(verb, url, options);
        if (!this.loggedOut(reply)) return reply;
        if (used === this.generation) {
            // A session refused seconds after it was opened has not expired: signing in again would
            // only hit the login route once per call. Hand the refusal back instead.
            if (Date.now() - this.signedInAt < FRESH_SESSION_MS) return reply;
            await this.signIn();
        }
        return this.exchange(verb, url, options);
    }

    /**
     * The reply as it is: status, headers and text, whatever the status. Use it for routes that
     * answer with a redirect or carry their result in a header (form posts of a server-rendered UI).
     * The caller decides what counts as success.
     */
    async raw(method: string, path: string, options: RequestOptions = {}): Promise<RawReply> {
        const reply = await this.send(method.toUpperCase(), this.url(path, options.query), options);
        return { status: reply.status, headers: reply.headers, text: reply.data.toString('utf8') };
    }

    private failure(verb: string, url: URL, reply: Exchange): ToolFailure {
        if (reply.status >= 300 && reply.status < 400) {
            return new ToolFailure(
                `${verb} ${url.pathname} answered with a redirect (${reply.status}) to ${reply.headers['location'] ?? 'an unknown address'}.`,
                'For a route that redirects on success use api.raw() and read the status and headers.',
            );
        }
        return new ToolFailure(`${verb} ${url.pathname} answered ${reply.status}: ${reply.data.toString('utf8').slice(0, 500)}`, hint(reply.status));
    }

    /** Send with the retry rule: only a read that could not reach the app is repeated. Returns the 2xx reply or throws. */
    private async succeed(verb: string, url: URL, options: RequestOptions): Promise<Exchange> {
        const attempts = verb === 'GET' ? 3 : 1;
        for (let attempt = 1; ; attempt++) {
            let reply: Exchange;
            try {
                reply = await this.send(verb, url, options);
            } catch (error) {
                const unreachable = error instanceof ToolFailure && error.message.startsWith('Cannot reach');
                if (unreachable && attempt < attempts && !options.signal?.aborted) continue;
                throw error;
            }
            if (reply.status >= 200 && reply.status < 300) return reply;
            if (RETRY_STATUS.has(reply.status) && attempt < attempts) {
                await new Promise(resolve => setTimeout(resolve, 400 * attempt));
                continue;
            }
            throw this.failure(verb, url, reply);
        }
    }

    /** A JSON call: returns the parsed body on 2xx, throws a ToolFailure the model can act on otherwise. */
    async request(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
        const reply = await this.succeed(method.toUpperCase(), this.url(path, options.query), options);
        const text = reply.data.toString('utf8');
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    /** A file download: the bytes on 2xx, a ToolFailure otherwise. Never put these bytes in a text result. */
    async bytes(method: string, path: string, options: RequestOptions = {}): Promise<BytesReply> {
        const reply = await this.succeed(method.toUpperCase(), this.url(path, options.query), { ...options, headers: { accept: '*/*', ...options.headers } });
        const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(reply.headers['content-disposition'] ?? '')?.[1];
        let filename = named;
        try {
            filename = named === undefined ? undefined : decodeURIComponent(named);
        } catch {
            // a name that is not valid percent-encoding is used as it came
        }
        return {
            data: reply.data,
            contentType: (reply.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!.trim(),
            ...(filename ? { filename } : {}),
        };
    }

    get(path: string, options?: RequestOptions) {
        return this.request('GET', path, options);
    }
    post(path: string, body?: unknown, options?: RequestOptions) {
        return this.request('POST', path, { ...options, body });
    }
    put(path: string, body?: unknown, options?: RequestOptions) {
        return this.request('PUT', path, { ...options, body });
    }
    patch(path: string, body?: unknown, options?: RequestOptions) {
        return this.request('PATCH', path, { ...options, body });
    }
    delete(path: string, options?: RequestOptions) {
        return this.request('DELETE', path, options);
    }
}

export interface ApiEscapeHatchOptions {
    /** Only paths under this prefix can be called, for example '/api/'. */
    pathPrefix: string;
    /** Ledger ids of read capabilities reachable only through the generic read tool. Often empty. */
    readCapabilities?: string[];
    /** Ledger ids of write capabilities reachable only through the generic write tool. Often empty. */
    writeCapabilities?: string[];
}

/**
 * Generic tools for the long tail: endpoints that exist but have no dedicated tool yet.
 * They keep the app fully reachable, and they are the weakest tools of the server: no schema
 * guides the model. Give every frequent or risky operation its own tool. List in the options
 * the ledger capabilities that are reachable only through these (the report counts them apart).
 * When every capability has a dedicated tool, leave both lists empty: the two tools are then
 * recorded as utility tools by `ledger.py sync-tools`.
 */
export function registerApiEscapeHatch(kit: ToolKit, api: HttpApi, options: ApiEscapeHatchOptions): void {
    const guard = (path: string) => {
        if (!path.startsWith(options.pathPrefix) || path.includes('..')) throw new ToolFailure(`Path must start with ${options.pathPrefix} and hold no "..".`);
        return path;
    };
    kit.define({
        name: `${kit.app}_api_get`,
        title: 'Raw API read',
        description: `Read any ${kit.app} API endpoint that has no dedicated tool (GET only). Prefer the dedicated tools: they validate and explain.`,
        capabilities: options.readCapabilities ?? [],
        generic: true,
        risk: 'read',
        input: z.object({
            path: z.string().describe(`Path starting with ${options.pathPrefix}`),
            query: z.record(z.string(), z.string()).optional().describe('Query string parameters'),
        }),
        run: ({ path, query }, ctx) => api.get(guard(path), { query, signal: ctx.signal }),
    });
    kit.define({
        name: `${kit.app}_api_request`,
        title: 'Raw API write',
        description: `Call any ${kit.app} API endpoint that has no dedicated tool, with any method. It can change or delete data, so it always asks for confirmation.`,
        capabilities: options.writeCapabilities ?? [],
        generic: true,
        risk: 'destructive',
        input: z.object({
            method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
            path: z.string().describe(`Path starting with ${options.pathPrefix}`),
            body: z.record(z.string(), z.unknown()).optional().describe('JSON body'),
        }),
        preview: ({ method, path, body }) => `send ${method} ${path}${body ? ` with ${JSON.stringify(body).slice(0, 300)}` : ''}`,
        run: ({ method, path, body }, ctx) => api.request(method, guard(path), { body, signal: ctx.signal }),
    });
}
