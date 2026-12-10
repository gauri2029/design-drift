# Architecture

This document describes Design Drift's architecture as built. Where
something is still ahead, it says so explicitly; everything else exists in
the code and is covered by tests.

## System overview

```
                         ┌─────────────────────────┐
                         │   Figma REST API         │
                         └───────────┬──────────────┘
                                     │
┌────────────┐   REST + SSE   ┌──────▼──────┐   Playwright   ┌──────────────┐
│  Frontend    │◄─────────────►│   Backend    │───────────────►│ Target web   │
│  React/TS    │                │   FastAPI    │                │ app under    │
│  (Vite)      │                │              │                │ test         │
└──────────────┘                └──────┬──────┘                └──────────────┘
                                        │
                              ┌─────────▼─────────┐
                              │ LangGraph workflows │
                              │ (Design QA + verify) │
                              └─────────┬─────────┘
                                        │
                              ┌─────────▼─────────┐
                              │ PostgreSQL +        │
                              │ artifact storage     │
                              └──────────────────────┘
```

## Why Vite, not Next.js

The product is an authenticated, dashboard-style developer tool — comparison
views, overlays, live agent progress — with no public marketing pages and no
SEO requirement. All data comes from our own FastAPI backend over REST/SSE,
so there's no benefit to Next.js's server rendering, file-based routing, or
API routes; they'd just be a second server to reason about next to FastAPI.
Vite + React Router gives a fast dev loop and a plain static build we can
serve from anywhere, with one clear backend (FastAPI) doing all the work.
We'll revisit this only if a concrete need for SSR/SEO appears.

## Backend structure

The backend uses a pragmatic subset of the "full" layered structure —
folders are added when a phase actually needs them, not up front:

```
backend/app/
├── api/          FastAPI routers, versioned (api/v1/...)
├── core/         Settings, logging, app-wide config
├── db/           SQLAlchemy engine/session, declarative base
├── models/       SQLAlchemy ORM models          (added when we persist data)
├── schemas/      Pydantic request/response models (added as endpoints need them)
├── services/     Business logic, orchestration    (added when logic exists beyond routing)
├── agents/       LangGraph runtime nodes            (Supervisor + four inspection agents + aggregation + Code Analysis + Fix built — Phase 3)
├── graph/        LangGraph graph definition/state   (Design QA + verification graphs built — Phase 3)
├── tools/        Agent tool implementations          (repo_search, anchors, apply_patch built — Phase 3)
├── integrations/ Figma, Playwright, axe-core, GitHub, LLM, storage clients
└── evals/        AI evaluation harness                (retrieval evals built — Phase 8)
```

We are deliberately **not** creating `repositories/` as a separate
persistence-abstraction layer yet — with a single database and
straightforward query patterns, SQLAlchemy sessions used directly from
`services/` are simpler to read and debug. We'll introduce a repository
layer only if query logic starts duplicating across services.

## Runtime multi-agent workflow (inspection agents + aggregation + Code Analysis + Fix built)

Design Drift's own agents (distinct from the Claude Code agents used to
*build* this repo — see `.claude/agents/`) are implemented as LangGraph
nodes operating on one shared, structured state object — not by passing
free-form natural-language messages between agents.

The Supervisor, all four inspection agents (Design Analysis, Production
Analysis, Visual Comparison, Accessibility), the findings aggregation, the
Code Analysis Agent, and the Fix Agent are wired up so far
(`app/graph/workflow.py`, `app/agents/`): `START -> supervisor ->
(design_analysis -> supervisor)* -> (production_analysis -> supervisor)*
-> (visual_comparison -> supervisor)* -> (accessibility -> supervisor)*
-> (aggregate_findings -> supervisor)* -> (code_analysis -> supervisor)?
-> (fix -> supervisor)? -> END`, all exposed together via one `POST
/api/v1/projects/{project_id}/design-analysis` call.

Note the `?`s: every node up to the aggregation always runs, but the last
two are conditional. Code Analysis is `route: problems found?` — taken
only when the aggregation found problems *and* the project has a source
checkout configured (`Project.source_path`). Fix then runs only if Code
Analysis actually located at least one finding. A project with no checkout
still gets every inspection agent and ends after aggregation.

