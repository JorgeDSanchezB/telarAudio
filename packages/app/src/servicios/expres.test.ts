/**
 * Pruebas del planificador del Modo Exprés (servicios/expres.ts).
 *
 * La garantía clave: TODAS las combinaciones de módulos (2^6) producen un
 * grafo que el propio GrafoDag acepta (puertos y tipos correctos) o fallan
 * con el error tipado que las avisa. Además, los presets de la configuración
 * por defecto deben caer dentro de los rangos de los nodos que consumen
 * (el «espejo» documentado en esquema.ts).
 */

import { describe, expect, it } from 'vitest';
import { GrafoDag, RegistroNodos } from '@telar/motor';
import { registrarNodosIncluidos } from '@telar/nodos';
import { cargarConfig } from '../config/cargarConfig';
import configPorDefecto from '../config/config.default.json';
import {
  aplicarAlternancia,
  cascadaAlDesactivar,
  MODULOS_QUE_REQUIEREN_TRANSCRIPCION,
  planificarGrafoExpres,
  presetExpres,
  resolverPistaMusical,
  traducirTiempoGuion,
  transcripcionATexto,
} from './expres';
import type { ModulosExpres } from './expres';
import type { TranscripcionV1 } from '@telar/nodos';

const ID_VOZ = 'activo-voz-de-prueba';
const ID_MUSICA = 'activo-musica-de-prueba';

const resultado = cargarConfig(configPorDefecto);
if (!resultado.ok) {
  throw new Error(`La configuración por defecto no valida: ${resultado.error}`);
}
const config = resultado.config;

const registro = new RegistroNodos();
registrarNodosIncluidos(registro, { modeloTranscripcionDefecto: config.transcripcion.modeloDefecto });

/** Todas las combinaciones de módulos activos (64). */
function combinaciones(): ModulosExpres[] {
  const claves = ['limpieza', 'transcripcion', 'muletillas', 'sfx', 'musica', 'masterizado'] as const;
  const salida: ModulosExpres[] = [];
  for (let mascara = 0; mascara < 2 ** claves.length; mascara += 1) {
    const modulos = {} as ModulosExpres;
    claves.forEach((clave, indice) => {
      modulos[clave] = Boolean(mascara & (2 ** indice));
    });
    salida.push(modulos);
  }
  return salida;
}

const TODO_ACTIVO: ModulosExpres = {
  limpieza: true,
  transcripcion: true,
  muletillas: true,
  sfx: true,
  musica: true,
  masterizado: true,
};

/** Monta el plan en un GrafoDag real: si un puerto o tipo no encaja, revienta aquí. */
function montarEnGrafo(plan: ReturnType<typeof planificarGrafoExpres>): void {
  const grafo = new GrafoDag((tipo) => registro.obtener(tipo));
  for (const nodo of plan.nodos) {
    grafo.agregarNodo(nodo);
  }
  for (const conexion of plan.conexiones) {
    grafo.conectar(conexion);
  }
}

