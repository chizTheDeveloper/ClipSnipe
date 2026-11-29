/**
 * Rovekt's YouTube token broker.
 *
 * The YouTube OAuth client secret lives here (Secret Manager: YOUTUBE_CLIENT_SECRET), never in the installer. The
 * desktop app does the Google sign-in itself (PKCE, loopback redirect to its local server), then asks this function
 * to finish the two token calls that need the secret:
 *
 *   POST { grant_type: 'authorization_code', code, code_verifier, redirect_uri }   → access + refresh token
 *   POST { grant_type: 'refresh_token', refresh_token }                            → new access token
 *
 * Only these two are accepted, only for Rovekt's local callback address, and the result is Google's own answer.
 * It can't be used to get at anyone's channel: the caller needs a code from that user's own sign-in (plus the PKCE
 * verifier only the app holds) or that user's refresh token. Rotate the secret any time:
 *   firebase functions:secrets:set YOUTUBE_CLIENT_SECRET   then   firebase deploy --only functions
 */
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret, defineString } = require('firebase-functions/params');

const CLIENT_SECRET = defineSecret('YOUTUBE_CLIENT_SECRET');
const CLIENT_ID = defineString('YOUTUBE_CLIENT_ID');

const CALLBACK = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}\/api\/youtube\/callback$/;
const str = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;

/** The Google token request for a broker call, or an error message (pure, for tests). */
function tokenParams(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.grant_type === 'authorization_code') {
    if (!str(b.code, 10, 2048)) return { error: 'missing code' };
    if (!str(b.code_verifier, 43, 128) || !/^[\w.~-]+$/.test(b.code_verifier)) return { error: 'bad code_verifier' };
    if (!str(b.redirect_uri, 10, 200) || !CALLBACK.test(b.redirect_uri)) return { error: 'redirect_uri must be the Rovekt app callback' };
    return { params: { grant_type: 'authorization_code', code: b.code, code_verifier: b.code_verifier, redirect_uri: b.redirect_uri } };
  }
  if (b.grant_type === 'refresh_token') {
    if (!str(b.refresh_token, 10, 2048)) return { error: 'missing refresh_token' };
    return { params: { grant_type: 'refresh_token', refresh_token: b.refresh_token } };
  }
  return { error: 'unsupported grant_type' };
}

/** Only the token fields the app needs go back (never echo anything else). */
const KEEP = ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type', 'error', 'error_description'];

exports.youtubeToken = onRequest(
  { region: 'us-central1', secrets: [CLIENT_SECRET], maxInstances: 5, concurrency: 40, memory: '256MiB', timeoutSeconds: 30, invoker: 'public' },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
    const t = tokenParams(req.body);
    if (t.error) return res.status(400).json({ error: 'invalid_request', error_description: t.error });
    try {
      const g = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...t.params, client_id: CLIENT_ID.value(), client_secret: CLIENT_SECRET.value() }),
      });
      const body = await g.json().catch(() => ({}));
      const out = {};
      for (const k of KEEP) if (body[k] !== undefined) out[k] = body[k];
      return res.status(g.status).json(out);
    } catch (err) {
      console.error('token call failed', err?.message);
      return res.status(502).json({ error: 'upstream_unavailable', error_description: 'Google could not be reached. Try again.' });
    }
  }
);

exports.tokenParams = tokenParams;
