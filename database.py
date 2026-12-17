"""
Módulo de Banco de Dados SQLite Otimizado (database.py)
Desenvolvido para sitemaLCv1 - Locar Saneamento Ambiental.

Gerencia o banco local locar.db com modo WAL para alta performance,
persistência das malhas viárias editáveis (QGIS Web) e cache/histórico completo
dos 10 endpoints da API oficial Inlog (Inlog.Integration.Coleta.Api).
"""

import os
import shutil
import sqlite3
import json
import math
import re
import threading
from datetime import datetime, date
from typing import Dict, List, Optional, Any

try:
    import psycopg
except ImportError:
    psycopg = None

try:
    from psycopg_pool import ConnectionPool
except ImportError:
    ConnectionPool = None

_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_SEED_DB_PATH = os.path.join(_BASE_DIR, "locar.db")

DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
IS_POSTGRES = DATABASE_URL.lower().startswith(("postgres://", "postgresql://"))
_PG_POOL = None
_PG_POOL_LOCK = threading.Lock()


def _resolver_db_path() -> str:
    """Resolve o caminho do banco SQLite (suporta Railway Volume e DATABASE_PATH)."""
    if IS_POSTGRES:
        return "postgresql"
    env_db = os.getenv("DATABASE_PATH", "").strip()
    vol_dir = os.getenv("RAILWAY_VOLUME_MOUNT_PATH", "").strip()
    if env_db:
        alvo = os.path.abspath(env_db)
    elif vol_dir:
        alvo = os.path.join(os.path.abspath(vol_dir), "locar.db")
    else:
        return _SEED_DB_PATH

    parent = os.path.dirname(alvo)
    if parent:
        os.makedirs(parent, exist_ok=True)
    if not os.path.exists(alvo) and os.path.exists(_SEED_DB_PATH) and os.path.abspath(_SEED_DB_PATH) != alvo:
        try:
            shutil.copy2(_SEED_DB_PATH, alvo)
            print(f"[DB] Banco inicial copiado para volume persistente: {alvo}")
        except Exception as e:
            print(f"[DB] Aviso ao copiar seed para volume ({alvo}): {e}")
    return alvo


class _NoopLock:
    """Lock no-op para PostgreSQL (que já possui MVCC nativo sem travar escritas globais)."""
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        return False


DB_PATH = _resolver_db_path()
_write_lock = _NoopLock() if IS_POSTGRES else threading.RLock()


def _normalize_pg_val(val: Any) -> Any:
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(val, date):
        return val.strftime("%Y-%m-%d")
    if isinstance(val, memoryview):
        return bytes(val)
    return val


class _PgRow:
    """Row compatível com sqlite3.Row (suporta row['col'], row[0], dict(row), dict(fetchall()))."""
    __slots__ = ("_cols", "_vals", "_map")

    def __init__(self, cols, vals):
        self._cols = tuple(cols)
        norm_vals = tuple(_normalize_pg_val(v) for v in vals)
        self._vals = norm_vals
        self._map = dict(zip(self._cols, norm_vals))

    def keys(self):
        return list(self._cols)

    def __len__(self):
        return len(self._vals)

    def __iter__(self):
        return iter(self._vals)

    def __getitem__(self, key):
        if isinstance(key, (int, slice)):
            return self._vals[key]
        return self._map[key]

    def get(self, key, default=None):
        return self._map.get(key, default)


def _translate_sql_for_pg(sql: str):
    """Traduz placeholders '?' e pequenos dialetos SQLite para PostgreSQL."""
    out = []
    in_single = False
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch == "'":
            out.append(ch)
            if in_single and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            in_single = not in_single
        elif ch == "?" and not in_single:
            out.append("%s")
        else:
            out.append(ch)
        i += 1

    pg_sql = "".join(out).strip()
    if re.match(r"^INSERT\s+OR\s+IGNORE\s+INTO\b", pg_sql, flags=re.IGNORECASE):
        pg_sql = re.sub(r"^INSERT\s+OR\s+IGNORE\s+INTO\b", "INSERT INTO", pg_sql, count=1, flags=re.IGNORECASE)
        if "ON CONFLICT" not in pg_sql.upper():
            pg_sql = pg_sql.rstrip(";") + " ON CONFLICT DO NOTHING"

    has_returning = False
    m_ins = re.match(r"^INSERT\s+INTO\s+([a-zA-Z0-9_]+)\b", pg_sql, flags=re.IGNORECASE)
    if m_ins:
        tbl = m_ins.group(1).lower()
        if tbl in ("segmentos_viarios", "auditorias", "inlog_alarmes", "inlog_falhas", "inlog_sync_logs", "segmentos_viarios_legado"):
            if "RETURNING" not in pg_sql.upper() and "ON CONFLICT DO NOTHING" not in pg_sql.upper():
                pg_sql = pg_sql.rstrip(";") + " RETURNING id"
                has_returning = True
    return pg_sql, has_returning


