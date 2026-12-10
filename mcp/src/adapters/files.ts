/**
 * Files in and out, for apps whose content is files: pictures, documents, audio, exports.
 *
 *   const files = new FileBox({ app: kit.app });
 *
 *   // in: the model gives a path on the user's disk, the tool sends the bytes to the app
 *   const file = await files.read(args.path);                 // { data, name, mimeType }
 *   await api.post('/api/photos', undefined, { query: { name: file.name }, upload: { data: file.data, contentType: file.mimeType } });
 *
 *   // out: the tool saves the bytes and answers the path, never the bytes
 *   const saved = await files.save('mountain.webp', download.data);   // { path, bytes }
 *   return { saved_to: saved.path, bytes: saved.bytes };
 *
 * This only makes sense when the server runs on the same machine as the client (stdio, or HTTP
 * on localhost). A remote server shares no disk with anyone: take a URL or a small base64 value
 * in, and answer a link out (see references/files-media-jobs.md).
 *
 * Both directions are fenced. Reading any path the model names and sending it to an app is a way
 * to leak files (a page or a record can carry instructions aimed at the model), so reads are
 * limited to the folders the person running the server listed.
 *
 * Environment:
 *   APPMCP_FILES_DIR    where saved files go (default: <app>-mcp-files in the user's Downloads folder,
 *                       or in the home folder when there is no Downloads). Never a shared temp folder:
 *                       another account could read what is saved there, or plant files in it.
 *   APPMCP_INPUT_DIRS   folders tools may read from, separated by the path list separator
 *                       (":" on macOS and Linux, ";" on Windows). APPMCP_FILES_DIR is always readable.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ToolFailure } from '../kit.js';

const MIME_BY_EXTENSION: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
    '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.svg': 'image/svg+xml', '.heic': 'image/heic',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
    '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
};

export const mimeTypeOf = (name: string): string => MIME_BY_EXTENSION[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

const expand = (folder: string): string => path.resolve(folder.startsWith('~') ? path.join(homedir(), folder.slice(1)) : folder);

function defaultOutputDir(app: string): string {
    const downloads = path.join(homedir(), 'Downloads');
    return path.join(existsSync(downloads) ? downloads : homedir(), `${app}-mcp-files`);
}

/** The real location of a path that may not exist yet: links are resolved on the part that does exist. */
async function locate(target: string): Promise<string> {
    const missing: string[] = [];
    for (let current = target; ; ) {
        try {
            return path.join(await realpath(current), ...missing);
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return target;
            missing.unshift(path.basename(current));
            current = parent;
        }
    }
}

export interface FileBoxOptions {
    app: string;
    /** Overrides APPMCP_FILES_DIR. */
    outputDir?: string;
    /** Overrides APPMCP_INPUT_DIRS. */
    inputDirs?: string[];
    /** Largest file a tool may read, in bytes (default 25 MB). */
    maxBytes?: number;
}

export class FileBox {
    readonly outputDir: string;
    private readonly inputDirs: string[];
    private readonly maxBytes: number;

    constructor(options: FileBoxOptions) {
        this.outputDir = expand(options.outputDir ?? process.env.APPMCP_FILES_DIR ?? defaultOutputDir(options.app));
        const listed = options.inputDirs ?? (process.env.APPMCP_INPUT_DIRS ?? '').split(path.delimiter).filter(Boolean);
        this.inputDirs = [this.outputDir, ...listed.map(expand)];
        this.maxBytes = options.maxBytes ?? 25 * 1024 * 1024;
    }

    /** Folders, with links resolved, so a symbolic link cannot point a read outside the fence. */
    private async roots(): Promise<string[]> {
        const resolved = await Promise.all(this.inputDirs.map(folder => realpath(folder).catch(() => null)));
        return resolved.filter((folder): folder is string => folder !== null);
    }

    /** Read a file the model named. Fails with what to do when the path is outside the allowed folders. */
    async read(given: string): Promise<{ data: Buffer; name: string; mimeType: string; path: string }> {
        const wanted = expand(given);
        const real = await locate(wanted);
        const roots = await this.roots();
        const inside = roots.some(root => real === root || real.startsWith(root + path.sep));
        // The fence answers first, and the same way whether the file exists or not: outside the
        // allowed folders this server tells nothing about the disk.
        if (!inside) {
            throw new ToolFailure(
                `This server may not read ${wanted}.`,
                `It reads only from: ${roots.join(', ') || '(no folder)'}. Ask the user to move the file there, or to add its folder to APPMCP_INPUT_DIRS in the server configuration.`,
            );
        }
        const info = await stat(real).catch(() => null);
        if (!info) throw new ToolFailure(`No file at ${wanted}.`, 'Give the full path of an existing file.');
        if (!info.isFile()) throw new ToolFailure(`${real} is not a file.`);
        if (info.size > this.maxBytes) throw new ToolFailure(`${real} is ${Math.round(info.size / 1024 / 1024)} MB, over the ${Math.round(this.maxBytes / 1024 / 1024)} MB limit of this server.`);
        return { data: await readFile(real), name: path.basename(real), mimeType: mimeTypeOf(real), path: real };
    }

    /** Save bytes under the output folder. Never overwrites: a second "a.png" becomes "a-2.png". */
    async save(name: string, data: Uint8Array): Promise<{ path: string; bytes: number; uri: string }> {
        await mkdir(this.outputDir, { recursive: true, mode: 0o700 });
        const safe = path.basename(name).replace(/[^\w.() -]+/g, '_') || 'file';
        const extension = path.extname(safe);
        const stem = safe.slice(0, safe.length - extension.length);
        for (let count = 1; count < 1000; count++) {
            const target = path.join(this.outputDir, count === 1 ? safe : `${stem}-${count}${extension}`);
            try {
                await writeFile(target, data, { flag: 'wx' });
                return { path: target, bytes: data.byteLength, uri: `file://${target.split(path.sep).map(encodeURIComponent).join('/')}` };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
        }
        throw new ToolFailure(`Could not find a free name for ${safe} in ${this.outputDir}.`);
    }
}
