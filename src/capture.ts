import { ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { readImageDimensions } from './annotations.js';
import { getCorkHomeDir } from './registry.js';
import { writeJsonAtomic } from './storage.js';
import { CaptureConfig, CaptureStatus, CaptureTargetMode } from './types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_CAPTURE_CONFIG: CaptureConfig = {
  hotkey: 'F9',
  target: 'screen',
};

const MOD_ALT = 0x0001;
const MOD_CONTROL = 0x0002;
const MOD_SHIFT = 0x0004;
const MOD_WIN = 0x0008;

interface KeySpec {
  label: string;
  vk: number;
  requiresModifier: boolean;
}

const KEY_SPECS: Record<string, KeySpec> = (() => {
  const map: Record<string, KeySpec> = {};
  for (let i = 1; i <= 12; i++) {
    map[`f${i}`] = { label: `F${i}`, vk: 0x6f + i, requiresModifier: false };
  }
  for (let code = 65; code <= 90; code++) {
    const ch = String.fromCharCode(code);
    map[ch.toLowerCase()] = { label: ch, vk: code, requiresModifier: true };
  }
  for (let d = 0; d <= 9; d++) {
    map[String(d)] = { label: String(d), vk: 0x30 + d, requiresModifier: true };
    map[`numpad${d}`] = { label: `Numpad${d}`, vk: 0x60 + d, requiresModifier: false };
  }
  map['printscreen'] = { label: 'PrintScreen', vk: 0x2c, requiresModifier: false };
  map['prtsc'] = map['printscreen'];
  map['snapshot'] = map['printscreen'];
  map['pause'] = { label: 'Pause', vk: 0x13, requiresModifier: false };
  map['insert'] = { label: 'Insert', vk: 0x2d, requiresModifier: false };
  map['delete'] = { label: 'Delete', vk: 0x2e, requiresModifier: true };
  map['home'] = { label: 'Home', vk: 0x24, requiresModifier: true };
  map['end'] = { label: 'End', vk: 0x23, requiresModifier: true };
  map['pageup'] = { label: 'PageUp', vk: 0x21, requiresModifier: true };
  map['pagedown'] = { label: 'PageDown', vk: 0x22, requiresModifier: true };
  map['space'] = { label: 'Space', vk: 0x20, requiresModifier: true };
  map['backquote'] = { label: 'Backquote', vk: 0xc0, requiresModifier: true };
  map['`'] = map['backquote'];
  map['minus'] = { label: 'Minus', vk: 0xbd, requiresModifier: true };
  map['-'] = map['minus'];
  map['equal'] = { label: 'Equal', vk: 0xbb, requiresModifier: true };
  map['='] = map['equal'];
  map['bracketleft'] = { label: 'BracketLeft', vk: 0xdb, requiresModifier: true };
  map['['] = map['bracketleft'];
  map['bracketright'] = { label: 'BracketRight', vk: 0xdd, requiresModifier: true };
  map[']'] = map['bracketright'];
  return map;
})();

const MODIFIER_ALIASES: Record<string, 'ctrl' | 'alt' | 'shift' | 'win'> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  win: 'win',
  meta: 'win',
  super: 'win',
  cmd: 'win',
};

export interface ParsedHotkey {
  normalized: string;
  modifiers: number;
  vk: number;
  key: string;
}

/**
 * Parse and validate a global hotkey combo such as "F9", "Ctrl+Shift+S", or "Alt+F10".
 */
export function parseHotkey(raw: string): ParsedHotkey {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Hotkey cannot be empty.');
  }

  const tokens = raw
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error('Hotkey cannot be empty.');
  }

  const modFlags = new Set<'ctrl' | 'alt' | 'shift' | 'win'>();
  let mainSpec: KeySpec | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    const mod = MODIFIER_ALIASES[lower];
    if (mod) {
      modFlags.add(mod);
      continue;
    }
    const keySpec = KEY_SPECS[lower];
    if (!keySpec) {
      throw new Error(`Unsupported hotkey key "${token}".`);
    }
    if (mainSpec) {
      throw new Error('Hotkey can only contain one main key.');
    }
    mainSpec = keySpec;
  }

  if (!mainSpec) {
    throw new Error('Hotkey must include a non-modifier key (e.g. F9 or Ctrl+Shift+S).');
  }

  if (mainSpec.requiresModifier && modFlags.size === 0) {
    throw new Error(
      `Key "${mainSpec.label}" requires at least one modifier (e.g. Ctrl+Shift+${mainSpec.label}).`
    );
  }

  let modifiers = 0;
  const orderedMods: string[] = [];
  if (modFlags.has('ctrl')) {
    modifiers |= MOD_CONTROL;
    orderedMods.push('Ctrl');
  }
  if (modFlags.has('alt')) {
    modifiers |= MOD_ALT;
    orderedMods.push('Alt');
  }
  if (modFlags.has('shift')) {
    modifiers |= MOD_SHIFT;
    orderedMods.push('Shift');
  }
  if (modFlags.has('win')) {
    modifiers |= MOD_WIN;
    orderedMods.push('Win');
  }

  return {
    normalized: [...orderedMods, mainSpec.label].join('+'),
    modifiers,
    vk: mainSpec.vk,
    key: mainSpec.label,
  };
}

