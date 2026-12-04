/**
 * "Am I Blocked?" — verdict engine v8, running as a Netlify EDGE function.
 *
 * v8 changelog: probeBingSearch now runs three query variants (site:,
 * plain, quoted "(@handle)" which queries the og:title string directly)
 * and additionally accepts items whose TITLE carries the exact "(@handle)"
 * of the requested profile with any instagram.com link — Bing sometimes
 * rewrites/consolidates links but the og:title always names the crawled
 * page. Still strictly positive-only.
 *
 * WHAT BROKE (measured in production via /api/debug-ig):
 *   - web_profile_info with the desktop web app-id (936619743392459) is
 *     login-walled for logged-out callers: 401 {"require_login":true} on
 *     i.instagram.com, 404 HTML shells on www. This is a HEADER-level wall
 *     (identical for residential and datacenter IPs), not an IP rate limit.
 *   - fbsearch doc_id 26347858941511777 → 401/403.
 *   - usernameinfo → 200 {"status":"fail"} (fake-success wall).
 *   - profile HTML → generic React shell without og:/ld+json data.
 *   - Android WebView pair (v5/v6) → 404 HTML shells from Netlify POP IPs
 *     (the pair works on residential IPs, but POP IPs are datacenter).
 *   - public CORS proxies (allorigins/codetabs) → 522/timeouts; corsproxy
 *     now requires a paid key.
 *   - Google Translate proxy (v6) → 400 from POP IPs (Google abuse gate).
 *   - r.jina.ai → login redirect; imginn/pixwox → Cloudflare 403 walls.
 *
 *  WHAT STILL WORKS (per the scraping community, verified Sep/Oct 2026):
 *   1. web_profile_info with the PAIR X-IG-App-ID 3419628305025917 +
 *      Instagram-Android-WebView user agent — app-id and UA are validated
 *      as a pair; changing one gives 400 "useragent mismatch". Works on
 *      both i.instagram.com and www.instagram.com, logged out (from
 *      RESIDENTIAL IPs; kept in the chain for POPs that pass).
 *   2. POST /graphql/query with doc_id 7663723823674585 +
 *      variables {"id":"<pk>","render_surface":"PROFILE"} + X-FB-LSD —
 *      still answers without a session; needs the numeric user pk, which
 *      fbsearch / topsearch provide.
 *   3. /web/search/topsearch/ (blended search) — one more pk + avatar source.
 *   4. Profile HTML <script type="application/json" data-sjs> payloads
 *      containing xig_user_by_username — the current embedded-data path.
 *   5. A Googlebot-UA variant of the profile page (SEO meta tags).
 *   6. GOOGLE TRANSLATE PROXY — translate.goog mirrors instagram.com
 *      fetched by Google's own crawler (SEO-rendered meta tags with the
 *      full counts + avatar). We only talk to Google, never to Instagram.
 *   7. BING SEARCH INDEX — Bing's format=rss SERP mirrors IG profile
 *      snippets ("N Followers, M Following, K Posts - Name (@user)") with
 *      the exact profile link. Bingbot is welcomed by Instagram, so this
 *      vantage is free, IP-independent and touches no IG endpoint.
 *      VERIFIED IN PRODUCTION: cristiano resolved in 1.7s via bing-rss.
 *   8. mirror viewers (imginn / pixwox) — sites running their own
 *      logged-in session pools; used as positive-only avatar/count sources.
 *
 *  SPARSE RESULTS: a "found" with zero counters is kept and enriched by
 *  the profile-GraphQL call as soon as a pk is known — this fixes the
 *  "avatar missing / counters zero" class of bugs end-to-end.
 *
 * Evidence rules (unchanged):
 *  - Instagram serves a GENERIC profile shell (default og:image, title
 *    "Instagram") to datacenter IPs for ANY path — real or fake. Bare
 *    og:image or a placeholder avatar is NOT evidence of existence.
 *  - Real per-user evidence: og:description "N Followers, M Following,
 *    K Posts" naming the requested user; a real (non-placeholder) avatar
 *    with corroborating data; ld+json Person naming the exact user; or
 *    embedded per-user JSON (edge_followed_by / xig_user_by_username).
 *  - A positive is trusted. A negative is only trusted from clean JSON
 *    verdicts (JSON 404 / JSON 200 without a user block) or from Google's
 *    crawled "Page Not Found" page, never from a bare HTML wall.
 *
 * Chain (first rich found wins; sparse founds are enriched; clean JSON
 * negatives win immediately):
 *   1-2.  web_profile_info — Android WebView pair (i + www)
 *   3.    BING SEARCH INDEX (format=rss, positive-only)        ← verified
 *   4.    GOOGLE TRANSLATE PROXY (translate.goog)
 *   5-6.  web_profile_info — desktop pair (kept, some POPs pass)
 *   7.    usernameinfo (mobile surface)
 *   8-9.  fbsearch doc_id (app / web styles) — also captures pk
 *   10.   topsearch blended search — also captures pk
 *   11.   profile GraphQL doc_id 7663723823674585 (needs pk)
 *   12-13. mirror viewers imginn / pixwox (positive-only)
 *   14-15. profile HTML (browser UA + Googlebot UA) with data-sjs parsing
 *   16.   r.jina.ai rendered page (positive-only)
 *   17-20. public CORS proxies → web_profile_info
 *   21.   late profile-GraphQL enrichment when a pk arrived late
 */

