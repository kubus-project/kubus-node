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
        ss.write_prepared_record(work / "dataset", {"workerVersion": "kubus-spatial-worker/14", "sfm": result["sfm"],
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


class UnmaskedPictureBodies(unittest.TestCase):
    """The body of an unmasked review picture is held to its byte limit by stepping the quality down.

    The backend refuses a thumb-original over 96 KiB and a crop over 64 KiB. The worker encodes at the picture's own quality
    first, then at each quality in BODY_STEP_DOWN while the body is over the limit, and keeps the first body that fits. These
    pin the three outcomes with the worker's own writer: a picture that fits at its first quality keeps it, a dense picture
    that is over the limit is written at the first lower quality that fits, and a picture still over the limit at the lowest
    quality fails stage A as `mask_review_failed`. Where a step is needed the limit is patched to a size between the bodies
    the encoder actually makes, so the tests do not depend on how dense the noise encodes on a given Pillow.
    """

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.review = self.root / "review"
        for folder in mr.REVIEW_FOLDERS:
            (self.review / folder).mkdir(parents=True)

    def dense_pair(self, side):
        """A square of saturated per-channel noise, the worst content measured at these sizes: the masked copy and the original."""
        pixels = (np.random.default_rng(7).integers(0, 2, (side, side, 3), dtype=np.uint8) * 255).astype(np.uint8)
        masked, original = self.root / "masked.jpg", self.root / "original.jpg"
        Image.fromarray(pixels).save(masked, "JPEG", quality=95)
        Image.fromarray(pixels).save(original, "JPEG", quality=95)
        return masked, original

    @staticmethod
    def picture(original, long_side):
        """The unmasked picture the writer encodes for a whole-image box: the review original, reduced to `long_side`."""
        with Image.open(original) as opened:
            return mr._resized(opened.convert("RGB"), long_side)

    @staticmethod
    def body(image, quality):
        """The body Pillow writes for `image` at `quality`, with no metadata argument, as the writer writes it."""
        buffer = io.BytesIO()
        image.save(buffer, "JPEG", quality=quality)
        return buffer.getvalue()

    def write(self, masked, original):
        mr.write_derivatives(self.review, "photo_00000", masked, original, [{"index": 0, "kind": "masked", "box": [0.0, 0.0, 1.0, 1.0]}])

    def test_the_byte_limits_are_the_backends_and_the_steps_are_the_ones_the_contract_names(self):
        self.assertEqual(mr.ORIGINAL_BODY_LIMIT, 96 * 1024)
        self.assertEqual(mr.CROP_BODY_LIMIT, 64 * 1024)
        self.assertEqual(mr.BODY_STEP_DOWN, (60, 50, 40))

    def test_a_picture_that_fits_at_its_first_quality_keeps_that_quality(self):
        masked, original = self.dense_pair(320)
        self.write(masked, original)
        thumb_original = self.review / "thumb-original" / "photo_00000.jpg"
        # Dense content at 320 px is about 63.5 KiB at quality 70 (Pillow 11 and 12.3): under 96 KiB, so no step is taken.
        self.assertLess(os.path.getsize(thumb_original), mr.ORIGINAL_BODY_LIMIT)
        self.assertEqual(written_quantization(thumb_original), quantization_at(mr.ORIGINAL_QUALITY))
        with Image.open(thumb_original) as opened:
            self.assertEqual(max(opened.size), 320)
        # A dense crop at its limit of 256 px fits its 64 KiB at the crop quality too.
        masked, original = self.dense_pair(256)
        self.write(masked, original)
        crop = self.review / "crop" / "photo_00000.0.jpg"
        self.assertLess(os.path.getsize(crop), mr.CROP_BODY_LIMIT)
        self.assertEqual(written_quantization(crop), quantization_at(mr.CROP_QUALITY))

    def test_a_dense_original_over_its_limit_is_encoded_again_at_the_first_lower_quality_that_fits(self):
        masked, original = self.dense_pair(320)
        picture = self.picture(original, mr.ORIGINAL_LONG_SIDE)
        sizes = {quality: len(self.body(picture, quality)) for quality in (70, 60, 50, 40)}
        # The limit lies between the bodies at 60 and at 70: the first body within it is the one at 60, not 50 or 40.
        self.assertGreaterEqual(sizes[70] - sizes[60], 2, "the encoder must make a smaller body at 60 than at 70 for this content")
        limit = sizes[60] + (sizes[70] - sizes[60]) // 2
        self.assertTrue(sizes[60] <= limit < sizes[70])
        with mock.patch.object(mr, "ORIGINAL_BODY_LIMIT", limit):
            self.write(masked, original)
        thumb_original = self.review / "thumb-original" / "photo_00000.jpg"
        self.assertLessEqual(os.path.getsize(thumb_original), limit)
        self.assertEqual(written_quantization(thumb_original), quantization_at(60))
        with Image.open(thumb_original) as opened:
            self.assertEqual(max(opened.size), 320)  # the size is kept: only the quality steps down
        self.assertFalse(carries_metadata(thumb_original))

    def test_a_dense_crop_over_its_limit_is_encoded_again_at_the_first_lower_quality_that_fits(self):
        masked, original = self.dense_pair(256)
        picture = self.picture(original, mr.CROP_LONG_SIDE)
        sizes = {quality: len(self.body(picture, quality)) for quality in (80, 60, 50, 40)}
        self.assertGreaterEqual(sizes[80] - sizes[60], 2, "the encoder must make a smaller body at 60 than at 80 for this content")
        limit = sizes[60] + (sizes[80] - sizes[60]) // 2
        self.assertTrue(sizes[60] <= limit < sizes[80])
        with mock.patch.object(mr, "CROP_BODY_LIMIT", limit):
            self.write(masked, original)
        crop = self.review / "crop" / "photo_00000.0.jpg"
        self.assertLessEqual(os.path.getsize(crop), limit)
        self.assertEqual(written_quantization(crop), quantization_at(60))

    def test_a_picture_still_over_its_limit_at_the_lowest_quality_fails_stage_a_as_mask_review_failed(self):
        masked, original = self.dense_pair(320)
        picture = self.picture(original, mr.ORIGINAL_LONG_SIDE)
        limit = len(self.body(picture, 40)) - 1  # one byte short of the lowest step
        with self.subTest("thumb-original"), mock.patch.object(mr, "ORIGINAL_BODY_LIMIT", limit):
            with self.assertRaises(vp.WorkerError) as raised:
                self.write(masked, original)
            self.assertEqual(raised.exception.code, "mask_review_failed")
            self.assertEqual(raised.exception.status, 422)
            self.assertFalse((self.review / "thumb-original" / "photo_00000.jpg").exists(), "nothing over the limit is written")
        crop_picture = self.picture(original, mr.CROP_LONG_SIDE)
        crop_limit = len(self.body(crop_picture, 40)) - 1
        with self.subTest("crop"), mock.patch.object(mr, "CROP_BODY_LIMIT", crop_limit):
            with self.assertRaises(vp.WorkerError) as raised:
                self.write(masked, original)
            self.assertEqual(raised.exception.code, "mask_review_failed")
            self.assertFalse((self.review / "crop" / "photo_00000.0.jpg").exists(), "nothing over the limit is written")


def written_quantization(path):
    """The quantisation tables of a written JPEG, read back from the file."""
    with Image.open(path) as opened:
        return opened.quantization


class StageAWritesTheReviewSet(MaskReviewCase):
    def test_every_image_has_its_files_and_the_manifest_matches_the_masking(self):
        work, result = self.collect()
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        self.assertEqual(review["schema"], "kubus.mask-review-set/1")
        self.assertEqual(review["workerVersion"], "kubus-spatial-worker/14")
        self.assertEqual(review["workerVersion"], wv.WORKER_VERSION)  # the one constant /health and the records report
        self.assertEqual([image["name"] for image in review["images"]], [f"photo_{index:05d}" for index in range(30)])
        self.assertEqual(review["groups"], [{"names": [f"photo_{index:05d}.jpg" for index in range(30)], "sameCamera": False}])
        first = review["images"][0]
        self.assertEqual((first["input"], first["kind"], first["width"], first["height"]), ("photos/IMG_1.jpg", "photo", 640, 480))
        self.assertEqual([(region["index"], region["kind"]) for region in first["regions"]], [(0, "masked"), (1, "flagged")])
        left, top, right, bottom = mr.pixel_box(first["regions"][0]["box"], 640, 480)
        grown = fm.grow_box(MASKED, 640, 480)
        self.assertTrue(left <= grown[0] and top <= grown[1] and right >= grown[2] and bottom >= grown[3])
        for name in ("photo_00000", "photo_00029"):
            self.assertTrue((work / "review" / "original" / f"{name}.jpg").is_file())
            self.assertTrue((work / "review" / "thumb" / f"{name}.jpg").is_file())
            self.assertTrue((work / "review" / "thumb-original" / f"{name}.jpg").is_file())
            self.assertTrue((work / "review" / "crop" / f"{name}.0.jpg").is_file())
            self.assertTrue((work / "review" / "crop" / f"{name}.1.jpg").is_file())
            with Image.open(work / "dataset" / "images" / f"{name}.jpg") as dataset, Image.open(work / "review" / "original" / f"{name}.jpg") as original:
                self.assertEqual(original.size, dataset.size)
                self.assertEqual(original.info.get("exif") is not None, dataset.info.get("exif") is not None)
        with Image.open(work / "review" / "crop" / "photo_00000.0.jpg") as crop:
            self.assertLessEqual(max(crop.size), 256)
        with Image.open(work / "review" / "thumb" / "photo_00000.jpg") as thumb:
            self.assertLessEqual(max(thumb.size), 1024)
        self.assertEqual(result["masking"]["photos"], [1] * 30)

    def test_the_unmasked_pictures_are_as_small_as_the_decision_allows_and_carry_no_metadata(self):
        # A thumb-original is at most 320 px on the long side at quality 70, a crop at most 256 px at quality 80,
        # and neither carries the photograph's EXIF (make, model, focal length). The blurred thumbnail keeps its own size.
        work, _ = self.collect()
        self.assertTrue(carries_metadata(work / "review" / "original" / "photo_00000.jpg"), "the fixture's unmasked original has EXIF")
        for name in ("photo_00000", "photo_00029"):
            original = work / "review" / "thumb-original" / f"{name}.jpg"
            with Image.open(original) as opened:
                self.assertEqual(max(opened.size), 320)  # a 640 x 480 photograph reduced to the limit
                self.assertEqual(opened.quantization, quantization_at(70))
            self.assertFalse(carries_metadata(original))
        crop = work / "review" / "crop" / "photo_00000.0.jpg"  # the masked region's crop is 270 x 282 px: reduced to the limit
        with Image.open(crop) as opened:
            self.assertEqual(max(opened.size), 256)
            self.assertEqual(opened.quantization, quantization_at(80))
        self.assertFalse(carries_metadata(crop))
        # The flagged region's crop is 188 x 201 px, inside the limit: it is kept at its own size, and an enlarging writer would give 256.
        with Image.open(work / "review" / "crop" / "photo_00000.1.jpg") as opened:
            self.assertLess(max(opened.size), 256, "a crop smaller than its limit is not enlarged to the limit")
        with Image.open(work / "review" / "thumb" / "photo_00000.jpg") as thumb:
            self.assertEqual(thumb.quantization, quantization_at(80))

    def test_the_original_is_unmasked_while_the_dataset_copy_is_flat_inside_the_mask(self):
        work, _ = self.collect()
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        original = np.asarray(Image.open(work / "review" / "original" / "photo_00000.jpg").convert("RGB"))
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(inside(original[y0:y1, x0:x1]))
        self.assertTrue(is_flat(dataset[y0:y1, x0:x1]))

    def test_a_flagged_region_stays_unmasked_in_the_dataset_and_is_counted_for_a_look(self):
        work, result = self.collect()
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(inside(dataset[fy0:fy1, fx0:fx1]))
        self.assertEqual(masking_provenance(result["masking"])["photos"]["needsLook"]["images"], 30)
        self.assertGreater(flagged_images({"faceMasking": masking_provenance(result["masking"])}), 0)

    def test_the_review_thumbnail_blurs_the_flagged_region_as_well_as_the_masked_one(self):
        # The thumbnail is the "Blurred" view: every region is blurred there, whatever the artist decides about the flagged one.
        # The dataset copy leaves the flagged face clear, so the thumbnail must not be that copy there.
        work, _ = self.collect()
        mx0, my0, mx1, my1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        thumb = np.asarray(Image.open(work / "review" / "thumb" / "photo_00000.jpg").convert("RGB"))
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        original = np.asarray(Image.open(work / "review" / "original" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(inside(dataset[fy0:fy1, fx0:fx1]))  # the face is clear in the dataset copy
        self.assertTrue(inside(original[fy0:fy1, fx0:fx1]))  # and in the original
        self.assertTrue(is_flat(thumb[my0:my1, mx0:mx1]))  # the masked region, as before
        self.assertTrue(is_flat(thumb[fy0:fy1, fx0:fx1]))  # the flagged region, now blurred too
        fill = np.median(original[fy0:fy1, fx0:fx1].reshape(-1, 3), axis=0)  # the flat fill stage B would use for that box
        inner = np.median(thumb[fy0 + MARGIN:fy1 - MARGIN, fx0 + MARGIN:fx1 - MARGIN].reshape(-1, 3), axis=0)
        self.assertLess(float(np.abs(inner - fill).max()), 8)
        self.assertEqual(thumb.shape, dataset.shape)

    def test_frames_of_a_clip_are_listed_with_their_seconds_and_keep_their_originals(self):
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
        self.assertTrue((work / "review" / "original" / "video_00000.jpg").is_file())
        self.assertTrue((work / "review" / "crop" / "video_00000.1.jpg").is_file())
        with Image.open(work / "dataset" / "images" / "video_00000.jpg") as dataset, Image.open(work / "review" / "original" / "video_00000.jpg") as original:
            self.assertEqual(original.size, dataset.size)
        self.assertEqual(review["groups"][-1]["sameCamera"], True)
        dataset = np.asarray(Image.open(work / "dataset" / "images" / "video_00000.jpg").convert("RGB"))
        original = np.asarray(Image.open(work / "review" / "original" / "video_00000.jpg").convert("RGB"))
        x0, y0, x1, y1 = mr.pixel_box(first["regions"][0]["box"], 160, 120)
        self.assertTrue(is_flat(dataset[y0:y1, x0:x1]))
        self.assertTrue(inside(original[y0:y1, x0:x1]))

    def test_a_review_copy_that_cannot_be_written_stops_the_run_and_is_not_reported_as_unreadable(self):
        """A full disk while the unmasked copy is written is not a photo the decoder could not read. The run stops and the
        partial copy goes; before, the photo was dropped and the run then reported that no view was usable."""
        capture = self.capture(1)
        work = self.root / "work_full_disk"
        real_save = Image.Image.save

        def full_disk_for_originals(image, target, *args, **kwargs):
            if "original" in pathlib.Path(target).parts:
                pathlib.Path(target).write_bytes(b"partial")
                raise OSError(28, "No space left on device")
            return real_save(image, target, *args, **kwargs)

        with mock.patch.object(Image.Image, "save", full_disk_for_originals):
            with self.assertRaises(vp.WorkerError) as raised:
                ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                      convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        self.assertEqual(raised.exception.code, "mask_review_write_failed")
        self.assertFalse((work / "review" / "original" / "photo_00000.jpg").exists())

    def test_a_review_copy_that_fails_without_an_os_error_takes_its_photo_and_its_partial_copy_with_it(self):
        """An encoder error other than an OS error is an unreadable photo, as before, and its partial review copy goes with the
        dataset copy. Every file left under review/original is one the review manifest names, so nothing unnamed stays on the Node."""
        capture = self.capture(30)
        work = self.root / "work_partial_copy"
        real_save = Image.Image.save

        def partial_copy_then_encoder_error(image, target, *args, **kwargs):
            # Only the review copy is a file path; the encoder also writes to memory buffers, which pass through untouched.
            if isinstance(target, (str, os.PathLike)) and pathlib.Path(target).parent.name == "original" and pathlib.Path(target).name == "photo_00000.jpg":
                pathlib.Path(target).write_bytes(b"partial")
                raise ValueError("synthetic encoder failure")
            return real_save(image, target, *args, **kwargs)

        with mock.patch.object(Image.Image, "save", partial_copy_then_encoder_error):
            result = ss.prepare_source_set(FakeColmap(), capture, work, self.progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                           convert=fake_convert(first_n(10_000)), review_dir=work / "review")
        dropped = [item for item in result["inputs"] if item.get("reason") == "unreadable"]
        self.assertEqual(len(dropped), 1)
        self.assertFalse((work / "dataset" / "images" / "photo_00000.jpg").exists())
        self.assertFalse((work / "review" / "original" / "photo_00000.jpg").exists())
        manifest = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        names = {image["name"] for image in manifest["images"]}
        self.assertNotIn("photo_00000", names)
        self.assertEqual(len(names), 29)
        originals = {path.name for path in (work / "review" / "original").iterdir()}
        self.assertEqual(originals, {f"{name}.jpg" for name in names})

    def test_a_review_original_of_another_size_is_a_worker_fault_not_an_artist_error(self):
        masked, original = self.root / "masked.jpg", self.root / "original.jpg"
        Image.new("RGB", (10, 10)).save(masked, "JPEG")
        Image.new("RGB", (12, 12)).save(original, "JPEG")
        review = self.root / "review_fault"
        for folder in mr.REVIEW_FOLDERS:
            (review / folder).mkdir(parents=True)
        with self.assertRaises(vp.WorkerError) as raised:
            mr.write_derivatives(review, "photo_00000", masked, original, [])
        self.assertEqual((raised.exception.code, raised.exception.status), ("prepared_dataset_invalid", 500))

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
    def test_the_review_set_and_its_unmasked_photographs_are_the_worker_users_alone(self):
        work, _ = self.collect()
        review = work / "review"
        for directory in (review, *(review / folder for folder in mr.REVIEW_FOLDERS)):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700, directory)
        files = [path for path in review.rglob("*") if path.is_file()]
        self.assertIn(review / "original" / "photo_00000.jpg", files)
        for path in files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)


class StageBAppliesTheDecisions(MaskReviewCase):
    def shown_flagged_everywhere(self, names, **extra):
        """Every flagged region shown (so no image changes) unless `extra` gives an image its own decision."""
        decisions = {name: {"regions": {"1": "show"}} for name in names}
        decisions.update(extra)
        return decisions

    def names(self):
        return [f"photo_{index:05d}" for index in range(30)]

    def test_nothing_changed_copies_every_image_and_the_poses_and_runs_no_colmap(self):
        work, stage_a = self.collect()
        applied, out, runner = self.apply(work, self.shown_flagged_everywhere(self.names()))
        self.assertEqual(runner.calls, [])
        for name in self.names():
            self.assertEqual((out / "dataset" / "images" / f"{name}.jpg").read_bytes(), (work / "dataset" / "images" / f"{name}.jpg").read_bytes())
        for file in ("transforms.json", "sparse_pc.ply"):
            self.assertEqual((out / "dataset" / file).read_bytes(), (work / "dataset" / file).read_bytes())
        # Every flagged region is shown, and a region the artist keeps visible is a shown region whatever its kind.
        self.assertEqual(applied["maskReview"], {"schema": "kubus.mask-review/1", "decisionsSha256": "a" * 64, "reviewedImages": 30,
                                                 "shownRegions": 30, "addedMasks": 0, "excludedImages": 0})
        self.assertEqual(applied["sfm"], stage_a["sfm"])
        self.assertEqual(flagged_images({"faceMasking": applied["faceMasking"]}), 0)
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 30)
        self.assertEqual([entry for entry in applied["inputs"] if "faceReview" in entry], [])

    def test_the_inputs_have_one_shape_whether_or_not_the_poses_were_solved_again(self):
        work, _ = self.collect()
        unchanged, _, quiet = self.apply(work, self.shown_flagged_everywhere(self.names()))
        solved, _, busy = self.apply(work, self.shown_flagged_everywhere(self.names(), photo_00005={"exclude": True}))
        self.assertEqual((quiet.calls, bool(busy.calls)), ([], True))
        self.assertEqual([entry for entry in unchanged["inputs"] + solved["inputs"] if "faceReview" in entry], [])
        self.assertEqual({tuple(sorted(entry)) for entry in unchanged["inputs"]}, {tuple(sorted(entry)) for entry in solved["inputs"]})
        by_input = {entry["input"]: entry for entry in unchanged["inputs"]}
        for entry in solved["inputs"]:
            if entry["input"] != "photos/IMG_6.jpg":  # the one input the artist left out
                self.assertEqual(entry, by_input[entry["input"]])

    def test_a_shown_region_rebuilds_only_its_image_from_the_original_and_solves_the_poses_again(self):
        work, _ = self.collect()
        decisions = self.shown_flagged_everywhere(self.names(), photo_00003={"regions": {"0": "show", "1": "show"}})
        applied, out, runner = self.apply(work, decisions)
        self.assertTrue(runner.calls)
        self.assertEqual((out / "dataset" / "images" / "photo_00000.jpg").read_bytes(), (work / "dataset" / "images" / "photo_00000.jpg").read_bytes())
        self.assertNotEqual((out / "dataset" / "images" / "photo_00003.jpg").read_bytes(), (work / "dataset" / "images" / "photo_00003.jpg").read_bytes())
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        self.assertTrue(inside(np.asarray(Image.open(out / "dataset" / "images" / "photo_00003.jpg").convert("RGB"))[y0:y1, x0:x1]))
        # photo_00003's masked region and its flagged region, and the flagged region of each of the other 29 images.
        self.assertEqual(applied["maskReview"]["shownRegions"], 31)
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 29)
        self.assertEqual(applied["faceMasking"]["photos"]["imagesWithRegions"], 29)

    def test_a_flagged_region_masked_is_filled_flat_in_its_rebuilt_image(self):
        work, _ = self.collect()
        applied, out, _ = self.apply(work, self.shown_flagged_everywhere(self.names(), photo_00004={"regions": {"1": "mask"}}))
        fx0, fy0, fx1, fy1 = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, 640, 480), 640, 480), 640, 480)
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / "photo_00004.jpg").convert("RGB"))
        self.assertTrue(is_flat(rebuilt[fy0:fy1, fx0:fx1]))
        self.assertEqual(applied["maskReview"]["addedMasks"], 1)
        # The flagged regions of the other 29 images are shown; this image's flagged region is masked, not shown.
        self.assertEqual(applied["maskReview"]["shownRegions"], 29)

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

    def test_stage_b_never_runs_the_detector_and_unmasks_a_pixel_only_inside_a_region_the_artist_shows(self):
        """Stage B runs no detector. An unmasked pixel reaches its output only inside a region the artist shows: a shown region
        is the original, and every other pixel of every region is filled (a masked region kept masked, a flagged region masked).
        Outside every region the picture is the original, as stage A wrote it."""
        work, _ = self.collect()
        decisions = self.shown_flagged_everywhere(self.names(), photo_00003={"regions": {"0": "show", "1": "mask"}},
                                                  photo_00004={"regions": {"1": "mask"}})
        never = mock.Mock(side_effect=AssertionError("the detector and its pipelines must not run in stage B"))
        with mock.patch.multiple(fm.FaceMasker, __init__=never, detect=never, detect_detailed=never, find_regions=never, mask_array=never):
            with mock.patch.object(fm, "mask_frame_sequence", never), mock.patch.object(ss, "prepare_photo", never):
                _, out, _ = self.apply(work, decisions)
        originals = [path.read_bytes() for path in (work / "review" / "original").glob("*.jpg")]
        originals += [path.read_bytes() for path in (work / "review" / "thumb-original").glob("*.jpg")]
        self.assertFalse((out / "review").exists())
        self.assertFalse((out / "dataset" / "original").exists())
        for written in (out / "dataset" / "images").glob("*.jpg"):
            self.assertNotIn(written.read_bytes(), originals)
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, 640, 480), 640, 480), 640, 480)
        self.assertTrue(is_flat(np.asarray(Image.open(out / "dataset" / "images" / "photo_00004.jpg").convert("RGB"))[y0:y1, x0:x1]))
        # photo_00003: its masked region is shown, so that box is the original; its flagged region is masked, so that box is a fill.
        width, height = 640, 480
        shown = mr.pixel_box(mr.box_fraction(fm.grow_box(MASKED, width, height), width, height), width, height)
        filled = mr.pixel_box(mr.box_fraction(fm.grow_box(FLAGGED, width, height), width, height), width, height)
        original = np.asarray(Image.open(work / "review" / "original" / "photo_00003.jpg").convert("RGB")).astype(np.int16)
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / "photo_00003.jpg").convert("RGB")).astype(np.int16)
        sx0, sy0, sx1, sy1 = shown
        mx0, my0, mx1, my1 = filled
        self.assertLess(float(np.abs(rebuilt - original)[sy0:sy1, sx0:sx1].mean()), 4.0)
        self.assertTrue(is_flat(rebuilt[my0:my1, mx0:mx1]))
        # Outside both regions the rebuilt picture is the original (the same pixels, encoded once more).
        outside = np.ones((height, width), dtype=bool)
        outside[sy0:sy1, sx0:sx1] = False
        outside[my0:my1, mx0:mx1] = False
        self.assertLess(float(np.abs(rebuilt - original)[outside].mean()), 4.0)

    def test_the_provider_gate_refuses_stage_a_flags_and_accepts_the_reviewed_record(self):
        work, stage_a = self.collect()
        self.assertGreater(flagged_images({"faceMasking": masking_provenance(stage_a["masking"])}), 0)
        applied, _, _ = self.apply(work, self.shown_flagged_everywhere(self.names()))
        self.assertEqual(flagged_images({"faceMasking": applied["faceMasking"]}), 0)
        self.assertEqual(applied["faceMasking"]["photos"]["needsLook"], {"images": 0, "weakExcluded": 0, "largeBelowCertain": 0, "items": []})


