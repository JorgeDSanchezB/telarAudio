'use client';

/**
 * Modo Exprés: la interfaz guiada de «un par de clicks». Una sola pantalla
 * editorial (paso 1 narración → paso 2 acabado y módulos → paso 3 tejer) que
 * monta un grafo REAL del motor (ver servicios/expres.ts): lo que se teje
 * aquí se puede refinar después en el Modo Estudio.
 *
 * Reglas LISTÓN aplicadas: sin estados falsos (las etapas son las del motor,
 * con su progreso real), los controles deshabilitados explican por qué y los
 * fallos ofrecen continuar sin la etapa problemática (nunca en silencio).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Icono, Marca } from '@telar/ui';
import type { NombreIcono } from '@telar/ui';
import { comoTranscripcion } from '@telar/nodos';
import type { TranscripcionV1 } from '@telar/nodos';
import { useAlmacen } from '../estado/almacen';
import { Avisos } from './Avisos';
import {
  MODULOS_QUE_REQUIEREN_BACKEND,
  MODULOS_QUE_REQUIEREN_TRANSCRIPCION,
  traducirTiempoGuion,
} from '../servicios/expres';
import type { ClaveModuloExpres, EtapaExpres } from '../servicios/expres';
import type { EstadoNodo } from '@telar/motor';

/** Metadatos de presentación de cada módulo (el copy es de UI, no de config). */
interface ModuloUI {
  clave: ClaveModuloExpres;
  titulo: string;
  descripcion: string;
  icono: NombreIcono;
}

const MODULOS_UI: ModuloUI[] = [
  { clave: 'limpieza', titulo: 'Limpieza de ruido', descripcion: 'Elimina el ruido de fondo de la grabación.', icono: 'cpu' },
  { clave: 'transcripcion', titulo: 'Transcripción', descripcion: 'Whisper escucha y anota cada palabra con su tiempo.', icono: 'onda' },
  { clave: 'muletillas', titulo: 'Quitar muletillas', descripcion: 'Corta «eh», «mmm»… y cierra los huecos con fundidos.', icono: 'tijeras' },
  { clave: 'sfx', titulo: 'Efectos de sonido', descripcion: 'Campanas, truenos, agua… donde la historia los nombra.', icono: 'rayo' },
  { clave: 'musica', titulo: 'Música de fondo', descripcion: 'Ambiente que sigue la tensión y baja cuando hablas.', icono: 'capas' },
  { clave: 'masterizado', titulo: 'Masterizado', descripcion: 'Normaliza el volumen al nivel de publicación.', icono: 'poder' },
];

