# Che, Bajá Más

App web que usa la cámara del celular para detectar tu postura en tiempo real y contar repeticiones (sentadillas, flexiones, curl de bíceps, elevaciones con mancuernas y encogimientos de hombros). Te habla por tu nombre y te corrige la postura.

- HTML + CSS + JavaScript vanilla (ES Modules), sin build ni frameworks.
- [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker) (`@mediapipe/tasks-vision`) vía CDN.
- Todo se procesa **en el dispositivo**: el video no se sube a ningún servidor.

## Archivos

| Archivo | Qué hace |
| --- | --- |
| `index.html` | Interfaz (video, canvas, HUD, pantalla de inicio con tu nombre). |
| `styles.css` | Estilos dark, mobile-first, gradientes lima/cian/violeta. |
| `app.js` | Cámara, MediaPipe, loop de detección, dibujo del esqueleto, audio y UI. |
| `exercises.js` | Ángulos, histéresis y máquina de estados de cada ejercicio. **Acá se ajusta la exigencia y los mensajes.** |
| `server.js` | Servidor local sin dependencias (sólo para probar en la compu). |
| `.github/workflows/pages.yml` | Deploy automático a GitHub Pages. |

## Tu nombre

En la pantalla de inicio (y en la barra de arriba durante el entrenamiento) podés escribir tu nombre. Queda guardado en el dispositivo y los mensajes lo usan:

- `Elías, bajá un poco más`
- `Elías, cuerpo firme y bajá`
- `¡Buena, Elías!`

Si lo dejás vacío, los mensajes son genéricos (`Bajá un poco más`, `¡Buena rep!`).

## Probar en la compu

```bash
node server.js
# → http://localhost:5173
```

Cualquier otro servidor estático también sirve (Live Server, `npx serve`, etc.).

## Publicar en GitHub Pages

El repo es `https://github.com/eliasescalante/AppWebCam` y la app ya está en la rama `main`.

1. Entrá a `https://github.com/eliasescalante/AppWebCam/settings/pages`.
2. En **Source** elegí **GitHub Actions**.
3. Si el workflow ya había corrido, re-ejecutalo desde la pestaña **Actions** (*Re-run all jobs*) o hacé otro push.
4. La app queda en **https://eliasescalante.github.io/AppWebCam/**

> Si el repo ya tiene otra app publicada y no querés pisarla, movés estos archivos a una carpeta (`/baja-mas/`) y cambiás `path` en el workflow.

> Si preferís no usar Actions: en **Source** elegí *Deploy from a branch* → `main` / `/ (root)` y borrá `.github/workflows/pages.yml`.

## Usarla en el celular

1. Abrí `https://eliasescalante.github.io/AppWebCam/` en Chrome (Android) o Safari (iOS).
2. Escribí tu nombre (opcional) y tocá **Empezar**.
3. Aceptá el permiso de cámara.
4. Apoyá el celular según el ejercicio y quedate a 2–3 metros con buena luz:
   - **Sentadillas** y **flexiones**: de perfil (en flexiones, el celular bajo, a ras del piso).
   - **Curl de bíceps**, **elevaciones** y **encogimientos**: de frente, de cintura para arriba.
5. Elegí el ejercicio con las píldoras de arriba y entrená.

### Ejercicios

| Ejercicio | Qué mide | Cómo se hace |
| --- | --- | --- |
| **Sentadillas** | Ángulo de la rodilla | Bajá hasta que la rodilla quede en ~125° o menos (sentadilla media) y subí hasta extender. |
| **Flexiones** | Ángulo del codo + alineación del cuerpo | Pecho al piso, brazos extendidos arriba, sin dejar caer la cadera. |
| **Curl bíceps** | Ángulo del codo (el brazo más flexionado) | Subí la mancuerna hasta ~55° o menos y bajá controlado. Sirve con los dos brazos o alternando. |
| **Elevaciones** | Elevación del brazo × extensión del codo | Sirve para elevaciones laterales (brazos a la altura de los hombros, codos casi rectos) y press de hombros (arriba del todo con codos extendidos). |
| **Encogimientos** | Espacio entre orejas y hombros, en % de tu postura relajada | Subí los hombros hacia las orejas (como diciendo “no sé”), aguantá un instante y bajá. Se calibra solo con tu posición inicial. |

