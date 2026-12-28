import { createGenerationRequest } from './generation.js';
import { isPaused, pauseDeadline } from '../src/writing.js';
import { DEFAULT_CONFIG, sanitizeConfig } from './config.js';
import { readSettings, writeSettings } from './settings-store.js';
import { isUrlOnlyText, shouldSuppressPopup, readBrowserUrl } from './exclusions.js';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, screen, session, systemPreferences, Tray } from 'electron';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { readGenerationStream, validateCompletion, validateUrl } from './ollama.js';
import { activateMacApp, sendMacCommandKey, isMacInputPermissionError, parseFrontmostPid, readFrontmostMacApp } from './macos-app.js';
import { ReplacementError, replaceSelection } from './replacement.js';
import { isAutomaticCheckCandidate } from './popup-policy.js';
import { createTextDocument } from '../src/text-document.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const legacyUserData = app.getPath('userData');
// Keep preferences in one location across development and packaged builds.
const settingsDirectory = path.join(app.getPath('appData'), 'AI Editor');



let mainWindow = null;
let settingsWindow = null;
let editorWindow = null;
let tray = null;
let widgetReady = false;
let pendingText = '';
let pendingFocus = false;
let isPasting = false;
let isCapturingCopy = false;
let lastClipboardText = '';
let config = { ...DEFAULT_CONFIG };
let history = [];
let lastReplacement = null;
let isReplacing = false;
let previousApp = null;
let sourceText = '';
let selectionId = 0;
let openingWidget = false;
let suppressClipboardUntil = 0;
let checkingExclusions = false;
const activeGenerations = new Map();


function configPath() {
  return path.join(settingsDirectory, 'settings.json');
}

function historyPath() {
  return path.join(legacyUserData, 'history.json');
}


async function loadConfig() {
  const legacyFiles = [...new Set([
    path.join(legacyUserData, 'settings.json'),
    path.join(app.getPath('appData'), 'grammerly-clone', 'settings.json')
  ])].filter(file => file !== configPath());
  const loaded = await readSettings(configPath(), DEFAULT_CONFIG, sanitizeConfig, legacyFiles);
  config = loaded.config;
  if (loaded.migrated) {
    try { await writeSettings(configPath(), config); }
    catch (error) { console.error('Could not migrate saved settings:', error); }
  }
}

async function loadHistory() {
  try {
    const stored = JSON.parse(await readFile(historyPath(), 'utf8'));
    history = Array.isArray(stored) ? stored.slice(0, 30) : [];
  } catch {
    history = [];
  }
}

async function saveHistory() {
  await writeFile(historyPath(), JSON.stringify(history, null, 2), { mode: 0o600 });
}

async function addHistory(entry) {
  history = [entry, ...history].slice(0, 30);
  try { await saveHistory(); }
  catch (error) { console.error('Could not save local history:', error); }
}

let settingsSaveQueue = Promise.resolve();
function saveConfig(candidate) {
  const save = settingsSaveQueue.then(async () => {
    const patch = typeof candidate === 'function' ? candidate(config) : candidate;
    const nextConfig = sanitizeConfig({ ...config, ...patch });
    await writeSettings(configPath(), nextConfig);
    config = nextConfig;
    updateTrayMenu();
    for (const window of [mainWindow, settingsWindow, editorWindow]) {
      if (window && !window.isDestroyed()) window.webContents.send('config-updated', config);
    }
    return config;
  });
  settingsSaveQueue = save.catch(() => {});
  return save;
}

function secureWindow(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
}

function widgetPreloadPath() {
  // The source preload is included in the app package and remains CommonJS for Electron's preload loader.
  return path.join(__dirname, '../electron/preload.cjs');
}

