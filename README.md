# PDF Download Buttons

A Chrome extension (Manifest V3) that automatically detects PDF and CBR comic archive links on web pages and adds a one-click **download button** next to each one. No more opening a PDF in the browser viewer just to hit save — and no more hunting through pages for the files you want.

<p align="center">
  <img src="docs/popup.png" alt="Popup showing 8 detected PDFs with download buttons and options" width="344">
</p>

## Features

- **Automatic detection** — scans pages and their accessible frames for links that point to PDFs (see [how detection works](#how-detection-works)).
- **One-click downloads** — a compact red download button is inserted right after each PDF link. Clicking it saves the file through Chrome's download manager, so server-provided filenames (`Content-Disposition`) and cookies are respected.
- **Embedded PDF viewers** — pages that embed a PDF in an `<iframe>`, `<embed>` or `<object>` get a floating **Download PDF** button in the corner of the viewer.
- **Works on dynamic pages** — a `MutationObserver` picks up PDF links added later (single-page apps, infinite scroll, lazy-loaded content, tabs, accordions).
- **Popup** — click the toolbar icon to see how many PDFs were found on the current tab, download any of them individually, or **Download all** with one click.
- **Options** — pause everything with a master switch, show text labels on buttons, turn embedded-viewer buttons on/off, or ask where to save each file.
- **Polite UI** — button feedback (spinner → green check / amber warning), light & dark popup theme, reduced-motion support.
- **Zero dependencies, zero build step, zero tracking** — plain JavaScript, CSS and HTML.

## Install (unpacked)

1. Clone or download this repository.
2. Open `chrome://extensions` in Chrome (or `edge://extensions` in Edge, `brave://extensions` in Brave, etc.).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. Open a page with PDF links. Tabs that were already open before installing need a reload; new tabs are scanned automatically.

> Requires Chrome 106 or newer (Manifest V3 with promise-based APIs).

## Usage

| Where | What you get |
| --- | --- |
| Next to a PDF link | Red download button. Click it and the file is saved straight to your Downloads folder. |
| Corner of an embedded PDF viewer | Floating **Download PDF** pill. |
| Toolbar popup | Count of PDFs on the page, a list with per-file download buttons, **Download all**, and the options. |

The button briefly shows its progress: a spinner while the download is being started, a green check when it worked, or an amber warning with the error message in its tooltip if it failed.

### Options

| Option | Default | What it does |
| --- | --- | --- |
| Enabled (header switch) | on | Master switch. When off, all buttons are removed from every page until you turn it back on. |
| Show text labels on buttons | off | Inline buttons show the word **Download** next to the icon. |
| Add a button to embedded PDF viewers | on | Shows the floating **Download PDF** button on embedded `<iframe>` / `<embed>` / `<object>` PDFs. |
| Ask where to save each file | off | Opens the "Save as" dialog for every download instead of saving silently. |

Settings are stored with `chrome.storage.sync` (so they follow your Chrome profile) and apply to open tabs immediately — no reload needed.

## CBR comic archive support (1.2)

CBR links are recognized case-insensitively in URL paths, query filenames, and download attributes. CBR-specific MIME types and binary/RAR responses with an explicit CBR filename also work. Generic RAR archives without a CBR hint are not treated as comics. The same inline buttons, popup, dynamic-page monitoring, and download flow apply to both formats. The extension does not open or unpack comic archives.

## How detection works

A link is treated as a PDF link when any of these is true:

| Rule | Example |
| --- | --- |
| The path ends in `.pdf` (any case, optional trailing slash, query/hash allowed) | `https://example.com/reports/annual-2026.pdf?dl=1` |
| A query parameter value is a `.pdf` file name | `https://example.com/download?file=invoice.pdf&id=2` |
| The link declares `type="application/pdf"` | `<a href="/docs/manual" type="application/pdf">` |
| The `download` attribute names a `.pdf` file | `<a href="/get/5" download="contract.pdf">` |
| An `iframe` / `embed` / `object` points to a PDF, has `type="application/pdf"`, or an `<object>` has a `<param name="src">` / `movie` pointing to one | `<iframe src="/docs/embedded.pdf">` |

Deliberately **not** detected, to avoid false buttons:

- Paths that merely contain `.pdf` in the middle: `/docs/report.pdf/view`
- Search queries that mention PDF: `/search?q=pdf`
- `#fragment` links and `mailto:` / `javascript:` URLs
- The page you are on when it is itself a PDF opened in Chrome's built-in viewer (Chrome does not run extensions there — use the viewer's own download button)

## Additional detection in 1.1

- PDF response headers detect extensionless endpoints and fetch/XHR-based viewers, with a floating download button when there is no visible PDF link.
- Existing link or embed attribute changes trigger re-detection and removal of stale buttons.
- Accessible frame contents, known viewer wrapper URLs, and available PDF Blob/data links are supported. Native browser PDF tabs still cannot receive an injected button; the extension toolbar popup can show observed PDF responses.

## How downloads work

1. Clicking a button sends `{ type: 'DOWNLOAD_PDF', url }` to the background service worker.
2. The service worker calls `chrome.downloads.download({ url, saveAs })`. No filename override is passed, so Chrome uses `Content-Disposition` or the URL — whichever gives the better name. Redirects and cookies are handled by the browser.
3. If `chrome.downloads` rejects the URL outright, the content script falls back to fetching the file in the page's context (so the page's cookies are sent) and saving the resulting blob with the name from `Content-Disposition`.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `downloads` | To save the PDF when you click a button or **Download all**. |
| `storage` | To remember options and keep per-tab PDF response URLs in session storage. |
| `webRequest` | Observe response headers for files actually requested by the browser. |
| `webNavigation` | Clear stale detections on navigation and enumerate frames for the popup. |
| Host permissions (`<all_urls>`) | To run the content script that finds PDF links on any site you visit, and to let the popup ask the active tab what it found. |

