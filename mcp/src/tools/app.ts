import * as z from 'zod';
import { start, status, stop } from '../adapters/app.js';
import { call } from '../api.js';
import { ToolFailure, type ToolKit } from '../kit.js';

const TOPICS = ['index', '1', '2', '3', '4', '5', '6', '7', 'troubleshooting', 'about'] as const;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#x27': "'", '#39': "'" };

/** The readable text of a server-rendered page: the guide exists only as UI content. */
export function pageText(html: string): string {
    const main = /<main[^>]*>([\s\S]*)<\/main>/i.exec(html)?.[1] ?? html;
    return main
        .replace(/<(script|style|svg|nav|button)\b[\s\S]*?<\/\1>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<li[^>]*>/gi, '\n- ')
        .replace(/<\/(p|h[1-6]|div|li|ul|ol|tr|section|header|summary|details|figure|figcaption|pre|table)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/t[dh]>/gi, ' | ')
        .replace(/<[^>]+>/g, '')
        .replace(/&(#?\w+);/g, (whole, name: string) => ENTITIES[name] ?? whole)
        .replace(/[ \t]+/g, ' ')
        .replace(/ ?\n ?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function registerAppTools(kit: ToolKit): void {
    kit.define({
        name: 'connectwol_app_status',
        title: 'Is ConnectWOL running',
        description: 'Check whether the local ConnectWOL app is running, building, stopped or failed, and its URL for the browser. Shows the log when a start failed.',
        capabilities: ['app.status'],
        risk: 'read',
        core: true,
        input: z.object({}),
        run: () => status(),
    });

    kit.define({
        name: 'connectwol_app_start',
        title: 'Start ConnectWOL',
        description:
            'Start the local ConnectWOL web app (Wake-on-LAN). Call this first: every other tool needs the app running. Builds it when the code changed, which can take a few minutes: while the state is "building" or "starting", call again until it is "running".',
        capabilities: ['app.start'],
        risk: 'write',
        idempotent: true,
        core: true,
        input: z.object({ rebuild: z.boolean().optional().describe('Force a fresh build before starting. Only when the app is stopped.') }),
        run: ({ rebuild }) => start({ rebuild }),
    });

    kit.define({
        name: 'connectwol_app_stop',
        title: 'Stop ConnectWOL',
        description: 'Stop the ConnectWOL web app that this server started. The browser UI goes offline. Devices and history are kept.',
        capabilities: ['app.stop'],
        risk: 'write',
        idempotent: true,
        input: z.object({}),
        run: () => stop(),
    });

    kit.define({
        name: 'connectwol_guide_read',
        title: 'Read the setup guide',
        description:
            'Read the Wake-on-LAN setup guide of ConnectWOL, for help when a computer does not wake: BIOS/UEFI, adapter settings, Windows power options, finding the MAC address, remote access, troubleshooting, and the privacy page.',
        capabilities: ['guide.index', 'guide.step', 'guide.troubleshooting', 'about.read'],
        risk: 'read',
        input: z.object({
            topic: z
                .enum(TOPICS)
                .default('index')
                .describe('index: list of steps. 1 compatibility, 2 BIOS, 3 adapter, 4 Windows power, 5 MAC and IP, 6 test, 7 remote access. troubleshooting, about.'),
        }),
        run: async ({ topic }, ctx) => {
            const path = topic === 'index' ? '/guide' : topic === 'about' ? '/about' : `/guide/${topic}`;
            const html = await call<string>('GET', path, { signal: ctx.signal, headers: { accept: 'text/html' } });
            const text = pageText(String(html));
            if (!text) throw new ToolFailure(`The page ${path} had no readable text.`);
            return { topic, text };
        },
    });
}
