# Lua (NodeMCU) support — design

Feature: add a Lua terminal mode for NodeMCU (ESP8266/ESP32) to the Serial
Terminal extension. Requirements R1–R7 (R1–R6 approved 2026-12-12, card
`lua-design`; R7 file download/edit/upload-back added same day).

## 1. Module layout

| File | Role | vscode-free? |
|---|---|---|
| `src/luaShortcuts.ts` | default shortcut table + `expandLuaShortcut(trimmed, shortcuts)` pure function; built-in detection (`alias`, `format`, `less`, `edit`) | **yes — no `vscode` import** (tester imports it under plain node) |
| `src/luaTransfer.ts` | pure host-side transfer helpers: base64 chunking (`chunkBase64(buf, size)` → string[]), device bootstrap snippet (`LUA_BOOTSTRAP` with `__b64d`/`__b64e` Lua functions), per-chunk Lua command builder, response-parsing | **yes** |
| `src/luaUploader.ts` | serial protocol driver: session bootstrap, per-file upload (ack-per-chunk), file read for pager; uses `UartManager` | no |
| `src/uartTerminal.ts` | extended: `terminalMode` gains `'lua'`; input-line editor (history, cursor, redraw) shared with micropython mode; lua branch dispatches built-ins then `expandLuaShortcut` | no |
| `src/portSettings.ts` | `terminalMode: 'uart' \| 'micropython' \| 'lua'` | no |
| `src/portSettingsPanel.ts` | new option `<option value="lua">Lua (NodeMCU)</option>` | no |
| `src/extension.ts` | upload/file commands become mode-aware: `'lua'` → `LuaUploader`, `'micropython'` → existing uploader | no |
| `package.json` | new setting `usb-local.luaShortcuts` (object, defaults below) | — |
| `test/lua.test.mjs` | tester suite; imports `dist/luaShortcuts.js` + `dist/luaTransfer.js`, bootstraps `npx tsc -p tsconfig.lua.json` itself if dist missing | — |

**Compilation note:** webpack (`npm run compile`) emits only the bundled
`dist/extension.js`; the vscode-free modules must also be emitted as real ES
modules for the tester. Add `tsconfig.lua.json` (rootDir `src`, outDir `dist`,
module `es2020`/moduleResolution `node`, include only `luaShortcuts.ts`,
`luaTransfer.ts`, `portSettings.ts`) and chain it: `"compile": "webpack && tsc -p tsconfig.lua.json"`.

## 2. Terminal mode (R1, R2)

- `PortSettings.terminalMode` gains `'lua'`; default stays `'uart'`. Panel dropdown
  adds the option; setting persists through the existing `portSettings` store.
- In `UartTerminal.handleInput`, mode `'lua'` reuses the micropython pass-through
  input-line editor (local buffer, arrows/history, cursor keys, redraw, control
  chars bypassed to device). Only two things differ:
  - **Prompt**: `getPrompt()` returns `''` in lua mode — NodeMCU prints its own
    prompt; we must not double it. The local `>` prompt (`writePrompt()` in
    `open()`/reconnect) must likewise be gated on `terminalMode === 'uart'`,
    not `!== 'micropython'`.
  - **Enter handling**: dispatch order is (1) pending confirm, (2) built-ins
    `alias` / `format` / `less` / `edit`, (3) `expandLuaShortcut(trimmed, shortcuts)`,
    (4) send trimmed line verbatim to the device.
- Output rendering, DEC-private stripping, CRLF/CR normalization, 150 ms partial
  flush, pager routing: unchanged, shared with existing modes.
- **R6 isolation**: all lua code paths are gated on `terminalMode === 'lua'`;
  uart and micropython behaviour is byte-identical to before (no refactor of
  existing branches beyond extracting the shared editor as a private method).

## 3. Shortcuts (R3)

Setting `usb-local.luaShortcuts` (object<string,string>, `additionalProperties:
string`, same merge semantics as `micropythonShortcuts`: defaults overridden by
user values). `$1` substitution: replace **every** occurrence of `$1` with the
**bare** first argument, empty string when absent
(`tpl.split('$1').join(arg1 ?? '')`) — the templates below provide their own
quoting, so no quoting is added by the expander. (This differs from micropython
mode, whose templates leave `$1` unquoted and appear exactly once.)

Defaults:

