/**
 * Esquema de configuración de la aplicación (zod, estricto).
 *
 * Regla de cero hardcoding: cada límite, URL y tamaño vive aquí o en
 * config.default.json, validado al arrancar. Las claves desconocidas se
 * rechazan (no se ignoran en silencio) para detectar configuración obsoleta.
 */

import { z } from 'zod';

const esquemaMotor = z.strictObject({
  maxConcurrencia: z.number().int().min(1).max(16).default(3),
  cacheResultados: z.boolean().default(true),
  maxResultadosCache: z.number().int().min(1).max(1024).default(64),
  timeoutNodoMs: z.number().int().min(1_000).max(3_600_000).default(600_000),
});

const esquemaBackend = z.strictObject({
  // Se admite una URL absoluta (http/https) o una ruta raíz relativa ("/…"),
  // útil cuando la app corre tras un proxy que solo expone un puerto y el
  // backend se redirige desde el propio Next (ver next.config.ts).
  url: z
    .string()
    .refine((valor) => /^https?:\/\/\S+$/.test(valor) || /^\/[^\s]*$/.test(valor), {
      message: 'Debe ser una URL absoluta (http/https) o una ruta raíz relativa (empieza por /)',
    })
    .default('http://127.0.0.1:8000'),
  intervaloSondeoMs: z.number().int().min(100).max(10_000).default(700),
  timeoutSaludMs: z.number().int().min(500).max(30_000).default(3_000),
  reintentosTemporales: z.number().int().min(0).max(10).default(2),
  ttlVerificacionMs: z.number().int().min(1_000).max(300_000).default(10_000),
  backoffBaseMs: z.number().int().min(50).max(10_000).default(400),
});

const esquemaAudio = z.strictObject({
  tasaMuestreo: z.union([z.literal(44_100), z.literal(48_000)]).default(48_000),
});

const esquemaLineaTiempo = z.strictObject({
  limiteHistorial: z.number().int().min(10).max(1_000).default(100),
  confirmacionHistorialMs: z.number().int().min(50).max(2_000).default(400),
});

const esquemaFfmpegMp3 = z.strictObject({
  habilitado: z.boolean().default(true),
  umdUrl: z.string().default('/ffmpeg/ffmpeg.js'),
  coreUrl: z.string().default('/ffmpeg/ffmpeg-core.js'),
  wasmUrl: z.string().default('/ffmpeg/ffmpeg-core.wasm'),
  tasaBits: z.number().int().min(64_000).max(320_000).default(192_000),
  /**
   * Tiempo máximo (ms) para cargar el núcleo de ffmpeg.wasm (worker + ~32 MB
   * de wasm). Si expira, la operación falla con FFMPEG_WASM_TIMEOUT y el
   * llamante puede degradar (p. ej. al backend local): sin este límite, un
   * cargador atascado (red lenta, proxy que corta la descarga) dejaría la
   * subida colgada sin error ni reintento, porque @ffmpeg/ffmpeg no tiene
   * timeout propio ni gestiona el fallo de creación del worker.
   */
  timeoutCargaMs: z.number().int().min(5_000).max(600_000).default(120_000),
});

const esquemaUi = z.strictObject({
  maximoSubidasSimultaneas: z.number().int().min(1).max(16).default(3),
  /** Cuántas narraciones de la biblioteca se ofrecen como chips en el Modo Exprés. */
  maximoNarracionesExpres: z.number().int().min(1).max(50).default(8),
});

const esquemaProyectos = z.strictObject({
  /** Versión del formato .telar.json que ESCRIBE esta app (al cargar se acepta solo esa). */
  versionFormato: z.number().int().min(1).max(99).default(1),
  /** Techo de seguridad para guardar/cargar (MB): un documento embebe el audio en base64 y puede crecer mucho. */
  tamanoMaximoMb: z.number().int().min(8).max(2048).default(512),
  /** Prefijo del nombre de descarga; se le añade fecha y hora (proyecto-telar-20261122-1930.telar.json). */
  prefijoNombre: z.string().min(1).default('proyecto-telar'),
});

const esquemaTranscripcion = z.strictObject({
  /** Modelo Whisper por defecto del nodo (tiny/base/small). */
  modeloDefecto: z.enum(['tiny', 'base', 'small']).default('small'),
});

/**
 * Presets del Modo Exprés: parámetros optimizados por acabado editorial.
 * Los rangos de cada valor ESPEJAN los de los nodos que lo consumen
 * (limpieza-ruido, transcripcion-whisper, eliminacion-muletillas,
 * colocacion-sfx, asignacion-musica, ganancia): si un nodo cambia su rango,
 * esta sección debe cambiar con él (los tests del planificador lo detectan).
 */
