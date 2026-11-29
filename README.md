# ClipSnipe

Stream → ready-to-post vertical shorts, **zero-AI by default**, no editor, no API keys, and fully hands-off.

```bash
npm install
npm run check                                        # checks ffmpeg, GPU encoder, optional tools
npm run init                                         # creates clipsnipe.config.json

npm run clip -- xqc                                  # latest VOD of a channel
npm run clip -- https://www.twitch.tv/videos/2929044358 --count 8
npm run clip -- ./my-recording.mp4
npm run watch                                        # watch channels from clipsnipe.config.json
npm run watch -- --once                              # single pass + cleanup (for Task Scheduler / cron)
```

## Studio (editor)

```bash
npm run app        # http://localhost:3000
```

1. **Find:** paste a Twitch VOD/channel/clip URL, a YouTube URL, or a local file path. ClipSnipe scores the source and lists the best moments, each with a low-res preview.
2. **Edit:** for each clip, trim In/Out on the timeline (the graph is the highlight score; `I`/`O` set points at the playhead, `Space` plays, `P` plays just the clip, `+30s` loads more footage). Choose the framing (**Crop 9:16**, **Cam + game**, **Fit + blur**) and drag the boxes on the real frame. The 9:16 preview on the right draws the actual output, including captions, hook, watermark and progress bar. Title, hook banner, caption style and effects are set in the inspector.
3. **Render:** tick the clips to keep and click **Render**. Full-quality 1080×1920 MP4s go to `clips/`, and you can watch, re-caption, download, delete or re-edit them in the **Library**.

"Save cam position" stores the facecam framing as the channel's preset in `clipsnipe.config.json`, so new projects, Live and Autopilot use it. Projects are kept in your temp folder (`clipsnipe/studio`, last 12) and survive restarts.

### Subtitles, sound effects & music (Library)

Click **✎ Edit** on any clip in the Library, including live clips:

- **Subtitles:** transcribe with Whisper (`npm run setup:python`), or type lines yourself. You can edit the text and timing, and pick a style and position.
- **Sound effects:** built-in whoosh / boom / riser / ding / pop / air horn, or upload your own. Each one is dropped at the playhead.
- **Music:** pick or upload a song. The volume is set by you, and the music is lowered automatically when someone talks.
- **✨ Do it for me:** fills all three in automatically (Whisper captions, whoosh at the start, riser and impact on the loudest moment, a song from your music folder).

**Reaction-aware edits (live clips with face reactions):** the render punches into the facecam on the streamer's reaction, holds a short freeze frame on a shocked face, and shakes on a scare. Silent pauses (no speech, quiet game) are shortened, but never near the reaction. The auto sound design matches the reaction: riser + impact on shock, bass drop on a scare, soft pop on a laugh, and a fail sting after "no no no" or "bruh". Songs whose file name says the mood ("funny …", "tense …", "dark …") are picked for matching clips. Turn the edits off with `effects: { reactionEdits: false, cutDeadAir: false }`.

Edits always render from the original clip (kept in `.originals/`), so you can change them later or **Restore original**. To have this done automatically for every new clip, turn on **Auto-enhance new clips** in Autopilot. That sets `"enhance": { "auto": true, "subtitles": true, "sfx": true, "music": true }` in the config. Your own sounds and songs live in `assets/sfx` and `assets/music`. Only use music you have the rights to.

Output lands in `clips/<channel>/vod-<id>/`:

| file | what |
|---|---|
| `01-<title>.mp4` | 1080×1920, H.264/AAC (auto GPU or CPU), −14 LUFS |
| `01-<title>.srt` | sidecar subtitles (when source VTT/SRT or opt-in Whisper is used) |
| `01-<title>.txt` | post caption with credit + hashtags |
| `clips.json` | every clip with timestamps, score, *why* it was picked, VOD link |

## Viral short style (Shorts / TikTok / Reels)

Set `"style": "viral"` in `defaults` or on a channel, pick **Clip style → Viral short** in Live or Settings, or pass `--style viral`:

- **50/50 split:** the facecam fills the top half and gameplay fills the bottom half, so the reaction reads at a glance.
- **9–20s tight cuts:** about 5s of setup, then the clip holds only while the streamer is still reacting (face or voice) and ends about a second after. Live still captures 45s+ to find the moment in.
- **Captions:** 1–2 words at a time on the seam between the panes, in tall Impact with a yellow pop. Swears are masked (`F*CK`). A `*SHOCKED*` / `*LAUGHING*` cue appears in silent beats when the face reacts.
- **Clean frame:** no header banner, hook box, progress bar or watermark.
- **Shorts title** on the first line of the `.txt`: `Agent00: "You F*cked Your Son" In GTA 6! 😱💀`. Title Case, two emojis, no hashtags (those stay in the description lines below it).

