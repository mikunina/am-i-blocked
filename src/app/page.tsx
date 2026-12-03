"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Search,
  Instagram,
  Lock,
  ShieldCheck,
  Zap,
  Eye,
  EyeOff,
  BadgeCheck,
  Loader2,
  ExternalLink,
  AlertTriangle,
  XCircle,
  CircleHelp,
  UserSearch,
  MessagesSquare,
  MessageCircleDashed,
  UsersRound,
  RotateCcw,
  ChevronRight,
} from "lucide-react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import GithubUploader from "@/components/github-uploader";

type CheckStatus = "found" | "not_found" | "invalid" | "rate_limited" | "error";

interface IgProfile {
  username: string;
  fullName: string;
  biography: string;
  avatar: string | null;
  isPrivate: boolean;
  isVerified: boolean;
  followers: number;
  following: number;
  posts: number;
  externalUrl: string | null;
  category: string | null;
}

interface CheckResult {
  status: CheckStatus;
  profile?: IgProfile;
  message?: string;
}

type FollowUp = "can_see" | "cannot_see" | "not_sure";
type Verdict = "likely_blocked" | "likely_not_blocked" | "inconclusive" | "account_missing";

const nf = new Intl.NumberFormat("en-US");

function computeVerdict(result: CheckResult | null, followUp: FollowUp | null): Verdict | null {
  if (!result) return null;
  if (result.status === "not_found") return "account_missing";
  if (result.status === "found" && followUp) {
    if (followUp === "cannot_see") return "likely_blocked";
    if (followUp === "can_see") return "likely_not_blocked";
    return "inconclusive";
  }
  return null;
}

const VERDICTS: Record<
  Verdict,
  { title: string; tone: "red" | "green" | "amber"; body: string[] }
> = {
  likely_blocked: {
    title: "Verdict: you are very likely blocked",
    tone: "red",
    body: [
      "The account is alive — our neutral, logged-out server can open it just fine. But from YOUR logged-in account it shows “User not found”.",
      "That mismatch is the classic signature of an Instagram block: the profile still exists for everyone except you.",
      "Tip: if the account is private, being blocked also removes you as a follower — you will not see any posts even if you followed them before.",
    ],
  },
  likely_not_blocked: {
    title: "Verdict: you are likely NOT blocked",
    tone: "green",
    body: [
      "You can open the profile from your own account, and it also exists publicly — no mismatch detected.",
      "If the account is private and you can’t see its posts, that only means you are not following them. That is privacy, not a block.",
      "Blocks can also be temporary (restricted accounts). If you still suspect something, use the manual checklist below.",
    ],
  },
  inconclusive: {
    title: "Verdict: we can’t tell from here",
    tone: "amber",
    body: [
      "The account exists publicly, but without checking from your own logged-in account we can’t compare the two views.",
      "Open instagram.com from your app while logged in, then come back and answer the quick question above for a verdict.",
      "You can also use the manual checklist below — it lists the 4 most reliable checks.",
    ],
  },
  account_missing: {
    title: "The account no longer exists publicly",
    tone: "amber",
    body: [
      "We looked the username up from a neutral, logged-out server and found nothing. Important: a block does NOT hide an account from neutral logged-out checks — so this result is usually NOT a block.",
      "The real reason is one of these: the person changed their username, temporarily deactivated the account, deleted it, or Instagram banned it.",
      "Try any old usernames you remember, check your old direct messages (the display name may still be there), or ask a mutual friend to look.",
    ],
  },
};

const TONE_STYLES = {
  red: { box: "bg-[#ffe1e4] border-[#141210]", chip: "bg-[#d92d3f] text-white", icon: <XCircle className="h-6 w-6" /> },
  green: { box: "bg-[#dcf7e7] border-[#141210]", chip: "bg-[#0e9f6e] text-white", icon: <ShieldCheck className="h-6 w-6" /> },
  amber: { box: "bg-[#fff3d6] border-[#141210]", chip: "bg-[#f0a12f] text-[#141210]", icon: <AlertTriangle className="h-6 w-6" /> },
};

