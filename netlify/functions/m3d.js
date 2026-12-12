// netlify/functions/m3d.js
// Backend för den delade 3D-visaren på stockholmsbatsnickeri.se/3d/
//
//   GET  /api/m3d                              → { manifest }   (lager, delar, logg)
//   POST /api/m3d  { op: "...", ... }          → { manifest }   ändringar i listan (se OPS nedan)
//   PUT  /api/m3d?upload=<id>&i=<n>             → en bit av en fil (binärt, ≤ 5 MB) — Netlify tar max ~6 MB per anrop
//   POST /api/m3d?commit=<id>&n=<antal>         body { fileName, name, layerId, by, replaceId? }
//                                               → sätter ihop bitarna, committar filen till GitHub och lägger till delen
//
// Filerna ligger i GitHub-repot (M3D_REPO, standard matsbprod/marga-3d) under parts/<del-id>/<filnamn>.
// Listan (manifest) ligger i Netlify Blobs, och en kopia committas som manifest.json när filer läggs till/tas bort.
// Borttagna filer finns kvar i repots historik.
//
// Miljövariabler:  M3D_PASSWORD        lösenordet för 3D-sidan (eget, inte projektplanerarens)
//                  M3D_GITHUB_TOKEN    token med Contents: Read and write för repot (annars används MARGA_GITHUB_TOKEN)
//                  M3D_REPO            valfritt, t.ex. "matsbprod/marga-3d"

import { getStore } from "@netlify/blobs";

