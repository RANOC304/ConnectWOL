import * as z from 'zod';
import { call, listDevices, resolve, resolveOne, view, type Device } from '../api.js';
import { FileBox } from '../adapters/files.js';
import { ToolFailure, type ToolKit } from '../kit.js';

const deviceRef = z.union([z.number().int().positive(), z.string().min(1)]).describe('Device id or name');
const deviceRefs = z.array(deviceRef).min(1).max(1000);

const fields = {
    name: z.string().describe('Display name, up to 60 characters'),
    mac: z.string().describe('MAC address of the computer, any common notation'),
    target: z.string().describe('IP address or host name of the computer (for remote mode: public IP or DDNS name)'),
    port: z.number().int().min(1).max(65535).optional().describe('UDP port of the magic packet. Default: the setting (9)'),
    wakeMode: z.enum(['local', 'remote']).optional().describe('local: broadcast on this network (default). remote: send to another network'),
    broadcast: z.string().nullable().optional().describe('IPv4 broadcast address override, e.g. 192.168.1.255. null clears it'),
    secureOn: z.string().nullable().optional().describe('SecureOn password (4 or 6 bytes). null clears it'),
    icon: z.enum(['desktop', 'laptop', 'tower', 'server', 'nas', 'gamepad', 'tv', 'pi', 'router']).nullable().optional().describe('Icon on the card'),
    color: z.enum(['coral', 'amber', 'lime', 'teal', 'sky', 'indigo', 'violet', 'pink', 'slate']).nullable().optional().describe('Card colour'),
    groupName: z.string().nullable().optional().describe('Group the computer belongs to, up to 40 characters. null removes it'),
    statusPort: z.number().int().min(1).max(65535).nullable().optional().describe('TCP port used to check if it is online (3389, 22, 445). null disables'),
};

const importSource = z.object({
    path: z.string().optional().describe('Full path of a ConnectWOL export file (inside the folders this server may read)'),
    devices: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe('Or the entries themselves, each with name, mac, target and the other device fields'),
});

