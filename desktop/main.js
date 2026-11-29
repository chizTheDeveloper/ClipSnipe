/**
 * Rovekt desktop app.
 *
 * 1. Shows a splash screen, and on first start installs the private Python with the AI tools (python-setup.js).
 * 2. Starts the Rovekt server (stage/server/server.mjs, the same code as `npm run app`) in a background process,
 *    on 127.0.0.1 only, with its data in %APPDATA%\Rovekt\data (clips, settings, YouTube tokens, sessions).
 * 3. Opens the Rovekt UI from that server in the app window.
 * 4. Checks for updates in the background (updater.js); they install when the app closes.
 *
 * Links to other sites and Google sign-in open in the user's normal browser: Google blocks sign-in inside app
 * windows, so the page hands that off (see "desktop-login" in public/index.html and DesktopHandoff in src/auth.ts).
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, utilityProcess } = require('electron');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { ensurePython } = require('./python-setup');
const { fileLogger, startAutoUpdates } = require('./updater');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const RES = app.isPackaged ? path.join(process.resourcesPath, 'rovekt') : path.join(__dirname, 'stage');
const USER = app.getPath('userData'); // %APPDATA%\Rovekt
const DATA = path.join(USER, 'data');
const STATE_FILE = path.join(USER, 'desktop.json');
const log = fileLogger(path.join(USER, 'logs', 'app.log'));
const serverLog = fileLogger(path.join(USER, 'logs', 'server.log'));

let win = null;
let splash = null;
let server = null;
let quitting = false;
let port = 0;
let updateNote = '';

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeState(patch) {
  try { fs.mkdirSync(USER, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readState(), ...patch }, null, 2)); } catch { /* not fatal */ }
}

