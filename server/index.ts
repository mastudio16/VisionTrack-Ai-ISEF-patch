import { createServer as createViteServer, type ViteDevServer } from "vite";
import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import compression from "compression";
import { rateLimit } from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { WebSocket, WebSocketServer } from "ws";
import { pool } from "./db";
import {
  createHardwareEvidenceSnapshot,
  createYoloEvidenceSnapshot,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_NMS_IOU_THRESHOLD,
  getPersistedYoloTrackState,
  getYoloTelemetry,
  initializeYoloModel,
  PERSON_ALERT_CONFIDENCE_THRESHOLD,
  processHardwareFrame,
  restoreYoloTrackState,
  type TrackedYoloDetection,
  type YoloClassFilter,
} from "./yolo";
import {
  createFaceMatchEvidenceSnapshot,
  decryptFaceEmbedding,
  encryptFaceEmbedding,
  enrollFaceReference,
  getFaceModelStatus,
  inferFaceForPerson,
  initializeFaceRecognitionModels,
} from "./face-recognition";
import {
  analyzeTrafficVideo,
  MAX_TRAFFIC_VIDEO_BYTES,
  serializeTrafficCsv,
  serializeTrafficSignalReviewCsv,
  trafficMimeTypeIsSupported,
  type TrafficAnalysis,
  type TrafficProgress,
  type TrafficSignalReviewExportRow,
  type TrafficReviewAssignee,
  type TrafficSignalAssignment,
  type TrafficSignalAssignmentEvent,
  type TrafficSignalReview,
  type TrafficSafetySignal,
} from "./smart-mobility";

type AppRole = "admin" | "operator" | "guardian";
type SessionClaims = { id: number; email: string; name: string; role: AppRole };

declare global {
  namespace Express {
    interface Request {
      auth?: SessionClaims;
    }
  }
}

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env["PORT"] || 5000);
const sessionSecret = process.env["SESSION_SECRET"]
  || (process.env["NODE_ENV"] !== "production"
    ? "visiontrack-local-development-secret-change-me-32"
    : undefined);
const sessionCookie = "vt_session";
const publicDemoStaffEmails = new Set([
  "admin@visiontrackai.site",
  "operator@visiontrackai.site",
]);

if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("SESSION_SECRET must be configured as a Replit Secret with at least 32 characters.");
}

export const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "3mb" }));
app.use(cookieParser());

const MAX_HARDWARE_FRAME_BYTES = 500 * 1024;
const MAX_RAW_HARDWARE_FRAME_BYTES = 200 * 1024;
const MAX_CACHED_FRAME_NODES = 32;
const MAX_HARDWARE_ACTIVITY_NODES = 128;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;
const MAX_WS_FRAME_AGE_MS = 5_000;
const NODE_ONLINE_WINDOW_MS = 15_000;
const DEFAULT_VISIONBOX_NODES = [
  {
    node_id: "VisionBox-01",
    node_type: "fixed_box",
    location_name: "Ramses Square",
    lat: 30.0626,
    lng: 31.2461,
  },
  {
    node_id: "VisionBox-02",
    node_type: "fixed_box",
    location_name: "Garden City Camera",
    lat: 30.0318,
    lng: 31.2314,
  },
] as const;
type StoredHardwareFrame = {
  buffer: Buffer;
  frameId: string;
  capturedAt: string | null;
  receivedAt: number;
};
const hardwareFrames = new Map<string, StoredHardwareFrame>();
let generatedFrameSequence = 0;
type OverlaySubscription = {
  confidence: number;
  iou: number;
  classFilter: YoloClassFilter;
};
type HardwareSocketSubscription = {
  nodeId: string | null;
  mayReceiveOverlay: boolean;
  options: OverlaySubscription;
};
type HardwareStreamHub = {
  broadcastFrame(nodeId: string, frame: StoredHardwareFrame): void;
  broadcastOverlay(nodeId: string): void;
  close(): Promise<void>;
};
let hardwareStreamHub: HardwareStreamHub | null = null;
const lastNodeStateWrite = new Map<string, number>();
const lastHealthWrite = new Map<string, number>();
const pendingHealthFlush = new Map<string, ReturnType<typeof setTimeout>>();
const persistedNodeCounters = new Map<string, { framesReceived: number; framesProcessed: number; framesSkipped: number }>();
const lastTrackStateWrite = new Map<string, number>();
const pendingTrackStateFlush = new Map<string, ReturnType<typeof setTimeout>>();
const hardwareActivity = new Map<string, {
  lastSeen: number;
  firstSeen: number;
  lat: number | null;
  lng: number | null;
  locationName: string | null;
  nodeType: string;
  framesReceived: number;
  lastFrameAt: number | null;
  uptimeSeconds: number | null;
  reportedFrameDrops: number;
}>();
type CameraZone = {
  id: number;
  node_id: string;
  name: string;
  zone_type: "restricted" | "tripwire" | "loiter";
  polygon: { x: number; y: number }[];
  loiter_threshold_seconds: number;
  enabled: boolean;
};
const hardwareZonesByNode = new Map<string, CameraZone[]>();
const hardwareZonesLoaded = new Set<string>();
const zoneTrackState = new Map<string, { enteredAt: number; lastAlertAt: number; inside: boolean; lastSeenAt: number }>();
const activeZoneAlerts = new Set<string>();
const lastYoloAlertByTrack = new Map<string, number>();
const activeYoloAlertByTrack = new Set<string>();
const activeFaceAlertKeys = new Set<string>();
const DEFAULT_FACE_SIMILARITY_THRESHOLD = 0.4;
let cachedFaceSimilarityThreshold = DEFAULT_FACE_SIMILARITY_THRESHOLD;
let cachedFaceThresholdAt = 0;
let cachedActiveFaceReferencePresence = false;
let cachedActiveFaceReferencePresenceAt = 0;

function sendError(res: Response, status: number, message: string) {
  res.status(status).json({ error: message });
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

function issueSession(res: Response, user: SessionClaims) {
  const token = jwt.sign(
    { email: user.email, name: user.name, role: user.role },
    sessionSecret!,
    { subject: String(user.id), expiresIn: "7d" },
  );
  res.cookie(sessionCookie, token, {
    httpOnly: true,
    secure: process.env["NODE_ENV"] === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[sessionCookie] as string | undefined;
  if (!token) return sendError(res, 401, "Sign in to continue.");
  try {
    const claims = jwt.verify(token, sessionSecret!) as JwtPayload;
    const id = Number(claims.sub);
    if (!Number.isSafeInteger(id) || !claims["email"] || !claims["name"] || !claims["role"]) {
      return sendError(res, 401, "Your session is invalid. Sign in again.");
    }
    req.auth = {
      id,
      email: String(claims["email"]),
      name: String(claims["name"]),
      role: claims["role"] as AppRole,
    };
    next();
  } catch {
    return sendError(res, 401, "Your session expired. Sign in again.");
  }
}

function optionalAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[sessionCookie] as string | undefined;
  if (!token) return next();
  try {
    const claims = jwt.verify(token, sessionSecret!) as JwtPayload;
    const id = Number(claims.sub);
    if (!Number.isSafeInteger(id) || !claims["email"] || !claims["name"] || !claims["role"]) {
      res.clearCookie(sessionCookie, {
        httpOnly: true,
        secure: process.env["NODE_ENV"] === "production",
        sameSite: "lax",
        path: "/",
      });
      return next();
    }
    req.auth = {
      id,
      email: String(claims["email"]),
      name: String(claims["name"]),
      role: claims["role"] as AppRole,
    };
    next();
  } catch {
    res.clearCookie(sessionCookie, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      path: "/",
    });
    next();
  }
}

function allowRoles(...roles: AppRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !roles.includes(req.auth.role)) {
      return sendError(res, 403, "Your account does not have permission for this action.");
    }
    next();
  };
}

function denyPublicDemoHardwareAccess(req: Request, res: Response, next: NextFunction) {
  if (req.auth && publicDemoStaffEmails.has(req.auth.email)) {
    return sendError(res, 403, "Public demo accounts cannot access live camera telemetry or controls.");
  }
  next();
}

function denyPublicDemoMobilityAccess(req: Request, res: Response, next: NextFunction) {
  if (req.auth && publicDemoStaffEmails.has(req.auth.email)) {
    return sendError(res, 403, "Public demo accounts cannot upload or access private traffic analyses.");
  }
  next();
}

function hardwareApiKeyMatches(expected: string | undefined, supplied: string | undefined): boolean {
  if (!expected || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return !(
    expectedBytes.length === 0 ||
    expectedBytes.length !== suppliedBytes.length ||
    !timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

function validHardwareKey(req: Request, res: Response, next: NextFunction) {
  const expected = process.env["HARDWARE_API_KEY"];
  if (!expected) {
    return sendError(res, 503, "Hardware API is disabled until HARDWARE_API_KEY is configured.");
  }
  if (!hardwareApiKeyMatches(expected, req.get("x-api-key"))) {
    return sendError(res, 401, "Invalid hardware API key.");
  }
  next();
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many attempts. Try again in a few minutes." },
});
const trafficAnalysisLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many video analyses. Try again in 15 minutes." },
});

const trafficSignalReviewSchema = z.object({
  decision: z.enum(["reviewed", "dismissed"]),
  note: z.string().trim().max(500).optional().default(""),
}).strict();
const trafficSignalAssignmentSchema = z.object({
  assigneeId: z.number().int().positive().nullable(),
  reason: z.string().trim().max(300).optional().default(""),
}).strict();
const bulkTrafficSignalAssignmentSchema = z.object({
  assigneeId: z.number().int().positive(),
  reason: z.string().trim().max(300).optional().default(""),
}).strict();
const trafficSignalReviewExportQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();
const trafficSignalAssignmentActivityQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  owner: z.string().trim().max(120).optional(),
  actor: z.string().trim().max(120).optional(),
  report: z.string().trim().max(120).optional(),
  reason: z.string().trim().max(120).optional(),
  reasonStatus: z.enum(["all", "has_reason", "missing_reason"]).default("all"),
  action: z.enum(["all", "assigned", "unassigned"]).default("all"),
}).strict();
const MAX_TRAFFIC_SIGNAL_REVIEW_EXPORT_ROWS = 20_000;
const MAX_TRAFFIC_SIGNAL_ASSIGNMENT_ACTIVITY_ROWS = 2_000;
const faceEnrollmentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many face enrollment attempts. Try again in 15 minutes." },
});

const credentialsSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
});
const registerSchema = credentialsSchema.extend({
  name: z.string().trim().min(2).max(120),
});
const caseSchema = z.object({
  name: z.string().trim().min(2).max(120),
  age: z.coerce.number().int().min(0).max(125),
  last_seen_location: z.string().trim().min(2).max(255),
  last_seen_lat: z.number().min(-90).max(90).nullable().optional(),
  last_seen_lng: z.number().min(-180).max(180).nullable().optional(),
  description: z.string().trim().max(3000).default(""),
  photo_url: z.string().trim().url().max(2000).optional().or(z.literal("")),
  priority: z.coerce.number().int().min(0).max(10).default(0),
}).refine(
  (data) => (data.last_seen_lat == null) === (data.last_seen_lng == null),
  { message: "Last-seen coordinates must include both latitude and longitude." },
);
const foundCaseSchema = z.object({ status: z.literal("found") }).strict();
const reopenCaseSchema = z.object({ status: z.literal("active") }).strict();
const nodeTypeSchema = z.enum(["fixed_box", "drone", "wearable"]);
const heartbeatSchema = z.object({
  node_id: z.string().trim().min(2).max(80),
  node_type: nodeTypeSchema.optional(),
  location_name: z.string().trim().min(2).max(160).optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  uptime_seconds: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  frame_drop_count: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
});
const faceEnrollmentSchema = z.object({
  consent: z.literal(true),
  images: z.array(z.object({
    mime_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
    image_base64: z.string().min(100).max(900_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict()).min(1).max(5),
}).strict();
const faceSettingsSchema = z.object({
  similarity_threshold: z.coerce.number().min(0.4).max(0.85),
}).strict();
const zonePolygonSchema = z.array(z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
}).strict()).min(3).max(64);
const cameraZoneSchema = z.object({
  name: z.string().trim().min(2).max(80),
  zone_type: z.enum(["restricted", "tripwire", "loiter"]),
  polygon: zonePolygonSchema,
  loiter_threshold_seconds: z.coerce.number().int().min(5).max(3600).default(30),
  enabled: z.boolean().default(true),
}).strict();
const cameraZonePatchSchema = cameraZoneSchema.partial().strict().refine(
  (data) => Object.keys(data).length > 0,
  { message: "At least one zone field is required." },
);
const detectionSchema = z.object({
  node_id: z.string().trim().min(2).max(80),
  track_id: z.string().trim().regex(/^#?TRK-\d{2,6}$/).optional(),
  missing_person_id: z.coerce.number().int().positive().nullable().optional(),
  face_id: z.union([
    z.coerce.number().int().positive(),
    z.string().trim().min(1).max(80),
  ]).nullable().optional(),
  bounding_box: z.tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ]).optional(),
  confidence: z.coerce.number().min(0).max(1),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  snapshot_base64: z.string().max(2_800_000).optional(),
  snapshot_mime_type: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(),
}).strict().refine(
  (data) => (data.lat === undefined) === (data.lng === undefined),
  { message: "Detection coordinates must include both latitude and longitude." },
);
const frameNodeIdSchema = z.string().trim().min(2).max(80).regex(/^VisionBox-[A-Za-z0-9_-]+$/);
const faceBindingSchema = z.object({
  node_id: frameNodeIdSchema,
  face_id: z.string().trim().min(1).max(80),
  missing_person_id: z.coerce.number().int().positive(),
}).strict();
const jsonFrameSchema = z.object({
  node_id: frameNodeIdSchema.optional(),
  frame_id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  captured_at: z.string().datetime().optional(),
  image: z.string().min(1).max(700_000),
});
const frameIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const deviceFrameMetadataSchema = z.object({
  type: z.literal("frame").optional(),
  frameId: frameIdSchema.optional(),
  capturedAt: z.string().datetime().optional(),
}).strict();
const overlayQuerySchema = z.object({
  confidence: z.coerce.number().min(0.2).max(0.9).default(DEFAULT_CONFIDENCE_THRESHOLD),
  iou: z.coerce.number().min(0.1).max(0.9).default(DEFAULT_NMS_IOU_THRESHOLD),
  classFilter: z.enum(["all", "person", "bags_and_items", "watchlist_priority"]).default("all"),
}).strict();

function isJpeg(buffer: Buffer): boolean {
  return buffer.length >= 3
    && buffer[0] === 0xff
    && buffer[1] === 0xd8
    && buffer[2] === 0xff;
}

function decodeJpegBase64(image: string): Buffer | null {
  const data = image.startsWith("data:")
    ? image.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/i)?.[1]
    : image;
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const buffer = Buffer.from(data, "base64");
  if (buffer.length > MAX_HARDWARE_FRAME_BYTES || !isJpeg(buffer)) return null;
  return buffer;
}

function forgetHardwareNodeActivity(nodeId: string) {
  hardwareActivity.delete(nodeId);
  hardwareFrames.delete(nodeId);
  lastNodeStateWrite.delete(nodeId);
  lastHealthWrite.delete(nodeId);
  persistedNodeCounters.delete(nodeId);
  lastTrackStateWrite.delete(nodeId);
  const healthTimer = pendingHealthFlush.get(nodeId);
  if (healthTimer) clearTimeout(healthTimer);
  pendingHealthFlush.delete(nodeId);
  const trackTimer = pendingTrackStateFlush.get(nodeId);
  if (trackTimer) clearTimeout(trackTimer);
  pendingTrackStateFlush.delete(nodeId);
  hardwareZonesByNode.delete(nodeId);
  hardwareZonesLoaded.delete(nodeId);
  const prefix = `${nodeId}:`;
  for (const key of zoneTrackState.keys()) if (key.startsWith(prefix)) zoneTrackState.delete(key);
  for (const key of activeZoneAlerts) if (key.startsWith(prefix)) activeZoneAlerts.delete(key);
  for (const key of lastYoloAlertByTrack.keys()) if (key.startsWith(prefix)) lastYoloAlertByTrack.delete(key);
  for (const key of activeYoloAlertByTrack) if (key.startsWith(prefix)) activeYoloAlertByTrack.delete(key);
}

