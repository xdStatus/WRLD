import unittest
from unittest.mock import patch
from pathlib import Path
import tempfile
import lyrics_store as lyrics

class LyricsTests(unittest.TestCase):
    def test_parse_and_themes(self):
        data={"transcription":[
            {"offsets":{"from":500,"to":2000},"text":"  [Music] "},
            {"offsets":{"from":2000,"to":5000},"text":" I love you and I want to hold you "},
            {"offsets":{"from":5000,"to":9000},"text":" I am here and I need you more than anything "},
        ]}
        rows=lyrics.parse_whisper(data)
        self.assertEqual(len(rows),2)
        self.assertEqual(rows[0]["start"],2000)
        self.assertIn("Love",lyrics.themes(rows))
        self.assertNotIn("Sad",lyrics.themes(rows))
        self.assertEqual(lyrics.themes([{"text":"I love my car and the weather and the coffee and the music I play"}]),[])
        with self.assertRaises(ValueError):lyrics.validate_lines([{"start":100,"end":99,"text":"invalid"}])

    def test_cache_account_scope_and_manual_protection(self):
        import sys,types
        a="r2_"+"a"*24
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules,{"player":types.SimpleNamespace(CONFIG_DIR=Path(tmp))}), patch.object(lyrics,"_account",return_value={"token":"private"}), patch.object(lyrics,"_remote",side_effect=OSError("offline")):
            automatic=[{"start":0,"end":1000,"text":"Test speech"}]
            manual=[{"start":0,"end":1000,"text":"Edited speech"}]
            lyrics.save("scope-a",a,automatic,False)
            self.assertTrue(lyrics.get("scope-a",a,False)["pending"])
            self.assertTrue(lyrics.get("scope-b",a,False)["missing"])
            lyrics.save("scope-a",a,manual,True)
            lyrics.save("scope-a",a,automatic,False)
            self.assertEqual(lyrics.get("scope-a",a,False)["lines"],manual)
            self.assertTrue(lyrics.summaries("scope-a")[a]["manual"])

    def test_clear_generated_keeps_manual_and_other_account(self):
        import sys,types,json
        from unittest.mock import MagicMock
        import song_tags,cloud_backend
        a,b="r2_"+"a"*24,"r2_"+"b"*24
        lines=[{"start":0,"end":1000,"text":"Synthetic speech"}]
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules,{"player":types.SimpleNamespace(CONFIG_DIR=Path(tmp))}), patch.object(lyrics,"_account",return_value={"token":"private"}), patch.object(lyrics,"_remote",side_effect=OSError("offline")), patch.object(song_tags,"_record"):
            lyrics.save("one",a,lines,False)
            lyrics.save("one",b,lines,True)
            lyrics.save("two",a,lines,False)
            rows={a:{"tags":["Hype"],"manual":False},b:{"tags":["Sad"],"manual":True}}
            song_tags._save_cache(song_tags._cache_file("one"),{"tags":rows,"pending":rows})
            response=MagicMock()
            response.geturl.return_value=cloud_backend.WORKER_ORIGIN+"/api/lyrics?action=clear-generated"
            response.read.return_value=json.dumps({"cleared":True,"lyrics":1,"tags":1}).encode()
            opener=MagicMock()
            opener.open.return_value.__enter__.return_value=response
            with patch.object(cloud_backend,"_https_opener",opener):
                result=lyrics.clear_generated("one")
                self.assertTrue(result["cleared"])
                req=opener.open.call_args.args[0]
                self.assertEqual(req.get_method(),"POST")
                self.assertEqual(req.get_header("User-agent"),"WRLD-Windows")
            self.assertTrue(lyrics.get("one",a,False)["missing"])
            self.assertTrue(lyrics.get("one",b,False)["manual"])
            self.assertEqual(lyrics.get("two",a,False)["lines"],lines)
            cache=song_tags._load_cache(song_tags._cache_file("one"))
            self.assertEqual(set(cache["tags"]),{b})
            self.assertEqual(set(cache["pending"]),{b})
            # A rejected remote reset still clears this PC without touching manual rows.
            lyrics.save("one",a,lines,False)
            from urllib.error import HTTPError
            opener.open.side_effect=HTTPError("https://example.test",403,"Forbidden",None,None)
            with patch.object(cloud_backend,"_https_opener",opener):
                result=lyrics.clear_generated("one")
            self.assertFalse(result["cleared"])
            self.assertTrue(result["localCleared"])
            self.assertTrue(lyrics.get("one",a,False)["missing"])
            self.assertTrue(lyrics.get("one",b,False)["manual"])

if __name__=="__main__":unittest.main()
