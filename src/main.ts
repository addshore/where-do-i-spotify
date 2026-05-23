import './style.css';
import 'leaflet/dist/leaflet.css';
import 'leaflet-draw/dist/leaflet.draw.css';
import * as d3 from 'd3';
import JSZip from 'jszip';
import L from 'leaflet';
import 'leaflet-draw';

const MAX_ZONES = 20;
const MIN_PLAY_MS = 30_000;
const MAX_MATCH_DELTA_MS = 15 * 60 * 1000;
const MAX_INTERPOLATED_SEGMENT_MS = 12 * 60 * 60 * 1000;
const MAX_RENDERED_POINTS = 2500;
const ZONES_STORAGE_KEY = 'where-do-i-spotify:zones:v1';
const OUTSIDE_ZONE_NAME = 'Outside zones';

type TimelinePoint = {
  ts: number;
  lat: number;
  lon: number;
};

type SpotifyPlay = {
  ts: number;
  track: string;
  artist: string;
  album: string;
  msPlayed: number;
};

type MatchedPlay = SpotifyPlay & {
  lat: number;
  lon: number;
  matchDeltaMs: number;
  matchMethod: 'nearest' | 'interpolated';
  sourceIndex: number;
};

type ZonedPlay = MatchedPlay & {
  zoneIds: string[];
  zoneNames: string[];
};

type Zone = {
  id: string;
  name: string;
  layer: L.Polygon;
};

type SongAggregate = {
  track: string;
  artist: string;
  plays: number;
};

type OverlapPoint = {
  label: string;
  playCount: number;
  zoneCount: number;
};

type MatchReason =
  | 'outside-timeline-range'
  | 'timeline-gap-too-large'
  | 'too-far-from-timeline-point';

type MatchBin = {
  label: string;
  startTs: number;
  endTs: number;
  total: number;
  matched: number;
};

type MatchDiagnostics = {
  reasonCounts: Record<MatchReason, number>;
  matchedNearest: number;
  matchedInterpolated: number;
  total: number;
  timelineYearCounts: Array<{ year: number; points: number }>;
  spotifyBins: MatchBin[];
};

type StoredZone = {
  id: string;
  name: string;
  coordinates: number[][][];
};

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('App root not found');
}

app.innerHTML = `
  <main class="page">
    <header class="topbar card compact-topbar">
      <div class="topbar-row">
        <div class="topbar-title">
          <h1>Where Do I Spotify?</h1>
          <p>Upload files, draw up to ${MAX_ZONES} zones.</p>
        </div>
        <div class="topbar-upload">
          <label class="dropzone compact" id="timeline-drop">
            <input id="timeline-input" type="file" accept=".json,application/json" hidden />
            <strong>Timeline JSON</strong>
            <span id="timeline-file-name">Drop/click to load</span>
          </label>
          <label class="dropzone compact" id="spotify-drop">
            <input id="spotify-input" type="file" accept=".zip,application/zip" hidden />
            <strong>Spotify ZIP</strong>
            <span id="spotify-file-name">Drop/click to load</span>
          </label>
        </div>
      </div>

      <div class="topbar-row compact-metrics-row">
        <div class="statusbar">
          <span id="status-line" class="status"></span>
        </div>
        <div id="summary" class="summary compact-summary"></div>
      </div>

      <div class="topbar-details" aria-label="Matching details">
        <div class="topbar-details-title">Matching details</div>
        <div id="match-diagnostics" class="diagnostics"></div>
        <div class="coverage-grid">
          <div class="coverage-card">
            <h3>Location points by year</h3>
            <div id="timeline-year-bar" class="segmented-bar"></div>
          </div>
          <div class="coverage-card">
            <h3>Spotify period match coverage</h3>
            <div id="spotify-match-bar" class="segmented-bar"></div>
          </div>
        </div>
      </div>
    </header>

    <section class="card map-card">
      <div class="map-heading">
        <h2>Map + zone drawing</h2>
        <p class="tiny">Use polygon draw (top-left). Finish by double-clicking, or by clicking the first point. Right-click a zone to rename.</p>
      </div>
      <div id="map"></div>
    </section>

    <section class="card tabs-card">
      <div class="tabs" role="tablist" aria-label="Analysis tabs">
        <button class="tab-btn active" data-tab="zones" type="button">Zone stats</button>
        <button class="tab-btn" data-tab="table" type="button">Top songs table</button>
        <button class="tab-btn" data-tab="zonechart" type="button">Top songs chart</button>
        <button class="tab-btn" data-tab="overlap" type="button">Overlap chart</button>
        <button class="tab-btn" data-tab="compare" type="button">Compare zones</button>
      </div>

      <div class="tab-panel active" id="tab-zones">
        <div id="zone-list" class="zone-list"></div>
      </div>

      <div class="tab-panel" id="tab-table">
        <div id="zone-table-wrap"></div>
      </div>

      <div class="tab-panel" id="tab-zonechart">
        <label class="zone-select-wrap">
          Zone
          <select id="zone-chart-select"></select>
        </label>
        <div id="top-songs-chart" class="chart"></div>
      </div>

      <div class="tab-panel" id="tab-overlap">
        <p class="tiny">Each point is a song. X = number of zones where it appears, Y = total plays.</p>
        <div id="overlap-chart" class="chart"></div>
      </div>

        <div class="tab-panel" id="tab-compare">
          <div class="compare-controls">
            <div id="compare-columns-list" class="compare-columns-list"></div>
            <div class="compare-controls-row">
              <button id="compare-add-btn" type="button" class="compare-add-btn">+ Add zone</button>
              <label class="compare-topn-wrap">Top <input id="compare-topn" type="number" min="3" max="50" value="20" class="compare-topn-input"> songs</label>
            </div>
          </div>
          <div id="compare-chart" class="chart compare-chart"></div>
        </div>
    </section>

    <div id="zone-rename-overlay" class="rename-overlay hidden" role="dialog" aria-modal="true" aria-labelledby="zone-rename-title">
      <form id="zone-rename-form" class="rename-card">
        <h3 id="zone-rename-title">Rename zone</h3>
        <input id="zone-rename-input" type="text" maxlength="80" autocomplete="off" />
        <div class="rename-actions">
          <button id="zone-rename-cancel" type="button">Cancel</button>
          <button type="submit">Save</button>
        </div>
      </form>
    </div>
  </main>
`;

