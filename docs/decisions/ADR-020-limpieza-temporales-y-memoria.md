# ADR-020 — Limpieza de temporales y memoria

**Estado:** aceptado (2026-12-17)
**Contexto:** pruebas con narraciones de 2 h dejaron **9,5 GB** de carpetas de
trabajos en `backend/datos/trabajos` y picos de RAM/almacenamiento evitables en
navegador y backend.

## Problemas encontrados

1. **Carpetas huérfanas para siempre.** `GestorTrabajos.limpiar_vencidos()`
   solo recorre los trabajos en memoria. Al reiniciar el backend (o tras un
   cierre brusco) los trabajos desaparecen del registro y sus carpetas
   (entrada + salida, hasta ~1,6 GB por trabajo) nadie las borraba nunca.
2. **DELETE no borraba.** `DELETE /trabajos/{id}` solo cancelaba tareas en
   curso; en un trabajo terminal no liberaba nada. El cliente, además, no lo
   llamaba tras consumir el resultado (`ejecutarNodo`, `ejecutarNodoDato`,
   `transcodificarAWav`) y el tejido por trozos dejaba vivos los trabajos de
   limpieza y transcodificación.
3. **TTL y cupo.** TTL de 2 h y sin tope de disco: varias pruebas seguidas
   acumulaban gigabytes aunque el cliente borrase.
4. **RAM del backend.** La subida se acumulaba entera en un `bytearray`; el
   modelo Whisper quedaba cargado para siempre tras la primera transcripción
   (~0,5–1 GB); `trabajos_simultaneos=2` permitía dos transcripciones a la vez.
5. **RAM del navegador.** El PCM final se retenía como cientos de MB de
   `Uint8Array` en el heap JS antes de construir el Blob; las 9 pistas del
   catálogo decodificadas se mantenían aunque el plan solo usara una o dos;
   el worker de ffmpeg.wasm no se terminaba; los `AudioBuffer` cacheados no se
   soltaban al eliminar un activo.

## Decisión

### Backend

- **`DELETE` con dos semánticas**: sobre un trabajo terminal lo **borra de
  verdad** (registro + carpeta); sobre uno vivo lo cancela y los archivos se
  borran al detenerse la tarea (el registro queda como `cancelado` hasta su
  TTL). El cliente llama a DELETE al consumir el resultado, en `finally`.
- **Barrido de huérfanos** (`barrer_huerfanos`): al arrancar se borran todas
  las carpetas de `dir_datos/trabajos` que ningún gestor conoce (los trabajos
  viven en memoria, así que tras un reinicio todas son huérfanas); el bucle de
  limpieza también barre las de más de `huerfanos_antiguedad_s`.
- **TTL por defecto 30 min** (`ttl_trabajos_horas = 0.5`) como red de
  seguridad si el cliente no llega a mandar DELETE.
- **Cupo de disco** (`limite_bytes_datos_mb = 6144`): antes de crear un
  trabajo se evictan los terminales más antiguos de cualquier capacidad; si lo
  que ocupan los trabajos en curso no deja sitio, se rechaza con **507
  `ALMACENAMIENTO_LLENO`** (el cliente lo muestra como error temporal
  accionable) en vez de llenar el disco.
- **Subida en streaming**: el router vuelca el `UploadFile` a `entrada` por
  bloques de 1 MB; nunca se carga el archivo entero en RAM.
- **Whisper**: `whisper_liberar_tras_uso = True` suelta el modelo al terminar
  cada transcripción (y el audio decodificado se libera antes de serializar).
- `trabajos_simultaneos = 1` por defecto (configurable por entorno).

### Cliente

- `ClienteBackendLocal` rastrea los trabajos vivos de la sesión y manda
  `DELETE` con `keepalive` en `pagehide` (pestaña cerrada o recargada).
- `tejerPorTrozos` registra los trabajos temporales que crea (transcodificar
  si hizo falta, limpieza-ruido, transcripción) y los borra en `finally`,
  termine bien, falle o se cancele. Los trabajos de transcodificación
  asociados a un activo remoto de la biblioteca **no** se borran al tejer:
  se liberan al eliminar el activo de la biblioteca.
- El PCM final se convierte a `Blob` trozo a trozo (el heap JS retiene un
  trozo, no el episodio completo); solo se conservan en memoria las pistas
  musicales que el plan usa.
- `ExportadorMp3` y `TranscodificadorWasm` terminan el worker de ffmpeg.wasm
  (`terminate()`) al acabar cada trabajo, liberando su heap WASM; la siguiente
  operación recarga el núcleo desde la caché HTTP.
- `DecodificadorAudio.olvidar(id)` suelta el `AudioBuffer` al eliminar un
  activo de la biblioteca.

## Consecuencias

- Un tejido de 2 h deja en disco solo el trabajo remoto del activo de voz
  (mientras siga en la biblioteca) y nada más al terminar; cerrar la pestaña o
  reiniciar el backend no deja residuos.
- Las transcripciones sucesivas pagan la recarga del modelo (~segundos) a
  cambio de no mantener ~1 GB de RAM ocupado.
- Las conversiones MP3/rescate con ffmpeg.wasm pagan una recarga del núcleo
  (~1 s, ya en caché HTTP) a cambio de no retener su heap.
- `TELAR_LIMITE_BYTES_DATOS_MB`, `TELAR_TTL_TRABAJOS_HORAS`,
  `TELAR_TRABAJOS_SIMULTANEOS` y `TELAR_WHISPER_LIBERAR_TRAS_USO` permiten
  ajustar el comportamiento por entorno.
