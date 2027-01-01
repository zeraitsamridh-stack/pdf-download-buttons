/*
 * Shared defaults for PDF Download Buttons.
 * Loaded as a classic script by the service worker (importScripts), the popup
 * (<script>) and the content scripts (manifest "js" list), so all three
 * contexts agree on the same keys and default values.
 */
const PDFDL_DEFAULTS = Object.freeze({
  enabled: true, // master switch: show buttons at all
  showLabels: false, // inline buttons show the word "Download" next to the icon
  showEmbeds: true, // overlay button on embedded PDF viewers (iframe/embed/object)
  saveAs: false, // ask where to save each file
});


// Shared file-type rules. A generic RAR archive is not automatically a comic.
const PDFDL_FILE_EXT_RE = /\.(pdf|cbr)$/i;
const PDFDL_CBR_EXT_RE = /\.cbr$/i;
const PDFDL_FILE_MIME_RE = /^application\/(?:pdf|vnd\.comicbook-rar|x-cbr|cbr)\s*(;|$)/i;
function pdfdlMimeKind(mime) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (['application/vnd.comicbook-rar', 'application/x-cbr', 'application/cbr'].includes(type)) return 'cbr';
  return null;
}
function pdfdlUrlName(raw) {
  try {
    const u = new URL(raw);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    let name;
    try { name = decodeURIComponent(last); } catch { name = last; }
    if (PDFDL_FILE_EXT_RE.test(name)) return name;
    for (const value of u.searchParams.values()) {
      if (PDFDL_FILE_EXT_RE.test(value.trim())) return value.trim().split(/[\\/]/).pop();
    }
  } catch {}
  return '';
}
function pdfdlDispositionName(disposition) {
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition || '');
  if (extended) {
    try { return decodeURIComponent(extended[1].trim().replace(/^"|"$/g, '')); } catch {}
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition || '');
  return plain ? (plain[1] || plain[2]).trim() : '';
}
function pdfdlResponseKind(mime, filename, url) {
  const explicit = pdfdlMimeKind(mime);
  if (explicit) return explicit;
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  const name = filename || pdfdlUrlName(url);
  if (type === 'application/octet-stream' && /\.pdf$/i.test(name)) return 'pdf';
  if (['application/octet-stream', 'application/x-rar-compressed', 'application/vnd.rar', 'application/x-rar'].includes(type) && PDFDL_CBR_EXT_RE.test(name)) return 'cbr';
  return null;
}
function pdfdlByteKind(bytes, mime, filename) {
  const prefix = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07];
  const rar = prefix.every((byte, index) => bytes[index] === byte) &&
    (bytes[6] === 0 || (bytes[6] === 1 && bytes[7] === 0));
  if (rar) return pdfdlMimeKind(mime) === 'cbr' || PDFDL_CBR_EXT_RE.test(filename || '') ? 'cbr' : null;
  if (new TextDecoder().decode(bytes).includes('%PDF-')) return 'pdf';
  return null;
}
