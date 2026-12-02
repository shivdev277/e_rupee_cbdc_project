import { useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import { createFrameCollector } from "../offline/qr";
import { Icon } from "./ui";

/* Finds a QR code in an image/video frame, scaled down to keep it fast. */
function decodeFrom(source, width, height, canvas, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const found = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "dontInvert" });
  return found ? found.data : null;
}

/*
 * Scans a QR code three ways, best first:
 *   1. live camera (needs HTTPS and camera permission),
 *   2. a photo taken with the phone's camera app (works without live access),
 *   3. pasting the code as text (laptops, or when cameras won't cooperate).
 * Multi-part payments are collected frame by frame, in any order.
 */
export default function Scanner({ title, hint, onResult, onClose, offline = false }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const collectorRef = useRef(createFrameCollector());
  const doneRef = useRef(false);
  const onResultRef = useRef(onResult);
  const [camera, setCamera] = useState("starting"); // starting | live | unavailable
  const [progress, setProgress] = useState(null);
  const [message, setMessage] = useState("");
  const [pasted, setPasted] = useState("");

  useEffect(() => {
    onResultRef.current = onResult;
  }, [onResult]);

  function handle(text) {
    if (doneRef.current || !text) return;
    const r = collectorRef.current.add(text.trim());
    if (r.total > 1) setProgress(r);
    if (r.done) {
      doneRef.current = true;
      onResultRef.current(r.code);
    }
  }

  // Live camera loop
  useEffect(() => {
    let stream;
    let timer;
    let cancelled = false;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setCamera("unavailable");
      return undefined;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
      .then((s) => {
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const video = videoRef.current;
        video.srcObject = s;
        video.play().catch(() => {});
        setCamera("live");
        const tick = () => {
          if (cancelled || doneRef.current) return;
          if (video.readyState >= 2) {
            handle(decodeFrom(video, video.videoWidth, video.videoHeight, canvasRef.current, 720));
          }
          timer = setTimeout(tick, 120);
        };
        tick();
      })
      .catch(() => setCamera("unavailable"));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handlePhoto(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const bitmap = await createImageBitmap(file);
      const text = decodeFrom(bitmap, bitmap.width, bitmap.height, canvasRef.current, 1400);
      if (text) {
        setMessage("");
        handle(text);
      } else {
        setMessage("No QR code found in that photo. Fill the frame with the code and try again.");
      }
    } catch {
      setMessage("Couldn't read that photo.");
    }
  }

  return (
    <div className="scanner" role="dialog" aria-label={title}>
      <div className="scanner-head">
        <strong>{title}</strong>
        <button type="button" className="scanner-close" onClick={onClose} aria-label="Close scanner">
          <Icon name="x" size={18} />
        </button>
      </div>

      <div className="scanner-view">
        <video ref={videoRef} playsInline muted className={camera === "live" ? "" : "hidden"} />
        {camera === "live" && <div className="scanner-guide" aria-hidden="true" />}
        {camera === "starting" && <p className="scanner-note">Starting camera…</p>}
        {camera === "unavailable" && (
          <p className="scanner-note">
            Live camera isn't available here
            {!window.isSecureContext ? " (the page needs HTTPS)" : " (permission denied)"}. Take a photo of the
            code instead.
          </p>
        )}
      </div>
      <canvas ref={canvasRef} className="hidden" />

      {hint && <p className="scanner-hint">{hint}</p>}
      {progress && progress.total > 1 && (
        <div className="scanner-progress">
          <div className="scanner-bar">
            <span style={{ width: `${(progress.got / progress.total) * 100}%` }} />
          </div>
          Part {progress.got} of {progress.total}: keep the camera on the code
        </div>
      )}
      {message && <p className="scanner-error">{message}</p>}

      <div className="scanner-actions">
        <label className="btn outline small scanner-photo">
          <Icon name="qr" size={14} />
          Take a photo instead
          <input type="file" accept="image/*" capture="environment" onChange={handlePhoto} />
        </label>
        {offline && (
          <p className="scanner-hint">
            You're offline: prefer the live camera. Opening the camera app makes some phones reload this
            page, which can't load again until you're back online.
          </p>
        )}
        <details className="scanner-paste">
          <summary>Paste a code</summary>
          <textarea
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder="ER1:… or ERA1:…"
            rows={3}
            aria-label="Paste a payment or receive code"
          />
          <button type="button" className="btn gold small" onClick={() => handle(pasted)} disabled={!pasted.trim()}>
            Use this code
          </button>
        </details>
      </div>
    </div>
  );
}