export function normalizeCaptureTarget(raw: unknown): CaptureTargetMode {
  return raw === 'window' ? 'window' : 'screen';
}

function getCaptureConfigPath(): string {
  return path.join(getCorkHomeDir(), 'capture.json');
}

export function readCaptureConfig(): CaptureConfig {
  const cfgPath = getCaptureConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return { ...DEFAULT_CAPTURE_CONFIG };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Partial<CaptureConfig>;
    const hotkey =
      typeof parsed.hotkey === 'string' && parsed.hotkey.trim()
        ? parseHotkey(parsed.hotkey).normalized
        : DEFAULT_CAPTURE_CONFIG.hotkey;
    const target = normalizeCaptureTarget(parsed.target);
    return { hotkey, target };
  } catch {
    return { ...DEFAULT_CAPTURE_CONFIG };
  }
}

export function writeCaptureConfig(input: Partial<CaptureConfig>): CaptureConfig {
  const current = readCaptureConfig();
  const hotkey =
    typeof input.hotkey === 'string' ? parseHotkey(input.hotkey).normalized : current.hotkey;
  const target = input.target !== undefined ? normalizeCaptureTarget(input.target) : current.target;
  const next: CaptureConfig = { hotkey, target };
  writeJsonAtomic(getCaptureConfigPath(), next);
  return next;
}

const WIN32_CAPTURE_CS = `
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class CorkCaptureUtil {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  public static void EnableDpiAwareness() {
    try {
      SetProcessDpiAwarenessContext(new IntPtr(-4));
    } catch {
      try { SetProcessDPIAware(); } catch {}
    }
  }

  public static Rectangle GetCaptureBounds(string targetMode) {
    if (string.Equals(targetMode, "window", StringComparison.OrdinalIgnoreCase)) {
      IntPtr hwnd = GetForegroundWindow();
      if (hwnd != IntPtr.Zero) {
        RECT r = new RECT();
        int hr = -1;
        try {
          hr = DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT)));
        } catch { hr = -1; }
        if (hr != 0) {
          if (!GetWindowRect(hwnd, out r)) {
            r = new RECT();
          }
        }
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w > 1 && h > 1) {
          return new Rectangle(r.Left, r.Top, w, h);
        }
      }
    }

    try {
      Screen scr = Screen.FromPoint(Cursor.Position);
      if (scr != null && scr.Bounds.Width > 0 && scr.Bounds.Height > 0) {
        return scr.Bounds;
      }
    } catch {}

    if (Screen.PrimaryScreen != null) {
      return Screen.PrimaryScreen.Bounds;
    }
    return SystemInformation.VirtualScreen;
  }

  public static void CaptureToFile(string destPath, string targetMode) {
    Rectangle bounds = GetCaptureBounds(targetMode);
    if (bounds.Width <= 0 || bounds.Height <= 0) {
      throw new InvalidOperationException("Capture bounds are empty.");
    }
    using (Bitmap bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
      }
      string dir = Path.GetDirectoryName(destPath);
      if (!string.IsNullOrEmpty(dir)) {
        Directory.CreateDirectory(dir);
      }
      bmp.Save(destPath, ImageFormat.Png);
    }
  }
}
`;

