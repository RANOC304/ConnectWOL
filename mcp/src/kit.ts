/**
 * Tool kit: every tool of the server goes through this one pipeline.
 *
 *   define()  -> a tool is declared once, with the ledger capabilities it covers and its risk
 *   attach()  -> the tools are registered on an McpServer (the SDK asks for a fresh server per
 *                connection or per HTTP request, so the registry lives here, not on the server)
 *   execute() -> mode gate, input validation, confirmation step, timeout, result shaping,
 *                secret redaction, audit line
 *
 * Environment (all optional):
 *   APPMCP_MODE            readonly | safe (default) | full
 *                          readonly: only read tools exist. safe: destructive and external tools
 *                          need a confirmation token. full: no confirmation step.
 *   APPMCP_LISTING         all (default) | compact
 *                          compact lists only the core tools plus three catalog tools that reach
 *                          every other tool. Use it when a client cannot defer tools by itself.
 *   APPMCP_ALLOW           comma separated tool name patterns to keep (* is a wildcard)
 *   APPMCP_DENY            comma separated tool name patterns to drop, applied after ALLOW
 *   APPMCP_AUDIT           "stderr", or a file path: one JSON line per call
 *   APPMCP_AUDIT_ARGS      "1" to log argument values too (they may hold personal data)
 *   APPMCP_MAX_CHARS       cap on the text of one result (default 20000)
 *   APPMCP_MAX_MEDIA_BYTES cap on one picture or sound inside a result (default 300000)
 *   APPMCP_CONFIRM_SECRET  secret for confirmation tokens when several processes serve one client
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

export type Risk = 'read' | 'write' | 'destructive' | 'external';
export type Mode = 'readonly' | 'safe' | 'full';
export type Listing = 'all' | 'compact';

export interface ToolContext {
    /** Aborted when the tool runs past its timeout. Pass it to fetch, child processes, page calls. */
    signal: AbortSignal;
}

export interface ToolSpec<I extends z.ZodObject = z.ZodObject> {
    /** snake_case, letters digits underscore only, prefixed with the app name: acme_invoice_create */
    name: string;
    title: string;
    /** Start with the words someone would search for. Say when to use it and what comes back. */
    description: string;
    /** Ids of the ledger capabilities this tool covers. */
    capabilities: string[];
    risk: Risk;
    input: I;
    /** Stays listed in compact mode. Give it to the 5 to 15 tools used in most sessions. */
    core?: boolean;
    /** A generic escape-hatch tool: it may cover no capability, and the ledger counts what it covers apart. */
    generic?: boolean;
    /** Calling it twice with the same arguments leaves the same state as calling it once. */
    idempotent?: boolean;
    timeoutMs?: number;
    /**
     * Runs before the preview and before the action. Throw a ToolFailure here for anything that
     * would make the call fail anyway (unknown id, forbidden address, wrong state), so that no
     * confirmation token is ever issued for a call that cannot succeed.
     */
    check?: (args: z.infer<I>) => void | Promise<void>;
    /** For destructive and external tools: one sentence on what will happen, shown before it happens. */
    preview?: (args: z.infer<I>) => string | Promise<string>;
    run: (args: z.infer<I>, ctx: ToolContext) => unknown | Promise<unknown>;
}

/** An expected failure. The message goes to the model, so say what to do next. */
export class ToolFailure extends Error {
    constructor(message: string, readonly hint?: string) {
        super(message);
        this.name = 'ToolFailure';
    }
}

/**
 * Find the record a model means, by id or by name. Models work from names ("the mountain photo"),
 * apps from ids: accept both. An id wins, then an exact name, then a name that contains the words
 * when only one does. Anything else answers the candidates instead of guessing.
 *
 *   const photo = pickOne(await listPhotos(), args.photo, { what: 'photo', id: p => p.id, name: p => p.name });
 *
 * In a destructive tool pass `exact: true` (an id or the full name only) and name the id in the
 * preview: a loose match could point at another record between the preview and the confirmation.
 */
