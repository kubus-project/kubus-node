"""The mask review: blurred images and region positions retained before a masked dataset is trained.

Stage A is `source_set` with `input.maskReview: "collect"`. Beside the masked dataset it keeps a private review set in
the job's output directory:

    review/thumb/<name>.jpg            every image with all reported regions blurred, long side at most 1024
    review/review.json                 image dimensions, region count and position, and the exact blurred artifact list

No original, face crop or unblurred thumbnail is written to the review set. Stage B copies only the already blurred
dataset images; a compatibility `show` action cannot restore source pixels.

A region is `masked` (a detected face was filled) or `flagged` (a lower-confidence large face-like detection was also
filled and is kept as a separate review marker). Its box is a fraction of the image, rounded outwards to six decimals so a box never shrinks. The boxes come from
the masker's own review output (`face_mask.FaceMasker.find_regions`); nothing is detected a second time.

Stage B is the `reviewed_set` mode. The Node assembles the stage A dataset, the blurred review set and the artist's
`apply.json`. The worker verifies that every listed region is already filled and copies those blurred dataset images.
A compatibility `show` action is resolved as `mask`; Stage B never writes source pixels into a dataset and never runs the detector.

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
import threading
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
THUMB_QUALITY = 80
REVIEW_ARTIFACT_POLICY = "blurred-only/1"
REVIEW_FOLDERS = ("thumb",)
KINDS = ("masked", "flagged")
ACTIONS = ("mask", "show")
# Names, indexes and digests are matched whole: \Z, not $, which also matches before a trailing newline (such a
# name would split in two in the COLMAP image list).
IMAGE_NAME = re.compile(r"^(photo|video)_[0-9]{5}\Z")
SHA256 = re.compile(r"^[0-9a-f]{64}\Z")
INDEX = re.compile(r"^(0|[1-9][0-9]{0,3})\Z")
HOLD_NAME = re.compile(r"^[0-9A-Za-z-]{1,64}\Z")
# The worker-private review set is restricted to the worker user (0700), as are its files (0600).
PRIVATE_DIRECTORY = 0o700
PRIVATE_FILE = 0o600
# A reported region in stage A's dataset copy must be one flat fill within this tolerance.
FILL_MEAN_DEVIATION = 8.0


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
        for directory in (root, *(root / folder for folder in REVIEW_FOLDERS)):
            directory.mkdir(parents=True, exist_ok=True)
            os.chmod(directory, PRIVATE_DIRECTORY)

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
            "artifactPolicy": REVIEW_ARTIFACT_POLICY,
            "groups": [{"names": list(names), "sameCamera": bool(same)} for names, same in groups],
            "images": self.images,
            "artifacts": [{"kind": "thumb", "name": image["name"], "relative": f"thumb/{image['name']}.jpg"} for image in self.images],
        }
        temporary = self.root / "review.json.tmp"
        temporary.write_text(json.dumps(document, sort_keys=True), encoding="utf-8")
        os.chmod(temporary, PRIVATE_FILE)
        os.replace(temporary, self.root / "review.json")


def _resized(image: Any, long_side: int) -> Any:
    from PIL import Image

    factor = min(1.0, long_side / max(image.size))
    if factor >= 1.0:
        return image
    return image.resize((max(1, round(image.size[0] * factor)), max(1, round(image.size[1] * factor))), Image.LANCZOS)


def _save_private(image: Any, target: pathlib.Path, quality: int, **options: Any) -> None:
    """A blurred review JPEG, readable by the worker's user only."""
    image.save(target, "JPEG", quality=quality, **options)
    os.chmod(target, PRIVATE_FILE)


def write_derivatives(root: pathlib.Path, name: str, masked_path: pathlib.Path) -> None:
    """Write the blurred review thumbnail from the already blurred dataset image."""
    from PIL import Image

    target = root / "thumb" / f"{name}.jpg"
    try:
        with Image.open(masked_path) as opened:
            masked = opened.convert("RGB")
        _save_private(_resized(masked, THUMB_LONG_SIDE), target, THUMB_QUALITY)
    except OSError as error:
        try:
            target.unlink(missing_ok=True)
        except OSError as cleanup_error:
            raise WorkerError("mask_review_write_failed", "An incomplete blurred review thumbnail could not be removed", 500) from cleanup_error
        raise WorkerError("mask_review_write_failed", "The blurred review thumbnail could not be written", 500) from error
    except Exception:
        try:
            target.unlink(missing_ok=True)
        except OSError as cleanup_error:
            raise WorkerError("mask_review_write_failed", "An incomplete blurred review thumbnail could not be removed", 500) from cleanup_error
        raise


