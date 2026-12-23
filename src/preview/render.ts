import { marked } from "marked";
import type { ArtifactType } from "../lib/artifact-types.js";

/**
 * Renders an artifact version as a standalone page for the preview origin.
 *
 * Every page is sent with a CSP `sandbox` directive (without allow-same-origin), so even
 * if someone opens a preview link directly it runs in an opaque origin: it cannot read
 * cookies or storage, and it cannot call either origin's API with credentials.
 */
export interface RenderedPreview {
  html: string;
  /** Content-Security-Policy, minus frame-ancestors (added by the server). */
  csp: string;
}

export const CDN = {
  esm: "https://esm.sh",
  babel: "https://unpkg.com/@babel/standalone@7/babel.min.js",
  tailwind: "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4",
  mermaid: "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs",
} as const;

const STATIC_CSP = "sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'";

/** For HTML and React artifacts, which are full programs: scripts run, but sandboxed. */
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

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** JSON that is safe to place inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const BASE_STYLE = `
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
  body { margin: 0; padding: 24px; line-height: 1.6; color: CanvasText; background: Canvas; }
  .error { font: 13px/1.5 ui-monospace, monospace; white-space: pre-wrap; padding: 16px;
           border-radius: 8px; background: #fdecec; color: #8a1c1c; border: 1px solid #f3b7b7; }
`;

function page(title: string, head: string, body: string, style = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${BASE_STYLE}${style}</style>
${head}</head><body>${body}</body></html>`;
}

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

/** Loads a React component artifact: transpiles JSX/TSX in the page and renders its default export. */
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
        throw new Error("This artifact imports " + spec + ", a file from the app it was written for; it cannot be previewed on its own.");
      }
      src.value = "${CDN.esm}/" + spec + "?external=react,react-dom";
    },
  },
});
try {
  const source = JSON.parse(document.getElementById("artifact-source").textContent);
  const { code } = Babel.transform(source, {
    filename: "artifact.tsx",
    presets: [["react", { runtime: "automatic" }], ["typescript", { isTSX: true, allExtensions: true }]],
    plugins: [rewriteImports],
  });
  const mod = await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  const Component = mod.default ?? Object.values(mod).find((v) => typeof v === "function");
  if (!Component) throw new Error("The artifact has no default export to render.");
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
<script id="artifact-source" type="application/json">${scriptJson(source)}</script>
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

export function renderPreview(
  type: ArtifactType,
  mimeType: string,
  data: Buffer,
  title: string,
): RenderedPreview | null {
  switch (type) {
    case "html":
      return { html: data.toString("utf8"), csp: SCRIPT_CSP };
    case "react":
      return { html: reactPage(title, data.toString("utf8")), csp: SCRIPT_CSP };
    case "mermaid":
      return { html: mermaidPage(title, data.toString("utf8")), csp: MERMAID_CSP };
    case "markdown": {
      // Raw HTML inside the markdown is kept, but this page's CSP forbids every script.
      const body = marked.parse(data.toString("utf8"), { async: false, gfm: true });
      return { html: page(title, "", body, MARKDOWN_STYLE), csp: STATIC_CSP };
    }
    case "svg":
    case "image": {
      // As an <img>, an SVG's scripts never run.
      const mime = type === "svg" ? "image/svg+xml" : mimeType;
      if (!mime.startsWith("image/")) return null;
      const src = `data:${mime};base64,${data.toString("base64")}`;
      return {
        html: page(title, "", `<img src="${src}" alt="${escapeHtml(title)}">`, IMAGE_STYLE),
        csp: "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      };
    }
    default:
      return null;
  }
}
