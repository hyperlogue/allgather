export const docCreateHelp = `allgather doc create — add a document to the library

Upload a finished HTML page
  Put index.html and its assets in ./review. Use relative links.
  The whole directory is uploaded. Include only files you want to share.

  allgather doc create --kind html --root ./review \\
    --title Review --project Tento --json

  Replace Tento with your project. Uploads require an agent session with
  docs:contribute and docs:publish access. The CLI detects the current session.

Choose a project
  --project accepts an ID, exact name or slug. An ID takes precedence.
  Names and slugs ignore case. Quote names with spaces. If several match,
  rerun with one of the returned IDs.
  --task ID links the document to a task. Without --project, the document
  inherits the task's project or goes to Unassigned if you omit --task too.

Use the upload result
  url               Share this link with the reviewer.
  id                Document ID to reuse for revisions.
  publication.seq   Published version number, starting at 1.

  To publish a revision, replace ID with id and N with publication.seq.
  allgather doc publish ID --root ./review --expected-seq N --json
  Each subsequent publish returns the new version in seq.

Other options
  --request-review creates or reuses the owner's open task for this document.
  Add --summary TEXT to say what to check. An agent session with docs:notify watches
  that task; read the owner's approval or comments with
  allgather task updates TASK_ID.
  --kind files --root DIR uploads a file set. --kind diff --patch FILE
  uploads a patch. Omit capture flags to create an empty document.
  For an editable Page, run allgather doc create --kind page --title Review.
  For authoring help, run allgather doc guide html (or use files or diff).`;

export const reviewReplyGuide = `When updating a document to address the owner's comments, reply briefly in each relevant thread. No separate approval is needed for those replies unless the owner says otherwise.
If you followed the instruction in full and the owner needs no further information, resolve the thread directly with one sentence summarizing the change.
  allgather doc comment THREAD --body "Moved the legend below the chart." --resolve
Otherwise, leave the thread open and briefly explain what the owner still needs to know or decide.`;

