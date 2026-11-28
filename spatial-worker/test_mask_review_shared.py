"""The mask review shapes the worker and the requester Node share, pinned against one set of literal fixtures.

The files under `tests/fixtures/mask-review/` are read here and by `tests/maskReviewFixtures.test.ts` and
`tests/managedRequesterReview.test.ts`, so a change one side does not follow fails in one of the suites:

* `review.json`: the review set's manifest. The worker's collector writes exactly this document for these items, and the
  worker's reader accepts it; the Node validates it and lists the uploads it expects (`expected-uploads.json`).
* `apply.json`: the decisions document stage B reads, with the digest the Node computes over the decisions as received.
* `maskreview-record.json`: the `maskReview` record stage B writes into `prepared.json`, which the Node sends as the summary.
* `worker-error-codes.json`: every typed error code the worker raises, which the Node's list must match exactly.

The script that runs this module mounts the fixtures into the worker image and names them in
`KUBUS_MASK_REVIEW_FIXTURES`. A plain run from a checkout finds them beside the repository.

Nothing here imports torch or FastAPI.
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import pathlib
import tempfile
import unittest

from PIL import Image

import mask_review as mr
import worker_version as wv

HERE = pathlib.Path(__file__).resolve().parent
FIXTURES = pathlib.Path(os.environ.get("KUBUS_MASK_REVIEW_FIXTURES") or HERE.parent / "tests" / "fixtures" / "mask-review")


def load(name: str):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def canonical_sha256(value) -> str:
    """The digest the Node computes (`canonicalSha256` in src/compute/maskReview.ts): keys sorted, no whitespace."""
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()


class SharedReviewSet(unittest.TestCase):
    def setUp(self):
        self.assertTrue(FIXTURES.is_dir(), f"the shared mask review fixtures are missing at {FIXTURES}")

    def test_the_worker_reader_accepts_the_shared_review_set(self):
        review = mr.read_review(FIXTURES)
        self.assertEqual(review, load("review.json"))
        self.assertEqual(review["workerVersion"], wv.WORKER_VERSION)

    def test_the_worker_collector_writes_the_shared_review_set_for_the_same_items(self):
        document = load("review.json")
        with tempfile.TemporaryDirectory() as root:
            collector = mr.ReviewCollector(pathlib.Path(root))
            for image in document["images"]:
                collector.add(image["name"], input_path=image["input"], kind=image["kind"], width=image["width"], height=image["height"],
                              regions=image["regions"], seconds=image.get("seconds"))
            collector.write([(group["names"], group["sameCamera"]) for group in document["groups"]])
            written = json.loads((pathlib.Path(root) / "review.json").read_text(encoding="utf-8"))
            self.assertEqual(written, document)
            self.assertEqual(mr.read_review(pathlib.Path(root)), document)

    def test_the_files_written_for_the_shared_review_set_are_the_shared_upload_list(self):
        document = load("review.json")
        with tempfile.TemporaryDirectory() as root:
            base = pathlib.Path(root)
            review_root = base / "review"
            mr.ReviewCollector(review_root)  # makes the folders the derivatives go into
            for image in document["images"]:
                masked, original = base / f"{image['name']}-masked.jpg", base / f"{image['name']}-original.jpg"
                Image.new("RGB", (64, 48), (120, 130, 140)).save(masked, "JPEG")
                Image.new("RGB", (64, 48), (30, 40, 50)).save(original, "JPEG")
                mr.write_derivatives(review_root, image["name"], masked, original, image["regions"])
            written = sorted(str(path.relative_to(review_root)).replace(os.sep, "/") for path in review_root.rglob("*.jpg"))
            self.assertEqual(written, load("expected-uploads.json"))

    def test_the_shared_decisions_are_read_and_hashed_the_way_the_node_hashes_them(self):
        review = mr.read_review(FIXTURES)
        apply = load("apply.json")
        digest, decisions = mr.read_apply(FIXTURES / "apply.json", review)
        self.assertEqual(digest, apply["decisionsSha256"])
        # The Node's digest is over the decisions as received: the `images` object, with `exclude` and regions as the backend reduces them.
        self.assertEqual(canonical_sha256({"images": apply["images"]}), digest)
        self.assertEqual(decisions["photo_00000"], {"exclude": False, "regions": {0: "show", 1: "mask"}})
        self.assertEqual(decisions["photo_00001"], {"exclude": True, "regions": {}})

    def test_the_record_stage_b_writes_for_the_shared_decisions_is_the_shared_record(self):
        review = mr.read_review(FIXTURES)
        digest, decisions = mr.read_apply(FIXTURES / "apply.json", review)
        record = mr.summary(digest, review, mr.resolve(review, decisions))
        self.assertEqual(record, load("maskreview-record.json"))
        self.assertEqual(sorted(record), ["addedMasks", "decisionsSha256", "excludedImages", "reviewedImages", "schema", "shownRegions"])


class WorkerErrorCodes(unittest.TestCase):
    @staticmethod
    def worker_sources():
        return [path for path in sorted(HERE.glob("*.py")) if not path.name.startswith("test_")]

    def test_every_typed_code_the_worker_raises_is_the_shared_list(self):
        sources = [(path, ast.parse(path.read_text(encoding="utf-8"), filename=str(path))) for path in self.worker_sources()]
        # Module-level string constants, so a code named by a constant (PROVIDER_FACE_REVIEW_CODE) resolves to its value.
        constants: dict = {}
        for _, tree in sources:
            for node in tree.body:
                if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) \
                        and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                    constants[node.targets[0].id] = node.value.value

        def code_of(path, tree, node) -> set:
            """The codes a raise can carry: a literal, a constant, or a local assigned from literals in the same module."""
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                return {node.value}
            if isinstance(node, ast.Name) and node.id in constants:
                return {constants[node.id]}
            if isinstance(node, ast.Name):
                found = set()
                for assign in ast.walk(tree):
                    if isinstance(assign, ast.Assign) and any(isinstance(target, ast.Name) and target.id == node.id for target in assign.targets):
                        # A conditional names its codes in its two branches; the condition only chooses between them.
                        branches = [assign.value.body, assign.value.orelse] if isinstance(assign.value, ast.IfExp) else [assign.value]
                        for branch in branches:
                            found |= {part.value for part in ast.walk(branch) if isinstance(part, ast.Constant) and isinstance(part.value, str)}
                if found:
                    return found
            raise AssertionError(f"{path.name}:{getattr(node, 'lineno', '?')} raises a typed code that is not a literal, a constant or a literal local")

        codes = set()
        for path, tree in sources:
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                name = node.func.id if isinstance(node.func, ast.Name) else node.func.attr if isinstance(node.func, ast.Attribute) else None
                if name == "WorkerError" and node.args:
                    codes |= code_of(path, tree, node.args[0])
                if name == "HTTPException":
                    for keyword in node.keywords:
                        if keyword.arg == "detail" and isinstance(keyword.value, ast.Dict):
                            for key, value in zip(keyword.value.keys, keyword.value.values):
                                if isinstance(key, ast.Constant) and key.value == "code":
                                    codes |= code_of(path, tree, value)
        self.assertEqual(sorted(codes), load("worker-error-codes.json"))


if __name__ == "__main__":
    unittest.main()
