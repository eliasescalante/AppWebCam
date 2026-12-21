/**
 * exercises.js
 * =============================================================================
 * Toda la lógica de conteo vive acá: trigonometría + máquinas de estado.
 * No toca el DOM ni dibuja nada, así que se puede testear o reutilizar aparte.
 *
 * Funciones y clases exportadas principales:
 *   - calculateAngle(a, b, c, { aspect, use3D })  → ángulo en grados (0–180)
 *   - pickJointAngle(landmarks, triplets, ...)    → ángulo de uno o varios lados
 *   - neckGapRatio(landmarks)                     → espacio orejas–hombros / torso
 *   - armAngles(landmarks, arm, aspect)           → elevación y flexión de un brazo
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
 *     shortAngle = umbral para entrar en la fase "corta" (flexionado / arriba).
 *     longAngle  = umbral para entrar en la fase "larga" (extendido / abajo).
 *     Entre ambos hay una zona muerta: eso es la HISTÉRESIS que evita que un
 *     temblor de la cámara cuente reps fantasma.
 *     countOn    = 'long' cuenta al extender (sentadilla / flexión),
 *                  'short' cuenta al flexionar (curl, elevaciones, encogimientos).
 *
 *     OJO: en los ejercicios que no son de ángulo (elevaciones y encogimientos)
 *     los umbrales están en la escala de su señal interna (ver cada bloque).
 * ========================================================================== */
export const TUNING = {
  /** Suavizado exponencial de la señal (0 = crudo, 1 = instantáneo). */
  smoothing: 0.45,
  /** Visibilidad mínima (0–1) para considerar válido un landmark. */
  minVisibility: 0.3,
  /** Tiempo mínimo entre reps contadas (ms) para evitar rebotes. */
  minRepMs: 400,
  /** Cuánto queda en pantalla el "¡Buena rep!" (ms). */
  flashMs: 900,
  /** Velocidad con que la línea base de los encogimientos sube al relajarse. */
  baselineAdapt: 0.12,
};