class StageBForClips(MaskReviewCase):
    """Stage B for the frames of a clip: the same decisions, a frame rebuilt from its own original, the same checks."""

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
        ss.write_prepared_record(work / "dataset", {"workerVersion": "kubus-spatial-worker/14", "sfm": result["sfm"],
                                                    "inputs": result["inputs"], "faceMasking": masking_provenance(result["masking"])})
        return work

    def show_every_flag(self, work):
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        return {image["name"]: {"regions": {str(region["index"]): "show" for region in image["regions"] if region["kind"] == "flagged"}}
                for image in review["images"]}

    def test_frames_with_every_flag_shown_change_nothing_and_run_no_colmap(self):
        work = self.collect_clip("clip_shown")
        applied, out, runner = self.apply(work, self.show_every_flag(work))
        self.assertEqual(runner.calls, [])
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

    def test_a_frame_flag_masked_is_filled_flat_in_its_rebuilt_frame_and_the_poses_are_solved_again(self):
        work = self.collect_clip("clip_masked")
        decisions = self.show_every_flag(work)
        review = json.loads((work / "review" / "review.json").read_text(encoding="utf-8"))
        first = review["images"][0]
        flagged = next(region for region in first["regions"] if region["kind"] == "flagged")
        decisions[first["name"]] = {"regions": {str(flagged["index"]): "mask"}}
        applied, out, runner = self.apply(work, decisions)
        self.assertTrue(runner.calls)
        x0, y0, x1, y1 = mr.pixel_box(flagged["box"], first["width"], first["height"])
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / f"{first['name']}.jpg").convert("RGB"))
        self.assertTrue(is_flat(rebuilt[y0:y1, x0:x1]))
        self.assertEqual(applied["maskReview"]["addedMasks"], 1)
        self.assertEqual(applied["faceMasking"]["video"]["needsLook"]["images"], 0)

    @unittest.skipUnless(os.name == "posix", "file modes are a POSIX matter")
    def test_the_frames_and_their_crops_of_the_review_set_are_the_worker_users_alone(self):
        work = self.collect_clip("clip_modes")
        review = work / "review"
        self.assertTrue(list((review / "original").glob("video_*.jpg")))
        for directory in (review, *(review / folder for folder in mr.REVIEW_FOLDERS)):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700, directory)
        files = [path for path in review.rglob("*") if path.is_file()]
        self.assertTrue(any(path.parent.name == "crop" for path in files))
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
        self.assertEqual(runner.calls, [])  # every flagged region shown: nothing changed, so no COLMAP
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

    def test_a_masked_box_moved_onto_a_face_stage_a_left_unmasked_is_refused_before_anything_is_written(self):
        work, _ = self.collect()
        path = work / "review" / "review.json"
        review = json.loads(path.read_text(encoding="utf-8"))
        image = next(image for image in review["images"] if image["name"] == "photo_00003")
        masked = next(region for region in image["regions"] if region["kind"] == "masked")
        flagged = next(region for region in image["regions"] if region["kind"] == "flagged")
        masked["box"] = flagged["box"]  # the masked box now names the face stage A left unmasked
        path.write_text(json.dumps(review, sort_keys=True), encoding="utf-8")
        # The artist shows that region: stage B would rebuild photo_00003 from its original, unmasking that face.
        decisions = {**self.decide_shown(), "photo_00003": {"regions": {"0": "show", "1": "show"}}}
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, decisions)
        self.assertEqual(raised.exception.code, "prepared_dataset_invalid")
        self.assertFalse((self.root / "out_b" / "dataset").exists())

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

    def test_overlapping_fills_are_each_checked_on_the_pixels_only_their_own_box_covers(self):
        overlap = (150, 150, 260, 260)  # overlaps MASKED: the later fill shows where the two meet
        names = [f"photo_{index:05d}" for index in range(30)]
        work, _ = self.collect(capture=self.gradient_capture(), masker=FlaggingMasker([MASKED, overlap], [FLAGGED]))
        decisions = {name: {"regions": {"2": "show"}} for name in names}
        decisions["photo_00000"] = {"regions": {"0": "show", "2": "show"}}  # MASKED lifted; the overlapping fill stays
        applied, out, runner = self.apply(work, decisions)
        self.assertTrue(runner.calls)  # photo_00000 was rebuilt, and the run went on past the check
        self.assertEqual(applied["faceMasking"]["photos"]["regions"], 59)  # 29 images with two fills, and one with the second
        x0, y0, x1, y1 = mr.pixel_box(mr.box_fraction(fm.grow_box(overlap, 640, 480), 640, 480), 640, 480)
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / "photo_00000.jpg").convert("RGB"))
        self.assertTrue(is_flat(rebuilt[y0:y1, x0:x1]))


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


