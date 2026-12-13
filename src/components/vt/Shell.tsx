import { Link } from "@tanstack/react-router";
import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { Logo } from "./HudText";
import { btnClass } from "./ui";
import { useLang } from "@/lib/i18n";
import { NoteBell } from "./OpsBar";
import { useAuth } from "@/lib/auth";

export function Navbar() {
  const { t, lang, setLang } = useLang();
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const links = [
    { to: "/", label: t("Home", "الرئيسية") },
    { to: "/overview", label: t("Overview", "نظرة عامة") },
    { to: "/live-demo", label: t("Live Demo", "عرض حي") },
    { to: "/camera-detection", label: t("Camera Detection", "كشف الكاميرا") },
    { to: "/our-devices", label: t("Our Devices", "أجهزتنا") },
    { to: "/command", label: t("Command", "مركز القيادة") },
    { to: "/report", label: t("Report", "إبلاغ") },
    { to: "/registry", label: t("Registry", "السجل الآمن") },
    { to: "/security", label: t("Security", "الأمان") },
  ] as const;
  return (
    <>
    <header className="sticky top-0 z-50 border-b border-border bg-background/80 backdrop-blur-md">
      <div className="mx-auto flex min-h-14 max-w-7xl items-center gap-1 px-3 py-2.5 sm:gap-2 sm:px-4 lg:h-16 lg:min-h-0 lg:gap-2 lg:px-3 lg:py-0 xl:gap-3">
        <Link to="/" className="flex min-w-0 shrink items-center gap-1 lg:shrink-0 lg:gap-1.5" aria-label="VisionTrack AI home">
          <Logo />
          <span className="whitespace-nowrap text-[13px] font-bold tracking-tight sm:text-sm lg:text-sm">VisionTrack<span className="text-primary"> AI</span></span>
          <span dir="ltr" className="shrink-0 rounded-sm border border-primary/50 px-1 font-mono text-[9px] uppercase leading-4 text-primary">V2</span>
        </Link>
        <nav className="ms-auto hidden items-center gap-0 xl:gap-1 lg:flex" aria-label="Main">
          {links.map((l) => (
            <Link key={l.to} to={l.to} activeOptions={{ exact: true }} className={`whitespace-nowrap px-1 py-2 font-mono text-[10px] uppercase text-muted-foreground transition-colors hover:text-foreground lg:text-xs ${lang === "ar" ? "" : "tracking-wide"}`} activeProps={{ className: "text-primary" }}>
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="ms-auto flex shrink-0 items-center gap-1 lg:ms-1 xl:gap-2">
          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[8px] uppercase tracking-wider text-success lg:gap-1 lg:text-[9px] xl:gap-2 xl:text-[10px] xl:tracking-widest">
            <span className="relative flex h-2 w-2"><span className="absolute inset-0 rounded-full bg-success animate-ping-soft" /><span className="relative h-2 w-2 rounded-full bg-success" /></span>
            <span className="hidden lg:inline">{t("System Online", "النظام متصل")}</span>
          </div>
          {user ? (
            <button onClick={() => void logout()} className={`${btnClass("outline", "sm")} inline-flex shrink-0 whitespace-nowrap items-center justify-center px-2 py-1.5 text-[10px] xl:px-3 xl:text-xs`}>
              {t("Sign out", "خروج")}
            </button>
          ) : (
            <Link to="/login" className={`${btnClass("outline", "sm")} inline-flex shrink-0 whitespace-nowrap items-center justify-center px-2 py-1.5 text-[10px] xl:px-3 xl:text-xs`}>
              {t("Sign in", "دخول")}
            </Link>
          )}
          <div className="hidden 2xl:block"><NoteBell /></div>
          <button onClick={() => setLang(lang === "en" ? "ar" : "en")} className={`${btnClass("outline", "sm")} shrink-0 whitespace-nowrap px-2 py-1.5 text-[10px] xl:px-2`} aria-label="Toggle language">
            {lang === "en" ? "عربي" : "EN"}
          </button>
          <button className="grid h-9 w-9 shrink-0 place-items-center border border-border lg:hidden" onClick={() => setOpen(!open)} aria-label={t("Menu", "القائمة")} aria-expanded={open}>
            {open ? <X /> : <Menu />}
          </button>
        </div>
      </div>
    </header>
      <AnimatePresence>
        {open && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm lg:hidden"
              onClick={() => setOpen(false)}
              aria-hidden
            />
            <motion.nav
              initial={{ x: lang === "ar" ? "-100%" : "100%" }}
              animate={{ x: 0 }}
              exit={{ x: lang === "ar" ? "-100%" : "100%" }}
              transition={{ type: "tween", duration: 0.25, ease: "easeOut" }}
              className={`fixed inset-y-0 z-50 flex h-[100dvh] w-full flex-col border-border bg-background pb-[env(safe-area-inset-bottom)] shadow-2xl sm:w-80 lg:hidden ${lang === "ar" ? "left-0 border-e" : "right-0 border-s"}`}
              aria-label="Menu"
            >
              <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-5">
                <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{t("Menu", "القائمة")}</span>
                <button className="grid h-10 w-10 place-items-center text-muted-foreground hover:text-foreground" onClick={() => setOpen(false)} aria-label="Close menu">
                  <X className="h-5 w-5" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto py-3">
                {links.map((l) => (
                  <Link key={l.to} to={l.to} onClick={() => setOpen(false)} className={`block min-h-[44px] px-6 py-3 font-mono text-sm uppercase text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground ${lang === "ar" ? "" : "tracking-wider"}`} activeProps={{ className: "border-s-2 border-primary bg-primary/5 text-primary" }}>
                    {l.label}
                  </Link>
                ))}
                {!user && <Link to="/login" onClick={() => setOpen(false)} className="block min-h-11 px-6 py-3 font-mono text-sm uppercase text-primary">{t("Sign in", "تسجيل الدخول")}</Link>}
                {user && <button onClick={() => { setOpen(false); void logout(); }} className="block min-h-11 w-full px-6 py-3 text-start font-mono text-sm uppercase text-primary">{t("Sign out", "تسجيل الخروج")}</button>}
              </div>
              <div className="mt-auto space-y-4 border-t border-border p-5">
                <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-success">
                  <span className="relative flex h-2 w-2"><span className="absolute inset-0 rounded-full bg-success animate-ping-soft" /><span className="relative h-2 w-2 rounded-full bg-success" /></span>
                  {t("System Online", "النظام متصل")}
                </div>
              </div>
            </motion.nav>
          </>
        )}
      </AnimatePresence>
    </>
  );
}

export function Footer() {
  const { t } = useLang();
  return (
    <footer className="border-t border-border bg-card/40">
      <div className="mx-auto grid max-w-7xl gap-8 px-6 py-12 lg:grid-cols-3">
        <div>
          <div className="flex items-center gap-2"><Logo /><span className="font-bold">VisionTrack AI</span><span dir="ltr" className="rounded-sm border border-primary/50 px-1 font-mono text-[10px] uppercase leading-4 text-primary">v2</span></div>
          <p className="mt-3 text-sm text-muted-foreground">{t("Computer vision for the Golden Hours.", "رؤية حاسوبية في خدمة الساعات الأولى الحاسمة.")}</p>
        </div>
        <div className="font-mono text-xs uppercase tracking-wider text-muted-foreground space-y-2">
          <Link to="/demo" className="block hover:text-primary">{t("Live Demo", "عرض حي")}</Link>
          <Link to="/devices" className="block hover:text-primary">{t("Our Devices", "أجهزتنا")}</Link>
          <Link to="/dashboard" className="block hover:text-primary">{t("Command Dashboard", "لوحة القيادة")}</Link>
          <Link to="/report" className="block hover:text-primary">{t("Report", "إبلاغ")}</Link>
          <Link to="/registry" className="block hover:text-primary">{t("Safe registry", "السجل الآمن")}</Link>
          <Link to="/security" className="block hover:text-primary">{t("Security", "الأمان")}</Link>
        </div>
        <div className="text-sm">
          <p className="border-s-2 border-warning ps-3 text-muted-foreground">
            {t("VisionTrack AI assists authorities; it never replaces human judgment.", "VisionTrack AI أداة مساندة للجهات المختصة، ولا تحلّ محل التقدير البشري بأي حال.")}
          </p>
          <p className="mt-4 font-mono text-xs uppercase tracking-widest text-primary">{t("Built for ISEF", "طُوِّر لمسابقة آيسف")} · 2026</p>
        </div>
      </div>
    </footer>
  );
}

export function Intro() {
  const [show, setShow] = useState(true);
  useEffect(() => {
    if (sessionStorage.getItem("vt-intro")) { setShow(false); return; }
    const id = setTimeout(() => { setShow(false); sessionStorage.setItem("vt-intro", "1"); }, 1900);
    return () => clearTimeout(id);
  }, []);
  return (
    <AnimatePresence>
      {show && (
        <motion.div className="fixed inset-0 z-[100] flex items-center justify-center bg-background hud-grid" exit={{ opacity: 0 }} transition={{ duration: 0.5 }} aria-live="polite">
          <div className="relative flex h-56 w-56 items-center justify-center">
            {[
              "top-0 start-0 border-t-2 border-s-2",
              "top-0 end-0 border-t-2 border-e-2",
              "bottom-0 start-0 border-b-2 border-s-2",
              "bottom-0 end-0 border-b-2 border-e-2",
            ].map((c, i) => (
              <motion.span key={i} className={`absolute h-10 w-10 border-primary ${c}`} initial={{ scale: 2.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ duration: 0.9, ease: "easeOut" }} />
            ))}
            <Logo className="h-14 w-14" />
          </div>
          <p dir="ltr" className="absolute bottom-[30%] font-pixel text-2xl tracking-widest text-primary text-glow">
            INITIALIZING VISIONTRACK<span className="animate-blink">…</span>
          </p>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
