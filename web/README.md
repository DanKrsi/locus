# Locus in a browser

The same screens as the app, for someone who can't install it. Notes,
the map, documents and older versions show as in the app, and with `EDIT` on they can be changed.
**Workspace** shows every version, compares them and, with `EDIT` on, restores files, folders or everything.
Exports and Claude stay in the app. The files stay in a private GitHub repository;
Cloudflare Pages serves the site and passes files through after checking who is asking.

- `functions/api/[[path]].js`: the server. It only reaches the one repository, and saves only on top of
  the newest version (GitHub refuses anything else), so nobody's change is written over.
- `../src/web/drafts.ts`: changes wait in the browser, go out about 20 seconds after the last one, and
  are put together with other people's, or the person is asked. Restoring is here too (`putBack`):
  what isn't sent goes first, then the older files go on top as one new version for everyone. No
  history is rewritten, and a file someone else changed meanwhile is asked about, not replaced.
- `../src/core/restore.ts`: what a restore would change, decided the same way as in the app.
- `../src/web`: the sign-in page, and what answers the app's requests in place of the computer.
- `public/_headers`: what the page may load.

## Settings

Set in the Cloudflare project as secrets, never in a file that git keeps:

| Name | What |
|---|---|
| `REPO` | `owner/name` of the private repository |
| `GITHUB_TOKEN` | A fine-grained token for that repository alone, with Contents: Read-only, or Read and write for `EDIT` |
| `PEOPLE` | Who may come in, from `npm run web:invite -- https://address Ana Ben` |
| `EDIT` | Optional: `yes` lets the people signed in change things |
| `WORKSPACE` | Optional: the name shown at the top |
| `BRANCH` | Optional: a branch other than the main one |

Changing someone's code in `PEOPLE`, or removing them, signs them out everywhere.

## Trying it

`npm run test:web` makes a trip, stands in for GitHub, and reads the trip in a browser, all on this
computer. `npm run test:web-edit` does the same with two people changing it, and
`npm run test:web-history` with two people looking at and restoring older versions. Wrangler doesn't enforce Cloudflare's limits locally, so big files are only proven once
deployed.
