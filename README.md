# Where Do I Spotify?

Frontend-only app to correlate Spotify listening history with Android Timeline locations.

## MVP features

- Upload **Timeline JSON** from Android exports (auto-parsed on upload).
- Upload **Spotify GDPR ZIP** (auto-parsed on upload) and auto-read all `Streaming_History_Audio*.json` files.
- Correlate song plays to nearest location points by timestamp.
- Leaflet map with polygon drawing/editing (up to 20 zones).
- Map-first layout with analysis tabs below the map.
- Top songs per zone table.
- D3 charts:
  - Horizontal bar chart for top songs in selected zone.
  - Song overlap scatter plot (`zones-song appears in` vs `total plays`).
- Frontend-only; no backend required.

## Run locally

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
npm run preview
```

## Matching diagnostics CLI (for fast iteration)

Use the offline analyzer to inspect why Spotify plays are unmatched on real exports:

```bash
npm run analyze:matching -- --timeline ../.data/Timeline\ 20260522.json --spotify ../.data/my_spotify_data
```

You can tune matching thresholds without touching UI code:

```bash
npm run analyze:matching -- --timeline <timeline.json> --spotify <spotify-folder> --maxNearestMinutes 15 --maxInterpolatedGapHours 3
```

Current app defaults are: `maxNearestMinutes=15`, `maxInterpolatedGapHours=12`.

The analyzer reports:

- matched/unmatched totals
- breakdown of unmatched reasons
- nearest vs interpolated match counts
- worst months by match ratio

## Deploy (Cloudflare Pages via Wrangler)

`package.json` includes:

```bash
npm run deploy
```

This publishes the static `dist/` folder with project name `where-do-i-spotify`.

## Notes

- Basemap is fixed to OpenStreetMap in the current UI.
- Attribution is required when using OpenStreetMap data.
