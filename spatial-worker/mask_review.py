"""The mask review: what a person looks at, and decides, before a masked dataset is trained (contract 0.8.9, section 1).

Stage A is `source_set` with `input.maskReview: "collect"`. Beside the masked dataset it keeps a private review set in
the job's output directory:

    review/review.json                 the manifest: every image, its input file, its size and its regions
    review/original/<name>.jpg         every image, unmasked, upright, sRGB, at the dataset's size (never leaves the Node)
    review/thumb/<name>.jpg            every image as it will be sent: the masked copy, long side 1024
    review/thumb-original/<name>.jpg   the images with regions, unmasked, long side 1024
    review/crop/<name>.<index>.jpg     one per region: the unmasked region with a margin, long side 512

A region is `masked` (the masker filled it) or `flagged` (a large detection the masker did not fill and left for a
look). Its box is a fraction of the image, rounded outwards to six decimals so a box never shrinks. The boxes come from
the masker's own review output (`face_mask.FaceMasker.find_regions`); nothing is detected a second time.

Stage B is the `reviewed_set` mode. The Node assembles the stage A dataset, the review set and the artist's
`apply.json`. The worker rebuilds only the images whose masking changed, from their unmasked originals, filling every
box that is still masked with the same flat fill as stage A. Stage B never runs the detector, and nothing unmasked is
written to its output.

Nothing here imports torch, FastAPI or NumPy at import time.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import pathlib
import re
import shutil
import time
from typing import Any, Callable

from video_pipeline import WorkerError
from worker_version import WORKER_VERSION

log = logging.getLogger("kubus.worker.mask_review")

REVIEW_SCHEMA = "kubus.mask-review-set/1"
APPLY_SCHEMA = "kubus.mask-review-apply/1"
SUMMARY_SCHEMA = "kubus.mask-review/1"
MAX_REGIONS_PER_IMAGE = 64
THUMB_LONG_SIDE = 1024
CROP_LONG_SIDE = 512
CROP_MARGIN = 0.2
REVIEW_FOLDERS = ("original", "thumb", "thumb-original", "crop")
KINDS = ("masked", "flagged")
ACTIONS = ("mask", "show")
# Names, indexes and digests are matched whole: \Z, not $, which also matches before a trailing newline (such a
# name would split in two in the COLMAP image list).
IMAGE_NAME = re.compile(r"^(photo|video)_[0-9]{5}\Z")
SHA256 = re.compile(r"^[0-9a-f]{64}\Z")
INDEX = re.compile(r"^(0|[1-9][0-9]{0,3})\Z")
HOLD_NAME = re.compile(r"^[0-9A-Za-z-]{1,64}\Z")


def _invalid(message: str) -> WorkerError:
    """The Node's apply or the reviewed set does not fit the review (a 422 the artist can act on)."""
    return WorkerError("mask_review_invalid", message, 422)


def _broken(message: str) -> WorkerError:
    """The review set itself is not what stage A wrote."""
    return WorkerError("prepared_dataset_invalid", message, 422)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _ordered(low: float, high: float) -> tuple:
    """Two fractions in order with a width: a box must never be empty after rounding."""
    if high <= low:
        high = min(1.0, round(low + 1e-6, 6))
    if high <= low:
        low = round(high - 1e-6, 6)
    return low, high


def box_fraction(box: tuple, width: int, height: int) -> list:
    """A pixel box (x0, y0, x1, y1) of a width x height image as fractions, rounded outwards to six decimals."""
    x0, y0, x1, y1 = box
    left = min(1.0, max(0.0, math.floor(x0 / width * 1e6) / 1e6))
    top = min(1.0, max(0.0, math.floor(y0 / height * 1e6) / 1e6))
    right = min(1.0, max(0.0, math.ceil(x1 / width * 1e6) / 1e6))
    bottom = min(1.0, max(0.0, math.ceil(y1 / height * 1e6) / 1e6))
    left, right = _ordered(left, right)
    top, bottom = _ordered(top, bottom)
    return [round(left, 6), round(top, 6), round(right, 6), round(bottom, 6)]


