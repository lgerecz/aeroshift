// ===== AeroShift — Parrilla de Turnos Handling =====

// ===== DATA STORE =====
const STORAGE_KEY = 'aeroshift_data';

const SHIFTS = {
  morning:   { label: 'Mañana',  start: '06:00', end: '14:00', color: 'var(--morning)' },
  afternoon: { label: 'Tarde',   start: '14:00', end: '22:00', color: 'var(--afternoon)' },
  night:     { label: 'Noche',   start: '22:00', end: '06:00', color: 'var(--night)' }
};

const AIRLINE_COLORS = {
  IB: '#d41414', VY: '#e85d00', UX: '#0066cc', FR: '#f5c518',
  EW: '#ff6600', LH: '#05164d', AF: '#002157', BA: '#2e5c99',
  TK: '#c8102e', OTHER: '#6b7280'
};

const AVATAR_COLORS = [
  '#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#ef4444',
  '#8b5cf6', '#06b6d4', '#84cc16', '#f97316', '#10b981'
];

let state = loadData();
let currentShiftFilter = 'all';
let dragData = null;
let extractedData = null; // Stores extracted agents and flights from backend
let editingFlightId = null; // Tracks which flight row is being edited
let editingAgentId = null; // Tracks which agent row is being edited
let uploadedFilesCopy = []; // Accumulative list of uploaded file previews
let newlyCreatedAgentId = null;
let newlyCreatedFlightId = null;
let validationParametersSnapshot = null;
let ultimoInforme = null;
let informeOrden = { col: 'embarques', asc: false };
let pendingClipboardFiles = [];
let pendingClipboardText = ''; // v8.0: tabla de Excel pegada como texto
const quadrantReviewState = { agents: false, flights: false };

