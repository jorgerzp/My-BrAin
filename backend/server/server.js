import './load-env.js'
import http from 'node:http'
import { writeFileSync, unlinkSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'
import bcrypt from 'bcrypt'
import multer from 'multer'
import session from 'express-session'
import pgSession from 'connect-pg-simple'
import { inicializarBaseDeDatos, initDatabase, pool, withTransaction, poolPg } from './postgres-db.js'
import { sendWelcomeEmail } from './services/email-service.js'
import { groqGenerateText, parseJsonFromModel, groqChatCompletion, safeParseJsonFromModel } from './ai/groq.js'
import { parseTicketFechaOrToday } from './ticketFecha.js'
import {
  ocrTicketImage,
  structureReceiptFromOcr,
  assertCategoriaGastoEleccion,
  assertCategoriaIngresoEleccion,
  CATEGORIAS_GASTO,
} from './ticketScanService.js'
import {
  generateTicketId,
  initTicketFolder,
  writeTicketOcrText,
  writeTicketStructured,
  writeTicketError,
  writeTicketConfirmadoEnBd,
  ticketRelativePathFromServer,
  listSavedTicketsForUser,
  ticketSessionDir,
  getTicketDetailForUser,
  deleteTicketForUser,
} from './ticketStorage.js'
import {
  createLinkSession,
  getInstitutionDetails,
  createRequisition,
  getRequisitionDetails,
  getAccountTransactions,
} from './tink-service.js'

await inicializarBaseDeDatos()

/** Claves Groq suelen empezar por `gsk_` */
const GROQ_KEY = (() => {
  const k = process.env.GROQ_API_KEY?.trim()
  return k && k.startsWith('gsk_') ? k : ''
})()

const app = express()
const PREFERRED_PORT = Number(process.env.PORT) || 3001
const __serverDir = dirname(fileURLToPath(import.meta.url))
const DEV_API_PORT_FILE = join(__serverDir, '.dev-api-port')

const ticketUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|png|webp)$/i.test(file.mimetype)) cb(null, true)
    else cb(new Error('Formato no permitido. Usa JPG, PNG o WebP.'))
  },
})

function parseTicketFechaBody(s) {
  return parseTicketFechaOrToday(s)
}

// Middleware
app.use(cors())
app.use(express.json())

// Endpoint público keep-alive / health check (para UptimeRobot y prevención de sleep)
app.get(['/api/ping', '/health', '/api/health', '/ping'], (_req, res) => {
  res.status(200).json({ status: 'OK' })
})

// Endpoint para inicializar / verificar estructura de base de datos en Neon
app.all(['/api/admin/init-db', '/api/db/init'], async (_req, res) => {
  try {
    await inicializarBaseDeDatos()
    res.status(200).json({
      ok: true,
      message: 'Base de datos Neon inicializada y verificada con éxito (tablas creadas o validadas).',
    })
  } catch (err) {
    console.error('Error al inicializar la base de datos:', err)
    res.status(500).json({ ok: false, error: err.message })
  }
})

const PgSessionStore = pgSession(session)
app.use(
  session({
    store: new PgSessionStore({
      pool: poolPg,
      createTableIfMissing: true,
    }),
    secret: process.env.SESSION_SECRET || 'una_clave_secreta_muy_larga_y_segura_para_el_servidor_de_mybrain_2026',
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 días
      secure: false, // false para desarrollo local sin HTTPS
      httpOnly: true,
    },
  })
)

// ============================================
// RUTAS DE AUTENTICACIÓN
// ============================================

async function loadUserSessionProfile(userId) {
  const [rows] = await pool.execute(
    `SELECT u.id, u.username, u.nombre, u.email, u.avatar, u.cuenta_id, c.nombre AS cuenta_nombre
     FROM usuarios u
     LEFT JOIN cuentas c ON c.id = u.cuenta_id
     WHERE u.id = ?`,
    [userId]
  )
  const u = rows[0]
  if (!u) return null

  let cuentaId = u.cuenta_id
  let cuentaNombre = u.cuenta_nombre
  if (!cuentaId) {
    const [cRes] = await pool.execute('INSERT INTO cuentas (nombre) VALUES (?)', [
      `Cuenta de ${u.nombre || u.username}`,
    ])
    cuentaId = cRes.insertId
    cuentaNombre = `Cuenta de ${u.nombre || u.username}`
    await pool.execute('UPDATE usuarios SET cuenta_id = ? WHERE id = ?', [cuentaId, u.id])
  }

  const [miembros] = await pool.execute(
    `SELECT id, username, nombre FROM usuarios WHERE cuenta_id = ? ORDER BY id ASC`,
    [cuentaId]
  )

  return {
    id: u.id,
    username: u.username,
    nombre: u.nombre,
    email: u.email,
    avatar: u.avatar,
    cuenta_id: cuentaId,
    cuenta_nombre: cuentaNombre || 'Cuenta común',
    miembros: miembros || [],
  }
}

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body

  if (!username || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña son obligatorios' })
  }

  try {
    const [rows] = await pool.execute(
      'SELECT id, password FROM usuarios WHERE LOWER(username) = LOWER(?)',
      [username.trim()]
    )

    if (rows.length === 0) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' })
    }

    const user = rows[0]
    const passwordMatch = await bcrypt.compare(password, user.password)

    if (!passwordMatch) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' })
    }

    const userData = await loadUserSessionProfile(user.id)
    req.session.user = userData
    res.json({ user: userData })
  } catch (err) {
    console.error('Error en login:', err)
    res.status(500).json({ error: 'Error del servidor' })
  }
})

// POST /api/auth/register
app.post('/api/auth/register', async (req, res) => {
  const { username, nombre, email, password } = req.body

  if (!username || !nombre || !email || !password) {
    return res.status(400).json({ error: 'Todos los campos son obligatorios' })
  }

  try {
    // Comprobar si ya existe el usuario o email
    const [existing] = await pool.execute(
      'SELECT id FROM usuarios WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
      [username.trim(), email.trim()]
    )

    if (existing.length > 0) {
      return res.status(409).json({ error: 'Ya existe una cuenta con ese usuario o email' })
    }

    // Hash de la contraseña
    const hashedPassword = await bcrypt.hash(password, 10)

    const [cuentaRes] = await pool.execute('INSERT INTO cuentas (nombre) VALUES (?)', [
      `Cuenta de ${nombre.trim()}`,
    ])

    const [result] = await pool.execute(
      'INSERT INTO usuarios (username, nombre, email, password, cuenta_id) VALUES (?, ?, ?, ?, ?)',
      [username.trim(), nombre.trim(), email.trim(), hashedPassword, cuentaRes.insertId]
    )

    const user = await loadUserSessionProfile(result.insertId)

    req.session.user = user

    // Enviar correo electrónico de bienvenida de forma asíncrona sin bloquear la respuesta HTTP
    sendWelcomeEmail(email, nombre).catch(err => {
      console.error('[Register] Error asíncrono al enviar correo de bienvenida:', err)
    })

    res.status(201).json({ user })
  } catch (err) {
    console.error('Error en register:', err)
    res.status(500).json({ error: 'Error del servidor' })
  }
})

// GET /api/auth/me (verificar sesión)
app.get('/api/auth/me', async (req, res) => {
  if (req.session && req.session.user?.id) {
    try {
      const fresh = await loadUserSessionProfile(req.session.user.id)
      if (fresh) {
        req.session.user = fresh
        return res.json({ ok: true, user: fresh })
      }
    } catch (err) {
      console.error('Error en /api/auth/me:', err)
    }
  }
  res.status(401).json({ error: 'No autorizado / sin sesión' })
})

// POST /api/auth/logout (cerrar sesión)
app.post('/api/auth/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('[Session] Error al destruir sesión:', err)
      return res.status(500).json({ error: 'No se pudo cerrar la sesión' })
    }
    res.clearCookie('connect.sid')
    res.json({ ok: true })
  })
})

// DELETE /api/borrar-cuenta (eliminar cuenta definitivamente)
app.delete('/api/borrar-cuenta', async (req, res) => {
  const { email } = req.body

  if (!email) {
    return res.status(400).json({ error: 'El email del usuario es obligatorio' })
  }

  const normalizedEmail = email.trim().toLowerCase()
  if (normalizedEmail === 'demo@mybrain.com' || normalizedEmail === 'admin@mybrain.com') {
    return res.status(403).json({ error: 'Las cuentas del sistema no se pueden eliminar' })
  }

  try {
    const [result] = await pool.execute(
      'DELETE FROM usuarios WHERE email = ?',
      [email]
    )

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Usuario no encontrado' })
    }

    console.log(`[Auth] Cuenta eliminada con éxito para el email: ${email}`)

    // Destruir la sesión activa del usuario
    if (req.session) {
      req.session.destroy((err) => {
        if (err) {
          console.error('[Session] Error al destruir sesión tras borrado de cuenta:', err)
        }
      })
    }
    res.clearCookie('connect.sid')

    res.json({ message: 'Cuenta eliminada correctamente' })
  } catch (err) {
    console.error('Error al borrar cuenta:', err)
    res.status(500).json({ error: 'Error del servidor al intentar borrar la cuenta' })
  }
})

function parseUserId(req) {
  const q = req.query.userId ?? req.body?.userId
  const id = parseInt(String(q), 10)
  return Number.isFinite(id) && id > 0 ? id : null
}

/**
 * Resuelve el usuario actor (quien hace la petición) y su cuenta común (`cuenta_id`).
 * Prioriza el usuario autenticado en sesión (`req.session.user.id`) y usa `userId` como respaldo.
 */
async function resolveContext(req) {
  const sessionUid = Number(req.session?.user?.id)
  const reqUid = parseUserId(req)
  const actorId = Number.isFinite(sessionUid) && sessionUid > 0 ? sessionUid : reqUid
  if (!actorId) return null

  const profile = await loadUserSessionProfile(actorId)
  if (!profile) return null

  return {
    actorId: profile.id,
    actorNombre: profile.nombre || profile.username,
    actorUsername: profile.username,
    cuentaId: profile.cuenta_id,
    cuentaNombre: profile.cuenta_nombre,
    ticketScope: `cuenta_${profile.cuenta_id}`,
    profile,
  }
}

async function registrarCambio({ cuentaId, actorId, actorNombre, accion, entidad, entidadId = null, detalle }) {
  if (!cuentaId || !detalle) return
  try {
    await pool.execute(
      `INSERT INTO historial_cambios (cuenta_id, usuario_id, usuario_nombre, accion, entidad, entidad_id, detalle)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        cuentaId,
        actorId ?? null,
        String(actorNombre || 'Sistema').slice(0, 255),
        String(accion || 'editar').slice(0, 50),
        String(entidad || 'general').slice(0, 80),
        entidadId ?? null,
        String(detalle).slice(0, 500),
      ]
    )
  } catch (err) {
    console.error('[Historial] No se pudo registrar cambio:', err?.message || err)
  }
}

// GET /api/actividad — historial de cambios recientes en la cuenta común
app.get('/api/actividad', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const rawLimit = parseInt(String(req.query.limit ?? '30'), 10)
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 30
  const entidad = typeof req.query.entidad === 'string' && req.query.entidad.trim() ? req.query.entidad.trim() : null

  try {
    const params = [ctx.cuentaId]
    let where = 'WHERE cuenta_id = ?'
    if (entidad) {
      where += ' AND entidad = ?'
      params.push(entidad)
    }
    params.push(limit)
    const [rows] = await pool.execute(
      `SELECT id, usuario_id, usuario_nombre, accion, entidad, entidad_id, detalle, created_at
       FROM historial_cambios
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      params
    )
    res.json({
      actividad: rows,
      cuenta: { id: ctx.cuentaId, nombre: ctx.cuentaNombre, miembros: ctx.profile.miembros },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al cargar actividad' })
  }
})

// ============================================
// FINANZAS
// ============================================

app.get('/api/finanzas/movimientos', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const year = parseInt(req.query.year, 10) || new Date().getFullYear()
  const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1

  try {
    const [rows] = await pool.execute(
      `SELECT m.id, m.tipo, m.monto, m.categoria, m.descripcion, m.fecha, m.hucha_id, m.created_at,
              m.usuario_id, uc.nombre AS creado_por_nombre, uc.username AS creado_por_username,
              m.actualizado_por_id, ua.nombre AS actualizado_por_nombre
       FROM movimientos_financieros m
       LEFT JOIN usuarios uc ON uc.id = m.usuario_id
       LEFT JOIN usuarios ua ON ua.id = m.actualizado_por_id
       WHERE m.cuenta_id = ? AND strftime('%Y', m.fecha) = ? AND CAST(strftime('%m', m.fecha) AS INTEGER) = ?
       ORDER BY m.fecha DESC, m.id DESC`,
      [ctx.cuentaId, String(year), month]
    )
    res.json({ movimientos: rows })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al cargar movimientos' })
  }
})

