#!/usr/bin/env node
/*
 * End-to-end smoke test for PDF Download Buttons.
 *
 * Drives a real Chrome/Chromium/Edge with the unpacked extension over the
 * DevTools protocol and verifies:
 *   1. PDF links get inline buttons; non-PDF links do not
 *   2. dynamically added PDF links get buttons (MutationObserver)
 *   3. embedded PDF viewers (iframe / embed) get overlay buttons
 *   4. clicking a button starts a real download that lands on disk
 *   5. settings pushed to chrome.storage update the page live
 *   6. the popup renders the detected PDFs and "Download all" works
 *
 * No npm dependencies (needs Node 22+ for built-in WebSocket/fetch).
 *
 * Usage:  node test/e2e.mjs
 * Env:    CHROME_PATH=/path/to/chrome   (optional; auto-detected otherwise)
 *         PDFDL_SCREENSHOTS=/some/dir   (optional; saves page + popup screenshots)
 */
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCREENSHOT_DIR = process.env.PDFDL_SCREENSHOTS || '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, { timeout = 10000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label} (last: ${last})`);
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new Error('No Chrome/Chromium/Edge found. Set CHROME_PATH to a Chromium-based browser.');
}

// ---------------------------------------------------------------------------
// Test fixtures: a tiny HTTP server with a page full of PDF (and non-PDF) links
// ---------------------------------------------------------------------------