// ===== PERSISTENCE =====
function canonicalizeRoleForOptimization(roleValue) {
  let result = String(roleValue || '').toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/TKD/g, 'TKT')
    .trim();
  const aliases = {
    'LOST AND FOUND': 'LL',
    'TICKET DESK': 'TKT',
    'FAMILIARIZACION': 'FAMI',
    'SUPERVISION': 'PSM',
    'OPERACIONES': 'OPS',
    'ENFERMEDAD': 'SICK',
    'FORMACION': 'CURSO',
    'RECICLAJE': 'CURSO',
    'ENFERMO': 'SICK',
    'ENFERMA': 'SICK',
    'LLEGADAS': 'LL',
    'TICKET': 'TKT',
    'VENTAS': 'TKT',
    'DUTY': 'DSM',
    'SUPER': 'PSM',
    'FAM': 'FAMI',
    'BAJA': 'SICK',
    'NEW': 'NUEVO',
    'LF': 'LL'
  };
  Object.keys(aliases).sort((a, b) => b.length - a.length).forEach(alias => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(^|[^A-Z])${escaped}(?=$|[^A-Z])`, 'g'), (match, prefix) => prefix + aliases[alias]);
  });
  return result.replace(/\s+/g, ' ').trim();
}

function normalizeAgents(agentsList) {
  if (!Array.isArray(agentsList)) return [];
  return agentsList.map(a => {
    const hoursStr = a.hours || '08:00-16:00';
    const blocks = hoursStr.replace(/\/\//g, '/').split('/').map(b => b.trim()).filter(b => b);
    
    let inicio = '08:00';
    let fin = '16:00';
    let bloque2 = null;
    
    if (blocks.length > 0) {
      const parts1 = blocks[0].split('-');
      if (parts1.length === 2) {
        inicio = parts1[0].trim();
        fin = parts1[1].trim();
      }
    }
    if (blocks.length > 1) {
      const parts2 = blocks[1].split('-');
      if (parts2.length === 2) {
        bloque2 = {
          inicio: parts2[0].trim(),
          fin: parts2[1].trim()
        };
      }
    }
    
    const timeToMins = (t) => {
      if (!t || !t.includes(':')) return 0;
      const [h, m] = t.split(':').map(Number);
      return (isNaN(h) || isNaN(m)) ? 0 : h * 60 + m;
    };
    
    const startMins = timeToMins(inicio);
    const endMins = bloque2 ? timeToMins(bloque2.fin) : timeToMins(fin);
    
    const shifts = [];
    if (a.shift === 'mañana' || startMins < 720) {
      shifts.push('morning');
    }
    if (a.shift === 'tarde' || (startMins >= 720 && startMins < 1080) || endMins > 840) {
      shifts.push('afternoon');
    }
    if (endMins >= 1320 || startMins >= 1080) {
      shifts.push('night');
    }
    if (shifts.length === 0) {
      shifts.push('morning');
    }
    
    return {
      id: a.id,
      name: a.name || 'Agente',
      code: a.code || `AG-${String(a.id).padStart(3, '0')}`,
      hours: hoursStr,
      role: a.role || 'CSA',
      canonical_role: a.canonical_role || canonicalizeRoleForOptimization(a.role || 'CSA'),
      rol: a.canonical_role || canonicalizeRoleForOptimization(a.role || 'CSA'),
      type: a.type || 'pasaje',
      shift: a.shift || (startMins < 720 ? 'mañana' : 'tarde'),
      shifts: a.shifts || shifts,
      espec: a.espec || [],
      excluir: a.excluir || false,
      excluir_embarque: a.excluir_embarque || false,
      airline: a.airline || '',
      inicio: inicio,
      fin: fin,
      bloque2: bloque2,
      source_row_people: Math.max(1, Number(a.source_row_people || 1)),
      validation_errors: Array.isArray(a.validation_errors) ? a.validation_errors : []
    };
  });
}

function loadData() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.agents) {
        parsed.agents = normalizeAgents(parsed.agents);
      }
      return parsed;
    }
  } catch(e) {}
  const def = getDefaultData();
  def.agents = normalizeAgents(def.agents);
  return def;
}

function saveData() {
  if (state && state.agents) {
    state.agents = normalizeAgents(state.agents);
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function getDefaultData() {
  return {
    agents: [
      { id: 1, name: 'Juan García',     code: 'AG-001', shifts: ['morning'],            airline: '' },
      { id: 2, name: 'María López',     code: 'AG-002', shifts: ['morning','afternoon'], airline: 'IB' },
      { id: 3, name: 'Carlos Martínez', code: 'AG-003', shifts: ['afternoon'],           airline: 'VY' },
      { id: 4, name: 'Ana Rodríguez',   code: 'AG-004', shifts: ['afternoon','night'],   airline: '' },
      { id: 5, name: 'Pedro Sánchez',   code: 'AG-005', shifts: ['morning'],             airline: 'FR' },
      { id: 6, name: 'Laura Fernández', code: 'AG-006', shifts: ['night'],               airline: '' },
      { id: 7, name: 'Miguel Torres',   code: 'AG-007', shifts: ['morning','afternoon'], airline: 'UX' },
      { id: 8, name: 'Sofía Díaz',      code: 'AG-008', shifts: ['night'],               airline: '' },
    ],
    flights: [],
    assignments: {} // { [dateStr]: { [flightId]: agentId } }
  };
}

// ===== INIT =====
function init() {
  // Set default date
  const today = new Date();
  document.getElementById('currentDate').value = formatDateInput(today);

  // Seed demo flights if empty
  if (state.flights.length === 0) {
    seedDemoFlights();
  }

  // Load saved API key and backend URL
  const savedKey = localStorage.getItem('aeroshift_openai_key');
  if (savedKey && document.getElementById('openaiKey')) {
    document.getElementById('openaiKey').value = savedKey;
  }
  const savedUrl = localStorage.getItem('aeroshift_backend_url');
  const isHosted = window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1' && window.location.hostname !== '';

  if (document.getElementById('backendUrl')) {
    if (isHosted && (!savedUrl || savedUrl.includes('localhost') || savedUrl.includes('127.0.0.1'))) {
      document.getElementById('backendUrl').value = 'https://aeroshift-backend.onrender.com';
      localStorage.setItem('aeroshift_backend_url', 'https://aeroshift-backend.onrender.com');
    } else if (savedUrl) {
      document.getElementById('backendUrl').value = savedUrl;
    } else if (isHosted) {
      document.getElementById('backendUrl').value = 'https://aeroshift-backend.onrender.com';
    }
  }

  // CADA NUEVA ENTRADA a AeroShift: parámetros SIN completar. La estrategia
  // y los valores se eligen de nuevo en esta sesión; el botón "Parámetros de
  // Validación" solo se pone verde tras guardar AHORA (no hereda visitas
  // anteriores guardadas en el navegador).
  localStorage.removeItem('aeroshift_opt_modo');
  localStorage.removeItem('aeroshift_parametros_guardados');
  localStorage.removeItem('aeroshift_reglas');
  cargarReglasEnModal();          // sin datos guardados → valores por defecto
  actualizarEstadoBotonParams();  // gris hasta guardar en esta sesión
  const bv = document.getElementById('btnVistaVertical');
  const bh = document.getElementById('btnVistaHorizontal');
  if (bv) bv.classList.toggle('active', vistaParrilla === 'vertical');
  if (bh) bh.classList.toggle('active', vistaParrilla === 'horizontal');

  setupExtractorClipboardAndDrop();
  setupCustomTooltips();
  updateQuadrantReviewVisuals();

  // Pre-render the preview tables so they are ready on load!
  renderDetectedAgents();
  renderDetectedFlights();

  renderAll();
}

  // ── Parámetros del motor (reglas del optimizador) ──
  const REGLAS_IDS = {
    regPrepEnt: 'preparacion_entrada',      regTolEnt: 'tol_entrada',
    regMgSal: 'margen_salida',              regTolSal: 'tol_salida',
    regAgVuelo: 'agentes_por_vuelo',        regAgSiempre: 'agentes_siempre',
    regPaxUmbral: 'pax_umbral_agente_unico',
    regAgMin: 'agentes_min_pax_bajo',
    regDescDur: 'descanso_duracion',        regDescTol: 'descanso_tolerancia',
    regDescJor: 'descanso_jornada_min',
    regCobDur: 'cobertura_duracion',        regCobJor: 'cobertura_tolerancia',
    regCriterioOrden: 'criterio_orden',     regCriterioParejas: 'criterio_parejas',
    regAcAg: 'agentes_autocheckin'
  };

  function leerReglasDelModal() {
    const reglas = {};
    for (const [id, clave] of Object.entries(REGLAS_IDS)) {
      const el = document.getElementById(id);
      if (!el) continue;
      const _raw = el.value;
      reglas[clave] = el.type === 'checkbox' ? el.checked
        : (_raw !== '' && !Number.isNaN(Number(_raw)) ? Number(_raw) : _raw);
    }
    const par = (deseadoId, tolId) => {
      const d = Number(document.getElementById(deseadoId)?.value);
      const t = Number(document.getElementById(tolId)?.value);
      return Number.isNaN(d) || Number.isNaN(t) ? null : { d, t };
    };
    const mz = par('regGapMZDeseado', 'regGapMZTol');
    if (mz) { reglas.gap_misma_zona_objetivo = mz.d; reglas.gap_misma_zona_min = mz.d - mz.t; }
    const dz = par('regGapDZDeseado', 'regGapDZTol');
    if (dz) { reglas.gap_distinta_zona_objetivo = dz.d; reglas.gap_distinta_zona_min = dz.d - dz.t; }
    return reglas;
  }

  function aplicarReglasEnModal(reglas) {
    if (!reglas || typeof reglas !== 'object') return;
    for (const [id, clave] of Object.entries(REGLAS_IDS)) {
      const el = document.getElementById(id);
      if (!el || reglas[clave] === undefined) continue;
      if (el.type === 'checkbox') el.checked = !!reglas[clave];
      else if (el.tagName === 'SELECT') {
        if (Array.from(el.options).some(o => String(o.value) === String(reglas[clave]))) el.value = String(reglas[clave]);
      }
      else el.value = reglas[clave];
    }
    const par = (objKey, minKey, deseadoId, tolId) => {
      if (reglas[objKey] === undefined) return;
      const dEl = document.getElementById(deseadoId);
      const tEl = document.getElementById(tolId);
      if (!dEl || !tEl) return;
      dEl.value = reglas[objKey];
      const minimo = reglas[minKey] !== undefined ? reglas[minKey] : reglas[objKey];
      tEl.value = Math.max(0, reglas[objKey] - minimo);
    };
    par('gap_misma_zona_objetivo', 'gap_misma_zona_min', 'regGapMZDeseado', 'regGapMZTol');
    par('gap_distinta_zona_objetivo', 'gap_distinta_zona_min', 'regGapDZDeseado', 'regGapDZTol');
    actualizarAgSiempre();
    actualizarNotaModo();
  }

  function cargarReglasEnModal() {
    try {
      aplicarReglasEnModal(JSON.parse(localStorage.getItem('aeroshift_reglas') || '{}'));
    } catch (e) { /* localStorage corrupto: se usan los defectos del HTML */ }
  }

  function validarBordesEnVivo() {
    const num = id => Number(document.getElementById(id)?.value);
    const rojo = [];
    const marca = (id, mal) => {
      const el = document.getElementById(id);
      if (!el || !el.style) return;
      el.style.borderColor = mal ? '#ef4444' : '';
      if (mal) rojo.push(id);
    };
    // Inicio y fin de turno: margen − tolerancia ≥ mínimo (20 entrada / 10 salida)
    const mEnt = num('regPrepEnt'), tEnt = num('regTolEnt');
    marca('regPrepEnt', mEnt < 20);
    marca('regTolEnt', mEnt >= 20 && mEnt - tEnt < 20);
    const mSal = num('regMgSal'), tSal = num('regTolSal');
    marca('regMgSal', mSal < 10);
    marca('regTolSal', mSal >= 10 && mSal - tSal < 10);
    // Separación: deseado ≥ mínimo real (55 / 70) y deseado − tolerancia ≥ mínimo real
    const mzD = num('regGapMZDeseado'), mzT = num('regGapMZTol');
    marca('regGapMZDeseado', mzD < 55);
    marca('regGapMZTol', mzD >= 55 && mzD - mzT < 55);
    const dzD = num('regGapDZDeseado'), dzT = num('regGapDZTol');
    marca('regGapDZDeseado', dzD < 70);
    marca('regGapDZTol', dzD >= 70 && dzD - dzT < 70);
    // Dotación
    marca('regAgMin', num('regAgMin') < 1);
    marca('regPaxUmbral', num('regPaxUmbral') < 5);
    // Descansos: óptimo ≥ 30 y óptimo − tolerancia ≥ 30
    const dDur = num('regDescDur'), dTol = num('regDescTol');
    marca('regDescDur', dDur < 30);
    marca('regDescTol', dDur >= 30 && dDur - dTol < 30);
    // Cobertura: traslado entre 15 y 30; la Tolerancia nunca se marca
    const cDur = num('regCobDur');
    marca('regCobDur', cDur < 15 || cDur > 30);
    return rojo;
  }

  function validarReglasDelModal() {
    const rojo = validarBordesEnVivo();
    if (rojo.length > 0) {
      alert('No se pueden guardar los parámetros: hay valores fuera de los límites permitidos. Corrige los campos marcados en rojo.');
      return false;
    }
    return true;
  }

  function guardarReglasDesdeModal() {
    if (!validarReglasDelModal()) return false;
    localStorage.setItem('aeroshift_reglas', JSON.stringify(leerReglasDelModal()));
    return true;
  }

  const NOTAS_MODO = {
    '': 'PROPORCIONAL: a mayor cantidad de horas, mayor cantidad de embarques.<br>EQUILIBRADA: distribución más equitativa de embarques.',
    'PROPORCIONAL': 'PROPORCIONAL: a mayor cantidad de horas, mayor cantidad de embarques.',
    'EQUILIBRADO': 'EQUILIBRADA: distribución más equitativa de embarques.'
  };

  function actualizarNotaModo() {
    const select = document.getElementById('optModo');
    const nota = document.getElementById('regNotaModo');
    if (select && nota) nota.innerHTML = NOTAS_MODO[select.value] || NOTAS_MODO[''];
  }

  function actualizarEstadoBotonParams() {
    const btn = document.getElementById('btnParametrosValidacion');
    if (!btn) return;
    // Verde SOLO cuando se ha guardado el conjunto completo en esta versión
    // (estrategia + parámetros). El opt_modo antiguo no cuenta: eso era el bug.
    const guardado = !!localStorage.getItem('aeroshift_parametros_guardados');
    // v8.3: verde notorio (borde 2px + texto) y ESTABLE: el hover no lo cambia
    btn.style.borderColor = guardado ? '#10b981' : '#555';
    btn.style.borderWidth = guardado ? '2px' : '1px';
    btn.style.color = guardado ? '#10b981' : '#d1d5db';
  }

  function hoverBotonParams(btn) {
    // v8.3: cuando está validado (verde), el hover NO altera el botón
    if (localStorage.getItem('aeroshift_parametros_guardados')) return;
    btn.style.background = 'rgba(255,255,255,0.06)';
    btn.style.borderColor = '#777';
    btn.style.color = '#fff';
  }

  function actualizarAgSiempre() {
    const chk = document.getElementById('regAgSiempre');
    const mostrar = !(chk && chk.checked);
    ['regAgMinWrap', 'regPaxUmbralWrap', 'regAgNota'].forEach(id => {
      const el = document.getElementById(id);
      if (el && el.style) el.style.display = mostrar ? '' : 'none';
    });
  }

  function abrirInforme() {
    const modal = document.getElementById('informeModal');
    if (!modal) return;
    const aviso = document.getElementById('informeAviso');
    if (aviso) {
      if (ultimoInforme && ultimoInforme.extra > 0) {
        aviso.textContent = `Advertencia de tolerancia: no fue posible con lo marcado; se estiró +${ultimoInforme.extra} min (máximo 15). Detalle en el informe completo.`;
        aviso.style.display = 'block';
      } else {
        aviso.style.display = 'none';
      }
    }
    pintarInforme();
    modal.classList.add('active');
  }

  function cerrarInforme(event) {
    if (event && event.target !== event.currentTarget) return;
    const modal = document.getElementById('informeModal');
    if (modal) modal.classList.remove('active');
  }

  function ordenarInforme(col) {
    if (informeOrden.col === col) informeOrden.asc = !informeOrden.asc;
    else informeOrden = { col: col, asc: (col === 'nombre' || col === 'horario') };
    pintarInforme();
  }

  function pintarInforme() {
    // v8.12: el modal muestra directamente el informe completo (la tabla de
    // "Embarques por agente" se retiró — esa información vive en ✈️ Embarques)
    const pre = document.getElementById('informeTexto');
    if (pre) pre.textContent = (ultimoInforme && ultimoInforme.texto) || '';
    const body = document.getElementById('informeTablaBody');
    if (!body) return;
    const filas = Array.from((ultimoInforme && ultimoInforme.resumen) || []);
    const dir = informeOrden.asc ? 1 : -1;
    filas.sort((a, b) => {
      switch (informeOrden.col) {
        case 'nombre': return dir * String(a.nombre || '').localeCompare(String(b.nombre || ''), 'es');
        case 'rol': return dir * String(a.rol || '').localeCompare(String(b.rol || ''), 'es');
        case 'horario': return dir * String(a.primera || '').localeCompare(String(b.primera || ''));
        default: return dir * ((a.embarques || 0) - (b.embarques || 0)) || dir * ((a.jornada || 0) - (b.jornada || 0));
      }
    });
    body.innerHTML = filas.map(f => '<tr style="border-top:1px solid #2d3148;">'
      + '<td style="padding:8px 12px; font-weight:700; color:#e8eaf0;">' + escapeHtml(f.nombre || '') + '</td>'
      + '<td style="padding:8px 12px;">' + escapeHtml(f.rol || '') + '</td>'
      + '<td style="padding:8px 12px; text-align:center; font-weight:800; color:#fff;">' + (f.embarques ?? 0) + '</td>'
      + '<td style="padding:8px 12px;">' + escapeHtml(f.primera || '—') + '</td>'
      + '<td style="padding:8px 12px;">' + escapeHtml(f.ultima || '—') + '</td>'
      + '</tr>').join('')
      || '<tr><td colspan="5" style="padding:14px; text-align:center;">Genera una parrilla para ver el informe.</td></tr>';
  }

  function nombreNormalizado(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
}

// ── Pop-up de carga al GENERAR PARRILLA (v7.0) ────────────────────────────
let genPopEstado = null;

function abrirGenerandoPop(controller) {
  const pop = document.getElementById('generandoPop');
  if (!pop) return;
  genPopEstado = { controller, intervalo: null, cancelada: false };
  const fill = document.getElementById('genPopFill');
  const pct = document.getElementById('genPopPct');
  const fase = document.getElementById('genPopFase');
  if (fill) fill.style.width = '0%';
  if (pct) pct.textContent = 'PROCESANDO 0%';
  if (fase) fase.textContent = 'Enviando cuadrantes al motor…';
  pop.style.display = 'flex';
  // Progreso estimado: el motor resuelve en ≤55 s (después pinta la parrilla).
  // Alcanza el 90% en 40 s y luego avanza despacio hasta el 99%.
  const t0 = performance.now();
  const fases = [
    { p: 15, msg: 'Enviando cuadrantes al motor…' },
    { p: 40, msg: 'Repartiendo embarques con OR-Tools…' },
    { p: 70, msg: 'Respetando descansos, separaciones y cobertura…' },
    { p: 90, msg: 'Puliendo el reparto…' },
    { p: 99, msg: 'Cerrando el cálculo…' }
  ];
  genPopEstado.intervalo = setInterval(() => {
    const el = performance.now() - t0;
    const valor = el <= 40000 ? Math.min(90, (el / 40000) * 90) : Math.min(99, 90 + (el - 40000) / 6000);
    if (fill) fill.style.width = valor.toFixed(2) + '%';
    if (pct) pct.textContent = 'PROCESANDO ' + Math.floor(valor) + '%';
    const f = fases.find(x => valor <= x.p);
    if (f && fase) fase.textContent = f.msg;
  }, 250);
}

function finalizarGenerandoPop(modo) {
  if (!genPopEstado) return;
  clearInterval(genPopEstado.intervalo);
  genPopEstado = null;
  const pop = document.getElementById('generandoPop');
  const fill = document.getElementById('genPopFill');
  const pct = document.getElementById('genPopPct');
  if (modo === 'ok') {
    if (fill) { fill.style.width = '100%'; fill.classList.add('ok'); }
    if (pct) pct.textContent = '¡PARRILLA LISTA!';
    setTimeout(() => { if (pop) { pop.style.display = 'none'; } if (fill) fill.classList.remove('ok'); }, 500);
  } else if (modo === 'error') {
    if (fill) { fill.style.width = '100%'; fill.classList.add('err'); }
    if (pct) pct.textContent = 'ERROR';
    setTimeout(() => { if (pop) { pop.style.display = 'none'; } if (fill) fill.classList.remove('err'); }, 900);
  } else {
    if (pop) pop.style.display = 'none';
  }
}

function cancelarGeneracion() {
  if (!genPopEstado) return;
  genPopEstado.cancelada = true;
  try { genPopEstado.controller.abort(); } catch (e) { /* ya abortado */ }
}

function saveOptModo(val) {
  localStorage.setItem('aeroshift_opt_modo', val);
}

function openValidationParametersModal() {
  const modal = document.getElementById('validationParametersModal');
  const optModo = document.getElementById('optModo');
  if (!modal || !optModo) return;
  // Muestra la estrategia guardada (si aún no hay ninguna: «— Seleccionar —»).
  // Nunca se envía nada al motor sin guardar: esto solo refleja lo persistido.
  const optModoGuardado = localStorage.getItem('aeroshift_opt_modo') || '';
  optModo.value = optModoGuardado;
  actualizarNotaModo();
  actualizarAgSiempre();
  validarBordesEnVivo();
  validationParametersSnapshot = { optModo: optModoGuardado, reglas: localStorage.getItem('aeroshift_reglas') || '' };
  cargarReglasEnModal();
  modal.classList.add('active');
}

function cancelValidationParameters(event) {
  if (event && event.target !== event.currentTarget) return;
  const modal = document.getElementById('validationParametersModal');
  const optModo = document.getElementById('optModo');
  if (optModo && validationParametersSnapshot) {
    optModo.value = validationParametersSnapshot.optModo || '';
  }
  if (validationParametersSnapshot) {
    try { aplicarReglasEnModal(JSON.parse(validationParametersSnapshot.reglas || '{}')); } catch (e) {}
  }
  if (modal) modal.classList.remove('active');
  validationParametersSnapshot = null;
  actualizarEstadoBotonParams();
}

function saveValidationParameters() {
  const modal = document.getElementById('validationParametersModal');
  const optModo = document.getElementById('optModo');
  if (!optModo || !optModo.value) {
    alert('Selecciona una estrategia para el optimizador.');
    return;
  }
  saveOptModo(optModo.value);
  if (!guardarReglasDesdeModal()) return;
  localStorage.setItem('aeroshift_parametros_guardados', new Date().toISOString());
  actualizarEstadoBotonParams();
  // Los cuadrantes ya validados (marco verde) NO se desmarcan al guardar
  // parámetros: la revisión de filas y fecha no depende de estos valores.
  validationParametersSnapshot = null;
  if (modal) modal.classList.remove('active');
}

function isExtractorVisible() {
  const view = document.getElementById('viewExtractorPreview');
  return !!view && getComputedStyle(view).display !== 'none';
}

function setupCustomTooltips() {
  if (document.body.dataset.customTooltipsReady) return;
  document.body.dataset.customTooltipsReady = '1';
  const tooltip = document.createElement('div');
  tooltip.id = 'aeroshiftCustomTooltip';
  Object.assign(tooltip.style, {
    position:'fixed', display:'none', zIndex:'5000', maxWidth:'280px', padding:'7px 9px',
    borderRadius:'5px', background:'#0f172a', border:'1px solid #475569', color:'#f8fafc',
    fontFamily:'Inter, sans-serif', fontSize:'11px', fontWeight:'600', lineHeight:'1.3',
    boxShadow:'0 7px 18px rgba(0,0,0,.35)', pointerEvents:'none'
  });
  document.body.appendChild(tooltip);
  let activeElement = null;

  const show = element => {
    if (!element) return;
    const nativeTitle = element.getAttribute('title');
    if (nativeTitle) {
      element.dataset.tooltip = nativeTitle;
      element.removeAttribute('title');
    }
    const text = element.dataset.tooltip;
    if (!text) return;
    activeElement = element;
    tooltip.textContent = text;
    tooltip.style.display = 'block';
    const rect = element.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top - tooltip.offsetHeight - 8;
    if (top < 8) top = rect.bottom + 8;
    left = Math.min(Math.max(8, left), window.innerWidth - tooltip.offsetWidth - 8);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };
  const hide = element => {
    if (element && activeElement !== element) return;
    activeElement = null;
    tooltip.style.display = 'none';
  };

  document.addEventListener('mouseover', event => show(event.target.closest?.('[title], [data-tooltip]')));
  document.addEventListener('mouseout', event => {
    const element = event.target.closest?.('[data-tooltip]');
    if (element && !element.contains(event.relatedTarget)) hide(element);
  });
  document.addEventListener('focusin', event => show(event.target.closest?.('[title], [data-tooltip]')));
  document.addEventListener('focusout', event => hide(event.target.closest?.('[data-tooltip]')));
}

function setupExtractorClipboardAndDrop() {
  if (!document.body.dataset.extractorPasteReady) {
    document.addEventListener('paste', handleExtractorPaste);
    document.body.dataset.extractorPasteReady = '1';
  }
  setupQuadrantDropZone('agentsDropZone', 'agents', 'Suelta aquí los Turnos');
  setupQuadrantDropZone('flightsDropZone', 'flights', 'Suelta aquí la Parrilla de Vuelos');
}

function extraerTablaDelPortapapeles(clipboardData) {
  // v8.0: Excel copia las celdas también como TEXTO (TSV). Si está, viaja el
  // texto real (sin OCR, sin límite de tamaño) en vez de la "foto" interna.
  if (!clipboardData || !clipboardData.getData) return '';
  let texto = (clipboardData.getData('text/plain') || '').replace(/[\r\n]+$/, '');
  if (texto.includes('\t') || texto.includes('\n')) return texto;
  const html = clipboardData.getData('text/html') || '';
  if (html && /<tr[\s>]/i.test(html)) { // tabla HTML sin texto plano
    texto = html
      .replace(/<\/(tr|table)[^>]*>/gi, '\n')
      .replace(/<\/(td|th)[^>]*>/gi, '\t')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
      .replace(/^[ \t]+|[ \t]+$/gm, '')
      .replace(/\n{2,}/g, '\n')
      .trim();
    return texto.includes('\t') || texto.includes('\n') ? texto : '';
  }
  return '';
}

function handleExtractorPaste(event) {
  if (!isExtractorVisible()) return;
  const tablaTexto = extraerTablaDelPortapapeles(event.clipboardData);
  if (tablaTexto) { // prioridad: datos reales de las celdas
    event.preventDefault();
    pendingClipboardText = tablaTexto;
    pendingClipboardFiles = [];
    document.getElementById('clipboardTargetModal')?.classList.add('active');
    return;
  }
  const items = Array.from(event.clipboardData?.items || []);
  const imageItems = items.filter(item => item.kind === 'file' && item.type.startsWith('image/'));
  if (imageItems.length === 0) {
    alert('El portapapeles no contiene una tabla ni una imagen compatible.');
    return;
  }
  event.preventDefault();
  pendingClipboardText = '';
  pendingClipboardFiles = imageItems.map((item, index) => {
    const blob = item.getAsFile();
    const extension = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    return new File([blob], `portapapeles-${Date.now()}-${index + 1}.${extension}`, { type: blob.type });
  });
  document.getElementById('clipboardTargetModal')?.classList.add('active');
}

function uploadClipboardTo(type) {
  const texto = pendingClipboardText;
  if (!texto && !pendingClipboardFiles.length) return;
  const hayTexto = !!texto;
  pendingClipboardText = '';
  const files = pendingClipboardFiles;
  pendingClipboardFiles = [];
  document.getElementById('clipboardTargetModal')?.classList.remove('active');
  uploadFileToBackend(files, type, hayTexto ? texto : undefined);
}

function cancelClipboardUpload() {
  pendingClipboardText = '';
  pendingClipboardFiles = [];
  document.getElementById('clipboardTargetModal')?.classList.remove('active');
}

function isAcceptedExtractorFile(file) {
  return /\.(xlsx?|csv|pdf|png|jpe?g|webp)$/i.test(file.name || '') || String(file.type || '').startsWith('image/');
}

function setupQuadrantDropZone(elementId, type, message) {
  const zone = document.getElementById(elementId);
  if (!zone || zone.dataset.dropReady) return;
  zone.dataset.dropReady = '1';
  let dragDepth = 0;
  const showOverlay = () => {
    let overlay = zone.querySelector('.extractor-drop-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'extractor-drop-overlay';
      Object.assign(overlay.style, {
        position: 'absolute', inset: '0', zIndex: '30', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(15,23,42,.88)', color: '#60a5fa', fontFamily: 'Inter, sans-serif', fontWeight: '800',
        fontSize: '15px', letterSpacing: '.2px', borderRadius: '7px', pointerEvents: 'none'
      });
      overlay.textContent = message;
      zone.appendChild(overlay);
    }
    overlay.style.display = 'flex';
    zone.style.borderColor = '#378add';
    zone.style.borderStyle = 'dashed';
    zone.style.boxShadow = '0 0 0 3px rgba(55,138,221,.16)';
  };
  const hideOverlay = () => {
    const overlay = zone.querySelector('.extractor-drop-overlay');
    if (overlay) overlay.style.display = 'none';
    updateQuadrantReviewVisuals();
  };
  zone.addEventListener('dragenter', event => { event.preventDefault(); dragDepth += 1; showOverlay(); });
  zone.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; });
  zone.addEventListener('dragleave', event => { event.preventDefault(); dragDepth -= 1; if (dragDepth <= 0) { dragDepth = 0; hideOverlay(); } });
  zone.addEventListener('drop', event => {
    event.preventDefault(); dragDepth = 0; hideOverlay();
    const files = Array.from(event.dataTransfer?.files || []).filter(isAcceptedExtractorFile);
    if (!files.length) {
      alert('No se encontró ningún archivo compatible para el extractor.');
      return;
    }
    uploadFileToBackend(files, type);
  });
}

function invalidateQuadrantReview(type) {
  if (type === 'all') {
    quadrantReviewState.agents = false;
    quadrantReviewState.flights = false;
  } else if (type in quadrantReviewState) {
    quadrantReviewState[type] = false;
  }
  updateQuadrantReviewVisuals();
}

function updateQuadrantReviewVisuals() {
  [['agents', 'agentsDropZone', 'reviewAgentsButton'], ['flights', 'flightsDropZone', 'reviewFlightsButton']].forEach(([type, zoneId, buttonId]) => {
    const reviewed = quadrantReviewState[type];
    const zone = document.getElementById(zoneId);
    const button = document.getElementById(buttonId);
    if (zone && !zone.querySelector('.extractor-drop-overlay[style*="display: flex"]')) {
      zone.style.borderStyle = 'solid';
      zone.style.borderColor = reviewed ? '#10b981' : '#282828';
      zone.style.boxShadow = reviewed ? '0 0 0 2px rgba(16,185,129,.14)' : '0 4px 10px rgba(0,0,0,.15)';
    }
    if (button) {
      button.style.background = reviewed ? '#10b981' : 'transparent';
      button.style.borderColor = '#10b981';
      button.title = reviewed ? 'Cuadrante revisado. Pulsa para desmarcar.' : 'Marcar cuadrante como revisado';
    }
  });
}

function markQuadrantReviewed(type) {
  if (subidaEnCurso()) { avisoEsperaSubida(); return; } // v26: nada de validar mientras carga
  ensureExtractedDataShape();
  if (quadrantReviewState[type]) {
    quadrantReviewState[type] = false;
    updateQuadrantReviewVisuals();
    return;
  }
  const isAgents = type === 'agents';
  const fechaCuadrante = isAgents ? extractedData.agentsDate : extractedData.flightsDate;
  if (!fechaCuadrante || !String(fechaCuadrante).trim()) {
    alert(isAgents
      ? 'Añade primero la fecha del cuadrante de Turnos del Personal (clic en «Añadir fecha»).'
      : 'Añade primero la fecha del cuadrante de Parrilla de Vuelos (clic en «Añadir fecha»).');
    return;
  }
  const rows = isAgents ? extractedData.agents : extractedData.flights;
  if (!Array.isArray(rows) || rows.length === 0) {
    alert(isAgents ? 'No hay turnos para revisar.' : 'No hay vuelos para revisar.');
    return;
  }
  const invalidRows = rows.filter(row => {
    const errors = isAgents ? validateAgentForImport(row) : validateFlightForImport(row);
    row.validation_errors = errors;
    return errors.length > 0;
  });
  if (invalidRows.length > 0) {
    isAgents ? renderDetectedAgents() : renderDetectedFlights();
    alert(`No se puede marcar el cuadrante como revisado. Quedan ${invalidRows.length} fila(s) pendientes.`);
    return;
  }
  quadrantReviewState[type] = true;
  updateQuadrantReviewVisuals();
}

function seedDemoFlights() {
  const date = document.getElementById('currentDate').value;
  const demoFlights = [
    { id: 1, airline: 'IB',  number: 'IB3214', time: '06:30', gate: 'B23', destination: 'LHR',  pax: 180, type: 'departure' },
    { id: 2, airline: 'VY',  number: 'VY1234', time: '07:00', gate: 'A12', destination: 'FCO',  pax: 165, type: 'departure' },
    { id: 3, airline: 'IB',  number: 'IB576',  time: '07:45', gate: 'C05', destination: 'MIA',  pax: 90,  type: 'departure' }, // Low Pax <= 100
    { id: 4, airline: 'FR',  number: 'FR8321', time: '08:15', gate: 'D14', destination: 'STN',  pax: 189, type: 'departure' },
    { id: 5, airline: 'UX',  number: 'UX1023', time: '08:50', gate: 'B08', destination: 'BOG',  pax: 250, type: 'departure' },
    { id: 6, airline: 'LH',  number: 'LH1802', time: '09:20', gate: 'C12', destination: 'FRA',  pax: 140, type: 'departure' },
    { id: 7, airline: 'AF',  number: 'AF1081', time: '09:55', gate: 'A03', destination: 'CDG',  pax: 75,  type: 'departure' }, // Low Pax <= 100
    { id: 8, airline: 'IB',  number: 'IB3222', time: '14:30', gate: 'B30', destination: 'AMS',  pax: 180, type: 'departure' },
    { id: 9, airline: 'VY',  number: 'VY5501', time: '15:00', gate: 'A08', destination: 'PMI',  pax: 150, type: 'departure' },
    { id: 10, airline: 'BA', number: 'BA458',  time: '15:30', gate: 'C20', destination: 'LHR',  pax: 85,  type: 'departure' }, // Low Pax <= 100
    { id: 11, airline: 'TK', number: 'TK1858', time: '16:15', gate: 'D02', destination: 'IST',  pax: 200, type: 'departure' },
    { id: 12, airline: 'EW', number: 'EW9501', time: '17:00', gate: 'B16', destination: 'DUS',  pax: 120, type: 'departure' },
    { id: 13, airline: 'IB', number: 'IB6251', time: '22:30', gate: 'A15', destination: 'MEX',  pax: 240, type: 'departure' },
    { id: 14, airline: 'UX', number: 'UX55',   time: '23:15', gate: 'C08', destination: 'EZE',  pax: 280, type: 'departure' },
    { id: 15, airline: 'IB', number: 'IB3201', time: '07:20', gate: 'B10', destination: 'MAD',  pax: 150, type: 'arrival' },
    { id: 16, airline: 'FR', number: 'FR8322', time: '14:45', gate: 'D18', destination: 'STN',  pax: 189, type: 'arrival' },
  ];
  state.flights = demoFlights;

  // Seed some assignments
  state.assignments[date] = {
    1: 1, 2: 5, 3: 2, 4: 7, 5: 1, 6: 2,
    8: 3, 9: 4, 10: 7, 11: 3,
    13: 6, 14: 8
  };

  saveData();
}

// ===== RENDER ALL =====
function renderAll() {
  renderAgents();
  renderFlights();
  renderSchedule();
  updateStats();
}

// ===== RENDER AGENTS =====
// Roles SIN derecho a embarque (oficina y estados especiales) — espejo del motor
const ROLES_SIN_EMBARQUE_FRONT = ['DSM', 'PSM', 'OPS', 'TKT', 'TKD', 'LL', 'SOMBRA', 'SHADOW', 'SHADOWING', 'FAMI', 'SICK', 'CURSO', 'NUEVO', 'NEW', 'AUTOCHECKIN'];

function esAgenteDeEmbarque(agent) {
  if (agent.excluir || agent.excluir_embarque) return false;
  const canon = String(agent.canonical_role || agent.role || '').toUpperCase();
  const base = (canon.match(/^[A-Z]+/) || [''])[0];
  return base !== '' && !ROLES_SIN_EMBARQUE_FRONT.includes(base);
}

// ── Exportaciones de la parrilla (v7.9): .xlsx real vía backend ──────────
function fechaParaArchivo() {
  return (document.getElementById('currentDate')?.value || '').replace(/-/g, '') || new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

const SEPARADOR_AGENTES = ' / ';
const _agCell = f => String(f.agents || '').split(',').map(s => s.trim()).filter(Boolean).join(SEPARADOR_AGENTES);

// v22: envío común del Excel de informes (Descansos/Embarques/Auto Check-In)
async function descargarExcelInforme(payload) {
  const backendInput = document.getElementById('backendUrl');
  const backendUrl = backendInput ? backendInput.value.trim() : 'https://aeroshift-backend.onrender.com';
  try {
    const response = await fetch(`${backendUrl}/export-parrilla-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      let mensaje = 'No se pudo generar el archivo Excel.';
      try { const err = await response.json(); mensaje = err.detail || mensaje; } catch (_) {}
      throw new Error(mensaje);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const m = disposition.match(/filename="?([^";]+)"?/i);
    const nombre = m ? m[1] : `informes_${payload.vista}_${fechaParaArchivo()}.xlsx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (error) {
    console.error('descargarExcelInforme:', error);
    alert(error && error.message ? error.message : 'No se pudo generar el archivo Excel.');
  }
}

// v8.4: descargar el informe abierto (Descansos/Embarques) tal cual se ve
async function descargarInformeAbierto() {
  // v22: la pestaña Auto Check-In descarga LO MISMO que se ve en la pestaña,
  // con el MISMO formato por bloques que Descansos/Embarques (dos columnas,
  // A4 vertical: primero la columna izquierda y luego la derecha).
  if (vistaInformes === 'autocheckin') {
    const ac = ultimoInforme && ultimoInforme.autocheckin;
    if (!ac || !Array.isArray(ac.tramos) || !ac.tramos.length) { alert('Aún no hay informe que descargar. Genera la parrilla primero.'); return; }
    const bloquesAC = ac.tramos.map(tr => {
      const b = [`${tr.desde} - ${tr.hasta}: ${tr.total} agente${tr.total === 1 ? '' : 's'}`];
      (tr.descubiertos || []).forEach(d => b.push(`⚠️ ${d.desde} - ${d.hasta} ${d.pct} tramo descubierto.`));
      (tr.agentes || []).forEach(a => b.push(`${a.nombre}: ${a.intervalos}: ${a.pct}`));
      if (!tr.agentes || !tr.agentes.length) b.push('Sin agentes disponibles');
      return b;
    });
    return descargarExcelInforme({
      vista: 'autocheckin',
      fecha: fechaParaArchivo(),
      cabecera: ['AUTO CHECK-IN · AGENTES DISPONIBLES POR HORA'],
      filas: [['AUTO CHECK-IN · AGENTES DISPONIBLES POR HORA']],
      anchos: [130],
      pre: [`Ventana operativa: ${ac.ventana.desde} – ${ac.ventana.hasta} · Agentes fuera de embarques en cada tramo.`],
      bloques: bloquesAC
    });
  }
  const esDescansos = vistaInformes === 'descansos';
  const seccion = textoSeccionInforme(esDescansos ? 'DESCANSOS' : 'LISTADO POR CANTIDAD DE EMBARQUES');
  // v8.7: descargar EXACTAMENTE lo que se ve (con el orden elegido en el selector)
  const contenido = esDescansos ? ordenarDescansos(seccion, ordenDescansos) : ordenarEmbarques(seccion, ordenEmbarques);
  // v8.18: estructura por BLOQUES para la impresión — pre (resumen/títulos a
  // ancho completo) y bloques [cabecera del agente, …su información…]; el
  // servidor los aparea izquierda/derecha con los nombres a la misma altura
  const pre = [];
  const bloques = [];
  let blk = null;
  let nActual = 0;
  const nDe = []; // v9.3: N de cada bloque, para ordenar dentro de cada grupo
  const cerrarBlk = () => { if (blk) { bloques.push(blk); blk = null; } };
  contenido.split('\n').forEach(l => {
    const t = l.trim();
    if (!t) { cerrarBlk(); return; }
    if (esDescansos) {
      if (/^[^ ]/.test(l)) {
        cerrarBlk();
        if (/^[▶👥]/.test(t)) pre.push(l);
        else blk = [l];
        return;
      }
      if (blk) blk.push(l);
      return;
    }
    // Embarques (v9.1): el rótulo «N embarques:» ya NO va suelto a ancho
    // completo — se une a la cabecera de cada agente («6 embarques: NOMBRE
    // (horario)») y los «con …» bajan a su propia línea; resumen 👥 y «— Sin
    // asignación» quedan a ancho completo. Cuerpo sin la indentación de
    // pantalla. (La pestaña en pantalla NO cambia: solo el Excel.)
    const mR = t.match(/^(\d+)\s+embarques?:\s*$/);
    if (mR) { cerrarBlk(); nActual = parseInt(mR[1], 10) || 0; return; }
    if (/^[^ ]/.test(l)) { cerrarBlk(); pre.push(l); return; }
    if (/^ {2}\S/.test(l) && !/^ {4}/.test(l)) {
      cerrarBlk();
      // v22: el sufijo « — AUTO CHECK-IN» (los 0 embarques del mostrador)
      // sale de la línea; sus bloques van bajo la sección «AUTO CHECK-IN».
      const mAC = t.match(/\s*—\s*AUTO CHECK-IN\s*$/);
      const esAC = !!mAC;
      const tSin = mAC ? t.slice(0, mAC.index) : t;
      let base = tSin, con = '', n = nActual;
      // orden alfabético/entrada: «NOMBRE (…) — N embarques, con/siempre con …» (v8.17)
      const mE = tSin.match(/^(.*?\))\s*—\s*(\d+)\s+embarques?(?:,\s*((?:siempre\s+)?con\b.*))?$/);
      if (mE) { base = mE[1]; n = parseInt(mE[2], 10) || 0; con = mE[3] || ''; }
      else { const mC = tSin.match(/^(.*?),\s*((?:siempre\s+)?con\b.*)$/); if (mC) { base = mC[1]; con = mC[2]; } }
      blk = [`${n} embarque${n === 1 ? '' : 's'}: ${base}`];
      if (esAC) blk.ac = true;
      if (con) blk.push(con.charAt(0).toUpperCase() + con.slice(1));
      nDe.push(n);
      return;
    }
    if (blk) blk.push(l.replace(/^\s+/, ''));
  });
  cerrarBlk();
  // v9.3: con el orden por defecto («nº de embarques»), DENTRO de cada grupo
  // los agentes van por horario de entrada — el mismo criterio que siguen los
  // de más de un embarque — y los de 1 o 0 embarques dejan de quedar
  // salteados. Orden ESTABLE (los empates conservan el orden del informe).
  // En alfabético/horario de entrada no se toca nada: ya están ordenados.
  if (!esDescansos && ordenEmbarques === 'embarques' && nDe.length === bloques.length) {
    const horaDe = bl => { const m = bl[0].match(/\d{2}:\d{2}/); return m ? m[0] : '99:99'; };
    let a = 0;
    while (a < bloques.length) {
      let b = a + 1;
      while (b < bloques.length && nDe[b] === nDe[a]) b++;
      const run = bloques.slice(a, b).map((bl, k) => ({ bl, k, h: horaDe(bl) }));
      run.sort((x, y) => (x.h < y.h ? -1 : x.h > y.h ? 1 : 0));
      run.forEach((o, k) => { bloques[a + k] = o.bl; });
      a = b;
    }
  }
  // v22: fila de sección «AUTO CHECK-IN» antes de sus bloques (solo en el
  // orden por defecto, donde quedan contiguos al final). El marcador «## …»
  // lo imprime el servidor a ancho completo, sin pareja, en negrita.
  if (!esDescansos && ordenEmbarques === 'embarques') {
    const iAC = bloques.findIndex(b => b.ac);
    if (iAC >= 0) bloques.splice(iAC, 0, ['## AUTO CHECK-IN']);
  }
  if (!contenido) { alert('Aún no hay informe que descargar. Genera la parrilla primero.'); return; }
  const titulo = esDescansos ? 'DESCANSOS DEL DÍA · DETALLE POR AGENTE' : 'LISTADO POR CANTIDAD DE EMBARQUES';
  return descargarExcelInforme({
    vista: vistaInformes,
    fecha: fechaParaArchivo(),
    cabecera: [titulo],
    filas: contenido.split('\n').map(l => [l]),
    anchos: [130],
    pre,
    bloques
  });
}

// v8.4: orden del panel Descansos (sin cambiar el formato: se reordenan los
// agentes DENTRO de cada grupo ▶)
let ordenDescansos = 'entrada'; // 'entrada' | 'embarques' | 'nombre'

function cambiarOrdenDescansos(v) {
  ordenDescansos = v === 'embarques' || v === 'nombre' ? v : 'entrada';
  pintarPanelInformes();
}

function parseDescansos(texto) {
  const pre = [];
  const grupos = [];
  let g = null, ag = null;
  texto.split('\n').forEach(l => {
    const t = l.trim();
    if (t.startsWith('▶')) {
      g = { titulo: l, agentes: [], cola: [] };
      grupos.push(g); ag = null; return;
    }
    if (!g) { pre.push(l); return; }
    if (t && !/^\s/.test(l) && !t.startsWith('👥')) {
      ag = { header: l, cuerpo: [] };
      g.agentes.push(ag); return;
    }
    if (ag) ag.cuerpo.push(l);
    else g.cola.push(l);
  });
  return { pre, grupos };
}

function claveOrdenDescansos(header, criterio) {
  if (criterio === 'embarques') { const m = header.match(/—\s*(\d+)\s+embarques/); return -(m ? +m[1] : 0); }
  if (criterio === 'nombre') return header.split(' (')[0].trim().toUpperCase();
  const m = header.match(/\d{2}:\d{2}/);
  return m ? m[0] : '99:99';
}

function ordenarDescansos(texto, criterio) {
  if (criterio !== 'embarques' && criterio !== 'nombre') return texto;
  const { pre, grupos } = parseDescansos(texto);
  const out = [...pre];
  grupos.forEach(g => {
    out.push('', g.titulo);
    const agentes = [...g.agentes].sort((a, b) => {
      const ka = claveOrdenDescansos(a.header, criterio), kb = claveOrdenDescansos(b.header, criterio);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    agentes.forEach(a => { out.push('', a.header, ...a.cuerpo); });
    out.push(...g.cola);
  });
  return out.join('\n').replace(/^\n+/, '');
}

// v8.5: orden también en Embarques (dentro de cada grupo "N embarques:")
let ordenEmbarques = 'embarques'; // 'embarques' | 'nombre' | 'entrada'

function cambiarOrdenEmbarques(v) {
  ordenEmbarques = v === 'nombre' || v === 'entrada' ? v : 'embarques';
  pintarPanelInformes();
}

function ordenarEmbarques(texto, criterio) {
  if (criterio !== 'nombre' && criterio !== 'entrada') return texto;
  // v8.15: orden GLOBAL — alfabético y horario de entrada reordenan TODA la
  // pestaña (Andrea S con 6 va antes que Estefi T con 7)
  // v8.17: la cantidad de embarques NO desaparece: se inserta en la propia
  // línea del agente al estilo Descansos — «NOMBRE (horario) — N embarques, …»
  const pre = [];
  const agentes = [];
  let ag = null;
  let enGrupos = false;
  let nActual = 0;
  texto.split('\n').forEach(l => {
    const t = l.trim();
    if (/^\d+\s+embarques?:\s*$/.test(t)) { nActual = parseInt(t, 10) || 0; enGrupos = true; ag = null; return; }
    if (!enGrupos) { pre.push(l); return; }
    if (t && /^\s{2}\S/.test(l) && !/^\s{4}/.test(l)) { ag = { header: l, cuerpo: [], n: nActual }; agentes.push(ag); return; }
    if (ag) ag.cuerpo.push(l);
  });
  const clave = h => criterio === 'nombre'
    ? h.trim().split(' (')[0].trim().toUpperCase()
    : (h.match(/\d{2}:\d{2}/) || ['99:99'])[0];
  agentes.sort((a, b) => {
    const ka = clave(a.header), kb = clave(b.header);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const out = [...pre];
  agentes.forEach(a => {
    const etiqueta = ` — ${a.n} embarque${a.n === 1 ? '' : 's'}`;
    if (!/— \d+ embarques?/.test(a.header)) a.header = a.header.replace(/\)/, ')' + etiqueta);
    while (a.cuerpo.length && !a.cuerpo[a.cuerpo.length - 1].trim()) a.cuerpo.pop();
    out.push('', a.header, ...a.cuerpo);
  });
  return out.join('\n').replace(/^\n+/, '');
}

function filasParrillaVertical() {
  // v12.2: columnas como el cuadrante nuevo — OP = STD−180, CP = STD−60 y
  // PRE-Q = STD−50. El inicio del embarque (STD−40) no se toca; el STD manda.
  const cpCol = 60;
  const preqCol = 50;
  const t2m = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  const m2t = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const orden = getFlightsForDate().map(f => ({ f, std: t2m(f.time) })).sort((a, b) => a.std - b.std);
  const filas = orden.map((d, i) => [
    i + 1,
    d.f.destination || '',
    d.f.number || '',
    m2t(d.std - 180),
    m2t(d.std - cpCol),
    _agCell(d.f),
    m2t(d.std - preqCol),
    d.f.time || '',
    (d.f.pax === null || d.f.pax === undefined || d.f.pax === '') ? '' : Number(d.f.pax)
  ]);
  return {
    cabecera: ['#', 'DESTINO', 'VUELO', 'OP', 'CP', 'AGENTES DEL EMBARQUE', 'PRE-Q', 'STD', 'PAX'],
    filas, resaltados: [], anchos: [5, 9, 8, 9, 9, 34, 8, 7, 6], congelar: 'A2'
  };
}

function filasParrillaHorizontal() {
  const [cierreMin] = ventanaEmbarque();
  const t2m = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  const datos = getFlightsForDate()
    .map(f => { let emb = t2m(f.time) - cierreMin; if (emb < 0) emb += 1440; return { f, std: t2m(f.time), emb }; })
    .sort((a, b) => a.std - b.std);
  const horas = [...new Set(datos.map(d => Math.floor(d.emb / 60)))].sort((a, b) => a - b);
  const slots = [];
  horas.forEach(h => { for (let m = 0; m < 60; m += 5) slots.push({ h, m, mins: h * 60 + m }); });

  // Una fila por AGENTE: todos sus embarques en su línea (como la parrilla operativa)
  const porAgente = new Map();
  datos.forEach(d => {
    (String(d.f.agents || '').split(',').map(s => s.trim()).filter(Boolean)).forEach(n => {
      if (!porAgente.has(n)) porAgente.set(n, []);
      porAgente.get(n).push(d);
    });
  });
  const filasAgentes = [...porAgente.entries()].sort((a, b) => {
    const ma = Math.min(...a[1].map(v => v.emb));
    const mb = Math.min(...b[1].map(v => v.emb));
    return ma - mb || a[0].localeCompare(b[0]);
  });
  const sinAsignar = datos.filter(d => (String(d.f.agents || '').split(',').map(s => s.trim()).filter(Boolean)).length === 0);

  const cabecera = ['#', 'Agente', ...slots.map(s => `${String(s.h).padStart(2, '0')}:${String(s.m).padStart(2, '0')}`)];
  const resaltados = [];
  let num = 0;
  const filaDe = (nombre, vuelos) => {
    num += 1;
    const fila = [num, nombre];
    slots.forEach(s => {
      const v = vuelos.find(d => s.mins >= d.emb && s.mins < d.std);
      if (v) {
        fila.push(s.mins === v.emb ? (v.f.destination || '') : '');
        resaltados.push([num + 1, fila.length]);
      } else {
        fila.push('');
      }
    });
    return fila;
  };
  const filas = filasAgentes.map(([nombre, vuelos]) => filaDe(nombre, vuelos));
  sinAsignar.forEach(d => filas.push(filaDe(`⚠ Sin asignar (${d.f.destination || ''} ${d.f.time || ''})`, [d])));

  return {
    cabecera, filas, resaltados,
    anchos: [4, 18, ...slots.map(() => 5)], congelar: 'C2'
  };
}

// Un solo botón ⇩: descarga la parrilla en .xlsx según la vista activa
async function descargarParrilla() {
  if (vistaInformes) return descargarInformeAbierto(); // v8.2: ⇩ descarga el panel abierto
  const vertical = vistaParrilla !== 'horizontal';
  const datos = vertical ? filasParrillaVertical() : filasParrillaHorizontal();
  if (!datos.filas.length) { alert('No hay vuelos en la parrilla para descargar.'); return; }
  const backendInput = document.getElementById('backendUrl');
  const backendUrl = backendInput ? backendInput.value.trim() : 'https://aeroshift-backend.onrender.com';
  try {
    const response = await fetch(`${backendUrl}/export-parrilla-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vista: vertical ? 'vertical' : 'horizontal',
        fecha: fechaParaArchivo(),
        cabecera: datos.cabecera,
        filas: datos.filas,
        resaltados: datos.resaltados,
        anchos: datos.anchos,
        congelar: datos.congelar
      })
    });
    if (!response.ok) {
      let mensaje = 'No se pudo generar el archivo Excel.';
      try { const err = await response.json(); mensaje = err.detail || mensaje; } catch (_) {}
      throw new Error(mensaje);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const m = disposition.match(/filename="?([^";]+)"?/i);
    const nombre = m ? m[1] : `parrilla_${vertical ? 'vertical' : 'horizontal'}_${fechaParaArchivo()}.xlsx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (error) {
    console.error('descargarParrilla:', error);
    alert(error && error.message ? error.message : 'No se pudo generar el archivo Excel.');
  }
}

function renderAgents() {
  const container = document.getElementById('agentList');
  
  if (state.agents.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4-4v2"/><circle cx="9" cy="7" r="4"/>
        </svg>
        <p>Sin agentes</p>
        <small>Pulsa + para añadir</small>
      </div>`;
    return;
  }

  // Solo agentes de EMBARQUE: los administrativos de oficina (TKT/LL/OPS…),
  // los excluidos y los «sin embarque» no figuran en este panel.
  const visibles = state.agents.filter(esAgenteDeEmbarque);
  if (visibles.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>Sin agentes de embarque</p>
        <small>Aquí solo figura el personal que embarca (los puestos de oficina no)</small>
      </div>`;
    return;
  }
  container.innerHTML = visibles.map((agent, i) => {
    const color = AVATAR_COLORS[i % AVATAR_COLORS.length];
    const initials = agent.name.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();

    return `
      <div class="agent-card" data-agent-id="${agent.id}">
        <div class="agent-avatar" style="background:${color}">${initials}</div>
        <div class="agent-info">
          <div class="agent-name">${escapeHtml(agent.name)}</div>
          <div class="agent-code">🕐 ${escapeHtml(agent.hours || 'Sin horario')}</div>
        </div>
      </div>`;
  }).join('');

  // Nota: los datos vienen del cuadrante validado (solo lectura aquí).
  container.innerHTML += `<div style="padding:10px 6px; font-size:10.5px; color:#6b7280; text-align:center;">Datos del cuadrante de turnos validado · solo lectura</div>`;
}

// ===== RENDER FLIGHTS =====
function renderFlights() {
  const container = document.getElementById('flightList');
  const date = document.getElementById('currentDate').value;
  const assignments = state.assignments[date] || {};
  const dateFlights = getFlightsForDate();

  if (dateFlights.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M17.8 19.2L16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.4-.1.8.3 1.1L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.7.5 1.1.3l.5-.3c.4-.2.5-.6.5-1.1z"/></svg>
        <p>Sin embarques</p>
        <small>Pulsa + para añadir vuelos</small>
      </div>`;
    return;
  }

  // Sort by time
  const sorted = [...dateFlights].sort((a, b) => a.time.localeCompare(b.time));

  const [cierreMin] = ventanaEmbarque(); // hora de embarque = STD − cierre
  const t2mCard = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  const m2tCard = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const normH = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  container.innerHTML = sorted.map(flight => {
    const assignedAgentId = assignments[flight.id];
    const agent = assignedAgentId ? state.agents.find(a => a.id === assignedAgentId) : null;
    const isAssigned = !!agent;
    // Nomenclatura: FR conserva su color; cualquier otra compañía, ROJO.
    const prefijo = (String(flight.number || '').match(/^[A-Za-z]{2}/) || [''])[0].toUpperCase();
    const esFR = prefijo === 'FR';
    const airlineColor = esFR ? (AIRLINE_COLORS.FR || '#f5a623') : '#ef4444';
    // TODOS los agentes del embarque (desde el cruce del motor)
    const nombresAg = String(flight.agents || '').split(',').map(s => s.trim()).filter(Boolean);
    let _embCalc = t2mCard(flight.time) - cierreMin;
    if (_embCalc < 0) _embCalc += 1440;
    const horaEmbarque = m2tCard(_embCalc);

    return `
      <div class="flight-card ${isAssigned ? 'assigned' : ''}">
        <div class="flight-card-header">
          <span class="flight-number">${escapeHtml(flight.destination)}</span>
          <span class="flight-time" title="STD ${escapeHtml(flight.time || '')} · Embarque ${horaEmbarque}">${horaEmbarque}</span>
        </div>
        <div class="flight-details">
          <span class="flight-airline-badge" style="background:${airlineColor}">${escapeHtml(prefijo || flight.airline)}</span>
          <span class="flight-gate">🚪 ${escapeHtml(flight.gate)}</span>
          <span class="flight-dest${esFR ? '' : ' ext'}" ${esFR ? '' : 'style="color:#ef4444;"'}>${escapeHtml(flight.number)}</span>
          <span class="flight-type-badge ${flight.type}">${flight.type === 'departure' ? 'SAL' : 'LLE'}</span>
        </div>
        ${(nombresAg.length > 0 ? nombresAg : (isAssigned ? [agent.name] : [])).map(n => {
          const agH = state.agents.find(a => normH(a.name) === normH(n));
          const horario = agH && agH.hours ? agH.hours : '';
          return `
          <div class="flight-assigned-agent">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4-4v2"/><circle cx="12" cy="7" r="4"/></svg>
            ${escapeHtml(n)}
            ${horario ? `<span style="margin-left:auto; color:#9CA3B4; font-size:10px; font-weight:600; white-space:nowrap;">🕐 ${escapeHtml(horario)}</span>` : ''}
          </div>`;
        }).join('')}
      </div>`;
  }).join('');
}

