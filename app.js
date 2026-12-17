import {
  DOME_WIDTH,
  DOME_DEPTH,
  DOME_HEIGHT,
  SOUND_SPEED,
  PILLARS,
  PRESETS,
  evaluatePoint,
  computeCoverageStats,
  getDomeRoofZ,
  getSideViewSpeakers,
  traceDomeRays,
} from './physics.js?v=3';
import { AcousticAudioEngine } from './audio.js?v=3';

const heatmapCanvas = document.getElementById('heatmapCanvas');
const hCtx = heatmapCanvas.getContext('2d');
const rayCanvas = document.getElementById('rayCanvas');
const rCtx = rayCanvas.getContext('2d');

const audioEngine = new AcousticAudioEngine();

// Offscreen canvas for smooth fast heatmap rendering + caching
const HM_COLS = 64;
const HM_ROWS = 44;
const offscreen = document.createElement('canvas');
offscreen.width = HM_COLS;
offscreen.height = HM_ROWS;
const offCtx = offscreen.getContext('2d');

let cachedStats = { clearPct: 0, deadPct: 0, loudPct: 0, avgDb: '0', minDb: '0', maxDb: '0' };
let cachedRays = [];
let heatmapDirty = true;
let raysDirty = true;
let rafId = null;

// Application State
const state = {
  preset: 'before',
  freq: 1000,
  tiltDeg: 5,
  panelsEnabled: false,
  delayAlignment: false,
  showInterference: true,
  showBeams: true,
  speakers: [],
  listener: { x: 32, y: 14 }, // Starts on the far side opposite the stage
  selectedSpeakerId: null,
  dragging: null, // { type: 'listener' | 'speaker', id?: number }
};

// DOM Elements
const presetBtns = document.querySelectorAll('.preset-btn');
const rngFreq = document.getElementById('rngFreq');
const lblFreq = document.getElementById('lblFreq');
const rngTilt = document.getElementById('rngTilt');
const lblTilt = document.getElementById('lblTilt');
const chkPanels = document.getElementById('chkPanels');
const chkDelay = document.getElementById('chkDelay');
const chkInterference = document.getElementById('chkInterference');
const chkBeams = document.getElementById('chkBeams');
const btnAddSpeaker = document.getElementById('btnAddSpeaker');
const btnRemoveSpeaker = document.getElementById('btnRemoveSpeaker');
const selectedSpeakerBox = document.getElementById('selectedSpeakerBox');
const selSpkTitle = document.getElementById('selSpkTitle');
const rngSpkAngle = document.getElementById('rngSpkAngle');
const lblSpkAngle = document.getElementById('lblSpkAngle');
const rngSpkPower = document.getElementById('rngSpkPower');
const lblSpkPower = document.getElementById('lblSpkPower');
const rngSpkBeam = document.getElementById('rngSpkBeam');
const lblSpkBeam = document.getElementById('lblSpkBeam');

const btnPlayAudio = document.getElementById('btnPlayAudio');
const audioModeSelect = document.getElementById('audioMode');

const CANVAS_FONT = "'Plus Jakarta Sans', 'Noto Sans Thai', sans-serif";

// Smooth scientific color mapping for dB (42 .. 94)
function dbToRGB(db) {
  const t = Math.max(0, Math.min(1, (db - 44) / 48));
  const stops = [
    [0.0, [30, 41, 105]],   // Deep indigo (<50 dB)
    [0.25, [14, 116, 168]], // Ocean blue (~56 dB)
    [0.52, [34, 185, 110]], // Clear emerald (68-78 dB)
    [0.78, [234, 179, 8]],  // Warm amber (82-86 dB)
    [1.0, [244, 63, 94]],   // Coral red (>92 dB)
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t >= t0 && t <= t1) {
      const f = (t - t0) / (t1 - t0);
      return [
        Math.round(c0[0] + f * (c1[0] - c0[0])),
        Math.round(c0[1] + f * (c1[1] - c0[1])),
        Math.round(c0[2] + f * (c1[2] - c0[2])),
      ];
    }
  }
  return [244, 63, 94];
}