# ---- the review sets a collect keeps on this host until the Node takes them -------------------------------------

REVIEW_HOLD_SECONDS = 6 * 60 * 60


def review_hold_seconds() -> float:
    """How long a finished collect's review set may wait on this host for the Node (KUBUS_SPATIAL_REVIEW_HOLD_SECONDS).

    The Node takes the blurred set within minutes of the collect finishing. Six hours outlasts a Node that restarted.
    An invalid value takes the default.
    """
    default = float(REVIEW_HOLD_SECONDS)
    try:
        value = float(os.environ.get("KUBUS_SPATIAL_REVIEW_HOLD_SECONDS", default))
    except ValueError:
        return default
    return value if math.isfinite(value) and value > 0 else default


class ReviewHolds:
    """One record per collect (its review set and its state), swept until the Node has taken the set or it is due to go.

    A collect records itself before its first review write (`begin`, state `collecting`), and once it has finished, the
    digest of its review.json (`hold`, state `collected`). The Node takes the set from there.
    A worker that dies in between, or a Node that dies after the hold, can leave the review set on this host; the sweep removes it.

    What the sweep removes: a `collecting` set whose collect is not running in this process (a worker that died left it
    behind, so the first sweep after a restart takes every one), and a `collected` set once its hold has run out. A
    `collected` set the Node already moved, or whose review.json is no longer the recorded one (a later collect into the
    same directory), is only forgotten. Only a directory named review under `containment` is ever removed. A Node that
    comes back after the sweep finds the set gone and collects again: the fail-closed outcome.
    """

    def __init__(self, root: pathlib.Path, containment: pathlib.Path, hold_seconds: float, clock: Callable[[], float] = time.time):
        self.root = pathlib.Path(root)
        self.containment = pathlib.Path(containment).resolve()
        self.hold_seconds = float(hold_seconds)
        self.clock = clock
        # Requests and the sweeper run on different threads; every record and every removal happens under this lock.
        self._lock = threading.Lock()
        self._collecting: set = set()

    def _inside(self, review: pathlib.Path) -> bool:
        return review.name == "review" and self.containment in review.resolve().parents

    def _write(self, job_id: str, record: dict) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        temporary = self.root / f"{job_id}.json.tmp"
        temporary.write_text(json.dumps(record, sort_keys=True), encoding="utf-8")
        os.replace(temporary, self.root / f"{job_id}.json")

    def begin(self, job_id: str, review: pathlib.Path) -> None:
        """Records a collect before it writes its review set. Raises OSError or ValueError when it cannot be recorded."""
        review = pathlib.Path(review)
        if HOLD_NAME.match(job_id) is None:
            raise ValueError("invalid job id")
        if not self._inside(review):
            raise ValueError("a review set outside the shared runtime is never recorded")
        with self._lock:
            self._collecting.add(job_id)
            try:
                self._write(job_id, {"review": str(review), "state": "collecting", "since": self.clock()})
            except (OSError, ValueError):
                self._collecting.discard(job_id)
                raise

    def hold(self, job_id: str, review: pathlib.Path) -> None:
        """Records the review set of a finished collect. Raises OSError or ValueError when it cannot be recorded."""
        if HOLD_NAME.match(job_id) is None:
            raise ValueError("invalid job id")
        review = pathlib.Path(review)
        with self._lock:
            digest = hashlib.sha256((review / "review.json").read_bytes()).hexdigest()
            self._write(job_id, {"review": str(review), "state": "collected", "manifestSha256": digest, "since": self.clock()})
            self._collecting.discard(job_id)

    def discard(self, job_id: str, review: pathlib.Path) -> None:
        """A collect that did not finish: its set is removed now, and so is its record once the set is gone.

        A set that cannot be removed keeps its record, which is no longer collecting, so the next sweep removes it.
        """
        if HOLD_NAME.match(job_id) is None:
            raise ValueError("invalid job id")
        review = pathlib.Path(review)
        with self._lock:
            self._collecting.discard(job_id)
            if not self._inside(review):  # only a review set in the shared runtime is ever removed, as in the sweep
                log.warning("an unfinished collect's set outside the shared runtime is not removed")
                return
            shutil.rmtree(review, ignore_errors=True)
            if review.exists():
                log.warning("could not remove an unfinished mask review set; the next sweep removes it")
                return
            try:
                (self.root / f"{job_id}.json").unlink(missing_ok=True)
            except OSError:
                log.warning("could not forget an unfinished collect's record; the next sweep forgets it")

    def sweep(self) -> int:
        """Removes the sets that are due, and forgets the records that name nothing to remove. Returns how many sets were removed.

        A set that cannot be removed keeps its record, so the next sweep tries again.
        """
        if not self.root.is_dir():
            return 0
        removed = 0
        with self._lock:
            now = self.clock()
            for record_path in sorted(self.root.glob("*.json")):
                removed += self._sweep_record(record_path, now)
        return removed

    def _sweep_record(self, record_path: pathlib.Path, now: float) -> int:
        job_id = record_path.stem
        try:
            record = json.loads(record_path.read_text(encoding="utf-8"))
            review = pathlib.Path(record["review"])
            state, since = record["state"], float(record["since"])
            digest = record["manifestSha256"] if state == "collected" else None
        except (OSError, ValueError, KeyError, TypeError):
            record_path.unlink(missing_ok=True)  # a record that cannot be read names nothing to remove
            return 0
        if not self._inside(review):
            log.warning("forgetting a mask review record that names a path outside the shared runtime")
            record_path.unlink(missing_ok=True)
            return 0
        if state == "collecting":
            if job_id in self._collecting:
                return 0  # still running in this process
            return self._remove(record_path, review)  # not running here: the worker that ran it died
        if state != "collected" or _digest(review / "review.json") != digest:  # moved away, or a different set now
            record_path.unlink(missing_ok=True)
            return 0
        if now - since < self.hold_seconds:
            return 0
        return self._remove(record_path, review)

    def _remove(self, record_path: pathlib.Path, review: pathlib.Path) -> int:
        existed = review.exists()
        shutil.rmtree(review, ignore_errors=True)
        if review.exists():
            log.warning("could not remove a mask review set; it stays recorded for the next sweep")
            return 0
        record_path.unlink(missing_ok=True)
        if existed:
            log.info("removed a mask review set the Node did not take")
        return 1 if existed else 0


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
    if document.get("artifactPolicy") != REVIEW_ARTIFACT_POLICY:
        raise _broken("The mask review set uses a legacy artifact policy")
    names: set = set()
    for image in images:
        _check_image(image, names)
    expected_artifacts = [{"kind": "thumb", "name": image["name"], "relative": f"thumb/{image['name']}.jpg"} for image in images]
    if document.get("artifacts") != expected_artifacts:
        raise _broken("The mask review set does not list exactly its blurred thumbnails")
    for group in groups:
        listed = group.get("names") if isinstance(group, dict) else None
        if not (isinstance(listed, list) and isinstance(group.get("sameCamera"), bool)):
            raise _broken("The mask review set has a malformed group")
        if not all(isinstance(file, str) and file.endswith(".jpg") and file[:-4] in names for file in listed):
            raise _broken("The mask review set's groups name an image it does not hold")
    return document


