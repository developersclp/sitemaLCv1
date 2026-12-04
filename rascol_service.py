"""
Conector Oficial Rascol / RasSystem API (rascol_service.py)
Desenvolvido para sitemaLCv1 - Locar Saneamento Ambiental.

Responsável pela integração completa do contrato de Jaboatão dos Guararapes
(contrato_id='jaboatao', idFilial=1163) com a API REST RasSystem:
  - GET /filiais
  - GET /filiais/{idFilial}/rotulos
  - GET /filiais/{idFilial}/funcionarios
  - GET /filiais/{idFilial}/camadas
  - GET /filiais/{idFilial}/camadas/{idCamada}/geojson
  - GET /rotulos/{idRotulo}/veiculos
  - GET /modelosVeiculos
  - GET /tiposServicos
  - GET /veiculos/{idFilial}/rotulo/{idRotulo}/ultimasCoordenadas?completo=true
  - GET /veiculos/{idVeiculo}/rastreio
  - GET /veiculos/{idVeiculo}/eventos
  - GET /filiais/{idFilial}/rds
  - GET /filiais/{idFilial}/rds/{idRd}/dadoscompleto

Normaliza todos os retornos (frota, setores, RDs/macros, rastreio GPS,
motoristas, alarmes, falhas, telemetria e geofences) para o mesmo contrato
canônico utilizado pelo restante do Sistema LC.
"""

import json
import os
import re
import threading
import time
import unicodedata
from collections import OrderedDict, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Set, Tuple

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

import database as db


TZ_RECIFE = timezone(timedelta(hours=-3))

# Mapeamento oficial dos setores de coleta domiciliar de Jaboatão (numeração 01..25)
_SETORES_NOTURNOS_NUM_JABOATAO: Set[int] = {1, 2, 3, 4, 5, 6, 7, 8, 13}
_SETORES_DIURNOS_NUM_JABOATAO: Set[int] = {9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20}
_SETORES_DOMINGO_NUM_JABOATAO: Set[int] = {21, 22, 23, 24, 25}

# IDs oficiais de rótulos e camadas da Filial 1163 (Jaboatão dos Guararapes)
_CAMADA_DOMICILIAR_ID = 6295
_CAMADA_MANUAL_ID = 9164
_CAMADA_GARAGEM_ID = 6425
_CAMADA_ATERRO_ID = 6426
_ROTULO_TODOS_ID = 2302
_ROTULO_DOMICILIAR_ID = 2368
_ROTULO_CACAMBA_ID = 2830
_ROTULO_POLI_ID = 2402

# Fallback estático das geofences verificadas nas camadas 6425 e 6426 da Rascol Jaboatão
_GEOFENCES_PADRAO_JABOATAO: Tuple[List[Dict[str, Any]], List[Dict[str, Any]]] = (
    [{"lat": -8.152775, "lon": -34.936807, "ocorrencias": 50, "placas": 20}],
    [
        {"lat": -8.162474, "lon": -34.979661, "ocorrencias": 50, "placas": 20},
        {"lat": -8.165645, "lon": -34.978950, "ocorrencias": 50, "placas": 20},
    ],
)

_ROTULO_PARA_GRUPO_LC: Dict[str, Tuple[str, str, int]] = {
    "DOMICILIAR": ("JABOATAO - DOMICILIAR", "COMPACTADOR", 1),
    "SELETIVA": ("JABOATAO - SELETIVA", "SELETIVA", 2),
    "MANUAL": ("JABOATAO - MANUAL", "MANUAL", 3),
    "CACAMBA": ("JABOATAO - ENTULHO", "CACAMBA", 4),
    "POLINGUINDASTE": ("JABOATAO - CAIXA BROOKS", "POLIGUINDASTE", 5),
    "POLIGUINDASTE": ("JABOATAO - CAIXA BROOKS", "POLIGUINDASTE", 5),
    "VARRICAO": ("JABOATAO - VARRICAO", "VARRICAO", 6),
    "ORLA": ("JABOATAO - ORLA", "ORLA", 7),
    "ROCADEIRA": ("JABOATAO - CAPINA", "CAPINA", 8),
    "MOTOCICLETA": ("JABOATAO - FISCALIZACAO", "MOTO", 9),
}

_RE_PLACA_MERCOSUL = re.compile(r"\b([A-Z]{3})[-\s]?(\d[A-Z0-9]\d{2})\b")


def _norm_ascii(texto: Optional[str]) -> str:
    if not texto:
        return ""
    nfkd = unicodedata.normalize("NFKD", str(texto))
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch)).upper().strip()


def _parse_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(str(val).replace(",", "."))
    except (TypeError, ValueError):
        return default


def parse_rascol_dt(valor: Any) -> Optional[str]:
    """
    Converte timestamps variados da Rascol (+0000, -0300, -03, .000-03:00, sem TZ)
    para o horário local de Recife/Jaboatão (UTC-3) no padrão 'YYYY-MM-DDTHH:MM:SS'.
    """
    s = str(valor or "").strip()
    if not s:
        return None
    s = s.replace(" ", "T")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    elif re.search(r"[+-]\d{4}$", s):
        s = s[:-2] + ":" + s[-2:]
    elif re.search(r"[+-]\d{2}$", s):
        s = s + ":00"

    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        m = re.match(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})", s)
        if not m:
            return None
        return f"{m.group(1)}T{m.group(2)}"

    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ_RECIFE)
    else:
        dt = dt.astimezone(TZ_RECIFE)
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def to_rascol_param_dt(dt_iso_local: str) -> str:
    """Converte 'YYYY-MM-DDTHH:MM:SS' local para o formato exigido pela query Rascol."""
    limpo = str(dt_iso_local or "").strip().replace(" ", "T")[:19]
    if len(limpo) == 10:
        limpo += "T00:00:00"
    return f"{limpo}-03:00"


def normalizar_placa_rascol(placa_raw: Any, desc_raw: Any = "") -> str:
    """
    Normaliza placa ou identificador Rascol para 'AAA-XXXX' quando for veículo rodoviário,
    evitando sufixos ('GAJ-7125 A') e priorizando `placa_raw` sobre `desc_raw`.
    Quando `placa_raw` é apenas numérico (ex: IMEI de carrinho/lutocar), usa `desc_raw`.
    """
    p_up = _norm_ascii(placa_raw).rstrip(".")
    d_up = _norm_ascii(desc_raw).rstrip(".")

    m_p = _RE_PLACA_MERCOSUL.search(p_up)
    if m_p:
        return f"{m_p.group(1)}-{m_p.group(2)}"

    m_d = _RE_PLACA_MERCOSUL.search(d_up)
    if m_d:
        return f"{m_d.group(1)}-{m_d.group(2)}"

    base = d_up if (not p_up or re.fullmatch(r"[\d.\s-]+", p_up)) else p_up
    base = re.sub(r"\s+", "-", base.strip())
    return base


def _codigo_setor_por_numero_jaboatao(num: int) -> Optional[str]:
    if num == 111:
        num = 1
    if num in _SETORES_NOTURNOS_NUM_JABOATAO:
        return f"JABOATAO - SCDN {num:02d}"
    if num in _SETORES_DIURNOS_NUM_JABOATAO:
        return f"JABOATAO - SCDD {num:02d}"
    if num in _SETORES_DOMINGO_NUM_JABOATAO:
        return f"JABOATAO - SCDOMD {num:02d}"
    return None


def normalizar_setor_rascol(
    raw: Any, mapa_teclado: Optional[Dict[str, str]] = None
) -> str:
    """
    Converte nomes de setores e códigos de teclado Rascol para o padrão canônico de Jaboatão:
      - 'SCDDM09' / '9' -> 'JABOATAO - SCDD 09'
      - 'SCDNM01' / 'SCDNM 01 NOVO' / '1' / '111' -> 'JABOATAO - SCDN 01'
      - 'SCDDM21' -> 'JABOATAO - SCDOMD 21'
      - 'SCM 01' -> 'JABOATAO - SCM 01'
    """
    txt = _norm_ascii(raw)
    if not txt:
        return ""

    if mapa_teclado and txt in mapa_teclado:
        return mapa_teclado[txt]

    if "NOVO" in txt and re.search(r"\bSCDN?M?\s*0*1\b", txt):
        return "JABOATAO - SCDN 01"

    m_scd = re.search(r"\bSCD([DN])M?\s*0*(\d{1,3})\b", txt)
    if m_scd:
        turno = m_scd.group(1)
        num = int(m_scd.group(2))
        if num == 111:
            return "JABOATAO - SCDN 01"
        if turno == "D" and num in _SETORES_DOMINGO_NUM_JABOATAO:
            return f"JABOATAO - SCDOMD {num:02d}"
        return f"JABOATAO - SCD{turno} {num:02d}"

    m_outro = re.search(r"\b(SCM|CME|SCDOMD?)\s*0*(\d{1,2})\b", txt)
    if m_outro:
        pref = m_outro.group(1)
        if pref == "SCDOM":
            pref = "SCDOMD"
        return f"JABOATAO - {pref} {int(m_outro.group(2)):02d}"

    if re.fullmatch(r"\d{1,3}", txt):
        num = int(txt)
        if mapa_teclado and str(num) in mapa_teclado:
            return mapa_teclado[str(num)]
        cod_num = _codigo_setor_por_numero_jaboatao(num)
        if cod_num:
            return cod_num

    if txt.startswith("JABOATAO -"):
        return txt
    return f"JABOATAO - {txt}"


