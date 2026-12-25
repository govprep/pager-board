# Console: Station Watch inside BelterHub

Approved in chat, 2026-12-25. Source: the Station Watch project (a separate, ungated Next app).

## What it is
`/console` is a full-screen operations view for a station TV that also works on a phone. `/` still
opens the board. A Console button sits beside Map in the board's header (in the menu at 700px and down,
where the header row is already full). It uses AccessGate, like /map and /raw.

Four screens, shown as tabs, rotating every 10/15/20/30 seconds, with pause:

- **Area**: every district of one RFS Area Command, four to a page: declared rating today and tomorrow,
  total fire ban, current RFS incidents.
- **District**: one district's ratings, BoM sub-area outlook, incident counts and list.
- **Weather**: Camden Airport observations, rest-of-day forecast, and the rain/wind/lightning map.
- **Fire weather**: declared rating, 7-day BoM outlook, local FBI observations.

Kept: urgent-warning strip, per-feed stale labels, URL state (`area`, `district`, `screen`, `seconds`,
`auto`), reduced-motion handling. Rotation starts paused on a phone or with reduced motion.

Dropped: traffic (fetched, never shown), the manual rating for 2026-10-27 (expired), the cropped RFS
logo, the separate guide page (the controls are now visible and labelled).

## Data
- Every `/api/console/*` route needs a member's access token and answers `private, no-store`.
- Public feeds are fetched by the web app and held in memory for a minute. `updatedAt` is when a feed was
  really fetched. Next's data cache is not used for them: it serves an old answer first after a quiet
  spell, which would label old incidents live.
- Xweather radar frames are named by time, so they do use Next's shared cache; it saves paid map units.
- BoM's registered feeds stay on the feeder. It adds the 7-day outlook as `outlook.json` in the private
  `fire-weather` bucket, merged with the last one so today's rating survives an afternoon issue that
  starts tomorrow. Station Watch did this per browser. Local FBI comes from the existing `current.json`.
- The map is a fixed 2:1 view. Mapbox draws the base only; radar, wind and lightning are HTML over it, so
  they still show without Mapbox, and no blob: is needed in connect-src.

## Settings
`XWEATHER_CLIENT_ID`, `XWEATHER_CLIENT_SECRET` in Vercel. Without them radar falls back to BoM and
lightning reads "unavailable". The feeder needs one restart for the outlook.

## Testing
Station Watch's checks become node tests; auth, caching and outlook storage get new ones. Browser checks
run in CI only (never on the feeder host).
