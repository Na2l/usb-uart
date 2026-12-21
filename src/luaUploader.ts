/**
 * Lua (NodeMCU) serial protocol driver — design docs/lua-design.md §4, §5.
 *
 * NodeMCU has no raw REPL, so transfers run as plain-REPL request/response
 * with per-chunk ack (§4) and a hex read loop (§5). Old 2018-era builds
 * truncate long REPL input lines, so every command is a short line (≤ 200
 * chars) and no device-side helper functions are installed (no bootstrap).
 * The pure protocol pieces (chunking, command builders, response parsing)
 * live in the vscode-free `luaTransfer` module.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { UartManager } from './uartManager';
import { log } from './extension';
import {
    LUA_CHUNK_HEX_SIZE,
    chunkHex,
    buildChunkCommands,
    buildReadSetupCommand,
    buildReadCommand,
    buildReadCloseCommand,
    buildSizeProbeCommand,
    parseLuaProbe,
    parseLuaSetup,
    LuaReadParser,
} from './luaTransfer';

/** Per-chunk ack timeout 10 s, retry up to 3× (§4.4). The device's app does
 *  flash I/O and may be slow to answer; the read loop uses the same timeout. */
const ACK_TIMEOUT_MS = 10000;
const MAX_ACK_ATTEMPTS = 3;
/** Hard guard against a misbehaving device keeping the read loop alive. */
const MAX_READ_ITERATIONS = 100000;

/** Per-port transfer lock (§6): concurrent transfers on one port interleave
 *  their writes and corrupt the remote file (observed on real hardware:
 *  correct text with duplicated junk interleaved). One transfer per port at
 *  a time; module-scoped because callers create a fresh LuaUploader per
 *  transfer. */
const activeTransferPorts = new Set<string>();

export class LuaUploader {
    constructor(private readonly uart: UartManager) {}

    /** Run `fn` holding the per-port transfer lock; refuse concurrent
     *  transfers on the same port. */
    private async withPortLock<T>(portPath: string, fn: () => Promise<T>): Promise<T> {
        if (activeTransferPorts.has(portPath)) {
            throw new Error(`A transfer is already running on ${portPath} — wait for it to finish`);
        }
        activeTransferPorts.add(portPath);
        try {
            return await fn();
        } finally {
            activeTransferPorts.delete(portPath);
        }
    }

    // ── Public API ──────────────────────────────────────────────────────────

    /** Upload one local file to `remotePath` with ack-per-chunk (§4).
     *  Progress reports uploaded/total raw bytes per chunk. */
    uploadFile(
        portPath: string,
        localPath: string,
        remotePath: string,
        progress: vscode.Progress<{ message?: string; increment?: number }>,
        token: vscode.CancellationToken
    ): Promise<void> {
        return this.withPortLock(portPath, () => this.uploadFileLocked(portPath, localPath, remotePath, progress, token));
    }

    private async uploadFileLocked(
        portPath: string,
        localPath: string,
        remotePath: string,
        progress: vscode.Progress<{ message?: string; increment?: number }>,
        token: vscode.CancellationToken
    ): Promise<void> {
        const fileName = path.basename(localPath);
        log.appendLine(`[Lua] Uploading ${fileName} → ${remotePath} on ${portPath}`);

        const fileData = await fs.promises.readFile(localPath);
        const total = fileData.length;
        const chunks = chunkHex(fileData, LUA_CHUNK_HEX_SIZE);

        if (chunks.length === 0) {
            // Empty file: still create it (open 'w' + close), so the remote
            // file exists with zero bytes.
            progress.report({ message: 'Creating empty file on device…' });
            await this.sendLinesWithAck(
                portPath,
                [`f=file.open('${remotePath}','w')`, `f:close() print('__ACK__')`]
            );
            log.appendLine(`[Lua] Upload complete: ${remotePath} (0 bytes)`);
            return;
        }

        let uploaded = 0;
        for (let i = 0; i < chunks.length; i++) {
            if (token.isCancellationRequested) {
                log.appendLine(`[Lua] Upload of ${fileName} cancelled by user`);
                throw new Error('Upload cancelled by user');
            }
            // First chunk truncates ('w'), the rest append ('a') (§4).
            const firstMode: 'w' | 'a' = i === 0 ? 'w' : 'a';
            await this.sendLinesWithAck(
                portPath,
                buildChunkCommands(remotePath, firstMode, chunks[i])
            );
            const rawBytes = Buffer.from(chunks[i], 'hex').length;
            uploaded += rawBytes;
            progress.report({
                message: `${Math.min(uploaded, total)}/${total} bytes`,
                increment: total > 0 ? (rawBytes / total) * 100 : 0,
            });
        }
        log.appendLine(`[Lua] Upload complete: ${remotePath} (${total} bytes)`);
    }

