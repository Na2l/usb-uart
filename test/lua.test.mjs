/**
 * test/lua.test.mjs — tester suite for Lua (NodeMCU) support.
 *
 * Verifies requirements R1–R7 of docs/lua-design.md against the BUILT
 * artifacts (board card `lua-test`):
 *
 *   - imports the compiled, vscode-free modules dist/luaShortcuts.js,
 *     dist/luaTransfer.js and dist/portSettings.js under plain node;
 *   - bootstraps with `npx tsc -p tsconfig.lua.json` itself when dist is
 *     missing or older than the sources it was built from;
 *   - fails loudly (exit 1) against a pre-feature tree: the source modules
 *     and the compiled dist modules are asserted to exist BEFORE anything
 *     else runs, module exports are sanity-checked, and every requirement
 *     assertion is an exact-string / exact-structure check, not a smoke test.
 *
 * Gate:  node test/lua.test.mjs     (exit 0 = pass, exit 1 = fail)
 */

import { spawnSync } from 'node:child_process';
import { existsSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`ok   ${name}`);
    } catch (e) {
        failed++;
        failures.push(name);
        const msg = e instanceof Error ? e.message : String(e);
        console.log(`FAIL ${name}`);
        for (const line of msg.split('\n')) { console.log('     ' + line); }
    }
}

function fatal(msg) {
    console.error('FATAL: ' + msg);
    console.error('Suite cannot run — treating as FAIL (exit 1).');
    process.exit(1);
}

// ── Bootstrap: the build must exist (a pre-feature tree fails loudly) ─────

const SRC_LUA = ['luaShortcuts.ts', 'luaTransfer.ts', 'portSettings.ts'];
const DIST_LUA = ['luaShortcuts.js', 'luaTransfer.js', 'portSettings.js'];

console.log('Lua (NodeMCU) support — tester suite (design docs/lua-design.md §7)');
console.log(`repo root: ${ROOT}`);

for (const m of SRC_LUA) {
    if (!existsSync(path.join(ROOT, 'src', m))) {
        fatal(`src/${m} not found — this tree has no Lua support built (pre-feature tree?). Failing loudly.`);
    }
}

function distMissingOrStale() {
    for (const m of DIST_LUA) {
        const distPath = path.join(ROOT, 'dist', m);
        const srcPath = path.join(ROOT, 'src', m.replace(/\.js$/, '.ts'));
        if (!existsSync(distPath)) { return `dist/${m} missing`; }
        if (statSync(srcPath).mtimeMs > statSync(distPath).mtimeMs) {
            return `dist/${m} is older than src/${path.basename(srcPath)}`;
        }
    }
    return null;
}

const staleReason = distMissingOrStale();
if (staleReason) {
    console.log(`[bootstrap] ${staleReason} — compiling: npx tsc -p tsconfig.lua.json`);
    const r = spawnSync('npx tsc -p tsconfig.lua.json', { cwd: ROOT, stdio: 'inherit', shell: true });
    if (r.error || r.status !== 0) {
        fatal(`bootstrap compile failed (status ${r.status}) — dist modules cannot be produced.`);
    }
}
for (const m of DIST_LUA) {
    if (!existsSync(path.join(ROOT, 'dist', m))) {
        fatal(`dist/${m} still missing after bootstrap — the build did not produce it.`);
    }
}

let luaShortcutsMod, luaTransferMod, portSettingsMod;
try {
    luaShortcutsMod = await import(pathToFileURL(path.join(ROOT, 'dist/luaShortcuts.js')).href);
    luaTransferMod = await import(pathToFileURL(path.join(ROOT, 'dist/luaTransfer.js')).href);
    portSettingsMod = await import(pathToFileURL(path.join(ROOT, 'dist/portSettings.js')).href);
} catch (e) {
    fatal(`could not import compiled dist modules under plain node: ${e && e.message ? e.message : e}`);
}