| Key | Lua body (with `$1` = argument, quoted if present) |
|---|---|
| `ls` | `for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k) end end` |
| `ll` | `for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k,v) end end` |
| `cat` | `local f=file.open('$1','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end` |
| `free` | `collectgarbage(); print(node.mem and node.mem.free() or collectgarbage('count'))` |
| `reset` | `node.restart()` |
| `ifconfig` | `print('STA: '..(wifi.sta.getip() or 'down')); print('AP: '..(wifi.ap.getip() or 'down'))` |
| `head` | `local f=file.open('$1','r'); if f then local n=0 local l=f:read(); while l and n<10 do n=n+1 print(l) l=f:read() end f:close() else print('open failed') end` |
| `tail` | `local f=file.open('$1','r'); if f then local t={} local l=f:read(); while l do t[#t+1]=l l=f:read() end f:close(); for i=#t-9,#t do if i>0 then print(t[i]) end end else print('open failed') end` |

Portability note (found on real hardware, 2018 frightanic build): NodeMCU file
handles have no `:lines()` method, some custom builds lack `node.mem`, and this
build's `file:read` rejects the `'*a'` format argument (`stdin:1: wrong arg
range`) while accepting line reads `f:read()` and numeric reads `f:read(n)`
(verified by probes). `cat`/`head`/`tail` therefore use line-read loops only;
`free` falls back to `collectgarbage('count')` (KB) when `node.mem` is absent.
The download path (§5) uses numeric `read(768)` — verified compatible.

`head`/`tail` take an optional `-N` count as `$1`'s first token in the MicroPython
style; v1 simplification: fixed 10 lines, `-N` parsing is out of scope (documented).

Built-ins (handled before shortcut expansion, like micropython mode):

- `alias` — list `luaShortcuts` entries locally (same rendering as micropython).
- `format` — red warning + `Are you sure? [y/N]: ` confirm; on `y/yes` send
  `file.format()` and let the device's reply render; anything else cancels.
  (ESP32 NodeMCU may not implement `file.format`; the device error message is
  shown as-is — no host-side capability probing in v1.)
- `less <file>` — download via §5 and open `MicroPythonPager` (renamed usage only;
  class is content-based and firmware-agnostic — reuse as-is).
- `edit <file>` — download via §5 to `.lua-devices/<device>/` and open the file
  in the VS Code editor (command `usb-local.getLuaFile`); the save watcher then
  offers upload-back (§6b.3). Added 2026-12-12 at the user's request.

## 4. File upload protocol (R4)

NodeMCU has no raw REPL. Protocol is **plain-REPL request/response with per-chunk
ack**, using **hex payloads and short lines only**:

> **Truncation constraint (found on real hardware, 2018 frightanic build):**
> long REPL input lines are truncated — a ~1400-char bootstrap line failed
> silently and broke every later response, while ~165-char lines worked. Every
> protocol line is therefore kept ≤ 200 chars, and no device-side helper
> functions are installed at all (no bootstrap).
>
> **Pacing constraint (same hardware, v1.0.18):** the device drops serial
> input when a burst overflows its RX buffer — upload failed even with short
> lines because the 4-line chunk burst (~330 bytes) went out in one write,
> while manually typed lines work (the typist paces the bytes). Every transfer
> write is therefore paced: 32-byte pieces with a 5 ms pause (≈6.4 KB/s, under
> the 11.5 KB/s the device consumes).

1. **Per chunk** (hex payload on its own line; the write command is path- and
   payload-length independent), sent as one burst, acked as a whole:
   - `h='<hex>'` — 160 hex chars = **80 raw bytes** per chunk (`chunkHex`),
     165 chars incl. quotes.
   - `f=file.open('<remote>','<w|a>')` — first chunk `"w"` (truncate), rest `"a"`.
   - `for i=1,#h,2 do f:write(string.char(tonumber(h:sub(i,i+1),16),tonumber(h:sub(i+1,i+2),16))) end`
   - `f:close() print('__ACK__')` — host waits for `__ACK__`.
2. **Empty file**: `f=file.open('<remote>','w')` + `f:close() print('__ACK__')`.
3. **Progress**: callback per chunk: raw bytes uploaded / total.
4. **Failure behaviour**: per-chunk ack timeout 5 s, retry up to 3× (re-open
   with `"a"` — a retried chunk may duplicate on partial write; accepted v1
   risk). `vscode.CancellationToken` checked between chunks → abort, log.
   Device-side Lua errors surface via normal output rendering.
5. **Folders**: recursive walk (same `collectFiles` approach as
   `MicroPythonUploader.uploadFolder`), remote path = base + relative path,
   uploaded sequentially with the same progress UI. NodeMCU's file system is
   flat — no directories are created.

## 5. File download / view (R5)

`LuaUploader.readFile(portPath, remotePath, progress)`:

1. **Setup (once per file)** — the handle is opened once and kept in global
   `__f` for the whole loop (re-opening per iteration would restart at byte 0
   and loop forever on files larger than one chunk):
   `__f=file.open('<path>','r'); if not __f then print('__ERR__') else print('__RDY__') end`
   Host waits for prompt silence, then `parseLuaSetup`: `__RDY__` → proceed,
   `__ERR__` → reject `open failed: <path>`.
