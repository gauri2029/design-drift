import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, func
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class DesignAnalysis(Base):
    """One Design QA workflow run against a project (see app.graph.state's
    DesignQAState and app.services.design_analysis).

    Project-scoped, not scan-scoped — the workflow analyzes a project's
    Figma side and captures its production app independent of any
    particular pixel-diff Scan. A project can be re-analyzed (e.g. after a
    model change, a Figma re-fetch, or a production deploy), hence a
    separate table rather than a single field on Project — same
    one-to-many shape as Project -> Scan.

    `result` mirrors app.agents.types.DesignAnalysisResult, stored as
    JSONB for the same reason as Review.result: a small fixed-shape record
    with no query/filter need yet. Every column after `result` is nullable
    because each was added once rows without it already existed (one
    column set per node's migration, as the graph grew) — new rows always
    set all of them together, in one graph run.
    """

    __tablename__ = "design_analyses"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False
    )

    # Which model produced this analysis — an audit/reproducibility trail,
    # same rationale as Review.model.
    model: Mapped[str] = mapped_column(nullable=False)
    result: Mapped[dict[str, object]] = mapped_column(JSONB, nullable=False)
    # Storage key for the Production Analysis Agent's captured screenshot
    # (see app.integrations.storage) — same pattern as
    # Scan.production_screenshot_key.
    production_screenshot_key: Mapped[str | None] = mapped_column(nullable=True)
    # The URL that screenshot was actually taken from. Recorded per run
    # rather than read back off Project.target_url, because that field is
    # editable: without this, a project retargeted after a run would make
    # every stored capture claim to be of a page it never showed. It's also
    # what verification compares against — a before/after taken from two
    # different URLs measures the difference between two sites, not the
    # effect of a patch.
    target_url: Mapped[str | None] = mapped_column(nullable=True)

    # The exact commit this run analyzed, when the source came from GitHub.
    # Recorded per run rather than on the project because it changes with
    # every push: without it, a months-old finding points at line numbers in
    # a file that has since moved, and nothing says so.
    source_commit_sha: Mapped[str | None] = mapped_column(nullable=True)
    # Visual Comparison Agent's deterministic pixel-diff result/image and
    # LLM judgment — same shapes as Scan.comparison_result/diff_image_key
    # and Review.result respectively.
    comparison_result: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    diff_image_key: Mapped[str | None] = mapped_column(nullable=True)
    visual_comparison: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # Accessibility Agent's deterministic axe-core report and LLM triage —
    # no separate image key, unlike the other agents: nothing new gets
    # stored to the storage backend here.
    accessibility_report: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    accessibility_interpretation: Mapped[dict[str, object] | None] = mapped_column(
        JSONB, nullable=True
    )
    # Every node's findings merged into one triaged list, plus the
    # problems_found flag — derived entirely from the columns above (see
    # app.agents.aggregate_findings), so it's denormalized on purpose:
    # stored rather than recomputed on read so the persisted row matches
    # exactly what the graph produced, even if the merge rules change.
    aggregated_findings: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # Code Analysis Agent's mapping of findings onto likely source files.
    # Null on runs where it didn't run at all — no problems found, or the
    # project has no source checkout (see app.agents.supervisor's fork), so
    # unlike the columns above this one stays null on plenty of good runs.
    code_analysis: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # Fix Agent's proposed patches. Proposals only — nothing here has been
    # applied to any checkout (see app.agents.fix), so this is a record of
    # what was suggested, not of what changed.
    fix_proposal: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # The human review of those proposals (app.schemas.fix_review.FixReview)
    # — the only column here written by a person rather than by the graph,
    # and the pause docs/principles.md #5 requires before anything is
    # applied. Null means the run hasn't been reviewed yet, which is the
    # state every run starts in; it's replaced wholesale on re-review
    # rather than appended to, since a reviewer changing their mind should
    # leave one current answer, not two.
    fix_review: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # What was written to the checkout the last time those approvals were
    # acted on (app.schemas.fix_application.FixApplication). Overwritten on
    # a re-apply rather than appended to: applying is repeatable (a
    # checkout can be reverted or rebuilt between attempts), and what
    # matters is the current state of those patches against the current
    # file, not a log of every attempt.
    fix_application: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    # The Verification Agent's answer to "did those applied patches
    # work?" (app.agents.types.VerificationResult), plus the re-capture it
    # judged from. Null until someone verifies; unlike every column above
    # it, this is written by a *second* graph run against a page that has
    # been rebuilt since (see app.graph.verification_workflow), which is
    # why the screenshots live in their own keys rather than overwriting
    # the originals — the before/after pair is the point.
    verification: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    verification_screenshot_key: Mapped[str | None] = mapped_column(nullable=True)
    # The URL verification captured from, which may be a local dev server
    # rather than the run's own target_url (see app.services.verification).
    verification_target_url: Mapped[str | None] = mapped_column(nullable=True)
    verification_diff_image_key: Mapped[str | None] = mapped_column(nullable=True)
    # The draft PR opened from this run's approved patches
    # (app.schemas.pull_request.PullRequestRecord). Null until someone opens
    # one; set once, so a retry returns the same PR instead of a second.
    pull_request: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
