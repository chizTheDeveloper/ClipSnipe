/**
 * Publishes the built installer so the download page and installed apps (auto-update) get it.
 *
 *   npm run dist && npm run publish
 *
 * Uploads to gs://rovekt-downloads (override with ROVEKT_BUCKET):
 *   1. Rovekt-Setup-<version>.exe and its .blockmap
 *   2. Rovekt-Setup.exe, the same installer under a fixed name (the download page links to it)
 *   3. latest.json (version, size, SHA-256) for the download page
 *   4. latest.yml LAST, so installed apps never see a version whose files are not there yet
 * Then checks the hosted installer's SHA-256. Requires the gcloud CLI, signed in with write access to the bucket.
 */
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const bucket = process.env.ROVEKT_BUCKET || 'rovekt-downloads';
const dist = path.join(root, 'dist');
const exeName = `Rovekt-Setup-${version}.exe`;
const exe = path.join(dist, exeName);
const blockmap = exe + '.blockmap';
const latest = path.join(dist, 'latest.yml');
const publicBase = `https://storage.googleapis.com/${bucket}/`;

function fail(msg) { console.error('\n✖ ' + msg); process.exit(1); }

function hashFile(file, algo, encoding) {
  return crypto.createHash(algo).update(fs.readFileSync(file)).digest(encoding);
}

function gcloud(args) {
  const r = spawnSync('gcloud', args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) fail(`gcloud ${args.slice(0, 3).join(' ')} … failed.`);
}

function sha256OfUrl(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      const h = crypto.createHash('sha256');
      res.on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    }).on('error', reject);
  });
}

(async () => {
  for (const f of [exe, blockmap, latest]) if (!fs.existsSync(f)) fail(`Missing ${path.relative(root, f)}. Run "npm run dist" first.`);

  // latest.yml must describe exactly this installer
  const yml = fs.readFileSync(latest, 'utf8');
  if (!new RegExp(`^version:\\s*${version.replace(/\./g, '\\.')}\\s*$`, 'm').test(yml)) fail('latest.yml is for a different version. Rebuild with "npm run dist".');
  if (!yml.includes(`path: ${exeName}`)) fail(`latest.yml does not point at ${exeName}.`);
  if (!yml.includes(hashFile(exe, 'sha512', 'base64'))) fail('latest.yml SHA-512 does not match the installer. Rebuild with "npm run dist".');

  const sha256 = hashFile(exe, 'sha256', 'hex');
  const sizeMB = Math.round(fs.statSync(exe).size / (1024 * 1024));
  console.log(`Publishing Rovekt ${version} (${sizeMB} MB) to gs://${bucket}/`);

  const info = path.join(dist, 'latest.json');
  fs.writeFileSync(info, JSON.stringify({ version, file: exeName, url: publicBase + exeName, sizeMB, sha256, releasedAt: new Date().toISOString() }, null, 2));

  gcloud(['storage', 'cp', exe, `gs://${bucket}/${exeName}`, '--content-type=application/x-msdownload']);
  gcloud(['storage', 'cp', blockmap, `gs://${bucket}/${exeName}.blockmap`, '--content-type=application/octet-stream']);
  gcloud(['storage', 'cp', exe, `gs://${bucket}/Rovekt-Setup.exe`, '--content-type=application/x-msdownload', '--cache-control=no-cache']);
  gcloud(['storage', 'cp', info, `gs://${bucket}/latest.json`, '--content-type=application/json', '--cache-control=no-cache']);
  gcloud(['storage', 'cp', latest, `gs://${bucket}/latest.yml`, '--content-type=text/yaml', '--cache-control=no-cache']);

  process.stdout.write('Checking the hosted installer … ');
  const hosted = await sha256OfUrl(publicBase + exeName);
  if (hosted !== sha256) fail(`hosted file SHA-256 ${hosted} does not match local ${sha256}.`);
  console.log('matches.');

  console.log(`\n✔ Rovekt ${version} is live: ${publicBase}Rovekt-Setup.exe`);
  console.log('  Installed copies update within a few hours (installs when the app is closed).');
})().catch((err) => fail(err.message));
