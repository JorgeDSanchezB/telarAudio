# ADR-019 — Música por tensión con nivel relativo a la voz y transcripción reutilizable

- **Estado:** aceptada (implementada; pruebas TS en verde, incluidas las de música por secciones, ganancia relativa, nodo `transcripcion-archivo` y planificador con transcripción subida).
- **Fecha:** 2026-12-16.

## Contexto

Tras una prueba real de 2 h 16 min en el Modo Exprés aparecieron tres problemas:

1. **Música demasiado alta y voz baja**: los presets aplicaban la ganancia de música (−15…−18 dB) sobre pistas ya masterizadas a ≈ −18…−22 dBFS de media, y el masterizado normalizaba el conjunto (voz + música) al objetivo de sonoridad: la música competía con la voz.
2. **La misma música durante dos horas**: el nodo de música repetía una única pista en bucle aunque la curva de tensión cambiara de calma a batalla. El catálogo ya declaraba `bandaTension` por pista, pero no se usaba para elegir pista.
3. **La transcripción domina el tiempo**: Whisper tardó ≈ 22 min con el modelo `small` en una grabación de 2 h 16 min. Repetir pruebas obligaba a transcribir de nuevo aunque ya se tuviera el JSON de la prueba anterior.

## Decisiones

1. **Ganancia de música RELATIVA a la voz** (`packages/nodos/src/nucleo/musica.ts`):
   - `gananciaMusicaDb` pasa a significar «dB por debajo de la sonoridad de la voz» (presets: −18 cuentacuentos, −17 crónica, −15 suspenso).
   - Cada pista se homogeneiza con `gananciaMusicaRelativaDb(rmsVozDb, rmsPistaDb, 0)`: `ajusteDb = rmsVoz − rmsPista` (medidas con `medirRmsDb` con compuerta). El plan suma `gananciaMusicaDb + ajusteDb + tensión/100 · 6 dB` y aplica `gananciaDuckingDb` en las ventanas con voz (−6/−6/−5 dB en los presets).
   - El masterizado sigue normalizando el mix final al `objetivoRmsDb` del preset; como la música queda muy por debajo de la voz, la normalización devuelve el nivel a la voz.
2. **Cambio de pista según la tensión, con secciones estables**:
   - `elegirPistaPorTension(tension, pistas)` elige la pista cuya `bandaTension` encaja mejor (banda que contiene la tensión con centro más cercano; si no, la más próxima; empate → orden del catálogo).
   - `seleccionarSeccionesMusica` es «pegajosa»: solo cambia de pista si la sección actual ya dura al menos `audio.musica.duracionMinimaSeccionMs` (90 s por defecto) **y** los bloques siguientes piden otra pista durante al menos ese mismo margen (evita saltos por un pico aislado).
   - Cada sección hace loop de su pista con offset relativo al inicio de la sección y se funde al entrar/salir con `audio.musica.crucePistasMs` (1500 ms por defecto); dentro de la sección los cortes usan `fundidoMs` (250 ms).
   - El nodo `asignacion-musica` gana el parámetro `variarPorTension` (booleano; los tres presets lo activan). Si está activo, carga todas las pistas de `catalogos.musica` (`fetch` + decodificación), mide su RMS y planifica secciones; si falta `audio.musica` falla con `MUSICA_CONFIG_INCOMPLETA` y si una pista no carga con `MUSICA_ARCHIVO_INACCESIBLE`. Con `variarPorTension` apagado se mantiene la pista fija de la biblioteca.
   - El tejido por trozos (`packages/app/src/servicios/troceo.ts`) replica la misma lógica: la pasada A mide solo la voz (energía por ventanas de 100 ms → `ventanasConVoz` y RMS de voz), carga la pista fija o el catálogo, calcula `ajusteDb` por pista y planifica con `planMusica`. `ContextoRender.musica` pasa a `{ pistas: Record<id, Float32Array>, tramos }` con `pistaId` por tramo.
3. **Transcripción reutilizable (JSON) en el Modo Exprés**:
   - El resultado ofrece «Transcripción .json» (además del `.txt`): el JSON `transcripcion/v1` completo, sin transformar.
   - En el paso 2 se puede «Subir transcripción .json»: el almacén valida que sea JSON parseable, que `comoTranscripcion` lo acepte y que su `duracionMs` coincida con la narración elegida dentro de `transcripcion.toleranciaDuracionMs` (5000 ms por defecto); después la registra como dato de sesión. Se muestra nombre, segmentos y palabras, con botón «Quitar». Cambiar de narración descarta la transcripción subida.
   - Nuevo nodo `transcripcion-archivo` (runtime cliente, sin backend; parámetro `idDato` de tipo `texto`): emite el mismo dato `transcripcion/v1` que `transcripcion-whisper`, así que el resto del grafo no cambia. El planificador lo usa en lugar de Whisper cuando hay transcripción subida y sin conectarle audio; el tejido por trozos la valida (existencia, formato y duración) y marca la etapa de transcripción como lista sin crear trabajo en el backend.
   - Con transcripción subida, el módulo de transcripción deja de exigir el backend (ni el aviso previo ni la comprobación de la capacidad `transcripcion` en audios largos). El tejido por trozos sigue necesitando el backend para transcodificar (y limpiar si aplica).
   - Nuevo tipo de parámetro POD `texto` (`packages/motor/src/contratos/params.ts`, con `maxLongitud` opcional) y su `<input type="text">` en el inspector.
4. **Configuración** (zod `strictObject` + `config.default.json`): `audio.musica.{crucePistasMs, duracionMinimaSeccionMs}`, `transcripcion.toleranciaDuracionMs` y `modoExpres.presets[].musica.variarPorTension`.

## Consecuencias

- `planMusica` cambia de firma (recibe lista de pistas candidatas y `ParametrosMusica` con `crucePistasMs` y `duracionMinimaSeccionMs`); `TramoMusica` incluye `pistaId` y `offsetMs` relativo a la sección; el plan devuelve también `secciones`.
- El nodo `asignacion-musica` requiere `audio.musica` en la configuración aunque use pista fija (falla con `MUSICA_CONFIG_INCOMPLETA` si falta).
- En el Modo Exprés, si el catálogo de música está disponible el preset ya no exige que la pista de ejemplo esté importada en la biblioteca (la variación por tensión carga el catálogo directamente); con un preset de pista fija (`variarPorTension: false`) se mantiene el error `EXPRES_SIN_MUSICA_EN_BIBLIOTECA`.
- La transcripción subida vive en el almacén de datos de la sesión (no se persiste entre recargas): si se recarga la página hay que volver a subir el JSON.