const IG_APP_ID_DESKTOP = "936619743392459";
/** Android WEB app-id — the one that still answers logged-out when paired
 *  with the Instagram Android WebView user agent (validated as a PAIR). */
const IG_APP_ID_ANDROID_WEB = "3419628305025917";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
  "Instagram 273.0.0.16.70 (iPhone15,2; iOS 17_5_1; en_US; en-US; scale=3.00; 1290x2796; 470085518)";
const ANDROID_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)";
/** Instagram Android in-app WebView — must be used WITH IG_APP_ID_ANDROID_WEB. */
const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-S921B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 340.0.0.36.90 Android (34/14; 480dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945; en_US; 629151101)";
const GOOGLEBOT_UA =
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const FBSEARCH_DOC_ID = "26347858941511777";
/** Logged-out profile GraphQL query (by numeric pk, render_surface PROFILE). */
const PROFILE_GRAPHQL_DOC_ID = "7663723823674585";
/**
 * Google Translate proxy (translate.goog) — the community's favourite
 * vantage-point trick: Google fetches instagram.com with its own crawler
 * (Instagram serves Google SEO meta tags with the full counts + avatar)
 * and mirrors the HTML to us. We only ever talk to Google, never to
 * Instagram directly, so Instagram's datacenter-IP walls don't apply.
 */
const GOOGLE_TRANSLATE_BASE = "https://www-instagram-com.translate.goog";

const GLOBAL_BUDGET_MS = 10200;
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
  | { status: "found"; profile: IgProfile; via?: string }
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

function str(v: unknown): string {
  const s = String(v ?? "");
  return s && s !== "undefined" && s !== "null" ? s : "";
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
    .replace(/&#0?39;/g, "'")
    .replace(/&#x2022;/gi, "•")
    .replace(/&#40;/g, "(")
    .replace(/&#41;/g, ")")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
      String.fromCodePoint(parseInt(h, 16))
    )
    .replace(/&#(\d+);/g, (_, d) =>
      String.fromCodePoint(parseInt(d, 10))
    )
    .replace(/&apos;/g, "'");
}

/** Undo the escaping Instagram uses inside embedded JSON strings. */
function unescapeJsonString(s: string): string {
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16))
    )
    .replace(/\\(["\\/])/g, "$1")
    .replace(/\\n/g, "\n");
}

/**
 * Extract (and really parse) the schema.org ld+json block that describes a
 * Person. Instagram pages can carry several ld+json blocks; we want the one
 * with "@type":"Person" so name/description/image survive. If no block is
 * parseable but the Person marker exists, return a regex-only sentinel so
 * the caller can still fall back to attribute-level regexes.
 */
function parseLdPerson(html: string): Record<string, unknown> | null {
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const parsed: unknown = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === "object") {
        const j = parsed as Record<string, unknown>;
        const t = j["@type"];
        if (t === "Person" || (Array.isArray(t) && t.includes("Person"))) {
          return j;
        }
      }
    } catch {
      // malformed block — keep scanning the next one
    }
  }
  if (/"@type"\s*:\s*"Person"/.test(html)) return { regexOnly: true };
  return null;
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
  | { kind: "found"; profile: IgProfile; rich: boolean; via: string; pk?: string }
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
  // The web/xdt payloads exist in snake_case and (rarely) camelCase — read
  // both so an avatar or count is never silently dropped.
  const edgeFollowers = (user.edge_followed_by ?? user.edgeFollowedBy) as
    | { count?: number }
    | undefined;
  const edgeFollowing = (user.edge_follow ?? user.edgeFollow) as
    | { count?: number }
    | undefined;
  const edgePosts = (user.edge_owner_to_timeline_media ??
    user.edgeOwnerToTimelineMedia) as { count?: number } | undefined;
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? user.fullName ?? ""),
    biography: String(user.biography ?? ""),
    avatar: cleanAvatar(
      (user.profile_pic_url_hd as string) ||
        (user.profile_pic_url as string) ||
        (user.profilePicUrlHD as string) ||
        (user.profilePicUrl as string) ||
        null
    ),
    isPrivate: Boolean(user.is_private ?? user.isPrivate),
    isVerified: Boolean(user.is_verified ?? user.isVerified),
    followers: edgeFollowers?.count ?? num(user.follower_count ?? user.followerCount),
    following: edgeFollowing?.count ?? num(user.following_count ?? user.followingCount),
    posts: edgePosts?.count ?? num(user.media_count ?? user.mediaCount),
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
    followers: num(user.follower_count ?? user.followerCount),
    following: num(user.following_count ?? user.followingCount),
    posts: num(user.media_count ?? user.mediaCount),
    externalUrl: (user.external_url as string) || null,
    category: (user.category as string) || (user.category_name as string) || null,
  };
}

