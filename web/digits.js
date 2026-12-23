// Reads handwritten numbers (IDs, zip codes, ages, counts) in the browser, as *suggestions*
// for the reviewer to confirm. Nothing leaves the computer.
//
// 1. The extra ink in a handwriting area (ink on the scan that is not printed on the blank
//    form) is split into separate marks; marks above one another are joined (the top of a 5,
//    the strokes of a 4), and a mark too wide for one digit is split where it is thinnest.
// 2. Each digit is scaled into a 28 x 28 box the way the MNIST handwriting collection is.
// 3. A small neural network (trained on MNIST with scan-like distortions; weights in
//    digits.bin) gives the chance of each digit 0-9.
// A reading is only a suggestion: the reviewer sees it filled in and confirms or corrects it.

let MODEL = null;

// layer shapes, in the order the weights are stored (PyTorch: conv weight, bias, ...)
const SHAPES = [[16, 1, 3, 3], [16], [16, 16, 3, 3], [16], [32, 16, 3, 3], [32], [32, 32, 3, 3], [32],
                [64, 1568], [64], [10, 64], [10]];

export async function loadModel(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("could not load the number reader");
  return setModel(new Float32Array(await r.arrayBuffer()));
}

export function setModel(w) {
  const parts = [];
  let off = 0;
  for (const s of SHAPES) {
    const n = s.reduce((a, b) => a * b, 1);
    parts.push(w.subarray(off, off + n)); off += n;
  }
  if (off !== w.length) throw new Error("number reader weights have the wrong size");
  MODEL = parts;
  return true;
}

export const ready = () => !!MODEL;

// ------------------------------------------------------------------ network ---
function conv3(x, C, H, W, wt, b, O) {
  const y = new Float32Array(O * H * W);
  for (let o = 0; o < O; o++) {
    const yo = o * H * W;
    for (let i = 0; i < H * W; i++) y[yo + i] = b[o];
    for (let c = 0; c < C; c++) {
      const xc = c * H * W, wb = (o * C + c) * 9;
      for (let ky = 0; ky < 3; ky++) for (let kx = 0; kx < 3; kx++) {
        const k = wt[wb + ky * 3 + kx];
        if (k === 0) continue;
        const dy = ky - 1, dx = kx - 1;
        for (let yy = Math.max(0, -dy); yy < Math.min(H, H - dy); yy++) {
          const ro = yo + yy * W, ri = xc + (yy + dy) * W + dx;
          for (let xx = Math.max(0, -dx); xx < Math.min(W, W - dx); xx++) y[ro + xx] += k * x[ri + xx];
        }
      }
    }
  }
  for (let i = 0; i < y.length; i++) if (y[i] < 0) y[i] = 0;
  return y;
}

function pool2(x, C, H, W) {
  const h = H >> 1, w = W >> 1, y = new Float32Array(C * h * w);
  for (let c = 0; c < C; c++) for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const i = c * H * W + yy * 2 * W + xx * 2;
    y[c * h * w + yy * w + xx] = Math.max(x[i], x[i + 1], x[i + W], x[i + W + 1]);
  }
  return y;
}

function dense(x, wt, b, O, relu) {
  const N = x.length, y = new Float32Array(O);
  for (let o = 0; o < O; o++) {
    let s = b[o];
    const r = o * N;
    for (let i = 0; i < N; i++) s += wt[r + i] * x[i];
    y[o] = relu && s < 0 ? 0 : s;
  }
  return y;
}

export function classify(img28) {
  const [w1, b1, w2, b2, w3, b3, w4, b4, w5, b5, w6, b6] = MODEL;
  let x = conv3(img28, 1, 28, 28, w1, b1, 16);
  x = pool2(conv3(x, 16, 28, 28, w2, b2, 16), 16, 28, 28);
  x = conv3(x, 16, 14, 14, w3, b3, 32);
  x = pool2(conv3(x, 32, 14, 14, w4, b4, 32), 32, 14, 14);
  x = dense(x, w5, b5, 64, true);
  const z = dense(x, w6, b6, 10, false);
  const m = Math.max(...z), e = z.map(v => Math.exp(v - m)), s = e.reduce((a, b) => a + b, 0);
  return e.map(v => v / s);
}

