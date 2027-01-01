// What putting files back as they were in a version would do, worked out from what differs. The app
// (src/main/restore.ts) and the website (src/web/webApi.ts) each find the differences and write the
// files their own way, and decide here what goes back where.
import type { FileChange, RestorePlan } from '../shared/api.ts';
import { isCanvas } from './canvas.ts';
import { isMapItem } from './mapitem.ts';

/** Files that can carry a permanent identity: notes, flowcharts and map items. */
export const carriesId = (path: string) => /\.(md|markdown)$/i.test(path) || isCanvas(path) || isMapItem(path);

/**
 * `changes` lead from the version to the files now. A note that was renamed since, put back on its
 * own, gets its old contents under the name it has now, so links to it keep working; putting the
 * whole workspace back (`paths` null) brings the old names back too. `sameNote` tells whether the
 * identity in both files is the same one; `skip` names what is never touched.
 */
export async function planFrom(changes: FileChange[], paths: string[] | null, sameNote: (was: string, is: string) => Promise<boolean>, skip: (path: string) => boolean): Promise<RestorePlan> {
  const wanted = paths && new Set(paths);
  const plan: RestorePlan = { changed: [], back: [], extra: [] };
  for (const c of changes) {
    if (skip(c.path) || (c.from && skip(c.from))) continue;
    if (c.kind === 'renamed' && c.from) {
      if (!wanted) {
        plan.back.push({ path: c.from, from: c.from });
        plan.extra.push(c.path);
      } else if (wanted.has(c.from) || wanted.has(c.path)) {
        // Only an identity proves it is the same note; two that merely look alike stay two files.
        if (await sameNote(c.from, c.path)) plan.changed.push({ path: c.path, from: c.from });
        else if (wanted.has(c.from)) plan.back.push({ path: c.from, from: c.from });
      }
    } else if (wanted && !wanted.has(c.path)) continue;
    else if (c.kind === 'modified') plan.changed.push({ path: c.path, from: c.path });
    else if (c.kind === 'deleted') plan.back.push({ path: c.path, from: c.path });
    else plan.extra.push(c.path);
  }
  return plan;
}

/**
 * Takes a file that went and one that came for the same note renamed, when both carry the same
 * identity. `was` and `is` give the identity a file has in the older and the newer version.
 */
export async function pairById(changes: FileChange[], was: (path: string) => Promise<string | undefined>, is: (path: string) => Promise<string | undefined>): Promise<FileChange[]> {
  const went = changes.filter((c) => c.kind === 'deleted' && carriesId(c.path));
  const came = changes.filter((c) => c.kind === 'added' && carriesId(c.path));
  if (!went.length || !came.length) return changes;
  const [before, after] = await Promise.all([Promise.all(went.map((c) => was(c.path))), Promise.all(came.map((c) => is(c.path)))]);
  const from = new Map<string, string>();
  before.forEach((id, i) => id && !from.has(id) && from.set(id, went[i].path));
  const paired = new Map<string, string>();
  after.forEach((id, i) => {
    const old = id && from.get(id);
    if (!old) return;
    paired.set(came[i].path, old);
    from.delete(id);
  });
  const gone = new Set(paired.values());
  return changes
    .filter((c) => !(c.kind === 'deleted' && gone.has(c.path)))
    .map((c) => (c.kind === 'added' && paired.has(c.path) ? { path: c.path, from: paired.get(c.path), kind: 'renamed' as const } : c));
}
