#!/usr/bin/env node
// artiboard: run a board site and manage its members, projects and pages.
// Settings come from the environment (see README "Self-host"); --env loads them from a file first.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { mapRepo } from './codemap/build.js';
import { BoardError, cleanRepos, now, reposOf, toBoardError } from './core.js';
import { loadConfig, openStore } from './config.js';
import { makeFlow } from './flow.js';
import { addMember as joinSite, connectLines, entryFor, removeMember as leaveSite, setPerson as seat } from './members.js';
import { defaultPage } from './page.js';

const MAP_USAGE = `  map build      --project ID --repo owner/name [--root DIR] [--label L]
           map a checkout (DIR, else this directory) and keep the map on the board
  map overview   --project ID [--repo R]    a map's communities and most connected names
  map query      --project ID TEXT          the files, symbols and docs some words find
  map explain    --project ID NAME          a symbol or file and what it connects to
  map file       --project ID PATH
  map path       --project ID A B           how two names connect
  map impact     --project ID X             what depends on X
  map inside     --project ID X             what X calls and uses
  map drop       --project ID --repo R      delete a repository's map
           queries take --repo R when a project has several maps, and --limit N`;

const USAGE = `usage: artiboard <command> [options]   (--env FILE loads settings first)

  serve    [--port N] [--host H]               run the site (pages, project list, MCP at /mcp)
  init     --person ID [--name N] [--email E] [--project ID --title T]
           the first admin, with a token, and optionally the first project

  member add     --person ID [--name N] [--email E] [--access member|admin|viewer] [--projects a,b]
  member token   --person ID [--label L]     another token (shown once)
  member link    --person ID                 a one-time browser sign-in link
  member revoke  --person ID                 revoke all of a person's tokens
  member access  --person ID --access LEVEL
  member join    --person ID --projects a,b  put a member on more boards
  member remove  --person ID                 delete the account; their tasks and messages stay
  member list

  project add    --id ID --title T [--lang en|ko] [--repos owner/name,...]
  project repos  --id ID --repos owner/name,...   the GitHub repos a project's work lives in ("" for none)
  project archive --id ID                    put a project away: it leaves the lists and takes no member's writes
  project restore --id ID                    bring an archived project back
  project drop   --id ID                     delete a project and everything on its board
  project list

  page show      --project ID [--out FILE]   the project's page (its own, or the bundled one)
  page set       --project ID --file FILE    serve FILE as the project's page
  page reset     --project ID                back to the bundled page

  import         --project ID --file FILE [--map old=new,...]
           documents exported from a claude.ai artifact board ({"path": data} or {"docs": {...}})

${MAP_USAGE}`;

const die = (msg) => { console.error(msg); process.exit(1); };
const OPTIONS = {
  env: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' },
  person: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, access: { type: 'string' }, label: { type: 'string' },
  projects: { type: 'string' }, project: { type: 'string' }, id: { type: 'string' }, title: { type: 'string' }, lang: { type: 'string' },
  file: { type: 'string' }, out: { type: 'string' }, map: { type: 'string' }, repos: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  repo: { type: 'string' }, root: { type: 'string' }, limit: { type: 'string' },
};
let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: OPTIONS });
} catch (e) {
  die(`${e.message}\n\n${USAGE}`);
}
const { positionals: [cmd, sub, ...args], values: o } = parsed;
if (o.help) {
  console.log(USAGE);
  process.exit(0);
}
if (o.env) process.loadEnvFile(o.env);
if (o.port) process.env.PORT = o.port;
if (o.host) process.env.HOST = o.host;

if (!cmd) die(USAGE);
const cfg = loadConfig();
const store = await openStore(cfg);
const need = (...keys) => { for (const k of keys) if (!o[k]) die(`--${k} is required\n\n${USAGE}`); };
// --repos a/b,c/d (a label may follow a name: "a/b backend")
const repoList = () => cleanRepos((o.repos || '').split(',').map((r) => r.trim()).filter(Boolean));

async function member(person) {
  need('person');
  return (await store.memberByPerson(person)) || die(`no member ${person}`);
}

function connectHelp(person, token) {
  const lines = connectLines(cfg.boardUrl, token);
  console.log(`\nToken for ${person} (shown once; send it privately):\n  ${token}\n`);
  console.log('Claude Code:');
  console.log(`  ${lines.claude}`);
  console.log('Codex (keep the token in the environment, e.g. in your shell profile):');
  lines.codex.forEach((l) => console.log(`  ${l}`));
  console.log('  (optional) let board_batch run without asking, in ~/.codex/config.toml:');
  console.log('  [mcp_servers.artiboard.tools.board_batch]\n  approval_mode = "approve"');
  console.log(`Browser: open ${cfg.boardUrl} and paste the token, or ask the agent for a sign-in link.\n`);
}