The extension has no servers or analytics. Observed PDF response URLs are kept in extension session storage for the current tab, capped at 100; they are cleared on navigation or tab closure. No arbitrary HTTP crawling; a limited same-origin HEAD request can verify a link explicitly labelled PDF. Blob/data PDFs are handled locally when available.

## Project structure

```text
pdf-download-buttons/
├── manifest.json         # Manifest V3 definition
├── settings.js           # Shared option keys + defaults (worker, popup, content scripts)
├── background.js         # Service worker: owns all chrome.downloads calls
├── content.js            # Detection, button injection, overlays, popup API
├── content.css           # Styles for injected buttons (isolated with !important + pdfdl- prefix)
├── popup.html/.css/.js   # Toolbar popup: stats, PDF list, Download all, options
├── icons/                # icon16/32/48/128.png
├── docs/popup.png        # Screenshot used in this README
├── scripts/make_icons.py # Regenerates the icons (Pillow)
├── test/e2e.mjs          # End-to-end test driving a real browser over DevTools
├── LICENSE               # MIT
└── .gitignore
```

## Development

There is no build step — edit the files and reload the extension.

- **Reload after changes:** `chrome://extensions` → reload icon on the card → refresh the test page.
- **Debug the content script:** open DevTools on a page → Console; the content script's logs are prefixed with `[PDF Download Buttons]`. Pick the extension's context in the Console's context dropdown to inspect it.
- **Debug the service worker:** `chrome://extensions` → **Inspect views: service worker**.
- **Syntax check:** `node --check background.js content.js popup.js settings.js test/e2e.mjs`
- **Regenerate icons:** `python scripts/make_icons.py` (needs `pip install pillow`)

### End-to-end test

`test/e2e.mjs` launches a real browser with the unpacked extension, serves a fixture page of PDF and non-PDF links, and drives everything over the DevTools protocol. It needs Node 22+ and no npm packages.

```bash
node test/e2e.mjs
```

It verifies:

1. Inline buttons appear after PDF links and **not** after non-PDF links.
2. Dynamically inserted PDF links get a button.
3. Embedded PDF viewers (`<iframe>`, `<embed>`) get a correctly positioned overlay button.
4. Clicking buttons (inline, dynamic, overlay) downloads real files to disk with the expected names.
5. Changing settings in `chrome.storage` updates open pages live (labels, overlays, master switch).
6. The popup renders the detected PDFs, its own options, and **Download all** starts every download.

Environment variables:

| Variable | Effect |
| --- | --- |
| `CHROME_PATH` | Browser binary to use (auto-detected otherwise). |
| `PDFDL_SCREENSHOTS=dir` | Saves `page.png`, `popup-light.png` and `popup-dark.png` to `dir`. |
| `PDFDL_DEBUG=1` | Prints diagnostics (targets, console output, snapshot) and exits. |

> **Note:** Branded Google Chrome builds since version 137 ignore the `--load-extension` command-line flag, so the test cannot load the unpacked extension there. Point `CHROME_PATH` at **Microsoft Edge**, a **Chromium** build, or **Chrome for Testing**, for example:
>
> ```powershell
> $env:CHROME_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"; node test/e2e.mjs
> ```
>
> Loading the extension normally via `chrome://extensions` → **Load unpacked** is unaffected by this.

## Limitations

- **PDF tabs themselves:** when the active tab is a PDF opened in Chrome's built-in viewer, extensions don't run, so no button is added. Use Chrome's viewer toolbar or the popup on the page that links to it.
- **Restricted pages:** `chrome://` pages, the Chrome Web Store and other extensions' pages can't be scanned. The popup explains this when opened there.
- **Unvisited URLs with no PDF hint:** arbitrary links are not fetched speculatively. Explicit PDF-labelled same-origin links are checked with a bounded HEAD request; once a GET returns PDF response headers, the extension detects that URL.
- **Frames:** accessible child frames are scanned; browser-restricted or sandboxed frames can still be inaccessible.
- **Links that are really viewers:** a URL that only wraps a PDF (for example a third-party document viewer with the PDF URL in a query parameter) is detected by the query-parameter rule, but the downloaded file may be the viewer's HTML page rather than the PDF. The button tooltip shows the file name it expects; check the download if in doubt.
- **One-time / referer-protected links:** a few servers reject download requests that don't come from a click on their own page. The page-context fallback covers cookie-authenticated links that allow CORS or are same-origin; otherwise the button shows an amber warning.

## License

[MIT](LICENSE)