export function pickOne<T>(items: T[], wanted: string, by: { what: string; id: (item: T) => string; name: (item: T) => string; exact?: boolean }): T {
    const needle = wanted.trim().toLowerCase();
    if (needle === '') throw new ToolFailure(`Say which ${by.what}: give its id or its name.`);
    const byId = items.find(item => by.id(item) === wanted);
    if (byId) return byId;
    const sameName = items.filter(item => by.name(item).trim().toLowerCase() === needle);
    if (sameName.length === 1) return sameName[0]!;
    const close = sameName.length > 1 || by.exact ? sameName : items.filter(item => by.name(item).toLowerCase().includes(needle));
    if (close.length === 1) return close[0]!;
    if (close.length === 0) throw new ToolFailure(`No ${by.what} matches "${wanted}".`, `List the ${by.what}s to see their names and ids.`);
    const candidates = close.slice(0, 8).map(item => `${by.name(item)} (${by.id(item)})`).join(', ');
    throw new ToolFailure(`"${wanted}" matches ${close.length} ${by.what}s: ${candidates}.`, 'Call again with the id of the one you mean.');
}

/** A picture or a sound the model should see or hear next to the text of a result. */
export interface MediaPart {
    data: Uint8Array;
    /** image/png, image/jpeg, image/webp, image/gif, or audio/... */
    mimeType: string;
}

/** A file the result points at instead of carrying: a file:// or https:// address the client can open. */
export interface LinkPart {
    uri: string;
    name: string;
    mimeType?: string;
    description?: string;
}

/**
 * What a tool returns when text alone is not enough.
 *
 *   return reply({ id, width, height, saved_to: file.path }, { media: [{ data: preview, mimeType: 'image/jpeg' }] });
 *
 * The value becomes the text (and structured) part, exactly as a plain return would. Media parts
 * are shown to the model: keep each one a small preview (see references/files-media-jobs.md),
 * never the full-size file. Full files go to disk or stay in the app, and the result names where.
 */
export class Reply {
    constructor(
        readonly value: unknown,
        readonly extras: { media?: MediaPart[]; links?: LinkPart[] } = {},
    ) {}
}

export function reply(value: unknown, extras: { media?: MediaPart[]; links?: LinkPart[] } = {}): Reply {
    return new Reply(value, extras);
}

type Content =
    | { type: 'text'; text: string }
    | { type: 'image' | 'audio'; data: string; mimeType: string }
    | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string };

export interface ToolResult {
    [key: string]: unknown;
    content: Content[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
}

export interface KitOptions {
    /** Short app name used as the prefix of the catalog tools: acme -> acme_tools_search */
    app: string;
    mode?: Mode;
    listing?: Listing;
}

const CONFIRM_TTL_MS = 5 * 60 * 1000;
const MAX_MEDIA_PARTS = 6;
const DEFAULT_TIMEOUT_MS = 50_000; // under the 60 s default tool timeout of Codex
const NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;
const CAPS_META = 'app-to-mcp/capabilities';
const RISK_META = 'app-to-mcp/risk';
const GENERIC_META = 'app-to-mcp/generic';
const UTILITY_META = 'app-to-mcp/utility';

const shutdownHooks: Array<() => void | Promise<void>> = [];

/** Adapters that hold something open (a browser, a child process, a socket) register its cleanup here. */
export function onShutdown(hook: () => void | Promise<void>): void {
    shutdownHooks.push(hook);
}

/** Run by the entry point when the client disconnects or the process is told to stop. */
export async function runShutdown(): Promise<void> {
    for (const hook of shutdownHooks.splice(0)) {
        try {
            await hook();
        } catch (error) {
            process.stderr.write(`shutdown hook failed: ${error instanceof Error ? error.message : String(error)}\n`);
        }
    }
}

/**
 * Poll until `check` answers something, without outliving the tool's time budget. For "wait for
 * the job" tools: at the deadline it answers undefined instead of failing, so the tool can return
 * the job as it stands and the model can call again.
 *
 *   const done = await pollUntil(async () => { const job = await api.get(path); return isOver(job) ? job : undefined; },
 *                                { timeoutMs: 40_000, intervalMs: 1000, signal: ctx.signal });
 */
export async function pollUntil<T>(
    check: () => Promise<T | undefined>,
    options: { timeoutMs: number; intervalMs?: number; signal?: AbortSignal },
): Promise<T | undefined> {
    const interval = options.intervalMs ?? 1000;
    const deadline = Date.now() + options.timeoutMs;
    for (;;) {
        const value = await check();
        if (value !== undefined) return value;
        if (options.signal?.aborted || Date.now() + interval > deadline) return undefined;
        await new Promise(resolve => setTimeout(resolve, interval));
    }
}

function envChoice<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const value = (process.env[name] ?? '').trim().toLowerCase();
    return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function patterns(name: string): RegExp[] {
    return (process.env[name] ?? '')
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'));
}

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableJson(v)).join(',') + '}';
    }
    return JSON.stringify(value) ?? 'null';
}

