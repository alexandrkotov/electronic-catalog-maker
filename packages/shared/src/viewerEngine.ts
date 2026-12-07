import {
  CATALOG_FILE_EXTENSION,
  DEFAULT_CART_CHECKOUT_BASE_URL,
  DEFAULT_CART_ID_PATTERN,
  DEFAULT_CART_ITEM_PARAM,
} from "./schema.js";
import {
  exportCatalog,
  findRowByUrl,
  initSqlite,
  listAllRows,
  listImageInfos,
  listLinksForImage,
  listRowsForImage,
  openCatalog,
  readMeta,
} from "./db.js";
import { detectFileKind, importSchCatalog } from "./legacySch.js";
import { ProtectedCatalogError, isProtectedCatalog, readProtectedInfo, unlockCatalog, type ProtectedCatalogInfo } from "./protect.js";
import { groupImagesByFolder, ImageSrcCache } from "./images.js";
import { collectExtraKeys, searchRows, type SearchField } from "./search.js";
import { applyTheme, currentTheme, resolveInitialTheme, toggleTheme } from "./theme.js";
import {
  COLLAB_AUTO_DETECT_BASE_PORT,
  createRoom,
  deleteRoom,
  detectLocalCollabServer,
  detectLocalCollabServerViaBridge,
} from "./collabClient.js";
import { renderQrCodeSvg } from "./qrcode.js";
import { normalizeRegion, normalizeView, placeView, readView, setViewGeometryParams, viewKey, type EcatmView, type Size, type ViewGeometry, type ViewRegion } from "./view.js";
import { catalogLinkTarget, isNavLink, navTargetImageId, resolveCatalogLink } from "./navLink.js";
import { catalogFileStem } from "./fileName.js";
import { createTranslator, matchLocale, type MessageParams, type Translate } from "./i18n.js";
import { VIEWER_LOCALES, VIEWER_LOCALE_NAMES, viewerMessages } from "./locales/viewer/index.js";
import { bookmarksStorageKey, localBookmarkStore, type Bookmark, type BookmarkStore } from "./bookmarks.js";
import { CALLOUT_KEY, calloutOf, groupCalloutRows, markerUrlFor } from "./callout.js";
import { garageFindUrl } from "./garageLink.js";
import { BUY_VARIANTS_KEY, catalogHasAnyBuyTarget, expandVariantRows, parseBuyVariants, variantCartKey } from "./buyVariants.js";
import { buildCartCheckoutUrl, cartStorageKey, catalogHasAnyBuyUrl, loadPersistedCart, parseCartItemId, savePersistedCart } from "./cart.js";
import { DEFAULT_PDF_EXPORT_OPTIONS, suggestedQrSize, type DiagramPageMode, type PdfContent, type PdfExportOptions, type QrPlacement, type QrSize } from "./pdfExportOptions.js";
import {
  QUIZ_HIDDEN_EXTRA_KEYS,
  evaluateQuestion,
  isCorrectRow,
  loadQuizPicks,
  quizStorageKey,
  saveQuizPicks,
  scoreQuiz,
  type QuestionState,
  type QuizScore,
} from "./quiz.js";
import { isListMode, type CatalogImageInfo, type CatalogLink, type CatalogMode, type CatalogRow, type KeyValueStorage } from "./types.js";
import { buildViewerTools, createAgentToolsHandle, safeWebUrl, type ViewerAgentHost } from "./webmcp.js";
import {
  DEFAULT_WHERE_TO_BUY,
  activeSites,
  fillSearchUrl,
  isDigitsOnlyPartNumber,
  partNumbersForRow,
  siteHomeUrl,
  whereToBuyEnabled,
  type WhereToBuySettings,
} from "./whereToBuy.js";
import type { Database, SqlJsStatic } from "sql.js";

/**
 * Hostnames a QR/link can never actually reach from another device — see
 * the OneDrive backlog's QR-viewer item, rule 3: a genuine LAN address
 * (`192.168.x.x`, a warehouse PC's own HTTP server) is deliberately NOT
 * included here and stays shareable; only true loopback is not.
 */