// ===== RENDER SCHEDULE =====
// Vista de la parrilla de resultados: 'vertical' (por defecto) u 'horizontal'
let vistaParrilla = localStorage.getItem('aeroshift_vista_parrilla') === 'horizontal' ? 'horizontal' : 'vertical';

function renderSchedule() {
  const tabla = document.getElementById('scheduleTable');
  if (tabla) tabla.classList.toggle('gantt-fijo', vistaParrilla === 'horizontal');
  pintarPanelInformes(); // v8.2: si hay pestaña de informe activa, sustituye a la tabla
  if (vistaInformes) return;
  if (vistaParrilla === 'horizontal') renderScheduleHorizontal();
  else renderScheduleVertical();
}

// ── Pestañas 😴 Descansos / ✈️ Embarques (v8.2): el informe de texto, fuera del modal ──
let vistaInformes = null; // 'descansos' | 'embarques' | null (tabla normal)

function cambiarVistaInformes(pane) {
  vistaInformes = vistaInformes === pane ? null : pane; // clic repetido → volver a la tabla
  actualizarBotonesVista();
  renderSchedule();
}

function actualizarBotonesVista() {
  const bd = document.getElementById('btnVistaDescansos');
  const be = document.getElementById('btnVistaEmbarques');
  const ba = document.getElementById('btnVistaAutoCheckin');
  const bv = document.getElementById('btnVistaVertical');
  const bh = document.getElementById('btnVistaHorizontal');
  if (bd) bd.classList.toggle('active', vistaInformes === 'descansos');
  if (be) be.classList.toggle('active', vistaInformes === 'embarques');
  if (ba) ba.classList.toggle('active', vistaInformes === 'autocheckin');
  if (bv) bv.classList.toggle('active', !vistaInformes && vistaParrilla === 'vertical');
  if (bh) bh.classList.toggle('active', !vistaInformes && vistaParrilla === 'horizontal');
}

// Extrae una sección del informe de texto (entre sus separadores ═)
function textoSeccionInforme(titulo) {
  const lineas = String((ultimoInforme && ultimoInforme.texto) || '').split('\n');
  const i = lineas.findIndex(l => l.trim() === titulo);
  if (i < 0) return '';
  let inicio = i + 1;
  if (/^═{8,}\s*$/.test((lineas[inicio] || '').trim())) inicio++;
  while (inicio < lineas.length && !lineas[inicio].trim()) inicio++;
  let fin = lineas.length;
  for (let k = inicio; k < lineas.length; k++) {
    if (/^═{8,}\s*$/.test(lineas[k].trim())) { fin = k; break; }
  }
  while (fin > inicio && !lineas[fin - 1].trim()) fin--;
  return lineas.slice(inicio, fin).join('\n');
}

function pintarLineasInforme(texto) {
  if (!texto) return '<div style="color:#6b7280; font-size:12.5px;">Aún no hay informe. Genera la parrilla (o consulta 📋 Informe) y aparecerá aquí el detalle completo.</div>';
  return texto.split('\n').map(l => {
    if (!l.trim()) return '<div style="height:8px;"></div>';
    const t = escapeHtml(l.replace(/\s+$/, ''));
    if (/^═{8,}$|^─{8,}$/.test(l.trim())) return `<div style="color:#2d3148;">${t}</div>`;
    if (l.includes('⚠')) return `<div style="color:#ef4444;">${t}</div>`;
    if (!/^\s/.test(l)) return `<div style="color:#e8eaf0; font-weight:700; margin-top:6px;">${t}</div>`;
    // v8.18: en Embarques el nombre + horario también van en blanco y negrita
    if (/^ {2}[A-ZÁÉÍÓÚÑÜ0-9]/.test(l) && !/^ {4}/.test(l) && /\d{2}:\d{2}\s*[-–—]\s*\d{2}:\d{2}/.test(l)) return `<div style="color:#e8eaf0; font-weight:700; margin-top:6px;">${t}</div>`;
    return `<div style="color:#9CA3B4;">${t}</div>`;
  }).join('');
}

// v18: pestaña Auto Check-In — agentes disponibles fuera de embarques por
// tramos horarios sobre la ventana operativa del día (datos del backend:
// hasta prepararacion antes de embarcar y desde STD+cobertura después).
function renderAutoCheckinPane(ac) {
  if (!ac || !Array.isArray(ac.tramos) || ac.tramos.length === 0) {
    return '<div style="color:#6b7280; font-size:12.5px;">Aún no hay informe. Genera la parrilla y esta vista mostrará, hora a hora, los agentes disponibles para auto check-in.</div>';
  }
  const leyenda = '<div style="color:#9CA3B4; font-size:12px; margin-bottom:6px;">' +
    `Ventana operativa: ${escapeHtml(ac.ventana.desde)} – ${escapeHtml(ac.ventana.hasta)} · Agentes fuera de embarques en cada tramo.` +
    '</div>';
  const bloques = ac.tramos.map(tr => {
    // v19: alertas de tramo descubierto (sin nadie en el mostrador) justo
    // debajo del título del tramo; sin emojis en las líneas de agentes.
    const alertas = (tr.descubiertos || []).map(d =>
      `<div style="color:#f59e0b; font-weight:700;">⚠️ ${escapeHtml(d.desde)} - ${escapeHtml(d.hasta)} ${escapeHtml(d.pct)} tramo descubierto.</div>`
    ).join('');
    const lineas = (tr.agentes || []).map(a =>
      `<div style="color:#9CA3B4;"><span style="color:#e8eaf0; font-weight:700;">${escapeHtml(a.nombre)}:</span> ${escapeHtml(a.intervalos)}: <span style="color:#e8eaf0;">${escapeHtml(a.pct)}</span></div>`
    ).join('');
    return `<div style="margin-top:10px;"><div style="color:#f5c518; font-weight:700;">${escapeHtml(tr.desde)} - ${escapeHtml(tr.hasta)}: ${tr.total} agente${tr.total === 1 ? '' : 's'}</div>${alertas}${lineas || '<div style="color:#6b7280;">Sin agentes disponibles</div>'}</div>`;
  }).join('');
  return leyenda + bloques;
}

function pintarPanelAutoCheckin() {
  const panel = document.getElementById('panelInformes');
  if (!panel) return;
  const ac = ultimoInforme && ultimoInforme.autocheckin;
  panel.innerHTML =
    `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px;">
       <div style="color:#9CA3B4; font-size:11px; letter-spacing:1px; font-weight:700;">AUTO CHECK-IN · AGENTES DISPONIBLES POR HORA</div>
     </div>` +
    `<div style="font-family:'Consolas','Courier New',monospace; font-size:12.5px; line-height:1.5;">${renderAutoCheckinPane(ac)}</div>` +
    `<button id="btnSubirArriba" onclick="var p=document.getElementById('panelInformes'); if(p&&p.scrollHeight>p.clientHeight){p.scrollTo({top:0,behavior:'smooth'});} window.scrollTo({top:0,behavior:'smooth'}); var w=document.querySelector('.schedule-wrapper'); if(w&&w.scrollHeight>w.clientHeight) w.scrollTo({top:0,behavior:'smooth'});" title="Volver arriba" aria-label="Volver arriba" style="position: sticky; bottom: 10px; margin-left: auto; margin-top: 12px; display: block; width: 38px; height: 38px; border: none; border-radius: 50%; background: #378add; color: #ffffff; font-size: 17px; font-weight: 900; line-height: 1; cursor: pointer; box-shadow: 0 4px 12px rgba(0,0,0,0.35); transition: all 0.15s; padding: 0;" onmouseover="this.style.background='#1e70c5'; this.style.transform='translateY(-1px)'" onmouseout="this.style.background='#378add'; this.style.transform='none'">↑</button>`;
  panel.style.display = 'block';
  const wrapper = document.querySelector('.schedule-wrapper');
  if (wrapper) wrapper.style.display = 'none';
}

function pintarPanelInformes() {
  const panel = document.getElementById('panelInformes');
  const wrapper = document.querySelector('.schedule-wrapper');
  if (!panel) return;
  if (!vistaInformes) { panel.style.display = 'none'; if (wrapper) wrapper.style.display = ''; return; }
  if (vistaInformes === 'autocheckin') { pintarPanelAutoCheckin(); return; }
  const esDescansos = vistaInformes === 'descansos';
  const textoSeccion = textoSeccionInforme(esDescansos ? 'DESCANSOS' : 'LISTADO POR CANTIDAD DE EMBARQUES');
  const contenido = esDescansos
    ? ordenarDescansos(textoSeccion, ordenDescansos)
    : ordenarEmbarques(textoSeccion, ordenEmbarques);
  const sub = esDescansos
    ? 'DESCANSOS DEL DÍA · DETALLE POR AGENTE'
    : 'LISTADO POR CANTIDAD DE EMBARQUES';
  const estilosSel = 'background:#121212; color:#9CA3B4; border:1px solid #888888; border-radius:6px; padding:5px 8px; font-size:11px; font-family:inherit; cursor:pointer;';
  const selector = !textoSeccion ? '' : (esDescansos
    ? `<select onchange="cambiarOrdenDescansos(this.value)" style="${estilosSel}">
         <option value="entrada"${ordenDescansos === 'entrada' ? ' selected' : ''}>Orden: horario de entrada</option>
         <option value="embarques"${ordenDescansos === 'embarques' ? ' selected' : ''}>Orden: nº de embarques</option>
         <option value="nombre"${ordenDescansos === 'nombre' ? ' selected' : ''}>Orden: alfabético</option>
       </select>`
    : `<select onchange="cambiarOrdenEmbarques(this.value)" style="${estilosSel}">
         <option value="embarques"${ordenEmbarques === 'embarques' ? ' selected' : ''}>Orden: nº de embarques</option>
         <option value="nombre"${ordenEmbarques === 'nombre' ? ' selected' : ''}>Orden: alfabético</option>
         <option value="entrada"${ordenEmbarques === 'entrada' ? ' selected' : ''}>Orden: horario de entrada</option>
       </select>`);
  panel.innerHTML =
    `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px;">
       <div style="color:#9CA3B4; font-size:11px; letter-spacing:1px; font-weight:700;">${sub}</div>${selector}
     </div>` +
    `<div style="font-family:'Consolas','Courier New',monospace; font-size:12.5px; line-height:1.5; white-space:pre-wrap;">${pintarLineasInforme(contenido)}</div>` +
    // v8.14: botón «subir» DENTRO del cuadrante (sticky, esquina inferior
    // derecha del panel) y AZUL AeroShift con el hover del botón Informe.
    // v8.14b: el scroll que hay que subir es EL DEL PROPIO panelInformes
    // (tiene overflow:auto) — no la ventana: por eso antes no hacía nada.
    `<button id="btnSubirArriba" onclick="var p=document.getElementById('panelInformes'); if(p&&p.scrollHeight>p.clientHeight){p.scrollTo({top:0,behavior:'smooth'});} window.scrollTo({top:0,behavior:'smooth'}); var w=document.querySelector('.schedule-wrapper'); if(w&&w.scrollHeight>w.clientHeight) w.scrollTo({top:0,behavior:'smooth'});" title="Volver arriba" aria-label="Volver arriba" style="position: sticky; bottom: 10px; margin-left: auto; margin-top: 12px; display: block; width: 38px; height: 38px; border: none; border-radius: 50%; background: #378add; color: #ffffff; font-size: 17px; font-weight: 900; line-height: 1; cursor: pointer; box-shadow: 0 4px 12px rgba(0,0,0,0.35); transition: all 0.15s; padding: 0;" onmouseover="this.style.background='#1e70c5'; this.style.transform='translateY(-1px)'" onmouseout="this.style.background='#378add'; this.style.transform='none'">↑</button>`;
  panel.style.display = 'block';
  if (wrapper) wrapper.style.display = 'none';
}

// Conmutador de vista (botones Vertical / Horizontal de las pestañas)
function cambiarVistaParrilla(vista) {
  vistaInformes = null; // v8.2: elegir Vertical/Horizontal cierra el panel de informes
  vistaParrilla = vista === 'horizontal' ? 'horizontal' : 'vertical';
  localStorage.setItem('aeroshift_vista_parrilla', vistaParrilla);
  // v21: UN SOLO botón activo en toda la barra — actualizarBotonesVista()
  // apaga también el botón de informes que quedara «atascado» en azul
  // (p. ej. Embarques) al volver a Vertical/Horizontal.
  actualizarBotonesVista();
  renderSchedule();
}

function renderScheduleVertical() {
  // Modelo VERTICAL (como la parrilla de vuelos impresa): una fila por vuelo,
  // ordenada por STD, con los agentes asignados en la columna central.
  let flights = getFlightsForDate();
  if (currentShiftFilter !== 'all') {
    flights = flights.filter(f => vueloEnTurno(f.time, currentShiftFilter));
  }
  // Orden por STD real (minutos): el compare de texto fallaba con horas sin
  // cero ("12:10" < "5:45"). Los empates (misma hora) conservan el orden de
  // la parrilla de vuelos (sort estable).
  const pv_t2m = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  flights = [...flights].sort((a, b) => pv_t2m(a.time) - pv_t2m(b.time));

  const thead = document.getElementById('scheduleHead');
  thead.innerHTML = `
    <tr>
      <th class="pv-num">#</th>
      <th class="pv-dest">DESTINO</th>
      <th class="pv-vuelo">VUELO</th>
      <th class="pv-hora">OP</th>
      <th class="pv-hora">CP</th>
      <th class="pv-agentes">AGENTES DEL EMBARQUE</th>
      <th class="pv-hora">PRE-Q</th>
      <th class="pv-hora">STD</th>
      <th class="pv-pax">PAX</th>
    </tr>`;

  const tbody = document.getElementById('scheduleBody');
  if (flights.length === 0) {
    const hayVuelos = getFlightsForDate().length > 0;
    tbody.innerHTML = `
      <tr>
        <td colspan="9" class="pv-vacio">
          <p>${hayVuelos ? 'Sin vuelos en este turno' : 'Sin vuelos para este día'}</p>
          <small>${hayVuelos ? 'Prueba con otro turno (Todos / Mañana / Tarde / Noche)' : 'Sube la parrilla de vuelos y genera para ver los agentes asignados'}</small>
        </td>
      </tr>`;
    return;
  }

  // v12.2: columnas como el cuadrante nuevo — OP = STD−180, CP = STD−60 y
  // PRE-Q = STD−50. El inicio del embarque (STD−40) sigue intacto en Gantt
  // e informe; el STD es el que manda.
  const CP_MIN = 60;
  const OP_MIN = 180;
  const PREQ_MIN = 50;
  const t2m = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  const m2t = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

  const normV = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  const horarioDe = n => {
    const a = state.agents.find(x => normV(x.name) === normV(n));
    return a && a.hours ? a.hours : '';
  };
  tbody.innerHTML = flights.map((f, idx) => {
    const std = t2m(f.time);
    const nombres = String(f.agents || '').split(',').map(s => s.trim()).filter(Boolean);
    const agentes = nombres.length > 0
      ? nombres.map(n => {
        const h = horarioDe(n);
        return `<span class="pv-chip${h ? ' pv-tip' : ''}">${escapeHtml(n)}${h ? `<span class="pv-tip-box">🕐 ${escapeHtml(h)}</span>` : ''}</span>`;
      }).join('')
      : '<span class="pv-sin">⚠ Sin asignar</span>';
    const prefijo = (String(f.number || '').match(/^[A-Za-z]{2}/) || [''])[0].toUpperCase();
    const esFR = prefijo === 'FR';
    return `
      <tr class="pv-row${nombres.length > 0 ? '' : ' pv-row-sin'}">
        <td class="pv-num">${idx + 1}</td>
        <td class="pv-dest">${escapeHtml(f.destination || '')}</td>
        <td class="pv-vuelo${esFR ? '' : ' pv-vuelo-ext'}">${escapeHtml(f.number || '')}</td>
        <td class="pv-hora">${m2t(std - OP_MIN)}</td>
        <td class="pv-hora">${m2t(std - CP_MIN)}</td>
        <td class="pv-agentes">${agentes}</td>
        <td class="pv-hora">${m2t(std - PREQ_MIN)}</td>
        <td class="pv-hora">${escapeHtml(f.time || '')}</td>
        <td class="pv-pax">${f.pax === null || f.pax === undefined || f.pax === '' ? '—' : Number(f.pax)}</td>
      </tr>`;
  }).join('');
}