function createFloatingWidget() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  widgetReady = false;
  mainWindow = new BrowserWindow({
    width: 520,
    height: 560,
    minWidth: 420,
    minHeight: 160,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    // A copied-text popup must not steal keyboard focus from the editor. On
    // macOS, activating this window can clear a web editor's selection.
    focusable: process.platform !== 'darwin',
    acceptFirstMouse: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    webPreferences: {
      preload: widgetPreloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  });
  secureWindow(mainWindow);
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}#widget`);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'widget' });
  }
  mainWindow.on('blur', () => {
    if (!isPasting && !isReplacing) mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    widgetReady = false;
  });
  return mainWindow;
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 920,
    height: 740,
    minWidth: 680,
    minHeight: 620,
    title: 'AI Editor Settings',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: widgetPreloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  });
  secureWindow(settingsWindow);
  if (process.env.VITE_DEV_SERVER_URL) {
    settingsWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}#settings`);
  } else {
    settingsWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'settings' });
  }
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

function createEditorWindow() {
  if (editorWindow && !editorWindow.isDestroyed()) {
    editorWindow.show();
    editorWindow.focus();
    return;
  }
  editorWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    title: 'AI Editor · Writing workspace',
    backgroundColor: '#f6f8f5',
    webPreferences: {
      preload: widgetPreloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  });
  secureWindow(editorWindow);
  if (process.env.VITE_DEV_SERVER_URL) {
    editorWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}#editor`);
  } else {
    editorWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'editor' });
  }
  editorWindow.on('closed', () => { editorWindow = null; });
}

function positionWidget(window) {
  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const { x, y, width, height } = display.workArea;
  const [widgetWidth, widgetHeight] = window.getSize();
  const left = Math.max(x + 8, Math.min(point.x - 20, x + width - widgetWidth - 8));
  const top = Math.max(y + 8, Math.min(point.y + 18, y + height - widgetHeight - 8));
  window.setPosition(Math.round(left), Math.round(top));
}

function deliverPendingText() {
  if (!widgetReady || !pendingText || !mainWindow || mainWindow.isDestroyed()) return;
  positionWidget(mainWindow);
  mainWindow.webContents.send('text-selected', { text: pendingText, selectionId });
  pendingText = '';
  if (pendingFocus) {
    if (process.platform === 'darwin') mainWindow.setFocusable(true);
    mainWindow.show();
    mainWindow.focus();
  } else {
    if (process.platform === 'darwin') mainWindow.setFocusable(false);
    mainWindow.showInactive();
    // showInactive avoids focusing the panel, but macOS can still make
    // Electron the active app. Bring the source back while the always-on-top
    // panel remains available for mouse review and Replace.
    if (process.platform === 'darwin' && previousApp?.pid) {
      const target = previousApp;
      setTimeout(async () => {
        if (!mainWindow?.isVisible() || isReplacing) return;
        try {
          if (!sameTarget(target, await captureFrontmostApp())) await activateSourceApp(target);
        } catch (error) {
          console.error('Could not restore the source app after showing the widget:', error);
        }
      }, 0);
    }
  }
  pendingFocus = false;
}

async function showWidgetWithText(text, focus = false, sourceApp = undefined) {
  const cleanText = String(text ?? '');
  if (!cleanText.trim() || isUrlOnlyText(cleanText) || openingWidget) return;
  openingWidget = true;
  try {
    // Record the source before the widget can take focus.
    previousApp = sourceApp ?? await captureFrontmostApp();
    sourceText = cleanText;
    selectionId += 1;
    if (mainWindow) activeGenerations.get(mainWindow.webContents.id)?.abort();
    createFloatingWidget();
    pendingText = cleanText;
    pendingFocus = focus;
    deliverPendingText();
  } finally {
    openingWidget = false;
  }
}


function cleanSuggestion(value) {
  let text = String(value ?? '').trim();
  text = text.replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/, '').trim();
  text = text.replace(/^(?:here(?:'s| is)\s+(?:the\s+)?(?:revised|corrected|improved|rewritten|edited)\s+(?:text|version|statement)(?:\s+is)?|(?:revised|corrected|improved|rewritten|edited)\s+(?:text|version|statement))\s*:\s*/i, '');
  return text.replace(/^"([\s\S]*)"$/, '$1').trim();
}

async function generateSuggestion(action, text, tone, customInstruction, translationTarget, writingGoals) {
  const request = createGenerationRequest(config, action, text, tone, customInstruction, translationTarget, writingGoals);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`${config.url}/api/generate`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        system: request.system,
        prompt: request.prompt,
        stream: false,
        think: false,
        keep_alive: '30m',
        options: request.options
      })
    });
    if (!response.ok) throw new Error(`Ollama returned ${response.status}.`);
    const data = await response.json();
    validateCompletion(data);
    return cleanSuggestion(data.response);
  } finally {
    clearTimeout(timeout);
  }
}