function loadPreset(key) {
  if (key === 'custom') {
    setActivePresetBtn('custom');
    return;
  }
  const p = PRESETS[key];
  state.preset = key;
  state.freq = p.freq;
  state.tiltDeg = p.tiltDeg;
  state.panelsEnabled = p.panelsEnabled;
  state.delayAlignment = p.delayAlignment;
  state.speakers = p.speakers.map((s) => ({ ...s }));
  state.selectedSpeakerId = null;

  // Sync UI controls
  rngFreq.value = state.freq;
  rngTilt.value = state.tiltDeg;
  chkPanels.checked = state.panelsEnabled;
  chkDelay.checked = state.delayAlignment;
  setActivePresetBtn(key);
  syncSpeakerPanel();
  renderAll();
}

function setActivePresetBtn(key) {
  presetBtns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === key);
  });
}

function markCustom() {
  state.preset = 'custom';
  setActivePresetBtn('custom');
}

function syncSpeakerPanel() {
  const spk = state.speakers.find((s) => s.id === state.selectedSpeakerId);
  if (!spk) {
    selectedSpeakerBox.classList.add('hidden');
    btnRemoveSpeaker.disabled = true;
    return;
  }
  selectedSpeakerBox.classList.remove('hidden');
  btnRemoveSpeaker.disabled = state.speakers.length <= 1;
  selSpkTitle.textContent = `ตั้งค่า: ${spk.label || 'ลำโพง ' + spk.id}`;
  rngSpkAngle.value = spk.angleDeg;
  lblSpkAngle.textContent = `${spk.angleDeg}°`;
  rngSpkPower.value = spk.power;
  lblSpkPower.textContent = `${spk.power} W`;
  rngSpkBeam.value = spk.beamDeg || 75;
  lblSpkBeam.textContent = `${spk.beamDeg || 75}°`;
}

