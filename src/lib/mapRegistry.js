// ---------------------------------------------------------------------------
// mapRegistry.js
//
// This module holds every Leaflet instance (the map itself, tile layers,
// marker objects, polylines, edge-label markers). NONE of this lives inside
// Alpine's reactive `x-data` object. Leaflet mutates these instances very
// frequently (drag handlers, internal Leaflet state, DOM nodes attached to
// `_leaflet_id`, etc.) and if Alpine's Proxy wraps them, Leaflet's internal
// assumptions about object identity and non-enumerable properties break in
// subtle, hard-to-debug ways (duplicated DOM nodes, drag handlers firing
// twice, memory leaks, infinite reactivity loops).
//
// The rule enforced throughout this file and graphApp.js is:
//   -> Alpine's x-data only ever stores plain, serializable data
//      (numbers, strings, plain arrays/objects of primitives).
//   -> Every Leaflet object (L.Map, L.Marker, L.Polyline, L.LayerGroup,
//      L.TileLayer, L.DivIcon) lives ONLY in this module-scope registry.
//   -> Alpine methods call the pure functions exported here, passing plain
//      values in and getting plain values (or nothing) back.
// ---------------------------------------------------------------------------

import L from 'leaflet';
import { toBlob, toJpeg } from 'html-to-image';
import { layoutCallouts, samplePolylines } from './labelLayout.js';

/** @type {{
 *   map: import('leaflet').Map | null,
 *   tileDark: import('leaflet').TileLayer | null,
 *   tileLight: import('leaflet').TileLayer | null,
 *   markerLayers: Record<string, import('leaflet').LayerGroup>,
 *   polylineLayers: Record<string, import('leaflet').LayerGroup>,
 *   edgeLabelLayers: Record<string, import('leaflet').LayerGroup>,
 *   markerIndex: Record<string, import('leaflet').Marker>,
 *   requestVersion: Record<string, number>,
 * }}
 */
export const registry = {
  map: null,
  tileDark: null,
  tileLight: null,
  // one LayerGroup per route id, each holding that route's vertex markers
  markerLayers: {},
  // one LayerGroup per route id, each holding that route's polyline segments
  polylineLayers: {},
  // one LayerGroup per route id, each holding that route's edge distance labels
  edgeLabelLayers: {},
  // flat index: markerId -> L.Marker, for quick lookup on drag events
  markerIndex: {},
  // per-route counter used to discard stale async OSRM responses
  requestVersion: {},
  // routeId -> callout descriptors (vertex names + edge labels) and their markers
  labelItems: {},
  // routeId -> array of polylines (arrays of [lat,lng]) used as label obstacles
  routeLines: {},
  vertexSize: 32,
};

// Tile Terang (OpenStreetMap standar - bersih & jelas untuk cetak laporan)
export const TILE_LIGHT_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

// Tile Gelap (Alternatif Esri Dark Gray tanpa API key)
export const TILE_DARK_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';

const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; Esri';
/**
 * Create the Leaflet map once and attach it to the given DOM element id.
 * Safe to call more than once; subsequent calls are no-ops.
 */
export function initMap(elementId, center, zoom, mapStyle, onMapClick) {
  if (registry.map) return registry.map;

  const map = L.map(elementId, {
    center,
    zoom,
    zoomControl: true,
    attributionControl: true,
    preferCanvas: true,
  });

  registry.tileDark = L.tileLayer(TILE_DARK_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    subdomains: 'abcd',
    crossOrigin: 'anonymous',
  });
  registry.tileLight = L.tileLayer(TILE_LIGHT_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    subdomains: 'abcd',
    crossOrigin: 'anonymous',
  });

  (mapStyle === 'light' ? registry.tileLight : registry.tileDark).addTo(map);

  // Callout positions are in screen pixels, so re-run the layout whenever the
  // view changes (zoom changes pixel distances; pan changes the visible edge).
  map.on('zoomend moveend resize', scheduleLabelLayout);

  map.on('click', (e) => {
    if (typeof onMapClick === 'function') {
      onMapClick(e.latlng.lat, e.latlng.lng);
    }
  });

  registry.map = map;

  // Leaflet sometimes measures its container before layout settles
  // (flex/grid parents especially); re-measure after first paint.
  setTimeout(() => map.invalidateSize(), 0);
  setTimeout(() => map.invalidateSize(), 250);

  return map;
}

