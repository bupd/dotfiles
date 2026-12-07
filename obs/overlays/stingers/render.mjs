#!/usr/bin/env node
// Usage: node stingers/render.mjs [id ...]      (no ids = the transitions marked pick in transitions.html)
// Needs chromium, ffmpeg with libvpx-vp9 + libopus, node 22+. Writes stingers/<id>.webm (1080p60 VP9 alpha + Opus).
//
// How: headless Chromium opens ../transitions.html, draws every frame with
// window.STINGERS.render and renders the sound with STINGERS.audio.renderOffline,
// both come back over the DevTools protocol, ffmpeg muxes them.
// Env: CHROMIUM=path to browser, STINGER_TMP=where the PNG frames go (default: system temp), KEEP=1 keeps them.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const page = pathToFileURL(resolve(here, "..", "transitions.html")).href + "#freeze";
const work = mkdtempSync(join(process.env.STINGER_TMP || tmpdir(), "stingers-"));
const SR = 48000;

const chrome = spawn(process.env.CHROMIUM || "chromium", ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + join(work, "profile"),
  "--no-first-run", "--mute-audio", "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const done = code => { chrome.kill(); if (!process.env.KEEP) rmSync(work, { recursive: true, force: true }); process.exit(code); };
try {
  const wsUrl = await new Promise((res, rej) => {
    let b = ""; chrome.stderr.on("data", d => { b += d; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
    chrome.on("error", rej); setTimeout(() => rej(new Error("chromium did not open a DevTools port\n" + b)), 20000);
  });
  const ws = new WebSocket(wsUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pend = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data), p = pend.get(m.id); if (!p) return; pend.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = ++seq; pend.set(id, [res, rej]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const ev = async expr => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Page.enable", {}, sessionId);
  await send("Page.navigate", { url: page }, sessionId);
  for (let i = 0; !(await ev("!!(window.STINGERS && window.STINGERS.audio)").catch(() => false)); i++) { if (i > 100) throw new Error("page did not load: " + page); await new Promise(r => setTimeout(r, 100)); }

  const table = JSON.parse(await ev("JSON.stringify(STINGERS.TRANSITIONS.map(t => ({ id: t.id, dur: t.dur, cut: t.cut, pick: !!t.pick, tail: STINGERS.audio.tail(t.id) })))"));
  const fps = await ev("STINGERS.FPS");
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : table.filter(t => t.pick).map(t => t.id);
  await ev("window.__cv = Object.assign(document.createElement('canvas'), { width: STINGERS.W, height: STINGERS.H }); window.__cx = __cv.getContext('2d'); 1");
  const rows = [];
  for (const id of ids) {
    const tr = table.find(t => t.id === id); if (!tr) throw new Error("unknown transition id: " + id);
    const dir = join(work, id); mkdirSync(dir);
    /* frames run past dur, transparent, until the sound's tail is over */
    const frames = Math.ceil((tr.dur + tr.tail) * fps / 1000);
    for (let k = 0; k < frames; k++) {
      const url = await ev(`STINGERS.render(${JSON.stringify(id)}, __cx, ${k} * 1000 / ${fps}, 1); __cv.toDataURL("image/png")`);
      writeFileSync(join(dir, "f" + String(k).padStart(5, "0") + ".png"), Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
      if (k % 20 === 0) process.stderr.write(`\r${id}: frame ${k + 1}/${frames} `);
    }
    /* sound: interleaved float32 from the same code path the gallery plays */
    const b64 = await ev(`STINGERS.audio.renderOffline(${JSON.stringify(id)}, ${SR}).then(b => { const n = b.length, c = b.numberOfChannels, a = new Float32Array(n * c);
      for (let ch = 0; ch < c; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < n; i++) a[i * c + ch] = d[i]; }
      const u = new Uint8Array(a.buffer); let s = ""; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return c + "," + btoa(s); })`);
    const ch = +b64.slice(0, b64.indexOf(",")), pcm = Buffer.from(b64.slice(b64.indexOf(",") + 1), "base64"), hd = Buffer.alloc(44);
    hd.write("RIFF", 0); hd.writeUInt32LE(36 + pcm.length, 4); hd.write("WAVEfmt ", 8); hd.writeUInt32LE(16, 16); hd.writeUInt16LE(3, 20); hd.writeUInt16LE(ch, 22);
    hd.writeUInt32LE(SR, 24); hd.writeUInt32LE(SR * ch * 4, 28); hd.writeUInt16LE(ch * 4, 32); hd.writeUInt16LE(32, 34); hd.write("data", 36); hd.writeUInt32LE(pcm.length, 40);
    writeFileSync(join(dir, "audio.wav"), Buffer.concat([hd, pcm]));
    process.stderr.write(`\r${id}: encoding ${frames} frames            \n`);
    const out = join(here, id + ".webm");
    const ff = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-framerate", String(fps), "-i", join(dir, "f%05d.png"), "-i", join(dir, "audio.wav"),
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-crf", "24", "-b:v", "0", "-auto-alt-ref", "0", "-row-mt", "1", "-g", String(fps), "-metadata:s:v:0", "alpha_mode=1",
      "-c:a", "libopus", "-b:a", "160k", out], { stdio: "inherit" });
    if (ff.status !== 0) throw new Error("ffmpeg failed for " + id);
    rows.push({ file: out, kB: Math.round(statSync(out).size / 1024), frames, seconds: +(frames / fps).toFixed(3), "OBS transition point (ms)": tr.cut });
  }
  console.table(rows);
  ws.close(); done(0);
} catch (e) { console.error("\n" + (e.stack || e)); done(1); }
