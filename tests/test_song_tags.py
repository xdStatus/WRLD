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

    def test_refresh_replaces_auto_but_not_manual(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        import song_tags
        a, b = "r2_" + "a" * 24, "r2_" + "b" * 24
        remote = {a:{"tags":["Slow"],"manual":False},b:{"tags":["Sad"],"manual":True}}
        calls=[]
        def server(scope, payload=None):
            if payload is None:
                return {"tags":dict(remote)}
            calls.append(payload["mode"])
            for item in payload["items"]:
                old = remote.get(item["id"])
                if payload["mode"] == "manual" or not old or (payload["mode"] == "auto-refresh" and not old["manual"]):
                    remote[item["id"]] = {"tags":item["tags"],"manual":payload["mode"]=="manual"}
            return {"ok":True}
        refresh={"mode":"auto-refresh","items":[{"id":a,"tags":["Fast"]},{"id":b,"tags":["Hype"]}]}
        with TemporaryDirectory() as directory, patch.object(song_tags,"_record"), patch.object(song_tags,"_cache_file",return_value=Path(directory)/"tags.json"), patch.object(song_tags,"_RETRY_AFTER",{}):
            with patch.object(song_tags,"_remote_tags",side_effect=ValueError("offline")):
                result=song_tags.request_tags("one",refresh)
                self.assertFalse(result["synced"])
                self.assertEqual(result["pending"],2)
            song_tags._RETRY_AFTER.clear()
            with patch.object(song_tags,"_remote_tags",side_effect=server):
                result=song_tags.request_tags("one")
                self.assertTrue(result["synced"])
                self.assertEqual(result["tags"],{a:{"tags":["Fast"],"manual":False},b:{"tags":["Sad"],"manual":True}})
                self.assertEqual(calls,["auto-refresh"])
                song_tags.request_tags("one",{"mode":"manual","items":[{"id":a,"tags":["Sad"]}]})
                result=song_tags.request_tags("one",refresh)
                self.assertEqual(result["tags"][a],{"tags":["Sad"],"manual":True})
