/**
 * "Am I Blocked?" — verdict engine, running as a Netlify EDGE function.
 *
 * Why edge instead of the Next.js Node API route?
 * Netlify's Node functions all egress from a small set of AWS IP ranges that
 * Instagram aggressively rate-limits. Edge Functions run on Netlify's CDN
 * edge nodes (Deno), whose egress IPs are region-dependent: a visitor from
 * Algiers egresses from a European POP, a visitor from New York from a US
 * POP. Same strategy chain, far healthier and more diverse IP pool.
 *
 * The engine walks a chain of independent public sources and takes the first
 * definitive answer:
 *
 *   1. web_profile_info (www)          — richest JSON
 *   2. web_profile_info (i.instagram)  — same API, second host
 *   3. usernameinfo (app-style)        — mobile API surface
 *   4. fbsearch doc_id via graphql     — anonymous search (app style)
 *   5. fbsearch doc_id (web headers)   — same query, browser style
 *   6. profile HTML og:image / ld+json — positive-only signal
 *   7. allorigins proxy → web_profile_info
 *   8. codetabs proxy → web_profile_info
 *
 * A positive ("profile is visible") is always trusted. A negative ("no such
 * profile") is only trusted from clean JSON verdicts, never from walls.
 */

const IG_APP_ID = "936619743392459";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
  "Instagram 273.0.0.16.70 (iPhone15,2; iOS 17_5_1; en_US; en-US; scale=3.00; 1290x2796; 470085518)";
const ANDROID_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)";
const FBSEARCH_DOC_ID = "26347858941511777";

const GLOBAL_BUDGET_MS = 9200;
const POSITIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 45 * 1000; // rate_limited answers: short cache so reloads don't burn the IP more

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

type CheckStatus = "found" | "not_found" | "invalid" | "rate_limited" | "error";

type CachedPayload =
  | { status: "found"; profile: IgProfile }
  | { status: "not_found" }
  | { status: "rate_limited"; message: string };

const cache = new Map<
  string,
  { at: number; payload: CachedPayload; ttl: number }
>();

function getCached(key: string): CachedPayload | null {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.payload;
  if (hit) cache.delete(key);
  return null;
}

function setCached(key: string, payload: CachedPayload) {
  if (cache.size > 500) cache.clear();
  const negative = payload.status === "rate_limited";
  cache.set(key, {
    at: Date.now(),
    payload,
    ttl: negative ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS,
  });
}

/** Manual abort helper (AbortSignal.timeout is not guaranteed in every edge runtime). */
function timeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.max(1200, ms));
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

/** Accepts "@name", "name", or a full instagram.com URL, returns a clean username. */
function extractUsername(raw: string): string {
  let u = raw.trim();
  u = u.replace(/^https?:\/\/(www\.|m\.)?instagram\.com\//i, "");
  u = u.replace(/[?#].*$/, "").replace(/\/+$/, "");
  u = u.replace(/^@+/, "");
  return u.trim();
}

function isValidUsername(u: string): boolean {
  return /^[A-Za-z0-9._]{1,30}$/.test(u);
}

/* ------------------------------------------------------------------ */
/* Probe results                                                       */
/* ------------------------------------------------------------------ */

type Probe =
  | { kind: "found"; profile: IgProfile }
  | { kind: "not_found" }
  | { kind: "blocked" }
  | { kind: "inconclusive" };

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("json");
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await res.json();
    return body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function profileFromWebShape(
  user: Record<string, unknown>,
  fallbackName: string
): IgProfile {
  const edgeFollowers = user.edge_followed_by as { count?: number } | undefined;
  const edgeFollowing = user.edge_follow as { count?: number } | undefined;
  const edgePosts = user.edge_owner_to_timeline_media as
    | { count?: number }
    | undefined;
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? ""),
    biography: String(user.biography ?? ""),
    avatar:
      (user.profile_pic_url_hd as string) || (user.profile_pic_url as string) || null,
    isPrivate: Boolean(user.is_private),
    isVerified: Boolean(user.is_verified),
    followers: edgeFollowers?.count ?? 0,
    following: edgeFollowing?.count ?? 0,
    posts: edgePosts?.count ?? 0,
    externalUrl: (user.external_url as string) || null,
    category: (user.category_name as string) || null,
  };
}

function profileFromV1Shape(
  user: Record<string, unknown>,
  fallbackName: string
): IgProfile {
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? ""),
    biography: String(user.biography ?? ""),
    avatar:
      (user.profile_pic_url_hd as string) || (user.profile_pic_url as string) || null,
    isPrivate: Boolean(user.is_private),
    isVerified: Boolean(user.is_verified),
    followers: num(user.follower_count),
    following: num(user.following_count),
    posts: num(user.media_count),
    externalUrl: (user.external_url as string) || null,
    category: (user.category as string) || (user.category_name as string) || null,
  };
}