function recordHardwareActivity(
  nodeId: string,
  details: {
    lat?: number;
    lng?: number;
    locationName?: string;
    nodeType?: string;
    frameReceived?: boolean;
    uptimeSeconds?: number;
    reportedFrameDrops?: number;
  } = {},
) {
  if (!hardwareActivity.has(nodeId) && hardwareActivity.size >= MAX_HARDWARE_ACTIVITY_NODES) {
    const oldest = [...hardwareActivity.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
    if (oldest) forgetHardwareNodeActivity(oldest[0]);
  }
  const existing = hardwareActivity.get(nodeId);
  const now = Date.now();
  hardwareActivity.set(nodeId, {
    lastSeen: now,
    firstSeen: existing?.firstSeen ?? now,
    lat: details.lat ?? existing?.lat ?? null,
    lng: details.lng ?? existing?.lng ?? null,
    locationName: details.locationName ?? existing?.locationName ?? null,
    nodeType: details.nodeType ?? existing?.nodeType ?? "fixed_box",
    framesReceived: (existing?.framesReceived ?? 0) + (details.frameReceived ? 1 : 0),
    lastFrameAt: details.frameReceived ? now : existing?.lastFrameAt ?? null,
    uptimeSeconds: details.uptimeSeconds ?? existing?.uptimeSeconds ?? null,
    reportedFrameDrops: details.reportedFrameDrops ?? existing?.reportedFrameDrops ?? 0,
  });
}

function storeHardwareFrame(
  nodeId: string,
  buffer: Buffer,
  metadata: { frameId?: string; capturedAt?: string | null } = {},
): StoredHardwareFrame {
  if (!hardwareFrames.has(nodeId) && hardwareFrames.size >= MAX_CACHED_FRAME_NODES) {
    const oldest = [...hardwareFrames.entries()].sort((a, b) => a[1].receivedAt - b[1].receivedAt)[0];
    if (oldest) hardwareFrames.delete(oldest[0]);
  }
  const receivedAt = Date.now();
  const frameId = metadata.frameId ?? `${nodeId}-${receivedAt}-${++generatedFrameSequence}`;
  const frame = { buffer, frameId, capturedAt: metadata.capturedAt ?? null, receivedAt };
  hardwareFrames.set(nodeId, frame);
  recordHardwareActivity(nodeId, { frameReceived: true });
  return frame;
}

function parseFrameMetadata(
  frameIdValue: unknown,
  capturedAtValue: unknown,
): { frameId?: string; capturedAt: string | null } | null {
  const parsed = z.object({
    frameId: frameIdSchema.optional(),
    capturedAt: z.string().datetime().optional(),
  }).strict().safeParse({ frameId: frameIdValue, capturedAt: capturedAtValue });
  if (!parsed.success) return null;
  return {
    ...(parsed.data.frameId ? { frameId: parsed.data.frameId } : {}),
    capturedAt: parsed.data.capturedAt ?? null,
  };
}

function ingestHardwareFrame(
  nodeId: string,
  frameBuffer: Buffer,
  metadata: { frameId?: string; capturedAt: string | null } = { capturedAt: null },
): StoredHardwareFrame {
  const frame = storeHardwareFrame(nodeId, frameBuffer, metadata);
  hardwareStreamHub?.broadcastFrame(nodeId, frame);
  processHardwareFrame(
    nodeId,
    frameBuffer,
    (detections, bytes, width, height) => handleTrackedPeople(nodeId, detections, bytes, width, height),
    async (processedNodeId) => {
      hardwareStreamHub?.broadcastOverlay(processedNodeId);
      await persistYoloTrackState(processedNodeId);
    },
    { frameId: frame.frameId, receivedAt: frame.receivedAt, capturedAt: frame.capturedAt },
  );
  void persistHardwareNodeActivity(nodeId).catch((error: unknown) => {
    console.error(`Hardware node activity persistence failed for ${nodeId}:`, error);
  });
  return frame;
}

function sessionClaimsFromWebSocketRequest(request: import("node:http").IncomingMessage): SessionClaims | null {
  const cookieHeader = request.headers.cookie ?? "";
  const cookiePair = cookieHeader.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${sessionCookie}=`));
  if (!cookiePair) return null;
  try {
    const token = decodeURIComponent(cookiePair.slice(sessionCookie.length + 1));
    const claims = jwt.verify(token, sessionSecret!) as JwtPayload;
    const id = Number(claims.sub);
    const role = claims["role"];
    if (
      !Number.isSafeInteger(id)
      || !claims["email"]
      || !claims["name"]
      || !["admin", "operator", "guardian"].includes(String(role))
    ) return null;
    return { id, email: String(claims["email"]), name: String(claims["name"]), role: role as AppRole };
  } catch {
    return null;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function deviceNodeIdFromRequest(request: import("node:http").IncomingMessage): string | null {
  let queryNodeId: string | null = null;
  try {
    queryNodeId = new URL(request.url ?? "/", "http://localhost").searchParams.get("nodeId");
  } catch {
    return null;
  }
  const raw = headerValue(request.headers["x-node-id"]) ?? queryNodeId;
  const parsed = frameNodeIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function attachHardwareWebSocket(server: HttpServer): HardwareStreamHub {
  const webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024,
    perMessageDeflate: false,
  });
  const deviceWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_RAW_HARDWARE_FRAME_BYTES,
    perMessageDeflate: false,
    verifyClient: ({ req }, done) => {
      const expected = process.env["HARDWARE_API_KEY"];
      if (!expected) {
        done(false, 503, "Hardware API is disabled until HARDWARE_API_KEY is configured.");
        return;
      }
      if (!hardwareApiKeyMatches(expected, headerValue(req.headers["x-api-key"]))) {
        done(false, 401, "Invalid hardware API key.");
        return;
      }
      if (!deviceNodeIdFromRequest(req)) {
        done(false, 400, "A valid VisionBox node ID is required.");
        return;
      }
      done(true);
    },
  });
  const upgradeHandler = (
    request: import("node:http").IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return;
    }
    if (pathname === "/ws/stream") {
      webSocketServer.handleUpgrade(request, socket, head, (client) => {
        webSocketServer.emit("connection", client, request);
      });
    } else if (pathname === "/ws/device") {
      deviceWebSocketServer.handleUpgrade(request, socket, head, (client) => {
        deviceWebSocketServer.emit("connection", client, request);
      });
    }
  };
  server.on("upgrade", upgradeHandler);
  const subscriptions = new WeakMap<WebSocket, HardwareSocketSubscription>();
  const pendingDeviceMetadata = new WeakMap<WebSocket, { frameId?: string; capturedAt: string | null }>();
  const defaultOptions: OverlaySubscription = {
    confidence: DEFAULT_CONFIDENCE_THRESHOLD,
    iou: DEFAULT_NMS_IOU_THRESHOLD,
    classFilter: "all",
  };
  const overlayOptionsSchema = z.object({
    confidence: z.coerce.number().min(0.2).max(0.9).default(DEFAULT_CONFIDENCE_THRESHOLD),
    iou: z.coerce.number().min(0.1).max(0.9).default(DEFAULT_NMS_IOU_THRESHOLD),
    classFilter: z.enum(["all", "person", "bags_and_items", "watchlist_priority"]).default("all"),
  }).strict();

  const sendJson = (socket: WebSocket, message: unknown) => {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) return false;
    socket.send(JSON.stringify(message), (error) => {
      if (error) socket.close(1011, "Stream send failed");
    });
    return true;
  };
  const sendFrame = (socket: WebSocket, nodeId: string, frame: StoredHardwareFrame) => {
    if (
      socket.readyState !== WebSocket.OPEN
      || socket.bufferedAmount + frame.buffer.length > MAX_WS_BUFFERED_BYTES
    ) return false;
    socket.send(JSON.stringify({
      type: "frame",
      nodeId,
      frameId: frame.frameId,
      capturedAt: frame.capturedAt,
      receivedAt: new Date(frame.receivedAt).toISOString(),
      sizeBytes: frame.buffer.length,
      contentType: "image/jpeg",
    }), (error) => {
      if (error) socket.close(1011, "Frame metadata send failed");
    });
    socket.send(frame.buffer, (error) => {
      if (error) socket.close(1011, "Frame send failed");
    });
    return true;
  };
  const sendOverlay = (socket: WebSocket, subscription: HardwareSocketSubscription) => {
    if (!subscription.nodeId || !subscription.mayReceiveOverlay) return false;
    const telemetry = getYoloTelemetry(
      subscription.nodeId,
      subscription.options.confidence,
      subscription.options.iou,
      subscription.options.classFilter,
    );
    return sendJson(socket, {
      type: "overlay",
      nodeId: subscription.nodeId,
      receivedAt: new Date().toISOString(),
      telemetry: {
        ...telemetry,
        activeZones: hardwareZonesByNode.get(subscription.nodeId) ?? [],
      },
    });
  };

  webSocketServer.on("connection", (socket, request) => {
    const origin = request.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== request.headers.host) {
          socket.close(1008, "Cross-origin stream subscriptions are not allowed");
          return;
        }
      } catch {
        socket.close(1008, "Invalid stream origin");
        return;
      }
    }
    const claims = sessionClaimsFromWebSocketRequest(request);
    const mayReceiveOverlay = Boolean(
      claims
      && (claims.role === "admin" || claims.role === "operator")
      && !publicDemoStaffEmails.has(claims.email),
    );
    const subscription: HardwareSocketSubscription = {
      nodeId: null,
      mayReceiveOverlay,
      options: { ...defaultOptions },
    };
    subscriptions.set(socket, subscription);

    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(data.toString());
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          sendJson(socket, { type: "error", message: "Send a stream subscription object." });
          return;
        }
        message = parsed as Record<string, unknown>;
      } catch {
        sendJson(socket, { type: "error", message: "The stream subscription is not valid JSON." });
        return;
      }

      const kind = message["type"] === "overlay-options" ? "overlay-options" : "subscribe";
      const rawNodeId = kind === "overlay-options"
        ? subscription.nodeId
        : message["nodeId"] ?? message["subscribe"];
      const parsedNodeId = frameNodeIdSchema.safeParse(rawNodeId);
      if (!parsedNodeId.success) {
        sendJson(socket, { type: "error", message: "A valid VisionBox node ID is required." });
        return;
      }

      const rawOptions = typeof message["overlay"] === "object" && message["overlay"] !== null
        ? message["overlay"]
        : {
            confidence: message["confidence"],
            iou: message["iou"],
            classFilter: message["classFilter"],
          };
      const parsedOptions = overlayOptionsSchema.safeParse(rawOptions);
      if (!parsedOptions.success) {
        sendJson(socket, { type: "error", message: "Overlay thresholds are outside the supported range." });
        return;
      }

      subscription.nodeId = parsedNodeId.data;
      subscription.options = parsedOptions.data;
      if (kind === "subscribe") {
        sendJson(socket, {
          type: "subscribed",
          nodeId: subscription.nodeId,
          overlayAvailable: subscription.mayReceiveOverlay,
          connection: "connected",
        });
        const latest = hardwareFrames.get(subscription.nodeId);
        if (latest && Date.now() - latest.receivedAt <= MAX_WS_FRAME_AGE_MS) {
          sendFrame(socket, subscription.nodeId, latest);
        }
      }
      if (subscription.mayReceiveOverlay) sendOverlay(socket, subscription);
    });
    socket.on("error", () => {});
  });

  deviceWebSocketServer.on("connection", (socket, request) => {
    const nodeId = deviceNodeIdFromRequest(request);
    if (!nodeId) {
      socket.close(1008, "A valid VisionBox node ID is required");
      return;
    }
    sendJson(socket, { type: "connected", nodeId, maxFrameBytes: MAX_RAW_HARDWARE_FRAME_BYTES });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) {
        let rawMetadata: unknown;
        try {
          rawMetadata = JSON.parse(data.toString());
        } catch {
          sendJson(socket, { type: "error", message: "Frame metadata must be valid JSON." });
          return;
        }
        const parsedMetadata = deviceFrameMetadataSchema.safeParse(rawMetadata);
        if (!parsedMetadata.success) {
          sendJson(socket, { type: "error", message: "Frame metadata must include an optional frameId and ISO capturedAt." });
          return;
        }
        const metadata = parseFrameMetadata(parsedMetadata.data.frameId, parsedMetadata.data.capturedAt);
        if (!metadata) {
          sendJson(socket, { type: "error", message: "Frame metadata values are invalid." });
          return;
        }
        pendingDeviceMetadata.set(socket, metadata);
        sendJson(socket, { type: "metadata-ready", nodeId });
        return;
      }

      const jpeg = Buffer.from(data);
      if (jpeg.length > MAX_RAW_HARDWARE_FRAME_BYTES) {
        sendJson(socket, { type: "error", message: "JPEG frames may not exceed 200 KB." });
        return;
      }
      if (!isJpeg(jpeg)) {
        sendJson(socket, { type: "error", message: "Binary device messages must contain a JPEG frame." });
        return;
      }

      const metadata = pendingDeviceMetadata.get(socket) ?? { capturedAt: null };
      pendingDeviceMetadata.delete(socket);
      const frame = ingestHardwareFrame(nodeId, jpeg, metadata);
      const deviceToServerLatencyMs = frame.capturedAt
        ? Date.now() - Date.parse(frame.capturedAt)
        : null;
      sendJson(socket, {
        type: "accepted",
        nodeId,
        frameId: frame.frameId,
        capturedAt: frame.capturedAt,
        receivedAt: new Date(frame.receivedAt).toISOString(),
        deviceToServerLatencyMs: deviceToServerLatencyMs !== null && deviceToServerLatencyMs >= 0
          ? deviceToServerLatencyMs
          : null,
      });
    });
    socket.on("error", () => {});
  });

  const closeWebSocketServer = (socketServer: WebSocketServer) => new Promise<void>((resolve, reject) => {
    socketServer.close((error) => error ? reject(error) : resolve());
  });
  const hub: HardwareStreamHub = {
    broadcastFrame(nodeId, frame) {
      for (const client of webSocketServer.clients) {
        if (subscriptions.get(client)?.nodeId === nodeId) {
          sendFrame(client, nodeId, frame);
        }
      }
    },
    broadcastOverlay(nodeId) {
      for (const client of webSocketServer.clients) {
        const subscription = subscriptions.get(client);
        if (subscription?.nodeId === nodeId && subscription.mayReceiveOverlay) {
          sendOverlay(client, subscription);
        }
      }
    },
    close() {
      server.off("upgrade", upgradeHandler);
      for (const client of webSocketServer.clients) client.close(1001, "Server shutting down");
      for (const client of deviceWebSocketServer.clients) client.close(1001, "Server shutting down");
      const forcedClose = setTimeout(() => {
        for (const client of webSocketServer.clients) client.terminate();
        for (const client of deviceWebSocketServer.clients) client.terminate();
      }, 1_000);
      return Promise.all([
        closeWebSocketServer(webSocketServer),
        closeWebSocketServer(deviceWebSocketServer),
      ]).then(() => {
        if (hardwareStreamHub === hub) hardwareStreamHub = null;
      }).finally(() => {
        clearTimeout(forcedClose);
      });
    },
  };
  hardwareStreamHub = hub;
  return hub;
}

function rememberYoloAlert(trackKey: string, timestamp: number) {
  lastYoloAlertByTrack.set(trackKey, timestamp);
  if (lastYoloAlertByTrack.size <= 2048) return;
  for (const [key, recordedAt] of lastYoloAlertByTrack) {
    if (timestamp - recordedAt >= 60_000) lastYoloAlertByTrack.delete(key);
  }
  while (lastYoloAlertByTrack.size > 2048) {
    const oldest = lastYoloAlertByTrack.keys().next().value as string | undefined;
    if (!oldest) break;
    lastYoloAlertByTrack.delete(oldest);
  }
}

async function persistHardwareNodeActivity(
  nodeId: string,
  details: { lat?: number; lng?: number; locationName?: string; nodeType?: string } = {},
) {
  const now = Date.now();
  if (now - (lastNodeStateWrite.get(nodeId) ?? 0) >= 3000) {
    await pool.query(
      `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
       VALUES ($1, $2, $3, $4, $5, 'online', NOW())
       ON CONFLICT (node_id) DO UPDATE SET
         status = 'online',
         last_seen = NOW(),
         location_name = COALESCE($6, hardware_nodes.location_name),
         lat = COALESCE($4, hardware_nodes.lat),
         lng = COALESCE($5, hardware_nodes.lng)`,
      [
        nodeId,
        details.nodeType ?? "fixed_box",
        details.locationName ?? nodeId,
        details.lat ?? null,
        details.lng ?? null,
        details.locationName ?? null,
      ],
    );
    lastNodeStateWrite.set(nodeId, now);
  }
  await persistNodeHealth(nodeId);
}

async function persistNodeHealth(nodeId: string) {
  const now = Date.now();
  const elapsed = now - (lastHealthWrite.get(nodeId) ?? 0);
  if (elapsed < 3000) {
    if (!pendingHealthFlush.has(nodeId)) {
      const timer = setTimeout(() => {
        pendingHealthFlush.delete(nodeId);
        void persistNodeHealth(nodeId).catch((error: unknown) => {
          console.error(`Could not flush VisionBox health metrics for ${nodeId}:`, error);
        });
      }, 3001 - elapsed);
      timer.unref?.();
      pendingHealthFlush.set(nodeId, timer);
    }
    return;
  }
  const pending = pendingHealthFlush.get(nodeId);
  if (pending) {
    clearTimeout(pending);
    pendingHealthFlush.delete(nodeId);
  }
  const activity = hardwareActivity.get(nodeId);
  const telemetry = getYoloTelemetry(nodeId, 0.2, DEFAULT_NMS_IOU_THRESHOLD, "all");
  const previous = persistedNodeCounters.get(nodeId) ?? {
    framesReceived: 0,
    framesProcessed: 0,
    framesSkipped: 0,
  };
  const deltaReceived = Math.max(0, (activity?.framesReceived ?? 0) - previous.framesReceived);
  const deltaProcessed = Math.max(0, telemetry.framesProcessed - previous.framesProcessed);
  const deltaSkipped = Math.max(0, telemetry.framesSkipped - previous.framesSkipped);
  await pool.query(
    `INSERT INTO hardware_node_health
       (node_id, device_uptime_seconds, reported_frame_drops, frames_received, frames_processed,
        frames_skipped, average_inference_ms, online_since, last_frame_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, NOW())
     ON CONFLICT (node_id) DO UPDATE SET
       device_uptime_seconds = COALESCE($2, hardware_node_health.device_uptime_seconds),
       reported_frame_drops = GREATEST(hardware_node_health.reported_frame_drops, $3),
       frames_received = hardware_node_health.frames_received + $4,
       frames_processed = hardware_node_health.frames_processed + $5,
       frames_skipped = hardware_node_health.frames_skipped + $6,
       average_inference_ms = COALESCE($7, hardware_node_health.average_inference_ms),
       online_since = CASE
         WHEN hardware_node_health.updated_at < NOW() - INTERVAL '5 seconds' THEN NOW()
         ELSE COALESCE(hardware_node_health.online_since, NOW())
       END,
       last_frame_at = COALESCE($8, hardware_node_health.last_frame_at),
       updated_at = NOW()`,
    [
      nodeId,
      activity?.uptimeSeconds ?? null,
      activity?.reportedFrameDrops ?? 0,
      deltaReceived,
      deltaProcessed,
      deltaSkipped,
      telemetry.averageInferenceMs,
      activity?.lastFrameAt ? new Date(activity.lastFrameAt) : null,
    ],
  );
  persistedNodeCounters.set(nodeId, {
    framesReceived: activity?.framesReceived ?? previous.framesReceived,
    framesProcessed: telemetry.framesProcessed,
    framesSkipped: telemetry.framesSkipped,
  });
  lastHealthWrite.set(nodeId, now);
}

async function persistYoloTrackState(nodeId: string) {
  const now = Date.now();
  const elapsed = now - (lastTrackStateWrite.get(nodeId) ?? 0);
  if (elapsed < 5000) {
    if (!pendingTrackStateFlush.has(nodeId)) {
      const timer = setTimeout(() => {
        pendingTrackStateFlush.delete(nodeId);
        void persistYoloTrackState(nodeId).catch((error: unknown) => {
          console.error(`Could not flush VisionBox track state for ${nodeId}:`, error);
        });
      }, 5001 - elapsed);
      timer.unref?.();
      pendingTrackStateFlush.set(nodeId, timer);
    }
    return;
  }
  const pending = pendingTrackStateFlush.get(nodeId);
  if (pending) {
    clearTimeout(pending);
    pendingTrackStateFlush.delete(nodeId);
  }
  const snapshot = getPersistedYoloTrackState(nodeId);
  if (!snapshot) return;
  await pool.query(
    `INSERT INTO vision_track_states (node_id, next_track_number, tracks, updated_at)
     VALUES ($1, $2, $3::jsonb, NOW())
     ON CONFLICT (node_id) DO UPDATE SET
       next_track_number = EXCLUDED.next_track_number,
       tracks = EXCLUDED.tracks,
       updated_at = NOW()`,
    [nodeId, snapshot.nextTrackNumber, JSON.stringify(snapshot.tracks)],
  );
  lastTrackStateWrite.set(nodeId, now);
  await persistNodeHealth(nodeId);
}

async function restoreYoloTrackStates() {
  const result = await pool.query<{ node_id: string; next_track_number: number; tracks: unknown }>(
    "SELECT node_id, next_track_number, tracks FROM vision_track_states",
  );
  for (const row of result.rows) {
    restoreYoloTrackState(row.node_id, {
      nextTrackNumber: row.next_track_number,
      tracks: row.tracks,
    });
  }
}

async function refreshHardwareZones(nodeId?: string) {
  const result = await pool.query<CameraZone>(
    `SELECT id, node_id, name, zone_type, polygon, loiter_threshold_seconds, enabled
     FROM hardware_camera_zones
     WHERE enabled = TRUE${nodeId ? " AND node_id = $1" : ""}
     ORDER BY node_id, id`,
    nodeId ? [nodeId] : [],
  );
  if (nodeId) {
    hardwareZonesByNode.delete(nodeId);
    hardwareZonesLoaded.add(nodeId);
  } else {
    hardwareZonesByNode.clear();
    hardwareZonesLoaded.clear();
  }
  for (const row of result.rows) {
    const zones = hardwareZonesByNode.get(row.node_id) ?? [];
    zones.push(row);
    hardwareZonesByNode.set(row.node_id, zones);
    hardwareZonesLoaded.add(row.node_id);
  }
}

function pointInZone(point: { x: number; y: number }, polygon: { x: number; y: number }[]) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    const crosses = (a.y > point.y) !== (b.y > point.y)
      && point.x < ((b.x - a.x) * (point.y - a.y)) / ((b.y - a.y) || Number.EPSILON) + a.x;
    if (crosses) inside = !inside;
  }
  return inside;
}

function pruneZoneTrackState(now: number) {
  if (zoneTrackState.size <= 4096) return;
  for (const [key, state] of zoneTrackState) {
    if (now - state.lastSeenAt > 10_000) zoneTrackState.delete(key);
  }
  while (zoneTrackState.size > 4096) {
    let oldestKey: string | undefined;
    let oldestSeen = Number.POSITIVE_INFINITY;
    for (const [key, state] of zoneTrackState) {
      if (state.lastSeenAt < oldestSeen) {
        oldestSeen = state.lastSeenAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    zoneTrackState.delete(oldestKey);
  }
}

async function createZoneReviewAlert(
  nodeId: string,
  zone: CameraZone,
  reason: "zone_entry" | "loitering",
  detection: TrackedYoloDetection,
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) {
  const alertKey = `${nodeId}:${zone.id}:${detection.trackId}:${reason}`;
  const now = Date.now();
  if (activeZoneAlerts.has(alertKey)) return;
  activeZoneAlerts.add(alertKey);
  try {
    const recent = await pool.query(
      `SELECT id FROM detections
       WHERE node_id = $1 AND zone_id = $2 AND track_id = $3 AND alert_reason = $4
         AND detected_at >= NOW() - INTERVAL '60 seconds'
       LIMIT 1`,
      [nodeId, zone.id, detection.trackId, reason],
    );
    if (recent.rowCount) return;
    const node = await pool.query<{ lat: number | null; lng: number | null }>(
      "SELECT lat, lng FROM hardware_nodes WHERE node_id = $1",
      [nodeId],
    );
    const location = node.rows[0];
    if (location?.lat == null || location.lng == null) return;
    const snapshot = await createYoloEvidenceSnapshot(frame, detection, frameWidth, frameHeight);
    if (snapshot.length > MAX_HARDWARE_FRAME_BYTES) return;
    await pool.query(
      `INSERT INTO detections
         (node_id, track_id, bounding_box, zone_id, alert_reason, confidence_score, lat, lng, snapshot_url,
          verification_status, detection_source)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, 'pending_review', 'zone_alert')`,
      [
        nodeId,
        detection.trackId,
        JSON.stringify(detection.bbox),
        zone.id,
        reason,
        detection.confidence,
        location.lat,
        location.lng,
        `data:image/jpeg;base64,${snapshot.toString("base64")}`,
      ],
    );
  } finally {
    activeZoneAlerts.delete(alertKey);
    if (zoneTrackState.size > 4096) {
      for (const [key, state] of zoneTrackState) {
        if (now - state.lastSeenAt > 10_000) zoneTrackState.delete(key);
      }
    }
  }
}

async function evaluatePersonZones(
  nodeId: string,
  detection: TrackedYoloDetection,
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) {
  if (!hardwareZonesLoaded.has(nodeId)) await refreshHardwareZones(nodeId);
  const center = {
    x: detection.bbox[0] + detection.bbox[2] / 2,
    y: detection.bbox[1] + detection.bbox[3] / 2,
  };
  const now = Date.now();
  pruneZoneTrackState(now);
  for (const zone of hardwareZonesByNode.get(nodeId) ?? []) {
    const key = `${nodeId}:${zone.id}:${detection.trackId}`;
    const inside = pointInZone(center, zone.polygon);
    if (!inside) {
      zoneTrackState.delete(key);
      continue;
    }
    let tracking = zoneTrackState.get(key);
    if (!tracking) {
      tracking = { enteredAt: now, lastAlertAt: 0, inside: true, lastSeenAt: now };
      zoneTrackState.set(key, tracking);
    } else {
      tracking.lastSeenAt = now;
    }
    const enteredRestricted = zone.zone_type !== "loiter" && tracking.lastAlertAt === 0;
    const loitered = zone.zone_type === "loiter"
      && tracking.lastAlertAt === 0
      && now - tracking.enteredAt >= zone.loiter_threshold_seconds * 1000;
    if (enteredRestricted || loitered) {
      tracking.lastAlertAt = now;
      await createZoneReviewAlert(
        nodeId,
        zone,
        loitered ? "loitering" : "zone_entry",
        detection,
        frame,
        frameWidth,
        frameHeight,
      );
    }
  }
}

async function handleTrackedPeople(
  nodeId: string,
  detections: TrackedYoloDetection[],
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) {
  await Promise.all(detections.flatMap((detection) => [
    createYoloPotentialMatch(nodeId, detection, frame, frameWidth, frameHeight),
    evaluatePersonZones(nodeId, detection, frame, frameWidth, frameHeight),
  ]));
  const largestPerson = [...detections]
    .sort((a, b) => b.bbox[2] * b.bbox[3] - a.bbox[2] * a.bbox[3])[0];
  if (largestPerson) {
    await createFaceMatchCandidate(nodeId, largestPerson, frame, frameWidth, frameHeight);
  }
}

async function createYoloPotentialMatch(
  nodeId: string,
  detection: TrackedYoloDetection,
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) {
  const now = Date.now();
  if (detection.confidence < PERSON_ALERT_CONFIDENCE_THRESHOLD) return;
  const trackKey = `${nodeId}:${detection.trackId}`;
  if (now - (lastYoloAlertByTrack.get(trackKey) ?? 0) < 30_000 || activeYoloAlertByTrack.has(trackKey)) return;
  activeYoloAlertByTrack.add(trackKey);

  try {
    const [nodeResult, recentAlert] = await Promise.all([
      pool.query<{ lat: number | null; lng: number | null }>(
        "SELECT lat, lng FROM hardware_nodes WHERE node_id = $1",
        [nodeId],
      ),
      pool.query(
        `SELECT id FROM detections
         WHERE node_id = $1
           AND track_id = $2
           AND detection_source = 'yolo_person'
           AND verification_status = 'pending_review'
           AND detected_at >= NOW() - INTERVAL '30 seconds'
         LIMIT 1`,
        [nodeId, detection.trackId],
      ),
    ]);
    if (recentAlert.rowCount) return;
    const node = nodeResult.rows[0];
    if (node?.lat == null || node.lng == null) return;

    const snapshot = await createYoloEvidenceSnapshot(frame, detection, frameWidth, frameHeight);
    if (snapshot.length > MAX_HARDWARE_FRAME_BYTES) {
      console.warn(`YOLO11n snapshot for ${nodeId} exceeded the review image limit.`);
      return;
    }

    const saved = await pool.query(
      `INSERT INTO detections
         (node_id, track_id, bounding_box, confidence_score, lat, lng, snapshot_url, verification_status, detection_source)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, 'pending_review', 'yolo_person')
       RETURNING id`,
      [
        nodeId,
        detection.trackId,
        JSON.stringify(detection.bbox),
        detection.confidence,
        node.lat,
        node.lng,
        `data:image/jpeg;base64,${snapshot.toString("base64")}`,
      ],
    );
    if (saved.rowCount) {
      rememberYoloAlert(trackKey, now);
      await pool.query(
        `INSERT INTO audit_logs (action, entity_type, entity_id, node_id, details)
         VALUES ('detection.created', 'detection', $1, $2, $3::jsonb)`,
        [
          String(saved.rows[0]!.id),
          nodeId,
          JSON.stringify({
            source: "yolo_person",
            track_id: detection.trackId,
            confidence: detection.confidence,
          }),
        ],
      );
    }
  } finally {
    activeYoloAlertByTrack.delete(trackKey);
  }
}

async function getFaceSimilarityThreshold(force = false) {
  if (!force && Date.now() - cachedFaceThresholdAt < 15_000) {
    return cachedFaceSimilarityThreshold;
  }
  const setting = await pool.query<{ similarity_threshold: number }>(
    `SELECT similarity_threshold
     FROM face_recognition_settings
     WHERE setting_key = 'global'`,
  );
  const configured = Number(setting.rows[0]?.similarity_threshold);
  cachedFaceSimilarityThreshold = Number.isFinite(configured)
    ? Math.max(0.4, Math.min(0.85, configured))
    : DEFAULT_FACE_SIMILARITY_THRESHOLD;
  cachedFaceThresholdAt = Date.now();
  return cachedFaceSimilarityThreshold;
}

async function hasActiveFaceReferences() {
  if (Date.now() - cachedActiveFaceReferencePresenceAt < 15_000) {
    return cachedActiveFaceReferencePresence;
  }
  const result = await pool.query<{ has_references: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM case_face_embeddings e
       JOIN missing_persons p ON p.id = e.missing_person_id
       WHERE p.status = 'active'
     ) AS has_references`,
  );
  cachedActiveFaceReferencePresence = Boolean(result.rows[0]?.has_references);
  cachedActiveFaceReferencePresenceAt = Date.now();
  return cachedActiveFaceReferencePresence;
}

