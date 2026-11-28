// ============================================================================
// Baseline dash.js pour le banc d'essai (iteration 4).
// ----------------------------------------------------------------------------
// Ce lecteur n'utilise PAS nos strategies : il sert de reference ("baseline")
// face a throughput/bba/bola/mpc. Il reutilise le collecteur de telemetry pour
// que les memes metriques (QoE, demarrage, rebuffering, switches) soient
// comparees cote a cote dans results/.
//
// Le score QoE recalcule ici est volontairement IDENTIQUE a client/src/telemetry/
// qoe.ts (modele lineaire de Yin et al.) : seule la source des decisions change.
// ============================================================================
(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const mpdPath = params.get('video') || '/content/dash/stream.mpd';
  const base = (params.get('base') || location.origin).replace(/\/$/, '');
  const mpdUrl = new URL(mpdPath, base + '/').href;
  const runId = params.get('run') || 'dashjs-local';
  const scenario = params.get('scenario') || 'baseline';
  const targetBuffer = Number(params.get('buffer') || 30);

  const video = document.getElementById('video');
  const status = document.getElementById('bench-status');
  const log = document.getElementById('bench-log');
  const stopButton = document.getElementById('btn-stop');

  const logs = [];
  function note(message) {
    logs.push(`${new Date().toISOString()} ${message}`);
    log.textContent = logs.slice(-30).join('\n');
  }

  if (typeof dashjs === 'undefined') {
    status.textContent = 'dash.js absent : copier dash.all.min.js dans /app/bench/vendor/ (voir scripts/bench/README.md).';
    return;
  }

  // --- Telemetry : une session, un lot d'evenements, une cloture -------------
  let sessionId = null;
  const events = [];
  function record(type, payload) {
    events.push({ ts: Date.now(), type, payload });
  }

  async function createSession() {
    const res = await fetch('/api/v1/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        algo: 'dashjs',
        scenario,
        runId,
        video: mpdUrl,
        baseUrl: base,
        userAgent: navigator.userAgent,
        href: location.href,
      }),
    });
    if (!res.ok) throw new Error(`creation de session impossible (HTTP ${res.status})`);
    sessionId = (await res.json()).id;
    note(`session ${sessionId.slice(0, 8)}`);
  }

  async function flushEvents() {
    if (!sessionId || !events.length) return;
    const batch = events.splice(0, events.length);
    await fetch(`/api/v1/sessions/${sessionId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: batch }),
      keepalive: true,
    });
  }

  // --- QoE : meme formulation que QoeTracker (client/src/telemetry/qoe.ts) ---
  const qualities = [];
  let switchMagnitude = 0;
  let rebufferSeconds = 0;
  let switchCount = 0;
  let rebufferCount = 0;
  let ladder = [300, 4000];
  const SEGMENT_SECONDS = 2;

  function qualityOf(bitrateKbps) {
    const min = ladder[0] ?? 100;
    const max = ladder[ladder.length - 1] ?? min * 10;
    if (bitrateKbps <= min) return 1;
    if (bitrateKbps >= max) return 5;
    return 1 + (4 * Math.log(bitrateKbps / min)) / Math.log(max / min);
  }

  function noteSegment(bitrateKbps) {
    const q = qualityOf(bitrateKbps);
    const previous = qualities.length ? qualities[qualities.length - 1] : null;
    if (previous !== null) {
      switchMagnitude += Math.abs(q - previous);
      if (q !== previous) {
        switchCount++;
        record('switch', { fromKbps: null, toKbps: Math.round(bitrateKbps) });
      }
    }
    qualities.push(q);
    record('segment', {
      track: 'video',
      bitrateKbps: Math.round(bitrateKbps),
      segmentDuration: SEGMENT_SECONDS * 1000,
    });
  }

  function qoeSnapshot() {
    const n = qualities.length;
    const meanQuality = n ? qualities.reduce((a, b) => a + b, 0) / n : 0;
    const playedSeconds = n * SEGMENT_SECONDS;
    const rebufferPenalty = playedSeconds > 0 ? 5 * (rebufferSeconds / playedSeconds) : 0;
    const switchPenalty = n > 0 ? (0.1 * switchMagnitude / n) * 2 : 0;
    return {
      meanQuality: Number(meanQuality.toFixed(3)),
      switchPenalty: Number(switchPenalty.toFixed(3)),
      rebufferPenalty: Number(rebufferPenalty.toFixed(3)),
      qoeLinear: Number(Math.max(0, meanQuality - switchPenalty - rebufferPenalty).toFixed(3)),
      segmentsPlayed: n,
      playedSeconds: Number(playedSeconds.toFixed(1)),
      rebufferSeconds: Number(rebufferSeconds.toFixed(2)),
      switchCount,
    };
  }

  // --- Lecture ---------------------------------------------------------------
  const startedAt = performance.now();
  let firstFrameMs = null;
  let stallStart = null;
  let ended = false;
  let currentKbps = 0;
  let sampler = null;

  async function finish() {
    if (ended) return;
    ended = true;
    if (sampler) clearInterval(sampler);
    if (stallStart !== null) {
      rebufferSeconds += (performance.now() - stallStart) / 1000;
      rebufferCount++;
      stallStart = null;
    }
    const qoe = qoeSnapshot();
    record('qoe', qoe);
    await flushEvents();
    if (sessionId) {
      await fetch(`/api/v1/sessions/${sessionId}/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          qoe,
          playback: {
            startupMs: firstFrameMs,
            rebufferCount,
            rebufferTotalMs: Math.round(rebufferSeconds * 1000),
          },
          algo: 'dashjs',
        }),
        keepalive: true,
      });
    }
    document.title = 'BENCH:DONE';
    status.textContent = `Termine — QoE ${qoe.qoeLinear}/5`;
    note(`fin : QoE ${qoe.qoeLinear}, segments ${qoe.segmentsPlayed}`);
  }

  video.addEventListener('playing', () => {
    if (firstFrameMs === null) {
      firstFrameMs = Math.round(performance.now() - startedAt);
      record('startup', { delayMs: firstFrameMs });
      note(`premiere image : ${firstFrameMs} ms`);
    }
    if (stallStart !== null) {
      const durationMs = performance.now() - stallStart;
      rebufferSeconds += durationMs / 1000;
      record('rebuffer', { durationMs });
      stallStart = null;
    }
  });

  video.addEventListener('waiting', () => {
    if (stallStart === null) stallStart = performance.now();
  });

  video.addEventListener('ended', () => { void finish(); });
  stopButton.addEventListener('click', () => { void finish(); });

  (async () => {
    try {
      await createSession();
      const player = dashjs.MediaPlayer().create();
      // Pas de panneau de debug : on veut le meme affichage que le lecteur maison.
      player.updateSettings({
        streaming: {
          buffer: {
            bufferGoal: targetBuffer,
            bufferTimeAtTopQuality: targetBuffer,
          },
        },
      });
      player.initialize(video, mpdUrl, true);
      player.on(dashjs.MediaPlayer.events.QUALITY_CHANGE_RENDERED, (e) => {
        const info = player.getBitrateInfoListFor('video')?.[e.newQuality];
        if (info?.bitrate) {
          currentKbps = info.bitrate / 1000;
          note(`qualite dash.js : ${Math.round(currentKbps)} kbps`);
        }
      });
      ladder = (player.getBitrateInfoListFor('video') ?? [])
        .map((b) => b.bitrate / 1000)
        .sort((a, b) => a - b);
      if (ladder.length < 2) ladder = [300, 4000];

      // dash.js ne notifie pas un evenement par segment joue : on echantillonne
      // la qualite courante toutes les 2 s (duree d'un segment CMAF du contenu).
      sampler = setInterval(() => {
        if (currentKbps > 0 && !video.paused) noteSegment(currentKbps);
      }, SEGMENT_SECONDS * 1000);

      status.textContent = `Lecture baseline dash.js — ${mpdUrl}`;
    } catch (error) {
      status.textContent = `Erreur : ${error?.message ?? error}`;
      note(`erreur : ${error?.message ?? error}`);
      await finish().catch(() => {});
    }
  })();
})();
