# Spec Deep Search

A private web app for searching construction specifications with Claude, the same way a Claude Project does, but with your own sign-in, your own projects, and a company-wide archive.

- **Sign-in pages of your own.** Username and password, no public sign-up. An admin adds people.
- **Projects.** Each project opens on its **Chat**. Four buttons across the top take you around it: **Chat**, **Project setup** (upload specs and tick which ones Claude reads), **RFI review** and **Submittal review**.
- **Project specs vs. Other specs.** Setup has two upload areas: **Project specs** (the job's own specifications) and **Other specs** (reference material such as the owner's design standards). Tick or untick each spec to choose what the project's chat, RFI review, submittal review and conflict scan read.
- **Submittal pre-review.** Upload a submittal and Claude checks it against the ticked specs before it goes to the GC/CM, flags where the project spec and the owner standard disagree, and says whether it is ready, needs fixes, or should be held.
- **RFI review.** Describe an issue or paste a draft RFI. Claude checks whether the specs already answer it, then drafts or tightens the RFI.
- **History that teaches the next job.** Every question, review and RFI is logged company-wide. When you record how an RFI or submittal turned out, later chats on other jobs find it and warn you ("on OML the owner standard governed; the RFI confirmed it"). Optional feed to the Dinto Technologies Hub.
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
| `HUB_FEED_URL` | no | Where to send the activity feed (Dinto Technologies Hub). Must be `https://`. The feed is off unless this and `HUB_API_KEY` are both set. |
| `HUB_API_KEY` | no | Key for the Hub, sent as `Authorization: Bearer <key>` and `x-api-key`. |
| `HUB_APP_NAME` | no | Name this app reports to the Hub. Default `spec-deep-search`. |

### First sign-in

1. Open the site, sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
2. Click your name (top right) and change the password.
3. Admin > Add user for everyone else. They get a temporary password and choose their own at first sign-in.

### Smoke test (5 minutes)

1. Admin page shows "Claude API key set".
2. Create a project. You land on **Project setup**. Drop one text-based spec PDF into Project specs. It should reach "Ready" and appear in the table with a tick box.
3. Drop in one scanned PDF. The table should show an "N OCR" badge.
4. Click **Chat** at the top and ask something the spec answers. You should see search steps, an answer, and citation chips. Click one.
5. Archive page > search a word from the spec.
6. **Submittal review** > upload any PDF as a submittal > **Pre-review**. You should get a verdict and citations. Then open **History**: the question and the review are both there.

## 3. Using it

### Projects and the four buttons

*Private* projects are listed only for their owner and admins. *Shared* projects can be opened and used by every user. Either way, **uploaded specs join the company archive** and can be found by any signed-in user's chats and archive searches. Deleting a document or project removes it from the archive. Submittals are the exception: they stay with their project and are never added to the archive.

