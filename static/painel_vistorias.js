/* ==========================================================================
   PAINEL COMPLETO DE VISTORIAS & AUDITORIA DE FROTA (painel_vistorias.js)
   Exclusivo para perfis administrativos autenticados (Admin).
   Integra: CSVs GirosPlus (vistorias-list), Sync Read-Only 1-dia-por-vez,
   Agendamentos e Saídas Reais de Veículos (Inlog/Rascol + Portaria).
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
        aba: 'saidas',         // 'saidas' | 'problemas' | 'cidades' | 'bi' | 'agendamentos' | 'base' | 'lotes'
        filtroSaida: 'ALL',    // 'ALL' | 'SEM_VISTORIA' | 'VISTORIA_APOS_SAIDA' | 'SAIU_SEM_AUDITORIA' | 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO' | 'CONFORME'
        filtroProb: 'ALL',     // 'ALL' | 'SEM_ATENDIMENTO' | 'CRITICA' | 'REINCIDENTE' | 'ATENDIDO_PROTHEUS'
        busca: '',
        jobId: null,
        syncJobId: null,
        pollTimer: null,
        dados: null
    };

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
            '      <h2>Central Profissional de Vistorias &amp; Auditoria de Frota</h2>',
            '      <p id="pvSubtitulo">GirosPlus × Saídas de Veículos (Inlog/Rascol/Portaria) · Análise Diária e Semanal</p>',
            '    </div>',
            '    <span class="pv-admin-pill">🔐 Acesso Administrativo</span>',
            '  </div>',
            '  <div class="pv-topbar-actions">',
            '    <button type="button" class="pv-btn pv-btn-primary" id="pvBtnImportarCsv">📥 Importar CSV(s)</button>',
            '    <button type="button" class="pv-btn pv-btn-indigo" id="pvBtnSyncGiros" title="Buscar automaticamente 1 dia por vez no GirosPlus em modo somente leitura">🔄 Sincronizar GirosPlus</button>',
            '    <button type="button" class="pv-btn pv-btn-excel" id="pvBtnExpExcel" disabled>📊 Excel (.xlsx)</button>',
            '    <button type="button" class="pv-btn pv-btn-pdf" id="pvBtnExpPdf" disabled>📄 PDF Executivo</button>',
            '    <button type="button" class="pv-btn" id="pvBtnExpCsv" disabled>⬇ CSV Tratado</button>',
            '    <button type="button" class="pv-btn" id="pvBtnFechar">✕ Fechar</button>',
            '  </div>',
            '</div>',
            '<div class="pv-filterbar">',
            '  <div class="pv-fgroup">',
            '    <label for="pvSelectEscopo">Cidade / Filial</label>',
            '    <select id="pvSelectEscopo" style="min-width:255px;"></select>',
            '  </div>',
            '  <div class="pv-fgroup">',
            '    <label>Período</label>',
            '    <div class="pv-mode-pills">',
            '      <button type="button" class="pv-mode-pill active" data-modo="dia">Dia Único</button>',
            '      <button type="button" class="pv-mode-pill" data-modo="semana">Semana (7d)</button>',
            '      <button type="button" class="pv-mode-pill" data-modo="periodo">Período Livre</button>',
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
            '    <label for="pvSelectTol" title="Tolerância máxima após a saída para considerar vistoria/auditoria feita antes de sair">Tolerância Saída</label>',
            '    <select id="pvSelectTol">',
            '      <option value="0">0 min (Rigoroso)</option>',
            '      <option value="10" selected>10 min (Padrão)</option>',
            '      <option value="15">15 min</option>',
            '      <option value="30">30 min</option>',
            '    </select>',
            '  </div>',
            '  <button type="button" class="pv-btn pv-btn-primary" id="pvBtnAnalisar" style="height:32px;">⚡ Analisar</button>',
            '  <div class="pv-db-badge" id="pvDbResumo">Carregando banco...</div>',
            '</div>',
            '<div class="pv-progress-wrap" id="pvProgressWrap">',
            '  <div class="pv-progress-txt" id="pvProgressTxt">Processando...</div>',
            '  <div class="pv-progress-bar-bg"><div class="pv-progress-bar-fill" id="pvProgressFill"></div></div>',
            '</div>',
            '<div class="pv-body" id="pvBody">',
            '  <div class="pv-empty">Carregando painel de vistorias...</div>',
            '</div>',
            // MODAL IMPORTAR CSV / PORTARIA / AGENDAMENTOS
            '<div class="pv-modal-bg" id="pvModalImport">',
            '  <div class="pv-modal-card">',
            '    <div class="pv-modal-hdr">',
            '      <h3>📥 Importar Dados para Análise de Vistorias</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseImport">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body">',
            '      <div class="pv-filter-pills" style="margin-bottom:12px;" id="pvImportTipoPills">',
            '        <button type="button" class="pv-pill-filter active" data-imp="csv">1. CSV(s) Vistorias GirosPlus</button>',
            '        <button type="button" class="pv-pill-filter" data-imp="portaria">2. Saídas Manuais / Portaria</button>',
            '        <button type="button" class="pv-pill-filter" data-imp="agend">3. Agendamentos GirosPlus</button>',
            '      </div>',
            '      <div id="pvImpTabCsv">',
            '        <p style="margin:0 0 10px; color:#475569;">Selecione ou arraste <b>1 ou vários arquivos CSV</b> exportados do GirosPlus (<code>vistorias-list</code> em blocos de 1–2 dias por cidade). O sistema trata datas, zeros de filial, deduplica por ID e acumula no banco para análise diária ou semanal.</p>',
            '        <div class="pv-dropzone" id="pvDropzone">',
            '          <div style="font-size:1.5rem; margin-bottom:4px;">📄</div>',
            '          <div style="font-weight:800; color:#065F46;">Clique ou arraste os arquivos .CSV do GirosPlus aqui</div>',
            '          <div style="font-size:0.72rem; color:#475569; margin-top:4px;" id="pvDropFilesLbl">Nenhum arquivo selecionado</div>',
            '          <input type="file" id="pvInputCsvFiles" accept=".csv,.txt" multiple style="display:none;" />',
            '        </div>',
            '        <div id="pvImportCsvStatus" style="margin-top:10px;"></div>',
            '      </div>',
            '      <div id="pvImpTabPortaria" style="display:none;">',
            '        <p style="margin:0 0 8px; color:#475569;">Para unidades sem GPS Inlog (ex.: São Paulo, Duque de Caxias, DTM, Máquinas Pesadas) ou reforço de portaria, envie ou cole um CSV com colunas: <code>Data;Filial;Placa;Turno;Hora_Saida;Motorista;Setor</code>.</p>',
            '        <div style="display:flex; gap:8px; margin-bottom:8px;">',
            '          <select id="pvPortFilialDef" style="flex:1; height:32px;"></select>',
            '          <input type="date" id="pvPortDataDef" style="height:32px;" />',
            '        </div>',
            '        <textarea id="pvPortTexto" rows="7" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:7px; font-family:monospace; font-size:0.74rem;" placeholder="Data;Filial;Placa;Turno;Hora_Saida;Motorista&#10;10/12/2026;0103000001;ABC-1D23;DIURNO;05:45;JOAO SILVA"></textarea>',
            '      </div>',
            '      <div id="pvImpTabAgend" style="display:none;">',
            '        <p style="margin:0 0 8px; color:#475569;">Cole linhas copiadas da tabela <code>vistorias-agendamentos-list</code> do GirosPlus (colunas: <code>Placa | Agenda | Etapa | Filial | Ordem | Data</code>).</p>',
            '        <textarea id="pvAgendTexto" rows="7" style="width:100%; padding:8px; border:1px solid #CBD5E1; border-radius:7px; font-family:monospace; font-size:0.74rem;" placeholder="TTO-7H61&#9;16/07/2026&#9;000163 - VERIFICAR RETROVISORES&#9;0104000006&#9;004185&#9;15/07/2026"></textarea>',
            '      </div>',
            '    </div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvBtnCancelarImport">Fechar</button>',
            '      <button type="button" class="pv-btn pv-btn-primary" id="pvBtnConfirmarImport">⬆ Processar &amp; Salvar no Banco</button>',
            '    </div>',
            '  </div>',
            '</div>',
            // MODAL SYNC GIROSPLUS READONLY
            '<div class="pv-modal-bg" id="pvModalSync">',
            '  <div class="pv-modal-card">',
            '    <div class="pv-modal-hdr">',
            '      <h3>🔄 Sincronização Automática GirosPlus (100% Somente Leitura)</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseSync">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body">',
            '      <div style="background:#EFF6FF; border:1px solid #BFDBFE; border-radius:8px; padding:9px 11px; margin-bottom:12px; font-size:0.75rem; color:#1E3A8A;">',
            '        <b>Proteção Anti-Timeout &amp; Somente Leitura:</b> O sistema consulta automaticamente <b>1 filial e 1 dia por vez</b> (sem disparar <code>onExportCSV</code> pesado), garantindo que o GirosPlus não trave e <b>jamais criando ou editando</b> qualquer registro lá.',
            '      </div>',
            '      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">',
            '        <div class="pv-fgroup"><label>De</label><input type="date" id="pvSyncIni" /></div>',
            '        <div class="pv-fgroup"><label>Até</label><input type="date" id="pvSyncFim" /></div>',
            '      </div>',
            '      <div class="pv-fgroup" style="margin-bottom:10px;">',
            '        <label>Escopo de Filiais para Buscar</label>',
            '        <select id="pvSyncEscopo"></select>',
            '      </div>',
            '      <div id="pvSyncCredBox" style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">',
            '        <div class="pv-fgroup"><label>Login GirosPlus</label><input type="text" id="pvSyncUser" placeholder="Opcional se no .env" /></div>',
            '        <div class="pv-fgroup"><label>Senha GirosPlus</label><input type="password" id="pvSyncPass" placeholder="Opcional se no .env" /></div>',
            '      </div>',
            '      <label style="display:flex; align-items:center; gap:6px; font-size:0.76rem; font-weight:600; cursor:pointer;">',
            '        <input type="checkbox" id="pvSyncAgend" checked /> Incluir Agendamentos de Serviços das filiais selecionadas',
            '      </label>',
            '      <div id="pvSyncMsg" style="margin-top:10px; font-size:0.76rem;"></div>',
            '    </div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvBtnCancelSync">Cancelar</button>',
            '      <button type="button" class="pv-btn pv-btn-indigo" id="pvBtnRunSync">▶ Iniciar Leitura Segura</button>',
            '    </div>',
            '  </div>',
            '</div>',
            // MODAL TRATATIVA / DETALHE
            '<div class="pv-modal-bg" id="pvModalTratativa">',
            '  <div class="pv-modal-card" style="max-width:540px;">',
            '    <div class="pv-modal-hdr">',
            '      <h3 id="pvTratTitle">📝 Tratativa Interna da Vistoria</h3>',
            '      <button type="button" class="pv-btn" id="pvCloseTrat">✕</button>',
            '    </div>',
            '    <div class="pv-modal-body" id="pvTratBody"></div>',
            '    <div class="pv-modal-ftr">',
            '      <button type="button" class="pv-btn" id="pvCancelTrat">Fechar</button>',
            '      <button type="button" class="pv-btn pv-btn-primary" id="pvSaveTrat">💾 Salvar Tratativa Local</button>',
            '    </div>',
            '  </div>',
            '</div>'
        ].join('');
        document.body.appendChild(div);
        vincularEventosDom();
    }

    var selectedCsvFiles = [];
    var activeImportTab = 'csv';
    var tratRecnoAtual = null;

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

        document.querySelectorAll('.pv-mode-pill').forEach(function (btn) {
            btn.addEventListener('click', function () {
                document.querySelectorAll('.pv-mode-pill').forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                state.modo = btn.getAttribute('data-modo') || 'dia';
                atualizarVisibilidadeDatas();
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

        // Exportações
        $('pvBtnExpExcel').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-excel?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });
        $('pvBtnExpPdf').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-pdf?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });
        $('pvBtnExpCsv').addEventListener('click', function () {
            if (state.jobId) window.open('/api/vistorias/exportar-csv?job_id=' + encodeURIComponent(state.jobId), '_blank');
        });

        // Modal Importar
        $('pvBtnImportarCsv').addEventListener('click', function () {
            $('pvModalImport').classList.add('open');
        });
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
            if (e.dataTransfer && e.dataTransfer.files) {
                definirArquivosCsv(e.dataTransfer.files);
            }
        });
        inpF.addEventListener('change', function () {
            if (this.files) definirArquivosCsv(this.files);
        });
        $('pvBtnConfirmarImport').addEventListener('click', confirmarImportacao);

        // Modal Sync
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

        // Modal Tratativa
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
                    '<b>✔ Lote importado com sucesso!</b><br>' +
                    'Registros lidos: <b>' + res.qtd_lidos + '</b> · Novos: <b>' + res.qtd_novos + '</b> · Atualizados: <b>' + res.qtd_atualizados + '</b><br>' +
                    'Período detectado: <b>' + esc(res.data_min) + '</b> a <b>' + esc(res.data_max) + '</b>' +
                    '</div>';
                selectedCsvFiles = [];
                $('pvInputCsvFiles').value = '';
                $('pvDropFilesLbl').textContent = 'Nenhum arquivo selecionado';
                if (res.data_max) {
                    $('pvDataRef').value = res.data_max;
                    state.dataRef = res.data_max;
                }
                if (res.filiais && res.filiais.length === 1 && res.filiais[0].codigo) {
                    state.escopo = res.filiais[0].codigo;
                    $('pvSelectEscopo').value = state.escopo;
                }
                await carregarCatalogo();
                toast('CSV(s) tratados e salvos (' + res.qtd_lidos + ' registros)');
                executarAnalise(false);
            } else if (activeImportTab === 'portaria') {
                var txtP = $('pvPortTexto').value;
                var respP = await fetch('/api/vistorias/importar-saidas', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        texto: txtP,
                        filial_padrao: $('pvPortFilialDef').value,
                        data_padrao: $('pvPortDataDef').value
                    })
                });
                var resP = await respP.json();
                if (!resP.sucesso) throw new Error(resP.erro || 'Erro ao importar saídas.');
                toast('Saídas de portaria importadas: ' + resP.qtd_importados);
                $('pvModalImport').classList.remove('open');
                executarAnalise(false);
            } else {
                var txtA = $('pvAgendTexto').value;
                var respA = await fetch('/api/vistorias/importar-agendamentos', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ texto: txtA })
                });
                var resA = await respA.json();
                if (!resA.sucesso) throw new Error(resA.erro || 'Erro ao importar agendamentos.');
                toast('Agendamentos importados: ' + resA.qtd_agendamentos);
                $('pvModalImport').classList.remove('open');
                executarAnalise(false);
            }
        } catch (err) {
            alert('Erro: ' + err.message);
        } finally {
            btn.disabled = false;
            btn.textContent = '⬆ Processar & Salvar no Banco';
        }
    }

    async function iniciarSyncGiros() {
        var btn = $('pvBtnRunSync');
        btn.disabled = true;
        $('pvSyncMsg').innerHTML = '<span style="color:#1D4ED8; font-weight:700;">⏳ Iniciando leitura segura no GirosPlus...</span>';
        try {
            var resp = await fetch('/api/vistorias/sincronizar-giros', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    escopo: $('pvSyncEscopo').value,
                    data_ini: $('pvSyncIni').value,
                    data_fim: $('pvSyncFim').value,
                    username: $('pvSyncUser').value,
                    password: $('pvSyncPass').value,
                    incluir_agendamentos: $('pvSyncAgend').checked
                })
            });
            var res = await resp.json();
            if (!res.sucesso) throw new Error(res.erro || 'Erro ao iniciar sincronização.');
            state.syncJobId = res.job_id;
            $('pvModalSync').classList.remove('open');
            acompanharJob(res.job_id, function (job) {
                var r = job.resultado || {};
                carregarCatalogo();
                toast('GirosPlus sincronizado: ' + (r.qtd_lidos || 0) + ' vistorias, ' + (r.qtd_agendamentos || 0) + ' agendamentos');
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
        $('pvLblDataRef').textContent = (m === 'semana') ? 'Data Final da Semana (7d)' : 'Data';
        $('pvGrpDataIni').style.display = (m === 'periodo') ? 'flex' : 'none';
        $('pvGrpDataFim').style.display = (m === 'periodo') ? 'flex' : 'none';
    }

    async function carregarCatalogo() {
        var resp = await fetch('/api/vistorias/catalogo');
        var res = await resp.json();
        if (!res.sucesso) throw new Error(res.erro || 'Acesso negado ao painel de vistorias.');
        state.catalogo = res;

        var sel = $('pvSelectEscopo');
        var selSync = $('pvSyncEscopo');
        var selPort = $('pvPortFilialDef');
        var curVal = state.escopo || sel.value || 'all';

        var optsHtml = [
            '<optgroup label="Visões Consolidadas">',
            '  <option value="all">🌎 Todas as Cidades e Unidades (23 Filiais)</option>',
            '  <option value="telemetria">🚛 Todas com Telemetria de Saída (12 Contratos)</option>',
            '</optgroup>',
            '<optgroup label="Cidades Consolidadas (Telemetria Inlog/Rascol)">',
            res.contratos.map(function (c) {
                return '<option value="contrato:' + esc(c.contrato_id) + '">🏙️ ' + esc(c.nome) + '</option>';
            }).join(''),
            '</optgroup>',
            '<optgroup label="Filiais Individuais GirosPlus (23 Unidades)">',
            res.filiais.map(function (f) {
                var extra = f.apelido_extra ? ' [' + f.apelido_extra + ']' : '';
                var qTxt = f.qtd_banco > 0 ? ' (' + f.qtd_banco + ' no banco)' : '';
                return '<option value="' + esc(f.codigo) + '">' + esc(f.codigo) + ' — ' + esc(f.nome + extra + qTxt) + '</option>';
            }).join(''),
            '</optgroup>'
        ].join('');

        sel.innerHTML = optsHtml;
        sel.value = curVal;
        if (sel.selectedIndex < 0) sel.value = 'all';

        selSync.innerHTML = optsHtml;
        selSync.value = sel.value;

        selPort.innerHTML = res.filiais.map(function (f) {
            return '<option value="' + esc(f.codigo) + '">' + esc(f.codigo + ' — ' + f.nome) + '</option>';
        }).join('');

        var b = res.banco || {};
        $('pvDbResumo').innerHTML = b.total_vistorias > 0
            ? '🗄️ <b>' + b.total_vistorias + '</b> vistorias no banco (' + esc(b.data_min) + ' a ' + esc(b.data_max) + ') · ' + b.total_agendamentos + ' agend.'
            : '🗄️ Banco vazio — importe CSV(s) do GirosPlus ou sincronize';
    }

    function mostrarProgresso(show, pct, txt) {
        var w = $('pvProgressWrap');
        if (!w) return;
        if (show) w.classList.add('show'); else w.classList.remove('show');
        $('pvProgressFill').style.width = Math.min(100, Math.max(0, pct || 0)) + '%';
        $('pvProgressTxt').textContent = txt || 'Processando...';
    }

    function acompanharJob(jobId, onDone) {
        if (state.pollTimer) clearInterval(state.pollTimer);
        mostrarProgresso(true, 8, 'Iniciando...');
        state.pollTimer = setInterval(async function () {
            try {
                var r = await fetch('/api/vistorias/job-status?job_id=' + encodeURIComponent(jobId));
                var j = await r.json();
                if (!j.sucesso) {
                    clearInterval(state.pollTimer);
                    mostrarProgresso(false);
                    alert(j.erro || 'Erro no processamento.');
                    return;
                }
                mostrarProgresso(true, j.progresso_pct || 20, j.mensagem || 'Processando...');
                if (j.status === 'done') {
                    clearInterval(state.pollTimer);
                    mostrarProgresso(false);
                    onDone(j);
                } else if (j.status === 'error') {
                    clearInterval(state.pollTimer);
                    mostrarProgresso(false);
                    alert('Erro: ' + (j.erro || 'Falha no processamento.'));
                }
            } catch (e) {
                clearInterval(state.pollTimer);
                mostrarProgresso(false);
            }
        }, 900);
    }

    async function executarAnalise(forcarInlog) {
        var btn = $('pvBtnAnalisar');
        btn.disabled = true;
        mostrarProgresso(true, 10, 'Cruzando vistorias × saídas de veículos...');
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
            if (!res.sucesso) throw new Error(res.erro || 'Erro ao analisar vistorias.');
            state.jobId = res.job_id;
            if (res.status === 'done' && res.resultado) {
                mostrarProgresso(false);
                aplicarResultado(res.resultado);
            } else {
                acompanharJob(res.job_id, function (job) {
                    aplicarResultado(job.resultado);
                });
            }
        } catch (err) {
            mostrarProgresso(false);
            alert('Erro ao analisar: ' + err.message);
        } finally {
            btn.disabled = false;
        }
    }

    function aplicarResultado(dados) {
        state.dados = dados;
        $('pvBtnExpExcel').disabled = false;
        $('pvBtnExpPdf').disabled = false;
        $('pvBtnExpCsv').disabled = false;
        var m = dados.meta || {};
        $('pvSubtitulo').textContent = (m.titulo || '') + ' · ' + (m.data_ini_br || '') + ' a ' + (m.data_fim_br || '') + ' (' + (m.qtd_dias || 1) + ' dia(s))';
        renderizarTudo();
    }

    function statusSaidaBadge(st) {
        if (st === 'SEM_VISTORIA') return '<span class="pv-badge pv-b-red">🚨 Saiu SEM Vistoria</span>';
        if (st === 'VISTORIA_APOS_SAIDA') return '<span class="pv-badge pv-b-red">⛔ Vistoria APÓS Saída</span>';
        if (st === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO') return '<span class="pv-badge pv-b-red">🔧 Saiu c/ Problema s/ OS</span>';
        if (st === 'SAIU_SEM_AUDITORIA') return '<span class="pv-badge pv-b-amber">⚠️ Fez Antes · Saiu s/ Auditoria</span>';
        return '<span class="pv-badge pv-b-green">✅ Conforme (Antes + Auditado)</span>';
    }

    function statusAtendBadge(st, protheus) {
        if (st === 'ATENDIDO_PROTHEUS') return '<span class="pv-badge pv-b-green">✔ Protheus #' + esc(protheus) + '</span>';
        if (st === 'AGENDADO') return '<span class="pv-badge pv-b-blue">📅 Agendado</span>';
        if (st === 'AUDITADO_SEM_OS') return '<span class="pv-badge pv-b-amber">👁️ Auditado s/ OS Protheus</span>';
        if (st === 'OK') return '<span class="pv-badge pv-b-gray">OK</span>';
        return '<span class="pv-badge pv-b-red">🚨 Sem Atendimento</span>';
    }

    function gravidadeBadge(g) {
        if (g === 'CRITICA') return '<span class="pv-badge pv-b-red">CRÍTICA</span>';
        if (g === 'MODERADA') return '<span class="pv-badge pv-b-amber">MODERADA</span>';
        if (g === 'LEVE') return '<span class="pv-badge pv-b-blue">LEVE</span>';
        return '<span class="pv-badge pv-b-gray">OK</span>';
    }

    function renderizarTudo() {
        var d = state.dados;
        if (!d) return;
        var k = d.kpis || {};
        var html = [];

        // 1. KPI CARDS
        html.push('<div class="pv-kpi-grid">');
        html.push(cardKpi('🚛 Saídas de Frota', k.total_saidas, 'Veículos que saíram p/ operar', 'kpi-info', 'saidas', 'ALL'));
        html.push(cardKpi('🚨 Sem Vistoria', k.sem_vistoria, (k.vistoria_apos_saida || 0) + ' após saída', k.sem_vistoria > 0 ? 'kpi-danger' : 'kpi-ok', 'saidas', 'SEM_VISTORIA'));
        html.push(cardKpi('✅ Vistoria Antes Sair', (k.pct_vistoria_antes || 0) + '%', k.fez_antes_de_sair + ' de ' + k.total_saidas + ' saídas', 'kpi-ok', 'saidas', 'CONFORME'));
        html.push(cardKpi('⚠️ Saíram s/ Auditoria', k.saiu_sem_auditoria, k.fez_antes_sem_auditoria + ' fizeram antes mas s/ Visto', k.saiu_sem_auditoria > 0 ? 'kpi-warn' : 'kpi-ok', 'saidas', 'SAIU_SEM_AUDITORIA'));
        html.push(cardKpi('🔧 Carros c/ Problemas', k.vistorias_com_problema, k.placas_com_problema + ' placas · ' + k.problemas_criticos + ' críticas', k.vistorias_com_problema > 0 ? 'kpi-warn' : 'kpi-ok', 'problemas', 'ALL'));
        html.push(cardKpi('🏥 Sem Atendimento', k.sem_atendimento, k.atendidos_protheus + ' c/ Protheus · ' + k.agendados + ' agend.', k.sem_atendimento > 0 ? 'kpi-danger' : 'kpi-ok', 'problemas', 'SEM_ATENDIMENTO'));
        html.push(cardKpi('🔁 Reincidentes (14d)', k.reincidentes, 'Mesmo item voltou a falhar', k.reincidentes > 0 ? 'kpi-purple' : 'kpi-ok', 'problemas', 'REINCIDENTE'));
        html.push(cardKpi('🏆 Nota Conformidade', (k.icf_nota || 0) + '%', 'Auditadas: ' + k.pct_auditadas + '% (' + k.vistorias_auditadas + '/' + k.total_vistorias + ')', (k.icf_nota >= 85 ? 'kpi-ok' : (k.icf_nota >= 65 ? 'kpi-warn' : 'kpi-danger')), 'cidades', 'ALL'));
        html.push('</div>');

        // 2. SUB-TABS
        var tabs = [
            { id: 'saidas', lbl: '🚦 Saídas × Vistorias', cnt: (d.saidas_cruzadas || []).length },
            { id: 'problemas', lbl: '🔧 Problemas & Atendimentos', cnt: (d.problemas || []).length },
            { id: 'cidades', lbl: '🌎 Cidades / Filiais', cnt: (d.cidades || []).length },
            { id: 'bi', lbl: '📊 BI Defeitos, Turnos & Auditores', cnt: ((d.bi || {}).top_defeitos || []).length },
            { id: 'agendamentos', lbl: '📅 Agendamentos', cnt: (d.agendamentos || []).length },
            { id: 'base', lbl: '📋 Base Tratada', cnt: (d.vistorias || []).length },
            { id: 'lotes', lbl: '🗄️ Lotes Importados', cnt: ((state.catalogo || {}).lotes || []).length }
        ];
        html.push('<div class="pv-tabs">');
        tabs.forEach(function (t) {
            html.push('<button type="button" class="pv-tab-btn ' + (state.aba === t.id ? 'active' : '') + '" data-pvtab="' + t.id + '">' + t.lbl + ' <span class="pv-tab-count">' + t.cnt + '</span></button>');
        });
        html.push('</div>');

        // 3. CONTEÚDO DA ABA
        html.push('<div class="pv-panel">');
        if (state.aba === 'saidas') html.push(renderAbaSaidas(d));
        else if (state.aba === 'problemas') html.push(renderAbaProblemas(d));
        else if (state.aba === 'cidades') html.push(renderAbaCidades(d));
        else if (state.aba === 'bi') html.push(renderAbaBi(d));
        else if (state.aba === 'agendamentos') html.push(renderAbaAgendamentos(d));
        else if (state.aba === 'base') html.push(renderAbaBase(d));
        else html.push(renderAbaLotes());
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
        var q = (state.busca || '').toUpperCase().trim();
        var filtrada = lista.filter(function (s) {
            if (state.filtroSaida !== 'ALL') {
                if (state.filtroSaida === 'SAIU_SEM_AUDITORIA') {
                    if (!s.saiu_sem_auditoria) return false;
                } else if (s.status_saida !== state.filtroSaida) {
                    return false;
                }
            }
            if (q) {
                var hay = (s.placa + ' ' + s.cidade_nome + ' ' + s.motorista_telemetria + ' ' + s.setores + ' ' + s.nao_conformidades_raw).toUpperCase();
                if (hay.indexOf(q) < 0) return false;
            }
            return true;
        });

        var cntSv = lista.filter(function (x) { return x.status_saida === 'SEM_VISTORIA'; }).length;
        var cntAp = lista.filter(function (x) { return x.status_saida === 'VISTORIA_APOS_SAIDA'; }).length;
        var cntSa = lista.filter(function (x) { return x.saiu_sem_auditoria; }).length;
        var cntPr = lista.filter(function (x) { return x.status_saida === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO'; }).length;
        var cntOk = lista.filter(function (x) { return x.status_saida === 'CONFORME'; }).length;

        var out = [];
        out.push('<div class="pv-subtoolbar">');
        out.push('<div class="pv-filter-pills">');
        out.push(pillFiltro('saida', 'ALL', 'Todas (' + lista.length + ')'));
        out.push(pillFiltro('saida', 'SEM_VISTORIA', '🚨 Sem Vistoria (' + cntSv + ')'));
        out.push(pillFiltro('saida', 'VISTORIA_APOS_SAIDA', '⛔ Após Saída (' + cntAp + ')'));
        out.push(pillFiltro('saida', 'SAIU_SEM_AUDITORIA', '⚠️ Saiu s/ Auditoria (' + cntSa + ')'));
        out.push(pillFiltro('saida', 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO', '🔧 Problema s/ OS (' + cntPr + ')'));
        out.push(pillFiltro('saida', 'CONFORME', '✅ Conformes (' + cntOk + ')'));
        out.push('</div>');
        out.push('<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Filtrar placa, cidade, motorista, setor..." />');
        out.push('</div>');

        if (!lista.length) {
            out.push('<div class="pv-empty">Nenhuma saída de veículo detectada para o filtro atual. Se a unidade não possui telemetria Inlog/Rascol, importe saídas de portaria ou selecione uma das 12 cidades operacionais.</div>');
            return out.join('');
        }

        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
            '<th>Data</th><th>Cidade / Filial</th><th>Placa</th><th>Turno</th><th>Saída</th><th>Vistoria</th><th>Δ Saída</th><th>Auditoria (Visto)</th><th>Problema / Protheus</th><th>Status Final</th><th>Motorista / Setor</th>' +
            '</tr></thead><tbody>');

        filtrada.slice(0, 400).forEach(function (s) {
            var rowCls = (s.status_saida === 'SEM_VISTORIA' || s.status_saida === 'VISTORIA_APOS_SAIDA' || s.status_saida === 'SAIU_COM_PROBLEMA_SEM_ATENDIMENTO')
                ? 'row-critica'
                : (s.saiu_sem_auditoria ? 'row-alerta' : '');
            var deltaTxt = s.delta_saida_min == null
                ? '<span style="color:#DC2626; font-weight:700;">-</span>'
                : (s.delta_saida_min <= state.toleranciaMin
                    ? '<span style="color:#047857; font-weight:700;">' + s.delta_saida_min + ' min</span>'
                    : '<span style="color:#DC2626; font-weight:800;">+' + s.delta_saida_min + ' min</span>');

            var audCell = !s.tem_vistoria
                ? '<span style="color:#94A3B8;">-</span>'
                : (s.saiu_sem_auditoria
                    ? '<span class="pv-badge pv-b-amber">' + esc(s.motivo_auditoria) + '</span>'
                    : '<span class="pv-badge pv-b-green">✔ ' + esc(s.auditor_usuario || 'Visto') + ' (' + esc(s.auditoria_hhmm) + ')</span>');

            var probCell = !s.tem_problema
                ? '<span style="color:#64748B;">Sem NCs</span>'
                : ('<span class="pv-badge pv-b-red">' + s.qtd_nc + ' NC(s)</span> ' +
                    (s.protheus ? '<span class="pv-badge pv-b-green">OS ' + esc(s.protheus) + '</span>' : '<span class="pv-badge pv-b-red">Sem OS</span>'));

            out.push('<tr class="' + rowCls + '">' +
                '<td>' + esc(s.data_br) + '</td>' +
                '<td>' + esc(s.cidade_nome) + '</td>' +
                '<td><span class="pv-placa ' + (s.tem_problema ? 'pv-placa-prob' : '') + '">' + esc(s.placa) + '</span></td>' +
                '<td>' + esc(s.turno) + '</td>' +
                '<td><b>' + esc(s.saida_hhmm) + '</b></td>' +
                '<td>' + esc(s.vistoria_hhmm) + '</td>' +
                '<td>' + deltaTxt + '</td>' +
                '<td>' + audCell + '</td>' +
                '<td>' + probCell + '</td>' +
                '<td>' + statusSaidaBadge(s.status_saida) + '</td>' +
                '<td style="max-width:220px;"><div style="font-weight:600;">' + esc(s.motorista_telemetria) + '</div><div style="font-size:0.68rem; color:#64748B;">' + esc(s.setores || s.origem_saida) + '</div></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaProblemas(d) {
        var lista = d.problemas || [];
        var q = (state.busca || '').toUpperCase().trim();
        var filtrada = lista.filter(function (p) {
            if (state.filtroProb === 'SEM_ATENDIMENTO' && p.status_atendimento !== 'SEM_ATENDIMENTO' && p.status_atendimento !== 'AUDITADO_SEM_OS') return false;
            if (state.filtroProb === 'CRITICA' && p.gravidade_max !== 'CRITICA') return false;
            if (state.filtroProb === 'REINCIDENTE' && !p.reincidente) return false;
            if (state.filtroProb === 'ATENDIDO_PROTHEUS' && p.status_atendimento !== 'ATENDIDO_PROTHEUS') return false;
            if (q) {
                var hay = (p.placa + ' ' + p.cidade_nome + ' ' + p.nao_conformidades_raw + ' ' + p.obsv_raw + ' ' + p.protheus).toUpperCase();
                if (hay.indexOf(q) < 0) return false;
            }
            return true;
        });

        var out = [];
        out.push('<div class="pv-subtoolbar">');
        out.push('<div class="pv-filter-pills">');
        out.push(pillFiltro('prob', 'ALL', 'Todos (' + lista.length + ')'));
        out.push(pillFiltro('prob', 'SEM_ATENDIMENTO', '🚨 Sem Atendimento (' + lista.filter(function (x) { return x.status_atendimento === 'SEM_ATENDIMENTO' || x.status_atendimento === 'AUDITADO_SEM_OS'; }).length + ')'));
        out.push(pillFiltro('prob', 'CRITICA', '🔥 Críticos (' + lista.filter(function (x) { return x.gravidade_max === 'CRITICA'; }).length + ')'));
        out.push(pillFiltro('prob', 'REINCIDENTE', '🔁 Reincidentes (' + lista.filter(function (x) { return x.reincidente; }).length + ')'));
        out.push(pillFiltro('prob', 'ATENDIDO_PROTHEUS', '✔ Com Protheus (' + lista.filter(function (x) { return x.status_atendimento === 'ATENDIDO_PROTHEUS'; }).length + ')'));
        out.push('</div>');
        out.push('<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Filtrar placa, defeito, Protheus, observação..." />');
        out.push('</div>');

        if (!filtrada.length) {
            out.push('<div class="pv-empty">Nenhum veículo com não conformidade encontrado para este filtro.</div>');
            return out.join('');
        }

        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
            '<th>Data/Hora</th><th>Cidade / Filial</th><th>Placa / Ordem</th><th>Grav.</th><th>Itens Não Conformes</th><th>Atendimento</th><th>Saiu p/ Rua?</th><th>Reincidência</th><th>Tratativa</th><th>Ação</th>' +
            '</tr></thead><tbody>');

        filtrada.slice(0, 350).forEach(function (p) {
            var chips = (p.itens_nc || []).slice(0, 5).map(function (it) {
                var cCls = it.gravidade === 'CRITICA' ? 'crit' : (it.gravidade === 'MODERADA' ? 'mod' : '');
                return '<span class="pv-nc-chip ' + cCls + '">' + esc((it.codigo ? it.codigo + ' ' : '') + it.descricao) + '</span>';
            }).join('');
            if ((p.itens_nc || []).length > 5) {
                chips += '<span class="pv-nc-chip">+' + (p.itens_nc.length - 5) + ' itens</span>';
            }
            if (!chips && p.obsv_raw) {
                chips = '<span class="pv-nc-chip mod">' + esc(p.obsv_raw) + '</span>';
            }
            if (p.anomalia_massa) {
                chips += ' <span class="pv-badge pv-b-purple">⚠️ Marcação em Massa (' + p.qtd_nc + ')</span>';
            }

            var saiuTxt = p.saiu_operar
                ? '<span class="pv-badge pv-b-amber">🚛 Saiu às ' + esc(p.saida_hhmm) + '</span>'
                : '<span class="pv-badge pv-b-gray">Não saiu / s/ GPS</span>';

            var reincTxt = p.reincidente
                ? '<span class="pv-badge pv-b-purple" title="Dias: ' + esc((p.dias_reincidencia || []).join(', ')) + '">🔁 ' + p.qtd_itens_reincidentes + ' item(ns)</span>' +
                  (p.protheus_anterior && p.protheus_anterior.length ? '<div style="font-size:0.67rem; color:#5B21B6;">OS ant: ' + esc(p.protheus_anterior.join(',')) + '</div>' : '')
                : '<span style="color:#94A3B8;">-</span>';

            out.push('<tr class="' + (p.status_atendimento === 'SEM_ATENDIMENTO' ? 'row-critica' : '') + '">' +
                '<td><b>' + esc(p.data_br) + '</b><div style="font-size:0.7rem; color:#64748B;">' + esc(p.hora) + ' · ID ' + esc(p.recno_id) + '</div></td>' +
                '<td>' + esc(p.cidade_nome) + '</td>' +
                '<td><span class="pv-placa pv-placa-prob">' + esc(p.placa) + '</span><div style="font-size:0.69rem; color:#64748B;">Ord: ' + esc(p.ordem || '-') + '</div></td>' +
                '<td>' + gravidadeBadge(p.gravidade_max) + '</td>' +
                '<td style="max-width:340px;">' + chips + '</td>' +
                '<td>' + statusAtendBadge(p.status_atendimento, p.protheus) +
                    (p.auditor_usuario ? '<div style="font-size:0.67rem; color:#64748B;">Visto: ' + esc(p.auditor_usuario) + '</div>' : '') + '</td>' +
                '<td>' + saiuTxt + '</td>' +
                '<td>' + reincTxt + '</td>' +
                '<td><span class="pv-badge pv-b-blue">' + esc(p.tratativa_status) + '</span>' +
                    (p.tratativa_os_interna ? '<div style="font-size:0.68rem;">OS: ' + esc(p.tratativa_os_interna) + '</div>' : '') + '</td>' +
                '<td><button type="button" class="pv-btn" data-trat-id="' + esc(p.recno_id) + '">📝 Tratar</button></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaCidades(d) {
        var lista = d.cidades || [];
        if (!lista.length) return '<div class="pv-empty">Sem dados consolidados de cidades/filiais para o período.</div>';
        var out = [];
        out.push('<div class="pv-table-wrap"><table class="pv-table"><thead><tr>' +
            '<th>Cidade / Filial</th><th>Saídas</th><th>Sem Vistoria</th><th>Vist. Antes Sair</th><th>Saíram s/ Aud.</th><th>Vistorias</th><th>Auditadas</th><th>Problemas</th><th>Atend. OS</th><th>Sem Atend.</th><th>Reincid.</th><th>ICF (%)</th>' +
            '</tr></thead><tbody>');
        lista.forEach(function (c) {
            var clsIcf = c.icf_nota >= 85 ? 'pv-b-green' : (c.icf_nota >= 65 ? 'pv-b-amber' : 'pv-b-red');
            out.push('<tr>' +
                '<td><b>' + esc(c.nome) + '</b><div style="font-size:0.68rem; color:#64748B;">' + (c.tem_telemetria ? '📡 Com telemetria de saídas' : '🏢 Unidade sem GPS vinculado') + '</div></td>' +
                '<td><b>' + c.saidas + '</b></td>' +
                '<td>' + (c.sem_vistoria > 0 ? '<span class="pv-badge pv-b-red">' + c.sem_vistoria + '</span>' : '0') + '</td>' +
                '<td>' + c.fez_antes + ' <span style="color:#64748B;">(' + c.pct_vist_antes + '%)</span></td>' +
                '<td>' + (c.saiu_sem_auditoria > 0 ? '<span class="pv-badge pv-b-amber">' + c.saiu_sem_auditoria + '</span>' : '0') + '</td>' +
                '<td>' + c.vistorias + '</td>' +
                '<td>' + c.auditadas + ' <span style="color:#64748B;">(' + c.pct_auditadas + '%)</span></td>' +
                '<td>' + c.problemas + '</td>' +
                '<td>' + c.atendidos_protheus + '</td>' +
                '<td>' + (c.sem_atendimento > 0 ? '<span class="pv-badge pv-b-red">' + c.sem_atendimento + '</span>' : '0') + '</td>' +
                '<td>' + c.reincidentes + '</td>' +
                '<td><span class="pv-badge ' + clsIcf + '">' + c.icf_nota + '%</span></td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaBi(d) {
        var bi = d.bi || {};
        var defs = bi.top_defeitos || [];
        var cats = bi.top_categorias || [];
        var turnos = bi.turnos || {};
        var auds = bi.auditores || [];
        var maxDef = defs.length ? defs[0].qtd : 1;
        var maxCat = cats.length ? cats[0].qtd : 1;

        var out = ['<div class="pv-bi-grid">'];

        out.push('<div class="pv-bi-card"><h4>🔧 Top 15 Não Conformidades Mais Recorrentes</h4>');
        if (!defs.length) out.push('<p style="color:#64748B;">Sem ocorrências no período.</p>');
        defs.forEach(function (it) {
            var pct = Math.round((it.qtd / maxDef) * 100);
            var cor = it.gravidade === 'CRITICA' ? '#DC2626' : (it.gravidade === 'MODERADA' ? '#D97706' : '#2563EB');
            out.push('<div class="pv-bar-row"><div title="' + esc(it.item) + '" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + esc(it.descricao) + '</div>' +
                '<div class="pv-bar-track"><div class="pv-bar-fill" style="width:' + pct + '%; background:' + cor + ';"></div></div>' +
                '<div style="text-align:right; font-weight:800;">' + it.qtd + '</div></div>');
        });
        out.push('</div>');

        out.push('<div class="pv-bi-card"><h4>⚙️ Sistemas Afetados &amp; Cobertura por Turno</h4>');
        cats.forEach(function (ct) {
            var pct = Math.round((ct.qtd / maxCat) * 100);
            out.push('<div class="pv-bar-row"><div>' + esc(ct.categoria) + '</div>' +
                '<div class="pv-bar-track"><div class="pv-bar-fill" style="width:' + pct + '%;"></div></div>' +
                '<div style="text-align:right; font-weight:800;">' + ct.qtd + '</div></div>');
        });
        out.push('<hr style="border:none; border-top:1px solid #E2E8F0; margin:12px 0;" />');
        out.push('<h4>🌗 Auditoria por Turno (Diurno vs Noturno)</h4>');
        out.push('<table class="pv-table"><thead><tr><th>Turno</th><th>Vistorias</th><th>Auditadas (Visto)</th><th>Problemas</th><th>Com Protheus</th></tr></thead><tbody>');
        ['DIURNO', 'NOTURNO'].forEach(function (tk) {
            var t = turnos[tk] || { total: 0, auditadas: 0, com_problema: 0, com_protheus: 0 };
            var pAud = t.total > 0 ? Math.round(t.auditadas / t.total * 100) : 0;
            out.push('<tr><td><b>' + tk + '</b></td><td>' + t.total + '</td><td>' + t.auditadas + ' (' + pAud + '%)</td><td>' + t.com_problema + '</td><td>' + t.com_protheus + '</td></tr>');
        });
        out.push('</tbody></table></div>');

        out.push('<div class="pv-bi-card"><h4>👁️ Ranking de Auditores (Conferência)</h4>');
        if (!auds.length) out.push('<p style="color:#64748B;">Nenhuma vistoria auditada no período.</p>');
        else {
            out.push('<table class="pv-table"><thead><tr><th>Auditor</th><th>Auditadas</th><th>c/ Problema</th><th>OS Protheus</th><th>SLA Médio</th></tr></thead><tbody>');
            auds.forEach(function (a) {
                out.push('<tr><td><b>' + esc(a.auditor) + '</b></td><td>' + a.qtd_auditadas + '</td><td>' + a.com_problema + '</td><td>' + a.com_protheus + '</td><td>' + (a.sla_medio_min != null ? a.sla_medio_min + ' min' : '-') + '</td></tr>');
            });
            out.push('</tbody></table>');
        }
        out.push('</div>');

        var anoms = bi.anomalias_massa || [];
        out.push('<div class="pv-bi-card"><h4>⚠️ Alertas de Preenchimento em Massa (≥ 15 itens)</h4>');
        if (!anoms.length) out.push('<p style="color:#047857;">Nenhuma anomalia de marcação em massa detectada no período.</p>');
        else {
            out.push('<p style="font-size:0.73rem; color:#64748B; margin-top:0;">Possível inversão de checklist pelo motorista (marcou dezenas de itens de uma vez):</p>');
            out.push('<table class="pv-table"><thead><tr><th>Data</th><th>Placa</th><th>Motorista</th><th>Itens Marcados</th></tr></thead><tbody>');
            anoms.forEach(function (v) {
                out.push('<tr><td>' + esc(v.data_br + ' ' + v.hora) + '</td><td><span class="pv-placa pv-placa-prob">' + esc(v.placa) + '</span></td><td>' + esc(v.responsavel) + '</td><td><b>' + v.qtd_nc + ' itens</b></td></tr>');
            });
            out.push('</tbody></table>');
        }
        out.push('</div></div>');
        return out.join('');
    }

    function renderAbaAgendamentos(d) {
        var ags = d.agendamentos || [];
        if (!ags.length) return '<div class="pv-empty">Nenhum agendamento armazenado. Use "Sincronizar GirosPlus" ou "Importar CSV(s) → Agendamentos".</div>';
        var out = ['<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>Placa</th><th>Data Agenda</th><th>Etapa / Serviço</th><th>Filial / Cidade</th><th>Ordem</th><th>Registrado em</th><th>Situação</th></tr></thead><tbody>'];
        ags.slice(0, 300).forEach(function (ag) {
            out.push('<tr class="' + (ag.atrasado ? 'row-alerta' : '') + '">' +
                '<td><span class="pv-placa">' + esc(ag.placa) + '</span></td>' +
                '<td><b>' + esc(ag.agenda_br) + '</b></td>' +
                '<td>' + esc((ag.etapa_codigo ? ag.etapa_codigo + ' - ' : '') + ag.etapa_descricao) + '</td>' +
                '<td>' + esc(ag.filial_codigo + ' — ' + ag.cidade_nome) + '</td>' +
                '<td>' + esc(ag.ordem) + '</td>' +
                '<td>' + esc(ag.data_reg_br) + '</td>' +
                '<td>' + (ag.atrasado ? '<span class="pv-badge pv-b-red">⏰ Atrasado</span>' : '<span class="pv-badge pv-b-blue">📅 Programado</span>') + '</td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaBase(d) {
        var lista = d.vistorias || [];
        var q = (state.busca || '').toUpperCase().trim();
        var filt = lista.filter(function (v) {
            if (!q) return true;
            return (v.placa + ' ' + v.cidade_nome + ' ' + v.responsavel + ' ' + v.protheus + ' ' + v.nao_conformidades_raw).toUpperCase().indexOf(q) >= 0;
        });
        var out = [
            '<div class="pv-subtoolbar"><div style="font-size:0.78rem; color:#475569;">Exibindo <b>' + filt.length + '</b> vistorias tratadas no período</div>' +
            '<input type="text" class="pv-search-input" id="pvBuscaInput" value="' + esc(state.busca) + '" placeholder="🔎 Filtrar placa, responsável, Protheus..." /></div>',
            '<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>ID</th><th>Data/Hora</th><th>Filial / Cidade</th><th>Placa</th><th>Ordem</th><th>Resp.</th><th>Visto</th><th>Protheus</th><th>NCs</th><th>Observação</th></tr></thead><tbody>'
        ];
        filt.slice(0, 400).forEach(function (v) {
            out.push('<tr>' +
                '<td>' + esc(v.recno_id) + '</td>' +
                '<td>' + esc(v.data_br + ' ' + v.hora) + '</td>' +
                '<td>' + esc(v.filial_codigo + ' · ' + v.cidade_nome) + '</td>' +
                '<td><span class="pv-placa ' + (v.tem_problema ? 'pv-placa-prob' : '') + '">' + esc(v.placa) + '</span></td>' +
                '<td>' + esc(v.ordem) + '</td>' +
                '<td>' + esc(v.responsavel) + '</td>' +
                '<td>' + (v.visto === 'S' ? '<span class="pv-badge pv-b-green">S</span>' : '<span class="pv-badge pv-b-amber">NÃO</span>') + '</td>' +
                '<td>' + esc(v.protheus || '-') + '</td>' +
                '<td>' + (v.qtd_nc > 0 ? '<span class="pv-badge pv-b-red">' + v.qtd_nc + '</span>' : '0') + '</td>' +
                '<td style="max-width:260px; font-size:0.71rem; color:#475569;">' + esc(v.obsv_raw || '-') + '</td>' +
                '</tr>');
        });
        out.push('</tbody></table></div>');
        return out.join('');
    }

    function renderAbaLotes() {
        var lotes = (state.catalogo || {}).lotes || [];
        if (!lotes.length) return '<div class="pv-empty">Nenhum lote importado ainda.</div>';
        var out = ['<div class="pv-table-wrap"><table class="pv-table"><thead><tr><th>Data Importação</th><th>Origem</th><th>Arquivo / Descrição</th><th>Período</th><th>Lidos</th><th>Novos</th><th>Atualiz.</th><th>Ação</th></tr></thead><tbody>'];
        lotes.forEach(function (lt) {
            out.push('<tr>' +
                '<td>' + esc(lt.criado_em) + '</td>' +
                '<td><span class="pv-badge pv-b-blue">' + esc(lt.origem) + '</span></td>' +
                '<td>' + esc(lt.nome_arquivo) + '</td>' +
                '<td>' + esc((lt.data_min || '-') + ' a ' + (lt.data_max || '-')) + '</td>' +
                '<td><b>' + lt.qtd_lidos + '</b></td>' +
                '<td>' + lt.qtd_novos + '</td>' +
                '<td>' + lt.qtd_atualizados + '</td>' +
                '<td><button type="button" class="pv-btn pv-btn-danger" data-del-lote="' + esc(lt.id) + '">🗑 Excluir Lote</button></td>' +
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
            b.addEventListener('click', function () {
                abrirModalTratativa(this.getAttribute('data-trat-id'));
            });
        });
        document.querySelectorAll('[data-del-lote]').forEach(function (b) {
            b.addEventListener('click', async function () {
                var lid = this.getAttribute('data-del-lote');
                if (!confirm('Remover este lote e as vistorias vinculadas exclusivamente a ele?')) return;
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
            '    <option value="FALSO_POSITIVO">🔁 Falso Positivo / Erro Motorista</option>',
            '  </select></div>',
            '  <div class="pv-fgroup"><label>OS Interna / Protheus</label><input type="text" id="pvTratOs" value="' + esc(item.tratativa_os_interna || item.protheus || '') + '" /></div>',
            '</div>',
            '<div class="pv-fgroup" style="margin-bottom:10px;"><label>Responsável pela Tratativa</label><input type="text" id="pvTratResp" value="' + esc(item.tratativa_resp || '') + '" placeholder="Ex: Oficina / Carlos" /></div>',
            '<div class="pv-fgroup"><label>Observação Gerencial</label><textarea id="pvTratObs" rows="3" style="width:100%; padding:7px; border:1px solid #CBD5E1; border-radius:6px; font-family:inherit;">' + esc(item.tratativa_obs || '') + '</textarea></div>'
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
                var temBancoOutra = state.catalogo && state.catalogo.banco && state.catalogo.banco.total_vistorias > 0;
                if (cidMain && cidMain !== 'all') {
                    var alvoContrato = 'contrato:' + cidMain;
                    var temNaCidade = (state.catalogo && Array.isArray(state.catalogo.filiais)) &&
                        state.catalogo.filiais.some(function (f) { return f.contrato_id === cidMain && (f.qtd_banco || 0) > 0; });
                    if (temNaCidade || !temBancoOutra) {
                        var selEsc = $('pvSelectEscopo');
                        if (Array.from(selEsc.options).some(function (o) { return o.value === alvoContrato; })) {
                            state.escopo = alvoContrato;
                            selEsc.value = alvoContrato;
                        }
                    }
                }
            }
            await executarAnalise(false);
        } catch (err) {
            $('pvBody').innerHTML = '<div class="pv-empty" style="color:#B91C1C;">Erro ao abrir painel: ' + esc(err.message) + '</div>';
        }
    }

    function fechar() {
        state.aberto = false;
        var ov = $('pvOverlay');
        if (ov) ov.classList.remove('pv-open');
    }

    window.PainelVistorias = { abrir: abrir, fechar: fechar };

    document.addEventListener('DOMContentLoaded', function () {
        var btn = $('btnAbrirPainelVistorias');
        if (btn) {
            if (!window.__IS_ADMIN__) {
                btn.style.display = 'none';
            } else {
                btn.addEventListener('click', abrir);
            }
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