export const CONFIG = {
  squat: {
    // 180° de pie. 125° es una sentadilla media: se cuenta al bajar hasta acá
    // (antes 105° pedía un rango muy profundo que en la práctica no se llega).
    shortAngle: 125,
    longAngle: 160, // por encima de esto ya estás de pie
    countOn: 'long',
  },
  pushup: {
    shortAngle: 95,  // pecho cerca del piso
    longAngle: 160,  // brazos extendidos
    countOn: 'long',
  },
  curl: {
    shortAngle: 55,  // mancuerna arriba (codo bien flexionado)
    longAngle: 150,  // brazo extendido abajo
    countOn: 'short',
  },
  shoulderRaise: {
    // Señal = 180 − (elevación × extensión del codo / 180) del brazo con mayor
    // producto. Multiplicar exige las dos cosas a la vez:
    //   - elevación lateral: elevación ~90° con codo casi recto (~170°) → ~85
    //   - press arriba: elevación ~170° y codo extendido (~175°) → ~165
    //   - abajo del press: elevación ~90° pero codo doblado (~90°) → ~45
    // Cuenta arriba cuando el producto ≥ 68 (señal ≤ 112) y se reinicia
    // cuando vuelve a ≤ 50 (señal ≥ 130, brazos abajo o mancuernas al hombro).
    shortAngle: 112,
    longAngle: 130,
    countOn: 'short',
  },
  shrug: {
    // Señal = % del espacio cuello–hombro que queda respecto a tu posición
    // relajada (línea base automática). 100 = relajado, 70 = encogiste ~30%.
    // Cuenta cuando el espacio baja a ≤ 75% y se reinicia cuando vuelve a ≥ 90%.
    shortAngle: 75,
    longAngle: 90,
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

/** Ángulo de un solo triplet [a, b, c], o null si algún punto no se ve. */
function tripletAngle(landmarks, [ia, ib, ic], aspect = 1, use3D = false) {
  const a = landmarks[ia];
  const b = landmarks[ib];
  const c = landmarks[ic];
  if (!isVisible(a) || !isVisible(b) || !isVisible(c)) return null;
  return calculateAngle(a, b, c, { aspect, use3D });
}

/**
 * Combina los ángulos de varios triplets (ej.: pierna izquierda y derecha).
 *   mode 'mean' → promedio (sentadillas / flexiones)
 *   mode 'min'  → el más flexionado (curl: sirve también si vas alternando brazos)
 *   mode 'max'  → el más extendido
 * Ignora los triplets con poca visibilidad, así funciona de perfil o de frente.
 *
 * @param {Array} landmarks lista de 33 puntos
 * @param {Array<[number,number,number]>} triplets índices [a, b, c]
 * @param {number} [aspect] ancho / alto del video
 * @param {'mean'|'min'|'max'} [mode]
 * @param {boolean} [use3D]
 * @returns {number|null}
 */
export function pickJointAngle(
  landmarks,
  triplets,
  aspect = 1,
  mode = 'mean',
  use3D = false,
) {
  const values = [];

  for (const triplet of triplets) {
    const angle = tripletAngle(landmarks, triplet, aspect, use3D);
    if (angle != null) values.push(angle);
  }

  if (values.length === 0) return null;
  if (mode === 'min') return Math.min(...values);
  if (mode === 'max') return Math.max(...values);
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Promedio de ángulos de varios triplets (compatibilidad y uso general). */
export function averageJointAngle(landmarks, triplets, aspect = 1, use3D = false) {
  return pickJointAngle(landmarks, triplets, aspect, 'mean', use3D);
}

/**
 * Espacio vertical entre las orejas y los hombros, normalizado por el largo del
 * torso (hombro → cadera). Sirve para detectar encogimientos de hombros
 * (shrugs): al subir los hombros hacia las orejas el espacio se achica.
 * Se normaliza por el torso para que no importe la distancia a la cámara.
 *
 * @param {Array} landmarks lista de 33 puntos
 * @returns {number|null} proporción (ej. 0.25), o null si faltan puntos
 */
export function neckGapRatio(landmarks) {
  const needed = [7, 8, 11, 12, 23, 24]; // orejas, hombros y caderas
  if (!needed.every((i) => isVisible(landmarks[i]))) return null;

  const earY = (landmarks[7].y + landmarks[8].y) / 2;
  const shoulderY = (landmarks[11].y + landmarks[12].y) / 2;
  const hipY = (landmarks[23].y + landmarks[24].y) / 2;

  const gap = shoulderY - earY; // > 0 si los hombros están debajo de las orejas
  const torso = hipY - shoulderY;
  if (!(gap > 0.005) || !(torso > 0.05)) return null;

  return gap / torso;
}

/**
 * Elevación de un brazo (elevaciones laterales / press de hombros).
 * Devuelve dos ángulos en grados:
 *   raise → cadera–hombro–codo: 0° brazo caído, 90° a la altura del hombro,
 *           180° extendido arriba de la cabeza.
 *   bend  → hombro–codo–muñeca: 180° codo recto, 90° flexionado.
 * Un press arriba del todo tiene raise y bend altos; abajo del press el codo
 * se dobla (bend bajo). Una elevación lateral tiene raise ~90° y bend alto
 * (codo casi recto). Por eso la señal combina ambos ángulos.
 *
 * @param {Array} landmarks
 * @param {{raise:[number,number,number], bend:[number,number,number]}} arm
 * @param {number} [aspect]
 * @returns {{raise:number, bend:number}|null}
 */
export function armAngles(landmarks, arm, aspect = 1) {
  const raise = tripletAngle(landmarks, arm.raise, aspect);
  const bend = tripletAngle(landmarks, arm.bend, aspect);
  if (raise == null || bend == null) return null;
  return { raise, bend };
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
    id: "squat",
    name: "Sentadillas",
    cue: "De perfil · 2–3 m",
    joints: [
      [23, 25, 27], // cadera – rodilla – tobillo izquierda
      [24, 26, 28], // cadera – rodilla – tobillo derecha
    ],
    keyPoints: [23, 24, 25, 26, 27, 28],
    thresholds: { ...CONFIG.squat, minRepMs: TUNING.minRepMs },
    labels: { short: "ABAJO", long: "ARRIBA" },
    messages: {
      short: "Ahora subí",
      long: "Bajá hasta abajo",
      mid: "Bajá un poco más",
      done: "¡Buena rep!",
      noPose: "No te veo",
      partial: "Entrá en cuadro",
    },
    checks: [],
  },

  pushup: {
    id: "pushup",
    name: "Flexiones",
    cue: "De perfil · cámara baja",
    joints: [
      [11, 13, 15], // hombro – codo – muñeca izquierda
      [12, 14, 16], // hombro – codo – muñeca derecha
    ],
    keyPoints: [11, 12, 13, 14, 15, 16, 23, 24, 25, 26],
    thresholds: { ...CONFIG.pushup, minRepMs: TUNING.minRepMs },
    labels: { short: "ABAJO", long: "ARRIBA" },
    messages: {
      short: "Ahora empujá",
      long: "Cuerpo firme y bajá",
      mid: "Bajá más el pecho",
      done: "¡Buena rep!",
      noPose: "No te veo",
      partial: "Entrá en cuadro",
    },
    checks: [
      {
        // Hombro – cadera – tobillo: si se rompe la línea, la cadera se cayó.
        joints: [
          [11, 23, 27],
          [12, 24, 28],
        ],
        min: 150,
        message: "No dejes caer la cadera",
      },
    ],
  },

  curl: {
    id: "curl",
    name: "Curl bíceps",
    cue: "De frente · brazos en cuadro",
    joints: [
      [11, 13, 15], // hombro – codo – muñeca izquierda
      [12, 14, 16], // hombro – codo – muñeca derecha
    ],
    pick: "min", // el brazo más flexionado: funciona con uno o dos brazos
    keyPoints: [11, 12, 13, 14, 15, 16],
    thresholds: { ...CONFIG.curl, minRepMs: TUNING.minRepMs },
    labels: { short: "ARRIBA", long: "ABAJO" },
    messages: {
      short: "Ahora bajá controlado",
      long: "Subí las mancuernas",
      mid: "Subí un poco más",
      done: "¡Buena rep!",
      noPose: "No te veo",
      partial: "Entrá en cuadro",
    },
    checks: [],
  },

  shoulderRaise: {
    id: "shoulderRaise",
    name: "Elevaciones",
    cue: "De frente · brazos en cuadro",
    // Por cada brazo: cadera–hombro–codo (elevación) y hombro–codo–muñeca
    // (extensión del codo). Sirve para elevaciones laterales y press arriba.
    arms: [
      { raise: [23, 11, 13], bend: [11, 13, 15] }, // izquierdo
      { raise: [24, 12, 14], bend: [12, 14, 16] }, // derecho
    ],
    keyPoints: [11, 12, 13, 14, 15, 16, 23, 24],
    thresholds: { ...CONFIG.shoulderRaise, minRepMs: TUNING.minRepMs },
    labels: { short: "ARRIBA", long: "ABAJO" },
    messages: {
      short: "Ahora bajá controlado",
      long: "Subí las mancuernas a los costados",
      mid: "Subí un poco más",
      done: "¡Buena rep!",
      noPose: "No te veo",
      partial: "Entrá en cuadro",
    },
    checks: [],
    unit: "°",
  },

  shrug: {
    id: "shrug",
    name: "Encogimientos",
    cue: "De frente · de cintura para arriba",
    neckGap: true, // mide el espacio orejas–hombros (ver neckGapRatio)
    keyPoints: [7, 8, 11, 12, 23, 24],
    lines: [
      // Líneas extra para que se vea la cabeza y el cuello medido
      [7, 8],
      [7, 11],
      [8, 12],
    ],
    thresholds: { ...CONFIG.shrug, minRepMs: TUNING.minRepMs },
    labels: { short: "ARRIBA", long: "ABAJO" },
    messages: {
      short: "Ahora bajá los hombros",
      long: "Subí los hombros a las orejas",
      mid: "Subí un poco más",
      done: "¡Buena rep!",
      noPose: "No te veo",
      partial: "Entrá en cuadro",
    },
    checks: [],
    unit: "%", // muestra cuánto subieron los hombros respecto a tu posición relajada
  },
};

/** Lista ordenada para construir el selector de la UI. */
export const EXERCISE_LIST = Object.values(EXERCISES);

/* ========================================================================== *
 *  5. TRACKER: une landmarks + ejercicio + máquina de estados + feedback
 * ========================================================================== */

/** Suavizado exponencial: acerca `prev` a `raw` un factor `alpha` (0–1). */
function smooth(prev, raw, alpha = TUNING.smoothing) {
  return prev == null ? raw : prev + (raw - prev) * alpha;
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
    this.smoothedSignal = null; // señal que alimenta al contador
    this.smoothedReading = null; // valor que se muestra en el HUD
    this.smoothedRatio = null; // proporción orejas–hombros (encogimientos)
    this.neckBaseline = null; // espacio relajado, se calibra solo
    this.flashUntil = 0;

    this.last = {
      hasPose: false,
      visible: false,
      angle: null,
      signal: null,
      stage: 'unknown',
      reps: 0,
      repCompleted: false,
      tone: 'none', // 'none' | 'idle' | 'good' | 'warn' | 'bad'
      feedback: { text: exercise.messages.noPose, tone: 'idle' },
    };
  }

  reset() {
    this.counter.reset();
    this.smoothedSignal = null;
    this.smoothedReading = null;
    this.smoothedRatio = null;
    this.neckBaseline = null;
    this.flashUntil = 0;
  }

  /**
   * Procesa un frame.
   *
   * `angle` es el valor visible en el HUD (grados o % de elevación) y `signal`
   * es la señal interna en la escala de los umbrales del ejercicio.
   *
   * @param {Array|null} landmarks 33 puntos normalizados (o null si no hay nadie)
   * @param {{aspect?:number, now?:number}} [options]
   * @returns {{
   *   hasPose:boolean, visible:boolean, angle:number|null, signal:number|null,
   *   stage:'short'|'long'|'unknown', reps:number, repCompleted:boolean,
   *   tone:string, feedback:{text:string, tone:string}
   * }}
   */
  update(landmarks, { aspect = 1, now = performance.now() } = {}) {
    const ex = this.exercise;
    const reps = this.counter.reps;

    // --- Sin persona en cuadro -------------------------------------------
    if (!Array.isArray(landmarks) || landmarks.length === 0) {
      this.smoothedSignal = null;
      this.smoothedReading = null;
      this.smoothedRatio = null;
      this.last = {
        hasPose: false,
        visible: false,
        angle: null,
        signal: null,
        stage: 'unknown',
        reps,
        repCompleted: false,
        tone: 'none',
        feedback: { text: ex.messages.noPose, tone: 'idle' },
      };
      return this.last;
    }

    // --- Medición según el tipo de ejercicio ------------------------------
    let rawSignal = null;
    let rawReading = null;

    if (Array.isArray(ex.arms) && ex.arms.length > 0) {
      // Elevaciones / press: nos quedamos con el brazo más elevado (así
      // funciona con los dos brazos juntos o alternando).
      let best = null;
      for (const arm of ex.arms) {
        const part = armAngles(landmarks, arm, aspect);
        if (!part) continue;
        // Producto normalizado (0–180): alto sólo si el brazo subió Y el codo
        // está extendido (o casi). Ver CONFIG.shoulderRaise.
        const score = (part.raise * part.bend) / 180;
        if (!best || score > best.score) best = { score, raise: part.raise };
      }
      if (best) {
        rawSignal = 180 - best.score; // más chico = brazos más arriba
        rawReading = best.raise;
      }
    } else if (ex.neckGap) {
      // Encogimientos: proporción del espacio orejas–hombros contra la línea
      // base relajada. La línea base sólo sube (nunca se contagia el encogimiento).
      const ratio = neckGapRatio(landmarks);
      if (ratio != null) {
        this.smoothedRatio = smooth(this.smoothedRatio, ratio);
        if (this.neckBaseline == null) {
          this.neckBaseline = this.smoothedRatio;
        } else if (this.smoothedRatio > this.neckBaseline) {
          this.neckBaseline +=
            (this.smoothedRatio - this.neckBaseline) * TUNING.baselineAdapt;
        }
        rawSignal = (100 * this.smoothedRatio) / this.neckBaseline;
        rawReading = Math.max(0, 100 - rawSignal);
      }
    } else {
      // Ejercicios de ángulo (alcanza con que UN lado sea visible).
      rawSignal = pickJointAngle(
        landmarks,
        ex.joints,
        aspect,
        ex.pick || 'mean',
      );
      rawReading = rawSignal;
    }

    if (rawSignal == null) {
      this.smoothedSignal = null;
      this.smoothedReading = null;
      this.smoothedRatio = null;
      this.last = {
        hasPose: true,
        visible: false,
        angle: null,
        signal: null,
        stage: 'unknown',
        reps,
        repCompleted: false,
        tone: 'idle',
        feedback: { text: ex.messages.partial, tone: 'warn' },
      };
      return this.last;
    }

    // --- Suavizado + máquina de estados -----------------------------------
    this.smoothedSignal = smooth(this.smoothedSignal, rawSignal);

    let reading;
    if (ex.neckGap) {
      reading = Math.max(0, 100 - this.smoothedSignal);
    } else if (Array.isArray(ex.arms)) {
      this.smoothedReading = smooth(this.smoothedReading, rawReading);
      reading = this.smoothedReading;
    } else {
      reading = this.smoothedSignal;
    }

    const signal = this.smoothedSignal;
    const { stage, counted } = this.counter.update(signal, now);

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
      // Si ya arrancó el movimiento pero está en la zona muerta (a mitad de
      // camino), pedimos un poco más en lugar de repetir la consigna inicial.
      const inMiddle = signal < ex.thresholds.longAngle;
      feedback = inMiddle
        ? { text: ex.messages.mid, tone: 'warn' }
        : { text: ex.messages.long, tone: 'idle' };
      tone = inMiddle ? 'warn' : 'idle';
    } else {
      feedback = { text: ex.messages.mid, tone: 'warn' };
      tone = 'warn';
    }

    this.last = {
      hasPose: true,
      visible: true,
      angle: reading,
      signal,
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
