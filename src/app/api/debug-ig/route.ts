import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * TEMPORARY diagnostic endpoint — runs every lookup strategy server-side
 * (from Netlify's IPs) and reports what Instagram returns for each.
 * Gated behind a static key: this is a maintenance probe, not a proxy.
 */

const WEB_APP_ID = "936619743392459";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
  "Instagram 273.0.0.16.70 (iPhone15,2; iOS 17_5_1; en_US; en-US; scale=3.00; 1290x2796; 470085518)";
const ANDROID_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)";
const T = 4500;

async function timedFetch(url: string, init: RequestInit) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(T),
      cache: "no-store",
    });
    const text = await res.text();
    return {
      status: res.status,
      ms: Date.now() - started,
      ct: res.headers.get("content-type") ?? "",
      body: text.slice(0, 1200),
    };
  } catch (e) {
    return {
      status: 0,
      ms: Date.now() - started,
      ct: "",
      body: `EXC ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function fbsearch(username: string) {
  const body = new URLSearchParams({
    variables: JSON.stringify({ hasQuery: true, query: username }),
    doc_id: "26347858941511777",
    server_timestamps: "true",
  });
  return timedFetch("https://www.instagram.com/graphql/query/", {
    method: "POST",
    headers: {
      "User-Agent": IPHONE_UA,
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.8",
      Referer: "https://www.instagram.com/",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
}

async function fbsearchWeb(username: string) {
  const body = new URLSearchParams({
    variables: JSON.stringify({ hasQuery: true, query: username }),
    doc_id: "26347858941511777",
    server_timestamps: "true",
  });
  return timedFetch("https://www.instagram.com/graphql/query", {
    method: "POST",
    headers: {
      "User-Agent": CHROME_UA,
      "X-IG-App-ID": WEB_APP_ID,
      "X-ASBD-ID": "129477",
      Accept: "*/*",
      Referer: "https://www.instagram.com/",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://www.instagram.com",
    },
    body,
  });
}

async function profileInfo(host: "www" | "i", username: string) {
  return timedFetch(
    `https://${host}.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
    {
      headers: {
        "x-ig-app-id": WEB_APP_ID,
        "User-Agent": CHROME_UA,
        Accept: "*/*",
        Referer: `https://www.instagram.com/${username}/`,
      },
    }
  );
}

async function usernameInfo(username: string) {
  return timedFetch(
    `https://i.instagram.com/api/v1/users/${encodeURIComponent(username)}/usernameinfo/`,
    {
      headers: {
        "User-Agent": ANDROID_UA,
        "X-IG-App-Locale": "en_US",
        "X-IG-Device-Locale": "en_US",
        "Accept-Language": "en-US",
        "X-FB-HTTP-Engine": "Liger",
      },
    }
  );
}

async function htmlPage(username: string) {
  const r = await timedFetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
    headers: {
      "User-Agent": CHROME_UA,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Mode": "navigate",
    },
  });
  const og = /<meta property="og:image" content="([^"]+)"/.exec(r.body);
  return { ...r, ogImage: og ? og[1] : null };
}

export async function GET(req: NextRequest) {
  // Gated: this is a maintenance probe, not a public proxy.
  if (req.nextUrl.searchParams.get("key") !== "aib-diag-2026") {
    return NextResponse.json({ status: "not_found" }, { status: 404 });
  }
  const raw = req.nextUrl.searchParams.get("username") || "instagram";
  const [w1, w2, fsA, fsB, ui, html] = await Promise.all([
    profileInfo("www", raw),
    profileInfo("i", raw),
    fbsearch(raw),
    fbsearchWeb(raw),
    usernameInfo(raw),
    htmlPage(raw),
  ]);
  return NextResponse.json({ username: raw, results: { w1, w2, fsA, fsB, ui, html } });
}
