"""
Gerador de PDFs individuais por cidade (Tempo Médio × Dia da Semana e Tempo de Jornada)
empacotados em um único arquivo .zip para download em lote (2 arquivos PDF por cidade).
"""

import io
import os
import re
import unicodedata
import zipfile
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple
from xml.sax.saxutils import escape as xml_esc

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

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOGO_PATH = os.path.join(BASE_DIR, "static", "logo-locar.png")

NOMES_DIAS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"]
NOMES_LONGOS = [
    "Segunda-feira",
    "Terça-feira",
    "Quarta-feira",
    "Quinta-feira",
    "Sexta-feira",
    "Sábado",
    "Domingo",
]
NOMES_MESES = [
    "Janeiro",
    "Fevereiro",
    "Março",
    "Abril",
    "Maio",
    "Junho",
    "Julho",
    "Agosto",
    "Setembro",
    "Outubro",
    "Novembro",
    "Dezembro",
]

# Paleta de cores consistente com o Painel Web
C_TEAL = colors.HexColor("#0F766E")
C_TEAL_DARK = colors.HexColor("#0D5E58")
C_SLATE_900 = colors.HexColor("#0F172A")
C_SLATE_700 = colors.HexColor("#334155")
C_SLATE_500 = colors.HexColor("#64748B")
C_SLATE_400 = colors.HexColor("#94A3B8")
C_BORDER = colors.HexColor("#CBD5E1")
C_BORDER_LIGHT = colors.HexColor("#E2E8F0")
C_BG_ZEBRA = colors.HexColor("#F8FAFC")
C_BG_MEDIA = colors.HexColor("#F1F5F9")
C_BG_FOOT = colors.HexColor("#ECFDF5")

C_OK_BG = colors.HexColor("#F0FDF4")
C_OK_BD = colors.HexColor("#16A34A")
C_OK_TXT = colors.HexColor("#059669")

C_WARN_BG = colors.HexColor("#FFFBEB")
C_WARN_BD = colors.HexColor("#D97706")
C_WARN_TXT = colors.HexColor("#B45309")

C_ERR_BG = colors.HexColor("#FEF2F2")
C_ERR_BD = colors.HexColor("#DC2626")
C_ERR_TXT = colors.HexColor("#B91C1C")

C_HI_BG = colors.HexColor("#EFF6FF")
C_HI_TXT = colors.HexColor("#1D4ED8")


def _slug_arquivo(texto: str) -> str:
    s = unicodedata.normalize("NFKD", str(texto or "cidade"))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[^A-Za-z0-9]+", "_", s).strip("_")
    return s or "cidade"


def _fmt_dur(seg: Any) -> str:
    try:
        s = max(0, int(round(float(seg or 0))))
    except Exception:
        s = 0
    h = s // 3600
    m = (s % 3600) // 60
    return f"{h:02d}h{m:02d}"


def _rotulo_mes(mes_iso: str) -> str:
    parts = str(mes_iso or "").split("-")
    if len(parts) == 2 and parts[1].isdigit():
        idx = int(parts[1]) - 1
        if 0 <= idx < 12:
            return f"{NOMES_MESES[idx]}/{parts[0]}"
    return str(mes_iso or "")


class _NumberedCanvas(rl_canvas.Canvas):
    """Canvas com rodapé padronizado e numeração Página X / Y."""

    def __init__(self, *args: Any, footer_left: str = "", footer_right: str = "", **kwargs: Any):
        super().__init__(*args, **kwargs)
        self._saved_page_states: List[Dict[str, Any]] = []
        self._footer_left = footer_left
        self._footer_right = footer_right

    def showPage(self) -> None:
        self._saved_page_states.append(dict(self.__dict__))
        self._startPage()

    def save(self) -> None:
        num_pages = len(self._saved_page_states)
        for state in self._saved_page_states:
            self.__dict__.update(state)
            self._draw_footer(num_pages)
            super().showPage()
        super().save()

    def _draw_footer(self, page_count: int) -> None:
        w, _ = self._pagesize
        self.saveState()
        self.setStrokeColor(C_BORDER_LIGHT)
        self.setLineWidth(0.6)
        self.line(10 * mm, 9.5 * mm, w - 10 * mm, 9.5 * mm)
        self.setFont("Helvetica", 7.5)
        self.setFillColor(C_SLATE_500)
        self.drawString(10 * mm, 6.2 * mm, self._footer_left)
        right_txt = f"{self._footer_right}  ·  Página {self._pageNumber} de {page_count}"
        self.drawRightString(w - 10 * mm, 6.2 * mm, right_txt)
        self.restoreState()


