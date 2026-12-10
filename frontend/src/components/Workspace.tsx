import { useState } from 'react'
import { useDesignAnalyses } from '../hooks/useDesignAnalyses'
import {
  designAnalysisDiffUrl,
  downloadAnalysisPatch,
  designAnalysisProductionUrl,
  projectScreenshotUrl,
  verificationProductionUrl,
  type DesignAnalysis,
  type FixDecision,
  type Project,
  type PullRequestRecord,
} from '../lib/api'
import { buildIssues, issueHeadline, summarise, verdict, type Issue } from '../lib/issues'
import { useCursorLight, withViewTransition } from '../lib/motion'
import { ComingNext } from './ComingNext'
import { DriftCanvas, type CanvasMode } from './DriftCanvas'
import { IssueDock } from './IssueDock'
import { Button, CountUp, EmptyState, Label, Status, Tabs, Thumb } from './ui'

type View = 'drift' | 'fix' | 'runs'

/** The workspace for one project.
 *
 * Three views following the sequence of the work rather than the shape of
 * the backend: *Drift* is what changed, *Fix* is what to do about it, *Runs*
 * is what happened before. The page this replaces concatenated every agent's
 * output, so "is my page okay?" and "which patch am I approving?" lived in
 * the same scroll.
 */
export function Workspace({
  project,
  demoLocked = false,
}: {
  project: Project
  /** True when this is the public showcase being browsed anonymously.
   * Disables the controls the API would refuse anyway, so the refusal
   * is visible before the click rather than after it. */
  demoLocked?: boolean
}) {
  const {
    latestAnalysis,
    analyses,
    status,
    error,
    running,
    progress,
    runAnalysis,
    reviewFixes,
    applyFixes,
    verifyFixes,
    openPullRequest,
  } = useDesignAnalyses(project.id)

  const [view, setView] = useState<View>('drift')
  const [runError, setRunError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [openIssue, setOpenIssue] = useState<string | null>(null)

  const analysis = analyses.find((a) => a.id === selectedId) ?? latestAnalysis
  const issues = analysis ? buildIssues(analysis) : []
  const counts = summarise(issues)

  const go = (next: View) => withViewTransition(() => setView(next))

  const run = async () => {
    setRunError(null)
    try {
      await runAnalysis()
      setSelectedId(null)
      setView('drift')
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'The run failed')
    }
  }

  return (
    <div className="min-w-0">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
        <div className="min-w-0">
          <h1 className="truncate text-[22px] font-bold leading-tight text-ink sm:text-[28px]">
            {project.name}
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 font-mono text-[12px] text-ink-faint">
            {/* The page under test, openable. It was plain text, which
                meant copying it out by hand to look at the thing the whole
                run is about. */}
            <a
              href={project.target_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex max-w-full items-center gap-1 truncate underline-offset-4 transition-colors duration-200 hover:text-accent-hi hover:underline"
            >
              <span className="truncate">{project.target_url}</span>
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="h-3 w-3 shrink-0"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M7 17 17 7M9 7h8v8" />
              </svg>
              <span className="sr-only">(opens in a new tab)</span>
            </a>
            {analysis && (
              <>
                <span aria-hidden="true">·</span>
                <span>{timeAgo(analysis.created_at)}</span>
              </>
            )}
          </p>
        </div>

        {/* Wraps on a phone: a tab group plus two controls doesn't fit one
            line at 390px, and overflowing is worse than a second row. */}
        <div className="flex w-full flex-wrap items-center gap-4 pe-1 sm:w-auto sm:gap-5">
          {analysis && (
            <Tabs
              label="Views"
              current={view}
              onChange={go}
              tabs={[
                { id: 'drift' as View, label: 'Drift' },
                { id: 'fix' as View, label: 'Fix', badge: counts.pending },
                { id: 'runs' as View, label: 'Runs' },
              ]}
            />
          )}
          <Button
            variant={counts.pending > 0 ? 'secondary' : 'primary'}
            onClick={() => void run()}
            disabled={running || demoLocked}
            title={
              demoLocked
                ? 'Disabled on the public demo: a run opens a real browser and calls a model.'
                : undefined
            }
          >
            {running ? 'Running…' : demoLocked ? 'Run check (demo)' : analysis ? 'Run again' : 'Run check'}
          </Button>
        </div>
      </header>

      {running && (
        <div className="mt-6">
          <RunProgress progress={progress} />
        </div>
      )}

      {(error || runError) && (
        <p
          role="alert"
          className="animate-rise mt-6 rounded-2xl border border-bad/30 bg-bad/10 px-4 py-3 text-sm text-bad"
        >
          {runError ?? error}
        </p>
      )}

      {/* Named so the browser can tween between views rather than cut. */}
      <div className="mt-6" style={{ viewTransitionName: 'view' }}>
        {status === 'loading' && <p className="text-sm text-ink-faint">Loading…</p>}

        {status === 'ready' && !analysis && !running && (
          <EmptyState
            title="No check has run yet"
            body="A run opens a real browser and calls a model, so it never starts on its own."
            action={
              <Button
                variant="primary"
                size="lg"
                onClick={() => void run()}
                disabled={demoLocked}
              >
                Run the first check
              </Button>
            }
          />
        )}

        {analysis && view === 'drift' && (
          <Drift
            project={project}
            analysis={analysis}
            issues={issues}
            onGoFix={() => go('fix')}
            onOpenIssue={(title) => {
              setOpenIssue(title)
              go('fix')
            }}
          />
        )}

        {analysis && view === 'fix' && (
          <Fix
            project={project}
            analysis={analysis}
            issues={issues}
            openIssue={openIssue}
            onOpenIssue={setOpenIssue}
            onReview={reviewFixes}
            onApply={applyFixes}
            onVerify={verifyFixes}
            onOpenPullRequest={openPullRequest}
            demoLocked={demoLocked}
          />
        )}

        {view === 'runs' && (
          <Runs
            analyses={analyses}
            selectedId={analysis?.id ?? null}
            onSelect={(id) => {
              setSelectedId(id)
              go('drift')
            }}
          />
        )}
      </div>
    </div>
  )
}

/** What the agents are doing, while they do it.
 *
 * A run is tens of seconds of browser work and model calls. A spinner can't
 * distinguish "working" from "hung", so each agent announces itself as it
 * finishes. Every line comes from a real SSE event - no invented stage list
 * padding it out, which is why it starts short and grows. */
function RunProgress({ progress }: { progress: { node: string; label: string }[] }) {
  return (
    <div className="glass animate-rise rounded-3xl px-6 py-5">
      <div className="flex items-center gap-3">
        <span className="relative grid h-9 w-9 shrink-0 place-items-center">
          <span className="animate-breathe absolute inset-0 rounded-full bg-accent/30" />
          <span className="relative h-2 w-2 rounded-full bg-accent" />
        </span>
        <div className="min-w-0">
          <p className="font-display text-base font-semibold text-ink">
            {progress.length === 0 ? 'Starting the run' : 'Checking your page'}
          </p>
          <p className="text-[13px] text-ink-faint">
            Opening a browser and calling the models - this takes a moment.
          </p>
        </div>
      </div>
      <ol className="mt-4 space-y-2">
        {progress.map((step) => (
          <li
            key={step.node}
            className="animate-rise flex items-center gap-2.5 text-[13px] text-ink-dim"
          >
            <span className="text-ok" aria-hidden="true">
              ✓
            </span>
            {step.label}
          </li>
        ))}
        <li className="flex items-center gap-2.5 text-[13px] text-ink">
          <span className="animate-breathe h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
          Working…
        </li>
      </ol>
    </div>
  )
}

/** The hero: the verdict, then the comparison at full width. */
function Drift({
  project,
  analysis,
  issues,
  onGoFix,
  onOpenIssue,
}: {
  project: Project
  analysis: DesignAnalysis
  issues: Issue[]
  onGoFix: () => void
  onOpenIssue: (title: string) => void
}) {
  const [mode, setMode] = useState<CanvasMode>('reveal')
  const counts = summarise(issues)
  const call = verdict(issues)
  const clean = counts.total === 0
  const dot = clean ? 'bg-ok' : counts.blocking > 0 ? 'bg-bad' : 'bg-warn'

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            {/* One ring, expanding outward once. A looping pulse on a status
                light is a cry for attention that never stops. */}
            <span aria-hidden="true" className="relative grid h-2.5 w-2.5 place-items-center">
              <span className={`animate-ping-once absolute inset-0 rounded-full ${dot}`} />
              <span className={`absolute inset-0 rounded-full ${dot}`} />
            </span>
            <h2 className="gradient-text truncate text-2xl font-bold">
              {call.count !== null && <CountUp value={call.count} />}
              {call.after}
            </h2>
          </div>
          <p className="mt-1.5 pl-[22px] text-sm text-ink-dim">{call.detail}</p>
        </div>

        {counts.pending > 0 && (
          <Button variant="primary" className="shrink-0" onClick={onGoFix}>
            Review {counts.pending} {counts.pending === 1 ? 'fix' : 'fixes'}
          </Button>
        )}
      </div>

      {analysis.production_screenshot_key ? (
        <DriftCanvas
          designSrc={projectScreenshotUrl(project.id)}
          productionSrc={designAnalysisProductionUrl(project.id, analysis.id)}
          diffSrc={
            analysis.diff_image_key ? designAnalysisDiffUrl(project.id, analysis.id) : undefined
          }
          mismatch={analysis.comparison_result?.mismatch_percentage}
          mode={mode}
          onModeChange={setMode}
        />
      ) : (
        <EmptyState title="This run captured no screenshot" />
      )}

      {issues.length > 0 && (
        <div>
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <Label>Start here</Label>
            {issues.length > 3 && (
              <button
                type="button"
                onClick={onGoFix}
                className="text-[13px] text-ink-faint transition-colors hover:text-accent-hi"
              >
                All {issues.length} issues →
              </button>
            )}
          </div>
          {/* Three, not ten: a shortlist you read, rather than a list you
              start scrolling and may as well have opened Fix for. */}
          <ul className="grid gap-3 sm:grid-cols-3">
            {issues.slice(0, 3).map((issue, index) => (
              <IssueCard
                key={issue.finding.title}
                issue={issue}
                index={index}
                onClick={() => onOpenIssue(issue.finding.title)}
              />
            ))}
          </ul>
        </div>
      )}

      <details className="group overflow-hidden rounded-3xl border border-edge bg-tint">
        <summary className="cursor-pointer list-none px-5 py-4 text-sm text-ink-dim transition-colors hover:text-ink">
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="mr-2 inline-block h-3.5 w-3.5 align-[-2px] transition-transform duration-300 group-open:rotate-90"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          What this design was trying to do
        </summary>
        <div className="space-y-2 border-t border-edge px-5 py-4">
          <p className="text-sm text-ink-dim">{analysis.result.design_intent}</p>
          <p className="text-sm text-ink-faint">{analysis.result.layout_summary}</p>
        </div>
      </details>
    </div>
  )
}

