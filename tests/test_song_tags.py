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
