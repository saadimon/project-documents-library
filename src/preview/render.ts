import { marked } from "marked";
import type { DocumentType } from "../lib/document-types.js";
import { canRenderFile, renderFile } from "./files.js";
import { CDN, escapeHtml, page, scriptJson, type RenderedPreview } from "./page.js";

/** Renders a document version as a standalone page for the preview origin (see page.ts). */

const STATIC_CSP = "sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'";

/** For HTML and React documents, which are full programs: scripts run, but sandboxed. */
const SCRIPT_CSP = [
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: https:",
  "style-src 'unsafe-inline' https:",
  "img-src data: blob: https:",
  "font-src data: https:",
  "media-src data: blob: https:",
  "connect-src https:",
  "worker-src blob:",
].join("; ");

const MERMAID_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data: https:",
].join("; ");

const MARKDOWN_STYLE = `
  body { max-width: 760px; margin: 0 auto; padding: 32px 24px; }
  pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
  pre { padding: 12px 16px; overflow-x: auto; border-radius: 8px; background: color-mix(in srgb, CanvasText 6%, Canvas); }
  :not(pre) > code { padding: 0.1em 0.35em; border-radius: 4px; background: color-mix(in srgb, CanvasText 8%, Canvas); }
  table { border-collapse: collapse; } th, td { border: 1px solid color-mix(in srgb, CanvasText 20%, Canvas); padding: 6px 10px; }
  img { max-width: 100%; } blockquote { margin: 0; padding-left: 16px; border-left: 3px solid color-mix(in srgb, CanvasText 25%, Canvas); }
`;

const IMAGE_STYLE = `
  body { display: grid; place-items: center; min-height: calc(100vh - 48px); }
  img { max-width: 100%; max-height: calc(100vh - 48px); object-fit: contain; }
`;

/** Loads a React component document: transpiles JSX/TSX in the page and renders its default export. */
function reactPage(title: string, source: string): string {
  const importMap = {
    imports: {
      react: `${CDN.esm}/react@19`,
      "react/": `${CDN.esm}/react@19/`,
      "react-dom": `${CDN.esm}/react-dom@19`,
      "react-dom/": `${CDN.esm}/react-dom@19/`,
    },
  };
  const runner = `
const show = (msg) => {
  const el = document.createElement("pre");
  el.className = "error";
  el.textContent = msg;
  document.body.replaceChildren(el);
};
// Bare imports such as "lucide-react" are fetched from esm.sh, sharing one copy of React.
const rewriteImports = () => ({
  visitor: {
    "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(path) {
      const src = path.node.source;
      if (!src) return;
      const spec = src.value;
      if (/^(\\.|\\/|https?:)/.test(spec) || /^react(-dom)?(\\/|$)/.test(spec)) return;
      if (spec.startsWith("@/")) {
        throw new Error("This document imports " + spec + ", a file from the app it was written for; it cannot be previewed on its own.");
      }
      src.value = "${CDN.esm}/" + spec + "?external=react,react-dom";
    },
  },
});
try {
  const source = JSON.parse(document.getElementById("document-source").textContent);
  const { code } = Babel.transform(source, {
    filename: "document.tsx",
    presets: [["react", { runtime: "automatic" }], ["typescript", { isTSX: true, allExtensions: true }]],
    plugins: [rewriteImports],
  });
  const mod = await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  const Component = mod.default ?? Object.values(mod).find((v) => typeof v === "function");
  if (!Component) throw new Error("The document has no default export to render.");
  const [{ createElement }, { createRoot }] = await Promise.all([import("react"), import("react-dom/client")]);
  createRoot(document.getElementById("root")).render(createElement(Component));
} catch (err) {
  show("Could not render this component:\\n\\n" + (err && err.message ? err.message : String(err)));
}`;
  return page(
    title,
    `<script type="importmap">${scriptJson(importMap)}</script>
<script src="${CDN.tailwind}"></script>
<script src="${CDN.babel}"></script>`,
    `<div id="root"></div>
<script id="document-source" type="application/json">${scriptJson(source)}</script>
<script type="module">${runner}</script>`,
    "body { padding: 0; }",
  );
}

function mermaidPage(title: string, source: string): string {
  return page(
    title,
    "",
    `<pre class="mermaid">${escapeHtml(source)}</pre>
<script type="module">
import mermaid from "${CDN.mermaid}";
mermaid.initialize({ startOnLoad: false, securityLevel: "strict",
  theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default" });
try { await mermaid.run({ querySelector: ".mermaid" }); }
catch (err) {
  const el = document.createElement("pre"); el.className = "error";
  el.textContent = "Could not render this diagram:\\n\\n" + (err && err.message ? err.message : String(err));
  document.body.replaceChildren(el);
}
</script>`,
    "body { display: flex; justify-content: center; } .mermaid { background: none; }",
  );
}

/** Text formats rendered from their source here; binary ones by files.ts. */
const TEXT_PREVIEWS: ReadonlySet<DocumentType> = new Set(["html", "react", "markdown", "svg", "mermaid"]);

/** Whether a version of this type and MIME type has a rendered preview. */
export function canRender(type: DocumentType, mimeType: string): boolean {
  return TEXT_PREVIEWS.has(type) ? type !== "svg" || mimeType === "image/svg+xml" : canRenderFile(type, mimeType);
}

/**
 * The preview page for a version. `load` reads the file, for formats rendered from source;
 * binary formats are loaded by the page itself from `rawUrl`, which streams and seeks.
 */
export function renderPreview(
  target: { type: DocumentType; mimeType: string; title: string },
  load: () => Buffer,
  rawUrl: string,
): RenderedPreview | null {
  const { type, title } = target;
  if (!canRender(type, target.mimeType)) return null;
  switch (type) {
    case "html":
      return { html: load().toString("utf8"), csp: SCRIPT_CSP };
    case "react":
      return { html: reactPage(title, load().toString("utf8")), csp: SCRIPT_CSP };
    case "mermaid":
      return { html: mermaidPage(title, load().toString("utf8")), csp: MERMAID_CSP };
    case "markdown": {
      // Raw HTML inside the markdown is kept, but this page's CSP forbids every script.
      const body = marked.parse(load().toString("utf8"), { async: false, gfm: true });
      return { html: page(title, "", body, MARKDOWN_STYLE), csp: STATIC_CSP };
    }
    case "svg": {
      // As an <img>, an SVG's scripts never run.
      const src = `data:image/svg+xml;base64,${load().toString("base64")}`;
      return {
        html: page(title, "", `<img src="${src}" alt="${escapeHtml(title)}">`, IMAGE_STYLE),
        csp: "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      };
    }
    default:
      return renderFile(type, title, rawUrl);
  }
}
