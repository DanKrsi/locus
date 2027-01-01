// The server side of Locus in a browser: who may come in, and the files of one GitHub repository.
//
// Everything is addressed by git's own names (a version's or a file's SHA), and answers are passed
// along as GitHub sends them, never held or decoded here: a 90 MB PDF costs this no memory and
// next to no processor time, which the free plan is short of.
//
// Settings (Cloudflare secrets; .dev.vars on this computer):
//   REPO          owner/name of the repository that holds the workspace
//   GITHUB_TOKEN  a key that can only read that repository
//   PEOPLE        {"Name": "their code", ...}: long random codes, one each (npm run web:invite)
//   BRANCH        optional; the repository's default branch otherwise
//   WORKSPACE     optional; the name shown at the top
//   EDIT          "yes" lets the people signed in change things; the key must then be able to write

const COOKIE = 'locus_session';
const DAYS = 90;
/** Shorter codes could be guessed; there is no other limit on trying. */
const MIN_CODE = 32;
const SHA = /^[0-9a-f]{40}$/;
/** A version as links write it (short or full), never a branch name or a path. */
const REV = /^[0-9a-f]{7,40}$/;

const enc = new TextEncoder();
const PRIVATE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...PRIVATE, 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const fail = (status, error) => json({ error }, status);

async function sign(key, text) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Compares in the same time whatever the difference (both sides are digests of equal length). */
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function people(env) {
  let all;
  try {
    all = Object.entries(JSON.parse(env.PEOPLE ?? ''));
  } catch {
    return null;
  }
  return all.length && all.every(([, code]) => typeof code === 'string' && code.length >= MIN_CODE) ? all : null;
}

/** The person a code belongs to. Every code is looked at, so the time taken tells nothing. */
async function whoseCode(all, code) {
  const given = await sign('code', code);
  let who = null;
  for (const [name, theirs] of all) if (same(given, await sign('code', theirs))) who = name;
  return who;
}

/** A session is signed with the person's own code: giving them a new code ends the old sessions. */
async function session(all, name, until) {
  const code = all.find(([n]) => n === name)[1];
  return `${encodeURIComponent(name).replaceAll('.', '%2E')}.${until}.${await sign(code, `session|${name}|${until}`)}`;
}