describe('configuración del Modo Exprés', () => {
  it('trae tres presets con todo activo por defecto', () => {
    expect(config.modoExpres.presets.length).toBeGreaterThanOrEqual(3);
    expect(config.modoExpres.presetPorDefecto).toBe('cuentacuentos');
    expect(config.modoExpres.activosPorDefecto).toEqual({
      limpieza: true,
      transcripcion: true,
      muletillas: true,
      sfx: true,
      musica: true,
      masterizado: true,
    });
  });

  it('rechaza claves desconocidas en la sección (strictObject)', () => {
    const conBasura = {
      ...configPorDefecto,
      modoExpres: { ...configPorDefecto.modoExpres, inventado: true },
    } as Parameters<typeof cargarConfig>[0];
    const invalido = cargarConfig(conBasura);
    expect(invalido.ok).toBe(false);
    if (!invalido.ok) {
      expect(invalido.error).toContain('modoExpres');
    }
  });

  it('rechaza referencias cruzadas rotas al arrancar (no al tejer)', () => {
    // preset por defecto inexistente
    const presetRoto = cargarConfig({
      ...configPorDefecto,
      modoExpres: { ...configPorDefecto.modoExpres, presetPorDefecto: 'nada' },
    } as Parameters<typeof cargarConfig>[0]);
    expect(presetRoto.ok).toBe(false);
    if (!presetRoto.ok) {
      expect(presetRoto.error).toContain('presetPorDefecto');
    }

    // música del preset fuera del catálogo
    const presetsRotos = JSON.parse(JSON.stringify(configPorDefecto)) as typeof configPorDefecto;
    presetsRotos.modoExpres.presets[0]!.musica.idCatalogo = 'inventada';
    const musicaRota = cargarConfig(presetsRotos);
    expect(musicaRota.ok).toBe(false);
    if (!musicaRota.ok) {
      expect(musicaRota.error).toContain('idCatalogo');
    }

    // dependientes activos con la transcripción apagada de fábrica
    const incoherente = cargarConfig({
      ...configPorDefecto,
      modoExpres: {
        ...configPorDefecto.modoExpres,
        activosPorDefecto: { limpieza: true, transcripcion: false, muletillas: true, sfx: false, musica: false, masterizado: true },
      },
    } as Parameters<typeof cargarConfig>[0]);
    expect(incoherente.ok).toBe(false);
    if (!incoherente.ok) {
      expect(incoherente.error).toContain('activosPorDefecto');
    }
  });

  it('los presets caen dentro de los rangos de los nodos (espejo del esquema)', () => {
    /** Rango min/max de un parámetro numérico (null si no aplica). */
    const rango = (tipo: string, clave: string): { min: number; max: number } | null => {
      const parametro = registro.obtener(tipo)?.parametros.find((p) => p.clave === clave);
      if (!parametro || parametro.tipo !== 'numero' || parametro.min === undefined || parametro.max === undefined) {
        return null;
      }
      return { min: parametro.min, max: parametro.max };
    };
    const enRango = (valor: number, limite: { min: number; max: number } | null): void => {
      expect(limite).not.toBeNull();
      if (limite) {
        expect(valor).toBeGreaterThanOrEqual(limite.min);
        expect(valor).toBeLessThanOrEqual(limite.max);
      }
    };
    const esOpcionValida = (tipo: string, clave: string, valor: string): void => {
      const parametro = registro.obtener(tipo)?.parametros.find((p) => p.clave === clave);
      const opciones = parametro?.tipo === 'opcion' ? parametro.opciones : [];
      expect(opciones.some((o) => o.valor === valor)).toBe(true);
    };
    for (const preset of config.modoExpres.presets) {
      esOpcionValida('limpieza-ruido', 'intensidad', preset.limpieza.intensidad);
      esOpcionValida('limpieza-ruido', 'filtro', preset.limpieza.filtro);
      enRango(preset.muletillas.pausaMinimaMs, rango('eliminacion-muletillas', 'pausaMinimaMs'));
      enRango(preset.muletillas.fundidoMs, rango('eliminacion-muletillas', 'fundidoMs'));
      esOpcionValida('eliminacion-muletillas', 'modo', preset.muletillas.modo);
      enRango(preset.sfx.gananciaSfxDb, rango('colocacion-sfx', 'gananciaSfxDb'));
      enRango(preset.sfx.desplazamientoMs, rango('colocacion-sfx', 'desplazamientoMs'));
      enRango(preset.musica.gananciaMusicaDb, rango('asignacion-musica', 'gananciaMusicaDb'));
      enRango(preset.musica.gananciaDuckingDb, rango('asignacion-musica', 'gananciaDuckingDb'));
      enRango(preset.masterizado.objetivoRmsDb, rango('ganancia', 'objetivoRmsDb'));
      enRango(preset.masterizado.picoMaximoDbfs, rango('ganancia', 'picoMaximoDbfs'));
      esOpcionValida('transcripcion-whisper', 'modelo', preset.transcripcion.modelo);
      esOpcionValida('transcripcion-whisper', 'idioma', preset.transcripcion.idioma);
      const catalogoMusical = config.catalogos.musica.find((p) => p.id === preset.musica.idCatalogo);
      expect(catalogoMusical).toBeDefined();
    }
  });
});

