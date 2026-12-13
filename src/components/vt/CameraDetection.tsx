import { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  CarFront,
  Check,
  Download,
  Hand,
  Package,
  ScanFace,
  Search,
  Smartphone,
  Upload,
  UserPlus,
  Video,
  X,
} from "lucide-react";
import { useLang } from "@/lib/i18n";
import {
  getActiveReferencePhotos,
  getPrimaryReferenceProfiles,
  MAX_ACTIVE_REFERENCE_PHOTOS,
  readCachedDescriptor,
  updateDescriptorManifestHash,
} from "@/lib/faceDescriptorCache";
import {
  detectLiveFaces,
  detectLiveFaceBoxes,
  detectLiveHands,
  detectLiveObjects,
  getDescriptorBank,
  getTensorCount,
  getVisionEngineStatus,
  indexReferencePhoto,
  initializeVisionEngine,
  matchDescriptor,
  setDescriptorBank,
  waitForFaceModel,
  type IndexedDescriptor,
  type LiveFaceLandmarks,
  type LiveHand,
  type LiveFace,
  type LiveObject,
  type MatchResult,
  type VisionInput,
} from "@/lib/visionEngine";
import { createLocalPhotoDataUrl, useVisionSession, type VisionCategory } from "@/lib/visionSession";

type Profile = {
  id: string;
  subjectName: string;
  roleOrNotes: string;
  consentGranted: boolean;
  enrolledAt: string;
  photos: string[];
  activePhotos?: string[];
  custom?: boolean;
  subjectId?: string;
  label?: string;
  consentTimestamp?: string;
};
type DeviceTier = 1 | 2 | 3;

type LogEntry = {
  id: string;
  subjectName: string;
  similarity: number;
  distance: number;
  timestamp: string;
  snapshot: string;
  kind: "confirmed" | "flagged";
};

type ActiveMatch = MatchResult;

type OverlayFace = {
  box: { x: number; y: number; width: number; height: number };
  points: Array<{ x: number; y: number }>;
  detectionScore: number;
  match: MatchResult | null;
  similarity: number;
  sharpness: number;
  trackId: string;
  startedAt: number;
  movement: "STATIONARY" | "MOVING";
  velocity: number;
  velocityX: number;
  velocityY: number;
  lastSeenAt: number;
};

type TrackBox = { x: number; y: number; width: number; height: number };
type TrackKind = "FACE" | "HAND" | "OBJECT";
type TrackMeta = {
  trackId: string;
  startedAt: number;
  movement: "STATIONARY" | "MOVING";
  velocity: number;
  velocityX: number;
  velocityY: number;
  lastSeenAt: number;
};
type TrackedHand = LiveHand & TrackMeta;
type TrackedObject = LiveObject & TrackMeta;
type TrackRecord = {
  id: string;
  kind: TrackKind;
  label: string;
  box: TrackBox;
  confidence: number;
  startedAt: number;
  lastSeenAt: number;
  missedFrames: number;
  velocity: number;
  velocityX: number;
  velocityY: number;
  movement: "STATIONARY" | "MOVING";
  payload: unknown;
};
type TrackCandidate<T> = {
  label: string;
  box: TrackBox;
  confidence: number;
  value: T;
};
type TrackOptions = {
  spawn: number;
  keep: number;
  alpha?: number;
  maxMissedFrames?: number;
  gracePeriodMs?: number;
};

type DetectedEntity = {
  id: string;
  category: "FACE" | "HAND" | "VEHICLE" | "DEVICE" | "OBJECT";
  label: string;
  confidence: number;
};

const VEHICLE_CLASSES = new Set(["bicycle", "car", "motorcycle", "bus", "truck"]);
const DEVICE_CLASSES = new Set(["cell phone", "laptop", "tv", "remote", "keyboard", "mouse"]);
const SMALL_OBJECT_CLASSES = new Set(["cell phone", "cup", "bottle", "book", "laptop", "backpack", "keyboard", "mouse", "remote"]);
const HAND_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15],
  [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];
const SHARPNESS_BUFFER = new Float32Array(96 * 96);

function buildDetectedEntities(
  faces: OverlayFace[],
  hands: TrackedHand[],
  objects: TrackedObject[],
): DetectedEntity[] {
  return [
    ...faces.map((face, index) => ({
      id: face.trackId || `face-${index}`,
      category: "FACE" as const,
      label: face.match
        ? `${face.trackId} · ${face.match.profileName} · ${face.similarity.toFixed(1)}% · ${((performance.now() - face.startedAt) / 1000).toFixed(1)}s · ${face.movement}`
        : `${face.trackId} · Unmatched face · ${((performance.now() - face.startedAt) / 1000).toFixed(1)}s · ${face.movement}`,
      confidence: face.match ? face.similarity : face.detectionScore * 100,
    })),
    ...hands.map((hand, index) => ({
      id: hand.trackId || `hand-${index}`,
      category: "HAND" as const,
      label: `${hand.trackId} · ${hand.handedness} Hand · 21 joints · ${hand.gesture} · ${((performance.now() - hand.startedAt) / 1000).toFixed(1)}s · ${hand.movement}`,
      confidence: hand.confidence * 100,
    })),
    ...objects.map((object, index) => ({
      id: object.trackId || `object-${index}`,
      category: VEHICLE_CLASSES.has(object.className)
        ? "VEHICLE" as const
        : DEVICE_CLASSES.has(object.className)
          ? "DEVICE" as const
          : "OBJECT" as const,
      label: `${object.trackId} · ${object.className} · ${((performance.now() - object.startedAt) / 1000).toFixed(1)}s · ${object.movement}`,
      confidence: object.score * 100,
    })),
  ];
}

function intersectionOverUnion(a: TrackBox, b: TrackBox) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function smoothTrackBox(previous: TrackBox, next: TrackBox, frameWidth: number, alpha: number) {
  const previousX = previous.x + previous.width / 2;
  const previousY = previous.y + previous.height / 2;
  const nextX = next.x + next.width / 2;
  const nextY = next.y + next.height / 2;
  if (Math.hypot(nextX - previousX, nextY - previousY) > frameWidth * 0.15) return next;
  const blend = (from: number, to: number) => from + (to - from) * alpha;
  return {
    x: blend(previous.x, next.x),
    y: blend(previous.y, next.y),
    width: blend(previous.width, next.width),
    height: blend(previous.height, next.height),
  };
}

function suppressObjectDuplicates(objects: LiveObject[]) {
  const ordered = [...objects].sort((a, b) => b.score - a.score);
  const kept: LiveObject[] = [];
  for (const object of ordered) {
    if (kept.some((candidate) =>
      candidate.className === object.className
      && intersectionOverUnion(candidate.bbox, object.bbox) > 0.45,
    )) continue;
    kept.push(object);
  }
  return kept;
}

function suppressFaceDuplicates<T extends { detection: { box: TrackBox; score: number } }>(faces: T[]) {
  const ordered = [...faces].sort((a, b) => b.detection.score - a.detection.score);
  const kept: T[] = [];
  for (const face of ordered) {
    if (kept.some((candidate) =>
      intersectionOverUnion(candidate.detection.box, face.detection.box) > 0.5,
    )) continue;
    kept.push(face);
  }
  return kept;
}

function updateTracks<T>(
  records: Map<string, TrackRecord>,
  kind: TrackKind,
  candidates: TrackCandidate<T>[],
  now: number,
  frameWidth: number,
  allocateId: () => string,
  createPayload: (candidate: TrackCandidate<T>, previous: T | undefined, box: TrackBox) => T,
  thresholds: TrackOptions = { spawn: 0, keep: 0 },
) {
  const gracePeriodMs = thresholds.gracePeriodMs ?? 650;
  const maxMissedFrames = thresholds.maxMissedFrames ?? 5;
  const ownRecords = [...records.values()].filter((record) => record.kind === kind);
  ownRecords.forEach((record) => {
    record.missedFrames += 1;
    if (now - record.lastSeenAt > gracePeriodMs || record.missedFrames > maxMissedFrames) records.delete(record.id);
  });
  const matched = new Set<string>();
  const output: Array<{ value: T; meta: TrackMeta }> = [];
  for (const candidate of candidates) {
    if (candidate.confidence < thresholds.keep) continue;
    let best: TrackRecord | undefined;
    let bestScore = -Infinity;
    for (const record of records.values()) {
      if (record.kind !== kind || matched.has(record.id) || record.label !== candidate.label) continue;
      const aX = record.box.x + record.box.width / 2;
      const aY = record.box.y + record.box.height / 2;
      const bX = candidate.box.x + candidate.box.width / 2;
      const bY = candidate.box.y + candidate.box.height / 2;
      const distance = Math.hypot(aX - bX, aY - bY);
      const limit = Math.max(record.box.width, record.box.height, candidate.box.width, candidate.box.height);
      const iou = intersectionOverUnion(record.box, candidate.box);
      if (iou < 0.05 && distance > Math.max(limit * 0.8, frameWidth * 0.3)) continue;
      const score = iou + Math.max(0, 1 - distance / Math.max(limit, 1)) * 0.5;
      if (score > bestScore) {
        best = record;
        bestScore = score;
      }
    }

    if (!best && candidate.confidence < thresholds.spawn) continue;
    const previousBox = best?.box;
    const box = previousBox
      ? smoothTrackBox(previousBox, candidate.box, frameWidth, thresholds.alpha ?? 0.55)
      : candidate.box;
    const priorPayload = best?.payload as T | undefined;
    const value = createPayload(candidate, priorPayload, box);
    const id = best?.id ?? allocateId();
    const startedAt = best?.startedAt ?? now;
    const delta = previousBox
      ? Math.hypot(
        candidate.box.x + candidate.box.width / 2 - (previousBox.x + previousBox.width / 2),
        candidate.box.y + candidate.box.height / 2 - (previousBox.y + previousBox.height / 2),
      )
      : 0;
    const deltaX = previousBox
      ? candidate.box.x + candidate.box.width / 2 - (previousBox.x + previousBox.width / 2)
      : 0;
    const deltaY = previousBox
      ? candidate.box.y + candidate.box.height / 2 - (previousBox.y + previousBox.height / 2)
      : 0;
    const elapsed = best ? Math.max((now - best.lastSeenAt) / 1000, 0.001) : 1;
    const velocity = delta / elapsed;
    const velocityX = deltaX / elapsed;
    const velocityY = deltaY / elapsed;
    const movement = delta > frameWidth * 0.018 ? "MOVING" : "STATIONARY";
    const record: TrackRecord = {
      id,
      kind,
      label: candidate.label,
      box,
      confidence: candidate.confidence,
      startedAt,
      lastSeenAt: now,
      missedFrames: 0,
      velocity,
      velocityX,
      velocityY,
      movement,
      payload: value,
    };
    records.set(id, record);
    matched.add(id);
    output.push({
      value,
      meta: { trackId: id, startedAt, movement, velocity, velocityX, velocityY, lastSeenAt: now },
    });
  }

  for (const record of records.values()) {
    if (record.kind !== kind || matched.has(record.id) || now - record.lastSeenAt > gracePeriodMs) continue;
    output.push({
      value: record.payload as T,
      meta: {
        trackId: record.id,
        startedAt: record.startedAt,
        movement: record.movement,
        velocity: record.velocity,
        velocityX: record.velocityX,
        velocityY: record.velocityY,
        lastSeenAt: record.lastSeenAt,
      },
    });
  }
  return output;
}

const mono = "font-mono text-[10px] uppercase tracking-[0.08em]";
const CAMERA_AR: Record<string, string> = {
  "OPT-IN REFERENCE DATASET": "مجموعة الصور المرجعية بموافقة",
  "LOCAL CONSENT-VERIFIED INDEX": "فهرس محلي موثّق بالموافقة",
  "FILTER SUBJECTS": "تصفية المراجع",
  "ADD PHOTO": "إضافة صورة",
  "CAPTURE": "التقاط",
  "DRAG & DROP OR MULTI-UPLOAD": "اسحب وأفلت أو ارفع صورًا متعددة",
  "OPT-IN CONSENT VERIFIED": "تم التحقق من الموافقة الاختيارية",
  "SIMILARITY THRESHOLD": "حد التشابه",
  "SHOW BOUNDING BRACKETS & HUD": "إظهار الإطار والواجهة",
  "SHOW 478-PT DENSE FACE MESH": "إظهار شبكة الوجه الكثيفة (478 نقطة)",
  "SHOW HAND & FINGER SKELETON (21-PT)": "إظهار هيكل اليد والأصابع (21 نقطة)",
  "SHOW OBJECT & VEHICLE DETECTION (80-CLASS)": "إظهار اكتشاف الأجسام والمركبات (80 فئة)",
  "MIRROR WEBCAM FEED": "عكس صورة الكاميرا",
  "START CAMERA DETECTION": "بدء كشف الكاميرا",
  "STOP CAMERA": "إيقاف الكاميرا",
  "INDEXING REFERENCE PHOTOS": "جارٍ فهرسة الصور المرجعية",
  "INDEXED · 128-D READY": "مفهرس · جاهز 128-D",
  "NO FACE DETECTED": "لم يُكتشف وجه",
  "AWAITING PHOTO": "بانتظار صورة",
  "NOT IN LIVE MATCH BANK": "غير مضاف إلى قاعدة المطابقة المباشرة",
  "INTEGRATED CAMERA": "الكاميرا المدمجة",
  "ESP32-CAM IP STREAM": "بث ESP32-CAM عبر IP",
  "MATCH COMPARISON & OPERATOR REVIEW": "مقارنة التشابه ومراجعة المشغّل",
  "LIVE VISUAL COMPARISON": "مقارنة بصرية مباشرة",
  "ENROLLED REFERENCE": "الصورة المرجعية المسجلة",
  "LIVE WEBCAM CAPTURE": "التقاط الكاميرا المباشر",
  "SCANNING LIVE FEED...": "جارٍ فحص البث المباشر...",
  "SIGNAL LOST": "انقطع الاتصال",
  "VISUAL SIMILARITY — AWAITING OPERATOR REVIEW": "تشابه بصري — بانتظار مراجعة المشغّل",
  "OPERATOR CONFIRM": "تأكيد المشغّل",
  "DISMISS": "تجاهل",
  "NO LIVE LOCK": "لا يوجد تطابق مباشر",
  "Visual comparisons appear at the threshold.": "تظهر المقارنات عند بلوغ الحد المحدد.",
  "DETECTED ENTITIES STREAM": "بث العناصر المكتشفة",
  "NO ACTIVE DETECTIONS": "لا توجد اكتشافات نشطة",
  "DETECTION SESSION LOG": "سجل جلسة الكشف",
  "NO OPERATOR CONFIRMATIONS THIS SESSION": "لا توجد تأكيدات للمشغّل في هذه الجلسة",
  "REFERENCE DATASET": "مجموعة الصور المرجعية",
  "OPERATOR CONTROLS": "عناصر تحكم المشغّل",
  "FACE DETECTED · SCANNING": "تم رصد وجه · جارٍ الفحص",
  "EXPORT LOG": "تصدير السجل",
};

