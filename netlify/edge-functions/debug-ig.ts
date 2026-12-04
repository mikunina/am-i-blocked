/**
 * Temporary diagnostic edge function (key-gated) — v3.
 * Two modes:
 *   ?mode=lookup  → calls the REAL /api/check engine end-to-end (fresh=1,
 *                   no cache) and reports the verdict + profile + winning
 *                   strategy ("via"). Use this to verify what users get.
 *   default       → runs every strategy raw from the edge POP's IP and
 *                   reports status/body/HTML evidence signals.
 * Usage: /api/debug-ig?username=<u>&key=aib-diag-2026[&mode=lookup]
 */

const IG_APP_ID = "936619743392459";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
  "Instagram 273.0.0.16.70 (iPhone15,2; iOS 17_5_1; en_US; en-US; scale=3.00; 1290x2796; 470085518)";
const ANDROID_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)";
const FBSEARCH_DOC_ID = "26347858941511777";

const DIAG_KEY = "aib-diag-2026";

interface ProbeReport {
  status: number | string;
  ms: number;
  ct?: string;
  body?: string;
  ogImage?: string | null;
  ogTitle?: string | null;
  ogDesc?: string | null;
  pageTitle?: string | null;
  userMentions?: number;
  defaultAvatar?: boolean;
  markers?: Record<string, number>;
  flags?: string[];
}

function timeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.max(1200, ms));
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

