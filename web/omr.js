// Reads marks on a scanned page by comparing it with the blank form, entirely in the browser.
//
// 1. The blank form's pages are rendered once at 150 dpi (the "template").
// 2. A scanned page is matched against every template page to find which page it is.
// 3. Small patches of printed text are located on the scan to work out how the scan is
//    shifted, rotated or stretched relative to the template (an affine transform).
// 4. For each answer box, ink on the scan that is not printed on the blank form is counted
//    in and around the box. Enough extra ink means a mark; a little means "unsure".
// 5. Handwriting areas (ID, numbers, write-in lines) are checked for extra ink only; a
//    person types what is written in the review screen.
//
// Coordinates: template pixels at 150 dpi from the top-left corner; the layout (layout.py)
// is in PDF points and is converted here.

export const DPI = 150;
const PT = DPI / 72;

// Defaults; the Settings page can change the two mark thresholds.
export const DEFAULTS = {
  markThreshold: 0.06,     // extra ink in and just around a box, as a share of the box area, for a mark
  unsureThreshold: 0.03,   // above this but below markThreshold: flagged as unsure
  ringMark: 0.22,          // extra ink in a band around the box (a circle drawn round it) that counts as a mark
  ringThreshold: 0.12,     // ... and that is flagged as unsure
  labelThreshold: 0.10,    // extra ink around the option's label (e.g. a circled answer): unsure
  writingMinPixels: 60,    // extra-ink pixels in a handwriting area before it counts as written
};

// ------------------------------------------------------------------ images ----
export function toGray(imageData) {
  const { width: w, height: h, data } = imageData;
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return { w, h, g };
}

function inkThreshold(img) {
  // background level = 90th percentile of brightness; ink is clearly darker than that
  const hist = new Uint32Array(256);
  for (let i = 0; i < img.g.length; i += 7) hist[img.g[i]]++;
  let total = 0; for (const v of hist) total += v;
  let acc = 0, bg = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.9) { bg = v; break; } }
  return Math.max(60, Math.min(215, Math.round(bg * 0.78)));
}

function inkMap(img) {
  const t = inkThreshold(img);
  const m = new Uint8Array(img.w * img.h);
  for (let i = 0; i < m.length; i++) m[i] = img.g[i] < t ? 1 : 0;
  return m;
}

function dilate(m, w, h, r) {
  // square dilation, separable
  const tmp = new Uint8Array(m.length), out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) {
    let run = -1e9;
    for (let x = 0; x < w; x++) { if (m[y * w + x]) run = x; tmp[y * w + x] = x - run <= r ? 1 : 0; }
    run = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (m[y * w + x]) run = x; if (run - x <= r) tmp[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let run = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) run = y; out[y * w + x] = y - run <= r ? 1 : 0; }
    run = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) run = y; if (run - y <= r) out[y * w + x] = 1; }
  }
  return out;
}

function shrink(img, f) {
  // darkness (255 - gray) averaged over f x f blocks
  const w = Math.floor(img.w / f), h = Math.floor(img.h / f);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let dy = 0; dy < f; dy++) {
      const row = (y * f + dy) * img.w + x * f;
      for (let dx = 0; dx < f; dx++) s += 255 - img.g[row + dx];
    }
    out[y * w + x] = s / (f * f);
  }
  return { w, h, d: out };
}

// ------------------------------------------------------------------ template --
// layout: from layout.py; pages: [{w, h, g}] rendered blank pages at DPI
export function buildTemplate(layout, pages) {
  const tpl = { pages: {} };
  for (const [pno, lp] of Object.entries(layout.pages)) {
    const img = pages[Number(pno) - 1];
    if (!img) continue;
    const ink = inkMap(img);
    const t = { w: img.w, h: img.h, img, ink, inkDil: dilate(ink, img.w, img.h, 2),
                s16: shrink(img, 16), small: shrink(img, 8), half: shrink(img, 2), boxes: [], zones: [] };
    for (const b of lp.boxes) t.boxes.push({ ...b, ...refineBox(ink, img.w, img.h, b) });
    for (const z of lp.zones) t.zones.push({ ...z, px0: z.x0 * PT, py0: z.y0 * PT, px1: z.x1 * PT, py1: z.y1 * PT });
    t.anchors = pickAnchors(t);
    tpl.pages[pno] = t;
  }
  tpl.count = pages.length;
  return tpl;
}

