# Am I Blocked?

A free, no-login web tool that answers one question: **"Did someone block me on Instagram?"**

You type any Instagram username. The tool fetches that account's **public profile** through a
neutral, logged-out server-side check, shows it to you, and walks you through a short checklist
(plus an optional follow-up question) to reach an honest verdict:

- **Likely blocked** — the account is alive for the world, but shows "User not found" from your logged-in account.
- **Likely not blocked** — the profile is visible to everyone, including you.
- **Inconclusive / account missing / temporarily limited** — the tool never guesses when the data is unclear.

## Stack

- Next.js (App Router) + TypeScript + Tailwind CSS 4
- Neo-brutalist pink/black theme (Dela Gothic One, Bebas Neue, Zen Kaku Gothic New via Google Fonts CDN)
- `src/app/api/check/route.ts` — public-profile check endpoint with caching, host fallback and honest status states
  (`found / not_found / invalid / rate_limited / error`)
- Deployed on Netlify with `@netlify/plugin-nextjs` (see `netlify.toml`, Node 22)

## Local development

```bash
npm install
npm run dev
```

## Notes

- No Instagram login or token is used anywhere; only public data is read.
- The hidden deploy helper at the footer link (or `?upload=1`) is a maintenance tool, not part of the user flow.
