import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/overview")({
  staticData: { sitemap: false },
  beforeLoad: () => {
    throw redirect({ to: "/" });
  },
});
