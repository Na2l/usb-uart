/**
 * Pure host-side transfer helpers for Lua (NodeMCU) file transfer — design
 * docs/lua-design.md §4, §5 and §6b.
 *
 * NO `vscode` import: the tester imports the compiled module
 * (dist/luaTransfer.js) under plain node.
 */

import * as path from 'path';

/** Hex chars per upload chunk (design §4.1): 160 hex chars = 80 raw bytes per
 *  chunk. The payload travels on its own short assignment line (`h='…'`,
 *  165 chars incl. quotes) because 2018-era NodeMCU builds truncate long REPL
 *  input lines (a ~1400-char bootstrap line failed on real hardware). Must be
 *  even so every chunk decodes independently. */
export const LUA_CHUNK_HEX_SIZE = 160;

/** Raw bytes requested per read in the §5 read loop (512 raw → ≤ 1030-char
 *  response line). */
export const LUA_READ_CHUNK_BYTES = 512;

/**
 * Hex-encode `buf` and split the result into `size`-character pieces
 * (design §4.1). `size` should be even so each piece decodes independently.
 * An empty buffer yields no chunks.
 */
export function chunkHex(buf: Buffer, size: number): string[] {
    const hex = buf.toString('hex');
    const chunks: string[] = [];
    for (let i = 0; i < hex.length; i += size) {
        chunks.push(hex.slice(i, i + size));
    }
    return chunks;
}

/**
 * Per-chunk upload commands (design §4.1), sent as a paced burst and acked as
 * a whole. The hex payload rides on its own assignment line and the
 * open/write/close steps are separate short lines, so NO line grows with the
 * path or the payload — every line stays ≤ ~200 chars (truncation safety,
 * §4). Mode: 'w' for the first chunk of a file (truncate), 'a' afterwards.
 *
 * The write loop decodes ONE byte per iteration (`h:sub(i,i+1)` only) — the
 * two-byte form `sub(i,i+1),sub(i+1,i+2)` overlaps and mis-decodes every
 * second byte (and reads past the end on the last pair); the one-byte form is
 * verified on real 2018-build hardware.
 */
export function buildChunkCommands(remotePath: string, mode: 'w' | 'a', hex: string): string[] {
    return [
        `h='${hex}'`,
        `f=file.open('${remotePath}','${mode}')`,
        `for i=1,#h,2 do f:write(string.char(tonumber(h:sub(i,i+1),16))) end`,
        `f:close() print('__ACK__')`,
    ];
}

/** One-time read setup (design §5.1): open the file once and keep the handle
 *  in global `__f` for the whole read loop — re-opening per iteration would
 *  restart at byte 0 and loop forever on files larger than one chunk. Prints
 *  `__RDY__` on success, `__ERR__` when the file cannot be opened. */
export function buildReadSetupCommand(remotePath: string): string {
    return `__f=file.open('${remotePath}','r'); if not __f then print('__ERR__') else print('__RDY__') end`;
}

/** Read-loop command (design §5.2): read up to LUA_READ_CHUNK_BYTES raw bytes
 *  from the open handle `__f` and print them hex-encoded between `__HEX__`
 *  markers, `__EOF__` at end of file, or `__ERR__` if the handle is gone. */
export function buildReadCommand(): string {
    return `if __f then s=__f:read(${LUA_READ_CHUNK_BYTES}); if s and #s>0 then h=''; for i=1,#s do h=h..string.format('%02x',s:byte(i)) end; print('__HEX__'..h) else print('__EOF__') end else print('__ERR__') end`;
}

/** Close the read handle (best effort, after the loop — design §5.3). */
export function buildReadCloseCommand(): string {
    return `if __f then __f:close() __f=nil end`;
}

/** Size probe sent before the read loop (design §5.4); may fail on devices
 *  without `seek` — the host then reports indeterminate progress. */
export function buildSizeProbeCommand(remotePath: string): string {
    return `print(file.open('${remotePath}','r'):seek('end'))`;
}

/**
 * Interpret the setup response (design §5.1). The REPL echoes the setup
 * command back (contains `file.open` — skipped); the bare marker line decides:
 * `__RDY__` → true, `__ERR__` → false, nothing recognisable → null.
 */
export function parseLuaSetup(text: string): boolean | null {
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\r/g, '').trim();
        if (!line || line.includes('file.open')) { continue; } // command echo
        if (line === '__RDY__') { return true; }
        if (line === '__ERR__') { return false; }
    }
    return null;
}

/**
 * Extract the probed file size from the device response. The REPL echoes the
 * probe command back and prints the evaluated value on its own line; error
 * output (e.g. file missing / no `seek`) contains no bare integer. Returns
 * null when no size could be determined.
 */
