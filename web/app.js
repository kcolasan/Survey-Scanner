// Survey Scanner, browser version.
//
// Everything runs in this page and nothing is sent anywhere: PDFs are turned into page
// images with pdf.js, marks are read by comparing each page with the blank form (omr.js),
// and the readings, reviewer corrections and roster are kept in this browser's IndexedDB.
// Handwriting (IDs, numbers, write-ins) is detected but typed in by the reviewer.
// The Python engine of the local app (formspec, resolve, assemble, export) runs unchanged
// in Pyodide, through bridge.py, so both versions apply the same rules.

import { loadPyodide } from "./vendor/pyodide/pyodide.mjs";
import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import * as omr from "./omr.js";
import * as digits from "./digits.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
// decoders for scanner images (black-and-white CCITT/JBIG2 pages, JPEG 2000): without them
// such pages render as blank paper
const PDF_OPTS = { wasmUrl: new URL("./vendor/pdfjs/wasm/", import.meta.url).href };

const ENGINE_FILES = ["formspec.py", "resolve.py", "assemble.py", "export.py", "extractor.py",
                      "specbuilder.py", "store.py", "layout.py", "bridge.py"];
const WHEELS = ["et_xmlfile-2.0.0-py3-none-any.whl", "openpyxl-3.1.5-py2.py3-none-any.whl"];
const PAGE_WIDTH_PX = Math.round(8.5 * omr.DPI);   // scans are rendered to the blank form's width
const JPEG_QUALITY = 0.85;
const SETTINGS_VERSION = 2;

// ------------------------------------------------------------------ storage ---
const DB_NAME = "survey-scanner";
let db;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const s of ["kv", "files", "images", "raws"]) d.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const dbGet = (store, key) => tx(store, "readonly", s => s.get(key));
const dbPut = (store, key, val) => tx(store, "readwrite", s => s.put(val, key));
const dbDel = (store, key) => tx(store, "readwrite", s => s.delete(key));

function dbAll(store) {
  return new Promise((resolve, reject) => {
    const out = {};
    const t = db.transaction(store, "readonly");
    const req = t.objectStore(store).openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) { out[c.key] = c.value; c.continue(); } else resolve(out);
    };
    req.onerror = () => reject(req.error);
  });
}

function dbDeletePrefix(store, prefix) {
  return tx(store, "readwrite", s => s.delete(IDBKeyRange.bound(prefix, prefix + "\uffff")));
}

// ------------------------------------------------------------------ state -----
const state = {
  py: null, bridge: null,
  form: null,               // summary from bridge.form_summary()
  files: {},                // fhash -> {name, pages, added, demo?}
  surveys: null,            // cached result of bridge.surveys_json()
  settings: { markThreshold: omr.DEFAULTS.markThreshold, unsureThreshold: omr.DEFAULTS.unsureThreshold },
  layout: null,             // answer-box positions from layout.py
  template: null,           // rendered blank form (omr.buildTemplate)
  roster: "",
  run: blankRun(),
  demoFixtures: null,
};

function blankRun() {
  return { running: false, stop: false, filesTotal: 0, filesDone: 0, pagesTotal: 0, pagesDone: 0,
           current: "", errors: [] };
}


// ------------------------------------------------------------------ engine ----
async function boot() {
  db = await openDb();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const py = await loadPyodide({ indexURL: new URL("./vendor/pyodide/", import.meta.url).href });
  for (const w of WHEELS) {
    const buf = await (await fetch(new URL(`./vendor/wheels/${w}`, import.meta.url))).arrayBuffer();
    py.unpackArchive(buf, "wheel");
  }
  py.FS.mkdirTree("/home/pyodide/engine");
  for (const f of ENGINE_FILES) {
    const r = await fetch(new URL(`../${f}`, import.meta.url), { cache: "no-cache" });
    if (!r.ok) throw new Error(`could not load ${f}`);
    py.FS.writeFile(`/home/pyodide/engine/${f}`, await r.text());
  }
  py.runPython("import sys; sys.path.insert(0, '/home/pyodide/engine')");
  state.py = py;
  state.bridge = py.pyimport("bridge");

  // the handwritten-number reader (suggestions only); the site works without it
  try { await digits.loadModel(new URL("./digits.bin", import.meta.url).href); }
  catch (e) { console.warn("number reader not loaded:", e); }
  const savedSettings = await dbGet("kv", "settings");
  // thresholds saved by an earlier version of the reader mean something different now
  if (savedSettings && savedSettings.version === SETTINGS_VERSION) Object.assign(state.settings, savedSettings);
  state.roster = (await dbGet("kv", "roster")) || "";
  state.lastBackup = (await dbGet("kv", "last_backup")) || null;
  state.files = await dbAll("files");
  const spec = await dbGet("kv", "spec");
  if (spec) {
    try { loadForm(spec); } catch (e) { flash("The saved form could not be loaded: " + e.message, "err"); }
  }
  const blank = await dbGet("kv", "blank_pdf");
  if (blank && state.form) {
    try { await loadBlankForm(blank); } catch (e) { flash("The saved blank form could not be loaded: " + e.message, "err"); }
  }
  const raws = await dbAll("raws");
  // pages read by the earlier reader (before photocopy handling) should be read again
  state.staleRaws = Object.values(raws).filter(r => r && !r.error && !r.blank && r.local && r.local.verified === undefined).length;
  const overrides = (await dbGet("kv", "overrides")) || {};
  state.bridge.set_state(JSON.stringify(state.files), JSON.stringify(raws),
                         JSON.stringify(overrides), state.roster);
  dirty();
  window.addEventListener("hashchange", render);
  document.getElementById("exportBtn").addEventListener("click", exportExcel);
  render();
}

function loadForm(specText) {
  state.form = JSON.parse(state.bridge.load_form(specText));
  document.getElementById("formName").textContent = "· " + state.form.name;
  document.getElementById("exportBtn").disabled = false;
  dirty();
}

function dirty() { state.surveys = null; }

function surveys() {
  if (!state.form) return [];
  if (!state.surveys) state.surveys = JSON.parse(state.bridge.surveys_json());
  return state.surveys;
}

const needsReview = s => s.flags.filter(f => !f.resolved && f.severity !== "info");

