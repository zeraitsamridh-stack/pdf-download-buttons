/*
 * PDF Download Buttons — popup.
 * Shows what was detected on the active tab, lets the user download files
 * directly from the popup, and edits the extension options.
 */
'use strict';

const OPTION_KEYS = Object.keys(PDFDL_DEFAULTS); // enabled, showLabels, showEmbeds, saveAs

// Static icon markup (trusted constants only).
const ICON_DOWNLOAD =
  '<svg class="ico-download" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11.5"/><path d="m7 10.5 5 5 5-5"/><path d="M5 20.5h14"/></svg>';
const ICON_CHECK =
  '<svg class="ico-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';

const els = {};
let activeTab = null;
let pageState = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** File name for display: the PDF named in the path, or failing that in a query parameter. */
function filenameOf(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const last = url.pathname.split('/').filter(Boolean).pop() || '';
    let name = '';
    try {
      name = decodeURIComponent(last);
    } catch {
      name = last;
    }
    if (PDFDL_FILE_EXT_RE.test(name)) return name;
    for (const value of url.searchParams.values()) {
      const trimmed = value.trim();
      if (PDFDL_FILE_EXT_RE.test(trimmed)) return trimmed.split(/[\\/]/).pop() || trimmed;
    }
    return name;
  } catch {
    return '';
  }
}

async function init() {
  for (const id of [...OPTION_KEYS, 'status', 'count', 'count-label', 'pdf-list', 'download-all', 'page-note']) {
    els[id] = document.getElementById(id);
  }

  const stored = await chrome.storage.sync.get(PDFDL_DEFAULTS);
  for (const key of OPTION_KEYS) {
    els[key].checked = Boolean(stored[key]);
    els[key].addEventListener('change', () => saveOption(key));
  }

  // Keep the popup in sync if another window changes an option.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    for (const key of OPTION_KEYS) {
      if (changes[key]) els[key].checked = Boolean(changes[key].newValue ?? PDFDL_DEFAULTS[key]);
    }
  });

  els['download-all'].addEventListener('click', downloadAll);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;
  await refreshPageState();
}

async function saveOption(key) {
  try {
    await chrome.storage.sync.set({ [key]: els[key].checked });
  } catch (error) {
    console.error('[PDF Download Buttons] Could not save option:', error);
  }
}

async function refreshPageState() {
  els.status.textContent = 'Checking this page…';
  pageState = null;

  if (activeTab && Number.isInteger(activeTab.id)) {
    try {
      pageState = await chrome.runtime.sendMessage({ type: 'GET_TAB_PDFS', tabId: activeTab.id });
    } catch {
      pageState = null; // no content script here (restricted page or tab not reloaded yet)
    }
  }
  render();
}

function render() {
  els['pdf-list'].textContent = '';

  if (!pageState || !Array.isArray(pageState.pdfs)) {
    els.count.textContent = '–';
    els['count-label'].textContent = 'Not available on this page';
    els.status.textContent = 'Can’t scan this page';
    els['pdf-list'].hidden = true;
    els['download-all'].disabled = true;
    els['download-all'].textContent = 'Download all';
    els['page-note'].hidden = false;

    const url = (activeTab && activeTab.url) || '';
    const isWebPage = /^(https?|file|ftp):/i.test(url);
    els['page-note'].textContent = isWebPage
      ? 'Reload this tab so the extension can scan it. Tabs that were already open before installing or updating aren’t scanned automatically.'
      : 'Browser and extension pages (like chrome:// or the Chrome Web Store) don’t allow extensions to run, so they can’t be scanned.';
    return;
  }

  const pdfs = pageState.pdfs;
  const count = pdfs.length;

  els.count.textContent = String(count);
  const hasCbr = pdfs.some(file => PDFDL_CBR_EXT_RE.test(file.file || '') || PDFDL_CBR_EXT_RE.test(filenameOf(file.url)));
  els['count-label'].textContent = hasCbr ? (count === 1 ? 'File found on this page' : 'Files found on this page') : (count === 1 ? 'PDF found on this page' : 'PDFs found on this page');
  els.status.textContent = pageState.enabled ? 'Active on this page' : 'Paused — buttons are hidden';

  els['pdf-list'].hidden = count === 0;
  els['download-all'].disabled = count === 0;
  els['download-all'].textContent = count ? `Download all (${count})` : 'Download all';

  els['page-note'].hidden = count > 0;
  if (count === 0) {
    els['page-note'].textContent = 'No PDF or CBR links here yet. New ones are detected automatically as the page loads.';
  }

  for (const pdf of pdfs) els['pdf-list'].appendChild(renderItem(pdf));
}