async function createFaceMatchCandidate(
  nodeId: string,
  person: TrackedYoloDetection,
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) {
  if (!(await hasActiveFaceReferences())) return;
  let face: Awaited<ReturnType<typeof inferFaceForPerson>>;
  try {
    face = await inferFaceForPerson(nodeId, frame, person);
  } catch (error) {
    const errorKey = `face:${nodeId}`;
    const now = Date.now();
    if (now - (lastYoloAlertByTrack.get(errorKey) ?? 0) > 60_000) {
      console.error(`YuNet/SFace inference failed for ${nodeId}:`, error instanceof Error ? error.message : "model error");
      lastYoloAlertByTrack.set(errorKey, now);
    }
    return;
  }
  if (!face) return;

  const referenceRows = await pool.query<{
    missing_person_id: number;
    encrypted_embedding: string;
    case_code: string;
  }>(
    `SELECT e.missing_person_id, e.encrypted_embedding, p.case_code
     FROM case_face_embeddings e
     JOIN missing_persons p ON p.id = e.missing_person_id
     WHERE p.status = 'active'
     ORDER BY p.priority DESC, e.created_at DESC`,
  );
  if (referenceRows.rowCount === 0) return;

  const bestByCase = new Map<number, { similarity: number; caseCode: string }>();
  for (const reference of referenceRows.rows) {
    const embedding = decryptFaceEmbedding(reference.encrypted_embedding);
    let similarity = 0;
    for (let index = 0; index < 128; index += 1) {
      similarity += face.embedding[index]! * embedding[index]!;
    }
    const prior = bestByCase.get(reference.missing_person_id);
    if (!prior || similarity > prior.similarity) {
      bestByCase.set(reference.missing_person_id, {
        similarity,
        caseCode: reference.case_code,
      });
    }
  }
  const best = [...bestByCase.entries()]
    .map(([missingPersonId, match]) => ({ missingPersonId, ...match }))
    .sort((a, b) => b.similarity - a.similarity)[0];
  const threshold = await getFaceSimilarityThreshold();
  if (!best || best.similarity < threshold) return;

  const alertKey = `${nodeId}:${best.missingPersonId}:${person.trackId}`;
  if (activeFaceAlertKeys.has(alertKey)) return;
  activeFaceAlertKeys.add(alertKey);
  try {
    const [node, recent] = await Promise.all([
      pool.query<{ lat: number | null; lng: number | null }>(
        "SELECT lat, lng FROM hardware_nodes WHERE node_id = $1",
        [nodeId],
      ),
      pool.query(
        `SELECT id FROM detections
         WHERE node_id = $1 AND missing_person_id = $2 AND track_id = $3
           AND detection_source = 'face_match'
           AND verification_status = 'pending_review'
           AND detected_at >= NOW() - INTERVAL '45 seconds'
         LIMIT 1`,
        [nodeId, best.missingPersonId, person.trackId],
      ),
    ]);
    const location = node.rows[0];
    if (recent.rowCount || location?.lat == null || location.lng == null) return;

    const snapshot = await createFaceMatchEvidenceSnapshot(face.reviewCrop, best.similarity);
    if (snapshot.length > MAX_HARDWARE_FRAME_BYTES) {
      console.warn(`Face-review evidence for ${nodeId} exceeded the configured image limit.`);
      return;
    }
    const saved = await pool.query<{ id: number }>(
      `INSERT INTO detections
         (node_id, missing_person_id, detection_source, track_id, bounding_box, confidence_score,
          face_similarity, lat, lng, snapshot_url, verification_status)
       VALUES ($1, $2, 'face_match', $3, $4::jsonb, $5, $6, $7, $8, $9, 'pending_review')
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        nodeId,
        best.missingPersonId,
        person.trackId,
        JSON.stringify(face.bbox),
        face.faceScore,
        best.similarity,
        location.lat,
        location.lng,
        `data:image/jpeg;base64,${snapshot.toString("base64")}`,
      ],
    );
    if (!saved.rowCount) return;

    await pool.query(
      `INSERT INTO audit_logs (action, entity_type, entity_id, node_id, details)
       VALUES ('detection.created', 'detection', $1, $2, $3::jsonb)`,
      [
        String(saved.rows[0]!.id),
        nodeId,
        JSON.stringify({
          source: "face_match",
          missing_person_id: best.missingPersonId,
          track_id: person.trackId,
          similarity: best.similarity,
          threshold,
          model: "opencv-zoo-sface-2021dec",
          inference_ms: Math.round(face.inferenceMs),
          frame_dimensions: [frameWidth, frameHeight],
        }),
      ],
    );
  } finally {
    activeFaceAlertKeys.delete(alertKey);
  }
}

async function listVisionBoxNodes() {
  await pool.query(
    `UPDATE hardware_nodes
     SET status = CASE
       WHEN last_seen IS NOT NULL AND last_seen >= NOW() - INTERVAL '15 seconds' THEN 'online'::hardware_node_status
       ELSE 'offline'::hardware_node_status
     END
     WHERE node_id LIKE 'VisionBox-%' AND status IS DISTINCT FROM CASE
       WHEN last_seen IS NOT NULL AND last_seen >= NOW() - INTERVAL '15 seconds' THEN 'online'::hardware_node_status
       ELSE 'offline'::hardware_node_status
     END`,
  );
  const result = await pool.query<{
    node_id: string;
    node_type: string;
    location_name: string;
    lat: number | null;
    lng: number | null;
    last_seen: Date | null;
    device_uptime_seconds: number | null;
    reported_frame_drops: number;
    frames_received: number;
    frames_processed: number;
    frames_skipped: number;
    average_inference_ms: number | null;
    online_since: Date | null;
    last_frame_at: Date | null;
  }>(
    `SELECT n.node_id, n.node_type, n.location_name, n.lat, n.lng, n.last_seen,
            h.device_uptime_seconds, COALESCE(h.reported_frame_drops, 0) AS reported_frame_drops,
            COALESCE(h.frames_received, 0) AS frames_received,
            COALESCE(h.frames_processed, 0) AS frames_processed,
            COALESCE(h.frames_skipped, 0) AS frames_skipped,
            h.average_inference_ms, h.online_since, h.last_frame_at
     FROM hardware_nodes n
     LEFT JOIN hardware_node_health h ON h.node_id = n.node_id
     WHERE n.node_id LIKE 'VisionBox-%' ORDER BY n.node_id`,
  );

  const nodes = new Map<string, {
    node_id: string;
    node_type: string;
    location_name: string;
    lat: number | null;
    lng: number | null;
    lastSeenMs: number | null;
    health: {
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
  }>();
  for (const row of result.rows) {
    nodes.set(row.node_id, {
      node_id: row.node_id,
      node_type: row.node_type,
      location_name: row.location_name,
      lat: row.lat,
      lng: row.lng,
      lastSeenMs: row.last_seen ? new Date(row.last_seen).getTime() : null,
      health: {
        deviceUptimeSeconds: row.device_uptime_seconds,
        sessionUptimeSeconds: row.online_since
          ? Math.max(0, Math.floor((Date.now() - new Date(row.online_since).getTime()) / 1000))
          : 0,
        reportedFrameDrops: row.reported_frame_drops,
        framesReceived: row.frames_received,
        framesProcessed: row.frames_processed,
        framesSkipped: row.frames_skipped,
        frameDropRate: row.frames_received
          ? row.frames_skipped / row.frames_received
          : 0,
        averageInferenceMs: row.average_inference_ms,
        lastFrameAt: row.last_frame_at ? new Date(row.last_frame_at).toISOString() : null,
      },
    });
  }
  for (const node of DEFAULT_VISIONBOX_NODES) {
    if (nodes.has(node.node_id)) continue;
    nodes.set(node.node_id, {
      ...node,
      lastSeenMs: null,
      health: {
        deviceUptimeSeconds: null,
        sessionUptimeSeconds: 0,
        reportedFrameDrops: 0,
        framesReceived: 0,
        framesProcessed: 0,
        framesSkipped: 0,
        frameDropRate: 0,
        averageInferenceMs: null,
        lastFrameAt: null,
      },
    });
  }
  for (const [nodeId, activity] of hardwareActivity) {
    if (!frameNodeIdSchema.safeParse(nodeId).success) continue;
    const existing = nodes.get(nodeId);
    nodes.set(nodeId, {
      node_id: nodeId,
      node_type: existing?.node_type ?? activity.nodeType,
      location_name: activity.locationName ?? existing?.location_name ?? nodeId,
      lat: activity.lat ?? existing?.lat ?? null,
      lng: activity.lng ?? existing?.lng ?? null,
      lastSeenMs: Math.max(existing?.lastSeenMs ?? 0, activity.lastSeen),
      health: {
        ...(existing?.health ?? {
          deviceUptimeSeconds: null,
          sessionUptimeSeconds: 0,
          reportedFrameDrops: 0,
          framesReceived: 0,
          framesProcessed: 0,
          framesSkipped: 0,
          frameDropRate: 0,
          averageInferenceMs: null,
          lastFrameAt: null,
        }),
        deviceUptimeSeconds: activity.uptimeSeconds ?? existing?.health.deviceUptimeSeconds ?? null,
        sessionUptimeSeconds: Math.max(0, Math.floor((Date.now() - activity.firstSeen) / 1000)),
        reportedFrameDrops: Math.max(activity.reportedFrameDrops, existing?.health.reportedFrameDrops ?? 0),
        framesReceived: Math.max(activity.framesReceived, existing?.health.framesReceived ?? 0),
        lastFrameAt: activity.lastFrameAt
          ? new Date(activity.lastFrameAt).toISOString()
          : existing?.health.lastFrameAt ?? null,
      },
    });
  }

  const now = Date.now();
  return [...nodes.values()]
    .map(({ lastSeenMs, ...node }) => ({
      ...node,
      online: lastSeenMs !== null && now - lastSeenMs < NODE_ONLINE_WINDOW_MS,
      lastSeen: lastSeenMs === null ? null : new Date(lastSeenMs).toISOString(),
      health: {
        ...node.health,
        sessionUptimeSeconds: lastSeenMs !== null && now - lastSeenMs < NODE_ONLINE_WINDOW_MS
          ? node.health.sessionUptimeSeconds
          : 0,
      },
    }))
    .sort((a, b) => a.node_id.localeCompare(b.node_id));
}

async function ensureDefaultVisionBoxNodes() {
  await pool.query(
    `WITH default_nodes (node_id, node_type, location_name, lat, lng) AS (
       VALUES
         ('VisionBox-01', 'fixed_box'::hardware_node_type, 'Ramses Square', 30.0626, 31.2461),
         ('VisionBox-02', 'fixed_box'::hardware_node_type, 'Garden City Camera', 30.0318, 31.2314)
     )
     INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
     SELECT defaults.node_id, defaults.node_type, defaults.location_name,
            defaults.lat, defaults.lng, 'offline'::hardware_node_status, NULL
     FROM default_nodes AS defaults
     WHERE NOT EXISTS (
       SELECT 1 FROM hardware_nodes AS existing WHERE existing.node_id = defaults.node_id
     )
     ON CONFLICT (node_id) DO NOTHING`,
  );
}

function sendLatestHardwareFrame(req: Request, res: Response, rawNodeId: unknown) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  const parsedNodeId = frameNodeIdSchema.safeParse(rawNodeId);
  if (!parsedNodeId.success) return sendError(res, 404, "Unknown hardware node.");

  const frame = hardwareFrames.get(parsedNodeId.data);
  if (!frame) return sendError(res, 404, "No camera frame has arrived yet.");

  const receivedAt = new Date(frame.receivedAt).toISOString();
  const etag = `"${parsedNodeId.data}-${frame.receivedAt}-${frame.buffer.length}"`;
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("X-Frame-Received-At", receivedAt);
  res.setHeader("X-Frame-Id", frame.frameId);
  if (frame.capturedAt) res.setHeader("X-Frame-Captured-At", frame.capturedAt);
  res.setHeader("ETag", etag);
  if (req.get("if-none-match") === etag) return res.status(304).end();

  res.setHeader("Content-Length", String(frame.buffer.length));
  res.status(200).end(frame.buffer);
}

app.get("/api/health", asyncRoute(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true, database: "connected" });
}));

app.post("/api/auth/register", authLimiter, asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "Enter a valid name, email, and password of at least 8 characters.");
  const email = parsed.data.email.toLowerCase();
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  try {
    const result = await pool.query<{
      id: number; name: string; email: string; role: AppRole;
    }>(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'guardian')
       RETURNING id, name, email, role`,
      [parsed.data.name, email, passwordHash],
    );
    const user = result.rows[0]!;
    issueSession(res, user);
    res.status(201).json({ user });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      return sendError(res, 409, "An account already exists for this email.");
    }
    throw error;
  }
}));