// GET /api/finanzas/gastos-por-categoria — gastos del mes agrupados (manual + tickets)
app.get('/api/finanzas/gastos-por-categoria', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const year = parseInt(req.query.year, 10) || new Date().getFullYear()
  const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1

  try {
    const [rows] = await pool.execute(
      `SELECT m.id, m.monto, m.categoria, m.descripcion, m.fecha, uc.nombre AS creado_por_nombre
       FROM movimientos_financieros m
       LEFT JOIN usuarios uc ON uc.id = m.usuario_id
       WHERE m.cuenta_id = ? AND m.tipo = 'gasto'
         AND strftime('%Y', m.fecha) = ? AND CAST(strftime('%m', m.fecha) AS INTEGER) = ?
       ORDER BY COALESCE(m.categoria, '') ASC, m.fecha DESC, m.id DESC`,
      [ctx.cuentaId, String(year), month]
    )
    const byCat = new Map()
    for (const r of rows) {
      const cat = (r.categoria && String(r.categoria).trim()) || 'Sin categoría'
      if (!byCat.has(cat)) {
        byCat.set(cat, { categoria: cat, total: 0, lineas: [] })
      }
      const g = byCat.get(cat)
      const m = Number(r.monto) || 0
      g.total += m
      g.lineas.push({
        id: r.id,
        monto: m,
        descripcion: r.descripcion,
        fecha: r.fecha,
        creado_por_nombre: r.creado_por_nombre || null,
      })
    }
    const grupos = Array.from(byCat.values()).sort((a, b) => b.total - a.total)
    const totalMes = grupos.reduce((s, g) => s + g.total, 0)
    res.json({ year, month, totalMes, grupos })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al cargar gastos por categoría' })
  }
})

app.get('/api/finanzas/resumen', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const year = parseInt(req.query.year, 10) || new Date().getFullYear()
  const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1

  try {
    const [ing] = await pool.execute(
      `SELECT COALESCE(SUM(monto), 0) AS total FROM movimientos_financieros
       WHERE cuenta_id = ? AND tipo = 'ingreso' AND strftime('%Y', fecha) = ? AND CAST(strftime('%m', fecha) AS INTEGER) = ?`,
      [ctx.cuentaId, String(year), month]
    )
    const [gas] = await pool.execute(
      `SELECT COALESCE(SUM(monto), 0) AS total FROM movimientos_financieros
       WHERE cuenta_id = ? AND tipo = 'gasto' AND strftime('%Y', fecha) = ? AND CAST(strftime('%m', fecha) AS INTEGER) = ?`,
      [ctx.cuentaId, String(year), month]
    )
    const [ahorroRows] = await pool.execute(
      `SELECT COALESCE(SUM(monto), 0) AS total FROM movimientos_financieros
       WHERE cuenta_id = ? AND tipo = 'aportacion_hucha' AND strftime('%Y', fecha) = ? AND CAST(strftime('%m', fecha) AS INTEGER) = ?`,
      [ctx.cuentaId, String(year), month]
    )
    const ingresos = Number(ing[0]?.total ?? 0)
    const gastos = Number(gas[0]?.total ?? 0)
    const ahorro_aportado = Number(ahorroRows[0]?.total ?? 0)
    const balance = ingresos - gastos - ahorro_aportado
    res.json({ ingresos, gastos, ahorro_aportado, balance })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al calcular resumen' })
  }
})

app.post('/api/finanzas/movimientos', async (req, res) => {
  const ctx = await resolveContext(req)
  const { tipo, monto, categoria, descripcion, fecha, hucha_id } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!['ingreso', 'gasto', 'aportacion_hucha'].includes(tipo)) {
    return res.status(400).json({ error: 'tipo debe ser ingreso, gasto o aportacion_hucha' })
  }
  const hid = hucha_id != null ? parseInt(String(hucha_id), 10) : null
  if (tipo === 'aportacion_hucha') {
    if (!Number.isFinite(hid) || hid <= 0) {
      return res.status(400).json({ error: 'aportacion_hucha requiere hucha_id válido' })
    }
  }
  const cantidad = Number(monto)
  if (!Number.isFinite(cantidad) || cantidad <= 0) {
    return res.status(400).json({ error: 'monto inválido' })
  }
  if (!fecha) return res.status(400).json({ error: 'fecha requerida' })

  let categoriaInsert = categoria?.slice(0, 80) || null
  if (tipo === 'gasto') {
    const cat = assertCategoriaGastoEleccion(categoria)
    if (!cat) {
      return res.status(400).json({
        error: `Para gastos elige una categoría: ${CATEGORIAS_GASTO.join(', ')}.`,
      })
    }
    categoriaInsert = cat
  } else if (tipo === 'ingreso') {
    const cat = assertCategoriaIngresoEleccion(categoria)
    if (!cat) {
      return res.status(400).json({
        error: 'Para ingresos elige categoría: Nómina u Otros.',
      })
    }
    categoriaInsert = cat
  } else if (tipo === 'aportacion_hucha') {
    categoriaInsert = null
  }

  try {
    let huchaNombre = null
    if (tipo === 'aportacion_hucha') {
      const [huchaRows] = await pool.execute(`SELECT id, nombre FROM huchas_ahorro WHERE id = ? AND cuenta_id = ?`, [
        hid,
        ctx.cuentaId,
      ])
      if (!huchaRows?.length) return res.status(400).json({ error: 'Hucha no encontrada' })
      huchaNombre = huchaRows[0].nombre
    }

    const [result] = await pool.execute(
      `INSERT INTO movimientos_financieros (cuenta_id, usuario_id, actualizado_por_id, tipo, monto, categoria, descripcion, fecha, hucha_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ctx.cuentaId,
        ctx.actorId,
        ctx.actorId,
        tipo,
        cantidad,
        categoriaInsert,
        descripcion?.slice(0, 500) || null,
        fecha,
        tipo === 'aportacion_hucha' ? hid : null,
      ]
    )

    if (tipo === 'aportacion_hucha') {
      await pool.execute(
        `UPDATE huchas_ahorro SET saldo = saldo + ?, actualizado_por_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND cuenta_id = ?`,
        [cantidad, ctx.actorId, hid, ctx.cuentaId]
      )
    }

    const tipoLabel = tipo === 'ingreso' ? 'ingreso' : tipo === 'aportacion_hucha' ? 'ahorro en hucha' : 'gasto'
    const extra = tipo === 'aportacion_hucha' ? huchaNombre : categoriaInsert
    const descTxt = descripcion?.trim() ? ` — ${descripcion.trim().slice(0, 80)}` : ''
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'movimiento',
      entidadId: result.insertId,
      detalle: `Añadió ${tipoLabel} de ${cantidad.toFixed(2)} € (${extra || 'Sin categoría'})${descTxt}`,
    })

    res.status(201).json({
      movimiento: {
        id: result.insertId,
        cuenta_id: ctx.cuentaId,
        usuario_id: ctx.actorId,
        creado_por_nombre: ctx.actorNombre,
        tipo,
        monto: cantidad,
        categoria: categoriaInsert,
        descripcion,
        fecha,
        hucha_id: tipo === 'aportacion_hucha' ? hid : null,
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo guardar el movimiento' })
  }
})

app.delete('/api/finanzas/movimientos/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })

  try {
    const [prevRows] = await pool.execute(
      `SELECT tipo, monto, categoria, descripcion, hucha_id FROM movimientos_financieros WHERE id = ? AND cuenta_id = ?`,
      [id, ctx.cuentaId]
    )
    const prev = prevRows[0]
    if (!prev) return res.status(404).json({ error: 'No encontrado' })

    const [r] = await pool.execute(
      'DELETE FROM movimientos_financieros WHERE id = ? AND cuenta_id = ?',
      [id, ctx.cuentaId]
    )
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })

    if (prev.tipo === 'aportacion_hucha' && prev.hucha_id) {
      await pool.execute(
        `UPDATE huchas_ahorro SET saldo = saldo - ?, actualizado_por_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND cuenta_id = ?`,
        [Number(prev.monto), ctx.actorId, prev.hucha_id, ctx.cuentaId]
      )
    }

    const descTxt = prev.descripcion ? ` (${prev.descripcion.slice(0, 60)})` : ''
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'movimiento',
      entidadId: id,
      detalle: `Eliminó ${prev.tipo} de ${Number(prev.monto).toFixed(2)} €${descTxt}`,
    })

    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al eliminar' })
  }
})

// --- Huchas de ahorro ---
app.get('/api/finanzas/huchas', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  try {
    const [rows] = await pool.execute(
      `SELECT h.id, h.nombre, h.objetivo, h.saldo, h.orden, h.created_at, h.updated_at,
              h.usuario_id, uc.nombre AS creado_por_nombre,
              h.actualizado_por_id, ua.nombre AS actualizado_por_nombre
       FROM huchas_ahorro h
       LEFT JOIN usuarios uc ON uc.id = h.usuario_id
       LEFT JOIN usuarios ua ON ua.id = h.actualizado_por_id
       WHERE h.cuenta_id = ? ORDER BY h.orden ASC, h.id ASC`,
      [ctx.cuentaId]
    )
    res.json({ huchas: rows })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al cargar huchas' })
  }
})

app.post('/api/finanzas/huchas', async (req, res) => {
  const ctx = await resolveContext(req)
  const { nombre, objetivo, orden } = req.body || {}
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!nombre?.trim()) return res.status(400).json({ error: 'nombre requerido' })
  try {
    const obj = objetivo != null && objetivo !== '' ? Number(objetivo) : null
    const ord = orden != null ? parseInt(String(orden), 10) : 0
    const nom = nombre.trim().slice(0, 120)
    const [result] = await pool.execute(
      `INSERT INTO huchas_ahorro (cuenta_id, usuario_id, actualizado_por_id, nombre, objetivo, orden) VALUES (?, ?, ?, ?, ?, ?)`,
      [ctx.cuentaId, ctx.actorId, ctx.actorId, nom, Number.isFinite(obj) ? obj : null, Number.isFinite(ord) ? ord : 0]
    )
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'hucha',
      entidadId: result.insertId,
      detalle: `Creó la hucha "${nom}"${Number.isFinite(obj) ? ` (meta ${obj.toFixed(2)} €)` : ''}`,
    })
    res.status(201).json({ id: result.insertId })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo crear la hucha' })
  }
})

app.patch('/api/finanzas/huchas/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  const id = parseInt(req.params.id, 10)
  const { nombre, objetivo, orden } = req.body || {}
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })
  try {
    const fields = []
    const vals = []
    if (nombre != null) {
      fields.push('nombre = ?')
      vals.push(String(nombre).trim().slice(0, 120))
    }
    if (objetivo !== undefined) {
      fields.push('objetivo = ?')
      vals.push(objetivo === null || objetivo === '' ? null : Number(objetivo))
    }
    if (orden !== undefined) {
      fields.push('orden = ?')
      vals.push(parseInt(String(orden), 10) || 0)
    }
    if (fields.length === 0) return res.status(400).json({ error: 'Nada que actualizar' })
    fields.push('actualizado_por_id = ?', 'updated_at = CURRENT_TIMESTAMP')
    vals.push(ctx.actorId, id, ctx.cuentaId)
    const [r] = await pool.execute(
      `UPDATE huchas_ahorro SET ${fields.join(', ')} WHERE id = ? AND cuenta_id = ?`,
      vals
    )
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'editar',
      entidad: 'hucha',
      entidadId: id,
      detalle: `Actualizó la hucha #${id}${nombre ? ` ("${String(nombre).trim().slice(0, 80)}")` : ''}`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al actualizar' })
  }
})