const timelineInput = document.querySelector<HTMLInputElement>('#timeline-input')!;
const spotifyInput = document.querySelector<HTMLInputElement>('#spotify-input')!;
const timelineDrop = document.querySelector<HTMLLabelElement>('#timeline-drop')!;
const spotifyDrop = document.querySelector<HTMLLabelElement>('#spotify-drop')!;
const timelineFileName = document.querySelector<HTMLSpanElement>('#timeline-file-name')!;
const spotifyFileName = document.querySelector<HTMLSpanElement>('#spotify-file-name')!;
const statusLine = document.querySelector<HTMLSpanElement>('#status-line')!;
const summary = document.querySelector<HTMLDivElement>('#summary')!;
const matchDiagnosticsWrap = document.querySelector<HTMLDivElement>('#match-diagnostics')!;
const timelineYearBar = document.querySelector<HTMLDivElement>('#timeline-year-bar')!;
const spotifyMatchBar = document.querySelector<HTMLDivElement>('#spotify-match-bar')!;
const zoneList = document.querySelector<HTMLDivElement>('#zone-list')!;
const zoneTableWrap = document.querySelector<HTMLDivElement>('#zone-table-wrap')!;
const zoneSelect = document.querySelector<HTMLSelectElement>('#zone-chart-select')!;
const topSongsChart = document.querySelector<HTMLDivElement>('#top-songs-chart')!;
const overlapChart = document.querySelector<HTMLDivElement>('#overlap-chart')!;
const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-btn'));
const tabPanels = Array.from(document.querySelectorAll<HTMLDivElement>('.tab-panel'));
const compareColumnsList = document.querySelector<HTMLDivElement>('#compare-columns-list')!;
const compareAddBtn = document.querySelector<HTMLButtonElement>('#compare-add-btn')!;
const compareTopNInput = document.querySelector<HTMLInputElement>('#compare-topn')!;
const compareChart = document.querySelector<HTMLDivElement>('#compare-chart')!;
const renameOverlay = document.querySelector<HTMLDivElement>('#zone-rename-overlay')!;
const renameForm = document.querySelector<HTMLFormElement>('#zone-rename-form')!;
const renameInput = document.querySelector<HTMLInputElement>('#zone-rename-input')!;
const renameCancel = document.querySelector<HTMLButtonElement>('#zone-rename-cancel')!;

let timelinePoints: TimelinePoint[] = [];
let spotifyPlays: SpotifyPlay[] = [];
let matchedPlays: MatchedPlay[] = [];
let zonedPlays: ZonedPlay[] = [];
let renamingZoneId: string | null = null;
let matchingDiagnostics: MatchDiagnostics = {
  reasonCounts: {
    'outside-timeline-range': 0,
    'timeline-gap-too-large': 0,
    'too-far-from-timeline-point': 0,
  },
  matchedNearest: 0,
  matchedInterpolated: 0,
  total: 0,
  timelineYearCounts: [],
  spotifyBins: [],
};

const map = L.map('map', {
  center: [20, 0],
  zoom: 2,
  preferCanvas: true,
});

let baseLayer: L.TileLayer;
const drawnItems = new L.FeatureGroup();
const pointsLayer = new L.LayerGroup();
const zones = new Map<string, Zone>();

map.addLayer(drawnItems);
map.addLayer(pointsLayer);

applyBasemap();
setupDrawControls();
const restoredZoneCount = restoreZonesFromLocalStorage();
setupDropzone(timelineDrop, timelineInput, async (file) => {
  timelineFileName.textContent = file.name;
  await loadTimelineFile(file);
  await refreshDerivedData();
});

setupDropzone(spotifyDrop, spotifyInput, async (file) => {
  spotifyFileName.textContent = file.name;
  await loadSpotifyFile(file);
  await refreshDerivedData();
});

zoneList.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const renameButton = target?.closest<HTMLButtonElement>('button[data-zone-rename-id]');
  if (!renameButton) {
    return;
  }

  const zoneId = renameButton.dataset.zoneRenameId;
  if (zoneId) {
    beginRenameZone(zoneId);
  }
});

zoneTableWrap.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const renameButton = target?.closest<HTMLButtonElement>('button[data-zone-rename-id]');
  if (!renameButton) {
    return;
  }

  const zoneId = renameButton.dataset.zoneRenameId;
  if (zoneId) {
    beginRenameZone(zoneId);
  }
});

renameForm.addEventListener('submit', (event) => {
  event.preventDefault();
  submitRename();
});

renameCancel.addEventListener('click', () => {
  closeRenameDialog();
});

renameOverlay.addEventListener('click', (event) => {
  if (event.target === renameOverlay) {
    closeRenameDialog();
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !renameOverlay.classList.contains('hidden')) {
    closeRenameDialog();
  }
});

zoneSelect.addEventListener('change', () => {
  renderTopSongsChart();
});

compareColumnsList.addEventListener('change', () => {
  renderCompareChart();
});
compareColumnsList.addEventListener('click', (e: Event) => {
  const target = e.target as HTMLElement;
  const entry = target.closest<HTMLDivElement>('.compare-col-entry');
  if (!entry) return;
  if (target.classList.contains('compare-col-remove')) {
    if (compareColumnsList.querySelectorAll('.compare-col-entry').length <= 2) return;
    entry.remove();
    renderCompareChart();
  } else if (target.classList.contains('compare-col-move-left')) {
    const prev = entry.previousElementSibling;
    if (prev) compareColumnsList.insertBefore(entry, prev);
    renderCompareChart();
  } else if (target.classList.contains('compare-col-move-right')) {
    const next = entry.nextElementSibling;
    if (next) compareColumnsList.insertBefore(next, entry);
    renderCompareChart();
  }
});
compareAddBtn.addEventListener('click', () => {
  addCompareColumn();
});
compareTopNInput.addEventListener('input', () => {
  renderCompareChart();
});

for (const button of tabButtons) {
  button.addEventListener('click', () => {
    const tabName = button.dataset.tab;
    if (!tabName) {
      return;
    }
    activateTab(tabName);
  });
}

activateTab('zones');
refreshSummary();

setStatus(
  restoredZoneCount > 0
    ? `Upload Timeline JSON and Spotify ZIP. Restored ${restoredZoneCount} saved zone${restoredZoneCount === 1 ? '' : 's'}.`
    : 'Upload Timeline JSON and Spotify ZIP. Parsing starts immediately when each file is dropped.',
);

function setStatus(message: string): void {
  statusLine.textContent = message;
}

function activateTab(name: string): void {
  for (const button of tabButtons) {
    button.classList.toggle('active', button.dataset.tab === name);
  }

  for (const panel of tabPanels) {
    panel.classList.toggle('active', panel.id === `tab-${name}`);
  }
}

function setupDropzone(
  zone: HTMLLabelElement,
  input: HTMLInputElement,
  onPicked: (file: File) => Promise<void>,
): void {
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('dragging');
  });

  zone.addEventListener('dragleave', () => {
    zone.classList.remove('dragging');
  });

  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('dragging');
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      void onPicked(file);
    }
  });

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) {
      void onPicked(file);
    }
  });
}

function applyBasemap(): void {
  if (baseLayer) {
    map.removeLayer(baseLayer);
  }

  baseLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  });

  baseLayer.addTo(map);
}

function setupDrawControls(): void {
  const drawControl = new L.Control.Draw({
    position: 'topleft',
    draw: {
      polygon: {
        allowIntersection: true,
        showArea: true,
        finishOn: 'dblclick',
      } as unknown as L.DrawOptions.PolygonOptions,
      polyline: false,
      rectangle: false,
      circle: false,
      marker: false,
      circlemarker: false,
    },
    edit: {
      featureGroup: drawnItems,
      remove: true,
    },
  });

  map.addControl(drawControl);

  map.on(L.Draw.Event.CREATED, (event: unknown) => {
    const e = event as { layerType: string; layer: L.Layer };
    if (e.layerType !== 'polygon') {
      return;
    }

    if (zones.size >= MAX_ZONES) {
      window.alert(`MVP limit reached: ${MAX_ZONES} zones max.`);
      return;
    }

    const polygonLayer = e.layer as L.Polygon;
    drawnItems.addLayer(polygonLayer);

    const nextIndex = zones.size + 1;
    const zoneName = pickZoneName(nextIndex);

    const zone: Zone = {
      id: createZoneId(nextIndex),
      name: zoneName,
      layer: polygonLayer,
    };

    zones.set(zone.id, zone);
    refreshZonesAndViews();
    saveZonesToLocalStorage();
  });

  map.on(L.Draw.Event.EDITED, () => {
    refreshZonesAndViews();
    saveZonesToLocalStorage();
  });

  map.on(L.Draw.Event.DELETED, (event: unknown) => {
    const e = event as { layers: L.LayerGroup };
    const toDelete: string[] = [];
    e.layers.eachLayer((layer) => {
      for (const [zoneId, zone] of zones.entries()) {
        if (zone.layer === layer) {
          toDelete.push(zoneId);
        }
      }
    });

    for (const zoneId of toDelete) {
      zones.delete(zoneId);
    }

    refreshZonesAndViews();
    saveZonesToLocalStorage();
  });
}

