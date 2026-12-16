import threading
import time
import unittest
from unittest.mock import MagicMock, patch

import fechamento_coleta as fc
from inlog_service import InlogService


class TestFechamentoParidade(unittest.TestCase):
    def test_inlog_retry_recupera_falha_transitoria(self):
        svc = InlogService()
        calls = {"n": 0}

        def fake_req(endpoint, params=None, timeout=20):
            calls["n"] += 1
            if calls["n"] == 1:
                return False, None, 0, "Read timed out"
            return True, [{"dataHora": "2026-12-03T08:00:00", "latitude": -15.6, "longitude": -56.1}], 200, ""

        svc._request_get = fake_req
        with patch("inlog_service.time.sleep", return_value=None):
            ok, dados, code, _ = svc._request_get_com_retry("/api/Historico", {"placa": "ABC-1234"}, timeout=35, tentativas=3)
        self.assertTrue(ok)
        self.assertEqual(code, 200)
        self.assertEqual(calls["n"], 2)
        self.assertEqual(len(dados), 1)

    def test_inlog_single_flight_evita_duplicidade_concorrente(self):
        svc = InlogService()
        svc._inlog_api_configured = lambda: True
        svc.rascol.is_configured = lambda: False

        calls = {"n": 0}
        lock = threading.Lock()

        def fake_req(endpoint, params=None, timeout=20):
            with lock:
                calls["n"] += 1
            time.sleep(0.05)
            return True, [{"dataHora": "2026-12-03T08:00:00", "latitude": -15.6, "longitude": -56.1}], 200, ""

        svc._request_get = fake_req
        results = []

        def worker():
            pts = svc.get_historico_gps("ABC-1234", "2026-12-03", force_refresh=False)
            results.append(pts)

        with patch("inlog_service.db.IS_POSTGRES", True):
            t1 = threading.Thread(target=worker)
            t2 = threading.Thread(target=worker)
            t1.start()
            t2.start()
            t1.join()
            t2.join()

        self.assertEqual(calls["n"], 1, "Single-flight deve fazer apenas 1 chamada HTTP concorrente")
        self.assertEqual(len(results), 2)
        self.assertEqual(len(results[0]), 1)
        self.assertEqual(len(results[1]), 1)

    def test_construir_raw_cidade_inclui_vias_manuais_como_sistema(self):
        segs = [
            {
                "id": 1,
                "fid": 1,
                "nome_rua": "Rua A",
                "setor": "SCDD 01",
                "setores_json": '["SCDD 01"]',
                "setores": ["SCDD 01"],
                "bairro": "Centro",
                "edge_key": "1-2",
                "tipo": "COLETA",
                "is_manual": False,
                "is_priority": False,
                "extensao_m": 800.0,
                "geom_json": "[[0,0],[1,1]]",
            },
            {
                "id": 2,
                "fid": 2,
                "nome_rua": "Beco Manual",
                "setor": "SCDD 01",
                "setores_json": '["SCDD 01"]',
                "setores": ["SCDD 01"],
                "bairro": "Centro",
                "edge_key": "2-3",
                "tipo": "MANUAL",
                "is_manual": True,
                "is_priority": False,
                "extensao_m": 200.0,
                "geom_json": "[[1,1],[2,2]]",
            },
        ]
        # Rua A não coletada em 100m? Não: Rua A coletada (800m), Beco Manual não coletado (200m) -> sistema = 80.00%
        # Antes da correção, fechamento ignorava Beco Manual e mostrava 100.00% (divergindo em 20 p.p.!).
        fake_engine = MagicMock()
        fake_engine.inlog.is_configured.return_value = True
        fake_engine.processar_ou_obter_auditoria.return_value = {
            "resumo": {"pct_cobertura": 80.0},
            "detalhes_map": {
                1: ("collected", ["ABC-1234"]),
                2: ("not_collected", []),
            },
        }

        with (
            patch.object(fc, "_carregar_segmentos_e_centro", return_value=(segs, (-15.6, -56.1))),
            patch.object(fc, "_auditoria_cache_id", return_value=None),
            patch.object(fc, "_placas_coleta_domiciliar", return_value=set()),
        ):
            raw = fc.construir_raw_cidade(
                engine=fake_engine,
                contrato_id="cuiaba",
                inicio_iso="2026-12-03",
                fim_iso="2026-12-03",
                operacao="COLETA",
                incluir_geometria=False,
            )

        self.assertEqual(raw["geral"]["HEATMAP_HISTORY"]["dates"], ["2026-12-03"])
        self.assertEqual(raw["geral"]["HEATMAP_HISTORY"]["pcts"], [80.0])
        self.assertAlmostEqual(raw["geral"]["HEATMAP_OVERALL"], 0.8, places=6)


if __name__ == "__main__":
    unittest.main()
