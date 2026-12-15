'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Makedoo Video Studio — module serveur de doublage
//
// Le téléphone n'envoie QUE la piste audio de la vidéo (pas la vidéo elle-même) :
//   POST /studio/upload  → reçoit l'audio, lance le doublage en tâche de fond
//   GET  /studio/status/:id, /studio/result/:id (audio AAC doublé), /studio/srt/:id[?lang=src], /studio/subs/:id (JSON)
// Étapes : audio → reconnaissance vocale (phrases + minutage) → traduction → voix de synthèse
//          → calage sur le minutage d'origine → (option : fond sonore d'origine atténué) → AAC.
// Le montage final (remplacement de la piste audio dans le MP4) est fait sur le téléphone.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

const ROOT = path.join(os.tmpdir(), 'makedoo-studio');
const MAX_UPLOAD = (Number(process.env.STUDIO_MAX_MB) || 400) * 1024 * 1024;
const MAX_DURATION = 4 * 3600;           // 4 h
const KEEP_MS = 3 * 3600 * 1000;         // résultats conservés 3 h
const SR = 16000;                                        // fréquence de travail (voix)
const MAX_LAG = +process.env.STUDIO_MAX_LAG || 2.5;     // retard toléré de la voix sur l'image (s)
const MAX_TEMPO = +process.env.STUDIO_MAX_TEMPO || 1.3;  // accélération maximale d'une phrase

// Voix Azure Neural : une femme (f) et un homme (m) par langue
const VOICES = {
  'fr-FR': { f: 'fr-FR-DeniseNeural', m: 'fr-FR-HenriNeural' },
  'en-US': { f: 'en-US-JennyNeural', m: 'en-US-GuyNeural' },
  'mk-MK': { f: 'mk-MK-MarijaNeural', m: 'mk-MK-AleksandarNeural' },
  'es-ES': { f: 'es-ES-ElviraNeural', m: 'es-ES-AlvaroNeural' },
  'de-DE': { f: 'de-DE-KatjaNeural', m: 'de-DE-ConradNeural' },
  'it-IT': { f: 'it-IT-ElsaNeural', m: 'it-IT-DiegoNeural' },
  'tr-TR': { f: 'tr-TR-EmelNeural', m: 'tr-TR-AhmetNeural' },
  'sq-AL': { f: 'sq-AL-AnilaNeural', m: 'sq-AL-IlirNeural' },
  'sr-RS': { f: 'sr-RS-SophieNeural', m: 'sr-RS-NicholasNeural' },
  'bg-BG': { f: 'bg-BG-KalinaNeural', m: 'bg-BG-BorislavNeural' },
  'el-GR': { f: 'el-GR-AthinaNeural', m: 'el-GR-NestorasNeural' },
  'pt-PT': { f: 'pt-PT-RaquelNeural', m: 'pt-PT-DuarteNeural' },
  'ro-RO': { f: 'ro-RO-AlinaNeural', m: 'ro-RO-EmilNeural' },
  'hu-HU': { f: 'hu-HU-NoemiNeural', m: 'hu-HU-TamasNeural' },
  'pl-PL': { f: 'pl-PL-AgnieszkaNeural', m: 'pl-PL-MarekNeural' },
  'nl-NL': { f: 'nl-NL-ColetteNeural', m: 'nl-NL-MaartenNeural' },
  'ru-RU': { f: 'ru-RU-SvetlanaNeural', m: 'ru-RU-DmitryNeural' },
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

async function withRetry(fn, tries = 3, delay = 800) {
  let last;
  for (let a = 0; a < tries; a++) {
    try { return await fn(); } catch (e) { last = e; if (a < tries - 1) await sleep(delay * (a + 1)); }
  }
  throw last;
}

// ── Découpage en phrases ─────────────────────────────────────────────────────
function splitSentences(text) {
  return String(text || '').split(/(?<=[.!?…。])\s+/).map((s) => s.trim()).filter(Boolean);
}

// words : [{w, s, e}] en secondes absolues → phrases {start, end, text}
function segmentsFromWords(words) {
  const out = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ start: cur[0].s, end: cur[cur.length - 1].e, text: cur.map((x) => x.w).join(' ') });
    cur = [];
  };
  for (const w of words) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      if (w.s - prev.e > 0.9 || w.e - cur[0].s > 14) flush();
    }
    cur.push(w);
    if (/[.!?…。]$/.test(w.w)) flush();
  }
  flush();
  // fusionne les phrases très courtes avec la suivante si elles se touchent
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    const next = out[i + 1];
    if (next && s.end - s.start < 1.2 && next.start - s.end < 0.6 && (next.end - s.start) < 14) {
      out[i + 1] = { start: s.start, end: next.end, text: s.text + ' ' + next.text };
    } else merged.push(s);
  }
  return merged;
}

