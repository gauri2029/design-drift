"""Opening approved patches as a draft pull request.

GitHub is replaced by an in-memory fake that records every write, so each
test can assert not only what was opened but what was *never* touched: no
write to an existing branch, nothing for an unapproved patch, no second PR.
"""

import uuid
from typing import Any

import pytest

from app.integrations.github import client as github_client
from app.integrations.github.exceptions import BranchExistsError
from app.models.design_analysis import DesignAnalysis
from app.models.project import Project
from app.services import github as github_service
from app.services import pull_request as pr_service
from app.services.pull_request import PullRequestError, open_draft_pull_request

pytestmark = pytest.mark.anonymous

SHA = "a" * 40
INDEX = """<!doctype html>
<html>
  <body>
    <h1>Recipes</h1>
    <p class="subtitle">Old subtitle</p>
  </body>
</html>
"""


class FakeGitHub:
    def __init__(self, files: dict[str, str], existing_branches: set[str] | None = None) -> None:
        self.files = files
        self.existing = existing_branches or set()
        self.branches: list[tuple[str, str]] = []
        self.writes: list[dict[str, Any]] = []
        self.pulls: list[dict[str, Any]] = []

    async def get_repository(self, installation_id: int, full_name: str) -> dict[str, Any]:
        return {"full_name": full_name, "private": False, "default_branch": "main"}

    async def installation_token(self, installation_id: int) -> str:
        return "token"

    async def get_file(self, token: str, full_name: str, path: str, ref: str) -> tuple[str, str]:
        assert ref == SHA, "files must be read at the analyzed commit"
        return self.files[path], f"blob-{path}"

    async def create_branch(self, token: str, full_name: str, branch: str, from_sha: str) -> None:
        if branch in self.existing:
            raise BranchExistsError("exists")
        self.branches.append((branch, from_sha))

    async def update_file(self, token: str, full_name: str, **kwargs: Any) -> None:
        self.writes.append(kwargs)

    async def create_draft_pull_request(
        self, token: str, full_name: str, **kwargs: Any
    ) -> dict[str, Any]:
        self.pulls.append(kwargs)
        return {"html_url": f"https://github.com/{full_name}/pull/7", "number": 7}


class FakeSession:
    async def commit(self) -> None:
        pass

    async def refresh(self, _: object) -> None:
        pass


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch) -> FakeGitHub:
    fake = FakeGitHub({"index.html": INDEX})
    for name in (
        "get_repository",
        "installation_token",
        "get_file",
        "create_branch",
        "update_file",
        "create_draft_pull_request",
    ):
        monkeypatch.setattr(github_client, name, getattr(fake, name))
    monkeypatch.setattr(github_client, "assert_analyzable", lambda repository: None)

    async def installation(db: object, user_id: object, full_name: str) -> int:
        return 1

    monkeypatch.setattr(github_service, "installation_for_repository", installation)
    return fake


def _project(**overrides: Any) -> Project:
    values: dict[str, Any] = {
        "id": uuid.uuid4(),
        "owner_id": uuid.uuid4(),
        "name": "Recipes",
        "figma_file_key": "k",
        "figma_node_id": "1:1",
        "target_url": "https://recipes.example.com",
        "github_repo_full_name": "someone/recipes-gallery",
        "github_branch": None,
    }
    values.update(overrides)
    return Project(**values)


def _fix(title: str, path: str, line: int, original: str, replacement: str) -> dict[str, Any]:
    return {
        "finding_title": title,
        "no_fix": False,
        "confidence": "high",
        "original_code_found": True,
        "explanation": f"Fixes {title}.",
        "patch": {
            "file_path": path,
            "line_start": line,
            "line_end": line,
            "original_code": original,
            "replacement_code": replacement,
        },
    }


SUBTITLE = _fix(
    "Incorrect subtitle text",
    "index.html",
    5,
    '    <p class="subtitle">Old subtitle</p>',
    '    <p class="subtitle">Everyday recipes</p>',
)


def _analysis(fixes: list[dict[str, Any]], decisions: dict[str, str], **overrides: Any):
    values: dict[str, Any] = {
        "id": uuid.uuid4(),
        "model": "test",
        "result": {},
        "source_commit_sha": SHA,
        "fix_proposal": {"summary": "s", "fixes": fixes},
        "fix_review": {
            "decisions": [
                {"finding_title": t, "decision": d, "note": None} for t, d in decisions.items()
            ],
            "reviewed_at": "2026-12-01T10:00:00Z",
        },
        "pull_request": None,
    }
    values.update(overrides)
    return DesignAnalysis(**values)


