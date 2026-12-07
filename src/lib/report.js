// ---------------------------------------------------------------------------
// report.js — builds the downloadable PDF report (A4) with jsPDF:
//   title → map figures → comparison table → per-route edge tables →
//   the detailed written conclusion from analysis.js.
// Loaded on demand (dynamic import) so jsPDF never weighs on first load.
// ---------------------------------------------------------------------------

import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import { analyzeRoutes, conclusionSections, fmt, fmtM } from './analysis.js';

const PAGE = { w: 210, h: 297, margin: 20 };
const BODY = 11;
const LINE = 5.6; // mm per body line (11 pt ≈ 1.45 leading)

// jsPDF's built-in fonts only cover Latin-1; map the few symbols we use.
function pdfText(text) {
  return String(text ?? '')
    .replace(/→/g, '->')
    .replace(/[≈∼]/g, '~')
    .replace(/Σ/g, 'Jumlah ')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/[^\x00-\xFF–—‘’“”•]/g, '');
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [100, 116, 139];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function vertexName(v, i) {
  return (v.name || '').trim() || `V${i + 1}`;
}

function totalKm(route) {
  return route.edges.reduce((s, e) => s + (e.distanceKm || 0), 0);
}

/**
 * @param {object} opts
 * @param {Array} opts.routes - plain route objects
 * @param {Array<{ caption: string, dataUrl: string, width: number, height: number }>} opts.figures
 * @param {string} [opts.title]
 * @returns {Blob}
 */
