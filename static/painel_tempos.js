/* ==========================================================================
   PAINEL COMPLETO DE GESTÃO DE TEMPOS & OPERAÇÃO (painel_tempos.js)
   - Integrado ao Link Compartilhado da Cidade (isolamento estrito) e Admin
   - Filtro por Dia Único ou Mês Consolidado
   - Relação Setores x Caminhões, Garagem, Trajetos (5 tipos), Aterro, Gantt 24h e Excel
   ========================================================================== */
(function () {
    'use strict';

    var state = {
        aberto: false,
        modo: 'dia',           // 'dia' | 'mes'
        cidade: 'cabo',
        data: '',
        mes: '',
        abaAtiva: 'setores',   // 'setores' | 'semana' | 'jornada' | 'caminhoes' | 'timeline' | 'ciclo' | 'insights'
        ganttModo: 'caminhao', // 'caminhao' | 'setor'
        turnoFiltro: 'all',
        setorFiltro: 'all',
        placaFiltro: 'all',
        busca: '',
        sortSetor: { col: 'codigo', dir: 1 },
        sortCam: { col: 'tempo_setor_s', dir: -1 },
        expandSetor: {},
        expandSemana: {},
        somenteAlertasSemana: false,
        expandJornada: {},
        somenteAlertasJornada: false,
        expandCam: {},
        jobId: null,
        pollTimer: null,
        dados: null,
        mesBackup: null        // guarda contexto mensal ao fazer drill-down de 1 dia
    };

    var COR_ESTADO = {
        SETOR: '#00A859',
        TRAJETO: '#2563EB',
        TRAJETO_DIURNO: '#2563EB',
        TRAJETO_NOTURNO: '#4F46E5',
        ATERRO: '#D97706',
        GARAGEM: '#64748B'
    };

    var NOME_ESTADO = {
        SETOR: 'Em Setor (Coleta)',
        TRAJETO: 'Trajeto / Deslocamento',
        TRAJETO_DIURNO: 'Trajeto Diurno (05h→17h)',
        TRAJETO_NOTURNO: 'Trajeto Noturno (17h→05h)',
        ATERRO: 'Aterro / Descarga',
        GARAGEM: 'Garagem / Base'
    };

    function $(id) { return document.getElementById(id); }
    function esc(s) {
        var d = document.createElement('div');
        d.textContent = s == null ? '' : String(s);
        return d.innerHTML;
    }
    function fmtDur(seg) {
        var s = Math.max(0, Math.round(Number(seg || 0)));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        return String(h).padStart(2, '0') + 'h' + String(m).padStart(2, '0');
    }
    function fmtDurMin(seg) {
        var s = Math.max(0, Math.round(Number(seg || 0)));
        if (s < 3600) return Math.round(s / 60) + ' min';
        return fmtDur(s);
    }
    function fmtPeso(kg) {
        var k = Number(kg || 0);
        if (k <= 0) return '0 kg';
        if (k >= 1000) return (k / 1000).toFixed(2).replace('.', ',') + ' t';
        return Math.round(k) + ' kg';
    }
    function hojeISO() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    function ontemISO() {
        var d = new Date(Date.now() - 86400000);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    function mesAtualISO() {
        return hojeISO().slice(0, 7);
    }
    function mesPassadoISO() {
        var d = new Date();
        d.setDate(1);
        d.setMonth(d.getMonth() - 1);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    }

    function getAuthInfo() {
        var lc = window.__SISTEMA_LC__;
        if (!lc) return { isShared: false, snapshot_id: '', token: '', cidade: 'cabo' };
        var shared = lc.isSharedLink && lc.isSharedLink();
        var auth = (lc.getSharedAuth && lc.getSharedAuth()) || {};
        return {
            isShared: Boolean(shared),
            snapshot_id: auth.snapshot_id || '',
            token: auth.token || '',
            cidade: auth.cidade || (lc.getCidadeAtual ? lc.getCidadeAtual() : 'cabo')
        };
    }

    function nomeCidade(cid) {
        var lc = window.__SISTEMA_LC__;
        var mapa = (lc && lc.getCidadesMapa && lc.getCidadesMapa()) || {};
        return mapa[cid] || (cid ? cid.toUpperCase() : 'Cidade');
    }

    function garantirOverlayDOM() {
        if ($('painelTemposOverlay')) return;
        var el = document.createElement('div');
        el.id = 'painelTemposOverlay';
        el.className = 'pt-overlay';
        el.innerHTML = [
            '<div class="pt-topbar">',
            '  <div class="pt-brand">',
            '    <div class="pt-brand-icon">⏱️</div>',
            '    <div class="pt-brand-text">',
            '      <h2>Painel Completo de Tempos & Operação</h2>',
            '      <p id="ptSubtituloTopo">Relação completa de setores, caminhões, trajetos, garagem e aterro</p>',
            '    </div>',
            '    <span id="ptCityLockPill" class="pt-city-lock-pill" style="display:none;"></span>',
            '  </div>',
            '  <div class="pt-topbar-actions">',
            '    <button type="button" class="pt-btn" id="ptBtnVoltarMes" style="display:none;background:#EFF6FF;color:#1D4ED8;border-color:#BFDBFE;">⬅ Voltar ao Mês</button>',
            '    <button type="button" class="pt-btn" id="ptBtnAtualizar">🔄 Atualizar</button>',
            '    <button type="button" class="pt-btn pt-btn-pdf-all" id="ptBtnPdfTodasCidades" title="Baixar PDF mensal consolidado de todas as cidades (Tempo Médio + Tempo de Jornada)">📚 PDF Todas Cidades</button>',
            '    <button type="button" class="pt-btn pt-btn-excel" id="ptBtnExportarExcel" disabled>📥 Exportar Excel (.xlsx)</button>',
            '    <button type="button" class="pt-btn pt-btn-close" id="ptBtnFechar">✕ Voltar ao Mapa</button>',
            '  </div>',
            '</div>',
            '<div class="pt-filterbar">',
            '  <div class="pt-filter-group-row">',
            '    <div class="pt-field" id="ptWrapSelectCidade">',
            '      <label for="ptSelectCidade">Cidade</label>',
            '      <select id="ptSelectCidade"></select>',
            '    </div>',
            '    <div class="pt-segmented">',
            '      <button type="button" class="pt-seg-btn active" data-modo="dia" id="ptModoDiaBtn">📅 Por Dia</button>',
            '      <button type="button" class="pt-seg-btn" data-modo="mes" id="ptModoMesBtn">🗓️ Por Mês</button>',
            '    </div>',
            '    <div class="pt-field" id="ptWrapData">',
            '      <label for="ptInputData">Data</label>',
            '      <input type="date" id="ptInputData" />',
            '    </div>',
            '    <div class="pt-field" id="ptWrapMes" style="display:none;">',
            '      <label for="ptInputMes">Mês</label>',
            '      <input type="month" id="ptInputMes" />',
            '    </div>',
            '    <div class="pt-quick-pills" id="ptQuickPills">',
            '      <button type="button" class="pt-quick-btn" data-q="hoje">Hoje</button>',
            '      <button type="button" class="pt-quick-btn" data-q="ontem">Ontem</button>',
            '      <button type="button" class="pt-quick-btn" data-q="mes_atual">Este Mês</button>',
            '      <button type="button" class="pt-quick-btn" data-q="mes_ant">Mês Passado</button>',
            '    </div>',
            '    <button type="button" class="pt-btn pt-btn-primary" id="ptBtnConsultar">🔍 Carregar</button>',
            '  </div>',
            '  <div class="pt-filter-group-row">',
            '    <div class="pt-field">',
            '      <label for="ptFilterTurno">Turno</label>',
            '      <select id="ptFilterTurno"><option value="all">Todos</option><option value="DIURNO">☀️ Diurno</option><option value="NOTURNO">🌙 Noturno</option></select>',
            '    </div>',
            '    <div class="pt-field">',
            '      <label for="ptFilterSetor">Setor</label>',
            '      <select id="ptFilterSetor"><option value="all">Todos os setores</option></select>',
            '    </div>',
            '    <div class="pt-field">',
            '      <label for="ptFilterPlaca">Caminhão</label>',
            '      <select id="ptFilterPlaca"><option value="all">Todos</option></select>',
            '    </div>',
            '    <div class="pt-field">',
            '      <input type="text" id="ptBuscaTexto" placeholder="🔎 Buscar setor, placa ou motorista..." style="width:185px;" />',
            '    </div>',
            '  </div>',
            '</div>',
            '<div class="pt-body" id="ptBody"></div>'
        ].join('');
        document.body.appendChild(el);
        bindEventosPainel();
    }

    function bindEventosPainel() {
        $('ptBtnFechar').addEventListener('click', fecharPainel);
        $('ptBtnAtualizar').addEventListener('click', function () { carregarDados(true); });
        $('ptBtnPdfTodasCidades').addEventListener('click', function () { abrirModalPdfTodasCidades(); });
        $('ptBtnConsultar').addEventListener('click', function () { state.mesBackup = null; $('ptBtnVoltarMes').style.display = 'none'; carregarDados(false); });
        $('ptBtnExportarExcel').addEventListener('click', exportarExcel);
        $('ptBtnVoltarMes').addEventListener('click', function () {
            if (!state.mesBackup) return;
            state.modo = 'mes';
            state.mes = state.mesBackup.mes;
            state.dados = state.mesBackup.dados;
            state.jobId = state.mesBackup.jobId;
            state.mesBackup = null;
            $('ptBtnVoltarMes').style.display = 'none';
            sincronizarControlesTopo();
            popularFiltrosLocais();
            renderizarTudo();
        });

        $('ptModoDiaBtn').addEventListener('click', function () { trocarModo('dia'); });
        $('ptModoMesBtn').addEventListener('click', function () { trocarModo('mes'); });

        document.querySelectorAll('#ptQuickPills .pt-quick-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var q = btn.getAttribute('data-q');
                state.mesBackup = null;
                $('ptBtnVoltarMes').style.display = 'none';
                if (q === 'hoje') { state.modo = 'dia'; state.data = hojeISO(); }
                else if (q === 'ontem') { state.modo = 'dia'; state.data = ontemISO(); }
                else if (q === 'mes_atual') { state.modo = 'mes'; state.mes = mesAtualISO(); }
                else if (q === 'mes_ant') { state.modo = 'mes'; state.mes = mesPassadoISO(); }
                sincronizarControlesTopo();
                carregarDados(false);
            });
        });

        $('ptSelectCidade').addEventListener('change', function () {
            state.cidade = this.value;
            state.mesBackup = null;
            $('ptBtnVoltarMes').style.display = 'none';
            carregarDados(false);
        });
        $('ptInputData').addEventListener('change', function () {
            state.data = this.value;
            state.mesBackup = null;
            $('ptBtnVoltarMes').style.display = 'none';
        });
        $('ptInputMes').addEventListener('change', function () {
            state.mes = this.value;
            state.mesBackup = null;
            $('ptBtnVoltarMes').style.display = 'none';
        });

        $('ptFilterTurno').addEventListener('change', function () { state.turnoFiltro = this.value; renderizarConteudoAba(); });
        $('ptFilterSetor').addEventListener('change', function () { state.setorFiltro = this.value; renderizarConteudoAba(); });
        $('ptFilterPlaca').addEventListener('change', function () { state.placaFiltro = this.value; renderizarConteudoAba(); });
        $('ptBuscaTexto').addEventListener('input', function () { state.busca = this.value.toLowerCase().trim(); renderizarConteudoAba(); });

        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && state.aberto) fecharPainel();
        });
    }

    function trocarModo(m) {
        state.modo = m === 'mes' ? 'mes' : 'dia';
        state.mesBackup = null;
        $('ptBtnVoltarMes').style.display = 'none';
        sincronizarControlesTopo();
        carregarDados(false);
    }

    function sincronizarControlesTopo() {
        var auth = getAuthInfo();
        var selCid = $('ptSelectCidade');
        var wrapCid = $('ptWrapSelectCidade');
        var lockPill = $('ptCityLockPill');

        if (auth.isShared) {
            state.cidade = auth.cidade || state.cidade;
            wrapCid.style.display = 'none';
            lockPill.style.display = 'inline-flex';
            lockPill.textContent = '🔒 Cidade Exclusiva: ' + nomeCidade(state.cidade);
            $('ptBtnAtualizar').style.display = 'none';
            if ($('ptBtnPdfTodasCidades')) $('ptBtnPdfTodasCidades').style.display = 'none';
        } else {
            lockPill.style.display = 'none';
            wrapCid.style.display = 'flex';
            $('ptBtnAtualizar').style.display = 'inline-flex';
            if ($('ptBtnPdfTodasCidades')) $('ptBtnPdfTodasCidades').style.display = 'inline-flex';
            if (selCid.options.length === 0) {
                var lc = window.__SISTEMA_LC__;
                var mapa = (lc && lc.getCidadesMapa && lc.getCidadesMapa()) || {};
                Object.keys(mapa).forEach(function (k) {
                    if (k === 'all') return;
                    var opt = document.createElement('option');
                    opt.value = k;
                    opt.textContent = mapa[k];
                    selCid.appendChild(opt);
                });
            }
            if (!state.cidade || state.cidade === 'all') {
                state.cidade = selCid.options.length ? selCid.options[0].value : 'cabo';
            }
            selCid.value = state.cidade;
        }

        $('ptModoDiaBtn').classList.toggle('active', state.modo === 'dia');
        $('ptModoMesBtn').classList.toggle('active', state.modo === 'mes');
        $('ptWrapData').style.display = state.modo === 'dia' ? 'flex' : 'none';
        $('ptWrapMes').style.display = state.modo === 'mes' ? 'flex' : 'none';

        if (!state.data) state.data = hojeISO();
        if (!state.mes) state.mes = state.data.slice(0, 7) || mesAtualISO();
        $('ptInputData').value = state.data;
        $('ptInputMes').value = state.mes;
        $('ptInputData').max = hojeISO();
        $('ptInputMes').max = mesAtualISO();
    }

    function abrirPainel() {
        garantirOverlayDOM();
        var lc = window.__SISTEMA_LC__;
        var auth = getAuthInfo();
        var cidAtual = auth.isShared ? auth.cidade : ((lc && lc.getCidadeAtual && lc.getCidadeAtual()) || 'cabo');
        if (!cidAtual || cidAtual === 'all') cidAtual = 'cabo';
        var dtAtual = (lc && lc.getDataAtual && lc.getDataAtual()) || hojeISO();

        state.cidade = cidAtual;
        state.data = dtAtual;
        state.mes = dtAtual.slice(0, 7);
        state.mesBackup = null;
        $('ptBtnVoltarMes').style.display = 'none';

        // Se o link foi gerado no modo mensal/quinzenal, abre por padrão no mês daquela data
        var shInfo = (lc && lc.getSharedInfo && lc.getSharedInfo()) || {};
        if (auth.isShared && shInfo.periodo === 'mensal') {
            state.modo = 'mes';
        } else {
            state.modo = 'dia';
        }

        sincronizarControlesTopo();
        $('painelTemposOverlay').classList.add('pt-open');
        state.aberto = true;
        carregarDados(false);
    }

    function fecharPainel() {
        if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
        var ov = $('painelTemposOverlay');
        if (ov) ov.classList.remove('pt-open');
        state.aberto = false;
    }

    function mostrarCarregamento(pct, label, sub) {
        $('ptBody').innerHTML = [
            '<div class="pt-loading-box">',
            '  <div style="font-size:1.5rem;margin-bottom:4px;">⏱️</div>',
            '  <div style="font-size:0.95rem;font-weight:800;color:#0F172A;">' + esc(label) + '</div>',
            '  <div class="pt-prog-track"><div class="pt-prog-bar" style="width:' + Math.max(4, pct) + '%"></div></div>',
            '  <div style="font-size:0.75rem;color:#64748B;">' + esc(sub) + ' (' + Math.round(pct) + '%)</div>',
            '</div>'
        ].join('');
    }

    async function carregarDados(forcar) {
        if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
        $('ptBtnExportarExcel').disabled = true;
        state.dados = null;

        var auth = getAuthInfo();
        var refTxt = state.modo === 'mes' ? ('mês ' + state.mes) : ('dia ' + state.data);
        mostrarCarregamento(8, 'Processando métricas completas de tempo — ' + nomeCidade(state.cidade), 'Analisando setores, caminhões, trajetos, garagem e aterro (' + refTxt + ')...');

        try {
            var resp = await fetch('/api/painel-tempos/iniciar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cidade: state.cidade,
                    modo: state.modo,
                    data: state.data,
                    mes: state.mes,
                    forcar: Boolean(forcar),
                    snapshot_id: auth.snapshot_id,
                    token: auth.token
                })
            });
            var res = await resp.json();
            if (!res || !res.sucesso) {
                $('ptBody').innerHTML = '<div class="pt-loading-box" style="border-color:#FCA5A5;"><b style="color:#B91C1C;">⚠️ ' + esc((res && res.erro) || 'Falha ao processar painel') + '</b></div>';
                return;
            }
            state.jobId = res.job_id;
            if (res.concluido_imediato && res.resultado) {
                aoConcluirDados(res.resultado);
                return;
            }

            state.pollTimer = setInterval(async function () {
                try {
                    var qUrl = '/api/painel-tempos/status?job_id=' + encodeURIComponent(state.jobId);
                    if (auth.snapshot_id) qUrl += '&snapshot_id=' + encodeURIComponent(auth.snapshot_id);
                    if (auth.token) qUrl += '&token=' + encodeURIComponent(auth.token);
                    var rSt = await fetch(qUrl);
                    var st = await rSt.json();
                    if (!st || !st.sucesso) {
                        clearInterval(state.pollTimer); state.pollTimer = null;
                        $('ptBody').innerHTML = '<div class="pt-loading-box"><b>⚠️ ' + esc((st && st.erro) || 'Erro na consulta') + '</b></div>';
                        return;
                    }
                    if (st.status === 'done' && st.resultado) {
                        clearInterval(state.pollTimer); state.pollTimer = null;
                        aoConcluirDados(st.resultado);
                    } else if (st.status === 'error') {
                        clearInterval(state.pollTimer); state.pollTimer = null;
                        $('ptBody').innerHTML = '<div class="pt-loading-box"><b style="color:#B91C1C;">❌ ' + esc(st.erro || 'Erro ao consolidar mês') + '</b></div>';
                    } else {
                        mostrarCarregamento(
                            Number(st.progresso_pct || 10),
                            'Consolidando ' + nomeCidade(state.cidade) + ' (' + (st.etapas_concluidas || 0) + '/' + (st.etapas_total || 1) + ' dias)',
                            'Processando dia ' + (st.data_atual || '...') + ' — cruzando GPS, setores, garagem e aterro'
                        );
                    }
                } catch (_) {}
            }, 900);
        } catch (err) {
            $('ptBody').innerHTML = '<div class="pt-loading-box"><b style="color:#B91C1C;">Erro de comunicação com o servidor.</b></div>';
        }
    }

    function aoConcluirDados(resultado) {
        state.dados = resultado;
        state.turnoFiltro = 'all';
        state.setorFiltro = 'all';
        state.placaFiltro = 'all';
        state.busca = '';
        $('ptFilterTurno').value = 'all';
        $('ptBuscaTexto').value = '';
        $('ptBtnExportarExcel').disabled = false;

        var r = resultado.resumo || {};
        $('ptSubtituloTopo').textContent = (r.contrato_nome || nomeCidade(state.cidade)) + ' · ' + (r.data_formatada || '') +
            ' · ' + (r.caminhoes_ativos || 0) + ' caminhão(ões) · ' + (r.setores_executados || 0) + '/' + (r.setores_previstos || 0) + ' setores';

        popularFiltrosLocais();
        renderizarTudo();
    }

    function popularFiltrosLocais() {
        var d = state.dados;
        if (!d) return;
        var selSet = $('ptFilterSetor');
        var selPl = $('ptFilterPlaca');
        selSet.innerHTML = '<option value="all">Todos os setores (' + (d.setores || []).length + ')</option>';
        (d.setores || []).forEach(function (s) {
            var opt = document.createElement('option');
            opt.value = s.codigo;
            opt.textContent = s.codigo + ' (' + fmtDur(s.tempo_efetivo_s) + ')';
            selSet.appendChild(opt);
        });
        selPl.innerHTML = '<option value="all">Todos os caminhões (' + (d.caminhoes || []).length + ')</option>';
        (d.caminhoes || []).forEach(function (c) {
            var opt = document.createElement('option');
            opt.value = c.placa;
            opt.textContent = c.placa + ' · ' + fmtDur(c.jornada_total_s);
            selPl.appendChild(opt);
        });
    }

    function exportarExcel() {
        if (!state.jobId) return;
        var auth = getAuthInfo();
        var url = '/api/painel-tempos/exportar-excel?job_id=' + encodeURIComponent(state.jobId);
        if (auth.snapshot_id) url += '&snapshot_id=' + encodeURIComponent(auth.snapshot_id);
        if (auth.token) url += '&token=' + encodeURIComponent(auth.token);
        window.location.href = url;
    }

    function filtrarSetores() {
        var lista = (state.dados && state.dados.setores) || [];
        return lista.filter(function (s) {
            if (state.turnoFiltro !== 'all' && s.turno !== state.turnoFiltro) return false;
            if (state.setorFiltro !== 'all' && s.codigo !== state.setorFiltro) return false;
            if (state.placaFiltro !== 'all') {
                var tem = (s.caminhoes || []).some(function (c) { return c.placa === state.placaFiltro; });
                if (!tem) return false;
            }
            if (state.busca) {
                var hay = (s.codigo + ' ' + (s.placa_principal || '') + ' ' + (s.caminhoes || []).map(function (c) { return c.placa + ' ' + c.motorista; }).join(' ')).toLowerCase();
                if (hay.indexOf(state.busca) < 0) return false;
            }
            return true;
        });
    }

    function filtrarCaminhoes() {
        var lista = (state.dados && state.dados.caminhoes) || [];
        return lista.filter(function (c) {
            if (state.turnoFiltro !== 'all' && c.turno !== 'AMBOS' && c.turno !== state.turnoFiltro) return false;
            if (state.placaFiltro !== 'all' && c.placa !== state.placaFiltro) return false;
            if (state.setorFiltro !== 'all') {
                var tem = (c.setores_atendidos || []).some(function (sa) { return sa.setor === state.setorFiltro; });
                if (!tem) return false;
            }
            if (state.busca) {
                var hay = (c.placa + ' ' + (c.motorista || '') + ' ' + (c.setores_atendidos || []).map(function (sa) { return sa.setor; }).join(' ')).toLowerCase();
                if (hay.indexOf(state.busca) < 0) return false;
            }
            return true;
        });
    }

    function filtrarViagensAterro() {
        var lista = (state.dados && state.dados.viagens_aterro) || [];
        return lista.filter(function (v) {
            if (state.turnoFiltro !== 'all' && v.turno && v.turno !== state.turnoFiltro) return false;
            if (state.placaFiltro !== 'all' && v.placa !== state.placaFiltro) return false;
            if (state.setorFiltro !== 'all' && v.setor_origem !== state.setorFiltro) return false;
            if (state.busca) {
                var hay = ((v.placa || '') + ' ' + (v.motorista || '') + ' ' + (v.setor_origem || '') + ' ' + (v.ticket || '')).toLowerCase();
                if (hay.indexOf(state.busca) < 0) return false;
            }
            return true;
        });
    }

    function renderizarTudo() {
        var d = state.dados;
        if (!d) return;
        var r = d.resumo || {};
        var isMes = r.modo === 'mes';
        var opCentralS = (r.tempo_operacional_central_total_s != null)
            ? r.tempo_operacional_central_total_s
            : (Number(r.tempo_setor_total_s || 0) + Number(r.tempo_trajeto_total_s || 0));
        var opCentralMedioS = (r.tempo_operacional_central_medio_caminhao_s != null)
            ? r.tempo_operacional_central_medio_caminhao_s
            : (Number(r.jornada_total_s || 0) > 0 && Number(r.caminhoes_ativos || 0) > 0 ? (opCentralS / r.caminhoes_ativos) : 0);
        var pctOpCentral = (r.pct_tempo_operacional_central != null)
            ? r.pct_tempo_operacional_central
            : (Number(r.pct_tempo_setor || 0) + Number(r.pct_tempo_trajeto || 0)).toFixed(1);
        var trajDiuS = Number(r.tempo_trajeto_diurno_s != null ? r.tempo_trajeto_diurno_s : r.tempo_trajeto_total_s || 0);
        var trajNotS = Number(r.tempo_trajeto_noturno_s || 0);
        var pctTrajDiu = Number(r.pct_tempo_trajeto_diurno != null ? r.pct_tempo_trajeto_diurno : r.pct_tempo_trajeto || 0);
        var pctTrajNot = Number(r.pct_tempo_trajeto_noturno || 0);

        var kpisHtml = [
            '<div class="pt-kpi-grid">',
            '  <div class="pt-kpi-card">',
            '    <span class="pt-kpi-label">Tempo Operacional (Efetivo + Trajeto)</span>',
            '    <span class="pt-kpi-val">' + fmtDur(opCentralS) + ' <small style="font-size:0.78rem;">(' + pctOpCentral + '%)</small></span>',
            '    <span class="pt-kpi-sub">Efetivo: <b>' + fmtDur(r.tempo_setor_total_s) + '</b> + Trajeto: <b>' + fmtDur(r.tempo_trajeto_total_s) + '</b> · Média/cam: <b>' + fmtDur(opCentralMedioS) + '</b></span>',
            '  </div>',
            '  <div class="pt-kpi-card c-emerald">',
            '    <span class="pt-kpi-label">Tempo Efetivo em Setor</span>',
            '    <span class="pt-kpi-val" style="color:#059669;">' + fmtDur(r.tempo_setor_total_s) + ' <small style="font-size:0.78rem;">(' + r.pct_tempo_setor + '%)</small></span>',
            '    <span class="pt-kpi-sub">Movimento: <b>' + fmtDur(r.tempo_setor_mov_s) + '</b> · Parado: <b>' + fmtDur(r.tempo_setor_parado_s) + '</b></span>',
            '  </div>',
            '  <div class="pt-kpi-card c-cyan">',
            '    <span class="pt-kpi-label">Duração Média por Setor</span>',
            '    <span class="pt-kpi-val">' + fmtDur(r.tempo_efetivo_medio_setor_s) + '</span>',
            '    <span class="pt-kpi-sub">Janela (Início→Fim): <b>' + fmtDur(r.duracao_janela_media_setor_s) + '</b> · ' + r.setores_executados + '/' + r.setores_previstos + ' setores (' + r.pct_cobertura_geral + '%)</span>',
            '  </div>',
            '  <div class="pt-kpi-card c-blue">',
            '    <span class="pt-kpi-label">Tempo Total de Trajeto</span>',
            '    <span class="pt-kpi-val" style="color:#2563EB;">' + fmtDur(r.tempo_trajeto_total_s) + ' <small style="font-size:0.78rem;">(' + r.pct_tempo_trajeto + '%)</small></span>',
            ((!isMes && Number(r.turnos_operados || 0) > Number(r.caminhoes_ativos || 0) && r.tempo_trajeto_medio_turno_s)
                ? ('    <span class="pt-kpi-sub">Média/turno: <b>' + fmtDur(r.tempo_trajeto_medio_turno_s) + '</b> (' + r.turnos_operados + ' saídas) · Vel. média: <b>' + r.vel_media_trajeto_kmh + ' km/h</b></span>')
                : ('    <span class="pt-kpi-sub">Média/caminhão: <b>' + fmtDur(r.tempo_trajeto_medio_caminhao_s) + '</b> · Vel. média: <b>' + r.vel_media_trajeto_kmh + ' km/h</b></span>')),
            '  </div>',
            '  <div class="pt-kpi-card c-blue">',
            '    <span class="pt-kpi-label">Trajeto Diurno vs Noturno</span>',
            '    <span class="pt-kpi-val" style="color:#4F46E5;font-size:1.08rem;">☀️ ' + fmtDur(trajDiuS) + ' <span style="color:#94A3B8;font-weight:500;">/</span> 🌙 ' + fmtDur(trajNotS) + '</span>',
            '    <span class="pt-kpi-sub">Diurno (05h→17h): <b>' + (r.km_trajeto_diurno || 0) + ' km</b> · Noturno (17h→05h): <b>' + (r.km_trajeto_noturno || 0) + ' km</b></span>',
            '  </div>',
            '  <div class="pt-kpi-card c-slate">',
            '    <span class="pt-kpi-label">Tempo na Garagem</span>',
            '    <span class="pt-kpi-val">' + fmtDur(r.tempo_garagem_total_s) + ' <small style="font-size:0.78rem;">(' + r.pct_tempo_garagem + '%)</small></span>',
            '    <span class="pt-kpi-sub">Pré-saída: <b>' + fmtDur(r.garagem_pre_saida_s) + '</b> · Interm.: <b>' + fmtDur(r.garagem_intermediaria_s) + '</b> · Pós-retorno: <b>' + fmtDur(r.garagem_pos_retorno_s) + '</b></span>',
            '  </div>',
            '  <div class="pt-kpi-card c-amber">',
            '    <span class="pt-kpi-label">Tempo no Aterro / Descarga</span>',
            '    <span class="pt-kpi-val" style="color:#D97706;">' + fmtDur(r.tempo_aterro_total_s) + ' <small style="font-size:0.78rem;">(' + r.pct_tempo_aterro + '%)</small></span>',
            '    <span class="pt-kpi-sub"><b>' + r.qtd_viagens_aterro + '</b> viagens · Média: <b>' + fmtDurMin(r.tempo_medio_por_descarga_s) + '</b> · Peso: <b>' + fmtPeso(r.peso_total_kg) + '</b></span>',
            '  </div>',
            '  <div class="pt-kpi-card c-purple">',
            '    <span class="pt-kpi-label">Ritmo & Velocidade de Coleta</span>',
            '    <span class="pt-kpi-val">' + r.vel_media_coleta_kmh + ' <small style="font-size:0.78rem;">km/h</small></span>',
            '    <span class="pt-kpi-sub">Ritmo: <b>' + r.ritmo_medio_min_por_km + ' min/km</b> · Prod: <b>' + r.produtividade_media_km_h + ' km/h</b> · Rodado: <b>' + r.km_rodado_total + ' km</b></span>',
            '  </div>',
            '</div>'
        ].join('');

        var compHtml = [
            '<div class="pt-comp-card">',
            '  <div class="pt-comp-header">',
            '    <span class="pt-comp-title">Distribuição Completa do Tempo da Operação (Jornada Total: ' + fmtDur(r.jornada_total_s) + ')</span>',
            '    <span style="font-size:0.72rem;color:#475569;">' + (isMes ? (r.dias_operacionais + ' dias op.') : ('1ª saída ' + esc(r.primeira_saida_garagem || '--:--') + ' → ' + esc(r.ultimo_retorno_garagem || '--:--'))) + ' · Saída média Diurno: <b>' + esc(r.hora_media_saida_diurno || '--:--') + '</b> · Noturno: <b>' + esc(r.hora_media_saida_noturno || '--:--') + '</b></span>',
            '  </div>',
            '  <div class="pt-comp-bar">',
            '    <div class="pt-comp-seg" style="width:' + r.pct_tempo_setor + '%;background:' + COR_ESTADO.SETOR + ';" title="Em Setor: ' + fmtDur(r.tempo_setor_total_s) + '">' + (r.pct_tempo_setor >= 7 ? r.pct_tempo_setor + '%' : '') + '</div>',
            '    <div class="pt-comp-seg" style="width:' + pctTrajDiu + '%;background:' + COR_ESTADO.TRAJETO_DIURNO + ';" title="Trajeto Diurno: ' + fmtDur(trajDiuS) + '">' + (pctTrajDiu >= 6 ? pctTrajDiu + '%' : '') + '</div>',
            '    <div class="pt-comp-seg" style="width:' + pctTrajNot + '%;background:' + COR_ESTADO.TRAJETO_NOTURNO + ';" title="Trajeto Noturno: ' + fmtDur(trajNotS) + '">' + (pctTrajNot >= 6 ? pctTrajNot + '%' : '') + '</div>',
            '    <div class="pt-comp-seg" style="width:' + r.pct_tempo_aterro + '%;background:' + COR_ESTADO.ATERRO + ';" title="Aterro: ' + fmtDur(r.tempo_aterro_total_s) + '">' + (r.pct_tempo_aterro >= 6 ? r.pct_tempo_aterro + '%' : '') + '</div>',
            '    <div class="pt-comp-seg" style="width:' + r.pct_tempo_garagem + '%;background:' + COR_ESTADO.GARAGEM + ';" title="Garagem: ' + fmtDur(r.tempo_garagem_total_s) + '">' + (r.pct_tempo_garagem >= 6 ? r.pct_tempo_garagem + '%' : '') + '</div>',
            '  </div>',
            '  <div class="pt-comp-legend">',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.SETOR + ';"></span>Em Setor: <b>' + fmtDur(r.tempo_setor_total_s) + '</b> (' + r.pct_tempo_setor + '%)</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.TRAJETO_DIURNO + ';"></span>Trajeto Diurno: <b>' + fmtDur(trajDiuS) + '</b> (' + pctTrajDiu + '%)</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.TRAJETO_NOTURNO + ';"></span>Trajeto Noturno: <b>' + fmtDur(trajNotS) + '</b> (' + pctTrajNot + '%)</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.ATERRO + ';"></span>Aterro: <b>' + fmtDur(r.tempo_aterro_total_s) + '</b> (' + r.pct_tempo_aterro + '%)</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.GARAGEM + ';"></span>Garagem: <b>' + fmtDur(r.tempo_garagem_total_s) + '</b> (' + r.pct_tempo_garagem + '%)</span>',
            '  </div>',
            '  <div class="pt-subtraj-row">',
            '    <span style="font-size:0.71rem;font-weight:800;color:#475569;align-self:center;">DETALHE DOS TRAJETOS:</span>',
            '    <span class="pt-subtraj-pill">Garagem → Setor: <strong>' + fmtDur(r.trajeto_garagem_setor_s) + '</strong></span>',
            '    <span class="pt-subtraj-pill">Setor → Aterro: <strong>' + fmtDur(r.trajeto_setor_aterro_s) + '</strong></span>',
            '    <span class="pt-subtraj-pill">Aterro → Setor: <strong>' + fmtDur(r.trajeto_aterro_setor_s) + '</strong></span>',
            '    <span class="pt-subtraj-pill">Entre Setores: <strong>' + fmtDur(r.trajeto_entre_setores_s) + '</strong></span>',
            '    <span class="pt-subtraj-pill">Retorno → Garagem: <strong>' + fmtDur(r.trajeto_retorno_garagem_s) + '</strong></span>',
            '  </div>',
            '</div>'
        ].join('');

        if (!isMes && (state.abaAtiva === 'semana' || state.abaAtiva === 'jornada')) {
            state.abaAtiva = 'setores';
        }

        var tabsHtml = [
            '<div class="pt-tabs">',
            '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'setores' ? 'active' : '') + '" data-tab="setores">🗺️ Relação de Setores & Caminhões</button>',
            (isMes ? '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'semana' ? 'active' : '') + '" data-tab="semana">📅 Tempo Médio × Dia da Semana</button>' : ''),
            (isMes ? '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'jornada' ? 'active' : '') + '" data-tab="jornada">⏱️ Tempo de Jornada</button>' : ''),
            '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'caminhoes' ? 'active' : '') + '" data-tab="caminhoes">🚛 Frota & Jornada Completa</button>',
            '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'timeline' ? 'active' : '') + '" data-tab="timeline">' + (isMes ? '📈 Evolução Diária do Mês' : '⏱️ Linha do Tempo Gantt 24h') + '</button>',
            '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'ciclo' ? 'active' : '') + '" data-tab="ciclo">⚖️ Garagem, Trajetos & Aterro</button>',
            '  <button type="button" class="pt-tab-btn ' + (state.abaAtiva === 'insights' ? 'active' : '') + '" data-tab="insights">💡 Curva Horária & Insights</button>',
            '</div>',
            '<div id="ptTabContent"></div>'
        ].join('');

        $('ptBody').innerHTML = kpisHtml + compHtml + tabsHtml;

        document.querySelectorAll('.pt-tab-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                state.abaAtiva = btn.getAttribute('data-tab');
                document.querySelectorAll('.pt-tab-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
                renderizarConteudoAba();
            });
        });

        renderizarConteudoAba();
    }

    function ordenarLista(arr, col, dir) {
        return arr.slice().sort(function (a, b) {
            var va = a[col], vb = b[col];
            if (va == null) va = '';
            if (vb == null) vb = '';
            if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
            return String(va).localeCompare(String(vb), 'pt-BR', { numeric: true }) * dir;
        });
    }

    function injetarBotaoPdfAba(box) {
        if (!box) return;
        var firstHead = box.querySelector('.pt-panel-head');
        if (firstHead && !firstHead.querySelector('.pt-btn-pdf')) {
            var btnPdf = document.createElement('button');
            btnPdf.type = 'button';
            btnPdf.className = 'pt-btn-pdf';
            btnPdf.setAttribute('data-pdf-aba', state.abaAtiva);
            btnPdf.innerHTML = '📄 Extrair PDF';
            btnPdf.title = 'Gerar relatório PDF profissional individual desta aba';
            btnPdf.addEventListener('click', function (ev) {
                ev.stopPropagation();
                exportarPdfAba(state.abaAtiva);
            });

            var btnPdfAll = null;
            if (!getAuthInfo().isShared && (state.abaAtiva === 'semana' || state.abaAtiva === 'jornada')) {
                btnPdfAll = document.createElement('button');
                btnPdfAll.type = 'button';
                btnPdfAll.className = 'pt-btn-pdf pt-btn-pdf-all-inline';
                btnPdfAll.innerHTML = '📚 PDF Todas Cidades (Médio + Jornada)';
                btnPdfAll.title = 'Baixar PDF mensal consolidado de todas as cidades com Tempo Médio × Dia da Semana e Tempo de Jornada';
                btnPdfAll.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    abrirModalPdfTodasCidades();
                });
            }

            var rightWrap = firstHead.querySelector('div[style*="display:flex"], .pt-segmented');
            if (rightWrap && rightWrap.className.indexOf('pt-segmented') < 0) {
                rightWrap.appendChild(btnPdf);
                if (btnPdfAll) rightWrap.appendChild(btnPdfAll);
            } else {
                var holder = document.createElement('div');
                holder.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
                if (rightWrap) {
                    rightWrap.parentNode.insertBefore(holder, rightWrap);
                    holder.appendChild(rightWrap);
                } else {
                    firstHead.appendChild(holder);
                }
                holder.appendChild(btnPdf);
                if (btnPdfAll) holder.appendChild(btnPdfAll);
            }
        }
    }

    function gerarSecaoPdfSemana(setSem, opts) {
        opts = opts || {};
        var nomesD = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
        var nomesL = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
        var temDom = setSem.some(function (s) { return s.por_dia_semana && s.por_dia_semana['6']; });
        var colsD = temDom ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5];
        var qMA = 0, qAb = 0, sDia = {}, cDia = {};
        setSem.forEach(function (s) {
            var pds = s.por_dia_semana || {};
            colsD.forEach(function (wi) {
                var c = pds[String(wi)];
                if (!c) return;
                sDia[wi] = (sDia[wi] || 0) + Number(c.tempo_medio_s || 0);
                cDia[wi] = (cDia[wi] || 0) + 1;
                if (c.status_desvio === 'muito_abaixo') qMA++;
                else if (c.status_desvio === 'abaixo') qAb++;
            });
        });
        var minD = null, maxD = null;
        colsD.forEach(function (wi) {
            if (!cDia[wi]) return;
            var m = sDia[wi] / cDia[wi];
            if (!minD || m < minD.med) minD = { idx: wi, med: m };
            if (!maxD || m > maxD.med) maxD = { idx: wi, med: m };
        });
        var listSem = opts.somenteAlertas ? setSem.filter(function (s) {
            var pds = s.por_dia_semana || {};
            return colsD.some(function (wi) { var c = pds[String(wi)]; return c && (c.status_desvio === 'muito_abaixo' || c.status_desvio === 'abaixo'); });
        }) : setSem;

        var html = '<div class="pdf-kpis">' +
            '<div class="pdf-kpi ' + (qMA > 0 ? 'err-box' : 'ok-box') + '"><div class="lbl">MUITO ABAIXO (≤ -20%)</div><div class="val">' + qMA + '</div><div class="sub">' + qAb + ' moderado(s) (-10% a -20%)</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">DIA MAIS BAIXO (MÉDIA)</div><div class="val">' + (minD ? fmtDur(minD.med) : '--') + '</div><div class="sub">' + (minD ? nomesL[minD.idx] : '') + '</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">DIA MAIS LONGO (MÉDIA)</div><div class="val">' + (maxD ? fmtDur(maxD.med) : '--') + '</div><div class="sub">' + (maxD ? nomesL[maxD.idx] : '') + '</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">SETORES EXIBIDOS</div><div class="val">' + listSem.length + '</div><div class="sub">de ' + setSem.length + ' setor(es)</div></div>' +
            '</div>';

        html += '<div class="pdf-leg"><span><i class="sw sw-err"></i> Muito abaixo (≤ -20%)</span><span><i class="sw sw-warn"></i> Abaixo (-10% a -20%)</span><span><i class="sw sw-norm"></i> Normal</span><span><i class="sw sw-hi"></i> Muito acima (≥ +20%)</span></div>';

        var trsW = listSem.map(function (s) {
            var pds = s.por_dia_semana || {};
            var turTxt = s.turno === 'NOTURNO' ? '<span class="b not">Noturno</span>' : '<span class="b diu">Diurno</span>';
            var tds = colsD.map(function (wi) {
                var c = pds[String(wi)];
                if (!c) return '<td class="c mut">—</td>';
                var st = c.status_desvio || 'normal';
                var d = Number(c.desvio_pct || 0);
                var cls = st === 'muito_abaixo' ? 'cell-err' : (st === 'abaixo' ? 'cell-warn' : (st === 'muito_acima' ? 'cell-hi' : 'cell-norm'));
                var tag = (d > 0 ? '+' : '') + d.toFixed(0) + '%';
                return '<td class="c ' + cls + '"><b>' + fmtDur(c.tempo_medio_s) + '</b><div class="sm">' + tag + ' · ' + c.qtd_dias + 'x</div></td>';
            }).join('');
            return '<tr><td><b>' + esc(s.codigo) + '</b> ' + turTxt + '<div class="sm">' + (s.dias_executados || 0) + '/' + (s.dias_previstos || 0) + 'd · ' + Number(s.pct_cobertura || 0).toFixed(1) + '%</div></td><td class="c bg-m"><b>' + fmtDur(s.tempo_efetivo_medio_s) + '</b></td>' + tds + '</tr>';
        }).join('');

        var medGerW = setSem.length ? setSem.reduce(function (a, s) { return a + Number(s.tempo_efetivo_medio_s || 0); }, 0) / setSem.length : 0;
        var footW = colsD.map(function (wi) { return cDia[wi] ? ('<td class="c"><b>' + fmtDur(sDia[wi] / cDia[wi]) + '</b><div class="sm">' + cDia[wi] + ' set.</div></td>') : '<td class="c mut">—</td>'; }).join('');
        html += '<div class="pdf-card"><table><thead><tr><th>Setor</th><th class="c">Média Mês</th>' + colsD.map(function (wi) { return '<th class="c">' + nomesD[wi] + '</th>'; }).join('') + '</tr></thead><tbody>' + (trsW || '<tr><td colspan="' + (colsD.length + 2) + '" class="c mut">Nenhum setor com dados no período.</td></tr>') + '</tbody>' +
            (setSem.length ? '<tfoot><tr><td><b>MÉDIA GERAL DOS SETORES</b></td><td class="c"><b>' + fmtDur(medGerW) + '</b></td>' + footW + '</tr></tfoot>' : '') + '</table></div>';

        return {
            html: html,
            stats: { qMA: qMA, qAb: qAb, medGerW: medGerW, totalSetores: setSem.length }
        };
    }

    function gerarSecaoPdfJornada(setJ, opts) {
        opts = opts || {};
        var LP = 30000, LU = 37200;
        var nomesDJ = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
        var nomesLJ = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
        function clsJ(v) { v = Number(v || 0); return v > LU ? 'urgencia' : (v >= LP ? 'hora_extra' : 'padrao'); }
        function janC(c) { return c ? Number(c.duracao_janela_media_s != null ? c.duracao_janela_media_s : (c.tempo_medio_s || 0)) : 0; }
        var temDomJ = setJ.some(function (s) { return s.por_dia_semana && s.por_dia_semana['6']; });
        var colsDJ = temDomJ ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5];
        var qUrg = 0, qExt = 0, sDJ = {}, cDJ = {};
        setJ.forEach(function (s) {
            var pds = s.por_dia_semana || {};
            colsDJ.forEach(function (wi) {
                var c = pds[String(wi)];
                if (!c) return;
                var j = janC(c);
                sDJ[wi] = (sDJ[wi] || 0) + j;
                cDJ[wi] = (cDJ[wi] || 0) + 1;
                var st = clsJ(j);
                if (st === 'urgencia') qUrg++;
                else if (st === 'hora_extra') qExt++;
            });
        });
        var minDJ = null, maxDJ = null;
        colsDJ.forEach(function (wi) {
            if (!cDJ[wi]) return;
            var m = sDJ[wi] / cDJ[wi];
            if (!minDJ || m < minDJ.med) minDJ = { idx: wi, med: m };
            if (!maxDJ || m > maxDJ.med) maxDJ = { idx: wi, med: m };
        });
        var listJ = opts.somenteAlertas ? setJ.filter(function (s) {
            var pds = s.por_dia_semana || {};
            return colsDJ.some(function (wi) { var c = pds[String(wi)]; return c && clsJ(janC(c)) !== 'padrao'; });
        }) : setJ;

        var html = '<div class="pdf-kpis">' +
            '<div class="pdf-kpi ' + (qUrg > 0 ? 'err-box' : (qExt > 0 ? 'warn-box' : 'ok-box')) + '"><div class="lbl">URGÊNCIA (> 10h20)</div><div class="val">' + qUrg + '</div><div class="sub">' + qExt + ' hora extra (08h20–10h20)</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">DIA MAIS CURTO (JORNADA)</div><div class="val">' + (minDJ ? fmtDur(minDJ.med) : '--') + '</div><div class="sub">' + (minDJ ? nomesLJ[minDJ.idx] : '') + '</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">DIA MAIS LONGO (JORNADA)</div><div class="val">' + (maxDJ ? fmtDur(maxDJ.med) : '--') + '</div><div class="sub">' + (maxDJ ? nomesLJ[maxDJ.idx] : '') + '</div></div>' +
            '<div class="pdf-kpi"><div class="lbl">SETORES EXIBIDOS</div><div class="val">' + listJ.length + '</div><div class="sub">de ' + setJ.length + ' setor(es)</div></div>' +
            '</div>';

        html += '<div class="pdf-leg"><span><i class="sw sw-norm"></i> Padrão (&lt; 08h20)</span><span><i class="sw sw-warn"></i> Hora Extra / Preocupante (08h20 a 10h20)</span><span><i class="sw sw-err"></i> Urgência (&gt; 10h20)</span></div>';

        var trsJ = listJ.map(function (s) {
            var pds = s.por_dia_semana || {};
            var turTxt = s.turno === 'NOTURNO' ? '<span class="b not">Noturno</span>' : '<span class="b diu">Diurno</span>';
            var stM = clsJ(s.duracao_janela_s);
            var clsM = stM === 'urgencia' ? 'cell-err' : (stM === 'hora_extra' ? 'cell-warn' : 'bg-m');
            var tds = colsDJ.map(function (wi) {
                var c = pds[String(wi)];
                if (!c) return '<td class="c mut">—</td>';
                var j = janC(c);
                var st = clsJ(j);
                var exc = Math.max(0, j - LP);
                var cls = st === 'urgencia' ? 'cell-err' : (st === 'hora_extra' ? 'cell-warn' : 'cell-norm');
                var ent = c.hora_inicio_media_hhmm || '--:--';
                var sai = c.hora_fim_media_hhmm || '--:--';
                return '<td class="c ' + cls + '"><b>' + fmtDur(j) + '</b><div class="sm">' + esc(ent) + '→' + esc(sai) + '</div><div class="sm">' + (exc > 0 ? ('+' + fmtDur(exc)) : 'Padrão') + ' · ' + c.qtd_dias + 'x</div></td>';
            }).join('');
            return '<tr><td><b>' + esc(s.codigo) + '</b> ' + turTxt + '<div class="sm">' + (s.dias_executados || 0) + '/' + (s.dias_previstos || 0) + 'd · ' + esc(s.hora_inicio_hhmm || '--:--') + '→' + esc(s.hora_fim_hhmm || '--:--') + '</div></td><td class="c ' + clsM + '"><b>' + fmtDur(s.duracao_janela_s) + '</b></td>' + tds + '</tr>';
        }).join('');

        var medGerJ = setJ.length ? setJ.reduce(function (a, s) { return a + Number(s.duracao_janela_s || 0); }, 0) / setJ.length : 0;
        var footJ = colsDJ.map(function (wi) {
            if (!cDJ[wi]) return '<td class="c mut">—</td>';
            var m = sDJ[wi] / cDJ[wi];
            var st = clsJ(m);
            var cor = st === 'urgencia' ? 'err' : (st === 'hora_extra' ? 'warn' : '');
            return '<td class="c ' + cor + '"><b>' + fmtDur(m) + '</b><div class="sm">' + cDJ[wi] + ' set.</div></td>';
        }).join('');
        html += '<div class="pdf-card"><table><thead><tr><th>Setor</th><th class="c">Média Mês</th>' + colsDJ.map(function (wi) { return '<th class="c">' + nomesDJ[wi] + '</th>'; }).join('') + '</tr></thead><tbody>' + (trsJ || '<tr><td colspan="' + (colsDJ.length + 2) + '" class="c mut">Nenhum setor com dados no período.</td></tr>') + '</tbody>' +
            (setJ.length ? '<tfoot><tr><td><b>MÉDIA GERAL DE JORNADA</b></td><td class="c"><b>' + fmtDur(medGerJ) + '</b></td>' + footJ + '</tr></tfoot>' : '') + '</table></div>';

        return {
            html: html,
            stats: { qUrg: qUrg, qExt: qExt, medGerJ: medGerJ, totalSetores: setJ.length }
        };
    }

    function renderizarConteudoAba() {
        var box = $('ptTabContent');
        if (!box || !state.dados) return;
        if (state.abaAtiva === 'setores') renderAbaSetores(box);
        else if (state.abaAtiva === 'semana') renderAbaSemana(box);
        else if (state.abaAtiva === 'jornada') renderAbaJornada(box);
        else if (state.abaAtiva === 'caminhoes') renderAbaCaminhoes(box);
        else if (state.abaAtiva === 'timeline') renderAbaTimeline(box);
        else if (state.abaAtiva === 'ciclo') renderAbaCiclo(box);
        else renderAbaInsights(box);
        injetarBotaoPdfAba(box);
    }

    function exportarPdfAba(aba) {
        if (!state.dados) return;
        var r = state.dados.resumo || {};
        var isMes = r.modo === 'mes';
        var cidadeNome = r.contrato_nome || state.cidade || '';
        var periodoTxt = isMes
            ? (r.rotulo_periodo || (r.data_inicio_fmt + ' a ' + r.data_fim_fmt))
            : (r.data_formatada || state.data || '');
        var ehRascol = (state.cidade === 'jaboatao') || (r.contrato_id === 'jaboatao');
        var platNome = ehRascol ? 'Rascol' : 'Inlog';
        var geradoEm = new Date().toLocaleString('pt-BR');

        var filtrosAtivos = [];
        if (state.turnoFiltro && state.turnoFiltro !== 'all') filtrosAtivos.push('Turno: ' + (state.turnoFiltro === 'DIURNO' ? 'Diurno' : 'Noturno'));
        if (state.setorFiltro && state.setorFiltro !== 'all') filtrosAtivos.push('Setor: ' + state.setorFiltro);
        if (state.placaFiltro && state.placaFiltro !== 'all') filtrosAtivos.push('Caminhão: ' + state.placaFiltro);
        if (state.busca) filtrosAtivos.push('Busca: "' + state.busca + '"');
        if (aba === 'semana' && state.somenteAlertasSemana) filtrosAtivos.push('Somente setores com alerta');
        if (aba === 'jornada' && state.somenteAlertasJornada) filtrosAtivos.push('Somente Hora Extra / Urgência (≥ 08h20)');
        var filtrosResumo = filtrosAtivos.length ? filtrosAtivos.join(' · ') : 'Todos os turnos e setores';

        var metaAba = {
            setores: { titulo: 'Relação Completa de Setores & Caminhões', sub: 'Detalhamento de execução, janelas operacionais, cobertura e frota por setor' },
            semana: { titulo: 'Tempo Médio por Setor × Dia da Semana', sub: 'Comparativo semanal do tempo efetivo médio por setor e desvios no mês' },
            jornada: { titulo: 'Tempo de Jornada (Entrada → Saída) × Dia da Semana', sub: 'Controle de jornada operacional por setor · Padrão < 08h20 · Hora Extra 08h20–10h20 · Urgência > 10h20' },
            caminhoes: { titulo: 'Frota & Decomposição Completa de Jornada', sub: 'Análise individual por caminhão: garagem, setor, trajetos diurno/noturno, aterro e eficiência' },
            timeline: { titulo: isMes ? 'Evolução Diária de Horas Operadas no Mês' : 'Linha do Tempo Operacional 24h (Gantt)', sub: isMes ? 'Série diária consolidada de setores, tempos, cobertura e descargas no aterro' : ('Distribuição horária 24h (' + (state.ganttModo === 'setor' ? 'Por Setor' : 'Por Caminhão') + ')') },
            ciclo: { titulo: 'Garagem, Decomposição de Trajetos & Aterro', sub: 'Ciclo operacional completo, tempos de deslocamento e registro detalhado de descargas' },
            insights: { titulo: 'Curva de Ocupação Horária & Diagnóstico Operacional', sub: 'Perfil horário de atividade da frota e principais destaques automáticos do período' }
        }[aba] || { titulo: 'Painel de Tempos & Operação', sub: '' };

        var corpoHtml = '';

        if (aba === 'setores') {
            var setores = ordenarLista(filtrarSetores(), state.sortSetor.col, state.sortSetor.dir);
            var nConc = setores.filter(function (s) { return s.status_execucao === 'CONCLUIDO'; }).length;
            var medEf = setores.length ? setores.reduce(function (a, s) { return a + Number(isMes ? s.tempo_efetivo_medio_s : s.tempo_efetivo_s || 0); }, 0) / setores.length : 0;
            var medCob = setores.length ? setores.reduce(function (a, s) { return a + Number(s.pct_cobertura || 0); }, 0) / setores.length : 0;
            var kmTotS = setores.reduce(function (a, s) { return a + Number(s.km_coletado || 0); }, 0);
            corpoHtml += '<div class="pdf-kpis">' +
                '<div class="pdf-kpi"><div class="lbl">SETORES LISTADOS</div><div class="val">' + setores.length + '</div><div class="sub">' + nConc + ' concluído(s)</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">COBERTURA MÉDIA</div><div class="val ok">' + medCob.toFixed(1) + '%</div><div class="sub">' + kmTotS.toFixed(1) + ' km coletados</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">TEMPO EFETIVO MÉDIO</div><div class="val">' + fmtDur(medEf) + '</div><div class="sub">por setor' + (isMes ? '/dia' : '') + '</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">FROTA ATIVA</div><div class="val">' + (r.caminhoes_ativos || 0) + '</div><div class="sub">veículo(s) em operação</div></div>' +
                '</div>';

            var trsS = setores.map(function (s) {
                var stTxt = s.status_execucao === 'CONCLUIDO' ? '<span class="b ok">Concluído</span>' : (s.status_execucao === 'PARCIAL' ? '<span class="b warn">Parcial</span>' : '<span class="b err">Não Iniciado</span>');
                var turTxt = s.turno === 'NOTURNO' ? '<span class="b not">Noturno</span>' : '<span class="b diu">Diurno</span>';
                var cams = (s.caminhoes || []).map(function (c) { return esc(c.placa) + (c.eh_principal ? '' : ' (ap.)'); }).join(', ') || '—';
                return '<tr>' +
                    '<td><b>' + esc(s.codigo) + '</b>' + (isMes ? '<div class="sm">' + s.dias_executados + '/' + s.dias_previstos + ' dias</div>' : '') + '</td>' +
                    '<td>' + turTxt + '</td>' +
                    '<td>' + stTxt + '</td>' +
                    '<td class="c">' + esc(s.hora_inicio_hhmm || '--:--') + ' → ' + esc(s.hora_fim_hhmm || '--:--') + '</td>' +
                    '<td class="c"><b>' + fmtDur(s.duracao_janela_s) + '</b></td>' +
                    '<td class="c ok"><b>' + fmtDur(isMes ? s.tempo_efetivo_medio_s : s.tempo_efetivo_s) + '</b>' + (isMes ? '<div class="sm">Tot: ' + fmtDur(s.tempo_efetivo_s) + '</div>' : '') + '</td>' +
                    '<td class="c">' + fmtDurMin(s.tempo_intervalo_externo_s) + '</td>' +
                    '<td class="c">' + fmtDur(s.tempo_movimento_s) + ' / ' + fmtDur(s.tempo_parado_s) + '</td>' +
                    '<td class="c"><b>' + s.pct_cobertura + '%</b><div class="sm">' + s.km_coletado + '/' + s.km_previsto + ' km</div></td>' +
                    '<td class="c">' + s.ritmo_min_por_km + ' min/km<div class="sm">' + s.produtividade_km_h + ' km/h</div></td>' +
                    '<td>' + cams + '</td>' +
                    '</tr>';
            }).join('');

            corpoHtml += '<div class="pdf-card"><table><thead><tr>' +
                '<th>Setor</th><th>Turno</th><th>Status</th><th class="c">Início → Fim</th><th class="c">Duração Janela</th><th class="c">' + (isMes ? 'Tempo Médio/Dia' : 'Tempo Efetivo') + '</th><th class="c">Interv. Ext.</th><th class="c">Mov. / Parado</th><th class="c">Cobertura</th><th class="c">Ritmo / Prod.</th><th>Caminhões</th>' +
                '</tr></thead><tbody>' + (trsS || '<tr><td colspan="11" class="c">Nenhum setor encontrado.</td></tr>') + '</tbody></table></div>';
        } else if (aba === 'semana') {
            corpoHtml += gerarSecaoPdfSemana(filtrarSetores(), { somenteAlertas: state.somenteAlertasSemana }).html;
        } else if (aba === 'jornada') {
            corpoHtml += gerarSecaoPdfJornada(filtrarSetores(), { somenteAlertas: state.somenteAlertasJornada }).html;
        } else if (aba === 'caminhoes') {
            var cams = ordenarLista(filtrarCaminhoes(), state.sortCam.col, state.sortCam.dir);
            var totJor = cams.reduce(function (a, c) { return a + Number(c.jornada_total_s || 0); }, 0);
            var totSet = cams.reduce(function (a, c) { return a + Number(c.tempo_setor_s || 0); }, 0);
            var totTra = cams.reduce(function (a, c) { return a + Number(c.tempo_trajeto_s || 0); }, 0);
            var totPeso = cams.reduce(function (a, c) { return a + Number(c.peso_total_kg || 0); }, 0);
            corpoHtml += '<div class="pdf-kpis">' +
                '<div class="pdf-kpi"><div class="lbl">CAMINHÕES LISTADOS</div><div class="val">' + cams.length + '</div><div class="sub">frota filtrada</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">JORNADA TOTAL</div><div class="val">' + fmtDur(totJor) + '</div><div class="sub">soma da frota</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">EFETIVO EM SETOR</div><div class="val ok">' + fmtDur(totSet) + '</div><div class="sub">Trajeto: ' + fmtDur(totTra) + '</div></div>' +
                '<div class="pdf-kpi"><div class="lbl">PESO DESCARREGADO</div><div class="val">' + fmtPeso(totPeso) + '</div><div class="sub">' + (r.qtd_viagens_aterro || 0) + ' viagens aterro</div></div>' +
                '</div>';

            var trsC = cams.map(function (c) {
                var turTxt = c.turno === 'AMBOS' ? '<span class="b diu">D</span> <span class="b not">N</span>' : (c.turno === 'NOTURNO' ? '<span class="b not">Noturno</span>' : '<span class="b diu">Diurno</span>');
                var opC = c.tempo_operacional_central_s != null ? c.tempo_operacional_central_s : (Number(c.tempo_setor_s || 0) + Number(c.tempo_trajeto_s || 0));
                return '<tr>' +
                    '<td><b>' + esc(c.placa) + '</b><div class="sm">' + esc(c.tipo_veiculo || '') + (isMes ? (' · ' + c.dias_ativos + 'd') : '') + '</div></td>' +
                    '<td>' + turTxt + '</td>' +
                    '<td>' + esc(c.motorista || '-') + '</td>' +
                    '<td class="c">' + esc(c.saida_garagem_hhmm || '--:--') + ' → ' + esc(c.chegada_garagem_hhmm || '--:--') + '</td>' +
                    '<td class="c"><b>' + fmtDur(c.jornada_total_s) + '</b>' + (isMes ? '<div class="sm">' + fmtDur(c.jornada_media_dia_s) + '/d</div>' : '') + '</td>' +
                    '<td class="c">' + fmtDur(c.tempo_garagem_s) + '</td>' +
                    '<td class="c ok"><b>' + fmtDur(c.tempo_setor_s) + '</b></td>' +
                    '<td class="c blu"><b>' + fmtDur(c.tempo_trajeto_s) + '</b><div class="sm">D:' + fmtDur(c.tempo_trajeto_diurno_s) + ' N:' + fmtDur(c.tempo_trajeto_noturno_s) + '</div></td>' +
                    '<td class="c warn"><b>' + fmtDur(c.tempo_aterro_s) + '</b><div class="sm">' + c.qtd_viagens_aterro + 'x · ' + fmtPeso(c.peso_total_kg) + '</div></td>' +
                    '<td class="c"><b>' + fmtDur(opC) + '</b></td>' +
                    '<td class="c"><b>' + c.pct_eficiencia_produtiva + '%</b></td>' +
                    '<td class="c">' + c.km_rodado_total + ' km<div class="sm">Col: ' + c.km_coletado + ' km</div></td>' +
                    '</tr>';
            }).join('');
            corpoHtml += '<div class="pdf-card"><table><thead><tr><th>Caminhão</th><th>Turno</th><th>Motorista</th><th class="c">Saída → Chegada</th><th class="c">Jornada</th><th class="c">Garagem</th><th class="c">Em Setor</th><th class="c">Trajeto (D/N)</th><th class="c">Aterro</th><th class="c">Efet. + Traj.</th><th class="c">% Efic.</th><th class="c">Km</th></tr></thead><tbody>' + (trsC || '<tr><td colspan="12" class="c">Nenhum caminhão encontrado.</td></tr>') + '</tbody></table></div>';
        } else if (aba === 'timeline') {
            if (isMes) {
                var evs = state.dados.evolucao_diaria || [];
                var trsE = evs.map(function (ev) {
                    var tdS = ev.tempo_trajeto_diurno_s != null ? ev.tempo_trajeto_diurno_s : ev.tempo_trajeto_s;
                    var tnS = ev.tempo_trajeto_noturno_s || 0;
                    return '<tr>' +
                        '<td><b>' + esc(ev.data_fmt) + '</b> <span class="sm">(' + esc(ev.dia_semana) + ')</span></td>' +
                        '<td class="c">' + ev.caminhoes_ativos + '</td>' +
                        '<td class="c">' + ev.setores_executados + ' / ' + ev.setores_previstos + '</td>' +
                        '<td class="c"><b>' + ev.pct_cobertura + '%</b></td>' +
                        '<td class="c ok"><b>' + fmtDur(ev.tempo_setor_s) + '</b></td>' +
                        '<td class="c blu">' + fmtDur(tdS) + ' / ' + fmtDur(tnS) + '</td>' +
                        '<td class="c warn">' + fmtDur(ev.tempo_aterro_s) + ' (' + ev.viagens_aterro + 'x)</td>' +
                        '<td class="c">' + fmtDur(ev.tempo_garagem_s) + '</td>' +
                        '<td class="c">' + fmtDur(ev.duracao_media_setor_s) + '</td>' +
                        '<td class="c">' + fmtPeso(ev.peso_total_kg) + '</td>' +
                        '</tr>';
                }).join('');
                corpoHtml += '<div class="pdf-kpis">' +
                    '<div class="pdf-kpi"><div class="lbl">DIAS OPERACIONAIS</div><div class="val">' + evs.length + '</div><div class="sub">no período</div></div>' +
                    '<div class="pdf-kpi"><div class="lbl">TEMPO EM SETOR</div><div class="val ok">' + fmtDur(r.tempo_setor_total_s) + '</div><div class="sub">' + (r.pct_tempo_setor || 0) + '% da jornada</div></div>' +
                    '<div class="pdf-kpi"><div class="lbl">TEMPO EM TRAJETO</div><div class="val blu">' + fmtDur(r.tempo_trajeto_total_s) + '</div><div class="sub">' + (r.pct_tempo_trajeto || 0) + '% da jornada</div></div>' +
                    '<div class="pdf-kpi"><div class="lbl">PESO TOTAL</div><div class="val">' + fmtPeso(r.peso_total_kg) + '</div><div class="sub">' + (r.qtd_viagens_aterro || 0) + ' descargas</div></div>' +
                    '</div>';
                corpoHtml += '<div class="pdf-card"><table><thead><tr><th>Dia</th><th class="c">Caminhões</th><th class="c">Setores</th><th class="c">% Cob.</th><th class="c">Em Setor</th><th class="c">Trajeto (D / N)</th><th class="c">Aterro</th><th class="c">Garagem</th><th class="c">Média/Setor</th><th class="c">Peso</th></tr></thead><tbody>' + (trsE || '<tr><td colspan="10" class="c">Sem registros diários.</td></tr>') + '</tbody></table></div>';
            } else {
                var boxGantt = $('ptTabContent');
                var ganttWrap = boxGantt ? boxGantt.querySelector('.pt-gantt-wrap') : null;
                corpoHtml += '<div class="pdf-leg"><span><i class="sw" style="background:' + COR_ESTADO.SETOR + '"></i> Em Setor</span><span><i class="sw" style="background:' + COR_ESTADO.TRAJETO_DIURNO + '"></i> Trajeto Diurno</span><span><i class="sw" style="background:' + COR_ESTADO.TRAJETO_NOTURNO + '"></i> Trajeto Noturno</span><span><i class="sw" style="background:' + COR_ESTADO.ATERRO + '"></i> Aterro</span><span><i class="sw" style="background:' + COR_ESTADO.GARAGEM + '"></i> Garagem</span></div>';
                corpoHtml += '<div class="pdf-card">' + (ganttWrap ? ganttWrap.outerHTML : '<div class="c">Sem eventos Gantt.</div>') + '</div>';
            }
        } else if (aba === 'ciclo') {
            var viagens = filtrarViagensAterro();
            corpoHtml += '<div class="pdf-grid3">' +
                '<div class="pdf-card"><h4>🏭 Operação na Garagem</h4>' +
                '<div class="kv"><span>Tempo Total na Garagem</span><b>' + fmtDur(r.tempo_garagem_total_s) + '</b></div>' +
                '<div class="kv"><span>Média por Caminhão / Dia</span><b>' + fmtDur(r.tempo_garagem_medio_caminhao_s) + '</b></div>' +
                '<div class="kv"><span>Pré-Saída / Pós-Retorno</span><b>' + fmtDur(r.garagem_pre_saida_s) + ' / ' + fmtDur(r.garagem_pos_retorno_s) + '</b></div>' +
                '<div class="kv"><span>Paradas Intermediárias</span><b>' + fmtDur(r.garagem_intermediaria_s) + '</b></div>' +
                '<div class="kv"><span>Saída Média Diurno / Noturno</span><b>' + esc(r.hora_media_saida_diurno || '--:--') + ' / ' + esc(r.hora_media_saida_noturno || '--:--') + '</b></div>' +
                '</div>' +
                '<div class="pdf-card"><h4>🛣️ Decomposição dos Trajetos</h4>' +
                '<div class="kv"><span>Total em Deslocamento</span><b class="blu">' + fmtDur(r.tempo_trajeto_total_s) + ' (' + (r.pct_tempo_trajeto || 0) + '%)</b></div>' +
                '<div class="kv"><span>Trajeto Diurno / Noturno</span><b>' + fmtDur(r.tempo_trajeto_diurno_s) + ' / ' + fmtDur(r.tempo_trajeto_noturno_s) + '</b></div>' +
                '<div class="kv"><span>Garagem → 1º Setor</span><b>' + fmtDur(r.trajeto_garagem_setor_s) + '</b></div>' +
                '<div class="kv"><span>Setor ↔ Aterro (Ida / Volta)</span><b>' + fmtDur(r.trajeto_setor_aterro_s) + ' / ' + fmtDur(r.trajeto_aterro_setor_s) + '</b></div>' +
                '<div class="kv"><span>Entre Setores / Retorno Garagem</span><b>' + fmtDur(r.trajeto_entre_setores_s) + ' / ' + fmtDur(r.trajeto_retorno_garagem_s) + '</b></div>' +
                '</div>' +
                '<div class="pdf-card"><h4>⚖️ Aterro & Balança</h4>' +
                '<div class="kv"><span>Tempo Total no Aterro</span><b class="warn">' + fmtDur(r.tempo_aterro_total_s) + ' (' + (r.pct_tempo_aterro || 0) + '%)</b></div>' +
                '<div class="kv"><span>Viagens / Descargas</span><b>' + (r.qtd_viagens_aterro || 0) + ' viagens</b></div>' +
                '<div class="kv"><span>Tempo Médio por Descarga</span><b>' + fmtDurMin(r.tempo_medio_por_descarga_s) + '</b></div>' +
                '<div class="kv"><span>Peso Total Descarregado</span><b>' + fmtPeso(r.peso_total_kg) + '</b></div>' +
                '</div></div>';

            var trsV = viagens.map(function (v) {
                return '<tr>' +
                    '<td>' + esc(v.data_fmt || r.data_formatada || '') + '</td>' +
                    '<td><b>' + esc(v.placa) + '</b></td>' +
                    '<td>' + esc(v.motorista || '-') + '</td>' +
                    '<td>' + esc(v.setor_origem || '-') + '</td>' +
                    '<td class="c blu">' + fmtDurMin(v.trajeto_ida_s) + '</td>' +
                    '<td class="c">' + esc(v.chegada_hhmm) + ' → ' + esc(v.saida_hhmm) + '</td>' +
                    '<td class="c warn"><b>' + fmtDurMin(v.duracao_s) + '</b></td>' +
                    '<td class="c blu">' + fmtDurMin(v.trajeto_volta_s) + '</td>' +
                    '<td>' + esc(v.destino_pos || '-') + '</td>' +
                    '<td class="c">' + esc(v.ticket || '-') + '</td>' +
                    '<td class="c"><b>' + fmtPeso(v.peso_kg) + '</b></td>' +
                    '</tr>';
            }).join('');
            corpoHtml += '<div class="pdf-card"><h4>Registro Detalhado de Viagens ao Aterro (' + viagens.length + ')</h4><table><thead><tr><th>Data</th><th>Placa</th><th>Motorista</th><th>Origem</th><th class="c">Trajeto Ida</th><th class="c">Chegada → Saída</th><th class="c">Aterro</th><th class="c">Trajeto Volta</th><th>Destino Pós</th><th class="c">Ticket</th><th class="c">Peso</th></tr></thead><tbody>' + (trsV || '<tr><td colspan="11" class="c">Nenhuma descarga registrada.</td></tr>') + '</tbody></table></div>';
        } else {
            var ah = state.dados.atividade_horaria || [];
            var destaques = state.dados.destaques || [];
            var trsH = ah.slice(0, 24).map(function (h) {
                var td = h.em_trajeto_diurno_min != null ? h.em_trajeto_diurno_min : h.em_trajeto_min;
                var tn = Number(h.em_trajeto_noturno_min || 0);
                var tot = Math.round(h.em_setor_min + td + tn + h.em_aterro_min + h.em_garagem_min);
                return '<tr><td class="c"><b>' + esc(h.hora_rotulo) + '</b></td><td class="c ok">' + Math.round(h.em_setor_min) + ' min</td><td class="c blu">' + Math.round(td) + ' min</td><td class="c">' + Math.round(tn) + ' min</td><td class="c warn">' + Math.round(h.em_aterro_min) + ' min</td><td class="c">' + Math.round(h.em_garagem_min) + ' min</td><td class="c"><b>' + tot + ' min</b></td></tr>';
            }).join('');
            var insCards = destaques.map(function (ins) {
                return '<div class="pdf-ins"><b>' + esc(ins.titulo) + '</b><p>' + esc(ins.texto) + '</p></div>';
            }).join('');
            corpoHtml += '<div class="pdf-card"><h4>Diagnóstico Operacional Automático & Destaques</h4><div class="pdf-ins-grid">' + (insCards || '<div class="mut">Sem destaques no período.</div>') + '</div></div>';
            corpoHtml += '<div class="pdf-card"><h4>Ocupação Horária da Frota (Minutos acumulados por hora)</h4><table><thead><tr><th class="c">Hora</th><th class="c">Em Setor</th><th class="c">Trajeto Diurno</th><th class="c">Trajeto Noturno</th><th class="c">Aterro</th><th class="c">Garagem</th><th class="c">Total</th></tr></thead><tbody>' + trsH + '</tbody></table></div>';
        }

        var logoUrl = window.location.origin + '/static/logo-locar.png';
        var docHtml = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>' + esc(metaAba.titulo + ' — ' + cidadeNome + ' (' + periodoTxt + ')') + '</title>' +
            '<style>' + obterCssPdfBase() + '</style></head><body>' +
            '<div class="pdf-toolbar"><span>📄 Pré-visualização de PDF — <b>' + esc(metaAba.titulo) + '</b> (' + esc(cidadeNome) + ')</span><button type="button" onclick="window.print()">🖨️ Salvar / Imprimir PDF</button></div>' +
            '<div class="pdf-page">' +
            '  <div class="pdf-head">' +
            '    <div class="pdf-head-left">' +
            '      <img src="' + logoUrl + '" alt="Locar" onerror="this.style.display=\'none\'">' +
            '      <div>' +
            '        <div class="pdf-eyebrow">Painel Completo de Tempos &amp; Operação · Locar Saneamento Ambiental</div>' +
            '        <div class="pdf-title">' + esc(metaAba.titulo) + '</div>' +
            '        <div class="pdf-sub">' + esc(metaAba.sub) + '</div>' +
            '      </div>' +
            '    </div>' +
            '    <div class="pdf-meta">' +
            '      <div><b>Município:</b> ' + esc(cidadeNome) + '</div>' +
            '      <div><b>Período:</b> ' + esc(periodoTxt) + '</div>' +
            '      <div><b>Filtros:</b> ' + esc(filtrosResumo) + '</div>' +
            '      <div><b>Fonte:</b> API ' + platNome + ' · Gerado em ' + esc(geradoEm) + '</div>' +
            '    </div>' +
            '  </div>' +
            corpoHtml +
            '  <div class="pdf-foot"><span>Sistema LC · Relatório Individual (' + esc(metaAba.titulo) + ')</span><span>' + esc(cidadeNome) + ' · ' + esc(periodoTxt) + '</span></div>' +
            '</div>' +
            '<script>window.addEventListener("load", function(){ setTimeout(function(){ window.print(); }, 350); });</script>' +
            '</body></html>';

        var win = window.open('', '_blank');
        if (!win) {
            alert('O navegador bloqueou a abertura da janela de PDF. Permita pop-ups para este site e tente novamente.');
            return;
        }
        win.document.open();
        win.document.write(docHtml);
        win.document.close();
    }

    function obterCssPdfBase() {
        return '@page { size: A4 landscape; margin: 10mm 11mm; }' +
            '* { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }' +
            'body { margin: 0; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; color: #0F172A; background: #F8FAFC; font-size: 10px; line-height: 1.35; }' +
            '.pdf-toolbar { position: sticky; top: 0; z-index: 50; background: #0F172A; color: #fff; padding: 10px 18px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }' +
            '.pdf-toolbar button { background: #0F766E; color: #fff; border: none; border-radius: 7px; padding: 7px 14px; font-weight: 700; font-size: 12px; cursor: pointer; }' +
            '.pdf-toolbar button:hover { background: #115E59; }' +
            '.pdf-page { max-width: 1120px; margin: 14px auto; background: #FFFFFF; padding: 18px 22px; border-radius: 10px; box-shadow: 0 2px 12px rgba(15,23,42,.08); }' +
            '.pdf-page-break { break-before: page; page-break-before: always; }' +
            '.pdf-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; border-bottom: 2px solid #0F766E; padding-bottom: 10px; margin-bottom: 12px; }' +
            '.pdf-head-left { display: flex; align-items: center; gap: 12px; }' +
            '.pdf-head img { height: 30px; width: auto; }' +
            '.pdf-eyebrow { font-size: 9px; font-weight: 800; letter-spacing: .1em; color: #0F766E; text-transform: uppercase; }' +
            '.pdf-title { font-size: 17px; font-weight: 800; color: #0F172A; margin: 2px 0; }' +
            '.pdf-sub { font-size: 10px; color: #64748B; }' +
            '.pdf-meta { text-align: right; font-size: 9.5px; color: #334155; line-height: 1.45; }' +
            '.pdf-kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 10px; }' +
            '.pdf-kpi { background: #F8FAFC; border: 1px solid #E2E8F0; border-left: 3.5px solid #0F766E; border-radius: 7px; padding: 7px 10px; }' +
            '.pdf-kpi.err-box { background: #FEF2F2; border-color: #FECACA; border-left-color: #DC2626; }' +
            '.pdf-kpi.warn-box { background: #FFFBEB; border-color: #FDE68A; border-left-color: #D97706; }' +
            '.pdf-kpi.ok-box { background: #F0FDF4; border-color: #BBF7D0; border-left-color: #16A34A; }' +
            '.pdf-kpi .lbl { font-size: 8px; font-weight: 800; color: #64748B; letter-spacing: .05em; }' +
            '.pdf-kpi .val { font-size: 15px; font-weight: 800; color: #0F172A; margin: 1px 0; }' +
            '.pdf-kpi .sub { font-size: 8.5px; color: #64748B; }' +
            '.pdf-leg { display: flex; gap: 14px; flex-wrap: wrap; font-size: 9px; color: #475569; margin-bottom: 8px; align-items: center; }' +
            '.pdf-leg span { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; }' +
            '.sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; border: 1px solid #CBD5E1; }' +
            '.sw-norm { background: #FFFFFF; } .sw-warn { background: #FEF3C7; border-color: #F59E0B; } .sw-err { background: #FEE2E2; border-color: #DC2626; } .sw-hi { background: #DBEAFE; border-color: #2563EB; }' +
            '.pdf-card { background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }' +
            '.pdf-card h4 { margin: 0 0 8px 0; font-size: 11px; color: #0F172A; }' +
            'table { width: 100%; border-collapse: collapse; font-size: 9px; }' +
            'thead { display: table-header-group; } tfoot { display: table-row-group; }' +
            'tr { break-inside: avoid; page-break-inside: avoid; }' +
            'th { background: #0F766E; color: #FFFFFF; font-weight: 700; text-align: left; padding: 5px 6px; border: 1px solid #0D5E58; white-space: nowrap; }' +
            'td { padding: 4.5px 6px; border: 1px solid #E2E8F0; vertical-align: middle; }' +
            'tbody tr:nth-child(even) { background: #F8FAFC; }' +
            'tfoot td { background: #ECFDF5; border-top: 2px solid #0F766E; font-weight: 700; }' +
            '.c { text-align: center; } .sm { font-size: 7.8px; color: #64748B; } .mut { color: #94A3B8; }' +
            '.ok { color: #059669; } .blu { color: #2563EB; } .warn { color: #B45309; } .err { color: #B91C1C; } .bg-m { background: #F1F5F9 !important; }' +
            '.cell-norm { background: #FFFFFF !important; color: #0F766E; } .cell-warn { background: #FFFBEB !important; color: #B45309; } .cell-err { background: #FEF2F2 !important; color: #B91C1C; } .cell-hi { background: #EFF6FF !important; color: #1D4ED8; }' +
            '.b { display: inline-block; padding: 1px 5px; border-radius: 4px; font-size: 7.8px; font-weight: 700; }' +
            '.b.ok { background: #DCFCE7; color: #166534; } .b.warn { background: #FEF3C7; color: #92400E; } .b.err { background: #FEE2E2; color: #991B1B; } .b.diu { background: #FEF9C3; color: #854D0E; } .b.not { background: #E0E7FF; color: #3730A3; }' +
            '.pdf-grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }' +
            '.kv { display: flex; justify-content: space-between; padding: 3.5px 0; border-bottom: 1px dashed #E2E8F0; font-size: 9px; }' +
            '.kv:last-child { border-bottom: none; }' +
            '.pdf-ins-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }' +
            '.pdf-ins { background: #F8FAFC; border: 1px solid #E2E8F0; border-left: 3px solid #0F766E; border-radius: 6px; padding: 7px 9px; }' +
            '.pdf-ins b { font-size: 9.5px; color: #0F172A; display: block; margin-bottom: 2px; }' +
            '.pdf-ins p { margin: 0; font-size: 8.8px; color: #475569; }' +
            '.pt-gantt-wrap { display: flex; flex-direction: column; gap: 4px; }' +
            '.pt-gantt-ruler { display: flex; align-items: center; margin-bottom: 4px; }' +
            '.pt-gantt-ruler-ticks { flex: 1; display: flex; justify-content: space-between; font-size: 8px; color: #64748B; padding-left: 96px; }' +
            '.pt-gantt-row { display: flex; align-items: center; gap: 6px; }' +
            '.pt-gantt-label { width: 90px; font-weight: 700; font-size: 8.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }' +
            '.pt-gantt-track { flex: 1; height: 14px; background: #F1F5F9; border-radius: 3px; position: relative; overflow: hidden; }' +
            '.pt-gantt-blk { position: absolute; top: 0; bottom: 0; }' +
            '.pt-gantt-summary { width: 98px; text-align: right; font-size: 8px; color: #475569; }' +
            '.pdf-foot { display: flex; justify-content: space-between; border-top: 1px solid #E2E8F0; padding-top: 6px; margin-top: 8px; font-size: 8.5px; color: #64748B; }' +
            '@media print { body { background: #FFFFFF; } .pdf-toolbar { display: none !important; } .pdf-page { margin: 0; padding: 0; box-shadow: none; max-width: none; border-radius: 0; } }';
    }

    function listarCidadesDisponiveis() {
        var lc = window.__SISTEMA_LC__;
        var mapa = (lc && lc.getCidadesMapa && lc.getCidadesMapa()) || {};
        var lista = [];
        Object.keys(mapa).forEach(function (k) {
            if (k && k !== 'all') lista.push({ id: k, nome: mapa[k] });
        });
        if (!lista.length) {
            var sel = $('ptSelectCidade');
            if (sel) {
                for (var i = 0; i < sel.options.length; i++) {
                    if (sel.options[i].value && sel.options[i].value !== 'all') {
                        lista.push({ id: sel.options[i].value, nome: sel.options[i].textContent });
                    }
                }
            }
        }
        return lista;
    }

    async function carregarMesCidadeParaPdf(cid, mesISO, cancelRef, onProgress) {
        // Reaproveita state.dados se já estiver carregado para a mesma cidade e mesmo mês
        if (state.dados && state.dados.resumo && state.dados.resumo.modo === 'mes') {
            var cidCur = state.dados.resumo.contrato_id || state.cidade;
            var dtIni = String(state.dados.resumo.data_inicio || '');
            if (cidCur === cid && dtIni.slice(0, 7) === mesISO) {
                return state.dados;
            }
        }

        async function tentarUmaVez() {
            var resp = await fetch('/api/painel-tempos/iniciar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cidade: cid,
                    modo: 'mes',
                    mes: mesISO,
                    data: mesISO + '-01',
                    forcar: false
                })
            });
            if (!resp.ok) {
                throw new Error('HTTP ' + resp.status + ' ao iniciar');
            }
            var res = await resp.json();
            if (!res || !res.sucesso) {
                throw new Error((res && res.erro) || 'Falha ao iniciar processamento');
            }
            if ((res.concluido_imediato || res.status === 'done') && res.resultado) {
                return res.resultado;
            }
            var jobId = res.job_id;
            var falhasRede = 0;
            while (!cancelRef.cancelled) {
                await new Promise(function (r) { setTimeout(r, 1100); });
                if (cancelRef.cancelled) throw new Error('Cancelado');
                try {
                    var stResp = await fetch('/api/painel-tempos/status?job_id=' + encodeURIComponent(jobId));
                    if (stResp.status === 404) {
                        throw new Error('JOB_EXPIRADO');
                    }
                    if (!stResp.ok) {
                        falhasRede++;
                        if (falhasRede >= 12) throw new Error('HTTP ' + stResp.status + ' no status');
                        await new Promise(function (r) { setTimeout(r, 1500); });
                        continue;
                    }
                    var st = await stResp.json();
                    falhasRede = 0;
                    if (!st || !st.sucesso) {
                        throw new Error((st && st.erro) || 'Erro no status');
                    }
                    if (st.status === 'error' || st.status === 'erro') {
                        throw new Error(st.erro || 'Erro ao consolidar mês');
                    }
                    if ((st.status === 'done' || st.status === 'concluido') && st.resultado) {
                        return st.resultado;
                    }
                    if (typeof onProgress === 'function') onProgress(st);
                } catch (errPoll) {
                    if (errPoll && (errPoll.message === 'Cancelado' || errPoll.message === 'JOB_EXPIRADO')) {
                        throw errPoll;
                    }
                    falhasRede++;
                    if (falhasRede >= 12) throw errPoll;
                    await new Promise(function (r) { setTimeout(r, 1500); });
                }
            }
            throw new Error('Cancelado');
        }

        // Até 2 tentativas automáticas (aproveitando dias já cacheados na 1ª tentativa)
        var ultimoErro = null;
        for (var tent = 1; tent <= 2; tent++) {
            if (cancelRef.cancelled) throw new Error('Cancelado');
            try {
                return await tentarUmaVez();
            } catch (e) {
                if (e && e.message === 'Cancelado') throw e;
                ultimoErro = e;
                if (tent < 2) {
                    if (typeof onProgress === 'function') onProgress({ retry: true });
                    await new Promise(function (r) { setTimeout(r, 2000); });
                }
            }
        }
        throw ultimoErro || new Error('Falha ao consolidar cidade');
    }

    function abrirModalPdfTodasCidades() {
        if (getAuthInfo().isShared) return;
        var cidades = listarCidadesDisponiveis();
        if (!cidades.length) {
            alert('Nenhuma cidade disponível para exportação.');
            return;
        }

        var old = $('ptAllPdfModalBackdrop');
        if (old) old.remove();

        var mesPadrao = state.mes || (state.data ? state.data.slice(0, 7) : '') || mesAtualISO();
        var turnoPadrao = state.turnoFiltro || 'all';
        var cancelRef = { cancelled: false };
        var resultadosProntos = null;
        var cfgPronta = null;

        var bd = document.createElement('div');
        bd.id = 'ptAllPdfModalBackdrop';
        bd.className = 'pt-allpdf-backdrop';
        bd.innerHTML = [
            '<div class="pt-allpdf-modal" role="dialog" aria-modal="true">',
            '  <div class="pt-allpdf-head">',
            '    <div>',
            '      <h3>📚 PDFs Mensais Separados — Todas as Cidades</h3>',
            '      <p>Gera <b>2 arquivos PDF individuais por cidade</b> (<b>Tempo Médio × Dia da Semana</b> e <b>Tempo de Jornada</b>) organizados em um pacote <b>.zip</b> para todas as ' + cidades.length + ' cidades.</p>',
            '    </div>',
            '    <button type="button" class="pt-allpdf-close" id="ptAllPdfBtnX" title="Fechar">✕</button>',
            '  </div>',
            '  <div class="pt-allpdf-cfg" id="ptAllPdfCfg">',
            '    <div class="pt-allpdf-field">',
            '      <label for="ptAllPdfMes">Mês de referência</label>',
            '      <input type="month" id="ptAllPdfMes" value="' + esc(mesPadrao) + '" max="' + esc(mesAtualISO()) + '" />',
            '    </div>',
            '    <div class="pt-allpdf-field">',
            '      <label for="ptAllPdfTurno">Turno</label>',
            '      <select id="ptAllPdfTurno">',
            '        <option value="all"' + (turnoPadrao === 'all' ? ' selected' : '') + '>Todos os turnos</option>',
            '        <option value="DIURNO"' + (turnoPadrao === 'DIURNO' ? ' selected' : '') + '>☀️ Somente Diurno</option>',
            '        <option value="NOTURNO"' + (turnoPadrao === 'NOTURNO' ? ' selected' : '') + '>🌙 Somente Noturno</option>',
            '      </select>',
            '    </div>',
            '    <div class="pt-allpdf-field pt-allpdf-field-wide">',
            '      <label>Conteúdo incluído por cidade</label>',
            '      <div class="pt-allpdf-checks">',
            '        <label><input type="checkbox" id="ptAllPdfIncSemana" checked /> 📅 Tempo Médio × Dia da Semana</label>',
            '        <label><input type="checkbox" id="ptAllPdfIncJornada" checked /> ⏱️ Tempo de Jornada</label>',
            '      </div>',
            '    </div>',
            '  </div>',
            '  <div class="pt-allpdf-prog-wrap" id="ptAllPdfProgWrap" style="display:none;">',
            '    <div class="pt-allpdf-prog-top">',
            '      <span id="ptAllPdfProgTxt">Preparando...</span>',
            '      <b id="ptAllPdfProgPct">0%</b>',
            '    </div>',
            '    <div class="pt-prog-track"><div class="pt-prog-bar" id="ptAllPdfProgBar" style="width:4%"></div></div>',
            '  </div>',
            '  <div class="pt-allpdf-city-grid" id="ptAllPdfCityGrid">',
            cidades.map(function (c) {
                return '<div class="pt-allpdf-city-item" id="ptAllPdfCity_' + esc(c.id.replace(/[^a-zA-Z0-9_-]/g, '_')) + '">' +
                    '<span class="nm">' + esc(c.nome) + '</span>' +
                    '<span class="st">Aguardando</span>' +
                    '</div>';
            }).join(''),
            '  </div>',
            '  <div class="pt-allpdf-foot">',
            '    <button type="button" class="pt-btn" id="ptAllPdfBtnCancelar">Cancelar</button>',
            '    <button type="button" class="pt-btn" id="ptAllPdfBtnRetry" style="display:none;background:#FEF2F2;color:#B91C1C;border-color:#FCA5A5;">↻ Reprocessar com erro</button>',
            '    <button type="button" class="pt-btn pt-btn-primary" id="ptAllPdfBtnIniciar">🚀 Carregar Todas e Baixar PDFs (.zip)</button>',
            '    <button type="button" class="pt-btn pt-btn-pdf-ready" id="ptAllPdfBtnAbrir" style="display:none;">📦 Baixar ZIP (PDFs Separados)</button>',
            '  </div>',
            '</div>'
        ].join('');

        document.body.appendChild(bd);

        function fechar() {
            cancelRef.cancelled = true;
            if (bd && bd.parentNode) bd.parentNode.removeChild(bd);
        }

        function setCityStatus(cid, cls, txt, titleTxt) {
            var el = $('ptAllPdfCity_' + cid.replace(/[^a-zA-Z0-9_-]/g, '_'));
            if (!el) return;
            el.className = 'pt-allpdf-city-item ' + (cls || '');
            el.title = titleTxt || '';
            var stEl = el.querySelector('.st');
            if (stEl) stEl.textContent = txt;
        }

        $('ptAllPdfBtnX').addEventListener('click', fechar);
        $('ptAllPdfBtnCancelar').addEventListener('click', fechar);
        bd.addEventListener('click', function (ev) {
            if (ev.target === bd) fechar();
        });

        async function dispararDownloadZip() {
            if (!resultadosProntos || !cfgPronta) return;
            var btnAb = $('ptAllPdfBtnAbrir');
            var origTxt = btnAb.textContent;
            btnAb.disabled = true;
            btnAb.textContent = '⏳ Gerando arquivos PDF...';
            $('ptAllPdfProgTxt').textContent = 'Gerando os arquivos PDF individuais (2 por cidade) e compactando em .zip...';
            try {
                var infoZip = await baixarZipPdfsTodasCidades(resultadosProntos, cfgPronta);
                $('ptAllPdfProgTxt').textContent = '✅ Download iniciado! ' + infoZip.totalPdfs + ' arquivos PDF separados salvos em ' + infoZip.filename;
            } catch (err) {
                var msg = String(err && err.message ? err.message : err);
                $('ptAllPdfProgTxt').textContent = '❌ Erro ao gerar ZIP: ' + msg;
                alert('Erro ao gerar o pacote ZIP de PDFs: ' + msg);
            } finally {
                btnAb.disabled = false;
                btnAb.textContent = origTxt;
            }
        }

        $('ptAllPdfBtnAbrir').addEventListener('click', dispararDownloadZip);

        var resultados = new Array(cidades.length);

        async function executarIndices(indices, mesSel) {
            var total = cidades.length;
            $('ptAllPdfBtnIniciar').disabled = true;
            $('ptAllPdfBtnRetry').style.display = 'none';
            $('ptAllPdfBtnAbrir').style.display = 'none';
            $('ptAllPdfProgWrap').style.display = 'block';

            function contarConcluidas() {
                var c = 0;
                for (var i = 0; i < total; i++) {
                    if (resultados[i]) c++;
                }
                return c;
            }

            function atualizarProg() {
                var conc = contarConcluidas();
                var pct = Math.round((conc / Math.max(1, total)) * 100);
                $('ptAllPdfProgTxt').textContent = 'Consolidando mês ' + mesSel + ' — ' + conc + ' de ' + total + ' cidades';
                $('ptAllPdfProgPct').textContent = pct + '%';
                $('ptAllPdfProgBar').style.width = Math.max(4, pct) + '%';
            }

            indices.forEach(function (i) {
                resultados[i] = null;
                setCityStatus(cidades[i].id, '', 'Na fila...');
            });
            atualizarProg();

            // 1 cidade por vez (o backend já paraleliza 3 dias internos por cidade, evitando picos de RAM/502 no Railway)
            for (var k = 0; k < indices.length; k++) {
                if (cancelRef.cancelled) return;
                var myIdx = indices[k];
                var cidObj = cidades[myIdx];
                setCityStatus(cidObj.id, 'is-loading', '⏳ Carregando...');
                try {
                    var dadosCid = await carregarMesCidadeParaPdf(cidObj.id, mesSel, cancelRef, function (st) {
                        if (st && st.retry) {
                            setCityStatus(cidObj.id, 'is-loading', '⏳ Retentando...');
                            return;
                        }
                        var ec = Number((st && st.etapas_concluidas) || 0);
                        var et = Number((st && st.etapas_total) || 0);
                        if (et > 0) {
                            setCityStatus(cidObj.id, 'is-loading', '⏳ ' + ec + '/' + et + ' dias');
                        }
                    });
                    if (cancelRef.cancelled) return;
                    var qtdSet = (dadosCid && dadosCid.setores ? dadosCid.setores.length : 0);
                    resultados[myIdx] = { id: cidObj.id, nome: cidObj.nome, dados: dadosCid, erro: null };
                    setCityStatus(cidObj.id, qtdSet > 0 ? 'is-ok' : 'is-warn', qtdSet > 0 ? ('✅ ' + qtdSet + ' setores') : '⚠️ Sem dados');
                } catch (err) {
                    if (cancelRef.cancelled) return;
                    var msgErr = String(err && err.message ? err.message : err);
                    resultados[myIdx] = { id: cidObj.id, nome: cidObj.nome, dados: null, erro: msgErr };
                    setCityStatus(cidObj.id, 'is-err', '❌ Erro', msgErr);
                }
                atualizarProg();
            }

            if (cancelRef.cancelled) return;
            resultadosProntos = resultados.slice();
            var okCount = resultadosProntos.filter(function (x) { return x && x.dados && (x.dados.setores || []).length > 0; }).length;
            var errIdxs = [];
            resultadosProntos.forEach(function (x, i) { if (x && x.erro) errIdxs.push(i); });

            $('ptAllPdfProgPct').textContent = '100%';
            $('ptAllPdfProgBar').style.width = '100%';
            $('ptAllPdfBtnIniciar').style.display = 'none';
            $('ptAllPdfBtnAbrir').style.display = 'inline-flex';
            $('ptAllPdfBtnCancelar').textContent = 'Fechar';

            if (errIdxs.length > 0) {
                $('ptAllPdfBtnRetry').style.display = 'inline-flex';
                $('ptAllPdfBtnRetry').textContent = '↻ Reprocessar ' + errIdxs.length + ' com erro';
                $('ptAllPdfProgTxt').textContent = okCount + ' de ' + total + ' cidades prontas (' + errIdxs.length + ' com erro — clique em Reprocessar ou baixe o ZIP assim mesmo).';
            } else {
                $('ptAllPdfProgTxt').textContent = 'Concluído! ' + okCount + ' de ' + total + ' cidades prontas. Gerando pacote ZIP com 2 PDFs por cidade...';
                await dispararDownloadZip();
            }
        }

        $('ptAllPdfBtnRetry').addEventListener('click', async function () {
            if (!cfgPronta) return;
            var errIdxs = [];
            for (var i = 0; i < cidades.length; i++) {
                if (!resultados[i] || resultados[i].erro) errIdxs.push(i);
            }
            if (!errIdxs.length) return;
            cancelRef.cancelled = false;
            await executarIndices(errIdxs, cfgPronta.mes);
        });

        $('ptAllPdfBtnIniciar').addEventListener('click', async function () {
            var mesSel = ($('ptAllPdfMes').value || '').trim();
            var turnoSel = $('ptAllPdfTurno').value || 'all';
            var incSemana = $('ptAllPdfIncSemana').checked;
            var incJornada = $('ptAllPdfIncJornada').checked;
            if (!mesSel) { alert('Selecione o mês de referência.'); return; }
            if (!incSemana && !incJornada) { alert('Selecione ao menos um relatório (Tempo Médio ou Tempo de Jornada).'); return; }

            cancelRef.cancelled = false;
            resultadosProntos = null;
            cfgPronta = { mes: mesSel, turno: turnoSel, incSemana: incSemana, incJornada: incJornada };

            $('ptAllPdfMes').disabled = true;
            $('ptAllPdfTurno').disabled = true;
            $('ptAllPdfIncSemana').disabled = true;
            $('ptAllPdfIncJornada').disabled = true;

            var todosIdxs = cidades.map(function (_, i) { return i; });
            await executarIndices(todosIdxs, mesSel);
        });
    }

    async function baixarZipPdfsTodasCidades(resultados, cfg) {
        var cidadesPayload = [];
        (resultados || []).forEach(function (item) {
            if (!item || !item.dados) return;
            var d = item.dados;
            var r = d.resumo || {};
            var setoresSlim = (d.setores || []).map(function (s) {
                return {
                    codigo: s.codigo,
                    turno: s.turno,
                    dias_executados: s.dias_executados,
                    dias_previstos: s.dias_previstos,
                    pct_cobertura: s.pct_cobertura,
                    tempo_efetivo_medio_s: s.tempo_efetivo_medio_s,
                    duracao_janela_s: s.duracao_janela_s,
                    hora_inicio_hhmm: s.hora_inicio_hhmm,
                    hora_fim_hhmm: s.hora_fim_hhmm,
                    por_dia_semana: s.por_dia_semana || {}
                };
            });
            if (!setoresSlim.length) return;
            cidadesPayload.push({
                id: item.id,
                nome: item.nome,
                resumo: {
                    contrato_id: r.contrato_id || item.id,
                    contrato_nome: r.contrato_nome || item.nome,
                    rotulo_periodo: r.rotulo_periodo || '',
                    data_inicio_fmt: r.data_inicio_fmt || '',
                    data_fim_fmt: r.data_fim_fmt || ''
                },
                setores: setoresSlim
            });
        });

        if (!cidadesPayload.length) {
            throw new Error('Nenhuma cidade com dados disponíveis para gerar os PDFs.');
        }

        var resp = await fetch('/api/painel-tempos/exportar-pdfs-zip', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mes: cfg.mes,
                turno: cfg.turno,
                incSemana: cfg.incSemana,
                incJornada: cfg.incJornada,
                cidades: cidadesPayload
            })
        });

        if (!resp.ok) {
            var errMsg = 'HTTP ' + resp.status;
            try {
                var errJson = await resp.json();
                if (errJson && errJson.erro) errMsg = errJson.erro;
            } catch (_) {}
            throw new Error(errMsg);
        }

        var totalPdfs = Number(resp.headers.get('X-Total-PDFs') || 0);
        var cd = resp.headers.get('Content-Disposition') || '';
        var mFn = cd.match(/filename="([^"]+)"/i);
        var filename = (mFn && mFn[1]) ? mFn[1] : ('PDFs_Painel_Tempos_Todas_Cidades_' + cfg.mes + '.zip');

        var blob = await resp.blob();
        var url = window.URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
            if (a.parentNode) a.parentNode.removeChild(a);
            window.URL.revokeObjectURL(url);
        }, 1500);

        return { filename: filename, totalPdfs: totalPdfs || (cidadesPayload.length * ((cfg.incSemana ? 1 : 0) + (cfg.incJornada ? 1 : 0))) };
    }

    function abrirPdfConsolidadoTodasCidades(resultados, cfg, silenciosoPopup) {
        var logoUrl = window.location.origin + '/static/logo-locar.png';
        var geradoEm = new Date().toLocaleString('pt-BR');
        var turnoTxt = cfg.turno === 'DIURNO' ? 'Somente Diurno' : (cfg.turno === 'NOTURNO' ? 'Somente Noturno' : 'Todos os turnos');
        var tituloTipos = (cfg.incSemana && cfg.incJornada)
            ? 'Tempo Médio × Dia da Semana & Tempo de Jornada'
            : (cfg.incSemana ? 'Tempo Médio × Dia da Semana' : 'Tempo de Jornada (Entrada → Saída)');

        var mesParts = String(cfg.mes || '').split('-');
        var nomesMeses = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
        var mesRotulo = (mesParts.length === 2 && nomesMeses[Number(mesParts[1]) - 1])
            ? (nomesMeses[Number(mesParts[1]) - 1] + '/' + mesParts[0])
            : cfg.mes;

        function filtrarSetoresCid(dadosCid) {
            var lista = (dadosCid && dadosCid.setores) || [];
            if (!cfg.turno || cfg.turno === 'all') return lista;
            return lista.filter(function (s) { return s.turno === cfg.turno; });
        }

        // Prepara seções de cada cidade e coleta KPIs para a capa executiva
        var resumoLinhas = [];
        var paginasCidadesHtml = '';
        var totCidadesComDados = 0;
        var totSetoresGeral = 0;
        var totAlertasSem = 0;
        var totUrgGeral = 0;
        var totExtGeral = 0;

        resultados.forEach(function (item) {
            if (!item) return;
            var d = item.dados;
            var r = (d && d.resumo) || {};
            var cidNome = r.contrato_nome || item.nome || item.id;
            var periodoCid = r.rotulo_periodo || (r.data_inicio_fmt && r.data_fim_fmt ? (r.data_inicio_fmt + ' a ' + r.data_fim_fmt) : mesRotulo);
            var ehRascol = (item.id === 'jaboatao') || (r.contrato_id === 'jaboatao');
            var platNome = ehRascol ? 'Rascol' : 'Inlog';
            var setCid = d ? filtrarSetoresCid(d) : [];

            if (!d || !setCid.length) {
                resumoLinhas.push(
                    '<tr>' +
                    '<td><b>' + esc(cidNome) + '</b></td>' +
                    '<td class="c mut">0</td>' +
                    '<td class="c mut">—</td>' +
                    '<td class="c mut">—</td>' +
                    '<td class="c mut">—</td>' +
                    '<td class="c mut">' + (item.erro ? '<span class="b err">Erro</span>' : 'Sem dados') + '</td>' +
                    '<td class="c mut">—</td>' +
                    '</tr>'
                );
                return;
            }

            totCidadesComDados++;
            totSetoresGeral += setCid.length;

            var secSem = gerarSecaoPdfSemana(setCid, { somenteAlertas: false });
            var secJor = gerarSecaoPdfJornada(setCid, { somenteAlertas: false });
            var medCobCid = setCid.reduce(function (a, s) { return a + Number(s.pct_cobertura || 0); }, 0) / setCid.length;

            totAlertasSem += secSem.stats.qMA;
            totUrgGeral += secJor.stats.qUrg;
            totExtGeral += secJor.stats.qExt;

            resumoLinhas.push(
                '<tr>' +
                '<td><b>' + esc(cidNome) + '</b><div class="sm">' + esc(periodoCid) + ' · ' + platNome + '</div></td>' +
                '<td class="c"><b>' + setCid.length + '</b></td>' +
                '<td class="c ok"><b>' + medCobCid.toFixed(1) + '%</b></td>' +
                '<td class="c"><b>' + fmtDur(secSem.stats.medGerW) + '</b></td>' +
                '<td class="c ' + (secJor.stats.medGerJ > 37200 ? 'err' : (secJor.stats.medGerJ >= 30000 ? 'warn' : 'ok')) + '"><b>' + fmtDur(secJor.stats.medGerJ) + '</b></td>' +
                '<td class="c">' + (secSem.stats.qMA > 0 ? '<span class="b err">' + secSem.stats.qMA + ' muito abaixo</span>' : '<span class="b ok">0</span>') + (secSem.stats.qAb > 0 ? ' <span class="sm">(' + secSem.stats.qAb + ' mod.)</span>' : '') + '</td>' +
                '<td class="c">' + (secJor.stats.qUrg > 0 ? '<span class="b err">' + secJor.stats.qUrg + ' urg.</span> ' : '') + (secJor.stats.qExt > 0 ? '<span class="b warn">' + secJor.stats.qExt + ' extra</span>' : (secJor.stats.qUrg === 0 ? '<span class="b ok">Padrão</span>' : '')) + '</td>' +
                '</tr>'
            );

            if (cfg.incSemana) {
                paginasCidadesHtml += '<div class="pdf-page pdf-page-break">' +
                    '  <div class="pdf-head">' +
                    '    <div class="pdf-head-left">' +
                    '      <img src="' + logoUrl + '" alt="Locar" onerror="this.style.display=\'none\'">' +
                    '      <div>' +
                    '        <div class="pdf-eyebrow">' + esc(cidNome) + ' · Relatório Mensal Consolidado</div>' +
                    '        <div class="pdf-title">📅 Tempo Médio por Setor × Dia da Semana — ' + esc(cidNome) + '</div>' +
                    '        <div class="pdf-sub">Comparativo semanal do tempo efetivo médio por setor e desvios no mês</div>' +
                    '      </div>' +
                    '    </div>' +
                    '    <div class="pdf-meta">' +
                    '      <div><b>Município:</b> ' + esc(cidNome) + '</div>' +
                    '      <div><b>Período:</b> ' + esc(periodoCid) + '</div>' +
                    '      <div><b>Turno:</b> ' + esc(turnoTxt) + '</div>' +
                    '      <div><b>Fonte:</b> API ' + platNome + '</div>' +
                    '    </div>' +
                    '  </div>' +
                    secSem.html +
                    '  <div class="pdf-foot"><span>Sistema LC · Tempo Médio × Dia da Semana</span><span>' + esc(cidNome) + ' · ' + esc(periodoCid) + '</span></div>' +
                    '</div>';
            }

            if (cfg.incJornada) {
                paginasCidadesHtml += '<div class="pdf-page pdf-page-break">' +
                    '  <div class="pdf-head">' +
                    '    <div class="pdf-head-left">' +
                    '      <img src="' + logoUrl + '" alt="Locar" onerror="this.style.display=\'none\'">' +
                    '      <div>' +
                    '        <div class="pdf-eyebrow">' + esc(cidNome) + ' · Relatório Mensal Consolidado</div>' +
                    '        <div class="pdf-title">⏱️ Tempo de Jornada (Entrada → Saída) × Dia da Semana — ' + esc(cidNome) + '</div>' +
                    '        <div class="pdf-sub">Controle de jornada operacional por setor · Padrão &lt; 08h20 · Hora Extra 08h20–10h20 · Urgência &gt; 10h20</div>' +
                    '      </div>' +
                    '    </div>' +
                    '    <div class="pdf-meta">' +
                    '      <div><b>Município:</b> ' + esc(cidNome) + '</div>' +
                    '      <div><b>Período:</b> ' + esc(periodoCid) + '</div>' +
                    '      <div><b>Turno:</b> ' + esc(turnoTxt) + '</div>' +
                    '      <div><b>Fonte:</b> API ' + platNome + '</div>' +
                    '    </div>' +
                    '  </div>' +
                    secJor.html +
                    '  <div class="pdf-foot"><span>Sistema LC · Tempo de Jornada (Entrada → Saída)</span><span>' + esc(cidNome) + ' · ' + esc(periodoCid) + '</span></div>' +
                    '</div>';
            }
        });

        var capaHtml = '<div class="pdf-page">' +
            '  <div class="pdf-head">' +
            '    <div class="pdf-head-left">' +
            '      <img src="' + logoUrl + '" alt="Locar" onerror="this.style.display=\'none\'">' +
            '      <div>' +
            '        <div class="pdf-eyebrow">Painel Completo de Tempos &amp; Operação · Locar Saneamento Ambiental</div>' +
            '        <div class="pdf-title">Relatório Mensal Consolidado — Todas as Cidades</div>' +
            '        <div class="pdf-sub">' + esc(tituloTipos) + '</div>' +
            '      </div>' +
            '    </div>' +
            '    <div class="pdf-meta">' +
            '      <div><b>Escopo:</b> Todas as Cidades (' + totCidadesComDados + ' com dados)</div>' +
            '      <div><b>Mês:</b> ' + esc(mesRotulo) + '</div>' +
            '      <div><b>Turno:</b> ' + esc(turnoTxt) + '</div>' +
            '      <div><b>Gerado em:</b> ' + esc(geradoEm) + '</div>' +
            '    </div>' +
            '  </div>' +
            '  <div class="pdf-kpis">' +
            '    <div class="pdf-kpi"><div class="lbl">CIDADES CONSOLIDADAS</div><div class="val">' + totCidadesComDados + '</div><div class="sub">de ' + resultados.length + ' município(s)</div></div>' +
            '    <div class="pdf-kpi"><div class="lbl">TOTAL DE SETORES</div><div class="val">' + totSetoresGeral + '</div><div class="sub">no mês ' + esc(mesRotulo) + '</div></div>' +
            '    <div class="pdf-kpi ' + (totAlertasSem > 0 ? 'err-box' : 'ok-box') + '"><div class="lbl">TEMPO MÉDIO ≤ -20%</div><div class="val">' + totAlertasSem + '</div><div class="sub">ocorrências dia/setor</div></div>' +
            '    <div class="pdf-kpi ' + (totUrgGeral > 0 ? 'err-box' : (totExtGeral > 0 ? 'warn-box' : 'ok-box')) + '"><div class="lbl">JORNADA URGÊNCIA (&gt; 10h20)</div><div class="val">' + totUrgGeral + '</div><div class="sub">' + totExtGeral + ' hora extra (08h20–10h20)</div></div>' +
            '  </div>' +
            '  <div class="pdf-card"><h4>Resumo Comparativo Mensal por Município</h4>' +
            '    <table><thead><tr>' +
            '      <th>Município</th><th class="c">Setores</th><th class="c">Cobertura Média</th><th class="c">Tempo Efetivo Médio</th><th class="c">Jornada Média</th><th class="c">Alertas Tempo Médio</th><th class="c">Alertas Jornada</th>' +
            '    </tr></thead><tbody>' + resumoLinhas.join('') + '</tbody></table>' +
            '  </div>' +
            '  <div class="pdf-foot"><span>Sistema LC · Consolidado Mensal Todas as Cidades (' + esc(tituloTipos) + ')</span><span>' + esc(mesRotulo) + ' · Gerado em ' + esc(geradoEm) + '</span></div>' +
            '</div>';

        var docHtml = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>' + esc('PDF Mensal Todas as Cidades — ' + tituloTipos + ' (' + mesRotulo + ')') + '</title>' +
            '<style>' + obterCssPdfBase() + '</style></head><body>' +
            '<div class="pdf-toolbar"><span>📚 Pré-visualização Consolidada — <b>' + esc(tituloTipos) + '</b> · ' + totCidadesComDados + ' cidades (' + esc(mesRotulo) + ')</span><button type="button" onclick="window.print()">🖨️ Salvar / Imprimir PDF</button></div>' +
            capaHtml +
            paginasCidadesHtml +
            '<script>window.addEventListener("load", function(){ setTimeout(function(){ window.print(); }, 450); });</script>' +
            '</body></html>';

        var win = window.open('', '_blank');
        if (!win) {
            if (!silenciosoPopup) {
                alert('O navegador bloqueou a abertura da janela de PDF. Permita pop-ups para este site e tente novamente.');
            }
            return false;
        }
        win.document.open();
        win.document.write(docHtml);
        win.document.close();
        return true;
    }

    function renderAbaSemana(box) {
        var setoresBase = filtrarSetores();
        var nomesDias = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
        var nomesLongos = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];

        // Verifica se há operação aos domingos para decidir se exibe a coluna Dom
        var temDomingo = setoresBase.some(function (s) {
            return s.por_dia_semana && s.por_dia_semana['6'];
        });
        var diasCols = temDomingo ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5];

        // Calcula estatísticas gerais de desvios e médias por dia da semana
        var qtdMuitoAbaixo = 0;
        var qtdAbaixo = 0;
        var somaPorDia = {};
        var cntPorDia = {};
        var topAlertas = [];

        setoresBase.forEach(function (s) {
            var pds = s.por_dia_semana || {};
            diasCols.forEach(function (wi) {
                var cell = pds[String(wi)];
                if (!cell) return;
                somaPorDia[wi] = (somaPorDia[wi] || 0) + Number(cell.tempo_medio_s || 0);
                cntPorDia[wi] = (cntPorDia[wi] || 0) + 1;
                if (cell.status_desvio === 'muito_abaixo') {
                    qtdMuitoAbaixo++;
                    topAlertas.push({
                        setor: s.codigo,
                        dia: nomesDias[wi],
                        desvio: cell.desvio_pct,
                        tempo_s: cell.tempo_medio_s,
                        media_s: s.tempo_efetivo_medio_s
                    });
                } else if (cell.status_desvio === 'abaixo') {
                    qtdAbaixo++;
                }
            });
        });

        topAlertas.sort(function (a, b) { return a.desvio - b.desvio; });

        var menorDia = null, maiorDia = null;
        diasCols.forEach(function (wi) {
            if (!cntPorDia[wi]) return;
            var med = somaPorDia[wi] / cntPorDia[wi];
            if (!menorDia || med < menorDia.med) menorDia = { idx: wi, med: med };
            if (!maiorDia || med > maiorDia.med) maiorDia = { idx: wi, med: med };
        });

        // Aplica filtro rápido "somente setores com alerta" se ativo
        var setoresExibidos = setoresBase;
        if (state.somenteAlertasSemana) {
            setoresExibidos = setoresBase.filter(function (s) {
                var pds = s.por_dia_semana || {};
                return diasCols.some(function (wi) {
                    var c = pds[String(wi)];
                    return c && (c.status_desvio === 'muito_abaixo' || c.status_desvio === 'abaixo');
                });
            });
        }

        // Banner de resumo e alertas
        var summaryHtml = [
            '<div class="pt-wk-summary">',
            '  <div class="pt-wk-stat ' + (qtdMuitoAbaixo > 0 ? 'pt-wk-stat-danger' : 'pt-wk-stat-ok') + '">',
            '    <div class="pt-wk-stat-lbl">ALERTAS MUITO ABAIXO (≤ -20%)</div>',
            '    <div class="pt-wk-stat-val">' + qtdMuitoAbaixo + ' <span class="pt-wk-stat-sub">ocorrência(s) · ' + qtdAbaixo + ' moderada(s) (-10% a -20%)</span></div>',
            '  </div>',
            '  <div class="pt-wk-stat">',
            '    <div class="pt-wk-stat-lbl">DIA DA SEMANA MAIS BAIXO (MÉDIA)</div>',
            '    <div class="pt-wk-stat-val">' + (menorDia ? (nomesLongos[menorDia.idx] + ' · ' + fmtDur(menorDia.med)) : '--') + '</div>',
            '  </div>',
            '  <div class="pt-wk-stat">',
            '    <div class="pt-wk-stat-lbl">DIA DA SEMANA MAIS LONGO (MÉDIA)</div>',
            '    <div class="pt-wk-stat-val">' + (maiorDia ? (nomesLongos[maiorDia.idx] + ' · ' + fmtDur(maiorDia.med)) : '--') + '</div>',
            '  </div>',
            '</div>'
        ].join('');

        var alertasBannerHtml = '';
        if (topAlertas.length > 0) {
            var chips = topAlertas.slice(0, 6).map(function (a) {
                return '<span class="pt-wk-alert-chip"><strong>' + esc(a.setor) + '</strong> · ' + a.dia + ': ' + fmtDur(a.tempo_s) + ' <em>(' + a.desvio.toFixed(0) + '% vs média ' + fmtDur(a.media_s) + ')</em></span>';
            }).join('');
            alertasBannerHtml = '<div class="pt-wk-alerts-bar"><span class="pt-wk-alerts-title">⚠️ Principais desvios abaixo da média:</span>' + chips + '</div>';
        }

        var thDias = diasCols.map(function (wi) {
            return '<th style="text-align:center;">' + nomesDias[wi] + '</th>';
        }).join('');

        var rowsHtml = setoresExibidos.map(function (s) {
            var pds = s.por_dia_semana || {};
            var exp = Boolean(state.expandSemana[s.codigo]);
            var badgeTurno = s.turno === 'NOTURNO'
                ? '<span class="pt-badge pt-badge-noturno">Noturno</span>'
                : '<span class="pt-badge pt-badge-diurno">Diurno</span>';

            var temAlertaLinha = false;
            var tdsDias = diasCols.map(function (wi) {
                var cell = pds[String(wi)];
                if (!cell) {
                    return '<td class="pt-wk-cell pt-wk-empty">—</td>';
                }
                var st = cell.status_desvio || 'normal';
                var desv = Number(cell.desvio_pct || 0);
                var cls = 'pt-wk-normal';
                var tagHtml = '';
                if (st === 'muito_abaixo') {
                    cls = 'pt-wk-very-low';
                    temAlertaLinha = true;
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-vlow">▼ ' + desv.toFixed(0) + '%</span>';
                } else if (st === 'abaixo') {
                    cls = 'pt-wk-low';
                    temAlertaLinha = true;
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-low">▼ ' + desv.toFixed(0) + '%</span>';
                } else if (st === 'muito_acima') {
                    cls = 'pt-wk-high';
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-high">▲ +' + desv.toFixed(0) + '%</span>';
                } else if (st === 'acima') {
                    cls = 'pt-wk-above';
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-above">▲ +' + desv.toFixed(0) + '%</span>';
                } else {
                    var sinal = desv > 0 ? '+' : '';
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-norm">' + sinal + desv.toFixed(0) + '%</span>';
                }

                var tooltip = nomesLongos[wi] + ' · Média: ' + fmtDur(cell.tempo_medio_s) +
                    ' (' + cell.qtd_dias + 'x no mês, ' + Number(cell.pct_cobertura_media || 0).toFixed(1) + '% cob.)' +
                    '\nDesvio vs média do setor: ' + (desv > 0 ? '+' : '') + desv.toFixed(1) + '%';

                return '<td class="pt-wk-cell ' + cls + '" title="' + esc(tooltip) + '">' +
                    '<div class="pt-wk-time">' + fmtDur(cell.tempo_medio_s) + '</div>' +
                    '<div class="pt-wk-meta">' + tagHtml + ' <span class="pt-wk-cnt">' + cell.qtd_dias + 'x</span></div>' +
                    '</td>';
            }).join('');

            var rowHtml = '<tr class="pt-row-main ' + (exp ? 'pt-row-expanded' : '') + '" data-wk-setor="' + esc(s.codigo) + '">' +
                '<td><strong>' + (exp ? '▾ ' : '▸ ') + esc(s.codigo) + '</strong> ' + badgeTurno +
                (temAlertaLinha ? ' <span class="pt-wk-dot-alert" title="Possui dia(s) abaixo da média">●</span>' : '') +
                '<div style="font-size:0.66rem;color:#64748B;">' + (s.dias_executados || 0) + '/' + (s.dias_previstos || 0) + ' dias · ' + Number(s.pct_cobertura || 0).toFixed(1) + '% cob.</div></td>' +
                '<td style="text-align:center;background:#F8FAFC;"><strong>' + fmtDur(s.tempo_efetivo_medio_s) + '</strong><div style="font-size:0.65rem;color:#64748B;">média mês</div></td>' +
                tdsDias +
                '</tr>';

            if (exp) {
                var detCols = diasCols.map(function (wi) {
                    var cell = pds[String(wi)];
                    if (!cell || !cell.ocorrencias || !cell.ocorrencias.length) {
                        return '<div class="pt-wk-det-col"><div class="pt-wk-det-head">' + nomesDias[wi] + '</div><div class="pt-wk-det-empty">Sem operação</div></div>';
                    }
                    var items = cell.ocorrencias.map(function (o) {
                        var desvDia = s.tempo_efetivo_medio_s > 60 ? ((o.tempo_s - s.tempo_efetivo_medio_s) / s.tempo_efetivo_medio_s * 100) : 0;
                        var lowCls = desvDia <= -20 ? ' is-low' : '';
                        return '<button type="button" class="pt-wk-day-pill' + lowCls + '" data-drill-data="' + esc(o.data_iso) + '" title="Clique para abrir o dia ' + esc(o.data_fmt) + ' (' + esc(o.placa || 'sem placa') + ')">' +
                            '<span>' + esc(o.data_fmt) + '</span><strong>' + fmtDur(o.tempo_s) + '</strong>' +
                            '</button>';
                    }).join('');
                    return '<div class="pt-wk-det-col">' +
                        '<div class="pt-wk-det-head">' + nomesDias[wi] + ' <span>(' + fmtDur(cell.tempo_medio_s) + ')</span></div>' +
                        '<div class="pt-wk-det-list">' + items + '</div>' +
                        '</div>';
                }).join('');

                rowHtml += '<tr class="pt-expand-row"><td colspan="' + (diasCols.length + 2) + '">' +
                    '<div style="font-size:0.73rem;font-weight:800;color:#0F766E;margin-bottom:8px;">📆 Execuções individuais de ' + esc(s.codigo) + ' no mês (clique em uma data para abrir o dia completo):</div>' +
                    '<div class="pt-wk-det-grid">' + detCols + '</div>' +
                    '</td></tr>';
            }
            return rowHtml;
        }).join('');

        // Linha de rodapé com a média geral por dia da semana
        var mediaGeralSetores = setoresBase.length
            ? setoresBase.reduce(function (acc, s) { return acc + Number(s.tempo_efetivo_medio_s || 0); }, 0) / setoresBase.length
            : 0;
        var tfootDias = diasCols.map(function (wi) {
            if (!cntPorDia[wi]) return '<td style="text-align:center;color:#94A3B8;">—</td>';
            var med = somaPorDia[wi] / cntPorDia[wi];
            return '<td style="text-align:center;"><strong>' + fmtDur(med) + '</strong><div style="font-size:0.64rem;color:#64748B;">' + cntPorDia[wi] + ' set.</div></td>';
        }).join('');

        box.innerHTML = [
            summaryHtml,
            alertasBannerHtml,
            '<div class="pt-panel">',
            '  <div class="pt-panel-head">',
            '    <div>',
            '      <h3>Tempo Médio por Setor × Dia da Semana (' + setoresExibidos.length + ' setor(es))</h3>',
            '      <div class="pt-wk-legend">',
            '        <span><i class="pt-wk-sw pt-wk-very-low"></i> Muito abaixo (≤ -20%)</span>',
            '        <span><i class="pt-wk-sw pt-wk-low"></i> Abaixo (-10% a -20%)</span>',
            '        <span><i class="pt-wk-sw pt-wk-normal"></i> Normal</span>',
            '        <span><i class="pt-wk-sw pt-wk-high"></i> Muito acima (≥ +20%)</span>',
            '      </div>',
            '    </div>',
            '    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">',
            '      <button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'all' ? 'active' : '') + '" data-wk-turno="all">Todos</button>',
            '      <button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'DIURNO' ? 'active' : '') + '" data-wk-turno="DIURNO">☀️ Diurno</button>',
            '      <button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'NOTURNO' ? 'active' : '') + '" data-wk-turno="NOTURNO">🌙 Noturno</button>',
            '      <button type="button" class="pt-btn-sm ' + (state.somenteAlertasSemana ? 'pt-btn-alert-on' : '') + '" id="ptBtnFiltroAlertasSemana">' + (state.somenteAlertasSemana ? '✓ Mostrando só alertas' : '⚠️ Filtrar só setores com alerta') + '</button>',
            '    </div>',
            '  </div>',
            '  <div class="pt-table-wrap"><table class="pt-table pt-wk-table">',
            '    <thead><tr><th>Setor</th><th style="text-align:center;">Média Mês</th>' + thDias + '</tr></thead>',
            '    <tbody>' + (rowsHtml || '<tr><td colspan="' + (diasCols.length + 2) + '" style="text-align:center;color:#64748B;padding:24px;">Nenhum setor encontrado com os filtros atuais.</td></tr>') + '</tbody>',
            (setoresBase.length ? '    <tfoot><tr class="pt-wk-foot"><td><strong>MÉDIA GERAL DOS SETORES</strong></td><td style="text-align:center;"><strong>' + fmtDur(mediaGeralSetores) + '</strong></td>' + tfootDias + '</tr></tfoot>' : ''),
            '  </table></div>',
            '</div>'
        ].join('');

        box.querySelectorAll('button[data-wk-turno]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var val = btn.getAttribute('data-wk-turno') || 'all';
                state.turnoFiltro = val;
                if ($('ptFilterTurno')) $('ptFilterTurno').value = val;
                renderizarConteudoAba();
            });
        });

        var btnAlerta = $('ptBtnFiltroAlertasSemana');
        if (btnAlerta) {
            btnAlerta.addEventListener('click', function () {
                state.somenteAlertasSemana = !state.somenteAlertasSemana;
                renderAbaSemana(box);
            });
        }

        box.querySelectorAll('tr[data-wk-setor]').forEach(function (tr) {
            tr.addEventListener('click', function () {
                var cod = tr.getAttribute('data-wk-setor');
                state.expandSemana[cod] = !state.expandSemana[cod];
                renderAbaSemana(box);
            });
        });

        box.querySelectorAll('.pt-wk-day-pill[data-drill-data]').forEach(function (btn) {
            btn.addEventListener('click', function (ev) {
                ev.stopPropagation();
                var d = btn.getAttribute('data-drill-data');
                if (!d) return;
                state.mesBackup = { mes: state.mes, dados: state.dados, jobId: state.jobId };
                state.modo = 'dia';
                state.data = d;
                state.abaAtiva = 'timeline';
                if ($('ptBtnVoltarMes')) $('ptBtnVoltarMes').style.display = 'inline-flex';
                sincronizarControlesTopo();
                carregarDados(false);
            });
        });
        injetarBotaoPdfAba(box);
    }

    function renderAbaJornada(box) {
        var LIM_PADRAO_S = 30000;   // 08h20 = 30.000s
        var LIM_URGENCIA_S = 37200; // 10h20 = 37.200s
        var setoresBase = filtrarSetores();
        var nomesDias = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
        var nomesLongos = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];

        function classificarJornada(segS) {
            var v = Number(segS || 0);
            if (v > LIM_URGENCIA_S) return 'urgencia';
            if (v >= LIM_PADRAO_S) return 'hora_extra';
            return 'padrao';
        }

        function janelaDia(cell) {
            if (!cell) return 0;
            if (cell.duracao_janela_media_s != null) return Number(cell.duracao_janela_media_s || 0);
            var occs = cell.ocorrencias || [];
            if (occs.length && occs[0].duracao_janela_s != null) {
                return occs.reduce(function (a, o) { return a + Number(o.duracao_janela_s || 0); }, 0) / occs.length;
            }
            return Number(cell.tempo_medio_s || 0);
        }

        var temDomingo = setoresBase.some(function (s) {
            return s.por_dia_semana && s.por_dia_semana['6'];
        });
        var diasCols = temDomingo ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5];

        var qtdUrgencia = 0;
        var qtdHoraExtra = 0;
        var somaPorDia = {};
        var cntPorDia = {};
        var topAlertas = [];

        setoresBase.forEach(function (s) {
            var pds = s.por_dia_semana || {};
            diasCols.forEach(function (wi) {
                var cell = pds[String(wi)];
                if (!cell) return;
                var janS = janelaDia(cell);
                somaPorDia[wi] = (somaPorDia[wi] || 0) + janS;
                cntPorDia[wi] = (cntPorDia[wi] || 0) + 1;
                var stJ = classificarJornada(janS);
                if (stJ === 'urgencia') {
                    qtdUrgencia++;
                    topAlertas.push({
                        setor: s.codigo,
                        dia: nomesDias[wi],
                        janS: janS,
                        excessoS: janS - LIM_PADRAO_S,
                        st: stJ,
                        ent: cell.hora_inicio_media_hhmm || '--:--',
                        sai: cell.hora_fim_media_hhmm || '--:--'
                    });
                } else if (stJ === 'hora_extra') {
                    qtdHoraExtra++;
                    topAlertas.push({
                        setor: s.codigo,
                        dia: nomesDias[wi],
                        janS: janS,
                        excessoS: janS - LIM_PADRAO_S,
                        st: stJ,
                        ent: cell.hora_inicio_media_hhmm || '--:--',
                        sai: cell.hora_fim_media_hhmm || '--:--'
                    });
                }
            });
        });

        topAlertas.sort(function (a, b) { return b.janS - a.janS; });

        var menorDia = null, maiorDia = null;
        diasCols.forEach(function (wi) {
            if (!cntPorDia[wi]) return;
            var med = somaPorDia[wi] / cntPorDia[wi];
            if (!menorDia || med < menorDia.med) menorDia = { idx: wi, med: med };
            if (!maiorDia || med > maiorDia.med) maiorDia = { idx: wi, med: med };
        });

        var setoresExibidos = setoresBase;
        if (state.somenteAlertasJornada) {
            setoresExibidos = setoresBase.filter(function (s) {
                var pds = s.por_dia_semana || {};
                return diasCols.some(function (wi) {
                    var c = pds[String(wi)];
                    if (!c) return false;
                    return classificarJornada(janelaDia(c)) !== 'padrao';
                });
            });
        }

        var statCardCls = qtdUrgencia > 0 ? 'pt-wk-stat-danger' : (qtdHoraExtra > 0 ? 'pt-wk-stat-warn' : 'pt-wk-stat-ok');
        var summaryHtml = [
            '<div class="pt-wk-summary">',
            '  <div class="pt-wk-stat ' + statCardCls + '">',
            '    <div class="pt-wk-stat-lbl">ALERTAS DE JORNADA (> 08h20 PADRÃO)</div>',
            '    <div class="pt-wk-stat-val">' + qtdUrgencia + ' urgência(s) <span class="pt-wk-stat-sub">(> 10h20) · ' + qtdHoraExtra + ' hora extra (08h20 a 10h20)</span></div>',
            '  </div>',
            '  <div class="pt-wk-stat">',
            '    <div class="pt-wk-stat-lbl">DIA DA SEMANA MAIS CURTO (JORNADA)</div>',
            '    <div class="pt-wk-stat-val">' + (menorDia ? (nomesLongos[menorDia.idx] + ' · ' + fmtDur(menorDia.med)) : '--') + '</div>',
            '  </div>',
            '  <div class="pt-wk-stat">',
            '    <div class="pt-wk-stat-lbl">DIA DA SEMANA MAIS LONGO (JORNADA)</div>',
            '    <div class="pt-wk-stat-val">' + (maiorDia ? (nomesLongos[maiorDia.idx] + ' · ' + fmtDur(maiorDia.med)) : '--') + '</div>',
            '  </div>',
            '</div>'
        ].join('');

        var alertasBannerHtml = '';
        if (topAlertas.length > 0) {
            var chips = topAlertas.slice(0, 6).map(function (a) {
                var rot = a.st === 'urgencia' ? '🚨 Urgência' : '⚠️ Hora Extra';
                return '<span class="pt-wk-alert-chip" style="' + (a.st === 'hora_extra' ? 'border-color:#FCD34D;background:#FFFBEB;color:#92400E;' : '') + '"><strong>' + esc(a.setor) + '</strong> · ' + a.dia + ': ' + fmtDur(a.janS) + ' <em style="' + (a.st === 'hora_extra' ? 'color:#B45309;' : '') + '">(' + rot + ' +' + fmtDur(a.excessoS) + ')</em></span>';
            }).join('');
            alertasBannerHtml = '<div class="pt-wk-alerts-bar"><span class="pt-wk-alerts-title">⏱️ Principais jornadas acima de 08h20:</span>' + chips + '</div>';
        }

        var thDias = diasCols.map(function (wi) {
            return '<th style="text-align:center;">' + nomesDias[wi] + '</th>';
        }).join('');

        var rowsHtml = setoresExibidos.map(function (s) {
            var pds = s.por_dia_semana || {};
            var exp = Boolean(state.expandJornada[s.codigo]);
            var badgeTurno = s.turno === 'NOTURNO'
                ? '<span class="pt-badge pt-badge-noturno">Noturno</span>'
                : '<span class="pt-badge pt-badge-diurno">Diurno</span>';

            var temUrgLinha = false;
            var temExtraLinha = false;
            var tdsDias = diasCols.map(function (wi) {
                var cell = pds[String(wi)];
                if (!cell) {
                    return '<td class="pt-wk-cell pt-wk-empty">—</td>';
                }
                var janS = janelaDia(cell);
                var stJ = classificarJornada(janS);
                var excS = Math.max(0, janS - LIM_PADRAO_S);
                var ent = cell.hora_inicio_media_hhmm || '--:--';
                var sai = cell.hora_fim_media_hhmm || '--:--';
                var cls = 'pt-wk-normal';
                var tagHtml = '<span class="pt-wk-tag pt-wk-tag-norm">Padrão</span>';
                if (stJ === 'urgencia') {
                    cls = 'pt-wk-very-low';
                    temUrgLinha = true;
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-vlow">+' + fmtDur(excS) + '</span>';
                } else if (stJ === 'hora_extra') {
                    cls = 'pt-wk-low';
                    temExtraLinha = true;
                    tagHtml = '<span class="pt-wk-tag pt-wk-tag-low">+' + fmtDur(excS) + '</span>';
                }

                var tooltip = nomesLongos[wi] + ' · Jornada média: ' + fmtDur(janS) +
                    ' (' + ent + ' → ' + sai + ')' +
                    '\nOcorrências: ' + cell.qtd_dias + 'x no mês' +
                    (excS > 0 ? ('\nExcesso sobre 08h20: +' + fmtDur(excS)) : '\nDentro da jornada padrão (< 08h20)');

                return '<td class="pt-wk-cell ' + cls + '" title="' + esc(tooltip) + '">' +
                    '<div class="pt-wk-time">' + fmtDur(janS) + '</div>' +
                    '<div style="font-size:0.62rem;color:#64748B;margin-top:1px;">' + esc(ent) + '→' + esc(sai) + '</div>' +
                    '<div class="pt-wk-meta">' + tagHtml + ' <span class="pt-wk-cnt">' + cell.qtd_dias + 'x</span></div>' +
                    '</td>';
            }).join('');

            var stMes = classificarJornada(s.duracao_janela_s);
            var mesColor = stMes === 'urgencia' ? '#B91C1C' : (stMes === 'hora_extra' ? '#B45309' : '#0F766E');
            var mesBg = stMes === 'urgencia' ? '#FEF2F2' : (stMes === 'hora_extra' ? '#FFFBEB' : '#F8FAFC');
            var dotHtml = temUrgLinha
                ? ' <span class="pt-wk-dot-alert" title="Possui dia(s) em urgência (> 10h20)">●</span>'
                : (temExtraLinha ? ' <span style="color:#D97706;font-size:0.7rem;" title="Possui dia(s) em hora extra (08h20–10h20)">●</span>' : '');

            var rowHtml = '<tr class="pt-row-main ' + (exp ? 'pt-row-expanded' : '') + '" data-jor-setor="' + esc(s.codigo) + '">' +
                '<td><strong>' + (exp ? '▾ ' : '▸ ') + esc(s.codigo) + '</strong> ' + badgeTurno + dotHtml +
                '<div style="font-size:0.66rem;color:#64748B;">' + (s.dias_executados || 0) + '/' + (s.dias_previstos || 0) + ' dias · ' + esc(s.hora_inicio_hhmm || '--:--') + ' → ' + esc(s.hora_fim_hhmm || '--:--') + '</div></td>' +
                '<td style="text-align:center;background:' + mesBg + ';"><strong style="color:' + mesColor + ';">' + fmtDur(s.duracao_janela_s) + '</strong><div style="font-size:0.64rem;color:#64748B;">média mês</div></td>' +
                tdsDias +
                '</tr>';

            if (exp) {
                var detCols = diasCols.map(function (wi) {
                    var cell = pds[String(wi)];
                    if (!cell || !cell.ocorrencias || !cell.ocorrencias.length) {
                        return '<div class="pt-wk-det-col"><div class="pt-wk-det-head">' + nomesDias[wi] + '</div><div class="pt-wk-det-empty">Sem operação</div></div>';
                    }
                    var janMedW = janelaDia(cell);
                    var items = cell.ocorrencias.map(function (o) {
                        var oJanS = o.duracao_janela_s != null ? Number(o.duracao_janela_s || 0) : Number(o.tempo_s || 0);
                        var oSt = classificarJornada(oJanS);
                        var pillCls = oSt === 'urgencia' ? ' is-low' : (oSt === 'hora_extra' ? ' is-warn' : '');
                        var hEnt = o.hora_inicio_hhmm || '--:--';
                        var hSai = o.hora_fim_hhmm || '--:--';
                        return '<button type="button" class="pt-wk-day-pill' + pillCls + '" data-drill-data="' + esc(o.data_iso) + '" title="Clique para abrir o dia ' + esc(o.data_fmt) + ' · Entrada ' + esc(hEnt) + ' → Saída ' + esc(hSai) + ' (' + esc(o.placa || 'sem placa') + ')">' +
                            '<span>' + esc(o.data_fmt) + ' <small style="opacity:.78;">' + esc(hEnt) + '→' + esc(hSai) + '</small></span><strong>' + fmtDur(oJanS) + '</strong>' +
                            '</button>';
                    }).join('');
                    return '<div class="pt-wk-det-col">' +
                        '<div class="pt-wk-det-head">' + nomesDias[wi] + ' <span>(' + fmtDur(janMedW) + ')</span></div>' +
                        '<div class="pt-wk-det-list">' + items + '</div>' +
                        '</div>';
                }).join('');

                rowHtml += '<tr class="pt-expand-row"><td colspan="' + (diasCols.length + 2) + '">' +
                    '<div style="font-size:0.73rem;font-weight:800;color:#0F766E;margin-bottom:8px;">⏱️ Jornadas individuais de ' + esc(s.codigo) + ' no mês — Entrada → Saída (clique em uma data para abrir o dia completo):</div>' +
                    '<div class="pt-wk-det-grid">' + detCols + '</div>' +
                    '</td></tr>';
            }
            return rowHtml;
        }).join('');

        var mediaGeralJornada = setoresBase.length
            ? setoresBase.reduce(function (acc, s) { return acc + Number(s.duracao_janela_s || 0); }, 0) / setoresBase.length
            : 0;
        var tfootDias = diasCols.map(function (wi) {
            if (!cntPorDia[wi]) return '<td style="text-align:center;color:#94A3B8;">—</td>';
            var med = somaPorDia[wi] / cntPorDia[wi];
            var stF = classificarJornada(med);
            var corF = stF === 'urgencia' ? '#B91C1C' : (stF === 'hora_extra' ? '#B45309' : '#0F172A');
            return '<td style="text-align:center;"><strong style="color:' + corF + ';">' + fmtDur(med) + '</strong><div style="font-size:0.64rem;color:#64748B;">' + cntPorDia[wi] + ' set.</div></td>';
        }).join('');

        var turnoBtnsHtml = [
            '<button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'all' ? 'active' : '') + '" data-jor-turno="all">Todos</button>',
            '<button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'DIURNO' ? 'active' : '') + '" data-jor-turno="DIURNO">☀️ Diurno</button>',
            '<button type="button" class="pt-btn-sm ' + (state.turnoFiltro === 'NOTURNO' ? 'active' : '') + '" data-jor-turno="NOTURNO">🌙 Noturno</button>'
        ].join('');

        box.innerHTML = [
            summaryHtml,
            alertasBannerHtml,
            '<div class="pt-panel">',
            '  <div class="pt-panel-head">',
            '    <div>',
            '      <h3>Tempo de Jornada (Entrada → Saída) × Dia da Semana (' + setoresExibidos.length + ' setor(es))</h3>',
            '      <div class="pt-wk-legend">',
            '        <span><i class="pt-wk-sw pt-wk-normal"></i> Padrão (&lt; 08h20)</span>',
            '        <span><i class="pt-wk-sw pt-wk-low"></i> Hora Extra (08h20 a 10h20)</span>',
            '        <span><i class="pt-wk-sw pt-wk-very-low"></i> Urgência (&gt; 10h20)</span>',
            '      </div>',
            '    </div>',
            '    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">',
            '      ' + turnoBtnsHtml,
            '      <button type="button" class="pt-btn-sm ' + (state.somenteAlertasJornada ? 'pt-btn-alert-on' : '') + '" id="ptBtnFiltroAlertasJornada">' + (state.somenteAlertasJornada ? '✓ Mostrando só ≥ 08h20' : '⚠️ Filtrar só Hora Extra / Urgência') + '</button>',
            '    </div>',
            '  </div>',
            '  <div class="pt-table-wrap"><table class="pt-table pt-wk-table">',
            '    <thead><tr><th>Setor</th><th style="text-align:center;">Média Mês</th>' + thDias + '</tr></thead>',
            '    <tbody>' + (rowsHtml || '<tr><td colspan="' + (diasCols.length + 2) + '" style="text-align:center;color:#64748B;padding:24px;">Nenhum setor encontrado com os filtros atuais.</td></tr>') + '</tbody>',
            (setoresBase.length ? '    <tfoot><tr class="pt-wk-foot"><td><strong>MÉDIA GERAL DE JORNADA</strong></td><td style="text-align:center;"><strong>' + fmtDur(mediaGeralJornada) + '</strong></td>' + tfootDias + '</tr></tfoot>' : ''),
            '  </table></div>',
            '</div>'
        ].join('');

        box.querySelectorAll('button[data-jor-turno]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var val = btn.getAttribute('data-jor-turno') || 'all';
                state.turnoFiltro = val;
                if ($('ptFilterTurno')) $('ptFilterTurno').value = val;
                renderizarConteudoAba();
            });
        });

        var btnAlertaJ = $('ptBtnFiltroAlertasJornada');
        if (btnAlertaJ) {
            btnAlertaJ.addEventListener('click', function () {
                state.somenteAlertasJornada = !state.somenteAlertasJornada;
                renderAbaJornada(box);
            });
        }

        box.querySelectorAll('tr[data-jor-setor]').forEach(function (tr) {
            tr.addEventListener('click', function () {
                var cod = tr.getAttribute('data-jor-setor');
                state.expandJornada[cod] = !state.expandJornada[cod];
                renderAbaJornada(box);
            });
        });

        box.querySelectorAll('.pt-wk-day-pill[data-drill-data]').forEach(function (btn) {
            btn.addEventListener('click', function (ev) {
                ev.stopPropagation();
                var d = btn.getAttribute('data-drill-data');
                if (!d) return;
                state.mesBackup = { mes: state.mes, dados: state.dados, jobId: state.jobId };
                state.modo = 'dia';
                state.data = d;
                state.abaAtiva = 'timeline';
                if ($('ptBtnVoltarMes')) $('ptBtnVoltarMes').style.display = 'inline-flex';
                sincronizarControlesTopo();
                carregarDados(false);
            });
        });
        injetarBotaoPdfAba(box);
    }

    function renderAbaSetores(box) {
        var isMes = state.dados.resumo && state.dados.resumo.modo === 'mes';
        var setores = ordenarLista(filtrarSetores(), state.sortSetor.col, state.sortSetor.dir);

        var rowsHtml = setores.map(function (s) {
            var exp = Boolean(state.expandSetor[s.codigo]);
            var badgeSt = s.status_execucao === 'CONCLUIDO'
                ? '<span class="pt-badge pt-badge-ok">Concluído</span>'
                : (s.status_execucao === 'PARCIAL' ? '<span class="pt-badge pt-badge-warn">Parcial</span>' : '<span class="pt-badge pt-badge-err">Não Iniciado</span>');
            var badgeTur = s.turno === 'NOTURNO' ? '<span class="pt-badge pt-badge-noturno">Noturno</span>' : '<span class="pt-badge pt-badge-diurno">Diurno</span>';
            var camResumo = (s.caminhoes && s.caminhoes.length > 0)
                ? ('<b>' + esc(s.placa_principal) + '</b>' + (s.qtd_caminhoes > 1 ? ' <span class="pt-badge pt-badge-apoio">+' + (s.qtd_caminhoes - 1) + ' apoio</span>' : ''))
                : '<span style="color:#94A3B8;">Sem registro</span>';

            var html = '<tr class="pt-row-main ' + (exp ? 'pt-row-expanded' : '') + '" data-setor="' + esc(s.codigo) + '">' +
                '<td><b>' + (exp ? '▾ ' : '▸ ') + esc(s.codigo) + '</b>' + (isMes ? '<div style="font-size:0.67rem;color:#64748B;">' + s.dias_executados + '/' + s.dias_previstos + ' dias</div>' : '') + '</td>' +
                '<td>' + badgeTur + '</td>' +
                '<td>' + badgeSt + '</td>' +
                '<td>' + esc(s.hora_inicio_hhmm || '--:--') + ' → ' + esc(s.hora_fim_hhmm || '--:--') + '</td>' +
                '<td><b>' + fmtDur(s.duracao_janela_s) + '</b></td>' +
                '<td style="color:#059669;"><b>' + fmtDur(isMes ? s.tempo_efetivo_medio_s : s.tempo_efetivo_s) + '</b>' + (isMes ? '<div style="font-size:0.67rem;color:#64748B;">Total: ' + fmtDur(s.tempo_efetivo_s) + '</div>' : '') + '</td>' +
                '<td>' + fmtDurMin(s.tempo_intervalo_externo_s) + '</td>' +
                '<td>' + fmtDur(s.tempo_movimento_s) + ' / ' + fmtDur(s.tempo_parado_s) + '</td>' +
                '<td><div class="pt-mini-bar-bg"><div class="pt-mini-bar-fill" style="width:' + Math.min(100, s.pct_cobertura) + '%;"></div></div><b>' + s.pct_cobertura + '%</b><div style="font-size:0.67rem;color:#64748B;">' + s.km_coletado + '/' + s.km_previsto + ' km</div></td>' +
                '<td>' + s.ritmo_min_por_km + ' min/km<div style="font-size:0.67rem;color:#64748B;">' + s.produtividade_km_h + ' km/h</div></td>' +
                '<td>' + camResumo + '</td>' +
                '</tr>';

            if (exp) {
                var ehRascol = (state.cidade === 'jaboatao') || (state.dados && state.dados.resumo && state.dados.resumo.contrato_id === 'jaboatao');
                var platNome = ehRascol ? 'Rascol' : 'Inlog';
                var subRows = (s.caminhoes || []).map(function (c) {
                    var inlogTag = c.confirmado_inlog
                        ? ' <span class="pt-badge pt-badge-ok" title="Vínculo oficial registrado no Relatório Diário / Tempo Real ' + platNome + '">✓ RD ' + platNome + '</span>'
                        : ' <span class="pt-badge" style="background:#EFF6FF;color:#1D4ED8;border:1px solid #BFDBFE;" title="Coleta comprovada por GPS na rota oficial (sem abertura de controle eletrônico deste setor na ' + platNome + ')">GPS Rota</span>';
                    return '<tr>' +
                        '<td><b>' + esc(c.placa) + '</b>' + inlogTag + '</td>' +
                        '<td><span class="pt-badge ' + (c.eh_principal ? 'pt-badge-pri' : 'pt-badge-apoio') + '">' + esc(c.papel) + '</span></td>' +
                        '<td>' + esc(c.motorista || '-') + '</td>' +
                        '<td>' + (isMes ? (c.dias_no_setor + ' dias') : (esc(c.entrada_hhmm) + ' → ' + esc(c.saida_hhmm))) + '</td>' +
                        '<td style="color:#059669;"><b>' + fmtDur(c.tempo_s) + '</b>' + (isMes ? (' (' + fmtDur(c.tempo_medio_dia_s) + '/dia)') : '') + '</td>' +
                        '<td><div class="pt-mini-bar-bg"><div class="pt-mini-bar-fill" style="width:' + Math.min(100, c.pct_tempo_setor) + '%;"></div></div><b>' + c.pct_tempo_setor + '%</b></td>' +
                        '<td>' + fmtDur(c.mov_s) + ' / ' + fmtDur(c.parado_s) + '</td>' +
                        '<td>' + c.passagens + '</td>' +
                        '<td><b>' + c.km_coletado + ' km</b> (' + c.pct_cobertura_setor + '%)</td>' +
                        '</tr>';
                }).join('');

                html += '<tr class="pt-expand-row"><td colspan="11">' +
                    '<div style="font-size:0.74rem;font-weight:800;color:#0F766E;margin-bottom:6px;">🚛 Caminhões que executaram o setor ' + esc(s.codigo) + ' (quanto tempo cada caminhão ficou no setor):</div>' +
                    (subRows ? ('<div class="pt-table-wrap"><table class="pt-table" style="min-width:650px;"><thead><tr><th>Placa</th><th>Papel</th><th>Motorista</th><th>' + (isMes ? 'Dias' : 'Entrada → Saída') + '</th><th>Tempo no Setor</th><th>% Tempo Setor</th><th>Mov. / Parado</th><th>Passagens</th><th>Km Coletado</th></tr></thead><tbody>' + subRows + '</tbody></table></div>') : '<div style="color:#64748B;font-size:0.74rem;">Nenhum caminhão registrou passagem neste setor no período selecionado.</div>') +
                    '</td></tr>';
            }
            return html;
        }).join('');

        box.innerHTML = [
            '<div class="pt-panel">',
            '  <div class="pt-panel-head">',
            '    <h3>Relação Completa de Setores (' + setores.length + ') — Clique em um setor para ver o tempo de cada caminhão</h3>',
            '    <span style="font-size:0.72rem;color:#64748B;">Duração Janela = Início → Fim | Intervalo Externo = Saídas intermediárias (ex.: Aterro)</span>',
            '  </div>',
            '  <div class="pt-table-wrap"><table class="pt-table" id="ptTblSetores">',
            '    <thead><tr>',
            '      <th data-col="codigo">Setor</th>',
            '      <th data-col="turno">Turno</th>',
            '      <th data-col="status_execucao">Status</th>',
            '      <th data-col="hora_inicio_hhmm">Início → Fim</th>',
            '      <th data-col="duracao_janela_s">Duração Janela</th>',
            '      <th data-col="' + (isMes ? 'tempo_efetivo_medio_s' : 'tempo_efetivo_s') + '">' + (isMes ? 'Tempo Médio/Dia' : 'Tempo Efetivo') + '</th>',
            '      <th data-col="tempo_intervalo_externo_s">Interv. Externo</th>',
            '      <th data-col="tempo_movimento_s">Mov. / Parado</th>',
            '      <th data-col="pct_cobertura">Cobertura</th>',
            '      <th data-col="ritmo_min_por_km">Ritmo / Prod.</th>',
            '      <th data-col="qtd_caminhoes">Caminhões</th>',
            '    </tr></thead>',
            '    <tbody>' + (rowsHtml || '<tr><td colspan="11" style="text-align:center;color:#64748B;padding:24px;">Nenhum setor encontrado com os filtros atuais.</td></tr>') + '</tbody>',
            '  </table></div>',
            '</div>'
        ].join('');

        box.querySelectorAll('#ptTblSetores thead th').forEach(function (th) {
            th.addEventListener('click', function () {
                var col = th.getAttribute('data-col');
                if (state.sortSetor.col === col) state.sortSetor.dir *= -1;
                else { state.sortSetor.col = col; state.sortSetor.dir = 1; }
                renderAbaSetores(box);
            });
        });
        box.querySelectorAll('#ptTblSetores tbody tr.pt-row-main').forEach(function (tr) {
            tr.addEventListener('click', function () {
                var sc = tr.getAttribute('data-setor');
                state.expandSetor[sc] = !state.expandSetor[sc];
                renderAbaSetores(box);
            });
        });
        injetarBotaoPdfAba(box);
    }

    function renderAbaCaminhoes(box) {
        var isMes = state.dados.resumo && state.dados.resumo.modo === 'mes';
        var caminhoes = ordenarLista(filtrarCaminhoes(), state.sortCam.col, state.sortCam.dir);

        var rowsHtml = caminhoes.map(function (c) {
            var exp = Boolean(state.expandCam[c.placa]);
            var badgeTur = c.turno === 'AMBOS'
                ? '<span class="pt-badge pt-badge-diurno">Diurno</span> <span class="pt-badge pt-badge-noturno">Noturno</span>'
                : (c.turno === 'NOTURNO' ? '<span class="pt-badge pt-badge-noturno">Noturno</span>' : '<span class="pt-badge pt-badge-diurno">Diurno</span>');
            var opCentralCam = (c.tempo_operacional_central_s != null)
                ? c.tempo_operacional_central_s
                : (Number(c.tempo_setor_s || 0) + Number(c.tempo_trajeto_s || 0));
            var html = '<tr class="pt-row-main ' + (exp ? 'pt-row-expanded' : '') + '" data-placa="' + esc(c.placa) + '">' +
                '<td><b>' + (exp ? '▾ ' : '▸ ') + esc(c.placa) + '</b><div style="font-size:0.67rem;color:#64748B;">' + esc(c.tipo_veiculo || '') + (isMes ? (' · ' + c.dias_ativos + 'd') : '') + '</div></td>' +
                '<td>' + badgeTur + '</td>' +
                '<td>' + esc(c.motorista || '-') + '</td>' +
                '<td>' + esc(c.saida_garagem_hhmm || '--:--') + ' → ' + esc(c.chegada_garagem_hhmm || '--:--') + '</td>' +
                '<td><b>' + fmtDur(c.jornada_total_s) + '</b>' + (isMes ? ('<div style="font-size:0.67rem;color:#64748B;">' + fmtDur(c.jornada_media_dia_s) + '/dia</div>') : '') + '</td>' +
                '<td>' + fmtDur(c.tempo_garagem_s) + '</td>' +
                '<td style="color:#059669;"><b>' + fmtDur(c.tempo_setor_s) + '</b></td>' +
                '<td style="color:#2563EB;"><b>' + fmtDur(c.tempo_trajeto_s) + '</b><div style="font-size:0.67rem;color:#64748B;">D: ' + fmtDur(c.tempo_trajeto_diurno_s) + ' · N: ' + fmtDur(c.tempo_trajeto_noturno_s) + '</div></td>' +
                '<td style="color:#D97706;"><b>' + fmtDur(c.tempo_aterro_s) + '</b><div style="font-size:0.67rem;color:#64748B;">' + c.qtd_viagens_aterro + 'x · ' + fmtPeso(c.peso_total_kg) + '</div></td>' +
                '<td><b>' + fmtDur(opCentralCam) + '</b></td>' +
                '<td><b>' + c.pct_eficiencia_produtiva + '%</b></td>' +
                '<td>' + c.km_rodado_total + ' km<div style="font-size:0.67rem;color:#64748B;">Coleta: ' + c.km_coletado + ' km (' + c.vel_media_coleta_kmh + ' km/h)</div></td>' +
                '</tr>';

            if (exp) {
                var ehRascolC = (state.cidade === 'jaboatao') || (state.dados && state.dados.resumo && state.dados.resumo.contrato_id === 'jaboatao');
                var platNomeC = ehRascolC ? 'Rascol' : 'Inlog';
                var setCards = (c.setores_atendidos || []).map(function (sa) {
                    var inlogCamTag = sa.confirmado_inlog
                        ? ' <span class="pt-badge pt-badge-ok" title="Vínculo oficial registrado no Relatório Diário / Tempo Real ' + platNomeC + '">✓ RD ' + platNomeC + '</span>'
                        : ' <span class="pt-badge" style="background:#EFF6FF;color:#1D4ED8;border:1px solid #BFDBFE;" title="Coleta comprovada por GPS na rota oficial (sem abertura de controle eletrônico deste setor na ' + platNomeC + ')">GPS Rota</span>';
                    return '<tr>' +
                        '<td><b>' + esc(sa.setor) + '</b>' + inlogCamTag + '</td>' +
                        '<td>' + (isMes ? (sa.dias + ' dias') : (esc(sa.entrada_hhmm) + ' → ' + esc(sa.saida_hhmm))) + '</td>' +
                        '<td style="color:#059669;"><b>' + fmtDur(sa.tempo_s) + '</b></td>' +
                        '<td>' + fmtDur(sa.mov_s) + ' / ' + fmtDur(sa.parado_s) + '</td>' +
                        '<td>' + sa.passagens + '</td>' +
                        '<td>' + sa.km_coletado + ' km</td>' +
                        '</tr>';
                }).join('');

                html += '<tr class="pt-expand-row"><td colspan="12">' +
                    '<div class="pt-subgrid">' +
                    '  <div class="pt-subcard">' +
                    '    <div class="pt-subcard-title">🚚 Quebra Completa de Trajetos & Garagem</div>' +
                    '    <div class="pt-stat-list">' +
                    '      <div class="pt-stat-item"><span>Garagem (Pré / Interm. / Pós)</span><b>' + fmtDur(c.garagem_pre_saida_s) + ' / ' + fmtDur(c.garagem_intermediaria_s) + ' / ' + fmtDur(c.garagem_pos_retorno_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Trajeto Diurno / Noturno</span><b>' + fmtDur(c.tempo_trajeto_diurno_s) + ' / ' + fmtDur(c.tempo_trajeto_noturno_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Garagem → 1º Setor</span><b>' + fmtDur(c.trajeto_garagem_setor_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Setor → Aterro (Ida Carregado)</span><b>' + fmtDur(c.trajeto_setor_aterro_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Aterro → Setor (Retorno Vazio)</span><b>' + fmtDur(c.trajeto_aterro_setor_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Deslocamento Entre Setores</span><b>' + fmtDur(c.trajeto_entre_setores_s) + '</b></div>' +
                    '      <div class="pt-stat-item"><span>Retorno Final → Garagem</span><b>' + fmtDur(c.trajeto_retorno_garagem_s) + '</b></div>' +
                    '    </div>' +
                    '  </div>' +
                    '  <div class="pt-subcard" style="grid-column:span 2;">' +
                    '    <div class="pt-subcard-title">🗺️ Setores Executados por ' + esc(c.placa) + ' (Tempo exato em cada setor)</div>' +
                    (setCards ? ('<div class="pt-table-wrap"><table class="pt-table" style="min-width:520px;"><thead><tr><th>Setor</th><th>' + (isMes ? 'Dias' : 'Horário') + '</th><th>Tempo no Setor</th><th>Mov. / Parado</th><th>Passagens</th><th>Km Coletado</th></tr></thead><tbody>' + setCards + '</tbody></table></div>') : '<div style="color:#64748B;font-size:0.74rem;">Sem setores associados diretamente neste período.</div>') +
                    '  </div>' +
                    '</div>' +
                    '</td></tr>';
            }
            return html;
        }).join('');

        box.innerHTML = [
            '<div class="pt-panel">',
            '  <div class="pt-panel-head">',
            '    <h3>Frota & Decomposição Completa de Jornada (' + caminhoes.length + ' caminhões) — Clique para detalhar setores e trajetos</h3>',
            '    <span style="font-size:0.72rem;color:#64748B;">Eficiência Produtiva = Tempo em Setor ÷ Jornada Total</span>',
            '  </div>',
            '  <div class="pt-table-wrap"><table class="pt-table" id="ptTblCaminhoes">',
            '    <thead><tr>',
            '      <th data-col="placa">Caminhão</th>',
            '      <th data-col="turno">Turno</th>',
            '      <th data-col="motorista">Motorista</th>',
            '      <th data-col="saida_garagem_hhmm">Saída → Chegada</th>',
            '      <th data-col="jornada_total_s">Jornada</th>',
            '      <th data-col="tempo_garagem_s">Garagem</th>',
            '      <th data-col="tempo_setor_s">Em Setor</th>',
            '      <th data-col="tempo_trajeto_s">Trajeto (D/N)</th>',
            '      <th data-col="tempo_aterro_s">Aterro</th>',
            '      <th data-col="tempo_operacional_central_s">Efetivo + Trajeto</th>',
            '      <th data-col="pct_eficiencia_produtiva">% Eficiência</th>',
            '      <th data-col="km_rodado_total">Km / Veloc.</th>',
            '    </tr></thead>',
            '    <tbody>' + (rowsHtml || '<tr><td colspan="12" style="text-align:center;color:#64748B;padding:24px;">Nenhum caminhão encontrado.</td></tr>') + '</tbody>',
            '  </table></div>',
            '</div>'
        ].join('');

        box.querySelectorAll('#ptTblCaminhoes thead th').forEach(function (th) {
            th.addEventListener('click', function () {
                var col = th.getAttribute('data-col');
                if (state.sortCam.col === col) state.sortCam.dir *= -1;
                else { state.sortCam.col = col; state.sortCam.dir = -1; }
                renderAbaCaminhoes(box);
            });
        });
        box.querySelectorAll('#ptTblCaminhoes tbody tr.pt-row-main').forEach(function (tr) {
            tr.addEventListener('click', function () {
                var pl = tr.getAttribute('data-placa');
                state.expandCam[pl] = !state.expandCam[pl];
                renderAbaCaminhoes(box);
            });
        });
        injetarBotaoPdfAba(box);
    }

    function renderAbaTimeline(box) {
        var r = state.dados.resumo || {};
        if (r.modo === 'mes') {
            var evs = state.dados.evolucao_diaria || [];
            var maxH = Math.max(1, Math.max.apply(null, evs.map(function (e) {
                return (e.tempo_setor_s + e.tempo_trajeto_s + e.tempo_aterro_s + e.tempo_garagem_s) / 3600.0;
            })));
            var barsHtml = evs.map(function (ev) {
                var hSet = ev.tempo_setor_s / 3600.0;
                var hTraDiu = (ev.tempo_trajeto_diurno_s != null ? ev.tempo_trajeto_diurno_s : ev.tempo_trajeto_s) / 3600.0;
                var hTraNot = (ev.tempo_trajeto_noturno_s || 0) / 3600.0;
                var hAte = ev.tempo_aterro_s / 3600.0;
                var hGar = ev.tempo_garagem_s / 3600.0;
                var totH = hSet + hTraDiu + hTraNot + hAte + hGar;
                var pxTot = Math.max(4, Math.round((totH / maxH) * 115));
                function pxPart(v) { return totH > 0 ? Math.max(0, Math.round((v / totH) * pxTot)) : 0; }
                return '<div class="pt-bar-col" data-dia="' + esc(ev.data_iso) + '" title="' + esc(ev.data_fmt + ' (' + ev.dia_semana + '): ' + fmtDur(totH * 3600) + ' | Cobertura ' + ev.pct_cobertura + '% — Clique para abrir Gantt do dia') + '">' +
                    '  <div class="pt-bar-stack" style="height:' + pxTot + 'px;">' +
                    '    <div style="height:' + pxPart(hSet) + 'px;background:' + COR_ESTADO.SETOR + ';"></div>' +
                    '    <div style="height:' + pxPart(hTraDiu) + 'px;background:' + COR_ESTADO.TRAJETO_DIURNO + ';"></div>' +
                    '    <div style="height:' + pxPart(hTraNot) + 'px;background:' + COR_ESTADO.TRAJETO_NOTURNO + ';"></div>' +
                    '    <div style="height:' + pxPart(hAte) + 'px;background:' + COR_ESTADO.ATERRO + ';"></div>' +
                    '    <div style="height:' + pxPart(hGar) + 'px;background:' + COR_ESTADO.GARAGEM + ';"></div>' +
                    '  </div>' +
                    '  <span class="pt-bar-lbl">' + esc(ev.data_fmt.slice(0, 2)) + '</span>' +
                    '</div>';
            }).join('');

            var trsHtml = evs.map(function (ev) {
                var tdS = ev.tempo_trajeto_diurno_s != null ? ev.tempo_trajeto_diurno_s : ev.tempo_trajeto_s;
                var tnS = ev.tempo_trajeto_noturno_s || 0;
                return '<tr>' +
                    '<td><b>' + esc(ev.data_fmt) + '</b> <span style="color:#64748B;">(' + esc(ev.dia_semana) + ')</span></td>' +
                    '<td>' + ev.caminhoes_ativos + '</td>' +
                    '<td>' + ev.setores_executados + ' / ' + ev.setores_previstos + '</td>' +
                    '<td><b>' + ev.pct_cobertura + '%</b></td>' +
                    '<td style="color:#059669;"><b>' + fmtDur(ev.tempo_setor_s) + '</b></td>' +
                    '<td style="color:#2563EB;">' + fmtDur(tdS) + ' / <span style="color:#4F46E5;">' + fmtDur(tnS) + '</span></td>' +
                    '<td style="color:#D97706;">' + fmtDur(ev.tempo_aterro_s) + ' (' + ev.viagens_aterro + 'x)</td>' +
                    '<td>' + fmtDur(ev.tempo_garagem_s) + '</td>' +
                    '<td>' + fmtDur(ev.duracao_media_setor_s) + '</td>' +
                    '<td>' + fmtPeso(ev.peso_total_kg) + '</td>' +
                    '<td><button type="button" class="pt-quick-btn pt-btn-drill-dia" data-dia="' + esc(ev.data_iso) + '">🔍 Ver Gantt</button></td>' +
                    '</tr>';
            }).join('');

            box.innerHTML = [
                '<div class="pt-panel" style="margin-bottom:12px;">',
                '  <div class="pt-panel-head"><h3>Evolução Diária de Horas Operadas no Mês</h3><span style="font-size:0.72rem;color:#64748B;">Clique em qualquer barra ou botão para abrir o Gantt 24h do dia</span></div>',
                '  <div class="pt-bars-chart">' + barsHtml + '</div>',
                '</div>',
                '<div class="pt-panel">',
                '  <div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>Dia</th><th>Caminhões</th><th>Setores</th><th>% Cob.</th><th>Em Setor</th><th>Trajeto (D / N)</th><th>Aterro</th><th>Garagem</th><th>Média/Setor</th><th>Peso</th><th>Detalhe</th></tr></thead><tbody>' + trsHtml + '</tbody></table></div>',
                '</div>'
            ].join('');

            box.querySelectorAll('.pt-bar-col, .pt-btn-drill-dia').forEach(function (el) {
                el.addEventListener('click', function () {
                    var dia = el.getAttribute('data-dia');
                    if (!dia) return;
                    state.mesBackup = { mes: state.mes, dados: state.dados, jobId: state.jobId };
                    state.modo = 'dia';
                    state.data = dia;
                    state.abaAtiva = 'timeline';
                    $('ptBtnVoltarMes').style.display = 'inline-flex';
                    sincronizarControlesTopo();
                    carregarDados(false);
                });
            });
            return;
        }

        // Modo Dia: Gantt 24h
        var win = r.janela_operacional || {};
        var durWin = Math.max(3600, Number(win.duracao_s || 86400));
        var horaIni = parseInt(String(win.hora_inicial || '05:00').slice(0, 2), 10) || 5;
        var ticks = [];
        for (var t = 0; t <= 24; t += 3) {
            ticks.push(String((horaIni + t) % 24).padStart(2, '0') + ':00');
        }

        var rowsGantt = '';
        if (state.ganttModo === 'caminhao') {
            rowsGantt = filtrarCaminhoes().map(function (c) {
                var blks = (c.timeline || []).map(function (b) {
                    var left = Math.max(0, Math.min(100, (b.start_s / durWin) * 100));
                    var width = Math.max(0.4, Math.min(100 - left, (b.dur_s / durWin) * 100));
                    var cor = COR_ESTADO[b.kind] || '#94A3B8';
                    var lblEstado = NOME_ESTADO[b.kind] || b.kind;
                    if (b.kind === 'TRAJETO') {
                        if (b.turno_trajeto === 'NOTURNO') {
                            cor = COR_ESTADO.TRAJETO_NOTURNO;
                            lblEstado = NOME_ESTADO.TRAJETO_NOTURNO;
                        } else {
                            cor = COR_ESTADO.TRAJETO_DIURNO;
                            lblEstado = NOME_ESTADO.TRAJETO_DIURNO;
                        }
                    }
                    var tip = c.placa + ' · ' + (b.setor || lblEstado) + ' (' + b.start_hhmm + ' → ' + b.end_hhmm + ' · ' + fmtDur(b.dur_s) + ')';
                    return '<div class="pt-gantt-blk" style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%;background:' + cor + ';" title="' + esc(tip) + '"></div>';
                }).join('');
                return '<div class="pt-gantt-row"><div class="pt-gantt-label" title="' + esc(c.placa + ' - ' + c.motorista) + '">' + esc(c.placa) + '</div><div class="pt-gantt-track">' + blks + '</div><div class="pt-gantt-summary">' + fmtDur(c.tempo_setor_s) + ' / ' + fmtDur(c.jornada_total_s) + '</div></div>';
            }).join('');
        } else {
            rowsGantt = filtrarSetores().filter(function (s) { return s.timeline && s.timeline.length > 0; }).map(function (s) {
                var blks = (s.timeline || []).map(function (b) {
                    var left = Math.max(0, Math.min(100, (b.start_s / durWin) * 100));
                    var width = Math.max(0.4, Math.min(100 - left, (b.dur_s / durWin) * 100));
                    var tip = s.codigo + ' · Caminhão ' + b.placa + ' (' + b.start_hhmm + ' → ' + b.end_hhmm + ' · ' + fmtDur(b.dur_s) + ')';
                    return '<div class="pt-gantt-blk" style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%;background:' + COR_ESTADO.SETOR + ';" title="' + esc(tip) + '"></div>';
                }).join('');
                return '<div class="pt-gantt-row"><div class="pt-gantt-label" title="' + esc(s.codigo) + '">' + esc(s.codigo) + '</div><div class="pt-gantt-track">' + blks + '</div><div class="pt-gantt-summary">' + fmtDur(s.tempo_efetivo_s) + ' (' + s.qtd_caminhoes + 'x)</div></div>';
            }).join('');
        }

        box.innerHTML = [
            '<div class="pt-panel">',
            '  <div class="pt-panel-head">',
            '    <h3>Linha do Tempo Operacional 24h (' + esc(win.hora_inicial || '05:00') + ' → ' + esc(win.hora_final || '05:00') + ' +1d)</h3>',
            '    <div class="pt-segmented">',
            '      <button type="button" class="pt-seg-btn ' + (state.ganttModo === 'caminhao' ? 'active' : '') + '" id="ptGanttCamBtn">🚛 Por Caminhão</button>',
            '      <button type="button" class="pt-seg-btn ' + (state.ganttModo === 'setor' ? 'active' : '') + '" id="ptGanttSetBtn">🗺️ Por Setor</button>',
            '    </div>',
            '  </div>',
            '  <div class="pt-comp-legend" style="margin-top:0;margin-bottom:10px;">',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.SETOR + ';"></span>Em Setor</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.TRAJETO_DIURNO + ';"></span>Trajeto Diurno</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.TRAJETO_NOTURNO + ';"></span>Trajeto Noturno</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.ATERRO + ';"></span>Aterro</span>',
            '    <span><span class="pt-dot" style="background:' + COR_ESTADO.GARAGEM + ';"></span>Garagem</span>',
            '  </div>',
            '  <div class="pt-gantt-wrap">',
            '    <div class="pt-gantt-ruler"><div class="pt-gantt-ruler-ticks">' + ticks.map(function (tk) { return '<span>' + tk + '</span>'; }).join('') + '</div><div style="width:104px;"></div></div>',
            (rowsGantt || '<div style="padding:20px;text-align:center;color:#64748B;">Sem eventos na linha do tempo para os filtros aplicados.</div>'),
            '  </div>',
            '</div>'
        ].join('');

        $('ptGanttCamBtn').addEventListener('click', function () { state.ganttModo = 'caminhao'; renderAbaTimeline(box); });
        $('ptGanttSetBtn').addEventListener('click', function () { state.ganttModo = 'setor'; renderAbaTimeline(box); });
        injetarBotaoPdfAba(box);
    }

    function renderAbaCiclo(box) {
        var r = state.dados.resumo || {};
        var viagens = filtrarViagensAterro();
        var trsViagens = viagens.map(function (v) {
            return '<tr>' +
                '<td>' + esc(v.data_fmt || r.data_formatada || '') + '</td>' +
                '<td><b>' + esc(v.placa) + '</b></td>' +
                '<td>' + esc(v.motorista || '-') + '</td>' +
                '<td>' + esc(v.setor_origem || '-') + '</td>' +
                '<td style="color:#2563EB;">' + fmtDurMin(v.trajeto_ida_s) + '</td>' +
                '<td>' + esc(v.chegada_hhmm) + ' → ' + esc(v.saida_hhmm) + '</td>' +
                '<td style="color:#D97706;"><b>' + fmtDurMin(v.duracao_s) + '</b></td>' +
                '<td style="color:#2563EB;">' + fmtDurMin(v.trajeto_volta_s) + '</td>' +
                '<td>' + esc(v.destino_pos || '-') + '</td>' +
                '<td>' + esc(v.ticket || '-') + '</td>' +
                '<td><b>' + fmtPeso(v.peso_kg) + '</b></td>' +
                '</tr>';
        }).join('');

        box.innerHTML = [
            '<div class="pt-cycle-grid" style="margin-bottom:12px;">',
            '  <div class="pt-panel">',
            '    <div class="pt-panel-head"><h3>🏭 Operação na Garagem</h3></div>',
            '    <div class="pt-stat-list">',
            '      <div class="pt-stat-item"><span>Tempo Total na Garagem</span><b>' + fmtDur(r.tempo_garagem_total_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Média por Caminhão / Dia</span><b>' + fmtDur(r.tempo_garagem_medio_caminhao_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Pré-Saída (Preparação)</span><b>' + fmtDur(r.garagem_pre_saida_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Pós-Retorno (Encerramento)</span><b>' + fmtDur(r.garagem_pos_retorno_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Paradas Intermediárias</span><b>' + fmtDur(r.garagem_intermediaria_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Saída Média Diurno / Noturno</span><b>' + esc(r.hora_media_saida_diurno || '--:--') + ' / ' + esc(r.hora_media_saida_noturno || '--:--') + '</b></div>',
            '    </div>',
            '  </div>',
            '  <div class="pt-panel">',
            '    <div class="pt-panel-head"><h3>🛣️ Decomposição dos Trajetos</h3></div>',
            '    <div class="pt-stat-list">',
            '      <div class="pt-stat-item"><span>Total em Deslocamento</span><b style="color:#2563EB;">' + fmtDur(r.tempo_trajeto_total_s) + ' (' + r.pct_tempo_trajeto + '%)</b></div>',
            '      <div class="pt-stat-item"><span>☀️ Trajeto Diurno (05h→17h)</span><b style="color:#2563EB;">' + fmtDur(r.tempo_trajeto_diurno_s) + ' (' + (r.km_trajeto_diurno || 0) + ' km)</b></div>',
            '      <div class="pt-stat-item"><span>🌙 Trajeto Noturno (17h→05h)</span><b style="color:#4F46E5;">' + fmtDur(r.tempo_trajeto_noturno_s) + ' (' + (r.km_trajeto_noturno || 0) + ' km)</b></div>',
            '      <div class="pt-stat-item"><span>Garagem → 1º Setor</span><b>' + fmtDur(r.trajeto_garagem_setor_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Setor → Aterro (Ida Carregado)</span><b>' + fmtDur(r.trajeto_setor_aterro_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Aterro → Setor (Retorno Vazio)</span><b>' + fmtDur(r.trajeto_aterro_setor_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Transição Entre Setores</span><b>' + fmtDur(r.trajeto_entre_setores_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Retorno Final → Garagem</span><b>' + fmtDur(r.trajeto_retorno_garagem_s) + '</b></div>',
            '    </div>',
            '  </div>',
            '  <div class="pt-panel">',
            '    <div class="pt-panel-head"><h3>⚖️ Aterro & Balança</h3></div>',
            '    <div class="pt-stat-list">',
            '      <div class="pt-stat-item"><span>Tempo Total no Aterro</span><b style="color:#D97706;">' + fmtDur(r.tempo_aterro_total_s) + ' (' + r.pct_tempo_aterro + '%)</b></div>',
            '      <div class="pt-stat-item"><span>Viagens / Descargas Registradas</span><b>' + r.qtd_viagens_aterro + ' viagens</b></div>',
            '      <div class="pt-stat-item"><span>Tempo Médio por Descarga</span><b>' + fmtDurMin(r.tempo_medio_por_descarga_s) + '</b></div>',
            '      <div class="pt-stat-item"><span>Peso Total Descarregado</span><b>' + fmtPeso(r.peso_total_kg) + '</b></div>',
            '    </div>',
            '  </div>',
            '</div>',
            '<div class="pt-panel">',
            '  <div class="pt-panel-head"><h3>Registro Detalhado de Viagens ao Aterro (' + viagens.length + ')</h3><span style="font-size:0.72rem;color:#64748B;">Ida ao aterro, permanência em descarga/fila e retorno</span></div>',
            '  <div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>Data</th><th>Placa</th><th>Motorista</th><th>Origem</th><th>Trajeto Ida</th><th>Chegada → Saída</th><th>Tempo Aterro</th><th>Trajeto Volta</th><th>Destino Pós</th><th>Ticket</th><th>Peso</th></tr></thead><tbody>' + (trsViagens || '<tr><td colspan="11" style="text-align:center;color:#64748B;padding:20px;">Nenhuma descarga no aterro registrada para os filtros selecionados.</td></tr>') + '</tbody></table></div>',
            '</div>'
        ].join('');
    }

    function renderAbaInsights(box) {
        var ah = state.dados.atividade_horaria || [];
        var destaques = state.dados.destaques || [];
        var maxMin = Math.max(1, Math.max.apply(null, ah.map(function (x) {
            return x.em_setor_min + x.em_trajeto_min + x.em_aterro_min + x.em_garagem_min;
        })));

        var hourlyBars = ah.slice(0, 24).map(function (h) {
            var trajDiu = (h.em_trajeto_diurno_min != null) ? h.em_trajeto_diurno_min : h.em_trajeto_min;
            var trajNot = Number(h.em_trajeto_noturno_min || 0);
            var tot = h.em_setor_min + trajDiu + trajNot + h.em_aterro_min + h.em_garagem_min;
            var pxTot = Math.max(3, Math.round((tot / maxMin) * 115));
            function pxP(v) { return tot > 0 ? Math.max(0, Math.round((v / tot) * pxTot)) : 0; }
            return '<div class="pt-bar-col" title="' + esc(h.hora_rotulo + ': Setor ' + Math.round(h.em_setor_min) + 'm | Trajeto D ' + Math.round(trajDiu) + 'm · N ' + Math.round(trajNot) + 'm | Aterro ' + Math.round(h.em_aterro_min) + 'm | Garagem ' + Math.round(h.em_garagem_min) + 'm') + '">' +
                '  <div class="pt-bar-stack" style="height:' + pxTot + 'px;">' +
                '    <div style="height:' + pxP(h.em_setor_min) + 'px;background:' + COR_ESTADO.SETOR + ';"></div>' +
                '    <div style="height:' + pxP(trajDiu) + 'px;background:' + COR_ESTADO.TRAJETO_DIURNO + ';"></div>' +
                '    <div style="height:' + pxP(trajNot) + 'px;background:' + COR_ESTADO.TRAJETO_NOTURNO + ';"></div>' +
                '    <div style="height:' + pxP(h.em_aterro_min) + 'px;background:' + COR_ESTADO.ATERRO + ';"></div>' +
                '    <div style="height:' + pxP(h.em_garagem_min) + 'px;background:' + COR_ESTADO.GARAGEM + ';"></div>' +
                '  </div>' +
                '  <span class="pt-bar-lbl">' + esc(h.hora_rotulo.slice(0, 2)) + 'h</span>' +
                '</div>';
        }).join('');

        var insHtml = destaques.map(function (ins) {
            return '<div class="pt-insight-card"><h4>' + esc(ins.titulo) + '</h4><p>' + esc(ins.texto) + '</p></div>';
        }).join('');

        box.innerHTML = [
            '<div class="pt-panel" style="margin-bottom:12px;">',
            '  <div class="pt-panel-head"><h3>Curva de Ocupação Horária da Frota (Minutos acumulados por hora da janela operacional)</h3></div>',
            '  <div class="pt-bars-chart">' + hourlyBars + '</div>',
            '</div>',
            '<div class="pt-panel">',
            '  <div class="pt-panel-head"><h3>Diagnóstico Operacional Automático & Destaques</h3></div>',
            '  <div class="pt-insights-grid">' + (insHtml || '<div style="color:#64748B;font-size:0.76rem;">Sem destaques suficientes no período selecionado.</div>') + '</div>',
            '</div>'
        ].join('');
    }

    function init() {
        var btn = $('btnAbrirPainelTempos');
        if (btn) {
            btn.addEventListener('click', abrirPainel);
        }
        window.painelTemposLC = {
            abrir: abrirPainel,
            fechar: fecharPainel
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