class FillsAreCovered(MaskReviewCase):
    """The check that every fill stage A put in its copy is named by a masked box of the review (`fills_are_covered`)."""

    def pair(self, fills):
        """The review's unmasked original (a texture) and stage A's copy of it, with each (box, colour) filled in order."""
        texture = np.random.default_rng(3).integers(0, 256, (200, 200, 3), dtype=np.uint8)
        copy = texture.copy()
        for (x0, y0, x1, y1), colour in fills:
            copy[y0:y1, x0:x1] = colour
        original, source = self.root / "original.jpg", self.root / "copy.jpg"
        Image.fromarray(texture).save(original, "JPEG", quality=95)
        Image.fromarray(copy).save(source, "JPEG", quality=95)
        return original, source

    @staticmethod
    def fractions(boxes):
        return [mr.box_fraction(box, 200, 200) for box in boxes]

    def test_a_fill_its_box_names_is_covered(self):
        box = (40, 40, 140, 140)
        original, source = self.pair([(box, (40, 90, 160))])
        self.assertTrue(mr.fills_are_covered(original, source, self.fractions([box]), 200, 200))

    def test_nothing_filled_needs_no_box(self):
        original, source = self.pair([])
        self.assertTrue(mr.fills_are_covered(original, source, [], 200, 200))

    def test_a_fill_no_box_names_is_not_covered(self):
        original, source = self.pair([((40, 40, 140, 140), (40, 90, 160))])
        self.assertFalse(mr.fills_are_covered(original, source, self.fractions([(0, 0, 20, 20)]), 200, 200))

    def test_a_box_moved_off_a_fill_by_more_than_the_margin_leaves_part_of_it_uncovered(self):
        # The fill's left strip is twelve pixels from the moved box: the box covers the fill only within the margin.
        box, moved = (40, 40, 140, 140), (52, 40, 152, 140)
        original, source = self.pair([(box, (40, 90, 160))])
        self.assertFalse(mr.fills_are_covered(original, source, self.fractions([moved]), 200, 200))

    def test_a_box_moved_off_a_fill_by_less_than_the_margin_still_covers_it(self):
        box, moved = (40, 40, 140, 140), (43, 40, 143, 140)
        original, source = self.pair([(box, (40, 90, 160))])
        self.assertTrue(mr.fills_are_covered(original, source, self.fractions([moved]), 200, 200))

    def test_the_margin_stays_narrower_than_the_maskers_grown_pad(self):
        # The review's boxes are the masker's grown boxes, which reach MIN_PAD_PIXELS beyond the detected face.
        self.assertLess(mr.COVER_MARGIN, fm.MIN_PAD_PIXELS)

    def test_a_copy_or_original_of_another_size_is_not_covered(self):
        original, source = self.pair([((40, 40, 140, 140), (40, 90, 160))])
        self.assertFalse(mr.fills_are_covered(original, source, self.fractions([(40, 40, 140, 140)]), 100, 100))