    /** Recursively upload a local folder (§4.5): same `collectFiles` walk as
     *  MicroPythonUploader.uploadFolder, remote path = base + relative path,
     *  uploaded sequentially with the same progress UI. NodeMCU's file system
     *  is flat — no directories are created. */
    uploadFolder(
        portPath: string,
        localFolder: string,
        remoteBase: string,
        progress: vscode.Progress<{ message?: string; increment?: number }>,
        token: vscode.CancellationToken
    ): Promise<void> {
        return this.withPortLock(portPath, () => this.uploadFolderLocked(portPath, localFolder, remoteBase, progress, token));
    }

    private async uploadFolderLocked(
        portPath: string,
        localFolder: string,
        remoteBase: string,
        progress: vscode.Progress<{ message?: string; increment?: number }>,
        token: vscode.CancellationToken
    ): Promise<void> {
        // Normalise: ensure leading slash, strip trailing slash
        const base = ('/' + remoteBase).replace(/\/+/g, '/').replace(/\/$/, '') || '/';

        const files = this.collectFiles(localFolder);
        const total = files.length;
        log.appendLine(`[Lua] Uploading folder ${localFolder} → ${base} (${total} files)`);

        for (let i = 0; i < total; i++) {
            if (token.isCancellationRequested) {
                log.appendLine('[Lua] Folder upload cancelled by user');
                throw new Error('Folder upload cancelled by user');
            }
            const localFile = files[i];
            const rel = path.relative(localFolder, localFile).replace(/\\/g, '/');
            const remotePath = base === '/' ? '/' + rel : base + '/' + rel;
            progress.report({ message: `(${i + 1}/${total}) ${rel}`, increment: (1 / total) * 100 });
            const fileData = await fs.promises.readFile(localFile);
            const chunks = chunkHex(fileData, LUA_CHUNK_HEX_SIZE);
            if (chunks.length === 0) {
                await this.sendLinesWithAck(
                    portPath,
                    [`f=file.open('${remotePath}','w')`, `f:close() print('__ACK__')`]
                );
            } else {
                for (let c = 0; c < chunks.length; c++) {
                    const firstMode: 'w' | 'a' = c === 0 ? 'w' : 'a';
                    await this.sendLinesWithAck(
                        portPath,
                        buildChunkCommands(remotePath, firstMode, chunks[c])
                    );
                }
            }
            log.appendLine(`[Lua] Uploaded ${remotePath} (${fileData.length} bytes)`);
        }
    }

    /**
     * Read a text file from the device via the §5 hex read loop.
     * `onProgress(read, total)`: `total` is -1 when the size probe failed
     * (progress indeterminate — bytes-read only). Setup `__ERR__` rejects with
     * `Error('open failed: <path>')` (§5.1/§5.5).
     */
    readFile(
        portPath: string,
        remotePath: string,
        onProgress?: (read: number, total: number) => void
    ): Promise<string> {
        return this.withPortLock(portPath, () => this.readFileLocked(portPath, remotePath, onProgress));
    }

