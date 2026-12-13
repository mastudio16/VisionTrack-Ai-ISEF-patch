import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Upload, MapPin, Watch, Siren, Check, Search, Trash2 } from "lucide-react";
import { Btn, Panel, SectionHead, inputClass, btnClass } from "@/components/vt/ui";
import {
  getActiveReferencePhotos,
  getCachedDescriptorPaths,
  updateDescriptorManifestHash,
} from "@/lib/faceDescriptorCache";
import { useLang } from "@/lib/i18n";
import { createLocalPhotoDataUrl, useVisionSession } from "@/lib/visionSession";

export const Route = createFileRoute("/registry")({
  staticData: { sitemap: true },
  head: () => ({
    meta: [
      { title: "Voluntary Safe Registry — VisionTrack AI" },
      { name: "description", content: "Families register vulnerable relatives — elderly, autism, Alzheimer's — ahead of time, so a search can start in seconds if they go missing." },
      { property: "og:title", content: "Voluntary Safe Registry — VisionTrack AI" },
      { property: "og:description", content: "Family-managed, consent-based profiles that pre-fill a search case instantly." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Registry,
});

type Prof = { name: string; age: string; type: string; notes: string; places: string[]; band: string };

function Registry() {
  const { t } = useLang();
  const [list, setList] = useState<Prof[]>([{ name: t("Grandfather (demo)", "الجدّ (تجريبي)"), age: "78", type: t("Alzheimer's", "الزهايمر"), notes: t("Walks toward his old neighbourhood.", "يميل إلى السير نحو حيّه القديم."), places: [t("Al Hussein Mosque", "مسجد الحسين"), t("Old home, Shubra", "المنزل القديم بشبرا")], band: "BAND-4F2•" }]);
  const [f, setF] = useState({ name: "", age: "", type: "", notes: "", places: "", band: "", consent: false });
  const [active, setActive] = useState<number | null>(null);
  const add = (e: FormEvent) => {
    e.preventDefault();
    setList((l) => [...l, { ...f, places: f.places.split(",").map((x) => x.trim()).filter(Boolean) }]);
    setF({ name: "", age: "", type: "", notes: "", places: "", band: "", consent: false });
  };
  return (
    <section className="mx-auto w-full max-w-6xl min-w-0 px-4 py-8 sm:px-6 sm:py-16">
      <SectionHead as="h1" tag={t("Safe registry", "السجل الآمن")} title={t("Register before it happens.", "سجّل قبل أن يقع الأمر.")} sub={t("Voluntary and family-managed. If a registered person goes missing, one button opens a ready case.", "تسجيل طوعي تديره الأسرة. إذا فُقد أحد المسجّلين، يكفي زر واحد لفتح حالة جاهزة.")} />
      <CameraReferenceRegistry />
      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title={t("Add a profile", "إضافة ملف")}>
          <form onSubmit={add} className="space-y-3 p-5">
            <label className="flex h-24 cursor-pointer items-center justify-center gap-2 border border-dashed border-border text-sm text-muted-foreground"><Upload className="h-4 w-4" />{t("Upload a recent photo", "ارفع صورة حديثة")}<input type="file" accept="image/*" className="sr-only" /></label>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <input required aria-label={t("Name", "الاسم")} className={inputClass} placeholder={t("Name", "الاسم")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
              <input required aria-label={t("Age", "العمر")} className={inputClass} placeholder={t("Age", "العمر")} value={f.age} onChange={(e) => setF({ ...f, age: e.target.value })} />
            </div>
            <input aria-label={t("Condition (e.g. autism, Alzheimer's)", "الحالة (مثل التوحّد أو الزهايمر)")} className={inputClass} placeholder={t("Condition (e.g. autism, Alzheimer's)", "الحالة (مثل التوحّد أو الزهايمر)")} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })} />
            <textarea aria-label={t("Medical notes and how they behave when lost", "ملاحظات طبية وكيف يتصرف عند الضياع")} className={`${inputClass} h-20`} placeholder={t("Medical notes and how they behave when lost", "ملاحظات طبية وكيف يتصرف عند الضياع")} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
            <input aria-label={t("Familiar / safe places, separated by commas", "أماكن مألوفة أو آمنة، تفصل بينها فواصل")} className={inputClass} placeholder={t("Familiar / safe places, separated by commas", "أماكن مألوفة أو آمنة، تفصل بينها فواصل")} value={f.places} onChange={(e) => setF({ ...f, places: e.target.value })} />
            <input aria-label={t("GPS bracelet ID (optional)", "رقم سوار التتبّع (اختياري)")} className={inputClass} placeholder={t("GPS bracelet ID (optional)", "رقم سوار التتبّع (اختياري)")} value={f.band} onChange={(e) => setF({ ...f, band: e.target.value })} />
            <label htmlFor="registry-consent" className="flex items-start gap-2 text-xs text-muted-foreground"><input id="registry-consent" required type="checkbox" checked={f.consent} onChange={(e) => setF({ ...f, consent: e.target.checked })} className="mt-0.5 accent-[var(--primary)]" />{t("I am the legal guardian and consent to storing this profile. I can delete it at any time.", "أقرّ بأنني الوصي القانوني وأوافق على حفظ هذا الملف، ويحق لي حذفه في أي وقت.")}</label>
            <Btn type="submit">{t("Save profile", "حفظ الملف")}</Btn>
          </form>
        </Panel>
        <div className="space-y-4">
          {list.map((p, k) => (
            <Panel key={k} className="p-5">
              <div className="flex items-center justify-between"><h2 className="font-bold">{p.name} · <span dir="ltr">{p.age}</span></h2><span className="border border-primary/50 px-1.5 font-mono text-[10px] text-primary">{p.type || "—"}</span></div>
              {p.notes && <p className="mt-2 text-sm text-muted-foreground">{p.notes}</p>}
              <ul className="mt-3 flex flex-wrap gap-2 text-xs">{p.places.map((pl) => <li key={pl} className="flex items-center gap-1 border border-border px-2 py-0.5"><MapPin className="h-3 w-3 text-success" />{pl}</li>)}</ul>
              {p.band && <p dir="ltr" className="mt-2 flex items-center gap-1 font-mono text-xs text-muted-foreground"><Watch className="h-3 w-3" />{p.band}</p>}
              {active === k ? (
                <div className="mt-4 flex flex-wrap items-center gap-3 border border-success/50 bg-success/10 p-3 text-sm"><Check className="h-4 w-4 text-success" />{t("Case pre-filled and opened.", "تم تجهيز الحالة وفتحها.")}<Link to="/dashboard/case/$id" params={{ id: "VT-2038" }} className={btnClass("outline", "sm")}>{t("Open case", "فتح الحالة")}</Link></div>
              ) : (
                <Btn size="sm" variant="alert" className="mt-4" onClick={() => setActive(k)}><Siren className="h-3.5 w-3.5" />{t("Activate search", "تفعيل البحث")}</Btn>
              )}
            </Panel>
          ))}
        </div>
      </div>
    </section>
  );
}

type ManifestReference = {
  id: string;
  label: string;
  nameAr?: string;
  age?: number;
  location?: string;
  locationAr?: string;
  roleOrNotes?: string;
  notes?: string;
  consentGranted: boolean;
  optInVerified?: boolean;
  consentTimestamp: string;
  photos: string[];
  activePhotos?: string[];
  custom?: boolean;
};

function CameraReferenceRegistry() {
  const { t } = useLang();
  const isMountedRef = useRef(false);
  const customProfiles = useVisionSession((state) => state.profiles);
  const upsertProfile = useVisionSession((state) => state.upsertProfile);
  const removeProfile = useVisionSession((state) => state.removeProfile);
  const [seededProfiles, setSeededProfiles] = useState<ManifestReference[]>([]);
  const [cachedPhotoPaths, setCachedPhotoPaths] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [label, setLabel] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetch("/enrolled/manifest.json", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`Reference manifest unavailable (${response.status}).`);
        return response.json();
      })
      .then((manifest: { profiles?: Array<{
        subjectId?: string;
        id?: string;
        label?: string;
        subjectName?: string;
        nameAr?: string;
        age?: number;
        location?: string;
        locationAr?: string;
        roleOrNotes?: string;
        notes?: string;
        consentGranted?: boolean;
        optInVerified?: boolean;
        consentTimestamp?: string;
        enrolledAt?: string;
        activePhotos?: unknown;
        photos?: unknown;
      }> }) => {
        if (!active) return;
        const parsed = (manifest.profiles ?? []).map((profile) => ({
          id: String(profile.subjectId ?? profile.id ?? "UNKNOWN"),
          label: String(profile.label ?? profile.subjectName ?? "Opt-In Profile"),
          ...(profile.nameAr ? { nameAr: String(profile.nameAr) } : {}),
          ...(typeof profile.age === "number" ? { age: profile.age } : {}),
          ...(profile.location ? { location: String(profile.location) } : {}),
          ...(profile.locationAr ? { locationAr: String(profile.locationAr) } : {}),
          ...(profile.roleOrNotes ? { roleOrNotes: String(profile.roleOrNotes) } : {}),
          ...(profile.notes ? { notes: String(profile.notes) } : {}),
          consentGranted: profile.consentGranted === true,
          optInVerified: profile.optInVerified === true || profile.consentGranted === true,
          consentTimestamp: String(profile.consentTimestamp ?? profile.enrolledAt ?? ""),
          photos: Array.isArray(profile.photos) ? profile.photos.map(String) : [],
          ...(Array.isArray(profile.activePhotos) ? { activePhotos: profile.activePhotos.map(String) } : {}),
          custom: false as const,
        }));
        setSeededProfiles(parsed);
      })
      .catch((reason: unknown) => {
        if (!active || !isMountedRef.current || controller.signal.aborted
          || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setError(reason instanceof Error ? reason.message : "Could not load the local reference manifest.");
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const allProfiles = [
      ...seededProfiles,
      ...customProfiles.map((profile) => ({
        id: profile.id,
        photos: profile.photos,
        consentGranted: profile.consentGranted,
        custom: true,
      })),
    ];
    updateDescriptorManifestHash(allProfiles);
    let active = true;
    void getCachedDescriptorPaths(allProfiles.flatMap((profile) => getActiveReferencePhotos(profile)))
      .then((paths) => {
        if (active && isMountedRef.current) setCachedPhotoPaths(paths);
      })
      .catch((reason: unknown) => {
        if (!active || !isMountedRef.current
          || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setError(reason instanceof Error ? reason.message : "Could not read the local descriptor cache.");
      });
    return () => { active = false; };
  }, [customProfiles, seededProfiles]);

  const profiles = useMemo<ManifestReference[]>(() => [
    ...seededProfiles,
    ...customProfiles.map((profile): ManifestReference => profile),
  ].sort((a, b) => {
    const priority = (id: string) => id === "VT-OPT-MN01" ? 0 : id === "VT-OPT-AW02" ? 1 : id === "VT-OPT-YS03" ? 2 : 3;
    return priority(a.id) - priority(b.id);
  }), [customProfiles, seededProfiles]);
  const visible = profiles.filter((profile) => `${profile.id} ${profile.label}`.toLowerCase().includes(filter.toLowerCase()));

  const addPhotoProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!consent || !photo) {
      setError(t("Select a photo and verify opt-in consent before saving.", "اختر صورة وأكّد الموافقة قبل الحفظ."));
      return;
    }
    try {
      const photoData = await createLocalPhotoDataUrl(photo);
      if (!isMountedRef.current) return;
      const now = new Date().toISOString();
      upsertProfile({
        id: `VT-OPT-REG-${Date.now()}`,
        label: label.trim(),
        consentGranted: true,
        consentTimestamp: now,
        photos: [photoData],
        custom: true,
      });
      setLabel("");
      setPhoto(null);
      setConsent(false);
      setError("");
    } catch (reason) {
      if (!isMountedRef.current || (reason instanceof DOMException && reason.name === "AbortError")) return;
      setError(reason instanceof Error ? reason.message : "Could not save this local opt-in profile.");
    }
  };

  return (
    <Panel title={t("Opt-in camera reference dataset · browser-local", "مجموعة مراجع الكاميرا بموافقة · محلية في المتصفح")} className="mb-6">
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(260px,0.7fr)]">
        <div className="min-w-0">
          <label className="mb-3 flex h-9 items-center gap-2 border border-input bg-background px-2">
            <Search className="h-4 w-4 text-muted-foreground" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} className="min-w-0 flex-1 bg-transparent text-sm outline-none" placeholder={t("Search profile ID or name", "ابحث بالاسم أو رقم الملف")} />
            <span className="font-mono text-[10px] text-muted-foreground">{profiles.length}</span>
          </label>
          <ul className="max-h-80 divide-y divide-border overflow-y-auto border border-border">
            {visible.map((profile) => (
              <li key={profile.id} className="flex items-center gap-3 p-2.5">
                {profile.photos[0]
                  ? <img src={profile.photos[0]} alt="" className="h-11 w-11 shrink-0 border border-border object-cover" />
                  : <span className="grid h-11 w-11 shrink-0 place-items-center border border-border font-mono text-[9px] text-muted-foreground">NO PHOTO</span>}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">{profile.label}</div>
                  {profile.nameAr && <div dir="rtl" className="truncate text-xs text-muted-foreground">{profile.nameAr}</div>}
                  <div dir="ltr" className="font-mono text-[10px] text-muted-foreground">{profile.id} · {profile.photos.length} PHOTO{profile.photos.length === 1 ? "" : "S"}</div>
                  {(profile.age !== undefined || profile.location || profile.roleOrNotes) && (
                    <div className="truncate text-[10px] text-muted-foreground">
                      {[profile.age !== undefined ? `${profile.age}` : "", profile.roleOrNotes, profile.location, profile.locationAr].filter(Boolean).join(" · ")}
                    </div>
                  )}
                  {profile.notes && profile.notes !== "None" && <div className="truncate text-[10px] text-muted-foreground">{profile.notes}</div>}
                  <div className="font-mono text-[9px] text-success">{profile.consentGranted && (!("optInVerified" in profile) || profile.optInVerified) ? t("OPT-IN CONSENT VERIFIED", "تم التحقق من الموافقة الاختيارية") : t("CONSENT NOT VERIFIED", "لم يتم التحقق من الموافقة")}</div>
                  <div className={`font-mono text-[9px] ${getActiveReferencePhotos(profile).length > 0 && getActiveReferencePhotos(profile).every((path) => cachedPhotoPaths.has(path)) ? "text-success" : "text-muted-foreground"}`}>
                      {getActiveReferencePhotos(profile).length === 0
                        ? t("NOT IN LIVE MATCH BANK", "غير مضاف إلى قاعدة المطابقة المباشرة")
                        : getActiveReferencePhotos(profile).every((path) => cachedPhotoPaths.has(path))
                          ? t("128-D READY", "جاهز · 128 بُعد")
                          : `${t("128-D INDEX", "فهرسة 128 بُعد")} ${getActiveReferencePhotos(profile).filter((path) => cachedPhotoPaths.has(path)).length}/${getActiveReferencePhotos(profile).length}`}
                  </div>
                </div>
                {("custom" in profile) && profile.custom && (
                  <button aria-label={t("Delete custom profile", "حذف الملف المخصص")} onClick={() => removeProfile(profile.id)} className="p-2 text-muted-foreground hover:text-destructive"><Trash2 className="h-4 w-4" /></button>
                )}
              </li>
            ))}
            {!visible.length && <li className="p-4 text-center text-xs text-muted-foreground">{t("No matching profiles.", "لا توجد ملفات مطابقة.")}</li>}
          </ul>
        </div>
        <form onSubmit={(event) => void addPhotoProfile(event)} className="space-y-3 border border-border bg-background/40 p-3">
          <div className="font-mono text-xs uppercase text-primary">{t("Add local reference", "إضافة مرجع محلي")}</div>
          <input required value={label} onChange={(event) => setLabel(event.target.value)} className={inputClass} placeholder={t("Subject label", "اسم الشخص")} />
          <label className="flex cursor-pointer items-center gap-2 border border-dashed border-border p-3 text-xs text-muted-foreground">
            <Upload className="h-4 w-4" />{photo?.name ?? t("Choose a reference photo", "اختر صورة مرجعية")}
            <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={(event) => setPhoto(event.target.files?.[0] ?? null)} />
          </label>
          <label className="flex items-start gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="mt-0.5 accent-[var(--primary)]" />
            {t("I verified the subject's explicit opt-in consent for local visual similarity review.", "أؤكد موافقة الشخص الصريحة على المراجعة المحلية للتشابه البصري.")}
          </label>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <Btn type="submit" disabled={!consent || !photo}>{t("Save opt-in profile", "حفظ ملف بموافقة")}</Btn>
          <p className="text-[10px] text-muted-foreground">{t("Added photos remain in this browser's local storage; they are not uploaded to a server.", "تبقى الصور في التخزين المحلي لهذا المتصفح ولا تُرفع إلى خادم.")}</p>
        </form>
      </div>
    </Panel>
  );
}
