import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const IG_APP_ID = "936619743392459";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TIMEOUT_MS = 9000;

export interface IgProfile {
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

export type CheckStatus =
  | "found"
  | "not_found"
  | "invalid"
  | "rate_limited"
  | "error";

/** Small in-memory cache (5 min TTL) to be gentle with the upstream endpoint. */
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; payload: unknown }>();

function getCached(key: string): unknown | null {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.payload;
  if (hit) cache.delete(key);
  return null;
}

function setCached(key: string, payload: unknown) {
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), payload });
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

async function fetchProfile(username: string): Promise<{
  httpStatus: number; // -1 = endpoint unavailable (HTML wall), 0 = network failure
  body?: unknown;
}> {
  const hosts = ["https://i.instagram.com", "https://www.instagram.com"];
  let lastStatus = 0;
  let sawHtmlWall = false;

  for (const host of hosts) {
    try {
      const res = await fetch(
        `${host}/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
        {
          headers: {
            "x-ig-app-id": IG_APP_ID,
            "User-Agent": BROWSER_UA,
            Accept: "application/json",
            "Accept-Language": "en-US,en;q=0.9",
            Referer: `https://www.instagram.com/${username}/`,
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          cache: "no-store",
        }
      );
      lastStatus = res.status;
      const contentType = res.headers.get("content-type") ?? "";
      const isJson = contentType.includes("json");

      // Instagram answers with its HTML "Page Not Found" wall when the API
      // endpoint itself is unavailable (blocked IP / region) — that is NOT the
      // same as "this username does not exist" (which returns JSON).
      if (!isJson) {
        sawHtmlWall = true;
        continue;
      }

      if (res.status === 200) {
        return { httpStatus: 200, body: await res.json() };
      }

      if (res.status === 404) {
        // Genuine JSON 404 → username truly does not exist
        return { httpStatus: 404 };
      }

      // 429 / 401 / others — try the next host once
      continue;
    } catch {
      // network error — try next host
      continue;
    }
  }

  if (sawHtmlWall && lastStatus === 404) {
    return { httpStatus: -1 };
  }
  return { httpStatus: lastStatus || 0 };
}

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("username") ?? "";
  const username = extractUsername(raw);

  if (!username || !isValidUsername(username)) {
    return NextResponse.json(
      {
        status: "invalid" as CheckStatus,
        message:
          "Please enter a valid Instagram username (letters, numbers, dots or underscores — max 30 characters).",
      },
      { status: 400 }
    );
  }

  const cacheKey = username.toLowerCase();
  const cached = getCached(cacheKey);
  if (cached) {
    return NextResponse.json(cached);
  }

  const { httpStatus, body } = await fetchProfile(username);

  if (httpStatus === 200 && body && typeof body === "object") {
    const user = (body as { data?: { user?: Record<string, unknown> } }).data
      ?.user;
    if (!user) {
      return NextResponse.json({ status: "not_found" as CheckStatus });
    }

    const edgeFollowers = user.edge_followed_by as
      | { count?: number }
      | undefined;
    const edgeFollowing = user.edge_follow as { count?: number } | undefined;
    const edgePosts = user.edge_owner_to_timeline_media as
      | { count?: number }
      | undefined;

    const profile: IgProfile = {
      username: String(user.username ?? username),
      fullName: String(user.full_name ?? ""),
      biography: String(user.biography ?? ""),
      avatar:
        (user.profile_pic_url_hd as string) ||
        (user.profile_pic_url as string) ||
        null,
      isPrivate: Boolean(user.is_private),
      isVerified: Boolean(user.is_verified),
      followers: edgeFollowers?.count ?? 0,
      following: edgeFollowing?.count ?? 0,
      posts: edgePosts?.count ?? 0,
      externalUrl: (user.external_url as string) || null,
      category: (user.category_name as string) || null,
    };

    const payload = { status: "found" as CheckStatus, profile };
    setCached(cacheKey, payload);
    return NextResponse.json(payload);
  }

  if (httpStatus === 404) {
    const payload = { status: "not_found" as CheckStatus };
    setCached(cacheKey, payload);
    return NextResponse.json(payload);
  }

  if (httpStatus === -1) {
    return NextResponse.json(
      {
        status: "rate_limited" as CheckStatus,
        message:
          "Instagram is not serving public lookups to this server right now (region or rate limit). Please try again later.",
      },
      { status: 503 }
    );
  }

  if (httpStatus === 429) {
    return NextResponse.json(
      {
        status: "rate_limited" as CheckStatus,
        message:
          "Instagram is temporarily limiting lookups from this server. Please wait a minute and try again.",
      },
      { status: 503 }
    );
  }

  return NextResponse.json(
    {
      status: "error" as CheckStatus,
      message:
        "We could not reach Instagram right now. Please try again in a moment.",
    },
    { status: 502 }
  );
}