def pixel_box(box: list, width: int, height: int) -> tuple:
    """The pixels a fractional box covers in a width x height image, rounded outwards so no region shrinks."""
    left, top, right, bottom = box
    x0 = min(width - 1, max(0, math.floor(left * width)))
    y0 = min(height - 1, max(0, math.floor(top * height)))
    x1 = min(width, max(x0 + 1, math.ceil(right * width)))
    y1 = min(height, max(y0 + 1, math.ceil(bottom * height)))
    return x0, y0, x1, y1


def region_fractions(filled: list, flagged: list, width: int, height: int) -> list:
    """The review's regions for one image: the masked ones in the order they were filled, then the flagged ones.

    `filled` and `flagged` are the pixel boxes the masker's review output gives, in an image of width x height.
    """
    regions = [("masked", box) for box in filled] + [("flagged", box) for box in flagged]
    if len(regions) > MAX_REGIONS_PER_IMAGE:
        raise WorkerError("mask_review_too_many_regions", f"An image has {len(regions)} regions; the review takes at most {MAX_REGIONS_PER_IMAGE}",
                          422, {"regions": len(regions)})
    return [{"index": index, "kind": kind, "box": box_fraction(box, width, height)} for index, (kind, box) in enumerate(regions)]


class ReviewCollector:
    """Writes one job's review set: `add` for every image as it is prepared, `write` once pose solving has succeeded."""

    def __init__(self, root: pathlib.Path):
        self.root = root
        self.images: list = []
        for folder in REVIEW_FOLDERS:
            (root / folder).mkdir(parents=True, exist_ok=True)

    def add(self, name: str, *, input_path: str, kind: str, width: int, height: int, regions: list, seconds: float | None = None) -> None:
        entry: dict = {"name": name, "input": input_path, "kind": kind, "width": int(width), "height": int(height),
                       "regions": [dict(region) for region in regions]}
        if kind == "frame" and seconds is not None:
            entry["seconds"] = round(float(seconds), 1)
        self.images.append(entry)

    def write(self, groups: list) -> None:
        """`groups` is [(file names, one shared camera?)] as stage A solved them."""
        document = {
            "schema": REVIEW_SCHEMA, "workerVersion": WORKER_VERSION,
            "groups": [{"names": list(names), "sameCamera": bool(same)} for names, same in groups],
            "images": self.images,
        }
        temporary = self.root / "review.json.tmp"
        temporary.write_text(json.dumps(document, sort_keys=True), encoding="utf-8")
        os.replace(temporary, self.root / "review.json")


def _resized(image: Any, long_side: int) -> Any:
    from PIL import Image

    factor = min(1.0, long_side / max(image.size))
    if factor >= 1.0:
        return image
    return image.resize((max(1, round(image.size[0] * factor)), max(1, round(image.size[1] * factor))), Image.LANCZOS)


def copy_original(source: pathlib.Path, target: pathlib.Path) -> None:
    """A frame's unmasked pixels for the review: decoded as they are, JPEG quality 95, the source's EXIF kept."""
    from PIL import Image

    with Image.open(source) as opened:
        exif = opened.info.get("exif")
        image = opened.convert("RGB")
    image.save(target, "JPEG", quality=95, **({"exif": exif} if exif else {}))


def write_derivatives(root: pathlib.Path, name: str, masked_path: pathlib.Path, original_path: pathlib.Path, regions: list) -> None:
    """The thumbnails and crops of one image, from its masked dataset copy and its unmasked review original."""
    from PIL import Image

    with Image.open(masked_path) as opened:
        masked = opened.convert("RGB")
    with Image.open(original_path) as opened:
        original = opened.convert("RGB")
    if masked.size != original.size:
        # Stage A wrote both files in the same run, so this is a worker fault, not something the artist did.
        raise WorkerError("prepared_dataset_invalid", "The review original does not match its dataset image", 500)
    width, height = original.size
    _resized(masked, THUMB_LONG_SIDE).save(root / "thumb" / f"{name}.jpg", "JPEG", quality=80)
    if regions:
        _resized(original, THUMB_LONG_SIDE).save(root / "thumb-original" / f"{name}.jpg", "JPEG", quality=80)
    for region in regions:
        x0, y0, x1, y1 = pixel_box(region["box"], width, height)
        margin_x, margin_y = (x1 - x0) * CROP_MARGIN, (y1 - y0) * CROP_MARGIN
        crop = original.crop((
            max(0, math.floor(x0 - margin_x)), max(0, math.floor(y0 - margin_y)),
            min(width, math.ceil(x1 + margin_x)), min(height, math.ceil(y1 + margin_y)),
        ))
        _resized(crop, CROP_LONG_SIDE).save(root / "crop" / f"{name}.{region['index']}.jpg", "JPEG", quality=85)