export function registerDeviceTools(kit: ToolKit): void {
    const files = new FileBox({ app: kit.app });

    async function entries({ path, devices }: z.infer<typeof importSource>): Promise<unknown[]> {
        if ((path === undefined) === (devices === undefined)) throw new ToolFailure('Give exactly one of "path" or "devices".');
        if (devices) return devices;
        let parsed: { devices?: unknown };
        try {
            parsed = JSON.parse((await files.read(path!)).data.toString('utf8')) as { devices?: unknown };
        } catch (error) {
            if (error instanceof ToolFailure) throw error;
            throw new ToolFailure(`${path} is not valid JSON.`);
        }
        if (!Array.isArray(parsed?.devices)) throw new ToolFailure(`${path} does not look like a ConnectWOL export (no "devices" list).`);
        return parsed.devices;
    }

    async function runImport(mode: 'append' | 'replace', args: z.infer<typeof importSource>, signal: AbortSignal) {
        const body = { mode, devices: await entries(args) };
        const done = await call<{ imported: number; skipped: number; devices: Device[] }>('POST', '/api/devices/import', { body, signal });
        return { imported: done.imported, skipped: done.skipped, total: done.devices.length };
    }

    kit.define({
        name: 'connectwol_devices_list',
        title: 'List computers',
        description:
            'List or search the saved computers (Wake-on-LAN devices) with their ids, MAC, address and group. Filter by text (name, address, MAC, group) or by group.',
        capabilities: ['devices.list', 'devices.search', 'devices.filter_group', 'devices.list_groups'],
        risk: 'read',
        core: true,
        input: z.object({
            query: z.string().optional().describe('Text found in the name, address, MAC or group'),
            group: z.string().optional().describe('Only this group (exact name, any case)'),
        }),
        run: async ({ query, group }, ctx) => {
            const all = await listDevices(ctx.signal);
            const q = (query ?? '').trim().toLowerCase();
            const qMac = q.replace(/[^0-9a-f]/g, '');
            const shown = all.filter(d => {
                if (group !== undefined && (d.groupName ?? '').toLowerCase() !== group.toLowerCase()) return false;
                if (!q) return true;
                return (
                    [d.name, d.target, d.groupName ?? '', d.mac].some(value => value.toLowerCase().includes(q)) ||
                    (qMac.length >= 2 && d.mac.replace(/:/g, '').toLowerCase().includes(qMac))
                );
            });
            const groups = [...new Set(all.flatMap(d => (d.groupName ? [d.groupName] : [])))];
            return { total: all.length, shown: shown.length, groups, devices: shown.map(view) };
        },
    });

    kit.define({
        name: 'connectwol_devices_get',
        title: 'Show one computer',
        description: 'Show every field of one saved computer. The SecureOn password is not shown, only whether one is set.',
        capabilities: ['devices.get'],
        risk: 'read',
        input: z.object({ device: deviceRef }),
        run: async ({ device }, ctx) => ({ device: view(await resolveOne(device, { signal: ctx.signal })) }),
    });

    kit.define({
        name: 'connectwol_devices_wake',
        title: 'Wake computers',
        description:
            'Wake (turn on, power on) one or several computers, or a whole group, by sending Wake-on-LAN magic packets. "sent" means the packets left this machine, not that the computer woke: check with connectwol_devices_check_online.',
        capabilities: ['wake.device', 'wake.selection', 'wake.group'],
        risk: 'write',
        core: true,
        input: z.object({
            devices: deviceRefs.optional().describe('Ids or names of the computers to wake'),
            group: z.string().optional().describe('Or the name of a group: wakes every computer in it'),
        }),
        run: async ({ devices, group }, ctx) => {
            if ((devices === undefined) === (group === undefined)) throw new ToolFailure('Give exactly one of "devices" or "group".');
            if (group !== undefined) return call('POST', '/api/wake', { body: { group }, signal: ctx.signal });
            const chosen = resolve(await listDevices(ctx.signal), devices!);
            if (chosen.length === 1) {
                const { result } = await call<{ result: unknown }>('POST', `/api/devices/${chosen[0]!.id}/wake`, { signal: ctx.signal });
                return { results: [result] };
            }
            return call('POST', '/api/wake', { body: { ids: chosen.map(d => d.id) }, signal: ctx.signal });
        },
    });

    kit.define({
        name: 'connectwol_devices_check_online',
        title: 'Check which computers are online',
        description:
            'Check whether computers are online (awake, answering) by connecting to their status port. Best effort: "offline" can be a firewall. Computers without a status port cannot be checked.',
        capabilities: ['status.check'],
        risk: 'read',
        core: true,
        input: z.object({ devices: deviceRefs.optional().describe('Ids or names. Leave out to check every computer') }),
        run: async ({ devices }, ctx) => {
            const all = await listDevices(ctx.signal);
            const chosen = devices ? resolve(all, devices) : all;
            const { statuses } = await call<{ statuses: Array<{ deviceId: number }> }>('POST', '/api/devices/status', {
                body: { ids: chosen.map(d => d.id) },
                signal: ctx.signal,
            });
            return {
                statuses: statuses.map(s => ({ ...s, name: chosen.find(d => d.id === s.deviceId)?.name })),
                without_status_port: chosen.filter(d => d.statusPort === null).map(d => d.name),
            };
        },
    });

    kit.define({
        name: 'connectwol_devices_add',
        title: 'Add a computer',
        description: 'Save a new computer to wake: name, MAC address and IP or host name are required, the rest is optional.',
        capabilities: ['devices.create'],
        risk: 'write',
        core: true,
        input: z.object(fields),
        run: async (args, ctx) => {
            const { device } = await call<{ device: Device }>('POST', '/api/devices', { body: args, signal: ctx.signal });
            return { device: view(device) };
        },
    });

    kit.define({
        name: 'connectwol_devices_update',
        title: 'Edit a computer',
        description: 'Change fields of a saved computer (rename, new IP or MAC, group, icon, colour, ports). Only the given fields change.',
        capabilities: ['devices.update'],
        risk: 'write',
        idempotent: true,
        input: z.object({
            device: deviceRef,
            changes: z.object(fields).partial().strict().describe('Fields to change'),
        }),
        run: async ({ device, changes }, ctx) => {
            if (Object.keys(changes).length === 0) throw new ToolFailure('Give at least one field in "changes".');
            const { id } = await resolveOne(device, { signal: ctx.signal });
            const updated = await call<{ device: Device }>('PATCH', `/api/devices/${id}`, { body: changes, signal: ctx.signal });
            return { device: view(updated.device) };
        },
    });

    kit.define({
        name: 'connectwol_devices_duplicate',
        title: 'Duplicate a computer',
        description: 'Copy a saved computer. The copy is named "... (copy)" and placed right after the original.',
        capabilities: ['devices.duplicate'],
        risk: 'write',
        input: z.object({ device: deviceRef }),
        run: async ({ device }, ctx) => {
            const { id } = await resolveOne(device, { signal: ctx.signal });
            const copy = await call<{ device: Device }>('POST', `/api/devices/${id}/duplicate`, { signal: ctx.signal });
            return { device: view(copy.device) };
        },
    });

    kit.define({
        name: 'connectwol_devices_reorder',
        title: 'Reorder computers',
        description: 'Change the order of the computers in the list. The ones you name come first, in that order; the others follow unchanged.',
        capabilities: ['devices.reorder'],
        risk: 'write',
        idempotent: true,
        input: z.object({ devices: deviceRefs.describe('Ids or names, in the new order') }),
        run: async ({ devices }, ctx) => {
            const ids = resolve(await listDevices(ctx.signal), devices).map(d => d.id);
            const done = await call<{ devices: Device[] }>('POST', '/api/devices/reorder', { body: { ids }, signal: ctx.signal });
            return { order: done.devices.map(d => ({ id: d.id, name: d.name })) };
        },
    });

    kit.define({
        name: 'connectwol_devices_delete',
        title: 'Delete a computer',
        description: 'Delete (remove) one saved computer. Needs its id or exact name.',
        capabilities: ['devices.delete'],
        risk: 'destructive',
        input: z.object({ device: deviceRef }),
        check: async ({ device }) => {
            await resolveOne(device, { exact: true });
        },
        preview: async ({ device }) => {
            const found = await resolveOne(device, { exact: true });
            return `delete the computer "${found.name}" (id ${found.id}, ${found.mac}).`;
        },
        run: async ({ device }, ctx) => {
            const found = await resolveOne(device, { exact: true, signal: ctx.signal });
            await call('DELETE', `/api/devices/${found.id}`, { signal: ctx.signal });
            return { deleted: { id: found.id, name: found.name } };
        },
    });

    kit.define({
        name: 'connectwol_devices_export',
        title: 'Back up the computer list',
        description:
            'Export (back up) all computers to a JSON file on this machine and return its path. The file contains SecureOn passwords: keep it private. Changes nothing in the app.',
        capabilities: ['devices.export'],
        risk: 'read',
        input: z.object({}),
        run: async (_args, ctx) => {
            const data = await call<{ exportedAt: string; devices: unknown[] }>('GET', '/api/devices/export', { signal: ctx.signal });
            const saved = await files.save(`connectwol-devices-${data.exportedAt.slice(0, 10)}.json`, Buffer.from(JSON.stringify(data, null, 2)));
            return { saved_to: saved.path, devices: data.devices.length };
        },
    });

    kit.define({
        name: 'connectwol_devices_import',
        title: 'Import computers',
        description:
            'Import (restore, add in bulk) computers from an export file or a list. Adds to the current list and skips entries that already exist. All or nothing if an entry is invalid.',
        capabilities: ['devices.import_append'],
        risk: 'write',
        input: importSource,
        run: (args, ctx) => runImport('append', args, ctx.signal),
    });

    kit.define({
        name: 'connectwol_devices_replace_all',
        title: 'Replace the whole computer list',
        description: 'Delete every saved computer and replace the list with an export file or a list. To only add, use connectwol_devices_import.',
        capabilities: ['devices.import_replace'],
        risk: 'destructive',
        input: importSource,
        check: async args => {
            await entries(args);
        },
        preview: async args => {
            const [current, incoming] = await Promise.all([listDevices(), entries(args)]);
            return `delete all ${current.length} saved computers and replace them with ${incoming.length} from ${args.path ?? 'the given list'}.`;
        },
        run: (args, ctx) => runImport('replace', args, ctx.signal),
    });
}
