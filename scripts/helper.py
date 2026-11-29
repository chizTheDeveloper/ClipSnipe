"""
Optional local helpers for ClipSnipe (no cloud, no API keys).

  python helper.py check
  python helper.py transcribe <audio.wav> [--model small] [--language en]
  python helper.py faces <frame1.jpg> [frame2.jpg ...]
  python helper.py expressions <video.mp4> [--fps 5] [--cam x,y,w,h] [--start s] [--end s]
  python helper.py textbands <video.mp4> [--fps 2]

Install:  python -m pip install -r requirements.txt
All output is JSON on stdout.
"""
import json
import os
import sys

# the app passes its writable assets folder (installed app: %APPDATA%/Rovekt/data/assets)
ASSETS_DIR = os.environ.get("CLIPSNIPE_ASSETS") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets")

def cmd_check():
    out = {"whisper": False, "opencv": False, "face": False}
    try:
        import mediapipe  # noqa: F401
        out["face"] = True
    except Exception:
        pass
    try:
        import faster_whisper  # noqa: F401
        out["whisper"] = True
    except Exception:
        pass
    try:
        import cv2  # noqa: F401
        out["opencv"] = True
    except Exception:
        pass
    print(json.dumps(out))


def cmd_transcribe(args):
    from faster_whisper import WhisperModel

    path = args[0]
    model_name = "small"
    language = None
    if "--model" in args:
        model_name = args[args.index("--model") + 1]
    if "--language" in args:
        language = args[args.index("--language") + 1]

    import os

    # GPU if it actually works (CUDA + cuBLAS/cuDNN installed), otherwise CPU int8.
    # Errors from a broken CUDA setup only surface while decoding, so the fallback wraps the whole run.
    preferred = os.environ.get("CLIPSNIPE_WHISPER_DEVICE", "auto")
    attempts = [(preferred, "default"), ("cpu", "int8")] if preferred != "cpu" else [("cpu", "int8")]
    last_err = None
    for device, compute_type in attempts:
        try:
            model = WhisperModel(model_name, device=device, compute_type=compute_type)
            segments, info = model.transcribe(
                path,
                language=language,
                word_timestamps=True,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 300},
                condition_on_previous_text=False,
            )
            words = []
            for seg in segments:
                for w in seg.words or []:
                    text = w.word.strip()
                    if text:
                        words.append({"s": round(w.start, 2), "e": round(w.end, 2), "w": text, "p": round(w.probability, 2)})
            print(json.dumps({"language": info.language, "device": device, "words": words}, ensure_ascii=False))
            return
        except Exception as err:  # noqa: BLE001
            last_err = err
            print(f"whisper on {device} failed: {err}", file=sys.stderr)
    raise last_err


YUNET_URL = (
    "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/"
    "face_detection_yunet/face_detection_yunet_2023mar.onnx"
)


def yunet_model_path():
    """OpenCV's YuNet face model (~230 KB), fetched once into assets/models. None if unavailable."""
    import os

    path = os.path.join(ASSETS_DIR, "models", "face_detection_yunet_2023mar.onnx")
    if os.path.exists(path) and os.path.getsize(path) > 100_000:
        return path
    try:
        import urllib.request

        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".part"
        urllib.request.urlretrieve(YUNET_URL, tmp)
        if os.path.getsize(tmp) > 100_000:
            os.replace(tmp, path)
            return path
        os.remove(tmp)
    except Exception as err:  # offline etc. → Haar fallback
        print(f"yunet download failed: {err}", file=sys.stderr)
    return None