Tip: en el menú del navegador elegí **“Agregar a pantalla de inicio”** para que se abra como app (pantalla completa, sin barra de direcciones).

### Por qué HTTPS

`navigator.mediaDevices.getUserMedia` sólo funciona en **contextos seguros**:

- `https://…` (GitHub Pages, Netlify, Cloudflare Pages) ✅
- `http://localhost` ✅
- `http://192.168.x.x` ❌ (el celular no puede usar la cámara)

Si querés probar cambios locales en el celular sin publicar, usá un túnel HTTPS (`cloudflared tunnel --url http://localhost:5173` o `ngrok http 5173`).

## Ajustar la exigencia

En `exercises.js`, arriba de todo:

```js
export const CONFIG = {
  squat:         { shortAngle: 125, longAngle: 160, countOn: 'long'  }, // rodilla
  pushup:        { shortAngle: 95,  longAngle: 160, countOn: 'long'  }, // codo
  curl:          { shortAngle: 55,  longAngle: 150, countOn: 'short' }, // codo
  shoulderRaise: { shortAngle: 112, longAngle: 130, countOn: 'short' }, // señal 180 − (elevación × codo / 180)
  shrug:         { shortAngle: 75,  longAngle: 90,  countOn: 'short' }, // % del espacio orejas–hombros
};
```

- `shortAngle` / `longAngle`: umbrales del lado flexionado y extendido. La diferencia entre ambos es la **histéresis** que evita conteos falsos.
- `countOn`: en qué fase se suma la repetición (`long` = al extender, `short` = al contraer).
- **Sentadillas**: `shortAngle: 125` cuenta una sentadilla media (rodilla a 125° o menos); si te pedía bajar demasiado estando ya abajo, subí ese valor (ej. 130) o bajá `longAngle` (ej. 155).
- **Elevaciones**: la señal es más chica cuanto más arriba y más extendido está el brazo. `shortAngle: 112` exige elevación + codo extendido; si querés que cueste menos, subí `shortAngle` (ej. 120) o bajá `longAngle` (ej. 136).
- **Encogimientos**: la señal es el % del espacio entre orejas y hombros respecto a tu posición relajada. `shortAngle: 75` cuenta cuando los hombros suben un 25% del espacio; la línea base se adapta sola hacia arriba cuando estás relajado.
- `TUNING.smoothing`: suavizado de la señal (más alto = más reactivo, más bajo = más estable).
- `TUNING.minVisibility`: cuánta confianza necesita MediaPipe para usar una articulación.
- `TUNING.baselineAdapt`: qué tan rápido se recalibra la línea base de los encogimientos.

Los textos de cada ejercicio (`messages`) se editan en el mismo bloque `EXERCISES`. El mensaje `done: "¡Buena rep!"` es el único que tiene un formato especial con el nombre (`¡Buena, Nombre!`); el resto se muestra como `Nombre, mensaje`.

Para sumar un ejercicio nuevo, copiá un bloque de `EXERCISES` y declarás su medición (`joints`, `arms` o `neckGap`), `keyPoints`, `labels`, `messages` y, si no es en grados, `unit` (ej. `"%"`). La UI se arma sola.

## Notas técnicas

- El `<canvas>` se dibuja en píxeles CSS con corrección de DPR y replica el recorte de `object-fit: cover`, así el esqueleto queda alineado en cualquier pantalla y orientación.
- En cámara frontal se espejan video y canvas juntos, por lo que el esqueleto sigue coincidiendo con el cuerpo.
- Los ángulos se calculan corrigiendo la relación de aspecto del video (los landmarks vienen normalizados 0–1, no en píxeles).
- El conteo usa histéresis + cooldown (`minRepMs`) para evitar rebotes y dobles conteos.
- El beep usa Web Audio API (osciladores), sin archivos de audio.
- Se usa Screen Wake Lock para que la pantalla no se apague durante la sesión (cuando el navegador lo soporta).
- En la consola del navegador, `__FORM__.state` y `__FORM__.drawSkeleton(landmarks, tone, keyPoints, extraLines)` sirven para depurar.