async function streamSuggestion(action, text, tone, customInstruction, translationTarget, onChunk, controller = new AbortController(), writingGoals) {
  const request = createGenerationRequest(config, action, text, tone, customInstruction, translationTarget, writingGoals);
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`${config.url}/api/generate`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ model: config.model, system: request.system, prompt: request.prompt, stream: true, think: false, keep_alive: '30m', options: request.options })
    });
    if (!response.ok || !response.body) throw new Error(`Ollama returned ${response.status}.`);
    const result = await readGenerationStream(response.body, onChunk);
    controller.signal.throwIfAborted();
    const suggestion = cleanSuggestion(result);
    if (!suggestion) throw new Error('Ollama returned an empty suggestion.');
    await addHistory({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, createdAt: new Date().toISOString(), action: request.action, tone: request.tone, translationTarget: action === 'translate' ? translationTarget : undefined, original: request.source, suggestion });
    return suggestion;
  } finally {
    clearTimeout(timeout);
  }
}

const POWERSHELL_FOREGROUND = 'Add-Type "using System;using System.Runtime.InteropServices;public class LgWin{[DllImport(\\"user32.dll\\")]public static extern IntPtr GetForegroundWindow();[DllImport(\\"user32.dll\\")]public static extern bool SetForegroundWindow(IntPtr h);}";';

function simulateCommandKey(key) {
  if (process.platform === 'darwin') {
    return sendMacCommandKey(execFileAsync, key);
  }
  if (process.platform === 'win32') {
    return execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^${key}")`]);
  }
  return execFileAsync('xdotool', ['key', '--clearmodifiers', `ctrl+${key}`]);
}

// The paste-back must land in the app the user was typing in, so remember it
// before the widget takes focus away.
async function captureFrontmostApp() {
  try {
    if (process.platform === 'darwin') {
      // NSWorkspace is independent of System Events Automation permission.
      try {
        const frontmost = await readFrontmostMacApp(execFileAsync, process.pid);
        if (frontmost) return frontmost;
      } catch (error) {
        console.error('NSWorkspace frontmost-app lookup failed:', error);
      }
      // Keep a fallback for environments where JXA cannot query AppKit.
      const { stdout } = await execFileAsync('osascript', ['-e', 'tell application "System Events" to get unix id of first application process whose frontmost is true']);
      return parseFrontmostPid(stdout, process.pid);
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${POWERSHELL_FOREGROUND}[LgWin]::GetForegroundWindow().ToInt64()`]);
      const handle = stdout.trim();
      return handle && handle !== '0' ? { handle } : null;
    }
    const { stdout } = await execFileAsync('xdotool', ['getactivewindow']);
    const window = stdout.trim();
    return window ? { window } : null;
  } catch (error) {
    console.error('Could not record the frontmost app:', error);
    return null;
  }
}

function sameTarget(left, right) {
  if (!left || !right) return false;
  if (left.pid && right.pid) return left.pid === right.pid;
  if (left.handle && right.handle) return left.handle === right.handle;
  if (left.window && right.window) return left.window === right.window;
  return false;
}

async function activateSourceApp(target) {
  if (process.platform === 'darwin' && target.pid) {
    await activateMacApp(execFileAsync, target.pid);
    return;
  }
  if (process.platform === 'win32' && target.handle) {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${POWERSHELL_FOREGROUND}[LgWin]::SetForegroundWindow([IntPtr]${target.handle})`]);
    return;
  }
  if (target.window) await execFileAsync('xdotool', ['windowactivate', '--sync', target.window]);
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function captureSelectionAndShow({ focus = true, showError = false } = {}) {
  if (isCapturingCopy) return;
  isCapturingCopy = true;
  const previousClipboard = clipboard.readText();
  clipboard.clear();
  try {
    previousApp = await captureFrontmostApp();
    await wait(100);
    await simulateCommandKey('c');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await wait(50);
      const text = clipboard.readText();
      if (text) {
        lastClipboardText = text;
        showWidgetWithText(text, focus, previousApp);
        return;
      }
    }
    clipboard.writeText(previousClipboard);
    if (showError) showWidgetWithText('No text was copied. Select text, then allow Accessibility access for AI Editor.', true);
  } catch (error) {
    console.error('Selection capture failed:', error);
    clipboard.writeText(previousClipboard);
    if (showError) showWidgetWithText('AI Editor needs Accessibility permission in macOS Privacy & Security.', true);
  } finally {
    // Prevent the synthetic ⌘C from recursively invoking the global shortcut.
    setTimeout(() => { isCapturingCopy = false; }, 120);
  }
}

