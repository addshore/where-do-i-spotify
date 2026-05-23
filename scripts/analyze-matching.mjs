#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MIN_PLAY_MS = 30_000;

const args = parseArgs(process.argv.slice(2));
const timelinePath = args.timeline;
const spotifyPath = args.spotify;
const maxNearestMinutes = Number(args.maxNearestMinutes ?? 15);
const maxInterpolatedGapHours = Number(args.maxInterpolatedGapHours ?? 12);

if (!timelinePath || !spotifyPath) {
  console.error('Usage: npm run analyze:matching -- --timeline <timeline.json> --spotify <spotify-dir> [--maxNearestMinutes 15] [--maxInterpolatedGapHours 12]');
  process.exit(1);
}

const maxNearestMs = maxNearestMinutes * 60 * 1000;
const maxInterpolatedGapMs = maxInterpolatedGapHours * 60 * 60 * 1000;

const timelinePayload = JSON.parse(await fs.readFile(path.resolve(timelinePath), 'utf8'));
const timelinePoints = extractTimelinePoints(timelinePayload).sort((a, b) => a.ts - b.ts);

const spotifyEntries = await readSpotifyEntries(path.resolve(spotifyPath));
const spotifyPlays = extractSpotifyPlays(spotifyEntries).sort((a, b) => a.ts - b.ts);

const result = matchSpotifyToTimeline(spotifyPlays, timelinePoints, {
  maxNearestMs,
  maxInterpolatedGapMs,
});

printSummary(result, timelinePoints, spotifyPlays, {
  maxNearestMinutes,
  maxInterpolatedGapHours,
});

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = value;
      i += 1;
    }
  }
  return out;
}

async function readSpotifyEntries(rootDir) {
  const files = await walk(rootDir);
  const targets = files.filter((file) => {
    const lower = file.toLowerCase();
    return lower.endsWith('.json') && lower.includes('streaming_history_audio');
  });

  const all = [];
  for (const file of targets) {
    const payload = JSON.parse(await fs.readFile(file, 'utf8'));
    if (Array.isArray(payload)) {
      all.push(...payload);
    }
  }
  return all;
}

async function walk(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(fullPath)));
    } else {
      out.push(fullPath);
    }
  }
  return out;
}

function extractTimelinePoints(payload) {
  const points = [];
  if (!payload || typeof payload !== 'object') {
    return points;
  }

  if (Array.isArray(payload.semanticSegments)) {
    for (const segment of payload.semanticSegments) {
      if (!segment || typeof segment !== 'object') continue;
      const fallbackTime = parseTimestamp(segment.startTime);

      if (Array.isArray(segment.timelinePath)) {
        for (const pathPoint of segment.timelinePath) {
          if (!pathPoint || typeof pathPoint !== 'object') continue;
          const ts = parseTimestamp(pathPoint.time) ?? fallbackTime;
          const coords = parseCoordinateString(pathPoint.point);
          if (ts !== null && coords) {
            points.push({ ts, lat: coords.lat, lon: coords.lon });
          }
        }
      }

      if (segment.visit && typeof segment.visit === 'object') {
        const top = segment.visit.topCandidate;
        if (top && typeof top === 'object') {
          const coords = parseCoordinateString(top.placeLocation);
          if (coords && fallbackTime !== null) {
            points.push({ ts: fallbackTime, lat: coords.lat, lon: coords.lon });
          }
        }
      }
    }
  }

  if (Array.isArray(payload.locations)) {
    for (const location of payload.locations) {
      if (!location || typeof location !== 'object') continue;
      const ts = parseTimestamp(location.timestamp) ?? parseTimestamp(location.timestampMs);
      const latE7 = toNumber(location.latitudeE7);
      const lonE7 = toNumber(location.longitudeE7);
      if (ts !== null && latE7 !== null && lonE7 !== null) {
        points.push({ ts, lat: latE7 / 1e7, lon: lonE7 / 1e7 });
      }
    }
  }

  return dedupe(points);
}

