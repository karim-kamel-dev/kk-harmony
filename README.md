# Harmony

Two harmony voices from one vocal take, in the browser. No models, no server, no upload: the take
never leaves the device.

Live trial: https://karim-kamel-dev.github.io/kk-harmony/

Record with the mic or pick a file (a WAV from Vocal Room works). The page finds the key from the
voice itself, doubles the take at a chosen interval, and switches between the original and the
harmony while it plays, so the question "does my own voice, doubled, sound good?" is answered by ear
in one pass. Export is a WAV.

**This is a trial page, not the app.** Harmony only: no pitch correction, no effects, no mastering.
Those live in Vocal Room.

## How it works

`engine.js`, no dependencies.

- **Pitch track** — YIN (cumulative-mean normalized difference, computed through FFT cross-correlation)
  on the take resampled to 8 kHz, 64 ms frames, 40 ms hop. 65-1100 Hz, clarity-gated.
- **Notes** — median-smoothed track, split on a sustained 0.6-semitone move, short segments merged.
- **Key** — pitch-class histogram weighted by note duration, correlated against the Krumhansl-Kessler
  major and minor profiles over all twelve rotations. The winner is the tonic and mode; the UI shows it
  and lets you override it, because a wrong key is the one failure you can hear and fix by hand.
- **Intervals** — a diatonic interval (2nd/3rd/4th/5th/6th above, 3rd/5th below, octave) is resolved
  per note against the detected scale, so a "third above" is four semitones on C and three on E in C
  major. Fixed semitone intervals are offered too.
- **Shift** — phase vocoder with identity phase locking. The analysis hop is set per frame from the
  ratio of the note being sung, and the stretched signal is read back through a continuous time map
  (`q(j) = m*Hs + (j - p[m]) * r[m]`), so the output keeps the input's length while its pitch is
  multiplied by r at every instant. Work rate is 16 kHz (the harmony voices sit under the lead, and
  the take is low-passed at 7 kHz before decimation so nothing folds back).
- **Mix** — original untouched, each voice added at its own level, scaled down only if the sum would
  clip. Export is 16-bit mono WAV at the take's own sample rate.

## Cost

A 30 s take: about 0.2 s for the pitch and key stage and 0.85 s for two voices on a desktop CPU,
so roughly a second end to end. A phone is slower; the page reports its own measured time after
every render, which is the number that matters.

## Limits

- Takes longer than 3 minutes are refused, because the work runs on the main thread.
- A note outside the key snaps to the nearest scale tone, so a chromatic line is harmonised
  diatonically rather than chromatically.
- Consonants smear a little in the harmony voices. They are mixed under the lead, which hides most
  of it.
- Mono: a stereo take is summed before processing.

MIT.
