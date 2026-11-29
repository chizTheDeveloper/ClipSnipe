# Task: connect Rovekt to Firebase Authentication

You are setting up Firebase so that sign-in works in this app (Rovekt, the folder you are in). The app code for
accounts is already written and tested. **Your job is only to create and configure the Firebase project and write one
config file.** Do not change any source code.

## How accounts work here (read first)

- Rovekt is a desktop app: a local Node server (`npm run app`) serves a web UI at `http://127.0.0.1:3000`.
- The UI signs users in with the **Firebase Web SDK** (email + password, or Google). The local server then verifies the
  Firebase ID token against Google's public signing keys (`src/auth.ts`) and sets its own session cookie.
- The server turns accounts on only when it finds a valid `firebase.config.json` in the project root. Without it, the
  app runs as a "developer build" with no sign-in. The file is re-read on every request, so no restart is needed after
  creating it.
- **No service account, Admin SDK, or private key is used or wanted.** The web config values are public by design.

## Steps

### 1. Create the Firebase project

Use the Firebase CLI (`npx firebase-tools` works without a global install):

```bash
npx firebase-tools login
npx firebase-tools projects:create <project-id> --display-name "Rovekt"
```

- `<project-id>`: globally unique, 6–30 chars, lowercase letters, digits and hyphens, e.g. `rovekt-app-1234`.
- If the user already has a Firebase project they want to use, use that instead and skip `projects:create`.

### 2. Turn on Authentication and the two sign-in methods (Firebase console)

These settings are not available through the CLI. Open
`https://console.firebase.google.com/project/<project-id>/authentication` (in your browser tool, or ask the user to
do it):

1. Click **Get started** if Authentication has not been initialized yet. Skipping this causes
   `auth/configuration-not-found`.
2. **Sign-in method** tab → **Email/Password** → enable the first toggle (Email/Password). Leave "Email link" off. Save.
3. **Sign-in method** tab → **Add new provider** → **Google** → enable. Choose a **project support email**. Save.
   Firebase creates the OAuth client automatically. Do not create one by hand.

### 3. Add the authorized domain

Same page → **Settings** tab → **Authorized domains** → **Add domain** → `127.0.0.1` → Add.

- `localhost` is listed by default. `127.0.0.1` is not, and the app runs on `127.0.0.1`.
- Without it, Google sign-in fails with `auth/unauthorized-domain`. Email sign-in works either way.

### 4. Register a Web app and get its config

```bash
npx firebase-tools apps:create web "Rovekt Desktop" --project <project-id>
npx firebase-tools apps:sdkconfig web --project <project-id>
```

The second command prints a config object with `apiKey`, `authDomain`, `projectId`, `appId` (and other keys such as
`storageBucket` and `messagingSenderId`, which are fine to include but not required).

If more than one web app exists, pass the app ID: `apps:sdkconfig web <appId> --project <project-id>`
(`npx firebase-tools apps:list --project <project-id>` shows the IDs).

### 5. Write `firebase.config.json`

Create `firebase.config.json` in the project root (next to `clipsnipe.config.json` and `package.json`). The shape is
in `firebase.config.example.json`:

```json
{
  "apiKey": "AIza...",
  "authDomain": "<project-id>.firebaseapp.com",
  "projectId": "<project-id>",
  "appId": "1:...:web:..."
}
```

Rules:
- Valid JSON only: double quotes, no comments, no trailing commas.
- `apiKey`, `authDomain` and `projectId` are required. The server ignores the file if any is missing.
- `projectId` must exactly match the Firebase project, or every sign-in is rejected with
  "Token is for another Firebase project".

### 6. Check the API key isn't restricted against this app

Google Cloud console → **APIs & Services → Credentials** for this project → the "Browser key (auto created by
Firebase)". New projects have no restrictions, which is fine. If it has **HTTP referrer** restrictions, add
`http://127.0.0.1:3000/*` and `http://localhost:3000/*`.

## Verify (all must pass)

1. `curl http://127.0.0.1:3000/api/auth/me` → `{"enabled":true,"user":null}`.
   If the server isn't running, start it with `npm run app`. Its startup log must say
   `Accounts: on (Firebase project "<project-id>")`.
2. `curl -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/clips` → `401` (signed out = locked).
3. Open `http://127.0.0.1:3000` → the Rovekt sign-in screen appears, not the app.
4. **Create account** with a test email and a password of 8+ characters → the app opens, and the bottom of the left
   rail shows the account name and email.
5. Firebase console → **Authentication → Users** lists that test account.
6. Sign out (rail account menu → **Sign out**), then **Continue with Google** → the popup completes and the app opens.
7. `npm test` still passes, and `npx tsc --noEmit` still reports no errors.

Delete the test email account from **Authentication → Users** afterwards if the user doesn't want it kept.

## Do not

- Do not edit `src/auth.ts`, `src/server.ts`, `public/index.html` or any other source file. If something fails, report
  the exact error instead of changing code.
- Do not download or add a service-account JSON, the Firebase Admin SDK, or any private key.
- Do not touch `.rovekt/` (it holds the local session secret) and never commit it. `firebase.config.json` contains no
  secrets and may be committed.
- Do not change `clipsnipe.config.json`.
- Do not stop the running server or its live streams unless verification step 1 shows it isn't running.

## Troubleshooting

| Error in the sign-in screen or log | Fix |
|---|---|
| `auth/configuration-not-found` | Authentication wasn't initialized: step 2.1 (**Get started**). |
| `auth/operation-not-allowed` | That sign-in method is off: step 2.2 or 2.3. |
| `auth/unauthorized-domain` | Add `127.0.0.1` to Authorized domains: step 3. |
| `auth/api-key-not-valid` or `API key not valid` | Wrong `apiKey` copied, or the key is restricted: steps 4–6. |
| "Token is for another Firebase project" | `projectId` in `firebase.config.json` doesn't match the project the web app belongs to. |
| `/api/auth/me` still says `"enabled":false` | File missing, misnamed, in the wrong folder, invalid JSON, or missing a required key (step 5). |
| "Could not fetch Google signing keys" | This PC has no internet access to `www.googleapis.com`. Sign-in needs it. |

## Report back

When done, tell the user: the project ID, that steps 1–7 of **Verify** passed (or which one failed, with the exact
error), and whether a test account was left in Firebase.