// ¿El vuelo cae dentro del turno seleccionado? (Mañana 06–14, Tarde 14–22, Noche 22–06)
function vueloEnTurno(time, turno) {
  const p = String(time || '').split(':').map(Number);
  const mins = (p[0] || 0) * 60 + (p[1] || 0);
  if (turno === 'morning') return mins >= 360 && mins < 840;
  if (turno === 'afternoon') return mins >= 840 && mins < 1320;
  if (turno === 'night') return mins >= 1320 || mins < 360;
  return true;
}

// Ventana de embarque guardada (defecto fijo: STD−40 → STD−15)
function ventanaEmbarque() {
  try {
    const r = JSON.parse(localStorage.getItem('aeroshift_reglas') || '{}');
    return [Number(r.emb_inicio_antes_std) || 40, Number(r.emb_fin_antes_std) || 15];
  } catch (e) { return [40, 15]; }
}

// Modelo HORIZONTAL (Gantt): agentes en filas, horas en columnas, con los
// vuelos colocados en su franja. Solo agentes de EMBARQUE (los de oficina
// no embarcan y no figuran).
function renderScheduleHorizontal() {
  // Gantt POR VUELO (v7.4): filas = vuelos por hora de salida; primera
  // columna con las iniciales de color de los agentes asignados a los
  // costados y los nombres apilados en el centro; cortes FIJOS de 5 min
  // (2 mm); la tarjeta del vuelo (DESTINO + hora de embarque) desborda
  // sobre los cortes vecinos; tooltip: DESTINO — VUELO — STD.
  const [cierreMin] = ventanaEmbarque(); // hora de embarque = STD − cierre (defecto 40)
  const t2m = s => { const p = String(s || '').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
  const m2t = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();

  let vuelos = getFlightsForDate();
  if (currentShiftFilter !== 'all') {
    vuelos = vuelos.filter(f => vueloEnTurno(f.time, currentShiftFilter));
  }
  const datos = vuelos
    .map(f => {
      let emb = t2m(f.time) - cierreMin;
      if (emb < 0) emb += 1440; // salidas pasadas medianoche: embarque el día anterior
      return { f, std: t2m(f.time), emb };
    })
    .sort((a, b) => a.std - b.std); // orden estable: empates = orden de la parrilla

  const thead = document.getElementById('scheduleHead');
  const tbody = document.getElementById('scheduleBody');

  if (datos.length === 0) {
    thead.innerHTML = '<tr><th>Agentes</th></tr>';
    tbody.innerHTML = `<tr><td style="text-align:center; padding:60px; color:var(--text-muted)">Sin vuelos para este día o turno</td></tr>`;
    return;
  }

  // Solo las horas que tienen al menos un embarque
  const horas = [...new Set(datos.map(d => Math.floor(d.emb / 60)))].sort((a, b) => a - b);
  const slots = [];
  horas.forEach(h => { for (let m = 0; m < 60; m += 5) slots.push({ h, m, mins: h * 60 + m }); });

  thead.innerHTML = `
    <tr>
      <th rowspan="2" class="gh-agentes-th" style="text-align:center;">#&nbsp;&nbsp;Agentes</th>
      ${horas.map(h => `<th colSpan="12" class="hour-mark">${String(h).padStart(2, '0')}:00</th>`).join('')}
    </tr>
    <tr>
      ${slots.map(s => `<th class="gh-min${s.m === 0 ? ' gh-min-hora' : ''}" title="${m2t(s.mins)}">${String(s.m).padStart(2, '0')}</th>`).join('')}
    </tr>`;

  // Color de avatar por agente (como el panel lateral), buscándolo por nombre
  const colorPorNombre = (nombre) => {
    const clave = norm(nombre);
    const idx = state.agents.findIndex(a => norm(a.name) === clave);
    const ag = idx >= 0 ? state.agents[idx] : null;
    return {
      color: AVATAR_COLORS[(idx >= 0 ? idx : 0) % AVATAR_COLORS.length],
      inicial: (String(nombre || '').trim()[0] || '?').toUpperCase(),
      horario: ag ? (ag.hours || '') : ''
    };
  };

  // Una fila POR AGENTE: todos sus embarques visibles en su línea (v7.10)
  const porAgente = new Map();
  datos.forEach(d => {
    (String(d.f.agents || '').split(',').map(s => s.trim()).filter(Boolean)).forEach(n => {
      if (!porAgente.has(n)) porAgente.set(n, { nombre: n, vuelos: [] });
      porAgente.get(n).vuelos.push(d);
    });
  });
  const filasAgentes = [...porAgente.values()].sort((a, b) => {
    const ma = Math.min(...a.vuelos.map(v => v.emb));
    const mb = Math.min(...b.vuelos.map(v => v.emb));
    return ma - mb || a.nombre.localeCompare(b.nombre);
  });
  const sinAsignar = datos.filter(d => (String(d.f.agents || '').split(',').map(s => s.trim()).filter(Boolean)).length === 0);

  const chipVuelo = d => {
    const airline = (String(d.f.number || '').match(/^[A-Za-z]{2}/) || [''])[0].toUpperCase();
    const colorVuelo = airline === 'FR' ? (AIRLINE_COLORS.FR || '#f5a623') : '#ef4444'; // no-FR → rojo
    const ags = String(d.f.agents || '').split(',').map(s => s.trim()).filter(Boolean).join(' / ');
    const titulo = `${d.f.destination || ''} — ${d.f.number || ''} — STD ${m2t(d.std)}${ags ? '\n' + ags : ''}`; // 2.ª línea: agentes del vuelo
    return `<div class="gh-flight-card" style="border-color:${colorVuelo}; background:${colorVuelo}18;" title="${escapeHtml(titulo)}"><span class="gh-destino" style="color:${colorVuelo}">${escapeHtml(d.f.destination || '')}</span><span class="gh-emb" style="color:${colorVuelo}">${m2t(d.emb)}</span></div>`;
  };
  const celdasDe = vuelosDelAgente => slots.map(s => {
    const d = vuelosDelAgente.find(v => v.emb === s.mins);
    return `<td class="${d ? 'gh-celda' : 'gh-vacia'}">${d ? chipVuelo(d) : ''}</td>`;
  }).join('');

  let numFila = 0;
  tbody.innerHTML =
    filasAgentes.map(fa => {
      numFila += 1;
      const info = colorPorNombre(fa.nombre);
      return `
      <tr class="gh-row">
        <td class="gh-agentes">
          <div class="gh-fila-ag"><span class="gh-num-linea">${numFila}</span>
            <div class="gh-avatar" style="background:${info.color}" title="${escapeHtml(fa.nombre)}${info.horario ? ' · ' + escapeHtml(info.horario) : ''}">${info.inicial}</div>
            <div class="gh-nombres"><div class="gh-nombre">${escapeHtml(fa.nombre)}</div></div>
          </div>
        </td>
        ${celdasDe(fa.vuelos)}
      </tr>`;
    }).join('') +
    sinAsignar.map(d => {
      numFila += 1;
      return `
      <tr class="gh-row pv-row-sin">
        <td class="gh-agentes">
          <div class="gh-fila-ag"><span class="gh-num-linea">${numFila}</span>
            <div class="gh-nombres"><div class="pv-sin">⚠ Sin asignar</div></div>
          </div>
        </td>
        ${celdasDe([d])}
      </tr>`;
    }).join('');
}

function scrollToFirstFlight(flights, slots) {
  if (flights.length === 0) return;
  
  const sorted = [...flights].sort((a, b) => a.time.localeCompare(b.time));
  const firstTime = sorted[0].time;
  const [fh, fm] = firstTime.split(':').map(Number);
  const slotIndex = slots.findIndex(s => s.hour === fh && s.minute === fm);
  
  if (slotIndex > 0) {
    const container = document.getElementById('scheduleContainer');
    const cellWidth = 55; // approx
    const scrollTarget = Math.max(0, (slotIndex - 2) * cellWidth + 180);
    setTimeout(() => {
      container.parentElement.scrollLeft = scrollTarget;
    }, 100);
  }
}

// ===== FILTERS =====
function getAgentsForShift(shift) {
  if (shift === 'all') return [...state.agents];
  return state.agents.filter(a => a.shifts.includes(shift));
}

function getFlightsForDate() {
  // All flights (we use the same flights for demo, in real app would filter by date)
  return state.flights;
}

function getAgentFlightsForDate(agentId, date) {
  const assignments = state.assignments[date] || {};
  const flightIds = Object.entries(assignments)
    .filter(([_, aId]) => aId === agentId)
    .map(([fId]) => parseInt(fId));
  
  return state.flights.filter(f => flightIds.includes(f.id));
}

function filterShift(shift, btn) {
  currentShiftFilter = shift;
  document.querySelectorAll('.shift-tab').forEach(t => t.classList.remove('active'));
  btn.classList.add('active');
  renderSchedule();
  updateStats();
}

// ===== DRAG & DROP =====
function onFlightDragStart(e, flightId) {
  dragData = { flightId };
  e.dataTransfer.effectAllowed = 'move';
  e.target.classList.add('dragging');
}

function onFlightDragEnd(e) {
  e.target.classList.remove('dragging');
  dragData = null;
}

function onCellDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  e.currentTarget.classList.add('drop-target');
}

function onCellDrop(e, agentId, timeSlot) {
  e.preventDefault();
  e.currentTarget.classList.remove('drop-target');
  
  if (!dragData) return;
  
  const date = document.getElementById('currentDate').value;
  if (!state.assignments[date]) state.assignments[date] = {};
  
  // Assign flight to agent
  state.assignments[date][dragData.flightId] = agentId;
  
  saveData();
  renderAll();
}

// Click on empty cell to quick-assign
function onCellClick(agentId, timeSlot) {
  const date = document.getElementById('currentDate').value;
  const assignments = state.assignments[date] || {};
  
  // Find unassigned flights near this time slot
  const [h, m] = timeSlot.split(':').map(Number);
  const unassigned = state.flights.filter(f => {
    if (assignments[f.id]) return false;
    const [fh, fm] = f.time.split(':').map(Number);
    return fh === h && Math.abs(fm - m) <= 30;
  });

  if (unassigned.length === 1) {
    // Auto-assign if only one unassigned flight at this time
    if (!state.assignments[date]) state.assignments[date] = {};
    state.assignments[date][unassigned[0].id] = agentId;
    saveData();
    renderAll();
  } else if (unassigned.length > 1) {
    // Show assignment modal for this flight
    openAssignModalForAgent(agentId, unassigned);
  }
}

// ===== MODALS =====
function openModal(id) {
  document.getElementById(id).classList.add('active');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('active');
  // Reset forms
  if (id === 'agentModal') resetAgentForm();
  if (id === 'flightModal') resetFlightForm();
}

// Close modal on overlay click
document.addEventListener('click', (e) => {
  if (e.target.classList.contains('modal-overlay')) {
    e.target.classList.remove('active');
  }
});

// ===== AGENT CRUD =====
function resetAgentForm() {
  document.getElementById('agentId').value = '';
  document.getElementById('agentName').value = '';
  document.getElementById('agentCode').value = '';
  document.getElementById('agentMorning').checked = true;
  document.getElementById('agentAfternoon').checked = false;
  document.getElementById('agentNight').checked = false;
  document.getElementById('agentAirline').value = '';
  document.getElementById('agentModalTitle').textContent = 'Nuevo Agente';
}

function saveAgent() {
  const id = document.getElementById('agentId').value;
  const name = document.getElementById('agentName').value.trim();
  const inicio = document.getElementById('agentInicio').value;
  const fin = document.getElementById('agentFin').value;
  const espec = [];
  if (document.getElementById('agentDepOPS').checked) espec.push('OPS');
  if (document.getElementById('agentDepTKT').checked) espec.push('TKT');
  if (document.getElementById('agentDepLL').checked) espec.push('LL');
  const airline = document.getElementById('agentAirline').value || 'FR';
  const hours = inicio && fin ? `${inicio}-${fin}` : '';

  if (!name) { alert('El nombre es obligatorio'); return; }
  if (!hours) { alert('Indica el horario laboral (inicio y fin).'); return; }

  if (id) {
    // Edit
    const agent = state.agents.find(a => a.id === parseInt(id));
    if (agent) {
      agent.name = name;
      agent.hours = hours;
      agent.espec = espec;
      agent.airline = airline;
      agent.role = agent.role || 'CSA';
      agent.canonical_role = agent.canonical_role || 'CSA';
      if (!agent.code) agent.code = 'AG-' + String(agent.id).padStart(3, '0');
    }
  } else {
    // Create
    const maxId = state.agents.reduce((max, a) => Math.max(max, a.id), 0);
    state.agents.push({ id: maxId + 1, name, code: 'AG-' + String(maxId + 1).padStart(3, '0'), hours, shifts: [], espec, airline, role: 'CSA', canonical_role: 'CSA' });
  }

  saveData();
  closeModal('agentModal');
  renderAll();
}

function editAgent(id) {
  const agent = state.agents.find(a => a.id === id);
  if (!agent) return;

  document.getElementById('agentId').value = agent.id;
  document.getElementById('agentName').value = agent.name;
  const bloque1 = String(agent.hours || '').split('/')[0].split('-');
  document.getElementById('agentInicio').value = (bloque1[0] || '').trim();
  document.getElementById('agentFin').value = (bloque1[1] || '').trim();
  const especAg = Array.isArray(agent.espec) ? agent.espec.map(x => String(x).toUpperCase()) : [];
  document.getElementById('agentDepOPS').checked = especAg.includes('OPS');
  document.getElementById('agentDepTKT').checked = especAg.includes('TKT');
  document.getElementById('agentDepLL').checked = especAg.includes('LL');
  document.getElementById('agentAirline').value = 'FR';
  document.getElementById('agentModalTitle').textContent = 'Editar Agente';
  
  openModal('agentModal');
}

function deleteAgent(id) {
  if (!confirm('¿Eliminar este agente?')) return;
  state.agents = state.agents.filter(a => a.id !== id);
  
  // Remove assignments
  Object.keys(state.assignments).forEach(date => {
    Object.keys(state.assignments[date]).forEach(fId => {
      if (state.assignments[date][fId] === id) {
        delete state.assignments[date][fId];
      }
    });
  });

  saveData();
  renderAll();
}

// ===== FLIGHT CRUD =====
function resetFlightForm() {
  document.getElementById('flightId').value = '';
  document.getElementById('flightAirline').value = 'IB';
  document.getElementById('flightNumber').value = '';
  document.getElementById('flightTime').value = '';
  document.getElementById('flightGate').value = '';
  document.getElementById('flightDestination').value = '';
  document.getElementById('flightType').value = 'departure';
  document.getElementById('flightModalTitle').textContent = 'Nuevo Embarque';
}

function saveFlight() {
  const id = document.getElementById('flightId').value;
  const airline = document.getElementById('flightAirline').value;
  const number = document.getElementById('flightNumber').value.trim();
  const time = document.getElementById('flightTime').value;
  const gate = document.getElementById('flightGate').value.trim();
  const destination = document.getElementById('flightDestination').value.trim();
  const type = document.getElementById('flightType').value;

  if (!number) { alert('El nº de vuelo es obligatorio'); return; }
  if (!time) { alert('La hora es obligatoria'); return; }
  if (!gate) { alert('La puerta/stand es obligatorio'); return; }

  if (id) {
    const flight = state.flights.find(f => f.id === parseInt(id));
    if (flight) {
      Object.assign(flight, { airline, number, time, gate, destination, type });
    }
  } else {
    const maxId = state.flights.reduce((max, f) => Math.max(max, f.id), 0);
    state.flights.push({ id: maxId + 1, airline, number, time, gate, destination, type });
  }

  saveData();
  closeModal('flightModal');
  renderAll();
}

function editFlight(id) {
  const flight = state.flights.find(f => f.id === id);
  if (!flight) return;

  document.getElementById('flightId').value = flight.id;
  document.getElementById('flightAirline').value = flight.airline;
  document.getElementById('flightNumber').value = flight.number;
  document.getElementById('flightTime').value = flight.time;
  document.getElementById('flightGate').value = flight.gate;
  document.getElementById('flightDestination').value = flight.destination;
  document.getElementById('flightType').value = flight.type;
  document.getElementById('flightModalTitle').textContent = 'Editar Embarque';

  openModal('flightModal');
}

function deleteFlight(id) {
  if (!confirm('¿Eliminar este embarque?')) return;
  state.flights = state.flights.filter(f => f.id !== id);
  
  // Remove assignments
  Object.keys(state.assignments).forEach(date => {
    delete state.assignments[date][id];
  });

  saveData();
  renderAll();
}

// ===== ASSIGN MODAL =====
function openAssignModal(flightId) {
  const flight = state.flights.find(f => f.id === flightId);
  if (!flight) return;

  const date = document.getElementById('currentDate').value;
  const assignments = state.assignments[date] || {};
  const currentAgentId = assignments[flightId];

  // Info
  document.getElementById('assignFlightInfo').innerHTML = 
    `<strong>${flight.number}</strong> · ${flight.time} · 🚪 ${flight.gate} · ${flight.destination}`;

  // Available agents
  const shiftForTime = getShiftForTime(flight.time);
  const availableAgents = state.agents.filter(a => a.shifts.includes(shiftForTime));
  
  const list = document.getElementById('assignAgentList');
  
  if (availableAgents.length === 0) {
    list.innerHTML = `
      <div class="empty-state" style="padding:20px">
        <p>No hay agentes para este turno (${SHIFTS[shiftForTime].label})</p>
      </div>`;
  } else {
    list.innerHTML = availableAgents.map((agent, i) => {
      const color = AVATAR_COLORS[state.agents.indexOf(agent) % AVATAR_COLORS.length];
      const initials = agent.name.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
      const agentFlightCount = getAgentFlightsForDate(agent.id, date).length;
      const isCurrentAssignment = currentAgentId === agent.id;
      const isAlreadyAssigned = Object.values(assignments).includes(agent.id) && !isCurrentAssignment;
      
      return `
        <div class="assign-agent-item ${isCurrentAssignment ? '' : ''}" 
             onclick="assignFlightToAgent(${flightId}, ${agent.id})">
          <div class="agent-avatar" style="background:${color}">${initials}</div>
          <div class="agent-info">
            <div class="agent-name">${escapeHtml(agent.name)}</div>
            <div class="agent-code">${agent.code} · ${agentFlightCount} vuelo(s)</div>
          </div>
          ${isCurrentAssignment ? '<span class="agent-status available">✓ Actual</span>' :
            isAlreadyAssigned ? '<span class="agent-status busy">Ocupado</span>' :
            '<span class="agent-status available">Disponible</span>'}
        </div>`;
    }).join('');
  }

  // Show/hide unassign button
  const btnUnassign = document.getElementById('btnUnassign');
  btnUnassign.style.display = currentAgentId ? 'inline-flex' : 'none';
  
  // Store current flight id for unassign
  btnUnassign.dataset.flightId = flightId;

  openModal('assignModal');
}

function assignFlightToAgent(flightId, agentId) {
  const date = document.getElementById('currentDate').value;
  if (!state.assignments[date]) state.assignments[date] = {};
  state.assignments[date][flightId] = agentId;
  
  saveData();
  closeModal('assignModal');
  renderAll();
}

function unassignFlight() {
  const flightId = parseInt(document.getElementById('btnUnassign').dataset.flightId);
  const date = document.getElementById('currentDate').value;
  if (state.assignments[date]) {
    delete state.assignments[date][flightId];
  }
  
  saveData();
  closeModal('assignModal');
  renderAll();
}

function openAssignModalForAgent(agentId, flights) {
  // Quick assign: open modal showing these flights to pick
  if (flights.length > 0) {
    openAssignModal(flights[0].id);
  }
}

// ===== UTILITY =====
function getShiftForTime(time) {
  const [h] = time.split(':').map(Number);
  if (h >= 6 && h < 14) return 'morning';
  if (h >= 14 && h < 22) return 'afternoon';
  return 'night';
}

function formatDateInput(date) {
  return date.toISOString().split('T')[0];
}

function changeDate(offset) {
  const input = document.getElementById('currentDate');
  const date = new Date(input.value);
  date.setDate(date.getDate() + offset);
  input.value = formatDateInput(date);
  renderSchedule();
}

function setToday() {
  document.getElementById('currentDate').value = formatDateInput(new Date());
  renderSchedule();
}

