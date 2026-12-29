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
                with patch.object(mood_models, "_open_model", return_value=BytesIO(data)) as dl:
                    self.assertEqual(mood_models.verified_model(root, "test.onnx").read_bytes(), data)
                    self.assertEqual(mood_models.verified_model(root, "test.onnx").read_bytes(), data)
                    self.assertEqual(dl.call_count, 1)
                (root / "test.onnx").write_bytes(b"bad")
                with patch.object(mood_models, "_open_model", return_value=BytesIO(b"bad")):
                    with patch.object(mood_models.time, 'sleep'), self.assertRaises(mood_models.ModelError):
                        mood_models.verified_model(root, "test.onnx")
                self.assertFalse((root / "test.part").exists())
            with self.assertRaises(KeyError):
                mood_models.verified_model(root, "../bad")

    def test_packaged_model_works_without_network_or_cache(self):
        data = b"packaged test model"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundled = root / "packaged"
            bundled.mkdir()
            path = bundled / "test.onnx"
            path.write_bytes(data)
            cache = root / "cache"
            with patch.dict(mood_models.MODELS, {"test.onnx": ("test", hashlib.sha256(data).hexdigest(), len(data))}):
                with patch.object(mood_models, "_open_model", side_effect=AssertionError("network not allowed")) as dl:
                    self.assertEqual(mood_models.verified_model(cache, "test.onnx", bundled), path)
                    self.assertFalse(cache.exists())
                    dl.assert_not_called()
                path.write_bytes(b"corrupt")
                with patch.object(mood_models, "_open_model", return_value=BytesIO(data)) as dl:
                    self.assertEqual(mood_models.verified_model(cache, "test.onnx", bundled).read_bytes(), data)
                    self.assertEqual(dl.call_count, 1)

    def test_retry_and_diagnostic(self):
        data = b"model"
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(mood_models.MODELS, {"test.onnx": ("test", hashlib.sha256(data).hexdigest(), len(data))}):
                with patch.object(mood_models.time, "sleep"), patch.object(mood_models, "_open_model", side_effect=[TimeoutError("timed out"), BytesIO(data)]) as dl:
                    self.assertEqual(mood_models.verified_model(Path(directory), "test.onnx").read_bytes(), data)
                    self.assertEqual(dl.call_count, 2)
