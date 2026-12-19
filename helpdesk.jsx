import React, { useState, useEffect, useCallback, useRef } from 'react';

const API = '/api';

// ─── Helpers ────────────────────────────────────────────────────────────────
const token = () => localStorage.getItem('hd_token');
const authHead = () => ({ Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' });

async function apiFetch(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    headers: authHead(),
    ...opts,
  });
  if (res.status === 401) { localStorage.removeItem('hd_token'); window.location.reload(); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function fmt(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

const PRIORITY_COLOR = { Low: '#4caf50', Medium: '#ff9800', High: '#f44336', Critical: '#9c27b0' };
const STATUS_COLOR = {
  Open: '#1976d2', 'In Progress': '#ff9800', Resolved: '#4caf50',
  Closed: '#607d8b', 'On Hold': '#795548', Escalated: '#e91e63'
};

// ─── Styles ─────────────────────────────────────────────────────────────────
const S = {
  page: { minHeight: '100vh', background: '#f0f2f5', fontFamily: "'Segoe UI', sans-serif" },
  header: {
    background: 'linear-gradient(135deg, #1a237e 0%, #283593 100%)',
    color: '#fff', padding: '0 24px', display: 'flex', alignItems: 'center',
    justifyContent: 'space-between', height: 64, boxShadow: '0 2px 8px rgba(0,0,0,.3)'
  },
  logo: { display: 'flex', alignItems: 'center', gap: 12 },
  logoIcon: { width: 40, height: 40, background: '#fff', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20 },
  logoText: { fontSize: 18, fontWeight: 700, letterSpacing: .5 },
  logoSub: { fontSize: 11, opacity: .8 },
  nav: { display: 'flex', gap: 4 },
  navBtn: (active) => ({
    padding: '8px 16px', borderRadius: 6, border: 'none', cursor: 'pointer',
    background: active ? 'rgba(255,255,255,.2)' : 'transparent',
    color: '#fff', fontSize: 13, fontWeight: active ? 700 : 400,
    transition: 'background .2s'
  }),
  userInfo: { display: 'flex', alignItems: 'center', gap: 12, fontSize: 13 },
  avatar: {
    width: 36, height: 36, borderRadius: '50%', background: '#fff',
    color: '#1a237e', display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontWeight: 700, fontSize: 15
  },
  main: { padding: 24, maxWidth: 1400, margin: '0 auto' },
  card: {
    background: '#fff', borderRadius: 12, padding: 24,
    boxShadow: '0 2px 8px rgba(0,0,0,.08)', marginBottom: 20
  },
  cardTitle: { fontSize: 16, fontWeight: 700, color: '#1a237e', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 },
  grid: (cols) => ({ display: 'grid', gridTemplateColumns: `repeat(${cols}, 1fr)`, gap: 16 }),
  statCard: (color) => ({
    background: color, borderRadius: 12, padding: 20, color: '#fff',
    boxShadow: '0 4px 12px rgba(0,0,0,.15)'
  }),
  statNum: { fontSize: 36, fontWeight: 800, lineHeight: 1 },
  statLabel: { fontSize: 13, opacity: .9, marginTop: 4 },
  btn: (variant = 'primary', size = 'md') => {
    const colors = {
      primary: { bg: '#1a237e', hover: '#0d1b6e', text: '#fff' },
      danger: { bg: '#f44336', hover: '#d32f2f', text: '#fff' },
      success: { bg: '#4caf50', hover: '#388e3c', text: '#fff' },
      ghost: { bg: 'transparent', hover: '#e8eaf6', text: '#1a237e' },
      outline: { bg: '#fff', hover: '#e8eaf6', text: '#1a237e' },
    };
    const c = colors[variant] || colors.primary;
    const pad = size === 'sm' ? '6px 12px' : size === 'lg' ? '12px 28px' : '9px 20px';
    return {
      padding: pad, background: c.bg, color: c.text, border: `1px solid ${variant === 'ghost' ? 'transparent' : c.bg === '#fff' ? '#c5cae9' : c.bg}`,
      borderRadius: 8, cursor: 'pointer', fontSize: size === 'sm' ? 12 : 14, fontWeight: 600,
      transition: 'all .2s', display: 'inline-flex', alignItems: 'center', gap: 6,
    };
  },
  input: {
    width: '100%', padding: '10px 14px', border: '1.5px solid #c5cae9', borderRadius: 8,
    fontSize: 14, outline: 'none', boxSizing: 'border-box', transition: 'border .2s',
    fontFamily: "'Segoe UI', sans-serif"
  },
  label: { fontSize: 13, fontWeight: 600, color: '#37474f', marginBottom: 6, display: 'block' },
  formRow: { marginBottom: 16 },
  badge: (color) => ({
    display: 'inline-block', padding: '3px 10px', borderRadius: 20, fontSize: 11,
    fontWeight: 700, background: color + '20', color: color, border: `1px solid ${color}40`
  }),
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
  th: {
    textAlign: 'left', padding: '10px 14px', background: '#e8eaf6',
    color: '#3949ab', fontWeight: 700, fontSize: 12, textTransform: 'uppercase', letterSpacing: .5
  },
  td: { padding: '12px 14px', borderBottom: '1px solid #f0f2f5', color: '#37474f', verticalAlign: 'middle' },
  tr: (hover) => ({ background: hover ? '#fafbff' : '#fff', cursor: 'pointer', transition: 'background .15s' }),
  modal: {
    position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex',
    alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 20
  },
  modalBox: {
    background: '#fff', borderRadius: 16, padding: 32, width: '100%',
    maxWidth: 640, maxHeight: '90vh', overflowY: 'auto', position: 'relative'
  },
  modalTitle: { fontSize: 20, fontWeight: 800, color: '#1a237e', marginBottom: 20 },
  alert: (type) => ({
    padding: '12px 16px', borderRadius: 8, marginBottom: 16, fontSize: 13,
    background: type === 'error' ? '#ffebee' : type === 'success' ? '#e8f5e9' : '#e3f2fd',
    color: type === 'error' ? '#c62828' : type === 'success' ? '#2e7d32' : '#1565c0',
    border: `1px solid ${type === 'error' ? '#ef9a9a' : type === 'success' ? '#a5d6a7' : '#90caf9'}`
  }),
  slaBar: (pct, color) => ({
    height: 6, borderRadius: 3, background: '#e0e0e0', overflow: 'hidden', marginTop: 4
  }),
  slaFill: (pct, color) => ({
    height: '100%', width: `${Math.min(pct, 100)}%`, background: color,
    borderRadius: 3, transition: 'width .3s'
  }),
  tabs: { display: 'flex', gap: 0, borderBottom: '2px solid #e8eaf6', marginBottom: 20 },
  tab: (active) => ({
    padding: '10px 20px', border: 'none', background: 'none', cursor: 'pointer',
    fontSize: 14, fontWeight: active ? 700 : 400,
    color: active ? '#1a237e' : '#78909c',
    borderBottom: active ? '2px solid #1a237e' : '2px solid transparent',
    marginBottom: -2, transition: 'all .2s'
  }),
  spinner: {
    width: 40, height: 40, border: '4px solid #e8eaf6', borderTop: '4px solid #1a237e',
    borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '40px auto'
  },
  searchBar: {
    display: 'flex', gap: 12, marginBottom: 20, alignItems: 'center', flexWrap: 'wrap'
  },
  filterChip: (active) => ({
    padding: '5px 14px', borderRadius: 20, border: `1.5px solid ${active ? '#1a237e' : '#c5cae9'}`,
    background: active ? '#e8eaf6' : '#fff', color: active ? '#1a237e' : '#78909c',
    fontSize: 12, fontWeight: active ? 700 : 400, cursor: 'pointer'
  }),
  slaWarning: {
    background: '#fff3e0', border: '1px solid #ffcc02', borderRadius: 8,
    padding: '10px 16px', fontSize: 13, color: '#e65100', marginBottom: 12,
    display: 'flex', alignItems: 'center', gap: 8
  },
  comment: (isIT) => ({
    background: isIT ? '#e8eaf6' : '#f9fbe7', borderRadius: 10, padding: '12px 16px',
    marginBottom: 12, borderLeft: `4px solid ${isIT ? '#3949ab' : '#8bc34a'}`
  }),
  fileChip: {
    display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 12px',
    background: '#e8eaf6', borderRadius: 20, fontSize: 12, color: '#3949ab',
    textDecoration: 'none', cursor: 'pointer', marginRight: 8, marginBottom: 6
  },
  ratingStars: { display: 'flex', gap: 6, fontSize: 28, cursor: 'pointer' },
  empty: { textAlign: 'center', padding: '60px 20px', color: '#90a4ae' },
};

// ─── Components ──────────────────────────────────────────────────────────────
function Spinner() {
  return (
    <div style={{ textAlign: 'center', padding: 40 }}>
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      <div style={S.spinner}></div>
    </div>
  );
}

function Alert({ type, msg, onClose }) {
  if (!msg) return null;
  return (
    <div style={{ ...S.alert(type), display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <span>{msg}</span>
      {onClose && <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 16 }}>×</button>}
    </div>
  );
}

function Badge({ label, color }) {
  return <span style={S.badge(color || '#607d8b')}>{label}</span>;
}

function SLABar({ due, label }) {
  if (!due) return null;
  const now = Date.now();
  const dueMs = new Date(due).getTime();
  const total = dueMs - (now - 86400000 * 2); // assume ~2 day span for visual
  const elapsed = now - (total - (dueMs - now));
  const pct = Math.max(0, Math.min(100, ((dueMs - now) / (dueMs - (now - 86400000))) * 100));
  const overdue = now > dueMs;
  const color = overdue ? '#f44336' : pct < 20 ? '#ff9800' : '#4caf50';
  return (
    <div style={{ fontSize: 11, color: overdue ? '#f44336' : '#78909c' }}>
      {label}: <strong>{overdue ? 'OVERDUE' : fmt(due)}</strong>
      <div style={S.slaBar(pct, color)}><div style={S.slaFill(overdue ? 100 : 100 - pct, color)}></div></div>
    </div>
  );
}

function Modal({ open, onClose, title, children, wide }) {
  if (!open) return null;
  return (
    <div style={S.modal} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ ...S.modalBox, maxWidth: wide ? 900 : 640 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <div style={S.modalTitle}>{title}</div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', fontSize: 24, cursor: 'pointer', color: '#78909c' }}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Stars({ value, onChange, readonly }) {
  const [hover, setHover] = useState(0);
  return (
    <div style={S.ratingStars}>
      {[1, 2, 3, 4, 5].map(n => (
        <span key={n}
          style={{ color: n <= (hover || value) ? '#f59e0b' : '#e0e0e0', transition: 'color .15s' }}
          onMouseEnter={() => !readonly && setHover(n)}
          onMouseLeave={() => !readonly && setHover(0)}
          onClick={() => !readonly && onChange && onChange(n)}
        >★</span>
      ))}
    </div>
  );
}

// ─── Authenticated Image (fetches with JWT, renders inline thumbnail) ────────
function AuthImage({ attachId, ticketId, name, authHead, API }) {
  const [src, setSrc] = React.useState(null);
  React.useEffect(() => {
    let objectUrl;
    fetch(`${API}/tickets/${ticketId}/attachments/${attachId}`, { headers: authHead() })
      .then(r => r.blob())
      .then(blob => { objectUrl = URL.createObjectURL(blob); setSrc(objectUrl); })
      .catch(() => {});
    return () => { if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [attachId]);

  function openFull() {
    if (!src) return;
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.85);z-index:9999;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px';
    const img2 = document.createElement('img');
    img2.src = src; img2.style.cssText = 'max-width:90vw;max-height:80vh;border-radius:8px';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕ Close';
    closeBtn.style.cssText = 'padding:8px 20px;background:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px';
    closeBtn.onclick = () => document.body.removeChild(overlay);
    overlay.appendChild(img2); overlay.appendChild(closeBtn);
    overlay.onclick = ev => { if (ev.target === overlay) closeBtn.click(); };
    document.body.appendChild(overlay);
  }

  if (!src) return <span style={{ fontSize: 12, color: '#999' }}>⏳ {name}</span>;
  return (
    <img src={src} alt={name} onClick={openFull}
      style={{ maxWidth: 260, maxHeight: 200, borderRadius: 6, cursor: 'pointer', border: '1px solid #e0e0e0', display: 'block' }} />
  );
}

// ─── Login ───────────────────────────────────────────────────────────────────
function LoginPage({ onLogin }) {
  const [form, setForm] = useState({ staff_id: '', password: '' });
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setErr(''); setLoading(true);
    try {
      const data = await apiFetch('/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form)
      });
      localStorage.setItem('hd_token', data.token);
      onLogin(data.user);
    } catch (ex) { setErr(ex.message); }
    setLoading(false);
  }

  return (
    <div style={{ minHeight: '100vh', background: 'linear-gradient(135deg,#1a237e 0%,#4a148c 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#fff', borderRadius: 20, padding: 48, width: 400, boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
        <div style={{ textAlign: 'center', marginBottom: 32 }}>
          <div style={{ fontSize: 48, marginBottom: 8 }}>🎫</div>
          <div style={{ fontSize: 22, fontWeight: 800, color: '#1a237e' }}>IT Helpdesk</div>
          <div style={{ fontSize: 13, color: '#78909c' }}>Tanzindia Assurance Co. Ltd</div>
        </div>
        {err && <Alert type="error" msg={err} />}
        <form onSubmit={submit}>
          <div style={S.formRow}>
            <label style={S.label}>Windows Username or Staff ID</label>
            <input style={S.input} placeholder="e.g. edson or 700001" value={form.staff_id}
              onChange={e => setForm(f => ({ ...f, staff_id: e.target.value }))} required />
          </div>
          <div style={S.formRow}>
            <label style={S.label}>Password</label>
            <input style={S.input} type="password" placeholder="••••••••" value={form.password}
              onChange={e => setForm(f => ({ ...f, password: e.target.value }))} required />
          </div>
          <button type="submit" style={{ ...S.btn('primary', 'lg'), width: '100%', justifyContent: 'center' }} disabled={loading}>
            {loading ? 'Signing in…' : '🔐 Sign In'}
          </button>
        </form>
        <p style={{ textAlign: 'center', marginTop: 16, fontSize: 12, color: '#90a4ae' }}>
          Forgot password? Contact IT Officer
        </p>
      </div>
    </div>
  );
}

// ─── Change Password ─────────────────────────────────────────────────────────
function ChangePasswordModal({ open, onClose }) {
  const [form, setForm] = useState({ current_password: '', new_password: '', confirm: '' });
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState('');

  async function submit(e) {
    e.preventDefault();
    if (form.new_password !== form.confirm) { setErr('Passwords do not match'); return; }
    try {
      await apiFetch('/auth/change-password', { method: 'POST', body: JSON.stringify(form) });
      setMsg('Password changed successfully!');
      setTimeout(() => { setMsg(null); onClose(); }, 1500);
    } catch (ex) { setErr(ex.message); }
  }

  return (
    <Modal open={open} onClose={onClose} title="🔑 Change Password">
      {err && <Alert type="error" msg={err} onClose={() => setErr('')} />}
      {msg && <Alert type="success" msg={msg} />}
      <form onSubmit={submit}>
        {['current_password', 'new_password', 'confirm'].map(k => (
          <div key={k} style={S.formRow}>
            <label style={S.label}>{k === 'current_password' ? 'Current Password' : k === 'new_password' ? 'New Password' : 'Confirm Password'}</label>
            <input style={S.input} type="password" value={form[k]}
              onChange={e => setForm(f => ({ ...f, [k]: e.target.value }))} required />
          </div>
        ))}
        <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} style={S.btn('ghost')}>Cancel</button>
          <button type="submit" style={S.btn('primary')}>Update Password</button>
        </div>
      </form>
    </Modal>
  );
}

// ─── New Ticket Form ──────────────────────────────────────────────────────────
function NewTicketModal({ open, onClose, onCreated, user }) {
  const [form, setForm] = useState({ title: '', description: '', category_id: '', priority: 'Medium', asset_tag: '' });
  const [files, setFiles] = useState([]);
  const [cats, setCats] = useState([]);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open) apiFetch('/categories').then(setCats).catch(() => {});
  }, [open]);

  async function submit(e) {
    e.preventDefault();
    setErr(''); setLoading(true);
    try {
      const ticket = await apiFetch('/tickets', { method: 'POST', body: JSON.stringify(form) });
      if (files.length > 0) {
        const fd = new FormData();
        files.forEach(f => fd.append('files', f));
        await fetch(`${API}/tickets/${ticket.id}/attachments`, {
          method: 'POST', headers: { Authorization: `Bearer ${token()}` }, body: fd
        });
      }
      onCreated(ticket);
      setForm({ title: '', description: '', category_id: '', priority: 'Medium', asset_tag: '' });
      setFiles([]);
      onClose();
    } catch (ex) { setErr(ex.message); }
    setLoading(false);
  }

  return (
    <Modal open={open} onClose={onClose} title="🎫 Submit New Ticket">
      {err && <Alert type="error" msg={err} onClose={() => setErr('')} />}
      <form onSubmit={submit}>
        <div style={S.formRow}>
          <label style={S.label}>Subject / Title *</label>
          <input style={S.input} placeholder="Brief description of the issue" value={form.title}
            onChange={e => setForm(f => ({ ...f, title: e.target.value }))} required />
        </div>
        <div style={S.formRow}>
          <label style={S.label}>Category *</label>
          <select style={S.input} value={form.category_id}
            onChange={e => setForm(f => ({ ...f, category_id: e.target.value }))} required>
            <option value="">Select category…</option>
            {cats.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div style={S.formRow}>
            <label style={S.label}>Priority</label>
            <select style={S.input} value={form.priority} onChange={e => setForm(f => ({ ...f, priority: e.target.value }))}>
              {['Low', 'Medium', 'High', 'Critical'].map(p => <option key={p}>{p}</option>)}
            </select>
          </div>
          <div style={S.formRow}>
            <label style={S.label}>Asset Tag (optional)</label>
            <input style={S.input} placeholder="e.g. TZ-PC-001" value={form.asset_tag}
              onChange={e => setForm(f => ({ ...f, asset_tag: e.target.value }))} />
          </div>
        </div>
        <div style={S.formRow}>
          <label style={S.label}>Description *</label>
          <textarea style={{ ...S.input, minHeight: 120, resize: 'vertical' }} placeholder="Describe the issue in detail…"
            value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} required />
        </div>
        <div style={S.formRow}>
          <label style={S.label}>Attachments (max 5 files, 10 MB each)</label>
          <input type="file" multiple accept=".jpg,.jpeg,.png,.pdf,.docx,.xlsx"
            onChange={e => setFiles(Array.from(e.target.files).slice(0, 5))}
            style={{ fontSize: 13 }} />
          {files.length > 0 && (
            <div style={{ marginTop: 8 }}>
              {files.map((f, i) => <span key={i} style={S.fileChip}>📎 {f.name}</span>)}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} style={S.btn('ghost')}>Cancel</button>
          <button type="submit" style={S.btn('primary')} disabled={loading}>
            {loading ? 'Submitting…' : '📤 Submit Ticket'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ─── Ticket Detail ────────────────────────────────────────────────────────────
function TicketDetail({ ticketId, user, onClose, onUpdated }) {
  const [ticket, setTicket] = useState(null);
  const [tab, setTab] = useState('details');
  const [comment, setComment] = useState('');
  const [internalNote, setInternalNote] = useState(false);
  const [files, setFiles] = useState([]);
  const [rating, setRating] = useState(0);
  const [ratingMsg, setRatingMsg] = useState('');
  const [updateForm, setUpdateForm] = useState({});
  const [itTeam, setItTeam] = useState([]);
  const [cats, setCats] = useState([]);
  const [err, setErr] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(true);

  const isIT = ['it_officer', 'admin', 'intern'].includes(user.role);
  const isTCS = user.role === 'tcs';

  const load = useCallback(async () => {
    try {
      const t = await apiFetch(`/tickets/${ticketId}`);
      setTicket(t);
      setUpdateForm({
        status: t.status, priority: t.priority, assigned_to: t.assigned_to || '',
        category_id: t.category_id || '', resolution_note: t.resolution_note || ''
      });
      if (t.satisfaction_rating) setRating(t.satisfaction_rating);
    } catch (ex) { setErr(ex.message); }
    setLoading(false);
  }, [ticketId]);

  useEffect(() => {
    load();
    if (isIT) {
      apiFetch('/users/it-team').then(setItTeam).catch(() => {});
      apiFetch('/categories').then(setCats).catch(() => {});
    }
  }, [ticketId, isIT, load]);

  async function postComment(e) {
    e.preventDefault();
    if (!comment.trim() && files.length === 0) return;
    try {
      // Send comment text + files together as FormData so photos link to the comment
      const fd = new FormData();
      fd.append('comment', comment);
      fd.append('is_internal', internalNote ? 'true' : 'false');
      files.forEach(f => fd.append('files', f));
      await fetch(`${API}/tickets/${ticketId}/comments`, {
        method: 'POST', headers: { Authorization: `Bearer ${token()}` }, body: fd
      });
      setComment(''); setFiles([]); setInternalNote(false);
      setSuccess('Comment posted!'); setTimeout(() => setSuccess(''), 2000);
      load();
    } catch (ex) { setErr(ex.message); }
  }

  async function saveUpdate(e) {
    e.preventDefault();
    try {
      await apiFetch(`/tickets/${ticketId}`, { method: 'PUT', body: JSON.stringify(updateForm) });
      setSuccess('Ticket updated!'); setTimeout(() => setSuccess(''), 2000);
      load(); onUpdated && onUpdated();
    } catch (ex) { setErr(ex.message); }
  }

  async function submitRating(stars) {
    try {
      await apiFetch(`/tickets/${ticketId}/rating`, { method: 'POST', body: JSON.stringify({ rating: stars, message: ratingMsg }) });
      setRating(stars); setSuccess('Thank you for your feedback!');
      setTimeout(() => setSuccess(''), 2000);
    } catch (ex) { setErr(ex.message); }
  }

  if (loading) return <div style={S.modal}><div style={S.modalBox}><Spinner /></div></div>;
  if (!ticket) return null;

  return (
    <div style={S.modal}>
      <div style={{ ...S.modalBox, maxWidth: 900 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
              <span style={{ fontSize: 11, color: '#78909c', fontWeight: 700 }}>{ticket.id}</span>
              <Badge label={ticket.status} color={STATUS_COLOR[ticket.status]} />
              <Badge label={ticket.priority} color={PRIORITY_COLOR[ticket.priority]} />
            </div>
            <div style={{ fontSize: 20, fontWeight: 800, color: '#1a237e' }}>{ticket.title}</div>
            <div style={{ fontSize: 12, color: '#78909c', marginTop: 4 }}>
              Submitted by <strong>{ticket.creator_name}</strong> · {fmt(ticket.created_at)}
              {ticket.category_name && <> · 📂 {ticket.category_name}</>}
              {ticket.asset_tag && <> · 🖥️ {ticket.asset_tag}</>}
            </div>
          </div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', fontSize: 24, cursor: 'pointer', color: '#78909c' }}>×</button>
        </div>

        {err && <Alert type="error" msg={err} onClose={() => setErr('')} />}
        {success && <Alert type="success" msg={success} />}

        {/* SLA */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
          <SLABar due={ticket.sla_response_due} label="Response SLA" />
          <SLABar due={ticket.sla_resolution_due} label="Resolution SLA" />
        </div>

        <div style={S.tabs}>
          {['details', 'comments', 'attachments', ...(isIT ? ['update'] : []), ...(!isIT && ticket.status === 'Closed' && !ticket.satisfaction_rating ? ['rate'] : [])].map(t => (
            <button key={t} style={S.tab(tab === t)} onClick={() => setTab(t)}>
              {t === 'details' ? '📋 Details' : t === 'comments' ? `💬 Comments (${ticket.comments?.length || 0})` : t === 'attachments' ? `📎 Files (${ticket.attachments?.length || 0})` : t === 'update' ? '✏️ Update' : '⭐ Rate'}
            </button>
          ))}
        </div>

        {tab === 'details' && (
          <div>
            <div style={{ ...S.card, marginBottom: 16, background: '#fafbff' }}>
              <div style={S.label}>Description</div>
              <div style={{ fontSize: 14, lineHeight: 1.7, color: '#37474f', whiteSpace: 'pre-wrap' }}>{ticket.description}</div>
            </div>
            <div style={S.grid(2)}>
              <div><span style={S.label}>Assigned To</span><div style={{ fontSize: 14 }}>{ticket.assignee_name || 'Unassigned'}</div></div>
              <div><span style={S.label}>First Response</span><div style={{ fontSize: 14 }}>{fmt(ticket.first_response_at)}</div></div>
              {ticket.resolved_at && <div><span style={S.label}>Resolved At</span><div style={{ fontSize: 14 }}>{fmt(ticket.resolved_at)}</div></div>}
              {ticket.resolution_note && <div><span style={S.label}>Resolution Note</span><div style={{ fontSize: 14 }}>{ticket.resolution_note}</div></div>}
            </div>
            {ticket.satisfaction_rating && (
              <div style={{ marginTop: 16 }}>
                <div style={S.label}>Satisfaction Rating</div>
                <Stars value={ticket.satisfaction_rating} readonly />
                {ticket.satisfaction_message && <div style={{ fontSize: 13, color: '#78909c', marginTop: 4 }}>"{ticket.satisfaction_message}"</div>}
              </div>
            )}
          </div>
        )}

        {tab === 'comments' && (
          <div>
            <div style={{ maxHeight: 350, overflowY: 'auto', marginBottom: 16 }}>
              {(!ticket.comments || ticket.comments.length === 0) && (
                <div style={S.empty}>💬 No comments yet</div>
              )}
              {ticket.comments?.map(c => {
                const isITComment = ['it_officer', 'admin', 'intern', 'tcs'].includes(c.commenter_role);
                const isInternal = c.is_internal;
                if (isInternal && !isIT) return null;
                return (
                  <div key={c.id} style={{ ...S.comment(isITComment), ...(isInternal ? { border: '2px dashed #9c27b0', background: '#f3e5f5' } : {}) }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                      <strong style={{ fontSize: 13, color: isInternal ? '#7b1fa2' : isITComment ? '#1a237e' : '#2e7d32' }}>
                        {isInternal ? '🔒 ' : ''}{c.display_name || c.commenter_name}
                        {isInternal && <span style={{ fontSize: 10, marginLeft: 6, opacity: .7 }}>INTERNAL NOTE</span>}
                      </strong>
                      <span style={{ fontSize: 11, color: '#78909c' }}>{fmt(c.created_at)}</span>
                    </div>
                    {c.message && <div style={{ fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{c.message}</div>}
                    {c.attachments && c.attachments.length > 0 && (
                      <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {(c.attachments || []).map(a => {
                          const isImg = a.mime_type && a.mime_type.startsWith('image/');
                          if (isImg) {
                            return (
                              <AuthImage key={a.id} attachId={a.id} ticketId={ticketId} name={a.original_name} authHead={authHead} API={API} />
                            );
                          }
                          return (
                            <span key={a.id} style={S.fileChip} onClick={() => {
                              fetch(`${API}/tickets/${ticketId}/attachments/${a.id}`, { headers: authHead() })
                                .then(r => r.blob()).then(blob => {
                                  const url = URL.createObjectURL(blob);
                                  const link = document.createElement('a');
                                  link.href = url; link.download = a.original_name; link.click();
                                  URL.revokeObjectURL(url);
                                });
                            }}>📎 {a.original_name}</span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <form onSubmit={postComment}>
              <textarea style={{ ...S.input, minHeight: 80, resize: 'vertical', marginBottom: 8 }}
                placeholder={isIT ? 'Add a comment or internal note…' : 'Add a comment…'}
                value={comment} onChange={e => setComment(e.target.value)} />
              {isIT && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 8, cursor: 'pointer' }}>
                  <input type="checkbox" checked={internalNote} onChange={e => setInternalNote(e.target.checked)} />
                  🔒 Internal note (staff cannot see this)
                </label>
              )}
              <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
                <input type="file" multiple accept=".jpg,.jpeg,.png,.pdf,.docx,.xlsx"
                  onChange={e => setFiles(Array.from(e.target.files).slice(0, 5))}
                  style={{ fontSize: 12 }} />
                <button type="submit" style={S.btn('primary', 'sm')}>💬 Post</button>
              </div>
            </form>
          </div>
        )}

        {tab === 'attachments' && (
          <div>
            {(!ticket.attachments || ticket.attachments.length === 0) && (
              <div style={S.empty}>📎 No attachments</div>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {ticket.attachments?.map(a => {
                const isImg = a.mime_type && a.mime_type.startsWith('image/');
                const dlFetch = () => {
                  fetch(`${API}/tickets/${ticketId}/attachments/${a.id}`, { headers: authHead() })
                    .then(r => r.blob()).then(blob => {
                      const url = URL.createObjectURL(blob);
                      const link = document.createElement('a');
                      link.href = url; link.download = a.original_name; link.click();
                      URL.revokeObjectURL(url);
                    });
                };
                if (isImg) return (
                  <div key={a.id} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                    <AuthImage attachId={a.id} ticketId={ticketId} name={a.original_name} authHead={authHead} API={API} />
                    <span style={{ fontSize: 11, color: '#78909c', cursor: 'pointer' }} onClick={dlFetch}>{a.original_name}</span>
                  </div>
                );
                return (
                  <span key={a.id} style={{ ...S.fileChip, cursor: 'pointer' }} onClick={dlFetch}>
                    📎 {a.original_name} <span style={{ opacity: .6 }}>({Math.round(a.file_size / 1024)} KB)</span>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {tab === 'update' && isIT && (
          <form onSubmit={saveUpdate}>
            <div style={S.grid(2)}>
              <div style={S.formRow}>
                <label style={S.label}>Status</label>
                <select style={S.input} value={updateForm.status}
                  onChange={e => setUpdateForm(f => ({ ...f, status: e.target.value }))}>
                  {['Open', 'In Progress', 'On Hold', 'Escalated', 'Resolved', 'Closed'].map(s => <option key={s}>{s}</option>)}
                </select>
              </div>
              <div style={S.formRow}>
                <label style={S.label}>Priority</label>
                <select style={S.input} value={updateForm.priority}
                  onChange={e => setUpdateForm(f => ({ ...f, priority: e.target.value }))}>
                  {['Low', 'Medium', 'High', 'Critical'].map(p => <option key={p}>{p}</option>)}
                </select>
              </div>
              <div style={S.formRow}>
                <label style={S.label}>Assign To</label>
                <select style={S.input} value={updateForm.assigned_to}
                  onChange={e => setUpdateForm(f => ({ ...f, assigned_to: e.target.value }))}>
                  <option value="">Unassigned</option>
                  {itTeam.map(u => <option key={u.id} value={u.id}>{u.full_name} ({u.role})</option>)}
                </select>
              </div>
              <div style={S.formRow}>
                <label style={S.label}>Category</label>
                <select style={S.input} value={updateForm.category_id}
                  onChange={e => setUpdateForm(f => ({ ...f, category_id: e.target.value }))}>
                  <option value="">No category</option>
                  {cats.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            </div>
            <div style={S.formRow}>
              <label style={S.label}>Resolution Note</label>
              <textarea style={{ ...S.input, minHeight: 80, resize: 'vertical' }}
                placeholder="Document how the issue was resolved…"
                value={updateForm.resolution_note}
                onChange={e => setUpdateForm(f => ({ ...f, resolution_note: e.target.value }))} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" style={S.btn('primary')}>💾 Save Changes</button>
            </div>
          </form>
        )}

        {tab === 'rate' && (
          <div style={{ textAlign: 'center', padding: '20px 0' }}>
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 16 }}>How satisfied are you with the resolution?</div>
            {rating ? (
              <div>
                <Stars value={rating} readonly />
                <div style={{ color: '#4caf50', marginTop: 12 }}>✅ Thank you for your feedback!</div>
              </div>
            ) : (
              <>
                <Stars value={0} onChange={submitRating} />
                <textarea style={{ ...S.input, maxWidth: 400, margin: '16px auto', display: 'block', minHeight: 80 }}
                  placeholder="Optional: Leave a comment…" value={ratingMsg}
                  onChange={e => setRatingMsg(e.target.value)} />
                <p style={{ fontSize: 12, color: '#90a4ae' }}>Click a star to submit your rating</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Tickets Table ────────────────────────────────────────────────────────────
function TicketsTable({ user, onSelect }) {
  const [tickets, setTickets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [hover, setHover] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search) params.set('search', search);
      if (statusFilter) params.set('status', statusFilter);
      if (priorityFilter) params.set('priority', priorityFilter);
      const data = await apiFetch(`/tickets?${params}`);
      setTickets(Array.isArray(data) ? data : (data.tickets || []));
    } catch (ex) { console.error(ex); }
    setLoading(false);
  }, [search, statusFilter, priorityFilter]);

  useEffect(() => { load(); }, [load]);

  return (
    <div>
      <div style={S.searchBar}>
        <input style={{ ...S.input, maxWidth: 300 }} placeholder="🔍 Search tickets…"
          value={search} onChange={e => setSearch(e.target.value)} />
        {['', 'Open', 'In Progress', 'On Hold', 'Resolved', 'Closed'].map(s => (
          <button key={s} style={S.filterChip(statusFilter === s)} onClick={() => setStatusFilter(s)}>
            {s || 'All Status'}
          </button>
        ))}
        {['', 'Critical', 'High', 'Medium', 'Low'].map(p => (
          <button key={p} style={S.filterChip(priorityFilter === p)} onClick={() => setPriorityFilter(p)}>
            {p || 'All Priority'}
          </button>
        ))}
        <button style={S.btn('ghost', 'sm')} onClick={load}>🔄</button>
      </div>

      {loading ? <Spinner /> : tickets.length === 0 ? (
        <div style={S.empty}>🎫 No tickets found</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={S.table}>
            <thead>
              <tr>
                {['ID', 'Subject', 'Category', 'Priority', 'Status', 'Assigned', 'Created', 'SLA'].map(h => (
                  <th key={h} style={S.th}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tickets.map(t => {
                const isOverdue = t.sla_resolution_due && new Date(t.sla_resolution_due) < new Date() && !['Resolved', 'Closed'].includes(t.status);
                return (
                  <tr key={t.id} style={S.tr(hover === t.id)}
                    onMouseEnter={() => setHover(t.id)} onMouseLeave={() => setHover(null)}
                    onClick={() => onSelect(t.id)}>
                    <td style={{ ...S.td, fontWeight: 700, color: '#3949ab', fontFamily: 'monospace', fontSize: 12 }}>{t.id}</td>
                    <td style={{ ...S.td, maxWidth: 280 }}>
                      <div style={{ fontWeight: 600, color: '#263238', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</div>
                      <div style={{ fontSize: 11, color: '#90a4ae' }}>{t.creator_name}</div>
                    </td>
                    <td style={S.td}>{t.category_name || '—'}</td>
                    <td style={S.td}><Badge label={t.priority} color={PRIORITY_COLOR[t.priority]} /></td>
                    <td style={S.td}><Badge label={t.status} color={STATUS_COLOR[t.status]} /></td>
                    <td style={S.td}>{t.assignee_name || <span style={{ color: '#ef9a9a', fontWeight: 600 }}>Unassigned</span>}</td>
                    <td style={S.td}>{fmtDate(t.created_at)}</td>
                    <td style={S.td}>
                      {isOverdue && <span style={{ color: '#f44336', fontWeight: 700, fontSize: 11 }}>⚠️ OVERDUE</span>}
                      {!isOverdue && t.sla_resolution_due && <span style={{ fontSize: 11, color: '#78909c' }}>Due {fmtDate(t.sla_resolution_due)}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Dashboard Stats ──────────────────────────────────────────────────────────
function DashboardStats({ user }) {
  const [stats, setStats] = useState(null);

  useEffect(() => {
    apiFetch('/dashboard/stats?t=' + Date.now())
      .then(data => setStats({ ...(data.stats || {}), avg_rating: data.avg_rating }))
      .catch(() => {});
  }, []);

  if (!stats) return <Spinner />;

  const isIT = ['it_officer', 'admin', 'intern'].includes(user.role);

  if (!isIT) {
    // Staff dashboard
    return (
      <div style={S.grid(3)}>
        <div style={S.statCard('#1976d2')}>
          <div style={S.statNum}>{stats.open || 0}</div>
          <div style={S.statLabel}>🎫 Open Tickets</div>
        </div>
        <div style={S.statCard('#ff9800')}>
          <div style={S.statNum}>{stats.in_progress || 0}</div>
          <div style={S.statLabel}>⚙️ In Progress</div>
        </div>
        <div style={S.statCard('#4caf50')}>
          <div style={S.statNum}>{stats.resolved || 0}</div>
          <div style={S.statLabel}>✅ Resolved</div>
        </div>
      </div>
    );
  }

  return (
    <div style={S.grid(4)}>
      <div style={S.statCard('#1976d2')}>
        <div style={S.statNum}>{stats.total || 0}</div>
        <div style={S.statLabel}>🎫 Total Tickets</div>
      </div>
      <div style={S.statCard('#f44336')}>
        <div style={S.statNum}>{stats.open || 0}</div>
        <div style={S.statLabel}>📂 Open</div>
      </div>
      <div style={S.statCard('#ff9800')}>
        <div style={S.statNum}>{stats.in_progress || 0}</div>
        <div style={S.statLabel}>⚙️ In Progress</div>
      </div>
      <div style={S.statCard('#9c27b0')}>
        <div style={S.statNum}>{stats.overdue || 0}</div>
        <div style={S.statLabel}>⚠️ SLA Overdue</div>
      </div>
      <div style={S.statCard('#4caf50')}>
        <div style={S.statNum}>{stats.resolved_today || 0}</div>
        <div style={S.statLabel}>✅ Resolved Today</div>
      </div>
      <div style={S.statCard('#00897b')}>
        <div style={S.statNum}>{stats.avg_resolution_hours ? `${stats.avg_resolution_hours}h` : '—'}</div>
        <div style={S.statLabel}>⏱️ Avg Resolution</div>
      </div>
      <div style={S.statCard('#5c6bc0')}>
        <div style={S.statNum}>{stats.unassigned || 0}</div>
        <div style={S.statLabel}>👤 Unassigned</div>
      </div>
      <div style={S.statCard('#f59e0b')}>
        <div style={S.statNum}>{stats.avg_rating ? `${parseFloat(stats.avg_rating).toFixed(1)}★` : '—'}</div>
        <div style={S.statLabel}>⭐ Avg Rating</div>
      </div>
    </div>
  );
}

// ─── SLA Settings ─────────────────────────────────────────────────────────────
function SLASettings() {
  const [sla, setSla] = useState([]);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({});
  const [msg, setMsg] = useState('');

  useEffect(() => { apiFetch('/sla').then(setSla).catch(() => {}); }, []);

  function startEdit(row) { setEditing(row.priority); setForm({ response_hours: row.response_hours, resolution_hours: row.resolution_hours }); }

  async function save(priority) {
    try {
      await apiFetch(`/sla/${priority}`, { method: 'PUT', body: JSON.stringify(form) });
      setSla(sla.map(s => s.priority === priority ? { ...s, ...form } : s));
      setEditing(null);
      setMsg('SLA updated!'); setTimeout(() => setMsg(''), 2000);
    } catch (ex) { setMsg('Error: ' + ex.message); }
  }

  return (
    <div>
      {msg && <Alert type={msg.startsWith('Error') ? 'error' : 'success'} msg={msg} />}
      <table style={S.table}>
        <thead>
          <tr>
            {['Priority', 'Response Time', 'Resolution Time', 'Action'].map(h => <th key={h} style={S.th}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {sla.map(row => (
            <tr key={row.priority}>
              <td style={S.td}><Badge label={row.priority} color={PRIORITY_COLOR[row.priority]} /></td>
              <td style={S.td}>
                {editing === row.priority
                  ? <input style={{ ...S.input, width: 80 }} type="number" value={form.response_hours}
                      onChange={e => setForm(f => ({ ...f, response_hours: e.target.value }))} />
                  : `${row.response_hours} hours`}
              </td>
              <td style={S.td}>
                {editing === row.priority
                  ? <input style={{ ...S.input, width: 80 }} type="number" value={form.resolution_hours}
                      onChange={e => setForm(f => ({ ...f, resolution_hours: e.target.value }))} />
                  : `${row.resolution_hours} hours`}
              </td>
              <td style={S.td}>
                {editing === row.priority
                  ? <><button style={S.btn('success', 'sm')} onClick={() => save(row.priority)}>💾 Save</button> <button style={S.btn('ghost', 'sm')} onClick={() => setEditing(null)}>Cancel</button></>
                  : <button style={S.btn('outline', 'sm')} onClick={() => startEdit(row)}>✏️ Edit</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── User Management ──────────────────────────────────────────────────────────
function UserManagement() {
  const [users, setUsers] = useState([]);
  const [showModal, setShowModal] = useState(false);
  const [editUser, setEditUser] = useState(null);
  const [form, setForm] = useState({ staff_id: '', full_name: '', email: '', role: 'staff', branch: 'Dar es Salaam', password: '' });
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  const load = () => apiFetch('/users').then(setUsers).catch(() => {});
  useEffect(() => { load(); }, []);

  function openAdd() { setEditUser(null); setForm({ staff_id: '', full_name: '', email: '', role: 'staff', branch: 'Dar es Salaam', password: '' }); setShowModal(true); }
  function openEdit(u) { setEditUser(u); setForm({ staff_id: u.staff_id, full_name: u.full_name, email: u.email || '', role: u.role, branch: u.branch, password: '' }); setShowModal(true); }

  async function save(e) {
    e.preventDefault(); setErr('');
    try {
      if (editUser) {
        await apiFetch(`/users/${editUser.id}`, { method: 'PUT', body: JSON.stringify(form) });
      } else {
        await apiFetch('/users', { method: 'POST', body: JSON.stringify(form) });
      }
      setShowModal(false); setMsg('User saved!'); setTimeout(() => setMsg(''), 2000); load();
    } catch (ex) { setErr(ex.message); }
  }

  return (
    <div>
      {msg && <Alert type="success" msg={msg} />}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
        <button style={S.btn('primary')} onClick={openAdd}>➕ Add User</button>
      </div>
      <table style={S.table}>
        <thead>
          <tr>{['Staff ID', 'Full Name', 'Email', 'Role', 'Branch', 'Status', 'Action'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {users.map(u => (
            <tr key={u.id}>
              <td style={{ ...S.td, fontFamily: 'monospace', fontWeight: 700 }}>{u.staff_id}</td>
              <td style={S.td}>{u.full_name}</td>
              <td style={S.td}>{u.email || '—'}</td>
              <td style={S.td}><Badge label={u.role} color={{ staff: '#607d8b', it_officer: '#1976d2', intern: '#00897b', tcs: '#7b1fa2', admin: '#c62828' }[u.role]} /></td>
              <td style={S.td}>{u.branch}</td>
              <td style={S.td}><Badge label={u.is_active ? 'Active' : 'Inactive'} color={u.is_active ? '#4caf50' : '#f44336'} /></td>
              <td style={S.td}><button style={S.btn('outline', 'sm')} onClick={() => openEdit(u)}>✏️ Edit</button></td>
            </tr>
          ))}
        </tbody>
      </table>

      <Modal open={showModal} onClose={() => setShowModal(false)} title={editUser ? '✏️ Edit User' : '➕ Add User'}>
        {err && <Alert type="error" msg={err} onClose={() => setErr('')} />}
        <form onSubmit={save}>
          <div style={S.grid(2)}>
            <div style={S.formRow}>
              <label style={S.label}>Staff ID *</label>
              <input style={S.input} value={form.staff_id} onChange={e => setForm(f => ({ ...f, staff_id: e.target.value }))} required disabled={!!editUser} />
            </div>
            <div style={S.formRow}>
              <label style={S.label}>Full Name *</label>
              <input style={S.input} value={form.full_name} onChange={e => setForm(f => ({ ...f, full_name: e.target.value }))} required />
            </div>
            <div style={S.formRow}>
              <label style={S.label}>Email</label>
              <input style={S.input} type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
            </div>
            <div style={S.formRow}>
              <label style={S.label}>Role *</label>
              <select style={S.input} value={form.role} onChange={e => setForm(f => ({ ...f, role: e.target.value }))}>
                {['staff', 'it_officer', 'intern', 'tcs', 'admin'].map(r => <option key={r}>{r}</option>)}
              </select>
            </div>
            <div style={S.formRow}>
              <label style={S.label}>Branch *</label>
              <select style={S.input} value={form.branch} onChange={e => setForm(f => ({ ...f, branch: e.target.value }))}>
                {['Dar es Salaam', 'Arusha', 'Mwanza'].map(b => <option key={b}>{b}</option>)}
              </select>
            </div>
            <div style={S.formRow}>
              <label style={S.label}>{editUser ? 'New Password (leave blank to keep)' : 'Password *'}</label>
              <input style={S.input} type="password" value={form.password}
                onChange={e => setForm(f => ({ ...f, password: e.target.value }))} required={!editUser} />
            </div>
          </div>
          {editUser && (
            <div style={S.formRow}>
              <label style={{ ...S.label, display: 'flex', alignItems: 'center', gap: 8 }}>
                <input type="checkbox" checked={form.is_active !== false} onChange={e => setForm(f => ({ ...f, is_active: e.target.checked }))} />
                Active Account
              </label>
            </div>
          )}
          <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setShowModal(false)} style={S.btn('ghost')}>Cancel</button>
            <button type="submit" style={S.btn('primary')}>💾 Save User</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

// ─── Reports ──────────────────────────────────────────────────────────────────
function Reports() {
  const [data, setData] = useState(null);
  const [range, setRange] = useState('this_month');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await apiFetch(`/reports?range=${range}`)); } catch (ex) { console.error(ex); }
    setLoading(false);
  }, [range]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <Spinner />;
  if (!data) return <div style={S.empty}>No data</div>;

  return (
    <div>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
        {['today', 'this_week', 'this_month', 'last_month', 'this_year'].map(r => (
          <button key={r} style={S.filterChip(range === r)} onClick={() => setRange(r)}>
            {r.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}
          </button>
        ))}
      </div>

      <div style={S.grid(4)}>
        {[
          { label: 'Total Tickets', val: data.summary?.total, icon: '🎫', color: '#1976d2' },
          { label: 'Resolved', val: data.summary?.resolved, icon: '✅', color: '#4caf50' },
          { label: 'Avg Resolution (hrs)', val: data.summary?.avg_resolution ? parseFloat(data.summary.avg_resolution).toFixed(1) : '—', icon: '⏱️', color: '#ff9800' },
          { label: 'Avg Rating', val: data.summary?.avg_rating ? `${parseFloat(data.summary.avg_rating).toFixed(1)} ★` : '—', icon: '⭐', color: '#f59e0b' },
        ].map(s => (
          <div key={s.label} style={S.statCard(s.color)}>
            <div style={S.statNum}>{s.val ?? 0}</div>
            <div style={S.statLabel}>{s.icon} {s.label}</div>
          </div>
        ))}
      </div>

      <div style={S.grid(2)}>
        <div style={{ ...S.card, marginTop: 20 }}>
          <div style={S.cardTitle}>📂 By Category</div>
          <table style={S.table}>
            <thead><tr><th style={S.th}>Category</th><th style={S.th}>Count</th><th style={S.th}>Resolved</th></tr></thead>
            <tbody>
              {data.by_category?.map(r => (
                <tr key={r.category_name}>
                  <td style={S.td}>{r.category_name}</td>
                  <td style={S.td}><strong>{r.count}</strong></td>
                  <td style={S.td}>{r.resolved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ ...S.card, marginTop: 20 }}>
          <div style={S.cardTitle}>🏢 By Branch</div>
          <table style={S.table}>
            <thead><tr><th style={S.th}>Branch</th><th style={S.th}>Count</th><th style={S.th}>Resolved</th></tr></thead>
            <tbody>
              {data.by_branch?.map(r => (
                <tr key={r.branch}>
                  <td style={S.td}>{r.branch}</td>
                  <td style={S.td}><strong>{r.count}</strong></td>
                  <td style={S.td}>{r.resolved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ ...S.card, marginTop: 0 }}>
          <div style={S.cardTitle}>👤 By Assignee</div>
          <table style={S.table}>
            <thead><tr><th style={S.th}>Agent</th><th style={S.th}>Assigned</th><th style={S.th}>Resolved</th></tr></thead>
            <tbody>
              {data.by_assignee?.map(r => (
                <tr key={r.assignee_name}>
                  <td style={S.td}>{r.assignee_name || 'Unassigned'}</td>
                  <td style={S.td}><strong>{r.count}</strong></td>
                  <td style={S.td}>{r.resolved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ ...S.card, marginTop: 0 }}>
          <div style={S.cardTitle}>⚡ By Priority</div>
          <table style={S.table}>
            <thead><tr><th style={S.th}>Priority</th><th style={S.th}>Count</th><th style={S.th}>SLA Met</th></tr></thead>
            <tbody>
              {data.by_priority?.map(r => (
                <tr key={r.priority}>
                  <td style={S.td}><Badge label={r.priority} color={PRIORITY_COLOR[r.priority]} /></td>
                  <td style={S.td}><strong>{r.count}</strong></td>
                  <td style={S.td}>{r.sla_met}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ─── Main App ─────────────────────────────────────────────────────────────────
export default function App() {
  const [user, setUser] = useState(null);
  const [page, setPage] = useState('dashboard');
  const [selectedTicket, setSelectedTicket] = useState(null);
  const [newTicketOpen, setNewTicketOpen] = useState(false);
  const [changePwOpen, setChangePwOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const tk = localStorage.getItem('hd_token');
    if (tk) {
      apiFetch('/auth/me?t=' + Date.now()).then(u => setUser(u)).catch(() => localStorage.removeItem('hd_token'));
    }
  }, []);

  function logout() {
    localStorage.removeItem('hd_token');
    setUser(null);
  }

  if (!user) return <LoginPage onLogin={u => { setUser(u); setPage('dashboard'); }} />;

  const isIT = ['it_officer', 'admin', 'intern'].includes(user.role);
  const isAdmin = user.role === 'admin';
  const isTCS = user.role === 'tcs';

  const navItems = [
    { key: 'dashboard', label: '🏠 Dashboard' },
    { key: 'tickets', label: '🎫 Tickets' },
    ...(isIT ? [{ key: 'reports', label: '📊 Reports' }] : []),
    ...(isAdmin ? [{ key: 'users', label: '👥 Users' }, { key: 'sla', label: '⏱️ SLA' }] : []),
  ];

  const initials = user.full_name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();

  return (
    <div style={S.page}>
      <style>{`
        * { box-sizing: border-box; }
        body { margin: 0; }
        select, input, textarea { font-family: 'Segoe UI', sans-serif; }
        input:focus, textarea:focus, select:focus { border-color: #3949ab !important; }
        button:hover { opacity: 0.9; }
        a { color: #3949ab; }
        ::-webkit-scrollbar { width: 6px; height: 6px; }
        ::-webkit-scrollbar-track { background: #f0f2f5; }
        ::-webkit-scrollbar-thumb { background: #c5cae9; border-radius: 3px; }
      `}</style>

      {/* Header */}
      <div style={S.header}>
        <div style={S.logo}>
          <div style={S.logoIcon}>🎫</div>
          <div>
            <div style={S.logoText}>IT Helpdesk</div>
            <div style={S.logoSub}>Tanzindia Assurance Co. Ltd</div>
          </div>
        </div>
        <div style={S.nav}>
          {navItems.map(n => (
            <button key={n.key} style={S.navBtn(page === n.key)} onClick={() => setPage(n.key)}>{n.label}</button>
          ))}
        </div>
        <div style={S.userInfo}>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontWeight: 600 }}>{user.full_name}</div>
            <div style={{ fontSize: 11, opacity: .7 }}>{user.role.replace('_', ' ').toUpperCase()} · {user.branch}</div>
          </div>
          <div style={S.avatar}>{initials}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <button style={{ ...S.btn('ghost', 'sm'), color: '#fff', borderColor: 'rgba(255,255,255,.3)', fontSize: 11 }}
              onClick={() => setChangePwOpen(true)}>🔑 Password</button>
            <button style={{ ...S.btn('ghost', 'sm'), color: '#fff', borderColor: 'rgba(255,255,255,.3)', fontSize: 11 }}
              onClick={logout}>🚪 Logout</button>
          </div>
        </div>
      </div>

      {/* Main content */}
      <div style={S.main}>

        {page === 'dashboard' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <div>
                <h2 style={{ margin: 0, color: '#1a237e' }}>Welcome back, {user.full_name.split(' ')[0]}! 👋</h2>
                <div style={{ color: '#78909c', fontSize: 13, marginTop: 4 }}>{new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div>
              </div>
              {!isTCS && (
                <button style={S.btn('primary', 'lg')} onClick={() => setNewTicketOpen(true)}>
                  ➕ New Ticket
                </button>
              )}
            </div>

            <div style={{ ...S.card, marginBottom: 20 }}>
              <DashboardStats user={user} key={refresh} />
            </div>

            <div style={S.card}>
              <div style={S.cardTitle}>
                🎫 {isIT ? 'Recent Tickets' : 'My Recent Tickets'}
                <button style={{ ...S.btn('ghost', 'sm'), marginLeft: 'auto' }} onClick={() => setPage('tickets')}>View All →</button>
              </div>
              <TicketsTable user={user} onSelect={id => setSelectedTicket(id)} key={refresh} />
            </div>
          </div>
        )}

        {page === 'tickets' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <h2 style={{ margin: 0, color: '#1a237e' }}>🎫 {isIT ? 'All Tickets' : isTCS ? 'Assigned Tickets' : 'My Tickets'}</h2>
              {!isTCS && (
                <button style={S.btn('primary')} onClick={() => setNewTicketOpen(true)}>➕ New Ticket</button>
              )}
            </div>
            <div style={S.card}>
              <TicketsTable user={user} onSelect={id => setSelectedTicket(id)} key={refresh} />
            </div>
          </div>
        )}

        {page === 'reports' && isIT && (
          <div>
            <h2 style={{ margin: '0 0 20px', color: '#1a237e' }}>📊 Reports & Analytics</h2>
            <div style={S.card}><Reports /></div>
          </div>
        )}

        {page === 'users' && isAdmin && (
          <div>
            <h2 style={{ margin: '0 0 20px', color: '#1a237e' }}>👥 User Management</h2>
            <div style={S.card}><UserManagement /></div>
          </div>
        )}

        {page === 'sla' && isAdmin && (
          <div>
            <h2 style={{ margin: '0 0 20px', color: '#1a237e' }}>⏱️ SLA Settings</h2>
            <div style={S.card}>
              <p style={{ color: '#78909c', fontSize: 13, marginTop: 0 }}>
                SLA timers start when a ticket is created. Email warnings are sent at 75% of SLA time consumed.
              </p>
              <SLASettings />
            </div>
          </div>
        )}
      </div>

      {/* Modals */}
      {selectedTicket && (
        <TicketDetail
          ticketId={selectedTicket}
          user={user}
          onClose={() => setSelectedTicket(null)}
          onUpdated={() => setRefresh(r => r + 1)}
        />
      )}
      <NewTicketModal
        open={newTicketOpen}
        onClose={() => setNewTicketOpen(false)}
        onCreated={() => setRefresh(r => r + 1)}
        user={user}
      />
      <ChangePasswordModal open={changePwOpen} onClose={() => setChangePwOpen(false)} />
    </div>
  );
}
