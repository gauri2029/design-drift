import json
from collections.abc import AsyncIterator
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.auth import current_user_or_demo
from app.db.session import get_db
from app.integrations.axe.exceptions import AccessibilityScanError
from app.integrations.github.exceptions import (
    GitHubAPIError,
    GitHubNotConfiguredError,
    RepositoryNotPermittedError,
)
from app.integrations.llm.exceptions import LLMNotConfiguredError, LLMResponseError
from app.integrations.playwright.exceptions import PlaywrightCaptureError
from app.integrations.storage.base import StorageBackend
from app.integrations.storage.local import get_storage_backend
from app.models.project import Project
from app.models.user import User
from app.schemas.design_analysis import DesignAnalysisRead
from app.schemas.fix_review import FixReviewRequest
from app.schemas.verification import VerificationRequest
from app.services import demo as demo_service
from app.services import design_analysis as design_analysis_service
from app.services import projects as projects_service
from app.services import pull_request as pull_request_service
from app.services import verification as verification_service
from app.services.demo import DemoReadOnlyError
from app.services.design_analysis import (
    FixApplicationError,
    FixReviewError,
    ProjectNotAnalyzableError,
)
from app.services.github import InstallationNotLinkedError
from app.services.patch_export import (
    NothingToExportError,
    build_patch,
    build_patch_from_proposal,
)
from app.services.pull_request import PullRequestError
from app.services.verification import NotVerifiableError
from app.tools.repo_search import SourceNotAccessibleError

router = APIRouter(prefix="/projects/{project_id}/design-analysis", tags=["design-analysis"])


async def _get_project_or_404(project_id: UUID, db: AsyncSession, owner_id: UUID) -> Project:
    """The caller's project, or 404.

    Someone else's project is a 404 rather than a 403: a 403 would confirm
    the id names a real project, which is exactly what a guessed UUID is
    trying to find out.
    """
    project = await projects_service.get_project(db, project_id, owner_id=owner_id)
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="project not found")
    return project


async def _get_mutable_project_or_404(
    project_id: UUID, db: AsyncSession, owner_id: UUID, action: str
) -> Project:
    """The caller's project, refused if it's the read-only demo's.

    Mutating routes use this instead of `_get_project_or_404` so that
    adding a route which spends money or rewrites a stored run cannot
    silently skip the demo gate: the only convenient way to get the
    project is the one that also checks.
    """
    project = await _get_project_or_404(project_id, db, owner_id)
    try:
        await demo_service.guard_mutation(db, project, action)
    except DemoReadOnlyError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    return project


@router.post("", response_model=DesignAnalysisRead, status_code=status.HTTP_201_CREATED)
async def create_design_analysis(
    project_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> DesignAnalysisRead:
    project = await _get_mutable_project_or_404(project_id, db, user.id, "starting a new run")
    try:
        analysis = await design_analysis_service.create_design_analysis(db, project, storage)
    except ProjectNotAnalyzableError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except SourceNotAccessibleError as exc:
        # 409, not 502: the project's own source_path is misconfigured —
        # a state-of-this-resource problem the user can fix, not an
        # upstream service failing.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except LLMNotConfiguredError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except LLMResponseError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except PlaywrightCaptureError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except AccessibilityScanError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return DesignAnalysisRead.model_validate(analysis)


@router.get("", response_model=list[DesignAnalysisRead])
async def list_design_analyses(
    project_id: UUID,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user_or_demo),
) -> list[DesignAnalysisRead]:
    await _get_project_or_404(project_id, db, user.id)
    analyses = await design_analysis_service.list_design_analyses(db, project_id)
    return [DesignAnalysisRead.model_validate(analysis) for analysis in analyses]