function createZoneId(index: number): string {
  return `zone-${Date.now()}-${index}`;
}

function pickZoneName(index: number): string {
  const proposed = `Zone ${index}`;
  try {
    const entered = window.prompt('Zone name?', proposed)?.trim();
    return ensureUniqueZoneName(entered || proposed, null);
  } catch {
    return ensureUniqueZoneName(proposed, null);
  }
}

function renameZone(zoneId: string): void {
  const zone = zones.get(zoneId);
  if (!zone) {
    return;
  }
  zone.name = ensureUniqueZoneName(renameInput.value.trim(), zone.id);
  refreshZonesAndViews();
  saveZonesToLocalStorage();
}

function beginRenameZone(zoneId: string): void {
  const zone = zones.get(zoneId);
  if (!zone) {
    return;
  }

  renamingZoneId = zoneId;
  renameInput.value = zone.name;
  renameOverlay.classList.remove('hidden');
  queueMicrotask(() => {
    renameInput.focus();
    renameInput.select();
  });
}

function submitRename(): void {
  if (!renamingZoneId) {
    closeRenameDialog();
    return;
  }

  const next = renameInput.value.trim();
  if (!next) {
    return;
  }

  renameZone(renamingZoneId);
  closeRenameDialog();
}

function closeRenameDialog(): void {
  renamingZoneId = null;
  renameOverlay.classList.add('hidden');
}

function ensureUniqueZoneName(name: string, selfZoneId: string | null): string {
  const base = name.trim() || 'Zone';

  const taken = new Set(
    [...zones.values()]
      .filter((zone) => zone.id !== selfZoneId)
      .map((zone) => zone.name.toLocaleLowerCase()),
  );

  if (!taken.has(base.toLocaleLowerCase())) {
    return base;
  }

  let index = 2;
  while (taken.has(`${base} (${index})`.toLocaleLowerCase())) {
    index += 1;
  }

  return `${base} (${index})`;
}

async function loadTimelineFile(file: File): Promise<void> {
  setStatus('Parsing timeline JSON...');
  const timelineJson = JSON.parse(await file.text()) as unknown;
  timelinePoints = extractTimelinePoints(timelineJson).sort((a, b) => a.ts - b.ts);
  setStatus(`Timeline loaded: ${timelinePoints.length.toLocaleString()} points.`);
}

async function loadSpotifyFile(file: File): Promise<void> {
  setStatus('Extracting Spotify ZIP...');
  const rawSpotifyEntries = await extractSpotifyEntriesFromZip(file);
  spotifyPlays = extractSpotifyPlays(rawSpotifyEntries).sort((a, b) => a.ts - b.ts);
  setStatus(`Spotify loaded: ${spotifyPlays.length.toLocaleString()} qualifying plays.`);
}

async function refreshDerivedData(): Promise<void> {
  if (timelinePoints.length > 0 && spotifyPlays.length > 0) {
    setStatus('Matching songs to timeline (nearest points + inferred paths between points)...');
    const matchingResult = matchSpotifyToTimeline(spotifyPlays, timelinePoints);
    matchedPlays = matchingResult.matched;
    matchingDiagnostics = matchingResult.diagnostics;
    setStatus('Correlation complete. Draw/edit zones to update analytics.');
  } else {
    matchedPlays = [];
    matchingDiagnostics = buildEmptyDiagnostics(spotifyPlays.length, timelinePoints);
  }

  refreshZonesAndViews();
  zoomToDataIfNeeded();
  renderMatchingDiagnostics();
}

function refreshSummary(): void {
  const unmatched = Math.max(0, spotifyPlays.length - matchedPlays.length);
  const inferred = matchedPlays.filter((play) => play.matchMethod === 'interpolated').length;
  summary.innerHTML = `
    <div class="metric" title="Recorded location points/checkpoints from your Google Timeline export.">
      <strong>Timeline points:</strong> ${timelinePoints.length.toLocaleString()}
    </div>
    <div class="metric" title="Spotify streams where playback exceeded ${MIN_PLAY_MS / 1000} seconds.">
      <strong>Spotify plays (>${MIN_PLAY_MS / 1000}s):</strong> ${spotifyPlays.length.toLocaleString()}
    </div>
    <div class="metric" title="Plays linked to a location, either by nearest timeline point or by interpolating between two nearby timeline points over time.">
      <strong>Matched plays:</strong> ${matchedPlays.length.toLocaleString()}
    </div>
    <div class="metric" title="Plays that could not be linked to any location with current matching rules.">
      <strong>Unmatched plays:</strong> ${unmatched.toLocaleString()}
    </div>
    <div class="metric" title="Subset of matched plays inferred between two timeline points ("connect the dots" mode).">
      <strong>Inferred matches:</strong> ${inferred.toLocaleString()}
    </div>
    <div class="metric" title="Matched plays that are outside all drawn geofence polygons.">
      <strong>${OUTSIDE_ZONE_NAME}:</strong> ${zonedPlays.filter((play) => play.zoneNames.length === 0).length.toLocaleString()}
    </div>
  `;
}

function renderMatchingDiagnostics(): void {
  if (spotifyPlays.length === 0) {
    matchDiagnosticsWrap.innerHTML = '<p class="tiny">Upload Spotify data to see matching diagnostics.</p>';
    timelineYearBar.innerHTML = '<p class="tiny">No timeline data loaded.</p>';
    spotifyMatchBar.innerHTML = '<p class="tiny">No Spotify data loaded.</p>';
    return;
  }

  const reasons = matchingDiagnostics.reasonCounts;
  const reasonRows: Array<{ label: string; count: number; hint: string }> = [
    {
      label: 'Outside timeline range',
      count: reasons['outside-timeline-range'],
      hint: 'Spotify play timestamp is before/after available timeline timestamps.',
    },
    {
      label: 'Large timeline gaps',
      count: reasons['timeline-gap-too-large'],
      hint: `Play sits inside a sparse timeline segment longer than ${(MAX_INTERPOLATED_SEGMENT_MS / 3_600_000).toFixed(0)}h, so interpolation is skipped.`,
    },
    {
      label: 'Too far from nearest point',
      count: reasons['too-far-from-timeline-point'],
      hint: `Nearest timeline point is farther than ${(MAX_MATCH_DELTA_MS / 60_000).toFixed(0)} minutes.`,
    },
  ];

  matchDiagnosticsWrap.innerHTML = `
    <div class="diagnostic-pills">
      ${reasonRows
        .map(
          (row) => `
        <div class="diagnostic-pill" title="${escapeHtml(row.hint)}">
          <span>${escapeHtml(row.label)}</span>
          <strong>${row.count.toLocaleString()}</strong>
        </div>
      `,
        )
        .join('')}
    </div>
  `;

  renderTimelineYearBar();
  renderSpotifyMatchBar();
}

