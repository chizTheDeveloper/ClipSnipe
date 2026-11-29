/**
 * Builds desktop/stage/: everything the installed app runs besides Electron itself.
 *
 *   stage/server/server.mjs      the Rovekt server (src/server.ts bundled into one file by esbuild)
 *   stage/public/index.html      the UI
 *   stage/scripts/helper.py      the Python helper (Whisper, OpenCV, MediaPipe)
 *   stage/assets/models/         face models, copied into the user's data folder on first run
 *   stage/bin/ffmpeg.exe, ffprobe.exe
 *   stage/firebase.config.json   accounts (public web config)
 *   stage/youtube.client.json    YouTube OAuth client ID + token broker URL. No secret: it stays in Secret Manager,
 *                                used only by the broker function (functions/index.js)
 *   stage/python-requirements.txt
 *
 * Paths are relative to this file's folder, so it runs the same from any working directory.
 */
const fs = require('fs');
const path = require('path');

const desktop = path.join(__dirname, '..');
const repo = path.join(desktop, '..');
const stage = path.join(desktop, 'stage');
const from = (...p) => path.join(repo, ...p);
const to = (...p) => path.join(stage, ...p);
/** Firebase function holding the YouTube client secret (functions/index.js) */
const YOUTUBE_TOKEN_BROKER = 'https://us-central1-rovekt-app-7429.cloudfunctions.net/youtubeToken';

function copy(src, dest) {
  if (!fs.existsSync(src)) throw new Error(`Missing ${path.relative(repo, src)}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function readEnv(file) {
  const vars = {};
  if (!fs.existsSync(file)) return vars;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) vars[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return vars;
}

(async () => {
  fs.rmSync(stage, { recursive: true, force: true });

  // 1. server bundle (ffmpeg-static/ffprobe-static are swapped for stubs: the app passes FFMPEG_PATH/FFPROBE_PATH)
  await require('esbuild').build({
    entryPoints: [from('src', 'server.ts')],
    outfile: to('server', 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    alias: {
      'ffmpeg-static': path.join(desktop, 'shims', 'ffmpeg-static.js'),
      'ffprobe-static': path.join(desktop, 'shims', 'ffprobe-static.js'),
    },
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning',
  });

  // 2. UI, Python helper, models
  copy(from('public', 'index.html'), to('public', 'index.html'));
  copy(from('scripts', 'helper.py'), to('scripts', 'helper.py'));
  for (const f of fs.readdirSync(from('assets', 'models'))) copy(from('assets', 'models', f), to('assets', 'models', f));
  copy(path.join(desktop, 'python-requirements.txt'), to('python-requirements.txt'));

  // 3. FFmpeg (Windows x64 builds from the npm packages)
  copy(from('node_modules', 'ffmpeg-static', 'ffmpeg.exe'), to('bin', 'ffmpeg.exe'));
  copy(from('node_modules', 'ffprobe-static', 'bin', 'win32', 'x64', 'ffprobe.exe'), to('bin', 'ffprobe.exe'));

  // 4. accounts + YouTube client ID (public). The secret never ships: token calls go through the broker function.
  copy(from('firebase.config.json'), to('firebase.config.json'));
  const env = readEnv(from('.env'));
  if (env.YOUTUBE_CLIENT_ID) {
    fs.writeFileSync(to('youtube.client.json'), JSON.stringify({ client_id: env.YOUTUBE_CLIENT_ID, token_broker: YOUTUBE_TOKEN_BROKER }));
  } else {
    console.warn('! No YOUTUBE_CLIENT_ID in .env: this build cannot post to YouTube.');
  }
  if (env.YOUTUBE_CLIENT_SECRET && fs.readFileSync(to('youtube.client.json'), 'utf8').includes(env.YOUTUBE_CLIENT_SECRET)) throw new Error('The YouTube secret ended up in the build. Stopping.');

  const mb = (f) => (fs.statSync(f).size / 1048576).toFixed(1);
  console.log(`Staged desktop/stage (server ${mb(to('server', 'server.mjs'))} MB, ffmpeg ${mb(to('bin', 'ffmpeg.exe'))} MB, ffprobe ${mb(to('bin', 'ffprobe.exe'))} MB)`);
})().catch((err) => {
  console.error('\n✖ ' + err.message);
  process.exit(1);
});