async function signedIn(request, all) {
  const raw = (request.headers.get('cookie') ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const m = raw?.match(/^([^.]+)\.(\d+)\.([0-9a-f]{64})$/);
  if (!m || Number(m[2]) < Date.now()) return null;
  let name;
  try {
    name = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  if (!all.some(([n]) => n === name)) return null;
  return same(raw, await session(all, name, m[2])) ? name : null;
}

const cookie = (value, seconds) => `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`;

/** Asks GitHub about the one repository this site shows. */
function github(env, path, accept = 'application/vnd.github+json', init = {}) {
  return fetch(`${env.GITHUB_API ?? 'https://api.github.com'}/repos/${env.REPO}${path && '/'}${path}`, {
    ...init,
    headers: {
      accept,
      'user-agent': 'locus-web',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      'x-github-api-version': '2022-11-28',
      ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
    },
  });
}

/** What went wrong at GitHub, in words for the person reading. */
function refused(res) {
  if (res.status === 401) return fail(502, "The site's key to the shared files has expired or was removed. Whoever set the site up needs to add a new one.");
  if ((res.status === 403 || res.status === 429) && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))
    return fail(503, 'GitHub is asking us to slow down. Try again in a few minutes.');
  if (res.status === 404 || res.status === 422 || res.status === 409) return fail(404, "That isn't in the shared files.");
  return fail(502, `The shared files couldn't be reached (GitHub answered ${res.status}).`);
}

/** Someone else saved first: the browser looks at what changed and tries again. */
const MOVED = () => fail(409, 'Someone else saved a moment ago.');

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
/** A path the workspace may hold on any computer, and never one of git's or GitHub's own. */
function goodPath(path) {
  if (typeof path !== 'string' || !path || path.length > 400) return false;
  return path.split('/').every((s) => s && !/^\.{1,2}$/.test(s) && !/^\.git/i.test(s) && !/[<>:"\\|?*\u0000-\u001f]/.test(s) && !/[. ]$/.test(s) && !RESERVED.test(s));
}

/** Why a change was turned down. */
async function unsaved(res) {
  // The version it goes on was just found, so "not found" is GitHub's way of saying "not with this key".
  if (res.status === 404 || (res.status === 403 && !res.headers.has('retry-after') && res.headers.get('x-ratelimit-remaining') !== '0'))
    return fail(502, "The site's key can only read the shared files. Whoever set the site up needs to let it write.");
  if (res.status === 422 || res.status === 413) return fail(422, "GitHub didn't accept this change.");
  return refused(res);
}

async function branchName(env) {
  if (env.BRANCH) return env.BRANCH;
  const res = await github(env, '');
  return res.ok ? (await res.json()).default_branch : null;
}

/**
 * Saves files as one version on top of `parent`, the version the browser made its changes to.
 * GitHub moves the branch only forward: if anyone saved since, it refuses, and nothing is lost.
 */
async function save(env, name, body) {
  const { parent, message, files } = body ?? {};
  if (!SHA.test(parent ?? '') || typeof message !== 'string' || !Array.isArray(files) || files.length > 2000) return fail(400, 'Not a change');
  const tree = [];
  for (const f of files) {
    if (!goodPath(f?.path)) return fail(400, `A file can't be called ${String(f?.path).slice(0, 100)}`);
    const entry = { path: f.path, mode: '100644', type: 'blob' };
    if (f.gone) tree.push({ ...entry, sha: null });
    else if (typeof f.content === 'string') tree.push({ ...entry, content: f.content });
    else if (SHA.test(f.sha ?? '')) tree.push({ ...entry, sha: f.sha });
    else return fail(400, 'Not a change');
  }
  const post = (path, data, method = 'POST') => github(env, path, undefined, { method, body: JSON.stringify(data) });
  const [branch, was] = await Promise.all([branchName(env), github(env, `git/commits/${parent}`)]);
  if (!was.ok) return refused(was);
  if (!branch) return fail(502, "The shared files couldn't be read.");
  let sha = (await was.json()).tree.sha;
  if (tree.length) {
    const made = await post('git/trees', { base_tree: sha, tree });
    if (!made.ok) return unsaved(made);
    sha = (await made.json()).sha;
  }
  const who = { name, email: 'web@locus.invalid', date: new Date().toISOString() };
  const commit = await post('git/commits', { message: message.replace(/\s+/g, ' ').trim().slice(0, 300) || 'Saved version', tree: sha, parents: [parent], author: who, committer: who });
  if (!commit.ok) return unsaved(commit);
  const next = (await commit.json()).sha;
  const moved = await post(`git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, { sha: next, force: false }, 'PATCH');
  if (moved.status === 422 || moved.status === 409) return MOVED();
  return moved.ok ? json({ sha: next }) : unsaved(moved);
}

/** Passes GitHub's answer straight along. What a SHA names never changes, so browsers keep it. */
function pass(res, type, forever, headers = {}) {
  if (!res.ok) return refused(res);
  return new Response(res.body, {
    headers: { ...PRIVATE, 'content-type': type, 'cache-control': forever ? 'private, max-age=31536000, immutable' : 'no-store', ...headers },
  });
}

/** The full SHA of a version, or of the newest one. */
async function commitSha(env, rev) {
  const res = await github(env, `commits/${rev ?? encodeURIComponent(env.BRANCH || 'HEAD')}`, 'application/vnd.github.sha');
  if (!res.ok) return { error: refused(res) };
  const sha = (await res.text()).trim();
  return SHA.test(sha) ? { sha } : { error: fail(502, "The shared files couldn't be read.") };
}

export async function onRequest(context) {
  try {
    return await answer(context);
  } catch {
    return fail(502, "The shared files can't be reached just now. Try again in a moment.");
  }
}

async function answer({ request, env, params }) {
  const [what, arg, ...rest] = params.path ?? [];
  const url = new URL(request.url);
  const all = people(env);
  if (!all || !/^[\w.-]+\/[\w.-]+$/.test(env.REPO ?? '')) return fail(500, "This site isn't set up yet.");

  if (request.method === 'POST') {
    // Only this site's own pages may sign someone in or out.
    if (request.headers.get('origin') !== url.origin) return fail(403, 'Not allowed');
    if (what === 'login' && !arg) {
      const { code } = await request.json().catch(() => ({}));
      const name = typeof code === 'string' && code.length <= 200 ? await whoseCode(all, code.trim()) : null;
      if (!name) return fail(401, "That invitation doesn't work. Check that you copied all of it, or ask for a new one.");
      const until = Date.now() + DAYS * 864e5;
      return json({ name }, 200, { 'set-cookie': cookie(await session(all, name, until), DAYS * 86400) });
    }
    if (what === 'logout' && !arg) return json({}, 200, { 'set-cookie': cookie('', 0), 'clear-site-data': '"cache"' });
    if ((what === 'blob' || what === 'save') && !arg) {
      const name = await signedIn(request, all);
      if (!name) return fail(401, 'Sign in first');
      if (env.EDIT !== 'yes') return fail(403, 'This site only shows the shared files.');
      if (what === 'save') return save(env, name, await request.json().catch(() => null));
      // A photo or document, already written out the way GitHub takes it, goes straight through.
      const made = await github(env, 'git/blobs', undefined, { method: 'POST', body: request.body, duplex: 'half' });
      return made.ok ? json({ sha: (await made.json()).sha }) : unsaved(made);
    }
    return fail(404, 'Not found');
  }
  if (request.method !== 'GET') return fail(405, 'Not allowed');

  const name = await signedIn(request, all);
  if (!name) return fail(401, 'Sign in first');
  if (rest.length) return fail(404, 'Not found');

  switch (what) {
    case 'me':
      return json({ name, edit: env.EDIT === 'yes', workspace: env.WORKSPACE || env.REPO.split('/')[1], id: (await sign('workspace', env.REPO)).slice(0, 12) });
    case 'head': {
      const r = await commitSha(env);
      return r.error ?? json({ sha: r.sha });
    }
    case 'version': {
      // A short SHA from a link, as the full one.
      if (!REV.test(arg ?? '')) break;
      const r = await commitSha(env, arg);
      return r.error ?? json({ sha: r.sha }, 200, { 'cache-control': 'private, max-age=31536000, immutable' });
    }
    case 'tree':
      if (!SHA.test(arg ?? '')) break;
      return pass(await github(env, `git/trees/${arg}?recursive=1`), 'application/json', true);
    case 'file':
      if (!SHA.test(arg ?? '')) break;
      return pass(await github(env, `git/blobs/${arg}`, 'application/vnd.github.raw+json'), 'application/octet-stream', true);
    case 'versions': {
      const q = new URLSearchParams({ per_page: '100' });
      if (SHA.test(url.searchParams.get('from') ?? '')) q.set('sha', url.searchParams.get('from'));
      const path = url.searchParams.get('path');
      if (path) q.set('path', path.replace(/^\/+/, ''));
      const page = Number(url.searchParams.get('page') ?? 1);
      if (Number.isInteger(page) && page > 1 && page <= 50) q.set('page', String(page));
      return pass(await github(env, `commits?${q}`), 'application/json', SHA.test(q.get('sha') ?? ''));
    }
  }
  return fail(404, 'Not found');
}