function renderHeatmap() {
  const W = heatmapCanvas.width;
  const H = heatmapCanvas.height;
  const scaleX = W / DOME_WIDTH;
  const scaleY = H / DOME_DEPTH;

  // 1. Recompute Heatmap Grid + Coverage Stats only when field changed
  if (heatmapDirty) {
    const imgData = offCtx.createImageData(HM_COLS, HM_ROWS);
    const data = imgData.data;

    let clearCount = 0;
    let deadCount = 0;
    let loudCount = 0;
    let sumDb = 0;
    let minDb = Infinity;
    let maxDb = -Infinity;

    for (let row = 0; row < HM_ROWS; row++) {
      const wy = ((row + 0.5) / HM_ROWS) * DOME_DEPTH;
      for (let col = 0; col < HM_COLS; col++) {
        const wx = ((col + 0.5) / HM_COLS) * DOME_WIDTH;
        const res = evaluatePoint(wx, wy, state);

        sumDb += res.db;
        if (res.db < minDb) minDb = res.db;
        if (res.db > maxDb) maxDb = res.db;
        if (res.db >= 65 && res.db <= 88) clearCount++;
        else if (res.db < 60) deadCount++;
        else if (res.db > 88) loudCount++;

        let [r, g, b] = dbToRGB(res.db);
        if (state.showInterference && state.speakers.length >= 2 && res.interferenceFactor < 0.35) {
          r = Math.round(r * 0.72);
          g = Math.round(g * 0.72);
          b = Math.round(b * 0.85);
        }

        const idx = (row * HM_COLS + col) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 230;
      }
    }
    offCtx.putImageData(imgData, 0, 0);

    const total = HM_COLS * HM_ROWS;
    cachedStats = {
      clearPct: Math.round((clearCount / total) * 100),
      deadPct: Math.round((deadCount / total) * 100),
      loudPct: Math.round((loudCount / total) * 100),
      avgDb: (sumDb / total).toFixed(1),
      minDb: minDb.toFixed(1),
      maxDb: maxDb.toFixed(1),
    };
    heatmapDirty = false;
  }

  hCtx.clearRect(0, 0, W, H);
  hCtx.imageSmoothingEnabled = true;
  hCtx.drawImage(offscreen, 0, 0, W, H);

  // 2. Subtle Grid lines (every 5m) + distance labels
  hCtx.strokeStyle = 'rgba(255,255,255,0.07)';
  hCtx.lineWidth = 1;
  for (let x = 5; x < DOME_WIDTH; x += 5) {
    hCtx.beginPath();
    hCtx.moveTo(x * scaleX, 0);
    hCtx.lineTo(x * scaleX, H);
    hCtx.stroke();
  }
  for (let y = 5; y < DOME_DEPTH; y += 5) {
    hCtx.beginPath();
    hCtx.moveTo(0, y * scaleY);
    hCtx.lineTo(W, y * scaleY);
    hCtx.stroke();
  }

  hCtx.fillStyle = 'rgba(255, 255, 255, 0.45)';
  hCtx.font = `500 11px ${CANVAS_FONT}`;
  hCtx.textAlign = 'center';
  for (let x = 10; x < DOME_WIDTH; x += 10) {
    hCtx.fillText(`${x}m`, x * scaleX, H - 8);
  }

  // 3. Stage area centered on the left edge
  hCtx.fillStyle = 'rgba(20, 16, 33, 0.88)';
  hCtx.fillRect(0, 11.2 * scaleY, 1.8 * scaleX, 5.6 * scaleY);
  hCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  hCtx.lineWidth = 1.5;
  hCtx.strokeRect(0, 11.2 * scaleY, 1.8 * scaleX, 5.6 * scaleY);
  hCtx.fillStyle = '#f5f3ff';
  hCtx.font = `600 12px ${CANVAS_FONT}`;
  hCtx.save();
  hCtx.translate(0.95 * scaleX, 14 * scaleY);
  hCtx.rotate(-Math.PI / 2);
  hCtx.textAlign = 'center';
  hCtx.fillText('เวที', 0, 4);
  hCtx.restore();

  // 4. Structural Wall Pillars (clean minimal squares, no repetitive text clutter)
  for (const p of PILLARS) {
    const px = p.x * scaleX;
    const py = p.y * scaleY;
    hCtx.fillStyle = 'rgba(20, 16, 33, 0.9)';
    hCtx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    hCtx.lineWidth = 1.5;
    hCtx.beginPath();
    hCtx.roundRect(px - 6, py - 6, 12, 12, 3);
    hCtx.fill();
    hCtx.stroke();
  }

  // 5. Speakers + Dispersion Cones
  for (const s of state.speakers) {
    const sx = s.x * scaleX;
    const sy = s.y * scaleY;
    const rad = (s.angleDeg * Math.PI) / 180;
    const halfBeam = ((s.beamDeg || 75) * Math.PI) / 360;

    if (state.showBeams) {
      hCtx.beginPath();
      hCtx.moveTo(sx, sy);
      hCtx.arc(sx, sy, 9 * scaleX, rad - halfBeam, rad + halfBeam);
      hCtx.closePath();
      hCtx.fillStyle = 'rgba(255, 255, 255, 0.06)';
      hCtx.fill();
      hCtx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      hCtx.setLineDash([4, 4]);
      hCtx.stroke();
      hCtx.setLineDash([]);
    }

    const isSelected = s.id === state.selectedSpeakerId;
    // Direction vector
    hCtx.beginPath();
    hCtx.moveTo(sx, sy);
    hCtx.lineTo(sx + Math.cos(rad) * 18, sy + Math.sin(rad) * 18);
    hCtx.strokeStyle = isSelected ? '#a78bfa' : '#ffffff';
    hCtx.lineWidth = 2.5;
    hCtx.stroke();

    // Speaker dot
    hCtx.beginPath();
    hCtx.arc(sx, sy, 9.5, 0, Math.PI * 2);
    hCtx.fillStyle = isSelected ? '#7c5cff' : '#ffffff';
    hCtx.fill();
    hCtx.lineWidth = 2;
    hCtx.strokeStyle = '#141021';
    hCtx.stroke();

    // Label offset away from wall edge so it stays readable
    const labelX = s.x < 5 ? sx + 22 : s.x > 35 ? sx - 24 : sx;
    const labelY = s.x < 5 || s.x > 35 ? sy + 4 : sy - 15;
    hCtx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    hCtx.font = `600 11px ${CANVAS_FONT}`;
    hCtx.textAlign = 'center';
    hCtx.fillText(s.label || `S${s.id}`, labelX, labelY);
  }

  // 6. Listener Marker + Live dB Pill
  const lx = state.listener.x * scaleX;
  const ly = state.listener.y * scaleY;
  const listenerRes = evaluatePoint(state.listener.x, state.listener.y, state);

  hCtx.beginPath();
  hCtx.arc(lx, ly, 12, 0, Math.PI * 2);
  hCtx.fillStyle = '#ffffff';
  hCtx.fill();
  hCtx.lineWidth = 3;
  hCtx.strokeStyle = '#7c5cff';
  hCtx.stroke();

  hCtx.beginPath();
  hCtx.arc(lx, ly, 4, 0, Math.PI * 2);
  hCtx.fillStyle = '#7c5cff';
  hCtx.fill();

  // Floating pill badge above listener
  const pillText = `ผู้ฟัง · ${listenerRes.db.toFixed(0)} dB`;
  hCtx.font = `600 11.5px ${CANVAS_FONT}`;
  const textW = hCtx.measureText(pillText).width;
  const pillW = textW + 16;
  const pillH = 22;
  const pillX = Math.max(6, Math.min(W - pillW - 6, lx - pillW / 2));
  const pillY = Math.max(6, ly - 38);

  hCtx.fillStyle = 'rgba(20, 16, 33, 0.88)';
  hCtx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  hCtx.lineWidth = 1;
  hCtx.beginPath();
  hCtx.roundRect(pillX, pillY, pillW, pillH, 999);
  hCtx.fill();
  hCtx.stroke();

  hCtx.fillStyle = '#ffffff';
  hCtx.textAlign = 'center';
  hCtx.textBaseline = 'middle';
  hCtx.fillText(pillText, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
  hCtx.textBaseline = 'alphabetic';
}

function renderRayTracing() {
  const W = rayCanvas.width;
  const H = rayCanvas.height;
  const padX = 32;
  const padY = 22;
  const plotW = W - padX * 2;
  const plotH = H - padY * 2;

  const toCanvasX = (wx) => padX + (wx / DOME_WIDTH) * plotW;
  const toCanvasY = (wz) => H - padY - (wz / DOME_HEIGHT) * plotH;

  rCtx.clearRect(0, 0, W, H);

  // Subtle Dome Interior Fill
  rCtx.beginPath();
  rCtx.moveTo(toCanvasX(0), toCanvasY(0));
  for (let x = 0; x <= DOME_WIDTH; x += 0.5) {
    rCtx.lineTo(toCanvasX(x), toCanvasY(getDomeRoofZ(x)));
  }
  rCtx.lineTo(toCanvasX(DOME_WIDTH), toCanvasY(0));
  rCtx.closePath();
  rCtx.fillStyle = 'rgba(255, 255, 255, 0.03)';
  rCtx.fill();

  // Left & Right Wall Pillars
  rCtx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  rCtx.lineWidth = 3;
  rCtx.beginPath();
  rCtx.moveTo(toCanvasX(0), toCanvasY(0));
  rCtx.lineTo(toCanvasX(0), toCanvasY(getDomeRoofZ(0)));
  rCtx.moveTo(toCanvasX(DOME_WIDTH), toCanvasY(0));
  rCtx.lineTo(toCanvasX(DOME_WIDTH), toCanvasY(getDomeRoofZ(DOME_WIDTH)));
  rCtx.stroke();

  // Floor line
  rCtx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
  rCtx.lineWidth = 2;
  rCtx.beginPath();
  rCtx.moveTo(toCanvasX(0), toCanvasY(0));
  rCtx.lineTo(toCanvasX(DOME_WIDTH), toCanvasY(0));
  rCtx.stroke();

  // Curved Dome Roof
  rCtx.beginPath();
  for (let x = 0; x <= DOME_WIDTH; x += 0.5) {
    const z = getDomeRoofZ(x);
    if (x === 0) rCtx.moveTo(toCanvasX(x), toCanvasY(z));
    else rCtx.lineTo(toCanvasX(x), toCanvasY(z));
  }
  rCtx.strokeStyle = state.panelsEnabled ? '#60a5fa' : 'rgba(255, 255, 255, 0.75)';
  rCtx.lineWidth = state.panelsEnabled ? 5 : 2.5;
  rCtx.stroke();

  // Acoustic Panels visual ticks
  if (state.panelsEnabled) {
    rCtx.fillStyle = 'rgba(96, 165, 250, 0.35)';
    for (let x = 4; x <= DOME_WIDTH - 4; x += 2.2) {
      const z = getDomeRoofZ(x);
      rCtx.beginPath();
      rCtx.roundRect(toCanvasX(x) - 5, toCanvasY(z) + 2, 10, 5, 2);
      rCtx.fill();
    }
  }

  // Trace & Draw Sound Rays (cached unless field changed)
  if (raysDirty) {
    cachedRays = traceDomeRays(state);
    raysDirty = false;
  }
  for (const ray of cachedRays) {
    rCtx.beginPath();
    ray.points.forEach((pt, idx) => {
      const cx = toCanvasX(pt.x);
      const cy = toCanvasY(pt.z);
      if (idx === 0) rCtx.moveTo(cx, cy);
      else rCtx.lineTo(cx, cy);
    });
    if (ray.absorbed) {
      rCtx.strokeStyle = 'rgba(96, 165, 250, 0.65)';
      rCtx.setLineDash([4, 4]);
    } else if (ray.reflected) {
      rCtx.strokeStyle = 'rgba(251, 113, 133, 0.78)';
      rCtx.setLineDash([]);
    } else {
      rCtx.strokeStyle = 'rgba(74, 222, 128, 0.72)';
      rCtx.setLineDash([]);
    }
    rCtx.lineWidth = 1.8;
    rCtx.stroke();
    rCtx.setLineDash([]);

    // Draw bounce/absorption dot on roof
    if ((ray.reflected || ray.absorbed) && ray.points.length >= 2) {
      const hit = ray.points[1];
      rCtx.beginPath();
      rCtx.arc(toCanvasX(hit.x), toCanvasY(hit.z), 3.2, 0, Math.PI * 2);
      rCtx.fillStyle = ray.absorbed ? '#60a5fa' : '#fb7185';
      rCtx.fill();
    }
  }

  // Speaker sources in Side View (dynamic positions from state.speakers)
  for (const spk of getSideViewSpeakers(state.speakers)) {
    rCtx.beginPath();
    rCtx.arc(toCanvasX(spk.x), toCanvasY(spk.z), 6, 0, Math.PI * 2);
    rCtx.fillStyle = '#ffffff';
    rCtx.fill();
    rCtx.lineWidth = 2;
    rCtx.strokeStyle = '#7c5cff';
    rCtx.stroke();
  }

  // Listener in Side View (at x = state.listener.x, z = 1.4m)
  const lx = toCanvasX(state.listener.x);
  const ly = toCanvasY(1.4);
  rCtx.beginPath();
  rCtx.arc(lx, ly, 7.5, 0, Math.PI * 2);
  rCtx.fillStyle = '#ffffff';
  rCtx.fill();
  rCtx.lineWidth = 2.5;
  rCtx.strokeStyle = '#7c5cff';
  rCtx.stroke();

  rCtx.fillStyle = 'rgba(255, 255, 255, 0.9)';
  rCtx.font = `600 11px ${CANVAS_FONT}`;
  rCtx.textAlign = 'center';
  rCtx.fillText('ผู้ฟัง', lx, ly - 12);

  // Subtle roof label
  rCtx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  rCtx.font = `500 11px ${CANVAS_FONT}`;
  rCtx.fillText(state.panelsEnabled ? 'หลังคาโดม (ติดแผ่นซับเสียง)' : 'หลังคาโดม (สะท้อนเสียง)', toCanvasX(20), toCanvasY(12) - 7);
}

function updateTelemetryAndStats() {
  const lambda = (SOUND_SPEED / state.freq).toFixed(2);
  lblFreq.textContent = `${state.freq} Hz (λ = ${lambda} m)`;
  lblTilt.textContent = `${state.tiltDeg}°`;

  // Listener point telemetry
  const pt = evaluatePoint(state.listener.x, state.listener.y, state);
  document.getElementById('valDb').textContent = `${pt.db.toFixed(1)} dB`;
  document.getElementById('valDist').textContent = `${pt.nearestDist.toFixed(1)} m`;
  document.getElementById('valShadow').textContent =
    pt.shadowFactor < 0.6 ? 'ติดเสา (เสียงอู้อี้)' : 'โล่ง (ไม่มีเสาบัง)';
  const reverbPct = Math.round(pt.reverbLevel * 100);
  document.getElementById('valReverb').textContent =
    pt.reverbLevel > 0.5 ? `ก้อง ${reverbPct}% (สูง)` : `ก้อง ${reverbPct}% (ต่ำ)`;

  const badge = document.getElementById('statusBadge');
  badge.className = 'status-badge';
  if (pt.db < 60 || pt.shadowFactor < 0.55) {
    badge.textContent = 'จุดอับเสียง / เบา';
    badge.classList.add('dead');
  } else if (pt.reverbLevel > 0.55) {
    badge.textContent = 'ได้ยินแต่ก้อง (Echo)';
    badge.classList.add('echo');
  } else {
    badge.textContent = 'ได้ยินชัดเจน';
    badge.classList.add('clear');
  }

  // Highlight relevant physics notes
  const notes = document.querySelectorAll('#physicsList li');
  notes.forEach((li) => li.classList.remove('highlight'));
  if (pt.nearestDist > 18 && pt.db < 65) {
    document.querySelector('[data-key="inverse"]')?.classList.add('highlight');
  }
  if (pt.shadowFactor < 0.6) {
    document.querySelector('[data-key="shadow"]')?.classList.add('highlight');
  }
  if (state.speakers.length >= 2 && pt.interferenceFactor < 0.45) {
    document.querySelector('[data-key="interference"]')?.classList.add('highlight');
  }
  if (pt.reverbLevel > 0.5) {
    document.querySelector('[data-key="reflection"]')?.classList.add('highlight');
  }

  // Update Audio Engine live parameters
  audioEngine.updateParams({
    db: pt.db,
    shadowFactor: pt.shadowFactor,
    reverbLevel: pt.reverbLevel,
    interferenceFactor: pt.interferenceFactor,
    freq: state.freq,
  });

  // Coverage Stats (computed in renderHeatmap with zero extra cost)
  document.getElementById('statClear').textContent = `${cachedStats.clearPct}%`;
  document.getElementById('barClear').style.width = `${cachedStats.clearPct}%`;
  document.getElementById('statDead').textContent = `${cachedStats.deadPct}%`;
  document.getElementById('barDead').style.width = `${cachedStats.deadPct}%`;
  document.getElementById('statAvg').textContent = cachedStats.avgDb;
  document.getElementById('statMin').textContent = cachedStats.minDb;
  document.getElementById('statMax').textContent = cachedStats.maxDb;
}

function scheduleRender(fieldChanged = true) {
  if (fieldChanged) {
    heatmapDirty = true;
    raysDirty = true;
  }
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    renderHeatmap();
    renderRayTracing();
    updateTelemetryAndStats();
  });
}

