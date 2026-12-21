/**
 * exercises.js
 * =============================================================================
 * Toda la "inteligencia" de conteo vive acá: trigonometría + máquinas de estado.
 * No toca el DOM ni dibuja nada, así que se puede testear o reutilizar aparte.
 *
 * Funciones exportadas principales:
 *   - calculateAngle(a, b, c, { aspect, use3D })  → ángulo en grados (0–180)
 *   - RepCounter                                  → histéresis + conteo de reps
 *   - ExerciseTracker                             → une landmarks + ejercicio + feedback
 *   - createTracker(id)                           → factory usada por app.js
 * =============================================================================
 */

/* ========================================================================== *
 *  1. CONFIGURACIÓN RÁPIDA
 *     Ajustá estos números para cambiar la exigencia de cada ejercicio.
 *
 *     Los ángulos son los del lado "corto" del movimiento (flexión):
 *       - Sentadilla: cadera–rodilla–tobillo (180° de pie, ~90° abajo)
 *       - Flexión:    hombro–codo–muñeca    (180° extendido, ~90° abajo)
 *       - Curl:       hombro–codo–muñeca    (180° extendido, ~50° contraído)
 *
 *     shortAngle = ángulo máximo para entrar en la fase corta (flexionado).
 *     longAngle  = ángulo mínimo para entrar en la fase larga (extendido).
 *     Entre ambos hay una zona muerta: eso es la HISTÉRESIS que evita que un
 *     temblor de la cámara cuente reps fantasma.
 *     countOn    = 'long' cuenta al extender (sentadilla / flexión),
 *                  'short' cuenta al flexionar (curl).
 * ========================================================================== */
export const TUNING = {
  /** Suavizado exponencial del ángulo (0 = crudo, 1 = instantáneo). */
  smoothing: 0.45,
  /** Visibilidad mínima (0–1) para considerar válido un landmark. */
  minVisibility: 0.3,
  /** Tiempo mínimo entre reps contadas (ms) para evitar rebotes. */
  minRepMs: 400,
  /** Cuánto queda en pantalla el "¡Buena rep!" (ms). */
  flashMs: 900,
};

export const CONFIG = {
  squat: {
    shortAngle: 105, // por debajo de esto ya está abajo (sentadilla profunda)
    longAngle: 165,  // por encima de esto está de pie
    countOn: 'long',
  },
  pushup: {
    shortAngle: 95,  // pecho cerca del piso
    longAngle: 160,  // brazos extendidos
    countOn: 'long',
  },
  curl: {
    shortAngle: 55,  // mancuerna arriba
    longAngle: 150,  // brazo extendido
    countOn: 'short',
  },
};

/* ========================================================================== *
 *  2. GEOMETRÍA
 * ========================================================================== */

const RAD_TO_DEG = 180 / Math.PI;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/**
 * Calcula el ángulo (0–180°) formado en el vértice `b` por los puntos a–b–c.
 *
 * Los landmarks de MediaPipe vienen normalizados 0–1 en X e Y, pero el cuadro
 * no es cuadrado: si se usaran crudos, los ángulos saldrían deformados.
 * Por eso multiplicamos X (y Z) por `aspect` = ancho / alto del video para
 * trabajar en unidades equivalentes a píxeles.
 *
 * @param {{x:number,y:number,z?:number}} a
 * @param {{x:number,y:number,z?:number}} b  vértice
 * @param {{x:number,y:number,z?:number}} c
 * @param {{aspect?:number, use3D?:boolean}} [options]
 * @returns {number|null} grados, o null si los puntos coinciden
 */
export function calculateAngle(a, b, c, { aspect = 1, use3D = false } = {}) {
  if (!a || !b || !c) return null;

  // Vectores b→a y b→c en el espacio (X corregido por aspecto).
  const abx = (a.x - b.x) * aspect;
  const aby = a.y - b.y;
  const cbx = (c.x - b.x) * aspect;
  const cby = c.y - b.y;

  let abz = 0;
  let cbz = 0;
  if (use3D) {
    // En MediaPipe la Z está en la misma escala relativa que X.
    abz = ((a.z ?? 0) - (b.z ?? 0)) * aspect;
    cbz = ((c.z ?? 0) - (b.z ?? 0)) * aspect;
  }

  const dot = abx * cbx + aby * cby + abz * cbz;
  const magAB = Math.hypot(abx, aby, abz);
  const magCB = Math.hypot(cbx, cby, cbz);
  if (magAB < 1e-6 || magCB < 1e-6) return null;

  const cos = clamp(dot / (magAB * magCB), -1, 1);
  return Math.acos(cos) * RAD_TO_DEG;
}

