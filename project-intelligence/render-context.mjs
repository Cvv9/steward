import path from "node:path";
import { parse } from "@babel/parser";

function nodes(root) {
  const result = [], pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if (typeof node.type === "string") result.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "comments", "leadingComments", "trailingComments", "innerComments", "tokens"].includes(key)) continue;
      if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === "object") pending.push(value);
    }
  }
  return result;
}
const identifier = (node, name) => node?.type === "Identifier" && node.name === name;
const jsxIdentifier = (node, name) => node?.type === "JSXIdentifier" && node.name === name;
const isCwd = node => node?.type === "CallExpression" && node.arguments.length === 0 && node.callee?.type === "MemberExpression" && !node.callee.computed && identifier(node.callee.object, "process") && identifier(node.callee.property, "cwd");

// A bounded, static pattern analysis. Never import or evaluate repository code.
export function renderFacts(file, text) {
  if (!/\.[jt]sx$/.test(file) || (!text.includes("readFileSync") && !text.includes("react-markdown"))) return null;
  let ast;
  try { ast = parse(text, { sourceType: "module", plugins: ["jsx", "typescript"] }); } catch { return null; }
  const imports = new Map();
  for (const declaration of ast.program.body.filter(node => node.type === "ImportDeclaration")) {
    for (const specifier of declaration.specifiers) imports.set(specifier.local.name, {
      source: declaration.source.value,
      imported: specifier.type === "ImportDefaultSpecifier" ? "default" : specifier.imported?.name,
    });
  }
  const renderers = [], reads = [];
  for (const exported of ast.program.body) {
    if (!["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(exported.type)) continue;
    const fn = exported.declaration;
    if (fn?.type !== "FunctionDeclaration") continue;
    const returned = fn.body.body.filter(node => node.type === "ReturnStatement").flatMap(node => nodes(node.argument));
    const body = nodes(fn.body);
    const declared = new Set(body.filter(node => node.type === "VariableDeclarator" && node.id?.type === "Identifier").map(node => node.id.name));
    const params = new Set(nodes({params:fn.params}).filter(node => node.type === "Identifier").map(node => node.name));
    for (const property of fn.params[0]?.type === "ObjectPattern" ? fn.params[0].properties : []) {
      if (property.type !== "ObjectProperty" || property.value?.type !== "Identifier" || declared.has(property.value.name) || body.some(node => node.type === "AssignmentExpression" && identifier(node.left,property.value.name))) continue;
      if (returned.some(node => node.type === "JSXElement" && !declared.has(node.openingElement.name.name) && !params.has(node.openingElement.name.name) && imports.get(node.openingElement.name.name)?.source === "react-markdown" && imports.get(node.openingElement.name.name)?.imported === "default" && node.children.some(child => child.type === "JSXExpressionContainer" && identifier(child.expression, property.value.name)))) {
        renderers.push({ exported: exported.type === "ExportDefaultDeclaration" ? "default" : fn.id.name, prop: property.key.name });
      }
    }
    if (exported.type !== "ExportDefaultDeclaration") continue;
    if (imports.has("process")) continue;
    for (const statement of fn.body.body) {
      if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue;
      for (const declaration of statement.declarations) {
        const call = declaration.init, binding = declaration.id?.name;
        const reader = imports.get(call?.callee?.name);
        if (!binding || call?.type !== "CallExpression" || reader?.imported !== "readFileSync" || !["fs", "node:fs"].includes(reader.source) || params.has(call.callee.name) || declared.has(call.callee.name) || params.has("process") || declared.has("process")) continue;
        if (call.arguments[1]?.type !== "StringLiteral" || !/^utf-?8$/i.test(call.arguments[1].value)) continue;
        const join = call.arguments[0], joinImport = imports.get(join?.callee?.name);
        if (join?.type !== "CallExpression" || joinImport?.imported !== "join" || !["path", "node:path"].includes(joinImport.source) || params.has(join.callee.name) || declared.has(join.callee.name) || join.arguments.length !== 2 || !isCwd(join.arguments[0]) || join.arguments[1]?.type !== "StringLiteral") continue;
        for (const node of returned.filter(node => node.type === "JSXOpeningElement")) {
          const imported = imports.get(node.name.name);
          if (!imported || params.has(node.name.name) || declared.has(node.name.name)) continue;
          for (const attribute of node.attributes) {
            if (attribute.type === "JSXAttribute" && attribute.value?.type === "JSXExpressionContainer" && identifier(attribute.value.expression, binding)) reads.push({ relative:join.arguments[1].value, component:imported.source, exported:imported.imported, prop:attribute.name.name });
          }
        }
      }
    }
  }
  return { renderers, reads };
}

function resolveComponent(file, source, root, files) {
  let base;
  if (source.startsWith(".")) base = path.posix.join(path.posix.dirname(file), source);
  else {
    const config = files[path.posix.join(root, "tsconfig.json")]?.compilerOptions;
    if (!config || config.baseUrl && config.baseUrl !== ".") return null;
    for (const [alias, targets] of Object.entries(config.paths || {})) {
      if (!alias.endsWith("*") || targets.length !== 1 || !targets[0].endsWith("*") || !source.startsWith(alias.slice(0,-1))) continue;
      base = path.posix.join(root, targets[0].slice(0,-1) + source.slice(alias.length-1));
    }
  }
  if (!base) return null;
  return [base, ...[".tsx", ".jsx", "/index.tsx", "/index.jsx"].map(suffix => base + suffix)].find(candidate => files[candidate]) || null;
}

export function renderingContexts(files, treePaths) {
  const contexts = new Map(), edges = [];
  const roots = Object.values(files).filter(file => file.manifest?.dependencies.includes("next")).map(file => path.posix.dirname(file.path));
  for (const root of roots) {
    const prefix = root === "." ? "" : root + "/";
    const appPrefix = prefix + (treePaths.some(file => file.startsWith(prefix + "app/")) ? "app/" : "src/app/");
    const routes = new Map();
    for (const file of treePaths) {
      const relative = file.startsWith(appPrefix) ? file.slice(appPrefix.length) : "";
      const match = /^(.*?)\/?page\.[jt]sx?$/.exec(relative);
      if (!match) continue;
      const segments = match[1].split("/").filter(Boolean);
      if (segments.some(segment => /^(?:\[|_|@|\(\.)/.test(segment))) continue;
      const route = "/" + segments.filter(segment => !/^\([^)]*\)$/.test(segment)).join("/");
      if (routes.has(route)) routes.set(route, null); else routes.set(route, file);
    }
    for (const [route, page] of routes) {
      if (!page) continue;
      for (const read of files[page]?.renderFacts?.reads || []) {
        const renderer = resolveComponent(page, read.component, root, files);
        if (!renderer || !files[renderer].renderFacts?.renderers.some(item => item.exported === read.exported && item.prop === read.prop)) continue;
        const document = path.posix.normalize(path.posix.join(root, read.relative));
        if (!files[document]?.document) continue;
        const context = {appRoot:root,route,page,renderer,routes};
        if (!contexts.has(document)) contexts.set(document,[]);
        contexts.get(document).push(context);
        edges.push({type:"renders-document",from:page,to:document,renderer,appRoot:root,route,confidence:1});
      }
    }
  }
  return {contexts,edges};
}