app.delete('/api/finanzas/huchas/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  const id = parseInt(req.params.id, 10)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })
  try {
    const [prev] = await pool.execute(`SELECT nombre FROM huchas_ahorro WHERE id = ? AND cuenta_id = ?`, [
      id,
      ctx.cuentaId,
    ])
    const [r] = await pool.execute(`DELETE FROM huchas_ahorro WHERE id = ? AND cuenta_id = ?`, [id, ctx.cuentaId])
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'hucha',
      entidadId: id,
      detalle: `Eliminó la hucha "${prev[0]?.nombre || id}"`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al eliminar' })
  }
})

// ============================================
// OPEN BANKING - TINK
// ============================================

// GET /api/banks (Deprecado - Tink Link maneja la lista internamente)
app.get('/api/banks', async (req, res) => {
  res.json({ institutions: [] })
})

// POST /api/tink/session
app.post('/api/tink/session', async (req, res) => {
  try {
    const url = await createLinkSession()
    console.log(`[Tink] URL de sesión generada con éxito: ${url}`)
    res.json({ url })
  } catch (err) {
    console.error('Error al generar la sesión de Tink Link:', err)
    res.status(500).json({ error: err.message || 'Error al generar la sesión de conexión con Tink' })
  }
})

// POST /api/banks/connect
app.post('/api/banks/connect', async (req, res) => {
  const ctx = await resolveContext(req)
  const { institutionId, redirectUrl } = req.body || {}

  if (!ctx) {
    return res.status(400).json({ error: 'userId o sesión requerida' })
  }
  if (!institutionId) {
    return res.status(400).json({ error: 'institutionId es requerido' })
  }

  const finalRedirectUrl = redirectUrl || 'http://localhost:5275/finanzas'

  try {
    // Generar referencia única
    const reference = `ref-${ctx.actorId}-${Date.now()}`

    // Crear requisición en GoCardless
    const { requisitionId, link } = await createRequisition({
      institutionId,
      redirectUrl: finalRedirectUrl,
      reference,
    })

    // Guardar en la DB
    await pool.execute(
      `INSERT INTO conexiones_bancarias (cuenta_id, usuario_id, requisition_id, reference, institution_id, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
      [ctx.cuentaId, ctx.actorId, requisitionId, reference, institutionId]
    )

    res.json({ link, requisitionId })
  } catch (err) {
    console.error('Error al iniciar la conexión con el banco:', err)
    res.status(500).json({ error: err.message || 'Error al iniciar la conexión con el banco' })
  }
})

// GET /api/banks/callback
app.get('/api/banks/callback', async (req, res) => {
  const ref = req.query.ref
  if (!ref) {
    return res.status(400).json({ error: 'El parámetro "ref" (referencia) es requerido' })
  }

  try {
    // 1. Buscar conexión por referencia
    const [connections] = await pool.execute(
      `SELECT cb.usuario_id, cb.cuenta_id, cb.requisition_id, cb.institution_id, u.nombre AS usuario_nombre
       FROM conexiones_bancarias cb
       LEFT JOIN usuarios u ON u.id = cb.usuario_id
       WHERE cb.reference = ?`,
      [ref]
    )

    if (connections.length === 0) {
      return res.status(404).json({ error: 'No se encontró la conexión para esta referencia' })
    }

    const { usuario_id: userId, cuenta_id: cuentaIdRaw, requisition_id: requisitionId, institution_id: institutionId, usuario_nombre: usuarioNombre } = connections[0]
    let cuentaId = cuentaIdRaw
    if (!cuentaId && userId) {
      const prof = await loadUserSessionProfile(userId)
      cuentaId = prof?.cuenta_id ?? null
    }

    // 2. Obtener cuentas de GoCardless
    const requisition = await getRequisitionDetails(requisitionId)
    const accounts = requisition.accounts || []

    if (accounts.length === 0) {
      return res.status(400).json({ error: 'El banco no ha retornado ninguna cuenta bancaria autorizada.' })
    }

    // 3. Obtener nombre del banco
    let bancoNombre = 'Banco'
    try {
      const instDetails = await getInstitutionDetails(institutionId)
      bancoNombre = instDetails.name || 'Banco'
    } catch (e) {
      console.warn('[GoCardless] No se pudo obtener nombre de institución:', e.message)
    }

    // 4. Guardar cuentas en la DB
    for (const accountId of accounts) {
      await pool.execute(
        `INSERT OR IGNORE INTO cuentas_bancarias (cuenta_id, usuario_id, requisition_id, account_id, banco_nombre)
         VALUES (?, ?, ?, ?, ?)`,
        [cuentaId, userId, requisitionId, accountId, bancoNombre]
      )
    }

    // 5. Marcar como conectado
    await pool.execute(
      "UPDATE conexiones_bancarias SET status = 'connected' WHERE requisition_id = ?",
      [requisitionId]
    )

    await registrarCambio({
      cuentaId,
      actorId: userId,
      actorNombre: usuarioNombre || 'Usuario',
      accion: 'conectar',
      entidad: 'banco',
      detalle: `Conectó el banco "${bancoNombre}" (${accounts.length} cuenta${accounts.length === 1 ? '' : 's'})`,
    })

    res.json({
      ok: true,
      message: 'Banco conectado con éxito',
      accountsCount: accounts.length,
      bancoNombre,
    })
  } catch (err) {
    console.error('Error al procesar callback bancario:', err)
    res.status(500).json({ error: err.message || 'Error al conectar el banco' })
  }
})

// Clasificador inteligente de gastos por palabras clave
function guessGastoCategory(desc) {
  const d = String(desc || '').toLowerCase()
  if (
    d.includes('mercadona') ||
    d.includes('carrefour') ||
    d.includes('lidl') ||
    d.includes('dia') ||
    d.includes('consum') ||
    d.includes('alcampo') ||
    d.includes('supermercado') ||
    d.includes('ahorramas') ||
    d.includes('sainsburys') ||
    d.includes('tesco') ||
    d.includes('comida') ||
    d.includes('fruteria') ||
    d.includes('carniceria')
  ) {
    return 'Alimentación'
  }
  if (
    d.includes('gasolina') ||
    d.includes('repsol') ||
    d.includes('cepsa') ||
    d.includes('bp') ||
    d.includes('metro') ||
    d.includes('bus') ||
    d.includes('renfe') ||
    d.includes('uber') ||
    d.includes('cabify') ||
    d.includes('taxi') ||
    d.includes('peaje') ||
    d.includes('parking') ||
    d.includes('taller') ||
    d.includes('combustible')
  ) {
    return 'Transporte'
  }
  if (
    d.includes('alquiler') ||
    d.includes('hipoteca') ||
    d.includes('iberdrola') ||
    d.includes('endesa') ||
    d.includes('naturgy') ||
    d.includes('agua') ||
    d.includes('luz') ||
    d.includes('gas') ||
    d.includes('comunidad') ||
    d.includes('internet') ||
    d.includes('movistar') ||
    d.includes('vodafone') ||
    d.includes('orange') ||
    d.includes('digi')
  ) {
    return 'Vivienda y Suministros'
  }
  if (
    d.includes('farmacia') ||
    d.includes('medico') ||
    d.includes('hospital') ||
    d.includes('dentista') ||
    d.includes('clinica') ||
    d.includes('seguro medico') ||
    d.includes('perfumeria') ||
    d.includes('dermatologia')
  ) {
    return 'Salud y Cuidado Personal'
  }
  if (
    d.includes('restaurante') ||
    d.includes('bar') ||
    d.includes('cafe') ||
    d.includes('cine') ||
    d.includes('teatro') ||
    d.includes('concierto') ||
    d.includes('netflix') ||
    d.includes('spotify') ||
    d.includes('hbo') ||
    d.includes('gimnasio') ||
    d.includes('viaje') ||
    d.includes('hotel') ||
    d.includes('vuelo') ||
    d.includes('entradas') ||
    d.includes('amazon') ||
    d.includes('zara') ||
    d.includes('h&m') ||
    d.includes('steam') ||
    d.includes('playstation')
  ) {
    return 'Ocio y Estilo de Vida'
  }
  if (
    d.includes('comision') ||
    d.includes('intereses') ||
    d.includes('seguro') ||
    d.includes('prestamo') ||
    d.includes('banco') ||
    d.includes('gocardles')
  ) {
    return 'Finanzas'
  }
  return 'Otros'
}

// GET /api/banks/transactions
app.get('/api/banks/transactions', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) {
    return res.status(400).json({ error: 'userId o sesión requerida' })
  }

  try {
    // 1. Obtener cuentas conectadas de la cuenta común
    const [accounts] = await pool.execute(
      'SELECT account_id, banco_nombre FROM cuentas_bancarias WHERE cuenta_id = ?',
      [ctx.cuentaId]
    )

    if (accounts.length === 0) {
      return res.json({
        ok: true,
        message: 'No tienes ninguna cuenta bancaria conectada.',
        importedCount: 0,
      })
    }

    let totalImported = 0
    const limitDate = new Date()
    limitDate.setDate(limitDate.getDate() - 30)

    // 2. Descargar e importar movimientos para cada cuenta
    for (const account of accounts) {
      const { account_id: accountId, banco_nombre: bancoNombre } = account
      console.log(`[GoCardless] Descargando movimientos para cuenta ${accountId}...`)

      const rawData = await getAccountTransactions(accountId)
      const bookedTransactions = rawData.transactions?.booked || []

      for (const tx of bookedTransactions) {
        const transactionId = tx.transactionId || tx.internalTransactionId || tx.entryReference
        if (!transactionId) continue

        const rawAmount = parseFloat(tx.transactionAmount?.amount)
        if (isNaN(rawAmount)) continue

        const dateStr = tx.valueDate || tx.bookingDate
        if (!dateStr) continue

        const txDate = new Date(dateStr)
        if (txDate < limitDate) continue

        const tipo = rawAmount < 0 ? 'gasto' : 'ingreso'
        const monto = Math.abs(rawAmount)

        const desc =
          tx.remittanceInformationUnstructured ||
          tx.remittanceInformationUnstructuredArray?.join(', ') ||
          tx.creditorName ||
          tx.debtorName ||
          'Transacción Bancaria'

        const descripcion = `[${bancoNombre}] ${desc}`

        // Categorización inteligente
        let categoria = 'Otros'
        if (tipo === 'gasto') {
          categoria = guessGastoCategory(desc)
        } else {
          const d = desc.toLowerCase()
          if (d.includes('nomina') || d.includes('sueldo') || d.includes('payroll') || d.includes('salario') || d.includes('prestacion')) {
            categoria = 'Nómina'
          }
        }

        // Insertar ignorando duplicados
        const [result] = await pool.execute(
          `INSERT OR IGNORE INTO movimientos_financieros (cuenta_id, usuario_id, actualizado_por_id, tipo, monto, categoria, descripcion, fecha, banco_transaccion_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ctx.cuentaId, ctx.actorId, ctx.actorId, tipo, monto, categoria, descripcion.slice(0, 500), dateStr, transactionId]
        )

        if (result.affectedRows > 0) {
          totalImported++
        }
      }
    }

    if (totalImported > 0) {
      await registrarCambio({
        cuentaId: ctx.cuentaId,
        actorId: ctx.actorId,
        actorNombre: ctx.actorNombre,
        accion: 'sincronizar',
        entidad: 'banco',
        detalle: `Sincronizó movimientos bancarios (${totalImported} nuevos)`,
      })
    }

    res.json({
      ok: true,
      message: `Sincronización completada. Se importaron ${totalImported} transacciones nuevas.`,
      importedCount: totalImported,
    })
  } catch (err) {
    console.error('Error al importar transacciones:', err)
    res.status(500).json({ error: err.message || 'Error al importar transacciones' })
  }
})

// GET /api/banks/connections
app.get('/api/banks/connections', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) {
    return res.status(400).json({ error: 'userId o sesión requerida' })
  }

  try {
    const [accounts] = await pool.execute(
      `SELECT cb.id as conexion_id, cb.institution_id, cb.status, cb.created_at, cb.requisition_id,
              ctb.account_id, ctb.banco_nombre, u.nombre AS conectado_por_nombre
       FROM conexiones_bancarias cb
       LEFT JOIN cuentas_bancarias ctb ON cb.requisition_id = ctb.requisition_id
       LEFT JOIN usuarios u ON u.id = cb.usuario_id
       WHERE cb.cuenta_id = ?`,
      [ctx.cuentaId]
    )
    res.json({ connections: accounts })
  } catch (err) {
    console.error('Error al obtener conexiones bancarias:', err)
    res.status(500).json({ error: err.message || 'Error al cargar conexiones' })
  }
})

