"""
Módulo Completo de Auditoria de Vistorias & Cruzamento com Saídas de Frota (painel_vistorias.py)
Desenvolvido para sitemaLCv1 — Locar Saneamento Ambiental (Acesso Exclusivo Admin).

Recursos principais:
  1. Catálogo oficial das 23 filiais GirosPlus + vínculo com os 12 contratos Inlog/Rascol.
  2. Parser inteligente e tratamento de múltiplos CSVs exportados do GirosPlus (vistorias-list),
     incluindo normalização de filial (10 dígitos), datas, placas, Protheus, auditoria em Obsv,
     classificação de gravidade/sistema das não conformidades e detecção de anomalias em massa.
  3. Conector GirosPlus 100% SOMENTE LEITURA fatiado (1 filial x 1 dia por requisição) para
     evitar travamentos/timeouts de PHP no onExportCSV ao consultar períodos longos.
  4. Cruzamento real Saídas de Veículos (Inlog/Rascol via painel_tempos + Saídas Manuais de Portaria)
     x Vistorias x Auditoria (Visto antes/depois da saída) x Atendimentos Protheus x Agendamentos x Reincidências.
  5. Exportadores profissionais em Excel (.xlsx 7 abas), PDF Executivo (ReportLab paisagem) e CSV tratado.
"""

from __future__ import annotations

import base64
import csv
import hashlib
import html as html_lib
import io
import json
import math
import os
import re
import secrets
import threading
import time
import unicodedata
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from xml.sax.saxutils import escape as xml_esc