app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "Enter a valid email and password.");
  const result = await pool.query<{
    id: number; name: string; email: string; role: AppRole; password_hash: string;
  }>(
    "SELECT id, name, email, role, password_hash FROM users WHERE email = $1",
    [parsed.data.email.toLowerCase()],
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    return sendError(res, 401, "Email or password is incorrect.");
  }
  issueSession(res, user);
  res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role } });
}));

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(sessionCookie, {
    httpOnly: true,
    secure: process.env["NODE_ENV"] === "production",
    sameSite: "lax",
    path: "/",
  });
  res.status(204).end();
});

app.get("/api/auth/me", optionalAuth, asyncRoute(async (req, res) => {
  if (!req.auth) return res.json({ user: null });
  const result = await pool.query(
    "SELECT id, name, email, role, created_at FROM users WHERE id = $1",
    [req.auth!.id],
  );
  if (!result.rows[0]) return sendError(res, 401, "This account is no longer available.");
  res.json({ user: result.rows[0] });
}));

app.get("/api/cases", requireAuth, asyncRoute(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const guardianOnly = req.auth!.role === "guardian";
  const demoStaffOnly = publicDemoStaffEmails.has(req.auth!.email);
  const where = guardianOnly
    ? "WHERE guardian_id = $1"
    : demoStaffOnly
      ? "WHERE demo_slug IS NOT NULL"
      : "";
  const result = await pool.query(
    `SELECT id, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
            COALESCE(initial_last_seen_location, last_seen_location) AS initial_last_seen_location,
            COALESCE(initial_last_seen_lat, last_seen_lat) AS initial_last_seen_lat,
            COALESCE(initial_last_seen_lng, last_seen_lng) AS initial_last_seen_lng,
            last_seen_at, sighting_status, priority,
            description, photo_url, status, guardian_id, created_at
     FROM missing_persons
     ${where}
     ORDER BY created_at DESC`,
    guardianOnly ? [req.auth!.id] : [],
  );
  res.json({ cases: result.rows });
}));

app.get("/api/cases/:id", requireAuth, asyncRoute(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const caseId = Number(req.params["id"]);
  if (!Number.isSafeInteger(caseId) || caseId < 1) {
    return sendError(res, 400, "Check the case identifier and try again.");
  }

  const guardianOnly = req.auth!.role === "guardian";
  const demoStaffOnly = publicDemoStaffEmails.has(req.auth!.email);
  const visibility = guardianOnly
    ? "AND guardian_id = $2"
    : demoStaffOnly
      ? "AND demo_slug IS NOT NULL"
      : "";
  const result = await pool.query(
    `SELECT id, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
            COALESCE(initial_last_seen_location, last_seen_location) AS initial_last_seen_location,
            COALESCE(initial_last_seen_lat, last_seen_lat) AS initial_last_seen_lat,
            COALESCE(initial_last_seen_lng, last_seen_lng) AS initial_last_seen_lng,
            last_seen_at, sighting_status, priority,
            description, photo_url, status, guardian_id, created_at
     FROM missing_persons
     WHERE id = $1 ${visibility}`,
    guardianOnly ? [caseId, req.auth!.id] : [caseId],
  );
  if (!result.rows[0]) return sendError(res, 404, "Case not found.");
  res.json({ case: result.rows[0] });
}));

app.patch(
  "/api/cases/:id/status",
  requireAuth,
  allowRoles("guardian"),
  asyncRoute(async (req, res) => {
    const caseId = Number(req.params["id"]);
    if (!Number.isSafeInteger(caseId) || caseId < 1) {
      return sendError(res, 400, "Check the case identifier and try again.");
    }
    const parsed = foundCaseSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(res, 400, "Guardians can only report an active case as found.");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE missing_persons
         SET status = $1
         WHERE id = $2 AND guardian_id = $3 AND status = 'active'
         RETURNING id, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
                    COALESCE(initial_last_seen_location, last_seen_location) AS initial_last_seen_location,
                    COALESCE(initial_last_seen_lat, last_seen_lat) AS initial_last_seen_lat,
                    COALESCE(initial_last_seen_lng, last_seen_lng) AS initial_last_seen_lng,
                    last_seen_at, sighting_status, priority,
                    description, photo_url, status, guardian_id, created_at`,
        [parsed.data.status, caseId, req.auth!.id],
      );
      if (result.rows[0]) {
        await client.query("DELETE FROM case_face_embeddings WHERE missing_person_id = $1", [caseId]);
        await client.query(
          `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details)
           VALUES ($1, 'case.reported_found', 'missing_person', $2, $3::jsonb)`,
          [
            req.auth!.id,
            String(result.rows[0].id),
            JSON.stringify({
              case_code: result.rows[0].case_code,
              person_name: result.rows[0].name,
            }),
          ],
        );
        await client.query("COMMIT");
        cachedActiveFaceReferencePresence = false;
        cachedActiveFaceReferencePresenceAt = 0;
        return res.json({ case: result.rows[0] });
      }
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const ownedCase = await pool.query<{ status: string }>(
      "SELECT status FROM missing_persons WHERE id = $1 AND guardian_id = $2",
      [caseId, req.auth!.id],
    );
    if (!ownedCase.rows[0]) return sendError(res, 404, "Case not found.");
    return sendError(res, 409, "This case is no longer active.");
  }),
);

app.get(
  "/api/case-notifications",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (_req, res) => {
    const result = await pool.query(
      `SELECT a.id,
              CASE WHEN a.entity_id ~ '^[0-9]+$' THEN a.entity_id::integer END AS missing_person_id,
              a.details->>'case_code' AS case_code,
              a.details->>'person_name' AS person_name,
              a.created_at
       FROM audit_logs a
       WHERE a.action = 'case.reported_found'
         AND a.entity_type = 'missing_person'
         AND a.entity_id ~ '^[0-9]+$'
       ORDER BY a.created_at DESC
       LIMIT 30`,
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ notifications: result.rows });
  }),
);

app.patch(
  "/api/cases/:id/reopen",
  requireAuth,
  allowRoles("guardian"),
  asyncRoute(async (req, res) => {
    const caseId = Number(req.params["id"]);
    if (!Number.isSafeInteger(caseId) || caseId < 1) {
      return sendError(res, 400, "Check the case identifier and try again.");
    }
    const parsed = reopenCaseSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(res, 400, "Reopening a case only accepts status 'active'.");
    }

    const result = await pool.query(
      `UPDATE missing_persons
       SET status = 'active'
       WHERE id = $1 AND guardian_id = $2 AND status = 'found'
       RETURNING id, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
                 COALESCE(initial_last_seen_location, last_seen_location) AS initial_last_seen_location,
                 COALESCE(initial_last_seen_lat, last_seen_lat) AS initial_last_seen_lat,
                 COALESCE(initial_last_seen_lng, last_seen_lng) AS initial_last_seen_lng,
                 last_seen_at, sighting_status, priority,
                 description, photo_url, status, guardian_id, created_at`,
      [caseId, req.auth!.id],
    );
    if (result.rows[0]) {
      cachedActiveFaceReferencePresenceAt = 0;
      return res.json({ case: result.rows[0] });
    }

    const ownedCase = await pool.query<{ status: string }>(
      "SELECT status FROM missing_persons WHERE id = $1 AND guardian_id = $2",
      [caseId, req.auth!.id],
    );
    if (!ownedCase.rows[0]) return sendError(res, 404, "Case not found.");
    return sendError(res, 409, "Only a case marked as found can be reopened.");
  }),
);

app.post(
  "/api/cases",
  requireAuth,
  allowRoles("admin", "operator", "guardian"),
  asyncRoute(async (req, res) => {
    const parsed = caseSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "Check the case details and try again.");
    const caseCode = `VT-${Date.now().toString().slice(-8)}`;
    const result = await pool.query(
      `INSERT INTO missing_persons
        (demo_slug, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
         initial_last_seen_location, initial_last_seen_lat, initial_last_seen_lng,
         description, photo_url, guardian_id, priority)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
                 initial_last_seen_location, initial_last_seen_lat, initial_last_seen_lng,
                 last_seen_at, sighting_status, priority,
                 description, photo_url, status, guardian_id, created_at`,
      [
        publicDemoStaffEmails.has(req.auth!.email) ? `manual-${caseCode.toLowerCase()}` : null,
        caseCode,
        parsed.data.name,
        parsed.data.age,
        parsed.data.last_seen_location,
        parsed.data.last_seen_lat ?? null,
        parsed.data.last_seen_lng ?? null,
        parsed.data.description,
        parsed.data.photo_url || null,
        req.auth!.role === "guardian" ? req.auth!.id : null,
        parsed.data.priority,
      ],
    );
    res.status(201).json({ case: result.rows[0] });
  }),
);

app.post(
  "/api/cases/:id/face-enrollment",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  faceEnrollmentLimiter,
  express.raw({ type: "application/octet-stream", limit: "5mb" }),
  asyncRoute(async (req, res) => {
    const caseId = Number(req.params["id"]);
    if (!Number.isSafeInteger(caseId) || caseId < 1) {
      return sendError(res, 400, "Check the case identifier and try again.");
    }
    if (!Buffer.isBuffer(req.body)) {
      return sendError(res, 415, "Send the selected face photos as an application/octet-stream request.");
    }
    let body: unknown;
    try {
      body = JSON.parse(req.body.toString("utf8")) as unknown;
    } catch {
      return sendError(res, 400, "The face enrollment request is not valid JSON.");
    }
    const parsed = faceEnrollmentSchema.safeParse(body);
    if (!parsed.success) {
      return sendError(res, 400, "Confirm consent and upload one to five JPEG, PNG, or WebP photos (each up to 650 KB).");
    }

    const caseRow = await pool.query<{ id: number; status: "active" | "found" }>(
      "SELECT id, status FROM missing_persons WHERE id = $1",
      [caseId],
    );
    if (!caseRow.rows[0]) return sendError(res, 404, "Case not found.");
    if (caseRow.rows[0].status !== "active") {
      return sendError(res, 409, "Face enrollment is available only while the case is active.");
    }

    const embeddings: number[][] = [];
    for (const [index, image] of parsed.data.images.entries()) {
      const bytes = Buffer.from(image.image_base64, "base64");
      if (bytes.length > 650 * 1024 || bytes.length < 8_000) {
        return sendError(res, 413, `Photo ${index + 1} must be between 8 KB and 650 KB after compression.`);
      }
      const validMimeSignature = image.mime_type === "image/jpeg"
        ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : image.mime_type === "image/png"
          ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
      if (!validMimeSignature) {
        return sendError(res, 415, `Photo ${index + 1} does not match its declared image type.`);
      }
      try {
        embeddings.push(await enrollFaceReference(bytes));
      } catch (error) {
        const reason = error instanceof Error ? error.message : "The image could not be processed.";
        return sendError(res, 422, `Photo ${index + 1}: ${reason}`);
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const activeCase = await client.query<{ id: number }>(
        "SELECT id FROM missing_persons WHERE id = $1 AND status = 'active' FOR UPDATE",
        [caseId],
      );
      if (!activeCase.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 409, "The case was closed while the photos were being processed.");
      }
      await client.query("DELETE FROM case_face_embeddings WHERE missing_person_id = $1", [caseId]);
      for (const embedding of embeddings) {
        await client.query(
          `INSERT INTO case_face_embeddings (missing_person_id, encrypted_embedding, model_version, created_by)
           VALUES ($1, $2, 'opencv-zoo-sface-2021dec', $3)`,
          [caseId, encryptFaceEmbedding(embedding), req.auth!.id],
        );
      }
      await client.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'face_reference.enrolled', 'missing_person', $2, $3::jsonb)`,
        [
          req.auth!.id,
          String(caseId),
          JSON.stringify({ image_count: embeddings.length, consent_attested: true, model: "opencv-zoo-sface-2021dec" }),
        ],
      );
      await client.query("COMMIT");
      cachedActiveFaceReferencePresence = true;
      cachedActiveFaceReferencePresenceAt = Date.now();
      res.status(201).json({
        enrolledCount: embeddings.length,
        message: "Reference embeddings saved encrypted; uploaded photos were not retained.",
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }),
);

app.get(
  "/api/face-recognition/status",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (_req, res) => {
    const [similarityThreshold, enrolledCases] = await Promise.all([
      getFaceSimilarityThreshold(),
      pool.query<{ missing_person_id: number; reference_count: number }>(
        `SELECT e.missing_person_id, COUNT(*)::int AS reference_count
         FROM case_face_embeddings e
         JOIN missing_persons p ON p.id = e.missing_person_id
         WHERE p.status = 'active'
         GROUP BY e.missing_person_id`,
      ),
    ]);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ...getFaceModelStatus(),
      similarityThreshold,
      enrolledCases: enrolledCases.rows,
      alertPolicy: "Potential matches stay pending until an authorized person reviews them.",
    });
  }),
);

app.patch(
  "/api/face-recognition/settings",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsed = faceSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(res, 400, "Similarity threshold must be between 0.40 and 0.85.");
    }
    const result = await pool.query(
      `INSERT INTO face_recognition_settings (setting_key, similarity_threshold, updated_by, updated_at)
       VALUES ('global', $1, $2, NOW())
       ON CONFLICT (setting_key) DO UPDATE SET
         similarity_threshold = EXCLUDED.similarity_threshold,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING similarity_threshold`,
      [parsed.data.similarity_threshold, req.auth!.id],
    );
    cachedFaceSimilarityThreshold = Number(result.rows[0]?.similarity_threshold ?? DEFAULT_FACE_SIMILARITY_THRESHOLD);
    cachedFaceThresholdAt = Date.now();
    await pool.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'face_recognition.threshold.updated', 'face_recognition_settings', 'global', $2::jsonb)`,
      [req.auth!.id, JSON.stringify({ similarity_threshold: cachedFaceSimilarityThreshold })],
    );
    res.json({ similarityThreshold: cachedFaceSimilarityThreshold });
  }),
);

app.get("/api/nodes", requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, node_id, node_type, location_name, lat, lng, status, last_seen
     FROM hardware_nodes ORDER BY node_id`,
  );
  const nodes = req.auth!.role === "guardian" || publicDemoStaffEmails.has(req.auth!.email)
    ? result.rows.map((node) => ({ ...node, lat: null, lng: null }))
    : result.rows;
  res.json({ nodes });
}));

app.get("/api/hardware/nodes", requireAuth, asyncRoute(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const nodes = await listVisionBoxNodes();
  const redactLiveTelemetry = req.auth!.role === "guardian"
    || publicDemoStaffEmails.has(req.auth!.email);
  const nodesWithTelemetry = nodes.map((node) => ({
    ...node,
    telemetry: {
      ...getYoloTelemetry(node.node_id),
      health: node.health,
      activeZones: redactLiveTelemetry ? [] : hardwareZonesByNode.get(node.node_id) ?? [],
      ...(redactLiveTelemetry ? { detections: [], tracks: [], activeTrackCount: 0, objectCounts: {} } : {}),
    },
  }));
  res.json({
    nodes: redactLiveTelemetry
      ? nodesWithTelemetry.map((node) => ({ ...node, lat: null, lng: null }))
      : nodesWithTelemetry,
  });
}));

app.get("/api/demo/hardware-nodes", asyncRoute(async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const nodes = await listVisionBoxNodes();
  res.json({
    nodes: nodes.map(({ node_id, location_name, online, lastSeen }) => ({
      node_id,
      location_name,
      online,
      lastSeen,
    })),
  });
}));

async function listDetectionsForUser(req: Request) {
  const guardianOnly = req.auth!.role === "guardian";
  const demoStaffOnly = publicDemoStaffEmails.has(req.auth!.email);
  const where = guardianOnly
    ? "WHERE p.guardian_id = $1 AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')"
    : demoStaffOnly
      ? "WHERE (d.demo_key IS NOT NULL OR p.demo_slug IS NOT NULL) AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')"
      : "";
  const result = await pool.query(
    `SELECT d.id, d.node_id, d.missing_person_id, d.detection_source, d.track_id,
            d.source_face_id, d.bounding_box,
            d.zone_id, d.alert_reason, d.face_similarity,
            z.name AS zone_name, d.confidence_score, d.lat, d.lng,
            d.snapshot_url, d.verification_status, d.detected_at,
            p.case_code, p.name AS person_name, p.age AS person_age,
            p.photo_url AS person_photo_url, p.description AS person_description,
            p.last_seen_location AS person_last_seen_location,
            p.last_seen_lat AS person_last_seen_lat, p.last_seen_lng AS person_last_seen_lng,
            COALESCE(p.initial_last_seen_location, p.last_seen_location) AS person_initial_last_seen_location,
            COALESCE(p.initial_last_seen_lat, p.last_seen_lat) AS person_initial_last_seen_lat,
            COALESCE(p.initial_last_seen_lng, p.last_seen_lng) AS person_initial_last_seen_lng,
            p.last_seen_at AS person_last_seen_at, p.sighting_status AS person_sighting_status,
            n.location_name, review.action AS review_action,
            review.reviewed_at, reviewer.name AS reviewed_by
     FROM detections d
     JOIN hardware_nodes n ON n.node_id = d.node_id
     LEFT JOIN missing_persons p ON p.id = d.missing_person_id
     LEFT JOIN hardware_camera_zones z ON z.id = d.zone_id
     LEFT JOIN LATERAL (
       SELECT a.action, a.actor_user_id, a.created_at AS reviewed_at
       FROM audit_logs a
       WHERE a.entity_type = 'detection' AND a.entity_id = d.id::text
         AND a.action IN ('detection.confirmed', 'detection.dismissed')
       ORDER BY a.created_at DESC
       LIMIT 1
     ) review ON TRUE
     LEFT JOIN users reviewer ON reviewer.id = review.actor_user_id
     ${where}
     ORDER BY d.detected_at DESC
     LIMIT 100`,
    guardianOnly ? [req.auth!.id] : [],
  );
  return result.rows;
}

app.get("/api/detections", requireAuth, asyncRoute(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ detections: await listDetectionsForUser(req) });
}));

app.get("/api/hardware/detections", requireAuth, asyncRoute(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ detections: await listDetectionsForUser(req) });
}));

app.get(
  "/api/hardware/face-bindings",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const nodeId = typeof req.query["node_id"] === "string" ? req.query["node_id"] : undefined;
    if (nodeId && !frameNodeIdSchema.safeParse(nodeId).success) {
      return sendError(res, 400, "The hardware node ID is invalid.");
    }
    const result = await pool.query(
      `SELECT b.id, b.node_id, b.face_id, b.missing_person_id, b.created_at, b.updated_at,
              p.case_code, p.name AS person_name, p.status AS case_status
       FROM hardware_face_bindings b
       JOIN missing_persons p ON p.id = b.missing_person_id
       ${nodeId ? "WHERE b.node_id = $1" : ""}
       ORDER BY b.node_id, b.face_id`,
      nodeId ? [nodeId] : [],
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ bindings: result.rows });
  }),
);