function renderTimelineYearBar(): void {
  const years = matchingDiagnostics.timelineYearCounts;
  const total = years.reduce((sum, item) => sum + item.points, 0);

  if (total === 0 || years.length === 0) {
    timelineYearBar.innerHTML = '<p class="tiny">No timeline points available for year coverage.</p>';
    return;
  }

  timelineYearBar.innerHTML = years
    .map((item) => {
      const width = (item.points / total) * 100;
      const label = width >= 6 ? `${item.year}` : '';
      return `<div class="segment segment-year" style="width:${width.toFixed(4)}%" title="${item.year}: ${item.points.toLocaleString()} points (${((item.points / total) * 100).toFixed(1)}%)">${label}</div>`;
    })
    .join('');
}

function renderSpotifyMatchBar(): void {
  const bins = matchingDiagnostics.spotifyBins;
  if (bins.length === 0) {
    spotifyMatchBar.innerHTML = '<p class="tiny">No Spotify plays available for period coverage.</p>';
    return;
  }

  spotifyMatchBar.innerHTML = bins
    .map((bin) => {
      if (bin.total === 0) {
        return `<div class="segment segment-period segment-empty" title="${escapeHtml(bin.label)}: no Spotify plays"></div>`;
      }

      const ratio = bin.total > 0 ? bin.matched / bin.total : 0;
      const cls = ratio >= 0.75 ? 'segment-good' : ratio >= 0.35 ? 'segment-mixed' : 'segment-bad';
      return `<div class="segment segment-period ${cls}" title="${escapeHtml(bin.label)}: ${bin.matched.toLocaleString()} matched / ${bin.total.toLocaleString()} plays (${(ratio * 100).toFixed(1)}%)"></div>`;
    })
    .join('');
}

function extractTimelinePoints(payload: unknown): TimelinePoint[] {
  const points: TimelinePoint[] = [];
  if (!payload || typeof payload !== 'object') {
    return points;
  }

  const root = payload as Record<string, unknown>;

  if (Array.isArray(root.semanticSegments)) {
    for (const segmentRaw of root.semanticSegments) {
      if (!segmentRaw || typeof segmentRaw !== 'object') {
        continue;
      }

      const segment = segmentRaw as Record<string, unknown>;
      const fallbackTime = parseTimestamp(segment.startTime);

      if (Array.isArray(segment.timelinePath)) {
        for (const pathRaw of segment.timelinePath) {
          if (!pathRaw || typeof pathRaw !== 'object') {
            continue;
          }
          const path = pathRaw as Record<string, unknown>;
          const time = parseTimestamp(path.time) ?? fallbackTime;
          const parsed = parseCoordinateString(path.point);
          if (time !== null && parsed) {
            points.push({ ts: time, lat: parsed.lat, lon: parsed.lon });
          }
        }
      }

      const visit = segment.visit;
      if (visit && typeof visit === 'object') {
        const topCandidate = (visit as Record<string, unknown>).topCandidate;
        if (topCandidate && typeof topCandidate === 'object') {
          const locationText = (topCandidate as Record<string, unknown>).placeLocation;
          const parsed = parseCoordinateString(locationText);
          if (parsed && fallbackTime !== null) {
            points.push({ ts: fallbackTime, lat: parsed.lat, lon: parsed.lon });
          }
        }
      }
    }
  }

  if (Array.isArray(root.locations)) {
    for (const locationRaw of root.locations) {
      if (!locationRaw || typeof locationRaw !== 'object') {
        continue;
      }
      const location = locationRaw as Record<string, unknown>;
      const ts = parseTimestamp(location.timestamp) ?? parseTimestamp(location.timestampMs);
      const latE7 = toNumber(location.latitudeE7);
      const lonE7 = toNumber(location.longitudeE7);
      if (ts !== null && latE7 !== null && lonE7 !== null) {
        points.push({ ts, lat: latE7 / 1e7, lon: lonE7 / 1e7 });
      }
    }
  }

  return dedupeTimelinePoints(points);
}

