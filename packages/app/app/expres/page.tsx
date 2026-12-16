'use client';

/**
 * Página del Modo Exprés: la interfaz guiada de «un par de clicks» (subir →
 * elegir acabado → tejer). Carga como componente cliente: comparte el mismo
 * almacén y el mismo estudio que la página principal, así que lo tejido aquí
 * se puede refinar en el estudio sin recargar nada.
 */

import dynamic from 'next/dynamic';

const ModoExpres = dynamic(() => import('../../src/componentes/ModoExpres').then((modulo) => modulo.ModoExpres), {
  ssr: false,
  loading: () => (
    <div style={{ display: 'grid', placeItems: 'center', height: '100vh', background: '#131014', color: '#efe9e1' }}>
      Abriendo el Modo Exprés…
    </div>
  ),
});

export default function PaginaExpres() {
  return <ModoExpres />;
}
