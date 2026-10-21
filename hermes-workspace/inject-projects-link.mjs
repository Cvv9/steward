import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const assetsDir = '/app/dist/client/assets';
const mainFiles = readdirSync(assetsDir).filter((name) => /^main-.*\.js$/.test(name));
if (mainFiles.length !== 1) {
  throw new Error(`Expected exactly one Hermes main client bundle, found ${mainFiles.length}.`);
}
const [mainFile] = mainFiles;

const file = join(assetsDir, mainFile);
const marker = 'HermesProjectsLinkInjection';
let source = readFileSync(file, 'utf8');
if (!source.includes(marker)) {
  source += `
;(() => {
  const marker = '${marker}';
  const href = '/projects/';
  const avatarUrl = '/assets/steward-avatar-v2.png';
  const projectIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M8 13h8"/><path d="M8 16h5"/></svg>';
  function interactiveItems(root) {
    return Array.from(root.querySelectorAll('a, button, [role="button"]'));
  }
  function textOf(node) {
    return (node.textContent || '').replace(/\\s+/g, ' ').trim();
  }
  function replaceLabel(node, label) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);
    const visible = textNodes.find((item) => item.nodeValue && item.nodeValue.trim());
    if (visible) visible.nodeValue = visible.nodeValue.replace(/\\S.*$/, label);
    else node.append(document.createTextNode(label));
  }
  function removeHermesWorld(sidebar) {
    for (const item of interactiveItems(sidebar)) {
      if (textOf(item).includes('HermesWorld')) item.remove();
    }
  }
  function renameWorkspaceUser() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const value = (node.nodeValue || '').trim();
      if (value === 'Hermes Workspace' || value === 'HERMES WORKSPACE') {
        node.nodeValue = node.nodeValue.replace(/Hermes Workspace|HERMES WORKSPACE/g, "Steward Workspace");
      }
    }
    if (document.title.includes('Hermes Workspace')) {
      document.title = document.title.replace(/Hermes Workspace/g, "Steward Workspace");
    }
  }
  function addAvatarStyles() {
    if (document.getElementById('steward-avatar-style')) return;
    const style = document.createElement('style');
    style.id = 'steward-avatar-style';
    style.textContent = '[data-steward-avatar="true"]{display:block!important;object-fit:cover!important;object-position:center!important;border-radius:8px!important;flex:0 0 auto!important;}';
    document.head.append(style);
  }
  function applyWorkspaceAvatar() {
    const profileButtons = Array.from(document.querySelectorAll('button'))
      .filter((button) => textOf(button).includes('User'));
    const profileButtonSet = new Set(profileButtons);
    document.querySelectorAll('img[data-steward-avatar="true"]').forEach((image) => {
      if (!image.closest('button') || !profileButtonSet.has(image.closest('button'))) image.remove();
    });
    for (const button of profileButtons) {
      if (button.dataset.stewardAvatarButton === 'true') continue;
      const current = button.querySelector('img[data-steward-avatar="true"], svg[viewBox="0 0 100 100"], svg.shrink-0');
      if (!current) continue;
      const rect = current.getBoundingClientRect?.();
      const size = Math.max(24, Math.min(56, Math.round(Math.max(rect?.width || 0, rect?.height || 0) || 28)));
      const image = document.createElement('img');
      image.src = avatarUrl;
      image.alt = 'User';
      image.dataset.stewardAvatar = 'true';
      image.decoding = 'async';
      image.style.width = size + 'px';
      image.style.height = size + 'px';
      image.style.minWidth = size + 'px';
      image.style.maxWidth = size + 'px';
      image.style.minHeight = size + 'px';
      image.style.maxHeight = size + 'px';
      current.replaceWith(image);
      button.dataset.stewardAvatarButton = 'true';
    }
  }
  function findMainReference(sidebar) {
    return interactiveItems(sidebar).find((node) => /^Swarm\\b/.test(textOf(node)))
      || interactiveItems(sidebar).find((node) => /^Dashboard\\b/.test(textOf(node)))
      || interactiveItems(sidebar).find((node) => /Dashboard|Chat|Files|Terminal|Kanban/.test(textOf(node)));
  }
  function addProjectsLink() {
    const sidebar = Array.from(document.querySelectorAll('aside, nav, [class*="sidebar"], [class*="Sidebar"]'))
      .find((node) => /Dashboard|Chat|Files|Terminal|Kanban|HermesWorld/.test(node.textContent || ''));
    if (!sidebar) return;
    removeHermesWorld(sidebar);
    if (document.querySelector('[data-hermes-projects-link="true"]')) return;
    const reference = findMainReference(sidebar);
    if (!reference || !reference.parentElement) return;
    const link = reference.cloneNode(true);
    link.querySelectorAll('[data-state], [aria-current]').forEach((node) => {
      node.removeAttribute('data-state');
      node.removeAttribute('aria-current');
    });
    link.href = href;
    link.onclick = (event) => {
      event.preventDefault();
      window.location.assign(href);
    };
    link.dataset.hermesProjectsLink = 'true';
    link.setAttribute('aria-label', 'Projects');
    link.setAttribute('role', 'link');
    const svg = link.querySelector('svg');
    if (svg) svg.outerHTML = projectIcon;
    else link.insertAdjacentHTML('afterbegin', projectIcon);
    replaceLabel(link, 'Projects');
    link.style.textDecoration = 'none';
    reference.parentElement.insertBefore(link, reference.nextSibling);
  }
  function applyWorkspaceTweaks() {
    renameWorkspaceUser();
    addAvatarStyles();
    applyWorkspaceAvatar();
    addProjectsLink();
  }
  const observer = new MutationObserver(applyWorkspaceTweaks);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  window.addEventListener('load', applyWorkspaceTweaks);
  window.addEventListener('popstate', applyWorkspaceTweaks);
  setInterval(applyWorkspaceTweaks, 2500);
  applyWorkspaceTweaks();
})();`;
  writeFileSync(file, source);
  console.log(`Injected Projects link into ${mainFile}`);
} else {
  console.log('Projects link already injected.');
}

