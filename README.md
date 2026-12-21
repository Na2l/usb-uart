<p align="center">
  <a href="https://github.com/Na2l/usb-uart">
    <img src="resources/icons/icon.png" alt="Serial Terminal logo" width="120" />
  </a>
</p>

# Serial Terminal

A VS Code extension for communicating with USB/UART serial devices directly from the editor.

## Features

### Serial Port Explorer
A dedicated activity bar panel lists all available serial ports on your machine. Ports update on refresh and show their connection status and baud rate at a glance.

### Connect & Disconnect
Connect to any port with a single click. The port tree reflects the connection state in real time, toggling between **Connect** and **Disconnect** actions.

### Integrated Terminal
Open a full VS Code terminal session for any connected port. The terminal:
- Displays incoming data with color support
- Strips DEC private mode escape sequences (e.g. bracketed paste) that can corrupt output from embedded devices
- Normalizes line endings from the device for clean display

### Per-Port Configuration
Each port has independently saved settings, persisted across VS Code sessions:

| Setting | Options | Default |
|---|---|---|
| Baud rate | Any standard rate | 115200 |
| Data bits | 7, 8 | 8 |
| Stop bits | 1, 2 | 1 |
| Parity | None, Even, Odd | None |
| Flow control | None, Hardware | None |
| Line ending | CR, LF, CRLF | CR |
| Terminal mode | UART, MicroPython, Lua (NodeMCU) | UART |
| Alias | Custom label | — |

### Port Aliases
Assign a friendly name to any port. The alias appears as the terminal tab title and in the port tree, making it easy to identify devices when multiple ports are connected.

### MicroPython Mode
Switch a port to **MicroPython** mode to get an enhanced REPL experience:
- Built-in command shortcuts that expand to Python expressions before sending
- Type `alias` to list all defined aliases
- Customize aliases via the `usb-local.micropythonShortcuts` setting in VS Code settings

Default aliases:

| Command | Expands to |
|---|---|
| `ls` | `import os; os.listdir($1)` |
| `ll` | `import os; print('\n'.join(os.listdir($1)))` |
| `pwd` | `import os; print(os.getcwd())` |
| `df` | `import os; print(os.statvfs('/'))` |
| `free` | `import gc; gc.collect(); print(gc.mem_free())` |
| `reset` | `import machine; machine.reset()` |
| `ifconfig` | Show IP config for both STA and AP interfaces |
| `head` / `tail` | First / last 10 lines of a file |

`$1` is replaced by the argument you type after the alias (e.g. `ls /lib`).

### Lua (NodeMCU) Mode
Switch a port to **Lua (NodeMCU)** mode for ESP8266/ESP32 devices running NodeMCU firmware. Same command-shortcut mechanism as MicroPython, customized via the `usb-local.luaShortcuts` setting; type `alias` to list them. File transfer runs over the plain REPL with a short-line hex protocol (no raw REPL required), paced to suit older firmware.

Default shortcuts:

| Command | Description |
|---|---|
| `ls` / `ll` | List files (`ll` includes sizes) |
| `cat <file>` | Print a file |
| `head` / `tail` | First / last 10 lines of a file |
| `free` | Free heap (bytes; KB where `node.mem` is unavailable) |
| `reset` | Restart the device |
| `ifconfig` | Show STA and AP IP addresses |

Built-in commands (handled locally, not sent to the device):

| Command | Description |
|---|---|
| `alias` | List defined shortcuts |
| `format` | Wipe the device filesystem (asks for confirmation) |
| `less <file>` | View a file in the built-in pager |
| `edit <file>` | Download a file to the workspace and open it in the editor — saving asks to upload it back |

### File Transfer (MicroPython & Lua)
Upload files or folders to a connected device — the transfer method follows the port's mode (MicroPython raw REPL, or Lua short-line hex protocol):
- Accessible from the **Explorer context menu**, **Editor context menu**, **Editor title bar**, and the **port context menu**
- Shows upload progress (bytes transferred) and supports cancellation mid-upload

Download, edit, and upload back (Lua mode):
- **Serial Terminal: Download File to Workspace…** fetches a file from the device into `.lua-devices/<device>/` in your workspace and opens it in the editor
- Edit and save — you're asked whether to upload the file back to the device
- **Serial Terminal: Upload Edited Files…** re-uploads everything under a device folder

## Usage

![Serial Terminal demo](https://raw.githubusercontent.com/Na2l/usb-uart/main/resources/serial.gif)

1. Open the **Serial** view in the activity bar (plug icon).
2. Click **Refresh** to scan for ports.
3. Click the **Connect** button next to a port.
4. Click **Open Terminal** to start communicating.
5. Optionally click **Configure Port** to adjust baud rate, line endings, mode, and alias.

## Settings

| Setting | Description |
|---|---|
| `usb-local.micropythonShortcuts` | Key/value map of shorthand commands to Python expressions sent in MicroPython mode |
| `usb-local.luaShortcuts` | Key/value map of shorthand commands to Lua expressions sent in Lua (NodeMCU) mode |

## Requirements

- VS Code 1.85.0 or later
- A USB-to-serial adapter or device with a native serial port

## License

Free for personal, non-commercial use. Commercial use is prohibited. See [LICENSE](LICENSE) for full terms.