def _styles() -> Dict[str, ParagraphStyle]:
    return {
        "eyebrow": ParagraphStyle(
            "eyebrow", fontName="Helvetica-Bold", fontSize=7.5, leading=9.5, textColor=C_TEAL
        ),
        "title": ParagraphStyle(
            "title", fontName="Helvetica-Bold", fontSize=13.5, leading=16.5, textColor=C_SLATE_900
        ),
        "sub": ParagraphStyle(
            "sub", fontName="Helvetica", fontSize=8.0, leading=10.5, textColor=C_SLATE_500
        ),
        "meta": ParagraphStyle(
            "meta", fontName="Helvetica", fontSize=7.8, leading=10.5, textColor=C_SLATE_700, alignment=2
        ),
        "kpi_lbl": ParagraphStyle(
            "kpi_lbl", fontName="Helvetica-Bold", fontSize=6.8, leading=8.5, textColor=C_SLATE_500
        ),
        "kpi_val": ParagraphStyle(
            "kpi_val", fontName="Helvetica-Bold", fontSize=12.5, leading=15.0, textColor=C_SLATE_900
        ),
        "kpi_sub": ParagraphStyle(
            "kpi_sub", fontName="Helvetica", fontSize=7.2, leading=9.0, textColor=C_SLATE_500
        ),
        "leg": ParagraphStyle(
            "leg", fontName="Helvetica", fontSize=7.6, leading=10.0, textColor=C_SLATE_700
        ),
        "th": ParagraphStyle(
            "th", fontName="Helvetica-Bold", fontSize=8.0, leading=9.5, textColor=colors.white, alignment=1
        ),
        "th_l": ParagraphStyle(
            "th_l", fontName="Helvetica-Bold", fontSize=8.0, leading=9.5, textColor=colors.white, alignment=0
        ),
        "td_l": ParagraphStyle(
            "td_l", fontName="Helvetica", fontSize=7.8, leading=9.8, textColor=C_SLATE_900, alignment=0
        ),
        "td_c": ParagraphStyle(
            "td_c", fontName="Helvetica", fontSize=7.8, leading=9.6, textColor=C_SLATE_900, alignment=1
        ),
        "td_mut": ParagraphStyle(
            "td_mut", fontName="Helvetica", fontSize=8.0, leading=9.6, textColor=C_SLATE_400, alignment=1
        ),
    }


def _build_header(
    st: Dict[str, ParagraphStyle],
    page_w: float,
    titulo: str,
    subtitulo: str,
    cidade_nome: str,
    periodo_txt: str,
    turno_txt: str,
    plat_nome: str,
    gerado_em: str,
) -> Table:
    logo_cell: Any = ""
    logo_w = 0.0
    if os.path.exists(LOGO_PATH):
        try:
            img = RLImage(LOGO_PATH, width=26 * mm, height=9.5 * mm, kind="proportional")
            logo_cell = img
            logo_w = 29 * mm
        except Exception:
            logo_cell = ""
            logo_w = 0.0

    left_block = [
        Paragraph(xml_esc(f"{cidade_nome.upper()} · PAINEL COMPLETO DE TEMPOS & OPERAÇÃO"), st["eyebrow"]),
        Paragraph(xml_esc(titulo), st["title"]),
        Paragraph(xml_esc(subtitulo), st["sub"]),
    ]
    meta_html = (
        f"<b>Município:</b> {xml_esc(cidade_nome)}<br/>"
        f"<b>Período:</b> {xml_esc(periodo_txt)}<br/>"
        f"<b>Turno:</b> {xml_esc(turno_txt)}<br/>"
        f"<b>Fonte:</b> API {xml_esc(plat_nome)} · {xml_esc(gerado_em)}"
    )
    meta_p = Paragraph(meta_html, st["meta"])

    meta_w = 68 * mm
    if logo_w > 0:
        cols = [logo_w, page_w - logo_w - meta_w, meta_w]
        data = [[logo_cell, left_block, meta_p]]
    else:
        cols = [page_w - meta_w, meta_w]
        data = [[left_block, meta_p]]

    tbl = Table(data, colWidths=cols)
    tbl.setStyle(
        TableStyle(
            [
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("LEFTPADDING", (0, 0), (-1, -1), 0),
                ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                ("TOPPADDING", (0, 0), (-1, -1), 0),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                ("LINEBELOW", (0, 0), (-1, 0), 1.6, C_TEAL),
            ]
        )
    )
    return tbl


