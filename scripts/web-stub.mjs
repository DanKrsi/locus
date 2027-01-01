// Stands in for GitHub and Cloudflare on this computer: the few GitHub answers the website asks
// for, from a git folder here, and the website itself run by Wrangler.
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveGitBinary } from 'dugite';

const web = resolve(import.meta.dirname, '..', 'web');

/** Wrangler, wherever npx keeps it (LOCUS_WRANGLER otherwise); it isn't a dependency of the app. */
function wranglerPath() {
  const cache = join(process.env.LOCALAPPDATA ?? '', 'npm-cache', '_npx');
  const found = [process.env.LOCUS_WRANGLER, ...(existsSync(cache) ? readdirSync(cache).map((d) => join(cache, d, 'node_modules/wrangler/bin/wrangler.js')) : [])].find((p) => p && existsSync(p));
  if (!found) throw new Error('Wrangler is not on this computer yet: run "npx wrangler --version" once.');
  return found;
}

export async function fakeGitHub(root, token) {
  const bin = resolveGitBinary();
  const run = (args, { input, env } = {}) =>
    new Promise((ok, no) => {
      const p = execFile(bin, args, { cwd: root, maxBuffer: 64e6, env: { ...process.env, ...env } }, (e, out) => (e ? no(e) : ok(out.trim())));
      if (input !== undefined) p.stdin.end(input);
    });
  const git = (...args) => run(args);
  /** Saving, the way GitHub does it: blobs, then a tree, a commit, and a branch that only moves forward. */
  let trees = 0;
  const write = {
    blobs: async (b) => ({ sha: await run(['hash-object', '-w', '--stdin'], { input: Buffer.from(b.content, b.encoding) }) }),
    trees: async (b) => {
      const env = { GIT_INDEX_FILE: join(root, '.git', `web-index-${trees++}`) };
      await run(['read-tree', b.base_tree], { env });
      const had = new Set((await run(['-c', 'core.quotepath=off', 'ls-files'], { env })).split('\n'));
      let list = '';
      for (const e of b.tree) {
        if (e.sha === null && !had.has(e.path)) throw new Error('no such file');
        const sha = e.sha === null ? '0'.repeat(40) : e.content !== undefined ? (await write.blobs({ content: e.content, encoding: 'utf8' })).sha : e.sha;
        list += `${e.sha === null ? '0' : e.mode} ${sha}\t${e.path}\n`;
      }
      await run(['update-index', '--index-info'], { env, input: list });
      return { sha: await run(['write-tree'], { env }) };
    },
    commits: async (b) => ({ sha: await run(['commit-tree', b.tree, '-p', b.parents[0], '-m', b.message], { env: { GIT_AUTHOR_NAME: b.author.name, GIT_AUTHOR_EMAIL: b.author.email, GIT_COMMITTER_NAME: b.author.name, GIT_COMMITTER_EMAIL: b.author.email } }) }),
  };
  /** Set while testing: `readOnly` a key that can't write, `down` GitHub out of reach, `slow` milliseconds before a branch moves. */
  const mood = { readOnly: false, down: false, slow: 0 };
  const asked = [];
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    asked.push(req.url);
    if (mood.down) return req.socket.destroy();
    const send = (status, body, type = 'application/json') => res.writeHead(status, { 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${token}` || !req.headers['user-agent']) return send(401, { message: 'Bad credentials' });
    const at = u.pathname.replace(/^\/repos\/someone\/lisbon\//, '');
    try {
      if (u.pathname === '/repos/someone/lisbon') return send(200, { default_branch: 'main' });
      if (req.method !== 'GET') {
        const parts = [];
        for await (const c of req) parts.push(c);
        const body = JSON.parse(Buffer.concat(parts));
        if (mood.readOnly) return send(403, { message: 'Resource not accessible by personal access token' });
        if (req.method === 'PATCH' && at === 'git/refs/heads/main' && body.force === false) {
          if (mood.slow) await new Promise((r) => setTimeout(r, mood.slow));
          const head = await git('rev-parse', 'refs/heads/main');
          if ((await git('merge-base', head, body.sha)) !== head) return send(422, { message: 'Update is not a fast forward' });
          // Refused too when another save got in between the look and the move.
          return await git('update-ref', 'refs/heads/main', body.sha, head).then(() => send(200, {}), () => send(422, { message: 'Update is not a fast forward' }));
        }
        const what = at.match(/^git\/(blobs|trees|commits)$/)?.[1];
        if (req.method !== 'POST' || !what) return send(404, { message: 'Not Found' });
        return await write[what](body).then((r) => send(201, r), (e) => send(422, { message: e.message }));
      }
      let m;
      if ((m = at.match(/^git\/commits\/(\w{40})$/))) return send(200, { sha: m[1], tree: { sha: await git('rev-parse', `${m[1]}^{tree}`) } });
      if ((m = at.match(/^commits\/(.+)$/))) return send(200, await git('rev-parse', '--verify', `${decodeURIComponent(m[1])}^{commit}`), 'text/plain');
      if (at === 'commits') {
        const path = u.searchParams.get('path');
        const page = Number(u.searchParams.get('page') ?? 1);
        const out = await git('log', '--format=%H%x1f%aI%x1f%s%x1f%P%x1f%an', `--skip=${(page - 1) * 100}`, '-100', u.searchParams.get('sha') ?? 'HEAD', ...(path ? ['--', path] : []));
        return send(200, out.split('\n').filter(Boolean).map((l) => l.split('\x1f')).map(([sha, date, message, p, name]) => ({ sha, commit: { message, author: { name, date } }, parents: p.split(' ').filter(Boolean).map((s) => ({ sha: s })) })));
      }
      if ((m = at.match(/^git\/trees\/(\w+)$/))) {
        const out = await git('-c', 'core.quotepath=off', 'ls-tree', '-r', '-l', m[1]);
        return send(200, { truncated: false, tree: out.split('\n').map((l) => l.match(/^\d+ (\w+) (\w+)\s+(\d+)\t(.*)$/)).map(([, type, sha, size, path]) => ({ type, sha, size: +size, path })) });
      }
      if ((m = at.match(/^git\/blobs\/(\w+)$/))) {
        const p = spawn(bin, ['cat-file', 'blob', m[1]], { cwd: root });
        res.writeHead(200, { 'content-type': 'application/vnd.github.raw+json' });
        return p.stdout.pipe(res);
      }
      send(404, { message: 'Not Found' });
    } catch {
      send(404, { message: 'Not Found' });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, asked, git, mood, close: () => (server.closeAllConnections(), server.close()) };
}

export async function runSite(settings, port) {
  const args = [wranglerPath(), 'pages', 'dev', '--port', String(port), '--ip', '127.0.0.1', '--log-level', 'warn', '--show-interactive-dev-session=false'];
  for (const [k, v] of Object.entries(settings)) args.push('--binding', `${k}=${v}`);
  const p = spawn(process.execPath, args, { cwd: web, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
  let log = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (log += d));
  const url = `http://localhost:${port}`;
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 300))) {
    if (await fetch(`${url}/api/me`).then((r) => r.status === 401 || r.status === 500, () => false)) break;
    if (Date.now() > end || p.exitCode !== null) throw new Error(`The site didn't start:\n${log}`);
  }
  return {
    url,
    pid: p.pid,
    log: () => log,
    // Wrangler runs the site in a process of its own: end both.
    close: () => new Promise((r) => (process.platform === 'win32' ? execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], () => r()) : (p.kill(), r()))),
  };
}
