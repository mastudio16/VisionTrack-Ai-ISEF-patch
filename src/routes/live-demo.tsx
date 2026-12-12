import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/live-demo")({
  staticData: { sitemap: false },
  beforeLoad: () => {
    throw redirect({ to: "/demo" });
  },
});
