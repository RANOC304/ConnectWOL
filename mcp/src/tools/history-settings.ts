import * as z from 'zod';
import { call } from '../api.js';
import { ToolFailure, type ToolKit } from '../kit.js';

interface History {
    items: Array<{ createdAt: number }>;
    total: number;
}

export function registerHistoryAndSettingsTools(kit: ToolKit): void {
    kit.define({
        name: 'connectwol_history_list',
        title: 'Wake history',
        description: 'Show the wake history (log), newest first: which computer was woken, when, where the packets went and the result.',
        capabilities: ['history.list'],
        risk: 'read',
        input: z.object({
            limit: z.number().int().min(1).max(200).default(20).describe('Entries to return'),
            offset: z.number().int().min(0).default(0).describe('Entries to skip, for older pages'),
        }),
        run: async ({ limit, offset }, ctx) => {
            const history = await call<History>('GET', '/api/history', { query: { limit, offset }, signal: ctx.signal });
            return { total: history.total, items: history.items.map(item => ({ ...item, createdAt: new Date(item.createdAt).toISOString() })) };
        },
    });

    kit.define({
        name: 'connectwol_history_clear',
        title: 'Clear the wake history',
        description: 'Delete the whole wake history (log). Computers and settings are kept.',
        capabilities: ['history.clear'],
        risk: 'destructive',
        input: z.object({}),
        preview: async () => `delete all ${(await call<History>('GET', '/api/history', { query: { limit: 1 } })).total} wake history entries.`,
        run: (_args, ctx) => call('DELETE', '/api/history', { signal: ctx.signal }),
    });

    kit.define({
        name: 'connectwol_settings_get',
        title: 'Read settings',
        description: 'Read the ConnectWOL settings: default UDP port for new computers and how many times each magic packet is repeated.',
        capabilities: ['settings.get'],
        risk: 'read',
        input: z.object({}),
        run: (_args, ctx) => call('GET', '/api/settings', { signal: ctx.signal }),
    });

    kit.define({
        name: 'connectwol_settings_update',
        title: 'Change settings',
        description: 'Change the default UDP port and/or the packet repeat count (1 to 10).',
        capabilities: ['settings.default_port', 'settings.repeat_count'],
        risk: 'write',
        idempotent: true,
        input: z.object({
            defaultPort: z.number().int().min(1).max(65535).optional().describe('UDP port used for new computers'),
            repeatCount: z.number().int().min(1).max(10).optional().describe('Magic packets sent per wake'),
        }),
        run: (args, ctx) => {
            if (args.defaultPort === undefined && args.repeatCount === undefined) throw new ToolFailure('Give defaultPort or repeatCount.');
            return call('PUT', '/api/settings', { body: args, signal: ctx.signal });
        },
    });
}
