/**
 * Publishes the built installer as a GitHub release, so the download page and installed apps (auto-update) get it.
 *
 *   npm run dist && npm run publish
 *
 * Releases live in the public repo chizTheDeveloper/rovekt-releases (installers only; the code stays private).
 * GitHub hosts the downloads for free. Each release carries:
 *   - Rovekt-Setup-<version>.exe + .blockmap + latest.yml   read by electron-updater in installed copies
 *   - Rovekt-Setup.exe   the same installer under a fixed name, so the website can link to
 *                        https://github.com/<repo>/releases/latest/download/Rovekt-Setup.exe
 * Requires the GitHub CLI (gh), signed in with `gh auth login`.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const { owner, repo: name } = pkg.build.publish[0];
const repo = `${owner}/${name}`;
const version = pkg.version;
const tag = `v${version}`;
const dist = path.join(root, 'dist');
const exeName = `Rovekt-Setup-${version}.exe`;
const exe = path.join(dist, exeName);
const blockmap = exe + '.blockmap';
const latest = path.join(dist, 'latest.yml');
const stable = path.join(dist, 'Rovekt-Setup.exe');

const GH = fs.existsSync('C:\\Program Files\\GitHub CLI\\gh.exe') ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';

function fail(msg) { console.error('\n✖ ' + msg); process.exit(1); }

function gh(args, { quiet = false } = {}) {
  const r = spawnSync(GH, args, { stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (r.error) fail(`GitHub CLI not found (${r.error.message}). Install it and run "gh auth login".`);
  return r;
}

function hashFile(file, algo, encoding) {
  return crypto.createHash(algo).update(fs.readFileSync(file)).digest(encoding);
}

(async () => {
  for (const f of [exe, blockmap, latest]) if (!fs.existsSync(f)) fail(`Missing ${path.relative(root, f)}. Run "npm run dist" first.`);

  // latest.yml must describe exactly this installer
  const yml = fs.readFileSync(latest, 'utf8');
  if (!new RegExp(`^version:\\s*${version.replace(/\./g, '\\.')}\\s*$`, 'm').test(yml)) fail('latest.yml is for a different version. Rebuild with "npm run dist".');
  if (!yml.includes(`path: ${exeName}`)) fail(`latest.yml does not point at ${exeName}.`);
  if (!yml.includes(hashFile(exe, 'sha512', 'base64'))) fail('latest.yml SHA-512 does not match the installer. Rebuild with "npm run dist".');

  if (gh(['auth', 'status'], { quiet: true }).status !== 0) fail('Sign in to GitHub first: gh auth login');

  // the public releases repo (created once, with a README so releases have a commit to tag)
  if (gh(['repo', 'view', repo], { quiet: true }).status !== 0) {
    console.log(`Creating public repo ${repo} for the installers…`);
    if (gh(['repo', 'create', repo, '--public', '--add-readme', '--description', 'Rovekt for Windows: installers and automatic updates']).status !== 0) fail('Could not create the releases repo.');
  }
  if (gh(['release', 'view', tag, '--repo', repo], { quiet: true }).status === 0) fail(`${tag} is already released. Bump "version" in desktop/package.json, then npm run dist.`);

  fs.copyFileSync(exe, stable);
  const sizeMB = Math.round(fs.statSync(exe).size / (1024 * 1024));
  const sha256 = hashFile(exe, 'sha256', 'hex');
  console.log(`Publishing Rovekt ${version} (${sizeMB} MB) to github.com/${repo}…`);
  const notes = `Rovekt ${version} for Windows 10 and 11 (64-bit).\n\nDownload **Rovekt-Setup.exe** below. Installed copies update themselves.\n\nSHA-256: \`${sha256}\``;
  if (gh(['release', 'create', tag, exe, blockmap, latest, stable, '--repo', repo, '--title', `Rovekt ${version}`, '--notes', notes, '--latest']).status !== 0) fail('Release upload failed.');

  process.stdout.write('Checking the hosted installer … ');
  const res = await fetch(`https://github.com/${repo}/releases/download/${tag}/${exeName}`);
  if (!res.ok) fail(`HTTP ${res.status} downloading the release.`);
  const hosted = crypto.createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
  if (hosted !== sha256) fail(`hosted file SHA-256 ${hosted} does not match local ${sha256}.`);
  console.log('matches.');

  console.log(`\n✔ Rovekt ${version} is live: https://github.com/${repo}/releases/latest/download/Rovekt-Setup.exe`);
  console.log('  Installed copies update within a few hours (installs when the app is closed).');
})().catch((err) => fail(err.message));
