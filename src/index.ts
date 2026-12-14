// =============================================================================
// FlightManager - API REST (Express + Prisma + SQLite)
//
// INDICE DE ENDPOINTS (en este orden estan abajo):
//   GET    /api/health                       chequeo de que Express vive
//   POST   /api/registro                     crea una cuenta y abre sesion
//   POST   /api/login                        abre sesion
//   POST   /api/logout                  (S)  cierra sesion
//   GET    /api/aeropuertos                  catalogo de aeropuertos
//   GET    /api/vuelos                  (S)  lista de vuelos
//   POST   /api/vuelos                  (S)  guarda una lista de vuelos
//   PUT    /api/vuelos/:id              (S)  reemplaza un vuelo
//   DELETE /api/vuelos/:id              (S)  borra un vuelo
//   GET    /api/vuelos/:id/mapa         (S)  origen y destino con coordenadas
//   GET    /api/programacion            (S)  tipo de actividad de cada dia
//   POST   /api/programacion            (S)  guarda el tipo de cada dia
//   POST   /api/importar                (S)  guarda dias y vuelos del .xlsx, todo o nada
//   GET    /api/libro                   (S)  hojas del libro de vuelo
//   PUT    /api/libro/:vueloId          (S)  crea o reemplaza una hoja
//   POST   /api/libro/exportar          (S)  devuelve el libro en .xlsx
//   GET    /api/meteo?icao=SAEZ,SACO         METAR de cada aeropuerto (NOAA)
//
// (S) = requiere sesion: el celular manda "Authorization: Bearer <token>" y el back
// solo devuelve o toca datos de ESE piloto. Sin token valido responde 401.
//
// Archivos de apoyo (todos en src/):
//   auth.ts          hash de contraseñas, tokens y el chequeo de sesion
//   db.ts            el PrismaClient compartido
//   validaciones.ts  valida el body de POST/PUT antes de tocar la base
//   exportar.ts      arma el .xlsx del libro
//   meteo.ts         consulta los METAR a NOAA
//
// Fechas: viajan como AAAA-MM-DD y se guardan a medianoche UTC.
// Un vuelo se identifica por piloto + numero + fecha (el mismo numero vuelve otro dia).
// =============================================================================

// dotenv carga las variables definidas en .env (DATABASE_URL, PORT).
import "dotenv/config";

import cors from "cors";
import express from "express";

import { hashear, nuevoSalt, nuevoToken, pilotoDe, requerirSesion } from "./auth";
import { prisma } from "./db";
import { exportarLibro } from "./exportar";
import { getMeteo } from "./meteo";
import {
  aFecha,
  CAMPOS_TIEMPO,
  decimalATiempo,
  deFecha,
  validarDias,
  validarHoja,
  validarVuelos,
  yaAterrizo,
  type NuevoDia,
  type NuevoVuelo,
} from "./validaciones";

// -----------------------------------------------------------------------------
// 1. Configuracion inicial
// -----------------------------------------------------------------------------

const app = express();
const port = Number(process.env.PORT ?? 3000);

// CORS permite que la app movil (otra IP) llame a la API.
// express.json() convierte el body JSON en req.body.
app.use(cors());
app.use(express.json());