function metaContent(html: string, property: string): string | null {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']*)["']`
  );
  const m = re.exec(html);
  return m ? m[1] : null;
}

function analyzeHtml(html: string, username: string, report: ProbeReport) {
  const ogImage = metaContent(html, "og:image");
  report.ogImage = ogImage;
  report.ogTitle = metaContent(html, "og:title");
  report.ogDesc = metaContent(html, "og:description");
  const t = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
  report.pageTitle = t ? t[1].trim() : null;
  report.userMentions = html
    .split(username)
    .length - 1;
  if (ogImage) {
    report.defaultAvatar =
      /static\.cdninstagram\.com\/rsrc\.php/.test(ogImage) ||
      /\/rsrc\.php\//.test(ogImage);
  }
  const markers: Record<string, number> = {};
  for (const marker of [
    "edge_followed_by",
    "follower_count",
    "profile_pic_url",
    '"username"',
    "full_name",
    "@type",
    "alternateName",
    "httpErrorPage",
    "PolarisErrorRoot",
  ]) {
    const c = html.split(marker).length - 1;
    if (c > 0) markers[marker] = c;
  }
  report.markers = markers;
  const flags: string[] = [];
  if (
    report.ogDesc &&
    /([\d,.]+\s*[KMBkmb]?)\s*[Ff]ollowers?,\s*[\d,.]+\s*[KMBkmb]?\s*[Ff]ollowing/.test(report.ogDesc)
  ) {
    flags.push("ogdesc-counts");
  }
  try {
    const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = ldRe.exec(html))) {
      const j = JSON.parse(lm[1].trim());
      if (j && typeof j === "object" && (j as Record<string, unknown>)["@type"] === "Person") {
        flags.push("ldjson-parse-ok");
        break;
      }
    }
  } catch {
    // parse failed — the flag stays absent
  }
  if (flags.length) report.flags = [...(report.flags ?? []), ...flags];
}

async function timedFetch(
  label: string,
  url: string,
  init: RequestInit,
  opts: { slice?: number; analyzeUser?: string } = {}
): Promise<[string, ProbeReport]> {
  const t = timeout(5000);
  const started = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: t.signal });
    const ms = Date.now() - started;
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    const report: ProbeReport = {
      status: res.status,
      ms,
      ct,
      body: text.slice(0, opts.slice ?? 1200),
    };
    if (ct.includes("html")) {
      const og = /<meta property="og:image" content="([^"]+)"/.exec(text);
      report.ogImage = og ? og[1] : null;
      const flags: string[] = [];
      if (/"@type"\s*:\s*"Person"/.test(text)) flags.push("ldjson-person");
      if (/"alternateName"\s*:\s*"@/.test(text)) flags.push("ldjson-altname");
      if (/edge_followed_by/.test(text)) flags.push("edge-followed-by");
      if (/Page Not Found/i.test(text)) flags.push("page-not-found");
      if (flags.length) report.flags = flags;
      if (opts.analyzeUser) analyzeHtml(text, opts.analyzeUser, report);
    }
    return [label, report];
  } catch (e) {
    return [
      label,
      { status: "error", ms: Date.now() - started, body: String(e).slice(0, 300) },
    ];
  } finally {
    t.done();
  }
}

export default async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.searchParams.get("key") !== DIAG_KEY) {
    return new Response(JSON.stringify({ status: "not_found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
  const rawUsername = (url.searchParams.get("username") ?? "instagram")
    .replace(/^@+/, "")
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
    .replace(/[?#\/].*$/, "");
  const u = rawUsername || "instagram";

  // mode=lookup — exercise the production engine end-to-end (with the diag
  // key so /api/check skips its cache for this request).
  if (url.searchParams.get("mode") === "lookup") {
    const t0 = Date.now();
    let status: number | string = "error";
    let body: unknown = null;
    try {
      const res = await fetch(
        `${url.origin}/api/check?username=${encodeURIComponent(u)}&key=${DIAG_KEY}&fresh=1`,
        { headers: { Accept: "application/json" } }
      );
      status = res.status;
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 800);
      }
    } catch (e) {
      body = String(e).slice(0, 300);
    }
    return new Response(
      JSON.stringify(
        { username: u, mode: "lookup", status, ms: Date.now() - t0, body },
        null,
        2
      ),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      }
    );
  }

  const started = Date.now();

  const webProfileInit = (referer: string): RequestInit => ({
    headers: {
      "x-ig-app-id": IG_APP_ID,
      "User-Agent": CHROME_UA,
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: referer,
    },
  });

  const fbSearchInit = (style: "app" | "web"): RequestInit => {
    const body = new URLSearchParams({
      variables: JSON.stringify({ hasQuery: true, query: u }),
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
    return { method: "POST", headers, body };
  };

  const target =
    `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`;

  const entries = await Promise.all([
    timedFetch("w1", `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`, webProfileInit(`https://www.instagram.com/${u}/`)),
    timedFetch("w2", `https://i.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`, webProfileInit(`https://www.instagram.com/${u}/`)),
    timedFetch("ui", `https://i.instagram.com/api/v1/users/${encodeURIComponent(u)}/usernameinfo/`, {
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
    }),
    timedFetch("fsA", "https://www.instagram.com/graphql/query/", fbSearchInit("app")),
    timedFetch("fsB", "https://www.instagram.com/graphql/query/", fbSearchInit("web")),
    timedFetch("html", `https://www.instagram.com/${encodeURIComponent(u)}/`, {
      headers: {
        "User-Agent": CHROME_UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Fetch-Mode": "navigate",
        "Upgrade-Insecure-Requests": "1",
      },
    }, { slice: 1200, analyzeUser: u }),
    timedFetch("p1", `https://api.allorigins.win/raw?url=${encodeURIComponent(target)}`, {
      headers: { Accept: "application/json" },
    }),
    timedFetch("p2", `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(target)}`, {
      headers: { Accept: "application/json" },
    }),
    timedFetch("p3", `https://api.allorigins.win/get?url=${encodeURIComponent(target)}`, {
      headers: { Accept: "application/json" },
    }),
    timedFetch("p4", `https://corsproxy.io/?url=${encodeURIComponent(target)}`, {
      headers: { Accept: "application/json" },
    }),
    timedFetch("j1", `https://r.jina.ai/https://www.instagram.com/${encodeURIComponent(u)}/`, {
      headers: { Accept: "text/plain", "User-Agent": CHROME_UA },
    }),
  ]);

  const results: Record<string, ProbeReport> = {};
  for (const [label, report] of entries) results[label] = report;

  return new Response(
    JSON.stringify(
      {
        username: u,
        totalMs: Date.now() - started,
        results,
      },
      null,
      2
    ),
    {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    }
  );
}

export const config = { path: "/api/debug-ig" };