// Sanity: the modules must export the documented API (a stub/old build fails here).
for (const [name, value] of [
    ['expandLuaShortcut', luaShortcutsMod.expandLuaShortcut],
    ['isLuaBuiltin', luaShortcutsMod.isLuaBuiltin],
    ['DEFAULT_LUA_SHORTCUTS', luaShortcutsMod.DEFAULT_LUA_SHORTCUTS],
    ['LUA_BUILTINS', luaShortcutsMod.LUA_BUILTINS],
    ['chunkHex', luaTransferMod.chunkHex],
    ['LUA_CHUNK_HEX_SIZE', luaTransferMod.LUA_CHUNK_HEX_SIZE],
    ['LUA_READ_CHUNK_BYTES', luaTransferMod.LUA_READ_CHUNK_BYTES],
    ['buildChunkCommands', luaTransferMod.buildChunkCommands],
    ['buildReadSetupCommand', luaTransferMod.buildReadSetupCommand],
    ['buildReadCommand', luaTransferMod.buildReadCommand],
    ['buildReadCloseCommand', luaTransferMod.buildReadCloseCommand],
    ['buildSizeProbeCommand', luaTransferMod.buildSizeProbeCommand],
    ['parseLuaProbe', luaTransferMod.parseLuaProbe],
    ['parseLuaSetup', luaTransferMod.parseLuaSetup],
    ['LuaReadParser', luaTransferMod.LuaReadParser],
    ['resolveLuaLocalTarget', luaTransferMod.resolveLuaLocalTarget],
    ['luaRemotePathForLocal', luaTransferMod.luaRemotePathForLocal],
    ['luaSaveConfirmAction', luaTransferMod.luaSaveConfirmAction],
    ['DEFAULT_SETTINGS', portSettingsMod.DEFAULT_SETTINGS],
]) {
    if (value === undefined) {
        fatal(`dist module is missing export "${name}" — stale or stub build. Failing loudly.`);
    }
}

const { DEFAULT_LUA_SHORTCUTS, LUA_BUILTINS, expandLuaShortcut, isLuaBuiltin } = luaShortcutsMod;
const {
    LUA_CHUNK_HEX_SIZE, LUA_READ_CHUNK_BYTES, chunkHex,
    buildChunkCommands, buildReadSetupCommand, buildReadCommand, buildReadCloseCommand,
    buildSizeProbeCommand, parseLuaProbe, parseLuaSetup,
    LuaReadParser, resolveLuaLocalTarget, luaRemotePathForLocal, luaSaveConfirmAction,
} = luaTransferMod;
const { DEFAULT_SETTINGS } = portSettingsMod;

// ── Sources & package.json (static checks) ────────────────────────────────

const srcPortSettings = readFileSync(path.join(ROOT, 'src/portSettings.ts'), 'utf8');
const srcPanel = readFileSync(path.join(ROOT, 'src/portSettingsPanel.ts'), 'utf8');
const srcUartTerminal = readFileSync(path.join(ROOT, 'src/uartTerminal.ts'), 'utf8');
const srcExtension = readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function countOccurrences(haystack, needle) {
    return haystack.split(needle).length - 1;
}

/** Extract the brace-delimited region starting at the first '{' at/after
 *  startIdx (naive but adequate: all braces in these sources are balanced,
 *  including template-literal ${...}). */
function extractBraceRegion(src, marker) {
    const at = src.indexOf(marker);
    if (at === -1) { return null; }
    const open = src.indexOf('{', at);
    if (open === -1) { return null; }
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') { depth++; }
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) { return src.slice(at, i + 1); }
        }
    }
    return null;
}

// ── Design §3 defaults table, transcribed verbatim (the oracle) ───────────

const DESIGN_TEMPLATES = {
    ls: "for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k) end end",
    ll: "for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k,v) end end",
    cat: "local f=file.open('$1','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end",
    free: "collectgarbage(); print(node.mem and node.mem.free() or collectgarbage('count'))",
    reset: "node.restart()",
    ifconfig: "print('STA: '..(wifi.sta.getip() or 'down')); print('AP: '..(wifi.ap.getip() or 'down'))",
    head: "local f=file.open('$1','r'); if f then local n=0 local l=f:read(); while l and n<10 do n=n+1 print(l) l=f:read() end f:close() else print('open failed') end",
    tail: "local f=file.open('$1','r'); if f then local t={} local l=f:read(); while l do t[#t+1]=l l=f:read() end f:close(); for i=#t-9,#t do if i>0 then print(t[i]) end end else print('open failed') end",
};

// Exact expected expansions with NO argument ($1 → '' everywhere).
const EXPECTED_NOARG = {
    ls: "for k,v in pairs(file.list()) do if ''=='' or k:sub(1,#'')=='' then print(k) end end",
    ll: "for k,v in pairs(file.list()) do if ''=='' or k:sub(1,#'')=='' then print(k,v) end end",
    cat: "local f=file.open('','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end",
    free: "collectgarbage(); print(node.mem and node.mem.free() or collectgarbage('count'))",
    reset: "node.restart()",
    ifconfig: "print('STA: '..(wifi.sta.getip() or 'down')); print('AP: '..(wifi.ap.getip() or 'down'))",
    head: "local f=file.open('','r'); if f then local n=0 local l=f:read(); while l and n<10 do n=n+1 print(l) l=f:read() end f:close() else print('open failed') end",
    tail: "local f=file.open('','r'); if f then local t={} local l=f:read(); while l do t[#t+1]=l l=f:read() end f:close(); for i=#t-9,#t do if i>0 then print(t[i]) end end else print('open failed') end",
};