That covers the whole target flow below. Verification runs as a second,
separate graph (`app/graph/verification_workflow.py`): `START -> recapture
-> (verification)? -> END`, triggered by `POST
.../design-analysis/{id}/verify`.

Caveats against the target table below:

- **Code Analysis retrieves before it reasons.** Deterministic anchors
  (ids, class names, accessible names, visible text) come out of what the
  inspection agents observed — mostly axe-core's per-violation DOM
  evidence — via `app/tools/anchors.py`; a content search over the
  checkout ranks files by how much of that evidence they contain and
  returns snippets with real line numbers; only then does the LLM pick the
  location. Output is one file/line range per finding with quoted
  evidence, or an explicit `no_match`.
- **It is not a tool-use loop.** The model sees the candidates the search
  chose and cannot request more files. That keeps every node on the same
  single structured call, and keeps the set of files that can reach an LLM
  API decided by our code rather than by the model — which matters when
  those files come from a user-configured path. A real
  search→read→refine loop would locate more, and is the next step up.
- **Retrieval is measured, not eyeballed.** `app/evals/` scores the Code
  Analysis path against hand-verified answers over committed fixtures
  (`uv run python -m app.evals.retrieval --search-only`, which needs no LLM
  and no key, so it runs in CI). Scoring is deterministic — a location is
  right or wrong against a known answer, so no judge model is involved,
  which also keeps the harness free of the thing it measures. Outcomes are
  finer than pass/fail because they call for different fixes: `wrong_file`
  is a ranking problem, `wrong_lines` is the model misreading a snippet it
  was shown, and `missed` (an honest `no_match`) is tracked apart from
  `false_positive` because the cost to a developer differs. Ranges are
  scored by overlap, not equality, since the expected range is one person's
  bracketing of "the responsible code".
  It found three ranking bugs on its first run, none of which the unit
  tests could see because each component behaved exactly as written: line
  regions ignored anchor weight, the same string counted twice when two
  rules both extracted it, and stylesheets outranked markup on an
  alphabetical tie. 5/7 → 7/7 after fixing them.
  The deterministic and full-path scores are both reported and the gap
  between them is the point — a case where the search ranks a component
  above the stylesheet that actually sets a colour is the LLM's to resolve,
  not a retrieval bug.
- **A run reports itself as it happens.** `POST
  .../design-analysis/stream` is the same run as `POST
  .../design-analysis`, streamed over SSE: one `node` event per node as it
  finishes, then one `complete` event carrying the persisted row. Both
  share the same setup and the same persistence, so streaming changes the
  waiting and never the result. A run is tens of seconds of browser work
  and LLM calls, and naming the step in progress is the difference between
  "this is working" and "this has hung". It's a POST because it starts
  work, so the browser reads it with `fetch` and a stream reader rather
  than `EventSource` (GET-only), and failures arrive as an `error` event
  rather than a status code — by the time a node fails, the 200 was sent
  long ago. The Supervisor isn't reported: it routes rather than works.
