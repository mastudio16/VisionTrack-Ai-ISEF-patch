import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { Check, X, Siren, Search, RotateCcw } from "lucide-react";
import { cameras, profiles } from "@/data/mock";
import { DetectionBox } from "./DetectionBox";
import { SearchMap } from "./SearchMap";
import { Btn, Panel } from "./ui";
import { useLang } from "@/lib/i18n";
import { VisionBoxRelayFeed } from "./VisionBoxRelayFeed";
import type { VisionBoxFeedAlert } from "./VisionBoxFeed";

type Phase = "idle" | "scanning" | "found";
type DemoHardwareAlert = NonNullable<VisionBoxFeedAlert> & {
  node_id: string;
  lat: number;
  lng: number;
};
type DemoHardwareNode = {
  node_id: string;
  online: boolean;
  lastSeen: string | null;
};

export function LiveDemo() {
  const { t, lang } = useLang();
  const [pid, setPid] = useState(profiles[0]!.id);
  const [phase, setPhase] = useState<Phase>("idle");
  const [hours, setHours] = useState(2);
  const [decision, setDecision] = useState<null | "confirmed" | "rejected" | "dispatched">(null);
  const [clock, setClock] = useState("");
  const [hardwareNodes, setHardwareNodes] = useState<DemoHardwareNode[]>([]);
  const [hardwareAlerts, setHardwareAlerts] = useState<DemoHardwareAlert[]>([]);
  const [wallSelection, setWallSelection] = useState("all");
  const isMountedRef = useRef(false);
  const phaseTimerRef = useRef<number | null>(null);
  const profile = profiles.find((p) => p.id === pid)!;
  const matchCams = cameras.filter((c) => c.match).map((c) => c.id);

  useEffect(() => {
    isMountedRef.current = true;
    const tick = () => setClock(new Date().toISOString().slice(11, 19));
    let id: number | null = null;
    const stopClock = () => {
      if (id !== null) window.clearInterval(id);
      id = null;
    };
    const startClock = () => {
      if (document.hidden || id !== null) return;
      tick();
      id = window.setInterval(tick, 1000);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopClock();
        if (phaseTimerRef.current !== null) window.clearTimeout(phaseTimerRef.current);
        phaseTimerRef.current = null;
        setPhase((current) => current === "scanning" ? "idle" : current);
      } else {
        startClock();
      }
    };
    startClock();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      isMountedRef.current = false;
      stopClock();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (phaseTimerRef.current !== null) window.clearTimeout(phaseTimerRef.current);
      phaseTimerRef.current = null;
    };
  }, []);

  useEffect(() => {
    let active = true;
    let requestController: AbortController | null = null;
    let timer: number | null = null;
    const refreshHardware = async () => {
      if (!active || document.hidden || requestController) return;
      const controller = new AbortController();
      requestController = controller;
      try {
        const [nodesResponse, alertsResponse] = await Promise.all([
          fetch("/api/demo/hardware-nodes", { cache: "no-store", signal: controller.signal }),
          fetch("/api/demo/hardware-alerts", { cache: "no-store", signal: controller.signal }),
        ]);
        if (!nodesResponse.ok || !alertsResponse.ok) return;
        const [nodesPayload, alertsPayload] = await Promise.all([
          nodesResponse.json() as Promise<{ nodes: DemoHardwareNode[] }>,
          alertsResponse.json() as Promise<{ alerts: DemoHardwareAlert[] }>,
        ]);
        if (active && isMountedRef.current) {
          setHardwareNodes(nodesPayload.nodes);
          setHardwareAlerts(alertsPayload.alerts);
        }
      } catch (caught) {
        if (!active || controller.signal.aborted
          || (caught instanceof DOMException && caught.name === "AbortError")) return;
        // The simulated camera wall remains usable when its optional API is unavailable.
      } finally {
        if (requestController === controller) requestController = null;
      }
    };
    const stopPolling = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      requestController?.abort();
      requestController = null;
    };
    const startPolling = () => {
      if (!active || document.hidden || timer !== null) return;
      void refreshHardware();
      timer = window.setInterval(() => void refreshHardware(), 2000);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) stopPolling();
      else startPolling();
    };
    startPolling();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      active = false;
      stopPolling();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const start = () => {
    setDecision(null);
    setPhase("scanning");
    if (phaseTimerRef.current !== null) window.clearTimeout(phaseTimerRef.current);
    phaseTimerRef.current = window.setTimeout(() => {
      if (isMountedRef.current) setPhase("found");
      phaseTimerRef.current = null;
    }, 3200);
  };

  // radius in km: speed (km/h) × hours elapsed
  const top = cameras.find((c) => c.id === matchCams[0])!;

  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1.1fr)]">
      {/* Profile panel */}
      <Panel title={t("Missing person", "الشخص المفقود")} className="min-w-0">
        <div className="space-y-4 p-4">
          <div className="grid gap-2" role="radiogroup" aria-label="Select profile">
            {profiles.map((p) => (
              <button key={p.id} role="radio" aria-checked={pid === p.id} onClick={() => { setPid(p.id); setPhase("idle"); }}
                className={`border px-3 py-2 text-start text-sm transition-colors ${pid === p.id ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:border-primary/40"}`}>
                {p.name[lang]}
              </button>
            ))}
          </div>
          <dl className="space-y-2 font-mono text-xs">
            {[
              [t("Age", "العمر"), String(profile.age)],
              [t("Clothing", "الملابس"), profile.clothing[lang]],
              [t("Last seen", "آخر ظهور"), `${profile.lastSeen[lang]} · ${profile.time}`],
              [t("Condition", "الحالة الصحية"), profile.condition[lang]],
              [t("Est. speed", "السرعة المتوقعة"), `${profile.speedKmh} km/h`],
            ].map(([k, v]) => (
              <div key={k} className="flex min-w-0 justify-between gap-3 border-b border-border/60 pb-1.5">
                <dt className="shrink-0 uppercase text-muted-foreground">{k}</dt>
                <dd className="min-w-0 break-words text-end text-foreground">{v}</dd>
              </div>
            ))}
          </dl>
          <Btn className="w-full" onClick={start} disabled={phase === "scanning"}>
            {phase === "scanning" ? <><Search className="h-4 w-4 animate-pulse" />{t("Scanning…", "جارٍ البحث…")}</> : phase === "found" ? <><RotateCcw className="h-4 w-4" />{t("Search again", "بحث جديد")}</> : <><Search className="h-4 w-4" />{t("Start search", "ابدأ البحث")}</>}
          </Btn>
        </div>
      </Panel>

      {/* Camera wall */}
      <Panel title={t("Camera wall", "شاشات المراقبة")} right={<span dir="ltr" className="font-mono text-[10px] text-det-red">● REC {clock}</span>} className="min-w-0 cursor-crosshair-hud">
        <div className="grid min-w-0 grid-cols-2 gap-1.5 p-1.5 md:grid-cols-3">
          <div className="col-span-2 min-w-0 space-y-2 md:col-span-3">
            <div className="flex min-w-0 flex-wrap items-center gap-1 border-b border-border pb-1.5" role="group" aria-label={t("VisionBox camera wall selector", "اختيار كاميرات VisionBox")}>
              <button
                type="button"
                aria-pressed={wallSelection === "all"}
                onClick={() => setWallSelection("all")}
                className={`border px-2 py-1 font-mono text-[9px] uppercase tracking-wider ${wallSelection === "all" ? "border-primary text-primary" : "border-border text-muted-foreground"}`}
              >
                {t("GRID", "شبكة")}
              </button>
              {hardwareNodes.map((node) => (
                <button
                  key={node.node_id}
                  type="button"
                  aria-pressed={wallSelection === node.node_id}
                  onClick={() => setWallSelection(node.node_id)}
                  className={`border px-2 py-1 font-mono text-[9px] ${wallSelection === node.node_id ? "border-primary text-primary" : "border-border text-muted-foreground"}`}
                >
                  {node.node_id}
                </button>
              ))}
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-1.5 sm:grid-cols-2">
              {hardwareNodes.length === 0
                ? <p className="border border-dashed border-border px-3 py-5 text-center font-mono text-[9px] uppercase tracking-wider text-muted-foreground">{t("No VisionBox nodes registered yet.", "لم يتم تسجيل أجهزة VisionBox بعد.")}</p>
                : hardwareNodes
                    .filter((node) => wallSelection === "all" || node.node_id === wallSelection)
                    .map((node) => (
                      <VisionBoxRelayFeed
                        key={node.node_id}
                        nodeId={node.node_id}
                        nodeOnline={node.online}
                        className="min-w-0"
                        alert={hardwareAlerts.find((alert) => alert.node_id === node.node_id) ?? null}
                        watchlistActive
                        publicDemo
                      />
                    ))}
            </div>
            {hardwareAlerts.length > 0 && (
              <div className="grid grid-cols-1 gap-1 border-t border-border pt-1.5 sm:grid-cols-2" aria-label={t("Recent VisionBox alerts", "تنبيهات VisionBox الأخيرة")}>
                {hardwareAlerts.slice(0, 4).map((alert) => (
                  <div key={`${alert.node_id}-${alert.detected_at}`} className="flex min-w-0 items-center justify-between gap-2 font-mono text-[9px]">
                    <span dir="ltr" className="shrink-0 text-det-red">{alert.node_id}</span>
                    <span className="truncate text-muted-foreground">
                      {t("DEMO ALERT", "تنبيه تجريبي")} · {Math.round(alert.confidence_score * 100)}% · {new Date(alert.detected_at).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {cameras.map((c) => {
            const flagged = phase === "found" && c.match;
            return (
              <div key={c.id} className={`relative aspect-video overflow-hidden bg-muted scanlines ${phase === "scanning" ? "scan-sweep" : ""} ${flagged ? "ring-2 ring-det-red" : ""}`}>
                <img src={c.img} alt={c.name.en} loading="lazy" className="absolute inset-0 h-full w-full object-cover opacity-80" />
                {c.boxes.map((b, i) => <DetectionBox key={i} {...b} confidence={b.conf} jitter delay={i * 0.15} />)}
                {flagged && c.match && <DetectionBox {...c.match} confidence={c.match.conf} alert />}
                <div dir="ltr" className="absolute bottom-0 inset-x-0 flex justify-between bg-background/70 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground">
                  <span>{c.id}</span>
                  <span className="truncate ps-2">{c.name[lang]}</span>
                </div>
                {phase === "scanning" && <div dir="ltr" className="absolute end-1.5 top-1.5 font-mono text-[9px] text-primary animate-flicker">ANALYZING {Math.floor(Math.random() * 90 + 10)}%</div>}
              </div>
            );
          })}
        </div>
      </Panel>

      {/* Map + alert */}
      <div className="min-w-0 space-y-4">
        <Panel title={t("Geo-analysis", "التحليل الجغرافي")} className="min-w-0">
          <SearchMap
            origin={profile.lastSeenPos}
            radiusKm={Math.min(2.5, Math.max(0.4, profile.speedKmh * hours * 0.15))}
            matches={phase === "found" ? matchCams : []}
            pins={hardwareAlerts.slice(0, 12).map((alert) => ({ lat: alert.lat, lng: alert.lng, label: alert.node_id }))}
            fitKm={2.5}
          />
          <div className="p-4">
            <label htmlFor="elapsed" className="flex justify-between font-mono text-xs uppercase text-muted-foreground">
              <span>{t("Time elapsed", "الوقت المنقضي")}</span>
              <span dir="ltr" className="text-warning">{hours}h · r≈{Math.min(2.5, Math.max(0.4, profile.speedKmh * hours * 0.15)).toFixed(1)} km</span>
            </label>
            <input id="elapsed" type="range" min={0} max={24} value={hours} onChange={(e) => setHours(+e.target.value)} className="mt-2 w-full accent-[var(--warning)] outline-none focus:outline-none focus-visible:ring-0 bg-transparent" />
          </div>
        </Panel>

        <AnimatePresence>
          {phase === "found" && (
            <motion.div initial={{ opacity: 0, x: 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} role="alert">
              <Panel className="border-det-red/60 glow-red">
                <div className="p-4">
                  <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-widest text-det-red">
                    <span className="animate-blink">⚠</span> {t("Potential match", "تطابق محتمل")}
                  </div>
                  <div dir="ltr" className="mt-2 text-4xl font-bold text-foreground">{top.match!.conf}%</div>
                  <div className="h-1.5 w-full bg-secondary"><div className="h-full bg-det-red" style={{ width: `${top.match!.conf}%` }} /></div>
                  <dl className="mt-3 space-y-1 font-mono text-xs text-muted-foreground">
                    <div dir="ltr">{top.id} · {clock}</div>
                    <div>{top.name[lang]}</div>
                  </dl>
                  <p className="mt-3 border-s-2 border-warning ps-2 text-xs text-warning">{t("Requires human review — not a confirmed identification.", "يستلزم مراجعة بشرية، ولا يُعدّ تعرّفًا مؤكدًا.")}</p>
                  {decision ? (
                    <p className="mt-4 font-mono text-sm uppercase text-success">✓ {decision === "confirmed" ? t("Confirmed by reviewer", "أكّده المراجِع") : decision === "rejected" ? t("Rejected — logged as false positive", "مرفوض، وسُجّل كإنذار كاذب") : t("Unit dispatched", "تم توجيه فريق ميداني")}</p>
                  ) : (
                    <div className="mt-4 grid grid-cols-3 gap-2">
                      <Btn size="sm" variant="success" onClick={() => setDecision("confirmed")}><Check className="h-3.5 w-3.5" />{t("Confirm", "تأكيد")}</Btn>
                      <Btn size="sm" variant="ghost" className="border border-border" onClick={() => setDecision("rejected")}><X className="h-3.5 w-3.5" />{t("Reject", "رفض")}</Btn>
                      <Btn size="sm" variant="alert" onClick={() => setDecision("dispatched")}><Siren className="h-3.5 w-3.5" />{t("Dispatch", "إرسال")}</Btn>
                    </div>
                  )}
                </div>
              </Panel>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
