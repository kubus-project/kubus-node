"""Mask review tests: the review set written by stage A, the artist's decisions applied by stage B, and the token binding.

The detector is a fake that reports the boxes it is given (and the large detections it leaves for a look); COLMAP and
ffmpeg are fakes; Pillow and NumPy are real. Nothing here needs the GPU, the network or the detector weights.
"""
import io
import json
import os
import pathlib
import shutil
import stat
import tempfile
import unittest
from unittest import mock

import numpy as np
from PIL import Image

import face_mask as fm
import mask_review as mr
import source_set as ss
import video_pipeline as vp
import worker_token as wt
import worker_version as wv
from face_gate import flagged_images
from face_mask import masking_provenance
from test_face_mask import FakeMasker
from test_photo_pipeline import FakeColmap, fake_convert, first_n, write_jpeg
from test_video_pipeline import FakeTools, probe_json
import test_worker_token as tw

CLIP = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
MASKED = (100, 100, 200, 200)  # a detected face in a 640 x 480 photo (grown by find_regions)
FLAGGED = (400, 40, 470, 130)  # a large detection the masker leaves for a look
MASKED_FRAME = (10, 10, 40, 40)  # the same, for a 160 x 120 video frame
FLAGGED_FRAME = (60, 30, 110, 80)


class FlaggingMasker(FakeMasker):
    """Masks the given boxes in every image and reports the flagged ones the way the real masker's review output does."""

    def __init__(self, boxes=(), flagged=()):
        super().__init__(list(boxes))
        self.flagged = list(flagged)

    def detect_detailed(self, rgb):
        self.last_review = {"largeBelowCertain": len(self.flagged), "boxes": list(self.flagged)}
        return super().detect_detailed(rgb)


# JPEG rings about ten pixels into a flat fill from its noisy neighbours (measured: exactly flat from 10 px in), so the
# checks look twelve pixels inside the region.
MARGIN = 12


def is_flat(pixels, margin=MARGIN):
    """The inside of a region filled with one colour: JPEG keeps it within a few levels."""
    inner = pixels[margin:-margin, margin:-margin]
    return int(np.ptp(inner)) <= 4


def inside(region_pixels, margin=MARGIN):
    return int(np.ptp(region_pixels[margin:-margin, margin:-margin])) > 60


def quantization_at(quality):
    """The quantisation tables Pillow writes at `quality`. They depend on the quality alone, not on the picture."""
    buffer = io.BytesIO()
    Image.new("RGB", (16, 16), (90, 120, 150)).save(buffer, "JPEG", quality=quality)
    buffer.seek(0)
    with Image.open(buffer) as encoded:
        return encoded.quantization


def carries_metadata(path):
    """True when a JPEG has an EXIF, ICC or XMP segment, read from its headers and from the bytes themselves."""
    with Image.open(path) as opened:
        if {"exif", "icc_profile", "xmp"} & set(opened.info):
            return True
    data = pathlib.Path(path).read_bytes()
    return any(marker in data for marker in (b"Exif\x00\x00", b"ICC_PROFILE\x00", b"http://ns.adobe.com/xap/1.0/"))


class MaskReviewCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.stages = []
        self.progress = lambda stage, detail: self.stages.append(stage)

    def capture(self, photos=30):
        capture = self.root / "capture"
        (capture / "photos").mkdir(parents=True)
        for index in range(photos):
            write_jpeg(capture / "photos" / f"IMG_{index + 1}.jpg", seed=index)
        return capture

    def collect(self, capture=None, masker=None, photos=30, work_name="work"):
        """Stage A with a review set, as the server runs it. Returns (work directory, the stage's result)."""
        capture = capture or self.capture(photos)
        work = self.root / work_name
        masker = masker or FlaggingMasker([MASKED], [FLAGGED])
        result = ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=masker,
                                       convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        shutil.rmtree(work / "dataset" / "colmap", ignore_errors=True)  # prepare_only removes it too
        # prepare_only writes the record that stage B reads; the same content, without the server.
        ss.write_prepared_record(work / "dataset", {"workerVersion": wv.WORKER_VERSION, "sfm": result["sfm"],
                                                    "inputs": result["inputs"], "faceMasking": masking_provenance(result["masking"])})
        return work, result

    def apply(self, work, decisions, document=None, runner=None):
        """The Node's part of stage B: the collected dataset, the review set and `apply.json` become the capture."""
        capture = self.root / "capture_b"
        shutil.rmtree(capture, ignore_errors=True)
        capture.mkdir(parents=True)
        shutil.copytree(work / "dataset", capture / "dataset")
        shutil.copytree(work / "review", capture / "review")
        apply_document = document if document is not None else {"schema": mr.APPLY_SCHEMA, "decisionsSha256": "a" * 64, "images": decisions}
        (capture / "apply.json").write_text(json.dumps(apply_document), encoding="utf-8")
        out = self.root / "out_b"
        shutil.rmtree(out, ignore_errors=True)
        out.mkdir(parents=True)
        runner = runner or FakeColmap()
        applied = ss.apply_reviewed_set(runner, capture, out, self.progress, convert=fake_convert(first_n(10_000)))
        return applied, out, runner


class RegionBoxes(unittest.TestCase):
    def test_a_pixel_box_round_trips_outwards_and_never_shrinks(self):
        for width, height, box in ((640, 480, (13, 27, 401, 299)), (4032, 3024, (1000, 1200, 1999, 2400)),
                                   (160, 120, (0, 0, 160, 120)), (7, 5, (1, 1, 2, 2))):
            with self.subTest(width=width, height=height, box=box):
                fractions = mr.box_fraction(box, width, height)
                self.assertTrue(all(0.0 <= value <= 1.0 for value in fractions))
                self.assertTrue(fractions[0] < fractions[2] and fractions[1] < fractions[3])
                self.assertTrue(all(round(value, 6) == value for value in fractions))
                x0, y0, x1, y1 = mr.pixel_box(fractions, width, height)
                self.assertTrue(x0 <= box[0] and y0 <= box[1] and x1 >= box[2] and y1 >= box[3])
                self.assertTrue(box[0] - x0 <= 1 and box[1] - y0 <= 1 and x1 - box[2] <= 1 and y1 - box[3] <= 1)

    def test_regions_list_masked_first_then_flagged_and_are_indexed_from_zero(self):
        regions = mr.region_fractions([MASKED, (1, 1, 9, 9)], [FLAGGED], 640, 480)
        self.assertEqual([(region["index"], region["kind"]) for region in regions], [(0, "masked"), (1, "masked"), (2, "flagged")])
        with self.assertRaises(vp.WorkerError) as raised:
            mr.region_fractions([(0, 0, 10, 10)] * 65, [], 640, 480)
        self.assertEqual(raised.exception.code, "mask_review_too_many_regions")