export default function Home() {
  const [input, setInput] = useState("");
  const [phase, setPhase] = useState<"idle" | "loading" | "done">("idle");
  const [result, setResult] = useState<CheckResult | null>(null);
  const [followUp, setFollowUp] = useState<FollowUp | null>(null);
  const [avatarError, setAvatarError] = useState(false);
  const [showUploader, setShowUploader] = useState(false);
  const resultRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("upload") === "1") {
      setShowUploader(true);
    }
  }, []);

  const runCheck = useCallback(
    async (raw: string) => {
      const clean = raw.trim().replace(/^@+/, "");
      if (!clean) return;
      setPhase("loading");
      setResult(null);
      setFollowUp(null);
      setAvatarError(false);
      try {
        const res = await fetch(`/api/check?username=${encodeURIComponent(clean)}`);
        const data: CheckResult = await res.json();
        setResult(data);
      } catch {
        setResult({
          status: "error",
          message: "Network error — please check your connection and try again.",
        });
      } finally {
        setPhase("done");
        requestAnimationFrame(() => {
          resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
    },
    []
  );

  const reset = () => {
    setResult(null);
    setFollowUp(null);
    setPhase("idle");
    setInput("");
  };

  const verdict = computeVerdict(result, followUp);
  const loading = phase === "loading";

  if (showUploader) {
    return <GithubUploader onExit={() => setShowUploader(false)} />;
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* ---------------------------------------------------- Header */}
      <header className="sticky top-0 z-40 border-b-[2.5px] border-[#141210] bg-[#ffd1e3]/90 backdrop-blur">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <button onClick={reset} className="flex items-center gap-2.5 cursor-pointer" aria-label="Go to top">
            <span className="h-9 w-9 rounded-lg bg-[#141210] text-[#ff8fb4] flex items-center justify-center">
              <Instagram className="h-5 w-5" aria-hidden="true" />
            </span>
            <span className="font-display text-lg sm:text-xl tracking-tight">Am I Blocked?</span>
          </button>
          <nav className="hidden sm:flex items-center gap-5 text-sm font-bold" aria-label="Main navigation">
            <a href="#how" className="hover:text-[#ff3d7f] transition-colors">How it works</a>
            <a href="#manual" className="hover:text-[#ff3d7f] transition-colors">Checklist</a>
            <a href="#faq" className="hover:text-[#ff3d7f] transition-colors">FAQ</a>
          </nav>
          <Badge className="brut-btn bg-[#ff3d7f] text-white border-[#141210] px-3 py-1 text-xs font-bold rounded-full hidden md:inline-flex">
            100% FREE
          </Badge>
        </div>
      </header>

      <main className="flex-1">
        {/* -------------------------------------------------- Hero */}
        <section className="mx-auto max-w-5xl px-4 sm:px-6 pt-10 sm:pt-16 pb-6 text-center">
          <Badge variant="outline" className="brut-btn bg-[#fff9fc] text-[#141210] px-4 py-1.5 rounded-full text-xs sm:text-sm font-bold gap-2 mb-6">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            No Instagram login required — ever
          </Badge>

          <h1 className="font-hero uppercase leading-[0.95] text-5xl sm:text-7xl md:text-8xl">
            Did someone
            <br />
            <span className="marker-pink">block</span> you on Instagram?
          </h1>

          <p className="mx-auto mt-6 max-w-2xl text-base sm:text-lg font-medium text-[#3f3439]">
            Type any username below. We show you the account’s public profile — then compare
            what a neutral server sees with what <em className="font-bold not-italic underline decoration-[#ff3d7f] decoration-2 underline-offset-4">you</em> see,
            to tell you whether that person blocked you.
          </p>

          {/* Search form */}
          <form
            className="mx-auto mt-8 max-w-xl"
            onSubmit={(e) => {
              e.preventDefault();
              runCheck(input);
            }}
          >
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 font-bold text-lg text-[#6f5963]" aria-hidden="true">
                  @
                </span>
                <Input
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="username, @handle or profile URL"
                  aria-label="Instagram username"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-14 rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] pl-9 pr-4 text-base sm:text-lg font-medium shadow-[4px_4px_0_#141210] focus-visible:ring-[#ff3d7f] focus-visible:ring-offset-0"
                />
              </div>
              <Button
                type="submit"
                disabled={loading || !input.trim()}
                className="brut-btn h-14 rounded-xl bg-[#141210] text-[#ffd1e3] px-7 text-lg font-bold hover:bg-[#141210] gap-2"
              >
                {loading ? (
                  <>
                    <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                    Checking…
                  </>
                ) : (
                  <>
                    <Search className="h-5 w-5" aria-hidden="true" />
                    Check now
                  </>
                )}
              </Button>
            </div>
          </form>

          {/* Example chips */}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-sm">
            <span className="font-bold text-[#6f5963]">Try:</span>
            {["instagram", "cristiano", "natgeo"].map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => {
                  setInput(name);
                  runCheck(name);
                }}
                className="brut-btn rounded-full bg-[#ffc2da] px-4 py-1.5 font-bold text-[#141210] text-sm"
              >
                @{name}
              </button>
            ))}
          </div>

          {/* Trust row */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm font-bold text-[#3f3439]">
            <span className="flex items-center gap-1.5"><Lock className="h-4 w-4" aria-hidden="true" /> No login</span>
            <span className="flex items-center gap-1.5"><ShieldCheck className="h-4 w-4" aria-hidden="true" /> Nothing stored</span>
            <span className="flex items-center gap-1.5"><Zap className="h-4 w-4" aria-hidden="true" /> Instant result</span>
            <span className="flex items-center gap-1.5"><Eye className="h-4 w-4" aria-hidden="true" /> Public data only</span>
          </div>
        </section>

        {/* ------------------------------------------------- Result */}
        <section ref={resultRef} className="mx-auto max-w-3xl px-4 sm:px-6 pb-6 scroll-mt-24" aria-live="polite">
          {loading && (
            <div className="brut-card rounded-2xl p-6 sm:p-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
              <div className="flex items-center gap-4">
                <Loader2 className="h-8 w-8 animate-spin text-[#ff3d7f]" aria-hidden="true" />
                <div>
                  <p className="font-bold text-lg">Asking Instagram from a neutral server…</p>
                  <p className="text-sm text-[#6f5963]">This usually takes 1–3 seconds.</p>
                </div>
              </div>
              <div className="mt-6 space-y-3">
                <div className="h-16 rounded-xl bg-[#ffc2da] animate-pulse" />
                <div className="grid grid-cols-3 gap-3">
                  <div className="h-14 rounded-xl bg-[#ffc2da] animate-pulse" />
                  <div className="h-14 rounded-xl bg-[#ffc2da] animate-pulse" />
                  <div className="h-14 rounded-xl bg-[#ffc2da] animate-pulse" />
                </div>
              </div>
            </div>
          )}

          {!loading && result && (
            <div className="animate-in fade-in slide-in-from-bottom-4 duration-500 space-y-5">
              {/* ---- Error states ---- */}
              {(result.status === "invalid" || result.status === "rate_limited" || result.status === "error") && (
                <div className="brut-card rounded-2xl p-6 sm:p-8 text-center">
                  <AlertTriangle className="h-10 w-10 mx-auto text-[#f0a12f]" aria-hidden="true" />
                  <h2 className="font-display text-xl mt-3">Hmm, we hit a snag</h2>
                  <p className="mt-2 text-[#3f3439] font-medium">{result.message}</p>
                  <Button
                    onClick={() => runCheck(input)}
                    className="brut-btn mt-5 rounded-xl bg-[#141210] text-[#ffd1e3] px-6 py-3 font-bold gap-2"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    Try again
                  </Button>
                </div>
              )}

              {/* ---- Not found ---- */}
              {result.status === "not_found" && (
                <div className="brut-card rounded-2xl p-6 sm:p-8">
                  <div className="flex items-center gap-3">
                    <span className="h-11 w-11 rounded-xl bg-[#f0a12f] text-[#141210] flex items-center justify-center shrink-0">
                      <EyeOff className="h-6 w-6" aria-hidden="true" />
                    </span>
                    <h2 className="font-display text-xl sm:text-2xl">No account found for “{input.replace(/^@+/, "")}”</h2>
                  </div>
                  {(() => {
                    const v = VERDICTS.account_missing;
                    return (
                      <>
                        <div className={`mt-5 rounded-xl border-[2.5px] border-[#141210] ${v.tone === "amber" ? TONE_STYLES.amber.box : ""} p-5`}>
                          <div className="flex items-center gap-2 font-display text-lg">
                            {TONE_STYLES.amber.icon}
                            {v.title}
                          </div>
                          <ul className="mt-3 space-y-2 text-[0.95rem] font-medium leading-relaxed list-disc pl-5">
                            {v.body.map((b, i) => (
                              <li key={i}>{b}</li>
                            ))}
                          </ul>
                        </div>
                        <div className="mt-5 flex flex-wrap gap-3">
                          <Button onClick={reset} className="brut-btn rounded-xl bg-[#141210] text-[#ffd1e3] px-6 py-3 font-bold gap-2">
                            <Search className="h-4 w-4" aria-hidden="true" />
                            Check another username
                          </Button>
                          <a href="#manual" className="brut-btn rounded-xl bg-[#ffc2da] text-[#141210] px-6 py-3 font-bold inline-flex items-center gap-2">
                            See manual checklist
                            <ChevronRight className="h-4 w-4" aria-hidden="true" />
                          </a>
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}

              {/* ---- Found: profile card ---- */}
              {result.status === "found" && result.profile && (
                <>
                  <div className="brut-card rounded-2xl p-6 sm:p-8">
                    <div className="flex flex-col sm:flex-row items-center sm:items-start gap-6">
                      {/* Avatar */}
                      <div className="relative shrink-0">
                        {result.profile.avatar && !avatarError ? (
                          <img
                            src={result.profile.avatar}
                            alt={`Profile picture of ${result.profile.username}`}
                            onError={() => setAvatarError(true)}
                            className="h-28 w-28 rounded-full object-cover border-[2.5px] border-[#141210] bg-[#ffc2da]"
                          />
                        ) : (
                          <div className="h-28 w-28 rounded-full border-[2.5px] border-[#141210] bg-[#ffc2da] flex items-center justify-center font-hero text-4xl">
                            {result.profile.username.charAt(0).toUpperCase()}
                          </div>
                        )}
                        <span className="absolute -bottom-1 -right-1 h-7 w-7 rounded-full bg-[#ff3d7f] border-[2.5px] border-[#141210] flex items-center justify-center" aria-hidden="true">
                          <Instagram className="h-3.5 w-3.5 text-white" />
                        </span>
                      </div>

                      {/* Identity */}
                      <div className="text-center sm:text-left flex-1 min-w-0">
                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
                          <h2 className="font-display text-2xl truncate max-w-full">
                            {result.profile.fullName || result.profile.username}
                          </h2>
                          {result.profile.isVerified && (
                            <BadgeCheck className="h-6 w-6 text-[#ff3d7f] shrink-0" aria-label="Verified account" />
                          )}
                        </div>
                        <p className="text-[#6f5963] font-bold text-lg">@{result.profile.username}</p>
                        <div className="mt-2 flex flex-wrap items-center justify-center sm:justify-start gap-2">
                          <Badge className={result.profile.isPrivate
                            ? "brut-btn bg-[#fff3d6] text-[#141210] border-[#141210] rounded-full px-3 py-1 text-xs font-bold gap-1"
                            : "brut-btn bg-[#dcf7e7] text-[#141210] border-[#141210] rounded-full px-3 py-1 text-xs font-bold gap-1"}>
                            {result.profile.isPrivate ? <EyeOff className="h-3 w-3" aria-hidden="true" /> : <Eye className="h-3 w-3" aria-hidden="true" />}
                            {result.profile.isPrivate ? "Private account" : "Public account"}
                          </Badge>
                          {result.profile.category && (
                            <Badge variant="outline" className="rounded-full px-3 py-1 text-xs font-bold border-[#141210]">
                              {result.profile.category}
                            </Badge>
                          )}
                        </div>
                        {result.profile.biography && (
                          <p className="mt-3 text-sm sm:text-base font-medium whitespace-pre-line text-[#3f3439] max-h-32 overflow-y-auto thin-scroll">
                            {result.profile.biography}
                          </p>
                        )}
                        <a
                          href={`https://www.instagram.com/${result.profile.username}/`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mt-4 inline-flex items-center gap-1.5 font-bold text-[#ff3d7f] hover:underline underline-offset-4"
                        >
                          Open on Instagram
                          <ExternalLink className="h-4 w-4" aria-hidden="true" />
                        </a>
                      </div>
                    </div>

                    {/* Stats */}
                    <div className="mt-6 grid grid-cols-3 gap-3">
                      {[
                        { label: "Posts", value: result.profile.posts },
                        { label: "Followers", value: result.profile.followers },
                        { label: "Following", value: result.profile.following },
                      ].map((s) => (
                        <div key={s.label} className="rounded-xl border-[2.5px] border-[#141210] bg-[#ffe9f2] p-3 sm:p-4 text-center">
                          <p className="font-hero text-3xl sm:text-4xl leading-none">{nf.format(s.value)}</p>
                          <p className="mt-1 text-xs sm:text-sm font-bold text-[#6f5963] uppercase tracking-wide">{s.label}</p>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* ---- Follow-up question ---- */}
                  <div className="brut-card rounded-2xl p-6 sm:p-8">
                    <h3 className="font-display text-lg sm:text-xl flex items-center gap-2">
                      <CircleHelp className="h-6 w-6 text-[#ff3d7f]" aria-hidden="true" />
                      One quick question — then you get the verdict
                    </h3>
                    <p className="mt-2 font-medium text-[#3f3439]">
                      A block only hides an account <em className="not-italic font-bold">from you</em>, not from everyone. So open{" "}
                      <span className="font-bold">instagram.com/{result.profile.username}</span> in your Instagram app while
                      logged into <em className="not-italic font-bold">your</em> account. What do you see?
                    </p>
                    <div className="mt-4 grid gap-3 sm:grid-cols-3">
                      <button
                        type="button"
                        onClick={() => setFollowUp("can_see")}
                        className={`brut-btn rounded-xl px-4 py-3.5 text-left text-sm font-bold min-h-[44px] ${followUp === "can_see" ? "bg-[#141210] text-[#ffd1e3]" : "bg-[#fff9fc] text-[#141210]"}`}
                      >
                        <Eye className="h-4 w-4 inline mr-1.5" aria-hidden="true" />
                        Their profile loads normally
                      </button>
                      <button
                        type="button"
                        onClick={() => setFollowUp("cannot_see")}
                        className={`brut-btn rounded-xl px-4 py-3.5 text-left text-sm font-bold min-h-[44px] ${followUp === "cannot_see" ? "bg-[#141210] text-[#ffd1e3]" : "bg-[#fff9fc] text-[#141210]"}`}
                      >
                        <EyeOff className="h-4 w-4 inline mr-1.5" aria-hidden="true" />
                        “User not found” error
                      </button>
                      <button
                        type="button"
                        onClick={() => setFollowUp("not_sure")}
                        className={`brut-btn rounded-xl px-4 py-3.5 text-left text-sm font-bold min-h-[44px] ${followUp === "not_sure" ? "bg-[#141210] text-[#ffd1e3]" : "bg-[#fff9fc] text-[#141210]"}`}
                      >
                        <CircleHelp className="h-4 w-4 inline mr-1.5" aria-hidden="true" />
                        I’m not sure / can’t check
                      </button>
                    </div>

                    {/* ---- Verdict ---- */}
                    {verdict && VERDICTS[verdict] && (
                      <div className={`mt-5 rounded-xl border-[2.5px] border-[#141210] p-5 animate-in fade-in slide-in-from-bottom-2 duration-300 ${TONE_STYLES[VERDICTS[verdict].tone].box}`}>
                        <div className="flex items-center gap-2 font-display text-lg">
                          {TONE_STYLES[VERDICTS[verdict].tone].icon}
                          {VERDICTS[verdict].title}
                        </div>
                        <ul className="mt-3 space-y-2 text-[0.95rem] font-medium leading-relaxed list-disc pl-5">
                          {VERDICTS[verdict].body.map((b, i) => (
                            <li key={i}>{b}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>

                  <div className="text-center">
                    <Button onClick={reset} variant="outline" className="brut-btn rounded-xl bg-[#fff9fc] text-[#141210] px-6 py-3 font-bold gap-2 border-[#141210]">
                      <RotateCcw className="h-4 w-4" aria-hidden="true" />
                      Check another username
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {/* -------------------------------------------- How it works */}
        <section id="how" className="mx-auto max-w-5xl px-4 sm:px-6 py-12 sm:py-16 scroll-mt-20">
          <h2 className="font-display text-3xl sm:text-4xl text-center">How it works</h2>
          <p className="mt-3 text-center font-medium text-[#3f3439] max-w-2xl mx-auto">
            Three steps. No app permissions, no password, no risk.
          </p>
          <div className="mt-8 grid gap-5 md:grid-cols-3">
            {[
              {
                icon: <UserSearch className="h-7 w-7" />,
                step: "1",
                title: "Type the username",
                text: "Enter the username, @handle, or paste their profile URL. The lookup works on any public account.",
              },
              {
                icon: <Eye className="h-7 w-7" />,
                step: "2",
                title: "We look from the outside",
                text: "A neutral, logged-out server fetches the account’s public profile — exactly what any stranger can see.",
              },
              {
                icon: <ShieldCheck className="h-7 w-7" />,
                step: "3",
                title: "Compare & get the verdict",
                text: "You answer one quick question about what YOU see in your app. A mismatch between the two views is the classic block signature.",
              },
            ].map((s) => (
              <div key={s.step} className="brut-card brut-card-hover rounded-2xl p-6">
                <div className="flex items-center gap-3">
                  <span className="h-12 w-12 rounded-xl bg-[#141210] text-[#ff8fb4] flex items-center justify-center shrink-0">{s.icon}</span>
                  <span className="font-hero text-5xl leading-none">STEP {s.step}</span>
                </div>
                <h3 className="mt-4 font-bold text-lg">{s.title}</h3>
                <p className="mt-2 text-sm font-medium text-[#3f3439] leading-relaxed">{s.text}</p>
              </div>
            ))}
          </div>
        </section>

        {/* --------------------------------------- Manual checklist */}
        <section id="manual" className="mx-auto max-w-5xl px-4 sm:px-6 py-12 sm:py-16 scroll-mt-20">
          <div className="brut-card rounded-2xl p-6 sm:p-10 bg-[#ffe9f2]">
            <h2 className="font-display text-3xl sm:text-4xl text-center">The 4-step manual checklist</h2>
            <p className="mt-3 text-center font-medium text-[#3f3439] max-w-2xl mx-auto">
              These in-app checks, combined with our public lookup, give you the most reliable answer possible — without any shady third-party app.
            </p>
            <div className="mt-8 grid gap-5 sm:grid-cols-2">
              {[
                {
                  icon: <UserSearch className="h-6 w-6" />,
                  title: "Search inside the Instagram app",
                  text: "Logged into your account, search their exact username in the app’s search bar. Seeing “User not found” — while our tool above still finds the account — is the strongest block signal.",
                },
                {
                  icon: <MessagesSquare className="h-6 w-6" />,
                  title: "Open your old direct messages",
                  text: "If a past conversation exists but their name now shows as “Instagram user” with a blank avatar, the account may have blocked you or been deactivated.",
                },
                {
                  icon: <MessageCircleDashed className="h-6 w-6" />,
                  title: "Check comments and tags",
                  text: "Find a mutual friend’s post where they commented or were tagged. If their handle appears but their profile won’t open for you, that points to a block.",
                },
                {
                  icon: <UsersRound className="h-6 w-6" />,
                  title: "Ask a friend to check",
                  text: "Have a friend open the profile from their own account. If they can see it and you can’t, you have your answer confirmed from two independent sides.",
                },
              ].map((c) => (
                <div key={c.title} className="rounded-xl border-[2.5px] border-[#141210] bg-[#fff9fc] p-5 brut-card-hover">
                  <div className="flex items-center gap-2.5">
                    <span className="h-10 w-10 rounded-lg bg-[#ff3d7f] text-white flex items-center justify-center shrink-0">{c.icon}</span>
                    <h3 className="font-bold text-base sm:text-lg">{c.title}</h3>
                  </div>
                  <p className="mt-3 text-sm font-medium text-[#3f3439] leading-relaxed">{c.text}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* --------------------------------------------------- FAQ */}
        <section id="faq" className="mx-auto max-w-3xl px-4 sm:px-6 py-12 sm:py-16 scroll-mt-20">
          <h2 className="font-display text-3xl sm:text-4xl text-center">Frequently asked questions</h2>
          <Accordion type="single" collapsible className="mt-8 brut-card rounded-2xl px-5 sm:px-7 py-2">
            <AccordionItem value="q1">
              <AccordionTrigger className="font-bold text-base sm:text-lg">Is this tool really free?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                Yes — completely free, with no usage limits on normal human use. There is no account to create and no paywall hiding the verdict.
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="q2">
              <AccordionTrigger className="font-bold text-base sm:text-lg">Do I ever need to enter my Instagram password?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                Never. This tool only reads public data and never asks you to log in. Any website or “app” that requests your Instagram password to tell you who blocked you is a phishing scam — leave immediately and change your password.
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="q3">
              <AccordionTrigger className="font-bold text-base sm:text-lg">How does the block verdict actually work?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                Instagram blocks are personal: a blocked account disappears only for the person who is blocked — everyone else (including our neutral logged-out server) still sees it. So we fetch the profile from the outside, then you tell us what your own logged-in account sees. If the account is alive outside but invisible to you, that mismatch is the classic block signature. It is an evidence-based estimate, not an official Instagram answer.
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="q4">
              <AccordionTrigger className="font-bold text-base sm:text-lg">Can it open private profiles or show hidden photos?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                No. Only public information is shown: profile picture, name, bio, follower counts and similar public fields. Private posts remain private, and that will not change. Tools claiming to reveal private photos are scams.
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="q5">
              <AccordionTrigger className="font-bold text-base sm:text-lg">Why do I sometimes see “temporarily limited”?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                Instagram rate-limits anonymous public lookups. When that happens, the tool tells you instead of showing wrong data. Wait about a minute and try again — results are cached briefly, so repeated checks are fast.
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="q6">
              <AccordionTrigger className="font-bold text-base sm:text-lg">Is this tool affiliated with Instagram or Meta?</AccordionTrigger>
              <AccordionContent className="font-medium text-[#3f3439]">
                No. This is an independent, unofficial tool. It reads only public profile data, stores nothing about you, and is not endorsed by or connected to Instagram, Inc. or Meta Platforms in any way.
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </section>
      </main>

      {/* -------------------------------------------------- Footer */}
      <footer className="mt-auto border-t-[2.5px] border-[#141210] bg-[#141210] text-[#ffd1e3]">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 py-8 pb-[max(2rem,env(safe-area-inset-bottom))]">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <span className="h-8 w-8 rounded-lg bg-[#ffd1e3] text-[#141210] flex items-center justify-center">
                <Instagram className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="font-display text-lg">Am I Blocked?</span>
            </div>
            <nav className="flex flex-wrap justify-center gap-x-5 gap-y-2 text-sm font-bold" aria-label="Footer navigation">
              <a href="#how" className="hover:text-white transition-colors">How it works</a>
              <a href="#manual" className="hover:text-white transition-colors">Checklist</a>
              <a href="#faq" className="hover:text-white transition-colors">FAQ</a>
              <button
                onClick={() => setShowUploader(true)}
                className="underline underline-offset-4 hover:text-white transition-colors"
              >
                Deploy helper
              </button>
            </nav>
          </div>
          <p className="mt-6 text-xs leading-relaxed text-[#d9a8bf] text-center sm:text-left">
            Am I Blocked? is an independent tool for viewing publicly available Instagram profile data. It is not affiliated with, endorsed by, or connected to Instagram, Inc. or Meta Platforms. All data shown comes from public sources; nothing you type here is stored, and no Instagram login is ever requested. Block verdicts are evidence-based estimates, not official Instagram records.
          </p>
        </div>
      </footer>
    </div>
  );
}
