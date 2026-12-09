"""
Agente Local GIS Eyes (clientetvt4.exe) — 100% Standalone (somente Python padrão).

Permite que o navegador do usuário no Windows (acessando o Sistema LC deployado
no Railway/nuvem) envie o Shapefile do Setor (.zip) para:
    http://127.0.0.1:18765/atualizar-setor

O agente abre o clientetvt4.exe no Windows, faz login (LOCAR / GABRIELLIMA / inlog2026),
abre Cadastros -> GIS -> Importador, carrega o .shp do setor, seleciona os 7 combos
(DOMICILIAR F2 para Cuiabá, DOMICILIAR F1 para as demais cidades), clica em Processar,
confirma os diálogos de finalização e encerra o aplicativo.
"""

from __future__ import annotations

import base64
import ctypes
import ctypes.wintypes as _wt
import glob
import io
import json
import os
import re
import subprocess
import sys
import threading
import time
import zipfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Optional, Tuple

PORT = int(os.getenv("GISEYES_AGENT_PORT", "18765"))
GISEYES_DEFAULT_EMPRESA = os.getenv("GISEYES_EMPRESA", "LOCAR").strip()
GISEYES_DEFAULT_USER = os.getenv("GISEYES_USER", "GABRIELLIMA").strip()
GISEYES_DEFAULT_PASS = os.getenv("GISEYES_PASS", "inlog2026").strip()

_GISEYES_SESSION_LOCK = threading.Lock()
_GISEYES_SESSION: Dict[str, Any] = {
    "proc": None,
    "pid": None,
    "main_hwnd": None,
}
_CANCEL_EVENT = threading.Event()


def encerrar_sessao_giseyes() -> Dict[str, Any]:
    """Encerra imediatamente o clientetvt4.exe em sessão persistente (fim de lote ou emergência)."""
    _CANCEL_EVENT.set()
    encerrado = False
    with _GISEYES_SESSION_LOCK:
        proc = _GISEYES_SESSION.get("proc")
        _GISEYES_SESSION["proc"] = None
        _GISEYES_SESSION["pid"] = None
        _GISEYES_SESSION["main_hwnd"] = None
    if proc is not None and proc.poll() is None:
        encerrado = True
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    return {"sucesso": True, "encerrado": encerrado}


def localizar_clientetvt4_exe() -> Optional[str]:
    """Localiza o executável clientetvt4.exe instalado nesta máquina Windows."""
    home = os.path.expanduser("~")
    candidatos = [
        os.getenv("GISEYES_EXE_PATH", "").strip(),
        os.path.join(home, "Downloads", "GisEyes", "GisEyes", "clientetvt4.exe"),
        os.path.join(home, "Downloads", "GisEyes", "clientetvt4.exe"),
        os.path.join(home, "Downloads", "FS - DIE", "FS - DIE", "GisEyes", "clientetvt4.exe"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "GisEyes", "clientetvt4.exe"),
        r"C:\GisEyes\clientetvt4.exe",
        r"C:\Program Files (x86)\GisEyes\clientetvt4.exe",
        r"C:\Program Files\GisEyes\clientetvt4.exe",
    ]
    for p in candidatos:
        if p and os.path.isfile(p):
            return p
    for pattern in (
        os.path.join(home, "Downloads", "**", "clientetvt4.exe"),
        os.path.join(home, "Desktop", "**", "clientetvt4.exe"),
    ):
        for p in glob.iglob(pattern, recursive=True):
            if os.path.isfile(p):
                return p
    return None


def ler_colunas_dbf(shp_path: str) -> List[str]:
    """Lê os nomes das colunas diretamente do arquivo .dbf (formato dBASE III) sem dependências externas."""
    dbf_path = os.path.splitext(shp_path)[0] + ".dbf"
    if not os.path.isfile(dbf_path):
        raise FileNotFoundError(f"Arquivo .dbf correspondente não encontrado: {dbf_path}")
    cols: List[str] = []
    with open(dbf_path, "rb") as f:
        f.seek(32)
        while True:
            rec = f.read(32)
            if not rec or len(rec) < 32 or rec[0] == 0x0D:
                break
            name = rec[:11].split(b"\x00", 1)[0].decode("latin1", "ignore").strip()
            if name:
                cols.append(name)
    return cols