const patchStats = new Map();

function occurrences(contents, needle) {
  return contents.split(needle).length - 1;
}

function recordPatch(description, state, filePath) {
  const entries = patchStats.get(description) || [];
  entries.push({ state, file: filePath });
  patchStats.set(description, entries);
}

function patchFile(filePath, replacements) {
  let contents = readFileSync(filePath, 'utf8');
  let changed = false;
  for (const { from, to, description } of replacements) {
    const afterCount = occurrences(contents, to);
    const beforeCount = occurrences(contents, from);
    if (afterCount > 1 || beforeCount > 1) {
      throw new Error(`Ambiguous Hermes patch "${description}" in ${filePath}: before=${beforeCount}, after=${afterCount}.`);
    }
    if (afterCount === 1) {
      recordPatch(description, 'already-applied', filePath);
      continue;
    }
    if (beforeCount === 0) continue;
    contents = contents.replace(from, to);
    recordPatch(description, 'applied', filePath);
    changed = true;
  }
  if (changed) {
    writeFileSync(filePath, contents);
    console.log(`Patched Hermes bundle ${filePath}`);
  }
}

function patchTerminalWorkspaceBundles() {
  const bundleDirs = [
    '/app/dist/client/assets',
    '/app/dist/server/assets',
  ].filter((dir) => existsSync(dir));

  for (const dir of bundleDirs) {
    for (const name of readdirSync(dir)) {
      if (!/^terminal-workspace-.*\.js$/.test(name)) continue;
      const target = join(dir, name);
      patchFile(target, [
        {
          description: 'readable xterm open/focus refresh',
          from: `terminal.open(container);
      fitAddon.fit();
      terminal.onData(function onData(data) {`,
          to: `terminal.open(container);
      fitAddon.fit();
      const stewardTerminalKick = () => {
        try { fitAddon.fit(); } catch {}
        try { terminal.refresh(0, Math.max(0, terminal.rows - 1)); } catch {}
      };
      [0, 50, 150, 350].forEach((delay) => window.setTimeout(stewardTerminalKick, delay));
      terminal.onData(function onData(data) {`,
        },
        {
          description: 'readable xterm buffered write refresh',
          from: `          terminal.write(chunk);
        }
      }`,
          to: `          terminal.write(chunk);
          try { terminal.refresh(0, Math.max(0, terminal.rows - 1)); } catch {}
        }
      }`,
        },
        {
          description: 'minified xterm open/focus refresh',
          from: `r.open(t),m.fit(),r.onData(function(S){`,
          to: `r.open(t),m.fit();const __stewardTerminalKick=()=>{try{m.fit()}catch{}try{r.refresh(0,Math.max(0,r.rows-1))}catch{}};[0,50,150,350].forEach(S=>window.setTimeout(__stewardTerminalKick,S));r.onData(function(S){`,
        },
        {
          description: 'minified xterm buffered write refresh',
          from: `t.write(y)}}function ke`,
          to: `t.write(y);try{t.refresh(0,Math.max(0,t.rows-1))}catch{}}}function ke`,
        },
      ]);
    }
  }
}

