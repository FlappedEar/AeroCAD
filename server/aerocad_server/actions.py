# SPDX-License-Identifier: GPL-3.0-or-later
"""The changes a browser may ask for. Everything else in the engine's registry is unreachable:
adding an action here is the review point for exposing a command (docs/web/parity.md)."""

import re
import zipfile
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .config import Settings
from .errors import ApiError
from .store import Store

IMPORT_TYPES = {".stl", ".obj", ".ply", ".3mf", ".step", ".stp", ".iges", ".igs", ".brep"}

Name = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$"),
]
PartId = Annotated[int, Field(ge=1, le=2**53)]


class _Action(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Import(_Action):
    action: Literal["import"]
    asset: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{20}$")]
    units: Literal["um", "mm", "cm", "m", "in", "ft"] = "mm"


class Rename(_Action):
    action: Literal["rename"]
    part: PartId
    name: Name


class SetVisible(_Action):
    action: Literal["set_visible"]
    part: PartId
    visible: bool


class Remove(_Action):
    action: Literal["remove"]
    part: PartId


class Duplicate(_Action):
    action: Literal["duplicate"]
    part: PartId


class SetColor(_Action):
    action: Literal["set_color"]
    part: PartId
    color: Annotated[str, StringConstraints(pattern=r"^(#[0-9a-f]{6})?$")]  # empty: the default colour


class Isolate(_Action):
    action: Literal["isolate"]
    part: PartId


class Unisolate(_Action):
    """Shows what Isolate hid. The engine's worker knows which parts these are."""

    action: Literal["unisolate"]


class Undo(_Action):
    action: Literal["undo"]


class Redo(_Action):
    action: Literal["redo"]


Action = Annotated[
    Import | Rename | SetVisible | Remove | Duplicate | SetColor | Isolate | Unisolate | Undo | Redo,
    Field(discriminator="action"),
]


def to_command(action: _Action, project: str, store: Store, state: dict) -> tuple[str, dict]:
    match action:
        case Import():
            path = store.asset_path(project, action.asset)
            return "document.import", {"path": str(path), "units": action.units}
        case Rename():
            return "part.rename", {"id": action.part, "name": action.name}
        case SetVisible():
            return "part.set_visible", {"id": action.part, "visible": action.visible}
        case Remove():
            return "part.remove", {"id": action.part}
        case Duplicate():
            return "part.duplicate", {"id": action.part}
        case SetColor():
            return "part.set_color", {"id": action.part, "color": action.color}
        case Isolate():
            return "part.isolate", {"id": action.part}
        case Unisolate():
            if not state["isolation"]:
                raise ApiError(422, "command_failed", "No part is isolated")
            return "part.unisolate", {"ids": state["isolation"]["hidden"]}
        case Undo():
            return "edit.undo", {}
        case Redo():
            return "edit.redo", {}
    raise ApiError(400, "unknown_action", "Unknown action")


def asset_name(text: str) -> str:
    """The user's file name, safe as a single path component. The engine names the part after it."""
    base = re.split(r"[/\\]", text)[-1]
    base = re.sub(r"[\x00-\x1f\x7f]", "", base).strip().lstrip(".")
    stem, dot, suffix = base.rpartition(".")
    suffix = f".{suffix.lower()}" if dot else ""
    if not stem.strip() or suffix not in IMPORT_TYPES:
        raise ApiError(
            415,
            "unsupported_file",
            "Supported files: " + ", ".join(sorted(t[1:].upper() for t in IMPORT_TYPES)),
        )
    while len(stem.encode()) > 180:
        stem = stem[:-1]
    return stem.strip() + suffix


def check_upload(path: Path, name: str, settings: Settings) -> None:
    """3MF is a zip container: refuse archives that expand beyond the limit. The worker's memory
    limit covers archives that lie about their size."""
    if not name.endswith(".3mf"):
        return
    try:
        with zipfile.ZipFile(path) as archive:
            expanded = sum(i.file_size for i in archive.infolist())
            if len(archive.infolist()) > 10_000 or expanded > settings.max_expanded:
                raise ApiError(413, "archive_too_large", "The archive expands to more than the allowed size")
    except zipfile.BadZipFile:
        raise ApiError(422, "invalid_file", "The 3MF file is damaged") from None
