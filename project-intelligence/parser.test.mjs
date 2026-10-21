import assert from "node:assert/strict";
import test from "node:test";

import { buildDerived, parseFile, searchGeneration, tokenize } from "./parser.mjs";

test("extracts symbols, imports, documents, and deterministic drift", () => {
  const files = {
    "src/service.ts": parseFile("src/service.ts", 'import {x} from "./dep";\nexport class BillingService {}\nexport function createInvoice() {}\n'),
    "docs/api.md": parseFile("docs/api.md", "# API\nSee [missing](./missing.md) and `BillingService`.\n"),
  };
  const derived = buildDerived(files, ["src/service.ts"]);
  assert.ok(derived.entities.some((item) => item.name === "BillingService"));
  assert.ok(derived.edges.some((item) => item.type === "imports"));
  assert.ok(derived.drift.some((item) => item.kind === "broken-document-link"));
  const found = searchGeneration({ files }, "billing service");
  assert.equal(found[0].name, "BillingService");
});

test("drops conversational stop words so tiny symbols cannot outrank the named project", () => {
  const files = {
    "wrong/scraper.ts": parseFile("wrong/scraper.ts", "export function is() {}\n"),
    "docs/deployment.md": parseFile("docs/deployment.md", "# Example App deployment\nExample App is deployed on Azure.\n"),
  };
  assert.deepEqual(tokenize("Where is Example App deployed?"), ["example", "app", "deploy"]);
  const found = searchGeneration({ files }, "Where is Example App deployed?");
  assert.equal(found.some((item) => item.name === "is"), false);
  assert.equal(found[0].file, "docs/deployment.md");
});

test("flags contract-sensitive code changes without docs and clears the signal when docs change", () => {
  const files = {
    "src/routes/users.ts": parseFile("src/routes/users.ts", "export function listUsers() {}\n"),
    "README.md": parseFile("README.md", "# Service\n"),
  };
  const stale = buildDerived(files, ["src/routes/users.ts"]);
  assert.ok(stale.drift.some((item) => item.kind === "code-change-without-documentation" && item.confidence === 0.9));
  const documented = buildDerived(files, ["src/routes/users.ts", "README.md"]);
  assert.equal(documented.drift.some((item) => item.kind === "code-change-without-documentation"), false);
});

test("does not label a documentation-only edit as changed code", () => {
  const files = {
    "docs/plan.md": parseFile("docs/plan.md", "# Plan\n"),
    "docs/index.md": parseFile("docs/index.md", "See [plan](./plan.md).\n"),
  };
  const derived = buildDerived(files, ["docs/plan.md"]);
  assert.equal(derived.drift.some((item) => item.kind === "changed-code-needs-doc-review"), false);
});

test("checks document links against the complete committed tree, including assets and directories", () => {
  const files = {
    "docs/guide.md": parseFile("docs/guide.md", "[image](../public/logo.png) [original](./original.docx) [folder](../public/) [large](./large.txt) [missing](./missing.png)\n"),
  };
  const treePaths = ["docs/guide.md", "public/logo.png", "docs/original.docx", "docs/large.txt"];
  const derived = buildDerived(files, [], {treePaths});
  assert.deepEqual(derived.drift.filter(item => item.kind === "broken-document-link").map(item => item.target), ["docs/missing.png"]);
  assert.equal(files["public/logo.png"], undefined, "binary assets should not become searchable text");
});

test("does not treat fenced, quoted or inline code examples as document navigation", () => {
  const text = [
    "# Guide", "```js", "const m = raw.match(/^(\\d{2})[\\/\\-](\\d{4})$/);", "[example](missing-in-fence.md)", "```",
    "> ~~~", "> [example](missing-in-quote.md)", "> ~~~", "",
    "Literal `[example](missing-inline.md)` and `BillingService`.", "[real](./real.md)",
  ].join("\n");
  const document = parseFile("docs/guide.md", text).document;
  assert.deepEqual(document.links, [{target:"./real.md",line:11}]);
  assert.ok(document.codeRefs.some(ref=>ref.target === "BillingService"));
});