// Sans minutage par mot : on répartit le temps du tronçon au prorata des caractères
function segmentsFromText(text, start, end) {
  const sents = splitSentences(text);
  if (!sents.length) return [];
  const total = sents.reduce((a, s) => a + s.length, 0) || 1;
  const out = [];
  let t = start;
  for (const s of sents) {
    const d = (end - start) * (s.length / total);
    out.push({ start: t, end: t + d, text: s });
    t += d;
  }
  return out;
}

function srtTime(t) {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), x = ms % 1000;
  const p = (n, k = 2) => String(n).padStart(k, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(x, 3)}`;
}
// Découpe un sous-titre trop long en plusieurs (≤ max caractères, 2 lignes), réparti au prorata des caractères
function splitCue(start, end, text, max = 84) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const lines2 = (t) => {
    if (t.length <= 42) return t;
    const w = t.split(' '); if (w.length < 2) return t;
    let best = 1, bd = 1e9, acc = 0;
    for (let i = 0; i < w.length - 1; i++) { acc += w[i].length + 1; const d = Math.abs(acc - t.length / 2); if (d < bd) { bd = d; best = i + 1; } }
    return w.slice(0, best).join(' ') + '\n' + w.slice(best).join(' ');
  };
  if (text.length <= max) return [{ s: start, e: end, t: lines2(text) }];
  const words = text.split(' '), parts = []; let cur = '';
  for (const w of words) { if (cur && (cur + ' ' + w).length > max) { parts.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w; }
  if (cur) parts.push(cur);
  const total = parts.reduce((a, p) => a + p.length, 0); let t0 = start;
  return parts.map((p) => { const d = (end - start) * p.length / total; const c = { s: t0, e: t0 + d, t: lines2(p) }; t0 += d; return c; });
}
function makeCues(items) {
  const out = [];
  for (const it of items) for (const c of splitCue(it.s, it.e, it.t)) out.push(c);
  out.sort((a, b) => a.s - b.s);
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    c.e = Math.max(c.e, c.s + 0.8);
    if (i + 1 < out.length) c.e = Math.min(c.e, out[i + 1].s - 0.02);
    if (c.e <= c.s) c.e = c.s + 0.1;
    c.s = Math.round(c.s * 1000) / 1000; c.e = Math.round(c.e * 1000) / 1000;
  }
  return out;
}
function cuesToSrt(cues) { return cues.map((c, i) => `${i + 1}\n${srtTime(c.s)} --> ${srtTime(c.e)}\n${c.t}\n`).join('\n'); }
function buildSrt(segs) {
  return segs.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.dub || s.text}\n`).join('\n');
}