function profileFromSearchShape(
  user: Record<string, unknown>,
  fallbackName: string
): IgProfile {
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? ""),
    biography: "",
    avatar: (user.profile_pic_url as string) || null,
    isPrivate: Boolean(user.is_private),
    isVerified: Boolean(user.is_verified),
    followers: num(user.follower_count),
    following: 0,
    posts: 0,
    externalUrl: null,
    category: null,
  };
}

/* ------------------------------------------------------------------ */
/* Strategies 1-2: web_profile_info on both hosts                      */
/* ------------------------------------------------------------------ */

async function probeWebProfileInfo(
  host: string,
  username: string,
  budgetMs: number
): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `https://${host}/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
      {
        headers: {
          "x-ig-app-id": IG_APP_ID,
          "User-Agent": CHROME_UA,
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `https://www.instagram.com/${username}/`,
        },
        signal: t.signal,
      }
    );
    // Instagram answers with an HTML wall when the endpoint/IP is throttled —
    // that is NOT the same as "username does not exist" (which is JSON 404).
    if (!isJson(res)) return { kind: "blocked" };
    if (res.status === 200) {
      const body = await readJson(res);
      const data = body?.data as { user?: Record<string, unknown> } | undefined;
      if (data?.user) {
        return { kind: "found", profile: profileFromWebShape(data.user, username) };
      }
      // JSON 200 without a user block → username does not exist
      return { kind: "not_found" };
    }
    if (res.status === 404) return { kind: "not_found" };
    return { kind: "blocked" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 3: usernameinfo via the mobile API surface                 */
/* ------------------------------------------------------------------ */

async function probeUsernameInfo(
  username: string,
  budgetMs: number
): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `https://i.instagram.com/api/v1/users/${encodeURIComponent(username)}/usernameinfo/`,
      {
        headers: {
          "User-Agent": ANDROID_UA,
          "X-IG-App-Locale": "en_US",
          "X-IG-Device-Locale": "en_US",
          "X-IG-Mapped-Locale": "en_US",
          "Accept-Language": "en-US",
          "X-FB-HTTP-Engine": "Liger",
          "X-FB-Client-IP": "True",
          "X-FB-Server-Cluster": "True",
        },
        signal: t.signal,
      }
    );
    if (!isJson(res)) return { kind: "blocked" };
    if (res.status === 200) {
      const body = await readJson(res);
      const user = body?.user as Record<string, unknown> | undefined;
      if (user && user.pk) {
        return { kind: "found", profile: profileFromV1Shape(user, username) };
      }
      // 200 without a user object: ambiguous throttling message — not a negative.
      return { kind: "blocked" };
    }
    if (res.status === 404) return { kind: "not_found" };
    return { kind: "blocked" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategies 4-5: fbsearch doc_id via the GraphQL endpoint            */
/* ------------------------------------------------------------------ */

async function probeFbSearch(
  username: string,
  style: "app" | "web",
  budgetMs: number
): Promise<Probe> {
  const body = new URLSearchParams({
    variables: JSON.stringify({ hasQuery: true, query: username }),
    doc_id: FBSEARCH_DOC_ID,
    server_timestamps: "true",
  });
  const headers: Record<string, string> =
    style === "app"
      ? {
          "User-Agent": IPHONE_UA,
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.8",
          Referer: "https://www.instagram.com/",
          "Content-Type": "application/x-www-form-urlencoded",
        }
      : {
          "User-Agent": CHROME_UA,
          "X-IG-App-ID": IG_APP_ID,
          "X-ASBD-ID": "129477",
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://www.instagram.com/",
          Origin: "https://www.instagram.com",
          "Content-Type": "application/x-www-form-urlencoded",
        };
  const t = timeout(budgetMs);
  try {
    const res = await fetch("https://www.instagram.com/graphql/query/", {
      method: "POST",
      headers,
      body,
      signal: t.signal,
    });
    if (!isJson(res)) return { kind: "blocked" };
    if (res.status !== 200) return { kind: "blocked" };
    const json = await readJson(res);
    const data = json?.data as Record<string, unknown> | undefined;
    if (!data) return { kind: "blocked" };
    const serp = data.xdt_api__v1__fbsearch__non_profiled_serp as
      | { users?: Array<Record<string, unknown>> }
      | null
      | undefined;
    if (!serp || !Array.isArray(serp.users)) return { kind: "blocked" };
    const exact = serp.users.find(
      (x) => String(x.username ?? "").toLowerCase() === username.toLowerCase()
    );
    if (exact) {
      return { kind: "found", profile: profileFromSearchShape(exact, username) };
    }
    // Clean search result without an exact match → profile is not visible.
    return { kind: "not_found" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 6: profile HTML page (positive-only signal)                */
/* ------------------------------------------------------------------ */

async function probeHtml(username: string, budgetMs: number): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `https://www.instagram.com/${encodeURIComponent(username)}/`,
      {
        headers: {
          "User-Agent": CHROME_UA,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Mode": "navigate",
          "Upgrade-Insecure-Requests": "1",
        },
        signal: t.signal,
      }
    );
    if (res.status !== 200) return { kind: "blocked" };
    const html = await res.text();
    const og = /<meta property="og:image" content="([^"]+)"/.exec(html);
    if (og) {
      // A profile page rendered for logged-out visitors — profile is visible.
      return {
        kind: "found",
        profile: {
          username,
          fullName: "",
          biography: "",
          avatar: og[1],
          isPrivate: false,
          isVerified: false,
          followers: 0,
          following: 0,
          posts: 0,
          externalUrl: null,
          category: null,
        },
      };
    }
    // Some logged-out shells render schema.org Person data without og:image.
    const ld =
      /"@type"\s*:\s*"Person"/.test(html) && /"alternateName"\s*:\s*"@/.test(html);
    if (ld) {
      return {
        kind: "found",
        profile: {
          username,
          fullName: "",
          biography: "",
          avatar: null,
          isPrivate: false,
          isVerified: false,
          followers: 0,
          following: 0,
          posts: 0,
          externalUrl: null,
          category: null,
        },
      };
    }
    return { kind: "blocked" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategies 7-8: public CORS proxies (GET only — never a negative    */
/* verdict; only an explicit found is trusted from them)               */
/* ------------------------------------------------------------------ */

async function probeViaProxy(
  proxyBase: "https://api.allorigins.win/raw?url=" | "https://api.codetabs.com/v1/proxy?quest=",
  username: string,
  budgetMs: number
): Promise<Probe> {
  const target = `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
  const t = timeout(budgetMs);
  try {
    const res = await fetch(proxyBase + encodeURIComponent(target), {
      headers: { Accept: "application/json" },
      signal: t.signal,
    });
    if (!res.ok || !isJson(res)) return { kind: "blocked" };
    const body = await readJson(res);
    const data = body?.data as { user?: Record<string, unknown> } | undefined;
    if (data?.user) {
      return { kind: "found", profile: profileFromWebShape(data.user, username) };
    }
    return { kind: "blocked" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                       */
/* ------------------------------------------------------------------ */

async function lookup(username: string): Promise<Probe> {
  const started = Date.now();
  const budget = () => GLOBAL_BUDGET_MS - (Date.now() - started);

  // 1-2: the richest source first, on both hosts.
  for (const host of ["www.instagram.com", "i.instagram.com"] as const) {
    if (budget() <= 1500) break;
    const p = await probeWebProfileInfo(host, username, budget());
    if (p.kind === "found" || p.kind === "not_found") return p;
  }

  // 3: mobile API surface (different throttle pool).
  if (budget() > 1500) {
    const p = await probeUsernameInfo(username, budget());
    if (p.kind === "found" || p.kind === "not_found") return p;
  }

  // 4-5: anonymous GraphQL search, two request styles.
  for (const style of ["app", "web"] as const) {
    if (budget() <= 1500) break;
    const p = await probeFbSearch(username, style, budget());
    if (p.kind === "found" || p.kind === "not_found") return p;
  }

  // 6: HTML og:image / ld+json — positive-only.
  if (budget() > 1500) {
    const p = await probeHtml(username, budget());
    if (p.kind === "found") return p;
  }

  // 7-8: public proxies as the last net (positive-only).
  for (const proxyBase of [
    "https://api.allorigins.win/raw?url=",
    "https://api.codetabs.com/v1/proxy?quest=",
  ] as const) {
    if (budget() <= 1800) break;
    const p = await probeViaProxy(proxyBase, username, budget());
    if (p.kind === "found") return p;
  }

  // Everything was throttled or unreachable.
  return { kind: "blocked" };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

const RATE_LIMITED_MESSAGE =
  "Instagram is temporarily limiting lookups from this server. Please wait a minute and try again.";

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const raw = url.searchParams.get("username") ?? "";
  const username = extractUsername(raw);

  if (!username || !isValidUsername(username)) {
    return json(
      {
        status: "invalid" as CheckStatus,
        message:
          "Please enter a valid Instagram username (letters, numbers, dots or underscores — max 30 characters).",
      },
      400
    );
  }

  const cacheKey = username.toLowerCase();
  const cached = getCached(cacheKey);
  if (cached) {
    return json(cached, cached.status === "rate_limited" ? 503 : 200);
  }

  const probe = await lookup(username);

  if (probe.kind === "found") {
    const payload: CachedPayload = { status: "found", profile: probe.profile };
    setCached(cacheKey, payload);
    return json(payload, 200);
  }

  if (probe.kind === "not_found") {
    const payload: CachedPayload = { status: "not_found" };
    setCached(cacheKey, payload);
    return json(payload, 200);
  }

  if (probe.kind === "blocked") {
    const payload: CachedPayload = {
      status: "rate_limited",
      message: RATE_LIMITED_MESSAGE,
    };
    setCached(cacheKey, payload);
    return json(payload, 503);
  }

  return json(
    {
      status: "error" as CheckStatus,
      message: "We could not reach Instagram right now. Please try again in a moment.",
    },
    502
  );
}

export const config = { path: "/api/check" };