function renderItem(pdf) {
  const li = document.createElement('li');
  li.className = 'pdf-item';

  const meta = document.createElement('div');
  meta.className = 'pdf-meta';

  const file = pdf.file || filenameOf(pdf.url);
  const label = pdf.label || file || 'PDF';

  const name = document.createElement('span');
  name.className = 'pdf-name';
  name.textContent = label;
  name.title = pdf.url;

  const sub = document.createElement('span');
  sub.className = 'pdf-sub';
  sub.textContent = secondaryOf(pdf, file);

  meta.append(name, sub);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn';
  btn.title = 'Download';
  btn.setAttribute('aria-label', `Download ${label}`);
  btn.innerHTML = ICON_DOWNLOAD + ICON_CHECK;
  btn.addEventListener('click', () => downloadOne(pdf, btn));

  li.append(meta, btn);
  return li;
}

function secondaryOf(pdf, file) {
  try {
    const url = new URL(pdf.url);
    if (!file || file.toLowerCase() === String(pdf.label || '').toLowerCase()) return url.hostname;
    return `${file} · ${url.hostname}`;
  } catch {
    return '';
  }
}

async function requestDownload(pdf) {
  try {
    const response = /^(blob|data):/i.test(pdf.url)
      ? await chrome.tabs.sendMessage(activeTab.id, { type: 'DOWNLOAD_LOCAL_PDF', url: pdf.url, filename: pdf.file }, { frameId: pdf.frameId || 0 })
      : await chrome.runtime.sendMessage({ type: 'DOWNLOAD_PDF', url: pdf.url, filename: PDFDL_CBR_EXT_RE.test(pdf.file || '') && !PDFDL_CBR_EXT_RE.test(new URL(pdf.url).pathname) ? pdf.file : undefined });
    return response && typeof response === 'object'
      ? response
      : { ok: false, error: 'No response from the extension' };
  } catch (error) {
    return { ok: false, error: (error && error.message) || 'Extension error' };
  }
}

async function downloadOne(pdf, btn) {
  if (btn.dataset.sent === '1') return;
  const result = await requestDownload(pdf);
  if (result.ok) {
    btn.dataset.sent = '1';
    btn.title = 'Download started';
    setTimeout(() => {
      btn.dataset.sent = '';
      btn.title = 'Download';
    }, 1600);
  } else {
    btn.classList.add('failed');
    btn.title = `Download failed: ${result.error || 'unknown error'}`;
    setTimeout(() => {
      btn.classList.remove('failed');
      btn.title = 'Download';
    }, 2500);
  }
}

async function downloadAll() {
  const pdfs = (pageState && pageState.pdfs) || [];
  if (!pdfs.length || els['download-all'].disabled) return;

  els['download-all'].disabled = true;
  els['download-all'].textContent = 'Starting…';

  let started = 0;
  for (const pdf of pdfs) {
    const result = await requestDownload(pdf);
    if (result.ok) started++;
    await sleep(120); // give the download manager a moment between files
  }

  els['download-all'].textContent =
    started === pdfs.length
      ? `Started ${started} download${started === 1 ? '' : 's'} ✓`
      : `Started ${started} of ${pdfs.length} downloads`;

  setTimeout(() => {
    if (!pageState) return;
    els['download-all'].textContent = `Download all (${pdfs.length})`;
    els['download-all'].disabled = false;
  }, 2200);
}

init();