function refineBox(ink, w, h, b) {
  // tighten the font-metric rectangle to the printed ring/square
  const pad = 4;
  const X0 = Math.max(0, Math.floor(b.x0 * PT) - pad), X1 = Math.min(w - 1, Math.ceil(b.x1 * PT) + pad);
  const Y0 = Math.max(0, Math.floor(b.y0 * PT) - pad), Y1 = Math.min(h - 1, Math.ceil(b.y1 * PT) + pad);
  let mx0 = 1e9, my0 = 1e9, mx1 = -1, my1 = -1;
  for (let y = Y0; y <= Y1; y++) for (let x = X0; x <= X1; x++) if (ink[y * w + x]) {
    if (x < mx0) mx0 = x; if (x > mx1) mx1 = x; if (y < my0) my0 = y; if (y > my1) my1 = y;
  }
  const ok = mx1 > mx0 + 5 && my1 > my0 + 5 && mx1 - mx0 < 40 && my1 - my0 < 40;
  return ok ? { px0: mx0, py0: my0, px1: mx1, py1: my1, refined: true }
            : { px0: b.x0 * PT, py0: b.y0 * PT, px1: b.x1 * PT, py1: b.y1 * PT, refined: false };
}

function pickAnchors(t) {
  // printed-text patches spread over the page, found on the half-size image
  const H = t.half, P = 24, out = [];
  const cols = 4, rows = 6;
  const top = Math.floor(H.h * 0.04), bottom = Math.floor(H.h * 0.96);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const x0 = Math.floor(H.w * (0.06 + 0.88 * c / cols)), x1 = Math.floor(H.w * (0.06 + 0.88 * (c + 1) / cols)) - P;
    const y0 = Math.floor(top + (bottom - top) * r / rows), y1 = Math.floor(top + (bottom - top) * (r + 1) / rows) - P;
    let best = null, bestV = 0;
    for (let y = y0; y <= y1; y += 4) for (let x = x0; x <= x1; x += 4) {
      let s = 0, s2 = 0;
      for (let dy = 0; dy < P; dy += 2) for (let dx = 0; dx < P; dx += 2) { const v = H.d[(y + dy) * H.w + x + dx]; s += v; s2 += v * v; }
      const n = (P / 2) * (P / 2), mean = s / n, v = s2 / n - mean * mean;
      if (mean > 12 && mean < 120 && v > bestV) { bestV = v; best = [x, y]; }
    }
    if (best && bestV > 400) out.push({ x: best[0], y: best[1], P, patch: patchOf(H, best[0], best[1], P) });
  }
  return out;
}

function patchOf(H, x, y, P) {
  const p = new Float32Array(P * P);
  let s = 0;
  for (let dy = 0; dy < P; dy++) for (let dx = 0; dx < P; dx++) { const v = H.d[(y + dy) * H.w + x + dx]; p[dy * P + dx] = v; s += v; }
  const m = s / p.length; let n = 0;
  for (let i = 0; i < p.length; i++) { p[i] -= m; n += p[i] * p[i]; }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < p.length; i++) p[i] /= n;
  return p;
}

function ncc(H, x, y, P, patch) {
  if (x < 0 || y < 0 || x + P > H.w || y + P > H.h) return -1;
  let s = 0, s2 = 0, sp = 0;
  for (let dy = 0; dy < P; dy++) {
    const row = (y + dy) * H.w + x;
    for (let dx = 0; dx < P; dx++) { const v = H.d[row + dx]; s += v; s2 += v * v; sp += v * patch[dy * P + dx]; }
  }
  const n = P * P, varr = s2 - s * s / n;
  return varr > 1e-6 ? sp / Math.sqrt(varr) : -1;   // patch has zero mean, so sum(v*p) needs no centring
}

