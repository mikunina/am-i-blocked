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
 *   7. r.jina.ai rendered page         — Jina's own IP pool, positive-only
 *   8. allorigins proxy → web_profile_info
 *   9. codetabs proxy → web_profile_info
 *  10. allorigins /get + corsproxy.io  — two more independent egress IPs
 */

const IG_APP_ID = "936619743392459";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
  "Instagram 273.0.0.16.70 (iPhone15,2; iOS 17_5_1; en_US; en-US; scale=3.00; 1290x2796; 470085518)";
const ANDROID_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)";
const FBSEARCH_DOC_ID = "26347858941511777";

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
    .replace(/&#41;/g, ")");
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
  | { kind: "found"; profile: IgProfile; rich: boolean; via: string }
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
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: host.startsWith("www") ? "wpi:www" : "wpi:i.instagram",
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
        return {
          kind: "found",
          profile,
          rich: profileRichness(profile) >= 4,
          via: "usernameinfo",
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
      return {
        kind: "found",
        profile,
        rich: profileRichness(profile) >= 4,
        via: `fbsearch-${style}`,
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
      via: "html-ogcounts",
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
      via: "html-embedded-json",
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
      via: "html-ogimage",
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
        via: "html-ldjson",
      };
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
/* Strategies 7-11: renderer + public CORS proxies (positive-only —    */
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
/* Orchestration — first rich found wins; sparse founds are kept and   */
/* enriched by later strategies; clean JSON negatives win immediately. */
/* ------------------------------------------------------------------ */

async function lookup(username: string): Promise<Probe> {
  const started = Date.now();
  const budget = () => GLOBAL_BUDGET_MS - (Date.now() - started);
  let best: IgProfile | null = null;
  let bestScore = 0;
  let bestVia = "unknown";

  const consider = (p: Probe): Probe | null => {
    if (p.kind === "found") {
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

  // 7: r.jina.ai — renders from Jina's own IP pool (positive-only).
  if (budget() > 1800) {
    const p = await probeViaJina(username, budget());
    const final = consider(p);
    if (final) return final;
  }

  // 8-11: public proxies as the last net (positive-only). The /get variant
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