export function setMapStyle(mapStyle) {
  if (!registry.map) return;
  const { map, tileDark, tileLight } = registry;
  if (mapStyle === 'light') {
    if (map.hasLayer(tileDark)) map.removeLayer(tileDark);
    if (!map.hasLayer(tileLight)) tileLight.addTo(map);
  } else {
    if (map.hasLayer(tileLight)) map.removeLayer(tileLight);
    if (!map.hasLayer(tileDark)) tileDark.addTo(map);
  }
}

export function flyTo(center, zoom) {
  if (!registry.map) return;
  registry.map.setView(center, zoom, { animate: true });
}

export function invalidateSize() {
  if (!registry.map) return;
  registry.map.invalidateSize();
}

function ensureRouteLayers(routeId) {
  if (!registry.markerLayers[routeId]) {
    registry.markerLayers[routeId] = L.layerGroup();
  }
  if (!registry.polylineLayers[routeId]) {
    registry.polylineLayers[routeId] = L.layerGroup();
  }
  if (!registry.edgeLabelLayers[routeId]) {
    registry.edgeLabelLayers[routeId] = L.layerGroup();
  }
}

/** Remove every layer belonging to a route from both the map and the registry. */
export function destroyRouteLayers(routeId) {
  const { map } = registry;
  [registry.markerLayers, registry.polylineLayers, registry.edgeLabelLayers].forEach((bucket) => {
    const layer = bucket[routeId];
    if (layer) {
      if (map && map.hasLayer(layer)) map.removeLayer(layer);
      layer.clearLayers();
      delete bucket[routeId];
    }
  });
  Object.keys(registry.markerIndex).forEach((markerId) => {
    if (markerId.startsWith(routeId + '::')) {
      delete registry.markerIndex[markerId];
    }
  });
  delete registry.labelItems[routeId];
  delete registry.routeLines[routeId];
}

