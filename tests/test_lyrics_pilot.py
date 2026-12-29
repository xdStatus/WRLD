import unittest, threading, sys
from types import SimpleNamespace
from unittest.mock import Mock
from pathlib import Path
from unittest.mock import patch
from lyrics_pilot import decode_whisper_json, review, Pilot, cancelled, Cancelled, LIMIT, transcribe_original, MODEL_NAME, MEDIUM_MODEL, decoder_options, diagnose_original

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

    def test_original_only(self):
        path=Path("song.wav");event=threading.Event()
        full={"transcription":[{"offsets":{"from":0,"to":1000},"text":"Example words"}]}
        with patch("lyrics_pilot.prepare_original",return_value=2) as prepare, patch("lyrics_pilot.run_whisper",return_value=full) as whisper:
            result=transcribe_original(path,Path("runtime"),Path(MODEL_NAME),Path("."),event,lambda *a:None)
        self.assertEqual(result["lines"][0]["text"],"Example words")
        prepare.assert_called_once()
        whisper.assert_called_once()
        self.assertEqual(whisper.call_args.args[1],Path(MODEL_NAME))

    def test_low_likelihood_word_flags_line(self):
        data={"transcription":[{"offsets":{"from":0,"to":1000},"text":"One synthetic line","tokens":[{"text":"One","p":0.99},{"text":" synthetic","p":0.99},{"text":" line","p":0.30},{"text":".","p":0.99}]}]}
        self.assertTrue(review(data,2)["lines"][0]["uncertain"])

    def test_prompt_echo_and_dominant_loop_rejected(self):
        def rows(texts):
            return {"transcription":[{"offsets":{"from":i*1000,"to":(i+1)*1000},"text":text} for i,text in enumerate(texts)]}
        echo="Hip-hop, rap, colloquial English, slang, contraction, names, ad-libs."
        r=review(rows([echo]*48),48)
        self.assertEqual(len(r["lines"]),0)
        self.assertEqual(r["rejected"],48)
        self.assertIn("hallucinated",r["warning"])
        r=review(rows(["A synthetic phrase repeats"]*12+["Different words are present"]*3),15)
        self.assertEqual(len(r["lines"]),3)
        self.assertEqual(r["rejected"],12)
        self.assertIn("hallucinated",r["warning"])
        r=review(rows(["Repeat this chorus line"]*4+["Different verse line "+str(i) for i in range(12)]),16)
        self.assertEqual(len(r["lines"]),16)
        self.assertNotIn("warning",r)

    def test_diagnostic_options_and_identical_clip(self):
        import numpy as np
        self.assertEqual(decoder_options("medium"),decoder_options("baseline"))
        self.assertEqual(decoder_options("speech"),decoder_options("baseline")+["-nth","0.95"])
        self.assertEqual(decoder_options("fallback"),["-bs","5"])
        self.assertEqual(decoder_options("reset"),decoder_options("baseline")+["-mc","0"])
        sample=np.full(70*16000,0.2,dtype=np.float32)
        fake_sf=SimpleNamespace(read=Mock(return_value=(sample,16000)),write=Mock())
        full={"model":{"type":"large","mels":128},"transcription":[{"offsets":{"from":0,"to":1000},"text":"Example words"},{"offsets":{"from":1000,"to":2000},"text":"♪"}]}
        with patch.dict(sys.modules,{"soundfile":fake_sf}), patch("lyrics_pilot.prepare_original",return_value=70), patch("lyrics_pilot.run_whisper",return_value=full) as run:
            result=diagnose_original(Path("song"),Path("runtime"),Path(MODEL_NAME),Path(MEDIUM_MODEL),Path("."),threading.Event(),lambda *a:None,35,True)
        self.assertEqual(list(result["variants"]),["medium","baseline","speech","fallback","reset"])
        self.assertEqual(result["clip_start"],35000)
        self.assertEqual(result["clip_end"],59000)
        self.assertEqual(result["variants"]["baseline"]["lines"][0]["start"],35000)
        self.assertEqual(result["variants"]["reset"]["lines"][0]["start"],0)
        self.assertEqual(result["variants"]["baseline"]["nonwords"],1)
        self.assertEqual(result["variants"]["baseline"]["mels"],128)
        self.assertEqual([c.kwargs["mode"] for c in run.call_args_list],list(result["variants"]))
        self.assertEqual({c.args[2] for c in run.call_args_list[:4]},{Path("clip.wav")})
        self.assertEqual(run.call_args_list[4].args[2],Path("original.wav"))
        self.assertEqual(fake_sf.write.call_args.args[1].shape,(24*16000,))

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
