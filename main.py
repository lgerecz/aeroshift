import re
import traceback
import os
import json
import base64
import sys
import io
import contextlib
import time
import threading
import unicodedata
from fastapi import FastAPI, HTTPException, Header, Body, UploadFile, File, Form, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
from ortools.sat.python import cp_model

app = FastAPI(
    title="AeroShift Backend",
    description="Backend de Optimización (OR-Tools) y Visión IA para AeroShift - Versión Azul Handling",
    version="1.0.0"
)

# Enable CORS for frontend communication
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Permits all origins for easy development/testing
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 1. ZONAS (FROM YOUR COLAB CODE)
SCHENGEN = {
    'FRA','MUC','BER','DUS','HAM','STR','CGN','NUE','HAJ','BRE','FMO','NRN',
    'CDG','ORY','LYS','NCE','MRS','TLS','BOD','NTE','LIL','BVA',
    'FCO','MXP','LIN','VCE','NAP','BGY','PSA','CIA','TRN','BLQ','PMO','CAG','BRI','TSF',
    'AMS','EIN','RTM','BRU','CRL','LIS','OPO','FAO',
    'ATH','SKG','HER','RHO','CFU','JMK','ZTH','KGS','CHQ',
    'ARN','GOT','MMX','VST','OSL','BGO','SVG','TRD',
    'CPH','BLL','AAL','AAR','HEL','TMP','TKU','OUL',
    'VIE','GRZ','INN','SZG','LNZ','PRG','BRQ','OSR',
    'WAW','KRK','GDN','WRO','KTW','POZ','LCJ','RZE','WMI',
    'BUD','OTP','CLJ','TSR','IAS','BTS','LJU',
    'ZAG','SPU','DBV','PUL','ZAD','RJK','SOF','VAR','BOJ',
    'LUX','ZRH','GVA','BSL','KEF','MLA','TLL','RIX','VNO',
    'MAD','BCN','PMI','VLC','SVQ','AGP','BIO','SDR','ZAZ',
    'TFN','TFS','LPA','ACE','FUE','VDE','SPC','GMZ','MLN','IBZ','MAH',
}

NON_SCHENGEN = {
    'LHR','LGW','LCY','STN','LTN','MAN','BHX','EDI','GLA',
    'BRS','NCL','LPL','EMA','SOU','ABZ','BFS','PIK','LBA','CWL','BHD','MME','BOH',
    'DUB','ORK','SNN','NOC','KIR',
    'CMN','RAK','AGA','TNG','FEZ','RBA','OZZ','NDR','SFI',
    'IST','SAW','AYT','ADB','ESB','GZT','DLM','BJV',
    'TUN','MIR','SFA','DJE','CAI','HRG','SSH','LXR',
    'ALG','ORN','CZL','AAE','TLM','BJA','GJL',
    'DKR','SID','RAI','BVC','VXE',
    'TLV','DXB','AUH','SHJ','DOH','KWI','RUH','JED',
    'JFK','LAX','MIA','ORD','ATL','DFW','SFO','BOS',
    'MEX','CUN','SDQ','PUJ','HAV','BOG','MDE','CCS','LIM','GRU','GIG','EZE','SCL',
    'BEG','TIA','PRN','TGD','TIV','SJJ','TBS','EVN','KIV',
}

def get_zona(iata: str) -> str:
    c = iata.upper().strip()
    if c in SCHENGEN:
        return 'S'
    return 'NS'

def gap_minimo(za: str, zb: str) -> int:
    return R.gap_misma_zona_objetivo if za == zb else R.gap_distinta_zona_objetivo

def gap_tolerancia(za: str, zb: str) -> int:
    return R.gap_misma_zona_min if za == zb else R.gap_distinta_zona_min

PUERTAS_REMOTAS = {'B20','B22','C32','C36','C39','C40'}
ROLES_NO_EMBARCAN = {'DSM','PSM','OPS','TKT','TKD','LL','SOMBRA','SHADOW','SHADOWING','FAMI','SICK','CURSO','NUEVO','NEW','AUTOCHECKIN'}
ROLES_OPERATIVOS = {'TKT','LL','OPS'}

ROLE_CANONICAL_ALIASES = {
    'DUTY': 'DSM',
    'SUPER': 'PSM',
    'SUPERVISION': 'PSM',
    'OPERACIONES': 'OPS',
    'TICKET DESK': 'TKT',
    'TICKET': 'TKT',
    'VENTAS': 'TKT',
    'LOST AND FOUND': 'LL',
    'LLEGADAS': 'LL',
    'LF': 'LL',
    'FAMILIARIZACION': 'FAMI',
    'FAM': 'FAMI',
    'RECICLAJE': 'CURSO',
    'FORMACION': 'CURSO',
    'BAJA': 'SICK',
    'ENFERMEDAD': 'SICK',
    'ENFERMO': 'SICK',
    'ENFERMA': 'SICK',
    'NEW': 'NUEVO',
}


def normalize_role_key(value: str) -> str:
    normalized = unicodedata.normalize('NFD', str(value or '').upper())
    return ''.join(
        char for char in normalized if unicodedata.category(char) != 'Mn'
    )


def canonicalize_role_expression(role: str) -> str:
    """Convierte sinónimos a códigos internos sin utilizar deducciones desconocidas."""
    result = normalize_role_key(role).strip().replace('TKD', 'TKT')
    for alias in sorted(ROLE_CANONICAL_ALIASES, key=len, reverse=True):
        canonical = ROLE_CANONICAL_ALIASES[alias]
        pattern = rf'(?<![A-Z]){re.escape(alias)}(?![A-Z])'
        result = re.sub(pattern, canonical, result)
    return re.sub(r'\s+', ' ', result).strip()


def get_base_role(role: str) -> str:
    """Devuelve el rol estructural aunque exista un estado: TKT (SICK) -> TKT."""
    normalized = canonicalize_role_expression(role)
    match = re.match(r"^([A-Z]+)", normalized)
    return match.group(1) if match else ""


def get_full_shift_status(role: str) -> Optional[str]:
    """Detecta estados sin intervalo que anulan toda la jornada."""
    normalized = canonicalize_role_expression(role)
    if re.search(r"\d{1,2}:\d{2}", normalized):
        return None
    match = re.search(r"\((SICK|NUEVO|NEW)\)", normalized)
    if match:
        return "NUEVO" if match.group(1) == "NEW" else match.group(1)
    return None


def is_non_boarding_role(role: str) -> bool:
    """Reconoce roles base, estados completos y motivos compuestos."""
    normalized = canonicalize_role_expression(role)
    if normalized in ROLES_NO_EMBARCAN:
        return True
    if get_base_role(normalized) in ROLES_NO_EMBARCAN:
        return True
    return get_full_shift_status(normalized) in {"SICK", "NUEVO"}

ROLES_FUERA_DESCANSOS = {"SICK", "SOMBRA", "SHADOW", "SHADOWING", "FAMI", "CURSO", "NUEVO", "NEW", "AUTOCHECKIN"}


def no_cuenta_descanso(role: str) -> bool:
    """True solo para quien NO está presente en el día (sick, sombra, curso, etc.).
    Los operativos de oficina (TKT/LL/OPS/TKD) y los excluidos SÍ cuentan."""
    normalized = canonicalize_role_expression(role)
    if get_full_shift_status(normalized) == "SICK":
        return True
    if get_base_role(normalized) in ROLES_FUERA_DESCANSOS:
        return True
    toks = {t.strip().upper() for t in str(normalized).replace("(", " ").replace(")", " ").replace("-", " ").replace(",", " ").split()}
    return bool(toks & ROLES_FUERA_DESCANSOS)


# Helper time functions
def hms(t: str) -> int:
    try:
        h, m = map(int, t.split(':'))
        return h * 60 + m
    except Exception:
        return 0


def normalize_and_measure_schedule(schedule: str) -> tuple[str, Optional[int]]:
    """
    Normaliza uno o dos tramos y calcula los minutos realmente trabajados.
    Si la salida es anterior a la entrada, se interpreta como el día siguiente.
    Devuelve (horario_normalizado, minutos) o ("ILEGIBLE", None).
    """
    text = str(schedule or "").strip().upper()
    if text == "ILEGIBLE":
        return "ILEGIBLE", None

    text = text.replace("–", "-").replace("—", "-").replace("//", "/")
    raw_segments = [segment.strip() for segment in text.split("/") if segment.strip()]
    if not 1 <= len(raw_segments) <= 2:
        raise ValueError(f"Número de tramos inválido: {schedule}")

    normalized_segments = []
    total_minutes = 0
    pattern = re.compile(r"^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$")

    for segment in raw_segments:
        match = pattern.fullmatch(segment)
        if not match:
            raise ValueError(f"Formato de horario inválido: {schedule}")
        start_h, start_m, end_h, end_m = map(int, match.groups())
        if start_h > 23 or end_h > 23 or start_m > 59 or end_m > 59:
            raise ValueError(f"Hora fuera de rango: {schedule}")

        start = start_h * 60 + start_m
        end = end_h * 60 + end_m
        if end < start:
            end += 1440
        duration = end - start
        if duration <= 0:
            raise ValueError(f"Tramo de duración nula: {schedule}")

        total_minutes += duration
        normalized_segments.append(
            f"{start_h:02d}:{start_m:02d}-{end_h:02d}:{end_m:02d}"
        )

    return " / ".join(normalized_segments), total_minutes


def _normalize_clock_token(token: str) -> str:
    """Normaliza 17, 7:30 o 17:00 al formato HH:MM."""
    value = str(token or "").strip()
    match = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?", value)
    if not match:
        raise ValueError(f"Hora de restricción inválida: {token}")
    hour = int(match.group(1))
    minute = int(match.group(2) or "0")
    if hour > 23 or minute > 59:
        raise ValueError(f"Hora de restricción fuera de rango: {token}")
    return f"{hour:02d}:{minute:02d}"


def normalize_mixed_role(role: str) -> tuple[str, Optional[tuple[str, str, str]]]:
    """
    Normaliza restricciones mixtas al formato que consumen OR-Tools y el
    optimizador local: CSA (HH:MM-HH:MM ROL).

    Admite, entre otras, estas variantes generadas a partir del documento:
    - CSA (12:30-17:00 OPS)
    - CSA (OPS 12:30-17)
    - OPS (12:30-17)
    - OPS 12:30-17
    """
    text = canonicalize_role_expression(role)
    time_token = r"\d{1,2}(?::\d{2})?"
    role_token = r"[A-ZÁÉÍÓÚÜÑ]+(?:\s+[A-ZÁÉÍÓÚÜÑ]+)*"

    patterns = [
        # Hora-hora seguida del rol restringido.
        rf"^(?:CSA\s*)?\(\s*({time_token})\s*-\s*({time_token})\s+({role_token})\s*\)$",
        # Rol restringido seguido de hora-hora, dentro de paréntesis.
        rf"^(?:CSA\s*)?\(\s*({role_token})\s+({time_token})\s*-\s*({time_token})\s*\)$",
        # Rol seguido del intervalo, con paréntesis solo alrededor de las horas.
        rf"^({role_token})\s*\(\s*({time_token})\s*-\s*({time_token})\s*\)$",
        # Rol e intervalo sin paréntesis.
        rf"^({role_token})\s+({time_token})\s*-\s*({time_token})$",
    ]

    for pattern_index, pattern in enumerate(patterns):
        match = re.fullmatch(pattern, text)
        if not match:
            continue
        groups = match.groups()
        if pattern_index == 0:
            start_raw, end_raw, restricted_role = groups
        else:
            restricted_role, start_raw, end_raw = groups
        start = _normalize_clock_token(start_raw)
        end = _normalize_clock_token(end_raw)
        restricted_role = restricted_role.upper().replace("TKD", "TKT")
        canonical = f"CSA ({start}-{end} {restricted_role})"
        return canonical, (start, end, restricted_role)

    return text, None


def mixed_interval_is_within_schedule(
    schedule: str, start: str, end: str
) -> bool:
    """Comprueba que la restricción mixta cae dentro de algún tramo trabajado."""
    if schedule == "ILEGIBLE":
        return True

    def to_minutes(clock: str) -> int:
        hour, minute = map(int, clock.split(":"))
        return hour * 60 + minute

    work_segments = []
    previous_end = None
    for raw_segment in schedule.split(" / "):
        segment_start, segment_end = raw_segment.split("-")
        start_minutes = to_minutes(segment_start)
        end_minutes = to_minutes(segment_end)
        if end_minutes < start_minutes:
            end_minutes += 1440
        if previous_end is not None and start_minutes < previous_end:
            start_minutes += 1440
            if end_minutes < start_minutes:
                end_minutes += 1440
        work_segments.append((start_minutes, end_minutes))
        previous_end = end_minutes

    restriction_start = to_minutes(start)
    restriction_end = to_minutes(end)
    if restriction_end < restriction_start:
        restriction_end += 1440

    # Se prueban tanto el día base como el día siguiente para turnos nocturnos.
    for offset in (0, 1440):
        candidate_start = restriction_start + offset
        candidate_end = restriction_end + offset
        if any(
            candidate_start >= work_start and candidate_end <= work_end
            for work_start, work_end in work_segments
        ):
            return True
    return False


def t2m_fin(ini_s: str, fin_s: str) -> int:
    i = hms(ini_s)
    f = hms(fin_s)
    if f == 0 or f < i:
        f += 1440
    return f

def parse_mixed_role_exclusion(role_str: str) -> Optional[tuple]:
    """
    Parses a mixed role string like 'CSA (11:15-15:00 TKT)' and returns
    the interval in minutes (inicio, fin) and the restricted role, or None.
    """
    if not role_str:
        return None
    # Admite motivos simples o compuestos: TKT, OPS, CURSO TKT, SOMBRA TKT...
    match = re.search(
        r"\((\d{2}:\d{2})-(\d{2}:\d{2})\s+([A-ZÁÉÍÓÚÜÑ]+(?:\s+[A-ZÁÉÍÓÚÜÑ]+)*)\)",
        role_str.upper(),
    )
    if match:
        ini_str, fin_str, r_role = match.groups()
        return hms(ini_str), t2m_fin(ini_str, fin_str), r_role.upper().strip()
    return None

def m2t(m: int) -> str:
    m = m % 1440
    return f"{m//60:02d}:{m%60:02d}"

def dur_str(m: int) -> str:
    return f"{m//60}h {m%60:02d}min"

def hor_turno_completo(ag: dict) -> str:
    txt = f"{ag['inicio']}–{ag['fin']}"
    if ag.get('bloque2'):
        txt += f" / {ag['bloque2']['inicio']}–{ag['bloque2']['fin']}"
    txt += f" / {dur_str(ag['_jornada'])}"
    return txt

def ndisp(ag: dict) -> str:
    if get_base_role(ag['rol']) in ROLES_OPERATIVOS:
        return f"{ag['nombre']} [{ag['rol']}]"
    if ag['espec']:
        return f"{ag['nombre']} [{'/'.join(ag['espec'])}]"
    return ag['nombre']

def icono_break(mins: int) -> str:
    if mins >= R.descanso_duracion:
        return "✅"
    if mins >= R.ventana_reporte_min:
        return "⏳"
    return ""

def vkey(v: dict) -> str:
    return f"{v['codigo']}_{v['num']}"

# Pydantic Schemas for API
class AgentInput(BaseModel):
    id: int
    name: str
    inicio: str
    fin: str
    rol: str
    espec: List[str] = []
    excluir: bool = False
    excluir_embarque: bool = False
    bloque2: Optional[Dict[str, str]] = None

class FlightInput(BaseModel):
    id: int
    destination: str
    number: str
    time: str              # departure time (STD)
    gate: Optional[str] = ""
    pax: Optional[int] = None
    charter: Optional[bool] = False
    manual: Optional[bool] = False

class ReglasConfig(BaseModel):
    """Parámetros del motor — todos opcionales; defaults = comportamiento histórico (Colab)."""
    # Optimización
    modo_tolerante: bool = False
    tiempo_limite_segundos: float = 60.0
    num_workers: int = 8
    semilla: int = 7
    # Puerta de embarque
    emb_inicio_antes_std: int = 40
    emb_fin_antes_std: int = 15
    # Ventana de turno (C2)
    preparacion_entrada: int = 30
    tol_entrada: int = 10
    margen_salida: int = 15
    tol_salida: int = 5
    respetar_pausa_partido: bool = True
    # Gaps entre embarques (C4) — según zona Schengen/No-Schengen
    gap_misma_zona_min: int = 55
    gap_misma_zona_objetivo: int = 60
    gap_distinta_zona_min: int = 70
    gap_distinta_zona_objetivo: int = 75
    # Dotación por vuelo (C1)
    agentes_por_vuelo: int = 2
    agentes_siempre: bool = False  # dotación exacta siempre, sin excepción por pax bajo
    pax_umbral_agente_unico: int = 100
    agentes_min_pax_bajo: int = 1
    # Descanso CSA (C5)
    descanso_duracion: int = 70
    descanso_tolerancia: int = 0  # min que el descanso puede adelantarse a la mitad del turno
    descanso_jornada_min: int = 361  # obligatorio jornada > a (6 h exactas = solo recomendable)
    descanso_recomendable_jornada: int = 360
    # Proporcionalidad (C6)
    proporcionalidad_umbral: int = 60
    # Cobertura de departamentos (C7)
    cobertura_duracion: int = 15  # tiempo de traslado desde el STD
    cobertura_tolerancia: int = 5  # traslado que se puede perder (comprime el bloque)
    cobertura_jornada_min: int = 0  # cobertura para todo operativo si 0
    # v12.5: criterios ELEGIBLES en el pop-up de parámetros (preferencias
    # suaves: las reglas duras y la estrategia PROPORCIONAL/EQUILIBRADA
    # siguen mandando; sirven para desempatar entre soluciones igual de buenas)
    criterio_orden: str = 'libre'    # 'libre' | 'fifo' (primero en entrar, primero en embarcar) | 'justo' (los primeros vuelos para quien entra más tarde)
    criterio_parejas: str = 'libre'  # 'libre' (mezcla según el día) | 'fijas' (parejas estables por hora de entrada)
    agentes_autocheckin: int = 0  # v12.8: cuota ORIENTATIVA de agentes en auto check-in (OP→CP); 0 = sin cobertura
    # Informes
    ventana_reporte_min: int = 55


R = ReglasConfig()
_R_LOCK = threading.Lock()


class AsignacionForzada(BaseModel):
    vuelo_id: int
    agente_id: int


class OptimizeRequest(BaseModel):
    agents: List[AgentInput]
    flights: List[FlightInput]
    modo: Optional[str] = 'PROPORCIONAL' # 'EQUILIBRADO' | 'PROPORCIONAL'
    reglas: Optional[ReglasConfig] = None  # parámetros aceptados en la UI (opcional)
    asignaciones_forzadas: List[AsignacionForzada] = []  # pares vuelo→agente pedidos a mano

