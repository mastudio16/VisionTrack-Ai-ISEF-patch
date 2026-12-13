import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { CircleAlert, Radio, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/i18n";
import { Btn, Panel } from "@/components/vt/ui";
import { SearchMap, type DetectionPin, type MapTrajectory } from "@/components/vt/SearchMap";
import { VisionBoxRelayFeed } from "@/components/vt/VisionBoxRelayFeed";

type ApiCase = {
  id: number;
  case_code: string;
  name: string;
  age: number;
  last_seen_location: string;
  last_seen_lat: number | null;
  last_seen_lng: number | null;
  initial_last_seen_location: string;
  initial_last_seen_lat: number | null;
  initial_last_seen_lng: number | null;
  last_seen_at: string | null;
  sighting_status: "last_known" | "sighted";
  priority: number;
  description: string;
  photo_url: string | null;
  status: "active" | "found";
  created_at: string;
};
type ApiCaseNotification = {
  id: number;
  missing_person_id: number;
  case_code: string;
  person_name: string;
  created_at: string;
};
type ApiDetection = {
  id: number;
  node_id: string;
  missing_person_id: number | null;
  detection_source: "hardware" | "yolo_person" | "zone_alert" | "face_match";
  zone_id?: number | string | null;
  alert_reason?: "zone_entry" | "loitering" | null;
  zone_name?: string | null;
  track_id: string | null;
  source_face_id?: string | null;
  bounding_box?: [number, number, number, number] | null;
  confidence_score: number;
  face_similarity?: number | null;
  lat: number;
  lng: number;
  snapshot_url: string | null;
  verification_status: "pending_review" | "confirmed" | "dismissed";
  detected_at: string;
  case_code: string | null;
  person_name: string | null;
  person_age: number | null;
  person_photo_url: string | null;
  person_description: string | null;
  person_last_seen_location: string | null;
  person_last_seen_lat: number | null;
  person_last_seen_lng: number | null;
  person_initial_last_seen_location: string | null;
  person_initial_last_seen_lat: number | null;
  person_initial_last_seen_lng: number | null;
  person_last_seen_at?: string | null;
  person_sighting_status?: "last_known" | "sighted" | null;
  review_action?: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  location_name: string;
};
type ApiFaceStatus = {
  ready: boolean;
  loading: boolean;
  error: string | null;
  similarityThreshold: number;
  models: { name: string; license: string }[];
  enrolledCases: { missing_person_id: number; reference_count: number }[];
};
type ApiFaceBinding = {
  id: number;
  node_id: string;
  face_id: string;
  missing_person_id: number;
  case_code: string;
  person_name: string;
  case_status: "active" | "found";
};
type ApiNode = {
  node_id: string;
  node_type: string;
  location_name: string;
  lat: number | null;
  lng: number | null;
  online: boolean;
  lastSeen: string | null;
  health?: {
    deviceUptimeSeconds: number | null;
    sessionUptimeSeconds: number;
    reportedFrameDrops: number;
    framesReceived: number;
    framesProcessed: number;
    framesSkipped: number;
    frameDropRate: number;
    averageInferenceMs: number | null;
    lastFrameAt: string | null;
  };
};

const DEFAULT_VISIONBOX_NODES: ApiNode[] = [
  {
    node_id: "VisionBox-01",
    node_type: "fixed_box",
    location_name: "Ramses Square",
    lat: null,
    lng: null,
    online: false,
    lastSeen: null,
  },
  {
    node_id: "VisionBox-02",
    node_type: "fixed_box",
    location_name: "Garden City Camera",
    lat: null,
    lng: null,
    online: false,
    lastSeen: null,
  },
];

function ensureVisionBoxDefaults(nodes: ApiNode[]) {
  const byNodeId = new Map(DEFAULT_VISIONBOX_NODES.map((node) => [node.node_id, node]));
  for (const node of nodes) {
    const fallback = byNodeId.get(node.node_id);
    byNodeId.set(node.node_id, fallback
      ? { ...fallback, ...node, location_name: node.location_name || fallback.location_name }
      : node);
  }
  return [...byNodeId.values()].sort((a, b) => a.node_id.localeCompare(b.node_id));
}

function formatUptime(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

async function readApi<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "The server could not complete that request.");
  return payload;
}

function isAbortError(reason: unknown) {
  return reason instanceof Error && reason.name === "AbortError";
}

async function compressFacePhoto(file: File) {
  if (file.size > 20 * 1024 * 1024) {
    throw new Error("Choose a source photo smaller than 20 MB.");
  }
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width < 128 || bitmap.height < 128 || bitmap.width * bitmap.height > 40_000_000) {
      throw new Error("Photo dimensions must be at least 128×128 and no more than 40 megapixels.");
    }
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("This browser could not prepare the photo.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    let blob: Blob | null = null;
    for (const quality of [0.82, 0.72, 0.62, 0.52]) {
      blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= 650 * 1024) break;
    }
    if (!blob || blob.size > 650 * 1024) throw new Error("A photo is still too large after compression.");
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read the compressed photo."));
      reader.onerror = () => reject(new Error("Could not read the compressed photo."));
      reader.readAsDataURL(blob!);
    });
    return {
      mime_type: "image/jpeg",
      image_base64: dataUrl.slice(dataUrl.indexOf(",") + 1),
    };
  } finally {
    bitmap.close();
  }
}

