"""Versioned limits for distinct original source videos."""
import math

MIN_SOURCES, MAX_SOURCES = 2, 5
MIN_SOURCE_SECONDS, MAX_SOURCE_SECONDS = 720.0, 1500.0
PARALLEL_REVISION = 3
# Revision still selects editing/dispatch behavior, not conflicting source limits.
PARALLEL_MIN_SOURCES, PARALLEL_MAX_SOURCES = MIN_SOURCES, MAX_SOURCES
PARALLEL_MIN_SECONDS, PARALLEL_MAX_SECONDS = MIN_SOURCE_SECONDS, MAX_SOURCE_SECONDS

class SourcePolicyError(ValueError):
    def __init__(self, reason, **detail):
        self.detail = {"reason": reason, "minimum_sources": MIN_SOURCES,
                       "maximum_sources": MAX_SOURCES, "source_seconds_min": MIN_SOURCE_SECONDS,
                       "source_seconds_max": MAX_SOURCE_SECONDS,
                       **detail}
        super().__init__(reason)

def parallel(revision):
    return type(revision) is int and revision >= PARALLEL_REVISION

def duration_ok(seconds, revision=2):
    return type(seconds) in (int, float) and math.isfinite(seconds) and MIN_SOURCE_SECONDS <= seconds <= MAX_SOURCE_SECONDS

def count_ok(count):
    return type(count) is int and MIN_SOURCES <= count <= MAX_SOURCES

def validate_sources(sources, durations=None, revision=2):
    bounds = {"minimum_sources":MIN_SOURCES,"maximum_sources":MAX_SOURCES}
    if not isinstance(sources, list) or not count_ok(len(sources)):
        raise SourcePolicyError("SOURCE_COUNT_MUST_BE_2_TO_5", source_count=len(sources) if isinstance(sources, list) else 0, **bounds)
    if any(not isinstance(row, dict) for row in sources):
        raise SourcePolicyError("SOURCE_RECORD_INVALID", **bounds)
    if durations is not None and len(durations) != len(sources):
        raise SourcePolicyError("SOURCE_DURATION_COUNT_MISMATCH", **bounds)
    for index, row in enumerate(sources):
        seconds = row.get("duration_seconds") if durations is None else durations[index]
        if not duration_ok(seconds, revision):
            raise SourcePolicyError("SOURCE_MUST_BE_12_TO_25_MINUTES", source_id=row.get("source_id"), duration_seconds=seconds, **bounds)
    for field in ("source_id", "asset_ref", "video_id"):
        values = [row[field] for row in sources if row.get(field)]
        if len(values) != len(set(values)):
            raise SourcePolicyError("DUPLICATE_ORIGINAL_VIDEO", identity_field=field, **bounds)
    for field, alternate in (("file_sha256", "sha256"), ("canonical_ref", "provenance_page")):
        values = [row.get(field) or row.get(alternate) for row in sources]
        known = [value for value in values if value]
        if len(known) != len(set(known)):
            raise SourcePolicyError("DUPLICATE_ORIGINAL_VIDEO", identity_field=field, **bounds)
    return sources
