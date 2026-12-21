import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { PortProvider, PortItem } from './portProvider';
import { UartManager } from './uartManager';
import { UartTerminal } from './uartTerminal';
import { PortSettings, DEFAULT_SETTINGS } from './portSettings';
import { PortSettingsPanel } from './portSettingsPanel';
import { MicroPythonUploader } from './micropythonUploader';
import { LuaUploader } from './luaUploader';
import { resolveLuaLocalTarget, luaRemotePathForLocal, luaSaveConfirmAction } from './luaTransfer';

export let log: vscode.OutputChannel;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    log = vscode.window.createOutputChannel('Serial Terminal');
    context.subscriptions.push(log);
    const version = context.extension.packageJSON.version as string;
    log.appendLine(`[Serial Terminal] v${version} activating`);

    const uart = new UartManager();
    const provider = new PortProvider();

    provider.isConnected = (p) => uart.isConnected(p);
    provider.getBaudRate = (p) => uart.getBaudRate(p);
    provider.getAlias    = (key) => getSettings(key).alias ?? '';

    const treeView = vscode.window.createTreeView('usbLocalPorts', {
        treeDataProvider: provider,
        showCollapseAll: false
    });

    // Per-port terminal state
    const terminals = new Map<string, vscode.Terminal>();
    const ptys      = new Map<string, UartTerminal>();
    const portSettings = new Map<string, PortSettings>(); // in-memory cache

    function portKey(key: string): string {
        return `portSettings:${key}`;
    }

    function getSettings(key: string): PortSettings {
        if (portSettings.has(key)) { return portSettings.get(key)!; }
        const saved = context.globalState.get<PortSettings>(portKey(key));
        const s = saved ?? DEFAULT_SETTINGS;
        portSettings.set(key, s);
        return s;
    }

    async function saveSettings(key: string, settings: PortSettings): Promise<void> {
        portSettings.set(key, settings);
        await context.globalState.update(portKey(key), settings);
    }

    // ── Lua (NodeMCU) R7: download-to-workspace / edit / upload-back ───────

    /** R7 (§6b.4): downloaded files tracked in memory — localPath →
     *  remotePath + portPath — so the save watcher knows the destination. */
    const luaDownloads = new Map<string, { remotePath: string; portPath: string }>();

    /** True while an upload-back is in flight (prevents interleaved writes). */
    let luaUploadBackBusy = false;

    /** Status-bar message shown while a save confirmation is pending (§6b.3). */
    const luaStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    context.subscriptions.push(luaStatusBar);

    /** Terminal mode of a connected port ('uart' when unset). */
    function portTerminalMode(portPath: string): string {
        return getSettings(provider.getSettingsKey(portPath)).terminalMode ?? 'uart';
    }

    /** Connected ports whose terminal mode is 'lua'. */
    function connectedLuaPorts(): string[] {
        return uart.connectedPorts().filter(p => portTerminalMode(p) === 'lua');
    }

    /** Device folder name under .lua-devices (§6b.1): port alias if set,
     *  else the port path sanitized (non-alphanumeric → '_'). */
    function deviceFolderName(portPath: string, alias?: string): string {
        const name = alias && alias.trim() ? alias.trim() : portPath;
        return name.replace(/[^A-Za-z0-9._-]/g, '_');
    }

    function workspaceRoot(): string | undefined {
        return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }

    /** The `.lua-devices/<device>/` folder a saved file belongs to, if any. */
    function findLuaDeviceDir(fsPath: string): { deviceDir: string; deviceName: string } | undefined {
        const root = workspaceRoot();
        if (!root) { return undefined; }
        const luaRoot = path.join(root, '.lua-devices');
        const resolved = path.resolve(fsPath);
        if (resolved === luaRoot || !resolved.startsWith(luaRoot + path.sep)) { return undefined; }
        const deviceName = path.relative(luaRoot, resolved).split(path.sep)[0];
        if (!deviceName) { return undefined; }
        return { deviceDir: path.join(luaRoot, deviceName), deviceName };
    }

    /**
     * R7 (§6b.3): a file inside `.lua-devices/` was saved — offer to upload
     * it back to the device. Tracked files know their remote path + port;
     * unknown files map to the matching connected lua port's root-relative
     * path (§6b.4). Errors are logged and shown once; the local file is
     * never deleted on failure (§6b.5).
     */
    async function handleLuaSave(fsPath: string): Promise<void> {
        const found = findLuaDeviceDir(fsPath);
        if (!found) { return; }
        if (luaUploadBackBusy) {
            log.appendLine(`[Lua] Save of ${fsPath} ignored — an upload-back is already in progress`);
            return;
        }

        // Resolve remote path + destination port.
        let remotePath: string | undefined;
        let portPath: string | undefined;
        const tracked = luaDownloads.get(path.resolve(fsPath));
        if (tracked) {
            remotePath = tracked.remotePath;
            portPath = tracked.portPath;
        } else {
            remotePath = luaRemotePathForLocal(fsPath, found.deviceDir) ?? undefined;
            if (remotePath) {
                const luaPorts = connectedLuaPorts();
                const matching = luaPorts.filter(p =>
                    deviceFolderName(p, getSettings(provider.getSettingsKey(p)).alias) === found.deviceName);
                if (matching.length === 1) { portPath = matching[0]; }
                else if (luaPorts.length === 1) { portPath = luaPorts[0]; }
            }
        }
        if (!remotePath || !portPath) { return; }
        const upRemotePath: string = remotePath;
        const upPortPath: string = portPath;

        const fileName = path.basename(fsPath);
        const portLabel = getSettings(provider.getSettingsKey(upPortPath)).alias?.trim() || upPortPath;
        luaStatusBar.text = `$(cloud-upload) Lua: ${fileName} saved`;
        luaStatusBar.show();
        const choice = await vscode.window.showInformationMessage(
            `Upload ${fileName} back to ${portLabel}?`, 'Upload');
        if (luaSaveConfirmAction(choice) !== 'upload') {
            luaStatusBar.hide();
            return;
        }

        const pty = ptys.get(upPortPath);
        pty?.pause();
        luaUploadBackBusy = true;
        try {
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Uploading ${fileName} to ${portLabel}`,
                    cancellable: true,
                },
                async (progress, token) => {
                    const uploader = new LuaUploader(uart);
                    await uploader.uploadFile(upPortPath, fsPath, upRemotePath, progress, token);
                }
            );
            vscode.window.showInformationMessage(`Uploaded ${fileName} → ${upRemotePath} on ${portLabel}`);
            log.appendLine(`[Lua] Upload-back complete: ${fsPath} → ${upRemotePath}`);
        } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            vscode.window.showErrorMessage(`Upload back failed: ${msg}`);
            log.appendLine(`[Lua] Upload-back error: ${msg}`);
        } finally {
            pty?.resume();
            luaUploadBackBusy = false;
            luaStatusBar.hide();
        }
    }

    async function refreshAll(): Promise<void> {
        await provider.refresh();
    }

    function openPortTerminal(item: PortItem): void {
        const existing = terminals.get(item.portPath);
        if (existing && !existing.exitStatus) {
            existing.show();
            return;
        }

        const settings = getSettings(item.settingsKey);
        const alias = settings.alias?.trim() || '';
        const terminalName = alias || item.portPath;
        const label = alias
            ? `${alias} (${item.portPath}) · ${uart.getBaudRate(item.portPath)} baud`
            : `${item.portPath} · ${uart.getBaudRate(item.portPath)} baud`;
        const pty = new UartTerminal(uart, item.portPath, label);
        pty.lineEnding = settings.lineEnding;
        pty.terminalMode = settings.terminalMode ?? 'uart';
        ptys.set(item.portPath, pty);

        const terminal = vscode.window.createTerminal({ name: terminalName, pty });
        terminals.set(item.portPath, terminal);
        terminal.show();

        context.subscriptions.push(
            vscode.window.onDidCloseTerminal(async t => {
                if (t === terminal) {
                    terminals.delete(item.portPath);
                    ptys.delete(item.portPath);
                    await uart.disconnect(item.portPath);
                }
            })
        );
    }

    // Refresh tree when any port connects or disconnects
    uart.onConnectionChanged(() => provider.fire(), undefined, context.subscriptions);

    context.subscriptions.push(
        vscode.commands.registerCommand('usb-local.refresh', () => refreshAll()),

        vscode.commands.registerCommand('usb-local.connectPort', async (item?: PortItem) => {
            if (!item) { return; }
            const settings = getSettings(item.settingsKey);
            try {
                await uart.connect(item.portPath, settings);
            } catch (e) {
                vscode.window.showErrorMessage(`Serial Terminal: Failed to connect to ${item.portPath}: ${e}`);
                return;
            }
            const existing = terminals.get(item.portPath);
            if (existing && !existing.exitStatus) {
                existing.show();
            } else {
                openPortTerminal(item);
            }
        }),

        vscode.commands.registerCommand('usb-local.disconnectPort', async (item?: PortItem) => {
            if (!item) { return; }
            await uart.disconnect(item.portPath);
        }),

        vscode.commands.registerCommand('usb-local.openPortTerminal', (item?: PortItem) => {
            if (!item) { return; }
            openPortTerminal(item);
        }),

        vscode.commands.registerCommand('usb-local.configurePort', (item?: PortItem) => {
            if (!item) { return; }
            const current = getSettings(item.settingsKey);
            PortSettingsPanel.show(item.portPath, item.portPath, current, async (newSettings) => {
                await saveSettings(item.settingsKey, newSettings);
                provider.fire();
                // Update line ending in the live terminal immediately
                const pty = ptys.get(item.portPath);
                if (pty) {
                    pty.lineEnding = newSettings.lineEnding;
                    pty.terminalMode = newSettings.terminalMode ?? 'uart';
                }
                // If connected, reconnect with the new hardware settings
                if (uart.isConnected(item.portPath)) {
                    await uart.disconnect(item.portPath);
                    await uart.connect(item.portPath, newSettings);
                }
            });
        }),

        vscode.commands.registerCommand('usb-local.uploadFileMpy', async (arg?: vscode.Uri | PortItem) => {
            // Invoked from port tree item: arg is PortItem — ask for a local file.
            // Invoked from explorer/editor: arg is a file Uri (or undefined) — ask for a port.
            let portPath: string | undefined;
            let uri: vscode.Uri | undefined;

            if (arg instanceof PortItem) {
                portPath = arg.portPath;
                const picked = await vscode.window.showOpenDialog({
                    canSelectMany: false,
                    openLabel: 'Upload',
                    filters: { 'Python files': ['py'], 'All files': ['*'] },
                });
                if (!picked || picked.length === 0) { return; }
                uri = picked[0];
            } else {
                uri = arg ?? vscode.window.activeTextEditor?.document.uri;
                if (!uri || uri.scheme !== 'file') {
                    vscode.window.showErrorMessage('Serial Terminal: Select a file to upload.');
                    return;
                }

                const connected = uart.connectedPorts();
                if (connected.length === 0) {
                    vscode.window.showErrorMessage(
                        'Serial Terminal: No connected port. Connect to a MicroPython or Lua (NodeMCU) device first.'
                    );
                    return;
                }

                const picked = await vscode.window.showQuickPick(
                    connected.map(p => {
                        const a = getSettings(provider.getSettingsKey(p)).alias?.trim();
                        return { label: a || p, description: a ? p : undefined, portPath: p };
                    }),
                    { placeHolder: 'Select the serial port to upload to' }
                );
                if (!picked) { return; }
                portPath = picked.portPath;
            }

            const defaultName = path.basename(uri.fsPath);
            const remotePath = await vscode.window.showInputBox({
                prompt: 'Remote path on device',
                value: defaultName,
                placeHolder: 'e.g. main.py',
            });
            if (!remotePath) { return; }

            // Mode-aware upload (design §6): 'lua' → LuaUploader,
            // 'micropython' → MicroPythonUploader, otherwise guard.
            const mode = portTerminalMode(portPath);
            if (mode !== 'micropython' && mode !== 'lua') {
                vscode.window.showErrorMessage(
                    'Serial Terminal: This port is in UART mode. Connect to a MicroPython or Lua (NodeMCU) device first.'
                );
                return;
            }

            const pty = ptys.get(portPath);
            pty?.pause();

            const portLabel = getSettings(provider.getSettingsKey(portPath)).alias?.trim() || portPath;
            const uploader = mode === 'lua' ? new LuaUploader(uart) : new MicroPythonUploader(uart);
            const logTag = mode === 'lua' ? 'Lua' : 'MicroPython';
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Uploading to ${portLabel}`, cancellable: true },
                async (progress, token) => {
                    try {
                        await uploader.uploadFile(portPath, uri.fsPath, remotePath, progress, token);
                        vscode.window.showInformationMessage(
                            `Uploaded ${defaultName} → ${remotePath} on ${portLabel}`
                        );
                    } catch (e: unknown) {
                        const msg = e instanceof Error ? e.message : String(e);
                        vscode.window.showErrorMessage(`Upload failed: ${msg}`);
                        log.appendLine(`[${logTag}] Upload error: ${msg}`);
                    } finally {
                        pty?.resume();
                    }
                }
            );
        }),

        vscode.commands.registerCommand('usb-local.uploadFolderMpy', async (arg?: vscode.Uri) => {
            const uri = arg;
            if (!uri || uri.scheme !== 'file') {
                vscode.window.showErrorMessage('Serial Terminal: Select a folder to upload.');
                return;
            }

            const connected = uart.connectedPorts();
            if (connected.length === 0) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: No connected port. Connect to a MicroPython or Lua (NodeMCU) device first.'
                );
                return;
            }

            const pickedPort = connected.length === 1
                ? { portPath: connected[0] }
                : await vscode.window.showQuickPick(
                    connected.map(p => {
                        const a = getSettings(provider.getSettingsKey(p)).alias?.trim();
                        return { label: a || p, description: a ? p : undefined, portPath: p };
                    }),
                    { placeHolder: 'Select the serial port to upload to' }
                );
            if (!pickedPort) { return; }
            const portPath = pickedPort.portPath;

            const folderName = path.basename(uri.fsPath);
            const remoteBase = await vscode.window.showInputBox({
                prompt: 'Remote base path on device',
                value: '/' + folderName,
                placeHolder: 'e.g. /myapp',
            });
            if (!remoteBase) { return; }

            // Mode-aware upload (design §6): 'lua' → LuaUploader,
            // 'micropython' → MicroPythonUploader, otherwise guard.
            const mode = portTerminalMode(portPath);
            if (mode !== 'micropython' && mode !== 'lua') {
                vscode.window.showErrorMessage(
                    'Serial Terminal: This port is in UART mode. Connect to a MicroPython or Lua (NodeMCU) device first.'
                );
                return;
            }

            const pty = ptys.get(portPath);
            pty?.pause();

            const portLabel = getSettings(provider.getSettingsKey(portPath)).alias?.trim() || portPath;
            const uploader = mode === 'lua' ? new LuaUploader(uart) : new MicroPythonUploader(uart);
            const logTag = mode === 'lua' ? 'Lua' : 'MicroPython';
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Uploading folder to ${portLabel}`, cancellable: true },
                async (progress, token) => {
                    try {
                        await uploader.uploadFolder(portPath, uri.fsPath, remoteBase, progress, token);
                        vscode.window.showInformationMessage(
                            `Uploaded ${folderName} → ${remoteBase} on ${portLabel}`
                        );
                    } catch (e: unknown) {
                        const msg = e instanceof Error ? e.message : String(e);
                        vscode.window.showErrorMessage(`Folder upload failed: ${msg}`);
                        log.appendLine(`[${logTag}] Folder upload error: ${msg}`);
                    } finally {
                        pty?.resume();
                    }
                }
            );
        }),

        // ── R7 (§6b): download to workspace / edit / upload-back ───────────

        vscode.commands.registerCommand('usb-local.downloadFileToWorkspace', async () => {
            const connected = uart.connectedPorts();
            if (connected.length === 0) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: No connected port. Connect to a Lua (NodeMCU) device first.'
                );
                return;
            }
            const luaPorts = connectedLuaPorts();
            if (luaPorts.length === 0) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: No connected Lua (NodeMCU) port. Switch a port to Lua mode first.'
                );
                return;
            }
            const pickedPort = luaPorts.length === 1
                ? { portPath: luaPorts[0] }
                : await vscode.window.showQuickPick(
                    luaPorts.map(p => {
                        const a = getSettings(provider.getSettingsKey(p)).alias?.trim();
                        return { label: a || p, description: a ? p : undefined, portPath: p };
                    }),
                    { placeHolder: 'Select the Lua device to download from' }
                );
            if (!pickedPort) { return; }
            const portPath = pickedPort.portPath;

            const remotePath = await vscode.window.showInputBox({
                prompt: 'Remote file path on device',
                value: '/',
                placeHolder: 'e.g. /init.lua',
            });
            if (!remotePath) { return; }

            const root = workspaceRoot();
            if (!root) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: Open a folder first — downloads land in its .lua-devices folder.'
                );
                return;
            }
            const settings = getSettings(provider.getSettingsKey(portPath));
            const deviceDir = path.join(root, '.lua-devices', deviceFolderName(portPath, settings.alias));
            // Path-traversal guard (§6b.1): the resolved target must stay
            // inside the device folder.
            const localTarget = resolveLuaLocalTarget(deviceDir, remotePath);
            if (localTarget === null) {
                vscode.window.showErrorMessage(
                    `Serial Terminal: Remote path is not a file inside the device folder: ${remotePath}`
                );
                return;
            }

            const pty = ptys.get(portPath);
            pty?.pause();
            const portLabel = settings.alias?.trim() || portPath;
            try {
                const content = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: `Downloading ${remotePath} from ${portLabel}` },
                    async (progress) => {
                        const uploader = new LuaUploader(uart);
                        return uploader.readFile(portPath, remotePath, (read, total) => {
                            progress.report({ message: total > 0 ? `${read}/${total} bytes` : `${read} bytes` });
                        });
                    }
                );
                await fs.promises.mkdir(path.dirname(localTarget), { recursive: true });
                await fs.promises.writeFile(localTarget, content, 'utf-8');
                luaDownloads.set(path.resolve(localTarget), { remotePath, portPath });
                const doc = await vscode.workspace.openTextDocument(localTarget);
                await vscode.window.showTextDocument(doc);
                vscode.window.showInformationMessage(`Downloaded ${remotePath} → ${localTarget}`);
                log.appendLine(`[Lua] Downloaded ${remotePath} → ${localTarget}`);
            } catch (e: unknown) {
                const msg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage(`Download failed: ${msg}`);
                log.appendLine(`[Lua] Download error: ${msg}`);
            } finally {
                pty?.resume();
            }
        }),

        // Internal command used by the lua terminal's `edit <file>` built-in
        // (design §6b): download a specific remote file and open it in the
        // editor. Not exposed in the command palette.
        vscode.commands.registerCommand('usb-local.getLuaFile', async (portPath?: string, remotePath?: string) => {
            if (!portPath || !remotePath) { return; }
            if (!uart.isConnected(portPath)) {
                vscode.window.showErrorMessage(
                    `Serial Terminal: ${portPath} is not connected.`
                );
                return;
            }
            const root = workspaceRoot();
            if (!root) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: Open a folder first — downloads land in its .lua-devices folder.'
                );
                return;
            }
            const settings = getSettings(provider.getSettingsKey(portPath));
            const deviceDir = path.join(root, '.lua-devices', deviceFolderName(portPath, settings.alias));
            const localTarget = resolveLuaLocalTarget(deviceDir, remotePath);
            if (localTarget === null) {
                vscode.window.showErrorMessage(
                    `Serial Terminal: Remote path is not a file inside the device folder: ${remotePath}`
                );
                return;
            }
            const pty = ptys.get(portPath);
            pty?.pause();
            const portLabel = settings.alias?.trim() || portPath;
            try {
                const content = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: `Downloading ${remotePath} from ${portLabel}` },
                    async (progress) => {
                        const uploader = new LuaUploader(uart);
                        return uploader.readFile(portPath, remotePath, (read, total) => {
                            progress.report({ message: total > 0 ? `${read}/${total} bytes` : `${read} bytes` });
                        });
                    }
                );
                await fs.promises.mkdir(path.dirname(localTarget), { recursive: true });
                await fs.promises.writeFile(localTarget, content, 'utf-8');
                luaDownloads.set(path.resolve(localTarget), { remotePath, portPath });
                const doc = await vscode.workspace.openTextDocument(localTarget);
                await vscode.window.showTextDocument(doc);
                vscode.window.showInformationMessage(`Downloaded ${remotePath} → ${localTarget}`);
                log.appendLine(`[Lua] Downloaded ${remotePath} → ${localTarget}`);
            } catch (e: unknown) {
                const msg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage(`Download failed: ${msg}`);
                log.appendLine(`[Lua] Download error: ${msg}`);
            } finally {
                pty?.resume();
            }
        }),

        vscode.commands.registerCommand('usb-local.uploadEditedFiles', async () => {
            const root = workspaceRoot();
            if (!root) {
                vscode.window.showErrorMessage('Serial Terminal: Open a folder first.');
                return;
            }
            const luaRoot = path.join(root, '.lua-devices');
            let devices: string[] = [];
            try {
                const entries = await fs.promises.readdir(luaRoot, { withFileTypes: true });
                devices = entries.filter(e => e.isDirectory()).map(e => e.name);
            } catch {
                // No .lua-devices folder yet.
            }
            if (devices.length === 0) {
                vscode.window.showErrorMessage(
                    'Serial Terminal: No .lua-devices device folders in the workspace. Download a file first.'
                );
                return;
            }
            const pickedDevice = devices.length === 1
                ? devices[0]
                : await vscode.window.showQuickPick(devices, { placeHolder: 'Select the device folder to re-upload' });
            if (!pickedDevice) { return; }
            const deviceDir = path.join(luaRoot, pickedDevice);

            // Match a connected lua port by device folder name; fall back to
            // the only connected lua port.
            const luaPorts = connectedLuaPorts();
            let portPath: string | undefined = luaPorts.find(p =>
                deviceFolderName(p, getSettings(provider.getSettingsKey(p)).alias) === pickedDevice);
            if (!portPath && luaPorts.length === 1) { portPath = luaPorts[0]; }
            if (!portPath) {
                vscode.window.showErrorMessage(
                    `Serial Terminal: No connected Lua (NodeMCU) port matching '${pickedDevice}'.`
                );
                return;
            }

            const pty = ptys.get(portPath);
            pty?.pause();
            const portLabel = getSettings(provider.getSettingsKey(portPath)).alias?.trim() || portPath;
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Uploading ${pickedDevice} to ${portLabel}`, cancellable: true },
                async (progress, token) => {
                    try {
                        const uploader = new LuaUploader(uart);
                        await uploader.uploadFolder(portPath, deviceDir, '/', progress, token);
                        vscode.window.showInformationMessage(`Uploaded ${pickedDevice} → / on ${portLabel}`);
                        log.appendLine(`[Lua] Re-uploaded ${deviceDir} → / on ${portPath}`);
                    } catch (e: unknown) {
                        const msg = e instanceof Error ? e.message : String(e);
                        vscode.window.showErrorMessage(`Re-upload failed: ${msg}`);
                        log.appendLine(`[Lua] Re-upload error: ${msg}`);
                    } finally {
                        pty?.resume();
                    }
                }
            );
        }),

        // R7 (§6b.3): detect saves inside .lua-devices/ and offer re-upload.
        vscode.workspace.onDidSaveTextDocument(doc => {
            if (doc.uri.scheme !== 'file') { return; }
            handleLuaSave(doc.uri.fsPath).catch(e => {
                const msg = e instanceof Error ? e.message : String(e);
                log.appendLine(`[Lua] Save-handling error: ${msg}`);
            });
        }),

        treeView,
        uart
    );

    await refreshAll();
}

export function deactivate(): void {}
