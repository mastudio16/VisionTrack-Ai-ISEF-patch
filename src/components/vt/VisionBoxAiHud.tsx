import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from "react";
import { Activity, Camera, Cpu, Expand, ScanLine, ShieldAlert, SlidersHorizontal, Pencil, Save, Trash2, X } from "lucide-react";
import { useLang } from "@/lib/i18n";

export type VisionBoxTelemetryDetection = {
  label: string;
  classId: number;
  confidence: number;
  bbox: [number, number, number, number];
  trackId: string | number;
  dwellSeconds: number;
  movementVector: { x: number; y: number };
  trail?: { x: number; y: number }[];
  nearPersonTrackId?: string | null;
};

type CameraZone = {
  id: number | string;
  node_id: string;
  name: string;
  zone_type: "restricted" | "tripwire" | "loiter";
  polygon: { x: number; y: number }[];
  loiter_threshold_seconds: number;
  enabled: boolean;
};

export type VisionBoxTelemetry = {
  detections: VisionBoxTelemetryDetection[];
  inferenceMs: number | null;
  streamFps: number;
  activeTrackCount: number;
  frameWidth: number | null;
  frameHeight: number | null;
  frameId?: string | null;
  frameCapturedAt?: string | null;
  frameReceivedAt?: string | null;
  overlayFrameId?: string | null;
  overlayFrameCapturedAt?: string | null;
  overlayFrameReceivedAt?: string | null;
  overlayAgeMs?: number | null;
  overlayMaxAgeMs?: number;
  deviceToServerFps?: number;
  inferenceFpsLimit?: number;
  clientReceivedAt?: number;
  modelReady: boolean;
  modelError?: string | null;
  processedAt: string | null;
  averageInferenceMs?: number | null;
  framesReceived?: number;
  framesProcessed?: number;
  framesSkipped?: number;
  frameDropRate?: number;
  sceneBrightness?: number;
  imageSharpness?: number;
  lowLightEnhanced?: boolean;
  activeZones?: CameraZone[];
};

type Props = {
  nodeId: string;
  active: boolean;
  imageRef: RefObject<HTMLCanvasElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  watchlistActive: boolean;
  frameVersion: number;
  telemetry: VisionBoxTelemetry | null;
  connectionState: "connected" | "reconnecting" | "offline";
  viewerFps: number | null;
  endToEndLatencyMs: number | null;
  frameLatencyMs: number | null;
  onOverlayOptionsChange: (options: { confidence: number; iou: number; classFilter: ClassFilter }) => void;
  staffEditor?: boolean;
};

type ClassFilter = "all" | "person" | "watchlist_priority";
type ViewMode = "all" | "persons" | "priority";
type InterpolatedTrack = { bbox: [number, number, number, number] };
const BOX_EASE_MS = 125;

function isPerson(detection: VisionBoxTelemetryDetection) {
  return detection.classId === 0 || /person|human/i.test(detection.label);
}

function isBagOrItem(detection: VisionBoxTelemetryDetection) {
  return /backpack|handbag|suitcase|bag|luggage|umbrella|briefcase/i.test(detection.label);
}

function displayDetectionLabel(detection: VisionBoxTelemetryDetection) {
  if (detection.nearPersonTrackId) return `${detection.label.toUpperCase()} NEAR ${detection.nearPersonTrackId}`;
  return isPerson(detection) ? "PERSON · VISUAL CANDIDATE" : detection.label.toUpperCase();
}

