require('dotenv').config()
// JWT signing secret comes only from .env – refuse to start without it (no hard-coded fallback)
if (!process.env.JWT_SECRET) { console.error('FATAL: JWT_SECRET is not set in /opt/helpdesk/.env – refusing to start'); process.exit(1) }
const JWT_SECRET = process.env.JWT_SECRET
const express    = require('express')
const cors       = require('cors')
const { Pool }   = require('pg')
require('pg').types.setTypeParser(1114, s => new Date(s.replace(' ', 'T') + 'Z'))
const bcrypt     = require('bcrypt')
const jwt        = require('jsonwebtoken')
const nodemailer = require('nodemailer')
const multer     = require('multer')
const path       = require('path')
const fs         = require('fs')
const ldap       = require('ldapjs')

const app = express()
app.use(cors())
app.use(express.json())
app.use('/uploads', express.static(path.join(__dirname, 'uploads')))

// ── Database ──────────────────────────────────────────────────
process.env.PGTZ = 'UTC';
const pool = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     process.env.DB_PORT     || 5432,
  database: process.env.DB_NAME     || 'helpdesk_db',
  user:     process.env.DB_USER     || 'postgres',
  password: process.env.DB_PASSWORD || '',
})

pool.connect((err, client, release) => {
  if (err) console.error('❌ DB connection failed:', err.message)
  else {
    console.log('✅ Connected to helpdesk_db'); release()
    // Ensure comment_id column exists (safe migration)
    pool.query(`ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS comment_id INTEGER REFERENCES ticket_comments(id) ON DELETE SET NULL`)
      .then(() => console.log('✅ comment_id column ensured'))
      .catch(e => console.error('Migration note:', e.message))
    // Who actually logged the ticket when IT creates it on behalf of a user
    pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS raised_by INTEGER REFERENCES users(id) ON DELETE SET NULL`)
      .then(() => console.log('✅ tickets.raised_by column ensured'))
      .catch(e => console.error('Migration note (raised_by):', e.message))
    // Reply-to support for comments
    pool.query(`ALTER TABLE ticket_comments ADD COLUMN IF NOT EXISTS reply_to_id INTEGER REFERENCES ticket_comments(id) ON DELETE SET NULL`)
      .then(() => console.log('✅ ticket_comments.reply_to_id column ensured'))
      .catch(e => console.error('Migration note (reply_to_id):', e.message))
    // "Loop in": extra people who follow a ticket (see it, comment, get emails)
    pool.query(`CREATE TABLE IF NOT EXISTS ticket_watchers (
        id SERIAL PRIMARY KEY,
        ticket_id VARCHAR(20) NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        note TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (ticket_id, user_id))`)
      .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_watchers_user ON ticket_watchers(user_id)`))
      .then(() => console.log('✅ ticket_watchers table ensured'))
      .catch(e => console.error('Migration note (ticket_watchers):', e.message))
    // Re-open tracking
    pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS reopen_count INTEGER NOT NULL DEFAULT 0`)
      .then(() => pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS last_reopened_at TIMESTAMP`))
      .then(() => console.log('✅ tickets.reopen_count / last_reopened_at columns ensured'))
      .catch(e => console.error('Migration note (reopen):', e.message))
  }
})

// ── Email Transporter ─────────────────────────────────────────
const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST || 'smtp.mailsafi.com',
  port:   parseInt(process.env.SMTP_PORT || '587'),
  secure: false,
  requireTLS: true,
  auth: {
    user: process.env.SMTP_USER || 'support@tanzindia.co.tz',
    pass: process.env.SMTP_PASS || '',
  },
  tls: { rejectUnauthorized: false }
})

const sendEmail = async (to, subject, html) => {
  try {
    const info = await transporter.sendMail({
      from: `"Tanzindia IT Support" <${process.env.SMTP_USER || 'support@tanzindia.co.tz'}>`,
      to, subject, html
    })
    console.log(`📧 Email sent to ${to} | "${subject}" | ${info.response}`)
  } catch (e) {
    console.error('Email error:', e.message)
    // Queue for retry
    await pool.query(
      `INSERT INTO email_queue (type, recipient, subject, body, status, error_message)
       VALUES ($1,$2,$3,$4,'failed',$5)`,
      ['email', to, subject, html, e.message]
    ).catch(() => {})
  }
}

// ── File Upload ───────────────────────────────────────────────
const uploadsDir = path.join(__dirname, 'uploads')
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true })

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9)
    cb(null, unique + path.extname(file.originalname))
  }
})

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg','.jpeg','.png','.pdf','.docx','.xlsx']
    const ext = path.extname(file.originalname).toLowerCase()
    if (allowed.includes(ext)) cb(null, true)
    else cb(new Error('File type not allowed'))
  }
})

// ── Auth Middleware ───────────────────────────────────────────
const authenticate = (req, res, next) => {
  const header = req.headers.authorization
  if (!header) return res.status(401).json({ error: 'No token' })
  const token = header.split(' ')[1]
  try {
    req.user = jwt.verify(token, JWT_SECRET)
    next()
  } catch {
    return res.status(401).json({ error: 'Invalid token' })
  }
}

const requireIT = (req, res, next) => {
  if (!['it_officer','intern','admin'].includes(req.user.role))
    return res.status(403).json({ error: 'Access denied' })
  next()
}

const requireITOrTCS = (req, res, next) => {
  if (!['it_officer','intern','tcs','admin'].includes(req.user.role))
    return res.status(403).json({ error: 'Access denied' })
  next()
}

// ── Ticket ID Generator ───────────────────────────────────────
const generateTicketId = async () => {
  const year = new Date().getFullYear()
  const result = await pool.query(
    `INSERT INTO ticket_counters (year, last_number) VALUES ($1, 1)
     ON CONFLICT (year) DO UPDATE SET last_number = ticket_counters.last_number + 1
     RETURNING last_number`,
    [year]
  )
  const num = String(result.rows[0].last_number).padStart(3, '0')
  return `TICK-${year}-${num}`
}

// ── SLA Calculator ────────────────────────────────────────────
// ── Business-hours SLA: Mon–Fri, 08:00–13:00 and 14:00–17:00 East Africa Time (UTC+3, no DST); 13:00–14:00 is lunch ──
const BH_SEGS = [[8, 13], [14, 17]]
const EAT_MS = 3 * 3600000

// d is an "EAT-shifted" Date (read it with getUTC* getters). Returns the first moment at/after d that falls in working time.
function bhNextOpen(d) {
  d = new Date(d.getTime())
  for (let guard = 0; guard < 400; guard++) {
    const dow = d.getUTCDay()
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60
    if (dow >= 1 && dow <= 5) {
      for (const [s, e] of BH_SEGS) {
        if (mins < s * 60) { d.setUTCHours(s, 0, 0, 0); return d }
        if (mins < e * 60) return d
      }
    }
    d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, BH_SEGS[0][0]))
  }
  return d
}

// end (ms, EAT-shifted) of the working segment that contains d
function bhSegEnd(d) {
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60
  const seg = BH_SEGS.find(([s, e]) => mins >= s * 60 && mins < e * 60) || BH_SEGS[BH_SEGS.length - 1]
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), seg[1])
}

// start + N working hours -> the due instant
function addBusinessHours(start, hours) {
  let d = bhNextOpen(new Date(start.getTime() + EAT_MS))
  let remaining = Math.round(hours * 3600000)
  while (remaining > 0) {
    const segEnd = bhSegEnd(d)
    const avail = segEnd - d.getTime()
    if (remaining <= avail) { d = new Date(d.getTime() + remaining); remaining = 0 }
    else { remaining -= avail; d = bhNextOpen(new Date(segEnd)) }
  }
  return new Date(d.getTime() - EAT_MS)
}

// working milliseconds between two instants
function businessMsBetween(a, b) {
  if (!(b > a)) return 0
  const endE = b.getTime() + EAT_MS
  let d = bhNextOpen(new Date(a.getTime() + EAT_MS))
  let total = 0
  while (d.getTime() < endE) {
    const segEnd = bhSegEnd(d)
    total += Math.min(segEnd, endE) - d.getTime()
    d = bhNextOpen(new Date(segEnd))
  }
  return total
}

const calcSLA = async (priority) => {
  const sla = await pool.query('SELECT * FROM sla_settings WHERE priority=$1', [priority])
  if (!sla.rows.length) return { response: null, resolution: null }
  const s = sla.rows[0]
  const now = new Date()
  return {
    // SLA hours are WORKING hours (Mon-Fri 08:00-13:00 and 14:00-17:00 EAT)
    response:   addBusinessHours(now, s.response_hours),
    resolution: addBusinessHours(now, s.resolution_hours)
  }
}

