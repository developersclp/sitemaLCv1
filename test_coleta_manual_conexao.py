import os
import unittest

import engine
import malha_rotas


class TestColetaManualConexao(unittest.TestCase):
    def test_01_propagacao_bfs_rua_manual_inteira_e_ramal_em_t(self):
        """
        Rua normal concluída (nó 100-101) toca apenas o início do trecho manual M1 (101-102).
        M1 -> M2 -> M3 -> M4 -> M5 formam uma rua manual longa (500m),
        e M6 é um ramal manual em T que encosta no meio de M3 (sem compartilhar nó OSM).
        M7 é outra rua manual isolada a 1 km de distância.
        Resultado esperado: M1..M6 concluídas com placa 'ABC1D23'; M7 fora.
        """
        nos_coletados = {"100": {"ABC1D23"}, "101": {"ABC1D23"}}
        ponto_coletado_grid = {}

        manual_itens = [
            {"idx": 1, "edge_key": "101-102-0", "amostras": [(0.0, 0.0), (50.0, 0.0), (100.0, 0.0)], "seed_concluida": False, "placas": set()},
            {"idx": 2, "edge_key": "102-103-0", "amostras": [(100.0, 0.0), (150.0, 0.0), (200.0, 0.0)], "seed_concluida": False, "placas": set()},
            {"idx": 3, "edge_key": "103-104-0", "amostras": [(200.0, 0.0), (250.0, 0.0), (300.0, 0.0)], "seed_concluida": False, "placas": set()},
            {"idx": 4, "edge_key": "104-105-0", "amostras": [(300.0, 0.0), (350.0, 0.0), (400.0, 0.0)], "seed_concluida": False, "placas": set()},
            {"idx": 5, "edge_key": "105-106-0", "amostras": [(400.0, 0.0), (450.0, 0.0), (500.0, 0.0)], "seed_concluida": False, "placas": set()},
            # Ramal em T tocando o meio de M3 (250, 5) -> distância 5m <= 20m, sem edge_key compartilhada
            {"idx": 6, "edge_key": "900-901-0", "amostras": [(250.0, 5.0), (250.0, 60.0), (250.0, 120.0)], "seed_concluida": False, "placas": set()},
            # Rua manual isolada longe
            {"idx": 7, "edge_key": "800-801-0", "amostras": [(1500.0, 1500.0), (1600.0, 1500.0)], "seed_concluida": False, "placas": set()},
        ]

        res = engine.HeatmapEngine.propagar_vias_manuais_conectadas(
            manual_itens, nos_coletados, ponto_coletado_grid
        )

        self.assertEqual(set(res.keys()), {1, 2, 3, 4, 5, 6})
        for sid in (1, 2, 3, 4, 5, 6):
            self.assertEqual(res[sid], {"ABC1D23"})
        self.assertNotIn(7, res)

    def test_02_scdd_24_gpkg_real_preserva_82_manuais_e_propaga_mirueira_inteira(self):
        """
        Valida diretamente no arquivo real `Rotas Planejadas/OLINDA - DIURNO/rotas/SCDD 24.gpkg`:
        - 82 edge_keys manuais carregadas com is_manual=True
        - Ao concluir uma rua normal conectada à rua manual de 29 trechos em Mirueira,
          todos os 29 trechos são propagados como concluídos.
        """
        path = os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "Rotas Planejadas",
            "OLINDA - DIURNO",
            "rotas",
            "SCDD 24.gpkg",
        )
        self.assertTrue(os.path.isfile(path), "SCDD 24.gpkg não encontrado no repositório")

        arestas = malha_rotas.carregar_rota({"path": path, "mtime": os.path.getmtime(path)})
        por_ek = {}
        for a in arestas:
            ek = a["edge_key"]
            if ek not in por_ek:
                por_ek[ek] = dict(a)
            elif a["is_manual"]:
                por_ek[ek]["is_manual"] = True

        manuais = [a for a in por_ek.values() if a["is_manual"]]
        self.assertEqual(len(manuais), 82)

        # Identifica os 29 segmentos da rua manual em Mirueira (Sem Nome)
        mirueira = [a for a in manuais if a["bairro"] == "Mirueira" and a["nome"] == "Via Sem Nome"]
        self.assertGreaterEqual(len(mirueira), 29)

        # Monta manual_itens com amostras reais e simula 1 nó conectado de rua normal concluída
        eng = engine.HeatmapEngine()
        ref_lat, ref_lon = -7.99, -34.86
        manual_itens = []
        for idx, a in enumerate(manuais):
            manual_itens.append({
                "idx": a["edge_key"],
                "edge_key": a["edge_key"],
                "amostras": eng._amostrar_segmento_xy(a["coords"], ref_lat, ref_lon, passo_m=10.0),
                "seed_concluida": False,
                "placas": set(),
            })

        # Pega um nó de uma das pontas de Mirueira como se a rua normal adjacente tivesse sido concluída
        no_semente = eng._extrair_nos_edge_key(mirueira[0]["edge_key"])[0]
        res = eng.propagar_vias_manuais_conectadas(
            manual_itens,
            nos_coletados={no_semente: {"OLN-9999"}},
            ponto_coletado_grid={},
        )
        # Todos os trechos conectados ao componente de Mirueira devem ter sido concluídos
        concluidos_mirueira = [a["edge_key"] for a in mirueira if a["edge_key"] in res]
        self.assertGreaterEqual(len(concluidos_mirueira), 29)
        for ek in concluidos_mirueira:
            self.assertEqual(res[ek], {"OLN-9999"})


if __name__ == "__main__":
    unittest.main()