# ---- the review sets a finished collect holds on this host until the Node takes them ------------------------------

REVIEW_HOLD_SECONDS = 6 * 60 * 60


def review_hold_seconds() -> float:
    """How long a finished collect's review set may wait on this host for the Node (KUBUS_SPATIAL_REVIEW_HOLD_SECONDS).

    The Node takes the set within minutes of the collect finishing. Six hours outlasts a Node that restarted, and keeps the
    unmasked originals from sitting on a rig for days. An invalid value takes the default.
    """
    default = float(REVIEW_HOLD_SECONDS)
    try:
        value = float(os.environ.get("KUBUS_SPATIAL_REVIEW_HOLD_SECONDS", default))
    except ValueError:
        return default
    return value if math.isfinite(value) and value > 0 else default


class ReviewHolds:
    """One record per finished collect (the review set it left and when), swept until the Node has taken the set or the hold ran out.

    A collect keeps its review set in the job's output directory until the Node moves it to the attempt (contract section 2,
    step 3). A Node that dies, or loses its local state, in between would leave the unmasked originals on this host, and
    nothing else on the worker removes them; the sweep does. A set the Node already moved is only forgotten. A set whose
    review.json is no longer the one recorded (a later collect into the same directory) is only forgotten too, so it is never
    removed. Only a directory named review under `containment` is ever removed. A Node that comes back after the sweep finds
    the set gone and collects again: the fail-closed outcome.
    """

    def __init__(self, root: pathlib.Path, containment: pathlib.Path, hold_seconds: float, clock: Callable[[], float] = time.time):
        self.root = pathlib.Path(root)
        self.containment = pathlib.Path(containment).resolve()
        self.hold_seconds = float(hold_seconds)
        self.clock = clock

    def hold(self, job_id: str, review: pathlib.Path) -> None:
        """Records the review set of a finished collect. Raises OSError or ValueError when it cannot be recorded."""
        if HOLD_NAME.match(job_id) is None:
            raise ValueError("invalid job id")
        digest = hashlib.sha256((review / "review.json").read_bytes()).hexdigest()
        record = {"review": str(review), "manifestSha256": digest, "since": self.clock()}
        self.root.mkdir(parents=True, exist_ok=True)
        temporary = self.root / f"{job_id}.json.tmp"
        temporary.write_text(json.dumps(record, sort_keys=True), encoding="utf-8")
        os.replace(temporary, self.root / f"{job_id}.json")

    def sweep(self) -> int:
        """Forgets the records whose set is gone or is not the one recorded, and removes the sets held past the hold.

        Returns how many sets were removed. A set that cannot be removed keeps its record, so the next sweep tries again.
        """
        if not self.root.is_dir():
            return 0
        removed = 0
        now = self.clock()
        for record_path in sorted(self.root.glob("*.json")):
            try:
                record = json.loads(record_path.read_text(encoding="utf-8"))
                review = pathlib.Path(record["review"])
                digest, since = record["manifestSha256"], float(record["since"])
            except (OSError, ValueError, KeyError, TypeError):
                record_path.unlink(missing_ok=True)  # a record that cannot be read names nothing to remove
                continue
            if review.name != "review" or self.containment not in review.resolve().parents:
                log.warning("forgetting a mask review hold that names a path outside the shared runtime")
                record_path.unlink(missing_ok=True)
                continue
            if _digest(review / "review.json") != digest:  # moved away, or a different set now
                record_path.unlink(missing_ok=True)
                continue
            if now - since < self.hold_seconds:
                continue
            shutil.rmtree(review, ignore_errors=True)
            if review.exists():
                log.warning("could not remove a held mask review set; it stays recorded for the next sweep")
                continue
            log.info("removed a mask review set the Node did not take")
            record_path.unlink(missing_ok=True)
            removed += 1
        return removed


