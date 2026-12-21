/**
 * app.js
 * =============================================================================
 * Cámara + MediaPipe Pose Landmarker + HUD.
 * La lógica de conteo (ángulos, histéresis, feedback) vive en exercises.js.
 * Acá sólo orquestamos: modelo de pose, cámara, loop de detección, dibujo y UI.
 * =============================================================================
 */

import { FilesetResolver, PoseLandmarker } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/vision_bundle.mjs";
import { EXERCISES, EXERCISE_LIST, createTracker } from "./exercises.js";

/* ========================================================================== *
 *  Configuración
 * ========================================================================== */

const TASKS_VERSION = "1.5.0";
const WASM_PATH = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}/wasm`;
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const STORAGE_KEYS = {
  exercise: "form.exercise",
  muted: "form.muted",
  name: "form.name",
};

/** Conexiones del esqueleto que dibujamos (modelo de 33 puntos). */
const CONNECTIONS = [
  [11, 12], // hombros
  [11, 23], [12, 24], // torso
  [23, 24], // caderas
  [11, 13], [13, 15], // brazo izquierdo
  [12, 14], [14, 16], // brazo derecho
  [23, 25], [25, 27], // pierna izquierda
  [24, 26], [26, 28], // pierna derecha
  [27, 31], [28, 32], // pies
];

/** Paleta del esqueleto según el estado del ejercicio. */
const TONES = {
  none: { line: "rgba(0,0,0,0)", glow: "rgba(0,0,0,0)", joint: "rgba(0,0,0,0)" },
  idle: { line: "rgba(240, 244, 252, 0.92)", glow: "rgba(255, 255, 255, 0.16)", joint: "#ffffff" },
  good: { line: "#c9ff3d", glow: "rgba(201, 255, 61, 0.26)", joint: "#f2ffc9" },
  warn: { line: "#ffc24b", glow: "rgba(255, 194, 75, 0.26)", joint: "#ffe9c2" },
  bad: { line: "#ff5c7a", glow: "rgba(255, 92, 122, 0.26)", joint: "#ffd4dc" },
};

/* ========================================================================== *
 *  DOM
 * ========================================================================== */

const $ = (id) => document.getElementById(id);

const els = {
  stage: $("stage"),
  video: $("video"),
  canvas: $("overlay"),
  picker: $("picker"),
  cameraHint: $("cameraHint"),
  nameInput: $("nameInput"),
  gateName: $("gateName"),
  repValue: $("repValue"),
  timerValue: $("timerValue"),
  angleValue: $("angleValue"),
  stageBadge: $("stageBadge"),
  feedback: $("feedback"),
  feedbackText: $("feedbackText"),
  playBtn: $("playBtn"),
  resetBtn: $("resetBtn"),
  soundBtn: $("soundBtn"),
  flipBtn: $("flipBtn"),
  gate: $("gate"),
  gateStatus: $("gateStatus"),
  gateStatusText: $("gateStatusText"),
  startBtn: $("startBtn"),
};

const ctx = els.canvas.getContext("2d");

/* ========================================================================== *
 *  Estado
 * ========================================================================== */

const state = {
  landmarker: null, // instancia de PoseLandmarker
  stream: null, // MediaStream activo
  facing: "user", // 'user' | 'environment'
  exerciseId: "squat",
  tracker: null,
  tracking: false, // sesión corriendo (detectando + contando)
  starting: false, // mientras se pide cámara / modelo
  muted: false,
  name: "", // nombre del usuario para personalizar los mensajes
  elapsedMs: 0, // tiempo acumulado de la sesión
  segmentStart: 0, // inicio del tramo actual del cronómetro
  timerId: 0,
  rafId: 0,
  lastVideoTime: -1,
  wakeLock: null,
  lastOut: null, // último resultado del tracker (para refrescar el HUD)
  hud: { feedback: "", tone: "", angle: "", badge: "" }, // cache anti-repintado
};

let audioCtx = null;

/* ========================================================================== *
 *  Arranque
 * ========================================================================== */

init();

async function init() {
  restorePrefs();
  state.tracker = createTracker(state.exerciseId);

  buildPicker();
  bindUI();
  applyPrefsToUI();
  els.nameInput.value = state.name;
  els.gateName.value = state.name;
  els.cameraHint.textContent = EXERCISES[state.exerciseId].cue;

  // getUserMedia sólo existe en contextos seguros (HTTPS o localhost).
  if (!window.isSecureContext) {
    setGateStatus("Necesitás HTTPS para usar la cámara. Abrí la app desde GitHub Pages o en localhost.", "error");
    els.startBtn.textContent = "Reintentar";
    els.startBtn.disabled = false;
    return;
  }

  setGateStatus("Cargando…", "loading");
  els.startBtn.textContent = "Cargando…";
  els.startBtn.disabled = true;

  try {
    await loadModel();
    setGateStatus("Listo para entrenar", "ready");
    els.startBtn.textContent = "Empezar";
    els.startBtn.disabled = false;
  } catch (err) {
    console.error("[BajáMás] No se pudo cargar el modelo", err);
    setGateStatus("No se pudo iniciar. Revisá tu conexión e intentá de nuevo.", "error");
    els.startBtn.textContent = "Reintentar";
    els.startBtn.disabled = false;
  }
}

/* ========================================================================== *
 *  MediaPipe
 * ========================================================================== */

async function loadModel() {
  const fileset = await FilesetResolver.forVisionTasks(WASM_PATH);

  const options = {
    baseOptions: {
      modelAssetPath: MODEL_URL,
      delegate: "GPU", // más rápido en celulares modernos
    },
    runningMode: "VIDEO",
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  };

  try {
    state.landmarker = await PoseLandmarker.createFromOptions(fileset, options);
  } catch (err) {
    // Algunos navegadores/dispositivos no soportan la GPU: caemos a CPU.
    console.warn("[BajáMás] GPU no disponible, reintentando en CPU", err);
    options.baseOptions.delegate = "CPU";
    state.landmarker = await PoseLandmarker.createFromOptions(fileset, options);
  }
}

/* ========================================================================== *
 *  Cámara
 * ========================================================================== */

async function startCamera(facing) {
  stopCamera();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: facing },
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    },
  });

  state.stream = stream;
  state.facing = facing;
  state.lastVideoTime = -1;

  els.video.srcObject = stream;
  try {
    await els.video.play();
  } catch (err) {
    console.warn("[BajáMás] play() rechazado", err);
  }

  await waitForMetadata(els.video);

  // Espejamos video + canvas juntos para que el esqueleto quede alineado.
  els.stage.classList.toggle("is-mirrored", facing === "user");
  els.flipBtn.disabled = false;
}

function stopCamera() {
  if (state.stream) {
    state.stream.getTracks().forEach((track) => track.stop());
    state.stream = null;
  }
  if (els.video.srcObject) els.video.srcObject = null;
}

function waitForMetadata(video) {
  if (video.videoWidth > 0) return Promise.resolve();

  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener("loadedmetadata", done);
      resolve();
    };
    video.addEventListener("loadedmetadata", done);
    setTimeout(done, 4000); // red de seguridad
  });
}

async function flipCamera() {
  if (state.starting || !state.stream) return;

  const next = state.facing === "user" ? "environment" : "user";
  const wasTracking = state.tracking;

  els.flipBtn.disabled = true;
  if (wasTracking) pauseSession();

  try {
    await startCamera(next);
    if (wasTracking) resumeSession();
    setFeedback(next === "user" ? "Cámara frontal" : "Cámara trasera", "idle");
  } catch (err) {
    console.error("[BajáMás] No se pudo cambiar de cámara", err);
    setFeedback(describeError(err), "bad");
    try {
      await startCamera(state.facing);
    } catch (err2) {
      console.error("[BajáMás] Tampoco pudimos volver a la cámara anterior", err2);
    }
    if (wasTracking) resumeSession();
  } finally {
    els.flipBtn.disabled = false;
  }
}

/* ========================================================================== *
 *  Sesión
 * ========================================================================== */

async function begin() {
  if (state.starting) return;

  state.starting = true;
  els.startBtn.disabled = true;
  els.startBtn.textContent = "Un momento…";

  try {
    ensureAudio(); // desbloquea el audio con el gesto del usuario

    if (!state.landmarker) {
      setGateStatus("Cargando…", "loading");
      await loadModel();
    }

    setGateStatus("Activando cámara…", "loading");
    await startCamera(state.facing);

    hideGate();
    startSession();
  } catch (err) {
    console.error("[BajáMás] Error al iniciar", err);
    setGateStatus(describeError(err), "error");
    els.startBtn.textContent = "Reintentar";
    els.startBtn.disabled = false;
  } finally {
    state.starting = false;
  }
}

function startSession() {
  state.tracking = true;
  state.tracker.reset();

  els.repValue.textContent = "0";
  els.playBtn.dataset.playing = "true";
  els.playBtn.setAttribute("aria-label", "Pausar");
  els.stageBadge.textContent = "LISTO";
  els.stageBadge.dataset.stage = "none";

  resetTimer();
  startTimer();
  startLoop();
  requestWakeLock();

  setFeedback(personalize(state.tracker.exercise.messages.long, "idle"), "idle");
  // La píldora activa puede estar fuera de vista si el ejercicio quedó guardado.
  requestAnimationFrame(() => revealActivePill());
}

function pauseSession() {
  if (!state.tracking) return;

  state.tracking = false;
  stopLoop();
  pauseTimer();
  releaseWakeLock();

  els.playBtn.dataset.playing = "false";
  els.playBtn.setAttribute("aria-label", "Continuar");
  els.stageBadge.textContent = "PAUSADO";
  els.stageBadge.dataset.stage = "paused";
  setFeedback("En pausa · tocá play", "idle");
}

function resumeSession() {
  if (state.tracking) return;

  state.tracking = true;
  state.lastVideoTime = -1;

  els.playBtn.dataset.playing = "true";
  els.playBtn.setAttribute("aria-label", "Pausar");

  startTimer();
  startLoop();
  requestWakeLock();
  setFeedback("Seguimos", "idle");
}

function togglePlay() {
  if (state.tracking) pauseSession();
  else resumeSession();
}

function resetSession() {
  state.tracker.reset();
  els.repValue.textContent = "0";

  resetTimer();
  if (state.tracking) startTimer();

  els.stageBadge.textContent = state.tracking ? "LISTO" : "PAUSADO";
  els.stageBadge.dataset.stage = state.tracking ? "none" : "paused";
  setFeedback(personalize(state.tracker.exercise.messages.long, "idle"), "idle");
}

/* ========================================================================== *
 *  Cronómetro
 * ========================================================================== */

function startTimer() {
  if (state.segmentStart) return;
  state.segmentStart = performance.now();
  clearInterval(state.timerId);
  state.timerId = setInterval(renderTimer, 250);
  renderTimer();
}

function pauseTimer() {
  if (state.segmentStart) {
    state.elapsedMs += performance.now() - state.segmentStart;
    state.segmentStart = 0;
  }
  clearInterval(state.timerId);
  state.timerId = 0;
  renderTimer();
}

function resetTimer() {
  pauseTimer();
  state.elapsedMs = 0;
  renderTimer();
}

function currentElapsed() {
  return state.elapsedMs + (state.segmentStart ? performance.now() - state.segmentStart : 0);
}

function renderTimer() {
  const total = Math.floor(currentElapsed() / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  const text = `${mm}:${ss}`;
  if (els.timerValue.textContent !== text) els.timerValue.textContent = text;
}

/* ========================================================================== *
 *  Loop de detección
 * ========================================================================== */

function startLoop() {
  if (state.rafId) return;
  state.lastVideoTime = -1;
  state.rafId = requestAnimationFrame(loop);
}

function stopLoop() {
  if (state.rafId) cancelAnimationFrame(state.rafId);
  state.rafId = 0;
  clearOverlay();
}

function loop() {
  state.rafId = requestAnimationFrame(loop);

  const video = els.video;
  if (!state.landmarker || video.readyState < 2) return;

  // Evitamos re-procesar el mismo frame (ahorra batería y CPU).
  if (video.currentTime === state.lastVideoTime) return;
  state.lastVideoTime = video.currentTime;

  const now = performance.now();
  let results;
  try {
    results = state.landmarker.detectForVideo(video, now);
  } catch (err) {
    console.warn("[BajáMás] detectForVideo falló", err);
    return;
  }

  handleResults(results, now);
}

function handleResults(results, now) {
  const landmarks = results?.landmarks?.[0] ?? null;

  const out = state.tracker.update(landmarks, { aspect: getAspect(), now });

  drawSkeleton(landmarks, out.tone, state.tracker.exercise.keyPoints, state.tracker.exercise.lines);
  updateHUD(out);

  if (out.repCompleted) {
    els.repValue.textContent = String(out.reps);
    pulseReps();
    playRepSound();

    if (navigator.vibrate) {
      try {
        navigator.vibrate(28);
      } catch {
        /* sin vibración, no pasa nada */
      }
    }
  }
}

/* ========================================================================== *
 *  HUD
 * ========================================================================== */

function updateHUD(out) {
  state.lastOut = out;

  const ex = state.tracker.exercise;

  let badge = "LISTO";
  let badgeStage = "none";

  if (!out.hasPose) {
    badge = "SIN CUERPO";
  } else if (!out.visible) {
    badge = "FUERA DE CUADRO";
  } else if (out.stage === "short") {
    badge = ex.labels.short;
    badgeStage = "short";
  } else if (out.stage === "long") {
    badge = ex.labels.long;
    badgeStage = "long";
  } else {
    badge = "EN MOVIMIENTO";
    badgeStage = "mid";
  }

  if (badge !== state.hud.badge) {
    els.stageBadge.textContent = badge;
    els.stageBadge.dataset.stage = badgeStage;
    state.hud.badge = badge;
  }

  const unit = ex.unit || "°";
  const angle = out.angle != null ? `${Math.round(out.angle)}${unit}` : `—${unit}`;
  if (angle !== state.hud.angle) {
    els.angleValue.textContent = angle;
    state.hud.angle = angle;
  }

  setFeedback(personalize(out.feedback.text, out.feedback.tone), out.feedback.tone);
}

function setFeedback(text, tone = "idle") {
  if (text === state.hud.feedback && tone === state.hud.tone) return;
  state.hud.feedback = text;
  state.hud.tone = tone;
  els.feedbackText.textContent = text;
  els.feedback.dataset.tone = tone;
}

function pulseReps() {
  els.repValue.classList.remove("is-pulse");
  void els.repValue.offsetWidth; // reinicia la animación
  els.repValue.classList.add("is-pulse");
}

/* ========================================================================== *
 *  Dibujo del esqueleto
 * ========================================================================== */

function getAspect() {
  const vw = els.video.videoWidth || 16;
  const vh = els.video.videoHeight || 9;
  return vw / vh;
}

/** Ajusta el canvas al tamaño real en CSS px y a la densidad de pantalla. */
function prepareCanvas() {
  const rect = els.stage.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);

  if (els.canvas.width !== bw || els.canvas.height !== bh) {
    els.canvas.width = bw;
    els.canvas.height = bh;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  return { w, h };
}

/** Reproduce el recorte de `object-fit: cover` del video. */
function projectView(w, h) {
  const vw = els.video.videoWidth || 16;
  const vh = els.video.videoHeight || 9;
  const scale = Math.max(w / vw, h / vh);
  return {
    vw,
    vh,
    scale,
    dx: (w - vw * scale) / 2,
    dy: (h - vh * scale) / 2,
  };
}

function clearOverlay() {
  const { w, h } = prepareCanvas();
  ctx.clearRect(0, 0, w, h);
}

function drawSkeleton(landmarks, tone = "idle", keyPoints = [], extraLines = []) {
  const { w, h } = prepareCanvas();
  ctx.clearRect(0, 0, w, h);

  if (!landmarks || landmarks.length === 0) return;

  const lines = extraLines.length ? CONNECTIONS.concat(extraLines) : CONNECTIONS;
  const view = projectView(w, h);
  const palette = TONES[tone] || TONES.idle;

  const pts = landmarks.map((lm) => ({
    x: lm.x * view.vw * view.scale + view.dx,
    y: lm.y * view.vh * view.scale + view.dy,
    v: lm.visibility ?? 1,
  }));

  const visible = (i) => Boolean(pts[i]) && pts[i].v >= 0.25;
  const keySet = new Set(keyPoints);

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // Pasada 1: halo (da sensación de glow sin usar shadowBlur, que es caro).
  ctx.strokeStyle = palette.glow;
  ctx.lineWidth = 11;
  ctx.beginPath();
  for (const [a, b] of lines) {
    if (!visible(a) || !visible(b)) continue;
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();

  // Pasada 2: línea nítida.
  ctx.strokeStyle = palette.line;
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  for (const [a, b] of lines) {
    if (!visible(a) || !visible(b)) continue;
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();

  // Articulaciones: las del ejercicio activo se resaltan con un anillo.
  for (let i = 0; i < pts.length; i++) {
    if (!visible(i)) continue;

    const p = pts[i];
    const isKey = keySet.has(i);

    ctx.beginPath();
    ctx.arc(p.x, p.y, isKey ? 6.5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = isKey ? palette.joint : palette.line;
    ctx.fill();

    if (isKey) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }
}

/* ========================================================================== *
 *  Audio (Web Audio API, sin archivos externos)
 * ========================================================================== */

function ensureAudio() {
  if (!audioCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  return audioCtx;
}

/** Un tono corto con envolvente para que no haga "click". */
function playTone(freq, start, duration, volume) {
  if (!audioCtx) return;

  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();

  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, start);

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  osc.connect(gain).connect(audioCtx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.03);
}

function playRepSound() {
  if (state.muted) return;

  const audio = ensureAudio();
  if (!audio || audio.state !== "running") return;

  const t = audio.currentTime + 0.01;
  playTone(880, t, 0.09, 0.06); // A5
  playTone(1318.5, t + 0.08, 0.14, 0.045); // E6
}

/* ========================================================================== *
 *  Selector de ejercicio
 * ========================================================================== */

function buildPicker() {
  els.picker.innerHTML = "";

  for (const exercise of EXERCISE_LIST) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pill";
    btn.dataset.id = exercise.id;
    btn.textContent = exercise.name;
    btn.setAttribute("role", "tab");
    btn.addEventListener("click", () => selectExercise(exercise.id));
    els.picker.appendChild(btn);
  }

  syncPicker();
}

function syncPicker() {
  for (const btn of els.picker.querySelectorAll(".pill")) {
    const active = btn.dataset.id === state.exerciseId;
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  revealActivePill();
}

/**
 * Con 5 ejercicios el selector se desplaza en horizontal: centra la píldora
 * activa. Sólo toca el scroll del picker (no mueve la página).
 */
function revealActivePill(smooth = false) {
  const active = els.picker.querySelector('.pill[aria-selected="true"]');
  if (!active || els.picker.clientWidth === 0) return;

  const box = els.picker.getBoundingClientRect();
  const pill = active.getBoundingClientRect();
  const left =
    els.picker.scrollLeft + (pill.left - box.left) - (box.width - pill.width) / 2;

  els.picker.scrollTo({
    left: Math.max(0, left),
    behavior: smooth ? "smooth" : "auto",
  });
}

function selectExercise(id) {
  if (!EXERCISES[id] || id === state.exerciseId) return;

  state.exerciseId = id;
  state.tracker = createTracker(id);
  state.lastOut = null;
  localStorage.setItem(STORAGE_KEYS.exercise, id);

  els.cameraHint.textContent = EXERCISES[id].cue;
  syncPicker();

  els.repValue.textContent = "0";
  state.hud = { feedback: "", tone: "", angle: "", badge: "" };
  els.angleValue.textContent = `—${EXERCISES[id].unit || "°"}`;

  resetTimer();
  if (state.tracking) startTimer();

  els.stageBadge.textContent = state.tracking ? "LISTO" : "PAUSADO";
  els.stageBadge.dataset.stage = state.tracking ? "none" : "paused";
  setFeedback(personalize(EXERCISES[id].messages.long, "idle"), "idle");
}

/* ========================================================================== *
 *  Preferencias
 * ========================================================================== */

function restorePrefs() {
  const savedExercise = localStorage.getItem(STORAGE_KEYS.exercise);
  if (savedExercise && EXERCISES[savedExercise]) state.exerciseId = savedExercise;

  state.muted = localStorage.getItem(STORAGE_KEYS.muted) === "1";
  state.name = sanitizeName(localStorage.getItem(STORAGE_KEYS.name) || "");
}

/* --------------------------- Nombre del usuario --------------------------- */

/** Deja el nombre en un formato seguro y corto (máx. 16 caracteres). */
function sanitizeName(raw) {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
}

/**
 * Personaliza los mensajes del entrenador con el nombre del usuario.
 * Ej.: "Bajá un poco más" → "Elías, bajá un poco más"
 *      "¡Buena rep!"      → "¡Buena, Elías!"
 */
function personalize(text, tone = "idle") {
  const name = state.name;
  if (!name) return text;

  if (text === "¡Buena rep!") return `¡Buena, ${name}!`;
  if (/^[¡¿]/.test(text)) return `${name}, ${text}`;
  return `${name}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/** Mantiene sincronizados el input del HUD y el de la pantalla de inicio. */