function patchFilesWorkspaceBundles() {
  const bundleDirs = [
    '/app/dist/client/assets',
    '/app/dist/server/assets',
  ].filter((dir) => existsSync(dir));

  for (const dir of bundleDirs) {
    for (const name of readdirSync(dir)) {
      if (!/\.js$/.test(name)) continue;
      const target = join(dir, name);
      patchFile(target, [
        {
          description: 'expanded files tree for cloned project repos',
          from: '/api/files?action=list&maxDepth=5&maxEntries=2500',
          to: '/api/files?action=list&maxDepth=10&maxEntries=50000',
        },
        {
          description: 'allow files API to traverse cloned project repo contents',
          from: 'const MAX_DIRECTORY_DEPTH = 3;',
          to: 'const MAX_DIRECTORY_DEPTH = 10;',
        },
        {
          description: 'allow minified files API to traverse cloned project repo contents',
          from: 'const v$=3;',
          to: 'const v$=10;',
        },
      ]);
    }
  }
}

patchTerminalWorkspaceBundles();
patchFilesWorkspaceBundles();

const requiredPatchGroups = [
  {
    name: 'terminal startup refresh',
    descriptions: ['readable xterm open/focus refresh', 'minified xterm open/focus refresh'],
  },
  {
    name: 'terminal buffered-write refresh',
    descriptions: ['readable xterm buffered write refresh', 'minified xterm buffered write refresh'],
  },
  {
    name: 'expanded files tree request',
    descriptions: ['expanded files tree for cloned project repos'],
  },
  {
    name: 'expanded files API depth',
    descriptions: [
      'allow files API to traverse cloned project repo contents',
      'allow minified files API to traverse cloned project repo contents',
    ],
  },
];

const groups = requiredPatchGroups.map((group) => {
  const matches = group.descriptions.flatMap((description) => patchStats.get(description) || []);
  if (matches.length === 0) {
    throw new Error(
      `Hermes compatibility gate failed: no recognized pattern for ${group.name}. ` +
      'Review the new upstream bundle and update inject-projects-link.mjs deliberately.',
    );
  }
  return { name: group.name, matches };
});

const report = {
  ok: true,
  mainBundle: mainFile,
  projectsLinkMarker: marker,
  groups,
};
writeFileSync('/app/steward-patch-report.json', `${JSON.stringify(report, null, 2)}\n`);
console.log(`Hermes compatibility patches verified: ${groups.map((group) => group.name).join(', ')}`);
