import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type VisionCategory = "FACE" | "HAND" | "VEHICLE" | "DEVICE" | "OBJECT";
export type VisionEventStatus = "CONFIRMED" | "FLAGGED" | "ARCHIVED";

export type VisionEvent = {
  id: string;
  sessionId: string;
  timestamp: string;
  category: VisionCategory;
  label: string;
  confidence: number;
  status: VisionEventStatus;
  profileId?: string;
  distance?: number;
  snapshot?: string;
};

export type OptInProfile = {
  id: string;
  label: string;
  consentGranted: true;
  consentTimestamp: string;
  photos: string[];
  custom: true;
};

export type VisionMetrics = {
  sessionId: string;
  startedAt: string;
  updatedAt: string;
  framesProcessed: number;
  inferenceSamples: number;
  latencyTotalMs: number;
  fpsTotal: number;
  fpsSamples: number;
  faces: number;
  hands: number;
  vehicles: number;
  devices: number;
  otherObjects: number;
  eligibleMatches: number;
  confirmations: number;
};

export type CameraTelemetry = {
  active: boolean;
  source: string;
  resolution: string;
  fps: number;
  latencyMs: number;
  updatedAt: string;
};

export type VisionRuntime = {
  faceReady: boolean;
  handReady: boolean;
  objectReady: boolean;
  backend: string;
  warnings: string[];
  tensorCount: number;
};

export async function createLocalPhotoDataUrl(file: File, maxDimension = 640): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unable to prepare the local enrollment photo.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

type VisionSessionState = {
  events: VisionEvent[];
  profiles: OptInProfile[];
  metrics: VisionMetrics | null;
  camera: CameraTelemetry;
  runtime: VisionRuntime;
  startSession: () => string;
  recordEvent: (event: Omit<VisionEvent, "sessionId" | "timestamp"> & { timestamp?: string }) => void;
  updateEventStatus: (id: string, status: VisionEventStatus, updates?: Partial<Pick<VisionEvent, "snapshot" | "timestamp" | "label" | "confidence">>) => void;
  upsertProfile: (profile: OptInProfile) => void;
  removeProfile: (id: string) => void;
  recordInference: (sample: {
    sampleCount: number;
    latencyMs: number;
    fps: number;
    faces: number;
    hands: number;
    vehicles: number;
    devices: number;
    otherObjects: number;
    eligibleMatches: number;
  }) => void;
  recordConfirmation: () => void;
  updateCamera: (camera: CameraTelemetry) => void;
  updateRuntime: (runtime: VisionRuntime) => void;
};

const emptyCamera: CameraTelemetry = {
  active: false,
  source: "STANDBY",
  resolution: "—",
  fps: 0,
  latencyMs: 0,
  updatedAt: new Date(0).toISOString(),
};
const emptyRuntime: VisionRuntime = {
  faceReady: false,
  handReady: false,
  objectReady: false,
  backend: "NOT INITIALIZED",
  warnings: [],
  tensorCount: 0,
};

export const useVisionSession = create<VisionSessionState>()(
  persist(
    (set, get) => ({
      events: [],
      profiles: [],
      metrics: null,
      camera: emptyCamera,
      runtime: emptyRuntime,
      startSession: () => {
        const now = new Date().toISOString();
        const sessionId = `VS-${Date.now()}`;
        set({
          metrics: {
            sessionId,
            startedAt: now,
            updatedAt: now,
            framesProcessed: 0,
            inferenceSamples: 0,
            latencyTotalMs: 0,
            fpsTotal: 0,
            fpsSamples: 0,
            faces: 0,
            hands: 0,
            vehicles: 0,
            devices: 0,
            otherObjects: 0,
            eligibleMatches: 0,
            confirmations: 0,
          },
        });
        return sessionId;
      },
      recordEvent: (event) => {
        const sessionId = get().metrics?.sessionId ?? "VS-UNASSIGNED";
        set((state) => ({
          events: [
            { ...event, sessionId, timestamp: event.timestamp ?? new Date().toISOString() },
            ...state.events,
          ].slice(0, 150),
        }));
      },
      updateEventStatus: (id, status, updates) => set((state) => ({
        events: state.events.map((event) => event.id === id ? { ...event, ...updates, status } : event),
      })),
      upsertProfile: (profile) => set((state) => ({
        profiles: [profile, ...state.profiles.filter((item) => item.id !== profile.id)],
      })),
      removeProfile: (id) => set((state) => ({
        profiles: state.profiles.filter((profile) => profile.id !== id),
      })),
      recordInference: (sample) => set((state) => {
        if (!state.metrics) return {};
        const metrics = state.metrics;
        return {
          metrics: {
            ...metrics,
            updatedAt: new Date().toISOString(),
            inferenceSamples: metrics.inferenceSamples + sample.sampleCount,
            framesProcessed: metrics.framesProcessed + sample.sampleCount,
            latencyTotalMs: metrics.latencyTotalMs + sample.latencyMs * sample.sampleCount,
            fpsTotal: metrics.fpsTotal + sample.fps,
            fpsSamples: metrics.fpsSamples + 1,
            faces: metrics.faces + sample.faces,
            hands: metrics.hands + sample.hands,
            vehicles: metrics.vehicles + sample.vehicles,
            devices: metrics.devices + sample.devices,
            otherObjects: metrics.otherObjects + sample.otherObjects,
            eligibleMatches: metrics.eligibleMatches + sample.eligibleMatches,
          },
        };
      }),
      recordConfirmation: () => set((state) => state.metrics
        ? { metrics: { ...state.metrics, confirmations: state.metrics.confirmations + 1, updatedAt: new Date().toISOString() } }
        : {}),
      updateCamera: (camera) => set({ camera }),
      updateRuntime: (runtime) => set({ runtime }),
    }),
    {
      name: "vt-vision-session-v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        events: state.events,
        profiles: state.profiles,
        metrics: state.metrics,
        camera: state.camera,
        runtime: state.runtime,
      }),
    },
  ),
);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === "vt-vision-session-v1") void useVisionSession.persist.rehydrate();
  });
}