class RascolService:
    """Conector oficial da API RasSystem (Rascol) para Jaboatão dos Guararapes."""

    CONTRATO_ID = "jaboatao"

    def __init__(self):
        self.base_url = os.getenv(
            "RASCOL_BASE_URL", "https://backend.rassystem.com.br/app/v1/api"
        ).rstrip("/")
        self.username = os.getenv("RASCOL_USERNAME", "carlos.dorth").strip()
        self.password = os.getenv("RASCOL_PASSWORD", "@Dorth123").strip()
        try:
            self.filial_id = int(os.getenv("RASCOL_FILIAL_ID", "1163"))
        except ValueError:
            self.filial_id = 1163

        self.session = requests.Session()
        self.session.auth = (self.username, self.password)
        self.session.headers.update({"Accept": "application/json"})
        retry_policy = Retry(
            total=2,
            backoff_factor=0.4,
            status_forcelist=[502, 503, 504],
            allowed_methods=["GET"],
        )
        adapter = HTTPAdapter(pool_connections=12, pool_maxsize=24, max_retries=retry_policy)
        self.session.mount("https://", adapter)
        self.session.mount("http://", adapter)

        self._lock = threading.RLock()
        self._fleet_lock = threading.RLock()
        self._rd_lock = threading.RLock()
        self._gps_lock = threading.RLock()
        self._camadas_lock = threading.RLock()

        self._auth_cache: Tuple[float, bool] = (0.0, False)
        self._fleet_ts: float = 0.0
        self._veic_by_id: Dict[int, Dict[str, Any]] = {}
        self._veic_by_placa: Dict[str, Dict[str, Any]] = {}
        self._ident_to_placa: Dict[str, str] = {}
        self._rotulos_info: Dict[int, str] = {}

        self._motoristas_ts: float = 0.0
        self._motoristas_map: Dict[str, str] = {}

        self._camadas_ts: float = 0.0
        self._mapa_teclado_setor: Dict[str, str] = {}
        self._setores_cadastrados: List[Dict[str, Any]] = []
        self._garagens_cache: List[Dict[str, Any]] = []
        self._aterros_cache: List[Dict[str, Any]] = []

        self._uc_mem: Tuple[float, List[Dict[str, Any]]] = (0.0, [])
        self._setores_rt_mem: Tuple[float, List[Dict[str, Any]]] = (0.0, [])
        self._rd_mem_cache: "OrderedDict[str, List[Dict[str, Any]]]" = OrderedDict()
        self._events_mem_cache: "OrderedDict[Tuple[str, str], List[Dict[str, Any]]]" = OrderedDict()
        self._gps_mem_cache: "OrderedDict[Tuple[str, str], Tuple[str, List[Dict[str, Any]]]]" = OrderedDict()
        self._recent_fetches: Dict[str, float] = {}

    def is_configured(self) -> bool:
        return bool(self.base_url and self.username and self.password and self.filial_id)

    def _recent_fetch_valid(self, key: str, ttl: float = 20.0) -> bool:
        with self._lock:
            ts = self._recent_fetches.get(key)
            return bool(ts and (time.time() - ts) < ttl)

    def _mark_recent_fetch(self, key: str) -> None:
        with self._lock:
            self._recent_fetches[key] = time.time()

    def _request_get(
        self,
        endpoint_path: str,
        params: Optional[Any] = None,
        timeout: int = 25,
    ) -> Tuple[bool, Any, int, str]:
        if not self.is_configured():
            return False, None, 0, "Credenciais Rascol não configuradas"

        url = f"{self.base_url}{endpoint_path}"
        params_str = json.dumps(params or {}, ensure_ascii=False)[:300]
        t0 = time.time()
        try:
            resp = self.session.get(url, params=params, timeout=timeout)
            dur_ms = int((time.time() - t0) * 1000)
            code = resp.status_code
            if code == 200:
                try:
                    data = resp.json()
                except ValueError:
                    db.registrar_sync_log(
                        f"RASCOL:{endpoint_path}", params_str, code, False, 0, dur_ms, "Resposta não-JSON"
                    )
                    return False, None, code, "Resposta inválida (não-JSON)"
                qtd = (
                    len(data.get("features") or [])
                    if isinstance(data, dict) and "features" in data
                    else (len(data) if isinstance(data, list) else 1)
                )
                db.registrar_sync_log(
                    f"RASCOL:{endpoint_path}", params_str, code, True, qtd, dur_ms, "OK"
                )
                return True, data, code, ""

            msg = resp.text[:250]
            db.registrar_sync_log(
                f"RASCOL:{endpoint_path}", params_str, code, False, 0, dur_ms, msg
            )
            return False, None, code, msg
        except Exception as e:
            dur_ms = int((time.time() - t0) * 1000)
            db.registrar_sync_log(
                f"RASCOL:{endpoint_path}", params_str, 0, False, 0, dur_ms, str(e)[:250]
            )
            return False, None, 0, str(e)

    def check_auth(self, force: bool = False) -> bool:
        if not self.is_configured():
            return False
        agora = time.time()
        with self._lock:
            if not force and self._auth_cache[0] > 0 and (agora - self._auth_cache[0]) < 300.0:
                return self._auth_cache[1]
        ok, dados, _, _ = self._request_get("/filiais", timeout=12)
        valido = bool(ok and isinstance(dados, list) and len(dados) > 0)
        with self._lock:
            self._auth_cache = (time.time(), valido)
        return valido

    def status_conexao(self) -> Dict[str, Any]:
        if not self.is_configured():
            return {"status": "SIMULAÇÃO", "mensagem": "Credenciais Rascol não configuradas"}
        ok, dados, code, msg = self._request_get("/filiais", timeout=12)
        if ok and isinstance(dados, list):
            filial_nome = next(
                (f.get("nome") for f in dados if int(f.get("idFilial") or 0) == self.filial_id),
                f"Filial {self.filial_id}",
            )
            return {
                "status": "ONLINE",
                "mensagem": f"Rascol ativa — {filial_nome} (id {self.filial_id})",
                "filial_id": self.filial_id,
            }
        return {"status": "ERRO_API", "mensagem": f"HTTP {code}: {msg}"}

    # --------------------------------------------------------------------------
    # CONTROLE DE JANELAS EM BANCO (SQLITE + POSTGRESQL PARA RDs DE JABOATÃO)
    # --------------------------------------------------------------------------
    def _obter_fetch_ate(self, chave: str, data_iso: str, permitir_pg: bool = False) -> Optional[str]:
        if db.IS_POSTGRES and not permitir_pg:
            return None
        conn = None
        try:
            conn = db.get_connection()
            row = conn.execute(
                "SELECT fetch_ate FROM inlog_gps_janelas WHERE placa = ? AND data_iso = ?",
                (chave, data_iso),
            ).fetchone()
            return str(row["fetch_ate"]) if row and row["fetch_ate"] else None
        except Exception:
            return None
        finally:
            if conn is not None:
                conn.close()

    def _atualizar_fetch_ate(
        self, chave: str, data_iso: str, fetch_ate: str, permitir_pg: bool = False
    ) -> None:
        if not fetch_ate or (db.IS_POSTGRES and not permitir_pg):
            return
        with db._write_lock:
            conn = None
            try:
                conn = db.get_connection()
                with conn:
                    atual = conn.execute(
                        "SELECT fetch_ate FROM inlog_gps_janelas WHERE placa = ? AND data_iso = ?",
                        (chave, data_iso),
                    ).fetchone()
                    novo = fetch_ate
                    if atual and atual["fetch_ate"] and str(atual["fetch_ate"]) > novo:
                        novo = str(atual["fetch_ate"])
                    conn.execute(
                        """
                        INSERT INTO inlog_gps_janelas (placa, data_iso, fetch_ate)
                        VALUES (?, ?, ?)
                        ON CONFLICT (placa, data_iso) DO UPDATE SET fetch_ate = excluded.fetch_ate
                        """,
                        (chave, data_iso, novo),
                    )
            except Exception as e:
                if db.eh_erro_disco_cheio(e):
                    db.liberar_espaco_emergencia_db(agressivo=True)
            finally:
                if conn is not None:
                    conn.close()

    # --------------------------------------------------------------------------
    # CATÁLOGO DE FROTA, RÓTULOS E MODELOS (FILIAL 1163)
    # --------------------------------------------------------------------------
    def _sincronizar_catalogo_frota(self, force: bool = False) -> None:
        with self._fleet_lock:
            agora = time.time()
            if not force and self._veic_by_id and (agora - self._fleet_ts) < 3600.0:
                return

            if not self.is_configured():
                return

            ok_rot, rotulos_raw, _, _ = self._request_get(
                f"/filiais/{self.filial_id}/rotulos", timeout=15
            )
            if not ok_rot or not isinstance(rotulos_raw, list):
                return

            rotulos_map: Dict[int, str] = {}
            rotulos_consultar: List[Tuple[int, str]] = []
            rotulo_todos_id = _ROTULO_TODOS_ID
            for rt in rotulos_raw:
                try:
                    rid = int(rt.get("id"))
                except (TypeError, ValueError):
                    continue
                rnome = str(rt.get("nome") or "").strip()
                rotulos_map[rid] = rnome
                if _norm_ascii(rnome) == "TODOS":
                    rotulo_todos_id = rid
                else:
                    rotulos_consultar.append((rid, rnome))

            # Consulta primeiro os rótulos operacionais e por último 'TODOS'
            rotulos_consultar.append((rotulo_todos_id, "TODOS"))

            veics_tmp: Dict[int, Dict[str, Any]] = {}
            with ThreadPoolExecutor(max_workers=5) as pool:
                futs = {
                    pool.submit(
                        self._request_get, f"/rotulos/{rid}/veiculos", None, 15
                    ): (rid, rnome)
                    for rid, rnome in rotulos_consultar
                }
                for fut in as_completed(futs):
                    rid, rnome = futs[fut]
                    try:
                        ok_v, v_list, _, _ = fut.result()
                    except Exception:
                        ok_v, v_list = False, None
                    if not ok_v or not isinstance(v_list, list):
                        continue
                    for v in v_list:
                        try:
                            vid = int(v.get("id"))
                        except (TypeError, ValueError):
                            continue
                        ent = veics_tmp.setdefault(
                            vid,
                            {
                                "id": vid,
                                "descricao": str(v.get("descricao") or "").strip(),
                                "placa_raw": str(v.get("placa") or "").strip(),
                                "rotulo_ids": set(),
                                "rotulo_nomes": set(),
                            },
                        )
                        ent["rotulo_ids"].add(rid)
                        if rnome and _norm_ascii(rnome) != "TODOS":
                            ent["rotulo_nomes"].add(rnome)

            if not veics_tmp:
                return

            by_placa: Dict[str, Dict[str, Any]] = {}
            ident_exato_placa: Dict[str, str] = {}
            ident_desc: Dict[str, str] = {}
            registros_db: List[Tuple[str, str, str, str, str, str, str, str]] = []

            for vid, ent in veics_tmp.items():
                placa_norm = normalizar_placa_rascol(ent["placa_raw"], ent["descricao"])
                if not placa_norm:
                    continue

                grupos_lc: List[Tuple[int, str, str]] = []
                for rn in ent["rotulo_nomes"]:
                    rn_up = _norm_ascii(rn)
                    for key_r, (grp_txt, tipo_v, prio) in _ROTULO_PARA_GRUPO_LC.items():
                        if key_r in rn_up:
                            grupos_lc.append((prio, grp_txt, tipo_v))
                            break
                if not grupos_lc:
                    grupos_lc.append((99, "JABOATAO - APOIO", "VEICULO"))
                grupos_lc.sort(key=lambda x: x[0])

                grupos_controle = []
                seen_g = set()
                for _, g_txt, _ in grupos_lc:
                    if g_txt not in seen_g:
                        seen_g.add(g_txt)
                        grupos_controle.append({"descricao": g_txt})
                tipo_principal = grupos_lc[0][2]

                ent["placa_norm"] = placa_norm
                ent["gruposControle"] = grupos_controle
                ent["tipoVeiculo"] = tipo_principal

                # Evita sobrescrever placa já mapeada por outra entrada se colidir
                if placa_norm not in by_placa:
                    by_placa[placa_norm] = ent

                # Indexa chaves exatas da placa (prioridade máxima contra colisões como LVE-4A69 / PCL-4636)
                for k_raw in (placa_norm, _norm_ascii(ent["placa_raw"]).rstrip(".")):
                    if k_raw:
                        ident_exato_placa[k_raw] = placa_norm
                        k_sem_hifen = re.sub(r"[^A-Z0-9]", "", k_raw)
                        if len(k_sem_hifen) == 7:
                            ident_exato_placa[k_sem_hifen] = placa_norm

                d_up = _norm_ascii(ent["descricao"]).rstrip(".")
                if d_up:
                    ident_desc.setdefault(d_up, placa_norm)
                    d_compact = re.sub(r"[^A-Z0-9]", "", d_up)
                    if d_compact:
                        ident_desc.setdefault(d_compact, placa_norm)

                registros_db.append(
                    (
                        placa_norm,
                        ent["descricao"] or placa_norm,
                        tipo_principal,
                        str(vid),
                        tipo_principal,
                        "",
                        "",
                        "RASCOL",
                    )
                )

            ident_merged = dict(ident_desc)
            ident_merged.update(ident_exato_placa)

            self._veic_by_id = veics_tmp
            self._veic_by_placa = by_placa
            self._ident_to_placa = ident_merged
            self._rotulos_info = rotulos_map
            self._fleet_ts = time.time()

            if registros_db:
                with db._write_lock:
                    conn = None
                    try:
                        conn = db.get_connection()
                        with conn:
                            conn.executemany(
                                """
                                INSERT INTO inlog_veiculos (
                                    placa, identificador, tipo, numero_serie_rastreador,
                                    modelo, chassi, ano, fabricante, atualizado_em
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                                ON CONFLICT (placa) DO UPDATE SET
                                    identificador = excluded.identificador,
                                    tipo = excluded.tipo,
                                    numero_serie_rastreador = excluded.numero_serie_rastreador,
                                    modelo = excluded.modelo,
                                    fabricante = excluded.fabricante,
                                    atualizado_em = CURRENT_TIMESTAMP
                                """,
                                registros_db,
                            )
                    except Exception:
                        pass
                    finally:
                        if conn is not None:
                            conn.close()

    def resolver_veiculo(self, placa_ou_ident: Any) -> Optional[Dict[str, Any]]:
        self._sincronizar_catalogo_frota()
        raw = _norm_ascii(placa_ou_ident).rstrip(".")
        if not raw:
            return None
        pl = normalizar_placa_rascol(raw, raw)
        if pl in self._veic_by_placa:
            return self._veic_by_placa[pl]
        if raw in self._ident_to_placa:
            return self._veic_by_placa.get(self._ident_to_placa[raw])
        compact = re.sub(r"[^A-Z0-9]", "", raw)
        if compact in self._ident_to_placa:
            return self._veic_by_placa.get(self._ident_to_placa[compact])
        return None

    def eh_placa_rascol(self, placa: Any) -> bool:
        raw = _norm_ascii(placa).rstrip(".")
        if not raw:
            return False
        if self._veic_by_placa:
            pl_norm = normalizar_placa_rascol(raw, raw)
            if pl_norm in self._veic_by_placa or raw in self._ident_to_placa:
                return True
            compact = re.sub(r"[^A-Z0-9]", "", raw)
            if compact in self._ident_to_placa:
                return True

        # Verifica no banco local (inlog_veiculos_tempo_real) caso o catálogo ainda não tenha sido carregado
        conn = None
        try:
            pl_cand = normalizar_placa_rascol(raw, raw)
            conn = db.get_connection()
            row = conn.execute(
                "SELECT contrato_id FROM inlog_veiculos_tempo_real WHERE placa = ?",
                (pl_cand,),
            ).fetchone()
            if row and str(row["contrato_id"] or "").lower() == self.CONTRATO_ID:
                return True
        except Exception:
            pass
        finally:
            if conn is not None:
                conn.close()

        return self.resolver_veiculo(raw) is not None

    # --------------------------------------------------------------------------
    # FUNCIONÁRIOS / MOTORISTAS
    # --------------------------------------------------------------------------
    def get_cadastro_motoristas(self, force_refresh: bool = False) -> List[Dict[str, str]]:
        with self._lock:
            agora = time.time()
            if not force_refresh and self._motoristas_map and (agora - self._motoristas_ts) < 3600.0:
                return [
                    {"matricula": mat, "nome": nom}
                    for mat, nom in sorted(self._motoristas_map.items(), key=lambda x: x[1])
                ]

        if self.is_configured():
            ok, dados, _, _ = self._request_get(
                f"/filiais/{self.filial_id}/funcionarios", timeout=20
            )
            if ok and isinstance(dados, list):
                novos: Dict[str, str] = {}
                regs: List[Tuple[str, str]] = []
                for f in dados:
                    nome = str(f.get("nome") or "").strip()
                    if not nome:
                        continue
                    cod_ras = str(f.get("codRassystem") or "").strip()
                    cod_emp = str(f.get("codEmpresa") or "").strip()
                    for cod in (cod_ras, cod_emp):
                        if cod:
                            novos[cod] = nome
                            regs.append((cod, nome))
                if novos:
                    with self._lock:
                        self._motoristas_map.update(novos)
                        self._motoristas_ts = time.time()
                    if regs:
                        with db._write_lock:
                            conn = None
                            try:
                                conn = db.get_connection()
                                with conn:
                                    conn.executemany(
                                        """
                                        INSERT INTO inlog_motoristas (matricula, nome, atualizado_em)
                                        VALUES (?, ?, CURRENT_TIMESTAMP)
                                        ON CONFLICT (matricula) DO UPDATE SET
                                            nome = excluded.nome,
                                            atualizado_em = CURRENT_TIMESTAMP
                                        """,
                                        regs,
                                    )
                            except Exception:
                                pass
                            finally:
                                if conn is not None:
                                    conn.close()

        with self._lock:
            if self._motoristas_map:
                return [
                    {"matricula": mat, "nome": nom}
                    for mat, nom in sorted(self._motoristas_map.items(), key=lambda x: x[1])
                ]
        return []

    def _upsert_motoristas_dict(self, pares: Dict[str, str]) -> None:
        if not pares:
            return
        with self._lock:
            self._motoristas_map.update(pares)
        regs = [(k, v) for k, v in pares.items() if k and v]
        if not regs:
            return
        with db._write_lock:
            conn = None
            try:
                conn = db.get_connection()
                with conn:
                    conn.executemany(
                        """
                        INSERT INTO inlog_motoristas (matricula, nome, atualizado_em)
                        VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT (matricula) DO UPDATE SET
                            nome = excluded.nome,
                            atualizado_em = CURRENT_TIMESTAMP
                        """,
                        regs,
                    )
            except Exception:
                pass
            finally:
                if conn is not None:
                    conn.close()

    # --------------------------------------------------------------------------
    # CAMADAS DE SETORES E GEOFENCES OFICIAIS (GARAGEM / ATERRO)
    # --------------------------------------------------------------------------
    def _sincronizar_camadas(self, force: bool = False) -> None:
        with self._camadas_lock:
            agora = time.time()
            if not force and self._setores_cadastrados and (agora - self._camadas_ts) < 21600.0:
                return

            if not self.is_configured():
                return

            mapa_teclado: Dict[str, str] = {}
            setores_out: List[Dict[str, Any]] = []
            regs_db: List[Tuple[str, str, str, str, str, str, str, str]] = []

            for cid_cam, op_label, macro_lbl in (
                (_CAMADA_DOMICILIAR_ID, "DOMICILIAR", "JABOATAO - DOMICILIAR"),
                (_CAMADA_MANUAL_ID, "MANUAL", "JABOATAO - MANUAL"),
            ):
                ok, gj, _, _ = self._request_get(
                    f"/filiais/{self.filial_id}/camadas/{cid_cam}/geojson",
                    params=[("op", "ATIVA"), ("op", "POSICIONADA")],
                    timeout=20,
                )
                if not ok or not isinstance(gj, dict):
                    continue
                for feat in gj.get("features") or []:
                    fid_raw = str(feat.get("id") or "").strip()
                    props = feat.get("properties") or {}
                    cod_tec = str(props.get("codigo_teclado") or "").strip()
                    turno_p = _norm_ascii(props.get("Turno") or props.get("turno"))
                    freq_p = _norm_ascii(props.get("Frequência") or props.get("frequencia"))
                    desc_canon = normalizar_setor_rascol(fid_raw)
                    if not desc_canon:
                        continue
                    apelido = desc_canon.replace("JABOATAO - ", "").strip()
                    if cod_tec:
                        mapa_teclado[cod_tec] = desc_canon
                    ident_db = f"RASCOL-{cid_cam}-{apelido.replace(' ', '_')}"
                    item_s = {
                        "identificador": ident_db,
                        "descricao": desc_canon,
                        "apelido": apelido,
                        "tipo": turno_p or op_label,
                        "grupoSetor": freq_p or macro_lbl,
                        "operacao": op_label,
                        "macroSetor": macro_lbl,
                        "contrato_id": self.CONTRATO_ID,
                    }
                    setores_out.append(item_s)
                    regs_db.append(
                        (
                            ident_db,
                            desc_canon,
                            apelido,
                            item_s["tipo"],
                            item_s["grupoSetor"],
                            op_label,
                            macro_lbl,
                            self.CONTRATO_ID,
                        )
                    )

            garagens: List[Dict[str, Any]] = []
            aterros: List[Dict[str, Any]] = []

            ok_g, gj_g, _, _ = self._request_get(
                f"/filiais/{self.filial_id}/camadas/{_CAMADA_GARAGEM_ID}/geojson",
                params=[("op", "ATIVA"), ("op", "POSICIONADA")],
                timeout=15,
            )
            if ok_g and isinstance(gj_g, dict):
                for feat in gj_g.get("features") or []:
                    coords = (feat.get("geometry") or {}).get("coordinates") or []
                    if isinstance(coords, list) and len(coords) >= 2 and isinstance(coords[0], (int, float)):
                        garagens.append(
                            {
                                "lat": round(float(coords[1]), 6),
                                "lon": round(float(coords[0]), 6),
                                "ocorrencias": 50,
                                "placas": 20,
                            }
                        )

            ok_a, gj_a, _, _ = self._request_get(
                f"/filiais/{self.filial_id}/camadas/{_CAMADA_ATERRO_ID}/geojson",
                params=[("op", "ATIVA"), ("op", "POSICIONADA")],
                timeout=15,
            )
            if ok_a and isinstance(gj_a, dict):
                for feat in gj_a.get("features") or []:
                    coords = (feat.get("geometry") or {}).get("coordinates") or []
                    if isinstance(coords, list) and len(coords) >= 2 and isinstance(coords[0], (int, float)):
                        aterros.append(
                            {
                                "lat": round(float(coords[1]), 6),
                                "lon": round(float(coords[0]), 6),
                                "ocorrencias": 50,
                                "placas": 20,
                            }
                        )
            # Garante ponto da balança do aterro usado em Campo (observado nos eventos CARGA_BALANCA)
            if aterros:
                aterros.append(
                    {"lat": -8.165645, "lon": -34.978950, "ocorrencias": 50, "placas": 20}
                )

            if not garagens:
                garagens = list(_GEOFENCES_PADRAO_JABOATAO[0])
            if not aterros:
                aterros = list(_GEOFENCES_PADRAO_JABOATAO[1])

            if setores_out:
                self._mapa_teclado_setor = mapa_teclado
                self._setores_cadastrados = setores_out
            self._garagens_cache = garagens
            self._aterros_cache = aterros
            self._camadas_ts = time.time()

            if regs_db:
                with db._write_lock:
                    conn = None
                    try:
                        conn = db.get_connection()
                        with conn:
                            conn.executemany(
                                """
                                INSERT INTO inlog_setores (
                                    identificador, descricao, apelido, tipo, grupo_setor,
                                    operacao, macro_setor, contrato_id, atualizado_em
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                                ON CONFLICT (identificador) DO UPDATE SET
                                    descricao = excluded.descricao,
                                    apelido = excluded.apelido,
                                    tipo = excluded.tipo,
                                    grupo_setor = excluded.grupo_setor,
                                    operacao = excluded.operacao,
                                    macro_setor = excluded.macro_setor,
                                    contrato_id = excluded.contrato_id,
                                    atualizado_em = CURRENT_TIMESTAMP
                                """,
                                regs_db,
                            )
                    except Exception:
                        pass
                    finally:
                        if conn is not None:
                            conn.close()

    def obter_geofences_jaboatao(self) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        self._sincronizar_camadas()
        with self._camadas_lock:
            gars = list(self._garagens_cache) if self._garagens_cache else list(_GEOFENCES_PADRAO_JABOATAO[0])
            ates = list(self._aterros_cache) if self._aterros_cache else list(_GEOFENCES_PADRAO_JABOATAO[1])
        return gars, ates

    def get_cadastro_setores(self, force_refresh: bool = False) -> List[Dict[str, Any]]:
        self._sincronizar_camadas(force=force_refresh)
        if self._setores_cadastrados:
            return list(self._setores_cadastrados)
        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                "SELECT * FROM inlog_setores WHERE contrato_id = ? ORDER BY apelido, descricao",
                (self.CONTRATO_ID,),
            ).fetchall()
            return [
                {
                    "identificador": r["identificador"],
                    "descricao": r["descricao"],
                    "apelido": r["apelido"],
                    "tipo": r["tipo"],
                    "grupoSetor": r["grupo_setor"],
                    "operacao": r["operacao"],
                    "macroSetor": r["macro_setor"],
                    "contrato_id": r["contrato_id"],
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    # --------------------------------------------------------------------------
    # TEMPO REAL: VEÍCULOS & SETORES
    # --------------------------------------------------------------------------
    def _filtrar_operacao_veic(self, v: Dict[str, Any], operacao: Optional[str]) -> bool:
        if not operacao or operacao.upper() in ("ALL", "TODAS"):
            return True
        op_up = _norm_ascii(operacao)
        grupos = [_norm_ascii(g.get("descricao")) for g in (v.get("gruposControle") or [])]
        if op_up == "COLETA":
            return any("DOMICILIAR" in g or "SELETIVA" in g or "30 DIAS" in g for g in grupos)
        return any(op_up in g for g in grupos)

    def get_veiculos_tempo_real(
        self, operacao: Optional[str] = None, force_refresh: bool = False
    ) -> List[Dict[str, Any]]:
        self._sincronizar_catalogo_frota(force=force_refresh)
        agora = time.time()
        with self._lock:
            todos_cache = list(self._uc_mem[1]) if (not force_refresh and self._uc_mem[1] and (agora - self._uc_mem[0]) < 15.0) else None

        if todos_cache is None and self.is_configured():
            ok, gj, _, _ = self._request_get(
                f"/veiculos/{self.filial_id}/rotulo/{_ROTULO_TODOS_ID}/ultimasCoordenadas",
                params={"completo": "true"},
                timeout=20,
            )
            rt_por_id: Dict[int, Dict[str, Any]] = {}
            if ok and isinstance(gj, dict):
                for feat in gj.get("features") or []:
                    props = feat.get("properties") or {}
                    try:
                        vid = int(props.get("idVeiculo"))
                    except (TypeError, ValueError):
                        continue
                    coords = (feat.get("geometry") or {}).get("coordinates") or []
                    lon = float(coords[0]) if len(coords) >= 2 else 0.0
                    lat = float(coords[1]) if len(coords) >= 2 else 0.0
                    rt_por_id[vid] = {
                        "props": props,
                        "lat": lat,
                        "lon": lon,
                    }

            agora_dt = datetime.now()
            montados: List[Dict[str, Any]] = []
            vistos_placa: Set[str] = set()

            # Combina todo o catálogo cadastrado + eventuais veículos extras presentes no feed RT
            all_ids = list(self._veic_by_id.keys())
            for vid_rt in rt_por_id.keys():
                if vid_rt not in self._veic_by_id:
                    all_ids.append(vid_rt)

            regs_db = []
            for vid in all_ids:
                cad = self._veic_by_id.get(vid) or {}
                rt = rt_por_id.get(vid)
                props = (rt or {}).get("props") or {}

                if cad:
                    placa = cad["placa_norm"]
                    ident = cad.get("descricao") or placa
                    grupos = cad.get("gruposControle") or [{"descricao": "JABOATAO - APOIO"}]
                    tipo_v = cad.get("tipoVeiculo") or "VEICULO"
                else:
                    veic_str = str(props.get("veiculo") or "")
                    placa = normalizar_placa_rascol(veic_str, veic_str)
                    ident = veic_str or placa
                    grupos = [{"descricao": "JABOATAO - DOMICILIAR" if int(props.get("tipoServico") or 0) == 1 else "JABOATAO - APOIO"}]
                    tipo_v = "COMPACTADOR" if int(props.get("tipoServico") or 0) == 1 else "VEICULO"

                if not placa or placa in vistos_placa:
                    continue
                vistos_placa.add(placa)

                dt_at_str = parse_rascol_dt(props.get("data")) or ""
                conectado = "F"
                ignicao = "D"
                situacao = _norm_ascii(props.get("situacao"))
                if dt_at_str:
                    try:
                        dt_at = datetime.strptime(dt_at_str, "%Y-%m-%dT%H:%M:%S")
                        idade_s = (agora_dt - dt_at).total_seconds()
                        if idade_s <= 86400:
                            conectado = "T"
                        if idade_s <= 2700 and situacao in (
                            "COLETANDO",
                            "DESLOCANDO",
                            "DESCARREGANDO",
                            "INTERVALO",
                            "SOS",
                        ):
                            ignicao = "L"
                    except ValueError:
                        pass

                lat = float((rt or {}).get("lat") or 0.0)
                lon = float((rt or {}).get("lon") or 0.0)
                setor_rt_raw = str(props.get("setor") or "").strip()

                item_v = {
                    "placaVeiculo": placa,
                    "identificadorVeiculo": ident,
                    "tipoVeiculo": tipo_v,
                    "descricaoVeiculo": ident,
                    "matriculaMotorista": None,
                    "numeroSerieRastreador": str(vid),
                    "statusConexaoAVL": conectado,
                    "statusIgnicaoVeiculo": ignicao,
                    "dataHoraAtualizacao": dt_at_str,
                    "velocidade": _parse_float(props.get("velocidade"), 0.0),
                    "sensor1": situacao,
                    "sensor2": normalizar_setor_rascol(setor_rt_raw, self._mapa_teclado_setor) if setor_rt_raw else "",
                    "sensor3": str(props.get("rd") or ""),
                    "latitude": lat,
                    "longitude": lon,
                    "operacoes": [],
                    "gruposControle": grupos,
                    "contrato_id": self.CONTRATO_ID,
                }
                montados.append(item_v)
                regs_db.append(
                    (
                        placa,
                        ident,
                        tipo_v,
                        ident,
                        None,
                        str(vid),
                        conectado,
                        ignicao,
                        dt_at_str,
                        item_v["velocidade"],
                        item_v["sensor1"],
                        item_v["sensor2"],
                        item_v["sensor3"],
                        lat,
                        lon,
                        "[]",
                        json.dumps(grupos, ensure_ascii=False),
                        self.CONTRATO_ID,
                    )
                )

            if montados:
                todos_cache = montados
                with self._lock:
                    self._uc_mem = (time.time(), montados)
                with db._write_lock:
                    conn = None
                    try:
                        conn = db.get_connection()
                        # Não sobrescreve veículos ativos de outras cidades (Inlog) com cadastro antigo/inativo da Rascol
                        outras_ativas = {}
                        try:
                            for ro in conn.execute(
                                "SELECT placa, data_hora_atualizacao FROM inlog_veiculos_tempo_real WHERE contrato_id != 'jaboatao'"
                            ).fetchall():
                                outras_ativas[str(ro["placa"] or "").upper()] = str(ro["data_hora_atualizacao"] or "")
                        except Exception:
                            outras_ativas = {}
                        regs_filtrados = []
                        for reg in regs_db:
                            pl_k = str(reg[0] or "").upper()
                            dt_rasc = str(reg[8] or "")
                            if pl_k in outras_ativas:
                                dt_inlog = outras_ativas[pl_k]
                                if not dt_rasc or (dt_inlog and dt_rasc < dt_inlog):
                                    continue
                            regs_filtrados.append(reg)
                        with conn:
                            if regs_filtrados:
                                conn.executemany(
                                    """
                                    INSERT INTO inlog_veiculos_tempo_real (
                                        placa, identificador, tipo_veiculo, descricao_veiculo, matricula_motorista,
                                        numero_serie_rastreador, status_conexao_avl, status_ignicao, data_hora_atualizacao,
                                        velocidade, sensor1, sensor2, sensor3, latitude, longitude,
                                        operacoes_json, grupos_controle_json, contrato_id, atualizado_em
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                                    ON CONFLICT (placa) DO UPDATE SET
                                        identificador = excluded.identificador,
                                        tipo_veiculo = excluded.tipo_veiculo,
                                        descricao_veiculo = excluded.descricao_veiculo,
                                        numero_serie_rastreador = excluded.numero_serie_rastreador,
                                        status_conexao_avl = excluded.status_conexao_avl,
                                        status_ignicao = excluded.status_ignicao,
                                        data_hora_atualizacao = excluded.data_hora_atualizacao,
                                        velocidade = excluded.velocidade,
                                        sensor1 = excluded.sensor1,
                                        sensor2 = excluded.sensor2,
                                        sensor3 = excluded.sensor3,
                                        latitude = excluded.latitude,
                                        longitude = excluded.longitude,
                                        operacoes_json = excluded.operacoes_json,
                                        grupos_controle_json = excluded.grupos_controle_json,
                                        contrato_id = excluded.contrato_id,
                                        atualizado_em = CURRENT_TIMESTAMP
                                    """,
                                    regs_filtrados,
                                )
                    except Exception:
                        pass
                    finally:
                        if conn is not None:
                            conn.close()

        if todos_cache is None:
            todos_cache = self._ler_veiculos_tempo_real_db()

        return [v for v in todos_cache if self._filtrar_operacao_veic(v, operacao)]

    def _ler_veiculos_tempo_real_db(self) -> List[Dict[str, Any]]:
        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                "SELECT * FROM inlog_veiculos_tempo_real WHERE contrato_id = ? ORDER BY placa",
                (self.CONTRATO_ID,),
            ).fetchall()
            return [
                {
                    "placaVeiculo": r["placa"],
                    "identificadorVeiculo": r["identificador"],
                    "tipoVeiculo": r["tipo_veiculo"],
                    "descricaoVeiculo": r["descricao_veiculo"],
                    "matriculaMotorista": r["matricula_motorista"],
                    "numeroSerieRastreador": r["numero_serie_rastreador"],
                    "statusConexaoAVL": r["status_conexao_avl"],
                    "statusIgnicaoVeiculo": r["status_ignicao"],
                    "dataHoraAtualizacao": r["data_hora_atualizacao"],
                    "velocidade": r["velocidade"],
                    "sensor1": r["sensor1"],
                    "sensor2": r["sensor2"],
                    "sensor3": r["sensor3"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                    "operacoes": json.loads(r["operacoes_json"] or "[]"),
                    "gruposControle": json.loads(r["grupos_controle_json"] or "[]"),
                    "contrato_id": r["contrato_id"],
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def get_setores_tempo_real(self, force_refresh: bool = False) -> List[Dict[str, Any]]:
        agora = time.time()
        with self._lock:
            if not force_refresh and self._setores_rt_mem[1] and (agora - self._setores_rt_mem[0]) < 120.0:
                return list(self._setores_rt_mem[1])

        setores_cad = self.get_cadastro_setores(force_refresh=force_refresh)
        veics_rt = self.get_veiculos_tempo_real(operacao="TODAS", force_refresh=force_refresh)
        hoje_iso = datetime.now().strftime("%Y-%m-%d")

        # Cruza com RDs de hoje (sem forçar se acabou de consultar)
        try:
            rd_hoje = self.get_relatorio_diario(hoje_iso, force_refresh=False)
        except Exception:
            rd_hoje = []

        vinculo_setor: Dict[str, Dict[str, Any]] = {}
        for r in rd_hoje:
            sn = str(r.get("setor") or "").strip()
            if not sn or "SEM SETOR" in sn.upper():
                continue
            vinculo_setor[sn] = {
                "placa": r.get("placa"),
                "ident": r.get("veiculo"),
                "controle": r.get("controle"),
                "motorista": r.get("motorista") or "",
                "inicio": next((m.get("dataHora") for m in (r.get("macros") or []) if m.get("dataHora")), ""),
                "situacao": "EM EXECUCAO",
                "ignicao": "L",
            }

        for v in veics_rt:
            sn = str(v.get("sensor2") or "").strip()
            if not sn:
                continue
            cur = vinculo_setor.setdefault(sn, {})
            cur["placa"] = v.get("placaVeiculo")
            cur["ident"] = v.get("identificadorVeiculo")
            cur["controle"] = v.get("sensor3") or cur.get("controle") or ""
            cur["situacao"] = v.get("sensor1") or cur.get("situacao") or "ATIVO"
            cur["ignicao"] = v.get("statusIgnicaoVeiculo") or "D"
            cur["inicio"] = cur.get("inicio") or v.get("dataHoraAtualizacao") or ""

        out: List[Dict[str, Any]] = []
        regs_db = []
        for s in setores_cad:
            if s.get("operacao") != "DOMICILIAR":
                continue
            desc = s["descricao"]
            vinc = vinculo_setor.get(desc, {})
            turno_lbl = "NOTURNO" if "NOTURNO" in _norm_ascii(s.get("tipo")) or "SCDN" in desc else "DIURNO"
            item_rt = {
                "macroSetor": s.get("macroSetor") or "JABOATAO - DOMICILIAR",
                "setor": desc,
                "identificadorVeiculo": vinc.get("ident"),
                "placaVeiculo": vinc.get("placa"),
                "percentualConclusao": 0.0,
                "percentualOcupacao": 0.0,
                "dataHoraInicioAtividade": vinc.get("inicio"),
                "controle": vinc.get("controle"),
                "turno": turno_lbl,
                "statusAtividade": vinc.get("situacao") or "PROGRAMADO",
                "situacao": vinc.get("situacao") or "PROGRAMADO",
                "logradouro": "",
                "motorista": vinc.get("motorista") or "",
                "velocidade": 0.0,
                "statusIgnicaoVeiculo": vinc.get("ignicao") or "D",
                "contrato_id": self.CONTRATO_ID,
            }
            out.append(item_rt)
            regs_db.append(
                (
                    item_rt["macroSetor"],
                    desc,
                    item_rt["identificadorVeiculo"],
                    item_rt["placaVeiculo"],
                    0.0,
                    0.0,
                    item_rt["dataHoraInicioAtividade"],
                    item_rt["controle"],
                    turno_lbl,
                    item_rt["statusAtividade"],
                    item_rt["situacao"],
                    "",
                    item_rt["motorista"],
                    0.0,
                    item_rt["statusIgnicaoVeiculo"],
                    self.CONTRATO_ID,
                )
            )

        if regs_db:
            with db._write_lock:
                conn = None
                try:
                    conn = db.get_connection()
                    with conn:
                        conn.executemany(
                            """
                            INSERT INTO inlog_setores_tempo_real (
                                macro_setor, setor, identificador_veiculo, placa_veiculo,
                                percentual_conclusao, percentual_ocupacao, data_hora_inicio,
                                controle, turno, status_atividade, situacao, logradouro,
                                motorista, velocidade, status_ignicao, contrato_id, atualizado_em
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                            ON CONFLICT (macro_setor, setor, turno) DO UPDATE SET
                                identificador_veiculo = excluded.identificador_veiculo,
                                placa_veiculo = excluded.placa_veiculo,
                                data_hora_inicio = excluded.data_hora_inicio,
                                controle = excluded.controle,
                                status_atividade = excluded.status_atividade,
                                situacao = excluded.situacao,
                                motorista = excluded.motorista,
                                status_ignicao = excluded.status_ignicao,
                                contrato_id = excluded.contrato_id,
                                atualizado_em = CURRENT_TIMESTAMP
                            """,
                            regs_db,
                        )
                except Exception:
                    pass
                finally:
                    if conn is not None:
                        conn.close()

        with self._lock:
            self._setores_rt_mem = (time.time(), out)
        return out

    # --------------------------------------------------------------------------
    # EVENTOS + RELATÓRIOS DIÁRIOS + ALARMES + FALHAS
    # --------------------------------------------------------------------------
    def _obter_eventos_veiculo(
        self, vid: int, data_iso: str, dt_ini_q: str, dt_fim_q: str
    ) -> List[Dict[str, Any]]:
        chave = (str(vid), data_iso)
        with self._lock:
            cached = self._events_mem_cache.get(chave)
            if cached is not None and data_iso < datetime.now().strftime("%Y-%m-%d"):
                self._events_mem_cache.move_to_end(chave)
                return list(cached)

        ok, gj, _, _ = self._request_get(
            f"/veiculos/{vid}/eventos",
            params=[
                ("dataInicio", dt_ini_q),
                ("dataFim", dt_fim_q),
                ("op", "velocidade"),
                ("op", "odometro"),
                ("op", "rd"),
            ],
            timeout=25,
        )
        feats = (gj.get("features") or []) if (ok and isinstance(gj, dict)) else []
        if ok:
            with self._lock:
                self._events_mem_cache[chave] = list(feats)
                self._events_mem_cache.move_to_end(chave)
                while len(self._events_mem_cache) > 500:
                    self._events_mem_cache.popitem(last=False)
        return feats

    def _gravar_alarmes_e_falhas_eventos(
        self, data_iso: str, eventos_por_vid: Dict[int, List[Dict[str, Any]]], mapa_mot: Dict[str, str]
    ) -> None:
        alarmes_reg = []
        falhas_reg = []
        for vid, feats in eventos_por_vid.items():
            cad = self._veic_by_id.get(vid) or {}
            placa = cad.get("placa_norm") or normalizar_placa_rascol(str(vid))
            ident = cad.get("descricao") or placa
            for f in feats:
                p = f.get("properties") or {}
                tipo_ev = _norm_ascii(p.get("tipo"))
                dt_ev = parse_rascol_dt(p.get("data"))
                if not dt_ev:
                    continue
                coords = (f.get("geometry") or {}).get("coordinates") or []
                lon = float(coords[0]) if len(coords) >= 2 else 0.0
                lat = float(coords[1]) if len(coords) >= 2 else 0.0
                val = str(p.get("valor") or "").strip()

                if tipo_ev in ("BOTAO_SOS_PRESSIONADO", "GARGALO", "MANUTENCAO_URBANA"):
                    alarmes_reg.append(
                        (
                            data_iso,
                            placa,
                            ident,
                            tipo_ev,
                            val or tipo_ev.replace("_", " ").title(),
                            f"RASCOL_{tipo_ev}",
                            "",
                            "",
                            "Jaboatão dos Guararapes",
                            "DOMICILIAR",
                            dt_ev,
                            None,
                            "",
                            lat,
                            lon,
                            "REGISTRADO",
                            val,
                            self.CONTRATO_ID,
                        )
                    )
                elif tipo_ev == "JAMMER_DETECTADO":
                    falhas_reg.append(
                        (
                            data_iso,
                            placa,
                            ident,
                            tipo_ev,
                            "Jammer detectado pelo rastreador",
                            "RASCOL_JAMMER",
                            "",
                            "",
                            "Jaboatão dos Guararapes",
                            "DOMICILIAR",
                            dt_ev,
                            None,
                            "",
                            lat,
                            lon,
                            "JAMMER",
                            "Interferência / Jammer GPS",
                            _parse_float(p.get("odometro"), 0.0) * 10.0,
                            0.0,
                            self.CONTRATO_ID,
                        )
                    )

        if not alarmes_reg and not falhas_reg:
            return
        with db._write_lock:
            conn = None
            try:
                conn = db.get_connection()
                with conn:
                    if alarmes_reg:
                        conn.executemany(
                            """
                            INSERT INTO inlog_alarmes (
                                data_iso, placa, identificador, tipo, descricao, codigo_alarme,
                                motorista, matricula_motorista, unidade, operacao, data_hora_inicio,
                                data_hora_fim, duracao, latitude, longitude, status, informacao, contrato_id
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT (placa, codigo_alarme, data_hora_inicio) DO UPDATE SET
                                data_iso = excluded.data_iso,
                                contrato_id = excluded.contrato_id,
                                informacao = excluded.informacao
                            """,
                            alarmes_reg,
                        )
                    if falhas_reg:
                        conn.executemany(
                            """
                            INSERT INTO inlog_falhas (
                                data_iso, placa, identificador, tipo, descricao, codigo_falha,
                                motorista, matricula_motorista, unidade, operacao, data_hora_inicio,
                                data_hora_fim, duracao, latitude, longitude, codigo_falha_modulo,
                                descricao_falha_modulo, hodometro, horimetro, contrato_id
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT (placa, codigo_falha, data_hora_inicio) DO UPDATE SET
                                data_iso = excluded.data_iso,
                                contrato_id = excluded.contrato_id
                            """,
                            falhas_reg,
                        )
            except Exception:
                pass
            finally:
                if conn is not None:
                    conn.close()

    def _ler_relatorios_diarios_db(self, data_iso: str) -> List[Dict[str, Any]]:
        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                "SELECT * FROM inlog_relatorios_diarios WHERE data_iso = ? AND contrato_id = ? ORDER BY placa, controle",
                (data_iso, self.CONTRATO_ID),
            ).fetchall()
            out = []
            for r in rows:
                macros = json.loads(r["macros_json"] or "[]")
                mot = ""
                for m in macros:
                    if str(m.get("campo") or "").upper() == "MOTORISTA_NOME" and m.get("valor"):
                        mot = str(m["valor"]).strip()
                        break
                out.append(
                    {
                        "dataExecucao": r["data_execucao"],
                        "grupoControle": r["grupo_controle"],
                        "operacao": r["operacao"],
                        "macroSetor": r["macro_setor"],
                        "setor": r["setor"],
                        "veiculo": r["veiculo"],
                        "placa": r["placa"],
                        "controle": r["controle"],
                        "macros": macros,
                        "pesoTotalKg": r["peso_total_kg"],
                        "tickets": json.loads(r["tickets_json"] or "[]"),
                        "motorista": mot,
                        "contrato_id": r["contrato_id"],
                    }
                )
            return out
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def get_relatorio_diario(
        self, data_iso: str, force_refresh: bool = False
    ) -> List[Dict[str, Any]]:
        """
        Busca RDs e eventos de Jaboatão na API Rascol para `data_iso` (00:00 -> 23:59 local).
        Respeita quotas diárias com cache completo em memória e banco (SQLite + PostgreSQL).
        """
        hoje_str = datetime.now().strftime("%Y-%m-%d")
        if data_iso > hoje_str:
            return []

        with self._rd_lock:
            fetch_key = f"rascol_rd:{data_iso}"
            if not force_refresh and data_iso in self._rd_mem_cache:
                if data_iso < hoje_str or self._recent_fetch_valid(fetch_key, 25.0):
                    self._rd_mem_cache.move_to_end(data_iso)
                    return list(self._rd_mem_cache[data_iso])

            usar_cache = False
            if self._recent_fetch_valid(fetch_key, 25.0):
                usar_cache = True
            elif not force_refresh and data_iso < hoje_str:
                fetch_ate = self._obter_fetch_ate("__RD_RASCOL__", data_iso, permitir_pg=True)
                if fetch_ate and fetch_ate >= f"{data_iso}T23:59:59":
                    usar_cache = True

            if usar_cache:
                lidos = self._ler_relatorios_diarios_db(data_iso)
                if lidos or data_iso < hoje_str:
                    self._rd_mem_cache[data_iso] = list(lidos)
                    self._rd_mem_cache.move_to_end(data_iso)
                    return lidos

            if not self.is_configured():
                return self._ler_relatorios_diarios_db(data_iso)

            self._sincronizar_catalogo_frota()
            self._sincronizar_camadas()
            mapa_teclado = dict(self._mapa_teclado_setor)

            dt_ini_q = f"{data_iso}T00:00:00-03:00"
            dt_fim_q = f"{data_iso}T23:59:59-03:00"

            # Consulta RDs apenas dos rótulos de caminhões/coleta (evita 50+ RDs de carrinhos manuais)
            rd_ids_set: Set[int] = set()
            for rid_rot in (_ROTULO_DOMICILIAR_ID, _ROTULO_CACAMBA_ID, _ROTULO_POLI_ID):
                ok_l, ids_raw, _, _ = self._request_get(
                    f"/filiais/{self.filial_id}/rds",
                    params={
                        "dataInicial": dt_ini_q,
                        "dataFinal": dt_fim_q,
                        "idRotulo": rid_rot,
                    },
                    timeout=20,
                )
                if ok_l and isinstance(ids_raw, list):
                    for r_id in ids_raw:
                        try:
                            rd_ids_set.add(int(r_id))
                        except (TypeError, ValueError):
                            pass

            rd_ids = sorted(rd_ids_set)
            if not rd_ids:
                self._mark_recent_fetch(fetch_key)
                if data_iso < hoje_str:
                    self._atualizar_fetch_ate(
                        "__RD_RASCOL__", data_iso, f"{data_iso}T23:59:59", permitir_pg=True
                    )
                self._rd_mem_cache[data_iso] = []
                return []

            # 1. Busca /dadoscompleto em paralelo (quota 25.000/dia)
            detalhes_por_id: Dict[int, Dict[str, Any]] = {}
            with ThreadPoolExecutor(max_workers=6) as pool:
                futs_dc = {
                    pool.submit(
                        self._request_get,
                        f"/filiais/{self.filial_id}/rds/{r_id}/dadoscompleto",
                        None,
                        20,
                    ): r_id
                    for r_id in rd_ids
                }
                for fut in as_completed(futs_dc):
                    r_id = futs_dc[fut]
                    try:
                        ok_dc, dc_data, _, _ = fut.result()
                        if ok_dc and isinstance(dc_data, dict):
                            detalhes_por_id[r_id] = dc_data
                    except Exception:
                        pass

            # 2. Identifica os veículos envolvidos e busca /eventos (inclui madrugada D+1)
            dia_seg = (datetime.strptime(data_iso, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
            agora_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
            ev_fim_local = min(agora_str, f"{dia_seg}T08:00:00") if f"{dia_seg}T08:00:00" > agora_str else f"{dia_seg}T08:00:00"
            if data_iso == hoje_str:
                ev_fim_local = agora_str

            vid_set: Set[int] = set()
            for r_id, dc in detalhes_por_id.items():
                ident_v = str((dc.get("info") or {}).get("cdIdentificador") or "").strip()
                v_info = self.resolver_veiculo(ident_v)
                if v_info:
                    vid_set.add(int(v_info["id"]))

            eventos_por_vid: Dict[int, List[Dict[str, Any]]] = {}
            if vid_set:
                with ThreadPoolExecutor(max_workers=6) as pool:
                    futs_ev = {
                        pool.submit(
                            self._obter_eventos_veiculo,
                            vid,
                            data_iso,
                            dt_ini_q,
                            to_rascol_param_dt(ev_fim_local),
                        ): vid
                        for vid in sorted(vid_set)
                    }
                    for fut in as_completed(futs_ev):
                        vid = futs_ev[fut]
                        try:
                            eventos_por_vid[vid] = fut.result() or []
                        except Exception:
                            eventos_por_vid[vid] = []

            # Verifica quais veículos têm RD produtivo no dia para ignorar "Deslocamento sem Evento" vazios
            placas_com_rd_produtivo: Set[str] = set()
            for dc in detalhes_por_id.values():
                inf = dc.get("info") or {}
                if "DESLOCAMENTO" not in _norm_ascii(inf.get("tipoServico")):
                    v_info = self.resolver_veiculo(inf.get("cdIdentificador"))
                    pl_t = v_info["placa_norm"] if v_info else normalizar_placa_rascol(inf.get("cdIdentificador"))
                    if pl_t:
                        placas_com_rd_produtivo.add(pl_t)

            items_norm: List[Dict[str, Any]] = []
            registros_db: List[Tuple] = []
            novos_motoristas: Dict[str, str] = {}

            for r_id in rd_ids:
                dc = detalhes_por_id.get(r_id)
                if not dc:
                    continue
                inf = dc.get("info") or {}
                ev_blk = dc.get("evento") or {}
                desc_blk = dc.get("descarga") or {}
                eq_blk = dc.get("equipe") or {}

                ident_v = str(inf.get("cdIdentificador") or "").strip()
                v_info = self.resolver_veiculo(ident_v)
                placa = v_info["placa_norm"] if v_info else normalizar_placa_rascol(ident_v, ident_v)
                if not placa:
                    continue

                tipo_serv = str(inf.get("tipoServico") or "Coleta Domiciliar").strip()
                tipo_serv_up = _norm_ascii(tipo_serv)
                dt_ini_rd = parse_rascol_dt(inf.get("dtInicioTerminal"))
                dt_fim_rd = parse_rascol_dt(inf.get("dtFimTerminal"))
                if not dt_ini_rd:
                    continue

                coletas_dc = desc_blk.get("coletas") or []
                peso_total_dc = _parse_float(desc_blk.get("pesoTotal"), 0.0)
                if (
                    "DESLOCAMENTO" in tipo_serv_up
                    and peso_total_dc <= 0
                    and not coletas_dc
                    and placa in placas_com_rd_produtivo
                ):
                    # Ignora registro técnico vazio de deslocamento entre turnos
                    continue

                # Grupo / Operação compatível com filtros do System LC
                if v_info and v_info.get("gruposControle"):
                    grupo_controle = v_info["gruposControle"][0]["descricao"]
                elif "SELETIVA" in tipo_serv_up:
                    grupo_controle = "JABOATAO - SELETIVA"
                elif "DESLOCAMENTO" in tipo_serv_up:
                    grupo_controle = "JABOATAO - DESLOCAMENTO"
                else:
                    grupo_controle = "JABOATAO - DOMICILIAR"

                macro_setor = "JABOATAO - DOMICILIAR" if "DOMICILIAR" in grupo_controle else grupo_controle
                operacao_str = "DESLOCAMENTO" if "DESLOCAMENTO" in tipo_serv_up else "DOMICILIAR"

                motorista_nome = str(eq_blk.get("motorista") or "").strip()
                vid = int(v_info["id"]) if v_info else 0
                ev_lista_v = eventos_por_vid.get(vid, [])

                # Filtra eventos vinculados ao idRd (ou na janela do RD quando campo rd vier vazio)
                r_id_str = str(r_id)
                evs_rd: List[Tuple[str, str, str]] = []
                cod_mot = ""
                tickets_ev: List[str] = []
                setores_ev_pesos: List[Tuple[str, float]] = []

                for f in ev_lista_v:
                    p = f.get("properties") or {}
                    ev_rd_id = str(p.get("rd") or "").strip()
                    dt_ev = parse_rascol_dt(p.get("data"))
                    if not dt_ev:
                        continue
                    pertence = (ev_rd_id == r_id_str)
                    if not pertence and not ev_rd_id:
                        if dt_ev >= dt_ini_rd and (not dt_fim_rd or dt_ev <= dt_fim_rd):
                            pertence = True
                    if not pertence:
                        continue

                    t_ev = _norm_ascii(p.get("tipo"))
                    v_ev = str(p.get("valor") or "").strip()
                    if t_ev == "MOTORISTA" and v_ev and not cod_mot:
                        cod_mot = v_ev
                    elif t_ev == "TIQUETE_BALANCA" and v_ev and v_ev != "0" and v_ev not in tickets_ev:
                        tickets_ev.append(v_ev)
                    evs_rd.append((dt_ev, t_ev, v_ev))

                evs_rd.sort(key=lambda x: x[0])
                if cod_mot and motorista_nome:
                    novos_motoristas[cod_mot] = motorista_nome

                # Monta sequência de macros no padrão Inlog esperado por painel_tempos._parse_rd_dia
                macros: List[Dict[str, Any]] = [
                    {"dataHora": dt_ini_rd, "campo": "ATIVIDADE", "valor": "SAIDA GARAGEM"}
                ]
                if cod_mot:
                    macros.append({"dataHora": dt_ini_rd, "campo": "MTR_MOTORISTA", "valor": cod_mot})
                if motorista_nome:
                    macros.append({"dataHora": dt_ini_rd, "campo": "MOTORISTA_NOME", "valor": motorista_nome})

                coleta_aberta = False
                tem_peso_ev = False
                tem_desc_ev = False
                ultimo_setor_ev = ""

                for dt_ev, t_ev, v_ev in evs_rd:
                    if t_ev == "INICIO_COLETA":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "INI COLETA"})
                        coleta_aberta = True
                    elif t_ev == "FIM_COLETA":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "FIM COLETA"})
                        coleta_aberta = False
                    elif t_ev == "INICIO_INTERVALO":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "INI REFEICAO"})
                    elif t_ev == "FIM_INTERVALO":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "FIM REFEICAO"})
                    elif t_ev == "BOTAO_SOS_PRESSIONADO":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "INI SOS"})
                    elif t_ev == "INICIO_DESCARGA":
                        if coleta_aberta:
                            macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "FIM COLETA"})
                            coleta_aberta = False
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "INI DESCARGA"})
                        macros.append({"dataHora": dt_ev, "campo": "LOCAL DE DESCARGA", "valor": "ATERRO"})
                        tem_desc_ev = True
                    elif t_ev == "CARGA_BALANCA":
                        peso_ev = _parse_float(v_ev, 0.0)
                        if peso_ev > 0:
                            tem_peso_ev = True
                        macros.append({"dataHora": dt_ev, "campo": "PESO", "valor": str(v_ev)})
                    elif t_ev == "TIQUETE_BALANCA" and v_ev:
                        macros.append({"dataHora": dt_ev, "campo": "TICKET", "valor": str(v_ev)})
                    elif t_ev == "FIM_DESCARGA":
                        macros.append({"dataHora": dt_ev, "campo": "ATIVIDADE", "valor": "FIM DESCARGA"})
                        tem_desc_ev = True
                    elif t_ev == "SETOR_ROTA" and v_ev:
                        sc_ev = normalizar_setor_rascol(v_ev, mapa_teclado)
                        if sc_ev:
                            ultimo_setor_ev = sc_ev
                            setores_ev_pesos.append((sc_ev, 0.0))

                if coleta_aberta and dt_fim_rd:
                    macros.append({"dataHora": dt_fim_rd, "campo": "ATIVIDADE", "valor": "FIM COLETA"})

                # Garante que descarga/peso registrados no resumo /dadoscompleto apareçam mesmo se evento não veio
                if peso_total_dc > 0 and not tem_peso_ev:
                    dt_ref_p = dt_fim_rd or dt_ini_rd
                    if not tem_desc_ev:
                        macros.append({"dataHora": dt_ref_p, "campo": "LOCAL DE DESCARGA", "valor": "ATERRO"})
                        macros.append({"dataHora": dt_ref_p, "campo": "ATIVIDADE", "valor": "INI DESCARGA"})
                        macros.append({"dataHora": dt_ref_p, "campo": "ATIVIDADE", "valor": "FIM DESCARGA"})
                    macros.append({"dataHora": dt_ref_p, "campo": "PESO", "valor": str(round(peso_total_dc, 2))})

                if dt_fim_rd:
                    macros.append({"dataHora": dt_fim_rd, "campo": "ATIVIDADE", "valor": "CHEGADA GARAGEM"})

                # Agrega setores coletados e respectivos pesos deste RD
                peso_por_setor: Dict[str, float] = defaultdict(float)
                setores_ordem: List[str] = []
                peso_sem_setor = 0.0

                for col_item in coletas_dc:
                    s_raw_c = str(col_item.get("setoresColetados") or "").strip()
                    kg_c = _parse_float(col_item.get("kgProduzidos"), 0.0)
                    if s_raw_c:
                        s_norm_c = normalizar_setor_rascol(s_raw_c, mapa_teclado)
                        if s_norm_c not in setores_ordem:
                            setores_ordem.append(s_norm_c)
                        peso_por_setor[s_norm_c] += kg_c
                    else:
                        peso_sem_setor += kg_c

                for sc_ev, _ in setores_ev_pesos:
                    if sc_ev not in setores_ordem:
                        setores_ordem.append(sc_ev)
                        peso_por_setor.setdefault(sc_ev, 0.0)

                if not setores_ordem:
                    s_fallback = ultimo_setor_ev or ("JABOATAO - DESLOCAMENTO" if "DESLOCAMENTO" in tipo_serv_up else "JABOATAO - SEM SETOR")
                    setores_ordem = [s_fallback]
                    peso_por_setor[s_fallback] = max(peso_total_dc, peso_sem_setor)
                elif peso_sem_setor > 0:
                    peso_por_setor[setores_ordem[0]] += peso_sem_setor
                elif peso_total_dc > 0 and sum(peso_por_setor.values()) <= 0:
                    peso_por_setor[setores_ordem[0]] = peso_total_dc

                # Gera 1 entrada por setor atendido pelo RD
                macros_json = json.dumps(macros, ensure_ascii=False)
                tickets_json = json.dumps(tickets_ev, ensure_ascii=False)
                for idx_s, s_canon in enumerate(setores_ordem):
                    kg_s = round(peso_por_setor.get(s_canon, 0.0), 2)
                    tks_s = list(tickets_ev) if idx_s == 0 else []
                    tks_s_json = tickets_json if idx_s == 0 else "[]"
                    items_norm.append(
                        {
                            "dataExecucao": dt_ini_rd,
                            "grupoControle": grupo_controle,
                            "operacao": operacao_str,
                            "macroSetor": macro_setor,
                            "setor": s_canon,
                            "veiculo": ident_v or placa,
                            "placa": placa,
                            "controle": r_id_str,
                            "macros": macros,
                            "pesoTotalKg": kg_s,
                            "tickets": tks_s,
                            "motorista": motorista_nome,
                            "contrato_id": self.CONTRATO_ID,
                        }
                    )
                    registros_db.append(
                        (
                            data_iso,
                            dt_ini_rd,
                            grupo_controle,
                            operacao_str,
                            macro_setor,
                            s_canon,
                            ident_v or placa,
                            placa,
                            r_id_str,
                            macros_json,
                            kg_s,
                            tks_s_json,
                            self.CONTRATO_ID,
                        )
                    )

            if novos_motoristas:
                self._upsert_motoristas_dict(novos_motoristas)
            if eventos_por_vid:
                self._gravar_alarmes_e_falhas_eventos(data_iso, eventos_por_vid, self._motoristas_map)

            if registros_db:
                with db._write_lock:
                    conn = None
                    try:
                        conn = db.get_connection()
                        with conn:
                            conn.executemany(
                                """
                                INSERT INTO inlog_relatorios_diarios (
                                    data_iso, data_execucao, grupo_controle, operacao, macro_setor,
                                    setor, veiculo, placa, controle, macros_json, peso_total_kg,
                                    tickets_json, contrato_id
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                ON CONFLICT (data_iso, placa, controle, setor) DO UPDATE SET
                                    data_execucao = excluded.data_execucao,
                                    grupo_controle = excluded.grupo_controle,
                                    operacao = excluded.operacao,
                                    macro_setor = excluded.macro_setor,
                                    veiculo = excluded.veiculo,
                                    macros_json = excluded.macros_json,
                                    peso_total_kg = excluded.peso_total_kg,
                                    tickets_json = excluded.tickets_json,
                                    contrato_id = excluded.contrato_id
                                """,
                                registros_db,
                            )
                    except Exception as e:
                        if db.eh_erro_disco_cheio(e):
                            db.liberar_espaco_emergencia_db(agressivo=True)
                    finally:
                        if conn is not None:
                            conn.close()

            self._rd_mem_cache[data_iso] = list(items_norm)
            self._rd_mem_cache.move_to_end(data_iso)
            while len(self._rd_mem_cache) > 45:
                self._rd_mem_cache.popitem(last=False)
            self._mark_recent_fetch(fetch_key)
            if data_iso < hoje_str:
                self._atualizar_fetch_ate(
                    "__RD_RASCOL__", data_iso, f"{data_iso}T23:59:59", permitir_pg=True
                )

            return items_norm

    # --------------------------------------------------------------------------
    # HISTÓRICO GPS (RASTREIO)
    # --------------------------------------------------------------------------
    def _ler_historico_gps_db(self, placa_hifen: str, data_iso: str) -> List[Dict[str, Any]]:
        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                """
                SELECT * FROM inlog_historico_gps
                WHERE placa = ? AND data_iso = ?
                ORDER BY data_hora ASC
                """,
                (placa_hifen, data_iso),
            ).fetchall()
            return [
                {
                    "dataHora": r["data_hora"],
                    "operacao": r["operacao"],
                    "identificador": r["identificador"],
                    "placa": r["placa"],
                    "motorista": r["motorista"],
                    "matriculaMotorista": r["matricula_motorista"],
                    "unidade": r["unidade"],
                    "consumo": r["consumo"],
                    "hodometro": r["hodometro"],
                    "horimetro": r["horimetro"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                    "velocidade": r["velocidade"],
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def _ler_historico_gps_intervalo_db(
        self, placa_hifen: str, dt_ini_str: str, dt_fim_str: str
    ) -> List[Dict[str, Any]]:
        conn = None
        try:
            conn = db.get_connection()
            d_ini = dt_ini_str[:10]
            d_fim = dt_fim_str[:10]
            rows = conn.execute(
                """
                SELECT * FROM inlog_historico_gps
                WHERE placa = ? AND data_iso IN (?, ?)
                ORDER BY data_hora ASC
                """,
                (placa_hifen, d_ini, d_fim),
            ).fetchall()
            lim_fim = dt_fim_str[:19]
            return [
                {
                    "dataHora": r["data_hora"],
                    "operacao": r["operacao"],
                    "identificador": r["identificador"],
                    "placa": r["placa"],
                    "motorista": r["motorista"],
                    "matriculaMotorista": r["matricula_motorista"],
                    "unidade": r["unidade"],
                    "consumo": r["consumo"],
                    "hodometro": r["hodometro"],
                    "horimetro": r["horimetro"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                    "velocidade": r["velocidade"],
                }
                for r in rows
                if str(r["data_hora"] or "") >= dt_ini_str and str(r["data_hora"] or "")[:19] <= lim_fim
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def _salvar_gps_mem_cache(
        self, placa_norm: str, data_iso: str, fetch_ate: str, pts: List[Dict[str, Any]]
    ) -> None:
        chave = (placa_norm, data_iso)
        with self._gps_lock:
            ant = self._gps_mem_cache.get(chave)
            if ant and ant[1] and pts:
                por_dt = {p["dataHora"]: p for p in ant[1]}
                for p in pts:
                    por_dt[p["dataHora"]] = p
                pts_merged = [por_dt[k] for k in sorted(por_dt.keys())]
                fetch_merged = max(str(ant[0]), str(fetch_ate))
            else:
                pts_merged = list(pts)
                fetch_merged = str(fetch_ate)
            self._gps_mem_cache[chave] = (fetch_merged, pts_merged)
            self._gps_mem_cache.move_to_end(chave)
            while len(self._gps_mem_cache) > 400:
                self._gps_mem_cache.popitem(last=False)

    def _persistir_historico_gps(self, placa_norm: str, data_iso: str, pts: List[Dict[str, Any]]) -> None:
        if not pts or db.IS_POSTGRES:
            return
        regs = [
            (
                placa_norm,
                p["identificador"],
                p["dataHora"][:10],
                p["dataHora"],
                p["latitude"],
                p["longitude"],
                p["velocidade"],
                p["hodometro"],
                p["horimetro"],
                p["consumo"],
                p["operacao"],
                p["motorista"],
                p["matriculaMotorista"],
                p["unidade"],
            )
            for p in pts
        ]
        with db._write_lock:
            conn = None
            try:
                conn = db.get_connection()
                with conn:
                    conn.executemany(
                        """
                        INSERT INTO inlog_historico_gps (
                            placa, identificador, data_iso, data_hora, latitude, longitude,
                            velocidade, hodometro, horimetro, consumo, operacao,
                            motorista, matricula_motorista, unidade
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (placa, data_hora) DO NOTHING
                        """,
                        regs,
                    )
            except Exception as e:
                if db.eh_erro_disco_cheio(e):
                    db.liberar_espaco_emergencia_db(agressivo=True)
            finally:
                if conn is not None:
                    conn.close()

    def get_historico_gps(
        self,
        placa: str,
        data_iso: str,
        force_refresh: bool = False,
        ate_hora: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Busca rastro GPS real de 24h da placa em Jaboatão (UTC-3) com cache em memória e SQLite."""
        v_info = self.resolver_veiculo(placa)
        if not v_info:
            return []

        placa_norm = v_info["placa_norm"]
        vid = int(v_info["id"])
        ident = v_info.get("descricao") or placa_norm

        hoje_str = datetime.now().strftime("%Y-%m-%d")
        if data_iso > hoje_str:
            return []

        data_inicio = f"{data_iso}T00:00:00"
        if data_iso == hoje_str:
            limite = datetime.now() - timedelta(minutes=2)
            if limite.strftime("%Y-%m-%d") != hoje_str:
                return []
            data_fim = limite.strftime("%Y-%m-%dT%H:%M:%S")
        else:
            data_fim = f"{data_iso}T23:59:59"

        alvo_minimo = ate_hora if (ate_hora and ate_hora < data_fim) else data_fim
        chave_mem = (placa_norm, data_iso)

        if not force_refresh:
            with self._gps_lock:
                cached_mem = self._gps_mem_cache.get(chave_mem)
                if cached_mem and cached_mem[0] >= alvo_minimo:
                    self._gps_mem_cache.move_to_end(chave_mem)
                    return list(cached_mem[1])

        persistir_disco = not db.IS_POSTGRES
        if persistir_disco and not force_refresh:
            fetch_ate = self._obter_fetch_ate(placa_norm, data_iso, permitir_pg=False)
            if fetch_ate and fetch_ate >= alvo_minimo:
                pts_db = self._ler_historico_gps_db(placa_norm, data_iso)
                self._salvar_gps_mem_cache(placa_norm, data_iso, fetch_ate, pts_db)
                return pts_db

        if not self.is_configured():
            return self._ler_historico_gps_db(placa_norm, data_iso) if persistir_disco else []

        ok, gj, _, _ = self._request_get(
            f"/veiculos/{vid}/rastreio",
            params=[
                ("dataInicio", to_rascol_param_dt(data_inicio)),
                ("dataFim", to_rascol_param_dt(data_fim)),
                ("op", "velocidade"),
                ("op", "direcao"),
                ("op", "odometro"),
                ("op", "rd"),
            ],
            timeout=25,
        )

        pts_novos: List[Dict[str, Any]] = []
        if ok and isinstance(gj, dict):
            por_dt: Dict[str, Dict[str, Any]] = {}
            for feat in gj.get("features") or []:
                coords = (feat.get("geometry") or {}).get("coordinates") or []
                if len(coords) < 2:
                    continue
                lon = float(coords[0])
                lat = float(coords[1])
                if lat == 0.0 and lon == 0.0:
                    continue
                props = feat.get("properties") or {}
                dt_hr = parse_rascol_dt(props.get("data"))
                if not dt_hr:
                    continue
                por_dt[dt_hr] = {
                    "dataHora": dt_hr,
                    "operacao": "DOMICILIAR",
                    "identificador": ident,
                    "placa": placa_norm,
                    "motorista": "",
                    "matriculaMotorista": "",
                    "unidade": "Jaboatão dos Guararapes",
                    "consumo": 0.0,
                    "hodometro": _parse_float(props.get("odometro"), 0.0) * 10.0,
                    "horimetro": 0.0,
                    "latitude": lat,
                    "longitude": lon,
                    "velocidade": _parse_float(props.get("velocidade"), 0.0),
                }
            pts_novos = [por_dt[k] for k in sorted(por_dt.keys())]
            self._salvar_gps_mem_cache(placa_norm, data_iso, data_fim, pts_novos)
            if persistir_disco:
                if pts_novos:
                    self._persistir_historico_gps(placa_norm, data_iso, pts_novos)
                self._atualizar_fetch_ate(placa_norm, data_iso, data_fim, permitir_pg=False)

        with self._gps_lock:
            cached_now = self._gps_mem_cache.get(chave_mem)
            if cached_now:
                return list(cached_now[1])
        return pts_novos

    def get_historico_gps_janela_operacional(
        self,
        placa: str,
        data_iso: str,
        force_refresh: bool = False,
    ) -> List[Dict[str, Any]]:
        """Retorna pontos GPS da janela operacional padrão 05:00(D) -> 05:00(D+1) de Jaboatão."""
        dt_base = datetime.strptime(str(data_iso)[:10], "%Y-%m-%d")
        dia_d = dt_base.strftime("%Y-%m-%d")
        dia_d1 = (dt_base + timedelta(days=1)).strftime("%Y-%m-%d")
        dt_ini_op = f"{dia_d}T05:00:00"
        dt_fim_op = f"{dia_d1}T05:00:00"

        agora_lim = (datetime.now() - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%S")
        if dt_ini_op >= agora_lim:
            return []

        pts_d = self.get_historico_gps(placa, dia_d, force_refresh=force_refresh) or []
        pts_d1: List[Dict[str, Any]] = []
        if agora_lim > f"{dia_d1}T00:00:00":
            ate_d1 = min(dt_fim_op, agora_lim)
            pts_d1 = self.get_historico_gps(placa, dia_d1, force_refresh=force_refresh, ate_hora=ate_d1) or []

        lim_fim = dt_fim_op[:19]
        por_dt: Dict[str, Dict[str, Any]] = {}
        for p in pts_d + pts_d1:
            dh = str(p.get("dataHora") or "")
            if dh >= dt_ini_op and dh[:19] <= lim_fim:
                por_dt[dh] = p

        if por_dt:
            return [por_dt[k] for k in sorted(por_dt.keys())]

        v_info = self.resolver_veiculo(placa)
        if not db.IS_POSTGRES and v_info:
            return self._ler_historico_gps_intervalo_db(v_info["placa_norm"], dt_ini_op, dt_fim_op)
        return []

    # --------------------------------------------------------------------------
    # ALARMES, FALHAS E TELEMETRIA (COMPATÍVEL COM CENTRAL DE DADOS / TEMPOS)
    # --------------------------------------------------------------------------
    def get_alarmes(self, data_iso: str, force_refresh: bool = False) -> List[Dict[str, Any]]:
        if force_refresh or not self._recent_fetch_valid(f"rascol_rd:{data_iso}", 60.0):
            # Garante extração dos eventos do dia quando solicitado na aba Alarmes
            self.get_relatorio_diario(data_iso, force_refresh=force_refresh)

        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                "SELECT * FROM inlog_alarmes WHERE data_iso = ? AND contrato_id = ? ORDER BY data_hora_inicio DESC",
                (data_iso, self.CONTRATO_ID),
            ).fetchall()
            return [
                {
                    "placa": r["placa"],
                    "identificador": r["identificador"],
                    "tipo": r["tipo"],
                    "descricao": r["descricao"],
                    "codigoAlarme": r["codigo_alarme"],
                    "motorista": r["motorista"],
                    "matriculaMotorista": r["matricula_motorista"],
                    "unidade": r["unidade"],
                    "operacao": r["operacao"],
                    "dataHoraInicio": r["data_hora_inicio"],
                    "dataHoraFim": r["data_hora_fim"],
                    "duracao": r["duracao"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                    "status": r["status"],
                    "informacao": r["informacao"],
                    "contrato_id": r["contrato_id"],
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def get_falhas(self, data_iso: str, force_refresh: bool = False) -> List[Dict[str, Any]]:
        if force_refresh or not self._recent_fetch_valid(f"rascol_rd:{data_iso}", 60.0):
            self.get_relatorio_diario(data_iso, force_refresh=force_refresh)

        conn = None
        try:
            conn = db.get_connection()
            rows = conn.execute(
                "SELECT * FROM inlog_falhas WHERE data_iso = ? AND contrato_id = ? ORDER BY data_hora_inicio DESC",
                (data_iso, self.CONTRATO_ID),
            ).fetchall()
            return [
                {
                    "placa": r["placa"],
                    "identificador": r["identificador"],
                    "tipo": r["tipo"],
                    "descricao": r["descricao"],
                    "codigoFalha": r["codigo_falha"],
                    "motorista": r["motorista"],
                    "matriculaMotorista": r["matricula_motorista"],
                    "unidade": r["unidade"],
                    "operacao": r["operacao"],
                    "dataHoraInicio": r["data_hora_inicio"],
                    "dataHoraFim": r["data_hora_fim"],
                    "duracao": r["duracao"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                    "codigoFalhaModulo": r["codigo_falha_modulo"],
                    "descricaoFalhaModulo": r["descricao_falha_modulo"],
                    "hodometro": r["hodometro"],
                    "horimetro": r["horimetro"],
                    "contrato_id": r["contrato_id"],
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            if conn is not None:
                conn.close()

    def get_telemetria(
        self, data_iso: str, placa: Optional[str] = None, force_refresh: bool = False
    ) -> List[Dict[str, Any]]:
        """
        Sintetiza telemetria horária (tempoMovimento e faixa econômica 3..55 km/h)
        diretamente a partir do rastreamento GPS de Jaboatão sem consumir quotas restritas.
        """
        hoje_str = datetime.now().strftime("%Y-%m-%d")
        if data_iso > hoje_str:
            return []

        self._sincronizar_catalogo_frota()
        if placa:
            v_info = self.resolver_veiculo(placa)
            if not v_info:
                return []
            placas_alvo = [v_info["placa_norm"]]
        else:
            veics_dom = self.get_veiculos_tempo_real(operacao="COLETA", force_refresh=False)
            placas_alvo = sorted({v["placaVeiculo"] for v in veics_dom if v.get("placaVeiculo")})

        out: List[Dict[str, Any]] = []
        regs_db: List[Tuple] = []

        for pl in placas_alvo:
            pts = self.get_historico_gps(pl, data_iso, force_refresh=force_refresh) or []
            if len(pts) < 2:
                continue
            por_hora: Dict[str, Dict[str, float]] = {}
            for i in range(len(pts) - 1):
                p1, p2 = pts[i], pts[i + 1]
                try:
                    t1 = datetime.strptime(p1["dataHora"][:19], "%Y-%m-%dT%H:%M:%S")
                    t2 = datetime.strptime(p2["dataHora"][:19], "%Y-%m-%dT%H:%M:%S")
                except Exception:
                    continue
                dt_s = max(0.0, (t2 - t1).total_seconds())
                if dt_s <= 0 or dt_s > 600:
                    continue
                h_key = p1["dataHora"][:13] + ":00:00"
                ag = por_hora.setdefault(h_key, {"mov": 0.0, "fv": 0.0, "disp": 0.0, "tot": 0.0})
                ag["tot"] += dt_s
                vel = float(p1.get("velocidade") or 0.0)
                if vel >= 2.0:
                    ag["mov"] += dt_s
                    ag["disp"] += dt_s
                    if 3.0 <= vel <= 55.0:
                        ag["fv"] += dt_s

            for h_key in sorted(por_hora.keys()):
                ag = por_hora[h_key]
                out.append(
                    {
                        "placa": pl,
                        "identificador": pl,
                        "dataHora": h_key,
                        "tempoMovimento": round(ag["mov"], 1),
                        "tempoEmFaixaVerde": round(ag["fv"], 1),
                        "tempoDisponivelFaixaVerde": round(ag["disp"], 1),
                        "tempoTotalAgrupadorVeiculo": round(ag["tot"], 1),
                        "contrato_id": self.CONTRATO_ID,
                    }
                )
                regs_db.append(
                    (
                        data_iso,
                        pl,
                        pl,
                        h_key,
                        round(ag["mov"], 1),
                        round(ag["fv"], 1),
                        round(ag["disp"], 1),
                        round(ag["tot"], 1),
                        "{}",
                    )
                )

        if regs_db and not db.IS_POSTGRES:
            with db._write_lock:
                conn = None
                try:
                    conn = db.get_connection()
                    with conn:
                        conn.executemany(
                            """
                            INSERT INTO inlog_telemetria (
                                data_iso, placa, identificador, data_hora, tempo_movimento,
                                tempo_em_faixa_verde, tempo_disponivel_faixa_verde,
                                tempo_total_agrupador, extras_json
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT (placa, data_hora) DO UPDATE SET
                                tempo_movimento = excluded.tempo_movimento,
                                tempo_em_faixa_verde = excluded.tempo_em_faixa_verde,
                                tempo_disponivel_faixa_verde = excluded.tempo_disponivel_faixa_verde,
                                tempo_total_agrupador = excluded.tempo_total_agrupador
                            """,
                            regs_db,
                        )
                except Exception:
                    pass
                finally:
                    if conn is not None:
                        conn.close()

        return out
