import crypto from "node:crypto";
import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { renderFacts, renderingContexts } from "./render-context.mjs";
import { queryTerms } from "./query-terms.mjs";

export const INDEX_VERSION = 4;
export const MAX_FILE_BYTES = 512 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".go", ".h", ".hpp", ".html", ".java",
  ".js", ".jsx", ".json", ".kt", ".kts", ".md", ".mdx", ".mjs", ".php", ".py",
  ".rb", ".rs", ".sh", ".sql", ".swift", ".toml", ".ts", ".tsx", ".txt", ".vue",
  ".xml", ".yaml", ".yml",
]);
const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);
const SKIP_SEGMENTS = new Set([".git", "node_modules", "vendor", "dist", "build", ".next", "coverage"]);

export function indexableFile(file) {
  const normalized = String(file || "").replaceAll("\\", "/");
  if (!normalized || normalized.split("/").some((part) => SKIP_SEGMENTS.has(part))) return false;
  const base = path.posix.basename(normalized).toLowerCase();
  return TEXT_EXTENSIONS.has(path.posix.extname(base)) || ["dockerfile", "makefile", "procfile"].includes(base);
}

function lineNumber(text, offset) { return text.slice(0, offset).split("\n").length; }
function stableId(...parts) { return crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24); }

function patternsFor(extension) {
  if ([".js", ".jsx", ".mjs", ".ts", ".tsx", ".vue"].includes(extension)) return [
    ["class", /\b(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g],
    ["function", /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g],
    ["function", /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g],
    ["interface", /\b(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/g],
    ["type", /\b(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/g],
  ];
  if (extension === ".py") return [
    ["class", /^\s*class\s+([A-Za-z_]\w*)/gm],
    ["function", /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm],
  ];
  if ([".go", ".rs", ".java", ".kt", ".kts", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift"].includes(extension)) return [
    ["class", /\b(?:class|struct|interface|trait|enum)\s+([A-Za-z_]\w*)/g],
    ["function", /\b(?:func|fn)\s+([A-Za-z_]\w*)/g],
    ["function", /\b(?:public|private|protected|static|async|virtual|override|final|synchronized|inline|constexpr|extern|\s)+[A-Za-z_<>,\[\]?*&:\s]+\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*\{/g],
  ];
  if ([".rb", ".php"].includes(extension)) return [
    ["class", /\bclass\s+([A-Za-z_]\w*)/g],
    ["function", /\b(?:def|function)\s+([A-Za-z_]\w*)/g],
  ];
  return [];
}

function importsFor(text, extension) {
  const imports = [];
  const patterns = extension === ".py"
    ? [/^\s*from\s+([\w.]+)\s+import/gm, /^\s*import\s+([\w.]+)/gm]
    : [/\bfrom\s+["']([^"']+)["']/g, /\brequire\(\s*["']([^"']+)["']\s*\)/g, /^\s*import\s+["']([^"']+)["']/gm, /^\s*use\s+([\w:]+)/gm, /^\s*#include\s+[<"]([^>"]+)[>"]/gm];
  for (const regex of patterns) for (const match of text.matchAll(regex)) imports.push({ target: match[1], line: lineNumber(text, match.index) });
  return [...new Map(imports.map((item) => [`${item.target}:${item.line}`, item])).values()];
}

function parseDocument(file, text) {
  // A text original preserves markup as data; its strings are not rendered navigation.
  if (path.posix.extname(file).toLowerCase() === ".txt") {
    return { file, format: "plain-text", headings: [], links: [], codeRefs: [], content: text.slice(0, 64_000), truncated: text.length > 64_000 };
  }
  const tree = fromMarkdown(text);
  const nodes = [];
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    nodes.push(node);
    for (let i = (node.children?.length || 0) - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  const definitions = new Map();
  for (const node of nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier.toUpperCase())) definitions.set(node.identifier.toUpperCase(), node.url);
  }
  const headings = [];
  const links = [];
  const codeRefs = [];
  for (const node of nodes) {
    const line = node.position.start.line;
    if (node.type === "heading") {
      const parts = [];
      const children = [...node.children].reverse();
      while (children.length) {
        const child = children.pop();
        if (typeof child.value === "string") parts.push(child.value);
        else if (typeof child.alt === "string") parts.push(child.alt);
        if (child.children) for (let i = child.children.length - 1; i >= 0; i--) children.push(child.children[i]);
      }
      headings.push({ text: parts.join("").trim(), line });
    }
    let destination = null;
    if (node.type === "link" || node.type === "image") destination = node.url;
    else if (node.type === "linkReference" || node.type === "imageReference") destination = definitions.get(node.identifier.toUpperCase()) ?? null;
    if (destination !== null) links.push({ target: destination.split("#")[0], line });
    if (node.type === "inlineCode" && node.value.length >= 2 && node.value.length <= 160 && /[A-Za-z_]/.test(node.value)) codeRefs.push({ target: node.value, line });
  }
  return { file, headings, links, codeRefs, content: text.slice(0, 64_000), truncated: text.length > 64_000 };
}

export function parseFile(file, text, size = Buffer.byteLength(text)) {
  const extension = path.posix.extname(file).toLowerCase();
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  const entities = [];
  for (const [kind, regex] of patternsFor(extension)) {
    for (const match of text.matchAll(regex)) {
      const name = match[1];
      entities.push({ id: stableId(file, kind, name, lineNumber(text, match.index)), kind, name, file, line: lineNumber(text, match.index) });
    }
  }
  let manifest = null;
  let compilerOptions = null;
  if (path.posix.basename(file) === "tsconfig.json") {
    try { compilerOptions = JSON.parse(text).compilerOptions || null; } catch { /* Unknown aliases remain unresolved. */ }
  }
  if (path.posix.basename(file).toLowerCase() === "package.json") {
    try {
      const parsed = JSON.parse(text);
      manifest = {
        name: typeof parsed.name === "string" ? parsed.name : "",
        dependencies: Object.keys({ ...(parsed.dependencies || {}), ...(parsed.devDependencies || {}), ...(parsed.peerDependencies || {}) }),
      };
    } catch { /* Invalid JSON is still indexed as a text file. */ }
  }
  const references = [...new Set(text.match(/\b[A-Za-z_$][\w$]{2,}\b/g) || [])].slice(0, 2_000);
  return {
    path: file,
    size,
    hash,
    language: extension.slice(1) || path.posix.basename(file).toLowerCase(),
    entities,
    imports: importsFor(text, extension),
    references,
    manifest,
    compilerOptions,
    renderFacts: renderFacts(file, text),
    document: DOC_EXTENSIONS.has(extension) ? parseDocument(file, text) : null,
  };
}

export function buildDerived(files, changedPaths = [], { treePaths = Object.keys(files) } = {}) {
  const entities = Object.values(files).flatMap((file) => file.entities || []);
  const entityNames = new Map(entities.map((entity) => [entity.name, entity]));
  const edges = [];
  const drift = [];
  const rendering = renderingContexts(files, treePaths);
  edges.push(...rendering.edges);
  // Link existence depends on the exact tree, not which files can be searched as text.
  const paths = new Set(treePaths);
  const directories = new Set(["."]);
  for (const file of paths) {
    let parent = path.posix.dirname(file);
    while (parent !== "." && parent !== "/") {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const changed = [...new Set(changedPaths.map((item) => String(item).replaceAll("\\", "/")))];
  const changedDocs = changed.filter((item) => DOC_EXTENSIONS.has(path.posix.extname(item).toLowerCase()));
  const changedCode = changed.filter((item) => !DOC_EXTENSIONS.has(path.posix.extname(item).toLowerCase()));
  for (const file of Object.values(files)) {
    for (const item of file.imports || []) edges.push({ type: "imports", from: file.path, to: item.target, line: item.line });
    for (const dependency of file.manifest?.dependencies || []) edges.push({ type: "depends-on-package", from: file.path, to: dependency, confidence: 1 });
    for (const reference of file.references || []) {
      const entity = entityNames.get(reference);
      if (entity && entity.file !== file.path) edges.push({ type: "references", from: file.path, to: entity.id, targetName: entity.name, confidence: 0.7 });
    }
    if (!file.document) continue;
    for (const link of file.document.links) {
      if (!link.target || /^(?:https?:|mailto:|#)/i.test(link.target)) continue;
      if (link.target.startsWith("/") && !link.target.startsWith("//") && rendering.contexts.has(file.path)) {
        const route = link.target.split("?")[0].replace(/\/$/, "") || "/";
        for (const context of rendering.contexts.get(file.path)) {
          const page = context.routes.get(route);
          if (page) edges.push({type:"references-route",from:file.path,to:page,route,appRoot:context.appRoot,confidence:1});
          else drift.push({kind:"broken-document-link",document:file.path,line:link.line,target:link.target,renderingApp:context.appRoot,consumer:context.page,confidence:1});
        }
        continue;
      }
      const target = path.posix.normalize(link.target.startsWith("/") ? link.target.slice(1) : path.posix.join(path.posix.dirname(file.path), link.target));
      if (!paths.has(target) && !directories.has(target.replace(/\/$/, ""))) drift.push({ kind: "broken-document-link", document: file.path, line: link.line, target, confidence: 1 });
    }
    for (const reference of file.document.codeRefs) {
      if (/^[A-Za-z_$][\w$]*$/.test(reference.target) && !entityNames.has(reference.target)) {
        drift.push({ kind: "unresolved-symbol-reference", document: file.path, line: reference.line, target: reference.target, confidence: 0.65 });
      }
    }
    for (const changedPath of changedCode) {
      const basename = path.posix.basename(changedPath);
      if (basename.length > 3 && file.path !== changedPath && (file.document.codeRefs.some((ref) => ref.target.includes(basename)) || file.document.links.some((link) => link.target.includes(basename)))) {
        drift.push({ kind: "changed-code-needs-doc-review", document: file.path, target: changedPath, confidence: 0.8 });
      }
    }
  }
  const contractSensitive = /(^|\/)(?:api|apis|routes?|controllers?|schemas?|migrations?|openapi|swagger|infra|terraform|bicep|deploy(?:ment)?|config|env)(?:\/|\.|$)|(^|\/)(?:dockerfile|docker-compose(?:\.[^.]+)?\.ya?ml|compose\.ya?ml)$/i;
  const candidateDocuments = Object.values(files).filter((file) => file.document).map((file) => file.path).slice(0, 12);
  if (changedDocs.length === 0) {
    for (const target of changed.filter((item) => contractSensitive.test(item) && !DOC_EXTENSIONS.has(path.posix.extname(item).toLowerCase())).slice(0, 50)) {
      drift.push({
        kind: "code-change-without-documentation",
        target,
        documents: candidateDocuments,
        reason: "A public contract, schema, configuration, or deployment path changed without a documentation file changing in the same commit.",
        confidence: 0.9,
      });
    }
  }
  return { entities, edges, drift };
}

export function tokenize(value) {
  return queryTerms(value);
}

export function searchGeneration(generation, query, { limit = 20 } = {}) {
  const terms = tokenize(query);
  const results = [];
  for (const file of Object.values(generation.files || {})) {
    const fileText = file.path.toLowerCase();
    let score = terms.reduce((sum, term) => sum + (fileText.includes(term) ? 4 : 0), 0);
    for (const entity of file.entities || []) {
      const name = entity.name.toLowerCase();
      const entityScore = terms.reduce((sum, term) => sum + (name === term ? 12 : name.includes(term) ? 7 : 0), 0);
      if (entityScore) results.push({ type: "entity", score: entityScore + score, ...entity });
    }
    if (file.document) {
      const headingText = file.document.headings.map((item) => item.text).join(" ").toLowerCase();
      score += terms.reduce((sum, term) => sum + (headingText.includes(term) ? 3 : 0), 0);
    }
    if (score) results.push({ type: file.document ? "document" : "file", score, file: file.path, hash: file.hash });
  }
  return results.sort((a, b) => b.score - a.score || String(a.file).localeCompare(String(b.file))).slice(0, Math.min(Number(limit) || 20, 100));
}