- **Visual findings now resolve through the real DOM too.** Production
  Analysis captures a DOM snapshot alongside its screenshot
  (`app/integrations/playwright/dom.py`), so what a visual finding *names*
  gets looked up in what the page actually contained: a finding about a
  button the model called "Links" yields that element's real id and
  classes, which is the same class of evidence axe gives an accessibility
  finding. Before this, only elements axe happened to flag had any element
  evidence at all, and that asymmetry was the biggest weakness in the
  retrieval step.
  The prose-derived kinds still exist and still rank below DOM evidence —
  quoted literals with decoration stripped (a rendered "Links ->" is the
  word `Links` plus a CSS arrow) and title-case section names ("Schedule
  of Events") — because they're what feeds the lookup, and because source
  often contains the copy even where it contains no id. Matching is exact
  containment, never fuzzy: a literal appearing on more than five elements
  is naming none of them and is dropped, and a finding naming nothing on
  the page still returns `no_match` rather than a guess.
- **Document-level rules anchor on the element itself.** `html-has-lang`
  and the landmark rules target a bare `<html>`/`<body>`, which carries no
  id or class. A tag anchor (weakest weight, matched as markup so prose
  mentions of "html" don't count) points at the right file instead of
  returning nothing — but only for structural tags, since a bare `div`
  identifies nothing.
- **The pause is the end of the run, not a suspended graph.** A reviewer
  approves or rejects each patch afterwards, through `PUT
  .../design-analysis/{id}/fix-review`, and the decision is stored on the
  run (`DesignAnalysis.fix_review`, shape in `app/schemas/fix_review.py`).
  There is deliberately no LangGraph checkpointer yet
  (docs/principles.md #6): the graph already terminates once the Fix Agent
  has run, so a checkpointer would buy nothing but the cost of serializing
  multi-megabyte screenshots out of `DesignQAState` to hold a pause the
  run's own end already provides. The apply/verify slice will start from
  the stored approvals as a fresh invocation — which it wants anyway,
  since verification needs a new browser capture regardless. If a future
  pause lands *mid-graph*, that's the point to add one.
- **An approval is a sign-off, not an action.** Nothing writes to a
  checkout on approval; the decision is recorded and that is all
  (docs/principles.md #5). It's the durable input the apply step will
  read, and an audit trail either way. Re-reviewing replaces the previous
  review rather than appending, so a run has one current answer.
- **Applying is a separate, explicit act, and the only write in the
  codebase.** `POST .../design-analysis/{id}/apply` splices the *approved*
  patches into the project's checkout via `app/tools/apply_patch.py` —
  every other module under `app/tools/` is read-only. It writes files and
  stops: no `git`, no staging, no commit, no push (docs/principles.md #5),
  so the user's own version control stays their undo. Patch targets are
  confined to the checkout and to the same extension allowlist the search
  side uses, since a `file_path` that came from an LLM can be `../../…`.
- **Every patch is re-checked at write time, against the file as it is
  now.** Approval and application are different moments and the file is
  the user's in between, so `original_code_found` from the run is not
  taken as still true: the patch's own line range is tried first, then a
  whole-file search for the same block, and a block appearing twice is
  skipped rather than guessed at. What was and wasn't written is recorded
  per patch (`DesignAnalysis.fix_application`) — an approved patch that no
  longer fits is reported, never forced.
  Every file is copied into `.design-drift-backups/<timestamp>/` before
  it's written, and the path is reported per patch so the UI can show it. A
  configured checkout is a folder someone copied in, not a git clone
  (`sources/` is gitignored), so there is no history to recover from and an
  overwrite would otherwise be final — principle #5 is about the human
  keeping control of consequential actions, and that includes undoing one.
  Backups are timestamped to the microsecond and never overwritten: a
  single `.orig` per file would be replaced on the second apply, by which
  point the file already holds the first apply's output, so the pristine
  original would be the one thing lost. The backup directory is in
  `IGNORED_DIRECTORIES`, since a stale copy ranked as a search candidate
  would send a developer to code that is no longer live.
  Applying is repeatable, and has to be: a verification can come back
  unresolved because the checkout was reverted, a build overwrote it, or
  someone edited the file, and re-applying the same approved patches is
  then the right next move. It's safe to repeat precisely because of the
  re-check — a patch whose change is already present is reported as
  "already in the file" rather than as a failure, so the two cases stay
  distinguishable. `fix_application` records the most recent attempt, not
  a log of all of them.
- **Verification is a second graph, not more nodes on the first.** It
  runs later, against a page rebuilt since, from inputs the original run
  recorded rather than from anything a node upstream just produced — so it
  gets its own state (`app/graph/verification_state.py`) instead of a
  DesignQAState where half the fields are meaningless at any moment. Its
  shape is linear because it has nothing to route between; the one
  conditional edge is the deterministic shortcut below.
- **Before and after are measured identically.** The recapture node re-runs
  the same three tools at the same Figma-matched viewport as the original
  Production Analysis, Accessibility, and Visual Comparison steps. A
  different capture width would show up as a change the patch didn't
  cause, which is the same failure the `match_figma` viewport fix already
  addressed once.
- **The measurements are computed; only the verdicts are judged.** Which
  axe rules stopped failing, still fail, or newly fail is set arithmetic
  over rule ids (docs/principles.md #2), and it's handed to the model as
  evidence *and* kept in `VerificationResult` beside the verdicts, so a
  reader can check a verdict against a measurement instead of trusting it.
  `unclear` is an allowed verdict, for the same reason `no_match` is.
- **A before/after is refused when it would span two pages.** Each run
  records the URL it captured from (`DesignAnalysis.target_url`), rather
  than reading it back off `Project.target_url`, which is editable and so
  could later describe a page the run never looked at. Verification
  compares that against the URL it is about to capture
  (`app/tools/url_origin.py`) and refuses a genuine mismatch: comparing two
  versions of a site reports their differences as damage a patch did, which
  is worse than declining to answer. Found by hitting it — a verification
  reported a heading as a regression that was never in the source.
  A local host is trusted wholesale, host and path both: a deployment
  usually serves the site under a path prefix its dev server doesn't
  reproduce (GitHub Pages at `/workshops/…/` versus `python3 -m
  http.server` at `/`), so comparing paths would reject the only case the
  override is ever used for. Whether that server really serves that site
  is not knowable from a URL, so both URLs are shown in the result for the
  reader to judge.
- **An unchanged page is reported as unchanged, not as a failed fix.**
  Patches are written to a local checkout, so a project whose target is a
  deployed site sees nothing until it's rebuilt — which looks identical to
  a fix that did nothing. The recapture node detects a byte-identical
  capture, answers deterministically, and routes straight to END rather
  than paying a multimodal model to compare two identical images. The
  verify request therefore takes an optional `target_url` override, so a
  local dev server can be checked before deploying.
- **A patch that failed verification cannot be approved.** Whether the
  code a patch replaces is still in the file was already checked
  (`original_code_found`), so approving one that fails is refused with a
  409 rather than recorded. Rejecting one is allowed, and expected.
- **The Fix Agent proposes text and stops.** Nothing writes to a checkout,
  stages a commit, or touches a remote (docs/principles.md #5). It runs
  only on findings Code Analysis actually located, since a patch needs a
  real file and line range rather than prose to work from.
- **A patch's `original_code` is verified, not trusted.** Whether the code
  a patch claims to replace is really in the file is a fact, so it's
  checked in Python (`app/agents/fix.py`) and surfaced as
  `original_code_found`. A patch that fails is kept and flagged rather
  than dropped: a reviewer should see both the proposal and that it
  doesn't apply. This is also why the LLM's `FixProposal` and the stored
  `FixResult` are separate models — the verification field is ours, and
  never something the model fills in.
- **Source checkouts are confined.** `Project.source_path` resolves
  *relative to* `Settings.source_root` and is rejected if it escapes it
  (`..`, absolute paths, or symlinks pointing out). These files get sent to
  a third-party LLM API, so an unconstrained path would turn a project
  field into arbitrary file read plus exfiltration.
- **Production Analysis** captures a screenshot and the DOM behind it in
  one page load — they have to describe the same render, since a second
  load can catch a page in a different state and then a finding drawn from
  the image would be located using evidence from a page nobody looked at.
  The snapshot is bounded on purpose (250 elements, a fixed list of
  design-relevant computed styles): it is prompt budget and search input,
  not an archive. It keeps elements that carry their own text, are
  interactive, are landmarks, or were given an id, and drops anything not
  rendered — an invisible element can't cause a visual difference and its
  styles would be misleading evidence about one. It captures at the
  Figma frame's own width (`match_figma_viewport`, shared with scans),
  falling back to 1280x800 only when the node records no width: this
  capture exists to be diffed against that render, so a width mismatch
  would manufacture layout drift the target app never had.
- **Visual Comparison** here doesn't fold accessibility context into its
  own judgment the way `app/services/reviews.py`'s older, Scan-scoped
  version does; Accessibility runs as its own separate node/judgment
  instead, and the two are merged afterwards by `aggregate_findings`.
- **Accessibility** skips its LLM call entirely when axe-core finds zero
  violations (nothing to interpret).
- Both `app/services/reviews.py` (Scan-scoped) and this graph's Visual
  Comparison node (Project-scoped) exist side by side for now, rather than
  one replacing the other. The frontend surfaces them separately too:
  `DesignQAPanel` (project-level) runs this graph, while `ScanSection`
  keeps the older per-scan diff and review.

The diagram below is the target shape once the remaining agents land —
each new one extends the Supervisor's routing rather than inventing its
own graph.

```
START
  → initialize scan
  → analyze Figma            (Design Analysis Agent)
  → analyze production       (Production Analysis Agent)
  → compare                  (Visual Comparison Agent)
  → accessibility analysis   (Accessibility Agent)
  → aggregate findings       (deterministic — merge/triage, no LLM)
  → route: problems found?   (also skipped when no source checkout is set)
      no  → finalize report → END
      yes → code analysis    (Code Analysis Agent)
          → propose fix      (Fix Agent)
          → [PAUSE: human review]
              rejected → finalize report → END
              approved → apply fix locally
                       → verify              (Verification Agent)
                       → before/after compare
                       → finalize report → END
```

Planned agents, each with a defined responsibility, inputs/outputs (as
Pydantic models), available tools, and the slice of shared state it may
read/write:

| Agent | Responsibility | Key tools |
|---|---|---|
| Supervisor | Owns workflow state, routes between agents | none (pure routing) |
| Design Analysis | Interpret Figma structure/styles/intent | Figma REST API, multimodal LLM |
| Production Analysis | Inspect the real app | Playwright — screenshots ✅, DOM/computed styles ✅ |
| Visual Comparison | Expected vs. actual → structured drift findings | image diffing ✅, multimodal LLM ✅ |
| Accessibility | Deterministic a11y violations + AI interpretation | axe-core ✅, LLM (interpretation only) ✅ |
| Code Analysis | Map findings to exact source locations | repo content search ✅, LLM ✅ |
| Fix Agent | Propose a code patch (never applies/publishes) | LLM structured output ✅ |
| *(human review)* | Approve/reject each proposed patch before anything is applied | none — a person, via `PUT .../fix-review` ✅ |
| *(apply)* | Write approved patches into the checkout, re-checked at write time | filesystem, via `POST .../apply` ✅ |
| Verification | Re-run checks after a fix, before/after compare | Playwright ✅, axe-core ✅, image diffing ✅, multimodal LLM ✅ |

We are *not* splitting these further (e.g. separate "screenshot agent" vs.
"DOM agent") because that would add coordination overhead without adding a
decision that needs its own autonomy — Production Analysis can call
Playwright tools directly as deterministic steps within one agent.

## Accounts and ownership

Every project belongs to one user. `Project.owner_id` is a plain column
rather than a membership table: one owner is what the product does, and a
join table with a single row per project would be machinery for a feature
that does not exist.

The enforcement point is one function. `app.services.projects.get_project`
takes `owner_id` as a **required** argument, so omitting it is a type error
rather than a silent authorization hole, and every project-scoped route
reaches a project through it. Sharing later means widening the test in that
one function to "owns it OR is a member" — no route changes.

Cross-account access returns **404, not 403**. A 403 confirms the id names a
real project, which is exactly what someone holding a guessed UUID is trying
to learn.

Two identity dependencies, in `app.api.v1.auth`:

- `require_current_user` — a valid bearer token, or 401. What creating a
  project depends on.
- `current_user_or_demo` — the same, except an anonymous caller resolves to
  the read-only showcase account when demo mode is on. What the reads depend
  on, and what lets the public deployment be browsed without a sign-up while
  still going through the ordinary owner-filtered query.

There is deliberately no second, unauthenticated read path: an anonymous
request becomes an identity and then takes the same route as everyone else,
so there is no parallel code path where an ownership filter could be
forgotten.

## The public demo

A deployment can serve one read-only showcase account (`DEMO_MODE`). It
exists because the workflow needs a real Chromium and real model calls, and a
public URL that lets anyone trigger those spends the author's API budget on
whoever finds it.

So the demo serves **stored output from runs that really happened** — the
findings, the located files and line numbers, the patches, the verification
verdict — and refuses to start a new one. That distinction is surfaced in the
UI rather than hidden, which is the same rule as "Avoiding fake AI" below
applied to the deployment: a disabled button that implies it would work is a
claim about the system that is not true.

The gate (`app.services.demo.guard_mutation`) keys on the **owner of the
row**, not on the caller, so it holds for an anonymous visitor, for the demo
identity itself, and for a signed-in stranger who guessed the project id.
Mutating routes reach their project through a helper that cannot be used
without passing through the gate, so a new cost-bearing route cannot skip it
by remembering only the ownership check.

## Avoiding "fake AI"

Deterministic tasks use deterministic tools, not LLM calls:

- Element geometry, CSS values, navigation, screenshots → Playwright/DOM APIs
- Accessibility rule violations → axe-core
- Pixel-level image comparison → image processing (not vision reasoning)
- Merging/sorting findings the agents already judged → plain Python
  (`app/agents/aggregate_findings.py`); re-asking a model to combine two
  lists it just produced would add cost and nondeterminism for nothing

The LLM (multimodal where relevant) is reserved for judgment calls that
genuinely need reasoning: interpreting design *intent*, deciding whether a
visual difference is material, reasoning about component relationships, and
proposing a remediation.

## Communication

REST for request/response; **Server-Sent Events** for streaming live scan/
agent progress from FastAPI to the frontend. We're not using WebSockets —
progress only flows server → client, so SSE is the simpler, sufficient
choice; this is revisited only if the frontend genuinely needs to push data
back mid-stream.

## Source-code access

The Code Analysis Agent (and later the Fix Agent) needs the target app's
source. Two constraints on that, both enforced in
`app/tools/repo_search.py`:

- **Confined.** `Project.source_path` is resolved relative to
  `Settings.source_root` and rejected if it escapes — absolute paths, `..`
  segments, and symlinks pointing outside all fail. File contents reach a
  third-party LLM API, so an unconstrained path would be an arbitrary-read
  and exfiltration primitive.
- **Read-only, and allowlisted.** Nothing writes to a checkout. Only known
  UI source extensions are read, which fails closed: `.env`, private
  keys, and anything else unanticipated are excluded by never being
  included, rather than by someone remembering to name them. Oversized
  and non-UTF-8 files are skipped too — a committed bundle is never where
  a human fixes a design bug, and it would swamp any prompt it reached.

## Human-in-the-loop

The approval gate sits *outside* the graph, not inside it as an interrupt.
The Design QA graph runs to completion and persists its proposed patches;
a separate authenticated request records the review, and a third applies
the approved ones. Three requests rather than one paused run, because a
review can take days and a resumable checkpoint held open across that is a
liability, not a feature — the durable record is the row.

The frontend surfaces Approve / Reject per finding, the diff, an export,
and **Open draft PR**. The backend never auto-applies a fix, and no agent
node can reach GitHub: a PR is opened only by a fourth, explicit request
from the project's owner (`POST .../design-analysis/{id}/pull-request`,
`app/services/pull_request.py`). That request:

- uses approved patches only, re-validated from the stored proposal;
- refuses `../`, absolute paths, `.github/`, `.git/` and non-source files
  *before* fetching or writing anything, and caps a PR at 10 files;
- fetches each file at the run's `source_commit_sha` and splices with the
  same `apply_patches` code as local apply, so a stale patch is left out
  and listed in the PR body rather than forced;
- creates a fresh branch from that commit (never reusing an existing one),
  commits through the Contents API, and opens the PR with `draft: true`;
- is idempotent: the PR is stored on the run, and a retry returns it.

No git runs on the server for this, and nothing merges. The App needs
`Contents` and `Pull requests` set to read and write; with read-only
permissions GitHub refuses the write and every other feature still works.
Next: GitHub user sign-in, so PRs carry the user's identity rather than the
App's.

## Storage (Phase 0)

- **PostgreSQL** — application/workflow data (projects, scans, findings).
- **Local filesystem, behind a small storage abstraction** — screenshots
  and other artifacts, so we can swap in S3 later without touching callers.

Redis, a vector store, and RAG are deferred until a concrete phase needs
them (Phase 7 for RAG) rather than added speculatively.