test("retains angle-bracket, balanced and escaped link destinations with exact source lines", () => {
  const text = '# Guide\n[route](<../apps/web/src/app/(app)/calendar/page.tsx>)\n[balanced](../files/report(v2).md "Report")\n[escaped](../files/report\\(v3\\).md)\n';
  assert.deepEqual(parseFile("docs/guide.md",text).document.links, [
    {target:"../apps/web/src/app/(app)/calendar/page.tsx",line:2},
    {target:"../files/report(v2).md",line:3},
    {target:"../files/report(v3).md",line:4},
  ]);
});

test("resolves reference links and images without treating unused definitions as navigation", () => {
  const text='[guide][GUIDE]\n\n![original](../assets/logo.png)\n\n[guide]: ./guide.md "Guide"\n[unused]: ./unused.md\n';
  assert.deepEqual(parseFile("docs/index.md",text).document.links,[
    {target:"./guide.md",line:1}, {target:"../assets/logo.png",line:3},
  ]);
});

test("keeps real missing navigation visible next to code examples", () => {
  const files={"docs/guide.md":parseFile("docs/guide.md",'```\n[example](./example.md)\n```\n\n[missing](./missing.md)\n')};
  const drift=buildDerived(files).drift.filter(item=>item.kind === "broken-document-link");
  assert.deepEqual(drift.map(({target,line})=>({target,line})),[{target:"docs/missing.md",line:5}]);
});

test("plain-text originals remain searchable without interpreting their historical Markdown as navigation", () => {
  const raw='# April review\n[historical finding](../../backend/main.py)\n`HistoricalService`\n';
  const original=parseFile("docs/evidence/april.original.txt",raw);
  assert.equal(original.document.content,raw);
  assert.deepEqual(original.document.links,[]);
  assert.deepEqual(original.document.codeRefs,[]);
  assert.equal(buildDerived({[original.path]:original}).drift.length,0);
  assert.ok(searchGeneration({files:{[original.path]:original}},"april").length);
  const wrapper=parseFile("docs/review.md",'[original](./evidence/april.original.txt) [missing](./evidence/missing.txt)\n');
  assert.deepEqual(buildDerived({[original.path]:original,[wrapper.path]:wrapper}).drift.filter(item=>item.kind === "broken-document-link").map(item=>item.target),["docs/evidence/missing.txt"]);
});

function renderedFixture({reader,renderer,next=true,privacy=true}={}) {
  const sources={
    "apps/web/package.json":JSON.stringify({dependencies:next?{next:"15.5.25"}:{}}),
    "apps/web/tsconfig.json":JSON.stringify({compilerOptions:{paths:{"@/*":["./src/*"]}}}),
    "apps/web/src/components/legal.tsx":renderer || "import ReactMarkdown from 'react-markdown'; export function LegalDocument({markdown}:{markdown:string}) { return <ReactMarkdown>{markdown}</ReactMarkdown>; }",
    "apps/web/src/app/terms/page.tsx":reader || "import {readFileSync} from 'fs'; import {join} from 'path'; import {LegalDocument} from '@/components/legal'; export default function TermsPage() { const markdown=readFileSync(join(process.cwd(),'../../docs/terms.md'),'utf-8'); return <LegalDocument markdown={markdown}/>; }",
    "docs/terms.md":"[privacy](/privacy) [missing](/missing)\n",
    "apps/other/package.json":JSON.stringify({dependencies:{next:"15.5.25"}}),
    "apps/other/src/app/privacy/page.tsx":"export default function Privacy() { return <div/>; }",
  };
  if (privacy) sources["apps/web/src/app/privacy/page.tsx"]="export default function Privacy() { return <div/>; }";
  return Object.fromEntries(Object.entries(sources).map(([file,text])=>[file,parseFile(file,text)]));
}

