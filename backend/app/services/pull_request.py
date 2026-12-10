"""Open a run's human-approved patches as a draft pull request.

The step after review: instead of exporting a diff for someone to apply,
the approved patches land on a fresh branch and a *draft* PR is opened
against the project's branch. The boundaries are the point:

- Approved patches only. An unreviewed or rejected proposal never reaches
  GitHub (docs/principles.md #5); a PR is opened by an explicit request
  from the project's owner, never by the agent workflow itself.
- A new branch, created from the exact commit the run analyzed, so the
  patches' line numbers refer to the code they were written against.
  Nothing is ever written to an existing branch, and the PR is a draft,
  so merging is a human's decision in GitHub's own review UI.
- The same splice as local apply (app.tools.apply_patch), run against the
  files as GitHub serves them at that commit. A patch whose original code
  isn't there is left out of the PR and reported, never forced.
- Path rules on top of apply_patch's own: nothing under `.github/` (a
  workflow change is code that runs with the repo's secrets), and a cap on
  how many files one PR may touch.

No git runs on the server: every write is a GitHub REST call made with a
single installation token minted for this request and then dropped.
"""

import tempfile
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath

from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.types import Patch
from app.integrations.github import client as github_client
from app.integrations.github.exceptions import BranchExistsError
from app.models.design_analysis import DesignAnalysis
from app.models.project import Project
from app.schemas.pull_request import PullRequestFile, PullRequestRecord
from app.services import github as github_service
from app.services.design_analysis import _approved_patches, _approved_titles
from app.tools.apply_patch import apply_patches, resolve_within
from app.tools.repo_search import SOURCE_EXTENSIONS

MAX_FILES_PER_PULL_REQUEST = 10


class PullRequestError(Exception):
    """A draft PR can't be opened for this run, with a reason a user can act on."""


def _refuse_path(file_path: str) -> str | None:
    """Why a patch path may not be fetched or written, or None if it may.

    Checked before anything touches GitHub or the scratch directory. A
    patch's path came from an LLM, and this module writes it under a temp
    directory, so `../` here would be a write outside it, not just a
    rejected PR (caught by test_a_path_escaping_the_repo_is_never_written).
    """
    path = PurePosixPath(file_path)
    if path.is_absolute() or not path.parts or ".." in path.parts or "\\" in file_path:
        return "the patch path is not a plain path inside the repository"
    if path.parts[0] in {".github", ".git"}:
        return "files under .github/ or .git/ are never changed by a pull request from Design Drift"
    if path.suffix.lower() not in SOURCE_EXTENSIONS:
        return "only source files Design Drift could have read are changed"
    return None


def _explanations(fix_proposal: dict[str, object] | None) -> dict[str, tuple[str, str]]:
    fixes = (fix_proposal or {}).get("fixes")
    out: dict[str, tuple[str, str]] = {}
    if isinstance(fixes, list):
        for fix in fixes:
            if isinstance(fix, dict) and isinstance(fix.get("finding_title"), str):
                out[fix["finding_title"]] = (
                    str(fix.get("explanation") or ""),
                    str(fix.get("confidence") or ""),
                )
    return out


def _body(
    project: Project,
    analysis: DesignAnalysis,
    included: list[tuple[str, Patch]],
    skipped: list[PullRequestFile],
) -> str:
    notes = _explanations(analysis.fix_proposal)
    lines = [
        "Opened by **Design Drift** from a design-QA run that compared the Figma design "
        f"with <{project.target_url}>.",
        "",
        "Every change below was proposed by the Fix Agent and **approved by a human** in "
        "Design Drift before this PR was opened. It is a draft: review and merge it here "
        "as you would any other change.",
        "",
        "## Changes",
    ]
    for title, patch in included:
        explanation, confidence = notes.get(title, ("", ""))
        lines += [
            "",
            f"### {title}",
            f"`{patch.file_path}`, lines {patch.line_start}-{patch.line_end}"
            + (f" (confidence: {confidence})" if confidence else ""),
        ]
        if explanation:
            lines += ["", explanation]
    if skipped:
        lines += ["", "## Not included", ""]
        lines += [f"- **{s.finding_title}** (`{s.file_path}`): {s.reason}" for s in skipped]
    lines += [
        "",
        "---",
        f"Design Drift run `{analysis.id}` at commit `{analysis.source_commit_sha}`.",
    ]
    return "\n".join(lines)


