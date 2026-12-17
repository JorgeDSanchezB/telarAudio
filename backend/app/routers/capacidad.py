"""Factoría de router de capacidad (protocolo de trabajos de un nodo pesado).

El protocolo es idéntico para toda capacidad (limpieza-ruido, transcodificar,
y las futuras): POST /trabajos, GET /trabajos (paginado), GET /trabajos/{id},
GET /trabajos/{id}/resultado, DELETE /trabajos/{id}. Esta factoría lo
implementa una vez; cada capacidad solo aporta prefijo, parser de parámetros
y nombre de archivo de resultado. Contrato completo en docs/api/contratos.md.
"""

from __future__ import annotations

import json
from collections.abc import Callable

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response

from ..config import Ajustes
from ..limitador import LimitadorTasa
from ..problemas import ErrorNegocio
from ..trabajos import GestorTrabajos


def crear_router_capacidad(
    *,
    ajustes: Ajustes,
    gestor: GestorTrabajos,
    limitador: LimitadorTasa,
    prefijo: str,
    desde_dict: Callable[[dict], object],
    nombre_resultado: str,
    media_type: str = "audio/wav",
) -> APIRouter:
    router = APIRouter(prefix=f"/api/v1/{prefijo}", tags=[prefijo])

    @router.post("/trabajos", status_code=202)
    async def crear_trabajo(
        request: Request,
        archivo: UploadFile = File(...),
        parametros: str = Form(...),
    ) -> JSONResponse:
        permitido, espera = limitador.permitir(request.client.host if request.client else "local")
        if not permitido:
            raise ErrorNegocio(
                429,
                "Demasiadas peticiones",
                "Límite de tasa alcanzado; espera unos segundos.",
                "LIMITE_TASA",
                "temporal",
                reintentable=True,
                retry_after=espera,
            )

        try:
            valores = json.loads(parametros)
            if not isinstance(valores, dict):
                raise ValueError("parametros debe ser un objeto JSON")
        except ValueError as error:
            raise ErrorNegocio(
                422,
                "Parámetros inválidos",
                f"El campo parametros debe ser JSON válido: {error}",
                "PARAMETROS_INVALIDOS",
                "validacion",
            ) from error
        parametros_capacidad = desde_dict(valores)

        # La subida se vuelca a disco por bloques (1 MB): nunca se acumula el
        # archivo entero en RAM del backend (una narración de 2 h son ~130 MB).
        trabajo = gestor.preparar()
        try:
            assert trabajo.entrada is not None
            tamano = 0
            with trabajo.entrada.open("wb") as destino:
                while True:
                    fragmento = await archivo.read(1024 * 1024)
                    if not fragmento:
                        break
                    tamano += len(fragmento)
                    if tamano > ajustes.max_bytes_subida:
                        raise ErrorNegocio(
                            413,
                            "Archivo demasiado grande",
                            f"El archivo supera el máximo de {ajustes.max_bytes_subida} bytes configurado en el backend.",
                            "ARCHIVO_GRANDE",
                            "validacion",
                        )
                    destino.write(fragmento)
            if tamano == 0:
                raise ErrorNegocio(
                    422,
                    "Archivo vacío",
                    "El archivo subido está vacío.",
                    "ARCHIVO_VACIO",
                    "validacion",
                )
        except BaseException:
            gestor.descartar(trabajo)
            raise

        gestor.iniciar(trabajo, parametros_capacidad)
        return JSONResponse(
            status_code=202,
            content={
                "id": trabajo.id,
                "estado": trabajo.estado,
                "enlaces": {
                    "self": f"/api/v1/{prefijo}/trabajos/{trabajo.id}",
                    "resultado": f"/api/v1/{prefijo}/trabajos/{trabajo.id}/resultado",
                },
            },
            headers={"Location": f"/api/v1/{prefijo}/trabajos/{trabajo.id}"},
        )

    @router.get("/trabajos")
    async def listar_trabajos(
        limit: int = Query(default=None, ge=1, le=None),
        cursor: str | None = Query(default=None),
    ) -> dict:
        limite_efectivo = min(limit or ajustes.limite_defecto_pagina, ajustes.max_limite_pagina)
        pagina, siguiente = gestor.listar(limite_efectivo, cursor)
        cuerpo = {"items": [trabajo.vista_publica() for trabajo in pagina]}
        if siguiente is not None:
            cuerpo["siguiente_cursor"] = siguiente
        return cuerpo

    @router.get("/trabajos/{id_trabajo}")
    async def estado_trabajo(id_trabajo: str) -> dict:
        trabajo = gestor.obtener(id_trabajo)
        if trabajo is None:
            raise ErrorNegocio(
                404,
                "Trabajo no encontrado",
                f"No existe el trabajo {id_trabajo}.",
                "TRABAJO_NO_ENCONTRADO",
                "validacion",
            )
        return trabajo.vista_publica()

    @router.get("/trabajos/{id_trabajo}/resultado")
    async def resultado_trabajo(id_trabajo: str, request: Request):
        trabajo = gestor.obtener(id_trabajo)
        if trabajo is None:
            raise ErrorNegocio(
                404,
                "Trabajo no encontrado",
                f"No existe el trabajo {id_trabajo}.",
                "TRABAJO_NO_ENCONTRADO",
                "validacion",
            )
        if trabajo.estado != "completado" or trabajo.salida is None or not trabajo.salida.is_file():
            raise ErrorNegocio(
                409,
                "Resultado no disponible",
                f"El trabajo está en estado {trabajo.estado}; el resultado solo existe al completarse.",
                "RESULTADO_NO_LISTO",
                "temporal",
                reintentable=True,
            )
        ruta = trabajo.salida
        tamano = ruta.stat().st_size
        rango = request.headers.get("range")
        if rango and rango.lower().startswith("bytes="):
            # Lectura por rangos (audios largos: el cliente descarga el WAV
            # por trozos sin traer gigabytes de una vez). Solo un rango simple.
            especificacion = rango[6:].split(",", 1)[0].strip()
            try:
                desde_texto, hasta_texto = especificacion.split("-", 1)
                inicio = int(desde_texto)
                fin = int(hasta_texto) if hasta_texto else tamano - 1
            except ValueError:
                inicio, fin = -1, -1
            if inicio < 0 or inicio >= tamano or fin < inicio:
                return Response(
                    status_code=416,
                    headers={"Content-Range": f"bytes */{tamano}", "Accept-Ranges": "bytes"},
                )
            fin = min(fin, tamano - 1)
            with ruta.open("rb") as archivo:
                archivo.seek(inicio)
                datos = archivo.read(fin - inicio + 1)
            return Response(
                content=datos,
                status_code=206,
                media_type=media_type,
                headers={
                    "Content-Range": f"bytes {inicio}-{fin}/{tamano}",
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(len(datos)),
                },
            )
        respuesta = FileResponse(ruta, media_type=media_type, filename=nombre_resultado)
        respuesta.headers["Accept-Ranges"] = "bytes"
        return respuesta

    @router.delete("/trabajos/{id_trabajo}", status_code=204)
    async def cancelar_trabajo(id_trabajo: str) -> Response:
        trabajo = gestor.obtener(id_trabajo)
        if trabajo is None:
            raise ErrorNegocio(
                404,
                "Trabajo no encontrado",
                f"No existe el trabajo {id_trabajo}.",
                "TRABAJO_NO_ENCONTRADO",
                "validacion",
            )
        # Si el trabajo ya terminó, DELETE lo borra de verdad (registro y
        # archivos): es lo que hace el cliente al consumir el resultado. Si
        # sigue vivo, lo cancela y los archivos se borran al detenerse.
        gestor.eliminar(id_trabajo)
        return Response(status_code=204)

    return router