const pickProjects = async () => (o.projects ? o.projects.split(',').map((s) => s.trim()).filter(Boolean) : store.projectIds());

// one question to a project's code map, printed as board_map answers it
async function ask(question) {
  need('project');
  console.log(await makeFlow(store).map(o.project, { repo: o.repo, limit: o.limit ? Number(o.limit) : undefined, ...question }));
}
// the command line writes as the site (no member), naming who built a map after --person or the admin
const site = () => ({ uid: null, person: o.person || 'admin' });

async function addMember(access) {
  need('person');
  const { member: m, projects, token } = await joinSite(store, { person: o.person, name: o.name, email: o.email, role: access, projects: o.projects ? await pickProjects() : undefined });
  console.log(`added ${m.person} as ${access}${projects.length ? ' on ' + projects.join(', ') : ''}`);
  connectHelp(m.person, token);
}

// Rename people in documents exported from another board: owners, claims, authors, cursors and the people list.
function renamePeople(docs, map) {
  const rn = (v) => (typeof v === 'string' && map[v] ? map[v] : v);
  const out = {};
  for (let [path, data] of Object.entries(docs)) {
    if (path.startsWith('people/')) continue; // links to claude.ai accounts mean nothing here
    data = structuredClone(data);
    if ('owner' in data) data.owner = rn(data.owner);
    if (data.claimedBy?.who) data.claimedBy.who = rn(data.claimedBy.who);
    if ('author' in data) data.author = rn(data.author);
    if (path === 'meta/config' && Array.isArray(data.people)) data.people = data.people.map(({ uid, ...p }) => ({ ...p, id: rn(p.id) }));
    const cur = /^cursors\/(.+)$/.exec(path);
    out[cur ? `cursors/${rn(cur[1])}` : path] = data;
  }
  return out;
}