function updateStats() {
  const dateFlights = getFlightsForDate();
  // v7.11: los contadores leen la MISMA fuente que la parrilla (f.agents,
  // asignación completa), no el registro legacy de 1.er agente por vuelo
  const nombres = new Set();
  dateFlights.forEach(f => String(f.agents || '').split(',').forEach(s => {
    const t = s.trim();
    if (t) nombres.add(t);
  }));
  const assignedCount = dateFlights.filter(f => String(f.agents || '').split(',').some(s => s.trim())).length;

  document.getElementById('statAgents').textContent = nombres.size;
  document.getElementById('statAssigned').textContent = assignedCount;
  document.getElementById('statUnassigned').textContent = dateFlights.length - assignedCount;
  document.getElementById('statFlights').textContent = dateFlights.length;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ===== EXPORT =====
function exportCSV() {
  const date = document.getElementById('currentDate').value;
  const assignments = state.assignments[date] || {};
  
  let csv = 'Agente,Código,Turno,Vuelo,Hora,Puerta,Aerolínea,Destino,Tipo\n';
  
  state.agents.forEach(agent => {
    const agentFlights = getAgentFlightsForDate(agent.id, date);
    const shiftLabel = agent.shifts.map(s => SHIFTS[s].label).join('/');
    
    if (agentFlights.length === 0) {
      csv += `"${agent.name}","${agent.code}","${shiftLabel}","","","","","",""\n`;
    } else {
      agentFlights.forEach(f => {
        csv += `"${agent.name}","${agent.code}","${shiftLabel}","${f.number}","${f.time}","${f.gate}","${f.airline}","${f.destination}","${f.type === 'departure' ? 'Salida' : 'Llegada'}"\n`;
      });
    }
  });

  // Unassigned
  const unassigned = state.flights.filter(f => !assignments[f.id]);
  unassigned.forEach(f => {
    csv += `"SIN ASIGNAR","","","${f.number}","${f.time}","${f.gate}","${f.airline}","${f.destination}","${f.type === 'departure' ? 'Salida' : 'Llegada'}"\n`;
  });

  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `aeroshift_parrilla_${date}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ===== KEYBOARD SHORTCUTS =====
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay.active').forEach(m => m.classList.remove('active'));
  }
});

// ===== START =====
try {
  init();
} catch (err) {
  alert("Error en la inicialización (init): " + err.message + "\nStack: " + err.stack);
}

// ==========================================
// VIEW SWITCHER
// ==========================================
function switchView(view) {
  const viewInicio = document.getElementById('viewInicio');
  const viewMetodoCreacion = document.getElementById('viewMetodoCreacion');
  const viewExtractorPreview = document.getElementById('viewExtractorPreview');
  const viewParrilla = document.getElementById('viewParrilla');
  const viewIA = document.getElementById('viewIA');
  const tabParrilla = document.getElementById('tabParrilla');
  const tabIA = document.getElementById('tabIA');

  if (view === 'inicio') {
    if (viewInicio) viewInicio.style.display = 'flex';
    if (viewMetodoCreacion) viewMetodoCreacion.style.display = 'none';
    if (viewExtractorPreview) viewExtractorPreview.style.display = 'none';
    if (viewParrilla) viewParrilla.style.display = 'none';
    if (viewIA) viewIA.style.display = 'none';
    if (tabParrilla) tabParrilla.classList.remove('active');
    if (tabIA) tabIA.classList.remove('active');
  } else if (view === 'metodo-creacion') {
    if (viewInicio) viewInicio.style.display = 'none';
    if (viewMetodoCreacion) viewMetodoCreacion.style.display = 'flex';
    if (viewExtractorPreview) viewExtractorPreview.style.display = 'none';
    if (viewParrilla) viewParrilla.style.display = 'none';
    if (viewIA) viewIA.style.display = 'none';
    if (tabParrilla) tabParrilla.classList.remove('active');
    if (tabIA) tabIA.classList.remove('active');
  } else if (view === 'extractor-preview') {
    if (viewInicio) viewInicio.style.display = 'none';
    if (viewMetodoCreacion) viewMetodoCreacion.style.display = 'none';
    if (viewExtractorPreview) viewExtractorPreview.style.display = 'flex';
    if (viewParrilla) viewParrilla.style.display = 'none';
    if (viewIA) viewIA.style.display = 'none';
    if (tabParrilla) tabParrilla.classList.remove('active');
    if (tabIA) tabIA.classList.remove('active');
  } else if (view === 'parrilla') {
    if (viewInicio) viewInicio.style.display = 'none';
    if (viewMetodoCreacion) viewMetodoCreacion.style.display = 'none';
    if (viewExtractorPreview) viewExtractorPreview.style.display = 'none';
    if (viewParrilla) viewParrilla.style.display = 'flex';
    if (viewIA) viewIA.style.display = 'none';
    if (tabParrilla) tabParrilla.classList.add('active');
    if (tabIA) tabIA.classList.remove('active');
    renderAll(); // Refresh the grid
  } else if (view === 'ia') {
    if (viewInicio) viewInicio.style.display = 'none';
    if (viewMetodoCreacion) viewMetodoCreacion.style.display = 'none';
    if (viewExtractorPreview) viewExtractorPreview.style.display = 'none';
    if (viewParrilla) viewParrilla.style.display = 'none';
    if (viewIA) viewIA.style.display = 'flex';
    if (tabParrilla) tabParrilla.classList.remove('active');
    if (tabIA) tabIA.classList.add('active');
  }
}

// ==========================================
// FILE UPLOAD HANDLER (IA EXTRACTOR WITH VISION BACKEND CONNECTION)
// ==========================================
// ==========================================
// FILE UPLOAD HANDLER (WEB 3 HIGH-FIDELITY DESIGN WITH DUAL SCROLL RECTANGLES)
// ========================================== 

// ── Pop-ups de subida por cuadrante (v5.4) ────────────────────────────────
// Cada cuadrante tiene su propio pop-up ENCIMA de su zona: Turnos a la
// izquierda, Vuelos a la derecha. Así se ve claro que mientras uno procesa
// se puede seguir subiendo en el otro. En Vuelos, cada archivo subido añade
// UNA BARRA NUEVA (las subidas se acumulan en el cuadrante). El botón
// Cancelar aborta la subida y limpia el cuadrante al instante.
let subidasActivas = { agents: [], flights: [] };

// v26: ¿hay alguna subida/análisis en curso? (pop-ups «Analizando…» visibles)
function subidaEnCurso() {
  return (subidasActivas.agents || []).length > 0 || (subidasActivas.flights || []).length > 0;
}

// v26: aviso flotante arriba — los cuadrantes quedan bloqueados mientras
// el modelo de Visión termina de extraer los datos.
function avisoEsperaSubida() {
  document.getElementById('avisoEsperaSubida')?.remove();
  const t = document.createElement('div');
  t.id = 'avisoEsperaSubida';
  t.textContent = '⏳ Espera a que terminen de cargarse los datos.';
  Object.assign(t.style, {
    position: 'fixed', top: '14px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '4000', background: '#f59e0b', color: '#121212',
    font: "700 13px 'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
    padding: '10px 18px', borderRadius: '8px', boxShadow: '0 4px 14px rgba(0,0,0,0.4)'
  });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

function procPopRefs(tipo) {
  const suf = tipo === 'agents' ? 'Agents' : 'Flights';
  return {
    pop: document.getElementById('procPop' + suf),
    title: document.getElementById('procPopTitle' + suf),
    fase: document.getElementById('procPopFase' + suf),
    bars: document.getElementById('procPopBars' + suf)
  };
}

function crearFilaBarra(bars, lbl) {
  const row = document.createElement('div');
  row.className = 'proc-pop-row';
  const lblDiv = document.createElement('div');
  lblDiv.className = 'proc-pop-row-lbl';
  lblDiv.textContent = lbl;
  const line = document.createElement('div');
  line.className = 'proc-pop-row-line';
  const bar = document.createElement('div');
  bar.className = 'proc-pop-row-bar';
  const fill = document.createElement('div');
  fill.className = 'proc-pop-row-fill';
  bar.appendChild(fill);
  const pct = document.createElement('div');
  pct.className = 'proc-pop-row-pct';
  pct.textContent = '0%';
  line.appendChild(bar);
  line.appendChild(pct);
  row.appendChild(lblDiv);
  row.appendChild(line);
  bars.appendChild(row);
  bars.scrollTop = bars.scrollHeight;
  return { row, fill, pct };
}

function animarFilaCompleta(fila) {
  const inicial = parseFloat(fila.fill.style.width) || 0;
  const t0 = performance.now();
  const duracion = 450;
  const paso = (ahora) => {
    const r = Math.min(1, (ahora - t0) / duracion);
    const suave = 1 - Math.pow(1 - r, 3);
    const p = inicial + (100 - inicial) * suave;
    fila.fill.style.width = p.toFixed(2) + '%';
    fila.pct.textContent = Math.floor(p) + '%';
    if (r < 1) {
      requestAnimationFrame(paso);
    } else {
      fila.fill.classList.add('ok');
      fila.fill.style.width = '100%';
      fila.pct.textContent = '100%';
    }
  };
  requestAnimationFrame(paso);
}

function ocultarPopSiVacio(tipo) {
  const refs = procPopRefs(tipo);
  if (refs.pop && refs.bars && refs.bars.children.length === 0) {
    refs.pop.style.display = 'none';
    if (refs.fase) refs.fase.textContent = '';
  }
}

// Cancelar: aborta toda subida en curso que alimente este cuadrante y lo
// limpia al instante (sin confirm): datos, fecha, revisión y lista de archivos.
function cancelarSubida(tipo) {
  (subidasActivas[tipo] || []).forEach(u => {
    u.cancelada = true;
    try { u.controller.abort(); } catch (e) { /* ya abortada */ }
  });
  vaciarCuadrante(tipo);
}

function vaciarCuadrante(tipo) {
  ensureExtractedDataShape();
  const refs = procPopRefs(tipo);
  if (refs.pop) refs.pop.style.display = 'none';
  if (refs.bars) refs.bars.innerHTML = '';
  if (refs.fase) refs.fase.textContent = '';
  if (tipo === 'agents') {
    extractedData.agents = [];
    extractedData.agentsDate = '';
    invalidateQuadrantReview('agents');
    uploadedFilesCopy = uploadedFilesCopy.filter(f => f.type !== 'agents');
    renderDetectedAgents();
  } else {
    extractedData.flights = [];
    extractedData.flightsDate = '';
    invalidateQuadrantReview('flights');
    uploadedFilesCopy = uploadedFilesCopy.filter(f => f.type !== 'flights');
    renderDetectedFlights();
  }
  renderUploadedFilesList();
}

async function uploadFileToBackend(files, type, textoPlano) {
  if ((!files || files.length === 0) && !textoPlano) return;

  const openaiKey = localStorage.getItem('aeroshift_openai_key') || '';
  const backendInput = document.getElementById('backendUrl');
  const backendUrl = backendInput ? backendInput.value.trim() : 'http://localhost:8000';
  const backendModelInput = document.getElementById('backendModel');
  const selectedModel = backendModelInput ? backendModelInput.value : 'gpt-5.6-luna';

  // Cuadrantes alimentados por esta subida ('all' → los dos).
  const tiposAfectados = (type === 'all') ? ['agents', 'flights'] : [type];

  const filesCopy = [];
  for (let i = 0; i < files.length; i++) {
    filesCopy.push({
      name: files[i].name,
      blobUrl: URL.createObjectURL(files[i])
    });
  }
  const etiqueta = textoPlano ? 'portapapeles (tabla)' : (filesCopy.length === 1 ? filesCopy[0].name : (filesCopy.length + ' archivos'));
  // Progreso estimado: la API no comunica un porcentaje real mientras trabaja.
  // Turnos alcanza el 90% en 75s; Vuelos en 45s. Después suma 1% cada 15s.
  const tiempoHastaNoventa = (type === 'flights') ? 45000 : 75000;

  // Si la subida arranca desde fuera de la vista de cuadrantes, salta a ella
  // para que los pop-ups sean visibles desde el primer segundo.
  if (type === 'all') switchView('extractor-preview');

  // Prepara los pop-ups y sus filas de barra. Turnos reinicia a UNA barra
  // (sus datos se sustituyen); Vuelos AÑADE una barra por cada subida.
  const filas = [];
  tiposAfectados.forEach(tipo => {
    const refs = procPopRefs(tipo);
    if (!refs.pop || !refs.bars) return;
    if (tipo === 'agents' || type === 'all') refs.bars.innerHTML = '';
    if (refs.title) refs.title.textContent = 'Analizando ' + etiqueta + '...';
    if (refs.fase) refs.fase.textContent = 'Conectando con el motor de Visión de AeroShift...';
    refs.pop.style.display = 'flex';
    filas.push({ tipo, refs, fila: crearFilaBarra(refs.bars, etiqueta) });
  });
  if (filas.length === 0) return;

  const subirFase = (msg) => filas.forEach(f => { if (f.refs.fase) f.refs.fase.textContent = msg; });

  const stages = [
    { p: 15, msg: 'Conectando con el motor de Visión de AeroShift...' },
    { p: 45, msg: 'Escaneando imágenes y detectando texto...' },
    { p: 70, msg: 'Procesando tablas...' },
    { p: 90, msg: 'Estructurando y verificando los datos extraídos...' },
    { p: 99, msg: 'Esperando la respuesta final del modelo de inteligencia artificial...' }
  ];

  // Límite máximo visible para una extracción con doble revisión: tres minutos y medio.
  const extractionController = new AbortController();
  const extractionTimeoutId = setTimeout(() => {
    extractionController.abort();
  }, 210000);
  const registro = { controller: extractionController, cancelada: false };
  tiposAfectados.forEach(tipo => subidasActivas[tipo].push(registro));

  let currentPercent = 0;
  const progressStartedAt = performance.now();
  const interval = setInterval(() => {
    const elapsed = performance.now() - progressStartedAt;
    if (elapsed <= tiempoHastaNoventa) {
      currentPercent = Math.min(90, (elapsed / tiempoHastaNoventa) * 90);
    } else {
      const additionalPercent = (elapsed - tiempoHastaNoventa) / 15000;
      currentPercent = Math.min(99, 90 + additionalPercent);
    }
    filas.forEach(f => {
      f.fila.fill.style.width = currentPercent.toFixed(2) + '%';
      f.fila.pct.textContent = Math.floor(currentPercent) + '%';
    });
    const stage = stages.find(stageItem => currentPercent <= stageItem.p);
    if (stage) subirFase(stage.msg);
  }, 250);

  try {
    // Prepare FormData payload for the backend API
    const formData = new FormData();
    if (textoPlano) {
      formData.append('texto', textoPlano); // v8.0: tabla pegada como texto
    } else {
      for (let i = 0; i < files.length; i++) {
        formData.append('files', files[i]);
      }
    }

    const response = await fetch(`${backendUrl}/extract?model=${selectedModel}&type=${type}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`
      },
      body: formData,
      signal: extractionController.signal
    });

    if (!response.ok) {
      throw new Error(`Error en el servidor de extracción: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    clearTimeout(extractionTimeoutId);
    clearInterval(interval);
    if (data.success) {
      invalidateQuadrantReview(type === 'all' ? 'agents' : type);
      if (type === 'all') invalidateQuadrantReview('flights');
      // Inicializa y migra la estructura con fechas independientes.
      ensureExtractedDataShape();

      // 1. Process agents if type is "agents" (or both if type is not specified)
      if (type === 'agents' || type === 'all') {
        const newAgents = data.agents.map((a, idx) => {
          return {
            id: a.id || (idx + 1),
            name: a.name || 'Agente',
            hours: a.hours || '08:00-16:00',
            role: a.role || 'CSA',
            canonical_role: a.canonical_role || canonicalizeRoleForOptimization(a.role || 'CSA'),
            type: a.type || 'pasaje',
            shift: a.shift || 'mañana',
            espec: a.espec || [],
            excluir: a.excluir || false,
            source_row_people: Math.max(1, Number(a.source_row_people || 1)),
            validation_errors: Array.isArray(a.validation_errors) ? a.validation_errors : []
          };
        });
        extractedData.agents = newAgents;
      }

      // 2. Process flights if type is "flights" or "all" (accumulates flights programmatically!)
      if (type === 'flights' || type === 'all') {
        const currentLength = (type === 'flights') ? extractedData.flights.length : 0;
        const newFlights = data.flights.map((f, index) => {
          return {
            id: f.id + currentLength, // Auto-increment ID to prevent duplicate key collisions!
            fila: (f.fila === null || f.fila === undefined || f.fila === '') ? null : Number(f.fila),
            destination: f.destination ?? null,
            airline: f.airline ?? null,
            number: f.number ?? null,
            time: f.time ?? null,
            agents: '', // Always blank initially as requested
            pax: f.pax ?? null,
            validation_errors: []
          };
        });
        if (type === 'flights') {
          // v15: mezcla por número de fila del papel
          extractedData.flights = mezclarVuelosPorFila(extractedData.flights, newFlights);
        } else {
          extractedData.flights = mezclarVuelosPorFila([], newFlights);
        }
      }

      // Cada archivo nuevo exige que el usuario vuelva a introducir la fecha.
      if (type === 'agents' || type === 'all') extractedData.agentsDate = '';
      if (type === 'flights' || type === 'all') extractedData.flightsDate = '';

      filas.forEach(f => animarFilaCompleta(f.fila));
      if (type === 'agents' && data.verification_completed === true) {
        const corrected = Number(data.verification_corrections || 0);
        const firstTime = Number(data.first_extraction_seconds || 0).toFixed(1);
        const verificationTime = Number(data.verification_seconds || 0).toFixed(1);
        const totalTime = Number(data.total_backend_seconds || 0).toFixed(1);
        subirFase(`Completado. Extracción: ${firstTime}s · Verificación: ${verificationTime}s · Total: ${totalTime}s · Correcciones: ${corrected}.`);
      } else {
        subirFase('¡Análisis de Visión IA completado con éxito!');
      }

      setTimeout(() => {
        try {
          filas.forEach(f => { f.fila.row.remove(); });
          tiposAfectados.forEach(tipo => ocultarPopSiVacio(tipo));

          // Accumulate the new files into our global array with their associated type!
          filesCopy.forEach(f => {
            uploadedFilesCopy.push({
              name: f.name,
              blobUrl: f.blobUrl,
              type: type
            });
          });

          // Populate the uploaded files list with accumulative previews!
          renderUploadedFilesList();

          // Render high fidelity flights and agents tables
          renderDetectedAgents();
          renderDetectedFlights();

          if (!data.is_real_ai) {
            alert(`Aviso del Servidor:\nLa extracción por IA no se completó.\n\nDetalle: Existen ciertos problemas de conexión con tu ordenador. Por favor, inténtalo nuevamente.`);
          } else if (type === 'agents' && Number(data.validation_issue_count || 0) > 0) {
            const verificationNote = data.verification_completed === false
              ? `\n\n${data.verification_warning || 'La segunda verificación no pudo completarse.'}`
              : '';
            alert(
              'Aviso: hay turnos pendientes de revisión.\n\n' +
              (data.validation_warning || 'Corrige las filas marcadas antes de importar.') +
              verificationNote
            );
          } else if (type === 'agents' && data.verification_completed === false) {
            alert(
              'Aviso de verificación:\n\n' +
              (data.verification_warning ||
                'La extracción principal se completó, pero no pudo finalizarse la segunda verificación de horarios. Revisa los horarios antes de importar.')
            );
          }
        } catch (err) {
          console.error("Defensive catch in upload success timer:", err);
          alert("Error de renderizado (Exito): " + err.message + "\nStack: " + err.stack);
        } finally {
          // ALWAYS SWITCH VIEW!
          switchView('extractor-preview');
        }
      }, 500);
    } else {
      throw new Error(data.message || 'El servicio de Visión no devolvió un set de datos de éxito.');
    }
  } catch (error) {
    clearTimeout(extractionTimeoutId);
    clearInterval(interval);

    if (registro.cancelada) {
      // Cancelación manual: el cuadrante ya se limpió en cancelarSubida();
      // aquí solo se retira la barra, sin ningún aviso.
      setTimeout(() => {
        filas.forEach(f => { f.fila.row.remove(); });
        tiposAfectados.forEach(tipo => ocultarPopSiVacio(tipo));
      }, 150);
    } else {
      const displayedError = error && error.name === 'AbortError'
        ? new Error('La extracción superó el tiempo máximo de 3 minutos y 30 segundos.')
        : error;
      console.error('La extracción no se completó:', displayedError);

      filas.forEach(f => {
        f.fila.fill.classList.add('err');
        f.fila.fill.style.width = '100%';
        f.fila.pct.textContent = 'ERR';
      });
      subirFase(displayedError.message || 'No se pudieron extraer los datos.');

      // No se cargan agentes ni vuelos ficticios. Conservamos intactos los
      // datos que el usuario ya tuviera antes de esta operación fallida.
      setTimeout(() => {
        filas.forEach(f => { f.fila.row.remove(); });
        tiposAfectados.forEach(tipo => ocultarPopSiVacio(tipo));
        alert(
          'La extracción por IA no se completó.\n\n' +
          (displayedError.message || 'Error desconocido del servidor.')
        );
      }, 900);
    }
  } finally {
    // Da de baja esta subida en todos los cuadrantes afectados.
    tiposAfectados.forEach(tipo => {
      subidasActivas[tipo] = (subidasActivas[tipo] || []).filter(u => u !== registro);
    });
  }
}

// Concrete upload handlers
function handleScheduleFileUpload(event) {
  uploadFileToBackend(event.target.files, 'all');
}

function handleAgentsFileUpload(event) {
  uploadFileToBackend(event.target.files, 'agents');
}

function handleFlightsFileUpload(event) {
  uploadFileToBackend(event.target.files, 'flights');
}

function tryUploadAgain() {
  const fileInput = document.getElementById('scheduleFileInput');
  if (fileInput) {
    fileInput.click();
  }
}

