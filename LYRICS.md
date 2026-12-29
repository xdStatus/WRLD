# WRLD lyrics
Windows: open Lyrics while playing a cloud song, then Generate lyrics or Scan library.
Enable local music so the exact filename-and-byte-size match can locate the user's own audio.
Only MP3, FLAC, OGG and WAV are accepted by the bundled transcriber. A single CPU
worker uses at most four threads and runs outside playback; Pause after song stops
between tracks. Existing transcripts persist in an account-scoped SQLite file.
The quantized English Whisper base model is experimental for singing and rap;
lines, words and timestamps can be wrong. It does not fetch or reconstruct
lyrics from online music. Edit timestamped lines in Windows. Only confident
phrase-based Love/Sad hints are merged with audio tags; manual song tags are kept.
User-confirmed Love Story is explicitly tagged Love by the scanner.

Private sync: deploy the updated cloud/worker.js with the existing Google-auth
and SYNC_DB bindings. Only timestamped text from the user's own files is synced.
The endpoint is scoped to the signed-in Google profile. If unavailable, text is
saved locally and Sync saved lyrics retries pending rows. Android can read the
private synced lyrics via its Lyrics button, highlight the current line and seek.
Manual corrections are done on Windows. Cloud sync and Android updates require
deployment and release before use. No audio is sent to the transcription provider.

The Windows release adds about 60 MB of model data. Whisper.cpp v1.7.6 CPU x64
and the pinned base.en q5_1 model are downloaded and verified during packaging.
See web/lyrics-runtime/NOTICE.txt, upstream MIT and SDL2 license notices.
