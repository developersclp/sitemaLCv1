/* ==========================================================================
   PAINEL COMPLETO DE VISTORIAS & AUDITORIA DE FROTA (painel_vistorias.js)
   Exclusivo para perfis administrativos autenticados (Admin).
   - Cidades 100% unificadas (sem duplicidade filial x contrato)
   - Cruzamento Frota Completa (Compactadores, Caçambas, Poliguindastes, Apoio)
   - 6 KPIs diretos + 5 Abas enxutas sem redundância
   ========================================================================== */
(function () {
    'use strict';

    var state = {
        aberto: false,
        inicializado: false,
        catalogo: null,
        escopo: 'all',
        modo: 'dia',           // 'dia' | 'semana' | 'periodo'
        dataRef: '',
        dataIni: '',
        dataFim: '',
        turno: 'all',
        toleranciaMin: 10,
        aba: 'saidas',         // 'saidas' | 'problemas' | 'resumo' | 'base' | 'lotes'
        filtroSaida: 'ALL',    // 'ALL' | 'SEM_VISTORIA' | 'VISTORIA_APOS_SAIDA' | 'SAIU_SEM_AUDITORIA' | 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO' | 'CONFORME' | 'RETIDOS'
        filtroProb: 'ALL',     // 'ALL' | 'SEM_ATENDIMENTO' | 'CRITICA' | 'REINCIDENTE' | 'ATENDIDO_PROTHEUS'
        busca: '',
        jobId: null,
        pollTimer: null,
        reqSeq: 0,
        dados: null
    };

    var selectedCsvFiles = [];
    var activeImportTab = 'csv';
    var tratRecnoAtual = null;

    function $(id) { return document.getElementById(id); }
    function esc(s) {
        var d = document.createElement('div');
        d.textContent = s == null ? '' : String(s);
        return d.innerHTML;
    }
    function hojeISO() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    function ontemISO() {
        var d = new Date(Date.now() - 86400000);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    function toast(msg) {
        if (typeof window.mostrarToast === 'function') {
            window.mostrarToast(msg);
        }
    }

    function garantirDom() {
        if ($('pvOverlay')) return;
        var div = document.createElement('div');
        div.id = 'pvOverlay';
        div.className = 'pv-overlay';
        div.innerHTML = [
            '<div class="pv-topbar">',
            '  <div class="pv-brand">',
            '    <div class="pv-brand-icon">🛡️</div>',
            '    <div class="pv-brand-text">',
            '      <h2>Painel de Vistorias &amp; Conferência de Saída</h2>',
            '      <p id="pvSubtitulo">GirosPlus × Saídas Reais de Frota (Inlog / Rascol / Portaria)</p>',
            '    </div>',
            '    <span class="pv-admin-pill">🔐 Perfil Logado</span>',
            '  </div>',
            '  <div class="pv-topbar-actions">',
            '    <button type="button" class="pv-btn pv-btn-primary" id="pvBtnImportarCsv">📥 Importar CSV(s)</button>',
            '    <button type="button" class="pv-btn pv-btn-indigo" id="pvBtnSyncGiros" title="Busca automática 1 dia por vez no GirosPlus em modo somente leitura">🔄 Buscar do GirosPlus</button>',
            '    <button type="button" class="pv-btn pv-btn-excel" id="pvBtnExpExcel" disabled>📊 Excel (.xlsx)</button>',
            '    <button type="button" class="pv-btn pv-btn-pdf" id="pvBtnExpPdf" disabled>📄 PDF</button>',
            '    <button type="button" class="pv-btn" id="pvBtnExpCsv" disabled>⬇ CSV Tratado</button>',
            '    <button type="button" class="pv-btn" id="pvBtnFechar">✕ Fechar</button>',
            '  </div>',
            '</div>',
            '<div class="pv-filterbar">',
            '  <div class="pv-fgroup">',
            '    <label for="pvSelectEscopo">Cidade / Unidade</label>',
            '    <select id="pvSelectEscopo" style="min-width:270px;"></select>',
            '  </div>',
            '  <div class="pv-fgroup">',
            '    <label>Período</label>',
            '    <div class="pv-mode-pills">',
            '      <button type="button" class="pv-mode-pill active" data-modo="dia">Dia</button>',
            '      <button type="button" class="pv-mode-pill" data-modo="semana">Semana (7d)</button>',
            '      <button type="button" class="pv-mode-pill" data-modo="periodo">Intervalo</button>',
            '    </div>',
            '  </div>',
            '  <div class="pv-fgroup" id="pvGrpDataRef">',
            '    <label for="pvDataRef" id="pvLblDataRef">Data</label>',
            '    <div style="display:flex; gap:4px; align-items:center;">',
            '      <input type="date" id="pvDataRef" />',
            '      <button type="button" class="pv-btn" id="pvBtnHoje" style="height:32px; padding:0 8px;">Hoje</button>',
            '      <button type="button" class="pv-btn" id="pvBtnOntem" style="height:32px; padding:0 8px;">Ontem</button>',
            '    </div>',
            '  </div>',
            '  <div class="pv-fgroup" id="pvGrpDataIni" style="display:none;">',
            '    <label for="pvDataIni">De</label>',
            '    <input type="date" id="pvDataIni" />',
            '  </div>',
            '  <div class="pv-fgroup" id="pvGrpDataFim" style="display:none;">',
            '    <label for="pvDataFim">Até</label>',
            '    <input type="date" id="pvDataFim" />',
            '  </div>',
            '  <div class="pv-fgroup">',
            '    <label for="pvSelectTurno">Turno</label>',
            '    <select id="pvSelectTurno">',
            '      <option value="all">Todos</option>',
            '      <option value="DIURNO">☀️ Diurno</option>',
            '      <option value="NOTURNO">🌙 Noturno</option>',
            '    </select>',
            '  </div>',
            '  <div class="pv-fgroup">',
            '    <label for="pvSelectTol" title="Margem máxima após o horário de saída para considerar vistoria/conferência feita antes de sair">Tolerância</label>',
            '    <select id="pvSelectTol">',
            '      <option value="0">0 min (Estrito)</option>',
            '      <option value="10" selected>10 min (Padrão)</option>',
            '      <option value="15">15 min</option>',
            '      <option value="30">30 min</option>',
            '    </select>',
            '  </div>',
            '  <button type="button" class="pv-btn pv-btn-primary" id="pvBtnAnalisar" style="height:32px;" title="Atualizar cruzamento com telemetria ao vivo">⚡ Atualizar</button>',
            '  <div class="pv-db-badge" id="pvDbResumo">Carregando...</div>',
            '</div>',
            '<div class="pv-progress-wrap" id="pvProgressWrap">',
            '  <div class="pv-progress-txt" id="pvProgressTxt">Processando...</div>',
            '  <div class="pv-progress-bar-bg"><div class="pv-progress-bar-fill" id="pvProgressFill"></div></div>',
            '</div>',
            '<div class="pv-body" id="pvBody">',
            '  <div class="pv-empty">Carregando painel de vistorias...</div>',
            '</div>',
            // MODAL IMPORTAR
            '<div class="pv-modal-bg" id="pvModalImport">',
            '  <div class="pv-modal-card">',
            '    <div class="pv-modal-hdr">',
            '      <h3>📥 Importar Dados para Análise</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseImport">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body">',
            '      <div class="pv-filter-pills" style="margin-bottom:12px;" id="pvImportTipoPills">',
            '        <button type="button" class="pv-pill-filter active" data-imp="csv">1. CSV(s) Vistorias GirosPlus</button>',
            '        <button type="button" class="pv-pill-filter" data-imp="portaria">2. Saídas Manuais (Portaria)</button>',
            '        <button type="button" class="pv-pill-filter" data-imp="agend">3. Agendamentos GirosPlus</button>',
            '      </div>',
            '      <div id="pvImpTabCsv">',
            '        <p style="margin:0 0 10px; color:#475569;">Envie <b>1 ou vários arquivos CSV</b> exportados de <code>vistorias-list</code> (em blocos curtos de 1–2 dias). O sistema corrige zeros à esquerda da filial, deduplica pelo ID único e consolida toda a semana/cidade automaticamente.</p>',
            '        <div class="pv-dropzone" id="pvDropzone">',
            '          <div style="font-size:1.5rem; margin-bottom:4px;">📄</div>',
            '          <div style="font-weight:800; color:#065F46;">Clique ou arraste os arquivos .CSV aqui</div>',
            '          <div style="font-size:0.72rem; color:#475569; margin-top:4px;" id="pvDropFilesLbl">Nenhum arquivo selecionado</div>',
            '          <input type="file" id="pvInputCsvFiles" accept=".csv,.txt" multiple style="display:none;" />',
            '        </div>',
            '        <div id="pvImportCsvStatus" style="margin-top:10px;"></div>',
            '      </div>',
            '      <div id="pvImpTabPortaria" style="display:none;">',
            '        <p style="margin:0 0 8px; color:#475569;">Opcional para unidades corporativas sem GPS de coleta (ex.: São Paulo, Duque de Caxias, DTM, Máquinas Pesadas): cole CSV com <code>Data;Filial;Placa;Turno;Hora_Saida;Motorista</code>.</p>',
            '        <div style="display:flex; gap:8px; margin-bottom:8px;">',
            '          <select id="pvPortFilialDef" style="flex:1; height:32px;"></select>',
            '          <input type="date" id="pvPortDataDef" style="height:32px;" />',
            '        </div>',
            '        <textarea id="pvPortTexto" rows="7" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:7px; font-family:monospace; font-size:0.74rem;" placeholder="Data;Filial;Placa;Turno;Hora_Saida;Motorista&#10;10/12/2026;0103000001;ABC-1D23;DIURNO;05:45;JOAO SILVA"></textarea>',
            '      </div>',
            '      <div id="pvImpTabAgend" style="display:none;">',
            '        <p style="margin:0 0 8px; color:#475569;">Cole linhas copiadas da tela <code>vistorias-agendamentos-list</code> (<code>Placa | Agenda | Etapa | Filial | Ordem | Data</code>).</p>',
            '        <textarea id="pvAgendTexto" rows="7" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:7px; font-family:monospace; font-size:0.74rem;" placeholder="TTO-7H61&#9;16/07/2026&#9;000163 - VERIFICAR RETROVISORES&#9;0104000006&#9;004185&#9;15/07/2026"></textarea>',
            '      </div>',
            '    </div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvBtnCancelarImport">Fechar</button>',
            '      <button type="button" class="pv-btn pv-btn-primary" id="pvBtnConfirmarImport">⬆ Processar &amp; Salvar</button>',
            '    </div>',
            '  </div>',
            '</div>',
            // MODAL SYNC GIROSPLUS
            '<div class="pv-modal-bg" id="pvModalSync">',
            '  <div class="pv-modal-card">',
            '    <div class="pv-modal-hdr">',
            '      <h3>🔄 Busca Automática no GirosPlus (Somente Leitura)</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseSync">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body">',
            '      <div style="background:#EFF6FF; border:1px solid #BFDBFE; border-radius:8px; padding:9px 11px; margin-bottom:12px; font-size:0.75rem; color:#1E3A8A;">',
            '        <b>Leitura Fatiada Anti-Travamento:</b> Consulta automaticamente <b>1 filial e 1 dia por vez</b> (em cidades com 2 códigos como Caruaru e Olinda, busca ambos automaticamente), sem criar nem editar nada no GirosPlus.',
            '      </div>',
            '      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">',
            '        <div class="pv-fgroup"><label>De</label><input type="date" id="pvSyncIni" /></div>',
            '        <div class="pv-fgroup"><label>Até</label><input type="date" id="pvSyncFim" /></div>',
            '      </div>',
            '      <div class="pv-fgroup" style="margin-bottom:10px;">',
            '        <label>Cidade / Unidade para Buscar</label>',
            '        <select id="pvSyncEscopo"></select>',
            '      </div>',
            '      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">',
            '        <div class="pv-fgroup"><label>Login GirosPlus</label><input type="text" id="pvSyncUser" placeholder="Opcional se configurado no servidor" /></div>',
            '        <div class="pv-fgroup"><label>Senha GirosPlus</label><input type="password" id="pvSyncPass" placeholder="Opcional se configurado no servidor" /></div>',
            '      </div>',
            '      <label style="display:flex; align-items:center; gap:6px; font-size:0.76rem; font-weight:600; cursor:pointer;">',
            '        <input type="checkbox" id="pvSyncAgend" checked /> Buscar também Agendamentos de Serviços da cidade',
            '      </label>',
            '      <div id="pvSyncMsg" style="margin-top:10px; font-size:0.76rem;"></div>',
            '    </div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvBtnCancelSync">Cancelar</button>',
            '      <button type="button" class="pv-btn pv-btn-indigo" id="pvBtnRunSync">▶ Iniciar Busca</button>',
            '    </div>',
            '  </div>',
            '</div>',
            // MODAL TRATATIVA
            '<div class="pv-modal-bg" id="pvModalTratativa">',
            '  <div class="pv-modal-card" style="max-width:540px;">',
            '    <div class="pv-modal-hdr">',
            '      <h3 id="pvTratTitle">📝 Tratativa Interna</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseTrat">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body" id="pvTratBody"></div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvCancelTrat">Fechar</button>',
            '      <button type="button" class="pv-btn pv-btn-primary" id="pvSaveTrat">💾 Salvar no Sistema LC</button>',
            '    </div>',
            '  </div>',
            '</div>'
        ].join('');
        document.body.appendChild(div);
        vincularEventosDom();
    }

    function cancelarPollingAtivo() {
        if (state.pollTimer) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
        }
    }

    function vincularEventosDom() {
        $('pvBtnFechar').addEventListener('click', fechar);
        $('pvBtnAnalisar').addEventListener('click', function () { executarAnalise(true); });
        $('pvBtnHoje').addEventListener('click', function () {
            $('pvDataRef').value = hojeISO();
            state.dataRef = $('pvDataRef').value;
            executarAnalise(false);
        });
        $('pvBtnOntem').addEventListener('click', function () {
            $('pvDataRef').value = ontemISO();
            state.dataRef = $('pvDataRef').value;
            executarAnalise(false);
        });
        $('pvDataRef').addEventListener('change', function () {
            state.dataRef = this.value;
            executarAnalise(false);
        });

        document.querySelectorAll('.pv-mode-pill').forEach(function (btn) {
            btn.addEventListener('click', function () {
                document.querySelectorAll('.pv-mode-pill').forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                state.modo = btn.getAttribute('data-modo') || 'dia';
                atualizarVisibilidadeDatas();
                if (state.modo !== 'periodo') executarAnalise(false);
            });
        });

        $('pvSelectEscopo').addEventListener('change', function () {
            state.escopo = this.value;
            executarAnalise(false);
        });
        $('pvSelectTurno').addEventListener('change', function () {
            state.turno = this.value;
            executarAnalise(false);
        });
        $('pvSelectTol').addEventListener('change', function () {
            state.toleranciaMin = parseInt(this.value || '10', 10);
            executarAnalise(false);
        });

        $('pvBtnExpExcel').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-excel?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });
        $('pvBtnExpPdf').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-pdf?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });
        $('pvBtnExpCsv').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-csv?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });

        $('pvBtnImportarCsv').addEventListener('click', function () { $('pvModalImport').classList.add('open'); });
        $('pvCloseImport').addEventListener('click', function () { $('pvModalImport').classList.remove('open'); });
        $('pvBtnCancelarImport').addEventListener('click', function () { $('pvModalImport').classList.remove('open'); });

        document.querySelectorAll('#pvImportTipoPills .pv-pill-filter').forEach(function (btn) {
            btn.addEventListener('click', function () {
                document.querySelectorAll('#pvImportTipoPills .pv-pill-filter').forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                activeImportTab = btn.getAttribute('data-imp');
                $('pvImpTabCsv').style.display = activeImportTab === 'csv' ? 'block' : 'none';
                $('pvImpTabPortaria').style.display = activeImportTab === 'portaria' ? 'block' : 'none';
                $('pvImpTabAgend').style.display = activeImportTab === 'agend' ? 'block' : 'none';
            });
        });

        var dz = $('pvDropzone');
        var inpF = $('pvInputCsvFiles');
        dz.addEventListener('click', function () { inpF.click(); });
        dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('dragover'); });
        dz.addEventListener('dragleave', function () { dz.classList.remove('dragover'); });
        dz.addEventListener('drop', function (e) {
            e.preventDefault();
            dz.classList.remove('dragover');
            if (e.dataTransfer && e.dataTransfer.files) definirArquivosCsv(e.dataTransfer.files);
        });
        inpF.addEventListener('change', function () { if (this.files) definirArquivosCsv(this.files); });
        $('pvBtnConfirmarImport').addEventListener('click', confirmarImportacao);

        $('pvBtnSyncGiros').addEventListener('click', function () {
            $('pvSyncIni').value = state.modo === 'periodo' ? ($('pvDataIni').value || hojeISO()) : ($('pvDataRef').value || hojeISO());
            $('pvSyncFim').value = state.modo === 'periodo' ? ($('pvDataFim').value || hojeISO()) : ($('pvDataRef').value || hojeISO());
            $('pvSyncEscopo').value = $('pvSelectEscopo').value;
            $('pvSyncMsg').innerHTML = '';
            $('pvModalSync').classList.add('open');
        });
        $('pvCloseSync').addEventListener('click', function () { $('pvModalSync').classList.remove('open'); });
        $('pvBtnCancelSync').addEventListener('click', function () { $('pvModalSync').classList.remove('open'); });
        $('pvBtnRunSync').addEventListener('click', iniciarSyncGiros);

        $('pvCloseTrat').addEventListener('click', function () { $('pvModalTratativa').classList.remove('open'); });
        $('pvCancelTrat').addEventListener('click', function () { $('pvModalTratativa').classList.remove('open'); });
        $('pvSaveTrat').addEventListener('click', salvarTratativaModal);
    }

    function definirArquivosCsv(fileList) {
        selectedCsvFiles = Array.from(fileList || []);
        if (selectedCsvFiles.length === 0) {
            $('pvDropFilesLbl').textContent = 'Nenhum arquivo selecionado';
            return;
        }
        var nomes = selectedCsvFiles.slice(0, 4).map(function (f) { return f.name; }).join(', ');
        if (selectedCsvFiles.length > 4) nomes += ' (+' + (selectedCsvFiles.length - 4) + ')';
        $('pvDropFilesLbl').textContent = selectedCsvFiles.length + ' arquivo(s): ' + nomes;
    }

    function lerArquivoBase64(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () { resolve({ filename: file.name, content_base64: String(reader.result || '') }); };
            reader.onerror = function () { reject(new Error('Falha ao ler ' + file.name)); };
            reader.readAsDataURL(file);
        });
    }

    function resolverEscopoUnificadoDeFilial(filialObj) {
        if (!filialObj) return 'all';
        if (filialObj.contrato_id) return 'contrato:' + filialObj.contrato_id;
        return filialObj.codigo || 'all';
    }

    async function confirmarImportacao() {
        var btn = $('pvBtnConfirmarImport');
        btn.disabled = true;
        btn.textContent = '⏳ Processando...';
        try {
            if (activeImportTab === 'csv') {
                if (!selectedCsvFiles.length) {
                    alert('Selecione ao menos 1 arquivo CSV do GirosPlus.');
                    return;
                }
                var payloadFiles = await Promise.all(selectedCsvFiles.map(lerArquivoBase64));
                var resp = await fetch('/api/vistorias/importar-csv', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ arquivos: payloadFiles })
                });
                var res = await resp.json();
                if (!res.sucesso) throw new Error(res.erro || 'Erro ao importar CSV.');
                $('pvImportCsvStatus').innerHTML =
                    '<div style="background:#ECFDF5; border:1px solid #6EE7B7; border-radius:8px; padding:10px; color:#065F46;">' +
                    '<b>✔ Importado com sucesso!</b> ' + res.qtd_lidos + ' registros (' + res.qtd_novos + ' novos, ' + res.qtd_atualizados + ' atualizados) · ' +
                    esc(res.data_min) + ' a ' + esc(res.data_max) + '</div>';
                selectedCsvFiles = [];
                $('pvInputCsvFiles').value = '';
                $('pvDropFilesLbl').textContent = 'Nenhum arquivo selecionado';
                if (res.data_max) {
                    $('pvDataRef').value = res.data_max;
                    state.dataRef = res.data_max;
                }
                if (res.filiais && res.filiais.length === 1) {
                    state.escopo = resolverEscopoUnificadoDeFilial(res.filiais[0]);
                }
                await carregarCatalogo();
                toast('CSV(s) salvos (' + res.qtd_lidos + ' registros)');
                executarAnalise(false);
            } else if (activeImportTab === 'portaria') {
                var respP = await fetch('/api/vistorias/importar-saidas', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        texto: $('pvPortTexto').value,
                        filial_padrao: $('pvPortFilialDef').value,
                        data_padrao: $('pvPortDataDef').value
                    })
                });
                var resP = await respP.json();
                if (!resP.sucesso) throw new Error(resP.erro || 'Erro ao importar saídas.');
                toast('Saídas de portaria salvas: ' + resP.qtd_importados);
                $('pvModalImport').classList.remove('open');
                executarAnalise(false);
            } else {
                var respA = await fetch('/api/vistorias/importar-agendamentos', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ texto: $('pvAgendTexto').value })
                });
                var resA = await respA.json();
                if (!resA.sucesso) throw new Error(resA.erro || 'Erro ao importar agendamentos.');
                toast('Agendamentos salvos: ' + resA.qtd_agendamentos);
                $('pvModalImport').classList.remove('open');
                executarAnalise(false);
            }
        } catch (err) {
            alert('Erro: ' + err.message);
        } finally {
            btn.disabled = false;
            btn.textContent = '⬆ Processar & Salvar';
        }
    }

    function aplicarPeriodoNaTela(dataIni, dataFim) {
        var ini = (dataIni || '').trim();
        var fim = (dataFim || '').trim();
        if (!ini && !fim) return;
        if (ini && fim && ini !== fim) {
            state.modo = 'periodo';
            $('pvDataIni').value = ini;
            $('pvDataFim').value = fim;
        } else {
            var unica = ini || fim;
            state.modo = 'dia';
            state.dataRef = unica;
            $('pvDataRef').value = unica;
        }
        document.querySelectorAll('.pv-mode-pill').forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-modo') === state.modo);
        });
        atualizarVisibilidadeDatas();
    }

    async function iniciarSyncGiros() {
        var btn = $('pvBtnRunSync');
        btn.disabled = true;
        $('pvSyncMsg').innerHTML = '<span style="color:#1D4ED8; font-weight:700;">⏳ Conectando ao GirosPlus...</span>';
        try {
            var escSync = $('pvSyncEscopo').value;
            var sIni = $('pvSyncIni').value;
            var sFim = $('pvSyncFim').value;
            var resp = await fetch('/api/vistorias/sincronizar-giros', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    escopo: escSync,
                    data_ini: sIni,
                    data_fim: sFim,
                    username: $('pvSyncUser').value,
                    password: $('pvSyncPass').value,
                    incluir_agendamentos: $('pvSyncAgend').checked
                })
            });
            var res = await resp.json();
            if (!res.sucesso) throw new Error(res.erro || 'Erro ao iniciar busca.');
            $('pvModalSync').classList.remove('open');
            state.escopo = escSync;
            $('pvSelectEscopo').value = escSync;
            var mySeq = ++state.reqSeq;
            acompanharJob(res.job_id, mySeq, async function (job) {
                var r = job.resultado || {};
                aplicarPeriodoNaTela(sIni, sFim);
                await carregarCatalogo();
                var lidos = r.qtd_lidos || 0;
                var novos = r.qtd_novos || 0;
                if (lidos === 0) {
                    toast('GirosPlus: 0 vistorias encontradas neste período (' + sIni + ' a ' + sFim + ')');
                } else {
                    toast('GirosPlus lido: ' + lidos + ' vistorias (' + novos + ' novas)');
                }
                executarAnalise(false);
            });
        } catch (err) {
            $('pvSyncMsg').innerHTML = '<span style="color:#DC2626; font-weight:700;">❌ ' + esc(err.message) + '</span>';
        } finally {
            btn.disabled = false;
        }
    }

    function atualizarVisibilidadeDatas() {
        var m = state.modo;
        $('pvGrpDataRef').style.display = (m === 'dia' || m === 'semana') ? 'flex' : 'none';
        $('pvLblDataRef').textContent = (m === 'semana') ? 'Fim da Semana (7d)' : 'Data';
        $('pvGrpDataIni').style.display = (m === 'periodo') ? 'flex' : 'none';
        $('pvGrpDataFim').style.display = (m === 'periodo') ? 'flex' : 'none';
    }

    async function carregarCatalogo() {
        var resp = await fetch('/api/vistorias/catalogo');
        var res = await resp.json();
        if (!res.sucesso) throw new Error(res.erro || 'Acesso negado.');
        state.catalogo = res;

        var sel = $('pvSelectEscopo');
        var selSync = $('pvSyncEscopo');
        var selPort = $('pvPortFilialDef');
        var curVal = state.escopo || sel.value || 'all';

        // Caso curVal fosse um código de filial individual de cidade operacional (ex: 0101000004), unifica para contrato:caruaru
        var unidades = res.unidades || [];
        unidades.forEach(function (u) {
            if (u.contrato_id && Array.isArray(u.filiais) && u.filiais.indexOf(curVal) >= 0) {
                curVal = u.escopo;
                state.escopo = curVal;
            }
        });

        var cidOps = unidades.filter(function (u) { return u.tem_telemetria; });
        var cidCorp = unidades.filter(function (u) { return !u.tem_telemetria; });

        var optsHtml = [
            '<option value="all">🌎 Todas as Cidades (Com dados no período)</option>',
            '<optgroup label="Cidades Operacionais (c/ Cruzamento GPS — 12 Cidades)">',
            cidOps.map(function (u) {
                var qTxt = u.qtd_banco > 0 ? ' • ' + u.qtd_banco + ' reg.' : '';
                return '<option value="' + esc(u.escopo) + '">' + esc(u.nome) + ' — ' + esc(u.codigos_label) + esc(qTxt) + '</option>';
            }).join(''),
            '</optgroup>',
            '<optgroup label="Outras Unidades &amp; Corporativo (9 Unidades)">',
            cidCorp.map(function (u) {
                var qTxt = u.qtd_banco > 0 ? ' • ' + u.qtd_banco + ' reg.' : '';
                return '<option value="' + esc(u.escopo) + '">' + esc(u.nome) + ' — ' + esc(u.codigos_label) + esc(qTxt) + '</option>';
            }).join(''),
            '</optgroup>'
        ].join('');

        sel.innerHTML = optsHtml;
        sel.value = curVal;
        if (sel.selectedIndex < 0) sel.value = 'all';

        selSync.innerHTML = optsHtml;
        selSync.value = sel.value;

        selPort.innerHTML = (res.filiais || []).map(function (f) {
            return '<option value="' + esc(f.codigo) + '">' + esc(f.nome + ' (' + f.codigo + ')') + '</option>';
        }).join('');

        var b = res.banco || {};
        $('pvDbResumo').innerHTML = b.total_vistorias > 0
            ? '🗄️ <b>' + b.total_vistorias + '</b> vistorias (' + esc(b.data_min) + ' a ' + esc(b.data_max) + ')'
            : '🗄️ Sem CSVs no banco';
    }

    function mostrarProgresso(show, pct, txt) {
        var w = $('pvProgressWrap');
        if (!w) return;
        if (show) {
            w.classList.add('show');
            $('pvProgressFill').style.width = Math.min(100, Math.max(0, pct || 0)) + '%';
            $('pvProgressTxt').textContent = txt || 'Processando...';
        } else {
            w.classList.remove('show');
            $('pvProgressFill').style.width = '0%';
        }
    }

    function acompanharJob(jobId, mySeq, onDone) {
        cancelarPollingAtivo();
        mostrarProgresso(true, 12, 'Processando...');

        async function pollStep() {
            if (mySeq !== state.reqSeq) return;
            try {
                var r = await fetch('/api/vistorias/job-status?job_id=' + encodeURIComponent(jobId));
                var j = await r.json();
                if (mySeq !== state.reqSeq) return;

                if (!j.sucesso) {
                    mostrarProgresso(false);
                    alert(j.erro || 'Erro no processamento.');
                    return;
                }
                if (j.status === 'done') {
                    mostrarProgresso(false);
                    onDone(j);
                    return;
                }
                if (j.status === 'error') {
                    mostrarProgresso(false);
                    alert('Erro: ' + (j.erro || 'Falha no processamento.'));
                    return;
                }
                mostrarProgresso(true, j.progresso_pct || 25, j.mensagem || 'Processando...');
                state.pollTimer = setTimeout(pollStep, 850);
            } catch (e) {
                if (mySeq === state.reqSeq) mostrarProgresso(false);
            }
        }
        state.pollTimer = setTimeout(pollStep, 600);
    }

    async function executarAnalise(forcarInlog) {
        cancelarPollingAtivo();
        var mySeq = ++state.reqSeq;
        var btn = $('pvBtnAnalisar');
        btn.disabled = true;
        mostrarProgresso(true, 10, 'Cruzando vistorias × saídas da frota...');
        try {
            var resp = await fetch('/api/vistorias/analisar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    escopo: $('pvSelectEscopo').value,
                    modo: state.modo,
                    data_ref: $('pvDataRef').value,
                    data_ini: $('pvDataIni').value,
                    data_fim: $('pvDataFim').value,
                    turno: $('pvSelectTurno').value,
                    tolerancia_min: parseInt($('pvSelectTol').value || '10', 10),
                    forcar_inlog: !!forcarInlog
                })
            });
            var res = await resp.json();
            if (mySeq !== state.reqSeq) return;
            if (!res.sucesso) throw new Error(res.erro || 'Erro ao analisar vistorias.');
            state.jobId = res.job_id;
            if (res.status === 'done' && res.resultado) {
                mostrarProgresso(false);
                aplicarResultado(res.resultado);
            } else {
                acompanharJob(res.job_id, mySeq, function (job) {
                    aplicarResultado(job.resultado);
                });
            }
        } catch (err) {
            if (mySeq === state.reqSeq) {
                mostrarProgresso(false);
                alert('Erro ao analisar: ' + err.message);
            }
        } finally {
            if (mySeq === state.reqSeq) btn.disabled = false;
        }
    }

    function aplicarResultado(dados) {
        mostrarProgresso(false);
        state.dados = dados;
        $('pvBtnExpExcel').disabled = false;
        $('pvBtnExpPdf').disabled = false;
        $('pvBtnExpCsv').disabled = false;
        var m = dados.meta || {};
        var perTxt = (m.data_ini_br === m.data_fim_br) ? m.data_ini_br : (m.data_ini_br + ' a ' + m.data_fim_br);
        $('pvSubtitulo').textContent = (m.titulo || '') + ' · ' + (perTxt || '');
        renderizarTudo();
    }

    function statusSaidaBadge(st) {
        if (st === 'SEM_VISTORIA') return '<span class="pv-badge pv-b-red">🚨 Saiu SEM Vistoria</span>';
        if (st === 'VISTORIA_APOS_SAIDA') return '<span class="pv-badge pv-b-red">⛔ Vistoriou APÓS Sair</span>';
        if (st === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO') return '<span class="pv-badge pv-b-red">🔧 Saiu c/ Problema s/ OS</span>';
        if (st === 'SAIU_SEM_AUDITORIA') return '<span class="pv-badge pv-b-amber">⚠️ Fez Antes · Saiu s/ Conferência</span>';
        return '<span class="pv-badge pv-b-green">✅ 100% Conforme</span>';
    }

    function statusAtendBadge(st, protheus) {
        if (st === 'ATENDIDO_PROTHEUS') return '<span class="pv-badge pv-b-green">✔ OS Protheus #' + esc(protheus) + '</span>';
        if (st === 'AGENDADO') return '<span class="pv-badge pv-b-blue">📅 Agendado</span>';
        if (st === 'AUDITADO_SEM_OS') return '<span class="pv-badge pv-b-amber">👁️ Conferido s/ Nº OS</span>';
        if (st === 'OK') return '<span class="pv-badge pv-b-gray">Sem problema</span>';
        return '<span class="pv-badge pv-b-red">🚨 Sem Atendimento</span>';
    }

    function situacaoOperacaoBadge(v) {
        if (v.saiu_operar) {
            var kmTxt = v.km_rodado_veic > 0 ? ' · ' + v.km_rodado_veic + ' km' : '';
            return '<span class="pv-badge pv-b-amber">🚛 Saiu às ' + esc(v.saida_hhmm) + esc(kmTxt) + '</span>';
        }
        if (v.situacao_operacao === 'RETIDO_GARAGEM') {
            return '<span class="pv-badge pv-b-blue" title="Rastreador GPS ativo na cidade, veículo permaneceu estacionado na garagem/oficina">🅿️ Ficou na Garagem</span>';
        }
        if (v.situacao_operacao === 'SEM_TELEMETRIA') {
            return '<span class="pv-badge pv-b-gray">🏢 Unidade s/ GPS</span>';
        }
        return '<span class="pv-badge pv-b-gray" title="Sem transmissão GPS na janela operacional">📡 Sem sinal GPS</span>';
    }

    function gravidadeBadge(g) {
        if (g === 'CRITICA') return '<span class="pv-badge pv-b-red">CRÍTICA</span>';
        if (g === 'MODERADA') return '<span class="pv-badge pv-b-amber">MODERADA</span>';
        if (g === 'LEVE') return '<span class="pv-badge pv-b-blue">LEVE</span>';
        return '<span class="pv-badge pv-b-gray">OK</span>';
    }

    function formatarAntecedencia(deltaMin, temVistoria) {
        if (!temVistoria || deltaMin == null) return '<span style="color:#DC2626; font-weight:800;">Não vistoriou</span>';
        if (deltaMin < 0) return '<span style="color:#047857; font-weight:700;">' + Math.abs(deltaMin) + ' min antes</span>';
        if (deltaMin === 0) return '<span style="color:#047857; font-weight:700;">No horário exato</span>';
        if (deltaMin <= state.toleranciaMin) return '<span style="color:#0D9488; font-weight:700;">+' + deltaMin + ' min (na tolerância)</span>';
        return '<span style="color:#DC2626; font-weight:800;">' + deltaMin + ' min APÓS sair</span>';
    }

    function renderizarTudo() {
        var d = state.dados;
        if (!d) return;
        var k = d.kpis || {};
        var html = [];

        // 1. 6 KPI CARDS OBJETIVOS (ZERO REDUNDÂNCIA)
        html.push('<div class="pv-kpi-grid">');
        html.push(cardKpi('🚛 Veículos que Saíram', k.total_saidas, 'Frota total c/ saída GPS/Portaria', 'kpi-info', 'saidas', 'ALL'));
        html.push(cardKpi('🚨 Saíram SEM Vistoria', k.sem_vistoria, (k.vistoria_apos_saida || 0) + ' fizeram só APÓS sair', (k.sem_vistoria + (k.vistoria_apos_saida || 0)) > 0 ? 'kpi-danger' : 'kpi-ok', 'saidas', k.sem_vistoria > 0 ? 'SEM_VISTORIA' : 'VISTORIA_APOS_SAIDA'));
        html.push(cardKpi('✅ Vistoria Antes de Sair', (k.pct_vistoria_antes || 0) + '%', k.fez_antes_de_sair + ' de ' + k.total_saidas + ' saídas no prazo', 'kpi-ok', 'saidas', 'CONFORME'));
        html.push(cardKpi('⚠️ Saíram s/ Conferência', k.saiu_sem_auditoria, k.fez_antes_sem_auditoria + ' vistoriaram antes, mas s/ Visto', k.saiu_sem_auditoria > 0 ? 'kpi-warn' : 'kpi-ok', 'saidas', 'SAIU_SEM_AUDITORIA'));
        html.push(cardKpi('🔧 Com Problema (NC)', k.vistorias_com_problema, k.placas_com_problema + ' placas · ' + k.problemas_criticos + ' graves · ' + k.reincidentes + ' reinc.', k.vistorias_com_problema > 0 ? 'kpi-warn' : 'kpi-ok', 'problemas', 'ALL'));
        html.push(cardKpi('🏥 Problemas s/ OS Protheus', k.sem_atendimento, k.atendidos_protheus + ' c/ OS Protheus · ' + k.agendados + ' agendados', k.sem_atendimento > 0 ? 'kpi-danger' : 'kpi-ok', 'problemas', 'SEM_ATENDIMENTO'));
        html.push('</div>');

        // 2. 5 SUB-ABAS EM LINHA ÚNICA
        var tabs = [
            { id: 'saidas', lbl: '🚦 Saídas × Conferência', cnt: (d.saidas_cruzadas || []).length },
            { id: 'problemas', lbl: '🔧 Problemas & Oficina', cnt: (d.problemas || []).length },
            { id: 'resumo', lbl: '📊 Resumo, Cidades & Defeitos', cnt: (d.cidades || []).length },
            { id: 'base', lbl: '📋 Todas as Vistorias', cnt: (d.vistorias || []).length },
            { id: 'lotes', lbl: '🗄️ Lotes & Como Funciona', cnt: ((state.catalogo || {}).lotes || []).length }
        ];
        html.push('<div class="pv-tabs">');
        tabs.forEach(function (t) {
            html.push('<button type="button" class="pv-tab-btn ' + (state.aba === t.id ? 'active' : '') + '" data-pvtab="' + t.id + '">' + t.lbl + ' <span class="pv-tab-count">' + t.cnt + '</span></button>');
        });
        html.push('</div>');

        // 3. PAINEL ATIVO
        html.push('<div class="pv-panel">');
        if (state.aba === 'saidas') html.push(renderAbaSaidas(d));
        else if (state.aba === 'problemas') html.push(renderAbaProblemas(d));
        else if (state.aba === 'resumo') html.push(renderAbaResumoGerencial(d));
        else if (state.aba === 'base') html.push(renderAbaBase(d));
        else html.push(renderAbaLotesERegras());
        html.push('</div>');

        $('pvBody').innerHTML = html.join('');
        vincularEventosDinamicos();
    }

    function cardKpi(lbl, val, sub, cls, abaAlvo, filtroAlvo) {
        return '<div class="pv-kpi-card ' + cls + '" data-kpi-aba="' + abaAlvo + '" data-kpi-filtro="' + filtroAlvo + '">' +
            '<div class="pv-kpi-lbl">' + lbl + '</div>' +
            '<div class="pv-kpi-val">' + esc(val) + '</div>' +
            '<div class="pv-kpi-sub">' + esc(sub) + '</div>' +
            '</div>';
    }

    function renderAbaSaidas(d) {
        var lista = d.saidas_cruzadas || [];
        var retidos = d.retidos_com_vistoria || [];
        var mostrarColCidade = (state.escopo === 'all' || state.escopo === 'telemetria');
        var q = (state.busca || '').toUpperCase().trim();

        var cntSv = lista.filter(function (x) { return x.status_saida === 'SEM_VISTORIA'; }).length;
        var cntAp = lista.filter(function (x) { return x.status_saida === 'VISTORIA_APOS_SAIDA'; }).length;
        var cntSa = lista.filter(function (x) { return x.saiu_sem_auditoria; }).length;
        var cntPr = lista.filter(function (x) { return x.status_saida === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO'; }).length;
        var cntOk = lista.filter(function (x) { return x.status_saida === 'CONFORME'; }).length;

        var out = [];
        out.push('<div class="pv-subtoolbar">');
        out.push('<div class="pv-filter-pills">');
        out.push(pillFiltro('saida', 'ALL', 'Todas Saídas (' + lista.length + ')'));
        out.push(pillFiltro('saida', 'SEM_VISTORIA', '🚨 Sem Vistoria (' + cntSv + ')'));
        out.push(pillFiltro('saida', 'VISTORIA_APOS_SAIDA', '⛔ Após Saída (' + cntAp + ')'));
        out.push(pillFiltro('saida', 'SAIU_SEM_AUDITORIA', '⚠️ Saiu s/ Conferência (' + cntSa + ')'));
        out.push(pillFiltro('saida', 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO', '🔧 Problema s/ OS (' + cntPr + ')'));
        out.push(pillFiltro('saida', 'CONFORME', '✅ Conformes (' + cntOk + ')'));
        out.push(pillFiltro('saida', 'RETIDOS', '🅿️ Vistoriados s/ Saída (' + retidos.length + ')'));
        out.push('</div>');
        out.push('<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Placa, tipo, motorista, setor..." />');
        out.push('</div>');

        if (state.filtroSaida === 'RETIDOS') {
            var filtRet = retidos.filter(function (v) {
                if (!q) return true;
                return (v.placa + ' ' + v.tipo_veiculo + ' ' + v.responsavel + ' ' + v.nao_conformidades_raw).toUpperCase().indexOf(q) >= 0;
            });
            if (!filtRet.length) {
                out.push('<div class="pv-empty">Todos os veículos vistoriados neste filtro saíram para operar.</div>');
                return out.join('');
            }
            out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
                '<th>Data / Hora</th>' + (mostrarColCidade ? '<th>Cidade</th>' : '') +
                '<th>Placa / Tipo</th><th>Resp. Vistoria</th><th>Conferência (Visto)</th><th>Problema / OS</th><th>Situação GPS</th>' +
                '</tr></thead><tbody>');
            filtRet.slice(0, 300).forEach(function (v) {
                out.push('<tr>' +
                    '<td><b>' + esc(v.data_br) + '</b> ' + esc(v.hora) + '</td>' +
                    (mostrarColCidade ? '<td>' + esc(v.cidade_nome) + '</td>' : '') +
                    '<td><span class="pv-placa ' + (v.tem_problema ? 'pv-placa-prob' : '') + '">' + esc(v.placa) + '</span>' +
                        (v.tipo_veiculo ? '<div style="font-size:0.68rem; color:#475569;">' + esc(v.tipo_veiculo) + '</div>' : '') + '</td>' +
                    '<td>' + esc(v.responsavel || '-') + '</td>' +
                    '<td>' + (v.visto === 'S' ? '<span class="pv-badge pv-b-green">✔ Conferido (' + esc(v.auditor_usuario || 'S') + ')</span>' : '<span class="pv-badge pv-b-amber">⏳ Sem Visto</span>') + '</td>' +
                    '<td>' + (v.tem_problema ? statusAtendBadge(v.status_atendimento, v.protheus) : '<span style="color:#64748B;">Sem NCs</span>') + '</td>' +
                    '<td>' + situacaoOperacaoBadge(v) + '</td>' +
                    '</tr>');
            });
            out.push('</tbody></table></div>');
            return out.join('');
        }

        var filtrada = lista.filter(function (s) {
            if (state.filtroSaida !== 'ALL') {
                if (state.filtroSaida === 'SAIU_SEM_AUDITORIA') {
                    if (!s.saiu_sem_auditoria) return false;
                } else if (s.status_saida !== state.filtroSaida) {
                    return false;
                }
            }
            if (q) {
                var hay = (s.placa + ' ' + s.tipo_veiculo + ' ' + s.cidade_nome + ' ' + s.motorista_telemetria + ' ' + s.setores + ' ' + s.nao_conformidades_raw).toUpperCase();
                if (hay.indexOf(q) < 0) return false;
            }
            return true;
        });

        if (!lista.length) {
            out.push('<div class="pv-empty">Nenhuma saída de veículo detectada para este filtro. Selecione uma das 12 Cidades Operacionais com GPS ou importe CSV/Saídas de Portaria.</div>');
            return out.join('');
        }

        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
            '<th>Data</th>' + (mostrarColCidade ? '<th>Cidade</th>' : '') +
            '<th>Placa / Tipo</th><th>Turno</th><th>Saída</th><th>Vistoria</th><th>Antecedência</th><th>Conferência (Visto)</th><th>Problema / OS</th><th>Situação Final</th><th>Motorista &amp; Operação</th>' +
            '</tr></thead><tbody>');

        filtrada.slice(0, 400).forEach(function (s) {
            var rowCls = (s.status_saida === 'SEM_VISTORIA' || s.status_saida === 'VISTORIA_APOS_SAIDA' || s.status_saida === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO')
                ? 'row-critica'
                : (s.saiu_sem_auditoria ? 'row-alerta' : '');

            var confCell;
            if (!s.tem_vistoria) {
                confCell = '<span style="color:#94A3B8;">-</span>';
            } else if (s.visto !== 'S') {
                confCell = '<span class="pv-badge pv-b-amber">⏳ Sem Visto no Giros</span>';
            } else if (s.saiu_sem_auditoria) {
                confCell = '<span class="pv-badge pv-b-amber" title="O veículo saiu antes de o auditor registrar a conferência">⚠️ Conferido APÓS saída (' + esc(s.auditoria_hhmm) + ')</span>';
            } else {
                confCell = '<span class="pv-badge pv-b-green">✔ Conferido antes (' + esc(s.auditor_usuario || s.auditoria_hhmm) + ')</span>';
            }

            var probCell = !s.tem_problema
                ? '<span style="color:#64748B;">Sem NCs</span>'
                : ('<span class="pv-badge pv-b-red">' + s.qtd_nc + ' NC(s)</span> ' +
                    (s.protheus ? '<span class="pv-badge pv-b-green">OS #' + esc(s.protheus) + '</span>' : '<span class="pv-badge pv-b-red">Sem OS</span>'));

            var subOp = [];
            if (s.km_rodado > 0) subOp.push(s.km_rodado + ' km');
            if (s.setores && s.setores !== s.tipo_veiculo) subOp.push(s.setores);

            out.push('<tr class="' + rowCls + '">' +
                '<td>' + esc(s.data_br.slice(0, 5)) + '</td>' +
                (mostrarColCidade ? '<td>' + esc(s.cidade_nome) + '</td>' : '') +
                '<td><span class="pv-placa ' + (s.tem_problema ? 'pv-placa-prob' : '') + '">' + esc(s.placa) + '</span>' +
                    (s.tipo_veiculo ? '<div style="font-size:0.67rem; color:#475569; font-weight:600;">' + esc(s.tipo_veiculo) + '</div>' : '') + '</td>' +
                '<td>' + esc(s.turno) + '</td>' +
                '<td><b>' + esc(s.saida_hhmm) + '</b></td>' +
                '<td>' + esc(s.vistoria_hhmm) + '</td>' +
                '<td>' + formatarAntecedencia(s.delta_saida_min, s.tem_vistoria) + '</td>' +
                '<td>' + confCell + '</td>' +
                '<td>' + probCell + '</td>' +
                '<td>' + statusSaidaBadge(s.status_saida) + '</td>' +
                '<td style="max-width:210px;"><div style="font-weight:600;">' + esc(s.motorista_telemetria) + '</div><div style="font-size:0.68rem; color:#64748B;">' + esc(subOp.join(' · ') || '-') + '</div></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaProblemas(d) {
        var lista = d.problemas || [];
        var mostrarColCidade = (state.escopo === 'all' || state.escopo === 'telemetria');
        var q = (state.busca || '').toUpperCase().trim();
        var filtrada = lista.filter(function (p) {
            if (state.filtroProb === 'SEM_ATENDIMENTO' && p.status_atendimento !== 'SEM_ATENDIMENTO' && p.status_atendimento !== 'AUDITADO_SEM_OS') return false;
            if (state.filtroProb === 'CRITICA' && p.gravidade_max !== 'CRITICA') return false;
            if (state.filtroProb === 'REINCIDENTE' && !p.reincidente) return false;
            if (state.filtroProb === 'ATENDIDO_PROTHEUS' && p.status_atendimento !== 'ATENDIDO_PROTHEUS') return false;
            if (q) {
                var hay = (p.placa + ' ' + p.tipo_veiculo + ' ' + p.cidade_nome + ' ' + p.nao_conformidades_raw + ' ' + p.obsv_raw + ' ' + p.protheus).toUpperCase();
                if (hay.indexOf(q) < 0) return false;
            }
            return true;
        });

        var out = [];
        out.push('<div class="pv-subtoolbar">');
        out.push('<div class="pv-filter-pills">');
        out.push(pillFiltro('prob', 'ALL', 'Todos (' + lista.length + ')'));
        out.push(pillFiltro('prob', 'SEM_ATENDIMENTO', '🚨 Sem OS Protheus (' + lista.filter(function (x) { return x.status_atendimento === 'SEM_ATENDIMENTO' || x.status_atendimento === 'AUDITADO_SEM_OS'; }).length + ')'));
        out.push(pillFiltro('prob', 'CRITICA', '🔥 Críticos (' + lista.filter(function (x) { return x.gravidade_max === 'CRITICA'; }).length + ')'));
        out.push(pillFiltro('prob', 'REINCIDENTE', '🔁 Reincidentes (' + lista.filter(function (x) { return x.reincidente; }).length + ')'));
        out.push(pillFiltro('prob', 'ATENDIDO_PROTHEUS', '✔ Com OS Protheus (' + lista.filter(function (x) { return x.status_atendimento === 'ATENDIDO_PROTHEUS'; }).length + ')'));
        out.push('</div>');
        out.push('<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Filtrar placa, defeito, OS Protheus..." />');
        out.push('</div>');

        if (!filtrada.length) {
            out.push('<div class="pv-empty">Nenhum veículo com não conformidade neste filtro.</div>');
            return out.join('');
        }

        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
            '<th>Data / Hora</th>' + (mostrarColCidade ? '<th>Cidade</th>' : '') +
            '<th>Placa / Tipo</th><th>Grav.</th><th>Itens Não Conformes</th><th>Atendimento Giros</th><th>Operação no Dia</th><th>Reincidência</th><th>Tratativa Interna</th><th>Ação</th>' +
            '</tr></thead><tbody>');

        filtrada.slice(0, 350).forEach(function (p) {
            var chips = (p.itens_nc || []).slice(0, 5).map(function (it) {
                var cCls = it.gravidade === 'CRITICA' ? 'crit' : (it.gravidade === 'MODERADA' ? 'mod' : '');
                return '<span class="pv-nc-chip ' + cCls + '">' + esc((it.codigo ? it.codigo + ' ' : '') + it.descricao) + '</span>';
            }).join('');
            if ((p.itens_nc || []).length > 5) chips += '<span class="pv-nc-chip">+' + (p.itens_nc.length - 5) + ' itens</span>';
            if (!chips && p.obsv_raw) chips = '<span class="pv-nc-chip mod">' + esc(p.obsv_raw) + '</span>';
            if (p.anomalia_massa) chips += ' <span class="pv-badge pv-b-purple">⚠️ Marcação em Massa (' + p.qtd_nc + ')</span>';

            var reincTxt = p.reincidente
                ? '<span class="pv-badge pv-b-purple" title="Apontado também em: ' + esc((p.dias_reincidencia || []).join(', ')) + '">🔁 ' + p.qtd_itens_reincidentes + ' item(ns)</span>' +
                  (p.protheus_anterior && p.protheus_anterior.length ? '<div style="font-size:0.67rem; color:#5B21B6;">OS ant: ' + esc(p.protheus_anterior.join(',')) + '</div>' : '')
                : '<span style="color:#94A3B8;">-</span>';

            out.push('<tr class="' + (p.status_atendimento === 'SEM_ATENDIMENTO' ? 'row-critica' : '') + '">' +
                '<td><b>' + esc(p.data_br.slice(0, 5)) + '</b> ' + esc(p.hora) + '<div style="font-size:0.68rem; color:#64748B;">Ord: ' + esc(p.ordem || '-') + '</div></td>' +
                (mostrarColCidade ? '<td>' + esc(p.cidade_nome) + '</td>' : '') +
                '<td><span class="pv-placa pv-placa-prob">' + esc(p.placa) + '</span>' +
                    (p.tipo_veiculo ? '<div style="font-size:0.67rem; color:#475569; font-weight:600;">' + esc(p.tipo_veiculo) + '</div>' : '') + '</td>' +
                '<td>' + gravidadeBadge(p.gravidade_max) + '</td>' +
                '<td style="max-width:340px;">' + chips + '</td>' +
                '<td>' + statusAtendBadge(p.status_atendimento, p.protheus) +
                    (p.auditor_usuario ? '<div style="font-size:0.67rem; color:#64748B;">Visto: ' + esc(p.auditor_usuario) + '</div>' : '') + '</td>' +
                '<td>' + situacaoOperacaoBadge(p) + '</td>' +
                '<td>' + reincTxt + '</td>' +
                '<td><span class="pv-badge pv-b-blue">' + esc(p.tratativa_status) + '</span>' +
                    (p.tratativa_os_interna ? '<div style="font-size:0.68rem;">OS: ' + esc(p.tratativa_os_interna) + '</div>' : '') + '</td>' +
                '<td><button type="button" class="pv-btn" data-trat-id="' + esc(p.recno_id) + '">📝 Tratar</button></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaResumoGerencial(d) {
        var cidades = d.cidades || [];
        var bi = d.bi || {};
        var defs = bi.top_defeitos || [];
        var cats = bi.top_categorias || [];
        var turnos = bi.turnos || {};
        var auds = bi.auditores || [];
        var ags = d.agendamentos || [];
        var maxDef = defs.length ? defs[0].qtd : 1;
        var maxCat = cats.length ? cats[0].qtd : 1;

        var out = [];

        if (cidades.length > 0) {
            out.push('<div style="margin-bottom:16px;"><h4 style="margin:0 0 8px; font-size:0.86rem;">🌎 Consolidado por Cidade / Unidade</h4>');
            out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
                '<th>Cidade / Unidade</th><th>Saídas</th><th>Sem Vistoria</th><th>Vist. Antes de Sair</th><th>Saíram s/ Conferência</th><th>Total Vistorias</th><th>Conferidas (Visto)</th><th>Com Problema</th><th>Com OS Protheus</th><th>Sem OS</th>' +
                '</tr></thead><tbody>');
            cidades.forEach(function (c) {
                out.push('<tr>' +
                    '<td><b>' + esc(c.nome) + '</b></td>' +
                    '<td><b>' + c.saidas + '</b></td>' +
                    '<td>' + (c.sem_vistoria > 0 ? '<span class="pv-badge pv-b-red">' + c.sem_vistoria + '</span>' : '0') + '</td>' +
                    '<td>' + c.fez_antes + ' <span style="color:#64748B;">(' + c.pct_vist_antes + '%)</span></td>' +
                    '<td>' + (c.saiu_sem_auditoria > 0 ? '<span class="pv-badge pv-b-amber">' + c.saiu_sem_auditoria + '</span>' : '0') + '</td>' +
                    '<td>' + c.vistorias + '</td>' +
                    '<td>' + c.auditadas + ' <span style="color:#64748B;">(' + c.pct_auditadas + '%)</span></td>' +
                    '<td>' + c.problemas + '</td>' +
                    '<td>' + c.atendidos_protheus + '</td>' +
                    '<td>' + (c.sem_atendimento > 0 ? '<span class="pv-badge pv-b-red">' + c.sem_atendimento + '</span>' : '0') + '</td>' +
                    '</tr>');
            });
            out.push('</tbody></table></div></div>');
        }

        out.push('<div class="pv-bi-grid">');
        out.push('<div class="pv-bi-card"><h4>🔧 Top Não Conformidades do Período</h4>');
        if (!defs.length) out.push('<p style="color:#64748B;">Nenhuma não conformidade registrada.</p>');
        defs.forEach(function (it) {
            var pct = Math.round((it.qtd / maxDef) * 100);
            var cor = it.gravidade === 'CRITICA' ? '#DC2626' : (it.gravidade === 'MODERADA' ? '#D97706' : '#2563EB');
            out.push('<div class="pv-bar-row"><div title="' + esc(it.item) + '" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + esc(it.descricao) + '</div>' +
                '<div class="pv-bar-track"><div class="pv-bar-fill" style="width:' + pct + '%; background:' + cor + ';"></div></div>' +
                '<div style="text-align:right; font-weight:800;">' + it.qtd + '</div></div>');
        });
        out.push('</div>');

        out.push('<div class="pv-bi-card"><h4>🌗 Conferência por Turno &amp; Sistemas Mecânicos</h4>');
        out.push('<table class="pv-table" style="margin-bottom:12px;"><thead><tr><th>Turno</th><th>Vistorias</th><th>Conferidas (Visto)</th><th>Problemas</th><th>OS Protheus</th></tr></thead><tbody>');
        ['DIURNO', 'NOTURNO'].forEach(function (tk) {
            var t = turnos[tk] || { total: 0, auditadas: 0, com_problema: 0, com_protheus: 0 };
            var pAud = t.total > 0 ? Math.round(t.auditadas / t.total * 100) : 0;
            out.push('<tr><td><b>' + tk + '</b></td><td>' + t.total + '</td><td>' + t.auditadas + ' (' + pAud + '%)</td><td>' + t.com_problema + '</td><td>' + t.com_protheus + '</td></tr>');
        });
        out.push('</tbody></table>');
        cats.slice(0, 6).forEach(function (ct) {
            var pct = Math.round((ct.qtd / maxCat) * 100);
            out.push('<div class="pv-bar-row"><div>' + esc(ct.categoria) + '</div>' +
                '<div class="pv-bar-track"><div class="pv-bar-fill" style="width:' + pct + '%;"></div></div>' +
                '<div style="text-align:right; font-weight:800;">' + ct.qtd + '</div></div>');
        });
        out.push('</div>');

        if (auds.length > 0) {
            out.push('<div class="pv-bi-card"><h4>👁️ Auditores (Conferência no GirosPlus)</h4>');
            out.push('<table class="pv-table"><thead><tr><th>Auditor</th><th>Conferidas</th><th>c/ Problema</th><th>OS Protheus</th><th>Tempo Médio</th></tr></thead><tbody>');
            auds.forEach(function (a) {
                out.push('<tr><td><b>' + esc(a.auditor) + '</b></td><td>' + a.qtd_auditadas + '</td><td>' + a.com_problema + '</td><td>' + a.com_protheus + '</td><td>' + (a.sla_medio_min != null ? a.sla_medio_min + ' min' : '-') + '</td></tr>');
            });
            out.push('</tbody></table></div>');
        }

        if (ags.length > 0) {
            out.push('<div class="pv-bi-card"><h4>📅 Agendamentos GirosPlus (' + ags.length + ')</h4>');
            out.push('<div style="max-height:220px; overflow-y:auto;"><table class="pv-table"><thead><tr><th>Placa</th><th>Agenda</th><th>Etapa</th><th>Status</th></tr></thead><tbody>');
            ags.slice(0, 80).forEach(function (ag) {
                out.push('<tr><td><span class="pv-placa">' + esc(ag.placa) + '</span></td><td>' + esc(ag.agenda_br) + '</td><td>' + esc(ag.etapa_descricao) + '</td><td>' + (ag.atrasado ? '<span class="pv-badge pv-b-red">Atrasado</span>' : '<span class="pv-badge pv-b-blue">Programado</span>') + '</td></tr>');
            });
            out.push('</tbody></table></div></div>');
        }

        out.push('</div>');
        return out.join('');
    }

    function renderAbaBase(d) {
        var lista = d.vistorias || [];
        var q = (state.busca || '').toUpperCase().trim();
        var filt = lista.filter(function (v) {
            if (!q) return true;
            return (v.placa + ' ' + v.tipo_veiculo + ' ' + v.cidade_nome + ' ' + v.responsavel + ' ' + v.protheus + ' ' + v.nao_conformidades_raw).toUpperCase().indexOf(q) >= 0;
        });
        var out = [
            '<div class="pv-subtoolbar"><div style="font-size:0.78rem; color:#475569;"><b>' + filt.length + '</b> vistorias tratadas no período</div>' +
            '<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Filtrar placa, tipo, motorista, OS Protheus..." /></div>',
            '<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>ID</th><th>Data / Hora</th><th>Cidade</th><th>Placa / Tipo</th><th>Ordem</th><th>Resp.</th><th>Visto</th><th>OS Protheus</th><th>Operação GPS</th><th>NCs / Observação</th></tr></thead><tbody>'
        ];
        filt.slice(0, 400).forEach(function (v) {
            out.push('<tr>' +
                '<td>' + esc(v.recno_id) + '</td>' +
                '<td>' + esc(v.data_br.slice(0, 5) + ' ' + v.hora) + '</td>' +
                '<td>' + esc(v.cidade_nome) + '</td>' +
                '<td><span class="pv-placa ' + (v.tem_problema ? 'pv-placa-prob' : '') + '">' + esc(v.placa) + '</span>' +
                    (v.tipo_veiculo ? '<div style="font-size:0.67rem; color:#475569;">' + esc(v.tipo_veiculo) + '</div>' : '') + '</td>' +
                '<td>' + esc(v.ordem) + '</td>' +
                '<td>' + esc(v.responsavel) + '</td>' +
                '<td>' + (v.visto === 'S' ? '<span class="pv-badge pv-b-green">SIM</span>' : '<span class="pv-badge pv-b-amber">NÃO</span>') + '</td>' +
                '<td>' + esc(v.protheus || '-') + '</td>' +
                '<td>' + situacaoOperacaoBadge(v) + '</td>' +
                '<td style="max-width:260px; font-size:0.71rem; color:#475569;">' + esc(v.nao_conformidades_raw || v.obsv_raw || '-') + '</td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaLotesERegras() {
        var lotes = (state.catalogo || {}).lotes || [];
        var out = [
            '<div class="pv-rules-grid">',
            '  <div class="pv-rule-box"><h5>1. De onde vêm as Saídas dos Veículos?</h5>Cruza automaticamente <b>toda a frota rastreada da cidade</b> na Inlog / Rascol (Compactadores, Caçambas, Poliguindastes, Roll-On, Pipa e Apoio), identificando o minuto exato em que o veículo deixa o raio da Garagem (ou macro <code>SAIDA GARAGEM</code>). Se rodou menos de 0,8 km sem sair do pátio, é marcado como <b>🅿️ Ficou na Garagem</b>.</div>',
            '  <div class="pv-rule-box"><h5>2. Vistoriou Antes ou Após Sair?</h5>Compara <code>Hora da Vistoria (GirosPlus)</code> com <code>Hora da Saída da Garagem (GPS)</code>. Se a vistoria ocorreu antes da saída (ou até a tolerância selecionada, padrão 10 min), conta como <b>Vistoria Antes de Sair</b>. Se não há registro no dia, é <b>🚨 Saiu SEM Vistoria</b>.</div>',
            '  <div class="pv-rule-box"><h5>3. Saiu COM ou SEM Conferência (Visto)?</h5>No GirosPlus, quando o responsável audita a vistoria, o campo <code>Visto</code> recebe <code>S</code> e o campo <code>Obsv</code> grava <code>usuario DD/MM/AAAA HH:MM parecer</code>. O veículo <b>Saiu s/ Conferência</b> quando: (a) <code>Visto</code> está em branco, ou (b) a hora gravada da conferência em <code>Obsv</code> aconteceu <b>depois</b> que o caminhão já havia saído da garagem.</div>',
            '  <div class="pv-rule-box"><h5>4. Problemas, Atendimento Protheus &amp; Reincidência</h5>Todo veículo com item marcado em <code>Nao Conformidades</code> (ou encaminhamento à oficina em <code>Obsv</code>) verifica se possui número de OS na coluna <code>Protheus</code> ou agendamento ativo. Se o mesmo código de defeito já foi apontado na mesma placa nos <b>14 dias anteriores</b>, é sinalizado como <b>🔁 Reincidente</b>.</div>',
            '</div>',
            '<h4 style="margin:4px 0 8px; font-size:0.85rem;">🗄️ Lotes Importados / Sincronizados no Banco</h4>'
        ];
        if (!lotes.length) {
            out.push('<div class="pv-empty">Nenhum lote salvo no banco ainda.</div>');
            return out.join('');
        }
        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>Data/Hora</th><th>Origem</th><th>Descrição</th><th>Período</th><th>Lidos</th><th>Novos</th><th>Atualiz.</th><th>Ação</th></tr></thead><tbody>');
        lotes.forEach(function (lt) {
            out.push('<tr>' +
                '<td>' + esc(lt.criado_em) + '</td>' +
                '<td><span class="pv-badge pv-b-blue">' + esc(lt.origem) + '</span></td>' +
                '<td>' + esc(lt.nome_arquivo) + '</td>' +
                '<td>' + esc((lt.data_min || '-') + ' a ' + (lt.data_max || '-')) + '</td>' +
                '<td><b>' + lt.qtd_lidos + '</b></td>' +
                '<td>' + lt.qtd_novos + '</td>' +
                '<td>' + lt.qtd_atualizados + '</td>' +
                '<td><button type="button" class="pv-btn pv-btn-danger" data-del-lote="' + esc(lt.id) + '">🗑 Excluir</button></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function pillFiltro(grupo, val, lbl) {
        var cur = grupo === 'saida' ? state.filtroSaida : state.filtroProb;
        return '<button type="button" class="pv-pill-filter ' + (cur === val ? 'active' : '') + '" data-pf-grp="' + grupo + '" data-pf-val="' + val + '">' + lbl + '</button>';
    }

    function vincularEventosDinamicos() {
        document.querySelectorAll('[data-pvtab]').forEach(function (b) {
            b.addEventListener('click', function () {
                state.aba = this.getAttribute('data-pvtab');
                renderizarTudo();
            });
        });
        document.querySelectorAll('[data-kpi-aba]').forEach(function (c) {
            c.addEventListener('click', function () {
                state.aba = this.getAttribute('data-kpi-aba');
                var f = this.getAttribute('data-kpi-filtro');
                if (state.aba === 'saidas') state.filtroSaida = f;
                if (state.aba === 'problemas') state.filtroProb = f;
                renderizarTudo();
            });
        });
        document.querySelectorAll('[data-pf-grp]').forEach(function (b) {
            b.addEventListener('click', function () {
                var grp = this.getAttribute('data-pf-grp');
                var val = this.getAttribute('data-pf-val');
                if (grp === 'saida') state.filtroSaida = val;
                else state.filtroProb = val;
                renderizarTudo();
            });
        });
        var buscaInp = $('pvBuscaInput');
        if (buscaInp) {
            buscaInp.addEventListener('input', function () {
                state.busca = this.value;
                var pos = this.selectionStart;
                renderizarTudo();
                var nb = $('pvBuscaInput');
                if (nb) { nb.focus(); nb.setSelectionRange(pos, pos); }
            });
        }
        document.querySelectorAll('[data-trat-id]').forEach(function (b) {
            b.addEventListener('click', function () { abrirModalTratativa(this.getAttribute('data-trat-id')); });
        });
        document.querySelectorAll('[data-del-lote]').forEach(function (b) {
            b.addEventListener('click', async function () {
                var lid = this.getAttribute('data-del-lote');
                if (!confirm('Remover este lote do banco?')) return;
                var r = await fetch('/api/vistorias/lotes/excluir', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ lote_id: lid })
                });
                var res = await r.json();
                if (res.sucesso) {
                    await carregarCatalogo();
                    executarAnalise(false);
                }
            });
        });
    }

    function abrirModalTratativa(recnoId) {
        var probs = (state.dados && state.dados.problemas) || [];
        var item = probs.find(function (p) { return String(p.recno_id) === String(recnoId); });
        if (!item) return;
        tratRecnoAtual = item;
        $('pvTratTitle').textContent = '📝 Tratativa — ' + item.placa + ' (' + item.data_br + ')';
        $('pvTratBody').innerHTML = [
            '<div style="margin-bottom:10px;"><b>Não conformidades:</b> ' + esc(item.nao_conformidades_raw || item.obsv_raw || '-') + '</div>',
            '<div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">',
            '  <div class="pv-fgroup"><label>Status Interno</label><select id="pvTratStatus">',
            '    <option value="PENDENTE">⏳ Pendente</option>',
            '    <option value="EM_OFICINA">🔧 Em Oficina</option>',
            '    <option value="AGUARDANDO_PECA">📦 Aguardando Peça</option>',
            '    <option value="RESOLVIDO">✅ Resolvido</option>',
            '    <option value="LIBERADO_COM_RESTRICAO">⚠️ Liberado c/ Restrição</option>',
            '    <option value="FALSO_POSITIVO">🔁 Falso Positivo / Erro Digitação</option>',
            '  </select></div>',
            '  <div class="pv-fgroup"><label>Nº OS Interna / Protheus</label><input type="text" id="pvTratOs" value="' + esc(item.tratativa_os_interna || item.protheus || '') + '" /></div>',
            '</div>',
            '<div class="pv-fgroup" style="margin-bottom:10px;"><label>Responsável</label><input type="text" id="pvTratResp" value="' + esc(item.tratativa_resp || '') + '" placeholder="Ex: Manutenção / Gestor" /></div>',
            '<div class="pv-fgroup"><label>Observação</label><textarea id="pvTratObs" rows="3" style="width:100%; padding:7px; border:1px solid #CBD5E1; border-radius:6px; font-family:inherit;">' + esc(item.tratativa_obs || '') + '</textarea></div>'
        ].join('');
        $('pvTratStatus').value = item.tratativa_status || 'PENDENTE';
        $('pvModalTratativa').classList.add('open');
    }

    async function salvarTratativaModal() {
        if (!tratRecnoAtual) return;
        var resp = await fetch('/api/vistorias/tratativa', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                recno_id: tratRecnoAtual.recno_id,
                placa: tratRecnoAtual.placa,
                filial_codigo: tratRecnoAtual.filial_codigo,
                status_interno: $('pvTratStatus').value,
                os_interna: $('pvTratOs').value,
                responsavel_tratativa: $('pvTratResp').value,
                observacao_gestor: $('pvTratObs').value
            })
        });
        var res = await resp.json();
        if (!res.sucesso) {
            alert(res.erro || 'Erro ao salvar tratativa.');
            return;
        }
        $('pvModalTratativa').classList.remove('open');
        toast('Tratativa salva para ' + tratRecnoAtual.placa);
        executarAnalise(false);
    }

    async function abrir() {
        if (!window.__IS_ADMIN__) {
            alert('Acesso restrito a perfis administrativos logados.');
            return;
        }
        garantirDom();
        state.aberto = true;
        $('pvOverlay').classList.add('pv-open');

        if (!state.inicializado) {
            var mainDataEl = document.getElementById('inputData');
            var dataInic = (mainDataEl && mainDataEl.value) ? mainDataEl.value : hojeISO();
            state.dataRef = dataInic;
            $('pvDataRef').value = dataInic;
            $('pvDataIni').value = ontemISO();
            $('pvDataFim').value = dataInic;
            $('pvPortDataDef').value = dataInic;
        }
        atualizarVisibilidadeDatas();
        try {
            await carregarCatalogo();
            if (!state.inicializado) {
                state.inicializado = true;
                var mainCidEl = document.getElementById('selectCidade');
                var cidMain = mainCidEl ? String(mainCidEl.value || '').toLowerCase().trim() : '';
                var temBanco = state.catalogo && state.catalogo.banco && state.catalogo.banco.total_vistorias > 0;
                if (cidMain && cidMain !== 'all') {
                    var alvoContrato = 'contrato:' + cidMain;
                    var unidMatch = (state.catalogo.unidades || []).find(function (u) { return u.escopo === alvoContrato; });
                    if ((unidMatch && unidMatch.qtd_banco > 0) || !temBanco) {
                        state.escopo = alvoContrato;
                        $('pvSelectEscopo').value = alvoContrato;
                    }
                }
            }
            await executarAnalise(false);
        } catch (err) {
            mostrarProgresso(false);
            $('pvBody').innerHTML = '<div class="pv-empty" style="color:#B91C1C;">Erro ao abrir painel: ' + esc(err.message) + '</div>';
        }
    }

    function fechar() {
        cancelarPollingAtivo();
        mostrarProgresso(false);
        state.aberto = false;
        var ov = $('pvOverlay');
        if (ov) ov.classList.remove('pv-open');
    }

    window.PainelVistorias = { abrir: abrir, fechar: fechar };

    document.addEventListener('DOMContentLoaded', function () {
        var btn = $('btnAbrirPainelVistorias');
        if (btn) {
            if (!window.__IS_ADMIN__) btn.style.display = 'none';
            else btn.addEventListener('click', abrir);
        }
        var btnMenu = $('btnMenuVistorias');
        if (btnMenu) {
            if (!window.__IS_ADMIN__) btnMenu.style.display = 'none';
            else btnMenu.addEventListener('click', abrir);
        }
        if (window.__OPEN_VISTORIAS__ && window.__IS_ADMIN__) {
            abrir();
        }
    });
})();