// ── Module ───────────────────────────────────────────────────────────────────
module.exports = function registerStudio(app, deps) {
  const { ffmpegPath, pinOk } = deps;
  if (!ffmpegPath) throw new Error('studio: ffmpegPath manquant');
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(ROOT, { recursive: true });

  // Services externes (remplaçables dans les tests)
  const services = deps.services || {
    // renvoie [{text, words:[{w,s,e}]|null}] — s,e relatifs au début du tronçon
    async stt(base64, languageCode) {
      const r = await deps.fetch(`https://speech.googleapis.com/v1/speech:recognize?key=${deps.googleKey}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { encoding: 'LINEAR16', sampleRateHertz: SR, languageCode, enableAutomaticPunctuation: true, enableWordTimeOffsets: true, model: 'default' },
          audio: { content: base64 },
        }),
      });
      const data = await r.json();
      if (data.error) throw new Error(data.error.message);
      return (data.results || []).map((res) => {
        const alt = res.alternatives && res.alternatives[0];
        if (!alt) return null;
        const ws = (alt.words || []).map((w) => ({ w: w.word, s: parseFloat(w.startTime), e: parseFloat(w.endTime) }))
          .filter((w) => isFinite(w.s) && isFinite(w.e));
        return { text: alt.transcript || '', words: ws.length ? ws : null };
      }).filter((x) => x && x.text);
    },
    async translateBatch(texts, source, target) {
      const data = await deps.googleTranslate(texts, source, target);
      const t = data && data.data && data.data.translations;
      if (!t || t.length !== texts.length) throw new Error((data && data.error && data.error.message) || 'Échec traduction');
      return t.map((x) => x.translatedText);
    },
    // renvoie un Buffer mp3
    async tts(text, languageCode, voice, st) {
      st = st || {};
      const note = (m) => { st.errors = st.errors || []; if (st.errors.length < 4 && !st.errors.includes(m)) st.errors.push(m); };
      if (deps.azureKey) {
        try { const b = Buffer.from(await deps.azureTTS(esc(text), languageCode, 1, voice), 'base64'); st.azure = (st.azure || 0) + 1; return b; } catch (e) { note(`Azure ${voice} : ${e.message}`); }
        const fallback = deps.AZURE_VOICES && deps.AZURE_VOICES[languageCode];
        if (fallback && fallback !== voice) {
          try { const b = Buffer.from(await deps.azureTTS(esc(text), languageCode, 1, fallback), 'base64'); st.azureFallback = (st.azureFallback || 0) + 1; return b; } catch (e) { note(`Azure ${fallback} : ${e.message}`); }
        }
      }
      st.google = (st.google || 0) + 1;
      return Buffer.from(await deps.googleTTS(text, languageCode, 1), 'base64');
    },
  };

  // ── ffmpeg ────────────────────────────────────────────────────────────────
  async function ffprobeDuration(file) {
    let stderr = '';
    try { stderr = (await execFileAsync(ffmpegPath, ['-i', file, '-f', 'null', '-'], { maxBuffer: 1 << 26 })).stderr || ''; }
    catch (e) { stderr = e.stderr || ''; }
    // dernière valeur « time= » = durée réellement décodée
    const m = [...String(stderr).matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)].pop();
    if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
    const d = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    return d ? (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]) : 0;
  }
  async function detectSilences(wav) {
    let stderr = '';
    try { stderr = (await execFileAsync(ffmpegPath, ['-i', wav, '-af', 'silencedetect=noise=-32dB:d=0.35', '-f', 'null', '-'], { maxBuffer: 1 << 27 })).stderr || ''; }
    catch (e) { stderr = e.stderr || ''; }
    const st = [...stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map((m) => parseFloat(m[1]));
    const en = [...stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => parseFloat(m[1]));
    const out = [];
    for (let i = 0; i < Math.min(st.length, en.length); i++) out.push((st[i] + en[i]) / 2);
    return out;
  }
  function boundaries(duration, silences, target = 40, drift = 12) {
    const b = [];
    let cur = 0;
    while (cur < duration - 0.05) {
      const ideal = cur + target;
      if (ideal >= duration) { b.push({ start: cur, end: duration }); break; }
      let best = null, bd = Infinity;
      for (const m of silences) { if (m <= cur + 8) continue; const d = Math.abs(m - ideal); if (d < bd && d <= drift) { bd = d; best = m; } }
      const cut = best !== null ? best : ideal;
      b.push({ start: cur, end: cut });
      cur = cut;
    }
    return b.length ? b : [{ start: 0, end: duration }];
  }
  async function decodeMp3(file, tempo) {
    const args = ['-v', 'error', '-i', file];
    if (tempo && tempo > 1.001) args.push('-af', `atempo=${tempo.toFixed(3)}`);
    args.push('-ac', '1', '-ar', String(SR), '-f', 's16le', '-');
    const { stdout } = await execFileAsync(ffmpegPath, args, { encoding: 'buffer', maxBuffer: 1 << 28 });
    return stdout;
  }

  // ── Tâches ────────────────────────────────────────────────────────────────
  const jobs = new Map();
  let current = null;

  function setStep(job, state, pct, msg) {
    job.state = state; job.pct = Math.max(job.pct || 0, Math.min(100, Math.round(pct))); job.msg = msg || '';
    job.updated = Date.now();
  }
  const canceled = (job) => { if (job.cancel) throw new Error('Annulé'); };

  async function runJob(job) {
    const dir = job.dir;
    try {
      setStep(job, 'analyzing', 1, 'Analyse de la piste audio');
      const wav = path.join(dir, 'orig16.wav');
      await execFileAsync(ffmpegPath, ['-y', '-i', job.inPath, '-vn', '-ac', '1', '-ar', String(SR), '-f', 'wav', wav], { maxBuffer: 1 << 26 });
      const duration = await ffprobeDuration(wav);
      if (!duration) throw new Error('Piste audio illisible');
      if (duration > MAX_DURATION) throw new Error('Vidéo trop longue (maximum 4 heures)');
      job.duration = duration;
      const sil = await detectSilences(wav);
      const bounds = boundaries(duration, sil);
      canceled(job);

      // 1. Reconnaissance vocale, tronçon par tronçon
      setStep(job, 'stt', 3, 'Reconnaissance de la parole');
      const perChunk = new Array(bounds.length);
      let done = 0;
      await pool(bounds.map((b, i) => ({ b, i })), 3, async ({ b, i }) => {
        canceled(job);
        const cp = path.join(dir, `c${i}.wav`);
        await execFileAsync(ffmpegPath, ['-y', '-i', wav, '-ss', String(b.start), '-t', String(Math.max(0.2, b.end - b.start)), '-ac', '1', '-ar', String(SR), '-f', 'wav', cp], { maxBuffer: 1 << 24 });
        const b64 = fs.readFileSync(cp).toString('base64');
        fs.unlink(cp, () => {});
        const results = await withRetry(() => services.stt(b64, job.src), 3);
        let segs = [];
        const allWords = [];
        let haveWords = results.length > 0;
        for (const r of results) { if (r.words) r.words.forEach((w) => allWords.push({ w: w.w, s: w.s + b.start, e: w.e + b.start })); else haveWords = false; }
        if (haveWords && allWords.length) segs = segmentsFromWords(allWords);
        else segs = segmentsFromText(results.map((r) => r.text).join(' '), b.start, b.end);
        perChunk[i] = segs;
        done++;
        setStep(job, 'stt', 3 + 32 * done / bounds.length, `Reconnaissance de la parole ${done}/${bounds.length}`);
      });
      let segs = [].concat(...perChunk).filter((s) => s.text && s.text.trim());
      segs.sort((a, b) => a.start - b.start);
      if (!segs.length) throw new Error('Aucune parole détectée dans cette vidéo');
      job.segments = segs.length;

      // 2. Traduction (par lots)
      canceled(job);
      setStep(job, 'translate', 36, 'Traduction');
      const srcShort = job.src.slice(0, 2), dstShort = job.dst.slice(0, 2);
      const batches = [];
      for (let i = 0; i < segs.length; i += 25) batches.push(segs.slice(i, i + 25));
      let bdone = 0;
      await pool(batches, 2, async (batch) => {
        canceled(job);
        const tr = srcShort === dstShort ? batch.map((s) => s.text) : await withRetry(() => services.translateBatch(batch.map((s) => s.text), srcShort, dstShort), 3, 1500);
        batch.forEach((s, k) => { s.dub = tr[k]; });
        bdone++;
        setStep(job, 'translate', 36 + 9 * bdone / batches.length, `Traduction ${bdone}/${batches.length}`);
      });
      job.srt = buildSrt(segs);

      // Mode « sous-titres seuls » : pas de voix de synthèse ; le téléphone ajoute les sous-titres à la vidéo d'origine
      if (job.mode === 'subs') {
        job.cues = {
          src: makeCues(segs.map((x) => ({ s: x.start, e: x.end, t: x.text }))),
          dst: makeCues(segs.map((x) => ({ s: x.start, e: x.end, t: x.dub || x.text }))),
        };
        job.srt = cuesToSrt(job.cues.dst); job.srtSrc = cuesToSrt(job.cues.src);
        for (const f of [wav, job.inPath]) fs.unlink(f, () => {});
        setStep(job, 'done', 100, 'Terminé');
        return;
      }

      // 3. Voix de synthèse
      const voice = (VOICES[job.dst] || {})[job.gender] || (deps.AZURE_VOICES && deps.AZURE_VOICES[job.dst]);
      let ttsDone = 0, fails = 0;
      job.diag = { voice: voice || null, lang: job.dst, azure: 0, azureFallback: 0, google: 0, errors: [],
        sample: segs.length ? { src: String(segs[0].text || '').slice(0, 70), dst: String(segs[0].dub || '').slice(0, 70) } : null };
      console.log(`🎬 Studio ${job.id} : voix ${voice} (${job.dst}), exemple : « ${job.diag.sample && job.diag.sample.dst} »`);
      setStep(job, 'tts', 46, 'Voix de synthèse');
      await pool(segs, 3, async (s, i) => {
        canceled(job);
        try {
          const mp3 = await withRetry(() => services.tts(s.dub, job.dst, voice, job.diag), 3, 1000);
          const f = path.join(dir, `t${i}.mp3`);
          fs.writeFileSync(f, mp3);
          s.mp3 = f;
        } catch (e) { fails++; s.mp3 = null; }
        ttsDone++;
        if (ttsDone % 5 === 0 || ttsDone === segs.length) setStep(job, 'tts', 46 + 38 * ttsDone / segs.length, `Voix de synthèse ${ttsDone}/${segs.length}`);
      });
      if (fails > segs.length * 0.2) throw new Error(`Synthèse vocale en échec (${fails}/${segs.length} phrases)`);
      job.fails = fails;
      console.log(`🎬 Studio ${job.id} : synthèse terminée — Azure ${job.diag.azure}, voix de repli ${job.diag.azureFallback}, Google ${job.diag.google}, échecs ${fails}${job.diag.errors.length ? ' | ' + job.diag.errors.join(' ; ') : ''}`);

      // 4. Calage sur le minutage d'origine
      canceled(job);
      setStep(job, 'mixing', 85, 'Calage de la voix sur la vidéo');
      const total = Math.ceil((duration + 90) * SR);
      const mix = new Int16Array(total);
      let cursor = 0;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (!s.mp3) continue;
        canceled(job);
        let pcm = await decodeMp3(s.mp3);
        let dur = pcm.length / 2 / SR;
        const nextStart = i + 1 < segs.length ? segs[i + 1].start : duration + 3;
        // Placement « élastique » : la phrase démarre à son instant d'origine, ou juste après la précédente si celle-ci
        // a débordé. Un retard (MAX_LAG) est toléré et se résorbe dans les pauses suivantes ; on n'accélère que si
        // même ce retard ne suffit pas, et jamais au-delà de MAX_TEMPO (voix plus naturelle, moins de « débit pressé »).
        const pos = Math.max(s.start, cursor);
        const avail = Math.max(0.6, nextStart - pos + MAX_LAG - 0.1);
        if (dur > avail * 1.02) {
          const tempo = Math.min(MAX_TEMPO, dur / avail);
          pcm = await decodeMp3(s.mp3, tempo);
          dur = pcm.length / 2 / SR;
        }
        const off = Math.round(pos * SR);
        const n = Math.min(pcm.length / 2, total - off);
        for (let k = 0; k < n; k++) {
          const v = mix[off + k] + pcm.readInt16LE(k * 2);
          mix[off + k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
        s.ds = pos; s.de = pos + dur;
        cursor = pos + dur + 0.15;
        fs.unlink(s.mp3, () => {});
        if (i % 20 === 0) setStep(job, 'mixing', 85 + 8 * i / segs.length, 'Calage de la voix sur la vidéo');
      }
      // Sous-titres : langue d'origine (minutage d'origine) et langue doublée (minutage réel de la voix)
      job.cues = {
        src: makeCues(segs.map((x) => ({ s: x.start, e: x.end, t: x.text }))),
        dst: makeCues(segs.map((x) => ({ s: x.ds != null ? x.ds : x.start, e: x.de != null ? x.de : x.end, t: x.dub || x.text }))),
      };
      job.srt = cuesToSrt(job.cues.dst); job.srtSrc = cuesToSrt(job.cues.src);
      const rawPath = path.join(dir, 'dub.raw');
      fs.writeFileSync(rawPath, Buffer.from(mix.buffer, 0, Math.ceil(duration * SR) * 2));

      // 5. Encodage AAC (ADTS), avec ou sans le fond sonore d'origine
      setStep(job, 'mixing', 94, 'Encodage audio');
      const out = path.join(dir, 'dub.aac');
      const rawIn = ['-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', rawPath];
      let args;
      if (job.bg) {
        args = ['-y', '-i', job.inPath, ...rawIn, '-filter_complex',
          '[0:a:0]aresample=44100,aformat=channel_layouts=mono,volume=0.16[a0];[1:a]aresample=44100,aformat=channel_layouts=mono[a1];[a0][a1]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95[a]',
          '-map', '[a]', '-t', String(duration), '-c:a', 'aac', '-b:a', '96k', '-ar', '44100', '-ac', '1', '-f', 'adts', out];
      } else {
        args = ['-y', ...rawIn, '-af', 'aresample=44100', '-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '1', '-f', 'adts', out];
      }
      await execFileAsync(ffmpegPath, args, { maxBuffer: 1 << 26 });
      for (const f of [rawPath, wav, job.inPath]) fs.unlink(f, () => {});
      job.outPath = out;
      job.outBytes = fs.statSync(out).size;
      setStep(job, 'done', 100, 'Terminé');
    } catch (e) {
      job.state = job.cancel ? 'canceled' : 'error';
      job.error = job.cancel ? 'Annulé' : (e && e.message) || String(e);
      job.updated = Date.now();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    } finally {
      if (current === job) current = null;
    }
  }

  setInterval(() => {
    const now = Date.now();
    for (const [id, j] of jobs) {
      if (now - j.created > KEEP_MS && j !== current) { try { fs.rmSync(j.dir, { recursive: true, force: true }); } catch (e) {} jobs.delete(id); }
    }
  }, 10 * 60 * 1000).unref();

  const pinHeader = (req) => String((req.headers && req.headers['x-studio-pin']) || '');

  app.post('/studio/check', (req, res) => {
    if (!pinOk((req.body || {}).pin)) return res.status(403).json({ error: 'PIN incorrect' });
    res.json({ ok: true, maxMb: Math.round(MAX_UPLOAD / 1048576), busy: !!current, voices: Object.keys(VOICES) });
  });

  app.post('/studio/upload', (req, res) => {
    if (!pinOk(pinHeader(req))) { req.resume(); return res.status(403).json({ error: 'PIN incorrect' }); }
    if (current) { req.resume(); return res.status(429).json({ error: 'Un doublage est déjà en cours sur le serveur. Réessayez dans quelques minutes.' }); }
    const q = req.query || {};
    const src = String(q.src || ''), dst = String(q.dst || '');
    const ok = (c) => /^[a-z]{2,3}-[A-Z]{2}$/.test(c);
    if (!ok(src) || !ok(dst)) { req.resume(); return res.status(400).json({ error: 'Langues invalides' }); }
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_UPLOAD) { req.resume(); return res.status(413).json({ error: `Fichier audio trop volumineux (maximum ${Math.round(MAX_UPLOAD / 1048576)} Mo)` }); }
    const id = crypto.randomUUID();
    const dir = path.join(ROOT, id);
    fs.mkdirSync(dir, { recursive: true });
    const job = {
      id, dir, src, dst, gender: q.gender === 'm' ? 'm' : 'f', bg: q.bg === '1', mode: q.mode === 'subs' ? 'subs' : 'dub',
      inPath: path.join(dir, 'input.bin'), created: Date.now(), updated: Date.now(),
      state: 'receiving', pct: 0, msg: 'Réception', cancel: false,
    };
    jobs.set(id, job);
    current = job;
    let bytes = 0, aborted = false;
    const ws = fs.createWriteStream(job.inPath);
    const fail = (code, msg) => {
      if (aborted) return; aborted = true;
      try { ws.destroy(); } catch (e) {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
      jobs.delete(id); if (current === job) current = null;
      if (!res.headersSent) res.status(code).json({ error: msg });
    };
    req.on('data', (c) => { bytes += c.length; if (bytes > MAX_UPLOAD) { req.unpipe(ws); fail(413, `Fichier audio trop volumineux (maximum ${Math.round(MAX_UPLOAD / 1048576)} Mo)`); req.resume(); } });
    req.on('aborted', () => fail(499, 'Envoi interrompu'));
    req.on('error', () => fail(400, 'Erreur de réception'));
    ws.on('error', () => fail(500, 'Erreur d\'écriture sur le serveur'));
    ws.on('finish', () => {
      if (aborted) return;
      if (!bytes) return fail(400, 'Fichier vide');
      res.json({ id });
      runJob(job);
    });
    req.pipe(ws);
  });

  const getJob = (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) { res.status(404).json({ error: 'Doublage introuvable ou expiré' }); return null; }
    return job;
  };

  app.get('/studio/status/:id', (req, res) => {
    const job = getJob(req, res); if (!job) return;
    res.json({
      id: job.id, mode: job.mode, state: job.state, pct: job.pct, msg: job.msg, error: job.error || null, diag: job.diag || null,
      duration: job.duration || null, segments: job.segments || 0, fails: job.fails || 0,
      outBytes: job.outBytes || 0,
    });
  });

  app.get('/studio/result/:id', (req, res) => {
    const job = getJob(req, res); if (!job) return;
    if (job.state !== 'done' || !fs.existsSync(job.outPath)) return res.status(409).json({ error: 'Pas encore prêt' });
    res.sendFile(job.outPath, { headers: { 'Content-Type': 'audio/aac', 'Cache-Control': 'no-store' } });
  });

  app.get('/studio/srt/:id', (req, res) => {
    const job = getJob(req, res); if (!job) return;
    const src = (req.query || {}).lang === 'src';
    const body = src ? job.srtSrc : job.srt;
    if (!body) return res.status(409).json({ error: 'Pas encore prêt' });
    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${src ? 'original' : 'doublage'}.srt"`);
    res.end(body);
  });

  // Sous-titres en JSON (insérés dans la vidéo par le téléphone) : { src:[{s,e,t}], dst:[{s,e,t}] }
  app.get('/studio/subs/:id', (req, res) => {
    const job = getJob(req, res); if (!job) return;
    if (!job.cues) return res.status(409).json({ error: 'Pas encore prêt' });
    res.setHeader('Cache-Control', 'no-store');
    res.json(job.cues);
  });

  app.post('/studio/cancel/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.json({ ok: true });
    if (!pinOk((req.body || {}).pin)) return res.status(403).json({ error: 'PIN incorrect' });
    job.cancel = true;
    if (job.state === 'done' || job.state === 'error') { try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (e) {} jobs.delete(job.id); }
    res.json({ ok: true });
  });
};

module.exports.segmentsFromWords = segmentsFromWords;
module.exports.segmentsFromText = segmentsFromText;
module.exports.splitSentences = splitSentences;
module.exports.buildSrt = buildSrt;
module.exports.makeCues = makeCues;
module.exports.cuesToSrt = cuesToSrt;
module.exports.VOICES = VOICES;