function renderAll(fieldChanged = true) {
  scheduleRender(fieldChanged);
}

// Canvas Pointer Interactions (Drag Listener or Speakers)
function getWorldCoords(e) {
  const rect = heatmapCanvas.getBoundingClientRect();
  const cx = (e.clientX - rect.left) * (heatmapCanvas.width / rect.width);
  const cy = (e.clientY - rect.top) * (heatmapCanvas.height / rect.height);
  return {
    wx: Math.max(0.5, Math.min(DOME_WIDTH - 0.5, (cx / heatmapCanvas.width) * DOME_WIDTH)),
    wy: Math.max(0.5, Math.min(DOME_DEPTH - 0.5, (cy / heatmapCanvas.height) * DOME_DEPTH)),
  };
}

heatmapCanvas.addEventListener('pointerdown', (e) => {
  const { wx, wy } = getWorldCoords(e);
  heatmapCanvas.setPointerCapture(e.pointerId);

  // Check if near listener first
  if (Math.hypot(wx - state.listener.x, wy - state.listener.y) < 1.6) {
    state.dragging = { type: 'listener' };
    return;
  }

  // Check if near any speaker
  for (const s of state.speakers) {
    if (Math.hypot(wx - s.x, wy - s.y) < 1.6) {
      state.selectedSpeakerId = s.id;
      state.dragging = { type: 'speaker', id: s.id };
      syncSpeakerPanel();
      renderAll();
      return;
    }
  }

  // Otherwise move listener to clicked spot immediately
  state.listener.x = wx;
  state.listener.y = wy;
  state.dragging = { type: 'listener' };
  renderAll(false);
});