// DELETE /api/banks/connections/:requisitionId
app.delete('/api/banks/connections/:requisitionId', async (req, res) => {
  const ctx = await resolveContext(req)
  const requisitionId = req.params.requisitionId

  if (!ctx) {
    return res.status(400).json({ error: 'userId o sesión requerida' })
  }
  if (!requisitionId) {
    return res.status(400).json({ error: 'requisitionId es requerido' })
  }

  try {
    const [result] = await pool.execute(
      'DELETE FROM conexiones_bancarias WHERE requisition_id = ? AND cuenta_id = ?',
      [requisitionId, ctx.cuentaId]
    )

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Conexión no encontrada o no pertenece a la cuenta' })
    }

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'banco',
      detalle: `Desconectó una conexión bancaria`,
    })

    res.json({ ok: true, message: 'Banco desconectado con éxito' })
  } catch (err) {
    console.error('Error al desconectar el banco:', err)
    res.status(500).json({ error: err.message || 'Error al desconectar el banco' })
  }
})

// --- Eventos próximos ---
app.get('/api/eventos', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const hoy = new Date().toISOString().slice(0, 10)
  try {
    const [rows] = await pool.execute(
      `SELECT e.id, e.titulo, e.fecha_evento, e.descripcion, e.created_at,
              e.usuario_id, u.nombre AS creado_por_nombre
       FROM eventos e
       LEFT JOIN usuarios u ON u.id = e.usuario_id
       WHERE e.cuenta_id = ? AND e.fecha_evento >= ?
       ORDER BY e.fecha_evento ASC, e.id ASC`,
      [ctx.cuentaId, hoy]
    )
    res.json({ eventos: rows })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al cargar eventos' })
  }
})

app.post('/api/eventos', async (req, res) => {
  const ctx = await resolveContext(req)
  const { titulo, fecha_evento, descripcion } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!titulo?.trim()) return res.status(400).json({ error: 'titulo requerido' })
  if (!fecha_evento?.trim()) return res.status(400).json({ error: 'fecha del evento requerida' })

  const tit = titulo.trim().slice(0, 200)
  const fec = String(fecha_evento).trim().slice(0, 10)
  try {
    const [result] = await pool.execute(
      `INSERT INTO eventos (cuenta_id, usuario_id, titulo, fecha_evento, descripcion) VALUES (?, ?, ?, ?, ?)`,
      [
        ctx.cuentaId,
        ctx.actorId,
        tit,
        fec,
        descripcion?.trim() ? descripcion.trim().slice(0, 500) : null,
      ]
    )
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'evento',
      entidadId: result.insertId,
      detalle: `Creó el evento "${tit}" (${fec})`,
    })
    res.status(201).json({ id: result.insertId })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo crear el evento' })
  }
})

app.delete('/api/eventos/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  const id = parseInt(req.params.id, 10)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })
  try {
    const [prev] = await pool.execute(`SELECT titulo FROM eventos WHERE id = ? AND cuenta_id = ?`, [
      id,
      ctx.cuentaId,
    ])
    const [r] = await pool.execute(`DELETE FROM eventos WHERE id = ? AND cuenta_id = ?`, [id, ctx.cuentaId])
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'evento',
      entidadId: id,
      detalle: `Eliminó el evento "${prev[0]?.titulo || id}"`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al eliminar' })
  }
})

// ============================================
// ALIMENTACIÓN — menús y lista de compra
// ============================================

const PLATOS_SUGERIDOS = {
  desayuno: [
    'Avena con frutos rojos y nueces',
    'Tostadas integrales con aguacate y huevo',
    'Yogur griego con granola y miel',
    'Tortilla francesa con espárragos',
    'Pan integral con tomate y aceite de oliva',
    'Smoothie de plátano y espinacas',
    'Chía pudding con mango',
  ],
  comida: [
    'Pollo al horno con verduras asadas',
    'Ensalada de quinoa, garbanzos y feta',
    'Salmón a la plancha con arroz integral',
    'Lentejas estofadas con verduras',
    'Pasta integral con pesto y cherry',
    'Merluza en salsa verde con patata',
    'Arroz con verduras y tofu salteado',
  ],
  cena: [
    'Crema de calabaza y zanahoria',
    'Ensalada mixta con atún y huevo',
    'Sopa de miso con tofu y algas',
    'Revuelto de setas y espárragos',
    'Tortilla de patata ligera con ensalada',
    'Pescado al vapor con brócoli',
    'Wrap de pollo y verduras a la plancha',
  ],
}

function pick(arr, seed) {
  return arr[Math.abs(seed) % arr.length]
}

function normListaItem(s) {
  return String(s || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 200)
}

/** Ítems que no son compra: eco de modelo, “IA (…)”, slugs Groq/OpenAI, etc. */
function itemListaCompraEsRuidoTecnico(s) {
  const raw = normListaItem(s)
  if (!raw) return true
  const t = raw.toLowerCase()
  if (/^ia\s*\(/.test(t)) return true
  if (/^modelo\s*\(/.test(t)) return true
  if (/\(llama[-.]\d/i.test(raw) || /\(gpt[-_\d]/i.test(raw) || /\(claude/i.test(raw)) return true
  if (/\bmeta[-_]?llama\b/i.test(t)) return true
  if (/-versatile\b/i.test(t) || /\d+b-versatile/i.test(t)) return true
  if (/\bllama[-_.]\d+\.\d+/i.test(t)) return true
  if (/\bgroq\b|\bopenai\b|\banthropic\b/i.test(t)) return true
  if (/\bgpt[-_]?\d/i.test(t) || /\bclaude[-_]?\d/i.test(t)) return true
  return false
}

function filtrarProductosListaCompra(arr) {
  if (!Array.isArray(arr)) return []
  const out = []
  for (const p of arr) {
    if (p == null) continue
    const s = typeof p === 'string' ? p.trim() : typeof p === 'number' && Number.isFinite(p) ? String(p) : ''
    if (!s || itemListaCompraEsRuidoTecnico(s)) continue
    out.push(s)
  }
  return out
}

/** Quita filas ya guardadas que sean ruido técnico (p. ej. eco del modelo en JSON). */
async function eliminarListaCompraItemsRuidoTecnico(cuentaId) {
  const [rows] = await pool.execute(`SELECT id, item FROM lista_compra WHERE cuenta_id = ?`, [cuentaId])
  for (const r of rows || []) {
    if (itemListaCompraEsRuidoTecnico(r.item)) {
      await pool.execute(`DELETE FROM lista_compra WHERE id = ? AND cuenta_id = ?`, [r.id, cuentaId])
    }
  }
}

/** "Huevos x3" → nombre canónico + factor (para sumar sin filas duplicadas). */
function splitListaNombreCantidad(itemStr) {
  const t = normListaItem(itemStr)
  const m = t.match(/^(.+?)\s*(?:x|×)\s*(\d+)\s*$/i)
  if (m) {
    const qty = Math.min(9999, Math.max(1, parseInt(m[2], 10) || 1))
    return { nombre: normListaItem(m[1]).slice(0, 200), qtyMul: qty }
  }
  return { nombre: t.slice(0, 200), qtyMul: 1 }
}

/** Agrupa líneas repetidas del mismo producto sumando unidades. */
function aggregateProductosLista(productos) {
  const map = new Map()
  for (const p of productos) {
    const item = normListaItem(p)
    if (!item || itemListaCompraEsRuidoTecnico(item)) continue
    const { nombre, qtyMul } = splitListaNombreCantidad(item)
    const canon = nombre
    if (!canon) continue
    const key = canon.toLowerCase()
    const prev = map.get(key)
    const add = qtyMul
    if (!prev) map.set(key, { nombre: canon, cantidad: add })
    else prev.cantidad = Math.min(9999, prev.cantidad + add)
  }
  return [...map.values()]
}

async function listaCompraSumarCantidad(cuentaId, actorId, nombreRaw, unidadesExtra = 1) {
  const { nombre, qtyMul } = splitListaNombreCantidad(nombreRaw)
  const canon = normListaItem(nombre).slice(0, 200)
  const u = Math.floor(Number(unidadesExtra) || 1)
  const add = Math.min(9999, Math.max(1, u * qtyMul))
  if (!canon || add <= 0 || itemListaCompraEsRuidoTecnico(canon)) return { ok: false, unidades: 0 }

  const [rows] = await pool.execute(
    `SELECT id, COALESCE(cantidad, 1) AS cantidad FROM lista_compra WHERE cuenta_id = ? AND LOWER(TRIM(item)) = LOWER(?)`,
    [cuentaId, canon]
  )
  if (!rows.length) {
    await pool.execute(
      `INSERT INTO lista_compra (cuenta_id, usuario_id, actualizado_por_id, item, cantidad, comprado) VALUES (?, ?, ?, ?, ?, 0)`,
      [cuentaId, actorId, actorId, canon, add]
    )
    return { ok: true, unidades: add, item: canon }
  }
  const nueva = Math.min(9999, (Number(rows[0].cantidad) || 1) + add)
  await pool.execute(
    `UPDATE lista_compra SET cantidad = ?, actualizado_por_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND cuenta_id = ?`,
    [nueva, actorId, rows[0].id, cuentaId]
  )
  return { ok: true, unidades: add, item: canon }
}

/**
 * Une filas duplicadas (mismo producto normalizado y mismo comprado) sumando cantidades.
 * Mantiene el id más bajo y borra el resto.
 */
async function consolidarListaCompraSiDuplicados(cuentaId) {
  const [rows] = await pool.execute(
    `SELECT id, item, COALESCE(cantidad, 1) AS cantidad, comprado FROM lista_compra WHERE cuenta_id = ?`,
    [cuentaId]
  )
  if (!rows?.length) return

  const groups = new Map()
  for (const r of rows) {
    const { nombre, qtyMul } = splitListaNombreCantidad(r.item)
    const canon = normListaItem(nombre).slice(0, 200)
    if (!canon) continue
    const comprado = Number(r.comprado) === 1 ? 1 : 0
    const key = `${canon.toLowerCase()}\u0000${comprado}`
    const cantBase = Math.min(9999, Math.max(1, Number(r.cantidad) || 1))
    const add = Math.min(9999, cantBase * qtyMul)
    if (!groups.has(key)) {
      groups.set(key, { ids: [r.id], totalQty: add, canon, comprado })
    } else {
      const g = groups.get(key)
      g.ids.push(r.id)
      g.totalQty = Math.min(9999, g.totalQty + add)
    }
  }

  const ops = []
  for (const g of groups.values()) {
    if (g.ids.length < 2) continue
    g.ids.sort((a, b) => a - b)
    const keepId = g.ids[0]
    const deleteIds = g.ids.slice(1)
    ops.push({ keepId, deleteIds, canon: g.canon, totalQty: Math.min(9999, Math.max(1, g.totalQty)), comprado: g.comprado })
  }
  if (!ops.length) return

  await withTransaction(async (tx) => {
    for (const op of ops) {
      await tx.run(`UPDATE lista_compra SET item = ?, cantidad = ?, comprado = ? WHERE id = ? AND cuenta_id = ?`, [
        op.canon,
        op.totalQty,
        op.comprado,
        op.keepId,
        cuentaId,
      ])
      for (const id of op.deleteIds) {
        await tx.run(`DELETE FROM lista_compra WHERE id = ? AND cuenta_id = ?`, [id, cuentaId])
      }
    }
  })
}

/** Si no hay IA: fragmenta platos en trozos; permite repetidos para luego agrupar xN. */
function listaProductosDesdeMenuPorTexto(rows) {
  const out = []
  for (const r of rows) {
    const text = [r.plato, r.notas].filter(Boolean).join(' · ')
    const bits = text.split(/\s*(?:,|;|\/|\||·|\s+y\s+|\s+con\s+)\s*/i)
    for (let b of bits) {
      b = normListaItem(b)
      if (b.length < 2 || b.length > 90) continue
      if (itemListaCompraEsRuidoTecnico(b)) continue
      out.push(b.charAt(0).toUpperCase() + b.slice(1))
    }
  }
  return out.slice(0, 120)
}

async function listaProductosGroqDesdeMenu(apiKey, rows) {
  const lines = rows.map(
    (r) =>
      `- ${r.fecha} (${r.momento}): ${r.plato}${r.notas ? `. Notas: ${r.notas}` : ''}`
  )
  const prompt = `Eres ayudante de compras para cocina casera en España.

A partir del menú siguiente, deduce una lista de COMPRA de supermercado: ingredientes y productos necesarios para preparar esos platos durante el periodo indicado.
- Incluye verduras, fruta, carnes/pescados, lácteos, huevos, legumbres secas, arroz/pasta, especias básicas, aceite, pan, etc. cuando encajen con los platos.
- No repitas el mismo producto en distintas líneas; si hace falta más cantidad usa un solo ítem con sufijo (ej. "Huevos x6", "Tomates cherry x2").
- Cantidades opcionales entre paréntesis si ayuda (ej. "Leche entera (1 L)").
- Entre 15 y 55 ítems según complejidad del menú.
- Nombres cortos en español.
- Nunca incluyas nombres de modelos de IA, la palabra "Groq", "OpenAI", "IA (…)", JSON ni metadatos: solo productos de supermercado.

Responde ÚNICAMENTE con JSON válido (sin markdown ni texto extra):
{"productos":["ítem 1","ítem 2",...]}

Menú:
${lines.join('\n')}`

  const { text } = await groqGenerateText(apiKey, prompt, {
    temperature: 0.35,
    maxOutputTokens: 4096,
  })
  const parsed = parseJsonFromModel(text)
  const arr = parsed?.productos
  if (!Array.isArray(arr) || arr.length === 0) {
    throw new Error('La IA no devolvió la lista en el formato esperado.')
  }
  const limpios = filtrarProductosListaCompra(arr)
  if (!limpios.length) {
    throw new Error('La IA no devolvió productos válidos tras filtrar la respuesta.')
  }
  return limpios.map(normListaItem).filter(Boolean).slice(0, 60)
}

/**
 * Sustituye todos los pendientes (comprado = 0) por ítems derivados del menú dado.
 * Los ítems ya comprados no se modifican.
 * preferGroq: true intenta Groq; false solo texto (rápido, p. ej. al cargar la lista).
 * Si no se puede extraer ningún producto, no borra la lista pendiente actual.
 */
async function reemplazarListaPendienteDesdeMenus(cuentaId, actorId, menus, preferGroq) {
  if (!menus?.length) {
    return { ok: false, razon: 'sin_menu', origen: null, agregados: [], productos: [] }
  }
  let productos = []
  let origen = 'texto'
  if (preferGroq && GROQ_KEY) {
    try {
      productos = await listaProductosGroqDesdeMenu(GROQ_KEY, menus)
      origen = 'ia'
    } catch (e) {
      console.warn('[lista menú]', e?.message || e)
      productos = listaProductosDesdeMenuPorTexto(menus)
      origen = 'texto'
    }
  } else {
    productos = listaProductosDesdeMenuPorTexto(menus)
  }

  const agregados = aggregateProductosLista(productos)
  if (!agregados.length) {
    console.warn('[lista menú] sin productos extraíbles; no se alteran pendientes')
    return { ok: false, razon: 'sin_productos', origen, agregados: [], productos }
  }

  await withTransaction(async (tx) => {
    await tx.run(`DELETE FROM lista_compra WHERE cuenta_id = ? AND comprado = 0`, [cuentaId])
    for (const row of agregados) {
      const canon = normListaItem(row.nombre).slice(0, 200)
      const qty = Math.min(9999, Math.max(1, Number(row.cantidad) || 1))
      if (!canon) continue
      await tx.run(
        `INSERT INTO lista_compra (cuenta_id, usuario_id, actualizado_por_id, item, cantidad, comprado) VALUES (?, ?, ?, ?, ?, 0)`,
        [cuentaId, actorId, actorId, canon, qty]
      )
    }
  })
  await consolidarListaCompraSiDuplicados(cuentaId)
  return { ok: true, origen, agregados, productos }
}

function postgresFriendlyError(err, accion) {
  const msg = String(err?.message || '')
  if (msg.includes('relation') && msg.includes('does not exist')) {
    return `${accion}: verifica que PostgreSQL esté corriendo y que el esquema se haya creado correctamente.`
  }
  return `${accion}. Si persiste, mira el error en la terminal del servidor.`
}

app.get('/api/alimentacion/menu', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const { from, to } = req.query
  if (!from || !to) return res.status(400).json({ error: 'from y to (YYYY-MM-DD) requeridos' })

  try {
    const [rows] = await pool.execute(
      `SELECT cm.id, cm.fecha, cm.momento, cm.plato, cm.notas,
              cm.usuario_id, uc.nombre AS creado_por_nombre,
              cm.actualizado_por_id, ua.nombre AS actualizado_por_nombre
       FROM comidas_menu cm
       LEFT JOIN usuarios uc ON uc.id = cm.usuario_id
       LEFT JOIN usuarios ua ON ua.id = cm.actualizado_por_id
       WHERE cm.cuenta_id = ? AND cm.fecha BETWEEN ? AND ?
       ORDER BY cm.fecha,
         CASE cm.momento WHEN 'desayuno' THEN 1 WHEN 'comida' THEN 2 WHEN 'cena' THEN 3 ELSE 4 END`,
      [ctx.cuentaId, from, to]
    )
    res.json({ menus: rows })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: postgresFriendlyError(err, 'Error al cargar menús') })
  }
})

app.post('/api/alimentacion/menu', async (req, res) => {
  const ctx = await resolveContext(req)
  const { fecha, momento, plato, notas } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!fecha || !momento || !plato) {
    return res.status(400).json({ error: 'fecha, momento y plato son obligatorios' })
  }
  if (!['desayuno', 'comida', 'cena'].includes(momento)) {
    return res.status(400).json({ error: 'momento inválido' })
  }

  try {
    await pool.execute(
      `INSERT INTO comidas_menu (cuenta_id, usuario_id, actualizado_por_id, fecha, momento, plato, notas)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cuenta_id, fecha, momento) DO UPDATE SET
         plato = excluded.plato,
         notas = excluded.notas,
         actualizado_por_id = excluded.actualizado_por_id,
         updated_at = CURRENT_TIMESTAMP`,
      [ctx.cuentaId, ctx.actorId, ctx.actorId, fecha, momento, plato.slice(0, 255), notas?.slice(0, 500) || null]
    )
    const [last] = await pool.execute(
      `SELECT id FROM comidas_menu WHERE cuenta_id = ? AND fecha = ? AND momento = ?`,
      [ctx.cuentaId, fecha, momento]
    )
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'editar',
      entidad: 'menu',
      entidadId: last[0]?.id ?? null,
      detalle: `Guardó ${momento} del ${fecha}: "${plato.slice(0, 80)}"`,
    })
    res.status(201).json({ ok: true, id: last[0]?.id })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo guardar el menú' })
  }
})