class BlurredReviewArtifacts(unittest.TestCase):
    """The review writer only persists the blurred dataset thumbnail, never a source-derived raw image."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.review = self.root / "review"
        for folder in mr.REVIEW_FOLDERS:
            (self.review / folder).mkdir(parents=True)

    def dense_pair(self, side):
        """Synthetic masked and source inputs used to prove the writer reads only its masked-path argument."""
        pixels = (np.random.default_rng(7).integers(0, 2, (side, side, 3), dtype=np.uint8) * 255).astype(np.uint8)
        masked, original = self.root / "masked.jpg", self.root / "original.jpg"
        Image.fromarray(pixels).save(masked, "JPEG", quality=95)
        Image.fromarray(pixels).save(original, "JPEG", quality=95)
        return masked, original

    @staticmethod
    def picture(original, long_side):
        """A source image reduced to `long_side`, for bounds checks in this synthetic fixture."""
        with Image.open(original) as opened:
            return mr._resized(opened.convert("RGB"), long_side)

    @staticmethod
    def body(image, quality):
        """The body Pillow writes for `image` at `quality`, with no metadata argument, as the writer writes it."""
        buffer = io.BytesIO()
        image.save(buffer, "JPEG", quality=quality)
        return buffer.getvalue()

    def write(self, masked, original=None):
        mr.write_derivatives(self.review, "photo_00000", masked)

    def test_manifest_policy_and_review_folder_allow_only_blurred_artifacts(self):
        self.assertEqual(mr.REVIEW_ARTIFACT_POLICY, "blurred-only/1")
        self.assertEqual(mr.REVIEW_FOLDERS, ("thumb",))

    def test_writer_emits_only_one_blurred_thumbnail(self):
        masked, original = self.dense_pair(320)
        self.write(masked, original)
        self.assertEqual(sorted(path.relative_to(self.review).as_posix() for path in self.review.rglob("*.jpg")), ["thumb/photo_00000.jpg"])
        self.assertFalse(any((self.review / folder).exists() for folder in ("original", "thumb-original", "crop")))
        with Image.open(self.review / "thumb" / "photo_00000.jpg") as opened:
            self.assertEqual(opened.size, (320, 320))

    def test_thumbnail_pixels_come_from_the_masked_dataset_copy(self):
        masked, original = self.dense_pair(320)
        Image.new("RGB", (320, 320), (10, 230, 20)).save(masked, "JPEG", quality=95)
        Image.new("RGB", (320, 320), (230, 10, 20)).save(original, "JPEG", quality=95)
        self.write(masked, original)
        with Image.open(self.review / "thumb" / "photo_00000.jpg") as thumb:
            red, green, _ = np.asarray(thumb).astype(np.float32).mean(axis=(0, 1))
        self.assertGreater(green, red + 150)

    def test_source_file_is_not_copied_into_the_review_directory(self):
        masked, original = self.dense_pair(256)
        source_bytes = original.read_bytes()
        self.write(masked, original)
        written = [path.read_bytes() for path in self.review.rglob("*.jpg")]
        self.assertNotIn(source_bytes, written)
        self.assertEqual(len(written), 1)

    def test_large_source_does_not_create_any_legacy_review_artifact(self):
        masked, original = self.dense_pair(320)
        self.write(masked, original)
        self.assertEqual(sorted(path.name for path in self.review.iterdir()), ["thumb"])
        self.assertEqual(sorted(path.name for path in (self.review / "thumb").iterdir()), ["photo_00000.jpg"])


def written_quantization(path):
    """The quantisation tables of a written JPEG, read back from the file."""
    with Image.open(path) as opened:
        return opened.quantization


class StageAWritesTheReviewSet(MaskReviewCase):
    def test_every_image_has_its_files_and_the_manifest_matches_the_masking(self):
        work, result = self.collect()
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        self.assertEqual(review["schema"], "kubus.mask-review-set/1")
        self.assertEqual(review["artifactPolicy"], "blurred-only/1")
        self.assertEqual(review["workerVersion"], wv.WORKER_VERSION)
        self.assertEqual([image["name"] for image in review["images"]], [f"photo_{index:05d}" for index in range(30)])
        self.assertEqual(review["artifacts"], [{"kind": "thumb", "name": image["name"], "relative": f"thumb/{image['name']}.jpg"} for image in review["images"]])
        self.assertEqual(review["groups"], [{"names": [f"photo_{index:05d}.jpg" for index in range(30)], "sameCamera": False}])
        first = review["images"][0]
        self.assertEqual((first["input"], first["kind"], first["width"], first["height"]), ("photos/IMG_1.jpg", "photo", 640, 480))
        self.assertEqual([(region["index"], region["kind"]) for region in first["regions"]], [(0, "masked"), (1, "flagged")])
        left, top, right, bottom = mr.pixel_box(first["regions"][0]["box"], 640, 480)
        grown = fm.grow_box(MASKED, 640, 480)
        self.assertTrue(left <= grown[0] and top <= grown[1] and right >= grown[2] and bottom >= grown[3])
        self.assertEqual(sorted(path.name for path in (work / "review").iterdir()), ["review.json", "thumb"])
        for name in ("photo_00000", "photo_00029"):
            self.assertTrue((work / "review" / "thumb" / f"{name}.jpg").is_file())
        with Image.open(work / "review" / "thumb" / "photo_00000.jpg") as thumb:
            self.assertLessEqual(max(thumb.size), mr.THUMB_LONG_SIDE)
        self.assertFalse(any((work / "review" / folder).exists() for folder in ("original", "thumb-original", "crop")))
        self.assertEqual(result["masking"]["photos"], [2] * 30)

    def test_the_blurred_thumbnail_is_bounded_and_carries_no_capture_metadata(self):
        self.assertEqual(mr.THUMB_LONG_SIDE, 1024)
        work, _ = self.collect()
        for name in ("photo_00000", "photo_00029"):
            thumb = work / "review" / "thumb" / f"{name}.jpg"
            dataset = work / "dataset" / "images" / f"{name}.jpg"
            with Image.open(dataset) as source, Image.open(thumb) as opened:
                self.assertEqual(opened.size, source.size)  # 640 x 480 stays at its own size; small images are not enlarged
                self.assertLessEqual(max(opened.size), mr.THUMB_LONG_SIDE)
                self.assertEqual(opened.quantization, quantization_at(mr.THUMB_QUALITY))
            self.assertFalse(carries_metadata(thumb))

        oversized_source = self.root / "oversized_masked.jpg"
        oversized = Image.new("RGB", (1600, 1200), (80, 120, 160))
        exif = Image.Exif()
        exif[0x010E] = "capture metadata must not be copied"
        oversized.save(oversized_source, "JPEG", quality=95, exif=exif)
        oversized_thumb = self.root / "review" / "thumb" / "oversized.jpg"
        oversized_thumb.parent.mkdir(parents=True, exist_ok=True)  # the collector makes this folder in a real run
        mr.write_derivatives(self.root / "review", "oversized", oversized_source)
        with Image.open(oversized_thumb) as opened:
            self.assertEqual(max(opened.size), mr.THUMB_LONG_SIDE)
            self.assertEqual(opened.size, (mr.THUMB_LONG_SIDE, 768))
            self.assertEqual(opened.quantization, quantization_at(mr.THUMB_QUALITY))
        self.assertTrue(carries_metadata(oversized_source))
        self.assertFalse(carries_metadata(oversized_thumb))

    def test_the_owned_capture_stays_local_while_the_dataset_and_review_copy_are_blurred(self):
        work, _ = self.collect()
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        original = np.asarray(Image.open(self.root / "capture" / "photos" / "IMG_1.jpg").convert("RGB"))
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        thumb = np.asarray(Image.open(work / "review" / "thumb" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(inside(original[y0:y1, x0:x1]))
        self.assertTrue(is_flat(dataset[y0:y1, x0:x1]))
        self.assertTrue(is_flat(thumb[y0:y1, x0:x1]))

    def test_a_flagged_region_is_blurred_in_the_dataset_and_counted_for_a_look(self):
        work, result = self.collect()
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(is_flat(dataset[fy0:fy1, fx0:fx1]))
        self.assertEqual(masking_provenance(result["masking"])["photos"]["needsLook"]["images"], 30)
        self.assertGreater(flagged_images({"faceMasking": masking_provenance(result["masking"])}), 0)

    def test_the_review_thumbnail_and_dataset_both_blur_the_flagged_region(self):
        work, _ = self.collect()
        mx0, my0, mx1, my1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        thumb = np.asarray(Image.open(work / "review" / "thumb" / "photo_00000.jpg").convert("RGB"))
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(is_flat(dataset[fy0:fy1, fx0:fx1]))  # the face is blurred in the dataset copy too
        self.assertTrue(is_flat(thumb[my0:my1, mx0:mx1]))  # the masked region, as before
        self.assertTrue(is_flat(thumb[fy0:fy1, fx0:fx1]))  # the flagged region, now blurred too
        self.assertEqual(thumb.shape, dataset.shape)

    def test_frames_of_a_clip_have_blurred_thumbnails_and_no_raw_review_artifacts(self):
        capture = self.root / "capture"
        (capture / "videos").mkdir(parents=True)
        (capture / "videos" / "clip_00.mp4").write_bytes(CLIP)
        tools = FakeTools(probe=probe_json(duration=10.0), frames=[(1000 + index, 0) for index in range(120)])
        colmap = FakeColmap()

        def runner(command, timeout):
            return tools(command, timeout) if command[0] in ("ffprobe", "ffmpeg") else colmap(command, timeout)

        work = self.root / "work"
        ss.prepare_source_set(runner, capture, work, self.progress, masker=FlaggingMasker([MASKED_FRAME], [FLAGGED_FRAME]),
                              convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        frames = sorted(path.name for path in (work / "dataset" / "images").glob("video_*.jpg"))
        self.assertTrue(frames)
        self.assertEqual([image["name"] for image in review["images"]], [name[:-4] for name in frames])
        first = review["images"][0]
        self.assertEqual((first["kind"], first["input"], first["width"], first["height"]), ("frame", "videos/clip_00.mp4", 160, 120))
        self.assertIsInstance(first["seconds"], float)
        self.assertEqual([(region["index"], region["kind"]) for region in first["regions"]], [(0, "masked"), (1, "flagged")])
        self.assertTrue((work / "review" / "thumb" / "video_00000.jpg").is_file())
        self.assertFalse(any((work / "review" / folder).exists() for folder in ("original", "thumb-original", "crop")))
        self.assertEqual(review["groups"][-1]["sameCamera"], True)
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "video_00000.jpg").convert("RGB"))
        thumb = np.asarray(Image.open(work / "review" / "thumb" / "video_00000.jpg").convert("RGB"))
        x0, y0, x1, y1 = mr.pixel_box(first["regions"][0]["box"], 160, 120)
        self.assertTrue(is_flat(dataset[y0:y1, x0:x1]))
        self.assertTrue(is_flat(thumb[y0:y1, x0:x1]))

    def test_a_blurred_thumbnail_that_cannot_be_written_stops_the_run(self):
        capture = self.capture(1)
        work = self.root / "work_full_disk"
        real_save = Image.Image.save

        def full_disk_for_thumbnail(image, target, *args, **kwargs):
            if pathlib.Path(target).parent.name == "thumb":
                pathlib.Path(target).write_bytes(b"partial")
                raise OSError(28, "No space left on device")
            return real_save(image, target, *args, **kwargs)

        with mock.patch.object(Image.Image, "save", full_disk_for_thumbnail):
            with self.assertRaises(vp.WorkerError) as raised:
                ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                      convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        self.assertEqual(raised.exception.code, "mask_review_write_failed")
        self.assertFalse((work / "review" / "thumb" / "photo_00000.jpg").exists())

    def test_a_thumbnail_encoder_error_drops_the_photo_and_its_partial_thumbnail(self):
        capture = self.capture(30)
        work = self.root / "work_partial_copy"
        real_save = Image.Image.save

        def partial_copy_then_encoder_error(image, target, *args, **kwargs):
            # Only the review thumbnail is a file path; the encoder also writes to memory buffers, which pass through untouched.
            if isinstance(target, (str, os.PathLike)) and pathlib.Path(target).parent.name == "thumb" and pathlib.Path(target).name == "photo_00000.jpg":
                pathlib.Path(target).write_bytes(b"partial")
                raise ValueError("synthetic encoder failure")
            return real_save(image, target, *args, **kwargs)

        with mock.patch.object(Image.Image, "save", partial_copy_then_encoder_error):
            result = ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                           convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        dropped = [item for item in result["inputs"] if item.get("reason") == "unreadable"]
        self.assertEqual(len(dropped), 1)
        self.assertFalse((work / "dataset" / "images" / "photo_00000.jpg").exists())
        self.assertFalse((work / "review" / "thumb" / "photo_00000.jpg").exists())
        manifest = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        names = {image["name"] for image in manifest["images"]}
        self.assertNotIn("photo_00000", names)
        self.assertEqual(len(names), 29)
        thumbnails = {path.name for path in (work / "review" / "thumb").iterdir()}
        self.assertEqual(thumbnails, {f"{name}.jpg" for name in names})

    def test_thumbnail_write_uses_only_the_masked_dataset_path(self):
        masked = self.root / "masked.jpg"
        Image.new("RGB", (10, 10), (40, 100, 160)).save(masked, "JPEG")
        review = self.root / "review_masked_only"
        for folder in mr.REVIEW_FOLDERS:
            (review / folder).mkdir(parents=True)
        mr.write_derivatives(review, "photo_00000", masked)
        self.assertEqual(sorted(path.relative_to(review).as_posix() for path in review.rglob("*.jpg")), ["thumb/photo_00000.jpg"])

    def test_too_many_regions_in_one_image_stops_the_collection(self):
        boxes = [(index * 8, 0, index * 8 + 6, 6) for index in range(65)]
        with self.assertRaises(vp.WorkerError) as raised:
            self.collect(photos=1, masker=FlaggingMasker(boxes))
        self.assertEqual(raised.exception.code, "mask_review_too_many_regions")

    def test_the_prepared_record_and_the_cli_report_carry_counts_and_never_coordinates(self):
        work, _ = self.collect()
        self.assertNotIn('"filled"', (work / "dataset" / "prepared.json").read_text(encoding="utf-8"))
        self.assertNotIn('"flagged"', (work / "dataset" / "prepared.json").read_text(encoding="utf-8"))
        source = self.root / "cli_in"
        source.mkdir()
        for index in range(2):
            write_jpeg(source / f"{index}.jpg", seed=index)
        report = fm.mask_directory(source, self.root / "cli_out", masker=FlaggingMasker([MASKED], [FLAGGED]))
        self.assertEqual(report["review"]["needsLook"][0], {"image": "0.jpg", "largeBelowCertain": 1})
        self.assertNotIn("filled", json.dumps(report))
        self.assertNotIn("flagged", json.dumps(report))

    def test_without_a_review_directory_nothing_is_collected(self):
        capture = self.capture(30)
        work = self.root / "plain"
        ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=FlaggingMasker([MASKED], [FLAGGED]), convert=fake_convert(first_n(10_000)))
        self.assertFalse((work / "review").exists())

    @unittest.skipUnless(os.name == "posix", "file modes are a POSIX matter")
    def test_the_blurred_review_set_is_the_worker_users_alone(self):
        work, _ = self.collect()
        review = work / "review"
        for directory in (review, *(review / folder for folder in mr.REVIEW_FOLDERS)):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700, directory)
        files = [path for path in review.rglob("*") if path.is_file()]
        self.assertIn(review / "thumb" / "photo_00000.jpg", files)
        for path in files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)


class StageBAppliesTheDecisions(MaskReviewCase):
    def shown_flagged_everywhere(self, names, **extra):
        """Every flagged region gets a compatibility `show` action; pixels stay blurred."""
        decisions = {name: {"regions": {"1": "show"}} for name in names}
        decisions.update(extra)
        return decisions

    def names(self):
        return [f"photo_{index:05d}" for index in range(30)]

    def test_compatibility_show_keeps_every_face_blurred(self):
        work, stage_a = self.collect()
        applied, out, runner = self.apply(work, self.shown_flagged_everywhere(self.names()))
        self.assertFalse(runner.calls)
        for name in self.names():
            self.assertEqual((out / "dataset" / "images" / f"{name}.jpg").read_bytes(), (work / "dataset" / "images" / f"{name}.jpg").read_bytes())
        for file in ("transforms.json", "sparse_pc.ply"):
            self.assertEqual((out / "dataset" / file).read_bytes(), (work / "dataset" / file).read_bytes())
        # A compatibility show action never restores source pixels.
        self.assertEqual(applied["maskReview"], {"schema": "kubus.mask-review/1", "decisionsSha256": "a" * 64, "reviewedImages": 30,
                                                 "shownRegions": 0, "addedMasks": 30, "excludedImages": 0})
        self.assertEqual(applied["sfm"], stage_a["sfm"])
        self.assertEqual(flagged_images({"faceMasking": applied["faceMasking"]}), 0)
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 60)
        self.assertEqual([entry for entry in applied["inputs"] if "faceReview" in entry], [])

    def test_the_inputs_have_one_shape_whether_or_not_the_poses_were_solved_again(self):
        work, _ = self.collect()
        unchanged, _, quiet = self.apply(work, self.shown_flagged_everywhere(self.names()))
        solved, _, busy = self.apply(work, self.shown_flagged_everywhere(self.names(), photo_00005={"exclude": True}))
        self.assertEqual((bool(quiet.calls), bool(busy.calls)), (False, True))
        self.assertEqual([entry for entry in unchanged["inputs"] + solved["inputs"] if "faceReview" in entry], [])
        self.assertEqual({tuple(sorted(entry)) for entry in unchanged["inputs"]}, {tuple(sorted(entry)) for entry in solved["inputs"]})
        by_input = {entry["input"]: entry for entry in unchanged["inputs"]}
        for entry in solved["inputs"]:
            if entry["input"] != "photos/IMG_6.jpg":  # the one input the artist left out
                self.assertEqual(entry, by_input[entry["input"]])

    def test_a_legacy_show_action_does_not_change_blurred_pixels(self):
        work, _ = self.collect()
        decisions = self.shown_flagged_everywhere(self.names(), photo_00003={"regions": {"0": "show", "1": "show"}})
        applied, out, runner = self.apply(work, decisions)
        self.assertFalse(runner.calls)
        self.assertEqual((out / "dataset" / "images" / "photo_00000.jpg").read_bytes(), (work / "dataset" / "images" / "photo_00000.jpg").read_bytes())
        self.assertEqual((out / "dataset" / "images" / "photo_00003.jpg").read_bytes(), (work / "dataset" / "images" / "photo_00003.jpg").read_bytes())
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        self.assertTrue(is_flat(np.asarray(Image.open(out / "dataset" / "images" / "photo_00003.jpg").convert("RGB"))[y0:y1, x0:x1]))
        self.assertEqual(applied["maskReview"]["shownRegions"], 0)
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 60)
        self.assertEqual(applied["faceMasking"]["photos"]["imagesWithRegions"], 30)

    def test_a_flagged_region_masked_keeps_the_existing_blurred_image(self):
        work, _ = self.collect()
        applied, out, _ = self.apply(work, self.shown_flagged_everywhere(self.names(), photo_00004={"regions": {"1": "mask"}}))
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        rebuilt_path = out / "dataset" / "images" / "photo_00004.jpg"
        self.assertTrue(is_flat(np.asarray(Image.open(rebuilt_path).convert("RGB"))[fy0:fy1, fx0:fx1]))
        self.assertEqual(rebuilt_path.read_bytes(), (work / "dataset" / "images" / "photo_00004.jpg").read_bytes())
        self.assertEqual(applied["maskReview"]["addedMasks"], 30)
        self.assertEqual(applied["maskReview"]["shownRegions"], 0)

    def test_an_excluded_image_is_not_written_and_the_poses_are_solved_without_it(self):
        work, _ = self.collect()
        applied, out, runner = self.apply(work, self.shown_flagged_everywhere(self.names(), photo_00005={"exclude": True}))
        self.assertTrue(runner.calls)
        self.assertFalse((out / "dataset" / "images" / "photo_00005.jpg").exists())
        self.assertEqual(len(list((out / "dataset" / "images").glob("photo_*.jpg"))), 29)
        left = next(item for item in applied["inputs"] if item["input"] == "photos/IMG_6.jpg")
        # submittedViews is stage A's count (one view was submitted); it was 0 before the fix, which counted the kept views.
        self.assertEqual((left["submittedViews"], left["usable"], left["reason"]), (1, False, "left_out_by_review"))
        self.assertEqual(applied["maskReview"]["excludedImages"], 1)
        self.assertFalse((out / "dataset" / "colmap").exists())

    def test_an_undecided_flagged_region_refuses_the_run(self):
        work, _ = self.collect()
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, {})
        self.assertEqual((raised.exception.code, raised.exception.status), ("mask_review_incomplete", 422))
        self.assertEqual(raised.exception.details["count"], 30)

    def test_an_invalid_apply_is_refused_before_anything_is_written(self):
        work, _ = self.collect()
        bad = [
            {"photo_99999": {}},
            {"photo_00000": {"regions": {"7": "show"}}},
            {"photo_00000": {"regions": {"0": "hide"}}},
            {"photo_00000": {"regions": {"00": "show"}}},
            {"photo_00000": {"exclude": "yes"}},
            {"photo_00000": {"note": "unknown field"}},
            {name: {"exclude": True} for name in self.names()},  # every image left out
        ]
        for decisions in bad:
            with self.subTest(decisions=decisions):
                with self.assertRaises(vp.WorkerError) as raised:
                    self.apply(work, {**self.shown_flagged_everywhere(self.names()), **decisions})
                self.assertEqual(raised.exception.code, "mask_review_invalid")
                self.assertFalse((self.root / "out_b" / "dataset").exists())  # nothing written before the refusal
        for document in (
            {"schema": "other", "decisionsSha256": "a" * 64, "images": {}},
            {"schema": mr.APPLY_SCHEMA, "decisionsSha256": "short", "images": {}},
            {"schema": mr.APPLY_SCHEMA, "decisionsSha256": "a" * 64, "images": {}, "extra": 1},
        ):
            with self.subTest(document=document):
                with self.assertRaises(vp.WorkerError) as raised:
                    self.apply(work, None, document=document)
                self.assertEqual(raised.exception.code, "mask_review_invalid")
                self.assertFalse((self.root / "out_b" / "dataset").exists())

    def test_stage_b_never_runs_the_detector_and_copies_only_blurred_dataset_images(self):
        work, _ = self.collect()
        decisions = self.shown_flagged_everywhere(self.names(), photo_00003={"regions": {"0": "show", "1": "mask"}},
                                                  photo_00004={"regions": {"1": "mask"}})
        never = mock.Mock(side_effect=AssertionError("the detector and its pipelines must not run in stage B"))
        with mock.patch.multiple(fm.FaceMasker, __init__=never, detect=never, detect_detailed=never, find_regions=never, mask_array=never):
            with mock.patch.object(fm, "mask_frame_sequence", never), mock.patch.object(ss, "prepare_photo", never):
                _, out, _ = self.apply(work, decisions)
        self.assertFalse((out / "review").exists())
        self.assertFalse((out / "dataset" / "original").exists())
        for written in (out / "dataset" / "images").glob("*.jpg"):
            self.assertEqual(written.read_bytes(), (work / "dataset" / "images" / written.name).read_bytes())
            pixels = np.asarray(Image.open(written).convert("RGB"))
            for region in json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))["images"]:
                if region["name"] == written.stem:
                    for entry in region["regions"]:
                        x0, y0, x1, y1 = mr.pixel_box(entry["box"], region["width"], region["height"])
                        self.assertTrue(is_flat(pixels[y0:y1, x0:x1]))

    def test_the_provider_gate_refuses_stage_a_flags_and_accepts_the_reviewed_record(self):
        work, stage_a = self.collect()
        self.assertGreater(flagged_images({"faceMasking": masking_provenance(stage_a["masking"])}), 0)
        applied, _, _ = self.apply(work, self.shown_flagged_everywhere(self.names()))
        self.assertEqual(flagged_images({"faceMasking": applied["faceMasking"]}), 0)
        self.assertEqual(applied["faceMasking"]["photos"]["needsLook"], {"images": 0, "weakExcluded": 0, "largeBelowCertain": 0, "items": []})


class StageBForClips(MaskReviewCase):
    """Stage B for clip frames: compatibility region decisions preserve the already blurred frame pixels."""

    def collect_clip(self, work_name):
        capture = self.root / "capture_clip"
        (capture / "videos").mkdir(parents=True)
        (capture / "videos" / "clip_00.mp4").write_bytes(CLIP)
        tools = FakeTools(probe=probe_json(duration=10.0), frames=[(1000 + index, 0) for index in range(120)])
        colmap = FakeColmap()

        def runner(command, timeout):
            return tools(command, timeout) if command[0] in ("ffprobe", "ffmpeg") else colmap(command, timeout)

        work = self.root / work_name
        result = ss.prepare_source_set(runner, capture, work, self.progress, masker=FlaggingMasker([MASKED_FRAME], [FLAGGED_FRAME]),
                                       convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        ss.write_prepared_record(work / "dataset", {"workerVersion": wv.WORKER_VERSION, "sfm": result["sfm"],
                                                    "inputs": result["inputs"], "faceMasking": masking_provenance(result["masking"])})
        return work

    def show_every_flag(self, work):
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        return {image["name"]: {"regions": {str(region["index"]): "show" for region in image["regions"] if region["kind"] == "flagged"}}
                for image in review["images"]}

    def test_frames_with_legacy_show_remain_masked(self):
        work = self.collect_clip("clip_shown")
        applied, out, runner = self.apply(work, self.show_every_flag(work))
        self.assertFalse(runner.calls)
        for frame in (out / "dataset" / "images").glob("video_*.jpg"):
            self.assertEqual(frame.read_bytes(), (work / "dataset" / "images" / frame.name).read_bytes())
        self.assertEqual(applied["faceMasking"]["video"]["needsLook"]["images"], 0)
        self.assertEqual([entry for entry in applied["inputs"] if "faceReview" in entry], [])

    def test_a_frame_left_out_keeps_the_count_of_views_stage_a_submitted(self):
        work = self.collect_clip("clip_left_out")
        stage_a = json.loads((work / "dataset" / "prepared.json").read_text(encoding="utf-8"))
        before = next(entry for entry in stage_a["inputs"] if entry["input"] == "videos/clip_00.mp4")
        first = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))["images"][0]["name"]
        decisions = {**self.show_every_flag(work), first: {"exclude": True}}
        applied, _, runner = self.apply(work, decisions)
        after = next(entry for entry in applied["inputs"] if entry["input"] == "videos/clip_00.mp4")
        self.assertTrue(runner.calls)
        self.assertGreater(before["submittedViews"], 1)
        self.assertEqual(after["submittedViews"], before["submittedViews"])
        self.assertEqual(after["usableViews"], before["submittedViews"] - 1)

    def test_a_frame_flag_masked_keeps_its_blurred_pixels_without_resolving_poses(self):
        work = self.collect_clip("clip_masked")
        decisions = self.show_every_flag(work)
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        first = review["images"][0]
        flagged = next(region for region in first["regions"] if region["kind"] == "flagged")
        decisions[first["name"]] = {"regions": {str(flagged["index"]): "mask"}}
        applied, out, runner = self.apply(work, decisions)
        self.assertFalse(runner.calls)
        x0, y0, x1, y1 = mr.pixel_box(flagged["box"], first["width"], first["height"])
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / f"{first['name']}.jpg").convert("RGB"))
        self.assertTrue(is_flat(rebuilt[y0:y1, x0:x1]))
        self.assertEqual((out / "dataset" / "images" / f"{first['name']}.jpg").read_bytes(), (work / "dataset" / "images" / f"{first['name']}.jpg").read_bytes())
        self.assertEqual(applied["maskReview"]["addedMasks"], len(review["images"]))
        self.assertEqual(applied["faceMasking"]["video"]["needsLook"]["images"], 0)

    @unittest.skipUnless(os.name == "posix", "file modes are a POSIX matter")
    def test_the_frame_thumbnails_are_the_worker_users_alone(self):
        work = self.collect_clip("clip_modes")
        review = work / "review"
        self.assertTrue(list((review / "thumb").glob("video_*.jpg")))
        self.assertFalse(any((review / folder).exists() for folder in ("original", "thumb-original", "crop")))
        for directory in (review, *(review / folder for folder in mr.REVIEW_FOLDERS)):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700, directory)
        files = [path for path in review.rglob("*") if path.is_file()]
        self.assertTrue(any(path.parent.name == "thumb" for path in files))
        for path in files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)


class StageBChecksTheReviewAgainstStageA(MaskReviewCase):
    """Stage B refuses a review set that does not hold what stage A's record says was flagged."""

    def decide_shown(self, skip=()):
        names = [f"photo_{index:05d}" for index in range(30)]
        return {name: {"regions": {"1": "show"}} for name in names if name not in skip}

    def change_json(self, path, change):
        document = json.loads(path.read_text(encoding="utf-8"))
        change(document)
        path.write_text(json.dumps(document), encoding="utf-8")

    def drop_flagged(self, work, name):
        def change(review):
            image = next(image for image in review["images"] if image["name"] == name)
            image["regions"] = [region for region in image["regions"] if region["kind"] != "flagged"]
        self.change_json(work / "review" / "review.json", change)

    def change_record(self, work, change):
        self.change_json(work / "dataset" / "prepared.json", change)

    def cut_list(self, record):
        look = record["faceMasking"]["photos"]["needsLook"]
        look["items"], look["itemsTruncated"] = [], True

    def test_the_review_must_hold_every_flagged_region_stage_a_recorded(self):
        work, _ = self.collect()
        self.drop_flagged(work, "photo_00000")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.decide_shown(skip=["photo_00000"]))
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_review_that_holds_more_flags_than_stage_a_recorded_is_refused(self):
        work, _ = self.collect()

        def add_flag(review):
            image = next(image for image in review["images"] if image["name"] == "photo_00001")
            image["regions"].append({"index": len(image["regions"]), "kind": "flagged", "box": [0.5, 0.5, 0.6, 0.6]})

        self.change_json(work / "review" / "review.json", add_flag)
        decisions = {**self.decide_shown(), "photo_00001": {"regions": {"1": "show", "2": "show"}}}
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, decisions)
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_masked_region_dropped_from_the_review_is_refused_even_when_a_flag_takes_its_place(self):
        """The flags still match stage A's record, so only the masked count shows that the face is gone. Without that
        check the image is rebuilt from its original with the flagged box alone, and the face is written unmasked."""
        work, _ = self.collect()

        def drop_the_face_and_renumber(review):
            image = next(image for image in review["images"] if image["name"] == "photo_00000")
            flagged = [region for region in image["regions"] if region["kind"] == "flagged"]
            image["regions"] = [{"index": 0, "kind": "flagged", "box": region["box"]} for region in flagged]

        self.change_json(work / "review" / "review.json", drop_the_face_and_renumber)
        decisions = {**self.decide_shown(skip=["photo_00000"]), "photo_00000": {"regions": {"0": "mask"}}}
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, decisions)
        self.assertEqual((raised.exception.code, raised.exception.status), ("prepared_dataset_invalid", 422))
        self.assertFalse((self.root / "out_b" / "dataset").exists())

    def test_a_masked_region_added_to_the_review_is_refused(self):
        work, _ = self.collect()

        def add_a_masked_region(review):
            image = next(image for image in review["images"] if image["name"] == "photo_00001")
            image["regions"].append({"index": len(image["regions"]), "kind": "masked", "box": [0.5, 0.5, 0.6, 0.6]})

        self.change_json(work / "review" / "review.json", add_a_masked_region)
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.decide_shown())
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_cut_list_is_checked_on_its_totals(self):
        capture = self.capture(30)
        work, _ = self.collect(capture=capture)
        self.change_record(work, self.cut_list)
        _, _, runner = self.apply(work, self.decide_shown())
        self.assertFalse(runner.calls)  # no image was excluded, so the existing poses remain valid
        damaged, _ = self.collect(capture=capture, work_name="work_cut")
        self.change_record(damaged, self.cut_list)
        self.drop_flagged(damaged, "photo_00000")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(damaged, self.decide_shown(skip=["photo_00000"]))
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_record_of_weaker_detections_is_refused_because_no_region_holds_them(self):
        work, _ = self.collect()

        def weak(record):
            record["faceMasking"]["photos"]["needsLook"]["weakExcluded"] = 1

        self.change_record(work, weak)
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.decide_shown())
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_collected_set_without_its_masking_record_or_a_readable_review_is_refused(self):
        capture = self.capture(30)
        cases = (
            ("no masking record", lambda work: self.change_record(work, lambda record: record.pop("faceMasking"))),
            ("a review that is not JSON", lambda work: (work / "review" / "review.json").write_text("{not json", encoding="utf-8")),
            ("no review", lambda work: (work / "review" / "review.json").unlink()),
        )
        for number, (label, damage) in enumerate(cases):
            with self.subTest(label):
                work, _ = self.collect(capture=capture, work_name=f"damaged_{number}")
                damage(work)
                with self.assertRaises(vp.WorkerError) as raised:
                    self.apply(work, self.decide_shown())
                self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_a_review_box_moved_onto_another_flat_fill_cannot_change_blurred_pixels(self):
        work, _ = self.collect()
        path = work / "review" / "review.json"
        review = json.loads(path.read_text(encoding="utf-8"))
        image = next(image for image in review["images"] if image["name"] == "photo_00003")
        masked = next(region for region in image["regions"] if region["kind"] == "masked")
        flagged = next(region for region in image["regions"] if region["kind"] == "flagged")
        masked["box"] = flagged["box"]  # the flagged region is already blurred under the current blur-all policy
        path.write_text(json.dumps(review, sort_keys=True), encoding="utf-8")
        decisions = {**self.decide_shown(), "photo_00003": {"regions": {"0": "show", "1": "show"}}}
        _, out, runner = self.apply(work, decisions)
        self.assertFalse(runner.calls)
        self.assertEqual((out / "dataset" / "images" / "photo_00003.jpg").read_bytes(), (work / "dataset" / "images" / "photo_00003.jpg").read_bytes())
        x0, y0, x1, y1 = mr.pixel_box(flagged["box"], 640, 480)
        self.assertTrue(is_flat(np.asarray(Image.open(out / "dataset" / "images" / "photo_00003.jpg").convert("RGB"))[y0:y1, x0:x1]))
        # Stage B can now copy this set: Stage A blurred the flagged region too, and the source pixels stay unchanged.

    def gradient_capture(self):
        """Grey photographs that brighten across the frame, so the fills of neighbouring regions differ in level.

        Grey, because is_flat reads the spread of all three channels together: a flat coloured fill is not flat by that measure.
        """
        capture = self.root / "gradient"
        (capture / "photos").mkdir(parents=True)
        ramp = np.linspace(0, 255, 640, dtype=np.uint8)[None, :].repeat(480, 0)
        for index in range(30):
            Image.fromarray(np.stack([ramp, ramp, ramp], axis=2)).save(capture / "photos" / f"IMG_{index + 1}.jpg", quality=95)
        return capture

    def test_overlapping_blurred_regions_remain_unchanged_in_stage_b(self):
        overlap = (150, 150, 260, 260)  # overlaps MASKED: the later fill shows where the two meet
        names = [f"photo_{index:05d}" for index in range(30)]
        work, _ = self.collect(capture=self.gradient_capture(), masker=FlaggingMasker([MASKED, overlap], [FLAGGED]))
        decisions = {name: {"regions": {"2": "show"}} for name in names}
        decisions["photo_00000"] = {"regions": {"0": "show", "2": "show"}}  # the masked and flagged regions stay blurred
        applied, out, runner = self.apply(work, decisions)
        self.assertFalse(runner.calls)
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 90)
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(overlap, 640, 480), 640, 480), 640, 480)
        rebuilt = out / "dataset" / "images" / "photo_00000.jpg"
        self.assertTrue(is_flat(np.asarray(Image.open(rebuilt).convert("RGB"))[y0:y1, x0:x1]))
        self.assertEqual(rebuilt.read_bytes(), (work / "dataset" / "images" / "photo_00000.jpg").read_bytes())