    private async readFileLocked(
        portPath: string,
        remotePath: string,
        onProgress?: (read: number, total: number) => void
    ): Promise<string> {
        log.appendLine(`[Lua] Reading ${remotePath} from ${portPath}`);

        // Best-effort size probe (§5.4) — on failure progress is indeterminate.
        let total = -1;
        try {
            const resp = await this.requestQuiet(portPath, buildSizeProbeCommand(remotePath), ACK_TIMEOUT_MS);
            const probed = parseLuaProbe(resp);
            if (probed !== null && probed >= 0) { total = probed; }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            log.appendLine(`[Lua] Size probe failed for ${remotePath} (${msg}) — progress indeterminate`);
        }

        // Setup (§5.1): open once, keep the handle in global __f.
        const setupResp = await this.requestQuiet(
            portPath, buildReadSetupCommand(remotePath), ACK_TIMEOUT_MS
        ).catch((e: unknown) => {
            const msg = e instanceof Error ? e.message : String(e);
            throw new Error(`Lua: read setup failed for ${remotePath} (${msg})`);
        });
        if (parseLuaSetup(setupResp) !== true) {
            throw new Error(`open failed: ${remotePath}`);
        }

        // Read loop (§5.2) — close the handle in finally (§5.3).
        const parser = new LuaReadParser();
        let iterations = 0;
        try {
            for (;;) {
                if (++iterations > MAX_READ_ITERATIONS) {
                    throw new Error(`Lua: read of ${remotePath} exceeded the iteration guard`);
                }
                const wait = this.waitForReadMarker(portPath, parser);
                await this.writePaced(portPath, buildReadCommand() + '\r');
                try {
                    await wait;
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    throw new Error(`Lua: read failed for ${remotePath}: ${msg}`);
                }
                onProgress?.(parser.bytes, total);
                if (parser.failed) {
                    throw new Error(`open failed: ${remotePath}`);
                }
                if (parser.done) { break; }
            }
        } finally {
            await this.writePaced(portPath, buildReadCloseCommand() + '\r').catch(() => {});
        }

        log.appendLine(`[Lua] Read ${remotePath} (${parser.bytes} bytes)`);
        return parser.content();
    }

    // ── Private helpers ──────────────────────────────────────────────────────

    /** Paced write (§4): real-hardware NodeMCU builds drop serial input when
     *  a burst overflows the device-side RX buffer — manually typed lines work
     *  because the typist paces the bytes, but a single 160+ byte write can
     *  lose data. Write in 32-byte pieces with a 5 ms pause between them
     *  (≈6.4 KB/s, well under the 11.5 KB/s the device consumes), so the ring
     *  never backs up. Returns only after the last piece is handed over. */
    private async writePaced(portPath: string, data: string): Promise<void> {
        const CHUNK = 32;
        for (let i = 0; i < data.length; i += CHUNK) {
            await this.uart.write(portPath, data.slice(i, i + CHUNK));
            await new Promise<void>(r => setTimeout(r, 5));
        }
    }

    /** Send one or more short lines as a paced burst and wait for the
     *  `__ACK__` marker, retrying up to 3× (§4.4). Retries re-send the same
     *  lines (the caller's mode is unchanged on retry — a retried first chunk
     *  may duplicate on partial write; accepted v1 risk). */
    private async sendLinesWithAck(portPath: string, lines: string[]): Promise<void> {
        let lastErr: unknown;
        for (let attempt = 1; attempt <= MAX_ACK_ATTEMPTS; attempt++) {
            const wait = this.waitForMarkerLine(portPath, '__ACK__', ACK_TIMEOUT_MS);
            await this.writePaced(portPath, lines.join('\r') + '\r');
            try {
                await wait;
                return;
            } catch (e) {
                lastErr = e;
                log.appendLine(`[Lua] Chunk ack timeout (attempt ${attempt}/${MAX_ACK_ATTEMPTS})`);
            }
        }
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
        throw new Error(`Lua: no ack after ${MAX_ACK_ATTEMPTS} attempts (${msg})`);
    }