app.delete('/api/alimentacion/menu/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })

  try {
    const [prev] = await pool.execute(
      'SELECT fecha, momento, plato FROM comidas_menu WHERE id = ? AND cuenta_id = ?',
      [id, ctx.cuentaId]
    )
    const [r] = await pool.execute('DELETE FROM comidas_menu WHERE id = ? AND cuenta_id = ?', [
      id,
      ctx.cuentaId,
    ])
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'menu',
      entidadId: id,
      detalle: `Quitó ${prev[0]?.momento || 'comida'} del ${prev[0]?.fecha || ''} (${prev[0]?.plato || id})`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al eliminar' })
  }
})

app.post('/api/alimentacion/menu/generar-semana', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  try {
    const start = new Date()
    start.setHours(12, 0, 0, 0)
    const momentos = ['desayuno', 'comida', 'cena']

    for (let d = 0; d < 7; d++) {
      const day = new Date(start)
      day.setDate(start.getDate() + d)
      const iso = day.toISOString().slice(0, 10)
      const seedBase = ctx.cuentaId * 100 + d * 17

      for (let m = 0; m < momentos.length; m++) {
        const momento = momentos[m]
        const plato = pick(PLATOS_SUGERIDOS[momento], seedBase + m * 31)
        await pool.execute(
          `INSERT INTO comidas_menu (cuenta_id, usuario_id, actualizado_por_id, fecha, momento, plato, notas)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cuenta_id, fecha, momento) DO UPDATE SET
             plato = excluded.plato,
             notas = excluded.notas,
             actualizado_por_id = excluded.actualizado_por_id,
             updated_at = CURRENT_TIMESTAMP`,
          [ctx.cuentaId, ctx.actorId, ctx.actorId, iso, momento, plato, null]
        )
      }
    }

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'generar',
      entidad: 'menu',
      detalle: 'Generó menú semanal rápido (7 días)',
    })

    res.json({ ok: true, mensaje: 'Menú de 7 días generado desde hoy' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo generar el menú' })
  }
})

app.get('/api/alimentacion/lista', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  try {
    await consolidarListaCompraSiDuplicados(ctx.cuentaId)
    await eliminarListaCompraItemsRuidoTecnico(ctx.cuentaId)

    const hoy = new Date().toISOString().slice(0, 10)
    const from = mondayOfWeekContaining(hoy)
    const to = addDaysIso(from, 6)
    const [menusSemana] = await pool.execute(
      `SELECT fecha, momento, plato, notas FROM comidas_menu
       WHERE cuenta_id = ? AND fecha BETWEEN ? AND ?
       ORDER BY fecha,
         CASE momento WHEN 'desayuno' THEN 1 WHEN 'comida' THEN 2 WHEN 'cena' THEN 3 ELSE 4 END`,
      [ctx.cuentaId, from, to]
    )

    const menuSemanaSync = {
      semana: { from, to },
      hayMenu: menusSemana.length > 0,
      pendientesActualizados: false,
      origen: null,
    }
    if (menusSemana.length > 0) {
      const sync = await reemplazarListaPendienteDesdeMenus(ctx.cuentaId, ctx.actorId, menusSemana, false)
      menuSemanaSync.pendientesActualizados = Boolean(sync.ok)
      menuSemanaSync.origen = sync.origen
    }

    const [rows] = await pool.execute(
      `SELECT l.id, l.item, COALESCE(l.cantidad, 1) AS cantidad, l.comprado,
              l.usuario_id, uc.nombre AS creado_por_nombre,
              l.actualizado_por_id, ua.nombre AS actualizado_por_nombre
       FROM lista_compra l
       LEFT JOIN usuarios uc ON uc.id = l.usuario_id
       LEFT JOIN usuarios ua ON ua.id = l.actualizado_por_id
       WHERE l.cuenta_id = ?
       ORDER BY l.comprado ASC, LOWER(l.item) ASC`,
      [ctx.cuentaId]
    )
    res.json({ items: rows, menuSemanaSync })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: postgresFriendlyError(err, 'Error al cargar lista') })
  }
})

app.post('/api/alimentacion/lista', async (req, res) => {
  const ctx = await resolveContext(req)
  const { item } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!item?.trim()) return res.status(400).json({ error: 'item requerido' })

  try {
    const r = await listaCompraSumarCantidad(ctx.cuentaId, ctx.actorId, item.trim(), 1)
    if (!r.ok) return res.status(400).json({ error: 'Ítem no válido' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'lista_compra',
      detalle: `Añadió "${r.item || item.trim()}" a la lista de la compra`,
    })
    res.status(201).json({ ok: true, unidades: r.unidades })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo añadir' })
  }
})

app.patch('/api/alimentacion/lista/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  const { comprado } = req.body || {}
  const id = parseInt(req.params.id, 10)

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })
  if (typeof comprado !== 'boolean') return res.status(400).json({ error: 'comprado debe ser boolean' })

  try {
    const [prev] = await pool.execute('SELECT item FROM lista_compra WHERE id = ? AND cuenta_id = ?', [
      id,
      ctx.cuentaId,
    ])
    const [r] = await pool.execute(
      'UPDATE lista_compra SET comprado = ?, actualizado_por_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND cuenta_id = ?',
      [comprado ? 1 : 0, ctx.actorId, id, ctx.cuentaId]
    )
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'editar',
      entidad: 'lista_compra',
      entidadId: id,
      detalle: `${comprado ? 'Marcó como comprado' : 'Devolvió a pendientes'} "${prev[0]?.item || id}"`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al actualizar' })
  }
})