class FillsAreFlat(MaskReviewCase):
    """The check stage B makes before it rebuilds an image: each masked box must lie on a flat fill in stage A's copy."""

    def copy_with(self, fills, base=None):
        """Stage A's copy of a 200 x 200 image: `base` (or flat grey), then each (box, colour) filled in order; JPEG q95."""
        pixels = np.full((200, 200, 3), 200, dtype=np.uint8) if base is None else base.copy()
        for (x0, y0, x1, y1), colour in fills:
            pixels[y0:y1, x0:x1] = colour
        path = self.root / "copy.jpg"
        Image.fromarray(pixels).save(path, "JPEG", quality=95)
        return path

    @staticmethod
    def fractions(boxes):
        return [mr.box_fraction(box, 200, 200) for box in boxes]

    def test_a_box_on_its_own_flat_fill_passes(self):
        box = (40, 40, 140, 140)
        path = self.copy_with([(box, (40, 90, 160))])
        self.assertTrue(mr.fills_are_flat(path, self.fractions([box]), 200, 200))

    def test_a_box_that_a_later_fill_overlaps_is_checked_on_the_pixels_only_it_owns(self):
        # The second fill is filled after the first and shows where the two meet: a box-wide check would see two colours.
        first, second = (20, 20, 120, 120), (80, 80, 180, 180)
        path = self.copy_with([(first, (40, 40, 40)), (second, (210, 210, 210))])
        self.assertTrue(mr.fills_are_flat(path, self.fractions([first, second]), 200, 200))

    def test_a_box_over_unfilled_texture_is_not_flat_whatever_the_other_boxes_are(self):
        texture = np.random.default_rng(5).integers(0, 256, (200, 200, 3), dtype=np.uint8)
        on_texture = (40, 40, 140, 140)
        self.assertFalse(mr.fills_are_flat(self.copy_with([], base=texture), self.fractions([on_texture]), 200, 200))
        on_fill = (0, 0, 30, 30)
        path = self.copy_with([(on_fill, (40, 40, 40))], base=texture)
        self.assertFalse(mr.fills_are_flat(path, self.fractions([on_fill, on_texture]), 200, 200))

    def test_a_copy_of_another_size_is_not_the_image_the_review_names(self):
        path = self.copy_with([])
        self.assertFalse(mr.fills_are_flat(path, [mr.box_fraction((40, 40, 140, 140), 100, 100)], 100, 100))