function onNameInput(source, value) {
  const clean = sanitizeName(value);
  state.name = clean;

  if (clean) localStorage.setItem(STORAGE_KEYS.name, clean);
  else localStorage.removeItem(STORAGE_KEYS.name);

  const other = source === "gate" ? els.nameInput : els.gateName;
  if (other.value !== clean) other.value = clean;

  // Si hay un frame reciente, refrescamos el mensaje con el nombre nuevo.
  if (state.lastOut) updateHUD(state.lastOut);
}

function applyPrefsToUI() {
  els.soundBtn.dataset.muted = String(state.muted);
  els.soundBtn.setAttribute("aria-label", state.muted ? "Activar sonido" : "Silenciar sonido");
}

function toggleSound() {
  state.muted = !state.muted;
  localStorage.setItem(STORAGE_KEYS.muted, state.muted ? "1" : "0");
  applyPrefsToUI();

  if (!state.muted) {
    const audio = ensureAudio();
    if (audio && audio.state === "running") {
      playTone(1046.5, audio.currentTime + 0.01, 0.1, 0.04);
    }
  }
}

/* ========================================================================== *
 *  Eventos generales
 * ========================================================================== */

function bindUI() {
  els.startBtn.addEventListener("click", begin);
  els.playBtn.addEventListener("click", togglePlay);
  els.resetBtn.addEventListener("click", resetSession);
  els.soundBtn.addEventListener("click", toggleSound);
  els.flipBtn.addEventListener("click", flipCamera);

  // Nombre: se puede escribir tanto en el HUD como en la pantalla de inicio.
  els.nameInput.addEventListener("input", (e) => onNameInput("hud", e.target.value));
  els.nameInput.addEventListener("blur", (e) => {
    e.target.value = state.name;
  });
  els.gateName.addEventListener("input", (e) => onNameInput("gate", e.target.value));
  els.gateName.addEventListener("blur", (e) => {
    e.target.value = state.name;
  });
  els.gateName.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !els.startBtn.disabled) els.startBtn.click();
  });

  window.addEventListener("resize", handleResize);
  window.addEventListener("orientationchange", () => setTimeout(handleResize, 250));
  document.addEventListener("visibilitychange", handleVisibility);
  els.video.addEventListener("loadedmetadata", handleResize);
}

