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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === 'DOWNLOAD_PDF') {
    downloadPdf(message.url, message.filename).then(sendResponse);
    return true; // keep the message channel open for the async response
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
