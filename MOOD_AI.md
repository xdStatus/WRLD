# Local AI mood scan (Windows)

Open the cloud library with local music enabled, then **Tags → AI mood scan**.
WRLD matches cloud titles to local files using its existing scan plan, decodes local
audio, and samples three parts of each recording. The Windows executable bundles approximately 24 MB of verified, unmodified model
weights from the Music Technology Group (UPF) and the ONNX Runtime Web WASM
engine. No first-use model download is necessary in a published build. No audio
or song metadata is sent to the model provider. No paid API is used.
The scan is separate from playback and its worker is released on pause or completion.
Manual song tags are preserved. Completed tags are saved in batches, with a
local resume checkpoint. Cloud synchronization depends on the tags API deployment.

The model analyzes musical sound, not a transcript or the full meaning of lyrics.
The seven automatic tags are Chill, Love, Sad, Hype, Fast, Slow, and Calm.
Calm is more subdued than Chill; Hype is distinct from tempo. Love uses the
MTG-Jamendo mood/theme model and is an estimate from audio, not lyrical meaning.
Low-confidence emotional predictions are left untagged rather than forced into a mood. User-confirmed
corrections for All Alone and Come & Go remain in effect. This is an experimental
personal-use classifier, not a guarantee of correct tags.

## Model attribution and licenses

- Music Technology Group, Universitat Pompeu Fabra: Discogs-EffNet embedding
  model and mood_sad, mood_happy, mood_relaxed, mood_aggressive, mood_party
  Discogs-EffNet classification heads and the MTG-Jamendo mood/theme head. Source: https://essentia.upf.edu/models.html
  and https://essentia.upf.edu/models/. Model weights are licensed under
  CC BY-NC-SA 4.0 (https://creativecommons.org/licenses/by-nc-sa/4.0/), for
  non-commercial use. The bundled weights are unmodified and distributed separately under CC BY-NC-SA 4.0 for personal, non-commercial use; see the packaged model NOTICE.txt.
- ONNX Runtime Web 1.22.0, Microsoft and contributors, MIT license:
  https://github.com/microsoft/onnxruntime/blob/main/LICENSE.