const workflow = `Allgather Library workflow
For a prepared upload, run allgather doc create --help.
Create and publish: allgather doc create --kind files --root ./prepared --title Review
Metadata-only: allgather doc create --kind files --title Review
Update: allgather doc publish ID --root ./prepared --expected-seq N --key KEY
Owner review
Add --request-review to doc create or doc publish to request a review of the document. Publishing revisions keeps the same open task. A repeated request adds changed --summary text as a comment. Approval carries forward across revisions. Request review again after approval to start a new task.
With docs:notify, the publishing agent session watches the returned task for status changes and comments. Tower pushes each update when it can reach the session. Read them with task updates ID and acknowledge with task ack-update ID --update-id UPDATE_ID.
Inspect: doc show ID; doc versions ID; doc files ID --version N
Read: doc source ID --path FILE --version N; doc download ID --path FILE

Respond to review feedback
${reviewReplyGuide}
Read the full discussion with allgather doc comments ID --all. Check for prior replies.
Use allgather doc comment THREAD --body TEXT for a reply that leaves the thread open. Avoid repeating the revised content.
Use --resolve only after applying the fix. It posts the summary and resolves the thread together. The agent must have fetched the latest feedback sent by the owner or a document manager, or have docs:manage access. If the discussion has changed, reread it before replying.
Use doc thread-add ID --body TEXT for a new topic.

Target: --file PATH --version N --view source --line 2-4 --quote 'exact excerpt'
Rendered: --file index.html --version N --view rendered --selector CSS [--route QUERY_OR_HASH]
Diff: --file PATH --version N --view diff --line 2-4 --quote TEXT --side old|new
Images: --attach IMAGE (repeat up to four); edits replace images; --clear-attachments removes them.
Media: --target JSON with kind media, versionSeq, path, locator {time, box}; --frame PNG_OR_JPEG.
Move: doc reanchor THREAD --file PATH --version N --view source --line 2-4
Bulk: doc reanchor DOC --input FILE (object with expectedSeq and items).
Array bulk: doc reanchor --doc ID --version N --input FILE_OR_DASH
Reanchor preserves original evidence. --expected-anchor N guards an earlier read.
Targeted replies to the latest version move the anchor atomically; historical replies stay pinned.
Create a shared Page with allgather doc create --kind page --title TITLE. Read its blocks with doc page ID.
Use doc page-edit ID --revision N --input FILE --key KEY to apply one batch. Take a snapshot with doc snapshot ID --revision N [--label TEXT]. To request review of a live Page without a snapshot, run task create --title "Review page" --assignee owner --review-doc ID.
Browse tags with doc tags, doc list --tag plan, doc list --tag-prefix plan/20, and doc list --untagged. Set an assignment with doc tag ID --tag NAME. Add --remove to remove it.
Replies appear in the document immediately. To also send a discussion to agent sessions, use doc submit ID --recipient SESSION [--recipient SESSION]. Use doc recipients ID to see who is ready.
In the selected session, doc comments ID --batch BATCH prints its delivery. It acknowledges after output and image saves succeed. --no-ack keeps that receipt pending. --all reads document history.
Register a background watch with doc watch ID --session SESSION --operator-kind agent [--timeout SECONDS]. Different sessions can watch simultaneously. A new watch supersedes an earlier watch by the same session.
Without a session, doc watch ID [--name NAME] waits as this client and its process ID, or as NAME across re-runs, and appears in doc recipients ID while it runs. --name takes 1 to 64 letters, digits, dots, underscores or hyphens.
Use doc deliveries ID to check individual receipts, and doc retry ID --batch BATCH --recipient SESSION to retry a confirmed failure. A watch ends when the document moves to Trash.
Move to Trash with doc trash ID. To preserve one version, use doc keep-latest ID --expected-seq N. For a Page supply --revision N and choose --snapshot-current to include current edits. Use doc restore ID before automatic purge or doc delete ID to purge immediately.
API: POST /api/docs/ID/watch with JSON timeout_ms (0 means unlimited), optional operator metadata, and watcher_pid or watcher_name when no session is given. Requires docs:read and docs:notify; SSE events are ready, heartbeat, result, or error.
Watch exits: 10 delivered, 0 trashed, 2 timeout, 4 superseded or cancelled. Handle nonzero exits explicitly.
List: doc list [--meta key=value] [--mine]; mine matches meta.session to the current agent session.
Search: doc search QUERY [--attention] [--type all|content|conversation] [--history latest|all]
Downloads stream original bytes unless --output FILE is supplied. Existing output files are protected.
Uncertain writes: retain the original --key, captured bytes, metadata and printed concurrency guards.
Create uses separate retry keys for creation and publication; recovery reports the doc ID when known.
Use doc guide files|html|diff|page-utility for preparation. --input, --body-file, --patch, and text fields such as --title, --summary and --body accept - for stdin; only one input may read stdin.
Source reads return the complete supported text or binary/oversize metadata by default; --start/--limit select bounded text reads.
GC accepts --ttl 30d and exits nonzero for partial failures. Set the server default with allgather-server config set trashTtlDays 30, then restart.
Allgather keeps its owner authorization, project grants and Tower notifications. GC is a dry run unless --apply.`;
const formats: Record<string, string> = {
  files: `Prepare a directory containing the complete files to review. Use --root DIR and repeat --path PATH to select membership; the default is the whole directory. --ref REF captures selected Git paths. Publish complete snapshots, not incremental edits. Binary files download as original bytes; source reads require UTF-8.`,
  html: `Prepare index.html and its relative assets in one directory, then create --kind html --root DIR. Build before capture. Use relative URLs and keep required assets inside the capture. Avoid machine-local URLs and credentials. The page runs as an ordinary web page on an origin of its own: every version of one doc shares that origin, and no other doc or the application can read it. Published files are served from stable addresses under the version, so images, stylesheets, scripts, modules, fonts, CSS url(), fetch(), XMLHttpRequest, Range requests, <video>, <audio>, <source>, <picture> and srcset all load natively, and the browser's HTTP cache serves them on later visits. Keep large assets in standalone files and load them on demand; a new version downloads its files again. Relative URLs resolve from the document. To read a file by its publication-root path from any nested page, call allgather.readAsset(path) from the page utility (for example models/example.gz); it resolves to a Blob with the published media type and rejects when the version has no such file. allgather.bindImage(img, path) and allgather.bindMedia(media, path) set an element without src to a published file by publication-root path and return a cleanup that clears it. Published images are same-origin, so canvas pixel reads and export work; a remote image needs image.crossOrigin set to anonymous before src, CORS headers, and a reader who allowed external connections. localStorage, sessionStorage, IndexedDB and the Cache API are the browser's own: they persist across reloads and versions of this doc until the reader clears site data, so version their keys. Workers from published files and blob: URLs run; service workers do not register. Connections to other hosts are blocked unless the reader allows them for that version, so bundle fonts, libraries and data. Native download links and export buttons work. Fullscreen and clipboard writes work from a user action; alert, confirm, prompt and popups do not open, and forms fire submit without navigating. Nested pages are blocked: <iframe src>, <object> and <embed> do not load, even for published files. Render device mockups and embedded screens directly in the page, using container queries for a phone width, or inside an open shadow root so rendered threads can still anchor there. Links that leave the doc need absolute http(s) URLs. A link to another doc on this server (/ID, /doc/ID or /?view=library&doc=ID) opens it in Allgather; other links, and links a reader opens in a new tab, open in a new browser tab. Links to other sites first ask the reader to confirm the full address. Scripts cannot open links without a click. For a page that collects choices for you or adapts to comment mode, read doc guide page-utility. Verify the published preview before sharing.`,
  "page-utility": `Page utility
Read this before building an HTML doc that collects input or adapts to comment mode; doc guide html covers preparing the page itself. The human chooses from options in the page and the page submits those choices back to you. Each choice arrives as a thread through doc comments ID.

Load: <script type="module">import allgather from "/allgather/utility.js";</script>
The workspace serves the module to every published HTML page and it is ready before the first script runs. Use exactly this specifier (pages that import /r3/utility.js or style .r3-comment-mode keep working); a static import and await import("/allgather/utility.js") both work. The module exists only in the doc workspace; a page that should also open from disk uses the dynamic import inside try/catch and stays readable without it.

Collect and submit:
<form id="rollout">
  <fieldset id="rollout-question">
    <legend>How should we roll out the migration?</legend>
    <label><input type="radio" name="plan" value="staged" required> Staged, 10% per day</label>
    <label><input type="radio" name="plan" value="all"> All at once</label>
  </fieldset>
  <button type="button" id="send-choice">Send to agent</button>
  <p id="send-status" role="status"></p>
</form>
<script type="module">
import allgather from "/allgather/utility.js";
const form = document.querySelector("#rollout"), button = document.querySelector("#send-choice");
button.onclick = async () => {
  if (!form.reportValidity()) return;
  button.disabled = true;
  try {
    await allgather.createThread({ body: "Rollout plan: " + new FormData(form).get("plan"), locator: { selector: "#rollout-question" } });
    const { notification } = await allgather.submit();
    document.querySelector("#send-status").textContent = notification.state === "none" ? "Saved. Not sent to an agent yet." : "Sent to the agent.";
  } catch (error) {
    document.querySelector("#send-status").textContent = error.message;
    button.disabled = false;
  }
};
</script>

Rules:
1. Start from a click or key press on a type="button" control; the preview has no native form submission. createThread, comment and submit act as the signed-in owner and are accepted only during a recent user action, so call them first and one after another.
2. Write a body that stands alone: name the question and the chosen option by its stable value and include free text. Bodies render as Markdown.
3. Anchor the thread with locator.selector on a unique, stable id; omit locator for the whole page.
4. Call submit() last. The workspace asks the human to confirm delivery to the default agent. With no default, it opens Agents so the human can choose one and then send.
5. Disable the control while calls run; every createThread call creates a new thread.
6. Show each rejection's message in the page and re-enable the control for retry.
Use one thread per independent question, or one thread for a single decision. Add to an existing thread with comment({ threadId, body }).

Methods:
readAsset(path) -> a Blob of the published file in this version. bindImage(img, path) and bindMedia(media, path) point an element without src at a published file and return cleanup immediately.
getContext() -> {docId, versionSeq, path, resourceRoot, representation, state}; enable input only while state is active.
getThreads() -> every thread on the doc: {id, status open|resolved, target, createdAt, updatedAt, comments[{id, author {role human|agent, sessionId}, body, createdAt, sentAt}]}.
createThread({body, locator?}) -> the new thread. comment({threadId, body}) -> the new comment. Exactly these keys; body is 1 to 1,048,576 characters. locator takes selector with optional shadowHosts, ancestors, quote, prefix, suffix, route (starting with ? or #) and viewport.
submit() -> {notification: {state}}; sent or queued after confirmed delivery, or none if the human cancels, no default agent is available, or nothing can be sent.
subscribe(listener) calls listener() after workspace updates; read getThreads() again inside it to restore answered questions and show agent replies.
isCommentMode() returns a boolean immediately; onCommentModeChange(listener) calls listener(on) when the mode changes. Both return immediately; subscriptions return an unsubscribe function.
Keep unsent draft state in localStorage.

Comment mode: clicks select elements to comment on, so page click handlers do not run. While it is on, the <html> element has the allgather-comment-mode class; use it to reveal content that normally needs a click, for example .allgather-comment-mode [role="tabpanel"][hidden] { display: block; }. For script changes, apply allgather.isCommentMode() and pair it with allgather.onCommentModeChange(apply). The plain c key toggles comment mode from inside the page outside editable fields; leave it unbound.

After publishing, tell the human the page sends their choices when they press its button. Read them with doc comments ID and follow the reply guidance in allgather doc guide after acting on them.`,
  diff: `Use create --kind diff --patch FILE, --commit SHA, or --base REF [--head REF|WORKING|STAGED]. Patch files must be UTF-8; --patch - reads stdin. Each version is an independent unified diff. Targets name the captured file, version, old/new side, line range and exact quote.`,
};
export function docGuide(topic?: string) {
  if (!topic) return workflow;
  if (!formats[topic]) throw new Error("Use doc guide files|html|diff|page-utility");
  return formats[topic];
}
