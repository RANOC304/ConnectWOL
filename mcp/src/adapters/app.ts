/**
 * Starts and stops the local ConnectWOL web app.
 *
 * The app is a separate, detached process: it keeps running after the agent session ends, so the
 * browser UI stays usable. Its pid is written to mcp/.runtime/ so that a later session can stop it.
 * Only a process this server started (and that still looks like ConnectWOL) is ever killed.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onShutdown, pollUntil, ToolFailure } from '../kit.js';

const run = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(process.env.CONNECTWOL_DIR || path.join(HERE, '..', '..', '..'));
export const APP_URL = new URL(process.env.CONNECTWOL_URL || 'http://127.0.0.1:3000');
const RUNTIME_DIR = path.resolve(process.env.CONNECTWOL_RUNTIME_DIR || path.join(APP_DIR, 'mcp', '.runtime'));
const PORT = APP_URL.port || '80';
const PID_FILE = path.join(RUNTIME_DIR, `app-${PORT}.json`);
const APP_LOG = path.join(RUNTIME_DIR, `app-${PORT}.log`);
const BUILD_LOG = path.join(RUNTIME_DIR, 'build.log');
const NEXT_BIN = path.join(APP_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
const BUILD_INPUTS = ['src', 'public', 'drizzle', 'next.config.ts', 'package.json'];

if (!['127.0.0.1', 'localhost'].includes(APP_URL.hostname)) {
    throw new Error('CONNECTWOL_URL must be a local address (127.0.0.1 or localhost): this server controls the app on this computer only.');
}

interface PidRecord {
    pid: number;
    url: string;
    startedAt: string;
}

export type AppState = 'running' | 'stopped' | 'building' | 'starting' | 'failed';

export interface AppStatus {
    state: AppState;
    url: string;
    /** True when this MCP server (this session or an earlier one) started the running app. */
    managed: boolean;
    detail?: string;
    log_tail?: string;
}

let phase: 'building' | 'starting' | null = null;
let job: Promise<void> | null = null;
let failure: { message: string; log: string } | null = null;
let builder: ChildProcess | null = null;

// A build belongs to this session: do not leave it running when the client goes away.
onShutdown(async () => {
    if (builder?.pid) await killTree(builder.pid);
});

/** 'up' when ConnectWOL answers, 'other' when something else holds the port, 'down' otherwise. */
export async function health(): Promise<'up' | 'other' | 'down'> {
    try {
        const response = await fetch(new URL('/api/health', APP_URL), { signal: AbortSignal.timeout(5000), redirect: 'manual' });
        const body = (await response.json().catch(() => null)) as { ok?: boolean; app?: string } | null;
        return body?.ok === true && body.app === 'ConnectWOL' ? 'up' : 'other';
    } catch (error) {
        const code = (error as { cause?: { code?: string } }).cause?.code;
        return code === 'ECONNREFUSED' || (error as Error).name === 'TimeoutError' ? 'down' : 'other';
    }
}

async function record(): Promise<PidRecord | null> {
    try {
        return JSON.parse(await readFile(PID_FILE, 'utf8')) as PidRecord;
    } catch {
        return null;
    }
}

/** Command line of a process, or '' when it does not exist. Guards against a reused pid. */
async function commandLine(pid: number): Promise<string> {
    if (!Number.isInteger(pid) || pid <= 0) return '';
    try {
        if (process.platform === 'win32') {
            const { stdout } = await run(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
                { windowsHide: true },
            );
            return stdout.trim();
        }
        const { stdout } = await run('ps', ['-p', String(pid), '-o', 'command=']);
        return stdout.trim();
    } catch {
        return '';
    }
}

async function ownedPid(): Promise<number | null> {
    const saved = await record();
    if (!saved) return null;
    const line = await commandLine(saved.pid);
    // `next start` renames itself to "next-server (vX)" on Linux and macOS.
    return line.includes(NEXT_BIN) || line.startsWith('next-server') ? saved.pid : null;
}

async function killTree(pid: number): Promise<void> {
    try {
        if (process.platform === 'win32') await run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-pid, 'SIGTERM');
    } catch {
        // already gone
    }
}

async function newest(target: string): Promise<number> {
    const info = await stat(target).catch(() => null);
    if (!info) return 0;
    if (!info.isDirectory()) return info.mtimeMs;
    const entries = await readdir(target);
    const times = await Promise.all(entries.map(entry => newest(path.join(target, entry))));
    return Math.max(info.mtimeMs, ...times);
}

async function needsBuild(): Promise<boolean> {
    const built = await stat(path.join(APP_DIR, '.next', 'BUILD_ID')).catch(() => null);
    if (!built) return true;
    const times = await Promise.all(BUILD_INPUTS.map(input => newest(path.join(APP_DIR, input))));
    return Math.max(...times) > built.mtimeMs;
}

async function tail(file: string, lines = 25): Promise<string> {
    const text = await readFile(file, 'utf8').catch(() => '');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
}

function childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' };
    if (process.env.CONNECTWOL_DATABASE_PATH) env.DATABASE_PATH = process.env.CONNECTWOL_DATABASE_PATH;
    return env;
}

/** Run Next with its output in a log file: the child must never touch the stdout of the protocol. */
function next(args: string[], logFile: string, detached: boolean): ChildProcess {
    const log = openSync(logFile, 'w');
    try {
        return spawn(process.execPath, [NEXT_BIN, ...args], {
            cwd: APP_DIR,
            env: childEnv(),
            detached,
            windowsHide: true,
            stdio: ['ignore', log, log],
        });
    } finally {
        closeSync(log);
    }
}

async function build(): Promise<void> {
    phase = 'building';
    await new Promise<void>((resolve, reject) => {
        builder = next(['build', '--webpack'], BUILD_LOG, process.platform !== 'win32');
        builder.once('error', reject);
        builder.once('exit', code => (code === 0 ? resolve() : reject(new Error(`The build failed (exit code ${code}).`))));
    }).finally(() => {
        builder = null;
    });
}

async function launch(forceBuild: boolean): Promise<void> {
    let log = BUILD_LOG;
    try {
        if (forceBuild || (await needsBuild())) await build();
        phase = 'starting';
        log = APP_LOG;
        const bind = process.env.CONNECTWOL_BIND || '127.0.0.1';
        const child = next(['start', '--hostname', bind, '--port', PORT], APP_LOG, true);
        let exited = false;
        child.once('exit', () => (exited = true));
        child.once('error', () => (exited = true));
        child.unref();
        if (!child.pid) throw new Error('The app process could not be started.');
        const saved: PidRecord = { pid: child.pid, url: APP_URL.origin, startedAt: new Date().toISOString() };
        await writeFile(PID_FILE, JSON.stringify(saved));
        const up = await pollUntil(
            async () => (exited ? false : (await health()) === 'up' ? true : undefined),
            { timeoutMs: 60_000, intervalMs: 500 },
        );
        if (!up) {
            await killTree(child.pid);
            await rm(PID_FILE, { force: true });
            throw new Error(exited ? 'The app stopped while starting.' : 'The app did not answer within 60 s.');
        }
    } catch (error) {
        failure = { message: (error as Error).message, log: await tail(log) };
    } finally {
        phase = null;
    }
}

export async function status(): Promise<AppStatus> {
    const url = APP_URL.origin;
    const alive = await health();
    if (alive === 'up') return { state: 'running', url, managed: (await ownedPid()) !== null };
    if (phase) {
        return { state: phase, url, managed: true, detail: 'Still working. Call connectwol_app_start again to wait for it.' };
    }
    if (failure) return { state: 'failed', url, managed: false, detail: failure.message, log_tail: failure.log };
    if (alive === 'other') {
        return { state: 'stopped', url, managed: false, detail: `Another program answers on ${url}. Set CONNECTWOL_URL to a free port.` };
    }
    return { state: 'stopped', url, managed: false };
}

/** Start the app if needed and wait up to `waitMs` for it. A long first build keeps going afterwards. */
export async function start(options: { rebuild?: boolean; waitMs?: number } = {}): Promise<AppStatus> {
    if (!job) {
        const alive = await health();
        if (alive === 'up') {
            if (options.rebuild) throw new ToolFailure('The app is already running.', 'Stop it with connectwol_app_stop, then start with rebuild.');
            return status();
        }
        if (alive === 'other') throw new ToolFailure(`Another program answers on ${APP_URL.origin}.`, 'Set CONNECTWOL_URL to a free port.');
        if (!existsSync(NEXT_BIN)) {
            throw new ToolFailure(`Dependencies are not installed in ${APP_DIR}.`, 'Run "npm ci --ignore-scripts" in that folder, then start again.');
        }
        await mkdir(RUNTIME_DIR, { recursive: true });
        // A process left over from an earlier run that no longer answers is cleared first.
        const stale = await ownedPid();
        if (stale) await killTree(stale);
        failure = null;
        // Another call may have started the job while this one was checking.
        job ??= launch(options.rebuild === true).finally(() => {
            job = null;
        });
    }
    await Promise.race([job, new Promise(resolve => setTimeout(resolve, options.waitMs ?? 40_000).unref())]);
    return status();
}

export async function stop(): Promise<AppStatus> {
    if (job) {
        if (builder?.pid) await killTree(builder.pid);
        await job;
    }
    const pid = await ownedPid();
    if (!pid) {
        if ((await health()) === 'up') {
            throw new ToolFailure(`ConnectWOL is running on ${APP_URL.origin} but was not started by this MCP server.`, 'Stop it where it was started.');
        }
        await rm(PID_FILE, { force: true });
        failure = null;
        return status();
    }
    await killTree(pid);
    const down = await pollUntil(async () => ((await health()) === 'down' ? true : undefined), { timeoutMs: 15_000, intervalMs: 300 });
    if (!down) throw new ToolFailure('The app is still answering after being stopped.', 'Check connectwol_app_status.');
    await rm(PID_FILE, { force: true });
    failure = null;
    return status();
}
