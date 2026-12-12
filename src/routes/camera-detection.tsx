import { createFileRoute } from "@tanstack/react-router";
import { CameraDetection } from "@/components/vt/CameraDetection";

export const Route = createFileRoute("/camera-detection")({
  staticData: { sitemap: true },
  head: () => ({
    meta: [
      { title: "Camera Detection — VisionTrack AI" },
      { name: "description", content: "Opt-in local visual similarity detection with operator review." },
    ],
  }),
  component: CameraDetection,
});