@app.post("/optimize")
def optimize_schedule(req: OptimizeRequest):
    global R
    with _R_LOCK:
        R = req.reglas or ReglasConfig()
    """
    Usa Google OR-Tools (CP-SAT Solver) para resolver la asignación óptima de agentes a vuelos
    siguiendo estrictamente el modelo matemático y generando los 5 reportes de tu script de Google Colab.
    """
    agents_input = req.agents
    flights_input = req.flights
    MODO = req.modo or 'PROPORCIONAL'
    
    if not agents_input:
        raise HTTPException(status_code=400, detail="No hay agentes disponibles para optimizar.")
    if not flights_input:
        raise HTTPException(status_code=400, detail="No hay vuelos para asignar.")
    incomplete_flights = [
        flight.id for flight in flights_input
        if not str(flight.destination or "").strip()
        or not str(flight.number or "").strip()
        or not str(flight.time or "").strip()
        or flight.pax is None
    ]
    if incomplete_flights:
        raise HTTPException(
            status_code=400,
            detail=(
                "Hay vuelos con datos pendientes de revisión: "
                + ", ".join(map(str, incomplete_flights))
            ),
        )

    # 1. PREPROCESAMIENTO (FROM COLAB SECTION 6)
    AGENTES = []
    for ag in agents_input:
        ag_dict = {
            'id': ag.id,
            'nombre': ag.name,
            'inicio': ag.inicio,
            'fin': ag.fin,
            'rol': ag.rol,
            'espec': ag.espec,
            'excluir': ag.excluir,
            'excluir_embarque': ag.excluir_embarque,
            'bloque2': ag.bloque2
        }
        # v8.3: bloque2 vacío ({"inicio":"","fin":""} del editor) = sin partido
        bloque2 = ag.bloque2 or {}
        if not (bloque2.get('inicio') and bloque2.get('fin')):
            bloque2 = None
        ag_dict['bloque2'] = bloque2
        # Time processing
        ag_dict['_t_ini'] = hms(ag.inicio)
        if bloque2:
            ag_dict['_pausa_ini'] = t2m_fin(ag.inicio, ag.fin)
            b2i = hms(ag.bloque2['inicio'])
            b2f = hms(ag.bloque2['fin'])
            if b2i < ag_dict['_pausa_ini'] % 1440:
                b2i += 1440
            if b2f < b2i:
                b2f += 1440
            ag_dict['_pausa_fin'] = b2i
            ag_dict['_t_fin'] = b2f
            ag_dict['_jornada'] = (ag_dict['_pausa_ini'] - ag_dict['_t_ini']) + (ag_dict['_t_fin'] - ag_dict['_pausa_fin'])
        else:
            ag_dict['_pausa_ini'] = ag_dict['_pausa_fin'] = None
            ag_dict['_t_fin'] = t2m_fin(ag.inicio, ag.fin)
            ag_dict['_jornada'] = ag_dict['_t_fin'] - ag_dict['_t_ini']
        
        ag_dict['_midpoint'] = ag_dict['_t_ini'] + ag_dict['_jornada'] // 2
        
        # Check for mixed role exclusions or split shifts
        ag_dict['_excl_intervals'] = []
        if ag_dict.get('bloque2'):
            ag_dict['_excl_intervals'].append((ag_dict['_pausa_ini'], ag_dict['_pausa_fin']))
        
        # v8.3: los bloques mixtos (TKT/OPS/LL) van aparte: el vuelo ocupa al
        # agente hasta el STD y necesita traslado antes/después del bloque.
        ag_dict['_mixto_intervals'] = []
        mixed_info = parse_mixed_role_exclusion(ag_dict['rol'])
        if mixed_info:
            ex_ini, ex_fin, restricted_role = mixed_info
            if is_non_boarding_role(restricted_role):
                ag_dict['_mixto_intervals'].append((ex_ini, ex_fin))
                
        AGENTES.append(ag_dict)

    # Filter pools
    activos = [a for a in AGENTES if not a['excluir'] and not a.get('excluir_embarque') and not is_non_boarding_role(a['rol'])]
    # v8.16: los EXCLUIDOS sí pueden cubrir (regla del usuario: excluido =
    # sin embarques, pero mantiene su descanso y su cobertura de área)
    cobertura_pool = [a for a in AGENTES if a['espec']]
    activos_idx = {ag['id']: ai for ai, ag in enumerate(activos)}
    solo_cobertura = [a for a in AGENTES if a.get('excluir_embarque') and not a['excluir'] and not is_non_boarding_role(a['rol'])]
    todos_csa = (activos + solo_cobertura
                 + [a for a in AGENTES if a['excluir'] and not no_cuenta_descanso(a['rol'])
                    and get_base_role(a['rol']) not in ROLES_OPERATIVOS])

    # Process flights
    VUELOS = []
    for idx, v in enumerate(flights_input):
        std = hms(v.time)
        v_dict = {
            'num': idx + 1,
            'id': v.id,
            'codigo': v.number,
            'destino': v.destination,
            'std': v.time,
            'puerta': v.gate,
            'pax': v.pax,
            'charter': v.charter,
            'manual': v.manual,
            'emb_inicio': std - R.emb_inicio_antes_std,
            'emb_fin': std - R.emb_fin_antes_std,
            'std_min': std,
            'zona': get_zona(v.destination),
            'agentes_req': R.agentes_por_vuelo,  # puertas remotas desactivadas (decisión 28/08)
            'pax_unico_ok': (v.pax <= R.pax_umbral_agente_unico) and (not R.agentes_siempre)
        }
        VUELOS.append(v_dict)

    VUELOS_ORD = sorted(VUELOS, key=lambda v: v['std_min'])
    SPLIT = 660

    vi_por_id = {v['id']: vi for vi, v in enumerate(VUELOS)}
    forzadas = []
    for f_req in req.asignaciones_forzadas:
        _v = next((v for v in VUELOS if v['id'] == f_req.vuelo_id), None)
        if _v is None:
            return {"success": False, "status": "FORZADA_INVALIDA",
                    "message": f"Asignación manual: el vuelo {f_req.vuelo_id} no existe en la parrilla de vuelos."}
        _ag = next((a for a in AGENTES if a['id'] == f_req.agente_id), None)
        if _ag is None:
            return {"success": False, "status": "FORZADA_INVALIDA",
                    "message": f"Asignación manual: no encuentro al agente {f_req.agente_id} en Turnos del Personal."}
        if f_req.agente_id not in activos_idx:
            return {"success": False, "status": "FORZADA_INVALIDA",
                    "message": (f"Asignación manual: {_ag['nombre']} no está disponible para embarque "
                                "(excluido, sin embarque o rol que no embarca).")}
        forzadas.append((_ag, _v))

    # 2. MODELO CP-SAT (FROM COLAB SECTION 7)
    A, V = len(activos), len(VUELOS)
    if A == 0 or V == 0:
        raise HTTPException(status_code=400, detail="No hay suficientes agentes activos o vuelos para realizar el cálculo.")

    slacks = []
    tolerar = False
    _reglas_pedidas = R
    _extra_usado = 0
    # v12.5: criterios elegibles (pop-up de parámetros). Preferencias suaves
    # que desempatan entre soluciones igual de buenas para la estrategia.
    _criterio_orden = R.criterio_orden if R.criterio_orden in ('fifo', 'justo') else 'libre'
    _criterio_par = R.criterio_parejas if R.criterio_parejas == 'fijas' else 'libre'
    _orden_entrada = sorted(range(A), key=lambda i: (activos[i]['_t_ini'], activos[i]['nombre']))
    _rank_entrada = {ai: _r for _r, ai in enumerate(_orden_entrada)}
    _coste_orden = {
        'fifo': lambda ai: _rank_entrada[ai],
        'justo': lambda ai: (A - 1 - _rank_entrada[ai]),
    }.get(_criterio_orden)
    _pen_orden = 1        # por escalón de orden: desempate puro, nunca altera la carga
    _PAIR_KEEP20 = 500    # v20: pareja FORMADA que se separa en un vuelo (solo cede ante los tiempos)
    _PAIR_R20 = 100       # v20: incentivo por formar cada pareja compatible
    # v12.5: con criterios activos, el equilibrio se pondera x100 para que la
    # estrategia SIGA mandando sobre las preferencias (con 'libre' todo queda igual)
    _escala_diff = 100 if (_coste_orden or _criterio_par == 'fijas') else 1
    # v12.8: ventana del auto check-in = primera OP (STD−180) → último CP (STD−60)
    _ac_X = max(0, int(R.agentes_autocheckin))
    _ac_pen = 250        # v20: por debajo de las parejas (500) y de la zona (300); por encima solo del mostrador:
    _ac_y_pen = 1        # v17: los tiempos y las tolerancias mandan; la cuota es orientativa y
                         # se cubre con el mínimo de personal (primero quien no puede volar)
    _ac_op = min(v['std_min'] - 180 for v in VUELOS)
    _ac_cl = max(v['std_min'] - 60 for v in VUELOS)
    _ids_forzados = {a['id'] for a, _vf in forzadas}
    # v12.1: el último intento es SIEMPRE best-effort (slacks): si lo
    # estricto no sale, se genera la parrilla igualmente marcando los
    # vuelos bajo mínimo (el vuelo manda, PSM honesto) en vez de dejar
    # al usuario sin nada con un «cuadrante no viable».
    # v19: TRAMOS DESCUBIERTOS DEL AUTO CHECK-IN — la ventana ocupada de cada
    # vuelo es [EMB−preparacion_entrada, STD+cobertura_duracion] (los tiempos
    # de los parámetros de validación; la escalera NO los relaja). Todo tramo
    # descubierto cae SIEMPRE dentro de la ventana ocupada de algún vuelo,
    # así que basta con exigir ≥1 agente disponible para el mostrador durante
    # la ventana de CADA vuelo. Disponible para el mostrador = con turno que
    # cubra la ventana y sin ningún vuelo cuya ventana se solape con ella.
    # Los excluidos del cuadrante y los de solo cobertura están SIEMPRE en el
    # mostrador y cubren las ventanas que pisan su turno.
    _prep19 = _reglas_pedidas.preparacion_entrada
    _cob19 = _reglas_pedidas.cobertura_duracion
    _busy19 = [(v['emb_inicio'] - _prep19, v['std_min'] + _cob19) for v in VUELOS]
    _siempre_libres19 = [a for a in AGENTES
                         if (a['excluir'] and not no_cuenta_descanso(a['rol'])) or a.get('excluir_embarque')]
    _desk_target = []
    _desk_cands = []
    _desk_overlap = []
    for vi in range(V):
        _bs, _be = _busy19[vi]
        _pre_n = sum(1 for a in _siempre_libres19 if a['_t_ini'] <= _be and a['_t_fin'] >= _bs)
        _desk_target.append(max(0, 1 - _pre_n))
        _desk_overlap.append(
            [vj for vj in range(V) if vj != vi and _busy19[vj][0] < _be and _busy19[vj][1] > _bs]
        )
        _cands = [ai for ai, ag in enumerate(activos) if ag['_t_ini'] <= _bs and ag['_t_fin'] >= _be]
        _desk_cands.append(_cands)

    _extras = [0, 5, 10, 15, -1]
    for _extra in _extras:
        tolerar = (_extra == -1)
        with _R_LOCK:
            if _extra > 0:
                R = _reglas_pedidas.model_copy(update={
                    'tol_entrada': _reglas_pedidas.tol_entrada + _extra,
                    'tol_salida': _reglas_pedidas.tol_salida + _extra,
                    'gap_misma_zona_min': max(0, _reglas_pedidas.gap_misma_zona_min - _extra),
                    'gap_distinta_zona_min': max(0, _reglas_pedidas.gap_distinta_zona_min - _extra),
                    'descanso_tolerancia': _reglas_pedidas.descanso_tolerancia + _extra,
                    'cobertura_tolerancia': min(_reglas_pedidas.cobertura_tolerancia + _extra,
                                                max(0, _reglas_pedidas.cobertura_duracion - 5)),
                })
            else:
                R = _reglas_pedidas
        model = cp_model.CpModel()
        solver = cp_model.CpSolver()
        x = [[model.NewBoolVar(f'x_{a}_{v}') for v in range(V)] for a in range(A)]
        # v12.5: términos de orden y de parejas de ESTE intento
        _term_orden = 0
        if _coste_orden:
            _term_orden = _pen_orden * sum(_coste_orden(ai) * x[ai][vi]
                                           for ai in range(A) for vi in range(V))
        # v20: _term_par se construye tras el bucle de disponibilidad (ahí se
        # sabe qué vuelos puede hacer cada agente, base de la compatibilidad).
        _term_par = 0
        # v17/v20: ESTABILIDAD DE ZONA (orientativa, pen 300): un agente
        # embarca de preferencia en una sola zona durante el día y solo
        # cambia de zona si es inevitable. Por debajo de las reglas de
        # tiempo (1e6/100k/1000) y de las parejas fijas (500).
        _zona_pen = 300
        _zonas_lista = sorted({v['zona'] for v in VUELOS})
        _zona_idx = [_zonas_lista.index(v['zona']) for v in VUELOS]
        _z_terms = []
        for ai in range(A):
            _has = model.NewBoolVar(f'hz_{ai}')
            _zs = [model.NewBoolVar(f'zz_{ai}_{_g}') for _g in _zonas_lista]
            for _b in _zs:
                model.Add(_b <= _has)
            model.Add(sum(x[ai][vi] for vi in range(V)) >= 1).OnlyEnforceIf(_has)
            for vi in range(V):
                model.Add(x[ai][vi] <= _zs[_zona_idx[vi]])
            _z_terms.append(sum(_zs) - _has)
        _term_zona = _zona_pen * sum(_z_terms)
        TOL_ENT, TOL_SAL = R.tol_entrada, R.tol_salida
        for _ag_f, _v_f in forzadas:
            model.Add(x[activos_idx[_ag_f['id']]][vi_por_id[_v_f['id']]] == 1)

        # Constraint: Flight agents requirement
        for vi, v in enumerate(VUELOS):
            total = sum(x[ai][vi] for ai in range(A))
            if v['pax_unico_ok']:
                if tolerar:
                    _sl = model.NewIntVar(0, R.agentes_min_pax_bajo, f'sl_{vi}')
                    model.Add(total + _sl >= R.agentes_min_pax_bajo)
                    slacks.append(_sl)
                else:
                    model.Add(total >= R.agentes_min_pax_bajo)
                model.Add(total <= v['agentes_req'])
            else:
                if tolerar:
                    _sl = model.NewIntVar(0, v['agentes_req'], f'sl_{vi}')
                    model.Add(total + _sl == v['agentes_req'])
                    slacks.append(_sl)
                else:
                    model.Add(total == v['agentes_req'])

        # v20: vuelos POSIBLES de cada agente (tras el veto de ventanas y
        # solapamientos) — base de la compatibilidad de parejas.
        _posibles20 = [set() for _ in range(A)]

        # Constraint: Availability bounds & double blocks
        for ai, ag in enumerate(activos):
            disp_desde = ag['_t_ini'] + R.preparacion_entrada - TOL_ENT
            for vi, v in enumerate(VUELOS):
                disp_hasta = ag['_t_fin'] + TOL_SAL - R.margen_salida
                if v['emb_inicio'] < disp_desde or v['std_min'] > disp_hasta:
                    model.Add(x[ai][vi] == 0)
                    continue
            
                # Check overlap with exclusion intervals (like split shift pause or mixed role TKT interval)
                overlap = False
                # v8.3: bloque mixto (TKT/OPS/LL): el vuelo ocupa hasta el STD y
                # necesita el traslado de los parámetros antes y después del bloque
                _traslado = max(0, R.cobertura_duracion - R.cobertura_tolerancia)
                for ex_ini, ex_fin in ag.get('_mixto_intervals', []):
                    if v['std_min'] + _traslado > ex_ini and v['emb_inicio'] < ex_fin + _traslado:
                        overlap = True
                        break
                for ex_ini, ex_fin in ag.get('_excl_intervals', []):
                    if v['emb_inicio'] < ex_fin and v['emb_fin'] > ex_ini:
                        overlap = True
                        break
                    # Special check: flight starts before pause, but departs after pause starts + TOL_SAL
                    # (applies only to the split shift pause to prevent agent getting trapped at gate)
                    if ag.get('bloque2') and ex_ini == ag['_pausa_ini']:
                        if v['emb_inicio'] < ag['_pausa_ini'] and v['std_min'] > ag['_pausa_ini'] + TOL_SAL:
                            overlap = True
                            break
                if overlap:
                    model.Add(x[ai][vi] == 0)
                else:
                    _posibles20[ai].add(vi)

        # v20: FORMACIÓN DE PAREJAS — si el criterio es «fijas», EL MOTOR ELIGE
        # las parejas: solo entre agentes compatibles (que puedan compartir al
        # menos un vuelo según sus ventanas) y cada agente como mucho en una
        # pareja. Una pareja formada va DE LA MANO: separarse en un vuelo cuesta
        # 500 — por debajo solo de los tiempos. El incentivo de 100 por pareja
        # creada hace que se formen las que pueden volar juntas y NO se formen
        # las que obligarían a separaciones. Con «múltiples» no hay parejas
        # (mezcla libre). El orden (FIFO/justo, peso 1) va SIEMPRE después de
        # las parejas; «libre» no añade ningún sesgo de orden.
        if _criterio_par == 'fijas':
            _par_terms = []
            _ms_de = [[] for _ in range(A)]
            for _p in range(A):
                for _q in range(_p + 1, A):
                    _comunes = sorted(_posibles20[_p] & _posibles20[_q])
                    if not _comunes:
                        continue
                    _m = model.NewBoolVar(f'pm_{_p}_{_q}')
                    _ms_de[_p].append(_m)
                    _ms_de[_q].append(_m)
                    _par_terms.append(-_PAIR_R20 * _m)
                    for vi in _comunes:
                        # SOLO aplica a parejas FORMADAS (con m=0 las x quedan libres)
                        _sep = model.NewIntVar(0, 1, f'ps_{_p}_{_q}_{vi}')
                        model.Add(_sep >= x[_p][vi] - x[_q][vi]).OnlyEnforceIf(_m)
                        model.Add(_sep >= x[_q][vi] - x[_p][vi]).OnlyEnforceIf(_m)
                        _par_terms.append(_PAIR_KEEP20 * _sep)
            for _p in range(A):
                if len(_ms_de[_p]) > 1:
                    model.Add(sum(_ms_de[_p]) <= 1)
            if _par_terms:
                _term_par = sum(_par_terms)

        # Constraint: No overlapping flights (simultaneous flights)
        for ai in range(A):
            for vi in range(V):
                for vj in range(vi+1, V):
                    va, vb = VUELOS[vi], VUELOS[vj]
                    if va['emb_inicio'] < vb['emb_fin'] and vb['emb_inicio'] < va['emb_fin']:
                        model.Add(x[ai][vi] + x[ai][vj] <= 1)

        # Constraint: Gap times (same-zone / different-zone separation)
        for ai in range(A):
            for vi in range(V):
                for vj in range(V):
                    if vi == vj:
                        continue
                    va, vb = VUELOS[vi], VUELOS[vj]
                    if vb['emb_inicio'] <= va['emb_inicio']:
                        continue
                    if vb['emb_inicio'] - va['emb_inicio'] < gap_tolerancia(va['zona'], vb['zona']):
                        model.Add(x[ai][vi] + x[ai][vj] <= 1)

        # Optional flight interval variables for breaks/coverage
        flight_iv_dict = {}
        for ai, ag in enumerate(activos):
            if ag['_jornada'] > R.descanso_jornada_min or ag['espec']:
                flight_iv_dict[ai] = [
                    model.NewOptionalIntervalVar(
                        v['emb_inicio'], 
                        v['std_min'] - v['emb_inicio'], 
                        v['std_min'], 
                        x[ai][vi], 
                        f'fi_{ai}_{vi}'
                    ) for vi, v in enumerate(VUELOS)
                ]

        # Constraint: Lunch Breaks
        break_iv_dict = {}
        for ai, ag in enumerate(activos):
            # v8.3: los turnos PARTIDOS no tienen derecho a descanso (regla del
            # usuario): su hueco entre tramos ya está protegido como pausa.
            if ag['_jornada'] > R.descanso_jornada_min and not ag.get('bloque2'):
                mid = ag['_midpoint']
                _dur_min = max(0, R.descanso_duracion - R.descanso_tolerancia)
                _hi_s = max(mid, ag['_t_fin'] - _dur_min)
                brk_s = model.NewIntVar(mid, _hi_s, f'bs_{ai}')
                brk_e = model.NewIntVar(mid + _dur_min, ag['_t_fin'], f'be_{ai}')
                brk_sz = model.NewIntVar(_dur_min, R.descanso_duracion, f'bsz_{ai}')
                brk_iv = model.NewIntervalVar(brk_s, brk_sz, brk_e, f'bi_{ai}')
                break_iv_dict[ai] = brk_iv
                model.AddNoOverlap([brk_iv] + flight_iv_dict[ai])

        # Constraint: Department Coverage (TKT, LL, OPS)
        # v12.4 (regla de negocio): la cobertura existe para CUBRIR EL DESCANSO
        # de los titulares TKT/LL/OPS. El descanso del titular son 40 min
        # internos (v8.11) y ahora se MODELA: el solver lo coloca donde al
        # cobridor le venga bien y el cobridor solo queda bloqueado durante
        # ese hueco (traslado incluido). Mientras el titular está en su
        # puesto, el cobridor embarca con normalidad — se elimina el castigo
        # v8.13 a todos los vuelos de la ventana (ya no se reserva media
        # jornada al cobridor). Los partidos solo cubren dentro de sus
        # bloques y la válvula de escape 100k se mantiene (v8.8).
        _cob_slot = 40
        _cob_tr = max(0, R.cobertura_duracion - R.cobertura_tolerancia)
        _cob_jor = R.cobertura_jornada_min if R.cobertura_jornada_min > 0 else R.descanso_jornada_min
        _pen_cob = 100_000
        cob_slacks = []
        _cob_cover_ivs = {}  # v12.4: huecos de cobertura por cobridor (anti solape)
        cov_fly_iv = {}
        for op_idx, op_ag in enumerate(AGENTES):
            base_operational_role = get_base_role(op_ag['rol'])
            if (
                base_operational_role not in ROLES_OPERATIVOS
                or op_ag['excluir']
                or get_full_shift_status(op_ag['rol']) == 'SICK'
                or op_ag['_jornada'] <= _cob_jor
            ):
                continue
            dept = base_operational_role
            op_mid = op_ag['_midpoint']
            op_fin = op_ag['_t_fin']
            if op_fin - op_mid < _cob_slot:
                continue
            # v12.4: el descanso del titular (40 min internos) lo coloca el
            # solver dentro de su 2ª media jornada; el cobridor cubrirá ESE hueco
            op_brk_s = model.NewIntVar(op_mid, op_fin - _cob_slot, f'opbs_{op_ag["nombre"]}_{op_idx}')
        
            can_cover = []
            for cov_ag in cobertura_pool:
                if dept not in cov_ag['espec']:
                    continue
                if cov_ag['_t_fin'] <= op_mid or cov_ag['_t_ini'] >= op_fin:
                    continue
                cov_from = max(op_mid, cov_ag['_t_ini'])
                cov_to = min(op_fin, cov_ag['_t_fin'])
                if cov_to - cov_from < _cob_slot:
                    continue
            
                is_cov = model.NewBoolVar(f'cov_{cov_ag["nombre"]}_{op_idx}')
                cov_s = model.NewIntVar(cov_from, cov_to - _cob_slot, f'cs_{cov_ag["nombre"]}_{op_idx}')
                cov_e = model.NewIntVar(cov_from + _cob_slot, cov_to, f'ce_{cov_ag["nombre"]}_{op_idx}')
                # v12.4: el hueco de cobertura ES el descanso del titular
                model.Add(cov_s == op_brk_s).OnlyEnforceIf(is_cov)
                cov_iv = model.NewOptionalIntervalVar(cov_s, _cob_slot, cov_e, is_cov, f'civ_{cov_ag["nombre"]}_{op_idx}')
            
                no_ov = [cov_iv]
                ai = activos_idx.get(cov_ag['id'])
                if ai is not None:
                    # v8.8: los vuelos del pool bloquean con el traslado incluido
                    if ai not in cov_fly_iv:
                        cov_fly_iv[ai] = [
                            model.NewOptionalIntervalVar(
                                v['emb_inicio'] - _cob_tr,
                                (v['std_min'] - v['emb_inicio']) + 2 * _cob_tr,
                                v['std_min'] + _cob_tr,
                                x[ai][vi],
                                f'cf_{ai}_{vi}'
                            ) for vi, v in enumerate(VUELOS)
                        ]
                    no_ov += cov_fly_iv[ai]
                    if ai in break_iv_dict:
                        no_ov.append(break_iv_dict[ai])
                    # v12.4: registro global (un cobridor no cubre dos
                    # puestos a la vez; sus vuelos ya chocan con el hueco
                    # vía el NoOverlap de arriba, traslado incluido)
                    _cob_cover_ivs.setdefault(ai, []).append(cov_iv)
                    # v8.10: los partidos solo cubren DENTRO de sus bloques (su
                    # pausa entre tramos no es tiempo de cobertura, igual que
                    # en el informe) ni los mixtos durante su bloque TKT
                    for ex_s, ex_e in cov_ag.get('_excl_intervals', []) + cov_ag.get('_mixto_intervals', []):
                        ex_iv = model.NewOptionalIntervalVar(ex_s, ex_e - ex_s, ex_e, is_cov, f'cex_{cov_ag["nombre"]}_{op_idx}_{len(no_ov)}')
                        no_ov.append(ex_iv)
            
                model.AddNoOverlap(no_ov)
                can_cover.append(is_cov)
        
            if can_cover:
                # v8.8: exigir ≥1 cobrador con válvula de escape (slack caro)
                _csl = model.NewBoolVar(f'covsl_{op_idx}')
                model.Add(sum(can_cover) + _csl >= 1)
                cob_slacks.append(_csl)

        # v12.4: los huecos de cobertura de UN MISMO cobridor no se solapan
        for _ais in _cob_cover_ivs.values():
            if len(_ais) > 1:
                model.AddNoOverlap(_ais)

        # v12.8/v17: COBERTURA DE AUTO CHECK-IN (orientativa). Cuentan los
        # excluidos del cuadrante y el motor añade los necesarios
        # retirándolos de TODOS los embarques (y_ac). SOFT (pen 500 por
        # agente que falta en cada punto, SIEMPRE por debajo de las reglas
        # de tiempo): los embarques tienen prioridad sobre el mostrador y
        # el número puede quedar por debajo sin bloquear nada. Además cada
        # agente puesto en mostrador cuesta 1 (v17): la cuota se cubre con
        # el mínimo de personal y el motor NO aparca agentes útiles que
        # podrían estar embarcando.
        y_ac = {}
        _ac_slacks = []
        if _ac_X > 0:
            for ai, ag in enumerate(activos):
                if ag['id'] in _ids_forzados or ag['_t_fin'] < _ac_op or ag['_t_ini'] > _ac_cl:
                    continue
                y_ac[ai] = model.NewBoolVar(f'ac_{ai}')
                for vi in range(V):
                    model.Add(x[ai][vi] == 0).OnlyEnforceIf(y_ac[ai])
            _pre_ac = [a for a in AGENTES if a['excluir'] and not no_cuenta_descanso(a['rol'])]
            _puntos = sorted({_ac_op, _ac_cl}
                             | {a['_t_fin'] for a in _pre_ac if _ac_op < a['_t_fin'] < _ac_cl}
                             | {activos[ai]['_t_fin'] for ai in y_ac if _ac_op < activos[ai]['_t_fin'] < _ac_cl})
            for _p in _puntos:
                _cnt = (sum(1 for a in _pre_ac if a['_t_ini'] <= _p <= a['_t_fin'])
                        + sum(y_ac[ai] for ai in y_ac
                              if activos[ai]['_t_ini'] <= _p <= activos[ai]['_t_fin']))
                _sl = model.NewIntVar(0, _ac_X, f'acsl_{_p}')
                model.Add(_cnt + _sl >= _ac_X)
                _ac_slacks.append(_sl)
        _ac_pen_total = ((_ac_pen * sum(_ac_slacks) if _ac_slacks else 0)
                          + _ac_y_pen * sum(y_ac.values()))

        # v19/v20: MOSTRADOR NUNCA VACÍO (soft, pen 150 por vuelo descubierto):
        # preferencia suave — si con el personal del día no se puede cubrir una
        # franja (p. ej. 4 personas para los dos primeros embarques), queda
        # descubierto y la pestaña lo avisa con ⚠️. Por debajo de las parejas
        # (500), la zona (300) y la cuota orientativa (250); muy por debajo de
        # las reglas de tiempo (1e6/100k/1000).
        _desk_pen = 150
        _desk_slacks = []
        for vi in range(V):
            if _desk_target[vi] <= 0 or not _desk_cands[vi]:
                continue
            _aways = []
            for ai in _desk_cands[vi]:
                _aw = model.NewBoolVar(f'dsk_{ai}_{vi}')
                for vj in _desk_overlap[vi]:
                    model.Add(_aw >= x[ai][vj])
                _aways.append(_aw)
            _dsl = model.NewIntVar(0, len(_aways), f'dsl_{vi}')
            model.Add(sum(_aways) <= len(_aways) - 1 + _dsl)
            _desk_slacks.append(_dsl)
        _desk_pen_total = _desk_pen * sum(_desk_slacks) if _desk_slacks else 0

        # v18/v19: desempate hacia el EMBARQUE — un agente activo SIN vuelos
        # (que no esté en el mostrador por auto check-in, que ya tiene su
        # coste propio) cuesta 10: si dos cuadrantes EMPATAN, gana el que
        # deje menos gente «sin embarques» (los embarques tienen prioridad).
        # Peso 10: decide empates sin competir con zona (300) ni parejas (120).
        _term_idle = 0
        for _ia in range(A):
            if _ia in y_ac:
                continue
            _idle18 = model.NewBoolVar(f'idle_{_ia}')
            model.Add(_idle18 >= 1 - sum(x[_ia][_vi] for _vi in range(V)))
            _term_idle += 10 * _idle18

        # v11.4: NO DOS TOLERANCIAS DE ENTRADA EN EL MISMO EMBARQUE — en cada
        # vuelo, como mucho UN agente puede entrar «con tolerancia» (su margen
        # de entrada cae DESPUÉS del inicio del embarque: entraría a STD−60 en
        # vez de STD−70). Motivo: algunos vuelos de madrugada empiezan a
        # embarcar a STD−50 y, si ambos agentes están en el límite, nadie
        # cubre bien el arranque. SOFT (1000, nivel 8.13): el solver lo evita
        # siempre que pueda; si no hay alternativa, no bloquea la cobertura.
        _pen_tol_par = 1000
        tol_par_slacks = []
        for vi, v in enumerate(VUELOS):
            _en_tol = [x[ai][vi] for ai in range(A)
                       if activos[ai]['_t_ini'] + R.preparacion_entrada > v['emb_inicio']]
            if len(_en_tol) >= 2:
                _vp = model.NewIntVar(0, len(_en_tol), f'tolpar_{vi}')
                model.Add(sum(_en_tol) <= 1 + _vp)
                tol_par_slacks.append(_vp)
        _tol_par_pen = _pen_tol_par * sum(tol_par_slacks)

        # Workload optimization objective
        carga_ag = [sum(x[ai][vi] for vi in range(V)) for ai in range(A)]
        # v12.1: la proporcionalidad dura solo en los intentos estrictos —
        # en el best-effort final se suelta (con agentes de jornada larga
        # sin vuelos posibles congelaba el modelo entero: carga 0 >= carga
        # de los cortos, que SÍ son imprescindibles en la punta del día)
        if not tolerar:
            for ai in range(A):
                for aj in range(A):
                    if ai != aj and activos[ai]['_jornada'] > activos[aj]['_jornada'] + R.proporcionalidad_umbral:
                        model.Add(carga_ag[ai] >= carga_ag[aj])

        # Objective functions based on Mode
        # v8.8: cobertura no cubierta penaliza 100k en TODOS los modos (por
        # debajo de los slacks de vuelo 1e6: primero vuelos completos,
        # después cobertura) → prioridad real sobre los embarques
        # v8.13: y los vuelos que pisan ventanas de cobertura del pool
        # penalizan 1000 cada uno (por debajo de los 100k: si al final no
        # hay más remedio, se asignan — pero el solver AGOTA antes el resto
        # de agentes, que son muchos)
        _cob_pen = _pen_cob * sum(cob_slacks)
        if tolerar:
            model.Minimize(1_000_000 * sum(slacks if slacks else []) + _cob_pen + _tol_par_pen + _term_orden + _term_par + _ac_pen_total + _term_zona + _term_idle + _desk_pen_total)
        elif MODO == 'EQUILIBRADO':
            max_c = model.NewIntVar(0, V, 'mc')
            min_c = model.NewIntVar(0, V, 'nc')
            model.AddMaxEquality(max_c, carga_ag)
            model.AddMinEquality(min_c, carga_ag)
            diff = model.NewIntVar(0, V, 'd')
            model.Add(diff == max_c - min_c)
            model.Minimize(_escala_diff * diff + _cob_pen + _tol_par_pen + _term_orden + _term_par + _ac_pen_total + _term_zona + _term_idle + _desk_pen_total)
        elif MODO == 'PROPORCIONAL':
            model.Maximize(sum(x[ai][vi]*activos[ai]['_jornada'] for ai in range(A) for vi in range(V)) - _cob_pen - _tol_par_pen - _term_orden - _term_par - _ac_pen_total - _term_zona - _term_idle - _desk_pen_total)

        # Solve model
        solver.parameters.max_time_in_seconds = float(R.tiempo_limite_segundos)
        solver.parameters.num_workers = R.num_workers
        solver.parameters.random_seed = R.semilla
        status = solver.Solve(model)
        if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) or tolerar:
            break

    with _R_LOCK:
        R = _reglas_pedidas
    _extra_usado = 0 if tolerar else max(0, _extra)
    tolerante_usado = bool(tolerar and status in (cp_model.OPTIMAL, cp_model.FEASIBLE))

    # Capture standard output for the 5 Colab Reports!
    stdout_capture = io.StringIO()
    
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        # 3. BUILD REVENUE & REPORT OUTPUTS (FROM COLAB OUTPUT SECTIONS)
        _ac_elegidos = {activos[ai]['id'] for ai in y_ac if solver.Value(y_ac[ai]) == 1}
        asign = {vkey(v): [] for v in VUELOS}
        por_ag = {a['id']: [] for a in activos}
        for ag in AGENTES:
            if ag.get('excluir_embarque') and not ag['excluir']:
                por_ag[ag['id']] = []
        for ai, ag in enumerate(activos):
            for vi, v in enumerate(VUELOS):
                if solver.Value(x[ai][vi]) == 1:
                    asign[vkey(v)].append(ag)
                    por_ag[ag['id']].append(v)

        with contextlib.redirect_stdout(stdout_capture):
            if forzadas:
                print("\n" + "═" * 72); print("ASIGNACIONES MANUALES"); print("═" * 72)
                for _ag_f, _v_f in forzadas:
                    print(f"  ✔ {_ag_f['nombre']} → vuelo {_v_f['id']} {_v_f['codigo']} "
                          f"({_v_f['destino']} {m2t(_v_f['std_min'])}) — GARANTIZADA matemáticamente")
                print("  Nota del motor: estas asignaciones se imponen desde dentro del modelo y")
                print("  respetan descansos, separaciones y ventana de turno igual que el resto.")
                print("  Consejo: úsalas con moderación — reducen la flexibilidad del reparto y,")
                print("  si algún día el solver dice que no hay solución, revisa primero éstas.")
            # ─────────────────────────────────────────────────────────────
            # SALIDA 1 — TURNOS DEL PERSONAL
            # ─────────────────────────────────────────────────────────────
            print("═"*72); print("TURNOS DEL PERSONAL"); print("═"*72)
            # Los administrativos-operativos son roles reales de oficina
            # (DSM/PSM/OPS/TKT/TKD/LL). Los SICK/sombra/curso NO son operativos:
            # van al final como dato informativo (sección AUSENTES).
            es_ausente = lambda a: no_cuenta_descanso(a['rol'])
            def linea_persona(a):
                b2 = f" / {a['bloque2']['inicio']}–{a['bloque2']['fin']}" if a['bloque2'] else ""
                esp = f" [{'/'.join(a['espec'])}]" if a['espec'] and get_base_role(a['rol']) not in ROLES_OPERATIVOS else ""
                nota = " ← COBERTURA" if a.get('excluir_embarque') else ""
                if _ac_X > 0 and a['excluir'] and not es_ausente(a):
                    nota += " ← AUTO CHECK-IN"
                print(f"  {a['nombre']:<15} {a['inicio']}–{a['fin']}{b2:<20} {a['rol']}{esp}{nota}")
            secciones = [
                ("TURNO MAÑANA · Roles Administrativos - Operativos",
                 [a for a in AGENTES if is_non_boarding_role(a['rol']) and not es_ausente(a) and a['_t_ini'] < SPLIT]),
                ("TURNO MAÑANA · Agentes de Pasaje",
                 [a for a in AGENTES if not is_non_boarding_role(a['rol']) and a['_t_ini'] < SPLIT and not a['excluir'] and not a.get('excluir_embarque')]),
                ("TURNO MAÑANA · Cobertura de departamento",
                 [a for a in AGENTES if a.get('excluir_embarque') and not a['excluir'] and a['_t_ini'] < SPLIT]),
                ("TURNO TARDE · Roles Administrativos - Operativos",
                 [a for a in AGENTES if is_non_boarding_role(a['rol']) and not es_ausente(a) and a['_t_ini'] >= SPLIT]),
                ("TURNO TARDE · Agentes de Pasaje",
                 [a for a in AGENTES if not is_non_boarding_role(a['rol']) and a['_t_ini'] >= SPLIT and not a['excluir'] and not a.get('excluir_embarque')]),
                ("TURNO TARDE · Cobertura de departamento",
                 [a for a in AGENTES if a.get('excluir_embarque') and not a['excluir'] and a['_t_ini'] >= SPLIT]),
            ]
            for titulo, grupo in secciones:
                if not grupo: continue
                print(f"\n── {titulo}")
                for a in grupo:
                    linea_persona(a)
            # ── INFORMATIVO AL FINAL: ausentes (SICK/sombra/curso) y excluidos ──
            ausentes = [a for a in AGENTES if es_ausente(a)]
            excluidos_hoy = [a for a in AGENTES if a['excluir']]
            if ausentes:
                print("\n── AUSENTES · NO EMBARCAN (INFORMATIVO)")
                for a in ausentes:
                    linea_persona(a)
            if excluidos_hoy:
                print("\n── EXCLUIDOS HOY (INFORMATIVO · MANTIENEN DESCANSOS)")
                for a in excluidos_hoy:
                    linea_persona(a)
            # v20: cobertura = el personal marcado para OTROS DEPARTAMENTOS por
            # su rol (LL, OPS, TKT), con desglose — no la marca técnica de
            # «solo cobertura» que nadie usa.
            _depts20 = [a for a in AGENTES if get_base_role(a['rol']) in ROLES_OPERATIVOS]
            _depts_cnt = {}
            for a in _depts20:
                _b = get_base_role(a['rol'])
                _depts_cnt[_b] = _depts_cnt.get(_b, 0) + 1
            _depts_s = ' · '.join(f"{_d}: {_depts_cnt[_d]}" for _d in ('LL', 'OPS', 'TKT') if _d in _depts_cnt)
            print(f"\n  Total nómina: {len(AGENTES)} · CSA embarcan: {len(activos)} · CSA Cobertura: {len(_depts20)}" + (f" ({_depts_s})" if _depts_s else "") + f" · Ausentes: {len(ausentes)} · Excluidos: {len(excluidos_hoy)}")
            _modo_extra = ''
            if _criterio_orden != 'libre':
                _modo_extra += " · orden: " + ("FIFO (primero en entrar)" if _criterio_orden == 'fifo' else "justo a tiempo")
            if _criterio_par == 'fijas':
                _modo_extra += " · parejas: fijas por entrada"
            if _ac_X > 0:
                _ac_total = len(_ac_elegidos) + sum(1 for a in AGENTES if a['excluir'] and not es_ausente(a))
                _modo_extra += (f" · auto check-in: {_ac_total} agentes en mostrador"
                                f" (orientativo {_ac_X}, ventana {m2t(_ac_op)}–{m2t(_ac_cl)})")
            print(f"  Modo: {MODO}{_modo_extra}"); print("─"*72)

            # ─────────────────────────────────────────────────────────────
            # SALIDA 2 — PARRILLA
            # ─────────────────────────────────────────────────────────────
            print("\n"+"═"*78); print(f"PARRILLA DE EMBARQUES  [{MODO}]"); print("═"*78)
            print(f"{'Nº':<4}{'DEST':<5}{'VUELO':<10}{'OP':<8}{'CP':<7}{'AGENTES':<30}{'PRE-Q':<7}{'STD':<6}{'PAX'}"); print("─"*86)
            for v in VUELOS_ORD:
                ags = asign[vkey(v)]
                noms = [a['nombre'] for a in ags]
                suf = (' (CH)' if v['charter'] else '') + (' [MAN]' if v['manual'] else '')
                warn = ' ⚠️' if len(noms) < v['agentes_req'] else ''
                if len(noms) == 0:
                    ag_s = "⛔ SIN AGENTES"
                elif len(noms) == 1:
                    ag_s = noms[0]
                elif len(noms) == 2:
                    ag_s = f"{noms[0]} / {noms[1]}"
                else:
                    ag_s = f"{noms[0]} / {noms[1]} / {noms[2]}"
                print(f"{v['num']:<4}{v['destino']:<5}{v['codigo']+suf:<10}{m2t(v['std_min']-180):<8}{m2t(v['std_min']-60):<7}{ag_s+warn:<30}{m2t(v['std_min']-50):<7}{v['std']:<6}{v['pax'] if v['pax'] is not None else ''}")

            # ─────────────────────────────────────────────────────────────
            # SALIDA 3 — TOLERANCIAS
            # ─────────────────────────────────────────────────────────────
            print("\n"+"═"*72); print("TOLERANCIAS"); print("═"*72); hay_tol = False
            _tol_por_vuelo = {}  # v11.4: vuelo → agentes que entrarían con tolerancia
            for ag in activos:
                vag = sorted(por_ag.get(ag['id'], []), key=lambda v: v['emb_inicio'])
                disp = ag['_t_ini'] + R.preparacion_entrada
                for idx, v in enumerate(vag):
                    de = disp - v['emb_inicio']
                    if de > 0:
                        hay_tol = True
                        cat = "Tolerable" if de <= R.tol_entrada else "No aceptable"
                        icon = "⚠️ " if de <= R.tol_entrada else "🔴"
                        _sym = "✅" if cat == "Tolerable" else ("🟡" if cat == "Solo si inevitable" else "🔴")
                        print(f"{icon} {ndisp(ag)} ({hor_turno_completo(ag)}) — L{v['num']} {v['destino']}: EMB {m2t(v['emb_inicio'])}, entrada {ag['inicio']}+{R.preparacion_entrada}={m2t(disp)}. {_sym} {de} min. {cat}.")
                        _tol_por_vuelo.setdefault(v['num'], []).append(ndisp(ag))
                    if idx == len(vag) - 1:
                        ex = v['std_min'] + 15 - ag['_t_fin']
                        if ex > 0:
                            hay_tol = True
                            cat = "Tolerable" if ex <= 5 else "No aceptable"
                            icon = "⚠️ " if ex <= 5 else "🔴"
                            _sym = "✅" if cat == "Tolerable" else ("🟡" if cat == "Solo si inevitable" else "🔴")
                            print(f"{icon} {ndisp(ag)} ({hor_turno_completo(ag)}) — L{v['num']} {v['destino']}: STD {v['std']}+15={m2t(v['std_min']+15)} > {m2t(ag['_t_fin'])}. {_sym} {ex} min. {cat}.")
                    if idx < len(vag) - 1:
                        sig = vag[idx+1]
                        gr = sig['emb_inicio'] - v['emb_inicio']
                        gm = gap_minimo(v['zona'], sig['zona'])
                        gt = gap_tolerancia(v['zona'], sig['zona'])
                        zs = "misma zona" if v['zona'] == sig['zona'] else "distinta zona"
                        if gr < gm:
                            hay_tol = True
                            deficit = gm - gr
                            cat = "Tolerable" if gr >= gt else ("Solo si inevitable" if deficit <= 15 else "No aceptable")
                            icon = "⚠️ " if gr >= gt else ("🟡" if deficit <= 15 else "🔴")
                            _sym = "✅" if cat == "Tolerable" else ("🟡" if cat == "Solo si inevitable" else "🔴")
                            print(f"{icon} {ndisp(ag)} — L{v['num']} {v['destino']} → L{sig['num']} {sig['destino']}: {m2t(v['emb_inicio'])}→{m2t(sig['emb_inicio'])}: {gr} min [{zs}]. {_sym} {deficit} min. {cat}.")
            # v11.4: banderín cuando un embarque acumula VARIAS tolerancias
            # de entrada (la cláusula del solver intenta evitarlo; si aparece,
            # es que no había alternativa)
            for _num, _noms in sorted(_tol_por_vuelo.items()):
                if len(_noms) >= 2:
                    hay_tol = True
                    print(f"🔴 L{_num}: {len(_noms)} agentes EN TOLERANCIA de entrada ({', '.join(_noms)}) — mejor una en posición óptima (STD−70)")
            if not hay_tol:
                print("✅ Sin tolerancias")

            # ─────────────────────────────────────────────────────────────
            # SALIDA 4 — LISTADO POR CANTIDAD DE EMBARQUES
            # ─────────────────────────────────────────────────────────────
            print("\n"+"═"*72); print("LISTADO POR CANTIDAD DE EMBARQUES"); print("═"*72)
            _emb = [a for a in todos_csa if len(por_ag.get(a['id'], [])) > 0]
            _sin = [a for a in todos_csa if len(por_ag.get(a['id'], [])) == 0]
            print(f"👥 Agentes CSA en listado: {len(todos_csa)}   ✈️ Con embarques: {len(_emb)}   💤 Sin embarques: {len(_sin)}")
            for ag in sorted(todos_csa, key=lambda a: (-len(por_ag.get(a['id'], [])), a['_t_ini'], -a['_jornada'], a['nombre'])):
                vag = sorted(por_ag.get(ag['id'], []), key=lambda v: v['emb_inicio'])
                n = len(vag)
                comp = {}
                for v in vag:
                    for ag2 in asign[vkey(v)]:
                        if ag2['nombre'] != ag['nombre']:
                            comp[ag2['nombre']] = comp.get(ag2['nombre'], 0) + 1
                comp_s = ', '.join([f"siempre con {c}" if cnt == n and n > 0 else f"con {c} ({cnt}x)" for c, cnt in comp.items()])
                lbl = f"{n} embarque{'s' if n != 1 else ''}"
                print(f"\n{lbl}:")
                if n == 0:
                    _es_ac = ag['id'] in _ac_elegidos or (_ac_X > 0 and ag['excluir'] and not es_ausente(ag))
                    _motivo = " — AUTO CHECK-IN" if _es_ac else " — Sin asignación"
                    print(f"  {ndisp(ag)} ({hor_turno_completo(ag)}){_motivo}")
                else:
                    print(f"  {ndisp(ag)} ({hor_turno_completo(ag)}), {comp_s}")
                    for v in vag:
                        print(f"    L{v['num']:>2} {v['destino']} {v['codigo']}  EMB {m2t(v['emb_inicio'])} STD {v['std']}")

            # ─────────────────────────────────────────────────────────────
            # SALIDA 5 — DESCANSOS
            # ─────────────────────────────────────────────────────────────
            print("\n"+"═"*72); print("DESCANSOS"); print("═"*72)
            # v8.3: los turnos partidos NO figuran como descanso obligatorio
            # v8.4: y tampoco se mencionan aquí (no tienen descanso: no aporta)
            _oblig_desc = [a for a in todos_csa if a['_jornada'] > R.descanso_jornada_min and not a.get('bloque2')]
            _recom_desc = [a for a in todos_csa if a['_jornada'] == R.descanso_recomendable_jornada and not a.get('bloque2')]
            _op_desc = [a for a in AGENTES if get_base_role(a['rol']) in ROLES_OPERATIVOS and not no_cuenta_descanso(a['rol']) and a['_jornada'] > R.descanso_jornada_min and not a.get('bloque2')]
            print(f"👥 Resumen: 🔴 CSA >6h (obligatorio): {len(_oblig_desc)}  🟡 CSA =6h (recomendable): {len(_recom_desc)}  🔵 Operativo >6h: {len(_op_desc)}")
            
            def tramos_agente(ag):
                vag = sorted(por_ag.get(ag['id'], []), key=lambda v: v['emb_inicio'])
                t = []
                if vag and vag[0]['emb_inicio'] > ag['_t_ini']:
                    t.append((ag['_t_ini'], vag[0]['emb_inicio'], 'inicio jornada', f"L{vag[0]['num']} {vag[0]['destino']}"))
                for i in range(len(vag)-1):
                    v1, v2 = vag[i], vag[i+1]
                    if v2['emb_inicio'] > v1['std_min']:
                        t.append((v1['std_min'], v2['emb_inicio'], f"L{v1['num']} {v1['destino']}", f"L{v2['num']} {v2['destino']}"))
                if vag:
                    u = vag[-1]
                    if ag['_t_fin'] > u['std_min']:
                        t.append((u['std_min'], ag['_t_fin'], f"L{u['num']} {u['destino']}", 'fin jornada'))
                return vag, t

            def imprimir_descanso_csa(ag):
                vag, t = tramos_agente(ag)
                mid = ag['_midpoint']
                exc_emb = ag.get('excluir_embarque', False)
                nota = " · solo cobertura" if exc_emb else ""
                print(f"\n{ndisp(ag)} ({hor_turno_completo(ag)}){nota} — {len(vag)} embarques")  # v8.3: horarios completos (también partidos)
                if not vag:
                    print("  Todo el turno libre ✅")
                    if exc_emb and ag['espec']:
                        print(f"  Disponible para cobertura [{'/'.join(ag['espec'])}] durante todo su turno")
                    return
                mid_ok = False
                hay_ok_2a = False
                for ts, te, d, h in t:
                    if not mid_ok and ts >= mid:
                        print(f"  ── desde {m2t(mid)} descanso preferible ──────────────")
                        mid_ok = True
                    elif not mid_ok and te > mid:
                        print(f"  ── mitad de jornada: {m2t(mid)} ──────────────────────")
                        mid_ok = True
                    mins = te - ts
                    avail = te - max(ts, mid) if te > mid else 0
                    icon = icono_break(avail) if avail > 0 else ""
                    print(f"  Entre {d} ({m2t(ts)}) y {h} ({m2t(te)}): {dur_str(mins)} {icon}")
                    if avail >= R.descanso_duracion:
                        hay_ok_2a = True
                if not mid_ok:
                    print(f"  ── desde {m2t(mid)} descanso preferible ──────────────")
                if ag['_jornada'] > R.descanso_jornada_min and not hay_ok_2a:
                    max_a = max((min(te, ag['_t_fin']) - max(ts, mid) for ts, te, _, __ in t if te > mid), default=0)
                    print(f"  ⚠️  Sin tramo ≥{R.descanso_duracion} min desde {m2t(mid)} — disponible: {dur_str(max_a)} — PSM")

            # v8.6: hueco mínimo para que un hueco cuente como COBERTURA: 30 min,
            # v8.11: REGLA INTERNA (a propósito fuera del modal, para no acumular
            # parámetros) — el descanso del PERSONAL OPERATIVO son 40 min: como
            # no embarca, no necesita traslados de vuelo, solo ir a la sala de
            # descanso, comer y volver. Es lo que debe durar la cobertura que
            # reciba. El agente que cubre añade su traslado (🛡️ Cobertura:
            # traslado − tolerancia) solo en los bordes con vuelo propio.
            _min_cob = 40
            _traslado_cob = max(0, R.cobertura_duracion - R.cobertura_tolerancia)

            # v8.6: un turno partido solo cubre DENTRO de sus dos bloques
            # (VITO 04:35–08:40 / 11:30–15:00 no está disponible a las 11:15:
            # su segundo bloque empieza a las 11:30).
            def bloques_de(ag):
                if ag.get('bloque2'):
                    return [(ag['_t_ini'], ag['_pausa_ini']), (ag['_pausa_fin'], ag['_t_fin'])]
                return [(ag['_t_ini'], ag['_t_fin'])]

            def ventanas_libres(ag, desde, hasta):
                vag = sorted(por_ag.get(ag['id'], []), key=lambda v: v['emb_inicio'])
                wins, prev = [], desde
                for v in vag:
                    if v['std_min'] <= desde:
                        # v8.6: acaba de embarcar este vuelo → el traslado (al
                        # siguiente vuelo o a casa) resta desde su STD
                        prev = max(prev, v['std_min'] + _traslado_cob)
                        continue
                    if v['emb_inicio'] >= hasta:
                        # v8.6: embarcará más adelante → hay que salir antes
                        # del hueco para trasladarse a ese vuelo
                        hasta = min(hasta, v['emb_inicio'] - _traslado_cob)
                        break
                    gs = max(prev, desde)
                    ge = min(v['emb_inicio'] - _traslado_cob, hasta)
                    if ge - gs >= _min_cob:
                        wins.append((gs, ge, ge-gs))
                    prev = max(prev, v['std_min'] + _traslado_cob)
                gs = max(prev, desde)
                if hasta - gs >= _min_cob:
                    wins.append((gs, hasta, hasta-gs))
                return wins

            # v8.10: el que cubre también exige SU descanso según parámetros
            # (sin caso especial de 6h exactas — menos reglas)
            def descanso_requerido_cobertura(ag):
                if ag['_jornada'] > R.descanso_jornada_min:
                    return max(0, R.descanso_duracion - R.descanso_tolerancia)
                return 0

            def hay_descanso_disjunto(ag, ex_s, ex_e, req):
                if req <= 0:
                    return True
                for ws, we, wd in ventanas_libres(ag, ag['_midpoint'], ag['_t_fin']):
                    if min(we, ex_s) - ws >= req:
                        return True
                    if we - max(ws, ex_e) >= req:
                        return True
                return False

            def cobertura_dept(dept, op_ag, desde, hasta):
                result = []
                for col in AGENTES:
                    if get_base_role(col['rol']) == dept and col['id'] != op_ag['id']:
                        # v8.16: los excluidos también cuentan como colega (sin
                        # embarques, pero disponibles para cobertura)
                        # v8.6: solo dentro de sus bloques y con el traslado
                        # restado en los bordes que son vuelos del propio colega
                        for bl_s, bl_e in bloques_de(col):
                            for ws, we, wd in ventanas_libres(col, max(desde, bl_s), min(hasta, bl_e)):
                                result.append(('🔵 Colega', ndisp(col), ws, we))
                for cov in cobertura_pool:
                    if dept not in cov['espec']:
                        continue
                    req = descanso_requerido_cobertura(cov)
                    # v8.6: recorta a los bloques REALES del partido (no al span total)
                    for bl_s, bl_e in bloques_de(cov):
                        ss = max(desde, bl_s)
                        se = min(hasta, bl_e)
                        if se - ss < _min_cob:
                            continue
                        for ws, we, wd in ventanas_libres(cov, ss, se):
                            if wd < _min_cob:
                                continue
                            if req == 0 or hay_descanso_disjunto(cov, ws, we, req) or wd >= req + 55:
                                result.append(('🟢 CSA', ndisp(cov), ws, we))
                return result

            # Sort and print breaks
            sort_desc_key = lambda a: (a['_t_ini'], -a['_jornada'], -len(por_ag.get(a['id'], [])), a['nombre'])
            # v8.3: los turnos partidos no figuran como descanso (regla del usuario)
            oblig = sorted([a for a in todos_csa if a['_jornada'] > R.descanso_jornada_min and not a.get('bloque2')], key=sort_desc_key)
            recom = sorted([a for a in todos_csa if a['_jornada'] == R.descanso_recomendable_jornada and not a.get('bloque2')], key=sort_desc_key)
            
            if oblig:
                print("\n▶ CSA — DESCANSO OBLIGATORIO (jornada >6h)")
                for ag in oblig:
                    imprimir_descanso_csa(ag)
            if recom:
                print("\n▶ CSA — DESCANSO RECOMENDABLE (jornada =6h)")
                for ag in recom:
                    imprimir_descanso_csa(ag)
            
            op_necesitan = sorted([a for a in AGENTES if get_base_role(a['rol']) in ROLES_OPERATIVOS and get_full_shift_status(a['rol']) != 'SICK' and not a['excluir'] and a['_jornada'] > 360 and not a.get('bloque2')], key=lambda a: (a['_t_ini'], -a['_jornada'], a['nombre']))
            if op_necesitan:
                print("\n▶ PERSONAL OPERATIVO — DESCANSO OBLIGATORIO (jornada >6h)")
                for ag in op_necesitan:
                    dept = get_base_role(ag['rol'])
                    mid = ag['_midpoint']
                    print(f"\n{ndisp(ag)} ({ag['inicio']}–{ag['fin']} / {dur_str(ag['_jornada'])})")
                    print(f"  ── mitad de jornada: {m2t(mid)} ──────────────────────")  # v8.6: nomenclatura en todos los casos
                    cob_norm = cobertura_dept(dept, ag, mid, ag['_t_fin'])
                    cob_antes = cobertura_dept(dept, ag, ag['_t_ini'], mid)
                    if cob_norm:
                        # v8.6: sin el rótulo «Descanso desde…» — las ventanas se listan tal cual
                        seen = set()
                        for tipo, nombre, s, e in sorted(cob_norm, key=lambda x: -(x[3]-x[2]))[:4]:
                            k = f"{nombre}{s}{e}"
                            if k in seen:
                                continue
                            seen.add(k)
                            print(f"    {tipo} {nombre}: {m2t(s)}–{m2t(e)} ({dur_str(e-s)}) {icono_break(e-s)}")
                    elif cob_antes:
                        print(f"  ⚠️  Sin cobertura desde {m2t(mid)} — caso excepcional")
                        print(f"  Descanso antes de la mitad de jornada:")
                        seen = set()
                        for tipo, nombre, s, e in sorted(cob_antes, key=lambda x: -(x[3]-x[2]))[:4]:
                            k = f"{nombre}{s}{e}"
                            if k in seen:
                                continue
                            seen.add(k)
                            print(f"    {tipo} {nombre}: {m2t(s)}–{m2t(e)} ({dur_str(e-s)}) {icono_break(e-s)}")
                    else:
                        print(f"  ⚠️  Sin cobertura disponible para {dept} — comunicar al PSM")

            # Recomendaciones informativas de cobertura por personal operativo SICK.
            sick_operatives = [
                a for a in AGENTES
                if get_base_role(a['rol']) in ROLES_OPERATIVOS
                and get_full_shift_status(a['rol']) == 'SICK'
            ]
            if sick_operatives:
                print("\n▶ COBERTURA RECOMENDADA POR PERSONAL SICK")
                for sick_ag in sick_operatives:
                    dept = get_base_role(sick_ag['rol'])
                    candidates = []
                    for candidate in cobertura_pool:
                        if dept not in candidate['espec'] or candidate['excluir']:
                            continue
                        overlap_start = max(sick_ag['_t_ini'], candidate['_t_ini'])
                        overlap_end = min(sick_ag['_t_fin'], candidate['_t_fin'])
                        if overlap_end - overlap_start < 55:
                            continue
                        unavailable = any(
                            overlap_start < ex_end and overlap_end > ex_start
                            for ex_start, ex_end in candidate.get('_excl_intervals', [])
                        )
                        if unavailable or is_non_boarding_role(candidate['rol']):
                            continue
                        candidates.append(candidate)
                    if candidates:
                        names = ", ".join(ndisp(candidate) for candidate in candidates[:5])
                        print(
                            f"  ⚠️ {sick_ag['nombre']} [{dept}] SICK "
                            f"{sick_ag['inicio']}–{sick_ag['fin']} — candidatos: {names}"
                        )
                    else:
                        print(
                            f"  🔴 {sick_ag['nombre']} [{dept}] SICK "
                            "— sin candidatos de cobertura disponibles"
                        )
                        
            print("\n"+"═"*72); print(f"FIN — AZUL HANDLING · {MODO}"); print("═"*72)

        # Map mapped results for the frontend daily visual schedule table
        results_mapped = {}
        flight_agent_ids = {}
        flight_agent_names = {}
        for vi, v in enumerate(VUELOS):
            ags = asign[vkey(v)]
            flight_key = str(v['id'])
            flight_agent_ids[flight_key] = [agent['id'] for agent in ags]
            flight_agent_names[flight_key] = [agent['nombre'] for agent in ags]
            # Compatibilidad temporal con la parrilla manual antigua.
            if ags:
                results_mapped[flight_key] = ags[0]['id']

        unassigned_flights = [
            v['id'] for v in VUELOS if not flight_agent_ids.get(str(v['id']))
        ]
        workload_by_agent = {}
        for assigned_ids in flight_agent_ids.values():
            for agent_id in assigned_ids:
                workload_by_agent[agent_id] = workload_by_agent.get(agent_id, 0) + 1
        max_workload = max(workload_by_agent.values(), default=0)

        vuelos_bajo_minimo = [
            v['id'] for v in VUELOS
            if len(asign[vkey(v)]) < (R.agentes_min_pax_bajo if v['pax_unico_ok'] else v['agentes_req'])
        ]
        _vuelos_por_id = {v['id']: v for v in VUELOS}
        resumen_embarques = []
        for a in activos:
            ids_v = [int(vid) for vid, ids in flight_agent_ids.items() if a['id'] in ids]
            if not ids_v:
                continue
            inis = [_vuelos_por_id[vid]['emb_inicio'] for vid in ids_v]
            fins = [_vuelos_por_id[vid]['std_min'] for vid in ids_v]
            resumen_embarques.append({
                'nombre': a['nombre'], 'rol': a['rol'], 'jornada': a['_jornada'],
                'embarques': len(ids_v),
                'primera': f"{min(inis)//60:02d}:{min(inis)%60:02d}",
                'ultima': f"{max(fins)//60:02d}:{max(fins)%60:02d}",
            })
        resumen_embarques.sort(key=lambda r: (-r['embarques'], -r['jornada']))

        # v18: pestaña AUTO CHECK-IN — agentes disponibles fuera de embarques,
        # tramo a tramo, sobre la ventana operativa del día (primera OP →
        # último CP). Disponibilidad con los tiempos de los parámetros de
        # validación: hasta preparacion_entrada ANTES de cada embarque y desde
        # cobertura_duracion DESPUÉS de cada STD (el desplazamiento al
        # departamento); sin embarques → todo el turno. Marcas por línea:
        # ⏳ tramo donde podría caber su descanso (jornada que lo requiere y
        # hueco ≥ ventana_reporte) y 🟢 puede cubrir otros departamentos
        # (tiene espec, como el pool de cobertura).
        _autocheckin_tramos = None
        if VUELOS:
            _w0 = max(0, min(v['std_min'] for v in VUELOS) - 180)
            _w1 = max(v['std_min'] for v in VUELOS) - 60
            if _w1 > _w0:
                _prep18, _cob18 = R.preparacion_entrada, R.cobertura_duracion

                def _hhmm18(_m):
                    return f"{(_m // 60) % 24:02d}:{_m % 60:02d}"

                def _ivs18(ag):
                    _vag = sorted(por_ag.get(ag['id'], []), key=lambda v: v['emb_inicio'])
                    if not _vag:
                        return [(ag['_t_ini'], ag['_t_fin'])]
                    _ivs = []
                    if _vag[0]['emb_inicio'] - _prep18 > ag['_t_ini']:
                        _ivs.append((ag['_t_ini'], _vag[0]['emb_inicio'] - _prep18))
                    for _i in range(len(_vag) - 1):
                        _s = _vag[_i]['std_min'] + _cob18
                        _e = _vag[_i + 1]['emb_inicio'] - _prep18
                        if _e > _s:
                            _ivs.append((_s, _e))
                    _s = _vag[-1]['std_min'] + _cob18
                    if ag['_t_fin'] > _s:
                        _ivs.append((_s, ag['_t_fin']))
                    return _ivs

                _c0 = (_w0 + 60) if _w0 % 60 == 0 else ((_w0 // 60 + 1) * 60)
                _segs18 = [(_w0, min(_c0, _w1))]
                _c18 = _c0
                while _c18 < _w1:
                    _nc = min(_c18 + 60, _w1)
                    _segs18.append((_c18, _nc))
                    _c18 = _nc
                _tramos18 = []
                for _a0, _a1 in _segs18:
                    _lineas = []
                    for ag in todos_csa:
                        _pzs = [(max(_s, _a0), min(_e, _a1)) for _s, _e in _ivs18(ag)]
                        _pzs = [(_s, _e) for _s, _e in _pzs if _e > _s]
                        if not _pzs:
                            continue
                        _mins = sum(_e - _s for _s, _e in _pzs)
                        _pct = 100.0 * _mins / (_a1 - _a0)
                        if abs(_pct - round(_pct)) < 0.005:
                            _pct_s = f"{round(_pct)}%"
                        else:
                            _pct_s = f"{_pct:.2f}".replace('.', ',') + '%'
                        # v19: el descanso corresponde A PARTIR DE LA MITAD DE
                        # JORNADA (como la pestaña Descansos): ⏳ solo en el
                        # tramo que contiene la mitad del turno del agente.
                        _lineas.append({
                            'nombre': ag['nombre'],
                            'intervalos': ' + '.join(f"{_hhmm18(_s)} - {_hhmm18(_e)}" for _s, _e in _pzs),
                            'pct': _pct_s,
                            'descanso': bool(ag['_jornada'] >= R.descanso_recomendable_jornada
                                             and _a0 <= ag['_midpoint'] < _a1),
                            'cubre': bool(ag['espec']),
                        })
                    _lineas.sort(key=lambda r: (r['intervalos'], r['nombre']))
                    # v19: sub-tramos del tramo SIN NINGÚN agente disponible
                    # (mostrador descubierto): complemento de la unión de los
                    # intervalos de todos los agentes.
                    _todas = sorted((max(_s, _a0), min(_e, _a1))
                                    for ag in todos_csa
                                    for _s, _e in _ivs18(ag)
                                    if min(_e, _a1) > max(_s, _a0))
                    _cub = []
                    for _s, _e in _todas:
                        if _cub and _s <= _cub[-1][1]:
                            _cub[-1] = (_cub[-1][0], max(_cub[-1][1], _e))
                        else:
                            _cub.append((_s, _e))
                    _desc = []
                    _cur = _a0
                    for _s, _e in _cub:
                        if _s > _cur:
                            _desc.append((_cur, _s))
                        _cur = max(_cur, _e)
                    if _cur < _a1:
                        _desc.append((_cur, _a1))
                    _desc_out = []
                    for _s, _e in _desc:
                        _dpct = 100.0 * (_e - _s) / (_a1 - _a0)
                        if abs(_dpct - round(_dpct)) < 0.005:
                            _dpct_s = f"{round(_dpct)}%"
                        else:
                            _dpct_s = f"{_dpct:.2f}".replace('.', ',') + '%'
                        _desc_out.append({'desde': _hhmm18(_s), 'hasta': _hhmm18(_e), 'pct': _dpct_s})
                    _tramos18.append({
                        'desde': _hhmm18(_a0), 'hasta': _hhmm18(_a1),
                        'total': len(_lineas), 'agentes': _lineas,
                        'descubiertos': _desc_out,
                    })
                _autocheckin_tramos = {
                    'ventana': {'desde': _hhmm18(_w0), 'hasta': _hhmm18(_w1)},
                    'tramos': _tramos18,
                }
        _texto_informe = stdout_capture.getvalue()
        if tolerante_usado and vuelos_bajo_minimo:
            _cods = ' · '.join(
                f"{_vuelos_por_id[v]['codigo']} {_vuelos_por_id[v]['destino']}"
                for v in vuelos_bajo_minimo[:6])
            _texto_informe = ("⚠️ AVISO DEL MOTOR: con los parámetros estrictos no había cuadrante viable; "
                              "parrilla BEST-EFFORT con " + str(len(vuelos_bajo_minimo)) + " vuelo(s) BAJO MÍNIMO "
                              "(" + _cods + ('…' if len(vuelos_bajo_minimo) > 6 else '') + "). "
                              "Revisa la sección TOLERANCIAS y la dotación de esos vuelos.\n" + _texto_informe)
        if _extra_usado > 0:
            _texto_informe = ("⚠️ ADVERTENCIA DE TOLERANCIA: no fue posible con las tolerancias marcadas.\n"
                              f"Se han estirado +{_extra_usado} min (límite máximo 15). Revisa la sección TOLERANCIAS.\n"
                              + _texto_informe)
        return {
            "success": True,
            "status": "TOLERANTE" if (_extra_usado > 0 or tolerante_usado) else ("OPTIMAL" if status == cp_model.OPTIMAL else "FEASIBLE"),
            "tolerante": bool(_extra_usado > 0 or tolerante_usado),
            "tolerancia_extra_usada": _extra_usado,
            "asignaciones_manuales": [
                {"vuelo_id": _v_f['id'], "agente": _ag_f['nombre'], "estado": "GARANTIZADA"}
                for _ag_f, _v_f in forzadas
            ],
            "resumen_embarques": resumen_embarques,
            "autocheckin_tramos": _autocheckin_tramos,
            "vuelos_bajo_minimo": vuelos_bajo_minimo,
            "reglas_aplicadas": R.model_dump(),
            "assignments": results_mapped,
            "flight_agent_ids": flight_agent_ids,
            "flight_agent_names": flight_agent_names,
            "unassigned_flights": unassigned_flights,
            "max_workload": max_workload,
            "report_text": _texto_informe
        }
    else:
        # v12.1: DIAGNÓSTICO de inviabilidad — en vez del aviso genérico, se
        # calcula qué vuelos no llegan a su cuota de agentes incluso a la
        # más laxa (solo ventanas de turno; sin solapes ni descansos).
        # Típico: el último vuelo de la noche pide 2 agentes y solo 1 puede
        # quedarse hasta su STD. También delata una STD mal leída del papel.
        _diag = []
        for v in VUELOS:
            _req = R.agentes_min_pax_bajo if v['pax_unico_ok'] else v['agentes_req']
            _pueden = [ag for ag in activos
                       if ag['_t_ini'] + R.preparacion_entrada - R.tol_entrada <= v['emb_inicio']
                       and v['std_min'] <= ag['_t_fin'] + R.tol_salida - R.margen_salida]
            if len(_pueden) < _req:
                _diag.append(f"L{v['num']} {v['destino']} {v['codigo']} (STD {v['std']}): "
                             f"{len(_pueden)}/{_req} agentes pueden")
        _msg = ("No se pudo encontrar un cuadrante viable, incluso estirando las tolerancias hasta +15 min. "
                "Revisa dotación, separaciones, descansos"
                + (" y las ASIGNACIONES MANUALES pedidas." if req.asignaciones_forzadas else "."))
        if _diag:
            _msg += " Sin dotación posible: " + "; ".join(_diag[:4]) + (
                f" (y {len(_diag) - 4} más)." if len(_diag) > 4 else ".")
        return {
            "success": False,
            "status": "INFEASIBLE",
            "message": _msg,
            "reglas_aplicadas": R.model_dump()
        }

# DEMO Fallback Data (Sábado 20 Junio)
DEMO_AGENTS = [
    { "id": 1, "name": "CARO", "hours": "04:15-14:15", "role": "DSM", "type": "admin" },
    { "id": 2, "name": "DÉBORA", "hours": "02:45-12:45", "role": "PSM", "type": "admin" },
    { "id": 3, "name": "GASTÓN", "hours": "06:45-16:45", "role": "PSM", "type": "admin" },
    { "id": 4, "name": "MOI", "hours": "04:45-14:45", "role": "OPS", "type": "admin" },
    { "id": 5, "name": "BEGO", "hours": "05:00-13:00", "role": "OPS", "type": "admin" },
    { "id": 6, "name": "LIZ", "hours": "03:30-11:30", "role": "TKT", "type": "admin" },
    { "id": 7, "name": "CAROL", "hours": "09:00-16:00", "role": "TKT", "type": "admin" },
    { "id": 8, "name": "CRISTI", "hours": "07:15-15:15", "role": "LL", "type": "admin" },
    { "id": 9, "name": "IRENE", "hours": "02:45-08:10", "role": "CSA", "type": "pasaje" },
    { "id": 10, "name": "STEFANIA", "hours": "02:45-08:45", "role": "CSA", "type": "pasaje" },
    { "id": 11, "name": "MARU", "hours": "03:30-08:00", "role": "CSA", "type": "pasaje" },
    { "id": 12, "name": "ASMA", "hours": "03:30-08:10", "role": "CSA", "type": "pasaje" },
    { "id": 13, "name": "ALEJANDRA", "hours": "03:45-06:00", "role": "CSA", "type": "pasaje" },
    { "id": 14, "name": "ALEJANDRO", "hours": "03:45-06:00", "role": "CSA", "type": "pasaje" },
    { "id": 15, "name": "CATHERINE", "hours": "04:35-07:10", "role": "CSA", "type": "pasaje" },
    { "id": 16, "name": "VICTORIA", "hours": "04:35-07:25", "role": "CSA", "type": "pasaje" },
    { "id": 17, "name": "GUILLE", "hours": "04:35-07:25", "role": "CSA", "type": "pasaje" },
    { "id": 18, "name": "MARTA A.", "hours": "04:35-11:25", "role": "CSA [TKT]", "type": "pasaje" },
    { "id": 19, "name": "NURIA G.", "hours": "04:35-11:25", "role": "CSA [OPS]", "type": "pasaje" },
    { "id": 20, "name": "OMAR", "hours": "04:35-12:20", "role": "CSA", "type": "pasaje" },
    { "id": 21, "name": "MARTA C.", "hours": "04:35-12:20", "role": "CSA [OPS]", "type": "pasaje" },
    { "id": 22, "name": "ANASTASIYA", "hours": "04:50-07:25", "role": "CSA", "type": "pasaje" },
    { "id": 23, "name": "JORGE N.", "hours": "04:55-11:25", "role": "CSA [TKT]", "type": "pasaje" },
    { "id": 24, "name": "LETI", "hours": "04:55-11:25", "role": "CSA", "type": "pasaje" }
]

DEMO_FLIGHTS = [
    { "id": 1, "destination": "MAN", "airline": "FR", "number": "FR3209", "time": "05:45", "agents": "", "pax": 186 },
    { "id": 2, "destination": "EMA", "airline": "FR", "number": "FR4459", "time": "05:45", "agents": "", "pax": 175 },
    { "id": 3, "destination": "NUE", "airline": "FR", "number": "FR5094", "time": "05:45", "agents": "", "pax": 185 },
    { "id": 4, "destination": "BOH", "airline": "FR", "number": "FR5945", "time": "06:00", "agents": "", "pax": 173 },
    { "id": 5, "destination": "BRE", "airline": "FR", "number": "FR9929", "time": "06:05", "agents": "", "pax": 188 },
    { "id": 6, "destination": "LBA", "airline": "FR", "number": "FR2447", "time": "06:15", "agents": "", "pax": 182 },
    { "id": 7, "destination": "MME", "airline": "FR", "number": "FR3374", "time": "06:20", "agents": "", "pax": 179 },
    { "id": 8, "destination": "BUD", "airline": "FR", "number": "FR2274", "time": "06:25", "agents": "", "pax": 181 },
    { "id": 9, "destination": "WMI", "airline": "FR", "number": "FR4059", "time": "06:30", "agents": "", "pax": 176 },
    { "id": 10, "destination": "TNG", "airline": "FR", "number": "FR9587", "time": "06:30", "agents": "", "pax": 186 },
    { "id": 11, "destination": "CRL", "airline": "FR", "number": "FR1915", "time": "06:45", "agents": "", "pax": 192 },
    { "id": 12, "destination": "AAR", "airline": "FR", "number": "FR4695", "time": "06:50", "agents": "", "pax": 174 },
    { "id": 13, "destination": "OPO", "airline": "FR", "number": "FR5046", "time": "06:55", "agents": "", "pax": 201 },
    { "id": 14, "destination": "RAK", "airline": "FR", "number": "FR3909", "time": "07:00", "agents": "", "pax": 187 },
    { "id": 15, "destination": "FMO", "airline": "FR", "number": "FR3368", "time": "07:10", "agents": "", "pax": 189 },
    { "id": 16, "destination": "GOT", "airline": "FR", "number": "FR91",   "time": "07:10", "agents": "", "pax": 194 },
    { "id": 17, "destination": "BER", "airline": "FR", "number": "FR233",  "time": "07:20", "agents": "", "pax": 197 },
    { "id": 18, "destination": "ABZ", "airline": "FR", "number": "FR8007", "time": "07:25", "agents": "", "pax": 190 },
    { "id": 19, "destination": "EIN", "airline": "FR", "number": "FR2575", "time": "07:45", "agents": "", "pax": 189 },
    { "id": 20, "destination": "VLC", "airline": "FR", "number": "FR645",  "time": "08:10", "agents": "", "pax": 189 },
    { "id": 21, "destination": "BCN", "airline": "FR", "number": "FR3081", "time": "08:20", "agents": "", "pax": 187 },
    { "id": 22, "destination": "FCO", "airline": "FR", "number": "FR6139", "time": "09:05", "agents": "", "pax": 190 },
    { "id": 23, "destination": "PRG", "airline": "FR", "number": "FR6658", "time": "09:15", "agents": "", "pax": 191 },
    { "id": 24, "destination": "BLQ", "airline": "FR", "number": "FR8933", "time": "09:25", "agents": "", "pax": 188 },
    { "id": 25, "destination": "VIE", "airline": "FR", "number": "FR703",  "time": "09:55", "agents": "", "pax": 179 },
    { "id": 26, "destination": "ZAG", "airline": "FR", "number": "FR600",  "time": "10:00", "agents": "", "pax": 175 }
]

@app.post("/export-extraction-xlsx")
def export_extraction_xlsx(payload: Dict[str, Any] = Body(...)):
    """Exporta por separado el cuadrante visible de turnos o de vuelos."""
    try:
        import openpyxl
        from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
        from openpyxl.utils import get_column_letter

        export_type = str(payload.get("type") or "").lower().strip()
        document_date = str(payload.get("date") or "Fecha no detectada").strip()
        if export_type not in {"agents", "flights"}:
            raise HTTPException(status_code=422, detail="Tipo de exportación no válido.")

        wb = openpyxl.Workbook()
        ws = wb.active
        dark_fill = PatternFill("solid", fgColor="1F2937")
        blue_fill = PatternFill("solid", fgColor="2563EB")
        warning_fill = PatternFill("solid", fgColor="FEE2E2")
        body_fill = PatternFill("solid", fgColor="F3F4F6")
        white_font = Font(color="FFFFFF", bold=True)
        title_font = Font(color="FFFFFF", bold=True, size=14)
        thin_gray = Side(style="thin", color="D1D5DB")
        border = Border(bottom=thin_gray)

        if export_type == "agents":
            agents = payload.get("agents") or []
            if not isinstance(agents, list) or not agents:
                raise HTTPException(status_code=400, detail="No hay turnos para descargar.")
            ws.title = "Turnos del personal"
            headers = [
                "Turno",
                "Sección",
                "Agente",
                "Horario",
                "Rol",
                "Observaciones automáticas",
            ]
            title = f"AeroShift — Turnos del Personal — {document_date}"
            rows = []
            for agent in agents:
                errors = agent.get("validation_errors") or []
                if not isinstance(errors, list):
                    errors = [str(errors)]
                rows.append([
                    str(agent.get("shift") or "").capitalize(),
                    "Oficina" if str(agent.get("type") or "").lower() == "admin" else "Pasaje",
                    str(agent.get("name") or ""),
                    str(agent.get("hours") or ""),
                    str(agent.get("role") or agent.get("rol") or ""),
                    " | ".join(str(error) for error in errors if error),
                ])
            filename_prefix = "aeroshift_turnos"
            widths = [14, 14, 24, 31, 25, 65]
        else:
            flights = payload.get("flights") or []
            if not isinstance(flights, list) or not flights:
                raise HTTPException(status_code=400, detail="No hay vuelos para descargar.")
            ws.title = "Parrilla de vuelos"
            headers = [
                "N.º",
                "Destino",
                "Aerolínea",
                "Vuelo",
                "Apertura",
                "Agentes",
                "Embarque",
                "STD",
                "PAX",
            ]
            title = f"AeroShift — Parrilla de Vuelos — {document_date}"

            def move_minutes(clock: str, delta: int) -> str:
                try:
                    hour, minute = map(int, str(clock).split(":"))
                    total = (hour * 60 + minute + delta) % 1440
                    return f"{total // 60:02d}:{total % 60:02d}"
                except Exception:
                    return ""

            rows = []
            for index, flight in enumerate(flights, 1):
                std = str(flight.get("time") or "")
                airline = str(flight.get("airline") or "").upper().strip()
                full_flight_number = str(flight.get("number") or "").upper().strip()
                excel_flight_number = full_flight_number
                if airline and full_flight_number.startswith(airline):
                    suffix = full_flight_number[len(airline):].strip()
                    if suffix:
                        excel_flight_number = suffix
                rows.append([
                    index,
                    str(flight.get("destination") or "?"),
                    airline or "?",
                    excel_flight_number or "?",
                    move_minutes(std, -180) or "?",
                    str(flight.get("agents") or ""),
                    move_minutes(std, -40) or "?",
                    std or "?",
                    flight.get("pax") if flight.get("pax") not in (None, "") else "?",
                ])
            filename_prefix = "aeroshift_vuelos"
            widths = [8, 12, 12, 16, 13, 24, 13, 13, 10]

        ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(headers))
        title_cell = ws.cell(row=1, column=1, value=title)
        title_cell.fill = blue_fill
        title_cell.font = title_font
        title_cell.alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[1].height = 25

        for column, header in enumerate(headers, 1):
            cell = ws.cell(row=3, column=column, value=header)
            cell.fill = dark_fill
            cell.font = white_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
            cell.border = border

        for row_index, row in enumerate(rows, 4):
            for column, value in enumerate(row, 1):
                cell = ws.cell(row=row_index, column=column, value=value)
                cell.alignment = Alignment(vertical="top", wrap_text=True)
                cell.border = border
                cell.fill = body_fill
                if value == "?":
                    cell.font = Font(color="EF4444", bold=True)
            if export_type == "agents" and row[-1]:
                for column in range(1, len(headers) + 1):
                    ws.cell(row=row_index, column=column).fill = warning_fill

        for index, width in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(index)].width = width
        ws.freeze_panes = "A4"
        ws.auto_filter.ref = f"A3:{get_column_letter(len(headers))}{3 + len(rows)}"
        ws.sheet_view.showGridLines = False
        # Configuración de impresión: A4, una página de ancho y altura automática.
        ws.page_setup.paperSize = "9"  # A4
        ws.page_setup.orientation = "landscape"
        ws.page_setup.fitToWidth = 1
        ws.page_setup.fitToHeight = 0
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.print_title_rows = "1:3"
        ws.print_area = f"A1:{get_column_letter(len(headers))}{3 + len(rows)}"
        ws.page_margins.left = 0.25
        ws.page_margins.right = 0.25
        ws.page_margins.top = 0.4
        ws.page_margins.bottom = 0.4
        ws.print_options.horizontalCentered = True

        # Segunda pestaña compacta con un prompt listo para copiar en otra IA.
        guide = wb.create_sheet("Guía auditoría IA")
        if export_type == "agents":
            guide_title = "Guía de auditoría IA — Turnos del Personal"
            audit_prompt = (
                "Compara la imagen original de turnos con este Excel. Revisa línea por línea nombre, "
                "horario completo, turnos partidos, rol, sección y restricciones. Busca personas omitidas, "
                "añadidas, duplicadas, fusionadas o divididas. Comprueba el recuento de cada bloque y el total. "
                "Enumera todas las diferencias indicando el valor original y el extraído. Solo concluye que "
                "coinciden si no falta ni sobra ningún registro y todos los datos son iguales. Si alguna zona "
                "no puede leerse, indícala como NO VERIFICABLE y no inventes su contenido."
            )
        else:
            guide_title = "Guía de auditoría IA — Parrilla de Vuelos"
            audit_prompt = (
                "Compara la imagen original de vuelos con este Excel. Revisa línea por línea destino, aerolínea, "
                "número de vuelo, apertura, embarque o cierre, STD y PAX. Busca vuelos omitidos, añadidos, "
                "duplicados, desplazados o truncados. Comprueba la primera fila, la última y el total. STD debe "
                "proceder de STD y PAX de WEBS, nunca de BAGS. Enumera todas las diferencias indicando el valor "
                "original y el extraído. Solo concluye que coinciden si no falta ni sobra ningún vuelo. Si una "
                "zona no puede leerse, indícala como NO VERIFICABLE y no inventes su contenido."
            )
        guide.merge_cells("A1:F1")
        guide["A1"] = guide_title
        guide["A1"].fill = blue_fill
        guide["A1"].font = title_font
        guide["A1"].alignment = Alignment(horizontal="center", vertical="center")
        guide.row_dimensions[1].height = 26
        guide.merge_cells("A3:F3")
        guide["A3"] = "Adjunta a la IA la imagen original y este archivo Excel. Copia y pega el siguiente prompt:"
        guide["A3"].font = Font(bold=True, color="1F2937")
        guide["A3"].alignment = Alignment(wrap_text=True, vertical="center")
        guide.merge_cells("A5:F15")
        guide["A5"] = audit_prompt
        guide["A5"].fill = body_fill
        guide["A5"].font = Font(color="111827", size=11)
        guide["A5"].alignment = Alignment(wrap_text=True, vertical="top")
        guide["A5"].border = Border(left=thin_gray, right=thin_gray, top=thin_gray, bottom=thin_gray)
        for column in range(1, 7):
            guide.column_dimensions[get_column_letter(column)].width = 16
        guide.row_dimensions[5].height = 180
        guide.sheet_view.showGridLines = False
        guide.page_setup.paperSize = "9"  # A4
        guide.page_setup.orientation = "portrait"
        guide.page_setup.fitToWidth = 1
        guide.page_setup.fitToHeight = 1
        guide.sheet_properties.pageSetUpPr.fitToPage = True
        guide.print_area = "A1:F15"

        safe_date = re.sub(r"[^0-9A-Za-z_-]+", "-", document_date).strip("-") or "sin-fecha"
        filename = f"{filename_prefix}_{safe_date}.xlsx"
        output = io.BytesIO()
        wb.save(output)
        output.seek(0)
        headers_response = {
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Access-Control-Expose-Headers": "Content-Disposition",
        }
        return StreamingResponse(
            output,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers=headers_response,
        )
    except HTTPException:
        raise
    except Exception as error:
        print(f"Error exportando Excel: {error}")
        raise HTTPException(status_code=500, detail="No se pudo generar el archivo Excel.")