// ------------------------------------------------------------------ splitting --
function components(m, w, h) {
  const lab = new Int32Array(w * h), out = [], stack = new Int32Array(w * h);
  let n = 0;
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || lab[i]) continue;
    n++;
    let sp = 0; stack[sp++] = i; lab[i] = n;
    const c = { id: n, x0: w, y0: h, x1: -1, y1: -1, px: [] };
    while (sp) {
      const k = stack[--sp], x = k % w, y = (k / w) | 0;
      c.px.push(k);
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (m[j] && !lab[j]) { lab[j] = n; stack[sp++] = j; }
      }
    }
    out.push(c);
  }
  return out;
}

function groupDigits(comps, w) {
  // join marks that sit above one another into one digit, left to right
  comps.sort((a, b) => a.x0 - b.x0);
  const groups = [];
  for (const c of comps) {
    const g = groups.find(g => {
      const ov = Math.min(g.x1, c.x1) - Math.max(g.x0, c.x0);
      return ov > 0.5 * Math.min(g.x1 - g.x0 + 1, c.x1 - c.x0 + 1);
    });
    if (g) { g.px.push(...c.px); g.x0 = Math.min(g.x0, c.x0); g.x1 = Math.max(g.x1, c.x1); g.y0 = Math.min(g.y0, c.y0); g.y1 = Math.max(g.y1, c.y1); }
    else groups.push({ ...c, px: [...c.px] });
  }
  return groups.sort((a, b) => a.x0 - b.x0);
}

function splitWide(g, w) {
  // two or three touching digits: cut at the thinnest columns
  const gw = g.x1 - g.x0 + 1, gh = g.y1 - g.y0 + 1;
  const k = Math.round(gw / (0.75 * gh));
  if (gw < 1.35 * gh || k < 2) return [g];
  const col = new Int32Array(gw);
  for (const p of g.px) col[(p % w) - g.x0]++;
  const cuts = [];
  for (let j = 1; j < k; j++) {
    const c = Math.round(gw * j / k), r = Math.round(gw / (3 * k));
    let best = c;
    for (let x = Math.max(1, c - r); x <= Math.min(gw - 2, c + r); x++) if (col[x] < col[best]) best = x;
    cuts.push(g.x0 + best);
  }
  const edges = [g.x0, ...cuts, g.x1 + 1], parts = [];
  for (let j = 0; j + 1 < edges.length; j++) {
    const px = g.px.filter(p => (p % w) >= edges[j] && (p % w) < edges[j + 1]);
    if (!px.length) continue;
    let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
    for (const p of px) { const x = p % w, y = (p / w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    parts.push({ px, x0, x1, y0, y1, split: true });
  }
  return parts;
}

function to28(g, w) {
  // MNIST style: the digit fitted into 20 x 20 keeping its shape, centred by its weight in 28 x 28
  const gw = g.x1 - g.x0 + 1, gh = g.y1 - g.y0 + 1;
  const bm = new Uint8Array(gw * gh);
  for (const p of g.px) bm[(((p / w) | 0) - g.y0) * gw + (p % w) - g.x0] = 1;
  // our strokes are thinner than MNIST's once shrunk: thicken big digits a little first
  const r = gh > 26 ? 1 : 0;
  const th = r ? thicken(bm, gw, gh) : bm;
  const s = 20 / Math.max(gw, gh);
  const ow = Math.max(1, Math.round(gw * s)), oh = Math.max(1, Math.round(gh * s));
  const small = new Float32Array(ow * oh);
  const SS = 4;
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    let v = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const X = Math.min(gw - 1, Math.floor((x + (sx + 0.5) / SS) / s)), Y = Math.min(gh - 1, Math.floor((y + (sy + 0.5) / SS) / s));
      v += th[Y * gw + X];
    }
    small[y * ow + x] = v / (SS * SS);
  }
  let mx = 0, my = 0, tot = 0;
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) { const v = small[y * ow + x]; mx += v * x; my += v * y; tot += v; }
  mx /= tot || 1; my /= tot || 1;
  const ox = Math.round(14 - mx - 0.5), oy = Math.round(14 - my - 0.5);
  const out = new Float32Array(784);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    const X = x + ox, Y = y + oy;
    if (X >= 0 && Y >= 0 && X < 28 && Y < 28) out[Y * 28 + X] = Math.min(1, small[y * ow + x] * 1.15);
  }
  return out;
}

