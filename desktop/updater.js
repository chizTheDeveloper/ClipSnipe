/**
 * Automatic updates for the installed desktop app (electron-updater, "generic" provider), the same setup as Akosile.
 *
 * Each release publishes latest.yml + Rovekt-Setup-<version>.exe (+ .blockmap) to the download bucket (see
 * scripts/publish.js). The app checks at start-up and every 4 hours, downloads a newer version in the background
 * (only the changed parts, using the .blockmap), verifies its SHA-512 from latest.yml, and installs it when the app
 * is closed, so an update never interrupts a live clipping session.
 *
 * Not code-signed yet: anyone able to write to the download bucket could ship an update. Keep write access to the
 * bucket restricted, and set build.win.signtoolOptions.publisherName once a code-signing certificate is in use;
 * electron-updater then refuses updates not signed by that publisher.
 *
 * ROVEKT_UPDATE_URL overrides the update feed (testing only); ROVEKT_DISABLE_UPDATES=1 turns updates off.
 */
const fs = require('fs');
const path = require('path');

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

/** Decides whether to run the updater and which feed to use (pure, for tests). */
function updateSettings({ isPackaged, env = {} }) {
  if (!isPackaged) return { enabled: false, reason: 'not installed (development run)' };
  if (env.ROVEKT_DISABLE_UPDATES === '1') return { enabled: false, reason: 'ROVEKT_DISABLE_UPDATES=1' };
  const override = String(env.ROVEKT_UPDATE_URL || '').trim();
  if (!override) return { enabled: true, feedUrl: null }; // built-in feed from app-update.yml
  let u;
  try { u = new URL(override); } catch (_) { return { enabled: false, reason: 'ROVEKT_UPDATE_URL is not a URL' }; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    return { enabled: false, reason: 'ROVEKT_UPDATE_URL must use https:// (http only for localhost)' };
  }
  return { enabled: true, feedUrl: u.toString() };
}

function fileLogger(file) {
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level} ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}\n`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // keep the log small: start over once it passes 256 KB
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.writeFileSync(file, '');
      fs.appendFileSync(file, line);
    } catch (_) { /* logging must never break the app */ }
  };
  return { info: (...a) => write('INFO', a), warn: (...a) => write('WARN', a), error: (...a) => write('ERROR', a), debug: () => {} };
}

/** Starts background update checks. `onReady(version)` runs once an update is downloaded and will install on close. */
function startAutoUpdates({ app, onReady = () => {} }) {
  const settings = updateSettings({ isPackaged: app.isPackaged, env: process.env });
  const log = fileLogger(path.join(app.getPath('userData'), 'logs', 'updater.log'));
  if (!settings.enabled) {
    log.info('Updates off:', settings.reason);
    return null;
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.logger = log;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableWebInstaller = true; // full NSIS installers only
  if (settings.feedUrl) autoUpdater.setFeedURL({ provider: 'generic', url: settings.feedUrl });

  autoUpdater.on('update-downloaded', (info) => {
    log.info(`Update ${info.version} downloaded; it will be installed when Rovekt is closed.`);
    onReady(info.version);
  });
  autoUpdater.on('error', (err) => log.error('Update check failed:', err));

  const check = () => autoUpdater.checkForUpdates().catch((err) => log.error('Update check failed:', err));
  check();
  const timer = setInterval(check, CHECK_EVERY_MS);
  timer.unref();
  return autoUpdater;
}

module.exports = { startAutoUpdates, updateSettings, fileLogger };