class ReviewSetFilesFailClosed(MaskReviewCase):
    def show_flags(self):
        return {f"photo_{index:05d}": {"regions": {"1": "show"}} for index in range(30)}

    def test_stage_b_rejects_a_legacy_unblurred_review_folder(self):
        work, _ = self.collect()
        (work / "review" / "crop").mkdir()
        (work / "review" / "crop" / "photo_00000.0.jpg").write_bytes(b"legacy unblurred crop")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.show_flags())
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")
        self.assertFalse((self.root / "out_b" / "dataset").exists())

    def test_stage_b_rejects_an_unknown_entry_inside_the_thumbnail_folder(self):
        work, _ = self.collect()
        (work / "review" / "thumb" / "debug.jpg").write_bytes(b"unknown thumbnail")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.show_flags())
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")
        self.assertFalse((self.root / "out_b" / "dataset").exists())

    def test_stage_b_rejects_a_legacy_manifest_without_a_blurred_only_artifact_policy(self):
        work, _ = self.collect()
        path = work / "review" / "review.json"
        review = json.loads(path.read_text(encoding="utf-8"))
        review.pop("artifactPolicy")
        review.pop("artifacts")
        path.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.show_flags())
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")
        self.assertFalse((self.root / "out_b" / "dataset").exists())