def _build_kpi_row(
    st: Dict[str, ParagraphStyle],
    page_w: float,
    items: List[Tuple[str, str, str, str]],
) -> Table:
    """items: lista de (label, valor, sub, kind['norm'|'ok'|'warn'|'err'])"""
    gap = 3 * mm
    card_w = (page_w - gap * (len(items) - 1)) / len(items)
    row_cells = []
    col_widths = []

    for idx, (lbl, val, sub, kind) in enumerate(items):
        bg = C_BG_ZEBRA
        bd = C_TEAL
        if kind == "err":
            bg, bd = C_ERR_BG, C_ERR_BD
        elif kind == "warn":
            bg, bd = C_WARN_BG, C_WARN_BD
        elif kind == "ok":
            bg, bd = C_OK_BG, C_OK_BD

        inner = Table(
            [
                [Paragraph(xml_esc(lbl), st["kpi_lbl"])],
                [Paragraph(xml_esc(val), st["kpi_val"])],
                [Paragraph(xml_esc(sub), st["kpi_sub"])],
            ],
            colWidths=[card_w],
        )
        inner.setStyle(
            TableStyle(
                [
                    ("BACKGROUND", (0, 0), (-1, -1), bg),
                    ("BOX", (0, 0), (-1, -1), 0.5, C_BORDER_LIGHT),
                    ("LINEBEFORE", (0, 0), (0, -1), 2.8, bd),
                    ("LEFTPADDING", (0, 0), (-1, -1), 7),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                    ("TOPPADDING", (0, 0), (0, 0), 5),
                    ("TOPPADDING", (0, 1), (-1, -1), 1),
                    ("BOTTOMPADDING", (0, -1), (-1, -1), 5),
                    ("BOTTOMPADDING", (0, 0), (-1, -2), 1),
                ]
            )
        )
        row_cells.append(inner)
        col_widths.append(card_w)
        if idx < len(items) - 1:
            row_cells.append("")
            col_widths.append(gap)

    outer = Table([row_cells], colWidths=col_widths)
    outer.setStyle(
        TableStyle(
            [
                ("LEFTPADDING", (0, 0), (-1, -1), 0),
                ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                ("TOPPADDING", (0, 0), (-1, -1), 0),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ]
        )
    )
    return outer