@app.post("/export-parrilla-xlsx")
def export_parrilla_xlsx(payload: Dict[str, Any] = Body(...)):
    """Exporta la parrilla de embarques (vista vertical u horizontal) a un .xlsx real."""
    try:
        import openpyxl
        from openpyxl.styles import Alignment, Font, PatternFill
        from openpyxl.utils import get_column_letter

        cabecera = payload.get("cabecera") or []
        filas = payload.get("filas") or []
        if not isinstance(cabecera, list) or not cabecera or not isinstance(filas, list) or not filas:
            raise HTTPException(status_code=400, detail="No hay datos de la parrilla para descargar.")

        vista = str(payload.get("vista") or "vertical").lower().strip()
        if vista not in {"vertical", "horizontal", "descansos", "embarques"}:
            vista = "vertical"
        fecha = re.sub(r"[^0-9A-Za-z_-]+", "-", str(payload.get("fecha") or "")).strip("-") or "sin-fecha"
        prefijo = "informes" if vista in {"descansos", "embarques"} else "parrilla"
        filename = f"{prefijo}_{vista}_{fecha}.xlsx"

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Parrilla"
        fill_cabecera = PatternFill("solid", fgColor="1F2937")
        font_cabecera = Font(color="FFFFFF", bold=True, size=10)
        fill_corte = PatternFill("solid", fgColor="FFF3D6")
        for c, texto in enumerate(cabecera, 1):
            celda = ws.cell(row=1, column=c, value=str(texto))
            celda.fill = fill_cabecera
            celda.font = font_cabecera
            celda.alignment = Alignment(horizontal="center", vertical="center")
        if vista in {"descansos", "embarques"}:
            # v8.5: los informes se imprimen en DOS columnas A4 (letra 9 y
            # ajuste al ancho) → la mitad de hojas y sin páginas en blanco.
            from openpyxl.worksheet.properties import PageSetupProperties
            lineas = [("" if not isinstance(f, list) or not f or f[0] is None else str(f[0])) for f in filas]
            fuente_informe = Font(size=10)
            fuente_nombre = Font(size=10, bold=True)
            # v9.1: la línea «Con …» de cada agente (Embarques) va en cursiva
            fuente_con = Font(size=10, italic=True)

            def _linea_informe(celda, linea, es_cabecera):
                # v9.1: cabecera en negrita, «Con …» en cursiva (y con ajuste
                # de texto por si la lista de compañeros es larga), resto normal
                if es_cabecera:
                    celda.font = fuente_nombre
                elif linea.lstrip().startswith(("Con ", "Siempre con ")):
                    celda.font = fuente_con
                    celda.alignment = Alignment(wrap_text=True, vertical="top")
                else:
                    celda.font = fuente_informe

            # v8.7: cabeceras de agente en NEGRITA — «NOMBRE [ROL] (…» en
            # Descansos (columna 0) y «  NOMBRE  HH:MM–…» en Listado de
            # embarques (indentación de exactamente 2 espacios)
            def es_nombre(linea):
                t = linea.strip()
                if not t or linea.startswith('    '):
                    return False
                if linea[0] != ' ' and re.match(r'^[A-ZÁÉÍÓÚÑÜ0-9][^\[]*\s\[\w{2,}\]\s*\(', t):
                    return True
                if linea.startswith('  ') and not linea.startswith('   ') and re.match(r'^[A-ZÁÉÍÓÚÑÜ0-9].*?\d{2}:\d{2}', t):
                    return True
                return False

            # v8.18: ALINEACIÓN POR BLOQUES (como en la pestaña) — el cliente
            # envía «pre» (líneas a ancho completo: resumen, títulos ▶/grupos)
            # y «bloques» (cabecera del agente + su información). Los bloques
            # se aparean: 1º izquierda, 2º derecha EN LA MISMA FILA, y la
            # pareja siguiente empieza debajo del bloque más alto de la
            # anterior → los nombres SIEMPRE a la misma altura. Sin bloques
            # (payload antiguo) se mantiene el zigzag línea a línea de la 8.7.
            pre = [str(x) for x in (payload.get("pre") or [])]
            bloques = [[str(x) for x in b] for b in (payload.get("bloques") or []) if isinstance(b, list) and b]
            if bloques:
                r = 2
                for linea in pre:
                    if linea.strip():
                        ws.cell(row=r, column=1, value=linea).font = fuente_informe
                    r += 1
                if pre:
                    r += 1
                i = 0
                while i < len(bloques):
                    izq = bloques[i]
                    der = bloques[i + 1] if i + 1 < len(bloques) else None
                    fila_ini = r
                    for j, linea in enumerate(izq):
                        if linea.strip():
                            _linea_informe(ws.cell(row=fila_ini + j, column=1, value=linea), linea, j == 0)
                    if der:
                        for j, linea in enumerate(der):
                            if linea.strip():
                                _linea_informe(ws.cell(row=fila_ini + j, column=3, value=linea), linea, j == 0)
                    r = fila_ini + max(len(izq), len(der) if der else 0) + 1
                    i += 2
            else:
                # v8.7: lectura en ZIGZAG (retrocompatibilidad)
                for i, linea in enumerate(lineas):
                    if linea.strip():
                        celda = ws.cell(row=2 + i // 2, column=1 if i % 2 == 0 else 3, value=linea)
                        celda.font = fuente_nombre if es_nombre(linea) else fuente_informe
            # v9.1: en Embarques las columnas pasan de 62 a 48 — las líneas son
            # más cortas (el rótulo va con el nombre y los «con …» en su propia
            # línea) y así A+B+C caben al 100% en una A4 vertical sin encoger
            ancho_informe = 48 if vista == "embarques" else 62
            ws.column_dimensions["A"].width = ancho_informe
            ws.column_dimensions["B"].width = 2
            ws.column_dimensions["C"].width = ancho_informe
            ws.page_setup.orientation = "portrait"
            ws.page_setup.fitToWidth = 1
            ws.page_setup.fitToHeight = 0
            ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
            # v9.1: IMPRESIÓN CENTRADA — la división entre las dos columnas
            # cae en el MEDIO del papel; papel A4 explícito, área acotada a lo
            # escrito y márgenes simétricos
            ws.print_options.horizontalCentered = True
            ws.page_setup.paperSize = 9  # A4
            ws.print_area = f"A1:C{ws.max_row + 1}"
            from openpyxl.worksheet.page import PageMargins
            ws.page_margins = PageMargins(left=0.4, right=0.4, top=0.6, bottom=0.6)
        else:
            for r, fila in enumerate(filas, 2):
                if not isinstance(fila, list):
                    continue
                for c, valor in enumerate(fila, 1):
                    if valor is None or valor == "":
                        continue
                    celda = ws.cell(row=r, column=c, value=valor)
                    if vista == "vertical" and c in (2, 3):
                        celda.font = Font(bold=True)
                    elif vista == "horizontal":
                        # v9.2: letra normal Calibri 10 (la 9 de la 8.18 se
                        # quedaba pequeña; el escalado de impresión es aparte)
                        celda.font = Font(size=10)
        es_informe = vista in {"descansos", "embarques"}
        for par in ([] if es_informe else (payload.get("resaltados") or [])):
            try:
                celda = ws.cell(row=int(par[0]), column=int(par[1]))
                celda.fill = fill_corte
                if celda.value not in (None, ""):
                    celda.font = Font(bold=True)
            except Exception:
                pass
        for i, ancho in enumerate([] if es_informe else (payload.get("anchos") or []), 1):
            try:
                if ancho:
                    ws.column_dimensions[get_column_letter(i)].width = float(ancho)
            except Exception:
                pass
        congelar = "" if es_informe else str(payload.get("congelar") or "").strip()
        if re.fullmatch(r"[A-Z]{1,3}[0-9]+", congelar):
            ws.freeze_panes = congelar

        # v8.18: IMPRESIÓN A4 — vertical en retrato y horizontal en apaisado,
        # ambos ajustados al ancho de una página; la columna de agentes de la
        # horizontal (B) se dimensiona justo para el nombre más largo
        from openpyxl.worksheet.properties import PageSetupProperties
        # v9.2: alto LIBRE (32767) — con 0, LibreOffice aplastaba toda la
        # parrilla horizontal en UNA hoja diminuta. Ahora: vertical 1 hoja de
        # ancho; horizontal MÁXIMO 2 hojas de ancho (la letra que resulte se
        # evalúa con esa regla) y hacia abajo las páginas que hagan falta.
        if vista == "vertical":
            ws.page_setup.orientation = "portrait"
            ws.page_setup.fitToWidth = 1
            ws.page_setup.fitToHeight = 32767
            ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
            ws.print_title_rows = "1:1"
        elif vista == "horizontal":
            ws.page_setup.orientation = "landscape"
            # v9.4 (petición usuaria): la ALTURA manda — la parrilla completa
            # cabe de margen superior a margen inferior en UNA página y el
            # ANCHO sale en las hojas que hagan falta (~4 con un día real).
            # La escala resultante la fija la altura (~60-65%), con la letra
            # mucho más legible que aplastando todo a lo ancho. fitToWidth=0
            # significa "sin límite de páginas de ancho" en el estándar xlsx.
            ws.page_setup.fitToWidth = 0
            ws.page_setup.fitToHeight = 1
            ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
            ws.print_title_rows = "1:1"
            # la 2ª hoja horizontal repite # y Agente para poder leerla
            ws.print_title_cols = "A:B"
            try:
                max_nombre = max((len(str(f[1])) for f in filas
                                  if isinstance(f, list) and len(f) > 1 and f[1] not in (None, "")),
                                 default=10)
                ws.column_dimensions["B"].width = max(10, min(30, max_nombre + 2))
            except Exception:
                pass

        # v9.2: CUADRÍCULA IMPRESA — líneas finas en todas las celdas del
        # área (horizontales y verticales) para que la parrilla se lea bien
        # en papel (petición para vertical y horizontal)
        if vista in {"vertical", "horizontal"}:
            from openpyxl.styles import Border, Side
            fino = Side(style="thin", color="FF666666")
            cuadricula = Border(left=fino, right=fino, top=fino, bottom=fino)
            max_col = max((len(f) for f in filas if isinstance(f, list)), default=0)
            for rr in range(1, ws.max_row + 1):
                for cc in range(1, max_col + 1):
                    ws.cell(row=rr, column=cc).border = cuadricula

        output = io.BytesIO()
        wb.save(output)
        output.seek(0)
        return StreamingResponse(
            output,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Access-Control-Expose-Headers": "Content-Disposition",
            },
        )
    except HTTPException:
        raise
    except Exception as error:
        print(f"Error exportando parrilla: {error}")
        raise HTTPException(status_code=500, detail="No se pudo generar el archivo Excel.")