function vertexDivIcon(color, label, isActive, size = 32) {
  return L.divIcon({
    className: '',
    html: `<div class="gr-vertex-marker" style="width:${size}px;height:${size}px;font-size:${Math.max(8, Math.round(size * 0.4))}px;background:${color};${
      isActive ? 'outline:3px solid rgba(255,255,255,0.55);outline-offset:2px;' : ''
    }">${label}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

/** 1.3245 km -> "1.325" (metres, Indonesian thousands separator). */
export function formatMeters(km) {
  return String(Math.round(km * 1000)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/**
 * The point halfway along a polyline (by length, not by vertex count — a
 * 2-point edge must label its middle, not its end), plus the segment it lies
 * on so the label can sit perpendicular to the road there.
 */
function polylineMidpoint(latlngs) {
  if (latlngs.length < 2) return { point: latlngs[0], prev: latlngs[0], next: latlngs[0] };
  const kx = Math.cos((latlngs[0][0] * Math.PI) / 180); // shrink lng by latitude
  const segLen = (a, b) => Math.hypot(b[0] - a[0], (b[1] - a[1]) * kx);
  let total = 0;
  for (let i = 1; i < latlngs.length; i++) total += segLen(latlngs[i - 1], latlngs[i]);
  let half = total / 2;
  for (let i = 1; i < latlngs.length; i++) {
    const a = latlngs[i - 1];
    const b = latlngs[i];
    const len = segLen(a, b);
    if (half <= len || i === latlngs.length - 1) {
      const t = len ? Math.min(1, half / len) : 0;
      return { point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], prev: a, next: b };
    }
    half -= len;
  }
  return { point: latlngs[0], prev: latlngs[0], next: latlngs[1] };
}

/**
 * Full redraw of a single route's markers + polyline segments + edge labels.
 * `route` is a PLAIN object (already unwrapped from Alpine's proxy by the
 * caller via Alpine.raw / structuredClone) — this function never stores it,
 * it only reads primitive values out of it to build fresh Leaflet objects.
 *
 * @param {object} route - { id, color, vertices: [{id,lat,lng,name,auto}], edges: [{distanceKm, geometry, fallback, roadName}] }
 * @param {boolean} isActiveRoute
 * @param {(routeId: string, vertexId: string, lat: number, lng: number) => void} onDragEnd
 * @param {(routeId: string, vertexId: string) => void} onMarkerClick
 */
export function renderRoute(
  route,
  isActiveRoute,
  onDragEnd,
  onMarkerClick,
  vertexSize = 32,
  showVertexNames = true,
  showEdgeRoadNames = true,
  showEdgeLabels = true,
  compactEdgeLabels = false
) {
  const { map } = registry;
  if (!map) return;

  destroyRouteLayers(route.id);
  ensureRouteLayers(route.id);

  const markerLayer = registry.markerLayers[route.id];
  const polylineLayer = registry.polylineLayers[route.id];
  const labelLayer = registry.edgeLabelLayers[route.id];
  const labelItems = [];
  const routeLines = [];
  registry.vertexSize = vertexSize;

  route.vertices.forEach((vertex, index) => {
    const label = `V${index + 1}`;
    const marker = L.marker([vertex.lat, vertex.lng], {
      draggable: true,
      icon: vertexDivIcon(route.color, label, isActiveRoute, vertexSize),
      title: vertex.name || label,
    });
    if (showVertexNames) {
      const prev = route.vertices[index - 1];
      const next = route.vertices[index + 1];
      labelItems.push({
        kind: 'vertex',
        index,
        latlng: [vertex.lat, vertex.lng],
        prev: prev ? [prev.lat, prev.lng] : null,
        next: next ? [next.lat, next.lng] : null,
        lines: [vertex.name || label],
        color: route.color,
      });
    }

    marker.on('dragend', (e) => {
      const pos = e.target.getLatLng();
      onDragEnd(route.id, vertex.id, pos.lat, pos.lng);
    });
    marker.on('click', () => onMarkerClick(route.id, vertex.id));

    const markerId = `${route.id}::${vertex.id}`;
    registry.markerIndex[markerId] = marker;
    marker.addTo(markerLayer);
  });

  (route.edges || []).forEach((edge, index) => {
    const geometry = edge.geometry && edge.geometry.length > 1 ? edge.geometry : null;
    const vFrom = route.vertices[index];
    const vTo = route.vertices[index + 1];
    if (!vFrom || !vTo) return;

    const latlngs = geometry || [
      [vFrom.lat, vFrom.lng],
      [vTo.lat, vTo.lng],
    ];

    const polyline = L.polyline(latlngs, {
      color: route.color,
      weight: isActiveRoute ? 5 : 3.5,
      opacity: isActiveRoute ? 0.95 : 0.6,
      dashArray: edge.fallback ? '6 6' : null,
    });
    polyline.addTo(polylineLayer);

    routeLines.push(latlngs);

    const mid = polylineMidpoint(latlngs);
    if (!showEdgeLabels) return;
    // Main street, falling back to the first street in the edge's road sequence.
    const roadName = showEdgeRoadNames
      ? (edge.roadName || '').trim() || (edge.roads || []).map((n) => (n || '').trim()).find(Boolean) || ''
      : '';
    const distanceText = compactEdgeLabels
      ? `e${index + 1}: ${formatMeters(edge.distanceKm)} m${edge.fallback ? ' *' : ''}`
      : `e${index + 1}: ${edge.distanceKm.toFixed(2)} km${edge.fallback ? ' *' : ''}`;
    labelItems.push({
      kind: 'edge',
      index,
      latlng: mid.point,
      prev: mid.prev,
      next: mid.next,
      lines: roadName ? [distanceText, roadName] : [distanceText],
      color: route.color,
    });
  });

  labelItems.forEach((item) => {
    item.marker = L.marker(item.latlng, {
      icon: L.divIcon({ className: 'gr-callout-anchor', html: '', iconSize: [0, 0], iconAnchor: [0, 0] }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 500,
    });
    item.marker.addTo(labelLayer);
  });
  registry.labelItems[route.id] = labelItems;
  registry.routeLines[route.id] = routeLines;
  scheduleLabelLayout();
}

// ---------------------------------------------------------------------------
// Callout labels: every vertex name and edge label is a box placed around its
// anchor by labelLayout.js so labels never stack on top of each other, with a
// leader line (an arrow for vertices) pointing back to what it describes.
// ---------------------------------------------------------------------------

const measureCache = new Map();
let measureHost = null;
let layoutFrame = 0;

function buildLabelElement(item) {
  const el = document.createElement('div');
  el.className = `gr-callout ${item.kind === 'vertex' ? 'gr-vertex-name-label' : 'gr-edge-label'}`;
  item.lines.forEach((text, i) => {
    const span = document.createElement('span');
    if (i > 0) span.className = 'gr-edge-road';
    span.textContent = text;
    el.appendChild(span);
  });
  return el;
}

function measureLabel(item) {
  const key = `${item.kind}|${item.lines.join('|')}`;
  if (measureCache.has(key)) return measureCache.get(key);
  if (!measureHost) {
    measureHost = document.createElement('div');
    measureHost.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;pointer-events:none;';
    document.body.appendChild(measureHost);
  }
  const el = buildLabelElement(item);
  measureHost.appendChild(el);
  const size = { w: Math.ceil(el.offsetWidth), h: Math.ceil(el.offsetHeight) };
  el.remove();
  if (size.w > 0) measureCache.set(key, size);
  return size;
}

function svgEl(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, String(v)));
  return el;
}

function calloutIcon(item, placement, anchor) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:relative;width:0;height:0;';

  if (placement.leader) {
    const { from, to } = placement.leader;
    const svg = svgEl('svg', { class: 'gr-leader', width: 1, height: 1 });
    svg.style.cssText = 'position:absolute;left:0;top:0;overflow:visible;pointer-events:none;';
    const x1 = from.x - anchor.x;
    const y1 = from.y - anchor.y;
    const x2 = to.x - anchor.x;
    const y2 = to.y - anchor.y;
    const stroke = item.kind === 'vertex' ? item.color : 'var(--gr-leader-edge, #94a3b8)';
    svg.appendChild(svgEl('line', { x1, y1, x2, y2, stroke, 'stroke-width': 1.75, 'stroke-linecap': 'round' }));
    if (item.kind === 'vertex') {
      // Arrowhead pointing at the vertex.
      const len = Math.hypot(x2 - x1, y2 - y1) || 1;
      const ux = (x2 - x1) / len;
      const uy = (y2 - y1) / len;
      const size = 7;
      const bx = x2 - ux * size;
      const by = y2 - uy * size;
      const points = [
        `${x2},${y2}`,
        `${bx - uy * size * 0.55},${by + ux * size * 0.55}`,
        `${bx + uy * size * 0.55},${by - ux * size * 0.55}`,
      ].join(' ');
      svg.appendChild(svgEl('polygon', { points, fill: item.color }));
    } else {
      svg.appendChild(svgEl('circle', { cx: x2, cy: y2, r: 2.5, fill: stroke }));
    }
    wrap.appendChild(svg);
  }

  const label = buildLabelElement(item);
  label.style.left = `${placement.box.x - anchor.x}px`;
  label.style.top = `${placement.box.y - anchor.y}px`;
  wrap.appendChild(label);

  return L.divIcon({ className: 'gr-callout-anchor', html: wrap, iconSize: [0, 0], iconAnchor: [0, 0] });
}

/** Re-place every visible callout. Runs synchronously (also used before screenshots). */
export function layoutLabels() {
  const { map } = registry;
  if (!map) return;
  const size = map.getSize();
  const vs = registry.vertexSize || 32;
  const toPoint = (ll) => map.latLngToContainerPoint(ll);

  const visibleIds = Object.keys(registry.labelItems).filter((id) => {
    const layer = registry.edgeLabelLayers[id];
    return layer && map.hasLayer(layer);
  });

  // Obstacles: every visible vertex circle and every visible route line.
  const circles = [];
  Object.keys(registry.markerLayers).forEach((id) => {
    const layer = registry.markerLayers[id];
    if (!layer || !map.hasLayer(layer)) return;
    layer.eachLayer((m) => {
      const p = toPoint(m.getLatLng());
      circles.push({ x: p.x, y: p.y, r: vs / 2 + 4 });
    });
  });
  const lines = visibleIds.flatMap((id) => (registry.routeLines[id] || []).map((line) => line.map(toPoint)));
  const linePoints = samplePolylines(lines, 10);

  // Vertex names first (they matter most), then edge labels.
  const items = [
    ...visibleIds.flatMap((id) => registry.labelItems[id].filter((i) => i.kind === 'vertex')),
    ...visibleIds.flatMap((id) => registry.labelItems[id].filter((i) => i.kind === 'edge')),
  ];
  if (!items.length) return;

  const requests = items.map((item) => {
    const anchor = toPoint(item.latlng);
    const a = item.prev ? toPoint(item.prev) : anchor;
    const b = item.next ? toPoint(item.next) : anchor;
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    if (Math.hypot(dx, dy) < 0.01) {
      dx = 1;
      dy = 0;
    }
    const side = item.index % 2 === 0 ? -1 : 1;
    const { w, h } = measureLabel(item);
    return {
      anchor,
      w,
      h,
      prefer: { x: -dy * side, y: dx * side },
      gap: item.kind === 'vertex' ? vs / 2 + 14 : 6,
      anchorRadius: item.kind === 'vertex' ? vs / 2 + 3 : 0,
    };
  });

  const placements = layoutCallouts(requests, { circles, linePoints, width: size.x, height: size.y });
  items.forEach((item, i) => item.marker.setIcon(calloutIcon(item, placements[i], requests[i].anchor)));
}

export function scheduleLabelLayout() {
  if (typeof window === 'undefined') return;
  cancelAnimationFrame(layoutFrame);
  layoutFrame = requestAnimationFrame(() => layoutLabels());
}

/** Attach a route's layers to the map (used by filter-mode switching). */
export function showRoute(routeId) {
  ensureRouteLayers(routeId);
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId]].forEach(
    (layer) => {
      if (layer && !map.hasLayer(layer)) layer.addTo(map);
    }
  );
  scheduleLabelLayout();
}

/** Detach a route's layers from the map without destroying them. */
export function hideRoute(routeId) {
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId]].forEach(
    (layer) => {
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
    }
  );
  scheduleLabelLayout();
}

export function fitToRoute(route, animate = true, snap = null) {
  const { map } = registry;
  if (!map || !route.vertices.length) return;
  const points = [
    ...route.vertices.map((v) => [v.lat, v.lng]),
    ...(route.edges || []).flatMap((e) => e.geometry || []),
  ];
  const bounds = L.latLngBounds(points);
  fitWithSnap(map, bounds, animate, snap);
}

/** fitBounds, optionally with finer zoom steps so the route fills the frame. */
function fitWithSnap(map, bounds, animate, snap) {
  const previous = map.options.zoomSnap;
  if (snap) map.options.zoomSnap = snap;
  map.fitBounds(bounds, { padding: [56, 56], maxZoom: 17, animate });
  map.options.zoomSnap = previous;
}

export function fitToAllRoutes(routes, animate = true, snap = null) {
  const { map } = registry;
  const allVertices = routes.flatMap((r) => r.vertices);
  if (!map || !allVertices.length) return;
  const points = [
    ...allVertices.map((v) => [v.lat, v.lng]),
    ...routes.flatMap((r) => (r.edges || []).flatMap((e) => e.geometry || [])),
  ];
  const bounds = L.latLngBounds(points);
  fitWithSnap(map, bounds, animate, snap);
}

export function nextRequestVersion(routeId) {
  registry.requestVersion[routeId] = (registry.requestVersion[routeId] || 0) + 1;
  return registry.requestVersion[routeId];
}

export function isCurrentRequest(routeId, version) {
  return registry.requestVersion[routeId] === version;
}

// ---------------------------------------------------------------------------
// Screenshot: render the map element (tiles + routes + labels) to a PNG Blob.
// Tile layers are created with crossOrigin so the canvas isn't tainted.
// ---------------------------------------------------------------------------

/**
 * Resolve once every tile in view has finished loading: no tile layer is
 * loading and every tile <img> is complete, for a short quiet period (Leaflet
 * may start a second batch right after the first one finishes).
 */
function waitForTiles(timeoutMs = 12000, quietMs = 400) {
  const { map } = registry;
  if (!map) return Promise.resolve();
  const container = map.getContainer();
  const busy = () => {
    let loading = false;
    map.eachLayer((layer) => {
      if (layer instanceof L.TileLayer && typeof layer.isLoading === 'function' && layer.isLoading()) loading = true;
    });
    if (loading) return true;
    return [...container.querySelectorAll('img.leaflet-tile')].some((img) => !img.complete);
  };
  return new Promise((resolve) => {
    const started = Date.now();
    let quietSince = null;
    const tick = () => {
      const now = Date.now();
      if (busy()) quietSince = null;
      else if (quietSince === null) quietSince = now;
      if ((quietSince !== null && now - quietSince >= quietMs) || now - started >= timeoutMs) resolve();
      else setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * Capture the current map view as a PNG Blob.
 * @param {{ pixelRatio?: number, backgroundColor?: string, hideControls?: boolean }} options
 */
export async function captureMapBlob({ pixelRatio = 2, backgroundColor = '#0a0f1a', hideControls = true } = {}) {
  const { map } = registry;
  if (!map) throw new Error('Peta belum siap.');
  await waitForTiles();
  layoutLabels();
  const container = map.getContainer();
  const blob = await toBlob(container, {
    pixelRatio,
    backgroundColor,
    cacheBust: false,
    // Zoom buttons are UI, not part of the figure; keep the attribution.
    filter: (node) =>
      !(hideControls && node.classList && node.classList.contains('leaflet-control-zoom')),
  });
  if (!blob) throw new Error('Gagal membuat gambar.');
  return blob;
}

/** Current map view as a JPEG data URL (smaller than PNG — used for the PDF). */
export async function captureMapJpeg({ pixelRatio = 2, quality = 0.88, backgroundColor = '#ffffff' } = {}) {
  const { map } = registry;
  if (!map) throw new Error('Peta belum siap.');
  // Give Leaflet a moment to request tiles for a view that just changed.
  await new Promise((r) => setTimeout(r, 400));
  await waitForTiles(12000);
  layoutLabels();
  const container = map.getContainer();
  const dataUrl = await toJpeg(container, {
    pixelRatio,
    quality,
    backgroundColor,
    filter: (node) => !(node.classList && node.classList.contains('leaflet-control-zoom')),
  });
  return { dataUrl, width: container.clientWidth, height: container.clientHeight };
}

export function getMapView() {
  const { map } = registry;
  if (!map) return null;
  const c = map.getCenter();
  return { center: [c.lat, c.lng], zoom: map.getZoom() };
}

export function setMapView(view) {
  const { map } = registry;
  if (!map || !view) return;
  map.setView(view.center, view.zoom, { animate: false });
}

/**
 * Run `fn` with the map container temporarily set to a fixed pixel size, so
 * report figures have the same aspect and label scale on every screen.
 */
export async function withMapFrame(width, height, fn) {
  const { map } = registry;
  if (!map) return fn();
  const el = map.getContainer();
  const saved = el.getAttribute('style') || '';
  el.style.cssText = `${saved};width:${width}px;height:${height}px;right:auto;bottom:auto;`;
  map.invalidateSize({ animate: false });
  try {
    return await fn();
  } finally {
    el.setAttribute('style', saved);
    map.invalidateSize({ animate: false });
  }
}

/**
 * Pixel frame for a report figure that matches the route's shape (a route
 * running north-south gets a portrait frame), with a roughly constant area so
 * labels print at the same size for every route.
 */
export function figureFrameFor(route, area = 760000) {
  const pts = [
    ...route.vertices.map((v) => [v.lat, v.lng]),
    ...(route.edges || []).flatMap((e) => e.geometry || []),
  ];
  if (!pts.length) return { width: 860, height: 860 };
  const lats = pts.map((p) => p[0]);
  const lngs = pts.map((p) => p[1]);
  const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const h = Math.max(...lats) - Math.min(...lats);
  const w = (Math.max(...lngs) - Math.min(...lngs)) * Math.cos((midLat * Math.PI) / 180);
  // Height/width, kept within what fits an A4 page (170 x ~235 mm).
  const aspect = Math.min(1.38, Math.max(0.62, w > 0 ? h / w : 1.38));
  const width = Math.round(Math.sqrt(area / aspect));
  return { width, height: Math.round(width * aspect) };
}