export class ToolKit {
    readonly app: string;
    readonly mode: Mode;
    readonly listing: Listing;
    private readonly specs = new Map<string, ToolSpec>();
    private readonly secrets = new Set<string>();
    private readonly allow = patterns('APPMCP_ALLOW');
    private readonly deny = patterns('APPMCP_DENY');
    private readonly maxChars = Number(process.env.APPMCP_MAX_CHARS) > 0 ? Number(process.env.APPMCP_MAX_CHARS) : 20_000;
    private readonly maxMediaBytes = Number(process.env.APPMCP_MAX_MEDIA_BYTES) > 0 ? Number(process.env.APPMCP_MAX_MEDIA_BYTES) : 300_000;
    private readonly confirmSecret = process.env.APPMCP_CONFIRM_SECRET || randomBytes(32).toString('hex');

    constructor(options: KitOptions) {
        this.app = options.app;
        this.mode = options.mode ?? envChoice('APPMCP_MODE', ['readonly', 'safe', 'full'] as const, 'safe');
        this.listing = options.listing ?? envChoice('APPMCP_LISTING', ['all', 'compact'] as const, 'all');
    }

    /** Register a secret value so it can never leak through a result or an error message. */
    secret(value: string | undefined): string | undefined {
        if (value && value.length >= 6) this.secrets.add(value);
        return value;
    }

    define<I extends z.ZodObject>(spec: ToolSpec<I>): void {
        if (!NAME_RE.test(spec.name)) {
            throw new Error(`tool name "${spec.name}" must be snake_case, 3 to 64 characters, letters digits underscore`);
        }
        if (this.specs.has(spec.name)) throw new Error(`tool "${spec.name}" is defined twice`);
        if (spec.capabilities.length === 0 && !spec.generic) throw new Error(`tool "${spec.name}" covers no ledger capability`);
        if ('confirm' in spec.input.shape) throw new Error(`tool "${spec.name}": the input field "confirm" is reserved`);
        this.specs.set(spec.name, spec as unknown as ToolSpec);
    }

    /** Tools that exist in this mode, after ALLOW and DENY. */
    available(): ToolSpec[] {
        return [...this.specs.values()].filter(spec => {
            if (this.mode === 'readonly' && spec.risk !== 'read') return false;
            if (this.allow.length > 0 && !this.allow.some(re => re.test(spec.name))) return false;
            if (this.deny.some(re => re.test(spec.name))) return false;
            return true;
        });
    }

    private needsConfirm(spec: ToolSpec): boolean {
        return this.mode === 'safe' && (spec.risk === 'destructive' || spec.risk === 'external');
    }

    /** Strict on purpose: an argument the tool does not know fails loudly instead of being dropped in silence. */
    private inputSchema(spec: ToolSpec): z.ZodObject {
        if (!this.needsConfirm(spec)) return spec.input.strict();
        return spec.input
            .extend({
                confirm: z
                    .string()
                    .optional()
                    .describe('Leave empty on the first call: the tool answers with a preview and a token. Call again with that token to execute.'),
            })
            .strict();
    }

    private annotations(spec: ToolSpec) {
        // Codex prompts for every tool whose hints are missing, so each hint is set on purpose.
        return {
            title: spec.title,
            readOnlyHint: spec.risk === 'read',
            destructiveHint: spec.risk === 'destructive' || spec.risk === 'external',
            idempotentHint: spec.risk === 'read' ? true : Boolean(spec.idempotent),
            openWorldHint: spec.risk === 'external',
        };
    }