class StageBRefusesItsOwnCapture(MaskReviewCase):
    """The output's dataset directory is removed before stage B reads its capture: a shared directory is refused first."""

    def stage_a_as_a_capture(self, destination):
        work, _ = self.collect()
        shutil.copytree(work / "dataset", destination / "dataset")
        shutil.copytree(work / "review", destination / "review")
        decisions = {f"photo_{index:05d}": {"regions": {"1": "show"}} for index in range(30)}
        (destination / "apply.json").write_text(json.dumps({"schema": mr.APPLY_SCHEMA, "decisionsSha256": "a" * 64, "images": decisions}), encoding="utf-8")
        return destination

    def assert_refused_and_stage_a_kept(self, capture, work):
        with self.assertRaises(vp.WorkerError) as raised:
            ss.apply_reviewed_set(FakeColmap(), capture, work, self.progress, convert=fake_convert(first_n(10_000)))
        self.assertEqual((raised.exception.code, raised.exception.status), ("prepared_dataset_invalid", 500))
        self.assertTrue((capture / "dataset" / "transforms.json").is_file())
        self.assertEqual(len(list((capture / "dataset" / "images").glob("*.jpg"))), 30)

    def test_an_output_that_is_the_capture_is_refused_before_stage_a_is_removed(self):
        capture = self.stage_a_as_a_capture(self.root / "same")
        self.assert_refused_and_stage_a_kept(capture, capture)

    def test_a_capture_inside_the_output_dataset_is_refused_before_stage_a_is_removed(self):
        output = self.root / "output"
        capture = self.stage_a_as_a_capture(output / "dataset" / "capture")
        self.assert_refused_and_stage_a_kept(capture, output)