def cmd_faces(paths):
    """Faces per frame as normalized [x, y, w, h]. YuNet handles streamers in headsets / glasses / at an angle,
    which the old Haar frontal cascade misses; Haar stays as the fallback."""
    import cv2

    model = yunet_model_path() if hasattr(cv2, "FaceDetectorYN") else None
    detector = None
    cascade = None
    if model:
        detector = cv2.FaceDetectorYN.create(model, "", (320, 320), score_threshold=0.75, nms_threshold=0.3, top_k=50)
    else:
        cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    frames = []
    for p in paths:
        img = cv2.imread(p)
        if img is None:
            frames.append([])
            continue
        h, w = img.shape[:2]
        if detector is not None:
            # detect on a ≤1280px copy for speed; boxes are normalized anyway
            scale = min(1.0, 1280 / max(w, h))
            small = cv2.resize(img, (int(w * scale), int(h * scale))) if scale < 1 else img
            sh, sw = small.shape[:2]
            detector.setInputSize((sw, sh))
            _, found = detector.detect(small)
            boxes = []
            for f in found if found is not None else []:
                x, y, fw, fh = (float(v) for v in f[:4])
                if fw * fh <= 0:
                    continue
                boxes.append([max(0.0, x / sw), max(0.0, y / sh), fw / sw, fh / sh])
            frames.append(boxes)
        else:
            gray = cv2.equalizeHist(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY))
            min_side = max(24, int(min(w, h) * 0.04))
            found = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=6, minSize=(min_side, min_side))
            frames.append([[x / w, y / h, fw / w, fh / h] for (x, y, fw, fh) in found])
    print(json.dumps({"frames": frames}))


FACE_LANDMARKER_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
)

# the blendshapes that carry reactions (laughing, shock, shouting); the rest is mostly lip-sync noise
REACTION_SHAPES = [
    "jawOpen",
    "mouthSmileLeft",
    "mouthSmileRight",
    "browInnerUp",
    "browOuterUpLeft",
    "browOuterUpRight",
    "eyeWideLeft",
    "eyeWideRight",
    "cheekSquintLeft",
    "cheekSquintRight",
    "mouthFunnel",
]


def face_landmarker_path():
    """MediaPipe's Face Landmarker bundle (~3.7 MB), fetched once into assets/models. None if unavailable."""
    import os

    path = os.path.join(ASSETS_DIR, "models", "face_landmarker.task")
    if os.path.exists(path) and os.path.getsize(path) > 1_000_000:
        return path
    try:
        import urllib.request

        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".part"
        urllib.request.urlretrieve(FACE_LANDMARKER_URL, tmp)
        if os.path.getsize(tmp) > 1_000_000:
            os.replace(tmp, path)
            return path
        os.remove(tmp)
    except Exception as err:  # noqa: BLE001
        print(f"face landmarker download failed: {err}", file=sys.stderr)
    return None