const REPO = process.env.M3D_REPO || "matsbprod/marga-3d";
const BRANCH = "main";
const MAX_CHUNK = 5 * 1024 * 1024;
const MAX_TOTAL = 95 * 1024 * 1024;
const ALLOWED_EXT = ["step", "stp", "iges", "igs", "brep", "brp", "3dm"];
// Formats that belong together (a .stp replaces a .step and so on)
const FMT = e => ({ stp: "step", step: "step", igs: "iges", iges: "iges", brp: "brep", brep: "brep", "3dm": "3dm" }[e] || e);
const allFiles = p => [p.file, ...(p.extras || [])].filter(Boolean);
const MAX_STRUCTURE = 300 * 1024;
const LAYER_COLORS = ["#8A9BA8", "#B5574A", "#5B7F6E", "#C9A84C", "#5A7A8A", "#7A5E8A", "#8A6A4A", "#3D5F80"];

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-M3D-Password",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors });
const token = () => process.env.M3D_GITHUB_TOKEN || process.env.MARGA_GITHUB_TOKEN;
const newId = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const cleanName = s => String(s || "").replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
const cleanFile = s => cleanName(s).replace(/[\\/:*?"<>|]/g, "_");

async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...opts,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token()}`, "Content-Type": "application/json", "User-Agent": "m3d", ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.message || `GitHub HTTP ${res.status}`); e.status = res.status; throw e; }
  return data;
}

// Ett commit med flera ändringar (filer in/ut) — försöker igen om någon annan hann committa
async function commitEntries(entries, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ref = await gh(`/git/ref/heads/${BRANCH}`);
    const head = await gh(`/git/commits/${ref.object.sha}`);
    const tree = await gh("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: head.tree.sha, tree: entries }) });
    const commit = await gh("/git/commits", { method: "POST", body: JSON.stringify({ message: message.slice(0, 200), tree: tree.sha, parents: [ref.object.sha] }) });
    try {
      await gh(`/git/refs/heads/${BRANCH}`, { method: "PATCH", body: JSON.stringify({ sha: commit.sha }) });
      return commit.sha;
    } catch (e) { if (attempt === 2 || e.status !== 422) throw e; }
  }
}
async function filesUnder(prefix) {
  const ref = await gh(`/git/ref/heads/${BRANCH}`);
  const head = await gh(`/git/commits/${ref.object.sha}`);
  const tree = await gh(`/git/trees/${head.tree.sha}?recursive=1`);
  return tree.tree.filter(e => e.type === "blob" && e.path.startsWith(prefix)).map(e => e.path);
}

// ── Listan ──
const store = () => getStore({ name: "m3d", consistency: "strong" });
function emptyManifest() {
  return { version: 0, updatedAt: null, layers: [{ id: "l-default", name: "General", color: LAYER_COLORS[0] }], parts: [], log: [] };
}
async function loadManifest() {
  const m = await store().get("manifest", { type: "json" });
  return m && Array.isArray(m.layers) ? m : emptyManifest();
}
async function saveManifest(m, who, what) {
  m.version = (m.version || 0) + 1;
  m.updatedAt = new Date().toISOString();
  if (what) m.log = [{ at: m.updatedAt, by: cleanName(who) || "Unknown", what }, ...(m.log || [])].slice(0, 200);
  await store().setJSON("manifest", m);
  return m;
}
const manifestEntry = m => ({ path: "manifest.json", mode: "100644", type: "blob", content: JSON.stringify({ ...m, log: undefined }, null, 1) });

// ── Ändringar ──
const OPS = {
  addLayer(m, b) {
    const name = cleanName(b.name) || "New layer";
    const used = new Set(m.layers.map(l => l.color));
    const layer = { id: newId("l-"), name, color: b.color || LAYER_COLORS.find(c => !used.has(c)) || LAYER_COLORS[m.layers.length % LAYER_COLORS.length] };
    m.layers.push(layer);
    return `Created layer ${name}`;
  },
  updateLayer(m, b) {
    const l = m.layers.find(x => x.id === b.id);
    if (!l) throw Object.assign(new Error("The layer no longer exists"), { status: 404 });
    const p = b.patch || {}, was = l.name;
    if (p.name != null) l.name = cleanName(p.name) || l.name;
    if (p.color && /^#[0-9a-f]{6}$/i.test(p.color)) l.color = p.color;
    return p.name != null && was !== l.name ? `Renamed layer ${was} to ${l.name}` : `Changed layer ${l.name}`;
  },
  moveLayer(m, b) {
    const i = m.layers.findIndex(x => x.id === b.id), j = i + (b.dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= m.layers.length) return null;
    [m.layers[i], m.layers[j]] = [m.layers[j], m.layers[i]];
    return null;
  },
  updatePart(m, b) {
    const pt = m.parts.find(x => x.id === b.id);
    if (!pt) throw Object.assign(new Error("The part no longer exists"), { status: 404 });
    const p = b.patch || {}, was = pt.name;
    if (p.name != null) pt.name = cleanName(p.name) || pt.name;
    if (p.layerId && m.layers.some(l => l.id === p.layerId)) pt.layerId = p.layerId;
    if (p.color === null || (p.color && /^#[0-9a-f]{6}$/i.test(p.color))) pt.color = p.color;
    if (p.note != null) pt.note = String(p.note).slice(0, 2000);
    if (p.layerId) return `Moved ${pt.name} to ${(m.layers.find(l => l.id === pt.layerId) || {}).name}`;
    return p.name != null && was !== pt.name ? `Renamed ${was} to ${pt.name}` : `Changed ${pt.name}`;
  },
};

export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!process.env.M3D_PASSWORD) return json({ error: "M3D_PASSWORD is missing on Netlify" }, 500);
  if (req.headers.get("x-m3d-password") !== process.env.M3D_PASSWORD) return json({ error: "Wrong password" }, 401);
  const url = new URL(req.url);

  try {
    if (req.method === "GET") return json({ manifest: await loadManifest(), repo: REPO, branch: BRANCH });

    // ── 1. En bit av en uppladdning ──
    if (req.method === "PUT" && url.searchParams.get("upload")) {
      const id = url.searchParams.get("upload"), i = Number(url.searchParams.get("i"));
      if (!/^[a-z0-9-]{8,64}$/i.test(id) || !Number.isInteger(i) || i < 0 || i > 40) return json({ error: "Invalid upload" }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > MAX_CHUNK) return json({ error: "Chunk is empty or too large" }, 413);
      await getStore({ name: "m3d-uploads", consistency: "strong" }).set(`${id}/${i}`, buf);
      return json({ ok: true, i });
    }

    if (req.method !== "POST") return json({ error: "Method not supported" }, 405);
    if (!token()) return json({ error: "M3D_GITHUB_TOKEN is missing on Netlify" }, 500);

    // ── 2. Sätt ihop, committa och lägg till delen ──
    if (url.searchParams.get("commit")) {
      const id = url.searchParams.get("commit"), n = Number(url.searchParams.get("n"));
      const b = await req.json().catch(() => ({}));
      const fileName = cleanFile(b.fileName);
      const ext = (fileName.split(".").pop() || "").toLowerCase();
      if (!/^[a-z0-9-]{8,64}$/i.test(id) || !Number.isInteger(n) || n < 1 || n > 40) return json({ error: "Invalid upload" }, 400);
      if (!fileName || !ALLOWED_EXT.includes(ext)) return json({ error: "Only STEP, IGES, BREP and 3DM files can be uploaded" }, 400);
      const ups = getStore({ name: "m3d-uploads", consistency: "strong" });
      const parts = []; let total = 0;
      for (let i = 0; i < n; i++) {
        const part = await ups.get(`${id}/${i}`, { type: "arrayBuffer" });
        if (!part) return json({ error: `Chunk ${i + 1} of ${n} is missing — please try again` }, 409);
        parts.push(Buffer.from(part)); total += part.byteLength;
        if (total > MAX_TOTAL) return json({ error: "The file is larger than 95 MB" }, 413);
      }
      const m = await loadManifest();
      // attachTo: add this file as another format of an existing part (or replace the file of that format)
      let attachTo = b.attachTo ? m.parts.find(p => p.id === b.attachTo) : null;
      if (b.attachTo && !attachTo) return json({ error: "The part no longer exists" }, 404);
      let replacing = b.replaceId ? m.parts.find(p => p.id === b.replaceId) : null;
      if (b.replaceId && !replacing) return json({ error: "The part to replace no longer exists" }, 404);
      if (attachTo && FMT(attachTo.file.ext) === FMT(ext)) { replacing = attachTo; attachTo = null; }   // same format as the displayed file = new version
      const partId = replacing ? replacing.id : attachTo ? attachTo.id : newId("p-");
      const path = `parts/${partId}/${fileName}`;
      const blob = await gh("/git/blobs", { method: "POST", body: JSON.stringify({ content: Buffer.concat(parts).toString("base64"), encoding: "base64" }) });

      const layerId = m.layers.some(l => l.id === b.layerId) ? b.layerId : (replacing ? replacing.layerId : m.layers[0].id);
      const now = new Date().toISOString(), by = cleanName(b.by) || "Unknown";
      let what, entries;
      if (attachTo) {
        const old = (attachTo.extras || []).find(f => FMT(f.ext) === FMT(ext));
        attachTo.extras = (attachTo.extras || []).filter(f => f !== old);
        attachTo.extras.push({ path, name: fileName, size: total, ext, sha: blob.sha });
        attachTo.updatedAt = now; attachTo.updatedBy = by;
        what = old ? `Replaced the ${ext.toUpperCase()} file of ${attachTo.name}` : `Added a ${ext.toUpperCase()} file to ${attachTo.name}`;
        entries = [{ path, mode: "100644", type: "blob", sha: blob.sha }];
        if (old && old.path !== path) entries.push({ path: old.path, mode: "100644", type: "blob", sha: null });
      } else if (replacing) {
        const oldPath = replacing.file.path;
        replacing.file = { path, name: fileName, size: total, ext, sha: blob.sha };
        replacing.updatedAt = now; replacing.updatedBy = by;
        what = `Replaced the file of ${replacing.name}`;
        entries = [{ path, mode: "100644", type: "blob", sha: blob.sha }];
        if (oldPath !== path) entries.push({ path: oldPath, mode: "100644", type: "blob", sha: null });
      } else {
        const name = cleanName(b.name) || fileName.replace(/\.[^.]+$/, "");
        m.parts.push({ id: partId, name, layerId, color: null, note: "", file: { path, name: fileName, size: total, ext, sha: blob.sha }, addedBy: by, addedAt: now });
        what = `Added ${name}`;
        entries = [{ path, mode: "100644", type: "blob", sha: blob.sha }];
      }
      const saved = await saveManifest(m, by, what);
      await commitEntries([...entries, manifestEntry(saved)], `${what} (${by})`);
      for (let i = 0; i < n; i++) await ups.delete(`${id}/${i}`).catch(() => {});
      return json({ ok: true, manifest: saved, partId });
    }

    // ── 3. Ändringar i listan ──
    const b = await req.json().catch(() => ({}));
    const by = cleanName(b.by) || "Unknown";
    const m = await loadManifest();

    if (b.op === "deletePart" || b.op === "deleteLayer") {
      let gone = [], what;
      if (b.op === "deletePart") {
        const pt = m.parts.find(p => p.id === b.id);
        if (!pt) return json({ manifest: m });
        gone = [pt];
        what = `Deleted ${pt.name}`;
      } else {
        const l = m.layers.find(x => x.id === b.id);
        if (!l) return json({ manifest: m });
        if (m.layers.length === 1) return json({ error: "The last layer cannot be deleted" }, 400);
        gone = m.parts.filter(p => p.layerId === l.id);
        if (gone.length && !b.withParts) return json({ error: "The layer contains parts" }, 409);
        m.layers = m.layers.filter(x => x.id !== l.id);
        what = gone.length ? `Deleted layer ${l.name} with ${gone.length} parts` : `Deleted layer ${l.name}`;
      }
      const ids = new Set(gone.map(p => p.id));
      m.parts = m.parts.filter(p => !ids.has(p.id));
      const saved = await saveManifest(m, by, what);
      if (gone.length) {
        const files = [];
        for (const p of gone) files.push(...(await filesUnder(`parts/${p.id}/`)));
        await commitEntries([...files.map(path => ({ path, mode: "100644", type: "blob", sha: null })), manifestEntry(saved)], `${what} (${by})`);
      }
      return json({ manifest: saved });
    }

    if (b.op === "removeFile") {
      const pt = m.parts.find(p => p.id === b.id);
      if (!pt) return json({ manifest: m });
      const f = (pt.extras || []).find(x => x.path === b.path);
      if (!f) return json({ error: "Only an extra format can be removed — delete the part to remove its displayed file" }, 400);
      pt.extras = pt.extras.filter(x => x !== f);
      const saved = await saveManifest(m, by, `Removed the ${f.ext.toUpperCase()} file of ${pt.name}`);
      await commitEntries([{ path: f.path, mode: "100644", type: "blob", sha: null }, manifestEntry(saved)], `Removed ${f.name} (${by})`);
      return json({ manifest: saved });
    }
    if (b.op === "setPrimary") {
      const pt = m.parts.find(p => p.id === b.id);
      if (!pt) return json({ error: "The part no longer exists" }, 404);
      const f = (pt.extras || []).find(x => x.path === b.path);
      if (!f) return json({ manifest: m });
      pt.extras = [pt.file, ...pt.extras.filter(x => x !== f)];
      pt.file = f;
      pt.structure = null;   // the structure belongs to the displayed file
      return json({ manifest: await saveManifest(m, by, `Shows ${pt.name} from its ${f.ext.toUpperCase()} file`) });
    }
    if (b.op === "setStructure") {
      const pt = m.parts.find(p => p.id === b.id);
      if (!pt) return json({ error: "The part no longer exists" }, 404);
      if (b.structure != null && (!Array.isArray(b.structure) || JSON.stringify(b.structure).length > MAX_STRUCTURE)) return json({ error: "Invalid structure" }, 400);
      pt.structure = b.structure || null;
      pt.structureSha = b.structure ? pt.file.sha : null;
      return json({ manifest: await saveManifest(m, by, b.structure ? `Rearranged the structure of ${pt.name}` : `Reset the structure of ${pt.name}`) });
    }

    const fn = OPS[b.op];
    if (!fn) return json({ error: "Unknown operation" }, 400);
    const what = fn(m, b);
    return json({ manifest: await saveManifest(m, by, what) });
  } catch (e) {
    if (e.status === 404 && /Not Found/i.test(e.message)) return json({ error: `GitHub repository ${REPO} not found — does it exist, and does the token have access to it?` }, 502);
    return json({ error: e.message }, e.status && e.status < 500 ? (e.status === 401 ? 403 : e.status) : 502);
  }
}

export const config = { path: "/api/m3d" };
