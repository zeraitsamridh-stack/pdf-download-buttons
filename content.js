/*
 * PDF Download Buttons — content script.
 *
 * Scans the page for links and embedded viewers that point to PDF files and
 * adds a one-click download button next to each one. Re-scans automatically
 * as the page changes (SPAs, infinite scroll, lazily rendered content).
 *
 * Runs in the isolated world, so page scripts can't reach our helpers, but we
 * share the DOM with the page — all page-derived text is inserted with
 * textContent, never as HTML.
 */
(() => {
  'use strict';

  const BTN_CLASS = 'pdfdl-btn';
  const OVERLAY_CLASS = 'pdfdl-overlay';
  const EMBED_SELECTOR = 'iframe[src], embed[src], object';
  const FILE_MIME_RE = PDFDL_FILE_MIME_RE;
  const FILE_EXT_RE = PDFDL_FILE_EXT_RE;

  // Static, trusted icon markup (no page data is ever interpolated here).
  const ICON_DOWNLOAD =
    '<svg class="pdfdl-i-download" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11.5"/><path d="m7 10.5 5 5 5-5"/><path d="M5 20.5h14"/></svg>';
  const ICON_DONE =
    '<svg class="pdfdl-i-done" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';
  const ICON_ERROR =
    '<svg class="pdfdl-i-error" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v7.5"/><circle cx="12" cy="18" r="1.4" fill="currentColor" stroke="none"/></svg>';

  let settings = { ...PDFDL_DEFAULTS };
  let observer = null;
  let scanTimer = null;
  let pendingRoots = new Set();
  let pendingFullScan = false;
  let overlayInterval = null;
  let overlayRaf = 0;

  const inlineButtons = new Map();
  const localPdfUrls = new Map();
  const checkingLocal = new Set();
  const checkedHints = new Set();
  const confirmedHints = new Map();
  let networkPdfs = [];
  let networkPanel = null;
  const overlays = new Map(); // embed element -> overlay button
  const resetTimers = new WeakMap(); // button -> timeout id for state reset
  const baselineTitles = new WeakMap(); // button -> default tooltip

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  /** Resolve a raw URL attribute against `base`; only http(s) URLs are usable. */
  function resolveUrl(raw, base) {
    if (!raw) return null;
    let url;
    try {
      url = new URL(raw, base || location.href);
    } catch {
      return null;
    }
    if (url.protocol === 'blob:' || url.protocol === 'data:') return url.href;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // Unwrap only known viewer conventions, not ordinary download endpoints.
    const googleViewer = url.hostname === 'docs.google.com' && /\/(gview|viewer)\/?$/.test(url.pathname);
    const pdfJsViewer = /\/viewer\.html$/i.test(url.pathname);
    const nested = googleViewer ? url.searchParams.get('url') : pdfJsViewer ? url.searchParams.get('file') : null;
    if (nested) {
      try {
        const target = new URL(nested, url.href);
        if (/^https?:$/.test(target.protocol)) return target.href;
      } catch {}
    }
    return url.href;
  }

  /** Last path segment of a URL, decoded (e.g. "report.pdf"). */
  function filenameFromUrl(raw) {
    try {
      const url = new URL(raw, location.href);
      const last = url.pathname.split('/').filter(Boolean).pop() || '';
      return safeDecode(last).trim();
    } catch {
      return '';
    }
  }

  /**
   * Best-guess file name for a PDF URL: the PDF named in the path, or failing
   * that the PDF named in a query parameter, or the last path segment.
   */
  function suggestedFilename(raw) {
    let url;
    try {
      url = new URL(raw, location.href);
    } catch {
      return '';
    }
    const pathName = filenameFromUrl(url.href);
    if (url.protocol === 'data:' && /^data:application\/(?:vnd\.comicbook-rar|x-cbr|cbr)[;,]/i.test(url.href)) return 'comic.cbr';
    if (localPdfUrls.get(url.href) === 'cbr') return 'comic.cbr';
    url.hash = '';
    const observed = networkPdfs.find(file => file.url === url.href);
    if (PDFDL_CBR_EXT_RE.test(observed?.file || '')) return observed.file;
    if (confirmedHints.get(url.href) === 'cbr') return pdfdlUrlName(url.href) || 'comic.cbr';
    if (FILE_EXT_RE.test(pathName)) return pathName;
    for (const value of url.searchParams.values()) {
      const trimmed = value.trim();
      if (FILE_EXT_RE.test(trimmed)) {
        return trimmed.split(/[\\/]/).pop() || trimmed;
      }
    }
    return pathName;
  }

  /**
   * Short human description of a URL for tooltips:
   * the file name when there is one, otherwise the PDF named in a query
   * parameter, otherwise "host/path".
   */
  function describeUrl(raw) {
    let url;
    try {
      url = new URL(raw, location.href);
    } catch {
      return 'PDF';
    }

    const filename = suggestedFilename(url.href);
    if (filename && filename.includes('.')) return filename;

    const path = filename ? `${url.hostname}${url.pathname}` : url.hostname;
    return path || 'PDF';
  }

  // ---------------------------------------------------------------------------
  // Detection
  // ---------------------------------------------------------------------------

  /**
   * True when a URL looks like a PDF:
   *  - pathname ends in .pdf (optionally followed by a slash)
   *  - or any query parameter value ends in .pdf (e.g. /download?file=report.pdf)
   */
  function isPdfUrl(raw, base) {
    if (!raw) return false;
    let url;
    try {
      url = new URL(raw, base || location.href);
    } catch {
      return false;
    }
    if (url.protocol === 'data:') return /^data:application\/(?:pdf|vnd\.comicbook-rar|x-cbr|cbr)[;,]/i.test(url.href);
    if (url.protocol === 'blob:') {
      if (localPdfUrls.has(url.href)) return true;
      if (!checkingLocal.has(url.href)) {
        checkingLocal.add(url.href);
        fetch(url.href).then(async response => {
          if (!response.ok) return;
          const blob = await response.blob();
          const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
          const kind = pdfdlByteKind(bytes, blob.type, '');
          if (kind) {
            localPdfUrls.set(url.href, kind);
            pendingFullScan = true;
            scheduleScan();
          }
        }).catch(() => {});
      }
      return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const resolved = resolveUrl(raw, base);
    if (resolved !== url.href && resolved) return true;
    url.hash = '';
    if (confirmedHints.has(url.href) || networkPdfs.some(pdf => pdf.url === url.href)) return true;

    const pathname = safeDecode(url.pathname).replace(/\/+$/, '');
    if (FILE_EXT_RE.test(pathname)) return true;

    for (const value of url.searchParams.values()) {
      if (FILE_EXT_RE.test(value.trim())) return true;
    }
    return false;
  }

  function isPdfAnchor(anchor) {
    if (!(anchor instanceof HTMLAnchorElement)) return false;
    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('#')) return false;

    const type = (anchor.getAttribute('type') || '').trim();
    if (FILE_MIME_RE.test(type)) return true;

    if (isPdfUrl(href, anchor.baseURI)) return true;

    // <a href="/get/123" download="report.pdf"> — the download attribute names a PDF.
    const download = (anchor.getAttribute('download') || '').trim();
    if (download && FILE_EXT_RE.test(download)) return true;

    // For explicit PDF-looking labels only, a bounded same-origin HEAD can
    // verify an otherwise opaque URL without downloading its body. Never crawl
    // unrelated links, cross-origin endpoints, or submit forms.
    if (/\b(?:pdf|cbr)\b/i.test((anchor.textContent || '') + ' ' + (anchor.getAttribute('aria-label') || '') + ' ' + (anchor.title || ''))) {
      const raw = resolveUrl(href, anchor.baseURI);
      if (raw && /^https?:/i.test(raw)) {
        const target = new URL(raw); target.hash = '';
        if (target.origin === location.origin && checkedHints.size < 32 && !checkedHints.has(target.href)) {
          checkedHints.add(target.href);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          fetch(target.href, { method: 'HEAD', credentials: 'same-origin', redirect: 'error', signal: controller.signal })
            .then(response => {
              const mime = response.headers.get('content-type') || '';
              const kind = pdfdlResponseKind(mime, pdfdlDispositionName(response.headers.get('content-disposition')), target.href);
              if (response.ok && kind) {
                confirmedHints.set(target.href, kind); pendingFullScan = true; scheduleScan();
              }
            }).catch(() => {}).finally(() => clearTimeout(timer));
        }
      }
    }
    return false;
  }

  function anchorFilename(anchor, url) {
    const explicit = (anchor.getAttribute('download') || '').trim();
    if (FILE_EXT_RE.test(explicit)) return explicit;
    const suggested = suggestedFilename(url);
    if (FILE_EXT_RE.test(suggested)) return suggested;
    if (pdfdlMimeKind(anchor.getAttribute('type')) === 'cbr') return 'comic.cbr';
    return suggested;
  }

  function embedFilename(el, url) {
    const name = suggestedFilename(url);
    return !FILE_EXT_RE.test(name) && pdfdlMimeKind(el.getAttribute('type')) === 'cbr' ? 'comic.cbr' : name;
  }

  function isPdfEmbed(el) {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    if (tag !== 'IFRAME' && tag !== 'EMBED' && tag !== 'OBJECT') return false;

    const type = (el.getAttribute('type') || '').trim();
    if (FILE_MIME_RE.test(type)) return true;

    if (isPdfUrl(el.getAttribute('src') || el.getAttribute('data') || '', el.baseURI)) return true;

    if (tag === 'OBJECT') {
      for (const param of el.querySelectorAll('param[name="src" i], param[name="movie" i]')) {
        if (isPdfUrl(param.getAttribute('value') || '', el.baseURI)) return true;
      }
    }
    return false;
  }

  /** Best downloadable http(s) URL for an embed element. */
  function embedUrl(el) {
    const candidates = [];
    if (el.tagName === 'OBJECT') {
      candidates.push(el.getAttribute('data'));
      for (const param of el.querySelectorAll('param[name="src" i], param[name="movie" i]')) {
        candidates.push(param.getAttribute('value'));
      }
      candidates.push(el.getAttribute('src'));
    } else {
      candidates.push(el.getAttribute('src'));
      candidates.push(el.getAttribute('data'));
    }
    for (const raw of candidates) {
      const url = resolveUrl(raw, el.baseURI);
      if (url) return url;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Button creation
  // ---------------------------------------------------------------------------

  function createButton(kind) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = kind === 'overlay' ? `${BTN_CLASS} ${OVERLAY_CLASS}` : BTN_CLASS;
    if (kind === 'overlay') btn.classList.add('pdfdl-has-label');
    btn.dataset.state = 'idle';
    btn.title = 'Download PDF';
    btn.setAttribute('aria-label', 'Download PDF');
    btn.innerHTML =
      `<span class="pdfdl-ico" aria-hidden="true">${ICON_DOWNLOAD}${ICON_DONE}${ICON_ERROR}` +
      '<span class="pdfdl-spinner"></span></span>' +
      `<span class="pdfdl-label">${kind === 'overlay' ? 'Download PDF' : 'Download'}</span>`;
    baselineTitles.set(btn, btn.title);
    return btn;
  }

  function setButtonState(btn, state, message) {
    clearTimeout(resetTimers.get(btn));
    resetTimers.delete(btn);
    btn.dataset.state = state;

    if (state === 'busy') {
      btn.title = 'Starting download…';
      return;
    }
    const baseline = baselineTitles.get(btn) || 'Download PDF';
    if (state === 'idle') {
      btn.title = baseline;
      return;
    }
    if (message) btn.title = message;
    const delay = state === 'done' ? 1600 : 3500;
    resetTimers.set(
      btn,
      setTimeout(() => {
        resetTimers.delete(btn);
        btn.dataset.state = 'idle';
        btn.title = baseline;
      }, delay),
    );
  }

  /** Add an inline button right after a PDF link (idempotent). */
  function attachButton(anchor) {
    const old = inlineButtons.get(anchor);
    if (old?.isConnected && anchor.nextElementSibling === old && old.dataset.url === resolveUrl(anchor.getAttribute('href'), anchor.baseURI)) return;
    if (old) old.remove();

    const url = resolveUrl(anchor.getAttribute('href'), anchor.baseURI);
    if (!url) return;

    const btn = createButton('inline');
    btn.dataset.url = url;
    btn.classList.toggle('pdfdl-has-label', settings.showLabels);

    // Prefer an explicit download="report.pdf" name when the link provides one.
    const filename = anchorFilename(anchor, url);
    const name = FILE_EXT_RE.test(filename) ? filename : describeUrl(url);
    btn.title = `Download ${name}`;
    btn.setAttribute('aria-label', btn.title);
    baselineTitles.set(btn, btn.title);

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = resolveUrl(anchor.getAttribute('href'), anchor.baseURI);
      if (current && isPdfAnchor(anchor)) handleDownload(btn, current, anchorFilename(anchor, current));
    });

    anchor.insertAdjacentElement('afterend', btn);
    inlineButtons.set(anchor, btn);
  }

  function refreshLabels() {
    document.querySelectorAll(`.${BTN_CLASS}:not(.${OVERLAY_CLASS})`).forEach((btn) => {
      btn.classList.toggle('pdfdl-has-label', settings.showLabels);
    });
  }

  function removeAllButtons() {
    for (const btn of inlineButtons.values()) btn.remove();
    inlineButtons.clear();
  }

  // ---------------------------------------------------------------------------
  // Downloading
  // ---------------------------------------------------------------------------

  async function requestBackgroundDownload(url, hint) {
    try {
      const filename = PDFDL_CBR_EXT_RE.test(hint || '') && !PDFDL_CBR_EXT_RE.test(filenameFromUrl(url)) ? hint : undefined;
      const response = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_PDF', url, filename });
      return response && typeof response === 'object'
        ? response
        : { ok: false, error: 'No response from the extension' };
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'Extension context was lost' };
    }
  }

  async function handleDownload(btn, url, hint) {
    if (!url || btn.dataset.state === 'busy') return;
    setButtonState(btn, 'busy');

    if (/^(blob|data):/i.test(url)) {
      try { await inPageDownload(url, hint); setButtonState(btn, 'done'); }
      catch (error) { setButtonState(btn, 'error', error.message); }
      return;
    }
    const result = await requestBackgroundDownload(url, hint);
    if (result.ok) {
      setButtonState(btn, 'done');
      return;
    }

    // Fallback for the rare cases where chrome.downloads rejects the URL:
    // fetch the file in page context (sends the page's cookies) and save the blob.
    try {
      await inPageDownload(url, hint);
      setButtonState(btn, 'done');
    } catch (error) {
      console.warn('[PDF Download Buttons] Download failed:', error, result);
      setButtonState(btn, 'error', `Download failed — ${(error && error.message) || result.error || 'unknown error'}`);
    }
  }

  async function inPageDownload(url, hint) {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
    const headerName = pdfdlDispositionName(response.headers.get('Content-Disposition'));
    const expectedCbr = [headerName, hint, pdfdlUrlName(url)].some(name => PDFDL_CBR_EXT_RE.test(name || '')) || pdfdlMimeKind(blob.type) === 'cbr';
    const kind = pdfdlByteKind(bytes, blob.type, expectedCbr ? 'comic.cbr' : '');
    if (!kind || (expectedCbr && kind !== 'cbr')) {
      throw new Error('The server did not return the expected PDF or CBR file');
    }

    const blobUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filenameFromResponse(response, url, kind, hint);
      link.rel = 'noopener';
      link.style.display = 'none';
      document.documentElement.appendChild(link);
      link.click();
      link.remove();
    } finally {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }
  }

  function filenameFromResponse(response, url, kind = 'pdf', hint = '') {
    const header = response.headers.get('Content-Disposition') || '';
    let name = '';

    const extended = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
    if (extended) {
      try {
        name = safeDecode(extended[1].trim().replace(/^"|"$/g, ''));
      } catch {
        /* fall through to the plain parameter */
      }
    }
    if (!name) {
      const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
      if (plain) name = (plain[1] || plain[2] || '').trim();
    }
    if (!name) name = FILE_EXT_RE.test(hint) ? hint : (pdfdlUrlName(url) || filenameFromUrl(url));
    if (/^(blob|data):/i.test(url) && !FILE_EXT_RE.test(name)) name = '';

    name = (name || '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!name) name = kind === 'cbr' ? 'comic.cbr' : 'document.pdf';
    if (!name.toLowerCase().endsWith('.' + kind)) name = name.replace(/\.(pdf|cbr|rar)$/i, '') + '.' + kind;
    return name;
  }

  // ---------------------------------------------------------------------------
  // Scanning + mutation observer
  // ---------------------------------------------------------------------------

  function scan(root) {
    if (!settings.enabled) return;
    for (const [anchor, btn] of inlineButtons) {
      if (!anchor.isConnected || !isPdfAnchor(anchor) || !resolveUrl(anchor.getAttribute('href'), anchor.baseURI)) {
        btn.remove(); inlineButtons.delete(anchor);
      }
    }
    const scope = root && root.nodeType === Node.ELEMENT_NODE ? root : document;
    const anchors = [];
    if (scope instanceof HTMLAnchorElement && scope.hasAttribute('href')) anchors.push(scope);
    if (scope.querySelectorAll) anchors.push(...scope.querySelectorAll('a[href]'));
    for (const anchor of anchors) {
      if (isPdfAnchor(anchor)) attachButton(anchor);
    }
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href','src','data','type','download','value','name'] });
  }

  function stopObserver() {
    if (!observer) return;
    observer.disconnect();
    observer = null;
  }

  function onMutations(mutations) {
    let dirty = false;
    for (const mutation of mutations) {
      if (mutation.target instanceof Element && mutation.target.closest('.pdfdl-network-panel')) continue;
      if (mutation.type === 'attributes') {
        pendingFullScan = true; dirty = true; continue;
      }
      if (mutation.removedNodes.length) { pendingFullScan = true; dirty = true; }
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.classList.contains(BTN_CLASS) || node.classList.contains('pdfdl-network-panel')) continue; // our own button
        pendingRoots.add(node);
        dirty = true;
      }
      for (const node of mutation.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.classList.contains(BTN_CLASS)) {
          // A site re-rendered and wiped one of our buttons: rescan everything.
          pendingFullScan = true;
          dirty = true;
        }
      }
    }
    if (dirty) scheduleScan();
  }

  function scheduleScan() {
    if (scanTimer !== null) return;
    scanTimer = setTimeout(flushScan, 60);
  }

  function flushScan() {
    scanTimer = null;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    const full = pendingFullScan;
    pendingFullScan = false;
    if (!settings.enabled) return;

    if (full) {
      scan(document);
    } else {
      for (const root of roots) {
        if (root.isConnected) scan(root);
      }
    }
    updateOverlays();
    updateNetworkPanel();
  }

  // ---------------------------------------------------------------------------
  // Overlay buttons on embedded PDF viewers
  // ---------------------------------------------------------------------------

  function updateOverlays() {
    if (!settings.enabled || !settings.showEmbeds) {
      removeAllOverlays();
      return;
    }

    const live = new Set();
    for (const el of document.querySelectorAll(EMBED_SELECTOR)) {
      if (!isPdfEmbed(el)) continue;
      const url = embedUrl(el);
      if (!url) continue;
      if (!overlays.has(el) || overlays.get(el).dataset.url !== url || !overlays.get(el).isConnected) {
        overlays.get(el)?.remove();
        overlays.set(el, createOverlayButton(el, url));
      }
      live.add(el);
    }

    for (const [el, btn] of overlays) {
      if (!live.has(el) || !el.isConnected) {
        btn.remove();
        overlays.delete(el);
      }
    }

    if (overlays.size) startOverlayTracking();
    else stopOverlayTracking();
    positionOverlays();
  }

  function createOverlayButton(el, url) {
    const btn = createButton('overlay');
    btn.dataset.url = url;
    btn.classList.add('pdfdl-offscreen'); // shown once positioned
    btn.title = `Download ${describeUrl(url)}`;
    if (PDFDL_CBR_EXT_RE.test(embedFilename(el, url))) btn.querySelector('.pdfdl-label').textContent = 'Download CBR';
    btn.setAttribute('aria-label', btn.title);
    baselineTitles.set(btn, btn.title);
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = embedUrl(el);
      if (current && isPdfEmbed(el)) handleDownload(btn, current, embedFilename(el, current));
    });
    document.documentElement.appendChild(btn);
    return btn;
  }

  function removeAllOverlays() {
    for (const btn of overlays.values()) btn.remove();
    overlays.clear();
    stopOverlayTracking();
  }

  function startOverlayTracking() {
    if (overlayInterval === null) {
      overlayInterval = setInterval(() => {
        if (overlays.size) positionOverlays();
        else stopOverlayTracking();
      }, 700);
    }
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
  }

  function stopOverlayTracking() {
    if (overlayInterval !== null) {
      clearInterval(overlayInterval);
      overlayInterval = null;
    }
    window.removeEventListener('scroll', onViewportChange, { capture: true });
    window.removeEventListener('resize', onViewportChange);
    if (overlayRaf) {
      cancelAnimationFrame(overlayRaf);
      overlayRaf = 0;
    }
  }

  function onViewportChange() {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = 0;
      positionOverlays();
    });
  }

  function positionOverlays() {
    if (!overlays.size) return;
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const [el, btn] of overlays) {
      if (!el.isConnected) {
        btn.remove();
        overlays.delete(el);
        continue;
      }
      const rect = el.getBoundingClientRect();
      const visible =
        rect.width >= 160 && rect.height >= 90 && rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
      if (!visible) {
        btn.classList.add('pdfdl-offscreen');
        continue;
      }
      btn.classList.remove('pdfdl-offscreen');

      const width = btn.offsetWidth || 140;
      const height = btn.offsetHeight || 30;
      const left = Math.min(Math.max(rect.right - margin - width, 4), Math.max(4, vw - width - 4));
      const top = Math.min(Math.max(rect.top + margin, 4), Math.max(4, vh - height - 4));
      btn.style.setProperty('--pdfdl-left', `${Math.round(left)}px`);
      btn.style.setProperty('--pdfdl-top', `${Math.round(top)}px`);
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  function enable() {
    startObserver();
    scan(document);
    updateOverlays();
    updateNetworkPanel();
  }

  function disable() {
    stopObserver();
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    pendingRoots.clear();
    pendingFullScan = false;
    removeAllButtons();
    removeAllOverlays();
    networkPanel?.remove(); networkPanel = null;
  }

  function applySettings(next) {
    const previous = settings;
    settings = { ...settings, ...next };

    if (!settings.enabled) {
      if (previous.enabled) disable();
      return;
    }
    if (!previous.enabled) {
      enable();
      return;
    }
    if (previous.showLabels !== settings.showLabels) refreshLabels();
    if (previous.showEmbeds !== settings.showEmbeds) updateOverlays();
    updateNetworkPanel();
  }

  // ---------------------------------------------------------------------------
  // Popup API
  // ---------------------------------------------------------------------------

  function collectPdfs() {
    const seen = new Map();
    const add = (url, label, file) => {
      if (url && !seen.has(url)) seen.set(url, { url, label, file: file || '' });
    };

    for (const anchor of document.querySelectorAll('a[href]')) {
      if (!isPdfAnchor(anchor)) continue;
      const url = resolveUrl(anchor.getAttribute('href'), anchor.baseURI);
      if (!url) continue;
      const text = (anchor.innerText || anchor.textContent || '').replace(/\s+/g, ' ').trim();
      const label = text && text.length <= 80 ? text : describeUrl(url);
      add(url, label, anchorFilename(anchor, url));
    }

    if (settings.showEmbeds) {
      for (const el of document.querySelectorAll(EMBED_SELECTOR)) {
        if (!isPdfEmbed(el)) continue;
        const url = embedUrl(el);
        if (url) add(url, describeUrl(url), embedFilename(el, url));
      }
    }
    return [...seen.values()];
  }

  // A viewer can fetch PDF bytes without exposing a link or embed. Offer those
  // verified network URLs in a compact, top-frame-only download panel.
  function updateNetworkPanel() {
    if (window !== window.top) return;
    const key = raw => { try { const u = new URL(raw); u.hash = ''; return u.href; } catch { return raw; } };
    const domUrls = new Set(collectPdfs().map(pdf => key(pdf.url)));
    for (const el of document.querySelectorAll(EMBED_SELECTOR)) {
      if (isPdfEmbed(el)) { const url = embedUrl(el); if (url) domUrls.add(key(url)); }
    }
    const missing = settings.enabled ? networkPdfs.filter(pdf => !domUrls.has(key(pdf.url))) : [];
    const signature = JSON.stringify(missing.map(pdf => pdf.url));
    if (networkPanel?.isConnected && networkPanel.dataset.signature === signature) return;
    networkPanel?.remove(); networkPanel = null;
    if (!missing.length) return;
    const panel = document.createElement('div');
    panel.className = 'pdfdl-network-panel';
    panel.dataset.signature = signature;
    for (const pdf of missing) {
      const btn = createButton('inline');
      btn.classList.add('pdfdl-has-label');
      btn.querySelector('.pdfdl-label').textContent = 'Download ' + (pdf.file || 'PDF');
      btn.title = 'Download ' + (pdf.file || 'PDF');
      btn.setAttribute('aria-label', btn.title);
      baselineTitles.set(btn, btn.title);
      btn.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); handleDownload(btn, pdf.url, pdf.file); });
      panel.appendChild(btn);
    }
    document.documentElement.appendChild(panel);
    networkPanel = panel;
  }

  function acceptNetwork(pdfs) {
    networkPdfs = Array.isArray(pdfs) ? pdfs : [];
    if (settings.enabled) { pendingFullScan = true; scheduleScan(); }
  }

  function getPageState() {
    const pdfs = collectPdfs();
    return { enabled: settings.enabled, pdfs };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'NETWORK_PDFS') { acceptNetwork(message.pdfs); return false; }
    if (message?.type === 'DOWNLOAD_LOCAL_PDF' && /^(blob|data):/i.test(message.url || '')) {
      inPageDownload(message.url, message.filename).then(() => sendResponse({ ok: true }), error => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (!message || message.type !== 'GET_PAGE_STATE') return false;
    sendResponse(getPageState());
    return false;
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function init() {
    try {
      const stored = await chrome.storage.sync.get(PDFDL_DEFAULTS);
      settings = { ...PDFDL_DEFAULTS, ...stored };
    } catch {
      /* storage unavailable: keep defaults */
    }

    if (settings.enabled) enable();
    chrome.runtime.sendMessage({ type: 'GET_NETWORK_PDFS' }).then(result => acceptNetwork(result?.pdfs)).catch(() => {});

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync') return;
      const next = {};
      let changed = false;
      for (const key of Object.keys(PDFDL_DEFAULTS)) {
        if (Object.prototype.hasOwnProperty.call(changes, key)) {
          next[key] = changes[key].newValue ?? PDFDL_DEFAULTS[key];
          changed = true;
        }
      }
      if (changed) applySettings(next);
    });
  }

  init();
})();
