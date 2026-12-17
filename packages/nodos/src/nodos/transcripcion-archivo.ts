/**
 * Nodo "Transcripción desde archivo" — runtime cliente, sin backend. Emite un
 * dato transcripcion/v1 ya disponible en el almacén de la sesión (por ejemplo
 * el JSON descargado de una prueba anterior y subido de nuevo). Sustituye a
 * `transcripcion-whisper` cuando se quiere saltar el paso lento de Whisper;
 * sus salidas y puertos son idénticos, así que el resto del grafo no cambia.
 */

import { ErrorConfiguracion, ErrorValidacion } from '@telar/motor';
import type { DefinicionNodo } from '@telar/motor';
import { comoTranscripcion, TIPO_DATO_TRANSCRIPCION } from '../nucleo/transcripcion';

export function crearDefinicionTranscripcionArchivo(): DefinicionNodo {
  return {
    tipo: 'transcripcion-archivo',
    version: '1.0.0',
    etiqueta: 'Transcripción desde archivo',
    descripcion:
      'Reutiliza una transcripción ya calculada (JSON transcripcion/v1 cargado en la sesión) en lugar de ' +
      'volver a ejecutar Whisper. Emite el mismo dato que el nodo de transcripción, con sus palabras y tiempos.',
    categoria: 'enriquecimiento',
    runtime: 'cliente',
    entradas: [],
    salidas: [
      {
        clave: 'transcripcion',
        etiqueta: 'Transcripción',
        tipo: 'dato',
        tipoDato: TIPO_DATO_TRANSCRIPCION,
        descripcion: 'Segmentos y palabras con marcas de tiempo (transcripcion/v1).',
      },
    ],
    parametros: [
      {
        tipo: 'texto',
        clave: 'idDato',
        etiqueta: 'Identificador de la transcripción',
        defecto: '',
        maxLongitud: 128,
        descripcion:
          'Id del dato transcripcion/v1 registrado en la sesión (lo asigna el Modo Exprés al cargar el JSON).',
      },
    ],
    modosDeFallo: [
      {
        codigo: 'ALMACEN_DATOS_NO_CONFIGURADO',
        categoria: 'configuracion',
        descripcion: 'La sesión no tiene almacén de datos.',
        reintentable: false,
      },
      {
        codigo: 'TRANSCRIPCION_ARCHIVO_SIN_ID',
        categoria: 'validacion',
        descripcion: 'El parámetro idDato está vacío.',
        reintentable: false,
      },
      {
        codigo: 'TRANSCRIPCION_ARCHIVO_NO_ENCONTRADA',
        categoria: 'validacion',
        descripcion: 'El dato indicado ya no existe en el almacén de la sesión.',
        reintentable: false,
      },
      {
        codigo: 'TRANSCRIPCION_ARCHIVO_INVALIDA',
        categoria: 'validacion',
        descripcion: 'El dato no es una transcripción transcripcion/v1 válida.',
        reintentable: false,
      },
    ],
    crearProcesador: () => ({
      ejecutar: async (entrada, contexto) => {
        const datos = contexto.servicios.datos;
        if (!datos) {
          throw new ErrorConfiguracion({
            codigo: 'ALMACEN_DATOS_NO_CONFIGURADO',
            mensaje: 'No hay almacén de datos en la sesión.',
            mensajeUsuario: 'La sesión no puede leer transcripciones guardadas. Reinicia la aplicación.',
            reintentable: false,
          });
        }
        const idDato = entrada.parametros.idDato;
        if (typeof idDato !== 'string' || idDato === '') {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_SIN_ID',
            mensaje: 'El parámetro idDato está vacío.',
            mensajeUsuario:
              'El nodo no sabe qué transcripción usar. Carga el archivo JSON en el Modo Exprés o indica el id en el inspector.',
            reintentable: false,
          });
        }
        const dato = datos.obtener(idDato);
        if (!dato) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_NO_ENCONTRADA',
            mensaje: `El dato ${idDato} no está en el almacén de la sesión.`,
            mensajeUsuario:
              'La transcripción cargada ya no está disponible (¿se recargó la página?). Vuelve a subir el archivo JSON.',
            reintentable: false,
          });
        }
        const transcripcion = comoTranscripcion(dato.contenido);
        if (dato.tipoDato !== TIPO_DATO_TRANSCRIPCION || !transcripcion) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_INVALIDA',
            mensaje: `El dato ${idDato} (${dato.tipoDato}) no es una transcripción transcripcion/v1 válida.`,
            mensajeUsuario:
              'El archivo cargado no tiene el formato de transcripción de Telar. Descarga el JSON de una prueba anterior y vuelve a subirlo.',
            reintentable: false,
          });
        }
        const stats = transcripcion.estadisticas;
        contexto.reportarProgreso(1, 'Transcripción cargada');
        contexto.registrar(
          `Transcripción reutilizada: ${stats?.palabras ?? '?'} palabra(s) en ${stats?.segmentos ?? '?'} segmento(s)` +
            ' (se omite Whisper).',
        );
        return {
          salidas: {
            transcripcion: { tipo: 'dato', idDato, tipoDato: TIPO_DATO_TRANSCRIPCION },
          },
        };
      },
    }),
  };
}