test("resolves site links only in the source-proven Markdown consumer's own Next.js app", () => {
  const files=renderedFixture();
  const derived=buildDerived(files);
  const broken=derived.drift.filter(item=>item.kind === "broken-document-link");
  assert.equal(broken.length,1);
  assert.equal(broken[0].target,"/missing");
  assert.equal(broken[0].renderingApp,"apps/web");
  assert.ok(derived.edges.some(edge=>edge.type === "renders-document" && edge.to === "docs/terms.md" && edge.renderer === "apps/web/src/components/legal.tsx"));
  assert.ok(derived.edges.some(edge=>edge.type === "references-route" && edge.to === "apps/web/src/app/privacy/page.tsx"));
});

test("does not resolve a site's missing route through a different app's same route", () => {
  const broken=buildDerived(renderedFixture({privacy:false})).drift.filter(item=>item.kind === "broken-document-link");
  assert.ok(broken.some(item=>item.target === "/privacy" && item.renderingApp === "apps/web"));
});

test("does not infer web rendering from comments, unused reads, or a component that never renders Markdown", () => {
  for (const options of [
    {reader:"// readFileSync(join(process.cwd(),'../../docs/terms.md'),'utf-8');\nexport default function TermsPage(){return <div/>;}"},
    {reader:"import {readFileSync} from 'fs'; import {join} from 'path'; export default function TermsPage(){const markdown=readFileSync(join(process.cwd(),'../../docs/terms.md'),'utf-8');return <div/>;}"},
    {renderer:"export function LegalDocument({markdown}:{markdown:string}) { return <pre>{markdown}</pre>; }"},
    {next:false},
  ]) {
    assert.equal(buildDerived(renderedFixture(options)).edges.some(edge=>edge.type === "renders-document"),false);
  }
});

test("repository-root links resolve against the committed tree when no web rendering context exists", () => {
  const files={"docs/index.md":parseFile("docs/index.md","[root](/README.md) [missing](/missing.md)\n"),"README.md":parseFile("README.md","# Repository\n")};
  assert.deepEqual(buildDerived(files).drift.filter(item=>item.kind === "broken-document-link").map(item=>item.target),["missing.md"]);
});

test("dynamic reads, shadowed imports and mutated renderer inputs do not qualify a rendering context", () => {
  const reader="import {readFileSync} from 'fs'; import {join} from 'path'; import {LegalDocument} from '@/components/legal'; export default function TermsPage() { const markdown=readFileSync(join(process.cwd(),'../../docs/terms.md'),'utf-8'); return <LegalDocument markdown={markdown}/>; }";
  for (const options of [
    {reader:reader.replace("'../../docs/terms.md'","process.env.DOCUMENT_PATH")},
    {reader:reader.replace("TermsPage()","TermsPage(readFileSync:any)")},
    {reader:reader.replace("const markdown=","let markdown=")},
    {renderer:"import ReactMarkdown from 'react-markdown'; export function LegalDocument({markdown}:{markdown:string}) { markdown='unrelated';return <ReactMarkdown>{markdown}</ReactMarkdown>; }"},
    {renderer:"import ReactMarkdown from 'react-markdown'; export function LegalDocument({markdown,ReactMarkdown}:any) {return <ReactMarkdown>{markdown}</ReactMarkdown>; }"},
    {reader:"import process from './fake-process'; " + reader},
  ]) assert.equal(buildDerived(renderedFixture(options)).edges.some(edge=>edge.type === "renders-document"),false);
});

test("deleting the owned route creates drift without altering an older source generation", () => {
  const files=renderedFixture();
  const previous=buildDerived(files);
  const deleted={...files}; delete deleted["apps/web/src/app/privacy/page.tsx"];
  assert.equal(previous.drift.some(item=>item.target === "/privacy"),false);
  assert.ok(buildDerived(deleted,["apps/web/src/app/privacy/page.tsx"]).drift.some(item=>item.target === "/privacy" && item.renderingApp === "apps/web"));
  assert.equal(previous.drift.some(item=>item.target === "/privacy"),false);
});