export function FieldOperations() {
  const { user } = useAuth();
  const { t } = useLang();
  const [cases, setCases] = useState<ApiCase[]>([]);
  const [detections, setDetections] = useState<ApiDetection[]>([]);
  const [nodes, setNodes] = useState<ApiNode[]>(DEFAULT_VISIONBOX_NODES);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [caseNotifications, setCaseNotifications] = useState<ApiCaseNotification[]>([]);
  const [caseNotificationError, setCaseNotificationError] = useState("");
  const [relayFrameStatus, setRelayFrameStatus] = useState<Record<string, boolean>>({});
  const [faceBindings, setFaceBindings] = useState<ApiFaceBinding[]>([]);
  const [faceStatus, setFaceStatus] = useState<ApiFaceStatus | null>(null);
  const [faceThresholdInput, setFaceThresholdInput] = useState("0.40");
  const [reviewCaseSelections, setReviewCaseSelections] = useState<Record<number, string>>({});
  const [bindingNodeId, setBindingNodeId] = useState("VisionBox-01");
  const [bindingFaceId, setBindingFaceId] = useState("Face #1");
  const [bindingCaseId, setBindingCaseId] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [lastSeenPin, setLastSeenPin] = useState<{ lat: number; lng: number } | null>(null);
  const seenDetections = useRef(new Set<number>());
  const hasLoadedDetections = useRef(false);
  const seenCaseNotifications = useRef(new Set<number>());
  const hasLoadedCaseNotifications = useRef(false);
  const hasLoadedFaceSettings = useRef(false);
  const refreshInFlight = useRef(false);
  const isMountedRef = useRef(false);
  const refreshControllerRef = useRef<AbortController | null>(null);
  const notificationAudio = useRef<AudioContext | null>(null);
  const canReview = user?.role === "admin" || user?.role === "operator";
  const canManageLiveHardware = canReview
    && user?.email !== "admin@visiontrackai.site"
    && user?.email !== "operator@visiontrackai.site";
  const updateRelayStatus = useCallback((nodeId: string, online: boolean | null) => {
    if (online === null) {
      setRelayFrameStatus((current) => {
        const next = { ...current };
        delete next[nodeId];
        return next;
      });
      return;
    }
    setRelayFrameStatus((current) => current[nodeId] === online ? current : { ...current, [nodeId]: online });
  }, []);

  const refresh = useCallback(async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    const controller = new AbortController();
    refreshControllerRef.current = controller;
    try {
      const notificationRequest = canManageLiveHardware
        ? readApi<{ notifications: ApiCaseNotification[] }>("/api/case-notifications", { signal: controller.signal })
          .then((result) => {
            if (controller.signal.aborted || !isMountedRef.current) return null;
            setCaseNotificationError("");
            return result;
          })
          .catch((reason) => {
            if (controller.signal.aborted || !isMountedRef.current
              || isAbortError(reason)) return null;
            setCaseNotificationError(reason instanceof Error ? reason.message : "Could not load case notifications.");
            return null;
          })
        : Promise.resolve(null);
      const [caseResult, detectionResult, nodeResult, faceBindingResult, faceRecognitionStatus, notificationResult] = await Promise.all([
        readApi<{ cases: ApiCase[] }>("/api/cases", { signal: controller.signal }),
        readApi<{ detections: ApiDetection[] }>("/api/hardware/detections", { signal: controller.signal }),
        readApi<{ nodes: ApiNode[] }>("/api/hardware/nodes", { signal: controller.signal }),
        canManageLiveHardware
          ? readApi<{ bindings: ApiFaceBinding[] }>("/api/hardware/face-bindings", { signal: controller.signal })
          : Promise.resolve({ bindings: [] as ApiFaceBinding[] }),
        canManageLiveHardware
          ? readApi<ApiFaceStatus>("/api/face-recognition/status", { signal: controller.signal }).catch(() => null)
          : Promise.resolve(null),
        notificationRequest,
      ]);
      if (controller.signal.aborted || !isMountedRef.current) return;
      if (notificationResult) {
        const newFoundReports = notificationResult.notifications.filter(
          (notification) => !seenCaseNotifications.current.has(notification.id),
        );
        if (hasLoadedCaseNotifications.current && newFoundReports.length > 0) {
          const latest = newFoundReports[0]!;
          toast.info(t("A guardian reported a case found", "أبلغ وليّ الأمر عن العثور على شخص"), {
            description: `${latest.case_code} · ${latest.person_name} · ${new Date(latest.created_at).toLocaleString()}`,
          });
        }
        notificationResult.notifications.forEach((notification) => seenCaseNotifications.current.add(notification.id));
        hasLoadedCaseNotifications.current = true;
        setCaseNotifications(notificationResult.notifications);
      }
      const newPending = detectionResult.detections.filter(
        (detection) => detection.verification_status === "pending_review" && !seenDetections.current.has(detection.id),
      );
      detectionResult.detections.forEach((detection) => seenDetections.current.add(detection.id));
      if (hasLoadedDetections.current && newPending.length > 0) {
        const first = newPending[0]!;
        toast.warning(t("New camera alert needs review", "تنبيه كاميرا جديد يحتاج إلى مراجعة"), {
          description: first.detection_source === "zone_alert"
            ? `${first.node_id} · ${first.zone_name ?? t("Camera zone", "منطقة كاميرا")} · ${first.alert_reason === "loitering" ? t("Loitering", "بقاء") : t("Zone entry", "دخول منطقة")}`
            : first.detection_source === "face_match"
              ? `${first.node_id} · ${first.person_name ?? t("Matched case", "الحالة المرشحة")} · ${Math.round((first.face_similarity ?? 0) * 100)}% similarity`
              : `${first.node_id} · ${first.person_name ?? t("Unlinked case", "حالة غير مرتبطة")} · ${Math.round(first.confidence_score * 100)}%`,
        });
        const context = notificationAudio.current;
        if (context?.state === "running" && document.visibilityState === "visible") {
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          const now = context.currentTime;
          oscillator.type = "sine";
          oscillator.frequency.setValueAtTime(740, now);
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.exponentialRampToValueAtTime(0.035, now + 0.025);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
          oscillator.connect(gain);
          gain.connect(context.destination);
          oscillator.start(now);
          oscillator.stop(now + 0.21);
        }
      }
      hasLoadedDetections.current = true;
      setCases(caseResult.cases);
      setDetections(detectionResult.detections);
      setNodes(ensureVisionBoxDefaults(nodeResult.nodes));
      setFaceBindings(faceBindingResult.bindings);
      setFaceStatus(faceRecognitionStatus);
      if (faceRecognitionStatus && !hasLoadedFaceSettings.current) {
        setFaceThresholdInput(faceRecognitionStatus.similarityThreshold.toFixed(2));
        hasLoadedFaceSettings.current = true;
      }
      setReviewCaseSelections((current) => {
        const next = { ...current };
        for (const detection of detectionResult.detections) {
          if (detection.detection_source === "yolo_person" && !detection.missing_person_id && !next[detection.id]) {
            next[detection.id] = String(caseResult.cases.find((item) => item.status === "active")?.id ?? "");
          }
        }
        return next;
      });
      setBindingCaseId((current) => current && caseResult.cases.some((item) => String(item.id) === current && item.status === "active")
        ? current
        : String(caseResult.cases.find((item) => item.status === "active")?.id ?? ""));
      setSelectedNodeId((current) => current && nodeResult.nodes.some((node) => node.node_id === current)
        ? current
        : null);
      setError("");
    } catch (reason) {
      if (controller.signal.aborted || !isMountedRef.current
        || isAbortError(reason)) return;
      setError(reason instanceof Error ? reason.message : "Could not load live operations data.");
    } finally {
      refreshInFlight.current = false;
      if (refreshControllerRef.current === controller) refreshControllerRef.current = null;
    }
  }, [canManageLiveHardware, t]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      refreshControllerRef.current?.abort();
      refreshControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const unlockAudio = () => {
      if (notificationAudio.current || typeof window.AudioContext === "undefined") return;
      const context = new window.AudioContext();
      notificationAudio.current = context;
      if (context.state === "suspended") void context.resume();
    };
    document.addEventListener("pointerdown", unlockAudio);
    document.addEventListener("keydown", unlockAudio);
    return () => {
      document.removeEventListener("pointerdown", unlockAudio);
      document.removeEventListener("keydown", unlockAudio);
      void notificationAudio.current?.close();
      notificationAudio.current = null;
    };
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const pending = useMemo(
    () => detections.filter((detection) => detection.verification_status === "pending_review"),
    [detections],
  );
  const latestAlertByNode = useMemo(() => {
    const latestByNode = new Map<string, ApiDetection>();
    for (const detection of detections) {
      if (!latestByNode.has(detection.node_id)) latestByNode.set(detection.node_id, detection);
    }
    return latestByNode;
  }, [detections]);
  const latest = pending[0] ?? detections.find((detection) => detection.verification_status !== "dismissed");
  const selectedCase = cases.find((item) => item.status === "active" && item.last_seen_lat !== null && item.last_seen_lng !== null);
  const origin = latest?.person_last_seen_lat !== null && latest?.person_last_seen_lat !== undefined
    && latest.person_last_seen_lng !== null
    ? { lat: latest.person_last_seen_lat, lng: latest.person_last_seen_lng }
    : selectedCase
      ? { lat: selectedCase.last_seen_lat!, lng: selectedCase.last_seen_lng! }
      : latest
        ? { lat: latest.lat, lng: latest.lng }
        : { lat: 30.05, lng: 31.24 };
  const onlineNodeCount = nodes.filter((node) => node.online || relayFrameStatus[node.node_id] === true).length;
  const mapPins: DetectionPin[] = [
    ...cases
      .filter((item) => item.status === "active" && item.initial_last_seen_lat !== null && item.initial_last_seen_lng !== null)
      .map((item) => ({
        lat: item.initial_last_seen_lat!,
        lng: item.initial_last_seen_lng!,
        label: `LAST KNOWN · ${item.case_code}`,
        kind: "case" as const,
      })),
    ...detections.filter((detection) => detection.verification_status !== "dismissed").slice(0, 30).map((detection) => ({
      lat: detection.lat,
      lng: detection.lng,
      label: `${detection.verification_status === "pending_review" ? "POTENTIAL" : "CONFIRMED"} · ${detection.node_id}${detection.track_id ? ` · ${detection.track_id}` : ""}`,
      kind: "detection" as const,
      status: detection.verification_status === "pending_review" ? "pending_review" as const : "confirmed" as const,
    })),
    ...nodes.filter((node) => node.lat !== null && node.lng !== null).map((node) => ({
      lat: node.lat!,
      lng: node.lng!,
      label: node.node_id,
      kind: "node" as const,
      status: (node.online || relayFrameStatus[node.node_id] === true ? "online" : "offline") as "online" | "offline",
      onSelect: () => setSelectedNodeId(node.node_id),
    })),
  ];
  const confirmedTimeline = useMemo(() => {
    const byCase = new Map<string, ApiDetection[]>();
    detections.filter((item) => item.verification_status === "confirmed" && item.case_code).forEach((item) => {
      const group = byCase.get(item.case_code!) ?? [];
      group.push(item);
      byCase.set(item.case_code!, group);
    });
    return [...byCase.entries()].map(([caseCode, items]) => ({
      caseCode,
      items: items.sort((a, b) => Date.parse(a.detected_at) - Date.parse(b.detected_at)),
    }));
  }, [detections]);
  const confirmedTrajectories: MapTrajectory[] = confirmedTimeline.flatMap(({ caseCode, items }) => {
    const caseItem = cases.find((item) => item.case_code === caseCode);
    const firstDetection = items[0];
    const initialLat = caseItem?.initial_last_seen_lat ?? firstDetection?.person_initial_last_seen_lat;
    const initialLng = caseItem?.initial_last_seen_lng ?? firstDetection?.person_initial_last_seen_lng;
    const points: Array<{ lat: number; lng: number; label: string }> = [];
    if (initialLat !== null && initialLat !== undefined && initialLng !== null && initialLng !== undefined) {
      points.push({ lat: initialLat, lng: initialLng, label: t("Last known", "آخر موقع معروف") });
    }
    for (const item of items) points.push({ lat: item.lat, lng: item.lng, label: `${item.node_id} · ${item.location_name}` });
    return points.slice(1).map((point, index) => ({
      from: points[index]!,
      to: point,
      label: `${t("Confirmed sighting", "مشاهدة مؤكدة")} · ${caseCode} · ${points[index]!.label} → ${point.label}`,
      status: "confirmed" as const,
    }));
  });
  const potentialTrajectories: MapTrajectory[] = pending.flatMap((item) => {
    if (!item.case_code) return [];
    const caseItem = cases.find((candidate) => candidate.case_code === item.case_code);
    const initialLat = caseItem?.initial_last_seen_lat ?? item.person_initial_last_seen_lat;
    const initialLng = caseItem?.initial_last_seen_lng ?? item.person_initial_last_seen_lng;
    if (initialLat === null || initialLat === undefined || initialLng === null || initialLng === undefined) return [];
    return [{
      from: { lat: initialLat, lng: initialLng },
      to: { lat: item.lat, lng: item.lng },
      label: `${t("Potential, unverified", "مرشح غير مؤكد")} · ${item.case_code} · ${item.node_id}`,
      status: "potential" as const,
    }];
  });
  const mapTrajectories = [...confirmedTrajectories, ...potentialTrajectories];

  function downloadIncidentReport(caseItem: ApiCase) {
    const reviewed = detections.filter((item) => item.case_code === caseItem.case_code && item.verification_status !== "pending_review")
      .sort((a, b) => Date.parse(a.detected_at) - Date.parse(b.detected_at));
    const generated = new Date().toISOString();
    const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char] ?? char);
    const rows = reviewed.map((item) => {
      const image = item.snapshot_url?.startsWith("data:image/")
        ? `<img src="${escape(item.snapshot_url)}" alt="Annotated review evidence" style="max-width:320px;max-height:200px">`
        : "No stored snapshot";
      const score = item.detection_source === "face_match"
        ? `${Math.round((item.face_similarity ?? 0) * 100)}% similarity · not accuracy`
        : `${Math.round(item.confidence_score * 100)}% detection score`;
      return `<tr><td>${escape(new Date(item.detected_at).toLocaleString())}</td><td>${escape(item.detection_source)}</td><td>${escape(item.node_id)}${item.track_id ? ` · ${escape(item.track_id)}` : ""}</td><td>${escape(score)}</td><td>${escape(item.verification_status)}<br><small>${escape(item.reviewed_by ?? "Staff reviewer not recorded")} · ${escape(item.reviewed_at ? new Date(item.reviewed_at).toLocaleString() : "")}</small></td><td>${item.lat.toFixed(5)}, ${item.lng.toFixed(5)}</td><td>${image}</td></tr>`;
    }).join("");
    const timeline = reviewed.map((item) => `<li>${escape(new Date(item.detected_at).toLocaleString())} · ${escape(item.node_id)} · ${item.lat.toFixed(5)}, ${item.lng.toFixed(5)} · ${escape(item.verification_status)}${item.reviewed_by ? ` by ${escape(item.reviewed_by)}` : ""}</li>`).join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escape(caseItem.case_code)} incident report</title><style>body{font:14px system-ui;color:#182725;margin:40px}h1{font-size:24px}table{border-collapse:collapse;width:100%;margin-top:24px}th,td{border:1px solid #ccd6d0;padding:9px;text-align:left;vertical-align:top}th{background:#edf2ed}small{color:#53625b}img{display:block}</style></head><body><h1>VisionTrack · Incident review</h1><p><b>Case:</b> ${escape(caseItem.case_code)} · ${escape(caseItem.name)}</p><p><b>Status:</b> ${escape(caseItem.status)}${caseItem.sighting_status === "sighted" ? " · LOCATED / SIGHTED" : ""} · <b>Priority:</b> ${caseItem.priority}</p><p><b>Initial last known:</b> ${escape(caseItem.initial_last_seen_location)} · ${caseItem.initial_last_seen_lat?.toFixed(5) ?? "—"}, ${caseItem.initial_last_seen_lng?.toFixed(5) ?? "—"}</p><p><b>Latest confirmed location:</b> ${escape(caseItem.last_seen_location)} · ${caseItem.last_seen_lat?.toFixed(5) ?? "—"}, ${caseItem.last_seen_lng?.toFixed(5) ?? "—"} · ${escape(caseItem.last_seen_at ? new Date(caseItem.last_seen_at).toLocaleString() : "No confirmed timestamp")}</p><p><b>Generated:</b> ${escape(generated)}</p><p>Reviewed camera records only. Candidate detections are excluded until a staff member confirms them. This operational summary is not a legal chain-of-custody document.</p><h2>Cross-camera sighting timeline</h2><ol>${timeline || "<li>No confirmed sighting waypoints for this case.</li>"}</ol><table><thead><tr><th>Time</th><th>Source</th><th>Camera / track</th><th>Confidence</th><th>Staff decision</th><th>Coordinates</th><th>Annotated evidence</th></tr></thead><tbody>${rows || "<tr><td colspan='7'>No reviewed detections for this case.</td></tr>"}</tbody></table><small>Coordinates reflect recorded sighting locations.</small></body></html>`;
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${caseItem.case_code}-incident-review.html`;
    link.click();
    const printWindow = window.open("", "_blank");
    if (printWindow) {
      printWindow.document.open();
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.focus();
      window.setTimeout(() => printWindow.print(), 350);
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function submitCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setNotice("");
    setError("");
    if (!lastSeenPin) {
      setError(t("Choose the last-seen point on the map before saving.", "حدد آخر موقع شوهد فيه الشخص على الخريطة قبل الحفظ."));
      setBusy(false);
      return;
    }
    try {
      const result = await readApi<{ case: ApiCase }>("/api/cases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          last_seen_lat: lastSeenPin.lat,
          last_seen_lng: lastSeenPin.lng,
        }),
      });
      form.reset();
      setLastSeenPin(null);
      setNotice(t(`Case ${result.case.case_code} saved to PostgreSQL.`, `تم حفظ الحالة ${result.case.case_code} في قاعدة البيانات.`));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save this case.");
    } finally {
      setBusy(false);
    }
  }

  async function saveFaceBinding(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await readApi("/api/hardware/face-bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          node_id: bindingNodeId,
          face_id: bindingFaceId.trim(),
          missing_person_id: Number(bindingCaseId),
        }),
      });
      setNotice(t("Device face ID is now linked to the selected active case.", "تم ربط معرف الوجه في الجهاز بالحالة النشطة المحددة."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save the face ID binding.");
    } finally {
      setBusy(false);
    }
  }

  async function saveFaceThreshold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const threshold = Number(faceThresholdInput);
    if (!Number.isFinite(threshold) || threshold < 0.4 || threshold > 0.85) {
      setError(t("Choose a similarity cutoff from 0.40 to 0.85.", "اختر حد تشابه من 0.40 إلى 0.85."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await readApi<{ similarityThreshold: number }>("/api/face-recognition/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ similarity_threshold: threshold }),
      });
      setFaceThresholdInput(result.similarityThreshold.toFixed(2));
      setNotice(t("Similarity cutoff saved. It is not an accuracy rating.", "تم حفظ حد التشابه. هذه النسبة ليست مقياسًا للدقة."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update the face similarity cutoff.");
    } finally {
      setBusy(false);
    }
  }

  async function enrollCaseFaces(event: FormEvent<HTMLFormElement>, caseId: number) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const files = formData.getAll("photos").filter((entry): entry is File => entry instanceof File && entry.size > 0);
    const consent = formData.get("consent") === "on";
    if (!consent) {
      setError(t("Confirm that you have permission to use these face photos.", "أكد أن لديك إذنًا لاستخدام صور الوجه هذه."));
      return;
    }
    if (files.length < 1 || files.length > 5) {
      setError(t("Select one to five reference photos.", "اختر من صورة إلى خمس صور مرجعية."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const images = [];
      for (const file of files) images.push(await compressFacePhoto(file));
      const result = await readApi<{ enrolledCount: number }>(`/api/cases/${caseId}/face-enrollment`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Blob([JSON.stringify({ consent: true, images })], { type: "application/octet-stream" }),
      });
      form.reset();
      setNotice(t(
        `${result.enrolledCount} encrypted face reference${result.enrolledCount === 1 ? "" : "s"} saved; uploaded photos were not retained.`,
        `تم حفظ ${result.enrolledCount} مرجع وجه مشفر؛ لم تُحفظ الصور المرفوعة.`,
      ));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Face enrollment could not be completed.");
    } finally {
      setBusy(false);
    }
  }

  async function removeFaceBinding(id: number) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await readApi(`/api/hardware/face-bindings/${id}`, { method: "DELETE" });
      setNotice(t("Face ID binding removed.", "تم حذف ربط معرف الوجه."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not remove this face binding.");
    } finally {
      setBusy(false);
    }
  }

  async function reviewDetection(id: number, decision: "confirmed" | "dismissed", missingPersonId?: number) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await readApi(`/api/detections/${id}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          ...(decision === "confirmed" && missingPersonId ? { missing_person_id: missingPersonId } : {}),
        }),
      });
      setNotice(decision === "confirmed" ? t("Alert confirmed by a reviewer.", "تم تأكيد التنبيه من المراجع.") : t("Alert dismissed.", "تم استبعاد التنبيه."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update this alert.");
    } finally {
      setBusy(false);
    }
  }

  async function reportCaseFound(caseId: number) {
    if (!window.confirm(t("Confirm this person has been found?", "هل تؤكد العثور على هذا الشخص؟"))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await readApi(`/api/cases/${caseId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "found" }),
      });
      setNotice(t("Case marked as found.", "تم تسجيل العثور على الشخص."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update this case.");
    } finally {
      setBusy(false);
    }
  }

  async function reopenCase(caseId: number) {
    if (!window.confirm(t("Reopen this case and resume the search?", "هل تريد إعادة فتح الحالة واستئناف البحث؟"))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await readApi(`/api/cases/${caseId}/reopen`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "active" }),
      });
      setNotice(t("Case reopened; the search is active again.", "أُعيد فتح الحالة وأصبح البحث نشطًا مجددًا."));
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not reopen this case.");
    } finally {
      setBusy(false);
    }
  }

  const inputClass = "min-w-0 w-full border border-input bg-background px-3 py-2 text-sm outline-none focus:border-primary";
  const activeCases = cases.filter((item) => item.status === "active");
  const foundCases = cases.filter((item) => item.status === "found");
  const renderCase = (item: ApiCase) => (
    <li key={item.id} className="flex items-start justify-between gap-3 py-2.5">
      <div>
        <p dir="ltr" className="font-mono text-[10px] text-primary">
          {item.case_code} · {item.status === "found"
            ? t("Found", "تم العثور")
            : item.sighting_status === "sighted"
              ? t("LOCATED / SIGHTED", "تم تحديد الموقع / شوهد")
              : t("Active", "نشطة")}
          {" · "}{t("Priority", "الأولوية")} {item.priority}
        </p>
        <p className="mt-1 text-sm font-semibold">{item.name} <span className="font-normal text-muted-foreground">({item.age})</span></p>
        <p className="text-xs text-muted-foreground">{item.last_seen_location}</p>
        {item.last_seen_lat !== null && item.last_seen_lng !== null && (
          <p dir="ltr" className="font-mono text-[9px] text-muted-foreground">{item.last_seen_lat.toFixed(5)}, {item.last_seen_lng.toFixed(5)}</p>
        )}
        {item.last_seen_at && <p className="font-mono text-[9px] text-muted-foreground">{t("Last confirmed", "آخر تأكيد")}: {new Date(item.last_seen_at).toLocaleString()}</p>}
        <Link to="/dashboard/case/$id" params={{ id: String(item.id) }} className="mt-1 inline-block font-mono text-[9px] uppercase text-primary hover:underline">
          {t("Review case", "مراجعة الحالة")}
        </Link>
        {canManageLiveHardware && item.status === "active" && (
          <form className="mt-3 grid gap-2 border border-border/70 bg-background/40 p-2" onSubmit={(event) => void enrollCaseFaces(event, item.id)}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-mono text-[9px] uppercase tracking-wider text-primary">
                {t("Face references · YuNet + SFace", "مراجع الوجه · YuNet + SFace")}
              </p>
              <span className="font-mono text-[9px] text-muted-foreground">
                {faceStatus?.enrolledCases.find((entry) => entry.missing_person_id === item.id)?.reference_count ?? 0} {t("enrolled", "مسجل")}
              </span>
            </div>
            <input
              name="photos"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              multiple
              required
              aria-label={t("Select one to five consented face photos", "اختر من صورة إلى خمس صور وجه بموافقة أصحابها")}
              className="min-w-0 w-full text-[10px] text-muted-foreground file:me-2 file:border file:border-border file:bg-card file:px-2 file:py-1 file:text-[9px]"
            />
            <p className="text-[9px] leading-4 text-muted-foreground">
              {t("1–5 clear photos, one face each. Originals are processed in memory and not retained.", "من صورة إلى خمس صور واضحة، وجه واحد في كل صورة. تُعالج الصور مؤقتًا ولا تُحفظ.")}
            </p>
            <label className="flex items-start gap-2 text-[9px] leading-4 text-muted-foreground">
              <input name="consent" type="checkbox" required className="mt-0.5 accent-primary" />
              <span>{t("I confirm I am authorized to use these face photos for this case.", "أؤكد أنني مخول باستخدام صور الوجه هذه لهذه الحالة.")}</span>
            </label>
            <button type="submit" disabled={busy || !faceStatus?.ready} className="border border-primary/40 px-2 py-1.5 font-mono text-[9px] uppercase text-primary disabled:opacity-50">
              {faceStatus?.ready ? t("Enroll face references", "تسجيل مراجع الوجه") : t("Face models unavailable", "نماذج الوجه غير متاحة")}
            </button>
          </form>
        )}
      </div>
      {user?.role === "guardian" && item.status === "active" && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void reportCaseFound(item.id)}
          className="shrink-0 border border-success/40 px-2 py-1.5 font-mono text-[9px] uppercase text-success hover:bg-success/10 disabled:opacity-50"
        >
          {t("Report found", "الإبلاغ عن العثور")}
        </button>
      )}
      {user?.role === "guardian" && item.status === "found" && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void reopenCase(item.id)}
          className="shrink-0 border border-primary/40 px-2 py-1.5 font-mono text-[9px] uppercase text-primary hover:bg-primary/10 disabled:opacity-50"
        >
          {t("Reopen search", "إعادة فتح البحث")}
        </button>
      )}
    </li>
  );

  return (
    <section className="space-y-4" aria-label={t("Live Replit operations", "العمليات المباشرة على Replit")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-primary">{t("Connected operations", "عمليات متصلة")}</p>
          <h2 className="mt-1 text-lg font-bold">{t("Live cases & hardware", "الحالات والأجهزة المباشرة")}</h2>
        </div>
        <button onClick={() => void refresh()} className="flex items-center gap-1.5 border border-border px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground">
          <RefreshCw className="h-3.5 w-3.5" />{t("Refresh now", "تحديث")}
        </button>
      </div>

      {notice && <p role="status" className="border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">{notice}</p>}
      {error && <p role="alert" className="flex items-center gap-2 border border-det-red/30 bg-det-red/10 px-3 py-2 text-xs text-det-red"><CircleAlert className="h-4 w-4 shrink-0" />{error}</p>}

      {canManageLiveHardware && (
        <Panel title={t("Guardian found reports", "بلاغات أولياء الأمور عن العثور")} className="p-3">
          {caseNotificationError && <p role="alert" className="text-xs text-det-red">{caseNotificationError}</p>}
          {!caseNotificationError && caseNotifications.length === 0 && (
            <p className="py-2 text-xs text-muted-foreground">{t("No recent guardian found reports.", "لا توجد بلاغات حديثة عن العثور.")}</p>
          )}
          {caseNotifications.length > 0 && (
            <ul className="divide-y divide-border">
              {caseNotifications.slice(0, 8).map((notification) => (
                <li key={notification.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                  <Link
                    to="/dashboard/case/$id"
                    params={{ id: String(notification.missing_person_id) }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {notification.case_code} · {notification.person_name}
                  </Link>
                  <time dateTime={notification.created_at} className="font-mono text-[10px] text-muted-foreground">
                    {new Date(notification.created_at).toLocaleString()}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title={t("Report a missing person", "تسجيل بلاغ عن شخص مفقود")} className="p-4">
          <form className="space-y-3" onSubmit={submitCase}>
            <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Name", "الاسم")}<input name="name" className={inputClass} required minLength={2} maxLength={120} /></label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Age", "العمر")}<input name="age" type="number" min="0" max="125" className={inputClass} required /></label>
              <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Last seen location", "آخر مكان شوهد فيه")}<input name="last_seen_location" className={inputClass} required maxLength={255} /></label>
            </div>
            <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Search priority", "أولوية البحث")}
              <select name="priority" className={inputClass} defaultValue="0">
                <option value="0">{t("Standard", "عادية")} · 0</option>
                <option value="5">{t("Elevated", "مرتفعة")} · 5</option>
                <option value="10">{t("Urgent", "عاجلة")} · 10</option>
              </select>
            </label>
            <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Description", "الوصف")}<textarea name="description" rows={2} maxLength={3000} className={inputClass} /></label>
            <label className="block space-y-1 text-[11px] text-muted-foreground">{t("Photo URL (optional)", "رابط الصورة (اختياري)")}<input name="photo_url" type="url" maxLength={2000} className={inputClass} /></label>
            <div className="space-y-1">
              <p className="text-[11px] text-muted-foreground">{t("Last-seen point — tap the map", "آخر موقع — اضغط على الخريطة")}</p>
              <SearchMap
                interactive
                showMockCameras={false}
                origin={lastSeenPin ?? { lat: 30.0444, lng: 31.2357 }}
                radiusKm={lastSeenPin ? 0.1 : 0.5}
                pin={lastSeenPin}
                onPick={setLastSeenPin}
                className="h-36 w-full"
              />
              <p dir="ltr" className="font-mono text-[9px] text-muted-foreground">
                {lastSeenPin ? `${lastSeenPin.lat.toFixed(5)}, ${lastSeenPin.lng.toFixed(5)}` : t("Map point required to place a case pin.", "يلزم تحديد نقطة على الخريطة لإظهار الحالة.")}
              </p>
            </div>
            <p className="text-[10px] leading-4 text-muted-foreground">{t("Only submit information you are authorized to share. Demo entries are fictional.", "أدخل المعلومات التي تملك صلاحية مشاركتها فقط. بيانات العرض خيالية.")}</p>
            <Btn disabled={busy} className="w-full justify-center">{t("Save case", "حفظ الحالة")}</Btn>
          </form>
        </Panel>

        <Panel title={t("ESP32-CAM node monitor", "مراقبة عقدة ESP32-CAM")} className="min-w-0 p-4">
          <div className="mb-3 flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            <Radio className={`h-4 w-4 ${onlineNodeCount > 0 ? "animate-pulse text-success" : "text-primary"}`} />
            {onlineNodeCount} {t("online", "متصل")} / {nodes.length} {t("nodes", "أجهزة")}
            {onlineNodeCount > 0 && <span className="ms-auto animate-pulse text-success">LIVE RELAY</span>}
          </div>
          <ul className="mb-4 grid gap-1.5">
            {nodes.map((node) => (
              <Fragment key={node.node_id}>
              <li className="flex items-center justify-between border-b border-border py-1.5 font-mono text-[10px]">
                <button
                  type="button"
                  onClick={() => setSelectedNodeId(node.node_id)}
                  className={`text-start ${selectedNodeId === node.node_id ? "text-primary" : "text-foreground"}`}
                  aria-label={t(`Inspect ${node.node_id}`, `فحص ${node.node_id}`)}
                >
                  <span dir="ltr">
                  {node.node_id}<span className="ms-2 text-muted-foreground">{node.location_name}</span>
                  {node.lat !== null && node.lng !== null && <span className="ms-2 text-muted-foreground">{node.lat.toFixed(4)}, {node.lng.toFixed(4)}</span>}
                  </span>
                </button>
                <span className={(node.online || relayFrameStatus[node.node_id] === true) ? "text-success" : "text-muted-foreground"}>
                  {(node.online || relayFrameStatus[node.node_id] === true) ? "online" : "offline"}
                </span>
                {node.health && <span className="sr-only">
                  {node.health.deviceUptimeSeconds === null
                    ? `server session uptime ${node.health.sessionUptimeSeconds} seconds`
                    : `device uptime ${node.health.deviceUptimeSeconds} seconds`}
                </span>}
              </li>
              {node.health && <li className="flex flex-wrap gap-x-3 gap-y-1 border-b border-border/60 pb-2 font-mono text-[8px] uppercase tracking-wide text-muted-foreground">
                <span>{node.health.deviceUptimeSeconds === null
                  ? `${t("SESSION UP", "مدة الجلسة")} ${formatUptime(node.health.sessionUptimeSeconds)}`
                  : `${t("DEVICE UP", "مدة الجهاز")} ${formatUptime(node.health.deviceUptimeSeconds)}`}</span>
                <span>{t("FRAMES", "الإطارات")} {node.health.framesReceived}</span>
                <span>{t("PROCESSED", "تمت معالجتها")} {node.health.framesProcessed}</span>
                <span>{t("SKIPPED", "تم تخطيها")} {node.health.framesSkipped} · {Math.round(node.health.frameDropRate * 100)}%</span>
                {node.health.reportedFrameDrops > 0 && <span>{t("DEVICE DROPS", "إطارات الجهاز المفقودة")} {node.health.reportedFrameDrops}</span>}
                <span>{t("AVG INFERENCE", "متوسط الاستدلال")} {node.health.averageInferenceMs === null ? "—" : `${node.health.averageInferenceMs.toFixed(0)} ms`}</span>
              </li>}
              </Fragment>
            ))}
          </ul>
          {canManageLiveHardware && (
            <div className="mb-4 border border-border p-3">
              <p className="font-mono text-[9px] uppercase tracking-wider text-primary">{t("Bind Face ID to Case", "ربط معرف الوجه بالحالة")}</p>
              <p className="mb-3 mt-1 text-[10px] leading-4 text-muted-foreground">
                {t("Maps a device-reported face_id token to a case; this is not facial recognition.", "يربط رمز face_id المرسل من الجهاز بحالة، ولا ينفذ تعرّفًا على الوجه.")}
              </p>
              <form className="grid gap-2 sm:grid-cols-[1fr_1fr_1.5fr_auto]" onSubmit={(event) => void saveFaceBinding(event)}>
                <select aria-label={t("VisionBox node", "عقدة VisionBox")} className={inputClass} value={bindingNodeId} onChange={(event) => setBindingNodeId(event.target.value)}>
                  {nodes.map((node) => <option key={node.node_id} value={node.node_id}>{node.node_id}</option>)}
                </select>
                <input
                  aria-label={t("Device face ID", "معرف الوجه في الجهاز")}
                  className={inputClass}
                  value={bindingFaceId}
                  onChange={(event) => setBindingFaceId(event.target.value)}
                  maxLength={80}
                  required
                />
                <select aria-label={t("Active case", "الحالة النشطة")} className={inputClass} value={bindingCaseId} onChange={(event) => setBindingCaseId(event.target.value)} required>
                  <option value="" disabled>{t("Select active case", "اختر حالة نشطة")}</option>
                  {activeCases.map((item) => <option key={item.id} value={item.id}>{item.case_code} · {item.name} · P{item.priority}</option>)}
                </select>
                <button disabled={busy || !bindingFaceId.trim() || !bindingCaseId} className="border border-primary/50 px-3 py-2 font-mono text-[9px] uppercase text-primary disabled:opacity-50">{t("Save", "حفظ")}</button>
              </form>
              <ul className="mt-3 divide-y divide-border">
                {faceBindings.map((binding) => (
                  <li key={binding.id} className="flex items-center justify-between gap-2 py-2 text-[10px]">
                    <span dir="ltr" className="font-mono">{binding.node_id} · {binding.face_id}</span>
                    <span className="min-w-0 truncate text-muted-foreground">{binding.case_code} · {binding.person_name}</span>
                    <button type="button" disabled={busy} onClick={() => void removeFaceBinding(binding.id)} className="shrink-0 font-mono text-[9px] uppercase text-det-red disabled:opacity-50">{t("Unbind", "إلغاء الربط")}</button>
                  </li>
                ))}
                {faceBindings.length === 0 && <li className="py-2 text-[10px] text-muted-foreground">{t("No device face IDs are bound yet.", "لا توجد معرفات وجوه مرتبطة بعد.")}</li>}
              </ul>
            </div>
          )}
          {canManageLiveHardware && (
            <div className="mb-4 border border-primary/30 bg-background/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-mono text-[9px] uppercase tracking-wider text-primary">
                  {t("Private face matching", "مطابقة الوجه الخاصة")}
                </p>
                <span className={`font-mono text-[9px] uppercase ${faceStatus?.ready ? "text-success" : "text-warning"}`}>
                  {faceStatus?.ready ? t("Models ready", "النماذج جاهزة") : faceStatus?.loading ? t("Loading", "جارٍ التحميل") : t("Unavailable", "غير متاح")}
                </span>
              </div>
              <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
                {t("YuNet (MIT) + SFace (Apache 2.0). Similarity scores are not accuracy; every candidate requires human review.", "YuNet بترخيص MIT وSFace بترخيص Apache 2.0. التشابه ليس دقة، وكل مرشح يحتاج مراجعة بشرية.")}
              </p>
              {!faceStatus?.ready && faceStatus?.error && (
                <p role="status" className="mt-2 text-[10px] text-warning">{faceStatus.error}</p>
              )}
              <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => void saveFaceThreshold(event)}>
                <label className="grid gap-1 font-mono text-[9px] uppercase tracking-wide text-muted-foreground">
                  {t("Similarity cutoff", "حد التشابه")}
                  <input
                    type="number"
                    min="0.40"
                    max="0.85"
                    step="0.01"
                    value={faceThresholdInput}
                    onChange={(event) => setFaceThresholdInput(event.target.value)}
                    className="w-24 border border-input bg-background px-2 py-1.5 text-xs text-foreground"
                    aria-label={t("Face similarity cutoff", "حد تشابه الوجه")}
                  />
                </label>
                <button type="submit" disabled={busy} className="border border-primary/40 px-3 py-2 font-mono text-[9px] uppercase text-primary disabled:opacity-50">
                  {t("Save cutoff", "حفظ الحد")}
                </button>
              </form>
              <p className="mt-2 text-[9px] leading-4 text-muted-foreground">
                {t("Default 0.40. Calibrate with consented same-person and different-person samples before operational use.", "القيمة الافتراضية 0.40. عايرها بصور موافق عليها لأشخاص متطابقين ومختلفين قبل الاستخدام الفعلي.")}
              </p>
            </div>
          )}
          <div className="mt-3 grid min-w-0 gap-3 2xl:grid-cols-2">
            {nodes.map((node) => (
              <div key={node.node_id} className={`min-w-0 ${latestAlertByNode.get(node.node_id)?.verification_status === "pending_review" ? "border border-det-red/70 shadow-[0_0_18px_-8px_var(--det-red)]" : ""}`}>
                <VisionBoxRelayFeed
                  nodeId={node.node_id}
                  nodeOnline={node.online}
                  showInput={node.node_id === "VisionBox-01"}
                  alert={latestAlertByNode.get(node.node_id) ?? null}
                  watchlistActive={activeCases.length > 0}
                  staffEditor={canManageLiveHardware}
                  onRelayStatus={updateRelayStatus}
                />
              </div>
            ))}
          </div>
        </Panel>

        <Panel title={t("Human review queue", "قائمة المراجعة البشرية")} right={<span dir="ltr" className="font-mono text-[10px] text-warning">{pending.length} {t("pending", "معلّق")}</span>} className="p-4">
          <div className="max-h-[370px] space-y-3 overflow-y-auto" aria-live="polite">
            {pending.length === 0 && <p className="py-8 text-center text-xs text-muted-foreground">{t("No hardware alerts are awaiting review.", "لا توجد تنبيهات أجهزة بانتظار المراجعة.")}</p>}
            {pending.map((detection) => (
              <article key={detection.id} className="border border-border bg-background/60 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p dir="ltr" className="font-mono text-xs text-det-red">{detection.node_id}</p>
                    {detection.verification_status === "pending_review" && (
                      <p className="mt-1 font-mono text-[9px] uppercase tracking-wider text-warning">
                        {detection.detection_source === "zone_alert"
                          ? detection.alert_reason === "loitering" ? t("LOITERING ALERT · HUMAN REVIEW", "تنبيه بقاء · مراجعة بشرية") : t("ZONE ENTRY · HUMAN REVIEW", "دخول منطقة · مراجعة بشرية")
                          : detection.detection_source === "face_match"
                            ? t("FACE SIMILARITY CANDIDATE · HUMAN REVIEW", "مرشح تشابه وجه · مراجعة بشرية")
                            : t("VISUAL CANDIDATE · HUMAN REVIEW", "مرشح بصري · مراجعة بشرية")}
                        {" · "}{detection.detection_source === "face_match" ? "YUNET + SFACE" : detection.detection_source === "yolo_person" ? "YOLO11N" : detection.detection_source === "zone_alert" ? "CAMERA ZONE" : "HARDWARE"}
                      </p>
                    )}
                    {detection.track_id && (
                      <p dir="ltr" className="mt-1 font-mono text-[9px] text-muted-foreground">
                        {detection.track_id} · TRACK COOLDOWN
                      </p>
                    )}
                    {detection.source_face_id && (
                      <p dir="ltr" className="mt-1 font-mono text-[9px] text-primary">
                        DEVICE FACE ID · {detection.source_face_id}
                      </p>
                    )}
                    <p className="mt-1 text-sm font-semibold">
                      {detection.person_name
                        ? `${detection.person_name}${detection.person_age !== null ? ` · ${detection.person_age}` : ""}`
                        : t("Unlinked detection", "رصد غير مرتبط بحالة")}
                    </p>
                    {detection.detection_source === "yolo_person" && (
                      <p className="mt-1 max-w-sm text-[10px] leading-4 text-warning">
                        {t("Person detection is not identity recognition. Link an active case only after reviewing the evidence.", "رصد الشخص لا يحدد هويته. اربط حالة نشطة بعد مراجعة الدليل فقط.")}
                      </p>
                    )}
                    {detection.detection_source === "face_match" && (
                      <p className="mt-1 max-w-sm text-[10px] leading-4 text-warning">
                        {t("Similarity is a model score, not accuracy or proof of identity. Confirm only after comparing the private evidence.", "التشابه درجة للنموذج وليس دقة أو إثبات هوية. لا تؤكد إلا بعد مقارنة الأدلة الخاصة.")}
                      </p>
                    )}
                    <p className="text-[10px] text-muted-foreground">{detection.case_code ?? t("No case selected", "لم تُحدد حالة")} · {detection.location_name}</p>
                    {detection.detection_source === "zone_alert" && <p className="mt-1 text-[10px] text-warning">{detection.zone_name ?? t("Camera zone", "منطقة كاميرا")} · {detection.alert_reason === "loitering" ? t("loiter threshold reached", "تم بلوغ حد البقاء") : t("zone boundary crossed", "تم عبور حدود المنطقة")}</p>}
                  </div>
                  <span dir="ltr" className="font-mono text-xs text-warning">
                    {detection.detection_source === "face_match"
                      ? `${Math.round((detection.face_similarity ?? 0) * 100)}% SIMILARITY`
                      : `${detection.detection_source === "yolo_person" ? "YOLO " : detection.detection_source === "zone_alert" ? "ZONE " : ""}${Math.round(detection.confidence_score * 100)}%`}
                  </span>
                </div>
                {detection.person_photo_url && (
                  <img src={detection.person_photo_url} alt={t(`Photo of ${detection.person_name ?? "the missing person"}`, `صورة ${detection.person_name ?? "الشخص المفقود"}`)} className="mt-2 max-h-32 w-full object-contain" />
                )}
                {detection.person_description && <p className="mt-2 text-xs leading-5 text-muted-foreground">{detection.person_description}</p>}
                {detection.person_last_seen_location && (
                  <p className="mt-2 text-[10px] text-muted-foreground">
                    {t("Last seen", "آخر ظهور")}: {detection.person_last_seen_location}
                    {detection.person_last_seen_lat !== null && detection.person_last_seen_lat !== undefined && detection.person_last_seen_lng !== null
                      ? ` · ${detection.person_last_seen_lat.toFixed(5)}, ${detection.person_last_seen_lng.toFixed(5)}`
                      : ""}
                  </p>
                )}
                <p dir="ltr" className="mt-2 font-mono text-[10px] text-muted-foreground">{detection.lat.toFixed(5)}, {detection.lng.toFixed(5)} · {new Date(detection.detected_at).toLocaleString()}</p>
                {detection.snapshot_url && <img src={detection.snapshot_url} alt={t("Detection snapshot", "صورة الرصد")} className="mt-2 max-h-36 w-full object-contain" />}
                {canReview ? (
                  <div className="mt-3 space-y-2">
                    {detection.detection_source === "yolo_person" && detection.missing_person_id === null && (
                      <select
                        aria-label={t("Link this person candidate to an active case", "اربط رصد الشخص بحالة نشطة")}
                        className={inputClass}
                        value={reviewCaseSelections[detection.id] ?? ""}
                        onChange={(event) => setReviewCaseSelections((current) => ({ ...current, [detection.id]: event.target.value }))}
                      >
                        <option value="">{t("Choose an active case before confirming", "اختر حالة نشطة قبل التأكيد")}</option>
                        {activeCases.map((item) => <option key={item.id} value={item.id}>{item.case_code} · {item.name}</option>)}
                      </select>
                    )}
                    <div className="flex gap-2">
                      <button
                        disabled={busy || (detection.detection_source === "yolo_person" && detection.missing_person_id === null && !reviewCaseSelections[detection.id])}
                        onClick={() => void reviewDetection(
                          detection.id,
                          "confirmed",
                          detection.missing_person_id ?? (reviewCaseSelections[detection.id] ? Number(reviewCaseSelections[detection.id]) : undefined),
                        )}
                        className="flex-1 border border-success/40 px-2 py-2 font-mono text-[10px] uppercase text-success hover:bg-success/10 disabled:opacity-50"
                      >
                        <ShieldCheck className="me-1 inline h-3.5 w-3.5" />{t("Confirm sighting", "تأكيد المشاهدة")}
                      </button>
                      <button disabled={busy} onClick={() => void reviewDetection(detection.id, "dismissed")} className="flex-1 border border-det-red/40 px-2 py-2 font-mono text-[10px] uppercase text-det-red hover:bg-det-red/10">{t("Dismiss", "استبعاد")}</button>
                    </div>
                  </div>
                ) : (
                  <p className="mt-3 text-[10px] text-muted-foreground">{t("Only operators and admins can review alerts.", "يمكن للمشغلين والمشرفين مراجعة التنبيهات فقط.")}</p>
                )}
              </article>
            ))}
          </div>
        </Panel>
      </div>

      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Panel title={t("Live hardware detections map", "خريطة رصد الأجهزة المباشرة")} className="min-w-0">
          <p className="px-4 pt-3 text-[10px] text-muted-foreground">{t("Orange dashed lines are potential, unverified sightings. Green dashed lines connect staff-confirmed waypoints in time order. Neither is a street route or inferred motion.", "الخطوط البرتقالية المتقطعة تمثل مشاهدات محتملة غير مؤكدة، والخضراء تربط نقاطًا أكدها الموظفون زمنيًا. ولا تمثل أي منها مسارات شوارع أو حركة مستنتجة.")}</p>
          <SearchMap
            origin={origin}
            radiusKm={1.8}
            fitKm={4}
            pins={mapPins}
            trajectories={mapTrajectories}
            showMockCameras={false}
          />
        </Panel>
        <div className="min-w-0 space-y-4">
          {selectedNodeId && nodes.find((node) => node.node_id === selectedNodeId) && (() => {
            const selectedNode = nodes.find((node) => node.node_id === selectedNodeId)!;
            const latestNodeDetection = latestAlertByNode.get(selectedNode.node_id);
            return (
              <Panel
                title={t("Camera quick inspect", "فحص سريع للكاميرا")}
                right={<button type="button" onClick={() => setSelectedNodeId(null)} className="font-mono text-[9px] uppercase text-muted-foreground hover:text-foreground">{t("Close", "إغلاق")}</button>}
                className="p-3"
              >
                <button type="button" onClick={() => setSelectedNodeId(selectedNode.node_id)} className="mb-2 flex w-full items-center justify-between text-start font-mono text-[10px]">
                  <span dir="ltr">{selectedNode.node_id} · {selectedNode.location_name}</span>
                  <span className={selectedNode.online || relayFrameStatus[selectedNode.node_id] ? "text-success" : "text-muted-foreground"}>
                    {selectedNode.online || relayFrameStatus[selectedNode.node_id] ? "ONLINE" : "OFFLINE"}
                  </span>
                </button>
                <VisionBoxRelayFeed
                  nodeId={selectedNode.node_id}
                  nodeOnline={selectedNode.online || relayFrameStatus[selectedNode.node_id] === true}
                  alert={latestNodeDetection ?? null}
                  watchlistActive={activeCases.length > 0}
                  staffEditor={canManageLiveHardware}
                  onRelayStatus={updateRelayStatus}
                />
                <p className="mt-2 text-[10px] text-muted-foreground">
                  {latestNodeDetection
                    ? `${t("Latest alert", "آخر تنبيه")}: ${latestNodeDetection.verification_status.replace("_", " ")} · ${new Date(latestNodeDetection.detected_at).toLocaleString()}`
                    : t("No detection records for this node yet.", "لا توجد سجلات رصد لهذه العقدة حتى الآن.")}
                </p>
              </Panel>
            );
          })()}
        <Panel
          title={user?.role === "guardian" ? t("Your cases", "حالاتك") : t("Active search watchlist", "قائمة البحث النشطة")}
        >
          <ul className="max-h-64 divide-y divide-border overflow-y-auto">
            {user?.role === "guardian" ? (
              <>
                <li className="py-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{t("Active reports", "البلاغات النشطة")}</li>
                {activeCases.map(renderCase)}
                {activeCases.length === 0 && <li className="py-3 text-xs text-muted-foreground">{t("No active reports.", "لا توجد بلاغات نشطة.")}</li>}
                <li className="py-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{t("Found reports", "البلاغات التي عُثر فيها")}</li>
                {foundCases.map(renderCase)}
                {foundCases.length === 0 && <li className="py-3 text-xs text-muted-foreground">{t("No found reports yet.", "لا توجد بلاغات تم العثور فيها بعد.")}</li>}
              </>
            ) : (
              <>
                {activeCases.map(renderCase)}
                {activeCases.length === 0 && <li className="py-5 text-center text-xs text-muted-foreground">{t("No active cases are visible to this account.", "لا توجد حالات نشطة ظاهرة لهذا الحساب.")}</li>}
              </>
            )}
          </ul>
          {canReview && <div className="border-t border-border p-3">
            <p className="mb-2 font-mono text-[9px] uppercase tracking-wider text-muted-foreground">{t("Incident reports", "تقارير الحوادث")}</p>
            <div className="space-y-1">{activeCases.concat(foundCases).map((item) => <button key={`report-${item.id}`} type="button" onClick={() => downloadIncidentReport(item)} className="flex w-full items-center justify-between border border-border px-2 py-2 text-start text-xs hover:border-primary/50">
              <span>{item.case_code} · {item.name}</span><span className="font-mono text-[9px] text-primary">{t("Download / print", "تنزيل / طباعة")}</span>
            </button>)}</div>
          </div>}
        </Panel>
        </div>
      </div>
      <Panel title={t("Confirmed camera timeline", "الخط الزمني للمشاهدات المؤكدة")} right={<span className="font-mono text-[9px] text-muted-foreground">{t("Staff decisions only", "قرارات الموظفين فقط")}</span>}>
        <div className="grid gap-3 p-4 md:grid-cols-2">
          {confirmedTimeline.length === 0 && <p className="py-4 text-xs text-muted-foreground">{t("No staff-confirmed camera sightings yet.", "لا توجد مشاهدات كاميرا أكدها الموظفون بعد.")}</p>}
          {confirmedTimeline.map(({ caseCode, items }) => <section key={caseCode} className="border-s border-primary/40 ps-3">
            <h4 dir="ltr" className="font-mono text-xs text-primary">{caseCode}</h4>
            <ol className="mt-2 space-y-2">
              {(() => {
                const caseItem = cases.find((candidate) => candidate.case_code === caseCode);
                return caseItem ? (
                  <li className="relative text-xs before:absolute before:-start-[17px] before:top-1.5 before:h-2 before:w-2 before:rounded-full before:bg-warning">
                    <p className="font-medium">{t("Initial last known location", "الموقع الأولي المعروف")}</p>
                    <p className="text-[10px] text-muted-foreground">{caseItem.initial_last_seen_location} · {new Date(caseItem.created_at).toLocaleString()}</p>
                    {caseItem.initial_last_seen_lat !== null && caseItem.initial_last_seen_lng !== null && <p dir="ltr" className="font-mono text-[9px] text-muted-foreground">{caseItem.initial_last_seen_lat.toFixed(5)}, {caseItem.initial_last_seen_lng.toFixed(5)}</p>}
                  </li>
                ) : null;
              })()}
              {items.map((item) => <li key={item.id} className="relative text-xs before:absolute before:-start-[17px] before:top-1.5 before:h-2 before:w-2 before:rounded-full before:bg-success">
              <p className="font-medium">{item.node_id} · {item.location_name}</p><p className="text-[10px] text-muted-foreground">{new Date(item.detected_at).toLocaleString()} · {Math.round(item.confidence_score * 100)}% · {item.detection_source} · {item.reviewed_by ?? t("staff reviewer", "مراجع")} </p>
              <p dir="ltr" className="font-mono text-[9px] text-muted-foreground">{item.lat.toFixed(5)}, {item.lng.toFixed(5)}</p>
              {item.snapshot_url && <img src={item.snapshot_url} alt={t("Confirmed annotated sighting", "مشاهدة مؤكدة مع صورة توضيحية")} className="mt-1 max-h-24 w-full object-contain" />}
              {canReview && (() => {
                const caseItem = cases.find((candidate) => candidate.case_code === caseCode);
                return caseItem
                  ? <button type="button" onClick={() => downloadIncidentReport(caseItem)} className="mt-1 font-mono text-[9px] uppercase text-primary hover:underline">{t("Generate forensic report", "إنشاء تقرير الأدلة")}</button>
                  : null;
              })()}
            </li>)}</ol>
          </section>)}
        </div>
      </Panel>
    </section>
  );
}
