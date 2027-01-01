/*
 * PDF Download Buttons — service worker.
 * Owns all calls to chrome.downloads so content scripts and the popup only
 * have to send a { type: 'DOWNLOAD_PDF', url } message.
 */
importScripts('settings.js');

// Seed any missing defaults on install/update without overwriting user choices.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const stored = await chrome.storage.sync.get(PDFDL_DEFAULTS);
    await chrome.storage.sync.set(stored);
  } catch (error) {
    console.warn('[PDF Download Buttons] Could not seed default settings:', error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'DOWNLOAD_PDF') {
    downloadPdf(message.url, message.filename).then(sendResponse);
    return true; // keep the message channel open for the async response
  }
  if (message?.type === 'GET_NETWORK_PDFS' && sender.tab?.id != null) {
    networkState(sender.tab.id).then(pdfs => sendResponse({ pdfs }), () => sendResponse({ pdfs: [] }));
    return true;
  }
  if (message?.type === 'GET_TAB_PDFS' && sender.url?.startsWith(chrome.runtime.getURL('')) && Number.isInteger(message.tabId)) {
    getTabPdfs(message.tabId).then(sendResponse, () => sendResponse(null));
    return true;
  }
  return false;
});

async function downloadPdf(url, filename) {
  try {
    if (typeof url !== 'string' || !/^(https?|blob|data):/i.test(url)) {
      throw new Error('Unsupported URL');
    }

    const { saveAs } = await chrome.storage.sync.get({ saveAs: PDFDL_DEFAULTS.saveAs });

    // No explicit filename by default: Chrome then honours Content-Disposition
    // and the URL itself, which gives the best file names.
    const options = { url, saveAs: Boolean(saveAs) };
    if (filename) options.filename = sanitizeFilename(filename);

    const downloadId = await chrome.downloads.download(options);
    return { ok: true, downloadId };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

function sanitizeFilename(name) {
  const cleaned = String(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 180);
  return cleaned || 'document.pdf';
}


// Observe actual HTTP responses, including extensionless PDFs used by viewers.
// No crawling, no response bodies and no requests to third-party services.
const queues = new Map();
const keyFor = tabId => 'pdfdl-network-' + tabId;
function withTab(tabId, fn) {
  const previous = queues.get(tabId) || Promise.resolve();
  const result = previous.catch(() => {}).then(fn);
  queues.set(tabId, result);
  result.finally(() => { if (queues.get(tabId) === result) queues.delete(tabId); }).catch(() => {});
  return result;
}
async function readNetwork(tabId) {
  const key = keyFor(tabId);
  return (await chrome.storage.session.get(key))[key] || [];
}
function networkState(tabId) {
  return withTab(tabId, () => readNetwork(tabId));
}
function canonical(url) {
  try { const u = new URL(url); u.hash = ''; return u.href; } catch { return url; }
}
function responsePdf(details) {
  if (details.tabId < 0 || details.method !== 'GET' || details.statusCode < 200 || details.statusCode >= 300) return null;
  const header = name => details.responseHeaders?.find(h => h.name.toLowerCase() === name)?.value || '';
  const type = header('content-type').split(';')[0].trim().toLowerCase();
  const disposition = header('content-disposition');
  let file = '';
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  if (extended) { try { file = decodeURIComponent(extended[1].trim()); } catch {} }
  if (!file && plain) file = (plain[1] || plain[2]).trim();
  const kind = pdfdlResponseKind(type, file, details.url);
  if (!kind) return null;
  if (!file) file = pdfdlUrlName(details.url);
  if (!file.toLowerCase().endsWith('.' + kind)) file = kind === 'cbr' ? 'comic.cbr' : 'document.pdf';
  return { url: canonical(details.url), label: file, file, frameId: details.frameId, network: true };
}
async function publish(tabId, pdfs) {
  const { enabled } = await chrome.storage.sync.get({ enabled: PDFDL_DEFAULTS.enabled });
  await chrome.action.setBadgeText({ tabId, text: enabled && pdfs.length ? String(pdfs.length) : '' }).catch(() => {});
  await chrome.tabs.sendMessage(tabId, { type: 'NETWORK_PDFS', pdfs }).catch(() => {});
}
chrome.webRequest.onHeadersReceived.addListener(details => {
  const pdf = responsePdf(details);
  if (!pdf) return;
  withTab(details.tabId, async () => {
    const previous = await readNetwork(details.tabId);
    const next = [...previous.filter(p => p.url !== pdf.url), pdf].slice(-100);
    await chrome.storage.session.set({ [keyFor(details.tabId)]: next });
    await publish(details.tabId, next);
  }).catch(console.warn);
}, { urls: ['http://*/*', 'https://*/*'] }, ['responseHeaders']);

chrome.webNavigation.onBeforeNavigate.addListener(details => {
  withTab(details.tabId, async () => {
    const previous = await readNetwork(details.tabId);
    const next = details.frameId === 0 ? [] : previous.filter(p => p.frameId !== details.frameId);
    await chrome.storage.session.set({ [keyFor(details.tabId)]: next });
    await publish(details.tabId, next);
  }).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => {
  withTab(tabId, () => chrome.storage.session.remove(keyFor(tabId))).catch(() => {});
});

async function getTabPdfs(tabId) {
  const [network, frames, options] = await Promise.all([
    networkState(tabId),
    chrome.webNavigation.getAllFrames({ tabId }).catch(() => []),
    chrome.storage.sync.get(PDFDL_DEFAULTS)
  ]);
  const ids = [...new Set([0, ...(frames || []).map(f => f.frameId)])];
  const results = await Promise.all(ids.map(async frameId => {
    try {
      const state = await chrome.tabs.sendMessage(tabId, { type: 'GET_PAGE_STATE' }, { frameId });
      return { state, frameId };
    } catch { return null; }
  }));
  const seen = new Map();
  for (const result of results) {
    if (!result?.state?.pdfs) continue;
    for (const pdf of result.state.pdfs) {
      const key = canonical(pdf.url);
      if (!seen.has(key)) seen.set(key, { ...pdf, frameId: result.frameId });
    }
  }
  for (const pdf of network) {
    const existing = seen.get(pdf.url);
    if (!existing) seen.set(pdf.url, pdf);
    else if (PDFDL_CBR_EXT_RE.test(pdf.file)) seen.set(pdf.url, { ...existing, file: pdf.file });
  }
  if (!seen.size && !results.some(r => r?.state)) {
    // A native PDF viewer cannot host content scripts. A direct PDF URL can
    // still be offered from the toolbar, even if it opened before installation.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    try {
      const url = new URL(tab?.url);
      if (/^https?:$/.test(url.protocol) && PDFDL_FILE_EXT_RE.test(decodeURIComponent(url.pathname))) {
        const file = decodeURIComponent(url.pathname.split('/').pop());
        seen.set(url.href, { url: url.href, label: file, file });
      }
    } catch {}
    if (!seen.size) return null;
  }
  return { enabled: options.enabled, pdfs: [...seen.values()] };
}
