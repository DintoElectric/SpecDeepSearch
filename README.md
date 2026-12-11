# Spec Deep Search

A private web app for searching construction specifications with Claude, the same way a Claude Project does, but with your own sign-in, your own projects, and a company-wide archive.

- **Sign-in pages of your own.** Username and password, no public sign-up. An admin adds people.
- **Projects.** Each project opens on its **Chat**. Four buttons across the top take you around it: **Chat**, **Project setup** (upload specs and tick which ones Claude reads), **RFI review** and **Submittal review**.
- **Project specs vs. Other specs.** Setup has two upload areas: **Project specs** (the job's own specifications) and **Other specs** (reference material such as the owner's design standards). Tick or untick each spec to choose what the project's chat, RFI review, submittal review and conflict scan read.
- **Library of standards.** Owner standards such as Yale's are stored once, as one bundle with dated revisions, and any job can attach the revision that was in effect when it was bid or awarded. No more uploading the Yale specs to every project.
- **Contract documents.** Upload the contract (exhibits, tools and equipment lists, general conditions) to a project and its chats, RFI reviews and submittal reviews read it every time.
- **Update check.** The app looks at the owner's standards web page about every three months, and whenever you press a button, and raises an alert when something looks newer than what the Library holds.
- **Duplicate purge.** The same file is not stored twice, and Admin can clean up copies that were uploaded before.
- **Submittal pre-review.** Upload a submittal and Claude checks it against the ticked specs before it goes to the GC/CM, flags where the project spec and the owner standard disagree, and says whether it is ready, needs fixes, or should be held.
- **RFI review.** Describe an issue or paste a draft RFI. Claude checks whether the specs already answer it, then drafts or tightens the RFI.
- **History that teaches the next job.** Every question, review and RFI is logged company-wide. When you record how an RFI or submittal turned out, later chats on other jobs find it and warn you ("on OML the owner standard governed; the RFI confirmed it"). Optional feed to the Dinto Technologies Hub.
- **Chats and documents in the Hub.** Optionally, each chat is copied to the Dinto Technologies Hub after every answer, and the text of every document a person uploads (specs, submittals, contract documents, Library standards) is kept in that person's private memory there. The Hub Assistant looks in it only when they ask about a chat or a document.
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
| `HUB_ORIGIN` | no | The Hub's address, like `https://your-hub.netlify.app`. Chats and documents are copied to the Hub only when this and `CHAT_IMPORT_KEY` are both set. Must be `https://` (or `http://localhost` while developing). |
| `CHAT_IMPORT_KEY` | no | The same secret the Hub has as `CHAT_IMPORT_KEY`. |
| `HUB_CHAT_SOURCE` | no | The short name the Hub shows for these chats and documents ("Chat from spec-search"). Default `spec-search`. Lowercase letters, numbers and dashes. |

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
| **Project setup** | Set the **bid and award dates**. Specs live in two **folders**, **Project specs** and **Other specs** (closed by default; click one to upload into it and see its files). **Add to Library** under each folder stores those specs in the company Library. Also upload **Contract documents**, attach **Library standards** (and pick the revision), tick which specs the project reads, edit or delete the project, and run a **Conflict scan**. |
| **RFI review** | Start an RFI from an issue or a draft, and see the project's RFIs with how each was answered. |
| **Submittal review** | Upload submittals, pre-review them, and see each review's verdict and outcome. |