function dedupe(points) {
  const seen = new Set();
  const out = [];
  for (const point of points) {
    const key = `${point.ts}|${point.lat.toFixed(6)}|${point.lon.toFixed(6)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(point);
    }
  }
  return out;
}

function extractSpotifyPlays(entries) {
  const plays = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const ts = parseTimestamp(raw.ts);
    const track = toStringValue(raw.master_metadata_track_name);
    const artist = toStringValue(raw.master_metadata_album_artist_name);
    const msPlayed = toNumber(raw.ms_played) ?? 0;
    if (ts === null || !track || !artist || msPlayed < MIN_PLAY_MS) continue;
    plays.push({ ts, track, artist, msPlayed });
  }
  return plays;
}

function matchSpotifyToTimeline(plays, points, cfg) {
  const diagnostics = {
    outsideTimelineRange: 0,
    timelineGapTooLarge: 0,
    tooFarFromNearestPoint: 0,
    matchedNearest: 0,
    matchedInterpolated: 0,
    monthly: new Map(),
  };

  if (points.length === 0) {
    diagnostics.outsideTimelineRange = plays.length;
    return { matched: [], diagnostics };
  }

  const timelineTimes = points.map((p) => p.ts);
  const minTs = timelineTimes[0];
  const maxTs = timelineTimes[timelineTimes.length - 1];
  const matched = [];

  for (const play of plays) {
    const monthKey = monthFromTs(play.ts);
    if (!diagnostics.monthly.has(monthKey)) {
      diagnostics.monthly.set(monthKey, { total: 0, matched: 0 });
    }
    diagnostics.monthly.get(monthKey).total += 1;

    if (play.ts < minTs || play.ts > maxTs) {
      diagnostics.outsideTimelineRange += 1;
      continue;
    }

    const insertion = findInsertionIndex(timelineTimes, play.ts);
    const prev = insertion > 0 ? points[insertion - 1] : null;
    const next = insertion < points.length ? points[insertion] : null;

    let matchedPoint = null;
    let largeGap = false;

    if (prev && next && next.ts > prev.ts && play.ts >= prev.ts && play.ts <= next.ts) {
      const gap = next.ts - prev.ts;
      if (gap <= cfg.maxInterpolatedGapMs) {
        const ratio = (play.ts - prev.ts) / gap;
        matchedPoint = {
          ts: play.ts,
          lat: prev.lat + (next.lat - prev.lat) * ratio,
          lon: prev.lon + (next.lon - prev.lon) * ratio,
          method: 'interpolated',
        };
      } else {
        largeGap = true;
      }
    }

    if (!matchedPoint) {
      const nearestIdx = findClosestIndex(timelineTimes, play.ts);
      const nearest = points[nearestIdx];
      const delta = Math.abs(nearest.ts - play.ts);
      if (delta <= cfg.maxNearestMs) {
        matchedPoint = {
          ts: play.ts,
          lat: nearest.lat,
          lon: nearest.lon,
          method: 'nearest',
        };
      }
    }

    if (matchedPoint) {
      matched.push(matchedPoint);
      diagnostics.monthly.get(monthKey).matched += 1;
      if (matchedPoint.method === 'interpolated') diagnostics.matchedInterpolated += 1;
      else diagnostics.matchedNearest += 1;
    } else if (largeGap) {
      diagnostics.timelineGapTooLarge += 1;
    } else {
      diagnostics.tooFarFromNearestPoint += 1;
    }
  }

  return { matched, diagnostics };
}

function findInsertionIndex(sortedValues, value) {
  let lo = 0;
  let hi = sortedValues.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sortedValues[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findClosestIndex(sortedValues, value) {
  let lo = 0;
  let hi = sortedValues.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sortedValues[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return 0;
  const prev = lo - 1;
  return Math.abs(sortedValues[lo] - value) < Math.abs(sortedValues[prev] - value) ? lo : prev;
}

function monthFromTs(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function parseCoordinateString(value) {
  if (typeof value !== 'string') return null;

  const pointMatch = value.match(/(-?\d+(?:\.\d+)?)°\s*,\s*(-?\d+(?:\.\d+)?)°/);
  if (pointMatch) {
    return { lat: Number(pointMatch[1]), lon: Number(pointMatch[2]) };
  }

  const geoMatch = value.match(/geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i);
  if (geoMatch) {
    return { lat: Number(geoMatch[1]), lon: Number(geoMatch[2]) };
  }

  return null;
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value !== 'string') return null;

  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric > 1e12 ? numeric : numeric * 1000;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toStringValue(value) {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t.length ? t : null;
}

function printSummary(result, timelinePoints, spotifyPlays, cfg) {
  const { diagnostics } = result;
  const total = spotifyPlays.length;
  const matched = result.matched.length;
  const unmatched = total - matched;

  const minTimeline = timelinePoints.length ? new Date(timelinePoints[0].ts).toISOString() : 'n/a';
  const maxTimeline = timelinePoints.length ? new Date(timelinePoints[timelinePoints.length - 1].ts).toISOString() : 'n/a';

  console.log('--- Matching analysis ---');
  console.log(`Timeline points: ${timelinePoints.length.toLocaleString()}`);
  console.log(`Timeline range:  ${minTimeline}  ->  ${maxTimeline}`);
  console.log(`Spotify plays:   ${total.toLocaleString()} (>${MIN_PLAY_MS / 1000}s)`);
  console.log(`Matched plays:   ${matched.toLocaleString()} (${pct(matched, total)})`);
  console.log(`Unmatched plays: ${unmatched.toLocaleString()} (${pct(unmatched, total)})`);
  console.log('');
  console.log(`Rules: nearest<=${cfg.maxNearestMinutes}m, interpolate-gap<=${cfg.maxInterpolatedGapHours}h`);
  console.log(`Matched via nearest:      ${diagnostics.matchedNearest.toLocaleString()}`);
  console.log(`Matched via interpolated: ${diagnostics.matchedInterpolated.toLocaleString()}`);
  console.log('');
  console.log('Unmatched reasons:');
  console.log(`- outside timeline range:    ${diagnostics.outsideTimelineRange.toLocaleString()} (${pct(diagnostics.outsideTimelineRange, total)})`);
  console.log(`- timeline gap too large:    ${diagnostics.timelineGapTooLarge.toLocaleString()} (${pct(diagnostics.timelineGapTooLarge, total)})`);
  console.log(`- too far from nearest point:${diagnostics.tooFarFromNearestPoint.toLocaleString()} (${pct(diagnostics.tooFarFromNearestPoint, total)})`);

  const worstMonths = [...diagnostics.monthly.entries()]
    .map(([month, row]) => ({ month, ...row, ratio: row.total ? row.matched / row.total : 0 }))
    .filter((row) => row.total >= 100)
    .sort((a, b) => a.ratio - b.ratio)
    .slice(0, 12);

  if (worstMonths.length) {
    console.log('');
    console.log('Worst months (min 100 plays):');
    for (const row of worstMonths) {
      console.log(`- ${row.month}: ${row.matched.toLocaleString()}/${row.total.toLocaleString()} (${(row.ratio * 100).toFixed(1)}%)`);
    }
  }
}

function pct(value, total) {
  if (!total) return '0.0%';
  return `${((value / total) * 100).toFixed(1)}%`;
}
