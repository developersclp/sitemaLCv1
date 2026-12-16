"""
Testes Automatizados — Painel Completo de Vistorias & Auditoria de Frota (test_painel_vistorias.py)
Valida:
  1. Catálogo oficial das 23 filiais e consolidação Caruaru (04+37) / Olinda (28+38)
  2. Parser real de CSV GirosPlus (zeros à esquerda da filial, Obsv com auditor/hora,
     problema apenas em Obsv, anomalia em massa >= 15 itens, UPSERT preservando Visto/Protheus)
  3. Cruzamento Saídas x Vistorias cobrindo todos os cenários:
     - Saiu SEM vistoria (SEM_VISTORIA)
     - Fez vistoria APÓS sair (VISTORIA_APOS_SAIDA)
     - Fez vistoria ANTES de sair, mas saiu SEM auditoria (Visto vazio ou Visto após saída)
     - Saiu com problema sem atendimento Protheus
     - Conforme (fez antes + auditado antes + atendido quando problema)
     - Dupla jornada (DIURNO + NOTURNO)
     - Reincidência em dias consecutivos mesmo após Protheus anterior
  4. Segurança estrita: 403/302 para visitantes ou links compartilhados (/v/<token>), 200 para Admin logado
  5. Exportação Excel (.xlsx 7 abas), PDF Executivo e CSV Tratado válidos
"""

import base64
import email.message
import io
import json
import os
import sys
import tempfile
import unittest
from typing import Any, Dict, Optional
from unittest import mock

import openpyxl

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

# Usa banco temporário isolado para nunca poluir locar.db de produção com dados de teste
_TMP_DB = os.path.join(tempfile.gettempdir(), "test_painel_vistorias_isolated.db")
if os.path.exists(_TMP_DB):
    os.remove(_TMP_DB)

import database as db
db.DB_PATH = _TMP_DB
db._SEED_DB_PATH = _TMP_DB
db._resolver_db_path = lambda: _TMP_DB

import app as locar_app
import painel_tempos
import painel_vistorias


def _dispatch_http(method: str, path: str, body_json: Optional[Dict[str, Any]] = None, cookies: Optional[Dict[str, str]] = None):
    handler = locar_app.LocarRequestHandler.__new__(locar_app.LocarRequestHandler)
    raw_body = json.dumps(body_json).encode("utf-8") if body_json is not None else b""
    hdrs = email.message.Message()
    hdrs["Host"] = "127.0.0.1"
    if body_json is not None:
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(raw_body))
    else:
        hdrs["Content-Length"] = "0"
    if cookies:
        hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())

    handler.headers = hdrs
    handler.path = path
    handler.command = method
    handler.request_version = "HTTP/1.1"
    handler.client_address = ("127.0.0.1", 50000)
    handler.rfile = io.BytesIO(raw_body)
    handler.wfile = io.BytesIO()
    status_holder = {"code": 200}
    resp_headers: Dict[str, list] = {}

    def _send_response(code, message=None):
        status_holder["code"] = int(code)

    def _send_header(k, v):
        resp_headers.setdefault(k.lower(), []).append(v)

    def _end_headers():
        pass

    handler.send_response = _send_response
    handler.send_header = _send_header
    handler.end_headers = _end_headers

    if method == "POST":
        handler.do_POST()
    else:
        handler.do_GET()

    return status_holder["code"], resp_headers, handler.wfile.getvalue()


SAMPLE_CSV_DIA_9 = """Data,Hora,Placa,Ordem,Filial,Resp.,Protheus,ID,Visto,"Nao Conformidades",Obsv
20261209,05:35,JBR-7I64,007162,101000004,alenilsonsantos,006310,990001,S,"000161 VERIFICAR PNEUS TRASEIROS","thiagomatias 09/12/2026 08:23 Problema informado a oficina. "
20261209,05:45,SOY-7C71,007159,0101000004,andsonsilva,006307,990002,S,,"thiagomatias 09/12/2026 06:00 Problema informado a oficina "
20261209,05:50,PGO-8644,007165,0101000004,LENISONMA,006313,990003,S,"000130 VERIFICAR CAIXA COMPACTADORA, 000131 VERIFICAR NIVEL D'AGUA, 000133 VERIFICAR DRENAGEM, 000134 VERIFICAR BALAO, 000135 VERIFICAR EXTINTOR, 000136 FAROL ALTO, 000137 FAROL BAIXO, 000138 MOLA DIANT, 000139 MOLA TRAS, 000140 FREIO EST, 000141 FREIO DIANT, 000142 FREIO TRAS, 000143 LANT DIANT, 000144 LANT TRAS, 000160 PNEU DIANT, 000161 PNEU TRAS","thiagomatias 09/12/2026 08:26 Problema informado a oficina."
"""

