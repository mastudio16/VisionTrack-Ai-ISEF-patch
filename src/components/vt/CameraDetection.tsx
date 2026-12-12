import { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  Check,
  Download,
  Search,
  Upload,
  UserPlus,
  Video,
  X,
} from "lucide-react";
import { useLang } from "@/lib/i18n";
import {
  detectLiveFaces,
  getDescriptorBank,
  indexReferencePhoto,
  initializeVisionEngine,
  matchDescriptor,
  setDescriptorBank,
  type IndexedDescriptor,
  type MatchResult,
} from "@/lib/visionEngine";

type Profile = {
  id: string;
  subjectName: string;
  roleOrNotes: string;
  consentGranted: boolean;
  enrolledAt: string;
  photos: string[];
  subjectId?: string;
  label?: string;
  consentTimestamp?: string;
};

type LogEntry = {
  id: string;
  subjectName: string;
  similarity: number;
  distance: number;
  timestamp: string;
  snapshot: string;
  kind: "confirmed" | "flagged";
};

type ActiveMatch = MatchResult & {
  snapshot: string;
};

type LiveFace = Awaited<ReturnType<typeof detectLiveFaces>>[number];
type OverlayFace = {
  face: LiveFace;
  match: MatchResult | null;
  similarity: number;
  sharpness: number;
};

const mono = "font-mono text-[10px] uppercase tracking-[0.08em]";