def cmd_expressions(args):
    """Per-sample facial blendshapes of the streamer in a video.

      expressions <video> [--fps 5] [--cam x,y,w,h] [--start s] [--end s]

    --cam limits the search to the facecam region (normalized), which keeps game characters out.
    Without it, the streamer is the face that is largest and stays in the same place; faces elsewhere
    (NPCs, cutscene close-ups) are dropped. Output: {"fps", "duration", "samples": [{t, box?, bs?}]},
    where samples without a usable face have no "bs".
    """
    import cv2
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision

    path = args[0]
    fps = float(args[args.index("--fps") + 1]) if "--fps" in args else 5.0
    cam = [float(v) for v in args[args.index("--cam") + 1].split(",")] if "--cam" in args else None
    start = float(args[args.index("--start") + 1]) if "--start" in args else 0.0
    end = float(args[args.index("--end") + 1]) if "--end" in args else None

    yunet = yunet_model_path()
    lm_path = face_landmarker_path()
    if not yunet or not lm_path:
        raise RuntimeError("face models unavailable (offline?)")
    detector = cv2.FaceDetectorYN.create(yunet, "", (320, 320), score_threshold=0.7, nms_threshold=0.3, top_k=20)
    landmarker = vision.FaceLandmarker.create_from_options(
        vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=lm_path),
            running_mode=vision.RunningMode.IMAGE,
            num_faces=1,
            output_face_blendshapes=True,
            min_face_detection_confidence=0.3,
        )
    )

    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError(f"cannot open {path}")
    src_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    frame_count = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    duration = frame_count / src_fps if frame_count else None
    if start > 0:
        cap.set(cv2.CAP_PROP_POS_MSEC, start * 1000)
    step = 1.0 / max(0.5, fps)

    # pass 1: candidate faces per sample (normalized to the full frame)
    raw = []  # (t, frame_bgr_or_None, [boxes])
    next_t = start
    idx = int(round(start * src_fps))
    while True:
        t = idx / src_fps
        if end is not None and t > end:
            break
        if t + 1e-6 < next_t:
            if not cap.grab():
                break
            idx += 1
            continue
        ok, frame = cap.read()
        if not ok:
            break
        idx += 1
        next_t += step
        H, W = frame.shape[:2]
        ox, oy, region = 0, 0, frame
        if cam:
            x0, y0 = int(cam[0] * W), int(cam[1] * H)
            x1, y1 = int((cam[0] + cam[2]) * W), int((cam[1] + cam[3]) * H)
            region = frame[max(0, y0) : min(H, y1), max(0, x0) : min(W, x1)]
            ox, oy = max(0, x0), max(0, y0)
        rh, rw = region.shape[:2]
        if rh < 16 or rw < 16:
            raw.append((round(t, 2), None, []))
            continue
        scale = min(1.0, 960 / max(rw, rh))
        small = cv2.resize(region, (int(rw * scale), int(rh * scale))) if scale < 1 else region
        sh, sw = small.shape[:2]
        detector.setInputSize((sw, sh))
        _, found = detector.detect(small)
        faces = []  # (normalized box, 256px square crop around it) — crops, not frames, to keep memory small
        for f in found if found is not None else []:
            bx, by, bw, bh = (float(v) / scale for v in f[:4])
            if bw * bh <= 0:
                continue
            box = [(bx + ox) / W, (by + oy) / H, bw / W, bh / H]
            cx, cy = bx + ox + bw / 2, by + oy + bh / 2
            side = max(bw, bh) * 1.8
            x0, y0 = int(cx - side / 2), int(cy - side / 2)
            x1, y1 = int(x0 + side), int(y0 + side)
            crop = frame[max(0, y0) : min(H, y1), max(0, x0) : min(W, x1)]
            if crop.size == 0:
                continue
            # pad back to square when the face sits at the frame edge, so the landmarker sees it centred
            pad = [max(0, -y0), max(0, y1 - H), max(0, -x0), max(0, x1 - W)]
            if any(pad):
                crop = cv2.copyMakeBorder(crop, *pad, cv2.BORDER_CONSTANT, value=(0, 0, 0))
            faces.append((box, cv2.resize(crop, (256, 256))))
        raw.append((round(t, 2), faces))
    cap.release()

    # pass 2: lock onto the streamer = the face position that is big and shows up most often
    def center(b):
        return (b[0] + b[2] / 2, b[1] + b[3] / 2)

    anchor = None
    best = -1.0
    for cand in (box for _, fs in raw for box, _ in fs):
        cx, cy = center(cand)
        votes = 0.0
        for _, fs in raw:
            for b, _ in fs:
                bx, by = center(b)
                if abs(bx - cx) < cand[2] and abs(by - cy) < cand[3]:
                    votes += b[2] * b[3]  # bigger faces at that spot count more
                    break
        if votes > best:
            best, anchor = votes, cand

    samples = []
    for t, fs in raw:
        s = {"t": t}
        pick = None
        if anchor is not None:
            ax, ay = center(anchor)
            near = [f for f in fs if abs(center(f[0])[0] - ax) < anchor[2] * 1.5 and abs(center(f[0])[1] - ay) < anchor[3] * 1.5]
            if near:
                pick = max(near, key=lambda f: f[0][2] * f[0][3])
        if pick is not None:
            box, crop = pick
            img = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
            res = landmarker.detect(img)
            s["box"] = [round(v, 4) for v in box]
            if res.face_blendshapes:
                cats = {c.category_name: c.score for c in res.face_blendshapes[0]}
                s["bs"] = {k: round(float(cats.get(k, 0.0)), 3) for k in REACTION_SHAPES}
        samples.append(s)
    landmarker.close()
    print(json.dumps({"fps": fps, "duration": duration, "samples": samples}))