def _digest(path: pathlib.Path) -> str:
    """SHA-256 of a file's bytes, or an empty string when it cannot be read (which matches no recorded digest)."""
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return ""


# ---- stage B: the artist's decisions -------------------------------------------------------------------------------

def _check_image(image: Any, names: set) -> None:
    if not isinstance(image, dict):
        raise _broken("The mask review set lists an image that is not an object")
    name = image.get("name")
    if not isinstance(name, str) or IMAGE_NAME.match(name) is None or name in names:
        raise _broken("The mask review set has an image name that is missing, malformed or repeated")
    names.add(name)
    if image.get("kind") not in ("photo", "frame") or not isinstance(image.get("input"), str):
        raise _broken(f"The mask review set's image {name} has no kind or input")
    if not (_is_int(image.get("width")) and _is_int(image.get("height")) and image["width"] > 0 and image["height"] > 0):
        raise _broken(f"The mask review set's image {name} has no size")
    regions = image.get("regions")
    if not isinstance(regions, list) or len(regions) > MAX_REGIONS_PER_IMAGE:
        raise _broken(f"The mask review set's image {name} has no valid region list")
    for position, region in enumerate(regions):
        box = region.get("box") if isinstance(region, dict) else None
        if not (isinstance(region, dict) and _is_int(region.get("index")) and region["index"] == position and region.get("kind") in KINDS):
            raise _broken(f"The mask review set's image {name} has a region out of order or of an unknown kind")
        if not (isinstance(box, list) and len(box) == 4 and all(_is_number(value) and 0.0 <= value <= 1.0 for value in box)):
            raise _broken(f"The mask review set's image {name} has a region box outside the image")
        if not (box[0] < box[2] and box[1] < box[3]):
            raise _broken(f"The mask review set's image {name} has an empty region box")