heatmapCanvas.addEventListener('pointermove', (e) => {
  if (!state.dragging) return;
  const { wx, wy } = getWorldCoords(e);
  if (state.dragging.type === 'listener') {
    state.listener.x = wx;
    state.listener.y = wy;
    renderAll(false);
  } else if (state.dragging.type === 'speaker') {
    const spk = state.speakers.find((s) => s.id === state.dragging.id);
    if (spk) {
      spk.x = wx;
      spk.y = wy;
      markCustom();
      renderAll(true);
    }
  }
});

heatmapCanvas.addEventListener('pointerup', () => {
  state.dragging = null;
});

// Event Listeners for Controls
presetBtns.forEach((btn) => {
  btn.addEventListener('click', () => loadPreset(btn.dataset.preset));
});

rngFreq.addEventListener('input', (e) => {
  state.freq = Number(e.target.value);
  renderAll();
});

rngTilt.addEventListener('input', (e) => {
  state.tiltDeg = Number(e.target.value);
  markCustom();
  renderAll();
});

chkPanels.addEventListener('change', (e) => {
  state.panelsEnabled = e.target.checked;
  markCustom();
  renderAll();
});

chkDelay.addEventListener('change', (e) => {
  state.delayAlignment = e.target.checked;
  markCustom();
  renderAll();
});

