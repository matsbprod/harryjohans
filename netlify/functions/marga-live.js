// netlify/functions/marga-live.js
// Skärmdelning i projektplaneraren: kopplar ihop den som delar med tittarna (WebRTC-signalering).
// Själva bilden går direkt mellan webbläsarna — här byts bara anslutningsuppgifter (SDP).
//
//   GET  /api/marga-live                       → { live, name, startedAt }   (för knappen "Titta")
//   GET  /api/marga-live?ice=1                 → { iceServers }  korttidsuppgifter till Cloudflares TURN-relä,
//        som tar bilden via Cloudflare när en brandvägg stoppar direktanslutningen (port 443/TLS fungerar nästan överallt).
//        Kräver CF_TURN_KEY_ID och CF_TURN_API_TOKEN; utan dem används bara STUN (som förut).
//   POST /api/marga-live { op, ... }
//        start      { hostId, name }            den som delar börjar
//        hostPoll   { hostId }                  → { viewers: [{ vid, name, answer }] }   (håller delningen vid liv)
//        offer      { hostId, vid, sdp }        erbjudande till en tittare
//        stop       { hostId }
//        join       { vid, name }               en tittare ansluter
//        viewerPoll { vid }                     → { offer } / { ended }
//        answer     { vid, sdp }
//        leave      { vid }
// Kräver MARGA_PASSWORD (samma lösenord som projektplaneraren).

import { getStore } from "@netlify/blobs";

const HOST_TIMEOUT = 25000;     // ingen kontakt från den som delar på 25 s → delningen räknas som avslutad
const VIEWER_TIMEOUT = 20000;
const MAX_VIEWERS = 8;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Marga-Password",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors });
const store = () => getStore({ name: "marga-live", consistency: "strong" });
const okId = s => typeof s === "string" && /^[a-z0-9-]{6,64}$/i.test(s);
const clean = s => String(s || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60);

async function room(st) {
  const r = await st.get("room", { type: "json" });
  if (!r || Date.now() - (r.beat || 0) > HOST_TIMEOUT) return null;
  return r;
}

export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.headers.get("x-marga-password") !== process.env.MARGA_PASSWORD) return json({ error: "Unauthorized" }, 401);
  const st = store();

  if (req.method === "GET" && new URL(req.url).searchParams.get("ice")) {
    const keyId = process.env.CF_TURN_KEY_ID, tok = process.env.CF_TURN_API_TOKEN;
    if (!keyId || !tok) return json({ iceServers: null, turn: false });
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
        method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ ttl: 6 * 3600 }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return json({ iceServers: null, turn: false, error: `Cloudflare TURN: HTTP ${r.status}` });
      let list = Array.isArray(d.iceServers) ? d.iceServers : d.iceServers ? [d.iceServers] : [];
      // port 53 blockeras av webbläsare och ger bara fördröjning — ta bort den
      list = list.map(s => ({ ...s, urls: [].concat(s.urls || []).filter(u => !/:53(\?|$)/.test(u)) })).filter(s => s.urls.length);
      return json({ iceServers: list, turn: list.some(s => s.urls.some(u => /^turns?:/.test(u))) });
    } catch (e) {
      return json({ iceServers: null, turn: false, error: e.message });
    }
  }
  if (req.method === "GET") {
    const r = await room(st);
    return json(r ? { live: true, name: r.name, startedAt: r.startedAt } : { live: false });
  }
  if (req.method !== "POST") return json({ error: "Metoden stöds inte" }, 405);
  const b = await req.json().catch(() => ({}));
  const now = Date.now();

  switch (b.op) {
    case "start": {
      if (!okId(b.hostId)) return json({ error: "Ogiltigt id" }, 400);
      const r = await room(st);
      if (r && r.hostId !== b.hostId) return json({ error: `${r.name} delar redan sin skärm` }, 409);
      // städa bort gamla tittare och erbjudanden
      for (const prefix of ["viewer/", "offer/"]) {
        const { blobs } = await st.list({ prefix });
        await Promise.all(blobs.map(x => st.delete(x.key)));
      }
      await st.setJSON("room", { hostId: b.hostId, name: clean(b.name) || "Någon", startedAt: new Date().toISOString(), beat: now });
      return json({ ok: true });
    }
    case "hostPoll": {
      const r = await st.get("room", { type: "json" });
      if (!r || r.hostId !== b.hostId) return json({ ended: true });
      r.beat = now;
      await st.setJSON("room", r);
      const { blobs } = await st.list({ prefix: "viewer/" });
      const viewers = [];
      for (const x of blobs) {
        const v = await st.get(x.key, { type: "json" });
        if (!v || now - (v.beat || 0) > VIEWER_TIMEOUT) { await st.delete(x.key); await st.delete("offer/" + x.key.slice(7)); continue; }
        viewers.push({ vid: v.vid, name: v.name, answer: v.answer || null });
      }
      return json({ viewers });
    }
    case "offer": {
      const r = await st.get("room", { type: "json" });
      if (!r || r.hostId !== b.hostId || !okId(b.vid) || !b.sdp) return json({ error: "Ogiltigt" }, 400);
      await st.setJSON("offer/" + b.vid, { sdp: String(b.sdp).slice(0, 100000), at: now });
      return json({ ok: true });
    }
    case "stop": {
      const r = await st.get("room", { type: "json" });
      if (r && r.hostId === b.hostId) await st.delete("room");
      return json({ ok: true });
    }
    case "join": {
      if (!okId(b.vid)) return json({ error: "Ogiltigt id" }, 400);
      const r = await room(st);
      if (!r) return json({ ended: true });
      const { blobs } = await st.list({ prefix: "viewer/" });
      if (blobs.length >= MAX_VIEWERS) return json({ error: `Max ${MAX_VIEWERS} tittare samtidigt` }, 429);
      await st.setJSON("viewer/" + b.vid, { vid: b.vid, name: clean(b.name) || "Tittare", beat: now, answer: null });
      return json({ ok: true, name: r.name });
    }
    case "viewerPoll": {
      if (!okId(b.vid)) return json({ error: "Ogiltigt id" }, 400);
      const r = await room(st);
      if (!r) return json({ ended: true });
      const v = await st.get("viewer/" + b.vid, { type: "json" });
      if (!v) return json({ gone: true });
      v.beat = now;
      await st.setJSON("viewer/" + b.vid, v);
      const o = await st.get("offer/" + b.vid, { type: "json" });
      return json({ offer: o ? o.sdp : null, name: r.name });
    }
    case "answer": {
      if (!okId(b.vid) || !b.sdp) return json({ error: "Ogiltigt" }, 400);
      const v = await st.get("viewer/" + b.vid, { type: "json" });
      if (!v) return json({ gone: true });
      v.answer = String(b.sdp).slice(0, 100000); v.beat = now;
      await st.setJSON("viewer/" + b.vid, v);
      return json({ ok: true });
    }
    case "leave": {
      if (okId(b.vid)) { await st.delete("viewer/" + b.vid); await st.delete("offer/" + b.vid); }
      return json({ ok: true });
    }
  }
  return json({ error: "Okänd åtgärd" }, 400);
}

export const config = { path: "/api/marga-live" };
