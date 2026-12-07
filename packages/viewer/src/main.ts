import "./style.css";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import pdfFontUrl from "@ecm/shared/assets/fonts/DejaVuSans.ttf?url";
import {
  VIEWER_LOCALES,
  appLocaleCandidates,
  garageSwitch,
  mountViewer,
  parseViewGeometry,
  pickLocale,
  saveLocale,
  setUpPwa,
  viewerTranslator,
  type Database,
  type PdfExportOptions,
} from "@ecm/shared";

// Service Worker registration + the standalone-aware GoatCounter gate —
// see packages/shared/src/pwa.ts.
setUpPwa();

// The standalone full-page app: renders into the page's own #app div (light
// DOM, no shadow root — `root` defaults to `document`), full toolbar, reads
// its initial catalog from `?src=` and keeps the address bar in sync with
// whatever gets opened afterwards. See packages/shared/src/viewerEngine.ts
// for the actual behavior — this file is just how the standalone page wires
// it up; packages/viewer-embed wires the same engine up as a Web Component.
const params = new URLSearchParams(location.search);
// The rest of a deep link (see the OneDrive backlog's QR-viewer item and
// mountViewer's own doc) — which image/hotspot to jump straight to once
// `src` has loaded, so a shared link/QR reproduces exactly what the
// sharer was looking at, not just the catalog's cover.
const initialImageId = params.has("image") ? Number(params.get("image")) : undefined;
const initialLinkId = params.has("link") ? Number(params.get("link")) : undefined;
// zoom, cx, cy and rect=x,y,w,h — where the sharer had scrolled and what they
// had highlighted (see view.ts). Links without them open as before.
const initialGeometry = parseViewGeometry(params);
// A protected catalog's password, when the sharer chose to put it into the
// link ("Share view…" → include the password). It lives in the fragment, so
// it is never sent to the server that hosts the catalog.
const initialKey = new URLSearchParams(location.hash.slice(1)).get("key") ?? undefined;

// The font bytes are only ever needed once someone actually clicks
// "Export PDF…" — fetched lazily and cached, same reasoning as the dynamic
// import() below. mountViewer's own `exportPdf` option doc explains why
// this (pdfExport.ts + pdf-lib + @pdf-lib/fontkit) is resolved here rather
// than inside viewerEngine.ts itself.
let pdfFontBytesPromise: Promise<Uint8Array> | null = null;

async function exportPdf(db: Database, options: PdfExportOptions): Promise<Uint8Array> {
  if (!pdfFontBytesPromise) {
    pdfFontBytesPromise = fetch(pdfFontUrl)
      .then((r) => r.arrayBuffer())
      .then((buf) => new Uint8Array(buf));
  }
  try {
    const [{ exportCatalogPdf }, fontBytes] = await Promise.all([import("../../shared/src/pdfExport.js"), pdfFontBytesPromise]);
    return await exportCatalogPdf(db, fontBytes, options);
  } catch (err) {
    pdfFontBytesPromise = null; // let a retry re-fetch, in case the failure was a network blip fetching the font
    throw err;
  }
}

// Saved choice → browser language → English. The standalone app owns the
// whole page, so it also sets <html lang> for screen readers and hyphenation.
const locale = pickLocale(appLocaleCandidates(VIEWER_LOCALES), VIEWER_LOCALES);
// <html lang> and the tab title live in the static page, outside mountViewer.
function applyPageLocale(l: string) {
  document.documentElement.lang = l;
  document.title = viewerTranslator(l)("toolbar.title");
}
applyPageLocale(locale);

// Tapalog Garage owners turn on "In garage" buttons with ?garage=on (tapalog.com/garage/
// links to it) and off with ?garage=off; the choice is remembered. Never inside another
// site's frame. The switch leaves the address bar, so a link shared later doesn't carry it.
const garageButtons =
  window.parent === window &&
  garageSwitch(
    params,
    (() => {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    })(),
  );
// Following one of those links says what it did: a bar at the bottom, until closed.
function garageNotice(asked: string | null) {
  if (window.parent !== window || (asked !== "on" && asked !== "off")) return null;
  const bar = document.createElement("div");
  bar.className = "garage-notice";
  bar.setAttribute("role", "status");
  const render = (l: string) => {
    const t = viewerTranslator(l);
    const text = document.createElement("span");
    text.textContent = t(asked === "on" ? "garage.on" : "garage.off");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "garage-notice-close";
    close.textContent = "×";
    close.title = t("action.close");
    close.setAttribute("aria-label", t("action.close"));
    close.onclick = () => bar.remove();
    const parts: Node[] = [text];
    if (asked === "on") {
      const off = document.createElement("button");
      off.type = "button";
      off.textContent = t("garage.turnOff");
      off.onclick = () => {
        const url = new URL(location.href);
        url.searchParams.set("garage", "off");
        location.assign(url);
      };
      parts.push(off);
    }
    bar.replaceChildren(...parts, close);
  };
  render(locale);
  document.body.append(bar);
  return render;
}
const renderGarageNotice = garageNotice(params.get("garage"));
if (params.has("garage")) {
  const rest = new URLSearchParams(params);
  rest.delete("garage");
  const query = rest.toString();
  history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
}

mountViewer({
  container: document.getElementById("app")!,
  locale,
  onLocaleChange: (chosen) => {
    saveLocale(chosen);
    applyPageLocale(chosen);
    renderGarageNotice?.(chosen);
  },
  mode: "full",
  initialSrc: params.get("src") ?? undefined,
  initialImageId: Number.isFinite(initialImageId) ? initialImageId : undefined,
  initialLinkId: Number.isFinite(initialLinkId) ? initialLinkId : undefined,
  initialGeometry,
  initialKey,
  updateAddressBar: true,
  wasmUrl,
  exportPdf,
  garageButtons,
  // Framed in another page (an <iframe> embed): tell that page what the
  // visitor does, the iframe counterpart of the widget's ecm-* DOM events.
  // A notice only — a cancelable event can't be cancelled across frames.
  onEvent: (type, detail) => {
    if (window.parent !== window) window.parent.postMessage({ source: "ecm-viewer", type: `ecm-${type}`, detail }, "*");
  },
});