| Button | What is there |
|---|---|
| **Chat** (the project's main page) | Ask in plain language. Section numbers and product names help ("26 05 33 pull box gauge"). A chip at the top shows how many specs are in use. The *Company archive* switch controls whether other projects are searched. |
| **Project setup** | Upload **Project specs** and **Other specs**, and tick which ones the project reads. Also edit or delete the project, and run a **Conflict scan**. |
| **RFI review** | Start an RFI from an issue or a draft, and see the project's RFIs with how each was answered. |
| **Submittal review** | Upload submittals, pre-review them, and see each review's verdict and outcome. |

- **Ticking specs.** Untick a spec and this project's chat, RFI review, submittal review and conflict scan stop reading it. It stays in the company archive, so other projects can still find it. The header box ticks or unticks a whole section. Anyone who can open a shared project can change the ticks, and the change applies to everyone using that project.
- **Project specs vs. Other specs.** Drop a file into the box that matches what it is. Answers label every source as a project spec, an other spec or a submittal, and never present an other spec as a requirement of the job. Wrong box? Click the pencil on a document and change its Type. Documents uploaded before these features count as project specs.
- **Uploading.** PDF, TXT, MD and CSV. Keep the browser tab open until the file shows "Ready". Text is read in your browser, so large scanned files take a few minutes (about 3 pages are OCR'd at a time).
- **Verify numbers.** Pages read by OCR carry a warning in the viewer. Use "Open original PDF" to confirm gauges, voltages and ratings before relying on them.
- **Archive page.** Direct keyword search across everything, plus a list of all documents. A Type menu limits both the search and the list to project specs or other specs.

### Submittal pre-review

On **Submittal review**, upload the package (it stays with the project) and click **Pre-review**. Claude reads the submittal, checks each requirement against the ticked project specs, checks the ticked other specs too, and searches the company History for earlier cases. The answer starts with a verdict badge (*Ready to submit*, *Fix before submitting* or *Hold*) and cites the submittal, the spec and the other spec side by side. If the project spec and the owner standard disagree, it says so and quotes both. **Draft RFI from this review** turns those conflicts into an RFI in one click. When the GC/CM answers, click **Record outcome**.

### RFI review

On **RFI review**, describe the issue, or paste the RFI you wrote. Claude checks whether the documents already answer it (so you do not send an RFI you do not need), quotes any project-vs-other-spec conflict, looks for earlier RFIs on the same topic on any job, then writes a ready-to-send RFI or tightens your draft. When the design team answers, click **Record the answer**.

### Conflict scan

On **Project setup**, **Scan for conflicts** compares the ticked Other specs with the ticked Project specs across the highest-risk topics (or the focus you give it) and lists where they disagree, before a submittal is returned. It needs at least one ticked spec of each kind.

### History: how the next job learns from this one

- Every finished question, review, RFI and scan is saved to the company **History** (top bar) with the question, the answer and the sources. Plain questions are saved only when Claude actually searched the specs.
- **Record outcome** (on a review or RFI, or on the History page) stores what really happened: *Answered*, *Approved*, *Approved as noted*, *Revise and resubmit*, *Rejected*, plus a sentence or two. This is what makes it useful later. Example: *"OML cameras were returned revise and resubmit against the project spec. RFI confirmed the Yale standard governs. Approved on resubmittal."*
- On a later job, chats, reviews and RFIs search History automatically. When a similar case exists they add a **Precedent** note with what happened, and when the project spec and another spec disagree they open with a **Heads-up: conflict**. Claude treats history as an earlier case to check, never as a requirement of the current job.
- **Privacy.** History is company-wide on purpose: any signed-in user can read it, **including questions asked in private projects**, and it stays after a project is deleted. Remove an entry from the History page (its author, the project owner or an admin can).
- Search over History is keyword-based, like the specs. It finds "camera resolution" when the earlier entry says the same words.

### Dinto Technologies Hub feed (optional)

Set `HUB_FEED_URL` and `HUB_API_KEY` in Netlify and redeploy, and the app sends its activity to the Hub as it happens. Admin > *Dinto Technologies Hub feed* shows the status, **Send a test event**, and **Send everything so far** (backfills all history). A failed delivery never affects the app; it is shown on that card.

Each request is a `POST` of JSON with `Authorization: Bearer <key>` and `x-api-key: <key>`:

```json
{
  "schema": "dinto.hub.event/1",
  "app": "spec-deep-search",
  "sentAt": "2026-12-04T13:00:00.000Z",
  "events": [
    {
      "id": "spec-deep-search:history.created:ab12cd34:1796389200000",
      "event": "history.created",
      "occurredAt": "2026-12-04T13:00:00.000Z",
      "actor": { "id": "…", "username": "john", "name": "John" },
      "project": { "id": "…", "name": "Yale OML" },
      "data": { "type": "rfi", "title": "…", "question": "…", "answer": "…", "outcome": "", "outcomeStatus": "" }
    }
  ]
}
```

Events: `history.created` and `history.updated` (a question, review, RFI or scan, and later its recorded outcome), `document.created` (file name, type, pages, project; **never the file's contents**), and `hub.test`. `id` is stable, so the Hub can ignore repeats. Whoever builds the Hub endpoint should accept this shape; the details are in `netlify/lib/feed.mjs`.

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
- **Guided modes** (pre-review, RFI, scan) use the same loop with a different instruction and more rounds (up to 14), and long reports continue across several Claude calls so no single request runs past the 60-second limit.
- **Storage:** Netlify Blobs stores named `sds-users`, `sds-projects`, `sds-docs`, `sds-index`, `sds-files`, `sds-chats`, `sds-auth`, `sds-history`. Sign-in uses scrypt password hashes and signed HttpOnly cookies.

## 5. Costs (rough, at list prices)

- Chat: Sonnet 5.5 is $2 / $10 per million input / output tokens. A question that takes 4 to 6 search rounds typically lands between a few cents and about fifteen cents. Opus 5.5 costs about double.
- Submittal pre-reviews, RFI reviews and conflict scans use more rounds than a chat question (up to 14), so expect them to cost several times a normal question. Costs have not been measured against your real specs; watch the first few in your Anthropic usage page.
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
- **History quality.** History is only as good as what gets recorded. A review that nobody recorded the outcome for still shows up, marked "outcome: not recorded", and Claude is told to treat it as unconfirmed.
- **Ticked specs are a project setting, not a permission.** They change what this project's chats read. They do not hide a spec from the company archive.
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
public/js/docs.js         upload box, document table and edit/delete dialogs (setup + submittals)
public/js/runs.js         lists of RFIs, reviews and scans with their outcomes
public/js/views/          one file per page: chat, setup, rfi, submittals, history, archive, admin
netlify/lib/agent.mjs     the search loop and the chat / review / RFI / scan prompts
netlify/lib/history.mjs   company history log and its search
netlify/lib/feed.mjs      optional feed to the Dinto Technologies Hub
test/                     node:test suites
```
