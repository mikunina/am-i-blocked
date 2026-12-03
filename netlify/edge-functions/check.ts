/**
 * "Am I Blocked?" — verdict engine v3, running as a Netlify EDGE function.
 *
 * Why edge instead of the Next.js Node API route?
 * Netlify's Node functions all egress from a small set of AWS IP ranges that
 * Instagram aggressively rate-limits. Edge Functions run on Netlify's CDN
 * edge nodes (Deno), whose egress IPs are region-dependent: a visitor from
 * Algiers egresses from a European POP, a visitor from New York from a US
 * POP. Same strategy chain, far healthier and more diverse IP pool.
 *
 * Evidence rules (learned the hard way):
 *  - Instagram serves a GENERIC profile shell (default og:image, title
 *    "Instagram") to datacenter IPs for ANY path — real or fake. So a bare
 *    og:image or a placeholder avatar is NOT evidence of existence.
 *  - Real per-user evidence is: og:description with the
 *    "N Followers, M Following, K Posts - See Instagram ... (@user)" pattern
 *    where @user matches the requested username; a real (non-placeholder)
 *    og:image; ld+json Person data naming the exact user; or embedded
 *    edge_followed_by JSON. Anything less is treated as a wall.
 *  - A positive is trusted. A negative is only trusted from clean JSON
 *    verdicts (JSON 404 / JSON 200 without a user block), never from HTML.
 *
 * Chain (first definitive answer wins; sparse answers are enriched):
 *   1. web_profile_info (www)          — richest JSON
 *   2. web_profile_info (i.instagram)  — same API, second host
 *   3. usernameinfo (app-style)        — mobile API surface
 *   4. fbsearch doc_id via graphql     — anonymous search (app style)
 *   5. fbsearch (web headers)          — same query, browser style
 *   6. profile HTML og/ld+json/embedded JSON — evidence-graded
 *   7. allorigins proxy → web_profile_info
 *   8. codetabs proxy → web_profile_info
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
const NEGATIVE_TTL_MS = 45 * 1000;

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
/* Evidence helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Instagram substitutes a generic placeholder picture when it does not want
 * to render real profile data (datacenter shells, shadowbanned profiles).
 * Those carry zero information and must be treated as "no avatar".
 */
function isPlaceholderAvatar(url: string): boolean {
  return (
    /static\.cdninstagram\.com\/rsrc\.php/.test(url) ||
    /\/rsrc\.php\//.test(url) ||
    /44884218_345702102883012_2720146383765480960_n/.test(url) ||
    /63384342_325822658054082_5328769052586299392_n/.test(url)
  );
}

function cleanAvatar(url: string | null | undefined): string | null {
  if (!url) return null;
  return isPlaceholderAvatar(url) ? null : url;
}

/** "123M" → 123000000, "4,567" → 4567, "1.2K" → 1200, "3.4m" → 3400000 */
function parseSocialNum(raw: string): number {
  const s = raw.trim().replace(/,/g, "");
  const m = /^([\d.]+)\s*([KMBkmb])?$/.exec(s);
  if (!m) return 0;
  const base = parseFloat(m[1]);
  if (!Number.isFinite(base)) return 0;
  const suffix = (m[2] ?? "").toUpperCase();
  const mult = suffix === "K" ? 1_000 : suffix === "M" ? 1_000_000 : suffix === "B" ? 1_000_000_000 : 1;
  return Math.round(base * mult);
}

const FOLLOWER_PATTERN =
  /([\d,.]+\s*[KMBkmb]?)\s*[Ff]ollowers?,\s*([\d,.]+\s*[KMBkmb]?)\s*[Ff]ollowing,\s*([\d,.]+\s*[KMBkmb]?)\s*[Pp]osts?/;

const AT_USER_PATTERN = /\(@([A-Za-z0-9._]{1,30})\)/;

function metaContent(html: string, property: string): string | null {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']*)["']`
  );
  const m = re.exec(html);
  if (m) return decodeEntities(m[1]);
  // content-first attribute order
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${property}["']`
  );
  const m2 = re2.exec(html);
  return m2 ? decodeEntities(m2[1]) : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'");
}

/** og:title looks like "Name (@user) • Instagram photos and videos" */
function fullNameFromOgTitle(title: string, username: string): string {
  const idx = title.toLowerCase().indexOf(`(@${username.toLowerCase()})`);
  if (idx > 0) return title.slice(0, idx).trim();
  const anyUser = /\s*\(@[A-Za-z0-9._]+\)/.exec(title);
  if (anyUser && anyUser.index > 0) return title.slice(0, anyUser.index).trim();
  const m = /^(.*?)\s*[@•]\s*Instagram/.exec(title);
  return m ? m[1].trim() : "";
}

