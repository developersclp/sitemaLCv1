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
        } else {
            lockPill.style.display = 'none';
            wrapCid.style.display = 'flex';
            $('ptBtnAtualizar').style.display = 'inline-flex';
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