chkInterference.addEventListener('change', (e) => {
  state.showInterference = e.target.checked;
  renderAll(true);
});

chkBeams.addEventListener('change', (e) => {
  state.showBeams = e.target.checked;
  renderAll(false);
});

btnAddSpeaker.addEventListener('click', () => {
  const nextId = state.speakers.reduce((m, s) => Math.max(m, s.id), 0) + 1;
  state.speakers.push({
    id: nextId,
    x: 18,
    y: 14,
    power: 80,
    angleDeg: 0,
    beamDeg: 85,
    delayMs: 0,
    label: `เสริม ${nextId}`,
  });
  state.selectedSpeakerId = nextId;
  markCustom();
  syncSpeakerPanel();
  renderAll();
});

btnRemoveSpeaker.addEventListener('click', () => {
  if (state.speakers.length <= 1 || !state.selectedSpeakerId) return;
  state.speakers = state.speakers.filter((s) => s.id !== state.selectedSpeakerId);
  state.selectedSpeakerId = null;
  markCustom();
  syncSpeakerPanel();
  renderAll();
});

rngSpkAngle.addEventListener('input', (e) => {
  const spk = state.speakers.find((s) => s.id === state.selectedSpeakerId);
  if (!spk) return;
  spk.angleDeg = Number(e.target.value);
  lblSpkAngle.textContent = `${spk.angleDeg}°`;
  markCustom();
  renderAll();
});