/** ¿El landmark existe y tiene visibilidad suficiente? */
export function isVisible(landmark, min = TUNING.minVisibility) {
  if (!landmark) return false;
  if (landmark.visibility == null) return true;
  return landmark.visibility >= min;
}

/**
 * Promedia el ángulo de varios triplets de landmarks (ej.: pierna izquierda y
 * derecha). Ignora los triplets con poca visibilidad, así funciona tanto de
 * perfil como de frente.
 *
 * @param {Array} landmarks lista de 33 puntos
 * @param {Array<[number,number,number]>} triplets índices [a, b, c]
 * @param {number} aspect ancho / alto del video
 * @param {boolean} [use3D]
 * @returns {number|null}
 */
export function averageJointAngle(landmarks, triplets, aspect = 1, use3D = false) {
  const values = [];

  for (const [ia, ib, ic] of triplets) {
    const a = landmarks[ia];
    const b = landmarks[ib];
    const c = landmarks[ic];
    if (!isVisible(a) || !isVisible(b) || !isVisible(c)) continue;

    const angle = calculateAngle(a, b, c, { aspect, use3D });
    if (angle != null) values.push(angle);
  }

  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/* ========================================================================== *
 *  3. MÁQUINA DE ESTADOS: CONTADOR DE REPETICIONES
 *    Estados posibles: 'short' (flexionado) | 'long' (extendido) | 'unknown'
 * ========================================================================== */

export class RepCounter {
  /**
   * @param {object} cfg
   * @param {number} cfg.shortAngle  ángulo <= shortAngle  ⇒ fase corta
   * @param {number} cfg.longAngle   ángulo >= longAngle   ⇒ fase larga
   * @param {'short'|'long'} [cfg.countOn]  al llegar a qué fase se cuenta
   * @param {number} [cfg.minRepMs]  cooldown anti-rebote
   */
  constructor({ shortAngle, longAngle, countOn = 'long', minRepMs = TUNING.minRepMs }) {
    if (!(shortAngle < longAngle)) {
      throw new Error('shortAngle debe ser menor que longAngle (histéresis)');
    }
    this.shortAngle = shortAngle;
    this.longAngle = longAngle;
    this.countOn = countOn;
    this.minRepMs = minRepMs;

    this.stage = 'unknown';
    this.reps = 0;
    this.lastCountAt = -Infinity;
  }

  reset() {
    this.stage = 'unknown';
    this.reps = 0;
    this.lastCountAt = -Infinity;
  }

  /**
   * Alimenta el contador con el ángulo actual.
   * Una repetición se cuenta al ENTRAR en la fase de conteo viniendo de la
   * fase opuesta: hace falta recorrer el rango completo (con histéresis).
   *
   * @param {number|null} angle
   * @param {number} [now] timestamp en ms
   * @returns {{stage:'short'|'long'|'unknown', counted:boolean}}
   */
  update(angle, now = performance.now()) {
    if (angle == null || !Number.isFinite(angle)) {
      return { stage: this.stage, counted: false };
    }

    let counted = false;
    const cooldownOk = now - this.lastCountAt >= this.minRepMs;

    if (angle <= this.shortAngle && this.stage !== 'short') {
      const wasLong = this.stage === 'long';
      this.stage = 'short';

      if (this.countOn === 'short' && wasLong && cooldownOk) {
        this.reps += 1;
        this.lastCountAt = now;
        counted = true;
      }
    } else if (angle >= this.longAngle && this.stage !== 'long') {
      const wasShort = this.stage === 'short';
      this.stage = 'long';

      if (this.countOn === 'long' && wasShort && cooldownOk) {
        this.reps += 1;
        this.lastCountAt = now;
        counted = true;
      }
    }

    return { stage: this.stage, counted };
  }
}

/* ========================================================================== *
 *  4. CATÁLOGO DE EJERCICIOS
 *     Cada ejercicio declara:
 *       joints      → triplets [a, b, c] cuyo ángulo se mide y promedia
 *       keyPoints   → landmarks que se resaltan en el HUD (anillo)
 *       thresholds  → configuración de la máquina de estados
 *       checks      → reglas de postura extra (ángulo mínimo/máximo)
 *       labels      → texto del badge para cada fase
 *       messages    → feedback textual en cada situación
 * ========================================================================== */

export const EXERCISES = {
  squat: {
    id: 'squat',
    name: 'Sentadillas',
    cue: "De perfil · 2–3 m · cuerpo entero",
    joints: [
      [23, 25, 27], // cadera – rodilla – tobillo izquierda
      [24, 26, 28], // cadera – rodilla – tobillo derecha
    ],
    keyPoints: [23, 24, 25, 26, 27, 28],
    thresholds: { ...CONFIG.squat, minRepMs: TUNING.minRepMs },
    labels: { short: 'ABAJO', long: 'ARRIBA' },
    messages: {
      short: '¡Bien! Empujá para subir',
      long: 'Bajá hasta el fondo',
      mid: 'Bajá un poco más',
      done: '¡Buena rep!',
      noPose: 'Cuerpo no detectado',
      partial: 'Acomodate: necesito ver todo el cuerpo',
    },
    checks: [],
  },

  pushup: {
    id: 'pushup',
    name: 'Flexiones',
    cue: "De perfil · cámara baja · a 2–3 m",
    joints: [
      [11, 13, 15], // hombro – codo – muñeca izquierda
      [12, 14, 16], // hombro – codo – muñeca derecha
    ],
    keyPoints: [11, 12, 13, 14, 15, 16, 23, 24, 25, 26],
    thresholds: { ...CONFIG.pushup, minRepMs: TUNING.minRepMs },
    labels: { short: 'ABAJO', long: 'ARRIBA' },
    messages: {
      short: '¡Bien! Empujá para subir',
      long: 'Cuerpo firme y bajá el pecho',
      mid: 'Bajá más el pecho',
      done: '¡Buena rep!',
      noPose: 'Cuerpo no detectado',
      partial: 'Acomodate: necesito ver brazos y torso',
    },
    checks: [
      {
        // Hombro – cadera – tobillo: si se rompe la línea, la cadera se cayó.
        joints: [
          [11, 23, 27],
          [12, 24, 28],
        ],
        min: 150,
        message: 'Cuerpo recto: no bajes la cadera',
      },
    ],
  },

  curl: {
    id: 'curl',
    name: 'Curl bíceps',
    cue: "De frente · brazo entero en cuadro",
    joints: [
      [11, 13, 15], // hombro – codo – muñeca izquierda
      [12, 14, 16], // hombro – codo – muñeca derecha
    ],
    keyPoints: [11, 12, 13, 14, 15, 16],
    thresholds: { ...CONFIG.curl, minRepMs: TUNING.minRepMs },
    labels: { short: 'ARRIBA', long: 'ABAJO' },
    messages: {
      short: '¡Bien! Bajá controlado',
      long: 'Subí la mancuerna',
      mid: 'Subí un poco más',
      done: '¡Buena rep!',
      noPose: 'Cuerpo no detectado',
      partial: 'Acomodate: necesito ver hombros y brazos',
    },
    checks: [],
  },
};

/** Lista ordenada para construir el selector de la UI. */
export const EXERCISE_LIST = Object.values(EXERCISES);

/* ========================================================================== *
 *  5. TRACKER: une landmarks + ejercicio + máquina de estados + feedback
 * ========================================================================== */

/** ¿Hay al menos un triplet [a, b, c] con sus tres puntos visibles? */
function hasVisibleTriplet(landmarks, triplets) {
  return triplets.some(
    ([a, b, c]) =>
      isVisible(landmarks[a]) && isVisible(landmarks[b]) && isVisible(landmarks[c]),
  );
}

/** Devuelve el primer mensaje de una regla de postura incumplida, o null. */
function firstFailedCheck(landmarks, checks, aspect) {
  for (const check of checks) {
    const angle = averageJointAngle(landmarks, check.joints, aspect);
    if (angle == null) continue; // sin visibilidad suficiente: no se evalúa

    const tooSmall = check.min != null && angle < check.min;
    const tooBig = check.max != null && angle > check.max;
    if (tooSmall || tooBig) return check.message;
  }
  return null;
}

export class ExerciseTracker {
  constructor(id = 'squat') {
    this.setExercise(id);
  }

  setExercise(id) {
    const exercise = EXERCISES[id];
    if (!exercise) throw new Error(`Ejercicio desconocido: ${id}`);

    this.exercise = exercise;
    this.counter = new RepCounter(exercise.thresholds);
    this.smoothedAngle = null;
    this.flashUntil = 0;

    this.last = {
      hasPose: false,
      visible: false,
      angle: null,
      stage: 'unknown',
      reps: 0,
      repCompleted: false,
      tone: 'none', // 'none' | 'idle' | 'good' | 'warn' | 'bad'
      feedback: { text: exercise.messages.noPose, tone: 'idle' },
    };
  }

  reset() {
    this.counter.reset();
    this.smoothedAngle = null;
    this.flashUntil = 0;
  }

  /**
   * Procesa un frame.
   *
   * @param {Array|null} landmarks 33 puntos normalizados (o null si no hay nadie)
   * @param {{aspect?:number, now?:number}} [options]
   * @returns {{
   *   hasPose:boolean, visible:boolean, angle:number|null,
   *   stage:'short'|'long'|'unknown', reps:number, repCompleted:boolean,
   *   tone:string, feedback:{text:string, tone:string}
   * }}
   */
  update(landmarks, { aspect = 1, now = performance.now() } = {}) {
    const ex = this.exercise;
    const reps = this.counter.reps;

    // --- Sin persona en cuadro -------------------------------------------
    if (!Array.isArray(landmarks) || landmarks.length === 0) {
      this.smoothedAngle = null;
      this.last = {
        hasPose: false,
        visible: false,
        angle: null,
        stage: 'unknown',
        reps,
        repCompleted: false,
        tone: 'none',
        feedback: { text: ex.messages.noPose, tone: 'idle' },
      };
      return this.last;
    }

    // --- Ángulo: alcanza con que UN lado (izq. o der.) sea visible --------
    const raw = hasVisibleTriplet(landmarks, ex.joints)
      ? averageJointAngle(landmarks, ex.joints, aspect)
      : null;

    if (raw == null) {
      this.smoothedAngle = null;
      this.last = {
        hasPose: true,
        visible: false,
        angle: null,
        stage: 'unknown',
        reps,
        repCompleted: false,
        tone: 'idle',
        feedback: { text: ex.messages.partial, tone: 'warn' },
      };
      return this.last;
    }

    // --- Ángulo suavizado + máquina de estados ---------------------------
    this.smoothedAngle =
      this.smoothedAngle == null
        ? raw
        : this.smoothedAngle + (raw - this.smoothedAngle) * TUNING.smoothing;

    const { stage, counted } = this.counter.update(this.smoothedAngle, now);

    if (counted) this.flashUntil = now + TUNING.flashMs;

    // --- Feedback con prioridades ----------------------------------------
    // 1) rep recién completada  2) regla de postura  3) fase del movimiento
    const checkMessage = firstFailedCheck(landmarks, ex.checks, aspect);
    const flashing = now < this.flashUntil;

    let feedback;
    let tone;

    if (counted || flashing) {
      feedback = { text: ex.messages.done, tone: 'good' };
      tone = 'good';
    } else if (checkMessage) {
      feedback = { text: checkMessage, tone: 'warn' };
      tone = 'warn';
    } else if (stage === 'short') {
      feedback = { text: ex.messages.short, tone: 'good' };
      tone = 'good';
    } else if (stage === 'long') {
      feedback = { text: ex.messages.long, tone: 'idle' };
      tone = 'idle';
    } else {
      feedback = { text: ex.messages.mid, tone: 'warn' };
      tone = 'warn';
    }

    this.last = {
      hasPose: true,
      visible: true,
      angle: this.smoothedAngle,
      stage,
      reps: this.counter.reps,
      repCompleted: counted,
      tone,
      feedback,
    };
    return this.last;
  }
}

/** Factory para app.js. */
export function createTracker(id) {
  return new ExerciseTracker(id);
}
