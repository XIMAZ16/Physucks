/**
 * audio.js
 * Web Audio API Acoustic Simulator.
 * Synthesizes a realistic school announcement / speech-like tone or pure test tone
 * and applies real-time physics effects based on the listener's position:
 * - Inverse Square Law Gain
 * - Pillar Diffraction Low-Pass Filter (muffled highs behind pillars)
 * - Dome Roof Echo / Reverberation Delay
 * - Wave Interference Comb/Amplitude modulation
 */

export class AcousticAudioEngine {
  constructor() {
    this.ctx = null;
    this.isPlaying = false;
    this.mode = 'speech'; // 'speech' | 'tone'
    this.masterGain = null;
    this.filterNode = null;
    this.delayNode = null;
    this.feedbackGain = null;
    this.wetGain = null;
    this.dryGain = null;
    this.oscNodes = [];
    this.speechTimer = null;
  }

  init() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 0.0;

    // Low-pass filter for pillar sound shadow (diffraction)
    this.filterNode = this.ctx.createBiquadFilter();
    this.filterNode.type = 'lowpass';
    this.filterNode.frequency.value = 12000;
    this.filterNode.Q.value = 0.7;

    // Echo / Reverb network for dome roof reflection
    this.dryGain = this.ctx.createGain();
    this.dryGain.gain.value = 0.85;

    this.delayNode = this.ctx.createDelay(1.0);
    this.delayNode.delayTime.value = 0.14; // ~48m round-trip echo

    this.feedbackGain = this.ctx.createGain();
    this.feedbackGain.gain.value = 0.35;

    this.wetGain = this.ctx.createGain();
    this.wetGain.gain.value = 0.3;

    // Routing: source -> filterNode -> (dryGain + delayNode->feedback->wetGain) -> masterGain -> destination
    this.filterNode.connect(this.dryGain);
    this.dryGain.connect(this.masterGain);

    this.filterNode.connect(this.delayNode);
    this.delayNode.connect(this.feedbackGain);
    this.feedbackGain.connect(this.delayNode);
    this.delayNode.connect(this.wetGain);
    this.wetGain.connect(this.masterGain);

    this.masterGain.connect(this.ctx.destination);
  }

  start(mode = 'speech', freq = 1000) {
    this.init();
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
    this.stopSources();
    this.mode = mode;
    this.isPlaying = true;

    if (mode === 'tone') {
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const g = this.ctx.createGain();
      g.gain.value = 0.25;
      osc.connect(g);
      g.connect(this.filterNode);
      osc.start();
      this.oscNodes.push(osc);
    } else {
      // Synthesize rhythmic school announcement / formant-like chime + voice cadence
      this._startAnnouncementLoop();
    }
  }

  _startAnnouncementLoop() {
    const playSyllable = () => {
      if (!this.isPlaying || this.mode !== 'speech') return;
      const now = this.ctx.currentTime;

      // Carrier + harmonic to simulate clear vocal announcement
      const baseFreq = 160 + Math.random() * 65;
      const osc1 = this.ctx.createOscillator();
      const osc2 = this.ctx.createOscillator();
      const env = this.ctx.createGain();

      osc1.type = 'sawtooth';
      osc1.frequency.setValueAtTime(baseFreq, now);
      osc1.frequency.exponentialRampToValueAtTime(baseFreq * 1.15, now + 0.12);

      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(baseFreq * 2.5, now);

      // Formant bandpass
      const formant = this.ctx.createBiquadFilter();
      formant.type = 'bandpass';
      formant.frequency.value = 700 + Math.random() * 1400;
      formant.Q.value = 2.2;

      env.gain.setValueAtTime(0.001, now);
      env.gain.linearRampToValueAtTime(0.32, now + 0.03);
      env.gain.exponentialRampToValueAtTime(0.001, now + 0.22);

      osc1.connect(formant);
      osc2.connect(formant);
      formant.connect(env);
      env.connect(this.filterNode);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.24);
      osc2.stop(now + 0.24);

      const nextDelay = 210 + Math.random() * 160;
      this.speechTimer = setTimeout(playSyllable, nextDelay);
    };

    playSyllable();
  }

  stopSources() {
    if (this.speechTimer) {
      clearTimeout(this.speechTimer);
      this.speechTimer = null;
    }
    for (const osc of this.oscNodes) {
      try {
        osc.stop();
        osc.disconnect();
      } catch (_) {}
    }
    this.oscNodes = [];
  }

  stop() {
    this.isPlaying = false;
    this.stopSources();
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
    }
  }

  updateParams({ db, shadowFactor, reverbLevel, interferenceFactor, freq }) {
    if (!this.ctx || !this.isPlaying) return;
    const now = this.ctx.currentTime;

    // Map dB (42..94) to a clear audible gain curve (0.015 .. 0.92)
    // Apply slight attenuation if standing at a destructive interference node
    const interferenceGain = interferenceFactor < 0.45 ? 0.68 + 0.32 * (interferenceFactor / 0.45) : 1.0;
    const normDb = Math.max(0, Math.min(1, (db - 42) / 50));
    const targetGain = (0.015 + Math.pow(normDb, 2.2) * 0.90) * interferenceGain;
    this.masterGain.gain.setTargetAtTime(targetGain, now, 0.04);

    // Shadow factor -> Low-pass cutoff (muffled when < 0.5)
    const cutoff = 450 + shadowFactor * 11500;
    this.filterNode.frequency.setTargetAtTime(cutoff, now, 0.05);
    this.filterNode.Q.setTargetAtTime(interferenceFactor < 0.4 ? 3.2 : 0.7, now, 0.05);

    // Reverb / Echo from dome roof
    this.wetGain.gain.setTargetAtTime(reverbLevel * 0.65, now, 0.05);
    this.feedbackGain.gain.setTargetAtTime(reverbLevel * 0.55, now, 0.05);
    this.dryGain.gain.setTargetAtTime(1 - reverbLevel * 0.35, now, 0.05);

    // Update tone frequency if in tone mode
    if (this.mode === 'tone' && this.oscNodes[0]) {
      this.oscNodes[0].frequency.setTargetAtTime(freq, now, 0.04);
    }
  }
}
