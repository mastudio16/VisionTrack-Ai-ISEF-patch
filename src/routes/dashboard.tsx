import { createFileRoute, Link, Outlet, useRouterState } from "@tanstack/react-router";
import { LayoutGrid, FolderOpen, Grid3x3, Users, Megaphone, Settings, ScanSearch, Cctv, Map as MapIcon, BellRing, BarChart3, ScanEye, FileText, ShieldCheck, Radio, CarFront } from "lucide-react";
import { useLang } from "@/lib/i18n";
import { PinnedViews } from "@/components/vt/SavedViews";
import { WatchStrip, EscalationRunner } from "@/components/vt/CaseTools";
import { AlertRulesRunner } from "@/components/vt/AlertRules";
import { useAuth } from "@/lib/auth";

export const Route = createFileRoute("/dashboard")({
  staticData: { sitemap: "exclude-subtree" },
  head: () => ({
    meta: [
      { title: "Command Dashboard — VisionTrack AI" },
      { name: "description", content: "Live missing-person cases and VisionBox hardware status with clearly labeled simulation tools." },
      { property: "og:title", content: "Command Dashboard — VisionTrack AI" },
      { property: "og:description", content: "Live missing-person cases and VisionBox hardware status with clearly labeled simulation tools." },
      { property: "og:type", content: "website" },
      { property: "og:url", content: "https://visiontrackai.site/dashboard" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [{ rel: "canonical", href: "https://visiontrackai.site/dashboard" }],
  }),
  component: DashboardLayout,
});

function DashboardLayout() {
  const { t } = useLang();
  const { user, loading } = useAuth();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const mobilityActive = pathname === "/dashboard/smart-mobility";
  const humanSafetyActive = pathname.startsWith("/dashboard") && !mobilityActive;
  const canAccessSmartMobility = !!user && (user.role === "admin" || user.role === "operator")
    && !["admin@visiontrackai.site", "operator@visiontrackai.site"].includes(user.email.toLowerCase());
  const nav = [
    { to: "/dashboard", i: LayoutGrid, l: t("Overview", "نظرة عامة"), exact: true },
        { to: "/dashboard/planner", i: Grid3x3, l: t("Search planner", "مخطط البحث"), exact: false },
    { to: "/dashboard/command-board", i: Users, l: t("Command board", "لوحة التنسيق"), exact: false },
    { to: "/dashboard/alerts-composer", i: Megaphone, l: t("Public alert", "تنبيه عام"), exact: false },
    { to: "/dashboard/media", i: ScanSearch, l: t("Media lab", "مختبر الوسائط"), exact: false },
    { to: "/dashboard/cameras", i: Cctv, l: t("Cameras", "الكاميرات"), exact: false },
    { to: "/dashboard/devices", i: Radio, l: t("Devices", "الأجهزة"), exact: false },
    { to: "/dashboard/maps", i: MapIcon, l: t("Map studio", "استوديو الخرائط"), exact: false },
    { to: "/dashboard/alerts", i: BellRing, l: t("Alert rules", "قواعد التنبيه"), exact: false },
    { to: "/dashboard/analytics", i: BarChart3, l: t("Analytics", "التحليلات"), exact: false },
    { to: "/dashboard/model-quality", i: ScanEye, l: t("Model quality", "جودة النموذج"), exact: false },
    { to: "/dashboard/model-card", i: FileText, l: t("Model card", "بطاقة النموذج"), exact: false },
    { to: "/dashboard/admin", i: ShieldCheck, l: t("Administration", "الإدارة"), exact: false },
  ] as const;
  if (loading) return <div className="grid min-h-[65vh] place-items-center font-mono text-xs uppercase tracking-widest text-muted-foreground">{t("Checking secure session…", "جارٍ التحقق من الجلسة…")}</div>;
  if (!user) return (
    <div className="mx-auto grid min-h-[60vh] max-w-xl place-items-center px-4 text-center">
      <div><p className="font-mono text-[11px] uppercase tracking-widest text-primary">{t("Secure command access", "دخول آمن لمركز القيادة")}</p><h1 className="mt-3 text-2xl font-bold">{t("Sign in to open the dashboard", "سجّل الدخول لفتح لوحة القيادة")}</h1><p className="mt-2 text-sm text-muted-foreground">{t("Case records and hardware alerts are available to signed-in users only.", "ملفات الحالات وتنبيهات الأجهزة متاحة للمستخدمين المسجلين فقط.")}</p><Link to="/login" className="mt-5 inline-flex bg-primary px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-primary-foreground">{t("Sign in", "تسجيل الدخول")}</Link></div>
    </div>
  );
  return (
    <div className="flex min-h-[calc(100dvh-3.5rem)] min-w-0 flex-col xl:min-h-[calc(100dvh-4rem)] xl:flex-row">
      <aside className="min-w-0 shrink-0 border-b border-border bg-card/40 p-2 xl:w-56 xl:border-b-0 xl:border-e xl:p-3">
        <div className="mb-2 grid grid-cols-1 gap-1" aria-label={t("Application modules", "وحدات التطبيق")}>
          <Link
            to="/dashboard"
            className={`flex min-w-0 items-center gap-2 border px-3 py-2 font-mono text-[10px] uppercase tracking-wider transition-colors ${humanSafetyActive ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:text-foreground"}`}
          >
            <LayoutGrid className="h-4 w-4 shrink-0" />{t("Human Safety", "السلامة البشرية")}
          </Link>
          {canAccessSmartMobility && <Link
            to="/dashboard/smart-mobility"
            className={`flex min-w-0 items-center gap-2 border px-3 py-2 font-mono text-[10px] uppercase tracking-wider transition-colors ${mobilityActive ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:text-foreground"}`}
          >
            <CarFront className="h-4 w-4 shrink-0" />{t("Smart Mobility", "التنقل الذكي")}
          </Link>}
        </div>
        <nav className="grid grid-cols-1 gap-1 xl:flex xl:flex-col" aria-label={t("Dashboard", "لوحة القيادة")}>
          {nav.map((n) => (
            <Link key={n.to} to={n.to} activeOptions={{ exact: n.exact }} className="flex min-w-0 items-center gap-2 px-2 py-2.5 font-mono text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground sm:gap-3 sm:px-3 sm:text-xs sm:tracking-wider" activeProps={{ className: "bg-primary/10 text-primary" }}>
              <n.i className="h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{n.l}</span>
            </Link>
          ))}
          <Link to="/dashboard/case/$id" params={{ id: "VT-2041" }} className="flex min-w-0 items-center gap-2 px-2 py-2.5 font-mono text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground sm:gap-3 sm:px-3 sm:text-xs sm:tracking-wider" activeProps={{ className: "bg-primary/10 text-primary" }}>
            <FolderOpen className="h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{t("Case file", "ملف الحالة")}</span>
          </Link>
          <Link to="/settings" className="flex min-w-0 items-center gap-2 px-2 py-2.5 font-mono text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground sm:gap-3 sm:px-3 sm:text-xs sm:tracking-wider" activeProps={{ className: "bg-primary/10 text-primary" }}>
            <Settings className="h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{t("Settings", "الإعدادات")}</span>
          </Link>
        </nav>
        <div className="hidden xl:block"><PinnedViews /></div>
      </aside>
      <div className="min-w-0 flex-1"><div className="px-4 pt-4 sm:px-6"><WatchStrip /></div><Outlet /></div>
      <EscalationRunner />
      <AlertRulesRunner />
      <div dir="ltr" className="fixed bottom-3 end-3 z-40 hidden border border-warning/60 bg-background/90 px-2 py-1 font-mono text-[10px] uppercase tracking-widest text-warning sm:block">
        {t("Live operations · simulation panels labeled", "عمليات مباشرة · أقسام المحاكاة محددة")}
      </div>
    </div>
  );
}
