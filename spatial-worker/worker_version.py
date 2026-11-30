"""The spatial worker's version, in a module with no imports of its own.

The modules that write records (the mask review set in `mask_review.py`) name the version they were written by, and they
must not load torch or FastAPI to do it, which `server.py` does. `/health` and every prepared record report this same
string, so it is kept in one place.
"""

WORKER_VERSION = "kubus-spatial-worker/14"