    /** Register the tools on a server instance. Call it from the server factory. */
    attach(server: McpServer): void {
        const listed = this.available().filter(spec => this.listing === 'all' || spec.core);
        for (const spec of listed) {
            server.registerTool(
                spec.name,
                {
                    title: spec.title,
                    description: spec.description,
                    inputSchema: this.inputSchema(spec),
                    annotations: this.annotations(spec),
                    _meta: { [CAPS_META]: spec.capabilities, [RISK_META]: spec.risk, ...(spec.generic ? { [GENERIC_META]: true } : {}) },
                },
                async args => this.execute(spec.name, args as Record<string, unknown>, true),
            );
        }
        if (this.listing === 'compact') this.attachCatalog(server);
    }

    private attachCatalog(server: McpServer): void {
        const prefix = this.app;
        server.registerTool(
            `${prefix}_tools_search`,
            {
                title: 'Search the tool catalog',
                description: `Search every ${prefix} tool by keyword. Only the core tools are listed up front: use this to find the others, then ${prefix}_tool_describe and ${prefix}_tool_run.`,
                inputSchema: z.object({
                    query: z.string().describe('Words to look for in tool names and descriptions. Empty lists everything.').default(''),
                    limit: z.number().int().min(1).max(100).default(25),
                }),
                annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
                _meta: { [UTILITY_META]: true },
            },
            async ({ query, limit }) => {
                const words = query.toLowerCase().split(/\s+/).filter(Boolean);
                const hits = this.available()
                    .map(spec => {
                        const hay = `${spec.name} ${spec.title} ${spec.description} ${spec.capabilities.join(' ')}`.toLowerCase();
                        const score = words.length === 0 ? 1 : words.filter(word => hay.includes(word)).length;
                        return { spec, score };
                    })
                    .filter(hit => hit.score > 0)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, limit)
                    .map(({ spec }) => ({ name: spec.name, risk: spec.risk, summary: spec.description.split('\n')[0]!.slice(0, 160) }));
                return this.shape({ total: this.available().length, tools: hits });
            },
        );
        server.registerTool(
            `${prefix}_tool_describe`,
            {
                title: 'Describe one tool',
                description: `Full description and input schema of one ${prefix} tool found with ${prefix}_tools_search.`,
                inputSchema: z.object({ name: z.string().describe('Exact tool name') }),
                annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
                _meta: { [UTILITY_META]: true },
            },
            async ({ name }) => {
                const spec = this.available().find(candidate => candidate.name === name);
                if (!spec) return this.fail(`No tool named "${name}".`, `Search with ${prefix}_tools_search.`);
                return this.shape({
                    name: spec.name,
                    title: spec.title,
                    risk: spec.risk,
                    description: spec.description,
                    inputSchema: z.toJSONSchema(this.inputSchema(spec)),
                });
            },
        );
        server.registerTool(
            `${prefix}_tool_run`,
            {
                title: 'Run one tool from the catalog',
                description: `Run any ${prefix} tool by name with its arguments. Read its schema first with ${prefix}_tool_describe. Destructive tools still ask for their confirmation token.`,
                inputSchema: z.object({
                    name: z.string().describe('Exact tool name'),
                    arguments: z.record(z.string(), z.unknown()).default({}).describe('Arguments of that tool'),
                }),
                // It can reach every tool, so it carries the worst case.
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
                _meta: { [UTILITY_META]: true },
            },
            async ({ name, arguments: args }) => this.execute(name, args, false),
        );
    }

    /** Names of the catalog tools, for the ledger's utility_tools list. */
    catalogToolNames(): string[] {
        return [`${this.app}_tools_search`, `${this.app}_tool_describe`, `${this.app}_tool_run`];
    }

    private confirmToken(name: string, args: unknown, expires: number): string {
        const mac = createHmac('sha256', this.confirmSecret).update(`${name}\n${stableJson(args)}\n${expires}`).digest('hex').slice(0, 32);
        return `${expires.toString(36)}.${mac}`;
    }

    /** Why a confirmation token is refused, in words the model can act on. Undefined when the token is good. */
    private confirmProblem(name: string, args: unknown, token: string): string | undefined {
        const [stamp] = token.split('.');
        const expires = parseInt(stamp ?? '', 36);
        if (!Number.isFinite(expires)) return 'That is not a confirmation token of this server.';
        if (expires < Date.now()) return 'The confirmation token has expired (it is valid 5 minutes).';
        const expected = Buffer.from(this.confirmToken(name, args, expires));
        const given = Buffer.from(token);
        if (expected.length === given.length && timingSafeEqual(expected, given)) return undefined;
        return (
            'The confirmation token does not match this call. It is valid only for the exact arguments of its preview, ' +
            'on the server process that issued it. If a fresh token is refused too, the server restarts between calls: ' +
            'the person running it must set APPMCP_CONFIRM_SECRET.'
        );
    }

    async execute(name: string, rawArgs: Record<string, unknown>, alreadyValidated: boolean): Promise<ToolResult> {
        const started = Date.now();
        const spec = this.available().find(candidate => candidate.name === name);
        if (!spec) {
            const exists = this.specs.has(name);
            return this.fail(
                exists ? `Tool "${name}" is switched off on this server (mode ${this.mode}).` : `No tool named "${name}".`,
                exists ? 'Ask the person running the server to change APPMCP_MODE, APPMCP_ALLOW or APPMCP_DENY.' : undefined,
            );
        }
        let step = 'run';
        let ok = false;
        try {
            const { confirm, ...rest } = rawArgs as { confirm?: unknown } & Record<string, unknown>;
            let args: Record<string, unknown> = rest;
            if (!alreadyValidated) {
                const parsed = spec.input.strict().safeParse(rest);
                if (!parsed.success) {
                    const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
                    return this.fail(`Invalid arguments for ${name}: ${issues}`, `Read the schema with ${this.app}_tool_describe.`);
                }
                args = parsed.data as Record<string, unknown>;
            }
            if (spec.check) {
                step = 'check';
                await spec.check(args);
                step = 'run';
            }
            if (this.needsConfirm(spec)) {
                if (typeof confirm !== 'string' || confirm.length === 0) {
                    step = 'preview';
                    const what = spec.preview ? await spec.preview(args) : `${spec.title} with ${stableJson(args)}`;
                    const token = this.confirmToken(name, args, Date.now() + CONFIRM_TTL_MS);
                    const again = alreadyValidated
                        ? `call ${name} again with the same arguments plus confirm: "${token}"`
                        : `call ${this.app}_tool_run again for ${name} with the same arguments plus, inside arguments, confirm: "${token}"`;
                    ok = true;
                    return {
                        content: [
                            {
                                type: 'text',
                                text:
                                    `NOT DONE YET. This would: ${this.redact(what)}\n` +
                                    `It cannot be undone from here. If the user asked for exactly this, ${again} (valid 5 minutes). Otherwise ask them first.`,
                            },
                        ],
                    };
                }
                const problem = this.confirmProblem(name, args, confirm);
                if (problem) {
                    return this.fail(problem,`Call ${name} without confirm to get a fresh preview and token.`);
                }
            }
            const controller = new AbortController();
            const limit = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
            let timer: NodeJS.Timeout | undefined;
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new ToolFailure(`${name} did not finish within ${Math.round(limit / 1000)} s.`, 'Narrow the request, or check that the app is running and reachable.'));
                }, limit);
            });
            try {
                const value = await Promise.race([Promise.resolve(spec.run(args, { signal: controller.signal })), timeout]);
                ok = true;
                return this.shape(value);
            } finally {
                clearTimeout(timer);
            }
        } catch (error) {
            if (error instanceof ToolFailure) return this.fail(error.message, error.hint);
            const message = error instanceof Error ? error.message : String(error);
            return this.fail(`${name} failed: ${message}`);
        } finally {
            void this.audit({ tool: name, risk: spec.risk, step, ok, ms: Date.now() - started, args: rawArgs });
        }
    }

    private redact(text: string): string {
        let out = text;
        for (const secret of this.secrets) out = out.split(secret).join('[redacted]');
        return out;
    }

    private fail(message: string, hint?: string): ToolResult {
        return { isError: true, content: [{ type: 'text', text: this.redact(hint ? `${message} ${hint}` : message) }] };
    }

    /** Turn whatever a tool returned into a result: readable text first, structured copy when small enough. */
    private shape(value: unknown): ToolResult {
        if (value instanceof Reply) {
            const base = this.shape(value.value);
            const parts = value.extras.media ?? [];
            const media = parts.slice(0, MAX_MEDIA_PARTS).map(part => this.mediaBlock(part));
            if (parts.length > MAX_MEDIA_PARTS) {
                media.push({ type: 'text', text: `[${parts.length - MAX_MEDIA_PARTS} more left out: at most ${MAX_MEDIA_PARTS} pictures or sounds per result.]` });
            }
            // Links can carry what the app sent (a signed address): they are redacted like text.
            const links = (value.extras.links ?? []).map(
                (link): Content => ({
                    type: 'resource_link',
                    uri: this.redact(link.uri),
                    name: this.redact(link.name),
                    ...(link.mimeType ? { mimeType: link.mimeType } : {}),
                    ...(link.description ? { description: this.redact(link.description) } : {}),
                }),
            );
            return { ...base, content: [...base.content, ...media, ...links] };
        }
        if (typeof value === 'string') return { content: [{ type: 'text', text: this.clip(this.redact(value)) }] };
        const json = this.redact(JSON.stringify(value ?? null, null, 1));
        if (json.length > this.maxChars) return { content: [{ type: 'text', text: this.clip(json) }] };
        const structured = value && typeof value === 'object' && !Array.isArray(value) ? (JSON.parse(json) as Record<string, unknown>) : { result: JSON.parse(json) };
        return { content: [{ type: 'text', text: json }], structuredContent: structured };
    }

    /** A picture or sound as a content block, or a note when it is too big to send inline. */
    private mediaBlock(part: MediaPart): Content {
        if (!/^(image|audio)\/[\w.+-]+$/.test(part.mimeType)) {
            return { type: 'text', text: `[attachment of type "${part.mimeType.slice(0, 60)}" left out: only pictures and sounds can be shown inline. Save it to a file instead.]` };
        }
        const kind = part.mimeType.startsWith('audio/') ? 'audio' : 'image';
        if (part.data.byteLength > this.maxMediaBytes) {
            const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;
            return {
                type: 'text',
                text: `[${kind} left out: ${kb(part.data.byteLength)} is over the ${kb(this.maxMediaBytes)} limit for one inline ${kind}. Ask for a smaller preview, or save it to a file.]`,
            };
        }
        return { type: kind, data: Buffer.from(part.data).toString('base64'), mimeType: part.mimeType };
    }

    private clip(text: string): string {
        if (text.length <= this.maxChars) return text;
        return `${text.slice(0, this.maxChars)}\n[cut: ${this.maxChars} of ${text.length} characters shown. Ask for less: use the limit, cursor or filter arguments.]`;
    }

    private async audit(entry: { tool: string; risk: Risk; step: string; ok: boolean; ms: number; args: Record<string, unknown> }): Promise<void> {
        const target = process.env.APPMCP_AUDIT;
        if (!target) return;
        const { args, ...rest } = entry;
        const line =
            JSON.stringify({
                ts: new Date().toISOString(),
                ...rest,
                argKeys: Object.keys(args).filter(key => key !== 'confirm'),
                ...(process.env.APPMCP_AUDIT_ARGS === '1' ? { args: JSON.parse(this.redact(JSON.stringify({ ...args, confirm: undefined }))) } : {}),
            }) + '\n';
        try {
            // stdout belongs to the protocol in stdio mode: logs go to stderr or to a file, never to stdout.
            if (target === 'stderr') process.stderr.write(line);
            else await appendFile(target, line, 'utf8');
        } catch (error) {
            process.stderr.write(`audit log failed: ${error instanceof Error ? error.message : String(error)}\n`);
        }
    }
}