2. **Loop**: `if __f then s=__f:read(512) if s and #s>0 then h='' for i=1,#s do h=h..string.format('%02x',s:byte(i)) end print('__HEX__'..h) else print('__EOF__') end end`
   (512 raw bytes → ≤ 1030-char response line). Host feeds `LuaReadParser`
   (markers only at line start, so command echoes are ignored), accumulates
   hex between `__HEX__` markers, decodes, reports progress; a 100 000-iteration
   guard aborts a misbehaving device.
3. **Close**: `if __f then __f:close() __f=nil end` (best effort, in `finally`).
4. Progress total: best-effort size probe `print(file.open(...,'r'):seek('end'))`
   before setup — on probe failure progress is indeterminate (bytes-read only).
5. `__ERR__` → reject with `Error('open failed: <path>')`; pager shows the error
   like micropython mode does.
6. Result feeds the existing `MicroPythonPager` unchanged.

## 6. Wiring in extension.ts

- Existing commands `Serial Terminal: Upload File…` / `Upload Folder…` /
  `Download File…` keep their ids. They read the connected port's
  `terminalMode`: `'lua'` → `LuaUploader`, `'micropython'` → existing
  `MicroPythonUploader`, otherwise the current "connect to a MicroPython device
  first" guard message stays (extended to mention Lua where relevant).

## 6b. File download / edit / upload-back (R7)

Full round-trip editing loop on a Lua device:

1. **Download to disk**: new command `Serial Terminal: Download File to Workspace…`
   — prompts for the remote path (InputBox, default `/`), fetches via
   `LuaUploader.readFile` (§5), writes it to
   `<workspace>/.lua-devices/<device>/` where `<device>` = port alias if set,
   else the port path sanitized (non-alphanumeric → `_`); remote path resolved
   against it (path-traversal guard: resolved target must stay inside that
   folder), then opens it with
   `vscode.window.showTextDocument`.
2. **Edit**: user edits the local file in the normal VS Code editor and saves.
3. **Upload back**: a `FileSystemWatcher`/`onDidSaveTextDocument` handler detects
   saves inside `.lua-devices/` and offers re-upload: status-bar message +
   confirmation (`ShowInformationMessage` "Upload <file> back to <device>?"),
   on confirm sends the file via `LuaUploader.uploadFile` (§4) with progress.
   A command `Serial Terminal: Upload Edited Files…` also exists for manual
   batch re-upload of everything under `.lua-devices/<device>/`.
4. Downloaded files are tracked in memory (map localPath → remotePath + portPath)
   so the watcher knows the destination; unknown files under `.lua-devices/`
   are offered upload to the currently connected lua port's root-relative path.
5. Failure behaviour: upload-back errors are logged and shown once via
   `showErrorMessage`; the local file is never deleted on failure.

## 7. Gates (fixed before work starts)

- **design**: `test -f docs/lua-design.md` (this file).
- **build**: `npx tsc --noEmit && npm run compile` — must pass with the new
  modules compiled into `dist/`.
- **test**: `node test/lua.test.mjs` — suite covers:
  - R1: `DEFAULT_SETTINGS.terminalMode` type union includes `'lua'` (via compiled
    portSettings defaults) and package.json panel option exists.
  - R2/R3: for every default key, `expandLuaShortcut` output equals the table in
    §3 with **every** `$1` replaced by the bare first argument (empty when
    absent; templates supply their own quoting — multi-`$1` templates like
    `ls`/`ll` must expand all occurrences); unknown command passes through;
    built-ins `alias`/`format`/`less`/`edit` are detected, not expanded.
  - R4: `chunkBase64` round-trips (binary incl. 0x00/0x0d/0x0a bytes, empty file,
    multi-chunk); bootstrap snippet defines both `__b64d` and `__b64e`.
  - R5: response-parser state machine (`__B64__`/`__EOF__`/`__ERR__`) decodes a
    canned stream correctly.
  - R7: local-target path resolution stays inside `.lua-devices/<device>/`
    (traversal like `../../etc/passwd` is rejected); save→remotePath mapping
    round-trips; the confirm/cancel decision function returns the right action
    for "upload" vs dismissal.
  - R6: suite asserts lua modules export nothing into uart/micropython paths
    (static: `expandLuaShortcut` never invoked for those modes — code review +
    grep gate inside the suite).
  The suite must fail against the pre-feature tree (it imports dist modules that
  do not exist yet).

## 8. Out of scope (v1)

- Non-NodeMCU Lua firmware (Lua RTOS, etc.).
- `head`/`tail` `-N` counts; `pwd`/`cd`/`df` (no NodeMCU equivalents).
- Resume/checksummed upload; duplicate-on-retry protection.