function dedupeTimelinePoints(points: TimelinePoint[]): TimelinePoint[] {
  const deduped: TimelinePoint[] = [];
  const seen = new Set<string>();

  for (const point of points) {
    const key = `${point.ts}|${point.lat.toFixed(6)}|${point.lon.toFixed(6)}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(point);
    }
  }

  return deduped;
}

async function extractSpotifyEntriesFromZip(file: File): Promise<unknown[]> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const matches = Object.values(zip.files).filter((entry) => {
    if (entry.dir) {
      return false;
    }
    const lowered = entry.name.toLowerCase();
    return lowered.endsWith('.json') && lowered.includes('streaming_history_audio');
  });

  const allEntries: unknown[] = [];
  for (const entry of matches) {
    const text = await entry.async('text');
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      allEntries.push(...parsed);
    }
  }

  return allEntries;
}

function extractSpotifyPlays(entries: unknown[]): SpotifyPlay[] {
  const plays: SpotifyPlay[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }

    const item = raw as Record<string, unknown>;
    const ts = parseTimestamp(item.ts);
    const track = toStringValue(item.master_metadata_track_name);
    const artist = toStringValue(item.master_metadata_album_artist_name);
    const album = toStringValue(item.master_metadata_album_album_name) ?? '';
    const msPlayed = toNumber(item.ms_played) ?? 0;

    if (ts === null || !track || !artist || msPlayed < MIN_PLAY_MS) {
      continue;
    }

    plays.push({ ts, track, artist, album, msPlayed });
  }
  return plays;
}

function matchSpotifyToTimeline(
  plays: SpotifyPlay[],
  points: TimelinePoint[],
): { matched: MatchedPlay[]; diagnostics: MatchDiagnostics } {
  if (points.length === 0) {
    return {
      matched: [],
      diagnostics: {
        ...buildEmptyDiagnostics(plays.length, points),
        reasonCounts: {
          'outside-timeline-range': plays.length,
          'timeline-gap-too-large': 0,
          'too-far-from-timeline-point': 0,
        },
      },
    };
  }

  const timelineTimes = points.map((point) => point.ts);
  const matched: MatchedPlay[] = [];
  const reasonCounts: Record<MatchReason, number> = {
    'outside-timeline-range': 0,
    'timeline-gap-too-large': 0,
    'too-far-from-timeline-point': 0,
  };

  const timelineMinTs = timelineTimes[0];
  const timelineMaxTs = timelineTimes[timelineTimes.length - 1];

  let matchedNearest = 0;
  let matchedInterpolated = 0;

  const spotifyBins = buildSpotifyMonthlyBins(plays);
  const spotifyBinsByMonth = new Map<string, MatchBin>();
  for (const bin of spotifyBins) {
    spotifyBinsByMonth.set(bin.label, bin);
  }

  for (const [index, play] of plays.entries()) {
    if (play.ts < timelineMinTs || play.ts > timelineMaxTs) {
      reasonCounts['outside-timeline-range'] += 1;
      continue;
    }

    const insertion = findInsertionIndex(timelineTimes, play.ts);
    const prev = insertion > 0 ? points[insertion - 1] : null;
    const next = insertion < points.length ? points[insertion] : null;

    let candidate: MatchedPlay | null = null;
    let longGapRejected = false;

    if (prev && next && next.ts > prev.ts && play.ts >= prev.ts && play.ts <= next.ts) {
      const segmentDuration = next.ts - prev.ts;
      if (segmentDuration <= MAX_INTERPOLATED_SEGMENT_MS) {
        const ratio = (play.ts - prev.ts) / segmentDuration;
        candidate = {
          ...play,
          lat: prev.lat + (next.lat - prev.lat) * ratio,
          lon: prev.lon + (next.lon - prev.lon) * ratio,
          matchDeltaMs: Math.min(Math.abs(play.ts - prev.ts), Math.abs(next.ts - play.ts)),
          matchMethod: 'interpolated',
          sourceIndex: index,
        };
      } else {
        longGapRejected = true;
      }
    }

    if (!candidate) {
      const nearestIndex = findClosestIndex(timelineTimes, play.ts);
      const nearest = points[nearestIndex];
      const delta = Math.abs(nearest.ts - play.ts);
      if (delta <= MAX_MATCH_DELTA_MS) {
        candidate = {
          ...play,
          lat: nearest.lat,
          lon: nearest.lon,
          matchDeltaMs: delta,
          matchMethod: 'nearest',
          sourceIndex: index,
        };
      }
    }

    if (candidate) {
      matched.push(candidate);
      if (candidate.matchMethod === 'interpolated') {
        matchedInterpolated += 1;
      } else {
        matchedNearest += 1;
      }
      const targetBin = spotifyBinsByMonth.get(monthKeyFromTs(play.ts));
      if (targetBin) {
        targetBin.matched += 1;
      }
    } else if (longGapRejected) {
      reasonCounts['timeline-gap-too-large'] += 1;
    } else {
      reasonCounts['too-far-from-timeline-point'] += 1;
    }
  }

  return {
    matched,
    diagnostics: {
      reasonCounts,
      matchedNearest,
      matchedInterpolated,
      total: plays.length,
      timelineYearCounts: buildTimelineYearCounts(points),
      spotifyBins,
    },
  };
}

function findInsertionIndex(sortedValues: number[], value: number): number {
  let lo = 0;
  let hi = sortedValues.length;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sortedValues[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  return lo;
}

function findClosestIndex(sortedValues: number[], value: number): number {
  let lo = 0;
  let hi = sortedValues.length - 1;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sortedValues[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (lo === 0) {
    return 0;
  }

  const prev = lo - 1;
  return Math.abs(sortedValues[lo] - value) < Math.abs(sortedValues[prev] - value) ? lo : prev;
}

function refreshZonesAndViews(): void {
  restyleZones();
  recomputeZoneAssignments();
  renderZoneList();
  renderZoneTable();
  renderTopSongsChart();
  renderOverlapChart();
  renderCompareChart();
  renderPointsLayer();
  refreshSummary();
}

function restyleZones(): void {
  const palette = d3.schemeTableau10;
  let index = 0;

  for (const zone of zones.values()) {
    const color = palette[index % palette.length];
    zone.layer.setStyle({ color, weight: 2, fillOpacity: 0.18 });
    zone.layer.unbindTooltip();
    zone.layer.bindTooltip(zone.name, {
      permanent: true,
      direction: 'center',
      className: 'zone-label',
    });
    zone.layer.off('click');
    zone.layer.on('click', (event: L.LeafletMouseEvent) => {
      event.originalEvent.preventDefault();
      beginRenameZone(zone.id);
    });
    zone.layer.off('contextmenu');
    zone.layer.on('contextmenu', (event: L.LeafletMouseEvent) => {
      event.originalEvent.preventDefault();
      beginRenameZone(zone.id);
    });
    index += 1;
  }
}

function recomputeZoneAssignments(): void {
  zonedPlays = matchedPlays.map((play) => {
    const matched = findAllZonesForPoint(play.lat, play.lon);
    return {
      ...play,
      zoneIds: matched.map((z) => z.id),
      zoneNames: matched.map((z) => z.name),
    };
  });
}

function findAllZonesForPoint(lat: number, lon: number): Zone[] {
  const candidate = L.latLng(lat, lon);
  const result: Zone[] = [];
  for (const zone of zones.values()) {
    if (!zone.layer.getBounds().contains(candidate)) {
      continue;
    }
    if (leafletPolygonContains(zone.layer, lat, lon)) {
      result.push(zone);
    }
  }
  return result;
}

function leafletPolygonContains(layer: L.Polygon, lat: number, lon: number): boolean {
  const geo = layer.toGeoJSON() as { geometry?: { type?: string; coordinates?: unknown } };
  const geometry = geo.geometry;
  if (!geometry || !geometry.type || !geometry.coordinates) {
    return false;
  }

  if (geometry.type === 'Polygon') {
    return polygonContains(geometry.coordinates as number[][][], lon, lat);
  }

  if (geometry.type === 'MultiPolygon') {
    const multi = geometry.coordinates as number[][][][];
    return multi.some((poly) => polygonContains(poly, lon, lat));
  }

  return false;
}

function polygonContains(rings: number[][][], lon: number, lat: number): boolean {
  if (rings.length === 0) {
    return false;
  }
  const inOuter = pointInRing(rings[0], lon, lat);
  if (!inOuter) {
    return false;
  }

  for (let i = 1; i < rings.length; i += 1) {
    if (pointInRing(rings[i], lon, lat)) {
      return false;
    }
  }

  return true;
}

function pointInRing(ring: number[][], lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];

    const intersects =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || Number.EPSILON) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function buildZoneSongMap(): Map<string, SongAggregate[]> {
  const byZone = new Map<string, Map<string, SongAggregate>>();

  for (const play of zonedPlays) {
    const keys = play.zoneNames.length > 0 ? play.zoneNames : [OUTSIDE_ZONE_NAME];
    const songKey = `${play.track}::${play.artist}`;

    for (const zoneKey of keys) {
      if (!byZone.has(zoneKey)) {
        byZone.set(zoneKey, new Map<string, SongAggregate>());
      }

      const zoneSongs = byZone.get(zoneKey)!;
      const existing = zoneSongs.get(songKey);
      if (existing) {
        existing.plays += 1;
      } else {
        zoneSongs.set(songKey, {
          track: play.track,
          artist: play.artist,
          plays: 1,
        });
      }
    }
  }

  const flattened = new Map<string, SongAggregate[]>();
  for (const [zoneName, songs] of byZone.entries()) {
    flattened.set(
      zoneName,
      [...songs.values()].sort((a, b) => b.plays - a.plays || a.track.localeCompare(b.track)),
    );
  }
  return flattened;
}

function renderZoneList(): void {
  if (zones.size === 0 && matchedPlays.length === 0) {
    zoneList.innerHTML = '<p class="tiny">No zones yet. Draw polygons on the map.</p>';
    return;
  }

  const counts = new Map<string, number>();
  for (const play of zonedPlays) {
    const keys = play.zoneNames.length > 0 ? play.zoneNames : [OUTSIDE_ZONE_NAME];
    for (const key of keys) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const items = [...zones.values()].map((zone) => {
    const count = counts.get(zone.name) ?? 0;
    return `
      <div class="zone-pill">
        <span>${escapeHtml(zone.name)}</span>
        <div class="zone-pill-actions">
          <strong>${count.toLocaleString()} plays</strong>
          <button class="rename-btn" type="button" data-zone-rename-id="${escapeHtml(zone.id)}">Rename</button>
        </div>
      </div>
    `;
  });

  if (matchedPlays.length > 0) {
    const outsideCount = counts.get(OUTSIDE_ZONE_NAME) ?? 0;
    items.push(
      `<div class="zone-pill"><span>${escapeHtml(OUTSIDE_ZONE_NAME)}</span><strong>${outsideCount.toLocaleString()} plays</strong></div>`,
    );
  }

  zoneList.innerHTML = items.join('');
}

function renderZoneTable(): void {
  const zoneSongs = buildZoneSongMap();

  if (zoneSongs.size === 0) {
    zoneTableWrap.innerHTML = '<p class="tiny">No zoned song plays yet.</p>';
    return;
  }

  const rows: string[] = [];
  for (const [zoneName, songs] of [...zoneSongs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const zone = findZoneByName(zoneName);
    const zoneCell = zone
      ? `${escapeHtml(zoneName)} <button class="rename-btn" type="button" data-zone-rename-id="${escapeHtml(zone.id)}">Rename</button>`
      : escapeHtml(zoneName);
    const total = songs.reduce((sum, song) => sum + song.plays, 0);
    const top = songs
      .slice(0, 10)
      .map((song) => `${escapeHtml(song.track)} — ${escapeHtml(song.artist)} (${song.plays})`)
      .join('<br/>');

    rows.push(`
      <tr>
        <td>${zoneCell}</td>
        <td>${total.toLocaleString()}</td>
        <td>${top}</td>
      </tr>
    `);
  }

  zoneTableWrap.innerHTML = `
    <table class="results-table">
      <thead>
        <tr>
          <th>Zone</th>
          <th>Total plays</th>
          <th>Top songs</th>
        </tr>
      </thead>
      <tbody>
        ${rows.join('')}
      </tbody>
    </table>
  `;

  const zoneNames = [...zoneSongs.keys()].sort((a, b) => a.localeCompare(b));
  const previous = zoneSelect.value;
  zoneSelect.innerHTML = zoneNames
    .map((zoneName) => `<option value="${escapeHtml(zoneName)}">${escapeHtml(zoneName)}</option>`)
    .join('');

  if (zoneNames.includes(previous)) {
    zoneSelect.value = previous;
  }
  // Sync compare column zone options
  syncCompareSelectOptions();
}

function renderTopSongsChart(): void {
  topSongsChart.innerHTML = '';
  const zoneSongs = buildZoneSongMap();
  const zoneName = zoneSelect.value;
  const source = zoneSongs.get(zoneName) ?? [];
  const data: SongAggregate[] = source.slice(0, 12);

  if (data.length === 0) {
    topSongsChart.innerHTML = '<p class="tiny">Pick a zone with matched plays to see a chart.</p>';
    return;
  }

  const width = Math.max(480, topSongsChart.clientWidth || 480);
  const height = 360;
  const margin = { top: 20, right: 20, bottom: 20, left: 260 };

  const x = d3
    .scaleLinear()
    .domain([0, d3.max(data, (d: SongAggregate) => d.plays) ?? 1])
    .nice()
    .range([margin.left, width - margin.right]);

  const y = d3
    .scaleBand<string>()
    .domain(data.map((d: SongAggregate) => `${truncate(d.track, 26)} — ${truncate(d.artist, 20)}`))
    .range([margin.top, height - margin.bottom])
    .padding(0.15);

  const svg = d3
    .create('svg')
    .attr('viewBox', `0 0 ${width} ${height}`)
    .attr('width', '100%')
    .attr('height', height);

  svg
    .append('g')
    .attr('transform', `translate(0,${height - margin.bottom})`)
    .call(d3.axisBottom(x).ticks(6).tickFormat(d3.format('d')));

  svg
    .append('g')
    .attr('transform', `translate(${margin.left},0)`)
    .call(d3.axisLeft(y).tickSizeOuter(0));

  svg
    .append('g')
    .selectAll('rect')
    .data(data)
    .join('rect')
    .attr('x', margin.left)
    .attr('y', (d: SongAggregate) => y(`${truncate(d.track, 26)} — ${truncate(d.artist, 20)}`) ?? 0)
    .attr('width', (d: SongAggregate) => x(d.plays) - margin.left)
    .attr('height', y.bandwidth())
    .attr('fill', '#4f46e5');

  svg
    .append('g')
    .selectAll('text')
    .data(data)
    .join('text')
    .attr('x', (d: SongAggregate) => x(d.plays) + 6)
    .attr(
      'y',
      (d: SongAggregate) =>
        (y(`${truncate(d.track, 26)} — ${truncate(d.artist, 20)}`) ?? 0) + y.bandwidth() / 2,
    )
    .attr('dominant-baseline', 'middle')
    .attr('font-size', 12)
    .text((d: SongAggregate) => `${d.plays}`);

  const topNode = svg.node();
  if (topNode) {
    topSongsChart.append(topNode);
  }
}

function renderOverlapChart(): void {
  overlapChart.innerHTML = '';
  const songs = new Map<string, { playCount: number; zones: Set<string>; label: string }>();

  for (const play of zonedPlays) {
    if (play.zoneNames.length === 0) {
      continue;
    }
    const key = `${play.track}::${play.artist}`;
    if (!songs.has(key)) {
      songs.set(key, {
        playCount: 0,
        zones: new Set<string>(),
        label: `${play.track} — ${play.artist}`,
      });
    }

    const target = songs.get(key)!;
    target.playCount += 1;
    for (const zoneName of play.zoneNames) {
      target.zones.add(zoneName);
    }
  }

  const data: OverlapPoint[] = [...songs.values()].map((entry) => ({
    label: entry.label,
    playCount: entry.playCount,
    zoneCount: entry.zones.size,
  }));

  if (data.length === 0) {
    overlapChart.innerHTML = '<p class="tiny">No zoned plays yet for overlap view.</p>';
    return;
  }

  const width = Math.max(600, overlapChart.clientWidth || 600);
  const height = 340;
  const margin = { top: 20, right: 20, bottom: 44, left: 56 };

  const x = d3
    .scaleLinear()
    .domain([1, d3.max(data, (d: OverlapPoint) => d.zoneCount) ?? 1])
    .nice()
    .range([margin.left, width - margin.right]);

  const y = d3
    .scaleLinear()
    .domain([0, d3.max(data, (d: OverlapPoint) => d.playCount) ?? 1])
    .nice()
    .range([height - margin.bottom, margin.top]);

  const r = d3
    .scaleSqrt()
    .domain([0, d3.max(data, (d: OverlapPoint) => d.playCount) ?? 1])
    .range([3, 14]);

  const color = d3
    .scaleSequential(d3.interpolateTurbo)
    .domain([1, Math.max(2, d3.max(data, (d: OverlapPoint) => d.zoneCount) ?? 1)]);

  const svg = d3
    .create('svg')
    .attr('viewBox', `0 0 ${width} ${height}`)
    .attr('width', '100%')
    .attr('height', height);

  svg
    .append('g')
    .selectAll<SVGCircleElement, OverlapPoint>('circle')
    .data(data)
    .join('circle')
    .attr('cx', (d: OverlapPoint) => x(d.zoneCount))
    .attr('cy', (d: OverlapPoint) => y(d.playCount))
    .attr('r', (d: OverlapPoint) => r(d.playCount))
    .attr('fill', (d: OverlapPoint) => color(d.zoneCount))
    .attr('fill-opacity', 0.72)
    .append('title')
    .text((d: OverlapPoint) => `${d.label}\nZones: ${d.zoneCount}\nPlays: ${d.playCount}`);

  svg
    .append('text')
    .attr('x', width / 2)
    .attr('y', height - 8)
    .attr('text-anchor', 'middle')
    .attr('font-size', 12)
    .text('Number of zones where song appears');

  svg
    .append('text')
    .attr('x', -height / 2)
    .attr('y', 14)
    .attr('transform', 'rotate(-90)')
    .attr('text-anchor', 'middle')
    .attr('font-size', 12)
    .text('Total plays');

  const overlapNode = svg.node();
  if (overlapNode) {
    overlapChart.append(overlapNode);
  }
}

function buildCompareColEntry(zoneName: string, optionsHtml: string): HTMLDivElement {
  const entry = document.createElement('div');
  entry.className = 'compare-col-entry';
  entry.innerHTML = `<select class="compare-col-select">${optionsHtml}</select><button type="button" class="compare-col-btn compare-col-move-left" title="Move left">&#8592;</button><button type="button" class="compare-col-btn compare-col-move-right" title="Move right">&#8594;</button><button type="button" class="compare-col-btn compare-col-remove" title="Remove">&#215;</button>`;
  const sel = entry.querySelector<HTMLSelectElement>('.compare-col-select')!;
  if (zoneName) sel.value = zoneName;
  return entry;
}

function addCompareColumn(zoneName?: string): void {
  const namedZoneNames = [...zones.values()].map((z) => z.name).sort((a, b) => a.localeCompare(b));
  const optionsHtml = namedZoneNames
    .map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`)
    .join('');
  const entry = buildCompareColEntry(zoneName ?? namedZoneNames[0] ?? '', optionsHtml);
  compareColumnsList.appendChild(entry);
}

function syncCompareSelectOptions(): void {
  const namedZoneNames = [...zones.values()].map((z) => z.name).sort((a, b) => a.localeCompare(b));
  const optionsHtml = namedZoneNames
    .map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`)
    .join('');
  const existing = [...compareColumnsList.querySelectorAll<HTMLSelectElement>('.compare-col-select')];
  if (existing.length === 0) {
    if (namedZoneNames.length >= 1) addCompareColumn(namedZoneNames[0]);
    if (namedZoneNames.length >= 2) addCompareColumn(namedZoneNames[1]);
  } else {
    for (const sel of existing) {
      const prev = sel.value;
      sel.innerHTML = optionsHtml;
      if (namedZoneNames.includes(prev)) sel.value = prev;
    }
  }
}

