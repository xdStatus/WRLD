import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from io import BytesIO
import mood_models

class ModelTests(unittest.TestCase):
    def test_verified_cache_and_reject_corrupt_download(self):
        data = b"test model"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.dict(mood_models.MODELS, {"test.onnx": ("test", hashlib.sha256(data).hexdigest(), len(data))}):
                with patch.object(mood_models.urllib.request, "urlopen", return_value=BytesIO(data)) as dl:
                    self.assertEqual(mood_models.verified_model(root, "test.onnx").read_bytes(), data)
                    self.assertEqual(mood_models.verified_model(root, "test.onnx").read_bytes(), data)
                    self.assertEqual(dl.call_count, 1)
                (root / "test.onnx").write_bytes(b"bad")
                with patch.object(mood_models.urllib.request, "urlopen", return_value=BytesIO(b"bad")):
                    with self.assertRaises(ValueError):
                        mood_models.verified_model(root, "test.onnx")
                self.assertFalse((root / "test.part").exists())
            with self.assertRaises(KeyError):
                mood_models.verified_model(root, "../bad")
