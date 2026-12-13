import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, AlertTriangle, ArrowDownToLine, BellRing, CarFront, Clock3, FileVideo2, Filter, Gauge, Printer, RefreshCw, Square, Upload, Users, Video } from "lucide-react";
import trafficSample from "@/assets/traffic-cv.mp4";
import { analyzeTrafficVideo, assignAllPendingTrafficSignals, assignTrafficSignal, fetchTrafficAnalyses, fetchTrafficAnalysis, fetchTrafficAssignmentActivity, fetchTrafficReviewers, fetchTrafficSignalReviewExport, MAX_TRAFFIC_VIDEO_BYTES, submitTrafficSignalReview, trafficExportUrl, validateTrafficVideoFile, type BulkTrafficSignalAssignmentResult, type TrafficAnalysis, type TrafficAnalysisSummary, type TrafficAssignmentActivity, type TrafficProgress, type TrafficReviewAssignee, type TrafficSignalReview } from "@/lib/smartMobility";
import { useLang } from "@/lib/i18n";
import { Btn, Panel, inputClass } from "@/components/vt/ui";

const stageCopy: Record<TrafficProgress["stage"], [string, string]> = {
  receiving: ["Receiving video", "استلام الفيديو"],
  extracting: ["Sampling frames", "استخراج الإطارات"],
  inferencing: ["Running detections", "تشغيل الرصد"],
  saving: ["Saving analysis", "حفظ التحليل"],
};