/* ------------------------------------------------------------------ */
/* Probe results                                                       */
/* ------------------------------------------------------------------ */

type Probe =
  | { kind: "found"; profile: IgProfile; rich: boolean }
  | { kind: "not_found" }
  | { kind: "blocked"; rich?: boolean }
  | { kind: "inconclusive" };

function profileRichness(p: IgProfile): number {
  let score = 0;
  if (p.followers > 0) score += 4;
  if (p.posts > 0) score += 2;
  if (p.following > 0) score += 1;
  if (p.fullName) score += 1;
  if (p.biography) score += 1;
  if (p.avatar) score += 2;
  return score;
}

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("json");
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await res.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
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
  const edgePosts = user.edge_owner_to_timeline_media as { count?: number } | undefined;
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? ""),
    biography: String(user.biography ?? ""),
    avatar: cleanAvatar(
      (user.profile_pic_url_hd as string) || (user.profile_pic_url as string) || null
    ),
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
    avatar: cleanAvatar(
      (user.profile_pic_url_hd as string) || (user.profile_pic_url as string) || null
    ),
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
    avatar: cleanAvatar((user.profile_pic_url as string) || null),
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
    if (!isJson(res)) return { kind: "blocked", rich: false };
    if (res.status === 200) {
      const body = await readJson(res);
      const data = body?.data as { user?: Record<string, unknown> } | undefined;
      if (data?.user) {
        const profile = profileFromWebShape(data.user, username);
        return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
      }
      return { kind: "not_found" };
    }
    if (res.status === 404) return { kind: "not_found" };
    return { kind: "blocked", rich: false };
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
    if (!isJson(res)) return { kind: "blocked", rich: false };
    if (res.status === 200) {
      const body = await readJson(res);
      const user = body?.user as Record<string, unknown> | undefined;
      if (user && user.pk) {
        const profile = profileFromV1Shape(user, username);
        return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
      }
      return { kind: "blocked", rich: false };
    }
    if (res.status === 404) return { kind: "not_found" };
    return { kind: "blocked", rich: false };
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
    if (!isJson(res)) return { kind: "blocked", rich: false };
    if (res.status !== 200) return { kind: "blocked", rich: false };
    const json = await readJson(res);
    const data = json?.data as Record<string, unknown> | undefined;
    if (!data) return { kind: "blocked", rich: false };
    const serp = data.xdt_api__v1__fbsearch__non_profiled_serp as
      | { users?: Array<Record<string, unknown>> }
      | null
      | undefined;
    if (!serp || !Array.isArray(serp.users)) return { kind: "blocked", rich: false };
    const exact = serp.users.find(
      (x) => String(x.username ?? "").toLowerCase() === username.toLowerCase()
    );
    if (exact) {
      const profile = profileFromSearchShape(exact, username);
      return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
    }
    return { kind: "not_found" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 6: profile HTML — evidence-graded                          */
/*                                                                     */
/* The generic datacenter shell carries a default og:image for ANY     */
/* path, so bare og:image is NOT evidence. Only per-user data counts.  */
/* ------------------------------------------------------------------ */

function profileFromHtmlEvidence(
  username: string,
  html: string
): Probe {
  const ogTitle = metaContent(html, "og:title") ?? "";
  const ogDesc = metaContent(html, "og:description") ?? "";
  const ogImage = metaContent(html, "og:image");
  const titleTag = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";

  const combined = `${ogTitle}\n${ogDesc}\n${titleTag}`;
  const ogUserMatch = AT_USER_PATTERN.exec(combined);
  const ogUser = ogUserMatch ? ogUserMatch[1].toLowerCase() : null;

  // Evidence A: follower pattern naming the exact requested user.
  const fp = FOLLOWER_PATTERN.exec(ogDesc);
  if (fp && ogUser === username.toLowerCase()) {
    const profile: IgProfile = {
      username,
      fullName: fullNameFromOgTitle(ogTitle, username),
      biography: "",
      avatar: cleanAvatar(ogImage),
      isPrivate: false,
      isVerified: /\(verified\)|\bVerified\b/.test(ogTitle) || /verified/.test(ogDesc),
      followers: parseSocialNum(fp[1]),
      following: parseSocialNum(fp[2]),
      posts: parseSocialNum(fp[3]),
      externalUrl: null,
      category: null,
    };
    return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
  }

  // Evidence A2: embedded profile JSON (older shells) naming the exact user.
  const efb = /"edge_followed_by"\s*:\s*\{\s*"count"\s*:\s*(\d+)/.exec(html);
  const userJson = new RegExp(
    `"username"\\s*:\\s*"${username.replace(/[.]/g, "\\.")}"`,
    "i"
  ).test(html);
  if (efb && userJson) {
    const fullNameM = new RegExp(
      `"full_name"\\s*:\\s*"([^"]{0,80})"`
    ).exec(html);
    const picM = /"profile_pic_url(?:_hd)?"\s*:\s*"([^"]+)"/.exec(html);
    const profile: IgProfile = {
      username,
      fullName: fullNameM ? fullNameM[1] : "",
      biography: "",
      avatar: cleanAvatar(picM ? picM[1] : null),
      isPrivate: /"is_private"\s*:\s*true/.test(html),
      isVerified: /"is_verified"\s*:\s*true/.test(html),
      followers: Number(efb[1]),
      following: 0,
      posts: 0,
      externalUrl: null,
      category: null,
    };
    return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
  }

  // Evidence B: a real (non-placeholder) og:image — only Instagram renders
  // the actual profile photo when the profile page truly exists.
  if (ogImage && !isPlaceholderAvatar(ogImage)) {
    const profile: IgProfile = {
      username,
      fullName: fullNameFromOgTitle(ogTitle, username),
      biography: "",
      avatar: ogImage,
      isPrivate: false,
      isVerified: false,
      followers: 0,
      following: 0,
      posts: 0,
      externalUrl: null,
      category: null,
    };
    return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
  }

  // Evidence C: schema.org Person data naming the exact user.
  if (/"@type"\s*:\s*"Person"/.test(html)) {
    const altM = /"alternateName"\s*:\s*"?@?([A-Za-z0-9._]{1,30})"?/.exec(html);
    if (altM && altM[1].toLowerCase() === username.toLowerCase()) {
      const nameM = /"@type"\s*:\s*"Person"[\s\S]{0,400}?"name"\s*:\s*"([^"]{0,80})"/.exec(html);
      const profile: IgProfile = {
        username,
        fullName: nameM ? nameM[1] : "",
        biography: "",
        avatar: null,
        isPrivate: false,
        isVerified: false,
        followers: 0,
        following: 0,
        posts: 0,
        externalUrl: null,
        category: null,
      };
      return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
    }
  }

  // Generic shell with placeholder/default data → zero evidence.
  return { kind: "blocked", rich: false };
}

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
    if (res.status !== 200) return { kind: "blocked", rich: false };
    const html = await res.text();
    return profileFromHtmlEvidence(username, html);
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
  proxyBase:
    | "https://api.allorigins.win/raw?url="
    | "https://api.codetabs.com/v1/proxy?quest=",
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
    if (!res.ok || !isJson(res)) return { kind: "blocked", rich: false };
    const body = await readJson(res);
    const data = body?.data as { user?: Record<string, unknown> } | undefined;
    if (data?.user) {
      const profile = profileFromWebShape(data.user, username);
      return { kind: "found", profile, rich: profileRichness(profile) >= 4 };
    }
    return { kind: "blocked", rich: false };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Orchestration — first rich found wins; sparse founds are kept and   */
