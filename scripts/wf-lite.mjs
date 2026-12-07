#!/usr/bin/env node
// wf-lite: a lightweight milestone workflow. Zero dependencies, Node >= 22.
// Self-contained: every command except `adopt` runs the same when this file is copied to scripts/wf-lite.mjs.
// `adopt` also needs the templates directory next to bin/ (lite/templates), so run it from the wf-lite source.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const TEMPLATES = path.resolve(path.dirname(SELF), '..', 'templates');
const STATE = '.wf-lite';
const CONFIG = 'wf-lite.json';
const PLAN = 'PLAN.md';
const OLD_CI = path.join('.github', 'workflows', 'wf-ci.yml');
// Files adopt writes and restore puts back. ENTRY files that did not exist before adopt are removed by every restore;
// the other Lite files only by restore --all.
const ENTRY = ['AGENTS.md', 'CLAUDE.md'];
const MANAGED = [...ENTRY, '.agents/skills/workflow-lite/SKILL.md', '.claude/agents/milestone-reviewer.md', '.claude/agents/task-reviewer.md', '.claude/agents/trial-walker.md', 'scripts/wf-lite.mjs', '.github/workflows/wf-lite-status.yml'];
// Written into wf-lite.json by adopt. A config without one of these keys keeps the older behaviour for that feature,
// so a project that only refreshes scripts/wf-lite.mjs changes nothing until it adds the key.
const DEFAULTS = {
  // A fresh-context review of finished tasks between milestone gates: due once a task is ticked and
  // every_tasks tasks, max_lines changed lines or a file under risk_paths have gone unreviewed.
  task_review: { every_tasks: 3, max_lines: 300, risk_paths: ['**/migrations/**', '*.sql'] },
  // A check or verdict still stands at HEAD when only these changed since it: files matching paths (by default
  // Markdown at the root and under docs/, not content or agent files elsewhere), and package manifests whose only
  // change is the version field.
  trivial: { paths: ['/*.md', 'docs/**/*.md'], version_bumps: true },
  // done writes the gate record and the completed plan to history_dir/<milestone>.md and leaves a stub in PLAN.md.
  history_dir: 'docs/history',
  history_screenshots: 4,
  archive_resolved_decisions: true,
  // status warns when the active milestone's change since its base passes this many lines.
  milestone_size: { warn_lines: 3000 },
};
const UI_DEPS = ['playwright', '@playwright/test', 'vite', 'next', 'react', 'vue', 'svelte', 'astro', 'electron'];

class UsageError extends Error {}
const fail = msg => { throw new UsageError(msg); };

// ---------- small helpers ----------

function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [key, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (!(key in spec)) fail(`unknown option --${key}`);
    if (spec[key] === 'bool') out[key] = true;
    else {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith('--')) fail(`--${key} needs a value`);
      out[key] = v;
    }
  }
  return out;
}

const exists = p => fs.existsSync(p);
const readText = p => fs.readFileSync(p, 'utf8');
const readJson = (p, fallback = null) => { try { return JSON.parse(readText(p)); } catch { return fallback; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const writeText = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const now = () => new Date().toISOString();

function git(repo, args, { allowFail = false, env } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) });
  if (r.status !== 0) { if (allowFail) return null; fail(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`); }
  return r.stdout;
}
const headSha = repo => git(repo, ['rev-parse', 'HEAD'], { allowFail: true })?.trim() || null;
const headTree = repo => git(repo, ['rev-parse', 'HEAD^{tree}'], { allowFail: true })?.trim() || null;
// The tree the working directory would commit as with `git add -A` (ignored files left out), built in a throwaway
// index so the real one is untouched. A check records it, so a check run before its commit counts for that commit.
function worktreeTree(repo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-lite-index-'));
  try {
    const index = path.join(dir, 'index');
    const env = { GIT_INDEX_FILE: index };
    // Start from the real index: it keeps git's stat cache (no re-hashing every file) and its skip-worktree and
    // assume-unchanged bits, so a clean `git status` gives HEAD's tree here too.
    const real = git(repo, ['rev-parse', '--git-path', 'index'], { allowFail: true })?.trim();
    if (real && exists(path.resolve(repo, real))) {
      const src = path.resolve(repo, real);
      fs.copyFileSync(src, index);
      // Keep the index's own mtime (rounded down): git's racy-clean check compares files against it, and a newer
      // copy would let a same-size edit made in the index's second pass as unchanged.
      const st = fs.statSync(src);
      fs.utimesSync(index, st.atime, new Date(Math.floor(st.mtimeMs / 1000) * 1000 - 1000));
    }
    else if (headSha(repo)) git(repo, ['read-tree', 'HEAD'], { allowFail: true, env });
    if (git(repo, ['add', '-A'], { allowFail: true, env }) === null) return null;
    return git(repo, ['write-tree'], { allowFail: true, env })?.trim() || null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const branchName = repo => git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true })?.trim() || null;
function dirtyFiles(repo) {
  const out = git(repo, ['status', '--porcelain'], { allowFail: true }) ?? '';
  return out.split('\n').filter(Boolean).map(l => l.slice(3)).filter(f => !f.startsWith(`${STATE}/`) && f !== `${STATE}`);
}

function repoRoot(dir) {
  const d = path.resolve(dir ?? process.cwd());
  if (!exists(d)) fail(`no such directory: ${d}`);
  return git(d, ['rev-parse', '--show-toplevel'], { allowFail: true })?.trim() || d;
}

const isCommit = (repo, sha) => !!sha && git(repo, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true }) !== null;
const isAncestor = (repo, a, b) => git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null;

// Globs: "*" and "?" stay within a path segment, "**" crosses them. A pattern without "/" matches the file's name
// anywhere (as in .gitignore); one with "/" matches the path from the repository root.
function globRe(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
const matchesAny = (file, patterns) => (Array.isArray(patterns) ? patterns : []).some(p =>
  p.includes('/') ? globRe(p.replace(/^\//, '')).test(file) : globRe(p).test(path.posix.basename(file)));

// Paths the workflow writes itself: PLAN.md, wf-lite.json and the history directory.
const historyDir = cfg => (cfg?.history_dir ? path.posix.normalize(String(cfg.history_dir).replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '') : null);
const ownPath = (cfg, f) => f === PLAN || f === CONFIG || (!!historyDir(cfg) && (f + '/').startsWith(`${historyDir(cfg)}/`));
// The same, as pathspecs that leave the history directory out of a packet's diff.
const productSpec = cfg => (historyDir(cfg) ? ['--', '.', `:(exclude)${historyDir(cfg)}`] : []);

// Lines added plus deleted between two commits, leaving out the workflow's own files.
function changedLines(repo, cfg, from, to = 'HEAD') {
  const out = git(repo, ['diff', '--numstat', '--no-renames', from, to], { allowFail: true }) ?? '';
  let lines = 0; const files = [];
  for (const l of out.split('\n').filter(Boolean)) {
    const [add, del, f] = l.split('\t');
    if (ownPath(cfg, f)) continue;
    files.push(f); lines += (Number(add) || 0) + (Number(del) || 0);
  }
  return { lines, files };
}

const VERSION_FILES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json']);
function versionOnlyChange(repo, from, file) {
  const at = rev => { const t = git(repo, ['show', `${rev}:${file}`], { allowFail: true }); try { return t === null ? undefined : JSON.parse(t); } catch { return undefined; } };
  const strip = j => { const c = structuredClone(j); if (c && typeof c === 'object') { delete c.version; if (c.packages?.['']) delete c.packages[''].version; } return c; };
  const a = at(from); const b = at('HEAD');
  return a !== undefined && b !== undefined && JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

// Does something recorded at `ref` (a commit, or the tree a check ran on) still stand for HEAD? Yes at HEAD or
// HEAD's tree, and (with cfg.trivial) when every file changed since is trivial. Returns { carried, files } or null.
function standsAtHead(repo, cfg, ref) {
  const head = headSha(repo);
  if (!ref || !head) return null;
  if (ref === head || ref === headTree(repo)) return { carried: false, files: [] };
  const t = cfg.trivial;
  if (!t || git(repo, ['cat-file', '-e', ref], { allowFail: true }) === null) return null;
  const out = git(repo, ['diff', '--name-only', '--no-renames', ref, 'HEAD'], { allowFail: true });
  if (out === null) return null;
  const files = out.split('\n').filter(Boolean);
  const trivial = f => matchesAny(f, t.paths) || (t.version_bumps && VERSION_FILES.has(path.posix.basename(f)) && versionOnlyChange(repo, ref, f));
  return files.every(trivial) ? { carried: true, files } : null;
}

// .wf-lite/gate-log.jsonl: every full check and every recorded verdict since the milestone began, for the gate record.
const GATE_LOG = 'gate-log.jsonl';
function logGate(repo, entry) {
  const p = path.join(repo, STATE, GATE_LOG);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify({ at: now(), ...entry }) + '\n');
}
function readGateLog(repo) {
  const p = path.join(repo, STATE, GATE_LOG);
  if (!exists(p)) return [];
  return readText(p).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function loadConfig(repo) {
  const c = readJson(path.join(repo, CONFIG));
  if (!c) fail(`${CONFIG} not found in ${repo}: run \`wf-lite adopt --project ${repo}\` first`);
  c.checks ??= {}; c.checks.fast ??= []; c.checks.full ??= [];
  c.walk ??= { enabled: false };
  return c;
}

// ---------- PLAN.md ----------
// Level-2 sections ("## Active Milestone", "## Upcoming Milestones", "## Completed Milestones", "## Decisions");
// milestones are "### " blocks inside the milestone sections; tasks are "- [ ]" / "- [x]" lines inside a milestone block.