rngSpkPower.addEventListener('input', (e) => {
  const spk = state.speakers.find((s) => s.id === state.selectedSpeakerId);
  if (!spk) return;
  spk.power = Number(e.target.value);
  lblSpkPower.textContent = `${spk.power} W`;
  markCustom();
  renderAll();
});

rngSpkBeam.addEventListener('input', (e) => {
  const spk = state.speakers.find((s) => s.id === state.selectedSpeakerId);
  if (!spk) return;
  spk.beamDeg = Number(e.target.value);
  lblSpkBeam.textContent = `${spk.beamDeg}°`;
  markCustom();
  renderAll();
});

const dockAudioBtn = document.getElementById('dockAudioBtn');

// Audio Playback Controls
btnPlayAudio.addEventListener('click', () => {
  if (audioEngine.isPlaying) {
    audioEngine.stop();
    btnPlayAudio.textContent = 'ทดลองฟังเสียงจุดนี้';
    btnPlayAudio.classList.remove('playing');
    dockAudioBtn?.classList.remove('active');
  } else {
    audioEngine.start(audioModeSelect.value, state.freq);
    btnPlayAudio.textContent = 'หยุดเสียง';
    btnPlayAudio.classList.add('playing');
    dockAudioBtn?.classList.add('active');
    updateTelemetryAndStats();
  }
});

// Modal & Dock Controls
const physicsDialog = document.getElementById('physicsDialog');
const advancedDialog = document.getElementById('advancedDialog');

document.getElementById('btnOpenPhysics')?.addEventListener('click', () => physicsDialog?.showModal());
document.getElementById('dockPhysicsBtn')?.addEventListener('click', () => physicsDialog?.showModal());
document.getElementById('btnOpenAdvanced')?.addEventListener('click', () => advancedDialog?.showModal());
document.getElementById('dockAdvancedBtn')?.addEventListener('click', () => advancedDialog?.showModal());
document.getElementById('dockAudioBtn')?.addEventListener('click', () => btnPlayAudio.click());

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.getElementById(btn.dataset.close)?.close();
  });
});

// Close dialog when clicking backdrop
[physicsDialog, advancedDialog].forEach((dlg) => {
  dlg?.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close();
  });
});

audioModeSelect.addEventListener('change', () => {
  if (audioEngine.isPlaying) {
    audioEngine.start(audioModeSelect.value, state.freq);
    updateTelemetryAndStats();
  }
});

// Initialize
loadPreset('before');