@router.get("/{design_analysis_id}/production")
async def get_design_analysis_production_screenshot(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> Response:
    await _get_project_or_404(project_id, db, user.id)
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None or analysis.production_screenshot_key is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    return Response(
        content=storage.read(analysis.production_screenshot_key), media_type="image/png"
    )


@router.get("/{design_analysis_id}/diff")
async def get_design_analysis_diff_image(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> Response:
    await _get_project_or_404(project_id, db, user.id)
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None or analysis.diff_image_key is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    return Response(content=storage.read(analysis.diff_image_key), media_type="image/png")


@router.put("/{design_analysis_id}/fix-review", response_model=DesignAnalysisRead)
async def review_design_analysis_fixes(
    project_id: UUID,
    design_analysis_id: UUID,
    request: FixReviewRequest,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user_or_demo),
) -> DesignAnalysisRead:
    """The human-review pause in docs/architecture.md's workflow.

    PUT, not POST: a review is one current answer per run, and a reviewer
    changing their mind replaces it rather than adding a second one.
    """
    await _get_mutable_project_or_404(project_id, db, user.id, "recording a fix review")
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    try:
        analysis = await design_analysis_service.review_fix_proposal(
            db, analysis, request.decisions
        )
    except FixReviewError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return DesignAnalysisRead.model_validate(analysis)


@router.post("/{design_analysis_id}/apply", response_model=DesignAnalysisRead)
async def apply_design_analysis_fixes(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user_or_demo),
) -> DesignAnalysisRead:
    """Write this run's approved patches into the project's source checkout.

    POST, not PUT: applying is an event that happens once, not a value
    being set. It writes files and nothing else — no git, ever
    (docs/principles.md #5).
    """
    project = await _get_mutable_project_or_404(project_id, db, user.id, "applying patches")
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    try:
        analysis = await design_analysis_service.apply_fix_review(db, project, analysis)
    except FixApplicationError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except SourceNotAccessibleError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return DesignAnalysisRead.model_validate(analysis)


@router.post("/{design_analysis_id}/pull-request", response_model=DesignAnalysisRead)
async def open_design_analysis_pull_request(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user_or_demo),
) -> DesignAnalysisRead:
    """Open this run's approved patches as a draft PR on the project's repo.

    Owner-only and refused on the demo, like every write. Opens at most one
    PR per run; repeating the request returns the one already opened.
    """
    project = await _get_mutable_project_or_404(project_id, db, user.id, "opening a pull request")
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    try:
        analysis = await pull_request_service.open_draft_pull_request(db, project, analysis)
    except PullRequestError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except InstallationNotLinkedError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (GitHubAPIError, GitHubNotConfiguredError, RepositoryNotPermittedError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return DesignAnalysisRead.model_validate(analysis)


@router.get("/{design_analysis_id}/patch")
async def download_design_analysis_patch(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user_or_demo),
) -> Response:
    """The applied changes as a unified diff, for the user to take anywhere.

    Design Drift never pushes, commits, or opens a pull request. This is how
    an approved change reaches a repository: the user downloads it and runs
    `git apply` themselves, so the write stays on their side
    (docs/principles.md #5).
    """
    project = await _get_project_or_404(project_id, db, user.id)
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )

    # Preferred: diff the backup against the patched file, which shows the
    # change that actually landed on disk.
    #
    # Fallback: rebuild the diff from the stored proposal. A run's checkout
    # is scratch space — cleaned up, lost on redeploy, absent from a
    # restored database and from the public demo — and without this the
    # most useful artifact of a finished run would expire with the
    # workspace. The proposal carries both sides of every patch, each
    # verified against the real file when it was proposed.
    diff: str | None = None
    try:
        source_root = design_analysis_service.applied_source_root(project, analysis)
        if source_root is not None:
            diff = build_patch(analysis, source_root)
    except (NothingToExportError, FixApplicationError, SourceNotAccessibleError):
        diff = None

    if diff is None:
        try:
            diff = build_patch_from_proposal(analysis)
        except NothingToExportError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    return Response(
        content=diff,
        media_type="text/x-patch",
        headers={
            "Content-Disposition": (
                f'attachment; filename="design-drift-{design_analysis_id}.patch"'
            )
        },
    )


