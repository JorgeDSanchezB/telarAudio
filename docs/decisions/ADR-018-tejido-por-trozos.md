# ADR-018 — Tejido por trozos para audios largos y masterizado por sonoridad

- **Estado:** aceptada (implementada y verificada con backend real sobre una grabación de 25 min / 1454 s: limpieza + Whisper + muletillas + masterizado en ~47 s; pruebas TS 162 en verde + prueba de integración opcional con backend).
- **Fecha:** 2026-12-16.

## Contexto

Dos fallos reales del Modo Exprés con una narración de 25 minutos (m4a 23.5 MB, 1454 s):

1. **Voz muy baja**: el masterizado normalizaba el PICO a −3 dBFS. La grabación tenía picos aislados cerca de 0 dBFS y el habla a −28/−30 dB de media, así que la ganancia calculada era ≈ −2 dB y la voz quedaba inaudible frente a la música.
2. **No se podía procesar audio realmente largo**: el grafo decodifica la voz completa con Web Audio (`decodeAudioData`). Con 2 h 16 min el WAV intermedio (1.57 GB) no cabe en memoria y el navegador falla. Además el catálogo de SFX/música eran bucles sintéticos de 24 s (sin música real ni efectos reconocibles).

## Decisiones

1. **Masterizado por sonoridad** (`packages/nodos/src/nucleo/sonoridad.ts`, modo `normalizar_sonoridad` del nodo Ganancia): se mide el RMS con compuerta de silencio (−60 dBFS, tramas de 100 ms), se calcula la ganancia al objetivo del preset (`objetivoRmsDb`, p. ej. −19/−17/−18 dBFS, tope ±48 dB) y se aplica un **limitador de pico con anticipación** (lookahead 5 ms, liberación 80 ms, cola monótona de mínimos) que contiene los picos sin recortar. El limitador es **procesable por bloques** con estado persistente, requisito para el tejido por trozos.
2. **La voz larga vive en el backend y se lee por HTTP Range**:
   - Subida > `audio.trozos.umbralSubidaLargaMb` (40 MB): no se decodifica en el navegador; se crea un trabajo `transcodificar` (FFmpeg → WAV PCM 16 bits 48 kHz), se parsea la cabecera WAV con una lectura de 64 KB y el activo se registra con `ponerRemoto` (`remoto-<idTrabajo>`), guardando los bytes originales en la biblioteca.
   - El backend responde `GET /resultado` con `Range` (206/416, `Content-Range`, `Accept-Ranges`).
   - Narración > `audio.trozos.umbralDuracionMs` (25 min) en el Modo Exprés: en vez de ejecutar el grafo en el navegador, `servicios/troceo.ts` hace el mismo pipeline con los MISMOS núcleos puros que los nodos (limpieza y transcripción como trabajos del backend; `planSinMuletillas`, `planSfx`, `calcularCurvaTension`, `planMusica`, `ventanasConVoz`).
3. **Render por trozos con tres pasadas** (`audio.trozos.duracionTrozoMs`, 5 min por defecto):
   - Pasada A (solo si hay música): mezcla voz+SFX por trozos y mide RMS por ventanas globales de 100 ms para el ducking → `ventanasConVoz` → `planMusica`.
   - Pasada B (solo si hay masterizado): mezcla final por trozos y mide RMS con `MedidorRmsPcm16` (compuerta) → `gananciaParaObjetivo`.
   - Pasada C: mezcla final por trozos + ganancia + `LimitadorPico` con estado entre trozos → PCM 16 bits mono → Blob WAV con `cabeceraWavPcm16`. El resultado se registra con `ponerSinHash` (`troceado-<uuid>`, sin sha256 de cientos de MB).
   - Todo se coloca por posiciones absolutas en la línea de tiempo RESULTADO (tramos de muletillas con fundidos, SFX mapeados con `mapearBaseAResultado` y recortados en los cortes, tramos de música con loop/tensión/ducking), así que un elemento que cruza el borde de un trozo suena igual que de una sola vez (probado).
4. **Un solo rango contiguo por trozo**: para cada trozo se lee de la voz base un único intervalo que cubre sus tramos conservados (incluye los huecos de muletillas, que son cortos), en peticiones acotadas por `audio.trozos.maxBytesLecturaMb` (16 MB). Si la tasa del WAV del backend (48 kHz) difiere de la de sesión (44.1 kHz), se remuestrea linealmente (`remuestrearLineal`).
5. **Estados honestos**: durante el tejido por trozos se actualizan las mismas etapas del plan (fuente, limpieza, transcripción, muletillas, tensión, SFX, música, ganancia) con estados/progreso reales; los fallos se envuelven en `ErrorTroceo` con el módulo responsable para ofrecer «Continuar sin esta etapa»; la cancelación (`Detener`) aborta el `AbortController` del troceo. El episodio `troceado-…` se puede escuchar y descargar en WAV; «Descargar MP3» (ffmpeg.wasm) y «Refinar en el estudio» quedan deshabilitados con la razón visible porque no cabe entero en el navegador.
6. **Catálogo real de assets**: los 37 efectos y las 9 pistas de `sources/` se normalizaron a mono/48 kHz (efectos, volumen homogéneo a ≈ −18 dBFS y pico ≤ −1 dBFS; `lluvia-constante` recortada a 30 s con fundido; `jadeo` subido +29 dB porque venía a −53 dB) y a 48 kHz/160 kbps con `loudnorm` (música, I=−18, TP=−1.5). Viven en `packages/app/public/sfx` y `public/musica` y se declaran en `catalogos.sfx` (37) y `catalogos.musica` (9, con `bandaTension`) de `config.default.json`; los presets eligen `calma-1`, `neutro` y `tension-1`.

## Consecuencias

- El limitador de pico cambió de forma incompatible con la versión anterior (antes era una función sin estado); `limitarCanales` se adaptó a la API por bloques y las pruebas verifican que procesar por bloques da exactamente lo mismo que de una vez.
- Configuración nueva validada por zod: `audio.trozos.{habilitado, umbralDuracionMs, duracionTrozoMs, umbralSubidaLargaMb, maxBytesLecturaMb}`; preset `masterizado.{objetivoRmsDb, picoMaximoDbfs}`.
- El WAV final del episodio troceado se mantiene como Blob en memoria de la pestaña (≈ 140 MB por 25 min mono 48 kHz; ≈ 690 MB por 2 h): el procesamiento ya no necesita cargar la voz decodificada completa, pero el archivo final sigue ocupando lo que dura. Para editarlo en el estudio hace falta un fragmento más corto.
- Los trabajos temporales del backend (WAV transcodificado/limpio) se acumulan en `backend/datos/trabajos` hasta su TTL; el de transcripción se borra al descargar el JSON.