def text_lines_in_frame(gray):
    """Bright, caption-shaped text lines in the lower part of one grayscale frame.

    Catches game cutscene subtitles (small light text) and a streamer's own live-caption overlay (big bold words).
    Returns normalized [x, y, w, h] boxes. Glyph-sized bright shapes are chained into a line when they share a
    baseline and height, so stray edges, cables and road markings (not glyph-shaped) never join a line. Lines must be
    centred, or span most of the frame (a 9:16 crop cuts a 16:9 subtitle off at both sides). Corner overlays (chat
    boxes, HUD) fail the centre rule; one-off scene text is filtered later by needing the same row over time.
    """
    import cv2
    import numpy as np

    H, W = gray.shape[:2]
    y0, y1 = int(H * 0.55), int(H * 0.985)
    x0, x1 = int(W * 0.03), int(W * 0.97)
    roi = gray[y0:y1, x0:x1]
    k = max(9, int(H * 0.025)) | 1
    tophat = cv2.morphologyEx(roi, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (k, k)))
    mask = ((tophat > 40) & (roi > 140)).astype(np.uint8)
    n, _, st, _ = cv2.connectedComponentsWithStats(mask, 8)
    glyphs = []
    for i in range(1, n):
        x, y, w, h, area = (int(v) for v in st[i])
        if h < H * 0.006 or h > H * 0.07 or w > 6 * h or area < 0.12 * w * h:
            continue
        glyphs.append((x, y, w, h))
    glyphs.sort()
    parent = list(range(len(glyphs)))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a in range(len(glyphs)):
        xa, ya, wa, ha = glyphs[a]
        for b in range(a + 1, len(glyphs)):
            xb, yb, wb, hb = glyphs[b]
            mh = max(ha, hb)
            if xb - (xa + wa) > 1.3 * mh:
                break
            # same baseline (bottoms align; descenders/punctuation allowed some slack) and similar height
            if abs((ya + ha) - (yb + hb)) < 0.45 * mh and max(ha, hb) < 2.6 * min(ha, hb):
                parent[find(b)] = find(a)
    groups = {}
    for i, g in enumerate(glyphs):
        groups.setdefault(find(i), []).append(g)
    boxes = []
    for gs in groups.values():
        if len(gs) < 3:
            continue
        lx = min(g[0] for g in gs)
        rx = max(g[0] + g[2] for g in gs)
        ty = min(g[1] for g in gs)
        by = max(g[1] + g[3] for g in gs)
        w, h = rx - lx, by - ty
        hm = sorted(g[3] for g in gs)[len(gs) // 2]
        if w < W * 0.05 or w < 3 * hm or h > 2.2 * hm:
            continue
        cx = (x0 + lx + w / 2) / W
        spans = w > (x1 - x0) * 0.6 and (lx < W * 0.05 or rx > (x1 - x0) - W * 0.05)
        if abs(cx - 0.5) > 0.15 and not spans:
            continue
        boxes.append([(x0 + lx) / W, (y0 + ty) / H, w / W, h / H])
    return boxes


def cmd_textbands(args):
    """Per-sample text-line boxes for a video: {fps, duration, samples: [{t, boxes}]}. Sampled at --fps (default 2)."""
    import cv2

    path = args[0]
    fps = float(args[args.index("--fps") + 1]) if "--fps" in args else 2.0
    cap = cv2.VideoCapture(path)
    src_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration = total / src_fps if total else 0.0
    step = max(1, int(round(src_fps / fps)))
    samples = []
    idx = 0
    while True:
        ok = cap.grab()
        if not ok:
            break
        if idx % step == 0:
            ok, frame = cap.retrieve()
            if ok:
                h, w = frame.shape[:2]
                scale = 540.0 / min(w, h)
                small = cv2.resize(frame, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
                gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                boxes = text_lines_in_frame(gray)
                samples.append({"t": round(idx / src_fps, 2), "boxes": [[round(v, 4) for v in b] for b in boxes]})
        idx += 1
    cap.release()
    print(json.dumps({"fps": fps, "duration": duration, "samples": samples}))


def main():
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    cmd, rest = sys.argv[1], sys.argv[2:]
    if cmd == "check":
        cmd_check()
    elif cmd == "transcribe":
        cmd_transcribe(rest)
    elif cmd == "faces":
        cmd_faces(rest)
    elif cmd == "expressions":
        cmd_expressions(rest)
    elif cmd == "textbands":
        cmd_textbands(rest)
    else:
        print(f"unknown command {cmd}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
