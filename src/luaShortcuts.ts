/**
 * Pure Lua (NodeMCU) shortcut helpers — design docs/lua-design.md §3.
 *
 * NO `vscode` import: the tester imports the compiled module
 * (dist/luaShortcuts.js) under plain node.
 */

/** Commands handled locally before shortcut expansion (design §3). */
export const LUA_BUILTINS = ['alias', 'format', 'less', 'edit'] as const;

export type LuaBuiltin = typeof LUA_BUILTINS[number];

/** Default `usb-local.luaShortcuts` table (design §3).
 *  `$1` is replaced with the bare first argument (empty when absent); the
 *  templates provide their own quoting. Must stay in sync with the
 *  package.json default for `usb-local.luaShortcuts`. */
export const DEFAULT_LUA_SHORTCUTS: Record<string, string> = {
    ls: "for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k) end end",
    ll: "for k,v in pairs(file.list()) do if '$1'=='' or k:sub(1,#'$1')=='$1' then print(k,v) end end",
    cat: "local f=file.open('$1','r'); if f then local l=f:read(); while l do print(l) l=f:read() end f:close() else print('open failed') end",
    free: "collectgarbage(); print(node.mem and node.mem.free() or collectgarbage('count'))",
    reset: "node.restart()",
    ifconfig: "print('STA: '..(wifi.sta.getip() or 'down')); print('AP: '..(wifi.ap.getip() or 'down'))",
    head: "local f=file.open('$1','r'); if f then local n=0 local l=f:read(); while l and n<10 do n=n+1 print(l) l=f:read() end f:close() else print('open failed') end",
    tail: "local f=file.open('$1','r'); if f then local t={} local l=f:read(); while l do t[#t+1]=l l=f:read() end f:close(); for i=#t-9,#t do if i>0 then print(t[i]) end end else print('open failed') end",
};

/** True for the locally-handled built-ins `alias`, `format`, `less`. */
export function isLuaBuiltin(command: string): boolean {
    return (LUA_BUILTINS as readonly string[]).includes(command);
}

/**
 * Expand a trimmed input line against the shortcut table (design §3).
 *
 * Merge semantics match micropython mode: user values override defaults.
 * `$1` substitution (fixed design §3): replace EVERY occurrence of `$1`
 * with the BARE first argument, empty string when absent
 * (`tpl.split('$1').join(arg1 ?? '')`) — the templates provide their own
 * quoting, so no quoting is added by the expander. (This differs from
 * micropython mode, whose templates leave `$1` unquoted and appear exactly
 * once.) Built-ins (and lines led by a built-in, e.g. `less <file>`) are
 * detected and passed through unchanged — they are handled by the terminal
 * before expansion. Unknown commands pass through verbatim.
 */
export function expandLuaShortcut(
    trimmed: string,
    shortcuts: Record<string, string>
): string {
    if (trimmed === '') { return trimmed; }
    const parts = trimmed.split(/\s+/);
    if (isLuaBuiltin(parts[0])) { return trimmed; }
    const arg1 = parts.slice(1).join(' ');
    const tpl = shortcuts[trimmed] ?? shortcuts[parts[0]];
    if (tpl === undefined) { return trimmed; }
    return tpl.split('$1').join(arg1 ?? '');
}