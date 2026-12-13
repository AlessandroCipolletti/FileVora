# HLS_UNSUPPORTED_SOURCE

The source cannot be packaged as HLS.

Category: `processing`. HTTP 422. Retryable: false.

HLS output needs a video stream with a picture at least 16 px on its short side and a frame size H.264 can carry (extreme panoramas exceed every level). Audio-only files and images are not supported.

- use_audio_preset: Use an audio preset for audio-only files.
- inspect_media: Check the upload is a real video (ffprobe shows a video stream).