function splitSections(text) {
  const lines = text.split('\n');
  const sections = [{ heading: null, lines: [] }];
  for (const line of lines) {
    if (/^## /.test(line)) sections.push({ heading: line.slice(3).trim(), lines: [line] });
    else sections.at(-1).lines.push(line);
  }
  return sections;
}
const joinSections = sections => sections.map(s => s.lines.join('\n')).join('\n');
const findSection = (sections, name) => sections.find(s => s.heading && s.heading.toLowerCase() === name.toLowerCase());

// Returns { head: [...lines before the first ### ], blocks: [[...lines]] } for a section's body (heading line excluded).
function splitBlocks(lines) {
  const head = []; const blocks = [];
  for (const line of lines) {
    if (/^### /.test(line)) blocks.push([line]);
    else if (blocks.length) blocks.at(-1).push(line);
    else head.push(line);
  }
  return { head, blocks };
}

function parseMilestone(blockLines) {
  if (!blockLines?.length) return null;
  const title = blockLines[0].replace(/^###\s+/, '').trim();
  const tasks = []; const acceptance = [];
  let mode = null; let completed = null; let archived = null; const info = {};
  for (const line of blockLines.slice(1)) {
    const c = line.match(/^Completed:\s*(.+)$/);
    if (c) { completed = c[1].trim(); mode = null; continue; }
    const ar = line.match(/^Archived:\s*(.+?)(?:\s+\((\d+) of (\d+) tasks?\))?\s*$/);
    if (ar) { archived = { path: ar[1], done: Number(ar[2] ?? 0), total: Number(ar[3] ?? 0) }; mode = null; continue; }
    const f = line.match(/^(Outcome|Measure|Imported status):\s*(.+)$/);
    if (f) { info[f[1].toLowerCase().replace(' ', '_')] = f[2].trim(); mode = null; continue; }
    const t = line.match(/^\s*- \[( |x|X)\]\s+(.*)$/);
    if (t) { tasks.push({ done: t[1] !== ' ', text: t[2].trim() }); continue; }
    if (/^\s*acceptance\s*:/i.test(line)) { mode = 'acc'; continue; }
    if (/^\s*tasks\s*:/i.test(line)) { mode = 'tasks'; continue; }
    if (/^\S[^:]*:\s*/.test(line) && !/^\s*-/.test(line)) { mode = null; continue; }
    const item = line.match(/^\s*- (.*)$/);
    if (item && mode === 'acc') acceptance.push(item[1].trim());
  }
  return { title, tasks, acceptance, completed, archived, outcome: info.outcome ?? null, measure: info.measure ?? null, imported_status: info.imported_status ?? null, text: blockLines.join('\n').trim() };
}

function readPlan(repo) {
  const p = path.join(repo, PLAN);
  return exists(p) ? planFromText(readText(p)) : null;
}

function planFromText(text) {
  const sections = splitSections(text);
  const blocksOf = name => { const s = findSection(sections, name); return s ? splitBlocks(s.lines.slice(1)).blocks : []; };
  const decisions = { open: [], resolved: [] };
  const dec = findSection(sections, 'Decisions');
  if (dec) {
    let bucket = null;
    for (const line of dec.lines.slice(1)) {
      const h = line.match(/^###\s+(.*)$/);
      if (h) { bucket = /^open/i.test(h[1].trim()) ? 'open' : /^resolved/i.test(h[1].trim()) ? 'resolved' : null; continue; }
      const item = line.match(/^- (.+)$/);
      if (item && bucket) decisions[bucket].push(item[1].trim());
    }
  }
  const measure = sections[0].lines.map(l => l.match(/^Measure:\s*(.+)$/)?.[1]).find(Boolean) ?? null;
  return {
    measure,
    decisions,
    active: parseMilestone(blocksOf('Active Milestone')[0]),
    upcoming: blocksOf('Upcoming Milestones').map(parseMilestone),
    completed: blocksOf('Completed Milestones').map(parseMilestone),
  };
}

// ---------- docs/workflow import ----------

function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: text };
  const data = {}; let listKey = null;
  for (const raw of m[1].split('\n')) {
    const item = raw.match(/^\s+-\s+(.*)$/);
    if (item && listKey) { data[listKey].push(unquote(item[1])); continue; }
    const kv = raw.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv; listKey = null;
    if (v === '') { data[k] = []; listKey = k; }
    else if (/^\[.*\]$/.test(v)) data[k] = v.slice(1, -1).split(',').map(s => unquote(s.trim())).filter(Boolean);
    else data[k] = unquote(v);
  }
  return { data, body: m[2] };
}
const unquote = s => s.replace(/^(['"])(.*)\1$/, '$2');
const scalar = v => (Array.isArray(v) ? (v.length ? v.join(', ') : '') : (v ?? '')).toString().trim();
const list = v => (Array.isArray(v) ? v : v ? [v] : []);

function readRecords(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => {
    const { data, body } = parseFrontmatter(readText(path.join(dir, f)));
    const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
    return { ...data, id: scalar(data.id) || path.basename(f, '.md'), heading };
  });
}

const titleOf = (rec, field) => {
  const h = rec.heading?.replace(new RegExp(`^${rec.id}\\s*[—-]\\s*`), '').trim();
  const placeholder = !h || /^(title|question|coherent journey)/i.test(h);
  return scalar(rec[field]) || (placeholder ? '' : h) || rec.id;
};

function acceptanceIndex(file) {
  const j = readJson(file);
  const entries = Array.isArray(j) ? j : Array.isArray(j?.examples) ? j.examples
    : j && typeof j === 'object' ? Object.entries(j).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)).map(([id, v]) => ({ id, ...v })) : [];
  const map = new Map();
  for (const e of entries) if (e?.id) map.set(e.id, e);
  return map;
}

function describeAcceptance(id, entry) {
  if (!entry) return id;
  const words = entry.description || entry.title || entry.scenario || entry.expected || entry.requirement || '';
  const method = entry.method ? ` (${entry.method})` : '';
  return `${id}: ${words}${method}`.replace(/:\s*$/, '');
}

const DONE_MILESTONE = new Set(['accepted', 'released']);
const ACTIVE_ORDER = ['active', 'verified', 'blocked', 'authorised', 'authorized', 'draft'];

function importWorkflow(project) {
  const wf = path.join(project, 'docs', 'workflow');
  const cfg = readJson(path.join(wf, 'config.json'), {});
  const acc = acceptanceIndex(path.join(wf, 'acceptance.json'));
  const tasks = readRecords(path.join(wf, 'tasks'));
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const milestones = readRecords(path.join(wf, 'milestones')).map(m => {
    const ids = [...new Set([...list(m.tasks), ...tasks.filter(t => scalar(t.milestone) === m.id).map(t => t.id)])];
    return {
      id: m.id,
      title: titleOf(m, 'client_title') === m.id ? (scalar(m.outcome) || m.id) : titleOf(m, 'client_title'),
      status: scalar(m.status) || 'Draft',
      outcome: scalar(m.outcome),
      measure: scalar(m.measure),
      acceptance: list(m.acceptance).map(id => describeAcceptance(id, acc.get(id))),
      tasks: ids.map(id => {
        const t = taskById.get(id);
        return { id, title: t ? titleOf(t, 'title') : id, done: t ? /^done$/i.test(scalar(t.status)) : false, status: t ? scalar(t.status) : 'missing record' };
      }),
    };
  });
  const completed = milestones.filter(m => DONE_MILESTONE.has(m.status.toLowerCase()));
  const open = milestones.filter(m => !DONE_MILESTONE.has(m.status.toLowerCase()));
  open.sort((a, b) => {
    const ra = ACTIVE_ORDER.indexOf(a.status.toLowerCase()); const rb = ACTIVE_ORDER.indexOf(b.status.toLowerCase());
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
  });
  const decisions = readRecords(path.join(wf, 'decisions')).map(d => ({
    id: d.id, question: titleOf(d, 'question'), status: scalar(d.status) || 'Open',
  }));
  const profile = exists(path.join(wf, 'profile.md')) ? parseFrontmatter(readText(path.join(wf, 'profile.md'))).data : {};
  return {
    config: cfg,
    measure: scalar(profile.measure),
    active: open[0] ?? null,
    upcoming: open.slice(1),
    completed,
    openDecisions: decisions.filter(d => /^open$/i.test(d.status)),
    resolvedDecisions: decisions.filter(d => !/^open$/i.test(d.status)),
  };
}

function renderMilestone(m) {
  const out = [`### ${m.id} — ${m.title}`];
  if (m.status) out.push(`Imported status: ${m.status}`);
  if (m.outcome && m.outcome !== m.title) out.push(`Outcome: ${m.outcome}`);
  if (m.measure) out.push(`Measure: ${m.measure}`);
  out.push('', 'Acceptance:');
  out.push(...(m.acceptance.length ? m.acceptance.map(a => `- ${a}`) : ['- (none recorded)']));
  out.push('', 'Tasks:');
  out.push(...m.tasks.map(t => `- [${t.done ? 'x' : ' '}] ${t.id} — ${t.title}`));
  return out.join('\n');
}

function renderImportedPlan(imp) {
  const parts = ['# PLAN', '', 'Imported by wf-lite from `docs/workflow/` (kept as a read-only archive). This file is now the plan of record.', ''];
  if (imp.measure) parts.push(`Measure: ${imp.measure}`, '');
  parts.push('## Active Milestone', '');
  if (imp.active) parts.push(renderMilestone(imp.active), '');
  parts.push('## Upcoming Milestones', '');
  for (const m of imp.upcoming) parts.push(renderMilestone(m), '');
  parts.push('## Completed Milestones', '');
  for (const m of imp.completed) parts.push(renderMilestone(m), '');
  parts.push('## Decisions', '', '### Open', '');
  for (const d of imp.openDecisions) parts.push(`- ${d.id} — ${d.question}`);
  if (imp.openDecisions.length) parts.push('');
  parts.push('### Resolved', '');
  for (const d of imp.resolvedDecisions) parts.push(`- ${d.id} — ${d.question} (${d.status}; see docs/workflow/decisions/${d.id}.md)`);
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// ---------- package.json inference ----------

function packageManager(project) {
  if (exists(path.join(project, 'pnpm-lock.yaml'))) return 'pnpm';
  if (exists(path.join(project, 'yarn.lock'))) return 'yarn';
  if (exists(path.join(project, 'bun.lockb')) || exists(path.join(project, 'bun.lock'))) return 'bun';
  return 'npm';
}

function inferFromPackage(project) {
  const pkg = readJson(path.join(project, 'package.json'));
  if (!pkg) return { checks: { fast: [], full: [] }, run: null, pkg: null };
  const s = pkg.scripts ?? {};
  const pm = packageManager(project);
  const run = name => (pm === 'npm' && (name === 'test' || name === 'start') ? `npm ${name}` : `${pm} run ${name}`);
  const pick = names => names.filter(n => s[n]).map(run);
  const fast = [...pick(['lint']), ...pick(['typecheck', 'type-check', 'check-types', 'tsc']).slice(0, 1), ...pick(['test:unit']).length ? pick(['test:unit']) : pick(['test'])];
  const full = [...pick(['test:unit']).length ? pick(['test']) : [], ...pick(['build']), ...pick(['test:e2e', 'e2e', 'test:integration'])];
  const runCmd = s.dev ? run('dev') : s.start ? run('start') : s.preview ? run('preview') : null;
  return { checks: { fast, full }, run: runCmd, pkg, scripts: s, pm };
}

function detectWalk(project, inferred, wfConfig) {
  const pkg = inferred.pkg ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const reasons = UI_DEPS.filter(d => d in deps).map(d => `dependency ${d}`);
  const pwConfig = fs.readdirSync(project).find(f => /^playwright\.config\.(js|cjs|mjs|ts|cts|mts)$/.test(f));
  if (pwConfig) reasons.push(pwConfig);
  const s = inferred.scripts ?? {};
  for (const k of ['preview', 'dev']) if (s[k]) reasons.push(`script ${k}`);
  if (wfConfig?.acceptance_evidence === true) reasons.push('docs/workflow acceptance_evidence');
  if (!reasons.length) return { walk: { enabled: false }, reasons };
  const pm = inferred.pm ?? 'npm';
  const r = n => `${pm} run ${n}`;
  let start = null;
  if (s.preview) start = s.build ? `${r('build')} && ${r('preview')}` : r('preview');
  else if (s.start) start = s.build ? `${r('build')} && ${pm === 'npm' ? 'npm start' : r('start')}` : (pm === 'npm' ? 'npm start' : r('start'));
  else if (s.dev) start = r('dev');
  const both = `${s.preview ?? ''} ${s.start ?? ''} ${s.dev ?? ''}`;
  let port = 3000;
  if ('astro' in deps || /\bastro\b/.test(both)) port = 4321;
  else if ('vite' in deps || /\bvite\b/.test(both)) port = s.preview ? 4173 : 5173;
  else if ('next' in deps) port = 3000;
  const portFlag = both.match(/--port[ =](\d+)/);
  if (portFlag) port = Number(portFlag[1]);
  return { walk: { enabled: true, start, url: `http://localhost:${port}` }, reasons };
}

// ---------- adopt / restore ----------

function template(name) {
  const p = path.join(TEMPLATES, name);
  if (!exists(p)) fail(`template ${name} not found at ${TEMPLATES}: run adopt from the wf-lite source (lite/bin/wf-lite.mjs)`);
  return readText(p);
}

function cmdAdopt(argv) {
  const a = parseArgs(argv, { project: 'str', base: 'str', 'disable-old-ci': 'bool', force: 'bool', 'status-issue': 'str', 'roadmap-issue': 'str' });
  if (!a.project) fail('adopt needs --project DIR');
  const project = path.resolve(a.project);
  if (!exists(project)) fail(`no such directory: ${project}`);
  for (const f of [PLAN, CONFIG]) if (exists(path.join(project, f)) && !a.force) fail(`${f} already exists in ${project}; pass --force to overwrite`);

  const log = [];
  const hasWorkflow = exists(path.join(project, 'docs', 'workflow'));
  const inferred = inferFromPackage(project);
  let imp = null;
  if (hasWorkflow) imp = importWorkflow(project);
  const wfCfg = imp?.config ?? {};
  const checks = {
    fast: Array.isArray(wfCfg.checks?.fast) && wfCfg.checks.fast.length ? wfCfg.checks.fast : inferred.checks.fast,
    full: Array.isArray(wfCfg.checks?.full) && wfCfg.checks.full.length ? wfCfg.checks.full : inferred.checks.full,
  };
  const { walk, reasons } = detectWalk(project, inferred, wfCfg);
  const trusted = a.base || wfCfg.trusted_branch || 'main';
  const config = {
    version: 1,
    trusted_branch: trusted,
    checks,
    run: inferred.run,
    walk,
    milestone_base_sha: headSha(project),
    ...structuredClone(DEFAULTS),
    // Opt-in GitHub issue updates (see README, "GitHub status issue"): set to issue numbers to turn on.
    status_issue: null,
    roadmap_issue: null,
    ...(hasWorkflow ? { imported_from: 'docs/workflow' } : {}),
  };
  writeJson(path.join(project, CONFIG), config);
  log.push(`wrote ${CONFIG} (checks.fast: ${checks.fast.length}, checks.full: ${checks.full.length}, walk: ${walk.enabled ? `on — ${reasons.join(', ')}` : 'off'})`);

  if (imp) {
    writeText(path.join(project, PLAN), renderImportedPlan(imp));
    log.push(`imported docs/workflow into ${PLAN}: active ${imp.active?.id ?? 'none'}, ${imp.upcoming.length} upcoming, ${imp.completed.length} completed, ${imp.openDecisions.length} open decisions; docs/workflow/ left untouched`);
  } else {
    writeText(path.join(project, PLAN), template('PLAN.md'));
    log.push(`wrote starter ${PLAN}`);
  }

  // Back up every file adopt overwrites, once (a re-adopt with --force keeps the first backup), so restore can put it back.
  const backup = path.join(project, STATE, 'backup');
  const manifestPath = path.join(backup, 'manifest.json');
  const manifest = readJson(manifestPath, { created: now(), files: {} });
  for (const f of MANAGED) {
    const src = path.join(project, f);
    if (!(f in manifest.files)) {
      if (exists(src)) { const dst = path.join(backup, f); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); manifest.files[f] = 'backed-up'; log.push(`backed up ${f} to ${STATE}/backup/${f}`); }
      else manifest.files[f] = 'absent';
    }
  }
  writeJson(manifestPath, manifest);
  writeText(path.join(project, 'AGENTS.md'), template('AGENTS.md'));
  writeText(path.join(project, 'CLAUDE.md'), 'Read `AGENTS.md` and follow `.agents/skills/workflow-lite/SKILL.md`. The plan is `PLAN.md`; the tool is `node scripts/wf-lite.mjs`.\n');
  log.push('wrote AGENTS.md and CLAUDE.md');

  const copies = [
    ['SKILL.md', '.agents/skills/workflow-lite/SKILL.md'],
    ['milestone-reviewer.md', '.claude/agents/milestone-reviewer.md'],
    ['task-reviewer.md', '.claude/agents/task-reviewer.md'],
    ['trial-walker.md', '.claude/agents/trial-walker.md'],
  ];
  for (const [from, to] of copies) { writeText(path.join(project, to), template(from)); log.push(`wrote ${to}`); }
  const scriptDest = path.join(project, 'scripts', 'wf-lite.mjs');
  if (path.resolve(scriptDest) !== SELF) { writeText(scriptDest, readText(SELF)); fs.chmodSync(scriptDest, 0o755); }
  log.push('wrote scripts/wf-lite.mjs');

  const gi = path.join(project, '.gitignore');
  const giText = exists(gi) ? readText(gi) : '';
  if (!giText.split('\n').some(l => l.trim() === `${STATE}/` || l.trim() === STATE || l.trim() === `/${STATE}/`)) {
    writeText(gi, `${giText}${giText && !giText.endsWith('\n') ? '\n' : ''}${STATE}/\n`);
    log.push(`added ${STATE}/ to .gitignore`);
    manifest.gitignore_added ??= true;
  } else manifest.gitignore_added ??= false;
  writeJson(manifestPath, manifest);

  const oldCi = path.join(project, OLD_CI);
  if (exists(oldCi)) {
    if (a['disable-old-ci']) { fs.renameSync(oldCi, `${oldCi}.disabled`); log.push(`renamed ${OLD_CI} to ${OLD_CI}.disabled`); }
    else log.push(`WARNING: ${OLD_CI} still runs the full agent-workflow gate on every pull request; pass --disable-old-ci to rename it to wf-ci.yml.disabled`);
  }
  if (a['status-issue'] || a['roadmap-issue']) enableIssues(project, config, { status: a['status-issue'], roadmap: a['roadmap-issue'] }, log);
  if (hasWorkflow && !checks.fast.length) log.push('WARNING: no checks.fast found; add commands to wf-lite.json');
  console.log(log.map(l => `- ${l}`).join('\n'));
  console.log(`\nNext: review PLAN.md and wf-lite.json, commit, then \`node scripts/wf-lite.mjs status\`.`);
}

function cmdRestore(argv) {
  const a = parseArgs(argv, { project: 'str', all: 'bool' });
  if (!a.project) fail('restore needs --project DIR');
  const project = path.resolve(a.project);
  const backup = path.join(project, STATE, 'backup');
  const manifest = readJson(path.join(backup, 'manifest.json'));
  if (!manifest) fail(`no ${STATE}/backup/manifest.json in ${project}: nothing to restore`);
  const log = []; const kept = [];
  for (const [f, state] of Object.entries(manifest.files)) {
    const dest = path.join(project, f);
    if (state === 'backed-up') { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(backup, f), dest); log.push(`restored ${f}`); }
    else if (state === 'absent' && exists(dest)) {
      if (ENTRY.includes(f) || a.all) { fs.rmSync(dest); log.push(`removed ${f} (there was none before adopt)`); }
      else kept.push(f);
    }
  }
  if (a.all) {
    for (const dir of ['.agents/skills/workflow-lite', 'scripts']) {
      const d = path.join(project, dir);
      if (exists(d) && fs.statSync(d).isDirectory() && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    }
    const gi = path.join(project, '.gitignore');
    if (manifest.gitignore_added && exists(gi)) {
      const lines = readText(gi).split('\n').filter(l => l.trim() !== `${STATE}/`);
      const text = lines.join('\n');
      if (text.trim()) writeText(gi, text); else fs.rmSync(gi);
      log.push(`removed ${STATE}/ from .gitignore`);
    }
  }
  const disabled = path.join(project, `${OLD_CI}.disabled`);
  if (exists(disabled)) { fs.renameSync(disabled, path.join(project, OLD_CI)); log.push(`re-enabled ${OLD_CI}`); }
  console.log(log.map(l => `- ${l}`).join('\n') || '- nothing to restore');
  if (kept.length) console.log(`\nLeft in place (pass --all to remove): ${kept.join(', ')}.`);
  console.log(`\n${PLAN} and ${CONFIG} were left in place: they hold your wf-lite progress. Delete them yourself if you are leaving wf-lite${a.all ? '' : `, along with ${STATE}/`}.`);
}

// ---------- check ----------

function runCommands(repo, cmds, phase) {
  const results = [];
  for (const cmd of cmds) {
    console.log(`$ ${cmd}`);
    const t0 = Date.now();
    const r = spawnSync(cmd, { cwd: repo, shell: true, stdio: 'inherit' });
    const code = r.status ?? 1;
    results.push({ phase, cmd, code, seconds: Math.round((Date.now() - t0) / 100) / 10 });
    if (code !== 0) { console.log(`  failed with exit code ${code}`); return { results, passed: false }; }
  }
  return { results, passed: true };
}

function cmdCheck(argv) {
  const a = parseArgs(argv, { full: 'bool', repo: 'str' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  if (!cfg.checks.fast.length && !(a.full && cfg.checks.full.length)) fail(`${CONFIG} has no checks.fast; add the project's lint/type/unit commands`);
  const treeBefore = worktreeTree(repo);
  const fast = runCommands(repo, cfg.checks.fast, 'fast');
  let results = fast.results; let passed = fast.passed;
  if (passed && a.full) { const full = runCommands(repo, cfg.checks.full, 'full'); results = results.concat(full.results); passed = full.passed; }
  // The tree checked, when the commands left it as they found it (a formatter that rewrites files leaves it out).
  const tree = treeBefore && treeBefore === worktreeTree(repo) ? treeBefore : null;
  const record = { sha: headSha(repo), tree, dirty: dirtyFiles(repo).length > 0, full: !!a.full, passed, at: now(), results };
  writeJson(path.join(repo, STATE, 'last-check.json'), record);
  if (a.full) logGate(repo, { kind: 'check', full: true, passed, sha: record.sha, dirty: record.dirty });
  console.log(`\ncheck${a.full ? ' --full' : ''}: ${passed ? 'PASS' : 'FAIL'} at ${record.sha?.slice(0, 12) ?? '(no commit)'}${record.dirty ? ' (uncommitted changes)' : ''}`);
  if (!passed) process.exitCode = 1;
}

// A check counts for HEAD when it ran on exactly HEAD's tree (before or after the commit), or on a tree with only
// trivial changes since. Records from before `tree` was kept count only when clean at their commit.
function checkState(repo, cfg) {
  const c = readJson(path.join(repo, STATE, 'last-check.json'));
  const stands = c ? standsAtHead(repo, cfg, c.tree ?? (c.dirty ? null : c.sha)) : null;
  const fresh = !!stands;
  const fullNeeded = cfg.checks.full.length > 0;
  return { record: c, fresh, carried: !!stands?.carried, passedFull: fresh && c.passed && (c.full || !fullNeeded), passedFast: fresh && c.passed };
}

// A review or walk verdict counts at the HEAD where it was recorded, or with only trivial changes since.
const verdictAt = (repo, cfg, file) => {
  const v = readJson(path.join(repo, STATE, file));
  const stands = v ? standsAtHead(repo, cfg, v.sha) : null;
  return stands ? { ...v, carried: stands.carried } : null;
};
const why = cs => !cs.record ? 'no check has run' : !cs.fresh ? 'the files checked last are not the files at HEAD, and more than trivial files changed' : !cs.record.passed ? 'the last check failed' : 'the last check was not --full';

// ---------- review ----------

function cmdReview(argv) {
  const a = parseArgs(argv, { base: 'str', out: 'str', 'allow-unchecked': 'bool', record: 'str', repo: 'str', notes: 'str' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  const head = headSha(repo);
  if (!head) fail('no commits yet: commit first');
  if (a.record) {
    if (!['pass', 'changes-required'].includes(a.record)) fail('--record takes pass or changes-required');
    writeJson(path.join(repo, STATE, 'review-result.json'), { verdict: a.record, sha: head, at: now(), ...(a.notes ? { notes: a.notes } : {}) });
    logGate(repo, { kind: 'review', verdict: a.record, sha: head, ...(a.notes ? { notes: a.notes } : {}) });
    console.log(`review recorded: ${a.record} at ${head.slice(0, 12)}`);
    return;
  }
  const plan = readPlan(repo);
  if (!plan?.active) fail(`${PLAN} has no active milestone`);
  const cs = checkState(repo, cfg);
  if (!cs.passedFull && !a['allow-unchecked']) fail(`review needs a passing \`check --full\` on the files at HEAD (${why(cs)}); run it or pass --allow-unchecked`);
  const base = resolveBase(repo, cfg, a.base);
  const size = changedLines(repo, cfg, a.base ? base : planStart(repo, base));
  const taskReviews = readGateLog(repo).filter(e => e.kind === 'task-review');
  const diffStat = git(repo, ['diff', '--stat', `${base}`, 'HEAD', ...productSpec(cfg)]);
  const diff = git(repo, ['diff', `${base}`, 'HEAD', ...productSpec(cfg)]);
  const log = git(repo, ['log', '--oneline', `${base}..HEAD`], { allowFail: true }) ?? '';
  const MAX = 400_000;
  const m = plan.active;
  const checkLines = cs.record ? (cs.record.results ?? []).map(r => `- [${r.code === 0 ? 'pass' : `fail ${r.code}`}] (${r.phase}) \`${r.cmd}\` — ${r.seconds}s`) : ['- (no check recorded)'];
  const packet = [
    `# Review packet — ${m.title}`,
    '',
    `Repository HEAD: \`${head}\` · base: \`${base}\` · generated ${now()}`,
    '',
    'You are the milestone reviewer. Use this packet and the repository at HEAD only; do not ask for the implementer\'s conversation.',
    '',
    '## Acceptance criteria',
    ...(m.acceptance.length ? m.acceptance.map(x => `- ${x}`) : ['- (none listed in PLAN.md — say so as a finding)']),
    '',
    '## Tasks',
    ...m.tasks.map(t => `- [${t.done ? 'x' : ' '}] ${t.text}`),
    '',
    `## Checks${cs.record ? ` (${cs.record.passed ? 'PASS' : 'FAIL'}${cs.record.full ? ', full' : ', fast only'} at \`${(cs.record.sha ?? '').slice(0, 12)}\`${!cs.fresh ? ', NOT at HEAD' : cs.carried ? ', only trivial changes since' : ''})` : ''}`,
    ...checkLines,
    '',
    `## Size: ${size.lines} changed lines in ${size.files.length} files${cfg.milestone_size?.warn_lines && size.lines > cfg.milestone_size.warn_lines ? ` (over the ${cfg.milestone_size.warn_lines}-line warning: read it in task-sized parts)` : ''}`,
    '',
    '## Task reviews this milestone',
    ...(taskReviews.length
      ? [...taskReviews.map(e => `- ${e.verdict} at \`${(e.sha ?? '').slice(0, 12)}\` (from \`${(e.base ?? '').slice(0, 12)}\`)${e.notes ? `: ${e.notes}` : ''}`),
        '', 'These covered parts of the diff one task group at a time. Still judge the whole milestone: acceptance fit, how the tasks work together, and anything a part-by-part review cannot see.']
      : ['- none recorded']),
    '',
    '## Commits',
    '```', log.trim() || '(none)', '```',
    '',
    '## Diff stat',
    '```', diffStat.trim() || '(no changes)', '```',
    '',
    '## Diff',
    '```diff', diff.length > MAX ? `${diff.slice(0, MAX)}\n… diff truncated at ${MAX} characters; read the rest with git diff ${base} HEAD` : diff.trimEnd(), '```',
    '',
    '## Verdict',
    'Report findings by severity with file:line. End with exactly one line: `VERDICT: pass` or `VERDICT: changes-required`.',
    `The coordinator records it with \`node scripts/wf-lite.mjs review --record pass|changes-required\`.`,
    '',
  ].join('\n');
  const out = path.resolve(repo, a.out ?? path.join(STATE, 'review-packet.md'));
  writeText(out, packet);
  console.log(`wrote ${path.relative(repo, out)} (${diff.length} diff characters against ${base}).\nLaunch the milestone-reviewer agent in a fresh context with only that file.`);
}

function resolveBase(repo, cfg, explicit) {
  if (explicit) {
    const mb = git(repo, ['merge-base', explicit, 'HEAD'], { allowFail: true })?.trim();
    if (!mb) fail(`cannot find a merge base between ${explicit} and HEAD`);
    return mb;
  }
  if (cfg.milestone_base_sha && git(repo, ['cat-file', '-e', `${cfg.milestone_base_sha}^{commit}`], { allowFail: true }) !== null) return cfg.milestone_base_sha;
  // No base recorded (adopt ran before the first commit): the milestone starts where PLAN.md was added. A base that
  // is set but not in this clone (a squash-merged milestone branch) falls through to the merge base, as before.
  if (!cfg.milestone_base_sha) {
    const added = git(repo, ['log', '--diff-filter=A', '--format=%H', '--reverse', 'HEAD', '--', PLAN], { allowFail: true })?.trim().split('\n')[0];
    if (added) return added;
  }
  const mb = git(repo, ['merge-base', cfg.trusted_branch || 'main', 'HEAD'], { allowFail: true })?.trim();
  if (mb) return mb;
  return git(repo, ['rev-list', '--max-parents=0', 'HEAD']).trim().split('\n')[0];
}

// Right after adopt, milestone_base_sha predates PLAN.md. Start from the commit that added PLAN.md, so the adopted
// files, tasks imported as done and decisions already in the plan do not count as this milestone's work.
function planStart(repo, base) {
  if (!base || git(repo, ['cat-file', '-e', `${base}:${PLAN}`], { allowFail: true }) !== null) return base;
  const added = git(repo, ['log', '--diff-filter=A', '--format=%H', '--reverse', `${base}..HEAD`, '--', PLAN], { allowFail: true })?.trim().split('\n')[0];
  return added || base;
}

// ---------- task review ----------
// A fresh-context review of the tasks finished since the last passing task review (or the milestone's start), so
// most bugs are found while the change is small, not at the milestone gate. State in .wf-lite/task-review.json:
// { reviewed_sha: last passing review, last: the latest record }.

const TASK_REVIEW = 'task-review.json';

function taskReviewBase(repo, cfg) {
  const st = readJson(path.join(repo, STATE, TASK_REVIEW));
  const ms = resolveBase(repo, cfg);
  const r = st?.reviewed_sha;
  if (r && isCommit(repo, r) && isAncestor(repo, r, 'HEAD') && isAncestor(repo, ms, r)) return r;
  return planStart(repo, ms);
}

// Active-milestone tasks ticked at HEAD that were not ticked in the same milestone (matched by title) at `rev`.
function tasksTickedSince(repo, rev, m) {
  const text = git(repo, ['show', `${rev}:${PLAN}`], { allowFail: true });
  const then = text === null ? null : planFromText(text);
  const same = then && [then.active, ...then.upcoming, ...then.completed].find(x => x?.title === m.title);
  const before = new Set((same?.tasks ?? []).filter(t => t.done).map(t => t.text));
  return m.tasks.filter(t => t.done && !before.has(t.text));
}

// Has an open task been added to the active milestone since `rev` (e.g. one per review finding)?
function openTasksAddedSince(repo, rev, m) {
  const text = git(repo, ['show', `${rev}:${PLAN}`], { allowFail: true });
  const then = text === null ? null : planFromText(text);
  const same = then && [then.active, ...then.upcoming, ...then.completed].find(x => x?.title === m.title);
  const before = new Set((same?.tasks ?? []).map(t => t.text));
  return m.tasks.some(t => !t.done && !before.has(t.text));
}

function taskReviewState(repo, cfg, m) {
  const tr = cfg.task_review;
  if (!tr || !m) return null;
  const base = taskReviewBase(repo, cfg);
  const last = readJson(path.join(repo, STATE, TASK_REVIEW))?.last ?? null;
  const ticked = tasksTickedSince(repo, base, m);
  const { lines, files } = changedLines(repo, cfg, base);
  const risky = files.filter(f => matchesAny(f, tr.risk_paths));
  const reasons = [];
  if (ticked.length >= (tr.every_tasks ?? 3)) reasons.push(`${ticked.length} task(s) since the last task review`);
  if (lines >= (tr.max_lines ?? 300)) reasons.push(`${lines} changed lines`);
  if (risky.length) reasons.push(`risk paths changed: ${risky.slice(0, 3).join(', ')}${risky.length > 3 ? ', …' : ''}`);
  // After changes-required, wait for the finding tasks: due again only once a task is ticked after that record.
  const awaitingFixes = last?.verdict === 'changes-required' && isCommit(repo, last.sha) && tasksTickedSince(repo, last.sha, m).length === 0;
  return { base, ticked, lines, files, risky, reasons, last, awaitingFixes, due: !awaitingFixes && ticked.length > 0 && reasons.length > 0 };
}

function cmdTaskReview(argv) {
  const a = parseArgs(argv, { out: 'str', 'allow-unchecked': 'bool', record: 'str', repo: 'str', notes: 'str' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  if (!cfg.task_review) fail(`task reviews are off: add "task_review": ${JSON.stringify(DEFAULTS.task_review)} to ${CONFIG}`);
  const head = headSha(repo);
  if (!head) fail('no commits yet: commit first');
  const base = taskReviewBase(repo, cfg);
  if (a.record) {
    if (!['pass', 'changes-required'].includes(a.record)) fail('--record takes pass or changes-required');
    const p = path.join(repo, STATE, TASK_REVIEW);
    const st = readJson(p, {});
    // The verdict belongs to the commit the packet showed the reviewer, not to whatever HEAD is now.
    const pk = st.packet;
    if (!pk?.head) fail('no task-review packet to record a verdict for: run `task-review` first');
    if (!standsAtHead(repo, cfg, pk.head)) fail(`HEAD moved past the packet's commit ${pk.head.slice(0, 12)} with more than trivial changes: run \`task-review\` again so the reviewer sees them`);
    st.last = { verdict: a.record, sha: pk.head, base: pk.base, at: now(), ...(a.notes ? { notes: a.notes } : {}) };
    if (a.record === 'pass') st.reviewed_sha = pk.head;
    delete st.packet;
    writeJson(p, st);
    logGate(repo, { kind: 'task-review', verdict: a.record, sha: pk.head, base: pk.base, ...(a.notes ? { notes: a.notes } : {}) });
    console.log(`task review recorded: ${a.record} at ${pk.head.slice(0, 12)}${a.record === 'pass' ? '; the next task review starts here' : '; add a task per finding right after the last ticked task, then fix them'}`);
    return;
  }
  const plan = readPlan(repo);
  if (!plan?.active) fail(`${PLAN} has no active milestone`);
  if (dirtyFiles(repo).length) fail('commit first: a task review covers committed work only');
  const cs = checkState(repo, cfg);
  if (!cs.passedFast && !a['allow-unchecked']) fail(`task review needs a passing \`check\` on the files at HEAD (${why(cs)}); run it or pass --allow-unchecked`);
  const st = taskReviewState(repo, cfg, plan.active);
  const diffStat = git(repo, ['diff', '--stat', base, 'HEAD', ...productSpec(cfg)]);
  const diff = git(repo, ['diff', base, 'HEAD', ...productSpec(cfg)]);
  const log = git(repo, ['log', '--oneline', `${base}..HEAD`], { allowFail: true }) ?? '';
  const MAX = 200_000;
  const m = plan.active;
  const packet = [
    `# Task review packet — ${m.title}`,
    '',
    `Repository HEAD: \`${head}\` · base: \`${base}\` (the last passing task review, or the milestone's start) · generated ${now()}`,
    '',
    'You are the task reviewer. Use this packet and the repository at HEAD only; do not ask for the implementer\'s conversation.',
    '',
    '## Tasks to review (ticked since the base)',
    ...(st.ticked.length ? st.ticked.map(t => `- [x] ${t.text}`) : ['- (none ticked since the base: review the commits below as work in progress)']),
    '',
    `## Why now: ${st.reasons.join('; ') || 'asked for'}`,
    '',
    '## Milestone context (do not review untouched criteria)',
    ...(m.acceptance.length ? m.acceptance.map(x => `- ${x}`) : ['- (no acceptance criteria listed)']),
    '',
    `## Checks${cs.record ? ` (${cs.record.passed ? 'PASS' : 'FAIL'}${cs.record.full ? ', full' : ', fast'} at \`${(cs.record.sha ?? '').slice(0, 12)}\`${cs.fresh ? '' : ', NOT at HEAD'})` : ''}`,
    ...(cs.record ? (cs.record.results ?? []).map(r => `- [${r.code === 0 ? 'pass' : `fail ${r.code}`}] (${r.phase}) \`${r.cmd}\``) : ['- (no check recorded)']),
    '',
    '## Commits',
    '```', log.trim() || '(none)', '```',
    '',
    '## Diff stat',
    '```', diffStat.trim() || '(no changes)', '```',
    '',
    '## Diff',
    '```diff', diff.length > MAX ? `${diff.slice(0, MAX)}\n… diff truncated at ${MAX} characters; read the rest with git diff ${base} HEAD` : diff.trimEnd(), '```',
    '',
    '## Verdict',
    'Report findings by severity with file:line. End with exactly one line: `VERDICT: pass` or `VERDICT: changes-required`.',
    'The coordinator records it with `node scripts/wf-lite.mjs task-review --record pass|changes-required`.',
    '',
  ].join('\n');
  const out = path.resolve(repo, a.out ?? path.join(STATE, 'task-review-packet.md'));
  writeText(out, packet);
  const sp = path.join(repo, STATE, TASK_REVIEW);
  writeJson(sp, { ...readJson(sp, {}), packet: { head, base, at: now() } });
  console.log(`wrote ${path.relative(repo, out)} (${st.ticked.length} task(s), ${st.lines} changed lines since ${base.slice(0, 12)}).\nLaunch the task-reviewer agent in a fresh context with only that file.`);
}

// ---------- walk ----------

function cmdWalk(argv) {
  const a = parseArgs(argv, { out: 'str', record: 'str', repo: 'str', notes: 'str' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  const head = headSha(repo);
  if (!head) fail('no commits yet: commit first');
  if (a.record) {
    if (!['pass', 'fail'].includes(a.record)) fail('--record takes pass or fail');
    writeJson(path.join(repo, STATE, 'walk-result.json'), { verdict: a.record, sha: head, at: now(), ...(a.notes ? { notes: a.notes } : {}) });
    logGate(repo, { kind: 'walk', verdict: a.record, sha: head, ...(a.notes ? { notes: a.notes } : {}) });
    console.log(`walk recorded: ${a.record} at ${head.slice(0, 12)}`);
    return;
  }
  if (!cfg.walk?.enabled) { console.log(`walk is disabled in ${CONFIG} (no UI detected); set walk.enabled, walk.start and walk.url to turn it on.`); return; }
  const plan = readPlan(repo);
  if (!plan?.active) fail(`${PLAN} has no active milestone`);
  const m = plan.active;
  const brief = [
    `# Walk brief — ${m.title}`,
    '',
    `Revision: \`${head}\` (check it out; do not change tracked files) · generated ${now()}`,
    '',
    'You are the trial walker: a fresh context with only this brief. Walk the milestone as its owner will, in headless Chromium.',
    '',
    '## App',
    `- Start (from the repository root, in the background): \`${cfg.walk.start ?? '(not configured — ask the coordinator)'}\``,
    `- URL: ${cfg.walk.url ?? '(not configured)'}`,
    '- Use the built/preview app, never a dev server, unless the start command above is the only one configured; say which you used.',
    '- Wait for the URL to answer before walking (poll it for up to 120 s); stop the server when done.',
    '',
    '## Environment (Ubuntu Server, no display)',
    "- `require('playwright')` / `chromium.launch()` headless; with a pinned version, `executablePath` from PLAYWRIGHT_CHROMIUM_EXECUTABLE or `/opt/pw-browsers/chromium` if present.",
    '- Pass `--no-sandbox` only when running as root. Never `playwright install` system-wide without being asked.',
    `- Save scripts, screenshots, traces and notes only under \`${STATE}/walk/\`.`,
    '',
    '## Viewports',
    '- desktop: 1280×800',
    '- mobile: 390×844, isMobile, hasTouch',
    '',
    '## Acceptance criteria to walk',
    ...(m.acceptance.length ? m.acceptance.map((x, i) => `${i + 1}. ${x}`) : ['1. (none listed — walk the tasks below as user journeys and say so)']),
    '',
    '## Tasks in this milestone',
    ...m.tasks.map(t => `- ${t.text}`),
    '',
    '## Report',
    'For each criterion and viewport: expected, observed, pass/fail, screenshot path. List every console error, failed request (status >= 400 or network failure) and layout break.',
    'End with exactly one line: `WALK: pass` or `WALK: fail`.',
    `The coordinator records it with \`node scripts/wf-lite.mjs walk --record pass|fail\`.`,
    '',
  ].join('\n');
  const out = path.resolve(repo, a.out ?? path.join(STATE, 'walk-brief.md'));
  writeText(out, brief);
  fs.mkdirSync(path.join(repo, STATE, 'walk'), { recursive: true });
  console.log(`wrote ${path.relative(repo, out)}.\nLaunch the trial-walker agent in a fresh context with only that file.`);
}

// ---------- status ----------

function computeStatus(repo) {
  const cfgPath = path.join(repo, CONFIG);
  const head = headSha(repo);
  const base = { repo, branch: branchName(repo), head, dirty: dirtyFiles(repo) };
  if (!exists(cfgPath) || !exists(path.join(repo, PLAN))) return { ...base, next: { action: 'adopt', detail: 'wf-lite is not set up here', command: `node lite/bin/wf-lite.mjs adopt --project ${repo}` } };
  const cfg = loadConfig(repo);
  const plan = readPlan(repo);
  const m = plan.active;
  const cs = checkState(repo, cfg);
  const review = verdictAt(repo, cfg, 'review-result.json');
  const walk = verdictAt(repo, cfg, 'walk-result.json');
  const open = m?.tasks.find(t => !t.done);
  const tr = head && m && open && !base.dirty.length ? taskReviewState(repo, cfg, m) : null;
  const warnings = [];
  if (head && m && cfg.milestone_size?.warn_lines) {
    const { lines } = changedLines(repo, cfg, planStart(repo, resolveBase(repo, cfg)));
    if (lines > cfg.milestone_size.warn_lines) warnings.push(`the active milestone has ${lines} changed lines since its start, over ${cfg.milestone_size.warn_lines}: ${open ? 'consider moving the remaining tasks to a new milestone so the gate review stays readable' : 'the gate review will be large; read it in task-sized parts'}`);
  }
  const s = {
    ...base,
    milestone: m ? { title: m.title, done: m.tasks.filter(t => t.done).length, total: m.tasks.length, acceptance: m.acceptance.length } : null,
    upcoming: plan.upcoming.length,
    check: cs.record ? { passed: cs.record.passed, full: cs.record.full, at_head: cs.fresh, carried: cs.carried } : null,
    review: review?.verdict ?? null,
    walk: cfg.walk?.enabled ? (walk?.verdict ?? null) : 'disabled',
    task_review: tr ? { due: tr.due, reasons: tr.reasons, tasks: tr.ticked.length, lines: tr.lines, base: tr.base } : null,
    warnings,
  };
  const cmd = c => `node scripts/wf-lite.mjs ${c}`;
  const next = (() => {
    if (!m) return { action: 'plan', detail: `${PLAN} has no active milestone: add one under "## Active Milestone"` };
    if (!head) return { action: 'commit', detail: 'no commits yet: commit the adopted files', command: 'git add -A && git commit' };
    if (base.dirty.length) {
      const checkedNow = cs.record?.passed && (cs.record.tree ? cs.record.tree === worktreeTree(repo) : cs.record.sha === head && cs.record.dirty);
      return checkedNow
        ? { action: 'commit', detail: `commit the ${base.dirty.length} changed file(s), ticking the task in ${PLAN}`, command: 'git add -A && git commit' }
        : { action: 'check', detail: `${base.dirty.length} uncommitted file(s): run the fast checks, then commit`, command: cmd('check') };
    }
    if (tr?.awaitingFixes && standsAtHead(repo, cfg, tr.last.sha) && !openTasksAddedSince(repo, tr.last.sha, m)) return { action: 'fix-task-review', detail: `the task review asked for changes: add one "- [ ]" task per finding right after the last ticked task in ${PLAN}, commit, then implement them` };
    if (tr?.due) return { action: 'task-review', detail: `review the ${tr.ticked.length} task(s) finished since ${tr.base.slice(0, 12)} (${tr.reasons.join('; ')}) with the task-reviewer in a fresh context`, command: cmd('task-review') };
    if (open) return { action: 'implement', detail: `next task: ${open.text} — implement, check, commit, tick it in ${PLAN}`, task: open.text };
    if (!m.tasks.length) return { action: 'plan', detail: `the active milestone has no tasks: add "- [ ]" lines to ${PLAN}` };
    if (!cs.passedFull) return { action: 'check-full', detail: cs.record?.sha === head && !cs.record.passed ? 'the last check failed at HEAD: fix it' : 'all tasks done: run the full checks at HEAD', command: cmd('check --full') };
    if (!review) return { action: 'review', detail: 'generate the review packet and run the milestone-reviewer in a fresh context', command: cmd('review') };
    if (review.verdict !== 'pass') return { action: 'fix-review', detail: `the review asked for changes: add a task per finding to ${PLAN}, fix, then check --full and review again` };
    if (cfg.walk?.enabled && !walk) return { action: 'walk', detail: 'generate the walk brief and run the trial-walker in a fresh context', command: cmd('walk') };
    if (cfg.walk?.enabled && walk.verdict !== 'pass') return { action: 'fix-walk', detail: `the walk failed: add a task per finding to ${PLAN}, fix, then check --full, review and walk again` };
    return { action: 'accept', detail: 'gates passed: ask the owner to try and accept the milestone, then run done', command: cmd('done') };
  })();
  return { ...s, next };
}

function cmdStatus(argv) {
  const a = parseArgs(argv, { repo: 'str', json: 'bool', post: 'bool', 'dry-run': 'bool' });
  const repo = repoRoot(a.repo);
  if (a.post || a['dry-run']) {
    const r = postIssues(repo, loadConfig(repo), { dryRun: !!a['dry-run'] });
    if (r.skipped) console.log(`status --post: nothing to do (${r.skipped})`);
    if (r.warnings.length) process.exitCode = 1;
    return;
  }
  const s = computeStatus(repo);
  if (a.json) { console.log(JSON.stringify(s, null, 2)); return; }
  const lines = [];
  lines.push(`branch ${s.branch ?? '?'} @ ${s.head?.slice(0, 12) ?? '(no commit)'}${s.dirty.length ? ` · ${s.dirty.length} uncommitted` : ''}`);
  if (s.milestone) lines.push(`milestone: ${s.milestone.title} · tasks ${s.milestone.done}/${s.milestone.total} · upcoming ${s.upcoming}`);
  if ('check' in s) lines.push(`check: ${s.check ? `${s.check.passed ? 'pass' : 'FAIL'}${s.check.full ? ' (full)' : ' (fast)'}${!s.check.at_head ? ' — stale' : s.check.carried ? ' (only trivial changes since)' : ''}` : 'none'} · review: ${s.review ?? 'none'} · walk: ${s.walk ?? 'none'}`);
  if (s.task_review) lines.push(`task review: ${s.task_review.tasks} task(s), ${s.task_review.lines} lines unreviewed since ${s.task_review.base.slice(0, 12)}${s.task_review.due ? ' — due' : ''}`);
  for (const w of s.warnings ?? []) lines.push(`warning: ${w}`);
  lines.push('', `NEXT: ${s.next.action} — ${s.next.detail}`);
  if (s.next.command) lines.push(`  $ ${s.next.command}`);
  console.log(lines.join('\n'));
}

// ---------- GitHub status issue (opt-in) ----------
// With `status_issue` (and optionally `roadmap_issue`, `github_repo`) in wf-lite.json, `done` and `status --post`
// rewrite the status issue's body and keep a marked block in the roadmap issue in step, through the `gh` CLI.
// Off when unset. Never throws: a missing or unauthenticated `gh` is a warning, and `done` never fails on it.

const ROADMAP_START = '<!-- wf-lite:roadmap:start -->';
const ROADMAP_END = '<!-- wf-lite:roadmap:end -->';

function ghRun(repo, args, input) {
  const r = spawnSync(process.env.WF_LITE_GH || 'gh', args, { cwd: repo, encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) return { ok: false, error: r.error.code === 'ENOENT' ? 'the gh CLI is not installed or not on PATH' : r.error.message };
  return { ok: r.status === 0, out: r.stdout ?? '', error: (r.stderr || r.stdout || `exit ${r.status}`).trim() };
}

const BAR = 10;
// An archived milestone keeps only its counts in PLAN.md ("Archived: path (N of M tasks)").
const archivedOnly = m => !m.tasks.length && !!m.archived;
const doneCount = m => (archivedOnly(m) ? m.archived.done : m.tasks.filter(t => t.done).length);
const taskTotal = m => (archivedOnly(m) ? m.archived.total : m.tasks.length);
const progressBar = m => { const n = taskTotal(m) ? Math.round(doneCount(m) / taskTotal(m) * BAR) : 0; return `${'🟩'.repeat(n)}${'⬜'.repeat(BAR - n)}`; };
const cellText = v => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
// "T-0003 — Session cookie" -> ["T-0003", "Session cookie"]; text without an id keeps it all as the description.
const splitId = text => { const m = text.match(/^(\S+)\s+[—–-]\s+(.*)$/); return m ? [m[1], m[2]] : [null, text]; };

function projectName(repo, cfg) {
  if (cfg.github_repo) return String(cfg.github_repo).split('/').pop();
  return readJson(path.join(repo, 'package.json'))?.name || path.basename(repo);
}

function milestoneSection(lines, m, state, { fold = false } = {}) {
  lines.push(`## 🎯 ${cellText(m.title)} · ${state}`, '');
  if (m.outcome && m.outcome !== m.title) lines.push(`> ${cellText(m.outcome)}`, '');
  if (m.measure) lines.push(`**Measure:** ${cellText(m.measure)}`, '');
  if (m.completed) lines.push(`**Completed:** ${cellText(m.completed)}`, '');
  lines.push(`**Progress** ${progressBar(m)} **${doneCount(m)} of ${taskTotal(m)} done**`, '');
  if (archivedOnly(m)) { lines.push(`Tasks, acceptance and the gate record are archived in \`${cellText(m.archived.path)}\`.`, ''); return; }
  if (!m.tasks.length) { lines.push('No tasks yet.', ''); return; }
  const firstOpen = state === 'Active' ? m.tasks.findIndex(t => !t.done) : -1;
  const rows = ['| | Task | What |', '|:-:|---|---|', ...m.tasks.map((t, i) => {
    const [id, what] = splitId(t.text);
    const icon = t.done ? '✅' : i === firstOpen ? '🟠' : state === 'Active' ? '🟢' : '📝';
    return `| ${icon} | **${cellText(id ?? `#${i + 1}`)}** | ${cellText(what)}${i === firstOpen ? ' <sub>next</sub>' : ''} |`;
  })];
  if (fold) lines.push('<details><summary>Tasks</summary>', '', ...rows, '', '</details>', '');
  else lines.push(...rows, '');
  if (m.acceptance.length) {
    lines.push('<details><summary>Acceptance criteria</summary>', '', ...m.acceptance.map(x => `- ${cellText(x)}`), '', '</details>', '');
  }
}

// The status issue, laid out like the old agent-workflow status view, from PLAN.md and git alone
// (so it renders the same on a laptop and in the GitHub Action, where .wf-lite/ does not exist).
function statusIssueBody(repo, plan, cfg = {}) {
  const head = headSha(repo);
  const all = [...(plan.active ? [plan.active] : []), ...plan.upcoming, ...plan.completed];
  const tasks = all.flatMap(m => m.tasks);
  const lines = [
    '<!-- wf-lite:status — this body is rewritten by wf-lite; edits here are overwritten -->',
    `# 📋 ${cellText(projectName(repo, cfg))}: project status`,
    '',
    `<sub>At \`${head?.slice(0, 12) ?? 'no commit'}\` on \`${branchName(repo) ?? '?'}\` · updated ${now().slice(0, 16).replace('T', ' ')} UTC by wf-lite from PLAN.md · a derived, read-only view that approves nothing</sub>`,
    '',
  ];
  if (plan.measure) lines.push(`**Measure:** ${cellText(plan.measure)}`, '');
  const strip = [
    ['👤 Open decisions', plan.decisions.open.length],
    ['🎯 Milestones done', `${plan.completed.length} of ${all.length}`],
    ['🟢 Open tasks', tasks.filter(t => !t.done).length],
    ['✅ Done tasks', tasks.filter(t => t.done).length + all.filter(archivedOnly).reduce((n, m) => n + m.archived.done, 0)],
  ];
  lines.push(`| ${strip.map(c => c[0]).join(' | ')} |`, `|${strip.map(() => ':-:').join('|')}|`, `| ${strip.map(c => `**${c[1]}**`).join(' | ')} |`, '');

  lines.push('## 👤 Waiting on you', '');
  const waiting = [];
  if (plan.active && plan.active.tasks.length && plan.active.tasks.every(t => t.done)) waiting.push(`- **${cellText(plan.active.title)}**: all tasks are done. Once its review and walkthrough pass, try it and accept it.`);
  if (plan.decisions.open.length) {
    lines.push(...waiting, ...(waiting.length ? [''] : []));
    lines.push('**Decisions**', '', '| | Decision | Question |', '|:-:|---|---|');
    for (const d of plan.decisions.open) { const [id, q] = splitId(d); lines.push(`| 🟠 | **${cellText(id ?? '—')}** | ${cellText(q)} |`); }
    lines.push('');
  } else lines.push(...(waiting.length ? waiting : ['Nothing.']), '');

  lines.push('## 🤖 Next for the agent', '');
  const next = plan.active?.tasks.find(t => !t.done);
  if (!plan.active) lines.push('No active milestone: add one to PLAN.md.', '');
  else if (next) { const [id, what] = splitId(next.text); lines.push(`- **${cellText(id ?? 'Next task')}**: ${cellText(what)}`, ''); }
  else if (!plan.active.tasks.length) lines.push(`- **${cellText(plan.active.title)}**: add tasks to PLAN.md.`, '');
  else lines.push(`- **${cellText(plan.active.title)}**: milestone gate — \`check --full\`, review${cfg.walk?.enabled ? ', walkthrough' : ''}, owner acceptance, \`done\`.`, '');

  if (plan.active) milestoneSection(lines, plan.active, 'Active');
  else lines.push('## 🎯 Milestones', '', 'No active milestone.', '');
  for (const m of plan.upcoming) milestoneSection(lines, m, 'Planned');
  for (const m of [...plan.completed].reverse()) milestoneSection(lines, m, 'Accepted', { fold: true });

  if (plan.decisions.resolved.length) {
    lines.push(`<details><summary>✔️ Resolved decisions: ${plan.decisions.resolved.length}</summary>`, '', ...plan.decisions.resolved.map(d => `- ${cellText(d)}`), '', '</details>', '');
  }
  lines.push('<details><summary>ℹ️ About this view</summary>', '', '_Generated by wf-lite from `PLAN.md` on each push to the trusted branch (`.github/workflows/wf-lite-status.yml`), on `wf-lite done` and on `wf-lite status --post`. Task states are done or open: wf-lite keeps no per-task pull requests, readiness or blocked states. Check anything consequential against `PLAN.md`._', '', '</details>');
  return lines.join('\n') + '\n';
}

function roadmapBlock(plan) {
  const lines = [ROADMAP_START, '## Roadmap', '', `_Kept in step by wf-lite from PLAN.md; last updated ${now().slice(0, 10)}. Text outside this block is left alone._`, ''];
  lines.push('| | Milestone | Progress |', '|:-:|---|---|');
  for (const m of plan.completed) lines.push(`| ✅ | ${cellText(m.title)}${m.completed ? ` <sub>completed ${cellText(m.completed)}</sub>` : ''} | ${progressBar(m)} ${doneCount(m)} of ${taskTotal(m)} |`);
  if (plan.active) lines.push(`| 🟠 | **${cellText(plan.active.title)}** <sub>active</sub> | ${progressBar(plan.active)} ${doneCount(plan.active)} of ${plan.active.tasks.length} |`);
  for (const m of plan.upcoming) lines.push(`| 📝 | ${cellText(m.title)} | ${progressBar(m)} ${doneCount(m)} of ${taskTotal(m)} |`);
  lines.push(ROADMAP_END);
  return lines.join('\n');
}

function spliceRoadmap(body, block) {
  const s = body.indexOf(ROADMAP_START); const e = body.indexOf(ROADMAP_END);
  if (s >= 0 && e > s) return body.slice(0, s) + block + body.slice(e + ROADMAP_END.length);
  return `${body.trimEnd()}${body.trim() ? '\n\n' : ''}${block}\n`;
}

const issueNumber = v => (v === null || v === undefined || v === '' ? null : Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : NaN);

function postIssues(repo, cfg, { dryRun = false } = {}) {
  const warnings = []; const posted = [];
  const warn = msg => { warnings.push(msg); console.warn(`wf-lite: warning: ${msg}`); };
  const statusN = issueNumber(cfg.status_issue); const roadmapN = issueNumber(cfg.roadmap_issue);
  if (Number.isNaN(statusN) || Number.isNaN(roadmapN)) { warn(`${CONFIG}: status_issue and roadmap_issue must be issue numbers or null; no issue updated`); return { warnings, posted }; }
  if (!statusN && !roadmapN) return { warnings, posted, skipped: `status_issue and roadmap_issue are not set in ${CONFIG}` };
  const plan = readPlan(repo);
  if (!plan) { warn(`${PLAN} not found; no issue updated`); return { warnings, posted }; }
  const R = cfg.github_repo ? ['-R', String(cfg.github_repo)] : [];
  if (dryRun) {
    if (statusN) console.log(`--- would replace the body of issue #${statusN} with:\n${statusIssueBody(repo, plan, cfg)}`);
    if (roadmapN) console.log(`--- would set the wf-lite block of issue #${roadmapN} to:\n${roadmapBlock(plan)}`);
    return { warnings, posted };
  }
  const version = ghRun(repo, ['--version']);
  if (!version.ok) { warn(`${version.error}; GitHub issues not updated (install gh, or unset status_issue/roadmap_issue)`); return { warnings, posted }; }
  // With a token in the environment (the GitHub Action), skip the pre-check: `gh auth status` can report failure for an
  // Actions installation token that can still edit issues; the edit itself then reports any real problem.
  const auth = process.env.GH_TOKEN || process.env.GITHUB_TOKEN ? { ok: true } : ghRun(repo, ['auth', 'status']);
  if (!auth.ok) { warn(`gh is not authenticated (run \`gh auth login\` or set GH_TOKEN); GitHub issues not updated`); return { warnings, posted }; }
  if (statusN) {
    const r = ghRun(repo, ['issue', 'edit', String(statusN), ...R, '--body-file', '-'], statusIssueBody(repo, plan, cfg));
    if (r.ok) { posted.push(statusN); console.log(`updated status issue #${statusN}`); }
    else warn(`could not update status issue #${statusN}: ${r.error}`);
  }
  if (roadmapN) {
    const cur = ghRun(repo, ['issue', 'view', String(roadmapN), ...R, '--json', 'body', '--jq', '.body']);
    if (!cur.ok) warn(`could not read roadmap issue #${roadmapN}: ${cur.error}`);
    else {
      const r = ghRun(repo, ['issue', 'edit', String(roadmapN), ...R, '--body-file', '-'], spliceRoadmap(cur.out.replace(/\n$/, ''), roadmapBlock(plan)));
      if (r.ok) { posted.push(roadmapN); console.log(`updated roadmap issue #${roadmapN}`); }
      else warn(`could not update roadmap issue #${roadmapN}: ${r.error}`);
    }
  }
  return { warnings, posted };
}

const STATUS_ACTION = path.join('.github', 'workflows', 'wf-lite-status.yml');
const statusActionYaml = branch => `# Refreshes the wf-lite status issue (and roadmap issue) from PLAN.md on every push to ${branch}.
# Installed by \`wf-lite issues\` (or \`adopt --status-issue N\`); reads status_issue / roadmap_issue from wf-lite.json.
# Delete this file to stop the automatic refresh. It runs only scripts/wf-lite.mjs from ${branch}, never pull-request code.
name: wf-lite-status
on:
  push:
    branches: [${branch}]
  workflow_dispatch:
permissions:
  contents: read
  issues: write
concurrency:
  group: wf-lite-status
  cancel-in-progress: true
jobs:
  status:
    if: github.ref == 'refs/heads/${branch}'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4
        with:
          node-version: 22
      - name: Update the status issue
        env:
          GH_TOKEN: \${{ github.token }}
          GH_REPO: \${{ github.repository }}
        run: node scripts/wf-lite.mjs status --post
`;

// Turn the issue updates on: record the issue numbers and install the refresh Action. Shared by `issues` and `adopt`.
function enableIssues(project, cfg, { status, roadmap, repo, action = true }, log) {
  const s = issueNumber(status); const r = issueNumber(roadmap);
  if (Number.isNaN(s) || Number.isNaN(r)) fail('--status-issue and --roadmap-issue take issue numbers');
  if (s) cfg.status_issue = s;
  if (r) cfg.roadmap_issue = r;
  if (repo) cfg.github_repo = repo;
  writeJson(path.join(project, CONFIG), cfg);
  log.push(`${CONFIG}: status_issue ${cfg.status_issue ?? 'off'}, roadmap_issue ${cfg.roadmap_issue ?? 'off'}${cfg.github_repo ? `, github_repo ${cfg.github_repo}` : ''}`);
  if (action) {
    writeText(path.join(project, STATUS_ACTION), statusActionYaml(cfg.trusted_branch || 'main'));
    log.push(`wrote ${STATUS_ACTION} (refreshes the issue on every push to ${cfg.trusted_branch || 'main'})`);
    if (exists(path.join(project, '.github', 'workflows', 'wf-status.yml'))) log.push('WARNING: .github/workflows/wf-status.yml (the old status workflow) also writes a status issue; rename or delete it');
  }
}

function cmdIssues(argv) {
  const a = parseArgs(argv, { repo: 'str', 'status-issue': 'str', 'roadmap-issue': 'str', 'github-repo': 'str', 'no-action': 'bool' });
  if (!a['status-issue'] && !a['roadmap-issue']) fail('issues needs --status-issue N and/or --roadmap-issue N');
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  const log = [];
  enableIssues(repo, cfg, { status: a['status-issue'], roadmap: a['roadmap-issue'], repo: a['github-repo'], action: !a['no-action'] }, log);
  console.log(log.map(l => `- ${l}`).join('\n'));
  console.log(`\nCommit ${CONFIG}${a['no-action'] ? '' : ` and ${STATUS_ACTION}`}, then run \`node scripts/wf-lite.mjs status --post\` once (or push to ${cfg.trusted_branch || 'main'}).`);
}

// ---------- done, history and archive ----------
// With history_dir set, done writes <history_dir>/<milestone>.md: the gate record (verdicts, rounds, size, notes,
// a few walk screenshots) and the milestone block as completed, and leaves a short stub in PLAN.md. The record is
// committed with PLAN.md, so the evidence outlives the gitignored .wf-lite/ and the machine it was on.

const trimEnd = ls => { const c = [...ls]; while (c.length && c.at(-1).trim() === '') c.pop(); return c; };
const short = s => (s ? `\`${s.slice(0, 12)}\`` : '—');
const POINTER = /^- \S+: \d+ resolved decision\(s\) archived in `/;

function milestoneId(title) {
  const [id] = splitId(title);
  if (id && /^[\w.-]+$/.test(id)) return id;
  return title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'milestone';
}

function historyFile(repo, dirRel, id) {
  const dir = path.join(repo, dirRel);
  let name = `${id}.md`;
  for (let n = 2; exists(path.join(dir, name)); n++) name = `${id}-${n}.md`;
  return { abs: path.join(dir, name), rel: path.posix.join(dirRel.split(path.sep).join('/'), name) };
}

function archivedStub(blockLines, m, rel) {
  const head = blockLines[0];
  const keep = blockLines.slice(1).filter(l => /^(Completed|Forced|Imported status|Outcome):/.test(l));
  return [head, ...keep, `Archived: ${rel} (${m.tasks.filter(t => t.done).length} of ${m.tasks.length} tasks)`];
}

// Items under "### Resolved": a "- " line and the indented lines after it.
function splitResolved(lines) {
  const start = lines.findIndex(l => /^###\s+resolved/i.test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^###\s/.test(l));
  if (end < 0) end = lines.length;
  const items = []; const other = [];
  for (const l of lines.slice(start + 1, end)) {
    if (/^- /.test(l)) items.push([l]);
    else if (items.length && /^\s+\S/.test(l)) items.at(-1).push(l);
    else if (l.trim()) other.push(l);
  }
  return { start, end, items, other };
}

function gateRecord(repo, cfg, g) {
  const log = readGateLog(repo);
  const count = (kind, ok) => { const all = log.filter(e => e.kind === kind); return `${all.length} (${all.filter(ok).length} passed)`; };
  const carried = v => (v?.carried ? ' (only trivial changes since)' : '');
  const L = ['## Gate', '', '| Step | Result | At |', '|---|---|---|'];
  L.push(`| Full check | ${g.cs.passedFull ? 'pass' : !g.cs.record ? 'not run' : !g.cs.record.passed ? 'FAIL' : 'not a full check at HEAD'}${carried(g.cs)} | ${short(g.cs.record?.sha)} |`);
  L.push(`| Milestone review | ${g.review?.verdict ?? 'none at HEAD'}${carried(g.review)} | ${short(g.review?.sha)} |`);
  L.push(`| Walk | ${cfg.walk?.enabled ? (g.walk?.verdict ?? 'none at HEAD') : 'off'}${carried(g.walk)} | ${short(g.walk?.sha)} |`);
  L.push(`| Closed | ${g.forced ? `with --force: ${cellText(g.reason)}` : 'every gate step passing'} | ${short(g.head)} |`, '');
  if (g.forced && g.missing.length) L.push(`Missing when forced: ${g.missing.join('; ')}.`, '');
  L.push(`Rounds: full checks ${count('check', e => e.passed)}, milestone reviews ${count('review', e => e.verdict === 'pass')}, walks ${count('walk', e => e.verdict === 'pass')}, task reviews ${count('task-review', e => e.verdict === 'pass')}.${log.length ? '' : ' No gate log on this machine, so rounds run elsewhere are not counted.'}`, '');
  if (g.base) { const s = changedLines(repo, cfg, g.base); L.push(`Size: ${s.lines} changed lines in ${s.files.length} files since ${short(g.base)}.`, ''); }
  if (g.note) L.push(`Note: ${g.note}`, '', '_The note is the agent\'s record of what was said; acceptance itself is the owner\'s, in conversation._', '');
  if (g.cs.record?.results?.length) L.push('### Last check', '', ...g.cs.record.results.map(r => `- [${r.code === 0 ? 'pass' : `fail ${r.code}`}] (${r.phase}) \`${r.cmd}\` — ${r.seconds}s`), '');
  const notes = log.filter(e => e.notes).map(e => `- ${e.kind} ${e.verdict} at ${short(e.sha)}: ${e.notes}`);
  if (notes.length) L.push('### Verdict notes', '', ...notes, '');
  return L;
}

// Copies up to history_screenshots walk screenshots (PNG, at most 1 MB each) next to the history file.
function copyScreenshots(repo, cfg, historyAbs, historyRel) {
  const max = Number(cfg.history_screenshots ?? 0);
  const src = path.join(repo, STATE, 'walk');
  if (!max || !exists(src)) return [];
  const pngs = fs.readdirSync(src).filter(f => /\.png$/i.test(f) && fs.statSync(path.join(src, f)).size <= 1024 * 1024).sort().slice(0, max);
  const dir = historyAbs.replace(/\.md$/, '');
  return pngs.map(f => { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(path.join(src, f), path.join(dir, f)); return { name: f, rel: `${path.posix.basename(historyRel, '.md')}/${f}` }; });
}

function historyDoc(title, how, gateLines, shots, blockLines, decisions) {
  const L = [`# ${title}`, '', `<sub>Archived from PLAN.md by \`wf-lite ${how}\` on ${now().slice(0, 10)}. Read-only history: the plan of record is PLAN.md.</sub>`, ''];
  L.push(...(gateLines ?? ['## Gate', '', 'No gate record: this milestone was completed before wf-lite kept them.', '']));
  if (shots.length) L.push('### Walk screenshots', '', ...shots.map(s => `![${s.name}](${encodeURI(s.rel)})`), '');
  L.push('## Plan as completed', '', ...trimEnd(blockLines), '');
  if (decisions.length) L.push('## Decisions resolved during this milestone', '', ...decisions.flat(), '');
  return L.join('\n');
}

function cmdDone(argv) {
  const a = parseArgs(argv, { repo: 'str', force: 'bool', reason: 'str', note: 'str' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  const planPath = path.join(repo, PLAN);
  if (!exists(planPath)) fail(`${PLAN} not found`);
  const sections = splitSections(readText(planPath));
  const act = findSection(sections, 'Active Milestone');
  const up = findSection(sections, 'Upcoming Milestones');
  const comp = findSection(sections, 'Completed Milestones');
  if (!act || !up || !comp) fail(`${PLAN} needs "## Active Milestone", "## Upcoming Milestones" and "## Completed Milestones" sections`);
  const actParts = splitBlocks(act.lines.slice(1));
  const m = parseMilestone(actParts.blocks[0]);
  if (!m) fail('there is no active milestone');
  if (!m.tasks.length) fail(`the active milestone has no tasks in ${PLAN}`);
  const open = m.tasks.filter(t => !t.done);
  if (open.length) fail(`not done: ${open.length} open task(s):\n${open.map(t => `  - [ ] ${t.text}`).join('\n')}`);
  if (a.force && !a.reason?.trim()) fail('--force needs --reason "…" (for example the owner\'s words); it is kept in PLAN.md and the gate record');
  const cs = checkState(repo, cfg);
  const review = verdictAt(repo, cfg, 'review-result.json');
  const walk = verdictAt(repo, cfg, 'walk-result.json');
  const missing = [];
  if (!cs.passedFull) missing.push('a passing check --full at HEAD');
  if (review?.verdict !== 'pass') missing.push('a review recorded as pass at HEAD');
  if (cfg.walk?.enabled && walk?.verdict !== 'pass') missing.push('a walk recorded as pass at HEAD');
  // Settings decide what counts as trivial, so the gate reads them as committed, not as edited since.
  if (!a.force && headSha(repo) && git(repo, ['diff', '--quiet', 'HEAD', '--', CONFIG], { allowFail: true }) === null) fail(`${CONFIG} has uncommitted changes: commit them (they need the owner) or undo them before done`);
  if (missing.length && !a.force) fail(`not done: missing ${missing.join(', ')} (only trivial changes since a verdict keep it; otherwise pass --force --reason "…")`);

  const head = headSha(repo);
  const date = now().slice(0, 10);
  const msBase = head ? resolveBase(repo, cfg) : null;
  const doneBlock = trimEnd(actParts.blocks[0]);
  doneBlock.splice(1, 0, `Completed: ${date} at ${head?.slice(0, 12) ?? 'no commit'}`, ...(a.force ? [`Forced: ${a.reason.replace(/\s+/g, ' ').trim()}`] : []));

  let completedBlock = doneBlock; let history = null;
  if (cfg.history_dir) {
    const id = milestoneId(m.title);
    history = historyFile(repo, cfg.history_dir, id);
    // Resolved decisions added since the milestone began move to the history file, behind a one-line pointer.
    let moved = [];
    const dec = findSection(sections, 'Decisions');
    const planBase = planStart(repo, msBase);
    const baseText = planBase ? git(repo, ['show', `${planBase}:${PLAN}`], { allowFail: true }) : null;
    if (cfg.archive_resolved_decisions && dec && baseText !== null) {
      const body = dec.lines.slice(1);
      const r = splitResolved(body);
      const baseDec = findSection(splitSections(baseText), 'Decisions');
      const known = new Set((baseDec ? splitResolved(baseDec.lines.slice(1))?.items ?? [] : []).map(i => i[0].trim()));
      if (r) {
        const keep = [];
        for (const it of r.items) (known.has(it[0].trim()) || POINTER.test(it[0]) ? keep : moved).push(it);
        if (moved.length) {
          keep.push([`- ${id}: ${moved.length} resolved decision(s) archived in \`${history.rel}\``]);
          dec.lines = [dec.lines[0], ...body.slice(0, r.start + 1), '', ...r.other, ...(r.other.length ? [''] : []), ...keep.flat(), '', ...body.slice(r.end)];
        }
      }
    }
    const shots = cfg.walk?.enabled && walk ? copyScreenshots(repo, cfg, history.abs, history.rel) : [];
    const gate = gateRecord(repo, cfg, { cs, review, walk, missing, forced: !!a.force, reason: a.reason, note: a.note, head, base: planStart(repo, msBase) });
    writeText(history.abs, historyDoc(m.title, 'done', gate, shots, doneBlock, moved));
    completedBlock = archivedStub(doneBlock, m, history.rel);
  }

  const upParts = splitBlocks(up.lines.slice(1));
  const promoted = upParts.blocks.shift() ?? null;
  act.lines = [act.lines[0], '', ...(promoted ? [...trimEnd(promoted), ''] : []), ...actParts.blocks.slice(1).flatMap(b => [...trimEnd(b), ''])];
  up.lines = [up.lines[0], ...trimEnd(upParts.head), ...(upParts.head.some(l => l.trim()) ? [''] : []), ...upParts.blocks.flatMap(b => [...trimEnd(b), ''])];
  if (up.lines.length === 1) up.lines.push('');
  const compParts = splitBlocks(comp.lines.slice(1));
  comp.lines = [comp.lines[0], ...trimEnd(compParts.head), '', ...compParts.blocks.flatMap(b => [...trimEnd(b), '']), ...completedBlock, ''];
  if (act.lines.length === 2 && !promoted) act.lines.push('');
  writeText(planPath, joinSections(sections).replace(/\n{3,}/g, '\n\n'));

  cfg.milestone_base_sha = head;
  writeJson(path.join(repo, CONFIG), cfg);
  // Everything gathered for this milestone's gate goes, walk screenshots included, so none lands in the next record.
  for (const f of ['review-result.json', 'walk-result.json', 'review-packet.md', 'walk-brief.md', TASK_REVIEW, 'task-review-packet.md', GATE_LOG, ...(history ? ['walk'] : [])]) fs.rmSync(path.join(repo, STATE, f), { recursive: true, force: true });
  console.log(`completed: ${m.title}${a.force ? ` (forced: ${a.reason})` : ''}`);
  if (history) console.log(`gate record and plan archived in ${history.rel}`);
  console.log(promoted ? `active now: ${parseMilestone(promoted).title}` : 'no upcoming milestone: add one to PLAN.md');
  // Opt-in and fail-soft: the milestone is already closed above, whatever happens here.
  try { postIssues(repo, cfg); } catch (e) { console.warn(`wf-lite: warning: GitHub issue update failed: ${e.message}`); }
  console.log(`Commit ${PLAN}, ${CONFIG}${history ? ` and ${cfg.history_dir}/` : ''}.`);
}

// Moves completed milestones still written out in PLAN.md to history_dir, leaving stubs (a one-time tidy-up).
function cmdArchive(argv) {
  const a = parseArgs(argv, { repo: 'str', dir: 'str', 'dry-run': 'bool' });
  const repo = repoRoot(a.repo);
  const cfg = loadConfig(repo);
  const dirRel = a.dir ?? cfg.history_dir;
  if (!dirRel) fail(`no history directory: set "history_dir" in ${CONFIG} or pass --dir`);
  const planPath = path.join(repo, PLAN);
  if (!exists(planPath)) fail(`${PLAN} not found`);
  const before = readText(planPath);
  const sections = splitSections(before);
  const comp = findSection(sections, 'Completed Milestones');
  if (!comp) fail(`${PLAN} has no "## Completed Milestones" section`);
  const parts = splitBlocks(comp.lines.slice(1));
  const taken = new Set(); const done = [];
  const blocks = parts.blocks.map(b => {
    const m = parseMilestone(b);
    if (m.archived || (!m.tasks.length && !m.acceptance.length)) return b;
    let h = historyFile(repo, dirRel, milestoneId(m.title));
    for (let n = 2; taken.has(h.rel); n++) h = historyFile(repo, dirRel, `${milestoneId(m.title)}-${n}`);
    taken.add(h.rel);
    if (!a['dry-run']) writeText(h.abs, historyDoc(m.title, 'archive', null, [], b, []));
    done.push(`${m.title} -> ${h.rel}`);
    return archivedStub(trimEnd(b), m, h.rel);
  });
  if (!done.length) { console.log('nothing to archive: every completed milestone is already a stub'); return; }
  comp.lines = [comp.lines[0], ...trimEnd(parts.head), '', ...blocks.flatMap(b => [...trimEnd(b), ''])];
  const after = joinSections(sections).replace(/\n{3,}/g, '\n\n');
  if (!a['dry-run']) writeText(planPath, after);
  console.log(done.map(l => `- ${l}`).join('\n'));
  console.log(`\n${PLAN}: ${before.length} -> ${after.length} characters${a['dry-run'] ? ' (dry run: nothing written)' : `. Commit ${PLAN} and ${dirRel}/.`}`);
}

// ---------- main ----------

const HELP = `wf-lite — lightweight milestone workflow (Node >= 22, no dependencies)

  adopt   --project DIR [--base main] [--disable-old-ci] [--force] [--status-issue N] [--roadmap-issue N]
  restore --project DIR [--all]
  status  [--repo DIR] [--json] [--post | --dry-run]   (--post: update the configured GitHub issues)
  check   [--full] [--repo DIR]
  review  [--base BRANCH] [--out PATH] [--allow-unchecked] [--record pass|changes-required] [--repo DIR]
  task-review [--out PATH] [--allow-unchecked] [--record pass|changes-required] [--notes TEXT] [--repo DIR]
  walk    [--out PATH] [--record pass|fail] [--repo DIR]
  done    [--repo DIR] [--note TEXT] [--force --reason TEXT]
  archive [--dir DIR] [--dry-run] [--repo DIR]   (move completed milestones still in PLAN.md to history_dir)
  issues  --status-issue N [--roadmap-issue N] [--github-repo OWNER/NAME] [--no-action] [--repo DIR]
`;

const COMMANDS = { issues: cmdIssues, adopt: cmdAdopt, restore: cmdRestore, status: cmdStatus, check: cmdCheck, review: cmdReview, 'task-review': cmdTaskReview, walk: cmdWalk, done: cmdDone, archive: cmdArchive };

function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return; }
  const fn = COMMANDS[cmd];
  if (!fn) fail(`unknown command ${cmd}\n\n${HELP}`);
  fn(rest);
}

try { main(process.argv.slice(2)); }
catch (e) {
  if (e instanceof UsageError) { console.error(`wf-lite: ${e.message}`); process.exitCode = 2; }
  else throw e;
}