app.post(
  "/api/hardware/face-bindings",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsed = faceBindingSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "Choose a node, face ID, and active case.");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const [node, caseResult] = await Promise.all([
        client.query("SELECT 1 FROM hardware_nodes WHERE node_id = $1", [parsed.data.node_id]),
        client.query<{ id: number }>(
          "SELECT id FROM missing_persons WHERE id = $1 AND status = 'active'",
          [parsed.data.missing_person_id],
        ),
      ]);
      if (!node.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "That VisionBox node is not registered.");
      }
      if (!caseResult.rows[0]) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Choose an active missing-person case.");
      }
      const result = await client.query(
        `INSERT INTO hardware_face_bindings
           (node_id, face_id, missing_person_id, created_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (node_id, face_id) DO UPDATE
           SET missing_person_id = EXCLUDED.missing_person_id,
               created_by = EXCLUDED.created_by,
               updated_at = NOW()
         RETURNING id, node_id, face_id, missing_person_id, created_at, updated_at`,
        [parsed.data.node_id, parsed.data.face_id, parsed.data.missing_person_id, req.auth!.id],
      );
      await client.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, node_id, details)
         VALUES ($1, 'face_id.bound', 'face_binding', $2, $3, $4::jsonb)`,
        [
          req.auth!.id,
          String(result.rows[0]!.id),
          parsed.data.node_id,
          JSON.stringify({
            face_id: parsed.data.face_id,
            missing_person_id: parsed.data.missing_person_id,
          }),
        ],
      );
      await client.query("COMMIT");
      res.status(201).json({ binding: result.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }),
);

app.delete(
  "/api/hardware/face-bindings/:id",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const id = Number(req.params["id"]);
    if (!Number.isSafeInteger(id) || id < 1) return sendError(res, 400, "The face binding ID is invalid.");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{ id: number; node_id: string; face_id: string; missing_person_id: number }>(
        `DELETE FROM hardware_face_bindings
         WHERE id = $1
         RETURNING id, node_id, face_id, missing_person_id`,
        [id],
      );
      const binding = result.rows[0];
      if (!binding) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "That face binding does not exist.");
      }
      await client.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, node_id, details)
         VALUES ($1, 'face_id.unbound', 'face_binding', $2, $3, $4::jsonb)`,
        [
          req.auth!.id,
          String(binding.id),
          binding.node_id,
          JSON.stringify({ face_id: binding.face_id, missing_person_id: binding.missing_person_id }),
        ],
      );
      await client.query("COMMIT");
      res.json({ deleted: true });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }),
);

app.get(
  "/api/audit-logs",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const result = await pool.query(
      `SELECT a.id, a.action, a.entity_type, a.entity_id, a.node_id, a.details, a.created_at,
              u.name AS actor_name, u.email AS actor_email
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       ORDER BY a.created_at DESC
       LIMIT 200`,
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ logs: result.rows });
  }),
);

app.get(
  "/api/hardware/zones/:nodeId",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsedNodeId = frameNodeIdSchema.safeParse(req.params["nodeId"]);
    if (!parsedNodeId.success) return sendError(res, 400, "The hardware node ID is invalid.");
    const result = await pool.query(
      `SELECT id, node_id, name, zone_type, polygon, loiter_threshold_seconds, enabled
       FROM hardware_camera_zones WHERE node_id = $1 ORDER BY id`,
      [parsedNodeId.data],
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ zones: result.rows });
  }),
);

app.post(
  "/api/hardware/zones/:nodeId",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsedNodeId = frameNodeIdSchema.safeParse(req.params["nodeId"]);
    const parsed = cameraZoneSchema.safeParse(req.body);
    if (!parsedNodeId.success || !parsed.success) return sendError(res, 400, "Check the camera zone details.");
    const node = await pool.query("SELECT 1 FROM hardware_nodes WHERE node_id = $1", [parsedNodeId.data]);
    if (!node.rowCount) return sendError(res, 404, "That hardware node is not registered.");
    const result = await pool.query(
      `INSERT INTO hardware_camera_zones
         (node_id, name, zone_type, polygon, loiter_threshold_seconds, enabled)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING id, node_id, name, zone_type, polygon, loiter_threshold_seconds, enabled`,
      [
        parsedNodeId.data,
        parsed.data.name,
        parsed.data.zone_type,
        JSON.stringify(parsed.data.polygon),
        parsed.data.loiter_threshold_seconds,
        parsed.data.enabled,
      ],
    );
    await refreshHardwareZones(parsedNodeId.data);
    res.status(201).json({ zone: result.rows[0] });
  }),
);

app.patch(
  "/api/hardware/zones/:nodeId/:zoneId",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsedNodeId = frameNodeIdSchema.safeParse(req.params["nodeId"]);
    const zoneId = Number(req.params["zoneId"]);
    const patch = cameraZonePatchSchema.safeParse(req.body);
    if (!parsedNodeId.success || !Number.isSafeInteger(zoneId) || zoneId < 1 || !patch.success) {
      return sendError(res, 400, "Check the camera zone update.");
    }
    const current = await pool.query<{
      name: string;
      zone_type: "restricted" | "tripwire" | "loiter";
      polygon: { x: number; y: number }[];
      loiter_threshold_seconds: number;
      enabled: boolean;
    }>(
      `SELECT name, zone_type, polygon, loiter_threshold_seconds, enabled
       FROM hardware_camera_zones WHERE id = $1 AND node_id = $2`,
      [zoneId, parsedNodeId.data],
    );
    if (!current.rows[0]) return sendError(res, 404, "That camera zone does not exist.");
    const merged = cameraZoneSchema.safeParse({ ...current.rows[0], ...patch.data });
    if (!merged.success) return sendError(res, 400, "The updated camera zone is invalid.");
    const zone = merged.data;
    const result = await pool.query(
      `UPDATE hardware_camera_zones
       SET name = $3, zone_type = $4, polygon = $5::jsonb,
           loiter_threshold_seconds = $6, enabled = $7, updated_at = NOW()
       WHERE id = $1 AND node_id = $2
       RETURNING id, node_id, name, zone_type, polygon, loiter_threshold_seconds, enabled`,
      [
        zoneId,
        parsedNodeId.data,
        zone.name,
        zone.zone_type,
        JSON.stringify(zone.polygon),
        zone.loiter_threshold_seconds,
        zone.enabled,
      ],
    );
    await refreshHardwareZones(parsedNodeId.data);
    res.json({ zone: result.rows[0] });
  }),
);

app.delete(
  "/api/hardware/zones/:nodeId/:zoneId",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
    const parsedNodeId = frameNodeIdSchema.safeParse(req.params["nodeId"]);
    const zoneId = Number(req.params["zoneId"]);
    if (!parsedNodeId.success || !Number.isSafeInteger(zoneId) || zoneId < 1) {
      return sendError(res, 400, "The camera zone ID is invalid.");
    }
    const result = await pool.query(
      "DELETE FROM hardware_camera_zones WHERE id = $1 AND node_id = $2 RETURNING id",
      [zoneId, parsedNodeId.data],
    );
    if (!result.rowCount) return sendError(res, 404, "That camera zone does not exist.");
    await refreshHardwareZones(parsedNodeId.data);
    res.json({ deleted: true });
  }),
);

app.get(
  "/api/hardware/overlay/:nodeId",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoHardwareAccess,
  asyncRoute(async (req, res) => {
  const parsedNodeId = frameNodeIdSchema.safeParse(req.params["nodeId"]);
  if (!parsedNodeId.success) return sendError(res, 400, "The hardware node ID is invalid.");
  const parsedQuery = overlayQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) return sendError(res, 400, "Overlay thresholds are outside the supported range.");
  res.setHeader("Cache-Control", "no-store");
  res.json({
    node_id: parsedNodeId.data,
    telemetry: {
      ...getYoloTelemetry(
        parsedNodeId.data,
        parsedQuery.data.confidence,
        parsedQuery.data.iou,
        parsedQuery.data.classFilter as YoloClassFilter,
      ),
      activeZones: hardwareZonesByNode.get(parsedNodeId.data) ?? [],
    },
  });
  }),
);

app.get("/api/dashboard/metrics", requireAuth, asyncRoute(async (req, res) => {
  const guardianOnly = req.auth!.role === "guardian";
  const demoStaffOnly = publicDemoStaffEmails.has(req.auth!.email);
  const params = guardianOnly ? [req.auth!.id] : [];
  const caseWhere = guardianOnly
    ? "WHERE guardian_id = $1"
    : demoStaffOnly
      ? "WHERE demo_slug IS NOT NULL"
      : "";
  const detectionWhere = guardianOnly
    ? "WHERE p.guardian_id = $1 AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')"
    : demoStaffOnly
      ? "WHERE (d.demo_key IS NOT NULL OR p.demo_slug IS NOT NULL) AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')"
      : "";
  const [caseResult, detectionResult, nodes] = await Promise.all([
    pool.query<{ active_cases: number; active_case_regions: string[] }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active_cases,
              COALESCE(
                ARRAY_AGG(DISTINCT last_seen_location::text) FILTER (WHERE status = 'active'),
                ARRAY[]::text[]
              ) AS active_case_regions
       FROM missing_persons ${caseWhere}`,
      params,
    ),
    pool.query<{
      pending_reviews: number;
      confirmed_detections: number;
      average_match_confidence: number | null;
      recent_detection_regions: string[];
    }>(
       `SELECT COUNT(*) FILTER (WHERE d.verification_status = 'pending_review')::int AS pending_reviews,
               COUNT(*) FILTER (WHERE d.verification_status = 'confirmed')::int AS confirmed_detections,
              AVG(d.confidence_score)::float8 AS average_match_confidence,
              COALESCE(
                ARRAY_AGG(DISTINCT COALESCE(
                  NULLIF(n.location_name, ''),
                  ROUND(d.lat::numeric, 2)::text || ',' || ROUND(d.lng::numeric, 2)::text
                )) FILTER (WHERE d.detected_at >= NOW() - INTERVAL '24 hours'),
                ARRAY[]::text[]
              ) AS recent_detection_regions
       FROM detections d
       LEFT JOIN missing_persons p ON p.id = d.missing_person_id
       LEFT JOIN hardware_nodes n ON n.node_id = d.node_id
       ${detectionWhere}`,
      params,
    ),
    listVisionBoxNodes(),
  ]);
  const caseMetrics = caseResult.rows[0];
  const detectionMetrics = detectionResult.rows[0];
  const inferenceSamples = nodes
    .filter((node) => node.online && node.health.averageInferenceMs !== null)
    .map((node) => node.health.averageInferenceMs!);
  const averageAiLatency = inferenceSamples.length
    ? inferenceSamples.reduce((sum, latency) => sum + latency, 0) / inferenceSamples.length
    : null;
  // Guardian case/detection regions are private; device inventory counts remain system-wide.
  const activeRegions = new Set([
    ...(caseMetrics?.active_case_regions ?? []),
    ...(detectionMetrics?.recent_detection_regions ?? []),
    ...(guardianOnly ? [] : nodes.filter((node) => node.online).map((node) => node.location_name)),
  ].map((region) => region.trim().toLocaleLowerCase()).filter(Boolean));
  res.setHeader("Cache-Control", "no-store");
  res.json({
    metrics: {
      active_cases: caseMetrics?.active_cases ?? 0,
      online_visionbox_nodes: nodes.filter((node) => node.online).length,
      total_visionbox_nodes: nodes.length,
      pending_reviews: detectionMetrics?.pending_reviews ?? 0,
      confirmed_detections: detectionMetrics?.confirmed_detections ?? 0,
      average_ai_latency_ms: averageAiLatency === null ? null : Number(averageAiLatency.toFixed(1)),
      average_match_confidence: detectionMetrics?.average_match_confidence ?? null,
      active_regions: activeRegions.size,
      updated_at: new Date().toISOString(),
    },
  });
}));

app.get("/api/demo/visionbox-alert", asyncRoute(async (_req, res) => {
  const result = await pool.query<{
    confidence_score: number;
    verification_status: "pending_review" | "confirmed" | "dismissed";
    detected_at: string;
  }>(
    `SELECT d.confidence_score, d.verification_status, d.detected_at
     FROM detections d
     LEFT JOIN missing_persons p ON p.id = d.missing_person_id
     WHERE d.node_id = $1
       AND (d.demo_key IS NOT NULL OR p.demo_slug IS NOT NULL)
       AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')
       AND d.detected_at >= NOW() - INTERVAL '24 hours'
     ORDER BY d.detected_at DESC
     LIMIT 1`,
    ["VisionBox-01"],
  );
  res.setHeader("Cache-Control", "no-store");
  res.json({ alert: result.rows[0] ?? null });
}));

app.get("/api/demo/hardware-alerts", asyncRoute(async (_req, res) => {
  const result = await pool.query<{
    node_id: string;
    lat: number;
    lng: number;
    confidence_score: number;
    verification_status: "pending_review" | "confirmed" | "dismissed";
    detected_at: string;
  }>(
    `SELECT d.node_id, d.lat, d.lng, d.confidence_score, d.verification_status, d.detected_at
     FROM detections d
     LEFT JOIN missing_persons p ON p.id = d.missing_person_id
     WHERE d.node_id LIKE 'VisionBox-%'
       AND (d.demo_key IS NOT NULL OR p.demo_slug IS NOT NULL)
       AND d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')
       AND d.detected_at >= NOW() - INTERVAL '24 hours'
     ORDER BY d.detected_at DESC
     LIMIT 30`,
  );
  res.setHeader("Cache-Control", "no-store");
  res.json({ alerts: result.rows });
}));

app.post(
  "/api/detections/:id/review",
  requireAuth,
  allowRoles("admin", "operator"),
  asyncRoute(async (req, res) => {
    const parsed = z.object({
      decision: z.enum(["confirmed", "dismissed"]),
      missing_person_id: z.coerce.number().int().positive().optional(),
    }).strict().safeParse(req.body);
    const id = Number(req.params["id"]);
    if (!Number.isSafeInteger(id) || id < 1 || !parsed.success) {
      return sendError(res, 400, "Choose Confirm or Dismiss for a valid alert.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{
        id: number;
        node_id: string;
        missing_person_id: number | null;
        detection_source: string;
        face_similarity: number | null;
        lat: number;
        lng: number;
        detected_at: Date;
        verification_status: "pending_review" | "confirmed" | "dismissed";
        location_name: string;
      }>(
        `SELECT d.id, d.node_id, d.missing_person_id, d.detection_source, d.face_similarity,
                d.lat, d.lng, d.detected_at, d.verification_status, n.location_name
         FROM detections d
         JOIN hardware_nodes n ON d.node_id = n.node_id
         WHERE d.id = $1
           AND ($2::boolean = false OR (
             d.detection_source NOT IN ('yolo_person', 'zone_alert', 'face_match')
             AND (d.demo_key IS NOT NULL OR EXISTS (
               SELECT 1 FROM missing_persons p
               WHERE p.id = d.missing_person_id AND p.demo_slug IS NOT NULL
             ))
           ))
         FOR UPDATE OF d`,
        [id, publicDemoStaffEmails.has(req.auth!.email)],
      );
      const detection = selected.rows[0];
      if (!detection) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "That alert is no longer awaiting review.");
      }
      if (detection.verification_status !== "pending_review") {
        await client.query("ROLLBACK");
        return sendError(res, 404, "That alert is no longer awaiting review.");
      }

      if (parsed.data.decision === "dismissed" && parsed.data.missing_person_id !== undefined) {
        await client.query("ROLLBACK");
        return sendError(res, 400, "Do not link a case when dismissing an alert.");
      }
      if (
        detection.detection_source === "face_match"
        && parsed.data.missing_person_id !== undefined
        && parsed.data.missing_person_id !== detection.missing_person_id
      ) {
        await client.query("ROLLBACK");
        return sendError(res, 400, "A face similarity candidate can only be reviewed against its matched case.");
      }
      if (
        parsed.data.missing_person_id !== undefined
        && detection.detection_source !== "yolo_person"
        && parsed.data.missing_person_id !== detection.missing_person_id
      ) {
        await client.query("ROLLBACK");
        return sendError(res, 400, "Only an unlinked YOLO person candidate can be linked to a case during review.");
      }

      const caseIdForConfirmation = parsed.data.decision === "confirmed"
        ? parsed.data.missing_person_id ?? detection.missing_person_id
        : detection.missing_person_id;
      if (parsed.data.decision === "confirmed" && detection.detection_source === "yolo_person" && !caseIdForConfirmation) {
        await client.query("ROLLBACK");
        return sendError(res, 400, "Select the missing-person case to link before confirming this person detection.");
      }
      if (parsed.data.decision === "confirmed" && caseIdForConfirmation !== null) {
        const activeCase = await client.query<{ id: number }>(
          "SELECT id FROM missing_persons WHERE id = $1 AND status = 'active' FOR UPDATE",
          [caseIdForConfirmation],
        );
        if (!activeCase.rowCount) {
          await client.query("ROLLBACK");
          return sendError(res, 409, "Only an active missing-person case can be linked to a confirmed sighting.");
        }
      }

      const updatedDetection = await client.query(
        `UPDATE detections
         SET verification_status = $1,
             missing_person_id = CASE WHEN $2::integer IS NULL THEN missing_person_id ELSE $2 END
         WHERE id = $3 AND verification_status = 'pending_review'
         RETURNING id, node_id, missing_person_id, detection_source, face_similarity,
                   lat, lng, detected_at, verification_status`,
        [
          parsed.data.decision,
          parsed.data.decision === "confirmed" ? parsed.data.missing_person_id ?? null : null,
          id,
        ],
      );
      const reviewedDetection = updatedDetection.rows[0];
      if (!reviewedDetection) {
        await client.query("ROLLBACK");
        return sendError(res, 409, "That alert changed while you were reviewing it.");
      }

      let updatedCase: Record<string, unknown> | null = null;
      if (parsed.data.decision === "confirmed" && reviewedDetection.missing_person_id !== null) {
        const caseResult = await client.query(
          `UPDATE missing_persons
           SET initial_last_seen_location = COALESCE(initial_last_seen_location, last_seen_location),
               initial_last_seen_lat = COALESCE(initial_last_seen_lat, last_seen_lat),
               initial_last_seen_lng = COALESCE(initial_last_seen_lng, last_seen_lng),
               last_seen_location = CASE
                 WHEN last_seen_at IS NULL OR $2 >= last_seen_at THEN $3
                 ELSE last_seen_location
               END,
               last_seen_lat = CASE
                 WHEN last_seen_at IS NULL OR $2 >= last_seen_at THEN $4
                 ELSE last_seen_lat
               END,
               last_seen_lng = CASE
                 WHEN last_seen_at IS NULL OR $2 >= last_seen_at THEN $5
                 ELSE last_seen_lng
               END,
               last_seen_at = GREATEST(COALESCE(last_seen_at, $2), $2),
               sighting_status = 'sighted'
           WHERE id = $1 AND status = 'active'
           RETURNING id, case_code, name, last_seen_location, last_seen_lat, last_seen_lng,
                     initial_last_seen_location, initial_last_seen_lat, initial_last_seen_lng,
                     last_seen_at, sighting_status, priority, status`,
          [
            reviewedDetection.missing_person_id,
            detection.detected_at,
            detection.location_name,
            detection.lat,
            detection.lng,
          ],
        );
        updatedCase = caseResult.rows[0] ?? null;
      }

      await client.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, node_id, details)
         VALUES ($1, $2, 'detection', $3, $4, $5::jsonb)`,
        [
          req.auth!.id,
          `detection.${parsed.data.decision}`,
          String(detection.id),
          detection.node_id,
          JSON.stringify({
            missing_person_id: reviewedDetection.missing_person_id,
            detected_at: detection.detected_at,
            coordinates: { lat: detection.lat, lng: detection.lng },
            location_name: detection.location_name,
            ...(detection.face_similarity === null ? {} : { similarity: detection.face_similarity }),
          }),
        ],
      );
      await client.query("COMMIT");
      res.json({ detection: reviewedDetection, case: updatedCase });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }),
);

app.post("/api/hardware/heartbeat", validHardwareKey, asyncRoute(async (req, res) => {
  const parsed = heartbeatSchema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "Heartbeat needs a valid node_id and optional telemetry.");
  const node = parsed.data;
  recordHardwareActivity(node.node_id, {
    ...(node.lat !== undefined ? { lat: node.lat } : {}),
    ...(node.lng !== undefined ? { lng: node.lng } : {}),
    ...(node.location_name ? { locationName: node.location_name } : {}),
    ...(node.node_type ? { nodeType: node.node_type } : {}),
    ...(node.uptime_seconds !== undefined ? { uptimeSeconds: node.uptime_seconds } : {}),
    ...(node.frame_drop_count !== undefined ? { reportedFrameDrops: node.frame_drop_count } : {}),
  });
  let update = await pool.query(
    `UPDATE hardware_nodes
     SET status = 'online', last_seen = NOW(),
         location_name = COALESCE($2, location_name),
         lat = COALESCE($3, lat),
         lng = COALESCE($4, lng)
     WHERE node_id = $1
     RETURNING node_id, status, last_seen, location_name, lat, lng`,
    [node.node_id, node.location_name ?? null, node.lat ?? null, node.lng ?? null],
  );
  if (!update.rows[0]) {
    update = await pool.query(
      `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
       VALUES ($1, $2, $3, $4, $5, 'online', NOW())
       ON CONFLICT (node_id) DO UPDATE SET
         status = 'online', last_seen = NOW(),
         location_name = COALESCE($3, hardware_nodes.location_name),
         lat = EXCLUDED.lat, lng = EXCLUDED.lng
       RETURNING node_id, status, last_seen, location_name, lat, lng`,
      [
        node.node_id,
        node.node_type ?? "fixed_box",
        node.location_name ?? node.node_id,
        node.lat ?? null,
        node.lng ?? null,
      ],
    );
  }
  lastNodeStateWrite.set(node.node_id, Date.now());
  await persistNodeHealth(node.node_id);
  res.json({
    node: update.rows[0] ?? {
      node_id: node.node_id,
      node_type: node.node_type ?? "fixed_box",
      status: "online",
      last_seen: new Date().toISOString(),
      location_name: node.location_name ?? node.node_id,
      lat: node.lat ?? null,
      lng: node.lng ?? null,
    },
  });
}));