def gerar_pdf_semana_cidade(
    cidade_nome: str,
    periodo_txt: str,
    turno_txt: str,
    plat_nome: str,
    setores: List[Dict[str, Any]],
    gerado_em: str,
) -> bytes:
    buf = io.BytesIO()
    margin_x = 10 * mm
    margin_top = 10 * mm
    margin_bot = 13 * mm
    page_size = landscape(A4)
    page_w = page_size[0] - 2 * margin_x

    doc = SimpleDocTemplate(
        buf,
        pagesize=page_size,
        leftMargin=margin_x,
        rightMargin=margin_x,
        topMargin=margin_top,
        bottomMargin=margin_bot,
        title=f"Tempo Médio × Dia da Semana — {cidade_nome} ({periodo_txt})",
    )
    st = _styles()

    tem_dom = any((s.get("por_dia_semana") or {}).get("6") for s in setores)
    cols_d = [0, 1, 2, 3, 4, 5, 6] if tem_dom else [0, 1, 2, 3, 4, 5]

    q_ma = 0
    q_ab = 0
    s_dia: Dict[int, float] = {}
    c_dia: Dict[int, int] = {}
    for s in setores:
        pds = s.get("por_dia_semana") or {}
        for wi in cols_d:
            c = pds.get(str(wi))
            if not c:
                continue
            s_dia[wi] = s_dia.get(wi, 0.0) + float(c.get("tempo_medio_s") or 0.0)
            c_dia[wi] = c_dia.get(wi, 0) + 1
            sd = c.get("status_desvio")
            if sd == "muito_abaixo":
                q_ma += 1
            elif sd == "abaixo":
                q_ab += 1

    min_d = None
    max_d = None
    for wi in cols_d:
        if not c_dia.get(wi):
            continue
        m = s_dia[wi] / c_dia[wi]
        if min_d is None or m < min_d[1]:
            min_d = (wi, m)
        if max_d is None or m > max_d[1]:
            max_d = (wi, m)

    story: List[Any] = []
    story.append(
        _build_header(
            st,
            page_w,
            f"Tempo Médio por Setor × Dia da Semana — {cidade_nome}",
            "Comparativo semanal do tempo efetivo médio por setor e desvios no mês",
            cidade_nome,
            periodo_txt,
            turno_txt,
            plat_nome,
            gerado_em,
        )
    )
    story.append(Spacer(1, 3.5 * mm))
    story.append(
        _build_kpi_row(
            st,
            page_w,
            [
                (
                    "MUITO ABAIXO (<= -20%)",
                    str(q_ma),
                    f"{q_ab} moderado(s) (-10% a -20%)",
                    "err" if q_ma > 0 else "ok",
                ),
                (
                    "DIA MAIS BAIXO (MÉDIA)",
                    _fmt_dur(min_d[1]) if min_d else "--",
                    NOMES_LONGOS[min_d[0]] if min_d else "",
                    "norm",
                ),
                (
                    "DIA MAIS LONGO (MÉDIA)",
                    _fmt_dur(max_d[1]) if max_d else "--",
                    NOMES_LONGOS[max_d[0]] if max_d else "",
                    "norm",
                ),
                (
                    "SETORES EXIBIDOS",
                    str(len(setores)),
                    f"no período {periodo_txt}",
                    "norm",
                ),
            ],
        )
    )
    story.append(Spacer(1, 2.5 * mm))
    story.append(
        Paragraph(
            '<font color="#B91C1C"><b>■</b></font> Muito abaixo (&le; -20%) &nbsp;&nbsp;&nbsp;'
            '<font color="#B45309"><b>■</b></font> Abaixo (-10% a -20%) &nbsp;&nbsp;&nbsp;'
            '<font color="#0F766E"><b>■</b></font> Normal &nbsp;&nbsp;&nbsp;'
            '<font color="#1D4ED8"><b>■</b></font> Muito acima (&ge; +20%)',
            st["leg"],
        )
    )
    story.append(Spacer(1, 2.5 * mm))

    # Tabela
    setor_col_w = 54 * mm
    media_col_w = 24 * mm
    day_col_w = (page_w - setor_col_w - media_col_w) / len(cols_d)
    col_widths = [setor_col_w, media_col_w] + [day_col_w] * len(cols_d)

    header_row = [Paragraph("Setor", st["th_l"]), Paragraph("Média Mês", st["th"])] + [
        Paragraph(NOMES_DIAS[wi], st["th"]) for wi in cols_d
    ]
    rows: List[List[Any]] = [header_row]
    tstyle_cmds: List[Any] = [
        ("BACKGROUND", (0, 0), (-1, 0), C_TEAL),
        ("GRID", (0, 0), (-1, -1), 0.4, C_BORDER_LIGHT),
        ("LINEBELOW", (0, 0), (-1, 0), 1.0, C_TEAL_DARK),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), 3.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5),
    ]

    for r_idx, s in enumerate(setores, start=1):
        if r_idx % 2 == 0:
            tstyle_cmds.append(("BACKGROUND", (0, r_idx), (0, r_idx), C_BG_ZEBRA))
        tstyle_cmds.append(("BACKGROUND", (1, r_idx), (1, r_idx), C_BG_MEDIA))

        turno_lbl = "Noturno" if s.get("turno") == "NOTURNO" else "Diurno"
        turno_cor = "#3730A3" if s.get("turno") == "NOTURNO" else "#854D0E"
        cod_html = (
            f"<b>{xml_esc(str(s.get('codigo') or ''))}</b> "
            f'<font size="6.5" color="{turno_cor}"><b>[{turno_lbl}]</b></font><br/>'
            f'<font size="6.6" color="#64748B">{int(s.get("dias_executados") or 0)}/{int(s.get("dias_previstos") or 0)}d'
            f' · {float(s.get("pct_cobertura") or 0.0):.1f}%</font>'
        )
        med_html = f"<b>{_fmt_dur(s.get('tempo_efetivo_medio_s'))}</b>"
        row_data: List[Any] = [Paragraph(cod_html, st["td_l"]), Paragraph(med_html, st["td_c"])]

        pds = s.get("por_dia_semana") or {}
        for c_i, wi in enumerate(cols_d, start=2):
            c = pds.get(str(wi))
            if not c:
                row_data.append(Paragraph("—", st["td_mut"]))
                if r_idx % 2 == 0:
                    tstyle_cmds.append(("BACKGROUND", (c_i, r_idx), (c_i, r_idx), C_BG_ZEBRA))
                continue
            sd = c.get("status_desvio") or "normal"
            desv = float(c.get("desvio_pct") or 0.0)
            tag = f"{'+' if desv > 0 else ''}{desv:.0f}%"
            qtd = int(c.get("qtd_dias") or 0)
            if sd == "muito_abaixo":
                bg_c, txt_hex = C_ERR_BG, "#B91C1C"
            elif sd == "abaixo":
                bg_c, txt_hex = C_WARN_BG, "#B45309"
            elif sd == "muito_acima":
                bg_c, txt_hex = C_HI_BG, "#1D4ED8"
            else:
                bg_c, txt_hex = colors.white, "#0F766E"
            tstyle_cmds.append(("BACKGROUND", (c_i, r_idx), (c_i, r_idx), bg_c))
            cell_html = (
                f'<font color="{txt_hex}"><b>{_fmt_dur(c.get("tempo_medio_s"))}</b></font><br/>'
                f'<font size="6.5" color="#64748B">{tag} · {qtd}x</font>'
            )
            row_data.append(Paragraph(cell_html, st["td_c"]))

        rows.append(row_data)

    if setores:
        med_ger = sum(float(s.get("tempo_efetivo_medio_s") or 0.0) for s in setores) / len(setores)
        foot_row: List[Any] = [
            Paragraph("<b>MÉDIA GERAL DOS SETORES</b>", st["td_l"]),
            Paragraph(f"<b>{_fmt_dur(med_ger)}</b>", st["td_c"]),
        ]
        for wi in cols_d:
            if c_dia.get(wi):
                foot_row.append(
                    Paragraph(
                        f'<b>{_fmt_dur(s_dia[wi] / c_dia[wi])}</b><br/><font size="6.5" color="#64748B">{c_dia[wi]} set.</font>',
                        st["td_c"],
                    )
                )
            else:
                foot_row.append(Paragraph("—", st["td_mut"]))
        f_idx = len(rows)
        rows.append(foot_row)
        tstyle_cmds.append(("BACKGROUND", (0, f_idx), (-1, f_idx), C_BG_FOOT))
        tstyle_cmds.append(("LINEABOVE", (0, f_idx), (-1, f_idx), 1.4, C_TEAL))

    tbl = Table(rows, colWidths=col_widths, repeatRows=1)
    tbl.setStyle(TableStyle(tstyle_cmds))
    story.append(tbl)

    doc.build(
        story,
        canvasmaker=lambda *a, **kw: _NumberedCanvas(
            *a,
            footer_left="Sistema LC · Tempo Médio × Dia da Semana",
            footer_right=f"{cidade_nome} · {periodo_txt}",
            **kw,
        ),
    )
    return buf.getvalue()