const WIN32_HOTKEY_CS = WIN32_CAPTURE_CS + `
public class CorkHotkeyWindow : NativeWindow {
  private const int WM_HOTKEY = 0x0312;
  private const uint MOD_NOREPEAT = 0x4000;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

  private readonly string _outDir;
  private readonly string _targetMode;
  private int _counter = 0;

  public CorkHotkeyWindow(string outDir, string targetMode) {
    _outDir = outDir;
    _targetMode = targetMode;
    CreateHandle(new CreateParams());
  }

  public bool Register(uint modifiers, uint vk, out int errCode) {
    bool ok = RegisterHotKey(this.Handle, 1, modifiers | MOD_NOREPEAT, vk);
    errCode = ok ? 0 : Marshal.GetLastWin32Error();
    return ok;
  }

  public void Cleanup() {
    try { UnregisterHotKey(this.Handle, 1); } catch {}
    try { DestroyHandle(); } catch {}
  }

  private static string JsonEscape(string s) {
    if (s == null) return "";
    var sb = new System.Text.StringBuilder(s.Length + 8);
    foreach (char c in s) {
      if (c == (char)92) { sb.Append((char)92); sb.Append((char)92); }
      else if (c == (char)34) { sb.Append((char)92); sb.Append((char)34); }
      else if (c == (char)13 || c == (char)10) sb.Append(" ");
      else sb.Append(c);
    }
    return sb.ToString();
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_HOTKEY) {
      try {
        _counter++;
        string filename = string.Format("snap-{0:D4}-{1}.png", _counter, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        string fullPath = Path.Combine(_outDir, filename);
        CorkCaptureUtil.CaptureToFile(fullPath, _targetMode);
        char q = (char)34;
        Console.WriteLine("{" + q + "event" + q + ":" + q + "captured" + q + "," + q + "file" + q + ":" + q + JsonEscape(fullPath) + q + "}");
        Console.Out.Flush();
      } catch (Exception ex) {
        char q = (char)34;
        string msg = JsonEscape(ex.Message ?? "Capture failed");
        Console.WriteLine("{" + q + "event" + q + ":" + q + "error" + q + "," + q + "message" + q + ":" + q + msg + q + "}");
        Console.Out.Flush();
      }
      return;
    }
    base.WndProc(ref m);
  }
}
`;

function buildWin32OneShotScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'",
    WIN32_CAPTURE_CS,
    "'@",
    '[CorkCaptureUtil]::EnableDpiAwareness()',
    '$dest = $env:CORK_CAP_DEST',
    '$target = $env:CORK_CAP_TARGET',
    '[CorkCaptureUtil]::CaptureToFile($dest, $target)',
  ].join('\n');
}

function buildWin32HotkeyScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'",
    WIN32_HOTKEY_CS,
    "'@",
    '[CorkCaptureUtil]::EnableDpiAwareness()',
    '$mod = [uint32]$env:CORK_HK_MOD',
    '$vk = [uint32]$env:CORK_HK_VK',
    '$target = $env:CORK_HK_TARGET',
    '$dir = $env:CORK_HK_DIR',
    '$win = New-Object CorkHotkeyWindow($dir, $target)',
    '$err = 0',
    'if (-not $win.Register($mod, $vk, [ref]$err)) {',
    '  Write-Output ("{`"event`":`"error`",`"code`":" + $err + ",`"message`":`"Hotkey already in use or failed to register (Win32 error " + $err + ")`"}")',
    '  [Console]::Out.Flush()',
    '  $win.Cleanup()',
    '  exit 2',
    '}',
    'Write-Output "{`"event`":`"ready`"}"',
    '[Console]::Out.Flush()',
    'try {',
    '  [System.Windows.Forms.Application]::Run()',
    '} finally {',
    '  $win.Cleanup()',
    '}',
  ].join('\n');
}

/**
 * Capture a one-shot native screenshot directly to `destPath`.
 */