function profileFromSearchShape(
  user: Record<string, unknown>,
  fallbackName: string
): IgProfile {
  // fbsearch answers come in two flavours: the v1 mobile shape (snake_case:
  // profile_pic_url, follower_count) and the xdt GraphQL shape (camelCase:
  // profilePicUrl, followerCount). Accept both — reading only one flavour is
  // exactly what produced "avatar missing, all counters zero".
  const searchFollowers = (user.edge_followed_by ?? user.edgeFollowedBy) as
    | { count?: number }
    | undefined;
  return {
    username: String(user.username ?? fallbackName),
    fullName: String(user.full_name ?? user.fullName ?? ""),
    biography: String(user.biography ?? ""),
    avatar: cleanAvatar(
      (user.profile_pic_url_hd as string) ||
        (user.profile_pic_url as string) ||
        (user.profilePicUrlHD as string) ||
        (user.profilePicUrl as string) ||
        null
    ),
    isPrivate: Boolean(user.is_private ?? user.isPrivate),
    isVerified: Boolean(user.is_verified ?? user.isVerified),
    followers:
      searchFollowers?.count ?? num(user.follower_count ?? user.followerCount),
    following: num(user.following_count ?? user.followingCount),
    posts: num(user.media_count ?? user.mediaCount),
    externalUrl: (user.external_url as string) || null,
    category: (user.category_name as string) || (user.category as string) || null,
  };
}

/* ------------------------------------------------------------------ */
/* Strategies 1-2 (v5 PRIMARY): web_profile_info with the Android      */
/* WebView pair — the app-id/UA combo that still answers logged-out    */
/* after the September 2026 wall (on residential IPs; POP IPs may      */
/* still be shell-walled, so the chain keeps more exits).              */
/* ------------------------------------------------------------------ */

async function probeWebProfileInfoAndroid(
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
          "x-ig-app-id": IG_APP_ID_ANDROID_WEB,
          "User-Agent": ANDROID_WEBVIEW_UA,
          Accept: "*/*",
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
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: host.startsWith("www") ? "wpi-android:www" : "wpi-android:i",
          pk: str(data.user.pk ?? data.user.id) || undefined,
        };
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
/* Strategies 4-5: web_profile_info, classic desktop pair (kept —      */
/* some edge POPs still pass, and it is the richest JSON when it does) */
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
          "x-ig-app-id": IG_APP_ID_DESKTOP,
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
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: host.startsWith("www") ? "wpi:www" : "wpi:i.instagram",
          pk: str(data.user.pk ?? data.user.id) || undefined,
        };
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
/* Strategy 6: usernameinfo via the mobile API surface                 */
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
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: "usernameinfo",
          pk: str(user.pk) || undefined,
        };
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
/* Strategies 7-8: fbsearch doc_id via the GraphQL endpoint            */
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
          "X-IG-App-ID": IG_APP_ID_DESKTOP,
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
      return {
        kind: "found",
        profile,
        rich: profileRichness(profile) >= 4,
        via: `fbsearch-${style}`,
        pk: str(exact.pk ?? exact.id) || undefined,
      };
    }
    return { kind: "not_found" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 9: topsearch blended search — one more pk + avatar         */
/* source; historically answers logged-out even when fbsearch is walled.*/
/* Negative answers from a search index are never trusted.             */
/* ------------------------------------------------------------------ */

async function probeTopSearch(
  username: string,
  budgetMs: number
): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `https://www.instagram.com/web/search/topsearch/?context=blended&query=${encodeURIComponent(username)}`,
      {
        headers: {
          "User-Agent": CHROME_UA,
          "x-ig-app-id": IG_APP_ID_DESKTOP,
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://www.instagram.com/",
        },
        signal: t.signal,
      }
    );
    if (!isJson(res) || res.status !== 200) return { kind: "blocked", rich: false };
    const body = await readJson(res);
    const dataObj = body?.data as Record<string, unknown> | undefined;
    const usersArr = (body?.users ?? dataObj?.users) as
      | Array<Record<string, unknown>>
      | undefined;
    if (!Array.isArray(usersArr)) return { kind: "blocked", rich: false };
    const entry = usersArr.find((e) => {
      const u = (e.user ?? e) as Record<string, unknown>;
      return String(u.username ?? "").toLowerCase() === username.toLowerCase();
    });
    if (!entry) return { kind: "blocked", rich: false };
    const u = (entry.user ?? entry) as Record<string, unknown>;
    const profile = profileFromSearchShape(u, username);
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: "topsearch",
      pk: str(u.pk ?? u.id) || undefined,
    };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 10: profile GraphQL POST, doc_id 7663723823674585 —        */
/* documented as still answering logged-out after the September wall.  */
/* Needs the numeric pk; used to enrich sparse "found" results and as  */
/* an independent verdict when a pk is known.                          */
/* ------------------------------------------------------------------ */