def _normalizar_hhmm(valor: Any) -> Optional[str]:
    """v14: normaliza una hora HH:MM; None si es inválida o ilegible."""
    m = re.match(r"^\s*(\d{1,2}):(\d{2})\s*$", str(valor or ""))
    if not m:
        return None
    h, mi = int(m.group(1)), int(m.group(2))
    if h > 23 or mi > 59:
        return None
    return f"{h:02d}:{mi:02d}"


def sorted_flight_items(data: Any) -> list:
    """v15: vuelos combinados (mañana+tarde) en el orden del papel — la
    columna Nº de fila — cuando todas las filas la traen. Los cubos del
    modelo pueden llegar en cualquier orden (páginas invertidas); el
    orden real lo marca la primera columna del documento. Sin filas,
    se conserva el orden de llegada."""
    items = [
        item for item in ((data or {}).get("manana") or []) + ((data or {}).get("tarde") or [])
        if isinstance(item, dict)
        and (
            str(item.get("tipo_elemento") or "").lower().strip() == "vuelo"
            or "std" in item
            or "numero_vuelo" in item
        )
    ]
    filas = [item.get("fila") for item in items]
    if items and all(f is not None and str(f) != "" for f in filas):
        try:
            items = sorted(items, key=lambda it: int(it.get("fila")))
        except (TypeError, ValueError):
            pass
    return items