// Exact expected expansions with argument `init.lua` (BARE substitution —
// templates provide their own quoting; the expander adds none).
const EXPECTED_WITHARG = {
    ls: "for k,v in pairs(file.list()) do if 'init.lua'=='' or k:sub(1,#'init.lua')=='init.lua' then print(k) end end",
    ll: "for k,v in pairs(file.list()) do if 'init.lua'=='' or k:sub(1,#'init.lua')=='init.lua' then print(k,v) end end",
    cat: "local f=file.open('init.lua','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end",
    free: "collectgarbage(); print(node.mem and node.mem.free() or collectgarbage('count'))",
    reset: "node.restart()",
    ifconfig: "print('STA: '..(wifi.sta.getip() or 'down')); print('AP: '..(wifi.ap.getip() or 'down'))",
    head: "local f=file.open('init.lua','r'); if f then local n=0 local l=f:read(); while l and n<10 do n=n+1 print(l) l=f:read() end f:close() else print('open failed') end",
    tail: "local f=file.open('init.lua','r'); if f then local t={} local l=f:read(); while l do t[#t+1]=l l=f:read() end f:close(); for i=#t-9,#t do if i>0 then print(t[i]) end end else print('open failed') end",
};

const DEFAULT_KEYS = ['ls', 'll', 'cat', 'free', 'reset', 'ifconfig', 'head', 'tail'];

// ═══════════════════════════════════════════════════════════════════════════
// R1 — terminal mode option exists and persists in port settings
// ═══════════════════════════════════════════════════════════════════════════

test('R1 portSettings type union includes lua', () => {
    assert.match(
        srcPortSettings,
        /terminalMode:\s*'uart'\s*\|\s*'micropython'\s*\|\s*'lua'/,
        'src/portSettings.ts terminalMode union must be uart | micropython | lua'
    );
});

test('R1 DEFAULT_SETTINGS.terminalMode still defaults to uart', () => {
    assert.equal(DEFAULT_SETTINGS.terminalMode, 'uart');
});

test('R1 panel dropdown offers Lua (NodeMCU) option', () => {
    assert.ok(
        srcPanel.includes('<option value="lua">Lua (NodeMCU)</option>'),
        'src/portSettingsPanel.ts must contain <option value="lua">Lua (NodeMCU)</option>'
    );
});

test('R1 mode persists via globalState and updates the live terminal', () => {
    assert.ok(
        srcExtension.includes('globalState.update(portKey(key)'),
        'extension.ts must persist settings (including terminalMode) via context.globalState'
    );
    assert.ok(
        srcExtension.includes('pty.terminalMode = newSettings.terminalMode'),
        'extension.ts must apply the new terminalMode to the live pty on save'
    );
});

test('R1 package.json defines usb-local.luaShortcuts (object<string,string>)', () => {
    const prop = pkg.contributes?.configuration?.properties?.['usb-local.luaShortcuts'];
    assert.ok(prop, 'package.json must define usb-local.luaShortcuts');
    assert.equal(prop.type, 'object');
    assert.deepEqual(prop.additionalProperties, { type: 'string' });
});

test('R1/R3 package.json luaShortcuts defaults === module DEFAULT_LUA_SHORTCUTS', () => {
    const prop = pkg.contributes.configuration.properties['usb-local.luaShortcuts'];
    assert.deepEqual(prop.default, DEFAULT_LUA_SHORTCUTS,
        'package.json defaults must stay in sync with dist/luaShortcuts DEFAULT_LUA_SHORTCUTS');
});

// ═══════════════════════════════════════════════════════════════════════════
// R2/R3 — shortcut expansion
// ═══════════════════════════════════════════════════════════════════════════

test('R3 defaults table matches design §3 exactly (all 8 keys)', () => {
    assert.deepEqual(Object.keys(DEFAULT_LUA_SHORTCUTS).sort(), [...DEFAULT_KEYS].sort());
    assert.deepEqual(DEFAULT_LUA_SHORTCUTS, DESIGN_TEMPLATES);
});

test('R2/R3 every default expands with NO argument ($1 → empty, all occurrences)', () => {
    for (const key of DEFAULT_KEYS) {
        assert.equal(
            expandLuaShortcut(key, DEFAULT_LUA_SHORTCUTS),
            EXPECTED_NOARG[key],
            `expansion of "${key}" (no arg)`
        );
    }
});

test('R2/R3 every default expands with argument init.lua (bare $1, no added quoting)', () => {
    for (const key of DEFAULT_KEYS) {
        assert.equal(
            expandLuaShortcut(`${key} init.lua`, DEFAULT_LUA_SHORTCUTS),
            EXPECTED_WITHARG[key],
            `expansion of "${key} init.lua"`
        );
    }
});