function renderCompareChart(): void {
  compareChart.innerHTML = '';
  const zoneNames = [...compareColumnsList.querySelectorAll<HTMLSelectElement>('.compare-col-select')]
    .map((s) => s.value)
    .filter((v) => v !== '');
  const topN = Math.max(3, Math.min(50, parseInt(compareTopNInput.value, 10) || 20));

  if (zoneNames.length < 2) {
    compareChart.innerHTML = '<p class="tiny">Add at least two zones to compare.</p>';
    return;
  }

  const zoneSongs = buildZoneSongMap();
  type ColData = { name: string; songs: SongAggregate[]; rankMap: Map<string, number> };
  const columns: ColData[] = zoneNames.map((name) => {
    const songs = (zoneSongs.get(name) ?? []).slice(0, topN);
    const rankMap = new Map<string, number>();
    songs.forEach((s, i) => rankMap.set(`${s.track}::${s.artist}`, i + 1));
    return { name, songs, rankMap };
  });

  if (columns.every((c) => c.songs.length === 0)) {
    compareChart.innerHTML = '<p class="tiny">No plays in the selected zones yet.</p>';
    return;
  }

  const N = columns.length;
  const labelW = 190;    // outer label area
  const rankW = 30;      // rank number width beside dots
  const dotGap = 8;      // gap between dot and rank number
  const colSpacing = 270; // distance between adjacent column dots
  const svgWidth = labelW + rankW + (N - 1) * colSpacing + rankW + labelW;
  const rowH = 28;
  const maxRows = Math.max(...columns.map((c) => c.songs.length));
  const mTop = 52;
  const mBot = 20;
  const svgHeight = mTop + maxRows * rowH + mBot;
  const getDotX = (i: number) => labelW + rankW + i * colSpacing;
  const cPalette = d3.schemeTableau10;

  const svg = d3
    .create('svg')
    .attr('viewBox', `0 0 ${svgWidth} ${svgHeight}`)
    .attr('width', svgWidth)
    .attr('height', svgHeight)
    .attr('font-family', 'inherit')
    .attr('font-size', 12);

  // Column headers
  for (let ci = 0; ci < N; ci++) {
    svg.append('text')
      .attr('x', getDotX(ci))
      .attr('y', 28)
      .attr('text-anchor', 'middle')
      .attr('font-weight', '600')
      .attr('fill', '#3a3a3a')
      .text(columns[ci].name);
  }

  // Bezier lines between adjacent column pairs
  for (let ci = 0; ci < N - 1; ci++) {
    const colA = columns[ci];
    const colB = columns[ci + 1];
    const x1 = getDotX(ci);
    const x2 = getDotX(ci + 1);
    const cx1 = x1 + colSpacing / 3;
    const cx2 = x2 - colSpacing / 3;
    for (const [i, s] of colA.songs.entries()) {
      const key = `${s.track}::${s.artist}`;
      const rB = colB.rankMap.get(key);
      if (rB === undefined) continue;
      const y1 = mTop + i * rowH + rowH / 2;
      const y2 = mTop + (rB - 1) * rowH + rowH / 2;
      const delta = rB - (i + 1);
      const lineColor = delta < 0 ? '#1e73be' : delta > 0 ? '#c0392b' : '#888';
      svg
        .append('path')
        .attr('d', `M${x1},${y1} C${cx1},${y1} ${cx2},${y2} ${x2},${y2}`)
        .attr('fill', 'none')
        .attr('stroke', lineColor)
        .attr('stroke-width', 1.8)
        .attr('stroke-opacity', delta === 0 ? 0.4 : 0.65)
        .append('title')
        .text(`${key.split('::')[0]}: #${i + 1} in ${colA.name} → #${rB} in ${colB.name} (${delta > 0 ? '+' : ''}${delta})`);
    }
  }

  // Dots and labels per column
  for (let ci = 0; ci < N; ci++) {
    const col = columns[ci];
    const dotx = getDotX(ci);
    const isFirst = ci === 0;
    const isLast = ci === N - 1;
    for (const [i, s] of col.songs.entries()) {
      const key = `${s.track}::${s.artist}`;
      const cy = mTop + i * rowH + rowH / 2;
      const rank = i + 1;
      const inPrev = ci > 0 && columns[ci - 1].rankMap.has(key);
      const inNext = ci < N - 1 && columns[ci + 1].rankMap.has(key);
      const connected = inPrev || inNext;
      const dotColor = cPalette[i % cPalette.length];

      svg.append('circle')
        .attr('cx', dotx).attr('cy', cy).attr('r', 5)
        .attr('fill', dotColor).attr('fill-opacity', connected ? 1 : 0.3)
        .append('title')
        .text(`${s.track} — ${s.artist}\n#${rank} in ${col.name} (${s.plays} plays)`);

      if (isFirst) {
        // Rank number to the left of dot
        svg.append('text')
          .attr('x', dotx - dotGap).attr('y', cy)
          .attr('dominant-baseline', 'middle').attr('text-anchor', 'end')
          .attr('fill', '#aaa').attr('font-size', 11)
          .text(`${rank}`);
        // Song label further left
        svg.append('text')
          .attr('x', dotx - rankW - dotGap).attr('y', cy)
          .attr('dominant-baseline', 'middle').attr('text-anchor', 'end')
          .attr('fill', connected ? '#3a3a3a' : '#ccc')
          .text(`${truncate(s.track, 22)} — ${truncate(s.artist, 16)}`)
          .append('title').text(`${s.track} — ${s.artist} (${s.plays} plays)`);
      } else if (isLast) {
        // Rank number to the right of dot
        svg.append('text')
          .attr('x', dotx + dotGap).attr('y', cy)
          .attr('dominant-baseline', 'middle').attr('text-anchor', 'start')
          .attr('fill', '#aaa').attr('font-size', 11)
          .text(`${rank}`);
        // Song label further right
        svg.append('text')
          .attr('x', dotx + rankW + dotGap).attr('y', cy)
          .attr('dominant-baseline', 'middle').attr('text-anchor', 'start')
          .attr('fill', connected ? '#3a3a3a' : '#ccc')
          .text(`${truncate(s.track, 22)} — ${truncate(s.artist, 16)}`)
          .append('title').text(`${s.track} — ${s.artist} (${s.plays} plays)`);
      } else {
        // Middle column: tiny rank below dot
        svg.append('text')
          .attr('x', dotx).attr('y', cy + 7)
          .attr('dominant-baseline', 'hanging').attr('text-anchor', 'middle')
          .attr('fill', '#bbb').attr('font-size', 9)
          .text(`${rank}`);
      }
    }
  }

  const node = svg.node();
  if (node) compareChart.appendChild(node);
}