async function validateUploadedData() {
  ensureExtractedDataShape();
  if (!extractedData.agents.length || !extractedData.flights.length) {
    alert('Debes cargar Turnos del Personal y Parrilla de Vuelos antes de generar.');
    return;
  }

  if (!extractedData.agentsDate || !extractedData.flightsDate) {
    alert('Añade manualmente la fecha de ambos cuadrantes antes de continuar.');
    return;
  }
  const agentsDateISO = parseQuadrantDateToISO(extractedData.agentsDate);
  const flightsDateISO = parseQuadrantDateToISO(extractedData.flightsDate);
  if (agentsDateISO !== flightsDateISO) {
    alert(
      'Las fechas de los cuadrantes no coinciden.\n\n' +
      `Turnos del Personal: ${extractedData.agentsDate}\n` +
      `Parrilla de Vuelos: ${extractedData.flightsDate}`
    );
    return;
  }

  const optModoElem = document.getElementById('optModo');
  const savedOptModo = localStorage.getItem('aeroshift_opt_modo') || '';
  if (!optModoElem || !optModoElem.value || optModoElem.value !== savedOptModo) {
    alert('Abre “Parámetros de Validación”, selecciona una estrategia y pulsa “Guardar parámetros”.');
    return;
  }
  if (!quadrantReviewState.agents || !quadrantReviewState.flights) {
    const pending = [];
    if (!quadrantReviewState.agents) pending.push('Turnos del Personal');
    if (!quadrantReviewState.flights) pending.push('Parrilla de Vuelos');
    alert('Antes de continuar debes marcar como revisados ambos cuadrantes:\n\n- ' + pending.join('\n- '));
    return;
  }

  if (extractedData && Array.isArray(extractedData.agents)) {
    const pendingAgents = [];
    extractedData.agents.forEach(agent => {
      agent.validation_errors = validateAgentForImport(agent);
      if (agent.validation_errors.length > 0) pendingAgents.push(agent);
    });
    if (pendingAgents.length > 0) {
      renderDetectedAgents();
      const details = pendingAgents.slice(0, 12).map(agent =>
        `- ${agent.name}: ${agent.validation_errors.join(' ')}`
      ).join('\n');
      const extra = pendingAgents.length > 12
        ? `\n- Y ${pendingAgents.length - 12} fila(s) más.`
        : '';
      alert(
        'No se pueden importar los turnos todavía.\n\n' +
        'Corrige las filas marcadas en rojo:\n' + details + extra
      );
      return;
    }
  }

  if (extractedData && Array.isArray(extractedData.flights)) {
    const pendingFlights = [];
    extractedData.flights.forEach(flight => {
      flight.validation_errors = validateFlightForImport(flight);
      if (flight.validation_errors.length > 0) pendingFlights.push(flight);
    });
    if (pendingFlights.length > 0) {
      renderDetectedFlights();
      const details = pendingFlights.slice(0, 12).map((flight, index) =>
        `- Vuelo ${flight.number || `fila ${index + 1}`}: ${flight.validation_errors.join(' ')}`
      ).join('\n');
      const extra = pendingFlights.length > 12
        ? `\n- Y ${pendingFlights.length - 12} vuelo(s) más.`
        : '';
      alert(
        'No se genera la parrilla: hay errores en el cuadrante de vuelos. No se generará nada hasta que se corrijan y no quede ningún aviso.\n\n' +
        'Corrige las filas marcadas en rojo:\n' + details + extra
      );
      return;
    }

    // v15: aviso de orden sobre la parrilla COMPLETA ya ordenada por fila
    // (el salto 23:15 → 06:00 de hojas invertidas se arregla al ordenar;
    // este aviso informa de los saltos reales que quedan tras ordenar).
    // v24: AHORA BLOQUEA — no se genera nada hasta corregir el orden
    // (lápiz en la fila, o borrar la parrilla de vuelos y volver a subir).
    // NO se reordena automáticamente: una inversión casi siempre significa
    // que ese STD pertenece a otro vuelo (lectura cruzada) y ordenar la
    // escondería — el motor ordena la parrilla por STD, pero nunca cambia
    // a qué vuelo pertenece cada STD.
    const saltosOrden = detectarSaltosOrden(extractedData.flights);
    if (saltosOrden.length > 0) {
      // v24: formato final de la usuaria — cada incidencia saca la fila
      // culpable y la fila anterior, cada una con su STD.
      const incidencias = saltosOrden.slice(0, 4).map(iss =>
        `- Fila ${iss.indice + 1} · ${iss.destino} ${iss.numero_vuelo} → STD ${iss.std}\n` +
        `- Fila ${iss.indice_anterior + 1} · ${iss.destino_anterior} ${iss.vuelo_anterior || 'vuelo anterior'} → STD ${iss.std_anterior}`
      ).join('\n');
      const extraOrden = saltosOrden.length > 4
        ? `\n- Y ${saltosOrden.length - 4} incidencia(s) más.`
        : '';
      alert(
        'Generación cancelada: el orden de los vuelos es incorrecto.\n\n' +
        'El STD de un vuelo no puede ser inferior al STD del vuelo anterior.\n\n' +
        (saltosOrden.length === 1 ? 'Incidencia detectada:' : 'Incidencias detectadas:') + '\n\n' +
        incidencias + extraOrden +
        '\n\nSolución: corrige los horarios con ✏️ o vuelve a cargar la parrilla con 🗑️. Después, pulsa ✓ para validarla de nuevo.'
      );
      return;
    }
  }

  // Overwrite the daily flights list for simulation
  if (extractedData) {
    state.agents = normalizeAgents(extractedData.agents);
    state.flights = extractedData.flights.map((f) => {
      return {
        id: f.id,
        airline: f.airline || '',
        number: f.number,
        time: f.time, // STD
        gate: f.gate || '',
        destination: f.destination,
        pax: Number(f.pax),
        type: 'departure'
      };
    });
  } else {
    initializeMockExtractedData();
    state.flights = extractedData.flights.map((f) => {
      return {
        id: f.id,
        airline: f.airline,
        number: f.number,
        time: f.time,
        gate: f.gate || '',
        destination: f.destination,
        pax: f.pax === null || f.pax === undefined || f.pax === '' ? null : Number(f.pax),
        type: 'departure'
      };
    });
  }

  const dateInput = document.getElementById('currentDate');
  if (dateInput) dateInput.value = agentsDateISO;
  const date = agentsDateISO;
  state.assignments[date] = {};

  // ASIGNACIONES MANUALES: nombres escritos en la columna Agentes de la parrilla de vuelos
  // v9.0: esta validación va ANTES de abrir el pop de progreso — con nombres
  // sin reconocer NO se genera nada (ni se abre el pop ni se desactiva el
  // botón Generar): se corrige el nombre y se vuelve a generar.
  const mapaAgentes = {};
  (extractedData.agents || []).forEach(a => { mapaAgentes[nombreNormalizado(a.name)] = a.id; });
  const forzadas = [];
  const noEncontrados = [];
  (extractedData.flights || []).forEach(f => {
    String(f.agents || '').split(/[,/]/).forEach(token => {
      const clave = nombreNormalizado(token);
      if (!clave || clave === '-' || clave === '—' || clave === 'X') return;
      const agenteId = mapaAgentes[clave];
      if (agenteId) forzadas.push({ vuelo_id: f.id, agente_id: agenteId });
      else noEncontrados.push(`${token.trim()} (vuelo ${f.number || f.id})`);
    });
  });
  if (noEncontrados.length > 0) {
    alert('No se genera la parrilla: hay nombres sin reconocer. No se generará nada hasta que todos los nombres estén reconocidos y no quede ningún aviso.\n\nAsignaciones manuales: no encuentro en Turnos del Personal a:\n\n- ' +
      noEncontrados.join('\n- ') +
      '\n\nCorrige el nombre en el cuadrante de vuelos (debe coincidir con el del cuadrante de turnos) y vuelve a generar.');
    return;
  }

  // Pop-up de carga con progreso estimado y botón Cancelar (v7.0).
  // v9.0: se abre SOLO cuando el motor va a empezar; antes se abría antes de
  // validar los nombres y, al fallar la validación, el pop se quedaba colgado
  // y «Cancelar» no tenía nada que abortar (por eso "no cancelaba").
  const genController = new AbortController();
  abrirGenerandoPop(genController);

  const generateButton = document.getElementById('generateBoardButton');
  const originalButtonHtml = generateButton ? generateButton.innerHTML : '';
  if (generateButton) {
    generateButton.disabled = true;
    generateButton.innerHTML = '<span class="spinner" style="width:15px;height:15px;"></span> Generando Parrilla...';
  }

  try {
    const backendUrl = document.getElementById('backendUrl')?.value?.trim() || 'https://aeroshift-backend.onrender.com';
    const response = await fetch(`${backendUrl}/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agents: state.agents,
        flights: state.flights,
        modo: savedOptModo,
        reglas: JSON.parse(localStorage.getItem('aeroshift_reglas') || 'null'),
        asignaciones_forzadas: forzadas
      }),
      signal: genController.signal
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.detail || result.message || 'OR-Tools no pudo generar una parrilla viable.');
    }

    for (const [flightId, agentId] of Object.entries(result.assignments || {})) {
      state.assignments[date][Number(flightId)] = agentId;
    }
    ultimoInforme = {
      resumen: Array.isArray(result.resumen_embarques) ? result.resumen_embarques : [],
      texto: result.report_text || '',
      extra: Number(result.tolerancia_extra_usada) || 0,
      autocheckin: result.autocheckin_tramos || null
    };
    const namesByFlight = result.flight_agent_names || {};
    const applyNames = flight => {
      const names = namesByFlight[String(flight.id)] || [];
      flight.agents = names.join(', ');
    };
    state.flights.forEach(applyNames);
    extractedData.flights.forEach(applyNames);

    saveData();
    renderAll();
    renderDetectedFlights();
    cambiarVistaParrilla('vertical'); // v8.1: al generar, la vista por defecto es la vertical
    switchView('parrilla');
    finalizarGenerandoPop('ok');

    const unassigned = Array.isArray(result.unassigned_flights)
      ? result.unassigned_flights.length
      : 0;
    alert(
      'Parrilla generada correctamente con OR-Tools.\n\n' +
      `Vuelos procesados: ${state.flights.length}\n` +
      `Vuelos sin asignar: ${unassigned}\n` +
      `Carga máxima: ${result.max_workload ?? 0} embarques por agente.`
    );
  } catch (error) {
    const generacionCancelada = !!(genPopEstado && genPopEstado.cancelada);
    finalizarGenerandoPop(generacionCancelada ? 'cancelado' : 'error');
    if (!generacionCancelada) {
      alert(`No se pudo generar la parrilla:\n\n${error.message}`);
    }
  } finally {
    if (generateButton) {
      generateButton.disabled = false;
      generateButton.innerHTML = originalButtonHtml;
    }
  }
}

function validateAgentForImport(agent) {
  const errors = [];
  const schedule = String(agent.hours || '').trim().replace(/–|—/g, '-').replace(/\/\//g, '/');
  const role = String(agent.role || agent.rol || '').trim().toUpperCase();
  const canonicalRole = agent.canonical_role || canonicalizeRoleForOptimization(role);
  const type = String(agent.type || '').trim().toLowerCase();
  const agentName = String(agent.name || '').trim();

  const normalizeNameKey = value => String(value || '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const protectedCompoundNames = new Set(['MARIA JOSE', 'JOSE MARIA', 'JUAN CARLOS']);
  const isProtectedCompound = value => protectedCompoundNames.has(normalizeNameKey(value));
  const isAbbreviatedGivenName = token =>
    /^(?:[A-ZÁÉÍÓÚÜÑ](?:\.|\.?[ªº])|MA\.)$/i.test(String(token || '').trim());
  const countNameGroups = part => {
    const rawPart = String(part || '').trim();
    const tokens = rawPart.split(/\s+/).filter(Boolean);
    if (tokens.length <= 1 || isProtectedCompound(rawPart)) return tokens.length ? 1 : 0;

    const groups = [];
    let index = 0;
    while (index < tokens.length) {
      const token = tokens[index];

      if (groups.length > 0 && isAbbreviatedGivenName(token)) {
        groups[groups.length - 1].push(token);
        index += 1;
        continue;
      }

      if (index + 1 < tokens.length && isProtectedCompound(`${token} ${tokens[index + 1]}`)) {
        const group = [token, tokens[index + 1]];
        index += 2;
        while (index < tokens.length) {
          if (group.length > 2 && group[group.length - 1].endsWith('.')) break;
          const nextToken = tokens[index];
          const letters = nextToken.toUpperCase().replace(/[^A-ZÁÉÍÓÚÜÑ]/g, '');
          if (isAbbreviatedGivenName(nextToken) || letters.length >= 5) break;
          group.push(nextToken);
          index += 1;
        }
        groups.push(group);
        continue;
      }

      if (isAbbreviatedGivenName(token) && index + 1 < tokens.length) {
        const group = [token, tokens[index + 1]];
        index += 2;
        while (index < tokens.length) {
          if (group.length > 2 && group[group.length - 1].endsWith('.')) break;
          const nextToken = tokens[index];
          const letters = nextToken.toUpperCase().replace(/[^A-ZÁÉÍÓÚÜÑ]/g, '');
          if (isAbbreviatedGivenName(nextToken) || letters.length >= 5) break;
          group.push(nextToken);
          index += 1;
        }
        groups.push(group);
        continue;
      }

      if (groups.length > 0 && groups[groups.length - 1].length > 1 && groups[groups.length - 1].at(-1).endsWith('.')) {
        groups.push([token]);
        index += 1;
        continue;
      }

      const letters = token.toUpperCase().replace(/[^A-ZÁÉÍÓÚÜÑ]/g, '');
      if (groups.length === 0 || letters.length >= 5) groups.push([token]);
      else groups[groups.length - 1].push(token);
      index += 1;
    }
    return groups.length;
  };
  const explicitNameParts = agentName
    .split(/\s*(?:\/{1,2}|,|;|\+|-)\s*/)
    .filter(Boolean);
  const detectedNameGroups = explicitNameParts.reduce(
    (total, part) => total + countNameGroups(part), 0
  );
  if (detectedNameGroups > 1) {
    errors.push('Posible unión de varias personas en un solo nombre.');
  }

  if (!schedule || schedule.toUpperCase() === 'ILEGIBLE') {
    errors.push('Horario vacío o ilegible.');
    return errors;
  }

  const segments = schedule.split('/').map(s => s.trim()).filter(Boolean);
  if (segments.length < 1 || segments.length > 2) {
    errors.push('Formato de horario inválido.');
    return errors;
  }
  const sourceRowPeople = Math.max(1, Number(agent.source_row_people || 1));
  if (type === 'admin' && sourceRowPeople > 1 && segments.length > 1) {
    errors.push('La fila de oficina contiene varias personas; asigna un horario individual a cada una.');
  }

  let totalMinutes = 0;
  const pattern = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
  for (const segment of segments) {
    const match = segment.match(pattern);
    if (!match) {
      errors.push(`Formato de horario inválido: ${segment}.`);
      continue;
    }
    const sh = Number(match[1]);
    const sm = Number(match[2]);
    const eh = Number(match[3]);
    const em = Number(match[4]);
    if (sh > 23 || eh > 23 || sm > 59 || em > 59) {
      errors.push(`Hora fuera de rango: ${segment}.`);
      continue;
    }
    const start = sh * 60 + sm;
    let end = eh * 60 + em;
    if (end < start) end += 1440;
    const duration = end - start;
    if (duration <= 0) errors.push(`Tramo de duración nula: ${segment}.`);
    totalMinutes += Math.max(0, duration);
  }

  if (totalMinutes > 600) {
    errors.push(`Jornada superior a 10 horas (${totalMinutes} minutos).`);
  }
  if (!role) errors.push('Rol vacío o ilegible.');
  if (type === 'admin' && canonicalRole.startsWith('CSA')) {
    errors.push('Un agente de oficina no puede tener rol CSA.');
  }
  return [...new Set(errors)];
}

// Render Agents Table
function renderDetectedAgents() {
  const container = document.getElementById('detectedAgentsBody');
  if (!container) return;

  ensureExtractedDataShape();

  const titleElem = document.getElementById('detectedAgentsTitle');
  if (titleElem) {
    const agentsDate = extractedData?.agentsDate || '';
    titleElem.innerHTML = buildEditableQuadrantTitle('agents', '👥', 'Turnos del Personal', agentsDate);
  }

  // Helper to determine shift
  const getAgentShift = (a) => {
    if (a.shift) return a.shift.toLowerCase().trim();
    if (a.hours) {
      const startHour = parseInt(a.hours.split(':')[0], 10);
      if (isNaN(startHour)) return 'mañana';
      return startHour >= 12 ? 'tarde' : 'mañana';
    }
    return 'mañana';
  };

  // Filter agents into 4 distinct groups
  const mañanaAdmins = extractedData.agents.filter(a => a.type === 'admin' && getAgentShift(a) === 'mañana');
  const mañanaPasajes = extractedData.agents.filter(a => a.type === 'pasaje' && getAgentShift(a) === 'mañana');
  const tardeAdmins = extractedData.agents.filter(a => a.type === 'admin' && getAgentShift(a) === 'tarde');
  const tardePasajes = extractedData.agents.filter(a => a.type === 'pasaje' && getAgentShift(a) === 'tarde');

  let html = '';

  const renderAgentRow = (a) => {
    const isEditing = editingAgentId === a.id;
    if (isEditing) {
      return `
        <tr style="border-bottom: 1px solid #282828; background: #1a1a1a;">
          <td style="padding: 8px;"><input type="text" value="${escapeHtml(a.name)}" id="edit_agent_name_${a.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px; text-transform: uppercase;"></td>
          <td style="padding: 8px;"><input type="text" value="${escapeHtml(a.hours)}" id="edit_agent_hours_${a.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px;"></td>
          <td style="padding: 8px;"><input type="text" value="${escapeHtml(a.role)}" id="edit_agent_role_${a.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px; text-transform: uppercase;"></td>
          <td style="padding: 8px; text-align: center;" colspan="2">
            <span style="color:#9ca3b4; font-size:11px; font-style:italic;">Editando...</span>
          </td>
          <td style="padding: 8px; text-align: center;">
            <div style="display: flex; gap: 6px; justify-content: center;">
              <button onclick="saveEditAgent(${a.id})" style="background: var(--success); color: white; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight:700;">✓</button>
              <button onclick="cancelEditAgent()" style="background: var(--text-muted); color: white; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight:700;">✗</button>
            </div>
          </td>
        </tr>`;
    } else {
      const validationErrors = Array.isArray(a.validation_errors) ? a.validation_errors : [];
      const hasValidationError = validationErrors.length > 0;
      const validationTitle = escapeHtml(validationErrors.join(' | ')).replace(/"/g, '&quot;');
      const rowStyle = hasValidationError
        ? 'border-bottom:1px solid #7f1d1d; background:rgba(239,68,68,0.13);'
        : 'border-bottom:1px solid #1f1f1f; transition:background 0.15s;';
      const hoverAttrs = hasValidationError
        ? ''
        : `onmouseover="this.style.background='#161616'" onmouseout="this.style.background='none'"`;
      const warningBadge = hasValidationError
        ? `<span title="${validationTitle}" style="color:#ef4444; margin-left:7px; font-weight:bold; cursor:help;">⚠ REVISAR</span>`
        : '';
      const especValue = (a.espec && a.espec.length > 0) ? a.espec[0] : '';
      // Only show the dropdown for non-admin agents (CSA pasajes)
      const selectHtml = a.type === 'admin' ? '<span style="color:#9ca3b4;">—</span>' : `
        <select onchange="updateAgentEspec(${a.id}, this.value)" style="background: #000; color: #fff; border: 1px solid #999999; border-radius: 4px; padding: 2px 4px; font-family: inherit; font-size: 11px; width: 75px; text-align: center; cursor: pointer;">
          <option value="">—</option>
          <option value="OPS" ${especValue === 'OPS' ? 'selected' : ''}>OPS</option>
          <option value="TKT" ${especValue === 'TKT' ? 'selected' : ''}>TKT</option>
          <option value="LL" ${especValue === 'LL' ? 'selected' : ''}>LL</option>
        </select>
      `;

      // Only show the checkbox for non-admin agents
      const checkboxHtml = a.type === 'admin' ? '<span style="color:#9ca3b4;">—</span>' : `
        <input type="checkbox" onchange="toggleAgentExclusion(${a.id}, this.checked)" ${a.excluir ? 'checked' : ''} style="width: 15px; height: 16px; cursor: pointer; accent-color: var(--primary); vertical-align: middle;">
      `;

      return `
        <tr style="${rowStyle}" ${hoverAttrs}>
          <td style="padding: 10px 8px; color: #9ca3b4; font-weight: bold;">${escapeHtml(a.name)}</td>
          <td style="padding: 10px 8px; color: ${hasValidationError ? '#fca5a5' : '#9CA3B4'};">${escapeHtml(a.hours)}${warningBadge}</td>
          <td style="padding: 10px 8px;">${getRoleBadge(a.role, a.canonical_role)}</td>
          <td style="padding: 10px 8px; text-align: center;">${selectHtml}</td>
          <td style="padding: 10px 8px; text-align: center;">${checkboxHtml}</td>
          <td style="padding: 10px 8px; text-align: center;">
            <div style="display: flex; gap: 6px; justify-content: center; align-items: center;">
              <button onclick="startEditAgent(${a.id})" style="background: transparent; border: 1px solid #333; color: #888; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px;" title="Editar">✏️</button>
              <button onclick="deleteAgentFromPreview(${a.id})" style="background: transparent; border: 1px solid #333; color: var(--danger); padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px;" title="Eliminar">🗑️</button>
              <button onclick="insertAgentAfter(${a.id})" style="background: transparent; border: 1px solid #333; color: var(--success); padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight: bold;" title="Insertar agente debajo">+</button>
            </div>
          </td>
        </tr>`;
    }
  };

  // 1. TURNO MAÑANA · Roles Administrativos - Operativos
  html += `
    <tr style="background: #1a1a1a;">
      <td colspan="6" style="padding: 10px 8px; color: #9ca3b4; font-weight: bold; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #333; font-family: inherit;">
        — TURNO MAÑANA · Roles Administrativos - Operativos
      </td>
    </tr>`;
  if (mañanaAdmins.length === 0) {
    html += `<tr><td colspan="6" style="padding: 8px 12px; color: #9ca3b4; font-style: italic; font-size: 11.5px;">Ningún rol administrativo detectado</td></tr>`;
  } else {
    mañanaAdmins.forEach(a => { html += renderAgentRow(a); });
  }

  // 2. TURNO MAÑANA · Agentes de Pasaje
  html += `
    <tr style="background: #1a1a1a;">
      <td colspan="6" style="padding: 18px 8px 10px 8px; color: #9ca3b4; font-weight: bold; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #333; font-family: inherit;">
        — TURNO MAÑANA · Agentes de Pasaje
      </td>
    </tr>`;
  if (mañanaPasajes.length === 0) {
    html += `<tr><td colspan="6" style="padding: 8px 12px; color: #9ca3b4; font-style: italic; font-size: 11.5px;">Ningún agente de pasaje detectado</td></tr>`;
  } else {
    mañanaPasajes.forEach(a => { html += renderAgentRow(a); });
  }

  // 3. TURNO TARDE · Roles Administrativos - Operativos
  html += `
    <tr style="background: #1a1a1a;">
      <td colspan="6" style="padding: 18px 8px 10px 8px; color: #9ca3b4; font-weight: bold; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #333; font-family: inherit;">
        — TURNO TARDE · Roles Administrativos - Operativos
      </td>
    </tr>`;
  if (tardeAdmins.length === 0) {
    html += `<tr><td colspan="6" style="padding: 8px 12px; color: #9ca3b4; font-style: italic; font-size: 11.5px;">Ningún rol administrativo detectado</td></tr>`;
  } else {
    tardeAdmins.forEach(a => { html += renderAgentRow(a); });
  }

  // 4. TURNO TARDE · Agentes de Pasaje
  html += `
    <tr style="background: #1a1a1a;">
      <td colspan="6" style="padding: 18px 8px 10px 8px; color: #9ca3b4; font-weight: bold; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #333; font-family: inherit;">
        — TURNO TARDE · Agentes de Pasaje
      </td>
    </tr>`;
  if (tardePasajes.length === 0) {
    html += `<tr><td colspan="6" style="padding: 8px 12px; color: #9ca3b4; font-style: italic; font-size: 11.5px;">Ningún agente de pasaje detectado</td></tr>`;
  } else {
    tardePasajes.forEach(a => { html += renderAgentRow(a); });
  }

  container.innerHTML = html;
}

function startEditAgent(id) {
  editingAgentId = id;
  renderDetectedAgents();
}

function cancelEditAgent() {
  if (editingAgentId === newlyCreatedAgentId) {
    // Si cancelamos la edición de una fila recién creada con '+', la descartamos por completo
    extractedData.agents = extractedData.agents.filter(a => a.id !== newlyCreatedAgentId);
  }
  editingAgentId = null;
  newlyCreatedAgentId = null;
  renderDetectedAgents();
}

function saveEditAgent(id) {
  if (id === newlyCreatedAgentId) {
    newlyCreatedAgentId = null; // Si se guarda con éxito, reseteamos la variable de creación
  }
  const nameInput = document.getElementById(`edit_agent_name_${id}`);
  const hoursInput = document.getElementById(`edit_agent_hours_${id}`);
  const roleInput = document.getElementById(`edit_agent_role_${id}`);
  
  if (!nameInput || !hoursInput || !roleInput) return;

  const name = nameInput.value.trim();
  const hours = hoursInput.value.trim();
  const role = roleInput.value.trim().toUpperCase();

  if (!name || !hours || !role) {
    alert('El nombre, horario y rol son campos obligatorios.');
    return;
  }

  const agentIndex = extractedData.agents.findIndex(a => a.id === id);
  if (agentIndex !== -1) {
    const agent = extractedData.agents[agentIndex];
    agent.name = name;
    agent.hours = hours;
    agent.role = role;
    agent.canonical_role = canonicalizeRoleForOptimization(role);
    agent.rol = agent.canonical_role;
    agent.validation_errors = validateAgentForImport(agent);
    if (agent.validation_errors.length > 0) {
      alert(
        'La fila se ha guardado, pero todavía necesita revisión:\n\n' +
        agent.validation_errors.join('\n')
      );
    }
  }

  editingAgentId = null;
  invalidateQuadrantReview('agents');
  renderDetectedAgents();
}

function deleteAgentFromPreview(id) {
  if (confirm('¿Deseas eliminar a este agente de la previsualización?')) {
    extractedData.agents = extractedData.agents.filter(a => a.id !== id);
    invalidateQuadrantReview('agents');
    renderDetectedAgents();
  }
}

// v15: mezcla de vuelos por el número de fila de la primera columna del
// papel: reemplaza filas re-subidas, añade las nuevas y ordena la parrilla
// del día aunque las páginas se suban en otro orden (tarde → mañana).
function mezclarVuelosPorFila(existentes, nuevos) {
  const conFila = nuevos.filter(nf => nf.fila !== null && nf.fila !== undefined);
  const sinFila = nuevos.filter(nf => nf.fila === null || nf.fila === undefined);
  const merged = (existentes || []).filter(existing => {
    if (existing.fila === null || existing.fila === undefined) return true;
    return !conFila.some(nf => nf.fila === existing.fila);
  });
  const resultado = [...merged, ...conFila, ...sinFila];
  if (resultado.length > 0 && resultado.every(f => f.fila !== null && f.fila !== undefined)) {
    resultado.sort((a, b) => a.fila - b.fila);
  }
  resultado.forEach((f, index) => { f.id = index + 1; });
  return resultado;
}

// v15: la parrilla se ordena de primero a último del día: el STD de cada
// fila nunca puede ser menor que el de la fila anterior (igual sí).
function detectarSaltosOrden(vuelos) {
  const issues = [];
  let prev = null;
  (vuelos || []).forEach((flight, index) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(flight.time || '').trim());
    if (!m) return;
    const minutes = Number(m[1]) * 60 + Number(m[2]);
    if (prev && minutes < prev.minutes) {
      issues.push({
        indice: index,
        destino: flight.destination || '',
        numero_vuelo: flight.number || '',
        std: flight.time,
        std_anterior: prev.time,
        vuelo_anterior: prev.number || '',
        destino_anterior: prev.destino || '',
        indice_anterior: prev.indice
      });
    }
    prev = { minutes, time: flight.time, number: flight.number, indice: index, destino: flight.destination || '' };
  });
  return issues;
}

function validateFlightForImport(flight) {
  const errors = [];
  const destination = String(flight.destination || '').trim();
  const number = String(flight.number || '').trim();
  const time = String(flight.time || '').trim();
  const pax = flight.pax;

  if (!destination) errors.push('Destino no detectado.');
  if (!number) errors.push('Número de vuelo no detectado.');
  if (!/^\d{2}:\d{2}$/.test(time)) {
    errors.push('STD no detectado o con formato inválido.');
  } else {
    const [hour, minute] = time.split(':').map(Number);
    if (hour > 23 || minute > 59) errors.push('STD fuera de rango.');
  }
  if (pax === null || pax === undefined || pax === '' || !Number.isInteger(Number(pax))) {
    errors.push('PAX/WEBS no detectado.');
  }
  return errors;
}

// Render flights table inside the preview page (Airport Terminal High-Fidelity Style)
function renderDetectedFlights() {
  const container = document.getElementById('detectedFlightsBody');
  if (!container) return;

  // Inicializa y migra las fechas independientes si fuera necesario.
  ensureExtractedDataShape();

  const titleElem = document.getElementById('detectedFlightsTitle');
  if (titleElem) {
    const flightsDate = extractedData?.flightsDate || '';
    titleElem.innerHTML = buildEditableQuadrantTitle('flights', '✈️', 'Parrilla de Vuelos', flightsDate);
  }

  const calculateTimes = (stdStr) => {
    try {
      const normalizedStd = String(stdStr || '').trim();
      if (!/^\d{2}:\d{2}$/.test(normalizedStd)) {
        return { op: '?', cp: '?', preq: '?', std: '?' };
      }
      const [sh, sm] = normalizedStd.split(':').map(Number);
      if (sh > 23 || sm > 59) {
        return { op: '?', cp: '?', preq: '?', std: '?' };
      }
      let stdMins = sh * 60 + sm;
      
      // v12.0: CP = STD−60 (cierre) y PRE-Q = STD−50 (pre-queue).
      let cpMins = stdMins - 60;
      if (cpMins < 0) cpMins += 1440;
      let preqMins = stdMins - 50;
      if (preqMins < 0) preqMins += 1440;
      
      // OP (apertura de mostrador) es 3 horas antes de STD
      let opMins = stdMins - 180;
      if (opMins < 0) opMins += 1440;
      
      const formatMins = (m) => {
        const h = Math.floor(m / 60);
        const mins = m % 60;
        return `${String(h).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
      };
      
      return {
        op: formatMins(opMins),
        cp: formatMins(cpMins),
        preq: formatMins(preqMins),
        std: normalizedStd
      };
    } catch(e) {
      return { op: '?', cp: '?', preq: '?', std: '?' };
    }
  };

  container.innerHTML = extractedData.flights.map((f, idx) => {
    const isEditing = editingFlightId === f.id;
    const times = calculateTimes(f.time);
    const validationErrors = validateFlightForImport(f);
    f.validation_errors = validationErrors;
    const hasValidationError = validationErrors.length > 0;
    const missingValue = '<span style="color:#ef4444; font-weight:900;" title="Dato no detectado">?</span>';

    if (isEditing) {
      return `
        <tr style="border-bottom: 1px solid #282828; background: #1a1a1a;">
          <td style="padding: 8px 4px; color:#888;">${idx + 1}</td>
          <td style="padding: 8px 4px;"><input type="text" value="${escapeHtml(f.destination || '')}" id="edit_flight_dest_${f.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px; text-transform: uppercase;"></td>
          <td style="padding: 8px 4px;"><input type="text" value="${escapeHtml(f.number || '')}" id="edit_flight_number_${f.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px; text-transform: uppercase;"></td>
          <td style="padding: 8px 4px; color: var(--text-muted); font-size: 11px;">${times.op}</td>
          <td style="padding: 8px 4px; color: var(--text-muted); font-size: 11px;">${times.cp}</td>
          <td style="padding: 8px 4px;"><input type="text" value="${escapeHtml(f.agents || '')}" id="edit_flight_agents_${f.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px; text-transform: uppercase;"></td>
          <td style="padding: 8px 4px; color: var(--text-muted); font-size: 11px;">${times.preq}</td>
          <td style="padding: 8px 4px;"><input type="time" value="${f.time || ''}" id="edit_flight_time_${f.id}" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px;"></td>
          <td style="padding: 8px 4px;"><input type="number" value="${f.pax !== undefined && f.pax !== null && f.pax !== '' ? f.pax : ''}" id="edit_flight_pax_${f.id}" min="10" max="300" style="width: 100%; padding: 4px 6px; border: 1px solid var(--primary); border-radius: 4px; background: #000; color: #fff; font-family: inherit; font-size:12px;" placeholder="—"></td>
          <td style="padding: 8px 4px; text-align: center;">
            <div style="display: flex; gap: 4px; justify-content: center;">
              <button onclick="saveEditFlight(${f.id})" style="background: var(--success); color: white; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight:700;">✓</button>
              <button onclick="cancelEditFlight()" style="background: var(--text-muted); color: white; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight:700;">✗</button>
            </div>
          </td>
        </tr>`;
    } else {
      const hasPax = f.pax !== undefined && f.pax !== null && f.pax !== '';
      const paxInt = hasPax ? parseInt(f.pax, 10) : NaN;
      const isLowPax = hasPax && !isNaN(paxInt) && paxInt <= 100;
      const paxColor = isLowPax ? '#22c55e' : '#a0a0a0';
      const paxWeight = isLowPax ? 'bold' : 'normal';
      const paxDisplay = hasPax ? f.pax : missingValue;
      const destinationDisplay = f.destination ? escapeHtml(f.destination) : missingValue;
      const numberDisplay = f.number ? getFlightNumberBadge(f.number) : missingValue;
      const timeIsMissing = times.std === '?';
      const rowStyle = hasValidationError
        ? 'border-bottom:1px solid #7f1d1d; background:rgba(239,68,68,0.10);'
        : 'border-bottom:1px solid #1f1f1f; transition:background 0.15s;';
      const hoverAttrs = hasValidationError
        ? ''
        : `onmouseover="this.style.background='#161616'" onmouseout="this.style.background='none'"`;
      
      return `
        <tr style="${rowStyle}" ${hoverAttrs}>
          <td style="padding: 10px 4px; color: #9ca3b4; font-weight: bold;">${idx + 1}</td>
          <td style="padding: 10px 4px; color: #9ca3b4; font-weight: bold;">${destinationDisplay}</td>
          <td style="padding: 10px 4px;">${numberDisplay}</td>
          <td style="padding: 10px 4px; color: ${timeIsMissing ? '#ef4444' : '#9ca3b4'};">${times.op}</td>
          <td style="padding: 10px 4px; color: ${timeIsMissing ? '#ef4444' : '#9ca3b4'};">${times.cp}</td>
          <td style="padding: 10px 4px; color: #9ca3b4; font-style: italic;">${escapeHtml(f.agents || '')}</td>
          <td style="padding: 10px 4px; color: ${timeIsMissing ? '#ef4444' : '#9ca3b4'};">${times.preq}</td>
          <td style="padding: 10px 4px; color: ${timeIsMissing ? '#ef4444' : '#ff9f00'}; font-weight: bold;">${times.std}</td>
          <td style="padding: 10px 4px; color: ${hasPax ? paxColor : '#ef4444'}; font-weight: ${hasPax ? paxWeight : 'bold'};">${paxDisplay}</td>
          <td style="padding: 10px 4px; text-align: center;">
            <div style="display: flex; gap: 4px; justify-content: center; align-items: center;">
              <button onclick="startEditFlight(${f.id})" style="background: transparent; border: 1px solid #333; color: #888; padding: 4px 6px; border-radius: 4px; cursor: pointer; font-size: 11px;" title="Editar">✏️</button>
              <button onclick="deleteFlightFromPreview(${f.id})" style="background: transparent; border: 1px solid #333; color: var(--danger); padding: 4px 6px; border-radius: 4px; cursor: pointer; font-size: 11px;" title="Eliminar">🗑️</button>
              <button onclick="insertFlightAfter(${f.id})" style="background: transparent; border: 1px solid #333; color: var(--success); padding: 4px 6px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight: bold;" title="Insertar vuelo debajo">+</button>
            </div>
          </td>
        </tr>`;
    }
  }).join('');
}

