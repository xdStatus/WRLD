import unittest
from song_tags import match_local_tracks

class SongTagTests(unittest.TestCase):
    def test_unique_filename_and_bytes(self):
        local = [{"id":"a","relative":"folder/A.mp3","bytes":10},
                 {"id":"b","relative":"other/b.mp3","bytes":20},
                 {"id":"c","relative":"next/b.mp3","bytes":20}]
        cloud = [{"id":"r2_a","relative":"A.MP3","bytes":10},
                 {"id":"r2_b","relative":"b.mp3","bytes":20},
                 {"id":"r2_c","relative":"a.mp3","bytes":11}]
        self.assertEqual(match_local_tracks(local, cloud), {"items":[{"localId":"a","cloudId":"r2_a","bytes":10}], "total":3,"unmatched":2})

    def test_offline_cache_and_pending_sync(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        import song_tags
        track = "r2_" + "a" * 24
        auto = {"mode":"auto","items":[{"id":track,"tags":["Hype"]}]}
        manual = {"mode":"manual","items":[{"id":track,"tags":["Chill"]}]}
        with TemporaryDirectory() as directory, patch.object(song_tags, "_record"), patch.object(song_tags, "_cache_file", side_effect=lambda scope: Path(directory) / (scope+".json")), patch.object(song_tags, "_RETRY_AFTER", {}):
            with patch.object(song_tags, "_remote_tags", side_effect=ValueError("offline")):
                self.assertFalse(song_tags.request_tags("one", auto)["synced"])
                song_tags.request_tags("one", manual)
                self.assertEqual(song_tags.request_tags("one", auto)["tags"][track], {"tags":["Chill"],"manual":True})
                self.assertEqual(song_tags.request_tags("two")["tags"], {})
            remote = {}
            def server(scope, payload=None):
                if payload is None:
                    return {"tags":dict(remote)}
                for item in payload["items"]:
                    remote[item["id"]] = {"tags":item["tags"],"manual":payload["mode"]=="manual"}
                return {"ok":True}
            song_tags._RETRY_AFTER.clear()
            with patch.object(song_tags, "_remote_tags", side_effect=server):
                result = song_tags.request_tags("one")
                self.assertTrue(result["synced"])
                self.assertEqual(result["pending"],0)
                self.assertEqual(remote[track],{"tags":["Chill"],"manual":True})
