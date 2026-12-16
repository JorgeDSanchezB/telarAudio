# ADR-017 — Modo Exprés: interfaz guiada de «un par de clicks» sobre el mismo motor

- **Estado:** aceptada (implementada y verificada: 122 pruebas TS + E2E en navegador con narración real, tejido completo de las 8 etapas y re-tejido con preset distinto).
- **Fecha:** 2026-12-16.

## Contexto

El estudio de nodos da control total pero exige entender el grafo, conectar puertos y afinar parámetros: es la herramienta del postproductor, no el camino rápido. Faltaba la promesa del producto para quien solo quiere **subir una narración y llevarse un episodio terminado**: limpieza, transcripción, muletillas, efectos, música y masterizado con parámetros ya optimizados.

## Decisiones

1. **El Modo Exprés monta un grafo REAL del motor** (`planificarGrafoExpres`, puro y probado), no un atajo aparte: fuente → limpieza → transcripción → SFX → muletillas → tensión → música → ganancia. Consecuencias deseadas: el resultado se puede abrir y refinar en el estudio («Refinar en el estudio» lleva el episodio a la línea de tiempo), la caché del motor (clave de contenido, no de id de nodo) reutiliza entre tejidos lo ya logrado, y las etapas que se ven son las del motor (estados y progreso reales, nada fingido).
2. **Alineamiento temporal SFX → muletillas**: los efectos se colocan sobre la voz que la transcripción describe (la voz base); las muletillas se cortan DESPUÉS sobre la mezcla con efectos. Como los tramos conservados viajan con su contenido, los efectos quedan pegados a su palabra aunque el audio se acorte. Evita re-transcribir (duplicar Whisper) y mantiene la curva de tensión (granular gruesa) suficiente. La música recibe la última voz de la cadena. El guion del resultado traduce los tiempos base → resultado con `traducirTiempoGuion` (recalcula el mismo plan determinista del nodo, respetando revisiones), para que pulsar una línea del guion salte al instante correcto del episodio compactado.
3. **Todo activo por defecto, conmutadores simples** (`modoExpres.activosPorDefecto` en config): la interdependencia se explica, nunca se oculta — apagar la transcripción arrastra a muletillas/SFX/música (aviso); encender un dependiente activa la transcripción (aviso). El planificador valida lo mismo con errores tipados (`EXPRES_MODULOS_INCOMPATIBLES`): la UI evita, el servicio exige.
4. **Presets por acabado editorial** (`Cuentacuentos`, `Crónica`, `Suspenso`) con parámetros optimizados viviendo en `modoExpres.presets` (zod estricto). Los rangos del esquema ESPEJAN los de los nodos que los consumen y los tests («espejo») detectan la deriva si un nodo cambia de rango.
5. **Fallo por etapa, no del flujo**: si una etapa falla, la tarjeta de error ofrece «Reintentar» y «Continuar sin esta etapa» (desactiva el módulo responsable con su cascada y re-teje). Antes de tejer, si hay etapas que requieren el backend local y este no responde, se avisa con las opciones («Tejer sin esas etapas» / «Intentarlo igualmente»): jamás degradación silenciosa.
6. **Reemplazo de grafo explícito**: tejer descarta el grafo actual; si no lo montó el Modo Exprés, se pide confirmación (la biblioteca y la línea de tiempo nunca se tocan). Cualquier edición del grafo desde el estudio (añadir/quitar nodos o aristas, cambiar parámetros, desactivar) invalida la bandera «grafo del exprés», de modo que el próximo tejido vuelve a pedir confirmación; los movimientos de posición no cuentan. Re-tejer sobre un grafo exprés intacto no pide nada. El aviso de «backend caído» nunca salta la confirmación de reemplazo: sus acciones solo confirman lo del backend.
7. **UI editorial aparte** (`/expres`, `ModoExpres.tsx`, CSS `tlr-exp-*` en `telar.css`): página vertical con pasos numerados, presets como tarjetas con trama de tejido propia, interruptores con metáfora de hilo tenso/flojo, progreso por etapas (estado del motor), reproductor propio y guion clicable (pulsa una línea → salta el audio). Comparte almacén y estudio con `/`: lo tejido aquí está al llegar al estudio.
8. **Íconos nuevos** en `Icono.tsx`: `aguja` (tejer) y `ovillo`.

## Consecuencias

- El grafo deja de ser privado del estudio: dos superficies, un mismo estado. Los bugs del exprés son bugs del motor, y las mejoras del motor llegan solas al exprés.
- `alternarModuloExpres`, `tejerEpisodio`, `continuarSinModulo` y `reintentarTejido` viven en el almacén junto a la fase (`configuracion | tejiendo | terminado | error`), el plan y los ids de resultado.
- Los presets de fábrica usan Whisper `tiny` (el modelo completo disponible en `backend/modelos/` del entorno de verificación; con voz humana real se recomienda `small` en la config).
- La demo narrativa completa de `docs/pending/demo-narrativa.md` queda servida por el Modo Exprés con backend: la cadena diferenciadora ya no exige montar nada a mano.
