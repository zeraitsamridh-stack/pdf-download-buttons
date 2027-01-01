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
const context = vm.createContext({ chrome, URL, PDFDL_DEFAULTS: defaults, importScripts() {}, console });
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
const dom = vm.createContext({ chrome, URL, PDFDL_DEFAULTS: defaults, location:{href:'https://example.test/'}, console,
  fetch: () => Promise.reject(new Error('unavailable'))
});
const script = file('content.js').replace('  init();', '  globalThis.helpers = { resolveUrl, isPdfUrl, acceptNetwork(pdfs) { networkPdfs = pdfs; }, settings() { return settings; }, applySettings };');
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
console.log('PASS: network MIME, opaque URL, filename, HTTP failure, viewer wrapper, data PDF and network matching.');

