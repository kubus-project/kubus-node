"""A browser source set (still photos plus any number of clips) to a masked, posed Nerfstudio dataset.

The managed requester Node runs this stage on its own worker before anything leaves it: photos are decoded with their
EXIF orientation baked in, each clip is reduced to its sharpest distinct frames, faces are masked in every image, and
COLMAP solves the poses. Only the resulting dataset (masked images, `transforms.json`, `sparse_pc.ply`) is sent to a
remote provider, which trains it in the `prepared` input mode.

Layout of the source set:

    photos/<name>.jpg|.jpeg|.png    zero or more photographs
    videos/<name>.mp4|.mov          zero or more clips

The result names every input (`photos/<name>`, `videos/<name>`) with how many of its views were usable and, if none
were, a reason code, so the artist can see what to reshoot.

With a `review_dir` (the managed requester's `maskReview: "collect"`) the same run also keeps the mask review set beside
the dataset (`mask_review.py`): the unmasked originals, thumbnails and crops, and `review.json`. Stage B
(`apply_reviewed_set`) then applies the artist's decisions to this dataset, from those originals.
"""
from __future__ import annotations

import json
import pathlib
import shutil
from typing import Any, Callable

from face_mask import needs_look, summarise
from mask_review import (
    ReviewCollector,
    copy_original,
    fills_are_covered,
    fills_are_flat,
    read_apply,
    read_review,
    region_fractions,
    rebuild_masked,
    resolve,
    write_derivatives,
)
from mask_review import summary as mask_review_summary
from photo_pipeline import (
    MAX_PHOTOS,
    _registered_names,
    default_convert,
    find_photos,
    prepare_photo,
    run_pose_solving,
)
from video_pipeline import VIDEO_EXTENSIONS, Progress, Runner, WorkerError, colmap_version, select_video_frames

MAX_CLIPS = 16
SET_SCHEMA = "kubus.prepared-dataset/1"


def find_clips(capture: pathlib.Path) -> list:
    directory = capture / "videos"
    if not directory.is_dir():
        return []
    root = directory.resolve()
    return sorted(
        path for path in directory.iterdir()
        if not path.is_symlink() and path.is_file() and path.resolve().parent == root
        and path.suffix.lstrip(".").lower() in VIDEO_EXTENSIONS
    )


def _input_feedback(inputs: list, registered: set | None, flagged: set | None = None) -> list:
    out = []
    for item in inputs:
        names = item["names"]
        usable = len(names) if registered is None else sum(1 for name in names if name in registered)
        reason = item.get("reason")
        if not reason and usable == 0:
            reason = "not_registered" if registered is not None else "no_usable_views"
        entry = {"input": item["input"], "kind": item["kind"], "submittedViews": item.get("submittedViews", len(names)),
                 "usableViews": usable, "usable": usable > 0, "reason": reason if usable == 0 else None}
        # How many of the input's images the face masker flagged for a human look (absent when none), so the requester
        # can say which files the artist has to replace.
        looked = sum(1 for name in names if flagged and name in flagged)
        if looked:
            entry["faceReview"] = looked
        out.append(entry)
    return out


def _flagged_names(names: list, reviews: list) -> set:
    """The images whose masking review carries a flag (`weakExcluded` or `largeBelowCertain`), by file name."""
    return {name for name, review in zip(names, reviews) if isinstance(review, dict) and (review.get("weakExcluded") or review.get("largeBelowCertain"))}


def _drop_photo(dataset_image: pathlib.Path, original: pathlib.Path | None) -> None:
    """A photo that does not make the dataset leaves nothing behind: neither its dataset copy nor its unmasked review copy.

    The review copy is written after the dataset copy, so a failure while it is written can leave a partial file that no
    manifest entry names. The Node uploads only named files, so such a file would stay on the Node until the review is gone.
    """
    dataset_image.unlink(missing_ok=True)
    if original is not None:
        original.unlink(missing_ok=True)