app.post(
  "/api/hardware/frame",
  validHardwareKey,
  express.raw({ type: "image/jpeg", limit: MAX_RAW_HARDWARE_FRAME_BYTES }),
  asyncRoute(async (req, res) => {
    let nodeId: unknown = "VisionBox-01";
    let frameId: unknown;
    let capturedAt: unknown;
    let frameBuffer: Buffer | null = null;

    if (req.is("image/jpeg")) {
      nodeId = req.get("x-node-id") ?? req.query["nodeId"] ?? "VisionBox-01";
      frameId = req.get("x-frame-id");
      capturedAt = req.get("x-captured-at");
      frameBuffer = Buffer.isBuffer(req.body) ? req.body : null;
    } else if (req.is("application/json")) {
      const parsed = jsonFrameSchema.safeParse(req.body);
      if (!parsed.success) return sendError(res, 400, "Send a JPEG frame as image/jpeg or JSON { node_id, image }.");
      nodeId = req.get("x-node-id") ?? parsed.data.node_id ?? req.query["nodeId"] ?? "VisionBox-01";
      frameId = req.get("x-frame-id") ?? parsed.data.frame_id;
      capturedAt = req.get("x-captured-at") ?? parsed.data.captured_at;
      frameBuffer = decodeJpegBase64(parsed.data.image);
    } else {
      return sendError(res, 415, "Frame uploads must use image/jpeg or application/json.");
    }

    const parsedNodeId = frameNodeIdSchema.safeParse(nodeId);
    if (!parsedNodeId.success) return sendError(res, 400, "The hardware node ID is invalid.");
    const parsedMetadata = parseFrameMetadata(frameId, capturedAt);
    if (!parsedMetadata) return sendError(res, 400, "Frame ID or captured-at timestamp is invalid.");
    const frameLimit = req.is("image/jpeg") ? MAX_RAW_HARDWARE_FRAME_BYTES : MAX_HARDWARE_FRAME_BYTES;
    if (!frameBuffer || frameBuffer.length > frameLimit || !isJpeg(frameBuffer)) {
      return sendError(res, 400, `Frame must be a valid JPEG no larger than ${Math.floor(frameLimit / 1024)} KB.`);
    }

    const acceptedFrame = ingestHardwareFrame(parsedNodeId.data, frameBuffer, parsedMetadata);
    res.status(202).json({
      ok: true,
      node_id: parsedNodeId.data,
      frame_id: acceptedFrame.frameId,
      captured_at: acceptedFrame.capturedAt,
      received_at: new Date(acceptedFrame.receivedAt).toISOString(),
      size_bytes: frameBuffer.length,
    });
  }),
);

// VisionBox feeds are intentionally public for the demo Camera Wall.
app.get("/api/hardware/latest-frame", (req, res) => {
  sendLatestHardwareFrame(req, res, req.query["nodeId"] ?? "VisionBox-01");
});

app.get("/api/hardware/frame/:nodeId", (req, res) => {
  sendLatestHardwareFrame(req, res, req.params["nodeId"]);
});

const postHardwareDetection = asyncRoute(async (req, res) => {
  const parsed = detectionSchema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "Detection payload is invalid.");
  const detection = parsed.data;
  const parsedNodeId = frameNodeIdSchema.safeParse(detection.node_id);
  if (!parsedNodeId.success) return sendError(res, 400, "The hardware node ID is invalid.");
  const defaultNode = DEFAULT_VISIONBOX_NODES.find((item) => item.node_id === parsedNodeId.data);
  const nodeResult = await pool.query<{
    node_id: string;
    location_name: string;
    lat: number | null;
    lng: number | null;
  }>(
    `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
     VALUES (
       $1, 'fixed_box', $2,
       COALESCE($3::double precision, $5::double precision),
       COALESCE($4::double precision, $6::double precision),
       'online', NOW()
     )
     ON CONFLICT (node_id) DO UPDATE
       SET status = 'online',
           last_seen = NOW(),
           lat = COALESCE($3::double precision, hardware_nodes.lat, EXCLUDED.lat),
           lng = COALESCE($4::double precision, hardware_nodes.lng, EXCLUDED.lng)
     RETURNING node_id, location_name, lat, lng`,
    [
      parsedNodeId.data,
      defaultNode?.location_name ?? parsedNodeId.data,
      detection.lat ?? null,
      detection.lng ?? null,
      defaultNode?.lat ?? null,
      defaultNode?.lng ?? null,
    ],
  );
  const node = nodeResult.rows[0]!;
  const lat = detection.lat ?? node.lat ?? defaultNode?.lat;
  const lng = detection.lng ?? node.lng ?? defaultNode?.lng;
  if (lat === undefined || lat === null || lng === undefined || lng === null) {
    return sendError(res, 400, "Send node GPS coordinates in a heartbeat or include lat and lng with the detection.");
  }
  const faceId = detection.face_id == null ? null : String(detection.face_id);
  let faceBinding: { missing_person_id: number; status: string } | undefined;
  if (faceId) {
    const bindingResult = await pool.query<{ missing_person_id: number; status: string }>(
      `SELECT b.missing_person_id, p.status
       FROM hardware_face_bindings b
       JOIN missing_persons p ON p.id = b.missing_person_id
       WHERE b.node_id = $1 AND b.face_id = $2`,
      [parsedNodeId.data, faceId],
    );
    faceBinding = bindingResult.rows[0];
  }
  if (faceBinding && faceBinding.status !== "active") {
    return sendError(res, 409, "This face ID is bound to a closed case. Rebind it to an active case.");
  }
  if (
    faceBinding
    && detection.missing_person_id != null
    && faceBinding.missing_person_id !== detection.missing_person_id
  ) {
    return sendError(res, 409, "The face ID binding and missing_person_id point to different cases.");
  }

  let missingPersonId = faceBinding?.missing_person_id ?? detection.missing_person_id ?? null;
  if (!faceBinding && missingPersonId === null && typeof detection.face_id === "number") {
    const legacyCase = await pool.query<{ id: number }>(
      "SELECT id FROM missing_persons WHERE id = $1 AND status = 'active'",
      [detection.face_id],
    );
    missingPersonId = legacyCase.rows[0]?.id ?? null;
  }
  if (missingPersonId !== null) {
    const person = await pool.query<{ id: number }>(
      "SELECT id FROM missing_persons WHERE id = $1 AND status = 'active'",
      [missingPersonId],
    );
    if (!person.rows[0]) return sendError(res, 404, "Unknown or inactive missing-person case.");
  } else {
    const highestPriorityCase = await pool.query<{ id: number }>(
      `SELECT id FROM missing_persons
       WHERE status = 'active'
       ORDER BY priority DESC,
         CASE WHEN last_seen_lat IS NULL OR last_seen_lng IS NULL THEN 1 ELSE 0 END,
         CASE WHEN last_seen_lat IS NULL OR last_seen_lng IS NULL THEN 0
           ELSE ((last_seen_lat - $1) * (last_seen_lat - $1)
             + (last_seen_lng - $2) * (last_seen_lng - $2)) END,
         created_at DESC
       LIMIT 1`,
      [lat, lng],
    );
    missingPersonId = highestPriorityCase.rows[0]?.id ?? null;
  }
  recordHardwareActivity(parsedNodeId.data, {
    lat,
    lng,
    locationName: node.location_name,
    nodeType: "fixed_box",
  });
  await persistNodeHealth(parsedNodeId.data);

  let snapshotUrl: string | null = null;
  let hardwareSnapshot: Buffer | null = null;
  if (detection.snapshot_base64) {
    const cleanBase64 = detection.snapshot_base64.replace(/^data:image\/(?:jpeg|png|webp);base64,/i, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
      return sendError(res, 400, "Snapshot must be valid base64 image data.");
    }
    hardwareSnapshot = Buffer.from(cleanBase64, "base64");
    if (hardwareSnapshot.length > MAX_HARDWARE_FRAME_BYTES) {
      return sendError(res, 413, "The hardware evidence image cannot exceed 500 KB.");
    }
  }
  if (missingPersonId !== null) {
    const latestFrame = hardwareFrames.get(parsedNodeId.data);
    const freshRelayFrame = latestFrame && Date.now() - latestFrame.receivedAt <= NODE_ONLINE_WINDOW_MS
      ? latestFrame.buffer
      : null;
    const sourceFrame = hardwareSnapshot ?? freshRelayFrame;
    if (sourceFrame) {
      try {
        const annotationLabel = faceId
          ? `DEVICE FACE ID ${faceId} · FACE REDACTED · HUMAN REVIEW`
          : "HARDWARE CANDIDATE · FACE REDACTED · HUMAN REVIEW";
        const annotated = await createHardwareEvidenceSnapshot(
          sourceFrame,
          detection.bounding_box,
          annotationLabel,
        );
        if (annotated.length <= MAX_HARDWARE_FRAME_BYTES) {
          snapshotUrl = `data:image/jpeg;base64,${annotated.toString("base64")}`;
        }
      } catch (error) {
        console.warn("Could not annotate the hardware case-candidate snapshot:", error);
      }
    }
  }
  if (detection.track_id || missingPersonId !== null) {
    const recentTrackAlert = detection.track_id
      ? await pool.query<{ id: number }>(
          `SELECT id FROM detections
           WHERE node_id = $1 AND track_id = $2
             AND detected_at >= NOW() - INTERVAL '30 seconds'
           LIMIT 1`,
          [parsedNodeId.data, detection.track_id],
        )
      : await pool.query<{ id: number }>(
          `SELECT id FROM detections
           WHERE node_id = $1 AND missing_person_id = $2 AND detection_source = 'hardware'
             AND detected_at >= NOW() - INTERVAL '30 seconds'
           LIMIT 1`,
          [parsedNodeId.data, missingPersonId],
        );
    if (recentTrackAlert.rows[0]) {
      return res.status(200).json({
        ok: true,
        node_id: parsedNodeId.data,
        missing_person_id: missingPersonId,
        face_id: faceId,
        track_id: detection.track_id,
        deduplicated: true,
        existing_detection_id: recentTrackAlert.rows[0].id,
      });
    }
  }
  const result = await pool.query(
    `WITH updated_node AS (
       UPDATE hardware_nodes SET status = 'online', last_seen = NOW(),
         lat = $10::double precision, lng = $11::double precision
       WHERE node_id = $1
       RETURNING node_id
     ), inserted_detection AS (
       INSERT INTO detections
          (node_id, missing_person_id, track_id, source_face_id, bounding_box, confidence_score, lat, lng, snapshot_url, verification_status)
        SELECT $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, 'pending_review'
       FROM updated_node
        RETURNING id, node_id, missing_person_id, track_id, source_face_id, bounding_box, confidence_score, lat, lng, snapshot_url,
                 verification_status, detected_at
     )
       SELECT d.id, d.node_id, d.missing_person_id, d.track_id, d.source_face_id, d.bounding_box, d.confidence_score, d.lat, d.lng,
            d.snapshot_url, d.verification_status, d.detected_at,
            p.case_code, p.name AS person_name, p.age AS person_age,
            p.photo_url AS person_photo_url, p.description AS person_description,
            p.last_seen_location AS person_last_seen_location,
             p.last_seen_lat AS person_last_seen_lat, p.last_seen_lng AS person_last_seen_lng,
             COALESCE(p.initial_last_seen_location, p.last_seen_location) AS person_initial_last_seen_location,
             COALESCE(p.initial_last_seen_lat, p.last_seen_lat) AS person_initial_last_seen_lat,
             COALESCE(p.initial_last_seen_lng, p.last_seen_lng) AS person_initial_last_seen_lng,
            n.location_name
     FROM inserted_detection d
     JOIN hardware_nodes n ON n.node_id = d.node_id
     LEFT JOIN missing_persons p ON p.id = d.missing_person_id`,
    [
      parsedNodeId.data,
      missingPersonId,
      detection.track_id ?? null,
      faceId,
      JSON.stringify(detection.bounding_box ?? null),
      detection.confidence,
      lat,
      lng,
      snapshotUrl,
      lat,
      lng,
    ],
  );
  const saved = result.rows[0];
  if (!saved) return sendError(res, 500, "The detection could not be saved.");
  await pool.query(
    `INSERT INTO audit_logs (action, entity_type, entity_id, node_id, details)
     VALUES ('detection.created', 'detection', $1, $2, $3::jsonb)`,
    [
      String(saved.id),
      parsedNodeId.data,
      JSON.stringify({
        source: "hardware",
        source_face_id: faceId,
        missing_person_id: missingPersonId,
        track_id: detection.track_id ?? null,
        confidence: detection.confidence,
      }),
    ],
  );
  res.status(201).json({ detection: result.rows[0] });
});

app.post("/api/hardware/detections", validHardwareKey, postHardwareDetection);
app.post("/api/hardware/detection", validHardwareKey, postHardwareDetection);

type TrafficAnalysisRow = Omit<TrafficAnalysis, "createdAt" | "metrics" | "frames" | "signalAssignments" | "signalAssignmentHistory"> & {
  created_at: Date | string;
  metrics: TrafficAnalysis["metrics"] | string;
  frames: TrafficAnalysis["frames"] | string;
};

function mapTrafficAnalysis(row: TrafficAnalysisRow): TrafficAnalysis {
  const metrics = (typeof row.metrics === "string"
    ? JSON.parse(row.metrics)
    : row.metrics) as TrafficAnalysis["metrics"];
  return {
    id: Number(row.id),
    sourceName: row.sourceName,
    sourceMimeType: row.sourceMimeType,
    videoDurationSec: Number(row.videoDurationSec),
    samplingFps: Number(row.samplingFps),
    sampledFramesCount: Number(row.sampledFramesCount),
    processingTimeMs: Number(row.processingTimeMs),
    modelName: "YOLO11n-ONNX",
    metrics: {
      ...metrics,
      potentialSafetySignals: Array.isArray(metrics.potentialSafetySignals) ? metrics.potentialSafetySignals : [],
      safetySignalTruncatedCount: Number.isInteger(metrics.safetySignalTruncatedCount) ? metrics.safetySignalTruncatedCount : 0,
    },
    frames: typeof row.frames === "string" ? JSON.parse(row.frames) as TrafficAnalysis["frames"] : row.frames,
    signalReviews: [],
    signalAssignments: [],
    signalAssignmentHistory: [],
    createdAt: new Date(row.created_at).toISOString(),
  };
}

type TrafficSignalReviewRow = {
  id: number;
  analysis_id: number;
  signal_index: number;
  decision: "reviewed" | "dismissed";
  note: string;
  reviewer_id: number | null;
  reviewer_name: string | null;
  reviewed_at: Date | string;
};

async function getTrafficSignalReviews(analysisIds: number[]) {
  if (!analysisIds.length) return [] as Array<TrafficSignalReview & { analysisId: number }>;
  const result = await pool.query<TrafficSignalReviewRow>(
    `SELECT r.id, r.analysis_id, r.signal_index, r.decision, r.note, r.reviewer_id,
            u.name AS reviewer_name, r.reviewed_at
     FROM traffic_signal_reviews r
     LEFT JOIN users u ON u.id = r.reviewer_id
     WHERE r.analysis_id = ANY($1::integer[])
     ORDER BY r.analysis_id, r.signal_index, r.reviewed_at, r.id`,
    [analysisIds],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    analysisId: Number(row.analysis_id),
    signalIndex: Number(row.signal_index),
    decision: row.decision,
    note: row.note,
    reviewerId: row.reviewer_id === null ? null : Number(row.reviewer_id),
    reviewerName: row.reviewer_name,
    reviewedAt: new Date(row.reviewed_at).toISOString(),
  }));
}

function groupTrafficSignalReviews(reviews: Array<TrafficSignalReview & { analysisId: number }>) {
  const grouped = new Map<number, TrafficSignalReview[]>();
  for (const { analysisId, ...review } of reviews) {
    const list = grouped.get(analysisId) ?? [];
    list.push(review);
    grouped.set(analysisId, list);
  }
  return grouped;
}

type TrafficSignalAssignmentRow = {
  id: number;
  analysis_id: number;
  signal_index: number;
  assignee_id: number | null;
  assignee_name: string | null;
  assignee_role: "admin" | "operator" | null;
  assigned_by_id: number | null;
  assigned_by_name: string | null;
  assigned_at: Date | string;
};

async function getTrafficSignalAssignments(analysisIds: number[]) {
  if (!analysisIds.length) return [] as TrafficSignalAssignment[];
  const result = await pool.query<TrafficSignalAssignmentRow>(
    `SELECT DISTINCT ON (a.analysis_id, a.signal_index)
            a.id, a.analysis_id, a.signal_index, a.assignee_id,
            assignee.name AS assignee_name, assignee.role AS assignee_role,
            a.assigned_by AS assigned_by_id, assigner.name AS assigned_by_name, a.assigned_at
     FROM traffic_signal_assignments a
     LEFT JOIN users assignee ON assignee.id = a.assignee_id
     LEFT JOIN users assigner ON assigner.id = a.assigned_by
     WHERE a.analysis_id = ANY($1::integer[])
     ORDER BY a.analysis_id, a.signal_index, a.assigned_at DESC, a.id DESC`,
    [analysisIds],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    analysisId: Number(row.analysis_id),
    signalIndex: Number(row.signal_index),
    assigneeId: row.assignee_id === null ? null : Number(row.assignee_id),
    assigneeName: row.assignee_name,
    assigneeRole: row.assignee_role,
    assignedById: row.assigned_by_id === null ? null : Number(row.assigned_by_id),
    assignedByName: row.assigned_by_name,
    assignedAt: new Date(row.assigned_at).toISOString(),
  }));
}