describe('presetExpres', () => {
  it('devuelve el preset pedido', () => {
    expect(presetExpres(config, 'cronica').nombre).toBe('Crónica');
  });

  it('falla con error tipado si el preset no existe', () => {
    expect(() => presetExpres(config, 'inexistente')).toThrowError(/EXPRES_PRESET_INEXISTENTE|no existe/);
  });
});

describe('resolverPistaMusical', () => {
  const activos = [
    { id: 'a1', nombre: 'Música ejemplo — Calma 1.mp3' },
    { id: 'a2', nombre: 'narración.wav' },
  ];

  it('resuelve la pista del catálogo a un activo por nombre', () => {
    expect(resolverPistaMusical(activos as never, config, 'calma-1')).toBe('a1');
  });

  it('devuelve null si la pista no está en la biblioteca', () => {
    expect(
      resolverPistaMusical([{ id: 'otro', nombre: 'solo voz.wav' }] as never, config, 'calma-1'),
    ).toBeNull();
  });

  it('falla con error tipado si la música no está en el catálogo', () => {
    expect(() => resolverPistaMusical(activos as never, config, 'inventada')).toThrowError(
      /EXPRES_MUSICA_FUERA_DE_CATALOGO|no figura/,
    );
  });
});

describe('planificarGrafoExpres — las 64 combinaciones', () => {
  const preset = presetExpres(config, config.modoExpres.presetPorDefecto);

  it('las combinaciones válidas montan un grafo que el GrafoDag acepta', () => {
    let montadas = 0;
    let rechazadas = 0;
    for (const modulos of combinaciones()) {
      const dependientes = MODULOS_QUE_REQUIEREN_TRANSCRIPCION.filter((clave) => modulos[clave]);
      if (!modulos.transcripcion && dependientes.length > 0) {
        expect(() =>
          planificarGrafoExpres(registro, { activoVoz: ID_VOZ, idPistaMusical: ID_MUSICA, modulos, preset }),
        ).toThrowError(/EXPRES_MODULOS_INCOMPATIBLES|necesita la transcripción/);
        rechazadas += 1;
        continue;
      }
      const plan = planificarGrafoExpres(registro, {
        activoVoz: ID_VOZ,
        idPistaMusical: ID_MUSICA,
        modulos,
        preset,
      });
      montarEnGrafo(plan);
      montadas += 1;
    }
    // 64 combinaciones: sin transcripción solo valen las que no tienen dependientes (4).
    expect(rechazadas).toBe(28);
    expect(montadas).toBe(36);
  });

  it('sin transcripción no hay nodo de transcripción ni tensión', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: '',
      modulos: { limpieza: true, transcripcion: false, muletillas: false, sfx: false, musica: false, masterizado: true },
      preset,
    });
    expect(plan.idNodoTranscripcion).toBeNull();
    expect(plan.nodos.map((n) => n.tipo)).toEqual(['fuente-audio', 'limpieza-ruido', 'ganancia']);
  });

  it('la música sin pista en la biblioteca falla con error tipado (si no varía por tensión)', () => {
    const presetPistaFija = {
      ...preset,
      musica: { ...preset.musica, variarPorTension: false },
    };
    expect(() =>
      planificarGrafoExpres(registro, {
        activoVoz: ID_VOZ,
        idPistaMusical: '',
        modulos: TODO_ACTIVO,
        preset: presetPistaFija,
      }),
    ).toThrowError(/EXPRES_SIN_MUSICA_EN_BIBLIOTECA|no está en la biblioteca/);
  });

  it('con variación por tensión no exige pista en la biblioteca (la carga el nodo del catálogo)', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: '',
      modulos: TODO_ACTIVO,
      preset,
    });
    montarEnGrafo(plan);
    const musica = plan.nodos.find((n) => n.tipo === 'asignacion-musica')!;
    expect(musica.parametros.variarPorTension).toBe(preset.musica.variarPorTension);
  });

  it('con transcripción subida usa transcripcion-archivo (sin Whisper ni backend)', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: ID_MUSICA,
      idTranscripcionSubida: 'dato-transcripcion-1',
      modulos: TODO_ACTIVO,
      preset,
    });
    montarEnGrafo(plan);
    expect(plan.nodos.some((n) => n.tipo === 'transcripcion-whisper')).toBe(false);
    const archivo = plan.nodos.find((n) => n.tipo === 'transcripcion-archivo')!;
    expect(archivo.parametros.idDato).toBe('dato-transcripcion-1');
    expect(plan.idNodoTranscripcion).toBe(archivo.id);
    // No recibe audio: su transcripción ya existe en la sesión.
    expect(plan.conexiones.some((c) => c.destino.nodo === archivo.id)).toBe(false);
    // Los consumidores (sfx, muletillas, tensión) siguen conectados a su salida.
    const consumidores = plan.conexiones.filter((c) => c.origen.nodo === archivo.id);
    expect(consumidores.length).toBeGreaterThanOrEqual(3);
    const etapa = plan.etapas.find((e) => e.titulo === 'Transcripción');
    expect(etapa?.idNodo).toBe(archivo.id);
    expect(etapa?.detalle).toContain('se omite Whisper');
  });

  it('el nodo final es el último de la cadena según los módulos', () => {
    const casos: { modulos: ModulosExpres; tipoFinal: string }[] = [
      { modulos: TODO_ACTIVO, tipoFinal: 'ganancia' },
      {
        modulos: { ...TODO_ACTIVO, masterizado: false },
        tipoFinal: 'asignacion-musica',
      },
      {
        modulos: { ...TODO_ACTIVO, masterizado: false, musica: false },
        tipoFinal: 'eliminacion-muletillas',
      },
      {
        modulos: { ...TODO_ACTIVO, masterizado: false, musica: false, muletillas: false },
        tipoFinal: 'colocacion-sfx',
      },
      {
        modulos: { ...TODO_ACTIVO, masterizado: false, musica: false, muletillas: false, sfx: false },
        tipoFinal: 'limpieza-ruido',
      },
      {
        modulos: { ...TODO_ACTIVO, masterizado: false, musica: false, muletillas: false, sfx: false, limpieza: false },
        tipoFinal: 'fuente-audio',
      },
    ];
    for (const caso of casos) {
      const plan = planificarGrafoExpres(registro, {
        activoVoz: ID_VOZ,
        idPistaMusical: ID_MUSICA,
        modulos: caso.modulos,
        preset,
      });
      const nodoFinal = plan.nodos.find((n) => n.id === plan.idNodoFinal);
      expect(nodoFinal?.tipo).toBe(caso.tipoFinal);
    }
  });

  it('aplica los parámetros del preset a cada nodo', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: ID_MUSICA,
      modulos: TODO_ACTIVO,
      preset,
    });
    const por = (tipo: string) => plan.nodos.find((n) => n.tipo === tipo)!;
    expect(por('fuente-audio').parametros.archivo).toBe(ID_VOZ);
    expect(por('limpieza-ruido').parametros.intensidad).toBe(preset.limpieza.intensidad);
    expect(por('limpieza-ruido').parametros.filtro).toBe(preset.limpieza.filtro);
    expect(por('transcripcion-whisper').parametros.modelo).toBe(preset.transcripcion.modelo);
    expect(por('transcripcion-whisper').parametros.idioma).toBe(preset.transcripcion.idioma);
    expect(por('eliminacion-muletillas').parametros.modo).toBe(preset.muletillas.modo);
    expect(por('eliminacion-muletillas').parametros.pausaMinimaMs).toBe(preset.muletillas.pausaMinimaMs);
    expect(por('eliminacion-muletillas').parametros.fundidoMs).toBe(preset.muletillas.fundidoMs);
    expect(por('colocacion-sfx').parametros.gananciaSfxDb).toBe(preset.sfx.gananciaSfxDb);
    expect(por('colocacion-sfx').parametros.desplazamientoMs).toBe(preset.sfx.desplazamientoMs);
    expect(por('asignacion-musica').parametros.pista).toBe(ID_MUSICA);
    expect(por('asignacion-musica').parametros.variarPorTension).toBe(preset.musica.variarPorTension);
    expect(por('asignacion-musica').parametros.gananciaMusicaDb).toBe(preset.musica.gananciaMusicaDb);
    expect(por('asignacion-musica').parametros.ducking).toBe(preset.musica.ducking);
    expect(por('asignacion-musica').parametros.gananciaDuckingDb).toBe(preset.musica.gananciaDuckingDb);
    expect(por('ganancia').parametros.modo).toBe('normalizar_sonoridad');
    expect(por('ganancia').parametros.objetivoRmsDb).toBe(preset.masterizado.objetivoRmsDb);
    expect(por('ganancia').parametros.picoMaximoDbfs).toBe(preset.masterizado.picoMaximoDbfs);
  });

  it('las etapas siguen el orden del tejido y declaran su módulo', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: ID_MUSICA,
      modulos: TODO_ACTIVO,
      preset,
    });
    const titulos = plan.etapas.map((etapa) => etapa.titulo);
    expect(titulos).toEqual([
      'Tu narración',
      'Limpieza de ruido',
      'Transcripción',
      'Efectos de sonido',
      'Quitar muletillas',
      'Curva de tensión',
      'Música de fondo',
      'Masterizado',
    ]);
    // cada etapa apunta a un nodo del plan y lleva su módulo (o null para la fuente)
    for (const etapa of plan.etapas) {
      expect(plan.nodos.some((n) => n.id === etapa.idNodo)).toBe(true);
    }
    const tension = plan.etapas.find((e) => e.titulo === 'Curva de tensión');
    expect(tension?.modulo).toBe('musica');
  });

  it('los SFX se colocan sobre la voz base y las muletillas cortan DESPUÉS (alineación)', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: ID_MUSICA,
      modulos: TODO_ACTIVO,
      preset,
    });
    const idSfx = plan.nodos.find((n) => n.tipo === 'colocacion-sfx')!.id;
    const idMuletillas = plan.nodos.find((n) => n.tipo === 'eliminacion-muletillas')!.id;
    // el SFX recibe la voz base (la que describe la transcripción): limpieza o fuente
    const sfxVoz = plan.conexiones.find((c) => c.destino.nodo === idSfx && c.destino.puerto === 'voz');
    const idLimpieza = plan.nodos.find((n) => n.tipo === 'limpieza-ruido');
    expect(sfxVoz?.origen.nodo).toBe(idLimpieza?.id);
    // y las muletillas cortan la MEZCLA del SFX (los efectos viajan con su tramo)
    const muletillasAudio = plan.conexiones.find((c) => c.destino.nodo === idMuletillas && c.destino.puerto === 'audio');
    expect(muletillasAudio?.origen.nodo).toBe(idSfx);
  });

  it('los nodos llevan posiciones legibles de izquierda a derecha (para el estudio)', () => {
    const plan = planificarGrafoExpres(registro, {
      activoVoz: ID_VOZ,
      idPistaMusical: ID_MUSICA,
      modulos: TODO_ACTIVO,
      preset,
    });
    const fuente = plan.nodos.find((n) => n.tipo === 'fuente-audio')!;
    const final = plan.nodos.find((n) => n.id === plan.idNodoFinal)!;
    expect(final.posicion.x).toBeGreaterThan(fuente.posicion.x);
  });
});

