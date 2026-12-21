# FORM · Contador de reps con IA

App web que usa la cámara del celular para detectar tu postura en tiempo real y contar repeticiones (sentadillas, flexiones y curl de bíceps).

- HTML + CSS + JavaScript vanilla (ES Modules), sin build ni frameworks.
- [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker) (`@mediapipe/tasks-vision`) vía CDN.
- Todo se procesa **en el dispositivo**: el video no se sube a ningún servidor.

## Archivos

| Archivo | Qué hace |
| --- | --- |
| `index.html` | Interfaz (video, canvas, HUD, pantalla de inicio). |
| `styles.css` | Estilos dark, mobile-first, HUD de alto contraste. |
| `app.js` | Cámara, MediaPipe, loop de detección, dibujo del esqueleto, audio y UI. |
| `exercises.js` | Ángulos, histéresis y máquina de estados de cada ejercicio. **Acá se ajusta la exigencia.** |
| `server.js` | Servidor local sin dependencias (sólo para probar en la compu). |
| `.github/workflows/pages.yml` | Deploy automático a GitHub Pages. |

## Probar en la compu

```bash
node server.js
# → http://localhost:5173
```

Cualquier otro servidor estático también sirve (Live Server, `npx serve`, etc.).

## Publicar en GitHub Pages (recomendado para el celular)

El repo destino es `https://github.com/eliasescalante/AppWebCam`.

```bash
git init
git add .
git commit -m "feat: contador de reps con MediaPipe"
git branch -M main
git remote add origin https://github.com/eliasescalante/AppWebCam.git
git push -u origin main
```

> Si ya tenés otra app publicada en este repo y no querés pisarla, avisame: se puede mover todo a una carpeta (`/form/`) y ajustar `path` en el workflow.

Después, **una sola vez**:

1. Entrá a `https://github.com/eliasescalante/AppWebCam/settings/pages`.
2. En **Source** elegí **GitHub Actions** (sin esto el workflow falla en el paso *Setup Pages*).
3. Si el workflow ya había corrido, re-ejecutalo desde la pestaña **Actions** (*Re-run all jobs*) o hacé otro push.
4. La app queda en **https://eliasescalante.github.io/AppWebCam/**

> Si preferís no usar Actions: en **Source** elegí *Deploy from a branch* → `main` / `/ (root)` y borrá `.github/workflows/pages.yml`.

El repo tiene que ser público (Pages gratuito en repos privados requiere plan pago).

## Usarla en el celular

1. Abrí `https://eliasescalante.github.io/AppWebCam/` en Chrome (Android) o Safari (iOS).
2. Aceptá el permiso de cámara.
3. Apoyá el celular **de perfil**, a 2–3 metros, con el cuerpo completo en cuadro y buena luz.
4. Elegí el ejercicio y tocá el botón grande de play.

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
  squat:  { shortAngle: 105, longAngle: 165, countOn: 'long'  },
  pushup: { shortAngle: 95,  longAngle: 160, countOn: 'long'  },
  curl:   { shortAngle: 55,  longAngle: 150, countOn: 'short' },
};
```

- `shortAngle` / `longAngle`: umbrales del lado flexionado y extendido. La diferencia entre ambos es la **histéresis** que evita conteos falsos.
- `countOn`: en qué fase se suma la repetición (`long` = al extender, `short` = al contraer).
- `TUNING.smoothing`: suavizado del ángulo (más alto = más reactivo, más bajo = más estable).
- `TUNING.minVisibility`: cuánta confianza necesita MediaPipe para usar una articulación.

Para sumar un ejercicio nuevo, copiá un bloque de `EXERCISES` y declarás sus `joints`, `keyPoints`, `labels` y `messages`. La UI se arma sola.

## Notas técnicas

- El `<canvas>` se dibuja en píxeles CSS con corrección de DPR y replica el recorte de `object-fit: cover`, así el esqueleto queda alineado en cualquier pantalla y orientación.
- En cámara frontal se espejan video y canvas juntos, por lo que el esqueleto sigue coincidiendo con el cuerpo.
- Los ángulos se calculan corrigiendo la relación de aspecto del video (los landmarks vienen normalizados 0–1, no en píxeles).
- El conteo usa histéresis + cooldown (`minRepMs`) para evitar rebotes y dobles conteos.
- El beep usa Web Audio API (osciladores), sin archivos de audio.
- Se usa Screen Wake Lock para que la pantalla no se apague durante la sesión (cuando el navegador lo soporta).
