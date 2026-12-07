import glob
import asyncio
import json
import logging
import os
import pathlib
import shutil
import threading
import time
import uuid
from typing import Any

import torch
from fastapi import FastAPI, HTTPException, Header
from pydantic import BaseModel

from gpu_tier import classify_vram_tier
from job_control import JobControl, JobCancelled
from mask_review import ReviewHolds, review_hold_seconds
from face_gate import PROVIDER_FACE_REVIEW_CODE, flagged_images
from face_mask import FaceMaskingError, REPORT_NAME, mask_directory, masking_provenance, missing_review_files
from photo_pipeline import prepare_photo_dataset
from scene_frame import analyse_dataset
from source_set import apply_reviewed_set, prepare_source_set, read_prepared_record, write_prepared_record
from splat_variants import OUTPUT_PROTOCOL, OUTPUT_VARIANTS, convert_export
from video_pipeline import WorkerError, prepare_video_dataset
from worker_token import NonceCache, TokenError, mask_flags, request_mode, review_request, verify_token
from worker_version import WORKER_VERSION

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
WORKER_AUTH_KEY_PATH = os.environ.get("WORKER_AUTH_KEY_PATH", "/var/lib/kubus-node/worker-auth.key")


WORKER_INSTANCE_ID = str(uuid.uuid4())
SHARED_ROOT = pathlib.Path("/var/lib/kubus-node").resolve()
control = JobControl("/var/lib/kubus-node/private/worker-control", tree_root=SHARED_ROOT)


def recover_after_restart(job_control: JobControl) -> bool:
    """Before this process serves anything: clean up after an earlier worker process that died mid-job.

    First end a training process group it left running, then (only once nothing can still write) give the Node back the
    job trees it died in: root-owned files the unprivileged Node cannot delete. Returns whether every job was settled."""
    job_control.reap_orphans()
    job_control.finish_pending_hand_backs()
    return not job_control.unreaped


# Reported in /health: true when this worker ended every training group its predecessors left (worker 13 onward, and
# none stayed alive) and handed back every tree it could read a record for. The Node infers "the replaced worker's
# processes are gone" only from a worker that says so.
REAPS_ORPHANS = recover_after_restart(control)
# Every token nonce this worker accepted, until the token expires: a captured header is good once.
TOKEN_NONCES = NonceCache()
log = logging.getLogger("kubus.worker.server")
# The blurred review sets a finished collect keeps on this host until the Node takes them (mask_review.ReviewHolds).
REVIEW_HOLDS = ReviewHolds(control.root / "review-holds", containment=SHARED_ROOT, hold_seconds=review_hold_seconds())
REVIEW_SWEEP_SECONDS = 600


def sweep_review_holds_forever(holds: ReviewHolds, interval: float) -> None:
    """Sweeps the held review sets now and then every `interval` seconds, for as long as this process lives."""
    while True:
        try:
            holds.sweep()
        except Exception:  # a failed sweep is retried at the next tick; it must not end the sweeping
            log.exception("the mask review sweep failed")
        time.sleep(interval)


# A daemon thread: it ends with the worker. The first sweep runs at once, so sets a predecessor left behind go too.
threading.Thread(target=sweep_review_holds_forever, args=(REVIEW_HOLDS, REVIEW_SWEEP_SECONDS), name="review-hold-sweep", daemon=True).start()


class JobRequest(BaseModel):
    jobId: str
    type: str
    workerInstanceId: str


class ProcessRequest(JobRequest):
    jobId: str
    type: str
    captureDirectory: str
    outputDirectory: str
    input: dict[str, Any] = {}


def gpu_info() -> dict[str, Any]:
    available = bool(torch.cuda.is_available())
    properties = torch.cuda.get_device_properties(0) if available else None
    free_memory = torch.cuda.mem_get_info(0)[0] if available else None
    return {
        "available": available,
        "name": torch.cuda.get_device_name(0) if available else None,
        "vendor": "NVIDIA" if available else None,
        "model": torch.cuda.get_device_name(0) if available else None,
        "cuda": torch.version.cuda,
        "totalVramBytes": int(properties.total_memory) if properties else None,
        "usableVramBytes": int(free_memory) if free_memory else None,
        "tier": classify_vram_tier(properties.total_memory) if properties else None,
    }