function IssueCard({
  issue,
  index,
  onClick,
}: {
  issue: Issue
  index: number
  onClick: () => void
}) {
  const tone =
    issue.finding.priority === 'high'
      ? 'bad'
      : issue.finding.priority === 'medium'
        ? 'warn'
        : 'neutral'
  const light = useCursorLight<HTMLButtonElement>()
  return (
    <li className="animate-rise" style={{ animationDelay: `${index * 60}ms` }}>
      <button
        type="button"
        onClick={onClick}
        onPointerMove={light.onPointerMove}
        className="lit tilt-lg h-full w-full rounded-3xl border border-edge bg-tint px-5 py-4 text-left transition-colors duration-200 hover:border-edge-hi hover:bg-raised"
      >
        <Status tone={tone} size="sm">
          {issue.finding.source === 'accessibility' ? 'Accessibility' : 'Visual'}
        </Status>
        <p className="mt-3 text-sm font-medium leading-snug text-ink">{issueHeadline(issue)}</p>
      </button>
    </li>
  )
}

/** Review, apply, verify - the three consequential steps, in order. */
function Fix({
  project,
  analysis,
  issues,
  openIssue,
  onOpenIssue,
  onReview,
  onApply,
  onVerify,
  onOpenPullRequest,
  demoLocked = false,
}: {
  project: Project
  analysis: DesignAnalysis
  issues: Issue[]
  openIssue: string | null
  onOpenIssue: (title: string | null) => void
  onReview: (
    id: string,
    decisions: { finding_title: string; decision: FixDecision }[],
  ) => Promise<void>
  onApply: (id: string) => Promise<void>
  onVerify: (id: string, targetUrl?: string) => Promise<void>
  onOpenPullRequest: (id: string) => Promise<void>
  demoLocked?: boolean
}) {
  const [decisions, setDecisions] = useState<Record<string, FixDecision>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [verifyUrl, setVerifyUrl] = useState('')
  const [verifyOpen, setVerifyOpen] = useState(false)
  // Dismissing is per-run: a new run's dock should appear again.
  const [dockHidden, setDockHidden] = useState(false)

  const approved = Object.values(decisions).filter((d) => d === 'approved').length
  const written = (analysis.fix_application?.fixes ?? []).filter((f) => f.applied).length
  const unresolved = (analysis.verification?.findings ?? []).some((f) => f.verdict !== 'resolved')
  // Saved approvals, as opposed to `approved` (unsaved picks in the dock).
  // A PR is built from what was saved, so that is what gates the button.
  const savedApproved = (analysis.fix_review?.decisions ?? []).filter(
    (d) => d.decision === 'approved',
  ).length
  const pr = analysis.pull_request ?? null
  const canOpenPr = Boolean(project.github_repo_full_name) && savedApproved > 0 && !pr

  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That didn’t work')
    } finally {
      setBusy(false)
    }
  }

  const saveAndApply = () =>
    act(async () => {
      await onReview(
        analysis.id,
        Object.entries(decisions).map(([finding_title, decision]) => ({ finding_title, decision })),
      )
      await onApply(analysis.id)
      setDecisions({})
    })

  return (
    <div>
      <IssueDock
        issues={issues}
        decisions={decisions}
        openTitle={openIssue}
        onOpenChange={onOpenIssue}
        onDecide={(title, decision) =>
          setDecisions((current) => ({ ...current, [title]: decision }))
        }
      />

      {error && (
        <p role="alert" className="animate-rise mt-4 text-[13px] text-bad">
          {error}
        </p>
      )}

      {/* The action dock. Floats above the list and appears only when there
          is something to do - a sticky side rail saying "approve something
          first" was a permanent column of instructions. */}
      {(approved > 0 || written > 0 || canOpenPr || pr) && !dockHidden && (
        <div className="sticky bottom-4 z-30 mt-5 flex justify-center">
          {/* One line and the actions, on a single row. The explanation
              that used to live here is in the outcome panel above, where
              there is room for it. */}
          <div className="glass-deep animate-rise flex w-full max-w-2xl items-center gap-3 rounded-2xl py-2 pl-4 pr-2">
            <p className="min-w-0 flex-1 truncate text-[13px] text-ink-dim">
              <span className="font-medium text-ink">
                {written > 0
                  ? `${written} ${written === 1 ? 'change' : 'changes'} written`
                  : `${approved} ${approved === 1 ? 'fix' : 'fixes'} approved`}
              </span>
              {written > 0 ? '' : '. Nothing changes until you apply.'}
            </p>
            <div className="flex shrink-0 items-center gap-2">
                {written > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || demoLocked}
                    onClick={() => setVerifyOpen((v) => !v)}
                    aria-expanded={verifyOpen}
                  >
                    {analysis.verification ? 'Verify again' : 'Verify'}
                  </Button>
                )}
              {approved > 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || demoLocked}
                  onClick={() => void saveAndApply()}
                >
                  {busy ? 'Applying…' : `Apply ${approved}`}
                </Button>
              )}
              {written > 0 && approved === 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || demoLocked}
                  onClick={() => void act(() => onApply(analysis.id))}
                >
                  Apply again
                </Button>
              )}
              {canOpenPr && approved === 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || demoLocked}
                  onClick={() => void act(() => onOpenPullRequest(analysis.id))}
                >
                  {busy ? 'Opening…' : 'Open draft PR'}
                </Button>
              )}
              {pr && (
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-8 items-center rounded-xl px-3 text-[13px] font-medium text-accent transition-colors hover:bg-tint"
                >
                  View PR #{pr.number}
                </a>
              )}
              {written > 0 && (
                /* The manual route, still offered next to the PR: a diff
                   to apply yourself, for a repo the App can't write to. */
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void act(() => downloadAnalysisPatch(project.id, analysis.id))}
                >
                  Download patch
                </Button>
              )}
              <button
                type="button"
                onClick={() => setDockHidden(true)}
                aria-label="Dismiss"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-faint transition-colors duration-200 hover:bg-tint hover:text-ink"
              >
                <svg
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                >
                  <path d="M6 6l12 12M18 6 6 18" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      )}

            {project.github_repo_full_name && (savedApproved > 0 || pr) && (
              <PullRequestPanel
                repo={project.github_repo_full_name}
                pr={pr}
                approvedCount={savedApproved}
                busy={busy}
                locked={demoLocked}
                onOpen={() => void act(() => onOpenPullRequest(analysis.id))}
              />
            )}

            {/* What just happened, and what is left to do.
                Applying writes files on the server and changes nothing on
                screen, so without this the click appears to do nothing and
                there is no indication the workflow has an end. */}
            {written > 0 && (
              <div className="animate-rise mt-4 rounded-2xl border border-ok/30 bg-ok/10 p-4">
                <p className="flex items-center gap-2 text-[13px] font-medium text-ok">
                  <span aria-hidden="true">✓</span>
                  Written to the run’s checkout. Nothing was committed or pushed.
                </p>
                <ol className="mt-2.5 space-y-1.5 text-[13px] leading-relaxed text-ink-dim">
                  <li>
                    <span className="font-medium text-ink">1.</span>{' '}
                    {project.github_repo_full_name ? (
                      <>
                        Open a draft PR (above) to review and merge the change in GitHub, or
                        download the patch and <code className="text-ink">git apply</code> it
                        yourself.
                      </>
                    ) : (
                      <>
                        Download the patch and apply it in your own repository with{' '}
                        <code className="text-ink">git apply</code>.
                      </>
                    )}
                  </li>
                  <li>
                    <span className="font-medium text-ink">2.</span> Rebuild or redeploy the page
                    so the change is actually live.
                  </li>
                  <li>
                    <span className="font-medium text-ink">3.</span> Run Verify to confirm the
                    issue is gone and nothing else broke.
                  </li>
                </ol>
                {analysis.verification && (
                  <p className="mt-3 border-t border-ok/20 pt-3 text-[13px] text-ink-dim">
                    Verified after your last rebuild. See the result below.
                  </p>
                )}
              </div>
            )}

            {verifyOpen && written > 0 && (
              <div className="animate-fade mt-4 space-y-2.5 border-t border-edge pt-4">
                {/* The trap this step walks into: patches land in a local
                    checkout, so a deployed target shows nothing until it is
                    rebuilt. Say it before the run, not after. */}
                <p className="text-[13px] leading-relaxed text-ink-dim">
                  Re-checks the page after you rebuild it. Changes landed in your local files, so
                  point this at a dev server if your site is deployed.
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="url"
                    value={verifyUrl}
                    onChange={(event) => setVerifyUrl(event.target.value)}
                    placeholder={project.target_url}
                    aria-label="URL to verify against"
                    className="min-w-0 flex-1 rounded-xl border border-edge bg-void/60 px-3 py-2 text-[13px] text-ink transition-colors placeholder:text-ink-faint/50 focus:border-accent/50"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void act(() => onVerify(analysis.id, verifyUrl.trim() || undefined))
                    }
                  >
                    {busy ? 'Verifying…' : 'Run it'}
                  </Button>
                </div>

                {analysis.verification && (
                  <div className="space-y-2 pt-1">
                    {/* An unchanged page cannot tell you anything about the
                        patches, and reading it as "the fix failed" would be
                        a confident wrong answer. */}
                    {!analysis.verification.production_changed && (
                      <p className="rounded-xl border border-warn/25 bg-warn/8 px-3 py-2.5 text-[13px] text-warn">
                        The page hasn’t changed since the run, so this says nothing about whether
                        the fixes worked. Rebuild, then verify again.
                      </p>
                    )}
                    <p className="text-[13px] text-ink-dim">{analysis.verification.summary}</p>
                    {unresolved && (
                      <Status tone="bad" size="sm">
                        Some fixes didn’t land
                      </Status>
                    )}
                    {analysis.verification_screenshot_key && (
                      /* Thumb, not a bare <img>: this endpoint is
                         owner-gated, so pointing a tag straight at it
                         401s. It was missed when the other captures moved
                         to authenticated fetches. */
                      <Thumb
                        src={verificationProductionUrl(project.id, analysis.id)}
                        alt="The page after the fixes were applied"
                        className="mt-2 max-h-48 w-full rounded-xl border border-edge"
                      />
                    )}
                  </div>
                )}
              </div>
            )}

      <ComingNext />
    </div>
  )
}