function groupTrafficSignalAssignments(assignments: TrafficSignalAssignment[]) {
  const grouped = new Map<number, TrafficSignalAssignment[]>();
  for (const assignment of assignments) {
    const list = grouped.get(assignment.analysisId) ?? [];
    list.push(assignment);
    grouped.set(assignment.analysisId, list);
  }
  return grouped;
}

type TrafficSignalAssignmentHistoryRow = {
  id: number;
  analysis_id: number;
  signal_index: number;
  action: "assigned" | "unassigned";
  assignee_id: number | null;
  assignee_name: string | null;
  assigned_by_id: number | null;
  assigned_by_name: string;
  reason: string | null;
  assigned_at: Date | string;
};

async function getTrafficSignalAssignmentHistory(analysisIds: number[]) {
  if (!analysisIds.length) return [] as TrafficSignalAssignmentEvent[];
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(
      "SELECT id FROM traffic_analyses WHERE id = ANY($1::integer[]) ORDER BY id FOR UPDATE",
      [analysisIds],
    );
    await client.query(
      `INSERT INTO traffic_signal_assignment_history
         (analysis_id, signal_index, action, assignee_id, assignee_name, assigned_by, assigned_by_name, assigned_at)
       SELECT a.analysis_id, a.signal_index,
              CASE WHEN a.assignee_id IS NULL THEN 'unassigned' ELSE 'assigned' END,
              a.assignee_id, CASE WHEN a.assignee_id IS NULL THEN NULL ELSE COALESCE(assignee.name, 'Former staff account') END,
              a.assigned_by, COALESCE(assigner.name, 'Former staff account'), a.assigned_at
       FROM traffic_signal_assignments a
       LEFT JOIN users assignee ON assignee.id = a.assignee_id
       LEFT JOIN users assigner ON assigner.id = a.assigned_by
       WHERE a.analysis_id = ANY($1::integer[])
         AND NOT EXISTS (
           SELECT 1 FROM traffic_signal_assignment_history h
           WHERE h.analysis_id = a.analysis_id AND h.signal_index = a.signal_index
         )`,
      [analysisIds],
    );
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const result = await pool.query<TrafficSignalAssignmentHistoryRow>(
    `SELECT id, analysis_id, signal_index, action, assignee_id, assignee_name,
            assigned_by AS assigned_by_id, assigned_by_name, reason, assigned_at
     FROM traffic_signal_assignment_history
     WHERE analysis_id = ANY($1::integer[])
     ORDER BY analysis_id, signal_index, assigned_at, id`,
    [analysisIds],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    analysisId: Number(row.analysis_id),
    signalIndex: Number(row.signal_index),
    action: row.action,
    assigneeId: row.assignee_id === null ? null : Number(row.assignee_id),
    assigneeName: row.assignee_name,
    assignedById: row.assigned_by_id === null ? null : Number(row.assigned_by_id),
    assignedByName: row.assigned_by_name,
    reason: row.reason,
    assignedAt: new Date(row.assigned_at).toISOString(),
  }));
}

function isCalendarDate(value: string) {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function safeTrafficVideoName(rawName: string | undefined) {
  let decodedName = "traffic-video";
  if (rawName) {
    try {
      decodedName = decodeURIComponent(rawName);
    } catch {
      decodedName = rawName;
    }
  }
  return decodedName
    .replace(/[\u0000-\u001f/\\:*?"<>|]/g, "_")
    .trim()
    .slice(0, 180) || "traffic-video";
}

app.post(
  "/api/smart-mobility/analyze",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  trafficAnalysisLimiter,
  asyncRoute(async (req, res) => {
    const mimeType = req.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!trafficMimeTypeIsSupported(mimeType)) {
      return sendError(res, 415, "Upload a supported MP4, MOV, WebM, or AVI traffic video.");
    }
    const contentLength = Number(req.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_TRAFFIC_VIDEO_BYTES) {
      return sendError(res, 413, "Video exceeds the 50 MB upload limit.");
    }

    const controller = new AbortController();
    const abortOnClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.once("aborted", abortOnClose);
    res.once("close", abortOnClose);
    let currentStage = "receiving";
    const emit = (event: TrafficProgress | { type: "result"; analysis: TrafficAnalysis } | { type: "error"; stage: string; message: string }) => {
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.status(200);
        res.type("application/x-ndjson");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();
      }
      if (event.type === "progress") currentStage = event.stage;
      res.write(`${JSON.stringify(event)}\n`);
    };

    try {
      const analysis = await analyzeTrafficVideo({
        stream: req,
        sourceName: safeTrafficVideoName(req.get("x-video-name")),
        mimeType,
        createdBy: req.auth!.id,
        signal: controller.signal,
        onProgress: emit,
      });
      emit({ type: "result", analysis });
      res.end();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Traffic-video analysis failed.";
      if (!res.headersSent) {
        const status = message.includes("50 MB")
          ? 413
          : message.includes("Unsupported video format")
            ? 415
            : /unavailable|YOLO11n|checksum/i.test(message)
              ? 503
              : 422;
        sendError(res, status, message);
      } else {
        emit({ type: "error", stage: currentStage, message });
        res.end();
      }
    } finally {
      req.off("aborted", abortOnClose);
      res.off("close", abortOnClose);
    }
  }),
);

app.get(
  "/api/smart-mobility/reviewers",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (_req, res) => {
    const result = await pool.query<{ id: number; name: string; role: "admin" | "operator" }>(
      `SELECT id, name, role
       FROM users
       WHERE role IN ('admin', 'operator')
         AND lower(email) <> ALL($1::text[])
       ORDER BY lower(name), id`,
      [Array.from(publicDemoStaffEmails)],
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      reviewers: result.rows.map((reviewer): TrafficReviewAssignee => ({
        id: Number(reviewer.id),
        name: reviewer.name,
        role: reviewer.role,
      })),
    });
  }),
);

app.get(
  "/api/smart-mobility/analyses",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (_req, res) => {
    const result = await pool.query<{
      id: number;
      source_name: string;
      source_mime_type: string;
      video_duration_sec: number;
      sampling_fps: number;
      sampled_frames_count: number;
      processing_time_ms: number;
      model_name: string;
      metrics: TrafficAnalysis["metrics"];
      created_at: Date;
    }>(
      `SELECT id, source_name, source_mime_type, video_duration_sec, sampling_fps,
              sampled_frames_count, processing_time_ms, model_name, metrics, created_at
       FROM traffic_analyses
       ORDER BY created_at DESC
       LIMIT 25`,
    );
    const reviewRows = await getTrafficSignalReviews(result.rows.map((row) => row.id));
    const reviewsByAnalysis = groupTrafficSignalReviews(reviewRows);
    const assignmentRows = await getTrafficSignalAssignments(result.rows.map((row) => row.id));
    const assignmentsByAnalysis = groupTrafficSignalAssignments(assignmentRows);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      analyses: result.rows.map((row) => ({
        id: row.id,
        sourceName: row.source_name,
        sourceMimeType: row.source_mime_type,
        videoDurationSec: row.video_duration_sec,
        samplingFps: row.sampling_fps,
        sampledFramesCount: row.sampled_frames_count,
        processingTimeMs: row.processing_time_ms,
        modelName: row.model_name,
        metrics: row.metrics,
        signalReviews: reviewsByAnalysis.get(Number(row.id)) ?? [],
        signalAssignments: assignmentsByAnalysis.get(Number(row.id)) ?? [],
        createdAt: row.created_at.toISOString(),
      })),
    });
  }),
);

app.put(
  "/api/smart-mobility/analyses/:id/signals/:signalIndex/assignment",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const analysisId = Number(req.params["id"]);
    const signalIndex = Number(req.params["signalIndex"]);
    const parsed = trafficSignalAssignmentSchema.safeParse(req.body);
    if (!Number.isSafeInteger(analysisId) || analysisId < 1
      || !Number.isSafeInteger(signalIndex) || signalIndex < 0
      || !parsed.success
      || (parsed.data.assigneeId !== null && !Number.isSafeInteger(parsed.data.assigneeId))) {
      return sendError(res, 400, "Choose a valid analysis, signal, and private staff assignee.");
    }

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const analysisResult = await client.query<{ metrics: TrafficAnalysis["metrics"] | string }>(
        "SELECT metrics FROM traffic_analyses WHERE id = $1 FOR UPDATE",
        [analysisId],
      );
      const analysisRow = analysisResult.rows[0];
      if (!analysisRow) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 404, "Traffic analysis was not found.");
      }
      const metrics = (typeof analysisRow.metrics === "string"
        ? JSON.parse(analysisRow.metrics)
        : analysisRow.metrics) as TrafficAnalysis["metrics"];
      const signals = Array.isArray(metrics.potentialSafetySignals) ? metrics.potentialSafetySignals : [];
      if (!signals[signalIndex]) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 404, "That safety signal was not found in this analysis.");
      }

      const latestReview = await client.query<{ decision: "reviewed" | "dismissed" }>(
        `SELECT decision FROM traffic_signal_reviews
         WHERE analysis_id = $1 AND signal_index = $2
         ORDER BY reviewed_at DESC, id DESC
         LIMIT 1`,
        [analysisId, signalIndex],
      );
      if (latestReview.rows[0]) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 409, "Only signals awaiting review can be assigned.");
      }

      let assigneeName: string | null = null;
      if (parsed.data.assigneeId !== null) {
        const eligible = await client.query<{ name: string }>(
          `SELECT name FROM users
           WHERE id = $1 AND role IN ('admin', 'operator')
             AND lower(email) <> ALL($2::text[])
           LIMIT 1`,
          [parsed.data.assigneeId, Array.from(publicDemoStaffEmails)],
        );
        if (!eligible.rows[0]) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return sendError(res, 400, "Choose a private admin or operator as the assignee.");
        }
        assigneeName = eligible.rows[0].name;
      }

      const actorResult = await client.query<{ name: string }>(
        "SELECT name FROM users WHERE id = $1",
        [req.auth!.id],
      );
      const assignedByName = actorResult.rows[0]?.name ?? "Former staff account";
      const currentAssignment = await client.query<{ assignee_id: number | null }>(
        `SELECT assignee_id FROM traffic_signal_assignments
         WHERE analysis_id = $1 AND signal_index = $2
         FOR UPDATE`,
        [analysisId, signalIndex],
      );
      const previousAssigneeId = currentAssignment.rows[0]?.assignee_id ?? null;
      const assignmentChanged = currentAssignment.rows.length > 0
        ? previousAssigneeId !== parsed.data.assigneeId
        : parsed.data.assigneeId !== null;
      if (assignmentChanged) {
        const action = parsed.data.assigneeId === null ? "unassigned" : "assigned";
        await client.query(
          `INSERT INTO traffic_signal_assignment_history
             (analysis_id, signal_index, action, assignee_id, assignee_name, assigned_by, assigned_by_name, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [analysisId, signalIndex, action, parsed.data.assigneeId, assigneeName, req.auth!.id, assignedByName, parsed.data.reason || null],
        );
        await client.query(
          `INSERT INTO traffic_signal_assignments (analysis_id, signal_index, assignee_id, assigned_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (analysis_id, signal_index)
           DO UPDATE SET assignee_id = EXCLUDED.assignee_id,
                         assigned_by = EXCLUDED.assigned_by,
                         assigned_at = NOW()`,
          [analysisId, signalIndex, parsed.data.assigneeId, req.auth!.id],
        );
      }
      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const assignments = await getTrafficSignalAssignments([analysisId]);
    const assignmentHistory = await getTrafficSignalAssignmentHistory([analysisId]);
    return res.json({
      assignment: assignments.find((assignment) => assignment.signalIndex === signalIndex) ?? null,
      signalAssignments: assignments,
      signalAssignmentHistory: assignmentHistory,
      reviewDecision: "pending",
      incidentStatus: "unchanged",
    });
  }),
);

app.put(
  "/api/smart-mobility/analyses/:id/assignments",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const analysisId = Number(req.params["id"]);
    const parsed = bulkTrafficSignalAssignmentSchema.safeParse(req.body);
    if (!Number.isSafeInteger(analysisId) || analysisId < 1 || !parsed.success) {
      return sendError(res, 400, "Choose a valid analysis and private staff assignee.");
    }

    const client = await pool.connect();
    let transactionOpen = false;
    let assignedSignalIndexes: number[] = [];
    let skippedSignals: Array<{ signalIndex: number; reason: "already_reviewed" | "assignment_failed" }> = [];
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const analysisResult = await client.query<{ metrics: TrafficAnalysis["metrics"] | string }>(
        "SELECT metrics FROM traffic_analyses WHERE id = $1 FOR UPDATE",
        [analysisId],
      );
      const analysisRow = analysisResult.rows[0];
      if (!analysisRow) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 404, "Traffic analysis was not found.");
      }

      const eligible = await client.query<{ name: string }>(
        `SELECT name FROM users
         WHERE id = $1 AND role IN ('admin', 'operator')
           AND lower(email) <> ALL($2::text[])
         LIMIT 1`,
        [parsed.data.assigneeId, Array.from(publicDemoStaffEmails)],
      );
      if (!eligible.rows[0]) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 400, "Choose a private admin or operator as the assignee.");
      }
      const assigneeName = eligible.rows[0].name;
      const actorResult = await client.query<{ name: string }>(
        "SELECT name FROM users WHERE id = $1",
        [req.auth!.id],
      );
      const assignedByName = actorResult.rows[0]?.name ?? "Former staff account";

      const metrics = (typeof analysisRow.metrics === "string"
        ? JSON.parse(analysisRow.metrics)
        : analysisRow.metrics) as TrafficAnalysis["metrics"];
      const signals = Array.isArray(metrics.potentialSafetySignals) ? metrics.potentialSafetySignals : [];
      const reviewRows = await client.query<{ signal_index: number }>(
        `SELECT DISTINCT ON (signal_index) signal_index
         FROM traffic_signal_reviews
         WHERE analysis_id = $1
         ORDER BY signal_index, reviewed_at DESC, id DESC`,
        [analysisId],
      );
      const reviewedSignalIndexes = new Set(reviewRows.rows.map((row) => Number(row.signal_index)));
      const pendingSignalIndexes = signals
        .map((_, signalIndex) => signalIndex)
        .filter((signalIndex) => !reviewedSignalIndexes.has(signalIndex));
      skippedSignals = [...reviewedSignalIndexes]
        .filter((signalIndex) => signalIndex >= 0 && signalIndex < signals.length)
        .sort((a, b) => a - b)
        .map((signalIndex) => ({ signalIndex, reason: "already_reviewed" as const }));

      if (pendingSignalIndexes.length > 0) {
        const currentAssignments = await client.query<{ signal_index: number; assignee_id: number | null }>(
          `SELECT signal_index, assignee_id FROM traffic_signal_assignments
           WHERE analysis_id = $1 AND signal_index = ANY($2::integer[])
           FOR UPDATE`,
          [analysisId, pendingSignalIndexes],
        );
        const currentBySignal = new Map(currentAssignments.rows.map((row) => [
          Number(row.signal_index),
          row.assignee_id === null ? null : Number(row.assignee_id),
        ]));
        const changedSignalIndexes = pendingSignalIndexes.filter(
          (signalIndex) => currentBySignal.get(signalIndex) !== parsed.data.assigneeId,
        );
        if (changedSignalIndexes.length > 0) {
          await client.query(
            `INSERT INTO traffic_signal_assignment_history
               (analysis_id, signal_index, action, assignee_id, assignee_name, assigned_by, assigned_by_name, reason)
             SELECT $1, changed.signal_index, 'assigned', $3, $4, $5, $6, $7
             FROM unnest($2::integer[]) AS changed(signal_index)`,
            [analysisId, changedSignalIndexes, parsed.data.assigneeId, assigneeName, req.auth!.id, assignedByName, parsed.data.reason || null],
          );
        }
        const assignmentResult = changedSignalIndexes.length > 0
          ? await client.query<{ signal_index: number }>(
            `INSERT INTO traffic_signal_assignments (analysis_id, signal_index, assignee_id, assigned_by)
             SELECT $1, changed.signal_index, $3, $4
             FROM unnest($2::integer[]) AS changed(signal_index)
           ON CONFLICT (analysis_id, signal_index)
           DO UPDATE SET assignee_id = EXCLUDED.assignee_id,
                         assigned_by = EXCLUDED.assigned_by,
                         assigned_at = NOW()
             RETURNING signal_index`,
            [analysisId, changedSignalIndexes, parsed.data.assigneeId, req.auth!.id],
          )
          : { rows: [] as Array<{ signal_index: number }> };
        const returnedIndexes = new Set(assignmentResult.rows.map((row) => Number(row.signal_index)));
        const existingAssigneeIndexes = pendingSignalIndexes.filter(
          (signalIndex) => currentBySignal.get(signalIndex) === parsed.data.assigneeId,
        );
        const successfulIndexes = new Set([...existingAssigneeIndexes, ...returnedIndexes]);
        assignedSignalIndexes = pendingSignalIndexes.filter((signalIndex) => successfulIndexes.has(signalIndex));
        skippedSignals.push(...changedSignalIndexes
          .filter((signalIndex) => !returnedIndexes.has(signalIndex))
          .map((signalIndex) => ({ signalIndex, reason: "assignment_failed" as const })));
        skippedSignals.sort((a, b) => a.signalIndex - b.signalIndex);
      }

      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const signalAssignments = await getTrafficSignalAssignments([analysisId]);
    const signalAssignmentHistory = await getTrafficSignalAssignmentHistory([analysisId]);
    return res.json({
      assignedSignalIndexes,
      skippedSignals,
      signalAssignments,
      signalAssignmentHistory,
      incidentStatus: "unchanged",
    });
  }),
);

app.post(
  "/api/smart-mobility/analyses/:id/signals/:signalIndex/reviews",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const analysisId = Number(req.params["id"]);
    const signalIndex = Number(req.params["signalIndex"]);
    if (!Number.isSafeInteger(analysisId) || analysisId < 1
      || !Number.isSafeInteger(signalIndex) || signalIndex < 0) {
      return sendError(res, 400, "Choose a valid analysis and signal.");
    }
    const parsed = trafficSignalReviewSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "Choose Reviewed or Dismissed and use a note of at most 500 characters.");

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const analysisResult = await client.query<{ metrics: TrafficAnalysis["metrics"] | string }>(
        "SELECT metrics FROM traffic_analyses WHERE id = $1 FOR UPDATE",
        [analysisId],
      );
      const analysisRow = analysisResult.rows[0];
      if (!analysisRow) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 404, "Traffic analysis was not found.");
      }
      const metrics = (typeof analysisRow.metrics === "string"
        ? JSON.parse(analysisRow.metrics)
        : analysisRow.metrics) as TrafficAnalysis["metrics"];
      const signals = Array.isArray(metrics.potentialSafetySignals) ? metrics.potentialSafetySignals : [];
      if (!signals[signalIndex]) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return sendError(res, 404, "That safety signal was not found in this analysis.");
      }

      await client.query(
        `INSERT INTO traffic_signal_reviews (analysis_id, signal_index, decision, note, reviewer_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [analysisId, signalIndex, parsed.data.decision, parsed.data.note, req.auth!.id],
      );
      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const reviewRows = await getTrafficSignalReviews([analysisId]);
    const reviews = groupTrafficSignalReviews(reviewRows).get(analysisId) ?? [];
    const signalReviews = reviews.filter((review) => review.signalIndex === signalIndex);
    return res.status(201).json({
      signalReview: signalReviews.at(-1),
      signalReviews: reviews,
      incidentStatus: "unchanged",
    });
  }),
);