describe('cascadaAlDesactivar', () => {
  it('apagar la transcripción arrastra a sus dependientes; los demás no tienen cascada', () => {
    expect(cascadaAlDesactivar('transcripcion').sort()).toEqual(['muletillas', 'musica', 'sfx']);
    expect(cascadaAlDesactivar('limpieza')).toEqual([]);
    expect(cascadaAlDesactivar('masterizado')).toEqual([]);
  });
});

describe('transcripcionATexto', () => {
  it('formatea el guion con marcas de tiempo mm:ss', () => {
    const texto = transcripcionATexto(
      {
        segmentos: [
          { inicioMs: 0, finMs: 1500, texto: 'Era una noche de truenos.' },
          { inicioMs: 61_000, finMs: 63_000, texto: 'Y el río seguía.' },
        ],
      },
      'relato',
    );
    expect(texto).toContain('[00:00 → 00:01] Era una noche de truenos.');
    expect(texto).toContain('[01:01 → 01:03] Y el río seguía.');
    expect(texto).toContain('relato');
  });
});

describe('aplicarAlternancia (lógica pura de los interruptores)', () => {
  const TODO: ModulosExpres = {
    limpieza: true,
    transcripcion: true,
    muletillas: true,
    sfx: true,
    musica: true,
    masterizado: true,
  };

  it('apagar la transcripción arrastra SOLO a sus dependientes y lo explica', () => {
    const { modulos, notas } = aplicarAlternancia(TODO, 'transcripcion');
    expect(modulos.transcripcion).toBe(false);
    expect(modulos.muletillas).toBe(false);
    expect(modulos.sfx).toBe(false);
    expect(modulos.musica).toBe(false);
    // los independientes sobreviven
    expect(modulos.limpieza).toBe(true);
    expect(modulos.masterizado).toBe(true);
    expect(notas.join(' ')).toContain('Música de fondo');
    expect(notas.join(' ')).toContain('Quitar muletillas');
  });

  it('encender un dependiente con la transcripción apagada la activa y lo explica', () => {
    const apagada: ModulosExpres = { ...TODO, transcripcion: false, muletillas: false, sfx: false, musica: false };
    const { modulos, notas } = aplicarAlternancia(apagada, 'sfx');
    expect(modulos.sfx).toBe(true);
    expect(modulos.transcripcion).toBe(true);
    expect(notas[0]).toContain('Efectos de sonido');
  });

  it('encender limpieza o masterizado JAMÁS activa la transcripción (bug del árbitro)', () => {
    const sinTrans: ModulosExpres = {
      limpieza: false,
      transcripcion: false,
      muletillas: false,
      sfx: false,
      musica: false,
      masterizado: false,
    };
    const limpieza = aplicarAlternancia(sinTrans, 'limpieza');
    expect(limpieza.modulos.limpieza).toBe(true);
    expect(limpieza.modulos.transcripcion).toBe(false);
    expect(limpieza.notas).toEqual([]);
    const masterizado = aplicarAlternancia(sinTrans, 'masterizado');
    expect(masterizado.modulos.masterizado).toBe(true);
    expect(masterizado.modulos.transcripcion).toBe(false);
    expect(masterizado.notas).toEqual([]);
  });

  it('apagar la transcripción sin dependientes activos no genera notas', () => {
    const solos: ModulosExpres = { ...TODO, muletillas: false, sfx: false, musica: false };
    const { modulos, notas } = aplicarAlternancia(solos, 'transcripcion');
    expect(modulos.transcripcion).toBe(false);
    expect(notas).toEqual([]);
  });
});