@router.post("/{design_analysis_id}/verify", response_model=DesignAnalysisRead)
async def verify_design_analysis(
    project_id: UUID,
    design_analysis_id: UUID,
    request: VerificationRequest | None = None,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> DesignAnalysisRead:
    """Re-measure the page and judge whether the applied patches worked.

    Launches a browser and makes a paid LLM call, same as running the
    workflow, so it's an explicit action rather than something that
    follows applying automatically.
    """
    project = await _get_mutable_project_or_404(project_id, db, user.id, "running verification")
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="design analysis not found"
        )
    try:
        analysis = await verification_service.verify_design_analysis(
            db,
            project,
            analysis,
            storage,
            target_url=request.target_url if request else None,
        )
    except NotVerifiableError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except LLMNotConfiguredError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except LLMResponseError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except PlaywrightCaptureError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except AccessibilityScanError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return DesignAnalysisRead.model_validate(analysis)


@router.get("/{design_analysis_id}/verification-production")
async def get_verification_production_screenshot(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> Response:
    await _get_project_or_404(project_id, db, user.id)
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None or analysis.verification_screenshot_key is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="verification not found")
    return Response(
        content=storage.read(analysis.verification_screenshot_key), media_type="image/png"
    )


@router.get("/{design_analysis_id}/verification-diff")
async def get_verification_diff_image(
    project_id: UUID,
    design_analysis_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> Response:
    await _get_project_or_404(project_id, db, user.id)
    analysis = await design_analysis_service.get_design_analysis(db, project_id, design_analysis_id)
    if analysis is None or analysis.verification_diff_image_key is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="verification not found")
    return Response(
        content=storage.read(analysis.verification_diff_image_key), media_type="image/png"
    )


# What each graph node is called in a progress display. Kept here rather
# than in the nodes: it's presentation, and the node names themselves are
# the workflow's own vocabulary (see app.agents.supervisor).
# Written for someone watching a progress list, not for someone reading
# the graph. Each one says what happened to *their* page, in the past
# tense, because by the time a line appears the step is finished.
NODE_LABELS = {
    "design_analysis": "Read your design",
    "production_analysis": "Opened your page",
    "visual_comparison": "Compared the two",
    "accessibility": "Checked accessibility",
    "aggregate_findings": "Sorted what matters",
    "code_analysis": "Found the code behind it",
    "fix": "Drafted the changes",
}


def _sse(event: str, data: dict[str, object]) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


@router.post("/stream")
async def stream_design_analysis(
    project_id: UUID,
    db: AsyncSession = Depends(get_db),
    storage: StorageBackend = Depends(get_storage_backend),
    user: User = Depends(current_user_or_demo),
) -> StreamingResponse:
    """The same run as POST "", streamed as it happens.

    A run launches a browser and makes several LLM calls, so it takes tens
    of seconds; the plain endpoint spends all of that saying nothing. Both
    are kept — this one needs a client that can read a response body
    incrementally, and the plain one stays the simpler thing to call from
    a script or curl.

    POST rather than GET because it starts work; a browser reads it with
    fetch + a stream reader rather than EventSource, which is GET-only.

    Failures arrive as an `error` event, not a status code: by the time a
    node fails the response has already begun, so the status is long
    since sent. The client has to read errors off the stream.
    """

    project = await _get_mutable_project_or_404(project_id, db, user.id, "starting a new run")

    async def events() -> AsyncIterator[str]:
        try:
            async for item in design_analysis_service.stream_design_analysis(db, project, storage):
                if isinstance(item, str):
                    yield _sse("node", {"node": item, "label": NODE_LABELS.get(item, item)})
                else:
                    yield _sse(
                        "complete",
                        DesignAnalysisRead.model_validate(item).model_dump(mode="json"),
                    )
        except (
            ProjectNotAnalyzableError,
            SourceNotAccessibleError,
            LLMNotConfiguredError,
            LLMResponseError,
            PlaywrightCaptureError,
            AccessibilityScanError,
        ) as exc:
            yield _sse("error", {"detail": str(exc)})

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        # Proxies that buffer would defeat the point of streaming at all.
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
