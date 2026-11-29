# Atlas's public website (for the live Firecrawl check)

1. Run `npm run devnet -- pda atlas` (works before the line exists) and copy the line PDA.
2. Replace `REPLACE_WITH_ATLAS_CREDIT_LINE_PDA` in `pricing.html` and `docs.html` with it.
3. Host this folder for free (GitHub Pages, Netlify Drop or Vercel).
4. Put the URL in `offchain/.env` as `AGENT_SITE=...`, then run `npm run score` (or `refresh`) to see Firecrawl confirm the published payTo.
