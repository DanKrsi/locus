// Makes a personal invitation for each person who may open the online workspace.
//   npm run web:invite -- https://address.pages.dev Ana Ben
// The codes are as good as passwords, so they go to a file git ignores and are never printed.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [site, ...names] = process.argv.slice(2);
if (!/^https:\/\/[^/]+$/.test(site ?? '') || !names.length) {
  console.error('Say the address and who is invited: npm run web:invite -- https://address.pages.dev Ana Ben');
  process.exit(1);
}
const file = join(resolve(import.meta.dirname, '..'), 'web', 'invitations.txt');
if (existsSync(file)) {
  console.error(`${file} is already there. Move or delete it first: new codes replace everyone's old ones.`);
  process.exit(1);
}
const people = Object.fromEntries(names.map((n) => [n, randomBytes(24).toString('base64url')]));
await writeFile(
  file,
  `Keep this private. Each link lets whoever has it in, as that person.\n\n${names.map((n) => `${n}: ${site}/#invite=${people[n]}`).join('\n')}\n\nFor Cloudflare, the secret PEOPLE is this whole line:\n${JSON.stringify(people)}\n`,
);
console.log(`Written to ${file}`);
