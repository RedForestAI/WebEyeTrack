import { useEffect, useRef, useState } from "react";

// Records the reference clip used for replay benchmarks. A dot moves through
// fixed screen positions while recording, so the clip has varied gaze and a
// known target trajectory (saved as JSON next to the video).

export const RECORD_TARGETS: [number, number][] = [
  [0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9],
  [0.5, 0.1], [0.9, 0.5], [0.5, 0.9], [0.1, 0.5], [0.3, 0.3],
  [0.7, 0.7], [0.5, 0.5],
];
const DWELL_MS = 2500;

export interface RecordedClip {
  url: string;
  blob: Blob;
  mimeType: string;
  trajectory: { start: number; end: number; x: number; y: number }[]; // seconds in the clip
}

function pickMime(): string {
  const options = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  return options.find((m) => (window as any).MediaRecorder?.isTypeSupported?.(m)) ?? "";
}

export default function Recorder({ onDone, onCancel }: { onDone: (c: RecordedClip) => void; onCancel: () => void }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [idx, setIdx] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    let stream: MediaStream | null = null;
    let cancelled = false;

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 }, facingMode: "user" },
          audio: false,
        });
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        await new Promise((r) => setTimeout(r, 1500));
        const mimeType = pickMime();
        const rec = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined);
        const chunks: Blob[] = [];
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
        rec.start(1000);
        const t0 = performance.now();
        const trajectory: RecordedClip["trajectory"] = [];
        for (let i = 0; i < RECORD_TARGETS.length && !cancelled; i++) {
          setIdx(i);
          const start = (performance.now() - t0) / 1000;
          await new Promise((r) => setTimeout(r, DWELL_MS));
          trajectory.push({ start, end: (performance.now() - t0) / 1000, x: RECORD_TARGETS[i][0], y: RECORD_TARGETS[i][1] });
        }
        rec.stop();
        await stopped;
        if (cancelled) return;
        const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "video/webm" });
        onDone({ url: URL.createObjectURL(blob), blob, mimeType: blob.type, trajectory });
      } catch (e) {
        setError(String(e));
      } finally {
        stream?.getTracks().forEach((t) => t.stop());
      }
    })();
    return () => { cancelled = true; };
  }, [onDone]);

  const target = idx >= 0 ? RECORD_TARGETS[idx] : null;
  return (
    <div className="fixed inset-0 z-50 bg-neutral-900 text-white">
      <video ref={videoRef} muted playsInline className="absolute bottom-2 right-2 w-40 opacity-60" />
      <div className="absolute top-3 left-0 right-0 text-center text-sm text-white/80">
        {error
          ? `Recording failed: ${error}`
          : idx < 0
            ? "Starting camera… sit as you normally would."
            : `Recording ${idx + 1}/${RECORD_TARGETS.length}: follow the dot with your eyes.`}
      </div>
      {target && (
        <div
          className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full bg-emerald-400"
          style={{ left: `${target[0] * 100}%`, top: `${target[1] * 100}%` }}
        />
      )}
      <button onClick={onCancel} className="absolute bottom-3 left-3 rounded border border-white/30 px-3 py-1 text-sm">
        Cancel
      </button>
    </div>
  );
}