function timecode(seconds: number) {
  const safe = Math.max(0, seconds || 0);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${secs.toFixed(1).padStart(4, "0")}`;
}

function dateInputValue(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

type SignalReviewFilter = "all" | "awaiting" | "reviewed" | "dismissed";
type SignalReviewCounts = { total: number; awaiting: number; reviewed: number; dismissed: number };
type AssignmentActivityAction = "all" | "assigned" | "unassigned";
type AssignmentActivityReasonStatus = "all" | "has_reason" | "missing_reason";

function countSignalReviews(report: TrafficAnalysisSummary): SignalReviewCounts {
  const signals = report.metrics.potentialSafetySignals ?? [];
  const latestBySignal = new Map<number, TrafficSignalReview>();
  for (const review of report.signalReviews ?? []) {
    if (!Number.isInteger(review.signalIndex) || review.signalIndex < 0 || review.signalIndex >= signals.length) continue;
    const current = latestBySignal.get(review.signalIndex);
    if (!current || review.reviewedAt > current.reviewedAt
      || (review.reviewedAt === current.reviewedAt && review.id > current.id)) {
      latestBySignal.set(review.signalIndex, review);
    }
  }
  const counts: SignalReviewCounts = { total: signals.length, awaiting: 0, reviewed: 0, dismissed: 0 };
  for (let index = 0; index < signals.length; index += 1) {
    const latest = latestBySignal.get(index);
    if (!latest) counts.awaiting += 1;
    else counts[latest.decision] += 1;
  }
  return counts;
}

function downloadLink(id: number, format: "csv" | "json", label: ReactNode, className?: string) {
  return <a href={trafficExportUrl(id, format)} download className={className}>{label}</a>;
}

export function SmartMobility() {
  const { t } = useLang();
  const [analysis, setAnalysis] = useState<TrafficAnalysis | null>(null);
  const [history, setHistory] = useState<TrafficAnalysisSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [progress, setProgress] = useState<TrafficProgress | null>(null);
  const [error, setError] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [videoName, setVideoName] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [peakSnapshot, setPeakSnapshot] = useState("");
  const [reviewDrafts, setReviewDrafts] = useState<Record<number, string>>({});
  const [reviewErrors, setReviewErrors] = useState<Record<number, string>>({});
  const [savingSignalIndex, setSavingSignalIndex] = useState<number | null>(null);
  const [reviewers, setReviewers] = useState<TrafficReviewAssignee[]>([]);
  const [reviewersLoading, setReviewersLoading] = useState(true);
  const [reviewersError, setReviewersError] = useState("");
  const [savingAssignmentIndex, setSavingAssignmentIndex] = useState<number | null>(null);
  const [assignmentErrors, setAssignmentErrors] = useState<Record<number, string>>({});
  const [assignmentReasons, setAssignmentReasons] = useState<Record<number, string>>({});
  const [bulkAssigneeId, setBulkAssigneeId] = useState("");
  const [bulkAssignmentReason, setBulkAssignmentReason] = useState("");
  const [bulkAssigning, setBulkAssigning] = useState(false);
  const [bulkAssignmentOutcome, setBulkAssignmentOutcome] = useState<BulkTrafficSignalAssignmentResult | null>(null);
  const [bulkAssignmentError, setBulkAssignmentError] = useState("");
  const [viewingSavedAnalysis, setViewingSavedAnalysis] = useState(false);
  const [reviewExportTo, setReviewExportTo] = useState(() => dateInputValue(new Date()));
  const [reviewExportFrom, setReviewExportFrom] = useState(() => {
    const start = new Date();
    start.setDate(start.getDate() - 30);
    return dateInputValue(start);
  });
  const [reviewExportBusy, setReviewExportBusy] = useState(false);
  const [reviewExportError, setReviewExportError] = useState("");
  const [reviewFilter, setReviewFilter] = useState<SignalReviewFilter>("all");
  const [assignmentActivity, setAssignmentActivity] = useState<TrafficAssignmentActivity | null>(null);
  const [assignmentActivityLoading, setAssignmentActivityLoading] = useState(true);
  const [assignmentActivityError, setAssignmentActivityError] = useState("");
  const [assignmentActivityFrom, setAssignmentActivityFrom] = useState(() => {
    const start = new Date();
    start.setDate(start.getDate() - 30);
    return dateInputValue(start);
  });
  const [assignmentActivityTo, setAssignmentActivityTo] = useState(() => dateInputValue(new Date()));
  const [assignmentActivityOwner, setAssignmentActivityOwner] = useState("");
  const [assignmentActivityActor, setAssignmentActivityActor] = useState("");
  const [assignmentActivityReport, setAssignmentActivityReport] = useState("");
  const [assignmentActivityReason, setAssignmentActivityReason] = useState("");
  const [assignmentActivityReasonStatus, setAssignmentActivityReasonStatus] = useState<AssignmentActivityReasonStatus>("all");
  const [assignmentActivityAction, setAssignmentActivityAction] = useState<AssignmentActivityAction>("all");
  const [assignmentActivityRefreshKey, setAssignmentActivityRefreshKey] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const printRestoreRef = useRef<{ time: number; wasPlaying: boolean } | null>(null);
  const historyRefreshInFlightRef = useRef(false);
  const historyRefreshRef = useRef<(quiet?: boolean) => Promise<void>>(async () => {});

  const historyWithCounts = useMemo(
    () => history.map((item) => ({ item, counts: countSignalReviews(item) })),
    [history],
  );
  const reviewTotals = useMemo(() => historyWithCounts.reduce<SignalReviewCounts>((totals, report) => ({
    total: totals.total + report.counts.total,
    awaiting: totals.awaiting + report.counts.awaiting,
    reviewed: totals.reviewed + report.counts.reviewed,
    dismissed: totals.dismissed + report.counts.dismissed,
  }), { total: 0, awaiting: 0, reviewed: 0, dismissed: 0 }), [historyWithCounts]);
  const visibleHistory = useMemo(() => reviewFilter === "all"
    ? historyWithCounts
    : historyWithCounts.filter(({ counts }) => counts[reviewFilter] > 0),
  [historyWithCounts, reviewFilter]);
  const pendingReviewReports = useMemo(
    () => historyWithCounts.filter(({ counts }) => counts.awaiting > 0),
    [historyWithCounts],
  );
  const pendingReviewSignalCount = useMemo(
    () => pendingReviewReports.reduce((total, report) => total + report.counts.awaiting, 0),
    [pendingReviewReports],
  );
  const activeAnalysisReviewCounts = useMemo(
    () => analysis ? countSignalReviews(analysis) : null,
    [analysis],
  );

  useEffect(() => {
    setAssignmentReasons({});
    setBulkAssignmentReason("");
  }, [analysis?.id]);

  useEffect(() => {
    const restorePlayback = () => {
      document.body.classList.remove("vt-printing-traffic");
      const restore = printRestoreRef.current;
      const video = videoRef.current;
      printRestoreRef.current = null;
      if (!restore || !video) return;
      video.currentTime = restore.time;
      if (restore.wasPlaying) void video.play().catch(() => {});
    };
    window.addEventListener("afterprint", restorePlayback);
    return () => {
      window.removeEventListener("afterprint", restorePlayback);
      document.body.classList.remove("vt-printing-traffic");
    };
  }, []);

  const refreshHistory = async (quiet = false) => {
    if (historyRefreshInFlightRef.current) return;
    historyRefreshInFlightRef.current = true;
    if (!quiet) setHistoryLoading(true);
    setHistoryError("");
    try {
      setHistory(await fetchTrafficAnalyses());
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : t("Could not load analysis history.", "تعذر تحميل سجل التحليلات."));
    } finally {
      historyRefreshInFlightRef.current = false;
      if (!quiet) setHistoryLoading(false);
    }
  };
  historyRefreshRef.current = refreshHistory;

  useEffect(() => {
    void historyRefreshRef.current();
    const pollWhenVisible = () => {
      if (document.visibilityState === "visible") void historyRefreshRef.current(true);
    };
    const pollTimer = window.setInterval(pollWhenVisible, 30_000);
    document.addEventListener("visibilitychange", pollWhenVisible);
    return () => {
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", pollWhenVisible);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void fetchTrafficReviewers()
      .then((items) => {
        if (active) setReviewers(items);
      })
      .catch((err: unknown) => {
        if (active) setReviewersError(err instanceof Error ? err.message : t("Could not load eligible reviewers.", "تعذر تحميل المراجعين المؤهلين."));
      })
      .finally(() => {
        if (active) setReviewersLoading(false);
      });
    return () => {
      active = false;
    };
  }, [t]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const loadActivity = async (quiet = false) => {
      if (!assignmentActivityFrom || !assignmentActivityTo || assignmentActivityFrom > assignmentActivityTo) {
        if (active) {
          setAssignmentActivityLoading(false);
          setAssignmentActivityError(t("Choose a valid handoff date range.", "اختر نطاقًا زمنيًا صالحًا لسجل الإسناد."));
        }
        return;
      }
      if (inFlight) return;
      inFlight = true;
      if (!quiet) setAssignmentActivityLoading(true);
      setAssignmentActivityError("");
      try {
        const result = await fetchTrafficAssignmentActivity({
          from: assignmentActivityFrom,
          to: assignmentActivityTo,
          owner: assignmentActivityOwner,
          actor: assignmentActivityActor,
          report: assignmentActivityReport,
          reason: assignmentActivityReason,
          reasonStatus: assignmentActivityReasonStatus,
          action: assignmentActivityAction,
        });
        if (active) setAssignmentActivity(result);
      } catch (err) {
        if (active) setAssignmentActivityError(err instanceof Error
          ? err.message
          : t("Could not load traffic handoff activity.", "تعذر تحميل سجل إسناد إشارات المرور."));
      } finally {
        inFlight = false;
        if (active && !quiet) setAssignmentActivityLoading(false);
      }
    };
    const initialLoad = window.setTimeout(() => void loadActivity(), 180);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadActivity(true);
    }, 30_000);
    return () => {
      active = false;
      window.clearTimeout(initialLoad);
      window.clearInterval(interval);
    };
  }, [
    assignmentActivityFrom,
    assignmentActivityTo,
    assignmentActivityOwner,
    assignmentActivityActor,
    assignmentActivityReport,
    assignmentActivityReason,
    assignmentActivityReasonStatus,
    assignmentActivityAction,
    assignmentActivityRefreshKey,
    t,
  ]);

  useEffect(() => () => {
    if (videoUrl.startsWith("blob:")) URL.revokeObjectURL(videoUrl);
  }, [videoUrl]);

  useEffect(() => () => analysisAbortRef.current?.abort(), []);

  const selectVideo = (file: File) => {
    const validationError = validateTrafficVideoFile(file);
    if (validationError) {
      setError(t(validationError, validationError === "Video exceeds the 50 MB upload limit."
        ? "يتجاوز الفيديو حد الرفع البالغ 50 ميجابايت."
        : "اختر فيديو بصيغة MP4 أو MOV أو WebM أو AVI صالح."));
      setSelectedFile(null);
      setVideoName("");
      setVideoUrl((previous) => {
        if (previous.startsWith("blob:")) URL.revokeObjectURL(previous);
        return "";
      });
      setAnalysis(null);
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    setVideoUrl((previous) => {
      if (previous.startsWith("blob:")) URL.revokeObjectURL(previous);
      return nextUrl;
    });
    setSelectedFile(file);
    setVideoName(file.name);
    setAnalysis(null);
    setViewingSavedAnalysis(false);
    setBulkAssignmentOutcome(null);
    setBulkAssignmentError("");
    setProgress(null);
    setUploadPct(0);
    setCurrentTime(0);
    setPeakSnapshot("");
    setError("");
  };

  const startAnalysis = async () => {
    if (!selectedFile || busy || analysisAbortRef.current) return;
    const controller = new AbortController();
    analysisAbortRef.current = controller;
    setBusy(true);
    setError("");
    setAnalysis(null);
    setViewingSavedAnalysis(false);
    setBulkAssignmentOutcome(null);
    setBulkAssignmentError("");
    setProgress(null);
    setUploadPct(0);
    setCurrentTime(0);
    setPeakSnapshot("");
    try {
      const result = await analyzeTrafficVideo(selectedFile, setUploadPct, setProgress, controller.signal);
      setAnalysis(result);
      setSelectedFile(null);
      await refreshHistory();
    } catch (err) {
      setError(controller.signal.aborted
        ? t("Analysis cancelled. The server may have saved a report if cancellation arrived at the end.", "تم إلغاء التحليل. قد يكون الخادم قد حفظ التقرير إذا وصل الإلغاء قرب نهاية المعالجة.")
        : err instanceof Error ? err.message : t("Video analysis failed.", "فشل تحليل الفيديو."));
    } finally {
      if (analysisAbortRef.current === controller) analysisAbortRef.current = null;
      setBusy(false);
    }
  };

  const stopAnalysis = () => analysisAbortRef.current?.abort();

  const loadSavedAnalysis = async (id: number, scrollToReport = false) => {
    setError("");
    setReviewErrors({});
    setAssignmentErrors({});
    setBulkAssignmentOutcome(null);
    setBulkAssignmentError("");
    try {
      setAnalysis(await fetchTrafficAnalysis(id));
      setViewingSavedAnalysis(true);
      setCurrentTime(0);
      setPeakSnapshot("");
      if (scrollToReport) {
        window.setTimeout(() => {
          document.getElementById("smart-mobility-report")?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 0);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load this saved analysis.", "تعذر تحميل هذا التحليل المحفوظ."));
    }
  };

  const saveSignalReview = async (signalIndex: number, decision: TrafficSignalReview["decision"]) => {
    if (!analysis || savingSignalIndex !== null) return;
    const analysisId = analysis.id;
    setSavingSignalIndex(signalIndex);
    setReviewErrors((current) => ({ ...current, [signalIndex]: "" }));
    try {
      const signalReviews = await submitTrafficSignalReview(
        analysisId,
        signalIndex,
        decision,
        reviewDrafts[signalIndex] ?? "",
      );
      setAnalysis((current) => current?.id === analysisId ? { ...current, signalReviews } : current);
      setReviewDrafts((current) => ({ ...current, [signalIndex]: "" }));
      void refreshHistory(true);
    } catch (err) {
      setReviewErrors((current) => ({
        ...current,
        [signalIndex]: err instanceof Error ? err.message : t("Could not save this review.", "تعذر حفظ هذه المراجعة."),
      }));
    } finally {
      setSavingSignalIndex(null);
    }
  };

  const assignSignal = async (signalIndex: number, selectedAssigneeId: string, reason: string) => {
    if (!analysis || savingAssignmentIndex !== null || bulkAssigning) return;
    const assigneeId = selectedAssigneeId ? Number(selectedAssigneeId) : null;
    if (assigneeId !== null && !Number.isSafeInteger(assigneeId)) {
      setAssignmentErrors((current) => ({ ...current, [signalIndex]: t("Choose a valid staff member.", "اختر موظفًا صالحًا.") }));
      return;
    }
    const analysisId = analysis.id;
    setSavingAssignmentIndex(signalIndex);
    setAssignmentErrors((current) => ({ ...current, [signalIndex]: "" }));
    try {
      const result = await assignTrafficSignal(analysisId, signalIndex, assigneeId, reason);
      setAnalysis((current) => current?.id === analysisId
        ? { ...current, signalAssignments: result.signalAssignments, signalAssignmentHistory: result.signalAssignmentHistory }
        : current);
      setAssignmentReasons((current) => {
        const next = { ...current };
        delete next[signalIndex];
        return next;
      });
      void refreshHistory(true);
      setAssignmentActivityRefreshKey((current) => current + 1);
    } catch (err) {
      setAssignmentErrors((current) => ({
        ...current,
        [signalIndex]: err instanceof Error ? err.message : t("Could not assign this signal.", "تعذر إسناد هذه الإشارة."),
      }));
    } finally {
      setSavingAssignmentIndex(null);
    }
  };

  const assignAllPendingSignals = async () => {
    if (!analysis || !bulkAssigneeId || bulkAssigning || savingAssignmentIndex !== null || savingSignalIndex !== null) return;
    const assigneeId = Number(bulkAssigneeId);
    if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
      setBulkAssignmentError(t("Choose a valid staff member.", "اختر موظفًا صالحًا."));
      return;
    }
    const analysisId = analysis.id;
    setBulkAssigning(true);
    setBulkAssignmentError("");
    setBulkAssignmentOutcome(null);
    try {
      const outcome = await assignAllPendingTrafficSignals(analysisId, assigneeId, bulkAssignmentReason);
      setAnalysis((current) => current?.id === analysisId
        ? { ...current, signalAssignments: outcome.signalAssignments, signalAssignmentHistory: outcome.signalAssignmentHistory }
        : current);
      setBulkAssignmentOutcome(outcome);
      setBulkAssignmentReason("");
      void refreshHistory(true);
      setAssignmentActivityRefreshKey((current) => current + 1);
    } catch (err) {
      setBulkAssignmentError(err instanceof Error
        ? err.message
        : t("Could not assign the pending signals.", "تعذر إسناد الإشارات التي لم تتم مراجعتها."));
    } finally {
      setBulkAssigning(false);
    }
  };

  const exportSignalReviewLog = async () => {
    if (!reviewExportFrom || !reviewExportTo || reviewExportFrom > reviewExportTo || reviewExportBusy) return;
    setReviewExportBusy(true);
    setReviewExportError("");
    try {
      const blob = await fetchTrafficSignalReviewExport(reviewExportFrom, reviewExportTo);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = `traffic-signal-reviews-${reviewExportFrom}-to-${reviewExportTo}.csv`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setReviewExportError(err instanceof Error ? err.message : t("Could not export signal reviews.", "تعذر تصدير مراجعات الإشارات."));
    } finally {
      setReviewExportBusy(false);
    }
  };

  const nearestFrame = useMemo(() => {
    if (!analysis?.frames.length) return null;
    return analysis.frames.reduce((best, frame) =>
      Math.abs(frame.timestampSec - currentTime) < Math.abs(best.timestampSec - currentTime) ? frame : best,
    analysis.frames[0]!);
  }, [analysis, currentTime]);

  const metric = analysis?.metrics;
  const exportClass = "inline-flex items-center gap-2 border border-border px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-foreground transition-colors hover:border-primary hover:text-primary";

  const printSummary = async () => {
    if (!analysis) return;
    const video = videoRef.current;
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      setError(t("Load the analyzed clip before printing its peak-frame report.", "حمّل المقطع المحلل قبل طباعة تقرير لقطة الذروة."));
      return;
    }
    printRestoreRef.current = { time: video.currentTime, wasPlaying: !video.paused };
    video.pause();
    const peakTime = analysis.metrics.peakTrafficTimestampSec;
    if (Math.abs(video.currentTime - peakTime) > 0.04) {
      await new Promise<void>((resolve) => {
        let timeout = 0;
        const finish = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        video.addEventListener("seeked", finish, { once: true });
        timeout = window.setTimeout(finish, 1500);
        video.currentTime = peakTime;
      });
    }
    const peakFrame = analysis.frames.reduce((best, frame) =>
      Math.abs(frame.timestampSec - peakTime) < Math.abs(best.timestampSec - peakTime) ? frame : best,
    analysis.frames[0] ?? { timestampSec: peakTime, detections: [], truncatedDetectionCount: 0 });
    const snapshot = document.createElement("canvas");
    snapshot.width = video.videoWidth || 1280;
    snapshot.height = video.videoHeight || 720;
    const context = snapshot.getContext("2d");
    if (!context) {
      const restore = printRestoreRef.current;
      printRestoreRef.current = null;
      if (restore) {
        video.currentTime = restore.time;
        if (restore.wasPlaying) void video.play().catch(() => {});
      }
      setError(t("Could not prepare the peak-frame snapshot.", "تعذر إعداد لقطة إطار الذروة."));
      return;
    }
    context.drawImage(video, 0, 0, snapshot.width, snapshot.height);
    context.font = "bold 18px monospace";
    for (const detection of peakFrame.detections) {
      const [x, y, width, height] = detection.bbox;
      const left = x * snapshot.width;
      const top = y * snapshot.height;
      const boxWidth = width * snapshot.width;
      const boxHeight = height * snapshot.height;
      const label = `${detection.label.toUpperCase()} ${Math.round(detection.confidence * 100)}% ${detection.trackId}`;
      context.strokeStyle = "#55d9ed";
      context.lineWidth = Math.max(2, snapshot.width / 640);
      context.strokeRect(left, top, boxWidth, boxHeight);
      const textWidth = context.measureText(label).width;
      context.fillStyle = "#55d9ed";
      context.fillRect(left, Math.max(0, top - 24), textWidth + 10, 24);
      context.fillStyle = "#101820";
      context.fillText(label, left + 5, Math.max(17, top - 7));
    }
    setPeakSnapshot(snapshot.toDataURL("image/jpeg", 0.9));
    document.body.classList.add("vt-printing-traffic");
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const printImage = document.querySelector<HTMLImageElement>(".traffic-print-only img");
    if (printImage && !printImage.complete) await printImage.decode().catch(() => {});
    window.print();
  };

  return (
    <div className="smart-mobility-root min-w-0 space-y-5 overflow-x-hidden" dir={t("ltr", "rtl")}>
      <header className="flex flex-col justify-between gap-4 border-b border-border pb-5 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.22em] text-primary">
            <Activity className="h-3.5 w-3.5" />{t("Traffic operations / computer vision", "عمليات المرور / الرؤية الحاسوبية")}
          </div>
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{t("Smart Mobility", "التنقل الذكي")}</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{t("Analyze sampled video frames with server-side YOLO detections. Results below are reported by the analysis API.", "حلّل عينات إطارات الفيديو باستخدام رصد YOLO على الخادم. النتائج أدناه مقدمة من واجهة التحليل.")}</p>
        </div>
        <div className="flex items-center gap-2 self-start font-mono text-[10px] uppercase tracking-widest text-muted-foreground sm:self-auto">
          <span className="h-2 w-2 bg-success" />{t("Analysis workspace", "مساحة التحليل")}
        </div>
      </header>

      <div className={`flex flex-wrap items-center justify-between gap-2 border px-3 py-2 font-mono text-[10px] uppercase tracking-wider ${analysis ? "border-success/40 bg-success/5 text-success" : error ? "border-det-red/40 bg-det-red/5 text-det-red" : "border-border bg-secondary/20 text-muted-foreground"}`} role="status" aria-live="polite">
        <span>{analysis
          ? t("ENGINE: Real Frame-by-Frame YOLO11n ONNX Inference", "المحرك: استدلال YOLO11n ONNX حقيقي إطارًا بإطار")
          : error
            ? t("ENGINE STATUS: unavailable / analysis failed", "حالة المحرك: غير متاح / فشل التحليل")
            : t("SERVER ENGINE: YOLO11n ONNX · results appear after real processing", "محرك الخادم: YOLO11n ONNX · تظهر النتائج بعد المعالجة الفعلية")}</span>
        {analysis && <span dir="ltr">{analysis.sampledFramesCount} frames · {analysis.videoDurationSec.toFixed(2)} s · {analysis.processingTimeMs} ms</span>}
      </div>

      {!historyLoading && !historyError && pendingReviewReports.length > 0 && <Panel
        title={t("Potential signals awaiting review", "إشارات محتملة بانتظار المراجعة")}
        right={<span aria-live="polite" aria-atomic="true" className="border border-warning/50 px-2 py-1 font-mono text-[10px] text-warning">{pendingReviewSignalCount}</span>}
      >
        <div className="space-y-3 p-4" role="region" aria-label={t("Pending signal review notices", "إشعارات مراجعة الإشارات المعلقة")}>
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <BellRing className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <span>{t(
              "Saved analyses have potential signals to review. These image-space hints are not confirmed incidents.",
              "تحتوي التحليلات المحفوظة على إشارات محتملة للمراجعة. هذه المؤشرات المرئية ليست حوادث مؤكدة.",
            )}</span>
          </p>
          <div className="space-y-2">
            {pendingReviewReports.slice(0, 5).map(({ item, counts }) => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 border border-border/70 bg-secondary/10 px-3 py-2">
                <div className="min-w-0">
                  <p dir="ltr" className="truncate font-mono text-xs text-foreground">{item.sourceName}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {counts.awaiting} {t("potential signals awaiting review", "إشارات محتملة بانتظار المراجعة")}
                    <span dir="ltr"> · {new Date(item.createdAt).toLocaleString()}</span>
                  </p>
                </div>
                <Btn
                  size="sm"
                  variant="outline"
                  aria-label={t(`Review report ${item.sourceName}`, `مراجعة التقرير ${item.sourceName}`)}
                  onClick={() => void loadSavedAnalysis(item.id, true)}
                >
                  {t("Review report", "مراجعة التقرير")}
                </Btn>
              </div>
            ))}
          </div>
          {pendingReviewReports.length > 5 && <p className="text-[11px] text-muted-foreground">
            {t("Showing the 5 most recent reports with pending signals.", "يتم عرض أحدث 5 تقارير بها إشارات معلقة.")}
          </p>}
        </div>
      </Panel>}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.65fr)_minmax(290px,0.85fr)]">
        <Panel title={t("Video review · synchronized detections", "مراجعة الفيديو · رصد متزامن")} className="p-0">
          <div className="relative aspect-video overflow-hidden bg-[var(--ink)]">
            {viewingSavedAnalysis ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <div className="grid h-12 w-12 place-items-center border border-border text-primary"><FileVideo2 className="h-5 w-5" /></div>
                <p className="max-w-sm text-sm text-muted-foreground">{t("The original video is not retained after analysis. Saved detections and signal reviews remain available below.", "لا يُحتفظ بالفيديو الأصلي بعد التحليل. تبقى الرصود ومراجعات الإشارات المحفوظة متاحة أدناه.")}</p>
              </div>
            ) : videoUrl ? (
              <>
                <video
                  ref={videoRef}
                  src={videoUrl}
                  controls
                  playsInline
                  className="h-full w-full object-contain"
                  onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
                  onSeeked={(event) => setCurrentTime(event.currentTarget.currentTime)}
                />
                {analysis && <DetectionCanvas videoRef={videoRef} analysis={analysis} />}
                <div dir="ltr" className="absolute left-2 top-2 bg-background/85 px-2 py-1 font-mono text-[10px] text-foreground">
                  {timecode(currentTime)} · {nearestFrame?.detections.length ?? 0} {t("detections", "رصد")}
                  {nearestFrame && <span className="text-muted-foreground"> · frame {timecode(nearestFrame.timestampSec)}</span>}
                </div>
              </>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <div className="grid h-12 w-12 place-items-center border border-border text-primary"><Video className="h-5 w-5" /></div>
                <p className="max-w-sm text-sm text-muted-foreground">{t("Upload a clip or analyze the bundled traffic-cv sample. No detection overlay is shown until the API returns sampled frames.", "ارفع مقطعًا أو حلّل عينة traffic-cv المرفقة. لن يظهر أي تراكب للرصد قبل إرجاع الإطارات من واجهة التحليل.")}</p>
              </div>
            )}
          </div>
          <div className="space-y-3 p-4">
            {analysis && !viewingSavedAnalysis && nearestFrame ? (
              <>
                <div dir="ltr" className="flex items-center justify-between gap-3 font-mono text-[10px] text-muted-foreground">
                  <span>{timecode(currentTime)}</span><span>{timecode(analysis.videoDurationSec)}</span>
                </div>
                <input aria-label={t("Scrub video", "تحريك الفيديو")} dir="ltr" className="w-full accent-[var(--primary)]" type="range" min={0} max={analysis.videoDurationSec || 0} step={0.05} value={Math.min(currentTime, analysis.videoDurationSec)} onChange={(event) => {
                  const next = Number(event.target.value);
                  setCurrentTime(next);
                  if (videoRef.current) videoRef.current.currentTime = next;
                }} />
                <div className="flex h-12 items-end gap-px border-b border-border" dir="ltr" aria-label={t("Detections per sampled frame", "الرصد لكل إطار مأخوذ")}>
                  {analysis.frames.map((frame, index) => {
                    const max = Math.max(1, ...analysis.frames.map((item) => item.detections.length));
                    return <button type="button" key={`${frame.timestampSec}-${index}`} title={`${timecode(frame.timestampSec)} · ${frame.detections.length}`} onClick={() => {
                      setCurrentTime(frame.timestampSec);
                      if (videoRef.current) videoRef.current.currentTime = frame.timestampSec;
                    }} className={`min-w-0 flex-1 transition-opacity hover:opacity-100 ${Math.abs(frame.timestampSec - currentTime) === Math.min(...analysis.frames.map((item) => Math.abs(item.timestampSec - currentTime))) ? "bg-primary" : "bg-det-cyan/70"}`} style={{ height: `${Math.max(8, (frame.detections.length / max) * 100)}%`, opacity: 0.3 + (frame.detections.length / max) * 0.7 }} aria-label={`${t("Go to frame", "انتقل إلى الإطار")} ${timecode(frame.timestampSec)}`} />;
                  })}
                </div>
                <div className="flex justify-between font-mono text-[9px] uppercase tracking-wider text-muted-foreground">
                  <span>{analysis.sampledFramesCount} {t("sampled frames", "إطار مأخوذ")}</span><span>{t("Frame density", "كثافة الإطار")}</span>
                </div>
              </>
            ) : viewingSavedAnalysis ? (
              <p className="py-2 text-xs text-muted-foreground">{t("This saved report has no retained source footage to scrub.", "لا يحتوي هذا التقرير المحفوظ على الفيديو الأصلي للتحريك.")}</p>
            ) : (
              <p className="py-2 text-xs text-muted-foreground">{t("Timeline and sampled-frame density appear after a successful analysis.", "يظهر المخطط وكثافة الإطارات بعد نجاح التحليل.")}</p>
            )}
          </div>
        </Panel>

        <div className="space-y-4">
          <Panel title={t("Video source", "مصدر الفيديو")}>
            <div className="space-y-3 p-4">
              <input ref={fileRef} type="file" accept=".mp4,.mov,.webm,.avi,video/mp4,video/quicktime,video/webm,video/x-msvideo" className="sr-only" aria-label={t("Choose video file", "اختر ملف فيديو")} onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) selectVideo(file);
                event.currentTarget.value = "";
              }} />
              <Btn className="w-full" disabled={busy} onClick={() => fileRef.current?.click()}><Upload className="h-4 w-4" />{t("Upload a video", "رفع فيديو")}</Btn>
              <Btn variant="outline" className="w-full" disabled={busy} onClick={async () => {
                try {
                  const response = await fetch(trafficSample);
                  if (!response.ok) throw new Error(t("Bundled traffic sample could not be loaded.", "تعذر تحميل عينة المرور المرفقة."));
                  const blob = await response.blob();
                  selectVideo(new File([blob], "traffic-cv.mp4", { type: blob.type || "video/mp4" }));
                } catch (err) {
                  setError(err instanceof Error ? err.message : t("Could not load sample video.", "تعذر تحميل الفيديو التجريبي."));
                }
              }}><FileVideo2 className="h-4 w-4" />{t("Load bundled traffic-cv sample", "تحميل عينة traffic-cv المرفقة")}</Btn>
              {videoName && <p dir="ltr" className="truncate border-t border-border pt-3 font-mono text-[10px] text-muted-foreground">{videoName}</p>}
              {selectedFile && !busy && <p className="text-xs text-muted-foreground">{t("Preview ready. Start processing when you are ready.", "المعاينة جاهزة. ابدأ المعالجة عندما تكون مستعدًا.")} · {(selectedFile.size / (1024 * 1024)).toFixed(1)} / {(MAX_TRAFFIC_VIDEO_BYTES / (1024 * 1024)).toFixed(0)} MB</p>}
              {selectedFile && !busy && <Btn className="w-full" onClick={() => void startAnalysis()}><Activity className="h-4 w-4" />{t("Start analysis", "بدء التحليل")}</Btn>}
              {busy && <div className="space-y-2 border-t border-border pt-3" aria-live="polite">
                <div className="flex justify-between gap-2 text-xs"><span>{t(...stageCopy[progress?.stage ?? "receiving"])}</span><span dir="ltr" className="font-mono">{progress?.progressPct ?? uploadPct}%</span></div>
                <div className="h-1.5 bg-secondary"><div className="h-full bg-primary transition-[width]" style={{ width: `${Math.max(0, Math.min(100, progress?.progressPct ?? uploadPct))}%` }} /></div>
                <p dir="ltr" className="font-mono text-[10px] text-muted-foreground">{progress?.processedFramesCount ?? 0} / {progress?.sampledFramesCount ?? 0} {t("frames processed", "إطار تمت معالجته")}{progress?.videoDurationSec ? ` · ${progress.videoDurationSec.toFixed(1)}s` : ""}</p>
                <Btn size="sm" variant="outline" className="w-full" onClick={stopAnalysis}><Square className="h-3.5 w-3.5" />{t("Stop analysis", "إيقاف التحليل")}</Btn>
              </div>}
              {error && <div role="alert" className="flex gap-2 border border-det-red/50 bg-det-red/10 p-3 text-xs text-foreground"><AlertTriangle className="h-4 w-4 shrink-0 text-det-red" /><span>{error}</span></div>}
            </div>
          </Panel>
          <Panel title={t("Export & report", "التصدير والتقرير")}>
            <div className="space-y-3 p-4">
              {analysis ? <>
                <div className="flex flex-wrap gap-2">
                  {downloadLink(analysis.id, "csv", <><ArrowDownToLine className="h-3.5 w-3.5" />CSV</>, exportClass)}
                  {downloadLink(analysis.id, "json", <><ArrowDownToLine className="h-3.5 w-3.5" />JSON</>, exportClass)}
                  <Btn size="sm" variant="outline" onClick={() => void printSummary()}><Printer className="h-3.5 w-3.5" />{t("Print summary", "طباعة الملخص")}</Btn>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t("Exports use the authenticated analysis record. Printed output is an operational summary, not forensic evidence.", "تستخدم الملفات المصدرة سجل التحليل الموثق. المطبوع ملخص تشغيلي وليس دليلًا جنائيًا.")}</p>
              </> : <p className="text-xs text-muted-foreground">{t("Exports become available when the server returns an analysis.", "يتاح التصدير بعد إرجاع التحليل من الخادم.")}</p>}
              <div className="space-y-3 border-t border-border pt-3">
                <div>
                  <h3 className="text-xs font-medium">{t("Combined signal-review log", "سجل مراجعات الإشارات الموحّد")}</h3>
                  <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{t("Export review decisions across reports for an inclusive Cairo-time date range. Each row is a staff review only, not an incident confirmation.", "صدّر قرارات مراجعة الإشارات من تقارير متعددة ضمن فترة زمنية شاملة وفق توقيت القاهرة. كل صف قرار مراجعة فقط وليس تأكيدًا لحادث.")}</p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-[11px] text-muted-foreground">
                    <span>{t("From", "من")}</span>
                    <input aria-label={t("Review log start date", "تاريخ بداية سجل المراجعة")} type="date" required value={reviewExportFrom} max={reviewExportTo || undefined} onChange={(event) => setReviewExportFrom(event.target.value)} className={inputClass} />
                  </label>
                  <label className="space-y-1 text-[11px] text-muted-foreground">
                    <span>{t("To", "إلى")}</span>
                    <input aria-label={t("Review log end date", "تاريخ نهاية سجل المراجعة")} type="date" required value={reviewExportTo} min={reviewExportFrom || undefined} onChange={(event) => setReviewExportTo(event.target.value)} className={inputClass} />
                  </label>
                </div>
                <Btn size="sm" variant="outline" disabled={!reviewExportFrom || !reviewExportTo || reviewExportFrom > reviewExportTo || reviewExportBusy} onClick={() => void exportSignalReviewLog()}>
                  <ArrowDownToLine className="h-3.5 w-3.5" />
                  {reviewExportBusy ? t("Preparing CSV…", "جارٍ تجهيز CSV…") : t("Download review log CSV", "تنزيل سجل المراجعة CSV")}
                </Btn>
                {reviewExportError && <p role="alert" className="text-xs text-det-red">{reviewExportError}</p>}
              </div>
            </div>
          </Panel>
        </div>
      </div>

      {analysis && metric && <section id="smart-mobility-report" className="analytics-print scroll-mt-6 space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Metric title={t("Unique vehicle tracks · best effort", "مسارات المركبات الفريدة · تقديري")} value={metric.totalUniqueVehicles} icon={<CarFront className="h-4 w-4" />} />
          <Metric title={t("Peak in frame", "ذروة المركبات بالإطار")} value={metric.peakVehiclesInFrame} icon={<Activity className="h-4 w-4" />} detail={timecode(metric.peakTrafficTimestampSec)} />
          <Metric title={t("Average coverage", "متوسط التغطية")} value={`${metric.averageFrameCoveragePct.toFixed(1)}%`} icon={<Gauge className="h-4 w-4" />} />
          <Metric title={t("Mean confidence · not accuracy", "متوسط الثقة · ليس الدقة")} value={`${metric.averageDetectionConfidencePct.toFixed(1)}%`} icon={<Users className="h-4 w-4" />} />
        </div>
        <div className="grid gap-4 lg:grid-cols-[1fr_1.4fr]">
          <Panel title={t("Analysis summary", "ملخص التحليل")}>
            <div className="space-y-4 p-4">
              <div className="flex items-center justify-between gap-3 border-b border-border pb-3">
                <span className="text-sm text-muted-foreground">{t("Frame-density congestion estimate", "تقدير الازدحام من كثافة الإطارات")}</span>
                <span className={`border px-2 py-1 font-mono text-xs uppercase ${metric.congestionLevel === "heavy" ? "border-det-red/60 text-det-red" : metric.congestionLevel === "moderate" ? "border-warning/60 text-warning" : "border-success/60 text-success"}`}>{t(metric.congestionLevel, metric.congestionLevel === "heavy" ? "مرتفع" : metric.congestionLevel === "moderate" ? "متوسط" : "منخفض")}</span>
              </div>
              <DataRow label={t("Vehicle classes", "فئات المركبات")} value={Object.entries(metric.classCounts).map(([name, count]) => `${name}: ${count}`).join(" · ") || "—"} />
              <DataRow label={t("Peak timestamp", "وقت الذروة")} value={timecode(metric.peakTrafficTimestampSec)} />
              <DataRow label={t("Video duration", "مدة الفيديو")} value={`${analysis.videoDurationSec.toFixed(2)} sec`} />
              <DataRow label={t("Sampled frames", "الإطارات المأخوذة")} value={String(analysis.sampledFramesCount)} />
              <DataRow label={t("Sample rate", "معدل أخذ العينات")} value={`${analysis.samplingFps} fps · actual ${metric.sampledFps} fps`} />
              <DataRow label={t("Model", "النموذج")} value={analysis.modelName} />
              <DataRow label={t("Processing time", "زمن المعالجة")} value={`${analysis.processingTimeMs} ms (${(analysis.processingTimeMs / 1000).toFixed(2)} s)`} />
              <p className="border-t border-border pt-3 text-[11px] leading-relaxed text-muted-foreground">{metric.congestionMethod}</p>
            </div>
          </Panel>
          <Panel title={t("Flow timeline · newly observed tracks", "الانسياب الزمني · المسارات الجديدة")}>
            <div className="p-4">
              {metric.flowTimeline.length ? <div className="flex min-h-44 items-end gap-1 border-b border-border pb-2" dir="ltr">
                {metric.flowTimeline.map((point, index) => {
                  const max = Math.max(1, ...metric.flowTimeline.map((p) => p.newVehicleTracks));
                  return <div key={`${point.bucketStartSec}-${index}`} className="group relative flex min-w-0 flex-1 flex-col items-center justify-end" title={`${timecode(point.bucketStartSec)} · ${point.newVehicleTracks}`}>
                    <span className="mb-1 font-mono text-[9px] text-muted-foreground opacity-0 group-hover:opacity-100">{point.newVehicleTracks}</span>
                    <div className="w-full max-w-8 bg-primary/80" style={{ height: `${Math.max(4, (point.newVehicleTracks / max) * 120)}px` }} />
                  </div>;
                })}
              </div> : <p className="py-10 text-center text-xs text-muted-foreground">{t("No flow buckets were returned for this analysis.", "لم تُرجع بيانات تدفق لهذه الفترة.")}</p>}
              <div className="mt-2 flex items-center gap-2 text-[10px] text-muted-foreground"><Clock3 className="h-3 w-3" />{t("Bucket start time", "وقت بداية الفترة")} · {t("Track count is API-reported", "عدد المسارات من واجهة التحليل")}</div>
            </div>
          </Panel>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title={t("Potential safety review signals", "إشارات سلامة محتملة للمراجعة")}>
            <div className="space-y-3 p-4">
              <p className="text-[11px] leading-relaxed text-muted-foreground">{t("These are image-space person/vehicle box overlap or proximity hints from sampled frames. They are not confirmed incidents, physical-distance measurements, or accident reports. The rules have not been evaluated on a consented, frame-labeled road set; precision, false-positive, and missed-signal rates are unknown.", "هذه مؤشرات تداخل أو تقارب بين مربعات الأشخاص والمركبات في الصورة من الإطارات المأخوذة. لا تمثل حوادث مؤكدة أو قياسًا للمسافة الفعلية أو تقارير حوادث. لم تُقيّم القواعد على مقاطع طرق مصرح بها وموسومة إطارًا بإطار؛ لذلك فالدقة ومعدل الإنذارات الكاذبة والإشارات الفائتة غير معروفة.")}</p>
              {metric.potentialSafetySignals.length > 0 && <div className="space-y-2 border border-border p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <label className="min-w-0 flex-1 space-y-1">
                    <span className="block text-[11px] text-muted-foreground">{t("Assign all pending signals to one colleague", "إسناد كل الإشارات غير المراجعة إلى زميل واحد")}</span>
                    <select
                      aria-label={t("Assign all pending signals to colleague", "إسناد كل الإشارات غير المراجعة إلى زميل")}
                      value={bulkAssigneeId}
                      disabled={reviewersLoading || reviewers.length === 0 || bulkAssigning || savingAssignmentIndex !== null || savingSignalIndex !== null}
                      onChange={(event) => {
                        setBulkAssigneeId(event.currentTarget.value);
                        setBulkAssignmentOutcome(null);
                        setBulkAssignmentError("");
                      }}
                      className={inputClass}
                    >
                      <option value="">{reviewersLoading ? t("Loading staff…", "جارٍ تحميل الموظفين…") : t("Choose a private colleague", "اختر زميلًا من الموظفين")}</option>
                      {reviewers.map((reviewer) => <option key={reviewer.id} value={reviewer.id}>
                        {reviewer.name} · {t(reviewer.role, reviewer.role === "admin" ? "مسؤول" : "مشغّل")}
                      </option>)}
                    </select>
                  </label>
                  <label className="min-w-0 flex-1 space-y-1">
                    <span className="block text-[11px] text-muted-foreground">{t("Handoff reason (optional)", "سبب الإسناد (اختياري)")}</span>
                    <input
                      aria-label={t("Bulk handoff reason", "سبب الإسناد الجماعي")}
                      maxLength={300}
                      value={bulkAssignmentReason}
                      disabled={bulkAssigning || savingAssignmentIndex !== null || savingSignalIndex !== null}
                      onChange={(event) => setBulkAssignmentReason(event.currentTarget.value)}
                      placeholder={t("Up to 300 characters", "حتى 300 حرف")}
                      className={inputClass}
                    />
                  </label>
                  <Btn
                    size="sm"
                    disabled={!bulkAssigneeId || !activeAnalysisReviewCounts?.awaiting || bulkAssigning || savingAssignmentIndex !== null || savingSignalIndex !== null || reviewersLoading}
                    onClick={() => void assignAllPendingSignals()}
                  >
                    {bulkAssigning ? t("Assigning…", "جارٍ الإسناد…") : t("Assign all pending", "إسناد الكل")}
                  </Btn>
                </div>
                <p className="text-[10px] text-muted-foreground">
                  {t("Awaiting review:", "بانتظار المراجعة:")} {activeAnalysisReviewCounts?.awaiting ?? 0}
                </p>
                {bulkAssignmentError && <p role="alert" className="text-xs text-det-red">{bulkAssignmentError}</p>}
                {bulkAssignmentOutcome && <div role="status" className="space-y-1 text-xs">
                  <p className={bulkAssignmentOutcome.skippedSignals.length ? "text-warning" : "text-success"}>
                    {bulkAssignmentOutcome.assignedSignalIndexes.length > 0
                      ? bulkAssignmentOutcome.assignedSignalIndexes.length === 1
                        ? t("Assigned 1 pending signal.", "تم إسناد إشارة واحدة.")
                        : `${t("Assigned pending signals:", "تم إسناد إشارات غير مراجعة:")} ${bulkAssignmentOutcome.assignedSignalIndexes.length}`
                      : t("No pending signals were assigned.", "لم يتم إسناد إشارات غير مراجعة.")}
                  </p>
                  {bulkAssignmentOutcome.skippedSignals.length > 0 && <p className="text-warning">
                    {t("Skipped:", "تم تجاوز:")}{" "}
                    {bulkAssignmentOutcome.skippedSignals.map(({ signalIndex, reason }) => `${t("Signal", "الإشارة")} ${signalIndex + 1} (${reason === "already_reviewed" ? t("already reviewed", "تمت مراجعتها") : t("could not be assigned", "تعذر إسنادها")})`).join(" · ")}
                  </p>}
                </div>}
                {reviewersError && <p role="alert" className="text-xs text-det-red">{reviewersError}</p>}
              </div>}
              {metric.potentialSafetySignals.length ? <ul className="space-y-2">
                {metric.potentialSafetySignals.map((signal, index) => {
                  const signalReviews = analysis.signalReviews.filter((review) => review.signalIndex === index);
                  const latestReview = signalReviews.at(-1);
                  const signalAssignment = analysis.signalAssignments.find((assignment) => assignment.signalIndex === index);
                  const assignmentHistory = analysis.signalAssignmentHistory.filter((event) => event.signalIndex === index);
                  return <li key={`${signal.frameIndex}-${signal.personTrackId}-${signal.vehicleTrackId}-${index}`} className="space-y-3 border border-border px-3 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      {viewingSavedAnalysis ? (
                        <span className="font-mono text-primary">{t("Sampled frame", "الإطار المأخوذ")} {signal.frameIndex} · {timecode(signal.timestampSec)}</span>
                      ) : (
                        <button type="button" className="text-start font-mono text-primary underline-offset-2 hover:underline" onClick={() => {
                          setCurrentTime(signal.timestampSec);
                          if (videoRef.current) videoRef.current.currentTime = signal.timestampSec;
                        }}>
                          {t("Sampled frame", "الإطار المأخوذ")} {signal.frameIndex} · {timecode(signal.timestampSec)}
                        </button>
                      )}
                      <span dir="ltr" className="font-mono">{signal.personTrackId} ↔ {signal.vehicleTrackId} ({signal.vehicleClass})</span>
                      <span className="text-muted-foreground">{signal.reason === "boxes_overlap_in_image" ? t("Boxes overlap in image", "تداخل المربعات في الصورة") : t("Boxes close in image", "تقارب المربعات في الصورة")}</span>
                    </div>
                    <div className="border-t border-border/70 pt-2">
                      <p className={latestReview?.decision === "dismissed" ? "text-warning" : latestReview ? "text-success" : "text-muted-foreground"}>
                        {latestReview
                          ? `${latestReview.decision === "reviewed" ? t("Reviewed", "تمت المراجعة") : t("Dismissed by reviewer", "استبعدها المراجع")} · ${latestReview.reviewerName ?? t("Former staff account", "حساب موظف سابق")} · ${new Date(latestReview.reviewedAt).toLocaleString()}`
                          : t("Not reviewed yet", "لم تتم المراجعة بعد")}
                      </p>
                      {latestReview?.note && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{t("Note:", "ملاحظة:")} {latestReview.note}</p>}
                      <p className="mt-1 text-[10px] text-muted-foreground">{t("Review decision only; this does not confirm an accident or incident.", "قرار مراجعة فقط؛ لا يؤكد وقوع حادث أو واقعة.")}</p>
                    </div>
                    <div className="border-t border-border/70 pt-2">
                      <p className="text-muted-foreground">
                        {t("Assigned reviewer:", "المراجع المكلّف:")}{" "}
                        <span className="font-medium text-foreground">{signalAssignment?.assigneeName ?? t("Unassigned", "غير مكلّف")}</span>
                      </p>
                      {signalAssignment && <p className="mt-1 text-[10px] text-muted-foreground">
                        {signalAssignment.assigneeId === null
                          ? t("Assignment cleared", "تم إلغاء الإسناد")
                          : `${t("Assigned by", "أُسندت بواسطة")} ${signalAssignment.assignedByName ?? t("Former staff account", "حساب موظف سابق")}`}
                        {" · "}{new Date(signalAssignment.assignedAt).toLocaleString()}
                      </p>}
                      {assignmentHistory.length > 0 && <details className="mt-2 border-t border-border/70 pt-2">
                        <summary className="cursor-pointer text-[10px] text-muted-foreground">
                          {t("Assignment history", "سجل الإسناد")} ({assignmentHistory.length})
                        </summary>
                        <ol className="mt-2 space-y-1">
                          {assignmentHistory.map((event) => <li key={event.id} className="text-[10px] text-muted-foreground">
                            {event.action === "assigned"
                              ? `${t("Assigned to", "أُسندت إلى")} ${event.assigneeName ?? t("Former staff account", "حساب موظف سابق")}`
                              : t("Unassigned", "تم إلغاء الإسناد")}
                            {" · "}{t("by", "بواسطة")} {event.assignedByName} · {new Date(event.assignedAt).toLocaleString()}
                            {event.reason && <span className="mt-0.5 block whitespace-pre-wrap">{t("Reason:", "السبب:")} {event.reason}</span>}
                          </li>)}
                        </ol>
                      </details>}
                    </div>
                    {!latestReview && <div className="border-t border-border/70 pt-2">
                      {reviewersLoading
                        ? <p className="text-muted-foreground">{t("Loading eligible staff…", "جارٍ تحميل الموظفين المؤهلين…")}</p>
                        : reviewersError
                          ? <p role="alert" className="text-det-red">{reviewersError}</p>
                          : reviewers.length === 0
                            ? <p className="text-muted-foreground">{t("No private staff accounts are available to assign.", "لا توجد حسابات موظفين خاصة متاحة للإسناد.")}</p>
                            : <div className="block max-w-sm space-y-2">
                              <select
                                aria-label={`${t("Assign sampled frame", "إسناد إطار العينة")} ${signal.frameIndex} ${t("to staff member", "إلى موظف")}`}
                                value={signalAssignment?.assigneeId?.toString() ?? ""}
                                disabled={savingAssignmentIndex !== null || bulkAssigning || savingSignalIndex !== null}
                                onChange={(event) => void assignSignal(index, event.currentTarget.value, assignmentReasons[index] ?? "")}
                                className={inputClass}
                              >
                                <option value="">{t("Unassigned", "غير مكلّف")}</option>
                                {reviewers.map((reviewer) => <option key={reviewer.id} value={reviewer.id}>
                                  {reviewer.name} · {t(reviewer.role, reviewer.role === "admin" ? "مسؤول" : "مشغّل")}
                                </option>)}
                              </select>
                              <label className="block space-y-1">
                                <span className="block text-[10px] text-muted-foreground">{t("Handoff reason (optional, up to 300 characters)", "سبب الإسناد (اختياري، حتى 300 حرف)")}</span>
                                <input
                                  aria-label={`${t("Handoff reason for sampled frame", "سبب إسناد إطار العينة")} ${signal.frameIndex}`}
                                  maxLength={300}
                                  value={assignmentReasons[index] ?? ""}
                                  disabled={savingAssignmentIndex !== null || bulkAssigning || savingSignalIndex !== null}
                                  onChange={(event) => {
                                    const value = event.currentTarget.value;
                                    setAssignmentReasons((current) => ({ ...current, [index]: value }));
                                  }}
                                  placeholder={t("Optional handoff context", "سياق الإسناد الاختياري")}
                                  className={inputClass}
                                />
                              </label>
                              {savingAssignmentIndex === index && <span className="block text-[10px] text-muted-foreground">{t("Saving assignment…", "جارٍ حفظ الإسناد…")}</span>}
                              {assignmentErrors[index] && <span role="alert" className="block text-[10px] text-det-red">{assignmentErrors[index]}</span>}
                            </div>}
                    </div>}
                    {signalReviews.length > 1 && <details className="border-t border-border/70 pt-2">
                      <summary className="cursor-pointer text-muted-foreground">{t("Earlier review history", "سجل المراجعات السابقة")} ({signalReviews.length - 1})</summary>
                      <ol className="mt-2 space-y-2">
                        {signalReviews.slice(0, -1).map((review) => <li key={review.id} className="border-s-2 border-border ps-2">
                          <p>{review.decision === "reviewed" ? t("Reviewed", "تمت المراجعة") : t("Dismissed by reviewer", "استبعدها المراجع")} · {review.reviewerName ?? t("Former staff account", "حساب موظف سابق")} · {new Date(review.reviewedAt).toLocaleString()}</p>
                          {review.note && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{review.note}</p>}
                        </li>)}
                      </ol>
                    </details>}
                    <details className="border-t border-border/70 pt-2">
                      <summary className="cursor-pointer font-medium text-primary">{latestReview ? t("Add another review", "إضافة مراجعة أخرى") : t("Review this signal", "مراجعة هذه الإشارة")}</summary>
                      <div className="mt-3 space-y-2">
                        <label className="block space-y-1">
                          <span className="text-muted-foreground">{t("Short note (optional, up to 500 characters)", "ملاحظة قصيرة (اختيارية، حتى 500 حرف)")}</span>
                          <textarea
                            aria-label={`${t("Review note for sampled frame", "ملاحظة مراجعة للإطار")} ${signal.frameIndex}`}
                            maxLength={500}
                            rows={2}
                            value={reviewDrafts[index] ?? ""}
                            onChange={(event) => setReviewDrafts((current) => ({ ...current, [index]: event.target.value }))}
                            className={`${inputClass} min-h-16 w-full resize-y`}
                          />
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <Btn size="sm" variant="outline" disabled={savingSignalIndex !== null} onClick={() => void saveSignalReview(index, "reviewed")}>
                            {savingSignalIndex === index ? t("Saving…", "جارٍ الحفظ…") : t("Mark reviewed", "تحديد كمراجعة مكتملة")}
                          </Btn>
                          <Btn size="sm" variant="outline" disabled={savingSignalIndex !== null} onClick={() => void saveSignalReview(index, "dismissed")}>
                            {t("Dismiss signal", "استبعاد الإشارة")}
                          </Btn>
                        </div>
                        {reviewErrors[index] && <p role="alert" className="text-det-red">{reviewErrors[index]}</p>}
                      </div>
                    </details>
                  </li>;
                })}
              </ul> : <p className="border border-border px-3 py-4 text-center text-xs text-muted-foreground">{t("No image-space proximity signals were returned for these sampled frames.", "لم تُرصد مؤشرات تقارب في الصورة ضمن الإطارات المأخوذة.")}</p>}
              {metric.safetySignalTruncatedCount > 0 && <p className="text-[11px] text-warning">{t("Additional proximity signals were omitted by the report limit:", "تم حذف إشارات تقارب إضافية بسبب حد التقرير:")} {metric.safetySignalTruncatedCount}</p>}
            </div>
          </Panel>
          <Panel title={t("Unavailable operational outputs", "مخرجات تشغيلية غير متاحة")}>
            <div className="space-y-3 p-4">
              <DataRow label={t("Travel-time prediction", "توقع زمن الرحلة")} value={t("Unavailable — no validated historical model", "غير متاح — لا يوجد نموذج تاريخي معتمد")} />
              <DataRow label={t("Signal optimization", "تحسين الإشارات")} value={t("Unavailable — no signal controller or calibrated junction", "غير متاح — لا يوجد متحكم إشارات أو تقاطع معاير")} />
              <DataRow label={t("Fuel / emissions", "الوقود / الانبعاثات")} value={t("Unavailable — no validated vehicle or emissions inputs", "غير متاح — لا توجد بيانات مركبات أو انبعاثات معتمدة")} />
              <p className="border-t border-border pt-3 text-[11px] leading-relaxed text-muted-foreground">{t("These outputs are intentionally not estimated from the video detections alone.", "لا تُقدّر هذه المخرجات اعتمادًا على رصد الفيديو وحده.")}</p>
            </div>
          </Panel>
        </div>
        {(metric.truncatedDetectionCount > 0 || analysis.frames.some((frame) => frame.truncatedDetectionCount > 0)) && <div className="border border-warning/40 bg-warning/5 p-3 text-xs text-warning">
          {metric.truncationDisclaimer || t("Some detections were truncated in the returned analysis.", "تم اقتطاع بعض الرصود في نتيجة التحليل.")} · {metric.truncatedDetectionCount} {t("truncated detections", "رصد مقتطع")}
        </div>}
        <p className="border-s-2 border-primary/60 bg-secondary/30 px-4 py-3 text-xs leading-relaxed text-muted-foreground">{metric.pixelMovementDisclaimer} {t("Congestion is a frame-density estimate, not a measured roadway speed or validated traffic study. Detections can be missed or duplicated; review source video before operational decisions.", "الازدحام تقدير لكثافة الإطارات وليس قياسًا لسرعة الطريق أو دراسة مرورية معتمدة. قد تُفقد بعض الرصود أو تتكرر؛ راجع الفيديو الأصلي قبل اتخاذ قرارات تشغيلية.")}</p>
      </section>}

      {analysis && metric && <section className="traffic-print-only hidden">
        <h1 className="text-2xl font-bold">Vision Track AI · Smart Mobility</h1>
        <p className="mt-2">ENGINE: Real Frame-by-Frame YOLO11n ONNX Inference</p>
        <p className="mt-1">{analysis.sourceName} · {analysis.videoDurationSec.toFixed(2)} sec · {analysis.sampledFramesCount} sampled frames · {analysis.processingTimeMs} ms</p>
        <h2 className="mt-5 text-lg font-semibold">Traffic summary</h2>
        <p>Best-effort unique vehicle tracks: {metric.totalUniqueVehicles} · Peak in frame: {metric.peakVehiclesInFrame} at {timecode(metric.peakTrafficTimestampSec)}</p>
        <p>Classes: {Object.entries(metric.classCounts).map(([name, count]) => `${name} ${count}`).join(" · ")}</p>
        <p>Frame-density estimate: {metric.congestionLevel} · Average coverage: {metric.averageFrameCoveragePct.toFixed(2)}% · Average confidence: {metric.averageDetectionConfidencePct.toFixed(2)}%</p>
        <p className="mt-3">{metric.congestionMethod}</p>
        <p className="mt-1">{metric.pixelMovementDisclaimer}</p>
        <p>Mean detection confidence is a model score, not an accuracy estimate. Track IDs are best-effort camera-local associations, not identities.</p>
        <h2 className="mt-5 text-lg font-semibold">Potential safety review signals</h2>
        <p>These are image-space review hints only, not confirmed incidents:</p>
        {metric.potentialSafetySignals.length ? <ul className="mt-2 list-disc ps-5">
          {metric.potentialSafetySignals.map((signal, index) => <li key={`${signal.frameIndex}-${signal.personTrackId}-${signal.vehicleTrackId}-${index}`}>Sampled frame {signal.frameIndex} at {timecode(signal.timestampSec)} · {signal.personTrackId} / {signal.vehicleTrackId} ({signal.vehicleClass}) · {signal.reason}</li>)}
        </ul> : <p>No image-space proximity signals were returned.</p>}
        <p className="mt-2">Travel-time prediction, traffic signal optimization, and fuel/emissions outputs are unavailable because no validated model, signal controller, or calibrated inputs are connected.</p>
        {peakSnapshot && <figure className="mt-5">
          <figcaption className="mb-2 font-semibold">Annotated peak-traffic frame · {timecode(metric.peakTrafficTimestampSec)}</figcaption>
          <img src={peakSnapshot} alt="Annotated sampled frame at peak detected vehicle count" className="max-h-[60vh] max-w-full object-contain" />
        </figure>}
        <p className="mt-5">Operational summary only; not a validated traffic study, forensic report, or measurement of real-world speed.</p>
      </section>}

      <Panel
        title={t("Traffic handoff activity", "سجل إسناد إشارات المرور")}
        right={<Btn
          variant="ghost"
          size="sm"
          onClick={() => setAssignmentActivityRefreshKey((current) => current + 1)}
          aria-label={t("Refresh handoff activity", "تحديث سجل الإسناد")}
          disabled={!assignmentActivityFrom || !assignmentActivityTo || assignmentActivityFrom > assignmentActivityTo}
        ><RefreshCw className="h-3.5 w-3.5" /></Btn>}
      >
        <div className="space-y-3 p-4">
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <Filter className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
            <span>{t(
              "Review assignment changes across saved reports. These handoffs are separate from signal-review decisions and do not confirm incidents.",
              "راجع تغييرات الإسناد عبر التقارير المحفوظة. هذه التحويلات منفصلة عن قرارات مراجعة الإشارات ولا تؤكد وقوع حوادث.",
            )}</span>
          </p>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-8">
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("From", "من")}</span>
              <input
                aria-label={t("Handoff start date", "تاريخ بداية سجل الإسناد")}
                type="date"
                required
                value={assignmentActivityFrom}
                max={assignmentActivityTo || undefined}
                onChange={(event) => setAssignmentActivityFrom(event.target.value)}
                className={inputClass}
              />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("To", "إلى")}</span>
              <input
                aria-label={t("Handoff end date", "تاريخ نهاية سجل الإسناد")}
                type="date"
                required
                value={assignmentActivityTo}
                min={assignmentActivityFrom || undefined}
                onChange={(event) => setAssignmentActivityTo(event.target.value)}
                className={inputClass}
              />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Signal owner", "مسؤول الإشارة")}</span>
              <select aria-label={t("Traffic handoff owner filter", "تصفية مسؤول الإشارة")} value={assignmentActivityOwner} onChange={(event) => setAssignmentActivityOwner(event.target.value)} className={inputClass}>
                <option value="">{t("All owners", "كل المسؤولين")}</option>
                {assignmentActivity?.ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                {assignmentActivity?.hasUnassignedOwner && <option value="__unassigned__">{t("Unassigned", "غير مكلّف")}</option>}
              </select>
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Changed by", "تم التغيير بواسطة")}</span>
              <select aria-label={t("Traffic handoff actor filter", "تصفية منفّذ التغيير")} value={assignmentActivityActor} onChange={(event) => setAssignmentActivityActor(event.target.value)} className={inputClass}>
                <option value="">{t("All staff", "كل الموظفين")}</option>
                {assignmentActivity?.actorNames.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Saved report", "التقرير المحفوظ")}</span>
              <input
                aria-label={t("Traffic handoff report filter", "البحث باسم التقرير المحفوظ")}
                type="search"
                value={assignmentActivityReport}
                onChange={(event) => setAssignmentActivityReport(event.target.value)}
                placeholder={t("Search report name", "ابحث باسم التقرير")}
                className={inputClass}
              />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Handoff reason", "سبب الإسناد")}</span>
              <input
                aria-label={t("Traffic handoff reason filter", "البحث في سبب الإسناد")}
                type="search"
                maxLength={120}
                value={assignmentActivityReason}
                disabled={assignmentActivityReasonStatus === "missing_reason"}
                onChange={(event) => setAssignmentActivityReason(event.target.value)}
                placeholder={assignmentActivityReasonStatus === "missing_reason"
                  ? t("Not available for missing reasons", "غير متاح عند غياب السبب")
                  : t("Search reason text", "ابحث في نص السبب")}
                className={inputClass}
              />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Reason availability", "توفر السبب")}</span>
              <select
                aria-label={t("Traffic handoff reason status filter", "تصفية توفر سبب الإسناد")}
                value={assignmentActivityReasonStatus}
                onChange={(event) => {
                  const value = event.target.value as AssignmentActivityReasonStatus;
                  setAssignmentActivityReasonStatus(value);
                  if (value === "missing_reason") setAssignmentActivityReason("");
                }}
                className={inputClass}
              >
                <option value="all">{t("All handoffs", "كل تغييرات الإسناد")}</option>
                <option value="has_reason">{t("Reason recorded", "يوجد سبب")}</option>
                <option value="missing_reason">{t("No reason recorded", "لا يوجد سبب")}</option>
              </select>
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              <span>{t("Action", "الإجراء")}</span>
              <select aria-label={t("Traffic handoff action filter", "تصفية إجراء الإسناد")} value={assignmentActivityAction} onChange={(event) => setAssignmentActivityAction(event.target.value as AssignmentActivityAction)} className={inputClass}>
                <option value="all">{t("All changes", "كل التغييرات")}</option>
                <option value="assigned">{t("Assigned", "تم الإسناد")}</option>
                <option value="unassigned">{t("Unassigned", "تم إلغاء الإسناد")}</option>
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
              {assignmentActivity?.events.length ?? 0} {t("handoff events", "تغييرات إسناد")}
            </span>
            <Btn size="sm" variant="outline" onClick={() => {
              setAssignmentActivityOwner("");
              setAssignmentActivityActor("");
              setAssignmentActivityReport("");
              setAssignmentActivityReason("");
              setAssignmentActivityReasonStatus("all");
              setAssignmentActivityAction("all");
            }}>{t("Clear filters", "مسح عوامل التصفية")}</Btn>
          </div>
          {assignmentActivityError && <p role="alert" className="text-xs text-det-red">{assignmentActivityError}</p>}
          {assignmentActivityLoading && !assignmentActivity
            ? <div className="space-y-2" aria-label={t("Loading handoff activity", "تحميل سجل الإسناد")}><div className="h-4 w-1/3 animate-pulse bg-secondary" /><div className="h-10 animate-pulse bg-secondary/60" /></div>
            : !assignmentActivityLoading && !assignmentActivityError && assignmentActivity?.events.length === 0
              ? <p className="border-t border-border py-5 text-center text-xs text-muted-foreground">{t("No handoffs match these filters and dates.", "لا توجد تغييرات إسناد تطابق عوامل التصفية والتواريخ.")}</p>
              : assignmentActivity?.events.length ? <>
                {assignmentActivity.reportSummaries.length > 0 && <section
                  aria-label={t("Handoff explanations by report", "توضيحات الإسناد حسب التقرير")}
                  className="space-y-2 border-t border-border pt-3"
                >
                  <h3 className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                    {t("Handoff explanations by report", "توضيحات الإسناد حسب التقرير")}
                  </h3>
                  <div className="grid gap-2 md:grid-cols-2">
                    {assignmentActivity.reportSummaries.map((summary) => <div
                      key={summary.analysisId}
                      className="grid min-w-0 gap-2 border border-border/70 bg-secondary/10 p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
                    >
                      <div className="min-w-0">
                        <p className="text-[10px] text-muted-foreground">{t("Report", "تقرير")} #{summary.analysisId}</p>
                        <p dir="ltr" className="truncate font-mono text-xs">{summary.sourceName}</p>
                        <Btn
                          size="sm"
                          variant="ghost"
                          className="mt-1 h-7 px-2 text-[10px]"
                          aria-label={t(`Open report ${summary.sourceName}`, `فتح التقرير ${summary.sourceName}`)}
                          onClick={() => void loadSavedAnalysis(summary.analysisId, true)}
                        >{t("Open report", "فتح التقرير")}</Btn>
                      </div>
                      <div className="text-xs">
                        <span className="block text-[10px] text-muted-foreground">{t("With reason", "بسبب مسجل")}</span>
                        <strong className="font-mono text-primary">{summary.withReasonCount}</strong>
                      </div>
                      <div className="text-xs">
                        <span className="block text-[10px] text-muted-foreground">{t("Missing reason", "بلا سبب")}</span>
                        <strong className={`font-mono ${summary.missingReasonCount > 0 ? "text-warning" : "text-foreground"}`}>{summary.missingReasonCount}</strong>
                      </div>
                    </div>)}
                  </div>
                </section>}
                <div className="overflow-x-auto border-t border-border">
                  <table className="w-full min-w-[900px] text-start text-xs">
                    <thead><tr className="border-b border-border font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                      {[t("Changed", "التاريخ"), t("Saved report", "التقرير المحفوظ"), t("Signal", "الإشارة"), t("Action", "الإجراء"), t("Owner", "المسؤول"), t("Staff member", "الموظف"), t("Reason", "السبب")].map((heading) => <th key={heading} className="px-3 py-3 text-start font-medium">{heading}</th>)}
                    </tr></thead>
                    <tbody>{assignmentActivity.events.map((event) => <tr key={event.id} className="border-b border-border/70 last:border-0 hover:bg-secondary/20">
                      <td dir="ltr" className="whitespace-nowrap px-3 py-3 font-mono text-[10px] text-muted-foreground">{new Date(event.assignedAt).toLocaleString(undefined, { timeZone: "Africa/Cairo" })}</td>
                      <td className="max-w-56 px-3 py-3">
                        <p dir="ltr" className="truncate font-mono">{event.sourceName}</p>
                        <Btn size="sm" variant="ghost" className="mt-1 h-7 px-2 text-[10px]" aria-label={t(`Open report ${event.sourceName}`, `فتح التقرير ${event.sourceName}`)} onClick={() => void loadSavedAnalysis(event.analysisId, true)}>{t("Open report", "فتح التقرير")}</Btn>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 font-mono">
                        {t("Signal", "إشارة")} {event.signalIndex + 1}
                        {event.frameIndex !== null && <span className="block text-[10px] text-muted-foreground">{t("Frame", "إطار")} {event.frameIndex}</span>}
                        {event.timestampSec !== null && <span dir="ltr" className="block text-[10px] text-muted-foreground">{timecode(event.timestampSec)}</span>}
                      </td>
                      <td className="px-3 py-3">
                        <span className={`border px-2 py-1 font-mono text-[10px] uppercase ${event.action === "assigned" ? "border-primary/40 text-primary" : "border-warning/40 text-warning"}`}>
                          {event.action === "assigned" ? t("Assigned", "تم الإسناد") : t("Unassigned", "تم إلغاء الإسناد")}
                        </span>
                      </td>
                      <td className="px-3 py-3">{event.assigneeName ?? t("Unassigned", "غير مكلّف")}</td>
                      <td className="px-3 py-3">{event.assignedByName}</td>
                      <td className="max-w-64 whitespace-pre-wrap px-3 py-3 text-muted-foreground">{event.reason || "—"}</td>
                    </tr>)}</tbody>
                  </table>
                </div>
              </> : null}
        </div>
      </Panel>

      <Panel title={t("Recent analyses", "التحليلات الأخيرة")} right={<Btn variant="ghost" size="sm" onClick={() => void refreshHistory()} aria-label={t("Refresh history", "تحديث السجل")}><RefreshCw className="h-3.5 w-3.5" /></Btn>}>
        <div className="overflow-x-auto">
          {!historyLoading && !historyError && history.length > 0 && <div className="space-y-2 border-b border-border p-4">
            <p className="text-[11px] text-muted-foreground">
              {t("Distinct signal counts across the latest", "إجمالي الإشارات المميزة ضمن أحدث")} {history.length} {t("reports", "تقارير")}
            </p>
            <div className="flex flex-wrap gap-2">
              {([
                ["all", t("All signals", "كل الإشارات"), reviewTotals.total],
                ["awaiting", t("Awaiting review", "بانتظار المراجعة"), reviewTotals.awaiting],
                ["reviewed", t("Reviewed", "تمت مراجعتها"), reviewTotals.reviewed],
                ["dismissed", t("Dismissed", "مستبعدة"), reviewTotals.dismissed],
              ] as const).map(([filter, label, count]) => <button
                key={filter}
                type="button"
                aria-pressed={reviewFilter === filter}
                onClick={() => setReviewFilter(filter)}
                className={`border px-3 py-2 font-mono text-[10px] uppercase tracking-wider transition-colors ${reviewFilter === filter ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:border-primary/50 hover:text-foreground"}`}
              >
                {label} · {count}
              </button>)}
            </div>
          </div>}
          {historyLoading ? <div className="space-y-2 p-4" aria-label={t("Loading analysis history", "تحميل سجل التحليلات")}><div className="h-4 w-1/3 animate-pulse bg-secondary" /><div className="h-10 animate-pulse bg-secondary/60" /><div className="h-10 animate-pulse bg-secondary/60" /></div>
            : historyError ? <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-4 text-xs text-det-red"><span>{historyError}</span><Btn size="sm" variant="outline" onClick={() => void refreshHistory()}>{t("Retry", "إعادة المحاولة")}</Btn></div>
              : history.length === 0 ? <div className="p-6 text-center"><p className="text-sm">{t("No completed analyses yet", "لا توجد تحليلات مكتملة بعد")}</p><p className="mt-1 text-xs text-muted-foreground">{t("A completed server analysis will appear here.", "سيظهر التحليل المكتمل من الخادم هنا.")}</p></div>
                : visibleHistory.length === 0 ? <div className="p-6 text-center text-xs text-muted-foreground">{t("No saved reports have signals in this review state.", "لا توجد تقارير محفوظة تحتوي على إشارات بهذه الحالة.")}</div>
                  : <table className="w-full min-w-[940px] text-start text-xs">
                  <thead><tr className="border-b border-border font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{[t("Source", "المصدر"), t("Duration", "المدة"), t("Frames", "الإطارات"), t("Vehicles", "المركبات"), t("Created", "تاريخ الإنشاء"), t("Signal counts", "أعداد الإشارات"), t("Assignments", "الإسنادات"), t("Report", "التقرير"), t("Exports", "التصدير")].map((heading) => <th key={heading} className="px-4 py-3 text-start font-medium">{heading}</th>)}</tr></thead>
                  <tbody>{visibleHistory.map(({ item, counts }) => <tr key={item.id} className="border-b border-border/70 last:border-0 hover:bg-secondary/20">
                    <td dir="ltr" className="max-w-52 truncate px-4 py-3 font-mono">{item.sourceName}</td>
                    <td dir="ltr" className="px-4 py-3 font-mono">{timecode(item.videoDurationSec)}</td>
                    <td className="px-4 py-3 font-mono">{item.sampledFramesCount}</td>
                    <td className="px-4 py-3 font-mono">{item.metrics.totalUniqueVehicles}</td>
                    <td dir="ltr" className="px-4 py-3 font-mono text-muted-foreground">{new Date(item.createdAt).toLocaleString()}</td>
                    <td className="px-4 py-3">
                      <div className="flex min-w-56 flex-wrap gap-x-3 gap-y-1 font-mono text-[10px]">
                        <span className="text-warning">{t("Awaiting", "بانتظار")}: {counts.awaiting}</span>
                        <span className="text-success">{t("Reviewed", "مراجعة")}: {counts.reviewed}</span>
                        <span className="text-muted-foreground">{t("Dismissed", "مستبعدة")}: {counts.dismissed}</span>
                        <span className="text-foreground">{t("Total", "الإجمالي")}: {counts.total}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {(item.signalAssignments ?? []).length > 0
                        ? <ul className="space-y-1 font-mono text-[10px]">
                          {item.signalAssignments.map((assignment) => <li key={assignment.id}>
                            {t("Signal", "إشارة")} {assignment.signalIndex + 1}: {assignment.assigneeName ?? t("Unassigned", "غير مكلّف")}
                          </li>)}
                        </ul>
                        : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="px-4 py-3">
                      <Btn size="sm" variant="outline" onClick={() => void loadSavedAnalysis(item.id)}>{t("Open report", "فتح التقرير")}</Btn>
                    </td>
                    <td className="px-4 py-3"><div className="flex gap-3 font-mono text-[10px] text-primary">{downloadLink(item.id, "csv", "CSV", "hover:underline")}{downloadLink(item.id, "json", "JSON", "hover:underline")}</div></td>
                  </tr>)}</tbody>
                </table>}
        </div>
      </Panel>
    </div>
  );
}