SAMPLE_CSV_DIA_10 = """Data,Hora,Placa,Ordem,Filial,Resp.,Protheus,ID,Visto,"Nao Conformidades",Obsv
20261210,05:30,JBR-7I64,007196,0101000004,alenilsonsantos," ",990010," ","000161 VERIFICAR PNEUS TRASEIROS","      "
20261210,05:40,SOY-7C71,007202,0101000004,andsonsilva," ",990011,S,,"thiagomatias 09/12/2026 05:50 Vistoria ok, nenhum problema informado."
20261210,07:50,PDC-5729,007201,0101000037,ERIVANBE," ",990012," ",,"      "
20261210,05:25,RKV-4H82,007191,0101000004,claudiobezerra,006350,990013,S,"000169 VERIFICAR VAZAMENTO DE OLEO","thiagomatias 10/12/2026 05:50 Problema informado a oficina."
20261210,17:30,JBR-7I64,007250,0101000004,alenilsonsantos," ",990014," ","000141 VERIFICAR FREIO DIANTEIRO","      "
"""


class TestPainelVistorias(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()

    @classmethod
    def tearDownClass(cls):
        if os.path.exists(_TMP_DB):
            try:
                os.remove(_TMP_DB)
            except Exception:
                pass

    def test_01_catalogo_23_filiais_e_consolidacao_cidades(self):
        self.assertEqual(len(painel_vistorias.FILIAIS_OFICIAIS), 23)
        esc_caruaru = painel_vistorias.resolver_escopo_filiais("contrato:caruaru")
        self.assertIn("0101000004", esc_caruaru["filiais"])
        self.assertIn("0101000037", esc_caruaru["filiais"])
        esc_olinda = painel_vistorias.resolver_escopo_filiais("contrato:olinda")
        self.assertIn("0101000028", esc_olinda["filiais"])
        self.assertIn("0101000038", esc_olinda["filiais"])
        esc_pa = painel_vistorias.resolver_escopo_filiais("0201000002")
        self.assertEqual(esc_pa["contrato_unico"], "paulista")

    def test_02_importacao_csv_tratamento_e_upsert_inteligente(self):
        b64_9 = base64.b64encode(SAMPLE_CSV_DIA_9.encode("utf-8")).decode("ascii")
        b64_10 = base64.b64encode(SAMPLE_CSV_DIA_10.encode("utf-8")).decode("ascii")
        res = painel_vistorias.importar_csvs_vistorias([
            {"filename": "caruaru_09.csv", "content_base64": b64_9},
            {"filename": "caruaru_10.csv", "content_base64": b64_10},
        ])
        self.assertEqual(res["qtd_lidos"], 8)
        self.assertEqual(res["qtd_novos"], 8)
        self.assertEqual(res["data_min"], "2026-12-09")
        self.assertEqual(res["data_max"], "2026-12-10")

        # Reimportar dia 9 sem Visto/Protheus NÃO deve apagar o Visto='S' nem Protheus já salvos
        csv_sem_visto = """Data,Hora,Placa,Ordem,Filial,Resp.,Protheus,ID,Visto,"Nao Conformidades",Obsv
20261209,05:35,JBR-7I64,007162,101000004,alenilsonsantos," ",990001," ","000161 VERIFICAR PNEUS TRASEIROS",""
"""
        res_up = painel_vistorias.importar_csvs_vistorias([{"filename": "reimp.csv", "text": csv_sem_visto}])
        self.assertEqual(res_up["qtd_atualizados"], 1)

        conn = db.get_connection()
        try:
            row = dict(conn.execute("SELECT * FROM vistorias_registros WHERE recno_id = '990001'").fetchone())
            row_soy = dict(conn.execute("SELECT * FROM vistorias_registros WHERE recno_id = '990002'").fetchone())
            row_pgo = dict(conn.execute("SELECT * FROM vistorias_registros WHERE recno_id = '990003'").fetchone())
        finally:
            conn.close()

        self.assertEqual(row["filial_codigo"], "0101000004")  # zero à esquerda restaurado
        self.assertEqual(row["visto"], "S")                   # preservado no UPSERT
        self.assertEqual(row["protheus"], "006310")           # preservado no UPSERT
        self.assertEqual(row_soy["tem_problema_obs"], 1)      # problema detectado apenas via Obsv
        self.assertEqual(row_soy["tem_problema"], 1)
        self.assertEqual(row_pgo["anomalia_massa"], 1)        # >= 15 itens marcados

    def test_03_cruzamento_saidas_auditoria_reincidencia_e_exportadores(self):
        # Mock do painel_tempos para simular saídas reais de Caruaru em 2026-12-10:
        # - JBR-7I64: dupla jornada (saiu 06:00 DIURNO e 18:00 NOTURNO), fez vistoria antes (05:30 e 17:30) mas SAIU SEM AUDITORIA
        #             e é REINCIDENTE no item 000161 (já apontado em 09/12 mesmo com Protheus 006310!)
        # - SOY-7C71: saiu 06:05 DIURNO; fez vistoria às 05:40, mas Obsv mostra auditoria só às 05:50 do dia 09 (antes da saída 10/12) -> CONFORME
        # - PDC-5729 (filial 0101000037): saiu 06:10 DIURNO; fez vistoria só às 07:50 -> VISTORIA_APOS_SAIDA e SAIU_SEM_AUDITORIA
        # - RKV-4H82: saiu 06:00 DIURNO; vistoria 05:25 com problema + Protheus 006350 + Visto 05:50 -> CONFORME
        # - UHK-2D80: saiu 06:15 DIURNO; SEM NENHUMA VISTORIA -> SEM_VISTORIA
        fake_painel_dia = {
            "caminhoes": [
                {
                    "placa": "JBR-7I64",
                    "turno": "AMBOS",
                    "motorista": "ALENILSON",
                    "saida_garagem": "2026-12-10 06:00:00",
                    "chegada_garagem": "2026-12-11 01:00:00",
                    "km_rodado_total": 90.0,
                    "tempo_setor_s": 14400.0,
                    "setores_atendidos": [{"codigo": "SCD01"}],
                    "timeline": [
                        {"estado": "TRAJETO", "inicio": "2026-12-10 06:00:00", "fim": "2026-12-10 12:00:00", "duracao_s": 21600},
                        {"estado": "GARAGEM", "inicio": "2026-12-10 12:00:00", "fim": "2026-12-10 18:00:00", "duracao_s": 21600},
                        {"estado": "TRAJETO", "inicio": "2026-12-10 18:00:00", "fim": "2026-12-11 01:00:00", "duracao_s": 25200},
                    ],
                },
                {
                    "placa": "SOY-7C71",
                    "turno": "DIURNO",
                    "motorista": "ANDSON",
                    "saida_garagem": "2026-12-10 06:05:00",
                    "chegada_garagem": "2026-12-10 14:30:00",
                    "km_rodado_total": 48.0,
                    "tempo_setor_s": 10000.0,
                    "setores_atendidos": [{"codigo": "SCD02"}],
                    "timeline": [],
                },
                {
                    "placa": "PDC-5729",
                    "turno": "DIURNO",
                    "motorista": "ERIVAN",
                    "saida_garagem": "2026-12-10 06:10:00",
                    "chegada_garagem": "2026-12-10 15:00:00",
                    "km_rodado_total": 52.0,
                    "tempo_setor_s": 11000.0,
                    "setores_atendidos": [{"codigo": "SCD03"}],
                    "timeline": [],
                },
                {
                    "placa": "RKV-4H82",
                    "turno": "DIURNO",
                    "motorista": "CLAUDIO",
                    "saida_garagem": "2026-12-10 06:00:00",
                    "chegada_garagem": "2026-12-10 14:00:00",
                    "km_rodado_total": 45.0,
                    "tempo_setor_s": 9000.0,
                    "setores_atendidos": [{"codigo": "SCD04"}],
                    "timeline": [],
                },
                {
                    "placa": "UHK-2D80",
                    "turno": "DIURNO",
                    "motorista": "MARIVONALDO",
                    "saida_garagem": "2026-12-10 06:15:00",
                    "chegada_garagem": "2026-12-10 13:45:00",
                    "km_rodado_total": 38.0,
                    "tempo_setor_s": 8000.0,
                    "setores_atendidos": [{"codigo": "SCD05"}],
                    "timeline": [],
                },
            ]
        }

        class _DummyEngine:
            pass

        with mock.patch.object(painel_tempos, "calcular_painel_dia_cidade", return_value=fake_painel_dia):
            res = painel_vistorias.analisar_painel_vistorias(
                engine=_DummyEngine(),
                escopo="contrato:caruaru",
                modo="dia",
                data_ref="2026-12-10",
                tolerancia_min=10,
            )

        k = res["kpis"]
        self.assertEqual(k["total_saidas"], 6)       # 5 caminhões, sendo JBR-7I64 com 2 turnos
        self.assertEqual(k["sem_vistoria"], 1)       # UHK-2D80
        self.assertEqual(k["vistoria_apos_saida"], 1)  # PDC-5729
        self.assertEqual(k["fez_antes_de_sair"], 4)  # JBR x2, SOY, RKV
        self.assertGreaterEqual(k["saiu_sem_auditoria"], 3)  # JBR x2, PDC, UHK
        self.assertGreaterEqual(k["reincidentes"], 1)        # JBR-7I64 (000161)

        mapa_saidas = {(s["placa"], s["turno"]): s for s in res["saidas_cruzadas"]}
        self.assertEqual(mapa_saidas[("UHK-2D80", "DIURNO")]["status_saida"], "SEM_VISTORIA")
        self.assertEqual(mapa_saidas[("PDC-5729", "DIURNO")]["status_saida"], "VISTORIA_APOS_SAIDA")
        self.assertEqual(mapa_saidas[("JBR-7I64", "DIURNO")]["status_saida"], "SAIU_COM_PROBLEMA_SEM_ATENDIMENTO")
        self.assertTrue(mapa_saidas[("JBR-7I64", "DIURNO")]["fez_antes_de_sair"])
        self.assertTrue(mapa_saidas[("JBR-7I64", "DIURNO")]["saiu_sem_auditoria"])
        self.assertEqual(mapa_saidas[("RKV-4H82", "DIURNO")]["status_saida"], "CONFORME")

        # Salvar tratativa e verificar reflexo
        painel_vistorias.salvar_tratativa({
            "recno_id": "990010",
            "placa": "JBR-7I64",
            "filial_codigo": "0101000004",
            "status_interno": "EM_OFICINA",
            "os_interna": "OS-INT-77",
            "responsavel_tratativa": "Oficina Central",
            "observacao_gestor": "Troca do pneu traseiro direito",
        })

        # Exportadores Excel, PDF e CSV Tratado
        xlsx_bytes, xlsx_name = painel_vistorias.gerar_excel_painel_vistorias(res)
        self.assertTrue(xlsx_name.endswith(".xlsx"))
        wb = openpyxl.load_workbook(io.BytesIO(xlsx_bytes))
        self.assertEqual(len(wb.sheetnames), 7)

        pdf_bytes, pdf_name = painel_vistorias.gerar_pdf_painel_vistorias(res)
        self.assertTrue(pdf_name.endswith(".pdf"))
        self.assertTrue(pdf_bytes.startswith(b"%PDF-"))

        csv_bytes, csv_name = painel_vistorias.gerar_csv_tratado_vistorias(res)
        self.assertTrue(csv_name.endswith(".csv"))
        self.assertIn("JBR-7I64", csv_bytes.decode("utf-8-sig"))

    def test_04_seguranca_exclusiva_perfis_logados(self):
        # Sem cookie -> bloqueado (403 nas APIs, 302 redirect para /login em /vistorias)
        st_api, _, _ = _dispatch_http("GET", "/api/vistorias/catalogo")
        self.assertEqual(st_api, 403)

        st_pg, hdr_pg, _ = _dispatch_http("GET", "/vistorias")
        self.assertEqual(st_pg, 302)
        self.assertIn("/login?next=/vistorias", hdr_pg["location"][0])

        # Visitante com token de link compartilhado (/v/<token>) TAMBÉM deve ser bloqueado (403)
        tok = locar_app.gerar_token_compartilhamento({"cidade": "cabo", "data": "2026-12-10"})
        st_lock, _, _ = _dispatch_http("GET", "/api/vistorias/catalogo", cookies={"lc_viewer_lock": tok})
        self.assertEqual(st_lock, 403)

        # Admin logado com cookie válido -> liberado (200), inclusive se tiver testado link /v/ no mesmo navegador
        admin_cookie = locar_app.gerar_cookie_admin()
        st_ok, _, body_ok = _dispatch_http("GET", "/api/vistorias/catalogo", cookies={"lc_admin_auth": admin_cookie})
        self.assertEqual(st_ok, 200)
        st_both, _, _ = _dispatch_http("GET", "/api/vistorias/catalogo", cookies={"lc_admin_auth": admin_cookie, "lc_viewer_lock": tok})
        self.assertEqual(st_both, 200)
        payload = json.loads(body_ok.decode("utf-8"))
        self.assertTrue(payload["sucesso"])
        self.assertEqual(len(payload["filiais"]), 23)

    def test_05_escopo_all_filtra_cidades_com_csv(self):
        class _DummyEngine:
            pass

        chamadas = []

        def _fake_pt(engine, contrato_id, data_iso, force_refresh=False):
            chamadas.append((contrato_id, data_iso))
            return {"caminhoes": []}

        with mock.patch.object(painel_tempos, "calcular_painel_dia_cidade", side_effect=_fake_pt):
            painel_vistorias.analisar_painel_vistorias(
                engine=_DummyEngine(),
                escopo="all",
                modo="dia",
                data_ref="2026-12-10",
            )

        # Apenas Caruaru possui CSV importado no banco de teste em 2026-12-10
        self.assertEqual(chamadas, [("caruaru", "2026-12-10")])

    def test_06_unidades_sem_duplicidade(self):
        cat = painel_vistorias.obter_catalogo_e_resumo()
        unidades = cat["unidades"]
        self.assertEqual(len(unidades), 21)
        nomes = [u["nome"] for u in unidades]
        self.assertEqual(len(nomes), len(set(nomes)))
        todas_filiais = [f for u in unidades for f in u["filiais"]]
        self.assertEqual(len(todas_filiais), 23)
        self.assertEqual(len(set(todas_filiais)), 23)
        caruaru = next(u for u in unidades if u["escopo"] == "contrato:caruaru")
        self.assertEqual(caruaru["filiais"], ["0101000004", "0101000037"])
        self.assertGreater(caruaru["qtd_banco"], 0)

    def test_07_frota_complementar_cacamba_sai_e_poliguindaste_retido(self):
        def _pts(seq):
            return [{"latitude": la, "longitude": lo, "dataHora": dt, "velocidade": v} for dt, la, lo, v in seq]

        gps = {
            # Caçamba: parte da garagem e roda vários km a partir das 06:20
            "JBP-2J46": _pts([
                ("2026-12-10T05:50:00", -8.2838, -35.9761, 0),
                ("2026-12-10T06:10:00", -8.2838, -35.9761, 0),
                ("2026-12-10T06:20:00", -8.2900, -35.9761, 30),
                ("2026-12-10T06:40:00", -8.3100, -35.9761, 40),
                ("2026-12-10T08:00:00", -8.2838, -35.9761, 0),
            ]),
            # Poliguindaste: GPS ativo mas parado no pátio
            "RKV-4H82": _pts([
                ("2026-12-10T05:00:00", -8.2838, -35.9761, 0),
                ("2026-12-10T09:00:00", -8.28385, -35.97612, 0),
                ("2026-12-10T12:00:00", -8.28382, -35.97611, 0),
            ]),
        }

        class _FakeInlog:
            def get_veiculos_tempo_real(self, **kw):
                return []

            def get_relatorio_diario(self, *a, **kw):
                return []

            def get_historico_gps_janela_operacional(self, placa, data_iso, cid, force):
                return gps.get(placa, [])

        class _Eng:
            inlog = _FakeInlog()

        evs, retidas = painel_vistorias._coletar_saidas_frota_complementar_dia(
            engine=_Eng(),
            cid_t="caruaru",
            d_t="2026-12-10",
            placas_ja_processadas=set(),
            placas_vistoriadas_dia={"JBP-2J46", "RKV-4H82"},
            veiculos_tipo_map={"JBP-2J46": "08 M³ - CACAMBA", "RKV-4H82": "POLIGUINDASTE"},
            motoristas_map={},
            ref_coords=(-8.2838, -35.9761),
            garagens_cid=[{"lat": -8.2838, "lon": -35.9761, "raio_m": 250}],
        )
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["placa"], "JBP-2J46")
        self.assertEqual(evs[0]["tipo_veiculo"], "08 M³ - CACAMBA")
        self.assertEqual(evs[0]["saida_dt"], "2026-12-10 06:20:00")
        self.assertIn("RKV-4H82", retidas)

    def test_08_filtro_frota_auditavel_mercosul_e_turnos_gps(self):
        from datetime import datetime

        # 1. Filtro de frota auditável
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("CME-02", "MANUAL"))
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("LUT-05", "VARRICAO"))
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("ECOLOCAR", "BALSA"))
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("RET-0096", "RETRO ESCAVADEIRA"))
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("QWX-6127", "VEICULO"))
        self.assertFalse(painel_vistorias._eh_veiculo_auditavel_vistoria("OAO-9D97", "ONIBUS"))
        self.assertTrue(painel_vistorias._eh_veiculo_auditavel_vistoria("QWX-6127", "VEICULO", tem_vistoria=True))
        self.assertTrue(painel_vistorias._eh_veiculo_auditavel_vistoria("FSK-8J71", "15 M³ - COMPACTADOR"))
        self.assertTrue(painel_vistorias._eh_veiculo_auditavel_vistoria("IZR-9B37", "08 M³ - CACAMBA"))

        # 2. Normalização Mercosul 1↔I
        self.assertEqual(
            painel_vistorias._chave_placa_mercosul("GAJ-7125"),
            painel_vistorias._chave_placa_mercosul("GAJ-7I25"),
        )

        # 3. Retorno da madrugada (05:03..05:40) + parada na garagem + saída diurna real (07:04) + noturno (19:00)
        pts = [
            (datetime(2026, 12, 15, 5, 3, 0), -7.9500, -34.8800, 35.0, ""),
            (datetime(2026, 12, 15, 5, 20, 0), -7.9400, -34.8800, 30.0, ""),
            (datetime(2026, 12, 15, 5, 40, 0), -7.9340, -34.8840, 5.0, ""),
            # Ignição desligada na garagem de 05:40 às 06:58 (78 min)
            (datetime(2026, 12, 15, 6, 58, 0), -7.9340, -34.8840, 0.0, ""),
            (datetime(2026, 12, 15, 7, 4, 0), -7.9380, -34.8840, 28.0, ""),
            (datetime(2026, 12, 15, 11, 30, 0), -7.9600, -34.8840, 32.0, ""),
            (datetime(2026, 12, 15, 15, 40, 0), -7.9340, -34.8840, 5.0, ""),
            # Parada de troca de turno 15:40 às 18:55 (3h15)
            (datetime(2026, 12, 15, 18, 55, 0), -7.9340, -34.8840, 0.0, ""),
            (datetime(2026, 12, 15, 19, 2, 0), -7.9400, -34.8840, 30.0, ""),
            (datetime(2026, 12, 15, 20, 30, 0), -7.9850, -34.8840, 35.0, ""),
            (datetime(2026, 12, 15, 22, 30, 0), -8.0250, -34.8840, 35.0, ""),
        ]
        saidas, ret = painel_vistorias._detectar_saidas_gps_turnos(
            pts, [{"lat": -7.9340, "lon": -34.8840, "raio_m": 250}], "2026-12-15", cid_t="paulista"
        )
        self.assertFalse(ret)
        self.assertEqual(len(saidas), 2)
        self.assertEqual(saidas[0]["turno"], "DIURNO")
        self.assertEqual(saidas[0]["saida_dt"], "2026-12-15 07:04:00")
        self.assertEqual(saidas[1]["turno"], "NOTURNO")
        self.assertEqual(saidas[1]["saida_dt"], "2026-12-15 19:02:00")

        # 3b. Micro-deslocamento noturno de ~1.5 km (abastecimento/pátio) NÃO deve abrir 2º turno NOTURNO
        pts_micro = pts[:7] + [
            (datetime(2026, 12, 15, 17, 25, 0), -7.9340, -34.8840, 0.0, ""),
            (datetime(2026, 12, 15, 17, 30, 0), -7.9420, -34.8840, 20.0, ""),
            (datetime(2026, 12, 15, 17, 36, 0), -7.9340, -34.8840, 0.0, ""),
        ]
        saidas_micro, _ = painel_vistorias._detectar_saidas_gps_turnos(
            pts_micro, [{"lat": -7.9340, "lon": -34.8840, "raio_m": 250}], "2026-12-15", cid_t="paulista"
        )
        self.assertEqual(len(saidas_micro), 1)
        self.assertEqual(saidas_micro[0]["turno"], "DIURNO")

        # 4. Pareamento por turno não cruza vistoria das 18:23 com saída das 07:04
        v_not = {"recno_id": "V_NOT", "vistoria_dt": "2026-12-15 18:23:00"}
        self.assertIsNone(
            painel_vistorias._parear_vistoria_para_saida(
                datetime(2026, 12, 15, 7, 4, 0), "DIURNO", [v_not], set(), 10
            )
        )
        self.assertEqual(
            painel_vistorias._parear_vistoria_para_saida(
                datetime(2026, 12, 15, 19, 2, 0), "NOTURNO", [v_not], set(), 10
            )["recno_id"],
            "V_NOT",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
