# Pendiente — Nodo `colocacion-sfx`

**Estado: IMPLEMENTADO (v1).** Nodo `colocacion-sfx`: diccionario en `catalogos.sfx` (el catálogo por defecto trae los 37 efectos reales de `sources/` en `public/sfx/*.mp3`, normalizados; `SFX_DEFECTO` queda solo como respaldo sin configuración), colocación al fin exacto de la palabra, dato de colocaciones activable por interruptor. Añade tus propios archivos y términos en la configuración.

Regla de disparo: **una palabra suelta basta** (no hace falta frase). La palabra se normaliza (minúsculas, sin puntuación ni tildes) y se compara con los términos del catálogo con tolerancia de plural (`+s` / `+es`): «magico», «mágico» y «mágicos» disparan Destello mágico. Si una palabra coincide con varios efectos («trueno» → Trueno cercano y Trueno lejano; «rugido» → bestia y dragón) suena **uno solo**, de forma determinista y alternando entre apariciones (nunca los dos a la vez). `audio.sfx.separacionMinimaMs` (global, 4000 ms por defecto; un efecto puede alargarlo con `separacionMinimaMs`) impide que un mismo efecto o sus variantes vuelvan a sonar antes de ese margen — evita dobles golpes en frases como «destello mágico» y reinicios de ambientes largos (`lluvia-constante` usa 30 s).

## Motivo del aplazamiento

Depende de `transcripcion-whisper` y del catálogo de efectos (misma consideración de licencias/distribución que la música).

## Contrato previsto

```ts
DefinicionNodo {
  tipo: 'colocacion-sfx'
  version: '1.0.0'
  etiqueta: 'Efectos de sonido por contexto'
  categoria: 'enriquecimiento'
  runtime: 'cliente'
  entradas: [
    { clave: 'voz', etiqueta: 'Voz', tipo: 'audio', requerida: true },
    { clave: 'transcripcion', etiqueta: 'Transcripción', tipo: 'dato', requerida: true },  // subtipo: transcripcion/v1
  ]
  salidas: [{ clave: 'mezcla', etiqueta: 'Voz + efectos', tipo: 'audio' }]
  parametros: [
    { tipo: 'numero', clave: 'gananciaSfxDb', etiqueta: 'Volumen efectos', defecto: -12, min: -40, max: 6, unidad: 'dB' },
    { tipo: 'numero', clave: 'desplazamientoMs', etiqueta: 'Desplazamiento', defecto: 0, min: -2000, max: 2000, unidad: 'ms' },
  ]
  modosDeFallo: [SIN_EFECTOS_EN_CATALOGO (config), DATO_INCOMPATIBLE (validacion)]
}
```

Comportamiento: el diccionario (migración directa de `sfx_config.json`: término → efecto, con sinónimos/plurales/derivados) se aplica sobre las `palabras` de la transcripción; cada coincidencia coloca el SFX en el segundo exacto de la mención (`finMs` de la palabra + `desplazamientoMs`); el resultado entra como elementos de mezcla. Todo auditable: el `dato` intermedio lista las colocaciones para activar/desactivar/mover en el inspector (equivalente al panel de bardoStudio, sin puerta).

## Plan de reproducción

1. Config: `catalogos.sfx: { id, nombre, terminos: string[] }[]` (validado con zod; formato inspirado en `sfx_config.json`).
2. Función pura `planSfx(transcripcion, catálogo, params) → { colocaciones, elementos }` — casos: coincidencia múltiple en la misma frase, solapes, términos derivados.
3. Reutilizar `renderizarAActivo` (la infraestructura de mezcla ya está).
4. Panel de colocaciones en el inspector (lista virtualizada con interruptores).