class _PgCursor:
    def __init__(self, raw_cur):
        self._cur = raw_cur
        self.lastrowid = None
        self.rowcount = 0

    def _wrap_row(self, row):
        if row is None or not self._cur.description:
            return row
        cols = [d.name for d in self._cur.description]
        return _PgRow(cols, row)

    def execute(self, sql: str, params: Any = ()):
        pg_sql, has_returning = _translate_sql_for_pg(sql)
        self._cur.execute(pg_sql, params or ())
        self.rowcount = self._cur.rowcount
        if has_returning and self._cur.description:
            r = self._cur.fetchone()
            self.lastrowid = r[0] if r else None
        return self

    def executemany(self, sql: str, seq_of_params):
        rows = list(seq_of_params)
        if not rows:
            self.rowcount = 0
            return self
        pg_sql, _ = _translate_sql_for_pg(sql)
        # Remove RETURNING em executemany em lote
        pg_sql = re.sub(r"\s+RETURNING\s+id\s*$", "", pg_sql, flags=re.IGNORECASE).strip().rstrip(";")

        # Acelera inserções em lote (segmentos_viarios, auditoria_detalhes, inlog_historico_gps)
        # usando multi-row VALUES (...), (...), ... quando não há ON CONFLICT ... DO UPDATE.
        if len(rows) > 1 and "DO UPDATE" not in pg_sql.upper():
            m = re.match(
                r"^(\s*INSERT\s+INTO\s+[\s\S]+?\bVALUES\s*)\(([^()]+)\)(\s*(?:ON\s+CONFLICT[\s\S]*)?)$",
                pg_sql,
                flags=re.IGNORECASE, 
            )
            if m:
                prefix, row_tpl, suffix = m.group(1), m.group(2), m.group(3)
                n_ph = row_tpl.count("%s")
                if n_ph > 0 and len(rows[0]) == n_ph:
                    chunk_size = 500
                    total_rc = 0
                    single_group = f"({row_tpl})"
                    for i in range(0, len(rows), chunk_size):
                        chunk = rows[i:i + chunk_size]
                        multi_sql = prefix + ",".join([single_group] * len(chunk)) + suffix
                        flat_params = []
                        for r in chunk:
                            flat_params.extend(r)
                        self._cur.execute(multi_sql, flat_params)
                        if self._cur.rowcount and self._cur.rowcount > 0:
                            total_rc += self._cur.rowcount
                    self.rowcount = total_rc
                    return self

        self._cur.executemany(pg_sql, rows)
        self.rowcount = self._cur.rowcount
        return self

    def fetchone(self):
        return self._wrap_row(self._cur.fetchone())

    def fetchall(self):
        rows = self._cur.fetchall()
        if not rows or not self._cur.description:
            return rows
        cols = [d.name for d in self._cur.description]
        return [_PgRow(cols, r) for r in rows]

    def close(self):
        self._cur.close()


class _PgConnection:
    """Wrapper sobre psycopg.Connection compatível com a API do sqlite3.Connection."""
    def __init__(self, raw_conn, pool=None):
        self._conn = raw_conn
        self._pool = pool
        self._closed = False

    def cursor(self) -> _PgCursor:
        return _PgCursor(self._conn.cursor())

    def execute(self, sql: str, params: Any = ()) -> _PgCursor:
        cur = self.cursor()
        cur.execute(sql, params)
        return cur

    def executemany(self, sql: str, seq_of_params) -> _PgCursor:
        cur = self.cursor()
        cur.executemany(sql, seq_of_params)
        return cur

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            if not self._conn.autocommit:
                self._conn.commit()
        except Exception:
            try:
                self._conn.rollback()
            except Exception:
                pass
        if self._pool is not None:
            try:
                self._pool.putconn(self._conn)
            except Exception:
                pass
        else:
            try:
                self._conn.close()
            except Exception:
                pass

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if exc_type is not None:
            try:
                self._conn.rollback()
            except Exception:
                pass
        else:
            self._conn.commit()
        return False


def _get_pg_pool():
    global _PG_POOL
    if _PG_POOL is not None:
        return _PG_POOL
    if psycopg is None:
        raise RuntimeError("DATABASE_URL aponta para PostgreSQL, mas 'psycopg' não está instalado.")
    with _PG_POOL_LOCK:
        if _PG_POOL is None and ConnectionPool is not None:
            _PG_POOL = ConnectionPool(DATABASE_URL, min_size=1, max_size=32, timeout=30.0, open=True)
    return _PG_POOL


_DISK_CLEANUP_LOCK = threading.Lock()
_SYNC_LOG_COUNTER = 0


def eh_erro_disco_cheio(exc: Any) -> bool:
    """Detecta erros de disco cheio no PostgreSQL (DiskFull / No space left on device) ou SQLite."""
    msg = str(exc or "").lower()
    return (
        "no space left on device" in msg
        or "could not extend file" in msg
        or "diskfull" in msg
        or "database or disk is full" in msg
        or "disk full" in msg
    )


def liberar_espaco_emergencia_db(agressivo: bool = False) -> None:
    """
    Libera espaço imediato em disco no PostgreSQL (Railway) truncando tabelas de histórico
    e detalhes de auditoria (que não precisam ficar salvas em disco para a planilha Excel),
    mantendo intactas as malhas viárias e contratos das cidades.
    """
    with _DISK_CLEANUP_LOCK:
        if IS_POSTGRES:
            conn = None
            try:
                conn = get_connection()
                with conn:
                    cur = conn.cursor()
                    cur.execute(
                        """
                        TRUNCATE TABLE
                            auditoria_detalhes,
                            auditorias,
                            inlog_historico_gps,
                            inlog_gps_janelas,
                            inlog_relatorios_diarios,
                            inlog_sync_logs,
                            segmentos_viarios_legado,
                            auditorias_periodo_cache
                        RESTART IDENTITY CASCADE
                        """
                    )
                    cur.execute("DROP INDEX IF EXISTS idx_det_status")
                    cur.execute("DROP INDEX IF EXISTS idx_gps_placa_data")
                    cur.execute("DROP INDEX IF EXISTS idx_gps_data")
                    if agressivo:
                        cur.execute(
                            """
                            TRUNCATE TABLE
                                inlog_telemetria,
                                inlog_alarmes,
                                inlog_falhas,
                                painel_tempos_dia_cache
                            RESTART IDENTITY
                            """
                        )
                print(f"[DB] Espaço em disco liberado no PostgreSQL (agressivo={agressivo}).")
            except Exception as e:
                print(f"[DB] Aviso ao truncar tabelas históricas para liberar espaço: {e}")
            finally:
                if conn is not None:
                    conn.close()
        else:
            conn = None
            try:
                conn = get_connection()
                with conn:
                    conn.execute("DELETE FROM auditorias_periodo_cache")
                    conn.execute("DELETE FROM auditorias WHERE COALESCE(pct_cobertura, 0) <= 0")
            except Exception:
                pass
            finally:
                if conn is not None:
                    conn.close()