test('R2/R3 multi-$1 templates (ls/ll) expand ALL occurrences', () => {
    for (const key of ['ls', 'll']) {
        const out = expandLuaShortcut(`${key} init.lua`, DEFAULT_LUA_SHORTCUTS);
        assert.equal(countOccurrences(out, 'init.lua'), 3,
            `"${key}" template has three $1 slots — all must expand`);
        assert.ok(!out.includes('$1'), `"${key}" expansion must not leave a $1 behind`);
        const noArg = expandLuaShortcut(key, DEFAULT_LUA_SHORTCUTS);
        assert.ok(!noArg.includes('$1'), `"${key}" no-arg expansion must not leave a $1 behind`);
    }
    // Templates without $1 are emitted verbatim regardless of arguments.
    for (const key of ['free', 'reset', 'ifconfig']) {
        assert.equal(expandLuaShortcut(key, DEFAULT_LUA_SHORTCUTS), DESIGN_TEMPLATES[key]);
        assert.equal(expandLuaShortcut(`${key} whatever`, DEFAULT_LUA_SHORTCUTS), DESIGN_TEMPLATES[key]);
    }
});

test('R2/R3 multi-word arguments join into $1 (bare, spaces kept)', () => {
    assert.equal(
        expandLuaShortcut('cat my file.txt', DEFAULT_LUA_SHORTCUTS),
        "local f=file.open('my file.txt','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end"
    );
    assert.equal(
        expandLuaShortcut('ls a b', DEFAULT_LUA_SHORTCUTS),
        "for k,v in pairs(file.list()) do if 'a b'=='' or k:sub(1,#'a b')=='a b' then print(k) end end"
    );
});

test('R2/R3 unknown commands and empty lines pass through verbatim', () => {
    assert.equal(expandLuaShortcut('foobar', DEFAULT_LUA_SHORTCUTS), 'foobar');
    assert.equal(expandLuaShortcut('nosuchcmd x y', DEFAULT_LUA_SHORTCUTS), 'nosuchcmd x y');
    assert.equal(expandLuaShortcut('', DEFAULT_LUA_SHORTCUTS), '');
});

test('R2/R3 built-ins alias/format/less/edit are detected, not expanded', () => {
    assert.deepEqual([...LUA_BUILTINS], ['alias', 'format', 'less', 'edit']);
    for (const b of ['alias', 'format', 'less', 'edit']) {
        assert.equal(isLuaBuiltin(b), true, `"${b}" must be a built-in`);
        assert.equal(expandLuaShortcut(b, DEFAULT_LUA_SHORTCUTS), b,
            `"${b}" alone must pass through unexpanded`);
    }
    assert.equal(expandLuaShortcut('less init.lua', DEFAULT_LUA_SHORTCUTS), 'less init.lua',
        'a line led by a built-in must pass through unexpanded');
    assert.equal(expandLuaShortcut('edit init.lua', DEFAULT_LUA_SHORTCUTS), 'edit init.lua',
        'a line led by a built-in must pass through unexpanded');
    assert.equal(isLuaBuiltin('ls'), false);
    assert.equal(isLuaBuiltin('formatx'), false);
    // Built-in detection wins even if a user shortcut shadows the name.
    assert.equal(expandLuaShortcut('alias', { alias: 'SHOULD_NOT_RUN' }), 'alias');
});

test('R2/R3 user-override merge semantics honoured by the expander', () => {
    const merged = { ...DEFAULT_LUA_SHORTCUTS, ls: 'print("$1")' };
    assert.equal(expandLuaShortcut('ls x', merged), 'print("x")');
    // Untouched keys still expand from the defaults.
    assert.equal(expandLuaShortcut('reset', merged), 'node.restart()');
});

// ═══════════════════════════════════════════════════════════════════════════
// R4 — hex chunk codec + short-line commands (no bootstrap)
// ═══════════════════════════════════════════════════════════════════════════

test('R4 chunk constants: 160 hex chars/chunk (even), 512 raw bytes/read', () => {
    assert.equal(LUA_CHUNK_HEX_SIZE, 160);
    assert.equal(LUA_CHUNK_HEX_SIZE % 2, 0, 'chunk size must be even (independently decodable)');
    assert.equal(LUA_READ_CHUNK_BYTES, 512);
});

test('R4 chunkHex: empty buffer yields no chunks', () => {
    assert.deepEqual(chunkHex(Buffer.alloc(0), LUA_CHUNK_HEX_SIZE), []);
});