async def open_draft_pull_request(
    db: AsyncSession, project: Project, analysis: DesignAnalysis
) -> DesignAnalysis:
    """Open (once) a draft PR with this run's approved patches.

    Idempotent: a run that already has a PR returns it unchanged, so a
    double click or a retry never opens a second one.
    """
    if analysis.pull_request is not None:
        return analysis

    full_name = project.github_repo_full_name
    if not full_name:
        raise PullRequestError(
            "this project doesn't read its source from GitHub, so there is no repository "
            "to open a pull request on"
        )
    base_sha = analysis.source_commit_sha
    if not base_sha:
        raise PullRequestError(
            "this run has no recorded commit, so its patches can't be tied to the code "
            "they were written against. Re-run the analysis."
        )

    approved = _approved_titles(analysis.fix_review)
    if not approved:
        raise PullRequestError("approve at least one proposed fix before opening a pull request")
    patches = _approved_patches(analysis.fix_proposal, approved)
    if not patches:
        raise PullRequestError("none of the approved findings has a patch to include")

    skipped: list[PullRequestFile] = []
    candidates: list[tuple[str, Patch]] = []
    for title, patch in patches:
        reason = _refuse_path(patch.file_path)
        if reason:
            skipped.append(
                PullRequestFile(finding_title=title, file_path=patch.file_path, reason=reason)
            )
        else:
            candidates.append((title, patch))

    files = sorted({patch.file_path for _, patch in candidates})
    if len(files) > MAX_FILES_PER_PULL_REQUEST:
        raise PullRequestError(
            f"these approvals touch {len(files)} files; a Design Drift PR is capped at "
            f"{MAX_FILES_PER_PULL_REQUEST}. Approve fewer fixes per pull request."
        )

    installation_id = await github_service.installation_for_repository(
        db, project.owner_id, full_name
    )
    repository = await github_client.get_repository(installation_id, full_name)
    github_client.assert_analyzable(repository)
    base_branch = project.github_branch or str(repository.get("default_branch") or "main")
    token = await github_client.installation_token(installation_id)

    # Fetch each file at the analyzed commit, then splice with the same code
    # local apply uses, in a scratch directory that is gone when we return.
    originals: dict[str, tuple[str, str]] = {}
    included: list[tuple[str, Patch]] = []
    with tempfile.TemporaryDirectory(prefix="design-drift-pr-") as scratch:
        root = Path(scratch)
        for path in files:
            text, blob_sha = await github_client.get_file(token, full_name, path, base_sha)
            originals[path] = (text, blob_sha)
            # Belt and braces: _refuse_path already rejected anything that
            # could resolve outside, and resolve_within proves it here.
            target = resolve_within(root, path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")

        outcomes = apply_patches(root, candidates)
        for title, patch in candidates:
            outcome = outcomes[title]
            if outcome.applied:
                included.append((title, patch))
            else:
                skipped.append(
                    PullRequestFile(
                        finding_title=title,
                        file_path=patch.file_path,
                        reason=outcome.reason or "could not be applied",
                    )
                )
        changed = {
            path: (root / path).read_text(encoding="utf-8")
            for path in sorted({patch.file_path for _, patch in included})
        }

    if not included:
        raise PullRequestError(
            "none of the approved patches still matches the code at the analyzed commit, "
            "so there is nothing to put in a pull request"
        )

    branch = f"design-drift/fix-{analysis.id.hex[:8]}"
    try:
        await github_client.create_branch(token, full_name, branch, base_sha)
    except BranchExistsError:
        # Left behind by an earlier attempt that failed after creating it.
        # Never reused: a fresh name means we only ever write to a branch
        # this request created.
        branch = f"{branch}-{datetime.now(UTC).strftime('%Y%m%d%H%M%S')}"
        await github_client.create_branch(token, full_name, branch, base_sha)

    for path, text in changed.items():
        titles = [title for title, patch in included if patch.file_path == path]
        await github_client.update_file(
            token,
            full_name,
            path=path,
            text=text,
            blob_sha=originals[path][1],
            branch=branch,
            message="Design Drift: " + "; ".join(titles),
        )

    title = (
        f"Design Drift: {included[0][0]}"
        if len(included) == 1
        else f"Design Drift: {len(included)} approved design fixes"
    )
    pr = await github_client.create_draft_pull_request(
        token,
        full_name,
        head=branch,
        base=base_branch,
        title=title[:200],
        body=_body(project, analysis, included, skipped),
    )

    analysis.pull_request = PullRequestRecord(
        url=str(pr.get("html_url")),
        number=int(pr.get("number") or 0),
        branch=branch,
        base=base_branch,
        opened_at=datetime.now(UTC),
        included=[
            PullRequestFile(finding_title=title, file_path=patch.file_path)
            for title, patch in included
        ],
        skipped=skipped,
    ).model_dump(mode="json")
    await db.commit()
    await db.refresh(analysis)
    return analysis
