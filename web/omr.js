// Reads marks on a scanned page by comparing it with the blank form, entirely in the browser.
//
// 1. The blank form's pages are rendered once at 150 dpi (the "template").
// 2. A scanned page is compared with every template page, at a range of sizes (photocopies
//    and "fit to page" printing shrink or enlarge the page) and both ways up, to find which
//    page it is and roughly where it sits.
// 3. Small patches of printed text are located on the scan and a transform (shift, rotation,
//    stretch) is fitted to them, ignoring patches that matched the wrong place.
// 4. Every answer box is then looked for on the scan near where the transform puts it, so
//    small local distortions (common in photocopies) do not move the measurement off the box.
// 5. Ink on the scan that is not printed on the blank form is counted in and around each box,
//    against the scan's local background (shaded table columns are darker than the paper).
//    Enough extra ink means a mark; a little means "unsure". A question with nothing read,
//    a box that could not be found, or a page that lined up poorly is flagged for checking.
// 6. Handwriting areas (ID, numbers, write-in lines) are checked for extra ink only; a
//    person types what is written in the review screen.
//
// Coordinates: template pixels at 150 dpi from the top-left corner; the layout (layout.py)
// is in PDF points and is converted here.

import * as digits from "./digits.js";

export const DPI = 150;
const PT = DPI / 72;

// Defaults; the Settings page can change the two mark thresholds.
export const DEFAULTS = {
  markThreshold: 0.04,     // extra ink in and just around a box, as a share of the box area, for a mark
  unsureThreshold: 0.004,  // above this but below markThreshold: flagged as unsure
  ringMark: 0.22,          // extra ink in a band around the box (a circle drawn round it) that counts as a mark
  ringThreshold: 0.10,     // ... and that is flagged as unsure
  labelThreshold: 0.10,    // extra ink around the option's label (e.g. a circled answer): unsure
  writingMinPixels: 60,    // extra-ink pixels in a handwriting area before it counts as written
  lightMark: 0.018,        // a light tick or slash: this much ink in the box ...
  lightRing: 0.015,        // ... and this much around it, with every other box of the question clean
  boxFound: 0.55,          // share of a box's printed outline that must be found on the scan
  checkBlank: true,        // flag questions where nothing was read as marked
};

// ------------------------------------------------------------------ images ----
export function toGray(imageData) {
  const { width: w, height: h, data } = imageData;
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return { w, h, g };
}

function rotate180(img) {
  const g = new Uint8ClampedArray(img.g.length);
  for (let i = 0, n = g.length; i < n; i++) g[i] = img.g[n - 1 - i];
  return { w: img.w, h: img.h, g };
}

function percentile(img, q, step = 7) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < img.g.length; i += step) hist[img.g[i]]++;
  let total = 0; for (const v of hist) total += v;
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * q) return v; }
  return 255;
}

function inkMapGlobal(img) {
  // for the clean template: ink is clearly darker than the paper
  const t = Math.max(60, Math.min(215, Math.round(percentile(img, 0.9) * 0.78)));
  const m = new Uint8Array(img.w * img.h);
  for (let i = 0; i < m.length; i++) m[i] = img.g[i] < t ? 1 : 0;
  return m;
}

function inkMapLocal(img) {
  // for scans: ink is clearly darker than the paper *around it*, so shaded table columns,
  // grey photocopy backgrounds and faint show-through from the other side are not ink.
  const B = 24, bw = Math.ceil(img.w / B), bh = Math.ceil(img.h / B);
  const bg = new Float32Array(bw * bh);
  const hist = new Uint16Array(256);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    hist.fill(0); let n = 0;
    for (let y = by * B; y < Math.min(img.h, by * B + B); y += 2)
      for (let x = bx * B; x < Math.min(img.w, bx * B + B); x += 2) { hist[img.g[y * img.w + x]]++; n++; }
    let acc = 0, v = 255;
    for (let k = 0; k < 256; k++) { acc += hist[k]; if (acc >= n * 0.8) { v = k; break; } }
    bg[by * bw + bx] = v;
  }
  // smooth a little (max of the block and its neighbours' median keeps edges of shading sharp enough)
  const paper = percentile(img, 0.9);
  const m = new Uint8Array(img.w * img.h);
  for (let y = 0; y < img.h; y++) {
    const by = Math.min(bh - 1, (y / B) | 0);
    for (let x = 0; x < img.w; x++) {
      const b = bg[by * bw + Math.min(bw - 1, (x / B) | 0)];
      // a block that is mostly ink (a filled bubble, a thick line) has a dark "background";
      // never let the local level fall far below the paper's
      const level = Math.max(b, paper * 0.55);
      m[y * img.w + x] = img.g[y * img.w + x] < Math.min(level * 0.72, paper * 0.8) ? 1 : 0;
    }
  }
  return removeSpecks(m, img.w, img.h, 7);
}