@app.get("/health")
def health() -> dict[str, Any]:
    gpu = gpu_info()
    if not gpu["available"]:
        return {
            "status": "unsupported",
            "gpu": gpu,
            "capabilities": [],
            "version": WORKER_VERSION,
            "cleanupProtocol": 1,
            "workerInstanceId": WORKER_INSTANCE_ID,
            "reapsOrphans": REAPS_ORPHANS,
            "detail": "A CUDA-capable NVIDIA GPU is required for local reconstruction",
        }
    return {
        "status": "ready",
        "gpu": gpu,
        "capabilities": ["spatial.reconstruct", "spatial.gaussianSplat"],
        # Input modes `spatial.reconstruct` accepts: posed frames, one video, still photos, or photos plus one video.
        # `source_set` (photos and any number of clips) prepares a masked, posed dataset and stops before training;
        # `reviewed_set` applies the artist's mask review decisions to such a dataset and stops before training too;
        # `prepared` trains such a dataset, as a remote provider does for the managed requester.
        "inputModes": ["frames", "video", "photos", "mixed", "source_set", "reviewed_set", "prepared"],
        # The mask review (`input.maskReview: "collect"` on `source_set`, then `reviewed_set`; see mask_review.py).
        "maskReview": 1,
        # Face masking of photos and video frames before reconstruction (`input.maskFaces`); see face_mask.py.
        "faceMasking": True,
        # node jobs refuse workers that do not enforce this policy before training.
        "faceMaskingPolicy": "blur-all/1",
        # The images face masking flags carry `file` (and a frame's `seconds`) in `needsLook.items`, so the Node can keep
        # a masked copy for the operator to look at before the job's working directory is removed.
        "faceReviewImages": True,
        # A prepared (managed) job yields a full render derivative (`spatial_mobile`) and, when that is over the byte
        # budget, a lightweight preview (`spatial_preview`); never the raw training PLY. See splat_variants.py.
        "outputVariants": OUTPUT_VARIANTS,
        "outputProtocol": OUTPUT_PROTOCOL,
        "version": WORKER_VERSION,
        "cleanupProtocol": 1,
        # Tokens are single use and bound to the endpoint, the directories, the input mode and the masking request.
        "tokenProtocol": 2,
        "workerInstanceId": WORKER_INSTANCE_ID,
        "reapsOrphans": REAPS_ORPHANS,
    }


def ensure_child(root: pathlib.Path, candidate: str) -> pathlib.Path:
    resolved = pathlib.Path(candidate).resolve()
    if resolved != root and root not in resolved.parents:
        raise HTTPException(status_code=400, detail="path_outside_shared_runtime")
    return resolved


def authorize_worker(token: str | None, request: JobRequest, purpose: str) -> None:
    """Accepts a token only for this job, endpoint and (for `process`) these directories, mode and masking; once."""
    try:
        secret = pathlib.Path(WORKER_AUTH_KEY_PATH).read_bytes()
        bound: dict[str, Any] = {}
        if purpose == "process":
            bound = {
                "capture_directory": request.captureDirectory, "output_directory": request.outputDirectory,
                "mode": request_mode(request.input), "mask": mask_flags(request.input), "review": review_request(request.input),
            }
        verify_token(token, secret, job_id=request.jobId, type_=request.type, purpose=purpose, seen=TOKEN_NONCES, **bound)
    except TokenError as error:
        raise HTTPException(status_code=401, detail="worker_authorization_required" if error.reason == "missing" else "worker_authorization_invalid")
    except OSError:
        raise HTTPException(status_code=401, detail="worker_authorization_invalid")


@app.post("/v1/process")
def process(request: ProcessRequest, x_kubus_worker_authorization: str | None = Header(default=None)) -> dict[str, Any]:
    authorize_worker(x_kubus_worker_authorization, request, "process")
    if request.workerInstanceId != WORKER_INSTANCE_ID:
        raise HTTPException(status_code=409, detail="worker_instance_changed")
    try:
        with control.job(request.jobId):
            return process_owned(request)
    except JobCancelled:
        raise HTTPException(status_code=409, detail="job_cancelled")
    except FaceMaskingError as error:
        # Masking could not run: nothing may continue with unmasked pixels.
        raise HTTPException(status_code=500, detail={"code": "face_masking_failed", "message": str(error)})
    except WorkerError as error:
        # `detail` is an object with a stable `code`; the Node reads it.
        raise HTTPException(status_code=error.status, detail=error.detail())
    except ValueError:
        raise HTTPException(status_code=409, detail="job_identity_invalid_or_active")


