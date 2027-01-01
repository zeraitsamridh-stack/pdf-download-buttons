import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const file = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const event = { addListener() {} };
const defaults = { enabled: true, showLabels: false, showEmbeds: true, saveAs: false };
const chrome = {
  runtime: { onMessage: event, onInstalled: event },
  storage: { onChanged: event },
  webRequest: { onHeadersReceived: event },
  webNavigation: { onBeforeNavigate: event },
  tabs: { onRemoved: event },
};
const context = vm.createContext({ chrome, URL, importScripts() {}, console });
vm.runInContext(file('settings.js'), context);
vm.runInContext(file('background.js') + '\n globalThis.helpers = {responsePdf};', context);
const responsePdf = context.helpers.responsePdf;
const base = { tabId: 7, frameId: 0, method: 'GET', statusCode: 200, url: 'https://example.test/doc/42#page=2' };
const header = (name, value) => ({ name, value });
let pdf = responsePdf({ ...base, responseHeaders: [header('content-type','application/pdf'), header('content-disposition','inline; filename="report.pdf"')] });
assert.equal(pdf.url, 'https://example.test/doc/42');
assert.equal(pdf.file,'report.pdf');
assert.equal(responsePdf({ ...base, responseHeaders: [header('Content-Type','text/html')] }), null);
assert.equal(responsePdf({ ...base, method:'POST', responseHeaders: [header('Content-Type','application/pdf')] }), null);
assert.equal(responsePdf({ ...base, statusCode:403, responseHeaders: [header('Content-Type','application/pdf')] }), null);
assert.equal(responsePdf({ ...base, responseHeaders: [header('Content-Type','application/octet-stream'),header('Content-Disposition',"attachment; filename*=UTF-8''my%20report.pdf")] }).file,'my report.pdf');
class Anchor {
  constructor(attrs) { this.attrs = attrs; this.baseURI = 'https://example.test/'; this.textContent = ''; this.title = ''; }
  getAttribute(name) { return this.attrs[name] ?? null; }
}
const dom = vm.createContext({ chrome, URL, HTMLAnchorElement: Anchor, TextDecoder, location:{href:'https://example.test/'}, console,
  fetch: () => Promise.reject(new Error('unavailable'))
});
const script = file('content.js').replace('  init();', '  globalThis.helpers = { resolveUrl, isPdfUrl, acceptNetwork(pdfs) { networkPdfs = pdfs; }, settings() { return settings; }, applySettings, isPdfAnchor, anchorFilename, filenameFromResponse, suggestedFilename, pdfdlByteKind };');
vm.runInContext(file('settings.js'), dom);
vm.runInContext(script, dom);
const h=dom.helpers;
assert.equal(h.isPdfUrl('/a.PDF?x=1#page=2'), true);
assert.equal(h.isPdfUrl('/about'), false);
assert.equal(h.resolveUrl('/viewer.html?file=%2Fdoc%2F42'), 'https://example.test/doc/42');
assert.equal(h.resolveUrl('/download?file=report.pdf'), 'https://example.test/download?file=report.pdf');
assert.equal(h.isPdfUrl('data:application/pdf;base64,JVBERi0='), true);
h.acceptNetwork([pdf]);
assert.equal(h.isPdfUrl('/doc/42#page=4'), true);
assert.equal(h.isPdfUrl('/doc/43'), false);

assert.equal(h.isPdfAnchor(new Anchor({ href: '/comic/opaque', download: 'chapter.CBR' })), true);
assert.equal(h.anchorFilename(new Anchor({ href: '/comic/opaque', download: 'chapter.CBR' }), 'https://example.test/comic/opaque'), 'chapter.CBR');
assert.equal(h.isPdfAnchor(new Anchor({ href: '/comic/opaque', type: 'application/vnd.comicbook-rar' })), true);
assert.equal(h.anchorFilename(new Anchor({ href: '/comic/opaque', type: 'application/vnd.comicbook-rar' }), 'https://example.test/comic/opaque'), 'comic.cbr');
assert.equal(h.isPdfUrl('/comics/Issue%201.CBR?token=abc#chapter=1'), true);
assert.equal(h.isPdfUrl('/get?file=Issue%201.cbr'), true);
assert.equal(h.isPdfUrl('/a.rar'), false);
assert.equal(h.isPdfUrl('/a.cbr.html'), false);
assert.equal(h.isPdfUrl('data:application/vnd.comicbook-rar;base64,UmFyIQ=='), true);
const cbr = responsePdf({ ...base, url:'https://example.test/files/42', responseHeaders: [header('Content-Type','application/vnd.comicbook-rar')] });
assert.equal(cbr.file, 'comic.cbr');
assert.equal(responsePdf({ ...base, responseHeaders:[header('Content-Type','application/vnd.rar'), header('Content-Disposition','attachment; filename="chapter.cbr"')] }).file,'chapter.cbr');
assert.equal(responsePdf({ ...base, url:'https://example.test/chapter.CBR', responseHeaders:[header('Content-Type','application/octet-stream')] }).file,'chapter.CBR');
assert.equal(responsePdf({ ...base, responseHeaders:[header('Content-Type','application/vnd.rar'), header('Content-Disposition','attachment; filename="backup.rar"')] }),null);
assert.equal(responsePdf({ ...base, url:'https://example.test/test.cbr', responseHeaders:[header('Content-Type','text/html')] }),null);
assert.equal(h.pdfdlByteKind(new Uint8Array([82,97,114,33,26,7,0]),'application/x-cbr',''),'cbr');
assert.equal(h.pdfdlByteKind(new Uint8Array([82,97,114,33,26,7,1,0]),'application/vnd.rar','chapter.cbr'),'cbr');
assert.equal(h.pdfdlByteKind(new Uint8Array([82,97,114,33,26,7,0]),'application/vnd.rar','backup.rar'),null);
assert.equal(h.pdfdlByteKind(new TextEncoder().encode('%PDF-1.4'),'application/pdf',''),'pdf');
assert.equal(h.filenameFromResponse({headers:{get:()=>''}},'blob:https://example.test/abc','cbr','chapter.cbr'),'chapter.cbr');
assert.equal(h.filenameFromResponse({headers:{get:()=>''}},'data:application/vnd.comicbook-rar;base64,abcd','cbr'),'comic.cbr');
h.acceptNetwork([cbr]);
assert.equal(h.isPdfUrl('/files/42'),true);
assert.equal(h.suggestedFilename('https://example.test/files/42'),'comic.cbr');
console.log('PASS: PDF and CBR URL, MIME, header, RAR signature, filename and network matching checks.');


