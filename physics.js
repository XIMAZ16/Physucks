/**
 * physics.js
 * Acoustic physics engine for the School Dome Sound Simulation.
 * Covers:
 * 1. Inverse Square Law: I = P / (4 * pi * r^2), beta = 10 * log10(I / I0)
 * 2. Speaker Directivity (angular dispersion attenuation)
 * 3. Diffraction & Sound Shadow behind dome pillars (wavelength-dependent)
 * 4. Wave Interference (phase difference delta_phi = 2 * pi * delta_d / lambda, with optional Delay Alignment)
 * 5. Dome Roof Reflection Ray-Tracing (Law of reflection on parabolic/circular dome arch + Acoustic Panels)
 */

export const DOME_WIDTH = 40;   // meters (X: 0..40)
export const DOME_DEPTH = 28;   // meters (Y: 0..28)
export const DOME_HEIGHT = 12;  // meters (Z: 0..12 in side view)
export const SOUND_SPEED = 343; // m/s at 20°C
export const I0 = 1e-12;        // Threshold of hearing (W/m^2)

// Structural pillars along the two sides of the dome (no pillars in the middle)
export const PILLARS = [
  // Left-side pillars (where speakers are mounted)
  { x: 0.9, y: 1.8, r: 0.5 },
  { x: 0.9, y: 6.5, r: 0.5 },
  { x: 0.9, y: 10.6, r: 0.5 },
  { x: 0.9, y: 17.4, r: 0.5 },
  { x: 0.9, y: 21.5, r: 0.5 },
  { x: 0.9, y: 26.2, r: 0.5 },
  // Right-side opposite pillars
  { x: 39.1, y: 1.8, r: 0.5 },
  { x: 39.1, y: 6.5, r: 0.5 },
  { x: 39.1, y: 10.6, r: 0.5 },
  { x: 39.1, y: 17.4, r: 0.5 },
  { x: 39.1, y: 21.5, r: 0.5 },
  { x: 39.1, y: 26.2, r: 0.5 },
];