function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * Minimal slice of the File System Access API
 * (https://wicg.github.io/file-system-access/, Chromium-only as of writing)
 * this file uses — re-reading a locally opened file for Refresh. Declared
 * locally (not a global ambient .d.ts like packages/editor's) because a
 * global augmentation in packages/shared/src isn't visible when this file
 * gets type-checked as part of packages/viewer's or packages/viewer-embed's
 * own TS program (each package only pulls in shared's *.ts via the import
 * graph, not shared's own tsconfig `include`). Feature-detected at runtime
 * via getShowOpenFilePicker(); every call site falls back to a plain
 * <input type=file> when it's undefined.
 */
interface EcmFileSystemFileHandle {
  readonly name: string;
  getFile(): Promise<File>;
}

/**
 * Demo catalogs shipped in the repo itself (see demo/ at the repo root and
 * .github/workflows/ci.yml's deploy-pages job, which is what actually
 * publishes them) — offered from the empty-state screen below so a
 * first-time visitor can see the app working on real-looking data without
 * needing a catalog file of their own. Hardcoded (not derived from
 * location.origin) because it's the same files regardless of where this
 * build of the viewer happens to be hosted — including a local dev server,
 * which has no copy of its own to serve.
 */
const DEMO_CATALOGS = [
  {
    labelKey: "demo.autoParts",
    url: "https://tapalog.com/demo/auto-spare-parts.ecatm",
  },
  {
    labelKey: "demo.furniture",
    url: "https://tapalog.com/demo/furniture.ecatm",
  },
];

// Limits/defaults for the resizable side panels + row-data table columns —
// see the per-instance state declared inside mountViewer() below. Plain
// module-level constants (not per-instance) since they're the same for
// every mounted viewer, unlike the widths themselves.
const PANEL_WIDTH_LIMITS = { min: 160, max: 640 };
const COL_WIDTH_LIMITS = { min: 40, max: 400 };
/**
 * Name, SKU, Description, Extra, Buy — matches rowHtml()'s cell order
 * below. Buy's default (140, not the original 64) accounts for the
 * longest label it now has to fit without overflowing its own column —
 * "Add to collection"/"Add to cart" (addLabel(), ~123px rendered) — a
 * narrower column just meant the pill visibly overflowed both edges of
 * its own (overflow: visible) cell instead of sitting inside it.
 */
const DEFAULT_COL_WIDTHS = [100, 70, 110, 120, 140];
/**
 * Fitness catalogs put the useful text in Name ("Bench press machine") and
 * Description ("3 sets × 10 reps") and use a short number for the code, so
 * give those two columns room instead of truncating them.
 */
const FITNESS_COL_WIDTHS = [150, 55, 180, 110, 130];
/**
 * A quiz shows only three columns (option text, its letter, the explanation
 * — see quizColumnCount()); the explanation is the point of the table, so it
 * gets most of the width. The last two entries are unused but keep the array
 * the same length as the saved-widths format.
 */
const QUIZ_COL_WIDTHS = [190, 60, 360, 110, 130];
type ShowOpenFilePicker = (options?: {
  types?: { description?: string; accept: Record<string, string[]> }[];
  multiple?: boolean;
}) => Promise<EcmFileSystemFileHandle[]>;
function getShowOpenFilePicker(): ShowOpenFilePicker | undefined {
  return (window as unknown as { showOpenFilePicker?: ShowOpenFilePicker }).showOpenFilePicker;
}

/**
 * The viewer's actual behavior — rendering, state, event wiring — factored
 * out of packages/viewer's own entry point so it can be mounted more than
 * once: as the full-page standalone app, and inside the embeddable
 * <ecm-viewer> Web Component (packages/viewer-embed), potentially several
 * times on one host page. Deliberately has no Vite-specific imports (no
 * `?url`/`?inline` asset imports, no `import "./style.css"`) — the caller
 * resolves the sql.js WASM URL and injects CSS however fits its own build,
 * and hands both in here.
 */
export interface MountViewerOptions {
  /** Element to render the viewer's UI into. Its innerHTML is fully owned by this instance. */
  container: HTMLElement;
  /**
   * Scope for `getElementById`/`querySelector` lookups — pass the
   * ShadowRoot when `container` lives inside one; `document` (default)
   * does NOT find elements inside a shadow tree.
   */
  root?: Document | ShadowRoot;
  /**
   * "full": toolbar with Open catalog…/Open remote catalog…/Search…/theme
   * toggle, same as the standalone app. "lite": no toolbar chrome at all —
   * just the image list, stage, and data table. "showcase": an opt-in
   * presentation for marketing pages — no toolbar, no image list or table;
   * the image is fitted whole into the stage, and the selected hotspot's
   * item is shown as a compact details card next to it (see
   * renderShowcaseDetails). Default "full".
   */
  mode?: "full" | "lite" | "showcase" | "reader";
  /**
   * Which of the "full" toolbar's own controls to show; each defaults to true,
   * except in "reader" mode, where all default to false (the host application
   * has its own title, file opening, language and theme controls, and a
   * catalog it opened itself has nothing to refresh). Search, Export PDF and
   * the host's `toolbarActions` are not affected.
   */
  toolbar?: { title?: boolean; open?: boolean; openRemote?: boolean; refresh?: boolean; language?: boolean; theme?: boolean };
  /**
   * Extra buttons in the toolbar, after Search: a host application's own
   * "Bookmark", "Share view", "Print". `onClick` gets the view on screen
   * (the same object as `getView()`). `label` is shown as is — the host
   * translates it; `icon` is a short text or emoji shown before it. The
   * buttons are disabled while no catalog is open.
   */
  toolbarActions?: ViewerToolbarAction[];
  /**
   * Where bookmarks live. A store (see BookmarkStore) adds a "Bookmarks" button
   * and panel to the toolbar: save the view on screen under a name, return to
   * one with a click, remove it. Left out, the standard viewer keeps each
   * catalog's bookmarks in the browser (localStorage, or memory with
   * `persist: false`) and a reader-mode viewer has none; `false` turns them
   * off everywhere.
   */
  bookmarks?: BookmarkStore | false;
  /**
   * Light or dark, decided by the host: applied as is, never read from or
   * saved to localStorage (and change it later with `controller.setTheme`).
   * Without it the visitor's saved choice, else the system preference.
   */
  theme?: "light" | "dark";
  /**
   * False: nothing is read from or written to localStorage — panel widths,
   * column widths, theme, a cart's items, a quiz's picks all live for the
   * session only. Default true.
   */
  persist?: boolean;
  /**
   * False: a promise that this viewer sends nothing but the catalog's own
   * download — which is true of the engine itself anyway (the counter
   * belongs to the host page, see setUpPwa) — and, to keep the promise, the
   * two optional outgoing paths are closed: the "Try a demo catalog" links
   * and "Share view…" (which probes for a local collaboration server).
   * Default true.
   */
  analytics?: boolean;
  /** A catalog URL to fetch and open automatically once mounted. */
  initialSrc?: string;
  /**
   * Which image/hotspot to jump straight to once `initialSrc` has loaded —
   * the other half of a deep link (see the OneDrive backlog's QR-viewer
   * item: "share exactly what's on my screen", not just "open this catalog
   * from the top"). Ignored without `initialSrc`, and silently dropped if
   * the id doesn't exist in the loaded catalog (a stale/edited link).
   */
  initialImageId?: number;
  initialLinkId?: number;
  /**
   * The rest of a view link (zoom, cx, cy, region — see view.ts): applied
   * after `initialImageId`/`initialLinkId`, once the stage has a size.
   */
  initialGeometry?: ViewGeometry;
  /**
   * The password of a protected catalog (see protect.ts), taken from a share
   * link's `#key=` fragment. Tried once, on `initialSrc` only, so the link's
   * receiver opens the catalog without typing anything; a wrong or outdated
   * key falls back to the ordinary lock screen. A widget must not be given
   * one from its own HTML — that would publish the password with the page.
   */
  initialKey?: string;
  /**
   * Showcase mode, narrow (stacked) layout only: instead of fitting a large
   * diagram whole — which on a phone shrinks dense hotspots into an
   * unreadable pile — open each image at this zoom (e.g. 0.75) centered on
   * the selected item. The Fit button still shows the whole image. Ignored
   * when the whole-image fit is already larger than this.
   */
  compactZoom?: number;
  /**
   * Showcase mode. Default true: an overview image (only navigation markers)
   * shows the details card with the list of the items its markers lead to.
   * False for a catalog whose overview markers are already labelled with the
   * item names — the list would only repeat them — so that image gets no
   * card at all and the stage takes the whole widget. Those markers' font
   * size is then multiplied by the CSS custom property
   * --ecm-overview-label-scale (default 1), so an embedding page can size the
   * names per device with a media query; --ecm-overview-label-min-width,
   * --ecm-overview-label-radius and --ecm-overview-label-padding shape them
   * (e.g. equal-width pills).
   */
  overviewList?: boolean;
  /**
   * Showcase mode. Tooltip of a navigation marker whose text doesn't name its
   * target (a "⌂" back to the overview), in the page's own words — e.g.
   * "Back to all treatments". Default: the target image's name + "— open".
   */
  navTitle?: string;
  /**
   * Opening proportions of the side panels as fractions of the widget's width,
   * e.g. {images: 0.17, table: 0.26} (the stage takes the rest). For an embed
   * that knows its own catalog: it then ignores the panel widths saved in
   * localStorage (shared by every page on the origin) and never writes them, so
   * each widget keeps its own proportions. Dragging a divider still works for
   * the session.
   */
  panelFractions?: { images: number; table: number };
  /**
   * Whether a successful load — and every image/hotspot selection after it
   * — should sync `?src=&image=&link=` into the browser's address bar, so
   * the resulting page is itself a shareable deep link (see README,
   * "Sharing a catalog via link", and the "Share view…" button below).
   * Right for the standalone app's own tab; must stay false for an
   * embedded instance — it must never rewrite the *host* page's URL.
   * Default false. Also gates whether "Share view…" itself is offered at
   * all — an embed has no address bar of its own to point a QR code at.
   */
  updateAddressBar?: boolean;
  /**
   * Element the theme's `data-theme` attribute is applied to. Defaults to
   * `document.documentElement` (right for the standalone app); the embed
   * passes its own shadow host — it must never touch the embedding page's
   * `<html>`.
   */
  themeTarget?: HTMLElement;
  /** Passed straight through to sql.js's `initSqlite`. */
  wasmUrl: string | ((file: string) => string);
  /**
   * Enables the toolbar's "Export PDF…" button — called with the live
   * Database, resolves to the finished PDF's bytes. Deliberately a
   * caller-supplied callback rather than this module reaching for
   * pdfExport.ts itself: pdfExport.ts pulls in pdf-lib + @pdf-lib/fontkit
   * (well over a MB combined), and this same engine also mounts inside
   * packages/viewer-embed's single self-contained IIFE bundle, which has
   * no way to code-split a dynamic import() out into a separate chunk —
   * anything this file imports, even lazily, gets inlined into that one
   * committed script for every embedder. Keeping this file's own module
   * graph free of pdfExport.ts is what keeps that widget lean; the
   * standalone viewer's own main.ts (a normal multi-chunk build) is where
   * the actual `import("pdfExport.js")` + font fetch happen — see its own
   * comment. Optional: omitting it hides the button entirely, same pattern
   * as `updateAddressBar` gating "Share view…". Called with the export
   * options the user chose in the toolbar's own options dialog (see
   * actionExportPdf) — the caller just forwards them to exportCatalogPdf.
   */
  exportPdf?: (db: Database, options: PdfExportOptions) => Promise<Uint8Array>;
  /**
   * UI language (BCP 47 tag, e.g. "ru"). The caller resolves it with
   * pickLocale() using whichever priority chain fits its surface (saved
   * choice for the standalone app; attribute → host page → browser for the
   * embed); anything not in VIEWER_LOCALES falls back to English.
   */
  locale?: string;
  /**
   * Passing this shows a language picker in the "full" toolbar; it is called
   * with the chosen language after the UI has re-rendered in it. Left to the
   * host so persisting the choice (and <html lang>) stays a per-surface
   * decision — the standalone app saves it, an embed must not.
   */
  onLocaleChange?: (locale: string) => void;
  /**
   * Showcase mode: an item with a buy_url gets an "Add to cart" toggle
   * instead of a plain store link, and the bar above the image a cart
   * button that opens the full viewer's cart panel (remove an item, clear,
   * check out) — for an embed whose visitors pick several items (a candy
   * bag, a shopping list). Ignored under cart_mode "instant". Default false.
   */
  showcaseCart?: boolean;
  /**
   * "In garage" buttons next to Buy, for rows with a part number: they open
   * Tapalog Garage's search for it (see garageLink.ts). The standalone viewer
   * turns this on when the visitor asked for it with ?garage=on. Default false.
   */
  garageButtons?: boolean;
  /**
   * Offers the "Area" tool next to the zoom buttons: the visitor drags a
   * rectangle on the image, it stays highlighted (the rest slightly dimmed)
   * through zooming and scrolling, becomes part of the view (`region`, see
   * view.ts) and is reported by the "region" event. Mouse and touch. Off by
   * default — an existing embed must not grow a new button. Not in showcase
   * or quiz mode. A region can always be shown with `setView`, tool or not.
   */
  regionSelect?: boolean;
  /**
   * Tells the host what the visitor does — see ViewerEventType for the
   * events and their details. Return false from a cancelable event
   * ("checkout") to stop the viewer's own default action. The embed turns
   * these into `ecm-<type>` DOM events on the element.
   */
  onEvent?: (type: ViewerEventType, detail: Record<string, unknown>, cancelable: boolean) => boolean | void;
}

/**
 * What a viewer reports to its host (MountViewerOptions.onEvent):
 * - "load": a catalog opened — {catalog, file, protected, images, imageId}
 *   (protected: it was unlocked with a password).
 * - "locked": a password-protected catalog is waiting for its password — {catalog, file}.
 * - "image": another image is shown — {imageId, name}.
 * - "select": an item's marker or table row was chosen — {imageId, linkId, url, name}.
 * - "answer": a quiz answer was picked — {imageId, url, name, correct,
 *   status ("open"|"passed"|"failed"), need, found, score {total, answered, correct, percent, finished}}.
 * - "cart": the cart changed — {items: row urls}.
 * - "view": the picture, selection, zoom or scroll changed — an EcatmView (see
 *   view.ts), at most once per VIEW_EVENT_INTERVAL_MS and only when it differs
 *   from the last one sent; enough to hand straight back to setView.
 * - "region": the visitor finished dragging an area (MountViewerOptions.regionSelect)
 *   — {imageId, x, y, w, h}, fractions 0..1 of the image. Clearing the area or
 *   setView() send no "region", only "view".
 * - "checkout": the visitor pressed Checkout — {items: [{url, name, buyUrl}]};
 *   cancelable: the host can show its own ending instead of the store.
 */
/** A host's own toolbar button — see MountViewerOptions.toolbarActions. */
export interface ViewerToolbarAction {
  id: string;
  label: string;
  icon?: string;
  onClick(view: EcatmView): void;
}

export type ViewerEventType = "load" | "locked" | "image" | "select" | "answer" | "cart" | "checkout" | "view" | "region";

export interface ViewerController {
  /**
   * Opens a catalog the host already has in memory (the file's bytes, `.ecatm`
   * or legacy `.sch`; `name` stands in for the file name). `key` is the
   * password of a protected catalog — without it, or with a wrong one, the
   * lock screen asks — and `view` is shown once the catalog is open. Rejects
   * when the bytes are not a catalog. Forgets where the previous catalog came from.
   */
  openBytes(bytes: Uint8Array, name: string, opts?: { key?: string; view?: EcatmView }): Promise<void>;
  /**
   * Downloads and opens a catalog. `fetchInit` goes to `fetch` as is — cookies
   * (`credentials: "include"`), an `Authorization` header — and is reused by
   * Refresh and by links to other catalogs on the same origin, never sent to
   * another origin. Rejects with the reason when the download or opening fails.
   */
  openUrl(url: string, opts?: { key?: string; view?: EcatmView; fetchInit?: RequestInit }): Promise<void>;
  /**
   * The open catalog as a PDF (needs `exportPdf` in the mount options, which
   * does the work). Unlisted options take the same defaults as the dialog's first
   * opening. Rejects when no catalog is open.
   */
  exportPdf(options?: Partial<PdfExportOptions>): Promise<Uint8Array>;
  /** Changes the theme the host chose (see MountViewerOptions.theme); not saved anywhere. */
  setTheme(theme: "light" | "dark"): void;
  /**
   * The view on screen now (see view.ts), or null while no catalog is open.
   * Zoom, cx and cy are only reported on the image stage of the "full" and
   * "lite" modes — a quiz card and a showcase keep their own fit.
   */
  getView(): EcatmView | null;
  /**
   * Shows a view: switches to its image, selects its hotspot, zooms and
   * scrolls to it. A stale id (an edited catalog) is skipped, never an
   * error. Does not send "image"/"select" events — the caller asked for the
   * change — but the "view" event follows like after any other change.
   */
  setView(view: EcatmView): void;
  /**
   * Runs a search the way the Search box does (same matching), opening its
   * panel with the query filled in but leaving the keyboard focus where the
   * host has it. Clicking a result goes to its picture and hotspot, and the
   * "view" event follows. `field` narrows it to one column ("name", "sku",
   * "description" or "extra:<key>"). Returns the number of matches (the panel
   * lists the first 30); 0 with no catalog open and for a quiz, which has no search.
   */
  search(query: string, opts?: { field?: SearchField }): number;
  /** Closes the search panel and forgets the query. */
  clearSearch(): void;
  /** Clears everything this instance rendered. Not reusable after this. */
  destroy(): void;
}

/** The "view" event is sent at most this often. */
export const VIEW_EVENT_INTERVAL_MS = 250;
/** The address bar follows scrolling and zooming only after the visitor pauses (browsers limit history.replaceState calls). */
const ADDRESS_BAR_IDLE_MS = 600;

export function mountViewer(options: MountViewerOptions): ViewerController {
  const container = options.container;
  const root: Document | ShadowRoot = options.root ?? document;
  // "reader" is the "full" viewer without the controls a host application
  // provides itself (see MountViewerOptions.toolbar); everything below sees "full".
  const readerMode = options.mode === "reader";
  const mode = readerMode ? "full" : (options.mode ?? "full");
  const toolbarShows = (key: "title" | "open" | "openRemote" | "refresh" | "language" | "theme") => options.toolbar?.[key] ?? !readerMode;
  const toolbarActions = options.toolbarActions ?? [];
  const persist = options.persist !== false;
  const outgoingExtras = options.analytics !== false && !readerMode; // demo links, Share view…
  // Everything the viewer saves goes through here, so `persist: false` can cut it off in one place.
  const memoryStorage = new Map<string, string>();
  const storage: KeyValueStorage = persist
    ? {
        getItem: (key) => localStorage.getItem(key),
        setItem: (key, value) => localStorage.setItem(key, value),
      }
    : { getItem: (key) => memoryStorage.get(key) ?? null, setItem: (key, value) => void memoryStorage.set(key, value) };
  // A theme the host chose is not the visitor's saved choice: never stored.
  const themeStored = persist && options.theme === undefined;
  const updateAddressBar = options.updateAddressBar ?? false;
  const themeTarget = options.themeTarget ?? document.documentElement;
  const exportPdf = options.exportPdf;
  const showcaseCart = mode === "showcase" && options.showcaseCart === true;
  const garageButtons = options.garageButtons === true;
  const regionSelectOn = options.regionSelect ?? readerMode;

  /** Reports to the host (options.onEvent); false when it cancelled a cancelable event. A throwing host never breaks the viewer. */
  function emit(type: ViewerEventType, detail: Record<string, unknown>, cancelable = false): boolean {
    try {
      return options.onEvent?.(type, detail, cancelable) !== false;
    } catch (err) {
      console.error(err);
      return true;
    }
  }

  applyTheme(options.theme ?? resolveInitialTheme(themeStored), themeTarget, themeStored);

  let SQL: SqlJsStatic;
  let db: Database | null = null;
  // The viewer never changes its database, so the image list and the full row
  // list are read once per catalog: a redraw asks for them many times (once
  // per marker, in places), which on a catalog with hundreds of pictures and
  // thousands of rows made every click take seconds. Read-only — never mutate.
  const listCache: { db: Database | null; images: CatalogImageInfo[] | null; rows: CatalogRow[] | null } = { db: null, images: null, rows: null };
  function cacheFor(database: Database) {
    if (listCache.db !== database) Object.assign(listCache, { db: database, images: null, rows: null });
    return listCache;
  }
  function catalogImages(database: Database): CatalogImageInfo[] {
    const c = cacheFor(database);
    return (c.images ??= listImageInfos(database));
  }
  function catalogRows(database: Database): CatalogRow[] {
    const c = cacheFor(database);
    return (c.rows ??= listAllRows(database));
  }
  const imageSrcs = new ImageSrcCache();
  let activeImageId: number | null = null;
  // The hotspot's own id, not its url — several hotspots can share one url
  // (the same part drawn at multiple positions on one diagram), so centering
  // on "whichever hotspot happens to match this url" would jump to the wrong
  // one. The url derived from this link is still what highlights the row.
  let selectedLinkId: number | null = null;
  /**
   * Which row of a marker shared by several rows (see callout.ts) was picked —
   * a click on it, the arrow keys, a search result. null: the marker's own row.
   * Only read while that marker is the selected one (see render).
   */
  let pickedRowUrl: string | null = null;
  /** Target names for navigation markers' labels (see hotspotHtml), refreshed by render(). */
  let imageNamesById = new Map<number, string>();
  let zoom = 1;
  // "showcase" mode only: the image is fitted whole into the stage instead of
  // starting at 100%. `fitPending` asks the next render() to measure the
  // stage and set `zoom` accordingly; `userZoomed` stops a container resize
  // from overriding a zoom the visitor chose on purpose; `fitZoom` is the
  // last fitted value (Reset returns to it, and the zoom-out floor follows it
  // so a large image can still be fitted below the usual 0.25 minimum).
  let fitPending = mode === "showcase";
  let userZoomed = false;
  let fitZoom = 1;
  // Set by the Fit button so the compact close-up (options.compactZoom) is not
  // re-applied over a deliberate "show me the whole image"; cleared when
  // another image is opened.
  let forceWhole = false;
  // Full/lite modes: the image is kept fitted whole into the stage (the Fit
  // button, or an image whose `fitOnOpen` is set) — re-fitted on resize until
  // the visitor zooms or presses Reset. Showcase mode fits by default anyway.
  let wholeFit = false;
  let resizeObserver: ResizeObserver | null = null;
  // The image being rendered is an overview shown without its card (options.overviewList false): its
  // markers are the item names, sized by the page through --ecm-overview-label-scale (see hotspotHtml).
  let overviewLabels = false;
  let quizObserverDisconnect: (() => void) | null = null;
  // Last measured size of the stage's scroll box (showcase mode) — used to
  // center an image that, once fitted, is smaller than the stage on one axis.
  let stageBox = { w: 0, h: 0 };
  let statusMessage = "";
  // "Open remote catalog…" dialog state — a URL alternative to the local file
  // picker, for opening a catalog someone shared as a link (see loadFromUrl).
  // Only reachable in "full" mode (no trigger button exists in "lite").
  let remoteDialogOpen = false;
  let remoteUrlValue = "";
  let remoteLoading = false;
  let remoteError: string | null = null;
  // Reverse search — a catalog-wide dropdown (not scoped to the active image),
  // see search.ts. Results are refreshed by directly patching #search-results
  // on every keystroke rather than a full render(), so the search input
  // never loses focus mid-type. Only reachable in "full" mode.
  let searchOpen = false;
  let searchQuery = "";
  let searchField: SearchField = "all";
  // Bookmarks panel (renderBookmarksPanel). The list is read from the store each time the panel opens.
  let bookmarksOpen = false;
  let bookmarkList: Bookmark[] = [];
  let bookmarksLoading = false;
  let bookmarksError = false;
  /** What was typed in the name field, kept across the panel's re-renders (null: nothing typed, the picture's name shows). */
  let bookmarkLabelDraft: string | null = null;
  let bookmarksKey: string | null = null;
  const builtInBookmarks = localBookmarkStore(storage, () => bookmarksKey);
  const bookmarkStore = (): BookmarkStore | null => (options.bookmarks === false ? null : (options.bookmarks ?? (readerMode ? null : builtInBookmarks)));
  /** The panel was opened by the host's `search()`, so it must not take the keyboard focus. */
  let searchByHost = false;
  // Multi-item cart for every row with a buy_url, under cart_mode
  // "accumulate" — the Buy/Learn-more button adds to this cart instead of
  // navigating immediately, and a toolbar button reviews/opens everything in
  // it at once (see actionOpenCart). Rows whose buy_url matches the
  // catalog's own cart_id_pattern (see schema.ts DEFAULT_CART_ID_PATTERN and
  // CatalogMeta; defaults describe Payhip's own URL scheme, but any store
  // built on repeated per-item query parameters can be described the same
  // way via the editor's Store settings dialog) are combinable — their ids
  // collapse into ONE checkout URL (buildCartCheckoutUrl). Everything else
  // (e.g. a school catalog's plain Wikipedia links, with nothing to combine
  // them into) opens individually instead — still added to the cart for
  // review, just not merged. cart_mode "instant" opts every row out of the
  // cart entirely, back to the old single-item instant-navigate link.
  // Persisted to localStorage per catalog (see cartStorageKey/
  // loadPersistedCart/savePersistedCart in cart.ts) so a cart survives
  // closing the tab/app entirely — the point being someone can add parts
  // while fully offline and check out later once back in range, without
  // needing to keep the page open the whole time in between.
  let cartItems = new Set<string>(); // row urls (a variant: its variantCartKey)
  /** The url of the row whose "Choose variant" dialog is open (see buyVariants.ts), or null. */
  let variantDialogUrl: string | null = null;
  // Images with hideMarkers (see CatalogImage): the item urls the visitor has
  // found by tapping their invisible markers, per image id. For this visit
  // only; a quiz's saved picks count as found too (see isFound).
  let foundUrls = new Map<number, Set<string>>();
  // The active image's item urls still to be found, refreshed by render() and
  // read by hotspotHtml. Empty unless the image hides its markers.
  let unfoundUrls = new Set<string>();
  // Set alongside cartItems every time a catalog (re)loads — see openBytes().
  // Null only in the instant before any catalog has ever loaded.
  let cartStorageKeyValue: string | null = null;
  // catalog_mode "quiz" (see quiz.ts): the urls picked so far per image id,
  // persisted per catalog like the cart so a half-finished test survives a
  // reload. quizNow/quizStates/quizTotals are recomputed by render() and read
  // by rowHtml/hotspotHtml/renderImageList while it builds the markup.
  let quizPicks = new Map<number, string[]>();
  let quizStorageKeyValue: string | null = null;
  let quizNow: QuestionState | null = null;
  let quizStates = new Map<number, QuestionState>();
  let quizTotals: QuizScore | null = null;
  // Whether the toolbar's cart review panel (renderCartPanel) is open — a
  // non-blocking dropdown, same UI language as searchOpen/renderSearchPanel,
  // letting someone see exactly what a persisted cart holds before checking
  // out, remove individual items, or clear it entirely (see
  // actionRemoveFromCart/actionClearCart) — none of which was possible
  // before this, short of re-finding each hotspot to toggle it off again.
  let cartOpen = false;
  // Set from the catalog's own meta (catalog_mode/store_url/cart_mode/
  // cart_id_pattern/..., edited in the editor's "Store settings" dialog)
  // each time a catalog loads — see openBytes(). "education" is a purely
  // cosmetic relabel (see cartIcon/cartLabel/addLabel/directOpenLabel below) — Buy,
  // Cart, and PDF QR checkout codes all keep working exactly as in
  // "commercial", just under different on-screen names for an audience with
  // nothing to actually buy.
  let catalogMode: CatalogMode = "commercial";
  // catalogMode picks the wording ("Cart" vs "Collection", ...) through
  // `key@education` overrides in the dictionary, so the translator is per mode.
  let locale = matchLocale(options.locale, VIEWER_LOCALES) ?? "en";
  const translators = new Map<string, Translate>();
  function t(key: string, params?: MessageParams): string {
    const cacheKey = `${locale}|${catalogMode}`;
    let translate = translators.get(cacheKey);
    if (!translate) {
      translate = createTranslator({
        messages: viewerMessages[locale] ?? {},
        locale,
        fallback: viewerMessages.en,
        mode: catalogMode === "commercial" ? undefined : catalogMode,
      });
      translators.set(cacheKey, translate);
    }
    return translate(key, params);
  }
  /** t() for text/attribute positions inside the HTML templates below. */
  function te(key: string, params?: MessageParams): string {
    return escapeHtml(t(key, params));
  }
  // "instant" turns every Buy button into the old single-item
  // instant-navigate link, even for rows that could otherwise be combined
  // into a cart (see rowHtml/parseCartItemId).
  let cartMode: "accumulate" | "instant" = "accumulate";
  let cartIdPattern = DEFAULT_CART_ID_PATTERN;
  let cartItemParam = DEFAULT_CART_ITEM_PARAM;
  let cartCheckoutBaseUrl = DEFAULT_CART_CHECKOUT_BASE_URL;
  // render() replaces the container's innerHTML wholesale, which recreates
  // #stage-scroll from scratch (a fresh element always starts scrolled to
  // 0,0) — tracked so render() can restore the pan position instead of
  // losing it on every unrelated update (selecting a link/row, zooming, ...).
  let lastRenderedImageId: number | null = null;
  /** Set by the arrow keys in the table: the next render scrolls the selected row into sight. */
  let revealSelectedRow = false;
  // Whether the table panel has already had its one-time "reveal the Buy
  // column" auto-scroll for the currently loaded catalog (see render() below
  // and the reset in openBytes()). Buy sits in the rightmost table column and
  // the panel's default column widths overflow its own width (see
  // .table-panel's overflow-x in style.css), so a catalog with any buy_url
  // anywhere gets scrolled all the way right the first time its table
  // actually renders — after that, render()'s wholesale innerHTML rebuild
  // preserves whatever scroll position the table panel already had (same
  // pattern as #stage-scroll's pan position below) instead of fighting a
  // deliberate manual scroll.
  let tableAutoScrolledForBuy = false;
  // The URL the catalog was last (re)loaded from, if any — set on every
  // successful loadFromUrl() and used by actionRefresh() to refetch the same
  // source (e.g. a catalog shared via a cloud drive that another editor
  // session just saved a new version of).
  let currentSrcUrl: string | null = options.initialSrc ?? null;
  // The host's fetch options (cookies, headers) for currentSrcUrl: Refresh and links to
  // other catalogs on the same origin reuse them; another origin never gets them.
  let currentFetchInit: RequestInit | null = null;
  const fetchInitFor = (url: string): RequestInit | undefined => {
    if (!currentFetchInit || !currentSrcUrl) return undefined;
    return new URL(url, location.href).origin === new URL(currentSrcUrl, location.href).origin ? currentFetchInit : undefined;
  };
  // Set instead of currentSrcUrl when the catalog was opened via the local
  // file picker (showOpenFilePicker, not the plain <input> fallback) — lets
  // actionRefresh() re-read the same file from disk, e.g. a catalog synced
  // locally via a cloud-drive client (OneDrive/Google Drive desktop) rather
  // than fetched over HTTP. The two are mutually exclusive: opening one way
  // clears the other.
  let openedFileHandle: EcmFileSystemFileHandle | null = null;
  let refreshing = false;
  // A password-protected catalog (see protect.ts) that was opened but not yet
  // unlocked: the lock screen replaces the panels until the right password is
  // entered, and `db` stays null meanwhile — which is also what keeps Export
  // PDF / Share view (and its QR) disabled, so nothing leaves a locked catalog.
  // `sessionPassword` (memory only, never persisted) lets Refresh re-open the
  // same catalog without asking again.
  let locked: { bytes: Uint8Array; sourceName: string; info: ProtectedCatalogInfo } | null = null;
  let lockPassword = "";
  let lockBusy = false;
  let lockError: string | null = null;
  let sessionPassword: string | null = null;
  // The catalog a `#catalog=` link was followed from, so its lock screen can
  // offer the way back (a reader who tapped the link too early). Set by the
  // link just before the open (nextCatalogBack) and dropped by any other open.
  let catalogBack: { url: string; name: string } | null = null;
  let nextCatalogBack: { url: string; name: string } | null = null;
  // A deep link's image/hotspot ids (see boot) wait here while the catalog they
  // point into is still locked, and are applied once it is unlocked.
  let initialSelectionPending = false;
  // The link's key, only alive while `initialSrc` is loading (see boot).
  let pendingLinkKey: string | null = null;
  // The still-encrypted bytes of the open catalog when it was unlocked with a
  // password. "Share view…" uploads these — never the decrypted catalog — so a
  // shared copy stays locked for whoever receives it.
  let protectedSource: Uint8Array | null = null;
  // "Share view…": put the password into the link's `#key=` (opt-in, every time).
  let shareViewIncludeKey = false;
  // "Share view…" — see the OneDrive backlog's QR-viewer item. Only offered
  // when updateAddressBar is true (see its own doc) — this whole feature is
  // about producing a link to *this page's* own current address, which an
  // embedded instance doesn't have. shareRoom* is only set once this
  // instance itself has uploaded the current local catalog into a
  // collab-server "mode 2" room this session (see actionShareView) — a
  // catalog that already had a real currentSrcUrl (opened via "Open remote
  // catalog…"/an initial ?src=) never touches the server at all, so these
  // stay null even while shareViewDialogOpen is true for it.
  let shareViewDialogOpen = false;
  let shareViewBusy = false;
  let shareViewError: string | null = null;
  let shareRoomServerUrl: string | null = null;
  let shareRoomId: string | null = null;
  let shareRoomOwnerToken: string | null = null;
  // Briefly true right after a successful in-dialog copy — same pattern as
  // the editor's collabShareCopyFeedback (packages/editor/src/main.ts).
  let shareViewCopyFeedback = false;
  // Identifies the one table-cell copy button that should show "just
  // copied" feedback, briefly, after a click. Keyed by row url + column
  // (rather than just the button element) because render() rebuilds the
  // whole table on every state change — the DOM node the click happened on
  // won't exist anymore by the time the timeout fires.
  let copiedCell: { url: string; column: string } | null = null;
  // "Where to buy" (see whereToBuy.ts): the catalog's settings, and the open
  // popup — the row it was opened for and which of its numbers is searched.
  // `copied` flashes "copied" on the number button (-1) or on a site's button
  // (its index) after a click.
  let whereToBuy: WhereToBuySettings = DEFAULT_WHERE_TO_BUY;
  let whereToBuyOpen: { rowUrl: string; pn: string; copied: number | null } | null = null;
  // "Export PDF…" — see the `exportPdf` option's own doc for why this file
  // doesn't reach for pdfExport.ts directly. The options dialog asks the
  // two questions in PdfExportOptions before the actual export runs;
  // chosen values persist across dialog opens within this session (last
  // choice wins), reset only to their documented defaults on first load.
  // WebMCP (see webmcp.ts): an AI agent in the visitor's browser asked to open
  // an item's link (its perform_action tool). Nothing opens until the visitor
  // presses the dialog's own button — which is also the click a browser wants
  // before it lets a new tab open. Clicking Buy by hand never comes through here.
  let agentConfirm: { name: string; url: string; settle: (opened: boolean) => void } | null = null;
  const agentTools = createAgentToolsHandle();
  let exportPdfBusy = false;
  let pdfOptionsDialogOpen = false;
  let pdfQrPlacement: QrPlacement = DEFAULT_PDF_EXPORT_OPTIONS.qrPlacement;
  let pdfDiagramPageMode: DiagramPageMode = DEFAULT_PDF_EXPORT_OPTIONS.diagramPageMode;
  let pdfQrSize: QrSize = DEFAULT_PDF_EXPORT_OPTIONS.qrSize;
  let pdfShowTitle: boolean = DEFAULT_PDF_EXPORT_OPTIONS.showTitle;
  let pdfContent: PdfContent = "both";
  // Which single panel is shown below the mobile breakpoint (see .mobile-tabs
  // / .ecm-viewer-app[data-mobile-tab] in style.css) — irrelevant above it,
  // where all three panels sit side by side per the desktop grid regardless
  // of this value. Starts on "images" so a freshly opened catalog shows its
  // image list first, same as the desktop layout's left panel; picking an
  // image switches to "stage" (see actionSelectImage) since that's the part
  // the user just asked to look at. Selecting a hotspot (see
  // actionSelectHotspot) then goes the *other* way depending on how it was
  // selected: tapping a marker on the stage jumps to "table" (you were
  // already looking at the stage — the row's data is the new information),
  // while tapping a table row or stepping through instance-nav jumps to
  // "stage" (you already have the data — seeing where it is is the point).
  let mobileTab: "images" | "stage" | "table" = "images";

  // ---------- resizable layout (side panels + the row-data table's columns) ----------
  // Same pattern as the editor's equivalent (packages/editor/src/main.ts) —
  // user-adjustable, remembered per-browser via localStorage, not part of
  // the catalog file itself. Per-instance state (not module-level like the
  // editor's, which only ever has one instance) since a page can embed
  // several <ecm-viewer> widgets at once, each mounting this function
  // separately — sharing one localStorage key across instances is fine
  // (same as theme.ts already does), but the in-memory width has to be
  // each instance's own.
  // "-v2" (not the original "ecm-viewer-images-width"/"-table-width") is
  // deliberate: those old keys are already saved in plenty of browsers from
  // before defaultPanelWidth existed, fixed at the old 220/380px guess —
  // reusing them would mean loadPanelWidth finds that old saved value and
  // never even computes the new proportional default. A fresh key name
  // makes every browser start from the new default exactly once, same as
  // someone opening the widget for the very first time; an actual manual
  // resize under the new key still persists normally from then on.
  const panelFractions = options.panelFractions ? { ...options.panelFractions } : null;
  let imagesPanelWidth = panelFractions ? 0 : loadPanelWidth("ecm-viewer-images-width-v2", defaultPanelWidth(0.2, 220));
  let tablePanelWidth = panelFractions ? 0 : loadPanelWidth("ecm-viewer-table-width-v2", defaultPanelWidth(0.3, 380));
  let colWidths = loadColWidths();
  applyPanelWidths(); // before the first render — avoids a flash of the default width

  // Showcase: the details card's width, dragged by its left edge
  // (#divider-showcase). Read by style.css as --showcase-details-w; unset =
  // the stylesheet's default share of the widget.
  const SHOWCASE_DETAILS_KEY = "ecm-viewer-showcase-details-width";
  // A width the visitor chose (dragged now or saved before) — never overridden
  // by fitShowcaseDetailsToList.
  let detailsWidthByUser = false;
  if (mode === "showcase") {
    const saved = loadPanelWidth(SHOWCASE_DETAILS_KEY, 0);
    if (saved) {
      container.style.setProperty("--showcase-details-w", `${saved}px`);
      detailsWidthByUser = true;
    }
  }

  /**
   * Showcase overview list (see renderShowcaseDetails): widen the card, once,
   * until every item name fits on one line — up to the stylesheet's 70% cap,
   * past which names wrap. Never narrows it, so the card keeps that width on
   * the close-ups too instead of jumping. Returns true when it changed the
   * width (the caller re-renders so the image re-fits the narrower stage).
   */
  function fitShowcaseDetailsToList(): boolean {
    if (detailsWidthByUser || isStackedShowcase()) return false;
    const details = root.querySelector<HTMLElement>(".showcase-details");
    const list = details?.querySelector<HTMLElement>(".showcase-list");
    if (!details || !list) return false;
    let widest = 0;
    list.querySelectorAll<HTMLElement>(".showcase-list-item").forEach((btn) => {
      const name = btn.firstElementChild as HTMLElement | null;
      if (!name) return;
      // The row minus its name = padding + "›"; plus the name's one-line width.
      const chrome = btn.getBoundingClientRect().width - name.getBoundingClientRect().width;
      name.style.cssText = "flex:none;white-space:nowrap";
      widest = Math.max(widest, chrome + name.getBoundingClientRect().width);
      name.style.cssText = "";
    });
    const need = Math.ceil(details.getBoundingClientRect().width - list.getBoundingClientRect().width + widest);
    const value = `${need}px`;
    if (need <= Math.ceil(details.getBoundingClientRect().width) || container.style.getPropertyValue("--showcase-details-w") === value) return false;
    container.style.setProperty("--showcase-details-w", value);
    return true;
  }

  function startShowcaseResize(evt: PointerEvent) {
    evt.preventDefault();
    const divider = evt.currentTarget as HTMLElement;
    const details = root.querySelector<HTMLElement>(".showcase-details");
    if (!details) return;
    const startX = evt.clientX;
    const startWidth = details.getBoundingClientRect().width;
    let width = startWidth;
    divider.classList.add("dragging");
    function onMove(moveEvt: PointerEvent) {
      // The card is on the right: dragging its edge left (dx < 0) widens it.
      const max = Math.max(PANEL_WIDTH_LIMITS.min, container.clientWidth * 0.7);
      width = Math.round(Math.min(max, Math.max(PANEL_WIDTH_LIMITS.min, startWidth - (moveEvt.clientX - startX))));
      container.style.setProperty("--showcase-details-w", `${width}px`);
      detailsWidthByUser = true;
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      divider.classList.remove("dragging");
      try {
        storage.setItem(SHOWCASE_DETAILS_KEY, String(width));
      } catch {
        // Width still applies for this session, just won't persist.
      }
      // The stage changed size, the container did not — the ResizeObserver
      // stays quiet, so re-fit here (same as its showcase branch).
      if (userZoomed) {
        const scroll = root.getElementById("stage-scroll");
        if (scroll) stageBox = { w: scroll.clientWidth, h: scroll.clientHeight };
      } else fitPending = true;
      render();
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function loadPanelWidth(key: string, fallback: number): number {
    try {
      const raw = Number(storage.getItem(key));
      if (Number.isFinite(raw) && raw >= PANEL_WIDTH_LIMITS.min && raw <= PANEL_WIDTH_LIMITS.max) return raw;
    } catch {
      // localStorage unavailable (privacy mode, etc.) — fall back to the default.
    }
    return fallback;
  }

  /**
   * The very first time this widget opens (nothing saved in localStorage
   * yet), size a side panel as a fraction of the widget's own current
   * width instead of a fixed px guess — so images/table/diagram land
   * roughly 20%/30%/50% of the widget regardless of whether it's a full
   * browser tab or a ~900px embed, rather than a fixed-px default that's
   * cramped in a narrow embed and lost in a wide one. Once the person
   * drags a divider, their own px choice persists exactly as before —
   * this only shapes the untouched default.
   */
  function defaultPanelWidth(fraction: number, pxFallback: number): number {
    const total = container.clientWidth;
    if (!total) return pxFallback; // not laid out yet (e.g. a still-hidden host) — best-effort fallback
    return Math.min(PANEL_WIDTH_LIMITS.max, Math.max(PANEL_WIDTH_LIMITS.min, Math.round(total * fraction)));
  }

  // Applied as CSS custom properties directly on `container` (not
  // `container.innerHTML`), so a resize survives render()'s wholesale
  // innerHTML rebuild without needing to be reapplied on every call.
  function applyPanelWidths() {
    if (panelFractions) {
      // Percentages, so the proportions hold as the widget is resized; the
      // px caps in style.css are skipped for these (data-panels-fixed).
      container.dataset.panelsFixed = "";
      container.style.setProperty("--images-w", `${panelFractions.images * 100}%`);
      container.style.setProperty("--table-w", `${panelFractions.table * 100}%`);
      return;
    }
    container.style.setProperty("--images-w", `${imagesPanelWidth}px`);
    container.style.setProperty("--table-w", `${tablePanelWidth}px`);
  }

  function loadColWidths(): number[] {
    try {
      // "-v2" — same reasoning as the panel widths above: plenty of
      // browsers already have the old key saved from before Buy's default
      // widened from 64 to 140, and that stale array is exactly the right
      // shape/type to pass every check below despite carrying the outdated
      // value.
      const raw = storage.getItem("ecm-viewer-table-col-widths-v2");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length === DEFAULT_COL_WIDTHS.length && parsed.every((n) => typeof n === "number" && n > 0)) {
          return parsed;
        }
      }
    } catch {
      // malformed or unavailable storage — use the default widths instead.
    }
    return [...DEFAULT_COL_WIDTHS];
  }

  function hasSavedColWidths(): boolean {
    try {
      return storage.getItem("ecm-viewer-table-col-widths-v2") !== null;
    } catch {
      return false;
    }
  }

  /** Resets to the current catalog mode's default widths unless the person has resized columns themselves. */
  function applyDefaultColWidths() {
    if (hasSavedColWidths()) return;
    colWidths = [...(catalogMode === "fitness" ? FITNESS_COL_WIDTHS : catalogMode === "quiz" ? QUIZ_COL_WIDTHS : DEFAULT_COL_WIDTHS)];
  }

  function saveColWidths() {
    try {
      storage.setItem("ecm-viewer-table-col-widths-v2", JSON.stringify(colWidths));
    } catch {
      // Width still applies for this session, just won't persist.
    }
  }

  /** A quiz has no Extra or Buy column (both would be empty), so only the first three are drawn. */
  function quizColumnCount(): number {
    return catalogMode === "quiz" ? 3 : colWidths.length;
  }

  function colTableTotalWidth(): number {
    return colWidths.slice(0, quizColumnCount()).reduce((a, b) => a + b, 0);
  }

  /**
   * Drags one of the two panel dividers (images↔stage, stage↔table).
   * Follows the same "poke style properties directly on mousemove, skip
   * render()" pattern as hotspot dragging elsewhere in this file — a full
   * re-render on every mousemove would be wasteful and can lose focus.
   */
  function startPanelResize(evt: MouseEvent, side: "images" | "table") {
    evt.preventDefault();
    const divider = evt.currentTarget as HTMLElement;
    const startX = evt.clientX;
    const startWidth = panelFractions ? panelFractions[side] * container.clientWidth : side === "images" ? imagesPanelWidth : tablePanelWidth;
    divider.classList.add("dragging");

    function onMove(moveEvt: MouseEvent) {
      const dx = moveEvt.clientX - startX;
      // The table panel sits on the right, so dragging its divider left (dx < 0) should grow it.
      const raw = side === "images" ? startWidth + dx : startWidth - dx;
      const width = Math.min(PANEL_WIDTH_LIMITS.max, Math.max(PANEL_WIDTH_LIMITS.min, raw));
      if (panelFractions) panelFractions[side] = width / Math.max(1, container.clientWidth);
      else if (side === "images") imagesPanelWidth = width;
      else tablePanelWidth = width;
      applyPanelWidths();
    }
    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      divider.classList.remove("dragging");
      if (panelFractions) return; // this widget's proportions are its own, not the shared saved ones
      try {
        storage.setItem(side === "images" ? "ecm-viewer-images-width-v2" : "ecm-viewer-table-width-v2", String(side === "images" ? imagesPanelWidth : tablePanelWidth));
      } catch {
        // Width still applies for this session, just won't persist.
      }
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  /** Drags a column-resize handle in the row-data table's header. */
  function startColumnResize(evt: MouseEvent, colIndex: number) {
    evt.preventDefault();
    evt.stopPropagation();
    const handle = evt.currentTarget as HTMLElement;
    const startX = evt.clientX;
    const startWidth = colWidths[colIndex] ?? COL_WIDTH_LIMITS.min;
    handle.classList.add("dragging");

    function onMove(moveEvt: MouseEvent) {
      const width = Math.min(COL_WIDTH_LIMITS.max, Math.max(COL_WIDTH_LIMITS.min, startWidth + (moveEvt.clientX - startX)));
      colWidths[colIndex] = width;
      const table = root.querySelector<HTMLTableElement>("table[data-col-key='rows']");
      const col = table?.querySelectorAll("col")[colIndex] as HTMLElement | undefined;
      if (col) col.style.width = `${width}px`;
      if (table) table.style.width = `${colTableTotalWidth()}px`;
    }
    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      handle.classList.remove("dragging");
      saveColWidths();
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function actionSetZoom(next: number) {
    zoom = Math.min(4, Math.max(Math.min(0.25, fitZoom), next));
    userZoomed = true;
    wholeFit = false;
    render();
    // On touch screens the zoomed stage isn't finger-scrollable (see the
    // pointer:coarse rule in style.css), so keep the selected item in view.
    if (mode === "showcase") centerSelection();
  }

  /** Fit button (full/lite): the whole image inside the stage, kept fitted on resize. */
  function actionFitZoom() {
    wholeFit = true;
    userZoomed = false;
    fitPending = true;
    render();
  }

  /** Reset button: 100% normally; "fit the whole image" in showcase mode. */
  function actionResetZoom() {
    if (mode === "showcase") {
      userZoomed = false;
      forceWhole = true;
      fitPending = true;
      render();
      return;
    }
    if (catalogMode === "quiz") {
      userZoomed = false; // back to fit-to-width
      render();
      return;
    }
    actionSetZoom(1);
  }

  /**
   * Showcase mode: the zoom that fits the whole active image inside the
   * stage (never above 100% — a small image shouldn't be blown up and blurred).
   * Null while the stage has no size yet (e.g. the widget is still hidden);
   * the container's ResizeObserver asks again once it does.
   */
  function measureFitZoom(): number | null {
    const scroll = root.getElementById("stage-scroll");
    const img = root.getElementById("stage-img") as HTMLImageElement | null;
    if (!scroll || !img) return null;
    const w = Number(img.getAttribute("width"));
    const h = Number(img.getAttribute("height"));
    if (!w || !h || !scroll.clientWidth || !scroll.clientHeight) return null;
    stageBox = { w: scroll.clientWidth, h: scroll.clientHeight };
    // Keep a margin around the fitted image: markers are counter-scaled to stay
    // legible (see --marker-scale), so one whose center sits on the image edge
    // sticks out by up to ~14px and would be cut off by the stage.
    const pad = 14;
    return Math.min(1, (scroll.clientWidth - 2 * pad) / w, (scroll.clientHeight - 2 * pad) / h);
  }

  // Showcase, stacked (narrow) layout only: the details card grows with its
  // content, so a page that lets the widget size itself would see everything
  // below it jump as the selection moves between short and long items. Measure
  // a tall card (90th percentile) among the items on the current image — not
  // the maximum, and not the whole catalog: a few parts with a huge
  // "alternates" list would leave a big empty area under every other card —
  // once per width, used as the card's min-height (--showcase-details-min,
  // read in style.css). The rare longer card simply grows past it.
  let detailsMinKey = "";
  function applyShowcaseDetailsMinHeight() {
    if (!db || activeImageId === null) return;
    const width = container.clientWidth;
    if (!width || width > 640) return;
    const onImage = new Set(listLinksForImage(db, activeImageId).map((l) => l.url));
    const rows = catalogRows(db).filter((r) => onImage.has(r.url));
    const key = `${Math.round(width)}:${activeImageId}:${rows.length}:${rows[0]?.url ?? ""}`;
    if (key === detailsMinKey) return;
    detailsMinKey = key;
    const probe = document.createElement("div");
    probe.style.cssText = `position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;width:${width}px;--showcase-details-min:0px`;
    container.appendChild(probe);
    const heights: number[] = [];
    for (const row of rows) {
      // Two dummy markers so the prev/next row is included in the measurement.
      probe.innerHTML = renderShowcaseDetails(row, [
        { id: 1, url: row.url },
        { id: 2, url: "\0" },
      ]);
      heights.push((probe.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0);
    }
    probe.remove();
    heights.sort((a, b) => a - b);
    const tall = heights[Math.max(0, Math.ceil(heights.length * 0.9) - 1)] ?? 0;
    container.style.setProperty("--showcase-details-min", `${tall}px`);
  }

  /**
   * The other half of a deep link (see MountViewerOptions' own doc) —
   * applied after the catalog's own openBytes() has already reset
   * activeImageId/selectedLinkId to "first image, none selected", and
   * only once each id is confirmed to still exist in what actually
   * loaded (a stale link from an edited-since catalog silently falls
   * back to that same default instead of throwing).
   */
  const agentHost: ViewerAgentHost = {
    db: () => db,
    state: () => ({
      catalogMode,
      // Same condition as the cart buttons (see render): without one there is nowhere to review the list.
      listEnabled: (mode === "full" || showcaseCart) && cartMode === "accumulate" && catalogMode !== "quiz",
      activeImageId,
      selectedUrl:
        db && activeImageId !== null && selectedLinkId !== null
          ? (listLinksForImage(db, activeImageId).find((l) => l.id === selectedLinkId && !isNavLink(l))?.url ?? null)
          : null,
      list: [...cartItems],
    }),
    actionLabel: () => directOpenLabel(),
    openScreen: (imageId) => actionSelectImage(imageId),
    openItem: (imageId, url) => actionGoToSearchResult(imageId, url),
    addToList: (url) => {
      if (!cartItems.has(url)) actionToggleCart(url);
    },
    confirmOpen: ({ name, url }, signal) =>
      new Promise<boolean>((resolve) => {
        closeAgentConfirm(); // a newer request replaces one still waiting
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        const request = {
          name,
          url,
          settle: (opened: boolean) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(opened);
          },
        };
        const onAbort = () => {
          if (agentConfirm !== request) return;
          closeAgentConfirm();
          render();
        };
        signal?.addEventListener("abort", onAbort);
        agentConfirm = request;
        render();
        root.getElementById("agent-confirm-cancel")?.focus();
      }),
  };

  /** Answers a waiting agent request with "not opened" — the catalog changed, or the visitor declined. */
  function closeAgentConfirm() {
    const pending = agentConfirm;
    agentConfirm = null;
    pending?.settle(false);
  }

  function actionAgentConfirmCancel() {
    closeAgentConfirm();
    render();
  }

  function actionAgentConfirmOpen() {
    const pending = agentConfirm;
    if (!pending) return;
    agentConfirm = null;
    window.open(pending.url, "_blank", "noopener,noreferrer");
    pending.settle(true);
    render();
  }

  /**
   * Offers the open catalog's tools to a browser agent, or withdraws them when
   * there is no open catalog. A reader-mode viewer belongs to a host that has
   * its own agent story, so it registers nothing.
   */
  function syncAgentTools() {
    closeAgentConfirm();
    if (db && !readerMode) agentTools.set(buildViewerTools(agentHost));
    else agentTools.clear();
  }

  function applyInitialSelection() {
    if (!db) return;
    if (options.initialImageId !== undefined && catalogImages(db).some((i) => i.id === options.initialImageId)) {
      activeImageId = options.initialImageId;
      resetZoomForImage(activeImageId);
    }
    if (activeImageId !== null && options.initialLinkId !== undefined && listLinksForImage(db, activeImageId).some((l) => l.id === options.initialLinkId && !isNavLink(l))) {
      selectedLinkId = options.initialLinkId;
    }
    const geometry = options.initialGeometry;
    const hasGeometry = !!geometry && (geometry.zoom !== undefined || geometry.cx !== undefined || geometry.cy !== undefined || geometry.region !== undefined);
    if (hasGeometry && mode !== "showcase" && catalogMode !== "quiz") {
      viewRegion = normalizeRegion(geometry.region);
      pendingGeometry = geometry;
      mobileTab = "stage"; // a view link is about the picture
    }
    syncAddressBar();
    render();
    if (pendingGeometry) applyPendingGeometry();
    else if (selectedLinkId !== null) centerSelection();
  }

  async function boot() {
    container.innerHTML = `<p style="padding:1rem">${escapeHtml(t("boot.loading"))}</p>`;
    SQL = await initSqlite(options.wasmUrl);

    if (options.initialSrc) {
      // Set before loading so a protected catalog's lock screen keeps the deep
      // link in the address bar (see currentDeepLinkParams).
      initialSelectionPending = true;
      pendingLinkKey = options.initialKey ?? null;
      try {
        await loadFromUrl(options.initialSrc);
      } finally {
        pendingLinkKey = null;
      }
      // A protected catalog has no images to validate ids against yet: keep
      // the deep link until it is unlocked (see actionUnlock).
      if (!locked) {
        initialSelectionPending = false;
        applyInitialSelection();
      }
    } else {
      render();
    }
  }

  /**
   * Keeps `?src=&image=&link=` in the address bar matching whatever's
   * actually on screen (a no-op unless updateAddressBar and currentSrcUrl
   * are both set — see MountViewerOptions) — the mechanism behind both the
   * page being a real deep link on reload/copy-paste and the "Share view…"
   * QR code below actually pointing at the current image/hotspot, not just
   * the catalog's cover. Called after every navigation, not just on load
   * (see actionSelectImage/actionSelectHotspot/actionGoToSearchResult).
   */
  /**
   * Forgets this instance's own "Share view…" room (if any) and closes its
   * dialog — called whenever a genuinely different catalog gets opened (see
   * loadFromUrl's isNewSource and openBytes' `handle` branch below), since
   * an old room's snapshot is now of the wrong catalog. Does NOT delete the
   * room server-side (that needs the explicit "Stop sharing" button,
   * actionStopSharing) — it just stops being *this* tab's business once a
   * different catalog is open here.
   */
  function resetShareViewState() {
    shareRoomServerUrl = null;
    shareRoomId = null;
    shareRoomOwnerToken = null;
    shareViewDialogOpen = false;
    shareViewError = null;
  }

  function syncAddressBar() {
    if (!updateAddressBar) return;
    const params = currentDeepLinkParams();
    if (!params) return;
    // Keep the fragment: it may carry a share link's `#key=` (see initialKey).
    history.replaceState(null, "", `?${params.toString()}${location.hash}`);
  }

  /** Never throws — returns an error message on failure, or null on success. */
  async function loadFromUrl(url: string, init?: RequestInit): Promise<string | null> {
    // A plain re-fetch of the *same* address (actionRefresh, including a
    // refresh of this instance's own "Share view…" room) must leave
    // shareRoom* alone — only a genuinely different source below means the
    // old share (if any) is now stale.
    const isNewSource = url !== currentSrcUrl;
    try {
      // Ask the server whether our own catalogs changed on every open (a cheap
      // 304 when they did not). Static hosts such as GitHub Pages send
      // `max-age=600`, so without this a catalog updated on the site would
      // keep showing the old copy from the browser's cache for 10 minutes.
      // Left at the default for other hosts: a conditional request could turn
      // their CORS request into one they did not expect, and their caching is
      // theirs to decide.
      const sameOrigin = new URL(url, location.href).origin === location.origin;
      const res = await fetch(url, sameOrigin ? { cache: "no-cache", ...init } : init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      await openBytes(bytes, baseName(new URL(url, location.href).pathname), null);
      currentSrcUrl = url;
      currentFetchInit = init ?? null;
      openedFileHandle = null;
      if (isNewSource) resetShareViewState();
      syncAddressBar();
      return null;
    } catch (err) {
      const message = (err as Error).message;
      statusMessage = t("status.loadFailed", { url, message });
      render();
      return message;
    }
  }

  function actionOpenRemote() {
    remoteDialogOpen = true;
    remoteUrlValue = "";
    remoteError = null;
    render();
  }

  /** "Try a demo catalog" on the empty-state screen — see DEMO_CATALOGS. */
  function actionOpenDemo(url: string) {
    void loadFromUrl(url);
  }

  function actionCancelRemote() {
    if (remoteLoading) return; // let an in-flight request settle rather than leaving stale state
    remoteDialogOpen = false;
    render();
  }

  async function actionSubmitRemote() {
    if (remoteLoading) return;
    const url = remoteUrlValue.trim();
    if (!url) return;
    remoteLoading = true;
    remoteError = null;
    render();
    const error = await loadFromUrl(url);
    // On success, openBytes() already closed the dialog and re-rendered —
    // nothing left to do. On failure, keep the dialog open and show the
    // error right next to the field: closing it and leaving only a small
    // status hint in the toolbar corner reads as "nothing happened".
    remoteLoading = false;
    if (error) {
      remoteError = error;
      render();
    }
  }

  /**
   * Re-reads the catalog from wherever it was last opened — refetches
   * currentSrcUrl if it was loaded via URL, or re-reads openedFileHandle
   * from disk if it was opened via the local file picker (a catalog synced
   * locally by a cloud-drive client is the common case for that path). For
   * watching a catalog someone else is actively editing without leaving the
   * page. Keeps the current image/hotspot/zoom selected if they still exist
   * in the refreshed data, instead of snapping back to the first image the
   * way a plain reopen does.
   */
  async function actionRefresh() {
    if ((!currentSrcUrl && !openedFileHandle) || refreshing) return;
    const savedImageId = activeImageId;
    const savedLinkId = selectedLinkId;
    const savedZoom = zoom;
    refreshing = true;
    render();
    if (currentSrcUrl) {
      await loadFromUrl(currentSrcUrl, fetchInitFor(currentSrcUrl));
    } else if (openedFileHandle) {
      try {
        const file = await openedFileHandle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        await openBytes(bytes, baseName(file.name), openedFileHandle);
      } catch (err) {
        statusMessage = t("status.refreshFailed", { name: openedFileHandle.name, message: (err as Error).message });
      }
    }
    refreshing = false;
    if (db && savedImageId !== null && catalogImages(db).some((i) => i.id === savedImageId)) {
      activeImageId = savedImageId;
      if (savedLinkId !== null && listLinksForImage(db, savedImageId).some((l) => l.id === savedLinkId)) {
        selectedLinkId = savedLinkId;
      }
      zoom = savedZoom;
    }
    render();
  }

  /**
   * Opens either format transparently — sniffed from the file's actual tables,
   * not its extension (see detectFileKind). A legacy `.sch` file is converted
   * in-memory into a fresh catalog in *our* schema (importSchCatalog), so
   * everything downstream (rendering, search, folders, instance-nav) just
   * works without a parallel "legacy" code path anywhere else in this app.
   */
  async function openBytes(
    bytes: Uint8Array,
    sourceName = t("legacy.sourceName"),
    handle: EcmFileSystemFileHandle | null,
    // The still-encrypted file, when `bytes` were just unlocked from it (see actionUnlock).
    encrypted: Uint8Array | null = null,
  ) {
    protectedSource = encrypted;
    catalogBack = nextCatalogBack;
    nextCatalogBack = null;
    if (isProtectedCatalog(bytes)) {
      let unlocked: Uint8Array | null = null;
      // Refresh of a catalog already unlocked this session must not ask again,
      // and a share link's key opens it straight away.
      const candidate = refreshing && sessionPassword ? sessionPassword : pendingLinkKey;
      let keyProblem: string | null = null;
      if (candidate) {
        try {
          unlocked = await unlockCatalog(bytes, candidate);
          sessionPassword = candidate;
        } catch (err) {
          // A changed password or a stale link: fall through to the lock
          // screen and, for a link's key, say why it did not open by itself.
          // Any other failure (e.g. no WebCrypto outside HTTPS) is reported as is.
          if (candidate === pendingLinkKey) {
            keyProblem = err instanceof ProtectedCatalogError && err.code === "wrong-password" ? t("lock.linkKeyFailed") : (err as Error).message;
          }
        }
      }
      if (!unlocked) {
        lockCatalog(bytes, sourceName, handle);
        if (keyProblem) {
          lockError = keyProblem;
          render();
        }
        return;
      }
      protectedSource = bytes;
      bytes = unlocked;
    }
    const kind = detectFileKind(SQL, bytes);
    if (kind === "legacy-sch") {
      statusMessage = t("status.converting");
      render();
      // Yield one tick so the status message above actually paints before the
      // (synchronous, potentially slow for a big catalog) conversion work runs.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const result = await importSchCatalog(SQL, bytes, sourceName);
      db = result.db;
      statusMessage = t(result.skippedDiagrams ? "status.convertedSkipped" : "status.converted", {
        name: sourceName,
        count: result.imageCount,
        skipped: result.skippedDiagrams,
      });
    } else {
      db = openCatalog(SQL, bytes);
      const meta = readMeta(db);
      statusMessage = t("status.opened", { name: meta.catalogName });
    }
    const loadedMeta = readMeta(db);
    catalogMode = loadedMeta.catalogMode;
    applyDefaultColWidths();
    cartMode = loadedMeta.cartMode;
    cartIdPattern = loadedMeta.cartIdPattern;
    cartItemParam = loadedMeta.cartItemParam;
    cartCheckoutBaseUrl = loadedMeta.cartCheckoutBaseUrl;
    whereToBuy = loadedMeta.whereToBuy;
    whereToBuyOpen = null;
    // Resume a cart saved before the tab/app was closed (see actionToggleCart)
    // rather than always starting fresh — same sourceName+catalogName pair
    // must have been used to save it, so switching to a genuinely different
    // catalog naturally starts from an empty cart instead.
    cartStorageKeyValue = cartStorageKey(sourceName, loadedMeta.catalogName);
    cartItems = loadPersistedCart(cartStorageKeyValue, storage);
    quizStorageKeyValue = quizStorageKey(sourceName, loadedMeta.catalogName);
    quizPicks = loadQuizPicks(quizStorageKeyValue, storage);
    foundUrls = new Map();
    cartOpen = false;
    variantDialogUrl = null;
    bookmarksOpen = false;
    bookmarkList = [];
    bookmarksKey = bookmarksStorageKey(sourceName, loadedMeta.catalogName);
    activeImageId = catalogImages(db)[0]?.id ?? null;
    selectedLinkId = null;
    resetZoomForImage(activeImageId);
    lastViewKey = ""; // a new catalog's first view is news even if its ids match the last one's
    // Fresh catalog: start on the catalog's own defaultView (see CatalogMeta
    // — "images" unless the author picked otherwise in Store settings).
    // Only visible below the mobile-tab breakpoint (embeds in a narrow
    // container, or an actual phone) — a single-image catalog especially
    // benefits from skipping straight to "diagram", since the image list
    // is then just a pointless extra tap before the actual content.
    mobileTab = loadedMeta.defaultView === "diagram" ? "stage" : loadedMeta.defaultView === "table" ? "table" : "images";
    tableAutoScrolledForBuy = false; // this catalog's table hasn't had its first-display Buy-reveal scroll yet
    remoteDialogOpen = false;
    locked = null;
    lockPassword = "";
    lockError = null;
    openedFileHandle = handle;
    if (handle) {
      currentSrcUrl = null;
      // A local file pick (or refresh of one) is always a deliberate fresh
      // open — and, per actionShareView's own doc, can never coincide with
      // an active share of *this* instance's making (sharing always clears
      // openedFileHandle first) — so this is a no-op in that case, not a
      // conflict.
      resetShareViewState();
    }
    syncAgentTools();
    render();
    emit("load", {
      catalog: loadedMeta.catalogName,
      file: sourceName,
      protected: protectedSource !== null,
      images: catalogImages(db).length,
      imageId: activeImageId,
    });
  }

  /**
   * Shows the lock screen for a protected file instead of opening it. Throws
   * (a ProtectedCatalogError) when the file's header is damaged, which the
   * callers report like any other failed open.
   */
  function lockCatalog(bytes: Uint8Array, sourceName: string, handle: EcmFileSystemFileHandle | null) {
    const info = readProtectedInfo(bytes);
    // The previously open catalog (if any) is replaced, exactly as opening
    // another file would — and dropping it is what disables Export/Share.
    db = null;
    activeImageId = null;
    selectedLinkId = null;
    searchOpen = false;
    cartOpen = false;
    variantDialogUrl = null;
    bookmarksOpen = false;
    bookmarksKey = null;
    cartItems = new Set();
    catalogMode = "commercial";
    locked = { bytes, sourceName, info };
    lockPassword = "";
    lockError = null;
    lockBusy = false;
    remoteDialogOpen = false;
    openedFileHandle = handle;
    if (handle) {
      currentSrcUrl = null;
      resetShareViewState();
    }
    statusMessage = t("status.locked", { name: info.name });
    syncAgentTools();
    render();
    emit("locked", { catalog: info.name, file: sourceName });
  }

  async function actionUnlock() {
    if (!locked || lockBusy || !lockPassword) return;
    const { bytes, sourceName } = locked;
    const password = lockPassword;
    lockBusy = true;
    lockError = null;
    render();
    try {
      const plain = await unlockCatalog(bytes, password);
      sessionPassword = password;
      lockBusy = false;
      await openBytes(plain, sourceName, openedFileHandle, bytes);
      if (initialSelectionPending) {
        initialSelectionPending = false;
        applyInitialSelection();
      }
      flushPendingApiView();
    } catch (err) {
      lockBusy = false;
      lockError = err instanceof ProtectedCatalogError && err.code === "wrong-password" ? t("lock.wrongPassword") : (err as Error).message;
      lockPassword = "";
      render();
      root.getElementById("lock-password")?.focus();
    }
  }

  function baseName(nameOrPath: string): string {
    const last = nameOrPath.split(/[\\/]/).pop() || nameOrPath;
    return last.replace(/\.[^./]+$/, "") || last;
  }

  async function actionOpenFile(file: File) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      await openBytes(bytes, baseName(file.name), null);
    } catch (err) {
      statusMessage = t("status.openFailed", { message: (err as Error).message });
      render();
    }
  }

  /**
   * "Open catalog…" click: prefers the File System Access API so the
   * resulting handle can back Refresh (re-reading the same file from disk —
   * the common case for a catalog synced locally via a cloud-drive client).
   * Falls back to the plain <input type=file> in browsers without it
   * (Firefox, Safari); Refresh then stays disabled for a locally-opened file.
   */
  async function actionOpenFileClicked(fallbackInput: HTMLInputElement) {
    const showOpenFilePicker = getShowOpenFilePicker();
    if (showOpenFilePicker) {
      try {
        const [handle] = await showOpenFilePicker({
          types: [
            {
              description: t("filePicker.description"),
              accept: { "application/x-sqlite3": [`.${CATALOG_FILE_EXTENSION}`, ".sch"] },
            },
          ],
        });
        if (!handle) return;
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        await openBytes(bytes, baseName(file.name), handle);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          statusMessage = t("status.openFailed", { message: (err as Error).message });
          render();
        }
      }
      return;
    }
    fallbackInput.click();
  }

  // --- Views (see view.ts) ---
  // The highlighted rectangle of the current view (drawn by the stage; empty until one is set or selected).
  let viewRegion: ViewRegion | undefined;
  // A view's zoom/position waiting for a stage that has a size (a hidden mobile tab, a window not laid out yet).
  let pendingGeometry: ViewGeometry | null = null;
  let viewEventTimer: ReturnType<typeof setTimeout> | null = null;
  let addressBarTimer: ReturnType<typeof setTimeout> | null = null;
  let lastViewKey = "";
  // The Area tool is armed: the next drag on the image draws a rectangle (one-shot).
  let regionMode = false;
  const regionToolAvailable = () => regionSelectOn && mode !== "showcase" && catalogMode !== "quiz";

  /** The stage's DOM size and the image's, or null where a view has no zoom/position (showcase, quiz, nothing shown, stage hidden). */
  function measureStage(): { scroll: HTMLElement; image: Size; box: Size } | null {
    if (mode === "showcase" || catalogMode === "quiz") return null;
    const scroll = root.getElementById("stage-scroll");
    const img = root.getElementById("stage-img");
    if (!scroll || !img) return null;
    const image = { w: Number(img.getAttribute("width")), h: Number(img.getAttribute("height")) };
    const box = { w: scroll.clientWidth, h: scroll.clientHeight };
    if (!image.w || !image.h || !box.w || !box.h) return null;
    return { scroll, image, box };
  }

  function getView(): EcatmView | null {
    if (!db || activeImageId === null) return null;
    const view: EcatmView = { v: 1, imageId: activeImageId };
    if (selectedLinkId !== null) view.linkId = selectedLinkId;
    const stage = measureStage();
    const geometry = stage
      ? readView({ left: stage.scroll.scrollLeft, top: stage.scroll.scrollTop }, zoom, stage.image, stage.box)
      : pendingGeometry;
    if (geometry?.zoom !== undefined) view.zoom = geometry.zoom;
    if (geometry?.cx !== undefined) view.cx = geometry.cx;
    if (geometry?.cy !== undefined) view.cy = geometry.cy;
    if (viewRegion) view.region = viewRegion;
    return view;
  }

  function setView(input: EcatmView) {
    const view = normalizeView(input);
    if (!db || !view || !catalogImages(db).some((i) => i.id === view.imageId)) return;
    if (view.imageId !== activeImageId) {
      activeImageId = view.imageId;
      resetZoomForImage(activeImageId);
    }
    selectedLinkId = view.linkId !== undefined && listLinksForImage(db, activeImageId!).some((l) => l.id === view.linkId && !isNavLink(l)) ? view.linkId : null;
    mobileTab = "stage"; // no-op above the mobile breakpoint — see mobileTab's declaration
    viewRegion = view.region;
    const hasGeometry = view.zoom !== undefined || view.cx !== undefined || view.cy !== undefined || view.region !== undefined;
    pendingGeometry = hasGeometry && mode !== "showcase" && catalogMode !== "quiz" ? { zoom: view.zoom, cx: view.cx, cy: view.cy, region: view.region } : null;
    syncAddressBar();
    render();
    if (pendingGeometry) applyPendingGeometry();
    else if (selectedLinkId !== null) centerSelection();
  }

  /**
   * Zooms and scrolls the stage to the waiting view, once the stage has a
   * size. True when it re-rendered (render() uses that to stop its own pass).
   */
  function applyPendingGeometry(): boolean {
    const geometry = pendingGeometry;
    const stage = geometry ? measureStage() : null;
    const placed = geometry && stage ? placeView(geometry, stage.image, stage.box) : null;
    if (!placed) return false;
    pendingGeometry = null;
    if (placed.fitted) {
      // The Fit button's state: render() measures and centers it, and keeps it fitted on resize.
      wholeFit = true;
      userZoomed = false;
      fitPending = true;
      render();
      return true;
    }
    wholeFit = false;
    userZoomed = true;
    zoom = placed.scale;
    render();
    const scroll = root.getElementById("stage-scroll");
    if (scroll) {
      scroll.scrollLeft = placed.scrollLeft;
      scroll.scrollTop = placed.scrollTop;
    }
    return true;
  }

  function actionToggleRegionMode() {
    regionMode = !regionMode;
    render();
  }

  function actionClearRegion() {
    viewRegion = undefined;
    regionMode = false;
    render();
  }

  /** Drag on the stage with the Area tool armed: draws the rectangle live, commits it on release. Pointer events, so mouse and finger alike. */
  function startRegionDraw(evt: PointerEvent) {
    if (evt.pointerType === "mouse" && evt.button !== 0) return;
    const scroll = evt.currentTarget as HTMLElement;
    const inner = root.querySelector<HTMLElement>(".stage-inner");
    const layer = root.getElementById("region-layer");
    if (!inner || !layer || activeImageId === null) return;
    evt.preventDefault();
    scroll.setPointerCapture(evt.pointerId);
    const unit = (n: number) => Math.min(1, Math.max(0, n));
    const at = (e: PointerEvent) => {
      const r = inner.getBoundingClientRect(); // already scaled by the zoom transform
      return { x: unit((e.clientX - r.left) / r.width), y: unit((e.clientY - r.top) / r.height), w: r.width, h: r.height };
    };
    const from = at(evt);
    const draft = document.createElement("div");
    draft.className = "region-box";
    draft.style.borderWidth = `${(2 / zoom).toFixed(3)}px`;
    layer.appendChild(draft);
    let rect = { x: from.x, y: from.y, w: 0, h: 0 };

    function onMove(e: PointerEvent) {
      const to = at(e);
      rect = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(to.x - from.x), h: Math.abs(to.y - from.y) };
      Object.assign(draft.style, { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` });
    }
    function finish(commit: boolean) {
      scroll.removeEventListener("pointermove", onMove);
      scroll.removeEventListener("pointerup", onUp);
      scroll.removeEventListener("pointercancel", onCancel);
      draft.remove();
      // A click or a twitch is not an area: keep the tool armed for another try.
      const area = commit ? normalizeRegion(rect) : undefined;
      if (!area || area.w * from.w < 6 || area.h * from.h < 6) return;
      viewRegion = area;
      regionMode = false;
      render();
      emit("region", { imageId: activeImageId, ...area });
    }
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    scroll.addEventListener("pointermove", onMove);
    scroll.addEventListener("pointerup", onUp);
    scroll.addEventListener("pointercancel", onCancel);
  }

  /**
   * Called after every render and scroll: sends the "view" event (at most one
   * per VIEW_EVENT_INTERVAL_MS, and only when the view really changed) and,
   * once the visitor pauses, brings the address bar up to date.
   */
  function scheduleViewEvent() {
    if (options.onEvent && viewEventTimer === null) {
      viewEventTimer = setTimeout(() => {
        viewEventTimer = null;
        const view = getView();
        if (!view) return;
        const key = viewKey(view);
        if (key === lastViewKey) return;
        lastViewKey = key;
        emit("view", { ...view });
      }, VIEW_EVENT_INTERVAL_MS);
    }
    if (updateAddressBar) {
      if (addressBarTimer !== null) clearTimeout(addressBarTimer);
      addressBarTimer = setTimeout(() => {
        addressBarTimer = null;
        syncAddressBar();
      }, ADDRESS_BAR_IDLE_MS);
    }
  }

  /**
   * The zoom an image starts at when it is opened: showcase fits it (unless
   * options.compactZoom opens a close-up — an image marked `fitOnOpen` stays
   * whole even then); full/lite open at 100%, or fitted whole when the image
   * is marked `fitOnOpen`. Quiz mode keeps its own fit-to-width.
   */
  function resetZoomForImage(id: number | null) {
    const fitOnOpen = !!(db && id !== null && catalogImages(db).find((i) => i.id === id)?.fitOnOpen);
    zoom = 1;
    userZoomed = false;
    viewRegion = undefined;
    pendingGeometry = null;
    regionMode = false;
    forceWhole = mode === "showcase" && fitOnOpen;
    wholeFit = mode !== "showcase" && catalogMode !== "quiz" && fitOnOpen;
    fitPending = mode === "showcase" || wholeFit;
  }

  function actionSelectImage(id: number) {
    activeImageId = id;
    selectedLinkId = null;
    // Showcase has no table to fall back on, so an empty details card after a
    // switch would just be a hint — select the image's first hotspot instead
    // (same "always something to read" state as the initial preselection).
    // Not where choosing is the point: a quiz question, or markers to find.
    if (mode === "showcase" && db && catalogMode !== "quiz" && !hidesMarkers(id)) {
      selectedLinkId = [...listLinksForImage(db, id)].filter((l) => !isNavLink(l)).sort((a, b) => a.id - b.id)[0]?.id ?? null;
    }
    resetZoomForImage(id);
    mobileTab = "stage"; // no-op above the mobile breakpoint — see mobileTab's declaration
    syncAddressBar();
    render();
    emit("image", { imageId: id, name: db ? (catalogImages(db).find((i) => i.id === id)?.name ?? "") : "" });
  }

  /** Whether this image draws its item markers hidden until found (see CatalogImage.hideMarkers). */
  function hidesMarkers(imageId: number | null): boolean {
    return !!(db && imageId !== null && catalogImages(db).find((i) => i.id === imageId)?.hideMarkers);
  }

  /** A hidden marker's item has been found: tapped on this visit, or a saved quiz pick. */
  function isFound(imageId: number, url: string): boolean {
    return !!foundUrls.get(imageId)?.has(url) || (quizPicks.get(imageId) ?? []).includes(url);
  }

  function actionSetMobileTab(tab: "images" | "stage" | "table") {
    mobileTab = tab;
    render();
  }

  /**
   * Clicking a hotspot directly: we know exactly which physical instance was
   * clicked. Also reached — with `toTab: "stage"` — from actionSelectRowByUrl
   * (tapping a table row) and actionCycleInstance (the instance-nav control),
   * which both want the highlight this just produced to actually become
   * visible below the mobile breakpoint (a table row's or instance-nav's
   * whole point is "show me where this is"). A *direct* tap on a hotspot
   * marker on the stage itself defaults to `"table"` instead: switching *to*
   * the stage would be a no-op (you're already looking at it), whereas
   * jumping to that row's actual name/sku/description is the useful
   * direction — no-op above the mobile breakpoint either way, see
   * mobileTab's declaration.
   */
  function actionSelectHotspot(linkId: number, toTab: "stage" | "table" = "table", pickedUrl: string | null = null) {
    // A navigation hotspot (address `#image=<id>`, see navLink.ts) has no row:
    // it opens its target image. A target that no longer exists does nothing.
    // A catalog link (`#catalog=<address>`) opens that catalog in its place.
    const link = db && activeImageId !== null ? listLinksForImage(db, activeImageId).find((l) => l.id === linkId) : undefined;
    if (db && link) {
      const target = navTargetImageId(link.url);
      if (target !== null) {
        if (catalogImages(db).some((i) => i.id === target)) actionSelectImage(target);
        return;
      }
      const catalog = catalogLinkTarget(link.url);
      if (catalog !== null) {
        const resolved = resolveCatalogLink(catalog, new URL(currentSrcUrl ?? location.href, location.href).href);
        if (resolved) {
          nextCatalogBack = currentSrcUrl ? { url: currentSrcUrl, name: readMeta(db).catalogName } : null;
          void loadFromUrl(resolved, fetchInitFor(resolved)).then(() => (nextCatalogBack = null));
        }
        return;
      }
    }
    if (link && activeImageId !== null && hidesMarkers(activeImageId)) {
      const found = foundUrls.get(activeImageId) ?? new Set<string>();
      found.add(link.url);
      foundUrls.set(activeImageId, found);
    }
    selectedLinkId = linkId;
    pickedRowUrl = pickedUrl;
    mobileTab = toTab;
    syncAddressBar();
    render();
    centerSelection();
    if (link && db) {
      emit("select", { imageId: activeImageId, linkId, url: link.url, name: findRowByUrl(db, link.url)?.name ?? link.name });
    }
  }

  /**
   * The first marker on `imageId` that stands for the row at `url`: one with
   * that address, else one with the address its `callout` names (see
   * callout.ts). Never a navigation marker.
   */
  function markerLinkFor(imageId: number, url: string, row = db ? findRowByUrl(db, url) : undefined): CatalogLink | undefined {
    if (!db) return undefined;
    const links = [...listLinksForImage(db, imageId)].filter((l) => !isNavLink(l)).sort((a, b) => a.id - b.id);
    const markerUrl = row ? markerUrlFor(row, new Set(links.map((l) => l.url))) : links.some((l) => l.url === url) ? url : null;
    return markerUrl === null ? undefined : links.find((l) => l.url === markerUrl);
  }

  /**
   * Clicking a table row: several hotspots may share this row's url (same part,
   * drawn several times), so pick the first one on this image to center on —
   * all of them still get highlighted together on the image either way. The
   * instance-nav control (see renderInstanceNav) lets the user step through
   * the rest of them from there.
   */
  function actionSelectRowByUrl(url: string) {
    if (!db || activeImageId === null) return;
    const row = findRowByUrl(db, url);
    const link = markerLinkFor(activeImageId, url, row);
    if (link) {
      actionSelectHotspot(link.id, "stage", url);
      return;
    }
    // A row listed through a navigation link (see navTargetRows): open the
    // image it belongs to, with its hotspot selected.
    if (row && row.imageId !== activeImageId) actionGoToSearchResult(row.imageId, url);
  }

  /** Rows of the images this image's navigation links open (each image once, in link order; never the image itself). */
  function navTargetRows(links: { id: number; url: string }[], imageId: number): CatalogRow[] {
    if (!db) return [];
    const targets: number[] = [];
    for (const l of [...links].sort((a, b) => a.id - b.id)) {
      const target = navTargetImageId(l.url);
      if (target !== null && target !== imageId && !targets.includes(target)) targets.push(target);
    }
    // A target that hides its markers keeps its unfound items to itself.
    return targets.flatMap((id) => listRowsForImage(db!, id).filter((r) => !hidesMarkers(id) || isFound(id, r.url)));
  }

  /**
   * Copies one table cell's full value (button lives inside the cell's own
   * hover popover — see copyCellBtn). Deliberately separate from row
   * selection: the popover fills the whole cell, so without stopPropagation
   * on the button's own click listener (see wireEvents) this would also
   * re-select the row and jump the hotspot, which nothing here asks for.
   */
  async function actionCopyCellText(url: string, column: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard permission denied/unavailable — nothing else useful to do;
      // the value was still visible in the (already-open) popover to select by hand.
      return;
    }
    copiedCell = { url, column };
    render();
    setTimeout(() => {
      if (copiedCell?.url === url && copiedCell?.column === column) copiedCell = null;
      render();
    }, 1200);
  }

  /** Steps to the next/previous hotspot sharing the current selection's url, wrapping around. */
  function actionCycleInstance(delta: number) {
    if (!db || activeImageId === null || selectedLinkId === null) return;
    const links = listLinksForImage(db, activeImageId);
    const current = links.find((l) => l.id === selectedLinkId);
    if (!current) return;
    const siblings = links.filter((l) => l.url === current.url).sort((a, b) => a.id - b.id);
    const index = siblings.findIndex((l) => l.id === selectedLinkId);
    if (index === -1) return;
    const next = siblings[(index + delta + siblings.length) % siblings.length];
    if (next) actionSelectHotspot(next.id, "stage");
  }

  function actionToggleCart(rowUrl: string) {
    // A row with variants is never added as such: the visitor picks one (see buyVariants.ts).
    if (!cartItems.has(rowUrl) && rowVariants(rowUrl).length > 0) return actionOpenVariantDialog(rowUrl);
    toggleCartItem(rowUrl);
  }

  function toggleCartItem(rowUrl: string) {
    if (cartItems.has(rowUrl)) cartItems.delete(rowUrl);
    else cartItems.add(rowUrl);
    if (cartStorageKeyValue) savePersistedCart(cartStorageKeyValue, cartItems, storage);
    render();
    emit("cart", { items: [...cartItems] });
  }

  /** The variants (see buyVariants.ts) of the first row with this url, [] for an ordinary row or a variant's own cart key. */
  function rowVariants(rowUrl: string) {
    const row = db ? catalogRows(db).find((r) => r.url === rowUrl) : undefined;
    return row ? parseBuyVariants(row.extra) : [];
  }

  /** Whether picking a variant adds it to the cart (rather than opening its store link at once), the same condition the table's own Add button uses. */
  function variantsGoToCart(): boolean {
    return (mode === "full" || showcaseCart) && cartMode === "accumulate" && catalogMode !== "quiz";
  }

  function actionOpenVariantDialog(rowUrl: string) {
    variantDialogUrl = rowUrl;
    render();
    root.getElementById("variant-close")?.focus();
  }

  /** Closes the dialog and gives the keyboard back to the row's button that opened it. */
  function actionCloseVariantDialog() {
    const url = variantDialogUrl;
    variantDialogUrl = null;
    render();
    if (url === null) return;
    Array.from(root.querySelectorAll<HTMLButtonElement>("[data-variants-url]")).find((b) => b.dataset.variantsUrl === url)?.focus({ preventScroll: true });
  }

  function actionPickVariant(sku: string) {
    const url = variantDialogUrl;
    const variant = url === null ? undefined : rowVariants(url).find((v) => v.sku === sku);
    if (!variant) return;
    if (variantsGoToCart()) toggleCartItem(variantCartKey(sku));
    else window.open(variant.buyUrl, "_blank", "noopener,noreferrer");
    actionCloseVariantDialog();
  }

  /** Toggles the toolbar's cart review panel (renderCartPanel) open/closed. */
  function actionToggleCartPanel() {
    cartOpen = !cartOpen;
    if (cartOpen) bookmarksOpen = false;
    render();
  }

  /**
   * Removes one item from the cart via its own "✕" in the review panel —
   * can't just reuse actionToggleCart (a panel row is only ever rendered
   * for an item already in the cart, so functionally that would also only
   * ever remove): unlike toggle, this also closes the panel once the last
   * item is gone, matching actionClearCart/actionOpenCart's "nothing left
   * to review" behavior instead of leaving an empty panel stuck open.
   */
  function actionRemoveFromCart(rowUrl: string) {
    cartItems.delete(rowUrl);
    if (cartStorageKeyValue) savePersistedCart(cartStorageKeyValue, cartItems, storage);
    if (cartItems.size === 0) cartOpen = false;
    render();
    emit("cart", { items: [...cartItems] });
  }

  /**
   * Records a click on an answer option (hotspot or table row) for the current
   * question — a no-op once it is settled, so later clicks only select. The
   * caller re-renders (it selects the clicked hotspot right after).
   */
  function actionQuizAnswer(url: string) {
    if (!db || activeImageId === null || !quizStorageKeyValue) return;
    if (quizNow && quizNow.status !== "open") return;
    const picks = quizPicks.get(activeImageId) ?? [];
    if (picks.includes(url)) return;
    quizPicks.set(activeImageId, [...picks, url]);
    saveQuizPicks(quizStorageKeyValue, quizPicks, storage);
    const rows = listRowsForImage(db, activeImageId);
    const row = rows.find((r) => r.url === url);
    if (!row) return;
    const state = evaluateQuestion(rows, quizPicks.get(activeImageId)!);
    const score = scoreQuiz(catalogImages(db).map((img) => evaluateQuestion(listRowsForImage(db!, img.id), quizPicks.get(img.id) ?? [])));
    emit("answer", {
      imageId: activeImageId,
      url,
      name: row.name,
      correct: isCorrectRow(row),
      status: state.status,
      need: state.need,
      found: rows.filter((r) => isCorrectRow(r) && state.picked.includes(r.url)).length,
      score,
    });
  }

  /** Jumps to the next question (in list order, wrapping) that has not been answered yet. */
  function actionQuizNext() {
    if (!db) return;
    const order = catalogImages(db).filter((i) => quizStates.get(i.id)?.isQuestion);
    const from = order.findIndex((i) => i.id === activeImageId);
    for (let step = 1; step <= order.length; step++) {
      const next = order[(from + step) % order.length];
      if (next && quizStates.get(next.id)?.status === "open") {
        actionSelectImage(next.id);
        return;
      }
    }
  }

  /** Forgets every answer for this catalog and goes back to the first question. */
  function actionQuizReset() {
    if (!db || !quizStorageKeyValue) return;
    if (typeof confirm === "function" && !confirm(t("quiz.resetConfirm"))) return;
    quizPicks = new Map();
    saveQuizPicks(quizStorageKeyValue, quizPicks, storage);
    const first = catalogImages(db)[0];
    if (first) actionSelectImage(first.id);
    else render();
  }

  /**
   * "Print results": a sheet with the score and, per question the visitor has
   * settled, their answer, the verdict and the explanation. Questions not yet
   * settled print as "Not answered" and never reveal their right answers, so
   * the sheet cannot double as an answer key for someone who has not taken
   * the test. Same print sheet mechanics as actionPrintCollection.
   */
  function actionPrintQuizResults() {
    if (!db || !quizTotals || quizTotals.answered === 0) return;
    const database = db;
    const totals = quizTotals;
    const catalogTitle = readMeta(database).catalogName || t("catalog.untitled");
    const names = (rows: CatalogRow[], urls: Iterable<string>) => {
      const wanted = new Set(urls);
      return rows.filter((r) => wanted.has(r.url)).map((r) => r.name || r.url).join(" · ");
    };
    const section = groupImagesByFolder(catalogImages(database))
      .map((group) => {
        const items = group.images
          .filter((img) => quizStates.get(img.id)?.isQuestion)
          .map((img) => {
            const st = quizStates.get(img.id)!;
            const rows = listRowsForImage(database, img.id);
            const settled = st.status !== "open";
            const kind = st.status === "passed" ? "right" : st.status === "failed" ? "wrong" : "none";
            const mark = kind === "right" ? "✓" : kind === "wrong" ? "✗" : "–";
            const verdict = t(kind === "right" ? "print.quiz.correct" : kind === "wrong" ? "print.quiz.wrong" : "print.quiz.none");
            const last = rows.find((r) => r.url === st.picked[st.picked.length - 1]);
            const lines = settled
              ? `<div><b>${escapeHtml(t("print.quiz.yours"))}:</b> ${escapeHtml(names(rows, st.picked))}</div>
                 ${kind === "wrong" ? `<div><b>${escapeHtml(t("print.quiz.right"))}:</b> ${escapeHtml(names(rows, st.green))}</div>` : ""}
                 ${last?.description ? `<em>${escapeHtml(last.description)}</em>` : ""}`
              : "";
            return `<li class="${kind}"><div class="q-head"><span class="mark">${mark}</span><strong>${escapeHtml(img.name)}</strong><span class="verdict">${escapeHtml(verdict)}</span></div>${lines}</li>`;
          })
          .join("");
        if (!items) return "";
        return `${group.folder ? `<h2>${escapeHtml(group.folder)}</h2>` : ""}<ul>${items}</ul>`;
      })
      .join("");
    const scoreLine = t("print.quiz.score", { correct: totals.correct, total: totals.total, percent: totals.percent });
    const answeredLine = totals.finished ? "" : ` · ${t("print.quiz.answered", { answered: totals.answered, total: totals.total })}`;
    const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="UTF-8" /><title>${escapeHtml(t("print.heading", { catalog: catalogTitle }))}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 700px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.3rem; margin: 0 0 0.75rem; }
  h2 { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; color: #555; margin: 1.5rem 0 0.25rem; }
  .meta { display: flex; justify-content: space-between; gap: 1rem; font-size: 0.95rem; margin: 0 0 0.5rem; }
  .score { font-size: 1.15rem; font-weight: 700; margin: 0.5rem 0 1rem; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 0.6rem 0 0.6rem 0.75rem; border-bottom: 1px solid #ddd; border-left: 4px solid #bbb; margin: 0.35rem 0; break-inside: avoid; font-size: 0.92rem; }
  li.right { border-left-color: #16a34a; }
  li.wrong { border-left-color: #dc2626; }
  .q-head { display: flex; gap: 0.5rem; align-items: baseline; }
  .q-head strong { flex: 1; }
  .mark { font-weight: 700; width: 1.1em; }
  li.right .mark, li.right .verdict { color: #16a34a; }
  li.wrong .mark, li.wrong .verdict { color: #dc2626; }
  .verdict { font-size: 0.8rem; white-space: nowrap; }
  li em { display: block; font-style: normal; color: #555; margin-top: 0.2rem; }
  li div + div { margin-top: 0.1rem; }
  /* A zero page margin is what makes the browser drop its own header/footer
     (date, "about:blank", page count); the empty thead/tfoot repeat on every
     printed page and stand in for the margin. */
  @page { margin: 0; }
  table.sheet { width: 100%; border-collapse: collapse; }
  table.sheet td { padding: 0; }
  .page-gap { height: 1.5cm; }
  @media print { body { margin: 0 auto; } }
</style>
</head><body>
<table class="sheet">
  <thead><tr><td><div class="page-gap"></div></td></tr></thead>
  <tfoot><tr><td><div class="page-gap"></div></td></tr></tfoot>
  <tbody><tr><td>
    <h1>${escapeHtml(t("print.heading", { catalog: catalogTitle }))}</h1>
    <div class="meta"><span>${escapeHtml(t("print.quiz.name"))}: ______________________</span><span>${escapeHtml(t("print.quiz.date"))}: ${escapeHtml(new Date().toLocaleDateString(locale))}</span></div>
    <div class="score">${escapeHtml(scoreLine + answeredLine)}</div>
    ${section}
  </td></tr></tbody>
</table>
</body></html>`;
    // No "noopener": the new tab is our own trusted HTML, written in below.
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
  }

  /** Evaluates the open image (quizNow) and every image (quizStates, quizTotals); all null/empty outside catalog_mode "quiz". */
  function computeQuizState(images: CatalogImageInfo[], activeId: number | null, activeRows: CatalogRow[]) {
    quizNow = null;
    quizStates = new Map();
    quizTotals = null;
    if (catalogMode !== "quiz" || !db) return;
    for (const img of images) {
      const imgRows = img.id === activeId ? activeRows : listRowsForImage(db, img.id);
      quizStates.set(img.id, evaluateQuestion(imgRows, quizPicks.get(img.id) ?? []));
    }
    quizNow = activeId !== null ? (quizStates.get(activeId) ?? null) : null;
    quizTotals = scoreQuiz(quizStates.values());
  }

  /** CSS classes painting an option green/red on the image and in the table. */
  function quizClasses(url: string): string[] {
    if (!quizNow) return [];
    if (quizNow.red.has(url)) return ["quiz-wrong"];
    if (quizNow.green.has(url)) return ["quiz-right"];
    return [];
  }

  /** Keeps the ✓/✗/progress badge on the same line as the name's last word instead of dropping onto a line of its own. */
  function imageNameWithBadge(name: string, badge: string): string {
    if (!badge) return escapeHtml(name);
    const cut = name.lastIndexOf(" ");
    if (cut < 0) return `<span class="nowrap">${escapeHtml(name)}${badge}</span>`;
    return `${escapeHtml(name.slice(0, cut))} <span class="nowrap">${escapeHtml(name.slice(cut + 1))}${badge}</span>`;
  }

  function quizBadge(imageId: number): string {
    const s = quizStates.get(imageId);
    if (!s?.isQuestion) return "";
    // Started but not settled ("Name three ..." with one right pick so far): show the progress instead of nothing.
    if (s.status === "open") return s.green.size > 0 ? ` <span class="quiz-badge quiz-partial" aria-label="${te("quiz.badge.partial", { done: s.green.size, need: s.need })}">${s.green.size}/${s.need}</span>` : "";
    return s.status === "passed" ? ` <span class="quiz-badge quiz-right" aria-label="${te("quiz.badge.right")}">✓</span>` : ` <span class="quiz-badge quiz-wrong" aria-label="${te("quiz.badge.wrong")}">✗</span>`;
  }

  /**
   * Under the card: the verdict and the explanation of the option just picked,
   * so a phone (one panel at a time) need not switch to the table to learn
   * whether it was right. Shown from the first answer on; hidden on wide
   * layouts, where the table already says it (see style.css).
   */
  function renderQuizFeedback(rows: CatalogRow[]): string {
    if (!quizNow?.isQuestion || quizNow.picked.length === 0) return "";
    const s = quizNow;
    const last = rows.find((r) => r.url === s.picked[s.picked.length - 1]);
    const { kind, headline } = quizVerdict(s);
    // While the question is still open the explanation would only cover the options still to pick.
    const why = s.status !== "open" && last?.description ? `<div class="quiz-feedback-why">${escapeHtml(last.description)}</div>` : "";
    return `<div class="quiz-feedback ${kind}" role="status"><div class="quiz-feedback-head">${escapeHtml(headline)}</div>${why}</div>`;
  }

  /** The verdict on a question's last pick: "right so far" / "try again" while it is open, then right or wrong. */
  function quizVerdict(s: QuestionState): { kind: string; headline: string } {
    if (s.status === "passed") return { kind: "right", headline: t("quiz.feedback.right") };
    if (s.status === "failed") {
      const names = db && activeImageId !== null ? listRowsForImage(db, activeImageId).filter((r) => s.green.has(r.url)).map((r) => r.name) : [];
      return { kind: "wrong", headline: t("quiz.feedback.wrong", { answer: names.join(" · ") }) };
    }
    // Still open: the last pick was either right (more to go) or wrong with tries left.
    const last = s.picked[s.picked.length - 1];
    if (last !== undefined && s.red.has(last)) return { kind: "wrong", headline: t("quiz.feedback.tryAgain") };
    return { kind: "open", headline: t("quiz.feedback.more", { left: s.need - s.green.size }) };
  }

  /** The toolbar's score, "next question" and restart controls. */
  function renderQuizBar(): string {
    if (!quizTotals || quizTotals.total === 0) return "";
    const done = quizTotals.finished;
    // Nothing to jump to when the only unanswered question is the one on screen.
    const nextDisabled = !catalogImages(db!).some((i) => i.id !== activeImageId && quizStates.get(i.id)?.status === "open");
    const score = done
      ? te("quiz.final", { correct: quizTotals.correct, total: quizTotals.total, percent: quizTotals.percent })
      : te("quiz.score", { correct: quizTotals.correct, answered: quizTotals.answered, total: quizTotals.total });
    return `<span class="quiz-score ${done ? "done" : ""}" role="status">${score}</span>
                 <button id="btn-quiz-next" ${done || nextDisabled ? "disabled" : ""} title="${te("quiz.next.tip")}">${te("quiz.next")}</button>
                 <button id="btn-quiz-print" ${quizTotals.answered === 0 ? "disabled" : ""} title="${te("quiz.print.tip")}">${te("quiz.print")}</button>
                 <button id="btn-quiz-reset" ${quizTotals.answered === 0 ? "disabled" : ""} title="${te("quiz.reset.tip")}">${te("quiz.reset")}</button>`;
  }

  /** Empties the cart entirely (panel's "Clear cart" button) — the only way to do this used to be re-finding and re-clicking every item's own Buy button one at a time. Closes the panel too, same as actionOpenCart: nothing left in it to review. */
  function actionClearCart() {
    if (cartItems.size === 0) return;
    cartItems.clear();
    if (cartStorageKeyValue) savePersistedCart(cartStorageKeyValue, cartItems, storage);
    cartOpen = false;
    render();
    emit("cart", { items: [] });
  }

  /**
   * The Collection panel's one bulk action — "Checkout" under "commercial"
   * (actionOpenCart), "Print list" under "education" (actionPrintCollection).
   * They don't share one implementation because they don't share one goal:
   * a real store cart genuinely wants everything opened/paid for at once, a
   * school reference list just wants a keepable artifact — see
   * actionPrintCollection's own doc comment for why "open every tab at
   * once" turned out to be the wrong shape for that second case.
   */
  function actionCartPrimaryAction() {
    if (isListMode(catalogMode)) actionPrintCollection();
    else actionOpenCart();
  }

  /**
   * "Checkout" for every cart item, then leaves the cart as-is (mirrors the
   * single-item Buy button, which never cleared itself either) — just
   * closes the review panel, since the review is done.
   *
   * Cart items split into two groups: a `buy_url` matching cartIdPattern
   * (a real store's SKU-style link, e.g. Payhip) is combinable — every such
   * id across the cart collapses into ONE checkout URL via
   * buildCartCheckoutUrl. A `buy_url` that doesn't match (some other/
   * unrecognized store link) opens individually, one window.open per item,
   * instead of being silently dropped — rare for a real store cart (they
   * normally share one pattern), so unlike actionPrintCollection's crowd of
   * reference links, a popup blocker swallowing all but the first of these
   * is an edge case worth tolerating rather than designing the whole
   * checkout flow around.
   */
  function actionOpenCart() {
    if (!db || cartItems.size === 0) return;
    const combinableIds: string[] = [];
    const directUrls: string[] = [];
    const items: { url: string; name: string; buyUrl: string }[] = [];
    for (const r of expandVariantRows(catalogRows(db))) {
      if (!cartItems.has(r.url)) continue;
      const buyUrl = typeof r.extra.buy_url === "string" ? r.extra.buy_url : "";
      if (!buyUrl) continue;
      items.push({ url: r.url, name: r.name, buyUrl });
      const id = parseCartItemId(buyUrl, cartIdPattern);
      if (id !== null) combinableIds.push(id);
      else directUrls.push(buyUrl);
    }
    if (combinableIds.length === 0 && directUrls.length === 0) return;
    // The host may finish the visit its own way (a game's ending) instead of the store.
    if (!emit("checkout", { items }, true)) {
      cartOpen = false;
      render();
      return;
    }
    if (combinableIds.length > 0) {
      window.open(buildCartCheckoutUrl(combinableIds, cartItemParam, cartCheckoutBaseUrl), "_blank", "noopener,noreferrer");
    }
    for (const url of directUrls) window.open(url, "_blank", "noopener,noreferrer");
    cartOpen = false;
    render();
  }

  /**
   * "Print list" for every Collection item — a printable sheet with each
   * item's name and its own link, plus a scannable QR code, instead of
   * trying to open every item's tab at once. Batch-opening N tabs from one
   * click is exactly the kind of thing browsers' popup blockers exist to
   * stop — reliably only the first (sometimes none) actually opens, worse
   * yet on a school-managed Chromebook with stricter popup policy. A sheet
   * a class can print, hand out, or scan links from with a phone has no
   * such ceiling, and doubles as a worksheet. Opens in a new tab rather
   * than replacing the viewer, and leaves the Collection untouched — this
   * is a printable copy, not a checkout. Each item's description is printed
   * under its name (e.g. "3 sets × 10 reps" in a fitness workout).
   */
  function actionPrintCollection() {
    // The full address (often a long percent-encoded search URL) lives in the
    // link and the QR code; the sheet shows a short label plus the host.
    const hostOf = (u: string) => {
      try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; }
    };
    if (!db || cartItems.size === 0) return;
    const rows = expandVariantRows(catalogRows(db)).filter((r) => cartItems.has(r.url));
    const catalogTitle = readMeta(db).catalogName || t("catalog.untitled");
    const items = rows
      .map((r) => {
        const buyUrl = typeof r.extra.buy_url === "string" ? r.extra.buy_url : "";
        return `
          <li>
            <div class="item-text">
              <strong>${escapeHtml(r.name || r.url)}</strong>
              ${r.description ? `<em>${escapeHtml(r.description)}</em>` : ""}
              ${buyUrl ? `<a href="${escapeHtml(buyUrl)}">${escapeHtml(t("buy.open"))} · ${escapeHtml(hostOf(buyUrl))}</a>` : `<span>${escapeHtml(t("print.noLink"))}</span>`}
            </div>
            ${buyUrl ? `<div class="item-qr">${renderQrCodeSvg(buyUrl)}</div>` : ""}
          </li>`;
      })
      .join("");
    const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="UTF-8" /><title>${escapeHtml(t("print.heading", { catalog: catalogTitle }))}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.3rem; margin: 0 0 1.5rem; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.9rem 0; border-bottom: 1px solid #ddd; }
  .item-text { min-width: 0; }
  .item-text strong { display: block; font-size: 1rem; }
  .item-text em { display: block; font-style: normal; font-size: 0.95rem; margin: 0.15rem 0 0.25rem; }
  .item-text a { font-size: 0.8rem; color: #2563eb; word-break: break-all; }
  .item-text span { font-size: 0.8rem; color: #888; }
  .item-qr { flex: none; width: 72px; height: 72px; }
  /* A zero page margin is what makes the browser drop its own header/footer
     (date, "about:blank", page count). The empty thead/tfoot below repeat on
     every printed page and stand in for the margin. */
  @page { margin: 0; }
  table.sheet { width: 100%; border-collapse: collapse; }
  table.sheet td { padding: 0; }
  .page-gap { height: 1.5cm; }
  @media print { body { margin: 0 auto; } }
</style>
</head><body>
<table class="sheet">
  <thead><tr><td><div class="page-gap"></div></td></tr></thead>
  <tfoot><tr><td><div class="page-gap"></div></td></tr></tfoot>
  <tbody><tr><td>
    <h1>${escapeHtml(t("print.heading", { catalog: catalogTitle }))}</h1>
    <ul>${items}</ul>
  </td></tr></tbody>
</table>
</body></html>`;
    // No "noopener" here (unlike every other window.open in this file) —
    // this tab's whole content is our own trusted HTML string, written in
    // via document.write right below, which needs a scriptable (non-
    // opener-severed) window reference to work at all.
    const w = window.open("", "_blank");
    if (!w) return; // a single new-tab open still needs the user's popup permission once
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
  }

  /** Clicking a search result: unlike actionSelectRowByUrl, this may switch images first. */
  function actionGoToSearchResult(imageId: number, url: string) {
    if (!db) return;
    searchOpen = false;
    activeImageId = imageId;
    resetZoomForImage(imageId);
    mobileTab = "stage"; // no-op above the mobile breakpoint — see mobileTab's declaration
    const link = markerLinkFor(imageId, url);
    selectedLinkId = link ? link.id : null;
    pickedRowUrl = link ? url : null;
    syncAddressBar();
    render();
    if (link) centerSelection();
  }

  function suggestedPdfFileName(): string {
    return `${catalogFileStem(db ? readMeta(db).catalogName : "")}.pdf`;
  }

  /** Opens the "Export PDF…" options dialog (see pdfOptionsDialogOpen's own doc) — the button's click handler, not the export itself. */
  function actionOpenPdfOptions() {
    if (!db || !exportPdf || exportPdfBusy) return;
    pdfQrSize = suggestedQrSize(db);
    pdfOptionsDialogOpen = true;
    render();
  }

  function actionCancelPdfOptions() {
    pdfOptionsDialogOpen = false;
    render();
  }

  /** Builds and downloads the whole catalog as a printable PDF via the caller-supplied `exportPdf` (see its own doc), using whatever the options dialog last had selected. */
  async function actionConfirmExportPdf() {
    if (!db || !exportPdf || exportPdfBusy) return;
    pdfOptionsDialogOpen = false;
    exportPdfBusy = true;
    render();
    try {
      const bytes = await exportPdf(db, { qrPlacement: pdfQrPlacement, diagramPageMode: pdfDiagramPageMode, qrSize: pdfQrSize, showTitle: pdfShowTitle, content: pdfContent });
      const blob = new Blob([bytes as BlobPart], { type: "application/pdf" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = suggestedPdfFileName();
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      statusMessage = t("pdf.failed", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      exportPdfBusy = false;
      render();
    }
  }

  /** Tooltip for the toolbar's "Share view…" button — explains the one case it's disabled for, or what it does the rest of the time. */
  function shareViewButtonTitle(): string {
    if (isLoopbackHostname(location.hostname)) {
      return t("toolbar.share.tipLocal");
    }
    return t("toolbar.share.tip");
  }

  /**
   * The params a share link needs to reproduce exactly what's on screen —
   * see the OneDrive backlog's QR-viewer item. Shared by syncAddressBar()
   * (writes them into *this* tab's own address bar) and shareViewLink()
   * (turns them into the actual link/QR someone else gets) so the two can
   * never drift apart. Null without a real currentSrcUrl to point at (a
   * local file that hasn't gone through actionShareView's upload yet).
   */
  function currentDeepLinkParams(): URLSearchParams | null {
    if (!currentSrcUrl) return null;
    const params = new URLSearchParams({ src: currentSrcUrl });
    // While a protected catalog is still locked the deep link's own ids are the
    // only ones there are; keep them so a reload before unlocking loses nothing.
    const keepInitial = locked !== null && initialSelectionPending;
    const imageId = keepInitial ? (options.initialImageId ?? null) : activeImageId;
    const linkId = keepInitial ? (options.initialLinkId ?? null) : selectedLinkId;
    if (imageId !== null) params.set("image", String(imageId));
    if (linkId !== null) params.set("link", String(linkId));
    if (keepInitial) {
      setViewGeometryParams(params, options.initialGeometry ?? {});
    } else {
      const view = getView();
      setViewGeometryParams(params, { zoom: view?.zoom, cx: view?.cx, cy: view?.cy, region: view?.region });
    }
    return params;
  }

  /** The full link (and, rendered as a QR, the code) that "Share view…" hands out — this page's own address plus currentDeepLinkParams(). */
  function shareViewLink(): string | null {
    const params = currentDeepLinkParams();
    if (!params) return null;
    const key = shareViewIncludeKey && sessionPassword ? `#key=${encodeURIComponent(sessionPassword)}` : "";
    return `${location.origin}${location.pathname}?${params.toString()}${key}`;
  }

  /**
   * "Share view…" click. A catalog that already has a real currentSrcUrl
   * (opened via "Open remote catalog…", or an initial `?src=`) is already
   * shareable as-is — this just opens the dialog on it, no server involved.
   * A locally-opened file has no such address yet, so this uploads it into
   * a fresh collab-server "mode 2" room first (see collabClient.ts and the
   * OneDrive backlog's QR-viewer item for why that needs no new server-side
   * API at all — createRoom()'s ordinary upload plus a plain `GET` back is
   * everything a static snapshot needs) and then treats the resulting room
   * URL exactly like any other currentSrcUrl from here on — including
   * Refresh, which now simply re-`GET`s the same room rather than re-reading
   * the local file (a deliberate side effect: once a colleague might be
   * looking at this room, "Refresh" refreshing *that* is more useful than
   * silently going back to re-reading disk).
   */
  async function actionShareView() {
    if (!db) return;
    shareViewDialogOpen = true;
    shareViewError = null;
    shareViewCopyFeedback = false;
    shareViewIncludeKey = false;
    render();
    if (!currentSrcUrl) {
      shareViewBusy = true;
      render();
      try {
        const detected = (await detectLocalCollabServer()) ?? (await detectLocalCollabServerViaBridge(COLLAB_AUTO_DETECT_BASE_PORT));
        if (!detected) {
          shareViewError = t("share.noServer");
          shareViewBusy = false;
          render();
          return;
        }
        const room = await createRoom(detected.url, protectedSource ?? exportCatalog(db));
        shareRoomServerUrl = detected.url;
        shareRoomId = room.roomId;
        shareRoomOwnerToken = room.ownerToken;
        currentSrcUrl = `${detected.url}/rooms/${room.roomId}`;
        openedFileHandle = null;
      } catch (err) {
        shareViewError = (err as Error).message;
        shareViewBusy = false;
        render();
        return;
      }
      shareViewBusy = false;
    }
    syncAddressBar();
    render();
  }

  async function actionCopyShareViewLink() {
    const link = shareViewLink();
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      shareViewCopyFeedback = true;
      render();
      setTimeout(() => {
        shareViewCopyFeedback = false;
        render();
      }, 1500);
    } catch {
      // Clipboard permission denied/unavailable — the link is already
      // visible (and click-to-select, see wireEvents) in the dialog's own
      // textarea, nothing else useful to do here.
    }
  }

  function actionCloseShareViewDialog() {
    shareViewDialogOpen = false;
    render();
  }

  /**
   * Ends this instance's own upload-based share (see actionShareView) —
   * only ever offered when shareRoomId is set, i.e. this tab is the one
   * that actually created the room, never for a catalog that already had a
   * real currentSrcUrl of its own. Best-effort: the DELETE either lands or
   * it doesn't, but this tab forgets the room and clears the (now dead)
   * address either way, since holding onto it wouldn't do anyone any good.
   */
  async function actionStopSharing() {
    if (!shareRoomId || !shareRoomServerUrl || !shareRoomOwnerToken) return;
    const serverUrl = shareRoomServerUrl;
    const roomId = shareRoomId;
    const ownerToken = shareRoomOwnerToken;
    shareRoomServerUrl = null;
    shareRoomId = null;
    shareRoomOwnerToken = null;
    currentSrcUrl = null;
    shareViewDialogOpen = false;
    if (updateAddressBar) history.replaceState(null, "", location.pathname);
    render();
    try {
      await deleteRoom(serverUrl, roomId, ownerToken, "");
    } catch {
      // Best-effort — see deleteRoom's own doc; the room disappears on its
      // own once the collab-server process itself stops, if this fails.
    }
  }

  function actionToggleSearch() {
    searchOpen = !searchOpen;
    searchByHost = false;
    if (searchOpen) {
      bookmarksOpen = false;
      searchQuery = "";
      searchField = "all";
    }
    render();
  }

  async function loadBookmarks() {
    const store = bookmarkStore();
    try {
      bookmarkList = store ? await store.list() : [];
      bookmarksError = false;
    } catch {
      bookmarkList = [];
      bookmarksError = true;
    }
  }

  async function actionToggleBookmarks() {
    bookmarksOpen = !bookmarksOpen;
    if (!bookmarksOpen) return render();
    searchOpen = false;
    cartOpen = false;
    bookmarkList = [];
    bookmarkLabelDraft = null;
    bookmarksLoading = true;
    render();
    await loadBookmarks();
    bookmarksLoading = false;
    render();
  }

  async function actionAddBookmark() {
    const store = bookmarkStore();
    const view = getView();
    if (!store || !view || !db) return;
    const typed = (root.getElementById("bookmark-label") as HTMLInputElement | null)?.value.trim();
    const label = typed || (catalogImages(db).find((i) => i.id === view.imageId)?.name ?? "");
    bookmarkLabelDraft = null;
    try {
      await store.add(view, label);
      bookmarksError = false;
    } catch {
      bookmarksError = true;
    }
    await loadBookmarks();
    render();
  }

  async function actionRemoveBookmark(id: string) {
    try {
      await bookmarkStore()?.remove(id);
      bookmarksError = false;
    } catch {
      bookmarksError = true;
    }
    await loadBookmarks();
    render();
  }

  function actionGoToBookmark(id: string) {
    const bookmark = bookmarkList.find((b) => b.id === id);
    if (!bookmark) return;
    bookmarksOpen = false;
    setView(bookmark.view);
  }

  function apiSearch(query: string, opts: { field?: SearchField } = {}): number {
    if (!db || catalogMode === "quiz") return 0;
    searchOpen = true;
    searchByHost = true;
    searchQuery = query;
    searchField = opts.field ?? "all";
    render();
    return searchRows(catalogRows(db), searchQuery, searchField).length;
  }

  function apiClearSearch() {
    if (!searchOpen && !searchQuery) return;
    searchOpen = false;
    searchByHost = false;
    searchQuery = "";
    searchField = "all";
    render();
  }

  /** Showcase's narrow layout (the same 640px container query as style.css). */
  function isStackedShowcase(): boolean {
    return mode === "showcase" && container.clientWidth > 0 && container.clientWidth <= 640;
  }

  function centerSelection(instant = false) {
    if (mode === "showcase") {
      // scrollIntoView would also scroll the host *page* to bring the widget
      // into view — wrong for a demo embedded mid-page (and on load). Only
      // move the stage's own scroller, and only when it actually overflows
      // (i.e. the visitor zoomed in; at the fitted zoom the scroll area still
      // counts the unscaled image, so check zoom rather than scroll sizes alone).
      const scroll = root.getElementById("stage-scroll");
      const el = root.querySelector<HTMLElement>(`.hotspot[data-id="${selectedLinkId}"]`);
      if (scroll && el && zoom > fitZoom + 0.001 && (scroll.scrollWidth > scroll.clientWidth || scroll.scrollHeight > scroll.clientHeight)) {
        scroll.scrollTo({
          left: parseFloat(el.style.left) * zoom - scroll.clientWidth / 2,
          top: parseFloat(el.style.top) * zoom - scroll.clientHeight / 2,
          behavior: instant ? "auto" : "smooth",
        });
      }
      return;
    }
    const hotspotEl = root.querySelector(`.hotspot[data-id="${selectedLinkId}"]`);
    // A fitted image is already whole on screen; scrolling its (unscaled,
    // overflow-hidden) layout box would only shift it off center.
    if (!(wholeFit && zoom <= fitZoom + 0.001)) hotspotEl?.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    const url = hotspotEl?.getAttribute("data-url");
    if (url) (root.querySelector("tbody tr.picked") ?? root.querySelector(`tr[data-url="${cssEscape(url)}"]`))?.scrollIntoView({ block: "nearest" });
  }

  /** Press-and-drag anywhere on the image to pan it (cursor turns into a grabbing hand). */
  function startImagePan(evt: MouseEvent, scrollEl: HTMLElement) {
    evt.preventDefault();
    // Fitted whole (.fitted): nothing is hidden, so there is nothing to pan to —
    // overflow:hidden stops scrollbars, not a scrollLeft set from here.
    if (scrollEl.classList.contains("fitted")) return;
    const startX = evt.clientX;
    const startY = evt.clientY;
    const startScrollLeft = scrollEl.scrollLeft;
    const startScrollTop = scrollEl.scrollTop;
    scrollEl.classList.add("panning");

    function onMove(moveEvt: MouseEvent) {
      scrollEl.scrollLeft = startScrollLeft - (moveEvt.clientX - startX);
      scrollEl.scrollTop = startScrollTop - (moveEvt.clientY - startY);
    }

    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      scrollEl.classList.remove("panning");
    }

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function cssEscape(s: string): string {
    return s.replace(/["\\]/g, "\\$&");
  }

  function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  }

  function render() {
    const images = db ? catalogImages(db) : [];
    imageNamesById = new Map(images.map((i) => [i.id, i.name]));
    const activeImage = images.find((i) => i.id === activeImageId) ?? null;
    const links = db && activeImage ? listLinksForImage(db, activeImage.id) : [];
    // Rows under one marker read as one block (see groupCalloutRows).
    const allRows = db && activeImage ? groupCalloutRows(listRowsForImage(db, activeImage.id)) : [];
    computeQuizState(images, activeImage?.id ?? null, allRows);
    // An image that hides its markers lists only the items found so far — the
    // table would otherwise give away what there is to find.
    unfoundUrls = new Set(
      activeImage?.hideMarkers
        ? links
            .filter((l) => !isNavLink(l) && !isFound(activeImage.id, l.url) && !quizNow?.green.has(l.url) && !quizNow?.red.has(l.url))
            .map((l) => l.url)
        : [],
    );
    const rows = unfoundUrls.size ? allRows.filter((r) => !unfoundUrls.has(r.url)) : allRows;
    // An overview image whose hotspots open other images (navigation links,
    // see navLink.ts) lists those images' items in its table too — the room
    // photo's table shows the room's furniture. Clicking one opens it where it
    // lives (see actionSelectRowByUrl). Not in a quiz: its table is the question.
    const tableRows = db && activeImage && catalogMode !== "quiz" ? [...rows, ...navTargetRows(links, activeImage.id)] : rows;
    // Every hotspot sharing this url is highlighted together (they're the same
    // part), while centering (see actionSelectHotspot) targets the one actually
    // clicked.
    const selectedUrl = links.find((l) => l.id === selectedLinkId)?.url ?? null;
    // Rows sharing the selected marker (see callout.ts) are selected together;
    // with more than one, the picked one is marked (keys and the card follow it).
    const markerUrls = new Set(links.filter((l) => !isNavLink(l)).map((l) => l.url));
    const calloutGroup = selectedUrl ? tableRows.filter((r) => markerUrlFor(r, markerUrls) === selectedUrl) : [];
    const pickedUrl =
      calloutGroup.length > 1
        ? (calloutGroup.find((r) => r.url === pickedRowUrl) ?? calloutGroup.find((r) => r.url === selectedUrl) ?? calloutGroup[0]!).url
        : null;
    const groupUrls = new Set(calloutGroup.map((r) => r.url));
    const instances = selectedUrl
      ? links.filter((l) => l.url === selectedUrl).sort((a, b) => a.id - b.id)
      : [];
    const instanceIndex = instances.findIndex((l) => l.id === selectedLinkId);

    // Preserve the current pan position across a re-render of the *same*
    // image (rebuilding the container's innerHTML recreates #stage-scroll
    // from scratch, which would otherwise silently snap back to
    // scrollLeft/Top = 0).
    const imageChanged = activeImageId !== lastRenderedImageId;
    const prevStageScroll = root.getElementById("stage-scroll");
    const savedScroll =
      prevStageScroll && activeImageId === lastRenderedImageId
        ? { left: prevStageScroll.scrollLeft, top: prevStageScroll.scrollTop }
        : null;
    lastRenderedImageId = activeImageId;

    // Same rebuild-loses-scroll problem as #stage-scroll above, but for the
    // table panel's *horizontal* scroll (its default column widths overflow
    // its own width — see .table-panel's overflow-x in style.css). Preserved
    // across every unrelated re-render once the one-time Buy-reveal below
    // has run, so scrolling right to click Buy doesn't get silently undone
    // by the next hotspot click.
    const prevTablePanel = root.querySelector<HTMLElement>(".table-panel");
    const savedTableScrollLeft = prevTablePanel ? prevTablePanel.scrollLeft : null;
    // ...and both side panels' vertical scroll: without this, picking a
    // picture far down a long list snapped the list back to its top. The
    // table keeps its place only on the same picture (another one has other rows).
    const savedImagesScrollTop = root.querySelector<HTMLElement>(".panel-images")?.scrollTop ?? null;
    const savedTableScrollTop = prevTablePanel && !imageChanged ? prevTablePanel.scrollTop : null;

    // Styling hooks live on `container` itself (a class, not a hardcoded id —
    // it might be the standalone app's own #app div, or a plain div created
    // inside a shadow root by the embed) so nothing here assumes who created it.
    const showcase = mode === "showcase";
    // A wholesale innerHTML rebuild drops keyboard focus; in showcase mode
    // (keyboard-operable hotspots, a picker, zoom buttons) remember what was
    // focused and put it back afterwards — see the restore below.
    const activeEl = root.activeElement as HTMLElement | null;
    // The side panels too (put back right after the rebuild, below): a click in
    // the picture list or the table focuses the panel, and the arrow keys (see
    // onPanelKey) must keep working after it.
    const focusedPanel = activeEl?.classList.contains("panel-images") ? ".panel-images" : activeEl?.classList.contains("table-panel") ? ".table-panel" : null;
    const focusedEl = showcase || activeEl?.id === "lang-select" ? activeEl : null;
    const focusKey = focusedEl?.id
      ? `#${focusedEl.id}`
      : focusedEl?.dataset?.id && focusedEl.classList.contains("hotspot")
        ? `.hotspot[data-id="${focusedEl.dataset.id}"]`
        : null;
    container.classList.add("ecm-viewer-app", `mode-${mode}`);
    // options.overviewList === false: an overview image has no details card (see style.css .no-details).
    const noDetails =
      mode === "showcase" && options.overviewList === false && links.some(isNavLink) && showcaseItems(links).length === 0;
    container.classList.toggle("no-details", noDetails);
    overviewLabels = noDetails;
    // Read by the mobile breakpoint's CSS (.ecm-viewer-app[data-mobile-tab=...])
    // to decide which single panel to show — see mobileTab's declaration.
    // Set on `container` itself (not inside innerHTML below) so it survives
    // the wholesale rebuild, same reasoning as applyPanelWidths()'s CSS
    // custom properties.
    container.setAttribute("data-mobile-tab", mobileTab);
    // Styling hook for catalog_mode-specific CSS (the quiz's phone layout).
    container.setAttribute("data-catalog-mode", catalogMode);
    container.innerHTML = `
        ${
          mode === "full"
            ? `<div class="toolbar">
                 ${toolbarShows("title") ? `<h1>${te("toolbar.title")}</h1>` : ""}
                 ${
                   toolbarShows("open")
                     ? `<button id="btn-open">${te("toolbar.open")}</button>
                 <input type="file" id="file-open" accept=".${CATALOG_FILE_EXTENSION},.sch" style="display:none" />`
                     : ""
                 }
                 ${toolbarShows("openRemote") ? `<button id="btn-open-remote" title="${te("toolbar.openRemote.tip")}">${te("toolbar.openRemote")}</button>` : ""}
                 ${toolbarShows("refresh") ? `<button id="btn-refresh" ${currentSrcUrl || openedFileHandle ? "" : "disabled"} title="${te("toolbar.refresh.tip")}">${refreshing ? te("toolbar.refreshing") : te("toolbar.refresh")}</button>` : ""}
                 ${catalogMode === "quiz" ? "" : `<button id="btn-search" ${db ? "" : "disabled"} title="${te("toolbar.search.tip")}">${te("toolbar.search")}</button>`}
                 ${bookmarkStore() && catalogMode !== "quiz" ? `<button id="btn-bookmarks" ${db && !locked ? "" : "disabled"} title="${te("toolbar.bookmarks.tip")}" aria-label="${te("toolbar.bookmarks")}">🔖</button>` : ""}
                 ${toolbarActions.map((a) => `<button type="button" class="toolbar-action" data-action-id="${escapeHtml(a.id)}" ${db && !locked ? "" : "disabled"}>${a.icon ? `<span class="toolbar-action-icon" aria-hidden="true">${escapeHtml(a.icon)}</span> ` : ""}${escapeHtml(a.label)}</button>`).join("")}
                 ${updateAddressBar && outgoingExtras ? `<button id="btn-share-view" ${db && !isLoopbackHostname(location.hostname) ? "" : "disabled"} title="${escapeHtml(locked ? t("lock.exportTip") : shareViewButtonTitle())}">${te("toolbar.share")}</button>` : ""}
                 ${exportPdf && catalogMode !== "quiz" ? `<button id="btn-export-pdf" ${db && !exportPdfBusy ? "" : "disabled"} title="${locked ? te("lock.exportTip") : te("toolbar.exportPdf.tip")}">${exportPdfBusy ? te("toolbar.exportPdf.busy") : te("toolbar.exportPdf")}</button>` : ""}
                 ${catalogMode === "quiz" ? renderQuizBar() : ""}
                 ${cartMode === "accumulate" && catalogMode !== "quiz" ? `<button id="btn-cart" ${cartItems.size === 0 ? "disabled" : ""} title="${te("cart.tip")}">${cartIcon()} ${cartLabel()} (${cartItems.size})</button>` : ""}
                 <span class="spacer"></span>
                 ${
                   options.onLocaleChange && toolbarShows("language")
                     ? `<select id="lang-select" title="${te("toolbar.language.tip")}" aria-label="${te("toolbar.language.tip")}">${VIEWER_LOCALES.map(
                         (l) => `<option value="${l}" ${l === locale ? "selected" : ""}>${escapeHtml(VIEWER_LOCALE_NAMES[l] ?? l)}</option>`,
                       ).join("")}</select>`
                     : ""
                 }
                 ${toolbarShows("theme") ? `<button id="btn-theme" title="${te("toolbar.theme.tip")}">${currentTheme(themeTarget) === "dark" ? te("theme.light") : te("theme.dark")}</button>` : ""}
                 <span class="hint">${escapeHtml(statusMessage)}</span>
                 ${searchOpen ? renderSearchPanel() : ""}
                 ${cartOpen ? renderCartPanel() : ""}
                 ${bookmarksOpen && bookmarkStore() ? renderBookmarksPanel() : ""}
               </div>`
            : ""
        }

        ${
          locked
            ? renderLockScreen(locked)
            : `        ${
          showcase
            ? ""
            : `<div class="mobile-tabs">
          <button type="button" class="mobile-tab-btn ${mobileTab === "images" ? "active" : ""}" data-tab="images">${te("tab.images")}</button>
          <button type="button" class="mobile-tab-btn ${mobileTab === "stage" ? "active" : ""}" data-tab="stage">${te("tab.diagram")}</button>
          <button type="button" class="mobile-tab-btn ${mobileTab === "table" ? "active" : ""}" data-tab="table">${te("tab.table")}</button>
        </div>

        <div class="panel-images" tabindex="0" aria-label="${te("images.keysAria")}">
          ${
            images.length === 0
              ? mode === "lite" || !outgoingExtras
                ? `<p class="hint">${escapeHtml(statusMessage || t("images.loading"))}</p>`
                : `<p class="hint">${t("images.empty", {
                    ext: CATALOG_FILE_EXTENSION,
                    open: te("toolbar.open"),
                    remote: te("toolbar.openRemote"),
                    demos: DEMO_CATALOGS.map(
                      (d, i) => `<a href="#" class="open-demo-link" data-demo="${i}">${te(d.labelKey)}</a>`,
                    ).join(t("list.separator")),
                  })}</p>`
              : renderImageList(images)
          }
        </div>

        <div class="panel-divider" id="divider-images" title="${te("divider.tip")}"></div>`
        }

        <div class="stage">
          ${
            showcase
              ? // A real bar above the image (not overlays on it), so nothing covers the
                // diagram — and first in DOM order, so Tab reaches picker/zoom before the markers.
                `<div class="showcase-bar">${renderShowcaseImagePicker(images)}${activeImage ? renderZoomControls() : ""}${renderShowcaseCheckout()}</div>`
              : ""
          }
          <div class="stage-scroll${
            // Showcase, at the fitted zoom: the whole image is already visible, so
            // there is nothing to pan — and a scrollable box here would (a) show
            // blank scroll room past the scaled image and (b) swallow the page's
            // wheel/touch scrolling while the pointer is over the demo.
            ((showcase || wholeFit) && zoom <= fitZoom + 0.001 ? " fitted" : catalogMode === "quiz" && !showcase && !userZoomed ? " quiz-fit" : "") + (regionMode ? " region-mode" : "")
          }" id="stage-scroll">
            ${
              activeImage
                ? `${catalogMode === "quiz" && !showcase ? `<div class="quiz-fit-box" style="width:${Math.round(activeImage.width * zoom)}px;height:${Math.round(activeImage.height * zoom)}px">` : ""}<div class="stage-inner" style="${
                    showcase || wholeFit
                      ? // Centered when smaller than the stage; markers are counter-scaled
                        // (capped) so they stay legible while the whole image is shrunk to fit.
                        `transform: translate(${Math.max(0, (stageBox.w - activeImage.width * zoom) / 2)}px, ${Math.max(0, (stageBox.h - activeImage.height * zoom) / 2)}px) scale(${zoom}); --marker-scale: ${Math.max(1, Math.min(1 / zoom, 1.8))}`
                      : catalogMode === "quiz"
                        ? // Markers stay tappable when the card is shrunk to the stage's width.
                          `transform: scale(${zoom}); --marker-scale: ${Math.max(1, Math.min(1 / zoom, 1.8))}`
                        : `transform: scale(${zoom})`
                  }">
                     <img id="stage-img" src="${db ? imageSrcs.get(db, activeImage.id) : ""}" width="${activeImage.width}" height="${activeImage.height}" />
                     <div class="region-layer" id="region-layer">${
                       viewRegion
                         ? `<div class="region-box" style="left:${viewRegion.x * 100}%;top:${viewRegion.y * 100}%;width:${viewRegion.w * 100}%;height:${viewRegion.h * 100}%;border-width:${(2 / zoom).toFixed(3)}px"></div>`
                         : ""
                     }</div>
                     ${(() => {
                       // Showcase: an image with a single item (a close-up) — its marker is
                       // already selected and the card already shows it, so it becomes a plain
                       // label (.static: grey, not clickable, not a tab stop). Tab then lands on
                       // the first marker that does something (the ⌂), not on the dead one.
                       const items = showcase ? showcaseItems(links) : [];
                       const staticUrl = items.length === 1 ? items[0]!.url : null;
                       const live = links.filter((l) => l.url !== staticUrl);
                       const tabStopId = live.some((l) => l.id === selectedLinkId) ? selectedLinkId : (live[0]?.id ?? null);
                       return links.map((l) => hotspotHtml(l, selectedUrl, selectedLinkId, l.id === tabStopId, l.url === staticUrl)).join("");
                     })()}
                   </div>${catalogMode === "quiz" && !showcase ? `</div>${renderQuizFeedback(rows)}` : ""}`
                : `<p class="hint" style="padding:2rem">${te("stage.noImage")}</p>`
            }
          </div>
          ${!showcase && activeImage ? renderZoomControls() : ""}
          ${regionMode && activeImage ? `<div class="region-hint">${te("area.hint")}</div>` : ""}
          ${!showcase && instances.length > 1 ? renderInstanceNav(instanceIndex, instances.length) : ""}
        </div>

        ${
          showcase
            ? noDetails
              ? ""
              : `<div class="showcase-divider" id="divider-showcase" title="${te("divider.tip")}"></div>
               ${renderShowcaseDetails(calloutGroup.find((r) => r.url === (pickedUrl ?? selectedUrl)) ?? rows.find((r) => r.url === selectedUrl) ?? null, links, calloutGroup)}`
            : `<div class="panel-divider" id="divider-table" title="${te("divider.tip")}"></div>

        <div class="table-panel" tabindex="0" aria-label="${te("table.keysAria")}">
          ${
            activeImage
              ? `<table data-col-key="rows" style="width:${colTableTotalWidth()}px">
                   <colgroup>${colWidths.slice(0, quizColumnCount()).map((w) => `<col style="width:${w}px">`).join("")}</colgroup>
                   <thead><tr>
                     <th>${te("column.name")}<span class="col-resize-handle" data-col="0"></span></th>
                     <th>${skuLabel()}<span class="col-resize-handle" data-col="1"></span></th>
                     <th>${te("column.description")}<span class="col-resize-handle" data-col="2"></span></th>
                     ${catalogMode === "quiz" ? "" : `<th>${te("column.extra")}<span class="col-resize-handle" data-col="3"></span></th>
                     <th><span class="col-resize-handle" data-col="4"></span></th>`}
                   </tr></thead>
                   <tbody>${tableRows.map((r) => rowHtml(r, groupUrls.has(r.url) || r.url === selectedUrl, r.url === pickedUrl)).join("")}</tbody>
                 </table>`
              : ""
          }
        </div>`
        }`
        }

        ${
          mode === "full" && remoteDialogOpen
            ? `<div class="open-overlay" id="open-overlay">
                 <div class="open-box">
                   <h2>${te("remote.title")}</h2>
                   <div class="field">
                     <label for="open-url-input">${te("remote.urlLabel", { ext: CATALOG_FILE_EXTENSION })}</label>
                     <input type="text" id="open-url-input" value="${escapeHtml(remoteUrlValue)}" placeholder="${te("remote.placeholder", { ext: CATALOG_FILE_EXTENSION })}" ${remoteLoading ? "disabled" : ""} />
                   </div>
                   ${
                     remoteError
                       ? `<p class="error">${escapeHtml(remoteError)}</p>`
                       : `<p class="hint">${te("remote.cors")}</p>`
                   }
                   <div class="open-actions">
                     <button id="open-url-cancel" ${remoteLoading ? "disabled" : ""}>${te("action.cancel")}</button>
                     <button id="open-url-submit" ${remoteLoading || !remoteUrlValue.trim() ? "disabled" : ""}>${remoteLoading ? te("remote.opening") : te("remote.open")}</button>
                   </div>
                 </div>
               </div>`
            : ""
        }

        ${mode === "full" && updateAddressBar ? renderShareViewDialog() : ""}
        ${renderPdfOptionsDialog()}
        ${renderVariantDialog()}
        ${renderAgentConfirmDialog()}
        ${renderWhereToBuyDialog()}
    `;

    // Right after the rebuild, before any second pass below reads them again.
    if (focusedPanel) root.querySelector<HTMLElement>(focusedPanel)?.focus({ preventScroll: true });
    const imagesPanel = root.querySelector<HTMLElement>(".panel-images");
    if (imagesPanel && savedImagesScrollTop !== null) imagesPanel.scrollTop = savedImagesScrollTop;
    const tablePanelNow = root.querySelector<HTMLElement>(".table-panel");
    if (tablePanelNow && savedTableScrollTop !== null) tablePanelNow.scrollTop = savedTableScrollTop;
    // Another picture (arrow keys, a navigation hotspot, a search result): keep its line in sight.
    if (imagesPanel && imageChanged) revealInPanel(imagesPanel, imagesPanel.querySelector<HTMLElement>("li[aria-current]"));
    if (tablePanelNow && revealSelectedRow) revealInPanel(tablePanelNow, tablePanelNow.querySelector<HTMLElement>("tbody tr.picked") ?? tablePanelNow.querySelector<HTMLElement>("tbody tr.selected"));
    revealSelectedRow = false;

    // catalog_mode "quiz": the question card is shrunk to the stage's width
    // (never enlarged) until the visitor zooms on purpose, so it fits a phone
    // without sideways panning. The stage has no width while its tab is hidden
    // (stacked layout) — the render that shows the tab measures it instead.
    if (catalogMode === "quiz" && !showcase && !userZoomed && activeImage) {
      const scroll = root.getElementById("stage-scroll");
      if (scroll && scroll.clientWidth > 0) {
        const fit = Math.min(1, (scroll.clientWidth - 16) / activeImage.width);
        if (Math.abs(fit - zoom) > 0.005) {
          zoom = fit;
          render(); // second pass at the fitted zoom
          return;
        }
      }
    }

    if (showcase && fitShowcaseDetailsToList()) {
      if (!userZoomed) fitPending = true;
      render(); // the stage got narrower — fit the image to it
      return;
    }

    if ((showcase || wholeFit) && fitPending) {
      const fit = measureFitZoom();
      if (fit !== null) {
        fitPending = false;
        fitZoom = fit;
        const compact = showcase && !forceWhole && options.compactZoom && isStackedShowcase() && options.compactZoom > fit;
        zoom = compact ? Math.min(4, options.compactZoom as number) : fit;
        render(); // second pass with the chosen zoom; restores focus and wires events itself
        if (compact) centerSelection(true);
        if (!showcase) root.getElementById("stage-scroll")?.scrollTo(0, 0); // a scroll kept from 100% would offset the centered image
        return;
      }
    }

    // A view that was set while the stage had no size (hidden tab, not laid out yet).
    if (pendingGeometry && applyPendingGeometry()) return;

    if (showcase) applyShowcaseDetailsMinHeight();

    if (focusKey) {
      root.querySelector<HTMLElement>(focusKey)?.focus({ preventScroll: true });
    }

    if (savedScroll) {
      const stageScroll = root.getElementById("stage-scroll");
      if (stageScroll) {
        stageScroll.scrollLeft = savedScroll.left;
        stageScroll.scrollTop = savedScroll.top;
      }
    }

    const tablePanel = root.querySelector<HTMLElement>(".table-panel");
    if (tablePanel) {
      if (!tableAutoScrolledForBuy) {
        // First time this catalog's table actually renders: if any row
        // anywhere has a buy_url, scroll all the way right so the Buy
        // column (always the table's last column) is visible immediately,
        // without the visitor needing to notice/discover the panel's own
        // horizontal scrollbar.
        if (activeImage && db && catalogHasAnyBuyTarget(catalogRows(db))) {
          tablePanel.scrollLeft = tablePanel.scrollWidth;
        }
        if (activeImage) tableAutoScrolledForBuy = true;
      } else if (savedTableScrollLeft !== null) {
        tablePanel.scrollLeft = savedTableScrollLeft;
      }
    }

    wireEvents();
    scheduleViewEvent();
  }

  /**
   * Scrolls `panel` just enough to show `el` (no-op when it already shows).
   * Not scrollIntoView: that would also scroll the host page to the widget.
   */
  function revealInPanel(panel: HTMLElement, el: HTMLElement | null) {
    if (!el) return;
    const p = panel.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (p.height === 0) return; // hidden tab (stacked layout)
    const pad = 8;
    if (r.top < p.top + pad) panel.scrollTop -= p.top + pad - r.top;
    else if (r.bottom > p.bottom - pad) panel.scrollTop += r.bottom - (p.bottom - pad);
  }

  /**
   * ↑/↓ (and Home/End) in the focused picture list switch pictures; in the
   * focused table they move the selection between the rows drawn on this
   * picture — the same rows a click selects. Rows without a marker here
   * (listed only, or on another picture) are stepped over, as a click on them
   * selects nothing either. Not in a quiz: there a row pick is an answer.
   */
  function onPanelKey(evt: KeyboardEvent, panel: "images" | "table") {
    if (evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey) return;
    const step = evt.key === "ArrowDown" ? 1 : evt.key === "ArrowUp" ? -1 : evt.key === "Home" ? -Infinity : evt.key === "End" ? Infinity : 0;
    if (!step || !db || activeImageId === null) return;
    if (panel === "images") {
      const ids = Array.from(root.querySelectorAll<HTMLElement>(".panel-images li[data-id]"), (li) => Number(li.dataset.id));
      const next = ids[stepIndex(ids.indexOf(activeImageId), step, ids.length)];
      evt.preventDefault();
      if (next !== undefined && next !== activeImageId) actionSelectImage(next);
      return;
    }
    if (catalogMode === "quiz") return;
    const imageId = activeImageId;
    // Every row that has a marker here, its own or one it shares (callout.ts).
    const urls = Array.from(root.querySelectorAll<HTMLElement>(".table-panel tr[data-url]"), (tr) => tr.dataset.url!).filter(
      (u) => markerLinkFor(imageId, u) !== undefined,
    );
    if (urls.length === 0) return;
    evt.preventDefault();
    const current =
      root.querySelector<HTMLElement>(".table-panel tbody tr.picked")?.dataset.url ??
      listLinksForImage(db, imageId).find((l) => l.id === selectedLinkId)?.url;
    const at = current === undefined ? -1 : urls.indexOf(current);
    // Nothing selected yet: ↓/Home start at the top, ↑/End at the bottom.
    const next = at !== -1 ? urls[stepIndex(at, step, urls.length)] : step === -1 || step === Infinity ? urls[urls.length - 1] : urls[0];
    if (next === undefined || next === current) return;
    revealSelectedRow = true;
    container.classList.add("keys-nav"); // hides the hover balloons — see onKeysNavPointer
    actionSelectHotspot(markerLinkFor(imageId, next)!.id, "table", next);
  }

  /** `at` moved by `step` (±1, or ±Infinity for the ends), kept within 0..length-1. */
  function stepIndex(at: number, step: number, length: number): number {
    if (step === -Infinity) return 0;
    if (step === Infinity) return length - 1;
    return Math.min(length - 1, Math.max(0, at + step));
  }

  /** Two-level list: ungrouped images first, then one heading per folder (see images.ts). */
  function renderImageList(images: CatalogImageInfo[]): string {
    return groupImagesByFolder(images)
      .map((group) => {
        const items = group.images
          .map(
            (img) =>
              `<li data-id="${img.id}" class="${img.id === activeImageId ? "active" : ""}"${img.id === activeImageId ? ` aria-current="true"` : ""}>${imageNameWithBadge(img.name, quizBadge(img.id))}</li>`,
          )
          .join("");
        if (group.folder === "") return `<ul class="image-list">${items}</ul>`;
        return `<div class="image-folder"><div class="image-folder-name">${escapeHtml(group.folder)}</div><ul class="image-list">${items}</ul></div>`;
      })
      .join("");
  }

  /** "diagram_weight_kg" style keys -> a label and a display value ("Weight", "3.4 kg"). */
  function formatExtraEntry(key: string, value: unknown): { label: string; text: string } {
    let base = key;
    let unit = "";
    const m = /^(.*)_(kg|g|lb|cm|mm|m|usd|eur|gbp)$/i.exec(key);
    if (m) {
      base = m[1]!;
      unit = m[2]!.toLowerCase();
    }
    const spaced = base.replace(/_/g, " ").trim();
    const label = spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key;
    let text: string;
    if (typeof value === "boolean") text = value ? t("value.yes") : t("value.no");
    else if (unit === "usd") text = `$${value}`;
    else if (unit === "eur") text = `€${value}`;
    else if (unit === "gbp") text = `£${value}`;
    else if (unit) text = `${value} ${unit}`;
    else text = String(value);
    return { label, text };
  }

  /** Showcase mode: a picker for switching diagrams when the catalog has several — one <optgroup> per folder, same grouping as the image list. */
  function renderShowcaseImagePicker(images: CatalogImageInfo[]): string {
    if (images.length < 2) return "";
    const option = (img: CatalogImageInfo) => `<option value="${img.id}" ${img.id === activeImageId ? "selected" : ""}>${escapeHtml(img.name)}</option>`;
    return `<select id="showcase-image" aria-label="${te("picker.image")}">
      ${groupImagesByFolder(images)
        .map((group) => {
          const options = group.images.map(option).join("");
          return group.folder === "" ? options : `<optgroup label="${escapeHtml(group.folder)}">${options}</optgroup>`;
        })
        .join("")}
    </select>`;
  }

  /** First marker of each distinct item on an image, in drawing (id) order. */
  function showcaseItems<T extends { id: number; url: string }>(imageLinks: T[]): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const l of [...imageLinks].sort((a, b) => a.id - b.id)) {
      if (seen.has(l.url) || isNavLink(l)) continue;
      seen.add(l.url);
      out.push(l);
    }
    return out;
  }

  /**
   * Showcase mode's replacement for the table: one card for the selected
   * item. Readable labels/values instead of raw extra keys; the description
   * is skipped when it just repeats the name (common in imported catalogs).
   * The Buy control is always a plain link — there is no toolbar cart here,
   * so an "add to cart" toggle would lead nowhere.
   */
  function renderShowcaseDetails(row: CatalogRow | null, imageLinks: { id: number; url: string }[], calloutGroup: CatalogRow[] = []): string {
    if (!row) {
      const onlyNav = imageLinks.some(isNavLink) && showcaseItems(imageLinks).length === 0;
      // An overview image (only navigation markers — the room photo): list the
      // items those markers lead to, each one opening where it lives, the
      // showcase counterpart of the full viewer's table (see navTargetRows).
      // Not in a quiz: the list would give the answers away.
      const listed = onlyNav && activeImageId !== null && catalogMode !== "quiz" ? navTargetRows(imageLinks, activeImageId) : [];
      return `<section class="showcase-details" role="region" aria-label="${te("showcase.region")}" aria-live="polite">
        ${renderShowcaseVerdict()}
        <p class="hint">${listed.length ? te("showcase.navListHint") : onlyNav ? te("showcase.navHint") : hidesMarkers(activeImageId) ? te("showcase.findHint") : te("showcase.hint")}</p>
        ${
          listed.length
            ? `<ul class="showcase-list">${listed
                .map(
                  (r) =>
                    `<li><button type="button" class="showcase-list-item" data-image-id="${r.imageId}" data-url="${escapeHtml(r.url)}"><span>${escapeHtml(r.name || r.url)}</span></button></li>`,
                )
                .join("")}</ul>`
            : ""
        }
      </section>`;
    }
    const buyUrl = typeof row.extra.buy_url === "string" && row.extra.buy_url ? row.extra.buy_url : null;
    // A quiz question still open keeps the explanation (and its own keys) to itself, as in the table (see rowHtml).
    const quizOpen = quizNow !== null && quizNow.isQuestion && quizNow.status === "open";
    const entries = Object.entries(row.extra).filter(
      ([k, v]) =>
        k !== "buy_url" && k !== BUY_VARIANTS_KEY && k !== CALLOUT_KEY && !(quizNow && QUIZ_HIDDEN_EXTRA_KEYS.includes(k)) && v !== "" && v !== null && v !== undefined,
    );
    const showDescription = !quizOpen && row.description && row.description.trim().toLowerCase() !== row.name.trim().toLowerCase();
    // Prev/next over the distinct items on this image (a part drawn several
    // times counts once — all its markers are highlighted together anyway).
    // Markers can be tiny on a phone-sized fit of a dense diagram, so tapping
    // one precisely is not the only way to reach an item. Not on an image
    // that hides its markers: stepping through would list what is to find.
    const items = hidesMarkers(activeImageId) ? [] : showcaseItems(imageLinks);
    const at = items.findIndex((l) => l.url === row.url || l.url === calloutOf(row));
    const nav =
      items.length > 1 && at >= 0
        ? `<div class="showcase-nav"><button type="button" id="btn-showcase-prev" aria-label="${te("showcase.prev")}">‹</button><span>${te("nav.position", { index: at + 1, total: items.length })}</span><button type="button" id="btn-showcase-next" aria-label="${te("showcase.next")}">›</button></div>`
        : "";
    const inCart = cartItems.has(row.url);
    const buyOnly = parseBuyVariants(row.extra).length > 0
      ? variantButton(row, "showcase-buy")
      : !buyUrl
      ? ""
      : showcaseCart && cartMode === "accumulate"
        ? `<button type="button" class="buy-btn showcase-buy ${inCart ? "in-cart" : ""}" data-cart-url="${escapeHtml(row.url)}">${addLabel(inCart)}</button>`
        : `<a class="buy-btn showcase-buy" href="${escapeHtml(buyUrl)}" target="_blank" rel="noopener noreferrer">${directOpenLabel()}</a>`;
    const buyControl = withWhereToBuy(row, buyOnly);
    // Several rows under this marker (one per model, see callout.ts): switch between them here.
    const calloutRows =
      calloutGroup.length > 1
        ? `<div class="showcase-callout"><span>${te("showcase.sameMarker")}</span>${calloutGroup
            .map(
              (g) =>
                `<button type="button" class="showcase-callout-row" data-url="${escapeHtml(g.url)}" aria-pressed="${g.url === row.url}">${escapeHtml(g.sku || g.name || g.url)}</button>`,
            )
            .join("")}</div>`
        : "";
    return `<section class="showcase-details" role="region" aria-label="${te("showcase.region")}" aria-live="polite">
      ${nav}
      ${renderShowcaseVerdict()}
      <h2>${escapeHtml(row.name)}</h2>
      ${row.sku ? `<p class="showcase-sku">${skuLabel()} ${escapeHtml(row.sku)}</p>` : ""}
      ${showDescription ? `<p class="showcase-desc">${escapeHtml(row.description)}</p>` : ""}
      ${calloutRows}
      ${
        entries.length
          ? `<dl class="showcase-extra">${entries
              .map(([k, v]) => {
                const { label, text } = formatExtraEntry(k, v);
                return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(text)}</dd>`;
              })
              .join("")}</dl>`
          : ""
      }
      ${withGarage(row, buyControl)}
    </section>`;
  }

  /** Showcase mode with options.showcaseCart: the cart's checkout (or print, for a list), once the catalog has anything to add. */
  /**
   * Showcase mode's cart button: opens the same review panel as the full
   * viewer's toolbar cart (renderCartPanel), so a visitor can see what they
   * picked and take an item out before checking out, not only by finding its
   * marker again. The panel hangs from the bar, over the picture.
   */
  function renderShowcaseCheckout(): string {
    if (!showcaseCart || cartMode !== "accumulate" || !db || !catalogHasAnyBuyTarget(catalogRows(db))) return "";
    return `<button type="button" id="showcase-cart" class="showcase-checkout" aria-expanded="${cartOpen}" title="${te("cart.tip")}" ${cartItems.size === 0 ? "disabled" : ""}>${cartIcon()} ${cartLabel()} (${cartItems.size})</button>${cartOpen ? renderCartPanel() : ""}`;
  }

  /** Showcase mode's quiz verdict, at the top of the card (the explanation is the card's own description). */
  function renderShowcaseVerdict(): string {
    if (catalogMode !== "quiz" || !quizNow?.isQuestion || quizNow.picked.length === 0) return "";
    const { kind, headline } = quizVerdict(quizNow);
    return `<div class="quiz-feedback in-card ${kind}" role="status"><div class="quiz-feedback-head">${escapeHtml(headline)}</div></div>`;
  }

  function renderZoomControls(): string {
    return `
      <div class="zoom-controls">
        <button id="btn-zoom-out" title="${te("zoom.out")}" aria-label="${te("zoom.out")}">−</button>
        <span class="zoom-pct">${Math.round(zoom * 100)}%</span>
        <button id="btn-zoom-in" title="${te("zoom.in")}" aria-label="${te("zoom.in")}">+</button>
        <button id="btn-zoom-reset" title="${mode === "showcase" ? te("zoom.fit.tip") : te("zoom.reset.tip")}">${mode === "showcase" ? te("zoom.fit") : te("zoom.reset")}</button>
        ${mode !== "showcase" && catalogMode !== "quiz" ? `<button id="btn-zoom-fit" title="${te("zoom.fit.tip")}">${te("zoom.fit")}</button>` : ""}
        ${regionToolAvailable() ? `<button id="btn-region" class="${regionMode ? "active" : ""}" aria-pressed="${regionMode}" title="${te("area.select.tip")}">${te("area.select")}</button>${viewRegion ? `<button id="btn-region-clear" title="${te("area.clear.tip")}" aria-label="${te("area.clear.tip")}">×</button>` : ""}` : ""}
      </div>
    `;
  }

  function renderInstanceNav(index: number, total: number): string {
    return `
      <div class="instance-nav">
        <button id="btn-instance-prev" title="${te("instance.prev")}">‹</button>
        <span>${te("nav.position", { index: index + 1, total })}</span>
        <button id="btn-instance-next" title="${te("instance.next")}">›</button>
      </div>
    `;
  }

  /**
   * Lock screen for a password-protected catalog: the public name and cover
   * (readable without the password), a password field, and the unlock button.
   * Sits in the panels' place rather than in a page-level overlay so an
   * embedded widget never covers the host page.
   */
  function renderLockScreen(l: { info: ProtectedCatalogInfo }): string {
    const cover = l.info.cover && /^image\/(jpeg|png|webp|gif)$/.test(l.info.cover.mime) ? l.info.cover : null;
    return `<div class="lock-screen">
      <form class="lock-card" id="lock-form" autocomplete="off">
        ${cover ? `<img class="lock-cover" src="data:${cover.mime};base64,${bytesToBase64(cover.bytes)}" alt="" />` : ""}
        <h2>${escapeHtml(l.info.name)}</h2>
        <p class="hint">${te("lock.intro")}</p>
        <div class="field">
          <label for="lock-password">${te("lock.passwordLabel")}</label>
          <input type="password" id="lock-password" value="${escapeHtml(lockPassword)}" autocomplete="off" autocapitalize="off" spellcheck="false" ${lockBusy ? "disabled" : ""} />
        </div>
        ${lockError ? `<p class="error" role="alert">${escapeHtml(lockError)}</p>` : ""}
        <div class="open-actions">
          ${catalogBack ? `<button type="button" id="lock-back" class="lock-back" ${lockBusy ? "disabled" : ""}>${te("lock.back", { name: catalogBack.name })}</button>` : ""}
          <button type="submit" id="lock-submit" ${lockBusy || !lockPassword ? "disabled" : ""}>${lockBusy ? te("lock.unlocking") : te("lock.unlock")}</button>
        </div>
      </form>
    </div>`;
  }

  /** "Share view…" popup — link+QR once ready, a busy/error state while getting there. See actionShareView's own doc for the two paths into it. */
  function renderShareViewDialog(): string {
    if (!shareViewDialogOpen) return "";
    const link = shareViewLink();
    return `
      <div class="open-overlay share-view-overlay">
        <div class="open-box share-view-box">
          <h2>${te("share.title")}</h2>
          ${
            shareViewBusy
              ? `<p class="hint">${te("share.busy")}</p>`
              : shareViewError
                ? `<p class="error">${escapeHtml(shareViewError)}</p>
                   <div class="open-actions">
                     <button type="button" id="share-view-retry">${te("share.retry")}</button>
                     <button type="button" id="share-view-close">${te("action.close")}</button>
                   </div>`
                : link
                  ? `<p>${te("share.explain")}</p>
                     ${
                       shareRoomId
                         ? `<p class="hint">${te("share.explainRoom")}</p>`
                         : ""
                     }
                     ${
                       protectedSource
                         ? `<p class="hint">${te("share.explainProtected")}</p>
                            <label class="radio-option">
                              <input type="checkbox" id="share-view-include-key" ${shareViewIncludeKey ? "checked" : ""} />
                              ${te("share.includeKey")}
                            </label>
                            ${shareViewIncludeKey ? `<p class="hint error">${te("share.includeKeyWarning")}</p>` : ""}`
                         : ""
                     }
                     <div class="share-view-qr">${renderQrCodeSvg(link)}</div>
                     <div class="field">
                       <label for="share-view-link-input">${te("share.linkLabel")}</label>
                       <textarea id="share-view-link-input" readonly rows="4">${escapeHtml(link)}</textarea>
                     </div>
                     <div class="open-actions">
                       <span class="hint share-view-copy-feedback">${shareViewCopyFeedback ? te("share.copied") : ""}</span>
                       <button type="button" id="share-view-copy">${te("share.copy")}</button>
                       ${shareRoomId ? `<button type="button" id="share-view-stop">${te("share.stop")}</button>` : ""}
                       <button type="button" id="share-view-close">${te("action.close")}</button>
                     </div>`
                  : ""
          }
        </div>
      </div>
    `;
  }

  /** The visitor's say on an agent's request to open an item's link — see agentConfirm. Shown in every mode. */
  function renderAgentConfirmDialog(): string {
    if (!agentConfirm) return "";
    const host = safeWebUrl(agentConfirm.url) ? new URL(agentConfirm.url).hostname.replace(/^www\./, "") : agentConfirm.url;
    return `
      <div class="open-overlay" id="agent-confirm-overlay">
        <div class="open-box" role="alertdialog" aria-labelledby="agent-confirm-title">
          <h2 id="agent-confirm-title">${te("agent.confirm.title")}</h2>
          <p>${te("agent.confirm.body", { name: agentConfirm.name, host })}</p>
          <div class="open-actions">
            <button type="button" id="agent-confirm-cancel">${te("action.cancel")}</button>
            <button type="button" id="agent-confirm-open">${te("agent.confirm.open")}</button>
          </div>
        </div>
      </div>
    `;
  }

  /** "Export PDF…" options — see pdfOptionsDialogOpen's own doc; asked every time so a per-export choice (e.g. "real-size" for one especially dense diagram) doesn't linger unnoticed into the next, ordinary export. The QR placement question is grayed out entirely when the open catalog has no buy_url anywhere — there's nothing for any of the three choices to affect. */
  function renderPdfOptionsDialog(): string {
    if (!pdfOptionsDialogOpen || !db) return "";
    const hasBuyUrl = catalogHasAnyBuyUrl(catalogRows(db));
    // With pictures or tables left out the codes go where the other one is (see PdfContent).
    const qrPlacementShown: QrPlacement = pdfContent === "images" ? "image" : pdfContent === "table" ? "table" : pdfQrPlacement;
    return `
      <div class="open-overlay">
        <div class="open-box pdf-options-box">
          <h2>${te("pdf.title")}</h2>
          ${hasBuyUrl ? "" : `<p class="notice">${te("pdf.qr.hintNoStore")}</p>`}
          <div class="field">
            <label>${te("pdf.content.legend")}</label>
            <label class="radio-option">
              <input type="radio" name="pdf-content" value="both" ${pdfContent === "both" ? "checked" : ""} />
              ${te("pdf.content.both")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-content" value="images" ${pdfContent === "images" ? "checked" : ""} />
              ${te("pdf.content.images")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-content" value="table" ${pdfContent === "table" ? "checked" : ""} />
              ${te("pdf.content.table")}
            </label>
          </div>
          <div class="field">
            <label>${te("pdf.qr.legend")}</label>
            <label class="radio-option">
              <input type="radio" name="pdf-qr-placement" value="table" ${qrPlacementShown === "table" ? "checked" : ""} ${hasBuyUrl && pdfContent === "both" ? "" : "disabled"} />
              ${te("pdf.qr.table")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-qr-placement" value="image" ${qrPlacementShown === "image" ? "checked" : ""} ${hasBuyUrl && pdfContent === "both" ? "" : "disabled"} />
              ${te("pdf.qr.image")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-qr-placement" value="both" ${qrPlacementShown === "both" ? "checked" : ""} ${hasBuyUrl && pdfContent === "both" ? "" : "disabled"} />
              ${te("pdf.qr.both")}
            </label>
            ${hasBuyUrl ? `<p class="hint">${te("pdf.qr.hint")}</p>` : ""}
          </div>
          <div class="field">
            <label>${te("pdf.qrSize.legend")}</label>
            <label class="radio-option">
              <input type="radio" name="pdf-qr-size" value="small" ${pdfQrSize === "small" ? "checked" : ""} ${hasBuyUrl ? "" : "disabled"} />
              ${te("pdf.qrSize.small")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-qr-size" value="large" ${pdfQrSize === "large" ? "checked" : ""} ${hasBuyUrl ? "" : "disabled"} />
              ${te("pdf.qrSize.large")}
            </label>
          </div>
          <div class="field">
            <label>${te("pdf.size.legend")}</label>
            <label class="radio-option">
              <input type="radio" name="pdf-diagram-page-mode" value="fit" ${pdfDiagramPageMode === "fit" ? "checked" : ""} ${pdfContent === "table" ? "disabled" : ""} />
              ${te("pdf.size.fit")}
            </label>
            <label class="radio-option">
              <input type="radio" name="pdf-diagram-page-mode" value="real-size" ${pdfDiagramPageMode === "real-size" ? "checked" : ""} ${pdfContent === "table" ? "disabled" : ""} />
              ${te("pdf.size.real")}
            </label>
            <p class="hint">${te("pdf.size.hintGrid")}</p>
          </div>
          <div class="field">
            <label class="radio-option">
              <input type="checkbox" id="pdf-show-title" ${pdfShowTitle ? "checked" : ""} />
              ${te("pdf.showTitle.label")}
            </label>
            <p class="hint">${te("pdf.showTitle.hint")}</p>
          </div>
          <div class="open-actions">
            <button type="button" id="pdf-options-cancel">${te("action.cancel")}</button>
            <button type="button" id="pdf-options-submit">${te("pdf.submit")}</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderSearchPanel(): string {
    if (!db) return "";
    const extraKeys = collectExtraKeys(catalogRows(db));
    return `
      <div class="search-panel" id="search-panel">
        <div class="search-controls">
          <input type="text" id="search-input" value="${escapeHtml(searchQuery)}" placeholder="${te("search.placeholder")}" />
          <select id="search-field">
            <option value="all" ${searchField === "all" ? "selected" : ""}>${te("search.allFields")}</option>
            <option value="name" ${searchField === "name" ? "selected" : ""}>${te("column.name")}</option>
            <option value="sku" ${searchField === "sku" ? "selected" : ""}>${skuLabel()}</option>
            <option value="description" ${searchField === "description" ? "selected" : ""}>${te("column.description")}</option>
            ${extraKeys
              .map(
                (k) =>
                  `<option value="extra:${escapeHtml(k)}" ${searchField === `extra:${k}` ? "selected" : ""}>${te("search.extraField", { key: k })}</option>`,
              )
              .join("")}
          </select>
        </div>
        <div class="search-results" id="search-results">${renderSearchResultsList()}</div>
      </div>
    `;
  }

  function renderSearchResultsList(): string {
    if (!db) return "";
    if (!searchQuery.trim()) return `<p class="hint">${te("search.hint")}</p>`;
    const results = searchRows(catalogRows(db), searchQuery, searchField).slice(0, 30);
    if (results.length === 0) return `<p class="hint">${te("search.none")}</p>`;
    const imageNameById = new Map(catalogImages(db).map((i) => [i.id, i.name]));
    return `<ul>${results
      .map(
        (r) =>
          `<li data-image-id="${r.imageId}" data-url="${escapeHtml(r.url)}">
             <strong>${escapeHtml(r.name || r.url)}</strong>${r.sku ? `<span class="cart-item-code"> · ${escapeHtml(r.sku)}</span>` : ""}<br>
             <span class="hint">${escapeHtml(imageNameById.get(r.imageId) ?? "")}${r.description ? ` — ${escapeHtml(r.description)}` : ""}</span>
           </li>`,
      )
      .join("")}</ul>`;
  }

  /** Re-renders just the results list (not the whole app) so the search input never loses focus mid-type. */
  function refreshSearchResults() {
    const el = root.getElementById("search-results");
    if (!el) return;
    el.innerHTML = renderSearchResultsList();
    wireSearchResultClicks();
  }

  function wireSearchResultClicks() {
    root.querySelectorAll<HTMLLIElement>("#search-results li[data-url]").forEach((li) => {
      li.addEventListener("click", () => actionGoToSearchResult(Number(li.dataset.imageId), li.dataset.url!));
    });
  }

  /**
   * The toolbar cart button's dropdown (same non-blocking-panel UI language
   * as renderSearchPanel) — lists every row currently in the cart with its
   * own "✕" remove button, plus "Clear cart"/"Checkout" at the bottom. Lets
   * someone see exactly what a (now persisted, see cartStorageKey) cart
   * holds and fix it before committing to a real checkout, rather than
   * having to re-find each hotspot/row to toggle it off one at a time.
   */
  function renderCartPanel(): string {
    if (!db) return "";
    const rows = expandVariantRows(catalogRows(db)).filter((r) => cartItems.has(r.url));
    const imageNameById = new Map(catalogImages(db).map((i) => [i.id, i.name]));
    return `
      <div class="cart-panel" id="cart-panel">
        <div class="cart-items">
          ${
            rows.length === 0
              ? `<p class="hint">${te("cart.empty")}</p>`
              : `<ul>${rows
                  .map((r) => {
                    const buyUrl = typeof r.extra.buy_url === "string" ? r.extra.buy_url : "";
                    return `
                <li data-url="${escapeHtml(r.url)}">
                  <span class="cart-item-info">
                    <strong>${escapeHtml(r.name || r.url)}</strong>${r.sku ? ` · ${escapeHtml(r.sku)}` : ""}<br>
                    <span class="hint">${escapeHtml(imageNameById.get(r.imageId) ?? "")}</span>
                  </span>
                  ${buyUrl ? `<a class="cart-open-btn" href="${escapeHtml(buyUrl)}" target="_blank" rel="noopener noreferrer">${directOpenLabel()}</a>` : ""}
                  <button type="button" class="cart-remove-btn" data-remove-url="${escapeHtml(r.url)}" title="${te("cart.remove.tip")}">✕</button>
                </li>`;
                  })
                  .join("")}</ul>`
          }
        </div>
        <div class="cart-panel-actions">
          <button type="button" id="cart-clear" ${rows.length === 0 ? "disabled" : ""}>${te("cart.clear")}</button>
          <button type="button" id="cart-checkout" ${rows.length === 0 ? "disabled" : ""}>${te("cart.checkout")} (${rows.length})</button>
        </div>
      </div>
    `;
  }

  /** The Bookmarks button's dropdown: a name field and "Add" for the view on screen, then every bookmark with a "✕". Same shell as the cart panel. */
  function renderBookmarksPanel(): string {
    if (!db) return "";
    const imageNameById = new Map(catalogImages(db).map((i) => [i.id, i.name]));
    const current = getView();
    return `
      <div class="cart-panel bookmarks-panel" id="bookmarks-panel">
        <div class="search-controls">
          <input type="text" id="bookmark-label" value="${escapeHtml(bookmarkLabelDraft ?? (current ? (imageNameById.get(current.imageId) ?? "") : ""))}" placeholder="${te("bookmarks.name")}" aria-label="${te("bookmarks.name")}" />
          <button type="button" id="bookmark-add" ${current ? "" : "disabled"}>${te("bookmarks.add")}</button>
        </div>
        ${bookmarksError ? `<p class="hint">${te("bookmarks.error")}</p>` : ""}
        <div class="cart-items">
          ${
            bookmarkList.length === 0
              ? bookmarksLoading || bookmarksError
                ? ""
                : `<p class="hint">${te("bookmarks.empty")}</p>`
              : `<ul>${bookmarkList
                  .map(
                    (b) => `
                <li data-bookmark-id="${escapeHtml(b.id)}">
                  <span class="cart-item-info">
                    <strong>${escapeHtml(b.label || imageNameById.get(b.view.imageId) || "")}</strong><br>
                    <span class="hint">${escapeHtml(imageNameById.get(b.view.imageId) ?? "")}</span>
                  </span>
                  <button type="button" class="cart-remove-btn" data-remove-bookmark="${escapeHtml(b.id)}" title="${te("bookmarks.remove.tip")}">✕</button>
                </li>`,
                  )
                  .join("")}</ul>`
          }
        </div>
      </div>
    `;
  }

  function hotspotHtml(l: CatalogLink, selectedUrl: string | null, selectedLinkId: number | null, tabStop = false, isStatic = false): string {
    // .selected: this hotspot's part is the one showing in the table (may be several).
    // .current: this is the *specific* instance centering targets — distinct so
    // stepping through duplicates with the instance-nav is visually obvious.
    const classes = ["hotspot"];
    const navTarget = navTargetImageId(l.url);
    const catalogTarget = catalogLinkTarget(l.url);
    if (navTarget !== null || catalogTarget !== null) classes.push("nav");
    if (l.url === selectedUrl) classes.push("selected");
    if (l.id === selectedLinkId) classes.push("current");
    if (isStatic) classes.push("static");
    classes.push(...quizClasses(l.url));
    // Not found yet on an image that hides its markers: an invisible tap zone
    // the size of its label, no name in its tooltip or accessible name.
    const unfound = unfoundUrls.has(l.url);
    if (unfound) classes.push("unfound");
    if (!isNavLink(l) && hidesMarkers(activeImageId)) classes.push("findable");
    // Showcase mode: keyboard-operable (Tab to a marker, Enter/Space to select)
    // with a spoken name instead of the raw url as tooltip.
    // Roving tabindex: with dozens of markers, Tab would otherwise step through
    // every one — only the selected marker (or the first, if none) is a tab
    // stop; arrow keys move between markers (see wireEvents). The caller picks it.
    const tabbable = tabStop;
    const navName = navTarget !== null ? (imageNamesById.get(navTarget) ?? l.name) : catalogTarget !== null ? l.name : null;
    const a11y =
      mode === "showcase"
        ? isStatic
          ? ` aria-hidden="true"`
          : navName !== null
          ? ` role="button" tabindex="${tabbable ? 0 : -1}" aria-label="${te("hotspot.navAria", { name: navName })}"`
          : ` role="button" tabindex="${tabbable ? 0 : -1}" aria-label="${unfound ? te("hotspot.unfoundAria") : te("hotspot.aria", { name: l.name })}" aria-pressed="${l.id === selectedLinkId}"`
        : unfound
          ? ` aria-label="${te("hotspot.unfoundAria")}"`
          : "";
    // Showcase: no tooltips, except on a navigation marker whose text doesn't say
    // where it leads (a "⌂" back to the overview).
    const title =
      mode === "showcase"
        ? navName !== null && !isStatic && l.name !== navName
          ? ` title="${options.navTitle ? escapeHtml(options.navTitle) : te("hotspot.navAria", { name: navName })}"`
          : ""
        : unfound
          ? ""
          : ` title="${navName !== null ? te("hotspot.navAria", { name: navName }) : escapeHtml(l.url)}"`;
    return `<div class="${classes.join(" ")}" data-id="${l.id}" data-url="${escapeHtml(l.url)}"${a11y} style="top:${l.top}px;left:${l.left}px;font-size:${overviewLabels ? `calc(${l.fontSize}px * var(--ecm-overview-label-scale, 1))` : `${l.fontSize}px`}"${title}>${escapeHtml(l.name)}</div>`;
  }

  // catalog_mode's only effect (see CatalogMeta.catalogMode) — swaps every
  // commerce-flavored label/icon in the cart UI for an education-flavored
  // one, with identical behavior underneath either way.
  function cartIcon(): string {
    return catalogMode === "education" ? "📚" : catalogMode === "fitness" ? "🏋️" : catalogMode === "booking" ? "📅" : "🛒";
  }
  function cartLabel(): string {
    return t("cart.label");
  }
  /**
   * The table row's Buy/Learn-more control when cartMode is "accumulate" —
   * a toggle that adds to the cart/collection, not a navigate, so it reads
   * as "add", not "go" (unlike directOpenLabel below). Splitting this from
   * directOpenLabel is what lets the two same-catalogMode buttons say
   * different things depending on whether clicking one takes you anywhere.
   */
  function addLabel(inCart: boolean): string {
    return t(inCart ? "buy.inCart" : "buy.add");
  }
  /**
   * The label for any control that actually opens buy_url right away — the
   * table row's Buy/Learn-more link under cartMode "instant", and each
   * Cart/Collection panel row's own open link (same destination as the
   * table's instant link, just reached from the review panel instead).
   */
  function directOpenLabel(): string {
    return t("buy.open");
  }
  function skuLabel(): string {
    return t("column.sku");
  }

  /** The control of a row with variants (see buyVariants.ts): opens the chooser, and says how many of its variants are in the cart. */
  function variantButton(row: CatalogRow, extraClass = ""): string {
    const variants = parseBuyVariants(row.extra);
    const picked = variants.filter((v) => cartItems.has(variantCartKey(v.sku))).length;
    return `<button type="button" class="buy-btn ${picked ? "in-cart" : ""} ${extraClass}" data-variants-url="${escapeHtml(row.url)}">${te("variant.choose", { count: variants.length })}${picked ? ` · ${picked} ✓` : ""}</button>`;
  }

  /** The "Choose variant" dialog of the row in variantDialogUrl — one line per variant with its own add button; nothing is selected for the visitor. */
  function renderVariantDialog(): string {
    if (variantDialogUrl === null || !db) return "";
    const row = catalogRows(db).find((r) => r.url === variantDialogUrl);
    const variants = row ? parseBuyVariants(row.extra) : [];
    if (!row || variants.length === 0) return "";
    return `
      <div class="open-overlay" id="variant-overlay">
        <div class="open-box variant-box" role="dialog" aria-modal="true" aria-labelledby="variant-title">
          <div class="variant-head">
            <h2 id="variant-title">${te("variant.title")}</h2>
            <button type="button" id="variant-close" aria-label="${te("action.close")}">✕</button>
          </div>
          <p><strong>${escapeHtml(row.name)}</strong></p>
          <p class="hint">${te("variant.hint")}</p>
          ${variants
            .map((v) => {
              const inCart = cartItems.has(variantCartKey(v.sku));
              const control = variantsGoToCart() ? addLabel(inCart) : directOpenLabel();
              return `
          <section class="variant-option">
            <div>
              <strong>${skuLabel()} ${escapeHtml(v.sku)}</strong>
              ${v.name && v.name !== row.name ? `<div>${escapeHtml(v.name)}</div>` : ""}
              <p>${escapeHtml(v.description)}</p>
            </div>
            <button type="button" class="buy-btn ${inCart ? "in-cart" : ""}" data-variant-sku="${escapeHtml(v.sku)}">${control}</button>
          </section>`;
            })
            .join("")}
        </div>
      </div>
    `;
  }

  // Small dot button rendered inside a table cell's hover popover — copies
  // the cell's full (untruncated) value. `text` is already HTML-escaped by
  // the caller; emptiness is unaffected by escaping, so checking it here is
  // safe and skips rendering a button with nothing to copy.
  function copyCellBtn(url: string, column: string, text: string): string {
    if (!text) return "";
    const copied = copiedCell?.url === url && copiedCell?.column === column;
    return `<button type="button" class="copy-cell-btn ${copied ? "copied" : ""}" data-copy-url="${escapeHtml(url)}" data-copy-column="${escapeHtml(column)}" aria-label="${copied ? te("copy.done") : te("copy.value")}"></button>`;
  }

  /** The row's Buy control with the "Where to buy" button added next to it or in its place (see WhereToBuySettings.button). */
  function withWhereToBuy(row: CatalogRow, buyControl: string): string {
    if (!whereToBuyEnabled(whereToBuy) || partNumbersForRow(row, whereToBuy).length === 0) return buyControl;
    const label = whereToBuy.label ? escapeHtml(whereToBuy.label) : te("wtb.button");
    const find = `<button type="button" class="find-btn" data-wtb-url="${escapeHtml(row.url)}"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>${label}</button>`;
    return whereToBuy.button === "both" && buyControl ? `${buyControl} ${find}` : find;
  }

  /** Appends the "In garage" link (options.garageButtons) for a row with a part number. */
  function withGarage(row: CatalogRow, control: string): string {
    const url = garageButtons ? garageFindUrl(row.sku ?? "") : null;
    if (!url) return control;
    const link = `<a class="find-btn garage-btn" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="${te("garage.tip")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 7.5 8 2.5l6 5M3.5 6.5V13.5h9V6.5M6.5 13.5v-4h3v4"/></svg>${te("garage.button")}</a>`;
    return control ? `${control} ${link}` : link;
  }

  /** "Opens the site. Then press Ctrl+V and Enter" — the keys (or "paste" on a touch screen) the visitor needs on a site without a search link. */
  function pasteHint(): string {
    const touch = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    if (touch) return te("wtb.pasteHintTouch");
    const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    return te("wtb.pasteHint", { keys: mac ? "⌘V" : "Ctrl+V" })
      .replace(/(⌘V|Ctrl\+V|Enter)/g, '<kbd>$1</kbd>');
  }

  function renderWhereToBuyDialog(): string {
    if (!whereToBuyOpen || !db) return "";
    const row = findRowByUrl(db, whereToBuyOpen.rowUrl);
    if (!row) return "";
    const numbers = partNumbersForRow(row, whereToBuy);
    const pn = whereToBuyOpen.pn;
    const mfr = whereToBuy.manufacturer;
    const sites = activeSites(whereToBuy);
    const chips =
      numbers.length > 1
        ? `<div class="wtb-alts"><span>${te("wtb.searchBy")}</span>${numbers
            .map(
              (n, i) =>
                `<button type="button" class="wtb-chip ${n === pn ? "on" : ""}" data-wtb-pn="${escapeHtml(n)}" aria-pressed="${n === pn}">${escapeHtml(n)}${i === 0 ? "" : ` <small>${te("wtb.alt")}</small>`}</button>`,
            )
            .join("")}</div>`
        : "";
    const warning = isDigitsOnlyPartNumber(pn)
      ? `<p class="wtb-warn">${mfr ? te("wtb.warnDigits", { mfr }) : te("wtb.warnDigitsNoMfr")}</p>`
      : "";
    const items = sites
      .map((site, i) => {
        const link = fillSearchUrl(site.searchUrl, pn, mfr);
        const home = link ? null : siteHomeUrl(site);
        if (!link && !home) return "";
        const badge = `<span class="wtb-logo" ${site.color ? `style="background:${escapeHtml(site.color)}"` : ""} aria-hidden="true">${escapeHtml(site.name.slice(0, 2))}</span>`;
        const sub = link ? escapeHtml(site.kind) : pasteHint();
        const action = link
          ? `<a class="wtb-go" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">${te("wtb.search")} ↗</a>`
          : `<button type="button" class="wtb-go ${whereToBuyOpen!.copied === i ? "done" : ""}" data-wtb-site="${i}">${whereToBuyOpen!.copied === i ? te("wtb.numberCopied") : `${te("wtb.search")} ↗`}</button>`;
        return `<li class="wtb-site">${badge}<div class="wtb-site-text"><div class="wtb-name">${escapeHtml(site.name)}</div>${sub ? `<div class="wtb-kind">${sub}</div>` : ""}</div>${action}</li>`;
      })
      .join("");
    return `
      <div class="open-overlay" id="wtb-overlay">
        <div class="open-box wtb-box" role="dialog" aria-modal="true" aria-labelledby="wtb-title">
          <div class="wtb-head">
            <h2 id="wtb-title"><span class="wtb-pn">${escapeHtml(pn)}</span></h2>
            <button type="button" class="wtb-copy ${whereToBuyOpen.copied === -1 ? "done" : ""}" id="wtb-copy">${whereToBuyOpen.copied === -1 ? te("copy.done") : te("wtb.copy")}</button>
            <button type="button" class="wtb-close" id="wtb-close" aria-label="${te("wtb.close")}">×</button>
          </div>
          ${row.name || mfr ? `<p class="wtb-desc">${escapeHtml([row.name, mfr].filter(Boolean).join(" · "))}</p>` : ""}
          ${chips}
          ${warning}
          <ul class="wtb-sites">${items}</ul>
          <p class="wtb-foot">${te("wtb.disclaimer")}</p>
        </div>
      </div>`;
  }

  function actionOpenWhereToBuy(rowUrl: string) {
    if (!db) return;
    const row = findRowByUrl(db, rowUrl);
    const numbers = row ? partNumbersForRow(row, whereToBuy) : [];
    if (!numbers.length) return;
    whereToBuyOpen = { rowUrl, pn: numbers[0]!, copied: null };
    render();
    (root.getElementById("wtb-close") as HTMLButtonElement | null)?.focus();
  }

  function actionCloseWhereToBuy() {
    if (!whereToBuyOpen) return;
    whereToBuyOpen = null;
    render();
  }

  /** Copies synchronously-started (still inside the click), so a site opened right after doesn't take focus first. */
  function copyNow(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => true, () => false);
    } catch {
      // fall through to the selection fallback
    }
    const area = container.ownerDocument.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    container.ownerDocument.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = container.ownerDocument.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return Promise.resolve(ok);
  }

  function flashWhereToBuyCopied(which: number) {
    if (!whereToBuyOpen) return;
    whereToBuyOpen.copied = which;
    render();
    const opened = whereToBuyOpen;
    setTimeout(() => {
      if (whereToBuyOpen === opened && opened.copied === which) {
        opened.copied = null;
        render();
      }
    }, 2500);
  }

  function actionCopyAndOpenSite(index: number) {
    if (!whereToBuyOpen) return;
    const site = activeSites(whereToBuy)[index];
    const home = site ? siteHomeUrl(site) : null;
    if (!home) return;
    const copying = copyNow(whereToBuyOpen.pn);
    window.open(home, "_blank", "noopener,noreferrer");
    void copying.then((ok) => {
      if (ok) flashWhereToBuyCopied(index);
    });
  }

  function rowHtml(r: CatalogRow, isSelected: boolean, isPicked = false): string {
    const selected = [isSelected ? "selected" : "", isPicked ? "picked" : "", ...quizClasses(r.url)].filter(Boolean).join(" ");
    // A quiz hides everything but the option's own text until the question is
    // settled — the description is the explanation, and extra may say why.
    const quizHidden = quizNow !== null && quizNow.status === "open";
    const buyUrl = typeof r.extra.buy_url === "string" && r.extra.buy_url ? r.extra.buy_url : null;
    const extra = Object.entries(r.extra)
      .filter(([k]) => k !== "buy_url" && k !== BUY_VARIANTS_KEY && k !== CALLOUT_KEY && !(quizNow && QUIZ_HIDDEN_EXTRA_KEYS.includes(k)))
      .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(String(v))}`)
      .join(", ");
    // The copy button lives inside .cell-text (so it can center itself
    // vertically against the balloon's own — variable, wraps-with-content —
    // height, see .copy-cell-btn CSS) but anchored horizontally to
    // .cell-text's *stable* edge (left here, right for .extra-cell below):
    // that edge never moves as the balloon grows wider with more text,
    // unlike the opposite edge, which would drift the button out over
    // neighboring columns — Buy's button in particular, caught live via
    // Playwright colliding right through it. Omitted entirely for empty
    // cells, nothing there worth copying.
    const cell = (column: string, text: string) => `<td><span class="cell-text">${text}${copyCellBtn(r.url, column, text)}</span></td>`;
    let buyControl = "";
    if (parseBuyVariants(r.extra).length > 0) {
      buyControl = variantButton(r);
    } else if (buyUrl && cartMode === "accumulate") {
      const inCart = cartItems.has(r.url);
      // No title/native tooltip here — it stacked with the cell's own hover
      // popover (.cell-text) into an unreadable double-tooltip mess, and the
      // button's own label (addLabel()) already says what it does.
      buyControl = `<button type="button" class="buy-btn ${inCart ? "in-cart" : ""}" data-cart-url="${escapeHtml(r.url)}">${addLabel(inCart)}</button>`;
    } else if (buyUrl) {
      // "instant" mode: no cart/collection at all — every link opens straight away.
      buyControl = `<a class="buy-btn" href="${escapeHtml(buyUrl)}" target="_blank" rel="noopener noreferrer" title="${directOpenLabel()}">${directOpenLabel()}</a>`;
    }
    buyControl = withGarage(r, withWhereToBuy(r, buyControl));
    // Buy gets its own column (not appended after Extra's text) — sitting
    // right after variable-length extra text made its on-screen position
    // jump around row to row, and Extra's hover-expand tooltip would flash
    // under the cursor while aiming straight down the Buy column.
    const extraCell = `<td class="extra-cell"><span class="cell-text">${extra}${copyCellBtn(r.url, "extra", extra)}</span></td>`;
    const buyCell = `<td class="buy-cell">${buyControl}</td>`;
    return `<tr data-url="${escapeHtml(r.url)}" class="${selected}">${cell("name", escapeHtml(r.name))}${cell("sku", escapeHtml(r.sku))}${cell("description", quizHidden ? "" : escapeHtml(r.description))}${catalogMode === "quiz" ? "" : `${quizHidden ? `<td class="extra-cell"></td>` : extraCell}${buyCell}`}</tr>`;
  }

  function wireEvents() {
    // Only present in "full" mode, same as #btn-open below — never actually
    // null when the listeners it's used in can fire.
    const fileOpen = root.getElementById("file-open") as HTMLInputElement;
    root.getElementById("lang-select")?.addEventListener("change", (evt) => {
      const chosen = matchLocale((evt.target as HTMLSelectElement).value, VIEWER_LOCALES);
      if (!chosen || chosen === locale) return;
      locale = chosen;
      statusMessage = ""; // was worded in the previous language; the state it described is still visible on screen
      render();
      options.onLocaleChange?.(chosen);
    });
    root.getElementById("btn-theme")?.addEventListener("click", () => {
      toggleTheme(themeTarget, themeStored);
      render();
    });

    root.getElementById("btn-open")?.addEventListener("click", () => void actionOpenFileClicked(fileOpen));
    fileOpen?.addEventListener("change", () => {
      const file = fileOpen.files?.[0];
      if (file) void actionOpenFile(file);
    });

    root.getElementById("btn-open-remote")?.addEventListener("click", actionOpenRemote);
    root.querySelectorAll<HTMLAnchorElement>(".open-demo-link").forEach((link) => {
      link.addEventListener("click", (evt) => {
        evt.preventDefault();
        const demo = DEMO_CATALOGS[Number(link.dataset.demo)];
        if (demo) actionOpenDemo(demo.url);
      });
    });
    root.getElementById("btn-refresh")?.addEventListener("click", () => void actionRefresh());
    root.getElementById("open-url-cancel")?.addEventListener("click", actionCancelRemote);
    root.getElementById("open-url-submit")?.addEventListener("click", () => void actionSubmitRemote());
    const openUrlInput = root.getElementById("open-url-input") as HTMLInputElement | null;
    const openUrlSubmit = root.getElementById("open-url-submit") as HTMLButtonElement | null;
    openUrlInput?.addEventListener("input", () => {
      remoteUrlValue = openUrlInput.value;
      if (openUrlSubmit) openUrlSubmit.disabled = remoteLoading || !openUrlInput.value.trim();
    });
    openUrlInput?.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !openUrlInput.value.trim()) return;
      if (evt.key === "Enter") void actionSubmitRemote();
      if (evt.key === "Escape") actionCancelRemote();
    });
    if (remoteDialogOpen && !remoteLoading) {
      openUrlInput?.focus();
      openUrlInput?.setSelectionRange(openUrlInput.value.length, openUrlInput.value.length);
    }

    const lockForm = root.getElementById("lock-form");
    const lockInput = root.getElementById("lock-password") as HTMLInputElement | null;
    const lockSubmit = root.getElementById("lock-submit") as HTMLButtonElement | null;
    lockInput?.addEventListener("input", () => {
      lockPassword = lockInput.value;
      if (lockSubmit) lockSubmit.disabled = !lockPassword;
    });
    root.getElementById("lock-back")?.addEventListener("click", () => {
      if (catalogBack) void loadFromUrl(catalogBack.url, fetchInitFor(catalogBack.url));
    });
    lockForm?.addEventListener("submit", (evt) => {
      evt.preventDefault();
      void actionUnlock();
    });
    // Only the standalone viewer grabs focus: an embedded widget must not
    // steal focus or scroll its host page on load. After a wrong password the
    // field is refocused by actionUnlock in every mode.
    if (lockInput && mode === "full" && !lockBusy && !lockError) lockInput.focus();

    root.getElementById("btn-share-view")?.addEventListener("click", () => void actionShareView());
    root.getElementById("btn-export-pdf")?.addEventListener("click", actionOpenPdfOptions);
    root.getElementById("pdf-options-cancel")?.addEventListener("click", actionCancelPdfOptions);
    root.getElementById("pdf-options-submit")?.addEventListener("click", () => void actionConfirmExportPdf());
    root.querySelectorAll<HTMLInputElement>('input[name="pdf-qr-placement"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) pdfQrPlacement = input.value as QrPlacement;
      });
    });
    root.querySelectorAll<HTMLInputElement>('input[name="pdf-content"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (!input.checked) return;
        pdfContent = input.value as PdfContent;
        render();
      });
    });
    root.querySelectorAll<HTMLInputElement>('input[name="pdf-diagram-page-mode"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) pdfDiagramPageMode = input.value as DiagramPageMode;
      });
    });
    root.querySelectorAll<HTMLInputElement>('input[name="pdf-qr-size"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) pdfQrSize = input.value as QrSize;
      });
    });
    root.getElementById("pdf-show-title")?.addEventListener("change", (evt) => {
      pdfShowTitle = (evt.target as HTMLInputElement).checked;
    });
    root.getElementById("share-view-include-key")?.addEventListener("change", (evt) => {
      shareViewIncludeKey = (evt.target as HTMLInputElement).checked;
      render();
    });
    root.getElementById("share-view-retry")?.addEventListener("click", () => void actionShareView());
    root.getElementById("share-view-close")?.addEventListener("click", actionCloseShareViewDialog);
    root.getElementById("share-view-copy")?.addEventListener("click", () => void actionCopyShareViewLink());
    root.getElementById("share-view-stop")?.addEventListener("click", () => void actionStopSharing());
    const shareViewLinkInput = root.getElementById("share-view-link-input") as HTMLTextAreaElement | null;
    shareViewLinkInput?.addEventListener("click", () => shareViewLinkInput.select());

    root.getElementById("agent-confirm-cancel")?.addEventListener("click", actionAgentConfirmCancel);
    root.getElementById("agent-confirm-open")?.addEventListener("click", actionAgentConfirmOpen);
    root.getElementById("agent-confirm-overlay")?.addEventListener("keydown", (evt) => {
      if ((evt as KeyboardEvent).key === "Escape") actionAgentConfirmCancel();
    });

    root.getElementById("btn-search")?.addEventListener("click", actionToggleSearch);
    const searchInput = root.getElementById("search-input") as HTMLInputElement | null;
    searchInput?.addEventListener("input", () => {
      searchQuery = searchInput.value;
      refreshSearchResults();
    });
    searchInput?.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape") {
        searchOpen = false;
        render();
      }
    });
    root.getElementById("search-field")?.addEventListener("change", (evt) => {
      searchField = (evt.target as HTMLSelectElement).value as SearchField;
      refreshSearchResults();
    });
    root.getElementById("btn-bookmarks")?.addEventListener("click", () => void actionToggleBookmarks());
    root.getElementById("bookmark-add")?.addEventListener("click", () => void actionAddBookmark());
    root.getElementById("bookmark-label")?.addEventListener("input", (evt) => {
      bookmarkLabelDraft = (evt.target as HTMLInputElement).value;
    });
    root.getElementById("bookmark-label")?.addEventListener("keydown", (evt) => {
      if ((evt as KeyboardEvent).key === "Enter") void actionAddBookmark();
    });
    root.querySelectorAll<HTMLLIElement>("#bookmarks-panel li[data-bookmark-id]").forEach((li) => {
      li.addEventListener("click", () => actionGoToBookmark(li.dataset.bookmarkId!));
    });
    root.querySelectorAll<HTMLButtonElement>("#bookmarks-panel [data-remove-bookmark]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        void actionRemoveBookmark(btn.dataset.removeBookmark!);
      });
    });
    wireSearchResultClicks();
    if (searchOpen && !searchByHost) searchInput?.focus();
    // Focus inside the panel so Esc works from the keyboard right away (render() rebuilt the button that had it).
    if (bookmarksOpen && bookmarkStore()) root.getElementById("bookmark-label")?.focus();

    root.querySelectorAll<HTMLLIElement>(".panel-images li[data-id]").forEach((li) => {
      li.addEventListener("click", () => actionSelectImage(Number(li.dataset.id)));
    });
    root.querySelector<HTMLElement>(".panel-images")?.addEventListener("keydown", (evt) => onPanelKey(evt, "images"));
    root.querySelector<HTMLElement>(".table-panel")?.addEventListener("keydown", (evt) => onPanelKey(evt, "table"));

    root.querySelectorAll<HTMLButtonElement>(".mobile-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => actionSetMobileTab(btn.dataset.tab as "images" | "stage" | "table"));
    });

    root.getElementById("btn-zoom-in")?.addEventListener("click", () => actionSetZoom(zoom * 1.25));
    root.getElementById("btn-zoom-out")?.addEventListener("click", () => actionSetZoom(zoom / 1.25));
    root.getElementById("btn-zoom-reset")?.addEventListener("click", actionResetZoom);
    root.getElementById("btn-zoom-fit")?.addEventListener("click", actionFitZoom);
    root.querySelectorAll<HTMLButtonElement>(".toolbar-action").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = toolbarActions.find((a) => a.id === btn.dataset.actionId);
        const view = getView();
        if (!action || !view) return;
        try {
          action.onClick(view);
        } catch (err) {
          console.error(err); // a host's handler never breaks the viewer
        }
      });
    });
    root.getElementById("btn-region")?.addEventListener("click", actionToggleRegionMode);
    root.getElementById("btn-region-clear")?.addEventListener("click", actionClearRegion);
    if (regionMode) root.getElementById("stage-scroll")?.addEventListener("pointerdown", (evt) => startRegionDraw(evt as PointerEvent));
    root.getElementById("showcase-image")?.addEventListener("change", (evt) => {
      actionSelectImage(Number((evt.target as HTMLSelectElement).value));
    });

    const stepShowcase = (dir: 1 | -1) => {
      if (!db || activeImageId === null) return;
      const items = showcaseItems(listLinksForImage(db, activeImageId));
      const selectedUrlNow = listLinksForImage(db, activeImageId).find((l) => l.id === selectedLinkId)?.url;
      const at = items.findIndex((l) => l.url === selectedUrlNow);
      const next = items[(at + dir + items.length) % items.length];
      if (next) actionSelectHotspot(next.id);
    };
    root.querySelectorAll<HTMLButtonElement>(".showcase-list-item").forEach((btn) => {
      btn.addEventListener("click", () => actionGoToSearchResult(Number(btn.dataset.imageId), btn.dataset.url!));
    });
    root.querySelectorAll<HTMLButtonElement>(".showcase-callout-row").forEach((btn) => {
      btn.addEventListener("click", () => {
        pickedRowUrl = btn.dataset.url!;
        render();
      });
    });
    root.getElementById("btn-showcase-prev")?.addEventListener("click", () => stepShowcase(-1));
    root.getElementById("btn-showcase-next")?.addEventListener("click", () => stepShowcase(1));

    root.getElementById("btn-instance-prev")?.addEventListener("click", () => actionCycleInstance(-1));
    root.getElementById("btn-instance-next")?.addEventListener("click", () => actionCycleInstance(1));

    root.getElementById("stage-scroll")?.addEventListener(
      "wheel",
      (evt) => {
        if (!evt.ctrlKey && !evt.metaKey) return;
        evt.preventDefault();
        actionSetZoom(zoom * Math.exp(-evt.deltaY * 0.001));
      },
      { passive: false },
    );

    root.getElementById("stage-scroll")?.addEventListener("scroll", scheduleViewEvent, { passive: true });

    const stageImg = root.getElementById("stage-img") as HTMLImageElement | null;
    const stageScroll = root.getElementById("stage-scroll") as HTMLElement | null;
    if (stageImg && stageScroll) {
      stageImg.addEventListener("mousedown", (evt) => {
        if (!regionMode) startImagePan(evt, stageScroll);
      });
    }

    root.querySelectorAll<HTMLDivElement>(".hotspot[data-id]:not(.static)").forEach((el) => {
      el.addEventListener("click", () => {
        if (catalogMode === "quiz" && !isNavLink({ url: el.dataset.url! })) actionQuizAnswer(el.dataset.url!);
        actionSelectHotspot(Number(el.dataset.id), catalogMode === "quiz" ? "stage" : "table");
      });
      if (mode === "showcase") {
        el.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter" || evt.key === " ") {
            evt.preventDefault();
            actionSelectHotspot(Number(el.dataset.id));
            return;
          }
          const step = evt.key === "ArrowRight" || evt.key === "ArrowDown" ? 1 : evt.key === "ArrowLeft" || evt.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          evt.preventDefault();
          const all = Array.from(root.querySelectorAll<HTMLElement>(".hotspot[data-id]:not(.static)"));
          const next = all[(all.indexOf(el) + step + all.length) % all.length];
          next?.focus({ preventScroll: true });
        });
      }
    });

    root.querySelectorAll<HTMLTableRowElement>("tr[data-url]").forEach((tr) => {
      tr.addEventListener("click", () => {
        if (catalogMode === "quiz") actionQuizAnswer(tr.dataset.url!);
        actionSelectRowByUrl(tr.dataset.url!);
      });
    });
    root.getElementById("btn-quiz-next")?.addEventListener("click", actionQuizNext);
    root.getElementById("btn-quiz-reset")?.addEventListener("click", actionQuizReset);
    root.getElementById("btn-quiz-print")?.addEventListener("click", actionPrintQuizResults);

    root.querySelectorAll<HTMLButtonElement>(".copy-cell-btn[data-copy-url]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation(); // don't also select the row/hotspot underneath
        // .cell-text's own textContent (button is now its last child, but
        // the button itself has no text, so this is just the cell's value).
        const text = btn.parentElement?.textContent ?? "";
        void actionCopyCellText(btn.dataset.copyUrl!, btn.dataset.copyColumn!, text);
      });
    });

    root.querySelectorAll<HTMLButtonElement>(".buy-btn[data-cart-url]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation(); // don't also trigger the row-select click above
        actionToggleCart(btn.dataset.cartUrl!);
      });
    });
    root.querySelectorAll<HTMLButtonElement>(".find-btn[data-wtb-url]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation(); // don't also select the row/hotspot underneath
        actionOpenWhereToBuy(btn.dataset.wtbUrl!);
      });
    });
    root.getElementById("wtb-close")?.addEventListener("click", actionCloseWhereToBuy);
    root.getElementById("wtb-overlay")?.addEventListener("click", (evt) => {
      if ((evt.target as HTMLElement).id === "wtb-overlay") actionCloseWhereToBuy();
    });
    root.getElementById("wtb-copy")?.addEventListener("click", () => {
      if (!whereToBuyOpen) return;
      void copyNow(whereToBuyOpen.pn).then((ok) => {
        if (ok) flashWhereToBuyCopied(-1);
      });
    });
    root.querySelectorAll<HTMLButtonElement>(".wtb-chip[data-wtb-pn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!whereToBuyOpen) return;
        whereToBuyOpen = { ...whereToBuyOpen, pn: btn.dataset.wtbPn!, copied: null };
        render();
      });
    });
    root.querySelectorAll<HTMLButtonElement>(".wtb-go[data-wtb-site]").forEach((btn) => {
      btn.addEventListener("click", () => actionCopyAndOpenSite(Number(btn.dataset.wtbSite)));
    });
    root.querySelectorAll<HTMLButtonElement>(".buy-btn[data-variants-url]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation(); // don't also trigger the row-select click
        actionOpenVariantDialog(btn.dataset.variantsUrl!);
      });
    });
    root.getElementById("variant-close")?.addEventListener("click", actionCloseVariantDialog);
    root.getElementById("variant-overlay")?.addEventListener("click", (evt) => {
      if (evt.target === evt.currentTarget) actionCloseVariantDialog(); // the shade, not the box
    });
    root.getElementById("variant-overlay")?.addEventListener("keydown", (evt) => {
      if ((evt as KeyboardEvent).key === "Escape") actionCloseVariantDialog();
    });
    root.querySelectorAll<HTMLButtonElement>(".buy-btn[data-variant-sku]").forEach((btn) => {
      btn.addEventListener("click", () => actionPickVariant(btn.dataset.variantSku!));
    });
    root.getElementById("btn-cart")?.addEventListener("click", actionToggleCartPanel);
    root.getElementById("showcase-cart")?.addEventListener("click", actionToggleCartPanel);
    root.querySelectorAll<HTMLButtonElement>(".cart-remove-btn[data-remove-url]").forEach((btn) => {
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        actionRemoveFromCart(btn.dataset.removeUrl!);
      });
    });
    root.getElementById("cart-clear")?.addEventListener("click", actionClearCart);
    root.getElementById("cart-checkout")?.addEventListener("click", actionCartPrimaryAction);

    root.getElementById("divider-images")?.addEventListener("mousedown", (evt) => startPanelResize(evt as MouseEvent, "images"));
    root.getElementById("divider-table")?.addEventListener("mousedown", (evt) => startPanelResize(evt as MouseEvent, "table"));
    root.getElementById("divider-showcase")?.addEventListener("pointerdown", (evt) => startShowcaseResize(evt as PointerEvent));
    root.querySelectorAll<HTMLElement>(".col-resize-handle").forEach((handle) => {
      handle.addEventListener("mousedown", (evt) => startColumnResize(evt as MouseEvent, Number(handle.dataset.col)));
    });

  }

  // Showcase mode: keep the image fitted as the widget's box changes (window
  // resize, the demo frame changing height on a phone) — unless the visitor
  // has zoomed on purpose.
  // Full/lite modes do the same while the image is kept fitted (wholeFit).
  if (typeof ResizeObserver !== "undefined") {
    let lastW = 0;
    let lastH = 0;
    resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      if (!db) return;
      if (mode !== "showcase") {
        if (wholeFit) {
          fitPending = true;
          render();
        }
        return;
      }
      if (userZoomed) {
        const scroll = root.getElementById("stage-scroll");
        if (scroll) stageBox = { w: scroll.clientWidth, h: scroll.clientHeight };
        render();
        return;
      }
      fitPending = true;
      render();
    });
    resizeObserver.observe(container);
  }

  // Quiz cards are fitted to the stage's width (see render()), so re-fit when
  // the window or a rotated phone changes it.
  if (mode === "full" && typeof ResizeObserver !== "undefined") {
    let lastQuizW = 0;
    const quizObserver = new ResizeObserver(() => {
      const w = container.clientWidth;
      if (w === lastQuizW) return;
      lastQuizW = w;
      if (db && catalogMode === "quiz" && !userZoomed) render();
    });
    quizObserver.observe(container);
    quizObserverDisconnect = () => quizObserver.disconnect();
  }

  // --- Controller API for a host application ---
  // A view that came with openBytes/openUrl, applied once the catalog is really open
  // (after the password, for a protected one).
  let pendingApiView: EcatmView | null = null;

  function flushPendingApiView() {
    if (!pendingApiView || !db || locked) return;
    const view = pendingApiView;
    pendingApiView = null;
    setView(view);
  }

  /** What the previous catalog's source left behind must not follow a catalog the host hands over. */
  function forgetSource() {
    currentSrcUrl = null;
    currentFetchInit = null;
    openedFileHandle = null;
    resetShareViewState();
  }

  async function apiOpenBytes(bytes: Uint8Array, name: string, opts: { key?: string; view?: EcatmView } = {}) {
    await booted;
    forgetSource();
    pendingApiView = opts.view ?? null;
    pendingLinkKey = opts.key ?? null;
    try {
      await openBytes(bytes, name, null);
    } catch (err) {
      pendingApiView = null;
      statusMessage = t("status.openFailed", { message: (err as Error).message });
      render();
      throw err;
    } finally {
      pendingLinkKey = null;
    }
    flushPendingApiView();
  }

  async function apiOpenUrl(url: string, opts: { key?: string; view?: EcatmView; fetchInit?: RequestInit } = {}) {
    await booted;
    pendingApiView = opts.view ?? null;
    pendingLinkKey = opts.key ?? null;
    let error: string | null;
    try {
      error = await loadFromUrl(url, opts.fetchInit);
    } finally {
      pendingLinkKey = null;
    }
    if (error !== null) {
      pendingApiView = null;
      throw new Error(error);
    }
    render(); // loadFromUrl sets the source after its own render: Refresh and the address bar need to see it
    flushPendingApiView();
  }

  async function apiExportPdf(partial?: Partial<PdfExportOptions>): Promise<Uint8Array> {
    if (!db) throw new Error("No catalog is open");
    if (!exportPdf) throw new Error("mountViewer was not given an exportPdf function");
    return exportPdf(db, { ...DEFAULT_PDF_EXPORT_OPTIONS, qrSize: suggestedQrSize(db), ...partial });
  }

  function setTheme(theme: "light" | "dark") {
    applyTheme(theme, themeTarget, false); // the host's choice, not the visitor's: never saved
    render();
  }

  // The arrow keys in the table put the container in "keys-nav", which hides
  // the cell balloons a resting pointer would keep open over the selected row
  // (style.css). A real move of the mouse brings them back; a redraw under a
  // still pointer can fire mousemove too, so compare positions.
  let lastPointer = { x: NaN, y: NaN };
  const onKeysNavPointer = (evt: MouseEvent) => {
    const moved = evt.clientX !== lastPointer.x || evt.clientY !== lastPointer.y;
    lastPointer = { x: evt.clientX, y: evt.clientY };
    if (moved && container.classList.contains("keys-nav")) container.classList.remove("keys-nav");
  };
  container.addEventListener("mousemove", onKeysNavPointer);

  // Esc disarms the Area tool.
  const onRegionKey = (evt: Event) => {
    if ((evt as KeyboardEvent).key === "Escape" && regionMode) actionToggleRegionMode();
  };
  root.addEventListener("keydown", onRegionKey);

  // The Bookmarks panel has no close button of its own: Esc or a click anywhere outside it closes it
  // (its 🔖 button still toggles it, so that button's own press must not count as "outside").
  // Listens for "click" in the bubbling phase, not "pointerdown": render() rebuilds the DOM, which would swallow the very click
  // that was pressed outside (a hotspot, the Search button) if the panel were closed before it landed.
  const ownerDocument = container.ownerDocument;
  const onBookmarksDismiss = (evt: Event) => {
    if (!bookmarksOpen) return;
    if (evt.type === "keydown") {
      if ((evt as KeyboardEvent).key !== "Escape") return;
    } else if (evt.composedPath().some((n) => n instanceof Element && (n.id === "bookmarks-panel" || n.id === "btn-bookmarks"))) {
      return;
    }
    bookmarksOpen = false;
    render();
  };
  root.addEventListener("keydown", onBookmarksDismiss);
  ownerDocument.addEventListener("click", onBookmarksDismiss);
  // Showcase: the cart panel lies over the picture, so Esc or a click outside it closes it, as the
  // Bookmarks panel does. Esc is marked handled so a host page that closes the whole widget on Esc
  // can leave it to this first.
  const onShowcaseCartDismiss = (evt: Event) => {
    if (mode !== "showcase" || !cartOpen) return;
    if (evt.type === "keydown") {
      if ((evt as KeyboardEvent).key !== "Escape") return;
      evt.preventDefault();
    } else if (evt.composedPath().some((n) => n instanceof Element && (n.id === "cart-panel" || n.id === "showcase-cart"))) {
      return;
    }
    cartOpen = false;
    render();
  };
  root.addEventListener("keydown", onShowcaseCartDismiss);
  ownerDocument.addEventListener("click", onShowcaseCartDismiss);
  // Esc closes the "Where to buy" popup wherever focus is (a re-render after
  // picking another number drops focus out of the dialog).
  const onWhereToBuyKey = (evt: KeyboardEvent) => {
    if (evt.key === "Escape" && whereToBuyOpen) actionCloseWhereToBuy();
  };
  ownerDocument.addEventListener("keydown", onWhereToBuyKey);

  const booted = boot();

  return {
    openBytes: apiOpenBytes,
    openUrl: apiOpenUrl,
    getView,
    setView,
    search: apiSearch,
    clearSearch: apiClearSearch,
    exportPdf: apiExportPdf,
    setTheme,
    destroy() {
      if (viewEventTimer !== null) clearTimeout(viewEventTimer);
      if (addressBarTimer !== null) clearTimeout(addressBarTimer);
      viewEventTimer = addressBarTimer = null;
      closeAgentConfirm();
      agentTools.clear();
      container.innerHTML = "";
      root.removeEventListener("keydown", onRegionKey);
      container.removeEventListener("mousemove", onKeysNavPointer);
      root.removeEventListener("keydown", onBookmarksDismiss);
      ownerDocument.removeEventListener("click", onBookmarksDismiss);
      root.removeEventListener("keydown", onShowcaseCartDismiss);
      ownerDocument.removeEventListener("click", onShowcaseCartDismiss);
      ownerDocument.removeEventListener("keydown", onWhereToBuyKey);
      imageSrcs.clear();
      Object.assign(listCache, { db: null, images: null, rows: null });
      resizeObserver?.disconnect();
      quizObserverDisconnect?.();
      container.classList.remove("ecm-viewer-app", "mode-full", "mode-lite", "mode-showcase", "keys-nav");
    },
  };
}