export function parseLuaProbe(text: string): number | null {
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\r/g, '').trim();
        if (!line || line.includes('file.open')) { continue; } // command echo
        if (/^\d+$/.test(line)) { return parseInt(line, 10); }
    }
    return null;
}

/**
 * Incremental response parser for the §5 read loop (state machine over
 * `__HEX__` / `__EOF__` / `__ERR__` markers). Feed raw device output; each
 * completed line is inspected:
 *   - `__HEX__<data>`  → decoded bytes are appended to the result
 *   - `__EOF__`        → stream complete (`done`)
 *   - `__ERR__`        → open failed (`failed`)
 * Lines that merely mention the markers (e.g. the echoed read command) are
 * ignored — markers are only recognised at the start of a line.
 */
export class LuaReadParser {
    private buffer = '';
    private parts: Buffer[] = [];
    private bytesRead = 0;
    private _done = false;
    private _failed = false;
    /** Total marker lines recognised (__HEX__/__EOF__/__ERR__). The uploader
     *  waits on the *delta* of this counter so a `__HEX__` chunk (which does
     *  not set done/failed) still resolves the wait — waiting for done after
     *  every chunk was the v1.0.17 read-timeout bug. */
    private markersSeen = 0;

    /** Feed raw device output. Returns true once the stream completed
     *  (either `done` or `failed`). */
    feed(text: string): boolean {
        this.buffer += text;
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) !== -1) {
            const line = this.buffer.slice(0, idx);
            this.buffer = this.buffer.slice(idx + 1);
            this.handleLine(line);
        }
        return this.done || this.failed;
    }

    private handleLine(rawLine: string): void {
        if (this._done || this._failed) { return; }
        const line = rawLine.replace(/\r$/, '').trim();
        if (line.startsWith('__HEX__')) {
            this.markersSeen++;
            const hex = line.slice('__HEX__'.length).replace(/\s+/g, '');
            if (hex) {
                const buf = Buffer.from(hex, 'hex');
                this.parts.push(buf);
                this.bytesRead += buf.length;
            }
        } else if (line.startsWith('__EOF__')) {
            this.markersSeen++;
            this._done = true;
        } else if (line.startsWith('__ERR__')) {
            this.markersSeen++;
            this._failed = true;
        }
    }

    /** Number of marker lines seen so far (wait delta for the uploader). */
    get markerCount(): number { return this.markersSeen; }

    /** True once `__EOF__` was seen. */
    get done(): boolean { return this._done; }
    /** True once `__ERR__` was seen. */
    get failed(): boolean { return this._failed; }
    /** Decoded byte count so far (progress reporting). */
    get bytes(): number { return this.bytesRead; }

    /** Decoded content (UTF-8); call once `done` is true. */
    content(): string {
        return Buffer.concat(this.parts).toString('utf-8');
    }
}

// ── R7 helpers (design §6b): pure, vscode-free ─────────────────────────────

/**
 * Resolve a remote device path to a local target inside the device's
 * `.lua-devices/<device>/` folder (design §6b.1). Device paths are treated
 * as relative to the device folder (leading `/` is stripped). Returns null
 * when the resolved target would escape the folder (path traversal such as
 * `../../etc/passwd` is rejected).
 */
export function resolveLuaLocalTarget(baseDir: string, remotePath: string): string | null {
    const base = path.resolve(baseDir);
    const rel = remotePath.replace(/^\/+/, '');
    const target = path.resolve(base, rel);
    if (target === base || !target.startsWith(base + path.sep)) {
        return null; // the device folder itself, or traversal — refuse
    }
    return target;
}

/**
 * Map a saved local file back to its device path (design §6b.4): the file
 * must live inside the device folder; the remote path is the `/`-separated
 * path relative to it. Returns null when the file is outside the folder.
 */
export function luaRemotePathForLocal(localPath: string, deviceDir: string): string | null {
    const base = path.resolve(deviceDir);
    const resolved = path.resolve(localPath);
    if (resolved === base || !resolved.startsWith(base + path.sep)) {
        return null;
    }
    const rel = path.relative(base, resolved);
    return '/' + rel.split(path.sep).join('/');
}

/** Outcome of the save→re-upload confirmation (design §6b.3). */
export type LuaSaveAction = 'upload' | 'dismiss';

/**
 * Decision function for the save confirmation: only the explicit "Upload"
 * choice uploads; dismissal (Esc / timeout / any other button) does not.
 */
export function luaSaveConfirmAction(choice: string | undefined): LuaSaveAction {
    return choice === 'Upload' ? 'upload' : 'dismiss';
}