app.delete('/api/alimentacion/lista/:id', async (req, res) => {
  const ctx = await resolveContext(req)
  const id = parseInt(req.params.id, 10)

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' })

  try {
    const [prev] = await pool.execute('SELECT item FROM lista_compra WHERE id = ? AND cuenta_id = ?', [
      id,
      ctx.cuentaId,
    ])
    const [r] = await pool.execute('DELETE FROM lista_compra WHERE id = ? AND cuenta_id = ?', [
      id,
      ctx.cuentaId,
    ])
    if (r.affectedRows === 0) return res.status(404).json({ error: 'No encontrado' })
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'lista_compra',
      entidadId: id,
      detalle: `Quitó "${prev[0]?.item || id}" de la lista de la compra`,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al eliminar' })
  }
})

/**
 * Regenera los pendientes de la lista desde el menú en [from, to] (los comprados no se tocan).
 * Sin from/to: semana actual (lunes–domingo).
 * Con GROQ_API_KEY: intenta ingredientes con IA; si no hay clave o falla: mismo criterio que al cargar la lista (texto).
 */
app.post('/api/alimentacion/lista/desde-menu', async (req, res) => {
  const ctx = await resolveContext(req)
  let { from, to } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  if (!from || !to) {
    const hoy = new Date().toISOString().slice(0, 10)
    from = mondayOfWeekContaining(hoy)
    to = addDaysIso(from, 6)
  }

  try {
    const [menus] = await pool.execute(
      `SELECT fecha, momento, plato, notas FROM comidas_menu
       WHERE cuenta_id = ? AND fecha BETWEEN ? AND ?
       ORDER BY fecha,
         CASE momento WHEN 'desayuno' THEN 1 WHEN 'comida' THEN 2 WHEN 'cena' THEN 3 ELSE 4 END`,
      [ctx.cuentaId, from, to]
    )

    if (!menus.length) {
      return res.status(400).json({
        error:
          'No hay platos en el menú para ese periodo. Genera o rellena el menú primero en Alimentación.',
      })
    }

    const sync = await reemplazarListaPendienteDesdeMenus(ctx.cuentaId, ctx.actorId, menus, Boolean(GROQ_KEY))
    if (!sync.ok && sync.razon === 'sin_productos') {
      return res.status(400).json({
        error:
          'No se pudieron extraer productos del menú. Usa nombres de plato más descriptivos o revisa las notas.',
      })
    }
    if (!sync.ok) {
      return res.status(400).json({ error: 'No se pudo actualizar la lista desde el menú.' })
    }

    const { origen, agregados, productos } = sync
    const unidadesAñadidas = agregados.reduce(
      (s, row) => s + Math.min(9999, Math.max(1, Number(row.cantidad) || 1)),
      0
    )
    const lineasTocadas = agregados.length

    const [totalRows] = await pool.execute(
      `SELECT COUNT(*) AS n FROM lista_compra WHERE cuenta_id = ?`,
      [ctx.cuentaId]
    )
    const totalLista = totalRows[0]?.n ?? 0

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'generar',
      entidad: 'lista_compra',
      detalle: `Regeneró la lista desde el menú (${agregados.length} productos)`,
    })

    res.json({
      ok: true,
      origen,
      periodo: { from, to },
      generados: productos.length,
      productosUnicos: agregados.length,
      unidadesAñadidas,
      lineasTocadas,
      totalLista,
      aviso:
        origen === 'texto'
          ? 'Lista aproximada desde los nombres de los platos. Con GROQ_API_KEY el botón puede usar IA para ingredientes más útiles.'
          : undefined,
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: postgresFriendlyError(err, 'No se pudo generar la lista desde el menú') })
  }
})

// ============================================
// IA (Groq — finanzas personales y menú semanal)
// ============================================

app.get('/api/ai/status', (req, res) => {
  res.json({
    groq: Boolean(GROQ_KEY && GROQ_KEY.length > 8),
    ayuda: 'Crea GROQ_API_KEY en backend/server/.env (https://console.groq.com/)',
  })
})

function addDaysIso(iso, n) {
  const d = new Date(`${iso}T12:00:00`)
  d.setDate(d.getDate() + n)
  return d.toISOString().slice(0, 10)
}

function mondayOfWeekContaining(isoDate) {
  const d = new Date(`${isoDate}T12:00:00`)
  const day = d.getDay()
  const diff = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + diff)
  return d.toISOString().slice(0, 10)
}

app.post('/api/ai/menu-semanal', async (req, res) => {
  const ctx = await resolveContext(req)
  const { preferencias, semanaInicio } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  try {
    const anchor = semanaInicio || new Date().toISOString().slice(0, 10)
    const lunes = mondayOfWeekContaining(anchor)
    const fechas = Array.from({ length: 7 }, (_, i) => addDaysIso(lunes, i))

    const prompt = `Eres nutricionista. Propón un menú casero para una semana en España.
Cuenta: ${ctx.cuentaNombre} (solicitado por ${ctx.actorNombre}).
Preferencias / restricciones: ${preferencias || 'Dieta equilibrada, cocina sencilla, sin alimentos caros.'}

Debes usar EXACTAMENTE estas fechas en orden (ISO YYYY-MM-DD), una por día:
${fechas.join(', ')}

Responde ÚNICAMENTE con un JSON válido (sin markdown ni texto extra) con esta forma exacta:
{"dias":[{"fecha":"YYYY-MM-DD","desayuno":"...","comida":"...","cena":"..."}]}

7 elementos en "dias". Platos concretos en español, variados y realistas.`

    const { text, model } = await groqGenerateText(GROQ_KEY, prompt)
    let parsed
    try {
      parsed = parseJsonFromModel(text)
    } catch {
      return res.status(502).json({
        error: 'La IA no devolvió JSON válido. Inténtalo de nuevo.',
        raw: text.slice(0, 500),
      })
    }

    const dias = parsed?.dias
    if (!Array.isArray(dias) || dias.length !== 7) {
      return res.status(502).json({ error: 'Formato de menú incorrecto de la IA.' })
    }

    const momentos = ['desayuno', 'comida', 'cena']
    for (let i = 0; i < 7; i++) {
      const esperada = fechas[i]
      const dia = dias[i]
      const fechaUsar = fechas.includes(dia?.fecha) ? dia.fecha : esperada

      for (const m of momentos) {
        const plato = String(dia?.[m] || '').slice(0, 255) || pick(PLATOS_SUGERIDOS[m], ctx.cuentaId + i)
        await pool.execute(
          `INSERT INTO comidas_menu (cuenta_id, usuario_id, actualizado_por_id, fecha, momento, plato, notas)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cuenta_id, fecha, momento) DO UPDATE SET
             plato = excluded.plato,
             notas = excluded.notas,
             actualizado_por_id = excluded.actualizado_por_id,
             updated_at = CURRENT_TIMESTAMP`,
          [
            ctx.cuentaId,
            ctx.actorId,
            ctx.actorId,
            fechaUsar,
            m,
            plato,
            `IA (${model})`,
          ]
        )
      }
    }

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'generar',
      entidad: 'menu',
      detalle: `Generó el menú semanal con IA (${fechas[0]} – ${fechas[6]})`,
    })

    res.json({
      ok: true,
      fuente: 'groq',
      modelo: model,
      desde: fechas[0],
      hasta: fechas[6],
      mensaje: 'Menú semanal generado y guardado.',
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al generar menú con IA' })
  }
})

app.post('/api/ai/menu-diario', async (req, res) => {
  const ctx = await resolveContext(req)
  const { preferencias, fecha } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(String(fecha).trim())) {
    return res.status(400).json({ error: 'fecha obligatoria (YYYY-MM-DD)' })
  }
  const fechaIso = String(fecha).trim().slice(0, 10)

  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  try {
    const prompt = `Eres nutricionista. Propón un menú casero para UN SOLO DÍA en España.
Cuenta: ${ctx.cuentaNombre} (solicitado por ${ctx.actorNombre}).
Fecha del día (ISO): ${fechaIso}.
Preferencias / restricciones: ${preferencias || 'Dieta equilibrada, cocina sencilla, sin alimentos caros.'}

Responde ÚNICAMENTE con un JSON válido (sin markdown ni texto extra) con esta forma exacta:
{"desayuno":"...","comida":"...","cena":"..."}

Platos concretos en español, variados y realistas para ese día.`

    const { text, model } = await groqGenerateText(GROQ_KEY, prompt)
    let parsed
    try {
      parsed = parseJsonFromModel(text)
    } catch {
      return res.status(502).json({
        error: 'La IA no devolvió JSON válido. Inténtalo de nuevo.',
        raw: text.slice(0, 500),
      })
    }

    const momentos = ['desayuno', 'comida', 'cena']
    for (let i = 0; i < momentos.length; i++) {
      const m = momentos[i]
      const plato =
        String(parsed?.[m] || '').slice(0, 255) ||
        pick(PLATOS_SUGERIDOS[m], ctx.cuentaId + i * 17 + parseInt(fechaIso.replace(/-/g, ''), 10) || 0)
      await pool.execute(
        `INSERT INTO comidas_menu (cuenta_id, usuario_id, actualizado_por_id, fecha, momento, plato, notas)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cuenta_id, fecha, momento) DO UPDATE SET
           plato = excluded.plato,
           notas = excluded.notas,
           actualizado_por_id = excluded.actualizado_por_id,
           updated_at = CURRENT_TIMESTAMP`,
        [ctx.cuentaId, ctx.actorId, ctx.actorId, fechaIso, m, plato, `IA (${model})`]
      )
    }

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'generar',
      entidad: 'menu',
      detalle: `Generó menú diario con IA para ${fechaIso}`,
    })

    res.json({
      ok: true,
      fuente: 'groq',
      modelo: model,
      fecha: fechaIso,
      mensaje: 'Menú del día generado y guardado.',
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al generar menú diario con IA' })
  }
})