const commands = {
  async serve() {
    const { makeApp } = await import('./app.js');
    const handle = makeApp({ store, cfg });
    const server = createServer((req, res) => handle(req, res));
    server.listen(cfg.port, cfg.host, () => {
      console.log(`${cfg.site} (${store.kind}) on ${cfg.boardUrl}  · listening on ${cfg.host}:${cfg.port}`);
      if (store.kind === 'sqlite') console.log(`data: ${cfg.dbFile}`);
    });
    // open pages hold a live event stream each, so close those too instead of waiting for them
    const stop = () => { server.close(() => { store.close(); process.exit(0); }); server.closeAllConnections(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  },

  async init() {
    need('person');
    if ((await store.listMembers()).some((m) => m.role === 'admin')) die('this site already has an admin; use `artiboard member add`');
    if (o.project) {
      need('title');
      await store.createProject(null, { id: o.project, title: o.title, lang: o.lang || cfg.lang });
      console.log(`created ${cfg.boardUrl}/p/${o.project}`);
    }
    await addMember('admin');
  },

  member: {
    add: () => addMember(o.access || 'member'),
    async token() { const m = await member(o.person); connectHelp(m.person, await store.issueToken(m.uid, o.label || 'agent')); },
    async link() { console.log(await store.loginLink(await member(o.person))); },
    async revoke() { const m = await member(o.person); console.log(`revoked ${await store.revokeTokens(m.uid)} token(s) for ${m.person}`); },
    async access() { need('access'); const m = await member(o.person); await store.setRole(m.uid, o.access); console.log(`${m.person} is now ${o.access}`); },
    async join() {
      need('projects');
      const m = await member(o.person);
      for (const p of await pickProjects()) await seat(store, p, m, entryFor(m, o.name));
      console.log(`${m.person} is on ${o.projects}`);
    },
    async remove() {
      const m = await member(o.person);
      await leaveSite(store, m);
      console.log(`removed ${m.person}; their tasks and messages stay`);
    },
    async list() {
      for (const m of await store.listMembers()) {
        console.log(`${m.person.padEnd(12)} ${m.role.padEnd(7)} ${(m.name || '').padEnd(14)} tokens=${m.tokens}  last used ${m.lastUsed || 'never'}`);
      }
    },
  },

  project: {
    async add() {
      need('id', 'title');
      await store.createProject(null, { id: o.id, title: o.title, lang: o.lang || cfg.lang, repos: repoList() });
      console.log(`created ${cfg.boardUrl}/p/${o.id}`);
    },
    async repos() {
      need('id');
      if (o.repos === undefined) die(`--repos is required\n\n${USAGE}`);
      const c = await store.get(o.id, 'meta/config');
      if (!c) die(`no project ${o.id}`);
      const repos = repoList();
      await store.apply(null, o.id, [{ op: 'update', path: 'meta/config', data: { repos }, if_version: c.version }]);
      console.log(`${o.id}: ${repos.map((r) => r.repo + (r.label ? ` (${r.label})` : '')).join(', ') || 'no repos'}`);
    },
    async archive() {
      need('id');
      await store.setArchived(null, o.id, true);
      console.log(`archived ${o.id}; restore it with artiboard project restore --id ${o.id}`);
    },
    async restore() { need('id'); await store.setArchived(null, o.id, false); console.log(`restored ${o.id}`); },
    async drop() { need('id'); await store.dropProject(null, o.id); console.log(`dropped ${o.id}`); },
    async list() {
      for (const p of await store.overview()) {
        console.log(`${p.id.padEnd(16)} ${p.title}  tasks=${p.total}${reposOf(p).length ? '  repos=' + reposOf(p).map((r) => r.repo).join(',') : ''}${p.archived_at ? '  archived ' + p.archived_at.slice(0, 10) : ''}`);
      }
    },
  },

  page: {
    async show() {
      need('project');
      const own = await store.getPage(o.project);
      const html = own?.html ?? defaultPage();
      if (o.out) { writeFileSync(o.out, html); console.log(`wrote ${o.out} (${own ? `version ${own.version}` : 'bundled page'})`); }
      else process.stdout.write(html);
    },
    async set() {
      need('project', 'file');
      console.log(`page version ${await store.setPage(null, o.project, readFileSync(o.file, 'utf8'))} for ${cfg.boardUrl}/p/${o.project}`);
    },
    async reset() { need('project'); console.log((await store.resetPage(null, o.project)) ? 'back to the bundled page' : 'already on the bundled page'); },
  },

  async import() {
    need('project', 'file');
    const raw = JSON.parse(readFileSync(o.file, 'utf8'));
    const map = Object.fromEntries((o.map || '').split(',').filter(Boolean).map((p) => p.split('=').map((s) => s.trim())));
    const docs = renamePeople(raw.docs || raw, map);
    // people on the board who are members here get pinned to their accounts
    const members = await store.listMembers();
    if (docs['meta/config']?.people) {
      docs['meta/config'].people = docs['meta/config'].people.map((p) => {
        const m = members.find((x) => x.person === p.id);
        return m ? { ...p, uid: m.uid } : p;
      });
      for (const p of docs['meta/config'].people) if (p.uid) docs[`people/${p.id}`] = { uid: p.uid, at: now() };
    }
    const writes = Object.entries(docs).map(([path, data]) => ({ op: 'set', path, data }));
    for (let i = 0; i < writes.length; i += 100) await store.apply(null, o.project, writes.slice(i, i + 100));
    console.log(`imported ${writes.length} documents into ${cfg.boardUrl}/p/${o.project}`);
  },

  map: {
    async build() {
      need('project', 'repo');
      const root = resolve(o.root || '.'), { index, chunks } = await mapRepo(root, { repo: o.repo });
      // --label names the map where the board's repos give it no label
      const r = await makeFlow(store).setMap(site(), o.project, { repo: o.repo, index: { ...index, ...(o.label && { label: o.label }) }, chunks, root });
      const c = r.counts || {};
      console.log(`${r.repoKey}: ${c.files ?? 0} files · ${c.symbols ?? 0} symbols · ${c.edges ?? 0} edges · ${r.chunks} chunk${r.chunks === 1 ? '' : 's'}`);
    },
    overview: () => ask({}),
    query: () => ask({ query: args.join(' ') }),
    explain: () => ask({ explain: args[0] }),
    file: () => ask({ file: args[0] }),
    path: () => ask({ path: args.slice(0, 2) }),
    impact: () => ask({ impact: args[0] }),
    inside: () => ask({ inside: args[0] }),
    async drop() { need('project', 'repo'); console.log(await makeFlow(store).dropMap(site(), o.project, o.repo)); },
  },
};

const run = typeof commands[cmd] === 'function' ? commands[cmd] : commands[cmd]?.[sub];
if (!run) die(cmd === 'map' ? `usage: artiboard map <command> [options]\n\n${MAP_USAGE}` : USAGE);
try {
  await run();
  if (cmd !== 'serve') { store.close(); }
} catch (e) {
  const err = e instanceof BoardError ? e : toBoardError(e);
  die(`${err.code}: ${err.message}`);
}
