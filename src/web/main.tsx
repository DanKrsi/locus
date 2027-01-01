// Locus in a browser: signs the reader in, puts the website's answers where the app expects the
// computer's (window.api), and only then loads the app itself.
import { createRoot } from 'react-dom/client';
import '../renderer/styles.css';
import './web.css';
import { SignIn } from './SignIn';
import { changesBetween, find, lookAgain, responseFor, me, SignedOut, signIn, signOut, treeAt, versionsOf, whenSignedOut, type Me } from './workspace';
import { clashes, listen, look, onSaveState, send, startDrafts, unsent, working } from './drafts';
import { webApi } from './webApi';

const root = createRoot(document.getElementById('root')!);
const LOOK_EVERY = 20_000;

const words = (e: unknown) => String((e as Error)?.message ?? e);

/** An invitation is the site's address with the code after "#", which browsers never send anywhere. */
function invitation(): string | null {
  const code = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (code) history.replaceState(null, '', location.pathname);
  return code;
}

function askToSignIn(problem?: string) {
  document.title = 'Locus';
  root.render(
    <SignIn
      problem={problem}
      onCode={async (code) => {
        await signIn(code);
        await start();
      }}
    />,
  );
}

const FIRST = ['/Start here.md', '/notes/Start here.md', '/README.md'];

/** The note saved most recently, looking back a few versions. */
async function newestNote(): Promise<string | undefined> {
  for (const v of (await versionsOf()).slice(0, 5)) {
    if (!v.parent) return;
    const changed = changesBetween(await treeAt(v.parent), await treeAt(v.sha)).find((c) => c.kind !== 'deleted' && /\.md$/i.test(c.path));
    if (changed && (await treeAt()).files.has(changed.path)) return changed.path;
  }
}

/** The first time, something is already open: the starting note, or else the one worked on last. */
async function openSomething(who: Me) {
  const key = `session:web:${who.id}`;
  if (localStorage.getItem(key)) return;
  const notes = [...(await treeAt()).files.keys()].filter((p) => /\.md$/i.test(p) && !p.startsWith('/.locus/')).sort();
  const first = FIRST.find((p) => notes.includes(p)) ?? (await newestNote().catch(() => undefined)) ?? notes[0];
  if (first) localStorage.setItem(key, JSON.stringify({ notes: [first], activeNote: first }));
}

let started = false;
async function start() {
  const who = await me();
  await lookAgain();
  await openSomething(who);
  if (started) return location.reload();
  started = true;
  const changed = new Set<(paths: string[]) => void>();
  const onClash = new Set<(paths: string[]) => void>();
  listen({ files: () => changed.forEach((cb) => cb([])), clash: (paths) => onClash.forEach((cb) => cb(paths)) });
  if (who.edit) await startDrafts(who);
  Object.assign(window, {
    api: webApi(who),
    locusWeb: {
      readOnly: !who.edit,
      name: who.name,
      file: async (path: string) => {
        const e = find(await working(), path);
        if (!e) throw new Error(`${path.slice(1)} isn't in the shared files.`);
        return responseFor(e);
      },
      onSaveState,
      onClash: (cb: (paths: string[]) => void) => {
        onClash.add(cb);
        if (clashes().length) cb(clashes());
      },
      signOut: async () => {
        if (unsent()) await send();
        if (clashes().length) throw new Error(`Choose what to keep of ${clashes().map((p) => p.slice(1)).join(', ')} first: your version is only in this browser.`);
        await signOut();
        location.reload();
      },
    },
    locusEvents: { onOpenRequest: () => undefined, onFilesChanged: (cb: (paths: string[]) => void) => changed.add(cb), onUpdateStatus: () => undefined },
  });
  // Offline for a moment: the next look finds out.
  const glance = () => void (document.hidden || look().catch(() => undefined));
  setInterval(glance, LOOK_EVERY);
  document.addEventListener('visibilitychange', glance);
  // Leaving with something not sent: the browser asks, which is the time it takes to send it.
  window.addEventListener('beforeunload', (e) => {
    if (!unsent()) return;
    void send().catch(() => undefined);
    e.preventDefault();
  });
  whenSignedOut(() => location.reload());
  await import('pdfjs-dist/web/pdf_viewer.css');
  await import('../renderer/maps/maps.css');
  const { App } = await import('../renderer/App');
  document.title = `${who.workspace} · Locus`;
  root.render(<App />);
}

(async () => {
  const code = invitation();
  try {
    if (code) await signIn(code);
    await start();
  } catch (e) {
    askToSignIn(e instanceof SignedOut ? (code ? words(e) : undefined) : words(e));
  }
})();