app.post('/api/ai/informe-finanzas', async (req, res) => {
  const ctx = await resolveContext(req)
  const { semanaInicio } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!GROQ_KEY) {
    return res.status(503).json({
      error:
        'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  try {
    const anchor = semanaInicio || new Date().toISOString().slice(0, 10)
    const desde = mondayOfWeekContaining(anchor)
    const hasta = addDaysIso(desde, 6)

    const [movs] = await pool.execute(
      `SELECT m.tipo, m.monto, m.categoria, m.descripcion, m.fecha, u.nombre AS autor
       FROM movimientos_financieros m
       LEFT JOIN usuarios u ON u.id = m.usuario_id
       WHERE m.cuenta_id = ? AND m.fecha >= ? AND m.fecha <= ?
       ORDER BY m.fecha ASC, m.id ASC`,
      [ctx.cuentaId, desde, hasta]
    )

    const ingresos = movs.filter((m) => m.tipo === 'ingreso').reduce((s, m) => s + Number(m.monto), 0)
    const gastos = movs.filter((m) => m.tipo === 'gasto').reduce((s, m) => s + Number(m.monto), 0)
    const balance = ingresos - gastos

    const prompt = `Actúa como asesor financiero para un proyecto educativo (ESO / FP / universidad).
Redacta un INFORME SEMANAL claro en español para la cuenta "${ctx.cuentaNombre}" (solicitado por ${ctx.actorNombre}).

Semana natural: del ${desde} al ${hasta} (ambos inclusive).

Totales de la semana (€):
- Ingresos: ${ingresos.toFixed(2)}
- Gastos: ${gastos.toFixed(2)}
- Balance: ${balance.toFixed(2)}

Movimientos (JSON, puede estar vacío):
${JSON.stringify(movs, null, 0)}

Instrucciones:
1) Empieza con un título en una línea: "# Informe semanal (${desde} – ${hasta})"
2) Resumen ejecutivo (4–8 frases) basado SOLO en estos datos.
3) Sección "## Observaciones" con viñetas.
4) Sección "## Recomendaciones" con 3 consejos prácticos y realistas.
5) Si no hay movimientos, indica que no hay datos y sugiere registrar gastos/ingresos.
No inventes cifras. Usa Markdown simple (títulos ## y listas con -).`

    const { text, model } = await groqGenerateText(GROQ_KEY, prompt, { temperature: 0.5 })

    res.json({
      ok: true,
      fuente: 'groq',
      modelo: model,
      desde,
      hasta,
      totales: { ingresos, gastos, balance },
      informeMarkdown: text,
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al generar informe' })
  }
})

// ============================================
// IA — Chat, lista por pasillos, insights, ticket
// ============================================

function calendarPrevMonth(year, month) {
  if (month <= 1) return { year: year - 1, month: 12 }
  return { year, month: month - 1 }
}

async function fetchChatContextForUser(cuentaId) {
  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth() + 1
  const hoy = now.toISOString().slice(0, 10)
  const from = mondayOfWeekContaining(hoy)
  const to = addDaysIso(from, 6)

  const [movs] = await pool.execute(
    `SELECT mv.tipo, mv.monto, mv.categoria, mv.descripcion, mv.fecha, u.nombre AS autor
     FROM movimientos_financieros mv
     LEFT JOIN usuarios u ON u.id = mv.usuario_id
     WHERE mv.cuenta_id = ? AND strftime('%Y', mv.fecha) = ? AND CAST(strftime('%m', mv.fecha) AS INTEGER) = ?
     ORDER BY mv.fecha DESC, mv.id DESC
     LIMIT 100`,
    [cuentaId, String(y), m]
  )
  const [menus] = await pool.execute(
    `SELECT fecha, momento, plato, notas FROM comidas_menu
     WHERE cuenta_id = ? AND fecha BETWEEN ? AND ?
     ORDER BY fecha,
       CASE momento WHEN 'desayuno' THEN 1 WHEN 'comida' THEN 2 WHEN 'cena' THEN 3 ELSE 4 END`,
    [cuentaId, from, to]
  )

  return {
    mesActual: `${y}-${String(m).padStart(2, '0')}`,
    movimientosMesActual: movs,
    menuSemanaActual: { desde: from, hasta: to, platos: menus },
  }
}

async function gastosPorCategoriaMes(cuentaId, year, month) {
  const [rows] = await pool.execute(
    `SELECT COALESCE(NULLIF(TRIM(categoria), ''), '(sin categoría)') AS categoria,
            COALESCE(SUM(monto), 0) AS total
     FROM movimientos_financieros
     WHERE cuenta_id = ? AND tipo = 'gasto'
       AND strftime('%Y', fecha) = ? AND CAST(strftime('%m', fecha) AS INTEGER) = ?
     GROUP BY 1
     ORDER BY total DESC`,
    [cuentaId, String(year), month]
  )
  return rows.map((r) => ({ categoria: r.categoria, total: Number(r.total) }))
}

async function smartListPasillosGroq(apiKey, menus) {
  const lines = menus.map(
    (r) => `- ${r.fecha} (${r.momento}): ${r.plato}${r.notas ? `. Notas: ${r.notas}` : ''}`
  )
  const prompt = `A partir de este listado de platos:
${lines.join('\n')}

Extrae los ingredientes necesarios. Devuelve ÚNICAMENTE un objeto JSON válido con las claves como pasillos del supermercado (ej. 'Frutería', 'Carnicería', 'Lácteos') y los valores como arrays de strings con los ingredientes. No añadas texto Markdown extra.`

  const { text } = await groqGenerateText(apiKey, prompt, {
    temperature: 0.25,
    maxOutputTokens: 4096,
  })
  const parsed = safeParseJsonFromModel(text)
  if (!parsed.ok) {
    throw new Error(`JSON de la IA no válido: ${parsed.error}`)
  }
  const obj = parsed.value
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new Error('La IA no devolvió un objeto JSON en la raíz.')
  }
  const pasillos = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!k || typeof k !== 'string') continue
    if (!Array.isArray(v)) continue
    const arr = v.map((x) => String(x).trim()).filter(Boolean)
    if (arr.length) pasillos[k.trim().slice(0, 80)] = arr
  }
  if (Object.keys(pasillos).length === 0) {
    throw new Error('La IA devolvió pasillos vacíos o formato incorrecto.')
  }
  return pasillos
}

// POST /api/chat — contexto mes + menú semana en system prompt
app.post('/api/chat', async (req, res) => {
  const ctxReq = await resolveContext(req)
  const { message, history } = req.body || {}

  if (!ctxReq) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!message || !String(message).trim()) {
    return res.status(400).json({ error: 'message requerido' })
  }
  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  try {
    const ctx = await fetchChatContextForUser(ctxReq.cuentaId)
    const inyectado = JSON.stringify(ctx, null, 0)
    const system = `Eres el asistente de MybrAIn para la cuenta común "${ctxReq.cuentaNombre}" (te escribe ${ctxReq.actorNombre}). Responde basándote ÚNICAMENTE en estos datos financieros y de nutrición de la cuenta: ${inyectado}. Sé breve y directo. Si no hay datos suficientes, indícalo sin inventar cifras.`

    const hist = Array.isArray(history)
      ? history
          .slice(-16)
          .map((h) => ({
            role: h.role === 'assistant' ? 'assistant' : 'user',
            content: String(h.content || '').trim().slice(0, 8000),
          }))
          .filter((h) => h.content)
      : []

    const messages = [
      { role: 'system', content: system },
      ...hist,
      { role: 'user', content: String(message).trim().slice(0, 8000) },
    ]

    const { text, model } = await groqChatCompletion(GROQ_KEY, messages, {
      temperature: 0.45,
      maxOutputTokens: 2048,
    })
    res.json({ reply: text, model })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error en el chat' })
  }
})

// POST /api/smart-list — JSON por pasillos (no escribe en lista_compra)
app.post('/api/smart-list', async (req, res) => {
  const ctx = await resolveContext(req)
  let { from, to } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  if (!from || !to) {
    const hoy = new Date().toISOString().slice(0, 10)
    from = mondayOfWeekContaining(hoy)
    to = addDaysIso(from, 6)
  }

  try {
    const [menus] = await pool.execute(
      `SELECT fecha, momento, plato, notas FROM comidas_menu
       WHERE cuenta_id = ? AND fecha BETWEEN ? AND ?
       ORDER BY fecha,
         CASE momento WHEN 'desayuno' THEN 1 WHEN 'comida' THEN 2 WHEN 'cena' THEN 3 ELSE 4 END`,
      [ctx.cuentaId, from, to]
    )
    if (!menus.length) {
      return res.status(400).json({
        error:
          'No hay platos en el menú para ese periodo. Rellena el menú en Alimentación primero.',
      })
    }

    const pasillos = await smartListPasillosGroq(GROQ_KEY, menus)
    res.json({ ok: true, periodo: { from, to }, pasillos })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'No se pudo generar la lista inteligente' })
  }
})

// POST /api/insights — comparativa mes actual vs anterior + JSON 3 textos
app.post('/api/insights', async (req, res) => {
  const ctx = await resolveContext(req)

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth() + 1
  const prev = calendarPrevMonth(y, m)

  try {
    const actual = await gastosPorCategoriaMes(ctx.cuentaId, y, m)
    const anterior = await gastosPorCategoriaMes(ctx.cuentaId, prev.year, prev.month)
    const totActual = actual.reduce((s, r) => s + r.total, 0)
    const totAnt = anterior.reduce((s, r) => s + r.total, 0)

    const payload = {
      mesActual: `${y}-${String(m).padStart(2, '0')}`,
      mesAnterior: `${prev.year}-${String(prev.month).padStart(2, '0')}`,
      totalGastosActual: totActual,
      totalGastosAnterior: totAnt,
      porCategoriaActual: actual,
      porCategoriaAnterior: anterior,
    }

    const prompt = `Analiza estos gastos mensuales (solo tipo "gasto") en euros (€):
${JSON.stringify(payload, null, 0)}

Genera 3 insights breves (máximo 2 líneas cada uno) en formato JSON ÚNICO sin markdown ni texto extra:
{"positivo":"...","alerta":"...","consejo":"..."}
- positivo: felicita por algo positivo (datos reales). Usa euros (€).
- alerta: señala una categoría donde se gasta mucho o empeoró respecto al mes anterior. Usa euros (€).
- consejo: consejo genérico de ahorro o nutrición cruzada con el contexto de gastos.
No inventes cifras que no estén en el JSON. Todos los montos están en euros.`

    const { text, model } = await groqGenerateText(GROQ_KEY, prompt, { temperature: 0.4, maxOutputTokens: 1024 })
    const parsed = safeParseJsonFromModel(text)
    if (!parsed.ok) {
      return res.status(502).json({
        error: 'La IA no devolvió JSON válido.',
        datos: payload,
        raw: parsed.raw,
      })
    }
    const v = parsed.value
    if (typeof v !== 'object' || v === null) {
      return res.status(502).json({ error: 'Formato de insights incorrecto.', datos: payload })
    }
    res.json({
      ok: true,
      model,
      datos: payload,
      insights: {
        positivo: String(v.positivo || '').trim(),
        alerta: String(v.alerta || '').trim(),
        consejo: String(v.consejo || '').trim(),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al generar insights' })
  }
})

// GET /api/tickets-guardados — lista tickets guardados en disco (por cuenta común)
app.get('/api/tickets-guardados', async (req, res) => {
  const ctx = await resolveContext(req)
  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  try {
    const tickets = listSavedTicketsForUser(ctx.ticketScope)
    res.json({
      tickets,
      carpetaUsuarioRelativa: ['data', 'nuevo-ticket', 'uploads', ctx.ticketScope].join('/'),
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo listar los tickets guardados' })
  }
})

// GET /api/ticket-detalle — OCR, fechas y metadatos de un ticket guardado
app.get('/api/ticket-detalle', async (req, res) => {
  const ctx = await resolveContext(req)
  const ticketId = String(req.query.ticketId || '').trim()
  if (!ctx || !ticketId) {
    return res.status(400).json({ error: 'userId y ticketId requeridos' })
  }
  if (/[\\/]/.test(ticketId) || ticketId.length > 200) {
    return res.status(400).json({ error: 'ticketId inválido' })
  }
  try {
    const detail = getTicketDetailForUser(ctx.ticketScope, ticketId)
    if (!detail) return res.status(404).json({ error: 'Ticket no encontrado' })
    res.json(detail)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo leer el detalle del ticket' })
  }
})

// DELETE /api/ticket/:ticketId — elimina un ticket (carpeta completa)
app.delete('/api/ticket/:ticketId', async (req, res) => {
  const ctx = await resolveContext(req)
  const ticketId = String(req.params.ticketId || '').trim()
  if (!ctx) {
    return res.status(400).json({ error: 'userId o sesión requerida' })
  }
  if (!ticketId || /[\\/]/.test(ticketId) || ticketId.length > 200) {
    return res.status(400).json({ error: 'ticketId inválido' })
  }
  try {
    const deleted = deleteTicketForUser(ctx.ticketScope, ticketId)
    if (!deleted) {
      return res.status(404).json({ error: 'Ticket no encontrado' })
    }
    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'eliminar',
      entidad: 'ticket',
      detalle: `Eliminó el ticket guardado ${ticketId}`,
    })
    res.json({ success: true, message: 'Ticket eliminado' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'No se pudo eliminar el ticket' })
  }
})

// GET /api/ticket-archivo/imagen — miniatura del ticket
app.get('/api/ticket-archivo/imagen', async (req, res) => {
  const ctx = await resolveContext(req)
  const ticketId = String(req.query.ticketId || '').trim()
  if (!ctx || !ticketId || /[\\/]/.test(ticketId) || ticketId.length > 200) {
    return res.status(400).json({ error: 'userId y ticketId requeridos' })
  }
  const dir = ticketSessionDir(ctx.ticketScope, ticketId)
  if (!existsSync(dir)) {
    return res.status(404).end()
  }
  const candidates = [
    ['.jpg', 'image/jpeg'],
    ['.png', 'image/png'],
    ['.webp', 'image/webp'],
  ]
  for (const [ext, ct] of candidates) {
    const filePath = join(dir, `imagen${ext}`)
    if (existsSync(filePath)) {
      res.setHeader('Content-Type', ct)
      return res.sendFile(filePath, (err) => {
        if (err && !res.headersSent) res.status(500).end()
      })
    }
  }
  const fallback = join(dir, 'imagen.img')
  if (existsSync(fallback)) {
    res.setHeader('Content-Type', 'application/octet-stream')
    return res.sendFile(fallback)
  }
  res.status(404).end()
})

// POST /api/scan-ticket — imagen → OCR (Tesseract) → JSON (Groq); no guarda en BD
app.post(
  '/api/scan-ticket',
  (req, res, next) => {
    ticketUpload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Error al subir el archivo' })
      next()
    })
  },
  async (req, res) => {
    const ctx = await resolveContext(req)
    if (!ctx) {
      return res.status(400).json({ error: 'userId obligatorio en el formulario (campo userId).' })
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ error: 'Falta la imagen (campo de archivo "file").' })
    }

    const scope = ctx.ticketScope
    const ticketId = generateTicketId()
    const mime = req.file.mimetype || 'image/jpeg'
    const originalname = req.file.originalname || null

    const respCarpeta = () => ({
      ticketId,
      carpetaRelativa: ticketRelativePathFromServer(scope, ticketId),
    })

    try {
      initTicketFolder(scope, ticketId, req.file.buffer, mime, originalname, {
        id: ctx.actorId,
        username: ctx.actorUsername,
        nombre: ctx.actorNombre,
      })
    } catch (e) {
      console.error('[scan-ticket] disco:', e)
      return res.status(500).json({ error: 'No se pudo guardar la imagen del ticket en disco.' })
    }

    if (!GROQ_KEY) {
      try {
        writeTicketError(scope, ticketId, 'IA no configurada (GROQ_API_KEY). Imagen guardada en carpeta local.')
      } catch {
        /* */
      }
      return res.status(503).json({
        error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
        ...respCarpeta(),
      })
    }

    let rawOcr = ''
    try {
      rawOcr = await ocrTicketImage(req.file.buffer)
      writeTicketOcrText(scope, ticketId, rawOcr)
    } catch (e) {
      const msg = e?.message || String(e)
      try {
        writeTicketError(scope, ticketId, `OCR: ${msg}`)
      } catch {
        /* */
      }
      return res.status(500).json({
        error: msg || 'Error en OCR',
        ...respCarpeta(),
      })
    }

    if (rawOcr.length < 10) {
      try {
        writeTicketError(scope, ticketId, 'OCR insuficiente: texto demasiado corto.')
      } catch {
        /* */
      }
      return res.status(422).json({
        error:
          'OCR insuficiente: no se leyó texto claro en la imagen. Prueba más luz, encuadre o sube una foto nítida.',
        ocrPreview: rawOcr,
        ...respCarpeta(),
      })
    }

    try {
      const { model, structured } = await structureReceiptFromOcr(GROQ_KEY, rawOcr)
      writeTicketStructured(scope, ticketId, model, structured)
      res.json({
        ok: true,
        model,
        ocrTextPreview: rawOcr.slice(0, 2000),
        structured,
        ...respCarpeta(),
      })
    } catch (err) {
      console.error('[scan-ticket]', err)
      try {
        writeTicketError(scope, ticketId, err?.message || String(err))
      } catch {
        /* */
      }
      res.status(500).json({
        error: err.message || 'Error al analizar el ticket',
        modelText: err.modelText,
        raw: err.raw,
        ...respCarpeta(),
      })
    }
  }
)