def collect_flight_order_issues(data: Any) -> list:
    """v14: la parrilla se ordena de primero a último del día, así que el STD
    de cada fila nunca puede ser MENOR que el STD de la fila anterior (igual
    sí: puede haber vuelos a la misma hora). Devuelve las filas que incumplen
    la regla (índice 0-based sobre el orden del papel)."""
    issues = []
    prev_min = None
    prev_std = ""
    prev_vuelo = ""
    prev_idx = None
    if not isinstance(data, dict):
        return issues
    flight_items = sorted_flight_items(data)
    for index, item in enumerate(flight_items):
        std_norm = _normalizar_hhmm(item.get("std"))
        if std_norm is None:
            continue
        std_min = int(std_norm[:2]) * 60 + int(std_norm[3:])
        if prev_min is not None and std_min < prev_min:
            issues.append({
                "indice": index,
                "destino": str(item.get("destino") or ""),
                "numero_vuelo": str(item.get("numero_vuelo") or ""),
                "std": std_norm,
                "indice_anterior": prev_idx,
                "vuelo_anterior": prev_vuelo,
                "std_anterior": prev_std,
            })
        prev_min = std_min
        prev_std = std_norm
        prev_vuelo = str(item.get("numero_vuelo") or "")
        prev_idx = index
    return issues


FLIGHT_VERIFICATION_SYSTEM_PROMPT = """
Eres un verificador visual especializado exclusivamente en parrillas de vuelos aeroportuarios.
Recibirás ampliaciones de la misma parrilla y una lista numerada procedente de una primera extracción.
Las imágenes son vistas complementarias del mismo documento: tabla completa, mitad superior ampliada y mitad inferior ampliada.

ESTRUCTURA DEL DOCUMENTO
- Columnas: DESTINO, VUELO (código + dígitos), OPEN/APERTURA, CP/CIERRE, EMBARQUE (puede estar vacío), PRE-Q, STD, WEBS/PAX, BAGS, PB, GATE.
- En páginas de continuación sin cabeceras, las columnas siguen exactamente el mismo orden.
- La hora STD es la columna inmediatamente ANTERIOR a la columna WEBS/PAX; PRE-Q es la anterior a STD.
- La parrilla está ordenada de primero a último del día: el STD de cada fila es mayor o igual que el STD de la fila anterior, nunca menor.

TAREA
- Revisa visualmente, una por una, TODOS los vuelos de la lista.
- Revisa primero y con máxima atención los vuelos cuyo campo alertas no esté vacío.
- Una alerta matemática no confirma el valor correcto: vuelve a leer los dígitos en la imagen.
- Compara exclusivamente std_actual y pax_actual con la columna STD y la columna WEBS/PAX de la imagen.
- Presta especial atención a los dígitos de las horas.
- No cambies destino, aerolínea ni número de vuelo.
- Conserva los valores actuales salvo que la diferencia sea claramente visible.

Devuelve exclusivamente este JSON:
{
  "total_revisados": 0,
  "correcciones": [
    {
      "indice": 0,
      "destino": "GOT",
      "vuelo": "FR91",
      "std_actual": "14:55",
      "std_corregido": "15:45",
      "pax_actual": 201,
      "pax_corregido": 201,
      "confianza": "alta"
    }
  ]
}

REGLAS
- total_revisados debe coincidir con el número total de vuelos recibidos.
- Devuelve únicamente discrepancias claras.
- Usa confianza="alta" solo cuando los dígitos sean claramente legibles.
- Si no hay discrepancias, devuelve correcciones=[] con el total revisado.
""".strip()