// ------------------------------------------------------------------ page id ---
// scan: {s16, small}; compares with every template page at 1/16 size, then refines the
// shift for the best page at 1/8 size. Shifts are in 1/8-size pixels.
export function identifyPage(scan, tpl) {
  const scores = {};
  for (const [pno, t] of Object.entries(tpl.pages)) scores[pno] = bestShift(scan.s16, t.s16, 6);
  const ranked = Object.entries(scores).sort((a, b) => b[1].score - a[1].score);
  const [bestP, best] = ranked[0];
  const second = ranked[1] ? ranked[1][1].score : 0;
  const fine = bestShift(scan.small, tpl.pages[bestP].small, 2, best.dx * 2, best.dy * 2);
  return { page: Number(bestP), score: best.score, margin: best.score - second, dx: fine.dx, dy: fine.dy,
           scores: Object.fromEntries(ranked.map(([p, v]) => [p, +v.score.toFixed(3)])) };
}

export function shiftFor(scan, t) {
  const c = bestShift(scan.s16, t.s16, 6);
  return bestShift(scan.small, t.small, 2, c.dx * 2, c.dy * 2);
}

function bestShift(A, B, R, cx = 0, cy = 0) {
  // correlation of two small darkness maps over shifts of A relative to B
  const w = Math.min(A.w, B.w), h = Math.min(A.h, B.h);
  let best = { score: -1, dx: 0, dy: 0 };
  for (let dy = cy - R; dy <= cy + R; dy += 1) for (let dx = cx - R; dx <= cx + R; dx += 1) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = Math.max(0, -dy); y < h && y + dy < A.h; y++) {
      for (let x = Math.max(0, -dx); x < w && x + dx < A.w; x++) {
        const a = A.d[(y + dy) * A.w + x + dx], b = B.d[y * B.w + x];
        sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
      }
    }
    const cov = sab - sa * sb / n, va = saa - sa * sa / n, vb = sbb - sb * sb / n;
    const s = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : -1;
    if (s > best.score) best = { score: s, dx, dy };
  }
  return best;
}

// ------------------------------------------------------------------ alignment -
export function align(scanHalf, t, coarse) {
  // returns affine A (template px -> scan px): [a, b, c, d, e, f] with x' = a x + b y + c, y' = d x + e y + f
  const match = (an, ex, ey, R, step) => {
    let best = -1, bx = ex, by = ey;
    for (let dy = -R; dy <= R; dy += step) for (let dx = -R; dx <= R; dx += step) {
      const s = ncc(scanHalf, ex + dx, ey + dy, an.P, an.patch);
      if (s > best) { best = s; bx = ex + dx; by = ey + dy; }
    }
    if (step > 1) {
      const cx = bx, cy = by;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const s = ncc(scanHalf, cx + dx, cy + dy, an.P, an.patch);
        if (s > best) { best = s; bx = cx + dx; by = cy + dy; }
      }
    }
    return { u: (an.x + an.P / 2) * 2, v: (an.y + an.P / 2) * 2, x: (bx + an.P / 2) * 2, y: (by + an.P / 2) * 2, s: best };
  };
  // stage 1: wide search from the coarse shift; keep only confident matches
  let pts = t.anchors.map(an => match(an, an.x + coarse.dx * 4, an.y + coarse.dy * 4, 18, 2)).filter(p => p.s > 0.6);
  const first = fitRobust(pts.filter(p => p.s > 0.75).length >= 6 ? pts.filter(p => p.s > 0.75) : pts);
  if (first.A) {
    // stage 2: every patch searched again close to where the first fit puts it
    const A1 = first.A;
    pts = t.anchors.map(an => {
      const [px, py] = mapPoint(A1, (an.x + an.P / 2) * 2, (an.y + an.P / 2) * 2);
      return match(an, Math.round(px / 2 - an.P / 2), Math.round(py / 2 - an.P / 2), 4, 1);
    }).filter(p => p.s > 0.6);
  }
  const fin = fitRobust(pts);
  const A = fin.A || first.A || [1, 0, coarse.dx * 8, 0, 1, coarse.dy * 8];
  return { A, n: fin.n, found: pts.length, resid: fin.resid };
}