function removeSpecks(m, w, h, minSize) {
  // drop tiny isolated dots (the dither of shaded areas in black-and-white scans, dust);
  // pen and pencil strokes are joined-up and much larger
  const seen = new Uint8Array(m.length), stack = new Int32Array(m.length), comp = [];
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || seen[i]) continue;
    let sp = 0; stack[sp++] = i; seen[i] = 1; comp.length = 0;
    while (sp) {
      const k = stack[--sp]; comp.push(k);
      const x = k % w, y = (k / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (m[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
      }
    }
    if (comp.length < minSize) for (const k of comp) m[k] = 0;
  }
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

function flatten(S) {
  // remove the paper's overall greyness so a darker copy still compares well
  const sorted = Float32Array.from(S.d).sort();
  const base = sorted[Math.floor(sorted.length * 0.3)];
  const d = new Float32Array(S.d.length);
  for (let i = 0; i < d.length; i++) d[i] = Math.max(0, S.d[i] - base);
  return { w: S.w, h: S.h, d };
}

function resample(S, s, w, h) {
  // out(x, y) = S(s x, s y), bilinear; outside the scan counts as paper
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y * s, y0 = Math.floor(sy), fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = x * s, x0 = Math.floor(sx), fx = sx - x0;
      if (x0 < 0 || y0 < 0 || x0 + 1 >= S.w || y0 + 1 >= S.h) continue;
      const i = y0 * S.w + x0;
      d[y * w + x] = (S.d[i] * (1 - fx) + S.d[i + 1] * fx) * (1 - fy) + (S.d[i + S.w] * (1 - fx) + S.d[i + S.w + 1] * fx) * fy;
    }
  }
  return { w, h, d };
}

