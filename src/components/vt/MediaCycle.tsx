import { useEffect, useRef, useState } from "react";

export type CycleLayer = { src: string; kind: "video" | "img"; poster?: string };

/**
 * Cross-fades between photos, GIFs or clips. Only the current and the
 * previous (fading-out) layer are mounted, so the browser never decodes
 * every GIF/video at once — that's what caused stutter.
 */
export function MediaCycle({
  layers,
  intervalMs = 6000,
  className = "",
}: {
  layers: CycleLayer[];
  intervalMs?: number;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [i, setI] = useState(0);
  const [prev, setPrev] = useState<number | null>(null);
  const [ready, setReady] = useState<number>(0);

  useEffect(() => {
    const container = containerRef.current;
    const pauseVideos = () => {
      container?.querySelectorAll("video").forEach((video) => {
        if (document.hidden) video.pause();
        else void video.play().catch(() => {});
      });
    };
    document.addEventListener("visibilitychange", pauseVideos);
    if (document.hidden) pauseVideos();
    return () => {
      document.removeEventListener("visibilitychange", pauseVideos);
      container?.querySelectorAll("video").forEach((video) => video.pause());
    };
  }, []);

  // Preload the next image so it's ready before it fades in.
  useEffect(() => {
    const next = layers[(i + 1) % layers.length];
    if (next && next.kind === "img") {
      const im = new Image();
      im.src = next.src;
    }
  }, [i, layers]);

  useEffect(() => {
    let id: number | null = null;
    const advance = () => {
      setI((v) => {
        setPrev(v);
        return (v + 1) % layers.length;
      });
    };
    const stopCycle = () => {
      if (id !== null) window.clearInterval(id);
      id = null;
    };
    const startCycle = () => {
      if (layers.length < 2 || document.hidden || id !== null) return;
      id = window.setInterval(advance, intervalMs);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) stopCycle();
      else startCycle();
    };
    startCycle();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      stopCycle();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [layers.length, intervalMs]);

  // Safety net: if a file is slow, show it anyway after a moment.
  useEffect(() => {
    const t = setTimeout(() => setReady(i), 2500);
    return () => clearTimeout(t);
  }, [i]);

  // Unmount the old layer once its fade has finished.
  useEffect(() => {
    if (prev === null || ready !== i) return;
    const t = setTimeout(() => setPrev(null), 1300);
    return () => clearTimeout(t);
  }, [prev, ready, i]);

  return (
    <div ref={containerRef} className={`absolute inset-0 isolate overflow-hidden ${className}`} aria-hidden>
      {layers.map((l, k) => {
        if (k !== i && k !== prev) return null;
        const active = k === i;
        return (
          <div
            key={l.src + k}
            className="absolute inset-0 will-change-[opacity]"
            style={{
              opacity: active && ready !== k ? 0 : 1,
              animation: active && ready === k ? "vt-fade-in 1200ms ease-out both" : undefined,
              zIndex: active ? 1 : 0,
            }}
          >
            {l.kind === "video" ? (
              <video src={l.src} poster={l.poster} autoPlay muted loop playsInline preload="auto" onLoadedData={() => setReady(k)} className="h-full w-full object-cover" />
            ) : (
              <img src={l.src} alt="" decoding="async" onLoad={() => setReady(k)} ref={(el) => { if (el?.complete && el.naturalWidth) setReady(k); }} className="h-full w-full object-cover" />
            )}
          </div>
        );
      })}
    </div>
  );
}