function paintDetection(
  context: CanvasRenderingContext2D,
  detection: VisionBoxTelemetryDetection,
  imageLeft: number,
  imageTop: number,
  imageWidth: number,
  imageHeight: number,
  opacity = 1,
) {
  // The overlay contract uses normalized [x, y, width, height] coordinates.
  const [rawX, rawY, rawWidth, rawHeight] = detection.bbox;
  const x = imageLeft + Math.max(0, Math.min(1, rawX)) * imageWidth;
  const y = imageTop + Math.max(0, Math.min(1, rawY)) * imageHeight;
  const width = Math.max(0, Math.min(1, rawWidth)) * imageWidth;
  const height = Math.max(0, Math.min(1, rawHeight)) * imageHeight;
  if (width < 1 || height < 1) return;

  const person = isPerson(detection);
  const stroke = person ? "#ef7770" : "#77e2cb";
  const corner = Math.min(18, Math.max(8, Math.min(width, height) * 0.18));
  context.save();
  context.globalAlpha = opacity;
  context.strokeStyle = stroke;
  context.lineWidth = 1.6;
  context.setLineDash([]);
  context.beginPath();
  context.moveTo(x, y + corner);
  context.lineTo(x, y);
  context.lineTo(x + corner, y);
  context.moveTo(x + width - corner, y);
  context.lineTo(x + width, y);
  context.lineTo(x + width, y + corner);
  context.moveTo(x + width, y + height - corner);
  context.lineTo(x + width, y + height);
  context.lineTo(x + width - corner, y + height);
  context.moveTo(x + corner, y + height);
  context.lineTo(x, y + height);
  context.lineTo(x, y + height - corner);
  context.stroke();

  const trackLabel = `${detection.trackId}  ${Math.round(detection.confidence * 100)}%  ${detection.dwellSeconds.toFixed(1)}s`;
  context.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
  const label = displayDetectionLabel(detection);
  const labelWidth = context.measureText(label).width + 12;
  const trackWidth = context.measureText(trackLabel).width + 12;
  const tagWidth = Math.min(Math.max(labelWidth, trackWidth, 92), Math.max(92, imageWidth));
  const tagHeight = 30;
  const tagX = Math.max(imageLeft, Math.min(x, imageLeft + imageWidth - tagWidth));
  const tagY = y - tagHeight < imageTop ? y : y - tagHeight;
  context.fillStyle = "rgba(12, 21, 24, 0.92)";
  context.fillRect(tagX, tagY, tagWidth, tagHeight);
  context.fillStyle = stroke;
  context.fillRect(tagX, tagY, 2, tagHeight);
  context.textBaseline = "middle";
  context.fillStyle = stroke;
  context.fillText(label, tagX + 7, tagY + 9, tagWidth - 12);
  context.fillStyle = "#edf4ee";
  context.fillText(trackLabel, tagX + 7, tagY + 21, tagWidth - 12);

  const vectorLength = Math.hypot(detection.movementVector.x, detection.movementVector.y);
  if (vectorLength > 0.08) {
    const centerX = x + width / 2;
    const centerY = y + height / 2;
    const directionX = detection.movementVector.x / vectorLength;
    const directionY = detection.movementVector.y / vectorLength;
    const endX = centerX + directionX * 24;
    const endY = centerY + directionY * 24;
    context.strokeStyle = "#f4c96f";
    context.fillStyle = "#f4c96f";
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(centerX, centerY);
    context.lineTo(endX, endY);
    context.stroke();
    context.beginPath();
    context.moveTo(endX, endY);
    context.lineTo(endX - directionX * 7 - directionY * 4, endY - directionY * 7 + directionX * 4);
    context.lineTo(endX - directionX * 7 + directionY * 4, endY - directionY * 7 - directionX * 4);
    context.closePath();
    context.fill();
  }
  context.restore();
}