def gerar_pdf_jornada_cidade(
    cidade_nome: str,
    periodo_txt: str,
    turno_txt: str,
    plat_nome: str,
    setores: List[Dict[str, Any]],
    gerado_em: str,
) -> bytes:
    buf = io.BytesIO()
    margin_x = 10 * mm
    margin_top = 10 * mm
    margin_bot = 13 * mm
    page_size = landscape(A4)
    page_w = page_size[0] - 2 * margin_x

    doc = SimpleDocTemplate(
        buf,
        pagesize=page_size,
        leftMargin=margin_x,
        rightMargin=margin_x,
        topMargin=margin_top,
        bottomMargin=margin_bot,
        title=f"Tempo de Jornada — {cidade_nome} ({periodo_txt})",
    )
    st = _styles()

    LP = 30000.0  # 08h20
    LU = 37200.0  # 10h20

    def cls_j(v: float) -> str:
        if v > LU:
            return "urgencia"
        if v >= LP:
            return "hora_extra"
        return "padrao"

    def jan_c(c: Dict[str, Any]) -> float:
        if c.get("duracao_janela_media_s") is not None:
            return float(c.get("duracao_janela_media_s") or 0.0)
        return float(c.get("tempo_medio_s") or 0.0)

    tem_dom = any((s.get("por_dia_semana") or {}).get("6") for s in setores)
    cols_d = [0, 1, 2, 3, 4, 5, 6] if tem_dom else [0, 1, 2, 3, 4, 5]

    q_urg = 0
    q_ext = 0
    s_dia: Dict[int, float] = {}
    c_dia: Dict[int, int] = {}
    for s in setores:
        pds = s.get("por_dia_semana") or {}
        for wi in cols_d:
            c = pds.get(str(wi))
            if not c:
                continue
            j = jan_c(c)
            s_dia[wi] = s_dia.get(wi, 0.0) + j
            c_dia[wi] = c_dia.get(wi, 0) + 1
            st_j = cls_j(j)
            if st_j == "urgencia":
                q_urg += 1
            elif st_j == "hora_extra":
                q_ext += 1

    min_d = None
    max_d = None
    for wi in cols_d:
        if not c_dia.get(wi):
            continue
        m = s_dia[wi] / c_dia[wi]
        if min_d is None or m < min_d[1]:
            min_d = (wi, m)
        if max_d is None or m > max_d[1]:
            max_d = (wi, m)

    story: List[Any] = []
    story.append(
        _build_header(
            st,
            page_w,
            f"Tempo de Jornada (Entrada → Saída) × Dia da Semana — {cidade_nome}",
            "Controle de jornada operacional por setor · Padrão < 08h20 · Hora Extra 08h20–10h20 · Urgência > 10h20",
            cidade_nome,
            periodo_txt,
            turno_txt,
            plat_nome,
            gerado_em,
        )
    )
    story.append(Spacer(1, 3.5 * mm))
    story.append(
        _build_kpi_row(
            st,
            page_w,
            [
                (
                    "URGÊNCIA (> 10h20)",
                    str(q_urg),
                    f"{q_ext} hora extra (08h20–10h20)",
                    "err" if q_urg > 0 else ("warn" if q_ext > 0 else "ok"),
                ),
                (
                    "DIA MAIS CURTO (JORNADA)",
                    _fmt_dur(min_d[1]) if min_d else "--",
                    NOMES_LONGOS[min_d[0]] if min_d else "",
                    "norm",
                ),
                (
                    "DIA MAIS LONGO (JORNADA)",
                    _fmt_dur(max_d[1]) if max_d else "--",
                    NOMES_LONGOS[max_d[0]] if max_d else "",
                    "norm",
                ),
                (
                    "SETORES EXIBIDOS",
                    str(len(setores)),
                    f"no período {periodo_txt}",
                    "norm",
                ),
            ],
        )
    )
    story.append(Spacer(1, 2.5 * mm))
    story.append(
        Paragraph(
            '<font color="#0F766E"><b>■</b></font> Padrão (&lt; 08h20) &nbsp;&nbsp;&nbsp;'
            '<font color="#B45309"><b>■</b></font> Hora Extra / Preocupante (08h20 a 10h20) &nbsp;&nbsp;&nbsp;'
            '<font color="#B91C1C"><b>■</b></font> Urgência (&gt; 10h20)',
            st["leg"],
        )
    )
    story.append(Spacer(1, 2.5 * mm))

    setor_col_w = 54 * mm
    media_col_w = 24 * mm
    day_col_w = (page_w - setor_col_w - media_col_w) / len(cols_d)
    col_widths = [setor_col_w, media_col_w] + [day_col_w] * len(cols_d)

    header_row = [Paragraph("Setor", st["th_l"]), Paragraph("Média Mês", st["th"])] + [
        Paragraph(NOMES_DIAS[wi], st["th"]) for wi in cols_d
    ]
    rows: List[List[Any]] = [header_row]
    tstyle_cmds: List[Any] = [
        ("BACKGROUND", (0, 0), (-1, 0), C_TEAL),
        ("GRID", (0, 0), (-1, -1), 0.4, C_BORDER_LIGHT),
        ("LINEBELOW", (0, 0), (-1, 0), 1.0, C_TEAL_DARK),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), 3.0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.0),
    ]

    for r_idx, s in enumerate(setores, start=1):
        if r_idx % 2 == 0:
            tstyle_cmds.append(("BACKGROUND", (0, r_idx), (0, r_idx), C_BG_ZEBRA))

        dur_m = float(s.get("duracao_janela_s") or 0.0)
        st_m = cls_j(dur_m)
        if st_m == "urgencia":
            bg_m, txt_m = C_ERR_BG, "#B91C1C"
        elif st_m == "hora_extra":
            bg_m, txt_m = C_WARN_BG, "#B45309"
        else:
            bg_m, txt_m = C_BG_MEDIA, "#0F172A"
        tstyle_cmds.append(("BACKGROUND", (1, r_idx), (1, r_idx), bg_m))

        turno_lbl = "Noturno" if s.get("turno") == "NOTURNO" else "Diurno"
        turno_cor = "#3730A3" if s.get("turno") == "NOTURNO" else "#854D0E"
        hi_s = xml_esc(str(s.get("hora_inicio_hhmm") or "--:--"))
        hf_s = xml_esc(str(s.get("hora_fim_hhmm") or "--:--"))
        cod_html = (
            f"<b>{xml_esc(str(s.get('codigo') or ''))}</b> "
            f'<font size="6.5" color="{turno_cor}"><b>[{turno_lbl}]</b></font><br/>'
            f'<font size="6.5" color="#64748B">{int(s.get("dias_executados") or 0)}/{int(s.get("dias_previstos") or 0)}d'
            f" · {hi_s}→{hf_s}</font>"
        )
        med_html = f'<font color="{txt_m}"><b>{_fmt_dur(dur_m)}</b></font>'
        row_data: List[Any] = [Paragraph(cod_html, st["td_l"]), Paragraph(med_html, st["td_c"])]

        pds = s.get("por_dia_semana") or {}
        for c_i, wi in enumerate(cols_d, start=2):
            c = pds.get(str(wi))
            if not c:
                row_data.append(Paragraph("—", st["td_mut"]))
                if r_idx % 2 == 0:
                    tstyle_cmds.append(("BACKGROUND", (c_i, r_idx), (c_i, r_idx), C_BG_ZEBRA))
                continue
            j = jan_c(c)
            st_c = cls_j(j)
            exc = max(0.0, j - LP)
            if st_c == "urgencia":
                bg_c, txt_hex = C_ERR_BG, "#B91C1C"
            elif st_c == "hora_extra":
                bg_c, txt_hex = C_WARN_BG, "#B45309"
            else:
                bg_c, txt_hex = colors.white, "#0F766E"
            tstyle_cmds.append(("BACKGROUND", (c_i, r_idx), (c_i, r_idx), bg_c))
            ent = xml_esc(str(c.get("hora_inicio_media_hhmm") or "--:--"))
            sai = xml_esc(str(c.get("hora_fim_media_hhmm") or "--:--"))
            qtd = int(c.get("qtd_dias") or 0)
            exc_txt = f"+{_fmt_dur(exc)}" if exc > 0 else "Padrão"
            cell_html = (
                f'<font color="{txt_hex}"><b>{_fmt_dur(j)}</b></font><br/>'
                f'<font size="6.4" color="#64748B">{ent}→{sai}</font><br/>'
                f'<font size="6.3" color="#64748B">{exc_txt} · {qtd}x</font>'
            )
            row_data.append(Paragraph(cell_html, st["td_c"]))

        rows.append(row_data)

    if setores:
        med_ger = sum(float(s.get("duracao_janela_s") or 0.0) for s in setores) / len(setores)
        foot_row: List[Any] = [
            Paragraph("<b>MÉDIA GERAL DE JORNADA</b>", st["td_l"]),
            Paragraph(f"<b>{_fmt_dur(med_ger)}</b>", st["td_c"]),
        ]
        for wi in cols_d:
            if c_dia.get(wi):
                m = s_dia[wi] / c_dia[wi]
                st_f = cls_j(m)
                cor_f = "#B91C1C" if st_f == "urgencia" else ("#B45309" if st_f == "hora_extra" else "#0F172A")
                foot_row.append(
                    Paragraph(
                        f'<font color="{cor_f}"><b>{_fmt_dur(m)}</b></font><br/><font size="6.5" color="#64748B">{c_dia[wi]} set.</font>',
                        st["td_c"],
                    )
                )
            else:
                foot_row.append(Paragraph("—", st["td_mut"]))
        f_idx = len(rows)
        rows.append(foot_row)
        tstyle_cmds.append(("BACKGROUND", (0, f_idx), (-1, f_idx), C_BG_FOOT))
        tstyle_cmds.append(("LINEABOVE", (0, f_idx), (-1, f_idx), 1.4, C_TEAL))

    tbl = Table(rows, colWidths=col_widths, repeatRows=1)
    tbl.setStyle(TableStyle(tstyle_cmds))
    story.append(tbl)

    doc.build(
        story,
        canvasmaker=lambda *a, **kw: _NumberedCanvas(
            *a,
            footer_left="Sistema LC · Tempo de Jornada (Entrada → Saída)",
            footer_right=f"{cidade_nome} · {periodo_txt}",
            **kw,
        ),
    )
    return buf.getvalue()


