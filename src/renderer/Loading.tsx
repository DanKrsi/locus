import { useEffect, useState } from 'react';
import { loadProgress, onLoadProgress, sourceKey, type FileSource, type LoadProgress } from './files';

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;

/**
 * What a document pane shows while a file is on its way: the file's name and a bar. Reading a large
 * file, the bar fills as the main process reports how much it has read; after that (or for a file
 * read at once) it moves without a measure while the document is opened. A file that takes a while
 * says why, since a file kept online only by OneDrive is downloaded before it can be read.
 */
export function Loading({ name, source, opening }: { name: string; source?: FileSource; opening?: boolean }) {
  const key = source ? sourceKey(source) : '';
  const [p, setP] = useState<LoadProgress | null>(() => (key ? loadProgress(key) ?? null : null));
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setP(key ? loadProgress(key) ?? null : null);
    if (!key) return;
    return onLoadProgress((ev) => ev.key === key && setP(ev));
  }, [key]);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(t);
  }, []);
  const reading = !opening && p && p.done < p.total;
  const pct = reading ? Math.floor((p.done / p.total) * 100) : 0;
  return (
    <div className="empty loading" role="status" aria-live="polite">
      <div>{reading || !opening ? `Loading ${name}…` : `Opening ${name}…`}</div>
      <div
        className={`load-bar${reading ? '' : ' indeterminate'}`}
        role="progressbar"
        aria-label={`Loading ${name}`}
        {...(reading ? { 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct } : {})}
      >
        <div className="load-fill" style={reading ? { width: `${pct}%` } : undefined} />
      </div>
      {reading && (
        <div className="muted load-amount">
          {pct}% · {mb(p.done)} of {mb(p.total)}
        </div>
      )}
      {slow && (
        <div className="muted load-why">
          Large files take a moment. A file kept online only (by OneDrive, for one) is downloaded to this computer first.
        </div>
      )}
    </div>
  );
}
