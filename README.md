# VisionTrack AI

**Multimodal missing-person search and rescue-coordination prototype (v2, ISEF 2026).** Its camera-detection module runs face, hand, and object models in the browser, alongside simulated search workflows and separate Express APIs.

- **Live deployment:** [https://visiontrackai.site](https://visiontrackai.site)
- **Camera detection:** [https://visiontrackai.site/camera-detection](https://visiontrackai.site/camera-detection)

[![React](https://img.shields.io/badge/React-%5E19.3.1-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-%5E5.9.3-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8.1.5-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![TensorFlow.js](https://img.shields.io/badge/TensorFlow.js-%5E4.22.0-FF6F00?logo=tensorflow&logoColor=white)](https://www.tensorflow.org/js)
[![MediaPipe Tasks Vision](https://img.shields.io/badge/MediaPipe-%5E1.3.0-0097A7?logo=google&logoColor=white)](https://ai.google.dev/edge/mediapipe/solutions/vision)
[![GitHub Pages](https://img.shields.io/badge/GitHub%20Pages-deploy--pages%40v4-222222?logo=githubpages&logoColor=white)](https://github.com/actions/deploy-pages)

## Overview and problem motivation

Manual review of multiple camera feeds takes time. Sending those feeds to cloud inference adds network latency, video-uplink bandwidth, and exposure of biometric imagery outside the capture device. The `/camera-detection` path instead performs inference in the browser using locally served face and object model files and MediaPipe Tasks Vision. This avoids uploading camera frames to an inference API; it does not remove model-download traffic or device-side compute and memory costs.

The wider application presents a Cairo search map, camera-wall simulation, command board, device concepts, registry, and report workflow. Several of these workflows use demo data. The report form is explicitly simulated and does not send reports to authorities. Similarity output is a candidate for human review, not a verified identity or calibrated probability.

## Hardware architecture

| Unit | Implementation shown in the repository | Scope |
|---|---|---|
| **Vision Box** | Wall-mounted camera-unit design: ESP32-CAM, OV2640 2 MP camera, 2.4 GHz Wi-Fi/Bluetooth, microSD up to 32 GB, USB-C 5 V input, and 3.7 V 2000 mAh Li-Po battery. | The browser integration consumes a configured ESP32-CAM MJPEG stream; this repository does not establish that the node runs the browser's AI models on-device or that a live field fleet is deployed. |
| **VTX-1** | Team-built micro-UAV prototype with a proposed quick-release, miniature Vision Box payload. | The accompanying aerial clip is labeled as sample footage, not live drone telemetry. |
| **Nano Tracker** | Design concept for a GPS/Bluetooth 5.0 tag, coin-cell power, and a 90 dB finder buzzer. | The page describes a proposed device, not a connected tracker feed in the application. |

## Software and edge vision pipeline

```text
Camera source
  |-- getUserMedia --> <video> element (native video playback)
  |                     `--> requestAnimationFrame --> overlay canvas
  |                                                      (latest boxes/landmarks)
  `-- per-model frame preparation
        |-- face-api.js on the page: face detection, landmarks, optional descriptors
        |-- ImageBitmap --> MediaPipe HandLandmarker worker
        `-- downscaled canvas/tensor --> TensorFlow.js COCO-SSD

Face and COCO-SSD share a TensorFlow.js mutex; hand inference runs in a worker.
The render loop draws the latest inference state and does not await model calls.
```

The canvas is an overlay above the video element; the render loop does not copy every video frame into that canvas. `requestAnimationFrame` follows browser refresh and rendering load—it is not a fixed 60 FPS guarantee. Face and object inference still use the page's TensorFlow.js runtime, so their work can contend with rendering on the main thread and GPU.

In normal performance mode, the component schedules face inference about every 300 ms, hands every 70 ms, and objects every 400 ms. `LITE` mode uses 600/140/800 ms intervals. Touch devices use a 320-pixel inference width; other devices use 416 pixels. These are scheduling intervals, not measured throughput guarantees.

### Models and matching

- **Face:** Local `ssd_mobilenetv1_model` detection, `face_landmark_68_model` landmarks, and `face_recognition_model` descriptors. Each descriptor has 128 values. `src/lib/visionEngine.ts` compares descriptors using Euclidean L2 distance and cosine similarity. For the three nearest reference distances `d1`, `d2`, and `d3`, the blended distance is `0.65*d1 + 0.25*d2 + 0.10*d3`; the displayed visual-similarity score also includes a cosine-derived component. The score is not a validated identity probability.
- **Hands:** MediaPipe `HandLandmarker` returns 21 three-dimensional landmarks. The application estimates finger extension and labels a limited set of poses, including open palm, fist, index point, and peace.
- **Objects:** `@tensorflow-models/coco-ssd` loads the `lite_mobilenet_v2` base and returns COCO-class boxes. The frame input tensor is created with `tf.tidy()` and explicitly disposed after `model.detect()` resolves.

Model files are under `public/models/`. The hand worker loads MediaPipe WASM from `public/models/mediapipe/wasm/` first and falls back to jsDelivr if that local load fails. Face descriptors are cached in `localStorage` with a manifest fingerprint and photo path; IndexedDB is the fallback, keyed by photo path. The default pinned profiles use up to three selected reference photos each from `public/enrolled/manifest.json`.

## Privacy-by-design and operator safeguards

The browser camera-detection path processes frames locally and does not send them to an inference API. A detected similarity remains a candidate until an operator chooses **OPERATOR CONFIRM** or **DISMISS**.

Consent and storage are distinct concerns:

- Seeded references are static files under `public/enrolled/`.
- The upload flow requires the operator to verify opt-in consent. It resizes uploaded images and stores them as JPEG data URLs in the persisted Zustand browser store. The browser therefore retains uploaded reference images as well as derived descriptor caches; it does not store embeddings alone.
- Descriptor caches use browser `localStorage` and, when available, IndexedDB. Session events and operator-confirmed snapshots may also be retained in browser storage.
- The MediaPipe CDN fallback downloads runtime files only; it does not receive camera frames.

The repository also includes an Express API runtime and separate server-side face, YOLO, and traffic-analysis modules. Those are distinct from the `/camera-detection` browser inference path. The GitHub Pages workflow deploys the static frontend only, not the Express server or its APIs.

## Platform modules and routes

| Route | Module |
|---|---|
| `/` | Landing page and system overview. |
| `/overview` | Not registered; `/` is the overview page. |
| `/camera-detection` | Browser camera or configured stream, face/hand/object inference, opt-in visual-similarity review, and session telemetry. |
| `/live-demo` | Redirects to `/demo`, the simulated camera-wall search and mapping workflow. |
| `/our-devices` | Redirects to `/devices`, the Vision Box, VTX-1, and Nano Tracker showcase. |
| `/command` | Redirects to `/dashboard/command-board`. |
| `/report` | Simulated missing-person and sighting forms, local session metrics, and CSV/JSON export. Submissions are not sent to authorities. |
| `/registry` | Demo family registry and browser-local opt-in camera reference management. |
| `/security` | Privacy and governance information with local runtime status. |
| `/login` | Sign-in route. |

## Repository, setup, and deployment

```text
.
├── .github/workflows/deploy.yml
├── public/
│   ├── enrolled/                  # Reference images and manifest.json
│   └── models/                    # Face, hand, COCO-SSD, and other model assets
├── server/                        # Express APIs and separate server-side analysis
├── src/
│   ├── components/vt/CameraDetection.tsx
│   ├── lib/
│   │   ├── faceDescriptorCache.ts
│   │   ├── visionEngine.ts
│   │   ├── visionSession.ts
│   │   └── visionWorker.js
│   ├── routes/
│   └── styles.css
├── package.json
└── vite.config.ts
```

The GitHub Actions workflow uses Node.js 22. For local development:

```sh
git clone https://github.com/tyloor2010/VisionTrack-Ai-ISEF.git
cd VisionTrack-Ai-ISEF
npm install
npm run dev
```

`npm run dev` runs `tsx watch server/index.ts`; the server defaults to port `5000` and uses a local JSON database adapter when `DATABASE_URL` is unset. Build and type-check the frontend with:

```sh
npm run build
```

That script runs `vite build` followed by `tsc --noEmit`.

On pushes to `main`, `.github/workflows/deploy.yml` runs `npm ci` and `npm run build`, copies `dist/index.html` to `dist/404.html` for SPA route fallback, writes `visiontrackai.site` to `dist/CNAME`, uploads the Pages artifact, and deploys with `actions/deploy-pages@v4`. GitHub Pages serves HTTPS for the custom domain after DNS and Pages domain configuration; the workflow does not configure DNS.

## Team and attribution

- **Mohamed Nasser Sedek** — Project lead.
- **Alaa Hani** — Team member.
- **Youssef Salama** — Originator of the first-version project and its team lead, as credited on the site.
- **Ahmed Waleed Mohamed Abdo** — Team member.

Project: [visiontrackai.site](https://visiontrackai.site)
