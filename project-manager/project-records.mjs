// Saved identity is independent of display name and repository ownership.
export function slugify(value) {
  return String(value || '').trim().toLowerCase().replace(/['"]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}
function repoOwner(repo) { return String(repo || '').split('/')[0] || ''; }
export function projectKey(project) { return project.id || slugify(project.name); }
export function projectIdentity(project) {
  const repos = [...new Set(Object.values(project.repos || {}).map(repo =>
    String(repo).trim().replace(/\.git$/i, '').toLowerCase()))].sort();
  return repos.length ? JSON.stringify([String(project.name || '').trim().toLowerCase(), repos]) : null;
}

// Keep the oldest identity (and its automation settings). Fold only exact
// repository-set duplicates with compatible health links; never merge by name.
export function consolidateProjects(projects) {
  const groups = new Map();
  for (const project of projects) {
    const identity = projectIdentity(project) || Symbol();
    if (!groups.has(identity)) groups.set(identity, []);
    groups.get(identity).push(project);
  }
  const replacements = new Map();
  const removed = new Set();
  for (const group of groups.values()) {
    const links = new Set(group.filter(p => Object.hasOwn(p, 'incidentHubProjectId')).map(p => p.incidentHubProjectId));
    if (group.length < 2 || links.size > 1) continue;
    const merged = { ...group[0] };
    merged.id = projectKey(group[0]);
    if (links.size) merged.incidentHubProjectId = [...links][0];
    replacements.set(group[0], merged);
    group.slice(1).forEach(p => removed.add(p));
  }
  return projects.filter(p => !removed.has(p)).map(p => replacements.get(p) || p);
}

export function normalizeProject(project) {
  const name = String(project.name || '').trim();
  if (!name) throw new Error('Project name is required.');
  const repos = project.repos && typeof project.repos === 'object' ? project.repos : {};
  const cleanRepos = Object.fromEntries(
    Object.entries(repos)
      .map(([label, repo]) => [slugify(label) || 'repo', String(repo || '').trim()])
      .filter(([, repo]) => /^[^/\s]+\/[^/\s]+$/.test(repo)),
  );
  if (!Object.keys(cleanRepos).length) throw new Error('Select at least one GitHub repository.');
  const repoOrganizations = [...new Set(Object.values(cleanRepos).map(repoOwner).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const providedOrganizations = Array.isArray(project.organizations)
    ? project.organizations.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const organizations = [...new Set([...providedOrganizations, ...repoOrganizations])].sort((a, b) => a.localeCompare(b));
  const organization = String(project.organization || '').trim() || (organizations.length === 1 ? organizations[0] : '');
  const generatedOwnerId = organization || organizations.join('-');
  const generatedId = generatedOwnerId ? `${generatedOwnerId}-${name}` : name;
  const incidentHubProjectId = String(project.incidentHubProjectId || '').trim();
  if (incidentHubProjectId && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(incidentHubProjectId)) {
    throw new Error('Invalid Incident Hub project ID.');
  }
  return {
    id: slugify(project.id || generatedId),
    name,
    ...(organization ? { organization } : {}),
    ...(organizations.length ? { organizations } : {}),
    enabled: project.enabled !== false,
    repos: cleanRepos,
    ...(Object.hasOwn(project, 'incidentHubProjectId') ? { incidentHubProjectId } : {}),
    plannerModel: project.plannerModel || process.env.STEWARD_MODEL_LARGE || process.env.STEWARD_MODEL || '',
    executorModel: project.executorModel || process.env.STEWARD_MODEL || '',
    utilityModel: project.utilityModel || process.env.STEWARD_MODEL_SMALL || process.env.STEWARD_MODEL || '',
  };
}


export function saveProject(records, input) {
  const projects = consolidateProjects(records);
  let existing;
  if (input.id) {
    const original = records.find(p => projectKey(p) === input.id);
    if (!original) throw new Error('Project no longer exists. Refresh and try again.');
    existing = projects.find(p => projectKey(p) === input.id)
      || projects.find(p => projectIdentity(p) === projectIdentity(original));
  } else {
    const identity = projectIdentity(input);
    const matches = projects.filter(p => identity && projectIdentity(p) === identity);
    if (matches.length > 1) throw new Error('Multiple projects match. Edit a specific project to choose its health source.');
    existing = matches[0];
  }
  const project = { ...existing, ...normalizeProject({ ...existing, ...input, ...(existing ? { id: projectKey(existing) } : {}) }) };
  // Keep the clone directory stable for legacy records without owner metadata.
  if (existing) {
    for (const field of ['organization', 'organizations']) {
      if (Object.hasOwn(existing, field)) project[field] = existing[field];
      else delete project[field];
    }
  }
  if (!existing && projects.some(p => projectKey(p) === project.id)) {
    throw new Error('A project with this name and owner already exists. Edit that project or choose another name.');
  }
  const next = existing ? projects.map(p => p === existing ? project : p) : [...projects, project];
  return { project, projects: consolidateProjects(next) };
}
