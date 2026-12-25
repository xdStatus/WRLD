import unittest
import io
import json
from urllib.error import HTTPError
from unittest.mock import MagicMock
import cloud_sync
from unittest.mock import patch
from cloud_backend import google_playback_scope
from cloud_sync import playback_request, CloudSyncError

class PlaybackCloudTests(unittest.TestCase):
    def test_only_google_profile_can_sync(self):
        self.assertEqual(google_playback_scope({"token": "legacy"}), "")
        self.assertEqual(google_playback_scope({"token": "gacct_" + "a"*64}), "")
        a = {"token": "gacct_" + "a"*64, "profile": {"email": "same@example.test"}}
        b = {"token": "gacct_" + "b"*64, "profile": {"email": "same@example.test"}}
        other = {"token": "gacct_" + "c"*64, "profile": {"email": "other@example.test"}}
        self.assertEqual(google_playback_scope(a), google_playback_scope(b))
        self.assertNotEqual(google_playback_scope(a), google_playback_scope(other))
        with patch("cloud_backend._read_record",return_value=other), patch("cloud_sync._https_opener.open") as network:
            with self.assertRaises(CloudSyncError): playback_request(google_playback_scope(a))
            network.assert_not_called()
        with patch("cloud_backend._read_record",return_value={"token":"legacy"}), patch("cloud_sync._https_opener.open") as network:
            with self.assertRaises(CloudSyncError): playback_request("")
            network.assert_not_called()


    def test_windows_authenticated_playback_transport(self):
        # Use a synthetic profile and track IDs, not production credentials or media.
        record = {"token": "gacct_" + "a" * 64, "profile": {"email": "test@example.test"}}
        scope = google_playback_scope(record)
        snapshot = {"items": ["r2_" + "b" * 24], "index": 0, "positionMs": 31000,
                    "repeat": "off", "playing": True}
        session = {"revision": 3, "device": "a" * 32, "data": snapshot}
        post = {"action": "session", "device": "a" * 32, "revision": 2,
                "claim": True, "data": snapshot}
        url = cloud_sync.WORKER_ORIGIN + "/api/playback-sync"
        requests = []
        def opener(req, timeout):
            requests.append(req)
            # Cloudflare previously rejected Windows sync without this identity.
            self.assertEqual(req.get_header("User-agent"), "WRLD-Player/1.8.38")
            self.assertEqual(req.get_header("Authorization"), "Bearer " + record["token"])
            response = MagicMock()
            response.geturl.return_value = req.full_url
            response.read.return_value = json.dumps({"session": session}).encode()
            response.__enter__.return_value = response
            return response
        with patch("cloud_backend._read_record", return_value=record), patch("cloud_sync._https_opener.open", side_effect=opener):
            self.assertEqual(playback_request(scope)["session"], session)
            self.assertEqual(playback_request(scope, post)["session"], session)
            self.assertEqual(playback_request(scope, month="2026-12")["session"], session)
        self.assertEqual([r.get_method() for r in requests], ["GET", "POST", "GET"])
        self.assertEqual([r.full_url for r in requests], [url, url, url + "?month=2026-12"])
        self.assertEqual(json.loads(requests[1].data), post)
        self.assertEqual(requests[1].get_header("Content-type"), "application/json")
        with patch("cloud_backend._read_record", return_value=record), patch(
            "cloud_sync._https_opener.open", side_effect=HTTPError(url, 403, "Forbidden", {}, None)
        ):
            with self.assertRaisesRegex(CloudSyncError, "HTTP 403"):
                playback_request(scope)
        conflict = {"session":session, "conflict": True}
        with patch("cloud_backend._read_record", return_value=record), patch(
            "cloud_sync._https_opener.open", side_effect=HTTPError(url, 409, "Conflict", {}, io.BytesIO(json.dumps(conflict).encode()))
        ):
            self.assertEqual(playback_request(scope, post), conflict)