function cameraLabel(label: string, language: string) {
  return language === "ar" ? CAMERA_AR[label] ?? label : label;
}

function getProfileIndexLabel(profile: Profile, entries: IndexedDescriptor[], engineReady: boolean, lang: string) {
  if (!profile.photos.length) return cameraLabel("AWAITING PHOTO", lang);
  if (profile.custom && entries.length === 0) return cameraLabel("NOT IN LIVE MATCH BANK", lang);
  const activePhotos = getActiveReferencePhotos(profile);
  if (!activePhotos.length) return cameraLabel("NOT IN LIVE MATCH BANK", lang);
  if (!engineReady || entries.length < activePhotos.length) return cameraLabel("INDEXING REFERENCE PHOTOS", lang);
  return cameraLabel(
    entries.length === activePhotos.length && entries.every((entry) => entry.status === "indexed")
      ? "INDEXED · 128-D READY"
      : "NO FACE DETECTED",
    lang,
  );
}

function getFrameDimensions(source: VisionInput) {
  if (source instanceof HTMLVideoElement) return { width: source.videoWidth, height: source.videoHeight };
  if (source instanceof HTMLImageElement) return { width: source.naturalWidth, height: source.naturalHeight };
  return { width: source.width, height: source.height };
}

function syncOverlayCanvasGeometry(
  stage: HTMLDivElement,
  source: VisionInput,
  canvas: HTMLCanvasElement,
) {
  const { width, height } = getFrameDimensions(source);
  const stageRect = stage.getBoundingClientRect();
  const sourceRect = source.getBoundingClientRect();
  const renderedWidth = sourceRect.width || stage.clientWidth;
  const renderedHeight = sourceRect.height || stage.clientHeight;
  if (width <= 0 || height <= 0 || renderedWidth <= 0 || renderedHeight <= 0) return;

  const fit = getComputedStyle(source).objectFit;
  let scaleX = renderedWidth / width;
  let scaleY = renderedHeight / height;
  if (fit !== "fill") {
    const containScale = Math.min(scaleX, scaleY);
    const scale = fit === "cover"
      ? Math.max(scaleX, scaleY)
      : fit === "none"
        ? 1
        : fit === "scale-down"
          ? Math.min(1, containScale)
          : containScale;
    scaleX = scale;
    scaleY = scale;
  }
  const contentWidth = width * scaleX;
  const contentHeight = height * scaleY;
  const [horizontalPosition = "50%", verticalPosition = "50%"] = getComputedStyle(source).objectPosition.split(" ");
  const positionOffset = (remaining: number, position: string) => {
    if (position === "left" || position === "top") return 0;
    if (position === "right" || position === "bottom") return remaining;
    if (position === "center") return remaining / 2;
    if (position.endsWith("%")) return remaining * Number.parseFloat(position) / 100;
    if (position.endsWith("px")) return Number.parseFloat(position);
    return remaining / 2;
  };
  const offsetX = sourceRect.left - stageRect.left - stage.clientLeft
    + positionOffset(renderedWidth - contentWidth, horizontalPosition);
  const offsetY = sourceRect.top - stageRect.top - stage.clientTop
    + positionOffset(renderedHeight - contentHeight, verticalPosition);

  canvas.style.left = `${offsetX}px`;
  canvas.style.top = `${offsetY}px`;
  canvas.style.width = `${contentWidth}px`;
  canvas.style.height = `${contentHeight}px`;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function isFrameReady(source: VisionInput) {
  if (source instanceof HTMLVideoElement) return source.readyState >= 2 && source.videoWidth > 0 && source.videoHeight > 0;
  const { width, height } = getFrameDimensions(source);
  return width > 0 && height > 0;
}

function detectDeviceTier(): DeviceTier {
  if (typeof navigator === "undefined" || typeof window === "undefined") return 3;
  const nav = navigator as Navigator & { deviceMemory?: number };
  const mobileUserAgent = /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent);
  const cores = nav.hardwareConcurrency || 0;
  if (cores >= 4 && !mobileUserAgent) return 1;
  const touchTablet = nav.maxTouchPoints > 0 && window.innerWidth < 1024;
  const memory = nav.deviceMemory ?? (cores >= 8 ? 8 : cores >= 6 ? 6 : 4);
  const probe = document.createElement("canvas");
  const webgl2 = probe.getContext("webgl2");
  webgl2?.getExtension("WEBGL_lose_context")?.loseContext();
  if (cores <= 3 || memory <= 2 || !webgl2) return 3;
  if (cores >= 6 && memory >= 6 && !mobileUserAgent && !touchTablet) return 1;
  return 2;
}

function drawTacticalBox(
  ctx: CanvasRenderingContext2D,
  box: { x: number; y: number; width: number; height: number },
  color: string,
  label: string,
  canvasWidth: number,
  mirror: boolean,
) {
  const x = mirror ? canvasWidth - box.x - box.width : box.x;
  const y = box.y;
  const width = box.width;
  const height = box.height;
  const corner = Math.min(18, width * 0.18, height * 0.18);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.shadowColor = color;
  ctx.shadowBlur = 7;
  ctx.beginPath();
  ctx.moveTo(x, y + corner); ctx.lineTo(x, y); ctx.lineTo(x + corner, y);
  ctx.moveTo(x + width - corner, y); ctx.lineTo(x + width, y); ctx.lineTo(x + width, y + corner);
  ctx.moveTo(x, y + height - corner); ctx.lineTo(x, y + height); ctx.lineTo(x + corner, y + height);
  ctx.moveTo(x + width - corner, y + height); ctx.lineTo(x + width, y + height); ctx.lineTo(x + width, y + height - corner);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.font = "600 10px JetBrains Mono, monospace";
  const labelWidth = Math.min(canvasWidth - 8, ctx.measureText(label).width + 12);
  const labelX = Math.max(4, Math.min(x, canvasWidth - labelWidth - 4));
  const labelY = Math.max(2, y - 22);
  ctx.fillStyle = "rgba(13,13,13,0.92)";
  ctx.fillRect(labelX, labelY, labelWidth, 18);
  ctx.strokeStyle = `${color}99`;
  ctx.strokeRect(labelX, labelY, labelWidth, 18);
  ctx.fillStyle = color;
  ctx.fillText(label, labelX + 6, labelY + 12, labelWidth - 10);
  ctx.restore();
}

function interpolate(from: number | undefined, to: number, amount = 0.35) {
  return from === undefined ? to : from + (to - from) * amount;
}

