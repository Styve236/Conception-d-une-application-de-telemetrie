// ============================================================================
// Pilotage Chromium/Edge via CDP (Chrome DevTools Protocol, sans dépendance npm)
// ----------------------------------------------------------------------------
// Pourquoi ce module ? `tc netem` est Linux-only ; sous Windows on émule le
// réseau avec `Network.emulateNetworkConditions` (CDP), exactement comme dans
// le banc décrit dans JOURNAL.md. Node 22+ expose `WebSocket` nativement :
// aucun paquet supplementaire (playwright/puppeteer) n'est necessaire.
//
// Protocole : on ouvre un WebSocket sur l'endpoint browser de DevTools, on
// cree une cible (onglet) avec Target.createTarget, puis on s'y attache en mode
// "flatten" : toutes les commandes portent un `sessionId`. Les evenements
// (`Network.loadingFailed`, `Runtime.exceptionThrown`, ...) sont collectes.
//
// References :
//   - CDP : https://chromedevtools.github.io/devtools-protocol/
//   - Network.emulateNetworkConditions : latence, debit, perte de paquets (%).
// ============================================================================
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retourne le premier binaire Chromium/Edge present. */
export function findChrome() {
  const found = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      'Chrome/Edge introuvable — definir CHROME_PATH=/chemin/vers/chrome.exe',
    );
  }
  return found;
}

/**
 * Lance un navigateur headless avec un profil temporaire et un port DevTools
 * dynamique. Retourne l'URL WebSocket du browser (pas d'onglet).
 */
export async function launchBrowser() {
  const executable = findChrome();
  const userDataDir = mkdtempSync(join(tmpdir(), 'abr-bench-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    // Le banc clique sur ▶ via JS ; sans cette option l'autoplay peut etre refuse.
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  const proc = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      reject(new Error('DevTools n\'a pas repondu dans les 20 s'));
    }, 20_000);
    const scan = (chunk) => {
      buffer += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    proc.stderr.on('data', scan);
    proc.stdout.on('data', scan);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`navigateur termine (code ${code}) avant DevTools`));
    });
  });

  return {
    proc,
    wsUrl,
    close() {
      try { proc.kill(); } catch { /* deja ferme */ }
      try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* profil verrouille */ }
    },
  };
}

/** Connexion WebSocket CDP : file des requetes {id -> promise} + evenements. */
export class CdpClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(this), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`WebSocket CDP : ${e.message ?? e}`)), { once: true });
    });
  }

  listen() {
    this.ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        this.events.push(msg);
        if (this.events.length > 2000) this.events.shift();
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout CDP : ${method}`));
      }, 30_000).unref?.();
    });
  }

  close() {
    try { this.ws.close(); } catch { /* deja ferme */ }
  }
}

/** Session attachee a un onglet : toutes les commandes portent le sessionId. */
export class CdpPage {
  constructor(client, sessionId, targetId) {
    this.client = client;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  send(method, params = {}) {
    return this.client.send(method, params, this.sessionId);
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? 'exception JavaScript dans la page');
    }
    return result.result?.value;
  }
}

/** Cree un onglet, active les domaines utiles. */
export async function newPage(client) {
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new CdpPage(client, sessionId, targetId);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  return page;
}

/**
 * Applique des conditions reseau CDP.
 * @param {number} downloadKbps debit descendant (kbps) — CDP attend des octets/s
 * @param {number} uploadKbps debit montant (kbps)
 * @param {number} latencyMs latence aller (ms)
 * @param {number} packetLoss perte de paquets (%), 0..100
 */
export function network(downloadKbps, latencyMs = 40, uploadKbps = 1000, packetLoss = 0) {
  return {
    offline: false,
    latency: Math.max(0, latencyMs),
    downloadThroughput: Math.max(1, Math.round(downloadKbps * 1000 / 8)),
    uploadThroughput: Math.max(1, Math.round(uploadKbps * 1000 / 8)),
    packetLoss: Math.max(0, Math.min(100, packetLoss)),
  };
}

/** Condition « coupure reseau » (CDP refuse les debits negatifs : 1 octet/s). */
export function offline() {
  return { offline: true, latency: 0, downloadThroughput: 1, uploadThroughput: 1, packetLoss: 0 };
}