async def test_opens_a_draft_pr_from_a_new_branch_at_the_analyzed_commit(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "approved"})

    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    [(branch, from_sha)] = github.branches
    assert branch == f"design-drift/fix-{analysis.id.hex[:8]}"
    assert from_sha == SHA
    [write] = github.writes
    # Only ever onto the branch this request created.
    assert write["branch"] == branch
    assert write["path"] == "index.html"
    assert "Everyday recipes" in write["text"] and "Old subtitle" not in write["text"]
    assert write["text"].startswith("<!doctype html>")
    [pull] = github.pulls
    assert pull["base"] == "main" and pull["head"] == branch
    assert "approved by a human" in pull["body"]
    assert analysis.pull_request is not None
    assert analysis.pull_request["url"].endswith("/pull/7")


async def test_draft_is_requested_from_github():
    """The client always sends draft=true; the service never chooses."""
    import inspect

    source = inspect.getsource(github_client.create_draft_pull_request)
    assert '"draft": True' in source


async def test_a_second_request_returns_the_same_pr_without_touching_github(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "approved"})
    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]
    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert len(github.branches) == 1
    assert len(github.pulls) == 1


async def test_nothing_is_written_without_an_approval(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "rejected"})

    with pytest.raises(PullRequestError, match="approve"):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.branches == [] and github.writes == [] and github.pulls == []


async def test_only_approved_patches_are_included(github):
    other = _fix("Heading", "index.html", 4, "    <h1>Recipes</h1>", "    <h1>All recipes</h1>")
    analysis = _analysis(
        [SUBTITLE, other], {"Incorrect subtitle text": "approved", "Heading": "rejected"}
    )

    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    [write] = github.writes
    assert "Everyday recipes" in write["text"]
    assert "All recipes" not in write["text"]


async def test_workflow_files_are_never_changed(github):
    github.files[".github/workflows/ci.yml"] = "on: push\n"
    workflow = _fix("Sneaky", ".github/workflows/ci.yml", 1, "on: push", "on: pull_request_target")
    analysis = _analysis([workflow], {"Sneaky": "approved"})

    with pytest.raises(PullRequestError):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.branches == [] and github.writes == []


async def test_a_path_escaping_the_repo_is_never_written(github):
    escape = _fix("Escape", "../../etc/passwd.html", 1, "x", "y")
    analysis = _analysis([escape], {"Escape": "approved"})

    with pytest.raises(PullRequestError):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.writes == []


async def test_a_stale_patch_is_left_out_and_reported(github):
    stale = _fix("Gone", "index.html", 2, "    <div>not here</div>", "    <div>x</div>")
    analysis = _analysis(
        [SUBTITLE, stale], {"Incorrect subtitle text": "approved", "Gone": "approved"}
    )

    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    [pull] = github.pulls
    assert "Not included" in pull["body"] and "Gone" in pull["body"]
    assert analysis.pull_request is not None
    assert [s["finding_title"] for s in analysis.pull_request["skipped"]] == ["Gone"]


async def test_when_nothing_applies_no_branch_is_created(github):
    stale = _fix("Gone", "index.html", 2, "    <div>not here</div>", "    <div>x</div>")
    analysis = _analysis([stale], {"Gone": "approved"})

    with pytest.raises(PullRequestError, match="nothing to put"):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.branches == []


async def test_an_existing_branch_is_never_reused(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "approved"})
    github.existing.add(f"design-drift/fix-{analysis.id.hex[:8]}")

    await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    [(branch, _)] = github.branches
    assert branch.startswith(f"design-drift/fix-{analysis.id.hex[:8]}-")
    assert all(write["branch"] == branch for write in github.writes)


async def test_the_project_branch_is_the_pr_base(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "approved"})

    await open_draft_pull_request(
        FakeSession(),  # type: ignore[arg-type]
        _project(github_branch="develop"),
        analysis,
    )

    assert github.pulls[0]["base"] == "develop"


async def test_a_project_without_github_is_refused(github):
    analysis = _analysis([SUBTITLE], {"Incorrect subtitle text": "approved"})

    with pytest.raises(PullRequestError, match="GitHub"):
        await open_draft_pull_request(
            FakeSession(),  # type: ignore[arg-type]
            _project(github_repo_full_name=None),
            analysis,
        )


async def test_a_run_without_a_commit_is_refused(github):
    analysis = _analysis(
        [SUBTITLE], {"Incorrect subtitle text": "approved"}, source_commit_sha=None
    )

    with pytest.raises(PullRequestError, match="commit"):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.branches == []


async def test_too_many_files_is_refused(github, monkeypatch):
    monkeypatch.setattr(pr_service, "MAX_FILES_PER_PULL_REQUEST", 1)
    github.files["about.html"] = INDEX
    second = {**SUBTITLE, "finding_title": "Other", "patch": {**SUBTITLE["patch"]}}
    second["patch"]["file_path"] = "about.html"
    analysis = _analysis(
        [SUBTITLE, second], {"Incorrect subtitle text": "approved", "Other": "approved"}
    )

    with pytest.raises(PullRequestError, match="capped"):
        await open_draft_pull_request(FakeSession(), _project(), analysis)  # type: ignore[arg-type]

    assert github.branches == []
