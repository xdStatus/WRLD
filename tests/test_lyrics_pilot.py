import unittest, threading
from unittest.mock import patch
from lyrics_pilot import review, Pilot, cancelled, Cancelled, LIMIT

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