- **Ticking specs.** Untick a spec and this project's chat, RFI review, submittal review and conflict scan stop reading it. It stays in the company archive, so other projects can still find it. The header box ticks or unticks a whole section. Anyone who can open a shared project can change the ticks, and the change applies to everyone using that project.
- **Project specs vs. Other specs.** Drop a file into the box that matches what it is. Answers label every source as a project spec, an other spec or a submittal, and never present an other spec as a requirement of the job. Wrong box? Click the pencil on a document and change its Type. Documents uploaded before these features count as project specs.
- **Uploading.** PDF, TXT, MD and CSV. Keep the browser tab open until the file shows "Ready". Text is read in your browser, so large scanned files take a few minutes (about 3 pages are OCR'd at a time).
- **Verify numbers.** Pages read by OCR carry a warning in the viewer. Use "Open original PDF" to confirm gauges, voltages and ratings before relying on them.
- **Archive page.** Direct keyword search across everything, plus a list of all documents. A Type menu limits both the search and the list to project specs or other specs.

### Library: owner standards with revisions

**Library** (top bar) holds standards that several jobs share, such as the Yale Design Standards. Each standard is a **bundle** with dated **revisions**.

- **Create a standard** (name, publisher, and an admin can add the owner's web address). Then **New revision**: type the revision date (the date the owner issued that set) and drop the files in. A new revision starts with the earlier revision's files, so you only upload what changed. A file that did not change is stored once and shared by every revision that uses it. A file that replaces an earlier one in the new revision (same section number) takes its place there only; older revisions keep theirs. **Compare** lists what was added, replaced or removed between two revisions.
- **File dates.** If a file name carries a date (for example `26 05 33 Raceway and Boxes_08_01_17.pdf` or `..._20220328.pdf`), the app reads it and shows "File dated Aug 1, 2017". It is a hint from the name, not proof.
- **Add specs to the Library from a job.** On **Project setup**, **Add to Library** sits under the **Project specs** folder and under the **Other specs** folder. It moves that folder's files into a standard (an existing one, or a new one you name) as one dated revision, and binds the job to it. Nothing is preselected for the standard, so job specs cannot land in an owner's bundle by accident.
  - **Other specs** (such as the Yale standards) become a bundle other jobs can attach too.
  - **Project specs** keep their role: the job still reads them as its own project specs, and answers label them that way, not as reference material. They show under the Project specs folder as "Project specs stored in the Library". A standard a job uses as its project specs cannot also take its reference specs.
  - Revision date: use the date the owner issued the set (the newest date on the files is suggested), not the day you downloaded it.
  - Anyone who can open the project can do this. A revision that another job already reads is protected, as for any upload.
- **Attach to a job.** On **Project setup**, set the **Bid date** and **Award date**, then **Attach from Library**. The app suggests the revision that was in effect on the award date (and shows the one in effect at bid). It never picks the newest revision just because it is newest, and it does not guess when there is no award date. You decide, and the choice is recorded with who made it and when. Which revision actually binds depends on your contract's wording (see the example below); the dates are a starting point.
- **Locked to that revision.** From then on the project's chats read only that revision. If the owner issues a newer one, the project is told one exists and stays where it is unless someone deliberately changes it. A revision that a project uses cannot be changed or deleted by a regular user.
- **Untick files** of the bound revision on that project, the same way as other specs.
- **The Archive** lists Library files by name ("Library: Yale Camera Standards, revision Mar 28, 2022") and chats that search the archive label anything outside the project's own revision "NOT this project's revision".

Example from OML: Yale updated its standard in the middle of a job and the GC said the new one applied. The project was attached to the revision in effect at award, so the answer shows that revision, notes that a newer one exists, and says it applies only if the contract or a change order says so.

### Contract documents

On **Project setup**, upload the contract (and anything else that binds the job) to **Contract documents**. They are **always read** by this project's chats, RFI reviews, submittal reviews and conflict scans, so there is no tick box. Questions such as "what does the contract require for tools?" search them first. Example from OML: the contract called for dual-handle pistol-grip band saws; a search of the contract documents finds that line, so the question is answered before anyone fights the GC.

Contract documents and submittals are private to their project: they are **never added to the company archive** and only people who can open the project can read them. The History log can still record a question and answer from a project, as before. If the Hub link is switched on (see *Chats and documents in the Dinto Technologies Hub*), the text of the documents a person uploads is also kept in that person's own private memory in the Hub, and nowhere else there.

### Checking whether a standard has been updated

On a standard's page, **Is it current?** shows when it was last checked and what was found.

- **Automatically.** Netlify runs a scheduled task once a day. It only acts when a standard's check is due (every 90 days by default; an admin can change that per standard). It never changes your files.
- **Check the website now.** Runs the same check on demand (one per minute at most).
- **I checked it myself.** Record that someone compared the owner's site by hand, with a note.
- **What it looks at.** The standard's web page (an admin sets the address, and which divisions to watch, for example 26, 27, 28). It reads the list of PDF links and, for each, the file's date and size from the web server. **Nothing is downloaded.** It compares that with its last look and with the revision dates in the Library.
- **If it finds something**, the Library link shows a dot, the standard shows an alert listing the files that look new or changed, and the Hub feed gets an event. Download the new files from the owner's site and add them as a new revision, then **Acknowledge** the alert. Projects already bound to an older revision keep reading it.
- **If it cannot check** (the site was down, the page changed shape), it says "could not check", never "unchanged".
- **Limits.** This is a best-effort tripwire, not a guarantee. A file replaced under the same name, date and size is not noticed, and the owner's web server may not report dates. The owner's website and the contract govern. Keep checking by hand when it matters, and record it.

### Archive cleanup (admin)

**Admin > Archive cleanup** finds files stored more than once (same words, even if the file bytes differ) and offers to:

- **Remove extra copies** of a file within one job (nothing else is removed, and old citations keep opening, because the removed copy is redirected to the kept one);
- **Merge a job's copy into the Library** when the Library already holds the same file, so only the Library copy remains and the job reads it through its bound revision;
- **Add a job's specs to a Library standard** (project specs or other specs), as one dated revision. The job is bound to that revision, its tick marks carry over, and the files leave the job's own uploads. This is the same as **Add to Library** on the job's own Project setup page.

Nothing is deleted until you choose. Going forward, uploading a file that is already stored is caught for you: if the Library has it, the app says so and links to it; if another job has it, you can still add it to this job on purpose ("Add it to this project anyway"); if this job has it, it is skipped.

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

### Chats and documents in the Dinto Technologies Hub (optional)

Each chat can be copied to the Hub, where it shows up under **Assistant** as a read-only "Chat from spec-search" in that person's own list. The text of every document a person uploads is kept in that person's memory in the Hub too. The Hub Assistant looks in either one only when they ask about it later ("what did we find about pull box gauge on Yale?", "what does the contract say about liquidated damages?"). To connect:

1. Make a secret: any random string of 16 or more characters.
2. In the **Hub's** Netlify site, add the environment variable `CHAT_IMPORT_KEY` = the secret, then redeploy the Hub (with the Hub files from the same update).
3. In **this app's** Netlify site, add `HUB_ORIGIN` = the Hub's address (for example `https://your-hub.netlify.app`) and `CHAT_IMPORT_KEY` = the same secret, then redeploy.
4. Here: Admin > *Chats and documents in the Dinto Technologies Hub* shows whether it is connected. **Send existing chats** and **Send existing documents** copy what was here before this was switched on (safe to run again; the Hub keeps one copy of each).

From then on a chat is copied after every finished answer and a document is copied as soon as it has been read (the upload finishes first; the copy follows). A failure never affects the app and is shown on that Admin card. Once an hour a scheduled function (`netlify/functions/hub-sync.mjs`) sends anything that was missed, for example while the Hub was down, and tries again the people who were skipped.

**Who it belongs to.** People are matched by **username**. The Hub tries the exact username first, then the one account whose name before an `@` is the same, so `jdinto` here finds `jdinto@company.com` in the Hub and the other way round. If two Hub accounts would match, nothing is guessed. A chat or document goes to the person who started or uploaded it and only that person can reach it in the Hub. If the Hub has no such person (or the account is view-only there), it is skipped and the Admin card lists the person by name; type their Hub username (a short name or an email address, exactly as it is in the Hub) next to their name and **Save** if it is different, or add them in the Hub, then click **Send existing chats** and **Send existing documents**. Someone else adding to a chat in a shared project does not change the Hub's copy.

**What is sent:**
- *Chats:* the title (project name and chat title) and the questions and answers, with citations written as "[file name, p. 3]". The last 200 messages of a chat are kept. Submittal reviews, RFI checks and conflict scans are chats too, so they are copied the same way, to their owner only.
- *Documents:* the extracted text of each page, with the file name, the kind (project spec, other spec, submittal, contract), the project and the upload date. This includes submittals, contract documents and Library standards, because the person asked for everything they upload to be remembered. Text only: **never** the files themselves. A document the Hub's limits do not allow (more than 5,000 pages or 12 million characters) is listed as "not taken" and is not retried until it changes.

**What is removed.** Deleting a document here removes it from the Hub's memory too (if the Hub cannot be reached at that moment, the removal is kept and tried again every hour). Deleting a chat here does not delete the Hub's copy; the person can delete it there under Assistant.

**What the Hub does with it.** Documents are stored in the Hub under the person's name and are not shown on any screen there. The Hub Assistant has two tools for them (search and list) and is told to use them only when the person asks about a document. When it does, the matching pages go to the AI model as part of that one answer, like the pages the Spec Deep Search app itself sends.

### Dinto Technologies Hub feed (optional)

This feed is separate from the chats and documents above and needs a receiver at `/api/feed` in the Hub. The Hub does not include one yet, so a test event will be refused there until one is added; leave it unset until then. To connect once the Hub has it:

1. Make a key: any random string of 16 or more characters.
2. In the **Hub's** Netlify site, add the environment variable `HUB_API_KEY` = the key.
3. In **this app's** Netlify site, add `HUB_FEED_URL` = `https://<your Hub site>/api/feed` and `HUB_API_KEY` = the same key.
4. Redeploy both sites (Netlify > Deploys > Trigger deploy).
5. Here: Admin > *Dinto Technologies Hub feed* > **Send a test event**, then **Send everything so far**.

From then on the app sends its activity to the Hub as it happens. The card shows the status; a failed delivery never affects the app and is shown there. The Hub side is described in the Hub repository's `ACTIVITY_FEED.md`.

**What is sent:** every question, submittal pre-review, RFI check and conflict scan (the question and the answer text), recorded outcomes, project and other spec details (file name, type, pages, project), and Library activity (new standards, revisions, pins, update alerts). **Never** the files themselves. **Submittals and contract documents are private to their project and are never announced to the Hub.** Questions asked in private projects are in the feed, just as they are in the History page; by default the Hub shows the feed to its admins only.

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

Events: `history.created` and `history.updated` (a question, review, RFI or scan, and later its recorded outcome), `document.created` (project and other specs: file name, type, pages, project), `standard.created`, `standard.revision_added`, `project.standard_pinned`, `standard.checked`, `standard.update_detected`, `standard.check_failed`, and `hub.test`. `id` is stable, so the Hub ignores repeats (running *Send everything so far* twice is safe). The details are in `netlify/lib/feed.mjs`.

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
- **Storage:** Netlify Blobs stores named `sds-users`, `sds-projects`, `sds-docs`, `sds-index`, `sds-files`, `sds-chats`, `sds-auth`, `sds-history`, `sds-library`. Sign-in uses scrypt password hashes and signed HttpOnly cookies.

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
| Library says "could not check" | The owner's page was unreachable or its format changed. Press **Check the website now** again later, open the page with **Open the website**, and use **I checked it myself**. Make sure the address starts with `https://` and is the page that lists the PDFs. |
| No automatic check ran | Scheduled functions run only on the production deploy. Look at Netlify > Logs > Functions > `standards-check`. A standard is skipped until its next check is due (default 90 days) and when it has no web address. |
| A file is "NOT this project's revision" in an answer | It is in the company archive but belongs to a revision this project is not bound to. Attach the right revision on Project setup if the project should use it. |

## 8. Things to know

- **Deploy previews share data.** Netlify Blobs stores are site-wide, so a deploy preview or branch deploy reads and writes the same data as production. Avoid destructive testing on previews.
- **Scale.** Search loads page indexes from Blobs per request. That is comfortable for a few hundred documents. If the archive grows far beyond that, the next step is moving the index to a database with full-text or vector search.
- **History quality.** History is only as good as what gets recorded. A review that nobody recorded the outcome for still shows up, marked "outcome: not recorded", and Claude is told to treat it as unconfirmed.
- **Who can do what in the Library.** Any signed-in user can create a standard, add revisions and files, attach a standard to a project, and use **Add to Library** on a project they can open. Only an admin can set the owner's web address and watch list, delete a standard, change a revision other jobs already read, or run Archive cleanup.
- **The update check is not live-tested against Yale.** It is written for a normal web page of PDF links and has been tested against a stand-in site, not Yale's real pages or Netlify's scheduler. After you set the address, press **Check the website now** and read what it reports. If Yale's site is organized differently, it will say it could not check or find nothing, and the manual check still works.
- **Scheduled tasks run on production.** Netlify runs scheduled functions only on the published production deploy, not on previews or branch deploys.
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
public/js/views/          one file per page: chat, setup, rfi, submittals, history, archive, library, admin, cleanup
public/js/standards.js    attach-a-standard dialog and the bound-standard block on Project setup
netlify/lib/library.mjs   standards, revisions, bid/award logic, duplicate detection and cleanup
netlify/lib/library-routes.mjs  /api/library, project pinning and cleanup routes
netlify/lib/standards-check.mjs the website update check (also run by netlify/functions/standards-check.mjs, daily)
netlify/lib/agent.mjs     the search loop and the chat / review / RFI / scan prompts
netlify/lib/history.mjs   company history log and its search
netlify/lib/feed.mjs      optional feed to the Dinto Technologies Hub
netlify/lib/hub-chats.mjs optional copy of each chat to the Hub's Assistant
netlify/lib/hub-docs.mjs  optional copy of each uploaded document's text to the Hub (per person), and removal when deleted
netlify/functions/hub-sync.mjs  hourly catch-up for chats and documents the Hub missed
test/                     node:test suites
```