const SEGUNDOS_MINUTOS = (segundos: number): string => {
  if (!Number.isFinite(segundos) || segundos < 0) segundos = 0;
  const m = Math.floor(segundos / 60);
  const s = Math.floor(segundos % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

const ETIQUETA_ESTADO: Partial<Record<EstadoNodo, string>> = {
  inactivo: 'en espera',
  'en-cola': 'en cola',
  ejecutando: 'tejiendo…',
  listo: 'listo',
  cacheado: 'reutilizado',
  error: 'falló',
  cancelado: 'cancelado',
  bloqueado: 'bloqueado',
  desactivado: 'apagado',
};

export function ModoExpres() {
  const router = useRouter();
  const estudio = useAlmacen((estado) => estado.estudio);
  const errorInicio = useAlmacen((estado) => estado.errorInicio);
  const inicializar = useAlmacen((estado) => estado.inicializar);
  const expres = useAlmacen((estado) => estado.expres);
  const config = useAlmacen((estado) => estado.config);
  const activos = useAlmacen((estado) => estado.activos);
  const estadosNodos = useAlmacen((estado) => estado.estadosNodos);
  const estadoBackend = useAlmacen((estado) => estado.estadoBackend);
  const versionDatos = useAlmacen((estado) => estado.versionDatos);
  const ocupadoMp3 = useAlmacen((estado) => estado.ocupadoMp3);

  const subirNarracion = useAlmacen((estado) => estado.subirNarracionExpres);
  const elegirActivoVoz = useAlmacen((estado) => estado.elegirActivoVoz);
  const fijarPreset = useAlmacen((estado) => estado.fijarPresetExpres);
  const alternarModulo = useAlmacen((estado) => estado.alternarModuloExpres);
  const tejer = useAlmacen((estado) => estado.tejerEpisodio);
  const reintentar = useAlmacen((estado) => estado.reintentarTejido);
  const continuarSin = useAlmacen((estado) => estado.continuarSinModulo);
  const cancelarEjecucion = useAlmacen((estado) => estado.cancelarEjecucion);
  const descargarTranscripcion = useAlmacen((estado) => estado.descargarTranscripcionExpres);
  const descargarTranscripcionJson = useAlmacen((estado) => estado.descargarTranscripcionJsonExpres);
  const cargarTranscripcion = useAlmacen((estado) => estado.cargarTranscripcionExpres);
  const quitarTranscripcion = useAlmacen((estado) => estado.quitarTranscripcionExpres);
  const exportarActivoMp3 = useAlmacen((estado) => estado.exportarActivoMp3);
  const descargarActivo = useAlmacen((estado) => estado.descargarActivo);
  const enviarALineaTiempo = useAlmacen((estado) => estado.enviarALineaTiempo);
  const verificarBackend = useAlmacen((estado) => estado.verificarBackend);
  const avisar = useAlmacen((estado) => estado.avisar);

  useEffect(() => {
    inicializar();
  }, [inicializar]);

  /* --- narración elegida (meta de la biblioteca) --- */
  const metaVoz = useMemo(
    () => activos.find((activo) => activo.id === expres.idActivoVoz) ?? null,
    [activos, expres.idActivoVoz],
  );
  const audiosBiblioteca = useMemo(
    // Solo narraciones subidas por el usuario: las salidas de nodos (p. ej.
    // «Ganancia (-3 dB)…») no son candidatas razonables para volver a tejer.
    () => activos.filter((activo) => !activo.nombre.startsWith('Música ejemplo —') && (activo.origen === 'subida' || activo.origen === 'rescate')),
    [activos],
  );

  /* --- presets desde la configuración --- */
  const presets = config?.modoExpres.presets ?? [];
  const presetActivo = presets.find((p) => p.id === expres.presetId) ?? null;

  /* --- etapas vivas del plan (estado real del motor, nada fingido) --- */
  const etapasVivas = useMemo(() => {
    if (!expres.plan) return [] as (EtapaExpres & { estadoNodo: EstadoNodo | undefined; detalleNodo: typeof estadosNodos[string] })[];
    return expres.plan.etapas.map((etapa) => ({
      ...etapa,
      estadoNodo: estadosNodos[etapa.idNodo]?.estado,
      detalleNodo: estadosNodos[etapa.idNodo],
    }));
  }, [expres.plan, estadosNodos]);

  /* --- transcripción del último tejido --- */
  const transcripcion = useMemo<TranscripcionV1 | null>(() => {
    if (!estudio || !expres.idDatoTranscripcion) return null;
    const dato = estudio.datos.obtener(expres.idDatoTranscripcion);
    return comoTranscripcion(dato?.contenido);
  }, [estudio, expres.idDatoTranscripcion, versionDatos]);

  /* --- URL del audio resultado (con revocado al desmontar/cambiar) --- */
  const idActivoFinal = expres.idActivoFinal;
  /** Episodio tejido por trozos: demasiado grande para el editor o ffmpeg.wasm. */
  const finalTroceado = idActivoFinal?.startsWith('troceado-') ?? false;
  const [urlAudio, setUrlAudio] = useState<string | null>(null);
  useEffect(() => {
    let revocado = false;
    let url: string | null = null;
    if (!estudio || !idActivoFinal) {
      setUrlAudio(null);
      return;
    }
    estudio.activos
      .obtenerBytes(idActivoFinal)
      .then((blob: Blob) => {
        if (revocado) return;
        url = URL.createObjectURL(blob);
        setUrlAudio(url);
      })
      .catch(() => {
        if (revocado) return;
        /* El botón queda deshabilitado CON la razón visible (LISTÓN 4). */
        setUrlAudio(null);
        avisar({
          titulo: 'No se pudo cargar el audio del episodio.',
          detalle: 'El archivo resultante no está en la biblioteca (puede haberse eliminado). Re-teje para regenerarlo.',
          categoria: 'validacion',
        });
      });
    return () => {
      revocado = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [estudio, idActivoFinal, avisar]);

  /* --- reproductor del resultado --- */
  const refAudio = useRef<HTMLAudioElement | null>(null);
  const [reproduciendo, setReproduciendo] = useState(false);
  const [segundoActual, setSegundoActual] = useState(0);
  const [duracion, setDuracion] = useState(0);
  const [saltoMs, setSaltoMs] = useState<number | null>(null);

  useEffect(() => {
    if (refAudio.current && saltoMs !== null) {
      refAudio.current.currentTime = saltoMs / 1000;
      void refAudio.current.play().catch(() => {
        /* el navegador puede exigir gesto: el click en el segmento lo es */
      });
      setSaltoMs(null);
    }
  }, [saltoMs, urlAudio]);

  /* --- subida (drag & drop o selector) --- */
  const refEntradaArchivo = useRef<HTMLInputElement | null>(null);
  const refEntradaTranscripcion = useRef<HTMLInputElement | null>(null);
  const [arrastrando, setArrastrando] = useState(false);
  const alRecibirArchivo = (lista: FileList | null): void => {
    const archivo = lista?.[0];
    if (!archivo) return;
    if ((lista?.length ?? 0) > 1) {
      avisar({
        titulo: `Se ignoraron ${lista!.length - 1} archivo(s): el Modo Exprés trabaja con una narración cada vez.`,
        detalle: 'Solo se subió el primero.',
        categoria: 'validacion',
      });
    }
    void subirNarracion(archivo);
  };

  /* --- resumen del grafo que se tejerá (vista previa honesta) --- */
  const cadenaPrevia = useMemo(() => {
    const nombres: string[] = [];
    for (const modulo of MODULOS_UI) {
      if (expres.modulos[modulo.clave]) {
        nombres.push(modulo.titulo.toLowerCase());
      }
    }
    return nombres;
  }, [expres.modulos]);

  /* Traduce un instante del guion (describe la voz base) al instante real
   * del audio resultado: si las muletillas cerraron huecos, todo lo posterior
   * adelanta. Sin esto, pulsar una línea aterrizaría tarde. */
  const tiempoEscuchable = (msBase: number): number => {
    if (!estudio || !transcripcion || !expres.modulos.muletillas) {
      return msBase;
    }
    const presetTejido = presets.find((p) => p.id === expres.presetId);
    if (!presetTejido) {
      return msBase;
    }
    return traducirTiempoGuion(msBase, transcripcion, estudio.config.catalogos.muletillas, {
      pausaMinimaMs: presetTejido.muletillas.pausaMinimaMs,
      fundidoMs: presetTejido.muletillas.fundidoMs,
      modo: presetTejido.muletillas.modo,
    });
  };

  const sinBackend = estadoBackend !== null && !estadoBackend.disponible;
  const comprobandoBackend = estadoBackend === null;
  const vozElegida = expres.idActivoVoz !== null;
  const enTejido = expres.fase === 'tejiendo';
  const maximoNarraciones = config?.ui.maximoNarracionesExpres ?? 8;

  if (errorInicio) {
    return (
      <div className="tlr-frontera" style={{ maxWidth: 640, margin: '80px auto' }}>
        <h2>Telar no pudo arrancar</h2>
        <p>{errorInicio}</p>
        <p style={{ color: 'var(--tlr-texto-suave)', fontSize: 13 }}>
          Revisa el archivo de configuración de la aplicación (packages/app/src/config/config.default.json)
          y recarga la página.
        </p>
      </div>
    );
  }

  if (!estudio) {
    return (
      <div className="tlr-cargando">
        <div className="tlr-cargando-inner">
          <Marca tamaño={44} />
          <div className="tlr-hilandero" aria-hidden="true" />
          <div className="tlr-cargando-texto">Montando el telar…</div>
        </div>
      </div>
    );
  }

  return (
    <div className="tlr-expres">
      <header className="tlr-exp-cabecera">
        <span className="tlr-marca">
          <Marca tamaño={24} />
          <span className="tlr-marca-nombre">Telar</span>
          <span className="tlr-marca-tag">postproducción de narración</span>
        </span>
        <span className="tlr-exp-pill-modo" title="Una sola pantalla: sube, elige el acabado y teje. El grafo completo queda en el Modo Estudio.">
          <Icono nombre="aguja" tamaño={13} />
          Modo Exprés
        </span>
        <span style={{ flex: 1 }} />
        <span
          className="tlr-pill-estado"
          title={
            comprobandoBackend
              ? 'Comprobando el backend opcional…'
              : estadoBackend?.disponible
                ? `Backend local v${estadoBackend.version ?? '?'} · capacidades: ${estadoBackend.capacidades.join(', ')}`
                : (estadoBackend?.detalle ?? 'Backend local inactivo: las etapas de navegador siguen funcionando')
          }
        >
          <span className={`tlr-punto ${estadoBackend?.disponible ? 'tlr-punto-activo' : 'tlr-punto-inactivo'}`} />
          {comprobandoBackend
            ? 'comprobando el backend…'
            : estadoBackend?.disponible
              ? `backend local · v${estadoBackend.version ?? '?'} · ${estadoBackend.capacidades.length} servicios`
              : 'backend local inactivo · etapas de navegador'}
        </span>
        <button
          type="button"
          className="tlr-boton tlr-boton-mini"
          onClick={() => void verificarBackend()}
          title="Volver a comprobar la conexión con el backend local (FFmpeg/Whisper)"
        >
          <Icono nombre="reintentar" tamaño={11} />
          Comprobar
        </button>
        <Link href="/" className="tlr-boton tlr-boton-mini" title="Vuelve al estudio de nodos y línea de tiempo">
          <Icono nombre="grafo" tamaño={12} />
          Modo estudio
        </Link>
      </header>

      <main className="tlr-exp-cuerpo">
        <section className="tlr-exp-heroe">
          <p className="tlr-exp-kicker">una pantalla · un par de clicks · acabado profesional</p>
          <h1 className="tlr-exp-titulo">
            De tu voz a un <em>episodio terminado</em>.
          </h1>
          <p className="tlr-exp-subtitulo">
            Sube la narración, elige el acabado y deja que el telar teja: limpieza, transcripción,
            muletillas, efectos, música y masterizado — todo activo por defecto, todo ajustable.
          </p>
        </section>

        {/* ------------------------------------------------ paso 1 · narración */}
        <section className="tlr-exp-paso" data-testid="paso-narracion">
          <div className="tlr-exp-numero" aria-hidden="true">1</div>
          <div className="tlr-exp-paso-cuerpo">
            <h2 className="tlr-exp-paso-titulo">Tu narración</h2>
            {!metaVoz ? (
              <div
                className={`tlr-exp-zona ${arrastrando ? 'tlr-exp-zona--activa' : ''} ${enTejido ? 'tlr-exp-zona--bloqueada' : ''}`}
                onDragOver={(evento) => {
                  evento.preventDefault();
                  if (!enTejido) setArrastrando(true);
                }}
                onDragLeave={() => setArrastrando(false)}
                onDrop={(evento) => {
                  evento.preventDefault();
                  setArrastrando(false);
                  alRecibirArchivo(evento.dataTransfer.files);
                }}
              >
                <span className="tlr-exp-zona-icono">
                  <Icono nombre="onda" tamaño={34} />
                </span>
                <p className="tlr-exp-zona-titulo">Arrastra aquí tu grabación de voz</p>
                <p className="tlr-exp-zona-detalle">
                  WAV, MP3, M4A, OGG… si el navegador no lo lee, se transcodifica solo.
                </p>
                <button
                  type="button"
                  className="tlr-boton tlr-boton-mini"
                  onClick={() => refEntradaArchivo.current?.click()}
                >
                  <Icono nombre="subir" tamaño={12} />
                  Elegir archivo
                </button>
                <input
                  ref={refEntradaArchivo}
                  type="file"
                  accept="audio/*"
                  style={{ display: 'none' }}
                  onChange={(evento) => {
                    alRecibirArchivo(evento.target.files);
                    evento.target.value = '';
                  }}
                />
              </div>
            ) : (
              <div className="tlr-exp-narracion">
                <span className="tlr-exp-narracion-icono">
                  <Icono nombre="onda" tamaño={17} />
                </span>
                <span className="tlr-exp-narracion-datos">
                  <span className="tlr-exp-narracion-nombre">{metaVoz.nombre}</span>
                  <span className="tlr-exp-narracion-meta">
                    {metaVoz.duracionMs !== null ? SEGUNDOS_MINUTOS(metaVoz.duracionMs / 1000) : '—'}
                    {' · '}
                    {(metaVoz.bytes / (1024 * 1024)).toFixed(1)} MB
                    {metaVoz.tasaMuestreo !== null ? ` · ${Math.round(metaVoz.tasaMuestreo / 1000)} kHz` : ''}
                  </span>
                </span>
                <button
                  type="button"
                  className="tlr-boton tlr-boton-mini"
                  onClick={() => refEntradaArchivo.current?.click()}
                  disabled={enTejido}
                  title={enTejido ? 'Espera a que termine el tejido en curso.' : 'Subir otra narración (la actual permanece en la biblioteca)'}
                >
                  <Icono nombre="subir" tamaño={12} />
                  Cambiar
                </button>
                <input
                  ref={refEntradaArchivo}
                  type="file"
                  accept="audio/*"
                  style={{ display: 'none' }}
                  onChange={(evento) => {
                    alRecibirArchivo(evento.target.files);
                    evento.target.value = '';
                  }}
                />
              </div>
            )}
            {audiosBiblioteca.length > 0 ? (
              <div className="tlr-exp-biblioteca">
                <span className="tlr-exp-biblioteca-etiqueta">
                  <Icono nombre="ovillo" tamaño={12} />
                  o elige de la biblioteca
                  {audiosBiblioteca.length > maximoNarraciones ? ` (${audiosBiblioteca.length} narraciones)` : ''}:
                </span>
                <div className="tlr-exp-biblioteca-chips">
                  {audiosBiblioteca.slice(0, maximoNarraciones).map((activo) => (
                    <button
                      key={activo.id}
                      type="button"
                      className={`tlr-exp-chip ${activo.id === expres.idActivoVoz ? 'tlr-exp-chip--activo' : ''}`}
                      onClick={() => elegirActivoVoz(activo.id)}
                      disabled={enTejido}
                      title={enTejido ? 'Espera a que termine el tejido en curso.' : activo.nombre}
                    >
                      {activo.nombre.replace(/\.[a-z0-9]+$/i, '')}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </section>

        {/* ------------------------------------------------ paso 2 · acabado */}
        <section className="tlr-exp-paso" data-testid="paso-acabado">
          <div className="tlr-exp-numero" aria-hidden="true">2</div>
          <div className="tlr-exp-paso-cuerpo">
            <h2 className="tlr-exp-paso-titulo">El acabado</h2>
            <p className="tlr-exp-paso-nota">Parámetros optimizados por tipo de relato; puedes afinarlos en el Modo Estudio.</p>
            <div className="tlr-exp-presets" role="radiogroup" aria-label="Acabado del episodio">
              {presets.map((preset, indice) => {
                const seleccionado = preset.id === expres.presetId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={seleccionado}
                    className={`tlr-exp-preset ${seleccionado ? 'tlr-exp-preset--activo' : ''}`}
                    onClick={() => fijarPreset(preset.id)}
                    data-testid={`preset-${preset.id}`}
                  >
                    <span className={`tlr-exp-preset-trama tlr-exp-preset-trama--${indice}`} aria-hidden="true" />
                    <span className="tlr-exp-preset-nombre">{preset.nombre}</span>
                    <span className="tlr-exp-preset-descripcion">{preset.descripcion}</span>
                    <span className="tlr-exp-preset-specs">
                      whisper {preset.transcripcion.modelo} · música{' '}
                      {preset.musica.variarPorTension ? 'según la tensión' : `«${preset.musica.idCatalogo}»`} · sfx{' '}
                      {preset.sfx.gananciaSfxDb} dB
                    </span>
                    {seleccionado ? (
                      <span className="tlr-exp-preset-marca" aria-hidden="true">
                        <Icono nombre="exito" tamaño={13} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <h3 className="tlr-exp-subtitulo-lista">Todo activo por defecto — apaga lo que no quieras</h3>
            <ul className="tlr-exp-modulos">
              {MODULOS_UI.map((modulo) => {
                const activo = expres.modulos[modulo.clave];
                const requiereTranscripcion = MODULOS_QUE_REQUIEREN_TRANSCRIPCION.includes(modulo.clave);
                const bloqueado = requiereTranscripcion && !expres.modulos.transcripcion;
                const requiereBackend =
                  MODULOS_QUE_REQUIEREN_BACKEND.includes(modulo.clave) &&
                  !(modulo.clave === 'transcripcion' && expres.transcripcionSubida !== null);
                return (
                  <li
                    key={modulo.clave}
                    className={`tlr-exp-modulo ${bloqueado ? 'tlr-exp-modulo--bloqueado' : ''} ${activo ? 'tlr-exp-modulo--activo' : ''}`}
                  >
                    <span className="tlr-exp-modulo-icono">
                      <Icono nombre={modulo.icono} tamaño={15} />
                    </span>
                    <span className="tlr-exp-modulo-textos">
                      <span className="tlr-exp-modulo-titulo">
                        {modulo.titulo}
                        {requiereBackend ? (
                          <span
                            className="tlr-exp-modulo-requisito"
                            title={sinBackend
                              ? 'Esta etapa necesita el backend local (uvicorn con FFmpeg/Whisper), que ahora no responde: al tejer se te ofrecerá continuar sin ella.'
                              : 'Esta etapa se procesa en el backend local (FFmpeg/Whisper).'}
                          >
                            <Icono nombre="cpu" tamaño={10} />
                            {sinBackend ? 'backend caído' : 'backend'}
                          </span>
                        ) : null}
                      </span>
                      <span className="tlr-exp-modulo-detalle">
                        {bloqueado
                          ? 'Necesita la transcripción: actívala para usar este módulo.'
                          : modulo.clave === 'transcripcion' && expres.transcripcionSubida
                            ? `Usando «${expres.transcripcionSubida.nombre}»: se omite Whisper.`
                            : modulo.descripcion}
                      </span>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={activo}
                      aria-label={`${activo ? 'Desactivar' : 'Activar'} «${modulo.titulo}»`}
                      className="tlr-exp-interruptor"
                      disabled={bloqueado}
                      onClick={() => alternarModulo(modulo.clave)}
                      title={
                        bloqueado
                          ? 'Bloqueado: este módulo necesita la transcripción activa.'
                          : activo
                            ? `Desactivar «${modulo.titulo}»`
                            : `Activar «${modulo.titulo}»`
                      }
                      data-testid={`modulo-${modulo.clave}`}
                    >
                      <span className="tlr-exp-interruptor-hilo" aria-hidden="true" />
                      <span className="tlr-exp-interruptor-perilla" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="tlr-exp-transcripcion" data-testid="transcripcion-archivo">
              <span className="tlr-exp-biblioteca-etiqueta">
                <Icono nombre="disco" tamaño={12} />
                ¿Ya tienes la transcripción? Sáltate Whisper subiendo su JSON.
              </span>
              {expres.transcripcionSubida ? (
                <div className="tlr-exp-narracion">
                  <span className="tlr-exp-narracion-icono">
                    <Icono nombre="exito" tamaño={16} />
                  </span>
                  <span className="tlr-exp-narracion-datos">
                    <span className="tlr-exp-narracion-nombre">{expres.transcripcionSubida.nombre}</span>
                    <span className="tlr-exp-narracion-meta">
                      {expres.transcripcionSubida.segmentos} segmento(s) · {expres.transcripcionSubida.palabras} palabra(s) · se omite Whisper
                    </span>
                  </span>
                  <button
                    type="button"
                    className="tlr-boton tlr-boton-mini"
                    onClick={() => quitarTranscripcion()}
                    disabled={enTejido}
                    title={enTejido ? 'Espera a que termine el tejido en curso.' : 'Descartar la transcripción cargada (se volverá a usar Whisper)'}
                    data-testid="quitar-transcripcion"
                  >
                    Quitar
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="tlr-boton tlr-boton-mini"
                    onClick={() => refEntradaTranscripcion.current?.click()}
                    disabled={enTejido}
                    title="Carga un JSON transcripcion/v1 descargado de una prueba anterior para no volver a ejecutar Whisper"
                    data-testid="subir-transcripcion"
                  >
                    <Icono nombre="subir" tamaño={12} />
                    Subir transcripción .json
                  </button>
                  <span className="tlr-exp-paso-nota" style={{ margin: 0 }}>
                    Al terminar un tejido puedes descargarla en «Transcripción .json» y reutilizarla aquí.
                  </span>
                  <input
                    ref={refEntradaTranscripcion}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={(evento) => {
                      const archivo = evento.target.files?.[0];
                      if (archivo) void cargarTranscripcion(archivo);
                      evento.target.value = '';
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </section>

        {/* ------------------------------------------------ paso 3 · tejer */}
        <section className="tlr-exp-paso" data-testid="paso-tejer">
          <div className="tlr-exp-numero" aria-hidden="true">3</div>
          <div className="tlr-exp-paso-cuerpo">
            <h2 className="tlr-exp-paso-titulo">Tejer</h2>

            {expres.fase !== 'terminado' ? (
              <>
                <p className="tlr-exp-cadena" data-testid="cadena-previa">
                  {cadenaPrevia.length > 0 ? (
                    <>
                      <span className="tlr-exp-cadena-etiqueta">se tejerá:</span>
                      {cadenaPrevia.map((nombre, i) => (
                        <span key={nombre} className="tlr-exp-cadena-pieza">
                          {i > 0 ? <span className="tlr-exp-cadena-flecha" aria-hidden="true">→</span> : null}
                          {nombre}
                        </span>
                      ))}
                    </>
                  ) : (
                    <span className="tlr-exp-cadena-vacia">
                      Sin módulos activos: el resultado sería tu narración tal cual. Enciende alguno en el paso 2.
                    </span>
                  )}
                </p>
                <div className="tlr-exp-acciones">
                  <button
                    type="button"
                    className="tlr-exp-boton-tejer"
                    onClick={() => void tejer()}
                    disabled={!vozElegida || expres.fase === 'tejiendo'}
                    title={
                      !vozElegida
                        ? 'Sube o elige una narración en el paso 1.'
                        : expres.fase === 'tejiendo'
                          ? 'El tejido está en curso.'
                          : 'Monta el grafo de tu episodio y lo ejecuta de una vez.'
                    }
                    data-testid="tejer"
                  >
                    <Icono nombre="aguja" tamaño={18} />
                    {expres.fase === 'tejiendo' ? 'Tejiendo…' : 'Tejer episodio'}
                  </button>
                  {expres.fase === 'tejiendo' ? (
                    <button type="button" className="tlr-boton tlr-boton-peligro" onClick={cancelarEjecucion}>
                      <Icono nombre="detener" tamaño={13} />
                      Detener
                    </button>
                  ) : null}
                </div>
                {!vozElegida ? (
                  <p className="tlr-exp-ayuda">Sube tu narración en el paso 1 para poder tejer.</p>
                ) : null}
              </>
            ) : null}

            {expres.plan && expres.fase !== 'configuracion' ? (
              <ol className="tlr-exp-etapas" data-testid="etapas">
                {etapasVivas.map((etapa) => (
                  <li
                    key={etapa.idNodo}
                    className={`tlr-exp-etapa tlr-exp-etapa--${etapa.estadoNodo ?? 'inactivo'}`}
                  >
                    <span className="tlr-exp-etapa-marca" aria-hidden="true">
                      {etapa.estadoNodo === 'listo' || etapa.estadoNodo === 'cacheado' ? (
                        <Icono nombre="exito" tamaño={12} />
                      ) : etapa.estadoNodo === 'error' ? (
                        <Icono nombre="fallo" tamaño={12} />
                      ) : etapa.estadoNodo === 'ejecutando' ? (
                        <span className="tlr-exp-hilandero-etapa" aria-hidden="true" />
                      ) : (
                        <span className="tlr-exp-etapa-punto" aria-hidden="true" />
                      )}
                    </span>
                    <span className="tlr-exp-etapa-textos">
                      <span className="tlr-exp-etapa-titulo">{etapa.titulo}</span>
                      <span className="tlr-exp-etapa-detalle">
                        {etapa.detalleNodo?.estado === 'ejecutando' && etapa.detalleNodo.mensajeProgreso
                          ? etapa.detalleNodo.mensajeProgreso
                          : etapa.detalle}
                        {etapa.detalleNodo?.estado === 'ejecutando' && typeof etapa.detalleNodo.progreso === 'number'
                          ? ` · ${Math.round(etapa.detalleNodo.progreso * 100)} %`
                          : ''}
                      </span>
                    </span>
                    <span className="tlr-exp-etapa-estado">
                      {ETIQUETA_ESTADO[etapa.estadoNodo ?? 'inactivo'] ?? 'en espera'}
                    </span>
                  </li>
                ))}
              </ol>
            ) : null}

            {expres.fase === 'error' ? (
              <div className="tlr-exp-error" role="alert" data-testid="error-tejido">
                <span className="tlr-exp-error-icono">
                  <Icono nombre="fallo" tamaño={16} />
                </span>
                <div className="tlr-exp-error-cuerpo">
                  <p className="tlr-exp-error-titulo">Una etapa del tejido falló</p>
                  <p className="tlr-exp-error-detalle">{expres.error}</p>
                  <div className="tlr-exp-error-acciones">
                    <button type="button" className="tlr-boton tlr-boton-mini" onClick={() => void reintentar()}>
                      <Icono nombre="reintentar" tamaño={12} />
                      Reintentar
                    </button>
                    {expres.moduloFallido ? (
                      <button
                        type="button"
                        className="tlr-boton tlr-boton-mini"
                        onClick={() => void continuarSin(expres.moduloFallido!)}
                        data-testid="continuar-sin"
                      >
                        Continuar sin esta etapa
                      </button>
                    ) : null}
                    <Link href="#paso-acabado" className="tlr-boton tlr-boton-mini">
                      Ajustar módulos
                    </Link>
                  </div>
                </div>
              </div>
            ) : null}

            {expres.fase === 'terminado' && expres.idActivoFinal ? (
              <div className="tlr-exp-resultado" data-testid="resultado">
                <div className="tlr-exp-resultado-cabecera">
                  <p className="tlr-exp-resultado-titulo">Episodio tejido</p>
                  <p className="tlr-exp-resultado-sub">
                    {finalTroceado
                      ? 'Escucha o descarga el WAV. Se tejió por trozos: demasiado largo para abrirlo entero en el estudio.'
                      : 'Escucha, descarga o refina en el estudio.'}
                  </p>
                </div>

                <div className="tlr-exp-reproductor">
                  <audio
                    ref={refAudio}
                    src={urlAudio ?? undefined}
                    preload="metadata"
                    onLoadedMetadata={(evento) => setDuracion(evento.currentTarget.duration)}
                    onTimeUpdate={(evento) => setSegundoActual(evento.currentTarget.currentTime)}
                    onPlay={() => setReproduciendo(true)}
                    onPause={() => setReproduciendo(false)}
                    onEnded={() => setReproduciendo(false)}
                  />
                  <button
                    type="button"
                    className="tlr-exp-reproducir"
                    aria-label={reproduciendo ? 'Pausar' : 'Reproducir'}
                    disabled={!urlAudio}
                    onClick={() => {
                      const audio = refAudio.current;
                      if (!audio) return;
                      if (audio.paused) {
                        void audio.play().catch(() => undefined);
                      } else {
                        audio.pause();
                      }
                    }}
                  >
                    <Icono nombre={reproduciendo ? 'pausar' : 'reproducir'} tamaño={16} />
                  </button>
                  <span className="tlr-exp-tiempo" aria-hidden="true">{SEGUNDOS_MINUTOS(segundoActual)}</span>
                  <input
                    type="range"
                    className="tlr-exp-barra"
                    min={0}
                    max={duracion || 0}
                    step={0.1}
                    value={segundoActual}
                    aria-label="Posición del episodio"
                    onChange={(evento) => {
                      const audio = refAudio.current;
                      const valor = Number(evento.target.value);
                      if (audio) {
                        audio.currentTime = valor;
                      }
                      setSegundoActual(valor);
                    }}
                  />
                  <span className="tlr-exp-tiempo" aria-hidden="true">{SEGUNDOS_MINUTOS(duracion)}</span>
                </div>

                {transcripcion ? (
                  <details className="tlr-exp-guion" open>
                    <summary>
                      <Icono nombre="capas" tamaño={13} />
                      Transcripción — {transcripcion.segmentos.length} segmento(s) · pulsa una línea para escucharla
                    </summary>
                    <ul className="tlr-exp-guion-lista">
                      {transcripcion.segmentos.map((segmento, indice) => (
                        <li key={indice}>
                          <button
                            type="button"
                            className="tlr-exp-guion-linea"
                            onClick={() => setSaltoMs(tiempoEscuchable(segmento.inicioMs))}
                          >
                            <span className="tlr-exp-guion-tiempo">{SEGUNDOS_MINUTOS(tiempoEscuchable(segmento.inicioMs) / 1000)}</span>
                            <span className="tlr-exp-guion-texto">{segmento.texto}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}

                <div className="tlr-exp-resultado-acciones">
                  <button
                    type="button"
                    className="tlr-exp-boton-secundario"
                    onClick={() => void tejer()}
                    title="Vuelve a tejer con la configuración actual (lo ya logrado se reutiliza)"
                  >
                    <Icono nombre="reintentar" tamaño={13} />
                    Re-tejer
                  </button>
                  <button
                    type="button"
                    className="tlr-boton"
                    onClick={() => descargarTranscripcion()}
                    disabled={!transcripcion}
                    title={transcripcion ? 'Guarda el guion con marcas de tiempo' : 'El tejido actual no generó transcripción'}
                  >
                    <Icono nombre="disco" tamaño={13} />
                    Transcripción .txt
                  </button>
                  <button
                    type="button"
                    className="tlr-boton"
                    onClick={() => descargarTranscripcionJson()}
                    disabled={!transcripcion}
                    title={
                      transcripcion
                        ? 'Guarda la transcripción completa en JSON para reutilizarla en otra prueba sin Whisper'
                        : 'El tejido actual no generó transcripción'
                    }
                    data-testid="descargar-transcripcion-json"
                  >
                    <Icono nombre="disco" tamaño={13} />
                    Transcripción .json
                  </button>
                  <button
                    type="button"
                    className="tlr-boton"
                    onClick={() => expres.idActivoFinal && void exportarActivoMp3(expres.idActivoFinal)}
                    disabled={ocupadoMp3 || finalTroceado}
                    title={
                      finalTroceado
                        ? 'El episodio es demasiado grande para convertirlo a MP3 en el navegador; descárgalo en WAV.'
                        : 'Convierte el episodio a MP3 (primera carga tarda unos segundos)'
                    }
                  >
                    <Icono nombre="descargar" tamaño={13} />
                    {ocupadoMp3 ? 'Convirtiendo MP3…' : 'Descargar MP3'}
                  </button>
                  <button
                    type="button"
                    className="tlr-boton"
                    onClick={() => expres.idActivoFinal && descargarActivo(expres.idActivoFinal)}
                    disabled={!expres.idActivoFinal}
                    title="Descarga el episodio en WAV sin recodificar"
                  >
                    <Icono nombre="descargar" tamaño={13} />
                    Descargar WAV
                  </button>
                  <button
                    type="button"
                    className="tlr-exp-boton-primario"
                    onClick={() => {
                      if (finalTroceado) return;
                      if (expres.plan) {
                        enviarALineaTiempo(expres.plan.idNodoFinal);
                      }
                      router.push('/');
                    }}
                    disabled={finalTroceado}
                    title={
                      finalTroceado
                        ? 'Este episodio se tejió por trozos y no cabe entero en el editor del estudio. Descárgalo en WAV.'
                        : 'Lleva el episodio a la línea de tiempo y abre el estudio para afinarlo'
                    }
                  >
                    Refinar en el estudio
                    <Icono nombre="enviar" tamaño={13} />
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      </main>

      <footer className="tlr-exp-pie">
        <span>Telar Audio · postproducción de narración en español</span>
        <Link href="/">el estudio completo está a un clic</Link>
      </footer>

      <Avisos />
    </div>
  );
}