def read_review(root: pathlib.Path) -> dict:
    """The review set's manifest, checked. Stage A wrote it; the Node carries it back unchanged."""
    try:
        document = json.loads((root / "review.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise _broken("The mask review set has no readable review.json")
    if not isinstance(document, dict) or document.get("schema") != REVIEW_SCHEMA:
        raise _broken("The mask review set has an unknown schema")
    images, groups = document.get("images"), document.get("groups")
    if not isinstance(images, list) or not isinstance(groups, list):
        raise _broken("The mask review set is missing its images or groups")
    names: set = set()
    for image in images:
        _check_image(image, names)
    for group in groups:
        listed = group.get("names") if isinstance(group, dict) else None
        if not (isinstance(listed, list) and isinstance(group.get("sameCamera"), bool)):
            raise _broken("The mask review set has a malformed group")
        if not all(isinstance(file, str) and file.endswith(".jpg") and file[:-4] in names for file in listed):
            raise _broken("The mask review set's groups name an image it does not hold")
    return document


def read_apply(path: pathlib.Path, review: dict) -> tuple:
    """The artist's decisions (`apply.json`), checked against the review: returns (decisionsSha256, decisions by image).

    The digest is checked for its form only. The Node verifies it against the canonical decisions it received (contract
    section 2, step 5); the worker never sees those, only the reduced `images` object, so it carries the digest as given.
    """
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise _invalid("apply.json is missing or unreadable")
    if not isinstance(document, dict) or document.get("schema") != APPLY_SCHEMA or set(document) - {"schema", "decisionsSha256", "images"}:
        raise _invalid("apply.json has an unknown schema or unknown fields")
    digest = document.get("decisionsSha256")
    if not isinstance(digest, str) or SHA256.match(digest) is None:
        raise _invalid("apply.json has no decisionsSha256")
    images = document.get("images")
    if not isinstance(images, dict):
        raise _invalid("apply.json has no images object")
    by_name = {image["name"]: image for image in review["images"]}
    decisions: dict = {}
    for name, entry in images.items():
        if name not in by_name:
            raise _invalid("apply.json names an image the review does not have")
        if not isinstance(entry, dict) or set(entry) - {"exclude", "regions"}:
            raise _invalid(f"apply.json has an entry for {name} with unknown fields")
        exclude = entry.get("exclude", False)
        raw_regions = entry.get("regions", {})
        if not isinstance(exclude, bool) or not isinstance(raw_regions, dict):
            raise _invalid(f"apply.json has an entry for {name} with a malformed exclude or regions value")
        count = len(by_name[name]["regions"])
        regions: dict = {}
        for key, action in raw_regions.items():
            if not (isinstance(key, str) and INDEX.match(key) and int(key) < count) or not (isinstance(action, str) and action in ACTIONS):
                raise _invalid(f"apply.json has a region decision for {name} that the review does not have, or an unknown action")
            regions[int(key)] = action
        decisions[name] = {"exclude": exclude, "regions": regions}
    return digest, decisions


def resolve(review: dict, decisions: dict) -> dict:
    """Per image: whether it is left out, the boxes that stay masked, whether its masking changed, and how many of its
    flagged regions have no decision.

    The final action of a region: an explicit decision wins (`show` lifts a masked region, `mask` masks a flagged one);
    a masked region with no decision stays masked; a flagged region of a kept image needs one. Any that has none is
    refused, so every plan returned has `undecided` 0. The count is still carried, so what is left flagged in the final
    record is counted from the plans and not assumed.
    """
    plans: dict = {}
    for image in review["images"]:
        name = image["name"]
        decision = decisions.get(name, {"exclude": False, "regions": {}})
        excluded = decision["exclude"]
        masked: list = []
        shown = added = undecided = 0
        for region in image["regions"]:
            action = decision["regions"].get(region["index"])
            if region["kind"] == "masked":
                if action == "show":
                    shown += 1
                else:
                    masked.append(region["box"])
            elif action == "mask":
                masked.append(region["box"])
                added += 1
            elif action is None and not excluded:
                undecided += 1
        plans[name] = {
            "excluded": excluded, "masked": masked,
            "shown": 0 if excluded else shown, "added": 0 if excluded else added,
            "changed": not excluded and (shown > 0 or added > 0), "undecided": undecided,
        }
    unresolved = sum(plan["undecided"] for plan in plans.values())
    if unresolved:
        raise WorkerError("mask_review_incomplete", f"{unresolved} flagged region(s) have no decision yet; every one needs a decision",
                          422, {"count": unresolved})
    return plans


def rebuild_masked(original_path: pathlib.Path, source_path: pathlib.Path, target: pathlib.Path, boxes: list, width: int, height: int) -> None:
    """The dataset image with `boxes` filled, rebuilt from its unmasked original; written like stage A's copy (quality, EXIF)."""
    import numpy as np
    from PIL import Image

    from face_mask import fill_regions

    with Image.open(source_path) as opened:
        exif = opened.info.get("exif")
    with Image.open(original_path) as opened:
        original = opened.convert("RGB")
    if original.size != (width, height):
        raise _invalid("a review original does not match the size the review recorded")
    filled = fill_regions(np.asarray(original), [pixel_box(box, width, height) for box in boxes])
    Image.fromarray(filled).save(target, "JPEG", quality=95, **({"exif": exif} if exif else {}))


def summary(decisions_sha256: str, review: dict, plans: dict) -> dict:
    """The `maskReview` record of the prepared dataset: counts only, never coordinates, reasons or notes."""
    return {
        "schema": SUMMARY_SCHEMA, "decisionsSha256": decisions_sha256, "reviewedImages": len(review["images"]),
        "shownRegions": sum(plan["shown"] for plan in plans.values()),
        "addedMasks": sum(plan["added"] for plan in plans.values()),
        "excludedImages": sum(1 for plan in plans.values() if plan["excluded"]),
    }