// ------------------------------------------------------------------ template --
// layout: from layout.py; pages: [{w, h, g}] rendered blank pages at DPI
export function buildTemplate(layout, pages) {
  const tpl = { pages: {}, all: [] };
  for (let i = 0; i < pages.length; i++) {
    const img = pages[i];
    const lp = layout.pages[String(i + 1)] || { boxes: [], zones: [] };
    const ink = inkMapGlobal(img);
    const t = { pno: i + 1, w: img.w, h: img.h, img, ink, inkDil: dilate(ink, img.w, img.h, 3), inkDil2: dilate(ink, img.w, img.h, 2),
                s32: flatten(shrink(img, 32)), s16: flatten(shrink(img, 16)), half: shrink(img, 2),
                boxes: [], zones: [] };
    let inkCount = 0; for (const v of ink) inkCount += v;
    t.inkShare = inkCount / ink.length;
    for (const b of lp.boxes) {
      const rb = { ...b, ...refineBox(ink, img.w, img.h, b) };
      rb.outline = outlineOf(ink, img.w, rb);
      t.boxes.push(rb);
    }
    for (const z of lp.zones) t.zones.push({ ...z, px0: z.x0 * PT, py0: z.y0 * PT, px1: z.x1 * PT, py1: z.y1 * PT });
    t.anchors = pickAnchors(t);
    tpl.all.push(t);
    if (lp.boxes.length || lp.zones.length || layout.pages[String(i + 1)]) tpl.pages[String(i + 1)] = t;
  }
  tpl.count = pages.length;
  tpl.minInk = Math.min(...tpl.all.map(t => t.inkShare));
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

function outlineOf(ink, w, b) {
  // the printed pixels of the box itself, used to find the box on the scan
  const pts = [];
  for (let y = Math.floor(b.py0); y <= Math.ceil(b.py1); y++)
    for (let x = Math.floor(b.px0); x <= Math.ceil(b.px1); x++) if (ink[y * w + x]) pts.push(x, y);
  return Int32Array.from(pts);
}

function pickAnchors(t) {
  // printed-text patches spread over the page, found on the half-size image
  const H = t.half, P = 24, out = [];
  const cols = 5, rows = 8;
  const top = Math.floor(H.h * 0.03), bottom = Math.floor(H.h * 0.97);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const x0 = Math.floor(H.w * (0.05 + 0.9 * c / cols)), x1 = Math.floor(H.w * (0.05 + 0.9 * (c + 1) / cols)) - P;
    const y0 = Math.floor(top + (bottom - top) * r / rows), y1 = Math.floor(top + (bottom - top) * (r + 1) / rows) - P;
    let best = null, bestV = 0;
    for (let y = y0; y <= y1; y += 3) for (let x = x0; x <= x1; x += 3) {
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
const SCALES = [];
for (let s = 0.86; s <= 1.141; s += 0.02) SCALES.push(+s.toFixed(3));   // scan size / blank-form size

function corr(A, B, dx, dy) {
  // correlation of B with A shifted by (dx, dy), over the overlap
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  const w = Math.min(A.w, B.w), h = Math.min(A.h, B.h);
  for (let y = Math.max(0, -dy); y < h && y + dy < A.h; y++) {
    const ra = (y + dy) * A.w + dx, rb = y * B.w;
    for (let x = Math.max(0, -dx); x < w && x + dx < A.w; x++) {
      const a = A.d[ra + x], b = B.d[rb + x];
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
    }
  }
  if (n < 50) return -1;
  const cov = sab - sa * sb / n, va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : -1;
}

function bestShift(A, B, R, cx = 0, cy = 0) {
  let best = { score: -1, dx: 0, dy: 0 };
  for (let dy = cy - R; dy <= cy + R; dy++) for (let dx = cx - R; dx <= cx + R; dx++) {
    const s = corr(A, B, dx, dy);
    if (s > best.score) best = { score: s, dx, dy };
  }
  return best;
}

function prepScan(scan) {
  return { s32: flatten(shrink(scan, 32)), s16: flatten(shrink(scan, 16)) };
}

// Which page is this, how big is it and where is it? Returns the best pages in order, each
// with a rough transform A0 (template px -> scan px).
export function identifyPage(sc, tpl) {
  const T = tpl.all;
  // coarse: every page, every size, at 1/32
  const coarse = T.map(() => ({ score: -1 }));
  for (const s of SCALES) {
    const R = resample(sc.s32, s, T[0].s32.w, T[0].s32.h);
    for (let k = 0; k < T.length; k++) {
      const b = bestShift(R, T[k].s32, 4);
      if (b.score > coarse[k].score) coarse[k] = { ...b, s };
    }
  }
  const order = coarse.map((c, k) => [k, c.score]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
  // fine: the three best pages at 1/16, sizes near the coarse one
  const fine = [];
  for (const k of order) {
    const c = coarse[k], t = T[k];
    let best = { score: -1 };
    for (let s = c.s - 0.02; s <= c.s + 0.0201; s += 0.005) {
      const R = resample(sc.s16, s, t.s16.w, t.s16.h);
      const b = bestShift(R, t.s16, 3, c.dx * 2, c.dy * 2);
      if (b.score > best.score) best = { ...b, s };
    }
    fine.push({ page: t.pno, score: best.score, s: best.s,
                A0: [best.s, 0, best.s * best.dx * 16, 0, best.s, best.s * best.dy * 16] });
  }
  fine.sort((a, b) => b.score - a.score);
  // every other page's coarse score, for the margin
  const others = coarse.map((c, k) => [T[k].pno, c.score]).filter(([p]) => p !== fine[0].page);
  const second = Math.max(fine[1] ? fine[1].score : -1, ...others.map(o => o[1] - 0.05));
  return { ...fine[0], margin: fine[0].score - (fine[1] ? fine[1].score : second), ranked: fine,
           scores: Object.fromEntries(coarse.map((c, k) => [T[k].pno, +c.score.toFixed(3)])) };
}

// ------------------------------------------------------------------ alignment -
export function align(scanHalf, t, A0) {
  // returns affine A (template px -> scan px): [a, b, c, d, e, f] with x' = a x + b y + c, y' = d x + e y + f
  const match = (an, A, R, step) => {
    const [px, py] = mapPoint(A, (an.x + an.P / 2) * 2, (an.y + an.P / 2) * 2);
    const ex = Math.round(px / 2 - an.P / 2), ey = Math.round(py / 2 - an.P / 2);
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
  // stage 1: wide search around the rough transform, then a fit that ignores wrong matches
  let pts = t.anchors.map(an => match(an, A0, 22, 2)).filter(p => p.s > 0.5);
  const first = ransac(pts, 8);
  let fin = first;
  if (first.A) {
    // stage 2: every patch searched again close to where the first fit puts it
    pts = t.anchors.map(an => match(an, first.A, 4, 1)).filter(p => p.s > 0.5);
    fin = ransac(pts, 3);
    if (!fin.A) fin = first;
  }
  const A = fin.A || A0;
  // how much of the page the good matches cover (a fit from one corner extrapolates badly)
  let spread = 0;
  if (fin.inl && fin.inl.length) {
    const vs = fin.inl.map(p => p.v), us = fin.inl.map(p => p.u);
    spread = Math.min((Math.max(...vs) - Math.min(...vs)) / t.h, (Math.max(...us) - Math.min(...us)) / t.w);
  }
  return { A, n: fin.inl ? fin.inl.length : 0, found: pts.length, resid: fin.resid ?? Infinity, spread };
}

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function sane(A) {
  // a plausible scan: size 0.8-1.25, little shear, rotation under ~8 degrees
  const sx = Math.hypot(A[0], A[3]), sy = Math.hypot(A[1], A[4]);
  return sx > 0.8 && sx < 1.25 && sy > 0.8 && sy < 1.25 && Math.abs(A[1]) < 0.15 && Math.abs(A[3]) < 0.15 &&
         Math.abs(sx / sy - 1) < 0.08;
}

function ransac(pts, tol) {
  if (pts.length < 3) return { A: null };
  const R = rng(pts.length * 7919 + 17);
  let bestInl = null;
  const tries = Math.min(400, pts.length * pts.length * 2);
  for (let k = 0; k < tries; k++) {
    const i = (R() * pts.length) | 0, j = (R() * pts.length) | 0, l = (R() * pts.length) | 0;
    if (i === j || j === l || i === l) continue;
    const A = fitAffine([pts[i], pts[j], pts[l]], true);
    if (!A || !sane(A)) continue;
    const inl = pts.filter(p => residual(A, p) <= tol);
    if (!bestInl || inl.length > bestInl.length) bestInl = inl;
  }
  if (!bestInl || bestInl.length < 4) return { A: null };
  let A = fitAffine(bestInl), inl = bestInl;
  for (let it = 0; it < 2; it++) {          // refit on everything that agrees with the fit
    inl = pts.filter(p => residual(A, p) <= tol);
    if (inl.length < 4) break;
    A = fitAffine(inl);
  }
  if (!A || !sane(A)) return { A: null };
  const r = inl.map(p => residual(A, p)).sort((a, b) => a - b);
  return { A, inl, resid: r[Math.floor(r.length / 2)] };
}

function residual(A, p) {
  const x = A[0] * p.u + A[1] * p.v + A[2], y = A[3] * p.u + A[4] * p.v + A[5];
  return Math.hypot(x - p.x, y - p.y);
}

function fitAffine(pts, exact = false) {
  // least squares for x' = a u + b v + c (and y' likewise), via 3x3 normal equations
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
  for (const p of pts) {
    const r = [p.u, p.v, 1];
    for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) M[i][j] += r[i] * r[j]; bx[i] += r[i] * p.x; by[i] += r[i] * p.y; }
  }
  const sx = solve3(M, bx), sy = solve3(M, by);
  if (!sx || !sy) return null;
  return [sx[0], sx[1], sx[2], sy[0], sy[1], sy[2]];
}

function solve3(M, b) {
  const a = M.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-6) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = a[r][c] / a[c][c]; for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k]; }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

export function mapPoint(A, u, v) { return [A[0] * u + A[1] * v + A[2], A[3] * u + A[4] * v + A[5]]; }

// ------------------------------------------------------------------ measuring -
function extraInk(scanInk, sw, sh, t, A, ox, oy, x0, y0, x1, y1) {
  // pixels inked on the scan but not printed on the (dilated) blank form, over a template rectangle
  let extra = 0, n = 0;
  const X0 = Math.max(0, Math.floor(x0)), X1 = Math.min(t.w - 1, Math.ceil(x1));
  const Y0 = Math.max(0, Math.floor(y0)), Y1 = Math.min(t.h - 1, Math.ceil(y1));
  for (let v = Y0; v <= Y1; v++) {
    for (let u = X0; u <= X1; u++) {
      n++;
      if (t.inkDil[v * t.w + u]) continue;
      const x = Math.round(A[0] * u + A[1] * v + A[2] + ox), y = Math.round(A[3] * u + A[4] * v + A[5] + oy);
      if (x >= 0 && y >= 0 && x < sw && y < sh && scanInk[y * sw + x]) extra++;
    }
  }
  return { extra, n };
}

function zoneMask(scanInk, sw, sh, t, A, x0, y0, x1, y1) {
  // extra ink over a template rectangle, on the template's pixel grid, with the printed
  // lines and text removed. The area is first nudged (up to 5 px) so its printed line sits
  // exactly on the scan's line.
  const X0 = Math.max(0, Math.floor(x0)), X1 = Math.min(t.w - 1, Math.ceil(x1));
  const Y0 = Math.max(0, Math.floor(y0)), Y1 = Math.min(t.h - 1, Math.ceil(y1));
  const w = X1 - X0 + 1, h = Y1 - Y0 + 1, m = new Uint8Array(w * h);
  const at = (u, v, ox, oy) => {
    const x = Math.round(A[0] * u + A[1] * v + A[2] + ox), y = Math.round(A[3] * u + A[4] * v + A[5] + oy);
    return x >= 0 && y >= 0 && x < sw && y < sh && scanInk[y * sw + x];
  };
  const printed = [];
  for (let v = Y0; v <= Y1; v++) for (let u = X0; u <= X1; u++) if (t.ink[v * t.w + u]) printed.push(u, v);
  let bo = [0, 0], best = -1;
  if (printed.length >= 20) for (let oy = -5; oy <= 5; oy++) for (let ox = -5; ox <= 5; ox++) {
    let hit = 0;
    for (let i = 0; i < printed.length; i += 2) if (at(printed[i], printed[i + 1], ox, oy)) hit++;
    const sc = hit - 0.5 * (ox * ox + oy * oy);
    if (sc > best) { best = sc; bo = [ox, oy]; }
  }
  const under = [];
  for (let v = Y0; v <= Y1; v++) for (let u = X0; u <= X1; u++) {
    if (!at(u, v, bo[0], bo[1])) continue;
    if (t.inkDil2[v * t.w + u]) under.push(u - X0, v - Y0);
    else m[(v - Y0) * w + u - X0] = 1;
  }
  // a digit written across the printed line: put back the ink under the line where the
  // writing continues just above and below it
  const back = [];
  for (let i = 0; i < under.length; i += 2) {
    const x = under[i], y = under[i + 1];
    let up = false, dn = false;
    for (let d = 1; d <= 6; d++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx; if (xx < 0 || xx >= w) continue;
      if (y - d >= 0 && m[(y - d) * w + xx]) up = true;
      if (y + d < h && m[(y + d) * w + xx]) dn = true;
    }
    if (up && dn) back.push((y * w) + x);
  }
  for (const k of back) m[k] = 1;
  return { m, w, h };
}

function findBox(inkD, sw, sh, A, b, R = 5) {
  // where is this box's printed outline on the scan, near where the page fit puts it?
  const O = b.outline, n = O.length / 2;
  if (n < 8) return { ox: 0, oy: 0, cov: 1, scores: null };
  const base = new Int32Array(O.length);
  for (let i = 0; i < O.length; i += 2) {
    base[i] = Math.round(A[0] * O[i] + A[1] * O[i + 1] + A[2]);
    base[i + 1] = Math.round(A[3] * O[i] + A[4] * O[i + 1] + A[5]);
  }
  const W = 2 * R + 1, scores = new Float32Array(W * W);
  let best = -1, bo = [0, 0];
  for (let oy = -R; oy <= R; oy++) for (let ox = -R; ox <= R; ox++) {
    let hit = 0;
    for (let i = 0; i < base.length; i += 2) {
      const x = base[i] + ox, y = base[i + 1] + oy;
      if (x >= 0 && y >= 0 && x < sw && y < sh && inkD[y * sw + x]) hit++;
    }
    const c = hit / n - 0.004 * (ox * ox + oy * oy);   // prefer the nearer of equal fits
    scores[(oy + R) * W + ox + R] = hit / n;
    if (c > best) { best = c; bo = [ox, oy]; }
  }
  return { ox: bo[0], oy: bo[1], cov: scores[(bo[1] + R) * W + bo[0] + R], scores, R };
}

function verify(inkD, sw, sh, t, A) {
  // share of the blank form's printed pixels that are inked on the scan where the fit puts them
  let hit = 0, n = 0;
  for (let v = 0; v < t.h; v += 3) for (let u = (v / 3) % 3; u < t.w; u += 3) {
    if (!t.ink[v * t.w + u]) continue;
    n++;
    const x = Math.round(A[0] * u + A[1] * v + A[2]), y = Math.round(A[3] * u + A[4] * v + A[5]);
    if (x >= 0 && y >= 0 && x < sw && y < sh && inkD[y * sw + x]) hit++;
  }
  return n ? hit / n : 0;
}

function isBlankScan(scan, tpl) {
  // a blank back (two-sided scanning of one-sided pages): almost no ink anywhere
  const paper = percentile(scan, 0.9);
  let ink = 0, n = 0;
  const x0 = Math.floor(scan.w * 0.06), x1 = Math.floor(scan.w * 0.94), y0 = Math.floor(scan.h * 0.05), y1 = Math.floor(scan.h * 0.95);
  for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { n++; if (scan.g[y * scan.w + x] < paper * 0.55) ink++; }
  return ink / n < Math.max(0.0008, tpl.minInk * 0.12);
}

// scan: {w, h, g} at DPI. expectedPage: the page number its position suggests (a fallback only).
export function readPage(scan, tpl, form, expectedPage, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const total = form.total_pages;
  if (isBlankScan(scan, tpl))
    return { blank: true, footer_page: null, footer_total: null, spec_page: null, items: {}, page_note: "Blank page (skipped).",
             legible_name_present: false, local: {} };
  let sc = prepScan(scan), id = identifyPage(sc, tpl), flipped = false;
  if (id.score < 0.6) {
    // upside down?
    const r = rotate180(scan), sr = prepScan(r), idr = identifyPage(sr, tpl);
    if (idr.score > id.score + 0.1) { scan = r; sc = sr; id = idr; flipped = true; }
  }
  const ink = inkMapLocal(scan);
  const inkD = dilate(ink, scan.w, scan.h, 1);
  const half = shrink(scan, 2);
  // line the scan up with the best few candidate pages and check how much of each one's
  // printed text and lines is really there: that tells similar-looking pages apart
  const cands = [];
  for (const c of id.ranked.slice(0, 3)) {
    if (c.score < 0.3) continue;
    const ct = tpl.all[c.page - 1];
    const al = align(half, ct, c.A0);
    cands.push({ page: c.page, score: c.score, al, ver: verify(inkD, scan.w, scan.h, ct, al.A) });
  }
  cands.sort((a, b) => b.ver - a.ver);
  const best = cands[0], second = cands[1];
  const vmargin = best ? best.ver - (second ? second.ver : 0) : 0;
  const sure = !!best && best.ver > 0.6 && (vmargin > 0.08 || best.page === expectedPage);
  const page = best ? best.page : expectedPage;
  const t = tpl.pages[String(page)];
  const raw = { footer_page: sure ? page : null, footer_total: sure ? total : null, spec_page: page,
                items: {}, page_note: "", legible_name_present: false,
                local: { page_score: +id.score.toFixed(3), page_margin: +vmargin.toFixed(3), size: +(id.s || 1).toFixed(3),
                         verified: best ? +best.ver.toFixed(3) : null,
                         candidates: cands.map(c => [c.page, +c.ver.toFixed(3)]), flipped, scores: {} } };
  if (flipped) raw.local.rotated = 180;
  if (!t || (!t.boxes.length && !t.zones.length)) return raw;
  const al = best ? best.al : align(half, t, [1, 0, 0, 0, 1, 0]);
  raw.local.A = al.A.map(v => +v.toFixed(5));
  raw.local.anchors = al.n;
  raw.local.resid = Number.isFinite(al.resid) ? +al.resid.toFixed(2) : null;
  raw.local.spread = +al.spread.toFixed(2);
  const poor = al.n < 8 || !(al.resid <= 2.5) || al.spread < 0.5 || !sure || best.ver < 0.75;
  if (poor) raw.page_note = sure
    ? "This page could not be lined up well with the blank form, so every question on it is flagged for checking."
    : "Could not be sure which page this is, so every question on it is flagged for checking.";
  const A = al.A;

  // find every box; boxes of one question share their local offset (a filled bubble can
  // "fit" anywhere, its printed neighbours cannot)
  const found = new Map();
  const byVarBoxes = {};
  for (const b of t.boxes) (byVarBoxes[b.var] ||= []).push(b);
  for (const [v, boxes] of Object.entries(byVarBoxes)) {
    const fits = boxes.map(b => findBox(inkD, scan.w, scan.h, A, b));
    const med = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    const mx = med(fits.map(f => f.ox)), my = med(fits.map(f => f.oy));
    boxes.forEach((b, k) => {
      const f = fits[k];
      // use the box's own fit if it agrees with its neighbours, otherwise theirs
      const near = Math.abs(f.ox - mx) <= 2 && Math.abs(f.oy - my) <= 2;
      const ox = near ? f.ox : mx, oy = near ? f.oy : my;
      const cov = f.scores ? f.scores[(oy + f.R) * (2 * f.R + 1) + ox + f.R] : 1;
      found.set(b, { ox, oy, cov });
    });
  }

  const byVar = {};
  for (const b of t.boxes) {
    const { ox, oy, cov } = found.get(b);
    const bw = b.px1 - b.px0, bh = b.py1 - b.py0, area = (bw + 1) * (bh + 1);
    // core: the box itself and a small margin (fills, ticks, crosses, slashes)
    const cm = bw * 0.2;
    const core = extraInk(ink, scan.w, scan.h, t, A, ox, oy, b.px0 - cm, b.py0 - cm, b.px1 + cm, b.py1 + cm);
    // ring: a band around the box (a circle drawn round the bubble, ticks that start beside it)
    const rm = bw * 0.75;
    const wide = extraInk(ink, scan.w, scan.h, t, A, ox, oy, b.px0 - rm, b.py0 - rm * 0.7, b.px1 + rm, b.py1 + rm * 0.7);
    const c = core.extra / area, r = (wide.extra - core.extra) / Math.max(wide.n - core.n, 1);
    let ls = 0;
    const lx1 = (b.lx1 || 0) * PT;
    if (lx1 > b.px1 + 10) {
      const lab = extraInk(ink, scan.w, scan.h, t, A, ox, oy, b.px1 + rm + 2, b.py0 - bh * 0.6, lx1 + 8, b.py1 + bh * 0.6);
      ls = lab.extra / Math.max(lab.n, 1);
    }
    (byVar[b.var] ||= []).push({ opt: b.opt, c, r, ls, cov, cx: (b.px0 + b.px1) / 2, cy: (b.py0 + b.py1) / 2, size: Math.max(bw, bh) });
  }
  // the printed boxes of a photocopy are heavier than on the blank form; what an empty box
  // reads on this page (most boxes are empty) is taken off every box
  const all = Object.values(byVar).flat();
  const q30 = arr => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length * 0.3)] : 0; };
  const bc = Math.min(0.05, q30(all.map(x => x.c))), br = Math.min(0.08, q30(all.map(x => x.r)));
  for (const x of all) { x.c = Math.max(0, x.c - bc); x.r = Math.max(0, x.r - br); }
  raw.local.base = [+bc.toFixed(3), +br.toFixed(3)];
  const scores = {};
  for (const [v, list] of Object.entries(byVar)) {
    const marked = [], unsure = [];
    for (const x of list) {
      if (x.c >= o.markThreshold || x.r >= o.ringMark) marked.push(x.opt);
      else if (x.c >= o.unsureThreshold || x.r >= o.ringThreshold || x.ls >= o.labelThreshold) unsure.push(x.opt);
    }
    // a light stroke through a box (a quick tick or slash) leaves less ink inside it than a
    // fill or a cross, but it also crosses the band around the box: count it as a mark when
    // every other box of the question is clean
    if (!marked.length) {
      const cand = list.filter(x => x.c >= o.lightMark && x.r >= o.lightRing);
      if (cand.length === 1 && list.every(x => x === cand[0] || (x.c < 0.006 && x.r < 0.012))) {
        marked.push(cand[0].opt);
        if (unsure.includes(cand[0].opt)) unsure.splice(unsure.indexOf(cand[0].opt), 1);
      }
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
    // a box whose printed outline was not found where expected may have been measured in
    // the wrong place: anything not clearly marked there is unsure
    const lost = list.filter(x => x.cov < o.boxFound && !marked.includes(x.opt) && !unsure.includes(x.opt)).map(x => x.opt);
    const item = poor ? { marked: [], uncertain: [...marked, ...unsure, ...(marked.length || unsure.length ? [] : lost)] }
                      : { marked, uncertain: [...unsure, ...(marked.length ? [] : lost)] };
    if (o.checkBlank && !item.marked.length && !item.uncertain.length) item.check_blank = true;
    if (poor && !item.marked.length && !item.uncertain.length) item.check_blank = true;
    raw.items[v] = item;
    scores[v] = Object.fromEntries(list.map(x => [x.opt, [+x.c.toFixed(3), +x.r.toFixed(3), +x.ls.toFixed(3), +x.cov.toFixed(2)]]));
  }
  raw.local.scores = scores;

  for (const z of t.zones) {
    const r = extraInk(ink, scan.w, scan.h, t, A, 0, 0, z.px0, z.py0, z.px1, z.py1);
    const written = r.extra >= o.writingMinPixels;
    if (z.role === "write_in") {
      const it = (raw.items[z.var] ||= { marked: [], uncertain: [] });
      it.write_in = "";
      it.write_in_ink = written;
    } else {
      raw.items[z.var] = { text: "", handwriting: written || poor };
      const kind = form.items?.[z.var]?.kind;
      if (written && digits.ready() && (kind === "id" || kind === "number" || kind === "zip")) {
        const zm = zoneMask(ink, scan.w, scan.h, t, A, z.px0 - 10, z.py0 - 14, z.px1 + 40, z.py1 + 8);
        const rd = digits.readNumber(zm.m, zm.w, zm.h);
        if (rd) {
          raw.items[z.var].suggest = rd.text;
          raw.items[z.var].suggest_conf = +rd.conf.toFixed(3);
          raw.items[z.var].suggest_digits = rd.digits.map(d => [d.d, +d.p.toFixed(2), d.alt, +d.palt.toFixed(2)]);
        }
      }
    }
    (raw.local.zones ||= {})[z.var] = r.extra;
  }
  // items on this page with nothing measured (should not happen with a complete layout)
  for (const v of form.pages[String(page)] || []) if (!raw.items[v]) raw.items[v] = {};
  return raw;
}