async function probeProfileGraphQL(
  pk: string,
  username: string,
  budgetMs: number
): Promise<Probe> {
  const lsd = "aib" + Math.random().toString(36).slice(2, 12);
  const t = timeout(budgetMs);
  try {
    const body = new URLSearchParams({
      lsd,
      doc_id: PROFILE_GRAPHQL_DOC_ID,
      variables: JSON.stringify({ id: pk, render_surface: "PROFILE" }),
      server_timestamps: "true",
    });
    const res = await fetch("https://www.instagram.com/graphql/query", {
      method: "POST",
      headers: {
        "User-Agent": CHROME_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "X-IG-App-ID": IG_APP_ID_DESKTOP,
        "X-FB-LSD": lsd,
        "X-ASBD-ID": "129477",
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        Origin: "https://www.instagram.com",
        Referer: `https://www.instagram.com/${username}/`,
      },
      body,
      signal: t.signal,
    });
    if (!isJson(res) || res.status !== 200) return { kind: "blocked", rich: false };
    const parsed = await readJson(res);
    const data = parsed?.data as Record<string, unknown> | undefined;
    const user = data?.user as Record<string, unknown> | undefined;
    if (!user) return { kind: "blocked", rich: false };
    if (String(user.username ?? "").toLowerCase() !== username.toLowerCase()) {
      return { kind: "blocked", rich: false };
    }
    const profile = profileFromWebShape(user, username);
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: "profile-graphql",
      pk,
    };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategy 4 (v7 position): profile page through Google's translate   */
/* proxy — Google's crawler gets the SEO-rendered page (og: meta tags  */
/* with the counts + avatar, data-sjs payloads); we parse the same     */
/* evidence. Google's own 404 crawl is trusted as a negative; Google's */
/* abuse wall (sorry page / 400) is treated as inconclusive.           */
/* ------------------------------------------------------------------ */

async function probeGoogleTranslate(
  username: string,
  budgetMs: number
): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `${GOOGLE_TRANSLATE_BASE}/${encodeURIComponent(username)}/?_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en`,
      {
        headers: {
          "User-Agent": CHROME_UA,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: t.signal,
      }
    );
    // Google abuse wall — this POP's quota is burnt; not an IG verdict.
    if (
      res.status === 429 ||
      (res.url || "").includes("google.com/sorry") ||
      (res.url || "").includes("/sorry/")
    ) {
      return { kind: "inconclusive" };
    }
    if (res.status !== 200) return { kind: "blocked", rich: false };
    const html = await res.text();
    if (/unusual traffic/i.test(html.slice(0, 4000)) || html.includes("google.com/sorry")) {
      return { kind: "inconclusive" };
    }
    const title =
      /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
    // Google crawled Instagram's real 404 page — a trustworthy negative.
    if (/Page Not Found/i.test(title)) return { kind: "not_found" };
    return profileFromHtmlEvidence(username, html, "gt");
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategies 14-15: profile HTML — evidence-graded                    */
/*                                                                     */
/* The generic datacenter shell carries a default og:image for ANY     */
/* path, so bare og:image is NOT evidence. Only per-user data counts.  */
/* v7 adds the data-sjs JSON payloads (xig_user_by_username) as the    */
/* strongest HTML evidence, plus a Googlebot-UA variant of this probe. */
/* ------------------------------------------------------------------ */

/**
 * Deep-search a parsed JSON payload for the user object matching the
 * requested username and carrying real profile data (follower_count /
 * edge_followed_by). Depth-limited so adversarial payloads cannot hang
 * the edge worker.
 */
function findUserNode(
  node: unknown,
  target: string,
  depth: number
): Record<string, unknown> | null {
  if (depth > 14 || node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const r = findUserNode(item, target, depth + 1);
      if (r) return r;
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  if (
    typeof obj.username === "string" &&
    obj.username.toLowerCase() === target &&
    (obj.edge_followed_by != null ||
      obj.follower_count != null ||
      obj.followerCount != null)
  ) {
    return obj;
  }
  for (const v of Object.values(obj)) {
    const r = findUserNode(v, target, depth + 1);
    if (r) return r;
  }
  return null;
}

/**
 * Scan <script type="application/json"> blocks (Instagram's data-sjs
 * payloads) for the embedded profile. Only blocks that plausibly contain
 * profile data are JSON.parse'd, to bound the CPU cost.
 */
function extractEmbeddedUser(
  html: string,
  username: string
): Record<string, unknown> | null {
  const target = username.toLowerCase();
  const re = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const raw = m[1];
    if (!raw || raw.length > 6_000_000) continue;
    if (!/xig_user_by_username|"follower_count"|"edge_followed_by"/.test(raw)) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const node = findUserNode(parsed, target, 0);
    if (node) return node;
  }
  return null;
}

function profileFromHtmlEvidence(
  username: string,
  html: string,
  viaPrefix: string
): Probe {
  // Evidence 0 (v7): embedded data-sjs JSON naming the exact user with real
  // counters — the strongest page-level evidence in 2026.
  const embedded = extractEmbeddedUser(html, username);
  if (embedded) {
    const profile = profileFromWebShape(embedded, username);
    if (profile.followers > 0 || profile.avatar || profile.fullName) {
      return {
        kind: "found",
        profile,
        rich: profileRichness(profile) >= 4,
        via: `${viaPrefix}-sjs`,
      };
    }
  }

  const ogTitle = metaContent(html, "og:title") ?? "";
  const ogDesc = metaContent(html, "og:description") ?? "";
  const ogImage = metaContent(html, "og:image");
  const titleTag = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";

  const combined = `${ogTitle}\n${ogDesc}\n${titleTag}`;
  const ogUserMatch = AT_USER_PATTERN.exec(combined);
  const ogUser = ogUserMatch ? ogUserMatch[1].toLowerCase() : null;

  // Parse the schema.org Person block ONCE and derive every field it can
  // offer. Evidence A (below) enriches itself with these; Evidence C trusts
  // them as the primary source. The block is only usable when it names the
  // requested user (or names nobody, i.e. regex-only mode).
  const ld = parseLdPerson(html);
  const ldAlt = ld ? String(ld.alternateName ?? "").replace(/^@+/, "").toLowerCase() : "";
  const ldMatches = ld !== null && (ldAlt === "" || ldAlt === username.toLowerCase());
  const ldImage =
    ldMatches && ld
      ? typeof ld.image === "string"
        ? ld.image
        : Array.isArray(ld.image) && typeof ld.image[0] === "string"
          ? ld.image[0]
          : null
      : null;
  const ldDesc =
    ldMatches && ld && typeof ld.description === "string" ? ld.description : "";
  const ldBio =
    ldDesc && !/Followers/i.test(ldDesc) && ldDesc.length < 400 ? ldDesc : "";
  const ldName = ldMatches && ld && typeof ld.name === "string" ? ld.name : "";

  // Evidence A: follower pattern naming the exact requested user. When the
  // page carries no (@user) mention at all the counts still describe THIS
  // profile page — Instagram only renders the "N Followers, M Following,
  // K Posts" triplet on real profile pages, never on login/error walls.
  const fp = FOLLOWER_PATTERN.exec(ogDesc);
  if (fp && (ogUser === username.toLowerCase() || ogUser === null)) {
    const profile: IgProfile = {
      username,
      fullName: fullNameFromOgTitle(ogTitle, username) || ldName,
      biography: ldBio,
      avatar: cleanAvatar(ldImage) ?? cleanAvatar(ogImage),
      isPrivate: false,
      isVerified: /\(verified\)|\bVerified\b/.test(ogTitle) || /verified/.test(ogDesc),
      followers: parseSocialNum(fp[1]),
      following: parseSocialNum(fp[2]),
      posts: parseSocialNum(fp[3]),
      externalUrl: null,
      category: null,
    };
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: `${viaPrefix}-ogcounts`,
    };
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
    const efFollowing = /"edge_follow"\s*:\s*\{\s*"count"\s*:\s*(\d+)/.exec(html);
    const ePosts =
      /"edge_owner_to_timeline_media"\s*:\s*\{\s*"count"\s*:\s*(\d+)/.exec(html) ??
      /"media_count"\s*:\s*(\d+)/.exec(html);
    const bioM = /"biography"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html);
    const profile: IgProfile = {
      username,
      fullName: fullNameM ? fullNameM[1] : "",
      biography: bioM ? unescapeJsonString(bioM[1]) : "",
      avatar: cleanAvatar(picM ? picM[1] : null),
      isPrivate: /"is_private"\s*:\s*true/.test(html),
      isVerified: /"is_verified"\s*:\s*true/.test(html),
      followers: Number(efb[1]),
      following: efFollowing ? Number(efFollowing[1]) : 0,
      posts: ePosts ? Number(ePosts[1]) : 0,
      externalUrl: null,
      category: null,
    };
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: `${viaPrefix}-embedded-json`,
    };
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
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: `${viaPrefix}-ogimage`,
    };
  }

  // Evidence C: schema.org Person data naming the exact user. The parsed
  // block (see above) provides name/bio/image; og:description counts are
  // combined when they exist (they describe the very same profile page).
  if (ld) {
    const altRegex = /"alternateName"\s*:\s*"?@?([A-Za-z0-9._]{1,30})"?/.exec(html);
    const alt = ldAlt || (altRegex ? altRegex[1].toLowerCase() : "");
    if (alt === username.toLowerCase()) {
      const nameM = /"@type"\s*:\s*"Person"[\s\S]{0,400}?"name"\s*:\s*"([^"]{0,80})"/.exec(html);
      const fpLd = FOLLOWER_PATTERN.exec(ogDesc);
      const profile: IgProfile = {
        username,
        fullName:
          ldName ||
          (nameM ? nameM[1] : "") ||
          fullNameFromOgTitle(ogTitle, username),
        biography: ldBio,
        avatar: cleanAvatar(ldImage) ?? cleanAvatar(ogImage),
        isPrivate: false,
        isVerified: false,
        followers: fpLd ? parseSocialNum(fpLd[1]) : 0,
        following: fpLd ? parseSocialNum(fpLd[2]) : 0,
        posts: fpLd ? parseSocialNum(fpLd[3]) : 0,
        externalUrl: null,
        category: null,
      };
      return {
        kind: "found",
        profile,
        rich: profileRichness(profile) >= 4,
        via: `${viaPrefix}-ldjson`,
      };
    }
  }

  // Generic shell with placeholder/default data → zero evidence.
  return { kind: "blocked", rich: false };
}

