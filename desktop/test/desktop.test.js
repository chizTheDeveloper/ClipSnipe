const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { updateSettings } = require('../updater');
const { isCurrent, pipStatus, wantedMarker, PY_VERSION } = require('../python-setup');

test('updates: only in installed copies, https feeds only (http just for localhost)', () => {
  assert.equal(updateSettings({ isPackaged: false }).enabled, false);
  assert.deepEqual(updateSettings({ isPackaged: true, env: {} }), { enabled: true, feedUrl: null });
  assert.equal(updateSettings({ isPackaged: true, env: { ROVEKT_DISABLE_UPDATES: '1' } }).enabled, false);
  assert.equal(updateSettings({ isPackaged: true, env: { ROVEKT_UPDATE_URL: 'http://evil.example/' } }).enabled, false);
  assert.equal(updateSettings({ isPackaged: true, env: { ROVEKT_UPDATE_URL: 'http://127.0.0.1:9000/' } }).feedUrl, 'http://127.0.0.1:9000/');
  assert.equal(updateSettings({ isPackaged: true, env: { ROVEKT_UPDATE_URL: 'nope' } }).enabled, false);
});

test('python: reinstalls when requirements or the Python version change, not otherwise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rovekt-py-'));
  const req = 'faster-whisper==1.2.1\nmediapipe==1.2.3\n';
  assert.equal(isCurrent(dir, req), false); // nothing installed
  fs.writeFileSync(path.join(dir, 'python.exe'), '');
  fs.writeFileSync(path.join(dir, 'rovekt-python.json'), JSON.stringify(wantedMarker(req)));
  assert.equal(isCurrent(dir, req), true);
  assert.equal(isCurrent(dir, req.replace(/\n/g, '\r\n')), true); // line endings don't matter
  assert.equal(isCurrent(dir, req + 'yt-dlp\n'), false);
  fs.writeFileSync(path.join(dir, 'rovekt-python.json'), JSON.stringify({ ...wantedMarker(req), python: '3.12.0' }));
  assert.equal(isCurrent(dir, req), false);
  assert.match(PY_VERSION, /^3\.\d+\.\d+$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('python: pip output becomes short splash lines', () => {
  assert.equal(pipStatus('Collecting faster-whisper==1.2.1 (from -r req.txt (line 1))'), 'Downloading faster-whisper…');
  assert.equal(pipStatus('Downloading mediapipe-1.2.3-cp313-cp313-win_amd64.whl (10.1 MB)'), 'Downloading mediapipe…');
  assert.equal(pipStatus('Installing collected packages: numpy, av'), 'Installing AI tools…');
  assert.equal(pipStatus('  Using cached numpy-2.2.whl'), null);
});
