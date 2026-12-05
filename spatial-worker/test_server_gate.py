"""The server's wiring of the token check and the provider-side face refusal. Needs the worker image (torch, FastAPI)."""
import base64
import hashlib
import hmac
import importlib.util
import json
import pathlib
import tempfile
import time
import unittest

HAVE_SERVER = all(importlib.util.find_spec(name) for name in ("torch", "fastapi"))
JOB = "11111111-1111-4111-8111-111111111111"
TYPE = "spatial.reconstruct"
SECRET = b"k" * 32


def token(secret=SECRET, **overrides):
    now = int(time.time())
    claims = {"v": 2, "jobId": JOB, "type": TYPE, "purpose": "process", "iat": now, "exp": now + 90, "nonce": "nonce-" + str(time.monotonic_ns()),
              "capture": "/var/lib/kubus-node/a", "output": "/var/lib/kubus-node/b", "mode": "prepared", "mask": ""}
    claims.update(overrides)
    raw = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    mac = base64.urlsafe_b64encode(hmac.new(secret, raw.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    return f"{raw}.{mac}"


@unittest.skipUnless(HAVE_SERVER, "needs torch and FastAPI (the worker image)")
class ServerGateTests(unittest.TestCase):
    def setUp(self):
        import server
        from fastapi import HTTPException

        self.server, self.http = server, HTTPException
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        key = pathlib.Path(self.temp.name) / "worker-auth.key"
        key.write_bytes(SECRET)
        previous = server.WORKER_AUTH_KEY_PATH
        server.WORKER_AUTH_KEY_PATH = str(key)
        self.addCleanup(setattr, server, "WORKER_AUTH_KEY_PATH", previous)
        server.TOKEN_NONCES.seen.clear()
        self.request = server.ProcessRequest(jobId=JOB, type=TYPE, workerInstanceId="w", captureDirectory="/var/lib/kubus-node/a",
                                             outputDirectory="/var/lib/kubus-node/b", input={"mode": "prepared"})

    def test_a_bound_token_works_once_and_not_for_other_paths_or_the_other_endpoint(self):
        self.server.authorize_worker(token(), self.request, "process")
        replay = token(nonce="nonce-fixed-1")
        self.server.authorize_worker(replay, self.request, "process")
        with self.assertRaises(self.http) as raised:
            self.server.authorize_worker(replay, self.request, "process")
        self.assertEqual(raised.exception.status_code, 401)
        other = self.request.model_copy(update={"outputDirectory": "/var/lib/kubus-node/elsewhere"})
        with self.assertRaises(self.http):
            self.server.authorize_worker(token(), other, "process")
        with self.assertRaises(self.http):
            self.server.authorize_worker(token(), self.request, "cancel")

    def test_a_missing_token_is_authorization_required(self):
        with self.assertRaises(self.http) as raised:
            self.server.authorize_worker(None, self.request, "process")
        self.assertEqual(raised.exception.detail, "worker_authorization_required")

    def test_a_prepared_record_with_flagged_images_is_refused_before_training(self):
        import video_pipeline as vp

        look = lambda **fields: {"needsLook": {"images": 0, "weakExcluded": 0, "largeBelowCertain": 0, "items": [], **fields}}
        self.server.require_no_face_review({"faceMasking": {"photos": look()}})
        for record in ({"faceMasking": {"photos": look(images=1, largeBelowCertain=1, items=[{"image": 7}])}}, {}, {"faceMasking": None}):
            with self.subTest(record=record):
                with self.assertRaises(vp.WorkerError) as raised:
                    self.server.require_no_face_review(record)
                self.assertEqual(raised.exception.code, "provider_face_review_required")

    def test_staged_frames_publish_only_the_blurred_variant(self):
        import hashlib
        from unittest import mock
        from PIL import Image, ImageDraw

        dataset = pathlib.Path(self.temp.name) / "dataset"
        capture = pathlib.Path(self.temp.name) / "capture"
        output = pathlib.Path(self.temp.name) / "output"
        source_dir = dataset / ".face-source"
        source_dir.mkdir(parents=True)
        (capture / "rgb").mkdir(parents=True)
        original_image = Image.new("RGB", (100, 80), (220, 210, 190))
        ImageDraw.Draw(original_image).ellipse((25, 10, 70, 65), fill=(240, 150, 100))
        original = capture / "rgb" / "frame.jpg"
        original_image.save(original, "JPEG", quality=95)
        staged = source_dir / "frame_00000.jpg"
        staged.write_bytes(original.read_bytes())
        (dataset / "transforms.json").write_text(json.dumps({"frames": [{"file_path": ".face-source/frame_00000.jpg", "transform_matrix": []}]}), encoding="utf-8")
        before = original.read_bytes()

        def fake_mask_directory(source, blurred):
            blurred.mkdir(parents=True)
            with Image.open(next(source.glob("*.jpg"))) as opened:
                result = opened.convert("RGB")
            ImageDraw.Draw(result).rectangle((20, 5, 75, 70), fill=(100, 100, 100))
            target = blurred / "frame_00000.jpg"
            result.save(target, "JPEG", quality=95)
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
            report = {
                "schema": "kubus.face-masking/1",
                "detector": {"name": "synthetic-test", "model": "shapes", "weightsSha256": "a" * 64, "scoreThreshold": 0.4, "licence": "MIT"},
                "images": [{"sha256": digest, "regions": 1}],
            }
            (blurred / self.server.REPORT_NAME).write_text(json.dumps(report), encoding="utf-8")
            return report

        with mock.patch.object(self.server, "mask_directory", side_effect=fake_mask_directory):
            summary = self.server.mask_staged_frame_dataset(dataset, output)

        transforms = json.loads((dataset / "transforms.json").read_text(encoding="utf-8"))
        self.assertEqual(transforms["frames"][0]["file_path"], "images/frame_00000.jpg")
        self.assertFalse((dataset / ".face-source").exists())
        self.assertFalse((dataset / ".face-blurred").exists())
        self.assertTrue((dataset / "images" / "frame_00000.jpg").is_file())
        self.assertFalse((dataset / "images" / "frame_00000.jpg").read_bytes() == before)
        self.assertEqual(original.read_bytes(), before)
        self.assertTrue((output / "face-masking-frames.json").is_file())
        self.assertEqual(summary["images"], 1)
        self.assertEqual(summary["faceMasking"]["photos"]["images"], 1)
        self.assertEqual([frame["file_path"] for frame in transforms["frames"]], ["images/frame_00000.jpg"])
        self.assertEqual(sorted(path.name for path in (dataset / "images").iterdir()), ["frame_00000.jpg"])

    # The Node's cleanup depends on this exact stale-instance contract (src/jobs/jobCleanup.ts): a cancel naming an
    # instance that is not this process is refused with 409 worker_instance_changed, /health reports the current
    # instance id with cleanupProtocol 1, and a cancel naming the current instance returns a receipt that carries it.
    def cancel_request(self, instance):
        return self.server.JobRequest(jobId=JOB, type=TYPE, workerInstanceId=instance)

    def test_a_cancel_for_another_instance_is_refused_409_worker_instance_changed(self):
        import asyncio

        stale = self.cancel_request("an-instance-that-has-gone")
        with self.assertRaises(self.http) as raised:
            asyncio.run(self.server.cancel(stale, token(purpose="cancel")))
        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail, "worker_instance_changed")

    def test_a_cancel_for_this_instance_returns_a_quiescent_receipt_carrying_the_instance_id(self):
        import asyncio
        from job_control import JobControl

        previous = self.server.control
        self.server.control = JobControl(str(pathlib.Path(self.temp.name) / "control"))
        self.addCleanup(setattr, self.server, "control", previous)
        receipt = asyncio.run(self.server.cancel(self.cancel_request(self.server.WORKER_INSTANCE_ID), token(purpose="cancel")))
        self.assertEqual(receipt, {"jobId": JOB, "quiescent": True, "cleanupProtocol": 1, "workerInstanceId": self.server.WORKER_INSTANCE_ID})

    def fake_control(self, events, unreaped=()):
        class Fake:
            pass

        fake = Fake()
        fake.unreaped = list(unreaped)
        fake.reap_orphans = lambda: events.append("reap")
        fake.finish_pending_hand_backs = lambda: events.append("finish")
        fake.pend_hand_back = lambda job, directory: events.append(("pend", job, directory))
        fake.settle_hand_back = lambda job, directory: events.append(("settle", job, directory))
        return fake

    def test_start_up_recovery_reaps_orphans_before_it_hands_trees_back(self):
        events = []
        self.assertIs(self.server.recover_after_restart(self.fake_control(events)), True)
        self.assertEqual(events, ["reap", "finish"])
        self.assertIs(self.server.recover_after_restart(self.fake_control([], unreaped=["x.owner"])), False)

    def test_the_module_runs_start_up_recovery_on_its_own_control_before_serving(self):
        source = pathlib.Path(self.server.__file__).read_text(encoding="utf-8")
        self.assertIn("REAPS_ORPHANS = recover_after_restart(control)", source)

    def test_a_job_is_recorded_for_hand_back_before_it_runs_and_settled_after_whatever_its_outcome(self):
        for outcome in ("returns", "raises"):
            events = []
            previous = (self.server.control, self.server.run_reconstruction)
            self.server.control = self.fake_control(events)

            def run(request, events=events, outcome=outcome):
                events.append("run")
                if outcome == "raises":
                    raise RuntimeError("worker failed")
                return {"ok": True}

            self.server.run_reconstruction = run
            try:
                if outcome == "raises":
                    with self.assertRaises(RuntimeError):
                        self.server.process_owned(self.request)
                else:
                    self.server.process_owned(self.request)
            finally:
                self.server.control, self.server.run_reconstruction = previous
            directory = self.request.outputDirectory
            self.assertEqual(events, [("pend", JOB, directory), "run", ("settle", JOB, directory)], outcome)

    def test_a_job_outside_the_shared_runtime_is_rejected_without_a_record_or_a_hand_back(self):
        events = []
        previous = (self.server.control, self.server.run_reconstruction)
        self.server.control = self.fake_control(events)
        self.server.run_reconstruction = lambda request: events.append("run")
        escaped = self.request.model_copy(update={"outputDirectory": "/var/lib/kubus-node/../../etc"})
        try:
            self.server.process_owned(escaped)
        finally:
            self.server.control, self.server.run_reconstruction = previous
        self.assertEqual(events, ["run"])

    def test_the_recorded_directory_is_the_resolved_path_inside_the_shared_runtime(self):
        events = []
        previous = (self.server.control, self.server.run_reconstruction)
        self.server.control = self.fake_control(events)
        self.server.run_reconstruction = lambda request: events.append("run")
        dotted = self.request.model_copy(update={"outputDirectory": "/var/lib/kubus-node/x/../b"})
        try:
            self.server.process_owned(dotted)
        finally:
            self.server.control, self.server.run_reconstruction = previous
        resolved = str(pathlib.Path("/var/lib/kubus-node/b").resolve())
        self.assertEqual(events, [("pend", JOB, resolved), "run", ("settle", JOB, resolved)])

    def test_the_replay_at_start_is_confined_to_the_shared_runtime(self):
        self.assertEqual(self.server.control.tree_root, self.server.SHARED_ROOT)

    def test_health_reports_the_cleanup_protocol_and_the_current_instance_id(self):
        previous = self.server.gpu_info
        self.server.gpu_info = lambda: {"available": False}
        self.addCleanup(setattr, self.server, "gpu_info", previous)
        health = self.server.health()
        self.assertEqual(health["cleanupProtocol"], 1)
        self.assertEqual(health["workerInstanceId"], self.server.WORKER_INSTANCE_ID)
        self.assertRegex(health["workerInstanceId"], r"^[0-9a-f-]{36}$")
        # The Node infers "the replaced worker's processes are gone" only from a worker that promises this.
        self.assertIs(health["reapsOrphans"], True)

    def test_health_withholds_the_orphan_promise_when_an_earlier_group_could_not_be_ended(self):
        previous = (self.server.gpu_info, self.server.REAPS_ORPHANS)
        self.server.gpu_info = lambda: {"available": False}
        self.server.REAPS_ORPHANS = False
        self.addCleanup(lambda: (setattr(self.server, "gpu_info", previous[0]), setattr(self.server, "REAPS_ORPHANS", previous[1])))
        self.assertIs(self.server.health()["reapsOrphans"], False)

    def test_health_advertises_the_mask_review_and_its_input_mode(self):
        previous = self.server.gpu_info
        self.server.gpu_info = lambda: {"available": True, "name": "test"}
        self.addCleanup(setattr, self.server, "gpu_info", previous)
        health = self.server.health()
        self.assertEqual(health["version"], self.server.WORKER_VERSION)
        self.assertEqual(health["maskReview"], 1)
        self.assertIn("reviewed_set", health["inputModes"])
        self.assertIn("source_set", health["inputModes"])

    def test_the_review_request_must_be_the_one_the_token_names(self):
        collect = self.request.model_copy(update={"input": {"mode": "source_set", "maskReview": "collect"}})
        plain = self.request.model_copy(update={"input": {"mode": "source_set"}})
        # The Node names the review request in the `review` claim; a token with the claim under another name binds nothing.
        self.server.authorize_worker(token(mode="source_set", review="collect"), collect, "process")
        with self.assertRaises(self.http) as raised:
            self.server.authorize_worker(token(mode="source_set"), collect, "process")
        self.assertEqual(raised.exception.status_code, 401)
        with self.assertRaises(self.http) as raised:
            self.server.authorize_worker(token(mode="source_set", review="collect"), plain, "process")
        self.assertEqual(raised.exception.status_code, 401)

    def test_a_review_request_is_refused_outside_source_set_and_for_unknown_values(self):
        from unittest import mock

        from video_pipeline import WorkerError

        # Refused before anything is created on disk: the CUDA check is patched so the mode and review checks are reached.
        with mock.patch.object(self.server.torch.cuda, "is_available", return_value=True):
            for input_ in ({"mode": "prepared", "maskReview": "collect"}, {"mode": "source_set", "maskReview": "yes"},
                           {"mode": "reviewed_set", "maskReview": "collect"}):
                with self.subTest(input=input_):
                    request = self.request.model_copy(update={"input": input_})
                    with self.assertRaises(WorkerError) as raised:
                        self.server.run_reconstruction(request)
                    self.assertEqual(raised.exception.code, "mask_review_invalid")

    def test_the_photos_response_is_counts_of_the_masking_and_never_a_box(self):
        """The photos mode's result is provenance the Node keeps: the masking counts, never where a face is."""
        import json
        import subprocess
        from unittest import mock

        import photo_pipeline as pp
        from test_mask_review import FLAGGED, MASKED, FlaggingMasker
        from test_photo_pipeline import FakeColmap, fake_convert, first_n, write_jpeg

        root = pathlib.Path(self.temp.name) / "shared"
        capture, output = root / "capture", root / "output"
        (capture / "photos").mkdir(parents=True)
        for index in range(30):
            write_jpeg(capture / "photos" / f"IMG_{index + 1}.jpg", seed=index)
        real_prepare = pp.prepare_photo_dataset

        def prepare(runner, capture_dir, work, progress, **kwargs):
            # The real pipeline with the fake masker and COLMAP; the server's own masker and runner are not used.
            return real_prepare(FakeColmap(), capture_dir, work, progress, convert=fake_convert(first_n(10_000)),
                                masker=FlaggingMasker([MASKED], [FLAGGED]), **kwargs)

        class Control:
            """Training and export write what the server reads back; nothing else runs."""

            def run(self, job, command, timeout=None):
                if command[0] == "ns-train":
                    (output / "training" / "run").mkdir(parents=True, exist_ok=True)
                    (output / "training" / "run" / "config.yml").write_text("", encoding="utf-8")
                if command[0] == "ns-export":
                    (output / "export").mkdir(parents=True, exist_ok=True)
                    (output / "export" / "splat.ply").write_bytes(b"ply\nend_header\n")
                return subprocess.CompletedProcess(command, 0, "", "")

        request = self.request.model_copy(update={
            "captureDirectory": str(capture), "outputDirectory": str(output),
            "input": {"mode": "photos", "maskFaces": {"photos": True}},
        })
        previous = self.server.control
        self.addCleanup(setattr, self.server, "control", previous)
        self.server.control = Control()
        with mock.patch.object(self.server, "SHARED_ROOT", root.resolve()), \
                mock.patch.object(self.server.torch.cuda, "is_available", return_value=True), \
                mock.patch.object(self.server, "prepare_photo_dataset", prepare):
            result = self.server.run_reconstruction(request)
        text = json.dumps(result)
        self.assertNotIn('"filled"', text)
        self.assertNotIn('"flagged"', text)
        self.assertEqual(result["provenance"]["photos"]["maskedReview"][0], {"weakExcluded": 0, "largeBelowCertain": 1})
        self.assertEqual(result["provenance"]["faceMasking"]["photos"]["needsLook"]["images"], 30)

    def test_a_collect_that_does_not_finish_leaves_no_unmasked_review_set(self):
        from unittest import mock

        import source_set as ss
        import video_pipeline as vp
        from test_mask_review import FLAGGED, MASKED, FlaggingMasker
        from test_photo_pipeline import FakeColmap, fake_convert, first_n, write_jpeg

        root = pathlib.Path(self.temp.name) / "collect"
        capture, output = root / "capture", root / "output"
        (capture / "photos").mkdir(parents=True)
        for index in range(30):
            write_jpeg(capture / "photos" / f"IMG_{index + 1}.jpg", seed=index)
        real_prepare = ss.prepare_source_set

        def collecting(colmap):
            # The real stage A with the fake masker and the fake COLMAP, so the detector's weights are not needed.
            def prepare(runner, capture_dir, work, progress, mask=True, review_dir=None):
                return real_prepare(colmap, capture_dir, work, progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                    convert=fake_convert(first_n(10_000)), mask=mask, review_dir=review_dir)
            return prepare

        progress = lambda stage, detail: None
        # Pose solving fails after the blurred review artifacts are written: the review set must not stay on this host.
        with mock.patch.object(self.server, "prepare_source_set", collecting(FakeColmap(fail_stage="exhaustive_matcher"))):
            with self.assertRaises(vp.WorkerError) as raised:
                self.server.prepare_only(None, capture, output, progress, mask=True, review_dir=output / "review")
        self.assertEqual(raised.exception.code, "sfm_failed")
        self.assertFalse((output / "review").exists())
        # A finished collect keeps its review set for the Node to take.
        with mock.patch.object(self.server, "prepare_source_set", collecting(FakeColmap())):
            self.server.prepare_only(None, capture, output, progress, mask=True, review_dir=output / "review")
        self.assertTrue((output / "review" / "review.json").is_file())
        self.assertTrue((output / "review" / "thumb" / "photo_00000.jpg").is_file())

    def test_a_source_set_without_face_masking_is_refused_before_any_work_starts(self):
        from unittest import mock

        from video_pipeline import WorkerError

        root = pathlib.Path(self.temp.name) / "shared"
        request = self.request.model_copy(update={
            "captureDirectory": str(root / "capture"), "outputDirectory": str(root / "output"),
            "input": {"mode": "source_set"},  # no maskFaces: nothing would be masked
        })
        with mock.patch.object(self.server, "SHARED_ROOT", root.resolve()), \
                mock.patch.object(self.server.torch.cuda, "is_available", return_value=True), \
                mock.patch.object(self.server, "prepare_only", side_effect=AssertionError("an unmasked source set was prepared")):
            with self.assertRaises(WorkerError) as raised:
                self.server.run_reconstruction(request)
        self.assertEqual(raised.exception.code, "face_masking_required")

    def test_a_review_collect_without_face_masking_is_refused_before_any_work_starts(self):
        from unittest import mock

        from video_pipeline import WorkerError

        root = pathlib.Path(self.temp.name) / "shared-review"
        request = self.request.model_copy(update={
            "captureDirectory": str(root / "capture"), "outputDirectory": str(root / "output"),
            "input": {"mode": "source_set", "maskReview": "collect"},
        })
        with mock.patch.object(self.server, "SHARED_ROOT", root.resolve()), \
                mock.patch.object(self.server.torch.cuda, "is_available", return_value=True), \
                mock.patch.object(self.server, "prepare_only", side_effect=AssertionError("a review set without masking was collected")):
            with self.assertRaises(WorkerError) as raised:
                self.server.run_reconstruction(request)
        self.assertEqual(raised.exception.code, "face_masking_required")

    def server_collect(self, root, holds):
        """Stage A through the server's own run_reconstruction; the fake masker and COLMAP stand in for the real ones."""
        import subprocess
        from unittest import mock

        import source_set as ss
        from test_mask_review import FLAGGED, MASKED, FlaggingMasker
        from test_photo_pipeline import FakeColmap, fake_convert, first_n, write_jpeg

        capture, output = root / "capture", root / "output"
        (capture / "photos").mkdir(parents=True)
        for index in range(30):
            write_jpeg(capture / "photos" / f"IMG_{index + 1}.jpg", seed=index)
        real_prepare = ss.prepare_source_set

        def prepare(runner, capture_dir, work, progress, mask=True, review_dir=None):
            return real_prepare(FakeColmap(), capture_dir, work, progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                convert=fake_convert(first_n(10_000)), mask=mask, review_dir=review_dir)

        real_apply = ss.apply_reviewed_set

        def apply(runner, capture_dir, work, progress):
            return real_apply(runner, capture_dir, work, progress, convert=fake_convert(first_n(10_000)))

        colmap = FakeColmap()

        class QuietControl:
            def run(self, job, command, timeout=None):
                if command and command[0] == "colmap":
                    return colmap(command, timeout)
                return subprocess.CompletedProcess(command, 0, "", "")

        request = self.request.model_copy(update={
            "captureDirectory": str(capture), "outputDirectory": str(output),
            "input": {"mode": "source_set", "maskReview": "collect", "maskFaces": {"photos": True}},
        })
        previous = self.server.control
        self.addCleanup(setattr, self.server, "control", previous)
        self.server.control = QuietControl()
        patches = (
            mock.patch.object(self.server, "SHARED_ROOT", root.resolve()),
            mock.patch.object(self.server.torch.cuda, "is_available", return_value=True),
            mock.patch.object(self.server, "prepare_source_set", prepare),
            mock.patch.object(self.server, "apply_reviewed_set", apply),
            mock.patch.object(self.server, "REVIEW_HOLDS", holds),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        return self.server.run_reconstruction(request), output

    def test_a_finished_collect_is_held_and_the_sweep_removes_it_when_the_node_never_takes_it(self):
        root = pathlib.Path(self.temp.name) / "held"
        clock = [1000.0]
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100, clock=lambda: clock[0])
        result, output = self.server_collect(root, holds)
        self.assertIn("prepared", result)
        self.assertTrue((root / "holds" / f"{JOB}.json").is_file())
        self.assertTrue((output / "review" / "thumb" / "photo_00000.jpg").is_file())
        clock[0] += 100
        self.assertEqual(holds.sweep(), 1)
        self.assertFalse((output / "review").exists())
        self.assertTrue((output / "dataset" / "transforms.json").is_file())

    def test_the_collect_and_the_reviewed_set_run_end_to_end_through_the_server(self):
        """Stage A's collect, the Node's move of its sets, then stage B's reviewed_set, all through run_reconstruction.

        The record stage B writes carries maskReview, the provider gate accepts it, and the gate still refuses stage A's
        flagged record. The Node's move also leaves nothing for the sweep to remove.
        """
        import shutil
        from unittest import mock

        from source_set import read_prepared_record

        root = pathlib.Path(self.temp.name) / "end_to_end"
        clock = [1000.0]
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100, clock=lambda: clock[0])
        self.server_collect(root, holds)
        output = root / "output"
        stage_a = read_prepared_record(output / "dataset")
        # The Node moves stage A's dataset and review set into the attempt, and writes the artist's decisions beside them.
        attempt = root / "attempt"
        attempt.mkdir()
        shutil.move(str(output / "dataset"), str(attempt / "dataset"))
        shutil.move(str(output / "review"), str(attempt / "review"))
        decisions = {f"photo_{index:05d}": {"regions": {"1": "show"}} for index in range(30)}
        (attempt / "apply.json").write_text(json.dumps({"schema": "kubus.mask-review-apply/1", "decisionsSha256": "a" * 64, "images": decisions}), encoding="utf-8")
        request = self.request.model_copy(update={
            "captureDirectory": str(attempt), "outputDirectory": str(root / "output_b"), "input": {"mode": "reviewed_set"},
        })
        patches = (
            mock.patch.object(self.server, "SHARED_ROOT", root.resolve()),
            mock.patch.object(self.server.torch.cuda, "is_available", return_value=True),
            mock.patch.object(self.server, "REVIEW_HOLDS", holds),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        staged = self.server.run_reconstruction(request)
        record = read_prepared_record(root / "output_b" / "dataset")
        self.assertEqual(record["maskReview"]["schema"], "kubus.mask-review/1")
        # Every flagged region is shown; a region the artist keeps visible counts as shown whatever its kind.
        self.assertEqual((record["maskReview"]["reviewedImages"], record["maskReview"]["shownRegions"], record["maskReview"]["excludedImages"]), (30, 0, 0))
        self.assertEqual(staged["prepared"]["maskReview"], record["maskReview"])
        self.assertEqual(record["faceMasking"]["photos"]["needsLook"]["images"], 0)
        self.server.require_no_face_review(record)
        with self.assertRaises(self.server.WorkerError) as raised:
            self.server.require_no_face_review(stage_a)
        self.assertEqual(raised.exception.code, self.server.PROVIDER_FACE_REVIEW_CODE)
        self.assertEqual(holds.sweep(), 0)
        self.assertEqual(list((root / "holds").glob("*.json")), [])

    def test_a_collect_whose_hold_cannot_be_recorded_fails_and_leaves_no_review_set(self):
        from unittest import mock

        from video_pipeline import WorkerError

        root = pathlib.Path(self.temp.name) / "unheld"
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100)
        with mock.patch.object(holds, "hold", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(WorkerError) as raised:
                self.server_collect(root, holds)
        self.assertEqual(raised.exception.code, "review_hold_failed")
        self.assertFalse((root / "output" / "review").exists())

    def run_source_set(self, root, holds, prepare):
        """The collect request through run_reconstruction, with the stage A function and the holds the test chooses."""
        from unittest import mock

        request = self.request.model_copy(update={
            "captureDirectory": str(root / "capture"), "outputDirectory": str(root / "output"),
            "input": {"mode": "source_set", "maskReview": "collect", "maskFaces": {"photos": True}},
        })
        patches = (
            mock.patch.object(self.server, "SHARED_ROOT", root.resolve()),
            mock.patch.object(self.server.torch.cuda, "is_available", return_value=True),
            mock.patch.object(self.server, "prepare_source_set", prepare),
            mock.patch.object(self.server, "REVIEW_HOLDS", holds),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        return self.server.run_reconstruction(request)

    def test_a_collect_is_recorded_before_its_first_blurred_artifact_and_discarded_when_it_does_not_finish(self):
        from video_pipeline import WorkerError

        root = pathlib.Path(self.temp.name) / "recorded"
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100)
        seen = {}

        def prepare(runner, capture, work, progress, mask=True, review_dir=None):
            # The hold exists before the worker writes the first blurred artifact.
            seen["record"] = json.loads((root / "holds" / f"{JOB}.json").read_text(encoding="utf-8"))
            (review_dir / "thumb").mkdir(parents=True)
            from PIL import Image
            Image.new("RGB", (32, 32), (80, 90, 100)).save(review_dir / "thumb" / "photo_00000.jpg", "JPEG")
            raise WorkerError("sfm_failed", "pose solving failed", 422)

        with self.assertRaises(WorkerError):
            self.run_source_set(root, holds, prepare)
        self.assertEqual(seen["record"]["state"], "collecting")
        self.assertFalse((root / "output" / "review").exists())
        self.assertEqual(list((root / "holds").glob("*.json")), [])

    def test_a_collect_whose_record_cannot_be_begun_writes_no_review_artifacts(self):
        from unittest import mock

        from video_pipeline import WorkerError

        root = pathlib.Path(self.temp.name) / "unbegun"
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100)
        prepare = mock.Mock(side_effect=AssertionError("a collect wrote its set without its record"))
        with mock.patch.object(holds, "begin", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(WorkerError) as raised:
                self.run_source_set(root, holds, prepare)
        self.assertEqual(raised.exception.code, "review_hold_failed")
        prepare.assert_not_called()
        self.assertFalse((root / "output" / "review").exists())

    def test_a_worker_that_dies_mid_collect_leaves_a_blurred_set_the_next_worker_removes(self):
        from unittest import mock

        root = pathlib.Path(self.temp.name) / "dies"
        holds = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100)
        review = root / "output" / "review"
        with mock.patch.object(self.server, "REVIEW_HOLDS", holds):
            self.server.begin_review_hold(JOB, review)
        (review / "thumb").mkdir(parents=True)
        from PIL import Image
        Image.new("RGB", (32, 32), (80, 90, 100)).save(review / "thumb" / "photo_00000.jpg", "JPEG")
        # The process is killed here: nothing discards the set and no hold is written. The next worker starts with a sweep.
        next_worker = self.server.ReviewHolds(root / "holds", containment=root, hold_seconds=100)
        self.assertEqual(next_worker.sweep(), 1)
        self.assertFalse(review.exists())
        self.assertEqual(list((root / "holds").glob("*.json")), [])

    def test_a_clip_whose_masking_fails_leaves_no_unmasked_frame_under_the_output(self):
        from unittest import mock

        import face_mask as fm
        import source_set as ss
        from test_mask_review import CLIP, FLAGGED, MASKED, FlaggingMasker
        from test_photo_pipeline import FakeColmap, fake_convert, first_n
        from test_video_pipeline import FakeTools, probe_json

        root = pathlib.Path(self.temp.name) / "clip"
        capture, output = root / "capture", root / "output"
        (capture / "videos").mkdir(parents=True)
        (capture / "videos" / "clip_00.mp4").write_bytes(CLIP)
        tools = FakeTools(probe=probe_json(duration=10.0), frames=[(1000 + index, 0) for index in range(120)])
        colmap = FakeColmap()

        def runner(command, timeout):
            return tools(command, timeout) if command[0] in ("ffprobe", "ffmpeg") else colmap(command, timeout)

        real_prepare = ss.prepare_source_set

        def prepare(_runner, capture_dir, work, progress, mask=True, review_dir=None):
            return real_prepare(runner, capture_dir, work, progress, masker=FlaggingMasker([MASKED], [FLAGGED]),
                                convert=fake_convert(first_n(10_000)), mask=mask, review_dir=review_dir)

        progress = lambda stage, detail: None
        # The masker refuses the clip after its frames are written unmasked to the staging folder.
        with mock.patch.object(self.server, "prepare_source_set", prepare), \
                mock.patch.object(fm, "mask_frame_sequence", side_effect=fm.FaceMaskingError("an exclude box covers 90% of the image")):
            with self.assertRaises(fm.FaceMaskingError):
                self.server.prepare_only(runner, capture, output, progress, mask=True, review_dir=output / "review")
        self.assertEqual(list(output.rglob("*.jpg")), [])
        self.assertFalse((output / "clip_00").exists())


if __name__ == "__main__":
    unittest.main()