def _safe_filename(texto: str, fallback: str = "Setor.zip") -> str:
    s = re.sub(r'[<>:"/\\|?*]+', "_", str(texto or "").strip())
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s or fallback


@contextmanager
def _preparar_shape_setor_em_downloads(
    zip_setor_bytes: bytes,
    zip_filename: Optional[str] = None,
    log_cb: Optional[Callable[[str], None]] = None,
):
    """
    Salva o .zip do setor atualizado na pasta Downloads e extrai os arquivos em
    Downloads/Setores_Inlog/<pasta>, sobrescrevendo qualquer versão antiga desse setor.
    """
    downloads_dir = os.path.join(os.path.expanduser("~"), "Downloads")
    os.makedirs(downloads_dir, exist_ok=True)
    extract_root = os.path.join(downloads_dir, "Setores_Inlog")
    os.makedirs(extract_root, exist_ok=True)

    with zipfile.ZipFile(io.BytesIO(zip_setor_bytes)) as zf:
        shp_entries = [n for n in zf.namelist() if n.lower().endswith(".shp")]
        if not shp_entries:
            raise RuntimeError("Nenhum arquivo .shp encontrado dentro do ZIP do setor.")
        shp_arc = shp_entries[0]
        shp_base = os.path.basename(shp_arc)
        shp_stem = os.path.splitext(shp_base)[0]
        sub_dir = os.path.dirname(shp_arc).strip("/\\")

        zname = _safe_filename(zip_filename or f"{shp_stem}.zip", fallback="Setor.zip")
        if not zname.lower().endswith(".zip"):
            zname += ".zip"
        zip_dl_path = os.path.join(downloads_dir, zname)
        with open(zip_dl_path, "wb") as fz:
            fz.write(zip_setor_bytes)

        target_dir = os.path.join(extract_root, sub_dir) if sub_dir else extract_root
        os.makedirs(target_dir, exist_ok=True)
        for ext in (".shp", ".shx", ".dbf", ".prj", ".cpg", ".qix", ".sbn", ".sbx"):
            old_f = os.path.join(target_dir, f"{shp_stem}{ext}")
            if os.path.isfile(old_f):
                try:
                    os.remove(old_f)
                except OSError:
                    pass

        for member in zf.infolist():
            if member.is_dir():
                continue
            fname = os.path.basename(member.filename)
            if not fname:
                continue
            dest = os.path.join(target_dir, fname)
            with zf.open(member, "r") as src_m, open(dest, "wb") as dst_m:
                dst_m.write(src_m.read())

        shp_dl_path = os.path.join(target_dir, shp_base)
        if not os.path.isfile(shp_dl_path):
            raise RuntimeError(f"Falha ao extrair '{shp_base}' em Downloads.")

    if log_cb:
        log_cb(f"💾 Shape do Setor salvo em Downloads: {zip_dl_path}")
        log_cb(f"📂 Extraído para importação em Downloads: {shp_dl_path}")
    yield zip_dl_path, shp_dl_path