def validate_review_files(root: pathlib.Path, review: dict) -> None:
    """Refuse legacy unblurred artifacts and any file the blurred-only manifest does not name."""
    expected = {"review.json", *(artifact["relative"] for artifact in review["artifacts"])}
    actual: set = set()
    for path in pathlib.Path(root).rglob("*"):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            raise _broken("The mask review set contains an unknown entry")
        if path.is_dir():
            if relative != "thumb":
                if relative in ("original", "crop", "thumb-original") or relative.startswith(("original/", "crop/", "thumb-original/")):
                    raise _broken("The mask review set contains legacy unblurred files")
                raise _broken("The mask review set contains an unknown entry")
            continue
        if not path.is_file():
            raise _broken("The mask review set contains an unknown entry")
        if relative.startswith(("original/", "crop/", "thumb-original/")):
            raise _broken("The mask review set contains legacy unblurred files")
        actual.add(relative)
    if actual != expected:
        raise _broken("The mask review files do not match its blurred-only manifest")


def read_apply(path: pathlib.Path, review: dict) -> tuple:
    """The artist's decisions (`apply.json`), checked against the review: returns (decisionsSha256, decisions by image).

    The digest is checked for its form only. The Node verifies it against the canonical decisions it received; the worker never sees those, only the reduced `images` object, so it carries the digest as given.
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


def fills_are_flat(source: pathlib.Path, boxes: list, width: int, height: int) -> bool:
    """Whether stage A's dataset copy holds a flat fill inside each box: the masker filled every masked region with one colour.

    A box is measured on the pixels no other box covers, because where two fills overlap the later one shows, and its
    colour is not this box's. Each box is also taken a pixel inside its edge: a box is rounded outwards to whole pixels, so
    its outermost pixel may be an unfilled pixel of the original. A box every pixel of which another box covers is left to
    that box. False means the copy holds something other than the fill there, for instance a face the masker left unmasked:
    a review that moved a box onto it must not rebuild the image around it.
    """
    import numpy as np
    from PIL import Image

    inside: list = []
    for box in boxes:
        x0, y0, x1, y1 = pixel_box(box, width, height)
        if x1 - x0 > 2 and y1 - y0 > 2:
            x0, y0, x1, y1 = x0 + 1, y0 + 1, x1 - 1, y1 - 1
        inside.append((x0, y0, x1, y1))
    cover = np.zeros((height, width), dtype=np.int32)
    for x0, y0, x1, y1 in inside:
        cover[y0:y1, x0:x1] += 1
    with Image.open(source) as opened:
        if opened.size != (width, height):
            return False
        pixels = np.asarray(opened.convert("RGB")).astype(np.int16)
    for x0, y0, x1, y1 in inside:
        owned = pixels[y0:y1, x0:x1][cover[y0:y1, x0:x1] == 1]
        if owned.size == 0:
            continue
        median = np.median(owned, axis=0)
        if float(np.abs(owned - median).mean()) > FILL_MEAN_DEVIATION:
            return False
    return True


def resolve(review: dict, decisions: dict) -> dict:
    """Per image: whether it is left out, the retained blurred boxes, and whether any flag is undecided.

    Every listed region is already blurred in stage A. `show` is accepted for compatibility but resolves to `mask`;
    a flagged region of a kept image still needs a decision. Any that has none is refused, so every returned plan has
    `undecided` 0. Stage B never changes image pixels.

    `shown` is always zero under the current policy. A `show` request never restores source pixels.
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
                masked.append(region["box"])
            elif action in ("mask", "show"):
                masked.append(region["box"])
                added += 1
            elif action is None and not excluded:
                undecided += 1
        plans[name] = {
            "excluded": excluded, "masked": masked,
            "shown": 0 if excluded else shown, "added": 0 if excluded else added,
            "rebuild": False, "changed": False, "undecided": undecided,
        }
    unresolved = sum(plan["undecided"] for plan in plans.values())
    if unresolved:
        raise WorkerError("mask_review_incomplete", f"{unresolved} flagged region(s) have no decision yet; every one needs a decision",
                          422, {"count": unresolved})
    return plans


def summary(decisions_sha256: str, review: dict, plans: dict) -> dict:
    """The `maskReview` record of the prepared dataset: counts only, never coordinates, reasons or notes."""
    return {
        "schema": SUMMARY_SCHEMA, "decisionsSha256": decisions_sha256, "reviewedImages": len(review["images"]),
        "shownRegions": sum(plan["shown"] for plan in plans.values()),
        "addedMasks": sum(plan["added"] for plan in plans.values()),
        "excludedImages": sum(1 for plan in plans.values() if plan["excluded"]),
    }