@app.post("/extract")
async def extract_data(
    model: Optional[str] = "gpt-5.6-luna",
    document_type: str = Query("all", alias="type"),
    files: Optional[List[UploadFile]] = File(None),
    texto: Optional[str] = Form(None),
    authorization: Optional[str] = Header(None),
):
    """Extrae turnos o vuelos mediante visión IA."""
    request_started = time.monotonic()
    document_type = (document_type or "all").lower().strip()
    if document_type not in {"agents", "flights", "all"}:
        raise HTTPException(
            status_code=422,
            detail="El parámetro type debe ser 'agents', 'flights' o 'all'.",
        )

    # v8.0: la tabla pegada desde Excel viaja como TEXTO de las celdas
    # (lectura directa, sin OCR ni visión, sin límite de tamaño de imagen).
    texto_portapapeles = (texto or "").strip()
    if not files and not texto_portapapeles:
        raise HTTPException(
            status_code=400,
            detail="No se han recibido archivos ni tabla pegada.",
        )
    if texto_portapapeles:
        files = []  # el texto manda: se ignora cualquier imagen adjunta

    selected_model = (model or "gpt-5.6-luna").strip()
    is_deepseek = selected_model == "deepseek-v4-flash-vision-exp"
    provider = "deepseek" if is_deepseek else "openai"
    api_key_name = "DEEPSEEK_API_KEY" if is_deepseek else "OPENAI_API_KEY"
    api_key = os.environ.get(api_key_name)
    if not api_key:
        provider_label = "DeepSeek" if is_deepseek else "OpenAI"
        return {
            "success": False,
            "is_real_ai": False,
            "message": (
                f"{provider_label} no está configurado en el servidor. "
                f"Añade {api_key_name} en las variables de entorno de Render."
            ),
            "provider": provider,
            "thinking_mode": "disabled" if is_deepseek else "high",
            "requested_model": selected_model,
            "date": "Fecha no detectada",
            "agents": [],
            "flights": [],
        }

    try:
        import openpyxl
        import pypdf
        from PIL import Image, ImageEnhance, ImageFilter, ImageOps
        from openai import OpenAI
        
        # La extracción completa debe finalizar antes del límite de tres minutos y medio del navegador.
        # Desactivamos los reintentos internos del SDK para evitar esperas ocultas.
        client_options = {
            "api_key": api_key,
            "timeout": 120.0,
            "max_retries": 0,
        }
        if is_deepseek:
            client_options["base_url"] = "https://api.deepseek.com"
        client = OpenAI(**client_options)

        user_content_blocks = []
        text_payloads = []
        if texto_portapapeles:
            text_payloads.append(
                "--- CONTENIDO PEGADO (tabla de Excel) ---\n" + texto_portapapeles + "\n"
            )
        verification_image_blocks = []

        def build_verification_image_block(crop, target_width: int):
            """Amplía y mejora un recorte para la segunda lectura de horarios."""
            gray = ImageOps.grayscale(crop)
            enhanced = ImageOps.autocontrast(gray, cutoff=1)
            enhanced = ImageEnhance.Contrast(enhanced).enhance(1.25)
            enhanced = ImageEnhance.Sharpness(enhanced).enhance(2.0)

            width, height = enhanced.size
            scale = min(
                4.0,
                target_width / max(width, 1),
                3000 / max(height, 1),
            )
            if scale > 1.0:
                enhanced = enhanced.resize(
                    (int(width * scale), int(height * scale)),
                    Image.Resampling.LANCZOS,
                )
            enhanced = enhanced.filter(ImageFilter.SHARPEN).convert("RGB")

            buffer = io.BytesIO()
            enhanced.save(buffer, format="JPEG", quality=92, optimize=True)
            encoded = base64.b64encode(buffer.getvalue()).decode("utf-8")
            image_payload = {"url": f"data:image/jpeg;base64,{encoded}"}
            if not is_deepseek:
                image_payload["detail"] = "high"
            return {
                "type": "image_url",
                "image_url": image_payload,
            }

        for file in files:
            filename_lower = file.filename.lower()
            content = await file.read()
            
            # --- CASO 1: EXCEL (.xlsx, .xls) ---
            if filename_lower.endswith(('.xlsx', '.xls')):
                try:
                    excel_file = io.BytesIO(content)
                    wb = openpyxl.load_workbook(excel_file, data_only=True)
                    
                    sheet_texts = []
                    for sheet_name in wb.sheetnames:
                        ws = wb[sheet_name]
                        rows_str = []
                        for row in ws.iter_rows(values_only=True):
                            row_str = " | ".join(str(val).strip() if val is not None else "" for val in row)
                            if row_str.replace(" |", "").strip():
                                rows_str.append(row_str)
                        
                        sheet_texts.append(f"### Hoja: {sheet_name}\n" + "\n".join(rows_str))
                    
                    excel_text = "\n\n".join(sheet_texts)
                    text_payloads.append(f"--- CONTENIDO EXCEL ({file.filename}) ---\n{excel_text}\n")
                except Exception as excel_err:
                    print(f"Error leyendo Excel {file.filename}: {excel_err}")
            
            # --- CASO 2: PDF (.pdf) ---
            elif filename_lower.endswith('.pdf'):
                try:
                    pdf_file = io.BytesIO(content)
                    pdf_reader = pypdf.PdfReader(pdf_file)
                    pdf_text_list = []
                    for page_idx, page in enumerate(pdf_reader.pages):
                        txt = page.extract_text()
                        if txt:
                            pdf_text_list.append(f"--- Página {page_idx + 1} ---\n{txt}")
                    
                    pdf_text = "\n\n".join(pdf_text_list)
                    text_payloads.append(f"--- CONTENIDO PDF ({file.filename}) ---\n{pdf_text}\n")
                except Exception as pdf_err:
                    print(f"Error leyendo PDF {file.filename}: {pdf_err}")
            
            # --- CASO 3: IMÁGENES ---
            else:
                try:
                    base64_image = base64.b64encode(content).decode('utf-8')
                    mime_type = "image/png"
                    if filename_lower.endswith(('.jpg', '.jpeg')):
                        mime_type = "image/jpeg"
                    elif filename_lower.endswith('.gif'):
                        mime_type = "image/gif"
                    elif filename_lower.endswith('.webp'):
                        mime_type = "image/webp"
                    
                    image_payload = {
                        "url": f"data:{mime_type};base64,{base64_image}"
                    }
                    # OpenAI admite control explícito de detalle en Chat Completions.
                    # DeepSeek Vision recibe la imagen sin ese campo adicional.
                    if not is_deepseek:
                        image_payload["detail"] = (
                            "high" if document_type == "agents" else "auto"
                        )
                    user_content_blocks.append({
                        "type": "image_url",
                        "image_url": image_payload,
                    })

                    # Para la segunda lectura de turnos generamos tres vistas:
                    # tabla completa, mitad de mañana y mitad de tarde.
                    if document_type == "agents":
                        try:
                            source_image = ImageOps.exif_transpose(
                                Image.open(io.BytesIO(content))
                            ).convert("RGB")
                            image_width, image_height = source_image.size
                            table_top = max(0, int(image_height * 0.04))
                            table_bottom = min(image_height, int(image_height * 0.57))
                            table_crop = source_image.crop(
                                (0, table_top, image_width, table_bottom)
                            )
                            overlap = int(image_width * 0.01)
                            middle = image_width // 2
                            morning_crop = source_image.crop(
                                (0, table_top, min(image_width, middle + overlap), table_bottom)
                            )
                            afternoon_crop = source_image.crop(
                                (max(0, middle - overlap), table_top, image_width, table_bottom)
                            )
                            verification_image_blocks.extend([
                                build_verification_image_block(table_crop, 1800),
                                build_verification_image_block(morning_crop, 1500),
                                build_verification_image_block(afternoon_crop, 1500),
                            ])
                        except Exception as crop_error:
                            print(
                                f"No se pudieron generar ampliaciones de {file.filename}: "
                                f"{crop_error}"
                            )
                    elif document_type == "flights":
                        # v14: vistas ampliadas de la parrilla para la segunda
                        # lectura de STD/PAX: tabla completa, mitad superior y
                        # mitad inferior (la parrilla es una tabla vertical).
                        try:
                            source_image = ImageOps.exif_transpose(
                                Image.open(io.BytesIO(content))
                            ).convert("RGB")
                            image_width, image_height = source_image.size
                            table_top = max(0, int(image_height * 0.04))
                            table_bottom = min(image_height, int(image_height * 0.98))
                            table_crop = source_image.crop(
                                (0, table_top, image_width, table_bottom)
                            )
                            overlap = int(image_height * 0.02)
                            middle = image_height // 2
                            top_crop = source_image.crop(
                                (0, table_top, image_width, min(image_height, middle + overlap))
                            )
                            bottom_crop = source_image.crop(
                                (0, max(0, middle - overlap), image_width, table_bottom)
                            )
                            verification_image_blocks.extend([
                                build_verification_image_block(table_crop, 1800),
                                build_verification_image_block(top_crop, 1500),
                                build_verification_image_block(bottom_crop, 1500),
                            ])
                        except Exception as crop_error:
                            print(
                                f"No se pudieron generar ampliaciones de {file.filename}: "
                                f"{crop_error}"
                            )
                except Exception as img_err:
                    print(f"Error cargando imagen {file.filename}: {img_err}")

        # La interfaz ya informa de qué botón procede el archivo. No pedimos al
        # modelo que mezcle turnos y vuelos cuando el tipo es conocido.
        if document_type == "agents":
            task_instruction = (
                "Extrae exclusivamente los turnos situados dentro de la tabla principal. "
                "Ignora fechas y cualquier lista de nombres, horarios o tareas situada fuera de la tabla. "
                "Devuelve un solo objeto por persona siguiendo el esquema JSON solicitado."
            )
        elif document_type == "flights":
            task_instruction = (
                "Extrae exclusivamente la parrilla de vuelos. Ignora cualquier fecha "
                "y sigue el esquema JSON solicitado."
            )
        else:
            task_instruction = (
                "Extrae la fecha, los agentes y los vuelos siguiendo el esquema JSON solicitado."
            )

        user_content_blocks.append({
            "type": "text",
            "text": task_instruction,
        })

        if text_payloads:
            combined_text = "\n".join(text_payloads)
            user_content_blocks.append({
                "type": "text",
                "text": (
                    "Aquí tienes el contenido de texto extraído directamente del archivo Excel/PDF cargado.\n"
                    f"Tarea: {task_instruction}\n\n"
                    f"{combined_text}"
                ),
            })

        system_prompt = (
            "Eres un sistema especializado en la extracción documental de máxima precisión.\n"
            "Tu única función es extraer literalmente todo el contenido visible de la imagen.\n"
            "La imagen puede contener tablas, texto impreso, texto manuscrito, sellos, firmas, columnas, encabezados y anotaciones.\n"
            "Debes analizar la imagen varias veces antes de generar la respuesta.\n\n"
            "Normas obligatorias:\n"
            "- No resumas el contenido.\n"
            "- No traduzcas el texto.\n"
            "- No interpretes el significado.\n"
            "- No corrijas errores ortográficos.\n"
            "- No inventes información.\n"
            "- No completes información que no sea visible.\n"
            "- Conserva exactamente las mayúsculas, las minúsculas, los acentos, la puntuación y el orden del documento.\n"
            "- Si existe alguna duda sobre un valor, indícalo con el prefijo «INCERTIDUMBRE:».\n"
            "- Comprueba varias veces el resultado antes de devolver la respuesta.\n"
            "- Comprueba que todas las filas de la tabla se hayan extraído correctamente.\n"
            "- Comprueba que no existan nombres sin horarios.\n"
            "- Comprueba que no existan horarios sin nombres.\n"
            "- Comprueba que el número de elementos extraídos coincida con el número de elementos visibles.\n"
            "- Si la imagen contiene varias tablas, extrae cada una por separado.\n"
            "- Si la imagen contiene una estructura de filas y columnas, respétala.\n"
            "- Si una línea aparece cortada, extrae únicamente la parte visible.\n"
            "- Si el texto está parcialmente oculto, indica que es ilegible.\n"
            "- Nunca omitas información.\n\n"
            "Proceso interno obligatorio:\n"
            "1. Analiza la imagen completa.\n"
            "2. Analiza la parte superior.\n"
            "3. Analiza la parte central.\n"
            "4. Analiza la parte inferior.\n"
            "5. Analiza la columna izquierda.\n"
            "6. Analiza la columna derecha.\n"
            "7. Compara todos los resultados.\n"
            "8. Corrige posibles errores.\n"
            "9. Genera la respuesta final.\n\n"
            "Devuelve exclusivamente un objeto JSON.\n"
            "La estructura debe ser la siguiente:\n"
            "{\n"
            "  \"fecha\": \"DOMINGO 21 JUNIO\",\n"
            "  \"titulo\": \"AZUL HANDLING\",\n"
            "  \"observaciones\": \"\",\n"
            "  \"manana\": [\n"
            "    {\"tipo_elemento\": \"agente\", \"nombre\": \"CARO\", \"horario\": \"04:15-14:15\", \"rol\": \"DSM\"}\n"
            "  ],\n"
            "  \"tarde\": [\n"
            "    {\"tipo_elemento\": \"agente\", \"nombre\": \"SERGIO\", \"horario\": \"14:00-00:00\", \"rol\": \"DSM\"}\n"
            "  ]\n"
            "}\n\n"
            "### REGLAS DE ESTRUCTURA INTERNA PARA LOS ELEMENTOS EN \"manana\" y \"tarde\":\n"
            "1. Para los Turnos de Personal (Horarios):\n"
            "- A LA MANO IZQUIERDA de la hoja están los turnos de la MAÑANA (añade a la lista \"manana\"). A LA MANO DERECHA de la TARDE (añade a la lista \"tarde\").\n"
            "- Bloque superior de la columna: turnos administrativos-operativos con el rol en paréntesis, ej: 'AGENTE1 (DSM)' se extrae con nombre 'AGENTE1' y rol 'DSM'. El bloque superior de cada columna tiene exactamente 5 filas impresas (ej: DSM, PSM, OPS, TKT, LL). La quinta fila siempre pertenece al departamento de Llegadas (LL) (ej: 'AGENTE2 (LL) // AGENTE3 (LL)'). Asegúrate de extraer SIEMPRE a estas personas de la 5ª fila como de rol 'LL' y de tipo 'admin' (¡nunca los desplaces al bloque inferior de agentes de pasaje!).\n"
            "- Bloque inferior de la columna: turnos de Pasaje (CSA). Aquí el rol 'CSA' NO aparece escrito (aparece vacío, solo sale el nombre, ej: 'AGENTE4'). Debes extraerlos con rol 'CSA' de forma automática, salvo que lleven restricciones entre paréntesis (ej: 'AGENTE5 (SOMBRA TKT)', que se extrae con rol 'TKT').\n"
            "- Si en una fila hay dos personas separadas por '/' (ej: 'AGENTE6 / AGENTE7 (PSM)' con horarios '02:45-12:45 / 06:45-16:45'), debes crear dos objetos individuales en la lista correspondientemente:\n"
            "  * Uno con nombre 'AGENTE6', horario '02:45-12:45', rol 'PSM'.\n"
            "  * Otro con nombre 'AGENTE7', horario '06:45-16:45', rol 'PSM'.\n"
            "- ¡¡¡REGLA PARA ROLES MIXTOS / RESTRICCIONES HORARIAS EN EL BLOQUE INFERIOR (PASAJE/CSA)!!!:\n"
            "  * Si un agente de pasaje (CSA) tiene una restricción horaria o rol mixto anotado al lado de su nombre entre paréntesis (ej: 'EVA (11:15-15:00 TKD)' o 'EVA (11:15-15:00 TKT)'), debes extraer su rol exactamente como 'CSA (11:15-15:00 TKT)' de forma que la restricción quede incorporada en el campo 'rol' de su JSON, y su nombre sea simplemente 'EVA'. Nunca unas la restricción al nombre del agente (el nombre debe quedar limpio, ej: 'EVA').\n"
            "- ¡¡¡REGLA DE ORO PARA TURNOS PARTIDOS COMPARTIDOS EN EL BLOQUE INFERIOR (PASAJE) (ej: 'VICTORIA, GUILLE' con '12:30-15:35 // 19:45-21:45')!!!:\n"
            "  * Si varios agentes de pasaje aparecen en la misma fila separados por comas o barras (ej: 'VICTORIA, GUILLE') y tienen un horario con doble barra (ej: '12:30-15:35 // 19:45-21:45'), esto representa un Turno Partido COMPLETO que realizan AMBOS agentes. NO es que uno haga la mañana y el otro la noche. Ambos realizan el horario completo con los dos tramos.\n"
            "  * Por lo tanto, debes extraer cada agente por separado en la lista, pero conservando obligatoriamente el horario completo de los dos tramos para cada uno de ellos (ej: objeto para 'VICTORIA' con horario '12:30-15:35 / 19:45-21:45' y objeto para 'GUILLE' con horario '12:30-15:35 / 19:45-21:45'). Nunca recortes el segundo tramo ni asumas que solo trabaja el primero.\n"
            "\n"
            "2. Para la Parrilla de Vuelos / Embarques:\n"
            "Cada vuelo debe extraerse en este formato dentro de \"manana\" (si es temprano) o \"tarde\" (si es tarde):\n"
            "{\n"
            "  \"tipo_elemento\": \"vuelo\",\n"
            "  \"destino\": \"SNN\",\n"
            "  \"linea_aerea\": \"FR\",\n"
            "  \"numero_vuelo\": \"FR2849\",\n"
            "  \"std\": \"05:45\",\n"
            "  \"pax\": 189\n"
            "}\n"
            "- ¡¡¡EXTRACCIÓN DE PASAJEROS (pax)!!!: Busca en la tabla de vuelos la columna titulada 'WEBS' (que representa la cantidad aproximada de pasajeros facturados) y extrae obligatoriamente ese número como entero en el campo 'pax' (ej: si la columna 'WEBS' dice '189', extrae el número entero 189). Si la columna está vacía, no la encuentras o es ilegible, devuelve null y no inventes ningún valor.\n"
            "- ¡¡¡MUY IMPORTANTE PARA LA HORA DEL VUELO (std)!!!: Extrae estrictamente de la columna o celda 'STD' (ej: '5:45' -> '05:45'). ¡NUNCA extraigas la hora de las columnas 'APERTU'/'OPEN'/'OP', 'CIERRE'/'CLSD'/'CL'/'CP'/'CLOSED'/'CLOSE' ni 'PRE-Q' como 'std' del vuelo! El formato nuevo de la parrilla de vuelos es: DESTINO, VUELO, OPEN, CLSD, EMBARQUE, PRE-Q, STD, WEBS, BAGS (ej: OPEN 3:00, CLSD 5:00, PRE-Q 5:10, STD 6:00 -> el std es '06:00'). Si la columna 'OPEN' dice '2:45' y 'STD' dice '5:45', el std que debes extraer es '05:45'.\n"
            "- ¡¡¡REGLA PARA PÁGINAS DE CONTINUACIÓN (SIN CABECERAS) (ej: filas 41 a 80)!!!:\n"
            "  * Si la imagen cargada empieza directamente con números de fila como 41 o superiores y carece de cabecera impresa arriba, las columnas siguen exactamente la misma estructura de la página 1:\n"
            "    - Columna 1: Número de fila (ej: 41)\n"
            "    - Columna 2: Destino (3 letras, ej: BLQ)\n"
            "    - Columna 3: Código de aerolínea (2 letras, ej: FR)\n"
            "    - Columna 4: Número de vuelo (dígitos, ej: 3913)\n"
            "    - Columna 5: Hora de APERTURA (ej: 11:45)\n"
            "    - Columna 6: Hora de EMBARQUE (suele estar vacía)\n"
            "    - Columna 7: Hora de CIERRE (ej: 14:05)\n"
            "    - Columna 8: Hora de salida STD (ej: 14:45)\n"
            "  * Para el campo 'std' (salida), debes extraer obligatoriamente el valor de la Columna 8 (STD), que en la fila 41 es '14:45' (formato HH:MM: '14:45'), y NUNCA de la Columna 5 (APERTU) que es '11:45'. De igual forma para todas las demás filas de continuación.\n"
            "- 'date' (fecha) debe ser la fecha del documento. PRIORIZA siempre leer cualquier fecha manuscrita con bolígrafo de cualquier tinta o color (azul, negro, rojo, etc.) que aparezca anotada a mano en el papel (ej: '24/06/26' o '21/06/26'). Si no la hay, lee la fecha impresa en la cabecera (ej: 'DOMINGO 21 JUNIO'). Si no encuentras ninguna, pon 'Fecha no detectada' por defecto (¡bajo ningún concepto te inventes una fecha ficticia!).\n"
            "- Si el documento SOLO contiene vuelos, las listas de agentes deben estar vacías, y viceversa. No inventes datos ficticios."
        )

        if document_type == "agents":
            system_prompt = """
Eres un extractor especializado exclusivamente en turnos de personal de handling aeroportuario.
Devuelve únicamente JSON válido, sin Markdown ni explicaciones.

OBJETIVO
Extrae únicamente las personas situadas dentro de la tabla principal de turnos. Ignora cualquier fecha visible; la introducirá manualmente el usuario. Cada persona debe ocupar exactamente un objeto independiente. Nunca coloques dos nombres en el mismo objeto.

ESQUEMA EXACTO
{
  "agentes": [
    {
      "nombre": "MARINA",
      "horario": "04:15-14:15",
      "rol": "DSM",
      "seccion": "oficina",
      "turno": "mañana",
      "personas_en_fila": 1
    }
  ],
  "incertidumbres": []
}

CAMPOS OBLIGATORIOS DE CADA AGENTE
- nombre: una sola persona, sin rol ni restricción entre paréntesis.
- horario: un tramo "HH:MM-HH:MM" o un turno partido "HH:MM-HH:MM / HH:MM-HH:MM".
- rol: rol final de esa persona.
- seccion: exclusivamente "oficina" o "pasaje".
- turno: exclusivamente "mañana" o "tarde".
- personas_en_fila: número total de personas visibles en la fila fuente original. Repite el mismo número en todos los objetos procedentes de esa fila.

ESTRUCTURA DEL DOCUMENTO
1. La columna izquierda corresponde a "mañana" y la derecha a "tarde".
2. En cada columna, el bloque superior, antes de la línea horizontal separadora, es "oficina". Habitualmente contiene cinco filas fuente: DSM, PSM, OPS, TKT/TKD y LL. Todas las personas de estas filas tienen seccion="oficina".
3. El bloque inferior, después de la separadora, es "pasaje". Todas sus personas tienen seccion="pasaje", incluso si una persona lleva un rol explícito como PSM, OPS, TKT o LL.
4. La sección depende de la posición en el documento, no del rol.

UNA PERSONA POR OBJETO
- Si una fila contiene varios nombres, crea un objeto separado para cada nombre.
- Normalmente dos palabras completas representan personas distintas, pero existen nombres compuestos protegidos que pertenecen a UNA sola persona: "MARÍA JOSÉ", "JOSÉ MARÍA" y "JUAN CARLOS", con o sin acentos.
- Dos palabras completas no protegidas, como "TRINI KAREN", representan dos personas distintas aunque el separador sea tenue o se haya perdido.
- Dentro de la columna PERSONAL, cualquiera de estos símbolos separa personas: coma ",", más "+", guion "-", barra "/", doble barra "//" y punto y coma ";".
- Una inicial o abreviatura con punto, ª u º seguida de un nombre completo pertenece a UNA sola persona: "M. JOSÉ", "J. CARLOS", "Mª CARMEN", "M.ª CARMEN", "Mº CARMEN", "M.º CARMEN" y "MA. CARMEN".
- Conserva exactamente el símbolo visible ª u º y conserva el espacio: escribe "M. JOSÉ", nunca "M.JOSÉ"; escribe "Mª CARMEN", nunca "MªCARMEN".
- Un identificador individual puede contener una abreviatura posterior de hasta CUATRO letras, siempre separada por un espacio: "SARA P.", "MARÍA GAR", "PAULA DLR" y "SANDRA CAST.". Nunca unas físicamente las letras.
- Un punto al final de una abreviatura posterior puede cerrar ese identificador: "SANDRA CAST. ANASTASIYA" representa SANDRA CAST. y ANASTASIYA. El punto de una inicial anterior, como "M. JOSÉ", no separa.
- Cuenta las personas de la fila antes de separarlas y guarda ese total en personas_en_fila para cada objeto resultante.
- El campo nombre final nunca puede contener separadores de personas.
- Ejemplo de pasaje: "TRINI, KAREN" con "12:50-16:25 / 19:00-22:30" produce dos objetos, TRINI y KAREN, ambos con el turno partido completo y personas_en_fila=2.
- Ejemplo de inicial abreviada: "CANDELARIA, M. JOSÉ" produce solo dos objetos, CANDELARIA y M. JOSÉ; nunca tres objetos.
- Ejemplo de inicial abreviada: "J. CARLOS, VITO" produce solo dos objetos, J. CARLOS y VITO.
- Ejemplo de nombre compuesto: "SOPHIE, MIRIAM, JOSE MARIA" produce tres objetos: SOPHIE, MIRIAM y JOSE MARIA.
- Ejemplo de nombre compuesto: "JUAN CARLOS / CRISTI" produce dos objetos: JUAN CARLOS y CRISTI.
- Un rol escrito junto a una persona afecta solo a esa persona, no a las demás de la fila.
Ejemplo fuente: "SUSANA, AMINA, EMI (TKD)" con "09:00-16:00".
Resultado: SUSANA=CSA, AMINA=CSA y EMI=TKT; tres objetos separados con el mismo horario.

ASIGNACIÓN DE HORARIOS
- Oficina con UNA sola persona en la fila: puede tener un horario continuo o un turno partido de dos tramos. En ambos casos usa personas_en_fila=1.
- Ejemplo válido de oficina: "07:15-09:00 / 13:00-15:15" con "SANDRA M (LL)" produce un único objeto para SANDRA M, conserva los dos tramos completos y usa personas_en_fila=1.
- Oficina con VARIAS personas en la fila y varios horarios: empareja estrictamente por posición. Primer horario con primera persona, segundo horario con segunda persona. Cada objeto debe indicar el total real en personas_en_fila.
- Ejemplo de oficina con dos personas: "15:00-18:30 / 18:15-02:15" con "PAULA N / MELODIA (LL)" significa PAULA N=15:00-18:30 y MELODIA=18:15-02:15, ambas LL y personas_en_fila=2. Nunca copies los dos horarios a una misma persona.
- Oficina con varias personas y un único horario: repite el horario para cada persona e indica el total en personas_en_fila.
- Pasaje: si varios nombres comparten una fila con un solo horario, repite ese horario para cada persona.
- Pasaje: si el horario tiene dos tramos separados por "/" o "//", es un turno partido completo. Repite los dos tramos completos para cada persona de esa fila.
- REGLA ABSOLUTA DE PASAJE: nunca repartas los tramos de un turno partido entre personas distintas. Todas las personas de esa fila reciben todos los tramos.
- Ejemplo: "11:35-16:05 / 19:45-23:15" con "FRANCESCA, ESPERANZA" produce FRANCESCA con el turno completo y ESPERANZA con el mismo turno completo.
- La jornada principal procede siempre de la celda situada en la columna HORARIOS, a la izquierda de PERSONAL.
- Una hora escrita entre paréntesis junto al nombre es una restricción o rol temporal y nunca sustituye la jornada principal.
- Ejemplo: la celda izquierda "09:00-16:00" y "EMI (11:00-16:00 TKT)" produce horario="09:00-16:00" y rol="CSA (11:00-16:00 TKT)".
- Si una celda de HORARIOS abarca visualmente varias líneas de PERSONAL, repite ese horario principal para todas las personas hasta la siguiente celda horaria visible.
- Usa el orden cronológico de las filas de Pasaje como comprobación: una lectura que rompe la secuencia debe volver a inspeccionarse, pero nunca inventarse.
- Normaliza el separador del turno partido como " / ", sin perder ningún tramo.
- No intercambies horas de filas contiguas y no inventes horarios predeterminados.
- Lee dos veces cada horario, dígito por dígito, antes de asociarlo al nombre.
- En filas con varios horarios, verifica por separado entrada y salida de cada persona; no copies ni completes un horario basándote en la fila vecina.
- Una salida con hora de reloj menor que la entrada significa que el turno termina al día siguiente.
- Ninguna jornada puede superar 10 horas reales de trabajo.
- En turnos partidos, suma únicamente la duración de los tramos trabajados; el descanso intermedio no forma parte de la jornada.
- Si tu primera lectura produce más de 10 horas, vuelve a inspeccionar la celda porque la lectura es incorrecta.

ROLES
- En oficina, el rol administrativo-operativo indicado en una fila se aplica a TODAS las personas de esa fila, aunque el paréntesis solo aparezca junto al último nombre.
- Ejemplo de oficina: "DÉBORA / GASTÓN (PSM)" produce DÉBORA=PSM y GASTÓN=PSM.
- Ejemplo de oficina: "MOI / BEGO (OPS)" produce MOI=OPS y BEGO=OPS.
- Ninguna persona del bloque de oficina puede tener rol CSA.
- En pasaje, usa CSA cuando no haya un rol o restricción explícitos junto a esa persona.
- En pasaje, un rol escrito junto a una persona afecta solamente a esa persona, no a toda la fila.
- Si una persona de pasaje lleva PSM, OPS, TKT o LL entre paréntesis, conserva ese rol para esa persona, pero mantiene seccion="pasaje".
- Convierte silenciosamente TKD a TKT. En el JSON final solo debe aparecer TKT.
- Conserva en el campo rol el texto visible original para estos sinónimos; el backend aplicará internamente su código canónico:
  * DSM: DUTY.
  * PSM: SUPER, SUPERVISION, SUPERVISIÓN.
  * OPS: OPERACIONES.
  * TKT: TICKET, TICKET DESK, VENTAS.
  * LL: LLEGADAS, LOST AND FOUND, LF.
  * FAMI: FAM, FAMILIARIZACION, FAMILIARIZACIÓN.
  * CURSO: RECICLAJE, FORMACION, FORMACIÓN.
  * SICK: BAJA, ENFERMO, ENFERMA, ENFERMEDAD.
  * NUEVO: NEW.
- Si aparece un término no incluido en este catálogo, no deduzcas su significado: consérvalo literalmente para revisión.
- Distingue un rol completo de un rol mixto por la presencia de horas dentro del paréntesis.
- Rol completo sin horas, ejemplo "LAURA G (OPS)": rol="OPS" durante toda la jornada.
- Rol mixto con horas, ejemplo "MÍRIAM (OPS 12:30-17)" y jornada general 10:00-17:00: rol="CSA (12:30-17:00 OPS)".
- Fuera del intervalo mixto la persona conserva su rol base CSA; dentro del intervalo realiza el rol indicado y no está disponible para embarques.
- Reconoce tanto "(OPS 12:30-17)" como "(12:30-17 OPS)".
- Normaliza horas incompletas: "17" se convierte en "17:00".
- Usa siempre el formato canónico "CSA (HH:MM-HH:MM ROL)" para cualquier restricción mixta, incluyendo OPS, TKT, PSM, LL, SICK, CURSO u otros roles visibles.
- Nunca elimines el intervalo de una anotación mixta y nunca conviertas una anotación con horas en un rol completo.
- Deja el nombre limpio, sin el rol ni las horas entre paréntesis.

ALCANCE ESPACIAL OBLIGATORIO
- Extrae nombres, horarios, roles y restricciones EXCLUSIVAMENTE de las celdas situadas dentro de la tabla principal de turnos.
- Ignora cualquier fecha, esté dentro o fuera de la tabla; la introducirá manualmente el usuario.
- Ignora completamente todo el contenido exterior, aunque contenga nombres u horarios.
- Ignora expresamente secciones tituladas AUTO CH-IN MAÑANA, AUTO CH-IN TARDE, AUTO CHECK-IN, CURSO, RECICLAJE, FORMACIÓN, SOMBRA, SHADOW, SHADOWING, FAMI, comentarios, instrucciones y listas auxiliares cuando estén fuera de la tabla.
- Nunca añadas como agentes las personas que aparezcan únicamente en listas situadas debajo, encima o a los lados de la tabla.
- No fusiones información de una lista externa con una persona de la tabla.

ESTADOS Y RESTRICCIONES DENTRO DE LA TABLA
- Si SICK, NUEVO, CURSO, SOMBRA, SHADOW, SHADOWING, FAMI o un rol temporal aparece dentro de la celda de una persona de la tabla, sí debes conservarlo.
- Un estado dentro de la tabla nunca cambia por sí solo la sección física de la persona.
- Si una persona del bloque de oficina está SICK, conserva su departamento base y la sección oficina. Ejemplos: rol="TKT (SICK)", rol="OPS (SICK)" o rol="LL (SICK)".
- Si una persona del bloque de pasaje está SICK, usa seccion="pasaje" y rol="CSA (SICK)".
- Una restricción horaria dentro de la tabla conserva el formato canónico, por ejemplo rol="CSA (04:45-12:45 SHADOWING OPS)".
- OR-Tools aplicará las restricciones utilizando el ID interno, no el nombre visible.

PRECISIÓN Y VALIDACIÓN ANTES DE RESPONDER
- Recorre mañana-oficina, mañana-pasaje, tarde-oficina y tarde-pasaje.
- Cuenta todas las personas visibles dentro de la tabla principal, no solo las filas.
- Comprueba que cada persona tenga un único objeto y su horario correcto.
- Comprueba especialmente caracteres parecidos como I/L, F/P, N/M y nombres con inicial final.
- No omitas las filas de oficina.
- No añadas personas que no sean visibles.
- Si un texto es realmente ilegible, usa "ILEGIBLE" en ese campo y añade una descripción a incertidumbres; nunca sustituyas el dato por un valor inventado.
- No incluyas vuelos, tipo_elemento, títulos, observaciones ni campos distintos de los definidos en el esquema.
""".strip()

        elif document_type == "flights":
            system_prompt = """
Eres un extractor especializado exclusivamente en parrillas de vuelos aeroportuarios.
Devuelve únicamente JSON válido, sin Markdown ni explicaciones.

OBJETIVO
Extrae todos los vuelos visibles, en el mismo orden del documento, sin omitir filas y sin incluir personal.

ESQUEMA EXACTO
{
  "titulo": "PARRILLA DE VUELOS",
  "observaciones": "",
  "manana": [
    {
      "tipo_elemento": "vuelo",
      "fila": 33,
      "destino": "SNN",
      "linea_aerea": "FR",
      "numero_vuelo": "FR2849",
      "std": "05:45",
      "pax": 189
    }
  ],
  "tarde": []
}

REGLAS OBLIGATORIAS
- Crea exactamente un objeto por cada fila de vuelo visible.
- No inventes, resumas, traduzcas ni corrijas los datos del documento.
- No incluyas agentes ni objetos con tipo_elemento distinto de "vuelo".
- Conserva el orden de las filas y combina todas las páginas cargadas.
- Devuelve el número de fila de la primera columna en el campo fila.
- Usa "manana" para STD anterior a 14:00 y "tarde" para STD desde 14:00.

CAMPOS
- fila: número entero de la primera columna (Nº de fila). Consérvalo tal cual: es la clave para ordenar la parrilla del día.
- destino: código IATA visible, normalmente tres letras.
- linea_aerea: código visible de la aerolínea, normalmente dos caracteres.
- numero_vuelo: combina el código de aerolínea y los dígitos cuando aparezcan separados. Ejemplo: FR + 2849 = FR2849.
- std: hora de salida extraída exclusivamente de la columna STD y normalizada como HH:MM.
- pax: entero extraído de la columna WEBS.

STD — REGLA CRÍTICA
- Extrae siempre la hora de la columna STD.
- Nunca utilices APERTU, APERTURA, EMBARQUE o CIERRE como STD.
- Ejemplo: APERTU=02:45, CIERRE=05:05 y STD=05:45 produce std="05:45".
- Normaliza 5:45 como 05:45 sin modificar los minutos.
- La parrilla está ordenada de primero a último del día: el STD de cada fila es mayor o igual que el STD de la fila anterior, nunca menor.
- Si al avanzar filas el STD disminuye, has leído una columna equivocada: la hora STD es la inmediatamente anterior a la columna WEBS/PAX.

PAX / WEBS
- Busca la columna WEBS y usa su valor como pax.
- Si WEBS está vacío, ausente o realmente ilegible, devuelve pax=null.
- Nunca inventes 186 ni ningún otro número de pasajeros.
- No tomes cifras de otras columnas como pasajeros.

DATOS AUSENTES O ILEGIBLES
- Si destino, línea aérea, número de vuelo, STD o PAX no pueden leerse, usa null en ese campo.
- No sustituyas datos ausentes por MAD, FR, FR000, 12:00, 186 ni otros valores plausibles.
- Un dato desconocido debe seguir siendo desconocido para que la interfaz lo marque y permita corregirlo.

PÁGINAS DE CONTINUACIÓN SIN CABECERA
Si una página empieza directamente con filas que continúan la numeración de la hoja anterior (por ejemplo 38 o superiores), las columnas siguen el mismo orden que la primera hoja:
1. Número de fila.
2. Destino.
3. Código de aerolínea.
4. Dígitos del vuelo.
5. OPEN o APERTURA.
6. CP o CIERRE.
7. EMBARQUE, que puede estar vacío.
8. PRE-Q.
9. STD.
10. WEBS, que es el valor de PAX.
11. BAGS, que representa maletas y debe ignorarse.
12. PB.
13. GATE.
- Para std usa siempre la columna 9: la hora inmediatamente ANTERIOR a la columna WEBS/PAX. Nunca la columna 8 PRE-Q ni la columna 6 CIERRE.
- Para pax usa siempre la columna 10 WEBS, nunca la columna 11 BAGS.
- Devuelve la columna 1 (número de fila) en el campo fila.
- Si una fila tiene un STD menor que la fila anterior, has leído mal una columna: vuelve a mirar las columnas 8, 9 y 10.
- Si después de STD aparecen dos números, el primero es WEBS/PAX y el segundo es BAGS.
- Ejemplo fila 41: STD=13:55, WEBS=183 y BAGS=72 produce std="13:55" y pax=183. Nunca uses 72 como pax.

FECHA
- Ignora cualquier fecha visible. La fecha será introducida manualmente por el usuario en AeroShift.

DOCUMENTO INCORRECTO
- Si el archivo no contiene columnas o filas propias de una parrilla de vuelos, devuelve manana=[] y tarde=[].
- Nunca conviertas nombres de personal u horarios laborales en vuelos ficticios.

COMPROBACIÓN FINAL
- Recorre cada página de arriba abajo.
- Comprueba que el número de objetos coincide con el número de filas visibles.
- Verifica de nuevo cada STD contra su columna.
- Verifica que destino, aerolínea, número de vuelo y PAX proceden de la misma fila.
- Devuelve únicamente las claves definidas en el esquema.
""".strip()

        # Se utiliza exclusivamente el modelo elegido en la web. Si falla, el
        # usuario puede reintentarlo manualmente o seleccionar otro modelo.
        # Evitamos una cascada automática que podía superar los siete minutos.
        models_to_try = [selected_model]

        protected_compound_names = {
            "MARIA JOSE",
            "JOSE MARIA",
            "JUAN CARLOS",
        }

        def normalize_name_key(value: str) -> str:
            normalized = unicodedata.normalize("NFD", str(value or "").upper())
            without_accents = "".join(
                char for char in normalized if unicodedata.category(char) != "Mn"
            )
            return re.sub(r"\s+", " ", without_accents).strip()

        def is_protected_compound(value: str) -> bool:
            return normalize_name_key(value) in protected_compound_names

        def is_abbreviated_given_name(token: str) -> bool:
            """Reconoce M., J., Mª, M.ª, Mº, M.º, MA. y variantes equivalentes."""
            value = str(token or "").upper().strip()
            return bool(re.fullmatch(
                r"(?:[A-ZÁÉÍÓÚÜÑ](?:\.|\.?[ªº])|MA\.)",
                value,
            ))

        def split_name_groups(name: str) -> list[str]:
            """
            Separa nombres completos unidos y conserva iniciales o abreviaturas
            de nombre, así como abreviaturas cortas del apellido, con espacios.
            """
            text = re.sub(r"\s+", " ", str(name or "").strip())
            if not text:
                return []

            explicit_parts = [
                part.strip()
                for part in re.split(r"\s*(?:/{1,2}|,|;|\+|-)\s*", text)
                if part.strip()
            ]

            def group_part(part: str) -> list[str]:
                tokens = part.split(" ")
                if len(tokens) <= 1 or is_protected_compound(part):
                    return [part]

                groups = []
                index = 0
                while index < len(tokens):
                    token = tokens[index]

                    # Tras un nombre ya iniciado, una inicial con punto se trata
                    # como abreviatura posterior (SARA P.), no como nuevo nombre.
                    if groups and is_abbreviated_given_name(token):
                        groups[-1].append(token)
                        index += 1
                        continue

                    # Nombres compuestos protegidos, con o sin acentos.
                    if (
                        index + 1 < len(tokens)
                        and is_protected_compound(f"{token} {tokens[index + 1]}")
                    ):
                        group = [token, tokens[index + 1]]
                        index += 2
                        while index < len(tokens):
                            if len(group) > 2 and group[-1].endswith("."):
                                break
                            next_token = tokens[index]
                            next_letters = re.sub(
                                r"[^A-ZÁÉÍÓÚÜÑ]", "", next_token.upper()
                            )
                            if is_abbreviated_given_name(next_token) or len(next_letters) >= 5:
                                break
                            group.append(next_token)
                            index += 1
                        groups.append(group)
                        continue

                    # Una inicial/abreviatura explícita se une al nombre completo siguiente.
                    if is_abbreviated_given_name(token) and index + 1 < len(tokens):
                        group = [token, tokens[index + 1]]
                        index += 2
                        while index < len(tokens):
                            if len(group) > 2 and group[-1].endswith("."):
                                break
                            next_token = tokens[index]
                            next_letters = re.sub(
                                r"[^A-ZÁÉÍÓÚÜÑ]", "", next_token.upper()
                            )
                            if is_abbreviated_given_name(next_token) or len(next_letters) >= 5:
                                break
                            group.append(next_token)
                            index += 1
                        groups.append(group)
                        continue

                    # Un punto tras una abreviatura posterior cierra la persona anterior.
                    if groups and len(groups[-1]) > 1 and groups[-1][-1].endswith("."):
                        groups.append([token])
                        index += 1
                        continue

                    letters = re.sub(r"[^A-ZÁÉÍÓÚÜÑ]", "", token.upper())
                    # Hasta cuatro letras se consideran abreviatura posterior.
                    if not groups or len(letters) >= 5:
                        groups.append([token])
                    else:
                        groups[-1].append(token)
                    index += 1

                return [" ".join(group).strip() for group in groups if group]

            result = []
            for explicit_part in explicit_parts:
                result.extend(group_part(explicit_part))
            return result

        def merge_split_initial_agents(data: Any) -> None:
            """Fusiona iniciales y nombres compuestos separados en objetos consecutivos."""
            if not isinstance(data, dict) or not isinstance(data.get("agentes"), list):
                return
            agents = data["agentes"]
            merged_agents = []
            index = 0
            comparable_fields = ("horario", "rol", "seccion", "turno")

            def same_context(first: dict, second: dict) -> bool:
                return all(
                    str(first.get(field) or "").strip().upper()
                    == str(second.get(field) or "").strip().upper()
                    for field in comparable_fields
                )

            def context_run_info(position: int) -> tuple[int, int]:
                start = position
                end = position + 1
                while (
                    start > 0
                    and isinstance(agents[start - 1], dict)
                    and isinstance(agents[position], dict)
                    and same_context(agents[start - 1], agents[position])
                ):
                    start -= 1
                while (
                    end < len(agents)
                    and isinstance(agents[end], dict)
                    and isinstance(agents[position], dict)
                    and same_context(agents[position], agents[end])
                ):
                    end += 1
                expected = max(
                    int(item.get("personas_en_fila") or 1)
                    for item in agents[start:end]
                    if isinstance(item, dict)
                )
                return end - start, expected

            while index < len(agents):
                current = agents[index]
                if (
                    isinstance(current, dict)
                    and index + 1 < len(agents)
                    and isinstance(agents[index + 1], dict)
                ):
                    following = agents[index + 1]
                    current_name = str(current.get("nombre") or "").strip()
                    following_name = str(following.get("nombre") or "").strip()
                    same = same_context(current, following)
                    initial_pair = is_abbreviated_given_name(current_name)
                    compound_pair = is_protected_compound(
                        f"{current_name} {following_name}"
                    )
                    run_length, expected_people = context_run_info(index)
                    should_merge_compound = compound_pair and run_length > expected_people

                    if same and following_name and (initial_pair or should_merge_compound):
                        combined = dict(current)
                        combined["nombre"] = f"{current_name} {following_name}"
                        combined["personas_en_fila"] = max(
                            int(current.get("personas_en_fila") or 1),
                            int(following.get("personas_en_fila") or 1),
                        )
                        merged_agents.append(combined)
                        index += 2
                        continue

                merged_agents.append(current)
                index += 1

            data["agentes"] = merged_agents

        def expand_merged_passage_names(data: Any) -> None:
            """Separa automáticamente nombres unidos en pasaje y comparte su horario."""
            if not isinstance(data, dict) or not isinstance(data.get("agentes"), list):
                return
            expanded_agents = []
            for agent in data["agentes"]:
                if not isinstance(agent, dict):
                    expanded_agents.append(agent)
                    continue
                groups = split_name_groups(agent.get("nombre"))
                section = str(agent.get("seccion") or "").lower().strip()
                if section == "pasaje" and len(groups) > 1:
                    row_people = max(
                        len(groups),
                        int(agent.get("personas_en_fila") or 1),
                    )
                    for group_name in groups:
                        separated_agent = dict(agent)
                        separated_agent["nombre"] = group_name
                        separated_agent["personas_en_fila"] = row_people
                        expanded_agents.append(separated_agent)
                else:
                    expanded_agents.append(agent)
            data["agentes"] = expanded_agents

        def repair_office_positional_schedules(data: Any) -> list[dict]:
            """
            Corrige un caso inequívoco: varias personas de oficina recibieron
            el mismo horario compuesto y cada tramo corresponde por posición.
            """
            if not isinstance(data, dict) or not isinstance(data.get("agentes"), list):
                return []
            agents = data["agentes"]
            repairs = []
            index = 0

            while index < len(agents):
                agent = agents[index]
                if not isinstance(agent, dict):
                    index += 1
                    continue
                try:
                    row_people = int(agent.get("personas_en_fila") or 1)
                except (TypeError, ValueError):
                    row_people = 1

                if agent.get("seccion") == "oficina" and row_people > 1:
                    group = agents[index:index + row_people]
                    valid_group = (
                        len(group) == row_people
                        and all(
                            isinstance(item, dict)
                            and item.get("seccion") == "oficina"
                            and item.get("turno") == agent.get("turno")
                            and int(item.get("personas_en_fila") or 1) == row_people
                            for item in group
                        )
                    )
                    if valid_group:
                        schedules = [str(item.get("horario") or "").strip() for item in group]
                        if len(set(schedules)) == 1:
                            combined = schedules[0].replace("//", "/").replace("–", "-").replace("—", "-")
                            segments = [segment.strip() for segment in combined.split("/") if segment.strip()]
                            if len(segments) == row_people:
                                normalized_segments = []
                                try:
                                    for segment in segments:
                                        normalized, minutes = normalize_and_measure_schedule(segment)
                                        if " / " in normalized or minutes is None or minutes > 600:
                                            raise ValueError("Tramo individual inválido")
                                        normalized_segments.append(normalized)
                                except Exception:
                                    normalized_segments = []

                                if len(normalized_segments) == row_people:
                                    for offset, item in enumerate(group):
                                        previous = item["horario"]
                                        corrected = normalized_segments[offset]
                                        item["horario"] = corrected
                                        repairs.append({
                                            "indice": index + offset,
                                            "nombre": str(item.get("nombre") or ""),
                                            "horario_antes": previous,
                                            "horario_despues": corrected,
                                            "motivo": "Horario de oficina asignado por posición",
                                        })
                                    index += row_people
                                    continue
                index += 1

            return repairs

        def validate_turns_json(data: Any) -> list[dict]:
            """
            Valida la estructura y anota problemas recuperables por agente.
            Solo los errores estructurales impiden continuar la extracción.
            """
            if not isinstance(data, dict):
                raise ValueError("La respuesta de turnos no es un objeto JSON.")
            agents = data.get("agentes")
            if not isinstance(agents, list) or not agents:
                raise ValueError(
                    "DOCUMENT_TYPE_MISMATCH: el archivo no contiene turnos de personal."
                )

            allowed_sections = {"oficina", "pasaje"}
            allowed_shifts = {"mañana", "tarde"}
            required_fields = {
                "nombre", "horario", "rol", "seccion", "turno", "personas_en_fila"
            }
            issues = []

            for index, agent in enumerate(agents):
                if not isinstance(agent, dict):
                    raise ValueError(f"El agente {index + 1} no es un objeto JSON.")
                missing = required_fields - set(agent)
                if missing:
                    raise ValueError(
                        f"Al agente {index + 1} le faltan campos: {sorted(missing)}."
                    )

                name = str(agent.get("nombre") or "").strip()
                if not name:
                    raise ValueError(f"El agente {index + 1} no tiene nombre.")
                name_groups = split_name_groups(name)
                try:
                    people_in_source_row = int(agent.get("personas_en_fila"))
                except (TypeError, ValueError):
                    raise ValueError(
                        f"personas_en_fila inválido en el agente {index + 1}."
                    )
                if people_in_source_row < 1 or people_in_source_row > 50:
                    raise ValueError(
                        f"personas_en_fila fuera de rango en el agente {index + 1}."
                    )
                agent["personas_en_fila"] = people_in_source_row

                agent_errors = []
                agent["_validation_errors"] = agent_errors

                def add_issue(field: str, message: str) -> None:
                    agent_errors.append(message)
                    issues.append({
                        "indice": index,
                        "nombre": name,
                        "campo": field,
                        "mensaje": message,
                    })

                schedule = str(agent.get("horario") or "").strip()
                if not schedule:
                    normalized_schedule = "ILEGIBLE"
                    work_minutes = None
                    add_issue("horario", "Horario vacío o ilegible.")
                else:
                    try:
                        normalized_schedule, work_minutes = normalize_and_measure_schedule(schedule)
                    except Exception:
                        normalized_schedule = schedule.upper()
                        work_minutes = None
                        add_issue(
                            "horario",
                            f"Formato de horario pendiente de revisión: {schedule}.",
                        )
                if work_minutes is not None and work_minutes > 600:
                    add_issue(
                        "horario",
                        f"Jornada superior a 10 horas: {normalized_schedule} "
                        f"({work_minutes} minutos).",
                    )
                agent["horario"] = normalized_schedule

                display_role = str(agent.get("rol") or "").upper().strip()
                try:
                    canonical_role, mixed_interval = normalize_mixed_role(display_role)
                except Exception:
                    canonical_role = canonicalize_role_expression(display_role or "ILEGIBLE")
                    mixed_interval = None
                    add_issue("rol", f"Rol pendiente de revisión: {display_role or 'ILEGIBLE'}.")
                if not display_role:
                    display_role = "ILEGIBLE"
                    canonical_role = "ILEGIBLE"
                    add_issue("rol", "Rol vacío o ilegible.")
                if (
                    mixed_interval is None
                    and get_full_shift_status(canonical_role) is None
                    and ("(" in canonical_role or ")" in canonical_role)
                ):
                    add_issue(
                        "rol",
                        f"Restricción mixta incompleta o no reconocida: {display_role}.",
                    )

                section = str(agent.get("seccion") or "").lower().strip()
                if section not in allowed_sections:
                    raise ValueError(f"Sección inválida en el agente {index + 1}.")
                if len(name_groups) > 1:
                    add_issue(
                        "nombre",
                        "Posible unión de varias personas en un solo nombre: "
                        + " / ".join(name_groups)
                        + ".",
                    )
                if section == "oficina" and canonical_role.startswith("CSA"): 
                    add_issue("rol", "Un agente de oficina no puede tener rol CSA.")
                if (
                    section == "oficina"
                    and people_in_source_row > 1
                    and " / " in normalized_schedule
                ):
                    add_issue(
                        "horario",
                        "La fila de oficina contiene varias personas; sus horarios deben asignarse individualmente por posición.",
                    )

                if mixed_interval is not None:
                    restriction_start, restriction_end, restricted_role = mixed_interval
                    if section != "pasaje":
                        add_issue(
                            "rol",
                            "Una restricción mixta debe pertenecer a un agente de pasaje.",
                        )
                    if not is_non_boarding_role(restricted_role):
                        add_issue(
                            "rol",
                            f"Rol restringido no reconocido: {restricted_role}.",
                        )
                    try:
                        interval_is_valid = mixed_interval_is_within_schedule(
                            normalized_schedule, restriction_start, restriction_end
                        )
                    except Exception:
                        interval_is_valid = False
                    if not interval_is_valid:
                        add_issue(
                            "rol",
                            f"La restricción {restriction_start}-{restriction_end} queda fuera de la jornada {normalized_schedule}.",
                        )

                shift = str(agent.get("turno") or "").lower().strip()
                if shift not in allowed_shifts:
                    raise ValueError(f"Turno inválido en el agente {index + 1}.")

                agent["rol"] = display_role
                agent["rol_canonico"] = canonical_role
                agent["seccion"] = section
                agent["turno"] = shift

            def add_cross_issue(agent_index: int, field: str, message: str) -> None:
                target = agents[agent_index]
                errors = target.setdefault("_validation_errors", [])
                if message not in errors:
                    errors.append(message)
                    issues.append({
                        "indice": agent_index,
                        "nombre": str(target.get("nombre") or ""),
                        "campo": field,
                        "mensaje": message,
                    })

            # En Pasaje, todos los objetos procedentes de una misma fila deben
            # compartir exactamente el mismo horario completo.
            index = 0
            while index < len(agents):
                agent = agents[index]
                row_people = int(agent.get("personas_en_fila") or 1)
                if agent.get("seccion") == "pasaje" and row_people > 1:
                    group = agents[index:index + row_people]
                    valid_group = (
                        len(group) == row_people
                        and all(
                            item.get("seccion") == "pasaje"
                            and item.get("turno") == agent.get("turno")
                            and int(item.get("personas_en_fila") or 1) == row_people
                            for item in group
                        )
                    )
                    if valid_group:
                        schedules = {str(item.get("horario") or "") for item in group}
                        if len(schedules) > 1:
                            message = (
                                "Las personas de esta fila de Pasaje deben compartir "
                                "el mismo horario completo; revisa un posible turno partido dividido."
                            )
                            for offset in range(row_people):
                                add_cross_issue(index + offset, "horario", message)
                        index += row_people
                        continue
                index += 1

            # Las filas de Pasaje están ordenadas cronológicamente. Una inversión
            # marca tanto la fila anterior como la actual para la segunda lectura.
            for shift_name in ("mañana", "tarde"):
                previous_start = None
                previous_index = None
                for agent_index, agent in enumerate(agents):
                    if agent.get("seccion") != "pasaje" or agent.get("turno") != shift_name:
                        continue
                    match = re.match(r"^(\d{2}):(\d{2})", str(agent.get("horario") or ""))
                    if not match:
                        continue
                    start_minutes = int(match.group(1)) * 60 + int(match.group(2))
                    if previous_start is not None and start_minutes < previous_start:
                        message = (
                            "El horario rompe el orden cronológico de las filas de Pasaje; "
                            "comprueba la celda izquierda y cualquier restricción entre paréntesis."
                        )
                        add_cross_issue(previous_index, "horario", message)
                        add_cross_issue(agent_index, "horario", message)
                    previous_start = start_minutes
                    previous_index = agent_index

            return issues

        def validate_flights_json(data: Any) -> None:
            """Impide aceptar personal u otros documentos como Parrilla de Vuelos."""
            if not isinstance(data, dict):
                raise ValueError(
                    "DOCUMENT_TYPE_MISMATCH: el archivo no contiene una parrilla de vuelos."
                )
            morning = data.get("manana")
            afternoon = data.get("tarde")
            if not isinstance(morning, list) or not isinstance(afternoon, list):
                raise ValueError(
                    "DOCUMENT_TYPE_MISMATCH: el archivo no contiene una parrilla de vuelos."
                )
            flight_items = [
                item for item in morning + afternoon
                if isinstance(item, dict)
                and (
                    str(item.get("tipo_elemento") or "").lower().strip() == "vuelo"
                    or "std" in item
                    or "numero_vuelo" in item
                )
            ]
            if not flight_items:
                raise ValueError(
                    "DOCUMENT_TYPE_MISMATCH: el archivo no contiene una parrilla de vuelos."
                )

        parsed_result = None
        extracted_model_name = ""
        errors = []
        first_extraction_seconds = None
        first_validation_issues = []
        first_flight_order_issues = []
        deterministic_repairs = []

        for model_name in models_to_try:
            try:
                first_call_started = time.monotonic()
                thinking_mode = "disabled" if is_deepseek else "high"
                print(
                    f"Intentando llamada a {model_name}; "
                    f"provider={provider}; thinking={thinking_mode}..."
                )
                params = {
                    "model": model_name,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_content_blocks}
                    ],
                    "response_format": {"type": "json_object"},
                }
                if is_deepseek:
                    params["max_tokens"] = 16000
                    params["extra_body"] = {
                        "thinking": {"type": "disabled"}
                    }
                else:
                    # En OpenAI incluye razonamiento y JSON final.
                    params["max_completion_tokens"] = 16000
                    params["reasoning_effort"] = "high"
                    
                # Realizamos llamada OpenAI
                try:
                    response = client.chat.completions.create(**params)
                except Exception as call_err:
                    err_msg = str(call_err).lower()
                    print(f"Ajuste defensivo para {model_name} por error: {call_err}")
                    adjusted = False

                    # Solo se reintenta si el servidor rechaza inmediatamente
                    # un parámetro concreto. Un timeout o error de red no genera
                    # una segunda llamada oculta.
                    if "response_format" in err_msg or "json mode" in err_msg:
                        if "response_format" in params:
                            del params["response_format"]
                            adjusted = True

                    if "reasoning_effort" in err_msg or "unsupported_parameter" in err_msg:
                        if "reasoning_effort" in params:
                            del params["reasoning_effort"]
                            adjusted = True

                    if "system role" in err_msg or "unsupported role" in err_msg:
                        merged_content = [
                            {"type": "text", "text": f"INSTRUCCIONES DEL SISTEMA:\n{system_prompt}\n\n"}
                        ]
                        if isinstance(user_content_blocks, list):
                            merged_content.extend(user_content_blocks)
                        else:
                            merged_content.append({"type": "text", "text": str(user_content_blocks)})
                        params["messages"] = [
                            {"role": "user", "content": merged_content}
                        ]
                        adjusted = True

                    if not adjusted:
                        raise
                    response = client.chat.completions.create(**params)

                # Procesamiento y diagnóstico del resultado de este modelo.
                choice = response.choices[0]
                finish_reason = getattr(choice, "finish_reason", None)
                usage = getattr(response, "usage", None)
                raw_result = choice.message.content

                if not raw_result:
                    print(
                        f"Respuesta vacía de {model_name}; finish_reason={finish_reason}; "
                        f"usage={usage}"
                    )
                    raise Exception(
                        "El modelo no generó un resultado utilizable dentro del límite permitido."
                    )

                raw_result = raw_result.strip()
                print(
                    f"Respuesta recibida de {model_name}; "
                    f"finish_reason={finish_reason}; "
                    f"primeros 150 caracteres: '{raw_result[:150]}'"
                )

                # Limpieza de markdown
                if raw_result.startswith("```"):
                    raw_result = re.sub(r"^```(?:json)?\n", "", raw_result, flags=re.IGNORECASE)
                    raw_result = re.sub(r"\n```$", "", raw_result)
                    raw_result = raw_result.strip()

                # Intento de parseo JSON para este modelo
                try:
                    parsed_result = json.loads(raw_result)
                except json.JSONDecodeError as json_err:
                    # Intento defensivo usando búsqueda de llaves con regex
                    match_json = re.search(r"\{.*\}", raw_result, re.DOTALL)
                    if match_json:
                        parsed_result = json.loads(match_json.group(0))
                    else:
                        raise json_err

                # Un JSON sintácticamente válido también debe cumplir el esquema
                # del tipo de documento solicitado antes de detener la cascada.
                if document_type == "agents":
                    merge_split_initial_agents(parsed_result)
                    expand_merged_passage_names(parsed_result)
                    deterministic_repairs = repair_office_positional_schedules(parsed_result)
                    first_validation_issues = validate_turns_json(parsed_result)
                elif document_type == "flights":
                    validate_flights_json(parsed_result)
                    first_flight_order_issues = collect_flight_order_issues(parsed_result)

                first_extraction_seconds = round(
                    time.monotonic() - first_call_started, 2
                )
                extracted_model_name = model_name
                break

            except Exception as model_err:
                parsed_result = None
                print(f"Fallo de llamada o decodificación con {model_name}: {model_err}")
                errors.append(f"{model_name}: {str(model_err)}")
                continue

        if parsed_result is None:
            last_error = errors[-1].split(": ", 1)[-1] if errors else ""
            lower_error = last_error.lower()
            visible_validation_errors = (
                "jornada imposible",
                "tiene dos tramos",
                "restricción mixta",
                "queda fuera de su jornada",
                "no puede tener rol csa",
            )
            if "document_type_mismatch" in lower_error:
                public_error = (
                    "El archivo no corresponde al cuadrante seleccionado. "
                    "Sube los turnos en Turnos del Personal y los vuelos en Parrilla de Vuelos."
                )
            elif is_deepseek and any(
                marker in lower_error
                for marker in ("insufficient balance", "insufficient_balance", "402")
            ):
                public_error = (
                    "DeepSeek no dispone de saldo suficiente. "
                    "Recarga la cuenta en platform.deepseek.com."
                )
            elif any(marker in lower_error for marker in ("authentication", "invalid api key", "401")):
                public_error = (
                    f"La clave de {provider.capitalize()} no es válida o no está autorizada."
                )
            elif any(marker in lower_error for marker in visible_validation_errors):
                public_error = last_error[:500]
            elif "timeout" in lower_error or "timed out" in lower_error:
                public_error = (
                    "La extracción superó el tiempo máximo permitido. "
                    "Puedes volver a intentarlo o elegir manualmente otro modelo."
                )
            else:
                public_error = (
                    "El modelo seleccionado no pudo generar una extracción válida. "
                    "Puedes revisar la imagen y volver a intentarlo."
                )
            raise Exception(public_error)

        # Segunda lectura automática y especializada exclusivamente en horarios.
        # Si falla, se conserva íntegramente la primera extracción.
        verification_completed = None
        verification_corrections = 0
        verification_warning = ""
        verification_seconds = None
        verification_changes = []

        if document_type == "agents":
            verification_completed = False
            elapsed = time.monotonic() - request_started
            remaining_budget = 195.0 - elapsed

            if remaining_budget < 25.0:
                verification_warning = (
                    "La extracción principal se completó, pero no quedó tiempo "
                    "suficiente para la segunda verificación de horarios."
                )
            else:
                try:
                    extracted_agents = parsed_result.get("agentes", [])
                    verification_rows = [
                        {
                            "indice": index,
                            "nombre": agent["nombre"],
                            "horario_actual": agent["horario"],
                            "seccion": agent["seccion"],
                            "turno": agent["turno"],
                            "personas_en_fila": agent["personas_en_fila"],
                            "alertas": agent.get("_validation_errors", []),
                        }
                        for index, agent in enumerate(extracted_agents)
                    ]

                    verification_system_prompt = """
Eres un verificador visual especializado exclusivamente en horarios laborales.
Recibirás ampliaciones de la misma parrilla y una lista numerada procedente de una primera extracción.
Las imágenes son vistas complementarias del mismo documento: tabla completa, mañana ampliada y tarde ampliada. No representan personas adicionales.
Revisa exclusivamente las filas de la tabla principal. Ignora AUTO CH-IN, CURSO, SOMBRA, SHADOWING y cualquier lista de nombres u horarios situada fuera de la tabla.

TAREA
- Revisa visualmente, una por una, TODAS las personas de la lista.
- Revisa primero y con máxima atención las personas cuyo campo alertas no esté vacío.
- Una alerta matemática no confirma el valor correcto: vuelve a leer los dígitos en la imagen.
- Compara exclusivamente horario_actual con la celda correspondiente de la imagen.
- La jornada principal procede siempre de la columna HORARIOS; las horas entre paréntesis junto al nombre son restricciones y nunca sustituyen esa jornada.
- Si una celda HORARIOS abarca varias líneas de PERSONAL, aplica la misma jornada a todas esas personas hasta la siguiente celda horaria.
- Ejemplo: EMI con jornada izquierda 09:00-16:00 y anotación (11:00-16:00 TKT) mantiene horario 09:00-16:00.
- Presta especial atención a los dígitos de la hora de salida.
- No cambies nombres, roles, secciones ni turnos.
- Conserva el horario actual salvo que la diferencia sea claramente visible.
- Si varias personas comparten una misma celda, revisa y corrige a cada una de ellas.
- Oficina con personas_en_fila=1 puede tener uno o dos tramos; conserva el turno partido si es visible.
- Oficina con personas_en_fila>1 debe tener los horarios individuales emparejados por posición, no un turno partido copiado a cada persona.
- En Pasaje todas las personas de una fila comparten exactamente el mismo horario completo.
- Nunca distribuyas los tramos de un turno partido de Pasaje por posición.
- Ejemplo: FRANCESCA y ESPERANZA reciben ambas 11:35-16:05 / 19:45-23:15.
- Normaliza como HH:MM-HH:MM o HH:MM-HH:MM / HH:MM-HH:MM.

Devuelve exclusivamente este JSON:
{
  "total_revisados": 0,
  "correcciones": [
    {
      "indice": 0,
      "nombre": "BEGO",
      "horario_actual": "05:00-15:00",
      "horario_corregido": "05:00-13:00",
      "confianza": "alta"
    }
  ]
}

REGLAS
- total_revisados debe coincidir con el número total de personas recibidas.
- Devuelve únicamente discrepancias claras.
- Usa confianza="alta" solo cuando los dígitos sean claramente legibles.
- Si no hay discrepancias, devuelve correcciones=[] con el total revisado.
""".strip()

                    if verification_image_blocks:
                        # Orden por documento: tabla completa, mañana ampliada y tarde ampliada.
                        verification_content = list(verification_image_blocks)
                    else:
                        # Si Pillow no pudo crear recortes, reutilizamos la imagen original.
                        verification_content = [
                            block
                            for block in user_content_blocks
                            if isinstance(block, dict) and block.get("type") == "image_url"
                        ]
                    verification_content.append({
                        "type": "text",
                        "text": (
                            "Lista de la primera extracción:\n"
                            + json.dumps(verification_rows, ensure_ascii=False)
                        ),
                    })

                    verification_timeout = min(60.0, max(15.0, remaining_budget - 5.0))
                    verification_client = client.with_options(
                        timeout=verification_timeout,
                        max_retries=0,
                    )
                    verification_call_started = time.monotonic()
                    verification_params = {
                        "model": selected_model,
                        "messages": [
                            {"role": "system", "content": verification_system_prompt},
                            {"role": "user", "content": verification_content},
                        ],
                        "response_format": {"type": "json_object"},
                    }
                    if is_deepseek:
                        verification_params["max_tokens"] = 6000
                        verification_params["extra_body"] = {
                            "thinking": {"type": "disabled"}
                        }
                    else:
                        verification_params["max_completion_tokens"] = 6000
                        verification_params["reasoning_effort"] = "high"
                    verification_response = verification_client.chat.completions.create(
                        **verification_params
                    )
                    verification_raw = verification_response.choices[0].message.content
                    if not verification_raw:
                        raise ValueError("La segunda verificación devolvió contenido vacío.")
                    verification_raw = verification_raw.strip()
                    if verification_raw.startswith("```"):
                        verification_raw = re.sub(
                            r"^```(?:json)?\n", "", verification_raw, flags=re.IGNORECASE
                        )
                        verification_raw = re.sub(r"\n```$", "", verification_raw).strip()
                    verification_result = json.loads(verification_raw)

                    total_reviewed = verification_result.get("total_revisados")
                    corrections = verification_result.get("correcciones")
                    if total_reviewed != len(extracted_agents):
                        raise ValueError(
                            "La segunda verificación no confirmó todas las personas."
                        )
                    if not isinstance(corrections, list):
                        raise ValueError("La segunda verificación no devolvió correcciones válidas.")

                    used_indexes = set()
                    for correction in corrections:
                        try:
                            if not isinstance(correction, dict):
                                continue
                            index = int(correction.get("indice"))
                            if index in used_indexes or not 0 <= index < len(extracted_agents):
                                continue
                            if str(correction.get("confianza") or "").lower().strip() != "alta":
                                continue

                            agent = extracted_agents[index]
                            expected_name = str(agent.get("nombre") or "").upper().strip()
                            correction_name = str(correction.get("nombre") or "").upper().strip()
                            if correction_name != expected_name:
                                continue
                            current_schedule = str(agent.get("horario") or "").strip()
                            if str(correction.get("horario_actual") or "").strip() != current_schedule:
                                continue

                            corrected_schedule, corrected_minutes = normalize_and_measure_schedule(
                                correction.get("horario_corregido")
                            )
                            if corrected_schedule == "ILEGIBLE":
                                continue
                            if corrected_minutes is None or corrected_minutes > 600:
                                continue
                            if (
                                agent.get("seccion") == "oficina"
                                and int(agent.get("personas_en_fila") or 1) > 1
                                and " / " in corrected_schedule
                            ):
                                continue
                            if corrected_schedule == current_schedule:
                                continue

                            verification_changes.append({
                                "indice": index,
                                "nombre": expected_name,
                                "horario_antes": current_schedule,
                                "horario_despues": corrected_schedule,
                            })
                            agent["horario"] = corrected_schedule
                            used_indexes.add(index)
                            verification_corrections += 1
                        except Exception as correction_error:
                            print(f"Corrección de horario descartada: {correction_error}")
                            continue

                    verification_seconds = round(
                        time.monotonic() - verification_call_started, 2
                    )
                    verification_completed = True
                    print(
                        "Segunda verificación completada: "
                        f"{verification_corrections} correcciones aplicadas."
                    )

                except Exception as verification_error:
                    if "verification_call_started" in locals():
                        verification_seconds = round(
                            time.monotonic() - verification_call_started, 2
                        )
                    print(
                        "La segunda verificación de horarios no se completó: "
                        f"{verification_error}"
                    )
                    verification_warning = (
                        "La extracción principal se completó, pero no pudo finalizarse "
                        "la segunda verificación de horarios. Revisa los horarios antes de importar."
                    )

        elif document_type == "flights":
            # v14: segunda lectura visual de la parrilla (STD/PAX), igual que en
            # turnos. Con tabla pegada desde Excel no hay OCR: no se verifica.
            flight_image_blocks = [
                block for block in user_content_blocks
                if isinstance(block, dict) and block.get("type") == "image_url"
            ]
            if not flight_image_blocks:
                pass
            else:
                verification_completed = False
                elapsed = time.monotonic() - request_started
                remaining_budget = 195.0 - elapsed

                if remaining_budget < 25.0:
                    verification_warning = (
                        "La extracción principal se completó, pero no quedó tiempo "
                        "suficiente para la segunda verificación de la parrilla."
                    )
                else:
                    try:
                        flight_items = sorted_flight_items(parsed_result)
                        order_flags = {
                            issue["indice"]: issue
                            for issue in collect_flight_order_issues(parsed_result)
                        }
                        verification_rows = []
                        for index, item in enumerate(flight_items):
                            row = {
                                "indice": index,
                                "destino": item.get("destino"),
                                "vuelo": item.get("numero_vuelo"),
                                "std_actual": item.get("std"),
                                "pax_actual": item.get("pax"),
                                "alertas": [],
                            }
                            flag = order_flags.get(index)
                            if flag:
                                row["alertas"] = [
                                    "STD " + str(flag["std"]) + " menor que el vuelo anterior "
                                    + str(flag["vuelo_anterior"]) + " (" + str(flag["std_anterior"]) + ")"
                                ]
                            verification_rows.append(row)

                        if verification_image_blocks:
                            verification_content = list(verification_image_blocks)
                        else:
                            verification_content = flight_image_blocks
                        verification_content.append({
                            "type": "text",
                            "text": (
                                "Lista de la primera extracción:\n"
                                + json.dumps(verification_rows, ensure_ascii=False)
                            ),
                        })

                        verification_timeout = min(60.0, max(15.0, remaining_budget - 5.0))
                        verification_client = client.with_options(
                            timeout=verification_timeout,
                            max_retries=0,
                        )
                        verification_call_started = time.monotonic()
                        verification_params = {
                            "model": selected_model,
                            "messages": [
                                {"role": "system", "content": FLIGHT_VERIFICATION_SYSTEM_PROMPT},
                                {"role": "user", "content": verification_content},
                            ],
                            "response_format": {"type": "json_object"},
                        }
                        if is_deepseek:
                            verification_params["max_tokens"] = 6000
                            verification_params["extra_body"] = {
                                "thinking": {"type": "disabled"}
                            }
                        else:
                            verification_params["max_completion_tokens"] = 6000
                            verification_params["reasoning_effort"] = "high"
                        verification_response = verification_client.chat.completions.create(
                            **verification_params
                        )
                        verification_raw = verification_response.choices[0].message.content
                        if not verification_raw:
                            raise ValueError("La segunda verificación devolvió contenido vacío.")
                        verification_raw = verification_raw.strip()
                        if verification_raw.startswith("```"):
                            verification_raw = re.sub(
                                r"^```(?:json)?\n", "", verification_raw, flags=re.IGNORECASE
                            )
                            verification_raw = re.sub(r"\n```$", "", verification_raw).strip()
                        verification_result = json.loads(verification_raw)

                        total_reviewed = verification_result.get("total_revisados")
                        corrections = verification_result.get("correcciones")
                        if total_reviewed != len(flight_items):
                            raise ValueError(
                                "La segunda verificación no confirmó todos los vuelos."
                            )
                        if not isinstance(corrections, list):
                            raise ValueError("La segunda verificación no devolvió correcciones válidas.")

                        used_indexes = set()
                        for correction in corrections:
                            try:
                                if not isinstance(correction, dict):
                                    continue
                                index = int(correction.get("indice"))
                                if index in used_indexes or not 0 <= index < len(flight_items):
                                    continue
                                if str(correction.get("confianza") or "").lower().strip() != "alta":
                                    continue
                                item = flight_items[index]
                                expected_vuelo = str(item.get("numero_vuelo") or "").upper().strip()
                                correction_vuelo = str(correction.get("vuelo") or "").upper().strip()
                                if correction_vuelo and expected_vuelo and correction_vuelo != expected_vuelo:
                                    continue
                                std_actual_txt = str(item.get("std") or "").strip()
                                std_actual_echo = str(correction.get("std_actual") or "").strip()
                                if std_actual_echo and std_actual_echo != std_actual_txt:
                                    continue
                                pax_actual_val = item.get("pax")
                                pax_actual_echo = correction.get("pax_actual")
                                if pax_actual_echo is not None and str(pax_actual_echo) != str(pax_actual_val):
                                    continue
                                std_nuevo = _normalizar_hhmm(correction.get("std_corregido"))
                                if std_nuevo and std_nuevo != std_actual_txt:
                                    verification_changes.append({
                                        "indice": index,
                                        "vuelo": expected_vuelo,
                                        "campo": "std",
                                        "antes": std_actual_txt,
                                        "despues": std_nuevo,
                                    })
                                    item["std"] = std_nuevo
                                    verification_corrections += 1
                                pax_nuevo = correction.get("pax_corregido")
                                try:
                                    pax_nuevo = int(pax_nuevo) if pax_nuevo not in (None, "") else None
                                except (TypeError, ValueError):
                                    pax_nuevo = None
                                if pax_nuevo is not None and 0 <= pax_nuevo <= 999 and pax_nuevo != pax_actual_val:
                                    verification_changes.append({
                                        "indice": index,
                                        "vuelo": expected_vuelo,
                                        "campo": "pax",
                                        "antes": pax_actual_val,
                                        "despues": pax_nuevo,
                                    })
                                    item["pax"] = pax_nuevo
                                    verification_corrections += 1
                                used_indexes.add(index)
                            except Exception as correction_error:
                                print(f"Corrección de vuelo descartada: {correction_error}")
                                continue

                        verification_seconds = round(
                            time.monotonic() - verification_call_started, 2
                        )
                        verification_completed = True
                        print(
                            "Segunda verificación de la parrilla completada: "
                            f"{verification_corrections} correcciones aplicadas."
                        )

                    except Exception as verification_error:
                        if "verification_call_started" in locals():
                            verification_seconds = round(
                                time.monotonic() - verification_call_started, 2
                            )
                        print(
                            "La segunda verificación de la parrilla no se completó: "
                            f"{verification_error}"
                        )
                        verification_warning = (
                            "La extracción principal se completó, pero no pudo finalizarse "
                            "la segunda verificación de la parrilla. Revisa los horarios antes de importar."
                        )

        final_validation_issues = []
        validation_row_count = 0
        validation_warning = ""
        if document_type == "agents":
            # Se vuelve a validar después de aplicar las correcciones de la segunda lectura.
            final_validation_issues = validate_turns_json(parsed_result)
            validation_row_count = len({
                issue.get("indice") for issue in final_validation_issues
                if issue.get("indice") is not None
            })
            if final_validation_issues:
                validation_warning = (
                    f"Quedan {len(final_validation_issues)} incidencias pendientes "
                    f"en {validation_row_count} filas. "
                    "Corrige las filas marcadas antes de validar e importar."
                )

        final_order_issues = []
        order_warning = ""
        if document_type == "flights":
            # v14: la parrilla nunca baja de hora (de primero a último del día).
            final_order_issues = collect_flight_order_issues(parsed_result)
            if final_order_issues:
                order_warning = (
                    f"Hay {len(final_order_issues)} vuelos con STD anterior al vuelo anterior "
                    "de la parrilla. La parrilla se ordena de primero a último del día, "
                    "así que el STD nunca puede bajar. Revisa las filas indicadas antes de "
                    "validar e importar."
                )

        # La fecha no se extrae por IA; debe introducirla manualmente el usuario.
        extracted_date = ""

        if document_type == "agents":
            # El nuevo esquema ya contiene exactamente una persona por objeto.
            # Se adapta aquí al formato interno existente sin volver a dividir nombres.
            raw_manana = []
            raw_tarde = []
            for agent in parsed_result.get("agentes", []):
                internal_item = {
                    "tipo_elemento": "agente",
                    "nombre": agent["nombre"],
                    "horario": agent["horario"],
                    "rol": agent["rol"],
                    "rol_canonico": agent.get("rol_canonico", canonicalize_role_expression(agent["rol"])),
                    "seccion": agent["seccion"],
                    "source_row_people": agent["personas_en_fila"],
                    "validation_errors": agent.get("_validation_errors", []),
                }
                turno = str(agent["turno"]).lower().strip()
                if turno == "mañana":
                    raw_manana.append(internal_item)
                else:
                    raw_tarde.append(internal_item)
        else:
            # Compatibilidad temporal para vuelos y cargas antiguas.
            raw_manana = parsed_result.get("manana") or []
            raw_tarde = parsed_result.get("tarde") or []

        formatted_agents = []
        formatted_flights = []
        
        def process_items(items, shift_name):
            for idx, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                tipo = str(item.get("tipo_elemento") or "").lower().strip()
                
                if not tipo:
                    if "horario" in item or "rol" in item:
                        tipo = "agente"
                    elif "std" in item or "numero_vuelo" in item:
                        tipo = "vuelo"
                        
                if tipo == "agente":
                    name_raw = str(item.get("nombre") or "").upper().strip()
                    hours_raw = str(item.get("horario") or "08:00-16:00").strip()
                    role_upper = str(item.get("rol") or "CSA").upper().strip()
                    
                    # Corrección automática de TKD a TKT para evitar errores ortográficos del papel impreso
                    if "TKD" in role_upper:
                        role_upper = role_upper.replace("TKD", "TKT")
                    canonical_role_upper = str(
                        item.get("rol_canonico") or canonicalize_role_expression(role_upper)
                    ).upper().strip()

                    # Dividimos nombres múltiples separados por '/' o ','
                    names = [n.strip() for n in name_raw.replace(",", "/").split("/") if n.strip()]
                    
                    # CLASIFICACIÓN DETERMINISTA BASADA EN LA SECCIÓN DEL DOCUMENTO (oficina vs pasaje):
                    # - Si la sección es "oficina", pertenece estrictamente al bloque superior ("admin").
                    # - Si la sección es "pasaje", pertenece estrictamente al bloque inferior de agentes de pasaje ("pasaje").
                    # - Esto evita cualquier desalineación por filas divididas y es 100% robusto con todos los modelos.
                    seccion_raw = str(item.get("seccion") or "").lower().strip()
                    if seccion_raw == "oficina":
                        agent_type = "admin"
                    elif seccion_raw == "pasaje":
                        agent_type = "pasaje"
                    else:
                        # Fallback por si la sección está vacía
                        agent_type = "admin"
                        if "CSA" in role_upper or not role_upper:
                            agent_type = "pasaje"
                            if not role_upper:
                                role_upper = "CSA"

                    if len(names) <= 1:
                        # ¡Un solo agente! Conservamos su horario exactamente igual (preservando turnos partidos con '/')
                        formatted_agents.append({
                            "id": len(formatted_agents) + 1,
                            "name": name_raw,
                            "hours": hours_raw,
                            "role": role_upper,
                            "canonical_role": canonical_role_upper,
                            "type": agent_type,
                            "shift": shift_name,
                            "source_row_people": int(item.get("source_row_people") or 1),
                            "validation_errors": item.get("validation_errors", []),
                        })
                    else:
                        # Múltiples agentes en la misma fila (como AgenteA, AgenteB o AgenteC / AgenteD)
                        if agent_type == "pasaje":
                            # Los CSA (pasaje) que comparten fila SIEMPRE comparten el mismo turno partido completo. ¡NO se dividen sus horas!
                            for name_val in names:
                                formatted_agents.append({
                                    "id": len(formatted_agents) + 1,
                                    "name": name_val,
                                    "hours": hours_raw, # Ambos reciben el turno partido completo
                                    "role": role_upper,
                                    "type": agent_type,
                                    "shift": shift_name
                                })
                        else:
                            # Los administrativos (admin) sí que tienen turnos individuales distintos separados por la barra
                            hours_list = [h.strip() for h in hours_raw.replace("//", "/").split("/") if h.strip()]
                            for idx_name, name_val in enumerate(names):
                                hours_val = hours_raw
                                if len(hours_list) == len(names):
                                    hours_val = hours_list[idx_name]
                                elif len(hours_list) > 0:
                                    hours_val = hours_list[min(idx_name, len(hours_list) - 1)]
                                    
                                formatted_agents.append({
                                    "id": len(formatted_agents) + 1,
                                    "name": name_val,
                                    "hours": hours_val,
                                    "role": role_upper,
                                    "type": agent_type,
                                    "shift": shift_name
                                })
                elif tipo == "vuelo":
                    try:
                        fila_num = int(item.get("fila")) if item.get("fila") not in (None, "") else None
                    except (TypeError, ValueError):
                        fila_num = None
                    pax_val = item.get("pax")
                    if pax_val is None:
                        pax_val = item.get("webs")
                    try:
                        pax_num = int(pax_val) if pax_val not in (None, "") else None
                    except (TypeError, ValueError):
                        pax_num = None

                    def clean_flight_text(value: Any) -> Optional[str]:
                        if value is None:
                            return None
                        cleaned = str(value).strip()
                        return cleaned.upper() if cleaned else None

                    formatted_flights.append({
                        "id": len(formatted_flights) + 1,
                        "fila": fila_num,
                        "destination": clean_flight_text(item.get("destino")),
                        "airline": clean_flight_text(item.get("linea_aerea")),
                        "number": clean_flight_text(item.get("numero_vuelo")),
                        "time": clean_flight_text(item.get("std")),
                        "agents": "",
                        "pax": pax_num
                    })

        process_items(raw_manana, "mañana")
        process_items(raw_tarde, "tarde")

        # v15: la parrilla sale en el orden del papel (columna Nº de fila),
        # aunque las páginas lleguen en otro orden o el modelo agrupe mal.
        if formatted_flights and all(f.get("fila") is not None for f in formatted_flights):
            formatted_flights.sort(key=lambda f: int(f["fila"]))
            for _i, _f in enumerate(formatted_flights):
                _f["id"] = _i + 1
        total_backend_seconds = round(time.monotonic() - request_started, 2)

        return {
            "success": True,
            "is_real_ai": True,
            "message": f"Extracción completada por {extracted_model_name}.",
            "document_type": document_type,
            "provider": provider,
            "thinking_mode": "disabled" if is_deepseek else "high",
            "requested_model": selected_model,
            "used_model": extracted_model_name,
            "used_fallback": extracted_model_name != selected_model,
            "verification_completed": verification_completed,
            "verification_corrections": verification_corrections,
            "verification_changes": verification_changes,
            "verification_warning": verification_warning,
            "deterministic_repairs": deterministic_repairs,
            "validation_issues": final_validation_issues,
            "validation_issue_count": len(final_validation_issues),
            "validation_row_count": validation_row_count,
            "validation_warning": validation_warning,
            "order_issues": final_order_issues,
            "order_issue_count": len(final_order_issues),
            "order_warning": order_warning,
            "first_extraction_seconds": first_extraction_seconds,
            "verification_seconds": verification_seconds,
            "total_backend_seconds": total_backend_seconds,
            "date": str(extracted_date).strip(),
            "agents": formatted_agents,
            "flights": formatted_flights,
        }

    except Exception as e:
        # El detalle completo queda en los logs de Render, no se expone al navegador.
        tb = traceback.format_exc()
        print(f"Error calling {provider} Vision API: {e}\nTraceback: {tb}")
        return {
            "success": False,
            "is_real_ai": False,
            "message": f"No se pudo completar la extracción: {str(e)}",
            "document_type": document_type,
            "provider": provider,
            "thinking_mode": "disabled" if is_deepseek else "high",
            "requested_model": selected_model,
            "used_model": None,
            "used_fallback": False,
            "date": "Fecha no detectada",
            "agents": [],
            "flights": [],
        }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