function Metric({ title, value, icon, detail }: { title: string; value: string | number; icon: ReactNode; detail?: string }) {
  return <Panel className="p-4">
    <div className="flex items-start justify-between gap-2">
      <div><p className="text-xs text-muted-foreground">{title}</p><p dir="ltr" className="mt-2 font-mono text-3xl font-semibold tracking-tight">{value}</p>{detail && <p dir="ltr" className="mt-1 font-mono text-[10px] text-muted-foreground">{detail}</p>}</div>
      <span className="border border-border p-2 text-primary">{icon}</span>
    </div>
  </Panel>;
}

function DetectionCanvas({ videoRef, analysis }: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  analysis: TrafficAnalysis;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!video || !canvas || !context) return;
    let animationFrame = 0;

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
      const pixelWidth = Math.max(1, Math.round(rect.width * pixelRatio));
      const pixelHeight = Math.max(1, Math.round(rect.height * pixelRatio));
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, rect.width, rect.height);

      if (video.videoWidth > 0 && video.videoHeight > 0 && rect.width > 0 && rect.height > 0) {
        const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
        const renderedWidth = video.videoWidth * scale;
        const renderedHeight = video.videoHeight * scale;
        const offsetX = (rect.width - renderedWidth) / 2;
        const offsetY = (rect.height - renderedHeight) / 2;
        const time = video.currentTime;
        const firstFrame = analysis.frames[0];
        const frame = firstFrame
          ? analysis.frames.reduce((best, candidate) =>
            Math.abs(candidate.timestampSec - time) < Math.abs(best.timestampSec - time) ? candidate : best,
          firstFrame)
          : null;
        const maxGap = 0.65 / analysis.samplingFps;
        if (frame && Math.abs(frame.timestampSec - time) <= maxGap) {
          const accent = getComputedStyle(document.documentElement).getPropertyValue("--det-cyan").trim() || "#55d9ed";
          context.lineWidth = Math.max(1.5, pixelRatio * 1.1);
          context.font = "600 11px ui-monospace, monospace";
          for (const detection of frame.detections) {
            const [x, y, width, height] = detection.bbox;
            const left = offsetX + x * renderedWidth;
            const top = offsetY + y * renderedHeight;
            const boxWidth = width * renderedWidth;
            const boxHeight = height * renderedHeight;
            const label = `${detection.label.toUpperCase()} ${(detection.confidence * 100).toFixed(0)}% · ${detection.trackId}`;
            context.strokeStyle = accent;
            context.strokeRect(left, top, boxWidth, boxHeight);
            const labelWidth = context.measureText(label).width + 10;
            const labelTop = Math.max(offsetY, top - 18);
            context.fillStyle = accent;
            context.fillRect(left, labelTop, labelWidth, 18);
            context.fillStyle = "#101820";
            context.fillText(label, left + 5, labelTop + 12.5);
          }
        }
      }
    };

    let resumeAfterVisibility = false;
    const animate = () => {
      if (document.hidden) {
        animationFrame = 0;
        return;
      }
      draw();
      if (!video.paused && !video.ended) animationFrame = requestAnimationFrame(animate);
      else animationFrame = 0;
    };
    const startAnimation = () => {
      if (!document.hidden && !animationFrame) animationFrame = requestAnimationFrame(animate);
    };
    const redraw = () => {
      if (!video.paused && !video.ended) {
        startAnimation();
        return;
      }
      if (animationFrame) cancelAnimationFrame(animationFrame);
      animationFrame = 0;
      draw();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        resumeAfterVisibility = !video.paused && !video.ended;
        video.pause();
        if (animationFrame) cancelAnimationFrame(animationFrame);
        animationFrame = 0;
      } else if (resumeAfterVisibility) {
        resumeAfterVisibility = false;
        void video.play().then(redraw).catch(redraw);
      } else {
        redraw();
      }
    };
    const observer = new ResizeObserver(redraw);
    observer.observe(canvas.parentElement ?? canvas);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    video.addEventListener("loadedmetadata", redraw);
    video.addEventListener("timeupdate", redraw);
    video.addEventListener("seeked", redraw);
    video.addEventListener("play", startAnimation);
    video.addEventListener("pause", redraw);
    video.addEventListener("ended", redraw);
    redraw();
    return () => {
      if (animationFrame) cancelAnimationFrame(animationFrame);
      observer.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      video.removeEventListener("loadedmetadata", redraw);
      video.removeEventListener("timeupdate", redraw);
      video.removeEventListener("seeked", redraw);
      video.removeEventListener("play", startAnimation);
      video.removeEventListener("pause", redraw);
      video.removeEventListener("ended", redraw);
    };
  }, [analysis, videoRef]);

  return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />;
}

function DataRow({ label, value }: { label: string; value: string }) {
  return <div className="flex items-start justify-between gap-4 text-xs"><span className="shrink-0 text-muted-foreground">{label}</span><span dir="auto" className="text-end font-mono">{value}</span></div>;
}