// ── Email Templates ───────────────────────────────────────────
const emailTemplates = {
  loopedIn: (ticket, person, addedByName, note) => ({
    subject: `[${ticket.id}] You have been looped in: ${ticket.title}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">👥 You Have Been Looped In</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${person.name},</p>
        <p><strong>${addedByName}</strong> from IT has added you to the following support ticket, as it is related to you.</p>
        <table style="width:100%;border-collapse:collapse">
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Ticket ID</td><td style="padding:8px">${ticket.id}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Title</td><td style="padding:8px">${ticket.title}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Priority</td><td style="padding:8px">${ticket.priority}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Status</td><td style="padding:8px">${ticket.status}</td></tr>
          ${note ? `<tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Note</td><td style="padding:8px">${String(note).replace(/</g, '&lt;')}</td></tr>` : ''}
        </table>
        <p>You can read the ticket, add comments or screenshots, and you will be emailed about updates at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a> (VPN required). It appears in your ticket list.</p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  watcherActivity: (ticket, person, text) => ({
    subject: `[${ticket.id}] Update on a ticket you were looped in on`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">🔔 Ticket Update</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${person.name},</p>
        <p>${text}</p>
        <p><strong>${ticket.id}</strong> — ${ticket.title}</p>
        <p>View at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">You are receiving this because you were looped in on this ticket. Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  ticketRaisedForYou: (ticket, user, raisedByName) => ({
    subject: `[${ticket.id}] IT has logged a support ticket on your behalf`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">🎫 Ticket Logged On Your Behalf</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${user.name},</p>
        <p><strong>${raisedByName}</strong> from IT has logged the following support ticket on your behalf.</p>
        <table style="width:100%;border-collapse:collapse">
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Ticket ID</td><td style="padding:8px">${ticket.id}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Title</td><td style="padding:8px">${ticket.title}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Priority</td><td style="padding:8px">${ticket.priority}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Status</td><td style="padding:8px">Open</td></tr>
        </table>
        <p>You will receive an email whenever it is updated. You can follow the ticket and add comments or screenshots at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a> (VPN required).</p>
        <p>If this ticket does not concern you, please let IT know.</p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  ticketCreated: (ticket, user) => ({
    subject: `[${ticket.id}] IT Support Ticket Submitted`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">🎫 Ticket Submitted</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${user.name},</p>
        <p>Your IT support ticket has been submitted successfully.</p>
        <table style="width:100%;border-collapse:collapse">
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Ticket ID</td><td style="padding:8px">${ticket.id}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Title</td><td style="padding:8px">${ticket.title}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Priority</td><td style="padding:8px">${ticket.priority}</td></tr>
          <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold">Status</td><td style="padding:8px">Open</td></tr>
        </table>
        <p>You can track your ticket at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  ticketAssignedToYou: (ticket, assignee, submitter, assignedBy) => ({
    subject: `[${ticket.id}] Ticket assigned to you: ${ticket.title}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">🎫 Ticket Assigned To You</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${assignee.name},</p>
        <p>Ticket <strong>${ticket.id}</strong> has been assigned to you${assignedBy ? ' by <strong>' + assignedBy + '</strong>' : ''}.</p>
        <table style="border-collapse:collapse;font-size:14px">
          <tr><td style="padding:4px 12px 4px 0;color:#666">Subject</td><td><strong>${ticket.title}</strong></td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#666">Priority</td><td>${ticket.priority}</td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#666">Raised by</td><td>${submitter ? submitter.name : '—'}</td></tr>
        </table>
        <p>Open it at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  ticketAssigned: (ticket, assignee, submitter) => ({
    subject: `[${ticket.id}] Your ticket has been assigned`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">✅ Ticket Assigned</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${submitter.name},</p>
        <p>Your ticket <strong>${ticket.id}</strong> has been assigned to <strong>${assignee.name}</strong> and is now being worked on.</p>
        <p>Track at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  statusChanged: (ticket, submitter, oldStatus, newStatus) => ({
    subject: `[${ticket.id}] Ticket status updated: ${newStatus}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">🔄 Status Updated</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${submitter.name},</p>
        <p>Your ticket <strong>${ticket.id}</strong> status has changed from <strong>${oldStatus}</strong> to <strong>${newStatus}</strong>.</p>
        <p>Track at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  mentionedInComment: (ticket, target, byName, text, internal) => ({
    subject: `[${ticket.id}] ${byName} mentioned you in a comment`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">@ You were mentioned</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${target.name},</p>
        <p><strong>${byName}</strong> mentioned you${internal ? ' in an internal note' : ''} on ticket <strong>${ticket.id}</strong> &ndash; ${String(ticket.title || '').replace(/</g, '&lt;')}.</p>
        <blockquote style="margin:12px 0;padding:10px 14px;background:#f3f4fb;border-left:4px solid #3949ab;white-space:pre-wrap">${String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</blockquote>
        <p>View at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  repliedToYou: (ticket, target, byName, text, quoted) => ({
    subject: `[${ticket.id}] ${byName} replied to your comment`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">↩ Reply To Your Comment</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${target.name},</p>
        <p><strong>${byName}</strong> replied to your comment on ticket <strong>${ticket.id}</strong> &ndash; ${String(ticket.title || '').replace(/</g, '&lt;')}.</p>
        <p style="color:#666;font-size:13px;margin-bottom:4px">Your comment:</p>
        <blockquote style="margin:0 0 12px;padding:8px 12px;background:#fafafa;border-left:4px solid #bdbdbd;color:#555;white-space:pre-wrap">${String(quoted || '').slice(0, 300).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</blockquote>
        <p style="color:#666;font-size:13px;margin-bottom:4px">Reply:</p>
        <blockquote style="margin:0 0 12px;padding:10px 14px;background:#f3f4fb;border-left:4px solid #3949ab;white-space:pre-wrap">${String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</blockquote>
        <p>View at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  commentAdded: (ticket, submitter, commenterName) => ({
    subject: `[${ticket.id}] New comment on your ticket`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#1a237e;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">💬 New Comment</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${submitter.name},</p>
        <p><strong>${commenterName}</strong> has added a comment on ticket <strong>${ticket.id}</strong>.</p>
        <p>View at: <a href="https://support.tanzindia.co.tz">support.tanzindia.co.tz</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  ticketResolved: (ticket, submitter) => ({
    subject: `[${ticket.id}] Your ticket has been resolved — Please rate your experience`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#27AE60;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">✅ Ticket Resolved</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Dear ${submitter.name},</p>
        <p>Your ticket <strong>${ticket.id} — ${ticket.title}</strong> has been resolved.</p>
        <p>Please log in to rate your support experience (1–5 stars). Your feedback helps us improve.</p>
        <p><a href="https://support.tanzindia.co.tz" style="background:#27AE60;color:#fff;padding:10px 20px;text-decoration:none;border-radius:4px">Rate Your Experience</a></p>
        <p style="color:#666;font-size:12px">Tanzindia IT Support Team</p>
      </div>
    </div>`
  }),
  slaWarning: (ticket, assignee) => ({
    subject: `⚠️ SLA Warning: [${ticket.id}] approaching deadline`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <div style="background:#E67E22;color:#fff;padding:20px;border-radius:8px 8px 0 0">
        <h2 style="margin:0">⚠️ SLA Warning</h2>
      </div>
      <div style="padding:20px;border:1px solid #e0e0e0;border-radius:0 0 8px 8px">
        <p>Ticket <strong>${ticket.id}</strong> is approaching its SLA deadline.</p>
        <p>Priority: ${ticket.priority} | Status: ${ticket.status}</p>
        <p>Please action this ticket immediately.</p>
        <p><a href="https://support.tanzindia.co.tz">View ticket</a></p>
      </div>
    </div>`
  }),
}

// ═══════════════════════════════════════════════════════════════
// ACTIVE DIRECTORY (LDAP) HELPER
// ═══════════════════════════════════════════════════════════════

const LDAP_URL      = process.env.LDAP_URL      || 'ldap://192.168.0.80'
const LDAP_BASE_DN  = process.env.LDAP_BASE_DN  || 'DC=tanzindia,DC=co,DC=tz'
const LDAP_BIND_DN  = process.env.LDAP_BIND_DN  || 'CN=svc-helpdesk,CN=Users,DC=tanzindia,DC=co,DC=tz'
const LDAP_BIND_PW  = process.env.LDAP_BIND_PW  || ''
const LDAP_DOMAIN   = process.env.LDAP_DOMAIN   || 'tanzindia.co.tz'  // for UPN login

// Search AD for a user by sAMAccountName or email; returns { dn, name, email, department, samAccountName } or null
function ldapFindUser(username) {
  return new Promise((resolve, reject) => {
    if (!LDAP_BIND_PW) return resolve(null) // AD not configured yet

    const client = ldap.createClient({ url: LDAP_URL, tlsOptions: { rejectUnauthorized: false }, timeout: 5000, connectTimeout: 5000 })
    client.on('error', e => { try { client.destroy() } catch(_) {} ; resolve(null) })

    client.bind(LDAP_BIND_DN, LDAP_BIND_PW, err => {
      if (err) { client.destroy(); return resolve(null) }

      // Accept plain username OR email format
      const sam = username.includes('@') ? username.split('@')[0] : username
      const filter = `(|(sAMAccountName=${sam})(userPrincipalName=${username})(mail=${username}))`

      client.search(LDAP_BASE_DN, {
        scope: 'sub',
        filter,
        attributes: ['cn', 'displayName', 'mail', 'userPrincipalName', 'sAMAccountName', 'department', 'distinguishedName']
      }, (err, res) => {
        if (err) { client.destroy(); return resolve(null) }
        let found = null
        res.on('searchEntry', entry => {
          const obj = entry.object || entry.pojo?.attributes?.reduce((a, x) => ({ ...a, [x.type]: x.values[0] }), {}) || {}
          // Handle both ldapjs v2 and v3 entry formats
          const get = (k) => obj[k] || (entry.attributes || []).find(a => a.type === k)?.values?.[0] || ''
          found = {
            dn:              entry.dn?.toString() || get('distinguishedName'),
            name:            get('displayName') || get('cn'),
            email:           get('mail') || get('userPrincipalName'),
            department:      get('department'),
            samAccountName:  get('sAMAccountName')
          }
        })
        res.on('error', () => { client.destroy(); resolve(null) })
        res.on('end',   () => { client.destroy(); resolve(found) })
      })
    })
  })
}

// Verify user's password against AD by attempting a bind as them
function ldapVerifyPassword(userDN, password) {
  return new Promise(resolve => {
    if (!LDAP_BIND_PW || !userDN || !password) return resolve(false)
    const client = ldap.createClient({ url: LDAP_URL, tlsOptions: { rejectUnauthorized: false }, timeout: 5000, connectTimeout: 5000 })
    client.on('error', () => { try { client.destroy() } catch(_) {}; resolve(false) })
    client.bind(userDN, password, err => {
      client.destroy()
      resolve(!err)
    })
  })
}

// ═══════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════

app.post('/auth/login', async (req, res) => {
  try {
    const { staff_id, password } = req.body
    if (!staff_id || !password) return res.status(400).json({ error: 'Username and password required' })

    console.log(`🔐 Login attempt: "${staff_id}" | LDAP enabled: ${!!LDAP_BIND_PW}`)

    // ── Try Active Directory first ────────────────────────────
    if (LDAP_BIND_PW) {
      try {
        const adUser = await ldapFindUser(staff_id)
        console.log(`🔍 AD lookup for "${staff_id}": ${adUser ? `found DN=${adUser.dn}` : 'not found'}`)
        if (adUser && adUser.dn) {
          const adOk = await ldapVerifyPassword(adUser.dn, password)
          console.log(`🔑 AD password verify for "${staff_id}": ${adOk ? 'SUCCESS' : 'FAILED'}`)
          if (adOk) {
            // AD auth succeeded — find or create local user
            const email = adUser.email || `${adUser.samAccountName}@${LDAP_DOMAIN}`
            let dbUser = null

            // Look up by email first, then by samAccountName as staff_id
            const byEmail = await pool.query('SELECT * FROM users WHERE email=$1 AND is_active=true', [email])
            if (byEmail.rows.length) {
              dbUser = byEmail.rows[0]
            } else {
              const bySam = await pool.query('SELECT * FROM users WHERE staff_id=$1 AND is_active=true', [adUser.samAccountName])
              if (bySam.rows.length) {
                dbUser = bySam.rows[0]
                // Update email if missing
                if (!dbUser.email && email) await pool.query('UPDATE users SET email=$1 WHERE id=$2', [email, dbUser.id])
              }
            }

            if (!dbUser) {
              // First-time AD login — auto-create as staff
              const newUser = await pool.query(
                `INSERT INTO users (staff_id, name, email, department, role, is_active, password_hash)
                 VALUES ($1,$2,$3,$4,'staff',true,$5) RETURNING *`,
                [adUser.samAccountName, adUser.name || adUser.samAccountName, email, adUser.department || null, await bcrypt.hash(Math.random().toString(36), 10)]
              )
              dbUser = newUser.rows[0]
              console.log(`✅ AD user auto-created: ${dbUser.name} (${email})`)
            }

            await pool.query('UPDATE users SET last_login=NOW() WHERE id=$1', [dbUser.id])
            // AD users are always 'staff' — only local-auth accounts can have elevated roles
            const adRole = 'staff'
            const token = jwt.sign(
              { id: dbUser.id, staff_id: dbUser.staff_id, name: dbUser.name, role: adRole, email: dbUser.email },
              JWT_SECRET,
              { expiresIn: '12h' }
            )
            return res.json({ token, user: { id: dbUser.id, staff_id: dbUser.staff_id, name: dbUser.name, full_name: dbUser.name, role: adRole, email: dbUser.email, department: dbUser.department }, auth_source: 'ad' })
          }
        }
        // AD user not found or wrong password — fall through to local auth
      } catch (ldapErr) {
        console.error('LDAP error, falling back to local auth:', ldapErr.message)
      }
    }

    // ── Fall back to local DB auth (for IT officer, admin, etc.) ─
    console.log(`📋 Trying local DB auth for "${staff_id}"`)
    const result = await pool.query('SELECT * FROM users WHERE (staff_id=$1 OR email=$1) AND is_active=true', [staff_id])
    if (!result.rows.length) return res.status(401).json({ error: 'Invalid credentials' })

    const user = result.rows[0]
    const valid = await bcrypt.compare(password, user.password_hash)
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' })

    await pool.query('UPDATE users SET last_login=NOW() WHERE id=$1', [user.id])
    const token = jwt.sign(
      { id: user.id, staff_id: user.staff_id, name: user.name, role: user.role, email: user.email },
      JWT_SECRET,
      { expiresIn: '12h' }
    )
    res.json({ token, user: { id: user.id, staff_id: user.staff_id, name: user.name, full_name: user.name, role: user.role, email: user.email, department: user.department }, auth_source: 'local' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.post('/auth/change-password', authenticate, async (req, res) => {
  try {
    const { current_password, new_password } = req.body
    const result = await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id])
    const user = result.rows[0]
    const valid = await bcrypt.compare(current_password, user.password_hash)
    if (!valid) return res.status(400).json({ error: 'Current password incorrect' })
    const hash = await bcrypt.hash(new_password, 10)
    await pool.query('UPDATE users SET password_hash=$1, updated_at=NOW() WHERE id=$2', [hash, req.user.id])
    res.json({ message: 'Password changed successfully' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// GET current user (used by frontend on page load)
app.get('/auth/me', authenticate, (req, res) => {
  res.json({ ...req.user, full_name: req.user.full_name || req.user.name })
})

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }))

// ═══════════════════════════════════════════════════════════════
// TICKET ROUTES
// ═══════════════════════════════════════════════════════════════

// TCS works as a shared team queue: any TCS user can access a ticket
// that is assigned to ANY user with the 'tcs' role.
async function assignedToTcs(userId) {
  if (!userId) return false
  const r = await pool.query(`SELECT 1 FROM users WHERE id=$1 AND role='tcs'`, [userId])
  return r.rows.length > 0
}

// GET tickets — role-filtered
app.get('/tickets', authenticate, async (req, res) => {
  try {
    const { status, priority, category_id, assigned_to, search, page = 1, limit = 20 } = req.query
    const offset = (page - 1) * limit
    let where = []
    let params = []
    let i = 1

    // Role-based filtering
    if (req.user.role === 'staff') {
      where.push(`(t.created_by = $${i} OR EXISTS (SELECT 1 FROM ticket_watchers w WHERE w.ticket_id = t.id AND w.user_id = $${i}))`)
      params.push(req.user.id); i++
    } else if (req.user.role === 'tcs') {
      where.push(`t.assigned_to IN (SELECT id FROM users WHERE role='tcs')`)
    }
    // it_officer, intern, admin see all

    if (status)      { where.push(`t.status = $${i++}`);       params.push(status) }
    if (priority)    { where.push(`t.priority = $${i++}`);     params.push(priority) }
    if (category_id) { where.push(`t.category_id = $${i++}`);  params.push(category_id) }
    if (assigned_to) { where.push(`t.assigned_to = $${i++}`);  params.push(assigned_to) }
    if (search)      { where.push(`(t.title ILIKE $${i++} OR t.id ILIKE $${i++})`); params.push(`%${search}%`, `%${search}%`) }

    const whereStr = where.length ? 'WHERE ' + where.join(' AND ') : ''

    const countRes = await pool.query(
      `SELECT COUNT(*) FROM tickets t ${whereStr}`, params
    )

    const result = await pool.query(
      `SELECT t.*, 
        tc.name AS category_name, tc.icon AS category_icon,
        u1.name AS created_by_name, u1.name AS creator_name, u1.department AS created_by_dept,
        u2.name AS assigned_to_name, u2.name AS assignee_name, u2.role AS assigned_to_role,
        sr.rating AS satisfaction_rating
       FROM tickets t
       LEFT JOIN ticket_categories tc ON t.category_id = tc.id
       LEFT JOIN users u1 ON t.created_by = u1.id
       LEFT JOIN users u2 ON t.assigned_to = u2.id
       LEFT JOIN satisfaction_ratings sr ON sr.ticket_id = t.id
       ${whereStr}
       ORDER BY t.created_at DESC
       LIMIT $${i} OFFSET $${i+1}`,
      [...params, limit, offset]
    )

    res.json({ tickets: result.rows, total: parseInt(countRes.rows[0].count), page: parseInt(page), limit: parseInt(limit) })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// GET single ticket
app.get('/tickets/:id', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT t.*,
        tc.name AS category_name, tc.icon AS category_icon,
        u1.name AS created_by_name, u1.name AS creator_name, u1.email AS created_by_email,
        u1.department AS created_by_dept, u1.staff_id AS created_by_staff_id,
        u2.name AS assigned_to_name, u2.name AS assignee_name, u2.role AS assigned_to_role,
        sr.rating AS satisfaction_rating, sr.comment AS rating_comment,
        u3.name AS raised_by_name
       FROM tickets t
       LEFT JOIN ticket_categories tc ON t.category_id = tc.id
       LEFT JOIN users u1 ON t.created_by = u1.id
       LEFT JOIN users u2 ON t.assigned_to = u2.id
       LEFT JOIN users u3 ON t.raised_by = u3.id
       LEFT JOIN satisfaction_ratings sr ON sr.ticket_id = t.id
       WHERE t.id = $1`,
      [req.params.id]
    )
    if (!result.rows.length) return res.status(404).json({ error: 'Ticket not found' })

    const ticket = result.rows[0]

    // Access control (requester, or someone IT looped in)
    if (req.user.role === 'staff' && !(await staffCanView(ticket, req.user.id)))
      return res.status(403).json({ error: 'Access denied' })
    if (req.user.role === 'tcs' && ticket.assigned_to_role !== 'tcs')
      return res.status(403).json({ error: 'Access denied' })

    // People looped in on this ticket
    const watchersQ = await pool.query(
      `SELECT w.user_id, w.note, w.created_at, u.name, u.role, u.department, ab.name AS added_by_name
       FROM ticket_watchers w JOIN users u ON u.id = w.user_id LEFT JOIN users ab ON ab.id = w.added_by
       WHERE w.ticket_id = $1 ORDER BY w.created_at`, [ticket.id])
    const watchers = watchersQ.rows

    // Get comments (staff can't see internal notes)
    const commentsQ = req.user.role === 'staff'
      ? `SELECT tc.*, u.name AS user_name, u.role AS user_role
         FROM ticket_comments tc LEFT JOIN users u ON tc.user_id = u.id
         WHERE tc.ticket_id=$1 AND tc.is_internal=false ORDER BY tc.created_at ASC`
      : `SELECT tc.*, u.name AS user_name, u.role AS user_role
         FROM ticket_comments tc LEFT JOIN users u ON tc.user_id = u.id
         WHERE tc.ticket_id=$1 ORDER BY tc.created_at ASC`

    const commentsRaw = await pool.query(commentsQ, [req.params.id])

    // Get attachments (both ticket-level and comment-level)
    const attachments = await pool.query(
      `SELECT ta.*, u.name AS uploaded_by_name
       FROM ticket_attachments ta LEFT JOIN users u ON ta.uploaded_by = u.id
       WHERE ta.ticket_id=$1 ORDER BY ta.created_at ASC`,
      [req.params.id]
    )

    // Attach per-comment images to each comment object
    const commentAttachMap = {}
    for (const a of attachments.rows) {
      if (a.comment_id) {
        if (!commentAttachMap[a.comment_id]) commentAttachMap[a.comment_id] = []
        commentAttachMap[a.comment_id].push(a)
      }
    }
    const comments = commentsRaw.rows.map(c => ({ ...c, message: c.comment, commenter_name: c.display_name || c.user_name, commenter_role: c.user_role, attachments: commentAttachMap[c.id] || [] }))
    const ticketAttachments = attachments.rows.filter(a => !a.comment_id)

    res.json({ ...ticket, watchers, comments, attachments: ticketAttachments })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// POST create ticket
app.post('/tickets', authenticate, async (req, res) => {
  try {
    const { title, description, category_id, priority = 'Medium', asset_tag, on_behalf_of } = req.body
    if (!title || !description) return res.status(400).json({ error: 'Title and description required' })

    // Admin / IT can log a ticket on behalf of another user. That user becomes the ticket
    // owner (sees it under their tickets, gets the emails, can comment); the person who
    // actually logged it is kept in raised_by.
    let ownerId = req.user.id
    let raisedBy = null
    if (on_behalf_of !== undefined && on_behalf_of !== null && on_behalf_of !== '') {
      if (!['admin', 'it_officer', 'intern'].includes(req.user.role))
        return res.status(403).json({ error: 'Only IT staff can create a ticket on behalf of a user' })
      const targetId = parseInt(on_behalf_of, 10)
      if (Number.isNaN(targetId)) return res.status(400).json({ error: 'Invalid user selected' })
      if (targetId !== req.user.id) {
        const target = await pool.query('SELECT id FROM users WHERE id=$1 AND is_active=true', [targetId])
        if (!target.rows.length) return res.status(400).json({ error: 'Selected user not found or inactive' })
        ownerId = targetId
        raisedBy = req.user.id
      }
    }

    const ticketId = await generateTicketId()
    const sla = await calcSLA(priority)

    const result = await pool.query(
      `INSERT INTO tickets (id, title, description, category_id, priority, status, created_by, raised_by, asset_tag, sla_response_due, sla_resolution_due)
       VALUES ($1,$2,$3,$4,$5,'Open',$6,$7,$8,$9,$10) RETURNING *`,
      [ticketId, title, description, category_id || null, priority, ownerId, raisedBy, asset_tag || null, sla.response, sla.resolution]
    )

    const ticket = result.rows[0]

    // Audit (user_id = who actually did it)
    await pool.query(
      `INSERT INTO helpdesk_audit (ticket_id, user_id, action, new_value) VALUES ($1,$2,'ticket_created',$3)`,
      [ticketId, req.user.id, JSON.stringify(raisedBy ? { title, priority, on_behalf_of: ownerId } : { title, priority })]
    )

    // Ticket owner (the user the ticket is for)
    const userRes = await pool.query('SELECT * FROM users WHERE id=$1', [ownerId])
    const user = userRes.rows[0]

    // Email to the owner - a dedicated "logged on your behalf" message when IT raised it
    const createdTpl = emailTemplates.ticketCreated(ticket, user)
    const tpl = raisedBy ? emailTemplates.ticketRaisedForYou(ticket, user, req.user.name) : createdTpl
    if (user.email) sendEmail(user.email, tpl.subject, tpl.html)
    if (raisedBy) console.log(`📧 Ticket ${ticket.id} logged by ${req.user.name} on behalf of ${user.name} (${user.email || 'no email on file'})`)

    // Email to IT Officer
    const itRes = await pool.query(`SELECT * FROM users WHERE role='it_officer' AND is_active=true`)
    for (const it of itRes.rows) {
      if (it.email) sendEmail(it.email, `[NEW] ${ticket.id}: ${ticket.title}`, createdTpl.html)
    }

    res.status(201).json(ticket)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// PUT update ticket (IT team only)
app.put('/tickets/:id', authenticate, requireITOrTCS, async (req, res) => {
  try {
    // TCS may only change status + resolution note (enforced here, not just in the UI)
    const tcsUser = req.user.role === 'tcs'
    const { status, resolution_note } = req.body
    const priority    = tcsUser ? undefined : req.body.priority
    const assigned_to = tcsUser ? undefined : req.body.assigned_to
    const category_id = tcsUser ? undefined : req.body.category_id
    const prev = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!prev.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const old = prev.rows[0]

    // TCS can only update tickets assigned to them
    if (req.user.role === 'tcs' && !(await assignedToTcs(old.assigned_to)))
      return res.status(403).json({ error: 'Access denied' })

    // Intern can only update assigned tickets
    if (req.user.role === 'intern' && old.assigned_to !== req.user.id)
      return res.status(403).json({ error: 'You can only update tickets assigned to you' })

    const updates = {}
    if (status && status !== old.status) updates.status = status
    if (priority && priority !== old.priority) updates.priority = priority
    // Empty string from the form means "Unassigned" -> NULL (integer column)
    if (assigned_to !== undefined) {
      const newAssignee = (assigned_to === '' || assigned_to === null) ? null : parseInt(assigned_to, 10)
      if (newAssignee !== old.assigned_to) updates.assigned_to = newAssignee
    }
    if (category_id !== undefined && category_id !== '' && category_id !== null) {
      const newCat = parseInt(category_id, 10)
      if (!Number.isNaN(newCat) && newCat !== old.category_id) updates.category_id = newCat
    }
    if (resolution_note) updates.resolution_note = resolution_note

    // Set timestamps
    if (status === 'In Progress' && !old.first_response_at) updates.first_response_at = 'NOW()'
    if (status === 'Resolved') { updates.resolved_at = 'NOW()'; updates.sla_resolution_met = old.sla_resolution_due ? (new Date() <= new Date(old.sla_resolution_due) ? '__TRUE__' : '__FALSE__') : '__FALSE__' }
    if (status === 'Closed') updates.closed_at = 'NOW()'
    // Re-open: a Resolved/Closed ticket moved back to an active status
    if (status && status !== old.status && ['Resolved', 'Closed'].includes(old.status) && !['Resolved', 'Closed'].includes(status)) {
      updates.reopen_count = (old.reopen_count || 0) + 1
      updates.last_reopened_at = 'NOW()'
    }

    if (!Object.keys(updates).length) return res.json(old)

    // Build dynamic update
    const setClauses = []
    const vals = []
    let idx = 1
    for (const [k, v] of Object.entries(updates)) {
      if (v === 'NOW()' || (typeof v === 'string' && v.startsWith('NOW()'))) {
        setClauses.push(`${k} = NOW()`)
      } else if (v === '__TRUE__') {
        setClauses.push(`${k} = TRUE`)
      } else if (v === '__FALSE__') {
        setClauses.push(`${k} = FALSE`)
      } else {
        setClauses.push(`${k} = $${idx++}`)
        vals.push(v)
      }
    }
    setClauses.push('updated_at = NOW()')
    vals.push(req.params.id)

    const result = await pool.query(
      `UPDATE tickets SET ${setClauses.join(',')} WHERE id=$${idx} RETURNING *`,
      vals
    )

    const ticket = result.rows[0]

    // Audit
    await pool.query(
      `INSERT INTO helpdesk_audit (ticket_id, user_id, action, old_value, new_value) VALUES ($1,$2,'ticket_updated',$3,$4)`,
      [req.params.id, req.user.id, JSON.stringify(updates), JSON.stringify(ticket)]
    )

    // Email notifications
    const submitterRes = await pool.query('SELECT * FROM users WHERE id=$1', [ticket.created_by])
    const submitter = submitterRes.rows[0]

    if (updates.status && submitter?.email) {
      if (updates.status === 'Resolved') {
        const tpl = emailTemplates.ticketResolved(ticket, submitter)
        sendEmail(submitter.email, tpl.subject, tpl.html)
      } else {
        const tpl = emailTemplates.statusChanged(ticket, submitter, old.status, updates.status)
        sendEmail(submitter.email, tpl.subject, tpl.html)
      }
    }

    if (updates.status) {
      try {
        const wr = await pool.query(
          `SELECT u.* FROM ticket_watchers w JOIN users u ON u.id = w.user_id
           WHERE w.ticket_id = $1 AND u.is_active = true AND u.id <> $2 AND u.id <> $3`, [ticket.id, req.user.id, ticket.created_by])
        for (const w of wr.rows) {
          if (!w.email) continue
          const tpl = emailTemplates.watcherActivity(ticket, w, `The ticket status changed from <strong>${old.status}</strong> to <strong>${updates.status}</strong>.`)
          sendEmail(w.email, tpl.subject, tpl.html)
        }
      } catch (e) { console.error('watcher status email error:', e.message) }
    }

    if (updates.assigned_to && updates.assigned_to !== old.assigned_to) {
      const assigneeRes = await pool.query('SELECT * FROM users WHERE id=$1', [updates.assigned_to])
      const assignee = assigneeRes.rows[0]
      if (submitter?.email && assignee) {
        const tpl = emailTemplates.ticketAssigned(ticket, assignee, submitter)
        sendEmail(submitter.email, tpl.subject, tpl.html)
      }
      // Notify the new assignee too (skip if they assigned it to themselves)
      if (assignee?.email && assignee.id !== req.user.id) {
        const tpl2 = emailTemplates.ticketAssignedToYou(ticket, assignee, submitter, req.user.name)
        sendEmail(assignee.email, tpl2.subject, tpl2.html)
        console.log(`📧 Assignment email queued for ${assignee.email} (${ticket.id})`)
      }
    }

    res.json(ticket)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Loop in: extra people who can follow a ticket ───────────────
async function staffCanView(ticket, userId) {
  if (ticket.created_by === userId) return true
  const r = await pool.query('SELECT 1 FROM ticket_watchers WHERE ticket_id=$1 AND user_id=$2', [ticket.id, userId])
  return r.rows.length > 0
}

// people who can still be looped in on this ticket
app.get('/tickets/:id/loopable', authenticate, requireIT, async (req, res) => {
  try {
    const t = await pool.query('SELECT id, created_by FROM tickets WHERE id=$1', [req.params.id])
    if (!t.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const r = await pool.query(
      `SELECT id, name, staff_id, department, role FROM users
       WHERE is_active = true AND role IN ('staff','admin','it_officer','intern')
         AND id <> $2 AND id <> $3
         AND id NOT IN (SELECT user_id FROM ticket_watchers WHERE ticket_id = $1)
       ORDER BY name`, [req.params.id, t.rows[0].created_by, req.user.id])
    res.json(r.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.post('/tickets/:id/watchers', authenticate, requireIT, async (req, res) => {
  try {
    const userId = parseInt(req.body.user_id, 10)
    if (Number.isNaN(userId)) return res.status(400).json({ error: 'Choose a person to loop in' })
    const note = String(req.body.note || '').trim().slice(0, 500) || null
    const t = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!t.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const ticket = t.rows[0]
    const u = await pool.query('SELECT * FROM users WHERE id=$1 AND is_active=true', [userId])
    if (!u.rows.length) return res.status(404).json({ error: 'User not found or inactive' })
    const person = u.rows[0]
    if (person.role === 'tcs')
      return res.status(400).json({ error: 'TCS works from the assigned ticket queue. Assign the ticket to TCS instead of looping them in.' })
    if (person.id === ticket.created_by)
      return res.status(400).json({ error: 'That person is already the requester of this ticket' })
    const ins = await pool.query(
      `INSERT INTO ticket_watchers (ticket_id, user_id, added_by, note) VALUES ($1,$2,$3,$4)
       ON CONFLICT (ticket_id, user_id) DO NOTHING RETURNING id`, [ticket.id, userId, req.user.id, note])
    if (!ins.rows.length) return res.status(409).json({ error: `${person.name} is already looped in` })
    await pool.query(
      `INSERT INTO helpdesk_audit (ticket_id, user_id, action, new_value) VALUES ($1,$2,'watcher_added',$3)`,
      [ticket.id, req.user.id, JSON.stringify({ user_id: userId, name: person.name })])
    if (person.email) {
      const tpl = emailTemplates.loopedIn(ticket, person, req.user.name, note)
      sendEmail(person.email, tpl.subject, tpl.html)
    } else console.log(`⚠️ ${person.name} looped in on ${ticket.id} but has no email on file`)
    res.status(201).json({ message: 'Looped in', emailed: !!person.email })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.delete('/tickets/:id/watchers/:userId', authenticate, requireIT, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM ticket_watchers WHERE ticket_id=$1 AND user_id=$2 RETURNING user_id',
      [req.params.id, parseInt(req.params.userId, 10)])
    if (!r.rows.length) return res.status(404).json({ error: 'That person is not looped in' })
    await pool.query(
      `INSERT INTO helpdesk_audit (ticket_id, user_id, action, old_value) VALUES ($1,$2,'watcher_removed',$3)`,
      [req.params.id, req.user.id, JSON.stringify({ user_id: r.rows[0].user_id })])
    res.json({ message: 'Removed' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Comments ──────────────────────────────────────────────────

// Users who can be @mentioned on a ticket (includes the viewer so their own name highlights)
async function mentionableFor(ticket, user, internal) {
  const staffViewer = user.role === 'staff'
  const conds = [staffViewer ? `role IN ('admin','it_officer','intern')` : `role IN ('admin','it_officer','intern','tcs')`, 'id=$1']
  const params = [user.id]
  if (!staffViewer && !internal) { conds.push('id=$2'); params.push(ticket.created_by); conds.push('id IN (SELECT user_id FROM ticket_watchers WHERE ticket_id=$3)'); params.push(ticket.id) }
  const r = await pool.query(
    `SELECT id, name, email, role FROM users WHERE is_active=true AND (${conds.join(' OR ')}) ORDER BY name`, params)
  return r.rows
}

app.get('/tickets/:id/mentionable', authenticate, async (req, res) => {
  try {
    const t = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!t.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const ticket = t.rows[0]
    if (req.user.role === 'staff' && !(await staffCanView(ticket, req.user.id)))
      return res.status(403).json({ error: 'Access denied' })
    if (req.user.role === 'tcs' && !(await assignedToTcs(ticket.assigned_to)))
      return res.status(403).json({ error: 'Access denied' })
    const list = await mentionableFor(ticket, req.user, false)
    res.json(list.map(u => ({ id: u.id, name: u.name, role: u.role })))
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.post('/tickets/:id/comments', authenticate, upload.array('files', 5), async (req, res) => {
  try {
    const { comment, message } = req.body
    const commentText = comment || message || ''
    let is_internal = req.body.is_internal === true || req.body.is_internal === 'true'
    if (!commentText.trim() && !(req.files && req.files.length)) return res.status(400).json({ error: 'Comment or file required' })

    // Access check
    const ticketRes = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!ticketRes.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const ticket = ticketRes.rows[0]

    if (req.user.role === 'staff' && !(await staffCanView(ticket, req.user.id)))
      return res.status(403).json({ error: 'Access denied' })
    if (req.user.role === 'tcs' && !(await assignedToTcs(ticket.assigned_to)))
      return res.status(403).json({ error: 'Access denied' })

    // TCS comments shown as "TCS Support"
    const displayName = req.user.role === 'tcs' ? 'TCS Support' : req.user.name

    // Reply to a specific comment (must be on this ticket and visible to the replier)
    let parent = null
    const rt = parseInt(req.body.reply_to, 10)
    if (Number.isInteger(rt)) {
      const p = await pool.query('SELECT * FROM ticket_comments WHERE id=$1 AND ticket_id=$2', [rt, req.params.id])
      if (p.rows.length && !(p.rows[0].is_internal && req.user.role === 'staff')) parent = p.rows[0]
    }
    if (parent && parent.is_internal) is_internal = true   // replies to internal notes stay internal

    const result = await pool.query(
      `INSERT INTO ticket_comments (ticket_id, user_id, comment, is_internal, display_name, reply_to_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.params.id, req.user.id, commentText, is_internal && ['it_officer','intern','admin'].includes(req.user.role), displayName, parent ? parent.id : null]
    )
    const newComment = result.rows[0]

    // Save any files linked to this comment
    const savedFiles = []
    for (const file of (req.files || [])) {
      const fRes = await pool.query(
        `INSERT INTO ticket_attachments (ticket_id, comment_id, original_name, stored_name, file_path, file_size, mime_type, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [req.params.id, newComment.id, file.originalname, file.filename, `/uploads/${file.filename}`, file.size, file.mimetype, req.user.id]
      )
      savedFiles.push(fRes.rows[0])
    }

    // Mark first response
    if (!ticket.first_response_at && req.user.role !== 'staff') {
      await pool.query(`UPDATE tickets SET first_response_at=NOW(), sla_response_met=(NOW() <= sla_response_due) WHERE id=$1`, [req.params.id])
    }

    // Email notification (non-internal comments notify the submitter)
    if (!is_internal || req.user.role === 'staff') {
      const submitterRes = await pool.query('SELECT * FROM users WHERE id=$1', [ticket.created_by])
      const submitter = submitterRes.rows[0]
      if (submitter?.email && submitter.id !== req.user.id) {
        const tpl = emailTemplates.commentAdded(ticket, submitter, displayName)
        sendEmail(submitter.email, tpl.subject, tpl.html)
      }
      // Looped-in people follow the conversation too
      try {
        const wr = await pool.query(
          `SELECT u.* FROM ticket_watchers w JOIN users u ON u.id = w.user_id
           WHERE w.ticket_id = $1 AND u.is_active = true AND u.id <> $2 AND u.id <> $3`, [ticket.id, req.user.id, ticket.created_by])
        for (const w of wr.rows) {
          if (!w.email) continue
          const tpl = emailTemplates.watcherActivity(ticket, w, `<strong>${displayName}</strong> added a comment.`)
          sendEmail(w.email, tpl.subject, tpl.html)
        }
      } catch (e) { console.error('watcher email error:', e.message) }
      // Notify IT Officer when staff comments
      if (req.user.role === 'staff') {
        const itRes = await pool.query(`SELECT * FROM users WHERE role='it_officer' AND is_active=true`)
        for (const it of itRes.rows) {
          if (it.email) sendEmail(it.email, `[REPLY] ${ticket.id}: ${req.user.name} replied`, `<p>${displayName} commented on ${ticket.id}: ${commentText}</p>`)
        }
      }
    }

    // @mentions: email each mentioned user (validated against who may be mentioned here)
    try {
      let ids = []
      try { ids = JSON.parse(req.body.mentions || '[]') } catch (_) { ids = [] }
      ids = (Array.isArray(ids) ? ids : []).map(Number).filter(n => Number.isInteger(n) && n !== req.user.id)
      if (ids.length) {
        const allowed = await mentionableFor(ticket, req.user, newComment.is_internal)
        const alreadyEmailed = (!newComment.is_internal && ticket.created_by !== req.user.id) ? [ticket.created_by] : []
        for (const u of allowed) {
          if (!ids.includes(u.id) || alreadyEmailed.includes(u.id) || !u.email) continue
          const tpl = emailTemplates.mentionedInComment(ticket, u, displayName, commentText, newComment.is_internal)
          sendEmail(u.email, tpl.subject, tpl.html)
        }
      }
    } catch (e) { console.error('mention email error:', e.message) }

    // Notify the author of the comment being replied to
    try {
      if (parent && parent.user_id && parent.user_id !== req.user.id) {
        let mentionedIds = []
        try { mentionedIds = (JSON.parse(req.body.mentions || '[]') || []).map(Number) } catch (_) {}
        const submitterAlreadyEmailed = !newComment.is_internal && parent.user_id === ticket.created_by
        if (!submitterAlreadyEmailed && !mentionedIds.includes(parent.user_id)) {
          const au = await pool.query('SELECT * FROM users WHERE id=$1 AND is_active=true', [parent.user_id])
          const author = au.rows[0]
          const okToEmail = author && author.email && (!newComment.is_internal || ['admin','it_officer','intern','tcs'].includes(author.role))
          if (okToEmail) {
            const tpl = emailTemplates.repliedToYou(ticket, author, displayName, commentText, parent.comment)
            sendEmail(author.email, tpl.subject, tpl.html)
          }
        }
      }
    } catch (e) { console.error('reply email error:', e.message) }

    res.status(201).json({ ...newComment, attachments: savedFiles })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Attachments ───────────────────────────────────────────────

app.post('/tickets/:id/attachments', authenticate, upload.array('files', 5), async (req, res) => {
  try {
    const ticketRes = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!ticketRes.rows.length) return res.status(404).json({ error: 'Ticket not found' })

    const saved = []
    for (const file of (req.files || [])) {
      const result = await pool.query(
        `INSERT INTO ticket_attachments (ticket_id, original_name, stored_name, file_path, file_size, mime_type, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.params.id, file.originalname, file.filename, `/uploads/${file.filename}`, file.size, file.mimetype, req.user.id]
      )
      saved.push(result.rows[0])
    }
    res.status(201).json(saved)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Download / view a single attachment (authenticated) ───────

app.get('/tickets/:id/attachments/:attachId', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM ticket_attachments WHERE id=$1 AND ticket_id=$2`,
      [req.params.attachId, req.params.id]
    )
    if (!result.rows.length) return res.status(404).json({ error: 'Attachment not found' })
    const att = result.rows[0]
    const filePath = path.join(__dirname, 'uploads', att.stored_name)
    res.setHeader('Content-Type', att.mime_type || 'application/octet-stream')
    res.setHeader('Content-Disposition', `inline; filename="${att.original_name}"`)
    res.sendFile(filePath)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Satisfaction Rating ───────────────────────────────────────

app.post('/tickets/:id/rating', authenticate, async (req, res) => {
  try {
    const { rating, comment } = req.body
    if (!rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be 1-5' })

    const ticketRes = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])
    if (!ticketRes.rows.length) return res.status(404).json({ error: 'Ticket not found' })
    const ticket = ticketRes.rows[0]

    if (ticket.created_by !== req.user.id) return res.status(403).json({ error: 'Access denied' })
    if (!['Resolved','Closed'].includes(ticket.status)) return res.status(400).json({ error: 'Can only rate resolved tickets' })

    await pool.query(
      `INSERT INTO satisfaction_ratings (ticket_id, rating, comment, rated_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (ticket_id) DO UPDATE SET rating=$2, comment=$3, rated_at=NOW()`,
      [req.params.id, rating, comment || null, req.user.id]
    )

    // Auto-close if resolved
    if (ticket.status === 'Resolved') {
      await pool.query(`UPDATE tickets SET status='Closed', closed_at=NOW() WHERE id=$1`, [req.params.id])
    }

    res.json({ message: 'Rating submitted' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ═══════════════════════════════════════════════════════════════
// CATEGORIES & SLA
// ═══════════════════════════════════════════════════════════════

app.get('/categories', authenticate, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM ticket_categories WHERE is_active=true ORDER BY sort_order')
    res.json(result.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Category management (admin + IT officer) ─────────────────
const requireCatManager = (req, res, next) => {
  if (!['it_officer', 'admin'].includes(req.user.role))
    return res.status(403).json({ error: 'Only the IT Officer or Admin can manage categories' })
  next()
}
const cleanIcon = v => Array.from(String(v || '').trim()).slice(0, 6).join('') || '📁'

// all categories (including hidden) with ticket counts
app.get('/categories/manage', authenticate, requireCatManager, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT c.*, (SELECT COUNT(*) FROM tickets t WHERE t.category_id = c.id)::int AS ticket_count
       FROM ticket_categories c ORDER BY c.sort_order, c.id`)
    res.json(r.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.post('/categories', authenticate, requireCatManager, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim()
    const description = String(req.body.description || '').trim().slice(0, 255)
    if (!name) return res.status(400).json({ error: 'Category name is required' })
    if (name.length > 100) return res.status(400).json({ error: 'Category name is too long (max 100)' })
    const dup = await pool.query('SELECT 1 FROM ticket_categories WHERE lower(name) = lower($1)', [name])
    if (dup.rows.length) return res.status(409).json({ error: 'A category with this name already exists' })
    const r = await pool.query(
      `INSERT INTO ticket_categories (name, icon, description, is_active, sort_order)
       VALUES ($1, $2, $3, true, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM ticket_categories)) RETURNING *`,
      [name, cleanIcon(req.body.icon), description || null])
    res.status(201).json(r.rows[0])
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.put('/categories/:id', authenticate, requireCatManager, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10)
    const cur = await pool.query('SELECT * FROM ticket_categories WHERE id = $1', [id])
    if (!cur.rows.length) return res.status(404).json({ error: 'Category not found' })
    const c = cur.rows[0]
    const name = req.body.name !== undefined ? String(req.body.name).trim() : c.name
    if (!name) return res.status(400).json({ error: 'Category name is required' })
    if (name.length > 100) return res.status(400).json({ error: 'Category name is too long (max 100)' })
    const dup = await pool.query('SELECT 1 FROM ticket_categories WHERE lower(name) = lower($1) AND id <> $2', [name, id])
    if (dup.rows.length) return res.status(409).json({ error: 'A category with this name already exists' })
    const icon = req.body.icon !== undefined ? cleanIcon(req.body.icon) : c.icon
    const description = req.body.description !== undefined ? (String(req.body.description).trim().slice(0, 255) || null) : c.description
    const is_active = req.body.is_active !== undefined ? !!req.body.is_active : c.is_active
    const r = await pool.query(
      'UPDATE ticket_categories SET name=$1, icon=$2, description=$3, is_active=$4 WHERE id=$5 RETURNING *',
      [name, icon, description, is_active, id])
    res.json(r.rows[0])
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// move a category up or down in the list shown to users
app.post('/categories/:id/move', authenticate, requireCatManager, async (req, res) => {
  const client = await pool.connect()
  try {
    const id = parseInt(req.params.id, 10)
    const dir = req.body.direction === 'up' ? -1 : 1
    await client.query('BEGIN')
    const all = (await client.query('SELECT id FROM ticket_categories ORDER BY sort_order, id')).rows.map(r => r.id)
    const i = all.indexOf(id), j = i + dir
    if (i === -1) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Category not found' }) }
    if (j >= 0 && j < all.length) {
      ;[all[i], all[j]] = [all[j], all[i]]
      for (let k = 0; k < all.length; k++)
        await client.query('UPDATE ticket_categories SET sort_order=$1 WHERE id=$2', [k + 1, all[k]])
    }
    await client.query('COMMIT')
    res.json({ message: 'Moved' })
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    res.status(500).json({ error: err.message })
  } finally { client.release() }
})

// delete only when no ticket uses it (otherwise hide it)
app.delete('/categories/:id', authenticate, requireCatManager, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10)
    const used = await pool.query('SELECT COUNT(*)::int AS n FROM tickets WHERE category_id = $1', [id])
    if (used.rows[0].n > 0)
      return res.status(409).json({ error: `This category is used by ${used.rows[0].n} ticket(s). Hide it instead of deleting.` })
    await pool.query('DELETE FROM ticket_categories WHERE id = $1', [id])
    res.json({ message: 'Deleted' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.get('/sla', authenticate, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM sla_settings ORDER BY response_hours')
    res.json(result.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.put('/sla/:priority', authenticate, requireIT, async (req, res) => {
  try {
    const { response_hours, resolution_hours } = req.body
    const result = await pool.query(
      `UPDATE sla_settings SET response_hours=$1, resolution_hours=$2 WHERE priority=$3 RETURNING *`,
      [response_hours, resolution_hours, req.params.priority]
    )
    res.json(result.rows[0])
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ═══════════════════════════════════════════════════════════════
// USERS (Admin / IT Officer)
// ═══════════════════════════════════════════════════════════════

app.get('/users', authenticate, requireIT, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, staff_id, name, name AS full_name, email, department, department AS branch, role, is_active, last_login, created_at FROM users ORDER BY name`
    )
    res.json(result.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.get('/users/it-team', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, name AS full_name, role, staff_id FROM users WHERE role IN ('it_officer','intern','tcs') AND is_active=true ORDER BY name`
    )
    res.json(result.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.post('/users', authenticate, requireIT, async (req, res) => {
  try {
    const { staff_id, email, role, password } = req.body
    const name = req.body.name || req.body.full_name
    const department = req.body.department || req.body.branch
    if (!staff_id || !name || !password) return res.status(400).json({ error: 'Staff ID, name and password required' })
    const hash = await bcrypt.hash(password, 10)
    const result = await pool.query(
      `INSERT INTO users (staff_id, name, email, department, role, password_hash, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id, staff_id, name, email, department, role`,
      [staff_id, name, email || null, department || null, role || 'staff', hash]
    )
    res.status(201).json(result.rows[0])
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Staff ID already exists' })
    res.status(500).json({ error: err.message })
  }
})

app.put('/users/:id', authenticate, requireIT, async (req, res) => {
  try {
    // Frontend sends full_name/branch; accept both naming styles.
    // Anything not sent keeps its current value (COALESCE) - never writes NULL over name/is_active.
    const b = req.body
    const name = (b.name ?? b.full_name) || null
    const department = (b.department ?? b.branch) || null
    const email = b.email === undefined ? null : (b.email || null)
    const role = b.role || null
    const is_active = typeof b.is_active === 'boolean' ? b.is_active : null
    const password = b.password
    let hash = null
    if (password) hash = await bcrypt.hash(password, 10)

    const result = await pool.query(
      `UPDATE users SET name=COALESCE($1,name), email=COALESCE($2,email), department=COALESCE($3,department),
       role=COALESCE($4,role), is_active=COALESCE($5,is_active),
       ${hash ? 'password_hash=$7,' : ''} updated_at=NOW()
       WHERE id=$6 RETURNING id, staff_id, name, name AS full_name, email, department, department AS branch, role, is_active`,
      hash ? [name, email, department, role, is_active, req.params.id, hash] : [name, email, department, role, is_active, req.params.id]
    )
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' })
    res.json(result.rows[0])
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ═══════════════════════════════════════════════════════════════
// REPORTS & DASHBOARD
// ═══════════════════════════════════════════════════════════════

app.get('/dashboard/stats', authenticate, async (req, res) => {
  try {
    let ticketFilter = ''
    const params = []
    if (req.user.role === 'staff') { ticketFilter = 'WHERE created_by=$1'; params.push(req.user.id) }
    else if (req.user.role === 'tcs') { ticketFilter = `WHERE assigned_to IN (SELECT id FROM users WHERE role='tcs')` }

    const stats = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status='Open') AS open,
        COUNT(*) FILTER (WHERE status='In Progress') AS in_progress,
        COUNT(*) FILTER (WHERE status='Resolved') AS resolved,
        COUNT(*) FILTER (WHERE status='Closed') AS closed,
        COUNT(*) FILTER (WHERE status NOT IN ('Closed') AND sla_resolution_due < NOW()) AS sla_breached,
        COUNT(*) FILTER (WHERE status NOT IN ('Resolved','Closed') AND sla_resolution_due < NOW()) AS overdue,
        COUNT(*) FILTER (WHERE resolved_at IS NOT NULL
          AND (resolved_at AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Nairobi')::date = (NOW() AT TIME ZONE 'Africa/Nairobi')::date) AS resolved_today,
        ROUND((AVG(EXTRACT(EPOCH FROM (resolved_at - created_at))/3600) FILTER (WHERE resolved_at IS NOT NULL))::numeric, 1) AS avg_resolution_hours,
        COUNT(*) FILTER (WHERE assigned_to IS NULL AND status NOT IN ('Resolved','Closed')) AS unassigned,
        COUNT(*) AS total
      FROM tickets ${ticketFilter}
    `, params)

    const byPriority = await pool.query(`
      SELECT priority, COUNT(*) as count FROM tickets ${ticketFilter}
      GROUP BY priority ORDER BY priority
    `, params)

    const byCategory = await pool.query(`
      SELECT tc.name, tc.icon, COUNT(t.id) as count
      FROM tickets t
      JOIN ticket_categories tc ON t.category_id = tc.id
      ${ticketFilter}
      GROUP BY tc.name, tc.icon ORDER BY count DESC
    `, params)

    const recentTickets = await pool.query(`
      SELECT t.id, t.title, t.status, t.priority, t.created_at,
             u.name AS created_by_name, tc.name AS category_name
      FROM tickets t
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN ticket_categories tc ON t.category_id = tc.id
      ${ticketFilter}
      ORDER BY t.created_at DESC LIMIT 10
    `, params)

    const avgRating = await pool.query(
      `SELECT ROUND(AVG(rating)::numeric, 1) AS avg FROM satisfaction_ratings`
    )

    res.json({
      stats: stats.rows[0],
      by_priority: byPriority.rows,
      by_category: byCategory.rows,
      recent: recentTickets.rows,
      avg_rating: avgRating.rows[0].avg
    })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Ticket tracker: created / first response / resolved / re-opened
app.get('/tracker', authenticate, requireITOrTCS, async (req, res) => {
  try {
    const { search, status, reopened, from, to } = req.query
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit, 10) || 20))
    const where = []
    const params = []
    let i = 1
    if (req.user.role === 'tcs') where.push(`t.assigned_to IN (SELECT id FROM users WHERE role='tcs')`)
    if (search) { where.push(`(t.title ILIKE $${i} OR t.id ILIKE $${i})`); params.push(`%${search}%`); i++ }
    if (status) { where.push(`t.status = $${i++}`); params.push(status) }
    if (reopened === 'yes') where.push('COALESCE(t.reopen_count,0) > 0')
    if (reopened === 'no') where.push('COALESCE(t.reopen_count,0) = 0')
    const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')
    // from / to are EAT calendar days; created_at is stored as UTC
    if (isDate(from)) { where.push(`t.created_at >= (($${i}::date)::timestamp AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'UTC'`); params.push(from); i++ }
    if (isDate(to)) { where.push(`t.created_at < ((($${i}::date) + 1)::timestamp AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'UTC'`); params.push(to); i++ }
    const whereStr = where.length ? 'WHERE ' + where.join(' AND ') : ''

    const summary = await pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE COALESCE(t.reopen_count,0) > 0) AS reopened,
              COUNT(t.first_response_at) AS responded,
              COUNT(*) FILTER (WHERE t.status IN ('Resolved','Closed') AND t.resolved_at IS NOT NULL) AS resolved,
              ROUND((AVG(EXTRACT(EPOCH FROM (t.first_response_at - t.created_at))/60))::numeric, 0) AS avg_response_minutes,
              ROUND((AVG(EXTRACT(EPOCH FROM (t.resolved_at - t.created_at))/60)
                     FILTER (WHERE t.status IN ('Resolved','Closed') AND t.resolved_at IS NOT NULL))::numeric, 0) AS avg_resolution_minutes
       FROM tickets t ${whereStr}`, params)

    const rowsRes = await pool.query(
      `SELECT t.id, t.title, t.priority, t.status, t.created_at, t.first_response_at, t.resolved_at, t.closed_at,
              COALESCE(t.reopen_count,0) AS reopen_count, t.last_reopened_at, t.sla_response_due, t.sla_resolution_due,
              u1.name AS creator_name, u2.name AS assignee_name,
              ROUND(EXTRACT(EPOCH FROM (t.first_response_at - t.created_at))/60)::int AS response_minutes,
              ROUND(EXTRACT(EPOCH FROM (t.resolved_at - t.created_at))/60)::int AS resolution_minutes
       FROM tickets t
       LEFT JOIN users u1 ON t.created_by = u1.id
       LEFT JOIN users u2 ON t.assigned_to = u2.id
       ${whereStr}
       ORDER BY t.created_at DESC
       LIMIT $${i} OFFSET $${i + 1}`, [...params, limit, (page - 1) * limit])

    const s = summary.rows[0]
    res.json({ rows: rowsRes.rows, total: parseInt(s.total, 10), page, limit, summary: s })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

app.get('/reports', authenticate, requireIT, async (req, res) => {
  try {
    const { from, to } = req.query
    const dateFilter = from && to ? `AND t.created_at BETWEEN '${from}' AND '${to}'` : ''

    const summary = await pool.query(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status='Closed') AS closed,
        COUNT(*) FILTER (WHERE sla_resolution_met=true) AS sla_met,
        COUNT(*) FILTER (WHERE sla_resolution_met=false AND status='Closed') AS sla_missed,
        ROUND(AVG(EXTRACT(EPOCH FROM (resolved_at - created_at))/3600)::numeric,1) AS avg_resolution_hours
      FROM tickets t WHERE 1=1 ${dateFilter}
    `)

    const byAssignee = await pool.query(`
      SELECT u.name, COUNT(t.id) AS total,
             COUNT(t.id) FILTER (WHERE t.status='Closed') AS closed
      FROM tickets t JOIN users u ON t.assigned_to=u.id
      WHERE 1=1 ${dateFilter}
      GROUP BY u.name ORDER BY total DESC
    `)

    const monthlyTrend = await pool.query(`
      SELECT TO_CHAR(created_at,'YYYY-MM') AS month, COUNT(*) AS count
      FROM tickets WHERE 1=1 ${dateFilter}
      GROUP BY month ORDER BY month DESC LIMIT 12
    `)

    const satisfaction = await pool.query(`
      SELECT rating, COUNT(*) AS count FROM satisfaction_ratings
      GROUP BY rating ORDER BY rating
    `)

    res.json({
      summary: summary.rows[0],
      by_assignee: byAssignee.rows,
      monthly_trend: monthlyTrend.rows,
      satisfaction: satisfaction.rows
    })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ═══════════════════════════════════════════════════════════════
// SLA CHECK (runs every 30 minutes)
// ═══════════════════════════════════════════════════════════════
setInterval(async () => {
  try {
    // Warn 1 hour before breach
    const warning = await pool.query(`
      SELECT t.*, u.email AS it_email
      FROM tickets t JOIN users u ON u.role='it_officer'
      WHERE t.status NOT IN ('Resolved','Closed')
      AND t.sla_resolution_due BETWEEN NOW() AND NOW() + INTERVAL '1 hour'
    `)
    for (const t of warning.rows) {
      if (t.it_email) {
        const tpl = emailTemplates.slaWarning(t, { email: t.it_email })
        sendEmail(t.it_email, tpl.subject, tpl.html)
      }
    }
  } catch (e) { console.error('SLA check error:', e.message) }
}, 30 * 60 * 1000)

// ─── Start Server ─────────────────────────────────────────────
const PORT = process.env.PORT || 5001
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Tanzindia Helpdesk API running on port ${PORT}`)
})