function portFree(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** Same port every start when possible: the page keeps its preferences per address. */
async function pickPort() {
  const saved = Number(readState().port) || 47821;
  for (let p = saved; p < saved + 50; p++) if (await portFree(p)) { writeState({ port: p }); return p; }
  throw new Error('No free local port for the Rovekt server.');
}

function ping(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: p, path: '/api/auth/me', timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** First start: the data folder with the bundled face models (the user's own music and sounds go here too). */
function prepareData() {
  for (const d of ['assets/music', 'assets/sfx', 'assets/images', 'assets/models']) fs.mkdirSync(path.join(DATA, d), { recursive: true });
  const models = path.join(RES, 'assets', 'models');
  for (const f of fs.existsSync(models) ? fs.readdirSync(models) : []) {
    const dest = path.join(DATA, 'assets', 'models', f);
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(models, f), dest);
  }
}

function youtubeClientEnv() {
  try {
    // client ID + token broker only; the secret stays on Rovekt's server (functions/index.js)
    const c = JSON.parse(fs.readFileSync(path.join(RES, 'youtube.client.json'), 'utf8'));
    return c?.client_id && c?.token_broker ? { YOUTUBE_CLIENT_ID: c.client_id, YOUTUBE_TOKEN_BROKER: c.token_broker } : {};
  } catch { return {}; }
}

function startServer(python) {
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    ROVEKT_DESKTOP: '1',
    FFMPEG_PATH: path.join(RES, 'bin', 'ffmpeg.exe'),
    FFPROBE_PATH: path.join(RES, 'bin', 'ffprobe.exe'),
    CLIPSNIPE_ASSETS: path.join(DATA, 'assets'),
    ROVEKT_FIREBASE_CONFIG: path.join(RES, 'firebase.config.json'),
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    ...youtubeClientEnv(),
    YOUTUBE_CLIENT_SECRET: '', // never from the user's environment either
  };
  if (python) {
    env.PYTHON = python;
    // yt-dlp lives in the private Python's Scripts folder
    env.PATH = `${path.join(path.dirname(python), 'Scripts')}${path.delimiter}${process.env.PATH || ''}`;
  }
  server = utilityProcess.fork(path.join(RES, 'server', 'server.mjs'), [], { cwd: DATA, env, stdio: 'pipe', serviceName: 'Rovekt server' });
  server.stdout.on('data', (d) => serverLog.info(d.toString().trimEnd()));
  server.stderr.on('data', (d) => serverLog.warn(d.toString().trimEnd()));
  server.on('exit', (code) => {
    const pid = server?.pid;
    server = null;
    log.warn(`server exited with ${code}${pid ? ` (pid ${pid})` : ''}`);
    if (quitting) return;
    const choice = dialog.showMessageBoxSync({
      type: 'error',
      title: 'Rovekt',
      message: 'Rovekt stopped unexpectedly.',
      detail: `Details are in ${path.join(USER, 'logs', 'server.log')}`,
      buttons: ['Restart Rovekt', 'Quit'],
      defaultId: 0,
    });
    if (choice === 0) { app.relaunch(); }
    quitting = true;
    app.quit();
  });
}

/** Ends the server and everything it started (FFmpeg, Python), which Windows wouldn't stop on its own. */
function stopServer() {
  if (!server?.pid) return;
  try { spawn('taskkill', ['/pid', String(server.pid), '/T', '/F'], { windowsHide: true }); } catch { server.kill(); }
}

function setSplash(text) {
  log.info(`splash: ${text}`);
  splash?.webContents.executeJavaScript(`window.setStatus(${JSON.stringify(text)})`).catch(() => {});
}

function createSplash() {
  splash = new BrowserWindow({
    width: 440, height: 300, frame: false, resizable: false, show: false, backgroundColor: '#0a0d14', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.once('ready-to-show', () => splash?.show());
  splash.on('closed', () => { splash = null; });
}

const isAppUrl = (u) => { try { const x = new URL(u); return x.hostname === '127.0.0.1' && Number(x.port) === port; } catch { return false; } };
const openOutside = (u) => { try { if (/^https?:$/.test(new URL(u).protocol)) shell.openExternal(u); } catch { /* ignore bad links */ } };

function createWindow() {
  const s = readState().bounds;
  win = new BrowserWindow({
    width: s?.width || 1440, height: s?.height || 900, x: s?.x, y: s?.y, minWidth: 960, minHeight: 640,
    show: false, title: 'Rovekt', backgroundColor: '#0a0d14', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  if (readState().maximized) win.maximize();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) return { action: 'allow' };
    openOutside(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); openOutside(url); } });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
    if (input.control && input.shift && input.key.toLowerCase() === 'i') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });
  win.on('page-title-updated', (e) => { e.preventDefault(); win.setTitle(`Rovekt ${app.getVersion()}${updateNote}`); });
  const saveBounds = () => { if (win && !win.isMinimized()) writeState({ maximized: win.isMaximized(), ...(win.isMaximized() ? {} : { bounds: win.getBounds() }) }); };
  win.on('close', saveBounds);
  win.once('ready-to-show', () => { win.show(); splash?.close(); });
  win.on('closed', () => { win = null; });
  win.loadURL(`http://127.0.0.1:${port}/`);
}

ipcMain.handle('rovekt:open-external', (e, url) => {
  if (!e.senderFrame || !isAppUrl(e.senderFrame.url)) return false;
  openOutside(String(url));
  return true;
});

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.on('before-quit', () => { quitting = true; stopServer(); });
app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  createSplash();
  try {
    prepareData();
    port = await pickPort();
    setSplash('Getting ready…');
    const python = await ensurePython({
      dir: path.join(USER, 'python'),
      requirementsFile: path.join(RES, 'python-requirements.txt'),
      onStatus: setSplash,
      log: (l) => log.info(`python: ${l}`),
    });
    if (!python) log.warn('AI tools unavailable this start; captions and face reactions are off until the next start.');
    setSplash('Starting Rovekt…');
    startServer(python);
    const until = Date.now() + 60_000;
    while (!(await ping(port))) {
      if (!server) return; // exited: the exit handler explains
      if (Date.now() > until) throw new Error('The Rovekt server did not start within a minute.');
      await new Promise((r) => setTimeout(r, 300));
    }
    createWindow();
    startAutoUpdates({
      app,
      onReady: (version) => { updateNote = ` · update ${version} will install when you close Rovekt`; win?.setTitle(`Rovekt ${app.getVersion()}${updateNote}`); },
    });
  } catch (err) {
    log.error(err);
    dialog.showErrorBox('Rovekt could not start', `${err.message}\n\nLogs: ${path.join(USER, 'logs')}`);
    quitting = true;
    stopServer();
    app.quit();
  }
});