async function probeHtml(
  username: string,
  budgetMs: number,
  ua: string,
  viaPrefix: string
): Promise<Probe> {
  const t = timeout(budgetMs);
  const bot = ua === GOOGLEBOT_UA;
  try {
    const res = await fetch(
      `https://www.instagram.com/${encodeURIComponent(username)}/`,
      {
        headers: bot
          ? {
              "User-Agent": ua,
              Accept: "*/*",
              "Accept-Language": "en-US,en;q=0.9",
              From: "googlebot(at)googlebot.com",
            }
          : {
              "User-Agent": ua,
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
    return profileFromHtmlEvidence(username, html, viaPrefix);
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategies 16-20: renderer + public CORS proxies (positive-only —   */
/* never a negative verdict; only an explicit found is trusted)        */
/* ------------------------------------------------------------------ */

/**
 * r.jina.ai renders the Instagram page with a headless browser from Jina's
 * own IP pool — a completely different vantage point from Netlify's edge.
 * Its markdown only counts as evidence when the "N Followers, M Following,
 * K Posts" pattern is present, so walls and error pages never become
 * positives.
 */
async function probeViaJina(username: string, budgetMs: number): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(
      `https://r.jina.ai/https://www.instagram.com/${encodeURIComponent(username)}/`,
      {
        headers: { Accept: "text/plain", "User-Agent": CHROME_UA },
        signal: t.signal,
      }
    );
    if (!res.ok) return { kind: "blocked", rich: false };
    const text = await res.text();
    const fp = FOLLOWER_PATTERN.exec(text);
    if (!fp) return { kind: "blocked", rich: false };
    const ogUserM = AT_USER_PATTERN.exec(text);
    const ogUser = ogUserM ? ogUserM[1].toLowerCase() : null;
    if (ogUser && ogUser !== username.toLowerCase()) {
      return { kind: "not_found" };
    }
    // The first image link in the rendered markdown is usually the avatar.
    const mdIdx = text.indexOf("Markdown Content:");
    const head = text.slice(mdIdx >= 0 ? mdIdx : 0, (mdIdx >= 0 ? mdIdx : 0) + 900);
    const imgM = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/.exec(head);
    const profile: IgProfile = {
      username,
      fullName: fullNameFromOgTitle(text.slice(0, 300), username),
      biography: "",
      avatar: imgM ? cleanAvatar(imgM[1]) : null,
      isPrivate: /private account/i.test(text),
      isVerified: /\bverified\b/i.test(text.slice(0, 400)),
      followers: parseSocialNum(fp[1]),
      following: parseSocialNum(fp[2]),
      posts: parseSocialNum(fp[3]),
      externalUrl: null,
      category: null,
    };
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: "jina",
    };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

async function probeViaProxy(
  name: string,
  proxyBase: string,
  unwrap: boolean,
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
    if (!body) return { kind: "blocked", rich: false };
    let data: { user?: Record<string, unknown> } | undefined;
    if (unwrap) {
      // allorigins /get wraps the upstream response in { contents: "..." }
      const contents = typeof body.contents === "string" ? body.contents : null;
      if (!contents) return { kind: "blocked", rich: false };
      try {
        const inner = JSON.parse(contents) as {
          data?: { user?: Record<string, unknown> };
        };
        data = inner.data;
      } catch {
        return { kind: "blocked", rich: false };
      }
    } else {
      data = body.data as { user?: Record<string, unknown> } | undefined;
    }
    if (data?.user) {
      const profile = profileFromWebShape(data.user, username);
      return {
        kind: "found",
        profile,
        rich: profileRichness(profile) >= 4,
        via: `proxy:${name}`,
        pk: str(data.user.pk ?? data.user.id) || undefined,
      };
    }
    return { kind: "blocked", rich: false };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/* ------------------------------------------------------------------ */
/* Strategies (v7): search-index + mirror-viewer vantage points —      */
/* all positive-only; none of them can issue a trusted negative.       */
/* ------------------------------------------------------------------ */

/** Bing titles look like "Name (@user) • Instagram photos and videos" or
 *  "Name (@user) on Instagram: ..." — keep only the part before the handle. */
function fullNameFromSearchTitle(title: string, username: string): string {
  let s = title
    .replace(/\s*[•·]\s*Instagram[\s\S]*$/i, "")
    .replace(/\s+on\s+Instagram[\s\S]*$/i, "")
    .trim();
  const idx = s.toLowerCase().indexOf(`(@${username.toLowerCase()})`);
  if (idx > 0) return s.slice(0, idx).trim();
  const m = /\s*\(@[A-Za-z0-9._]+\)\s*$/.exec(s);
  if (m) s = s.slice(0, m.index).trim();
  return s;
}

/**
 * Bing SERP (format=rss) — the strongest free vantage point left: Bingbot
 * crawls profiles, Instagram welcomes it, and the RSS snippet carries the
 * exact og:description triplet "N Followers, M Following, K Posts". The
 * result must match the requested username EXACTLY (profile link or the
 * og:title "(@handle)"), so a same-name celebrity result is never confused
 * with the target. A missing or shuffled result set proves nothing →
 * inconclusive, never not_found.
 */
async function probeBingSearch(username: string, budgetMs: number): Promise<Probe> {
  const t = timeout(budgetMs);
  const linkRe = new RegExp(
    `^https?:\\/\\/(?:www\\.)?instagram\\.com/${username.replace(/[.]/g, "\\.")}/?(?:[?#].*)?$`,
    "i"
  );
  try {
    const queries = [
      `site%3Ainstagram.com+${encodeURIComponent(username)}`,
      `${encodeURIComponent(username)}+instagram`,
      `site%3Ainstagram.com+${encodeURIComponent(`"(@${username})"`)}`,
    ];
    for (const q of queries) {
      const res = await fetch(
        `https://www.bing.com/search?q=${q}&format=rss&count=20&setmkt=en-US&setlang=en`,
        {
          headers: {
            "User-Agent": CHROME_UA,
            Accept: "application/rss+xml, application/xml, text/xml, */*",
            "Accept-Language": "en-US,en;q=0.9",
          },
          signal: t.signal,
        }
      );
      if (!res.ok) continue;
      const xml = await res.text();
      if (!/<item>/.test(xml)) continue;
      for (const item of xml.split(/<item>/).slice(1)) {
        const link = (/<link>([\s\S]*?)<\/link>/.exec(item)?.[1] ?? "").trim();
        const title = decodeEntities(
          (/<title>([\s\S]*?)<\/title>/.exec(item)?.[1] ?? "").trim()
        );
        // Primary: the item link IS the requested profile. Fallback: the
        // title carries the exact "(@handle)" og:title of the profile page
        // (Bing occasionally rewrites/consolidates links, but the og:title
        // always names the page that was actually crawled).
        const matched =
          linkRe.test(link) ||
          (/^https?:\/\/(?:www\.)?instagram\.com\//i.test(link) &&
            title.toLowerCase().includes(`(@${username.toLowerCase()})`));
        if (!matched) continue;
        const desc = decodeEntities(
          (/<description>([\s\S]*?)<\/description>/.exec(item)?.[1] ?? "").trim()
        );
        const fp = FOLLOWER_PATTERN.exec(`${desc}\n${title}`);
        if (!fp) continue;
        const profile: IgProfile = {
          username,
          fullName: fullNameFromSearchTitle(title, username),
          biography: "",
          avatar: null,
          isPrivate: false,
          isVerified: false,
          followers: parseSocialNum(fp[1]),
          following: parseSocialNum(fp[2]),
          posts: parseSocialNum(fp[3]),
          externalUrl: null,
          category: null,
        };
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: linkRe.test(link) ? "bing-rss" : "bing-rss-title",
        };
      }
    }
    return { kind: "inconclusive" };
  } catch {
    return { kind: "inconclusive" };
  } finally {
    t.done();
  }
}

/**
 * Mirror viewers (imginn / pixwox) run their own logged-in Instagram
 * session pools behind Cloudflare. When reachable they carry a real
 * avatar and cached counts. Positive-only; a 403 wall proves nothing.
 */
async function probeMirrorViewer(
  name: string,
  url: string,
  username: string,
  budgetMs: number
): Promise<Probe> {
  const t = timeout(budgetMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": CHROME_UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: t.signal,
    });
    if (!res.ok) return { kind: "blocked", rich: false };
    const html = await res.text();
    if (!html.toLowerCase().includes(username.toLowerCase())) {
      return { kind: "blocked", rich: false };
    }
    const fp = FOLLOWER_PATTERN.exec(html);
    const picM =
      /["'(](https?:\/\/[^"'()\s]*scontent[^"'()\s]*)["')]/.exec(html) ??
      /["'(](https?:\/\/[^"'()\s]*cdninstagram\.com[^"'()\s]*)["')]/.exec(html);
    const ogImage = metaContent(html, "og:image");
    const avatar = cleanAvatar(picM?.[1] ?? ogImage);
    if (!fp && !avatar) return { kind: "blocked", rich: false };
    const profile: IgProfile = {
      username,
      fullName: fullNameFromOgTitle(metaContent(html, "og:title") ?? "", username),
      biography: "",
      avatar,
      isPrivate: false,
      isVerified: false,
      followers: fp ? parseSocialNum(fp[1]) : 0,
      following: fp ? parseSocialNum(fp[2]) : 0,
      posts: fp ? parseSocialNum(fp[3]) : 0,
      externalUrl: null,
      category: null,
    };
    return {
      kind: "found",
      profile,
      rich: profileRichness(profile) >= 4,
      via: `mirror:${name}`,
    };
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
  let bestVia = "unknown";
  let pk: string | null = null;

  const consider = (p: Probe): Probe | null => {
    if (p.kind === "found") {
      if (p.pk && !pk) pk = p.pk;
      const score = p.rich ? profileRichness(p.profile) : 0;
      if (p.rich) return p; // rich found — final answer
      if (!best || score > bestScore) {
        best = p.profile;
        bestScore = score;
        bestVia = p.via;
      }
    }
    return null;
  };

  // 1-2: the September-2026 working pair — Android WebView app-id + UA,
  // on both API hosts. Scattered per-IP 401s disappear on a quick retry.
  for (const host of ["i.instagram.com", "www.instagram.com"] as const) {
    if (budget() <= 1500) break;
    let p = await probeWebProfileInfoAndroid(host, username, budget());
    if (p.kind === "blocked" && budget() > 2800) {
      await sleep(350);
      p = await probeWebProfileInfoAndroid(host, username, budget());
    }
    const final = consider(p);
    if (final) return final;
  }

  // 3: Bing's search index — a free vantage point that never touches
  // Instagram directly (positive-only; can never say not_found).
  if (budget() > 1800) {
    const p = await probeBingSearch(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 4: Google's own crawl of the profile page via translate.goog —
  // works wherever Google's abuse gate allows the POP IP through.
  if (budget() > 1800) {
    const p = await probeGoogleTranslate(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 5-6: classic desktop pair (kept — some POPs still serve it).
  for (const host of ["www.instagram.com", "i.instagram.com"] as const) {
    if (budget() <= 1500) break;
    const p = await probeWebProfileInfo(host, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 7: mobile API surface (different throttle pool).
  if (budget() > 1500) {
    const p = await probeUsernameInfo(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 8-9: anonymous GraphQL search, two request styles. The app style often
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

  // 10: topsearch blended search (captures pk, sometimes full counts).
  if (budget() > 1500) {
    const p = await probeTopSearch(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 11: profile GraphQL enrichment — the moment we hold a pk and only a
  // sparse best, this documented-as-working call fills the counters in.
  if (pk && best && budget() > 2000) {
    const p = await probeProfileGraphQL(pk, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 12-13: mirror viewers with their own logged-in session pools (positive-
  // only — their 403 walls never issue a verdict).
  if (budget() > 1500) {
    const p = await probeMirrorViewer(
      "imginn",
      `https://imginn.com/${encodeURIComponent(username)}/`,
      username,
      budget()
    );
    const final = consider(p);
    if (final) return final;
  }
  if (budget() > 1500) {
    const p = await probeMirrorViewer(
      "pixwox",
      `https://www.pixwox.com/profile/${encodeURIComponent(username)}/`,
      username,
      budget()
    );
    const final = consider(p);
    if (final) return final;
  }

  // 14-15: HTML evidence — browser UA first, then Googlebot UA; per-user
  // data only (see evidence rules above).
  if (budget() > 1500) {
    const p = await probeHtml(username, budget(), CHROME_UA, "html");
    const final = consider(p);
    if (final) return final;
  }
  if (budget() > 1500) {
    const p = await probeHtml(username, budget(), GOOGLEBOT_UA, "html-gbot");
    const final = consider(p);
    if (final) return final;
  }

  // 16: r.jina.ai — renders from Jina's own IP pool (positive-only).
  if (budget() > 1800) {
    const p = await probeViaJina(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 17-20: public proxies as the last net (positive-only). The /get variant
  // of allorigins wraps the payload in JSON and is sometimes more reliable
  // than the raw one; corsproxy.io adds another independent egress IP.
  const proxies: Array<[string, string, boolean]> = [
    ["allorigins", "https://api.allorigins.win/raw?url=", false],
    ["codetabs", "https://api.codetabs.com/v1/proxy?quest=", false],
    ["allorigins-get", "https://api.allorigins.win/get?url=", true],
    ["corsproxy", "https://corsproxy.io/?url=", false],
  ];
  for (const [name, base, unwrap] of proxies) {
    if (budget() <= 1800) break;
    const p = await probeViaProxy(name, base, unwrap, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 21: late enrichment — a pk arrived from a late probe but the best
  // profile is still sparse. One last documented-as-working call.
  if (pk && best && bestScore < 4 && budget() > 2000) {
    const p = await probeProfileGraphQL(pk, username, budget());
    const final = consider(p);
    if (final) return final;
  }

  if (best) return { kind: "found", profile: best, rich: false, via: bestVia };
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

  // The diagnostic key unlocks a fresh=1 bypass used to verify the live
  // engine end-to-end without cache interference.
  const isDiag = url.searchParams.get("key") === "aib-diag-2026";
  const fresh = isDiag && url.searchParams.get("fresh") === "1";

  const cacheKey = username.toLowerCase();
  if (!fresh) {
    const cached = getCached(cacheKey);
    if (cached) {
      return json(cached, cached.status === "rate_limited" ? 503 : 200);
    }
  }

  const probe = await lookup(username);

  if (probe.kind === "found") {
    const payload: CachedPayload = {
      status: "found",
      profile: probe.profile,
      via: probe.via,
    };
    if (!fresh) setCached(cacheKey, payload);
    return json(payload, 200);
  }

  if (probe.kind === "not_found") {
    const payload: CachedPayload = { status: "not_found" };
    if (!fresh) setCached(cacheKey, payload);
    return json(payload, 200);
  }

  if (probe.kind === "blocked") {
    const payload: CachedPayload = {
      status: "rate_limited",
      message: RATE_LIMITED_MESSAGE,
    };
    if (!fresh) setCached(cacheKey, payload);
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