const esquemaPresetExpres = z.strictObject({
  id: z.string().min(1),
  nombre: z.string().min(1),
  descripcion: z.string().min(1),
  limpieza: z.strictObject({
    intensidad: z.enum(['ligera', 'media', 'fuerte']),
    filtro: z.enum(['afftdn', 'arnndn']),
  }),
  transcripcion: z.strictObject({
    modelo: z.enum(['tiny', 'base', 'small']),
    idioma: z.enum(['es', 'en', 'fr', 'de', 'it', 'pt']),
  }),
  muletillas: z.strictObject({
    pausaMinimaMs: z.number().int().min(50).max(2000),
    fundidoMs: z.number().int().min(0).max(200),
    modo: z.enum(['solo_pausas', 'siempre']),
  }),
  sfx: z.strictObject({
    gananciaSfxDb: z.number().min(-40).max(6),
    desplazamientoMs: z.number().int().min(-2000).max(2000),
  }),
  musica: z.strictObject({
    /** id de una entrada de catalogos.musica (se resuelve al activo real al tejer). */
    idCatalogo: z.string().min(1),
    gananciaMusicaDb: z.number().min(-40).max(0),
    ducking: z.boolean(),
    gananciaDuckingDb: z.number().min(-24).max(0),
  }),
  masterizado: z.strictObject({
    objetivoDbfs: z.number().min(-30).max(0),
  }),
});

const esquemaModoExpres = z.strictObject({
  /** Preset seleccionado al abrir el Modo Exprés. */
  presetPorDefecto: z.string().min(1).default('cuentacuentos'),
  presets: z.array(esquemaPresetExpres).min(1),
  /** Módulos activos al abrir: TODO activo por defecto (el usuario puede apagar). */
  activosPorDefecto: z.strictObject({
    limpieza: z.boolean(),
    transcripcion: z.boolean(),
    muletillas: z.boolean(),
    sfx: z.boolean(),
    musica: z.boolean(),
    masterizado: z.boolean(),
  }),
});

const esquemaCatalogoSfx = z.strictObject({
  id: z.string().min(1),
  nombre: z.string().min(1),
  /** Ruta pública ("/sfx/x.wav") — el archivo vive en packages/app/public. */
  ruta: z.string().min(1).startsWith('/'),
  terminos: z.array(z.string().min(1)).min(1),
  gananciaDb: z.number().min(-40).max(6).optional(),
});

const esquemaCatalogoMusica = z.strictObject({
  id: z.string().min(1),
  nombre: z.string().min(1),
  /** Ruta pública del WAV (se importa a la biblioteca al primer uso). */
  ruta: z.string().min(1).startsWith('/'),
  /** Banda de tensión [min,max] a la que encaja (0–100). */
  bandaTension: z.tuple([z.number().min(0).max(100), z.number().min(0).max(100)]),
});

const esquemaCatalogos = z.strictObject({
  /** Muletillas a eliminar (migración del formato filler_words.json). */
  muletillas: z.array(z.string().min(1)).min(1),
  /** Efectos por palabra clave (migración del formato sfx_config.json). */
  sfx: z.array(esquemaCatalogoSfx),
  /** Pistas musicales de ejemplo (se importan a la biblioteca al usarlas). */
  musica: z.array(esquemaCatalogoMusica),
});

export const esquemaConfigApp = z
  .strictObject({
    motor: esquemaMotor,
    backend: esquemaBackend,
    audio: esquemaAudio,
    lineaTiempo: esquemaLineaTiempo,
    ffmpegMp3: esquemaFfmpegMp3,
    ui: esquemaUi,
    proyectos: esquemaProyectos,
    modoExpres: esquemaModoExpres,
    transcripcion: esquemaTranscripcion,
    catalogos: esquemaCatalogos,
  })
  .superRefine((valor, ctx) => {
    /* Referencias cruzadas del Modo Exprés: el strictObject cubre claves
     * desconocidas, estas reglas cubren referencias ROTAS ENTRE secciones —
     * y fallan al ARRANCAR, no al pulsar «Tejer». */
    const idsPresets = new Set(valor.modoExpres.presets.map((preset) => preset.id));
    if (!idsPresets.has(valor.modoExpres.presetPorDefecto)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['modoExpres', 'presetPorDefecto'],
        message: `«${valor.modoExpres.presetPorDefecto}» no existe en modoExpres.presets`,
      });
    }
    valor.modoExpres.presets.forEach((preset, indice) => {
      if (!valor.catalogos.musica.some((musica) => musica.id === preset.musica.idCatalogo)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modoExpres', 'presets', indice, 'musica', 'idCatalogo'],
          message: `La música «${preset.musica.idCatalogo}» del preset «${preset.id}» no está en catalogos.musica`,
        });
      }
    });
    const activos = valor.modoExpres.activosPorDefecto;
    if (!activos.transcripcion && (activos.muletillas || activos.sfx || activos.musica)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['modoExpres', 'activosPorDefecto', 'transcripcion'],
        message: 'activosPorDefecto declara dependientes de la transcripción con la transcripción apagada',
      });
    }
  });

export type ConfigApp = z.infer<typeof esquemaConfigApp>;
