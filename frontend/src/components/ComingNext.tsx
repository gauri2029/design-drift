/** Where the GitHub boundary sits today, and what moves it next.
 *
 * Placed at the end of the Fix view, where someone has just reviewed
 * patches. "Today" is what is built (draft PRs from approved patches, see
 * app/services/pull_request.py); "Next" is what is genuinely not.
 */
export function ComingNext() {
  return (
    <section
      aria-labelledby="coming-next-title"
      className="mt-8 rounded-3xl border border-dashed border-edge-hi bg-tint/40 p-5 sm:p-6"
    >
      <p className="inline-flex items-center gap-1.5 rounded-full border border-edge-hi bg-raised px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
        GitHub
      </p>

      <h3
        id="coming-next-title"
        className="font-display mt-3 text-[17px] font-bold leading-snug text-ink"
      >
        From approved fix to draft pull request
      </h3>

      <div className="mt-3 grid gap-5 sm:grid-cols-2">
        <div>
          <p className="text-[12px] font-semibold uppercase tracking-[0.07em] text-ink-faint">
            Today
          </p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-dim">
            Approved patches open as a <em className="not-italic text-ink">draft</em>{' '}
            pull request on a new branch, cut from the commit the run analyzed. Never
            an existing branch, never a merge, never workflow files. Or export a diff
            and <code className="font-mono text-[12px] text-ink">git apply</code> it yourself.
          </p>
        </div>
        <div>
          <p className="text-[12px] font-semibold uppercase tracking-[0.07em] text-accent">
            Next
          </p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-dim">
            Sign in with GitHub, so a PR is opened with your own identity and can
            only reach repositories you can already push to, instead of through
            the App&rsquo;s installation. Then: PR review comments fed back to the
            Fix Agent for a second pass.
          </p>
        </div>
      </div>
    </section>
  )
}