// Inline edit handlers for flights
function startEditFlight(id) {
  editingFlightId = id;
  renderDetectedFlights();
}

function cancelEditFlight() {
  if (editingFlightId === newlyCreatedFlightId) {
    // Descartamos la fila de vuelo recién creada con '+' si se pulsa cancelar
    extractedData.flights = extractedData.flights.filter(f => f.id !== newlyCreatedFlightId);
  }
  editingFlightId = null;
  newlyCreatedFlightId = null;
  renderDetectedFlights();
}

function saveEditFlight(id) {
  if (id === newlyCreatedFlightId) {
    newlyCreatedFlightId = null; // Guardado con éxito, reseteamos la variable
  }
  const numberInput = document.getElementById(`edit_flight_number_${id}`);
  const destInput = document.getElementById(`edit_flight_dest_${id}`);
  const timeInput = document.getElementById(`edit_flight_time_${id}`);
  const agentsInput = document.getElementById(`edit_flight_agents_${id}`);
  const paxInput = document.getElementById(`edit_flight_pax_${id}`);

  if (!numberInput || !timeInput || !destInput) return;

  const number = numberInput.value.trim().toUpperCase();
  const destination = destInput.value.trim().toUpperCase();
  const time = timeInput.value.trim();
  const agents = agentsInput ? agentsInput.value.trim().toUpperCase() : '';
  
  let pax = null;
  if (paxInput && paxInput.value.trim() !== '') {
    pax = parseInt(paxInput.value, 10);
    if (isNaN(pax)) pax = null;
  }

  if (!number || !time || !destination) {
    alert('El número de vuelo, destino y la hora son obligatorios.');
    return;
  }

  const flightIndex = extractedData.flights.findIndex(f => f.id === id);
  if (flightIndex !== -1) {
    const flight = extractedData.flights[flightIndex];
    flight.number = number;
    flight.airline = number.substring(0, 2);
    flight.destination = destination;
    flight.time = time;
    flight.agents = agents;
    flight.pax = pax;
    flight.validation_errors = validateFlightForImport(flight);
    if (flight.validation_errors.length > 0) {
      alert(
        'La fila se ha guardado, pero todavía necesita revisión:\n\n' +
        flight.validation_errors.join('\n')
      );
    }
  }

  editingFlightId = null;
  invalidateQuadrantReview('flights');
  renderDetectedFlights();
}

function deleteFlightFromPreview(id) {
  if (confirm('¿Deseas eliminar este vuelo de la previsualización?')) {
    extractedData.flights = extractedData.flights.filter(f => f.id !== id);
    invalidateQuadrantReview('flights');
    renderDetectedFlights();
  }
}

function parseQuadrantDateToISO(value) {
  const text = String(value || '').trim();
  let match = text.match(/^(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?$/);
  if (match) {
    const fallbackYear = Number(document.getElementById('currentDate')?.value?.slice(0, 4)) || new Date().getFullYear();
    let year = match[3] ? Number(match[3]) : fallbackYear;
    if (year < 100) year += 2000;
    return `${String(year).padStart(4, '0')}-${String(Number(match[2])).padStart(2, '0')}-${String(Number(match[1])).padStart(2, '0')}`;
  }
  const months = { ENERO:1, FEBRERO:2, MARZO:3, ABRIL:4, MAYO:5, JUNIO:6, JULIO:7, AGOSTO:8, SEPTIEMBRE:9, OCTUBRE:10, NOVIEMBRE:11, DICIEMBRE:12 };
  const upper = text.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  match = upper.match(/(\d{1,2})\s+DE\s+([A-Z]+)(?:\s+DE\s+(\d{4}))?/);
  if (match && months[match[2]]) {
    const fallbackYear = Number(document.getElementById('currentDate')?.value?.slice(0, 4)) || new Date().getFullYear();
    const year = Number(match[3]) || fallbackYear;
    return `${year}-${String(months[match[2]]).padStart(2, '0')}-${String(Number(match[1])).padStart(2, '0')}`;
  }
  return document.getElementById('currentDate')?.value || new Date().toISOString().slice(0, 10);
}

function formatQuadrantDateFromISO(isoDate) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : String(isoDate || '');
}

function buildEditableQuadrantTitle(type, icon, label, dateValue) {
  const visibleDate = dateValue || 'Añadir fecha';
  return `${icon} ${label} — <button type="button" onclick="openQuadrantDatePicker('${type}', event)" title="Cambiar fecha" style="background:transparent; border:0; border-bottom:1px dashed #64748b; color:#fff; padding:0 1px 2px; cursor:pointer; font:inherit; font-weight:inherit; letter-spacing:inherit; text-transform:inherit;">${escapeHtml(visibleDate)}</button>`;
}

function openQuadrantDatePicker(type, event) {
  if (subidaEnCurso()) { avisoEsperaSubida(); return; } // v26: nada de cambiar la fecha mientras carga
  ensureExtractedDataShape();
  // Un input nuevo en cada clic evita que el navegador reutilice la posición anterior.
  document.getElementById('quadrantDatePicker')?.remove();
  const picker = document.createElement('input');
  picker.type = 'date';
  picker.id = 'quadrantDatePicker';
  const currentValue = type === 'agents' ? extractedData.agentsDate : extractedData.flightsDate;
  // Sin fecha guardada se abre SIN valor: el calendario arranca en el mes
  // actual con hoy marcado y «Hoy»/el día de hoy SÍ disparan el cambio
  // (si se precargara hoy, el navegador lo ignoraría por no haber cambio).
  picker.value = currentValue && currentValue.trim() ? parseQuadrantDateToISO(currentValue) : '';
  const rect = event?.currentTarget?.getBoundingClientRect();
  const pickerWidth = 170;
  const left = rect ? Math.min(Math.max(8, rect.left), window.innerWidth - pickerWidth - 8) : 8;
  const top = rect ? rect.bottom + 4 : 8;
  Object.assign(picker.style, {
    position:'fixed', left:`${left}px`, top:`${top}px`, width:`${pickerWidth}px`, height:'32px',
    opacity:'0.01', zIndex:'3000', cursor:'pointer'
  });
  document.body.appendChild(picker);

  const removePicker = () => setTimeout(() => picker.remove(), 200);
  picker.onchange = () => {
    const displayDate = formatQuadrantDateFromISO(picker.value);
    if (displayDate) {
      if (type === 'agents') {
        extractedData.agentsDate = displayDate;
        renderDetectedAgents();
      } else {
        extractedData.flightsDate = displayDate;
        renderDetectedFlights();
      }
    } else if (type === 'agents') {
      // «Borrar» en el calendario: la fecha vuelve a «Añadir fecha».
      extractedData.agentsDate = '';
      renderDetectedAgents();
    } else {
      extractedData.flightsDate = '';
      renderDetectedFlights();
    }
    // Cambiar o borrar la fecha saca el cuadrante del estado revisado:
    // para el marco verde hacen falta fecha + verificación sin avisos.
    invalidateQuadrantReview(type);
    removePicker();
  };
  picker.onblur = removePicker;

  // Espera un frame para que el navegador calcule la nueva posición antes de abrir.
  picker.getBoundingClientRect();
  requestAnimationFrame(() => {
    try {
      if (typeof picker.showPicker === 'function') picker.showPicker();
      else picker.click();
    } catch (_) {
      picker.click();
    }
  });
}

function getTodayDisplayDate() {
  const today = new Date();
  const options = { weekday: 'long', day: 'numeric', month: 'long' };
  const dateStr = today.toLocaleDateString('es-ES', options);
  return dateStr.charAt(0).toUpperCase() + dateStr.slice(1);
}

// Estructura vacía con fechas independientes para cada cuadrante.
function initializeMockExtractedData() {
  extractedData = {
    agentsDate: '',
    flightsDate: '',
    agents: [],
    flights: []
  };
}

function ensureExtractedDataShape() {
  if (!extractedData) {
    initializeMockExtractedData();
    return;
  }
  // Migración defensiva desde la antigua propiedad compartida "date".
  if (typeof extractedData.agentsDate !== 'string') {
    extractedData.agentsDate = extractedData.agents?.length
      ? String(extractedData.date || '')
      : '';
  }
  if (typeof extractedData.flightsDate !== 'string') {
    extractedData.flightsDate = extractedData.flights?.length
      ? String(extractedData.date || '')
      : '';
  }
}
function zoomPreviewImage(url) {
  let lightbox = document.getElementById('lightboxModal');
  if (!lightbox) {
    lightbox = document.createElement('div');
    lightbox.id = 'lightboxModal';
    lightbox.className = 'modal-overlay';
    lightbox.style.zIndex = '2000';
    lightbox.onclick = () => lightbox.classList.remove('active');
    lightbox.innerHTML = `
      <div style="max-width: 95%; max-height: 95%; position: relative; display: flex; flex-direction: column; align-items: center; gap: 15px;" onclick="event.stopPropagation()">
        <!-- Image container scrollable with auto overflow to prevent cut-offs -->
        <div id="lightboxWrapper" style="overflow: auto; max-height: 80vh; max-width: 90vw; background: #000; border-radius: 8px; border: 1px solid var(--border); display: flex; align-items: flex-start; justify-content: center; padding: 20px; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
          <img id="lightboxImg" src="" style="width: 100%; max-width: none; transition: width 0.15s ease; cursor: grab;">
        </div>
        
        <!-- Zoom Controls -->
        <div style="display: flex; gap: 10px; background: rgba(0,0,0,0.85); padding: 8px 16px; border-radius: 30px; border: 1px solid var(--border); box-shadow: 0 4px 10px rgba(0,0,0,0.3); z-index: 2010;">
          <button onclick="changeLightboxZoom(0.2)" style="background: var(--bg-hover); color: white; border: none; width: 32px; height: 32px; border-radius: 50%; cursor: pointer; font-weight: bold; font-size:16px; display:flex; align-items:center; justify-content:center;" title="Acercar">+</button>
          <button onclick="changeLightboxZoom(-0.2)" style="background: var(--bg-hover); color: white; border: none; width: 32px; height: 32px; border-radius: 50%; cursor: pointer; font-weight: bold; font-size:16px; display:flex; align-items:center; justify-content:center;" title="Alejar">-</button>
          <button onclick="resetLightboxZoom()" style="background: var(--bg-hover); color: white; border: none; padding: 0 12px; height: 32px; border-radius: 16px; cursor: pointer; font-size:12px; font-weight: 600;" title="Restaurar">100%</button>
          <button onclick="document.getElementById('lightboxModal').classList.remove('active')" style="background: var(--danger); color: white; border: none; padding: 0 12px; height: 32px; border-radius: 16px; cursor: pointer; font-size:12px; font-weight: 600;" title="Cerrar">Cerrar</button>
        </div>
      </div>`;
    document.body.appendChild(lightbox);
  }
  
  document.getElementById('lightboxImg').src = url;
  currentZoomScale = 1.0; // Reset scale
  document.getElementById('lightboxImg').style.width = '100%';
  lightbox.classList.add('active');
}

let currentZoomScale = 1.0;

function changeLightboxZoom(diff) {
  const img = document.getElementById('lightboxImg');
  if (!img) return;
  currentZoomScale += diff;
  currentZoomScale = Math.max(0.6, Math.min(3.0, currentZoomScale)); // bound zoom scale between 60% and 300%
  img.style.width = (100 * currentZoomScale) + '%';
  
  // Update cursor based on zoom
  if (currentZoomScale > 1.0) {
    img.style.cursor = 'move';
  } else {
    img.style.cursor = 'grab';
  }
}

function resetLightboxZoom() {
  const img = document.getElementById('lightboxImg');
  if (!img) return;
  currentZoomScale = 1.0;
  img.style.width = '100%';
  img.style.cursor = 'grab';
}

function saveApiKey(val) {
  localStorage.setItem('aeroshift_openai_key', val.trim());
}

function saveBackendUrl(val) {
  localStorage.setItem('aeroshift_backend_url', val.trim());
}

// Listen to backendUrl changes
if (document.getElementById('backendUrl')) {
  document.getElementById('backendUrl').addEventListener('change', (e) => {
    saveBackendUrl(e.target.value);
  });
}

function resetGridAssignments() {
  if (confirm('¿Estás seguro de que deseas vaciar todas las asignaciones para la fecha seleccionada?')) {
    const date = document.getElementById('currentDate').value;
    state.assignments[date] = {};
    saveData();
    renderAll();
    
    const optStatus = document.getElementById('optStatus');
    if (optStatus) {
      optStatus.style.display = 'block';
      optStatus.className = 'opt-status-box info';
      optStatus.innerHTML = '<strong>Información:</strong> Se han vaciado todas las asignaciones del día.';
    }
  }
}