@app.post("/v1/jobs/cancel")
async def cancel(request: JobRequest, x_kubus_worker_authorization: str | None = Header(default=None)):
    authorize_worker(x_kubus_worker_authorization, request, "cancel")
    if request.workerInstanceId != WORKER_INSTANCE_ID:
        raise HTTPException(status_code=409, detail="worker_instance_changed")
    try:
        return {**(await asyncio.to_thread(control.cancel, request.jobId)), "workerInstanceId": WORKER_INSTANCE_ID}
    except ValueError:
        raise HTTPException(status_code=400, detail="job_identity_invalid")
    except TimeoutError:
        raise HTTPException(status_code=503, detail="worker_not_quiescent")


def write_progress(output: pathlib.Path, stage: str, detail: dict | None = None) -> None:
    """Publish the current stage where the Node can read it while the request is in flight."""
    output.mkdir(parents=True, exist_ok=True)
    target = output / "worker-progress.json"
    temporary = output / "worker-progress.json.tmp"
    temporary.write_text(json.dumps({
        "stage": stage, "detail": detail or {}, "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }), encoding="utf-8")
    os.replace(temporary, target)


def ply_vertex_count(path: pathlib.Path) -> int | None:
    try:
        with path.open("rb") as handle:
            for _ in range(200):
                line = handle.readline()
                if line.startswith(b"element vertex "):
                    return int(line.split()[2])
                if line.startswith(b"end_header"):
                    break
    except (OSError, ValueError, IndexError):
        return None
    return None


def wants_floater_crop(request: ProcessRequest) -> bool:
    """Per-job `floaterCrop` wins; otherwise the worker's `KUBUS_SPATIAL_FLOATER_CROP` default (off)."""
    requested = request.input.get("floaterCrop")
    if isinstance(requested, bool):
        return requested
    return os.environ.get("KUBUS_SPATIAL_FLOATER_CROP", "0") == "1"


def process_owned(request: ProcessRequest):
    try:
        output = str(ensure_child(SHARED_ROOT, request.outputDirectory))
    except HTTPException:
        # Outside the shared runtime: run_reconstruction rejects it; nothing is recorded or handed back for it.
        return run_reconstruction(request)
    # Recorded first, so a replacement worker can finish the hand-back if this process is killed mid-job.
    control.pend_hand_back(request.jobId, output)
    try:
        return run_reconstruction(request)
    finally:
        # Success, failure or cancellation: the Node must be able to delete what this root process wrote.
        control.settle_hand_back(request.jobId, output)


def require_review_files(output: pathlib.Path, masked: dict | None) -> None:
    """Fails before training when a flagged image's masked copy is not where the Node will look for it."""
    missing = missing_review_files(output, masked)
    if missing:
        raise WorkerError(
            "face_review_images_unavailable",
            f"{len(missing)} flagged image(s) have no masked copy the Node can keep for review; the run stops before training",
            500,
            {"count": len(missing)},
        )


def require_no_face_review(record: dict) -> None:
    """A provider never trains on images the requester's face masker flagged for a human look (or on unchecked ones)."""
    flagged = flagged_images(record)
    if flagged is None:
        raise WorkerError(PROVIDER_FACE_REVIEW_CODE, "The prepared dataset does not show that its faces were masked and checked; the run stops before training", 422)
    if flagged:
        raise WorkerError(PROVIDER_FACE_REVIEW_CODE, f"{flagged} image(s) of the prepared dataset were flagged for a face review; the run stops before training", 422, {"count": flagged})


def mask_staged_frame_dataset(dataset: pathlib.Path, output: pathlib.Path) -> dict[str, Any]:
    """Turn the node's private `.face-source` stage into blurred `images/` before nerfstudio can read it."""
    transforms_path = dataset / "transforms.json"
    source = dataset / ".face-source"
    blurred = dataset / ".face-blurred"
    try:
        transforms = json.loads(transforms_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise WorkerError("face_masking_failed", "The staged frame dataset has no readable transforms.json", 422) from error
    frames = transforms.get("frames") if isinstance(transforms, dict) else None
    if not isinstance(frames, list) or not frames or not source.is_dir():
        raise WorkerError("face_masking_failed", "The staged frame dataset is missing its source images", 422)
    source_names: list[str] = []
    for frame in frames:
        relative = frame.get("file_path") if isinstance(frame, dict) else None
        parsed = pathlib.PurePosixPath(relative) if isinstance(relative, str) else None
        if parsed is None or parsed.is_absolute() or len(parsed.parts) != 2 or parsed.parts[0] != ".face-source" or parsed.name in ("", ".", ".."):
            raise WorkerError("face_masking_failed", "A staged frame image path is invalid", 422)
        source_names.append(parsed.name)
    if len(set(source_names)) != len(source_names) or set(source_names) != {
        entry.name for entry in source.iterdir() if entry.is_file() and not entry.is_symlink()
    }:
        raise WorkerError("face_masking_failed", "The staged frame images do not match transforms.json", 422)
    shutil.rmtree(blurred, ignore_errors=True)
    try:
        report = mask_directory(source, blurred)
        if not isinstance(report, dict) or report.get("schema") != "kubus.face-masking/1" or len(report.get("images", [])) != len(frames):
            raise FaceMaskingError("the face masker did not report every staged frame")
        by_stem = {entry.stem: entry.name for entry in blurred.iterdir() if entry.is_file() and entry.name != REPORT_NAME}
        output_names = [by_stem.get(pathlib.Path(name).stem) for name in source_names]
        if any(name is None for name in output_names) or len(set(output_names)) != len(output_names):
            raise FaceMaskingError("the blurred frame set does not match the staged images")
        for frame, name in zip(frames, output_names):
            frame["file_path"] = f"images/{name}"
        report_path = blurred / REPORT_NAME
        if not report_path.is_file():
            raise FaceMaskingError("the face masker did not write its report")
        output.mkdir(parents=True, exist_ok=True)
        shutil.move(str(report_path), str(output / "face-masking-frames.json"))
        images = dataset / "images"
        if images.exists():
            raise FaceMaskingError("a publishable images directory already exists before blur")
        os.replace(blurred, images)
        temp_transforms = transforms_path.with_suffix(".json.partial")
        temp_transforms.write_text(json.dumps(transforms, indent=2) + "\n", encoding="utf-8")
        os.replace(temp_transforms, transforms_path)
        shutil.rmtree(source)
        counts = [int(item["regions"]) for item in report["images"]]
        review_by_name = {
            item["image"]: {key: item[key] for key in ("weakExcluded", "largeBelowCertain") if item.get(key)}
            for item in (report.get("review", {}).get("needsLook", []) if isinstance(report.get("review"), dict) else [])
            if isinstance(item, dict) and isinstance(item.get("image"), str)
        }
        summary = masking_provenance({
            "version": report.get("detector"), "photos": counts,
            "photosReview": [review_by_name.get(name, {}) for name in source_names],
            "photosPositions": list(range(1, len(source_names) + 1)),
            "photosFiles": [f"dataset/images/{name}" for name in output_names],
        })
        if summary is None:
            raise FaceMaskingError("the face masker returned no provenance")
        return {"images": len(frames), "faceMasking": summary}
    except BaseException:
        shutil.rmtree(blurred, ignore_errors=True)
        raise


def prepare_only(runner, capture: pathlib.Path, output: pathlib.Path, progress, mask: bool, review_dir: pathlib.Path | None = None) -> dict[str, Any]:
    """The managed requester's stage: a masked, posed dataset and per-input feedback, without training.

    With `review_dir` (`maskReview: "collect"`) the blurred review set goes there, beside the dataset and never into it.
    It is kept only by a run that finishes, where the Node then takes it. run_reconstruction records the collect before
    this runs (`begin_review_hold`), so a worker that dies here leaves a record the sweep (mask_review.ReviewHolds) acts on.
    A run that fails, or is cancelled, removes the temporary review set because the Node did not take it."""
    finished = False
    try:
        prepared = prepare_source_set(runner, capture, output, progress, mask=mask, review_dir=review_dir)
        masked = masking_provenance(prepared["masking"])
        require_review_files(output, masked)
        dataset = prepared["dataset"]
        # COLMAP's database and binary model are not needed to train and would only enlarge what leaves this Node.
        shutil.rmtree(dataset / "colmap", ignore_errors=True)
        record = {"workerVersion": WORKER_VERSION, "sfm": prepared["sfm"], "inputs": prepared["inputs"], "faceMasking": masked}
        write_prepared_record(dataset, record)
        progress("prepared", {"views": prepared["sfm"].get("registeredViews")})
        finished = True
        return {"prepared": {"path": str(dataset.relative_to(output)), **record}}
    finally:
        if review_dir is not None and not finished:
            shutil.rmtree(review_dir, ignore_errors=True)


def begin_review_hold(job_id: str, review_dir: pathlib.Path) -> None:
    """Records a collect before its first review write, so a worker that dies mid-collect leaves a record for the sweep.

    A collect that cannot be recorded writes no review artifacts: the run stops here.
    """
    try:
        REVIEW_HOLDS.begin(job_id, review_dir)
    except (OSError, ValueError) as error:
        shutil.rmtree(review_dir, ignore_errors=True)
        raise WorkerError("review_hold_failed", "The mask review set could not be recorded for the Node; the run stops", 500) from error


def hold_review_set(job_id: str, review_dir: pathlib.Path) -> None:
    """Records a finished collect's review set, so the sweep removes it if the Node never takes it.

    A set that cannot be recorded goes now, with its record, so an untracked review set does not stay on the host.
    """
    try:
        REVIEW_HOLDS.hold(job_id, review_dir)
    except (OSError, ValueError) as error:
        REVIEW_HOLDS.discard(job_id, review_dir)
        raise WorkerError("review_hold_failed", "The mask review set could not be recorded for the Node; the run stops", 500) from error


def run_reconstruction(request: ProcessRequest):
    if not torch.cuda.is_available():
        raise HTTPException(status_code=503, detail="gpu_unsupported")
    capture = ensure_child(SHARED_ROOT, request.captureDirectory)
    output = ensure_child(SHARED_ROOT, request.outputDirectory)
    if request.type != "spatial.reconstruct":
        raise HTTPException(status_code=422, detail="job_type_not_supported_by_worker")
    mode = request.input.get("mode") or "frames"
    if mode not in ("frames", "video", "photos", "mixed", "source_set", "reviewed_set", "prepared"):
        raise HTTPException(status_code=422, detail="input_mode_not_supported_by_worker")
    review_value = request.input.get("maskReview")
    if review_value is not None and (mode != "source_set" or review_value != "collect"):
        raise WorkerError("mask_review_invalid", "maskReview is 'collect' and only applies to the source_set mode", 422)
    output.mkdir(parents=True, exist_ok=True)
    provenance: dict[str, Any] = {}
    timings: dict[str, float] = {}
    started = time.monotonic()
    runner = lambda command, timeout: control.run(request.jobId, command, timeout=timeout)
    progress = lambda stage, detail: write_progress(output, stage, detail)
    mask = request.input.get("maskFaces")
    mask_photos = isinstance(mask, dict) and mask.get("photos") is True
    mask_video = isinstance(mask, dict) and mask.get("video") is True
    required_masks = {
        "frames": mask_photos,
        "photos": mask_photos,
        "video": mask_video,
        "mixed": mask_photos and mask_video,
        # A source set may contain photos, clips, or both. Its single blur flag
        # applies to every source item, so at least one declared medium is required.
        "source_set": mask_photos or mask_video,
    }
    if mode in required_masks and not required_masks[mode]:
        raise WorkerError("face_masking_required", "This input mode requires the blur-all face-masking policy", 422)
    if mode == "source_set":
        collecting = review_value == "collect"
        if collecting and not (mask_photos or mask_video):
            raise WorkerError("mask_review_invalid", "A mask review needs face masking of the photos or the video", 422)
        review_dir = output / "review" if collecting else None
        if review_dir is not None:
            begin_review_hold(request.jobId, review_dir)  # recorded before the first review artifact is written
        try:
            result = prepare_only(runner, capture, output, progress, mask=mask_photos or mask_video, review_dir=review_dir)
        except BaseException:
            if review_dir is not None:
                REVIEW_HOLDS.discard(request.jobId, review_dir)
            raise
        if review_dir is not None:
            hold_review_set(request.jobId, review_dir)
        return result
    if mode == "reviewed_set":
        applied = apply_reviewed_set(runner, capture, output, progress)
        record = {"workerVersion": WORKER_VERSION, "sfm": applied["sfm"], "inputs": applied["inputs"],
                  "faceMasking": applied["faceMasking"], "maskReview": applied["maskReview"]}
        # Same checks and record as the other prepared stage; the dataset carries no flags, so nothing is left to keep.
        require_review_files(output, applied["faceMasking"])
        write_prepared_record(applied["dataset"], record)
        progress("prepared", {"views": applied["sfm"].get("registeredViews")})
        return {"prepared": {"path": str(applied["dataset"].relative_to(output)), **record}}
    if mode == "video":
        prepared = prepare_video_dataset(runner, capture, output, progress, mask_video=mask_video)
        dataset = prepared["dataset"]
        provenance = {"kind": "video", "video": prepared["video"], "frames": prepared["frames"], "sfm": prepared["sfm"]}
        masked = masking_provenance(prepared["masking"])
        if masked:
            provenance["faceMasking"] = masked
        require_review_files(output, masked)
    elif mode in ("photos", "mixed"):
        prepared = prepare_photo_dataset(runner, capture, output, progress, include_video=(mode == "mixed"), mask_photos=mask_photos, mask_video=mask_video)
        dataset = prepared["dataset"]
        provenance = {"kind": mode, "photos": prepared["photos"], "sfm": prepared["sfm"]}
        masked = masking_provenance(prepared["masking"])
        if masked:
            provenance["faceMasking"] = masked
        require_review_files(output, masked)
        if prepared["video"]:
            provenance["video"] = prepared["video"]
            provenance["frames"] = prepared["frames"]
    elif mode == "prepared":
        dataset = capture / "dataset"
        if not (dataset / "transforms.json").is_file():
            raise HTTPException(status_code=422, detail="capture_requires_nerfstudio_transforms_json")
        record = read_prepared_record(dataset)
        require_no_face_review(record)
        # The requester masked and posed these images on its own worker; say so, with its counts, never its images.
        provenance = {"kind": "prepared", "preparedBy": {
            "workerVersion": record.get("workerVersion"), "sfm": record.get("sfm"), "faceMasking": record.get("faceMasking"),
        }}
    elif mode == "frames":
        dataset = capture
        masked = mask_staged_frame_dataset(dataset, output)
        provenance = {"kind": "frames", "photos": {"usable": masked["images"]}, "faceMasking": masked["faceMasking"]}
        require_review_files(output, masked["faceMasking"])
    else:
        dataset = capture
        if not (dataset / "transforms.json").is_file():
            raise HTTPException(status_code=422, detail="capture_requires_nerfstudio_transforms_json")
    timings["intake"] = round(time.monotonic() - started, 1)
    iterations = str(max(1000, min(int(os.environ.get("KUBUS_SPATIAL_MAX_ITERATIONS", "15000")), 30000)))
    write_progress(output, "training", {"iterations": int(iterations)})
    command = [
        "ns-train", "splatfacto", "--data", str(dataset), "--output-dir", str(output / "training"),
        "--max-num-iterations", iterations, "--viewer.quit-on-train-completion", "True",
    ]
    trained_at = time.monotonic()
    completed = control.run(request.jobId, command, timeout=24 * 60 * 60)
    timings["training"] = round(time.monotonic() - trained_at, 1)
    if completed.returncode != 0:
        raise HTTPException(status_code=500, detail=(completed.stderr or completed.stdout)[-2000:])
    configs = sorted(glob.glob(str(output / "training" / "**" / "config.yml"), recursive=True))
    if not configs:
        raise HTTPException(status_code=500, detail="training_config_not_found")
    # Orientation and the crop box come from the COLMAP solution, mapped into the frame the splat is written in.
    analysis: dict[str, Any] | None = None
    if mode != "frames":
        try:
            analysis = analyse_dataset(dataset / "transforms.json", dataset / "sparse_pc.ply", pathlib.Path(configs[-1]).parent / "dataparser_transforms.json")
        except Exception as error:  # orientation is a convenience; it must never fail a finished training run
            provenance["orientation"] = {"method": "unavailable", "error": type(error).__name__}
    write_progress(output, "exporting", {})
    export_dir = output / "export"
    export_dir.mkdir(exist_ok=True)
    exported_at = time.monotonic()
    export = control.run(request.jobId,
        ["ns-export", "gaussian-splat", "--load-config", configs[-1], "--output-dir", str(export_dir)],
        timeout=2 * 60 * 60,
    )
    if export.returncode != 0:
        raise HTTPException(status_code=500, detail=(export.stderr or export.stdout)[-2000:])
    candidates = sorted(export_dir.glob("*.ply"))
    if not candidates:
        raise HTTPException(status_code=500, detail="gaussian_export_not_found")
    chosen = candidates[-1]
    crop: dict[str, Any] | None = None
    if wants_floater_crop(request):
        crop = {"applied": False}
        if analysis and analysis.get("box"):
            box = analysis["box"]
            centre = [(lo + hi) / 2.0 for lo, hi in zip(box["min"], box["max"])]
            size = [hi - lo for lo, hi in zip(box["min"], box["max"])]
            cropped = control.run(request.jobId, [
                "ns-export", "gaussian-splat", "--load-config", configs[-1], "--output-dir", str(export_dir),
                "--output-filename", "splat-cropped.ply",
                "--obb-center", *[f"{value:.6f}" for value in centre],
                "--obb-rotation", "0", "0", "0",
                "--obb-scale", *[f"{value:.6f}" for value in size],
            ], timeout=2 * 60 * 60)
            before, after = ply_vertex_count(chosen), ply_vertex_count(export_dir / "splat-cropped.ply")
            if cropped.returncode == 0 and after:
                crop = {**box, "applied": True, "splatsBefore": before, "splatsAfter": after, "rotation": [0, 0, 0]}
                chosen = export_dir / "splat-cropped.ply"
            else:
                crop = {"applied": False, "reason": "crop_export_failed", "splatsBefore": before}
        else:
            crop = {"applied": False, "reason": "no_subject_box"}
    timings["export"] = round(time.monotonic() - exported_at, 1)
    provenance["timings"] = timings
    if analysis:
        provenance["orientation"] = {key: value for key, value in analysis["orientation"].items() if not isinstance(value, list)}
    if crop is not None:
        provenance["crop"] = {key: value for key, value in crop.items() if not isinstance(value, (list, dict))}
    splats = ply_vertex_count(chosen)
    if splats is not None:
        provenance["splatCount"] = splats
    if mode == "prepared":
        # The raw `ns-export` PLY is a provider intermediate: it is never a variant and never leaves this work
        # directory. A malformed export fails the job (`output_conversion_failed`); it is not shipped as is.
        write_progress(output, "converting", {})
        converted = convert_export(chosen, output)
        variants = converted["variants"]
        lightweight = converted["lightweight"]
        viewer_defaults = {"quality": "mobile"}
    else:
        variants = [{
            "role": "spatial_archive",
            "path": str(chosen.relative_to(output)),
            "mimeType": "application/octet-stream",
            "format": "ply",
            "storageClass": "cold",
        }]
        lightweight = None
        viewer_defaults = {"quality": "archive"}
    result: dict[str, Any] = {
        "variants": variants,
        "viewerDefaults": viewer_defaults,
        "processing": {
            "protocol": "kubus.spatial-job/1",
            "workerVersion": WORKER_VERSION,
            "reconstruction": {
                "engine": "nerfstudio",
                "method": "splatfacto",
                "iterations": int(iterations),
                "outputFormat": "ply",
            },
        },
    }
    if mode == "prepared":
        # `null` when the full file is already within the budget and serves as its own preview.
        result["processing"]["lightweight"] = lightweight
    if analysis:
        result["transform"] = {"matrix": analysis["matrix"], "matrixOrder": "column-major", "up": analysis["up"], "method": analysis["orientation"]["method"], "rotationApplied": analysis["orientation"]["rotationApplied"]}
        result["processing"]["orientation"] = analysis["orientation"]
    if crop is not None:
        result["processing"]["floaterCrop"] = crop
    if provenance:
        result["provenance"] = provenance
    return result