test('R4 chunkHex: all 256 byte values round-trip (incl. 0x00/0x0a/0x0d)', () => {
    const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const nasty = Buffer.from([0x00, 0x0a, 0x0d, 0x00, 0xff, 0x0a, 0x00]);
    for (const buf of [all, nasty]) {
        const chunks = chunkHex(buf, LUA_CHUNK_HEX_SIZE);
        assert.ok(chunks.length >= 1);
        const back = Buffer.concat(chunks.map(c => Buffer.from(c, 'hex')));
        assert.ok(back.equals(buf), `round-trip failed for buffer of ${buf.length} bytes`);
    }
});

test('R4 chunkHex: multi-chunk split, each chunk independently decodable', () => {
    const big = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37 + 11) % 256));
    const hex = big.toString('hex');
    const chunks = chunkHex(big, LUA_CHUNK_HEX_SIZE);
    assert.equal(chunks.length, Math.ceil(hex.length / LUA_CHUNK_HEX_SIZE));
    assert.ok(chunks.length > 1, '1000 bytes must produce multiple chunks');
    chunks.forEach((c, i) => {
        const expectedLen = i === chunks.length - 1
            ? hex.length - LUA_CHUNK_HEX_SIZE * (chunks.length - 1)
            : LUA_CHUNK_HEX_SIZE;
        assert.equal(c.length, expectedLen, `chunk ${i} length`);
        assert.equal(c.length % 2, 0, `chunk ${i} must be even`);
        assert.match(c, /^[0-9a-f]+$/, `chunk ${i} must be hex`);
    });
    const back = Buffer.concat(chunks.map(c => Buffer.from(c, 'hex')));
    assert.ok(back.equals(big), 'multi-chunk round-trip failed');
});

test('R4 truncation safety: every protocol line stays under 200 chars (§4)', () => {
    // 2018-era NodeMCU builds truncate long REPL input lines — a ~1400-char
    // bootstrap line failed on real hardware. No line may approach that.
    const p = '/some/reasonably/long/path/config.lua'; // 37 chars
    const lines = [
        ...buildChunkCommands(p, 'a', 'f'.repeat(LUA_CHUNK_HEX_SIZE)),
        buildReadSetupCommand(p),
        buildReadCommand(),
        buildReadCloseCommand(),
        `f=file.open('${p}','w')`,
        `f:close() print('__ACK__')`,
    ];
    for (const l of lines) {
        assert.ok(l.length <= 200, `line too long (${l.length} chars): ${l}`);
    }
});

test('R4 per-chunk upload commands match design §4.1 (short lines, w/a + __ACK__)', () => {
    assert.deepEqual(buildChunkCommands('/init.lua', 'w', 'QUJD'), [
        "h='QUJD'",
        "f=file.open('/init.lua','w')",
        "for i=1,#h,2 do f:write(string.char(tonumber(h:sub(i,i+1),16))) end",
        "f:close() print('__ACK__')",
    ]);
    assert.equal(buildChunkCommands('/init.lua', 'a', 'QUJD')[1], "f=file.open('/init.lua','a')");
    // The write loop must decode ONE byte per iteration — the two-byte form
    // sub(i,i+1),sub(i+1,i+2) overlaps and corrupts every second byte.
    assert.ok(buildChunkCommands('/init.lua', 'w', 'QUJD')[2].includes('sub(i,i+1),16))) end'),
        'write loop must not use an overlapping second sub()');
});

test('R4/R5 read setup/loop/close commands match design §5', () => {
    assert.equal(
        buildReadSetupCommand('/init.lua'),
        "__f=file.open('/init.lua','r'); if not __f then print('__ERR__') else print('__RDY__') end"
    );
    assert.equal(
        buildReadCommand(),
        "if __f then s=__f:read(512); if s and #s>0 then h=''; for i=1,#s do h=h..string.format('%02x',s:byte(i)) end; print('__HEX__'..h) else print('__EOF__') end else print('__ERR__') end"
    );
    assert.equal(buildReadCloseCommand(), "if __f then __f:close() __f=nil end");
    assert.equal(
        buildSizeProbeCommand('/init.lua'),
        "print(file.open('/init.lua','r'):seek('end'))"
    );
});

// ═══════════════════════════════════════════════════════════════════════════
// R5 — response-parser state machine on canned streams
// ═══════════════════════════════════════════════════════════════════════════

const READ_CMD_ECHO =
    "if __f then s=__f:read(512); if s and #s>0 then h=''; for i=1,#s do " +
    "h=h..string.format('%02x',s:byte(i)) end; print('__HEX__'..h) else print('__EOF__') end else print('__ERR__') end\r\n";

// 'line1\n' → 6c696e65310a, 'line2\n' → 6c696e65320a
const STREAM_OK = READ_CMD_ECHO + '__HEX__6c696e65310a\r\n__HEX__6c696e65320a\r\n__EOF__\r\n';

