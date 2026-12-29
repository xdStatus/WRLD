import unittest, threading
from pathlib import Path
from unittest.mock import patch
from lyrics_pilot import decode_whisper_json, review, Pilot, cancelled, Cancelled, LIMIT, compare_inputs

class PilotTests(unittest.TestCase):
    def test_confidence_and_invalid_timestamps(self):
        data={"transcription":[
          {"offsets":{"from":0,"to":1000},"text":"Synthetic words","tokens":[{"text":"Synthetic","p":0.85},{"text":" words","p":0.8}]},
          {"offsets":{"from":1000,"to":2000},"text":"Uncertain synthetic text","tokens":[{"text":"Uncertain","p":0.2}]},
          {"offsets":{"from":2000,"to":3000},"text":"Unscored segment"},
          {"offsets":{"from":5000,"to":4000},"text":"Invalid"}]}
        summary=review(data,5)
        self.assertEqual(len(summary["lines"]),3)
        self.assertEqual(summary["uncertain"],2)
        self.assertEqual(summary["rejected"],1)
        self.assertFalse(summary["lines"][0]["uncertain"])
    def test_split_utf8_token_fragments_do_not_break_song(self):
        raw=(b'{"transcription":[{"offsets":{"from":0,"to":1000},"text":"Example \xe2\x80\x99 text",'
             b'"tokens":[{"text":"\xe2","p":0.9},{"text":"\x80\x99","p":0.9}]},'
             b'{"offsets":{"from":1000,"to":2000},"text":"Broken \xff segment","tokens":[{"text":"Broken","p":0.99}]}]}')
        data=decode_whisper_json(raw)
        result=review(data,3)
        self.assertEqual(result["lines"][0]["text"],"Example \u2019 text")
        self.assertEqual(len(result["lines"]),1)
        self.assertEqual(result["rejected"],1)
        self.assertFalse(result["lines"][0]["uncertain"])
        with self.assertRaisesRegex(ValueError,"malformed transcription"):
            decode_whisper_json(b'{"transcription":')
    def test_music_symbols_not_lyrics(self):
        rows=[{"offsets":{"from":i*1000,"to":(i+1)*1000},"text":s} for i,s in enumerate(["♪♪","♫","...","[Music]","Example words"])]
        result=review({"transcription":rows},5)
        self.assertEqual(result["rejected"],4)
        self.assertEqual(len(result["lines"]),1)

    def test_original_and_vocals_are_independent(self):
        path=Path("song.wav");event=threading.Event()
        full={"transcription":[{"offsets":{"from":0,"to":1000},"text":"Example words"}]}
        with patch("lyrics_pilot.prepare_original",return_value=2), patch("lyrics_pilot.cached_model",return_value=Path("model")), patch("lyrics_pilot.separate",side_effect=ValueError("Vocal model failed")), patch("lyrics_pilot.run_whisper",return_value=full) as whisper:
            result=compare_inputs(path,Path("runtime"),Path("speech"),Path("."),event,lambda *a:None)["variants"]
        self.assertEqual(result["original"]["lines"][0]["text"],"Example words")
        self.assertEqual(result["vocals"]["error"],"Vocal model failed")
        self.assertEqual(whisper.call_args.kwargs["stage"],"Transcribing original audio")
        with patch("lyrics_pilot.prepare_original",return_value=2), patch("lyrics_pilot.cached_model",return_value=Path("model")), patch("lyrics_pilot.separate",return_value=2), patch("lyrics_pilot.run_whisper",side_effect=[ValueError("Original failed"),full]):
            result=compare_inputs(path,Path("runtime"),Path("speech"),Path("."),event,lambda *a:None)["variants"]
        self.assertEqual(result["original"]["error"],"Original failed")
        self.assertEqual(len(result["vocals"]["lines"]),1)

    def test_cancel_and_five_track_limit(self):
        event=threading.Event();event.set()
        with self.assertRaises(Cancelled):cancelled(event)
        p=Pilot();p.scope="scope";p.results={str(i):{} for i in range(LIMIT)}
        with patch.object(p,"_check"):
            with self.assertRaisesRegex(ValueError,"Five-song"):
                p.run("scope","extra")
            self.assertEqual(p.status_for("scope")["count"],5)
            self.assertEqual(p.status_for("different")["count"],0)
if __name__=="__main__":unittest.main()
