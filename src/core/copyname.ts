/** Name for the second copy kept by "Keep both": "Loads (Jane's copy).xlsx". */
export function copyName(path: string, author: string): string {
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  const stem = dot > slash ? path.slice(0, dot) : path;
  const ext = dot > slash ? path.slice(dot) : '';
  const who = author.split(/\s+/)[0] || 'their';
  return `${stem} (${who === 'their' ? 'their' : who + "'s"} copy)${ext}`;
}
