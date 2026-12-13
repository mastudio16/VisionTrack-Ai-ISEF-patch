import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/i18n";
import { Btn, Panel } from "@/components/vt/ui";

export const Route = createFileRoute("/login")({
  staticData: { sitemap: false },
  head: () => ({
    meta: [
      { title: "Sign in — VisionTrack AI" },
      { name: "description", content: "Sign in to the VisionTrack AI command dashboard." },
    ],
  }),
  component: LoginPage,
});

function LoginPage() {
  const { t } = useLang();
  const { user, loading, signIn, register } = useAuth();
  const navigate = useNavigate();
  const isMountedRef = useRef(false);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!loading && user) void navigate({ to: "/dashboard" });
  }, [loading, user, navigate]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "register") await register(name, email, password);
      else await signIn(email, password);
      if (isMountedRef.current) await navigate({ to: "/dashboard" });
    } catch (reason) {
      if (!isMountedRef.current || (reason instanceof Error && reason.name === "AbortError")) return;
      setError(reason instanceof Error ? reason.message : "Could not sign in.");
    } finally {
      if (isMountedRef.current) setBusy(false);
    }
  }

  async function demoLogin(demoEmail: string, demoPassword: string) {
    setBusy(true);
    setError("");
    try {
      await signIn(demoEmail, demoPassword);
      if (isMountedRef.current) await navigate({ to: "/dashboard" });
    } catch (reason) {
      if (!isMountedRef.current || (reason instanceof Error && reason.name === "AbortError")) return;
      setError(reason instanceof Error ? reason.message : "Demo login is unavailable.");
    } finally {
      if (isMountedRef.current) setBusy(false);
    }
  }

  const inputClass = "w-full border border-input bg-background px-3 py-2.5 text-sm outline-none focus:border-primary";
  return (
    <section className="mx-auto grid min-h-[calc(100dvh-4rem)] w-full max-w-5xl content-center justify-center justify-items-center gap-8 px-4 py-8 lg:grid-cols-2 sm:px-6">
      <div className="w-full max-w-lg">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-primary">VisionTrack AI · Secure access</p>
        <h1 className="mt-3 text-3xl font-bold sm:text-4xl">{t("Command access", "الدخول إلى مركز القيادة")}</h1>
        <p className="mt-3 max-w-md text-sm leading-6 text-muted-foreground">
          {t("Use an account to access case records, hardware alerts, and human review tools.", "استخدم حسابًا للوصول إلى ملفات الحالات وتنبيهات الأجهزة وأدوات المراجعة البشرية.")}
        </p>
        <p className="mt-6 flex items-start gap-2 text-xs leading-5 text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" />
          {t("Demo records are fictional. Every hardware match remains subject to human review.", "السجلات التجريبية خيالية. تخضع كل المطابقات الواردة من الأجهزة للمراجعة البشرية.")}
        </p>
      </div>

      <Panel className="w-full max-w-lg p-5 sm:p-7">
        <div className="mb-5 flex gap-2 border-b border-border pb-3">
          <button className={`font-mono text-xs uppercase tracking-wider ${mode === "login" ? "text-primary" : "text-muted-foreground"}`} onClick={() => { setMode("login"); setError(""); }}>{t("Sign in", "تسجيل الدخول")}</button>
          <span className="text-muted-foreground">/</span>
          <button className={`font-mono text-xs uppercase tracking-wider ${mode === "register" ? "text-primary" : "text-muted-foreground"}`} onClick={() => { setMode("register"); setError(""); }}>{t("Create guardian account", "إنشاء حساب وليّ أمر")}</button>
        </div>
        <form className="space-y-4" onSubmit={submit}>
          {mode === "register" && (
            <label className="block space-y-1.5 text-xs text-muted-foreground">
              <span>{t("Name", "الاسم")}</span>
              <input className={inputClass} autoComplete="name" required minLength={2} maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
          )}
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            <span>{t("Email", "البريد الإلكتروني")}</span>
            <input className={inputClass} type="email" autoComplete="email" required maxLength={255} value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            <span>{t("Password", "كلمة المرور")}</span>
            <input className={inputClass} type="password" autoComplete={mode === "register" ? "new-password" : "current-password"} required minLength={8} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          {error && <p role="alert" className="border border-det-red/40 bg-det-red/10 px-3 py-2 text-sm text-det-red">{error}</p>}
          <Btn className="w-full justify-center" disabled={busy}>
            {busy ? t("Please wait…", "يرجى الانتظار…") : mode === "login" ? t("Sign in", "تسجيل الدخول") : t("Create account", "إنشاء الحساب")}
            <ArrowRight className="h-4 w-4" />
          </Btn>
        </form>

        {mode === "login" && (
          <div className="mt-6 space-y-2 border-t border-border pt-4">
            <p className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{t("Demo access", "حسابات تجريبية")}</p>
            <div className="grid gap-2 lg:grid-cols-2">
              <button disabled={busy} onClick={() => void demoLogin("admin@visiontrackai.site", "Admin@123")} className="border border-primary/40 px-3 py-2 text-start text-xs hover:bg-primary/10">
                <span className="block font-semibold text-foreground">{t("Admin demo", "المشرف")}</span>
                <span className="font-mono text-[10px] text-muted-foreground">admin@visiontrackai.site</span>
              </button>
              <button disabled={busy} onClick={() => void demoLogin("guardian@visiontrackai.site", "User@123")} className="border border-border px-3 py-2 text-start text-xs hover:bg-secondary">
                <span className="block font-semibold text-foreground">{t("Guardian demo", "وليّ الأمر")}</span>
                <span className="font-mono text-[10px] text-muted-foreground">guardian@visiontrackai.site</span>
              </button>
            </div>
          </div>
        )}
        <p className="mt-5 text-center text-xs text-muted-foreground">
          <Link to="/" className="hover:text-primary">{t("Return to the public site", "العودة إلى الموقع")}</Link>
        </p>
      </Panel>
    </section>
  );
}