// ------------------------------------------------------------------ helpers ---
const $ = sel => document.querySelector(sel);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function flash(msg, cat = "ok") {
  const el = document.createElement("div");
  el.className = "msg " + cat;
  el.textContent = msg;
  $("#flash").replaceChildren(el);
  if (cat === "ok") setTimeout(() => el.remove(), 6000);
}

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ------------------------------------------------------------------ backup ----
// One file holding everything this site keeps in the browser. Layout:
//   "SURVEYSCANNER-BACKUP 1\n" + 12-digit header length + "\n" + header JSON + each record's bytes in order.
// The header lists every record (store, key, kind, size). Scan images are written as they are
// stored (JPEG), so a backup of 300 surveys is several hundred MB; nothing is held in memory at once.
const BACKUP_MAGIC = "SURVEYSCANNER-BACKUP 1\n";
const BACKUP_STORES = ["kv", "files", "raws", "images"];

async function makeBackup(withImages) {
  const enc = new TextEncoder(), entries = [], parts = [];
  for (const store of BACKUP_STORES) {
    if (store === "images" && !withImages) continue;
    const all = await dbAll(store);
    for (const [key, val] of Object.entries(all)) {
      let kind, part, type = "";
      if (val instanceof Blob) { kind = "blob"; part = val; type = val.type; }
      else if (val instanceof ArrayBuffer) { kind = "ab"; part = val; }
      else if (ArrayBuffer.isView(val)) { kind = "u8"; part = new Uint8Array(val.buffer, val.byteOffset, val.byteLength); }
      else { kind = "json"; part = enc.encode(JSON.stringify(val)); }
      entries.push({ store, key, kind, type, size: part.size ?? part.byteLength });
      parts.push(part);
    }
  }
  const head = enc.encode(JSON.stringify({ app: "survey-scanner", version: 1, made: new Date().toISOString(),
                                           form: state.form?.name || "", withImages, entries }));
  const magic = enc.encode(BACKUP_MAGIC + String(head.length).padStart(12, "0") + "\n");
  return { blob: new Blob([magic, head, ...parts], { type: "application/octet-stream" }), count: entries.length };
}

async function readBackupHeader(file) {
  const first = await file.slice(0, BACKUP_MAGIC.length + 13).text();
  if (!first.startsWith(BACKUP_MAGIC)) throw new Error("this is not a Survey Scanner backup file");
  const len = parseInt(first.slice(BACKUP_MAGIC.length, BACKUP_MAGIC.length + 12), 10);
  const start = BACKUP_MAGIC.length + 13;
  const head = JSON.parse(await file.slice(start, start + len).text());
  let pos = start + len;
  for (const e of head.entries) { e.pos = pos; pos += e.size; }
  if (pos !== file.size) throw new Error("the backup file is incomplete or damaged");
  return head;
}

