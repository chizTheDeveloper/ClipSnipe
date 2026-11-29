/**
 * The AI tools (Whisper speech-to-text, OpenCV, MediaPipe face reactions) run in Python. The installer doesn't carry
 * them (~700 MB); the first start downloads Python's official embeddable build into %APPDATA%\Rovekt\python and
 * pip-installs the pinned packages there, isolated from any Python the user has. That keeps the installer and every
 * update small. It runs again only when python-requirements.txt or the Python version changes.
 *
 * ROVEKT_PYTHON=<path to python.exe> skips all this (development).
 */
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');

const PY_VERSION = '3.13.17';
const PY_ZIP = `python-${PY_VERSION}-embed-amd64.zip`;
const PY_URL = `https://www.python.org/ftp/python/${PY_VERSION}/${PY_ZIP}`;
const PY_SHA256 = '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38';
const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';

/** What the marker file must say for the install to count as current (pure, for tests). */
function wantedMarker(requirementsText) {
  return { python: PY_VERSION, requirements: crypto.createHash('sha256').update(requirementsText.replace(/\r\n/g, '\n')).digest('hex') };
}

function isCurrent(dir, requirementsText) {
  try {
    const have = JSON.parse(fs.readFileSync(path.join(dir, 'rovekt-python.json'), 'utf8'));
    const want = wantedMarker(requirementsText);
    return have.python === want.python && have.requirements === want.requirements && fs.existsSync(path.join(dir, 'python.exe'));
  } catch {
    return false;
  }
}

function download(url, file, onBytes, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Rovekt-desktop' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), file, onBytes, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      const out = fs.createWriteStream(file);
      res.on('data', (d) => { got += d.length; onBytes?.(got, total); });
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Runs a command; each output line goes to onLine. Rejects with the last lines on failure. */
function exec(cmd, args, { cwd, env, onLine }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true });
    const tail = [];
    const feed = (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line); if (tail.length > 15) tail.shift();
        onLine?.(line.trim());
      }
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with ${code}:\n${tail.join('\n')}`))));
  });
}

/** pip's chatty output → a short status line for the splash screen, or null to keep the previous one. */
function pipStatus(line) {
  const m = /^(Collecting|Downloading|Installing collected packages:)\s*([^\s(]+)?/.exec(line);
  if (!m) return null;
  if (m[1] === 'Installing collected packages:') return 'Installing AI tools…';
  const name = String(m[2] || '').replace(/^https?:\/\/\S+\//, '').replace(/-\d.*$/, '').replace(/[=<>].*$/, '');
  return name ? `Downloading ${name}…` : null;
}

/**
 * Makes sure the private Python is installed and current. Returns the python.exe path, or null if it isn't
 * available (offline on first start, etc.): the app then runs without captions and face reactions, and tries
 * again next start.
 */
async function ensurePython({ dir, requirementsFile, onStatus = () => {}, log = () => {} }) {
  if (process.env.ROVEKT_PYTHON) return process.env.ROVEKT_PYTHON;
  const reqText = fs.readFileSync(requirementsFile, 'utf8');
  if (isCurrent(dir, reqText)) return path.join(dir, 'python.exe');

  const fresh = !fs.existsSync(path.join(dir, 'python.exe'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const env = { ...process.env, PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONUTF8: '1' };
    const python = path.join(dir, 'python.exe');

    const marker = JSON.parse(fs.existsSync(path.join(dir, 'rovekt-python.json')) ? fs.readFileSync(path.join(dir, 'rovekt-python.json'), 'utf8') : '{}');
    if (fresh || marker.python !== PY_VERSION) {
      // a different Python version: start clean
      if (!fresh) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); }
      onStatus('Downloading Python…');
      const zip = path.join(dir, PY_ZIP);
      await download(PY_URL, zip, (got, total) => total && onStatus(`Downloading Python… ${Math.round((100 * got) / total)}%`));
      if (sha256(zip) !== PY_SHA256) throw new Error('The Python download was corrupted (checksum mismatch).');
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      await exec(tar, ['-xf', zip, '-C', dir], { cwd: dir, env });
      fs.rmSync(zip, { force: true });
      // the embeddable build ignores site-packages until "import site" is switched on
      const pth = fs.readdirSync(dir).find((f) => /^python\d+\._pth$/.test(f));
      if (!pth) throw new Error('Python download is missing its ._pth file.');
      const pthFile = path.join(dir, pth);
      fs.writeFileSync(pthFile, fs.readFileSync(pthFile, 'utf8').replace(/^#\s*import site/m, 'import site'));
      onStatus('Setting up Python…');
      const getPip = path.join(dir, 'get-pip.py');
      await download(GET_PIP_URL, getPip);
      await exec(python, [getPip, '--no-warn-script-location', '--disable-pip-version-check'], { cwd: dir, env, onLine: (l) => log(l) });
      fs.rmSync(getPip, { force: true });
    }

    onStatus('Downloading AI tools (one time, about 700 MB)…');
    await exec(python, ['-m', 'pip', 'install', '--no-warn-script-location', '--progress-bar', 'off', '-r', requirementsFile], {
      cwd: dir,
      env,
      onLine: (l) => { log(l); const s = pipStatus(l); if (s) onStatus(s); },
    });
    onStatus('Checking AI tools…');
    await exec(python, ['-c', 'import faster_whisper, cv2, mediapipe'], { cwd: dir, env, onLine: (l) => log(l) });
    fs.writeFileSync(path.join(dir, 'rovekt-python.json'), JSON.stringify({ ...wantedMarker(reqText), installedAt: new Date().toISOString() }, null, 2));
    return python;
  } catch (err) {
    log(`Python setup failed: ${err.message}`);
    // an older working install is still better than none
    return !fresh && fs.existsSync(path.join(dir, 'python.exe')) ? path.join(dir, 'python.exe') : null;
  }
}

module.exports = { ensurePython, wantedMarker, isCurrent, pipStatus, PY_VERSION };
