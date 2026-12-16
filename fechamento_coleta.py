"""
Módulo de Fechamento de Coleta (fechamento_coleta.py)
Desenvolvido para sitemaLCv1 - Locar Saneamento Ambiental (Acesso Administrativo).

Integra o gerador oficial de relatórios de fechamento (Mensal, Parcial 01-15 e
Consolidado Diretoria 12 cidades) diretamente aos dados reais do Sistema LC
(banco SQLite/PostgreSQL + motor espacial HeatmapEngine + API Inlog), mantendo
também o suporte ao modo de importação manual de arquivos (.html/.xlsx) e
persistência de histórico anual no banco de dados.
"""

import calendar
import gzip
import json
import secrets
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

import database as db
import indicadores
import malha_rotas
from inlog_service import janela_operacional_cidade


# Catálogo oficial das 12 cidades/contratos do Sistema LC com UF e nome exibido
CIDADES_FECHAMENTO: List[Dict[str, str]] = [
    {"id": "cabo", "nome": "Cabo de Santo Agostinho", "uf": "PE"},
    {"id": "jaboatao", "nome": "Jaboatão dos Guararapes", "uf": "PE"},
    {"id": "olinda", "nome": "Olinda", "uf": "PE"},
    {"id": "paulista", "nome": "Paulista", "uf": "PE"},
    {"id": "caruaru", "nome": "Caruaru", "uf": "PE"},
    {"id": "cuiaba", "nome": "Cuiabá", "uf": "MT"},
    {"id": "garanhuns", "nome": "Garanhuns", "uf": "PE"},
    {"id": "pesqueira", "nome": "Pesqueira", "uf": "PE"},
    {"id": "vitoria", "nome": "Vitória de Santo Antão", "uf": "PE"},
    {"id": "canela", "nome": "Canela", "uf": "RS"},
    {"id": "jequie", "nome": "Jequié", "uf": "BA"},
    {"id": "novo hamburgo", "nome": "Novo Hamburgo", "uf": "RS"},
]

_CIDADES_MAP: Dict[str, Dict[str, str]] = {c["id"]: c for c in CIDADES_FECHAMENTO}

_JOBS_LOCK = threading.Lock()
_JOBS: Dict[str, Dict[str, Any]] = {}
_JOB_TTL_SECONDS = 3600


def listar_cidades() -> List[Dict[str, str]]:
    """Retorna a lista ordenada das cidades disponíveis para Fechamento."""
    return list(CIDADES_FECHAMENTO)


def _city_key(municipio: str, uf: str) -> str:
    return f"{(municipio or '').strip().lower()}|{(uf or '').strip().upper()}"


def listar_historico() -> Dict[str, Dict[str, Dict[str, float]]]:
    """Lê todo o histórico mensal salvo em fechamento_historico_mensal."""
    conn = db.get_connection()
    try:
        rows = conn.execute(
            "SELECT contrato_key, ano, mes, pct FROM fechamento_historico_mensal ORDER BY contrato_key, ano, mes"
        ).fetchall()
    finally:
        conn.close()

    out: Dict[str, Dict[str, Dict[str, float]]] = {}
    for r in rows:
        key = str(r["contrato_key"] or "")
        ano_s = str(int(r["ano"]))
        mes_s = str(int(r["mes"]))
        pct_v = round(float(r["pct"]), 2)
        if not key:
            continue
        out.setdefault(key, {}).setdefault(ano_s, {})[mes_s] = pct_v
    return out


