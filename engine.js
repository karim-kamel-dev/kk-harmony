/* ============================================================
   kk-harmony engine — harmony voices from one vocal take.
   No dependencies, no models. Pure JS over Float32Array.

   Pipeline: decode -> mono -> pitch track (YIN, 8 kHz)
             -> note segments -> key (Krumhansl profiles)
             -> diatonic interval per note
             -> phase-vocoder pitch shift (per-voice, variable rate)
             -> mix -> wav
   ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HarmonyEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TAU = Math.PI * 2;

  /* ---------------- FFT (in-place, radix 2) ---------------- */
  function FFT(n) {
    this.n = n;
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    var half = n >> 1;
    this.cos = new Float64Array(half);
    this.sin = new Float64Array(half);
    for (var i = 0; i < half; i++) {
      this.cos[i] = Math.cos(TAU * i / n);
      this.sin[i] = Math.sin(TAU * i / n);
    }
    var bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (var k = 0; k < n; k++) {
      var r = 0;
      for (var b = 0; b < bits; b++) r |= ((k >> b) & 1) << (bits - 1 - b);
      this.rev[k] = r;
    }
  }
  FFT.prototype.forward = function () { this._run(false); };
  FFT.prototype.inverse = function () { this._run(true); };
  FFT.prototype._run = function (inv) {
    var n = this.n, re = this.re, im = this.im, rev = this.rev,
        cos = this.cos, sin = this.sin;
    var i, j, t, tmp;
    for (i = 0; i < n; i++) {
      j = rev[i];
      if (j > i) {
        tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    for (var len = 2; len <= n; len <<= 1) {
      var halfLen = len >> 1, step = n / len;
      for (i = 0; i < n; i += len) {
        var tw = 0;
        for (j = 0; j < halfLen; j++, tw += step) {
          var wr = cos[tw], wi = inv ? sin[tw] : -sin[tw];
          var a = i + j, b = a + halfLen;
          var vr = re[b] * wr - im[b] * wi;
          var vi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - vr; im[b] = im[a] - vi;
          re[a] += vr; im[a] += vi;
        }
      }
    }
    if (inv) {
      var s = 1 / n;
      for (i = 0; i < n; i++) { re[i] *= s; im[i] *= s; }
    }
  };

  /* ---------------- filters / resampling ---------------- */
  // RBJ lowpass biquad, applied `passes` times.
  function lowpass(x, rate, freq, passes) {
    var out = new Float32Array(x);
    var w0 = TAU * Math.min(freq, rate * 0.45) / rate;
    var alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    var cw = Math.cos(w0);
    var b0 = (1 - cw) / 2, b1 = 1 - cw, b2 = (1 - cw) / 2;
    var a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var n = passes || 1;
    for (var p = 0; p < n; p++) {
      var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (var i = 0; i < out.length; i++) {
        var xi = out[i];
        var yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = xi; y2 = y1; y1 = yi;
        out[i] = yi;
      }
    }
    return out;
  }

  function resampleLinear(x, fromRate, toRate) {
    if (fromRate === toRate) return x;
    var ratio = fromRate / toRate;
    var len = Math.max(1, Math.floor((x.length - 1) / ratio));
    var out = new Float32Array(len);
    for (var i = 0; i < len; i++) {
      var pos = i * ratio;
      var i0 = Math.floor(pos);
      var t = pos - i0;
      var a = x[i0] || 0;
      var b = (i0 + 1 < x.length) ? x[i0 + 1] : 0;
      out[i] = a + (b - a) * t;
    }
    return out;
  }

  function resampleCubic(x, fromRate, toRate) {
    if (fromRate === toRate) return x;
    var ratio = fromRate / toRate;
    var len = Math.max(1, Math.floor((x.length - 1) / ratio));
    var out = new Float32Array(len);
    for (var i = 0; i < len; i++) out[i] = cubicAt(x, i * ratio);
    return out;
  }

  function cubicAt(x, pos) {
    var n = x.length;
    if (pos <= 0) return x[0] || 0;
    if (pos >= n - 1) return x[n - 1] || 0;
    var i = Math.floor(pos);
    var t = pos - i;
    var i0 = i > 0 ? i - 1 : 0;
    var i2 = i + 1 < n ? i + 1 : n - 1;
    var i3 = i + 2 < n ? i + 2 : n - 1;
    var y0 = x[i0], y1 = x[i], y2 = x[i2], y3 = x[i3];
    var a = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
    var b = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    var c = -0.5 * y0 + 0.5 * y2;
    return ((a * t + b) * t + c) * t + y1;
  }

  /* ---------------- pitch track (YIN) ---------------- */
  function pitchTrack(x, rate) {
    var N = 512, HOP = 320;
    var fmin = 65, fmax = 1100;
    var tauMin = Math.max(2, Math.floor(rate / fmax));
    var tauMax = Math.min(N - 64, Math.ceil(rate / fmin));
    var W = N - tauMax;
    var M = 1024;
    var fft = new FFT(M);
    var aRe = fft.re, aIm = fft.im;
    var faRe = new Float64Array(M), faIm = new Float64Array(M);
    var A = new Float64Array(M), B = new Float64Array(M);
    var prefix = new Float64Array(N + 1);
    var frames = Math.max(0, Math.floor((x.length - N) / HOP) + 1);
    var f0 = new Float32Array(frames), clar = new Float32Array(frames);
    var d = new Float64Array(tauMax + 2), dn = new Float64Array(tauMax + 2);
    var i, tau, f;

    for (f = 0; f < frames; f++) {
      var off = f * HOP;
      prefix[0] = 0;
      for (i = 0; i < N; i++) { var v = x[off + i]; prefix[i + 1] = prefix[i] + v * v; }
      var energy = prefix[N];
      if (energy / N < 1e-6) { f0[f] = 0; clar[f] = 0; continue; }

      A.fill(0); B.fill(0);
      for (i = 0; i < W; i++) { A[i] = x[off + i]; B[i] = x[off + i]; }
      for (i = W; i < W + tauMax; i++) B[i] = x[off + i];

      for (i = 0; i < M; i++) { aRe[i] = A[i]; aIm[i] = 0; }
      fft.forward();
      for (i = 0; i < M; i++) { faRe[i] = aRe[i]; faIm[i] = aIm[i]; }
      for (i = 0; i < M; i++) { aRe[i] = B[i]; aIm[i] = 0; }
      fft.forward();
      for (i = 0; i < M; i++) {
        var br = aRe[i], bi = aIm[i], xr = faRe[i], xi = -faIm[i];
        aRe[i] = xr * br - xi * bi;
        aIm[i] = xr * bi + xi * br;
      }
      fft.inverse();

      var E1 = prefix[W];
      for (tau = 1; tau <= tauMax; tau++) {
        var E2 = prefix[tau + W] - prefix[tau];
        var dd = E1 + E2 - 2 * aRe[tau];
        d[tau] = dd > 0 ? dd : 0;
      }
      dn[0] = 1;
      var running = 0;
      for (tau = 1; tau <= tauMax; tau++) {
        running += d[tau];
        dn[tau] = running > 0 ? d[tau] * tau / running : 1;
      }

      var best = -1;
      for (tau = tauMin; tau <= tauMax; tau++) {
        if (dn[tau] < 0.15) {
          while (tau + 1 <= tauMax && dn[tau + 1] < dn[tau]) tau++;
          best = tau;
          break;
        }
      }
      if (best < 0) {
        var mn = Infinity;
        for (tau = tauMin; tau <= tauMax; tau++) if (dn[tau] < mn) { mn = dn[tau]; best = tau; }
        if (mn > 0.55) { f0[f] = 0; clar[f] = 0; continue; }
      }
      var y0 = best > 1 ? dn[best - 1] : dn[best];
      var y1 = dn[best];
      var y2 = best + 1 <= tauMax ? dn[best + 1] : dn[best];
      var den = y0 - 2 * y1 + y2;
      var sh = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
      if (sh > 1) sh = 1; else if (sh < -1) sh = -1;
      f0[f] = rate / (best + sh);
      clar[f] = Math.max(0, 1 - y1);
    }
    return { f0: f0, clarity: clar, hop: HOP, rate: rate, frameDur: HOP / rate };
  }

  /* ---------------- notes ---------------- */
  function buildNotes(track, opts) {
    opts = opts || {};
    var f0 = track.f0, clar = track.clarity, n = f0.length;
    var fd = track.frameDur;
    var midi = new Float32Array(n);
    var i;
    for (i = 0; i < n; i++) midi[i] = f0[i] > 0 ? 69 + 12 * Math.log2(f0[i] / 440) : NaN;

    // median smoothing over voiced frames (window 5)
    var sm = new Float32Array(n);
    for (i = 0; i < n; i++) {
      var win = [];
      for (var k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) {
        if (!isNaN(midi[k]) && clar[k] > 0.35) win.push(midi[k]);
      }
      if (win.length) { win.sort(function (a, b) { return a - b; }); sm[i] = win[win.length >> 1]; }
      else sm[i] = NaN;
    }

    var segs = [];
    var cur = null, cand = 0, candVal = 0;
    for (i = 0; i < n; i++) {
      var t = i * fd;
      var m = sm[i];
      if (isNaN(m)) { if (cur) cur.t1 = t + fd; continue; }
      if (!cur) {
        cur = { t0: t, t1: t + fd, midi: m, sum: m, cnt: 1 };
        segs.push(cur);
        continue;
      }
      if (Math.abs(m - cur.midi) > 0.62) {
        var rv = Math.round(m);
        if (cand && rv === candVal) cand++;
        else { cand = 1; candVal = rv; }
        if (cand >= 2) {
          cur.t1 = t;
          cur = { t0: t, t1: t + fd, midi: m, sum: m, cnt: 1 };
          segs.push(cur);
          cand = 0;
        } else {
          cur.t1 = t + fd;
        }
      } else {
        cand = 0;
        cur.sum += m; cur.cnt++;
        cur.midi = cur.sum / cur.cnt;
        cur.t1 = t + fd;
      }
    }
    // merge too-short segments into the previous one
    var minDur = opts.minDur || 0.1;
    var out = [];
    for (i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (out.length && (s.t1 - s.t0) < minDur) { out[out.length - 1].t1 = s.t1; continue; }
      out.push({ t0: s.t0, t1: s.t1, midi: s.midi });
    }
    return out;
  }

  /* ---------------- key ---------------- */
  var KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function pearson(a, b) {
    var n = a.length, ma = 0, mb = 0, i;
    for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    var num = 0, da = 0, db = 0;
    for (i = 0; i < n; i++) {
      var x = a[i] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    return (da > 0 && db > 0) ? num / Math.sqrt(da * db) : 0;
  }

  function detectKey(notes, totalDur) {
    var hist = new Float64Array(12);
    var i, d;
    for (i = 0; i < notes.length; i++) {
      d = Math.max(0.02, notes[i].t1 - notes[i].t0);
      var pc = ((Math.round(notes[i].midi) % 12) + 12) % 12;
      hist[pc] += d;
    }
    var sum = 0;
    for (i = 0; i < 12; i++) sum += hist[i];
    if (sum <= 0) return { tonic: 0, mode: 'major', score: 0, confident: false };

    var best = null;
    for (var tonic = 0; tonic < 12; tonic++) {
      var rotMaj = [], rotMin = [];
      for (i = 0; i < 12; i++) {
        rotMaj.push(KK_MAJOR[(i - tonic + 12) % 12]);
        rotMin.push(KK_MINOR[(i - tonic + 12) % 12]);
      }
      var h = Array.prototype.slice.call(hist);
      var cm = pearson(h, rotMaj), cn = pearson(h, rotMin);
      if (!best || cm > best.score) best = { tonic: tonic, mode: 'major', score: cm };
      if (cn > best.score) best = { tonic: tonic, mode: 'minor', score: cn };
    }
    best.confident = best.score > 0.5;
    best.hist = hist;
    return best;
  }

  function keyName(key) {
    return NOTE_NAMES[key.tonic] + ' ' + key.mode;
  }

  /* ---------------- intervals ---------------- */
  var INTERVALS = [
    { id: 'd3', label: 'تالتة فوق', type: 'deg', steps: 2 },
    { id: 'd5', label: 'خامسة فوق', type: 'deg', steps: 4 },
    { id: 'd2', label: 'تانية فوق', type: 'deg', steps: 1 },
    { id: 'd4', label: 'رابعة فوق', type: 'deg', steps: 3 },
    { id: 'd6', label: 'سادسة فوق', type: 'deg', steps: 5 },
    { id: 'o8', label: 'أوكتاف فوق', type: 'semi', value: 12 },
    { id: 'd3b', label: 'تالتة تحت', type: 'deg', steps: -2 },
    { id: 'd5b', label: 'خامسة تحت', type: 'deg', steps: -4 },
    { id: 'o8b', label: 'أوكتاف تحت', type: 'semi', value: -12 },
    { id: 's3', label: 'نص ٣ فوق', type: 'semi', value: 3 },
    { id: 's4', label: 'نص ٤ فوق', type: 'semi', value: 4 },
    { id: 's5', label: 'نص ٥ فوق', type: 'semi', value: 5 },
    { id: 's7', label: 'نص ٧ فوق', type: 'semi', value: 7 }
  ];
  function intervalById(id) {
    for (var i = 0; i < INTERVALS.length; i++) if (INTERVALS[i].id === id) return INTERVALS[i];
    return INTERVALS[0];
  }

  function semisFor(midi, key, iv) {
    if (iv.type === 'semi') return iv.value;
    var scale = key.mode === 'major' ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10];
    var pc = ((Math.round(midi) - key.tonic) % 12 + 12) % 12;
    var deg = 0, bestD = 99;
    for (var k = 0; k < 7; k++) {
      var diff = Math.abs(scale[k] - pc);
      if (diff > 6) diff = 12 - diff;
      if (diff < bestD) { bestD = diff; deg = k; }
    }
    var td = deg + iv.steps;
    var oct = Math.floor(td / 7);
    var idx = ((td % 7) + 7) % 7;
    var target = scale[idx] + 12 * oct;
    return target - pc;
  }

  // shift segments in samples at `rate`
  function buildShiftSegments(notes, key, iv, totalSamples, rate) {
    var segs = [];
    var lastEnd = 0, lastSemi = 0;
    for (var i = 0; i < notes.length; i++) {
      var n = notes[i];
      var s0 = Math.round(n.t0 * rate);
      var s1 = Math.round(n.t1 * rate);
      if (s0 < 0) s0 = 0;
      if (s1 > totalSamples) s1 = totalSamples;
      if (s1 <= s0) continue;
      var semi = semisFor(n.midi, key, iv);
      if (s0 > lastEnd) {
        var gap = s0 - lastEnd;
        segs.push({ start: lastEnd, end: s0, semi: gap < rate * 0.35 ? lastSemi : 0 });
      }
      segs.push({ start: s0, end: s1, semi: semi });
      lastEnd = s1; lastSemi = semi;
    }
    if (lastEnd < totalSamples) segs.push({ start: lastEnd, end: totalSamples, semi: 0 });
    if (!segs.length) segs.push({ start: 0, end: totalSamples, semi: 0 });
    return segs;
  }

  /* ---------------- pitch shifter (phase vocoder, variable rate) ----------------
     Stretch by r with the analysis hop, then resample the stretched signal
     through a continuous map so the result keeps the original duration.
     Output pitch = input pitch * r at every instant.
  ----------------------------------------------------------------------------- */
  function renderVoice(input, rate, segs, opts) {
    opts = opts || {};
    var N = opts.N || 1024;
    var Hs = N >> 2;
    var half = N >> 1;
    var L = input.length;
    var i, k, m;

    var win = new Float32Array(N);
    for (i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TAU * i / N);

    // pass 1: analysis positions and per-frame ratio
    var p = [], r = [];
    var si = 0, pos = 0;
    while (pos < L) {
      var sIdx = Math.round(pos);
      while (si < segs.length - 1 && sIdx >= segs[si].end) si++;
      var semi = (sIdx >= segs[si].start) ? segs[si].semi : 0;
      var ratio = Math.pow(2, semi / 12);
      p.push(pos); r.push(ratio);
      pos += Hs / ratio;
    }
    var M = p.length;
    if (!M) return new Float32Array(L);

    // pass 2: STFT with phase propagation
    var fft = new FFT(N);
    var re = fft.re, im = fft.im;
    var mag = new Float64Array(half + 1);
    var phase = new Float64Array(half + 1);
    var prevPhase = new Float64Array(half + 1);
    var synPhase = new Float64Array(half + 1);
    var trueFreq = new Float64Array(half + 1);
    var peaks = new Int32Array(half);

    var sLen = M * Hs + N;
    var s = new Float32Array(sLen);

    for (m = 0; m < M; m++) {
      var start = Math.round(p[m]);
      for (i = 0; i < N; i++) {
        var idx = start + i;
        re[i] = (idx < L ? input[idx] : 0) * win[i];
        im[i] = 0;
      }
      fft.forward();
      var maxMag = 0;
      for (k = 0; k <= half; k++) {
        var rr = re[k], ii = im[k];
        mag[k] = Math.sqrt(rr * rr + ii * ii);
        phase[k] = Math.atan2(ii, rr);
        if (mag[k] > maxMag) maxMag = mag[k];
      }
      var delta = (m === 0) ? (Hs / r[0]) : (p[m] - p[m - 1]);
      if (delta < 1) delta = 1;
      var adv = Hs / delta;

      // expected + deviation -> true frequency (rad per delta samples)
      for (k = 1; k < half; k++) {
        var expected = TAU * k * delta / N;
        var dp = phase[k] - prevPhase[k] - expected;
        while (dp > Math.PI) dp -= TAU;
        while (dp < -Math.PI) dp += TAU;
        trueFreq[k] = expected + dp;
      }

      // peaks for identity phase locking
      var np = 0;
      var floorMag = maxMag * 0.002;
      for (k = 2; k < half - 1; k++) {
        if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1] && mag[k] > floorMag) peaks[np++] = k;
      }
      if (np > 0) {
        for (i = 0; i < np; i++) {
          k = peaks[i];
          var sp = synPhase[k] + trueFreq[k] * adv;
          while (sp > Math.PI) sp -= TAU;
          while (sp < -Math.PI) sp += TAU;
          synPhase[k] = sp;
        }
        var pi = 0;
        for (k = 1; k < half; k++) {
          while (pi + 1 < np && (peaks[pi + 1] - k) < (k - peaks[pi])) pi++;
          var pk = peaks[pi];
          synPhase[k] = synPhase[pk] + (phase[k] - phase[pk]);
        }
      } else {
        for (k = 1; k < half; k++) {
          var sp2 = synPhase[k] + trueFreq[k] * adv;
          while (sp2 > Math.PI) sp2 -= TAU;
          while (sp2 < -Math.PI) sp2 += TAU;
          synPhase[k] = sp2;
        }
      }

      // rebuild spectrum
      re[0] = mag[0] * Math.cos(phase[0]); im[0] = mag[0] * Math.sin(phase[0]);
      re[half] = mag[half] * Math.cos(phase[half]); im[half] = mag[half] * Math.sin(phase[half]);
      for (k = 1; k < half; k++) {
        var a = synPhase[k];
        var vr = mag[k] * Math.cos(a), vi = mag[k] * Math.sin(a);
        re[k] = vr; im[k] = vi;
        re[N - k] = vr; im[N - k] = -vi;
      }
      fft.inverse();

      var outPos = m * Hs;
      for (i = 0; i < N; i++) s[outPos + i] += re[i] * win[i];

      for (k = 0; k <= half; k++) prevPhase[k] = phase[k];
    }

    // window normalisation (hann, 75% overlap -> 1.5)
    var g = 1 / 1.5;
    for (i = 0; i < sLen; i++) s[i] *= g;

    // pass 3: continuous resample back to the original timeline
    var out = new Float32Array(L);
    var fm = 0;
    for (var j = 0; j < L; j++) {
      while (fm + 1 < M && p[fm + 1] <= j) fm++;
      var q = fm * Hs + (j - p[fm]) * r[fm];
      out[j] = cubicAt(s, q);
    }
    return out;
  }

  /* ---------------- mix / wav ---------------- */
  function mix(original, voices) {
    var out = new Float32Array(original.length);
    out.set(original);
    for (var v = 0; v < voices.length; v++) {
      var d = voices[v].data, lv = voices[v].level;
      if (!d || !lv) continue;
      var n = Math.min(out.length, d.length);
      for (var i = 0; i < n; i++) out[i] += d[i] * lv;
    }
    var peak = 0;
    for (i = 0; i < out.length; i++) { var a = out[i] < 0 ? -out[i] : out[i]; if (a > peak) peak = a; }
    var gain = 1;
    if (peak > 0.985) {
      gain = 0.985 / peak;
      for (i = 0; i < out.length; i++) out[i] *= gain;
    }
    return { data: out, peak: peak, gain: gain };
  }

  function encodeWav(samples, rate) {
    var n = samples.length;
    var buf = new ArrayBuffer(44 + n * 2);
    var dv = new DataView(buf);
    function str(o, s) { for (var i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true); dv.setUint32(24, rate, true);
    dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, n * 2, true);
    var o = 44;
    for (var i = 0; i < n; i++) {
      var s = samples[i];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      dv.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
    return buf;
  }

  /* ---------------- top level ---------------- */
  // mono Float32 at `rate` -> analysis
  function analyse(mono, rate, opts) {
    opts = opts || {};
    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var detectRate = 8000;
    var low = lowpass(mono, rate, 3400, 2);
    var x8 = resampleLinear(low, rate, detectRate);
    var track = pitchTrack(x8, detectRate);
    var notes = buildNotes(track);
    var key = detectKey(notes, mono.length / rate);
    var t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    return {
      notes: notes,
      key: key,
      pitchMs: t1 - t0,
      voicedRatio: notes.reduce(function (a, n) { return a + (n.t1 - n.t0); }, 0) / (mono.length / rate)
    };
  }

  /* ---------------- whole take ---------------- */
  var WORK_RATE = 16000;

  function prepare(mono, rate) {
    var t0 = now();
    var low = lowpass(mono, rate, 3400, 2);
    var x8 = resampleLinear(low, rate, 8000);
    var track = pitchTrack(x8, 8000);
    var notes = buildNotes(track);
    var key = detectKey(notes, mono.length / rate);
    var ms = now() - t0;

    var work = resampleCubic(lowpass(mono, rate, 7000, 2), rate, WORK_RATE);
    return {
      notes: notes,
      key: key,
      work: work,
      workRate: WORK_RATE,
      ms: ms,
      voicedRatio: notes.reduce(function (a, n) { return a + (n.t1 - n.t0); }, 0) / (mono.length / rate)
    };
  }

  function renderAll(prep, rate, key, ivA, ivB) {
    var t0 = now();
    var out = [];
    var ivs = [ivA, ivB];
    for (var v = 0; v < ivs.length; v++) {
      var iv = typeof ivs[v] === 'string' ? intervalById(ivs[v]) : ivs[v];
      if (!iv) { out.push(null); continue; }
      var segs = buildShiftSegments(prep.notes, key, iv, prep.work.length, prep.workRate);
      var shifted = renderVoice(prep.work, prep.workRate, segs, {});
      var back = (rate === prep.workRate) ? shifted : resampleCubic(shifted, prep.workRate, rate);
      out.push(back);
    }
    return { voices: out, ms: now() - t0 };
  }

  function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  return {
    FFT: FFT,
    lowpass: lowpass,
    resampleLinear: resampleLinear,
    pitchTrack: pitchTrack,
    buildNotes: buildNotes,
    detectKey: detectKey,
    keyName: keyName,
    NOTE_NAMES: NOTE_NAMES,
    INTERVALS: INTERVALS,
    intervalById: intervalById,
    semisFor: semisFor,
    buildShiftSegments: buildShiftSegments,
    renderVoice: renderVoice,
    mix: mix,
    encodeWav: encodeWav,
    analyse: analyse,
    prepare: prepare,
    renderAll: renderAll,
    resampleCubic: resampleCubic,
    WORK_RATE: WORK_RATE
  };
});