function thicken(bm, w, h) {
  const o = new Uint8Array(bm.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!bm[y * w + x]) continue;
    o[y * w + x] = 1;
    if (x + 1 < w) o[y * w + x + 1] = 1;
    if (y + 1 < h) o[(y + 1) * w + x] = 1;
  }
  return o;
}

// mask: extra ink in a handwriting area (1 = ink), w x h, at 150 dpi.
// Returns null when there is nothing that looks like writing.
export function readNumber(mask, w, h) {
  if (!MODEL) return null;
  if (globalThis.__digitsDebug) globalThis.__digitsDebug.push({ mask: Uint8Array.from(mask), w, h });
  const m = Uint8Array.from(mask);
  // what is left of the printed answer line: long horizontal runs of ink. A digit that
  // crosses the line keeps its pixels where there is ink just above and below.
  const LONG = 45, cut = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!m[y * w + x]) { x++; continue; }
      let e = x; while (e < w && m[y * w + e]) e++;
      if (e - x >= LONG) for (let k = x; k < e; k++) cut[y * w + k] = 1;
      x = e;
    }
  }
  const has = (x, y) => x >= 0 && y >= 0 && x < w && y < h && m[y * w + x] && !cut[y * w + x];
  const keep = [];
  for (let i = 0; i < cut.length; i++) if (cut[i]) {
    const x = i % w, y = (i / w) | 0;
    let up = false, dn = false;
    for (let d = 1; d <= 4 && !(up && dn); d++) for (let dx = -1; dx <= 1; dx++) { if (has(x + dx, y - d)) up = true; if (has(x + dx, y + d)) dn = true; }
    if (up && dn) keep.push(i);
  }
  for (let i = 0; i < cut.length; i++) if (cut[i]) m[i] = 0;
  for (const i of keep) m[i] = 1;
  let comps = components(m, w, h).filter(c => c.px.length >= 12);
  // flat bits (stubs of a line, a dash) are not digits
  comps = comps.filter(c => { const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1; return ch >= 6 && !(cw > 2.5 * ch && ch < 10); });
  if (!comps.length) return null;
  const H = Math.max(...comps.map(c => c.y1 - c.y0 + 1));
  if (H < 10) return null;
  let groups = groupDigits(comps, w).filter(g => g.y1 - g.y0 + 1 >= 0.4 * H || (g.x1 - g.x0 + 1) >= 0.4 * H);
  groups = groups.flatMap(g => splitWide(g, w));
  const digits = groups.map(g => {
    const p = classify(to28(g, w));
    const order = [...p.keys()].sort((a, b) => p[b] - p[a]);
    return { d: order[0], p: p[order[0]], alt: order[1], palt: p[order[1]], split: !!g.split, x0: g.x0, x1: g.x1, y0: g.y0, y1: g.y1 };
  });
  // more marks than any number on a form would have: words, not a number
  if (!digits.length || digits.length > 8) return null;
  const text = digits.map(d => d.d).join("");
  const conf = Math.min(...digits.map(d => d.p * (d.split ? 0.8 : 1)));
  return { text, conf, digits };
}