class NamesAreWhole(MaskReviewCase):
    """A trailing newline is not the end of a name, an index or a digest: each check matches the whole value."""

    def test_a_review_image_name_with_a_trailing_newline_is_refused(self):
        work, _ = self.collect()
        document = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        document["groups"] = []
        document["images"][0]["name"] = "photo_00000" + chr(10)
        (work / "review" / "review.json").write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaises(vp.WorkerError) as raised:
            mr.read_review(work / "review")
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")

    def test_an_apply_index_or_digest_with_a_trailing_newline_is_refused(self):
        work, _ = self.collect()
        shown = {f"photo_{index:05d}": {"regions": {"1": "show"}} for index in range(30)}
        shown["photo_00000"] = {"regions": {"1" + chr(10): "show"}}
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, shown)
        self.assertEqual(raised.exception.code, "mask_review_invalid")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, None, document={"schema": mr.APPLY_SCHEMA, "decisionsSha256": "a" * 64 + chr(10), "images": {}})
        self.assertEqual(raised.exception.code, "mask_review_invalid")


class ReviewHoldsSweep(MaskReviewCase):
    """The review sets a finished collect leaves on this host: removed once held past the hold, and never anything else."""
    JOB = "2b1f6c1e-0000-4000-8000-000000000001"

    def setUp(self):
        super().setUp()
        self.clock = [1000.0]
        self.shared = self.root / "shared"
        self.holds = mr.ReviewHolds(self.root / "holds", containment=self.shared, hold_seconds=100, clock=lambda: self.clock[0])

    def review_set(self, body=b'{"schema": "kubus.mask-review-set/1"}'):
        review = self.shared / "job" / "output" / "review"
        (review / "thumb").mkdir(parents=True)
        (review / "review.json").write_bytes(body)
        Image.new("RGB", (32, 32), (80, 90, 100)).save(review / "thumb" / "photo_00000.jpg", "JPEG")
        return review

    def records(self):
        return list((self.root / "holds").glob("*.json"))

    def test_a_held_set_survives_until_the_hold_runs_out_and_is_then_removed_with_its_record(self):
        review = self.review_set()
        self.holds.hold(self.JOB, review)
        self.clock[0] += 99
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((review / "thumb" / "photo_00000.jpg").is_file())
        self.clock[0] += 1
        self.assertEqual(self.holds.sweep(), 1)
        self.assertFalse(review.exists())
        self.assertTrue(review.parent.is_dir())  # the job's output directory is the worker's to keep, not the hold's
        self.assertEqual(self.records(), [])

    def test_a_set_the_node_already_moved_is_only_forgotten(self):
        review = self.review_set()
        self.holds.hold(self.JOB, review)
        shutil.rmtree(review)  # the Node took it
        self.clock[0] += 1000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertEqual(self.records(), [])

    def test_a_different_set_at_the_recorded_path_is_never_removed(self):
        review = self.review_set(body=b'{"a": 1}')
        self.holds.hold(self.JOB, review)
        (review / "review.json").write_bytes(b'{"a": 2}')  # a later collect into the same directory
        self.clock[0] += 1000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((review / "thumb" / "photo_00000.jpg").is_file())
        self.assertEqual(self.records(), [])

    def test_a_record_that_names_a_path_outside_the_shared_runtime_removes_nothing(self):
        outside = self.root / "elsewhere" / "review"
        (outside / "thumb").mkdir(parents=True)
        (outside / "review.json").write_bytes(b"{}")
        Image.new("RGB", (32, 32), (80, 90, 100)).save(outside / "thumb" / "photo_00000.jpg", "JPEG")
        self.holds.hold(self.JOB, outside)
        self.clock[0] += 1000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((outside / "review.json").is_file())
        self.assertEqual(self.records(), [])

    def test_an_unreadable_record_is_dropped_and_a_directory_not_named_review_is_never_removed(self):
        self.holds.root.mkdir(parents=True)
        (self.holds.root / "broken.json").write_text("{not json", encoding="utf-8")
        dataset = self.shared / "job" / "output" / "dataset"
        dataset.mkdir(parents=True)
        (dataset / "keep.txt").write_text("the dataset", encoding="utf-8")
        (self.holds.root / "named.json").write_text(json.dumps({"review": str(dataset), "manifestSha256": "0" * 64, "since": 0}), encoding="utf-8")
        self.clock[0] += 1000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertEqual(self.records(), [])
        self.assertTrue((dataset / "keep.txt").is_file())

    def test_a_sweep_with_nothing_held_does_nothing(self):
        self.assertEqual(self.holds.sweep(), 0)

    def test_a_hold_refuses_a_bad_job_id_and_a_set_without_its_manifest(self):
        review = self.review_set()
        with self.assertRaises(ValueError):
            self.holds.hold("../escape", review)
        (review / "review.json").unlink()
        with self.assertRaises(OSError):
            self.holds.hold(self.JOB, review)
        self.assertEqual(self.records(), [])

    def test_the_hold_takes_its_setting_and_falls_back_to_the_default_for_an_invalid_one(self):
        with mock.patch.dict(os.environ, {"KUBUS_SPATIAL_REVIEW_HOLD_SECONDS": "90"}):
            self.assertEqual(mr.review_hold_seconds(), 90.0)
        for value in ("soon", "-5", "0", "nan", "inf"):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"KUBUS_SPATIAL_REVIEW_HOLD_SECONDS": value}):
                self.assertEqual(mr.review_hold_seconds(), float(mr.REVIEW_HOLD_SECONDS))
        with mock.patch.dict(os.environ):
            os.environ.pop("KUBUS_SPATIAL_REVIEW_HOLD_SECONDS", None)
            self.assertEqual(mr.review_hold_seconds(), float(mr.REVIEW_HOLD_SECONDS))

    def test_a_collect_that_dies_is_swept_by_the_next_process_and_never_by_one_still_running(self):
        review = self.shared / "job" / "output" / "review"
        (review / "thumb").mkdir(parents=True)
        Image.new("RGB", (32, 32), (80, 90, 100)).save(review / "thumb" / "photo_00000.jpg", "JPEG")
        self.holds.begin(self.JOB, review)  # the collect runs in this process: its set is not due, whatever the clock says
        self.clock[0] += 10_000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((review / "thumb" / "photo_00000.jpg").is_file())
        # The process dies here, having written no hold. The next process removes the set at once: nothing runs it any more.
        restarted = mr.ReviewHolds(self.root / "holds", containment=self.shared, hold_seconds=100, clock=lambda: self.clock[0])
        self.assertEqual(restarted.sweep(), 1)
        self.assertFalse(review.exists())
        self.assertEqual(self.records(), [])

    def test_a_collect_that_fails_is_discarded_with_its_set_and_its_record(self):
        review = self.review_set()
        self.holds.begin(self.JOB, review)
        self.holds.discard(self.JOB, review)
        self.assertFalse(review.exists())
        self.assertEqual(self.records(), [])
        self.assertEqual(self.holds.sweep(), 0)

    def test_a_discarded_set_that_cannot_be_removed_keeps_its_record_until_the_next_sweep_removes_it(self):
        review = self.review_set()
        self.holds.begin(self.JOB, review)
        with mock.patch.object(mr.shutil, "rmtree"):
            self.holds.discard(self.JOB, review)
        self.assertTrue(review.exists())
        self.assertEqual(len(self.records()), 1)
        self.assertEqual(self.holds.sweep(), 1)
        self.assertFalse(review.exists())
        self.assertEqual(self.records(), [])

    def test_a_collect_is_recorded_only_for_a_job_id_and_a_set_inside_the_shared_runtime(self):
        review = self.review_set()
        with self.assertRaises(ValueError):
            self.holds.begin("../escape", review)
        outside = self.root / "elsewhere" / "review"
        outside.mkdir(parents=True)
        (outside / "review.json").write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.holds.begin(self.JOB, outside)
        self.holds.discard(self.JOB, outside)  # a set outside the shared runtime is never removed, not even by a discard
        self.assertTrue((outside / "review.json").is_file())
        self.assertEqual(self.records(), [])
        self.assertEqual(self.holds.sweep(), 0)