describe('traducirTiempoGuion (salto del guion al audio con muletillas quitadas)', () => {
  const CATALOGO = ['eh'];
  const PARAMS = { pausaMinimaMs: 300, fundidoMs: 25, modo: 'solo_pausas' as const };
  const transcripcion: TranscripcionV1 = {
    tipoDato: 'transcripcion/v1',
    idioma: 'es',
    modelo: 'tiny',
    duracionMs: 10_000,
    segmentos: [
      {
        inicioMs: 0,
        finMs: 10_000,
        texto: 'eh era una noche',
        palabras: [
          { palabra: 'eh', inicioMs: 1000, finMs: 1400 },
          { palabra: 'era', inicioMs: 2500, finMs: 2900 },
          { palabra: 'una', inicioMs: 4000, finMs: 4400 },
          { palabra: 'noche', inicioMs: 6000, finMs: 6600 },
        ],
      },
    ],
  };

  it('sin cortes el tiempo no cambia', () => {
    expect(traducirTiempoGuion(5000, transcripcion, ['xyz'], PARAMS)).toBe(5000);
  });

  it('un tiempo después del corte adelanta exactamente lo eliminado (400 ms)', () => {
    expect(traducirTiempoGuion(6000, transcripcion, CATALOGO, PARAMS)).toBe(5600);
    expect(traducirTiempoGuion(2500, transcripcion, CATALOGO, PARAMS)).toBe(2100);
  });

  it('antes del primer corte el tiempo no cambia', () => {
    expect(traducirTiempoGuion(500, transcripcion, CATALOGO, PARAMS)).toBe(500);
  });

  it('un tiempo dentro del corte cae en el borde del audio conservado', () => {
    expect(traducirTiempoGuion(1200, transcripcion, CATALOGO, PARAMS)).toBe(1000);
  });

  it('después del último tramo devuelve la duración del resultado', () => {
    expect(traducirTiempoGuion(10_500, transcripcion, CATALOGO, PARAMS)).toBe(9600);
  });
});