export function buildPdfReport({ routes, figures = [], title = 'Laporan Analisis Rute sebagai Graf Berbobot' }) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const usable = PAGE.w - PAGE.margin * 2;
  const bottom = PAGE.h - PAGE.margin;
  let y = PAGE.margin;
  let tableNo = 0;
  let figureNo = 0;

  const ensure = (needed) => {
    if (y + needed > bottom) {
      doc.addPage();
      y = PAGE.margin;
    }
  };

  const heading = (text, size = 13) => {
    ensure(14);
    doc.setFont('times', 'bold');
    doc.setFontSize(size);
    doc.text(pdfText(text), PAGE.margin, y);
    y += size * 0.5;
  };

  /**
   * Justified paragraph with an optional bold lead-in ("1. Pemodelan."),
   * wrapped and spaced by hand: jsPDF's own justify misbehaves when a line
   * starts at an offset, and splitTextToSize can't account for a bold prefix.
   */
  const paragraph = (text, { bold = null } = {}) => {
    doc.setFontSize(BODY);
    const x0 = PAGE.margin;
    const width = usable;
    doc.setFont('times', 'bold');
    const lead = bold ? pdfText(bold) : '';
    const leadW = lead ? doc.getTextWidth(lead) : 0;
    doc.setFont('times', 'normal');
    const space = doc.getTextWidth(' ');
    const words = pdfText(text).split(/\s+/).filter(Boolean).map((w) => ({ w, width: doc.getTextWidth(w) }));

    // Greedy wrap; the first line is shorter by the bold lead-in.
    const lines = [];
    let current = [];
    let used = 0;
    let avail = lead ? width - leadW - space * 1.5 : width;
    words.forEach((word) => {
      const add = current.length ? space + word.width : word.width;
      if (current.length && used + add > avail) {
        lines.push({ words: current, used, avail });
        current = [word];
        used = word.width;
        avail = width;
      } else {
        current.push(word);
        used += add;
      }
    });
    if (current.length) lines.push({ words: current, used, avail, last: true });

    lines.forEach((line, i) => {
      ensure(LINE);
      let x = x0;
      if (i === 0 && lead) {
        doc.setFont('times', 'bold');
        doc.text(lead, x, y);
        doc.setFont('times', 'normal');
        x += leadW + space * 1.5;
      }
      const gaps = line.words.length - 1;
      const extra = !line.last && gaps > 0 ? (line.avail - line.used) / gaps : 0;
      line.words.forEach((word) => {
        doc.text(word.w, x, y);
        x += word.width + space + extra;
      });
      y += LINE;
    });
    y += 1.6;
  };

  const caption = (text) => {
    doc.setFont('times', 'bold');
    doc.setFontSize(10);
    ensure(6);
    doc.text(pdfText(text), PAGE.w / 2, y, { align: 'center' });
    y += 5;
  };

  const table = (head, body, columnStyles = {}) => {
    autoTable(doc, {
      startY: y,
      head: [head.map(pdfText)],
      body: body.map((row) => row.map((cell) => (typeof cell === 'string' ? pdfText(cell) : cell))),
      margin: { left: PAGE.margin, right: PAGE.margin },
      theme: 'grid',
      styles: { font: 'times', fontSize: 9.5, cellPadding: 1.6, lineColor: [0, 0, 0], lineWidth: 0.2, textColor: [0, 0, 0], valign: 'middle' },
      headStyles: { fillColor: [217, 217, 217], textColor: [0, 0, 0], fontStyle: 'bold', halign: 'center' },
      columnStyles,
      rowPageBreak: 'avoid',
    });
    y = doc.lastAutoTable.finalY + 7;
  };

  const usableRoutes = routes.filter((r) => r.vertices.length >= 2 && r.edges.length >= 1);
  const analysis = analyzeRoutes(usableRoutes);

  // ---- Title ---------------------------------------------------------------
  doc.setFont('times', 'bold');
  doc.setFontSize(15);
  doc.text(pdfText(title), PAGE.w / 2, y + 2, { align: 'center' });
  y += 9;
  doc.setFont('times', 'normal');
  doc.setFontSize(10.5);
  const subtitle = analysis && analysis.sameStart && analysis.sameEnd ? `${analysis.startName} -> ${analysis.endName}` : '';
  const date = new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  doc.text(pdfText([subtitle, `${usableRoutes.length} rute`, date].filter(Boolean).join('  |  ')), PAGE.w / 2, y, { align: 'center' });
  y += 9;

  if (!usableRoutes.length) {
    paragraph('Belum ada rute dengan minimal dua simpul. Tambahkan titik awal dan tujuan pada peta, lalu unduh ulang laporan ini.');
    return doc.output('blob');
  }

  // ---- Comparison table ----------------------------------------------------
  heading('Rekapitulasi Rute');
  tableNo += 1;
  caption(`Tabel ${tableNo}. Perbandingan bobot setiap rute`);
  const rankOf = new Map(analysis.ranked.map((r) => [r.route.id, r.rank]));
  table(
    ['Rute', 'Lintasan (V1 -> Vn)', '|V|', '|E|', 'Total (km)', 'Total (m)', 'Peringkat'],
    usableRoutes.map((r) => [
      r.shortName,
      r.vertices.map(vertexName).join(' -> '),
      String(r.vertices.length),
      String(r.edges.length),
      fmt(totalKm(r)),
      fmtM(totalKm(r)),
      String(rankOf.get(r.id) || '-'),
    ]),
    {
      0: { halign: 'center', cellWidth: 13 },
      2: { halign: 'center', cellWidth: 11 },
      3: { halign: 'center', cellWidth: 11 },
      4: { halign: 'center', cellWidth: 18, fontStyle: 'bold' },
      5: { halign: 'center', cellWidth: 18 },
      6: { halign: 'center', cellWidth: 17 },
    }
  );

  // ---- Figures: one route per page, as large as the page allows ----------
  figures.forEach((fig) => {
    doc.addPage();
    y = PAGE.margin;
    const ratio = fig.height / fig.width;
    const maxH = bottom - PAGE.margin - 14; // leave room for the caption
    let w = usable;
    let h = w * ratio;
    if (h > maxH) {
      h = maxH;
      w = h / ratio;
    }
    const x = PAGE.margin + (usable - w) / 2;
    doc.addImage(fig.dataUrl, 'JPEG', x, y, w, h, undefined, 'FAST');
    doc.setDrawColor(160);
    doc.setLineWidth(0.2);
    doc.rect(x, y, w, h);
    y += h + 6;
    figureNo += 1;
    caption(`Gambar ${figureNo}. ${fig.caption}`);
  });

  if (figures.length) {
    doc.addPage();
    y = PAGE.margin;
  }

  // ---- Per-route edge tables -----------------------------------------------
  // Don't leave the section heading alone at the bottom of a page.
  ensure(14 + 32 + (usableRoutes[0].edges.length + 2) * 7.2);
  heading('Rincian Sisi per Rute');
  usableRoutes.forEach((r) => {
    // Keep each route's heading, notation and table together on one page.
    ensure(32 + (r.edges.length + 2) * 7.2);
    doc.setFont('times', 'bold');
    doc.setFontSize(11);
    const name = r.name && !/^Rute \d+$/.test(r.name.trim()) ? ` — ${r.name.trim()}` : '';
    doc.text(pdfText(`${r.shortName}${name}`), PAGE.margin, y);
    y += 5;
    const seq = r.vertices.map((_, i) => (i < r.edges.length ? `V${i + 1}, e${i + 1}` : `V${i + 1}`)).join(', ');
    paragraph(`${r.shortName} = (${seq})`);
    tableNo += 1;
    caption(`Tabel ${tableNo}. Simpul dan sisi pada ${r.shortName}`);
    table(
      ['Sisi', 'Dari', 'Ke', 'Nama Jalan', 'w(e) (km)', 'Jarak (m)'],
      r.edges.map((e, i) => [
        `e${i + 1}`,
        `V${i + 1} ${vertexName(r.vertices[i], i)}`,
        `V${i + 2} ${vertexName(r.vertices[i + 1], i + 1)}`,
        (e.roadName || '').trim() || '-',
        `${fmt(e.distanceKm)}${e.fallback ? ' *' : ''}`,
        fmtM(e.distanceKm),
      ]).concat([[
        { content: 'Total bobot', colSpan: 4, styles: { halign: 'right', fontStyle: 'bold' } },
        { content: fmt(totalKm(r)), styles: { fontStyle: 'bold' } },
        { content: fmtM(totalKm(r)), styles: { fontStyle: 'bold' } },
      ]]),
      { 0: { halign: 'center', cellWidth: 11 }, 4: { halign: 'center', cellWidth: 18 }, 5: { halign: 'center', cellWidth: 18 } }
    );
  });
  if (usableRoutes.some((r) => r.edges.some((e) => e.fallback))) {
    doc.setFont('times', 'italic');
    doc.setFontSize(9);
    ensure(6);
    doc.text('* jarak garis lurus (Haversine) karena layanan rute tidak tersedia saat perhitungan.', PAGE.margin, y);
    y += 7;
  }

  // ---- Conclusion ------------------------------------------------------------
  doc.addPage();
  y = PAGE.margin;
  doc.setFont('times', 'bold');
  doc.setFontSize(14);
  doc.text('KESIMPULAN', PAGE.w / 2, y + 2, { align: 'center' });
  y += 11;
  conclusionSections(usableRoutes).forEach((section, i) => {
    section.paragraphs.forEach((text, j) => {
      paragraph(text, { bold: j === 0 ? `${i + 1}. ${section.title}.` : null });
    });
  });

  // ---- Page numbers ----------------------------------------------------------
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setFont('times', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(110);
    doc.text(`${p} / ${pages}`, PAGE.w / 2, PAGE.h - 10, { align: 'center' });
    doc.setTextColor(0);
  }

  return doc.output('blob');
}
