import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/our-devices")({
  staticData: { sitemap: false },
  beforeLoad: () => {
    throw redirect({ to: "/devices" });
  },
});