test('R5 parser decodes a canned multi-chunk stream and rejects the echoed command line', () => {
    const p = new LuaReadParser();
    const fin = p.feed(STREAM_OK);
    assert.equal(fin, true, 'feed() must report completion');
    assert.equal(p.done, true);
    assert.equal(p.failed, false);
    assert.equal(p.bytes, 12, 'decoded byte count (6 + 6)');
    assert.equal(p.content(), 'line1\nline2\n');
});

test('R5 parser buffers partial lines across feeds (incl. mid-marker splits)', () => {
    // Split at awkward offsets — no line may be processed before its '\n'.
    const p1 = new LuaReadParser();
    for (let i = 0; i < STREAM_OK.length; i += 5) { p1.feed(STREAM_OK.slice(i, i + 5)); }
    assert.equal(p1.done, true);
    assert.equal(p1.content(), 'line1\nline2\n');

    // Mid-marker: "__HE" alone must not decode anything.
    const p2 = new LuaReadParser();
    p2.feed('__HE');
    assert.equal(p2.done, false);
    assert.equal(p2.bytes, 0);
    p2.feed('X__6c696e65310a\r\n');
    assert.equal(p2.bytes, 6, 'line completed only after its newline arrived');
    assert.equal(p2.done, false);

    // Everything except the final __EOF__ line → still not done.
    const p3 = new LuaReadParser();
    p3.feed(STREAM_OK.slice(0, STREAM_OK.length - '__EOF__\r\n'.length));
    assert.equal(p3.done, false);
    assert.equal(p3.bytes, 12);
    p3.feed('__EOF__\r\n');
    assert.equal(p3.done, true);
});

test('R5 parser rejects on __ERR__ (open failed)', () => {
    const p = new LuaReadParser();
    const fin = p.feed(READ_CMD_ECHO + '__ERR__\r\n');
    assert.equal(fin, true);
    assert.equal(p.failed, true);
    assert.equal(p.done, false);
    assert.equal(p.bytes, 0);
    assert.equal(p.content(), '');
});

test('R5 parser: empty __HEX__ payload then __EOF__ yields empty content', () => {
    const p = new LuaReadParser();
    p.feed('__HEX__\r\n__EOF__\r\n');
    assert.equal(p.done, true);
    assert.equal(p.failed, false);
    assert.equal(p.bytes, 0);
    assert.equal(p.content(), '');
});

test('R5 parser ignores non-marker noise lines', () => {
    const p = new LuaReadParser();
    p.feed('hello world\r\n> __HEX__not-a-marker-at-start\r\n');
    assert.equal(p.done, false);
    assert.equal(p.failed, false);
    assert.equal(p.bytes, 0);
    assert.equal(p.markerCount, 0, 'echo/noise lines must not count as markers');
});

test('R5 parser markerCount increments per marker line (uploader wait delta)', () => {
    // The uploader waits on the markerCount delta: a __HEX__ chunk (no done)
    // must still resolve the wait — waiting for done after every chunk was
    // the v1.0.17 read-timeout bug.
    const p = new LuaReadParser();
    p.feed('__HEX__6c696e65310a\r\n');
    assert.equal(p.markerCount, 1, 'one __HEX__ line = one marker');
    assert.equal(p.done, false, 'a chunk alone must NOT set done');
    p.feed('__HEX__6c696e65320a\r\n');
    assert.equal(p.markerCount, 2);
    p.feed('__EOF__\r\n');
    assert.equal(p.markerCount, 3);
    assert.equal(p.done, true);
    // Echo lines that merely mention markers must not count.
    const p2 = new LuaReadParser();
    p2.feed("print('__HEX__'..h)\r\n");
    assert.equal(p2.markerCount, 0);
});

test('R5 setup parser recognises __RDY__/__ERR__, ignores the echo', () => {
    const echo = "__f=file.open('/x.lua','r'); if not __f then print('__ERR__') else print('__RDY__') end\r\n";
    assert.equal(parseLuaSetup(echo + '__RDY__\r\n'), true);
    assert.equal(parseLuaSetup(echo + '__ERR__\r\n'), false);
    assert.equal(parseLuaSetup('stdin:1: some error\r\n'), null);
    assert.equal(parseLuaSetup(''), null);
});

test('R5 size-probe parser extracts the size, ignores echo and errors', () => {
    assert.equal(parseLuaProbe("print(file.open('/data.log','r'):seek('end'))\r\n1234\r\n"), 1234);
    assert.equal(parseLuaProbe("print(file.open('/nope','r'):seek('end'))\r\nstdin:1: attempt to index a nil value\r\n"), null);
    assert.equal(parseLuaProbe(''), null);
});

// ═══════════════════════════════════════════════════════════════════════════
// R7 — path-traversal guard, save→remotePath mapping, confirm decision
// ═══════════════════════════════════════════════════════════════════════════

const DEV_BASE = path.resolve('/ws/.lua-devices/esp32');

