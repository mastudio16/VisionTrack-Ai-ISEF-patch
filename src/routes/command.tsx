import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/command")({
  staticData: { sitemap: false },
  beforeLoad: () => {
    throw redirect({ to: "/dashboard/command-board" });
  },
});