def salvar_historico_ano(municipio: str, uf: str, ano: int, months_obj: Dict[str, Any]) -> Dict[str, Any]:
    """Substitui os percentuais registrados de um município/UF/ano."""
    key = _city_key(municipio, uf)
    if not key or key.startswith("|") or key.endswith("|"):
        raise ValueError("Município e UF são obrigatórios.")
    ano_int = int(ano)
    if ano_int < 2000 or ano_int > 2100:
        raise ValueError("Ano inválido.")

    agora = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    registros: List[Tuple[str, int, int, float, str]] = []
    if isinstance(months_obj, dict):
        for mes_k, val in months_obj.items():
            if val is None or val == "":
                continue
            try:
                mes_i = int(mes_k)
                pct_f = round(float(str(val).replace(",", ".")), 2)
            except Exception:
                continue
            if 1 <= mes_i <= 12 and 0.0 <= pct_f <= 100.0:
                registros.append((key, ano_int, mes_i, pct_f, agora))

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.execute(
                    "DELETE FROM fechamento_historico_mensal WHERE contrato_key = ? AND ano = ?",
                    (key, ano_int),
                )
                if registros:
                    conn.executemany(
                        """
                        INSERT INTO fechamento_historico_mensal (contrato_key, ano, mes, pct, atualizado_em)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        registros,
                    )
        finally:
            conn.close()

    return {"contrato_key": key, "ano": ano_int, "salvos": len(registros)}


def salvar_historico_mes(municipio: str, uf: str, ano: int, mes: int, pct: float) -> Dict[str, Any]:
    """Salva ou atualiza o percentual fechado de um único mês."""
    key = _city_key(municipio, uf)
    if not key or key.startswith("|") or key.endswith("|"):
        raise ValueError("Município e UF são obrigatórios.")
    ano_int = int(ano)
    mes_int = int(mes)
    if not (2000 <= ano_int <= 2100) or not (1 <= mes_int <= 12):
        raise ValueError("Ano ou mês inválido.")
    pct_val = round(float(pct), 2)
    agora = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                conn.execute(
                    """
                    INSERT INTO fechamento_historico_mensal (contrato_key, ano, mes, pct, atualizado_em)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (contrato_key, ano, mes) DO UPDATE SET
                        pct = excluded.pct,
                        atualizado_em = excluded.atualizado_em
                    """,
                    (key, ano_int, mes_int, pct_val, agora),
                )
        finally:
            conn.close()
    return {"contrato_key": key, "ano": ano_int, "mes": mes_int, "pct": pct_val}


def importar_historico_completo(dados: Any) -> Dict[str, Any]:
    """Importa backup JSON completo no formato { key: { ano: { mes: pct } } }."""
    if not isinstance(dados, dict):
        raise ValueError("Arquivo de backup inválido.")
    agora = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    registros: List[Tuple[str, int, int, float, str]] = []
    for raw_key, anos in dados.items():
        if not isinstance(raw_key, str) or "|" not in raw_key or not isinstance(anos, dict):
            continue
        p_m, p_uf = raw_key.split("|", 1)
        key = _city_key(p_m, p_uf)
        if not key or key.startswith("|") or key.endswith("|"):
            continue
        for ano_k, meses in anos.items():
            if not isinstance(meses, dict):
                continue
            try:
                ano_i = int(ano_k)
            except Exception:
                continue
            if not (2000 <= ano_i <= 2100):
                continue
            for mes_k, val in meses.items():
                if val is None or val == "":
                    continue
                try:
                    mes_i = int(mes_k)
                    pct_f = round(float(val), 2)
                except Exception:
                    continue
                if 1 <= mes_i <= 12 and 0.0 <= pct_f <= 100.0:
                    registros.append((key, ano_i, mes_i, pct_f, agora))

    with db._write_lock:
        conn = db.get_connection()
        try:
            with conn:
                for key, ano_i, mes_i, pct_f, ts in registros:
                    conn.execute(
                        """
                        INSERT INTO fechamento_historico_mensal (contrato_key, ano, mes, pct, atualizado_em)
                        VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT (contrato_key, ano, mes) DO UPDATE SET
                            pct = excluded.pct,
                            atualizado_em = excluded.atualizado_em
                        """,
                        (key, ano_i, mes_i, pct_f, ts),
                    )
        finally:
            conn.close()
    return {"importados": len(registros)}


def _limpar_jobs_expirados() -> None:
    agora = time.time()
    with _JOBS_LOCK:
        exp = [jid for jid, j in _JOBS.items() if (agora - j.get("criado_ts", 0)) > _JOB_TTL_SECONDS]
        for jid in exp:
            del _JOBS[jid]


def _atualizar_job(job_id: str, **campos: Any) -> None:
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if job:
            job.update(campos)


def _categoria_pct(pct: float, is_manual: bool = False) -> str:
    if pct >= 80.0:
        base = "80-100"
    elif pct >= 60.0:
        base = "60-80"
    elif pct >= 40.0:
        base = "40-60"
    elif pct >= 20.0:
        base = "20-40"
    else:
        base = "0-20"
    return f"manual_{base}" if is_manual else base


def _dias_operacionais(inicio_iso: str, fim_iso: str) -> List[str]:
    """Retorna todas as datas YYYY-MM-DD de segunda a sábado entre inicio_iso e fim_iso (inclusive)."""
    if inicio_iso > fim_iso:
        return []
    d_cur = datetime.strptime(inicio_iso, "%Y-%m-%d").date()
    d_end = datetime.strptime(fim_iso, "%Y-%m-%d").date()
    dias: List[str] = []
    while d_cur <= d_end:
        if d_cur.weekday() != 6:  # exclui domingo
            dias.append(d_cur.strftime("%Y-%m-%d"))
        d_cur += timedelta(days=1)
    return dias


def _auditoria_cache_id(contrato_id: str, data_iso: str, operacao: str, inlog_configurado: bool) -> Optional[int]:
    """Verifica se há auditoria válida no cache para a operação e data."""
    if db.IS_POSTGRES:
        return None
    if operacao == "COLETA":
        return indicadores._auditoria_em_cache_valida(
            contrato_id, data_iso, inlog_configurado=inlog_configurado
        )
    win_op = janela_operacional_cidade(contrato_id, data_iso)
    agora_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    conn = db.get_connection()
    try:
        rows = conn.execute(
            """
            SELECT id, criado_em
            FROM auditorias
            WHERE contrato_id = ? AND data_iso = ? AND turno IN (?, ?)
            ORDER BY criado_em DESC, id DESC
            """,
            (contrato_id, data_iso, f"DIURNO:{operacao}", f"TODOS:{operacao}"),
        ).fetchall()
    finally:
        conn.close()
    for aud in rows:
        criado_em = str(aud["criado_em"] or "").strip().replace(" ", "T")[:19]
        if len(criado_em) == 19 and criado_em[10] == "T":
            if criado_em < win_op["data_fim"] and agora_str > criado_em:
                continue
            return int(aud["id"])
    return None


def _carregar_segmentos_e_centro(contrato_id: str) -> Tuple[List[Dict[str, Any]], Tuple[float, float]]:
    """Carrega segmentos da malha viária do contrato (sempre com geometria para engine/mapa)."""
    db.importar_malha_cidade_se_necessario(contrato_id)
    conn = db.get_connection()
    try:
        c_row = conn.execute("SELECT centro_lat, centro_lon FROM contratos WHERE id = ?", (contrato_id,)).fetchone()
        centro = (
            float(c_row["centro_lat"]) if c_row and c_row["centro_lat"] else -8.1930,
            float(c_row["centro_lon"]) if c_row and c_row["centro_lon"] else -34.9364,
        )
        rows = conn.execute(
            """
            SELECT id, fid, nome_rua, setor, setores_json, bairro, edge_key,
                   tipo, is_manual, is_priority, extensao_m, geom_json
            FROM segmentos_viarios
            WHERE contrato_id = ?
            """,
            (contrato_id,),
        ).fetchall()
    finally:
        conn.close()

    segs: List[Dict[str, Any]] = []
    for r in rows:
        setor_prim = str(r["setor"] or "S/S").strip() or "S/S"
        try:
            s_list = json.loads(r["setores_json"]) if r["setores_json"] else [setor_prim]
            if not isinstance(s_list, list) or not s_list:
                s_list = [setor_prim]
        except Exception:
            s_list = [setor_prim]
        setores_limpos = [str(s or "").strip() for s in s_list if str(s or "").strip()] or [setor_prim]
        segs.append({
            "id": int(r["id"]),
            "fid": r["fid"] if r["fid"] is not None else int(r["id"]),
            "nome_rua": r["nome_rua"] or "",
            "setor": setor_prim,
            "setores_json": r["setores_json"],
            "setores": setores_limpos,
            "bairro": r["bairro"] or "",
            "edge_key": r["edge_key"],
            "tipo": str(r["tipo"] or "COLETA"),
            "is_manual": bool(r["is_manual"]),
            "is_priority": bool(r["is_priority"]),
            "extensao_m": float(r["extensao_m"] or 0.0),
            "geom_json": r["geom_json"],
        })
    return segs, centro


def _placas_coleta_domiciliar(engine: Any, cid: str) -> Set[str]:
    """Retorna o conjunto de placas pertencentes exclusivamente à Coleta Domiciliar na cidade."""
    placas_dom: Set[str] = set()

    def _add_placa(p: str) -> None:
        raw = str(p or "").strip().upper()
        if not raw:
            return
        placas_dom.add(raw)
        clean = raw.replace("-", "").replace(" ", "")
        placas_dom.add(clean)
        if len(clean) == 7:
            placas_dom.add(f"{clean[:3]}-{clean[3:]}")

    try:
        conn_v = db.get_connection()
        try:
            rows_v = conn_v.execute(
                """
                SELECT placa, operacoes_json, grupos_controle_json
                FROM inlog_veiculos_tempo_real
                WHERE contrato_id = ?
                """,
                (cid,),
            ).fetchall()
            for rv in rows_v:
                meta = f"{rv['operacoes_json'] or ''} {rv['grupos_controle_json'] or ''}".upper()
                if "DOMICILIAR" in meta:
                    _add_placa(rv["placa"])
        finally:
            conn_v.close()
    except Exception:
        pass

    if not placas_dom and engine is not None and getattr(engine, "inlog", None) is not None:
        try:
            veics_live = engine.inlog.get_veiculos_tempo_real(contrato_id=cid, operacao="DOMICILIAR") or []
            for v in veics_live:
                _add_placa(v.get("placa") or v.get("Placa") or "")
        except Exception:
            pass

    return placas_dom


def construir_raw_cidade(
    engine: Any,
    contrato_id: str,
    inicio_iso: str,
    fim_iso: str,
    operacao: str = "COLETA",
    incluir_geometria: bool = True,
    progress_cb: Optional[Callable[[int, int, str], None]] = None,
) -> Dict[str, Any]:
    """
    Constrói os objetos `geral`, `diurno` e `noturno` no formato nativo esperado
    pelo motor frontend do Fechamento de Coleta (Analyze / Maps / Charts / Templates).
    """
    cid = str(contrato_id or "cabo").lower().strip()
    operacao_norm = (operacao or "COLETA").upper().strip()
    hoje_iso = datetime.now().strftime("%Y-%m-%d")
    fim_efetivo = min(fim_iso, hoje_iso)
    dias = _dias_operacionais(inicio_iso, fim_efetivo)

    segs, centro = _carregar_segmentos_e_centro(cid)
    inlog_cfg = bool(getattr(engine, "inlog", None) and engine.inlog.is_configured(cid))

    # 1. Verifica caches existentes e processa dias faltantes em paralelo (sem gravar bloat extra)
    audit_ids: Dict[str, int] = {}
    detalhes_mem: Dict[str, Dict[int, Tuple[str, List[str]]]] = {}
    dias_faltantes: List[str] = []

    for d_iso in dias:
        aid = _auditoria_cache_id(cid, d_iso, operacao_norm, inlog_cfg)
        if aid is not None:
            audit_ids[d_iso] = aid
        else:
            dias_faltantes.append(d_iso)

    total_steps = max(1, len(dias))
    done_steps = len(audit_ids)
    if progress_cb:
        progress_cb(done_steps, total_steps, f"{cid}: {done_steps}/{len(dias)} dia(s) em cache")

    if dias_faltantes:
        # Processa dias faltantes em ordem cronológica sequencial:
        # cada dia já paraleliza placas internamente no engine (até 5 placas) e aquece
        # o cache em memória de D+1 para o dia seguinte, eliminando picos de 20+ threads
        # simultâneas na API Inlog que causavam timeouts/perdas silenciosas de GPS.
        for d_iso in dias_faltantes:
            try:
                res = engine.processar_ou_obter_auditoria(
                    contrato_id=cid,
                    data_iso=d_iso,
                    turno="DIURNO",
                    forcar_reprocessamento=False,
                    operacao=operacao_norm,
                    incluir_geojson=False,
                    persistir_banco=False,
                    segmentos_precarregados=segs,
                    centro_precarregado=centro,
                )
                aid_d = (res.get("resumo") or {}).get("id") if isinstance(res, dict) else None
                dmap_d = res.get("detalhes_map") if isinstance(res, dict) else None
                if aid_d:
                    audit_ids[d_iso] = int(aid_d)
                elif isinstance(dmap_d, dict):
                    detalhes_mem[d_iso] = dmap_d
            except Exception as e:
                print(f"[FECHAMENTO] Aviso ao auditar {cid} em {d_iso}: {e}")
            done_steps += 1
            if progress_cb:
                progress_cb(done_steps, total_steps, f"{cid}: dia {d_iso} processado")

    # 2. Lê detalhes dos dias em cache no banco em uma única conexão
    status_por_dia: Dict[str, Dict[int, Tuple[str, List[str]]]] = dict(detalhes_mem)
    placas_domiciliar = _placas_coleta_domiciliar(engine, cid)
    placas_globais: Set[str] = set()

    def _eh_veic_domiciliar(pl: str) -> bool:
        if not placas_domiciliar:
            return True
        s = str(pl or "").strip().upper()
        return s in placas_domiciliar or s.replace("-", "").replace(" ", "") in placas_domiciliar

    if audit_ids:
        conn_d = db.get_connection()
        try:
            aids_list = list(set(audit_ids.values()))
            placeholders = ",".join(["?"] * len(aids_list))
            aud_rows = conn_d.execute(
                f"SELECT id, placas_ativas_json FROM auditorias WHERE id IN ({placeholders})",
                aids_list,
            ).fetchall()
            for ar in aud_rows:
                try:
                    for pl in json.loads(ar["placas_ativas_json"] or "[]"):
                        if pl and _eh_veic_domiciliar(str(pl)):
                            placas_globais.add(str(pl))
                except Exception:
                    pass

            det_by_aid: Dict[int, Dict[int, Tuple[str, List[str]]]] = defaultdict(dict)
            det_rows = conn_d.execute(
                f"SELECT auditoria_id, segmento_id, status, placas_responsaveis FROM auditoria_detalhes WHERE auditoria_id IN ({placeholders})",
                aids_list,
            ).fetchall()
            for dr in det_rows:
                try:
                    veics = json.loads(dr["placas_responsaveis"] or "[]")
                    if not isinstance(veics, list):
                        veics = []
                except Exception:
                    veics = []
                det_by_aid[int(dr["auditoria_id"])][int(dr["segmento_id"])] = (
                    str(dr["status"] or "not_collected"),
                    [str(v) for v in veics if v],
                )
            for d_iso, aid in audit_ids.items():
                status_por_dia[d_iso] = det_by_aid.get(aid, {})
        finally:
            conn_d.close()

    # 3. Caches de nomenclatura e visibilidade por (setor, data)
    nom_cache: Dict[str, Dict[str, Any]] = {}
    vis_cache: Dict[Tuple[str, str], bool] = {}

    def _nom(s_nome: str) -> Dict[str, Any]:
        if s_nome not in nom_cache:
            nom_cache[s_nome] = malha_rotas.analisar_nomenclatura_setor(s_nome, contrato_id=cid)
        return nom_cache[s_nome]

    def _vis(s_nome: str, d_iso: str) -> bool:
        k = (s_nome, d_iso)
        if k not in vis_cache:
            vis_cache[k] = malha_rotas.setor_visivel_na_data(s_nome, d_iso, contrato_id=cid)
        return vis_cache[k]

    # 4. Acumuladores por escopo (geral, diurno, noturno)
    def _novo_acc():
        return {
            "seg_stats": {},
            "daily_dates": [],
            "daily_pcts": [],
            "daily_pcts_gps": [],
            "passage_counts": defaultdict(lambda: defaultdict(int)),
            "passage_dates": defaultdict(list),
            "vehicles": set(),
            "period_num": 0.0,
            "period_num_gps": 0.0,
            "period_den": 0.0,
        }

    acc_geral = _novo_acc()
    acc_diurno = _novo_acc()
    acc_noturno = _novo_acc()

    # Pré-parseia geometria apenas quando necessário
    geom_cache: Dict[int, Any] = {}
    if incluir_geometria:
        for s in segs:
            try:
                coords = json.loads(s["geom_json"])
                geom_cache[s["id"]] = {"type": "LineString", "coordinates": coords}
            except Exception:
                geom_cache[s["id"]] = None

    for d_iso in dias:
        dmap = status_por_dia.get(d_iso, {})
        dt_br = f"{d_iso[8:10]}/{d_iso[5:7]}/{d_iso[0:4]}"

        dia_tot = {"G": 0.0, "D": 0.0, "N": 0.0}
        dia_col = {"G": 0.0, "D": 0.0, "N": 0.0}
        dia_gps = {"G": 0.0, "D": 0.0, "N": 0.0}

        for seg in segs:
            sid = seg["id"]
            ativos = [sn for sn in seg["setores"] if _vis(sn, d_iso)]
            if not ativos:
                continue

            ext_m = seg["extensao_m"]
            eh_via_manual = bool(seg["is_manual"]) or (str(seg.get("tipo") or "").upper() == "MANUAL")
            st_dia, veics_dia = dmap.get(sid, ("not_collected", []))
            coletado = st_dia in ("collected", "possible_manual")
            coletado_gps = st_dia in ("collected", "possible_manual", "possible_gps_gap")
            eh_man_dia = (st_dia == "possible_manual") or (eh_via_manual and st_dia != "not_collected")

            # Classifica setores ativos em diurno e noturno
            ativos_d = [sn for sn in ativos if _nom(sn)["turno"] != "NOTURNO"]
            ativos_n = [sn for sn in ativos if _nom(sn)["turno"] == "NOTURNO"]

            escopos: List[Tuple[str, Dict[str, Any], str]] = [("G", acc_geral, ativos[0])]
            if ativos_d:
                escopos.append(("D", acc_diurno, ativos_d[0]))
            if ativos_n:
                escopos.append(("N", acc_noturno, ativos_n[0]))

            for tag, acc, setor_esc in escopos:
                st_seg = acc["seg_stats"].get(sid)
                if st_seg is None:
                    st_seg = {
                        "seg": seg,
                        "sector": setor_esc,
                        "total_days": 0,
                        "collected": 0,
                        "collected_gps": 0,
                        "manual_days": 0,
                    }
                    acc["seg_stats"][sid] = st_seg

                st_seg["total_days"] += 1
                if coletado:
                    st_seg["collected"] += 1
                if coletado_gps:
                    st_seg["collected_gps"] += 1
                if eh_man_dia:
                    st_seg["manual_days"] += 1

                # Alinhado ao sistema principal (engine.py / app.py): inclui todas as vias
                # ativas no dia (inclusive manuais) no denominador e conta collected + possible_manual.
                dia_tot[tag] += ext_m
                if coletado:
                    dia_col[tag] += ext_m
                if coletado_gps:
                    dia_gps[tag] += ext_m

                veics_dom_dia = [v for v in veics_dia if _eh_veic_domiciliar(v)]
                for v in veics_dom_dia:
                    acc["vehicles"].add(v)
                    acc["passage_counts"][sid][v] += 1
                if veics_dom_dia:
                    acc["passage_dates"][sid].append(dt_br)

        # Registra ponto na série diária se o dia possui auditoria (ou segmentos programados)
        if d_iso in status_por_dia:
            for tag, acc in (("G", acc_geral), ("D", acc_diurno), ("N", acc_noturno)):
                if dia_tot[tag] > 0:
                    acc["daily_dates"].append(d_iso)
                    acc["daily_pcts"].append(round(100.0 * dia_col[tag] / dia_tot[tag], 2))
                    acc["daily_pcts_gps"].append(round(100.0 * dia_gps[tag] / dia_tot[tag], 2))

    # 5. Serializa cada escopo para o formato esperado pelo Analyze/Templates JS
    def _finalizar_escopo(acc: Dict[str, Any], extras_placas: Optional[Set[str]] = None) -> Optional[Dict[str, Any]]:
        if not acc["seg_stats"]:
            return None

        features: List[Dict[str, Any]] = []
        passage_data: Dict[str, List[Dict[str, Any]]] = {}
        num_m = 0.0
        num_gps_m = 0.0
        den_m = 0.0

        for sid, info in acc["seg_stats"].items():
            seg = info["seg"]
            td = info["total_days"]
            col = info["collected"]
            col_gps = info["collected_gps"]
            missed = max(0, td - col)
            missed_gps = max(0, td - col_gps)
            pct = round((100.0 * col / td), 2) if td > 0 else 0.0
            is_man = bool(seg["is_manual"]) or (str(seg.get("tipo") or "").upper() == "MANUAL") or (info["manual_days"] > 0)
            ext_m = round(seg["extensao_m"], 2)
            nom_info = _nom(info["sector"])
            schedule = nom_info.get("agenda_rotulo") or "SEG-SAB"

            if td > 0:
                num_m += col * ext_m
                num_gps_m += col_gps * ext_m
                den_m += td * ext_m

            feat = {
                "type": "Feature",
                "geometry": geom_cache.get(sid) if incluir_geometria else None,
                "properties": {
                    "fid": sid,
                    "street_name": seg["nome_rua"],
                    "sector": info["sector"],
                    "schedule": schedule,
                    "len_m": ext_m,
                    "is_manual": is_man,
                    "classification": "manual" if is_man else "mechanical",
                    "total_days": td,
                    "missed": missed,
                    "missed_gps": missed_gps,
                    "pct": pct,
                    "flag_never": col == 0,
                    "flag_once": col == 1,
                    "category": _categoria_pct(pct, is_man),
                },
            }
            features.append(feat)

            p_counts = acc["passage_counts"].get(sid)
            if p_counts:
                dts = acc["passage_dates"].get(sid, [])
                f_arr = [dts[0]] if dts else []
                l_arr = [dts[-1]] if dts else []
                passage_data[str(sid)] = [
                    {"v": v, "n": n_cnt, "f": f_arr, "l": l_arr}
                    for v, n_cnt in p_counts.items()
                ]

        veic_set = set(acc["vehicles"])
        if extras_placas:
            veic_set |= extras_placas

        d_pcts = acc["daily_pcts"]
        d_pcts_gps = acc["daily_pcts_gps"]
        overall_pct = (sum(d_pcts) / len(d_pcts)) if d_pcts else ((100.0 * num_m / den_m) if den_m > 0 else 0.0)
        overall_gps_pct = (
            (sum(d_pcts_gps) / len(d_pcts_gps))
            if d_pcts_gps
            else ((100.0 * num_gps_m / den_m) if den_m > 0 else overall_pct)
        )

        return {
            "SEGMENTS": {"type": "FeatureCollection", "features": features},
            "SECTORS": {"type": "FeatureCollection", "features": []},
            "FILTERS": {"byVehicle": [{"value": v} for v in sorted(veic_set)]},
            "HEATMAP_HISTORY": {
                "dates": acc["daily_dates"],
                "pcts": d_pcts,
                "pcts_gps": d_pcts_gps,
                "period_from": inicio_iso,
                "period_to": fim_efetivo,
            },
            "HEATMAP_OVERALL": round(overall_pct / 100.0, 6),
            "HEATMAP_OVERALL_GPS": round(overall_gps_pct / 100.0, 6),
            "PONTOS_VICIADOS": {"type": "FeatureCollection", "features": []},
            "PASSAGE_DATA": passage_data,
        }

    return {
        "geral": _finalizar_escopo(acc_geral, extras_placas=placas_globais),
        "diurno": _finalizar_escopo(acc_diurno),
        "noturno": _finalizar_escopo(acc_noturno),
        "dias_operacionais": len(dias),
        "dias_auditados": len(status_por_dia),
    }


def _resolver_intervalo_mes(mes_str: str) -> Tuple[int, int, str, str]:
    """Valida AAAA-MM e devolve (ano, mes, inicio_iso, fim_iso)."""
    raw = str(mes_str or "").strip()
    if len(raw) < 7 or "-" not in raw:
        raise ValueError("Informe o mês de referência no formato AAAA-MM.")
    partes = raw[:7].split("-")
    ano, mes = int(partes[0]), int(partes[1])
    if not (2000 <= ano <= 2100) or not (1 <= mes <= 12):
        raise ValueError("Mês/ano inválido.")
    ult_dia = calendar.monthrange(ano, mes)[1]
    return ano, mes, f"{ano:04d}-{mes:02d}-01", f"{ano:04d}-{mes:02d}-{ult_dia:02d}"


def _mes_anterior_str(ano: int, mes: int) -> str:
    if mes == 1:
        return f"{ano - 1:04d}-12"
    return f"{ano:04d}-{mes - 1:02d}"


def iniciar_job_fechamento(engine: Any, params: Dict[str, Any]) -> Dict[str, Any]:
    """Dispara geração assíncrona de dataset de Fechamento (Mensal, Parcial ou Diretoria)."""
    _limpar_jobs_expirados()
    tipo = str(params.get("tipo") or "fechamento").lower().strip()
    if tipo not in ("fechamento", "parcial", "diretoria"):
        raise ValueError("Tipo de relatório inválido (use fechamento, parcial ou diretoria).")

    mes_str = str(params.get("mes") or datetime.now().strftime("%Y-%m")).strip()
    ano, mes, mes_ini, mes_fim = _resolver_intervalo_mes(mes_str)
    operacao = str(params.get("operacao") or "COLETA").upper().strip()

    job_id = secrets.token_hex(8)
    with _JOBS_LOCK:
        _JOBS[job_id] = {
            "job_id": job_id,
            "status": "PROCESSANDO",
            "progresso": 2,
            "mensagem": "Iniciando consolidação dos dados do Sistema LC...",
            "erro": None,
            "criado_ts": time.time(),
            "payload_gzip": None,
            "tipo": tipo,
        }

    def _worker():
        try:
            if tipo in ("fechamento", "parcial"):
                cid = str(params.get("cidade") or "cabo").lower().strip()
                info_cid = _CIDADES_MAP.get(cid)
                if not info_cid:
                    raise ValueError(f"Cidade desconhecida: {cid}")

                if tipo == "parcial":
                    ult_dia = calendar.monthrange(ano, mes)[1]
                    d_ini = max(1, min(ult_dia, int(params.get("dia_inicio") or 1)))
                    d_fim = max(d_ini, min(ult_dia, int(params.get("dia_fim") or 15)))
                    ini_iso = f"{ano:04d}-{mes:02d}-{d_ini:02d}"
                    fim_iso = f"{ano:04d}-{mes:02d}-{d_fim:02d}"
                else:
                    ini_iso, fim_iso = mes_ini, mes_fim

                incluir_mes_ant = bool(params.get("incluir_mes_anterior")) and (tipo == "fechamento")

                def _cb_main(done: int, tot: int, msg: str):
                    max_p = 65 if incluir_mes_ant else 92
                    pct = min(max_p, max(5, int((done / max(1, tot)) * max_p)))
                    _atualizar_job(job_id, progresso=pct, mensagem=f"Processando {info_cid['nome']} ({msg})...")

                res_cidade = construir_raw_cidade(
                    engine=engine,
                    contrato_id=cid,
                    inicio_iso=ini_iso,
                    fim_iso=fim_iso,
                    operacao=operacao,
                    incluir_geometria=True,
                    progress_cb=_cb_main,
                )
                if not res_cidade.get("geral"):
                    raise RuntimeError(f"Sem segmentos viários cadastrados para {info_cid['nome']}.")

                mes_ant_raw = None
                if incluir_mes_ant:
                    ant_str = _mes_anterior_str(ano, mes)
                    ant_ano, ant_mes, ant_ini, ant_fim = _resolver_intervalo_mes(ant_str)
                    _atualizar_job(job_id, progresso=70, mensagem=f"Processando mês anterior ({ant_str})...")
                    res_ant = construir_raw_cidade(
                        engine=engine,
                        contrato_id=cid,
                        inicio_iso=ant_ini,
                        fim_iso=ant_fim,
                        operacao=operacao,
                        incluir_geometria=False,
                    )
                    mes_ant_raw = res_ant.get("geral")
                    if mes_ant_raw and res_ant.get("dias_auditados", 0) > 0:
                        try:
                            pct_ant = round(float(mes_ant_raw.get("HEATMAP_OVERALL") or 0.0) * 100.0, 2)
                            salvar_historico_mes(info_cid["nome"], info_cid["uf"], ant_ano, ant_mes, pct_ant)
                        except Exception as e_hist_ant:
                            print(f"[FECHAMENTO] Aviso ao salvar histórico mês anterior ({cid} {ant_str}): {e_hist_ant}")

                # Salva automaticamente o percentual fechado do mês no histórico anual
                if tipo == "fechamento" and res_cidade.get("dias_auditados", 0) > 0:
                    try:
                        pct_atual = round(float(res_cidade["geral"].get("HEATMAP_OVERALL") or 0.0) * 100.0, 2)
                        salvar_historico_mes(info_cid["nome"], info_cid["uf"], ano, mes, pct_atual)
                    except Exception as e_hist:
                        print(f"[FECHAMENTO] Aviso ao salvar histórico ({cid} {ano}-{mes:02d}): {e_hist}")

                payload = {
                    "sucesso": True,
                    "tipo": tipo,
                    "municipio": info_cid["nome"],
                    "uf": info_cid["uf"],
                    "contrato_id": cid,
                    "geral": res_cidade["geral"],
                    "diurno": res_cidade.get("diurno") if tipo == "fechamento" else None,
                    "noturno": res_cidade.get("noturno") if tipo == "fechamento" else None,
                    "mesAnterior": mes_ant_raw,
                }
            else:
                # Diretoria consolidado
                req_cids = params.get("cidades")
                if isinstance(req_cids, list) and req_cids:
                    cids_lista = [str(c).lower().strip() for c in req_cids if str(c).lower().strip() in _CIDADES_MAP]
                else:
                    cids_lista = [c["id"] for c in CIDADES_FECHAMENTO]
                if len(cids_lista) < 2:
                    raise ValueError("Selecione pelo menos 2 municípios para o relatório consolidado.")

                cidades_out: List[Dict[str, Any]] = []
                total_c = len(cids_lista)
                for idx, cid in enumerate(cids_lista, start=1):
                    info_cid = _CIDADES_MAP[cid]
                    pct = min(92, max(5, int(((idx - 1) / total_c) * 90) + 5))
                    _atualizar_job(
                        job_id,
                        progresso=pct,
                        mensagem=f"[{idx}/{total_c}] Consolidando {info_cid['nome']}/{info_cid['uf']}...",
                    )
                    res_c = construir_raw_cidade(
                        engine=engine,
                        contrato_id=cid,
                        inicio_iso=mes_ini,
                        fim_iso=mes_fim,
                        operacao=operacao,
                        incluir_geometria=False,
                    )
                    if res_c.get("geral"):
                        if res_c.get("dias_auditados", 0) > 0:
                            try:
                                pct_c = round(float(res_c["geral"].get("HEATMAP_OVERALL") or 0.0) * 100.0, 2)
                                salvar_historico_mes(info_cid["nome"], info_cid["uf"], ano, mes, pct_c)
                            except Exception as e_hc:
                                print(f"[FECHAMENTO] Aviso ao salvar histórico diretoria ({cid}): {e_hc}")
                        cidades_out.append({
                            "contrato_id": cid,
                            "nome": info_cid["nome"],
                            "uf": info_cid["uf"],
                            "geral": res_c["geral"],
                            "diurno": res_c.get("diurno"),
                            "noturno": res_c.get("noturno"),
                        })

                if len(cidades_out) < 2:
                    raise RuntimeError("Menos de 2 municípios retornaram dados válidos para o período.")

                payload = {
                    "sucesso": True,
                    "tipo": "diretoria",
                    "cidades": cidades_out,
                }

            _atualizar_job(job_id, progresso=96, mensagem="Compactando pacote de dados do relatório...")
            raw_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            gz_bytes = gzip.compress(raw_bytes, compresslevel=5)
            _atualizar_job(
                job_id,
                status="CONCLUIDO",
                progresso=100,
                mensagem="Dados consolidados com sucesso.",
                payload_gzip=gz_bytes,
            )
        except Exception as e:
            _atualizar_job(
                job_id,
                status="ERRO",
                progresso=100,
                mensagem=f"Erro ao gerar fechamento: {e}",
                erro=str(e),
            )

    threading.Thread(target=_worker, daemon=True).start()
    return {"job_id": job_id, "status": "PROCESSANDO"}


_MESES_ABREV = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"]


def iniciar_job_extracao_historico(engine: Any, params: Dict[str, Any]) -> Dict[str, Any]:
    """
    Dispara job assíncrono para extrair a taxa geral de coleta de um ou mais meses
    anteriores de uma cidade/ano diretamente da base Sistema LC / Inlog e salvar
    automaticamente em fechamento_historico_mensal.
    """
    _limpar_jobs_expirados()
    cid = str(params.get("cidade") or "cabo").lower().strip()
    info_cid = _CIDADES_MAP.get(cid)
    if not info_cid:
        raise ValueError(f"Cidade desconhecida: {cid}")

    try:
        ano = int(params.get("ano") or datetime.now().year)
    except Exception:
        raise ValueError("Ano inválido.")
    if not (2000 <= ano <= 2100):
        raise ValueError("Ano inválido.")

    operacao = str(params.get("operacao") or "COLETA").upper().strip()
    sobrescrever = bool(params.get("sobrescrever", False))

    hoje = date.today()
    if ano > hoje.year:
        raise ValueError("Não é possível extrair dados de um ano futuro.")
    max_mes_permitido = hoje.month if ano == hoje.year else 12

    raw_meses = params.get("meses")
    if isinstance(raw_meses, list) and raw_meses:
        meses_alvo: List[int] = []
        for m in raw_meses:
            try:
                mi = int(m)
            except Exception:
                continue
            if 1 <= mi <= max_mes_permitido and mi not in meses_alvo:
                meses_alvo.append(mi)
        meses_alvo.sort()
    else:
        # Padrão: todos os meses anteriores ao mês atual no ano corrente, ou 1..12 em anos passados
        ultimo_anterior = (hoje.month - 1) if ano == hoje.year else 12
        meses_alvo = list(range(1, max(0, ultimo_anterior) + 1))

    if not meses_alvo:
        raise ValueError("Nenhum mês anterior elegível encontrado para este ano.")

    # Carrega o histórico atual para pular meses já salvos quando sobrescrever=False
    hist_atual = listar_historico()
    ckey = _city_key(info_cid["nome"], info_cid["uf"])
    salvos_ano = hist_atual.get(ckey, {}).get(str(ano), {})

    job_id = secrets.token_hex(8)
    with _JOBS_LOCK:
        _JOBS[job_id] = {
            "job_id": job_id,
            "status": "PROCESSANDO",
            "progresso": 2,
            "mensagem": f"Preparando extração de {len(meses_alvo)} mês(es) para {info_cid['nome']} ({ano})...",
            "erro": None,
            "criado_ts": time.time(),
            "payload_gzip": None,
            "tipo": "extracao_historico",
            "resultados": [],
        }

    def _worker():
        resultados: List[Dict[str, Any]] = []
        total_m = len(meses_alvo)
        try:
            for idx, mes_i in enumerate(meses_alvo):
                rotulo = f"{_MESES_ABREV[mes_i - 1]}/{ano}"
                base_pct = int((idx / max(1, total_m)) * 94) + 2
                span_pct = max(1, int(94 / max(1, total_m)))

                if (not sobrescrever) and (str(mes_i) in salvos_ano):
                    pct_ex = salvos_ano[str(mes_i)]
                    resultados.append({
                        "mes": mes_i,
                        "rotulo": rotulo,
                        "pct": pct_ex,
                        "status": "ja_salvo",
                        "mensagem": f"{rotulo}: já salvo ({pct_ex:.2f}%)",
                    })
                    _atualizar_job(
                        job_id,
                        progresso=min(98, base_pct + span_pct),
                        mensagem=f"{rotulo} já registrado ({pct_ex:.2f}%) — pulando...",
                        resultados=list(resultados),
                    )
                    continue

                _, _, ini_iso, fim_iso = _resolver_intervalo_mes(f"{ano:04d}-{mes_i:02d}")
                _atualizar_job(
                    job_id,
                    progresso=base_pct,
                    mensagem=f"[{idx + 1}/{total_m}] Extraindo {info_cid['nome']} — {rotulo}...",
                    resultados=list(resultados),
                )

                def _cb_mes(done: int, tot: int, msg: str, _base=base_pct, _span=span_pct, _rot=rotulo, _idx=idx):
                    sub_p = _base + int((done / max(1, tot)) * _span)
                    _atualizar_job(
                        job_id,
                        progresso=min(98, max(2, sub_p)),
                        mensagem=f"[{_idx + 1}/{total_m}] {_rot}: {msg}",
                    )

                try:
                    res_m = construir_raw_cidade(
                        engine=engine,
                        contrato_id=cid,
                        inicio_iso=ini_iso,
                        fim_iso=fim_iso,
                        operacao=operacao,
                        incluir_geometria=False,
                        progress_cb=_cb_mes,
                    )
                    geral_m = res_m.get("geral")
                    dias_aud = int(res_m.get("dias_auditados") or 0)
                    dias_op = int(res_m.get("dias_operacionais") or 0)
                    daily_pcts = ((geral_m or {}).get("HEATMAP_HISTORY") or {}).get("pcts") or []

                    if geral_m and dias_aud > 0 and len(daily_pcts) > 0:
                        pct_val = round(float(geral_m.get("HEATMAP_OVERALL") or 0.0) * 100.0, 2)
                        # Evita gravar 0.0% falso quando não houve nenhuma passagem real na Inlog naquele mês
                        if pct_val <= 0.0 and not any(v > 0 for v in daily_pcts):
                            resultados.append({
                                "mes": mes_i,
                                "rotulo": rotulo,
                                "pct": None,
                                "dias_auditados": dias_aud,
                                "dias_operacionais": dias_op,
                                "status": "sem_dado",
                                "mensagem": f"{rotulo}: sem coleta registrada na Inlog (0%)",
                            })
                        else:
                            salvar_historico_mes(info_cid["nome"], info_cid["uf"], ano, mes_i, pct_val)
                            resultados.append({
                                "mes": mes_i,
                                "rotulo": rotulo,
                                "pct": pct_val,
                                "dias_auditados": dias_aud,
                                "dias_operacionais": dias_op,
                                "status": "salvo",
                                "mensagem": f"{rotulo}: {pct_val:.2f}% ({dias_aud}/{dias_op} dias) — salvo",
                            })
                    else:
                        resultados.append({
                            "mes": mes_i,
                            "rotulo": rotulo,
                            "pct": None,
                            "dias_auditados": dias_aud,
                            "dias_operacionais": dias_op,
                            "status": "sem_dado",
                            "mensagem": f"{rotulo}: sem dados disponíveis na Inlog",
                        })
                except Exception as e_mes:
                    resultados.append({
                        "mes": mes_i,
                        "rotulo": rotulo,
                        "pct": None,
                        "status": "erro",
                        "mensagem": f"{rotulo}: erro ({e_mes})",
                    })

                _atualizar_job(
                    job_id,
                    progresso=min(98, base_pct + span_pct),
                    resultados=list(resultados),
                )

            salvos_n = sum(1 for r in resultados if r["status"] == "salvo")
            _atualizar_job(
                job_id,
                status="CONCLUIDO",
                progresso=100,
                mensagem=f"Extração concluída: {salvos_n} mês(es) extraído(s) e salvo(s) no servidor.",
                resultados=list(resultados),
            )
        except Exception as e:
            _atualizar_job(
                job_id,
                status="ERRO",
                progresso=100,
                mensagem=f"Erro ao extrair histórico: {e}",
                erro=str(e),
                resultados=list(resultados),
            )

    threading.Thread(target=_worker, daemon=True).start()
    return {
        "job_id": job_id,
        "status": "PROCESSANDO",
        "meses": meses_alvo,
        "municipio": info_cid["nome"],
        "uf": info_cid["uf"],
        "ano": ano,
    }


def obter_status_job(job_id: str) -> Optional[Dict[str, Any]]:
    with _JOBS_LOCK:
        job = _JOBS.get(str(job_id or "").strip())
        if not job:
            return None
        out = {
            "job_id": job["job_id"],
            "status": job["status"],
            "progresso": job["progresso"],
            "mensagem": job["mensagem"],
            "erro": job["erro"],
            "tipo": job["tipo"],
        }
        if "resultados" in job:
            out["resultados"] = job["resultados"]
        return out


def obter_dados_job_gzip(job_id: str) -> Optional[bytes]:
    with _JOBS_LOCK:
        job = _JOBS.get(str(job_id or "").strip())
        if not job or job.get("status") != "CONCLUIDO":
            return None
        return job.get("payload_gzip")


FECHAMENTO_HTML = r"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Fechamento de Coleta · Sistema LC</title>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Public+Sans:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@500;600&display=swap" />
  <link rel="stylesheet" href="/static/fechamento_coleta.css?v=__STATIC_VER__" />
  <style id="dynamic-page-css">@page{size:A4; margin:0;}</style>
  <script defer src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"></script>
</head>
<body>

<nav class="lc-topbar no-print">
  <div class="lc-topbar-brand">
    <img src="/static/logo-locar.png" alt="LOCAR Gestão de Resíduos" class="lc-topbar-logo" />
    <div>
      <div class="lc-topbar-title">Sistema de Relatórios · Fechamento de Coleta</div>
      <div class="lc-topbar-sub">Integrado à base operacional do Sistema LC (somente administradores)</div>
    </div>
  </div>
  <div class="lc-topbar-actions">
    <span class="lc-admin-pill">🔒 Painel Admin</span>
    <a href="/" class="lc-back-btn">← Voltar ao Mapa</a>
  </div>
</nav>

<div id="app-shell">

  <div class="source-tabs no-print" id="source-mode-tabs">
    <button type="button" class="source-tab active" data-source="sistema">
      <span class="st-title">⚡ Dados do Sistema LC</span>
      <span class="st-desc">Gera automaticamente a partir das auditorias, malhas e dados Inlog do sistema</span>
    </button>
    <button type="button" class="source-tab" data-source="arquivos">
      <span class="st-title">📁 Importar Arquivos (.html)</span>
      <span class="st-desc">Modo manual: suba arquivos HTML exportados do painel e planilhas .xlsx</span>
    </button>
    <button type="button" class="source-tab" data-source="historico">
      <span class="st-title">📊 Histórico Mensal</span>
      <span class="st-desc">Selecione a cidade, extraia meses anteriores e acompanhe o gráfico anual do PDF</span>
    </button>
  </div>

  <!-- 1. CONFIGURAÇÃO GERAL -->
  <div class="panel no-print" id="config-panel">
    <h2>1. Dados do fechamento</h2>
    <p class="hint">Escolha o tipo de relatório, o período e a identidade visual do documento.</p>

    <div class="field">
      <label>Tipo de relatório</label>
      <div class="seg-toggle" id="tipo-toggle">
        <button type="button" data-tipo="fechamento" class="active">Fechamento mensal</button>
        <button type="button" data-tipo="parcial">Parcial (01–15)</button>
        <button type="button" data-tipo="diretoria">Diretoria (12 cidades)</button>
      </div>
    </div>

    <!-- Campos do modo Sistema LC -->
    <div id="sys-config-fields" style="margin-top:14px;">
      <div class="field-row" id="sys-city-row">
        <div class="field">
          <label for="sys-cidade">Cidade / Contrato</label>
          <select id="sys-cidade"></select>
        </div>
        <div class="field">
          <label for="sys-mes">Mês / Ano de Referência</label>
          <input type="month" id="sys-mes" />
        </div>
      </div>

      <div class="field-row" id="sys-diretoria-mes-row" style="display:none;">
        <div class="field">
          <label for="sys-mes-dir">Mês / Ano de Referência (Consolidado)</label>
          <input type="month" id="sys-mes-dir" />
        </div>
        <div class="field">
          <label for="sys-operacao-dir">Operação</label>
          <select id="sys-operacao-dir">
            <option value="COLETA" selected>Coleta (Domiciliar + Manual)</option>
            <option value="DOMICILIAR">Coleta Domiciliar</option>
            <option value="MANUAL">Coleta Manual</option>
          </select>
        </div>
      </div>

      <div class="field-row" id="sys-parcial-row" style="display:none;">
        <div class="field">
          <label for="sys-dia-ini">Dia inicial (Parcial)</label>
          <input type="number" id="sys-dia-ini" min="1" max="31" value="1" />
        </div>
        <div class="field">
          <label for="sys-dia-fim">Dia final (Parcial)</label>
          <input type="number" id="sys-dia-fim" min="1" max="31" value="15" />
        </div>
      </div>

      <div class="field-row" id="sys-options-row">
        <div class="field">
          <label for="sys-operacao">Operação</label>
          <select id="sys-operacao">
            <option value="COLETA" selected>Coleta (Domiciliar + Manual)</option>
            <option value="DOMICILIAR">Coleta Domiciliar</option>
            <option value="MANUAL">Coleta Manual</option>
          </select>
        </div>
        <div class="field" id="sys-mes-ant-wrap" style="justify-content:flex-end;">
          <label class="inline-check">
            <input type="checkbox" id="sys-incluir-mes-anterior" />
            <span>Incluir página comparativa com o mês anterior</span>
          </label>
        </div>
      </div>
    </div>

    <!-- Campos do modo Arquivos -->
    <div class="field-row" id="municipio-uf-row" style="margin-top:14px; display:none;">
      <div class="field">
        <label for="f-municipio">Município</label>
        <input type="text" id="f-municipio" placeholder="Ex: Caruaru" />
      </div>
      <div class="field">
        <label for="f-uf">UF</label>
        <input type="text" id="f-uf" maxlength="2" placeholder="Ex: PE" style="text-transform:uppercase;" />
      </div>
    </div>

    <div class="field-row" style="margin-top:14px;">
      <div class="field">
        <label for="f-logo-nome">Nome da locadora (para a logo)</label>
        <select id="f-logo-nome">
          <option value="locar">Grupo Locar</option>
          <option value="none">Sem logo da locadora</option>
        </select>
      </div>
      <div class="field">
        <label for="f-logo-upload">Ou envie uma logo específica (opcional)</label>
        <input type="file" id="f-logo-upload" accept="image/*" />
      </div>
    </div>
  </div>

  <!-- 2A. PAINEL DE GERAÇÃO DIRETA PELO SISTEMA LC -->
  <div class="panel no-print" id="sistema-panel">
    <h2>2. Geração integrada (Base Sistema LC)</h2>
    <p class="hint" id="sys-panel-hint">Consolida as auditorias espaciais, séries diárias, setores diurno/noturno e frota diretamente do Sistema LC.</p>

    <div id="sys-diretoria-cidades-box" style="display:none; margin-bottom:14px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
        <span style="font-size:11px; font-weight:700; color:var(--text3); text-transform:uppercase; letter-spacing:.04em;">Cidades incluídas no Consolidado</span>
        <div style="display:flex; gap:6px;">
          <button type="button" class="btn-mini" id="sys-dir-all">Todas (12)</button>
          <button type="button" class="btn-mini" id="sys-dir-none">Limpar</button>
        </div>
      </div>
      <div id="sys-diretoria-cidades-grid" class="sys-cities-grid"></div>
    </div>

    <div id="sys-planilha-wrap" style="margin-bottom:14px;">
      <div class="drop" id="drop-planilha-sys" data-key="planilhaSys">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">📊</div>
        <div class="drop-title">Planilha de percentuais diários (.xlsx) — substituição prioritária</div>
        <div class="drop-sub" data-sub>quando enviada, os percentuais dela têm prioridade sobre a série diária do Sistema LC</div>
        <input type="file" accept=".xlsx" id="file-planilha-sys" />
      </div>
    </div>

    <div class="btn-row">
      <button class="btn btn-primary" id="btn-gerar-sistema" type="button">Gerar relatório pelo Sistema LC</button>
      <span id="btn-hint-sistema" style="font-size:11.5px; color:var(--muted);">pronto para consolidar os dados reais</span>
    </div>

    <div id="sys-progress-box" class="sys-progress-box" style="display:none;">
      <div class="sys-progress-top">
        <span id="sys-progress-msg">Iniciando...</span>
        <span id="sys-progress-pct" class="mono">0%</span>
      </div>
      <div class="sys-progress-track"><div class="sys-progress-bar" id="sys-progress-bar"></div></div>
    </div>
    <div id="log-sistema"></div>
  </div>

  <!-- 2B. PAINEL DE UPLOAD DE ARQUIVOS (.HTML / .XLSX) -->
  <div class="panel no-print" id="upload-panel" style="display:none;">
    <h2>2. Arquivos do painel</h2>
    <p class="hint">Envie o arquivo geral exportado do painel de monitoramento, ou os arquivos diurno + noturno (o geral é somado automaticamente a partir dos dois).</p>

    <div class="drop-grid">
      <div class="drop" id="drop-geral" data-key="geral">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">📦</div>
        <div class="drop-title">Geral</div>
        <div class="drop-sub" data-sub>arraste ou clique para enviar</div>
        <input type="file" accept=".html,.htm" id="file-geral" />
      </div>
      <div class="drop" id="drop-diurno" data-key="diurno">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">☀️</div>
        <div class="drop-title">Diurno</div>
        <div class="drop-sub" data-sub>arraste ou clique para enviar</div>
        <input type="file" accept=".html,.htm" id="file-diurno" />
      </div>
      <div class="drop" id="drop-noturno" data-key="noturno">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">🌙</div>
        <div class="drop-title">Noturno</div>
        <div class="drop-sub" data-sub>arraste ou clique para enviar</div>
        <input type="file" accept=".html,.htm" id="file-noturno" />
      </div>
    </div>

    <div style="margin-top:12px;">
      <div class="drop" id="drop-planilha" data-key="planilha">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">📊</div>
        <div class="drop-title">Planilha de percentuais diários (.xlsx)</div>
        <div class="drop-sub" data-sub>quando enviada, os percentuais dela têm prioridade sobre os do painel na média diária, na taxa geral e na projeção</div>
        <input type="file" accept=".xlsx" id="file-planilha" />
      </div>
    </div>

    <div id="wrap-mesanterior" style="margin-top:12px;">
      <div class="drop" id="drop-mesanterior" data-key="mesAnterior">
        <div class="drop-optional">opcional</div>
        <div class="drop-icon">🗓️</div>
        <div class="drop-title">Arquivo "geral" do mês anterior</div>
        <div class="drop-sub" data-sub>envie para incluir uma página de comparativo mensal (mês atual vs. mês anterior)</div>
        <input type="file" accept=".html,.htm" id="file-mesanterior" />
      </div>
    </div>

    <div class="checkfields">
      <div class="field">
        <label for="f-setores-diurno">Conferência — setores diurno (opcional)</label>
        <input type="number" id="f-setores-diurno" placeholder="Ex: 35" />
      </div>
      <div class="field">
        <label for="f-setores-noturno">Conferência — setores noturno (opcional)</label>
        <input type="number" id="f-setores-noturno" placeholder="Ex: 21" />
      </div>
    </div>

    <div class="btn-row">
      <button class="btn btn-primary" id="btn-gerar" disabled>Gerar relatório</button>
      <span id="btn-hint" style="font-size:11.5px; color:var(--muted);">envie ao menos o arquivo geral</span>
    </div>

    <div id="log"></div>
    <div id="check-result"></div>
  </div>

  <!-- 2C. DIRETORIA POR ARQUIVOS -->
  <div class="panel no-print" id="diretoria-panel" style="display:none;">
    <h2>2. Arquivos por município (relatório consolidado)</h2>
    <p class="hint">Preencha nome e UF de cada município e envie o arquivo "geral" exportado do painel. Diurno/noturno são opcionais (usados na página de turnos). Pelo menos 2 municípios são necessários.</p>
    <div id="diretoria-blocks"></div>
    <div class="btn-row" style="margin-top:14px;">
      <button class="btn btn-primary" id="btn-gerar-diretoria" disabled>Gerar relatório consolidado</button>
      <span id="btn-hint-diretoria" style="font-size:11.5px; color:var(--muted);">preencha município/UF e envie o arquivo geral de ao menos 2 cidades</span>
    </div>
    <div id="log-diretoria"></div>
  </div>

  <!-- 3. ABA DEDICADA: HISTÓRICO MENSAL (COMPARAÇÃO ANUAL) -->
  <div class="panel no-print" id="historico-panel" style="display:none;">
    <div class="hist-header-row">
      <div>
        <h2>📊 Histórico Mensal · Comparativo Anual</h2>
        <p class="hint" style="margin-bottom:0;">Selecione a cidade e o ano para visualizar o gráfico anual, extrair meses anteriores diretamente da Inlog / Sistema LC ou editar valores manualmente. Todo relatório de Fechamento Mensal gerado salva automaticamente o percentual do mês neste histórico para o PDF.</p>
      </div>
    </div>

    <div class="field-row hist-filter-row" style="margin-top:16px;">
      <div class="field">
        <label for="hist-cidade">Cidade / Contrato</label>
        <select id="hist-cidade"></select>
      </div>
      <div class="field">
        <label for="f-historico-ano">Ano de Referência</label>
        <input type="number" id="f-historico-ano" min="2020" max="2100" />
      </div>
      <div class="field">
        <label for="hist-operacao">Operação (Extração)</label>
        <select id="hist-operacao">
          <option value="COLETA" selected>Coleta (Domiciliar + Manual)</option>
          <option value="DOMICILIAR">Coleta Domiciliar</option>
          <option value="MANUAL">Coleta Manual</option>
        </select>
      </div>
    </div>

    <!-- Barra de extração automática da Inlog / Sistema LC -->
    <div class="hist-extract-box">
      <div class="hist-extract-info">
        <div class="hist-extract-title">⚡ Extração automática de meses anteriores (Inlog / Sistema LC)</div>
        <div class="hist-extract-sub">Calcula a taxa geral de coleta de cada mês anterior usando os dados oficiais do sistema e salva automaticamente no servidor para compor o gráfico do PDF.</div>
      </div>
      <div class="hist-extract-actions">
        <button class="btn btn-primary" id="btn-hist-extrair-faltantes" type="button">Extrair meses anteriores faltantes</button>
        <button class="btn btn-secondary" id="btn-hist-reextrair-todos" type="button" title="Recalcula e atualiza todos os meses até o mês atual">↻ Reextrair todos</button>
      </div>
    </div>

    <div id="hist-progress-box" class="sys-progress-box" style="display:none;">
      <div class="sys-progress-top">
        <span id="hist-progress-msg">Preparando extração...</span>
        <span id="hist-progress-pct" class="mono">0%</span>
      </div>
      <div class="sys-progress-track"><div class="sys-progress-bar" id="hist-progress-bar"></div></div>
    </div>
    <div id="log-historico"></div>

    <!-- Preview ao vivo do gráfico anual do PDF -->
    <div class="hist-chart-card">
      <div class="hist-chart-head">
        <div>
          <div class="hist-chart-title" id="hist-chart-title">Taxa geral de coleta por mês</div>
          <div class="hist-chart-sub">Pré-visualização exata do gráfico "Comparativo mensal" incluído no PDF</div>
        </div>
        <div class="hist-chart-summary mono" id="hist-chart-summary"></div>
      </div>
      <div id="hist-chart-preview"></div>
    </div>

    <!-- Grade editável dos 12 meses com extração individual -->
    <div style="margin-top:16px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:8px;">
        <span style="font-size:11.5px; font-weight:700; color:var(--text3); text-transform:uppercase; letter-spacing:.04em;">Valores mensais salvos (%) — clique em ↻ para extrair um mês específico</span>
        <span id="historico-hint" style="font-size:12px; font-weight:600; color:var(--green);"></span>
      </div>
      <div id="historico-months-grid" class="hist-months-grid"></div>
    </div>

    <div class="btn-row" style="margin-top:16px; justify-content:space-between;">
      <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
        <button class="btn btn-primary" id="btn-historico-salvar" type="button">Salvar alterações manuais</button>
      </div>
      <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
        <button class="btn btn-secondary" id="btn-historico-export" type="button" style="font-size:11.5px; padding:7px 14px;">Exportar backup (.json)</button>
        <button class="btn btn-secondary" id="btn-historico-import" type="button" style="font-size:11.5px; padding:7px 14px;">Importar backup (.json)</button>
        <input type="file" accept=".json" id="file-historico-import" style="display:none;" />
      </div>
    </div>
  </div>

  <!-- PREVIEW E PDF -->
  <div id="report-wrap">
    <div class="panel no-print" style="display:flex; flex-direction:row; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
      <div>
        <h2 style="margin:0;">Relatório gerado</h2>
        <p class="hint" style="margin:4px 0 0;">Confira as páginas abaixo. Use "Baixar PDF" para exportar (imprimir em PDF pelo navegador).</p>
      </div>
      <div class="btn-row" style="margin:0;">
        <button class="btn btn-secondary" id="btn-novo" type="button">Começar de novo</button>
        <button class="btn btn-primary" id="btn-pdf" type="button">Baixar PDF</button>
      </div>
    </div>
    <div id="pages"></div>
  </div>

</div>

<script src="/static/fechamento_coleta.js?v=__STATIC_VER__"></script>
</body>
</html>
"""


def render_page(static_ver: str) -> bytes:
    """Renderiza o HTML principal do módulo Fechamento de Coleta."""
    return FECHAMENTO_HTML.replace("__STATIC_VER__", str(static_ver or "1")).encode("utf-8")