test('R7 traversal guard: escapes from .lua-devices/<device>/ are rejected', () => {
    assert.equal(resolveLuaLocalTarget(DEV_BASE, '../../etc/passwd'), null,
        '../../etc/passwd must be rejected');
    assert.equal(resolveLuaLocalTarget(DEV_BASE, '/../../../etc/passwd'), null,
        'absolute-looking traversal must be rejected');
    assert.equal(resolveLuaLocalTarget(DEV_BASE, 'a/../../etc/passwd'), null,
        'nested traversal must be rejected');
    assert.equal(resolveLuaLocalTarget(DEV_BASE, '/'), null, 'the device folder itself must be refused');
    assert.equal(resolveLuaLocalTarget(DEV_BASE, ''), null, 'empty remote path must be refused');
});

test('R7 legitimate remote paths resolve inside the device folder', () => {
    assert.equal(resolveLuaLocalTarget(DEV_BASE, '/init.lua'), path.join(DEV_BASE, 'init.lua'));
    assert.equal(resolveLuaLocalTarget(DEV_BASE, 'init.lua'), path.join(DEV_BASE, 'init.lua'));
    assert.equal(resolveLuaLocalTarget(DEV_BASE, '/sub/dir/app.lua'), path.join(DEV_BASE, 'sub/dir/app.lua'));
});

test('R7 save→remotePath mapping round-trips; outside files map to null', () => {
    const local = path.join(DEV_BASE, 'sub', 'app.lua');
    assert.equal(luaRemotePathForLocal(local, DEV_BASE), '/sub/app.lua');
    // Round-trip: local → remote → local.
    assert.equal(resolveLuaLocalTarget(DEV_BASE, luaRemotePathForLocal(local, DEV_BASE)), local);
    // A different device folder, or the folder itself, maps to null.
    assert.equal(luaRemotePathForLocal(path.join('/ws/.lua-devices/other', 'x.lua'), DEV_BASE), null);
    assert.equal(luaRemotePathForLocal(DEV_BASE, DEV_BASE), null);
});

test('R7 confirm decision: only the explicit Upload choice uploads', () => {
    assert.equal(luaSaveConfirmAction('Upload'), 'upload');
    assert.equal(luaSaveConfirmAction('Cancel'), 'dismiss');
    assert.equal(luaSaveConfirmAction(undefined), 'dismiss');
    assert.equal(luaSaveConfirmAction('Yes'), 'dismiss', 'only the exact Upload button uploads');
    assert.equal(luaSaveConfirmAction(''), 'dismiss');
});

test('R7 wiring: R7 commands registered, traversal guard enforced, save watcher present', () => {
    const cmdIds = (pkg.contributes.commands ?? []).map(c => c.command);
    assert.ok(cmdIds.includes('usb-local.downloadFileToWorkspace'), 'download command must be contributed');
    assert.ok(cmdIds.includes('usb-local.uploadEditedFiles'), 'upload-back command must be contributed');
    for (const id of ['usb-local.downloadFileToWorkspace', 'usb-local.uploadEditedFiles']) {
        assert.ok((pkg.activationEvents ?? []).includes(`onCommand:${id}`), `${id} must be an activation event`);
    }
    assert.ok(srcExtension.includes("registerCommand('usb-local.downloadFileToWorkspace'"));
    assert.ok(srcExtension.includes("registerCommand('usb-local.uploadEditedFiles'"));
    assert.ok(srcExtension.includes('.lua-devices'), 'downloads must land in .lua-devices/');
    assert.ok(srcExtension.includes('resolveLuaLocalTarget(deviceDir, remotePath)'),
        'download must resolve the local target through the traversal guard');
    assert.ok(srcExtension.includes('if (localTarget === null)'),
        'a rejected target must abort the download');
    assert.ok(srcExtension.includes("luaSaveConfirmAction(choice) !== 'upload'"),
        'upload-back must honour the confirm/cancel decision');
    assert.ok(srcExtension.includes('onDidSaveTextDocument'), 'save watcher must be registered');
});

// ═══════════════════════════════════════════════════════════════════════════
// R6 — no lua code paths leak into UART / MicroPython modes (static grep gate)
// ═══════════════════════════════════════════════════════════════════════════

const LUA_BRANCH = extractBraceRegion(srcUartTerminal, "if (this.terminalMode === 'lua') {");
const MPY_BRANCH = extractBraceRegion(srcUartTerminal, "if (this.terminalMode === 'micropython') {");