// POST /api/save-ticket — confirma datos ya revisados (escáner o manual)
app.post('/api/save-ticket', async (req, res) => {
  const ctx = await resolveContext(req)
  const { total, entidad, fecha, items, categoria, ticketId: ticketIdBody } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })

  const monto = Math.abs(Number(total))
  const comercio = String(entidad || '').trim().slice(0, 120) || 'Comercio'
  const fechaMov = parseTicketFechaBody(fecha)
  const cat = assertCategoriaGastoEleccion(categoria)
  if (!cat) {
    return res.status(400).json({
      error: `Elige una categoría válida: ${CATEGORIAS_GASTO.join(', ')}.`,
    })
  }
  const listaItems = Array.isArray(items) ? items.map((x) => String(x).trim()).filter(Boolean) : []
  const ticketIdRaw = typeof ticketIdBody === 'string' ? ticketIdBody.trim() : ''
  const ticketId =
    ticketIdRaw &&
    !/[\\/]/.test(ticketIdRaw) &&
    ticketIdRaw.length <= 180 &&
    ticketIdRaw.length >= 10
      ? ticketIdRaw
      : null

  if (!Number.isFinite(monto) || monto <= 0) {
    return res.status(400).json({ error: 'total inválido' })
  }

  const descripcion = `Compra en ${comercio}`.slice(0, 500)

  try {
    let movId = null
    await withTransaction(async (tx) => {
      const ins = await tx.run(
        `INSERT INTO movimientos_financieros (cuenta_id, usuario_id, actualizado_por_id, tipo, monto, categoria, descripcion, fecha, hucha_id)
         VALUES (?, ?, ?, 'gasto', ?, ?, ?, ?, NULL)`,
        [ctx.cuentaId, ctx.actorId, ctx.actorId, monto, cat, descripcion, fechaMov]
      )
      movId = ins.lastID
      for (const it of listaItems.slice(0, 200)) {
        await tx.run(`INSERT INTO despensa (cuenta_id, usuario_id, item, origen) VALUES (?, ?, ?, ?)`, [
          ctx.cuentaId,
          ctx.actorId,
          it.slice(0, 200),
          'ticket_scan',
        ])
      }
    })

    if (ticketId) {
      writeTicketConfirmadoEnBd(ctx.ticketScope, ticketId, {
        monto,
        categoria: cat,
        entidad: comercio,
        fecha: fechaMov,
        itemsEnDespensa: Math.min(listaItems.length, 200),
        confirmadoPor: { id: ctx.actorId, username: ctx.actorUsername, nombre: ctx.actorNombre },
      })
    }

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'ticket',
      entidadId: movId,
      detalle: `Confirmó ticket de ${comercio}: ${monto.toFixed(2)} € (${cat})`,
    })

    res.json({
      ok: true,
      guardado: {
        monto,
        categoria: cat,
        entidad: comercio,
        fecha: fechaMov,
        itemsEnDespensa: Math.min(listaItems.length, 200),
        ticketIdArchivo: ticketId,
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al guardar el ticket' })
  }
})

// POST /api/process-ticket — Groq interpreta texto; categoría la elige el usuario en el cliente
app.post('/api/process-ticket', async (req, res) => {
  const ctx = await resolveContext(req)
  const { texto, categoria } = req.body || {}

  if (!ctx) return res.status(400).json({ error: 'userId o sesión requerida' })
  if (!texto || !String(texto).trim()) {
    return res.status(400).json({ error: 'texto requerido (contenido del ticket)' })
  }
  const cat = assertCategoriaGastoEleccion(categoria)
  if (!cat) {
    return res.status(400).json({
      error: `Elige una categoría válida: ${CATEGORIAS_GASTO.join(', ')}.`,
    })
  }
  if (!GROQ_KEY) {
    return res.status(503).json({
      error: 'IA no configurada. Añade GROQ_API_KEY en backend/server/.env (https://console.groq.com/).',
    })
  }

  const rawTicket = String(texto).trim().slice(0, 14000)
  const prompt = `Analiza el texto de un ticket de compra (puede venir pegado o ser salida de OCR). Devuelve ÚNICAMENTE un JSON válido, sin markdown ni texto extra:
{"total": <float>, "entidad": "<nombre comercial en español, limpio>", "fecha": "<YYYY-MM-DD o null>", "items": [<strings>]}

Reglas:
- "total": importe total a pagar (número).
- "entidad": nombre del establecimiento; corrige errores evidentes de OCR; sin texto legal largo.
- "fecha": fecha de la compra en ISO; si en el ticket está DD/MM/AAAA, convierte; si no hay fecha clara, null.
- "items": solo productos o líneas de producto legibles en español, una cadena por producto, nombre breve (≤ ~70 caracteres), sin cabeceras de tabla, sin "TOTAL"/"IVA"/"CAMBIO", sin líneas solo numéricas. Corrige ruido típico de OCR en los nombres. Si no hay productos claros, [].

Texto del ticket:
${rawTicket}`

  try {
    const { text, model } = await groqGenerateText(GROQ_KEY, prompt, { temperature: 0.15, maxOutputTokens: 4096 })
    const parsed = safeParseJsonFromModel(text)
    if (!parsed.ok) {
      return res.status(422).json({
        error: `No se pudo interpretar la respuesta de la IA: ${parsed.error}`,
        raw: parsed.raw,
      })
    }
    const o = parsed.value
    const total = Number(o?.total)
    const entidad = String(o?.entidad || '').trim().slice(0, 120) || 'Comercio'
    const items = Array.isArray(o?.items) ? o.items.map((x) => String(x).trim()).filter(Boolean) : []
    const fechaTicket =
      o?.fecha === null || o?.fecha === undefined || o?.fecha === ''
        ? null
        : parseTicketFechaBody(typeof o.fecha === 'string' ? o.fecha : String(o.fecha))

    if (!Number.isFinite(total) || total <= 0) {
      return res.status(422).json({
        error: 'No se obtuvo un importe total válido en el JSON. Revisa el ticket o inténtalo de nuevo.',
        preview: text.slice(0, 600),
      })
    }

    const fechaMov = fechaTicket || new Date().toISOString().slice(0, 10)
    const descBase = `Ticket ${entidad}`
    const descripcion = `${descBase}${items.length ? ` — ${items.slice(0, 4).join(', ')}` : ''}`.slice(0, 500)

    let movId = null
    await withTransaction(async (tx) => {
      const ins = await tx.run(
        `INSERT INTO movimientos_financieros (cuenta_id, usuario_id, actualizado_por_id, tipo, monto, categoria, descripcion, fecha, hucha_id)
         VALUES (?, ?, ?, 'gasto', ?, ?, ?, ?, NULL)`,
        [ctx.cuentaId, ctx.actorId, ctx.actorId, total, cat, descripcion, fechaMov]
      )
      movId = ins.lastID
      for (const it of items.slice(0, 200)) {
        await tx.run(`INSERT INTO despensa (cuenta_id, usuario_id, item, origen) VALUES (?, ?, ?, ?)`, [
          ctx.cuentaId,
          ctx.actorId,
          it.slice(0, 200),
          'ticket_ia',
        ])
      }
    })

    await registrarCambio({
      cuentaId: ctx.cuentaId,
      actorId: ctx.actorId,
      actorNombre: ctx.actorNombre,
      accion: 'crear',
      entidad: 'ticket',
      entidadId: movId,
      detalle: `Procesó ticket de ${entidad}: ${total.toFixed(2)} € (${cat})`,
    })

    res.json({
      ok: true,
      model,
      registrado: {
        total,
        entidad,
        fecha: fechaMov,
        categoria: cat,
        itemsGuardados: Math.min(items.length, 200),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message || 'Error al procesar el ticket' })
  }
})

// ============================================
// Iniciar servidor (primer puerto libre desde PREFERRED_PORT; Vite lee .dev-api-port)
// ============================================
function writeDevApiPortFile(port) {
  try {
    writeFileSync(DEV_API_PORT_FILE, `${port}\n`, 'utf8')
  } catch (e) {
    console.warn('No se pudo escribir .dev-api-port:', e?.message || e)
  }
}

function clearDevApiPortFile() {
  try {
    unlinkSync(DEV_API_PORT_FILE)
  } catch {
    /* no existe */
  }
}

const PORT_MAX = PREFERRED_PORT + 30
/** @type {import('node:http').Server | null} */
let activeHttpServer = null

function startHttp(port) {
  const srv = http.createServer(app)
  srv.once('error', (err) => {
    if (err?.code === 'EADDRINUSE' && port < PORT_MAX) {
      console.warn(`[MyBrAIn] Puerto ${port} en uso; probando ${port + 1}…`)
      srv.close(() => startHttp(port + 1))
      return
    }
    console.error(err)
    process.exit(1)
  })
  srv.listen(port, () => {
    activeHttpServer = srv
    writeDevApiPortFile(port)
    if (port !== PREFERRED_PORT) {
      console.warn(
        `\n⚠️  El puerto ${PREFERRED_PORT} estaba ocupado: API en http://127.0.0.1:${port}\n` +
          '   Vite reenvía /api leyendo backend/server/.dev-api-port.\n'
      )
    }
    console.log(`🧠 MyBrAIn Server corriendo en http://127.0.0.1:${port}`)
    if (GROQ_KEY) {
      console.log('🤖 IA: Groq configurada (menú, informes, chat, lista inteligente, insights, tickets)')
    } else {
      console.log('💡 IA: añade GROQ_API_KEY en server/.env — https://console.groq.com/')
    }
  })
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearDevApiPortFile()
    if (activeHttpServer) {
      activeHttpServer.close(() => process.exit(0))
    } else {
      process.exit(0)
    }
  })
}

startHttp(PREFERRED_PORT)