export const PRESETS = {
  before: {
    name: 'ปัญหาเดิม (Before)',
    description: 'ลำโพง 6 ตัวติดเสาฝั่งซ้ายข้างเดียว มุมกระจายแคบ ไม่ปรับมุมก้ม และไม่มีแผ่นซับเสียง',
    freq: 1000,
    tiltDeg: 5, // Aimed too flat -> hits dome roof & causes dead zones far away
    panelsEnabled: false,
    delayAlignment: false,
    showInterference: true,
    speakers: [
      { id: 1, x: 1.5, y: 1.8, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S1' },
      { id: 2, x: 1.5, y: 6.5, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S2' },
      { id: 3, x: 1.5, y: 10.6, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S3' },
      { id: 4, x: 1.5, y: 17.4, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S4' },
      { id: 5, x: 1.5, y: 21.5, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S5' },
      { id: 6, x: 1.5, y: 26.2, power: 135, angleDeg: 0, beamDeg: 50, delayMs: 0, label: 'S6' },
    ],
  },
  after: {
    name: 'หลังแก้ปัญหา (After)',
    description: 'กระจายลำโพงไปติดเสาฝั่งตรงข้ามด้วย + ปรับมุมกระจายกว้าง + มุมก้มลงพื้น + หน่วงเวลาและติดแผ่นซับเสียง',
    freq: 1000,
    tiltDeg: 28,
    panelsEnabled: true,
    delayAlignment: true,
    showInterference: true,
    speakers: [
      { id: 1, x: 1.5, y: 3.5, power: 95, angleDeg: 10, beamDeg: 95, delayMs: 0, label: 'S1' },
      { id: 2, x: 1.5, y: 10.6, power: 95, angleDeg: 4, beamDeg: 95, delayMs: 0, label: 'S2' },
      { id: 3, x: 1.5, y: 17.4, power: 95, angleDeg: -4, beamDeg: 95, delayMs: 0, label: 'S3' },
      { id: 4, x: 1.5, y: 24.5, power: 95, angleDeg: -10, beamDeg: 95, delayMs: 0, label: 'S4' },
      { id: 5, x: 38.5, y: 6.5, power: 85, angleDeg: 180, beamDeg: 100, delayMs: 108, label: 'เสาขวา 1' },
      { id: 6, x: 38.5, y: 21.5, power: 85, angleDeg: 180, beamDeg: 100, delayMs: 108, label: 'เสาขวา 2' },
    ],
  },
};

/**
 * Check if line segment AB intersects circle C(cx, cy, r)
 */
export function segmentIntersectsCircle(ax, ay, bx, by, cx, cy, r) {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - cx;
  const fy = ay - cy;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return false;
  let t = -(fx * dx + fy * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const closestX = ax + t * dx;
  const closestY = ay + t * dy;
  const distSq = (closestX - cx) ** 2 + (closestY - cy) ** 2;
  return distSq <= r * r;
}

/**
 * Shortest angular difference in radians [-pi, pi]
 */
function angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/**
 * Evaluate acoustic field at point (px, py)
 * Returns { db, intensity, shadowFactor, interferenceFactor, reverbLevel, nearestDist }
 */
export function evaluatePoint(px, py, state) {
  const { speakers, freq, panelsEnabled, delayAlignment, tiltDeg } = state;
  if (!speakers || speakers.length === 0) {
    return { db: 30, intensity: 1e-9, shadowFactor: 1, interferenceFactor: 1, reverbLevel: 0, nearestDist: 99 };
  }

  const lambda = SOUND_SPEED / freq;
  const k = (2 * Math.PI) / lambda;

  let totalReal = 0;
  let totalImag = 0;
  let totalIncoherentIntensity = 0;
  let minShadow = 1;
  let nearestDist = Infinity;

  // Reference speaker (speaker 0) for delay alignment calculation
  const refSpk = speakers[0];

  for (let i = 0; i < speakers.length; i++) {
    const s = speakers[i];
    const dx = px - s.x;
    const dy = py - s.y;
    const r = Math.max(0.8, Math.hypot(dx, dy));
    if (r < nearestDist) nearestDist = r;

    // 1. Inverse Square Law (convert electrical speaker Watts -> acoustic power ~0.015% efficiency + audience/air absorption)
    const acousticPower = s.power * 0.00014;
    const airAbsorption = Math.exp(-0.045 * r);
    const baseI = (acousticPower / (4 * Math.PI * r * r)) * airAbsorption;

    // 2. Directivity / Dispersion Angle
    const theta = Math.atan2(dy, dx);
    const spkAngle = (s.angleDeg * Math.PI) / 180;
    const halfBeam = ((s.beamDeg || 75) * Math.PI) / 360;
    const diff = Math.abs(angleDiff(theta, spkAngle));
    let dirGain = 1.0;
    if (diff > halfBeam) {
      const over = (diff - halfBeam) / (Math.PI - halfBeam + 0.01);
      dirGain = Math.max(0.06, Math.exp(-3.8 * over));
    } else {
      dirGain = 0.65 + 0.35 * Math.cos((diff / halfBeam) * (Math.PI / 2));
    }

    // Tilt factor: if aimed too flat (small tiltDeg), far distances get slightly less direct high-freq energy,
    // while aimed downward (25-35 deg) distributes evenly
    const tiltRad = (tiltDeg * Math.PI) / 180;
    const optimalTilt = Math.atan2(3.5, Math.max(4, r));
    const tiltMismatch = Math.abs(tiltRad - optimalTilt);
    const tiltGain = Math.max(0.45, 1 - 0.35 * tiltMismatch);

    // 3. Pillar Obstruction & Diffraction (Sound Shadow) with fast AABB skip
    let shadow = 1.0;
    const minX = Math.min(s.x, px) - 0.55;
    const maxX = Math.max(s.x, px) + 0.55;
    if (minX <= 1.4 || maxX >= 38.6) {
      for (const pil of PILLARS) {
        if (pil.x < minX || pil.x > maxX) continue;
        if (segmentIntersectsCircle(s.x, s.y, px, py, pil.x, pil.y, pil.r)) {
          const diffractionEase = Math.min(0.85, lambda / (2 * pil.r));
          shadow *= 0.14 + 0.55 * diffractionEase;
        }
      }
    }
    if (shadow < minShadow) minShadow = shadow;

    const effI = baseI * dirGain * tiltGain * shadow;
    totalIncoherentIntensity += effI;

    // 4. Phase & Interference
    // Effective delay in distance = c * delayMs / 1000
    let delayDist = 0;
    if (delayAlignment && i > 0) {
      // Align delay along the dome's longitudinal axis (X) relative to front-most speaker
      delayDist = Math.max(0, s.x - refSpk.x);
    } else if (s.delayMs) {
      delayDist = (s.delayMs / 1000) * SOUND_SPEED;
    }

    const amp = Math.sqrt(effI);
    const phase = k * (r + delayDist);
    totalReal += amp * Math.cos(phase);
    totalImag += amp * Math.sin(phase);
  }

  const coherentIntensity = totalReal * totalReal + totalImag * totalImag;
  // Blend coherent + diffuse field (real rooms/domes have partial diffuse reflection)
  const diffuseMix = panelsEnabled ? 0.25 : 0.45;
  const finalIntensity = (1 - diffuseMix) * coherentIntensity + diffuseMix * totalIncoherentIntensity;

  const interferenceFactor =
    totalIncoherentIntensity > 1e-12 ? coherentIntensity / totalIncoherentIntensity : 1;

  // Dome roof focusing & reverberation contribution
  // Roof focuses sound around center (x ~ 18-26, y ~ 10-18) when panels are off & tilt is low
  const centerDist = Math.hypot((px - 22) / 10, (py - 14) / 7);
  const focusingBoost = !panelsEnabled && tiltDeg < 15 ? Math.max(0, 1 - centerDist) * 0.45 : 0;
  const reverbLevel = panelsEnabled
    ? 0.10
    : Math.min(0.95, 0.35 + (1 - Math.min(1, tiltDeg / 35)) * 0.4 + focusingBoost);

  const boostedIntensity = finalIntensity * (1 + focusingBoost * 1.8);
  const db = Math.max(32, Math.min(105, 10 * Math.log10(Math.max(I0, boostedIntensity) / I0)));

  return {
    db,
    intensity: boostedIntensity,
    shadowFactor: minShadow,
    interferenceFactor,
    reverbLevel,
    nearestDist,
  };
}

/**
 * Compute coverage metrics across the entire dome grid
 */
export function computeCoverageStats(state) {
  const cols = 40;
  const rows = 28;
  let clearCount = 0;
  let deadCount = 0;
  let loudCount = 0;
  let sumDb = 0;
  let minDb = Infinity;
  let maxDb = -Infinity;

  for (let gx = 0.5; gx < DOME_WIDTH; gx += DOME_WIDTH / cols) {
    for (let gy = 0.5; gy < DOME_DEPTH; gy += DOME_DEPTH / rows) {
      const { db } = evaluatePoint(gx, gy, state);
      sumDb += db;
      if (db < minDb) minDb = db;
      if (db > maxDb) maxDb = db;
      if (db >= 65 && db <= 88) clearCount++;
      else if (db < 60) deadCount++;
      else if (db > 88) loudCount++;
    }
  }

  const total = cols * rows;
  return {
    clearPct: Math.round((clearCount / total) * 100),
    deadPct: Math.round((deadCount / total) * 100),
    loudPct: Math.round((loudCount / total) * 100),
    avgDb: (sumDb / total).toFixed(1),
    minDb: minDb.toFixed(1),
    maxDb: maxDb.toFixed(1),
  };
}

/**
 * Dome Roof Profile (Side View: X in [0, 40], Z = height in meters)
 * Arch from z=6.5m at walls (x=0, x=40) to z=12m at center (x=20)
 */
export function getDomeRoofZ(x) {
  const norm = (x - DOME_WIDTH / 2) / (DOME_WIDTH / 2); // -1 .. 1
  return 12 - 5.5 * norm * norm;
}

/**
 * Derivative dZ/dX of dome roof for surface normal calculation
 */
export function getDomeRoofSlope(x) {
  const halfW = DOME_WIDTH / 2;
  return (-11 * (x - halfW)) / (halfW * halfW);
}

/**
 * Derive representative Side-View speaker positions from current speakers
 */
export function getSideViewSpeakers(speakers) {
  if (!speakers || speakers.length === 0) return [];
  const zones = [
    { filter: (s) => s.x <= 12, z: 4.5 },
    { filter: (s) => s.x > 12 && s.x <= 26, z: 5.0 },
    { filter: (s) => s.x > 26, z: 4.5 },
  ];
  const result = [];
  for (const zone of zones) {
    const group = speakers.filter(zone.filter);
    if (group.length > 0) {
      const avgX = group.reduce((sum, s) => sum + s.x, 0) / group.length;
      const avgCos = group.reduce((sum, s) => sum + Math.cos((s.angleDeg * Math.PI) / 180), 0) / group.length;
      const avgBeam = group.reduce((sum, s) => sum + (s.beamDeg || 75), 0) / group.length;
      result.push({
        x: avgX,
        z: zone.z,
        dir: avgCos >= 0 ? 1 : -1,
        spreadDeg: Math.min(72, Math.max(42, avgBeam * 0.72)),
      });
    }
  }
  return result;
}

/**
 * Trace 2D sound rays in Side View (X, Z) from speaker positions
 * Shows direct rays + reflected rays off the curved dome roof
 */
export function traceDomeRays(state) {
  const { tiltDeg, panelsEnabled, speakers } = state;
  const rays = [];
  const sideSpeakers = getSideViewSpeakers(speakers);
  const numRays = 9;

  for (const spk of sideSpeakers) {
    for (let i = 0; i < numRays; i++) {
      const offsetDeg = -spk.spreadDeg / 2 + (i / (numRays - 1)) * spk.spreadDeg;
      // TiltDeg positive = aimed downward; 0 = horizontal
      const launchAngleRad = ((-tiltDeg + offsetDeg) * Math.PI) / 180;
      let vx = spk.dir * Math.cos(launchAngleRad);
      let vz = Math.sin(launchAngleRad);

      const points = [{ x: spk.x, z: spk.z }];
      let cx = spk.x;
      let cz = spk.z;
      let absorbed = false;
      let reflected = false;

      // March ray forward in small steps
      const step = 0.25;
      for (let s = 0; s < 220; s++) {
        cx += vx * step;
        cz += vz * step;

        // Floor hit (listener ear height ~ 1.5m)
        if (cz <= 1.2) {
          points.push({ x: cx, z: 1.2 });
          break;
        }
        // Wall bounds
        if (cx <= 0 || cx >= DOME_WIDTH) {
          points.push({ x: Math.max(0, Math.min(DOME_WIDTH, cx)), z: cz });
          break;
        }

        // Roof hit
        const roofZ = getDomeRoofZ(cx);
        if (cz >= roofZ) {
          points.push({ x: cx, z: roofZ });
          if (panelsEnabled) {
            absorbed = true;
            break;
          }
          // Reflect off curved roof
          const slope = getDomeRoofSlope(cx);
          // Tangent = (1, slope), inward normal = (slope, -1) normalized
          const nLen = Math.hypot(slope, -1);
          const nx = slope / nLen;
          const nz = -1 / nLen;
          const dot = vx * nx + vz * nz;
          vx = vx - 2 * dot * nx;
          vz = vz - 2 * dot * nz;
          cz = roofZ - 0.08;
          reflected = true;
        }
      }

      if (points.length === 1) {
        points.push({ x: cx, z: cz });
      }
      rays.push({ points, absorbed, reflected });
    }
  }

  return rays;
}