class StageBCoversEveryFill(MaskReviewCase):
    """A box moved off a face stage A filled, onto a flat wall, lies on a fill and so passes `_check_fills`; the rebuild
    would then write the face unmasked. `_check_covered` refuses it, and the honest review of the same capture is rebuilt."""

    def wall_capture(self):
        """Photographs with a flat wall, and a textured face where the masker's box is, which stage A fills."""
        capture = self.root / "wall"
        (capture / "photos").mkdir(parents=True)
        x0, y0, x1, y1 = MASKED
        for index in range(30):
            pixels = np.full((480, 640, 3), 200, dtype=np.uint8)
            pixels[y0:y1, x0:x1] = np.random.default_rng(index).integers(0, 256, (y1 - y0, x1 - x0, 3), dtype=np.uint8)
            Image.fromarray(pixels).save(capture / "photos" / f"IMG_{index + 1}.jpg", quality=95)
        return capture

    def decisions(self):
        """Every flagged region shown, and the flagged region of photo_00003 masked: that makes photo_00003 a rebuilt image."""
        names = [f"photo_{index:05d}" for index in range(30)]
        decisions = {name: {"regions": {"1": "show"}} for name in names}
        decisions["photo_00003"] = {"regions": {"1": "mask"}}
        return decisions

    def test_a_masked_box_moved_off_a_fill_onto_a_flat_wall_is_refused_before_anything_is_written(self):
        work, _ = self.collect(capture=self.wall_capture(), masker=FlaggingMasker([MASKED], [FLAGGED]))
        path = work / "review" / "review.json"
        review = json.loads(path.read_text(encoding="utf-8"))
        image = next(image for image in review["images"] if image["name"] == "photo_00003")
        masked = next(region for region in image["regions"] if region["kind"] == "masked")
        masked["box"] = mr.box_fraction((400, 300, 590, 450), 640, 480)  # flat wall in stage A's copy: passes _check_fills
        path.write_text(json.dumps(review, sort_keys=True), encoding="utf-8")
        with self.assertRaises(vp.WorkerError) as raised:
            self.apply(work, self.decisions())
        self.assertEqual((raised.exception.code, raised.exception.status), ("prepared_dataset_invalid", 422))
        self.assertIn("does not name", raised.exception.message)  # refused by the coverage check, not the flat-fill check
        self.assertFalse((self.root / "out_b" / "dataset").exists())

    def test_the_honest_review_of_the_same_capture_is_rebuilt_and_its_face_stays_masked(self):
        work, _ = self.collect(capture=self.wall_capture(), masker=FlaggingMasker([MASKED], [FLAGGED]))
        applied, out, runner = self.apply(work, self.decisions())
        self.assertTrue(runner.calls)  # photo_00003 changed, so the poses were solved again
        self.assertEqual(applied["maskReview"]["addedMasks"], 1)
        x0, y0, x1, y1 = MASKED
        rebuilt = np.asarray(Image.open(out / "dataset" / "images" / "photo_00003.jpg").convert("RGB"))
        self.assertTrue(is_flat(rebuilt[y0:y1, x0:x1]))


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
        (review / "original").mkdir(parents=True)
        (review / "review.json").write_bytes(body)
        (review / "original" / "photo_00000.jpg").write_bytes(b"unmasked pixels")
        return review

    def records(self):
        return list((self.root / "holds").glob("*.json"))

    def test_a_held_set_survives_until_the_hold_runs_out_and_is_then_removed_with_its_record(self):
        review = self.review_set()
        self.holds.hold(self.JOB, review)
        self.clock[0] += 99
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((review / "original" / "photo_00000.jpg").is_file())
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
        self.assertTrue((review / "original" / "photo_00000.jpg").is_file())
        self.assertEqual(self.records(), [])

    def test_a_record_that_names_a_path_outside_the_shared_runtime_removes_nothing(self):
        outside = self.root / "elsewhere" / "review"
        (outside / "original").mkdir(parents=True)
        (outside / "review.json").write_bytes(b"{}")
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
        (review / "original").mkdir(parents=True)
        (review / "original" / "photo_00000.jpg").write_bytes(b"unmasked pixels")
        self.holds.begin(self.JOB, review)  # the collect runs in this process: its set is not due, whatever the clock says
        self.clock[0] += 10_000
        self.assertEqual(self.holds.sweep(), 0)
        self.assertTrue((review / "original" / "photo_00000.jpg").is_file())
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
