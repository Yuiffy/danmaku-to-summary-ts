"""Shared model capability rules for the Seedance queue tools."""
from __future__ import annotations


VALID_MODELS = frozenset(
    {
        "seedance2.0",
        "seedance2.0mini",
        "seedance2.0_vip",
        "seedance2.0fast_vip",
        "seedance2.5",
    }
)
VALID_RESOLUTIONS = frozenset({"480p", "720p", "1080p", "4k"})

_MODEL_RESOLUTIONS = {
    "seedance2.0": frozenset({"720p"}),
    "seedance2.0mini": frozenset({"720p"}),
    "seedance2.0_vip": frozenset({"720p", "1080p", "4k"}),
    "seedance2.0fast_vip": frozenset({"720p", "1080p", "4k"}),
    "seedance2.5": frozenset({"480p", "720p", "1080p"}),
}
_MODEL_DURATION_RANGES = {
    "seedance2.5": (4, 30),
}


def supported_resolutions(model: str) -> frozenset[str]:
    return _MODEL_RESOLUTIONS.get(model, frozenset())


def duration_bounds(model: str) -> tuple[int, int]:
    return _MODEL_DURATION_RANGES.get(model, (4, 15))


# Canvas-only profiles must not expand the legacy Dreamina CLI allowlist.
CANVAS_MODELS = {
    "seedance2.6flash": ("seedance_2.6_flash", ("720p",)),
    "happywan": ("dreamina_happywan", ("480p",)),
    "seedance2.0fast_vip": ("seedance_2.0_fast_vip", ("480p", "720p")),
    "kling4.5preview_draft": ("dreamina_kling_45_preview_draft", ("480p",)),
    "seedance2.0mini": ("seedance_2.0_mini", ("720p",)),
}


def canvas_mode(model, images, videos, audio):
    if model == "kling4.5preview_draft":
        if videos or audio or len(images) > 2:
            raise ValueError("invalid Kling frame references")
        return "first_last_frame" if images else "t2v"
    return "m2v" if images or videos else "t2v"
