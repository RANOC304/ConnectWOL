/** The app's HTTP API, with the shapes it returns. */
import { APP_URL, health } from './adapters/app.js';
import { HttpApi, type RequestOptions } from './adapters/http.js';
import { pickOne, ToolFailure } from './kit.js';

const http = new HttpApi({ baseUrl: APP_URL.origin });

export interface Device {
    id: number;
    name: string;
    mac: string;
    target: string;
    port: number;
    wakeMode: 'local' | 'remote';
    broadcast: string | null;
    secureOn: string | null;
    icon: string | null;
    color: string | null;
    groupName: string | null;
    statusPort: number | null;
    sortOrder: number;
}

interface ErrorBody {
    error?: { message?: string; fields?: Record<string, string> };
}

/** One call to the app. A stopped app and the app's own error messages come back in plain words. */
export async function call<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    let reply;
    try {
        reply = await http.raw(method, path, options);
    } catch (error) {
        if ((await health()) !== 'up') throw new ToolFailure('The ConnectWOL app is not running.', 'Call connectwol_app_start first, then retry.');
        throw error;
    }
    let body: unknown;
    try {
        body = JSON.parse(reply.text);
    } catch {
        body = reply.text;
    }
    if (reply.status >= 200 && reply.status < 300) return body as T;
    const problem = (body as ErrorBody | null)?.error;
    const fields = Object.entries(problem?.fields ?? {})
        .map(([field, message]) => `${field}: ${message}`)
        .join('; ');
    throw new ToolFailure([problem?.message ?? `The app answered ${reply.status}.`, fields].filter(Boolean).join(' '));
}

export const listDevices = async (signal?: AbortSignal) => (await call<{ devices: Device[] }>('GET', '/api/devices', { signal })).devices;

/** A device as shown to the model: the SecureOn password stays out of the conversation. */
export function view({ secureOn, sortOrder: _order, ...device }: Device & { createdAt?: number; updatedAt?: number }) {
    const { createdAt: _created, updatedAt: _updated, ...rest } = device;
    return { ...rest, hasSecureOn: secureOn !== null };
}

/** Find devices by id or name. `exact` (for destructive tools) refuses partial names. */
export function resolve(devices: Device[], wanted: Array<string | number>, exact = false): Device[] {
    const found = wanted.map(item =>
        pickOne(devices, String(item), { what: 'device', id: d => String(d.id), name: d => d.name, exact }),
    );
    return [...new Map(found.map(device => [device.id, device])).values()];
}

export async function resolveOne(wanted: string | number, options: { exact?: boolean; signal?: AbortSignal } = {}): Promise<Device> {
    return resolve(await listDevices(options.signal), [wanted], options.exact)[0]!;
}
