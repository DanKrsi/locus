import { useState } from 'react';
import { Logo } from '../renderer/icons';

/** The door: a personal invitation, once per browser. */
export function SignIn({ problem, onCode }: { problem?: string; onCode(code: string): Promise<void> }) {
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState(problem);
  const [busy, setBusy] = useState(false);
  // The whole link pasted in works as well as the code in it.
  const code = (text.match(/#invite=([^&\s]+)/)?.[1] ?? text).trim();
  return (
    <main className="signin">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setWrong(undefined);
          await onCode(code).catch((err) => setWrong(String(err?.message ?? err)));
          setBusy(false);
        }}
      >
        <h1><Logo /> Locus</h1>
        <p>Open the invitation link you were sent, or paste it here. This browser then remembers you for 90 days.</p>
        <label htmlFor="invite">Your invitation</label>
        <input id="invite" type="password" autoComplete="current-password" autoFocus value={text} onChange={(e) => setText(e.target.value)} />
        {wrong && <p className="signin-wrong" role="alert">{wrong}</p>}
        <button className="primary" disabled={!code || busy}>{busy ? 'Opening…' : 'Open the workspace'}</button>
      </form>
    </main>
  );
}
