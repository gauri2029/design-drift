"""The record of a draft pull request opened from a run's approved patches.

See app.services.pull_request for the rules around opening one.
"""

from datetime import datetime

from pydantic import BaseModel


class PullRequestFile(BaseModel):
    finding_title: str
    file_path: str
    # Why it was left out of the PR. Null for an included change.
    reason: str | None = None


class PullRequestRecord(BaseModel):
    url: str
    number: int
    branch: str
    base: str
    opened_at: datetime
    included: list[PullRequestFile]
    skipped: list[PullRequestFile] = []
