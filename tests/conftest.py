"""Pytest bootstrap: point the app at a throwaway data dir and disable optional
integrations BEFORE any test module imports ``keepstack`` (whose config is
built at import time from the environment)."""
from __future__ import annotations

import os
import tempfile

os.environ["KEEPSTACK_DATA_DIR"] = tempfile.mkdtemp(prefix="keepstack-test-")
os.environ["KEEPSTACK_AI_ENABLED"] = "false"
os.environ["KEEPSTACK_OCR_ENABLED"] = "false"