export async function captureNativeScreenshot(
  destPath: string,
  target: CaptureTargetMode = 'screen'
): Promise<{ width: number; height: number }> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  if (process.platform === 'win32') {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', buildWin32OneShotScript()],
      {
        env: {
          ...process.env,
          CORK_CAP_DEST: path.resolve(destPath),
          CORK_CAP_TARGET: normalizeCaptureTarget(target),
        },
        timeout: 15_000,
      }
    );
  } else if (process.platform === 'darwin') {
    await execFileAsync('screencapture', ['-x', destPath], { timeout: 15_000 });
  } else if (process.platform === 'linux') {
    const candidates: Array<[string, string[]]> = [
      ['grim', [destPath]],
      ['scrot', [destPath]],
      ['gnome-screenshot', ['-f', destPath]],
      ['import', ['-window', 'root', destPath]],
    ];
    let captured = false;
    let lastErr: unknown = null;
    for (const [cmd, args] of candidates) {
      try {
        await execFileAsync(cmd, args, { timeout: 15_000 });
        if (fs.existsSync(destPath)) {
          captured = true;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (!captured) {
      throw new Error(
        `No Linux screenshot tool succeeded (tried grim, scrot, gnome-screenshot, import): ${
          lastErr instanceof Error ? lastErr.message : String(lastErr || 'not found')
        }`
      );
    }
  } else {
    throw new Error(`Native screenshot capture is not supported on ${process.platform}.`);
  }

  if (!fs.existsSync(destPath)) {
    throw new Error('Screenshot tool exited without producing an image file.');
  }
  const buf = fs.readFileSync(destPath);
  return readImageDimensions(buf);
}

export interface StartCaptureOptions {
  projectPath: string;
  sessionId: string;
  config?: CaptureConfig;
  onCapture: (buf: Buffer, source: string) => void | Promise<void>;
  onError?: (errMessage: string) => void;
}

/**
 * Manages the optional background global hotkey capture daemon on Windows.
 */
export class GlobalCaptureManager {
  private child: ChildProcess | null = null;
  private tempDir: string | null = null;
  private armed = false;
  private projectPath: string | null = null;
  private sessionId: string | null = null;
  private config: CaptureConfig = readCaptureConfig();
  private lastCaptureAt?: string;
  private lastError?: string;
  private onCaptureHandler: StartCaptureOptions['onCapture'] | null = null;

  public getStatus(): CaptureStatus {
    return {
      platform: process.platform,
      globalHotkeySupported: process.platform === 'win32',
      nativeCaptureSupported:
        process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux',
      armed: this.armed,
      projectPath: this.projectPath,
      sessionId: this.sessionId,
      config: { ...this.config },
      ...(this.lastCaptureAt ? { lastCaptureAt: this.lastCaptureAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  public syncConfigFromDisk(): void {
    if (!this.armed) {
      this.config = readCaptureConfig();
    }
  }

  public stop(): CaptureStatus {
    const childToKill = this.child;
    const dirToClean = this.tempDir;

    this.child = null;
    this.tempDir = null;
    this.armed = false;
    this.projectPath = null;
    this.sessionId = null;
    this.onCaptureHandler = null;

    if (childToKill) {
      try {
        childToKill.kill();
      } catch {
        // ignore kill error
      }
    }
    if (dirToClean && fs.existsSync(dirToClean)) {
      try {
        fs.rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup error
      }
    }

    return this.getStatus();
  }

  public async start(options: StartCaptureOptions): Promise<CaptureStatus> {
    if (process.platform !== 'win32') {
      throw new Error(
        `Global background hotkey capture is currently supported on Windows; use "Snap" or "cork capture" on ${process.platform}.`
      );
    }

    const nextCfg = options.config
      ? {
          hotkey: parseHotkey(options.config.hotkey).normalized,
          target: normalizeCaptureTarget(options.config.target),
        }
      : readCaptureConfig();

    const parsed = parseHotkey(nextCfg.hotkey);

    this.stop();
    this.lastError = undefined;
    this.config = nextCfg;
    this.projectPath = options.projectPath;
    this.sessionId = options.sessionId;
    this.onCaptureHandler = options.onCapture;

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-cap-'));
    this.tempDir = tempDir;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', buildWin32HotkeyScript()],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          CORK_HK_MOD: String(parsed.modifiers),
          CORK_HK_VK: String(parsed.vk),
          CORK_HK_TARGET: parsed.normalized ? nextCfg.target : 'screen',
          CORK_HK_DIR: tempDir,
        },
      }
    );
    this.child = child;

    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrText += String(chunk);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.stop();
        reject(new Error('Timed out waiting for Windows hotkey listener to initialize.'));
      }, 10_000);

      const rl = readline.createInterface({ input: child.stdout! });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: { event?: string; file?: string; message?: string; code?: number };
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (msg.event === 'ready') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.armed = true;
            resolve();
          }
          return;
        }

        if (msg.event === 'error') {
          const errMsg = msg.message || 'Hotkey capture error';
          this.lastError = errMsg;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const err = new Error(errMsg) as Error & { statusCode?: number };
            if (msg.code === 1409) err.statusCode = 409;
            this.stop();
            reject(err);
          } else if (options.onError) {
            options.onError(errMsg);
          }
          return;
        }

        if (msg.event === 'captured' && msg.file && this.child === child) {
          const capturedFile = msg.file;
          void (async () => {
            try {
              const buf = fs.readFileSync(capturedFile);
              try {
                fs.unlinkSync(capturedFile);
              } catch {
                // ignore unlink failure
              }
              this.lastCaptureAt = new Date().toISOString();
              if (this.onCaptureHandler) {
                await this.onCaptureHandler(buf, `hotkey:${nextCfg.hotkey}`);
              }
            } catch (err) {
              this.lastError = err instanceof Error ? err.message : String(err);
              if (options.onError) options.onError(this.lastError);
            }
          })();
        }
      });

      child.once('exit', (code) => {
        rl.close();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const detail = stderrText.trim() || `Hotkey listener exited with code ${code}`;
          this.lastError = detail;
          this.stop();
          reject(new Error(detail));
        } else if (this.child === child) {
          this.armed = false;
          this.child = null;
        }
      });
    });

    return this.getStatus();
  }
}