It's a preset: anything you set yourself (`header`, `targetLen`, `splitRatio`, `captionStyle`, effects…) still wins, so remove those from `defaults` if you want the preset's values.

## Zero-AI by default

Everything runs in Node.js + FFmpeg with **no Python, no LLMs, and no cloud APIs** required:

1. **Deterministic highlight picking:** Viewer clips (weighted by views) + chat speed spike + chat hype regex + FFmpeg audio loudness z-scores. Same VOD → same clips.
2. **Preset & category-based layout:** Configure per-channel `cam: { x, y, w }` in `clipsnipe.config.json` (streamers rarely move their webcam). Full-cam categories like `Just Chatting` / `IRL` automatically use `full` crop without OpenCV.
3. **Source captions (no Whisper):** For YouTube (`yt-dlp`) or local files with a sibling `.vtt`/`.srt`, ClipSnipe parses existing subtitles directly into word-synced ASS/SRT. For Twitch VODs, it skips ASR by default so TikTok/Shorts/Reels can apply native captions.

**Face reactions (live, optional):** with MediaPipe installed (`npm run setup:python`), the live sniper reads the streamer's facecam (laughing, jaw drop, yelling, head jerks), compared with that streamer's normal face. A visible reaction counts like a spoken one in the quality gate and rating, and the trim is centred on it. It is only used when the facecam position is known (detected, `cam` preset, or a camera-only category), so game characters never count. Turn it off with `faceReactions: false`. `npm run face:eval` checks the face score against your own ratings in `clips/face-labels.json`.

Want local Whisper or OpenCV facecam detection anyway? Install `npm run setup:python` and opt in with `--whisper` or `--detect-cam` (or set `subtitles: "whisper"` / `detectFacecam: true` in config).

## Hands-off automation

Create `clipsnipe.config.json` via `npm run init` (see [clipsnipe.config.example.json](clipsnipe.config.example.json)):

- **Per-channel presets:** Individual `cam`, `layout`, `count`, `minScore`, `allowGames`, `skipGames`, and `cooldownMin`.
- **Post-stream cooldown (`--cooldown 20`):** Waits 20 minutes after a VOD ends so community clips have time to accumulate before scoring.
- **Quality gate (`--min-score 0.25`):** Skips quiet VODs instead of rendering weak clips.
- **Retention cleanup (`--retention-days 14`):** Automatically deletes old clip folders after each watch pass.
- **Delivery hooks:**
  - `--discord-webhook URL` — posts each clip (with MP4 attached if ≤ 24 MB) to Discord for quick review/posting.
  - `--webhook URL` — sends JSON `clip.created` and `vod.completed` events to n8n / Make / Zapier / Postiz.
  - `--on-clip "node upload-short.js"` — runs any uploader script per clip with `CLIPSNIPE_FILE`, `CLIPSNIPE_TXT`, `CLIPSNIPE_TITLE`, `CLIPSNIPE_CHANNEL`, etc.
- **Hardware acceleration + concurrency:** Auto-detects `h264_nvenc`, `h264_qsv`, `h264_amf`, or `h264_videotoolbox` (falling back to `libx264`) and renders `--concurrency 2` clips in parallel.

### Scheduling on Windows (Task Scheduler)

Instead of leaving a terminal open, schedule `npm run watch -- --once` every 15 minutes:

```powershell
schtasks /Create /TN "ClipSnipeWatch" /SC MINUTE /MO 15 /TR "cmd /c cd /d C:\Users\chume\projects2025\ClipSnipe && npm run watch -- --once"
```

## Notes

- Uses Twitch's public web endpoints (same as the website). Sub-only VODs can't be downloaded.
- Non-Twitch URLs (YouTube etc.) need [yt-dlp](https://github.com/yt-dlp/yt-dlp) on PATH.
- Only post clips you have the rights or the streamer's permission to use.

## Accounts (Firebase)

Sign-in uses Firebase Authentication. Without `firebase.config.json` the app runs as a single-user developer build (the server says so at start).

1. Create a project at https://console.firebase.google.com.
2. **Authentication → Sign-in method:** enable **Email/Password** and **Google**.
3. **Authentication → Settings → Authorized domains:** add `127.0.0.1` (needed for Google sign-in; `localhost` is there by default).
4. **Project settings → Your apps → Add app → Web**, then copy the config values into `firebase.config.json` (see `firebase.config.example.json`). These values are public by design; no secret keys are needed.
5. Restart the app. Every page, API call and clip now requires signing in.

How it works: the page signs in with Firebase, then sends the Firebase ID token to the local server. The server checks it against Google's public signing keys and sets its own signed, HttpOnly session cookie (14 days, secret in `.rovekt/session-secret`, never commit it). The server also refuses requests from other websites (Origin check) and from other host names (DNS-rebinding check).