// ==========================================
// OR-TOOLS OPTIMIZER INTEGRATION
// ==========================================
async function runOrToolsOptimization() {
  const date = document.getElementById('currentDate').value;
  const optStatus = document.getElementById('optStatus');
  const minSep = parseInt(document.getElementById('optMinSep').value) || 45;
  const preferAirlines = document.getElementById('optPreferAirlines').checked;
  const backendUrl = document.getElementById('backendUrl').value.trim() || 'http://localhost:8000';
  const optModoElem = document.getElementById('optModo');
  const optModo = optModoElem ? optModoElem.value : 'PROPORCIONAL';

  if (!optStatus) return;

  optStatus.style.display = 'block';
  optStatus.className = 'opt-status-box info';
  optStatus.innerHTML = '<div style="display:flex; align-items:center; gap:10px;"><div class="spinner"></div><span>Conectando con el Servidor Backend OR-Tools...</span></div>';

  const payload = {
    agents: state.agents,
    flights: state.flights,
    modo: optModo,
    reglas: JSON.parse(localStorage.getItem('aeroshift_reglas') || 'null')
  };

  try {
    const response = await fetch(`${backendUrl}/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(`Error de red: ${response.status}`);
    }

    const data = await response.json();
    if (data.success) {
      // Apply assignments
      state.assignments[date] = {};
      for (const [fId, aId] of Object.entries(data.assignments)) {
        state.assignments[date][parseInt(fId)] = aId;
      }
      saveData();
      renderAll();

      optStatus.className = 'opt-status-box success';
      optStatus.innerHTML = `
        <strong>¡Éxito matemático! (OR-Tools)</strong><br>
        La parrilla ha sido optimizada con éxito respetando todas las restricciones laborales.<br>
        - Asignaciones realizadas: ${Object.keys(data.assignments).length}<br>
        - Vuelos sin asignar por conflicto: ${data.unassigned_flights.length}<br>
        - Carga de trabajo máxima: ${data.max_workload} vuelos por agente.
      `;
    } else {
      throw new Error(data.message || 'El solucionador reportó un problema de factibilidad.');
    }
  } catch (error) {
    console.warn('Backend OR-Tools no disponible, ejecutando motor heurístico local:', error);
    
    // FALLBACK TO CLIENT-SIDE HEURISTIC OPTIMIZATION
    optStatus.className = 'opt-status-box info';
    optStatus.innerHTML = '<div style="display:flex; align-items:center; gap:10px;"><div class="spinner"></div><span>Servidor local no detectado. Optimizando localmente con Motor Heurístico AeroShift...</span></div>';
    
    setTimeout(() => {
      try {
        const localResults = clientSideOptimize(state.agents, state.flights, minSep, preferAirlines);
        state.assignments[date] = localResults.assignments;
        saveData();
        renderAll();

        optStatus.className = 'opt-status-box success';
        optStatus.style.borderLeft = '4px solid #f59e0b'; // Amber warning color to show it was local
        optStatus.innerHTML = `
          <strong>¡Parrilla Optimizada! (Motor Heurístico Local)</strong><br>
          <small style="color:var(--text-muted);">Nota: Servidor OR-Tools offline. Se utilizó el algoritmo local en JS.</small><br>
          - Asignaciones exitosas: ${localResults.assigned_count}<br>
          - Vuelos sin asignar por conflicto: ${localResults.unassigned_count}<br>
          - Carga máxima: ${localResults.max_workload} embarques/agente.
        `;
      } catch (err) {
        optStatus.className = 'opt-status-box error';
        optStatus.innerHTML = `<strong>Error de optimización:</strong> ${err.message}`;
      }
    }, 1000);
  }
}

// Local Heuristic Solver in JS
function getAgentExclusionIntervals(agent) {
  const intervals = [];
  const timeToMins = (t) => {
    if (!t || !t.includes(':')) return 0;
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  
  // 1. Split shift pause
  if (agent.bloque2 && agent.fin) {
    const b1_fin = timeToMins(agent.fin);
    const b2_ini = timeToMins(agent.bloque2.inicio);
    intervals.push({ ini: b1_fin, fin: b2_ini });
  }
  
  // 2. Mixed role interval
  const roleStr = agent.role || agent.rol || '';
  const match = roleStr.match(/\((\d{2}:\d{2})-(\d{2}:\d{2})\s+([A-ZÁÉÍÓÚÜÑ]+(?:\s+[A-ZÁÉÍÓÚÜÑ]+)*)\)/);
  if (match) {
    const [_, iniStr, finStr, restrictedRole] = match;
    const ROLES_NO_EMBARCAN = ['DSM','PSM','OPS','TKT','TKD','LL','SOMBRA','SHADOW','SHADOWING','FAMI','SICK','CURSO','NUEVO','NEW','AUTOCHECKIN'];
    const primaryReason = restrictedRole.toUpperCase().trim().split(/\s+/)[0];
    if (ROLES_NO_EMBARCAN.includes(primaryReason)) {
      intervals.push({
        ini: timeToMins(iniStr),
        fin: timeToMins(finStr)
      });
    }
  }
  
  return intervals;
}

function clientSideOptimize(agents, flights, minSep, preferAirlines) {
  const sortedFlights = [...flights].sort((a, b) => a.time.localeCompare(b.time));
  const assignments = {};
  const agentWorkloads = {};
  agents.forEach(a => { agentWorkloads[a.id] = 0; });

  const timeToMinutes = (tStr) => {
    const [h, m] = tStr.split(':').map(Number);
    return h * 60 + m;
  };

  const getFlightShift = (timeStr) => {
    const mins = timeToMinutes(timeStr);
    if (mins >= 360 && mins < 840) return 'morning';
    if (mins >= 840 && mins < 1320) return 'afternoon';
    return 'night';
  };

  let assignedCount = 0;
  let unassignedCount = 0;

  sortedFlights.forEach(f => {
    const fShift = getFlightShift(f.time);
    const fMins = timeToMinutes(f.time);

    // Find candidate agents
    const candidates = agents.filter(agent => {
      // 0. Roles y estados que nunca pueden embarcar durante toda la jornada.
      const roleText = String(agent.role || agent.rol || '').toUpperCase().trim();
      const baseRoleMatch = roleText.match(/^([A-ZÁÉÍÓÚÜÑ]+)/);
      const baseRole = baseRoleMatch ? baseRoleMatch[1] : '';
      const fullShiftStatus = !/\d{1,2}:\d{2}/.test(roleText)
        && /\((SICK|NUEVO|NEW)\)/.test(roleText);
      const fullShiftNoBoardRoles = ['DSM','PSM','OPS','TKT','TKD','LL','SOMBRA','SHADOW','SHADOWING','FAMI','SICK','CURSO','NUEVO','NEW','AUTOCHECKIN'];
      if (fullShiftNoBoardRoles.includes(baseRole) || fullShiftStatus) return false;

      // 1. Shift check
      if (!agent.shifts.includes(fShift)) return false;

      // 1b. Check overlap with exclusion intervals (mixed role / split shift pause)
      const exclIntervals = getAgentExclusionIntervals(agent);
      const flightStart = fMins - 40; // emb_inicio is STD - 40 mins
      const flightEnd = fMins + 15;   // emb_fin is STD + 15 mins
      
      let isExcluded = false;
      for (const interval of exclIntervals) {
        if (flightStart < interval.fin && flightEnd > interval.ini) {
          isExcluded = true;
          break;
        }
      }
      if (isExcluded) return false;

      // 2. Overlap check
      let overlap = false;
      const assignedToAgent = Object.entries(assignments)
        .filter(([_, aId]) => aId === agent.id)
        .map(([flId]) => flights.find(fl => fl.id === parseInt(flId)))
        .filter(Boolean);

      for (const af of assignedToAgent) {
        const afMins = timeToMinutes(af.time);
        let diff = Math.abs(fMins - afMins);
        if (diff > 1440 - minSep) diff = 1440 - diff; // midnight wrap
        if (diff < minSep) {
          overlap = true;
          break;
        }
      }

      return !overlap;
    });

    if (candidates.length === 0) {
      unassignedCount++;
      return;
    }

    // Score candidates
    const scoredCandidates = candidates.map(agent => {
      let score = 100;
      
      // Preferred airline match
      if (preferAirlines && agent.airline && agent.airline.toUpperCase() === f.airline.toUpperCase()) {
        score += 150;
      }
      
      // Workload penalty (lower workload = higher preference)
      const workload = agentWorkloads[agent.id] || 0;
      score -= workload * 30;

      return { agent, score };
    });

    // Sort by score descending
    scoredCandidates.sort((a, b) => b.score - a.score);
    const best = scoredCandidates[0].agent;

    assignments[f.id] = best.id;
    agentWorkloads[best.id] = (agentWorkloads[best.id] || 0) + 1;
    assignedCount++;
  });

  const workloadsList = Object.values(agentWorkloads);
  const maxWorkload = workloadsList.length > 0 ? Math.max(...workloadsList) : 0;

  return {
    assignments,
    assigned_count: assignedCount,
    unassigned_count: unassignedCount,
    max_workload: maxWorkload
  };
}

// ==========================================
// AI AUDITOR INTEGRATION
// ==========================================
async function runAiAudit() {
  const date = document.getElementById('currentDate').value;
  const container = document.getElementById('auditResultContainer');
  const openaiKey = localStorage.getItem('aeroshift_openai_key') || '';
  const backendUrl = document.getElementById('backendUrl').value.trim() || 'http://localhost:8000';
  const minSep = parseInt(document.getElementById('optMinSep').value) || 45;

  if (!container) return;

  container.innerHTML = `
    <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:200px; gap:12px; color:var(--text-muted);">
      <div class="spinner"></div>
      <strong>La Inteligencia Artificial está analizando tu parrilla de turnos...</strong>
      <small>Verificando tiempos de traslado, jornadas y equidad.</small>
    </div>
  `;

  const payload = {
    agents: state.agents,
    flights: state.flights,
    assignments: state.assignments[date] || {},
    min_separation: minSep
  };

  try {
    // Attempt backend first
    const response = await fetch(`${backendUrl}/audit`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(`Servidor responde con error ${response.status}`);
    }

    const data = await response.json();
    renderAuditReport(data.report, data.score, data.rating, data.is_generative);

  } catch (error) {
    console.warn('Backend Auditor offline, ejecutando Auditoría IA Cliente (Local)...', error);
    
    // CHECK IF CLIENT-SIDE OPENAI IS POSSIBLE DIRECTLY
    if (openaiKey && openaiKey.length > 20) {
      try {
        // Direct Client-side OpenAI GPT-4o-mini request!
        const mathAudit = clientSideAudit(state.agents, state.flights, state.assignments[date] || {}, minSep);
        const report = await callOpenaiDirectly(openaiKey, mathAudit, minSep);
        renderAuditReport(report, mathAudit.score, mathAudit.rating, true);
        return;
      } catch (directErr) {
        console.warn('Fallo en llamada directa de OpenAI, usando reporte local:', directErr);
      }
    }

    // fallback to local rule-based technical audit report
    const localAudit = clientSideAudit(state.agents, state.flights, state.assignments[date] || {}, minSep);
    renderAuditReport(localAudit.report, localAudit.score, localAudit.rating, false);
  }
}

function renderAuditReport(markdown, score, rating, isGenerative) {
  const container = document.getElementById('auditResultContainer');
  if (!container) return;

  const htmlReport = parseMarkdown(markdown);
  
  let scoreColor = '#10b981'; // green
  if (score < 50) scoreColor = '#ef4444'; // red
  else if (score < 80) scoreColor = '#f59e0b'; // orange

  container.innerHTML = `
    <div class="audit-report">
      <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid var(--border); padding-bottom:12px; margin-bottom:16px;">
        <div>
          <span style="font-size:12px; text-transform:uppercase; font-weight:700; color:var(--text-muted); letter-spacing:0.5px;">Resultado de Auditoría</span>
          <h2 style="margin:0; font-size:20px; font-weight:800; color:${scoreColor}">${score}% — ${rating}</h2>
        </div>
        <div style="text-align:right;">
          <span style="font-size:11px; background:${isGenerative ? 'rgba(99, 102, 241, 0.15)' : 'var(--bg-hover)'}; color:${isGenerative ? '#6366f1' : 'var(--text-secondary)'}; padding:4px 8px; border-radius:12px; font-weight:600; text-transform:uppercase;">
            ${isGenerative ? '✨ GPT-4o-mini' : '💻 Motor Heurístico'}
          </span>
        </div>
      </div>
      <div class="audit-report-body">
        ${htmlReport}
      </div>
    </div>
  `;
}

// Direct OpenAI API Client Call (for local offline-backend mode with API key)
async function callOpenaiDirectly(apiKey, mathAudit, minSep) {
  const prompt = `
  Actúa como un experto consultor de operaciones de handling terrestre para aeropuertos de primer nivel.
  He realizado un análisis matemático y operativo de la parrilla de turnos y asignaciones de hoy.
  Por favor, redacta un informe de consultoría gerencial ejecutivo en español basándote estrictamente en estos datos de hoy:
  
  MÉTRICAS DEL ANÁLISIS:
  - Puntuación general de eficiencia: ${mathAudit.score}/100 (${mathAudit.rating})
  - Solapamientos críticos detectados (separación < ${minSep} min): ${mathAudit.overlaps.length}
  - Detalles de solapamientos: ${JSON.stringify(mathAudit.overlaps)}
  - Infracciones de turno detectadas (agente asignado fuera de su horario contratado): ${mathAudit.shift_violations.length}
  - Detalles de incidencias: ${JSON.stringify(mathAudit.shift_violations)}
  - Vuelos sin asignar: ${mathAudit.unassigned_count} (Vuelos: ${JSON.stringify(mathAudit.unassigned_flights)})
  - Rango de desequilibrio de carga laboral: Max ${mathAudit.max_w} vs Min ${mathAudit.min_w} vuelos. ${mathAudit.imbalance_details}
  - Coincidencias exitosas de aerolínea preferida logradas: ${mathAudit.successful_preferences}
  
  Instrucciones de formato:
  1. Saluda como "AeroShift Copilot" (Asistente IA direct-to-cloud).
  2. Redacta el informe con estilo pulido, asertivo, estructurado en secciones ejecutivas con formato Markdown.
  3. Proporciona recomendaciones directas para resolver los solapamientos críticos (sugiere utilizar el Optimizador Matemático OR-Tools).
  4. Redacta de forma amigable y concisa (máximo 400 palabras).
  `;

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Eres AeroShift Copilot, un auditor de operaciones terrestres aeroportuarias de handling.' },
        { role: 'user', content: prompt }
      ],
      temperature: 0.7
    })
  });

  if (!response.ok) {
    throw new Error(`OpenAI responde con error: ${response.status}`);
  }

  const data = await response.json();
  return data.choices[0].message.content;
}

// Client-side math auditor in JS
function clientSideAudit(agents, flights, assignments, minSep) {
  const overlaps = [];
  const shift_violations = [];
  const unassigned_flights = [];
  let successful_preferences = 0;

  const timeToMinutes = (tStr) => {
    const [h, m] = tStr.split(':').map(Number);
    return h * 60 + m;
  };

  const getFlightShift = (timeStr) => {
    const mins = timeToMinutes(timeStr);
    if (mins >= 360 && mins < 840) return 'morning';
    if (mins >= 840 && mins < 1320) return 'afternoon';
    return 'night';
  };

  const getShiftLabel = (key) => {
    const map = { morning: 'Mañana (06:00-14:00)', afternoon: 'Tarde (14:00-22:00)', night: 'Noche (22:00-06:00)' };
    return map[key] || key;
  };

  // Group flights assigned to each agent
  const agentFlights = {};
  agents.forEach(a => { agentFlights[a.id] = []; });

  flights.forEach(f => {
    const assignedAgentId = assignments[f.id];
    if (assignedAgentId) {
      if (agentFlights[assignedAgentId]) {
        agentFlights[assignedAgentId].push(f);
      }
    } else {
      unassigned_flights.push(f);
    }
  });

  // Check Overlaps & Shift Violations
  agents.forEach(agent => {
    const aFlights = agentFlights[agent.id] || [];
    const sorted = [...aFlights].sort((a, b) => a.time.localeCompare(b.time));

    // Overlaps
    for (let i = 0; i < sorted.length - 1; i++) {
      const f1 = sorted[i];
      const f2 = sorted[i+1];
      const t1 = timeToMinutes(f1.time);
      const t2 = timeToMinutes(f2.time);
      
      let diff = Math.abs(t1 - t2);
      if (diff > 1440 - minSep) diff = 1440 - diff;

      if (diff < minSep) {
        overlaps.push({
          agentName: agent.name,
          flight1: f1,
          flight2: f2,
          separation: diff
        });
      }
    }

    // Shifts
    sorted.forEach(f => {
      const fShift = getFlightShift(f.time);
      if (!agent.shifts.includes(fShift)) {
        shift_violations.push({
          agentName: agent.name,
          flightNumber: f.number,
          flightTime: f.time,
          flightShift: fShift,
          agentShifts: agent.shifts
        });
      }

      // Check mixed role exclusions or split shift pauses in audit
      const exclIntervals = getAgentExclusionIntervals(agent);
      const fMins = timeToMinutes(f.time);
      const flightStart = fMins - 40;
      const flightEnd = fMins + 15;
      
      let isExcluded = false;
      let violatedInterval = null;
      for (const interval of exclIntervals) {
        if (flightStart < interval.fin && flightEnd > interval.ini) {
          isExcluded = true;
          violatedInterval = interval;
          break;
        }
      }
      if (isExcluded) {
        const minsToHms = (m) => {
          const hrs = Math.floor(m / 60);
          const mns = m % 60;
          return `${String(hrs).padStart(2, '0')}:${String(mns).padStart(2, '0')}`;
        };
        shift_violations.push({
          agentName: agent.name,
          flightNumber: f.number,
          flightTime: f.time,
          flightShift: fShift,
          agentShifts: agent.shifts,
          isExclusionInterval: true,
          intervalStr: `${minsToHms(violatedInterval.ini)}-${minsToHms(violatedInterval.fin)}`
        });
      }

      // Preference
      if (agent.airline && agent.airline.toUpperCase() === f.airline.toUpperCase()) {
        successful_preferences++;
      }
    });
  });

  // Workloads
  const activeWorkloads = Object.values(agentFlights).map(list => list.length);
  const max_w = activeWorkloads.length > 0 ? Math.max(...activeWorkloads) : 0;
  const min_w = activeWorkloads.length > 0 ? Math.min(...activeWorkloads) : 0;
  const w_range = max_w - min_w;
  const imbalanced = w_range >= 3 && agents.length > 1;

  let score = 100;
  score -= overlaps.length * 25;
  score -= shift_violations.length * 15;
  score -= unassigned_flights.length * 5;
  if (imbalanced) score -= 8;
  score = Math.max(0, Math.min(100, score));

  let rating = "Sobresaliente 🌟";
  if (score < 50) rating = "Crítico / Deficiente 🚨";
  else if (score < 75) rating = "Aceptable con Errores ⚠️";
  else if (score < 90) rating = "Bueno / Mejorable 👍";

  // Build markdown text
  let md = `# Informe de Auditoría Operativa

## Eficiencia de la Parrilla: **${score}%** (${rating})

---

### 🚨 Conflictos de Horarios (Solapamientos): ${overlaps.length}
`;

  if (overlaps.length === 0) {
    md += '✅ **Excelente.** Ningún agente tiene solapamiento de tareas para hoy.\n';
  } else {
    overlaps.forEach(o => {
      md += `- **${o.agentName}** tiene vuelos excesivamente seguidos:\n`;
      md += `  - \`${o.flight1.number}\` (${o.flight1.time}) Puerta \`${o.flight1.gate}\`\n`;
      md += `  - \`${o.flight2.number}\` (${o.flight2.time}) Puerta \`${o.flight2.gate}\`\n`;
      md += `  - *Separación:* ${o.separation} min. (Min. requerido: ${minSep} min).\n`;
    });
  }

  md += `
### 🕒 Incidencias de Jornada Laboral: ${shift_violations.length}
`;

  if (shift_violations.length === 0) {
    md += '✅ **Cumplimiento total.** Todos los agentes asignados operan dentro de su jornada laboral contratada.\n';
  } else {
    shift_violations.forEach(sv => {
      if (sv.isExclusionInterval) {
        md += `- **${sv.agentName}** está asignado al vuelo \`${sv.flightNumber}\` (${sv.flightTime}), pero tiene una restricción horaria / de rol mixto o pausa durante el intervalo **${sv.intervalStr}**.\n`;
      } else {
        const shiftsStr = sv.agentShifts.map(sh => getShiftLabel(sh)).join(', ');
        md += `- **${sv.agentName}** está asignado al vuelo \`${sv.flightNumber}\` (${sv.flightTime}) en el turno de **${getShiftLabel(sv.flightShift)}**, pero su contrato es de **${shiftsStr}**.\n`;
      }
    });
  }

  md += `
### 📦 Vuelos Pendientes de Asignación: ${unassigned_flights.length}
`;

  if (unassigned_flights.length === 0) {
    md += '✅ **Cero desatenciones.** Todos los vuelos del aeropuerto tienen agentes asignados para coordinar el embarque.\n';
  } else {
    md += `⚠️ **Hay ${unassigned_flights.length} vuelo(s) sin atender:**\n`;
    unassigned_flights.forEach(f => {
      md += `- \`${f.number}\` (${f.time}) -> destino \`${f.destination}\` (Puerta \`${f.gate}\`).\n`;
    });
  }

  md += `
### ⚖️ Distribución Operativa de Cargas
`;

  if (imbalanced) {
    md += `⚠️ **Desequilibrio operativo severo:** Rango de diferencia es de ${w_range} vuelos. Unos agentes tienen ${max_w} vuelos mientras que otros tienen ${min_w} vuelos. Se aconseja redistribuir tareas.\n`;
  } else {
    md += `✅ **Carga bien distribuida.** La diferencia máxima de tareas entre agentes activos es de solo ${w_range} vuelo(s).\n`;
  }

  md += `
### ✈️ Afinidad por Aerolínea Contratada
- Coincidencias logradas: **${successful_preferences}** de tus asignaciones manuales.
`;

  return {
    score,
    rating,
    overlaps,
    shift_violations,
    unassigned_count: unassigned_flights.length,
    unassigned_flights: unassigned_flights.map(f => f.number),
    max_w,
    min_w,
    imbalance_details: imbalanced ? `Diferencia de ${w_range} vuelos` : 'Equilibrado',
    successful_preferences,
    report: md
  };
}

// ==========================================
// REGEX-BASED MARKDOWN PARSER (LINE-BY-LINE)
// ==========================================
function parseMarkdown(md) {
  const lines = md.split('\n');
  let inList = false;
  const htmlLines = [];

  lines.forEach(line => {
    const cleanLine = line.trim();
    if (cleanLine.startsWith('- ')) {
      if (!inList) {
        htmlLines.push('<ul>');
        inList = true;
      }
      const content = cleanLine.substring(2);
      htmlLines.push(`<li>${parseInlineMarkdown(content)}</li>`);
    } else {
      if (inList) {
        htmlLines.push('</ul>');
        inList = false;
      }
      
      if (cleanLine.startsWith('# ')) {
        htmlLines.push(`<h1>${parseInlineMarkdown(cleanLine.substring(2))}</h1>`);
      } else if (cleanLine.startsWith('## ')) {
        htmlLines.push(`<h2>${parseInlineMarkdown(cleanLine.substring(3))}</h2>`);
      } else if (cleanLine.startsWith('### ')) {
        htmlLines.push(`<h3>${parseInlineMarkdown(cleanLine.substring(4))}</h3>`);
      } else if (cleanLine === '---') {
        htmlLines.push('<hr>');
      } else if (cleanLine !== '') {
        htmlLines.push(`<p>${parseInlineMarkdown(cleanLine)}</p>`);
      }
    }
  });

  if (inList) {
    htmlLines.push('</ul>');
  }

  return htmlLines.join('\n');
}

function parseInlineMarkdown(text) {
  return text
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.*?)`/g, '<code>$1</code>');
}

async function downloadExtractionXlsx(type) {
  ensureExtractedDataShape();
  const isAgents = type === 'agents';
  const exportDate = isAgents
    ? extractedData.agentsDate
    : extractedData.flightsDate;
  const rows = isAgents ? extractedData?.agents : extractedData?.flights;
  if (!Array.isArray(rows) || rows.length === 0) {
    alert(isAgents ? 'No hay turnos para descargar.' : 'No hay vuelos para descargar.');
    return;
  }

  const backendInput = document.getElementById('backendUrl');
  const backendUrl = backendInput ? backendInput.value.trim() : 'https://aeroshift-backend.onrender.com';
  const payload = {
    type: type,
    date: exportDate || 'Fecha no detectada',
    agents: isAgents ? extractedData.agents : [],
    flights: isAgents ? [] : extractedData.flights
  };

  try {
    const response = await fetch(`${backendUrl}/export-extraction-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      let message = 'No se pudo generar el archivo Excel.';
      try {
        const errorData = await response.json();
        message = errorData.detail || message;
      } catch (_) {}
      throw new Error(message);
    }

    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const filenameMatch = disposition.match(/filename="?([^";]+)"?/i);
    const fallbackDate = String(exportDate || 'sin-fecha')
      .replace(/[^0-9A-Za-z_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sin-fecha';
    const filename = filenameMatch
      ? filenameMatch[1]
      : `aeroshift_${isAgents ? 'turnos' : 'vuelos'}_${fallbackDate}.xlsx`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (error) {
    alert(`Error al descargar el Excel:\n\n${error.message}`);
  }
}

function clearDetectedAgents() {
  if (confirm('¿Deseas vaciar por completo la lista de turnos de personal?')) {
    vaciarCuadrante('agents');
  }
}

function clearDetectedFlights() {
  if (confirm('¿Deseas vaciar por completo la parrilla de vuelos?')) {
    vaciarCuadrante('flights');
  }
}

function getRoleBadge(roleStr, canonicalRoleStr = '') {
  if (!roleStr) return '';
  const role = (canonicalRoleStr || canonicalizeRoleForOptimization(roleStr)).toUpperCase().trim();
  let color = '#ffffff'; // Default to white (which is also CSA)
  
  // Los departamentos tienen prioridad sobre CSA en roles completos o mixtos.
  if (role.includes('TKT')) { color = '#22c55e'; }       // Verde: Ventas / TKT
  else if (role.includes('LL')) { color = '#eab308'; }   // Amarillo: Llegadas / Equipajes
  else if (role.includes('OPS')) { color = '#22d3ee'; }  // Turquesa: Operaciones
  else if (role.includes('DSM')) { color = '#c084fc'; }  // Morado: DSM
  else if (role.includes('PSM')) { color = '#f472b6'; }  // Rosa: PSM
  else if (role.includes('CSA')) { color = '#ffffff'; }  // Blanco: CSA sin departamento
  
  return `<span style="color: ${color}; font-weight: bold; text-transform: uppercase; font-family: monospace; font-size: 12px; letter-spacing: 0.5px;">${roleStr}</span>`;
}

function getFlightNumberBadge(numberStr) {
  if (!numberStr) return '';
  const num = numberStr.toUpperCase().trim();
  if (num.startsWith('FR')) {
    return `<span style="color: #378add; font-weight: bold;">${escapeHtml(numberStr)}</span>`;
  } else {
    // Otras nomenclaturas: texto rojo, sin fondo, borde ni recuadro.
    return `<span style="color: #f43f5e; font-weight: bold; letter-spacing: 0.5px; font-size: 11.5px; font-family: monospace;">${escapeHtml(numberStr)}</span>`;
  }
}



function updateAgentEspec(id, val) {
  const agent = extractedData.agents.find(a => a.id === id);
  if (agent) {
    agent.espec = val ? [val] : [];
    invalidateQuadrantReview('agents');
    saveData();
  }
}

function toggleAgentExclusion(id, checked) {
  const agent = extractedData.agents.find(a => a.id === id);
  if (agent) {
    agent.excluir = checked ? true : false;
    invalidateQuadrantReview('agents');
    saveData();
  }
}


function insertAgentAfter(id) {
  const currentAgent = extractedData.agents.find(a => a.id === id);
  const newId = Math.max(...extractedData.agents.map(a => a.id), 0) + 1;
  newlyCreatedAgentId = newId; // Guardamos el ID de la fila recién insertada
  
  const newAgent = {
    id: newId,
    name: 'NUEVO AGENTE',
    hours: currentAgent ? currentAgent.hours : '08:00-16:00',
    role: 'CSA',
    type: currentAgent ? currentAgent.type : 'pasaje',
    shift: currentAgent ? currentAgent.shift : 'mañana',
    espec: [],
    excluir: false
  };

  const idx = extractedData.agents.findIndex(a => a.id === id);
  if (idx !== -1) {
    extractedData.agents.splice(idx + 1, 0, newAgent);
    editingAgentId = newId; // Abre la edición en línea al instante para facilitar la escritura!
    invalidateQuadrantReview('agents');
    renderDetectedAgents();
  }
}


function insertFlightAfter(id) {
  const currentFlight = extractedData.flights.find(f => f.id === id);
  const newId = Math.max(...extractedData.flights.map(f => f.id), 0) + 1;
  newlyCreatedFlightId = newId; // Guardamos el ID de la fila recién insertada
  
  const newFlight = {
    id: newId,
    destination: currentFlight ? currentFlight.destination : null,
    airline: currentFlight ? currentFlight.airline : null,
    number: currentFlight && currentFlight.number ? currentFlight.number + 'A' : null,
    time: currentFlight ? currentFlight.time : null,
    agents: '',
    pax: currentFlight ? currentFlight.pax : null,
    validation_errors: []
  };

  const idx = extractedData.flights.findIndex(f => f.id === id);
  if (idx !== -1) {
    extractedData.flights.splice(idx + 1, 0, newFlight);
    editingFlightId = newId; // Abre la edición en línea al instante para facilitar la escritura!
    invalidateQuadrantReview('flights');
    renderDetectedFlights();
  }
}


function renderUploadedFilesList() {
  const filesListContainer = document.getElementById('uploadedFilesListPage');
  if (!filesListContainer) return;

  const getFilePresentation = (filename) => {
    const lowerName = String(filename || '').toLowerCase();
    if (/\.(png|jpe?g|webp|gif|bmp)$/.test(lowerName)) {
      return { kind: 'image', label: 'IMAGEN', description: 'Haz clic para ampliar', color: '#378add' };
    }
    if (/\.xlsx$/.test(lowerName)) {
      return { kind: 'xlsx', label: 'XLSX', description: 'Hoja de cálculo Excel', color: '#22c55e' };
    }
    if (/\.xls$/.test(lowerName)) {
      return { kind: 'xlsx', label: 'XLS', description: 'Hoja de cálculo Excel', color: '#22c55e' };
    }
    if (/\.csv$/.test(lowerName)) {
      return { kind: 'csv', label: 'CSV', description: 'Datos tabulares', color: '#14b8a6' };
    }
    if (/\.pdf$/.test(lowerName)) {
      return { kind: 'pdf', label: 'PDF', description: 'Documento PDF', color: '#ef4444' };
    }
    const extension = lowerName.includes('.') ? lowerName.split('.').pop().toUpperCase() : 'ARCHIVO';
    return { kind: 'file', label: extension, description: 'Archivo cargado', color: '#94a3b8' };
  };

  let listHtml = '';
  for (let i = 0; i < uploadedFilesCopy.length; i++) {
    const file = uploadedFilesCopy[i];
    const presentation = getFilePresentation(file.name);
    let previewHtml = '';

    if (presentation.kind === 'image') {
      previewHtml = `
        <div style="width:100%; height:80px; border-radius:4px; overflow:hidden; background:#000; border:1px solid var(--border); display:flex; align-items:center; justify-content:center; cursor:pointer;" onclick="zoomPreviewImage('${file.blobUrl}')" title="Haga clic para ampliar">
          <img src="${file.blobUrl}" alt="Vista previa del archivo" style="max-width:100%; max-height:100%; object-fit:contain;">
        </div>`;
    } else {
      previewHtml = `
        <div style="width:100%; height:80px; border-radius:4px; background:linear-gradient(135deg, rgba(255,255,255,0.025), rgba(255,255,255,0.06)); border:1px solid ${presentation.color}55; display:flex; align-items:center; justify-content:center; gap:12px; cursor:default;" title="${escapeHtml(presentation.description)}">
          <div style="width:42px; height:50px; border:1px solid ${presentation.color}; border-radius:5px; display:flex; align-items:center; justify-content:center; position:relative; background:${presentation.color}12; color:${presentation.color}; box-shadow:inset 0 0 12px ${presentation.color}0d;">
            <svg width="23" height="28" viewBox="0 0 24 28" fill="none" aria-hidden="true">
              <path d="M4 1.5h10l6 6V26.5H4z" stroke="currentColor" stroke-width="1.7"/>
              <path d="M14 1.5v6h6" stroke="currentColor" stroke-width="1.7"/>
            </svg>
          </div>
          <div style="display:flex; flex-direction:column; gap:3px; min-width:72px;">
            <strong style="font-size:14px; line-height:1; color:${presentation.color}; letter-spacing:0.8px;">${escapeHtml(presentation.label)}</strong>
            <span style="font-size:10px; color:#777; white-space:nowrap;">${escapeHtml(presentation.description)}</span>
          </div>
        </div>`;
    }

    listHtml += `
      <div style="display:flex; flex-direction:column; gap:8px; background:var(--bg-card); padding:0; border-radius:6px; border:1px solid var(--border); max-width:240px; width:100%; box-shadow:0 2px 4px rgba(0,0,0,0.15); flex-shrink:0; text-align:left;">
        <div style="display:flex; align-items:center; gap:6px; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; padding:6px 8px 0 8px;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--success)" stroke-width="3" style="stroke:var(--success); flex-shrink:0;"><polyline points="20 6 9 17 4 12"/></svg>
          <span style="font-weight:700; font-size:12px; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; color:#fff;" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>
        </div>
        ${previewHtml}
      </div>`;
  }
  filesListContainer.innerHTML = listHtml;
}
