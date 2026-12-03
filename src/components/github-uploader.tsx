"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import {
  ArrowLeft,
  CheckCircle2,
  CloudUpload,
  Github,
  KeyRound,
  Loader2,
  ShieldCheck,
  XCircle,
} from "lucide-react";

type LogEntry = { ok: boolean; text: string };

const GH_HEADERS = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

async function ghFetch(token: string, url: string, init?: RequestInit) {
  const res = await fetch(`https://api.github.com${url}`, {
    ...init,
    headers: { ...GH_HEADERS(token), ...(init?.headers ?? {}) },
  });
  return res;
}

export default function GithubUploader({ onExit }: { onExit: () => void }) {
  const [owner, setOwner] = useState("mikunina");
  const [repo, setRepo] = useState("am-i-blocked");
  const [branch, setBranch] = useState("main");
  const [token, setToken] = useState("");
  const [zipFileCount, setZipFileCount] = useState<number | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const [progress, setProgress] = useState(0);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const logRef = useRef<HTMLDivElement | null>(null);

  const addLog = (ok: boolean, text: string) =>
    setLogs((l) => [...l, { ok, text }]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs]);

  // Load and parse the bundled project zip on mount
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/project.zip");
        if (!res.ok) throw new Error(`fetch failed: ${res.status}`);
        const zip = await JSZip.loadAsync(await res.arrayBuffer());
        const files = Object.keys(zip.files).filter(
          (n) => !zip.files[n].dir && !n.startsWith("__MACOSX")
        );
        setZipFileCount(files.length);
      } catch {
        setZipError(
          "تعذر تحميل حزمة المشروع من هذا الرابط. استعمل رابط المعاينة في هذه المحادثة."
        );
      }
    })();
  }, []);

  const tokenLooksValid = useMemo(
    () => token.trim().length > 20,
    [token]
  );

  async function run() {
    if (!tokenLooksValid || running) return;
    setRunning(true);
    setDone(false);
    setLogs([]);
    setProgress(0);
    try {
      // 0) verify token + repo access
      addLog(true, `التحقق من الوصول إلى ${owner}/${repo}…`);
      const check = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}`);
      if (check.status === 401) throw new Error("الرمز غير صالح — تأكد من نسخه كاملاً.");
      if (check.status === 403) throw new Error("الرمز لا يملك صلاحية الوصول لهذا المستودع (Contents).");
      if (check.status === 404) throw new Error(`المستودع ${owner}/${repo} غير موجود أو الرمز لا يشمله.`);
      if (!check.ok) throw new Error(`GitHub رد بالكود ${check.status}`);
      addLog(true, "تم التحقق ✓");

      // 1) load zip
      addLog(true, "تحميل حزمة المشروع…");
      const res = await fetch("/project.zip");
      if (!res.ok) throw new Error("تعذر تحميل /project.zip من هذا الخادم");
      const zip = await JSZip.loadAsync(await res.arrayBuffer());
      const paths = Object.keys(zip.files).filter(
        (n) => !zip.files[n].dir && !n.startsWith("__MACOSX")
      );
      addLog(true, `سيُرفع ${paths.length} ملفاً (يشمل مجلدي src و public بكل محتوياتهما)`);

      // 2) create blobs (chunks of 5)
      const treeItems: { path: string; mode: string; type: string; sha: string }[] = [];
      let doneCount = 0;
      for (let i = 0; i < paths.length; i += 5) {
        const chunk = paths.slice(i, i + 5);
        const results = await Promise.all(
          chunk.map(async (path) => {
            const content = await zip.files[path].async("base64");
            const blobRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/blobs`, {
              method: "POST",
              body: JSON.stringify({ content, encoding: "base64" }),
            });
            if (!blobRes.ok) {
              const t = await blobRes.text();
              throw new Error(`فشل رفع الملف ${path} (${blobRes.status}): ${t.slice(0, 120)}`);
            }
            const blob = (await blobRes.json()) as { sha: string };
            treeItems.push({ path, mode: "100644", type: "blob", sha: blob.sha });
            doneCount += 1;
            setProgress(Math.round((doneCount / paths.length) * 100));
            return path;
          })
        );
        for (const p of results) addLog(true, `✓ ${p}`);
      }

      // 3) find current branch head (handle empty repo too)
      const refRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/ref/heads/${branch.trim()}`);
      let baseTreeSha: string | null = null;
      let parentSha: string | null = null;
      let needCreateRef = false;
      if (refRes.ok) {
        const ref = (await refRes.json()) as { object: { sha: string } };
        parentSha = ref.object.sha;
        const commitRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/commits/${parentSha}`);
        if (commitRes.ok) {
          const commit = (await commitRes.json()) as { tree: { sha: string } };
          baseTreeSha = commit.tree.sha;
        }
        addLog(true, `الفرع ${branch.trim()} موجود — سيُضاف commit جديد`);
      } else {
        needCreateRef = true;
        addLog(true, `الفرع ${branch.trim()} غير موجود (مستودع فارغ) — سيُنشأ`);
      }

      // 4) create tree
      const treeRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/trees`, {
        method: "POST",
        body: JSON.stringify({
          tree: treeItems,
          ...(baseTreeSha ? { base_tree: baseTreeSha } : {}),
        }),
      });
      if (!treeRes.ok) throw new Error(`فشل إنشاء الشجرة (${treeRes.status})`);
      const tree = (await treeRes.json()) as { sha: string };

      // 5) create commit
      const commitRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/commits`, {
        method: "POST",
        body: JSON.stringify({
          message: "Add complete project files (src, public, fonts)",
          tree: tree.sha,
          parents: parentSha ? [parentSha] : [],
        }),
      });
      if (!commitRes.ok) throw new Error(`فشل إنشاء الـ commit (${commitRes.status})`);
      const newCommit = (await commitRes.json()) as { sha: string };

      // 6) update branch ref
      if (needCreateRef) {
        const createRefRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/refs`, {
          method: "POST",
          body: JSON.stringify({ ref: `refs/heads/${branch.trim()}`, sha: newCommit.sha }),
        });
        if (!createRefRes.ok) throw new Error(`فشل إنشاء الفرع (${createRefRes.status})`);
      } else {
        const updateRes = await ghFetch(token.trim(), `/repos/${owner.trim()}/${repo.trim()}/git/refs/heads/${branch.trim()}`, {
          method: "PATCH",
          body: JSON.stringify({ sha: newCommit.sha, force: false }),
        });
        if (!updateRes.ok) throw new Error(`فشل تحديث الفرع (${updateRes.status})`);
      }

      setDone(true);
      addLog(true, "تم الرفع بنجاح! 🎉 Netlify سيعيد البناء تلقائياً الآن.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "خطأ غير معروف";
      addLog(false, `✗ ${msg}`);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div dir="rtl" className="min-h-screen flex flex-col bg-background">
      <header className="border-b-[2.5px] border-[#141210] bg-[#141210] text-[#ffd1e3]">
        <div className="mx-auto max-w-2xl px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Github className="h-6 w-6" aria-hidden="true" />
            <span className="font-bold text-lg">مساعد النشر إلى GitHub</span>
          </div>
          <button
            onClick={onExit}
            className="flex items-center gap-1.5 text-sm font-bold underline underline-offset-4"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            رجوع للأداة
          </button>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-2xl px-4 py-8 space-y-5">
        {/* Step 1: token */}
        <section className="brut-card rounded-2xl p-5">
          <h2 className="font-bold text-lg flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-[#ff3d7f]" aria-hidden="true" />
            الخطوة 1 — أنشئ رمز GitHub مؤقتاً (دقيقتان)
          </h2>
          <ol className="mt-3 space-y-2 text-sm font-medium leading-relaxed list-decimal pr-5 text-[#3f3439]">
            <li>
              افتح{" "}
              <a
                href="https://github.com/settings/personal-access-tokens/new"
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold text-[#ff3d7f] underline underline-offset-4"
              >
                صفحة إنشاء الرمز (اضغط هنا)
              </a>{" "}
              وسجّل دخولك.
            </li>
            <li>Token name: اكتب <span className="font-bold">netlify fix</span> — Expiration: اتركه كما هو.</li>
            <li>
              Repository access: اختر <span className="font-bold">Only select repositories</span> وحدد{" "}
              <span className="font-bold" dir="ltr">mikunina/am-i-blocked</span>.
            </li>
            <li>
              Permissions ← Repository permissions ← <span className="font-bold">Contents</span> ← اجعلها{" "}
              <span className="font-bold">Read and write</span>.
            </li>
            <li>اضغط Generate token ثم انسخ الرمز (يبدأ بـ github_pat_).</li>
          </ol>
          <p className="mt-3 text-xs font-bold text-[#6f5963] flex items-start gap-1.5">
            <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            الرمز يُستخدم مباشرة من متصفحك إلى GitHub فقط — لا يُخزَّن ولا يُرسل لأي جهة أخرى.
            يمكنك حذفه من GitHub فور انتهاء الرفع.
          </p>
        </section>

        {/* Step 2: form */}
        <section className="brut-card rounded-2xl p-5">
          <h2 className="font-bold text-lg flex items-center gap-2">
            <CloudUpload className="h-5 w-5 text-[#ff3d7f]" aria-hidden="true" />
            الخطوة 2 — الصق الرمز وابدأ الرفع
          </h2>

          {zipError && (
            <p className="mt-3 text-sm font-bold text-[#d92d3f]">{zipError}</p>
          )}
          {zipFileCount !== null && (
            <p className="mt-3 text-sm font-bold text-[#0e9f6e]">
              الحزمة جاهزة — سيُرفع {zipFileCount} ملفاً بما فيها مجلدا src و public كاملين.
            </p>
          )}

          <div className="mt-4 grid gap-3">
            <label className="text-sm font-bold">
              الرمز (Token)
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="github_pat_…"
                dir="ltr"
                className="mt-1 w-full h-12 rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] px-4 font-medium"
              />
            </label>
            <div className="grid grid-cols-3 gap-2">
              <label className="text-xs font-bold">
                المستخدم
                <input
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                  dir="ltr"
                  className="mt-1 w-full h-11 rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] px-3 font-medium text-sm"
                />
              </label>
              <label className="text-xs font-bold">
                المستودع
                <input
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                  dir="ltr"
                  className="mt-1 w-full h-11 rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] px-3 font-medium text-sm"
                />
              </label>
              <label className="text-xs font-bold">
                الفرع
                <input
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  dir="ltr"
                  className="mt-1 w-full h-11 rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] px-3 font-medium text-sm"
                />
              </label>
            </div>
          </div>

          <button
            onClick={run}
            disabled={running || !tokenLooksValid || zipFileCount === null}
            className="brut-btn mt-4 w-full h-14 rounded-xl bg-[#141210] text-[#ffd1e3] text-lg font-bold flex items-center justify-center gap-2"
          >
            {running ? (
              <>
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                جارٍ الرفع… {progress}%
              </>
            ) : (
              <>
                <CloudUpload className="h-5 w-5" aria-hidden="true" />
                ابدأ الرفع الآن
              </>
            )}
          </button>

          {running && (
            <div className="mt-3 h-3 rounded-full border-[2px] border-[#141210] bg-[#ffbed6] overflow-hidden">
              <div
                className="h-full bg-[#ff3d7f] transition-all duration-300"
                style={{ width: `${progress}%` }}
              />
            </div>
          )}
        </section>

        {/* Step 3: log */}
        {(logs.length > 0 || done) && (
          <section className="brut-card rounded-2xl p-5">
            <h2 className="font-bold text-lg">سجل العملية</h2>
            {done && (
              <div className="mt-3 rounded-xl border-[2.5px] border-[#141210] bg-[#dcf7e7] p-4">
                <p className="font-bold flex items-center gap-2">
                  <CheckCircle2 className="h-5 w-5 text-[#0e9f6e]" aria-hidden="true" />
                  تم رفع كل الملفات إلى GitHub بنجاح!
                </p>
                <p className="mt-2 text-sm font-medium text-[#3f3439]">
                  Netlify سيعيد البناء تلقائياً خلال لحظات (ساعة تبني الموقع في Netlify ← Deploys).
                  وبعد دقيقتين إلى ثلاثة سيصبح موقعك حياً على الرابط المخصص لك.
                </p>
                <p className="mt-2 text-xs font-bold text-[#6f5963]">
                  نصيحة أمنية: احذف الرمز الآن من صفحة GitHub ← Tokens.
                </p>
              </div>
            )}
            <div
              ref={logRef}
              dir="ltr"
              className="mt-3 max-h-64 overflow-y-auto thin-scroll rounded-xl border-[2.5px] border-[#141210] bg-[#141210] text-[#ffd1e3] p-3 font-mono text-xs space-y-1"
            >
              {logs.map((l, i) => (
                <p key={i} className={l.ok ? "text-[#ffb0cc]" : "text-[#ff8a8a] flex items-start gap-1"}>
                  {l.ok ? l.text : (
                    <>
                      <XCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{l.text.replace(/^✗ /, "")}</span>
                    </>
                  )}
                </p>
              ))}
            </div>
          </section>
        )}
      </main>

      <footer className="mt-auto border-t-[2.5px] border-[#141210] bg-[#141210] text-[#ffd1e3] py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <p className="text-center text-xs font-bold">
          Am I Blocked? — أداة النشر المباشر من الهاتف
        </p>
      </footer>
    </div>
  );
}
