// ---------------------------------------------------------------------------
// analysis.js — turns the routes (weighted path graphs) into a detailed,
// written conclusion in Indonesian. Pure functions on plain route objects;
// used by both the Markdown report and the PDF export.
// ---------------------------------------------------------------------------

import { haversineDistanceKm, normaliseRoadName } from './geo.js';

const SAME_POINT_KM = 0.15; // endpoints closer than this count as "the same place"
const SHARED_VERTEX_KM = 0.08; // turn points this close across routes = shared vertex

/** 7.09 -> "7,09" (Indonesian decimal comma). */
export function fmt(value, digits = 2) {
  return Number(value).toFixed(digits).replace('.', ',');
}

/** 1.3245 km -> "1.325" metres, Indonesian thousands separator. */
export function fmtM(km) {
  return String(Math.round(km * 1000)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** "1,32 km (1.320 m)" */
function kmM(km) {
  return `${fmt(km)} km (${fmtM(km)} m)`;
}

function pct(value, digits = 1) {
  return `${fmt(value * 100, digits)}%`;
}

function routeLabel(route) {
  const custom = route.name && !/^Rute \d+$/.test(route.name.trim());
  return custom ? `${route.shortName} (${route.name.trim()})` : `${route.shortName}`;
}

function vertexName(vertex, index) {
  return (vertex.name || '').trim() || `V${index + 1}`;
}

function listJoin(items) {
  if (items.length <= 1) return items.join('');
  if (items.length === 2) return `${items[0]} dan ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, dan ${items[items.length - 1]}`;
}

/** Main street of an edge, or '' when unknown. */
export function edgeRoad(edge) {
  const main = (edge.roadName || '').trim();
  if (main) return main;
  const first = (edge.roads || []).map((n) => (n || '').trim()).find(Boolean);
  return first || '';
}

/** Streets an edge runs through in order ("Jl. A → Jl. B"), or its main street. */
function edgeRoadPath(edge) {
  const seq = (edge.roads || []).map((n) => (n || '').trim()).filter(Boolean);
  return seq.length > 1 ? seq.join(' → ') : edgeRoad(edge);
}

/** "e3, Jl. Sisingamangaraja" — edge id plus its street when known. */
function edgeTag(edge, index) {
  const road = edgeRoad(edge);
  return `e${index + 1}${road ? `, ${road}` : ''}`;
}

/** Street names along a route, in travel order, without repeats. */
export function routeRoads(route) {
  const out = [];
  const seen = new Set();
  route.edges.forEach((edge) => {
    const names = edge.roads && edge.roads.length ? edge.roads : edge.roadName ? [edge.roadName] : [];
    names.forEach((name) => {
      const key = normaliseRoadName(name);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(name.trim());
    });
  });
  return out;
}

function totalKm(route) {
  return route.edges.reduce((sum, e) => sum + (e.distanceKm || 0), 0);
}

/** Numbers behind the conclusion. Only routes with at least one edge count. */
export function analyzeRoutes(allRoutes) {
  const routes = allRoutes
    .filter((r) => r.vertices.length >= 2 && r.edges.length >= 1)
    .map((r) => ({
      route: r,
      label: routeLabel(r),
      total: totalKm(r),
      v: r.vertices.length,
      e: r.edges.length,
      roads: routeRoads(r),
    }));
  if (!routes.length) return null;

  routes.forEach((r) => {
    r.avgEdge = r.total / r.e;
    const edges = r.route.edges.map((edge, i) => ({ ...edge, index: i }));
    r.longestEdge = edges.reduce((a, b) => (b.distanceKm > a.distanceKm ? b : a));
    r.shortestEdge = edges.reduce((a, b) => (b.distanceKm < a.distanceKm ? b : a));
    r.fallbackCount = edges.filter((edge) => edge.fallback).length;
  });

  const ranked = [...routes].sort((a, b) => a.total - b.total);
  ranked.forEach((r, i) => {
    r.rank = i + 1;
  });

  const totals = ranked.map((r) => r.total);
  const mean = totals.reduce((s, x) => s + x, 0) / totals.length;
  const sd = Math.sqrt(totals.reduce((s, x) => s + (x - mean) ** 2, 0) / totals.length);
  const mid = Math.floor(totals.length / 2);
  const median = totals.length % 2 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2;

  // Edge extremes across every route.
  const allEdges = routes.flatMap((r) => r.route.edges.map((edge, i) => ({ edge, index: i, owner: r })));
  const globalLongest = allEdges.reduce((a, b) => (b.edge.distanceKm > a.edge.distanceKm ? b : a));
  const globalShortest = allEdges.reduce((a, b) => (b.edge.distanceKm < a.edge.distanceKm ? b : a));

  // Common start / destination?
  const first = routes[0].route;
  const start = first.vertices[0];
  const end = first.vertices[first.vertices.length - 1];
  const sameStart = routes.every((r) => {
    const v = r.route.vertices[0];
    return haversineDistanceKm(v.lat, v.lng, start.lat, start.lng) <= SAME_POINT_KM;
  });
  const sameEnd = routes.every((r) => {
    const v = r.route.vertices[r.route.vertices.length - 1];
    return haversineDistanceKm(v.lat, v.lng, end.lat, end.lng) <= SAME_POINT_KM;
  });

  // Streets used by more than one route (with the edges that use them).
  const roadUsers = new Map();
  routes.forEach((r) => {
    r.route.edges.forEach((edge, i) => {
      const names = edge.roads && edge.roads.length ? edge.roads : edge.roadName ? [edge.roadName] : [];
      names.forEach((raw) => {
        const name = (raw || '').trim();
        const key = normaliseRoadName(name);
        if (!key) return;
        if (!roadUsers.has(key)) roadUsers.set(key, { name, routes: [], edges: [] });
        const entry = roadUsers.get(key);
        if (!entry.routes.includes(r.route.shortName)) entry.routes.push(r.route.shortName);
        const ref = `${r.route.shortName}:e${i + 1}`;
        if (!entry.edges.includes(ref)) entry.edges.push(ref);
      });
    });
  });
  const startKey = normaliseRoadName(vertexName(start, 0));
  const endKey = normaliseRoadName(vertexName(end, first.vertices.length - 1));
  const sharedRoads = [...roadUsers.values()]
    .filter((x) => x.routes.length >= 2)
    .filter((x) => routes.length < 3 || x.routes.length < routes.length || ![startKey, endKey].includes(normaliseRoadName(x.name)))
    .sort((a, b) => b.routes.length - a.routes.length);

  // Intermediate vertices that (nearly) coincide across routes.
  const sharedVertices = [];
  routes.forEach((ra, ia) => {
    ra.route.vertices.slice(1, -1).forEach((va, ja) => {
      routes.slice(ia + 1).forEach((rb) => {
        rb.route.vertices.slice(1, -1).forEach((vb, jb) => {
          if (haversineDistanceKm(va.lat, va.lng, vb.lat, vb.lng) <= SHARED_VERTEX_KM) {
            // Streets meeting at this vertex: the edges entering and leaving it on both routes.
            const meeting = [];
            [ra.route.edges[ja], ra.route.edges[ja + 1], rb.route.edges[jb], rb.route.edges[jb + 1]].forEach((edge) => {
              const road = edge ? edgeRoad(edge) : '';
              if (road && !meeting.some((m) => normaliseRoadName(m) === normaliseRoadName(road))) meeting.push(road);
            });
            sharedVertices.push({
              a: `${ra.route.shortName}:V${ja + 2}`,
              b: `${rb.route.shortName}:V${jb + 2}`,
              name: vertexName(va, ja + 1),
              roads: meeting,
            });
          }
        });
      });
    });
  });

  const mostVertices = routes.reduce((a, b) => (b.v > a.v ? b : a));
  const fewestVertices = routes.reduce((a, b) => (b.v < a.v ? b : a));

  return {
    routes,
    ranked,
    mean,
    median,
    sd,
    range: totals[totals.length - 1] - totals[0],
    shortest: ranked[0],
    second: ranked[1] || null,
    longest: ranked[ranked.length - 1],
    globalLongest,
    globalShortest,
    sameStart,
    sameEnd,
    startName: vertexName(start, 0),
    endName: vertexName(end, first.vertices.length - 1),
    sharedRoads,
    sharedVertices,
    mostVertices,
    fewestVertices,
    fallbackTotal: routes.reduce((s, r) => s + r.fallbackCount, 0),
  };
}

function edgeRef(item) {
  const road = edgeRoad(item.edge);
  return `sisi e${item.index + 1} pada ${item.owner.route.shortName}${road ? ` (${road})` : ''}`;
}

/** "e1 (V1 → V2) melalui Jl. A → Jl. B sejauh 1.230 m" */
function edgeSentence(edge, index) {
  const path = edgeRoadPath(edge);
  const via = path ? `melalui ${path}` : 'melalui jalan tanpa nama';
  return `e${index + 1} (V${index + 1} → V${index + 2}) ${via} sejauh ${fmtM(edge.distanceKm || 0)} m${edge.fallback ? ' (garis lurus)' : ''}`;
}

/** One paragraph per route listing every edge with its street name. */
function edgeStreetSection(a) {
  return {
    title: 'Sisi dan Nama Jalan per Rute',
    paragraphs: a.routes.map(
      (r) => `${r.label}: ${r.route.edges.map((edge, i) => edgeSentence(edge, i)).join('; ')}. Total ${fmt(r.total)} km.`
    ),
  };
}

/**
 * The written conclusion as sections: [{ title, paragraphs: string[] }].
 * Plain text (no Markdown), so the PDF can print it directly.
 */
export function conclusionSections(allRoutes) {
  const a = analyzeRoutes(allRoutes);
  if (!a) return [];
  const n = a.routes.length;
  const S = a.shortest;
  const L = a.longest;
  const sections = [];

  // 1. Model
  const endpoints =
    a.sameStart && a.sameEnd
      ? `dari ${a.startName} (V1) menuju ${a.endName}`
      : 'antara titik awal dan tujuan masing-masing';
  sections.push({
    title: 'Pemodelan',
    paragraphs: [
      `Perjalanan ${endpoints} dimodelkan sebagai graf berbobot. Simpul (vertex) adalah titik awal, tujuan, dan setiap belokan atau persimpangan penting; sisi (edge) adalah ruas jalan yang menghubungkan dua simpul berurutan; bobot sisi w(e) adalah jarak tempuh di jalan sebenarnya dalam kilometer. Terdapat ${n} rute alternatif yang dianalisis${
        n > 1
          ? a.fewestVertices.v === a.mostVertices.v
            ? `, masing-masing dengan ${a.mostVertices.v} simpul`
            : `, dengan jumlah simpul antara ${a.fewestVertices.v} dan ${a.mostVertices.v} per rute`
          : ''
      }.`,
    ],
  });

  // 2. Shortest
  const sRoads = S.roads.length ? ` Rute ini melewati ${listJoin(S.roads)}.` : '';
  const shortestParas = [
    `${S.label} adalah lintasan terpendek dengan total bobot ${fmt(S.total)} km, terdiri dari ${S.v} simpul dan ${S.e} sisi, dengan jarak rata-rata antar-simpul ${fmtM(S.avgEdge)} m.${sRoads}`,
  ];
  if (n > 1) {
    shortestParas.push(
      `Jika semua rute digabung menjadi satu graf dan dicari lintasan terpendek dari titik awal ke tujuan (misalnya dengan algoritma Dijkstra), hasilnya adalah ${S.route.shortName}, karena jumlah bobot sisinya paling kecil di antara semua lintasan yang tersedia.`
    );
  }
  shortestParas.push(
    `Sisi terpanjang pada ${S.route.shortName} adalah e${S.longestEdge.index + 1}${edgeRoad(S.longestEdge) ? ` (${edgeRoad(S.longestEdge)})` : ''} sejauh ${kmM(S.longestEdge.distanceKm)} atau ${pct(S.longestEdge.distanceKm / S.total)} dari total rute.`
  );
  sections.push({ title: 'Lintasan Terpendek', paragraphs: shortestParas });

  if (n === 1) {
    sections.push({
      title: 'Catatan',
      paragraphs: ['Hanya satu rute yang memiliki data jarak, sehingga belum ada perbandingan antar-rute. Tambahkan rute alternatif untuk mendapatkan peringkat dan analisis perbandingan.'],
    });
    sections.push(edgeStreetSection(a));
    return [...sections, ...closingSections(a)];
  }

  // 3. Ranking & statistics
  const order = a.ranked.map((r) => `${r.route.shortName} (${fmt(r.total)} km)`).join(', ');
  const below = a.ranked.filter((r) => r.total < a.mean).map((r) => r.route.shortName);
  sections.push({
    title: 'Peringkat dan Statistik',
    paragraphs: [
      `Urutan rute dari terpendek ke terpanjang: ${order}.`,
      `Rata-rata panjang rute adalah ${fmt(a.mean)} km dengan median ${fmt(a.median)} km dan simpangan baku ${fmt(a.sd)} km. Selisih rute terpanjang dan terpendek (jangkauan) adalah ${fmt(a.range)} km. Rute yang berada di bawah rata-rata: ${listJoin(below)}.`,
    ],
  });

  // 4. Longest
  sections.push({
    title: 'Lintasan Terpanjang',
    paragraphs: [
      `${L.label} adalah lintasan terpanjang dengan total ${fmt(L.total)} km, yaitu ${fmt(L.total / S.total)} kali panjang ${S.route.shortName} (selisih ${fmt(L.total - S.total)} km). Sisi terpanjangnya, e${L.longestEdge.index + 1}${edgeRoad(L.longestEdge) ? ` (${edgeRoad(L.longestEdge)})` : ''}, sepanjang ${kmM(L.longestEdge.distanceKm)} menyumbang ${pct(L.longestEdge.distanceKm / L.total)} dari total rute${L.longestEdge.distanceKm / L.total >= 0.35 ? ', sehingga ruas inilah penyebab utama rute ini menjadi panjang' : ''}.`,
    ],
  });

  // 5. Best alternative
  if (a.second) {
    const diff = a.second.total - S.total;
    const ratio = diff / S.total;
    sections.push({
      title: 'Alternatif Terbaik',
      paragraphs: [
        `${a.second.label} menempati peringkat kedua dengan ${fmt(a.second.total)} km, hanya ${fmt(diff)} km (${pct(ratio)}) lebih panjang dari ${S.route.shortName}. ${ratio <= 0.3 ? `Selisih ini cukup kecil, sehingga ${a.second.route.shortName} layak menjadi rute cadangan ketika ${S.route.shortName} padat atau terhambat.` : `Selisihnya cukup besar, sehingga ${a.second.route.shortName} lebih cocok dipakai hanya bila ${S.route.shortName} benar-benar tidak bisa dilalui.`}`,
      ],
    });
  }

  // 6. Edges
  sections.push({
    title: 'Analisis Sisi',
    paragraphs: [
      `Dari seluruh graf, sisi terpanjang adalah ${edgeRef(a.globalLongest)} sejauh ${kmM(a.globalLongest.edge.distanceKm)}, sedangkan sisi terpendek adalah ${edgeRef(a.globalShortest)} sejauh ${kmM(a.globalShortest.edge.distanceKm)}.`,
      `Jarak antar-simpul (panjang tiap sisi) pada setiap rute: ${a.routes
        .map(
          (r) =>
            `${r.route.shortName} antara ${fmtM(r.shortestEdge.distanceKm)} m (${edgeTag(r.shortestEdge, r.shortestEdge.index)}) dan ${fmtM(r.longestEdge.distanceKm)} m (${edgeTag(r.longestEdge, r.longestEdge.index)}), rata-rata ${fmtM(r.avgEdge)} m`
        )
        .join('; ')}. Rincian setiap sisi beserta nama jalannya ada pada bagian berikutnya.`,
      a.mostVertices.v === a.fewestVertices.v
        ? `Semua rute memiliki jumlah simpul yang sama (${a.mostVertices.v} simpul), sehingga perbedaan panjang rute sepenuhnya ditentukan oleh bobot tiap sisi, bukan oleh banyaknya belokan.`
        : `Rute dengan simpul terbanyak adalah ${a.mostVertices.route.shortName} (${a.mostVertices.v} simpul), dan yang paling sedikit adalah ${a.fewestVertices.route.shortName} (${a.fewestVertices.v} simpul). ${
        a.mostVertices.route.id === L.route.id
          ? 'Rute terpanjang juga memiliki belokan terbanyak.'
          : a.fewestVertices.route.id === S.route.id
            ? 'Rute terpendek juga memiliki belokan paling sedikit, sehingga paling sederhana untuk diikuti.'
            : 'Banyaknya belokan tidak selalu sejalan dengan panjang rute; yang menentukan adalah panjang tiap ruas.'
      }`,
    ],
  });
  sections.push(edgeStreetSection(a));

  // 7. Shared structure
  const sharedParas = [];
  if (a.sameStart && a.sameEnd) {
    sharedParas.push(
      `Semua rute berbagi simpul awal (${a.startName}) dan simpul tujuan (${a.endName}). Dalam graf gabungan, kedua simpul ini berderajat ${n}, sedangkan simpul antara pada setiap rute berderajat 2.`
    );
  }
  if (a.sharedRoads.length) {
    const items = a.sharedRoads.slice(0, 6).map((x) => `${x.name} (${x.edges.join(', ')})`);
    sharedParas.push(`Beberapa ruas jalan dipakai lebih dari satu rute: ${listJoin(items)}. Rute-rute tersebut berada di koridor yang sama pada bagian itu.`);
  }
  if (a.sharedVertices.length) {
    const items = a.sharedVertices.slice(0, 5).map((x) => {
      const roads = x.roads.length === 1 ? `di ${x.roads[0]}` : x.roads.length ? `pertemuan ${listJoin(x.roads)}` : '';
      return `${x.a} = ${x.b} (${x.name}${roads ? `; ${roads}` : ''})`;
    });
    sharedParas.push(`Terdapat simpul antara yang berimpit pada rute berbeda: ${listJoin(items)}. Di titik ini rute-rute bercabang atau bertemu kembali.`);
  }
  if (!sharedParas.length) sharedParas.push('Rute-rute tidak berbagi ruas jalan maupun simpul antara, sehingga masing-masing merupakan alternatif yang benar-benar terpisah.');
  sections.push({ title: 'Struktur Graf Gabungan', paragraphs: sharedParas });

  return [...sections, ...closingSections(a)];
}

function closingSections(a) {
  const S = a.shortest;
  const out = [];
  out.push({
    title: 'Karakteristik Graf',
    paragraphs: [
      `Setiap rute berbentuk graf lintasan (path graph) P_n: simpul-simpulnya tersusun berurutan dari titik awal ke tujuan, tanpa sirkuit, dengan |E| = |V| - 1; simpul awal dan akhir berderajat 1 dan simpul antara berderajat 2. ${a.routes
        .map((r) => `${r.route.shortName}: |V| = ${r.v}, |E| = ${r.e}`)
        .join('; ')}.`,
    ],
  });
  const limits = [
    'Bobot yang dipakai hanya jarak. Lintasan terpendek belum tentu tercepat atau ternyaman, karena waktu tempuh juga dipengaruhi kemacetan, lampu lalu lintas, kondisi jalan, dan jam berangkat. Analisis lanjutan dapat memakai bobot waktu tempuh atau kombinasi jarak dan waktu.',
  ];
  if (a.fallbackTotal) {
    limits.push(
      `${a.fallbackTotal} sisi dihitung dengan jarak garis lurus (Haversine) karena layanan rute tidak tersedia saat perhitungan, sehingga nilainya lebih kecil dari jarak jalan sebenarnya. Hitung ulang rute tersebut untuk hasil yang akurat.`
    );
  }
  out.push({ title: 'Keterbatasan', paragraphs: limits });
  out.push({
    title: 'Kesimpulan Akhir',
    paragraphs: [
      a.routes.length > 1
        ? `Berdasarkan bobot jarak, ${S.label} adalah rute paling optimal dengan ${fmt(S.total)} km${S.roads.length ? ` melalui ${listJoin(S.roads)}` : ''}${a.second ? `, dengan ${a.second.label} (${fmt(a.second.total)} km) sebagai alternatif terbaik berikutnya` : ''}. ${a.longest.label} (${fmt(a.longest.total)} km) adalah pilihan paling tidak efisien. Pemodelan rute sebagai graf berbobot terbukti membantu membandingkan pilihan perjalanan secara objektif dan terukur.`
        : `${S.label} memiliki total jarak ${fmt(S.total)} km. Pemodelan sebagai graf berbobot memudahkan menghitung dan menjelaskan setiap ruas perjalanan.`,
    ],
  });
  return out;
}

/** Conclusion as Markdown (for the copy-ready report). */
export function conclusionMarkdown(routes) {
  const sections = conclusionSections(routes);
  if (!sections.length) return '';
  const lines = ['## Kesimpulan', ''];
  sections.forEach((section, i) => {
    lines.push(`**${i + 1}. ${section.title}.** ${section.paragraphs.join(' ')}`);
    lines.push('');
  });
  return lines.join('\n').trim();
}