function fitRobust(pts) {
  // drop matches that disagree with the typical shift (a patch matched to the wrong line of text)
  let used = pts, A = null, resid = Infinity;
  if (pts.length >= 3) {
    const med = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    const mdx = med(pts.map(p => p.x - p.u)), mdy = med(pts.map(p => p.y - p.v));
    used = pts.filter(p => Math.hypot(p.x - p.u - mdx, p.y - p.v - mdy) <= 14);
  }
  for (let iter = 0; iter < 6; iter++) {
    if (used.length >= 6) A = fitAffine(used);
    else if (used.length >= 1) A = fitShift(used);
    else break;
    const r = used.map(p => residual(A, p));
    const sorted = [...r].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    resid = med;
    // remove the single worst match while it is clearly off, then refit
    const worst = r.indexOf(sorted[sorted.length - 1]);
    if (sorted[sorted.length - 1] <= Math.max(3, 2.5 * med) || used.length <= 6) break;
    used = used.filter((_, i) => i !== worst);
  }
  return { A, n: A ? used.length : 0, resid };
}

function residual(A, p) {
  const x = A[0] * p.u + A[1] * p.v + A[2], y = A[3] * p.u + A[4] * p.v + A[5];
  return Math.hypot(x - p.x, y - p.y);
}

function fitShift(pts) {
  let dx = 0, dy = 0;
  for (const p of pts) { dx += p.x - p.u; dy += p.y - p.v; }
  return [1, 0, dx / pts.length, 0, 1, dy / pts.length];
}

function fitAffine(pts) {
  // least squares for x' = a u + b v + c (and y' likewise), via 3x3 normal equations
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
  for (const p of pts) {
    const r = [p.u, p.v, 1];
    for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) M[i][j] += r[i] * r[j]; bx[i] += r[i] * p.x; by[i] += r[i] * p.y; }
  }
  const sx = solve3(M, bx), sy = solve3(M, by);
  if (!sx || !sy) return fitShift(pts);
  return [sx[0], sx[1], sx[2], sy[0], sy[1], sy[2]];
}

function solve3(M, b) {
  const a = M.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-9) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = a[r][c] / a[c][c]; for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k]; }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

export function mapPoint(A, u, v) { return [A[0] * u + A[1] * v + A[2], A[3] * u + A[4] * v + A[5]]; }

// ------------------------------------------------------------------ measuring -
function extraInk(scanInk, sw, sh, t, A, x0, y0, x1, y1) {
  // pixels inked on the scan but not printed on the (dilated) blank form, over a template rectangle
  let extra = 0, n = 0;
  const X0 = Math.max(0, Math.floor(x0)), X1 = Math.min(t.w - 1, Math.ceil(x1));
  const Y0 = Math.max(0, Math.floor(y0)), Y1 = Math.min(t.h - 1, Math.ceil(y1));
  for (let v = Y0; v <= Y1; v++) {
    for (let u = X0; u <= X1; u++) {
      n++;
      if (t.inkDil[v * t.w + u]) continue;
      const x = Math.round(A[0] * u + A[1] * v + A[2]), y = Math.round(A[3] * u + A[4] * v + A[5]);
      if (x >= 0 && y >= 0 && x < sw && y < sh && scanInk[y * sw + x]) extra++;
    }
  }
  return { extra, n };
}