function renderPointsLayer(): void {
  if (zonedPlays.length === 0) {
    return;
  }

  const palette = d3.schemeTableau10;
  const zoneOrder = [...zones.values()].map((zone) => zone.name);
  const step = Math.max(1, Math.ceil(zonedPlays.length / MAX_RENDERED_POINTS));

  for (let index = 0; index < zonedPlays.length; index += step) {
    const play = zonedPlays[index];
    const zoneIndex = play.zoneNames.length > 0 ? zoneOrder.indexOf(play.zoneNames[0]) : -1;
    const color = zoneIndex >= 0 ? palette[zoneIndex % palette.length] : '#475569';

    const marker = L.circleMarker([play.lat, play.lon], {
      radius: 2.8,
      weight: 0,
      color,
      fillColor: color,
      fillOpacity: 0.55,
    });

    marker.bindTooltip(
      `${play.track} — ${play.artist} (${play.zoneNames.length > 0 ? play.zoneNames.join(', ') : OUTSIDE_ZONE_NAME}, ${play.matchMethod})`,

      { direction: 'top' },
    );

    pointsLayer.addLayer(marker);
  }
}

function zoomToDataIfNeeded(): void {
  if (matchedPlays.length === 0) {
    return;
  }
  const bounds = L.latLngBounds(matchedPlays.map((play) => [play.lat, play.lon] as [number, number]));
  if (bounds.isValid()) {
    map.fitBounds(bounds.pad(0.08));
  }
}

