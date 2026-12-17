/**
 * Nodo "Música de fondo" — migra la Fase 3–4 de bardoStudio: las pistas (de
 * la biblioteca o el catálogo de la app) cubren la voz; la pista CAMBIA
 * según la banda de tensión de cada momento (calma, misterio, batalla…), su
 * volumen sigue la curva de tensión (relativo a la voz) y baja donde hay voz
 * (ducking por energía). La curva se corrige en el inspector y este nodo se
 * recalcula solo.
 */

import { ErrorConfiguracion, ErrorValidacion } from '@telar/motor';
import type { DefinicionNodo } from '@telar/motor';
import { TIPO_DATO_TENSION } from '../nucleo/tension';
import {
  gananciaMusicaRelativaDb,
  planMusica,
  ventanasConVoz,
  validarCurva,
} from '../nucleo/musica';
import type { PistaMusicalCandidata } from '../nucleo/musica';
import { medirRmsDb } from '../nucleo/sonoridad';
import { renderizarAActivo } from './util-render';
import { resolverDato } from './usoDatos';

/** Entrada de `catalogos.musica` tal como la valida la app (zod). */
interface EntradaCatalogoMusica {
  id: string;
  nombre: string;
  ruta: string;
  bandaTension: [number, number];
}

interface PistaCargada {
  buffer: AudioBuffer;
  duracionMs: number;
  bandaTension: [number, number];
  nombre: string;
}

/** RMS por ventana para el ducking: energía de la voz sin Web Audio en el núcleo. */
function rmsPorVentanas(buffer: AudioBuffer, ventanaMs: number): Float32Array {
  const muestrasPorVentana = Math.max(1, Math.round((buffer.sampleRate * ventanaMs) / 1000));
  const total = Math.ceil(buffer.length / muestrasPorVentana);
  const salida = new Float32Array(total);
  const canal = buffer.numberOfChannels > 0 ? buffer.getChannelData(0) : new Float32Array(0);
  for (let v = 0; v < total; v += 1) {
    const desde = v * muestrasPorVentana;
    const hasta = Math.min(desde + muestrasPorVentana, canal.length);
    let suma = 0;
    for (let i = desde; i < hasta; i += 1) {
      suma += canal[i]! * canal[i]!;
    }
    salida[v] = hasta > desde ? Math.sqrt(suma / (hasta - desde)) : 0;
  }
  return salida;
}

function canalesDeBuffer(buffer: AudioBuffer): Float32Array[] {
  const canales: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    canales.push(buffer.getChannelData(c));
  }
  return canales;
}