function writeAssistantClipboard(text) {
  const value = String(text ?? '');
  clipboard.writeText(value);
  lastClipboardText = value;
  suppressClipboardUntil = Date.now() + 1_000;
}

function registerIpc() {
  ipcMain.handle('config:get', () => config);
  ipcMain.on('editor:open', createEditorWindow);
  ipcMain.on('settings:open', createSettingsWindow);
  ipcMain.handle('editor:export-text', async (event, document) => {
    if (!editorWindow || editorWindow.isDestroyed() || event.sender !== editorWindow.webContents
        || event.senderFrame !== editorWindow.webContents.mainFrame) {
      throw new Error('Open the writing workspace to export a document.');
    }
    const snapshot = createTextDocument(document);
    const { canceled, filePath } = await dialog.showSaveDialog(editorWindow, {
      title: 'Export text document',
      defaultPath: path.join(app.getPath('documents'), snapshot.fileName),
      filters: [{ name: 'Plain text', extensions: ['txt'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    });
    if (canceled || !filePath) return { canceled: true };
    await writeFile(filePath, snapshot.text, { encoding: 'utf8', mode: 0o600 });
    return { canceled: false, fileName: path.basename(filePath) };
  });
  ipcMain.handle('config:save', (_event, candidate) => {
    // Runtime controls have their own patch channels; a stale Settings draft
    // must not undo a pause or the last chosen writing preferences.
    const { pausedUntil: _pause, preferences: _preferences, ...settings } = candidate ?? {};
    return saveConfig(settings);
  });
  ipcMain.handle('preferences:save', (_event, patch) => saveConfig(current => ({ preferences: { ...current.preferences, ...patch } })));
  ipcMain.handle('assistant:pause', (_event, duration) => setPause(duration));
  ipcMain.handle('ollama:models', async (_event, url) => {
    const baseUrl = validateUrl(url);
    const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
    if (!response.ok) throw new Error(`Ollama returned ${response.status}.`);
    const data = await response.json();
    return (data.models ?? []).map(({ name }) => name).filter(Boolean);
  });
  ipcMain.handle('ollama:generate', (_event, { action, text, tone, customInstruction, translationTarget, writingGoals }) => generateSuggestion(action, text, tone, customInstruction, translationTarget, writingGoals));
  ipcMain.on('ollama:cancel', (event) => activeGenerations.get(event.sender.id)?.abort());
  ipcMain.on('ollama:generate-stream', (event, { requestId, action, text, tone, customInstruction, translationTarget, writingGoals }) => {
    const sender = event.sender;
    const senderId = sender.id;
    activeGenerations.get(senderId)?.abort();
    const controller = new AbortController();
    activeGenerations.set(senderId, controller);
    const abort = () => controller.abort();
    sender.once('destroyed', abort);
    const send = (message) => {
      if (!sender.isDestroyed()) sender.send('ollama:stream-response', { requestId, ...message });
    };
    streamSuggestion(action, text, tone, customInstruction, translationTarget, (chunk) => {
      if (!controller.signal.aborted) send({ type: 'chunk', chunk });
    }, controller, writingGoals).then((suggestion) => {
      send({ type: 'done', suggestion });
    }).catch((error) => {
      send({ type: 'error', message: error.name === 'AbortError'
        ? 'Generation cancelled or timed out. Try a shorter passage or a smaller model.'
        : error.message || 'Could not generate a suggestion.' });
    }).finally(() => {
      sender.removeListener('destroyed', abort);
      if (activeGenerations.get(senderId) === controller) activeGenerations.delete(senderId);
    });
  });
  ipcMain.handle('history:list', () => history);
  ipcMain.handle('history:clear', async () => {
    history = [];
    await saveHistory();
  });
  ipcMain.on('widget-ready', () => {
    widgetReady = true;
    deliverPendingText();
  });
  ipcMain.on('widget:hide', () => mainWindow?.hide());
  ipcMain.on('widget:resize', (event, requestedHeight) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
        || !Number.isFinite(requestedHeight)) return;
    const bounds = mainWindow.getBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    const height = Math.max(160, Math.min(Math.ceil(requestedHeight), workArea.height - 16));
    if (Math.abs(bounds.height - height) > 2) mainWindow.setSize(bounds.width, height);
    const left = Math.max(workArea.x + 8, Math.min(bounds.x, workArea.x + workArea.width - bounds.width - 8));
    const top = Math.max(workArea.y + 8, Math.min(bounds.y, workArea.y + workArea.height - height - 8));
    if (bounds.x !== left || bounds.y !== top) mainWindow.setPosition(left, top);
  });
  ipcMain.handle('widget:focus', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (process.platform === 'darwin') mainWindow.setFocusable(true);
    mainWindow.focus();
  });
  ipcMain.on('widget:copy', (_event, text) => writeAssistantClipboard(text));
  // Returns a result so the widget can report a failure instead of closing silently.
  ipcMain.handle('widget:replace-text', async (_event, request) => {
    const newText = String(request?.suggestion ?? '');
    if (!newText || request?.selectionId !== selectionId || request?.original !== sourceText) {
      return { ok: false, reason: 'selection', message: 'This suggestion belongs to an older selection. Copy the current text again.' };
    }
    if (isReplacing) return { ok: false, reason: 'busy', message: 'A replacement is already in progress.' };
    isPasting = true;
    isReplacing = true;
    const target = previousApp;
    const original = sourceText;
    try {
      // Trust status can disagree with the Settings toggle. Verify the actual
      // copy command and selected text below instead of blocking on a preflight boolean.
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      await wait(100);
      await replaceSelection({ target, original, replacement: newText, clipboard,
        currentTarget: captureFrontmostApp, activate: activateSourceApp,
        key: simulateCommandKey, pause: wait, sameTarget });
      lastReplacement = { expiresAt: Date.now() + 60_000 };
      return { ok: true };
    } catch (error) {
      console.error('Paste-back failed:', error);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
      if (process.platform === 'darwin' && isMacInputPermissionError(error)) {
        return {
          ok: false,
          reason: 'permission',
          message: 'macOS blocked keyboard control. Check Device Control and Data Access (or Accessibility) and Automation for the running Electron/AI Editor app, then fully quit and reopen it. The suggestion is on your clipboard.'
        };
      }
      const permissionMissing = process.platform === 'darwin' && error instanceof ReplacementError
        && error.reason === 'selection' && !systemPreferences.isTrustedAccessibilityClient(false);
      return {
        ok: false,
        reason: permissionMissing ? 'permission' : error.reason ?? 'paste',
        message: permissionMissing
          ? 'macOS blocked keyboard control. Allow Accessibility and Automation for the running app, then fully quit and reopen it. The suggestion is on your clipboard.'
          : `${error.message || 'Could not paste automatically.'} The suggestion is on your clipboard; paste it manually if needed.`
      };
    } finally {
      writeAssistantClipboard(newText);
      isReplacing = false;
      setTimeout(() => { isPasting = false; }, 300);
    }
  });
}

