# Harmony

Two harmony voices from one vocal take. Record or open a file, the page finds the key from the
voice itself, doubles it at a chosen interval, and switches between the original and the harmony
while it plays. Everything runs on the phone: no models, no server, no upload.

![Harmony on a phone](docs/screenshot.png)

- Web trial: https://karim-kamel-dev.github.io/kk-harmony/
- Android app: https://github.com/karim-kamel-dev/kk-harmony/releases/latest (APK, no internet permission)

**Unfinished experiment.** This is a trial made to answer one question by ear: does my own voice,
doubled at an interval, sound good? It does the one thing and stops there.

## What it does

- **In:** the microphone (sing a line) or any audio file the phone can decode - a WAV from Vocal
  Room works.
- **Key:** detected from the take itself. He sings without an instrument, so nothing is typed in;
  the key is shown and can be overridden if the detection is wrong.
- **Two voices:** each with its own interval and level. Intervals are diatonic by default - a
  "third above" is four semitones on C and three on E in C major, the way a harmoniser works -
  and fixed semitone intervals are in the same menu.
- **A/B:** the original and the harmony play sample-locked from the same start, so switching is
  instant and there is no restart between them.
- **Export:** a 16-bit mono WAV at the take's own sample rate.

## What it cannot do

- **No pitch correction.** A wrong note stays wrong. Correction is a different feature and it was
  left out on purpose, so one thing is judged at a time.
- **No effects, no mastering.** No EQ, compressor, reverb or loudness. Vocal Room does that.
- **Not chromatic.** A note outside the key snaps to the nearest scale tone, so a chromatic line
  is harmonised diatonically.
- **Takes over 3 minutes are refused.** The work runs on the page's own thread, so a long take
  would freeze the screen.
- **Mono.** A stereo take is summed before processing.
- **Consonants smear a little** in the harmony voices. They are mixed under the lead, which hides
  most of it.
- The harmony voices are processed at 16 kHz, so they carry nothing above about 8 kHz. Under the
  lead this is inaudible; soloed, they are slightly dull.

## How it works

`engine.js`, no dependencies, pure JavaScript over `Float32Array`.

- **Pitch track** - YIN (cumulative-mean normalized difference, computed through FFT
  cross-correlation) on the take resampled to 8 kHz, 64 ms frames, 40 ms hop, 65-1100 Hz,
  clarity-gated.
- **Notes** - median-smoothed track, split on a sustained 0.6-semitone move, short segments merged.
- **Key** - pitch-class histogram weighted by note duration, correlated against the Krumhansl-
  Kessler major and minor profiles over all twelve rotations.
- **Shift** - phase vocoder with identity phase locking. The analysis hop is set per frame from the
  ratio of the note being sung, and the stretched signal is read back through a continuous time map
  (`q(j) = m*Hs + (j - p[m]) * r[m]`), so the output keeps the input's length while its pitch is
  multiplied by r at every instant.
- **Mix** - original untouched, each voice added at its own level, scaled down only if the sum
  would clip. The level slider is curved (`level = 1.2 * (position/1000)^2.5`) so the quiet end,
  where the harmony usually sits, gets most of the travel.

Measured: a 30-second take processes in about 0.6 s in Chrome on a desktop CPU, and the page
prints its own measured time after every render.

## How to run it

**Web.** Open https://karim-kamel-dev.github.io/kk-harmony/ in Chrome. The mic needs a real
browser and permission on first use; the file picker works anywhere. No build step: `index.html`
plus `engine.js` plus `fonts/`.

**Android.** `android/` is a plain Gradle project. The page is copied into the app's assets at
build time, so the APK carries the whole thing and the app does not ask for the INTERNET
permission.

```
bash tools/copy-assets.sh          # index.html, engine.js, fonts -> android/app/src/main/assets/www
cd android && gradle assembleRelease
```

The release build is made by `.github/workflows/build-apk.yml` on a `v*` tag and attached to that
release.

**Signing.** The release key is in the repository's Actions Secrets (`KEYSTORE_BASE64`,
`KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`), never in the repo. Every build is signed with
the same key, so a new APK installs over the previous one; the workflow checks the certificate
fingerprint of the finished APK and refuses to publish if it is not that key.

v1.0.0 and v1.0.1 were signed with an earlier key that was committed to this repo, so it is still
readable in the git history. Those two releases were deleted and the key was replaced: a build
signed with the old key cannot install over v1.1.0 or anything after it. Uninstall any 1.0.x build
before installing 1.1.0.

## Credits

IBM Plex Sans Arabic (SIL Open Font License, see `fonts/OFL.txt`), bundled with the page rather
than fetched.

MIT (see `LICENSE`).