export function VisionBoxAiHud({
  nodeId,
  active,
  imageRef,
  containerRef,
  watchlistActive,
  frameVersion,
  telemetry,
  connectionState,
  viewerFps,
  endToEndLatencyMs,
  frameLatencyMs,
  onOverlayOptionsChange,
  staffEditor = false,
}: Props) {
  const { t } = useLang();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tracksRef = useRef(new Map<string, InterpolatedTrack>());
  const frameTimeRef = useRef(0);
  const [aiEnabled, setAiEnabled] = useState(true);
  const [minimumConfidence, setMinimumConfidence] = useState(0.4);
  const [nmsIouThreshold, setNmsIouThreshold] = useState(0.45);
  const [viewMode, setViewMode] = useState<ViewMode>("all");
  const [feedback, setFeedback] = useState("");
  const requestError = connectionState !== "connected";
  const [zones, setZones] = useState<CameraZone[]>([]);
  const [zoneEditor, setZoneEditor] = useState(false);
  const [zoneName, setZoneName] = useState("");
  const [zoneType, setZoneType] = useState<CameraZone["zone_type"]>("restricted");
  const [zoneThreshold, setZoneThreshold] = useState(30);
  const [polygonDraft, setPolygonDraft] = useState<{ x: number; y: number }[]>([]);
  const [zoneBusy, setZoneBusy] = useState(false);
  const [zoneError, setZoneError] = useState("");

  const classFilter: ClassFilter = viewMode === "all" ? "all" : viewMode === "persons" ? "person" : "watchlist_priority";
  const visibleDetections = useMemo(() => {
    if (!telemetry) return [];
    return telemetry.detections.filter((detection) => {
      if (detection.confidence < minimumConfidence) return false;
      if (viewMode === "persons") return isPerson(detection);
       if (viewMode === "priority") return isPerson(detection) || isBagOrItem(detection);
      return true;
    });
  }, [minimumConfidence, telemetry, viewMode]);

  useEffect(() => {
    if (!staffEditor || !nodeId) {
      setZones([]);
      return;
    }
    let mounted = true;
    const load = async () => {
      try {
        const response = await fetch(`/api/hardware/zones/${encodeURIComponent(nodeId)}`, { cache: "no-store", credentials: "include" });
        if (!response.ok) throw new Error("Zones unavailable");
        const payload = await response.json() as { zones?: CameraZone[] } | CameraZone[];
        if (mounted) setZones(Array.isArray(payload) ? payload : payload.zones ?? []);
      } catch {
        if (mounted) setZoneError(t("Zone settings are offline.", "إعدادات المناطق غير متاحة."));
      }
    };
    void load();
    return () => { mounted = false; };
  }, [nodeId, staffEditor, t]);

  useEffect(() => {
    onOverlayOptionsChange({ confidence: minimumConfidence, iou: nmsIouThreshold, classFilter });
  }, [classFilter, minimumConfidence, nmsIouThreshold, onOverlayOptionsChange]);

  useEffect(() => {
    if (!active || !aiEnabled) tracksRef.current.clear();
  }, [active, aiEnabled]);

  const drawOverlay = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const frame = imageRef.current;
    if (!canvas || !container) return;
    const bounds = container.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(bounds.width * ratio);
    const pixelHeight = Math.round(bounds.height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${bounds.width}px`;
      canvas.style.height = `${bounds.height}px`;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, bounds.width, bounds.height);
    if (!aiEnabled || !active || frameVersion < 1 || !frame?.width || !frame.height) return;

    const scale = Math.min(bounds.width / frame.width, bounds.height / frame.height);
    const imageWidth = frame.width * scale;
    const imageHeight = frame.height * scale;
    const imageLeft = (bounds.width - imageWidth) / 2;
    const imageTop = (bounds.height - imageHeight) / 2;
    const now = performance.now();
    const delta = frameTimeRef.current ? Math.min(80, now - frameTimeRef.current) : 16;
    frameTimeRef.current = now;
    const easing = 1 - Math.exp(-delta / BOX_EASE_MS);
    const liveKeys = new Set<string>();
    const overlayAgeMs = telemetry?.overlayAgeMs == null || telemetry.clientReceivedAt == null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, telemetry.overlayAgeMs + performance.now() - telemetry.clientReceivedAt);
    const overlayMaxAgeMs = telemetry?.overlayMaxAgeMs ?? 1_500;
    const overlayOpacity = overlayAgeMs <= overlayMaxAgeMs
      ? 1
      : Math.max(0, 1 - (overlayAgeMs - overlayMaxAgeMs) / 500);
    const motionSeconds = Math.min(0.5, overlayAgeMs / 1000);

    if (staffEditor) {
      zones.filter((zone) => zone.enabled).forEach((zone) => {
        if (zone.polygon.length < 2) return;
        context.save();
        context.strokeStyle = zone.zone_type === "restricted" ? "#ee8177" : zone.zone_type === "tripwire" ? "#f3c96f" : "#81dbc2";
        context.fillStyle = `${zone.zone_type === "restricted" ? "#ee8177" : zone.zone_type === "tripwire" ? "#f3c96f" : "#81dbc2"}20`;
        context.lineWidth = 2;
        context.setLineDash(zone.zone_type === "tripwire" ? [7, 5] : []);
        context.beginPath();
        zone.polygon.forEach((point, index) => {
          const px = imageLeft + point.x * imageWidth;
          const py = imageTop + point.y * imageHeight;
          index ? context.lineTo(px, py) : context.moveTo(px, py);
        });
        context.closePath();
        context.fill();
        context.stroke();
        const first = zone.polygon[0]!;
        context.font = "600 10px ui-monospace, monospace";
        context.fillStyle = "#101a1b";
        const labelX = imageLeft + first.x * imageWidth;
        const labelY = imageTop + first.y * imageHeight;
        context.fillRect(labelX, labelY - 17, context.measureText(zone.name).width + 10, 16);
        context.fillStyle = "#e6efe8";
        context.fillText(zone.name, labelX + 5, labelY - 6);
        context.restore();
      });
      if (zoneEditor && polygonDraft.length) {
        context.save();
        context.strokeStyle = "#f3c96f";
        context.fillStyle = "#f3c96f";
        context.lineWidth = 2;
        context.setLineDash([5, 4]);
        context.beginPath();
        polygonDraft.forEach((point, index) => {
          const px = imageLeft + point.x * imageWidth;
          const py = imageTop + point.y * imageHeight;
          index ? context.lineTo(px, py) : context.moveTo(px, py);
          context.fillRect(px - 3, py - 3, 6, 6);
        });
        if (polygonDraft.length >= 3) context.closePath();
        context.stroke();
        context.restore();
      }
    }
    (overlayOpacity > 0 ? visibleDetections : []).forEach((detection, index) => {
      const key = String(detection.trackId ?? `untracked-${detection.classId}-${index}`);
      liveKeys.add(key);
      const previous = tracksRef.current.get(key);
      const [x, y, width, height] = detection.bbox;
      const projectedBbox: [number, number, number, number] = [
        Math.max(0, Math.min(1 - width, x + detection.movementVector.x * motionSeconds)),
        Math.max(0, Math.min(1 - height, y + detection.movementVector.y * motionSeconds)),
        width,
        height,
      ];
      const nextBbox = previous
        ? previous.bbox.map((value, i) => value + (projectedBbox[i]! - value) * easing) as [number, number, number, number]
        : projectedBbox;
      tracksRef.current.set(key, { bbox: nextBbox });
      const pulse = isPerson(detection) ? 0.78 + 0.22 * (0.5 + 0.5 * Math.sin(now / 220)) : 1;
      if (detection.trail && detection.trail.length > 1) {
        context.save();
        context.globalAlpha = 0.62 * overlayOpacity;
        context.strokeStyle = isPerson(detection) ? "#ef7770" : "#77e2cb";
        context.lineWidth = 1.5;
        context.setLineDash([3, 5]);
        context.beginPath();
        const points = detection.trail.map((point) => ({
          x: imageLeft + Math.max(0, Math.min(1, point.x)) * imageWidth,
          y: imageTop + Math.max(0, Math.min(1, point.y)) * imageHeight,
        }));
        points.forEach((point, trailIndex) => {
          if (!trailIndex) context.moveTo(point.x, point.y);
          else {
            const previous = points[trailIndex - 1]!;
            const midX = (previous.x + point.x) / 2;
            const midY = (previous.y + point.y) / 2;
            context.quadraticCurveTo(previous.x, previous.y, midX, midY);
            if (trailIndex === points.length - 1) context.lineTo(point.x, point.y);
          }
        });
        context.stroke();
        context.restore();
      }
      paintDetection(context, { ...detection, bbox: nextBbox }, imageLeft, imageTop, imageWidth, imageHeight, pulse * overlayOpacity);
    });
    tracksRef.current.forEach((_, key) => {
      if (!liveKeys.has(key)) tracksRef.current.delete(key);
    });
  }, [active, aiEnabled, containerRef, frameVersion, imageRef, telemetry, visibleDetections, staffEditor, zones, zoneEditor, polygonDraft]);

  useEffect(() => {
    if (!aiEnabled || !active || visibleDetections.length === 0) {
      drawOverlay();
      return;
    }
    let frameId = 0;
    const animate = () => {
      if (document.hidden) {
        frameId = 0;
        return;
      }
      drawOverlay();
      frameId = window.requestAnimationFrame(animate);
    };
    const startAnimation = () => {
      if (!document.hidden && !frameId) frameId = window.requestAnimationFrame(animate);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (frameId) window.cancelAnimationFrame(frameId);
        frameId = 0;
      } else {
        startAnimation();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    startAnimation();
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (frameId) window.cancelAnimationFrame(frameId);
    };
  }, [active, aiEnabled, drawOverlay, visibleDetections]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(drawOverlay);
    observer.observe(container);
    window.addEventListener("resize", drawOverlay);
    drawOverlay();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", drawOverlay);
    };
  }, [containerRef, drawOverlay]);

  const captureSnapshot = useCallback(() => {
    const frame = imageRef.current;
    const canvas = document.createElement("canvas");
    if (!active || frameVersion < 1 || !frame?.width || !frame.height) {
      setFeedback(t("Snapshot unavailable — waiting for a camera frame.", "تعذر التقاط الصورة — بانتظار إطار من الكاميرا."));
      return;
    }
    canvas.width = frame.width;
    canvas.height = frame.height;
    const context = canvas.getContext("2d");
    if (!context) {
      setFeedback(t("Snapshot could not be prepared.", "تعذر تجهيز الصورة."));
      return;
    }
    try {
      context.drawImage(frame, 0, 0, canvas.width, canvas.height);
      if (aiEnabled) visibleDetections.forEach((detection) => paintDetection(context, detection, 0, 0, canvas.width, canvas.height));
      canvas.toBlob((blob) => {
        if (!blob) {
          setFeedback(t("Snapshot could not be downloaded.", "تعذر تنزيل الصورة."));
          return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        link.href = url;
        link.download = `${nodeId}-evidence-${stamp}.png`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setFeedback(t("Evidence snapshot saved with visible candidate overlays.", "تم حفظ لقطة الدليل مع مؤشرات المرشحين الظاهرة."));
      }, "image/png");
    } catch {
      setFeedback(t("Snapshot blocked by the camera frame source.", "تعذر التقاط الصورة من مصدر إطار الكاميرا."));
    }
  }, [active, aiEnabled, frameVersion, imageRef, nodeId, t, visibleDetections]);

  const enterFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    void container.requestFullscreen?.().catch(() => {
      setFeedback(t("Fullscreen is unavailable in this browser.", "وضع ملء الشاشة غير متاح في هذا المتصفح."));
    });
  }, [containerRef, t]);

  const lastProcessed = telemetry?.processedAt ? new Date(telemetry.processedAt).toLocaleTimeString() : "n/a";
  const frameSize = telemetry?.frameWidth && telemetry.frameHeight ? `${telemetry.frameWidth}×${telemetry.frameHeight}` : "n/a";
  const overlayAgeMs = telemetry?.overlayAgeMs == null || telemetry.clientReceivedAt == null
    ? null
    : Math.max(0, telemetry.overlayAgeMs + performance.now() - telemetry.clientReceivedAt);
  const modelStatus = telemetry?.modelReady
    ? t("MODEL READY", "النموذج جاهز")
    : telemetry?.modelError
      ? t("MODEL ERROR", "خطأ في النموذج")
      : !active || !aiEnabled
        ? t("MODEL STANDBY", "النموذج في وضع الاستعداد")
        : t("MODEL STARTING", "جارٍ تهيئة النموذج");
  const buttonClass = "border border-[#8ea59a]/30 px-2 py-1 font-mono text-[9px] uppercase tracking-wider text-[#d8e6dc] transition-colors hover:border-[#8fe0c8]/70 hover:text-[#a6f0d9] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#8fe0c8]";
  const addZonePoint = (event: PointerEvent<HTMLDivElement>) => {
    if (!zoneEditor || !active) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const frame = imageRef.current;
    if (frameVersion < 1 || !frame?.width || !frame.height) return;
    const scale = Math.min(bounds.width / frame.width, bounds.height / frame.height);
    const width = frame.width * scale;
    const height = frame.height * scale;
    const left = (bounds.width - width) / 2;
    const top = (bounds.height - height) / 2;
    const x = (event.clientX - bounds.left - left) / width;
    const y = (event.clientY - bounds.top - top) / height;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) setPolygonDraft((points) => [...points, { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) }]);
  };
  const persistZone = async () => {
    if (polygonDraft.length < 3 || !zoneName.trim()) {
      setZoneError(t("Add a name and at least three polygon points.", "أدخل اسمًا وثلاث نقاط مضلع على الأقل."));
      return;
    }
    setZoneBusy(true);
    setZoneError("");
    try {
      const response = await fetch(`/api/hardware/zones/${encodeURIComponent(nodeId)}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: zoneName.trim(), zone_type: zoneType, polygon: polygonDraft, loiter_threshold_seconds: zoneThreshold, enabled: true }),
      });
      if (!response.ok) throw new Error("Save failed");
      const payload = await response.json() as CameraZone | { zone: CameraZone };
      const saved = "zone" in payload ? payload.zone : payload;
      setZones((current) => [...current, saved]);
      setPolygonDraft([]);
      setZoneName("");
      setZoneError(t("Zone saved.", "تم حفظ المنطقة."));
    } catch {
      setZoneError(t("Could not save zone. Check operator access and try again.", "تعذر حفظ المنطقة. تحقق من صلاحية المشغل ثم أعد المحاولة."));
    } finally { setZoneBusy(false); }
  };
  const updateZone = async (zone: CameraZone, patch: Partial<CameraZone>) => {
    setZoneBusy(true);
    try {
      const response = await fetch(`/api/hardware/zones/${encodeURIComponent(nodeId)}/${encodeURIComponent(String(zone.id))}`, {
        method: "PATCH", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
      });
      if (!response.ok) throw new Error("Update failed");
      setZones((current) => current.map((item) => item.id === zone.id ? { ...item, ...patch } : item));
      setZoneError("");
    } catch { setZoneError(t("Zone update failed.", "تعذر تحديث المنطقة.")); }
    finally { setZoneBusy(false); }
  };
  const deleteZone = async (zone: CameraZone) => {
    if (!window.confirm(t(`Delete zone “${zone.name}”?`, `هل تريد حذف المنطقة «${zone.name}»؟`))) return;
    setZoneBusy(true);
    try {
      const response = await fetch(`/api/hardware/zones/${encodeURIComponent(nodeId)}/${encodeURIComponent(String(zone.id))}`, { method: "DELETE", credentials: "include" });
      if (!response.ok) throw new Error("Delete failed");
      setZones((current) => current.filter((item) => item.id !== zone.id));
    } catch { setZoneError(t("Zone could not be deleted.", "تعذر حذف المنطقة.")); }
    finally { setZoneBusy(false); }
  };

  return (
    <>
      <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute inset-0 z-[5]" />
      {staffEditor && zoneEditor && <div onPointerDown={addZonePoint} className="absolute inset-0 z-[6] cursor-crosshair" aria-label={t("Click camera image to draw a zone", "انقر على صورة الكاميرا لرسم منطقة")} />}
      <div className="pointer-events-none absolute inset-x-1.5 top-1.5 z-20 space-y-1.5" dir="ltr">
        <div className="pointer-events-auto flex min-w-0 flex-wrap items-center gap-1 border border-[#8ea59a]/35 bg-[#101a1b]/90 p-1 shadow-[0_2px_12px_rgba(0,0,0,.3)] backdrop-blur-sm">
          <span className="flex items-center gap-1 border-e border-[#8ea59a]/25 px-1.5 py-1 font-mono text-[9px] uppercase tracking-[0.12em] text-[#d8e6dc]">
            <ScanLine className="h-3 w-3 text-[#8fe0c8]" /> AI HUD
          </span>
          <button
            type="button"
            aria-pressed={aiEnabled}
            aria-label={t("Toggle AI overlay and tracking trails", "تبديل مؤشرات الذكاء الاصطناعي ومسارات التتبع")}
            onClick={() => setAiEnabled((enabled) => !enabled)}
            className={`flex items-center gap-1.5 border px-2 py-1 font-mono text-[9px] uppercase tracking-wider transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#8fe0c8] ${aiEnabled ? "border-[#8fe0c8]/60 bg-[#8fe0c8]/10 text-[#a6f0d9]" : "border-[#8ea59a]/30 text-[#a9b9b0]"}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${aiEnabled ? "bg-[#8fe0c8]" : "bg-[#82918a]"}`} />
            {aiEnabled
              ? t("OVERLAY & TRAILS ON", "المؤشرات والمسارات تعمل")
              : t("OVERLAY & TRAILS OFF", "المؤشرات والمسارات متوقفة")}
          </button>
          <div className="flex items-center gap-1 border border-[#8ea59a]/30 px-2 py-1 text-[#c6d1c8]" title={t("Minimum detection confidence", "الحد الأدنى لثقة الرصد")}>
            <SlidersHorizontal className="h-3 w-3 shrink-0 text-[#a6c9b8]" />
            <label htmlFor={`confidence-${nodeId}`} className="font-mono text-[9px] uppercase">{t("Conf.", "الثقة")}</label>
            <input
              id={`confidence-${nodeId}`}
              aria-label={t("Minimum confidence", "الحد الأدنى للثقة")}
              type="range"
              min="20"
              max="90"
              step="5"
              value={Math.round(minimumConfidence * 100)}
              onChange={(event) => setMinimumConfidence(Number(event.target.value) / 100)}
              className="h-3 w-14 accent-[#8fe0c8]"
            />
            <span className="min-w-7 font-mono text-[9px] text-[#e1ece4]">{Math.round(minimumConfidence * 100)}%</span>
          </div>
          <div className="flex items-center gap-1 border border-[#8ea59a]/30 px-2 py-1 text-[#c6d1c8]" title={t("Non-maximum suppression overlap threshold", "حد التداخل لإزالة الصناديق المتكررة")}>
            <label htmlFor={`nms-${nodeId}`} className="font-mono text-[9px] uppercase">NMS</label>
            <input
              id={`nms-${nodeId}`}
              aria-label={t("NMS IoU threshold", "حد NMS IoU")}
              type="range"
              min="10"
              max="90"
              step="5"
              value={Math.round(nmsIouThreshold * 100)}
              onChange={(event) => setNmsIouThreshold(Number(event.target.value) / 100)}
              className="h-3 w-14 accent-[#8fe0c8]"
            />
            <span className="min-w-7 font-mono text-[9px] text-[#e1ece4]">{nmsIouThreshold.toFixed(2)}</span>
          </div>
          <label className="flex items-center gap-1 border border-[#8ea59a]/30 px-2 py-1 font-mono text-[9px] uppercase text-[#c6d1c8]">
            <span className="sr-only">{t("Detection view mode", "وضع عرض الرصد")}</span>
            <select
              aria-label={t("Detection view mode", "وضع عرض الرصد")}
              value={viewMode}
              onChange={(event) => setViewMode(event.target.value as ViewMode)}
              className="max-w-[145px] bg-transparent text-[#d8e6dc] outline-none"
            >
              <option className="bg-[#101a1b]" value="all">{t("All COCO Objects", "جميع عناصر COCO")}</option>
              <option className="bg-[#101a1b]" value="persons">{t("Persons & Tracking", "الأشخاص والتتبع")}</option>
               <option className="bg-[#101a1b]" value="priority">{t("Watchlist & Zone Alerts", "تنبيهات القائمة والمناطق")}</option>
            </select>
          </label>
          <button type="button" onClick={captureSnapshot} className={buttonClass}>
            <Camera className="me-1 inline h-3 w-3" /> {t("Evidence snapshot", "لقطة دليل")}
          </button>
          {staffEditor && <button type="button" onClick={() => { setZoneEditor((value) => !value); setPolygonDraft([]); }} className={buttonClass}><Pencil className="me-1 inline h-3 w-3" />{zoneEditor ? t("Close zones", "إغلاق المناطق") : t("Edit zones", "تحرير المناطق")}</button>}
          <button
            type="button"
            onClick={enterFullscreen}
            aria-label={t("Toggle fullscreen", "تبديل ملء الشاشة")}
            className={`ms-auto p-1 ${buttonClass}`}
          >
            <Expand className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="pointer-events-none flex flex-wrap items-center gap-1">
          <span className="border border-[#f4c96f]/45 bg-[#211b10]/90 px-2 py-1 font-mono text-[9px] uppercase tracking-wide text-[#f4d487]">
            {t("Visual candidates only · no identity matches", "مرشحون بصريون فقط · لا توجد مطابقة هوية")}
          </span>
          {viewMode === "priority" && (
            <span className="flex items-center gap-1 border border-[#f4b84a]/40 bg-[#211b10]/90 px-2 py-1 font-mono text-[9px] text-[#f4c96f]">
              <ShieldAlert className="h-3 w-3" />
              {watchlistActive
                ? t("Priority items · human review only", "عناصر ذات أولوية · للمراجعة البشرية فقط")
                : t("No active watchlist · priority items", "لا توجد قائمة نشطة · عناصر ذات أولوية")}
            </span>
          )}
        </div>
      </div>
      {staffEditor && zoneEditor && <div className="pointer-events-auto absolute inset-x-2 bottom-12 z-30 max-h-40 overflow-auto border border-[#8ea59a]/40 bg-[#101a1b]/95 p-2 text-[#d8e6dc]" dir="ltr">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[9px] font-mono uppercase">{t("Zone name", "اسم المنطقة")}<input value={zoneName} onChange={(event) => setZoneName(event.target.value)} className="mt-1 block w-32 border border-[#8ea59a]/40 bg-[#172323] px-2 py-1 text-xs" /></label>
          <label className="text-[9px] font-mono uppercase">{t("Type", "النوع")}<select value={zoneType} onChange={(event) => setZoneType(event.target.value as CameraZone["zone_type"])} className="mt-1 block border border-[#8ea59a]/40 bg-[#172323] px-2 py-1 text-xs"><option value="restricted">Restricted</option><option value="tripwire">Tripwire</option><option value="loiter">Loiter</option></select></label>
          {zoneType === "loiter" && <label className="text-[9px] font-mono uppercase">{t("Seconds", "الثواني")}<input type="number" min="5" max="3600" value={zoneThreshold} onChange={(event) => setZoneThreshold(Math.max(5, Math.min(3600, Number(event.target.value))))} className="mt-1 block w-16 border border-[#8ea59a]/40 bg-[#172323] px-2 py-1 text-xs" /></label>}
          <span className="text-[9px] text-[#a9b9b0]">{t(`${polygonDraft.length} points · click image to draw`, `${polygonDraft.length} نقاط · انقر الصورة للرسم`)}</span>
          <button type="button" disabled={zoneBusy} onClick={() => void persistZone()} className={buttonClass}><Save className="me-1 inline h-3 w-3" />{t("Save polygon", "حفظ المضلع")}</button>
          <button type="button" onClick={() => setPolygonDraft([])} className={buttonClass}><X className="me-1 inline h-3 w-3" />{t("Clear", "مسح")}</button>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">{zones.map((zone) => <div key={zone.id} className="flex items-center gap-1 border border-[#8ea59a]/30 px-2 py-1 text-[9px]">
          <span>{zone.name} · {zone.zone_type}</span>
          <button type="button" disabled={zoneBusy} aria-label={zone.enabled ? t("Disable zone", "تعطيل المنطقة") : t("Enable zone", "تفعيل المنطقة")} onClick={() => void updateZone(zone, { enabled: !zone.enabled })} className="underline">{zone.enabled ? t("Enabled", "مفعلة") : t("Disabled", "معطلة")}</button>
          <button type="button" disabled={zoneBusy} aria-label={t("Delete zone", "حذف المنطقة")} onClick={() => void deleteZone(zone)}><Trash2 className="h-3 w-3 text-[#ee8177]" /></button>
        </div>)}</div>
        {zoneError && <p role="status" className="mt-1 text-[9px] text-[#f3c96f]">{zoneError}</p>}
      </div>}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20" dir="ltr">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#8ea59a]/25 bg-[#101a1b]/88 px-2 py-1.5 font-mono text-[9px] text-[#d2ddd5] backdrop-blur-sm">
          <span className="shrink-0 text-[#a6f0d9]">{nodeId}</span>
          <span>ENGINE: YOLO11N · ONNX · 640 FP32</span>
          <span className="flex items-center gap-1"><Cpu className="h-3 w-3 text-[#a6c9b8]" />{modelStatus}</span>
          <span><Activity className="me-1 inline h-3 w-3 text-[#a6c9b8]" />{telemetry?.inferenceMs == null ? "INFERENCE: n/a" : `INFERENCE: ${telemetry.inferenceMs.toFixed(0)} ms`}</span>
          <span>{`DEVICE→SERVER: ${telemetry?.deviceToServerFps ? `${telemetry.deviceToServerFps.toFixed(1)} FPS` : "n/a"}`}</span>
          <span>{`SERVER→VIEWER: ${viewerFps ? `${viewerFps.toFixed(1)} FPS` : "n/a"}`}</span>
          <span>{`AI RATE: ${telemetry?.inferenceFpsLimit == null ? "n/a" : `${telemetry.inferenceFpsLimit.toFixed(1)} FPS`}`}</span>
          <span>{`OVERLAY AGE: ${overlayAgeMs == null ? "n/a" : `${Math.round(overlayAgeMs)} ms`}`}</span>
          <span>{`EST. END-TO-END: ${endToEndLatencyMs == null ? "n/a" : `~${Math.round(endToEndLatencyMs)} ms`}`}</span>
          <span>{`FRAME DELIVERY: ${frameLatencyMs == null ? "n/a" : `~${Math.round(frameLatencyMs)} ms`}`}</span>
          <span>{`ACTIVE TRACKS: ${telemetry?.activeTrackCount ?? 0}`}</span>
          <span>{`AVG INFERENCE: ${telemetry?.averageInferenceMs == null ? "n/a" : `${telemetry.averageInferenceMs.toFixed(0)} ms`}`}</span>
          <span>{`FRAMES: ${telemetry ? `${telemetry.framesProcessed}/${telemetry.framesReceived}` : "n/a"}`}</span>
          <span>{`SKIPPED: ${telemetry?.framesSkipped == null ? "n/a" : `${telemetry.framesSkipped} · ${telemetry.frameDropRate == null ? "n/a" : `${(telemetry.frameDropRate * 100).toFixed(1)}%`}`}`}</span>
          <span>{`LIGHT: ${telemetry?.sceneBrightness == null ? "n/a" : `${Math.round(telemetry.sceneBrightness)}%`}`}</span>
          <span>{`SHARPNESS: ${telemetry?.imageSharpness == null ? "n/a" : `${Math.round(telemetry.imageSharpness)}%`}`}</span>
          <span>{`FRAME ID: ${telemetry?.overlayFrameId ?? "n/a"}`}</span>
          {telemetry?.lowLightEnhanced && <span className="text-[#f4d487]">{t("AI INPUT LOW-LIGHT ENHANCED", "تحسين إضاءة إدخال النموذج")}</span>}
          <span>{`VISIBLE: ${visibleDetections.length}`}</span>
          <span>{frameSize}</span>
          <span>{lastProcessed}</span>
          {!active && <span className="text-[#f4c96f]">{t("FEED INACTIVE", "البث غير نشط")}</span>}
          {active && !aiEnabled && <span className="text-[#f4c96f]">{t("AI DISABLED", "الذكاء الاصطناعي متوقف")}</span>}
          {active && (requestError || telemetry?.modelError) && <span className="text-[#f4c96f]">{t("AI TELEMETRY UNAVAILABLE", "قياسات الذكاء الاصطناعي غير متاحة")}</span>}
        </div>
        {feedback && (
          <p role="status" className="pointer-events-auto border-t border-[#8ea59a]/20 bg-[#101a1b]/95 px-2 py-1 font-mono text-[9px] text-[#e3d4a7]">
            {feedback}
          </p>
        )}
        {telemetry?.modelError && (
          <p role="status" className="pointer-events-auto border-t border-[#8ea59a]/20 bg-[#101a1b]/95 px-2 py-1 font-mono text-[9px] text-[#e3d4a7]">
            {telemetry.modelError}
          </p>
        )}
      </div>
    </>
  );
}
