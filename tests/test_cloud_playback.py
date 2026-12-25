import unittest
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