function buildPdf(text) {
  const stream = `BT /F1 18 Tf 24 70 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>PDF Download Buttons — test page</title>
<style>
  body { font: 16px/1.7 system-ui, sans-serif; margin: 24px 32px; max-width: 900px; color: #1b1f24; }
  h1 { font-size: 22px; margin: 0 0 12px; }
  p { margin: 5px 0; }
  iframe, embed { display: block; margin: 14px 0; border: 1px solid #c9ced6; border-radius: 6px; }
</style>
</head>
<body>
<h1>Test page</h1>
<p><a id="l1" href="/docs/report.pdf">Annual report (path ends in .pdf)</a></p>
<p><a id="l2" href="/download?file=invoice.pdf&amp;id=2">Invoice (PDF file name in a query parameter)</a></p>
<p><a id="l3" href="/files/notes.PDF?dl=1">Notes (uppercase .PDF plus query string)</a></p>
<p><a id="l4" href="/docs/manual" type="application/pdf">Manual (type="application/pdf")</a></p>
<p><a id="l5" href="/get/5" download="contract.pdf">Contract (download attribute names a PDF)</a></p>
<p><a id="n1" href="/about.html">About page — not a PDF</a></p>
<p><a id="n2" href="/docs/report.pdf/view">Viewer page — path only contains .pdf</a></p>
<p><a id="n3" href="mailto:test@example.com">Mail link</a></p>
<p><a id="n4" href="/search?q=pdf">Search query mentioning pdf</a></p>
<p><a id="n5" href="#report.pdf">In-page anchor</a></p>
<div id="dynamic"></div>
<iframe id="emb1" src="/docs/embedded.pdf" width="520" height="230" title="Embedded PDF 1"></iframe>
<embed id="emb2" type="application/pdf" src="/docs/embedded2.pdf" width="520" height="200">
<script>
  setTimeout(() => {
    const p = document.createElement('p');
    const a = document.createElement('a');
    a.id = 'dyn1';
    a.href = '/docs/dynamic.pdf';
    a.textContent = 'Dynamically added PDF link';
    p.appendChild(a);
    document.getElementById('dynamic').appendChild(p);
  }, 400);
</script>
</body>
</html>`;

function startServer() {
  const pdfRoutes = new Map([
    ['/document/opaque', { name: 'opaque.pdf', disposition: 'inline' }],
    ['/docs/report.pdf', { name: 'annual-report-2026.pdf', disposition: 'inline' }],
    ['/download', { name: 'invoice-2026.pdf', disposition: 'attachment' }],
    ['/files/notes.PDF', { name: 'notes-2026.pdf', disposition: 'attachment' }],
    ['/docs/manual', { name: 'manual-2026.pdf', disposition: 'attachment' }],
    ['/get/5', { name: 'contract-2026.pdf', disposition: 'attachment' }],
    ['/docs/dynamic.pdf', { name: 'dynamic-download.pdf', disposition: 'attachment' }],
    ['/docs/embedded.pdf', { name: 'embedded-2026.pdf', disposition: 'inline' }],
    ['/docs/embedded2.pdf', { name: 'embedded2-2026.pdf', disposition: 'inline' }],
  ]);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/test.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE_HTML);
      return;
    }
    if (['/comics/issue.CBR', '/comics/opaque'].includes(url.pathname)) {
      // Synthetic RAR-signature fixture: verify transfer without unpacking.
      const body = Buffer.from([82,97,114,33,26,7,0,0,1,2,3]);
      const name = url.pathname.endsWith('.CBR') ? 'issue.CBR' : 'opaque-comic.cbr';
      res.writeHead(200, { 'Content-Type': 'application/vnd.comicbook-rar', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    const pdf = pdfRoutes.get(url.pathname);
    if (pdf) {
      const body = buildPdf(`PDF Download Buttons fixture: ${pdf.name}`);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': body.length,
        'Content-Disposition': `${pdf.disposition}; filename="${pdf.name}"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    if (url.pathname === '/about.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><title>About</title><p>Nothing to download here.</p>');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal DevTools protocol client
// ---------------------------------------------------------------------------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.waiters = new Map();
    this.handlers = new Map();
  }

  static async connect(wsUrl) {
    const client = new Cdp(wsUrl);
    await client.open();
    return client;
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener(
        'open',
        () => {
          this.ws.addEventListener('message', (event) => this.onMessage(event));
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener('error', () => reject(new Error(`Could not connect to ${this.wsUrl}`)), { once: true });
    });
  }

  onMessage(event) {
    const message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
      else resolve(message.result);
      return;
    }
    if (message.method) {
      for (const fn of this.handlers.get(message.method) || []) fn(message.params);
      if (this.waiters.has(message.method)) {
        const list = this.waiters.get(message.method);
        this.waiters.delete(message.method);
        for (const fn of list) fn(message.params);
      }
    }
  }

  on(method, fn) {
    const list = this.handlers.get(method) || [];
    list.push(fn);
    this.handlers.set(method, list);
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  once(method) {
    return new Promise((resolve) => {
      const list = this.waiters.get(method) || [];
      list.push(resolve);
      this.waiters.set(method, list);
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`Evaluation failed: ${detail}`);
    }
    return result.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

// ---------------------------------------------------------------------------
// Test run
// ---------------------------------------------------------------------------

async function main() {
  const browserPath = findBrowser();
  const { server, origin } = await startServer();
  const testUrl = `${origin}/test.html`;

  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'pdfdl-profile-'));
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), 'pdfdl-downloads-'));
  const debugPort = 9300 + Math.floor(Math.random() * 600);

  let stderr = '';
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--hide-scrollbars',
      '--window-size=1280,1000',
      `--user-data-dir=${userDataDir}`,
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      `--remote-debugging-port=${debugPort}`,
      '--remote-allow-origins=*',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  chrome.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const clients = [];
  const step = (name) => console.log(`\n• ${name}`);

  try {
    const debugBase = `http://127.0.0.1:${debugPort}`;
    const version = await waitFor(
      async () => (await fetch(`${debugBase}/json/version`)).json(),
      'browser DevTools endpoint',
      { timeout: 15000 },
    );
    console.log(`Browser: ${version.Browser}`);

    // Route downloads into our temp folder.
    const browser = await Cdp.connect(version.webSocketDebuggerUrl);
    clients.push(browser);
    await browser.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: false,
    });

    // Open the test page in a fresh tab.
    const target = await (
      await fetch(`${debugBase}/json/new?about:blank`, { method: 'PUT' })
    ).json();
    const page = await Cdp.connect(target.webSocketDebuggerUrl);
    clients.push(page);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    if (process.env.PDFDL_DEBUG) {
      page.on('Runtime.exceptionThrown', (p) => console.log('[exception]', JSON.stringify(p.exceptionDetails).slice(0, 800)));
      page.on('Runtime.consoleAPICalled', (p) => console.log('[console]', p.type, p.args.map((a) => a.value ?? a.description).join(' ')));
      page.on('Log.entryAdded', (p) => console.log('[log]', p.entry.level, p.entry.text.slice(0, 300)));
      page.on('Runtime.executionContextCreated', (p) =>
        console.log('[ctx]', p.context.id, JSON.stringify(p.context.name), p.context.origin, p.context.auxData?.type),
      );
      await page.send('Log.enable');
    }
    const loaded = page.once('Page.loadEventFired');
    await page.send('Page.navigate', { url: testUrl });
    await loaded;
    await page.send('Page.bringToFront');

    // ---- 1 + 2 + 3: detection, dynamic links, embeds -----------------------
    step('Detection: inline buttons on PDF links only');
    const SNAPSHOT = `(() => {
      const inline = [...document.querySelectorAll('.pdfdl-btn:not(.pdfdl-overlay)')];
      const ids = ['l1', 'l2', 'l3', 'l4', 'l5', 'dyn1', 'n1', 'n2', 'n3', 'n4', 'n5'];
      const hasButton = {};
      for (const id of ids) {
        const a = document.getElementById(id);
        hasButton[id] = !!(a && a.nextElementSibling && a.nextElementSibling.classList.contains('pdfdl-btn'));
      }
      const overlays = [...document.querySelectorAll('.pdfdl-overlay')].map((btn) => {
        const r = btn.getBoundingClientRect();
        return { offscreen: btn.classList.contains('pdfdl-offscreen'), top: r.top, left: r.left, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
      });
      const embeds = [...document.querySelectorAll('iframe, embed')].map((el) => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, top: r.top, left: r.left, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
      });
      return {
        inlineCount: inline.length,
        overlayCount: overlays.length,
        overlays,
        embeds,
        hasButton,
        states: inline.map((b) => b.dataset.state),
        titles: inline.map((b) => b.title),
        viewport: { w: innerWidth, h: innerHeight },
      };
    })()`;

    if (process.env.PDFDL_DEBUG) {
      await sleep(1500);
      console.log('debug snapshot:', JSON.stringify(await page.eval(SNAPSHOT)));
      console.log('debug title:', await page.eval('document.title'));
      const dbgTargets = await (await fetch(`${debugBase}/json/list`)).json();
      console.log('debug targets:', dbgTargets.map((t) => `${t.type}:${t.url}`).join(' | '));
      const swAll = dbgTargets.filter((t) => t.type === 'service_worker');
      for (const info of swAll) {
        const s = await Cdp.connect(info.webSocketDebuggerUrl);
        console.log('debug sw', new URL(info.url).host, '=>', await s.eval('chrome.runtime.getManifest().name + " | cs=" + JSON.stringify(chrome.runtime.getManifest().content_scripts || null)'));
        s.close();
      }
      const swDbg = dbgTargets.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'));
      if (swDbg) {
        const sw = await Cdp.connect(swDbg.webSocketDebuggerUrl);
        console.log('debug manifest cs:', JSON.stringify(await sw.eval('chrome.runtime.getManifest().content_scripts')));
        console.log('debug sw lookup:', await sw.eval(`(async () => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find((t) => (t.url || '').includes('127.0.0.1'));
          if (!tab) return 'no tab: ' + tabs.map((t) => t.url).join(',');
          try { return JSON.stringify(await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_STATE' })); }
          catch (e) { return 'sendMessage error: ' + e.message; }
        })()`));
        sw.close();
      }
      process.exitCode = 1;
      return;
    }

    const snap = await waitFor(
      async () => {
        const value = await page.eval(SNAPSHOT);
        return value.inlineCount === 6 && value.overlayCount === 2 && value.overlays.every((o) => !o.offscreen) ? value : null;
      },
      '6 inline buttons + 2 visible overlays',
    );
    console.log('  inline buttons:', snap.inlineCount, '| overlay buttons:', snap.overlayCount);

    for (const id of ['l1', 'l2', 'l3', 'l4', 'l5', 'dyn1']) {
      assert.equal(snap.hasButton[id], true, `expected a button after #${id}`);
    }
    for (const id of ['n1', 'n2', 'n3', 'n4', 'n5']) {
      assert.equal(snap.hasButton[id], false, `did not expect a button after #${id}`);
    }
    assert.deepEqual(snap.states, Array(6).fill('idle'));
    for (const o of snap.overlays) {
      assert.ok(o.left >= 0 && o.top >= 0 && o.right <= snap.viewport.w && o.bottom <= snap.viewport.h, 'overlay button should sit inside the viewport');
    }
    // Each overlay button should sit in the top-right area of its embed.
    const overlayFit = await page.eval(`(() => {
      const buttons = [...document.querySelectorAll('.pdfdl-overlay')];
      return buttons.map((btn) => {
        const r = btn.getBoundingClientRect();
        const embeds = [...document.querySelectorAll('iframe, embed')];
        const inside = embeds.some((el) => {
          const e = el.getBoundingClientRect();
          return r.left >= e.left && r.right <= e.right && r.top >= e.top && r.bottom <= e.bottom && (e.right - r.right) < 40 && (r.top - e.top) < 40;
        });
        return inside;
      });
    })()`);
    assert.ok(overlayFit.every(Boolean), `overlay buttons should be positioned inside their embeds: ${JSON.stringify(overlayFit)}`);
    console.log('  link checks + overlay placement: OK');

    if (SCREENSHOT_DIR) {
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      const shot = await page.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(SCREENSHOT_DIR, 'page.png'), Buffer.from(shot.data, 'base64'));
    }

    // ---- 4: real downloads via inline + overlay buttons ---------------------
    step('Downloads: clicking buttons saves PDFs to disk');
    const listDownloads = async () => (await readdir(downloadDir)).filter((f) => !f.endsWith('.crdownload'));

    await page.eval(`document.getElementById('l1').nextElementSibling.click()`);
    await waitFor(async () => (await listDownloads()).includes('annual-report-2026.pdf'), 'annual-report-2026.pdf download');
    const reportBytes = await readFile(path.join(downloadDir, 'annual-report-2026.pdf'));
    assert.ok(reportBytes.subarray(0, 5).toString() === '%PDF-', 'downloaded file should be a PDF');
    await waitFor(
      async () => (await page.eval(`document.getElementById('l1').nextElementSibling.dataset.state`)) === 'done',
      'button shows the done state',
    );
    console.log('  inline click → annual-report-2026.pdf (server filename honored)');

    const dynBtn = `document.getElementById('dyn1').nextElementSibling`;
    await page.eval(`${dynBtn}.click()`);
    await waitFor(async () => (await listDownloads()).includes('dynamic-download.pdf'), 'dynamic-download.pdf download');
    console.log('  dynamic link click → dynamic-download.pdf');

    // Overlay button for the embedded iframe.
    await page.eval(`document.querySelectorAll('.pdfdl-overlay')[0].click()`);
    await waitFor(async () => (await listDownloads()).includes('embedded-2026.pdf'), 'embedded-2026.pdf download');
    console.log('  overlay click → embedded-2026.pdf');
    assert.equal(await listDownloads().then((f) => f.length), 3);

    // ---- 5: live settings ---------------------------------------------------
    step('Settings: chrome.storage changes apply live');
    const targets = await (await fetch(`${debugBase}/json/list`)).json();
    let worker = null;
    let swInfo = null;
    for (const info of targets.filter((t) => t.type === 'service_worker')) {
      const candidate = await Cdp.connect(info.webSocketDebuggerUrl);
      clients.push(candidate);
      const name = await candidate.eval('chrome.runtime.getManifest().name');
      if (name === 'PDF Download Buttons') {
        worker = candidate;
        swInfo = info;
        break;
      }
    }
    assert.ok(worker, `expected the extension service worker in targets: ${targets.map((t) => `${t.type}:${t.url}`).join(', ')}`);
    const extId = new URL(swInfo.url).host;
    const setSettings = (patch) =>
      worker.eval(`chrome.storage.sync.set(${JSON.stringify(patch)}).then(() => true)`);

    await setSettings({ showLabels: true });
    await waitFor(
      async () => (await page.eval(`[...document.querySelectorAll('.pdfdl-btn:not(.pdfdl-overlay)')].every((b) => b.classList.contains('pdfdl-has-label'))`)) === true,
      'inline buttons pick up showLabels',
    );
    console.log('  showLabels=true → labels appear');

    await setSettings({ showEmbeds: false });
    await waitFor(async () => (await page.eval(`document.querySelectorAll('.pdfdl-overlay').length`)) === 0, 'overlay buttons removed');
    console.log('  showEmbeds=false → overlay buttons removed');

    await setSettings({ enabled: false });
    await waitFor(async () => (await page.eval(`document.querySelectorAll('.pdfdl-btn').length`)) === 0, 'all buttons removed');
    console.log('  enabled=false → all buttons removed');

    await setSettings({ enabled: true, showEmbeds: true, showLabels: false });
    const restored = await waitFor(
      async () => {
        const value = await page.eval(SNAPSHOT);
        return value.inlineCount === 6 && value.overlayCount === 2 && value.overlays.every((o) => !o.offscreen) ? value : null;
      },
      'buttons restored after re-enabling',
    );
    const labelsGone = await page.eval(`[...document.querySelectorAll('.pdfdl-btn:not(.pdfdl-overlay)')].every((b) => !b.classList.contains('pdfdl-has-label'))`);
    assert.equal(labelsGone, true, 'labels should be off again');
    assert.equal(restored.inlineCount, 6);
    console.log('  re-enabled → 6 inline + 2 overlays restored');

    // ---- 6: popup -----------------------------------------------------------
    step('Popup: renders detected PDFs and "Download all" starts every download');
    const popupTarget = await (
      await fetch(`${debugBase}/json/new?${encodeURIComponent(`chrome-extension://${extId}/popup.html`)}`, { method: 'PUT' })
    ).json();
    const popup = await Cdp.connect(popupTarget.webSocketDebuggerUrl);
    clients.push(popup);
    await popup.send('Runtime.enable');
    await popup.send('Page.enable');
    await waitFor(async () => (await popup.eval(`document.querySelectorAll('.option').length`)) === 3, 'popup UI ready');
    await waitFor(async () => (await popup.eval(`document.getElementById('status').textContent`)) !== 'Checking this page…', 'popup initial scan finished');

    const initialState = await popup.eval(`({
      enabled: document.getElementById('enabled').checked,
      showLabels: document.getElementById('showLabels').checked,
      showEmbeds: document.getElementById('showEmbeds').checked,
      saveAs: document.getElementById('saveAs').checked,
      restricted: !document.getElementById('page-note').hidden,
    })`);
    assert.deepEqual(initialState, { enabled: true, showLabels: false, showEmbeds: true, saveAs: false, restricted: true });
    console.log('  popup options mirror stored settings; restricted page note shown for extension tab');

    // Point the popup at the test tab and re-render, as if opened on that page.
    const popupState = await popup.eval(`(async () => {
      const tabs = await chrome.tabs.query({});
      activeTab = tabs.find((t) => (t.url || '').includes('127.0.0.1'));
      await refreshPageState();
      return {
        count: document.getElementById('count').textContent,
        items: [...document.querySelectorAll('.pdf-item')].map((li) => ({
          name: li.querySelector('.pdf-name').textContent,
          sub: li.querySelector('.pdf-sub').textContent,
        })),
        downloadAll: document.getElementById('download-all').textContent,
        downloadAllDisabled: document.getElementById('download-all').disabled,
        status: document.getElementById('status').textContent,
        noteHidden: document.getElementById('page-note').hidden,
      };
    })()`);
    console.log('  popup on test page:', JSON.stringify({ count: popupState.count, status: popupState.status, downloadAll: popupState.downloadAll }));
    assert.equal(popupState.count, '8'); // 6 links + 2 embeds
    assert.equal(popupState.items.length, 8);
    assert.equal(popupState.downloadAll, 'Download all (8)');
    assert.equal(popupState.downloadAllDisabled, false);
    assert.equal(popupState.noteHidden, true);
    assert.equal(popupState.status, 'Active on this page');
    assert.ok(popupState.items.some((i) => i.name === 'Annual report (path ends in .pdf)' && i.sub === 'report.pdf · 127.0.0.1'));
    assert.ok(
      popupState.items.some((i) => i.name.startsWith('Invoice') && i.sub === 'invoice.pdf · 127.0.0.1'),
      'query-parameter file names should be shown in the popup',
    );
    assert.ok(
      popupState.items.some((i) => i.name.startsWith('Contract') && i.sub === 'contract.pdf · 127.0.0.1'),
      'the download attribute file name should be shown in the popup',
    );
    assert.ok(popupState.items.every((i) => i.name && i.sub));

    if (SCREENSHOT_DIR) {
      await sleep(250); // let the enabled button finish its fade-in transition
      const metrics = await popup.eval(`({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })`);
      const clip = { x: 0, y: 0, width: Math.max(metrics.w, 344), height: metrics.h, scale: 1 };
      for (const scheme of ['light', 'dark']) {
        await popup.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        const shot = await popup.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true });
        await writeFile(path.join(SCREENSHOT_DIR, `popup-${scheme}.png`), Buffer.from(shot.data, 'base64'));
      }
      await popup.send('Emulation.setEmulatedMedia', { features: [] });
    }

    // Single-row download from the popup.
    await popup.eval(`document.querySelectorAll('.pdf-item .icon-btn')[1].click()`);
    await waitFor(async () => (await listDownloads()).includes('invoice-2026.pdf'), 'invoice-2026.pdf from popup row');
    console.log('  popup row button → invoice-2026.pdf');

    // "Download all" should start the remaining six downloads.
    await popup.eval(`document.getElementById('download-all').click()`);
    await waitFor(
      async () => {
        const files = await listDownloads();
        return ['annual-report-2026.pdf', 'invoice-2026.pdf', 'notes-2026.pdf', 'manual-2026.pdf', 'contract-2026.pdf', 'dynamic-download.pdf', 'embedded-2026.pdf', 'embedded2-2026.pdf'].every((f) => files.includes(f));
      },
      'all 8 unique PDFs downloaded',
      { timeout: 15000 },
    );
    const label = await waitFor(
      async () => {
        const text = await popup.eval(`document.getElementById('download-all').textContent`);
        return text.startsWith('Started') ? text : null;
      },
      'download-all completion label',
    );
    console.log(`  "Download all" → ${label}`);
    const finalFiles = await listDownloads();
    console.log('  files in download folder:', finalFiles.join(', '));
    for (const file of finalFiles) {
      const bytes = await readFile(path.join(downloadDir, file));
      assert.ok(bytes.subarray(0, 5).toString() === '%PDF-', `${file} should be a PDF`);
    }

    step('Regression: changed links, opaque PDF response, blobs and nested frames');
    await page.eval("document.getElementById('l1').href = '/about.html'");
    await waitFor(async () => await page.eval("!document.getElementById('l1').nextElementSibling?.classList.contains('pdfdl-btn')"), 'stale button removed');
    await page.eval("document.getElementById('l1').href = '/docs/report.pdf'");
    await waitFor(async () => await page.eval("document.getElementById('l1').nextElementSibling?.classList.contains('pdfdl-btn')"), 'changed PDF href rescanned');
    await page.eval("fetch('/document/opaque').then(r => r.arrayBuffer()).then(() => true)");
    await waitFor(async () => await page.eval("!!document.querySelector('.pdfdl-network-panel button')"), 'network-only PDF download button');
    await page.eval("document.querySelector('.pdfdl-network-panel button').click()");
    await waitFor(async () => (await listDownloads()).includes('opaque.pdf'), 'opaque PDF saved');
    await page.eval("(() => { const a=document.createElement('a'); a.id='blob-regression'; a.href=URL.createObjectURL(new Blob(['%PDF-1.4\\nfixture'],{type:'application/pdf'})); a.textContent='Blob'; document.body.append(a); })()");
    await waitFor(async () => await page.eval("document.getElementById('blob-regression').nextElementSibling?.classList.contains('pdfdl-btn')"), 'blob identified from bytes');
    await page.eval("(() => { const f=document.createElement('iframe'); f.id='frame-regression'; f.srcdoc='<a id=inner href=/docs/report.pdf>PDF</a>'; document.body.append(f); })()");
    await waitFor(async () => await page.eval("document.getElementById('frame-regression').contentDocument?.getElementById('inner')?.nextElementSibling?.classList.contains('pdfdl-btn')"), 'nested frame scanned');
    step('CBR: dynamically added comic link, verified response and correct file bytes');
    await page.eval("(() => { const a=document.createElement('a'); a.id='comic-regression'; a.href='/comics/issue.CBR?token=123'; a.textContent='Comic'; document.body.append(a); })()");
    await waitFor(async () => await page.eval("document.getElementById('comic-regression').nextElementSibling?.classList.contains('pdfdl-btn')"), 'CBR link button');
    await page.eval("document.getElementById('comic-regression').nextElementSibling.click()");
    await waitFor(async () => (await listDownloads()).includes('issue.CBR'), 'CBR saved');
    const comic = await readFile(path.join(downloadDir, 'issue.CBR'));
    assert.deepEqual([...comic.subarray(0,7)], [82,97,114,33,26,7,0]);
    await page.eval("fetch('/comics/opaque').then(r=>r.arrayBuffer()).then(()=>true)");
    await waitFor(async () => await page.eval("[...document.querySelectorAll('.pdfdl-network-panel button')].some(b=>b.title.includes('opaque-comic.cbr'))"), 'CBR network panel button');
    console.log('\nAll end-to-end checks passed.');
  } catch (error) {
    console.error('\nE2E FAILED:', error && error.stack ? error.stack : error);
    if (stderr.trim()) console.error('\n--- browser stderr (tail) ---\n' + stderr.slice(-3000));
    process.exitCode = 1;
  } finally {
    for (const client of clients) client.close();
    server.close();
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      chrome.kill('SIGKILL');
    }
    await sleep(500);
    for (const dir of [userDataDir, downloadDir]) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(400);
        }
      }
    }
  }
}

main();