async function undoLastReplacement() {
  if (!lastReplacement || lastReplacement.expiresAt < Date.now()) return;
  try {
    await simulateCommandKey('z');
    lastReplacement = null;
  } catch (error) {
    console.error('Undo failed:', error);
  }
}

async function setPause(duration) {
  const pausedUntil = pauseDeadline(duration);
  const saved = await saveConfig({ pausedUntil });
  if (pausedUntil > Date.now()) {
    pendingText = '';
    mainWindow?.hide();
    if (mainWindow) activeGenerations.get(mainWindow.webContents.id)?.abort();
  }
  // Do not replay text copied while paused when the user resumes.
  lastClipboardText = clipboard.readText();
  return saved;
}

function pauseFromTray(duration) {
  setPause(duration).catch(error => dialog.showErrorBox('Could not change pause', error.message));
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'AI Editor', enabled: false },
    { type: 'separator' },
    { label: 'Open assistant for clipboard', click: () => showWidgetWithText(clipboard.readText(), true) },
    { label: 'Open writing workspace', click: createEditorWindow },
    { label: 'Undo last replacement', click: undoLastReplacement },
    { label: isPaused(config) ? `Paused until ${new Date(config.pausedUntil).toLocaleString()}` : 'Automatic popups active', enabled: false },
    { label: 'Pause assistant', submenu: [
      { label: '15 minutes', click: () => pauseFromTray('15m') },
      { label: '1 hour', click: () => pauseFromTray('1h') },
      { label: 'Until tomorrow (midnight)', click: () => pauseFromTray('tomorrow') },
      { label: 'Resume now', enabled: isPaused(config), click: () => pauseFromTray('resume') }
    ] },
    { label: 'Settings', click: createSettingsWindow },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]));
}