// Log de cada pedido: si la app no llega a la PC, esta linea nunca aparece.
app.use((req, _res, next) => {
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${req.url} desde ${req.ip}`);
  next();
});

// Rutas con sesion: sin token valido responden 401 y su codigo ni se ejecuta.
// (health, registro, login, aeropuertos y meteo quedan abiertos.)
app.use("/api/vuelos", requerirSesion); // incluye /api/vuelos/:id/mapa
app.use("/api/programacion", requerirSesion);
app.use("/api/libro", requerirSesion); // incluye /api/libro/exportar
app.use("/api/importar", requerirSesion);

// Convierte un NuevoVuelo (ya validado) en los datos que guarda Prisma.
// Lo usan POST y PUT de /api/vuelos. idPorIata: codigo IATA -> id del aeropuerto.
function datosDeVuelo(vuelo: NuevoVuelo, idPorIata: Map<string, number>, pilotoId: number) {
  return {
    pilotoId,
    number: vuelo.number,
    date: aFecha(vuelo.date),
    originId: idPorIata.get(vuelo.from)!,
    destinationId: idPorIata.get(vuelo.to)!,
    dep: vuelo.dep,
    arr: vuelo.arr,
    duration: vuelo.duration,
    aircraft: vuelo.aircraft ?? null,
    crew: vuelo.crew ?? null,
  };
}

// El id que viene en la URL, o null si no es un entero positivo.
function leerId(valor: string): number | null {
  const id = Number(valor);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Busca los aeropuertos por IATA y devuelve un mapa IATA -> id.
async function idsPorIata(codigos: string[]) {
  const aeropuertos = await prisma.aeropuerto.findMany({ where: { iata: { in: codigos } } });
  return new Map(aeropuertos.map((a) => [a.iata, a.id]));
}

// Devuelve los "numero fecha" que no se pueden guardar: los que este piloto ya tiene en la base
// y los repetidos dentro del mismo envio. Lo usan POST /api/vuelos y POST /api/importar.
async function buscarDuplicados(vuelos: NuevoVuelo[], pilotoId: number) {
  const etiqueta = (numero: string, fecha: string) => `${numero} ${fecha}`;
  const yaGuardados = await prisma.vuelo.findMany({
    where: { pilotoId, OR: vuelos.map((v) => ({ number: v.number, date: aFecha(v.date) })) },
    select: { number: true, date: true },
  });
  const enEnvio = vuelos.map((v) => etiqueta(v.number, v.date));
  const repetidos = enEnvio.filter((e, i) => enEnvio.indexOf(e) !== i);
  return [...new Set([...yaGuardados.map((v) => etiqueta(v.number, deFecha(v.date))), ...repetidos])];
}

// El upsert de un dia de programacion: lo crea o, si ya existe, le cambia el tipo.
// No se ejecuta hasta que un await o un $transaction lo use.
function guardarDia(dia: NuevoDia, pilotoId: number) {
  return prisma.programacion.upsert({
    where: { pilotoId_date: { pilotoId, date: aFecha(dia.date) } },
    update: { type: dia.type },
    create: { pilotoId, date: aFecha(dia.date), type: dia.type },
  });
}

// -----------------------------------------------------------------------------
// 2. Health y cuentas (registro, login, logout)
// -----------------------------------------------------------------------------

// GET /api/health
// Prueba minima: si responde, Express esta vivo aunque la base falle.
app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

// Lee email y contraseña del body (email en minuscula y sin espacios).
function leerCuenta(body: unknown) {
  const d = (body ?? {}) as Record<string, unknown>;
  return {
    email: typeof d.email === "string" ? d.email.trim().toLowerCase() : "",
    password: typeof d.password === "string" ? d.password : "",
  };
}

// POST /api/registro
app.post("/api/registro", async (req, res) => {
  const { email, password } = leerCuenta(req.body);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Email inválido" });
  if (password.length < 8) return res.status(400).json({ error: "La contraseña tiene que tener al menos 8 caracteres" });

  if (await prisma.piloto.findUnique({ where: { email } })) {
    return res.status(409).json({ error: "Ya existe una cuenta con ese email" });
  }

  const salt = nuevoSalt();
  const token = nuevoToken();
  await prisma.piloto.create({ data: { email, salt, passwordHash: await hashear(password, salt), token } });

  res.status(201).json({ token });
});

// POST /api/login
app.post("/api/login", async (req, res) => {
  const { email, password } = leerCuenta(req.body);

  const piloto = await prisma.piloto.findUnique({ where: { email } });
  if (!piloto || (await hashear(password, piloto.salt)) !== piloto.passwordHash) {
    return res.status(401).json({ error: "Email o contraseña incorrectos" });
  }

  // Cada login crea un token nuevo (pisa el anterior).
  const token = nuevoToken();
  await prisma.piloto.update({ where: { id: piloto.id }, data: { token } });

  res.json({ token });
});

// POST /api/logout (borra token)
app.post("/api/logout", requerirSesion, async (_req, res) => {
  await prisma.piloto.update({ where: { id: pilotoDe(res) }, data: { token: null } });

  res.status(204).end();
});

// -----------------------------------------------------------------------------
// 3. Aeropuertos  (tabla: aeropuertos, solo lectura)
// -----------------------------------------------------------------------------

// GET /api/aeropuertos
// Catalogo (IATA, OACI, nombre). La app lo usa para validar la carga manual.
app.get("/api/aeropuertos", async (_req, res) => {
  const aeropuertos = await prisma.aeropuerto.findMany({
    select: { iata: true, icao: true, name: true },
    orderBy: { iata: "asc" },
  });

  res.json(aeropuertos);
});

// -----------------------------------------------------------------------------
// 4. Vuelos  (tabla: vuelos + aeropuertos)
// -----------------------------------------------------------------------------

// GET /api/vuelos
app.get("/api/vuelos", async (_req, res) => {
  const vuelos = await prisma.vuelo.findMany({
    where: { pilotoId: pilotoDe(res) },
    include: { origin: true, destination: true },
    orderBy: [{ date: "asc" }, { dep: "asc" }],
  });

  res.json(
    vuelos.map((v) => ({
      id: v.id,
      number: v.number,
      date: deFecha(v.date),
      from: v.origin.iata,
      to: v.destination.iata,
      dep: v.dep,
      arr: v.arr,
      duration: v.duration,
      aircraft: v.aircraft,
      crew: v.crew,
    })),
  );
});

// POST /api/vuelos
// Guarda TODOS o NINGUNO. 201 ok | 400 fila invalida | 409 algun vuelo ya existe.
app.post("/api/vuelos", async (req, res) => {
  const validacion = await validarVuelos(req.body);
  if (!validacion.ok) {
    return res.status(400).json({ error: "Hay filas con datos inválidos", errores: validacion.errores });
  }
  const vuelos = validacion.vuelos;
  const pilotoId = pilotoDe(res);

  const duplicados = await buscarDuplicados(vuelos, pilotoId);
  if (duplicados.length > 0) {
    return res.status(409).json({ error: "Ya existen vuelos con esos números", duplicados });
  }

  // $transaction: si falla uno, no se guarda ninguno.
  const ids = await idsPorIata(vuelos.flatMap((v) => [v.from, v.to]));
  await prisma.$transaction(vuelos.map((v) => prisma.vuelo.create({ data: datosDeVuelo(v, ids, pilotoId) })));

  res.status(201).json({ insertados: vuelos.length });
});

// PUT /api/vuelos/:id
// Reemplaza el vuelo con el body (un solo vuelo).
app.put("/api/vuelos/:id", async (req, res) => {
  const id = leerId(req.params.id);
  if (id === null) return res.status(400).json({ error: "El vuelo no es válido" });

  const validacion = await validarVuelos([req.body]);
  if (!validacion.ok) {
    return res.status(400).json({ error: "Hay datos inválidos", errores: validacion.errores });
  }
  const vuelo = validacion.vuelos[0];
  const pilotoId = pilotoDe(res);

  // Solo busca entre los vuelos de este piloto: uno ajeno responde 404, como si no existiera.
  const actual = await prisma.vuelo.findFirst({
    where: { id, pilotoId },
    select: { id: true },
  });
  if (!actual) return res.status(404).json({ error: "No existe el vuelo" });

  try {
    const ids = await idsPorIata([vuelo.from, vuelo.to]);
    await prisma.vuelo.update({ where: { id: actual.id }, data: datosDeVuelo(vuelo, ids, pilotoId) });
    res.json({ ok: true });
  } catch (e) {
    // P2002: choca con la clave unica numero + fecha de otro vuelo.
    if ((e as { code?: string }).code === "P2002") {
      return res.status(409).json({ error: "Ya existe un vuelo con ese número y fecha" });
    }
    throw e;
  }
});

// DELETE /api/vuelos/:id
app.delete("/api/vuelos/:id", async (req, res) => {
  const id = leerId(req.params.id);
  if (id === null) return res.status(400).json({ error: "El vuelo no es válido" });

  // El filtro por piloto evita borrar un vuelo ajeno adivinando su id
  const borrados = await prisma.vuelo.deleteMany({ where: { id, pilotoId: pilotoDe(res) } });
  if (borrados.count === 0) return res.status(404).json({ error: "No existe el vuelo" });

  res.status(204).end();
});

// GET /api/vuelos/:id/mapa
// Coordenadas de origen y destino para dibujar el mapa.
app.get("/api/vuelos/:id/mapa", async (req, res) => {
  const id = leerId(req.params.id);
  if (id === null) return res.status(400).json({ error: "El vuelo no es válido" });

  const vuelo = await prisma.vuelo.findFirst({
    where: { id, pilotoId: pilotoDe(res) },
    include: { origin: true, destination: true },
  });
  if (!vuelo) return res.status(404).json({ error: "No existe el vuelo" });

  const punto = (a: typeof vuelo.origin) => ({ iata: a.iata, name: a.name, latitude: a.latitude, longitude: a.longitude });
  res.json({ number: vuelo.number, origin: punto(vuelo.origin), destination: punto(vuelo.destination) });
});

// -----------------------------------------------------------------------------
// 5. Programacion  (tabla: programacion)
//    Tipo de actividad de cada dia: vuelo | deadhead | reserva | franco | sin_asignar
// -----------------------------------------------------------------------------

// GET /api/programacion
// Lista los dias con su tipo.
app.get("/api/programacion", async (_req, res) => {
  const dias = await prisma.programacion.findMany({ where: { pilotoId: pilotoDe(res) }, orderBy: { date: "asc" } });

  res.json(dias.map((d) => ({ date: deFecha(d.date), type: d.type })));
});

// POST /api/programacion
app.post("/api/programacion", async (req, res) => {
  const validacion = validarDias(req.body);
  if (!validacion.ok) {
    return res.status(400).json({ error: "Hay filas con datos inválidos", errores: validacion.errores });
  }

  const pilotoId = pilotoDe(res);

  await prisma.$transaction(validacion.dias.map((d) => guardarDia(d, pilotoId)));

  res.status(201).json({ guardados: validacion.dias.length });
});

// -----------------------------------------------------------------------------
// Importacion del .xlsx  (tablas: programacion + vuelos)
// -----------------------------------------------------------------------------

// POST /api/importar   body: { dias: [{ date, type }], vuelos: [NuevoVuelo] }
// Guarda TODO o NADA. 201 ok | 400 fila invalida | 409 algun vuelo ya existe.
app.post("/api/importar", async (req, res) => {
  const { dias, vuelos } = (req.body ?? {}) as { dias?: unknown; vuelos?: unknown };

  // 1) Validar las dos listas antes de escribir nada.
  const validacionDias = validarDias(dias);
  const validacionVuelos = await validarVuelos(vuelos);
  if (!validacionDias.ok || !validacionVuelos.ok) {
    const errores = [
      ...(validacionDias.ok ? [] : validacionDias.errores.map((e) => ({ ...e, mensaje: `Días: ${e.mensaje}` }))),
      ...(validacionVuelos.ok ? [] : validacionVuelos.errores),
    ];
    return res.status(400).json({ error: "Hay filas con datos inválidos", errores });
  }

  const pilotoId = pilotoDe(res);
  const duplicados = await buscarDuplicados(validacionVuelos.vuelos, pilotoId);
  if (duplicados.length > 0) {
    return res.status(409).json({ error: "Ya existen vuelos con esos números", duplicados });
  }

  const ids = await idsPorIata(validacionVuelos.vuelos.flatMap((v) => [v.from, v.to]));
  await prisma.$transaction([
    ...validacionDias.dias.map((d) => guardarDia(d, pilotoId)),
    ...validacionVuelos.vuelos.map((v) => prisma.vuelo.create({ data: datosDeVuelo(v, ids, pilotoId) })),
  ]);

  res.status(201).json({ dias: validacionDias.dias.length, vuelos: validacionVuelos.vuelos.length });
});

// -----------------------------------------------------------------------------
// 6. Libro de vuelo  (tabla: plan_de_vuelo, ligada a vuelos por vueloId)
// -----------------------------------------------------------------------------

// GET /api/libro
app.get("/api/libro", async (_req, res) => {
  // La hoja no tiene piloto, fecha ni aeropuertos propios: salen de su vuelo.
  const hojas = await prisma.planDeVuelo.findMany({
    where: { vuelo: { pilotoId: pilotoDe(res) } },
    include: { vuelo: { include: { origin: true, destination: true } } },
    orderBy: { vuelo: { date: "asc" } },
  });

  res.json(
    hojas.map((h) => {
      const fecha = deFecha(h.vuelo.date);
      const salida: Record<string, string | number> = {
        vueloId: h.vueloId,
        fecha,
        horaSalida: h.horaSalida,
        desde: h.vuelo.origin.icao,
        hasta: h.vuelo.destination.icao,
        horaLlegada: h.horaLlegada,
        finalidadVuelo: h.finalidadVuelo,
        marca: h.marca,
        matricula: h.matricula,
        potencia: String(h.potencia),
        clase: h.clase,
        navegadorMecanico: h.navegadorMecanico === null ? "" : String(h.navegadorMecanico),
        aterrizajes: h.aterrizajes === null ? "" : String(h.aterrizajes),
        firma: h.firma ?? "",
      };
      // Tiempos: horas decimales en la base (1.5) -> "1:30" para el formulario.
      for (const campo of CAMPOS_TIEMPO) {
        salida[campo] = h[campo] === null ? "" : decimalATiempo(h[campo]);
      }
      return salida;
    }),
  );
});

// PUT /api/libro/:vueloId
// Crea la hoja del vuelo o la reemplaza si ya existia (upsert).
// La fecha, el origen y el destino del formulario se guardan en el vuelo.
app.put("/api/libro/:vueloId", async (req, res) => {
  const vueloId = leerId(req.params.vueloId);
  if (vueloId === null) return res.status(400).json({ error: "El vuelo no es válido" });

  const validacion = await validarHoja(req.body);
  if (!validacion.ok) return res.status(400).json({ error: "Hay datos inválidos", errores: validacion.errores });
  const hoja = validacion.hoja;

  // El vuelo tiene que ser de este piloto, existir y haber aterrizado.
  const pilotoId = pilotoDe(res);
  const vuelo = await prisma.vuelo.findFirst({
    where: { id: vueloId, pilotoId },
    select: { date: true, dep: true, arr: true },
  });
  if (!vuelo) return res.status(404).json({ error: "No existe el vuelo" });
  if (!yaAterrizo(deFecha(vuelo.date), vuelo.dep, vuelo.arr)) {
    return res.status(400).json({ error: "El vuelo todavía no se realizó" });
  }
  // La fecha nueva tampoco puede dejar el vuelo en el futuro
  if (!yaAterrizo(hoja.fecha, vuelo.dep, vuelo.arr)) {
    const mensaje = "Con esa fecha el vuelo todavía no se habría realizado";
    return res.status(400).json({ error: mensaje, errores: { fecha: mensaje } });
  }

  // validarHoja ya comprobó que los dos codigos existen
  const aeropuertos = await prisma.aeropuerto.findMany({ where: { icao: { in: [hoja.desde, hoja.hasta] } } });
  const idPorIcao = new Map(aeropuertos.map((a) => [a.icao, a.id]));
  const cambiosDelVuelo = {
    date: aFecha(hoja.fecha),
    originId: idPorIcao.get(hoja.desde)!,
    destinationId: idPorIcao.get(hoja.hasta)!,
  };

  const datos = {
    horaSalida: hoja.horaSalida,
    horaLlegada: hoja.horaLlegada,
    finalidadVuelo: hoja.finalidadVuelo,
    marca: hoja.marca,
    matricula: hoja.matricula,
    potencia: hoja.potencia,
    clase: hoja.clase,
    navegadorMecanico: hoja.navegadorMecanico,
    aterrizajes: hoja.aterrizajes,
    firma: hoja.firma,
    // Los tiempos que no vienen se limpian: lo borrado en el formulario se borra de la base.
    ...Object.fromEntries(CAMPOS_TIEMPO.map((campo) => [campo, hoja.tiempos[campo] ?? null])),
  };

  // El vuelo y la hoja se guardan juntos: si algo falla no cambia ninguno.
  try {
    await prisma.$transaction([
      prisma.vuelo.update({ where: { id: vueloId }, data: cambiosDelVuelo }),
      prisma.planDeVuelo.upsert({ where: { vueloId }, create: { vueloId, ...datos }, update: datos }),
    ]);
  } catch (e) {
    // P2002: ya hay otro vuelo del piloto con ese numero en la fecha nueva
    if ((e as { code?: string }).code === "P2002") {
      const mensaje = "Ya existe un vuelo con ese número y fecha";
      return res.status(409).json({ error: mensaje, errores: { fecha: mensaje } });
    }
    throw e;
  }

  res.json({ ok: true });
});

// POST /api/libro/exportar
app.post("/api/libro/exportar", async (req, res) => {
  const pedidos = req.body;
  const valido = Array.isArray(pedidos) && pedidos.length > 0 && pedidos.every((id) => Number.isInteger(id));
  if (!valido) return res.status(400).json({ error: "Se espera una lista de ids de vuelos" });

  const resultado = await exportarLibro(pedidos as number[], pilotoDe(res));
  if (!resultado.ok) return res.status(400).json({ error: resultado.error });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="libro_de_vuelo.xlsx"');
  res.send(resultado.archivo);
});

// -----------------------------------------------------------------------------
// 7. Meteorologia  (no usa la base: consulta a NOAA)
// -----------------------------------------------------------------------------

// GET /api/meteo?icao=SAEZ,SACO
app.get("/api/meteo", async (req, res) => {
  const icaos = String(req.query.icao ?? "")
    .split(",")
    .map((codigo) => codigo.trim().toUpperCase())
    .filter(Boolean);

  if (icaos.length === 0 || icaos.length > 10 || !icaos.every((c) => /^[A-Z]{4}$/.test(c))) {
    return res.status(400).json({ error: "Pasá hasta 10 códigos OACI de 4 letras separados por coma (icao=SAEZ,SACO)" });
  }

  try {
    res.json(await getMeteo([...new Set(icaos)]));
  } catch {
    res.status(502).json({ error: "No se pudo consultar la meteorología" });
  }
});

// -----------------------------------------------------------------------------
// 8. Errores inesperados y arranque
// -----------------------------------------------------------------------------

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(error);
  res.status(500).json({ error: "Error inesperado en el servidor" });
});

app.listen(port, () => {
  console.log(`API escuchando en http://localhost:${port}`);
});