def gerar_zip_pdfs_todas_cidades(payload: Dict[str, Any]) -> Tuple[bytes, str, int]:
    """
    Recebe os dados mensais consolidados de todas as cidades e gera um .zip contendo
    arquivos PDF individuais (2 PDFs por cidade: Tempo Médio + Tempo de Jornada).
    Retorna (zip_bytes, filename, total_pdfs).
    """
    mes_iso = str(payload.get("mes") or "").strip() or datetime.now().strftime("%Y-%m")
    mes_rotulo = _rotulo_mes(mes_iso)
    turno_sel = str(payload.get("turno") or "all").upper().strip()
    inc_semana = bool(payload.get("incSemana", True))
    inc_jornada = bool(payload.get("incJornada", True))
    cidades = payload.get("cidades") or []

    turno_txt = (
        "Somente Diurno"
        if turno_sel == "DIURNO"
        else ("Somente Noturno" if turno_sel == "NOTURNO" else "Todos os turnos")
    )
    gerado_em = datetime.now().strftime("%d/%m/%Y %H:%M")

    zbuf = io.BytesIO()
    total_pdfs = 0

    with zipfile.ZipFile(zbuf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for item in cidades:
            if not isinstance(item, dict):
                continue
            cid_id = str(item.get("id") or "").lower().strip()
            resumo = item.get("resumo") or {}
            cid_nome = str(resumo.get("contrato_nome") or item.get("nome") or cid_id or "Cidade").strip()
            setores_raw = item.get("setores") or []
            if turno_sel in ("DIURNO", "NOTURNO"):
                setores = [s for s in setores_raw if str(s.get("turno") or "").upper() == turno_sel]
            else:
                setores = list(setores_raw)

            if not setores:
                continue

            periodo_cid = str(resumo.get("rotulo_periodo") or "").strip()
            if not periodo_cid:
                di = resumo.get("data_inicio_fmt")
                df = resumo.get("data_fim_fmt")
                periodo_cid = f"{di} a {df}" if (di and df) else mes_rotulo

            eh_rascol = cid_id == "jaboatao" or str(resumo.get("contrato_id") or "").lower() == "jaboatao"
            plat_nome = "Rascol" if eh_rascol else "Inlog"

            slug_cid = _slug_arquivo(cid_nome)
            slug_mes = _slug_arquivo(mes_iso)

            if inc_semana:
                pdf_sem = gerar_pdf_semana_cidade(
                    cidade_nome=cid_nome,
                    periodo_txt=periodo_cid,
                    turno_txt=turno_txt,
                    plat_nome=plat_nome,
                    setores=setores,
                    gerado_em=gerado_em,
                )
                zf.writestr(f"{slug_cid}/{slug_cid}_-_Tempo_Medio_{slug_mes}.pdf", pdf_sem)
                total_pdfs += 1

            if inc_jornada:
                pdf_jor = gerar_pdf_jornada_cidade(
                    cidade_nome=cid_nome,
                    periodo_txt=periodo_cid,
                    turno_txt=turno_txt,
                    plat_nome=plat_nome,
                    setores=setores,
                    gerado_em=gerado_em,
                )
                zf.writestr(f"{slug_cid}/{slug_cid}_-_Tempo_de_Jornada_{slug_mes}.pdf", pdf_jor)
                total_pdfs += 1

    filename = f"PDFs_Painel_Tempos_Todas_Cidades_{_slug_arquivo(mes_iso)}.zip"
    return zbuf.getvalue(), filename, total_pdfs