import requests
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import (
    Image as RLImage,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

import database as db
import painel_tempos
from inlog_service import formatar_placa_hifen


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOGO_PATH = os.path.join(BASE_DIR, "static", "logo-locar.png")
GIROS_DEFAULT_BASE_URL = os.getenv("GIROS_BASE_URL", "https://sistemas.locar.srv.br/girosplus").rstrip("/")


# ==============================================================================
# 1. CATÁLOGO OFICIAL DAS 23 FILIAIS & CONTRATOS
# ==============================================================================

FILIAIS_OFICIAIS: List[Dict[str, Any]] = [
    {"codigo": "0101000035", "nome": "Cabo de Stº Agostinho (PE)", "uf": "PE", "contrato_id": "cabo", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000004", "nome": "Caruaru (PE)", "uf": "PE", "contrato_id": "caruaru", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000037", "nome": "Caruaru Filial (PE)", "uf": "PE", "contrato_id": "caruaru", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0104000006", "nome": "Cuiabá (MT)", "uf": "MT", "contrato_id": "cuiaba", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000002", "nome": "Garanhuns (PE)", "uf": "PE", "contrato_id": "garanhuns", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000033", "nome": "Jaboatão (PE)", "uf": "PE", "contrato_id": "jaboatao", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0601000001", "nome": "I9 Jequié (BA)", "uf": "BA", "contrato_id": "jequie", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000028", "nome": "Olinda (PE)", "uf": "PE", "contrato_id": "olinda", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000038", "nome": "Olinda NOVO (PE)", "uf": "PE", "contrato_id": "olinda", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0201000002", "nome": "I9Paulista (PE)", "uf": "PE", "contrato_id": "paulista", "tem_telemetria": True, "grupo": "Operação Coleta", "apelido_extra": "236792"},
    {"codigo": "0101000036", "nome": "Vitória de St° Antão (PE)", "uf": "PE", "contrato_id": "vitoria", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0101000019", "nome": "Pesqueira (PE)", "uf": "PE", "contrato_id": "pesqueira", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0199000012", "nome": "Canela (RS)", "uf": "RS", "contrato_id": "canela", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0102000012", "nome": "Novo Hamburgo (RS)", "uf": "RS", "contrato_id": "novo hamburgo", "tem_telemetria": True, "grupo": "Operação Coleta"},
    {"codigo": "0103000001", "nome": "São Paulo (SP)", "uf": "SP", "contrato_id": "", "tem_telemetria": False, "grupo": "Corporativo / Outras Filiais"},
    {"codigo": "0199000001", "nome": "NAC", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0199000002", "nome": "DTM - Transportes", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0199000003", "nome": "DNT - Novas Tecnologias", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0199000004", "nome": "Máquinas Pesadas", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0199000009", "nome": "Central de Distribuição", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0199000010", "nome": "CD10", "uf": "", "contrato_id": "", "tem_telemetria": False, "grupo": "Unidades Especializadas"},
    {"codigo": "0102000001", "nome": "Duque de Caxias (RJ)", "uf": "RJ", "contrato_id": "", "tem_telemetria": False, "grupo": "Corporativo / Outras Filiais"},
    {"codigo": "0102000002", "nome": "Petrópolis (RJ)", "uf": "RJ", "contrato_id": "", "tem_telemetria": False, "grupo": "Corporativo / Outras Filiais"},
]

FILIAIS_LEGADAS_CONTRATO: Dict[str, Tuple[str, str]] = {
    "0101000001": ("Cabo de Santo Agostinho (Legado 01)", "cabo"),
    "0101000003": ("Jaboatão dos Guararapes (Legado 03)", "jaboatao"),
    "0101000005": ("Vitória de Santo Antão (Legado 05)", "vitoria"),
    "0101000006": ("Paulista (Legado 06)", "paulista"),
    "0101000021": ("Garanhuns Matriz (Legado 21)", "garanhuns"),
    "0101000022": ("Jaboatão Matriz (Legado 22)", "jaboatao"),
    "0101000034": ("Jaboatão Lote A Matriz (Legado 34)", "jaboatao"),
}

FILIAIS_MAP: Dict[str, Dict[str, Any]] = {f["codigo"]: f for f in FILIAIS_OFICIAIS}

CONTRATOS_OPERACIONAIS: List[Dict[str, Any]] = [
    {"contrato_id": "cabo", "nome": "Cabo de Stº Agostinho (PE)", "filiais": ["0101000035"], "codigos_label": "0101000035"},
    {"contrato_id": "caruaru", "nome": "Caruaru (PE)", "filiais": ["0101000004", "0101000037"], "codigos_label": "0101000004 / 0101000037"},
    {"contrato_id": "cuiaba", "nome": "Cuiabá (MT)", "filiais": ["0104000006"], "codigos_label": "0104000006"},
    {"contrato_id": "garanhuns", "nome": "Garanhuns (PE)", "filiais": ["0101000002"], "codigos_label": "0101000002"},
    {"contrato_id": "jaboatao", "nome": "Jaboatão dos Guararapes (PE)", "filiais": ["0101000033"], "codigos_label": "0101000033"},
    {"contrato_id": "jequie", "nome": "I9 Jequié (BA)", "filiais": ["0601000001"], "codigos_label": "0601000001"},
    {"contrato_id": "olinda", "nome": "Olinda (PE)", "filiais": ["0101000028", "0101000038"], "codigos_label": "0101000028 / 0101000038"},
    {"contrato_id": "paulista", "nome": "I9Paulista (PE)", "filiais": ["0201000002"], "codigos_label": "0201000002"},
    {"contrato_id": "vitoria", "nome": "Vitória de St° Antão (PE)", "filiais": ["0101000036"], "codigos_label": "0101000036"},
    {"contrato_id": "pesqueira", "nome": "Pesqueira (PE)", "filiais": ["0101000019"], "codigos_label": "0101000019"},
    {"contrato_id": "canela", "nome": "Canela (RS)", "filiais": ["0199000012"], "codigos_label": "0199000012"},
    {"contrato_id": "novo hamburgo", "nome": "Novo Hamburgo (RS)", "filiais": ["0102000012"], "codigos_label": "0102000012"},
]
CONTRATOS_MAP: Dict[str, Dict[str, Any]] = {c["contrato_id"]: c for c in CONTRATOS_OPERACIONAIS}

# Lista ÚNICA e SEM DUPLICIDADES para o seletor de Cidade / Unidade na interface (12 Cidades + 9 Unidades Corporativas = 21 itens únicos)
UNIDADES_UNIFICADAS: List[Dict[str, Any]] = [
    *[
        {
            "escopo": f"contrato:{c['contrato_id']}",
            "contrato_id": c["contrato_id"],
            "nome": c["nome"],
            "codigos_label": c["codigos_label"],
            "filiais": list(c["filiais"]),
            "tem_telemetria": True,
            "grupo": "Cidades Operacionais (c/ GPS de Saída)",
        }
        for c in CONTRATOS_OPERACIONAIS
    ],
    *[
        {
            "escopo": f["codigo"],
            "contrato_id": "",
            "nome": f["nome"],
            "codigos_label": f["codigo"],
            "filiais": [f["codigo"]],
            "tem_telemetria": False,
            "grupo": "Unidades Corporativas & Especializadas",
        }
        for f in FILIAIS_OFICIAIS
        if not f["tem_telemetria"]
    ],
]


# ==============================================================================
# 2. CLASSIFICAÇÃO DE ETAPAS / NÃO CONFORMIDADES & UTILITÁRIOS
# ==============================================================================

_ITENS_CRITICOS: Set[str] = {
    "000130",  # CAIXA COMPACTADORA / BASCULHANTES
    "000135",  # EXTINTOR DE INCENDIO
    "000136",  # FAROL ALTO
    "000137",  # FAROL BAIXO
    "000138",  # FEIXE DE MOLA DIANTEIRO
    "000139",  # FEIXE DE MOLA TRASEIRO
    "000140",  # FREIO DE ESTACIONAMENTO
    "000141",  # FREIO DIANTEIRO
    "000142",  # FREIO TRASEIRO
    "000143",  # LANTERNAS DIANTEIRAS
    "000144",  # LANTERNAS TRASEIRAS
    "000160",  # PNEUS DIANTEIROS
    "000161",  # PNEUS TRASEIROS
    "000163",  # RETROVISORES
    "000164",  # SETAS DIANTEIRAS
    "000165",  # SETAS TRASEIRAS
    "000169",  # VAZAMENTO DE OLEO
    "000175",  # PINO DE REBOQUE
    "000177",  # VAZAMENTO DE CHORUME
    "000186",  # SISTEMA DE ALAVANCA DE MARCHAS
    "000187",  # BOMBA HIDRAULICA
    "000188",  # EMBREAGEM
    "000189",  # VAZAMENTO COMANDO HIDRAULICO DIANTEIRO
    "000190",  # VAZAMENTO COMANDO HIDRAULICO TRASEIRO
    "000192",  # CONFERIR CRLV
}

_ITENS_LEVES: Set[str] = {
    "000145",  # LAVAGEM
    "000148",  # LIMPEZA EXTERNA DA CABINE
    "000149",  # LIMPEZA INTERNA DA CABINE
    "000152",  # LUZ DA CABINE
    "000153",  # LUZ DO PAINEL
    "000159",  # PINTURA CABINE
}

_RANK_GRAVIDADE = {"NENHUMA": 0, "LEVE": 1, "MODERADA": 2, "CRITICA": 3}

_JOBS_VIST: Dict[str, Dict[str, Any]] = {}
_JOBS_VIST_LOCK = threading.Lock()
_JOB_VIST_TTL_S = 7200


def _norm_ascii(texto: Any) -> str:
    s = unicodedata.normalize("NFKD", str(texto or ""))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return s.strip()


def normalizar_filial_codigo(raw: Any) -> str:
    txt = str(raw or "").strip().strip('"').strip("'")
    if not txt:
        return ""
    m = re.match(r"^\s*(\d{7,10})\b", txt)
    if m:
        return m.group(1).zfill(10)
    digits = re.sub(r"\D+", "", txt)
    if 7 <= len(digits) <= 10:
        return digits.zfill(10)
    return txt


def resolver_info_filial(filial_codigo: str) -> Dict[str, Any]:
    cod = normalizar_filial_codigo(filial_codigo)
    if cod in FILIAIS_MAP:
        return dict(FILIAIS_MAP[cod])
    if cod in FILIAIS_LEGADAS_CONTRATO:
        nome_leg, cid_leg = FILIAIS_LEGADAS_CONTRATO[cod]
        return {
            "codigo": cod,
            "nome": nome_leg,
            "uf": "",
            "contrato_id": cid_leg,
            "tem_telemetria": bool(cid_leg),
            "grupo": "Legado / Histórico",
        }
    return {
        "codigo": cod,
        "nome": f"Filial {cod}" if cod else "Não informada",
        "uf": "",
        "contrato_id": "",
        "tem_telemetria": False,
        "grupo": "Outras",
    }


def _parse_data_iso(raw: Any) -> str:
    txt = str(raw or "").strip().strip('"').strip("'")
    if not txt:
        return ""
    if re.match(r"^\d{8}$", txt):
        try:
            return datetime.strptime(txt, "%Y%m%d").strftime("%Y-%m-%d")
        except ValueError:
            return ""
    m_br = re.match(r"^(\d{2})/(\d{2})/(\d{4})$", txt)
    if m_br:
        try:
            return datetime.strptime(txt, "%d/%m/%Y").strftime("%Y-%m-%d")
        except ValueError:
            return ""
    m_iso = re.match(r"^(\d{4})-(\d{2})-(\d{2})", txt)
    if m_iso:
        return f"{m_iso.group(1)}-{m_iso.group(2)}-{m_iso.group(3)}"
    return ""


def _parse_hora(raw: Any) -> str:
    txt = str(raw or "").strip()
    m = re.match(r"^(\d{1,2}):(\d{2})", txt)
    if not m:
        return "00:00"
    hh = max(0, min(23, int(m.group(1))))
    mm_v = max(0, min(59, int(m.group(2))))
    return f"{hh:02d}:{mm_v:02d}"


def _parse_dt_str(txt: Optional[str]) -> Optional[datetime]:
    s = str(txt or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M", "%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M"):
        try:
            return datetime.strptime(s[:19], fmt)
        except ValueError:
            continue
    return None


def _fmt_dt_br(txt: Optional[str]) -> str:
    dt = _parse_dt_str(txt)
    if not dt:
        return "-"
    return dt.strftime("%d/%m/%Y %H:%M")


def _classificar_categoria_etapa(codigo: str, descricao: str) -> str:
    d = _norm_ascii(descricao).upper()
    if any(k in d for k in ("FREIO", "FEIXE", "MOLA")):
        return "Freios & Suspensão"
    if any(k in d for k in ("PNEU", "RODA", "ESTEPE")):
        return "Pneus & Rodados"
    if any(k in d for k in ("HIDRAULIC", "COMPACTAD", "CHORUME", "BOMBA", "BASCULH")):
        return "Hidráulico & Compactador"
    if any(k in d for k in ("OLEO", "AGUA", "COMBUSTIVEL", "BALAO DE AR", "FILTRO", "LUBRIFIC")):
        return "Motor & Fluidos"
    if any(k in d for k in ("FAROL", "LANTERNA", "SETA", "SINAL", "LUZ")):
        return "Iluminação & Sinalização"
    if any(k in d for k in ("EMBREAGEM", "MARCHA", "ALAVANCA", "REBOQUE", "DIRECAO")):
        return "Transmissão & Direção"
    if any(k in d for k in ("EXTINTOR", "CRLV", "RETROVISOR", "PARA-BRISA", "PARABRISA", "LIMPADOR")):
        return "Segurança & Documentação"
    if any(k in d for k in ("COLETOR", "CELULAR", "TACOGRAFO", "ODOMETRO", "VELOCIMETRO", "MARCADOR")):
        return "Instrumentos & Tecnologia"
    if any(k in d for k in ("LAVAGEM", "LIMPEZA", "PINTURA", "CABINE")):
        return "Cabine & Estética"
    return "Outros Itens"


def _classificar_gravidade_etapa(codigo: str, descricao: str) -> str:
    cod = str(codigo or "").strip().zfill(6) if str(codigo or "").strip().isdigit() else ""
    if cod in _ITENS_CRITICOS:
        return "CRITICA"
    if cod in _ITENS_LEVES:
        return "LEVE"
    d = _norm_ascii(descricao).upper()
    if any(k in d for k in ("FREIO", "PNEU", "VAZAMENTO", "BOMBA", "EMBREAGEM", "MARCHA", "EXTINTOR", "FAROL", "SETA", "CRLV", "MOLA")):
        return "CRITICA"
    if any(k in d for k in ("LAVAGEM", "LIMPEZA", "PINTURA")):
        return "LEVE"
    return "MODERADA"


def parse_nao_conformidades(raw: Any) -> Tuple[List[Dict[str, str]], str]:
    txt = str(raw or "").strip()
    if not txt:
        return [], "NENHUMA"
    partes = [p.strip() for p in re.split(r",\s*(?=\d{4,6}\b)", txt) if p.strip()]
    if not partes:
        partes = [p.strip() for p in txt.split(",") if p.strip()]

    itens: List[Dict[str, str]] = []
    grav_max = "NENHUMA"
    for p in partes:
        m = re.match(r"^(\d{4,6})\s*[-–]?\s*(.+)$", p)
        if m:
            cod = m.group(1).zfill(6)
            desc = re.sub(r"\s+", " ", m.group(2)).strip()
        else:
            cod = ""
            desc = re.sub(r"\s+", " ", p).strip()
        grav = _classificar_gravidade_etapa(cod, desc)
        cat = _classificar_categoria_etapa(cod, desc)
        itens.append({"codigo": cod, "descricao": desc, "categoria": cat, "gravidade": grav})
        if _RANK_GRAVIDADE.get(grav, 0) > _RANK_GRAVIDADE.get(grav_max, 0):
            grav_max = grav
    return itens, grav_max


def parse_obsv_auditoria(obsv_raw: Any) -> Dict[str, Any]:
    txt = re.sub(r"\s+", " ", str(obsv_raw or "")).strip()
    if not txt:
        return {
            "obsv_clean": "",
            "auditor_usuario": "",
            "auditoria_dt": "",
            "auditoria_parecer": "",
            "tem_problema_obs": 0,
        }

    auditor = ""
    aud_dt = ""
    parecer = txt
    m = re.match(r"^([A-Za-z0-9_.\-]+)\s+(\d{2}/\d{2}/\d{4})\s+(\d{2}:\d{2}(?::\d{2})?)\s*(.*)$", txt)
    if m:
        auditor = m.group(1).strip()
        data_br = m.group(2)
        hora_s = m.group(3)[:5]
        try:
            d_iso = datetime.strptime(data_br, "%d/%m/%Y").strftime("%Y-%m-%d")
            aud_dt = f"{d_iso} {hora_s}:00"
        except ValueError:
            aud_dt = ""
        parecer = m.group(4).strip()

    norm_p = _norm_ascii(parecer or txt).lower()
    negativos = ("nenhum problema", "sem problema", "vistoria ok", "tudo ok", "sem alteracao", "sem avaria")
    positivos = ("problema informado", "oficina", "manutenc", "avaria", "defeito", "vazamento", "quebr", "reprov", "trocar", "reparar")
    tem_neg = any(n in norm_p for n in negativos)
    tem_pos = any(p in norm_p for p in positivos)
    tem_prob_obs = 1 if (tem_pos and not tem_neg) else 0

    return {
        "obsv_clean": txt,
        "auditor_usuario": auditor,
        "auditoria_dt": aud_dt,
        "auditoria_parecer": parecer,
        "tem_problema_obs": tem_prob_obs,
    }


def _normalizar_cabecalho_chave(col: str) -> str:
    c = _norm_ascii(col).lower()
    c = re.sub(r"[^a-z0-9]+", "_", c).strip("_")
    return c


def _decodificar_texto_csv(conteudo: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            return conteudo.decode(enc)
        except UnicodeDecodeError:
            continue
    return conteudo.decode("latin-1", errors="replace")


def _normalizar_registro_bruto(row_norm: Dict[str, Any], lote_id: str, agora_str: str) -> Optional[Dict[str, Any]]:
    data_iso = _parse_data_iso(row_norm.get("data"))
    placa = formatar_placa_hifen(row_norm.get("placa"))
    filial = normalizar_filial_codigo(row_norm.get("filial"))
    if not data_iso or not placa:
        return None

    hora = _parse_hora(row_norm.get("hora"))
    vistoria_dt = f"{data_iso} {hora}:00"
    hh_int = int(hora[:2])
    mm_int = int(hora[3:5])
    turno_est = "DIURNO" if (hh_int * 60 + mm_int) < (13 * 60 + 30) else "NOTURNO"

    ordem = re.sub(r"\s+", "", str(row_norm.get("ordem") or ""))
    if ordem.isdigit() and len(ordem) < 6:
        ordem = ordem.zfill(6)

    protheus = re.sub(r"\s+", "", str(row_norm.get("protheus") or ""))
    if protheus.isdigit() and len(protheus) < 6:
        protheus = protheus.zfill(6)

    resp = str(row_norm.get("resp") or row_norm.get("responsavel") or "").strip()
    visto = str(row_norm.get("visto") or "").strip().upper()
    if visto not in ("S", "N"):
        visto = "S" if visto in ("SIM", "OK", "1", "TRUE") else ""

    recno_id = re.sub(r"\s+", "", str(row_norm.get("id") or row_norm.get("recno") or ""))
    if not recno_id:
        base_h = f"{filial}|{data_iso}|{hora}|{placa}|{ordem}"
        recno_id = "H" + hashlib.sha1(base_h.encode("utf-8")).hexdigest()[:14]

    nc_raw = re.sub(r"\s+", " ", str(row_norm.get("nao_conformidades") or row_norm.get("naoconformidades") or "")).strip()
    itens_nc, grav_max = parse_nao_conformidades(nc_raw)
    qtd_nc = len(itens_nc)

    obsv_info = parse_obsv_auditoria(row_norm.get("obsv") or row_norm.get("observacao") or "")
    if obsv_info["tem_problema_obs"] and grav_max == "NENHUMA":
        grav_max = "MODERADA"

    tem_problema = 1 if (qtd_nc > 0 or obsv_info["tem_problema_obs"] == 1) else 0
    anomalia_massa = 1 if qtd_nc >= 15 else 0

    info_fil = resolver_info_filial(filial)

    return {
        "recno_id": recno_id,
        "lote_id": lote_id,
        "data_iso": data_iso,
        "hora": hora,
        "vistoria_dt": vistoria_dt,
        "turno_estimado": turno_est,
        "placa": placa,
        "ordem": ordem,
        "filial_codigo": filial,
        "contrato_id": info_fil.get("contrato_id") or "",
        "responsavel": resp,
        "protheus": protheus,
        "visto": visto,
        "nao_conformidades_raw": nc_raw,
        "itens_nc_json": json.dumps(itens_nc, ensure_ascii=False),
        "qtd_nc": qtd_nc,
        "gravidade_max": grav_max,
        "obsv_raw": obsv_info["obsv_clean"],
        "auditor_usuario": obsv_info["auditor_usuario"],
        "auditoria_dt": obsv_info["auditoria_dt"],
        "auditoria_parecer": obsv_info["auditoria_parecer"],
        "tem_problema_obs": obsv_info["tem_problema_obs"],
        "tem_problema": tem_problema,
        "anomalia_massa": anomalia_massa,
        "atualizado_em": agora_str,
    }


def _upsert_vistorias_registros(registros: List[Dict[str, Any]], lote_meta: Dict[str, Any]) -> Dict[str, Any]:
    if not registros:
        return {
            "lote_id": lote_meta["id"],
            "qtd_lidos": 0,
            "qtd_novos": 0,
            "qtd_atualizados": 0,
            "filiais": [],
            "data_min": "",
            "data_max": "",
        }

    # Deduplica dentro do mesmo lote mantendo a ocorrência mais rica
    dedup: Dict[str, Dict[str, Any]] = {}
    for r in registros:
        rid = r["recno_id"]
        prev = dedup.get(rid)
        if not prev or (r["visto"] and not prev["visto"]) or (len(r["obsv_raw"]) > len(prev["obsv_raw"])):
            dedup[rid] = r
    lista = list(dedup.values())

    filiais_set = sorted({r["filial_codigo"] for r in lista if r["filial_codigo"]})
    datas = sorted({r["data_iso"] for r in lista if r["data_iso"]})
    data_min = datas[0] if datas else ""
    data_max = datas[-1] if datas else ""

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                # Verifica quantos recno_id já existem para computar novos vs atualizados
                existentes: Set[str] = set()
                ids = [r["recno_id"] for r in lista]
                for i in range(0, len(ids), 400):
                    chunk = ids[i:i + 400]
                    ph = ",".join(["?"] * len(chunk))
                    rows_ex = conn.execute(
                        f"SELECT recno_id FROM vistorias_registros WHERE recno_id IN ({ph})",
                        chunk,
                    ).fetchall()
                    for rx in rows_ex:
                        existentes.add(str(rx["recno_id"]))

                qtd_novos = sum(1 for rid in ids if rid not in existentes)
                qtd_atualizados = len(ids) - qtd_novos

                conn.execute(
                    """
                    INSERT INTO vistorias_lotes
                    (id, origem, nome_arquivo, filiais_json, data_min, data_max, qtd_lidos, qtd_novos, qtd_atualizados, criado_em)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        lote_meta["id"],
                        lote_meta["origem"],
                        lote_meta["nome_arquivo"],
                        json.dumps(filiais_set, ensure_ascii=False),
                        data_min,
                        data_max,
                        len(lista),
                        qtd_novos,
                        qtd_atualizados,
                        lote_meta["criado_em"],
                    ),
                )

                sql_upsert = """
                    INSERT INTO vistorias_registros (
                        recno_id, lote_id, data_iso, hora, vistoria_dt, turno_estimado,
                        placa, ordem, filial_codigo, contrato_id, responsavel,
                        protheus, visto, nao_conformidades_raw, itens_nc_json, qtd_nc,
                        gravidade_max, obsv_raw, auditor_usuario, auditoria_dt,
                        auditoria_parecer, tem_problema_obs, tem_problema, anomalia_massa,
                        atualizado_em
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (recno_id) DO UPDATE SET
                        lote_id = CASE
                            WHEN COALESCE(excluded.visto, '') <> '' OR COALESCE(vistorias_registros.visto, '') = '' THEN excluded.lote_id
                            ELSE vistorias_registros.lote_id
                        END,
                        data_iso = excluded.data_iso,
                        hora = excluded.hora,
                        vistoria_dt = excluded.vistoria_dt,
                        turno_estimado = excluded.turno_estimado,
                        placa = excluded.placa,
                        ordem = CASE WHEN excluded.ordem <> '' THEN excluded.ordem ELSE vistorias_registros.ordem END,
                        filial_codigo = CASE WHEN excluded.filial_codigo <> '' THEN excluded.filial_codigo ELSE vistorias_registros.filial_codigo END,
                        contrato_id = CASE WHEN excluded.contrato_id <> '' THEN excluded.contrato_id ELSE vistorias_registros.contrato_id END,
                        responsavel = CASE WHEN excluded.responsavel <> '' THEN excluded.responsavel ELSE vistorias_registros.responsavel END,
                        protheus = CASE WHEN excluded.protheus <> '' THEN excluded.protheus ELSE vistorias_registros.protheus END,
                        visto = CASE WHEN excluded.visto <> '' THEN excluded.visto ELSE vistorias_registros.visto END,
                        nao_conformidades_raw = CASE WHEN excluded.nao_conformidades_raw <> '' THEN excluded.nao_conformidades_raw ELSE vistorias_registros.nao_conformidades_raw END,
                        itens_nc_json = CASE WHEN excluded.qtd_nc > 0 THEN excluded.itens_nc_json ELSE vistorias_registros.itens_nc_json END,
                        qtd_nc = CASE WHEN excluded.qtd_nc > 0 THEN excluded.qtd_nc ELSE vistorias_registros.qtd_nc END,
                        gravidade_max = CASE WHEN excluded.qtd_nc > 0 OR excluded.tem_problema_obs = 1 THEN excluded.gravidade_max ELSE vistorias_registros.gravidade_max END,
                        obsv_raw = CASE WHEN excluded.obsv_raw <> '' THEN excluded.obsv_raw ELSE vistorias_registros.obsv_raw END,
                        auditor_usuario = CASE WHEN excluded.auditor_usuario <> '' THEN excluded.auditor_usuario ELSE vistorias_registros.auditor_usuario END,
                        auditoria_dt = CASE WHEN excluded.auditoria_dt <> '' THEN excluded.auditoria_dt ELSE vistorias_registros.auditoria_dt END,
                        auditoria_parecer = CASE WHEN excluded.auditoria_parecer <> '' THEN excluded.auditoria_parecer ELSE vistorias_registros.auditoria_parecer END,
                        tem_problema_obs = CASE WHEN excluded.obsv_raw <> '' THEN excluded.tem_problema_obs ELSE vistorias_registros.tem_problema_obs END,
                        tem_problema = CASE WHEN excluded.tem_problema = 1 OR vistorias_registros.tem_problema = 1 THEN 1 ELSE 0 END,
                        anomalia_massa = CASE WHEN excluded.qtd_nc > 0 THEN excluded.anomalia_massa ELSE vistorias_registros.anomalia_massa END,
                        atualizado_em = excluded.atualizado_em
                """
                params = [
                    (
                        r["recno_id"], r["lote_id"], r["data_iso"], r["hora"], r["vistoria_dt"],
                        r["turno_estimado"], r["placa"], r["ordem"], r["filial_codigo"], r["contrato_id"],
                        r["responsavel"], r["protheus"], r["visto"], r["nao_conformidades_raw"],
                        r["itens_nc_json"], r["qtd_nc"], r["gravidade_max"], r["obsv_raw"],
                        r["auditor_usuario"], r["auditoria_dt"], r["auditoria_parecer"],
                        r["tem_problema_obs"], r["tem_problema"], r["anomalia_massa"], r["atualizado_em"],
                    )
                    for r in lista
                ]
                conn.executemany(sql_upsert, params)
        finally:
            conn.close()

    return {
        "lote_id": lote_meta["id"],
        "qtd_lidos": len(lista),
        "qtd_novos": qtd_novos,
        "qtd_atualizados": qtd_atualizados,
        "filiais": [resolver_info_filial(f) for f in filiais_set],
        "data_min": data_min,
        "data_max": data_max,
    }


def importar_csvs_vistorias(arquivos: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Recebe lista de {filename, content_base64 / text}, trata todos os CSVs e persiste no banco."""
    if not arquivos or not isinstance(arquivos, list):
        raise ValueError("Envie ao menos um arquivo CSV exportado do GirosPlus.")

    agora_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    todos_registros: List[Dict[str, Any]] = []
    nomes_arq: List[str] = []
    linhas_descartadas = 0
    erros_arquivos: List[str] = []

    for arq in arquivos:
        fname = str(arq.get("filename") or arq.get("name") or "vistorias.csv").strip()
        raw_text = arq.get("text")
        if raw_text is None:
            b64 = str(arq.get("content_base64") or "").strip()
            if "," in b64 and b64.startswith("data:"):
                b64 = b64.split(",", 1)[1]
            if not b64:
                erros_arquivos.append(f"{fname}: arquivo vazio.")
                continue
            raw_bytes = base64.b64decode(b64)
            txt = _decodificar_texto_csv(raw_bytes)
        else:
            txt = str(raw_text)

        txt = txt.lstrip("\ufeff").strip()
        if not txt:
            erros_arquivos.append(f"{fname}: conteúdo vazio.")
            continue

        # Detecta delimitador pela linha de cabeçalho
        primeira_linha = txt.splitlines()[0] if txt.splitlines() else ""
        delim = ";" if primeira_linha.count(";") > primeira_linha.count(",") else ","
        if "\t" in primeira_linha and primeira_linha.count("\t") >= 4:
            delim = "\t"

        reader = csv.DictReader(io.StringIO(txt), delimiter=delim)
        if not reader.fieldnames:
            erros_arquivos.append(f"{fname}: cabeçalho CSV inválido.")
            continue

        col_map: Dict[str, str] = {}
        for orig_col in reader.fieldnames:
            if orig_col is None:
                continue
            k_norm = _normalizar_cabecalho_chave(orig_col)
            col_map[orig_col] = k_norm

        lote_id = secrets.token_hex(8)
        nomes_arq.append(fname)
        for raw_row in reader:
            row_norm: Dict[str, Any] = {}
            for orig_k, norm_k in col_map.items():
                row_norm[norm_k] = raw_row.get(orig_k)
            reg = _normalizar_registro_bruto(row_norm, lote_id=lote_id, agora_str=agora_str)
            if reg is None:
                linhas_descartadas += 1
                continue
            todos_registros.append(reg)

    if not todos_registros:
        msg_err = "; ".join(erros_arquivos) if erros_arquivos else "Nenhuma linha válida de vistoria encontrada no(s) CSV(s)."
        raise ValueError(msg_err)

    lote_id_final = todos_registros[0]["lote_id"]
    for r in todos_registros:
        r["lote_id"] = lote_id_final

    nome_lote = nomes_arq[0] if len(nomes_arq) == 1 else f"{len(nomes_arq)} arquivos ({nomes_arq[0]} ...)"
    res = _upsert_vistorias_registros(
        todos_registros,
        {
            "id": lote_id_final,
            "origem": "CSV_UPLOAD",
            "nome_arquivo": nome_lote,
            "criado_em": agora_str,
        },
    )
    res["arquivos_processados"] = len(nomes_arq)
    res["linhas_descartadas"] = linhas_descartadas
    res["avisos"] = erros_arquivos
    return res


def importar_saidas_manuais(texto_ou_csv: str, filial_padrao: str = "", data_padrao: str = "") -> Dict[str, Any]:
    """
    Importa saídas manuais de portaria (para unidades sem telemetria GPS ou reforço de portaria).
    Aceita CSV com colunas: Data, Filial, Placa, Turno, Hora_Saida/Saida, Hora_Chegada/Chegada, Motorista, Setor.
    """
    txt = str(texto_ou_csv or "").lstrip("\ufeff").strip()
    if not txt:
        raise ValueError("Conteúdo de saídas de portaria vazio.")

    primeira = txt.splitlines()[0]
    delim = ";" if primeira.count(";") >= primeira.count(",") else ","
    if "\t" in primeira and primeira.count("\t") >= 2:
        delim = "\t"

    reader = csv.DictReader(io.StringIO(txt), delimiter=delim)
    if not reader.fieldnames:
        raise ValueError("Cabeçalho inválido para saídas de portaria.")

    col_map = {c: _normalizar_cabecalho_chave(c) for c in reader.fieldnames if c}
    agora_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    itens: List[Tuple[Any, ...]] = []
    filial_def = normalizar_filial_codigo(filial_padrao)
    data_def = _parse_data_iso(data_padrao)

    for raw in reader:
        rn = {col_map[k]: raw.get(k) for k in col_map}
        placa = formatar_placa_hifen(rn.get("placa") or rn.get("veiculo"))
        if not placa:
            continue
        filial = normalizar_filial_codigo(rn.get("filial") or filial_def)
        if not filial:
            continue
        data_iso = _parse_data_iso(rn.get("data") or data_def)
        if not data_iso:
            continue
        hora_s = _parse_hora(rn.get("hora_saida") or rn.get("saida") or rn.get("hora") or "05:00")
        hora_c = str(rn.get("hora_chegada") or rn.get("chegada") or "").strip()
        chegada_dt = f"{data_iso} {_parse_hora(hora_c)}:00" if hora_c else ""
        turno_raw = _norm_ascii(rn.get("turno") or "").upper()
        if "NOT" in turno_raw or turno_raw == "N":
            turno = "NOTURNO"
        elif "DIU" in turno_raw or turno_raw == "D":
            turno = "DIURNO"
        else:
            turno = "DIURNO" if int(hora_s[:2]) < 15 else "NOTURNO"
        motorista = str(rn.get("motorista") or "").strip()
        setor = str(rn.get("setor") or rn.get("rota") or "").strip()
        info_fil = resolver_info_filial(filial)
        chave = f"{filial}|{data_iso}|{placa}|{turno}"
        itens.append((
            chave, filial, info_fil.get("contrato_id") or "",
            data_iso, placa, turno, f"{data_iso} {hora_s}:00", chegada_dt,
            motorista, setor, "PORTARIA_CSV", agora_str,
        ))

    if not itens:
        raise ValueError("Nenhuma saída de veículo válida encontrada (verifique colunas Placa, Data, Filial, Hora Saída).")

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.executemany(
                    """
                    INSERT INTO vistorias_saidas_manuais
                    (chave, filial_codigo, contrato_id, data_iso, placa, turno, saida_dt, chegada_dt, motorista, setor_rota, origem, criado_em)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (chave) DO UPDATE SET
                        saida_dt = excluded.saida_dt,
                        chegada_dt = excluded.chegada_dt,
                        motorista = excluded.motorista,
                        setor_rota = excluded.setor_rota,
                        criado_em = excluded.criado_em
                    """,
                    itens,
                )
        finally:
            conn.close()

    return {"qtd_importados": len(itens)}


def importar_agendamentos_texto(texto_ou_csv: str) -> Dict[str, Any]:
    """Importa agendamentos colados/exportados da tabela vistorias-agendamentos-list (Placa, Agenda, Etapa, Filial, Ordem, Data)."""
    txt = str(texto_ou_csv or "").lstrip("\ufeff").strip()
    if not txt:
        raise ValueError("Conteúdo de agendamentos vazio.")
    linhas = [l for l in txt.splitlines() if l.strip()]
    if not linhas:
        raise ValueError("Nenhuma linha encontrada.")

    agora_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    itens: List[Tuple[Any, ...]] = []
    primeira = linhas[0]
    delim = "\t" if "\t" in primeira else (";" if primeira.count(";") > primeira.count(",") else ",")
    tem_header = any(k in _norm_ascii(primeira).lower() for k in ("placa", "agenda", "etapa"))

    if tem_header:
        reader = csv.DictReader(io.StringIO(txt), delimiter=delim)
        col_map = {c: _normalizar_cabecalho_chave(c) for c in (reader.fieldnames or []) if c}
        rows_iter = [{col_map[k]: r.get(k) for k in col_map} for r in reader]
    else:
        rows_iter = []
        for l in linhas:
            cols = [c.strip() for c in l.split(delim)]
            if len(cols) >= 5:
                rows_iter.append({
                    "placa": cols[0],
                    "agenda": cols[1],
                    "etapa": cols[2],
                    "filial": cols[3],
                    "ordem": cols[4],
                    "data": cols[5] if len(cols) > 5 else "",
                })

    for rn in rows_iter:
        placa = formatar_placa_hifen(rn.get("placa"))
        filial = normalizar_filial_codigo(rn.get("filial"))
        if not placa or not filial:
            continue
        agenda_iso = _parse_data_iso(rn.get("agenda"))
        data_reg_iso = _parse_data_iso(rn.get("data"))
        etapa_raw = str(rn.get("etapa") or "").strip()
        m_et = re.match(r"^(\d{4,6})\s*[-–]?\s*(.+)$", etapa_raw)
        etapa_cod = m_et.group(1).zfill(6) if m_et else ""
        etapa_desc = m_et.group(2).strip() if m_et else etapa_raw
        ordem = re.sub(r"\s+", "", str(rn.get("ordem") or ""))
        if ordem.isdigit() and len(ordem) < 6:
            ordem = ordem.zfill(6)
        info_fil = resolver_info_filial(filial)
        chave = f"{placa}|{filial}|{ordem}|{etapa_cod or etapa_desc[:24]}"
        itens.append((
            chave, placa, agenda_iso, etapa_cod, etapa_desc,
            filial, info_fil.get("contrato_id") or "", ordem, data_reg_iso, agora_str,
        ))

    if not itens:
        raise ValueError("Nenhum agendamento válido encontrado.")

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.executemany(
                    """
                    INSERT INTO vistorias_agendamentos
                    (chave, placa, agenda_iso, etapa_codigo, etapa_descricao, filial_codigo, contrato_id, ordem, data_registro_iso, atualizado_em)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (chave) DO UPDATE SET
                        agenda_iso = excluded.agenda_iso,
                        etapa_descricao = excluded.etapa_descricao,
                        data_registro_iso = excluded.data_registro_iso,
                        atualizado_em = excluded.atualizado_em
                    """,
                    itens,
                )
        finally:
            conn.close()

    return {"qtd_agendamentos": len(itens)}


# ==============================================================================
# 3. CONECTOR GIROSPLUS 100% SOMENTE LEITURA (1 FILIAL x 1 DIA POR VEZ)
# ==============================================================================

def _extrair_celulas_tabela_adianti(html_body: str) -> Tuple[List[List[str]], int]:
    """Extrai linhas <tr> e total de registros (.tpagenavigation_resume) do HTML do Adianti sem dependências extras."""
    total_regs = 0
    m_res = re.search(r"(\d+)\s+a\s+(\d+)\s+de\s+([\d\.]+)\s+registros", html_body, flags=re.IGNORECASE)
    if m_res:
        total_regs = int(m_res.group(3).replace(".", ""))

    m_tbody = re.search(r"<tbody[^>]*>([\s\S]*?)</tbody>", html_body, flags=re.IGNORECASE)
    if not m_tbody:
        return [], total_regs
    tbody_html = m_tbody.group(1)

    linhas_out: List[List[str]] = []
    for m_tr in re.finditer(r"<tr[^>]*>([\s\S]*?)</tr>", tbody_html, flags=re.IGNORECASE):
        tr_html = m_tr.group(1)
        if 'class="child"' in tr_html or "class='child'" in tr_html:
            continue
        celulas: List[str] = []
        for m_td in re.finditer(r"<td([^>]*)>([\s\S]*?)</td>", tr_html, flags=re.IGNORECASE):
            attrs = m_td.group(1) or ""
            if "action" in attrs.lower():
                continue
            raw_inner = re.sub(r"<[^>]+>", " ", m_td.group(2))
            txt = html_lib.unescape(re.sub(r"\s+", " ", raw_inner)).strip()
            celulas.append(txt)
        if celulas:
            linhas_out.append(celulas)
    return linhas_out, total_regs


def _resolver_datas_periodo(modo: str, data_ref: Optional[str], data_ini: Optional[str], data_fim: Optional[str]) -> Tuple[str, str, List[str]]:
    hoje_s = datetime.now().strftime("%Y-%m-%d")
    modo_n = str(modo or "dia").lower().strip()
    if modo_n == "semana":
        base_s = _parse_data_iso(data_ref or data_fim or hoje_s) or hoje_s
        dt_b = datetime.strptime(base_s, "%Y-%m-%d").date()
        # Semana de 7 dias terminando na data base (ou segunda->domingo? melhor últimos 7 dias até dt_b, ou seg-dom; se dt_b for hoje, últimos 7 dias)
        d0 = dt_b - timedelta(days=6)
        d1 = dt_b
    elif modo_n == "periodo":
        d0_s = _parse_data_iso(data_ini or data_ref or hoje_s) or hoje_s
        d1_s = _parse_data_iso(data_fim or data_ini or hoje_s) or d0_s
        d0 = datetime.strptime(d0_s, "%Y-%m-%d").date()
        d1 = datetime.strptime(d1_s, "%Y-%m-%d").date()
        if d1 < d0:
            d0, d1 = d1, d0
        if (d1 - d0).days > 31:
            raise ValueError("O período máximo por análise é de 31 dias.")
    else:
        base_s = _parse_data_iso(data_ref or data_ini or hoje_s) or hoje_s
        d0 = datetime.strptime(base_s, "%Y-%m-%d").date()
        d1 = d0

    dias = []
    cur = d0
    while cur <= d1:
        dias.append(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    return d0.strftime("%Y-%m-%d"), d1.strftime("%Y-%m-%d"), dias


def resolver_escopo_filiais(escopo: str) -> Dict[str, Any]:
    esc = str(escopo or "all").strip()
    if esc in ("", "all", "todas"):
        return {
            "escopo": "all",
            "titulo": "Todas as Cidades e Unidades (23 Filiais)",
            "filiais": [f["codigo"] for f in FILIAIS_OFICIAIS] + list(FILIAIS_LEGADAS_CONTRATO.keys()),
            "contratos": [c["contrato_id"] for c in CONTRATOS_OPERACIONAIS],
            "filial_unica": None,
            "contrato_unico": None,
        }
    if esc == "telemetria":
        return {
            "escopo": "telemetria",
            "titulo": "Todas as Cidades com Telemetria Inlog/Rascol (12 Contratos)",
            "filiais": [f["codigo"] for f in FILIAIS_OFICIAIS if f["tem_telemetria"]] + list(FILIAIS_LEGADAS_CONTRATO.keys()),
            "contratos": [c["contrato_id"] for c in CONTRATOS_OPERACIONAIS],
            "filial_unica": None,
            "contrato_unico": None,
        }
    if esc.startswith("contrato:") or esc.lower() in CONTRATOS_MAP:
        cid = esc.split(":", 1)[1].lower().strip() if esc.startswith("contrato:") else esc.lower().strip()
        c_info = CONTRATOS_MAP.get(cid)
        if not c_info:
            raise ValueError(f"Contrato desconhecido: {cid}")
        fils = list(c_info["filiais"])
        for leg_cod, (_, leg_cid) in FILIAIS_LEGADAS_CONTRATO.items():
            if leg_cid == cid and leg_cod not in fils:
                fils.append(leg_cod)
        return {
            "escopo": f"contrato:{cid}",
            "titulo": f"{c_info['nome']} ({c_info['codigos_label']})",
            "filiais": fils,
            "contratos": [cid],
            "filial_unica": None,
            "contrato_unico": cid,
        }
    cod = normalizar_filial_codigo(esc)
    info = resolver_info_filial(cod)
    cid = info.get("contrato_id") or ""
    return {
        "escopo": cod,
        "titulo": f"{cod} — {info['nome']}",
        "filiais": [cod],
        "contratos": [cid] if cid else [],
        "filial_unica": cod,
        "contrato_unico": cid or None,
    }


def sincronizar_girosplus_readonly(
    filiais: List[str],
    data_ini: str,
    data_fim: str,
    username: Optional[str] = None,
    password: Optional[str] = None,
    incluir_agendamentos: bool = True,
    progress_cb: Optional[Callable[[Dict[str, Any]], None]] = None,
) -> Dict[str, Any]:
    """
    Sincroniza vistorias e agendamentos do GirosPlus em modo ESTRITAMENTE SOMENTE LEITURA.
    Executa 1 filial x 1 dia por iteração usando a listagem paginada (sem onExportCSV lento).
    """
    user_eff = str(username or os.getenv("GIROS_USERNAME", "")).strip()
    pass_eff = str(password or os.getenv("GIROS_PASSWORD", "")).strip()
    if not user_eff or not pass_eff:
        raise ValueError("Informe o Login e Senha do GirosPlus (ou configure GIROS_USERNAME / GIROS_PASSWORD no .env).")

    d_ini, d_fim, dias = _resolver_datas_periodo("periodo", None, data_ini, data_fim)
    filiais_norm = [normalizar_filial_codigo(f) for f in (filiais or []) if normalizar_filial_codigo(f)]
    if not filiais_norm:
        raise ValueError("Selecione ao menos uma filial para sincronizar.")

    base = GIROS_DEFAULT_BASE_URL
    sess = requests.Session()
    sess.headers.update({
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) SistemaLC-ReadOnly/1.0",
        "Accept-Language": "pt-BR,pt;q=0.9",
    })

    def _emit(pct: float, msg: str, concl: int = 0, tot: int = 1) -> None:
        if progress_cb:
            progress_cb({
                "progresso_pct": round(min(99.0, pct), 1),
                "mensagem": msg,
                "etapas_concluidas": concl,
                "etapas_total": tot,
            })

    total_etapas = len(filiais_norm) * len(dias) + (len(filiais_norm) if incluir_agendamentos else 0)
    _emit(2.0, "Autenticando no GirosPlus (somente leitura)...", 0, total_etapas)

    # 1. GET login-form para iniciar cookie PHPSESSID e inspecionar campos do formulário
    r_login_page = sess.get(f"{base}/login-form", timeout=20)
    r_login_page.raise_for_status()
    m_user_inp = re.search(r'<input[^>]+name=["\']([^"\']*(?:login|user)[^"\']*)["\']', r_login_page.text, flags=re.IGNORECASE)
    m_pwd_inp = re.search(r'<input[^>]+type=["\']password["\'][^>]+name=["\']([^"\']+)["\']', r_login_page.text, flags=re.IGNORECASE)
    if not m_pwd_inp:
        m_pwd_inp = re.search(r'<input[^>]+name=["\']([^"\']+)["\'][^>]+type=["\']password["\']', r_login_page.text, flags=re.IGNORECASE)
    user_field = m_user_inp.group(1) if m_user_inp else "login"
    pwd_field = m_pwd_inp.group(1) if m_pwd_inp else "password"

    r_auth = sess.post(
        f"{base}/xhr-login-form?method=onLogin&static=1",
        data={user_field: user_eff, pwd_field: pass_eff},
        headers={"X-Requested-With": "XMLHttpRequest", "Referer": f"{base}/login-form"},
        timeout=25,
    )
    r_auth.raise_for_status()
    if "senha incorreta" in _norm_ascii(r_auth.text).lower() or "usuario nao encontrado" in _norm_ascii(r_auth.text).lower() or "invalido" in _norm_ascii(r_auth.text).lower():
        raise ValueError("Credenciais inválidas no GirosPlus.")

    # Confirma acesso à tela de vistorias-list
    r_check = sess.get(f"{base}/xhr-vistorias-list", headers={"X-Requested-With": "XMLHttpRequest"}, timeout=25)
    if "login-form" in r_check.url or 'name="form_login"' in r_check.text.lower():
        raise ValueError("Sessão do GirosPlus não autorizada após o login.")

    agora_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lote_id = secrets.token_hex(8)
    registros_coletados: List[Dict[str, Any]] = []
    agendamentos_txt_lines: List[str] = []
    avisos: List[str] = []
    etapa_idx = 0

    try:
        for fil in filiais_norm:
            info_f = resolver_info_filial(fil)
            for dia_iso in dias:
                etapa_idx += 1
                dia_br = datetime.strptime(dia_iso, "%Y-%m-%d").strftime("%d/%m/%Y")
                _emit(
                    5.0 + (etapa_idx / max(1, total_etapas)) * 88.0,
                    f"Lendo {info_f['nome']} ({fil}) em {dia_br}...",
                    etapa_idx - 1,
                    total_etapas,
                )
                try:
                    r_search = sess.post(
                        f"{base}/xhr-vistorias-list?method=onSearch",
                        data={
                            "ZBO_FILIAL": fil,
                            "ZBO_CHECK": "",
                            "ZBO_PLACA": "",
                            "ZBO_USUGIR": "",
                            "ZBO_TTF": "",
                            "R_E_C_N_O_": "",
                            "ZBO_DATA_DE": dia_br,
                            "ZBO_DATA_ATE": dia_br,
                        },
                        headers={"X-Requested-With": "XMLHttpRequest", "Referer": f"{base}/vistorias-list"},
                        timeout=30,
                    )
                    if r_search.status_code != 200:
                        avisos.append(f"{fil} {dia_br}: HTTP {r_search.status_code}")
                        continue

                    rows_p1, total_regs = _extrair_celulas_tabela_adianti(r_search.text)
                    if total_regs > 800:
                        avisos.append(f"{fil} {dia_br}: retorno alto ({total_regs} registros) — ignorado por segurança.")
                        continue

                    todas_linhas = list(rows_p1)
                    offset = 10
                    page_num = 2
                    while offset < total_regs and page_num <= 80:
                        first_page = ((page_num - 1) // 10) * 10 + 1
                        r_pg = sess.get(
                            f"{base}/xhr-vistorias-list?register_state=false&offset={offset}&limit=10&page={page_num}&first_page={first_page}&order=",
                            headers={"X-Requested-With": "XMLHttpRequest", "Referer": f"{base}/vistorias-list"},
                            timeout=25,
                        )
                        if r_pg.status_code != 200:
                            break
                        rows_pg, _ = _extrair_celulas_tabela_adianti(r_pg.text)
                        if not rows_pg:
                            break
                        todas_linhas.extend(rows_pg)
                        offset += 10
                        page_num += 1

                    for cells in todas_linhas:
                        # Ordem esperada das 11 colunas na tabela do GirosPlus:
                        # Data, Hora, Placa, Ordem, Filial, Resp., Protheus, ID, Visto, Nao Conformidades, Obsv
                        if len(cells) < 8:
                            continue
                        row_norm = {
                            "data": cells[0],
                            "hora": cells[1],
                            "placa": cells[2],
                            "ordem": cells[3],
                            "filial": cells[4] or fil,
                            "resp": cells[5],
                            "protheus": cells[6],
                            "id": cells[7],
                            "visto": cells[8] if len(cells) > 8 else "",
                            "nao_conformidades": cells[9] if len(cells) > 9 else "",
                            "obsv": cells[10] if len(cells) > 10 else "",
                        }
                        # Trava de segurança: só aceita datas da janela solicitada
                        dt_row_iso = _parse_data_iso(row_norm["data"])
                        if dt_row_iso != dia_iso:
                            continue
                        reg = _normalizar_registro_bruto(row_norm, lote_id=lote_id, agora_str=agora_str)
                        if reg:
                            registros_coletados.append(reg)
                except Exception as exc_day:
                    avisos.append(f"{fil} {dia_br}: {exc_day}")

            if incluir_agendamentos:
                etapa_idx += 1
                _emit(
                    5.0 + (etapa_idx / max(1, total_etapas)) * 88.0,
                    f"Lendo agendamentos de {info_f['nome']} ({fil})...",
                    etapa_idx - 1,
                    total_etapas,
                )
                try:
                    r_ag = sess.post(
                        f"{base}/xhr-vistorias-agendamentos-list?method=onSearch",
                        data={"ZBP_FILIAL": fil, "ZBP_CHECK": "", "ZBO_PLACA": ""},
                        headers={"X-Requested-With": "XMLHttpRequest", "Referer": f"{base}/vistorias-agendamentos-list"},
                        timeout=25,
                    )
                    if r_ag.status_code == 200:
                        rows_ag, tot_ag = _extrair_celulas_tabela_adianti(r_ag.text)
                        ag_all = list(rows_ag)
                        off_ag = 10
                        pg_ag = 2
                        while off_ag < min(tot_ag, 200) and pg_ag <= 20:
                            fp_ag = ((pg_ag - 1) // 10) * 10 + 1
                            r_agp = sess.get(
                                f"{base}/xhr-vistorias-agendamentos-list?register_state=false&offset={off_ag}&limit=10&page={pg_ag}&first_page={fp_ag}&order=",
                                headers={"X-Requested-With": "XMLHttpRequest", "Referer": f"{base}/vistorias-agendamentos-list"},
                                timeout=20,
                            )
                            if r_agp.status_code != 200:
                                break
                            r_pg_ag, _ = _extrair_celulas_tabela_adianti(r_agp.text)
                            if not r_pg_ag:
                                break
                            ag_all.extend(r_pg_ag)
                            off_ag += 10
                            pg_ag += 1
                        for c_ag in ag_all:
                            if len(c_ag) >= 5:
                                agendamentos_txt_lines.append("\t".join(c_ag[:6]))
                except Exception as exc_ag:
                    avisos.append(f"Agendamentos {fil}: {exc_ag}")
    finally:
        try:
            sess.get(f"{base}/login-form?method=onLogout&static=1", timeout=8)
        except Exception:
            pass

    _emit(95.0, "Salvando registros tratados no banco...", total_etapas, total_etapas)
    res_up = _upsert_vistorias_registros(
        registros_coletados,
        {
            "id": lote_id,
            "origem": "GIROS_SYNC",
            "nome_arquivo": f"Sync GirosPlus ({len(filiais_norm)} filial(is), {d_ini} a {d_fim})",
            "criado_em": agora_str,
        },
    )

    qtd_ag = 0
    if agendamentos_txt_lines:
        res_ag = importar_agendamentos_texto("\n".join(agendamentos_txt_lines))
        qtd_ag = res_ag.get("qtd_agendamentos", 0)

    res_up["qtd_agendamentos"] = qtd_ag
    res_up["avisos"] = avisos
    res_up["periodo"] = {"data_ini": d_ini, "data_fim": d_fim}
    return res_up


# ==============================================================================
# 4. MOTOR DE CRUZAMENTO: SAÍDAS DE VEÍCULOS x VISTORIAS x AUDITORIA x PROTHEUS
# ==============================================================================

def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * (math.sin(dl / 2.0) ** 2)
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def _extrair_saidas_caminhao_painel(cam: Dict[str, Any], data_iso: str) -> List[Dict[str, Any]]:
    """Extrai 1 ou 2 eventos de saída operacional de um caminhão do painel_tempos."""
    placa = formatar_placa_hifen(cam.get("placa"))
    if not placa:
        return []
    km_tot = float(cam.get("km_rodado_total") or 0.0)
    tempo_set = float(cam.get("tempo_setor_s") or 0.0)
    saida_str = str(cam.get("saida_garagem") or "").strip()
    if not saida_str and km_tot < 0.3 and tempo_set <= 0:
        return []

    turno_cam = str(cam.get("turno") or "DIURNO").upper()
    timeline = cam.get("timeline") or []
    motorista = str(cam.get("motorista") or "Não informado")
    tipo_veic = str(cam.get("tipo_veiculo") or "Coletor").strip()
    setores_nomes = ", ".join(
        str(sa.get("codigo") or "") for sa in (cam.get("setores_atendidos") or []) if sa.get("codigo")
    )

    saidas: List[Dict[str, Any]] = []
    if turno_cam == "AMBOS" and timeline:
        # Procura 1ª saída diurna, retorno longo à garagem (>= 20min) e 2ª saída noturna
        bl_fora_manha = [b for b in timeline if b.get("estado") in ("TRAJETO", "SETOR", "ATERRO") and (_parse_dt_str(b.get("inicio")) or datetime.max).hour < 13]
        bl_gar_meio = [
            b for b in timeline
            if b.get("estado") == "GARAGEM"
            and float(b.get("duracao_s") or 0) >= 1200.0
            and (_parse_dt_str(b.get("inicio")) or datetime.min).hour >= 10
            and (_parse_dt_str(b.get("fim")) or datetime.max).hour <= 21
        ]
        if bl_fora_manha and bl_gar_meio:
            gar_fim_dt = _parse_dt_str(bl_gar_meio[0].get("fim"))
            bl_fora_tarde = [
                b for b in timeline
                if b.get("estado") in ("TRAJETO", "SETOR", "ATERRO")
                and gar_fim_dt is not None
                and (_parse_dt_str(b.get("inicio")) or datetime.min) >= gar_fim_dt - timedelta(minutes=2)
            ]
            if bl_fora_tarde:
                s1 = str(bl_fora_manha[0].get("inicio") or saida_str)
                s2 = str(bl_fora_tarde[0].get("inicio") or "")
                c1 = str(bl_gar_meio[0].get("inicio") or "")
                c2 = str(cam.get("chegada_garagem") or "")
                if s1 and s2:
                    saidas.append({
                        "placa": placa, "turno": "DIURNO", "saida_dt": s1, "chegada_dt": c1,
                        "motorista": motorista, "tipo_veiculo": tipo_veic,
                        "setores": setores_nomes, "km_rodado": round(km_tot / 2.0, 1),
                        "origem_saida": "TELEMETRIA_COLETA",
                    })
                    saidas.append({
                        "placa": placa, "turno": "NOTURNO", "saida_dt": s2, "chegada_dt": c2,
                        "motorista": motorista, "tipo_veiculo": tipo_veic,
                        "setores": setores_nomes, "km_rodado": round(km_tot / 2.0, 1),
                        "origem_saida": "TELEMETRIA_COLETA",
                    })
                    return saidas

    if not saida_str and timeline:
        for b in timeline:
            if b.get("estado") in ("TRAJETO", "SETOR", "ATERRO") and b.get("inicio"):
                saida_str = str(b["inicio"])
                break
    if not saida_str:
        saida_str = f"{data_iso} 06:00:00"

    turno_ev = "NOTURNO" if turno_cam == "NOTURNO" else "DIURNO"
    saidas.append({
        "placa": placa,
        "turno": turno_ev,
        "saida_dt": saida_str,
        "chegada_dt": str(cam.get("chegada_garagem") or ""),
        "motorista": motorista,
        "tipo_veiculo": tipo_veic,
        "setores": setores_nomes,
        "km_rodado": round(km_tot, 1),
        "origem_saida": "TELEMETRIA_COLETA",
    })
    return saidas


_RE_PLACA_BR = re.compile(r"^[A-Z]{3}-?\d[A-Z0-9]\d{2}$")

TIPOS_VEICULO_NAO_AUDITAVEIS = (
    "MANUAL",
    "VARRICAO",
    "BALSA",
    "MOTO",
    "MOTOCICLETA",
    "BICICLETA",
    "CARRINHO",
    "RETRO",
    "ESCAVADEIRA",
    "PA CARREGADEIRA",
    "TRATOR",
    "ONIBUS",
    "VEICULO",
    "LEVE",
    "APOIO",
    "SOCORRO",
    "PASSEIO",
    "PICKUP",
    "UTILITARIO",
)


def _chave_placa_mercosul(placa: Any) -> str:
    """Chave canônica tolerante a erro de digitação comum na 5ª posição Mercosul (1↔I, 0↔O)."""
    p = re.sub(r"[^A-Z0-9]", "", str(placa or "").upper())
    if len(p) == 7 and p[:3].isalpha() and p[3].isdigit() and p[5:].isdigit():
        c4 = p[4]
        if c4 == "1":
            c4 = "I"
        elif c4 == "0":
            c4 = "O"
        return p[:4] + c4 + p[5:]
    return p


def _eh_veiculo_auditavel_vistoria(placa: str, tipo_veiculo: str = "", tem_vistoria: bool = False) -> bool:
    """
    Determina se o rastreador/veículo deve entrar na auditoria de saídas x vistoria.
    - Se a placa já possui vistoria no GirosPlus no dia, SEMPRE entra.
    - Caso contrário, exige placa brasileira válida (evita CME-02, LUT-05, ECOLOCAR)
      e exclui equipamentos que não fazem vistoria de frota pesada (Varrição, Manual,
      Balsa, Retroescavadeira, Moto, Ônibus, Socorro, Veículo leve).
    """
    if tem_vistoria:
        return True
    pl = str(placa or "").upper().strip()
    if not pl or not _RE_PLACA_BR.match(pl):
        return False
    if pl.startswith(("CME-", "LUT-", "RET-")):
        return False
    tipo_norm = _norm_ascii(tipo_veiculo).upper().strip()
    if tipo_norm:
        for excl in TIPOS_VEICULO_NAO_AUDITAVEIS:
            if excl in tipo_norm:
                return False
    return True


def _detectar_saidas_gps_turnos(
    pts: List[Tuple[datetime, float, float, float, str]],
    garagens_cid: List[Dict[str, Any]],
    data_iso: str,
    cid_t: str = "",
    rd_saida_macro: str = "",
) -> Tuple[List[Dict[str, Any]], bool]:
    """
    Analisa a trilha GPS cronológica do dia operacional e retorna (lista_de_saidas, retido_garagem):
    - Ignora retorno da madrugada (turno noturno do dia anterior chegando à garagem entre 04h-07h)
      quando há parada/desligamento >= 20 min seguida de nova saída real.
    - Detecta 2 turnos distintos (DIURNO < 15h e NOTURNO >= 15h) quando há parada/retorno
      à garagem >= 20 min entre os turnos, evitando cruzar vistoria das 18h com saída das 06h.
    """
    if len(pts) < 2:
        return [], False

    # 1. Identifica garagem oficial tocada pela trilha (se houver)
    gar_ref = None
    raio_gar = 280.0
    for g in (garagens_cid or []):
        glat, glon = float(g.get("lat") or 0.0), float(g.get("lon") or 0.0)
        if glat == 0.0 and glon == 0.0:
            continue
        rg = max(220.0, float(g.get("raio_m") or 280.0))
        for _, la_i, lo_i, _, _ in pts:
            if _haversine_m(la_i, lo_i, glat, glon) <= rg + 120.0:
                gar_ref = (glat, glon)
                raio_gar = rg
                break
        if gar_ref:
            break

    base_lat, base_lon = gar_ref if gar_ref else (pts[0][1], pts[0][2])

    # Verifica se ficou retido no pátio o dia todo
    km_dia = 0.0
    desloc_max_dia = 0.0
    for idx in range(len(pts)):
        d_b = _haversine_m(base_lat, base_lon, pts[idx][1], pts[idx][2])
        if d_b > desloc_max_dia:
            desloc_max_dia = d_b
        if idx > 0:
            d_seg = _haversine_m(pts[idx - 1][1], pts[idx - 1][2], pts[idx][1], pts[idx][2])
            if d_seg <= 8000.0:
                km_dia += d_seg / 1000.0

    if km_dia < 0.8 and desloc_max_dia < 300.0:
        return [], True

    # 2. Quebra a trilha em viagens separadas por paradas reais de troca de turno (>= 20 min):
    #    - silêncio GPS >= 20 min com veículo estacionado no mesmo local (<= 450m) ou na garagem
    #    - OU permanência contínua na garagem >= 20 min
    limiar_gar_in = (raio_gar + 60.0) if gar_ref else 240.0
    limiar_gar_out = (raio_gar + 110.0) if gar_ref else 300.0

    viagens_idx: List[List[int]] = []
    cur_trip: List[int] = [0]
    in_gar_start_idx: Optional[int] = 0 if (gar_ref and _haversine_m(base_lat, base_lon, pts[0][1], pts[0][2]) <= limiar_gar_in) else None
    parado_start_idx: Optional[int] = 0

    for i in range(1, len(pts)):
        dt_prev, la_prev, lo_prev, _, _ = pts[i - 1]
        dt_cur, la_cur, lo_cur, vel_cur, _ = pts[i]
        gap_min = (dt_cur - dt_prev).total_seconds() / 60.0
        dist_step = _haversine_m(la_prev, lo_prev, la_cur, lo_cur)
        in_gar_cur = bool(gar_ref and _haversine_m(base_lat, base_lon, la_cur, lo_cur) <= limiar_gar_in)

        quebra = False
        # (a) Ignição desligada / silêncio GPS >= 20 min estacionado (mesmo local <= 450m ou garagem)
        if gap_min >= 20.0 and (dist_step <= 450.0 or in_gar_cur):
            quebra = True
        # (b) Permanência contínua dentro da garagem >= 20 min seguida de saída
        if gar_ref:
            if in_gar_cur:
                if in_gar_start_idx is None:
                    in_gar_start_idx = i
            else:
                if in_gar_start_idx is not None:
                    dur_gar_min = (dt_cur - pts[in_gar_start_idx][0]).total_seconds() / 60.0
                    if dur_gar_min >= 20.0 and _haversine_m(base_lat, base_lon, la_cur, lo_cur) >= limiar_gar_out:
                        quebra = True
                    in_gar_start_idx = None
        else:
            # Sem garagem cadastrada: detecta parada estacionária contínua >= 25 min (raio <= 200m)
            if parado_start_idx is not None:
                p_ref = pts[parado_start_idx]
                if _haversine_m(p_ref[1], p_ref[2], la_cur, lo_cur) <= 200.0 and vel_cur <= 10.0:
                    pass
                else:
                    dur_par_min = (dt_cur - p_ref[0]).total_seconds() / 60.0
                    if dur_par_min >= 25.0:
                        quebra = True
                    parado_start_idx = i
            else:
                parado_start_idx = i

        if quebra and cur_trip:
            viagens_idx.append(cur_trip)
            cur_trip = [i]
        else:
            cur_trip.append(i)

    if cur_trip:
        viagens_idx.append(cur_trip)

    # 3. Calcula métricas e horário real de saída de cada viagem
    viagens_validas: List[Dict[str, Any]] = []
    for idxs in viagens_idx:
        if len(idxs) < 2:
            continue
        p0 = pts[idxs[0]]
        v_km = 0.0
        v_desloc = 0.0
        for k_pos, idx_p in enumerate(idxs):
            d0 = _haversine_m(p0[1], p0[2], pts[idx_p][1], pts[idx_p][2])
            if d0 > v_desloc:
                v_desloc = d0
            if k_pos > 0:
                prev_p = pts[idxs[k_pos - 1]]
                ds = _haversine_m(prev_p[1], prev_p[2], pts[idx_p][1], pts[idx_p][2])
                if ds <= 8000.0:
                    v_km += ds / 1000.0
        if v_km < 0.8 and v_desloc < 300.0:
            continue

        # Determina momento real de saída da base dentro desta viagem
        dt_saida_v = p0[0]
        if gar_ref and _haversine_m(base_lat, base_lon, p0[1], p0[2]) <= limiar_gar_in:
            for idx_p in idxs:
                if _haversine_m(base_lat, base_lon, pts[idx_p][1], pts[idx_p][2]) >= limiar_gar_out:
                    dt_saida_v = pts[idx_p][0]
                    break
        else:
            # Aguarda sair > 120m do ponto inicial estacionado desta viagem (se começou parado)
            for idx_p in idxs:
                if _haversine_m(p0[1], p0[2], pts[idx_p][1], pts[idx_p][2]) >= 120.0 or pts[idx_p][3] >= 12.0:
                    dt_saida_v = pts[idx_p][0]
                    break

        viagens_validas.append({
            "saida_dt": dt_saida_v,
            "chegada_dt": pts[idxs[-1]][0],
            "km": round(v_km, 1),
            "iniciou_na_garagem": bool(gar_ref and _haversine_m(base_lat, base_lon, p0[1], p0[2]) <= limiar_gar_in),
        })

    if not viagens_validas:
        return [], True

    # 4. Filtra retorno da madrugada (turno noturno do dia anterior finalizando às 04h-06h)
    hora_abertura = 4 if str(cid_t or "").lower().strip() == "cuiaba" else 5
    if len(viagens_validas) >= 2:
        v0 = viagens_validas[0]
        v1 = viagens_validas[1]
        abriu_na_madrugada = (
            v0["saida_dt"].strftime("%Y-%m-%d") == data_iso
            and (v0["saida_dt"].hour == hora_abertura and v0["saida_dt"].minute <= 35)
            and not v0["iniciou_na_garagem"]
        )
        terminou_cedo = v0["chegada_dt"].strftime("%Y-%m-%d") == data_iso and v0["chegada_dt"].hour <= 8
        proxima_e_diurna = v1["saida_dt"].strftime("%Y-%m-%d") == data_iso and (5 <= v1["saida_dt"].hour <= 12)
        if abriu_na_madrugada and terminou_cedo and proxima_e_diurna:
            viagens_validas = viagens_validas[1:]

    # 5. Consolida em até 2 saídas por dia: DIURNO (< 15h de data_iso) e NOTURNO (>= 15h de data_iso)
    #    Se já existe turno DIURNO, só abre turno NOTURNO a partir de uma viagem iniciada após pausa real (>= 20 min)
    #    ou a partir das 17h (evita confundir última descarga do diurno às 16:35 com início do noturno).
    v_diurnas = [v for v in viagens_validas if v["saida_dt"].strftime("%Y-%m-%d") == data_iso and v["saida_dt"].hour < 15]
    v_noturnas_raw = [v for v in viagens_validas if v["saida_dt"].strftime("%Y-%m-%d") == data_iso and v["saida_dt"].hour >= 15]
    if v_diurnas and v_noturnas_raw:
        fim_diurno = v_diurnas[-1]["chegada_dt"]
        v_noturnas = [
            v for v in v_noturnas_raw
            if v["saida_dt"].hour >= 17 or (v["saida_dt"] - fim_diurno).total_seconds() >= 1200.0
        ]
    else:
        v_noturnas = v_noturnas_raw

    saidas_finais: List[Dict[str, Any]] = []
    if v_diurnas:
        dt_s_d = v_diurnas[0]["saida_dt"]
        # Usa macro de Saída de Garagem do RD apenas se estiver no mesmo turno diurno (e coerente)
        if rd_saida_macro:
            dt_m = _parse_dt_str(rd_saida_macro)
            if dt_m and dt_m.strftime("%Y-%m-%d") == data_iso and dt_m.hour < 15:
                dt_s_d = dt_m
        saidas_finais.append({
            "turno": "DIURNO",
            "saida_dt": dt_s_d.strftime("%Y-%m-%d %H:%M:%S"),
            "chegada_dt": v_diurnas[-1]["chegada_dt"].strftime("%Y-%m-%d %H:%M:%S"),
            "km_rodado": round(sum(v["km"] for v in v_diurnas), 1),
        })
    if v_noturnas:
        km_noturno = round(sum(v["km"] for v in v_noturnas), 1)
        # Exige >= 5 km para abrir 2º turno NOTURNO (evita manobra de pátio/abastecimento de 1-4 km)
        # e >= 3 km para saída noturna isolada
        min_km_not = 5.0 if v_diurnas else 3.0
        if km_noturno >= min_km_not:
            dt_s_n = v_noturnas[0]["saida_dt"]
            saidas_finais.append({
                "turno": "NOTURNO",
                "saida_dt": dt_s_n.strftime("%Y-%m-%d %H:%M:%S"),
                "chegada_dt": v_noturnas[-1]["chegada_dt"].strftime("%Y-%m-%d %H:%M:%S"),
                "km_rodado": km_noturno,
            })

    if not saidas_finais:
        v0 = viagens_validas[0]
        turno_fb = "NOTURNO" if v0["saida_dt"].hour >= 15 else "DIURNO"
        saidas_finais.append({
            "turno": turno_fb,
            "saida_dt": v0["saida_dt"].strftime("%Y-%m-%d %H:%M:%S"),
            "chegada_dt": viagens_validas[-1]["chegada_dt"].strftime("%Y-%m-%d %H:%M:%S"),
            "km_rodado": round(sum(v["km"] for v in viagens_validas), 1),
        })

    return saidas_finais, False


def _coletar_saidas_frota_complementar_dia(
    engine: Any,
    cid_t: str,
    d_t: str,
    placas_ja_processadas: Set[str],
    placas_vistoriadas_dia: Set[str],
    veiculos_tipo_map: Dict[str, str],
    motoristas_map: Dict[str, str],
    ref_coords: Tuple[float, float],
    garagens_cid: List[Dict[str, Any]],
    forcar_inlog: bool = False,
    progress_cb: Optional[Callable[[int, int], None]] = None,
) -> Tuple[List[Dict[str, Any]], Set[str]]:
    """
    Detecta saídas reais de toda a frota da cidade diretamente via GPS + cache de RD em banco
    (zero GPKG pesado, zero espera bloqueante em /api/RelatorioDiario, com timeout seguro).
    Retorna (lista_de_eventos_de_saida, conjunto_de_placas_com_gps_retidas_na_garagem).
    """
    inlog_svc = getattr(engine, "inlog", None)
    if inlog_svc is None:
        return [], set()

    placas_cand: Set[str] = set(placas_vistoriadas_dia)
    rd_saida_macro: Dict[str, str] = {}
    rd_operacao_map: Dict[str, str] = {}
    rt_mot_map: Dict[str, str] = {}
    rt_tipo_map: Dict[str, str] = {}

    # Mapa fuzzy Mercosul (1↔I, 0↔O) para unificar duplicidades como GAJ-7125 (Rascol) ↔ GAJ-7I25 (GirosPlus)
    fuzzy_para_canon: Dict[str, str] = {}
    for pl_v in placas_vistoriadas_dia:
        fk = _chave_placa_mercosul(pl_v)
        if fk:
            fuzzy_para_canon[fk] = pl_v
    ja_proc_fuzzy: Set[str] = {_chave_placa_mercosul(p) for p in placas_ja_processadas if p}

    try:
        for v in (inlog_svc.get_veiculos_tempo_real(contrato_id=cid_t, operacao="TODAS", force_refresh=False) or []):
            pl_raw = formatar_placa_hifen(v.get("placaVeiculo") or v.get("identificadorVeiculo"))
            if not pl_raw:
                continue
            fk = _chave_placa_mercosul(pl_raw)
            pl = fuzzy_para_canon.get(fk, pl_raw)
            tipo_rt = str(v.get("tipo") or v.get("tipoVeiculo") or v.get("descricaoTipoVeiculo") or "").strip()
            if tipo_rt and pl not in rt_tipo_map:
                rt_tipo_map[pl] = tipo_rt
            tipo_ef = tipo_rt or veiculos_tipo_map.get(pl) or veiculos_tipo_map.get(pl_raw) or ""
            if not _eh_veiculo_auditavel_vistoria(pl, tipo_ef, tem_vistoria=(pl in placas_vistoriadas_dia)):
                continue
            placas_cand.add(pl)
            mat = str(v.get("matriculaMotorista") or "").strip()
            if mat and mat in motoristas_map:
                rt_mot_map[pl] = motoristas_map[mat]
    except Exception:
        pass

    # Lê Relatório Diário SOMENTE do cache local do banco (nunca trava 60s+ na API /api/RelatorioDiario)
    try:
        conn_rd = db.get_connection()
        try:
            rows_rd = conn_rd.execute(
                "SELECT placa, setor, operacao, grupo_controle, macros_json FROM inlog_relatorios_diarios WHERE contrato_id = ? AND data_iso = ?",
                (cid_t, d_t),
            ).fetchall()
        finally:
            conn_rd.close()
        for item in rows_rd:
            pl_raw = formatar_placa_hifen(item["placa"])
            if not pl_raw:
                continue
            pl = fuzzy_para_canon.get(_chave_placa_mercosul(pl_raw), pl_raw)
            tipo_ef = rt_tipo_map.get(pl) or veiculos_tipo_map.get(pl) or ""
            if not _eh_veiculo_auditavel_vistoria(pl, tipo_ef, tem_vistoria=(pl in placas_vistoriadas_dia)):
                continue
            placas_cand.add(pl)
            op_s = str(item["setor"] or item["operacao"] or item["grupo_controle"] or "").strip()
            if op_s and pl not in rd_operacao_map:
                rd_operacao_map[pl] = op_s
            try:
                macros = json.loads(item["macros_json"] or "[]")
            except Exception:
                macros = []
            for mc in macros:
                desc_m = _norm_ascii(mc.get("descricao") or mc.get("macro") or "").upper()
                if "SAIDA" in desc_m and "GARAGEM" in desc_m:
                    dt_m = _parse_dt_str(str(mc.get("dataHora") or "").replace("T", " ")[:19])
                    if dt_m:
                        s_fmt = dt_m.strftime("%Y-%m-%d %H:%M:%S")
                        if pl not in rd_saida_macro or s_fmt < rd_saida_macro[pl]:
                            rd_saida_macro[pl] = s_fmt
    except Exception:
        pass

    faltantes = sorted(
        pl for pl in (placas_cand - placas_ja_processadas)
        if _chave_placa_mercosul(pl) not in ja_proc_fuzzy
    )
    if not faltantes:
        return [], set()

    ref_lat, ref_lon = ref_coords
    gps_map: Dict[str, List[Dict[str, Any]]] = {}

    if progress_cb:
        progress_cb(0, len(faltantes))

    pool = ThreadPoolExecutor(max_workers=min(8, len(faltantes)))
    try:
        futs = {
            pool.submit(inlog_svc.get_historico_gps_janela_operacional, pl, d_t, cid_t, forcar_inlog): pl
            for pl in faltantes
        }
        done_cnt = 0
        try:
            for fut in as_completed(futs, timeout=55.0):
                pl = futs[fut]
                done_cnt += 1
                try:
                    gps_map[pl] = fut.result(timeout=1.0) or []
                except Exception:
                    gps_map[pl] = []
                if progress_cb and (done_cnt % 3 == 0 or done_cnt == len(faltantes)):
                    progress_cb(done_cnt, len(faltantes))
        except Exception:
            # Timeout global de 55s atingido: aproveita todas as placas já concluídas sem travar o painel
            for fut, pl in futs.items():
                if pl not in gps_map and fut.done():
                    try:
                        gps_map[pl] = fut.result(timeout=0.1) or []
                    except Exception:
                        gps_map[pl] = []
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    evs_out: List[Dict[str, Any]] = []
    retidas_garagem: Set[str] = set()

    for pl in faltantes:
        pts_raw = gps_map.get(pl) or []
        pts: List[Tuple[datetime, float, float, float, str]] = []
        for p in pts_raw:
            lat = float(p.get("latitude") or 0.0)
            lon = float(p.get("longitude") or 0.0)
            dt_p = _parse_dt_str(str(p.get("dataHora") or "").replace("T", " ")[:19])
            if (lat == 0.0 and lon == 0.0) or dt_p is None:
                continue
            if ref_lat != 0.0 and ref_lon != 0.0:
                if _haversine_m(ref_lat, ref_lon, lat, lon) > 65000.0:
                    continue
            vel = float(p.get("velocidade") or 0.0)
            mot_p = str(p.get("motorista") or "").strip()
            if not mot_p:
                mat_p = str(p.get("matriculaMotorista") or "").strip()
                mot_p = motoristas_map.get(mat_p, "")
            pts.append((dt_p, lat, lon, vel, mot_p))

        if len(pts) < 2:
            continue
        pts.sort(key=lambda x: x[0])

        mot_nome = rt_mot_map.get(pl, "")
        if not mot_nome:
            for _, _, _, _, m_i in pts:
                if m_i:
                    mot_nome = m_i
                    break

        saidas_turnos, retido_gar = _detectar_saidas_gps_turnos(
            pts=pts,
            garagens_cid=garagens_cid,
            data_iso=d_t,
            cid_t=cid_t,
            rd_saida_macro=rd_saida_macro.get(pl, ""),
        )
        if retido_gar or not saidas_turnos:
            retidas_garagem.add(pl)
            continue

        tipo_v = rt_tipo_map.get(pl) or veiculos_tipo_map.get(pl) or "Frota Operacional"
        for st_ev in saidas_turnos:
            evs_out.append({
                "placa": pl,
                "turno": st_ev["turno"],
                "saida_dt": st_ev["saida_dt"],
                "chegada_dt": st_ev["chegada_dt"],
                "motorista": mot_nome or "Não informado",
                "tipo_veiculo": tipo_v,
                "setores": rd_operacao_map.get(pl) or tipo_v,
                "km_rodado": st_ev["km_rodado"],
                "origem_saida": "FROTA_GPS",
            })

    return evs_out, retidas_garagem


def _parear_vistoria_para_saida(
    saida_dt: datetime,
    turno_saida: str,
    candidatas: List[Dict[str, Any]],
    ja_usadas: Set[str],
    tolerancia_min: int,
) -> Optional[Dict[str, Any]]:
    """Seleciona a melhor vistoria da mesma placa na janela operacional do turno da saída."""
    melhor = None
    melhor_score = (999999.0, 999999.0)
    for v in candidatas:
        v_dt = _parse_dt_str(v.get("vistoria_dt"))
        if not v_dt:
            continue
        diff_min = (v_dt - saida_dt).total_seconds() / 60.0
        # Janela operacional por turno: até 5h antes da saída até no máximo 6h depois da saída
        # (evita parear uma vistoria do turno noturno 18h com uma saída do turno diurno 06h)
        if diff_min < -300.0 or diff_min > 360.0:
            continue
        usado_pen = 10000.0 if v["recno_id"] in ja_usadas else 0.0
        # Prioriza vistorias feitas ANTES da saída dentro de 4h, depois vistorias próximas
        antes_pen = 0.0 if diff_min <= tolerancia_min else 1000.0
        score = (usado_pen + antes_pen, abs(diff_min))
        if score < melhor_score:
            melhor_score = score
            melhor = v
    return melhor


def analisar_painel_vistorias(
    engine: Any,
    escopo: str = "all",
    modo: str = "dia",
    data_ref: Optional[str] = None,
    data_ini: Optional[str] = None,
    data_fim: Optional[str] = None,
    turno: str = "all",
    tolerancia_min: int = 10,
    forcar_inlog: bool = False,
    incluir_cidades_sem_csv: bool = False,
    progress_cb: Optional[Callable[[Dict[str, Any]], None]] = None,
) -> Dict[str, Any]:
    """Executa análise completa de Vistorias x Saídas x Problemas x Reincidências x Agendamentos."""
    esc_info = resolver_escopo_filiais(escopo)
    d_ini, d_fim, dias = _resolver_datas_periodo(modo, data_ref, data_ini, data_fim)
    turno_f = str(turno or "all").upper().strip()
    if turno_f not in ("ALL", "DIURNO", "NOTURNO"):
        turno_f = "ALL"
    tol_min = max(0, min(120, int(tolerancia_min or 10)))

    d_ini_ext = (datetime.strptime(d_ini, "%Y-%m-%d").date() - timedelta(days=1)).strftime("%Y-%m-%d")
    d_fim_ext = (datetime.strptime(d_fim, "%Y-%m-%d").date() + timedelta(days=1)).strftime("%Y-%m-%d")
    d_reinc_ini = (datetime.strptime(d_ini, "%Y-%m-%d").date() - timedelta(days=14)).strftime("%Y-%m-%d")

    def _emit(pct: float, msg: str) -> None:
        if progress_cb:
            progress_cb({"progresso_pct": round(min(99.0, pct), 1), "mensagem": msg})

    _emit(5.0, "Carregando vistorias, tratativas e agendamentos do banco...")

    filiais_alvo = esc_info["filiais"]
    ph_fil = ",".join(["?"] * len(filiais_alvo))

    # Se usuário filtrou 1 filial específica dentro de contrato multi-filial (ex: Caruaru 04 vs 37),
    # carregamos também as vistorias da filial irmã para evitar falso positivo de "Sem Vistoria".
    filiais_contrato = set(filiais_alvo)
    if esc_info["contrato_unico"] and esc_info["contrato_unico"] in CONTRATOS_MAP:
        filiais_contrato.update(CONTRATOS_MAP[esc_info["contrato_unico"]]["filiais"])
    fil_busca_lista = sorted(filiais_contrato)
    ph_fil_c = ",".join(["?"] * len(fil_busca_lista))

    conn = db.get_connection()
    try:
        rows_vist_ext = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT * FROM vistorias_registros
                WHERE filial_codigo IN ({ph_fil_c}) AND data_iso >= ? AND data_iso <= ?
                ORDER BY data_iso DESC, hora DESC
                """,
                [*fil_busca_lista, d_ini_ext, d_fim_ext],
            ).fetchall()
        ]
        rows_hist_nc = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT recno_id, placa, data_iso, hora, protheus, itens_nc_json, nao_conformidades_raw
                FROM vistorias_registros
                WHERE filial_codigo IN ({ph_fil_c}) AND data_iso >= ? AND data_iso < ? AND tem_problema = 1
                ORDER BY data_iso DESC
                """,
                [*fil_busca_lista, d_reinc_ini, d_fim],
            ).fetchall()
        ]
        rows_agend = [
            dict(r)
            for r in conn.execute(
                f"SELECT * FROM vistorias_agendamentos WHERE filial_codigo IN ({ph_fil}) ORDER BY agenda_iso DESC, placa",
                filiais_alvo,
            ).fetchall()
        ]
        rows_trat = {
            str(r["recno_id"]): dict(r)
            for r in conn.execute("SELECT * FROM vistorias_tratativas").fetchall()
        }
        rows_saidas_manuais = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT * FROM vistorias_saidas_manuais
                WHERE filial_codigo IN ({ph_fil}) AND data_iso >= ? AND data_iso <= ?
                """,
                [*filiais_alvo, d_ini, d_fim],
            ).fetchall()
        ]
        # Mapeamento de placas conhecidas da sub-filial (para filtro fino quando usuário escolhe só 0101000004 ou 0101000037)
        placas_subfilial: Set[str] = set()
        if esc_info["filial_unica"] and esc_info["contrato_unico"] in ("caruaru", "olinda"):
            d_30 = (datetime.strptime(d_fim, "%Y-%m-%d").date() - timedelta(days=30)).strftime("%Y-%m-%d")
            for rp in conn.execute(
                "SELECT DISTINCT placa FROM vistorias_registros WHERE filial_codigo = ? AND data_iso >= ?",
                (esc_info["filial_unica"], d_30),
            ).fetchall():
                placas_subfilial.add(str(rp["placa"]))

        # Metadados auxiliares da frota (tipo de veículo, motoristas, coordenadas e garagens das cidades)
        veiculos_tipo_map: Dict[str, str] = {}
        motoristas_map_db: Dict[str, str] = {}
        coords_contratos_db: Dict[str, Tuple[float, float]] = {}
        garagens_contratos_db: Dict[str, List[Dict[str, Any]]] = {}
        try:
            for rv in conn.execute("SELECT placa, tipo, modelo FROM inlog_veiculos").fetchall():
                pl_v = formatar_placa_hifen(rv["placa"])
                tp_v = str(rv["tipo"] or rv["modelo"] or "").strip()
                if pl_v and tp_v:
                    veiculos_tipo_map[pl_v] = tp_v
        except Exception:
            pass
        try:
            for rm in conn.execute("SELECT matricula, nome FROM inlog_motoristas").fetchall():
                if rm["matricula"] and rm["nome"]:
                    motoristas_map_db[str(rm["matricula"]).strip()] = str(rm["nome"]).strip()
        except Exception:
            pass
        try:
            for rc in conn.execute("SELECT id, centro_lat, centro_lon FROM contratos").fetchall():
                coords_contratos_db[str(rc["id"]).lower().strip()] = (
                    float(rc["centro_lat"] or 0.0),
                    float(rc["centro_lon"] or 0.0),
                )
        except Exception:
            pass
        try:
            for rg in conn.execute("SELECT contrato_id, garagens_json FROM cidades_geofences").fetchall():
                garagens_contratos_db[str(rg["contrato_id"]).lower().strip()] = json.loads(rg["garagens_json"] or "[]")
        except Exception:
            pass
    finally:
        conn.close()

    # Filtra vistorias do período exato e do escopo exato selecionado para métricas de vistoria
    filiais_alvo_set = set(filiais_alvo)
    vistorias_periodo: List[Dict[str, Any]] = []
    for r in rows_vist_ext:
        if r["filial_codigo"] not in filiais_alvo_set:
            continue
        if not (d_ini <= r["data_iso"] <= d_fim):
            continue
        if turno_f != "ALL" and r["turno_estimado"] != turno_f:
            continue
        vistorias_periodo.append(r)

    # Indexa vistorias por placa (incluindo D-1 e D+1, filial irmã e chave Mercosul 1↔I) para pareamento com saídas
    vistorias_por_placa: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    vistorias_por_placa_fuzzy: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in rows_vist_ext:
        vistorias_por_placa[r["placa"]].append(r)
        fk_v = _chave_placa_mercosul(r["placa"])
        if fk_v:
            vistorias_por_placa_fuzzy[fk_v].append(r)

    # Indexa agendamentos por placa e por (placa, etapa_codigo)
    agend_por_placa: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for ag in rows_agend:
        agend_por_placa[ag["placa"]].append(ag)

    # Indexa histórico de NCs anteriores por placa para detecção de reincidência
    hist_nc_por_placa: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for h in rows_hist_nc:
        try:
            itens_h = json.loads(h.get("itens_nc_json") or "[]")
        except Exception:
            itens_h = []
        hist_nc_por_placa[h["placa"]].append({
            "recno_id": h["recno_id"],
            "data_iso": h["data_iso"],
            "protheus": h.get("protheus") or "",
            "codigos": {it.get("codigo") or it.get("descricao") for it in itens_h if it.get("codigo") or it.get("descricao")},
        })

    # --------------------------------------------------------------------------
    # Coleta Saídas Reais de Veículos (Inlog/Rascol + Portaria Manual)
    # --------------------------------------------------------------------------
    contratos_exec = list(esc_info["contratos"])
    saidas_por_dia_cid: Dict[Tuple[str, str], List[Dict[str, Any]]] = defaultdict(list)
    notas_aviso: List[str] = []

    if esc_info["contrato_unico"] is None and not incluir_cidades_sem_csv:
        contratos_com_dados: Set[str] = set()
        for r in vistorias_periodo:
            if r.get("contrato_id"):
                contratos_com_dados.add(r["contrato_id"])
        for sm in rows_saidas_manuais:
            if sm.get("contrato_id"):
                contratos_com_dados.add(sm["contrato_id"])
        contratos_exec = [c for c in contratos_exec if c in contratos_com_dados]
        if not contratos_exec and not vistorias_periodo and not rows_saidas_manuais:
            notas_aviso.append("Importe CSV(s) do GirosPlus, sincronize o GirosPlus ou selecione uma cidade específica para cruzar saídas de veículos.")

    placas_retidas_por_dia_cid: Set[Tuple[str, str, str]] = set()
    placas_vist_por_cid_dia: Dict[Tuple[str, str], Set[str]] = defaultdict(set)
    for r in rows_vist_ext:
        if r.get("contrato_id") and r.get("data_iso") and r.get("placa"):
            placas_vist_por_cid_dia[(r["contrato_id"], r["data_iso"])].add(r["placa"])

    if engine is not None and contratos_exec:
        tarefas = [(cid, d_iso) for cid in contratos_exec for d_iso in dias]
        total_passos = max(1, len(tarefas))
        concluidos = 0

        def _buscar_dia_contrato(cid_t: str, d_t: str, emit_detalhe: bool = False) -> Tuple[str, str, List[Dict[str, Any]], Set[str], Optional[str]]:
            evs: List[Dict[str, Any]] = []
            placas_pt: Set[str] = set()
            try:
                c_fils = CONTRATOS_MAP.get(cid_t, {}).get("filiais") or [""]
                fil_pad = esc_info["filial_unica"] or c_fils[0]
                inlog_real = getattr(engine, "inlog", None)

                # 1. Usa cache rápido do painel_tempos (5ms) se já existir; evita disparar GPKG/RD pesado (>2 min)
                res_pt = None
                if inlog_real is None:
                    res_pt = painel_tempos.calcular_painel_dia_cidade(
                        engine=engine,
                        contrato_id=cid_t,
                        data_iso=d_t,
                        force_refresh=forcar_inlog,
                    )
                else:
                    if emit_detalhe:
                        _emit(14.0, f"Verificando saídas de {cid_t.upper()} ({d_t})...")
                    try:
                        ck = f"{cid_t}:{d_t}:{painel_tempos.VERSAO_CACHE_TEMPOS}"
                        hoje_s = datetime.now().strftime("%Y-%m-%d")
                        res_pt = painel_tempos._ler_cache_dia(ck, d_t < hoje_s, False)
                    except Exception:
                        res_pt = None

                if res_pt:
                    placas_vist_dia_t = placas_vist_por_cid_dia.get((cid_t, d_t), set())
                    placas_vist_fuzzy_t = {_chave_placa_mercosul(p) for p in placas_vist_dia_t if p}
                    for cam in (res_pt.get("caminhoes") or []):
                        pl_c = formatar_placa_hifen(cam.get("placa"))
                        if pl_c:
                            placas_pt.add(pl_c)
                        for ev in _extrair_saidas_caminhao_painel(cam, d_t):
                            if esc_info["filial_unica"] and esc_info["contrato_unico"] in ("caruaru", "olinda") and placas_subfilial:
                                if ev["placa"] not in placas_subfilial:
                                    continue
                            if not ev.get("tipo_veiculo") or ev["tipo_veiculo"] == "Coletor":
                                ev["tipo_veiculo"] = veiculos_tipo_map.get(ev["placa"], ev.get("tipo_veiculo") or "Compactador")
                            tem_v_ev = (ev["placa"] in placas_vist_dia_t) or (_chave_placa_mercosul(ev["placa"]) in placas_vist_fuzzy_t)
                            if not _eh_veiculo_auditavel_vistoria(ev["placa"], ev.get("tipo_veiculo", ""), tem_vistoria=tem_v_ev):
                                continue
                            ev["contrato_id"] = cid_t
                            ev["data_iso"] = d_t
                            ev["filial_codigo"] = fil_pad
                            evs.append(ev)

                # 2. Motor direto Zero-GPKG para toda a frota da cidade (Compactadores, Caçambas, Poliguindastes, Baú, Apoio)
                def _on_gps_prog(done_i: int, tot_i: int) -> None:
                    if emit_detalhe and tot_i > 0:
                        pct_g = 20.0 + (done_i / tot_i) * 60.0
                        _emit(pct_g, f"Lendo GPS da frota de {cid_t.upper()} ({d_t}): {done_i}/{tot_i} veículos...")

                evs_comp, retidas_set = _coletar_saidas_frota_complementar_dia(
                    engine=engine,
                    cid_t=cid_t,
                    d_t=d_t,
                    placas_ja_processadas=placas_pt,
                    placas_vistoriadas_dia=placas_vist_por_cid_dia.get((cid_t, d_t), set()),
                    veiculos_tipo_map=veiculos_tipo_map,
                    motoristas_map=motoristas_map_db,
                    ref_coords=coords_contratos_db.get(cid_t, (0.0, 0.0)),
                    garagens_cid=garagens_contratos_db.get(cid_t, []),
                    forcar_inlog=forcar_inlog,
                    progress_cb=_on_gps_prog,
                )
                for ev in evs_comp:
                    if esc_info["filial_unica"] and esc_info["contrato_unico"] in ("caruaru", "olinda") and placas_subfilial:
                        if ev["placa"] not in placas_subfilial:
                            continue
                    ev["contrato_id"] = cid_t
                    ev["data_iso"] = d_t
                    ev["filial_codigo"] = fil_pad
                    evs.append(ev)

                return cid_t, d_t, evs, retidas_set, None
            except Exception as exc_pt:
                return cid_t, d_t, [], set(), f"Saídas {cid_t}/{d_t}: {exc_pt}"

        if len(tarefas) == 1:
            _emit(12.0, f"Consultando frota e GPS de {tarefas[0][0].upper()} ({tarefas[0][1]})...")
            c_t, d_t, evs_t, ret_t, err_t = _buscar_dia_contrato(tarefas[0][0], tarefas[0][1], emit_detalhe=True)
            for pl_r in ret_t:
                placas_retidas_por_dia_cid.add((c_t, d_t, pl_r))
            if err_t:
                notas_aviso.append(err_t)
            elif evs_t:
                saidas_por_dia_cid[(c_t, d_t)].extend(evs_t)
        else:
            _emit(12.0, f"Consultando saídas da frota ({len(tarefas)} cidade/dia)...")
            with ThreadPoolExecutor(max_workers=min(3, len(tarefas))) as pool:
                futs = {pool.submit(_buscar_dia_contrato, c_t, d_t, False): (c_t, d_t) for c_t, d_t in tarefas}
                for fut in as_completed(futs):
                    concluidos += 1
                    c_t, d_t, evs_t, ret_t, err_t = fut.result()
                    _emit(15.0 + (concluidos / total_passos) * 65.0, f"Saídas concluídas: {c_t.upper()} ({d_t}) [{concluidos}/{total_passos}]")
                    for pl_r in ret_t:
                        placas_retidas_por_dia_cid.add((c_t, d_t, pl_r))
                    if err_t:
                        notas_aviso.append(err_t)
                    elif evs_t:
                        saidas_por_dia_cid[(c_t, d_t)].extend(evs_t)

    # Soma saídas manuais de portaria (evitando duplicar se Inlog já trouxe mesma placa/turno/dia)
    chaves_inlog = {
        (ev["contrato_id"], ev["data_iso"], ev["placa"], ev["turno"])
        for lista_ev in saidas_por_dia_cid.values()
        for ev in lista_ev
    }
    for sm in rows_saidas_manuais:
        cid_sm = sm.get("contrato_id") or f"FILIAL:{sm['filial_codigo']}"
        chave_chk = (sm.get("contrato_id") or "", sm["data_iso"], sm["placa"], sm["turno"])
        if sm.get("contrato_id") and chave_chk in chaves_inlog:
            continue
        saidas_por_dia_cid[(cid_sm, sm["data_iso"])].append({
            "placa": sm["placa"],
            "turno": sm["turno"],
            "saida_dt": sm["saida_dt"],
            "chegada_dt": sm.get("chegada_dt") or "",
            "motorista": sm.get("motorista") or "Portaria",
            "setores": sm.get("setor_rota") or "",
            "km_rodado": 0.0,
            "origem_saida": "PORTARIA_MANUAL",
            "contrato_id": sm.get("contrato_id") or "",
            "data_iso": sm["data_iso"],
            "filial_codigo": sm["filial_codigo"],
        })

    _emit(85.0, "Consolidando auditoria, problemas e rankings...")

    # --------------------------------------------------------------------------
    # Cruzamento Saídas x Vistorias
    # --------------------------------------------------------------------------
    saidas_cruzadas: List[Dict[str, Any]] = []
    vistorias_pareadas_por_id: Dict[str, Dict[str, Any]] = {}
    ja_usadas: Set[str] = set()

    for (_, d_iso), lista_ev in sorted(saidas_por_dia_cid.items()):
        for ev in lista_ev:
            if turno_f != "ALL" and ev["turno"] != turno_f:
                continue
            s_dt = _parse_dt_str(ev["saida_dt"])
            if not s_dt:
                continue
            cands = vistorias_por_placa.get(ev["placa"]) or vistorias_por_placa_fuzzy.get(_chave_placa_mercosul(ev["placa"]), [])
            vist = _parear_vistoria_para_saida(s_dt, ev["turno"], cands, ja_usadas, tol_min)

            if vist is None:
                status_saida = "SEM_VISTORIA"
                fez_antes = False
                saiu_sem_aud = True
                motivo_aud = "Sem vistoria registrada"
                delta_min = None
                aud_antes = False
            else:
                ja_usadas.add(vist["recno_id"])
                v_dt = _parse_dt_str(vist["vistoria_dt"])
                delta_min = round((v_dt - s_dt).total_seconds() / 60.0) if v_dt else 0
                fez_antes = delta_min <= tol_min

                auditado = vist.get("visto") == "S"
                aud_dt = _parse_dt_str(vist.get("auditoria_dt"))
                if not auditado:
                    aud_antes = False
                    saiu_sem_aud = True
                    motivo_aud = "Sem Visto no GirosPlus"
                elif aud_dt is not None and ((aud_dt - s_dt).total_seconds() / 60.0) > tol_min:
                    aud_antes = False
                    saiu_sem_aud = True
                    delta_aud = round((aud_dt - s_dt).total_seconds() / 60.0)
                    motivo_aud = f"Auditado {delta_aud} min APÓS saída"
                else:
                    aud_antes = True
                    saiu_sem_aud = False
                    motivo_aud = "Auditado antes de sair"

                if not fez_antes:
                    status_saida = "VISTORIA_APOS_SAIDA"
                elif vist.get("tem_problema") == 1 and not vist.get("protheus"):
                    status_saida = "SAIU_COM_PROBLEMA_SEM_ATENDIMENTO"
                elif saiu_sem_aud:
                    status_saida = "SAIU_SEM_AUDITORIA"
                else:
                    status_saida = "CONFORME"

                vistorias_pareadas_por_id[vist["recno_id"]] = {
                    "saida_dt": ev["saida_dt"],
                    "saida_hhmm": s_dt.strftime("%H:%M"),
                    "km_rodado": ev.get("km_rodado", 0.0),
                    "fez_antes_de_sair": fez_antes,
                    "delta_saida_min": delta_min,
                    "saiu_sem_auditoria": saiu_sem_aud,
                    "motivo_auditoria": motivo_aud,
                    "status_saida": status_saida,
                }

            info_fil_ev = resolver_info_filial(vist["filial_codigo"] if vist else ev.get("filial_codigo", ""))
            itens_nc_v = json.loads(vist["itens_nc_json"] or "[]") if vist else []
            aud_dt_obj = _parse_dt_str(vist.get("auditoria_dt")) if vist else None
            if aud_dt_obj:
                aud_hhmm_fmt = aud_dt_obj.strftime("%H:%M") if aud_dt_obj.strftime("%Y-%m-%d") == d_iso else aud_dt_obj.strftime("%d/%m %H:%M")
            else:
                aud_hhmm_fmt = "-"
            saidas_cruzadas.append({
                "data_iso": d_iso,
                "data_br": datetime.strptime(d_iso, "%Y-%m-%d").strftime("%d/%m/%Y"),
                "contrato_id": ev.get("contrato_id") or info_fil_ev.get("contrato_id") or "",
                "filial_codigo": vist["filial_codigo"] if vist else ev.get("filial_codigo", ""),
                "cidade_nome": info_fil_ev["nome"],
                "placa": ev["placa"],
                "tipo_veiculo": ev.get("tipo_veiculo") or veiculos_tipo_map.get(ev["placa"], ""),
                "turno": ev["turno"],
                "motorista_telemetria": ev["motorista"],
                "setores": ev["setores"],
                "km_rodado": ev["km_rodado"],
                "origem_saida": ev["origem_saida"],
                "saida_dt": ev["saida_dt"],
                "saida_hhmm": s_dt.strftime("%H:%M"),
                "chegada_hhmm": (_parse_dt_str(ev.get("chegada_dt")).strftime("%H:%M") if _parse_dt_str(ev.get("chegada_dt")) else "-"),
                "tem_vistoria": vist is not None,
                "recno_id": vist["recno_id"] if vist else "",
                "ordem": vist.get("ordem", "") if vist else "",
                "vistoria_dt": vist["vistoria_dt"] if vist else "",
                "vistoria_hhmm": vist["hora"] if vist else "-",
                "responsavel_vistoria": vist.get("responsavel", "") if vist else "",
                "delta_saida_min": delta_min,
                "fez_antes_de_sair": fez_antes,
                "visto": vist.get("visto", "") if vist else "",
                "auditor_usuario": vist.get("auditor_usuario", "") if vist else "",
                "auditoria_dt": vist.get("auditoria_dt", "") if vist else "",
                "auditoria_hhmm": aud_hhmm_fmt,
                "auditoria_antes_de_sair": aud_antes,
                "saiu_sem_auditoria": saiu_sem_aud,
                "motivo_auditoria": motivo_aud,
                "tem_problema": bool(vist and vist.get("tem_problema") == 1),
                "qtd_nc": vist.get("qtd_nc", 0) if vist else 0,
                "gravidade_max": vist.get("gravidade_max", "NENHUMA") if vist else "NENHUMA",
                "itens_nc": itens_nc_v,
                "nao_conformidades_raw": vist.get("nao_conformidades_raw", "") if vist else "",
                "protheus": vist.get("protheus", "") if vist else "",
                "obsv_raw": vist.get("obsv_raw", "") if vist else "",
                "status_saida": status_saida,
            })

    # Ordena saídas colocando os casos mais críticos no topo
    ordem_prio_saida = {
        "SEM_VISTORIA": 0,
        "VISTORIA_APOS_SAIDA": 1,
        "SAIU_COM_PROBLEMA_SEM_ATENDIMENTO": 2,
        "SAIU_SEM_AUDITORIA": 3,
        "CONFORME": 4,
    }
    saidas_cruzadas.sort(key=lambda x: (ordem_prio_saida.get(x["status_saida"], 9), x["data_iso"], x["placa"]))

    # --------------------------------------------------------------------------
    # Enriquecimento de Problemas, Atendimentos, Reincidências & BI
    # --------------------------------------------------------------------------
    problemas_detalhados: List[Dict[str, Any]] = []
    vistorias_tratadas: List[Dict[str, Any]] = []
    defeitos_counter: Counter = Counter()
    defeitos_info: Dict[str, Dict[str, str]] = {}
    categorias_counter: Counter = Counter()
    auditores_stats: Dict[str, Dict[str, Any]] = {}
    turnos_stats: Dict[str, Dict[str, int]] = {
        "DIURNO": {"total": 0, "auditadas": 0, "com_problema": 0, "com_protheus": 0},
        "NOTURNO": {"total": 0, "auditadas": 0, "com_problema": 0, "com_protheus": 0},
    }

    for v in vistorias_periodo:
        info_f = resolver_info_filial(v["filial_codigo"])
        itens_nc = json.loads(v.get("itens_nc_json") or "[]")
        trat = rows_trat.get(v["recno_id"], {})
        pareado = vistorias_pareadas_por_id.get(v["recno_id"])

        # SLA auditoria (minutos entre vistoria e visto)
        v_dt = _parse_dt_str(v.get("vistoria_dt"))
        a_dt = _parse_dt_str(v.get("auditoria_dt"))
        sla_min = round((a_dt - v_dt).total_seconds() / 60.0) if (v_dt and a_dt and a_dt >= v_dt) else None

        t_key = v.get("turno_estimado") or "DIURNO"
        if t_key in turnos_stats:
            turnos_stats[t_key]["total"] += 1
            if v.get("visto") == "S":
                turnos_stats[t_key]["auditadas"] += 1
            if v.get("tem_problema") == 1:
                turnos_stats[t_key]["com_problema"] += 1
            if v.get("protheus"):
                turnos_stats[t_key]["com_protheus"] += 1

        if v.get("auditor_usuario"):
            au = v["auditor_usuario"]
            st_a = auditores_stats.setdefault(au, {
                "auditor": au, "qtd_auditadas": 0, "com_problema": 0, "com_protheus": 0, "slas": []
            })
            st_a["qtd_auditadas"] += 1
            if v.get("tem_problema") == 1:
                st_a["com_problema"] += 1
            if v.get("protheus"):
                st_a["com_protheus"] += 1
            if sla_min is not None and sla_min <= 1440:
                st_a["slas"].append(sla_min)

        # Verifica agendamentos vinculados a esta placa
        ags_placa = agend_por_placa.get(v["placa"], [])
        codigos_hoje = {it.get("codigo") or it.get("descricao") for it in itens_nc if it.get("codigo") or it.get("descricao")}
        ag_match = [
            ag for ag in ags_placa
            if (ag.get("ordem") and ag.get("ordem") == v.get("ordem"))
            or (ag.get("etapa_codigo") and ag.get("etapa_codigo") in codigos_hoje)
        ]

        # Reincidência em 14 dias anteriores
        reinc_cods: Set[str] = set()
        reinc_dias: Set[str] = set()
        protheus_ant: Set[str] = set()
        if v.get("tem_problema") == 1 and codigos_hoje:
            for h in hist_nc_por_placa.get(v["placa"], []):
                if h["data_iso"] < v["data_iso"]:
                    inter = codigos_hoje.intersection(h["codigos"])
                    if inter:
                        reinc_cods.update(inter)
                        reinc_dias.add(datetime.strptime(h["data_iso"], "%Y-%m-%d").strftime("%d/%m"))
                        if h.get("protheus"):
                            protheus_ant.add(h["protheus"])

        if v.get("protheus"):
            st_atend = "ATENDIDO_PROTHEUS"
        elif ag_match:
            st_atend = "AGENDADO"
        elif v.get("visto") == "S":
            st_atend = "AUDITADO_SEM_OS"
        else:
            st_atend = "SEM_ATENDIMENTO"

        cid_v_eff = v.get("contrato_id") or info_f.get("contrato_id") or ""
        if pareado is not None:
            sit_op = "SAIU_RUA"
        elif cid_v_eff and (cid_v_eff, v["data_iso"], v["placa"]) in placas_retidas_por_dia_cid:
            sit_op = "RETIDO_GARAGEM"
        elif cid_v_eff:
            sit_op = "SEM_SINAL_GPS"
        else:
            sit_op = "SEM_TELEMETRIA"

        row_tratada = {
            "recno_id": v["recno_id"],
            "data_iso": v["data_iso"],
            "data_br": datetime.strptime(v["data_iso"], "%Y-%m-%d").strftime("%d/%m/%Y"),
            "hora": v["hora"],
            "vistoria_dt": v["vistoria_dt"],
            "turno": t_key,
            "placa": v["placa"],
            "tipo_veiculo": veiculos_tipo_map.get(v["placa"], ""),
            "ordem": v.get("ordem") or "",
            "filial_codigo": v["filial_codigo"],
            "cidade_nome": info_f["nome"],
            "contrato_id": cid_v_eff,
            "responsavel": v.get("responsavel") or "",
            "protheus": v.get("protheus") or "",
            "visto": v.get("visto") or "",
            "qtd_nc": v.get("qtd_nc") or 0,
            "gravidade_max": v.get("gravidade_max") or "NENHUMA",
            "itens_nc": itens_nc,
            "nao_conformidades_raw": v.get("nao_conformidades_raw") or "",
            "obsv_raw": v.get("obsv_raw") or "",
            "auditor_usuario": v.get("auditor_usuario") or "",
            "auditoria_dt": v.get("auditoria_dt") or "",
            "auditoria_parecer": v.get("auditoria_parecer") or "",
            "sla_auditoria_min": sla_min,
            "tem_problema": bool(v.get("tem_problema") == 1),
            "tem_problema_obs": bool(v.get("tem_problema_obs") == 1),
            "anomalia_massa": bool(v.get("anomalia_massa") == 1),
            "status_atendimento": st_atend if v.get("tem_problema") == 1 else "OK",
            "agendamentos_match": len(ag_match),
            "reincidente": len(reinc_cods) > 0,
            "qtd_itens_reincidentes": len(reinc_cods),
            "dias_reincidencia": sorted(reinc_dias),
            "protheus_anterior": sorted(protheus_ant),
            "saiu_operar": pareado is not None,
            "situacao_operacao": sit_op,
            "saida_hhmm": pareado["saida_hhmm"] if pareado else "-",
            "km_rodado_veic": pareado.get("km_rodado", 0.0) if pareado else 0.0,
            "fez_antes_de_sair": pareado["fez_antes_de_sair"] if pareado else None,
            "saiu_sem_auditoria": pareado["saiu_sem_auditoria"] if pareado else None,
            "status_saida": pareado["status_saida"] if pareado else "NAO_CRUZADO",
            "tratativa_status": trat.get("status_interno") or "PENDENTE",
            "tratativa_os_interna": trat.get("os_interna") or "",
            "tratativa_resp": trat.get("responsavel_tratativa") or "",
            "tratativa_obs": trat.get("observacao_gestor") or "",
        }
        vistorias_tratadas.append(row_tratada)

        if v.get("tem_problema") == 1:
            for it in itens_nc:
                chave_it = f"{it['codigo']} {it['descricao']}".strip()
                defeitos_counter[chave_it] += 1
                defeitos_info[chave_it] = it
                categorias_counter[it["categoria"]] += 1
            problemas_detalhados.append(row_tratada)

    problemas_detalhados.sort(
        key=lambda x: (
            0 if x["status_atendimento"] == "SEM_ATENDIMENTO" else (1 if x["status_atendimento"] == "AUDITADO_SEM_OS" else 2),
            -_RANK_GRAVIDADE.get(x["gravidade_max"], 0),
            -int(x["reincidente"]),
            x["data_iso"],
            x["placa"],
        )
    )

    # --------------------------------------------------------------------------
    # Resumo Geral (KPIs) e Consolidado por Cidade/Filial
    # --------------------------------------------------------------------------
    tot_saidas = len(saidas_cruzadas)
    sem_vistoria = sum(1 for s in saidas_cruzadas if not s["tem_vistoria"])
    fez_antes_count = sum(1 for s in saidas_cruzadas if s["tem_vistoria"] and s["fez_antes_de_sair"])
    apos_saida_count = sum(1 for s in saidas_cruzadas if s["tem_vistoria"] and not s["fez_antes_de_sair"])
    saiu_sem_aud_count = sum(1 for s in saidas_cruzadas if s["saiu_sem_auditoria"])
    fez_antes_sem_aud_count = sum(1 for s in saidas_cruzadas if s["tem_vistoria"] and s["fez_antes_de_sair"] and s["saiu_sem_auditoria"])

    tot_vist = len(vistorias_tratadas)
    vist_auditadas = sum(1 for v in vistorias_tratadas if v["visto"] == "S")
    vist_pendentes_aud = tot_vist - vist_auditadas
    vist_problemas = len(problemas_detalhados)
    placas_problema = len({p["placa"] for p in problemas_detalhados})
    prob_atendidos_protheus = sum(1 for p in problemas_detalhados if p["status_atendimento"] == "ATENDIDO_PROTHEUS")
    prob_agendados = sum(1 for p in problemas_detalhados if p["status_atendimento"] == "AGENDADO")
    prob_sem_atend = sum(1 for p in problemas_detalhados if p["status_atendimento"] in ("SEM_ATENDIMENTO", "AUDITADO_SEM_OS"))
    prob_reincidentes = sum(1 for p in problemas_detalhados if p["reincidente"])
    prob_criticos = sum(1 for p in problemas_detalhados if p["gravidade_max"] == "CRITICA")

    pct_vist_antes = round(fez_antes_count / tot_saidas * 100.0, 1) if tot_saidas > 0 else 0.0
    pct_auditadas = round(vist_auditadas / tot_vist * 100.0, 1) if tot_vist > 0 else 0.0
    pct_atend = round((prob_atendidos_protheus + prob_agendados) / vist_problemas * 100.0, 1) if vist_problemas > 0 else (100.0 if tot_vist > 0 else 0.0)
    if tot_saidas > 0:
        icf_geral = round(0.50 * pct_vist_antes + 0.25 * pct_auditadas + 0.25 * pct_atend, 1)
    elif tot_vist > 0:
        icf_geral = round(0.60 * pct_auditadas + 0.40 * pct_atend, 1)
    else:
        icf_geral = 0.0

    # Agregação por Unidade (Filial / Contrato)
    cidades_agg: Dict[str, Dict[str, Any]] = {}
    def _garantir_unidade(cod_fil: str, cid_k: str) -> Dict[str, Any]:
        key_u = cid_k or cod_fil
        if key_u not in cidades_agg:
            if cid_k and cid_k in CONTRATOS_MAP:
                nome_u = CONTRATOS_MAP[cid_k]["nome"]
                tele = True
            else:
                inf = resolver_info_filial(cod_fil)
                nome_u = f"{cod_fil} — {inf['nome']}"
                tele = bool(inf.get("tem_telemetria"))
            cidades_agg[key_u] = {
                "chave": key_u,
                "contrato_id": cid_k,
                "filial_codigo": cod_fil,
                "nome": nome_u,
                "tem_telemetria": tele,
                "saidas": 0,
                "sem_vistoria": 0,
                "fez_antes": 0,
                "apos_saida": 0,
                "saiu_sem_auditoria": 0,
                "vistorias": 0,
                "auditadas": 0,
                "problemas": 0,
                "problemas_criticos": 0,
                "atendidos_protheus": 0,
                "sem_atendimento": 0,
                "reincidentes": 0,
                "icf_nota": 0.0,
            }
        return cidades_agg[key_u]

    for s in saidas_cruzadas:
        u = _garantir_unidade(s["filial_codigo"], s["contrato_id"])
        u["saidas"] += 1
        if not s["tem_vistoria"]:
            u["sem_vistoria"] += 1
        elif s["fez_antes_de_sair"]:
            u["fez_antes"] += 1
        else:
            u["apos_saida"] += 1
        if s["saiu_sem_auditoria"]:
            u["saiu_sem_auditoria"] += 1

    for v in vistorias_tratadas:
        u = _garantir_unidade(v["filial_codigo"], v["contrato_id"])
        u["vistorias"] += 1
        if v["visto"] == "S":
            u["auditadas"] += 1
        if v["tem_problema"]:
            u["problemas"] += 1
            if v["gravidade_max"] == "CRITICA":
                u["problemas_criticos"] += 1
            if v["status_atendimento"] in ("ATENDIDO_PROTHEUS", "AGENDADO"):
                u["atendidos_protheus"] += 1
            else:
                u["sem_atendimento"] += 1
            if v["reincidente"]:
                u["reincidentes"] += 1

    cidades_out = []
    for u in cidades_agg.values():
        p_va = (u["fez_antes"] / u["saidas"] * 100.0) if u["saidas"] > 0 else 0.0
        p_au = (u["auditadas"] / u["vistorias"] * 100.0) if u["vistorias"] > 0 else 0.0
        p_at = (u["atendidos_protheus"] / u["problemas"] * 100.0) if u["problemas"] > 0 else (100.0 if u["vistorias"] > 0 else 0.0)
        u["pct_vist_antes"] = round(p_va, 1)
        u["pct_auditadas"] = round(p_au, 1)
        u["pct_atendidas"] = round(p_at, 1)
        if u["saidas"] > 0:
            u["icf_nota"] = round(0.50 * p_va + 0.25 * p_au + 0.25 * p_at, 1)
        elif u["vistorias"] > 0:
            u["icf_nota"] = round(0.60 * p_au + 0.40 * p_at, 1)
        cidades_out.append(u)
    cidades_out.sort(key=lambda x: (-x["sem_vistoria"], -x["sem_atendimento"], x["icf_nota"], x["nome"]))

    # Top defeitos e auditores
    top_defeitos = [
        {
            "item": k,
            "codigo": defeitos_info[k].get("codigo", ""),
            "descricao": defeitos_info[k].get("descricao", k),
            "categoria": defeitos_info[k].get("categoria", ""),
            "gravidade": defeitos_info[k].get("gravidade", "MODERADA"),
            "qtd": cnt,
        }
        for k, cnt in defeitos_counter.most_common(15)
    ]
    top_categorias = [{"categoria": k, "qtd": v} for k, v in categorias_counter.most_common(12)]
    auditores_out = []
    for st_a in auditores_stats.values():
        slas = st_a.pop("slas")
        st_a["sla_medio_min"] = round(sum(slas) / len(slas), 1) if slas else None
        auditores_out.append(st_a)
    auditores_out.sort(key=lambda x: -x["qtd_auditadas"])

    # Enriquecer agendamentos com status de vencimento
    hoje_iso = datetime.now().strftime("%Y-%m-%d")
    agendamentos_out = []
    for ag in rows_agend:
        inf_ag = resolver_info_filial(ag["filial_codigo"])
        ag_iso = ag.get("agenda_iso") or ""
        atrasado = bool(ag_iso and ag_iso < hoje_iso)
        agendamentos_out.append({
            **ag,
            "cidade_nome": inf_ag["nome"],
            "agenda_br": datetime.strptime(ag_iso, "%Y-%m-%d").strftime("%d/%m/%Y") if ag_iso else "-",
            "data_reg_br": datetime.strptime(ag["data_registro_iso"], "%Y-%m-%d").strftime("%d/%m/%Y") if ag.get("data_registro_iso") else "-",
            "atrasado": atrasado,
        })

    return {
        "meta": {
            "escopo": esc_info["escopo"],
            "titulo": esc_info["titulo"],
            "modo": modo,
            "data_ini": d_ini,
            "data_fim": d_fim,
            "data_ini_br": datetime.strptime(d_ini, "%Y-%m-%d").strftime("%d/%m/%Y"),
            "data_fim_br": datetime.strptime(d_fim, "%Y-%m-%d").strftime("%d/%m/%Y"),
            "qtd_dias": len(dias),
            "turno": turno_f,
            "tolerancia_min": tol_min,
            "gerado_em": datetime.now().strftime("%d/%m/%Y %H:%M"),
            "avisos": notas_aviso,
        },
        "kpis": {
            "total_saidas": tot_saidas,
            "sem_vistoria": sem_vistoria,
            "fez_antes_de_sair": fez_antes_count,
            "vistoria_apos_saida": apos_saida_count,
            "saiu_sem_auditoria": saiu_sem_aud_count,
            "fez_antes_sem_auditoria": fez_antes_sem_aud_count,
            "total_vistorias": tot_vist,
            "vistorias_auditadas": vist_auditadas,
            "vistorias_sem_auditoria": vist_pendentes_aud,
            "vistorias_com_problema": vist_problemas,
            "placas_com_problema": placas_problema,
            "problemas_criticos": prob_criticos,
            "atendidos_protheus": prob_atendidos_protheus,
            "agendados": prob_agendados,
            "sem_atendimento": prob_sem_atend,
            "reincidentes": prob_reincidentes,
            "pct_vistoria_antes": pct_vist_antes,
            "pct_auditadas": pct_auditadas,
            "pct_atendimento": pct_atend,
            "icf_nota": icf_geral,
        },
        "saidas_cruzadas": saidas_cruzadas,
        "retidos_com_vistoria": [v for v in vistorias_tratadas if not v["saiu_operar"]],
        "problemas": problemas_detalhados,
        "cidades": cidades_out,
        "vistorias": vistorias_tratadas,
        "agendamentos": agendamentos_out,
        "bi": {
            "top_defeitos": top_defeitos,
            "top_categorias": top_categorias,
            "turnos": turnos_stats,
            "auditores": auditores_out,
            "anomalias_massa": [v for v in vistorias_tratadas if v["anomalia_massa"]],
        },
    }


# ==============================================================================
# 5. GERENCIADOR DE JOBS ASSÍNCRONOS, TRATATIVAS, LOTES E CATÁLOGO
# ==============================================================================

def _limpar_jobs_expirados() -> None:
    agora = time.time()
    exp = [k for k, v in _JOBS_VIST.items() if (agora - float(v.get("criado_ts", 0))) > _JOB_VIST_TTL_S]
    for k in exp:
        _JOBS_VIST.pop(k, None)


def iniciar_job_analise(engine: Any, params: Dict[str, Any]) -> Dict[str, Any]:
    escopo = str(params.get("escopo") or "all").strip()
    modo = str(params.get("modo") or "dia").lower().strip()
    data_ref = params.get("data_ref") or params.get("data")
    data_ini = params.get("data_ini")
    data_fim = params.get("data_fim")
    turno = str(params.get("turno") or "all").strip()
    tol = int(params.get("tolerancia_min") or 10)
    forcar = bool(params.get("forcar_inlog", False))
    incluir_sem_csv = bool(params.get("incluir_cidades_sem_csv", False))

    job_id = secrets.token_hex(10)
    done_evt = threading.Event()
    res_box: List[Dict[str, Any]] = []
    err_box: List[Exception] = []

    with _JOBS_VIST_LOCK:
        _limpar_jobs_expirados()
        _JOBS_VIST[job_id] = {
            "job_id": job_id,
            "tipo": "analise",
            "status": "running",
            "progresso_pct": 5.0,
            "mensagem": "Iniciando análise de vistorias...",
            "criado_ts": time.time(),
            "resultado": None,
            "erro": None,
        }

    def _on_prog(upd: Dict[str, Any]) -> None:
        with _JOBS_VIST_LOCK:
            j = _JOBS_VIST.get(job_id)
            if j:
                j["progresso_pct"] = upd.get("progresso_pct", j["progresso_pct"])
                j["mensagem"] = upd.get("mensagem", j["mensagem"])

    def _worker() -> None:
        try:
            res = analisar_painel_vistorias(
                engine=engine,
                escopo=escopo,
                modo=modo,
                data_ref=data_ref,
                data_ini=data_ini,
                data_fim=data_fim,
                turno=turno,
                tolerancia_min=tol,
                forcar_inlog=forcar,
                incluir_cidades_sem_csv=incluir_sem_csv,
                progress_cb=_on_prog,
            )
            res_box.append(res)
            with _JOBS_VIST_LOCK:
                j = _JOBS_VIST.get(job_id)
                if j:
                    j["status"] = "done"
                    j["progresso_pct"] = 100.0
                    j["mensagem"] = "Análise concluída!"
                    j["resultado"] = res
        except Exception as e:
            err_box.append(e)
            with _JOBS_VIST_LOCK:
                j = _JOBS_VIST.get(job_id)
                if j:
                    j["status"] = "error"
                    j["erro"] = str(e)
        finally:
            done_evt.set()

    threading.Thread(target=_worker, daemon=True).start()
    if done_evt.wait(timeout=8.0):
        if err_box:
            raise err_box[0]
        return {
            "job_id": job_id,
            "status": "done",
            "progresso_pct": 100.0,
            "concluido_imediato": True,
            "resultado": res_box[0],
        }
    return {
        "job_id": job_id,
        "status": "running",
        "progresso_pct": 10.0,
        "concluido_imediato": False,
    }


def iniciar_job_sync_giros(params: Dict[str, Any]) -> Dict[str, Any]:
    filiais = params.get("filiais") or []
    escopo = str(params.get("escopo") or "").strip()
    if not filiais and escopo:
        filiais = resolver_escopo_filiais(escopo)["filiais"]
    data_ini = str(params.get("data_ini") or "").strip()
    data_fim = str(params.get("data_fim") or data_ini).strip()
    username = params.get("username")
    password = params.get("password")
    incluir_ag = bool(params.get("incluir_agendamentos", True))

    job_id = secrets.token_hex(10)
    with _JOBS_VIST_LOCK:
        _limpar_jobs_expirados()
        _JOBS_VIST[job_id] = {
            "job_id": job_id,
            "tipo": "giros_sync",
            "status": "running",
            "progresso_pct": 1.0,
            "mensagem": "Conectando ao GirosPlus...",
            "criado_ts": time.time(),
            "resultado": None,
            "erro": None,
        }

    def _on_prog(upd: Dict[str, Any]) -> None:
        with _JOBS_VIST_LOCK:
            j = _JOBS_VIST.get(job_id)
            if j:
                j["progresso_pct"] = upd.get("progresso_pct", j["progresso_pct"])
                j["mensagem"] = upd.get("mensagem", j["mensagem"])

    def _worker() -> None:
        try:
            res = sincronizar_girosplus_readonly(
                filiais=filiais,
                data_ini=data_ini,
                data_fim=data_fim,
                username=username,
                password=password,
                incluir_agendamentos=incluir_ag,
                progress_cb=_on_prog,
            )
            with _JOBS_VIST_LOCK:
                j = _JOBS_VIST.get(job_id)
                if j:
                    j["status"] = "done"
                    j["progresso_pct"] = 100.0
                    j["mensagem"] = "Sincronização concluída!"
                    j["resultado"] = res
        except Exception as e:
            with _JOBS_VIST_LOCK:
                j = _JOBS_VIST.get(job_id)
                if j:
                    j["status"] = "error"
                    j["erro"] = str(e)

    threading.Thread(target=_worker, daemon=True).start()
    return {"job_id": job_id, "status": "running", "progresso_pct": 1.0}


def obter_status_job(job_id: str) -> Optional[Dict[str, Any]]:
    with _JOBS_VIST_LOCK:
        j = _JOBS_VIST.get(str(job_id or "").strip())
        return dict(j) if j else None


def salvar_tratativa(dados: Dict[str, Any]) -> Dict[str, Any]:
    recno_id = str(dados.get("recno_id") or "").strip()
    if not recno_id:
        raise ValueError("recno_id obrigatório.")
    status = str(dados.get("status_interno") or "PENDENTE").upper().strip()
    validos = {"PENDENTE", "EM_OFICINA", "AGUARDANDO_PECA", "RESOLVIDO", "LIBERADO_COM_RESTRICAO", "FALSO_POSITIVO"}
    if status not in validos:
        raise ValueError("Status de tratativa inválido.")
    agora = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    placa = formatar_placa_hifen(dados.get("placa"))
    filial = normalizar_filial_codigo(dados.get("filial_codigo"))
    os_int = str(dados.get("os_interna") or "").strip()
    resp_t = str(dados.get("responsavel_tratativa") or "").strip()
    obs_g = str(dados.get("observacao_gestor") or "").strip()

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.execute(
                    """
                    INSERT INTO vistorias_tratativas
                    (recno_id, placa, filial_codigo, status_interno, os_interna, responsavel_tratativa, observacao_gestor, atualizado_em)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (recno_id) DO UPDATE SET
                        placa = CASE WHEN excluded.placa <> '' THEN excluded.placa ELSE vistorias_tratativas.placa END,
                        filial_codigo = CASE WHEN excluded.filial_codigo <> '' THEN excluded.filial_codigo ELSE vistorias_tratativas.filial_codigo END,
                        status_interno = excluded.status_interno,
                        os_interna = excluded.os_interna,
                        responsavel_tratativa = excluded.responsavel_tratativa,
                        observacao_gestor = excluded.observacao_gestor,
                        atualizado_em = excluded.atualizado_em
                    """,
                    (recno_id, placa, filial, status, os_int, resp_t, obs_g, agora),
                )
        finally:
            conn.close()
    return {
        "recno_id": recno_id,
        "status_interno": status,
        "os_interna": os_int,
        "responsavel_tratativa": resp_t,
        "observacao_gestor": obs_g,
        "atualizado_em": agora,
    }


def obter_catalogo_e_resumo() -> Dict[str, Any]:
    conn = db.get_connection()
    try:
        st = conn.execute(
            "SELECT COUNT(*) AS total, MIN(data_iso) AS dmin, MAX(data_iso) AS dmax FROM vistorias_registros"
        ).fetchone()
        ag_tot = conn.execute("SELECT COUNT(*) AS c FROM vistorias_agendamentos").fetchone()["c"]
        lotes = [dict(r) for r in conn.execute("SELECT * FROM vistorias_lotes ORDER BY criado_em DESC LIMIT 50").fetchall()]
        fil_counts = {
            r["filial_codigo"]: r["c"]
            for r in conn.execute("SELECT filial_codigo, COUNT(*) AS c FROM vistorias_registros GROUP BY filial_codigo").fetchall()
        }
    finally:
        conn.close()

    for lt in lotes:
        try:
            lt["filiais"] = json.loads(lt.get("filiais_json") or "[]")
        except Exception:
            lt["filiais"] = []

    unidades_out = []
    for u in UNIDADES_UNIFICADAS:
        fils_u = list(u["filiais"])
        if u["contrato_id"]:
            for leg_c, (_, leg_cid) in FILIAIS_LEGADAS_CONTRATO.items():
                if leg_cid == u["contrato_id"] and leg_c not in fils_u:
                    fils_u.append(leg_c)
        qtd_u = sum(fil_counts.get(fc, 0) for fc in fils_u)
        unidades_out.append({**u, "qtd_banco": qtd_u})

    return {
        "unidades": unidades_out,
        "filiais": [{**f, "qtd_banco": fil_counts.get(f["codigo"], 0)} for f in FILIAIS_OFICIAIS],
        "contratos": CONTRATOS_OPERACIONAIS,
        "banco": {
            "total_vistorias": st["total"] if st else 0,
            "data_min": st["dmin"] if st and st["dmin"] else "",
            "data_max": st["dmax"] if st and st["dmax"] else "",
            "total_agendamentos": ag_tot,
        },
        "lotes": lotes,
        "giros_env_configurado": bool(os.getenv("GIROS_USERNAME", "").strip() and os.getenv("GIROS_PASSWORD", "").strip()),
    }


def excluir_lote(lote_id: str) -> bool:
    lid = str(lote_id or "").strip()
    if not lid:
        return False
    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.execute("DELETE FROM vistorias_registros WHERE lote_id = ?", (lid,))
                cur = conn.execute("DELETE FROM vistorias_lotes WHERE id = ?", (lid,))
                return (cur.rowcount or 0) > 0
        finally:
            conn.close()


# ==============================================================================
# 6. EXPORTADORES CORPORATIVOS: EXCEL (.xlsx), PDF EXECUTIVO E CSV TRATADO
# ==============================================================================

def _estilizar_aba_excel(ws, col_widths: List[int]) -> None:
    fill_hdr = PatternFill("solid", fgColor="0F766E")
    font_hdr = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
    border_thin = Border(
        left=Side(style="thin", color="CBD5E1"),
        right=Side(style="thin", color="CBD5E1"),
        top=Side(style="thin", color="CBD5E1"),
        bottom=Side(style="thin", color="CBD5E1"),
    )
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(col_widths))}{max(1, ws.max_row)}"
    for col_idx, w in enumerate(col_widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = w
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = fill_hdr
        cell.font = font_hdr
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = border_thin
    ws.row_dimensions[1].height = 24
    for r_idx in range(2, ws.max_row + 1):
        for c_idx in range(1, len(col_widths) + 1):
            c = ws.cell(row=r_idx, column=c_idx)
            c.font = Font(name="Calibri", size=10, color="1E293B")
            c.border = border_thin
            c.alignment = Alignment(vertical="center")


def gerar_excel_painel_vistorias(dados: Dict[str, Any]) -> Tuple[bytes, str]:
    wb = Workbook()
    meta = dados.get("meta") or {}
    kpis = dados.get("kpis") or {}

    # Aba 1: Resumo & Cidades
    ws_res = wb.active
    ws_res.title = "1. Resumo & Cidades"
    ws_res.append(["Indicador / Cidade", "Valor / Filial", "Saídas", "Sem Vist.", "Vist. Antes", "Saiu s/ Aud.", "Vistorias", "Auditadas", "Problemas", "Sem Atend.", "Reincid.", "Nota ICF (%)"])
    ws_res.append([
        f"CONSOLIDADO — {meta.get('titulo', '')}",
        f"{meta.get('data_ini_br', '')} a {meta.get('data_fim_br', '')}",
        kpis.get("total_saidas", 0),
        kpis.get("sem_vistoria", 0),
        kpis.get("fez_antes_de_sair", 0),
        kpis.get("saiu_sem_auditoria", 0),
        kpis.get("total_vistorias", 0),
        kpis.get("vistorias_auditadas", 0),
        kpis.get("vistorias_com_problema", 0),
        kpis.get("sem_atendimento", 0),
        kpis.get("reincidentes", 0),
        kpis.get("icf_nota", 0.0),
    ])
    for c in (dados.get("cidades") or []):
        ws_res.append([
            c.get("nome"),
            c.get("filial_codigo") or c.get("contrato_id"),
            c.get("saidas", 0),
            c.get("sem_vistoria", 0),
            c.get("fez_antes", 0),
            c.get("saiu_sem_auditoria", 0),
            c.get("vistorias", 0),
            c.get("auditadas", 0),
            c.get("problemas", 0),
            c.get("sem_atendimento", 0),
            c.get("reincidentes", 0),
            c.get("icf_nota", 0.0),
        ])
    _estilizar_aba_excel(ws_res, [34, 22, 10, 11, 11, 12, 11, 11, 11, 12, 10, 13])

    # Aba 2: Saídas x Vistorias
    ws_sai = wb.create_sheet("2. Saídas x Vistorias")
    hdr_saidas = [
        "Data", "Cidade / Filial", "Placa", "Turno", "Saída Garagem", "Hora Vistoria",
        "Δ Saída (min)", "Fez Antes?", "Visto", "Saiu s/ Auditoria?", "Motivo Auditoria",
        "Problema?", "Protheus", "Status Final", "Motorista", "Setores", "Não Conformidades"
    ]
    ws_sai.append(hdr_saidas)
    for s in (dados.get("saidas_cruzadas") or []):
        ws_sai.append([
            s.get("data_br"), s.get("cidade_nome"), s.get("placa"), s.get("turno"),
            s.get("saida_hhmm"), s.get("vistoria_hhmm"),
            s.get("delta_saida_min") if s.get("delta_saida_min") is not None else "-",
            "SIM" if s.get("fez_antes_de_sair") else ("NÃO" if s.get("tem_vistoria") else "SEM VISTORIA"),
            s.get("visto") or "NÃO",
            "SIM" if s.get("saiu_sem_auditoria") else "NÃO",
            s.get("motivo_auditoria"),
            "SIM" if s.get("tem_problema") else "NÃO",
            s.get("protheus") or "-",
            s.get("status_saida"),
            s.get("motorista_telemetria"),
            s.get("setores") or "-",
            s.get("nao_conformidades_raw") or "-",
        ])
    _estilizar_aba_excel(ws_sai, [12, 28, 12, 10, 13, 13, 13, 13, 8, 17, 26, 11, 11, 28, 26, 22, 42])

    # Aba 3: Sem Vistoria (Críticos)
    ws_sv = wb.create_sheet("3. Sem Vistoria")
    ws_sv.append(["Data", "Cidade / Filial", "Placa", "Turno", "Saída Garagem", "Km Rodado", "Motorista", "Setores", "Situação"])
    for s in (dados.get("saidas_cruzadas") or []):
        if not s.get("tem_vistoria") or s.get("status_saida") == "VISTORIA_APOS_SAIDA":
            ws_sv.append([
                s.get("data_br"), s.get("cidade_nome"), s.get("placa"), s.get("turno"),
                s.get("saida_hhmm"), s.get("km_rodado"), s.get("motorista_telemetria"),
                s.get("setores") or "-",
                "SEM VISTORIA" if not s.get("tem_vistoria") else f"VISTORIA APÓS SAÍDA (+{s.get('delta_saida_min')} min)",
            ])
    _estilizar_aba_excel(ws_sv, [12, 28, 12, 10, 13, 11, 28, 24, 28])

    # Aba 4: Saíram Sem Auditoria
    ws_sa = wb.create_sheet("4. Saíram Sem Auditoria")
    ws_sa.append(["Data", "Cidade / Filial", "Placa", "Turno", "Saída", "Vistoria", "Fez Antes?", "Visto", "Auditor", "Hora Visto", "Motivo", "Problema?", "Protheus"])
    for s in (dados.get("saidas_cruzadas") or []):
        if s.get("tem_vistoria") and s.get("saiu_sem_auditoria"):
            ws_sa.append([
                s.get("data_br"), s.get("cidade_nome"), s.get("placa"), s.get("turno"),
                s.get("saida_hhmm"), s.get("vistoria_hhmm"),
                "SIM" if s.get("fez_antes_de_sair") else "NÃO",
                s.get("visto") or "NÃO", s.get("auditor_usuario") or "-", s.get("auditoria_hhmm") or "-",
                s.get("motivo_auditoria"), "SIM" if s.get("tem_problema") else "NÃO", s.get("protheus") or "-",
            ])
    _estilizar_aba_excel(ws_sa, [12, 28, 12, 10, 10, 10, 11, 8, 18, 11, 28, 11, 11])

    # Aba 5: Problemas & Atendimentos
    ws_pr = wb.create_sheet("5. Problemas & Atendimentos")
    ws_pr.append([
        "ID", "Data", "Hora", "Cidade / Filial", "Placa", "Ordem", "Gravidade",
        "Qtd NC", "Status Atendimento", "Protheus", "Visto", "Auditor",
        "Saiu p/ Operar?", "Reincidente?", "Dias Reincid.", "Tratativa Interna",
        "Não Conformidades", "Observação"
    ])
    for p in (dados.get("problemas") or []):
        ws_pr.append([
            p.get("recno_id"), p.get("data_br"), p.get("hora"), p.get("cidade_nome"),
            p.get("placa"), p.get("ordem"), p.get("gravidade_max"), p.get("qtd_nc"),
            p.get("status_atendimento"), p.get("protheus") or "-", p.get("visto") or "NÃO",
            p.get("auditor_usuario") or "-",
            f"SIM ({p.get('saida_hhmm')})" if p.get("saiu_operar") else "NÃO",
            "SIM" if p.get("reincidente") else "NÃO",
            ", ".join(p.get("dias_reincidencia") or []) or "-",
            p.get("tratativa_status"),
            p.get("nao_conformidades_raw") or "-",
            p.get("obsv_raw") or "-",
        ])
    _estilizar_aba_excel(ws_pr, [10, 12, 8, 26, 12, 10, 12, 9, 22, 11, 8, 16, 16, 12, 18, 18, 44, 36])

    # Aba 6: Ranking Defeitos & Turnos
    ws_bi = wb.create_sheet("6. Ranking Defeitos & Turnos")
    ws_bi.append(["Item / Etapa Não Conforme", "Código", "Categoria", "Gravidade", "Ocorrências"])
    for d in ((dados.get("bi") or {}).get("top_defeitos") or []):
        ws_bi.append([d.get("descricao"), d.get("codigo"), d.get("categoria"), d.get("gravidade"), d.get("qtd")])
    _estilizar_aba_excel(ws_bi, [44, 12, 24, 14, 14])

    # Aba 7: Base Vistorias Tratada
    ws_bt = wb.create_sheet("7. Base Vistorias Tratada")
    ws_bt.append([
        "ID", "Data", "Hora", "Turno", "Filial", "Cidade", "Placa", "Ordem",
        "Responsável", "Visto", "Protheus", "Auditor", "Data Auditoria",
        "SLA (min)", "Qtd NC", "Gravidade", "Não Conformidades", "Observação"
    ])
    for v in (dados.get("vistorias") or []):
        ws_bt.append([
            v.get("recno_id"), v.get("data_br"), v.get("hora"), v.get("turno"),
            v.get("filial_codigo"), v.get("cidade_nome"), v.get("placa"), v.get("ordem"),
            v.get("responsavel"), v.get("visto") or "NÃO", v.get("protheus") or "-",
            v.get("auditor_usuario") or "-", _fmt_dt_br(v.get("auditoria_dt")),
            v.get("sla_auditoria_min") if v.get("sla_auditoria_min") is not None else "-",
            v.get("qtd_nc"), v.get("gravidade_max"),
            v.get("nao_conformidades_raw") or "-", v.get("obsv_raw") or "-",
        ])
    _estilizar_aba_excel(ws_bt, [10, 12, 8, 10, 13, 24, 12, 10, 18, 8, 11, 16, 17, 11, 9, 12, 42, 36])

    buf = io.BytesIO()
    wb.save(buf)
    tag_dt = f"{meta.get('data_ini', 'dia')}_{meta.get('data_fim', '')}".strip("_")
    fn = f"Auditoria_Vistorias_Locar_{tag_dt}.xlsx"
    return buf.getvalue(), fn


def gerar_csv_tratado_vistorias(dados: Dict[str, Any]) -> Tuple[bytes, str]:
    meta = dados.get("meta") or {}
    out = io.StringIO()
    writer = csv.writer(out, delimiter=";", lineterminator="\r\n")
    writer.writerow([
        "ID", "Data", "Hora", "Turno", "Filial", "Cidade", "Placa", "Ordem",
        "Responsavel", "Visto", "Protheus", "Auditor", "Data_Auditoria", "SLA_Min",
        "Tem_Problema", "Gravidade", "Qtd_NC", "Status_Atendimento",
        "Saiu_Operar", "Hora_Saida", "Fez_Antes_Sair", "Saiu_Sem_Auditoria",
        "Reincidente", "Nao_Conformidades", "Observacao", "Tratativa_Interna"
    ])
    for v in (dados.get("vistorias") or []):
        writer.writerow([
            v.get("recno_id"), v.get("data_br"), v.get("hora"), v.get("turno"),
            v.get("filial_codigo"), v.get("cidade_nome"), v.get("placa"), v.get("ordem"),
            v.get("responsavel"), v.get("visto") or "NAO", v.get("protheus") or "",
            v.get("auditor_usuario") or "", _fmt_dt_br(v.get("auditoria_dt")),
            v.get("sla_auditoria_min") if v.get("sla_auditoria_min") is not None else "",
            "SIM" if v.get("tem_problema") else "NAO", v.get("gravidade_max"), v.get("qtd_nc"),
            v.get("status_atendimento"),
            "SIM" if v.get("saiu_operar") else "NAO", v.get("saida_hhmm") or "",
            "SIM" if v.get("fez_antes_de_sair") else ("NAO" if v.get("saiu_operar") else ""),
            "SIM" if v.get("saiu_sem_auditoria") else ("NAO" if v.get("saiu_operar") else ""),
            "SIM" if v.get("reincidente") else "NAO",
            v.get("nao_conformidades_raw") or "", v.get("obsv_raw") or "", v.get("tratativa_status") or "",
        ])
    tag_dt = f"{meta.get('data_ini', 'dia')}_{meta.get('data_fim', '')}".strip("_")
    return out.getvalue().encode("utf-8-sig"), f"Vistorias_Tratadas_Locar_{tag_dt}.csv"


class _VistPdfCanvas(rl_canvas.Canvas):
    def __init__(self, *args: Any, footer_left: str = "", **kwargs: Any):
        super().__init__(*args, **kwargs)
        self._saved_states: List[Dict[str, Any]] = []
        self._footer_left = footer_left

    def showPage(self):
        self._saved_states.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        tot = len(self._saved_states)
        for st in self._saved_states:
            self.__dict__.update(st)
            self._draw_footer(tot)
            super().showPage()
        super().save()

    def _draw_footer(self, tot: int):
        w, _ = self._pagesize
        self.saveState()
        self.setStrokeColor(colors.HexColor("#CBD5E1"))
        self.setLineWidth(0.5)
        self.line(12 * mm, 11 * mm, w - 12 * mm, 11 * mm)
        self.setFont("Helvetica", 7.5)
        self.setFillColor(colors.HexColor("#64748B"))
        self.drawString(12 * mm, 7 * mm, self._footer_left)
        self.drawRightString(w - 12 * mm, 7 * mm, f"Página {self._pageNumber} de {tot}")
        self.restoreState()


def gerar_pdf_painel_vistorias(dados: Dict[str, Any]) -> Tuple[bytes, str]:
    meta = dados.get("meta") or {}
    kpis = dados.get("kpis") or {}
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=landscape(A4),
        leftMargin=12 * mm,
        rightMargin=12 * mm,
        topMargin=11 * mm,
        bottomMargin=15 * mm,
    )
    s_tit = ParagraphStyle("vt", fontName="Helvetica-Bold", fontSize=14, textColor=colors.HexColor("#0F172A"), leading=17)
    s_sub = ParagraphStyle("vs", fontName="Helvetica", fontSize=8.5, textColor=colors.HexColor("#475569"), leading=11)
    s_sec = ParagraphStyle("vsec", fontName="Helvetica-Bold", fontSize=10, textColor=colors.HexColor("#0F766E"), spaceBefore=7, spaceAfter=4)
    s_cel = ParagraphStyle("vc", fontName="Helvetica", fontSize=7.4, textColor=colors.HexColor("#1E293B"), leading=9.5)
    s_cel_b = ParagraphStyle("vcb", fontName="Helvetica-Bold", fontSize=7.4, textColor=colors.HexColor("#0F172A"), leading=9.5)

    elems: List[Any] = []
    # Cabeçalho
    logo = RLImage(LOGO_PATH, width=28 * mm, height=9 * mm, kind="proportional") if os.path.isfile(LOGO_PATH) else Paragraph("<b>LOCAR</b>", s_tit)
    hdr_tbl = Table(
        [[
            logo,
            [
                Paragraph("RELATÓRIO EXECUTIVO DE AUDITORIA DE VISTORIAS & SAÍDAS", s_tit),
                Paragraph(f"Escopo: {xml_esc(str(meta.get('titulo', '')))} · Período: {xml_esc(str(meta.get('data_ini_br', '')))} a {xml_esc(str(meta.get('data_fim_br', '')))} · Gerado em {xml_esc(str(meta.get('gerado_em', '')))}", s_sub),
            ],
        ]],
        colWidths=[34 * mm, 239 * mm],
    )
    hdr_tbl.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LINEBELOW", (0, 0), (-1, -1), 1.2, colors.HexColor("#008844")),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    elems.append(hdr_tbl)
    elems.append(Spacer(1, 4 * mm))

    # Cards KPIs
    kpi_tbl = Table(
        [
            ["SAÍDAS FROTA", "SEM VISTORIA", "VIST. ANTES SAIR", "SAÍRAM S/ AUD.", "COM PROBLEMA", "SEM ATEND.", "REINCIDENTES", "NOTA ICF"],
            [
                str(kpis.get("total_saidas", 0)),
                str(kpis.get("sem_vistoria", 0)),
                f"{kpis.get('fez_antes_de_sair', 0)} ({kpis.get('pct_vistoria_antes', 0)}%)",
                str(kpis.get("saiu_sem_auditoria", 0)),
                str(kpis.get("vistorias_com_problema", 0)),
                str(kpis.get("sem_atendimento", 0)),
                str(kpis.get("reincidentes", 0)),
                f"{kpis.get('icf_nota', 0)}%",
            ],
        ],
        colWidths=[34 * mm] * 8,
    )
    kpi_tbl.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F1F5F9")),
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("FONTSIZE", (0, 0), (-1, 0), 7),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.HexColor("#475569")),
        ("FONTNAME", (0, 1), (-1, 1), "Helvetica-Bold"),
        ("FONTSIZE", (0, 1), (-1, 1), 10.5),
        ("TEXTCOLOR", (1, 1), (1, 1), colors.HexColor("#DC2626")),
        ("TEXTCOLOR", (3, 1), (3, 1), colors.HexColor("#D97706")),
        ("TEXTCOLOR", (5, 1), (5, 1), colors.HexColor("#DC2626")),
        ("TEXTCOLOR", (7, 1), (7, 1), colors.HexColor("#008844")),
        ("ALIGN", (0, 0), (-1, -1), "CENTER"),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("BOX", (0, 0), (-1, -1), 0.7, colors.HexColor("#CBD5E1")),
        ("INNERGRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#E2E8F0")),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]))
    elems.append(kpi_tbl)

    # Ranking Cidades (todas, sem corte)
    cidades = dados.get("cidades") or []
    if cidades:
        elems.append(Paragraph("1. Consolidado por Cidade / Filial", s_sec))
        linhas_cid = [["Cidade / Filial", "Saídas", "Sem Vist.", "Antes Sair", "Saiu s/ Aud.", "Vistorias", "Auditadas", "Problemas", "Sem Atend.", "Nota ICF"]]
        for c in cidades:
            linhas_cid.append([
                Paragraph(xml_esc(str(c.get("nome", ""))), s_cel_b),
                str(c.get("saidas", 0)), str(c.get("sem_vistoria", 0)), str(c.get("fez_antes", 0)),
                str(c.get("saiu_sem_auditoria", 0)), str(c.get("vistorias", 0)), str(c.get("auditadas", 0)),
                str(c.get("problemas", 0)), str(c.get("sem_atendimento", 0)), f"{c.get('icf_nota', 0)}%",
            ])
        t_cid = Table(linhas_cid, colWidths=[75 * mm, 19 * mm, 21 * mm, 21 * mm, 23 * mm, 21 * mm, 21 * mm, 22 * mm, 23 * mm, 21 * mm], repeatRows=1)
        t_cid.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0F766E")),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, -1), 7.5),
            ("ALIGN", (1, 0), (-1, -1), "CENTER"),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F8FAFC")]),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
            ("TOPPADDING", (0, 0), (-1, -1), 3),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ]))
        elems.append(t_cid)

    # 2. Relação Completa de Saídas & Auditoria (TODOS os registros, incluindo feitos/conformes)
    todas_saidas = list(dados.get("saidas_cruzadas") or [])
    if todas_saidas:
        qtd_com_vist = sum(1 for s in todas_saidas if s.get("tem_vistoria"))
        qtd_conforme = sum(1 for s in todas_saidas if s.get("status_saida") == "CONFORME")
        qtd_sem_vist = sum(1 for s in todas_saidas if s.get("status_saida") == "SEM_VISTORIA")
        elems.append(
            Paragraph(
                f"2. Relação Completa de Saídas & Auditoria ({len(todas_saidas)} saídas — "
                f"{qtd_com_vist} com vistoria · {qtd_conforme} conformes · {qtd_sem_vist} sem vistoria)",
                s_sec,
            )
        )
        linhas_sd = [["Data", "Cidade", "Placa", "Turno", "Saída", "Vistoria", "Δ min", "Visto", "Auditoria", "Status"]]
        estilo_sd = [
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0F172A")),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, -1), 7.1),
            ("ALIGN", (3, 0), (8, -1), "CENTER"),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
            ("TOPPADDING", (0, 0), (-1, -1), 2.8),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2.8),
        ]
        for idx_s, s in enumerate(todas_saidas, start=1):
            st_raw = str(s.get("status_saida", ""))
            visto_fmt = "SIM" if str(s.get("visto") or "").upper() in ("S", "SIM") else "NÃO"
            aud_fmt = str(s.get("auditoria_hhmm") or "-")
            linhas_sd.append([
                s.get("data_br", ""),
                Paragraph(xml_esc(str(s.get("cidade_nome", ""))[:26]), s_cel),
                Paragraph(f"<b>{xml_esc(str(s.get('placa', '')))}</b>", s_cel_b),
                s.get("turno", ""),
                s.get("saida_hhmm", "-"),
                s.get("vistoria_hhmm", "-"),
                str(s.get("delta_saida_min")) if s.get("delta_saida_min") is not None else "-",
                visto_fmt,
                aud_fmt,
                Paragraph(xml_esc(st_raw.replace("_", " ")), s_cel),
            ])
            if st_raw == "CONFORME":
                estilo_sd.append(("BACKGROUND", (0, idx_s), (-1, idx_s), colors.HexColor("#ECFDF5")))
            elif st_raw == "SAIU_SEM_AUDITORIA":
                estilo_sd.append(("BACKGROUND", (0, idx_s), (-1, idx_s), colors.HexColor("#FEFCE8")))
            elif st_raw in ("VISTORIA_APOS_SAIDA", "SAIU_COM_PROBLEMA_SEM_ATENDIMENTO"):
                estilo_sd.append(("BACKGROUND", (0, idx_s), (-1, idx_s), colors.HexColor("#FFF7ED")))
            elif idx_s % 2 == 0:
                estilo_sd.append(("BACKGROUND", (0, idx_s), (-1, idx_s), colors.HexColor("#FEF2F2")))
        t_sd = Table(
            linhas_sd,
            colWidths=[19 * mm, 44 * mm, 21 * mm, 17 * mm, 14 * mm, 16 * mm, 13 * mm, 13 * mm, 23 * mm, 93 * mm],
            repeatRows=1,
        )
        t_sd.setStyle(TableStyle(estilo_sd))
        elems.append(t_sd)

    # 3. Todas as Vistorias Registradas no GirosPlus (incluindo feitas e não cruzadas com saída)
    todas_vists = list(dados.get("vistorias") or [])
    if todas_vists:
        qtd_aud_v = sum(1 for v in todas_vists if str(v.get("visto") or "").upper() in ("S", "SIM"))
        elems.append(
            Paragraph(
                f"3. Vistorias Registradas no GirosPlus ({len(todas_vists)} registros — {qtd_aud_v} auditadas)",
                s_sec,
            )
        )
        linhas_vs = [["Data", "Hora", "Cidade", "Placa", "Responsável", "Visto", "Auditoria", "Saída", "Status Saída", "Situação"]]
        estilo_vs = [
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0F766E")),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, -1), 7.0),
            ("ALIGN", (0, 0), (1, -1), "CENTER"),
            ("ALIGN", (5, 0), (7, -1), "CENTER"),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F8FAFC")]),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
            ("TOPPADDING", (0, 0), (-1, -1), 2.8),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2.8),
        ]
        for v in todas_vists:
            visto_v = "SIM" if str(v.get("visto") or "").upper() in ("S", "SIM") else "NÃO"
            aud_dt_v = _parse_dt_str(v.get("auditoria_dt"))
            aud_str_v = aud_dt_v.strftime("%d/%m %H:%M") if aud_dt_v else "-"
            sit_v = "COM PROBLEMA" if v.get("tem_problema") else "OK / SEM AVARIAS"
            st_s_v = str(v.get("status_saida") or "NAO_CRUZADO").replace("_", " ")
            linhas_vs.append([
                v.get("data_br", ""),
                v.get("hora", "-"),
                Paragraph(xml_esc(str(v.get("cidade_nome", ""))[:24]), s_cel),
                Paragraph(f"<b>{xml_esc(str(v.get('placa', '')))}</b>", s_cel_b),
                Paragraph(xml_esc(str(v.get("responsavel") or "-")[:24]), s_cel),
                visto_v,
                aud_str_v,
                str(v.get("saida_hhmm") or "-"),
                Paragraph(xml_esc(st_s_v), s_cel),
                Paragraph(xml_esc(sit_v), s_cel),
            ])
        t_vs = Table(
            linhas_vs,
            colWidths=[19 * mm, 13 * mm, 36 * mm, 21 * mm, 38 * mm, 12 * mm, 22 * mm, 14 * mm, 52 * mm, 46 * mm],
            repeatRows=1,
        )
        t_vs.setStyle(TableStyle(estilo_vs))
        elems.append(t_vs)

    # 4. Problemas e Atendimentos (todos os registros, sem corte)
    probs = dados.get("problemas") or []
    if probs:
        sec_num_pr = 4 if todas_vists else 3
        elems.append(Paragraph(f"{sec_num_pr}. Veículos com Não Conformidades & Status de Atendimento ({len(probs)} registros)", s_sec))
        linhas_pr = [["Data", "Cidade", "Placa", "Grav.", "Atendimento", "Protheus", "Reinc.", "Não Conformidades / Observação"]]
        for p in probs:
            nc_txt = (p.get("nao_conformidades_raw") or p.get("obsv_raw") or "-")[:120]
            linhas_pr.append([
                p.get("data_br", ""),
                Paragraph(xml_esc(str(p.get("cidade_nome", ""))[:26]), s_cel),
                Paragraph(f"<b>{xml_esc(str(p.get('placa', '')))}</b>", s_cel_b),
                p.get("gravidade_max", ""),
                p.get("status_atendimento", "").replace("_", " "),
                p.get("protheus") or "-",
                "SIM" if p.get("reincidente") else "NÃO",
                Paragraph(xml_esc(nc_txt), s_cel),
            ])
        t_pr = Table(linhas_pr, colWidths=[20 * mm, 46 * mm, 22 * mm, 18 * mm, 32 * mm, 18 * mm, 13 * mm, 104 * mm], repeatRows=1)
        t_pr.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1E293B")),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, -1), 7.2),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F8FAFC")]),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
            ("TOPPADDING", (0, 0), (-1, -1), 3),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ]))
        elems.append(t_pr)

    doc.build(
        elems,
        canvasmaker=lambda *a, **kw: _VistPdfCanvas(
            *a,
            footer_left="LOCAR Saneamento Ambiental · Painel de Auditoria de Vistorias (GirosPlus × Telemetria)",
            **kw,
        ),
    )
    tag_dt = f"{meta.get('data_ini', 'dia')}_{meta.get('data_fim', '')}".strip("_")
    return buf.getvalue(), f"Relatorio_Vistorias_Locar_{tag_dt}.pdf"