function parseCoordinateString(value: unknown): { lat: number; lon: number } | null {
  if (typeof value !== 'string') {
    return null;
  }

  const pointMatch = value.match(/(-?\d+(?:\.\d+)?)°\s*,\s*(-?\d+(?:\.\d+)?)°/);
  if (pointMatch) {
    return {
      lat: Number(pointMatch[1]),
      lon: Number(pointMatch[2]),
    };
  }

  const geoMatch = value.match(/geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i);
  if (geoMatch) {
    return {
      lat: Number(geoMatch[1]),
      lon: Number(geoMatch[2]),
    };
  }

  return null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric > 1e12 ? numeric : numeric * 1000;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function toStringValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildEmptyDiagnostics(totalSpotify: number, points: TimelinePoint[]): MatchDiagnostics {
  return {
    reasonCounts: {
      'outside-timeline-range': 0,
      'timeline-gap-too-large': 0,
      'too-far-from-timeline-point': totalSpotify,
    },
    matchedNearest: 0,
    matchedInterpolated: 0,
    total: totalSpotify,
    timelineYearCounts: buildTimelineYearCounts(points),
    spotifyBins: buildSpotifyMonthlyBins(spotifyPlays),
  };
}

function buildTimelineYearCounts(points: TimelinePoint[]): Array<{ year: number; points: number }> {
  const yearCounts = new Map<number, number>();
  for (const point of points) {
    const year = new Date(point.ts).getUTCFullYear();
    yearCounts.set(year, (yearCounts.get(year) ?? 0) + 1);
  }
  return [...yearCounts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([year, count]) => ({ year, points: count }));
}

function buildSpotifyMonthlyBins(plays: SpotifyPlay[]): MatchBin[] {
  if (plays.length === 0) {
    return [];
  }

  const minTs = plays[0].ts;
  const maxTs = plays[plays.length - 1].ts;

  const cursor = new Date(Date.UTC(new Date(minTs).getUTCFullYear(), new Date(minTs).getUTCMonth(), 1));
  const end = new Date(Date.UTC(new Date(maxTs).getUTCFullYear(), new Date(maxTs).getUTCMonth(), 1));

  const bins: MatchBin[] = [];
  while (cursor.getTime() <= end.getTime()) {
    const startTs = cursor.getTime();
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth();
    const next = new Date(Date.UTC(year, month + 1, 1));
    bins.push({
      label: `${year}-${String(month + 1).padStart(2, '0')}`,
      startTs,
      endTs: next.getTime(),
      total: 0,
      matched: 0,
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  const binsByMonth = new Map<string, MatchBin>();
  for (const bin of bins) {
    binsByMonth.set(bin.label, bin);
  }

  for (const play of plays) {
    const bin = binsByMonth.get(monthKeyFromTs(play.ts));
    if (bin) {
      bin.total += 1;
    }
  }

  return bins;
}

function monthKeyFromTs(ts: number): string {
  const date = new Date(ts);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function findZoneByName(name: string): Zone | null {
  for (const zone of zones.values()) {
    if (zone.name === name) {
      return zone;
    }
  }
  return null;
}

function saveZonesToLocalStorage(): void {
  const payload: StoredZone[] = [];

  for (const zone of zones.values()) {
    const geo = zone.layer.toGeoJSON() as { geometry?: { type?: string; coordinates?: unknown } };
    const geometry = geo.geometry;
    if (geometry?.type !== 'Polygon' || !Array.isArray(geometry.coordinates)) {
      continue;
    }

    payload.push({
      id: zone.id,
      name: zone.name,
      coordinates: geometry.coordinates as number[][][],
    });
  }

  window.localStorage.setItem(ZONES_STORAGE_KEY, JSON.stringify(payload));
}

function restoreZonesFromLocalStorage(): number {
  const raw = window.localStorage.getItem(ZONES_STORAGE_KEY);
  if (!raw) {
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return 0;
  }

  if (!Array.isArray(parsed)) {
    return 0;
  }

  let restored = 0;
  for (const item of parsed) {
    if (zones.size >= MAX_ZONES) {
      break;
    }
    if (!item || typeof item !== 'object') {
      continue;
    }

    const zone = item as StoredZone;
    if (!zone.id || !zone.name || !Array.isArray(zone.coordinates)) {
      continue;
    }

    const latLngRings = zone.coordinates.map((ring) =>
      ring.map((point) => [point[1], point[0]] as [number, number]),
    );

    const layer = L.polygon(latLngRings);
    drawnItems.addLayer(layer);
    zones.set(zone.id, { id: zone.id, name: zone.name, layer });
    restored += 1;
  }

  if (restored > 0) {
    refreshZonesAndViews();
  }

  return restored;
}
