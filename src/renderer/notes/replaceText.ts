import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';

/** Changes the editor to `text` in one step (so Ctrl+Z undoes it), touching only what differs. */
export function replaceText(view: EditorView, text: string) {
  const old = view.state.sliceDoc();
  if (old === text) return;
  const max = Math.min(old.length, text.length);
  let start = 0;
  while (start < max && old.charCodeAt(start) === text.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && old.charCodeAt(old.length - 1 - end) === text.charCodeAt(text.length - 1 - end)) end++;
  view.dispatch({
    changes: { from: start, to: old.length - end, insert: text.slice(start, text.length - end) },
    // Its own undo step, never joined to typing just before it.
    annotations: isolateHistory.of('full'),
  });
}