test('R6 expandLuaShortcut is invoked ONLY inside the lua-gated branch', () => {
    assert.ok(LUA_BRANCH, 'lua branch not found in uartTerminal.ts');
    assert.ok(MPY_BRANCH, 'micropython branch not found in uartTerminal.ts');
    assert.ok(LUA_BRANCH.length > 500 && MPY_BRANCH.length > 500, 'extracted branches look degenerate');

    const totalCalls = countOccurrences(srcUartTerminal, 'expandLuaShortcut(');
    assert.equal(totalCalls, 1, 'exactly one expandLuaShortcut call site in uartTerminal.ts');
    assert.equal(countOccurrences(LUA_BRANCH, 'expandLuaShortcut('), 1,
        'the call site must live inside the terminalMode === \'lua\' branch');
    assert.ok(!MPY_BRANCH.includes('expandLuaShortcut('),
        'micropython branch must never invoke expandLuaShortcut');
});

test('R6 lua Enter-dispatch order: confirm → built-ins → expansion (§2)', () => {
    const iConfirm = LUA_BRANCH.indexOf('pendingConfirm');
    const iAlias = LUA_BRANCH.indexOf("trimmed === 'alias'");
    const iFormat = LUA_BRANCH.indexOf("trimmed === 'format'");
    const iLess = LUA_BRANCH.indexOf("key === 'less'");
    const iEdit = LUA_BRANCH.indexOf("key === 'edit'");
    const iExpand = LUA_BRANCH.indexOf('expandLuaShortcut(');
    assert.ok(iConfirm > 0 && iAlias > iConfirm && iFormat > iAlias && iLess > iFormat && iEdit > iLess && iExpand > iEdit,
        'dispatch order must be (1) confirm, (2) built-ins, (3) expansion');
});

test('R6 micropython branch still uses micropythonShortcuts, knows nothing of lua', () => {
    assert.ok(MPY_BRANCH.includes('micropythonShortcuts'));
    assert.ok(!MPY_BRANCH.includes('luaShortcuts'));
    assert.ok(!MPY_BRANCH.includes('expandLuaShortcut'));
    assert.ok(!MPY_BRANCH.includes('LuaUploader'));
});

test('R6 uart branch (line-buffered) has no lua references', () => {
    const uartStart = srcUartTerminal.indexOf('// UART mode: line-buffered with local echo');
    const uartEnd = srcUartTerminal.indexOf('close(): void', uartStart);
    assert.ok(uartStart > 0 && uartEnd > uartStart, 'uart branch not found');
    const uartBranch = srcUartTerminal.slice(uartStart, uartEnd);
    assert.ok(!/lua/i.test(uartBranch), 'uart branch must not mention lua at all');
});

test('R6 prompts: colored > only in uart mode; lua line editor redraws the device \'> \' prompt', () => {
    assert.equal(
        countOccurrences(srcUartTerminal, "terminalMode === 'uart') { this.writePrompt();"), 2,
        'writePrompt() must be gated on terminalMode === \'uart\' in open() and on reconnect'
    );
    assert.ok(!srcUartTerminal.includes("terminalMode !== 'micropython'"),
        'prompt gating must be === \'uart\', not !== \'micropython\'');
    // The pass-through line editor redraws its whole line from column 0, so in
    // lua mode it must redraw NodeMCU's own '> ' prompt. Returning '' lets the
    // first keystroke / history recall overwrite — and erase — the device's '>'.
    assert.ok(srcUartTerminal.includes("if (this.terminalMode === 'lua') { return '> '; }"),
        'getPrompt() must return \'> \' in lua mode (line editor redraws the device prompt)');
});

test('R6 extension.ts upload commands are mode-aware with a uart guard', () => {
    assert.equal(
        countOccurrences(srcExtension, "mode !== 'micropython' && mode !== 'lua'"), 2,
        'both upload commands must keep the non-lua/non-micropython guard'
    );
    assert.equal(
        countOccurrences(srcExtension, "mode === 'lua' ? new LuaUploader(uart) : new MicroPythonUploader(uart)"), 2,
        'both upload commands must pick the uploader by mode'
    );
    assert.ok(srcExtension.includes("portTerminalMode(p) === 'lua'"),
        'lua-port detection must exist for R7 commands');
});

test('R6 package.json micropython config surface untouched', () => {
    const mpy = pkg.contributes.configuration.properties['usb-local.micropythonShortcuts'];
    assert.ok(mpy, 'usb-local.micropythonShortcuts must still exist');
    assert.deepEqual(Object.keys(mpy.default).sort(),
        ['df', 'free', 'head', 'ifconfig', 'll', 'ls', 'pwd', 'reset', 'tail']);
});

// ═══════════════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════════════

console.log('');
if (failed > 0) {
    console.log(`RESULT: FAIL — ${passed} passed, ${failed} failed`);
    for (const f of failures) { console.log(`  failed: ${f}`); }
    process.exit(1);
}
console.log(`RESULT: PASS — ${passed} passed, 0 failed`);
process.exit(0);