// scan: {w, h, g} at DPI, already identified as template page t (layout page number pno)
export function readPage(scan, tpl, form, expectedPage, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const sc = { s16: shrink(scan, 16), small: shrink(scan, 8) };
  const id = identifyPage(sc, tpl);
  const total = form.total_pages;
  // trust the content match when it is clear; otherwise fall back to the scan position
  let page = expectedPage, sure = false;
  if (id.score > 0.35 && (id.margin > 0.04 || id.page === expectedPage)) { page = id.page; sure = true; }
  const t = tpl.pages[String(page)];
  const raw = { footer_page: sure ? page : null, footer_total: sure ? total : null, spec_page: page,
                items: {}, page_note: "", legible_name_present: false,
                local: { page_score: +id.score.toFixed(3), page_margin: +id.margin.toFixed(3) } };
  if (!t || (!t.boxes.length && !t.zones.length)) return raw;
  const half = shrink(scan, 2);
  const al = align(half, t, id.page === page ? id : shiftFor(sc, t));
  raw.local.A = al.A.map(v => +v.toFixed(5));
  raw.local.anchors = al.n;
  raw.local.resid = Number.isFinite(al.resid) ? +al.resid.toFixed(2) : null;
  const poor = al.n < 6 || !(al.resid <= 3);
  if (poor) raw.page_note = "This page could not be lined up well with the blank form, so every mark on it is flagged for checking.";
  const ink = inkMap(scan);
  const A = al.A;

  const byVar = {};
  for (const b of t.boxes) {
    const bw = b.px1 - b.px0, bh = b.py1 - b.py0, area = (bw + 1) * (bh + 1);
    // core: the box itself and a small margin (fills, ticks, crosses, slashes)
    const cm = bw * 0.2;
    const core = extraInk(ink, scan.w, scan.h, t, A, b.px0 - cm, b.py0 - cm, b.px1 + cm, b.py1 + cm);
    // ring: a band around the box (a circle drawn round the bubble, ticks that start beside it)
    const rm = bw * 0.75;
    const wide = extraInk(ink, scan.w, scan.h, t, A, b.px0 - rm, b.py0 - rm * 0.7, b.px1 + rm, b.py1 + rm * 0.7);
    const c = core.extra / area, r = (wide.extra - core.extra) / Math.max(wide.n - core.n, 1);
    let ls = 0;
    const lx1 = (b.lx1 || 0) * PT;
    if (lx1 > b.px1 + 10) {
      const lab = extraInk(ink, scan.w, scan.h, t, A, b.px1 + rm + 2, b.py0 - bh * 0.6, lx1 + 8, b.py1 + bh * 0.6);
      ls = lab.extra / Math.max(lab.n, 1);
    }
    (byVar[b.var] ||= []).push({ opt: b.opt, c, r, ls, cx: (b.px0 + b.px1) / 2, cy: (b.py0 + b.py1) / 2, size: Math.max(bw, bh) });
  }
  const scores = {};
  for (const [v, list] of Object.entries(byVar)) {
    const marked = [], unsure = [];
    for (const x of list) {
      if (x.c >= o.markThreshold || x.r >= o.ringMark) marked.push(x.opt);
      else if (x.c >= o.unsureThreshold || x.r >= o.ringThreshold || x.ls >= o.labelThreshold) unsure.push(x.opt);
    }
    // ink spilling over from a clear mark on the box next to it is not a second answer:
    // a weaker mark right beside a much stronger one is flagged as unsure instead
    for (const x of list) {
      if (!marked.includes(x.opt) || x.c >= 0.2) continue;
      const strong = list.some(y => y !== x && marked.includes(y.opt) &&
        Math.hypot(y.cx - x.cx, y.cy - x.cy) < 3.2 * x.size &&
        (y.c >= Math.max(0.15, 2 * x.c) || y.r >= o.ringMark));
      if (strong) { marked.splice(marked.indexOf(x.opt), 1); unsure.push(x.opt); }
    }
    raw.items[v] = poor ? { marked: [], uncertain: [...marked, ...unsure] } : { marked, uncertain: unsure };
    scores[v] = Object.fromEntries(list.map(x => [x.opt, [+x.c.toFixed(3), +x.r.toFixed(3), +x.ls.toFixed(3)]]));
  }
  raw.local.scores = scores;

  for (const z of t.zones) {
    const r = extraInk(ink, scan.w, scan.h, t, A, z.px0, z.py0, z.px1, z.py1);
    const written = r.extra >= o.writingMinPixels;
    if (z.role === "write_in") {
      const it = (raw.items[z.var] ||= { marked: [], uncertain: [] });
      it.write_in = "";
      it.write_in_ink = written;
    } else {
      raw.items[z.var] = { text: "", handwriting: written };
    }
    (raw.local.zones ||= {})[z.var] = r.extra;
  }
  // items on this page with nothing measured (should not happen with a complete layout)
  for (const v of form.pages[String(page)] || []) if (!raw.items[v]) raw.items[v] = {};
  return raw;
}