    private collectFiles(dir: string): string[] {
        const results: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                results.push(...this.collectFiles(full));
            } else if (entry.isFile()) {
                results.push(full);
            }
        }
        return results;
    }

    /**
     * Waits for a line whose trimmed text STARTS WITH `marker`. Line-start
     * matching is essential: the device echoes every command it receives, and
     * the echoed chunk command contains `print('__ACK__')` — a substring
     * (indexOf) match would "ack" on the echo before the device wrote
     * anything, letting the next chunk interleave (the v1.0.17 corruption
     * bug). The echo lines start with `h='` / `f=file.open` / `for i=1` /
     * `f:close`, never with a marker; the real marker prints on its own line.
     */
    private waitForMarkerLine(portPath: string, marker: string, timeoutMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            let acc = '';
            let timer: ReturnType<typeof setTimeout> | undefined;
            const disposable = this.uart.onData(portPath)((data: Uint8Array) => {
                acc += new TextDecoder().decode(data);
                let idx: number;
                while ((idx = acc.indexOf('\n')) !== -1) {
                    const line = acc.slice(0, idx);
                    acc = acc.slice(idx + 1);
                    if (line.replace(/\r$/, '').trim().startsWith(marker)) {
                        clearTimeout(timer);
                        disposable.dispose();
                        resolve();
                        return;
                    }
                }
            });
            timer = setTimeout(() => {
                disposable.dispose();
                reject(new Error(`Lua: timeout waiting for ${JSON.stringify(marker)} line`));
            }, timeoutMs);
        });
    }

    /** Feed the read-loop parser until a marker LINE arrives (any of
     *  __HEX__/__EOF__/__ERR__) or the timeout fires. Waiting on the parser's
     *  marker-count *delta* is essential: each chunk answers with `__HEX__`
     *  (which does not set done/failed), so waiting for done after every
     *  chunk would hang until the timeout (the v1.0.17 read-timeout bug). */
    private waitForReadMarker(portPath: string, parser: LuaReadParser): Promise<void> {
        return new Promise((resolve, reject) => {
            const before = parser.markerCount;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const disposable = this.uart.onData(portPath)((data: Uint8Array) => {
                parser.feed(new TextDecoder().decode(data));
                if (parser.markerCount > before || parser.done || parser.failed) {
                    clearTimeout(timer);
                    disposable.dispose();
                    resolve();
                }
            });
            timer = setTimeout(() => {
                disposable.dispose();
                reject(new Error('Lua: timeout waiting for read response'));
            }, ACK_TIMEOUT_MS);
        });
    }

    /** Send one command (paced) and capture the reply until the device goes
     *  quiet (prompt silence, §4.1) or the timeout fires. Used for the size
     *  probe and the read setup. */
    private requestQuiet(portPath: string, command: string, timeoutMs: number): Promise<string> {
        const wait = this.waitForQuiet(portPath, timeoutMs);
        return this.writePaced(portPath, command + '\r').then(() => wait);
    }

    /** Resolve with device output once it has been silent for 400 ms after
     *  at least one byte arrived; reject on overall timeout. */
    private waitForQuiet(portPath: string, timeoutMs: number): Promise<string> {
        return new Promise((resolve, reject) => {
            let acc = '';
            let timer: ReturnType<typeof setTimeout> | undefined;
            let quietTimer: ReturnType<typeof setTimeout> | undefined;

            const disposable = this.uart.onData(portPath)((data: Uint8Array) => {
                acc += new TextDecoder().decode(data);
                if (quietTimer !== undefined) { clearTimeout(quietTimer); }
                quietTimer = setTimeout(() => {
                    if (timer !== undefined) { clearTimeout(timer); }
                    disposable.dispose();
                    resolve(acc);
                }, 400);
            });

            timer = setTimeout(() => {
                if (quietTimer !== undefined) { clearTimeout(quietTimer); }
                disposable.dispose();
                reject(new Error('Lua: timeout waiting for device prompt'));
            }, timeoutMs);
        });
    }
}