async function restoreBackup(file, onProgress) {
  const head = await readBackupHeader(file);
  for (const store of BACKUP_STORES) await tx(store, "readwrite", s => s.clear());
  const BATCH = 40;
  for (let i = 0; i < head.entries.length; i += BATCH) {
    const batch = head.entries.slice(i, i + BATCH);
    const vals = await Promise.all(batch.map(async e => {
      const part = file.slice(e.pos, e.pos + e.size, e.type || "");
      if (e.kind === "blob") return new Blob([await part.arrayBuffer()], { type: e.type });
      if (e.kind === "ab") return await part.arrayBuffer();
      if (e.kind === "u8") return new Uint8Array(await part.arrayBuffer());
      return JSON.parse(await part.text());
    }));
    // one transaction per store in this batch
    const byStore = {};
    batch.forEach((e, k) => (byStore[e.store] ||= []).push([e.key, vals[k]]));
    for (const [store, list] of Object.entries(byStore))
      await tx(store, "readwrite", s => { for (const [k, v] of list) s.put(v, k); });
    onProgress?.(Math.min(i + BATCH, head.entries.length), head.entries.length);
  }
  return head;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

async function sha12(buf) {
  const d = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

const natKey = s => s.toLowerCase().split(/(\d+)/).map(t => /^\d+$/.test(t) ? t.padStart(12, "0") : t).join("");

// ------------------------------------------------------------------ export ----
function exportExcel() {
  if (!state.form) return flash("Load a form first (Settings).", "warn");
  const proxy = state.bridge.export_xlsx();
  const bytes = proxy.toJs();
  proxy.destroy();
  const day = new Date().toISOString().slice(0, 10);
  const base = state.form.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "Survey";
  download(bytes, `${base}_${day}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

// ------------------------------------------------------------------ PDFs ------
async function renderPage(page, widthPx) {
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: widthPx / vp1.width });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return canvas;
}

function canvasGray(canvas) {
  return omr.toGray(canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height));
}

async function blobGray(blob) {
  const bmp = await createImageBitmap(blob);
  const c = Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return canvasGray(c);
}

// The blank form: its text gives the answer-box positions (layout.py), its rendered
// pages are what every scan is compared with (omr.js).
async function loadBlankForm(bytes) {
  const task = pdfjs.getDocument({ ...PDF_OPTS, data: new Uint8Array(bytes).slice() });
  const doc = await task.promise;
  const runs = [], pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    runs.push(tc.items.filter(i => i.str !== undefined && i.str.trim()).map(i => ({
      s: i.str, x: i.transform[4], y: vp.height - i.transform[5], w: i.width, h: i.height,
      font: tc.styles[i.fontName]?.fontFamily || "" })));
    pages.push(canvasGray(await renderPage(page, PAGE_WIDTH_PX)));
    page.cleanup();
  }
  await task.destroy();
  if (doc.numPages !== state.form.total_pages) throw new Error(`the blank form has ${doc.numPages} pages but the survey has ${state.form.total_pages}`);
  state.layout = JSON.parse(state.bridge.build_layout(JSON.stringify(runs)));
  state.template = omr.buildTemplate(state.layout, pages);
  return state.layout;
}

async function checkRendered(page, canvas, i) {
  // a page holding a scanned image that came out as plain white could not be decoded:
  // stop rather than read it as a blank page
  const g = canvasGray(canvas).g;
  let dark = 0;
  for (let k = 0; k < g.length; k += 3) if (g[k] < 200) dark++;
  if (dark > 20) return;
  const ops = await page.getOperatorList();
  const img = new Set([pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject]);
  if (ops.fnArray.some(f => img.has(f)))
    throw new Error(`page ${i + 1}: the scanned image could not be decoded (it came out blank). Please report this.`);
}

async function renderPdf(file, fhash) {
  const buf = await file.arrayBuffer();
  const task = pdfjs.getDocument({ ...PDF_OPTS, data: new Uint8Array(buf) });
  const doc = await task.promise;
  const n = doc.numPages;
  for (let i = 0; i < n; i++) {
    if (state.run.stop) throw new Error("stopped");
    const key = `${fhash}/${i}`;
    if (await dbGet("images", key)) continue;
    state.run.current = `${file.name}: preparing page ${i + 1} of ${n}`;
    updateProgress();
    const page = await doc.getPage(i + 1);
    const canvas = await renderPage(page, PAGE_WIDTH_PX);
    await checkRendered(page, canvas, i);
    const blob = await new Promise(r => canvas.toBlob(r, "image/jpeg", JPEG_QUALITY));
    await dbPut("images", key, blob);
    page.cleanup();
  }
  await task.destroy();
  return n;
}

// ------------------------------------------------------------------ reading ---
async function readPage(fhash, idx, expectedPage) {
  const key = `${fhash}/${idx}`;
  let raw;
  if (state.files[fhash]?.demo) {
    const fx = state.demoFixtures[idx % state.demoFixtures.length];
    raw = JSON.parse(state.bridge.replay_fixture(JSON.stringify(fx), expectedPage));
  } else {
    try {
      const scan = await blobGray(await dbGet("images", key));
      raw = omr.readPage(scan, state.template, state.form, expectedPage, {
        markThreshold: state.settings.markThreshold, unsureThreshold: state.settings.unsureThreshold });
    } catch (e) {
      console.error(e);
      raw = { error: String(e.message || e), spec_page: null };
      runError(`${state.files[fhash].name} scan page ${idx + 1}: ${raw.error}`);
    }
  }
  await dbPut("raws", key, raw);
  state.bridge.put_raw(key, JSON.stringify(raw));
  dirty();
  return raw;
}

function runError(msg) {
  state.run.errors.push(msg);
  state.run.errors = state.run.errors.slice(-50);
}

async function pool(items, workers, fn) {
  let next = 0;
  const work = async () => {
    while (next < items.length && !state.run.stop) {
      const it = items[next++];
      await fn(it);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, workers) }, work));
}

async function processFile(file) {
  // file: a File (PDF) or {demo: true, name, pages}
  let fhash, n, name = file.name;
  if (file.demo) {
    fhash = "demo00000000";
    n = file.pages;
    for (let i = 0; i < n; i++) if (!(await dbGet("images", `${fhash}/${i}`))) await dbPut("images", `${fhash}/${i}`, await demoImage(i));
  } else {
    fhash = await sha12(await file.arrayBuffer());
    n = await renderPdf(file, fhash);
  }
  const info = { name, pages: n, added: Date.now() / 1000, ...(file.demo ? { demo: true } : {}) };
  state.files[fhash] = info;
  await dbPut("files", fhash, info);
  state.bridge.put_file(fhash, JSON.stringify(info));
  dirty();
  state.run.pagesTotal += n;

  const total = state.form.total_pages;
  const pending = [];
  for (let i = 0; i < n; i++) {
    const r = await dbGet("raws", `${fhash}/${i}`);
    if (!r || r.error) pending.push(i);
  }
  state.run.pagesDone += n - pending.length;
  state.run.current = `${name}: reading pages`;
  updateProgress();
  // each page is identified by its content; its position (1..N, 1..N, ...) is the fallback
  await pool(pending, 2, async i => {
    await readPage(fhash, i, (i % total) + 1);
    state.run.pagesDone++;
    updateProgress();
  });
}

async function startRun(files) {
  if (state.run.running) return flash("Processing is already running.", "warn");
  if (!state.form) return flash("Load the survey's form first (Settings).", "err");
  if (!files.some(f => f.demo) && !state.template) return flash("Load the blank survey PDF in Settings first.", "err");
  state.run = blankRun();
  Object.assign(state.run, { running: true, filesTotal: files.length });
  render();
  try {
    for (const f of [...files].sort((a, b) => natKey(a.name) < natKey(b.name) ? -1 : 1)) {
      if (state.run.stop) break;
      state.run.current = f.name;
      try {
        await processFile(f);
      } catch (e) {
        if (e.message !== "stopped") runError(`${f.name}: ${e.message}`);
      }
      state.run.filesDone++;
    }
  } finally {
    const stopped = state.run.stop;
    Object.assign(state.run, { running: false, current: "" });
    dirty();
    flash(stopped ? "Processing stopped. Press Process again to continue; finished pages are kept."
                  : "Processing finished.", stopped ? "warn" : "ok");
    render();
  }
}

async function demoImage(i) {
  const c = Object.assign(document.createElement("canvas"), { width: 850, height: 1100 });
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#888"; g.font = "28px sans-serif";
  g.fillText(`Demo: no scan image (scan position ${i + 1})`, 60, 120);
  return new Promise(r => c.toBlob(r, "image/jpeg", 0.8));
}

function updateProgress() {
  const el = $("#progress");
  if (!el) return;
  const r = state.run;
  const pct = r.pagesTotal ? Math.round(100 * r.pagesDone / r.pagesTotal) : 0;
  el.innerHTML = `<div class="bar"><i style="width:${pct}%"></i></div>
    <p class="mute">${r.running ? "Working" : "Finished"}: file ${Math.min(r.filesDone + 1, r.filesTotal)} of ${r.filesTotal},
    pages ${r.pagesDone} of ${r.pagesTotal || "?"} read. ${esc(r.current)}</p>
    ${r.errors.length ? `<div class="log">${r.errors.map(esc).join("<br>")}</div>` : ""}`;
}

// ------------------------------------------------------------------ views -----
function render() {
  const h = location.hash.replace(/^#\/?/, "");
  const [route, ...rest] = h.split("/");
  try {
    if (route === "settings") return viewSettings();
    if (route === "layout") return viewLayout(parseInt(rest[0] || "1", 10));
    if (!state.form) return viewNeedsForm();
    if (route === "surveys") return viewSurveyList(rest[0] || "review");
    if (route === "flags") return viewFlags();
    if (route === "next") return goNext();
    if (route === "survey") return viewSurvey(decodeURIComponent(rest[0]), parseInt(rest[1] || "1", 10));
    return viewDashboard();
  } catch (e) {
    console.error(e);
    $("#view").innerHTML = `<div class="msg err">Something went wrong: ${esc(e.message)}</div>`;
  }
}

function viewNeedsForm() {
  $("#view").innerHTML = `<div class="card"><h2>Welcome</h2>
    <p>Before scanning, go to <a href="#/settings">Settings</a> and load two things, once per browser:</p>
    <ol><li>the survey's form description: its <code>spec.json</code>, or its Qualtrics <code>.qsf</code> with its <code>mapping.json</code>;</li>
    <li>the blank survey PDF.</li></ol>
    <p class="hint">Nothing you load or scan leaves this computer.</p></div>`;
}

function viewDashboard() {
  const ss = surveys();
  const stats = {
    files: Object.keys(state.files).length, surveys: ss.length,
    clean: ss.filter(s => s.status === "clean").length,
    reviewed: ss.filter(s => s.status === "reviewed").length,
    needs: ss.filter(s => s.status === "needs review").length,
    open: ss.reduce((a, s) => a + needsReview(s).length, 0),
  };
  const roster = state.roster.trim() ? JSON.parse(rosterIds()) : [];
  const seen = new Set(ss.map(s => String(s.id)));
  const missing = roster.filter(r => !seen.has(String(r))).length;
  const files = Object.entries(state.files).sort((a, b) => natKey(a[1].name) < natKey(b[1].name) ? -1 : 1);
  const r = state.run;
  const ready = !!state.template;

  $("#view").innerHTML = `
  ${ready && state.staleRaws && !r.running ? `<div class="banner">The page reader has been improved since ${state.staleRaws} stored page(s) were read. Press <b>Re-read all pages</b> below to read them again. For a clean re-test, use <i>Erase everything in this browser</i> in Settings and add the scans again instead, so earlier corrections can't land on the wrong survey.</div>` : ""}
  ${ready ? "" : `<div class="banner">Load the blank survey PDF in <a href="#/settings">Settings</a> before processing scans.</div>`}
  <div class="stats">
    <div class="stat"><b>${stats.files}</b><span>files</span></div>
    <div class="stat"><b>${stats.surveys}</b><span>surveys found</span></div>
    <div class="stat"><b>${stats.clean}</b><span>clean</span></div>
    <div class="stat"><b>${stats.reviewed}</b><span>reviewed</span></div>
    <div class="stat ${stats.needs ? "alert" : ""}"><b>${stats.needs}</b><span>need review</span></div>
    <div class="stat ${stats.open ? "alert" : ""}"><b>${stats.open}</b><span>open flags</span></div>
  </div>
  ${Object.keys(state.files).length ? `<p class="hint" style="margin:4px 0 10px">${state.lastBackup ? `Last backup: ${esc(new Date(state.lastBackup).toLocaleString())}.` : "No backup made yet."}
    <a href="#/settings">Back up in Settings</a> at the end of each session.</p>` : ""}
  <div class="grid2">
    <div class="card">
      <h2>Add scans</h2>
      <p class="hint">PDFs from the scanner: one survey per file, or several surveys in one file.
      Surveys are split at each "Page 1". Files already added are recognised and not read again.</p>
      <input type="file" id="pdfs" accept="application/pdf,.pdf" multiple>
      <div class="row" style="margin-top:10px">
        <button id="processBtn" ${r.running ? "disabled" : ""}>Process selected PDFs</button>
        <button id="retryBtn" class="ghost" ${r.running ? "disabled" : ""} title="Read every stored page again, e.g. after changing the mark settings">Re-read all pages</button>
        ${r.running ? `<button id="stopBtn" class="ghost">Stop</button>` : ""}
      </div>
      <div id="progress" style="margin-top:12px"></div>
      <p class="hint">Keep this tab open while processing. You can stop and continue later; pages already read are kept.</p>
    </div>
    <div class="card">
      <h2>Roster of valid IDs <span class="mute" style="font-weight:400">(optional)</span></h2>
      <p class="hint">${roster.length ? `${roster.length} IDs loaded, ${missing} not yet seen in the scans.` : "Paste IDs, one per line, or load a CSV/text file. IDs not on it are flagged."}</p>
      <textarea id="rosterText" placeholder="1001&#10;1002&#10;1003">${esc(state.roster)}</textarea>
      <div class="row" style="margin-top:8px">
        <input type="file" id="rosterFile" accept=".csv,.txt,text/plain,text/csv">
        <button id="rosterBtn" class="ghost">Save roster</button>
      </div>
    </div>
  </div>
  <h2>Files</h2>
  ${files.length ? `<table><tr><th>File</th><th>Pages</th><th>Read</th><th></th></tr>
    ${files.map(([h, f]) => `<tr><td>${esc(f.name)}${f.demo ? ' <span class="badge">demo</span>' : ""}</td><td>${f.pages}</td>
      <td id="readcount-${h}" class="mute">…</td>
      <td><button class="small ghost" data-remove="${h}" ${r.running ? "disabled" : ""}>Remove</button></td></tr>`).join("")}</table>`
    : `<p class="mute">No files yet.</p>`}
  `;
  if (r.running || r.errors.length || r.filesTotal) updateProgress();
  fillReadCounts();

  $("#processBtn").onclick = () => {
    const fs = [...$("#pdfs").files];
    if (!fs.length) return flash("Choose one or more PDF files first.", "warn");
    startRun(fs);
  };
  $("#retryBtn").onclick = retryFailed;
  if ($("#stopBtn")) $("#stopBtn").onclick = () => { state.run.stop = true; flash("Stopping after the pages in progress…", "warn"); };
  $("#rosterBtn").onclick = async () => {
    const f = $("#rosterFile").files[0];
    const text = f ? await f.text() : $("#rosterText").value;
    state.roster = text;
    await dbPut("kv", "roster", text);
    const n = state.bridge.set_roster(text);
    dirty();
    flash(`Roster saved: ${n} IDs.`);
    render();
  };
  for (const b of document.querySelectorAll("[data-remove]")) b.onclick = () => removeFile(b.dataset.remove);
}

function rosterIds() {
  return state.py.runPython(`import json, bridge; json.dumps(sorted(map(str, bridge.STORE.roster_set)))`);
}

async function fillReadCounts() {
  for (const [h, f] of Object.entries(state.files)) {
    let ok = 0, bad = 0;
    for (let i = 0; i < f.pages; i++) {
      const r = await dbGet("raws", `${h}/${i}`);
      if (r && !r.error) ok++; else if (r) bad++;
    }
    const el = document.getElementById("readcount-" + h);
    if (el) el.textContent = `${ok} of ${f.pages}` + (bad ? `, ${bad} failed` : "");
  }
}

async function retryFailed() {
  // A file must be chosen again only if its page images are gone; normally they are kept.
  const fake = Object.entries(state.files).map(([h, f]) => ({ ...f, _hash: h }));
  if (!fake.length) return flash("No files yet.", "warn");
  if (state.run.running) return;
  if (!fake.every(f => f.demo) && !state.template) return flash("Load the blank survey PDF in Settings first.", "err");
  state.run = blankRun();
  Object.assign(state.run, { running: true, filesTotal: fake.length });
  render();
  try {
    for (const f of fake) {
      if (state.run.stop) break;
      if (f.demo && !state.demoFixtures) { runError("Load the demo readings again (Settings) to retry the demo file."); continue; }
      await readPending(f._hash, f, true);
      state.run.filesDone++;
    }
  } catch (e) {
    runError(e.message);
  } finally {
    const stopped = state.run.stop;
    Object.assign(state.run, { running: false, current: "" });
    if (!stopped) state.staleRaws = 0;
    dirty();
    flash("Finished reading the pages again. Corrections you made are kept.");
    render();
  }
}

async function readPending(fhash, info, all = false) {
  const total = state.form.total_pages;
  const pending = [];
  for (let i = 0; i < info.pages; i++) {
    const r = await dbGet("raws", `${fhash}/${i}`);
    if (all || !r || r.error) pending.push(i);
  }
  state.run.pagesTotal += pending.length;
  state.run.current = info.name;
  updateProgress();
  await pool(pending, 2, async i => {
    await readPage(fhash, i, (i % total) + 1);
    state.run.pagesDone++;
    updateProgress();
  });
}

async function removeFile(fhash) {
  const f = state.files[fhash];
  if (!f || !confirmRemove(f.name)) return;
  delete state.files[fhash];
  await dbDel("files", fhash);
  await dbDeletePrefix("images", fhash + "/");
  await dbDeletePrefix("raws", fhash + "/");
  state.bridge.remove_file(fhash);
  dirty();
  flash(`Removed ${f.name} and its readings from this browser.`);
  render();
}

function confirmRemove(name) {
  // A visible two-step confirmation instead of a blocking browser dialog.
  const key = "rm:" + name;
  if (confirmRemove.pending === key) { confirmRemove.pending = null; return true; }
  confirmRemove.pending = key;
  flash(`Press Remove again to delete "${name}" and its readings from this browser.`, "warn");
  return false;
}

function badge(s) {
  return `<span class="badge ${s.status === "needs review" ? "review" : s.status === "clean" ? "clean" : ""}">${esc(s.status)}</span>`;
}

function viewSurveyList(show) {
  let rows = surveys();
  if (show === "review") rows = rows.filter(s => s.status === "needs review");
  else if (show === "clean" || show === "reviewed") rows = rows.filter(s => s.status === show);
  rows = [...rows].sort((a, b) => (typeof a.id === "number" ? a.id : 1e12) - (typeof b.id === "number" ? b.id : 1e12));
  const tabs = ["review", "all", "clean", "reviewed"].map(t =>
    `<a class="tab ${t === show ? "on" : ""}" href="#/surveys/${t}">${t === "review" ? "needs review" : t}</a>`).join("");
  $("#view").innerHTML = `<nav class="tabs">${tabs}</nav>
  ${rows.length ? `<table><tr><th>ID</th><th>Status</th><th>Site</th><th>Open flags</th><th>Blank items</th><th>File</th></tr>
  ${rows.map(s => `<tr><td><a href="#/survey/${encodeURIComponent(s.key)}/${firstFlagPage(s)}">${esc(s.id ?? "(not read)")}</a></td>
    <td>${badge(s)}</td><td>${esc(s.site || "")}</td><td>${needsReview(s).length}</td>
    <td class="mute">${s.blank_items.length}</td><td class="mute">${esc(s.file_name)} #${s.ordinal}</td></tr>`).join("")}
  </table>` : `<p class="mute">Nothing here.</p>`}`;
}

function firstFlagPage(s) {
  const pages = needsReview(s).map(f => f.page || 1).sort((a, b) => a - b);
  return pages[0] || 1;
}

function viewFlags() {
  const rows = [];
  for (const s of surveys()) for (const f of s.flags) if (!f.resolved && f.severity !== "info") rows.push([s, f]);
  $("#view").innerHTML = `<h2>Open flags (${rows.length})</h2>
  ${rows.length ? `<table><tr><th>ID</th><th>Page</th><th>Question</th><th>Severity</th><th>Issue</th></tr>
  ${rows.map(([s, f]) => `<tr><td><a href="#/survey/${encodeURIComponent(s.key)}/${f.page || 1}">${esc(s.id ?? "(not read)")}</a></td>
    <td>${f.page || ""}</td><td>${esc(f.paper_q ? "Q" + f.paper_q : "")} <code>${esc(f.var)}</code></td>
    <td><span class="badge ${f.severity}">${f.severity}</span></td><td>${esc(f.message)}</td></tr>`).join("")}</table>`
    : `<p class="mute">No open flags.</p>`}`;
}

function nextTarget(afterKey, afterPage = 0) {
  const order = surveys();
  let started = afterKey == null;
  for (const s of order) {
    if (!started) {
      if (s.key === afterKey) {
        started = true;
        const pages = [...new Set(needsReview(s).map(f => f.page || 1))].filter(p => p > afterPage).sort((a, b) => a - b);
        if (pages.length) return [s.key, pages[0]];
      }
      continue;
    }
    const pages = [...new Set(needsReview(s).map(f => f.page || 1))].sort((a, b) => a - b);
    if (pages.length) return [s.key, pages[0]];
  }
  return null;
}

function goNext(afterKey, afterPage) {
  const t = nextTarget(afterKey, afterPage) || (afterKey != null ? nextTarget() : null);
  if (!t) { flash("Nothing left to review."); location.hash = "#/"; return; }
  location.hash = `#/survey/${encodeURIComponent(t[0])}/${t[1]}`;
}

// Draws the scan with what was detected on it: green = read as marked, orange = unsure,
// blue = handwriting found. Positions come from the blank form, moved by the page's alignment.
async function showImage(fhash, idx, page) {
  const c = $("#scanCanvas");
  if (!c) return;
  const blob = await dbGet("images", `${fhash}/${idx}`);
  if (!blob) { c.replaceWith(Object.assign(document.createElement("p"), { className: "mute", textContent: "The page image is not stored in this browser." })); return; }
  const bmp = await createImageBitmap(blob);
  c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0);
  bmp.close();
  const raw = await dbGet("raws", `${fhash}/${idx}`);
  const t = state.template?.pages[String(page)];
  const A = raw?.local?.A;
  if (!t || !A || raw.spec_page !== page) return;
  g.lineWidth = 3;
  const rect = (x0, y0, x1, y1, color) => {
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([u, v]) => omr.mapPoint(A, u, v));
    g.strokeStyle = color; g.beginPath(); g.moveTo(...pts[0]); for (const p of pts.slice(1)) g.lineTo(...p); g.closePath(); g.stroke();
  };
  for (const b of t.boxes) {
    const it = raw.items?.[b.var] || {};
    const color = (it.marked || []).includes(b.opt) ? "#1a9f55" : (it.uncertain || []).includes(b.opt) ? "#e08a00" : null;
    if (color) rect(b.px0 - 5, b.py0 - 5, b.px1 + 5, b.py1 + 5, color);
  }
  for (const z of t.zones) {
    const it = raw.items?.[z.var] || {};
    if (it.handwriting || it.write_in_ink) rect(z.px0, z.py0, z.px1, z.py1, "#2f6fd6");
  }
}

function viewSurvey(key, page) {
  const s = surveys().find(x => x.key === key);
  if (!s) { $("#view").innerHTML = `<div class="msg err">That survey no longer exists.</div>`; return; }
  const F = state.form, total = F.total_pages;
  page = Math.min(Math.max(page || 1, 1), total);
  const idx = s.pages[String(page)];
  const vars = F.pages[String(page)] || [];
  const pageFlags = p => s.flags.filter(f => !f.resolved && f.severity !== "info" && (f.page || 1) === p);
  const pageLevel = s.flags.filter(f => f.var === "" && (f.page == null || f.page === page));

  const itemHtml = var_ => {
    const it = F.items[var_], cur = s.items[var_];
    const mine = s.flags.filter(f => f.var === var_);
    const open = mine.filter(f => !f.resolved && f.severity !== "info");
    const sel = cur.selection.selected || [];
    const flags = mine.map(f => `<div class="flag ${f.severity} ${f.resolved ? "done" : ""}"><b>${f.severity.toUpperCase()}</b> ${esc(f.message)}
      ${f.candidates.length ? `<br>Candidates: ${f.candidates.map(c => `<b>${esc(c.label)}</b>`).join(", ")}` : ""}
      ${f.resolved ? "<br><i>Resolved by a reviewer.</i>" : ""}</div>`).join("");
    let input;
    if (it.kind === "single") {
      input = `<div class="opts ${it.grid ? "grid" : ""}">
        <label><input type="radio" name="sel_${var_}" value="" ${sel.length ? "" : "checked"}> <span class="mute">(blank / no answer)</span></label>
        ${it.options.map(o => `<label><input type="radio" name="sel_${var_}" value="${esc(o.id)}" ${sel.includes(o.id) ? "checked" : ""}> ${esc(o.label)} <span class="mute">[${esc(o.code)}]</span></label>`).join("")}
      </div>${it.text_col ? `<div style="margin-top:6px">Write-in: <input type="text" name="txt_${var_}" value="${esc(cur.selection.text || "")}" size="40"></div>` : ""}`;
    } else if (it.kind === "multi") {
      input = `<div class="opts">${it.options.map(o => `<label><input type="checkbox" name="sel_${var_}" value="${esc(o.id)}" ${sel.includes(o.id) ? "checked" : ""}> ${esc(o.label)}
        ${o.id === it.text_option ? `&nbsp;<input type="text" name="txt_${var_}" value="${esc(cur.selection.text || "")}" size="34" placeholder="write-in text">` : ""}</label>`).join("")}</div>`;
    } else {
      // a number the reader suggests is filled in for the reviewer to check; saving the page confirms it
      const sug = !cur.selection.text && !cur.overridden && cur.selection.suggest ? cur.selection.suggest : "";
      const unsure = sug && (cur.selection.suggest_conf || 0) < 0.85;
      input = `<input type="text" name="txt_${var_}" value="${esc(cur.selection.text || sug)}" size="30" class="${sug ? (unsure ? "suggested unsure" : "suggested") : ""}">
        ${sug ? `<span class="hint">${unsure ? "Unsure suggestion" : "Suggested"} from the handwriting: check it against the scan.</span>` : ""}`;
    }
    const vals = Object.entries(cur.values).map(([c, v]) => `<code>${esc(c)}=${esc(v ?? "")}</code>`).join(" ");
    return `<fieldset class="item ${open.length ? "flagged" : ""}">
      <legend>${it.paper_q !== "Consent" ? "Q" + esc(it.paper_q) : "Consent"} · <code>${esc(var_)}</code></legend>
      <div class="q">${esc(it.row_label || it.prompt)}</div>${flags}${input}
      <div class="val">Exported as: ${vals} ${cur.overridden ? '<span class="badge">edited by reviewer</span>' : ""}</div>
      ${cur.overridden ? `<button class="small ghost" type="button" data-undo="${esc(var_)}" style="margin-top:6px">Undo my change</button>` : ""}
    </fieldset>`;
  };

  $("#view").innerHTML = `
  <div class="row"><h2 style="margin:0">ID ${esc(s.id ?? "(not read)")}</h2> ${badge(s)}
    <span class="mute">${esc(s.site || "site unknown")} · ${esc(s.file_name)} #${s.ordinal} · consent: ${esc(s.consent || "not marked")}</span></div>
  <nav class="tabs">${Array.from({ length: total }, (_, i) => i + 1).map(p => {
    const n = pageFlags(p).length;
    return `<a class="tab ${p === page ? "on" : ""} ${String(p) in s.pages ? "" : "miss"}" href="#/survey/${encodeURIComponent(key)}/${p}">${p}${n ? `<b>${n}</b>` : ""}</a>`;
  }).join("")}</nav>
  ${pageLevel.map(f => `<div class="msg ${f.severity === "error" ? "err" : "warn"}">${esc(f.message)}${f.resolved ? ' <span class="mute">(accepted)</span>' : ""}</div>`).join("")}
  <div class="split">
    <div class="scan" id="scanBox">${idx != null
      ? `<canvas id="scanCanvas" aria-label="Scanned page ${page}"></canvas><div class="mute" style="font-size:12px;margin-top:4px">Scan position ${idx + 1} in ${esc(s.file_name)} · click the image to zoom ·
         <span style="color:#1a9f55">green</span> read as marked, <span style="color:#e08a00">orange</span> unsure, <span style="color:#2f6fd6">blue</span> handwriting to type</div>`
      : `<p class="mute" style="padding:30px;text-align:center">Page ${page} was not found in this survey's scan.</p>`}</div>
    <form id="pageForm">
      ${vars.length ? "" : `<p class="mute">This page has no answers (intentionally blank).</p>`}
      ${vars.map(itemHtml).join("")}
      ${pageLevel.some(f => !f.resolved) ? `<label style="display:block;margin:6px 0"><input type="checkbox" name="ack_page_level" value="1"> Accept the page-level issue(s) above (e.g. a page that is genuinely missing)</label>` : ""}
      <div class="actions">
        <button type="submit" name="go" value="stay">Save page</button>
        <button type="submit" name="go" value="next">Save &amp; next flagged &rarr;</button>
        <a class="btn ghost" href="#/survey/${encodeURIComponent(key)}/${Math.max(page - 1, 1)}">&larr; Prev page</a>
        <a class="btn ghost" href="#/survey/${encodeURIComponent(key)}/${Math.min(page + 1, total)}">Next page &rarr;</a>
      </div>
    </form>
  </div>`;

  if (idx != null) {
    showImage(s.file_hash, idx, page);
    $("#scanCanvas").onclick = () => $("#scanBox").classList.toggle("zoom");
  }
  for (const b of document.querySelectorAll("[data-undo]")) {
    b.onclick = async () => {
      const ov = JSON.parse(state.bridge.clear_override(key, b.dataset.undo));
      await dbPut("kv", "overrides", ov);
      dirty();
      render();
    };
  }
  $("#pageForm").onsubmit = async ev => {
    ev.preventDefault();
    const go = ev.submitter?.value || "stay";
    const fd = new FormData(ev.target);
    const values = {};
    for (const v of vars) values[v] = { sel: fd.getAll("sel_" + v).map(String), txt: fd.get("txt_" + v) };
    const out = JSON.parse(state.bridge.save_page(key, page, JSON.stringify(values), !!fd.get("ack_page_level")));
    await dbPut("kv", "overrides", out.overrides);
    dirty();
    flash(`Saved page ${page} (${out.changed} item(s) confirmed or changed).`);
    if (go === "next") goNext(key, page); else render();
  };
}

// ------------------------------------------------------------------ settings --
function viewSettings() {
  const st = state.settings;
  const L = state.layout;
  const nBoxes = L ? Object.values(L.pages).reduce((a, p) => a + p.boxes.length, 0) : 0;
  const nZones = L ? Object.values(L.pages).reduce((a, p) => a + p.zones.length, 0) : 0;
  $("#view").innerHTML = `
  <div class="grid2">
    <div class="card">
      <h2>1. Survey form</h2>
      <p class="hint">${state.form ? `Loaded: <b>${esc(state.form.name)}</b>, ${state.form.total_pages} pages, ${state.form.columns.length} output columns.` : "No form loaded yet."}</p>
      <label class="blk">Option 1: a ready-made <code>spec.json</code></label>
      <input type="file" id="specFile" accept=".json,application/json">
      <label class="blk">Option 2: the Qualtrics <code>.qsf</code> and its <code>mapping.json</code></label>
      <div class="row"><input type="file" id="qsfFile" accept=".qsf,.json"> <input type="file" id="mapFile" accept=".json"></div>
      <div class="row" style="margin-top:10px"><button id="loadForm">Load form</button>
        ${state.form ? `<button id="dlSpec" class="ghost">Download spec.json</button>` : ""}</div>
    </div>
    <div class="card">
      <h2>2. Blank survey (PDF)</h2>
      <p class="hint">The printable PDF of the empty survey, exported from Word (not a scan). Answer boxes are found from its text,
      and every scanned page is compared with it.</p>
      <p class="hint">${L ? `Loaded: <b>${nBoxes}</b> answer boxes and <b>${nZones}</b> handwriting areas found.
        <a href="#/layout/1">Check the positions</a>` : "Not loaded yet."}</p>
      ${L && L.problems.length ? `<div class="msg err">${L.problems.map(esc).join("<br>")}</div>` : ""}
      ${L && L.notes.length ? `<details><summary class="hint">${L.notes.length} note(s)</summary><div class="hint">${L.notes.map(esc).join("<br>")}</div></details>` : ""}
      <input type="file" id="blankFile" accept="application/pdf,.pdf" ${state.form ? "" : "disabled"}>
      <div style="margin-top:8px"><button id="loadBlank" ${state.form ? "" : "disabled"}>Load blank survey</button></div>
    </div>
  </div>
  <div class="grid2">
    <div class="card">
      <h2>Mark sensitivity</h2>
      <p class="hint">How much extra ink in and around a box counts as a mark, as a share of the box's size.
      Below the first number but above the second, the answer is flagged as unsure for you to check.
      After changing these, press <i>Re-read all pages</i> on the Dashboard.</p>
      <label class="blk" for="markT">Counts as marked at</label>
      <input type="number" id="markT" step="0.005" min="0.01" max="1" value="${st.markThreshold}">
      <label class="blk" for="unsT">Flagged as unsure at</label>
      <input type="number" id="unsT" step="0.002" min="0.001" max="1" value="${st.unsureThreshold}">
      <div style="margin-top:10px" class="row"><button id="saveSettings" class="ghost">Save</button>
        <button id="resetSettings" class="ghost">Back to defaults</button></div>
    </div>
    <div class="card">
      <h2>Data in this browser</h2>
      <p class="hint" id="usage">Checking storage…</p>
      <p class="hint">Nothing is sent anywhere: scans, readings and corrections stay in this browser profile on this computer.
      Download the Excel file to keep results elsewhere.</p>
      <h3 style="margin:14px 0 6px">Backup</h3>
      <p class="hint">Saves everything this site holds (scans, readings, your corrections, the roster and the form files)
      to one file on this computer, so work can be restored if the browser data is lost or on another computer.
      ${state.lastBackup ? `Last backup: ${esc(new Date(state.lastBackup).toLocaleString())}.` : "No backup made yet in this browser."}</p>
      <div class="msg warn" style="margin:6px 0">The backup file contains participants' answers, IDs and scanned surveys.
      Keep it where only the study team can open it; don't email it or put it on a shared drive others can see.</div>
      <div class="row"><button id="backupBtn">Back up everything</button>
        <button id="backupSmallBtn" class="ghost" title="Readings, corrections, roster and form, without the scan images. Scans can be added again from the PDFs.">Back up without scan images</button></div>
      <label class="blk" style="margin-top:12px">Restore from a backup file (replaces everything in this browser)</label>
      <div class="row"><input type="file" id="restoreFile" accept=".surveybackup,application/octet-stream">
        <button id="restoreBtn" class="ghost">Restore</button></div>
      <h3 style="margin:14px 0 6px">Start over</h3>
      <button id="eraseBtn" class="ghost">Erase everything in this browser</button>
    </div>
  </div>`;

  if (navigator.storage?.estimate) navigator.storage.estimate().then(e => {
    const el = $("#usage"); if (el) el.textContent = `Using about ${(e.usage / 1e6).toFixed(0)} MB of browser storage.`;
  });
  const saveThresholds = async (m, u) => {
    if (!(m > u && u > 0)) return flash("The 'marked' number must be larger than the 'unsure' number.", "warn");
    st.markThreshold = m; st.unsureThreshold = u;
    await dbPut("kv", "settings", { ...st, version: SETTINGS_VERSION });
    flash("Saved. Press Re-read all pages on the Dashboard to apply them to pages already read.");
    viewSettings();
  };
  $("#saveSettings").onclick = () => saveThresholds(parseFloat($("#markT").value), parseFloat($("#unsT").value));
  $("#resetSettings").onclick = () => saveThresholds(omr.DEFAULTS.markThreshold, omr.DEFAULTS.unsureThreshold);
  $("#loadForm").onclick = async () => {
    try {
      let spec;
      const sf = $("#specFile").files[0], qf = $("#qsfFile").files[0], mf = $("#mapFile").files[0];
      if (sf) spec = await sf.text();
      else if (qf && mf) spec = state.bridge.build_spec(await mf.text(), await qf.text());
      else return flash("Choose a spec.json, or both a .qsf and a mapping.json.", "warn");
      loadForm(spec);
      await dbPut("kv", "spec", spec);
      const blank = await dbGet("kv", "blank_pdf");
      if (blank) await loadBlankForm(blank);
      flash(`Form loaded: ${state.form.name}.`);
      viewSettings();
    } catch (e) {
      flash("That form could not be loaded: " + pyError(e), "err");
    }
  };
  $("#loadBlank").onclick = async () => {
    const f = $("#blankFile").files[0];
    if (!f) return flash("Choose the blank survey PDF first.", "warn");
    try {
      const bytes = await f.arrayBuffer();
      flash("Reading the blank survey…", "warn");
      const L2 = await loadBlankForm(bytes);
      await dbPut("kv", "blank_pdf", bytes);
      flash(L2.problems.length ? "Loaded, but some questions could not be found. See the list below." : "Blank survey loaded.",
            L2.problems.length ? "warn" : "ok");
      viewSettings();
    } catch (e) {
      console.error(e);
      flash("That PDF could not be used: " + pyError(e), "err");
    }
  };
  if ($("#dlSpec")) $("#dlSpec").onclick = async () => download(await dbGet("kv", "spec"), "spec.json", "application/json");
  const doBackup = async withImages => {
    if (state.run.running) return flash("Wait for processing to finish (or stop it) before making a backup.", "warn");
    flash("Preparing the backup…", "warn");
    try {
      const { blob, count } = await makeBackup(withImages);
      const stamp = new Date().toISOString().slice(0, 16).replace("T", "_").replace(":", "");
      saveBlob(blob, `survey-scanner-backup_${stamp}${withImages ? "" : "_no-scans"}.surveybackup`);
      state.lastBackup = Date.now();
      await dbPut("kv", "last_backup", state.lastBackup);
      flash(`Backup saved to your Downloads folder (${(blob.size / 1e6).toFixed(0)} MB, ${count} records).`);
      viewSettings();
    } catch (e) { flash("The backup could not be made: " + e.message, "err"); }
  };
  $("#backupBtn").onclick = () => doBackup(true);
  $("#backupSmallBtn").onclick = () => doBackup(false);
  $("#restoreBtn").onclick = async () => {
    const f = $("#restoreFile").files[0];
    if (!f) return flash("Choose a backup file first.", "warn");
    if (state.run.running) return flash("Stop processing before restoring a backup.", "warn");
    let head;
    try { head = await readBackupHeader(f); } catch (e) { return flash("Can't restore: " + e.message + ".", "err"); }
    if (confirmRemove.pending !== "restore") {
      confirmRemove.pending = "restore";
      return flash(`This backup is from ${new Date(head.made).toLocaleString()}${head.form ? ` (${head.form})` : ""}.
        Press Restore again to replace everything in this browser with it.`, "warn");
    }
    confirmRemove.pending = null;
    try {
      await restoreBackup(f, (n, tot) => flash(`Restoring… ${n} of ${tot}`, "warn"));
      flash("Restored. Reloading…");
      location.hash = "#/";
      location.reload();
    } catch (e) { flash("The restore failed part-way: " + e.message + ". Try again with the same file.", "err"); }
  };
  $("#eraseBtn").onclick = async () => {
    if (confirmRemove.pending !== "erase") {
      confirmRemove.pending = "erase";
      return flash("Press Erase again to delete all scans, readings, corrections, the roster and the forms from this browser.", "warn");
    }
    confirmRemove.pending = null;
    db.close();
    await new Promise(r => { const q = indexedDB.deleteDatabase(DB_NAME); q.onsuccess = q.onerror = q.onblocked = r; });
    location.hash = "#/";
    location.reload();
  };
}

// Shows the blank form with every answer box and handwriting area it was matched to.
function viewLayout(page) {
  const t = state.template?.pages[String(page)];
  if (!t) { $("#view").innerHTML = `<div class="msg warn">Load the blank survey in <a href="#/settings">Settings</a> first.</div>`; return; }
  const total = state.form.total_pages;
  $("#view").innerHTML = `<h2>Answer positions on the blank form, page ${page}</h2>
    <p class="hint">Each box should sit on a printed bubble or checkbox, with its question and answer beside it.
    Green areas are checked for handwriting.</p>
    <nav class="tabs">${Array.from({ length: total }, (_, i) => i + 1).map(p => `<a class="tab ${p === page ? "on" : ""}" href="#/layout/${p}">${p}</a>`).join("")}</nav>
    <canvas id="lay" style="max-width:100%;border:1px solid var(--line);background:#fff"></canvas>`;
  const c = $("#lay"); c.width = t.w; c.height = t.h;
  const g = c.getContext("2d");
  const id = g.createImageData(t.w, t.h);
  for (let i = 0; i < t.img.g.length; i++) { const v = t.img.g[i]; id.data.set([v, v, v, 255], i * 4); }
  g.putImageData(id, 0, 0);
  g.font = "11px sans-serif";
  for (const b of t.boxes) {
    g.strokeStyle = "#d22"; g.lineWidth = 2; g.strokeRect(b.px0 - 2, b.py0 - 2, b.px1 - b.px0 + 4, b.py1 - b.py0 + 4);
    g.fillStyle = "#1f3a5f"; g.fillText(`${b.var} ${b.opt}`, b.px0 - 2, b.py0 - 5);
  }
  for (const z of t.zones) {
    g.strokeStyle = "#1a7f4b"; g.lineWidth = 2; g.strokeRect(z.px0, z.py0, z.px1 - z.px0, z.py1 - z.py0);
    g.fillStyle = "#1a7f4b"; g.fillText(z.var, z.px0 + 2, z.py0 + 11);
  }
}

function pyError(e) {
  const m = String(e?.message || e);
  const lines = m.trim().split("\n");
  return lines[lines.length - 1];
}

boot().catch(e => {
  console.error(e);
  $("#view").innerHTML = `<div class="msg err">The app could not start: ${esc(e.message)}.
    Use a current version of Chrome, Edge or Firefox.</div>`;
});