def get_connection():
    """Cria conexão com SQLite (local) ou PostgreSQL (Railway DATABASE_URL)."""
    if IS_POSTGRES:
        pool = _get_pg_pool()
        if pool is not None:
            raw_conn = pool.getconn()
            return _PgConnection(raw_conn, pool=pool)
        raw_conn = psycopg.connect(DATABASE_URL)
        return _PgConnection(raw_conn, pool=None)

    db_file = _resolver_db_path()
    conn = sqlite3.connect(db_file, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.execute("PRAGMA busy_timeout = 15000;")
    conn.execute("PRAGMA cache_size = -64000;")  # 64MB cache em RAM
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db():
    """Cria as tabelas, colunas de migração e índices se não existirem (SQLite e PostgreSQL)."""
    if IS_POSTGRES:
        # Caso o volume do PostgreSQL já inicie lotado (ex.: >1GB em inlog_historico_gps),
        # libera espaço imediatamente via TRUNCATE antes de rodar DDL/migrações.
        try:
            liberar_espaco_emergencia_db(agressivo=False)
        except Exception:
            pass

    conn = get_connection()
    try:
        with conn:
            ddl_script = """
            CREATE TABLE IF NOT EXISTS contratos (
                id TEXT PRIMARY KEY,
                nome TEXT NOT NULL,
                centro_lat REAL,
                centro_lon REAL,
                zoom_padrao REAL DEFAULT 12
            );

            CREATE TABLE IF NOT EXISTS segmentos_viarios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                contrato_id TEXT NOT NULL,
                fid INTEGER,
                nome_rua TEXT,
                setor TEXT,
                extensao_m REAL,
                geom_json TEXT NOT NULL,
                tipo TEXT DEFAULT 'COLETA',
                is_manual INTEGER DEFAULT 0,
                is_priority INTEGER DEFAULT 0,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (contrato_id) REFERENCES contratos(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_seg_contrato ON segmentos_viarios(contrato_id);
            CREATE INDEX IF NOT EXISTS idx_seg_setor ON segmentos_viarios(contrato_id, setor);

            CREATE TABLE IF NOT EXISTS auditorias (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                contrato_id TEXT NOT NULL,
                data_iso TEXT NOT NULL,
                turno TEXT DEFAULT 'DIURNO',
                pct_cobertura REAL,
                km_total REAL,
                km_coletado REAL,
                km_omissao REAL,
                total_vias INTEGER,
                vias_omissao INTEGER,
                placas_ativas_json TEXT,
                criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(contrato_id, data_iso, turno)
            );
            CREATE INDEX IF NOT EXISTS idx_audit_contrato_data ON auditorias(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS auditoria_detalhes (
                auditoria_id INTEGER NOT NULL,
                segmento_id INTEGER NOT NULL,
                status TEXT NOT NULL, -- 'collected', 'not_collected', 'possible_gps_gap', 'possible_manual'
                placas_responsaveis TEXT,
                PRIMARY KEY (auditoria_id, segmento_id),
                FOREIGN KEY (auditoria_id) REFERENCES auditorias(id) ON DELETE CASCADE,
                FOREIGN KEY (segmento_id) REFERENCES segmentos_viarios(id) ON DELETE CASCADE
            );

            -- ================================================================
            -- TABELAS DE INTEGRAÇÃO INLOG (10 ENDPOINTS + LOGS)
            -- ================================================================
            CREATE TABLE IF NOT EXISTS inlog_veiculos (
                placa TEXT PRIMARY KEY,
                identificador TEXT,
                tipo TEXT,
                numero_serie_rastreador TEXT,
                modelo TEXT,
                chassi TEXT,
                ano TEXT,
                fabricante TEXT,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS inlog_veiculos_tempo_real (
                placa TEXT PRIMARY KEY,
                identificador TEXT,
                tipo_veiculo TEXT,
                descricao_veiculo TEXT,
                matricula_motorista TEXT,
                numero_serie_rastreador TEXT,
                status_conexao_avl TEXT,
                status_ignicao TEXT,
                data_hora_atualizacao TEXT,
                velocidade REAL,
                sensor1 TEXT,
                sensor2 TEXT,
                sensor3 TEXT,
                latitude REAL,
                longitude REAL,
                operacoes_json TEXT,
                grupos_controle_json TEXT,
                contrato_id TEXT,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_vtr_contrato ON inlog_veiculos_tempo_real(contrato_id);

            CREATE TABLE IF NOT EXISTS inlog_setores (
                identificador TEXT PRIMARY KEY,
                descricao TEXT,
                apelido TEXT,
                tipo TEXT,
                grupo_setor TEXT,
                operacao TEXT,
                macro_setor TEXT,
                contrato_id TEXT,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_iset_contrato ON inlog_setores(contrato_id);

            CREATE TABLE IF NOT EXISTS inlog_setores_tempo_real (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                macro_setor TEXT,
                setor TEXT,
                identificador_veiculo TEXT,
                placa_veiculo TEXT,
                percentual_conclusao REAL,
                percentual_ocupacao REAL,
                data_hora_inicio TEXT,
                controle TEXT,
                turno TEXT,
                status_atividade TEXT,
                situacao TEXT,
                logradouro TEXT,
                motorista TEXT,
                velocidade REAL,
                status_ignicao TEXT,
                contrato_id TEXT,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(macro_setor, setor, turno)
            );
            CREATE INDEX IF NOT EXISTS idx_istr_contrato ON inlog_setores_tempo_real(contrato_id);

            CREATE TABLE IF NOT EXISTS inlog_motoristas (
                matricula TEXT PRIMARY KEY,
                nome TEXT,
                atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS inlog_historico_gps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                placa TEXT NOT NULL,
                identificador TEXT,
                data_iso TEXT NOT NULL,
                data_hora TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                velocidade REAL DEFAULT 0,
                hodometro REAL DEFAULT 0,
                horimetro REAL DEFAULT 0,
                consumo REAL DEFAULT 0,
                operacao TEXT,
                motorista TEXT,
                matricula_motorista TEXT,
                unidade TEXT,
                UNIQUE(placa, data_hora)
            );

            CREATE TABLE IF NOT EXISTS inlog_relatorios_diarios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                data_iso TEXT NOT NULL,
                data_execucao TEXT,
                grupo_controle TEXT,
                operacao TEXT,
                macro_setor TEXT,
                setor TEXT,
                veiculo TEXT,
                placa TEXT,
                controle TEXT,
                macros_json TEXT,
                peso_total_kg REAL DEFAULT 0,
                tickets_json TEXT,
                contrato_id TEXT,
                UNIQUE(data_iso, placa, controle, setor)
            );
            CREATE INDEX IF NOT EXISTS idx_ird_contrato_data ON inlog_relatorios_diarios(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS inlog_alarmes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                data_iso TEXT NOT NULL,
                placa TEXT,
                identificador TEXT,
                tipo TEXT,
                descricao TEXT,
                codigo_alarme TEXT,
                motorista TEXT,
                matricula_motorista TEXT,
                unidade TEXT,
                operacao TEXT,
                data_hora_inicio TEXT,
                data_hora_fim TEXT,
                duracao TEXT,
                latitude REAL,
                longitude REAL,
                status TEXT,
                informacao TEXT,
                contrato_id TEXT,
                UNIQUE(placa, codigo_alarme, data_hora_inicio)
            );
            CREATE INDEX IF NOT EXISTS idx_ialarm_contrato_data ON inlog_alarmes(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS inlog_falhas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                data_iso TEXT NOT NULL,
                placa TEXT,
                identificador TEXT,
                tipo TEXT,
                descricao TEXT,
                codigo_falha TEXT,
                motorista TEXT,
                matricula_motorista TEXT,
                unidade TEXT,
                operacao TEXT,
                data_hora_inicio TEXT,
                data_hora_fim TEXT,
                duracao TEXT,
                latitude REAL,
                longitude REAL,
                codigo_falha_modulo TEXT,
                descricao_falha_modulo TEXT,
                hodometro REAL,
                horimetro REAL,
                contrato_id TEXT,
                UNIQUE(placa, codigo_falha, data_hora_inicio)
            );
            CREATE INDEX IF NOT EXISTS idx_ifalha_contrato_data ON inlog_falhas(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS inlog_telemetria (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                data_iso TEXT NOT NULL,
                placa TEXT NOT NULL,
                identificador TEXT,
                data_hora TEXT NOT NULL,
                tempo_movimento REAL,
                tempo_em_faixa_verde REAL,
                tempo_disponivel_faixa_verde REAL,
                tempo_total_agrupador REAL,
                extras_json TEXT,
                UNIQUE(placa, data_hora)
            );
            CREATE INDEX IF NOT EXISTS idx_itel_placa_data ON inlog_telemetria(placa, data_iso);
            CREATE INDEX IF NOT EXISTS idx_itel_data ON inlog_telemetria(data_iso);

            CREATE TABLE IF NOT EXISTS inlog_sync_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                endpoint TEXT NOT NULL,
                parametros TEXT,
                status_http INTEGER,
                sucesso INTEGER,
                qtd_registros INTEGER,
                duracao_ms INTEGER,
                mensagem TEXT
            );

            CREATE TABLE IF NOT EXISTS projetos_malha (
                contrato_id TEXT PRIMARY KEY,
                malha_arquivo TEXT,
                malha_mtime DOUBLE PRECISION,
                rotas_dir TEXT,
                rotas_mtime DOUBLE PRECISION,
                n_rotas INTEGER,
                n_segmentos INTEGER,
                km_total REAL,
                n_prioritarias INTEGER,
                n_preservados INTEGER,
                construido_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS segmentos_viarios_legado (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                id_original INTEGER,
                contrato_id TEXT,
                fid INTEGER,
                nome_rua TEXT,
                setor TEXT,
                extensao_m REAL,
                geom_json TEXT,
                tipo TEXT,
                is_manual INTEGER,
                is_priority INTEGER,
                atualizado_em TIMESTAMP,
                arquivado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS links_snapshot (
                id TEXT PRIMARY KEY,
                chave_params TEXT NOT NULL,
                contrato_id TEXT NOT NULL,
                data_iso TEXT NOT NULL,
                periodo TEXT NOT NULL DEFAULT 'diario',
                parametros_json TEXT NOT NULL,
                payload_gzip BLOB NOT NULL,
                csv_gzip BLOB,
                csv_filename TEXT,
                sha256 TEXT NOT NULL,
                tamanho_raw INTEGER DEFAULT 0,
                tamanho_gzip INTEGER DEFAULT 0,
                janela_fechada INTEGER DEFAULT 0,
                criado_em TEXT NOT NULL,
                atualizado_em TEXT NOT NULL,
                expira_em TEXT,
                revogado INTEGER DEFAULT 0,
                acessos INTEGER DEFAULT 0,
                ultimo_acesso TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_snap_chave ON links_snapshot(chave_params);
            CREATE INDEX IF NOT EXISTS idx_snap_contrato ON links_snapshot(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS solicitacoes_correcao_rotas (
                id TEXT PRIMARY KEY,
                protocolo TEXT NOT NULL,
                contrato_id TEXT NOT NULL,
                contrato_nome TEXT NOT NULL,
                snapshot_id TEXT,
                periodo TEXT DEFAULT 'diario',
                data_ref TEXT,
                solicitante TEXT NOT NULL,
                observacoes_gerais TEXT,
                qtd_alteracoes INTEGER DEFAULT 0,
                qtd_setores INTEGER DEFAULT 0,
                setores_json TEXT,
                pedidos_json TEXT NOT NULL,
                geojson_gzip BLOB,
                pdf_gzip BLOB,
                pdf_filename TEXT,
                tamanho_pdf INTEGER DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'PENDENTE',
                notas_analise TEXT DEFAULT '',
                criado_em TEXT NOT NULL,
                atualizado_em TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sol_rotas_status ON solicitacoes_correcao_rotas(status, criado_em);
            CREATE INDEX IF NOT EXISTS idx_sol_rotas_contrato ON solicitacoes_correcao_rotas(contrato_id, criado_em);

            CREATE TABLE IF NOT EXISTS engine_meta (
                chave TEXT PRIMARY KEY,
                valor TEXT
            );

            CREATE TABLE IF NOT EXISTS inlog_gps_janelas (
                placa TEXT NOT NULL,
                data_iso TEXT NOT NULL,
                fetch_ate TEXT NOT NULL,
                PRIMARY KEY (placa, data_iso)
            );

            CREATE TABLE IF NOT EXISTS auditorias_periodo_cache (
                chave TEXT PRIMARY KEY,
                criado_em TEXT,
                payload_json TEXT
            );

            CREATE TABLE IF NOT EXISTS painel_tempos_dia_cache (
                chave TEXT PRIMARY KEY,
                contrato_id TEXT NOT NULL,
                data_iso TEXT NOT NULL,
                janela_fechada INTEGER DEFAULT 0,
                criado_em TEXT NOT NULL,
                payload_gzip BLOB NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_pt_dia_contrato ON painel_tempos_dia_cache(contrato_id, data_iso);

            CREATE TABLE IF NOT EXISTS cidades_geofences (
                contrato_id TEXT PRIMARY KEY,
                garagens_json TEXT,
                aterros_json TEXT,
                atualizado_em TEXT
            );

            CREATE TABLE IF NOT EXISTS fechamento_historico_mensal (
                contrato_key TEXT NOT NULL,
                ano INTEGER NOT NULL,
                mes INTEGER NOT NULL,
                pct REAL NOT NULL,
                atualizado_em TEXT,
                PRIMARY KEY (contrato_key, ano, mes)
            );

            CREATE TABLE IF NOT EXISTS vistorias_lotes (
                id TEXT PRIMARY KEY,
                origem TEXT NOT NULL,
                nome_arquivo TEXT NOT NULL,
                filiais_json TEXT,
                data_min TEXT,
                data_max TEXT,
                qtd_lidos INTEGER DEFAULT 0,
                qtd_novos INTEGER DEFAULT 0,
                qtd_atualizados INTEGER DEFAULT 0,
                criado_em TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS vistorias_registros (
                recno_id TEXT PRIMARY KEY,
                lote_id TEXT,
                data_iso TEXT NOT NULL,
                hora TEXT NOT NULL,
                vistoria_dt TEXT NOT NULL,
                turno_estimado TEXT NOT NULL,
                placa TEXT NOT NULL,
                ordem TEXT,
                filial_codigo TEXT NOT NULL,
                contrato_id TEXT,
                responsavel TEXT,
                protheus TEXT,
                visto TEXT,
                nao_conformidades_raw TEXT,
                itens_nc_json TEXT,
                qtd_nc INTEGER DEFAULT 0,
                gravidade_max TEXT DEFAULT 'NENHUMA',
                obsv_raw TEXT,
                auditor_usuario TEXT,
                auditoria_dt TEXT,
                auditoria_parecer TEXT,
                tem_problema_obs INTEGER DEFAULT 0,
                tem_problema INTEGER DEFAULT 0,
                anomalia_massa INTEGER DEFAULT 0,
                atualizado_em TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_vist_filial_data ON vistorias_registros(filial_codigo, data_iso);
            CREATE INDEX IF NOT EXISTS idx_vist_contrato_data ON vistorias_registros(contrato_id, data_iso);
            CREATE INDEX IF NOT EXISTS idx_vist_placa_data ON vistorias_registros(placa, data_iso);

            CREATE TABLE IF NOT EXISTS vistorias_agendamentos (
                chave TEXT PRIMARY KEY,
                placa TEXT NOT NULL,
                agenda_iso TEXT,
                etapa_codigo TEXT,
                etapa_descricao TEXT,
                filial_codigo TEXT NOT NULL,
                contrato_id TEXT,
                ordem TEXT,
                data_registro_iso TEXT,
                atualizado_em TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_vag_filial ON vistorias_agendamentos(filial_codigo);
            CREATE INDEX IF NOT EXISTS idx_vag_placa ON vistorias_agendamentos(placa);

            CREATE TABLE IF NOT EXISTS vistorias_saidas_manuais (
                chave TEXT PRIMARY KEY,
                filial_codigo TEXT NOT NULL,
                contrato_id TEXT,
                data_iso TEXT NOT NULL,
                placa TEXT NOT NULL,
                turno TEXT NOT NULL,
                saida_dt TEXT,
                chegada_dt TEXT,
                motorista TEXT,
                setor_rota TEXT,
                origem TEXT DEFAULT 'PORTARIA_CSV',
                criado_em TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_vsm_filial_data ON vistorias_saidas_manuais(filial_codigo, data_iso);

            CREATE TABLE IF NOT EXISTS vistorias_tratativas (
                recno_id TEXT PRIMARY KEY,
                placa TEXT,
                filial_codigo TEXT,
                status_interno TEXT NOT NULL DEFAULT 'PENDENTE',
                os_interna TEXT,
                responsavel_tratativa TEXT,
                observacao_gestor TEXT,
                atualizado_em TEXT NOT NULL
            );
        """

            cur = conn.cursor()
            if IS_POSTGRES:
                ddl_pg = ddl_script.replace("INTEGER PRIMARY KEY AUTOINCREMENT", "SERIAL PRIMARY KEY")
                ddl_pg = re.sub(r"\bBLOB\b", "BYTEA", ddl_pg)
                for stmt in ddl_pg.split(";"):
                    s = stmt.strip()
                    if s:
                        cur.execute(s)
            else:
                conn.executescript(ddl_script)

            # Migração segura de colunas extras em segmentos_viarios (caso banco antigo)
            migracoes = [
                ("tipo", "TEXT DEFAULT 'COLETA'"),
                ("is_manual", "INTEGER DEFAULT 0"),
                ("is_priority", "INTEGER DEFAULT 0"),
                ("atualizado_em", "TIMESTAMP"),
                ("edge_key", "TEXT"),
                ("setores_json", "TEXT"),
                ("origem", "TEXT DEFAULT 'LEGADO'"),
                ("bairro", "TEXT"),
            ]
            if IS_POSTGRES:
                for col_name, col_def in migracoes:
                    cur.execute(f"ALTER TABLE segmentos_viarios ADD COLUMN IF NOT EXISTS {col_name} {col_def}")
                # Garante precisão de 64 bits (float8) nas assinaturas CRC32/tamanho de projetos_malha.
                # Em PostgreSQL, REAL é float4 (24 bits) e truncava CRC32 de 32 bits, disparando
                # reconstrução completa de todas as 12 cidades em todo deploy/requisição.
                try:
                    cur.execute("ALTER TABLE projetos_malha ALTER COLUMN malha_mtime TYPE DOUBLE PRECISION")
                    cur.execute("ALTER TABLE projetos_malha ALTER COLUMN rotas_mtime TYPE DOUBLE PRECISION")
                except Exception:
                    pass
            else:
                cur.execute("PRAGMA table_info(segmentos_viarios)")
                colunas_existentes = {row["name"] for row in cur.fetchall()}
                for col_name, col_def in migracoes:
                    if col_name not in colunas_existentes:
                        cur.execute(f"ALTER TABLE segmentos_viarios ADD COLUMN {col_name} {col_def}")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_seg_edge_key ON segmentos_viarios(contrato_id, edge_key)")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_det_segmento ON auditoria_detalhes(segmento_id)")

            # Popula contratos padrão com ON CONFLICT DO NOTHING (padrão SQLite + PostgreSQL)
            contratos_iniciais = [
                ("jaboatao", "Jaboatão dos Guararapes", -8.1930, -34.9364, 12),
                ("cabo", "Cabo de Santo Agostinho", -8.2833, -35.0333, 12),
                ("olinda", "Olinda", -7.9986, -34.8459, 13),
                ("paulista", "Paulista", -7.9408, -34.8728, 12.5),
                ("caruaru", "Caruaru", -8.2838, -35.9761, 12),
                ("cuiaba", "Cuiabá", -15.6014, -56.0979, 12),
                ("garanhuns", "Garanhuns", -8.8907, -36.4966, 13),
                ("pesqueira", "Pesqueira", -8.3586, -36.6961, 13),
                ("vitoria", "Vitória de Santo Antão", -8.1189, -35.2928, 13),
                ("canela", "Canela", -29.3644, -50.8119, 13),
                ("jequie", "Jequié", -13.8575, -40.0839, 13),
                ("novo hamburgo", "Novo Hamburgo", -29.6789, -51.1306, 12.5),
            ]
            cur.executemany(
                "INSERT INTO contratos (id, nome, centro_lat, centro_lon, zoom_padrao) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
                contratos_iniciais,
            )
            cur.execute("DELETE FROM contratos WHERE id = 'varzea'")

            # Migração única para invalidar caches vazios pré-Rascol de Jaboatão
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'rascol_jaboatao_purge_v1'")
            if cur.fetchone() is None:
                cur.execute(
                    "DELETE FROM auditoria_detalhes WHERE auditoria_id IN (SELECT id FROM auditorias WHERE contrato_id = 'jaboatao')"
                )
                cur.execute("DELETE FROM auditorias WHERE contrato_id = 'jaboatao'")
                cur.execute("DELETE FROM painel_tempos_dia_cache WHERE contrato_id = 'jaboatao'")
                cur.execute(
                    "DELETE FROM auditorias_periodo_cache WHERE chave LIKE ?",
                    ("%jaboatao%",),
                )
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('rascol_jaboatao_purge_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única após limpeza das rotas de deslocamento nos 20 .gpkg de Jaboatão
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'rascol_jaboatao_malha_clean_v1'")
            if cur.fetchone() is None:
                cur.execute(
                    "DELETE FROM auditoria_detalhes WHERE auditoria_id IN (SELECT id FROM auditorias WHERE contrato_id = 'jaboatao')"
                )
                cur.execute("DELETE FROM auditorias WHERE contrato_id = 'jaboatao'")
                cur.execute("DELETE FROM painel_tempos_dia_cache WHERE contrato_id = 'jaboatao'")
                cur.execute(
                    "DELETE FROM auditorias_periodo_cache WHERE chave LIKE ?",
                    ("%jaboatao%",),
                )
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('rascol_jaboatao_malha_clean_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única após correção do roteamento de placas compartilhadas Inlog x Rascol (ex.: LUS-3H59 em Olinda)
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'fix_inlog_rascol_routing_v1'")
            if cur.fetchone() is None:
                cur.execute(
                    "DELETE FROM auditoria_detalhes WHERE auditoria_id IN (SELECT id FROM auditorias WHERE contrato_id = 'olinda' AND data_iso >= '2026-12-01')"
                )
                cur.execute("DELETE FROM auditorias WHERE contrato_id = 'olinda' AND data_iso >= '2026-12-01'")
                cur.execute("DELETE FROM painel_tempos_dia_cache WHERE contrato_id = 'olinda' AND data_iso >= '2026-12-01'")
                cur.execute(
                    "DELETE FROM auditorias_periodo_cache WHERE chave LIKE ?",
                    ("%olinda%",),
                )
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('fix_inlog_rascol_routing_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única após correção de sobreposição Garagem x Aterro em Paulista
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'fix_paulista_garagem_aterro_v2'")
            if cur.fetchone() is None:
                cur.execute("DELETE FROM painel_tempos_dia_cache WHERE contrato_id = 'paulista'")
                cur.execute("DELETE FROM cidades_geofences WHERE contrato_id = 'paulista'")
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('fix_paulista_garagem_aterro_v2', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única após correção global da duração de janela por sessão/turno (evita 20h-34h)
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'fix_janela_setor_sessao_v1'")
            if cur.fetchone() is None:
                cur.execute("DELETE FROM painel_tempos_dia_cache")
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('fix_janela_setor_sessao_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única para remover setores adicionados indevidamente em Jequié (SCIN 23 TER E QUI e SCIN 16)
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'delete_jequie_scin23_scin16_v1'")
            if cur.fetchone() is None:
                removidos = _remover_setores_indevidos_jequie(cur)
                if removidos > 0:
                    cur.execute(
                        "DELETE FROM auditoria_detalhes WHERE auditoria_id IN (SELECT id FROM auditorias WHERE LOWER(contrato_id) = 'jequie')"
                    )
                    cur.execute("DELETE FROM auditorias WHERE LOWER(contrato_id) = 'jequie'")
                    cur.execute("DELETE FROM painel_tempos_dia_cache WHERE LOWER(contrato_id) = 'jequie'")
                    cur.execute(
                        "DELETE FROM auditorias_periodo_cache WHERE LOWER(chave) LIKE ?",
                        ("%jequie%",),
                    )
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('delete_jequie_scin23_scin16_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )

            # Migração única para remover setor SCPD 61 de Paulista (mantendo SCID 61)
            cur.execute("SELECT valor FROM engine_meta WHERE chave = 'delete_paulista_scpd61_v1'")
            if cur.fetchone() is None:
                removidos_p = _remover_setores_contrato(cur, "paulista", ["SCPD 61"], "Paulista (SCPD 61)")
                if removidos_p > 0:
                    cur.execute(
                        "DELETE FROM auditoria_detalhes WHERE auditoria_id IN (SELECT id FROM auditorias WHERE LOWER(contrato_id) = 'paulista')"
                    )
                    cur.execute("DELETE FROM auditorias WHERE LOWER(contrato_id) = 'paulista'")
                    cur.execute("DELETE FROM painel_tempos_dia_cache WHERE LOWER(contrato_id) = 'paulista'")
                    cur.execute(
                        "DELETE FROM auditorias_periodo_cache WHERE LOWER(chave) LIKE ?",
                        ("%paulista%",),
                    )
                cur.execute(
                    "INSERT INTO engine_meta (chave, valor) VALUES ('delete_paulista_scpd61_v1', ?) ON CONFLICT (chave) DO NOTHING",
                    (datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),),
                )
    finally:
        conn.close()

    try:
        liberar_espaco_emergencia_db(agressivo=False)
    except Exception:
        pass


def _remover_setores_contrato(cur, contrato_id: str, padroes: List[str], etiqueta: str) -> int:
    """Remove os setores cujos nomes contenham algum dos padrões informados para o contrato."""
    total_afetados = 0
    contrato_norm = contrato_id.strip().lower()
    padroes_upper = [p.strip().upper() for p in padroes if p and p.strip()]
    if not padroes_upper:
        return 0
    like_params = tuple(f"%{p}%" for p in padroes_upper)

    def _bate_padrao(nome: Optional[str]) -> bool:
        texto = (nome or "").upper()
        return any(p in texto for p in padroes_upper)

    def _or_likes(coluna: str) -> str:
        return " OR ".join(f"UPPER(COALESCE({coluna}, '')) LIKE ?" for _ in padroes_upper)

    cur.execute(
        f"""
        SELECT id, setor, setores_json
        FROM segmentos_viarios
        WHERE LOWER(contrato_id) = ?
          AND ({_or_likes('setor')} OR {_or_likes('setores_json')})
        """,
        (contrato_norm, *like_params, *like_params),
    )
    rows = cur.fetchall()
    ids_deletar = []
    for row in rows:
        seg_id = row["id"]
        setor_atual = row["setor"]
        raw_json = row["setores_json"]

        restantes = []
        if raw_json:
            try:
                lista = json.loads(raw_json)
                if isinstance(lista, list):
                    restantes = [s for s in lista if not _bate_padrao(str(s))]
            except Exception:
                restantes = []

        if not restantes and (_bate_padrao(setor_atual) or raw_json):
            ids_deletar.append(seg_id)
        else:
            novo_setor = restantes[0] if _bate_padrao(setor_atual) and restantes else setor_atual
            cur.execute(
                "UPDATE segmentos_viarios SET setor = ?, setores_json = ? WHERE id = ?",
                (novo_setor, json.dumps(restantes, ensure_ascii=False), seg_id),
            )
            total_afetados += max(0, cur.rowcount or 0)

    for i in range(0, len(ids_deletar), 500):
        lote = ids_deletar[i : i + 500]
        placeholders = ",".join("?" for _ in lote)
        cur.execute(f"DELETE FROM auditoria_detalhes WHERE segmento_id IN ({placeholders})", lote)
        cur.execute(f"DELETE FROM segmentos_viarios WHERE id IN ({placeholders})", lote)
        total_afetados += max(0, cur.rowcount or 0)

    for tabela, cols in (
        ("segmentos_viarios_legado", ("setor",)),
        ("inlog_setores", ("descricao", "apelido")),
        ("inlog_setores_tempo_real", ("setor",)),
        ("inlog_relatorios_diarios", ("setor",)),
    ):
        cond = " OR ".join(_or_likes(c) for c in cols)
        params = (contrato_norm, *(like_params * len(cols)))
        cur.execute(f"DELETE FROM {tabela} WHERE LOWER(contrato_id) = ? AND ({cond})", params)
        total_afetados += max(0, cur.rowcount or 0)

    if total_afetados > 0:
        print(f"[DB] Migração {etiqueta}: {total_afetados} registro(s) removidos/atualizados.")
    return total_afetados


def _remover_setores_indevidos_jequie(cur) -> int:
    """Remove os setores SCIN 23 TER E QUI e SCIN 16 apenas do contrato de Jequié."""
    return _remover_setores_contrato(cur, "jequie", ["SCIN 23", "SCIN 16"], "Jequié")


def calcular_extensao_coords(coordinates: List[List[float]]) -> float:
    """Calcula a distância total Haversine em metros ao longo de uma lista de [lon, lat]."""
    if not coordinates or len(coordinates) < 2:
        return 0.0

    raio_terra = 6371000.0
    total_m = 0.0
    for i in range(len(coordinates) - 1):
        lon1, lat1 = float(coordinates[i][0]), float(coordinates[i][1])
        lon2, lat2 = float(coordinates[i + 1][0]), float(coordinates[i + 1][1])

        phi1 = math.radians(lat1)
        phi2 = math.radians(lat2)
        dphi = math.radians(lat2 - lat1)
        dlam = math.radians(lon2 - lon1)

        a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2.0) ** 2
        c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
        total_m += raio_terra * c

    return round(total_m, 2)


_CIDADES_MALHA_PRONTA = set()


def invalidar_cache_malha_pronta(contrato_id: Optional[str] = None) -> None:
    if contrato_id:
        _CIDADES_MALHA_PRONTA.discard(str(contrato_id).lower().strip())
    else:
        _CIDADES_MALHA_PRONTA.clear()


def registrar_sync_log(
    endpoint: str,
    parametros: str,
    status_http: int,
    sucesso: bool,
    qtd_registros: int,
    duracao_ms: int,
    mensagem: str = "",
):
    """Registra log de chamada HTTP à API Inlog (em PostgreSQL evita escritas em disco a cada request)."""
    if IS_POSTGRES:
        return
    global _SYNC_LOG_COUNTER
    _SYNC_LOG_COUNTER += 1
    deve_limpar = (_SYNC_LOG_COUNTER % 100 == 0)

    with _write_lock:
        conn = None
        try:
            conn = get_connection()
            with conn:
                conn.execute(
                    """
                    INSERT INTO inlog_sync_logs
                        (endpoint, parametros, status_http, sucesso, qtd_registros, duracao_ms, mensagem)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        endpoint,
                        parametros[:500],
                        int(status_http),
                        1 if sucesso else 0,
                        int(qtd_registros),
                        int(duracao_ms),
                        (mensagem or "")[:500],
                    ),
                )
                if deve_limpar:
                    conn.execute(
                        """
                        DELETE FROM inlog_sync_logs
                        WHERE id NOT IN (
                            SELECT id FROM inlog_sync_logs ORDER BY id DESC LIMIT 300
                        )
                        """
                    )
        except Exception as e:
            if eh_erro_disco_cheio(e):
                try:
                    liberar_espaco_emergencia_db(agressivo=True)
                except Exception:
                    pass
        finally:
            if conn is not None:
                conn.close()


def importar_malha_cidade_se_necessario(contrato_id: str) -> int:
    """
    Garante que o projeto viário da cidade esteja construído a partir das Malhas Viárias (.gpkg)
    e Rotas Planejadas (.gpkg). Se já houver malha oficial atualizada, retorna o total de trechos.
    Caso não exista .gpkg para a cidade, mantém fallback para arquivos legados se necessário.
    """
    contrato_id = (contrato_id or "").lower().strip()
    if not contrato_id:
        return 0

    if contrato_id in _CIDADES_MALHA_PRONTA:
        return 1

    try:
        import malha_rotas
        if malha_rotas.arquivo_malha(contrato_id):
            if malha_rotas.projeto_precisa_construir(contrato_id):
                res = malha_rotas.construir_projeto_cidade(contrato_id)
                if res.get("ok"):
                    n_seg = int(res.get("n_segmentos") or 0)
                    if n_seg > 0:
                        _CIDADES_MALHA_PRONTA.add(contrato_id)
                    return n_seg
            conn = get_connection()
            try:
                total = conn.execute(
                    "SELECT COUNT(*) FROM segmentos_viarios WHERE contrato_id = ?", (contrato_id,)
                ).fetchone()[0]
                if total > 0:
                    _CIDADES_MALHA_PRONTA.add(contrato_id)
                    return total
            finally:
                conn.close()
    except Exception as e:
        print(f"[DB] Aviso ao construir projeto via malha_rotas para {contrato_id}: {e}")

    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM segmentos_viarios WHERE contrato_id = ?", (contrato_id,))
        total = cur.fetchone()[0]
        if total > 0:
            _CIDADES_MALHA_PRONTA.add(contrato_id)
            return total

        pasta_5 = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "5"))
        mapa_arquivos = {
            "jaboatao": "Jaboatao_dia-05.11.2026.html",
            "cabo": "Cabo_dia-05.11.2026.html",
            "olinda": "Olinda_dia-05.11.2026.html",
            "paulista": "Paulista_dia-05.11.2026.html",
            "caruaru": "Caruaru_dia-05.11.2026.html",
            "cuiaba": "Cuiaba_dia-05.11.2026.html",
            "garanhuns": "Garanhuns_dia-05.11.2026.html",
            "pesqueira": "Pesqueira_dia-05.11.2026.html",
            "vitoria": "Vitoria_dia-05.11.2026.html",
            "canela": "Canela_dia-05.11.2026.html",
            "jequie": "Jequie_dia-05.11.2026.html",
            "novo hamburgo": "Novo hamburgo_dia-05.11.2026.html",
        }

        arquivo_nome = mapa_arquivos.get(contrato_id.lower())
        if not arquivo_nome:
            return 0

        caminho = os.path.join(pasta_5, arquivo_nome)
        if not os.path.exists(caminho):
            return 0

        with open(caminho, "r", encoding="utf-8", errors="ignore") as f:
            texto = f.read()

        m = re.search(r"window\.SEGMENTS\s*=\s*(\{.*?\});", texto)
        if not m:
            return 0

        data = json.loads(m.group(1))
        features = data.get("features", [])

        registros = []
        for f in features:
            props = f.get("properties", {})
            geom = f.get("geometry", {})
            fid = props.get("fid", 0)
            rua = props.get("street_name") or "Via Sem Nome"
            setor = props.get("sector") or props.get("sector_key") or "S/S"
            extensao = float(props.get("len_m", 50.0))
            geom_str = json.dumps(geom.get("coordinates", []))
            registros.append((contrato_id, fid, rua, setor, extensao, geom_str))

        with conn:
            conn.executemany(
                """
                INSERT INTO segmentos_viarios (contrato_id, fid, nome_rua, setor, extensao_m, geom_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                registros,
            )
        if registros:
            _CIDADES_MALHA_PRONTA.add(contrato_id)
        return len(registros)
    finally:
        conn.close()


# Inicializa banco na importação do módulo
init_db()