def prepare_source_set(
    runner: Runner,
    capture: pathlib.Path,
    work: pathlib.Path,
    progress: Progress,
    masker: Any = None,
    convert: Callable[[pathlib.Path, pathlib.Path], int] = default_convert,
    mask: bool = True,
    review_dir: pathlib.Path | None = None,
) -> dict:
    """Returns the dataset directory, per-input feedback, the pose-solving summary and the pipelines' `masking` record.

    A clip that cannot be read, is too short or too blurry is reported as unusable and the rest of the set goes on;
    only a set with nothing usable left, or one COLMAP cannot pose well enough, fails. A pose-solving failure carries
    the per-input feedback in its details. With `review_dir` the mask review set is written there (see the module docstring).
    """
    photos = find_photos(capture)
    clips = find_clips(capture)
    if not photos and not clips:
        raise WorkerError("no_usable_inputs", "The source set holds no photos and no clips")
    if len(photos) > MAX_PHOTOS or len(clips) > MAX_CLIPS:
        raise WorkerError("photos_unreadable", f"The source set holds {len(photos)} photos and {len(clips)} clips; "
                          f"the limits are {MAX_PHOTOS} and {MAX_CLIPS}", details={"submittedPhotos": len(photos)})
    dataset = work / "dataset"
    images = dataset / "images"
    shutil.rmtree(dataset, ignore_errors=True)
    images.mkdir(parents=True)
    review = None
    if review_dir is not None:
        shutil.rmtree(review_dir, ignore_errors=True)
        review = ReviewCollector(review_dir)
    if mask and masker is None:
        from face_mask import FaceMasker

        masker = FaceMasker()  # raises FaceMaskingError when the pinned weights are missing or altered
    from face_mask import FaceMaskingError, mask_frame_sequence

    inputs: list = []
    groups: list = []
    photo_names: list = []
    photo_regions: list = []
    photo_review: list = []
    photo_positions: list = []
    if photos:
        progress("preparing_photos", {"photos": {"submitted": len(photos)}})
        if mask:
            progress("masking_faces", {"images": len(photos)})
        for position, path in enumerate(photos, start=1):
            name = f"photo_{position - 1:05d}.jpg"
            entry = {"input": f"photos/{path.name}", "kind": "photo", "names": []}
            inputs.append(entry)
            original = review.root / "original" / name if review is not None else None
            try:
                facts = prepare_photo(path, images / name, masker=masker if mask else None, original=original)
            except FaceMaskingError:
                _drop_photo(images / name, original)
                raise
            except WorkerError:
                raise  # a review copy that could not be written: the photo was fine, so it is not counted as unreadable
            except Exception:  # decoder errors come in many types
                _drop_photo(images / name, original)
                entry["reason"] = "unreadable"
                continue
            entry["names"].append(name)
            photo_names.append(name)
            photo_regions.append(facts["maskedRegions"])
            photo_review.append(facts["maskReview"])
            photo_positions.append(position)
            if review is not None:
                # Boxes are fractions of the upright photo as it was decoded (before the downscale).
                regions = region_fractions(facts["maskReview"].get("filled", []), facts["maskReview"].get("flagged", []),
                                           facts["sourceWidth"], facts["sourceHeight"])
                review.add(pathlib.Path(name).stem, input_path=entry["input"], kind="photo",
                           width=facts["width"], height=facts["height"], regions=regions)
                write_derivatives(review.root, pathlib.Path(name).stem, images / name, original, regions)
        if photo_names:
            groups.append((photo_names, False))

    video_names: list = []
    video_regions: list = []
    video_review: list = []
    video_seconds: list = []
    for index, clip in enumerate(clips):
        entry = {"input": f"videos/{clip.name}", "kind": "clip", "names": []}
        inputs.append(entry)
        staging = work / f"clip_{index:02d}"
        shutil.rmtree(staging, ignore_errors=True)
        try:
            seconds: list = []
            try:
                names, _info, _selection = select_video_frames(
                    runner, capture, work, progress, destination=staging, prefix=f"clip{index:02d}",
                    seconds=seconds, masking_requested=mask, video=clip,
                )
            except WorkerError as error:
                if error.code == "raw_frames_not_removed":
                    raise
                entry["reason"] = error.code
                continue
            first = len(video_names)  # the dataset numbers of this clip's frames, in order
            if review is not None:
                # The unmasked frames are kept for the review before masking rewrites them in place.
                for position, name in enumerate(names):
                    copy_original(staging / name, review.root / "original" / f"video_{first + position:05d}.jpg")
            if mask:
                progress("masking_faces", {"images": len(names)})
                regions = mask_frame_sequence(masker, staging, names, review=(clip_review := []))
            else:
                regions, clip_review = None, []
            clip_names = []
            for position, name in enumerate(names):
                target = f"video_{len(video_names):05d}.jpg"
                shutil.move(str(staging / name), str(images / target))
                video_names.append(target)
                clip_names.append(target)
                video_seconds.append(seconds[position] if position < len(seconds) else None)
                if regions is not None:
                    video_regions.append(regions[position])
                    video_review.append(clip_review[position] if position < len(clip_review) else None)
                if review is not None:
                    frame_review = clip_review[position] if position < len(clip_review) else {}
                    width, height = _image_size(images / target)
                    frame_regions = region_fractions(frame_review.get("filled", []), frame_review.get("flagged", []), width, height)
                    review.add(pathlib.Path(target).stem, input_path=entry["input"], kind="frame", width=width, height=height,
                               regions=frame_regions, seconds=video_seconds[-1])
                    write_derivatives(review.root, pathlib.Path(target).stem, images / target, review.root / "original" / target, frame_regions)
            entry["names"] = clip_names
            if clip_names:
                # Each clip is one camera; frames of different clips may come from different phones or zoom levels.
                groups.append((clip_names, True))
        finally:
            # Frames the masker has not finished with are unmasked pixels: they never outlive their clip, however the clip ended.
            shutil.rmtree(staging, ignore_errors=True)

    submitted = len(photo_names) + len(video_names)
    if submitted == 0:
        raise WorkerError("no_usable_inputs", "None of the photos or clips produced a usable view",
                          details={"submittedViews": 0, "inputs": _input_feedback(inputs, None)})
    progress("solving_poses", {"views": submitted})
    try:
        sfm = run_pose_solving(runner, dataset, groups, submitted, convert)
    except WorkerError as error:
        error.details["inputs"] = _input_feedback(inputs, None)
        raise
    sfm["tool"] = "colmap"
    sfm["toolVersion"] = colmap_version(runner)
    registered = set(_registered_names(dataset / "transforms.json"))
    flagged = (_flagged_names(photo_names, photo_review) | _flagged_names(video_names, video_review)) if mask else set()
    feedback = _input_feedback(inputs, registered, flagged)
    masking = {
        "photos": photo_regions if mask and photo_names else None,
        "photosReview": photo_review if mask and photo_names else None,
        "photosPositions": photo_positions if mask and photo_names else None,
        "photosFiles": [f"dataset/images/{name}" for name in photo_names] if mask and photo_names else None,
        "video": video_regions if mask and video_names else None,
        "videoReview": video_review if mask and video_names else None,
        "videoFiles": [f"dataset/images/{name}" for name in video_names] if mask and video_names else None,
        "videoSeconds": video_seconds if mask and video_names else None,
        "version": masker.version if mask and masker else None,
    }
    if review is not None:
        review.write(groups)
    return {"dataset": dataset, "inputs": feedback, "sfm": sfm, "masking": masking}