function EntityIcon({ category }: { category: DetectedEntity["category"] }) {
  const Icon = category === "FACE" ? ScanFace
    : category === "HAND" ? Hand
      : category === "VEHICLE" ? CarFront
        : category === "DEVICE" ? Smartphone : Package;
  const color = category === "FACE" ? "#10B981"
    : category === "HAND" ? "#38BDF8"
      : category === "VEHICLE" ? "#F97316"
        : category === "DEVICE" ? "#A855F7" : "#14B8A6";
  return <Icon className="h-3.5 w-3.5 shrink-0" style={{ color }} />;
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

function getSharpness(
  source: VisionInput,
  box: { x: number; y: number; width: number; height: number },
  canvas: HTMLCanvasElement,
): number {
  if (canvas.width !== 96 || canvas.height !== 96) {
    canvas.width = 96;
    canvas.height = 96;
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, 96, 96);
  const image = ctx.getImageData(0, 0, 96, 96);
  const gray = SHARPNESS_BUFFER;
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

function drawPaddedLiveCrop(
  canvas: HTMLCanvasElement,
  source: VisionInput,
  box: { x: number; y: number; width: number; height: number },
  mirror: boolean,
): boolean {
  const ctx = canvas.getContext("2d");
  const { width, height } = getFrameDimensions(source);
  if (!ctx || width <= 0 || height <= 0) return false;
  const paddingX = box.width * 0.25;
  const paddingY = box.height * 0.25;
  const sourceX = Math.max(0, box.x - paddingX);
  const sourceY = Math.max(0, box.y - paddingY);
  const sourceRight = Math.min(width, box.x + box.width + paddingX);
  const sourceBottom = Math.min(height, box.y + box.height + paddingY);
  const sourceWidth = sourceRight - sourceX;
  const sourceHeight = sourceBottom - sourceY;
  if (sourceWidth <= 0 || sourceHeight <= 0) return false;

  const scale = Math.min(canvas.width / sourceWidth, canvas.height / sourceHeight);
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  const offsetX = (canvas.width - drawWidth) / 2;
  const offsetY = (canvas.height - drawHeight) / 2;
  ctx.fillStyle = "#0D0D0D";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  if (mirror) {
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(source, sourceX, sourceY, sourceWidth, sourceHeight, canvas.width - offsetX - drawWidth, offsetY, drawWidth, drawHeight);
  } else {
    ctx.drawImage(source, sourceX, sourceY, sourceWidth, sourceHeight, offsetX, offsetY, drawWidth, drawHeight);
  }
  ctx.restore();
  return true;
}

export function CameraDetection() {
  const { t, lang } = useLang();
  const recordSessionEvent = useVisionSession((state) => state.recordEvent);
  const updateEventStatus = useVisionSession((state) => state.updateEventStatus);
  const recordSessionInference = useVisionSession((state) => state.recordInference);
  const recordSessionConfirmation = useVisionSession((state) => state.recordConfirmation);
  const startVisionSession = useVisionSession((state) => state.startSession);
  const updateCamera = useVisionSession((state) => state.updateCamera);
  const updateRuntime = useVisionSession((state) => state.updateRuntime);
  const storedProfiles = useVisionSession((state) => state.profiles);
  const upsertStoredProfile = useVisionSession((state) => state.upsertProfile);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const isMountedRef = useRef(false);
  const activeSourceRef = useRef<VisionInput | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sharpnessCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveCaptureCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraStartControllerRef = useRef<AbortController | null>(null);
  const isStartingRef = useRef(false);
  const cameraRequestIdRef = useRef(0);
  const rafRef = useRef<number>(0);
  const faceBusyRef = useRef(false);
  const handBusyRef = useRef(false);
  const objectBusyRef = useRef(false);
  const faceMeshWorkerRef = useRef<Worker | null>(null);
  const faceMeshBusyRef = useRef(false);
  const faceMeshRequestIdRef = useRef(0);
  const faceMeshLandmarksRef = useRef<Array<Array<{ x: number; y: number; z: number }>>>([]);
  const inferenceSamplesRef = useRef<number[]>([]);
  const watchdogFrameCountRef = useRef(0);
  const lastTierDowngradeAtRef = useRef(0);
  const objectInferenceCountRef = useRef(0);
  const faceAbsenceTimerRef = useRef<number | null>(null);
  const tensorflowBusyRef = useRef(false);
  const overlayFacesRef = useRef<OverlayFace[]>([]);
  const renderedHandsRef = useRef<TrackedHand[]>([]);
  const renderedObjectsRef = useRef<TrackedObject[]>([]);
  const trackingRef = useRef(new Map<string, TrackRecord>());
  const trackSequenceRef = useRef(0);
  const lastDescriptorAtRef = useRef(0);
  const lastSessionFlushAtRef = useRef(0);
  const pendingMetricsRef = useRef({
    count: 0,
    latencyMs: 0,
    faces: 0,
    hands: 0,
    vehicles: 0,
    devices: 0,
    otherObjects: 0,
    eligibleMatches: 0,
  });
  const lastSightingsRef = useRef(new Map<string, number>());
  const activeMatchEventIdRef = useRef<string | null>(null);
  const baseProfilesRef = useRef<Profile[]>([]);
  const pendingIdentityRef = useRef<{ profileId: string; frames: number } | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const fpsRef = useRef(0);
  const latencyRef = useRef(0);
  const peakRef = useRef<ActiveMatch | null>(null);
  const activeMatchRef = useRef<ActiveMatch | null>(null);
  const lastLiveCropAtRef = useRef(0);
  const runningRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [photoIndex, setPhotoIndex] = useState<IndexedDescriptor[]>([]);
  const [selectedProfile, setSelectedProfile] = useState("");
  const [filter, setFilter] = useState("");
  const [threshold, setThreshold] = useState(75);
  const [showHud, setShowHud] = useState(true);
  const [showHands, setShowHands] = useState(true);
  const [showObjects, setShowObjects] = useState(true);
  const [showFaceMesh, setShowFaceMesh] = useState(false);
  const [faceMeshReady, setFaceMeshReady] = useState(false);
  const [faceMeshError, setFaceMeshError] = useState("");
  const [mirror, setMirror] = useState(true);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const [touchMobile, setTouchMobile] = useState(false);
  const [deviceTier, setDeviceTier] = useState<DeviceTier>(detectDeviceTier);
  const [performanceMode, setPerformanceMode] = useState<"AUTO" | "LITE" | "FULL">("AUTO");
  const [consent, setConsent] = useState(false);
  const [running, setRunning] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [cameraSource, setCameraSource] = useState<"local" | "esp32">("local");
  const [captureResolution, setCaptureResolution] = useState<"640x480" | "1280x720">("640x480");
  const [sourceReady, setSourceReady] = useState(false);
  const [esp32Url, setEsp32Url] = useState("http://192.168.1.50:81/stream");
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [error, setError] = useState("");
  const [engineReady, setEngineReady] = useState(false);
  const [fps, setFps] = useState(0);
  const [latency, setLatency] = useState(0);
  const [inferenceTimes, setInferenceTimes] = useState<{ face: number | null; hands: number | null; objects: number | null }>({
    face: null,
    hands: null,
    objects: null,
  });
  const [faceCount, setFaceCount] = useState(0);
  const [hands, setHands] = useState<TrackedHand[]>([]);
  const [objects, setObjects] = useState<TrackedObject[]>([]);
  const [entities, setEntities] = useState<DetectedEntity[]>([]);
  const [objectCount, setObjectCount] = useState(0);
  const [handCount, setHandCount] = useState(0);
  const [engineStatus, setEngineStatus] = useState(getVisionEngineStatus());
  const [preflightVisible, setPreflightVisible] = useState(false);
  const [tensorCount, setTensorCount] = useState(0);
  const [peak, setPeak] = useState(0);
  const [inferenceError, setInferenceError] = useState("");
  const [canvasDrawCount, setCanvasDrawCount] = useState(0);
  const [canvasDrawn, setCanvasDrawn] = useState(false);
  const [activeMatch, setActiveMatch] = useState<ActiveMatch | null>(null);
  const [liveSignal, setLiveSignal] = useState(false);
  const [sessionLog, setSessionLog] = useState<LogEntry[]>([]);

  const logSighting = useCallback((category: VisionCategory, label: string, confidence: number, extra: { profileId?: string; distance?: number } = {}) => {
    if (confidence < 75) return;
    const key = `${category}:${label}`;
    const now = Date.now();
    const previous = lastSightingsRef.current.get(key) ?? 0;
    if (now - previous < 5000) return;
    lastSightingsRef.current.set(key, now);
    const profileData = {
      id: `VS-${now}-${category.toLowerCase()}`,
      category,
      label,
      confidence,
      status: "FLAGGED" as const,
      ...extra,
    };
    recordSessionEvent(profileData);
    if (category === "FACE" && extra.profileId) activeMatchEventIdRef.current = profileData.id;
  }, [recordSessionEvent]);

  useEffect(() => {
    isMountedRef.current = true;
    const updateViewport = () => {
      setTouchMobile(window.innerWidth < 1024 && navigator.maxTouchPoints > 0);
    };
    updateViewport();
    window.addEventListener("resize", updateViewport, { passive: true });
    return () => {
      isMountedRef.current = false;
      window.removeEventListener("resize", updateViewport);
    };
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    const syncVideoCanvasGeometry = () => {
      const source = activeSourceRef.current
        ?? (cameraSource === "local" ? videoRef.current : imageRef.current);
      if (!source) return;
      syncOverlayCanvasGeometry(stage, source, canvas);
    };

    syncVideoCanvasGeometry();
    const observer = new ResizeObserver(syncVideoCanvasGeometry);
    observer.observe(stage);
    const source = activeSourceRef.current
      ?? (cameraSource === "local" ? videoRef.current : imageRef.current);
    if (source) {
      observer.observe(source);
      source.addEventListener("loadedmetadata", syncVideoCanvasGeometry);
      source.addEventListener("resize", syncVideoCanvasGeometry);
      source.addEventListener("load", syncVideoCanvasGeometry);
    }
    window.addEventListener("resize", syncVideoCanvasGeometry);
    return () => {
      observer.disconnect();
      source?.removeEventListener("loadedmetadata", syncVideoCanvasGeometry);
      source?.removeEventListener("resize", syncVideoCanvasGeometry);
      source?.removeEventListener("load", syncVideoCanvasGeometry);
      window.removeEventListener("resize", syncVideoCanvasGeometry);
    };
  }, [running, sourceReady, cameraSource]);

  useEffect(() => {
    if (!showFaceMesh) {
      faceMeshWorkerRef.current?.terminate();
      faceMeshWorkerRef.current = null;
      faceMeshBusyRef.current = false;
      faceMeshLandmarksRef.current = [];
      setFaceMeshReady(false);
      setFaceMeshError("");
      return;
    }

    const worker = new Worker(new URL("../../lib/faceMeshWorker.js", import.meta.url), {
      type: "module",
      name: "vision-face-mesh",
    });
    faceMeshWorkerRef.current = worker;
    setFaceMeshReady(false);
    setFaceMeshError("");
    worker.onmessage = (event: MessageEvent<{
      type: "ready" | "init-error" | "landmarks" | "frame-error";
      id?: number;
      message?: string;
      faces?: Array<Array<{ x: number; y: number; z: number }>>;
    }>) => {
      const { type } = event.data;
      if (type === "ready") {
        setFaceMeshReady(true);
      } else if (type === "init-error") {
        setFaceMeshError(event.data.message ?? "Face mesh initialization failed.");
      } else if (type === "landmarks" || type === "frame-error") {
        faceMeshBusyRef.current = false;
        if (event.data.id !== faceMeshRequestIdRef.current) return;
        if (type === "landmarks") {
          faceMeshLandmarksRef.current = event.data.faces ?? [];
        } else {
          setFaceMeshError(event.data.message ?? "Face mesh inference failed.");
        }
      }
    };
    worker.onerror = (event) => {
      faceMeshBusyRef.current = false;
      setFaceMeshError(event.message || "Face mesh worker failed.");
    };
    worker.postMessage({ type: "initialize" });

    return () => {
      faceMeshBusyRef.current = false;
      faceMeshRequestIdRef.current += 1;
      faceMeshLandmarksRef.current = [];
      worker.terminate();
      if (faceMeshWorkerRef.current === worker) faceMeshWorkerRef.current = null;
    };
  }, [showFaceMesh]);

  useEffect(() => {
    let cancelled = false;
    let initFrame = 0;
    let initTimer = 0;
    const initialize = async () => {
      try {
        await initializeVisionEngine(
          () => undefined,
          (status) => {
            if (!cancelled && isMountedRef.current) {
              setEngineStatus(status);
              updateRuntime({ ...status, tensorCount: getTensorCount() });
              if (status.faceReady || status.handReady || status.objectReady) setEngineReady(true);
            }
          },
        );
        if (!cancelled && isMountedRef.current) {
          const status = getVisionEngineStatus();
          setEngineStatus(status);
          updateRuntime({ ...status, tensorCount: getTensorCount() });
          setEngineReady(true);
        }
      } catch (caught) {
        if (!cancelled && isMountedRef.current && !(caught instanceof DOMException && caught.name === "AbortError")) {
          setError(caught instanceof Error ? caught.message : "Local vision models failed to load.");
        }
      }
    };
    initFrame = window.requestAnimationFrame(() => {
      initTimer = window.setTimeout(() => { void initialize(); }, 150);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(initFrame);
      window.clearTimeout(initTimer);
    };
  }, [updateRuntime]);

  useEffect(() => {
    if (!engineReady) return;
    let elapsed = 0;
    const timer = window.setInterval(() => {
      const status = getVisionEngineStatus();
      setEngineStatus(status);
      updateRuntime({ ...status, tensorCount: getTensorCount() });
      elapsed += 500;
      if ((!status.faceLoading && !status.handLoading && !status.objectLoading) || elapsed >= 90_000) window.clearInterval(timer);
    }, 500);
    return () => window.clearInterval(timer);
  }, [engineReady, updateRuntime]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    void fetch("/enrolled/manifest.json", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : { profiles: [] }))
      .then(async (manifest: { profiles?: Profile[] }) => {
        const seeded = (manifest.profiles ?? []).map((profile) => ({
          ...profile,
          id: profile.subjectId ?? profile.id,
          subjectName: profile.label ?? profile.subjectName,
          enrolledAt: profile.consentTimestamp ?? profile.enrolledAt,
          ...(profile.activePhotos ? { activePhotos: profile.activePhotos } : {}),
        }));
        baseProfilesRef.current = seeded;
        const custom = useVisionSession.getState().profiles.map((profile) => ({
          id: profile.id,
          subjectName: profile.label,
          roleOrNotes: "Opt-In Local Reference Set",
          consentGranted: profile.consentGranted,
          enrolledAt: profile.consentTimestamp,
          photos: profile.photos,
          custom: true,
        }));
        const allProfiles = [...seeded, ...custom].sort((a, b) => {
          const priority = (id: string) => id === "VT-OPT-MN01" ? 0 : id === "VT-OPT-AW02" ? 1 : 2;
          return priority(a.id) - priority(b.id);
        });
        updateDescriptorManifestHash(allProfiles);
        if (cancelled) return;
        setProfiles(allProfiles);
        if (allProfiles[0]) setSelectedProfile(allProfiles[0].id);
        if (!engineReady) await initializeVisionEngine(() => undefined);
        await waitForFaceModel();
        const bank: IndexedDescriptor[] = [];
        setPhotoIndex([]);
        setDescriptorBank([]);
        for (const profile of getPrimaryReferenceProfiles(allProfiles)) {
          for (const photo of getActiveReferencePhotos(profile)) {
            if (cancelled) return;
            const cached = await readCachedDescriptor(photo);
            if (cached) {
              bank.push({
                profileId: profile.id,
                profileName: profile.subjectName,
                photoPath: photo,
                descriptor: Float32Array.from(cached),
                status: "indexed",
              });
            } else {
              while (runningRef.current && !cancelled) {
                await new Promise((resolve) => window.setTimeout(resolve, 250));
              }
              if (cancelled) return;
              bank.push(await indexReferencePhoto(profile.id, profile.subjectName, photo));
            }
            if (cancelled) return;
            const currentBank = bank.slice();
            setPhotoIndex(currentBank);
            setDescriptorBank(currentBank);
          }
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled && isMountedRef.current && !controller.signal.aborted
          && !(caught instanceof DOMException && caught.name === "AbortError")) {
          setError(caught instanceof Error
            ? `Local reference dataset error: ${caught.message}`
            : "Could not load and index the local reference dataset.");
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!baseProfilesRef.current.length) return;
    const custom = storedProfiles.map((profile) => ({
      id: profile.id,
      subjectName: profile.label,
      roleOrNotes: "Opt-In Local Reference Set",
      consentGranted: profile.consentGranted,
      enrolledAt: profile.consentTimestamp,
      photos: profile.photos,
      custom: true,
    }));
    setProfiles([...baseProfilesRef.current, ...custom].sort((a, b) => {
      const priority = (id: string) => id === "VT-OPT-MN01" ? 0 : id === "VT-OPT-AW02" ? 1 : 2;
      return priority(a.id) - priority(b.id);
    }));
  }, [storedProfiles]);

  useEffect(() => {
    let active = true;
    void navigator.mediaDevices?.enumerateDevices().then((items) => {
      if (!active || !isMountedRef.current) return;
      const cameraById = new Map<string, MediaDeviceInfo>();
      items.forEach((item) => {
        if (item.kind === "videoinput" && !cameraById.has(item.deviceId)) {
          cameraById.set(item.deviceId, item);
        }
      });
      const cameras = [...cameraById.values()];
      setDevices(cameras);
      if (cameras[0] && !deviceId && !touchMobile) setDeviceId(cameras[0].deviceId);
    }).catch((caught: unknown) => {
      if (!active || !isMountedRef.current || (caught instanceof DOMException && caught.name === "AbortError")) return;
      setInferenceError("Camera device list is unavailable.");
    });
    return () => { active = false; };
  }, [running, deviceId, touchMobile]);

  useEffect(() => {
    const image = imageRef.current;
    if (!running || cameraSource !== "esp32" || !image) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      if (!active || image.naturalWidth > 0) return;
      const attempt = ++reconnectAttemptsRef.current;
      if (attempt <= 3) {
        setError(`ESP32-CAM stream timed out; reconnecting (${attempt}/3). Check the URL, CORS headers, and HTTPS mixed-content policy.`);
        reconnectTimerRef.current = window.setTimeout(() => setStreamEpoch((value) => value + 1), 2500);
      } else {
        runningRef.current = false;
        activeSourceRef.current = null;
        setRunning(false);
        setCameraSource("local");
        updateCamera({
          active: false,
          source: "STANDBY",
          resolution: "—",
          fps: 0,
          latencyMs: 0,
          updatedAt: new Date().toISOString(),
        });
        setError("ESP32-CAM stream timed out after three retries. Returned to integrated camera selection.");
      }
    }, 10000);
    try {
      const url = new URL(esp32Url);
      url.searchParams.set("_vt_reconnect", String(streamEpoch));
      image.crossOrigin = "anonymous";
      image.src = url.toString();
    } catch {
      setError("Enter a valid ESP32-CAM HTTP or HTTPS stream URL.");
    }
    return () => {
      active = false;
      window.clearTimeout(timeout);
      image.removeAttribute("src");
    };
  }, [cameraSource, esp32Url, running, streamEpoch, updateCamera]);

  const stopCamera = useCallback(() => {
    cameraRequestIdRef.current += 1;
    if (faceAbsenceTimerRef.current !== null) {
      window.clearTimeout(faceAbsenceTimerRef.current);
      faceAbsenceTimerRef.current = null;
    }
    cameraStartControllerRef.current?.abort();
    cameraStartControllerRef.current = null;
    isStartingRef.current = false;
    runningRef.current = false;
    setRunning(false);
    setSourceReady(false);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    overlayFacesRef.current = [];
    renderedHandsRef.current = [];
    renderedObjectsRef.current = [];
    trackingRef.current.clear();
    trackSequenceRef.current = 0;
    lastDescriptorAtRef.current = 0;
    activeMatchRef.current = null;
    activeMatchEventIdRef.current = null;
    setActiveMatch(null);
    peakRef.current = null;
    setPeak(0);
    setLiveSignal(false);
    lastLiveCropAtRef.current = 0;
    const liveCanvas = liveCaptureCanvasRef.current;
    liveCanvas?.getContext("2d")?.clearRect(0, 0, liveCanvas.width, liveCanvas.height);
    watchdogFrameCountRef.current = 0;
    inferenceSamplesRef.current = [];
    objectInferenceCountRef.current = 0;
    faceMeshRequestIdRef.current += 1;
    faceMeshLandmarksRef.current = [];
    pendingIdentityRef.current = null;
    setHands([]);
    setObjects([]);
    setEntities([]);
    setObjectCount(0);
    setHandCount(0);
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    activeSourceRef.current = null;
    if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    imageRef.current?.removeAttribute("src");
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    setFaceCount(0);
    setFps(0);
    setInferenceTimes({ face: null, hands: null, objects: null });
    fpsRef.current = 0;
    latencyRef.current = 0;
    lastLiveCropAtRef.current = 0;
    lastDescriptorAtRef.current = 0;
    setLiveSignal(false);
    setCanvasDrawn(false);
    updateCamera({
      active: false,
      source: "STANDBY",
      resolution: "—",
      fps: 0,
      latencyMs: 0,
      updatedAt: new Date().toISOString(),
    });
    updateRuntime({ ...getVisionEngineStatus(), tensorCount: getTensorCount() });
  }, [updateCamera]);

  useEffect(() => () => {
    cameraRequestIdRef.current += 1;
    cameraStartControllerRef.current?.abort();
    cameraStartControllerRef.current = null;
    isStartingRef.current = false;
    runningRef.current = false;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
  }, []);

  const runCameraPreflight = useCallback(async (requestId: number) => {
    setPreflightVisible(true);
    void initializeVisionEngine(
      () => undefined,
      (status) => {
        if (!isMountedRef.current) return;
        setEngineStatus(status);
        updateRuntime({ ...status, tensorCount: getTensorCount() });
      },
    ).catch((caught: unknown) => {
      if (!isMountedRef.current) return;
      const message = caught instanceof Error ? caught.message : "Vision engine initialization failed.";
      console.error("Vision engine preflight failed:", caught);
      setError(message);
    });

    const isReady = (status: ReturnType<typeof getVisionEngineStatus>) =>
      status.faceReady && (!showHands || status.handReady) && (!showObjects || status.objectReady);
    const deadline = Date.now() + 5000;
    let status = getVisionEngineStatus();
    while (!isReady(status) && Date.now() < deadline) {
      if (requestId !== cameraRequestIdRef.current) {
        setPreflightVisible(false);
        return false;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 100));
      status = getVisionEngineStatus();
      setEngineStatus(status);
      updateRuntime({ ...status, tensorCount: getTensorCount() });
    }

    setPreflightVisible(false);
    return requestId === cameraRequestIdRef.current;
  }, [showHands, showObjects, updateRuntime]);

  const startCamera = useCallback(async (requestedFacingMode: "user" | "environment" = facingMode) => {
    const activeVideo = videoRef.current;
    if (
      cameraSource === "local"
      && streamRef.current?.active
      && activeVideo
      && activeVideo.readyState >= 2
      && !activeVideo.paused
    ) {
      runningRef.current = true;
      setRunning(true);
      setSourceReady(true);
      setError("");
      return;
    }
    if (isStartingRef.current) return;
    setError("");
    isStartingRef.current = true;
    const requestId = ++cameraRequestIdRef.current;
    setSourceReady(false);
    if (cameraSource === "esp32") {
      try {
        const url = new URL(esp32Url);
        if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an HTTP or HTTPS stream URL.");
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Enter a valid ESP32-CAM stream URL.");
        isStartingRef.current = false;
        return;
      }
      const image = imageRef.current;
      if (!image) {
        setError("ESP32-CAM stream surface is unavailable.");
        isStartingRef.current = false;
        return;
      }
      if (!await runCameraPreflight(requestId)) {
        isStartingRef.current = false;
        return;
      }
      activeSourceRef.current = image;
      reconnectAttemptsRef.current = 0;
      runningRef.current = true;
      setRunning(true);
      setStreamEpoch((value) => value + 1);
      startVisionSession();
      lastSessionFlushAtRef.current = performance.now();
      Object.assign(pendingMetricsRef.current, { count: 0, latencyMs: 0, faces: 0, hands: 0, vehicles: 0, devices: 0, otherObjects: 0, eligibleMatches: 0 });
      updateCamera({
        active: true,
        source: "ESP32-CAM",
        resolution: `${image.naturalWidth || 0}x${image.naturalHeight || 0}`,
        fps: 0,
        latencyMs: 0,
        updatedAt: new Date().toISOString(),
      });
      isStartingRef.current = false;
      return;
    }
    const cameraController = new AbortController();
    cameraStartControllerRef.current = cameraController;
    try {
      if (!await runCameraPreflight(requestId)) return;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      }
      const requestedSize = performanceMode === "AUTO"
        ? deviceTier === 1
          ? { width: 1280, height: 720 }
          : deviceTier === 2
            ? { width: 854, height: 480 }
            : { width: 480, height: 360 }
        : performanceMode === "LITE"
          ? { width: 480, height: 360 }
          : captureResolution === "1280x720"
            ? { width: 1280, height: 720 }
            : { width: 640, height: 480 };
      const videoConstraints: MediaTrackConstraints = {
        ...(!touchMobile && deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: requestedFacingMode } }),
        width: { ideal: requestedSize.width },
        height: { ideal: requestedSize.height },
      };
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints,
      });
      if (cameraController.signal.aborted || requestId !== cameraRequestIdRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!videoRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error("Camera video surface is unavailable.");
      }
      streamRef.current = stream;
      stream.getVideoTracks().forEach((track) => track.addEventListener("ended", () => {
        if (streamRef.current !== stream) return;
        runningRef.current = false;
        setRunning(false);
        setSourceReady(false);
        setLiveSignal(false);
      }, { once: true }));
      if (videoRef.current) {
        activeSourceRef.current = videoRef.current;
        videoRef.current.autoplay = true;
        videoRef.current.playsInline = true;
        videoRef.current.muted = true;
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        if (cameraController.signal.aborted || requestId !== cameraRequestIdRef.current || streamRef.current !== stream) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        runningRef.current = true;
        setRunning(true);
        setSourceReady(videoRef.current.readyState >= 2 && !videoRef.current.paused);
        startVisionSession();
        lastSessionFlushAtRef.current = performance.now();
        Object.assign(pendingMetricsRef.current, { count: 0, latencyMs: 0, faces: 0, hands: 0, vehicles: 0, devices: 0, otherObjects: 0, eligibleMatches: 0 });
        updateCamera({
          active: true,
          source: "INTEGRATED CAMERA",
          resolution: `${videoRef.current.videoWidth || requestedSize.width}x${videoRef.current.videoHeight || requestedSize.height}`,
          fps: 0,
          latencyMs: 0,
          updatedAt: new Date().toISOString(),
        });
        setInferenceError("");
        overlayFacesRef.current = [];
        renderedHandsRef.current = [];
        renderedObjectsRef.current = [];
        lastDescriptorAtRef.current = performance.now();
        inferenceSamplesRef.current = [];
        objectInferenceCountRef.current = 0;
        faceMeshRequestIdRef.current += 1;
        faceMeshLandmarksRef.current = [];
        pendingIdentityRef.current = null;
        lastLiveCropAtRef.current = 0;
        setLiveSignal(false);
        setCanvasDrawn(false);
      }
      runningRef.current = true;
      setRunning(true);
    } catch (caught) {
      if (!isMountedRef.current || requestId !== cameraRequestIdRef.current
        || cameraController.signal.aborted
        || (caught instanceof DOMException && caught.name === "AbortError")) return;
      if (streamRef.current?.active && videoRef.current?.readyState !== undefined && videoRef.current.readyState >= 2 && !videoRef.current.paused) {
        setError("");
        setSourceReady(true);
        runningRef.current = true;
        setRunning(true);
        return;
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      const name = caught instanceof DOMException ? caught.name : "";
      if (name === "NotAllowedError") {
        setError(t("Camera permission denied. Allow camera access and retry.", "تم رفض إذن الكاميرا. اسمح بالوصول وحاول مرة أخرى."));
      } else if (name === "NotFoundError") {
        setError(t("No camera detected. Connect a webcam and retry.", "لم يتم العثور على كاميرا. وصّل كاميرا وحاول مجددًا."));
      } else if (name === "NotReadableError") {
        setError(t("Camera is busy or unavailable. Close other camera apps.", "الكاميرا مشغولة أو غير متاحة. أغلق تطبيقات الكاميرا الأخرى."));
      } else {
        setError(caught instanceof Error ? caught.message : t("Unable to start camera.", "تعذر تشغيل الكاميرا."));
      }
    } finally {
      if (requestId === cameraRequestIdRef.current) isStartingRef.current = false;
      if (cameraStartControllerRef.current === cameraController) cameraStartControllerRef.current = null;
    }
  }, [cameraSource, captureResolution, deviceId, deviceTier, esp32Url, facingMode, performanceMode, runCameraPreflight, startVisionSession, t, touchMobile, updateCamera]);

  const flipCamera = useCallback(() => {
    if (cameraSource !== "local") return;
    const nextFacing = facingMode === "user" ? "environment" : "user";
    if (runningRef.current) stopCamera();
    setFacingMode(nextFacing);
    if (runningRef.current || running) void startCamera(nextFacing);
  }, [cameraSource, facingMode, running, startCamera, stopCamera]);

  useEffect(() => {
    if (!running) return;
    const source = activeSourceRef.current;
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    const cameraGeneration = cameraRequestIdRef.current;
    const anyModelReady = engineStatus.faceReady || engineStatus.handReady || engineStatus.objectReady;
    if (!source || !canvas || !stage || !anyModelReady || !sourceReady || !isFrameReady(source)) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let drawnFrames = 0;
    let reportedDraw = false;
    let fpsTime = performance.now();
    let active = true;
    const handInputWidth = 160;
    const faceInputWidth = 160;

    const syncCanvasGeometry = () => {
      syncOverlayCanvasGeometry(stage, source, canvas);
    };

    const observer = new ResizeObserver(syncCanvasGeometry);
    observer.observe(stage);
    observer.observe(source);
    syncCanvasGeometry();

    const persistPendingMetrics = (updatedAt: number, latencyMs: number) => {
      const pending = pendingMetricsRef.current;
      if (!pending.count) return;
      recordSessionInference({
        sampleCount: pending.count,
        latencyMs: pending.latencyMs / pending.count,
        fps: fpsRef.current,
        faces: pending.faces,
        hands: pending.hands,
        vehicles: pending.vehicles,
        devices: pending.devices,
        otherObjects: pending.otherObjects,
        eligibleMatches: pending.eligibleMatches,
      });
      updateCamera({
        active: runningRef.current,
        source: runningRef.current ? cameraSource === "esp32" ? "ESP32-CAM" : "INTEGRATED CAMERA" : "STANDBY",
        resolution: getFrameDimensions(source).width && getFrameDimensions(source).height
          ? `${getFrameDimensions(source).width}x${getFrameDimensions(source).height}` : "—",
        fps: fpsRef.current,
        latencyMs,
        updatedAt: new Date().toISOString(),
      });
      Object.assign(pending, { count: 0, latencyMs: 0, faces: 0, hands: 0, vehicles: 0, devices: 0, otherObjects: 0, eligibleMatches: 0 });
      lastSessionFlushAtRef.current = updatedAt;
    };

    const recordInference = (elapsed: number, observations: Partial<{
      faces: number;
      hands: number;
      vehicles: number;
      devices: number;
      otherObjects: number;
      eligibleMatches: number;
    }> = {}) => {
      if (watchdogFrameCountRef.current > 30) {
        const samples = inferenceSamplesRef.current;
        samples.push(elapsed);
        if (samples.length > 15) samples.shift();
        const average = samples.reduce((sum, value) => sum + value, 0) / samples.length;
        const nav = navigator as Navigator & { deviceMemory?: number };
        const desktopBrowser = (nav.hardwareConcurrency || 0) >= 4
          && !/Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent);
        if (
          performanceMode === "AUTO"
          && average > 55
          && !desktopBrowser
          && deviceTier < 3
          && performance.now() - lastTierDowngradeAtRef.current >= 5000
        ) {
          lastTierDowngradeAtRef.current = performance.now();
          setDeviceTier((tier) => (tier < 3 ? (tier + 1) as DeviceTier : tier));
        }
      }
      latencyRef.current = elapsed;
      setLatency(elapsed);
      setTensorCount(getTensorCount());
      const completedAt = performance.now();
      const pending = pendingMetricsRef.current;
      pending.count += 1;
      pending.latencyMs += elapsed;
      pending.faces += observations.faces ?? 0;
      pending.hands += observations.hands ?? 0;
      pending.vehicles += observations.vehicles ?? 0;
      pending.devices += observations.devices ?? 0;
      pending.otherObjects += observations.otherObjects ?? 0;
      pending.eligibleMatches += observations.eligibleMatches ?? 0;
      if (completedAt - lastSessionFlushAtRef.current >= 1000) persistPendingMetrics(completedAt, elapsed);
    };

    const runFaceInference = (now: number) => {
      if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current || !isFrameReady(source) || !engineStatus.faceReady || faceBusyRef.current || tensorflowBusyRef.current) return;
      faceBusyRef.current = true;
      tensorflowBusyRef.current = true;
      const start = performance.now();
      const includeDescriptors = !lastDescriptorAtRef.current || now - lastDescriptorAtRef.current >= 750;
      if (includeDescriptors) lastDescriptorAtRef.current = now;
      const detectionTask = includeDescriptors
        ? detectLiveFaces(source, true, faceInputWidth)
        : detectLiveFaceBoxes(source, faceInputWidth);
      void detectionTask.then((detectedFaces) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const faces = suppressFaceDuplicates(detectedFaces);
        const elapsed = Math.round(performance.now() - start);
        setInferenceTimes((current) => ({ ...current, face: elapsed }));
        setFaceCount(faces.length);
        setInferenceError("");
        if (faces.length === 0) {
          if (faceAbsenceTimerRef.current === null) {
            faceAbsenceTimerRef.current = window.setTimeout(() => {
              faceAbsenceTimerRef.current = null;
              if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
              activeMatchRef.current = null;
              setActiveMatch(null);
              activeMatchEventIdRef.current = null;
              setLiveSignal(false);
              pendingIdentityRef.current = null;
              lastLiveCropAtRef.current = 0;
              peakRef.current = null;
              setPeak(0);
              const liveCanvas = liveCaptureCanvasRef.current;
              liveCanvas?.getContext("2d")?.clearRect(0, 0, liveCanvas.width, liveCanvas.height);
            }, 300);
          }
        } else if (faceAbsenceTimerRef.current !== null) {
          window.clearTimeout(faceAbsenceTimerRef.current);
          faceAbsenceTimerRef.current = null;
        }

        let highest = 0;
        const priorFaces = overlayFacesRef.current;
        const lockedPrior = activeMatchRef.current
          ? priorFaces.find(({ match }) => match?.profileId === activeMatchRef.current?.profileId)
          : undefined;
        const stillNearby = !lockedPrior || faces.some((face) => {
          const previous = lockedPrior.box;
          const next = face.detection.box;
          const previousCenter = { x: previous.x + previous.width / 2, y: previous.y + previous.height / 2 };
          const nextCenter = { x: next.x + next.width / 2, y: next.y + next.height / 2 };
          return Math.hypot(previousCenter.x - nextCenter.x, previousCenter.y - nextCenter.y)
            <= Math.max(previous.width, previous.height) * 1.5;
        });
        if (faces.length > 0 && !stillNearby) {
          activeMatchRef.current = null;
          setActiveMatch(null);
        }
        const faceCandidates: TrackCandidate<Omit<OverlayFace, "trackId" | "startedAt" | "movement" | "velocity" | "velocityX" | "velocityY" | "lastSeenAt">>[] = faces.map((face) => {
          const prior = priorFaces
            .map((candidate) => ({
              candidate,
              overlap: intersectionOverUnion(candidate.box, face.detection.box),
            }))
            .sort((a, b) => b.overlap - a.overlap)[0]?.candidate;
          const match = includeDescriptors
            ? matchDescriptor((face as LiveFace).descriptor)
            : prior?.match ?? null;
          const points = includeDescriptors
            ? (face as LiveFace).landmarks.positions.map(({ x, y }) => ({ x, y }))
            : prior?.points ?? [];
          const raw = match?.percentage ?? prior?.similarity ?? 0;
          const similarity = prior ? prior.similarity * 0.75 + raw * 0.25 : raw;
          highest = Math.max(highest, similarity);
          let sharpness = prior?.sharpness ?? 0;
          if (includeDescriptors) {
            sharpnessCanvasRef.current ??= document.createElement("canvas");
            sharpness = getSharpness(source, face.detection.box, sharpnessCanvasRef.current);
          }
          const box = face.detection.box;
          return {
            label: "face",
            box,
            confidence: face.detection.score,
            value: {
              box,
              points,
              detectionScore: face.detection.score,
              match,
              similarity,
              sharpness,
            },
          };
        });
        const trackedFaces = updateTracks(
          trackingRef.current,
          "FACE",
          faceCandidates,
          now,
          getFrameDimensions(source).width,
          () => `TRK-${String(++trackSequenceRef.current).padStart(2, "0")}`,
          (candidate, previous, box) => {
            const jumped = previous && Math.hypot(
              candidate.box.x + candidate.box.width / 2 - (previous.box.x + previous.box.width / 2),
              candidate.box.y + candidate.box.height / 2 - (previous.box.y + previous.box.height / 2),
            ) > getFrameDimensions(source).width * 0.15;
            const points = candidate.value.points.map((point, index) => {
              const prior = previous?.points[index];
              return !prior || jumped
                ? point
                : {
                  x: prior.x + (point.x - prior.x) * 0.92,
                  y: prior.y + (point.y - prior.y) * 0.92,
                };
            });
            return { ...candidate.value, box, points };
          },
          {
            spawn: 0.28,
            keep: 0.28,
            alpha: 0.92,
            maxMissedFrames: 0,
            gracePeriodMs: 0,
          },
        );
        overlayFacesRef.current = trackedFaces.map(({ value, meta }) => ({
          ...value,
          ...meta,
        }));
        recordInference(elapsed, {
          faces: faces.length,
          eligibleMatches: overlayFacesRef.current.filter(({ match, similarity }) => !!match && similarity >= threshold).length,
        });
        overlayFacesRef.current.forEach(({ match, similarity, detectionScore }) => {
          const profileName = match?.profileName ?? "Face detected";
          logSighting("FACE", match ? `${profileName} · VISUAL SIMILARITY` : profileName, match ? similarity : detectionScore * 100, {
            ...(match ? { profileId: match.profileId, distance: match.blendDistance } : {}),
          });
        });
        setEntities(buildDetectedEntities(overlayFacesRef.current, renderedHandsRef.current, renderedObjectsRef.current));
        setPeak(highest);

        const currentMatch = activeMatchRef.current;
        const candidates = overlayFacesRef.current
          .filter(({ match }) => !!match)
          .sort((a, b) => b.similarity - a.similarity);
        let tracked = candidates[0];
        if (currentMatch && tracked?.match && tracked.match.profileId !== currentMatch.profileId) {
          const pending = pendingIdentityRef.current;
          pendingIdentityRef.current = pending?.profileId === tracked.match.profileId
            ? { profileId: pending.profileId, frames: pending.frames + 1 }
            : { profileId: tracked.match.profileId, frames: 1 };
          if (pendingIdentityRef.current.frames < 2) {
            tracked = candidates.find(({ match }) => match?.profileId === currentMatch.profileId);
            if (!tracked) {
              setLiveSignal(false);
              return;
            }
          } else {
            pendingIdentityRef.current = null;
            if (tracked.similarity < threshold || tracked.sharpness < 20) {
              setLiveSignal(false);
              return;
            }
          }
        } else {
          pendingIdentityRef.current = null;
        }
        if (!tracked?.match || (!currentMatch && (tracked.similarity < threshold || tracked.sharpness < 20))) {
          setLiveSignal(false);
          return;
        }

        const match = tracked.match;
        const previous = currentMatch?.profileId === match.profileId ? currentMatch : null;
        const smooth = (next: number, prior: number | undefined) => prior === undefined ? next : prior * 0.75 + next * 0.25;
        const liveMatch: ActiveMatch = {
          ...match,
          distance: smooth(match.distance, previous?.distance),
          bestDistance: smooth(match.bestDistance, previous?.bestDistance),
          blendDistance: smooth(match.blendDistance, previous?.blendDistance),
          cosine: smooth(match.cosine, previous?.cosine),
          angleMatch: smooth(match.angleMatch, previous?.angleMatch),
          percentage: tracked.similarity,
        };
        activeMatchRef.current = liveMatch;
        setActiveMatch(liveMatch);

        const cropCanvas = liveCaptureCanvasRef.current;
        const cropNow = performance.now();
        if (cropCanvas && cropNow - lastLiveCropAtRef.current >= 50) {
          if (drawPaddedLiveCrop(cropCanvas, source, tracked.box, mirror)) {
            lastLiveCropAtRef.current = cropNow;
          }
        }
        setLiveSignal(!!cropCanvas && lastLiveCropAtRef.current > 0);

        const previousPeak = peakRef.current;
        if (!previousPeak || liveMatch.percentage > previousPeak.percentage) {
          peakRef.current = liveMatch;
        }
      }).catch((caught) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const message = caught instanceof Error ? caught.message : "Live face inference failed";
        console.error("Live face inference error:", caught);
        setInferenceError(message);
        setLiveSignal(false);
      }).finally(() => {
        faceBusyRef.current = false;
        tensorflowBusyRef.current = false;
      });
    };

    const runHandInference = (now: number) => {
      if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current || !isFrameReady(source) || !engineStatus.handReady || handBusyRef.current) return;
      handBusyRef.current = true;
      const start = performance.now();
      void detectLiveHands(source, now, handInputWidth).then((nextHands) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const elapsed = Math.round(performance.now() - start);
        setInferenceTimes((current) => ({ ...current, hands: elapsed }));
        recordInference(elapsed, { hands: nextHands.length });
        const { width, height } = getFrameDimensions(source);
        const handCandidates = nextHands.map((hand) => {
          const xs = hand.landmarks.map((point) => point.x * width);
          const ys = hand.landmarks.map((point) => point.y * height);
          const minX = Math.min(...xs);
          const minY = Math.min(...ys);
          const maxX = Math.max(...xs);
          const maxY = Math.max(...ys);
          return {
            label: hand.handedness,
            box: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
            confidence: hand.confidence,
            value: hand,
          };
        });
        renderedHandsRef.current = updateTracks(
          trackingRef.current,
          "HAND",
          handCandidates,
          now,
          width,
          () => `TRK-${String(++trackSequenceRef.current).padStart(2, "0")}`,
          (candidate, previous, box) => {
            const previousXs = previous?.landmarks.map((point) => point.x * width) ?? [];
            const previousYs = previous?.landmarks.map((point) => point.y * height) ?? [];
            const previousCenterX = previousXs.length
              ? (Math.min(...previousXs) + Math.max(...previousXs)) / 2
              : candidate.box.x + candidate.box.width / 2;
            const previousCenterY = previousYs.length
              ? (Math.min(...previousYs) + Math.max(...previousYs)) / 2
              : candidate.box.y + candidate.box.height / 2;
            const jumped = previous && Math.hypot(
              candidate.box.x + candidate.box.width / 2 - previousCenterX,
              candidate.box.y + candidate.box.height / 2 - previousCenterY,
            ) > width * 0.15;
            return {
              ...candidate.value,
              landmarks: candidate.value.landmarks.map((point, pointIndex) => {
                const prior = previous?.landmarks[pointIndex];
                return !prior || jumped
                  ? point
                  : {
                    ...point,
                    x: prior.x + ((point.x + (point.x - prior.x) * 0.18) - prior.x) * 0.78,
                    y: prior.y + ((point.y + (point.y - prior.y) * 0.18) - prior.y) * 0.78,
                    z: prior.z + (point.z - prior.z) * 0.78,
                  };
              }),
            };
          },
          {
            spawn: 0.45,
            keep: 0.42,
            alpha: 0.92,
            maxMissedFrames: 0,
            gracePeriodMs: 0,
          },
        ).map(({ value, meta }) => ({ ...value, ...meta }));
        setHands(renderedHandsRef.current);
        setHandCount(renderedHandsRef.current.length);
        nextHands.forEach((hand) => logSighting("HAND", `${hand.handedness} hand · ${hand.gesture}`, hand.confidence * 100));
        setEntities(buildDetectedEntities(overlayFacesRef.current, renderedHandsRef.current, renderedObjectsRef.current));
      }).catch((caught) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const message = caught instanceof Error ? caught.message : "Live hand inference failed";
        setInferenceError(message);
      }).finally(() => {
        handBusyRef.current = false;
      });
    };

    const runObjectInference = (now: number) => {
      if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current || !isFrameReady(source) || !engineStatus.objectReady || objectBusyRef.current || tensorflowBusyRef.current) return;
      objectBusyRef.current = true;
      tensorflowBusyRef.current = true;
      const start = performance.now();
      const includeCenterCrop = objectInferenceCountRef.current % 2 === 0;
      objectInferenceCountRef.current += 1;
      void detectLiveObjects(source, 0, now, includeCenterCrop).then((nextObjects) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const deduplicatedObjects = suppressObjectDuplicates(nextObjects).filter((object) =>
          object.score >= (SMALL_OBJECT_CLASSES.has(object.className.toLowerCase()) ? 0.32 : 0.38),
        );
        const elapsed = Math.round(performance.now() - start);
        setInferenceTimes((current) => ({ ...current, objects: elapsed }));
        const vehicles = deduplicatedObjects.filter((object) => VEHICLE_CLASSES.has(object.className));
        const devices = deduplicatedObjects.filter((object) => DEVICE_CLASSES.has(object.className));
        const otherObjects = deduplicatedObjects.filter((object) => !VEHICLE_CLASSES.has(object.className) && !DEVICE_CLASSES.has(object.className));
        recordInference(elapsed, {
          vehicles: vehicles.length,
          devices: devices.length,
          otherObjects: otherObjects.length,
        });
        const { width } = getFrameDimensions(source);
        const objectCandidates = deduplicatedObjects.map((object) => ({
          label: object.className,
          box: object.bbox,
          confidence: object.score,
          value: object,
        }));
        renderedObjectsRef.current = updateTracks(
          trackingRef.current,
          "OBJECT",
          objectCandidates,
          now,
          width,
          () => `TRK-${String(++trackSequenceRef.current).padStart(2, "0")}`,
          (candidate, _previous, bbox) => ({ ...candidate.value, bbox }),
          {
            spawn: 0.3,
            keep: 0.3,
            alpha: 0.72,
            maxMissedFrames: 5,
            gracePeriodMs: 1800,
          },
        ).map(({ value, meta }) => ({ ...value, ...meta }));
        setObjects(renderedObjectsRef.current);
        setObjectCount(renderedObjectsRef.current.length);
        deduplicatedObjects.forEach((object) => {
          const category = VEHICLE_CLASSES.has(object.className) ? "VEHICLE"
            : DEVICE_CLASSES.has(object.className) ? "DEVICE" : "OBJECT";
          logSighting(category, object.className, object.score * 100);
        });
        setEntities(buildDetectedEntities(overlayFacesRef.current, renderedHandsRef.current, renderedObjectsRef.current));
      }).catch((caught) => {
        if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
        const message = caught instanceof Error ? caught.message : "Live object inference failed";
        setInferenceError(message);
      }).finally(() => {
        objectBusyRef.current = false;
        tensorflowBusyRef.current = false;
      });
    };

    const runFaceMeshInference = (now: number) => {
      const worker = faceMeshWorkerRef.current;
      if (
        !showFaceMesh || !faceMeshReady || !worker || faceMeshBusyRef.current
        || !active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current
        || !isFrameReady(source)
      ) return;

      const { width, height } = getFrameDimensions(source);
      if (!width || !height) return;
      faceMeshBusyRef.current = true;
      const inputWidth = 160;
      const scale = Math.min(1, inputWidth / width);
      void createImageBitmap(source, {
        resizeWidth: Math.max(1, Math.round(width * scale)),
        resizeHeight: Math.max(1, Math.round(height * scale)),
        resizeQuality: "medium",
      }).then((bitmap) => {
        if (
          !active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current
          || faceMeshWorkerRef.current !== worker || !showFaceMesh
        ) {
          bitmap.close();
          faceMeshBusyRef.current = false;
          return;
        }
        const id = ++faceMeshRequestIdRef.current;
        worker.postMessage({ type: "frame", id, bitmap, timestamp: now }, [bitmap]);
      }).catch((caught: unknown) => {
        faceMeshBusyRef.current = false;
        setFaceMeshError(caught instanceof Error ? caught.message : "Face mesh frame preparation failed.");
      });
    };

    let inferenceFrame = 0;
    const tick = (now: number) => {
      if (!active || !runningRef.current || cameraGeneration !== cameraRequestIdRef.current) return;
      if (isFrameReady(source)) {
        syncCanvasGeometry();
        const { width, height } = getFrameDimensions(source);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        if (!document.hidden) {
          inferenceFrame += 1;
          watchdogFrameCountRef.current += 1;
          if (engineStatus.handReady && showHands) runHandInference(now);
          if (engineStatus.faceReady) runFaceInference(now);
          if (engineStatus.objectReady && showObjects && inferenceFrame % 6 === 0) runObjectInference(now);
          if (showFaceMesh && faceMeshReady && inferenceFrame % 3 === 0) runFaceMeshInference(now);
        }

        overlayFacesRef.current.forEach(({ box, points, detectionScore, match, similarity, sharpness, trackId, startedAt, movement, velocity, velocityX, velocityY, lastSeenAt }) => {
          const leadSeconds = Math.min(60, Math.max(0, now - lastSeenAt)) / 1000;
          const predictedX = box.x + velocityX * leadSeconds;
          const predictedY = box.y + velocityY * leadSeconds;
          const x = mirror ? canvas.width - predictedX - box.width : predictedX;
          const y = predictedY;
          const w = box.width;
          const h = box.height;
          const centerX = box.x + box.width / 2;
          const centerY = box.y + box.height / 2;
          const person = renderedObjectsRef.current.find((object) =>
            object.className === "person"
            && centerX >= object.bbox.x
            && centerX <= object.bbox.x + object.bbox.width
            && centerY >= object.bbox.y
            && centerY <= object.bbox.y + object.bbox.height * 0.55,
          );
          const nearbyHands = person
            ? renderedHandsRef.current.filter((hand) => {
              const handX = hand.landmarks.reduce((sum, point) => sum + point.x, 0) / hand.landmarks.length * canvas.width;
              const handY = hand.landmarks.reduce((sum, point) => sum + point.y, 0) / hand.landmarks.length * canvas.height;
              return handX >= person.bbox.x - person.bbox.width * 0.15
                && handX <= person.bbox.x + person.bbox.width * 1.15
                && handY >= person.bbox.y - person.bbox.height * 0.15
                && handY <= person.bbox.y + person.bbox.height * 1.15;
            })
            : [];
          const locked = !!match && similarity >= threshold;
          const accent = locked ? "#F5B727" : "#10B981";
          if (showHud) {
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

            const telemetry = getFaceTelemetry(points);
            const firstLine = locked && match ? `${match.profileName.toUpperCase()} · ${similarity.toFixed(1)}% MATCH` : cameraLabel("FACE DETECTED · SCANNING", lang);
            const secondLine = `DET ${(detectionScore * 100).toFixed(1)}% · L2 ${(match?.blendDistance ?? 0).toFixed(3)} · YAW ${telemetry.yaw}° · SHARP ${sharpness.toFixed(0)}%`;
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
            const sweepY = y + ((now / 14) % Math.max(h, 1));
            ctx.fillStyle = locked ? "rgba(245,183,39,0.18)" : "rgba(16,185,129,0.16)";
            ctx.fillRect(x, sweepY, w, 1);
            ctx.restore();
          }

          if (showHud) {
            const dwell = ((now - startedAt) / 1000).toFixed(1);
            const associations = [
              person ? `BODY ${person.trackId}` : "",
              ...nearbyHands.map((hand) => `${hand.handedness.toUpperCase()} ${hand.trackId}`),
            ].filter(Boolean).join(" · ");
            const telemetry = `${trackId} · ${dwell}s · ${movement} ${Math.round(velocity)}px/s · MATCH ${similarity.toFixed(1)}%${associations ? ` · ${associations}` : ""}`;
            ctx.save();
            ctx.font = "600 9px JetBrains Mono, monospace";
            const tagWidth = Math.min(canvas.width - 8, ctx.measureText(telemetry).width + 10);
            const tagX = Math.max(4, Math.min(x, canvas.width - tagWidth - 4));
            const tagY = Math.max(2, Math.min(canvas.height - 16, y + h + 4));
            ctx.fillStyle = "rgba(13,13,13,0.92)";
            ctx.fillRect(tagX, tagY, tagWidth, 14);
            ctx.fillStyle = accent;
            ctx.fillText(telemetry, tagX + 5, tagY + 10, tagWidth - 8);
            ctx.restore();
          }

        });

        if (showFaceMesh && faceMeshReady) {
          faceMeshLandmarksRef.current.forEach((face) => {
            if (face.length < 468) return;
            let minX = canvas.width;
            let minY = canvas.height;
            let maxX = 0;
            let maxY = 0;
            for (const point of face) {
              const x = (mirror ? 1 - point.x : point.x) * canvas.width;
              const y = point.y * canvas.height;
              minX = Math.min(minX, x);
              minY = Math.min(minY, y);
              maxX = Math.max(maxX, x);
              maxY = Math.max(maxY, y);
            }
            const bracket = Math.min(20, (maxX - minX) * 0.12, (maxY - minY) * 0.12);
            ctx.save();
            ctx.strokeStyle = "rgba(16,185,129,0.68)";
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(minX, minY + bracket); ctx.lineTo(minX, minY); ctx.lineTo(minX + bracket, minY);
            ctx.moveTo(maxX - bracket, minY); ctx.lineTo(maxX, minY); ctx.lineTo(maxX, minY + bracket);
            ctx.moveTo(minX, maxY - bracket); ctx.lineTo(minX, maxY); ctx.lineTo(minX + bracket, maxY);
            ctx.moveTo(maxX - bracket, maxY); ctx.lineTo(maxX, maxY); ctx.lineTo(maxX, maxY - bracket);
            ctx.stroke();
            ctx.fillStyle = "#10B981";
            face.forEach((point) => {
              ctx.beginPath();
              ctx.arc((mirror ? 1 - point.x : point.x) * canvas.width, point.y * canvas.height, 1.6, 0, Math.PI * 2);
              ctx.fill();
            });
            ctx.restore();
          });
        }

        if (showHands) {
          renderedHandsRef.current.forEach((hand) => {
            const leadSeconds = Math.min(60, Math.max(0, now - hand.lastSeenAt)) / 1000;
            const velocityX = mirror ? -hand.velocityX : hand.velocityX;
            const points = hand.landmarks.map((point) => ({
              x: (mirror ? 1 - point.x : point.x) * canvas.width + velocityX * leadSeconds,
              y: point.y * canvas.height + hand.velocityY * leadSeconds,
            }));
            ctx.save();
            ctx.strokeStyle = "#38BDF8";
            ctx.lineWidth = 2;
            ctx.shadowColor = "#38BDF8";
            ctx.shadowBlur = 5;
            ctx.beginPath();
            HAND_CONNECTIONS.forEach(([a, b]) => {
              const from = points[a];
              const to = points[b];
              if (!from || !to) return;
              ctx.moveTo(from.x, from.y);
              ctx.lineTo(to.x, to.y);
            });
            ctx.stroke();
            ctx.shadowBlur = 0;
            points.forEach((point, index) => {
              ctx.beginPath();
              ctx.fillStyle = index % 4 === 0 ? "#FFFFFF" : "#38BDF8";
              ctx.arc(point.x, point.y, index % 4 === 0 ? 3 : 2, 0, Math.PI * 2);
              ctx.fill();
            });
            if (showHud) {
              const wrist = points[0];
              if (wrist) {
                ctx.fillStyle = "rgba(13,13,13,0.92)";
                ctx.fillRect(Math.max(2, wrist.x - 75), Math.max(2, wrist.y - 28), 150, 18);
                ctx.strokeStyle = "#38BDF899";
                ctx.strokeRect(Math.max(2, wrist.x - 75), Math.max(2, wrist.y - 28), 150, 18);
                ctx.font = "600 9px JetBrains Mono, monospace";
                ctx.fillStyle = "#38BDF8";
                const dwell = ((now - hand.startedAt) / 1000).toFixed(1);
                ctx.fillText(`${hand.trackId} · ${hand.handedness.toUpperCase()} · ${hand.gesture} · ${dwell}s · ${hand.movement}`, Math.max(6, wrist.x - 70), Math.max(14, wrist.y - 16), 140);
              }
            }
            ctx.restore();
          });
        }
        if (showObjects) {
          renderedObjectsRef.current.forEach((object) => {
            const category = VEHICLE_CLASSES.has(object.className)
              ? "VEHICLE"
              : DEVICE_CLASSES.has(object.className) ? "DEVICE" : "OBJECT";
            const color = category === "VEHICLE" ? "#F97316" : category === "DEVICE" ? "#A855F7" : "#14B8A6";
            const dwell = ((now - object.startedAt) / 1000).toFixed(1);
            const label = `[${object.trackId} · ${category} · ${object.className.toUpperCase()} ${(object.score * 100).toFixed(0)}% · ${dwell}s · ${object.movement}]`;
            const leadSeconds = Math.min(60, Math.max(0, now - object.lastSeenAt)) / 1000;
            drawTacticalBox(ctx, {
              ...object.bbox,
              x: object.bbox.x + object.velocityX * leadSeconds,
              y: object.bbox.y + object.velocityY * leadSeconds,
            }, color, label, canvas.width, mirror);
          });
        }
        drawnFrames += 1;
        if (!reportedDraw) {
          setCanvasDrawn(true);
          reportedDraw = true;
        }
      }

      if (now - fpsTime >= 500) {
        const nextFps = Math.round((drawnFrames * 1000) / (now - fpsTime));
        fpsRef.current = nextFps;
        setFps(nextFps);
        if (
          performanceMode === "AUTO"
          && nextFps < 22
          && watchdogFrameCountRef.current > 30
          && !((navigator.hardwareConcurrency || 0) >= 4 && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent))
          && deviceTier < 3
          && now - lastTierDowngradeAtRef.current >= 5000
        ) {
          lastTierDowngradeAtRef.current = now;
          setDeviceTier((tier) => (tier < 3 ? (tier + 1) as DeviceTier : tier));
        }
        setCanvasDrawCount((count) => count + drawnFrames);
        drawnFrames = 0;
        fpsTime = now;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      active = false;
      observer.disconnect();
      cancelAnimationFrame(rafRef.current);
      persistPendingMetrics(performance.now(), latencyRef.current);
    };
  }, [running, sourceReady, engineStatus.faceReady, engineStatus.handReady, engineStatus.objectReady, cameraSource, lang, mirror, performanceMode, deviceTier, showHud, showHands, showObjects, showFaceMesh, faceMeshReady, threshold, logSighting, recordSessionInference, touchMobile, updateCamera, updateRuntime]);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    if (!consent) {
      setError(t("Verify opt-in consent before enrolling photos.", "تحقق من الموافقة قبل تسجيل الصور."));
      return;
    }
    const selected = Array.from(files).filter((file) => /^image\/(jpeg|png|webp)$/.test(file.type));
    if (!selected.length) return;
    const id = `VT-OPT-CAM-${Date.now()}`;
    let urls: string[];
    try {
      urls = await Promise.all(selected.map(createLocalPhotoDataUrl));
    } catch (caught) {
      if (!isMountedRef.current || (caught instanceof DOMException && caught.name === "AbortError")) return;
      setError(caught instanceof Error ? caught.message : "Could not prepare the enrollment photos.");
      return;
    }
    if (!isMountedRef.current) return;
    const profile: Profile = {
      id,
      subjectName: `Opt-In Subject ${profiles.length + 1}`,
      roleOrNotes: "Opt-In Primary Subject — Live Reference Set",
      consentGranted: true,
      enrolledAt: new Date().toISOString(),
      photos: urls,
      custom: true,
    };
    updateDescriptorManifestHash([...profiles, profile]);
    setProfiles((current) => [...current, profile]);
    upsertStoredProfile({
      id,
      label: profile.subjectName,
      consentGranted: true,
      consentTimestamp: profile.enrolledAt,
      photos: urls,
      custom: true,
    });
    setSelectedProfile(id);
    const bank = getDescriptorBank();
    for (const photo of urls.slice(0, MAX_ACTIVE_REFERENCE_PHOTOS)) {
      try {
        const indexed = await indexReferencePhoto(id, profile.subjectName, photo);
        if (!isMountedRef.current) return;
        bank.push(indexed);
        setPhotoIndex((current) => [...current, indexed]);
      } catch (caught) {
        if (!isMountedRef.current || (caught instanceof DOMException && caught.name === "AbortError")) return;
        setError(caught instanceof Error ? caught.message : "Could not index the local reference photo.");
      }
    }
    setDescriptorBank([...bank]);
  }, [consent, profiles, t, upsertStoredProfile]);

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
    const match = activeMatchRef.current;
    const liveCanvas = liveCaptureCanvasRef.current;
    if (!match || !liveSignal || !liveCanvas) return;
    const entry: LogEntry = {
      id: `DT-${Date.now()}`,
      subjectName: match.profileName,
      similarity: match.percentage,
      distance: match.blendDistance,
      timestamp: new Date().toISOString(),
      snapshot: liveCanvas.toDataURL("image/jpeg", 0.9),
      kind: "confirmed",
    };
    setSessionLog((current) => [entry, ...current]);
    const snapshot = liveCanvas.toDataURL("image/jpeg", 0.55);
    if (activeMatchEventIdRef.current) {
      updateEventStatus(activeMatchEventIdRef.current, "CONFIRMED", {
        timestamp: entry.timestamp,
        label: `${match.profileName} · OPERATOR CONFIRMED`,
        confidence: match.percentage,
        snapshot,
      });
    } else {
      recordSessionEvent({
        id: entry.id,
        category: "FACE",
        label: `${match.profileName} · OPERATOR CONFIRMED`,
        confidence: match.percentage,
        status: "CONFIRMED",
        profileId: match.profileId,
        distance: match.blendDistance,
        snapshot,
      });
    }
    recordSessionConfirmation();
    activeMatchRef.current = null;
    pendingIdentityRef.current = null;
    setActiveMatch(null);
    setLiveSignal(false);
    peakRef.current = null;
    activeMatchEventIdRef.current = null;
  }, [liveSignal, recordSessionEvent, recordSessionConfirmation, updateEventStatus]);

  const dismissMatch = useCallback(() => {
    if (activeMatchEventIdRef.current) updateEventStatus(activeMatchEventIdRef.current, "ARCHIVED");
    activeMatchRef.current = null;
    pendingIdentityRef.current = null;
    setActiveMatch(null);
    setLiveSignal(false);
    peakRef.current = null;
    activeMatchEventIdRef.current = null;
  }, [updateEventStatus]);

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
  const referencePhotoCount = profiles.reduce((total, profile) => {
    if (profile.id !== "VT-OPT-MN01" && profile.id !== "VT-OPT-AW02" && !photoIndex.some((entry) => entry.profileId === profile.id)) return total;
    return total + getActiveReferencePhotos(profile).length;
  }, 0);
  const sourceIsLive = running && sourceReady && (cameraSource === "local"
    ? !!videoRef.current
      && videoRef.current.readyState >= 2
      && !videoRef.current.paused
      && !!streamRef.current?.active
      && streamRef.current.getVideoTracks().some((track) => track.readyState === "live")
    : !!imageRef.current?.complete && (imageRef.current.naturalWidth > 0) && (imageRef.current.naturalHeight > 0));
  const tierNames = {
    1: lang === "ar" ? "الفئة 1 · حاسوب قوي" : "TIER 1 · HIGH",
    2: lang === "ar" ? "الفئة 2 · متوازن" : "TIER 2 · BALANCED",
    3: lang === "ar" ? "الفئة 3 · هاتف خفيف" : "TIER 3 · MOBILE",
  } satisfies Record<DeviceTier, string>;
  const performanceLabel = lang === "ar"
    ? `وضع الأداء: ${performanceMode}${performanceMode === "AUTO" ? ` (${tierNames[deviceTier]})` : ""}`
    : `PERFORMANCE MODE: ${performanceMode}${performanceMode === "AUTO" ? ` (${tierNames[deviceTier]})` : ""}`;
  const cyclePerformanceMode = () => setPerformanceMode((mode) => mode === "AUTO" ? "LITE" : mode === "LITE" ? "FULL" : "AUTO");
  const resolution = running && videoRef.current
    ? (() => {
      const source = activeSourceRef.current;
      if (!source) return "WAITING";
      const size = getFrameDimensions(source);
      return size.width && size.height ? `${size.width}x${size.height}` : "CONNECTING";
    })()
    : performanceMode === "AUTO"
      ? deviceTier === 1 ? "1280x720" : deviceTier === 2 ? "854x480" : "480x360"
      : performanceMode === "LITE" ? "480x360" : captureResolution;

  return (
    <div className="fixed inset-x-0 top-14 bottom-0 z-30 grid min-w-0 max-w-full grid-cols-1 grid-rows-[auto_auto_auto] items-start overflow-x-hidden overflow-y-auto bg-[#121212] text-foreground lg:top-16 lg:grid-rows-1 lg:grid-cols-[minmax(220px,260px)_minmax(0,1fr)_minmax(240px,300px)] lg:items-stretch lg:overflow-hidden">
      <aside className="order-3 hidden min-h-0 min-w-0 flex-col border-e border-[#2A2A2A] bg-[#141414] lg:order-1 lg:flex">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#2A2A2A] px-3">
          <div>
            <div className={`${mono} text-foreground`}>{cameraLabel("OPT-IN REFERENCE DATASET", lang)}</div>
            <div className="mt-1 text-[9px] text-muted-foreground">{cameraLabel("LOCAL CONSENT-VERIFIED INDEX", lang)}</div>
          </div>
          <span className={`${mono} rounded-sm border border-[#10B981]/40 bg-[#10B981]/10 px-2 py-1 text-[#10B981]`}>
            {indexedCount} {lang === "ar" ? "مفهرسة" : "INDEXED"}
          </span>
        </div>

        <div className="shrink-0 space-y-2 p-3">
          <label className="flex h-9 items-center gap-2 border border-[#2A2A2A] bg-[#1B1B1B] px-2">
            <Search className="h-3.5 w-3.5 text-muted-foreground" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={cameraLabel("FILTER SUBJECTS", lang)} className="min-w-0 flex-1 bg-transparent font-mono text-[10px] uppercase outline-none placeholder:text-muted-foreground" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => fileRef.current?.click()} className={`${mono} flex h-9 items-center justify-center gap-1.5 border border-[#F5B727]/50 bg-[#F5B727]/10 text-[#F5B727] hover:bg-[#F5B727]/15`}>
              <Upload className="h-3.5 w-3.5" /> {cameraLabel("ADD PHOTO", lang)}
            </button>
            <button onClick={captureForEnrollment} className={`${mono} flex h-9 items-center justify-center gap-1.5 border border-[#2A2A2A] text-muted-foreground hover:text-foreground`}>
              <Camera className="h-3.5 w-3.5" /> {cameraLabel("CAPTURE", lang)}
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
            <span className={`${mono} text-muted-foreground`}>{cameraLabel("DRAG & DROP OR MULTI-UPLOAD", lang)}</span>
            <span className={`${mono} ${consent ? "text-[#10B981]" : "text-[#EF4444]"}`}>{consent ? "CONSENT ✓" : "CONSENT ?"}</span>
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="accent-[#F5B727]" />
            <span className={`${mono}`}>{cameraLabel("OPT-IN CONSENT VERIFIED", lang)}</span>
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
                    {getActiveReferencePhotos(profile).slice(0, 4).map((photo) => (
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
                    {getProfileIndexLabel(profile, entries, engineReady, lang)}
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
            <span className={`${mono}`}>{cameraLabel("SIMILARITY THRESHOLD", lang)}</span>
            <span className={`${mono} text-[#F5B727]`}>{threshold}%</span>
          </div>
          <input aria-label="Similarity threshold" type="range" min={50} max={95} value={threshold} onChange={(event) => setThreshold(Number(event.target.value))} className="h-1 w-full accent-[#F5B727]" />
          {([
            ["SHOW BOUNDING BRACKETS & HUD", showHud, setShowHud],
            ["SHOW 478-PT DENSE FACE MESH", showFaceMesh, setShowFaceMesh],
            ["SHOW HAND & FINGER SKELETON (21-PT)", showHands, setShowHands],
            ["SHOW OBJECT & VEHICLE DETECTION (80-CLASS)", showObjects, setShowObjects],
            ["MIRROR WEBCAM FEED", mirror, setMirror],
          ] as const).map(([label, checked, setter]) => (
            <label key={label} className="mt-3 flex cursor-pointer items-center justify-between">
              <span className={`${mono} text-muted-foreground`}>{cameraLabel(label, lang)}</span>
              <input type="checkbox" checked={checked} onChange={(event) => setter(event.target.checked)} className="h-4 w-4 accent-[#10B981]" />
            </label>
          ))}
        </div>
      </aside>

      <main className="relative z-0 order-1 flex min-h-0 w-full min-w-0 max-w-full flex-col overflow-x-hidden bg-[#121212] lg:order-2">
        <div className="flex min-h-12 max-w-full shrink-0 flex-wrap items-center gap-1 overflow-x-hidden border-b border-[#2A2A2A] px-2 py-1.5 lg:h-auto lg:min-h-12 lg:gap-1.5 lg:px-2 lg:py-1">
          {!running ? (
            <button aria-label={cameraLabel("START CAMERA DETECTION", lang)} disabled={isStartingRef.current} onClick={() => void startCamera()} className={`${mono} flex h-9 shrink-0 items-center gap-2 rounded-sm bg-[#F5B727] px-3 font-bold text-black disabled:cursor-not-allowed disabled:opacity-50`}>
              <Video className="h-4 w-4" /><span className="hidden sm:inline">{cameraLabel("START CAMERA DETECTION", lang)}</span>
            </button>
          ) : (
            <button aria-label={cameraLabel("STOP CAMERA", lang)} onClick={stopCamera} className={`${mono} flex h-9 shrink-0 items-center gap-2 rounded-sm border border-[#EF4444] px-3 text-[#EF4444]`}>
              <CameraOff className="h-4 w-4" /><span className="hidden sm:inline">{cameraLabel("STOP CAMERA", lang)}</span>
            </button>
          )}
          <select value={cameraSource} onChange={(event) => {
            stopCamera();
            setCameraSource(event.target.value as "local" | "esp32");
            setError("");
          }} className="h-9 min-w-36 border border-[#2A2A2A] bg-[#1B1B1B] px-2 font-mono text-[10px] uppercase outline-none">
            <option value="local">{cameraLabel("INTEGRATED CAMERA", lang)}</option>
            <option value="esp32">{cameraLabel("ESP32-CAM IP STREAM", lang)}</option>
          </select>
          {cameraSource === "local" ? (
            <select value={deviceId} onChange={(event) => {
              if (runningRef.current || isStartingRef.current) stopCamera();
              setDeviceId(event.target.value);
              setError("");
            }} className="h-9 min-w-32 border border-[#2A2A2A] bg-[#1B1B1B] px-2 font-mono text-[10px] uppercase outline-none">
              {devices.map((device, index) => (
                <option key={device.deviceId} value={device.deviceId}>{device.label || `WEBCAM ${index + 1}`}</option>
              ))}
            </select>
          ) : (
            <input aria-label="ESP32-CAM stream URL" value={esp32Url} onChange={(event) => setEsp32Url(event.target.value)} placeholder="http://192.168.1.50:81/stream" className="h-9 min-w-0 flex-1 border border-[#2A2A2A] bg-[#1B1B1B] px-2 font-mono text-[10px] outline-none" />
          )}
          {cameraSource === "local" && !running && !touchMobile && (
            <select
              value={captureResolution}
              onChange={(event) => setCaptureResolution(event.target.value as "640x480" | "1280x720")}
              aria-label="Capture resolution"
              className="h-9 border border-[#2A2A2A] bg-[#1B1B1B] px-2 font-mono text-[10px] uppercase outline-none"
            >
              <option value="640x480">640×480</option>
              <option value="1280x720">1280×720</option>
            </select>
          )}
          <span className={`${mono} hidden border border-[#2A2A2A] px-1.5 py-1 text-muted-foreground sm:inline-flex`}>{resolution}</span>
          <span className={`${mono} border border-[#2A2A2A] px-1.5 py-1 text-[9px] ${engineStatus.faceReady ? "text-[#10B981]" : engineStatus.faceLoading ? "text-[#F5B727]" : "text-[#EF4444]"}`}>FACE: {engineStatus.faceReady ? "READY" : engineStatus.faceLoading ? "LOADING" : "UNAVAILABLE"}</span>
          <span className={`${mono} border border-[#2A2A2A] px-1.5 py-1 text-[9px] ${engineStatus.handReady ? "text-[#10B981]" : engineStatus.handLoading ? "text-[#F5B727]" : "text-[#EF4444]"}`}>HANDS: {engineStatus.handReady ? "READY" : engineStatus.handLoading ? "LOADING" : "UNAVAILABLE"}</span>
          <span className={`${mono} border border-[#2A2A2A] px-1.5 py-1 text-[9px] ${engineStatus.objectReady ? "text-[#10B981]" : engineStatus.objectLoading ? "text-[#F5B727]" : "text-[#EF4444]"}`}>OBJECTS: {engineStatus.objectReady ? "READY" : engineStatus.objectLoading ? "LOADING" : "UNAVAILABLE"}</span>
          <span className={`${mono} hidden border border-[#2A2A2A] px-1.5 py-1 text-[9px] text-[#F5B727] sm:inline-flex`}>REF: {indexedCount}/{referencePhotoCount}</span>
          <span className={`${mono} hidden text-[9px] sm:inline-flex ${running ? "text-[#10B981]" : "text-muted-foreground"}`}>{running ? "● LIVE" : "○ STANDBY"}</span>
          <button onClick={cyclePerformanceMode} className={`${mono} max-w-full truncate border border-[#F5B727]/40 px-1.5 py-1 text-[9px] text-[#F5B727]`} aria-label="Change performance mode">{performanceLabel}</button>
          {error && <span role="alert" className={`${mono} max-w-full min-w-0 truncate text-[9px] text-[#EF4444]`}>{error}</span>}
          {inferenceError && <span className={`${mono} max-w-full min-w-0 truncate text-[9px] text-[#EF4444]`}>INFERENCE: {inferenceError}</span>}
          {faceMeshError && showFaceMesh && <span className={`${mono} max-w-full min-w-0 truncate text-[9px] text-[#EF4444]`}>FACE MESH: {faceMeshError}</span>}
        </div>

          <div className="relative aspect-[4/3] w-full min-w-0 shrink-0 p-0 lg:aspect-auto lg:min-h-0 lg:flex-1 lg:p-3">
            <div ref={stageRef} className="relative h-full w-full overflow-hidden border border-[#2A2A2A] bg-[#0D0D0D]">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                onLoadedData={() => {
                  const video = videoRef.current;
                  if (video && video.readyState >= 2) setSourceReady(true);
                }}
                onPlaying={() => {
                  const video = videoRef.current;
                  if (video && video.readyState >= 2 && !video.paused) {
                    setSourceReady(true);
                    setError("");
                  }
                  if (!runningRef.current) {
                    runningRef.current = true;
                    setRunning(true);
                  }
                }}
                className={`absolute inset-0 h-full w-full object-contain ${cameraSource === "local" ? "" : "hidden"} ${mirror ? "-scale-x-100" : ""}`}
              />
              <img
                ref={imageRef}
                crossOrigin="anonymous"
                alt="ESP32-CAM live stream"
                onLoad={() => {
                  if (cameraSource === "esp32") {
                    setSourceReady(true);
                    setError("");
                  }
                }}
                onError={() => {
                  setSourceReady(false);
                  if (!runningRef.current || cameraSource !== "esp32") return;
                  const attempt = ++reconnectAttemptsRef.current;
                  if (attempt <= 3) {
                    setError(`ESP32-CAM stream interrupted; reconnecting (${attempt}/3). Verify CORS and browser network policy.`);
                    reconnectTimerRef.current = window.setTimeout(() => setStreamEpoch((value) => value + 1), 2500);
                  } else {
                    stopCamera();
                    setCameraSource("local");
                    setError("ESP32-CAM reconnect failed. Returned to integrated camera selection.");
                  }
                }}
                className={`absolute inset-0 h-full w-full object-contain ${cameraSource === "esp32" ? "" : "hidden"} ${mirror ? "-scale-x-100" : ""}`}
              />
              <canvas ref={canvasRef} className="pointer-events-none absolute z-10" />
              {preflightVisible && (
                <div className="absolute inset-0 z-30 grid place-items-center bg-[#0D0D0D]/95 p-4">
                  <div className="w-full max-w-sm border border-[#F5B727]/40 bg-[#141414] p-4 shadow-xl">
                    <div className="mb-4 flex items-center gap-2 font-mono text-xs font-semibold tracking-[0.12em] text-[#F5B727]">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-[#F5B727]" />
                      INITIALIZING VISION ENGINES...
                    </div>
                    <div className="space-y-2 font-mono text-[10px] uppercase tracking-[0.06em]">
                      {([
                        ["Face Recognition Engine", engineStatus.faceReady, engineStatus.faceLoading, true],
                        ["Hand Skeleton 21-PT Engine", engineStatus.handReady, engineStatus.handLoading, showHands],
                        ["Object Detector 80-Class", engineStatus.objectReady, engineStatus.objectLoading, showObjects],
                      ] as const).map(([label, ready, loading, enabled]) => (
                        <div key={label} className="flex items-center justify-between gap-3 border-t border-[#2A2A2A] pt-2">
                          <span className="min-w-0 text-muted-foreground">{label}</span>
                          <span className={enabled ? ready ? "shrink-0 text-[#10B981]" : loading ? "shrink-0 text-[#F5B727]" : "shrink-0 text-[#EF4444]" : "shrink-0 text-muted-foreground"}>
                            {!enabled ? "DISABLED" : ready ? "READY" : loading ? "LOADING..." : "UNAVAILABLE"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              {cameraSource === "local" && (
                <button onClick={flipCamera} className="absolute right-2.5 top-2.5 z-20 border border-[#F5B727]/70 bg-[#0D0D0D]/70 px-2.5 py-2 font-mono text-[10px] uppercase tracking-wider text-[#F5B727] backdrop-blur-md lg:hidden">
                    {lang === "ar" ? `قلب الكاميرا · ${facingMode === "user" ? "أمامي" : "خلفي"}` : `FLIP CAMERA · ${facingMode === "user" ? "FRONT" : "REAR"}`}
                </button>
              )}
              {running && (
                <div className="pointer-events-none absolute inset-x-2 bottom-2 z-40 max-w-[calc(100%-1rem)] border border-[#10B981]/50 bg-[#0D0D0D]/90 px-2.5 py-1.5 font-mono text-[10px] uppercase leading-4 tracking-[0.04em] text-[#10B981] sm:inset-x-auto sm:bottom-5 sm:left-5 sm:max-w-[calc(100%-2.5rem)]">
                  <div>LIVE FPS · {fps}</div>
                  <div>LANDMARKS {showFaceMesh ? 478 : 0}</div>
                  <div className="flex flex-wrap gap-x-2">
                    <span>FACE {inferenceTimes.face ?? "n/a"} ms</span>
                    <span>HANDS {inferenceTimes.hands ?? "n/a"} ms</span>
                    <span>OBJECTS {inferenceTimes.objects ?? "n/a"} ms</span>
                  </div>
                </div>
              )}
            </div>
          </div>

        <div className="grid min-h-14 shrink-0 grid-cols-2 border-t border-[#2A2A2A] bg-[#141414] sm:grid-cols-4 lg:grid-cols-8">
          {[
            ["RENDER FPS", `${fps} FPS`],
            ["LATENCY", `${latency} ms`],
            ["FACES IN FRAME", String(faceCount).padStart(2, "0")],
            ["HANDS / JOINTS", `${handCount} / ${handCount * 21}`],
            ["OBJECTS IN FRAME", String(objectCount).padStart(2, "0")],
            ["PEAK SIMILARITY", `${peak.toFixed(1)}%`],
            ["TENSORS", String(tensorCount)],
            ["CANVAS DRAWN", canvasDrawn ? `YES · ${canvasDrawCount}` : "NO"],
          ].map(([label, value]) => (
            <div key={label} className="grid content-center border-e border-b border-[#2A2A2A] px-1.5 py-1 last:border-e-0 sm:px-2 lg:border-b-0 lg:px-3">
              <span className={`${mono} text-muted-foreground`}>{label}</span>
              <span className={`${mono} mt-1 text-sm text-[#F5B727]`}>{value}</span>
            </div>
          ))}
        </div>
      </main>

      <aside className="relative z-10 order-2 flex w-full min-w-0 max-w-full flex-col overflow-x-hidden border-y border-[#2A2A2A] bg-[#141414] lg:order-3 lg:min-h-0 lg:border-y-0">
        <div className="flex h-12 shrink-0 items-center border-b border-[#2A2A2A] px-3">
          <span className={`${mono}`}>{cameraLabel("MATCH COMPARISON & OPERATOR REVIEW", lang)}</span>
        </div>
        <div className="shrink-0 border-b border-[#2A2A2A] p-3">
          <div className={`${mono} mb-2 text-muted-foreground`}>{cameraLabel("LIVE VISUAL COMPARISON", lang)}</div>
          {activeMatch ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className={`${mono} mb-1 text-muted-foreground`}>{cameraLabel("ENROLLED REFERENCE", lang)}</div>
                  <img src={activeMatch.photoPath} alt="Enrolled reference" className="h-32 w-full object-cover border border-[#2A2A2A] bg-[#0D0D0D]" />
                </div>
                <div>
                  <div className={`${mono} mb-1 text-muted-foreground`}>{cameraLabel("LIVE WEBCAM CAPTURE", lang)}</div>
                  <div className="relative h-32 overflow-hidden border border-[#2A2A2A] bg-[#0D0D0D]">
                    <canvas
                      ref={liveCaptureCanvasRef}
                      width={320}
                      height={256}
                      role="img"
                      aria-label="Live mirrored face crop"
                      className="h-full w-full"
                    />
                    {!sourceIsLive && (
                      <div className="absolute inset-0 grid place-items-center bg-[#0D0D0D]/60 text-center">
                        <div>
                          <span className={`${mono} border border-[#F5B727]/50 bg-[#0D0D0D]/90 px-2 py-1 text-[#F5B727]`}>
                            {cameraSource === "local" && (videoRef.current?.readyState ?? 0) < 2
                              ? cameraLabel("SIGNAL LOST", lang)
                              : cameraLabel("SCANNING LIVE FEED...", lang)}
                          </span>
                          <div className={`${mono} mt-2 text-muted-foreground`}>{cameraLabel("SCANNING LIVE FEED...", lang)}</div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="mt-3 text-center">
                <div className="font-mono text-4xl font-bold text-[#F5B727]">{activeMatch.percentage.toFixed(1)}%</div>
                <div className={`${mono} mt-1 text-muted-foreground`}>DIST: {activeMatch.blendDistance.toFixed(3)}</div>
                <div className={`${mono} mt-1 text-muted-foreground`}>ANGLE MATCH: {activeMatch.angleMatch.toFixed(1)}% · COSINE: {activeMatch.cosine.toFixed(3)}</div>
                <div className={`${mono} mt-2 text-[#EF4444]`}>{cameraLabel("VISUAL SIMILARITY — AWAITING OPERATOR REVIEW", lang)}</div>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button onClick={confirmMatch} disabled={!liveSignal} className={`${mono} flex h-10 items-center justify-center gap-1.5 bg-[#10B981] font-bold text-black disabled:cursor-not-allowed disabled:opacity-40`}><Check className="h-4 w-4" /> {cameraLabel("OPERATOR CONFIRM", lang)}</button>
                  <button onClick={dismissMatch} className={`${mono} h-10 border border-[#2A2A2A] text-muted-foreground`}>{cameraLabel("DISMISS", lang)}</button>
                </div>
              </div>
            </>
          ) : (
            <div className="grid h-72 place-items-center border border-dashed border-[#2A2A2A] text-center">
              <div>
                <Video className="mx-auto h-6 w-6 text-muted-foreground" />
                <p className={`${mono} mt-3 text-muted-foreground`}>{cameraLabel("NO LIVE LOCK", lang)}</p>
                <p className="mt-1 text-xs text-muted-foreground">{cameraLabel("Visual comparisons appear at the threshold.", lang)}</p>
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-[#2A2A2A] px-3">
            <span className={`${mono}`}>{cameraLabel("DETECTED ENTITIES STREAM", lang)}</span>
            <span className={`${mono} text-[#10B981]`}>{entities.length} {lang === "ar" ? "نشطة" : "ACTIVE"}</span>
          </div>
          <div className="max-h-36 shrink-0 overflow-y-auto border-b border-[#2A2A2A] p-2" aria-live="polite">
            {entities.length ? entities.map((entity) => (
              <div key={entity.id} className="mb-1 flex items-center gap-2 border border-[#2A2A2A] bg-[#1B1B1B] px-2 py-1.5">
                <EntityIcon category={entity.category} />
                <span className={`${mono} text-muted-foreground`}>{entity.category}:</span>
                <span className="min-w-0 flex-1 truncate text-xs">{entity.label}</span>
                <span className={`${mono} text-[#F5B727]`}>{entity.confidence.toFixed(0)}%</span>
              </div>
            )) : (
              <div className={`${mono} px-2 py-3 text-center text-muted-foreground`}>{cameraLabel(running ? "SCANNING LIVE FEED..." : "NO ACTIVE DETECTIONS", lang)}</div>
            )}
          </div>
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-[#2A2A2A] px-3">
            <span className={`${mono}`}>{cameraLabel("DETECTION SESSION LOG", lang)}</span>
            <button onClick={exportLog} disabled={!sessionLog.length} className={`${mono} flex items-center gap-1 text-[#F5B727] disabled:text-muted-foreground`}><Download className="h-3.5 w-3.5" /> {cameraLabel("EXPORT LOG", lang)}</button>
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
            {sessionLog.length === 0 && <p className={`${mono} p-4 text-center text-muted-foreground`}>{cameraLabel("NO OPERATOR CONFIRMATIONS THIS SESSION", lang)}</p>}
          </div>
        </div>
      </aside>

      <section className="order-3 space-y-3 p-3 lg:hidden">
        <details className="border border-[#2A2A2A] bg-[#141414]">
          <summary className="cursor-pointer px-3 py-3 font-mono text-[10px] uppercase tracking-[0.08em] text-[#F5B727]">
            {cameraLabel("REFERENCE DATASET", lang)} · {indexedCount} {lang === "ar" ? "مفهرسة" : "INDEXED"}
          </summary>
          <div className="space-y-3 border-t border-[#2A2A2A] p-3">
            <label className="flex h-9 items-center gap-2 border border-[#2A2A2A] bg-[#1B1B1B] px-2">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={cameraLabel("FILTER SUBJECTS", lang)} className="min-w-0 flex-1 bg-transparent font-mono text-[10px] uppercase outline-none placeholder:text-muted-foreground" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => fileRef.current?.click()} className={`${mono} flex h-10 items-center justify-center gap-1.5 border border-[#F5B727]/50 bg-[#F5B727]/10 text-[#F5B727]`}>
                <Upload className="h-3.5 w-3.5" /> {cameraLabel("ADD PHOTO", lang)}
              </button>
              <button onClick={captureForEnrollment} className={`${mono} flex h-10 items-center justify-center gap-1.5 border border-[#2A2A2A] text-muted-foreground`}>
                <Camera className="h-3.5 w-3.5" /> {cameraLabel("CAPTURE", lang)}
              </button>
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="h-4 w-4 accent-[#F5B727]" />
              <span className={mono}>{cameraLabel("OPT-IN CONSENT VERIFIED", lang)}</span>
            </label>
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {filteredProfiles.map((profile) => {
                const entries = photoIndex.filter((item) => item.profileId === profile.id);
                return (
                  <button key={profile.id} onClick={() => setSelectedProfile(profile.id)} className={`flex w-full items-center gap-2 border border-[#2A2A2A] bg-[#1B1B1B] p-2 text-start ${selectedProfile === profile.id ? "border-s-2 border-s-[#F5B727]" : ""}`}>
                    {profile.photos[0]
                      ? <img src={profile.photos[0]} alt="" className="h-12 w-12 shrink-0 object-cover" />
                      : <UserPlus className="h-8 w-8 shrink-0 text-muted-foreground" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold">{profile.subjectName}</span>
                      <span className={`${mono} block text-muted-foreground`}>{profile.id}</span>
                      <span className={`${mono} block ${entries.some((entry) => entry.status === "indexed") ? "text-[#10B981]" : "text-muted-foreground"}`}>
                        {getProfileIndexLabel(profile, entries, engineReady, lang)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </details>

        <details className="border border-[#2A2A2A] bg-[#141414]">
          <summary className="cursor-pointer px-3 py-3 font-mono text-[10px] uppercase tracking-[0.08em] text-[#F5B727]">
            {cameraLabel("OPERATOR CONTROLS", lang)}
          </summary>
          <div className="space-y-3 border-t border-[#2A2A2A] p-3">
            <div className="flex items-center justify-between">
              <span className={mono}>{cameraLabel("SIMILARITY THRESHOLD", lang)}</span>
              <span className={`${mono} text-[#F5B727]`}>{threshold}%</span>
            </div>
            <input aria-label="Similarity threshold" type="range" min={50} max={95} value={threshold} onChange={(event) => setThreshold(Number(event.target.value))} className="h-2 w-full accent-[#F5B727]" />
            {([
              ["SHOW BOUNDING BRACKETS & HUD", showHud, setShowHud],
              ["SHOW 478-PT DENSE FACE MESH", showFaceMesh, setShowFaceMesh],
              ["SHOW HAND & FINGER SKELETON (21-PT)", showHands, setShowHands],
              ["SHOW OBJECT & VEHICLE DETECTION (80-CLASS)", showObjects, setShowObjects],
              ["MIRROR WEBCAM FEED", mirror, setMirror],
            ] as const).map(([label, checked, setter]) => (
              <label key={label} className="flex min-h-10 items-center justify-between gap-3">
                <span className={`${mono} text-muted-foreground`}>{cameraLabel(label, lang)}</span>
                <input type="checkbox" checked={checked} onChange={(event) => setter(event.target.checked)} className="h-5 w-5 shrink-0 accent-[#10B981]" />
              </label>
            ))}
            <button onClick={cyclePerformanceMode} className={`${mono} w-full border border-[#F5B727]/40 px-2 py-2 text-[#F5B727]`}>{performanceLabel}</button>
          </div>
        </details>
      </section>
    </div>
  );
}