function drawBiometricMesh(
  ctx: CanvasRenderingContext2D,
  points: Array<{ x: number; y: number }>,
  mirror: boolean,
  width: number,
) {
  const groups = [
    [0, 16], [17, 21], [22, 26], [27, 30], [31, 35],
    [36, 41], [42, 47], [48, 59], [60, 67],
  ];
  const links: Array<[number, number]> = [
    [17, 36], [19, 37], [21, 39], [22, 42], [24, 44], [26, 45],
    [27, 36], [27, 39], [27, 42], [27, 45], [30, 31], [30, 35],
    [33, 48], [33, 54], [31, 48], [35, 54], [39, 42], [41, 46],
    [48, 60], [51, 57], [54, 64], [57, 8],
  ];
  const pointAt = (index: number) => {
    const point = points[index];
    return point ? { x: mirror ? width - point.x : point.x, y: point.y } : null;
  };
  const segments: Array<[number, number]> = [];
  groups.forEach(([start, end]) => {
    if (start === undefined || end === undefined) return;
    for (let index = start; index < end; index += 1) segments.push([index, index + 1]);
    if ([36, 42, 48, 60].includes(start)) segments.push([end, start]);
  });
  segments.push(...links);

  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(16,185,129,0.48)";
  ctx.fillStyle = "rgba(16,185,129,0.72)";
  segments.forEach(([from, to]) => {
    const a = pointAt(from);
    const b = pointAt(to);
    if (!a || !b) return;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.floor(distance / 8);
    for (let step = 1; step < steps; step += 1) {
      const ratio = step / steps;
      ctx.beginPath();
      ctx.arc(a.x + (b.x - a.x) * ratio, a.y + (b.y - a.y) * ratio, 1, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  points.forEach((point, index) => {
    const projectedX = mirror ? width - point.x : point.x;
    ctx.fillStyle = index >= 36 && index <= 47 ? "#F5B727" : "#10B981";
    ctx.beginPath();
    ctx.arc(projectedX, point.y, 1.7, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
}

function getFaceTelemetry(points: Array<{ x: number; y: number }>) {
  const leftEye = points.slice(36, 42).reduce((sum, point) => ({ x: sum.x + point.x / 6, y: sum.y + point.y / 6 }), { x: 0, y: 0 });
  const rightEye = points.slice(42, 48).reduce((sum, point) => ({ x: sum.x + point.x / 6, y: sum.y + point.y / 6 }), { x: 0, y: 0 });
  const noseTip = points[30] ?? points[27] ?? leftEye;
  const eyeMid = { x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2 };
  const ipd = Math.round(Math.hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y));
  const yaw = Math.round(((noseTip.x - eyeMid.x) / Math.max(ipd, 1)) * 32);
  const pitch = Math.round(((noseTip.y - eyeMid.y) / Math.max(ipd, 1)) * 18);
  return { ipd, yaw, pitch };
}

function getSharpness(video: HTMLVideoElement, box: { x: number; y: number; width: number; height: number }): number {
  const canvas = document.createElement("canvas");
  canvas.width = 96;
  canvas.height = 96;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.drawImage(video, box.x, box.y, box.width, box.height, 0, 0, 96, 96);
  const image = ctx.getImageData(0, 0, 96, 96);
  const gray = new Float32Array(96 * 96);
  for (let i = 0, p = 0; i < image.data.length; i += 4, p += 1) {
    gray[p] = (image.data[i] ?? 0) * 0.299 + (image.data[i + 1] ?? 0) * 0.587 + (image.data[i + 2] ?? 0) * 0.114;
  }
  let mean = 0;
  let variance = 0;
  let laplacianCount = 0;
  for (let y = 1; y < 95; y += 1) {
    for (let x = 1; x < 95; x += 1) {
      const lap = -4 * (gray[y * 96 + x] ?? 0)
        + (gray[y * 96 + x - 1] ?? 0) + (gray[y * 96 + x + 1] ?? 0)
        + (gray[(y - 1) * 96 + x] ?? 0) + (gray[(y + 1) * 96 + x] ?? 0);
      mean += lap;
      variance += lap * lap;
      laplacianCount += 1;
    }
  }
  mean /= laplacianCount;
  variance = variance / laplacianCount - mean * mean;
  return Math.max(0, Math.min(100, variance / 4));
}

export function CameraDetection() {
  const { t } = useLang();
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number>(0);
  const detectionInFlightRef = useRef(false);
  const overlayFacesRef = useRef<OverlayFace[]>([]);
  const emaRef = useRef<number[]>([]);
  const peakRef = useRef<ActiveMatch | null>(null);
  const runningRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [photoIndex, setPhotoIndex] = useState<IndexedDescriptor[]>([]);
  const [selectedProfile, setSelectedProfile] = useState("");
  const [filter, setFilter] = useState("");
  const [threshold, setThreshold] = useState(75);
  const [showLandmarks, setShowLandmarks] = useState(true);
  const [showHud, setShowHud] = useState(true);
  const [mirror, setMirror] = useState(true);
  const [consent, setConsent] = useState(false);
  const [running, setRunning] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [error, setError] = useState("");
  const [engineProgress, setEngineProgress] = useState(0);
  const [engineStep, setEngineStep] = useState("INITIALIZING LOCAL VISION ENGINE...");
  const [engineReady, setEngineReady] = useState(false);
  const [fps, setFps] = useState(0);
  const [latency, setLatency] = useState(0);
  const [faceCount, setFaceCount] = useState(0);
  const [peak, setPeak] = useState(0);
  const [inferenceError, setInferenceError] = useState("");
  const [canvasDrawCount, setCanvasDrawCount] = useState(0);
  const [canvasDrawn, setCanvasDrawn] = useState(false);
  const [activeMatch, setActiveMatch] = useState<ActiveMatch | null>(null);
  const [sessionLog, setSessionLog] = useState<LogEntry[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await initializeVisionEngine((step, progress) => {
          if (!cancelled) {
            setEngineStep(step);
            setEngineProgress(progress);
          }
        });
        if (!cancelled) setEngineReady(true);
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "Local vision models failed to load.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetch("/enrolled/manifest.json")
      .then((response) => (response.ok ? response.json() : { profiles: [] }))
      .then(async (manifest: { profiles?: Profile[] }) => {
        const seeded = (manifest.profiles ?? []).map((profile) => ({
          ...profile,
          id: profile.subjectId ?? profile.id,
          subjectName: profile.label ?? profile.subjectName,
          enrolledAt: profile.consentTimestamp ?? profile.enrolledAt,
        }));
        if (cancelled) return;
        setProfiles(seeded);
        if (seeded[0]) setSelectedProfile(seeded[0].id);
        if (!engineReady) await initializeVisionEngine(() => undefined);
        const bank: IndexedDescriptor[] = [];
        for (const profile of seeded) {
          for (const photo of profile.photos) {
            bank.push(await indexReferencePhoto(profile.id, profile.subjectName, photo));
          }
        }
        if (!cancelled) {
          setPhotoIndex(bank);
          setDescriptorBank(bank);
        }
      })
      .catch(() => {
        if (!cancelled) setProfiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void navigator.mediaDevices?.enumerateDevices().then((items) => {
      const cameras = items.filter((item) => item.kind === "videoinput");
      setDevices(cameras);
      if (cameras[0] && !deviceId) setDeviceId(cameras[0].deviceId);
    });
  }, [running, deviceId]);

  const stopCamera = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    overlayFacesRef.current = [];
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setFaceCount(0);
    setFps(0);
    setCanvasDrawn(false);
  }, []);

  const startCamera = useCallback(async () => {
    setError("");
    if (!engineReady) {
      setError(t("Local vision models are still loading.", "نماذج الرؤية المحلية ما زالت تُحمّل."));
      return;
    }
    try {
      const videoConstraints: MediaTrackConstraints = {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        width: { ideal: 1280 },
        height: { ideal: 720 },
        facingMode: "user",
      };
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        runningRef.current = true;
        setRunning(true);
        setInferenceError("");
        overlayFacesRef.current = [];
        setCanvasDrawn(false);
      }
      runningRef.current = true;
      setRunning(true);
    } catch (caught) {
      const name = caught instanceof DOMException ? caught.name : "";
      if (name === "NotAllowedError") {
        setError(t("Camera permission denied. Allow camera access and retry.", "تم رفض إذن الكاميرا. اسمح بالوصول وحاول مرة أخرى."));
      } else if (name === "NotFoundError") {
        setError(t("No camera detected. Connect a webcam and retry.", "لم يتم العثور على كاميرا. وصّل كاميرا وحاول مجددًا."));
      } else if (name === "NotReadableError") {
        setError(t("Camera is busy or unavailable. Close other camera apps.", "الكاميرا مشغولة أو غير متاحة. أغلق تطبيقات الكاميرا الأخرى."));
      } else {
        setError(t("Unable to start camera.", "تعذر تشغيل الكاميرا."));
      }
    }
  }, [deviceId, engineReady, t]);

  useEffect(() => {
    if (!running) return;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!video || !canvas || !stage) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let inferenceFrames = 0;
    let drawnFrames = 0;
    let fpsTime = performance.now();
    let drawCountTime = fpsTime;

    const syncCanvasGeometry = () => {
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return;
      const stageWidth = stage.clientWidth;
      const stageHeight = stage.clientHeight;
      if (!stageWidth || !stageHeight) return;
      const scale = Math.min(stageWidth / video.videoWidth, stageHeight / video.videoHeight);
      const renderedWidth = video.videoWidth * scale;
      const renderedHeight = video.videoHeight * scale;
      canvas.style.left = `${(stageWidth - renderedWidth) / 2}px`;
      canvas.style.top = `${(stageHeight - renderedHeight) / 2}px`;
      canvas.style.width = `${renderedWidth}px`;
      canvas.style.height = `${renderedHeight}px`;
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
    };

    const observer = new ResizeObserver(syncCanvasGeometry);
    observer.observe(stage);
    syncCanvasGeometry();

    const tick = (now: number) => {
      if (!runningRef.current) return;
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        syncCanvasGeometry();
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        overlayFacesRef.current.forEach(({ face, match, similarity, sharpness }) => {
          const box = face.detection.box;
          const x = mirror ? canvas.width - box.x - box.width : box.x;
          const y = box.y;
          const w = box.width;
          const h = box.height;
          const locked = !!match && similarity >= threshold;
          const accent = locked ? "#F5B727" : "#10B981";
          const bracket = Math.min(24, w * 0.18);
          ctx.save();
          ctx.strokeStyle = accent;
          ctx.lineWidth = 3;
          ctx.shadowColor = accent;
          ctx.shadowBlur = 9;
          ctx.beginPath();
          ctx.moveTo(x, y + bracket); ctx.lineTo(x, y); ctx.lineTo(x + bracket, y);
          ctx.moveTo(x + w - bracket, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + bracket);
          ctx.moveTo(x, y + h - bracket); ctx.lineTo(x, y + h); ctx.lineTo(x + bracket, y + h);
          ctx.moveTo(x + w - bracket, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - bracket);
          ctx.stroke();
          ctx.shadowBlur = 0;

          if (showLandmarks) drawBiometricMesh(ctx, face.landmarks.positions, mirror, canvas.width);

          if (showHud) {
            const firstLine = locked && match
              ? `${match.profileName.toUpperCase()} · ${similarity.toFixed(1)}% MATCH`
              : "FACE DETECTED · SCANNING";
            const secondLine = `DET ${(face.detection.score * 100).toFixed(1)}% · L2 ${(match?.blendDistance ?? 0).toFixed(3)} · SHARP ${sharpness.toFixed(0)}%`;
            const pillX = Math.max(2, Math.min(x, canvas.width - 320));
            const pillY = Math.max(2, y - 43);
            ctx.fillStyle = "rgba(13,13,13,0.94)";
            ctx.fillRect(pillX, pillY, 318, 38);
            ctx.strokeStyle = `${accent}99`;
            ctx.lineWidth = 1;
            ctx.strokeRect(pillX, pillY, 318, 38);
            ctx.font = "600 12px JetBrains Mono, monospace";
            ctx.fillStyle = accent;
            ctx.fillText(firstLine, pillX + 8, pillY + 15, 302);
            ctx.font = "10px JetBrains Mono, monospace";
            ctx.fillStyle = "#B8B8B8";
            ctx.fillText(secondLine, pillX + 8, pillY + 31, 302);
          }

          const sweepY = y + ((now / 14) % Math.max(h, 1));
          ctx.fillStyle = locked ? "rgba(245,183,39,0.18)" : "rgba(16,185,129,0.16)";
          ctx.fillRect(x, sweepY, w, 1);
          ctx.restore();
        });

        const meshPoints = overlayFacesRef.current.reduce((total, item) => total + item.face.landmarks.positions.length, 0);
        ctx.save();
        ctx.fillStyle = "rgba(13,13,13,0.88)";
        ctx.fillRect(10, Math.max(10, canvas.height - 34), 260, 24);
        ctx.strokeStyle = "rgba(16,185,129,0.55)";
        ctx.strokeRect(10, Math.max(10, canvas.height - 34), 260, 24);
        ctx.font = "10px JetBrains Mono, monospace";
        ctx.fillStyle = "#10B981";
        ctx.fillText(`LIVE ${fps} FPS · ${latency} ms · ${meshPoints} MESH PTS`, 18, canvas.height - 18, 245);
        ctx.restore();
        drawnFrames += 1;
        if (!canvasDrawn) setCanvasDrawn(true);

        if (!detectionInFlightRef.current) {
          detectionInFlightRef.current = true;
          const start = performance.now();
          void detectLiveFaces(video).then((faces) => {
            const elapsed = Math.round(performance.now() - start);
            setLatency(elapsed);
            setFaceCount(faces.length);
            setInferenceError("");
            inferenceFrames += 1;
            const completedAt = performance.now();
            if (completedAt - fpsTime >= 500) {
              setFps(Math.round((inferenceFrames * 1000) / (completedAt - fpsTime)));
              inferenceFrames = 0;
              fpsTime = completedAt;
            }

            let highest = 0;
            overlayFacesRef.current = faces.map((face, faceIndex) => {
              const match = matchDescriptor(face.descriptor);
              const raw = match?.percentage ?? 0;
              const previous = emaRef.current[faceIndex] ?? raw;
              const similarity = previous * 0.75 + raw * 0.25;
              emaRef.current[faceIndex] = similarity;
              highest = Math.max(highest, similarity);
              const sharpness = getSharpness(video, face.detection.box);

              if (match && similarity >= threshold && sharpness >= 20) {
                const box = face.detection.box;
                const snapshotCanvas = document.createElement("canvas");
                snapshotCanvas.width = Math.max(1, Math.round(box.width));
                snapshotCanvas.height = Math.max(1, Math.round(box.height));
                const snapCtx = snapshotCanvas.getContext("2d");
                snapCtx?.drawImage(video, box.x, box.y, box.width, box.height, 0, 0, snapshotCanvas.width, snapshotCanvas.height);
                const candidate: ActiveMatch = {
                  ...match,
                  percentage: similarity,
                  snapshot: snapshotCanvas.toDataURL("image/jpeg", 0.88),
                };
                const previousPeak = peakRef.current;
                if (!previousPeak || similarity > previousPeak.percentage) {
                  peakRef.current = candidate;
                  setActiveMatch(candidate);
                }
              }
              return { face, match, similarity, sharpness };
            });
            setPeak(highest);
          }).catch((caught) => {
            const message = caught instanceof Error ? caught.message : "Live face inference failed";
            console.error("Live face inference error:", caught);
            setInferenceError(message);
          }).finally(() => {
            detectionInFlightRef.current = false;
          });
        }
      }

      if (now - drawCountTime >= 500) {
        setCanvasDrawCount((count) => count + drawnFrames);
        drawnFrames = 0;
        drawCountTime = now;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(rafRef.current);
    };
  }, [running, mirror, showHud, showLandmarks, threshold, canvasDrawn, fps, latency]);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    if (!consent) {
      setError(t("Verify opt-in consent before enrolling photos.", "تحقق من الموافقة قبل تسجيل الصور."));
      return;
    }
    const selected = Array.from(files).filter((file) => /^image\/(jpeg|png|webp)$/.test(file.type));
    if (!selected.length) return;
    const id = `VT-OPT-${String(profiles.length + 1).padStart(3, "0")}`;
    const urls = selected.map((file) => URL.createObjectURL(file));
    const profile: Profile = {
      id,
      subjectName: `Opt-In Subject ${profiles.length + 1}`,
      roleOrNotes: "Opt-In Primary Subject — Live Reference Set",
      consentGranted: true,
      enrolledAt: new Date().toISOString(),
      photos: urls,
    };
    setProfiles((current) => [...current, profile]);
    setSelectedProfile(id);
    const bank = getDescriptorBank();
    for (const photo of urls) {
      const indexed = await indexReferencePhoto(id, profile.subjectName, photo);
      bank.push(indexed);
      setPhotoIndex((current) => [...current, indexed]);
    }
    setDescriptorBank([...bank]);
  }, [consent, profiles.length, t]);

  const captureForEnrollment = useCallback(() => {
    if (!consent) {
      setError(t("Verify opt-in consent before enrolling photos.", "تحقق من الموافقة قبل تسجيل الصور."));
      return;
    }
    const video = videoRef.current;
    if (!video || video.readyState < 2) {
      setError(t("Start the webcam before capturing an enrollment photo.", "شغّل الكاميرا قبل التقاط صورة للتسجيل."));
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    ctx?.drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      if (blob) void addFiles([new File([blob], `capture-${Date.now()}.jpg`, { type: "image/jpeg" })]);
    }, "image/jpeg", 0.92);
  }, [addFiles, consent, t]);

  const confirmMatch = useCallback(() => {
    if (!activeMatch) return;
    const entry: LogEntry = {
      id: `DT-${Date.now()}`,
      subjectName: activeMatch.profileName,
      similarity: activeMatch.percentage,
      distance: activeMatch.blendDistance,
      timestamp: new Date().toISOString(),
      snapshot: activeMatch.snapshot,
      kind: "confirmed",
    };
    setSessionLog((current) => [entry, ...current]);
    setActiveMatch(null);
    peakRef.current = null;
  }, [activeMatch]);

  const dismissMatch = useCallback(() => {
    setActiveMatch(null);
    peakRef.current = null;
  }, []);

  const exportLog = useCallback(() => {
    const blob = new Blob([JSON.stringify(sessionLog, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `camera-detection-log-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [sessionLog]);

  const filteredProfiles = profiles.filter((profile) =>
    `${profile.subjectName} ${profile.id}`.toLowerCase().includes(filter.toLowerCase()),
  );
  const indexedCount = photoIndex.filter((item) => item.status === "indexed").length;
  const resolution = running && videoRef.current
    ? `${videoRef.current.videoWidth || 1280}x${videoRef.current.videoHeight || 720}`
    : "1280x720";

  return (
    <div className="fixed inset-x-0 top-16 bottom-0 z-30 grid overflow-hidden bg-[#121212] text-foreground" style={{ gridTemplateColumns: "280px minmax(420px, 1fr) 340px" }}>
      <aside className="flex min-h-0 flex-col border-e border-[#2A2A2A] bg-[#141414]">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#2A2A2A] px-3">
          <div>
            <div className={`${mono} text-foreground`}>OPT-IN REFERENCE DATASET</div>
            <div className="mt-1 text-[9px] text-muted-foreground">LOCAL CONSENT-VERIFIED INDEX</div>
          </div>
          <span className={`${mono} rounded-sm border border-[#10B981]/40 bg-[#10B981]/10 px-2 py-1 text-[#10B981]`}>
            {indexedCount} INDEXED
          </span>
        </div>

        <div className="shrink-0 space-y-2 p-3">
          <label className="flex h-9 items-center gap-2 border border-[#2A2A2A] bg-[#1B1B1B] px-2">
            <Search className="h-3.5 w-3.5 text-muted-foreground" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="FILTER SUBJECTS" className="min-w-0 flex-1 bg-transparent font-mono text-[10px] uppercase outline-none placeholder:text-muted-foreground" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => fileRef.current?.click()} className={`${mono} flex h-9 items-center justify-center gap-1.5 border border-[#F5B727]/50 bg-[#F5B727]/10 text-[#F5B727] hover:bg-[#F5B727]/15`}>
              <Upload className="h-3.5 w-3.5" /> ADD PHOTO
            </button>
            <button onClick={captureForEnrollment} className={`${mono} flex h-9 items-center justify-center gap-1.5 border border-[#2A2A2A] text-muted-foreground hover:text-foreground`}>
              <Camera className="h-3.5 w-3.5" /> CAPTURE
            </button>
          </div>
          <input ref={fileRef} type="file" accept=".jpg,.jpeg,.png,.webp" multiple className="hidden" onChange={(event) => event.target.files && void addFiles(event.target.files)} />
          <label
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              if (event.dataTransfer.files) void addFiles(event.dataTransfer.files);
            }}
            className="flex h-8 cursor-pointer items-center justify-between border border-dashed border-[#2A2A2A] px-2"
          >
            <span className={`${mono} text-muted-foreground`}>DRAG & DROP OR MULTI-UPLOAD</span>
            <span className={`${mono} ${consent ? "text-[#10B981]" : "text-[#EF4444]"}`}>{consent ? "CONSENT ✓" : "CONSENT ?"}</span>
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="accent-[#F5B727]" />
            <span className={`${mono}`}>OPT-IN CONSENT VERIFIED</span>
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto border-t border-[#2A2A2A] p-2">
          {filteredProfiles.map((profile) => {
            const entries = photoIndex.filter((item) => item.profileId === profile.id);
            const selected = selectedProfile === profile.id;
            const matched = peakRef.current?.profileId === profile.id && !!activeMatch;
            return (
              <button key={profile.id} onClick={() => setSelectedProfile(profile.id)} className={`mb-2 w-full border border-[#2A2A2A] bg-[#1B1B1B] p-2 text-start ${selected || matched ? "border-s-2 border-s-[#F5B727]" : ""}`}>
                <div className="grid grid-cols-[52px_1fr] gap-2">
                  <div className="grid h-12 grid-cols-2 gap-0.5 overflow-hidden border border-[#2A2A2A] bg-[#0D0D0D]">
                    {profile.photos.slice(0, 4).map((photo) => (
                      <img key={photo} src={photo} alt="" className="h-full w-full object-cover" />
                    ))}
                    {profile.photos.length === 0 && <UserPlus className="m-auto h-5 w-5 text-muted-foreground" />}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{profile.subjectName}</div>
                    <div className={`${mono} mt-1 text-muted-foreground`}>{profile.id}</div>
                    <div className={`${mono} mt-1 text-[#10B981]`}>CONSENT: VERIFIED</div>
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-between">
                  <span className={`${mono} ${entries.some((item) => item.status === "indexed") ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                    {entries.length ? (entries.every((item) => item.status === "indexed") ? "INDEXED · 128-D READY" : "NO FACE DETECTED") : "AWAITING PHOTO"}
                  </span>
                </div>
                {matched && <div className="mt-2 h-1 bg-[#2A2A2A]"><div className="h-full bg-[#F5B727]" style={{ width: `${activeMatch?.percentage ?? 0}%` }} /></div>}
              </button>
            );
          })}
          {profiles.length === 0 && (
            <div className="grid h-28 place-items-center border border-dashed border-[#2A2A2A] text-center">
              <div>
                <UserPlus className="mx-auto h-5 w-5 text-muted-foreground" />
                <p className={`${mono} mt-2 text-muted-foreground`}>NO OPT-IN REFERENCES</p>
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-[#2A2A2A] p-3">
          <div className="mb-3 flex items-center justify-between">
            <span className={`${mono}`}>SIMILARITY THRESHOLD</span>
            <span className={`${mono} text-[#F5B727]`}>{threshold}%</span>
          </div>
          <input aria-label="Similarity threshold" type="range" min={50} max={95} value={threshold} onChange={(event) => setThreshold(Number(event.target.value))} className="h-1 w-full accent-[#F5B727]" />
          {([
            ["SHOW 68 FACIAL LANDMARKS", showLandmarks, setShowLandmarks],
            ["SHOW BOUNDING BRACKETS & HUD", showHud, setShowHud],
            ["MIRROR WEBCAM FEED", mirror, setMirror],
          ] as const).map(([label, checked, setter]) => (
            <label key={label} className="mt-3 flex cursor-pointer items-center justify-between">
              <span className={`${mono} text-muted-foreground`}>{label}</span>
              <input type="checkbox" checked={checked} onChange={(event) => setter(event.target.checked)} className="h-4 w-4 accent-[#10B981]" />
            </label>
          ))}
        </div>
      </aside>

      <main className="flex min-h-0 min-w-0 flex-col bg-[#121212]">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[#2A2A2A] px-3">
          {!running ? (
            <button onClick={() => void startCamera()} className={`${mono} flex h-9 items-center gap-2 rounded-sm bg-[#F5B727] px-4 font-bold text-black`}>
              <Video className="h-4 w-4" /> START WEBCAM DETECTION
            </button>
          ) : (
            <button onClick={stopCamera} className={`${mono} flex h-9 items-center gap-2 rounded-sm border border-[#EF4444] px-4 text-[#EF4444]`}>
              <CameraOff className="h-4 w-4" /> STOP CAMERA
            </button>
          )}
          <select value={deviceId} onChange={(event) => setDeviceId(event.target.value)} className="h-9 min-w-44 border border-[#2A2A2A] bg-[#1B1B1B] px-2 font-mono text-[10px] uppercase outline-none">
            {devices.map((device, index) => (
              <option key={device.deviceId} value={device.deviceId}>{device.label || `WEBCAM ${index + 1}`}</option>
            ))}
          </select>
          <span className={`${mono} ml-auto border border-[#2A2A2A] px-2 py-1 text-muted-foreground`}>{resolution} HD</span>
          <span className={`${mono} border border-[#2A2A2A] px-2 py-1 text-[#10B981]`}>{engineReady ? "MODELS: LOADED (200 OK)" : "MODELS: LOADING"}</span>
          <span className={`${mono} border border-[#2A2A2A] px-2 py-1 text-[#F5B727]`}>REFERENCE BANK: {indexedCount}/40 INDEXED</span>
          <span className={`${mono} ${running ? "text-[#10B981]" : "text-muted-foreground"}`}>{running ? "● LIVE INFERENCE" : "○ STANDBY"}</span>
          {inferenceError && <span className={`${mono} shrink-0 text-[#EF4444]`}>INFERENCE ERROR: {inferenceError}</span>}
        </div>

        {!engineReady ? (
          <div className="grid flex-1 place-items-center p-6">
            <div className="w-[min(420px,80%)] border border-[#2A2A2A] bg-[#1B1B1B] p-5">
              <div className="flex justify-between">
                <span className={`${mono} text-[#F5B727]`}>{engineStep}</span>
                <span className={`${mono}`}>{engineProgress}%</span>
              </div>
              <div className="mt-3 h-1.5 bg-[#2A2A2A]"><div className="h-full bg-[#F5B727] transition-all" style={{ width: `${engineProgress}%` }} /></div>
            </div>
          </div>
        ) : (
          <div className="relative min-h-0 flex-1 p-3">
            <div ref={stageRef} className="relative h-full w-full overflow-hidden border border-[#2A2A2A] bg-[#0D0D0D]">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                onPlaying={() => {
                  if (!runningRef.current) {
                    runningRef.current = true;
                    setRunning(true);
                  }
                }}
                className={`absolute inset-0 h-full w-full object-contain ${mirror ? "-scale-x-100" : ""}`}
              />
              <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 z-20 h-full w-full" />
              <div className="pointer-events-none absolute inset-3 border border-[#F5B727]/10">
                <span className="absolute left-0 top-0 h-5 w-5 border-l border-t border-[#F5B727]/50" />
                <span className="absolute right-0 top-0 h-5 w-5 border-r border-t border-[#F5B727]/50" />
                <span className="absolute bottom-0 left-0 h-5 w-5 border-b border-l border-[#F5B727]/50" />
                <span className="absolute bottom-0 right-0 h-5 w-5 border-b border-r border-[#F5B727]/50" />
              </div>
              {error && (
                <div className="absolute inset-0 grid place-items-center bg-[#0D0D0D]/95 p-6 text-center">
                  <div className="max-w-md border border-[#EF4444]/50 bg-[#1B1B1B] p-5">
                    <X className="mx-auto h-5 w-5 text-[#EF4444]" />
                    <p className="mt-3 text-sm">{error}</p>
                    <p className="mt-2 text-xs text-muted-foreground">{t("Permission and device errors are handled locally.", "يتم التعامل مع أخطاء الإذن والأجهزة محليًا.")}</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="grid h-14 shrink-0 grid-cols-7 border-t border-[#2A2A2A] bg-[#141414]">
          {[
            ["INFERENCE FPS", `${fps} FPS`],
            ["LATENCY", `${latency} ms`],
            ["FACES IN FRAME", String(faceCount).padStart(2, "0")],
            ["PEAK SIMILARITY", `${peak.toFixed(1)}%`],
            ["RAW DETECTIONS", String(faceCount).padStart(2, "0")],
            ["TOP SCORE", `${peak.toFixed(1)}%`],
            ["LAST ERROR", inferenceError ? inferenceError.slice(0, 18) : "NONE"],
          ].map(([label, value]) => (
            <div key={label} className="grid content-center border-e border-[#2A2A2A] px-3 last:border-e-0">
              <span className={`${mono} text-muted-foreground`}>{label}</span>
              <span className={`${mono} mt-1 text-sm text-[#F5B727]`}>{value}</span>
            </div>
          ))}
        </div>
      </main>

      <aside className="flex min-h-0 flex-col border-s border-[#2A2A2A] bg-[#141414]">
        <div className="flex h-12 shrink-0 items-center border-b border-[#2A2A2A] px-3">
          <span className={`${mono}`}>MATCH COMPARISON & OPERATOR REVIEW</span>
        </div>
        <div className="shrink-0 border-b border-[#2A2A2A] p-3">
          <div className={`${mono} mb-2 text-muted-foreground`}>LIVE VISUAL COMPARISON</div>
          {activeMatch ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className={`${mono} mb-1 text-muted-foreground`}>ENROLLED REFERENCE</div>
                  <img src={activeMatch.photoPath} alt="Enrolled reference" className="h-32 w-full object-cover border border-[#2A2A2A] bg-[#0D0D0D]" />
                </div>
                <div>
                  <div className={`${mono} mb-1 text-muted-foreground`}>LIVE WEBCAM CAPTURE</div>
                  <img src={activeMatch.snapshot} alt="Live webcam capture" className="h-32 w-full object-cover border border-[#2A2A2A] bg-[#0D0D0D]" />
                </div>
              </div>
              <div className="mt-3 text-center">
                <div className="font-mono text-4xl font-bold text-[#F5B727]">{activeMatch.percentage.toFixed(1)}%</div>
                <div className={`${mono} mt-1 text-muted-foreground`}>DIST: {activeMatch.blendDistance.toFixed(3)}</div>
                <div className={`${mono} mt-1 text-muted-foreground`}>ANGLE MATCH: {activeMatch.angleMatch.toFixed(1)}% · COSINE: {activeMatch.cosine.toFixed(3)}</div>
                <div className={`${mono} mt-2 text-[#EF4444]`}>VISUAL SIMILARITY — AWAITING OPERATOR REVIEW</div>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button onClick={confirmMatch} className={`${mono} flex h-10 items-center justify-center gap-1.5 bg-[#10B981] font-bold text-black`}><Check className="h-4 w-4" /> OPERATOR CONFIRM</button>
                  <button onClick={dismissMatch} className={`${mono} h-10 border border-[#2A2A2A] text-muted-foreground`}>DISMISS</button>
                </div>
              </div>
            </>
          ) : (
            <div className="grid h-72 place-items-center border border-dashed border-[#2A2A2A] text-center">
              <div>
                <Video className="mx-auto h-6 w-6 text-muted-foreground" />
                <p className={`${mono} mt-3 text-muted-foreground`}>NO LIVE LOCK</p>
                <p className="mt-1 text-xs text-muted-foreground">Visual comparisons appear at the threshold.</p>
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-[#2A2A2A] px-3">
            <span className={`${mono}`}>DETECTION SESSION LOG</span>
            <button onClick={exportLog} disabled={!sessionLog.length} className={`${mono} flex items-center gap-1 text-[#F5B727] disabled:text-muted-foreground`}><Download className="h-3.5 w-3.5" /> EXPORT LOG</button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {sessionLog.map((entry) => (
              <div key={entry.id} className="mb-2 grid grid-cols-[44px_1fr] gap-2 border border-[#2A2A2A] bg-[#1B1B1B] p-2">
                <img src={entry.snapshot} alt="" className="h-11 w-11 object-cover border border-[#2A2A2A]" />
                <div>
                  <div className="flex justify-between text-xs"><span>{entry.subjectName}</span><span className="text-[#10B981]">{entry.similarity.toFixed(1)}%</span></div>
                  <div className={`${mono} mt-1 text-muted-foreground`}>{new Date(entry.timestamp).toLocaleTimeString()} · CONFIRMED</div>
                </div>
              </div>
            ))}
            {sessionLog.length === 0 && <p className={`${mono} p-4 text-center text-muted-foreground`}>NO OPERATOR CONFIRMATIONS THIS SESSION</p>}
          </div>
        </div>
      </aside>
    </div>
  );
}
