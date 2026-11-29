# Rovekt desktop app (Windows)

The installable Rovekt: an Electron window around the same server and UI as `npm run app`, set up like Akosile's
desktop app (electron-builder NSIS installer, electron-updater), with downloads on GitHub Releases (free).

| | |
|---|---|
| App data | `%APPDATA%\Rovekt\data` (clips, settings, YouTube tokens, sessions) |
| AI tools | `%APPDATA%\Rovekt\python`, installed on first start (Python 3.13 embeddable + `python-requirements.txt`, ~700 MB, about a minute) |
| Logs | `%APPDATA%\Rovekt\logs` (`app.log`, `server.log`, `updater.log`) |
| Server | `127.0.0.1:47821` (next free port if taken) |

## Run it from source

```bash
cd desktop
npm install
npm start        # stages the server bundle (scripts/stage.js), then opens the app
npm test
```

`ROVEKT_PYTHON=C:\path\to\python.exe npm start` skips the private Python and uses yours.

## Release a new version

```bash
# 1. bump "version" in desktop/package.json (installed apps only update to a HIGHER version)
npm test
npm run dist      # -> dist/Rovekt-Setup-<version>.exe (~150 MB), .blockmap and latest.yml
npm run publish   # GitHub release in chizTheDeveloper/rovekt-releases (needs `gh auth login` once), verifies the upload
```

Installed copies check the latest GitHub release at start-up and every 4 hours, download the new version in the background
and install it when the user closes Rovekt. The title bar says so while it waits.

The UI comes from the bundled server, so **every change to `src/` or `public/` needs a new version** to reach users.

## Hosting

- **Downloads:** public repo `chizTheDeveloper/rovekt-releases`, which holds installers only; the code stays in the private repo.
  The website links to `https://github.com/chizTheDeveloper/rovekt-releases/releases/latest/download/Rovekt-Setup.exe`.
- **Website** (`site/`): Firebase Hosting at https://rovekt-app-7429.web.app. Deploy changes from the repo root with
  `npx firebase-tools deploy --only hosting`. It reads the current version from GitHub, so new releases need no redeploy.

## Notes

- **Unsigned for now:** Windows SmartScreen warns on first install ("More info → Run anyway"), and anyone who can
  publish to the releases repo could push an update. Keep write access to the releases repo to release owners. With a code-signing
  certificate, set `build.win.signtoolOptions.publisherName` and electron-updater will reject unsigned updates.
- **Google sign-in** opens the user's browser (Google blocks sign-in inside app windows); the browser hands the
  session back to the app with a one-time code (`DesktopHandoff` in `src/auth.ts`). Email sign-in works in the app.
- **YouTube** uses the OAuth client from the repo's `.env`, copied into the build. For a Desktop app client Google
  doesn't treat the secret as confidential. Until the app passes Google verification, users see the "unverified
  app" screen, at most 100 can connect, and the default quota allows about 6 uploads a day across everyone.
- FFmpeg (from `ffmpeg-static`) is a GPL build: when selling Rovekt, include its licence and offer its source.