app.get(
  "/api/smart-mobility/signal-reviews/export",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const parsed = trafficSignalReviewExportQuerySchema.safeParse({
      from: req.query["from"],
      to: req.query["to"],
    });
    if (!parsed.success || !isCalendarDate(parsed.data.from) || !isCalendarDate(parsed.data.to)) {
      return sendError(res, 400, "Choose valid start and end dates in YYYY-MM-DD format.");
    }
    if (parsed.data.from > parsed.data.to) {
      return sendError(res, 400, "The start date must be on or before the end date.");
    }

    const result = await pool.query<{
      review_id: number;
      analysis_id: number;
      source_name: string;
      source_mime_type: string;
      signal_index: number;
      decision: "reviewed" | "dismissed";
      note: string;
      reviewer_name: string | null;
      reviewed_at: Date | string;
      metrics: TrafficAnalysis["metrics"] | string;
    }>(
      `SELECT r.id AS review_id, a.id AS analysis_id, a.source_name, a.source_mime_type,
              r.signal_index, r.decision, r.note, u.name AS reviewer_name, r.reviewed_at, a.metrics
       FROM traffic_signal_reviews r
       JOIN traffic_analyses a ON a.id = r.analysis_id
       LEFT JOIN users u ON u.id = r.reviewer_id
       WHERE r.reviewed_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
         AND r.reviewed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')
       ORDER BY r.reviewed_at, a.id, r.signal_index, r.id
       LIMIT $3`,
      [parsed.data.from, parsed.data.to, MAX_TRAFFIC_SIGNAL_REVIEW_EXPORT_ROWS + 1],
    );
    if (result.rows.length > MAX_TRAFFIC_SIGNAL_REVIEW_EXPORT_ROWS) {
      return sendError(res, 413, `This date range contains more than ${MAX_TRAFFIC_SIGNAL_REVIEW_EXPORT_ROWS} review decisions. Choose a shorter range.`);
    }

    const exportRows: TrafficSignalReviewExportRow[] = result.rows.map((row) => {
      const metrics = (typeof row.metrics === "string" ? JSON.parse(row.metrics) : row.metrics) as TrafficAnalysis["metrics"];
      const signal = Array.isArray(metrics.potentialSafetySignals)
        ? metrics.potentialSafetySignals[Number(row.signal_index)]
        : undefined;
      return {
        reviewId: Number(row.review_id),
        analysisId: Number(row.analysis_id),
        sourceName: row.source_name,
        sourceMimeType: row.source_mime_type,
        signalNumber: Number(row.signal_index) + 1,
        frameIndex: typeof signal?.frameIndex === "number" ? signal.frameIndex : null,
        timestampSec: typeof signal?.timestampSec === "number" ? signal.timestampSec : null,
        personTrackId: typeof signal?.personTrackId === "string" ? signal.personTrackId : null,
        vehicleTrackId: typeof signal?.vehicleTrackId === "string" ? signal.vehicleTrackId : null,
        vehicleClass: typeof signal?.vehicleClass === "string" ? signal.vehicleClass : null,
        decision: row.decision,
        note: row.note,
        reviewerName: row.reviewer_name,
        reviewedAt: new Date(row.reviewed_at).toISOString(),
      };
    });
    res.setHeader("Cache-Control", "no-store");
    res.type("text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="traffic-signal-reviews-${parsed.data.from}-to-${parsed.data.to}.csv"`);
    return res.send(serializeTrafficSignalReviewCsv(exportRows));
  }),
);

app.get(
  "/api/smart-mobility/assignment-history",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const parsed = trafficSignalAssignmentActivityQuerySchema.safeParse({
      from: req.query["from"],
      to: req.query["to"],
      ...(req.query["owner"] === undefined ? {} : { owner: req.query["owner"] }),
      ...(req.query["actor"] === undefined ? {} : { actor: req.query["actor"] }),
      ...(req.query["report"] === undefined ? {} : { report: req.query["report"] }),
      ...(req.query["reason"] === undefined ? {} : { reason: req.query["reason"] }),
      ...(req.query["reasonStatus"] === undefined ? {} : { reasonStatus: req.query["reasonStatus"] }),
      ...(req.query["action"] === undefined ? {} : { action: req.query["action"] }),
    });
    if (!parsed.success || !isCalendarDate(parsed.data.from) || !isCalendarDate(parsed.data.to)) {
      return sendError(res, 400, "Choose valid start and end dates in YYYY-MM-DD format.");
    }
    if (parsed.data.from > parsed.data.to) {
      return sendError(res, 400, "The start date must be on or before the end date.");
    }

    const filters = [
      "h.assigned_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')",
      "h.assigned_at < (($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')",
    ];
    const filterParams: unknown[] = [parsed.data.from, parsed.data.to];
    if (parsed.data.owner === "__unassigned__") {
      filters.push("h.assignee_name IS NULL");
    } else if (parsed.data.owner) {
      filterParams.push(parsed.data.owner);
      filters.push(`h.assignee_name = $${filterParams.length}`);
    }
    if (parsed.data.actor) {
      filterParams.push(parsed.data.actor);
      filters.push(`h.assigned_by_name = $${filterParams.length}`);
    }
    if (parsed.data.report) {
      const escapedReport = parsed.data.report.replace(/[\\%_]/g, "\\$&");
      filterParams.push(`%${escapedReport}%`);
      filters.push(`a.source_name ILIKE $${filterParams.length}`);
    }
    if (parsed.data.reason) {
      const escapedReason = parsed.data.reason.replace(/[\\%_]/g, "\\$&");
      filterParams.push(`%${escapedReason}%`);
      filters.push(`h.reason ILIKE $${filterParams.length}`);
    }
    if (parsed.data.reasonStatus === "has_reason") {
      filters.push("NULLIF(BTRIM(h.reason), '') IS NOT NULL");
    } else if (parsed.data.reasonStatus === "missing_reason") {
      filters.push("NULLIF(BTRIM(h.reason), '') IS NULL");
    }
    if (parsed.data.action !== "all") {
      filterParams.push(parsed.data.action);
      filters.push(`h.action = $${filterParams.length}`);
    }
    filterParams.push(MAX_TRAFFIC_SIGNAL_ASSIGNMENT_ACTIVITY_ROWS + 1);

    const result = await pool.query<{
      id: number;
      analysis_id: number;
      source_name: string;
      source_mime_type: string;
      signal_index: number;
      action: "assigned" | "unassigned";
      assignee_id: number | null;
      assignee_name: string | null;
      assigned_by_id: number | null;
      assigned_by_name: string;
      reason: string | null;
      assigned_at: Date | string;
      signal: TrafficSafetySignal | string | null;
    }>(
      `SELECT h.id, h.analysis_id, a.source_name, a.source_mime_type, h.signal_index,
              h.action, h.assignee_id, h.assignee_name, h.assigned_by AS assigned_by_id,
              h.assigned_by_name, h.reason, h.assigned_at,
              a.metrics->'potentialSafetySignals'->h.signal_index AS signal
       FROM traffic_signal_assignment_history h
       JOIN traffic_analyses a ON a.id = h.analysis_id
       WHERE ${filters.join(" AND ")}
       ORDER BY h.assigned_at DESC, h.id DESC
       LIMIT $${filterParams.length}`,
      filterParams,
    );
    if (result.rows.length > MAX_TRAFFIC_SIGNAL_ASSIGNMENT_ACTIVITY_ROWS) {
      return sendError(res, 413, `This date range contains more than ${MAX_TRAFFIC_SIGNAL_ASSIGNMENT_ACTIVITY_ROWS} handoffs. Add filters or choose a shorter range.`);
    }

    const reportSummaries = new Map<number, {
      analysisId: number;
      sourceName: string;
      withReasonCount: number;
      missingReasonCount: number;
      totalCount: number;
    }>();
    for (const row of result.rows) {
      const analysisId = Number(row.analysis_id);
      let summary = reportSummaries.get(analysisId);
      if (!summary) {
        summary = {
          analysisId,
          sourceName: row.source_name,
          withReasonCount: 0,
          missingReasonCount: 0,
          totalCount: 0,
        };
        reportSummaries.set(analysisId, summary);
      }
      summary.totalCount += 1;
      if (typeof row.reason === "string" && row.reason.trim().length > 0) {
        summary.withReasonCount += 1;
      } else {
        summary.missingReasonCount += 1;
      }
    }
    const sortedReportSummaries = [...reportSummaries.values()].sort((left, right) =>
      right.missingReasonCount - left.missingReasonCount
      || right.totalCount - left.totalCount
      || left.sourceName.localeCompare(right.sourceName)
      || left.analysisId - right.analysisId,
    );

    const [ownerOptions, actorOptions, unassignedOption] = await Promise.all([
      pool.query<{ name: string }>(
        `SELECT DISTINCT assignee_name AS name
         FROM traffic_signal_assignment_history
         WHERE assigned_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
           AND assigned_at < (($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')
           AND assignee_name IS NOT NULL
         ORDER BY name
         LIMIT 500`,
        [parsed.data.from, parsed.data.to],
      ),
      pool.query<{ name: string }>(
        `SELECT DISTINCT assigned_by_name AS name
         FROM traffic_signal_assignment_history
         WHERE assigned_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
           AND assigned_at < (($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')
         ORDER BY name
         LIMIT 500`,
        [parsed.data.from, parsed.data.to],
      ),
      pool.query<{ present: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM traffic_signal_assignment_history
           WHERE assigned_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
             AND assigned_at < (($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')
             AND action = 'unassigned'
         ) AS present`,
        [parsed.data.from, parsed.data.to],
      ),
    ]);

    res.setHeader("Cache-Control", "no-store");
    return res.json({
      events: result.rows.map((row) => {
        const signal = (typeof row.signal === "string" ? JSON.parse(row.signal) : row.signal) as TrafficSafetySignal | null;
        return {
          id: Number(row.id),
          analysisId: Number(row.analysis_id),
          sourceName: row.source_name,
          sourceMimeType: row.source_mime_type,
          signalIndex: Number(row.signal_index),
          action: row.action,
          assigneeId: row.assignee_id === null ? null : Number(row.assignee_id),
          assigneeName: row.assignee_name,
          assignedById: row.assigned_by_id === null ? null : Number(row.assigned_by_id),
          assignedByName: row.assigned_by_name,
          reason: row.reason,
          assignedAt: new Date(row.assigned_at).toISOString(),
          frameIndex: typeof signal?.frameIndex === "number" ? signal.frameIndex : null,
          timestampSec: typeof signal?.timestampSec === "number" ? signal.timestampSec : null,
          personTrackId: typeof signal?.personTrackId === "string" ? signal.personTrackId : null,
          vehicleTrackId: typeof signal?.vehicleTrackId === "string" ? signal.vehicleTrackId : null,
          vehicleClass: typeof signal?.vehicleClass === "string" ? signal.vehicleClass : null,
        };
      }),
      ownerNames: ownerOptions.rows.map(({ name }) => name),
      actorNames: actorOptions.rows.map(({ name }) => name),
      hasUnassignedOwner: Boolean(unassignedOption.rows[0]?.present),
      reportSummaries: sortedReportSummaries,
    });
  }),
);

app.get(
  "/api/smart-mobility/analyses/:id/export",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const id = Number(req.params["id"]);
    const format = req.query["format"];
    if (!Number.isSafeInteger(id) || id < 1 || (format !== "csv" && format !== "json")) {
      return sendError(res, 400, "Choose a valid analysis ID and CSV or JSON format.");
    }
    const result = await pool.query<TrafficAnalysisRow>(
      `SELECT id, source_name AS "sourceName", source_mime_type AS "sourceMimeType",
              video_duration_sec AS "videoDurationSec", sampling_fps AS "samplingFps",
              sampled_frames_count AS "sampledFramesCount", processing_time_ms AS "processingTimeMs",
              model_name AS "modelName", metrics, frames, created_at
       FROM traffic_analyses WHERE id = $1 LIMIT 1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return sendError(res, 404, "Traffic analysis was not found.");
    const analysis = mapTrafficAnalysis(row);
    analysis.signalReviews = groupTrafficSignalReviews(await getTrafficSignalReviews([id])).get(id) ?? [];
    analysis.signalAssignments = await getTrafficSignalAssignments([id]);
    res.setHeader("Cache-Control", "no-store");
    if (format === "csv") {
      res.type("text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="traffic-report-${id}.csv"`);
      return res.send(serializeTrafficCsv(analysis));
    }
    res.type("application/json");
    res.setHeader("Content-Disposition", `attachment; filename="traffic-report-${id}.json"`);
    return res.json({
      ...analysis,
      telemetry: {
        engine: "Real Frame-by-Frame YOLO11n ONNX Inference",
        samplingIntervalSec: 1 / analysis.samplingFps,
        estimationDisclaimers: [
          analysis.metrics.congestionMethod,
          analysis.metrics.pixelMovementDisclaimer,
          "Camera-local track IDs are best-effort visual tracks, not identities.",
          "Detection confidence values are model scores, not accuracy estimates.",
          "Potential pedestrian/vehicle proximity signals are image-space review hints, not confirmed safety incidents or accident reports.",
          "Proximity signal precision, false-positive rate, and missed-signal rate are unknown because no consented, frame-labeled road clips have been supplied for evaluation.",
          "Travel-time prediction, signal optimization, and fuel/emissions estimates are unavailable without validated historical, controller, or calibrated inputs.",
        ],
        proximitySignalValidation: {
          status: "not_evaluated",
          precision: null,
          falsePositiveRate: null,
          missedSignalRate: null,
          note: "No consented, frame-labeled road clips are available for evaluation.",
        },
        unavailableOutputs: {
          travelTimePrediction: "unavailable",
          signalOptimization: "unavailable",
          fuelAndEmissions: "unavailable",
        },
      },
    });
  }),
);

app.get(
  "/api/smart-mobility/analyses/:id",
  requireAuth,
  allowRoles("admin", "operator"),
  denyPublicDemoMobilityAccess,
  asyncRoute(async (req, res) => {
    const id = Number(req.params["id"]);
    if (!Number.isSafeInteger(id) || id < 1) return sendError(res, 400, "Choose a valid analysis ID.");
    const result = await pool.query<TrafficAnalysisRow>(
      `SELECT id, source_name AS "sourceName", source_mime_type AS "sourceMimeType",
              video_duration_sec AS "videoDurationSec", sampling_fps AS "samplingFps",
              sampled_frames_count AS "sampledFramesCount", processing_time_ms AS "processingTimeMs",
              model_name AS "modelName", metrics, frames, created_at
       FROM traffic_analyses WHERE id = $1 LIMIT 1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return sendError(res, 404, "Traffic analysis was not found.");
    const analysis = mapTrafficAnalysis(row);
    analysis.signalReviews = groupTrafficSignalReviews(await getTrafficSignalReviews([id])).get(id) ?? [];
    analysis.signalAssignments = await getTrafficSignalAssignments([id]);
    analysis.signalAssignmentHistory = await getTrafficSignalAssignmentHistory([id]);
    res.setHeader("Cache-Control", "no-store");
    res.json({ analysis });
  }),
);

app.get("/api/device-assignments", requireAuth, allowRoles("admin", "operator"), asyncRoute(async (_req, res) => {
  const result = await pool.query("SELECT device_id, case_id FROM device_assignments ORDER BY device_id");
  res.json({ assignments: result.rows });
}));

app.post("/api/device-assignments", requireAuth, allowRoles("admin", "operator"), asyncRoute(async (req, res) => {
  const parsed = z.object({
    device_id: z.enum(["VTX-1A", "VTX-1B", "VB-01", "VB-02", "VB-03", "NT-01", "NT-02"]),
    case_id: z.string().regex(/^VT-\d{3,8}$/).nullable(),
  }).safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "That device or case assignment is invalid.");
  const result = await pool.query(
    `INSERT INTO device_assignments (device_id, case_id, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (device_id) DO UPDATE SET case_id = EXCLUDED.case_id, updated_at = NOW()
     RETURNING device_id, case_id`,
    [parsed.data.device_id, parsed.data.case_id],
  );
  res.json({ assignment: result.rows[0] });
}));

app.post("/api/contact", asyncRoute(async (req, res) => {
  const parsed = z.object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(255),
    message: z.string().trim().min(1).max(2000),
  }).safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, "Check your name, email, and message.");
  await pool.query(
    "INSERT INTO contact_submissions (name, email, message) VALUES ($1, $2, $3)",
    [parsed.data.name, parsed.data.email.toLowerCase(), parsed.data.message],
  );
  res.status(201).json({ ok: true });
}));

app.get("/sitemap.xml", (_req, res) => {
  const pages = [
    "/", "/demo", "/devices", "/registry", "/report", "/security",
    "/dashboard", "/login",
  ];
  const urls = pages.map((page) =>
    `<url><loc>https://visiontrackai.site${page}</loc></url>`,
  ).join("");
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
  );
});

app.use("/api", (_req, res) => sendError(res, 404, "API route not found."));

async function start() {
  const httpServer = createHttpServer(app);
  attachHardwareWebSocket(httpServer);
  if (process.env["NODE_ENV"] !== "production") {
    const vite = await createViteServer({
      configFile: path.join(appRoot, "vite.config.ts"),
      server: { middlewareMode: true, host: "0.0.0.0", hmr: { server: httpServer } },
      appType: "custom",
    });
    app.locals["vite"] = vite;
    app.use(vite.middlewares);
  } else {
    const dist = path.join(appRoot, "dist");
    app.use(compression({ threshold: 1024 }));
    app.use(express.static(dist, { index: false, maxAge: "1h" }));
  }

  app.get("/", async (req, res, next) => {
    try {
      if (process.env["NODE_ENV"] === "production") {
        res.sendFile(path.join(appRoot, "dist", "index.html"), (error) => {
          if (error) next(error);
        });
        return;
      }
      const vite = app.locals["vite"] as ViteDevServer | undefined;
      if (!vite) return res.sendFile(path.join(appRoot, "dist", "index.html"));
      const template = await readFile(path.join(appRoot, "index.html"), "utf8");
      res.status(200).type("html").send(await vite.transformIndexHtml(req.originalUrl, template));
    } catch (error) {
      next(error);
    }
  });

  app.get("/{*splat}", async (req, res, next) => {
    try {
      if (process.env["NODE_ENV"] === "production") {
        res.sendFile(path.join(appRoot, "dist", "index.html"), (error) => {
          if (error) next(error);
        });
        return;
      }
      const vite = app.locals["vite"] as ViteDevServer | undefined;
      if (!vite) return next();
      const template = await readFile(path.join(appRoot, "index.html"), "utf8");
      res.status(200).type("html").send(await vite.transformIndexHtml(req.originalUrl, template));
    } catch (error) {
      next(error);
    }
  });
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (
      typeof error === "object"
      && error !== null
      && "type" in error
      && error.type === "entity.too.large"
    ) {
      return sendError(res, 413, "Request body exceeds the frame upload limit.");
    }
    console.error(error);
    res.status(500).json({ error: "The server could not complete that request." });
  });

  await ensureDefaultVisionBoxNodes();
  await restoreYoloTrackStates();
  await refreshHardwareZones();
  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`VisionTrack AI server listening on 0.0.0.0:${port}`);
    void initializeYoloModel().catch((error: unknown) => {
      console.error("YOLO11n initialization failed; the frame relay remains available:", error);
    });
    void initializeFaceRecognitionModels().catch((error: unknown) => {
      console.error("YuNet/SFace initialization failed; video relay and YOLO remain available:", error);
    });
  });
}

if (process.env["NODE_ENV"] !== "test") {
  void start().catch((error) => {
    console.error("Could not start VisionTrack AI:", error);
    process.exit(1);
  });
}