function handleResize() {
  // Si está en pausa no hay loop que redibuje: limpiamos el canvas al nuevo tamaño.
  if (!state.tracking) clearOverlay();
}

function handleVisibility() {
  if (document.hidden) {
    if (state.tracking) {
      stopLoop();
      pauseTimer();
      releaseWakeLock();
    }
    return;
  }

  if (state.tracking) {
    startLoop();
    startTimer();
    requestWakeLock();
  }
}

/* ========================================================================== *
 *  Screen Wake Lock (que no se apague la pantalla mientras entrenás)
 * ========================================================================== */

async function requestWakeLock() {
  if (!("wakeLock" in navigator) || document.hidden) return;

  try {
    if (!state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
      });
    }
  } catch {
    /* el navegador puede rechazarlo: no es crítico */
  }
}

function releaseWakeLock() {
  if (!state.wakeLock) return;
  try {
    state.wakeLock.release();
  } catch {
    /* ignorar */
  }
  state.wakeLock = null;
}

/* ========================================================================== *
 *  Gate (pantalla de inicio / carga / error)
 * ========================================================================== */

function setGateStatus(text, tone = "loading") {
  els.gateStatus.dataset.tone = tone;
  els.gateStatusText.textContent = text;
}

function hideGate() {
  els.gate.classList.add("is-hidden");
}

function describeError(err) {
  const name = err?.name || "";

  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Permiso de cámara denegado. Habilitalo en los ajustes del navegador y recargá la página.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No encontramos una cámara disponible en este dispositivo.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "La cámara está siendo usada por otra app. Cerrala e intentá de nuevo.";
  }
  if (name === "OverconstrainedError") {
    return "La cámara no soporta la resolución pedida. Intentá de nuevo.";
  }
  if (!window.isSecureContext) {
    return "La cámara requiere HTTPS. Abrí la app desde GitHub Pages o en localhost.";
  }
  return "Algo salió mal al iniciar la cámara. Revisá los permisos e intentá de nuevo.";
}

/* ========================================================================== *
 *  Hook de depuración (opcional): desde la consola del navegador se puede
 *  inspeccionar el estado o probar el dibujo del esqueleto con landmarks
 *  sintéticos. No interviene en el funcionamiento normal de la app.
 * ========================================================================== */

window.__FORM__ = { state, drawSkeleton, clearOverlay };