/* enriched by later strategies; clean JSON negatives win immediately. */
/* ------------------------------------------------------------------ */

async function lookup(username: string): Promise<Probe> {
  const started = Date.now();
  const budget = () => GLOBAL_BUDGET_MS - (Date.now() - started);
  let best: IgProfile | null = null;
  let bestScore = 0;

  const consider = (p: Probe): Probe | null => {
    if (p.kind === "found") {
      const score = p.rich ? profileRichness(p.profile) : 0;
      if (p.rich) return p; // rich found — final answer
      if (!best || score > bestScore) {
        best = p.profile;
        bestScore = score;
      }
    }
    return null;
  };

  // 1-2: the richest source first, on both hosts.
  for (const host of ["www.instagram.com", "i.instagram.com"] as const) {
    if (budget() <= 1500) break;
    const p = await probeWebProfileInfo(host, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 3: mobile API surface (different throttle pool).
  if (budget() > 1500) {
    const p = await probeUsernameInfo(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 4-5: anonymous GraphQL search, two request styles. The app style often
  // answers with a per-window rate limit (401) — worth one quick retry.
  for (const style of ["app", "web"] as const) {
    if (budget() <= 1500) break;
    let p = await probeFbSearch(username, style, budget());
    if (p.kind === "blocked" && style === "app" && budget() > 2400) {
      await sleep(450);
      p = await probeFbSearch(username, "app", budget());
    }
    const final = consider(p);
    if (final) return final;
  }

  // 6: HTML evidence — per-user data only (see evidence rules above).
  if (budget() > 1500) {
    const p = await probeHtml(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 7-8: public proxies as the last net (positive-only).
  for (const proxyBase of [
    "https://api.allorigins.win/raw?url=",
    "https://api.codetabs.com/v1/proxy?quest=",
  ] as const) {
    if (budget() <= 1800) break;
    const p = await probeViaProxy(proxyBase, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  if (best) return { kind: "found", profile: best, rich: false };
  return { kind: "blocked", rich: false };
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