/** The hand-off to GitHub: approved patches as a draft pull request.
 *
 * Deliberately a panel and not just a button. What a reviewer needs to see
 * before clicking is what will and won't happen: a new branch, a draft,
 * only the approved changes, merge left to them.
 */
function PullRequestPanel({
  repo,
  pr,
  approvedCount,
  busy,
  locked,
  onOpen,
}: {
  repo: string
  pr: PullRequestRecord | null
  approvedCount: number
  busy: boolean
  locked: boolean
  onOpen: () => void
}) {
  return (
    <section
      aria-labelledby="pr-panel-title"
      className="animate-rise mt-4 rounded-2xl border border-accent/30 bg-accent/8 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-accent">
            GitHub
          </p>
          <h3 id="pr-panel-title" className="font-display mt-1 text-[16px] font-bold text-ink">
            {pr ? `Draft PR #${pr.number} is open on ${repo}` : `Open a draft pull request on ${repo}`}
          </h3>
        </div>
        {pr ? (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-2 text-[13px] font-semibold text-accent-ink transition-opacity hover:opacity-90"
          >
            View on GitHub <span aria-hidden="true">↗</span>
          </a>
        ) : (
          <Button variant="primary" size="sm" disabled={busy || locked} onClick={onOpen}>
            {busy ? 'Opening…' : `Open draft PR (${approvedCount})`}
          </Button>
        )}
      </div>

      {pr ? (
        <div className="mt-3 space-y-2 text-[13px] text-ink-dim">
          <p>
            Branch <code className="font-mono text-[12px] text-ink">{pr.branch}</code> into{' '}
            <code className="font-mono text-[12px] text-ink">{pr.base}</code>. A draft, so merging
            is your call in GitHub’s review.
          </p>
          <ul className="space-y-1">
            {pr.included.map((f) => (
              <li key={f.finding_title}>
                <span className="text-ok" aria-hidden="true">
                  ✓{' '}
                </span>
                {f.finding_title}{' '}
                <code className="font-mono text-[12px] text-ink-faint">{f.file_path}</code>
              </li>
            ))}
            {pr.skipped.map((f) => (
              <li key={f.finding_title}>
                <span className="text-warn" aria-hidden="true">
                  –{' '}
                </span>
                {f.finding_title}: left out ({f.reason})
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ul className="mt-3 grid gap-1.5 text-[13px] text-ink-dim sm:grid-cols-2">
          <li>• Only the {approvedCount} approved {approvedCount === 1 ? 'fix' : 'fixes'}</li>
          <li>• On a new branch, never your default branch</li>
          <li>• Opened as a draft: you review and merge</li>
          <li>• Never touches workflow files</li>
        </ul>
      )}
      {locked && !pr && (
        <p className="mt-3 text-[12px] text-ink-faint">
          Read-only demo: sign in and connect your own repository to open a PR.
        </p>
      )}
    </section>
  )
}

function Runs({
  analyses,
  selectedId,
  onSelect,
}: {
  analyses: DesignAnalysis[]
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  if (analyses.length === 0) return <EmptyState title="No runs yet" />

  return (
    <ul className="space-y-2">
      {analyses.map((analysis, index) => {
        const counts = summarise(buildIssues(analysis))
        const isSelected = analysis.id === selectedId
        return (
          <li
            key={analysis.id}
            className="animate-rise"
            style={{ animationDelay: `${index * 40}ms` }}
          >
            <button
              type="button"
              onClick={() => onSelect(analysis.id)}
              aria-current={isSelected ? 'true' : undefined}
              className={`tilt flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border px-5 py-4 text-left transition-colors duration-200 ${
                isSelected
                  ? 'border-accent/40 bg-accent/10'
                  : 'border-edge bg-tint hover:border-edge-hi hover:bg-raised'
              }`}
            >
              <span className="text-sm font-medium text-ink">{timeAgo(analysis.created_at)}</span>
              <span className="font-mono text-[12px] text-ink-faint">
                {counts.total === 0
                  ? 'clean'
                  : `${counts.total} ${counts.total === 1 ? 'issue' : 'issues'}`}
                {counts.blocking > 0 && `, ${counts.blocking} blocking`}
                {counts.fixed > 0 && ` · ${counts.fixed} fixed`}
              </span>
              {isSelected && (
                <span className="ml-auto">
                  <Status tone="accent" size="sm">
                    Showing
                  </Status>
                </span>
              )}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** "2 hours ago", not a timestamp. For a QA run, how recent it is is the
 * whole question and the exact minute almost never is. */
function timeAgo(iso: string): string {
  const then = new Date(iso)
  const minutes = Math.round((Date.now() - then.getTime()) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  const days = Math.round(hours / 24)
  if (days <= 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`
  return then.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
