# Spec Deep Search

A private web app for searching construction specifications with Claude, the same way a Claude Project does, but with your own sign-in, your own projects, and a company-wide archive.

- **Sign-in pages of your own.** Username and password, no public sign-up. An admin adds people.
- **Projects.** Create a project, upload its spec PDFs, and open as many chats as you like inside it. Each project has two upload areas: **Project specs** (the job's own specifications) and **Other specs** (reference material such as owner design standards or company guidelines).
- **Company archive.** Every spec uploaded to any project joins one archive. Each chat can search its own project first and then everything else (a switch in the chat header turns this on or off).
- **Cited answers.** Claude runs several searches per question, reads the pages it needs, and cites file and page. Click a citation to see the page text, or open the original PDF at that page.
- **Scanned PDFs work.** Pages with no text layer are read by Claude vision (OCR) while the file uploads.

Hosted on Netlify (static site + Netlify Functions + Netlify Blobs). No database to set up.

---

## 1. Put the code on GitHub

Create an empty repository on GitHub (no README, no .gitignore), then pick one:

**Codespace (recommended).** Open the repository in a Codespace, drag `spec-deep-search.zip` into the file explorer, and run:

```bash
unzip spec-deep-search.zip
cp -r spec-deep-search/. .
rm -rf spec-deep-search spec-deep-search.zip
git add -A
git commit -m "Spec Deep Search: initial app"
git push
```

**Or from the GitHub web page.** Unzip on your computer, then drag the *contents* of the unzipped folder into Add file > Upload files. Dragging folders (not single files) keeps the `netlify`, `public`, `scripts` and `test` folders intact. Make sure `netlify.toml`, `package.json` and `package-lock.json` end up at the top level of the repository.

## 2. Deploy on Netlify

1. Add new site > Import an existing project > GitHub > choose the repository. Build settings come from `netlify.toml` (build command `npm run build`, publish directory `public`, Node 22). Do not change them.
2. Before the first deploy, open Site configuration > Environment variables and add the values below. Make sure each variable is available to **Functions** and at **runtime** (the default "all scopes" is fine).
3. Deploy. Any push to the main branch redeploys.

### Environment variables

| Name | Required | What it is |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Your Claude API key. |
| `SESSION_SECRET` | yes | A long random string that signs login cookies. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Changing it signs everyone out. |
| `ADMIN_USERNAME` | yes (first run) | Username of the first admin account. |
| `ADMIN_PASSWORD` | yes (first run) | Password of the first admin (8+ characters). Used only when no users exist yet. |
| `CLAUDE_MODEL` | no | Default chat model. Default `claude-sonnet-5-5`. Chats can also pick `claude-opus-5-5`. |
| `CLAUDE_OCR_MODEL` | no | Model that reads scanned pages. Default `claude-haiku-5-5`. |
| `CLAUDE_EFFORT` | no | `low`, `medium` (default) or `high`. Higher is slower and costs more. |
| `ANTHROPIC_API_URL` | no | Override the API address (for a gateway or proxy). |

### First sign-in

1. Open the site, sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
2. Click your name (top right) and change the password.
3. Admin > Add user for everyone else. They get a temporary password and choose their own at first sign-in.

### Smoke test (5 minutes)

1. Admin page shows "Claude API key set".
2. Create a project, drop in one text-based spec PDF. It should reach "Ready" and appear in the table.
3. Drop in one scanned PDF. The table should show an "N OCR" badge.
4. New chat > ask something the spec answers. You should see search steps, an answer, and citation chips. Click one.
5. Archive page > search a word from the spec.

## 3. Using it

- **Projects.** *Private* projects are listed only for their owner and admins. *Shared* projects can be opened and chatted in by every user. Either way, **uploaded specs join the company archive** and can be found by any signed-in user's chats and archive searches. Deleting a document or project removes it from the archive.
- **Project specs vs. Other specs.** Drop a file into the box that matches what it is. Chats search both, label every source as a project spec or an other spec, and will not present an other spec as a requirement of the job. Ask things like "Compare the other specs with the project specs on grounding" and Claude searches each kind separately and reports where they agree, conflict, or where one is silent. Wrong box? Click the pencil on a document and change its Type. Specs uploaded before this feature count as project specs.
- **Uploading.** PDF, TXT, MD and CSV. Keep the browser tab open until the file shows "Ready". Text is read in your browser, so large scanned files take a few minutes (about 3 pages are OCR'd at a time).
- **Chat.** Ask in plain language. Section numbers and product names help ("26 05 33 pull box gauge"). The *Company archive* switch controls whether other projects are searched. Answers label sources from other projects so they are not mistaken for requirements of the current job.
- **Verify numbers.** Pages read by OCR carry a warning in the viewer. Use "Open original PDF" to confirm gauges, voltages and ratings before relying on them.
- **Archive page.** Direct keyword search across everything, plus a list of all documents. A Type menu limits both the search and the list to project specs or other specs.

## 4. How it works

```
Browser                         Netlify Functions                     Claude API
-------                         -----------------                     ----------
pdf.js reads page text    --->  /api/documents/*  (store pages,
scanned page -> JPEG      --->  /api/ocr          ------------------> Haiku reads the page
file sliced into 3 MB parts ->  PUT .../parts/n   (Netlify Blobs)
question                  --->  /api/chats/:id/turn  (one round) -----> Sonnet picks searches
   (browser repeats until done)  search_specs / read_pages run here <-- tool calls
```

- **Why the browser reads the PDFs:** Netlify Functions accept request bodies of roughly 4.5 MB and run for at most 60 seconds, which is too small for spec PDFs. So the browser extracts text, OCRs scanned pages through `/api/ocr`, and uploads the original in small slices.
- **Why each question is several requests:** a deep search can take longer than 60 seconds in total, so each request does *one* round (one Claude call plus the searches it asked for). The browser keeps asking until the answer is done. If you close the tab mid-answer, reopen the chat and press Resume.
- **Search:** BM25 keyword ranking over page-sized passages (`netlify/lib/search.mjs`). Exact terms such as section numbers, product names and standards are what specs are full of, and Claude re-searches with synonyms. Passages from the current project get a ranking boost over the archive.
- **Storage:** Netlify Blobs stores named `sds-users`, `sds-projects`, `sds-docs`, `sds-index`, `sds-files`, `sds-chats`, `sds-auth`. Sign-in uses scrypt password hashes and signed HttpOnly cookies.

## 5. Costs (rough, at list prices)

- Chat: Sonnet 5.5 is $2 / $10 per million input / output tokens. A question that takes 4 to 6 search rounds typically lands between a few cents and about fifteen cents. Opus 5.5 costs about double.
- OCR: Haiku 5.5 reads a scanned page for well under a cent.
- Netlify Blobs and Functions usage counts against your Netlify plan.

## 6. Local development

```bash
npm install
cp .env.example .env     # fill in ANTHROPIC_API_KEY (and optionally the rest)
npm run dev              # http://localhost:8888, data stored in ./.data
npm test                 # search, auth and full API tests (no network needed)
```

Without a `.env`, the dev server signs you in as `admin` / `admin-dev-pw`.

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| "ANTHROPIC_API_KEY is not set" | Add it under Environment variables, make sure Functions can read it, then trigger a new deploy. |
| "SESSION_SECRET is not set" | Same. It must be at least 16 characters. |
| Everyone is signed out | `SESSION_SECRET` changed, or a user was disabled or had their password reset. |
| Answer says it "took too long" | Netlify stops a request at 60 seconds. Ask a narrower question, set `CLAUDE_EFFORT=low`, or use Sonnet instead of Opus. |
| Scanned PDF fails during "Reading scanned pages" | OCR needs the API key and credit. The upload is cleaned up automatically; try again. |
| Search seems to miss something | Rephrase with the spec's own words or a section number. Keyword search does not know synonyms, but Claude usually retries with some. |
| After updating search code | Admin > Rebuild search index. |

## 8. Things to know

- **Deploy previews share data.** Netlify Blobs stores are site-wide, so a deploy preview or branch deploy reads and writes the same data as production. Avoid destructive testing on previews.
- **Scale.** Search loads page indexes from Blobs per request. That is comfortable for a few hundred documents. If the archive grows far beyond that, the next step is moving the index to a database with full-text or vector search.
- **No live typing effect.** Search steps appear as they finish; the final answer appears when it is complete.
- **Tables in PDFs** are flattened to text. Scanned tables are transcribed row by row with ` | ` between cells.

## 9. Project layout

```
netlify.toml              build + headers (Content-Security-Policy etc.)
scripts/build.mjs         copies pdf.js / marked / DOMPurify into public/vendor
scripts/dev.mjs           local dev server (same API code, files instead of Blobs)
netlify/functions/api.mjs every /api/* route
netlify/lib/              auth, data, search (BM25), claude client, agent loop
public/                   the web app (plain ES modules, no framework)
public/js/ingest.js       in-browser PDF reading, OCR, chunked upload
test/                     node:test suites
```