def atualizar_setor_clientetvt4(
    zip_setor_bytes: bytes,
    contrato_id: str,
    zip_filename: Optional[str] = None,
    empresa: str = GISEYES_DEFAULT_EMPRESA,
    usuario: str = GISEYES_DEFAULT_USER,
    senha: str = GISEYES_DEFAULT_PASS,
    log_cb: Optional[Callable[[str], None]] = None,
    manter_aberto: bool = False,
) -> Dict[str, Any]:
    def _log(msg: str) -> None:
        if log_cb:
            log_cb(msg)

    def _chk_cancel() -> None:
        if _CANCEL_EVENT.is_set():
            raise RuntimeError("Tarefa interrompida pelo usuário (botão de emergência).")

    if os.name != "nt" or sys.platform != "win32":
        raise RuntimeError("Este agente local só pode ser executado no Windows.")

    exe_path = localizar_clientetvt4_exe()
    if not exe_path:
        raise FileNotFoundError(
            "Executável 'clientetvt4.exe' não encontrado no PC. "
            "Extraia a pasta GisEyes na sua pasta Downloads."
        )

    cid = str(contrato_id or "").lower().strip()
    operacao_nome = "DOMICILIAR F2" if cid == "cuiaba" else "DOMICILIAR F1"
    operacao_idx = 14 if cid == "cuiaba" else 0

    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(_wt.BOOL, _wt.HWND, _wt.LPARAM)
    WM_SETTEXT = 0x000C
    WM_GETTEXT = 0x000D
    WM_GETTEXTLENGTH = 0x000E
    WM_CHAR = 0x0102
    WM_LBUTTONDOWN = 0x0201
    WM_LBUTTONUP = 0x0202
    WM_MOUSEMOVE = 0x0200
    WM_KEYDOWN = 0x0100
    WM_KEYUP = 0x0101
    WM_COMMAND = 0x0111
    VK_UP = 0x26
    VK_DOWN = 0x28

    def _get_text(hwnd: int) -> str:
        ln = user32.SendMessageW(hwnd, WM_GETTEXTLENGTH, 0, 0)
        b = ctypes.create_unicode_buffer(max(256, ln + 2))
        user32.SendMessageW(hwnd, WM_GETTEXT, len(b), ctypes.byref(b))
        return b.value

    def _get_cls(hwnd: int) -> str:
        b = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(hwnd, b, 256)
        return b.value

    def _get_rect(hwnd: int) -> Tuple[int, int, int, int]:
        rc = _wt.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rc))
        return (rc.left, rc.top, rc.right, rc.bottom)

    def _click(hwnd: int, x: Optional[int] = None, y: Optional[int] = None) -> None:
        rc = _get_rect(hwnd)
        cx = max(4, (rc[2] - rc[0]) // 2) if x is None else x
        cy = max(4, (rc[3] - rc[1]) // 2) if y is None else y
        lparam = (cy << 16) | (cx & 0xFFFF)
        user32.PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam)
        time.sleep(0.05)
        user32.PostMessageW(hwnd, WM_LBUTTONDOWN, 1, lparam)
        time.sleep(0.05)
        user32.PostMessageW(hwnd, WM_LBUTTONUP, 0, lparam)

    def _type_edit(hwnd: int, text: str) -> None:
        user32.SendMessageW(hwnd, WM_SETTEXT, 0, ctypes.c_wchar_p(""))
        for _ in range(30):
            user32.SendMessageW(hwnd, WM_CHAR, 0x08, 0)
        for ch in text:
            user32.SendMessageW(hwnd, WM_CHAR, ord(ch), 0)

    def _find_popup_datalist(pid: int) -> Tuple[Optional[int], Optional[Tuple[int, int, int, int]]]:
        found: List[Tuple[int, Tuple[int, int, int, int]]] = []

        def _cb(hwnd, _lp):
            p = _wt.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
            if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "TbsPopupDataList":
                found.append((hwnd, _get_rect(hwnd)))
            return True

        user32.EnumWindows(WNDENUMPROC(_cb), 0)
        return found[0] if found else (None, None)

    def _select_combo_index(pid: int, combo_hwnd: int, target_index: int) -> None:
        rc = _get_rect(combo_hwnd)
        w, h = rc[2] - rc[0], rc[3] - rc[1]
        _click(combo_hwnd, w - 10, h // 2)
        time.sleep(0.30)
        pop_hwnd, _ = _find_popup_datalist(pid)
        if pop_hwnd:
            _click(pop_hwnd, 40, 10)
            time.sleep(0.20)
        for _ in range(35):
            user32.SendMessageW(combo_hwnd, WM_KEYDOWN, VK_UP, 0)
            user32.SendMessageW(combo_hwnd, WM_KEYUP, VK_UP, 0)
        for _ in range(target_index):
            user32.SendMessageW(combo_hwnd, WM_KEYDOWN, VK_DOWN, 0)
            user32.SendMessageW(combo_hwnd, WM_KEYUP, VK_DOWN, 0)
        time.sleep(0.15)

    with _preparar_shape_setor_em_downloads(zip_setor_bytes, zip_filename=zip_filename, log_cb=_log) as (zip_dl_path, shp_path):
        dbf_cols = ler_colunas_dbf(shp_path)

        def _col_rev_idx(col_name: str) -> int:
            if col_name not in dbf_cols:
                raise RuntimeError(f"Coluna '{col_name}' ausente no Shapefile de setor ({dbf_cols}).")
            return len(dbf_cols) - 1 - dbf_cols.index(col_name)

        _chk_cancel()
        proc: Optional[subprocess.Popen] = None
        pid: Optional[int] = None
        main_hwnd: Optional[int] = None
        reutilizado = False
        sucesso_exec = False

        with _GISEYES_SESSION_LOCK:
            sess_proc = _GISEYES_SESSION.get("proc")
            sess_pid = _GISEYES_SESSION.get("pid")
            sess_hwnd = _GISEYES_SESSION.get("main_hwnd")
            if (
                sess_proc is not None
                and sess_proc.poll() is None
                and sess_pid
                and sess_hwnd
                and user32.IsWindow(sess_hwnd)
            ):
                proc = sess_proc
                pid = int(sess_pid)
                main_hwnd = int(sess_hwnd)
                reutilizado = True

        try:
            if reutilizado:
                _log(f"⚡ Reaproveitando GIS Eyes já aberto e logado (PID {pid}) — sem fechar nem relogar...")
            else:
                _log(f"🖥️ Abrindo GIS Eyes ({os.path.basename(exe_path)}) e conectando como {empresa}/{usuario}...")
                proc = subprocess.Popen([exe_path], cwd=os.path.dirname(exe_path))
                pid = proc.pid

                # 1. Aguardar tela de Login (TfrmLoginSistema)
                login_hwnd = None
                main_hwnd = None
                for _ in range(40):
                    _chk_cancel()
                    if proc.poll() is not None:
                        raise RuntimeError("clientetvt4.exe encerrou inesperadamente durante a abertura.")
                    time.sleep(1.0)

                    def _find_login(hwnd, _lp):
                        nonlocal login_hwnd, main_hwnd
                        p = _wt.DWORD()
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                        if p.value != pid:
                            return True
                        cls = _get_cls(hwnd)
                        if cls == "TfrmPricipalClienteTVT4" and user32.IsWindowVisible(hwnd):
                            main_hwnd = hwnd
                        elif cls == "TfrmLoginSistema" and user32.IsWindowVisible(hwnd):
                            login_hwnd = hwnd
                        return True

                    user32.EnumWindows(WNDENUMPROC(_find_login), 0)
                    if login_hwnd and main_hwnd:
                        break

                if not login_hwnd or not main_hwnd:
                    raise RuntimeError("Tempo esgotado aguardando a tela de login (Entrada de Usuários) do GIS Eyes.")

                l_children: List[Tuple[int, str, str, Tuple[int, int, int, int]]] = []

                def _enum_login(ch, _lp):
                    l_children.append((ch, _get_cls(ch), _get_text(ch), _get_rect(ch)))
                    return True

                user32.EnumChildWindows(login_hwnd, WNDENUMPROC(_enum_login), 0)
                edits = sorted([c for c in l_children if c[1] == "TbsSkinEdit"], key=lambda x: x[3][1])
                pwds = [c for c in l_children if c[1] == "TbsSkinPasswordEdit"]
                ok_btns = [c for c in l_children if c[1] == "TbsSkinButton" and "OK" in c[2].upper()]
                if len(edits) < 2 or not pwds or not ok_btns:
                    raise RuntimeError("Controles da tela de login do GIS Eyes não reconhecidos.")

                _type_edit(edits[0][0], empresa)
                _type_edit(edits[1][0], usuario)
                _type_edit(pwds[0][0], senha)
                _click(ok_btns[0][0])

                # 2. Aguardar conclusão do login e sumiço de TfrmAguarde
                logged_ok = False
                for _ in range(30):
                    _chk_cancel()
                    time.sleep(1.0)
                    st_texts: List[str] = []

                    def _enum_st(ch, _lp):
                        if _get_cls(ch) == "TbsSkinStatusPanel":
                            st_texts.append(_get_text(ch))
                        return True

                    user32.EnumChildWindows(main_hwnd, WNDENUMPROC(_enum_st), 0)
                    aguarde_or_login = False
                    err_popups: List[Tuple[int, str]] = []

                    def _chk_wait(hwnd, _lp):
                        nonlocal aguarde_or_login
                        p = _wt.DWORD()
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                        if p.value != pid or not user32.IsWindowVisible(hwnd):
                            return True
                        cls = _get_cls(hwnd)
                        if cls in ("TfrmAguarde", "TfrmLoginSistema"):
                            aguarde_or_login = True
                        elif cls == "TbsMessageForm":
                            err_popups.append((hwnd, _get_text(hwnd)))
                        return True

                    user32.EnumWindows(WNDENUMPROC(_chk_wait), 0)
                    if err_popups:
                        raise RuntimeError(f"GIS Eyes exibiu alerta no login: {err_popups[0][1]}")
                    if not aguarde_or_login and any("LOCAR" in t.upper() for t in st_texts):
                        logged_ok = True
                        break

                if not logged_ok:
                    raise RuntimeError("Login no GIS Eyes não completou dentro do tempo limite.")

                _log(f"🔓 Login no GIS Eyes concluído ({empresa}/{usuario}). Abrindo Cadastros -> GIS -> Importador...")
                time.sleep(0.8)

            # 3. Verificar se Importador GIS já está aberto; se não estiver, abrir Cadastros -> GIS -> Importador
            def _despachar_mensagens_abertas(max_wait_s: float = 1.0) -> List[str]:
                confirmadas_loc: List[str] = []
                t_fim = time.time() + max_wait_s
                while True:
                    msgs_loc: List[Tuple[int, str, Optional[int]]] = []

                    def _f_m(hwnd, _lp):
                        p = _wt.DWORD()
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                        if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "TbsMessageForm":
                            ok_b = None

                            def _f_b(ch, _lp2):
                                nonlocal ok_b
                                if _get_cls(ch) == "TbsSkinButton" and _get_text(ch).upper() in ("OK", "SIM"):
                                    ok_b = ch
                                return True

                            user32.EnumChildWindows(hwnd, WNDENUMPROC(_f_b), 0)
                            msgs_loc.append((hwnd, _get_text(hwnd), ok_b))
                        return True

                    user32.EnumWindows(WNDENUMPROC(_f_m), 0)
                    if msgs_loc:
                        for m_hwnd, m_title, ok_b in msgs_loc:
                            confirmadas_loc.append(m_title or "Informação")
                            _log(f"💬 Diálogo GIS Eyes: '{m_title}' -> clicando OK...")
                            if ok_b:
                                _click(ok_b)
                            else:
                                user32.PostMessageW(m_hwnd, WM_KEYDOWN, 0x0D, 0)
                        time.sleep(0.8)
                        t_fim = time.time() + 1.2
                        continue
                    if time.time() >= t_fim:
                        break
                    time.sleep(0.35)
                return confirmadas_loc

            if reutilizado:
                _despachar_mensagens_abertas(max_wait_s=0.6)
                try:
                    user32.ShowWindow(main_hwnd, 9)  # SW_RESTORE
                    user32.SetForegroundWindow(main_hwnd)
                except Exception:
                    pass
                time.sleep(0.3)

            def _achar_botoes_importador() -> Tuple[Optional[int], Optional[int]]:
                b_ab = None
                b_pr = None

                def _find_imp_now(ch, _lp):
                    nonlocal b_ab, b_pr
                    if user32.IsWindowVisible(ch) and _get_cls(ch) == "TbsSkinButton":
                        t = _get_text(ch)
                        if t == "Abrir":
                            b_ab = ch
                        elif t == "Processar":
                            b_pr = ch
                    return True

                user32.EnumChildWindows(main_hwnd, WNDENUMPROC(_find_imp_now), 0)
                return b_ab, b_pr

            btn_abrir, btn_processar = _achar_botoes_importador()
            if btn_abrir and btn_processar:
                _log("📂 Tela do Importador GIS já aberta — selecionando próximo shapefile...")
            else:
                menubar_hwnd = None

                def _find_menu(ch, _lp):
                    nonlocal menubar_hwnd
                    if _get_cls(ch) == "TbsSkinMainMenuBar":
                        menubar_hwnd = ch
                    return True

                user32.EnumChildWindows(main_hwnd, WNDENUMPROC(_find_menu), 0)
                if not menubar_hwnd:
                    raise RuntimeError("Barra de menu principal do GIS Eyes não localizada.")

                for _tent_menu in range(2):
                    _chk_cancel()
                    _despachar_mensagens_abertas(max_wait_s=0.4)
                    try:
                        user32.SetForegroundWindow(main_hwnd)
                    except Exception:
                        pass
                    _click(menubar_hwnd, 70, 10)
                    time.sleep(0.75)
                    pop1 = None
                    pop1_rc = None

                    def _find_pop1(hwnd, _lp):
                        nonlocal pop1, pop1_rc
                        p = _wt.DWORD()
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                        if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "TbsSkinPopupWindow":
                            pop1 = hwnd
                            pop1_rc = _get_rect(hwnd)
                        return True

                    user32.EnumWindows(WNDENUMPROC(_find_pop1), 0)
                    if not pop1 or not pop1_rc:
                        time.sleep(0.5)
                        continue

                    _click(pop1, (pop1_rc[2] - pop1_rc[0]) // 2, int((pop1_rc[3] - pop1_rc[1]) * 5.5 / 8))
                    time.sleep(0.75)

                    pop2 = None
                    pop2_rc = None

                    def _find_pop2(hwnd, _lp):
                        nonlocal pop2, pop2_rc
                        p = _wt.DWORD()
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                        if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "TbsSkinPopupWindow" and hwnd != pop1:
                            pop2 = hwnd
                            pop2_rc = _get_rect(hwnd)
                        return True

                    user32.EnumWindows(WNDENUMPROC(_find_pop2), 0)
                    if not pop2 or not pop2_rc:
                        time.sleep(0.5)
                        continue

                    _click(pop2, (pop2_rc[2] - pop2_rc[0]) // 2, 14)

                    for _ in range(18):
                        _chk_cancel()
                        time.sleep(0.5)
                        btn_abrir, btn_processar = _achar_botoes_importador()
                        if btn_abrir and btn_processar:
                            break
                    if btn_abrir and btn_processar:
                        break

                if not btn_abrir or not btn_processar:
                    raise RuntimeError("Tela do Importador GIS não abriu corretamente.")

            # 4. Clicar em Abrir e enviar o .shp no diálogo #32770
            _chk_cancel()
            _click(btn_abrir)
            dlg_hwnd = None
            for _ in range(15):
                time.sleep(0.5)

                def _find_dlg(hwnd, _lp):
                    nonlocal dlg_hwnd
                    p = _wt.DWORD()
                    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                    if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "#32770" and _get_text(hwnd) == "Abrir":
                        dlg_hwnd = hwnd
                    return True

                user32.EnumWindows(WNDENUMPROC(_find_dlg), 0)
                if dlg_hwnd:
                    break
            if not dlg_hwnd:
                raise RuntimeError("Diálogo 'Abrir' de arquivo do Windows não apareceu.")

            edit_1148 = None
            btn_1 = None

            def _enum_dlg(ch, _lp):
                nonlocal edit_1148, btn_1
                cid_ctrl = user32.GetDlgCtrlID(ch)
                ccls = _get_cls(ch)
                if ccls == "Edit" and cid_ctrl == 1148:
                    edit_1148 = ch
                elif ccls == "Button" and cid_ctrl == 1:
                    btn_1 = ch
                return True

            user32.EnumChildWindows(dlg_hwnd, WNDENUMPROC(_enum_dlg), 0)
            if not edit_1148 or not btn_1:
                raise RuntimeError("Campo de caminho do arquivo no diálogo Abrir não encontrado.")

            user32.SendMessageW(edit_1148, WM_SETTEXT, 0, ctypes.c_wchar_p(shp_path))
            time.sleep(0.25)
            user32.SendMessageW(dlg_hwnd, WM_COMMAND, 1, btn_1)

            shp_base_low = os.path.basename(shp_path).lower()
            loaded_shp = False
            for _ in range(20):
                _chk_cancel()
                time.sleep(0.5)
                if not user32.IsWindowVisible(dlg_hwnd):
                    titles: List[str] = []

                    def _chk_imp(ch, _lp):
                        if _get_cls(ch) == "TbsSkinButton" or _get_cls(ch) == "TfrmImportadorShape":
                            if _get_cls(ch) == "TfrmImportadorShape":
                                titles.append(_get_text(ch))
                        return True

                    user32.EnumChildWindows(main_hwnd, WNDENUMPROC(_chk_imp), 0)
                    if any(shp_base_low in t.lower() or (not reutilizado and ".shp" in t.lower()) for t in titles):
                        loaded_shp = True
                        break
            if not loaded_shp:
                time.sleep(1.5)

            # 5. Mapear os 8 TbsSkinDBLookupComboBox da aba Setores
            combos: List[Tuple[int, Tuple[int, int, int, int]]] = []

            def _enum_combos(ch, _lp):
                if user32.IsWindowVisible(ch) and _get_cls(ch) == "TbsSkinDBLookupComboBox":
                    combos.append((ch, _get_rect(ch)))
                return True

            user32.EnumChildWindows(main_hwnd, WNDENUMPROC(_enum_combos), 0)
            combos.sort(key=lambda x: x[1][1])
            if len(combos) < 8:
                raise RuntimeError(f"Esperados 8 combos na aba Setores, encontrados {len(combos)}.")

            _log(f"⚙️ Mapeando colunas do setor e configurando Operação '{operacao_nome}' no GIS Eyes...")
            _select_combo_index(pid, combos[0][0], _col_rev_idx("SETOR"))
            _select_combo_index(pid, combos[1][0], 0)
            _select_combo_index(pid, combos[2][0], _col_rev_idx("APELIDO"))
            _select_combo_index(pid, combos[3][0], _col_rev_idx("IDENTIF"))
            _select_combo_index(pid, combos[4][0], _col_rev_idx("FREQUENCIA"))
            _select_combo_index(pid, combos[5][0], _col_rev_idx("MACRO"))
            _select_combo_index(pid, combos[7][0], operacao_idx)

            # 6. Garantir que nenhum popup de combo ficou aberto antes de clicar em Processar
            pop_rest, _ = _find_popup_datalist(pid)
            if pop_rest:
                user32.PostMessageW(pop_rest, WM_KEYDOWN, 0x1B, 0)  # VK_ESCAPE
                time.sleep(0.15)
            try:
                user32.SetForegroundWindow(main_hwnd)
            except Exception:
                pass
            time.sleep(0.15)

            # Clicar em Processar e confirmar os diálogos TbsMessageForm
            _log("🚀 Clicando em Processar no GIS Eyes para gravar o setor na base Inlog...")
            _click(btn_processar)

            def _tem_aguarde_ativo() -> bool:
                achou_ag = False

                def _cb_ag(hwnd, _lp):
                    nonlocal achou_ag
                    p = _wt.DWORD()
                    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
                    if p.value == pid and user32.IsWindowVisible(hwnd) and _get_cls(hwnd) == "TfrmAguarde":
                        achou_ag = True
                    return True

                user32.EnumWindows(WNDENUMPROC(_cb_ag), 0)
                return achou_ag

            mensagens_confirmadas: List[str] = []
            t_inicio_proc = time.time()
            deadline = t_inicio_proc + 120.0
            clicou_retry = False
            viu_aguarde = False
            while time.time() < deadline:
                _chk_cancel()
                time.sleep(0.6)
                if _tem_aguarde_ativo():
                    viu_aguarde = True
                achou = _despachar_mensagens_abertas(max_wait_s=0.1)
                if achou:
                    mensagens_confirmadas.extend(achou)
                    # Aguarda possível 2º diálogo tardio (ou enquanto TfrmAguarde ainda estiver ativo)
                    t_extra_fim = time.time() + 6.0
                    t_extra_max = time.time() + 30.0
                    while time.time() < t_extra_max:
                        _chk_cancel()
                        extras = _despachar_mensagens_abertas(max_wait_s=0.4)
                        if extras:
                            mensagens_confirmadas.extend(extras)
                            t_extra_fim = time.time() + 3.0
                        elif _tem_aguarde_ativo():
                            t_extra_fim = time.time() + 3.0
                        elif time.time() >= t_extra_fim:
                            break
                    break
                if (not clicou_retry) and (not viu_aguarde) and (time.time() - t_inicio_proc >= 5.0):
                    clicou_retry = True
                    pop_rest2, _ = _find_popup_datalist(pid)
                    if pop_rest2:
                        user32.PostMessageW(pop_rest2, WM_KEYDOWN, 0x1B, 0)
                        time.sleep(0.15)
                    try:
                        user32.SetForegroundWindow(main_hwnd)
                    except Exception:
                        pass
                    _click(btn_processar)

            if not mensagens_confirmadas:
                raise RuntimeError("Tempo esgotado aguardando confirmação final após clicar em Processar no GIS Eyes.")

            sucesso_exec = True
            _log(f"✅ Setor atualizado com sucesso no GIS Eyes (Operação: {operacao_nome})!")
            return {
                "sucesso": True,
                "operacao": operacao_nome,
                "shp_arquivo": os.path.basename(shp_path),
                "mensagens": mensagens_confirmadas,
                "reutilizado": reutilizado,
            }
        finally:
            deve_manter = (
                manter_aberto
                and sucesso_exec
                and proc is not None
                and proc.poll() is None
                and not _CANCEL_EVENT.is_set()
            )
            if deve_manter:
                with _GISEYES_SESSION_LOCK:
                    _GISEYES_SESSION["proc"] = proc
                    _GISEYES_SESSION["pid"] = pid
                    _GISEYES_SESSION["main_hwnd"] = main_hwnd
                _log("📌 GIS Eyes mantido aberto e logado para o próximo setor da fila.")
            else:
                with _GISEYES_SESSION_LOCK:
                    if _GISEYES_SESSION.get("proc") is proc:
                        _GISEYES_SESSION["proc"] = None
                        _GISEYES_SESSION["pid"] = None
                        _GISEYES_SESSION["main_hwnd"] = None
                if proc and proc.poll() is None:
                    try:
                        proc.terminate()
                        proc.wait(timeout=4)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass


class AgenteGisEyesHandler(BaseHTTPRequestHandler):
    def _cors_headers(self) -> None:
        origin = self.headers.get("Origin") or "*"
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin")

    def _send_json(self, obj: dict, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/health":
            exe = localizar_clientetvt4_exe()
            self._send_json({
                "ok": bool(exe),
                "exe": exe,
                "platform": sys.platform,
            })
            return
        self._send_json({"ok": False, "erro": "Rota não encontrada"}, status=404)

    def do_POST(self) -> None:
        rota = self.path.split("?", 1)[0]
        if rota == "/encerrar-sessao":
            res_enc = encerrar_sessao_giseyes()
            self._send_json(res_enc)
            return
        if rota != "/atualizar-setor":
            self._send_json({"sucesso": False, "erro": "Rota não encontrada"}, status=404)
            return
        try:
            _CANCEL_EVENT.clear()
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            dados = json.loads(body.decode("utf-8"))
            zip_b64 = str(dados.get("zip_setor_base64") or "").strip()
            contrato_id = str(dados.get("contrato_id") or "").lower().strip()
            zip_filename = str(dados.get("zip_filename") or "").strip() or None
            manter_aberto = bool(dados.get("manter_aberto", False))
            if not zip_b64 or not contrato_id:
                raise ValueError("zip_setor_base64 e contrato_id são obrigatórios.")
            zip_bytes = base64.b64decode(zip_b64)
            logs: List[str] = []
            def _log_fn(m: str) -> None:
                logs.append(m)
                print(f"[GIS Eyes] {m}", flush=True)

            try:
                res = atualizar_setor_clientetvt4(
                    zip_setor_bytes=zip_bytes,
                    contrato_id=contrato_id,
                    zip_filename=zip_filename,
                    log_cb=_log_fn,
                    manter_aberto=manter_aberto,
                )
            except Exception as exc_prim:
                if _CANCEL_EVENT.is_set() or "emergência" in str(exc_prim).lower():
                    raise
                # Se falhou reaproveitando uma sessão antiga (ex.: diálogo residual), reinicia limpa e tenta 1 vez
                _log_fn(f"⚠️ Sessão GIS Eyes falhou ({exc_prim}). Reiniciando GIS Eyes limpo para tentar novamente...")
                encerrar_sessao_giseyes()
                _CANCEL_EVENT.clear()
                res = atualizar_setor_clientetvt4(
                    zip_setor_bytes=zip_bytes,
                    contrato_id=contrato_id,
                    zip_filename=zip_filename,
                    log_cb=_log_fn,
                    manter_aberto=manter_aberto,
                )
            self._send_json({"sucesso": True, "resultado": res, "logs": logs})
        except Exception as exc:
            print(f"[GIS Eyes ERRO] {exc}", flush=True)
            self._send_json({"sucesso": False, "erro": str(exc)}, status=500)

    def log_message(self, format: str, *args) -> None:
        print(f"[AGENTE GIS EYES] {self.address_string()} - {format % args}", flush=True)


def main() -> None:
    exe = localizar_clientetvt4_exe()
    print("=" * 68, flush=True)
    print(" LOCAR - AGENTE LOCAL GIS EYES (clientetvt4.exe)", flush=True)
    print(f" Escutando em: http://127.0.0.1:{PORT}", flush=True)
    print(f" Executável  : {exe or 'NÃO ENCONTRADO (extraia GisEyes em Downloads)'}", flush=True)
    print(" Mantenha esta janela aberta ao publicar rotas pelo Sistema LC web.", flush=True)
    print("=" * 68, flush=True)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), AgenteGisEyesHandler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