export function crearDefinicionMusica(): DefinicionNodo {
  return {
    tipo: 'asignacion-musica',
    version: '1.0.0',
    etiqueta: 'Música de fondo',
    descripcion:
      'Añade música bajo la narración: la pista cambia según la tensión del relato (bandas de catalogos.musica) o ' +
      'se usa una pista fija de la biblioteca. La música suena siempre POR DEBAJO de la voz (ganancia relativa a la ' +
      'sonoridad de la voz), sigue la curva de tensión y baja automáticamente cuando hay voz (ducking).',
    categoria: 'enriquecimiento',
    runtime: 'cliente',
    entradas: [
      { clave: 'voz', etiqueta: 'Voz', tipo: 'audio', requerida: true },
      {
        clave: 'curva',
        etiqueta: 'Curva de tensión',
        tipo: 'dato',
        tipoDato: TIPO_DATO_TENSION,
        requerida: true,
        descripcion: 'La curva del nodo Análisis de tensión (corregible en su inspector).',
      },
    ],
    salidas: [{ clave: 'mezcla', etiqueta: 'Voz + música', tipo: 'audio' }],
    parametros: [
      {
        tipo: 'activo',
        clave: 'pista',
        etiqueta: 'Pista musical',
        formato: 'audio',
        defecto: '',
        descripcion:
          'Un archivo de música de la biblioteca (impórtala arriba o usa las pistas de ejemplo). Se usa si ' +
          '«variarPorTension» está apagado.',
      },
      {
        tipo: 'booleano',
        clave: 'variarPorTension',
        etiqueta: 'Cambiar de pista según la tensión',
        defecto: false,
        descripcion:
          'Si está activo, elige pista en cada sección según las bandas de tensión de catalogos.musica (calma, ' +
          'misterio, tensión, batalla…) en lugar de repetir una sola pista.',
      },
      {
        tipo: 'numero',
        clave: 'gananciaMusicaDb',
        etiqueta: 'Volumen música (relativo a la voz)',
        defecto: -18,
        min: -40,
        max: 0,
        paso: 1,
        unidad: 'dB',
        descripcion:
          'Cuántos dB por debajo de la sonoridad de la voz suena la música (p. ej. −18 = música 18 dB más baja). ' +
          'La tensión añade hasta +6 dB en los picos.',
      },
      {
        tipo: 'booleano',
        clave: 'ducking',
        etiqueta: 'Bajar música bajo la voz',
        defecto: true,
        descripcion: 'Duck automático: la música baja cuando la narración habla.',
      },
      {
        tipo: 'numero',
        clave: 'gananciaDuckingDb',
        etiqueta: 'Cuánto baja con voz',
        defecto: -8,
        min: -24,
        max: 0,
        paso: 1,
        unidad: 'dB',
        descripcion: 'Cuántos dB se resta la música en las ventanas con voz.',
      },
    ],
    modosDeFallo: [
      {
        codigo: 'SIN_PISTA',
        categoria: 'validacion',
        descripcion: 'No se eligió pista musical (ni hay catálogo con variación por tensión).',
        reintentable: false,
      },
      {
        codigo: 'CURVA_INCOMPATIBLE',
        categoria: 'validacion',
        descripcion: 'La entrada curva no es un dato tension/v1.',
        reintentable: false,
      },
      {
        codigo: 'MUSICA_SIN_VOZ',
        categoria: 'configuracion',
        descripcion: 'No hay audio de voz conectado.',
        reintentable: false,
      },
      {
        codigo: 'MUSICA_CONFIG_INCOMPLETA',
        categoria: 'configuracion',
        descripcion: 'Falta audio.musica (crucePistasMs, duracionMinimaSeccionMs) en la configuración.',
        reintentable: false,
      },
      {
        codigo: 'MUSICA_ARCHIVO_INACCESIBLE',
        categoria: 'configuracion',
        descripcion: 'El archivo de una pista del catálogo no se pudo cargar.',
        reintentable: false,
      },
      {
        codigo: 'NODO_TIMEOUT',
        categoria: 'temporal',
        descripcion: 'La mezcla superó el tiempo máximo de ejecución.',
        reintentable: true,
      },
    ],
    crearProcesador: () => ({
      ejecutar: async (entrada, contexto) => {
        const valorVoz = entrada.entradas.voz?.[0];
        if (!valorVoz || valorVoz.tipo !== 'audio') {
          throw new ErrorConfiguracion({
            codigo: 'MUSICA_SIN_VOZ',
            mensaje: 'El nodo necesita audio de voz en la entrada "voz".',
            mensajeUsuario: 'Conecta la narración a la entrada de voz del nodo de música.',
            reintentable: false,
          });
        }

        const configuracion = contexto.servicios.configuracion;
        const crucePistasMs = configuracion?.leer<number>('audio.musica.crucePistasMs');
        const duracionMinimaSeccionMs = configuracion?.leer<number>('audio.musica.duracionMinimaSeccionMs');
        if (
          typeof crucePistasMs !== 'number' ||
          !Number.isFinite(crucePistasMs) ||
          typeof duracionMinimaSeccionMs !== 'number' ||
          !Number.isFinite(duracionMinimaSeccionMs)
        ) {
          throw new ErrorConfiguracion({
            codigo: 'MUSICA_CONFIG_INCOMPLETA',
            mensaje: 'Falta audio.musica (crucePistasMs, duracionMinimaSeccionMs) en la configuración.',
            mensajeUsuario:
              'La configuración de música está incompleta (audio.musica). ' +
              'Revisa packages/app/src/config/config.default.json.',
            reintentable: false,
          });
        }

        const dato = resolverDato(
          contexto,
          entrada.entradas.curva ?? [],
          TIPO_DATO_TENSION,
          'Música de fondo',
        );
        const curva = validarCurva(dato.contenido);
        if (!curva) {
          throw new ErrorValidacion({
            codigo: 'CURVA_INCOMPATIBLE',
            mensaje: 'El dato de curva tiene formato inválido.',
            mensajeUsuario: 'La curva de tensión llegó mal formada. Vuelve a ejecutar el nodo de análisis.',
            reintentable: false,
          });
        }

        // 1) Pistas: catálogo con variación por tensión o una pista fija.
        const variarPorTension = entrada.parametros.variarPorTension === true;
        const pistasCargadas = new Map<string, PistaCargada>();
        if (variarPorTension) {
          const catalogo = configuracion?.leer<EntradaCatalogoMusica[]>('catalogos.musica');
          if (Array.isArray(catalogo) && catalogo.length > 0) {
            for (let i = 0; i < catalogo.length; i += 1) {
              const entradaMusica = catalogo[i]!;
              contexto.reportarProgreso(
                0.1 + 0.3 * (i / catalogo.length),
                `Cargando la música «${entradaMusica.nombre}»…`,
              );
              try {
                const respuesta = await fetch(entradaMusica.ruta, { signal: contexto.senal });
                if (!respuesta.ok) {
                  throw new Error(`HTTP ${respuesta.status}`);
                }
                const bytes = new Uint8Array(await respuesta.arrayBuffer());
                const extension = /\.[a-z0-9]+$/i.exec(entradaMusica.ruta)?.[0]?.toLowerCase() ?? '.mp3';
                const mime = extension === '.wav' ? 'audio/wav' : 'audio/mpeg';
                const meta = await contexto.servicios.activos.poner(
                  new Blob([bytes as unknown as BlobPart], { type: mime }),
                  {
                    nombre: `Música — ${entradaMusica.nombre}${extension}`,
                    mime,
                    duracionMs: null,
                    tasaMuestreo: null,
                    canales: null,
                    bytes: bytes.byteLength,
                    origen: 'nodo',
                  },
                );
                const buffer = await contexto.servicios.audio.decodificar(meta.id, contexto.senal);
                pistasCargadas.set(entradaMusica.id, {
                  buffer,
                  duracionMs: Math.max(1, Math.round(buffer.duration * 1000)),
                  bandaTension: entradaMusica.bandaTension,
                  nombre: entradaMusica.nombre,
                });
              } catch (causa) {
                if (causa instanceof ErrorConfiguracion) throw causa;
                throw new ErrorConfiguracion(
                  {
                    codigo: 'MUSICA_ARCHIVO_INACCESIBLE',
                    mensaje: `No se pudo cargar la música "${entradaMusica.nombre}" desde ${entradaMusica.ruta}.`,
                    mensajeUsuario:
                      `El archivo de la música «${entradaMusica.nombre}» no está accesible (${entradaMusica.ruta}). ` +
                      'Comprueba que exista en packages/app/public/musica/ o ajusta la configuración.',
                    reintentable: false,
                  },
                  causa instanceof Error ? causa : undefined,
                );
              }
            }
          }
        }

        if (pistasCargadas.size === 0) {
          // Pista fija de la biblioteca (modo clásico).
          const idPista = entrada.parametros.pista;
          if (typeof idPista !== 'string' || idPista === '') {
            throw new ErrorValidacion({
              codigo: 'SIN_PISTA',
              mensaje: 'El parámetro pista musical está vacío y no hay catálogo con variación por tensión.',
              mensajeUsuario:
                'Elige una pista musical en el parámetro "Pista musical" (impórtala a la biblioteca o usa las de ejemplo).',
              reintentable: false,
            });
          }
          const metaPista = contexto.servicios.activos.obtenerMeta(idPista);
          if (!metaPista) {
            throw new ErrorConfiguracion({
              codigo: 'SIN_PISTA',
              mensaje: `La pista ${idPista} ya no está en la biblioteca.`,
              mensajeUsuario: 'La pista elegida ya no está en la biblioteca. Vuelve a elegirla en el parámetro "Pista musical".',
              reintentable: false,
            });
          }
          contexto.reportarProgreso(0.2, 'Decodificando la música…');
          const bufferPista = await contexto.servicios.audio.decodificar(idPista, contexto.senal);
          pistasCargadas.set(idPista, {
            buffer: bufferPista,
            duracionMs: Math.max(1, Math.round(bufferPista.duration * 1000)),
            bandaTension: [0, 100],
            nombre: metaPista.nombre,
          });
        }

        contexto.reportarProgreso(0.45, 'Decodificando la voz…');
        const bufferVoz = await contexto.servicios.audio.decodificar(valorVoz.idActivo, contexto.senal);
        const duracionVozMs = Math.round(bufferVoz.duration * 1000);

        // Ventanas con voz para el ducking (energía RMS de la propia voz).
        const ventanaMs = 100;
        const ventanas = ventanasConVoz(rmsPorVentanas(bufferVoz, ventanaMs), ventanaMs);

        // 2) Nivel relativo: cada pista se alinea con la sonoridad de la voz.
        const rmsVozDb = medirRmsDb(canalesDeBuffer(bufferVoz), bufferVoz.sampleRate);
        const candidatas: PistaMusicalCandidata[] = [];
        for (const [id, pista] of pistasCargadas) {
          const rmsPistaDb = medirRmsDb(canalesDeBuffer(pista.buffer), pista.buffer.sampleRate);
          candidatas.push({
            id,
            duracionMs: pista.duracionMs,
            bandaTension: pista.bandaTension,
            ajusteDb: gananciaMusicaRelativaDb(rmsVozDb, rmsPistaDb, 0),
          });
        }

        contexto.reportarProgreso(0.6, 'Planificando la música según la tensión…');
        const plan = planMusica(
          curva,
          duracionVozMs,
          candidatas,
          {
            gananciaMusicaDb: entrada.parametros.gananciaMusicaDb as number,
            ducking: entrada.parametros.ducking === true,
            gananciaDuckingDb: entrada.parametros.gananciaDuckingDb as number,
            fundidoMs: 250,
            crucePistasMs,
            duracionMinimaSeccionMs,
          },
          ventanas,
        );
        const nombresUsados = [...new Set(plan.tramos.map((tramo) => tramo.pistaId))]
          .map((id) => pistasCargadas.get(id)?.nombre ?? id)
          .join(', ');
        contexto.registrar(
          `Música: ${plan.tramos.length} tramo(s) en ${plan.secciones.length} sección(es) sobre ${duracionVozMs} ms` +
            ` (pistas: ${nombresUsados}; ${ventanas.length} ventana(s) con voz).`,
        );

        const elementos: Parameters<typeof renderizarAActivo>[0]['elementos'] = [
          {
            buffer: bufferVoz,
            inicioMs: 0,
            duracionMs: duracionVozMs,
            offsetMs: 0,
            gananciaDb: 0,
            fundidoEntradaMs: 0,
            fundidoSalidaMs: 0,
          },
          ...plan.tramos.map((tramo) => ({
            buffer: pistasCargadas.get(tramo.pistaId)!.buffer,
            inicioMs: tramo.inicioMs,
            duracionMs: tramo.duracionMs,
            offsetMs: tramo.offsetMs,
            gananciaDb: tramo.gananciaDb,
            fundidoEntradaMs: tramo.fundidoEntradaMs,
            fundidoSalidaMs: tramo.fundidoSalidaMs,
          })),
        ];

        const resultado = await renderizarAActivo(
          { elementos, duracionTotalMs: plan.duracionTotalMs },
          'Narración con música.wav',
          contexto,
          0.7,
          1,
        );
        return { salidas: { mezcla: { tipo: 'audio', idActivo: resultado.idActivo } } };
      },
    }),
  };
}