def write_prepared_record(dataset: pathlib.Path, record: dict) -> None:
    """`prepared.json` travels with the dataset so the provider's manifest says how its images were prepared."""
    (dataset / "prepared.json").write_text(json.dumps({"schema": SET_SCHEMA, **record}, sort_keys=True), encoding="utf-8")


def read_prepared_record(dataset: pathlib.Path) -> dict:
    try:
        record = json.loads((dataset / "prepared.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise WorkerError("prepared_dataset_invalid", "The prepared dataset has no readable prepared.json")
    if not isinstance(record, dict) or record.get("schema") != SET_SCHEMA:
        raise WorkerError("prepared_dataset_invalid", "The prepared dataset record has an unknown schema")
    return record


def _image_size(path: pathlib.Path) -> tuple:
    from PIL import Image

    with Image.open(path) as opened:
        return opened.size


def _recomputed_inputs(previous: list, kept: list, registered: set) -> list:
    """Per-input feedback once the review has left images out and poses were solved again."""
    names_by_input: dict = {}
    for image in kept:
        names_by_input.setdefault(image["input"], []).append(f"{image['name']}.jpg")
    items = []
    for entry in previous:
        names = names_by_input.get(entry["input"], [])
        reason = entry.get("reason")
        if not names and entry.get("submittedViews"):
            reason = "left_out_by_review"  # every view of this input was left out by the artist
        # Stage A's count of the views it submitted stays as it was: leaving a view out does not unsubmit it.
        items.append({"input": entry["input"], "kind": entry["kind"], "names": names, "reason": reason,
                      "submittedViews": entry.get("submittedViews", 0)})
    return _input_feedback(items, registered)


def _flagged_regions_by_image(review: dict) -> dict:
    """How many flagged regions each image of the review set holds, for the images that hold any."""
    held: dict = {}
    for image in review["images"]:
        flagged = sum(1 for region in image["regions"] if region["kind"] == "flagged")
        if flagged:
            held[image["name"]] = flagged
    return held


def _mismatch(part: str) -> WorkerError:
    return WorkerError("prepared_dataset_invalid", f"The collected dataset's {part} record does not match its mask review set", 422)


def _check_flags_against_stage_a(review: dict, previous: dict) -> None:
    """Stage A's record of what needs a look must describe the review set it came with, image for image.

    The final record says nothing is left to look at, and the provider gate believes it. That holds only when every image
    stage A flagged has its flagged regions in the review set, where the artist decided on each one. So for each image the
    record lists, the review holds as many flagged regions as the record's `largeBelowCertain`, and the totals agree. A cut
    list (`itemsTruncated`) is checked on the images it lists and on the totals. A record with `weakExcluded` cannot be
    checked this way (no region holds a weaker detection, and the source-set path never makes one), so it is refused.
    """
    held_by_image = _flagged_regions_by_image(review)
    for part, prefix in (("photos", "photo_"), ("video", "video_")):
        held = {name: count for name, count in held_by_image.items() if name.startswith(prefix)}
        record = previous.get(part)
        if record is None:  # this kind of input was not masked, so the review holds none of its images
            if held:
                raise _mismatch(part)
            continue
        look = record.get("needsLook") if isinstance(record, dict) else None
        if not isinstance(look, dict) or not isinstance(look.get("items"), list):
            raise WorkerError("prepared_dataset_invalid", f"The collected dataset's {part} masking record has no readable needsLook", 422)
        listed: dict = {}
        for item in look["items"]:
            file = item.get("file") if isinstance(item, dict) else None
            if not isinstance(file, str) or item.get("weakExcluded", 0) != 0:
                raise _mismatch(part)
            name = pathlib.PurePosixPath(file).stem
            if name in listed:
                raise _mismatch(part)
            listed[name] = item.get("largeBelowCertain", 0)
        if look.get("weakExcluded", 0) != 0 or look.get("images") != len(held) or look.get("largeBelowCertain") != sum(held.values()):
            raise _mismatch(part)
        if any(held.get(name) != count for name, count in listed.items()):
            raise _mismatch(part)
        if not look.get("itemsTruncated") and set(listed) != set(held):
            raise _mismatch(part)


def _check_regions_against_stage_a(review: dict, previous: dict) -> None:
    """Stage A's record says how many masked regions each image had, and the review must hold the same count for each.

    The flag check above cannot see this. A masked region removed from the review, with a flagged region of the same image
    set to mask, leaves the flags exactly as stage A recorded them; the image is then rebuilt from its original with the
    flagged box alone, and the face is written unmasked. `regionsPerImage` lists the images of a part in dataset order,
    which is the order of their names, so the masked regions are counted per image in that order and any difference is refused.
    """
    for part, prefix in (("photos", "photo_"), ("video", "video_")):
        images = sorted((image for image in review["images"] if image["name"].startswith(prefix)), key=lambda image: image["name"])
        record = previous.get(part)
        if record is None:  # this kind of input was not masked, so the review holds none of its images
            if images:
                raise _mismatch(part)
            continue
        expected = record.get("regionsPerImage") if isinstance(record, dict) else None
        if not isinstance(expected, list) or len(expected) != len(images):
            raise _mismatch(part)
        for image, count in zip(images, expected):
            if sum(1 for region in image["regions"] if region["kind"] == "masked") != count:
                raise _mismatch(part)


def _final_masking(previous: dict, kept: list, plans: dict) -> dict:
    """The `faceMasking` record of the final images: the region counts as they now are, and what is still flagged.

    What is still flagged is counted from the plans, with the same function stage A used for its record. `resolve`
    refuses a flagged region of a kept image that has no decision, so that count is zero here, and it is counted, not assumed.
    """
    out: dict = {}
    for part, prefix in (("photos", "photo_"), ("video", "video_")):
        if not isinstance(previous.get(part), dict):
            continue
        images = [image for image in kept if image["name"].startswith(prefix)]
        counts = [len(plans[image["name"]]["masked"]) for image in images]
        still = [{"largeBelowCertain": plans[image["name"]]["undecided"]} for image in images]
        out[part] = {**previous[part], **summarise(counts, photo_images=len(counts) if part == "photos" else 0),
                     "needsLook": needs_look(still)}
    return out


def _check_fills(source: pathlib.Path, image: dict) -> None:
    """A rebuilt image's masked boxes must lie on the fills stage A wrote, in stage A's copy of the image.

    A masked box the artist shows is rebuilt from the unmasked original, so it reveals whatever lies under it. A box the
    review moved, or edited, onto a region stage A never filled would unmask that region, so each box must lie on a flat
    fill in the copy. The other direction, a fill that no box names, is `_check_covered`.
    """
    if not source.is_file():
        raise WorkerError("prepared_dataset_invalid", "The collected dataset is missing an image the review lists", 422)
    masked = [region["box"] for region in image["regions"] if region["kind"] == "masked"]
    if masked and not fills_are_flat(source, masked, image["width"], image["height"]):
        raise WorkerError("prepared_dataset_invalid", f"The collected dataset's image {image['name']} does not hold the mask fills its review names", 422)


def _check_covered(source: pathlib.Path, original: pathlib.Path, image: dict) -> None:
    """Every fill stage A put in the copy must be named by a masked box of the review, or the rebuild unmasks it.

    `_check_fills` cannot see this. A masked box moved off a face onto a flat wall lies on a fill, so it passes, but the
    face then has no box, and the rebuild from the original writes it unmasked. The copy is compared with the review's
    original here, pixel by pixel (`mask_review.fills_are_covered`), before anything is written.
    """
    if not original.is_file():
        raise WorkerError("mask_review_invalid", "The review set has no unmasked original for an image that changed", 422)
    masked = [region["box"] for region in image["regions"] if region["kind"] == "masked"]
    if not fills_are_covered(original, source, masked, image["width"], image["height"]):
        raise WorkerError("prepared_dataset_invalid", f"The collected dataset's image {image['name']} has a fill its mask review does not name", 422)


def _refuse_shared_directory(capture: pathlib.Path, work: pathlib.Path) -> None:
    """Stage B's output replaces `work/dataset`, so that directory must not be, or hold, what stage B reads from.

    A Node that passed one directory as both capture and output would have stage A's dataset removed before the rebuild
    reads it. The run fails closed either way, so this only refuses the misuse earlier, before anything is removed. It is a
    worker-side fault, not an artist's error, hence 500.
    """
    target = (work / "dataset").resolve()
    for source in (capture, capture / "dataset", capture / "review"):
        resolved = source.resolve()
        if resolved == target or target in resolved.parents:
            raise WorkerError("prepared_dataset_invalid", "The output's dataset directory must not hold the capture it is built from", 500)


def apply_reviewed_set(runner: Runner, capture: pathlib.Path, work: pathlib.Path, progress: Progress, convert: Callable[[pathlib.Path, pathlib.Path], int] = default_convert) -> dict:
    """Stage B (`reviewed_set`): the artist's decisions applied to stage A's dataset, from the review set's originals.

    Only images whose masking changed are rebuilt (from their unmasked originals, every box still masked filled with the
    same flat fill as stage A). Unchanged images are copied byte-identical. When nothing changed and nothing was left out,
    the poses are copied and COLMAP does not run; otherwise they are solved again on the final images. This never runs the
    detector. It writes an unmasked pixel to `work/dataset` only inside a region the artist chose to show; every other pixel
    of every region is filled. Returns the parts of the prepared record; the caller adds the worker version and writes
    `prepared.json`.
    """
    _refuse_shared_directory(capture, work)
    review_dir = capture / "review"
    review = read_review(review_dir)
    digest, decisions = read_apply(capture / "apply.json", review)
    stage_a = read_prepared_record(capture / "dataset")
    previous = stage_a.get("faceMasking")
    if not isinstance(previous, dict) or not isinstance(stage_a.get("sfm"), dict) or not isinstance(stage_a.get("inputs"), list):
        raise WorkerError("prepared_dataset_invalid", "The collected dataset has no masking record to review against")
    _check_flags_against_stage_a(review, previous)
    _check_regions_against_stage_a(review, previous)
    plans = resolve(review, decisions)
    kept = [image for image in review["images"] if not plans[image["name"]]["excluded"]]
    if not kept:
        raise WorkerError("mask_review_invalid", "Every image was left out; at least one must stay", 422)
    source_images = capture / "dataset" / "images"
    # Every image that will be rebuilt is checked before anything is written, so a refusal leaves no output behind.
    for image in kept:
        name = image["name"]
        if plans[name]["changed"]:
            _check_fills(source_images / f"{name}.jpg", image)
            _check_covered(source_images / f"{name}.jpg", review_dir / "original" / f"{name}.jpg", image)
    dataset = work / "dataset"
    images = dataset / "images"
    shutil.rmtree(dataset, ignore_errors=True)
    images.mkdir(parents=True)
    changed = sum(1 for image in kept if plans[image["name"]]["changed"])
    left_out = sum(1 for image in review["images"] if plans[image["name"]]["excluded"])
    progress("applying_mask_review", {"images": len(kept), "changed": changed, "leftOut": left_out})
    for image in kept:
        name = image["name"]
        source, target = source_images / f"{name}.jpg", images / f"{name}.jpg"
        if not source.is_file():
            raise WorkerError("prepared_dataset_invalid", "The collected dataset is missing an image the review lists", 422)
        if not plans[name]["changed"]:
            shutil.copyfile(source, target)
            continue
        rebuild_masked(review_dir / "original" / f"{name}.jpg", source, target, plans[name]["masked"], image["width"], image["height"])
    if changed or left_out:
        kept_files = {f"{image['name']}.jpg" for image in kept}
        groups = []
        for group in review["groups"]:
            names = [file for file in group["names"] if file in kept_files]
            if names:
                groups.append((names, group["sameCamera"]))
        sfm = run_pose_solving(runner, dataset, groups, len(kept), convert)
        sfm["tool"] = "colmap"
        sfm["toolVersion"] = colmap_version(runner)
        shutil.rmtree(dataset / "colmap", ignore_errors=True)
    else:
        for file in ("transforms.json", "sparse_pc.ply"):
            if (capture / "dataset" / file).is_file():
                shutil.copyfile(capture / "dataset" / file, dataset / file)
        if not (dataset / "transforms.json").is_file():
            raise WorkerError("prepared_dataset_invalid", "The collected dataset has no transforms.json to reuse", 422)
        sfm = stage_a["sfm"]
    # One shape of feedback whichever way the poses came: the final images, and no look left to ask for (stage A's
    # faceReview counts describe the collected set, which the review has now decided).
    inputs = _recomputed_inputs(stage_a["inputs"], kept, set(_registered_names(dataset / "transforms.json")))
    return {
        "dataset": dataset, "sfm": sfm, "inputs": inputs,
        "faceMasking": _final_masking(previous, kept, plans),
        "maskReview": mask_review_summary(digest, review, plans),
    }