app.whenReady().then(async () => {
  await loadConfig();
  await loadHistory();
  // This is a menu-bar writing utility. Its hidden popup should not look broken when clicked in the Dock.
  if (process.platform === 'darwin') app.dock.hide();
  // Clipboard-triggered suggestions work without this; the ⌘⇧Space selection helper needs it.
  if (process.platform === 'darwin') systemPreferences.isTrustedAccessibilityClient(true);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  createFloatingWidget();
  registerIpc();

  const trayIcon = nativeImage.createFromPath(path.join(__dirname, '../electron/tray-mark.png'));
  if (process.platform === 'darwin') trayIcon.setTemplateImage(true);
  tray = new Tray(trayIcon);
  if (process.platform !== 'darwin') tray.setTitle('AI Editor');
  tray.setToolTip('Local AI Writing Assistant');
  updateTrayMenu();
  let wasPaused = isPaused(config);
  setInterval(() => {
    const paused = isPaused(config);
    if (paused !== wasPaused) { wasPaused = paused; updateTrayMenu(); }
  }, 1000);
  tray.on('double-click', createSettingsWindow);

  lastClipboardText = clipboard.readText();
  setInterval(async () => {
    if (checkingExclusions || isPasting || isCapturingCopy || isReplacing || openingWidget || Date.now() < suppressClipboardUntil) return;
    const currentText = clipboard.readText();
    if (!currentText || currentText === lastClipboardText) return;
    lastClipboardText = currentText;
    if (!isAutomaticCheckCandidate(currentText) || isPaused(config) || BrowserWindow.getFocusedWindow()) return;
    checkingExclusions = true;
    try {
      const source = await captureFrontmostApp();
      const suppress = await shouldSuppressPopup(config, source,
        (target, kind) => readBrowserUrl(execFileAsync, target, kind));
      if (suppress || isPaused(config) || clipboard.readText() !== currentText) return;
      // A URL lookup may take time or display a macOS permission prompt. Never
      // deliver stale clipboard content or restore focus to a departed app.
      if (isPaused(config) || suppress || clipboard.readText() !== currentText || BrowserWindow.getFocusedWindow()
          || isPasting || isReplacing || !sameTarget(source, await captureFrontmostApp())) return;
      if (isPaused(config)) return;
      await showWidgetWithText(currentText, false, source);
    } catch (error) {
      console.error('Could not check popup exclusions:', error);
    } finally {
      checkingExclusions = false;
    }
  }, 150);

  globalShortcut.register('CommandOrControl+Shift+Space', () => captureSelectionAndShow({ showError: true }));

  app.on('activate', () => {
    // Clicking the inactive suggestion panel may activate Electron on macOS.
    // Opening Settings here would steal the source editor's keyboard focus.
    // Hiding the panel for paste-back can coincide with an activation event.
    // Do not create a focusable Settings window in the middle of restoring
    // the source app and verifying its selection.
    if (isReplacing || isPasting || openingWidget || mainWindow?.isVisible()) return;
    createSettingsWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