class TokenBindsTheReview(unittest.TestCase):
    def test_the_request_review_is_empty_for_none_and_invalid_for_anything_unknown(self):
        self.assertEqual(wt.review_request({}), "")
        self.assertEqual(wt.review_request({"maskReview": None}), "")
        self.assertEqual(wt.review_request({"maskReview": "collect"}), "collect")
        self.assertEqual(wt.review_request({"maskReview": ""}), "invalid")
        self.assertEqual(wt.review_request({"maskReview": True}), "invalid")

    def test_a_token_without_the_claim_is_for_a_request_without_a_review(self):
        self.assertEqual(tw.verify(tw.sign(tw.claims()))["jobId"], tw.JOB)
        self.assertEqual(tw.verify(tw.sign(tw.claims()), review="")["jobId"], tw.JOB)

    def test_the_review_claim_must_match_the_request_both_ways(self):
        self.assertEqual(tw.verify(tw.sign(tw.claims(review="collect")), review="collect")["review"], "collect")
        self.assertEqual(tw.reason(tw.sign(tw.claims(review="collect"))), "binding_review")
        self.assertEqual(tw.reason(tw.sign(tw.claims()), review="collect"), "binding_review")
        self.assertEqual(tw.reason(tw.sign(tw.claims(review=0))), "binding_review")
        self.assertEqual(tw.reason(tw.sign(tw.claims(review="collect")), review="invalid"), "binding_review")

    def test_the_claim_is_named_review_and_the_old_name_binds_nothing(self):
        # The Node has never set `maskReview` on a token. A token that carries only that name has no `review` claim, so it is
        # read as "": it verifies for a request without a review and is refused for a request with one.
        self.assertEqual(tw.verify(tw.sign(tw.claims(maskReview="collect")))["jobId"], tw.JOB)
        self.assertEqual(tw.reason(tw.sign(tw.claims(maskReview="collect")), review="collect"), "binding_review")

    def test_the_reviewed_set_mode_is_bound_like_the_others(self):
        self.assertEqual(tw.verify(tw.sign(tw.claims(mode="reviewed_set")), mode="reviewed_set")["mode"], "reviewed_set")
        self.assertEqual(tw.reason(tw.sign(tw.claims(mode="reviewed_set")), mode="source_set"), "binding_mode")


if __name__ == "__main__":
    unittest.main()
