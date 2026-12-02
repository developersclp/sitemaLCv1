window.APP_STATE = {
  files: { geral: null, diurno: null, noturno: null, planilha: null, mesAnterior: null, planilhaSys: null },
  logoFile: null,
  diretoria: [],
  cidades: [],
};

// =====================================================================
// 1. DECRYPT — AES-GCM + gzip & plain Leaflet-export decoder
// =====================================================================
const Decrypt = (() => {
  function extractScript(content) {
    const scripts = [...content.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    scripts.sort((a, b) => b.length - a.length);
    if (!scripts.length) throw new Error('Nenhuma tag <script> encontrada no arquivo.');
    return scripts[0];
  }
  function filterState(h, s) {
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < h.length; i += 2) {
      out[i / 2] = parseInt(h.substr(i, 2), 16) ^ s.charCodeAt((i / 2) % s.length);
    }
    let str = '';
    for (let i = 0; i < out.length; i++) str += String.fromCharCode(out[i]);
    return str;
  }
  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function findJsonValueEnd(s, start) {
    const c = s[start];
    if (c === '{' || c === '[') {
      const open = c, close = c === '{' ? '}' : ']';
      let depth = 0, inStr = false, isEsc = false;
      for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
          if (isEsc) isEsc = false;
          else if (ch === '\\') isEsc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === open) depth++;
        else if (ch === close) { depth--; if (depth === 0) return i + 1; }
      }
      throw new Error('Valor JSON não terminado (export incompleto ou corrompido).');
    } else if (c === '"') {
      let isEsc = false;
      for (let i = start + 1; i < s.length; i++) {
        const ch = s[i];
        if (isEsc) { isEsc = false; continue; }
        if (ch === '\\') { isEsc = true; continue; }
        if (ch === '"') return i + 1;
      }
      throw new Error('String JSON não terminada (export incompleto ou corrompido).');
    } else {
      let i = start;
      while (i < s.length && !/[;,\s]/.test(s[i])) i++;
      return i;
    }
  }

  function getWindowValue(script, name) {
    const m = new RegExp('window\\.' + esc(name) + '\\s*=\\s*').exec(script);
    if (!m) return undefined;
    const start = m.index + m[0].length;
    const end = findJsonValueEnd(script, start);
    return script.slice(start, end);
  }

  async function decodePlainExport(content) {
    const scripts = [...content.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    const dataScript = scripts.find(s => /window\.SEGMENTS\s*=\s*[{[]/.test(s) && s.includes('window.PASSAGE_B64'));
    if (!dataScript) throw new Error('Não encontrei os dados (window.SEGMENTS / window.PASSAGE_B64) neste arquivo.');

    const segmentsStr = getWindowValue(dataScript, 'SEGMENTS');
    if (!segmentsStr) throw new Error('Não encontrei window.SEGMENTS neste arquivo.');
    const sectorsStr = getWindowValue(dataScript, 'SECTORS');
    const filtersStr = getWindowValue(dataScript, 'FILTERS');
    const heatmapHistoryStr = getWindowValue(dataScript, 'HEATMAP_HISTORY');
    const overallStr = getWindowValue(dataScript, 'HEATMAP_OVERALL');
    const overallGpsStr = getWindowValue(dataScript, 'HEATMAP_OVERALL_GPS');
    const pontosStr = getWindowValue(dataScript, 'PONTOS_VICIADOS');
    const passageB64Str = getWindowValue(dataScript, 'PASSAGE_B64');

    const SEGMENTS = JSON.parse(segmentsStr);
    const SECTORS = sectorsStr ? JSON.parse(sectorsStr) : { type: 'FeatureCollection', features: [] };
    const FILTERS = filtersStr ? JSON.parse(filtersStr) : { byVehicle: [] };
    const HEATMAP_HISTORY = heatmapHistoryStr ? JSON.parse(heatmapHistoryStr) : { dates: [], pcts: [], pcts_gps: [] };
    const HEATMAP_OVERALL = overallStr !== undefined ? JSON.parse(overallStr) : 0;
    const HEATMAP_OVERALL_GPS = overallGpsStr !== undefined ? JSON.parse(overallGpsStr) : 0;
    const PONTOS_VICIADOS = pontosStr ? JSON.parse(pontosStr) : { type: 'FeatureCollection', features: [] };

    let PASSAGE_DATA = {};
    if (passageB64Str) {
      const b64 = JSON.parse(passageB64Str);
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      const buf = await new Response(stream).arrayBuffer();
      const text = new TextDecoder('utf-8').decode(buf);
      PASSAGE_DATA = JSON.parse(text);
    }

    return { SEGMENTS, SECTORS, FILTERS, HEATMAP_HISTORY, HEATMAP_OVERALL, HEATMAP_OVERALL_GPS, PONTOS_VICIADOS, PASSAGE_DATA };
  }

  async function decryptFile(content) {
    if (content.includes('window.PASSAGE_B64') && content.includes('window.SEGMENTS')) {
      return await decodePlainExport(content);
    }
    const js = extractScript(content);

    const epM = js.match(/var\s+(_\w+)\s*=\s*"([A-Za-z0-9+/=]{500,}?)"/);
    if (!epM) throw new Error('Não encontrei o payload criptografado neste arquivo. O export do painel pode estar em um formato diferente.');
    const ep = epM[2];

    const fsM = js.match(/function\s+(_\w+)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*\{[^}]*String\.fromCharCode\(parseInt/);
    if (!fsM) throw new Error('Não encontrei a função de decodificação da chave.');
    const fsName = fsM[1];
    const escRe = esc(fsName);
    const compRe = new RegExp(
      'function\\s+(_\\w+)\\s*\\(\\s*\\)\\s*\\{\\s*return\\s+' +
      escRe + '\\(([^)]*)\\)\\s*\\+\\s*' + escRe + '\\(([^)]*)\\)\\s*\\+\\s*' +
      escRe + '\\(([^)]*)\\)\\s*\\+\\s*' + escRe + '\\(([^)]*)\\)\\s*\\+\\s*' +
      escRe + '\\(([^)]*)\\)\\s*\\+\\s*' + escRe + '\\(([^)]*)\\)\\s*;\\s*\\}'
    );
    const compM = js.match(compRe);
    if (!compM) throw new Error('Não encontrei a função que monta a chave de decriptação.');
    const calls = [compM[2], compM[3], compM[4], compM[5], compM[6], compM[7]];

    const arraysNeeded = new Set();
    let drawVar = null;
    const parsedCalls = [];
    for (const c of calls) {
      const parts = c.split(',').map(p => p.trim());
      const am = parts[0].match(/(\w+)\[(\d+)\]/);
      parsedCalls.push([am[1], parseInt(am[2], 10)]);
      arraysNeeded.add(am[1]);
      drawVar = parts[1];
    }
    const arrValues = {};
    for (const arrName of arraysNeeded) {
      const am = js.match(new RegExp('var\\s+' + esc(arrName) + '\\s*=\\s*(\\[[^\\]]*\\])'));
      arrValues[arrName] = [...am[1].matchAll(/"([^"]*)"/g)].map(m => m[1]);
    }
    const dm = js.match(new RegExp('var\\s+' + esc(drawVar) + '\\s*=\\s*"([^"]+)"'));
    const drawOpts = dm[1];

    let keyStr = '';
    for (const [an, idx] of parsedCalls) keyStr += filterState(arrValues[an][idx], drawOpts);

    const keyBytes = Uint8Array.from(atob(keyStr), c => c.charCodeAt(0));
    const encBytes = Uint8Array.from(atob(ep), c => c.charCodeAt(0));
    const nonce = encBytes.slice(0, 12);
    const ctAndTag = encBytes.slice(12);

    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
    const decryptedBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, cryptoKey, ctAndTag);

    const ds = new DecompressionStream('gzip');
    const stream = new Blob([decryptedBuf]).stream().pipeThrough(ds);
    const decompressedBuf = await new Response(stream).arrayBuffer();
    const jsonText = new TextDecoder('utf-8').decode(decompressedBuf);
    return JSON.parse(jsonText);
  }

  return { decryptFile };
})();

// =====================================================================
// 2. ANALYZE — spatial & temporal KPI engine
// =====================================================================
const Analyze = (() => {
  function haversineKm(lon1, lat1, lon2, lat2) {
    const R = 6371.0088;
    const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    const dphi = (lat2 - lat1) * Math.PI / 180, dlmb = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dlmb / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function segLengthKm(feat) {
    const p = feat && feat.properties;
    const coords = feat && feat.geometry && feat.geometry.coordinates;
    if (p && typeof p.len_m === 'number' && (!coords || coords.length < 2)) {
      return p.len_m / 1000.0;
    }
    if (!coords || coords.length < 2) return 0;
    let total = 0;
    for (let i = 0; i < coords.length - 1; i++) total += haversineKm(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
    return total;
  }
  function modeTotalDays(feats) {
    const counts = {};
    for (const f of feats) {
      const td = f.properties.total_days;
      if (td === undefined || td === null) continue;
      counts[td] = (counts[td] || 0) + 1;
    }
    let best = null, bestN = -1;
    for (const k in counts) if (counts[k] > bestN) { bestN = counts[k]; best = Number(k); }
    return best;
  }
  function passageDateRange(passageData) {
    let minIso = null, maxIso = null;
    for (const k in (passageData || {})) {
      for (const e of passageData[k]) {
        for (const arr of [e.f, e.l]) {
          if (!arr || !arr[0]) continue;
          const parts = arr[0].split('/');
          if (parts.length !== 3) continue;
          const iso = `${parts[2]}-${parts[1]}-${parts[0]}`;
          if (!minIso || iso < minIso) minIso = iso;
          if (!maxIso || iso > maxIso) maxIso = iso;
        }
      }
    }
    return minIso ? [minIso, maxIso] : null;
  }

  function mergeDiurnoNoturno(diurnoRaw, noturnoRaw) {
    const dSegs = (diurnoRaw.SEGMENTS && diurnoRaw.SEGMENTS.features) || [];
    const nSegs = (noturnoRaw.SEGMENTS && noturnoRaw.SEGMENTS.features) || [];
    const segments = dSegs.concat(nSegs);

    const sectorMap = new Map();
    const allSectorFeats = [
      ...((diurnoRaw.SECTORS && diurnoRaw.SECTORS.features) || []),
      ...((noturnoRaw.SECTORS && noturnoRaw.SECTORS.features) || []),
    ];
    for (const f of allSectorFeats) {
      const key = f.properties && f.properties.name;
      if (key === undefined || !sectorMap.has(key)) sectorMap.set(key, f);
    }
    const sectors = { type: 'FeatureCollection', features: [...sectorMap.values()] };

    const vehMap = new Map();
    const allVeh = [
      ...(((diurnoRaw.FILTERS || {}).byVehicle) || []),
      ...(((noturnoRaw.FILTERS || {}).byVehicle) || []),
    ];
    for (const v of allVeh) if (!vehMap.has(v.value)) vehMap.set(v.value, v);
    const filters = { byVehicle: [...vehMap.values()] };

    const passageData = {};
    for (const raw of [diurnoRaw, noturnoRaw]) {
      const pd = raw.PASSAGE_DATA || {};
      for (const fid in pd) passageData[fid] = (passageData[fid] || []).concat(pd[fid]);
    }

    const pvFeats = [];
    for (const raw of [diurnoRaw, noturnoRaw]) {
      if (raw.PONTOS_VICIADOS && raw.PONTOS_VICIADOS.features) pvFeats.push(...raw.PONTOS_VICIADOS.features);
    }
    const pontosViciados = { type: 'FeatureCollection', features: pvFeats };

    const kmOf = raw => ((raw.SEGMENTS && raw.SEGMENTS.features) || []).reduce((s, f) => s + segLengthKm(f), 0);
    const kmD = kmOf(diurnoRaw), kmN = kmOf(noturnoRaw);
    function blend(a, b) {
      const wA = (a === undefined || a === null) ? 0 : kmD;
      const wB = (b === undefined || b === null) ? 0 : kmN;
      const wSum = wA + wB;
      if (wSum <= 0) return 0;
      return (((a || 0) * wA) + ((b || 0) * wB)) / wSum;
    }

    const overall = blend(diurnoRaw.HEATMAP_OVERALL, noturnoRaw.HEATMAP_OVERALL);
    const overallGps = blend(diurnoRaw.HEATMAP_OVERALL_GPS, noturnoRaw.HEATMAP_OVERALL_GPS);

    const dHH = diurnoRaw.HEATMAP_HISTORY || {}, nHH = noturnoRaw.HEATMAP_HISTORY || {};
    const dDates = dHH.dates || [], dPcts = dHH.pcts || [], dPctsGps = dHH.pcts_gps || [];
    const nDates = nHH.dates || [], nPcts = nHH.pcts || [], nPctsGps = nHH.pcts_gps || [];
    const dIdx = {}; dDates.forEach((dt, i) => dIdx[dt] = i);
    const nIdx = {}; nDates.forEach((dt, i) => nIdx[dt] = i);
    const allDates = [...new Set([...dDates, ...nDates])].sort();
    const pcts = [], pctsGps = [];
    for (const dt of allDates) {
      const di = dIdx[dt], ni = nIdx[dt];
      pcts.push(blend(di !== undefined ? dPcts[di] : undefined, ni !== undefined ? nPcts[ni] : undefined));
      pctsGps.push(blend(di !== undefined ? dPctsGps[di] : undefined, ni !== undefined ? nPctsGps[ni] : undefined));
    }
    const heatmapHistory = {
      dates: allDates, pcts, pcts_gps: pctsGps,
      period_from: dHH.period_from || nHH.period_from, period_to: dHH.period_to || nHH.period_to
    };

    return {
      SEGMENTS: { type: 'FeatureCollection', features: segments },
      SECTORS: sectors,
      FILTERS: filters,
      PASSAGE_DATA: passageData,
      PONTOS_VICIADOS: pontosViciados,
      HEATMAP_HISTORY: heatmapHistory,
      HEATMAP_OVERALL: overall,
      HEATMAP_OVERALL_GPS: overallGps,
    };
  }

  function isSundayOnlySchedule(sch) {
    if (sch === undefined || sch === null) return false;
    const tokens = String(sch).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
      .split(/[\s,;/]+/).filter(t => t && t !== 'E');
    return tokens.length > 0 && tokens.every(t => t.startsWith('DOM'));
  }
  function hasSundayInSchedule(sch) {
    return /\bDOM/.test(String(sch || '').toUpperCase());
  }
  function isSundayIso(iso) { return new Date(iso + 'T00:00:00').getDay() === 0; }

  function removeSundayRoutes(raw) {
    const info = { removedSegs: 0, removedSectors: 0, mixedSegs: 0, removedDays: 0 };
    const feats = (raw.SEGMENTS && raw.SEGMENTS.features) || [];
    const keep = [], removedFids = new Set();
    const sectorsKept = new Set(), sectorsRemoved = new Set();
    for (const f of feats) {
      const p = f.properties || {};
      if (isSundayOnlySchedule(p.schedule)) {
        info.removedSegs++;
        removedFids.add(String(p.fid));
        sectorsRemoved.add(p.sector);
      } else {
        if (hasSundayInSchedule(p.schedule)) info.mixedSegs++;
        keep.push(f);
        sectorsKept.add(p.sector);
      }
    }
    if (info.removedSegs) {
      raw.SEGMENTS = Object.assign({}, raw.SEGMENTS, { features: keep });
      const onlySunday = new Set([...sectorsRemoved].filter(s => !sectorsKept.has(s)));
      info.removedSectors = onlySunday.size;
      if (raw.SECTORS && raw.SECTORS.features && onlySunday.size) {
        raw.SECTORS = Object.assign({}, raw.SECTORS, {
          features: raw.SECTORS.features.filter(sf => !onlySunday.has(sf.properties && sf.properties.name))
        });
      }
      if (raw.PASSAGE_DATA) {
        const pd = {};
        for (const k in raw.PASSAGE_DATA) if (!removedFids.has(String(k))) pd[k] = raw.PASSAGE_DATA[k];
        raw.PASSAGE_DATA = pd;
      }
    }
    const hh = raw.HEATMAP_HISTORY;
    if (hh && hh.dates && hh.dates.length) {
      const idx = hh.dates.map((d, i) => i).filter(i => !isSundayIso(hh.dates[i]));
      info.removedDays = hh.dates.length - idx.length;
      if (info.removedDays) {
        raw.HEATMAP_HISTORY = Object.assign({}, hh, {
          dates: idx.map(i => hh.dates[i]),
          pcts: idx.map(i => (hh.pcts || [])[i]),
          pcts_gps: hh.pcts_gps ? idx.map(i => hh.pcts_gps[i]) : hh.pcts_gps,
        });
      }
    }
    raw._sundayInfo = info;
    return raw;
  }

  function monSatDays(isoFrom, isoTo) {
    let n = 0;
    const d = new Date(isoFrom + 'T00:00:00'), end = new Date(isoTo + 'T00:00:00');
    for (; d <= end; d.setDate(d.getDate() + 1)) if (d.getDay() !== 0) n++;
    return n;
  }

  function periodOverall(feats) {
    let num = 0, numGps = 0, den = 0, ok = false;
    for (const f of feats) {
      const p = f.properties || {};
      if (p.is_manual || p.classification === 'manual') continue;
      const td = p.total_days;
      if (typeof td !== 'number' || td <= 0 || typeof p.missed !== 'number') continue;
      const L = (typeof p.len_m === 'number') ? p.len_m : segLengthKm(f) * 1000;
      const missGps = (typeof p.missed_gps === 'number') ? p.missed_gps : p.missed;
      num += (td - p.missed) * L;
      numGps += (td - missGps) * L;
      den += td * L;
      ok = true;
    }
    return (ok && den > 0) ? { seg: 100 * num / den, gps: 100 * numGps / den } : null;
  }

  function dailyAverage(dates, pcts) {
    let sum = 0, cnt = 0;
    (pcts || []).forEach((v, i) => {
      if (typeof v !== 'number') return;
      if (dates && dates[i] && isSundayIso(dates[i])) return;
      sum += v; cnt++;
    });
    return cnt > 0 ? sum / cnt : null;
  }

  function analyze(d) {
    const feats = (d.SEGMENTS && d.SEGMENTS.features) || [];
    const n = feats.length;
    const totalKm = feats.reduce((s, f) => s + segLengthKm(f), 0);
    const never = feats.filter(f => f.properties && f.properties.flag_never);
    const once = feats.filter(f => f.properties && f.properties.flag_once);
    const nNever = never.length, nOnce = once.length;
    const pctNever = n > 0 ? 100 * nNever / n : 0;
    const pctOnce = n > 0 ? 100 * nOnce / n : 0;
    const vehicles = ((d.FILTERS && d.FILTERS.byVehicle) || []).filter(v => v.value !== 'all').map(v => v.value);
    const nVehicles = vehicles.length;
    const nSectors = new Set(feats.map(f => f.properties.sector)).size;
    const hh = d.HEATMAP_HISTORY || {};
    const dates = hh.dates || [], pcts = hh.pcts || [], pctsGps = hh.pcts_gps || [];
    const hasDaily = dates.length > 0;
    let nDays = dates.length;
    let fallbackPeriod = null;
    if (!hasDaily) {
      nDays = modeTotalDays(feats) || 0;
      fallbackPeriod = passageDateRange(d.PASSAGE_DATA || {});
    }
    const periodRange = (hh.period_from && hh.period_to) ? [hh.period_from, hh.period_to] : null;
    if (periodRange) nDays = monSatDays(periodRange[0], periodRange[1]);
    const segLen = {}, secPctsum = {}, secCount = {}, catLen = {};
    let neverKm = 0;
    for (const f of feats) {
      const p = f.properties, s = p.sector, L = segLengthKm(f);
      segLen[s] = (segLen[s] || 0) + L;
      secPctsum[s] = (secPctsum[s] || 0) + (p.pct || 0) * L;
      secCount[s] = (secCount[s] || 0) + 1;
      const rawCat = p.category || '';
      const cat = rawCat.startsWith('manual_') ? rawCat.slice(7) : rawCat;
      catLen[cat] = (catLen[cat] || 0) + L;
      if (p.flag_never) neverKm += L;
    }
    const secAvg = {};
    for (const s in segLen) secAvg[s] = segLen[s] > 0 ? secPctsum[s] / segLen[s] : 0;
    const pontosViciados = (d.PONTOS_VICIADOS && d.PONTOS_VICIADOS.features) ? d.PONTOS_VICIADOS.features.length : 0;

    const neverBySector = {};
    for (const f of never) neverBySector[f.properties.sector] = (neverBySector[f.properties.sector] || 0) + 1;
    const neverSectorsSorted = Object.entries(neverBySector).sort((a, b) => b[1] - a[1]);

    const period = periodOverall(feats);
    const dailyAvg = dailyAverage(dates, pcts);
    const overallRaw = dailyAvg !== null ? dailyAvg
      : (period ? period.seg : (d.HEATMAP_OVERALL || 0) * 100);
    const overallGpsVal = period ? period.gps : (d.HEATMAP_OVERALL_GPS || 0) * 100;
    return {
      overall: overallRaw, overallGps: overallGpsVal, overallSeg: overallRaw,
      periodSeg: period ? period.seg : null,
      nSegments: n, totalKm, nNever, pctNever, nOnce, pctOnce,
      nVehicles, vehicles, nSectors, nDays, dates, pcts, pctsGps, hasDaily, fallbackPeriod, periodRange,
      secAvg, secLen: segLen, secCount, pontosViciados,
      neverSectorsSorted, catLen, neverKm, feats,
    };
  }

  function worstStreets(feats, limit = 12) {
    const groups = {};
    for (const f of feats) {
      const p = f.properties;
      const name = p.street_name;
      if (!name || name === 'nan' || name === 'Sem nome') continue;
      const L = segLengthKm(f);
      let grp = groups[name];
      if (!grp) { grp = { name, kmSum: 0, pctWeightedSum: 0, sectorCount: {} }; groups[name] = grp; }
      grp.kmSum += L;
      grp.pctWeightedSum += (p.pct || 0) * L;
      grp.sectorCount[p.sector] = (grp.sectorCount[p.sector] || 0) + 1;
    }
    const rows = Object.values(groups).map(g => {
      const pct = g.kmSum > 0 ? g.pctWeightedSum / g.kmSum : 0;
      const sector = Object.entries(g.sectorCount).sort((a, b) => b[1] - a[1])[0][0];
      return { name: g.name, sector, km: g.kmSum, pct };
    }).sort((a, b) => a.pct - b.pct);
    return rows.slice(0, limit);
  }

  return { analyze, segLengthKm, haversineKm, mergeDiurnoNoturno, worstStreets, removeSundayRoutes, monSatDays, dailyAverage, isSundayIso };
})();

// =====================================================================
// 3. MAPS — Canvas rasterization & SVG sector/segment maps
// =====================================================================
const Maps = (() => {
  const CAT_COLOR = { '80-100': '#00cc00', '60-80': '#e6c400', '40-60': '#ffa500', '20-40': '#ff0000', '0-20': '#4b0000' };
  const ORDER = ['80-100', '60-80', '40-60', '20-40', '0-20'];
  function baseCategory(cat) { return (cat || '').startsWith('manual_') ? cat.slice(7) : (cat || ''); }

  function allCoordsBounds(geoms) {
    let minlon = 1e18, minlat = 1e18, maxlon = -1e18, maxlat = -1e18;
    function walk(coords, depth) {
      if (!Array.isArray(coords)) return;
      if (depth === 1) {
        for (const pt of coords) {
          if (!Array.isArray(pt) || pt.length < 2) continue;
          const lon = pt[0], lat = pt[1];
          if (lon < minlon) minlon = lon; if (lon > maxlon) maxlon = lon;
          if (lat < minlat) minlat = lat; if (lat > maxlat) maxlat = lat;
        }
      } else { for (const c of coords) walk(c, depth - 1); }
    }
    for (const g of geoms) {
      if (!g || !g.coordinates) continue;
      const t = g.type;
      if (t === 'LineString') walk(g.coordinates, 1);
      else if (t === 'Polygon') walk(g.coordinates, 2);
      else if (t === 'MultiLineString') walk(g.coordinates, 2);
      else if (t === 'MultiPolygon') walk(g.coordinates, 3);
    }
    if (minlon === 1e18) return [-35.0, -8.5, -34.8, -8.0];
    return [minlon, minlat, maxlon, maxlat];
  }

  class Projector {
    constructor(minlon, minlat, maxlon, maxlat, width, height, pad = 10) {
      this.minlon = minlon; this.minlat = minlat;
      const clat = (minlat + maxlat) / 2 * Math.PI / 180;
      this.coslat = Math.cos(clat);
      const dx = (maxlon - minlon) * this.coslat, dy = (maxlat - minlat);
      const availW = width - 2 * pad, availH = height - 2 * pad;
      const scale = Math.min(dx > 0 ? availW / dx : 1, dy > 0 ? availH / dy : 1);
      this.scale = scale; this.pad = pad; this.width = width; this.height = height;
      const usedW = dx * scale, usedH = dy * scale;
      this.offx = pad + (availW - usedW) / 2;
      this.offy = pad + (availH - usedH) / 2;
    }
    proj(lon, lat) {
      const x = (lon - this.minlon) * this.coslat * this.scale + this.offx;
      const y = this.height - ((lat - this.minlat) * this.scale + this.offy);
      return [x, y];
    }
  }

  function renderSegmentsToDataURL(feats, W, H, pad, opts = {}) {
    const valid = (feats || []).filter(f => f && f.geometry && f.geometry.coordinates && f.geometry.coordinates.length >= 2);
    const ss = opts.supersample || 2;
    const cw = W * ss, ch = H * ss;
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#eff3f2';
    ctx.fillRect(0, 0, cw, ch);
    if (!valid.length) return canvas.toDataURL('image/jpeg', 0.9);

    const geoms = valid.map(f => f.geometry);
    const [minlon, minlat, maxlon, maxlat] = allCoordsBounds(geoms);
    const proj = new Projector(minlon, minlat, maxlon, maxlat, cw, ch, pad * ss);
    ctx.lineCap = 'round';
    ctx.lineWidth = (opts.width || 1.3) * ss;
    for (const f of valid) {
      const cat = baseCategory(f.properties.category);
      if (!(cat in CAT_COLOR)) continue;
      ctx.strokeStyle = CAT_COLOR[cat];
      const coords = f.geometry.coordinates;
      ctx.beginPath();
      coords.forEach(([lon, lat], i) => {
        const [x, y] = proj.proj(lon, lat);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    return canvas.toDataURL('image/jpeg', 0.9);
  }

  function renderTurnosSegmentsToDataURL(feats, diurnoCodes, noturnoCodes, W = 900, H = 420, pad = 14) {
    const valid = (feats || []).filter(f => f && f.geometry && f.geometry.coordinates && f.geometry.coordinates.length >= 2);
    const ss = 2;
    const cw = W * ss, ch = H * ss;
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f8f9f7';
    ctx.fillRect(0, 0, cw, ch);
    if (!valid.length) return canvas.toDataURL('image/jpeg', 0.9);

    const [minlon, minlat, maxlon, maxlat] = allCoordsBounds(valid.map(f => f.geometry));
    const proj = new Projector(minlon, minlat, maxlon, maxlat, cw, ch, pad * ss);
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.4 * ss;
    const DIURNO = '#e08a1e', NOTURNO = '#4c5fe0';
    for (const f of valid) {
      const sec = f.properties && f.properties.sector;
      let color = '#9aa19b';
      if (noturnoCodes.has(sec)) color = NOTURNO;
      else if (diurnoCodes.has(sec)) color = DIURNO;
      ctx.strokeStyle = color;
      const coords = f.geometry.coordinates;
      ctx.beginPath();
      coords.forEach(([lon, lat], i) => {
        const [x, y] = proj.proj(lon, lat);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    return canvas.toDataURL('image/jpeg', 0.9);
  }

  function polygonPathPoints(coords, proj) {
    return coords.map(ring => ring.map(([lon, lat]) => proj.proj(lon, lat)));
  }

  function buildTurnosSvg(geralSectorFeats, diurnoCodes, noturnoCodes, W = 900, H = 480, pad = 16) {
    const geoms = geralSectorFeats.map(f => f.geometry);
    const [minlon, minlat, maxlon, maxlat] = allCoordsBounds(geoms);
    const proj = new Projector(minlon, minlat, maxlon, maxlat, W, H, pad);
    const DIURNO = '#e08a1e', NOTURNO = '#4c5fe0';
    const parts = [`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="display:block; width:100%; height:100%;">`];
    for (const f of geralSectorFeats) {
      const name = f.properties.name;
      let color = '#8b9189';
      if (noturnoCodes.has(name)) color = NOTURNO;
      else if (diurnoCodes.has(name)) color = DIURNO;
      const geom = f.geometry;
      const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
      for (const poly of polys) {
        const rings = polygonPathPoints(poly, proj);
        const d = rings.map(pts => 'M ' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' L ') + ' Z').join(' ');
        parts.push(`<path d="${d}" fill="${color}" fill-opacity="0.5" stroke="${color}" stroke-width="1.1"/>`);
      }
    }
    parts.push('</svg>');
    return parts.join('\n');
  }

  return { CAT_COLOR, ORDER, baseCategory, allCoordsBounds, Projector, renderSegmentsToDataURL, renderTurnosSegmentsToDataURL, buildTurnosSvg };
})();

// =====================================================================
// 4. CHARTS — SVG chart generators
// =====================================================================
const Charts = (() => {
  function fmtnum(x, dec = 1) { return x.toFixed(dec).replace('.', ','); }
  const WD_NAMES = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo'];

  function dailyBarsSvg(dates, pcts) {
    const n = dates.length;
    if (!n) return '';
    const W = 726, H = 210, left = 8, right = 692, top = 12, plotbottom = 150;
    const yOf = pct => top + (100 - pct) / 100 * (plotbottom - top);
    const barW = Math.min(16.3, Math.max(6, (right - left) / Math.max(n, 1) * 0.72));
    const gap = n > 1 ? (right - left - n * barW) / (n - 1) : 0;
    const step = barW + gap;
    const lowest5 = [...Array(n).keys()].sort((a, b) => pcts[a] - pcts[b]).slice(0, 5);
    const lowest5Set = new Set(lowest5);
    const parts = [`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="display:block; width:100%; height:auto;">`];
    parts.push(`<line x1="${left}" y1="${top}" x2="${right}" y2="${top}" stroke="#eceae0" stroke-width="1"/>`);
    const midY = top + (plotbottom - top) * 0.5;
    parts.push(`<line x1="${left}" y1="${midY.toFixed(1)}" x2="${right}" y2="${midY.toFixed(1)}" stroke="#eceae0" stroke-width="1"/>`);
    parts.push(`<line x1="${left}" y1="${plotbottom}" x2="${right}" y2="${plotbottom}" stroke="#c9c5b6" stroke-width="1"/>`);
    parts.push(`<text x="${right + 30}" y="${top + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">100%</text>`);
    parts.push(`<text x="${right + 30}" y="${(midY + 3).toFixed(1)}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">50%</text>`);
    parts.push(`<text x="${right + 30}" y="${plotbottom + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">0%</text>`);
    const barInfo = [];
    dates.forEach((ds, i) => {
      const p = pcts[i];
      const x = left + i * step, y = yOf(p), h = plotbottom - y;
      const color = lowest5Set.has(i) ? '#c1432b' : '#1f7a4d';
      parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${color}"/>`);
      barInfo.push([x, y, ds, p, color]);
    });
    for (const i of lowest5) {
      const [x, y, ds, p, color] = barInfo[i];
      const cx = x + barW / 2;
      parts.push(`<text x="${cx.toFixed(1)}" y="${(y - 5).toFixed(1)}" font-size="8.5" font-weight="700" fill="${color}" text-anchor="middle" font-family="IBM Plex Mono, monospace">${fmtnum(p)}</text>`);
    }
    parts.push('<g font-size="7.2" fill="#8b9189" font-family="Public Sans, sans-serif">');
    dates.forEach((ds, i) => {
      const x = left + i * step + barW / 2;
      const dt = new Date(ds + 'T00:00:00');
      const label = String(dt.getDate()).padStart(2, '0') + '/' + String(dt.getMonth() + 1).padStart(2, '0');
      parts.push(`<text x="${x.toFixed(1)}" y="163" text-anchor="end" transform="rotate(-58 ${x.toFixed(1)} 163)">${label}</text>`);
    });
    parts.push('</g></svg>');
    return parts.join('\n');
  }

  function weekdayAvg(dates, pcts) {
    const wdSum = {}, wdN = {};
    dates.forEach((ds, i) => {
      const dt = new Date(ds + 'T00:00:00');
      let wd = dt.getDay() - 1; if (wd < 0) wd = 6;
      wdSum[wd] = (wdSum[wd] || 0) + pcts[i]; wdN[wd] = (wdN[wd] || 0) + 1;
    });
    const wdAvg = {};
    for (let i = 0; i < 7; i++) wdAvg[i] = wdN[i] ? wdSum[i] / wdN[i] : null;
    return wdAvg;
  }

  function weekdaySvg(wdAvg) {
    const W2 = 700, H2 = 190, left2 = 10, right2 = 690, top2 = 12, base2 = 150;
    const y2Of = pct => top2 + (100 - pct) / 100 * (base2 - top2);
    const present = [...Array(7).keys()].filter(i => wdAvg[i] !== null);
    const bestWd = present.length ? present.reduce((b, i) => wdAvg[i] > wdAvg[b] ? i : b, present[0]) : 0;
    const worstWd = present.length ? present.reduce((w, i) => wdAvg[i] < wdAvg[w] ? i : w, present[0]) : 0;
    const colW = (right2 - left2) / 7, barW2 = 56.3;
    const parts = [`<svg viewBox="0 0 ${W2} ${H2}" width="${W2}" height="${H2}" style="display:block; width:100%; height:auto;">`];
    parts.push(`<line x1="${left2}" y1="${top2}" x2="${right2}" y2="${top2}" stroke="#eceae0" stroke-width="1"/>`);
    const mid2 = top2 + (base2 - top2) * 0.5;
    parts.push(`<line x1="${left2}" y1="${mid2.toFixed(1)}" x2="${right2}" y2="${mid2.toFixed(1)}" stroke="#eceae0" stroke-width="1"/>`);
    parts.push(`<line x1="${left2}" y1="${base2}" x2="${right2}" y2="${base2}" stroke="#c9c5b6" stroke-width="1"/>`);
    parts.push(`<text x="${right2 + 4}" y="${top2 + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">100%</text>`);
    parts.push(`<text x="${right2 + 4}" y="${(mid2 + 3).toFixed(1)}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">50%</text>`);
    parts.push(`<text x="${right2 + 4}" y="${base2 + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">0%</text>`);
    for (let i = 0; i < 7; i++) {
      const cx = left2 + colW * i + colW / 2, bx = cx - barW2 / 2;
      if (wdAvg[i] === null) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${top2}" width="${barW2}" height="${base2 - top2}" rx="3" fill="none" stroke="#c9c5b6" stroke-width="1.4" stroke-dasharray="4 3"/>`);
        parts.push(`<text x="${cx.toFixed(1)}" y="${(mid2 - 3).toFixed(1)}" font-size="9.5" font-weight="600" fill="#8b9189" text-anchor="middle">sem</text>`);
        parts.push(`<text x="${cx.toFixed(1)}" y="${(mid2 + 9).toFixed(1)}" font-size="9.5" font-weight="600" fill="#8b9189" text-anchor="middle">coleta</text>`);
      } else {
        const v = wdAvg[i], y = y2Of(v), h = base2 - y;
        let color = '#4f8f6d';
        if (i === worstWd) color = '#c1432b'; else if (i === bestWd) color = '#1f7a4d';
        parts.push(`<rect x="${bx.toFixed(1)}" y="${y.toFixed(1)}" width="${barW2}" height="${h.toFixed(1)}" rx="3" fill="${color}"/>`);
        parts.push(`<text x="${cx.toFixed(1)}" y="${(y - 7).toFixed(1)}" font-size="10.5" font-weight="700" fill="${color}" text-anchor="middle" font-family="IBM Plex Mono, monospace">${fmtnum(v)}%</text>`);
      }
      parts.push(`<text x="${cx.toFixed(1)}" y="168" font-size="10.5" fill="#3d443f" text-anchor="middle" font-weight="600">${WD_NAMES[i]}</text>`);
    }
    parts.push('</svg>');
    return { svg: parts.join('\n'), bestWd, worstWd };
  }

  function labelPos(x, y, preferAbove, top3, base3, left3, right3, margin = 16) {
    let va;
    if (preferAbove && y - margin < top3) va = 'below';
    else if (!preferAbove && y + margin > base3) va = 'above';
    else va = preferAbove ? 'above' : 'below';
    const ly = va === 'above' ? y - 8 : y + 14;
    if (x - 24 < left3) return [x + 8, ly, 'start'];
    if (x + 24 > right3) return [x - 8, ly, 'end'];
    return [x, ly, 'middle'];
  }

  function trendSvg(dates, pcts) {
    const n = dates.length;
    if (!n) return { svg: '', avgSeries: 0, bestI: 0, worstI: 0 };
    const W3 = 700, H3 = 172, left3 = 6, right3 = 694, top3 = 10, base3 = 160;
    const VMAX = 100, VMIN = Math.max(0, Math.floor(Math.min(...pcts) / 10) * 10 - 10);
    const y3Of = pct => top3 + (VMAX - pct) / Math.max(1, VMAX - VMIN) * (base3 - top3);
    const step3 = n > 1 ? (right3 - left3) / (n - 1) : 0;
    const pts = dates.map((ds, i) => [left3 + i * step3, y3Of(pcts[i])]);
    const avgSeries = pcts.reduce((a, b) => a + b, 0) / n;
    const parts = [`<svg viewBox="0 0 ${W3} ${H3}" width="${W3}" height="${H3}" style="display:block; width:100%; height:auto;">`];
    parts.push(`<line x1="${left3}" y1="${top3}" x2="${right3}" y2="${top3}" stroke="#eceae0" stroke-width="1"/>`);
    const midy3 = top3 + (base3 - top3) * 0.5;
    parts.push(`<line x1="${left3}" y1="${midy3.toFixed(1)}" x2="${right3}" y2="${midy3.toFixed(1)}" stroke="#eceae0" stroke-width="1"/>`);
    parts.push(`<line x1="${left3}" y1="${base3}" x2="${right3}" y2="${base3}" stroke="#c9c5b6" stroke-width="1"/>`);
    parts.push(`<text x="${right3 + 4}" y="${top3 + 3}" font-size="9.5" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">${VMAX}%</text>`);
    parts.push(`<text x="${right3 + 4}" y="${(midy3 + 3).toFixed(1)}" font-size="9.5" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">${Math.floor((VMAX + VMIN) / 2)}%</text>`);
    parts.push(`<text x="${right3 + 4}" y="${base3 + 3}" font-size="9.5" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">${VMIN}%</text>`);
    const polyPts = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const fillPts = `${left3},${base3} ${polyPts} ${(n > 1 ? right3 : left3).toFixed(1)},${base3}`;
    parts.push(`<polygon points="${fillPts}" fill="#1f7a4d" opacity="0.10"/>`);
    parts.push(`<polyline points="${polyPts}" fill="none" stroke="#1f7a4d" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round"/>`);
    let bestI = 0, worstI = 0;
    pcts.forEach((p, i) => { if (p > pcts[bestI]) bestI = i; if (p < pcts[worstI]) worstI = i; });
    const [bx, by] = pts[bestI], [wx, wy] = pts[worstI];
    const [blx, bly, banchor] = labelPos(bx, by, true, top3, base3, left3, right3);
    const [wlx, wly, wanchor] = labelPos(wx, wy, false, top3, base3, left3, right3);
    parts.push(`<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="4" fill="#1f7a4d"/>`);
    parts.push(`<text x="${blx.toFixed(1)}" y="${bly.toFixed(1)}" font-size="10" fill="#1f7a4d" font-weight="700" text-anchor="${banchor}" font-family="IBM Plex Mono, monospace">${fmtnum(pcts[bestI])}%</text>`);
    parts.push(`<circle cx="${wx.toFixed(1)}" cy="${wy.toFixed(1)}" r="4" fill="#c1432b"/>`);
    parts.push(`<text x="${wlx.toFixed(1)}" y="${wly.toFixed(1)}" font-size="10" fill="#c1432b" font-weight="700" text-anchor="${wanchor}" font-family="IBM Plex Mono, monospace">${fmtnum(pcts[worstI])}%</text>`);
    const dtW = new Date(dates[worstI] + 'T00:00:00');
    const wdt = String(dtW.getDate()).padStart(2, '0') + '/' + String(dtW.getMonth() + 1).padStart(2, '0');
    parts.push(`<text x="${wx.toFixed(1)}" y="171" font-size="9" fill="#8b9189" text-anchor="middle">${wdt}</text>`);
    const dt0 = new Date(dates[0] + 'T00:00:00');
    const d0 = String(dt0.getDate()).padStart(2, '0') + '/' + String(dt0.getMonth() + 1).padStart(2, '0');
    parts.push(`<text x="${left3}" y="171" font-size="9" fill="#8b9189" text-anchor="start">${d0}</text>`);
    parts.push('</svg>');
    return { svg: parts.join('\n'), avgSeries, bestI, worstI };
  }

  function projectMonthEnd(g) {
    const range = g.periodRange || (g.dates && g.dates.length ? [g.dates[0], g.dates[g.dates.length - 1]] : null);
    if (!range) return null;
    const d0 = new Date(range[0] + 'T00:00:00'), dEnd = new Date(range[1] + 'T00:00:00');
    const year = d0.getFullYear(), month = d0.getMonth();
    const totalDaysInMonth = new Date(year, month + 1, 0).getDate();
    let opDaysInMonth = 0, remainingDays = 0;
    for (let day = 1; day <= totalDaysInMonth; day++) {
      const dt = new Date(year, month, day);
      if (dt.getDay() === 0) continue;
      opDaysInMonth++;
      if (dt > dEnd) remainingDays++;
    }
    const daysSoFar = opDaysInMonth - remainingDays;
    const currentAvg = g.overall;

    let slope = 0;
    const pcts = g.pcts || [], n = pcts.length;
    if (n >= 2) {
      const xMean = (n + 1) / 2, yMean = pcts.reduce((a, b) => a + b, 0) / n;
      let num = 0, den = 0;
      for (let i = 0; i < n; i++) { num += (i + 1 - xMean) * (pcts[i] - yMean); den += (i + 1 - xMean) ** 2; }
      slope = den !== 0 ? num / den : 0;
    }

    const projectedAvg = opDaysInMonth > 0
      ? (currentAvg * daysSoFar + currentAvg * remainingDays) / opDaysInMonth
      : currentAvg;
    return {
      projectedAvg, currentAvg, opDaysInMonth, totalDaysInMonth, daysSoFar, remainingDays, slope,
      daysWithData: (g.dates || []).length,
      method: remainingDays === 0 ? 'periodo-completo' : 'manter-media'
    };
  }

  const MONTH_SHORT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

  function monthlyBarsSvg(monthsData, currentMonthIdx) {
    const W = 700, H = 198, left = 8, right = 692, top = 14, base = 152;
    const yOf = pct => top + (100 - pct) / 100 * (base - top);
    const present = [...Array(12).keys()].filter(i => monthsData[i] != null);
    const bestI = present.length ? present.reduce((b, i) => monthsData[i] > monthsData[b] ? i : b, present[0]) : -1;
    const worstI = present.length ? present.reduce((w, i) => monthsData[i] < monthsData[w] ? i : w, present[0]) : -1;
    const colW = (right - left) / 12, barW = 34;
    const parts = [`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="display:block; width:100%; height:auto;">`];
    parts.push(`<line x1="${left}" y1="${top}" x2="${right}" y2="${top}" stroke="#eceae0" stroke-width="1"/>`);
    const mid = top + (base - top) * 0.5;
    parts.push(`<line x1="${left}" y1="${mid.toFixed(1)}" x2="${right}" y2="${mid.toFixed(1)}" stroke="#eceae0" stroke-width="1"/>`);
    parts.push(`<line x1="${left}" y1="${base}" x2="${right}" y2="${base}" stroke="#c9c5b6" stroke-width="1"/>`);
    parts.push(`<text x="${right + 4}" y="${top + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">100%</text>`);
    parts.push(`<text x="${right + 4}" y="${(mid + 3).toFixed(1)}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">50%</text>`);
    parts.push(`<text x="${right + 4}" y="${base + 3}" font-size="9" fill="#8b9189" text-anchor="end" font-family="IBM Plex Mono, monospace">0%</text>`);
    for (let i = 0; i < 12; i++) {
      const cx = left + colW * i + colW / 2, bx = cx - barW / 2;
      const isCurrent = i === currentMonthIdx;
      if (monthsData[i] == null) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${top}" width="${barW}" height="${base - top}" rx="3" fill="none" stroke="#c9c5b6" stroke-width="1.4" stroke-dasharray="4 3"/>`);
        parts.push(`<text x="${cx.toFixed(1)}" y="${(mid + 3).toFixed(1)}" font-size="8.5" font-weight="600" fill="#8b9189" text-anchor="middle">sem dado</text>`);
      } else {
        const v = monthsData[i], y = yOf(v), h = base - y;
        let color = '#4f8f6d';
        if (present.length > 1) {
          if (i === worstI) color = '#c1432b'; else if (i === bestI) color = '#1f7a4d';
        } else if (i === bestI) {
          color = '#1f7a4d';
        }
        const strokeAttr = isCurrent ? ` stroke="#141a16" stroke-width="1.6"` : '';
        parts.push(`<rect x="${bx.toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" rx="3" fill="${color}"${strokeAttr}/>`);
        parts.push(`<text x="${cx.toFixed(1)}" y="${(y - 7).toFixed(1)}" font-size="9.5" font-weight="700" fill="${color}" text-anchor="middle" font-family="IBM Plex Mono, monospace">${fmtnum(v)}%</text>`);
      }
      parts.push(`<text x="${cx.toFixed(1)}" y="170" font-size="10" fill="${isCurrent ? '#141a16' : '#3d443f'}" text-anchor="middle" font-weight="${isCurrent ? '800' : '600'}">${MONTH_SHORT[i]}</text>`);
      if (isCurrent) {
        parts.push(`<text x="${cx.toFixed(1)}" y="182" font-size="7.5" fill="#1f7a4d" text-anchor="middle" font-weight="700">mês atual</text>`);
      }
    }
    parts.push('</svg>');
    return { svg: parts.join('\n'), bestI, worstI, present };
  }

  return { fmtnum, WD_NAMES, dailyBarsSvg, weekdayAvg, weekdaySvg, trendSvg, projectMonthEnd, MONTH_SHORT, monthlyBarsSvg };
})();

// =====================================================================
// 5. NARRATIVE — auto-generated highlight bullets
// =====================================================================
const Narrative = (() => {
  function fmtnum(x, dec = 2) { return x.toFixed(dec).replace('.', ','); }
  function fmtnum1(x) { return fmtnum(x, 1); }
  function fmtint(x) { return Math.round(x).toLocaleString('pt-BR'); }
  function dateBR(iso) { const d = new Date(iso + 'T00:00:00'); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0'); }
  const WD_LONG = ['segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado', 'domingo'];

  function findGaps(dates) {
    if (!dates || !dates.length) return [];
    const present = new Set(dates);
    const d0 = new Date(dates[0] + 'T00:00:00'), d1 = new Date(dates[dates.length - 1] + 'T00:00:00');
    const gaps = [];
    let cur = null;
    for (let d = new Date(d0); d <= d1; d.setDate(d.getDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      if (!present.has(iso)) {
        if (cur) cur.push(iso); else cur = [iso];
      } else if (cur) { gaps.push(cur); cur = null; }
    }
    if (cur) gaps.push(cur);
    return gaps.filter(g => g.length >= 2);
  }

  function mainHighlights(geral) {
    const bullets = [];
    if (geral.nNever > 0) {
      const top2 = geral.neverSectorsSorted.slice(0, 2);
      const top2Share = top2.reduce((s, [, c]) => s + c, 0) / geral.nNever * 100;
      bullets.push({ color: '#c1432b', type: 'nNever', text: `${fmtint(geral.nNever)} segmentos sem nenhuma coleta no mês (${fmtnum1(geral.pctNever)}% da malha)` });
      if (top2.length && top2Share >= 25) {
        const names = top2.map(([s]) => s).join(' e ');
        bullets.push({ color: '#c1432b', type: 'top2Share', text: `${names} concentram ${fmtnum1(top2Share)}% de todos os segmentos abandonados` });
      }
    } else {
      bullets.push({ color: '#1f7a4d', type: 'nNever', text: 'Nenhum segmento da malha ficou sem coleta no mês' });
    }
    if (geral.nOnce > 0) {
      bullets.push({ color: '#8b9189', type: 'nOnce', text: `${fmtint(geral.nOnce)} segmentos visitados uma única vez no mês (${fmtnum1(geral.pctOnce)}% da malha)` });
    }
    const pv = geral.pontosViciados;
    const pvText = pv > 0 ? `${pv} ponto(s) viciado(s) (descarte irregular recorrente) registrado(s) no período` : 'Nenhum ponto viciado (descarte irregular recorrente) registrado no período';
    bullets.push({ color: pv > 0 ? '#c1432b' : '#1f7a4d', type: 'pontosViciados', text: pvText });
    const secRanked = Object.entries(geral.secAvg || {}).sort((a, b) => a[1] - b[1]);
    if (secRanked.length) {
      const worstSec = secRanked[0], bestSec = secRanked[secRanked.length - 1];
      bullets.push({ color: '#8b9189', type: 'secRank', text: `Melhor setor: <b>${bestSec[0]}</b> (${fmtnum1(bestSec[1])}%) · Pior setor: <b>${worstSec[0]}</b> (${fmtnum1(worstSec[1])}%)` });
    }
    return bullets.slice(0, 5);
  }

  function comparativoHighlights(geral, trendInfo, weekdayInfo, wdAvg) {
    const bullets = [];
    const avgSeries = trendInfo.avgSeries;
    bullets.push({
      color: '#8b9189', text: Math.abs(avgSeries - geral.overall) < 0.05
        ? `Média da série diária do mês (segunda a sábado): <b>${fmtnum1(avgSeries)}%</b> — é a taxa geral de coleta do período.`
        : `Média da série diária do mês: <b>${fmtnum1(avgSeries)}%</b> — ${avgSeries >= geral.overall ? 'acima' : 'abaixo'} da taxa geral consolidada (<b>${fmtnum1(geral.overall)}%</b>). A série diária mede o cumprimento das rotas programadas em cada dia; o índice geral pondera a cobertura acumulada de toda a malha (por extensão) ao longo do mês.`
    });
    const bd = geral.dates[trendInfo.bestI], wd = geral.dates[trendInfo.worstI];
    const bdName = WD_LONG[(new Date(bd + 'T00:00:00').getDay() + 6) % 7];
    const wdName = WD_LONG[(new Date(wd + 'T00:00:00').getDay() + 6) % 7];
    bullets.push({ color: '#8b9189', text: `Pior dia do mês: <b>${dateBR(wd)} (${wdName}) — ${fmtnum1(geral.pcts[trendInfo.worstI])}%</b>; melhor dia: <b>${dateBR(bd)} (${bdName}) — ${fmtnum1(geral.pcts[trendInfo.bestI])}%</b>` });
    const WD_FULL = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
    if (wdAvg[weekdayInfo.worstWd] != null && wdAvg[weekdayInfo.bestWd] != null) {
      bullets.push({ color: '#c1432b', text: `<b>${WD_FULL[weekdayInfo.worstWd]}</b> é o dia da semana com menor média (${fmtnum1(wdAvg[weekdayInfo.worstWd])}%); <b>${WD_FULL[weekdayInfo.bestWd]}</b> tem a maior (${fmtnum1(wdAvg[weekdayInfo.bestWd])}%)` });
    }
    const amp = geral.pcts[trendInfo.bestI] - geral.pcts[trendInfo.worstI];
    bullets.push({ color: '#8b9189', text: `Amplitude entre melhor e pior dia: ${fmtnum1(amp)} pontos percentuais` });
    const gaps = findGaps(geral.dates);
    if (gaps.length) {
      const g = gaps[0];
      bullets.push({ color: '#8b9189', text: `Pausa atípica de ${g.length} dia(s) consecutivos sem registro (${dateBR(g[0])}–${dateBR(g[g.length - 1])}); recomenda-se confirmar a causa e evitar recorrência` });
    }
    return bullets;
  }

  const WD_FULL = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];

  function weekdayInsight(wdAvg, weekdayInfo) {
    const best = weekdayInfo.bestWd, worst = weekdayInfo.worstWd;
    const bestVal = wdAvg[best], worstVal = wdAvg[worst];
    if (bestVal == null || worstVal == null) return 'Dados por dia da semana indisponíveis.';
    const diff = bestVal - worstVal;
    return `<b>${WD_FULL[worst]}</b> é o dia mais fraco da semana (${fmtnum1(worstVal)}%), ${fmtnum1(diff)} ponto(s) percentual(is) abaixo de <b>${WD_FULL[best]}</b> (${fmtnum1(bestVal)}%), o dia mais consistente do período.`;
  }

  function improvementPoints(geral, trendInfo, weekdayInfo, wdAvg, projection) {
    const bullets = [];
    const worst = weekdayInfo.worstWd, best = weekdayInfo.bestWd;
    const worstVal = wdAvg[worst], bestVal = wdAvg[best];
    if (bestVal != null && worstVal != null && bestVal - worstVal >= 8) {
      bullets.push({ color: '#e08a1e', text: `Reforçar a operação às <b>${WD_FULL[worst]}s</b> — média de ${fmtnum1(worstVal)}% fica ${fmtnum1(bestVal - worstVal)} p.p. abaixo do melhor dia da semana (${WD_FULL[best]})` });
    }
    if (projection && projection.method === 'manter-media' && projection.slope < -0.05) {
      bullets.push({ color: '#c1432b', text: `Tendência de queda na série diária ao longo do período — recomenda-se investigar a causa para manter a média de ${fmtnum1(projection.currentAvg)}% até o fechamento do mês` });
    } else if (projection && projection.method === 'manter-media' && projection.slope > 0.05) {
      bullets.push({ color: '#1f7a4d', text: `Tendência de alta na série diária ao longo do período — mantendo o ritmo atual, o mês deve fechar em ${fmtnum1(projection.projectedAvg)}% ou mais` });
    }
    const amp = geral.pcts[trendInfo.bestI] - geral.pcts[trendInfo.worstI];
    if (amp >= 15) {
      bullets.push({ color: '#8b9189', text: `Grande variação entre o melhor e o pior dia (${fmtnum1(amp)} p.p.) — padronizar a rotina operacional pode reduzir oscilações` });
    }
    if (!bullets.length) {
      bullets.push({ color: '#1f7a4d', text: 'Indicadores estáveis no período — manter o ritmo atual de operação' });
    }
    return bullets.slice(0, 3);
  }

  function sectorDeltas(curr, prev) {
    const common = [];
    for (const name in (curr.secAvg || {})) {
      if (Object.prototype.hasOwnProperty.call(prev.secAvg || {}, name)) {
        common.push([name, curr.secAvg[name] - prev.secAvg[name], curr.secAvg[name]]);
      }
    }
    common.sort((a, b) => b[1] - a[1]);
    const improved = common.filter(r => r[1] > 0).slice(0, 3);
    const worsened = common.filter(r => r[1] < 0).sort((a, b) => a[1] - b[1]).slice(0, 3);
    return { common, improved, worsened };
  }

  function monthComparisonHighlights(curr, prev) {
    const bullets = [];
    const deltaOverall = curr.overall - prev.overall;
    bullets.push({ color: deltaOverall >= 0 ? '#1f7a4d' : '#c1432b', text: `Taxa geral de coleta: <b>${fmtnum1(prev.overall)}%</b> no mês anterior → <b>${fmtnum1(curr.overall)}%</b> neste mês (${deltaOverall >= 0 ? 'alta' : 'queda'} de ${fmtnum1(Math.abs(deltaOverall))} p.p.)` });

    const { common, improved, worsened } = sectorDeltas(curr, prev);
    if (improved.length) {
      const [name, delta] = improved[0];
      bullets.push({ color: '#1f7a4d', text: `Maior evolução: setor <b>${name}</b> avançou ${fmtnum1(delta)} p.p. em relação ao mês anterior` });
    }
    if (worsened.length) {
      const [name, delta] = worsened[0];
      bullets.push({ color: '#c1432b', text: `Maior queda: setor <b>${name}</b> recuou ${fmtnum1(Math.abs(delta))} p.p. em relação ao mês anterior` });
    }
    if (!improved.length && !worsened.length) {
      bullets.push({
        color: '#8b9189', text: common.length
          ? 'Nenhuma variação relevante por setor em relação ao mês anterior'
          : 'Não foi possível comparar por setor — os setores identificados nos dois meses não coincidem'
      });
    }

    const deltaPv = curr.pontosViciados - prev.pontosViciados;
    if (deltaPv !== 0) {
      bullets.push({ color: deltaPv < 0 ? '#1f7a4d' : '#c1432b', text: `Pontos viciados: <b>${fmtint(prev.pontosViciados)}</b> no mês anterior → <b>${fmtint(curr.pontosViciados)}</b> neste mês` });
    } else if (curr.pontosViciados > 0) {
      bullets.push({ color: '#8b9189', text: `Pontos viciados estáveis em <b>${fmtint(curr.pontosViciados)}</b> nos dois meses` });
    }

    const deltaNever = curr.pctNever - prev.pctNever;
    bullets.push({ color: deltaNever <= 0 ? '#1f7a4d' : '#c1432b', text: `Segmentos nunca coletados: <b>${fmtnum1(prev.pctNever)}%</b> no mês anterior → <b>${fmtnum1(curr.pctNever)}%</b> neste mês da malha` });

    return bullets.slice(0, 5);
  }

  return { fmtnum, fmtnum1, fmtint, dateBR, WD_LONG, findGaps, mainHighlights, comparativoHighlights, weekdayInsight, improvementPoints, sectorDeltas, monthComparisonHighlights };
})();

const LOGO_LOCAR_SRC = '/static/logo-locar.png';

// =====================================================================
// 6. VEHICLE DISTRIBUTION helpers
// =====================================================================
const VehicleDist = (() => {
  function fidSectorMap(raw) {
    const m = {};
    for (const f of ((raw.SEGMENTS && raw.SEGMENTS.features) || [])) m[f.properties.fid] = f.properties.sector;
    return m;
  }
  function turnosSplit(raw, diurnoSectors, noturnoSectors) {
    const fidSector = fidSectorMap(raw);
    const diurnoCount = {}, noturnoCount = {};
    for (const [fid, entries] of Object.entries(raw.PASSAGE_DATA || {})) {
      const sector = fidSector[fid];
      if (sector === undefined) continue;
      const isD = diurnoSectors.has(sector), isN = noturnoSectors.has(sector);
      if (!isD && !isN) continue;
      for (const e of entries) {
        if (isN) noturnoCount[e.v] = (noturnoCount[e.v] || 0) + e.n;
        else diurnoCount[e.v] = (diurnoCount[e.v] || 0) + e.n;
      }
    }
    const vehicles = new Set([...Object.keys(diurnoCount), ...Object.keys(noturnoCount)]);
    return [...vehicles].map(v => {
      const d = diurnoCount[v] || 0, n = noturnoCount[v] || 0, total = d + n;
      return { vehicle: v, d, n, total, pctD: total > 0 ? 100 * d / total : 0, pctN: total > 0 ? 100 * n / total : 0 };
    }).sort((a, b) => b.total - a.total);
  }
  return { fidSectorMap, turnosSplit };
})();

// =====================================================================
// 6b. PLANILHA DE PERCENTUAIS DIÁRIOS (.xlsx)
// =====================================================================
const PlanilhaDiaria = (() => {
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  }
  async function unzip(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer), dv = new DataView(arrayBuffer);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('arquivo não é um .xlsx válido');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const files = new Map(), td = new TextDecoder('utf-8');
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
      files.set(name, { method, csize, lho });
      p += 46 + nlen + xlen + clen;
    }
    return async function get(name) {
      const f = files.get(name);
      if (!f) return null;
      const start = f.lho + 30 + dv.getUint16(f.lho + 26, true) + dv.getUint16(f.lho + 28, true);
      const data = u8.subarray(start, start + f.csize);
      const raw = f.method === 0 ? data : (f.method === 8 ? await inflateRaw(data) : null);
      if (!raw) throw new Error('compressão não suportada no .xlsx');
      return td.decode(raw);
    };
  }
  function xml(text) { return new DOMParser().parseFromString(text, 'application/xml'); }
  function els(node, tag) { return [...node.getElementsByTagNameNS('*', tag)]; }
  function colIndex(ref) { const m = /^([A-Z]+)/.exec(ref || ''); let n = 0; if (!m) return -1; for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; }
  function isDateFormat(id, code) {
    if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) return true;
    if (!code) return false;
    const c = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
    return /[dmy]/i.test(c) && !/%/.test(c);
  }
  async function readWorkbook(arrayBuffer) {
    const get = await unzip(arrayBuffer);
    const wbXml = await get('xl/workbook.xml');
    if (!wbXml) throw new Error('arquivo não é uma planilha do Excel (.xlsx)');
    const wb = xml(wbXml);
    const date1904 = els(wb, 'workbookPr').some(e => ['1', 'true'].includes(e.getAttribute('date1904')));
    const relsXml = await get('xl/_rels/workbook.xml.rels');
    const rels = {};
    if (relsXml) for (const r of els(xml(relsXml), 'Relationship')) rels[r.getAttribute('Id')] = r.getAttribute('Target');
    const ssXml = await get('xl/sharedStrings.xml');
    const shared = ssXml ? els(xml(ssXml), 'si').map(si => els(si, 't').filter(t => t.parentNode.localName !== 'rPh').map(t => t.textContent).join('')) : [];
    const stXml = await get('xl/styles.xml');
    const xfDate = [];
    if (stXml) {
      const st = xml(stXml), custom = {};
      for (const nf of els(st, 'numFmt')) custom[nf.getAttribute('numFmtId')] = nf.getAttribute('formatCode');
      const cellXfs = els(st, 'cellXfs')[0];
      if (cellXfs) for (const xf of [...cellXfs.children].filter(e => e.localName === 'xf')) {
        const id = +xf.getAttribute('numFmtId'); xfDate.push(isDateFormat(id, custom[id]));
      }
    }
    const sheets = [];
    for (const sh of els(wb, 'sheet')) {
      const rid = sh.getAttribute('r:id') || sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      let target = rels[rid] || '';
      if (!target) continue;
      target = target.startsWith('/') ? target.slice(1) : (target.startsWith('xl/') ? target : 'xl/' + target);
      const sx = await get(target);
      if (!sx) continue;
      const rows = [];
      for (const rowEl of els(xml(sx), 'row')) {
        const r = (+rowEl.getAttribute('r') || rows.length + 1) - 1;
        const row = rows[r] = rows[r] || [];
        let auto = 0;
        for (const c of els(rowEl, 'c')) {
          const ref = c.getAttribute('r');
          const ci = ref ? colIndex(ref) : auto; auto = ci + 1;
          const t = c.getAttribute('t'), s = +(c.getAttribute('s') || 0);
          const vEl = els(c, 'v')[0], v = vEl ? vEl.textContent : null;
          let val = null;
          if (t === 's') val = v !== null ? (shared[+v] ?? '') : null;
          else if (t === 'inlineStr') val = els(c, 't').map(e => e.textContent).join('');
          else if (t === 'str' || t === 'e') val = v;
          else if (t === 'b') val = v === '1';
          else if (v !== null && v !== '') {
            const num = +v;
            if (xfDate[s] && isFinite(num)) val = new Date(Math.round((num - 25569 + (date1904 ? 1462 : 0)) * 86400000));
            else val = num;
          }
          row[ci] = val;
        }
      }
      for (let i = 0; i < rows.length; i++) rows[i] = rows[i] || [];
      sheets.push({ name: sh.getAttribute('name') || '', rows });
    }
    return sheets;
  }
  function readWorkbookXlsxLib(arrayBuffer) {
    const wb = XLSX.read(arrayBuffer, { type: 'array', cellDates: true });
    return wb.SheetNames.map(n => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: null, blankrows: true }) }));
  }

  const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const MESES_ABREV = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  function normalize(s) {
    return String(s === undefined || s === null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function monthFromText(s) {
    const words = normalize(s).split(' ');
    for (const w of words) {
      const i = MESES.indexOf(w); if (i >= 0) return i + 1;
    }
    if (words.length <= 2) {
      for (const w of words) {
        const i = MESES_ABREV.indexOf(w); if (i >= 0) return i + 1;
      }
    }
    return null;
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function validIso(y, m, d) {
    if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCMonth() === m - 1 ? `${y}-${pad2(m)}-${pad2(d)}` : null;
  }
  function toDay(v) {
    if (v instanceof Date && !isNaN(v)) {
      const day = new Date(Math.round(v.getTime() / 86400000) * 86400000);
      return { d: day.getUTCDate(), m: day.getUTCMonth() + 1, y: day.getUTCFullYear() };
    }
    if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= 1 && v <= 31) return { d: v };
      if (v > 36526 && v < 73051) { const day = new Date(Math.round(v - 25569) * 86400000); return { d: day.getUTCDate(), m: day.getUTCMonth() + 1, y: day.getUTCFullYear() }; }
      return null;
    }
    if (typeof v === 'string') {
      const t = v.trim();
      let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (m) return { d: +m[3], m: +m[2], y: +m[1] };
      m = t.match(/^(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?(?!\d)/);
      if (m) { const y = m[3] ? (+m[3] < 100 ? +m[3] + 2000 : +m[3]) : undefined; return { d: +m[1], m: +m[2], y }; }
      m = t.match(/^(\d{1,2})$/);
      if (m && +m[1] >= 1 && +m[1] <= 31) return { d: +m[1] };
    }
    return null;
  }
  function toPct(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') {
      if (!isFinite(v) || v < 0) return null;
      const pct = v <= 1 ? v * 100 : v;
      return pct <= 100 ? pct : null;
    }
    if (typeof v === 'string') {
      const t = v.trim(); if (!t || t === '-') return null;
      const hasPct = t.includes('%');
      const num = parseFloat(t.replace('%', '').replace(/\s/g, '').replace(',', '.'));
      if (!isFinite(num) || num < 0) return null;
      const pct = hasPct ? num : (num <= 1 ? num * 100 : num);
      return pct <= 100 ? pct : null;
    }
    return null;
  }
  function findCity(cands, municipio) {
    const target = normalize(municipio);
    if (!target) return null;
    const ok = cands.filter(c => normalize(c.label));
    return ok.find(c => normalize(c.label) === target)
      || ok.find(c => { const n = normalize(c.label); return target.startsWith(n + ' ') || n.startsWith(target + ' '); })
      || ok.find(c => { const n = normalize(c.label); return n.length >= 4 && (target.includes(n) || n.includes(target)); })
      || null;
  }
  function isDaySequence(list) {
    if (list.length < 3) return false;
    let up = 0;
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1].day, b = list[i].day;
      if (((b.m || 0) * 100 + b.d) > ((a.m || 0) * 100 + a.d)) up++;
    }
    return up >= 0.8 * (list.length - 1);
  }
  function interpretSheet(sheet, municipio) {
    const rows = sheet.rows;
    const nRows = rows.length, nCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const cell = (r, c) => (rows[r] || [])[c];
    const textMonth = (r0, r1, c0, c1) => {
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) { const v = cell(r, c); if (typeof v === 'string') { const m = monthFromText(v); if (m) return m; } }
      return null;
    };
    const sheetMonth = monthFromText(sheet.name);

    for (let c = 0; c < Math.min(nCols, 6); c++) {
      const list = [];
      for (let r = 0; r < nRows; r++) { const day = toDay(cell(r, c)); if (day) list.push({ i: r, day }); }
      if (!isDaySequence(list)) continue;
      let hr = -1;
      for (let r = list[0].i - 1; r >= 0; r--) { if ((rows[r] || []).some((v, ci) => ci !== c && typeof v === 'string' && v.trim())) { hr = r; break; } }
      if (hr < 0) continue;
      const cands = [];
      (rows[hr] || []).forEach((v, ci) => { if (ci !== c && typeof v === 'string' && v.trim()) cands.push({ label: v.trim(), idx: ci }); });
      const month = textMonth(0, hr, 0, Math.max(nCols - 1, 0)) || sheetMonth;
      const hit = findCity(cands, municipio);
      if (!hit) return { status: 'municipio-nao-encontrado', month, cities: cands.map(x => x.label) };
      const values = list.map(({ i, day }) => ({ day, pct: toPct(cell(i, hit.idx)) })).filter(x => x.pct !== null);
      return { status: values.length ? 'ok' : 'sem-valores', month, label: hit.label, values, layout: 'dias na coluna' };
    }
    for (let r = 0; r < Math.min(nRows, 12); r++) {
      const list = [];
      (rows[r] || []).forEach((v, ci) => { const day = toDay(v); if (day) list.push({ i: ci, day }); });
      if (!isDaySequence(list)) continue;
      let lc = -1;
      for (let c = list[0].i - 1; c >= 0; c--) { let has = false; for (let rr = r + 1; rr < nRows; rr++) { const v = cell(rr, c); if (typeof v === 'string' && v.trim()) { has = true; break; } } if (has) { lc = c; break; } }
      if (lc < 0) continue;
      const cands = [];
      for (let rr = r + 1; rr < nRows; rr++) { const v = cell(rr, lc); if (typeof v === 'string' && v.trim()) cands.push({ label: v.trim(), idx: rr }); }
      const month = textMonth(0, r, 0, Math.max(nCols - 1, 0)) || sheetMonth;
      const hit = findCity(cands, municipio);
      if (!hit) return { status: 'municipio-nao-encontrado', month, cities: cands.map(x => x.label) };
      const values = list.map(({ i, day }) => ({ day, pct: toPct(cell(hit.idx, i)) })).filter(x => x.pct !== null);
      return { status: values.length ? 'ok' : 'sem-valores', month, label: hit.label, values, layout: 'dias na linha' };
    }
    return { status: 'sem-dias' };
  }

  async function read(file, municipio, ctx) {
    const buf = await file.arrayBuffer();
    let sheets;
    try { sheets = await readWorkbook(buf); }
    catch (err) {
      if (typeof XLSX !== 'undefined') sheets = readWorkbookXlsxLib(buf);
      else throw err;
    }
    const results = sheets.map(sh => Object.assign({ sheetName: sh.name }, interpretSheet(sh, municipio)));
    const ok = results.filter(r => r.status === 'ok');
    let best = ok.find(r => r.month === ctx.month) || ok.find(r => !r.month) || null;
    if (!best && ok.length) return Object.assign({}, ok[0], { status: 'mes-diferente' });
    if (!best) {
      return results.find(r => r.status === 'sem-valores') || results.find(r => r.status === 'municipio-nao-encontrado') || { status: 'sem-dias' };
    }
    const month = best.month || ctx.month;
    const map = new Map();
    for (const { day, pct } of best.values) {
      const iso = validIso(day.y || ctx.year, day.m || month, day.d);
      if (iso) map.set(iso, pct);
    }
    const sorted = [...map.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
    return Object.assign({}, best, { status: sorted.length ? 'ok' : 'sem-valores', dates: sorted.map(e => e[0]), pcts: sorted.map(e => e[1]) });
  }

  function mergeWithPanel(panelDates, panelPcts, sheet, periodRange, isSunday) {
    const inPeriod = iso => !periodRange || (iso >= periodRange[0] && iso <= periodRange[1]);
    const panel = new Map();
    (panelDates || []).forEach((d, i) => { if (typeof (panelPcts || [])[i] === 'number' && !isSunday(d)) panel.set(d, panelPcts[i]); });
    const merged = new Map(panel);
    const info = { fromSheet: 0, replaced: 0, added: [], panelOnly: 0, outOfPeriod: 0, sundays: 0 };
    sheet.dates.forEach((d, i) => {
      if (isSunday(d)) { info.sundays++; return; }
      if (!inPeriod(d)) { info.outOfPeriod++; return; }
      if (panel.has(d)) info.replaced++; else info.added.push(d);
      merged.set(d, sheet.pcts[i]);
      info.fromSheet++;
    });
    const used = new Set(sheet.dates.filter(d => !isSunday(d) && inPeriod(d)));
    for (const d of panel.keys()) if (!used.has(d)) info.panelOnly++;
    const all = [...merged.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
    return { dates: all.map(e => e[0]), pcts: all.map(e => e[1]), info };
  }

  return { read, readWorkbook, interpretSheet, mergeWithPanel, toDay, toPct };
})();

// =====================================================================
// 6c. CONSOLIDADO — 12-city Diretoria aggregation & narrative
// =====================================================================
const Consolidado = (() => {
  const FN1 = Narrative.fmtnum1, FNI = Narrative.fmtint;
  const WD_PLURAL = ['segundas-feiras', 'terças-feiras', 'quartas-feiras', 'quintas-feiras', 'sextas-feiras', 'sábados', 'domingos'];

  function label(c) { return `${c.nome}/${c.uf}`; }

  function aggregate(cities) {
    const n = cities.length;
    const avgOverall = cities.reduce((s, c) => s + c.g.overall, 0) / n;
    const totalKm = cities.reduce((s, c) => s + c.g.totalKm, 0);
    const totalSectors = cities.reduce((s, c) => s + c.g.nSectors, 0);
    const totalVehicles = cities.reduce((s, c) => s + c.g.nVehicles, 0);
    return { n, avgOverall, totalKm, totalSectors, totalVehicles };
  }

  function ranking(cities) {
    return [...cities].sort((a, b) => b.g.overall - a.g.overall);
  }

  function weeklyTrend(g) {
    if (!g.hasDaily || g.dates.length < 10) return null;
    const firstWeek = g.pcts.slice(0, 7), lastWeek = g.pcts.slice(-7);
    const firstAvg = firstWeek.reduce((a, b) => a + b, 0) / firstWeek.length;
    const lastAvg = lastWeek.reduce((a, b) => a + b, 0) / lastWeek.length;
    return { firstAvg, lastAvg };
  }

  function weekdayPattern(cities) {
    let best = null;
    for (const c of cities) {
      if (!c.g.hasDaily || c.g.dates.length < 14) continue;
      const wdAvg = Charts.weekdayAvg(c.g.dates, c.g.pcts);
      const present = [...Array(7).keys()].filter(i => wdAvg[i] !== null);
      if (present.length < 5) continue;
      const avgAll = present.reduce((s, i) => s + wdAvg[i], 0) / present.length;
      const worst = present.reduce((w, i) => wdAvg[i] < wdAvg[w] ? i : w, present[0]);
      const gap = avgAll - wdAvg[worst];
      if (gap >= 10 && (!best || gap > best.gap)) best = { city: c, worst, gap, worstVal: wdAvg[worst] };
    }
    return best;
  }

  function qualidadeRows(cities) {
    return [...cities].sort((a, b) => b.g.pctNever - a.g.pctNever);
  }

  function turnoRows(cities) {
    const withTurno = cities.filter(c => c.d && c.n);
    const rows = withTurno.map(c => ({ city: c, pctD: c.d.overall, pctN: c.n.overall, diff: c.n.overall - c.d.overall }));
    rows.sort((a, b) => b.diff - a.diff);
    const avgD = withTurno.length ? withTurno.reduce((s, c) => s + c.d.overall, 0) / withTurno.length : null;
    const avgN = withTurno.length ? withTurno.reduce((s, c) => s + c.n.overall, 0) / withTurno.length : null;
    const missing = cities.filter(c => !(c.d && c.n));
    return { rows, avgD, avgN, missing, total: cities.length };
  }

  function detalhesHighlights(cities) {
    const bullets = [];
    const ranked = ranking(cities);
    const agg = aggregate(cities);
    const leader = ranked[0];
    bullets.push({ color: '#1f7a4d', text: `<b>${label(leader)}</b> lidera o mês com <b>${FN1(leader.g.overall)}%</b> de taxa geral — desempenho consistentemente acima dos demais municípios da rede` });

    const belowMeta = ranked.filter(c => c.g.overall < 80);
    if (belowMeta.length === 1) {
      const c = belowMeta[0];
      bullets.push({ color: '#c1432b', text: `<b>${label(c)}</b> é o único município abaixo da meta de 80%, com <b>${FN1(c.g.overall)}%</b> — requer atenção prioritária no próximo ciclo` });
    } else if (belowMeta.length > 1) {
      const list = belowMeta.map(c => `<b>${label(c)}</b> (${FN1(c.g.overall)}%)`).join(', ');
      bullets.push({ color: '#c1432b', text: `${belowMeta.length} municípios estão abaixo da meta de 80%: ${list} — requerem atenção prioritária no próximo ciclo` });
    } else {
      bullets.push({ color: '#1f7a4d', text: `Todos os municípios da rede estão dentro da meta de 80% de taxa geral de coleta` });
    }

    const biggest = [...cities].sort((a, b) => b.g.totalKm - a.g.totalKm)[0];
    const trend = weeklyTrend(biggest.g);
    if (trend) {
      bullets.push({ color: '#8b9189', text: `<b>${label(biggest)}</b> tem a maior malha monitorada da rede (${Math.round(biggest.g.totalKm).toLocaleString('pt-BR')} km) — trajetória de ${trend.lastAvg >= trend.firstAvg ? 'melhora' : 'queda'} no mês, de ~${FN1(trend.firstAvg)}% na primeira semana a ${FN1(trend.lastAvg)}% na última` });
    } else {
      bullets.push({ color: '#8b9189', text: `<b>${label(biggest)}</b> tem a maior malha monitorada da rede (${Math.round(biggest.g.totalKm).toLocaleString('pt-BR')} km)` });
    }

    const byNever = [...cities].sort((a, b) => b.g.pctNever - a.g.pctNever);
    const topNever = byNever[0];
    if (topNever.g.pctNever > 0.5) {
      const nSecComConcentracao = topNever.g.neverSectorsSorted.length;
      const concentrado = nSecComConcentracao < topNever.g.nSectors * 0.6;
      const sufixo = concentrado
        ? `, concentrado em apenas ${nSecComConcentracao} dos seus ${topNever.g.nSectors} setores`
        : `, distribuído entre ${nSecComConcentracao} dos seus ${topNever.g.nSectors} setores`;
      bullets.push({ color: '#8b9189', text: `<b>${label(topNever)}</b> registrou o maior índice de segmentos sem nenhuma coleta no mês (${FN1(topNever.g.pctNever)}%)${sufixo}` });
    }

    const maxDays = Math.max(...cities.map(c => c.g.nDays));
    const fewDays = cities.filter(c => c.g.nDays < maxDays - 1);
    if (fewDays.length) {
      const c = [...fewDays].sort((a, b) => a.g.nDays - b.g.nDays)[0];
      bullets.push({ color: '#8b9189', text: `<b>${label(c)}</b> foi o único município com menos de ${maxDays} dias operacionais no mês (${c.g.nDays}) — recomenda-se confirmar a causa e evitar recorrência` });
    }

    bullets.push({ color: '#1f7a4d', text: `No total, a rede monitorada soma <b>${FNI(agg.totalVehicles)} veículos</b> operando <b>${FNI(agg.totalSectors)} setores</b> em <b>${Math.round(agg.totalKm).toLocaleString('pt-BR')} km</b> de malha, com taxa média de <b>${FN1(agg.avgOverall)}%</b> entre os ${agg.n} municípios` });

    return bullets.slice(0, 6);
  }

  function planoAcaoHighlights(cities) {
    const bullets = [];
    const ranked = ranking(cities);
    const worst = ranked[ranked.length - 1];
    if (worst.g.overall < 70) {
      bullets.push({ color: '#c1432b', text: `<b>${label(worst)}</b> — desempenho crítico (${FN1(worst.g.overall)}%), muito abaixo dos demais municípios; recomenda-se auditoria operacional imediata (rotas, GPS e frota) antes do próximo fechamento` });
    } else if (worst.g.overall < 80) {
      bullets.push({ color: '#c1432b', text: `<b>${label(worst)}</b> tem o menor índice da rede (${FN1(worst.g.overall)}%), abaixo da meta de 80%; recomenda-se acompanhamento prioritário no próximo ciclo` });
    }

    const comPontos = cities.filter(c => c.g.pontosViciados > 0).sort((a, b) => b.g.pontosViciados - a.g.pontosViciados);
    if (comPontos.length === 1) {
      const c = comPontos[0];
      bullets.push({ color: '#c1432b', text: `<b>${label(c)}</b> — único município com pontos viciados registrados no mês (${FNI(c.g.pontosViciados)}); recomenda-se ação de fiscalização e educação ambiental focada nesses pontos` });
    } else if (comPontos.length > 1) {
      const list = comPontos.map(c => `<b>${label(c)}</b> (${FNI(c.g.pontosViciados)})`).join(', ');
      bullets.push({ color: '#c1432b', text: `Pontos viciados registrados em ${comPontos.length} municípios: ${list}; recomenda-se ação de fiscalização e educação ambiental focada nesses pontos` });
    }

    const byNever = [...cities].sort((a, b) => b.g.pctNever - a.g.pctNever);
    const topNever = byNever[0];
    if (topNever && topNever.g.pctNever > 0.5) {
      const worstSectors = (topNever.g.neverSectorsSorted || []).slice(0, 2).map(([name]) => name);
      const sectorsTxt = worstSectors.length ? ` (${worstSectors.join(' e ')})` : '';
      bullets.push({ color: '#8b9189', text: `<b>${label(topNever)}</b> — ${FN1(topNever.g.pctNever)}% da malha nunca coletada${sectorsTxt}; recomenda-se priorizar esses setores na programação do próximo mês` });

      const close = byNever.slice(1, 3).filter(c => c.g.pctNever >= 2);
      if (close.length) {
        const names = close.map(c => `<b>${label(c)}</b>`).join(' e ');
        bullets.push({ color: '#8b9189', text: `${names} ${close.length > 1 ? 'também lideram' : 'também lidera'}, junto com ${label(topNever)}, o índice de segmentos nunca coletados; recomenda-se atenção a essas cidades na revisão de cobertura de rotas` });
      }
    }

    const maxDays = Math.max(...cities.map(c => c.g.nDays));
    const fewDays = cities.filter(c => c.g.nDays < maxDays - 1);
    if (fewDays.length) {
      const c = [...fewDays].sort((a, b) => a.g.nDays - b.g.nDays)[0];
      bullets.push({ color: '#8b9189', text: `<b>${label(c)}</b> — pausa atípica reduziu a operação para ${c.g.nDays} dias no mês (demais municípios: até ${maxDays}); recomenda-se confirmar a causa e evitar recorrência` });
    }

    const wdPattern = weekdayPattern(cities);
    if (wdPattern) {
      bullets.push({ color: '#8b9189', text: `<b>${label(wdPattern.city)}</b> — quedas recorrentes às <b>${WD_PLURAL[wdPattern.worst]}</b> (média ${FN1(wdPattern.worstVal)}%, abaixo da média semanal da cidade); recomenda-se revisão da escala operacional nesse dia da semana` });
    }

    const t = turnoRows(cities);
    if (t.rows.length) {
      const noturnoWins = t.rows.filter(r => r.diff > 0).length;
      const better = t.avgN >= t.avgD ? 'noturno' : 'diurno';
      const worse = better === 'noturno' ? 'diurno' : 'noturno';
      bullets.push({ color: '#1f7a4d', text: `<b>Padrão geral de turnos</b> — o ${better} supera o ${worse} em ${noturnoWins} das ${t.rows.length} cidades com esse corte (${FN1(t.avgN)}% vs ${FN1(t.avgD)}% em média); recomenda-se investigar as causas e replicar boas práticas do ${better} no turno ${worse}` });
    }

    return bullets.slice(0, 7);
  }

  return { label, aggregate, ranking, weeklyTrend, weekdayPattern, qualidadeRows, turnoRows, detalhesHighlights, planoAcaoHighlights };
})();

// =====================================================================
// 7. HEADER / TITLE helpers
// =====================================================================
const Header = (() => {
  const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
  function pad2(x) { return String(x).padStart(2, '0'); }
  function build(tipo, dates, municipio, uf, fallbackRange) {
    let d0, d1;
    if (dates && dates.length) {
      d0 = new Date(dates[0] + 'T00:00:00');
      d1 = new Date(dates[dates.length - 1] + 'T00:00:00');
    } else if (fallbackRange) {
      d0 = new Date(fallbackRange[0] + 'T00:00:00');
      d1 = new Date(fallbackRange[1] + 'T00:00:00');
    } else {
      d0 = d1 = new Date();
    }
    const mesNome = MESES[d0.getMonth()];
    const ano = d0.getFullYear();
    const periodLabel = `${pad2(d0.getDate())} – ${pad2(d1.getDate())} / ${pad2(d0.getMonth() + 1)} / ${ano}`;
    let kicker, title;
    if (tipo === 'parcial') {
      kicker = 'Relatório parcial de coleta';
      title = `Parcial — ${pad2(d0.getDate())} a ${pad2(d1.getDate())}/${mesNome}`;
    } else {
      kicker = 'Relatório mensal de coleta';
      title = `Fechamento — ${mesNome} ${ano}`;
    }
    return { kicker, title, periodLabel, mesNome, ano, mes: d0.getMonth() + 1, municipioUf: `${municipio} / ${uf}` };
  }
  return { build, MESES };
})();

// =====================================================================
// 7b. HISTORICO — server-persisted + localStorage fallback
// =====================================================================
const Historico = (() => {
  const LS_KEY = 'sistema_relatorios_historico_mensal_v1';
  let cache = {};

  function loadLocal() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function saveLocal(data) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) { }
  }
  cache = loadLocal();

  function cityKey(municipio, uf) {
    return `${(municipio || '').trim().toLowerCase()}|${(uf || '').trim().toUpperCase()}`;
  }

  async function syncFromServer() {
    try {
      const resp = await fetch('/api/fechamento/historico');
      if (resp.ok) {
        const res = await resp.json();
        if (res && res.sucesso && res.historico) {
          cache = res.historico;
          saveLocal(cache);
        }
      }
    } catch (e) { }
    return cache;
  }

  function getYear(municipio, uf, ano) {
    const key = cityKey(municipio, uf);
    return (cache[key] && cache[key][String(ano)]) ? cache[key][String(ano)] : {};
  }

  function getYearArray(municipio, uf, ano) {
    const dados = getYear(municipio, uf, ano);
    const arr = Array(12).fill(null);
    for (let m = 1; m <= 12; m++) {
      const v = dados[String(m)] !== undefined ? dados[String(m)] : dados[m];
      arr[m - 1] = (v === undefined || v === null || v === '') ? null : Number(v);
    }
    return arr;
  }

  async function setMonth(municipio, uf, ano, mes, pct) {
    const key = cityKey(municipio, uf);
    const anoS = String(ano), mesS = String(mes);
    if (!cache[key]) cache[key] = {};
    if (!cache[key][anoS]) cache[key][anoS] = {};
    const rounded = Math.round(pct * 100) / 100;
    cache[key][anoS][mesS] = rounded;
    saveLocal(cache);
    try {
      await fetch('/api/fechamento/historico', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save_month', municipio, uf, ano: Number(ano), mes: Number(mes), pct: rounded }),
      });
    } catch (e) { }
  }

  async function setYear(municipio, uf, ano, monthsObj) {
    const key = cityKey(municipio, uf);
    if (!cache[key]) cache[key] = {};
    cache[key][String(ano)] = monthsObj;
    saveLocal(cache);
    const resp = await fetch('/api/fechamento/historico', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'save_year', municipio, uf, ano: Number(ano), months: monthsObj }),
    });
    if (!resp.ok) throw new Error('Falha ao salvar histórico no servidor.');
  }

  function exportJson() { return JSON.stringify(cache, null, 2); }

  async function importJson(text) {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') throw new Error('arquivo de backup inválido');
    const resp = await fetch('/api/fechamento/historico', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'import', data: parsed }),
    });
    if (!resp.ok) throw new Error('Falha ao importar backup no servidor.');
    await syncFromServer();
  }

  return { syncFromServer, cityKey, getYear, getYearArray, setMonth, setYear, exportJson, importJson };
})();

// =====================================================================
// 8. PAGE TEMPLATES
// =====================================================================
const Templates = (() => {
  const FN1 = Narrative.fmtnum1, FNI = Narrative.fmtint;

  function pageShell(inner) {
    return `<div style="width:794px; height:1123px; background:#f5f4ee; font-family:'Public Sans', system-ui, sans-serif; color:#1c231f; padding:36px 48px; display:flex; flex-direction:column; gap:16px; position:relative; overflow:hidden;">${inner}</div>`;
  }
  function logoRow(logoSrc) {
    if (!logoSrc) return `<div style="height:28px;"></div>`;
    return `<div style="display:flex; flex-direction:row; justify-content:flex-start; align-items:center;">
      <img src="${logoSrc}" style="height:28px; width:auto; display:block; max-width:220px; object-fit:contain;">
    </div>`;
  }
  function footer(sourceText, pageNum, totalPages) {
    return `<div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center; border-top:1px solid #e3e0d3; padding-top:12px; margin-top:auto;">
      <div style="font-size:10.5px; color:#8b9189;">${sourceText}</div>
      <div style="font-size:10.5px; color:#8b9189; font-weight:600;">Desenvolvido pelo DIE · Página ${pageNum}/${totalPages}</div>
    </div>`;
  }
  function bulletList(bullets) {
    return bullets.map(b => `
      <div style="display:flex; flex-direction:row; gap:9px; align-items:flex-start;">
        <span style="width:7px; height:7px; border-radius:100px; background:${b.color}; margin-top:5px; flex:0 0 auto;"></span>
        <span style="font-size:12px; color:#3d443f; line-height:1.4;">${b.text}</span>
      </div>`).join('');
  }
  function legendBlock() {
    const rows = [
      ['#00cc00', '80–100% · dentro da meta'],
      ['#e6c400', '60–80% · atenção'],
      ['#ffa500', '40–60% · abaixo da meta'],
      ['#ff0000', '20–40% · crítico'],
      ['#4b0000', '0–20% · sem coleta'],
    ];
    return `<div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
      <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Legenda do mapa</div>
      <div style="display:flex; flex-direction:column; gap:8px;">
        ${rows.map(([c, t]) => `<div style="display:flex; flex-direction:row; align-items:center; gap:10px;">
          <span style="width:20px; height:9px; border-radius:3px; background:${c}; flex:0 0 auto;"></span>
          <span style="font-size:12px; color:#3d443f;">${t}</span>
        </div>`).join('')}
      </div>
    </div>`;
  }

  function pageMain(ctx) {
    const g = ctx.geral;
    const kpis = [
      ['Taxa geral de coleta', FN1(g.overall) + '%', '#1f7a4d', 24],
      ['Extensão monitorada', Math.round(g.totalKm).toLocaleString('pt-BR') + ' km', '#141a16', 20],
      ['Setores ativos', g.nSectors, '#141a16', 24],
      ['Veículos em operação', g.nVehicles, '#141a16', 24],
    ];
    const kpiHtml = kpis.map(([label, val, color, size]) => `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 14px; display:flex; flex-direction:column; gap:6px;">
        <div style="font-size:10.5px; font-weight:600; letter-spacing:0.06em; color:#5c6560; text-transform:uppercase; line-height:13px; min-height:26px; display:flex; align-items:flex-end;">${label}</div>
        <div style="font-family:'IBM Plex Mono', monospace; font-size:${size}px; font-weight:600; color:${color}; white-space:nowrap;">${val}</div>
      </div>`).join('');

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:flex-start;">
        <div style="display:flex; flex-direction:column; gap:6px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.kicker}</div>
          <div style="font-size:33px; font-weight:800; line-height:1.05; color:#141a16;">${ctx.header.title}</div>
          <div style="font-size:14px; color:#5c6560; font-weight:500;">${ctx.header.municipioUf} &nbsp;·&nbsp; Monitoramento de coleta de resíduos domiciliares</div>
        </div>
        <div style="display:flex; flex-direction:column; align-items:flex-end; gap:8px;">
          <div style="border:1.5px solid #1f7a4d; color:#1f7a4d; font-weight:700; font-size:13px; padding:7px 14px; border-radius:100px; white-space:nowrap;">${ctx.header.periodLabel}</div>
          <div style="font-size:11px; color:#8b9189;">${g.nDays} dias operacionais no mês</div>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:12px;">${kpiHtml}</div>

      <div style="display:flex; flex-direction:row; gap:20px; flex:1 1 auto; min-height:0;">
        <div style="flex:0 0 470px; background:#eff3f2; border:1px solid #e3e0d3; border-radius:14px; overflow:hidden; display:flex; flex-direction:column;">
          <img src="${ctx.mainMapSrc}" style="width:100%; height:100%; display:block; object-fit:contain; flex:1 1 auto; min-height:0;">
          <div style="padding:12px 16px; border-top:1px solid #e3e0d3;">
            <div style="font-size:13px; font-weight:700; color:#141a16;">Malha urbana — desempenho de coleta</div>
            <div style="font-size:11.5px; color:#8b9189; margin-top:2px;">Detalhamento por setor na página ${ctx.pageNums.detalhes}</div>
          </div>
        </div>
        <div style="flex:1 1 auto; display:flex; flex-direction:column; gap:16px; min-width:0;">
          ${legendBlock()}
          <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; flex:1 1 auto;">
            <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Destaques do mês</div>
            <div style="display:flex; flex-direction:column; gap:11px;">${bulletList(ctx.mainBullets)}</div>
          </div>
        </div>
      </div>

      ${footer(`Fonte: sistema de monitoramento de coleta de resíduos · ${ctx.header.municipioUf}`, ctx.pageNums.main, ctx.pageNums.total)}
    `);
  }

  function pageTurnos(ctx) {
    const d = ctx.diurno, n = ctx.noturno;
    const diurnoSecRank = Object.entries(d.secAvg || {}).sort((a, b) => a[1] - b[1]);
    const noturnoSecRank = Object.entries(n.secAvg || {}).sort((a, b) => a[1] - b[1]);
    const worstD = diurnoSecRank[0] || ['—', 0], bestD = diurnoSecRank[diurnoSecRank.length - 1] || ['—', 0];
    const worstN = noturnoSecRank[0] || ['—', 0], bestN = noturnoSecRank[noturnoSecRank.length - 1] || ['—', 0];

    const kpiBlock = (label, color, statsObj) => `
      <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:9px 16px;">
        <div style="display:flex; flex-direction:row; align-items:center; gap:8px; margin-bottom:6px;">
          <span style="width:9px; height:9px; border-radius:100px; background:${color};"></span>
          <span style="font-size:12.5px; font-weight:700; color:#141a16;">${label}</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:10px;">
          <div><div style="font-size:9.5px; color:#8b9189; text-transform:uppercase; letter-spacing:.04em;">Taxa geral</div><div style="font-family:'IBM Plex Mono',monospace; font-size:17px; font-weight:600; color:${color};">${FN1(statsObj.overall)}%</div></div>
          <div><div style="font-size:9.5px; color:#8b9189; text-transform:uppercase; letter-spacing:.04em;">Setores</div><div style="font-family:'IBM Plex Mono',monospace; font-size:17px; font-weight:600; color:#141a16;">${statsObj.nSectors}</div></div>
          <div><div style="font-size:9.5px; color:#8b9189; text-transform:uppercase; letter-spacing:.04em;">Extensão</div><div style="font-family:'IBM Plex Mono',monospace; font-size:17px; font-weight:600; color:#141a16;">${Math.round(statsObj.totalKm).toLocaleString('pt-BR')} km</div></div>
        </div>
      </div>`;

    const split = (ctx.turnosSplit || []).slice(0, 34);
    const half = Math.ceil(split.length / 2);
    const col = rows => rows.map(r => `
      <div style="display:grid; grid-template-columns:74px 1fr 62px; align-items:center; gap:6px;">
        <span style="font-family:'IBM Plex Mono',monospace; font-size:9.5px; color:#3d443f;">${r.vehicle}</span>
        <div style="height:9px; display:flex; flex-direction:row; border-radius:100px; overflow:hidden;">
          <div style="width:${r.pctD.toFixed(1)}%; height:9px; background:#e08a1e;"></div>
          <div style="width:${r.pctN.toFixed(1)}%; height:9px; background:#4c5fe0;"></div>
        </div>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:9px; color:#8b9189; text-align:right;">${Math.round(r.pctD)}%/${Math.round(r.pctN)}%</span>
      </div>`).join('');

    const mapContent = ctx.turnosMapImg
      ? `<img src="${ctx.turnosMapImg}" style="width:100%; height:100%; object-fit:contain; display:block;">`
      : (ctx.turnosSvg || '');

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:3px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.title}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Comparativo entre turnos — diurno e noturno</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">${ctx.header.municipioUf} · Fonte: painéis de monitoramento por turno</div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">${ctx.header.municipioUf}</div>
      </div>

      <div style="display:flex; flex-direction:row; gap:14px;">
        ${kpiBlock('Turno diurno', '#e08a1e', d)}
        ${kpiBlock('Turno noturno', '#4c5fe0', n)}
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:8px 14px; display:flex; flex-direction:column;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
          <div style="font-size:12px; font-weight:700; color:#141a16;">Setores por turno</div>
          <div style="display:flex; flex-direction:row; gap:12px;">
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#e08a1e; display:inline-block;"></span>diurno</span>
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#4c5fe0; display:inline-block;"></span>noturno</span>
          </div>
        </div>
        <div style="width:100%; height:170px; display:block; overflow:hidden;">${mapContent}</div>
      </div>

      <div style="display:flex; flex-direction:row; gap:14px;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:8px 16px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Setores de atenção por turno</div>
          <div style="display:flex; flex-direction:column; gap:5px;">
            <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center;"><span style="font-size:11.5px; color:#3d443f;"><b>${worstD[0]}</b> · pior do diurno</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#c1432b;">${FN1(worstD[1])}%</span></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center;"><span style="font-size:11.5px; color:#3d443f;"><b>${bestD[0]}</b> · melhor do diurno</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#1f7a4d;">${FN1(bestD[1])}%</span></div>
            <div style="height:1px; background:#eeece2; margin:2px 0;"></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center;"><span style="font-size:11.5px; color:#3d443f;"><b>${worstN[0]}</b> · pior do noturno</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#c1432b;">${FN1(worstN[1])}%</span></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center;"><span style="font-size:11.5px; color:#3d443f;"><b>${bestN[0]}</b> · melhor do noturno</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#1f7a4d;">${FN1(bestN[1])}%</span></div>
          </div>
        </div>
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:8px 16px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Trechos sem nenhuma coleta no mês</div>
          <div style="display:flex; flex-direction:column; gap:5px;">
            <div style="display:flex; flex-direction:row; justify-content:space-between;"><span style="font-size:11.5px; color:#3d443f;">Diurno · nunca coletados</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#141a16;">${FN1(d.pctNever)}%</span></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between;"><span style="font-size:11.5px; color:#3d443f;">Noturno · nunca coletados</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#141a16;">${FN1(n.pctNever)}%</span></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between;"><span style="font-size:11.5px; color:#3d443f;">Diurno · uma única visita</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#141a16;">${FN1(d.pctOnce)}%</span></div>
            <div style="display:flex; flex-direction:row; justify-content:space-between;"><span style="font-size:11.5px; color:#3d443f;">Noturno · uma única visita</span><span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#141a16;">${FN1(n.pctOnce)}%</span></div>
          </div>
        </div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:8px 18px; flex:1 1 auto; min-height:0; overflow:hidden;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:5px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16;">Distribuição diurno/noturno por veículo (%)</div>
          <div style="display:flex; flex-direction:row; gap:12px;">
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#e08a1e; display:inline-block;"></span>diurno</span>
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#4c5fe0; display:inline-block;"></span>noturno</span>
          </div>
        </div>
        ${split.length ? `<div style="display:flex; flex-direction:row; gap:20px;">
          <div style="flex:1 1 0; display:flex; flex-direction:column; gap:6px;">${col(split.slice(0, half))}</div>
          <div style="flex:1 1 0; display:flex; flex-direction:column; gap:6px;">${col(split.slice(half))}</div>
        </div>` : `<div style="font-size:11px; color:#8b9189; padding:18px 0; text-align:center;">Sem registros de passagens vinculados por veículo no período.</div>`}
      </div>

      ${footer(`Fonte: painéis de monitoramento por turno · ${ctx.header.municipioUf}`, ctx.pageNums.turnos, ctx.pageNums.total)}
    `);
  }

  function pageDetalhes(ctx) {
    const g = ctx.geral;
    const ranked = Object.entries(g.secAvg).sort((a, b) => a[1] - b[1]);
    const worst5 = ranked.slice(0, 5);
    const best5 = ranked.slice(-5).reverse();
    const maxWidth = 160;
    const rankRow = ([name, val], color) => `
      <div style="display:flex; flex-direction:column; gap:3px;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; font-size:11.5px;"><span style="font-weight:700; color:#141a16;">${name}</span><span style="color:#8b9189;"><b style="color:${color};">${FN1(val)}%</b></span></div>
        <div style="height:6px; border-radius:100px; background:#eeece2;"><div style="height:6px; width:${(val / 100 * maxWidth).toFixed(1)}px; border-radius:100px; background:${color};"></div></div>
      </div>`;

    const FAIXA_LABELS = { '80-100': '80 a 100%', '60-80': '60 a 80%', '40-60': '40 a 60%', '20-40': '20 a 40%', '0-20': '0 a 20%' };
    const faixaRow = cat => {
      const km = g.catLen[cat] || 0;
      const pct = g.totalKm > 0 ? 100 * km / g.totalKm : 0;
      const color = Maps.CAT_COLOR[cat];
      const barPct = km > 0 ? Math.max(pct, 1.2) : 0;
      return `<div style="display:grid; grid-template-columns:76px 1fr 112px; align-items:center; gap:10px;">
        <span style="font-size:11px; color:#3d443f; font-weight:600; white-space:nowrap;">${FAIXA_LABELS[cat]}</span>
        <div style="height:7px; border-radius:100px; background:#eeece2; overflow:hidden;"><div style="height:7px; width:${barPct.toFixed(1)}%; border-radius:100px; background:${color};"></div></div>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11px; color:#5c6560; text-align:right; white-space:nowrap;">${Math.round(km).toLocaleString('pt-BR')} km · ${FN1(pct)}%</span>
      </div>`;
    };
    const faixaRows = Maps.ORDER.map(faixaRow).join('');

    const worstRuas = Analyze.worstStreets(g.feats, 10);
    const ruasColsStyle = 'grid-template-columns:2fr 0.85fr 0.65fr 0.85fr;';
    const ruasHeader = `<div style="display:grid; ${ruasColsStyle} gap:6px; padding:0 4px 7px 4px; border-bottom:1.5px solid #d8d4c6;">
      <span style="font-size:9.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:.03em;">Rua</span>
      <span style="font-size:9.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:.03em;">Setor</span>
      <span style="font-size:9.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:.03em; text-align:right;">Km</span>
      <span style="font-size:9.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:.03em; text-align:right;">Cobertura</span>
    </div>`;
    const ruasRows = worstRuas.map((r, i) => {
      const color = dayColor(r.pct);
      const bg = i % 2 === 1 ? 'background:#f7f9f7;' : '';
      return `<div style="display:grid; ${ruasColsStyle} gap:6px; padding:6.5px 4px; align-items:center; ${bg}">
        <span style="font-size:10.5px; color:#141a16; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${r.name}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10px; color:#5c6560; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${r.sector}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10.5px; color:#3d443f; text-align:right;">${FN1(r.km)}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10.5px; font-weight:600; color:${color}; text-align:right;">${FN1(r.pct)}%</span>
      </div>`;
    }).join('');

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.title}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Detalhamento por setor, tendência e frota</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">${ctx.header.municipioUf} · Fonte: sistema de monitoramento de coleta de resíduos</div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">${ctx.header.municipioUf}</div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 20px;">
        ${ctx.trendInfo && ctx.trendSvg ? `
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:6px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16;">Tendência diária de coleta — ${ctx.header.mesNome.toLowerCase()}/${ctx.header.ano}</div>
          <div style="font-size:11px; color:#8b9189;">média do mês: <b style="color:#1f7a4d;">${FN1(ctx.trendInfo.avgSeries)}%</b></div>
        </div>
        ${ctx.trendSvg}` : `
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Tendência diária de coleta</div>
        <div style="font-size:11.5px; color:#8b9189; padding:34px 0; text-align:center;">Este período não trouxe série diária (HEATMAP_HISTORY vazio) — indicador não disponível para este intervalo</div>`}
      </div>

      <div style="display:flex; flex-direction:row; gap:14px;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:12px;">5 setores com menor aproveitamento</div>
          <div style="display:flex; flex-direction:column; gap:10px;">${worst5.map(r => rankRow(r, '#c1432b')).join('')}</div>
        </div>
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:12px;">5 setores com melhor aproveitamento</div>
          <div style="display:flex; flex-direction:column; gap:10px;">${best5.map(r => rankRow(r, '#1f7a4d')).join('')}</div>
        </div>
      </div>

      <div style="display:flex; flex-direction:row; gap:14px; flex:1 1 auto; min-height:0;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; min-width:0; display:flex; flex-direction:column;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:14px;">Extensão por faixa de coleta</div>
          <div style="display:flex; flex-direction:column; gap:12px;">${faixaRows}</div>
          ${g.neverKm > 0 ? `<div style="margin-top:16px; padding-top:13px; border-top:1px solid #eeece2; font-size:11px; color:#8b9189;">${FN1(g.neverKm)} km nunca coletados no período.</div>` : ''}
        </div>
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; min-width:0; display:flex; flex-direction:column; overflow:hidden;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Ruas com menor coleta</div>
          ${worstRuas.length ? `${ruasHeader}<div style="display:flex; flex-direction:column;">${ruasRows}</div>`
            : `<div style="font-size:11px; color:#8b9189; padding:20px 0; text-align:center;">Este período não traz nomes de rua — indicador não disponível</div>`}
        </div>
      </div>

      ${footer(`Fonte: sistema de monitoramento de coleta de resíduos · ${ctx.header.municipioUf}`, ctx.pageNums.detalhes, ctx.pageNums.total)}
    `);
  }

  function pageComparativo(ctx) {
    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.title}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Percentual diário e comparação por dia da semana</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">${ctx.header.municipioUf} · Fonte: série diária do painel de monitoramento</div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">${ctx.header.municipioUf}</div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 20px 26px 20px;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:4px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16;">Percentual de coleta por dia — ${ctx.header.mesNome.toLowerCase()}/${ctx.header.ano}</div>
          <div style="display:flex; flex-direction:row; gap:14px; align-items:center;">
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#1f7a4d; display:inline-block;"></span>demais dias</span>
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#c1432b; display:inline-block;"></span>5 dias mais baixos</span>
          </div>
        </div>
        ${ctx.dailyBarsSvg}
      </div>

      <div style="display:flex; flex-direction:row; gap:14px; flex:1 1 auto; min-height:0;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 20px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:2px;">Percentual médio por dia da semana</div>
          <div style="font-size:10.5px; color:#8b9189; margin-bottom:6px;">média das ocorrências de cada dia no período</div>
          ${ctx.weekdaySvg}
        </div>
      </div>

      <div style="display:flex; flex-direction:row; gap:14px;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Informações relevantes</div>
          <div style="display:flex; flex-direction:column; gap:9px;">${bulletList(ctx.comparativoBullets)}</div>
        </div>
      </div>

      ${footer(`Fonte: série diária do painel de monitoramento · ${ctx.header.municipioUf}`, ctx.pageNums.comparativo, ctx.pageNums.total)}
    `);
  }

  function compareCard(label, prevVal, currVal, opts) {
    opts = opts || {};
    const unit = opts.unit || '';
    const higherIsBetter = opts.higherIsBetter !== false;
    const fmt = opts.fmt || (v => FN1(v));
    const delta = currVal - prevVal;
    const neutral = Math.abs(delta) < (opts.epsilon || 0.05);
    const improved = higherIsBetter ? delta > 0 : delta < 0;
    const color = neutral ? '#8b9189' : (improved ? '#1f7a4d' : '#c1432b');
    const arrow = neutral ? '—' : (delta > 0 ? '▲' : '▼');
    const deltaUnit = opts.deltaUnit || (unit === '%' ? ' p.p.' : unit);
    const deltaText = neutral ? 'estável' : `${arrow} ${fmt(Math.abs(delta))}${deltaUnit}`;
    return `<div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:13px 14px; display:flex; flex-direction:column; gap:7px;">
      <div style="font-size:9.5px; font-weight:600; letter-spacing:0.05em; color:#5c6560; text-transform:uppercase; line-height:12px; min-height:24px; display:flex; align-items:flex-end;">${label}</div>
      <div style="display:flex; flex-direction:row; align-items:baseline; gap:7px;">
        <div style="font-family:'IBM Plex Mono',monospace; font-size:12.5px; color:#8b9189; white-space:nowrap;">${fmt(prevVal)}${unit}</div>
        <div style="color:#c7c3b4; font-size:12px;">→</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:18px; font-weight:700; color:#141a16; white-space:nowrap;">${fmt(currVal)}${unit}</div>
      </div>
      <div style="font-size:10.5px; font-weight:600; color:${color};">${deltaText}</div>
    </div>`;
  }

  function sectorDeltaRows(entries) {
    if (!entries.length) return `<div style="font-size:10.5px; color:#8b9189;">sem dados</div>`;
    return entries.map(([name, delta]) => `
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:center; gap:8px;">
        <span style="font-size:11px; color:#3d443f; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1 1 auto; min-width:0;">${name}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11px; font-weight:700; color:${delta >= 0 ? '#1f7a4d' : '#c1432b'}; white-space:nowrap; flex:0 0 auto;">${delta >= 0 ? '+' : '−'}${FN1(Math.abs(delta))} pp</span>
      </div>`).join('');
  }

  function dualBarCompare(prevVal, currVal) {
    const barW = v => Math.max(0, Math.min(100, v));
    const improved = currVal >= prevVal;
    return `<div style="display:flex; flex-direction:column; gap:7px;">
      <div style="display:flex; flex-direction:row; align-items:center; gap:10px;">
        <span style="font-size:10px; color:#8b9189; width:92px; flex:0 0 auto;">mês anterior</span>
        <div style="flex:1 1 auto; height:16px; background:#eeece2; border-radius:100px; overflow:hidden;">
          <div style="width:${barW(prevVal)}%; height:100%; background:#c7c3b4;"></div>
        </div>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:#5c6560; width:54px; text-align:right;">${FN1(prevVal)}%</span>
      </div>
      <div style="display:flex; flex-direction:row; align-items:center; gap:10px;">
        <span style="font-size:10px; color:#8b9189; width:92px; flex:0 0 auto;">mês atual</span>
        <div style="flex:1 1 auto; height:16px; background:#eeece2; border-radius:100px; overflow:hidden;">
          <div style="width:${barW(currVal)}%; height:100%; background:${improved ? '#1f7a4d' : '#c1432b'};"></div>
        </div>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:13px; font-weight:700; color:#141a16; width:54px; text-align:right;">${FN1(currVal)}%</span>
      </div>
    </div>`;
  }

  function monthlyDeltaHighlights(monthsData) {
    const MS = Charts.MONTH_SHORT;
    const present = [...Array(12).keys()].filter(i => monthsData[i] != null);
    const bullets = [];
    if (present.length < 2) {
      bullets.push({
        color: '#8b9189', text: present.length === 1
          ? 'Apenas um mês registrado até agora — o comparativo fica mais completo conforme os meses forem fechando.'
          : 'Nenhum mês registrado ainda. Preencha o histórico no painel de "Histórico mensal" para habilitar a comparação.'
      });
      return bullets;
    }
    let bestUp = null, bestDown = null;
    for (let k = 1; k < present.length; k++) {
      const prevI = present[k - 1], curI = present[k];
      if (curI !== prevI + 1) continue;
      const delta = monthsData[curI] - monthsData[prevI];
      if (!bestUp || delta > bestUp.delta) bestUp = { delta, from: prevI, to: curI };
      if (!bestDown || delta < bestDown.delta) bestDown = { delta, from: prevI, to: curI };
    }
    if (bestUp && bestUp.delta > 0) {
      bullets.push({ color: '#1f7a4d', text: `Maior alta do ano: <b>${MS[bestUp.from]} → ${MS[bestUp.to]}</b> (+${FN1(bestUp.delta)} p.p.)` });
    }
    if (bestDown && bestDown.delta < 0) {
      bullets.push({ color: '#c1432b', text: `Maior queda do ano: <b>${MS[bestDown.from]} → ${MS[bestDown.to]}</b> (${FN1(bestDown.delta)} p.p.)` });
    }
    const avg = present.reduce((s, i) => s + monthsData[i], 0) / present.length;
    bullets.push({ color: '#8b9189', text: `Média dos ${present.length} mês(es) com dado registrado: <b>${FN1(avg)}%</b>` });
    const missing = [...Array(12).keys()].filter(i => monthsData[i] == null);
    if (missing.length) {
      bullets.push({ color: '#8b9189', text: `Sem dado registrado: ${missing.map(i => MS[i]).join(', ')}` });
    }
    return bullets;
  }

  function pageComparativoAnual(ctx) {
    const monthsData = ctx.historicoAno || Array(12).fill(null);
    const chart = Charts.monthlyBarsSvg(monthsData, ctx.header.mes - 1);
    const highlights = monthlyDeltaHighlights(monthsData);

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.title}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Comparativo mensal — ${ctx.header.ano}</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">${ctx.header.municipioUf} · Taxa geral de coleta, mês a mês</div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">${ctx.header.municipioUf}</div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:18px 20px 26px 20px;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:4px;">Taxa geral de coleta por mês — ${ctx.header.ano}</div>
        <div style="font-size:10.5px; color:#8b9189; margin-bottom:8px;">meses sem percentual registrado no histórico aparecem como "sem dado"</div>
        ${chart.svg}
      </div>

      <div style="display:flex; flex-direction:row; gap:14px;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Destaques do ano</div>
          <div style="display:flex; flex-direction:column; gap:10px;">${bulletList(highlights)}</div>
        </div>
      </div>

      ${footer(`Fonte: histórico mensal registrado no sistema · ${ctx.header.municipioUf}`, ctx.pageNums.comparativoAnual, ctx.pageNums.total)}
    `);
  }

  function pageMesAnterior(ctx) {
    const g = ctx.geral, p = ctx.prevGeral;
    const kpis = [
      compareCard('Taxa geral de coleta', p.overall, g.overall, { unit: '%' }),
      compareCard('Nunca coletado', p.pctNever, g.pctNever, { unit: '%', higherIsBetter: false }),
      compareCard('Pontos viciados', p.pontosViciados, g.pontosViciados, { unit: '', higherIsBetter: false, fmt: FNI }),
      compareCard('Setores ativos', p.nSectors, g.nSectors, { unit: '', fmt: FNI }),
      compareCard('Veículos em operação', p.nVehicles, g.nVehicles, { unit: '', fmt: FNI }),
    ];

    const { improved, worsened } = Narrative.sectorDeltas(g, p);

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.title}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Comparativo mensal — mês atual vs. mês anterior</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">${ctx.header.municipioUf} · <b>${ctx.prevHeader.mesNome}/${ctx.prevHeader.ano}</b> → <b>${ctx.header.mesNome}/${ctx.header.ano}</b></div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">${ctx.header.municipioUf}</div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:10px;">${kpis.join('')}</div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 20px;">
        <div style="font-size:12px; font-weight:700; color:#141a16; margin-bottom:10px;">Taxa geral de coleta — ${ctx.prevHeader.mesNome}/${ctx.prevHeader.ano} vs. ${ctx.header.mesNome}/${ctx.header.ano}</div>
        ${dualBarCompare(p.overall, g.overall)}
      </div>

      <div style="display:flex; flex-direction:row; gap:16px; flex:1 1 auto; min-height:0;">
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; overflow:hidden;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Setores — maiores variações em relação ao mês anterior</div>
          <div style="font-size:10px; font-weight:700; color:#1f7a4d; text-transform:uppercase; letter-spacing:.04em; margin-bottom:6px;">Maior evolução</div>
          <div style="display:flex; flex-direction:column; gap:6px; margin-bottom:14px;">${sectorDeltaRows(improved)}</div>
          <div style="font-size:10px; font-weight:700; color:#c1432b; text-transform:uppercase; letter-spacing:.04em; margin-bottom:6px;">Maior queda</div>
          <div style="display:flex; flex-direction:column; gap:6px;">${sectorDeltaRows(worsened)}</div>
        </div>
        <div style="flex:1 1 0; background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; overflow:hidden;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Destaques do comparativo</div>
          <div style="display:flex; flex-direction:column; gap:10px;">${bulletList(ctx.mesAnteriorBullets)}</div>
        </div>
      </div>

      ${footer(`Fonte: fechamentos mensais consecutivos · ${ctx.header.municipioUf}`, ctx.pageNums.mesAnterior, ctx.pageNums.total)}
    `);
  }

  function dayColor(pct) {
    const c = Maps.CAT_COLOR;
    if (pct >= 80) return c['80-100'];
    if (pct >= 60) return c['60-80'];
    if (pct >= 40) return c['40-60'];
    if (pct >= 20) return c['20-40'];
    return c['0-20'];
  }

  function dayGrid(dates, pcts, bestI, worstI) {
    const cells = dates.map((ds, i) => {
      const pct = pcts[i];
      const dt = new Date(ds + 'T00:00:00');
      const dayNum = String(dt.getDate()).padStart(2, '0');
      const wd = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'][dt.getDay()];
      const color = dayColor(pct);
      const isBest = i === bestI, isWorst = i === worstI;
      const textColor = (color === '#e6c400' || color === '#ffa500') ? '#141a16' : '#ffffff';
      const ring = isBest ? 'box-shadow:inset 0 0 0 2.5px #141a16;' : isWorst ? 'box-shadow:inset 0 0 0 2.5px #ffffff;' : '';
      const badge = isBest
        ? `<div style="position:absolute; top:2px; right:2px; width:13px; height:13px; border-radius:100px; background:#141a16; color:#fff; font-size:9px; font-weight:800; display:flex; align-items:center; justify-content:center; line-height:1;">&#10003;</div>`
        : isWorst
          ? `<div style="position:absolute; top:2px; right:2px; width:13px; height:13px; border-radius:100px; background:#ffffff; color:#c1432b; font-size:9px; font-weight:800; display:flex; align-items:center; justify-content:center; line-height:1;">!</div>`
          : '';
      return `<div style="position:relative; flex:1 1 0; min-width:0; background:${color}; border-radius:8px; padding:7px 3px; display:flex; flex-direction:column; align-items:center; gap:2px; ${ring}">
        ${badge}
        <div style="font-size:8px; font-weight:700; color:${textColor}; opacity:0.85; text-transform:uppercase;">${wd}</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:12.5px; font-weight:700; color:${textColor};">${dayNum}</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:10px; font-weight:600; color:${textColor};">${FN1(pct)}%</div>
      </div>`;
    }).join('');
    return `<div style="display:flex; flex-direction:row; gap:4px;">${cells}</div>`;
  }

  function projColor(pct) {
    const v = Math.round(pct * 10) / 10;
    if (v < 82) return '#c1432b';
    if (v <= 90) return '#e6c400';
    return '#1f7a4d';
  }

  function projectionCard(proj) {
    if (!proj) {
      return `<div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
        <div style="font-size:12px; font-weight:700; color:#141a16; margin-bottom:6px;">Projeção de fechamento do mês</div>
        <div style="font-size:11px; color:#8b9189;">Dados insuficientes para projetar (mínimo de 2 dias com série diária).</div>
      </div>`;
    }
    if (proj.method === 'periodo-completo') {
      return `<div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
        <div style="font-size:12px; font-weight:700; color:#141a16; margin-bottom:6px;">Fechamento do mês</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:30px; font-weight:700; color:${projColor(proj.currentAvg)};">${FN1(proj.currentAvg)}%</div>
        <div style="font-size:10.5px; color:#8b9189; margin-top:4px;">período já cobre todos os dias operacionais do mês</div>
      </div>`;
    }
    const trendColor = projColor(proj.projectedAvg);
    return `<div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; display:flex; flex-direction:column; gap:7px;">
      <div style="font-size:12px; font-weight:700; color:#141a16;">Projeção de fechamento do mês</div>
      <div style="font-family:'IBM Plex Mono',monospace; font-size:32px; font-weight:700; color:${trendColor};">${FN1(proj.projectedAvg)}%</div>
      <div style="font-size:10.5px; color:#8b9189;">taxa geral do período: <b style="color:#141a16;">${FN1(proj.currentAvg)}%</b> · mantida nos ${proj.remainingDays} dia(s) restante(s) do mês</div>
      <div style="font-size:9.5px; color:#8b9189; line-height:1.4; padding-top:6px; border-top:1px solid #eeece2;">Metodologia: média de seg. a sáb. do período (${proj.daysWithData} dia(s) com percentual registrado) mantida nos ${proj.remainingDays} dias operacionais restantes de um mês com ${proj.opDaysInMonth} dias operacionais (excluindo domingos). Estimativa sujeita a variação — não é um valor garantido.</div>
    </div>`;
  }

  function pageShellLandscape(inner) {
    return `<div style="width:1123px; height:794px; background:#f5f4ee; font-family:'Public Sans', system-ui, sans-serif; color:#1c231f; padding:30px 44px; display:flex; flex-direction:column; gap:13px; position:relative; overflow:hidden;">${inner}</div>`;
  }

  function pageParcial(ctx) {
    const g = ctx.geral;
    const kpis = [
      ['Taxa geral de coleta', FN1(g.overall) + '%', '#1f7a4d', 22],
      ['Extensão monitorada', Math.round(g.totalKm).toLocaleString('pt-BR') + ' km', '#141a16', 18],
      ['Setores ativos', g.nSectors, '#141a16', 22],
      ['Veículos em operação', g.nVehicles, '#141a16', 22],
    ];
    const kpiHtml = kpis.map(([label, val, color, size]) => `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; gap:4px;">
        <div style="font-size:9px; font-weight:600; letter-spacing:0.05em; color:#5c6560; text-transform:uppercase; line-height:11px; min-height:20px; display:flex; align-items:flex-end;">${label}</div>
        <div style="font-family:'IBM Plex Mono', monospace; font-size:${size}px; font-weight:600; color:${color}; white-space:nowrap;">${val}</div>
      </div>`).join('');

    const hasDailyInfo = g.hasDaily && ctx.trendInfo;
    const dailySection = hasDailyInfo ? `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 16px;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:9px;">
          <div style="font-size:12px; font-weight:700; color:#141a16;">Percentual de coleta por dia</div>
        </div>
        ${dayGrid(g.dates, g.pcts, ctx.trendInfo.bestI, ctx.trendInfo.worstI)}
        <div style="display:flex; flex-direction:row; gap:16px; margin-top:9px; font-size:10.5px; color:#5c6560;">
          <span><span style="display:inline-flex; align-items:center; justify-content:center; width:13px; height:13px; border-radius:100px; background:#141a16; color:#fff; font-size:9px; font-weight:800; margin-right:5px;">&#10003;</span>Melhor dia: <b style="color:#141a16;">${Narrative.dateBR(g.dates[ctx.trendInfo.bestI])} (${FN1(g.pcts[ctx.trendInfo.bestI])}%)</b></span>
          <span><span style="display:inline-flex; align-items:center; justify-content:center; width:13px; height:13px; border-radius:100px; background:#fff; border:1.5px solid #c1432b; color:#c1432b; font-size:9px; font-weight:800; margin-right:5px;">!</span>Pior dia: <b style="color:#141a16;">${Narrative.dateBR(g.dates[ctx.trendInfo.worstI])} (${FN1(g.pcts[ctx.trendInfo.worstI])}%)</b></span>
        </div>
      </div>
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:12px 16px; flex:1 1 auto; min-height:0; display:flex; flex-direction:column;">
        <div style="font-size:12px; font-weight:700; color:#141a16; margin-bottom:2px;">Média por dia da semana</div>
        <div style="width:100%; flex:1 1 auto; min-height:0;">${ctx.weekdaySvg}</div>
        <div style="font-size:10.5px; color:#5c6560; line-height:1.45; padding-top:8px; margin-top:2px; border-top:1px solid #eeece2;">${Narrative.weekdayInsight(ctx.wdAvg, ctx.weekdayInfo)}</div>
      </div>` : `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:24px 20px; flex:1 1 auto; display:flex; align-items:center; justify-content:center;">
        <div style="font-size:12px; color:#8b9189; text-align:center; max-width:440px;">Este período não trouxe série diária — percentual por dia, média por dia da semana e projeção de fechamento não estão disponíveis para este intervalo. Os indicadores agregados acima refletem o período consolidado.</div>
      </div>`;

    const improvementBullets = hasDailyInfo ? Narrative.improvementPoints(g, ctx.trendInfo, ctx.weekdayInfo, ctx.wdAvg, ctx.projection).slice(0, 2) : [];
    const destaquesPriority = ['secRank', 'pontosViciados'];
    const destaquesSelected = destaquesPriority
      .map(t => (ctx.mainBullets || []).find(b => b.type === t))
      .filter(Boolean);
    for (const b of (ctx.mainBullets || [])) {
      if (destaquesSelected.length >= 2) break;
      if (!destaquesSelected.includes(b)) destaquesSelected.push(b);
    }
    const rightCol = hasDailyInfo ? `
      ${projectionCard(ctx.projection)}
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:12px 16px; flex:1 1 auto; min-height:0; display:flex; flex-direction:column; gap:8px; overflow:hidden;">
        <div>
          <div style="font-size:11.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Destaques do período</div>
          <div style="display:flex; flex-direction:column; gap:6px;">${bulletList(destaquesSelected)}</div>
        </div>
        <div style="padding-top:7px; border-top:1px solid #eeece2;">
          <div style="font-size:11.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Pontos de melhoria</div>
          <div style="display:flex; flex-direction:column; gap:6px;">${bulletList(improvementBullets)}</div>
        </div>
      </div>` : `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 16px; flex:1 1 auto; min-height:0;">
        <div style="font-size:12px; font-weight:700; color:#141a16; margin-bottom:8px;">Destaques do período</div>
        <div style="display:flex; flex-direction:column; gap:9px;">${bulletList((ctx.mainBullets || []).slice(0, 5))}</div>
      </div>`;

    return pageShellLandscape(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:flex-start;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:10.5px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">${ctx.header.kicker}</div>
          <div style="font-size:26px; font-weight:800; line-height:1.05; color:#141a16;">${ctx.header.title}</div>
          <div style="font-size:12.5px; color:#5c6560; font-weight:500;">${ctx.header.municipioUf} &nbsp;·&nbsp; Monitoramento de coleta de resíduos domiciliares</div>
        </div>
        <div style="display:flex; flex-direction:column; align-items:flex-end; gap:6px;">
          <div style="border:1.5px solid #1f7a4d; color:#1f7a4d; font-weight:700; font-size:12px; padding:6px 13px; border-radius:100px; white-space:nowrap;">${ctx.header.periodLabel}</div>
          <div style="font-size:10.5px; color:#8b9189;">${g.nDays} dias operacionais no período</div>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:10px;">${kpiHtml}</div>

      <div style="display:flex; flex-direction:row; gap:16px; flex:1 1 auto; min-height:0;">
        <div style="flex:1 1 660px; display:flex; flex-direction:column; gap:12px; min-width:0;">
          ${dailySection}
        </div>
        <div style="flex:0 0 300px; display:flex; flex-direction:column; gap:12px; min-width:0;">
          ${rightCol}
        </div>
      </div>

      ${footer(`Fonte: sistema de monitoramento de coleta de resíduos · ${ctx.header.municipioUf}`, ctx.pageNums.parcial, ctx.pageNums.total)}
    `);
  }

  function diretoriaRankingRows(ranked) {
    return ranked.map(c => {
      const pct = c.g.overall;
      const ok = pct >= 80;
      const barColor = ok ? '#1f7a4d' : '#ffa500';
      const textColor = ok ? '#1f7a4d' : '#c1432b';
      return `<div style="display:grid; grid-template-columns:220px 1fr 60px; align-items:center; gap:10px;">
        <span style="font-size:11.5px; font-weight:700; color:#141a16; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${Consolidado.label(c)}</span>
        <div style="height:14px; border-radius:4px; background:#eeece2; position:relative;"><div style="height:14px; width:${Math.max(0, Math.min(100, pct))}%; border-radius:4px; background:${barColor};"></div></div>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:12.5px; font-weight:600; color:${textColor}; text-align:right;">${FN1(pct)}%</span>
      </div>`;
    }).join('');
  }

  function pageDiretoriaMain(ctx) {
    const { cities, agg } = ctx;
    const ranked = Consolidado.ranking(cities);
    const kpis = [
      ['Municípios monitorados', FNI(agg.n), '#141a16', 24],
      ['Taxa média entre municípios', FN1(agg.avgOverall) + '%', '#1f7a4d', 24],
      ['Extensão monitorada', Math.round(agg.totalKm).toLocaleString('pt-BR') + ' km', '#141a16', 20],
      ['Setores monitorados', FNI(agg.totalSectors), '#141a16', 24],
      ['Veículos em operação', FNI(agg.totalVehicles), '#141a16', 24],
    ];
    const kpiHtml = kpis.map(([label, val, color, size]) => `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 14px; display:flex; flex-direction:column; gap:6px;">
        <div style="font-size:10.5px; font-weight:600; letter-spacing:0.06em; color:#5c6560; text-transform:uppercase; line-height:13px; min-height:26px; display:flex; align-items:flex-end;">${label}</div>
        <div style="font-family:'IBM Plex Mono', monospace; font-size:${size}px; font-weight:600; color:${color}; white-space:nowrap;">${val}</div>
      </div>`).join('');

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:flex-start;">
        <div style="display:flex; flex-direction:column; gap:6px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">Fechamento consolidado · Diretoria</div>
          <div style="font-size:33px; font-weight:800; line-height:1.05; color:#141a16;">${ctx.header.title}</div>
          <div style="font-size:14px; color:#5c6560; font-weight:500;">Visão geral consolidada — ${agg.n} município(s) monitorado(s)</div>
        </div>
        <div style="display:flex; flex-direction:column; align-items:flex-end; gap:8px;">
          <div style="border:1.5px solid #1f7a4d; color:#1f7a4d; font-weight:700; font-size:13px; padding:7px 14px; border-radius:100px; white-space:nowrap;">${ctx.header.periodLabel}</div>
          <div style="font-size:11px; color:#8b9189;">Painel de monitoramento de coleta de resíduos</div>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:12px;">${kpiHtml}</div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:18px 20px; flex:1 1 auto; display:flex; flex-direction:column; overflow:hidden;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:14px;">
          <div style="font-size:13px; font-weight:700; color:#141a16;">Ranking — taxa geral de coleta por município</div>
          <div style="display:flex; flex-direction:row; gap:12px;">
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#1f7a4d; display:inline-block;"></span>dentro da meta (≥80%)</span>
            <span style="display:flex; flex-direction:row; align-items:center; gap:5px; font-size:10.5px; color:#5c6560;"><span style="width:9px; height:9px; border-radius:2px; background:#ffa500; display:inline-block;"></span>abaixo da meta</span>
          </div>
        </div>
        <div style="display:flex; flex-direction:column; gap:13px;">${diretoriaRankingRows(ranked)}</div>
      </div>

      ${footer(`Fonte: relatórios mensais de fechamento por município · ${ctx.header.mesNome}/${ctx.header.ano}`, ctx.pageNums.main, ctx.pageNums.total)}
    `);
  }

  function diretoriaTableHeader(cols) {
    return `<div style="display:grid; grid-template-columns:${cols.widths}; gap:6px; padding:0 8px 8px 8px; border-bottom:1.5px solid #d8d4c6;">
      ${cols.labels.map((l, i) => `<span style="font-size:9.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:.03em; ${i > 0 ? 'text-align:right;' : ''}">${l}</span>`).join('')}
    </div>`;
  }

  function pageDiretoriaDetalhes(ctx) {
    const { cities } = ctx;
    const ranked = Consolidado.ranking(cities);
    const rows = ranked.map((c, i) => {
      const belowMeta = c.g.overall < 80;
      const bg = belowMeta ? 'background:#fdf1ec; border-radius:6px;' : (i % 2 === 0 ? 'background:#f7f9f7;' : '');
      const overallColor = belowMeta ? '#c1432b' : '#1f7a4d';
      return `<div style="display:grid; grid-template-columns:2.3fr 0.8fr 0.6fr 0.55fr 0.85fr 0.5fr; gap:6px; padding:9px 8px; align-items:center; ${bg}">
        <span style="font-size:11.5px; font-weight:700; color:#141a16; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${Consolidado.label(c)}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:12px; font-weight:600; color:${overallColor}; text-align:right;">${FN1(c.g.overall)}%</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11.5px; color:#3d443f; text-align:right;">${c.g.nSectors}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11.5px; color:#3d443f; text-align:right;">${c.g.nVehicles}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11.5px; color:#3d443f; text-align:right;">${Math.round(c.g.totalKm).toLocaleString('pt-BR')} km</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:11.5px; color:#3d443f; text-align:right;">${c.g.nDays}</span>
      </div>`;
    }).join('');

    const destaques = Consolidado.detalhesHighlights(cities);

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">Fechamento consolidado — ${ctx.header.mesNome} ${ctx.header.ano}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Comparativo entre municípios e destaques</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">Fonte: relatórios mensais de fechamento por município</div>
        </div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Indicadores por município — ordenado por taxa geral</div>
        ${diretoriaTableHeader({ widths: '2.3fr 0.8fr 0.6fr 0.55fr 0.85fr 0.5fr', labels: ['Município', 'Taxa geral', 'Setores', 'Veíc.', 'Extensão', 'Dias'] })}
        <div style="display:flex; flex-direction:column;">${rows}</div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; flex:1 1 auto; overflow:hidden;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Destaques do fechamento</div>
        <div style="display:flex; flex-direction:column; gap:9px;">${bulletList(destaques)}</div>
      </div>

      ${footer(`Fonte: relatórios mensais de fechamento por município · ${ctx.header.mesNome}/${ctx.header.ano}`, ctx.pageNums.detalhes, ctx.pageNums.total)}
    `);
  }

  function pageDiretoriaComparativoAnual(ctx) {
    const { cities, historicoRede } = ctx;
    const MS = Charts.MONTH_SHORT;
    const curIdx = (ctx.header.mes || 1) - 1;
    const monthsAvg = (historicoRede && historicoRede.monthsAvg) ? historicoRede.monthsAvg : Array(12).fill(null);
    const monthsCount = (historicoRede && historicoRede.monthsCount) ? historicoRede.monthsCount : Array(12).fill(0);
    const cityRows = (historicoRede && historicoRede.cityRows) ? historicoRede.cityRows : [];
    const chart = Charts.monthlyBarsSvg(monthsAvg, curIdx);
    const present = chart.present;

    const avgAnoRede = present.length
      ? present.reduce((s, i) => s + monthsAvg[i], 0) / present.length
      : null;
    const curVal = monthsAvg[curIdx];
    const prevIdx = curIdx > 0 ? curIdx - 1 : -1;
    const prevVal = prevIdx >= 0 ? monthsAvg[prevIdx] : null;
    const curDelta = (curVal != null && prevVal != null) ? (curVal - prevVal) : null;
    const bestI = chart.bestI;
    const worstI = chart.worstI;

    const curSub = curDelta != null
      ? `<span style="color:${curDelta >= 0 ? '#1f7a4d' : '#c1432b'}; font-weight:700;">${curDelta >= 0 ? '+' : '−'}${FN1(Math.abs(curDelta))} p.p.</span> vs ${MS[prevIdx]}`
      : `${monthsCount[curIdx] || 0} cidade(s) na base`;

    const kpiCards = [
      {
        label: 'Média anual das cidades',
        val: avgAnoRede != null ? `${FN1(avgAnoRede)}%` : '—',
        color: '#1f7a4d',
        sub: `${present.length} de 12 mês(es) com dado`,
      },
      {
        label: `Mês atual (${MS[curIdx]})`,
        val: curVal != null ? `${FN1(curVal)}%` : '—',
        color: '#141a16',
        sub: curSub,
      },
      {
        label: 'Melhor mês do ano',
        val: bestI >= 0 ? `${MS[bestI]} · ${FN1(monthsAvg[bestI])}%` : '—',
        color: '#1f7a4d',
        sub: bestI >= 0 ? `${monthsCount[bestI]} cidade(s) registrada(s)` : 'sem dado',
      },
      {
        label: 'Menor mês do ano',
        val: worstI >= 0 ? `${MS[worstI]} · ${FN1(monthsAvg[worstI])}%` : '—',
        color: (worstI >= 0 && present.length > 1) ? '#c1432b' : '#5c6560',
        sub: worstI >= 0 ? `${monthsCount[worstI]} cidade(s) registrada(s)` : 'sem dado',
      },
    ].map(k => `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; gap:3px;">
        <div style="font-size:9px; font-weight:700; letter-spacing:0.06em; color:#5c6560; text-transform:uppercase;">${k.label}</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:15px; font-weight:700; color:${k.color}; white-space:nowrap;">${k.val}</div>
        <div style="font-size:9px; color:#8b9189; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${k.sub}</div>
      </div>`).join('');

    const valColor = v => {
      if (v == null) return '#b5b8b2';
      if (v >= 80) return '#1f7a4d';
      if (v >= 60) return '#a8650c';
      return '#c1432b';
    };
    const gridCols = '1.85fr repeat(12, 0.56fr) 0.7fr';

    const matrixHeader = `
      <div style="display:grid; grid-template-columns:${gridCols}; gap:2px; padding:4px 6px; border-bottom:1px solid #e3e0d3; align-items:center;">
        <span style="font-size:8.5px; font-weight:700; color:#5c6560; text-transform:uppercase; letter-spacing:0.04em;">Município</span>
        ${MS.map((m, idx) => `<span style="font-size:8.5px; font-weight:${idx === curIdx ? '800' : '700'}; color:${idx === curIdx ? '#1f7a4d' : '#5c6560'}; text-align:right;">${m}</span>`).join('')}
        <span style="font-size:8.5px; font-weight:800; color:#141a16; text-align:right;">Média</span>
      </div>`;

    const matrixRows = cityRows.map((r, i) => {
      const bg = i % 2 === 1 ? 'background:#f7f9f7;' : '';
      const cells = r.months.map((v, idx) => {
        const curBg = idx === curIdx ? 'background:rgba(31,122,77,0.06); border-radius:3px;' : '';
        return `<span style="font-family:'IBM Plex Mono',monospace; font-size:8.5px; font-weight:${idx === curIdx && v != null ? '700' : '500'}; color:${valColor(v)}; text-align:right; padding:1px 2px; ${curBg}">${v != null ? FN1(v) : '—'}</span>`;
      }).join('');
      return `
        <div style="display:grid; grid-template-columns:${gridCols}; gap:2px; padding:3.5px 6px; align-items:center; ${bg}">
          <span style="font-size:9.5px; font-weight:700; color:#141a16; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${r.label}</span>
          ${cells}
          <span style="font-family:'IBM Plex Mono',monospace; font-size:8.5px; font-weight:700; color:${valColor(r.avgAno)}; text-align:right;">${r.avgAno != null ? FN1(r.avgAno) + '%' : '—'}</span>
        </div>`;
    }).join('');

    const summaryRow = `
      <div style="display:grid; grid-template-columns:${gridCols}; gap:2px; padding:5px 6px; align-items:center; background:#edf5f0; border-top:1.5px solid #1f7a4d; border-radius:0 0 6px 6px; margin-top:2px;">
        <span style="font-size:9.5px; font-weight:800; color:#141a16;">Média das cidades</span>
        ${monthsAvg.map((v, idx) => `<span style="font-family:'IBM Plex Mono',monospace; font-size:8.5px; font-weight:800; color:${idx === curIdx ? '#141a16' : valColor(v)}; text-align:right; padding:0 2px;">${v != null ? FN1(v) : '—'}</span>`).join('')}
        <span style="font-family:'IBM Plex Mono',monospace; font-size:9px; font-weight:800; color:#1f7a4d; text-align:right;">${avgAnoRede != null ? FN1(avgAnoRede) + '%' : '—'}</span>
      </div>`;

    const countRow = `
      <div style="display:grid; grid-template-columns:${gridCols}; gap:2px; padding:3px 6px; align-items:center;">
        <span style="font-size:8px; font-weight:600; color:#8b9189;">Cidades na base</span>
        ${monthsCount.map(n => `<span style="font-family:'IBM Plex Mono',monospace; font-size:8px; color:#8b9189; text-align:right; padding:0 2px;">${n > 0 ? n : '—'}</span>`).join('')}
        <span style="font-family:'IBM Plex Mono',monospace; font-size:8px; color:#8b9189; text-align:right;">${cities.length}</span>
      </div>`;

    // Destaques executivos da rede
    const highlights = [];
    if (present.length >= 2) {
      let bestUp = null, bestDown = null;
      for (let k = 1; k < present.length; k++) {
        const pI = present[k - 1], cI = present[k];
        if (cI !== pI + 1) continue;
        const d = monthsAvg[cI] - monthsAvg[pI];
        if (!bestUp || d > bestUp.delta) bestUp = { delta: d, from: pI, to: cI };
        if (!bestDown || d < bestDown.delta) bestDown = { delta: d, from: pI, to: cI };
      }
      if (bestUp && bestUp.delta > 0) {
        highlights.push({ color: '#1f7a4d', text: `Maior avanço mensal da média das cidades: <b>${MS[bestUp.from]} → ${MS[bestUp.to]}</b> (+${FN1(bestUp.delta)} p.p.).` });
      }
      if (bestDown && bestDown.delta < 0) {
        highlights.push({ color: '#c1432b', text: `Maior recuo mensal da média das cidades: <b>${MS[bestDown.from]} → ${MS[bestDown.to]}</b> (−${FN1(Math.abs(bestDown.delta))} p.p.).` });
      }
      if (bestI >= 0 && worstI >= 0 && bestI !== worstI) {
        const amp = monthsAvg[bestI] - monthsAvg[worstI];
        highlights.push({ color: '#1f7a4d', text: `Amplitude anual da rede: <b>${FN1(amp)} p.p.</b> entre ${MS[worstI]} (${FN1(monthsAvg[worstI])}%) e ${MS[bestI]} (${FN1(monthsAvg[bestI])}%).` });
      }
    } else if (present.length === 1) {
      highlights.push({ color: '#8b9189', text: `Apenas <b>${MS[present[0]]}/${ctx.header.ano}</b> possui média registrada (${FN1(monthsAvg[present[0]])}% com ${monthsCount[present[0]]} cidades). Extraia os meses anteriores na aba Histórico Mensal para completar a curva anual.` });
    } else {
      highlights.push({ color: '#8b9189', text: 'Nenhum percentual mensal registrado ainda para este ano. Utilize a aba Histórico Mensal para extrair ou registrar os meses fechados.' });
    }
    const acima80Ano = cityRows.filter(r => r.avgAno != null && r.avgAno >= 80).length;
    if (cityRows.length) {
      highlights.push({ color: '#4f8f6d', text: `<b>${acima80Ano} de ${cityRows.length}</b> município(s) mantêm média anual acumulada igual ou superior a <b>80,0%</b> em ${ctx.header.ano}.` });
    }

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:3px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">Fechamento consolidado — ${ctx.header.mesNome} ${ctx.header.ano}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Comparativo mensal — ${ctx.header.ano}</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">Consolidado das ${cities.length} cidades · Média geral de coleta, mês a mês</div>
        </div>
        <div style="font-size:11px; color:#8b9189; font-weight:600; white-space:nowrap;">Diretoria · ${cities.length} cidades</div>
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 18px 16px 18px;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:2px;">Média geral de coleta das cidades por mês — ${ctx.header.ano}</div>
        <div style="font-size:10px; color:#8b9189; margin-bottom:6px;">média mensal entre os municípios com percentual registrado no histórico · meses sem dado aparecem como "sem dado"</div>
        ${chart.svg}
      </div>

      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:10px;">${kpiCards}</div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:11px 14px;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:5px;">
          <div style="font-size:11.5px; font-weight:700; color:#141a16;">Detalhamento mensal por cidade (%) — ${ctx.header.ano}</div>
          <div style="font-size:9px; color:#8b9189;">verde ≥ 80% · âmbar 60–79,9% · vermelho &lt; 60%</div>
        </div>
        ${matrixHeader}
        <div style="display:flex; flex-direction:column;">${matrixRows}</div>
        ${summaryRow}
        ${countRow}
      </div>

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:11px 16px;">
        <div style="font-size:11.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Destaques do ano — média da rede</div>
        <div style="display:flex; flex-direction:column; gap:5px;">${bulletList(highlights.slice(0, 3))}</div>
      </div>

      ${footer(`Fonte: histórico mensal consolidado das ${cities.length} cidades · ${ctx.header.mesNome}/${ctx.header.ano}`, ctx.pageNums.comparativoAnual, ctx.pageNums.total)}
    `);
  }

  function pageDiretoriaPlanoAcao(ctx) {
    const { cities } = ctx;
    const t = Consolidado.turnoRows(cities);
    const turnoRowsHtml = t.rows.map((r, i) => {
      const bg = i % 2 === 0 ? 'background:#f7f9f7;' : '';
      const diffColor = r.diff >= 0 ? '#1f7a4d' : '#c1432b';
      const diffText = (r.diff >= 0 ? '+' : '−') + FN1(Math.abs(r.diff));
      return `<div style="display:grid; grid-template-columns:1.9fr 0.9fr 0.9fr 1fr; gap:6px; padding:5px 8px; align-items:center; ${bg}">
        <span style="font-size:11px; font-weight:700; color:#141a16; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${Consolidado.label(r.city)}</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10.5px; color:#e08a1e; text-align:right;">${FN1(r.pctD)}%</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10.5px; color:#4c5fe0; text-align:right;">${FN1(r.pctN)}%</span>
        <span style="font-family:'IBM Plex Mono',monospace; font-size:10.5px; font-weight:700; color:${diffColor}; text-align:right;">${diffText}</span>
      </div>`;
    }).join('');

    const turnoSection = t.rows.length ? `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 18px;">
        <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline; margin-bottom:2px;">
          <div style="font-size:12.5px; font-weight:700; color:#141a16;">Desempenho por turno — diurno vs. noturno</div>
          <div style="font-size:11px; color:#8b9189;">média: <span style="color:#e08a1e; font-weight:700;">${FN1(t.avgD)}%</span> diurno · <span style="color:#4c5fe0; font-weight:700;">${FN1(t.avgN)}%</span> noturno</div>
        </div>
        <div style="font-size:10.5px; color:#8b9189; margin-bottom:8px;">${t.rows.length} de ${t.total} município(s) com corte por turno · ordenado pela maior vantagem do noturno sobre o diurno</div>
        ${diretoriaTableHeader({ widths: '1.9fr 0.9fr 0.9fr 1fr', labels: ['Município', 'Diurno', 'Noturno', 'Diferença'] })}
        <div style="display:flex; flex-direction:column;">${turnoRowsHtml}</div>
        ${t.missing.length ? `<div style="font-size:9.5px; color:#8b9189; margin-top:8px;">${t.missing.map(c => Consolidado.label(c)).join(', ')} ${t.missing.length > 1 ? 'não possuem dados segmentados' : 'não possui dados segmentados'} por turno neste ciclo.</div>` : ''}
      </div>` : `
      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:14px 18px;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:6px;">Desempenho por turno — diurno vs. noturno</div>
        <div style="font-size:11px; color:#8b9189;">Nenhum município possui dados segmentados de diurno e noturno neste fechamento.</div>
      </div>`;

    const planoBullets = Consolidado.planoAcaoHighlights(cities);

    return pageShell(`
      ${logoRow(ctx.logoSrc)}
      <div style="display:flex; flex-direction:row; justify-content:space-between; align-items:baseline;">
        <div style="display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; font-weight:700; letter-spacing:0.14em; color:#1f7a4d; text-transform:uppercase;">Fechamento consolidado — ${ctx.header.mesNome} ${ctx.header.ano}</div>
          <div style="font-size:22px; font-weight:800; color:#141a16;">Turnos consolidados e plano de ação</div>
          <div style="font-size:12px; color:#8b9189; font-weight:500;">Fonte: relatórios mensais de fechamento por município</div>
        </div>
      </div>

      ${turnoSection}

      <div style="background:#ffffff; border:1px solid #e3e0d3; border-radius:12px; padding:16px 18px; flex:1 1 auto; overflow:hidden;">
        <div style="font-size:12.5px; font-weight:700; color:#141a16; margin-bottom:10px;">Plano de ação — recomendações por município</div>
        <div style="display:flex; flex-direction:column; gap:9px;">${bulletList(planoBullets)}</div>
      </div>

      ${footer(`Fonte: relatórios mensais de fechamento por município · ${ctx.header.mesNome}/${ctx.header.ano}`, ctx.pageNums.planoAcao, ctx.pageNums.total)}
    `);
  }

  return {
    pageMain, pageTurnos, pageDetalhes, pageComparativo, pageComparativoAnual, pageMesAnterior, pageParcial,
    pageDiretoriaMain, pageDiretoriaDetalhes, pageDiretoriaComparativoAnual, pageDiretoriaPlanoAcao
  };
})();

// =====================================================================
// 9. UI WIRING / ORCHESTRATION (Sistema LC + Arquivos)
// =====================================================================
(() => {
  const state = window.APP_STATE;
  let sourceMode = 'sistema'; // 'sistema' | 'arquivos' | 'historico'
  let tipo = 'fechamento';    // 'fechamento' | 'parcial' | 'diretoria'
  let histExtracting = false;

  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return [...document.querySelectorAll(sel)]; }

  // Defaults para inputs de mês
  const now = new Date();
  const defaultMes = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if ($('#sys-mes')) $('#sys-mes').value = defaultMes;
  if ($('#sys-mes-dir')) $('#sys-mes-dir').value = defaultMes;

  function activeCityInfo() {
    if (sourceMode === 'historico') {
      return historicoCityInfo();
    }
    if (sourceMode === 'sistema') {
      const cid = $('#sys-cidade')?.value || '';
      const found = state.cidades.find(c => c.id === cid);
      if (found) return { id: found.id, municipio: found.nome, uf: found.uf };
    }
    return {
      id: '',
      municipio: ($('#f-municipio')?.value || '').trim(),
      uf: ($('#f-uf')?.value || '').trim().toUpperCase(),
    };
  }

  function historicoCityInfo() {
    const cid = $('#hist-cidade')?.value || $('#sys-cidade')?.value || '';
    const found = state.cidades.find(c => c.id === cid) || state.cidades[0];
    if (found) return { id: found.id, municipio: found.nome, uf: found.uf };
    return { id: '', municipio: '', uf: '' };
  }

  function updateVisibility() {
    const isHist = sourceMode === 'historico';
    const isSys = sourceMode === 'sistema';
    const isDir = tipo === 'diretoria';
    const isParcial = tipo === 'parcial';

    $('#config-panel').style.display = isHist ? 'none' : '';
    $('#sys-config-fields').style.display = isSys ? '' : 'none';
    $('#sistema-panel').style.display = isSys ? '' : 'none';

    $('#municipio-uf-row').style.display = (!isHist && !isSys && !isDir) ? '' : 'none';
    $('#upload-panel').style.display = (!isHist && !isSys && !isDir) ? '' : 'none';
    $('#diretoria-panel').style.display = (!isHist && !isSys && isDir) ? '' : 'none';
    $('#wrap-mesanterior').style.display = (tipo === 'fechamento') ? '' : 'none';

    if (isSys) {
      $('#sys-city-row').style.display = isDir ? 'none' : '';
      $('#sys-options-row').style.display = isDir ? 'none' : '';
      $('#sys-diretoria-mes-row').style.display = isDir ? '' : 'none';
      $('#sys-parcial-row').style.display = isParcial ? '' : 'none';
      $('#sys-mes-ant-wrap').style.display = (tipo === 'fechamento') ? '' : 'none';
      $('#sys-diretoria-cidades-box').style.display = isDir ? '' : 'none';
      $('#sys-planilha-wrap').style.display = isDir ? 'none' : '';
    }

    $('#historico-panel').style.display = isHist ? '' : 'none';
    const repWrap = $('#report-wrap');
    if (repWrap) {
      if (isHist) repWrap.style.display = 'none';
      else repWrap.style.display = '';
    }
    if (isHist) {
      loadHistoricoIntoForm();
    }
  }

  $all('#source-mode-tabs .source-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      $all('#source-mode-tabs .source-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      sourceMode = btn.dataset.source;
      updateVisibility();
    });
  });

  $all('#tipo-toggle button').forEach(btn => {
    btn.addEventListener('click', () => {
      $all('#tipo-toggle button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      tipo = btn.dataset.tipo;
      updateVisibility();
    });
  });

  // Carrega catálogo oficial de cidades do Sistema LC
  async function loadCidadesSistema() {
    try {
      const resp = await fetch('/api/fechamento/cidades');
      if (!resp.ok) return;
      const data = await resp.json();
      state.cidades = data.cidades || [];
      const sel = $('#sys-cidade');
      const histSel = $('#hist-cidade');
      const grid = $('#sys-diretoria-cidades-grid');
      const optionsHtml = state.cidades
        .map(c => `<option value="${c.id}">${c.nome} (${c.uf})</option>`)
        .join('');
      if (sel) sel.innerHTML = optionsHtml;
      if (histSel) histSel.innerHTML = optionsHtml;
      if (grid) {
        grid.innerHTML = state.cidades
          .map(c => `<label class="sys-city-chk"><input type="checkbox" value="${c.id}" checked /><span>${c.nome}/${c.uf}</span></label>`)
          .join('');
      }
      loadHistoricoIntoForm();
    } catch (e) { }
  }

  $('#sys-dir-all')?.addEventListener('click', () => {
    $all('#sys-diretoria-cidades-grid input[type="checkbox"]').forEach(c => { c.checked = true; });
  });
  $('#sys-dir-none')?.addEventListener('click', () => {
    $all('#sys-diretoria-cidades-grid input[type="checkbox"]').forEach(c => { c.checked = false; });
  });
  $('#sys-cidade')?.addEventListener('change', () => {
    const histSel = $('#hist-cidade');
    if (histSel && $('#sys-cidade')?.value) {
      histSel.value = $('#sys-cidade').value;
    }
    loadHistoricoIntoForm();
  });
  $('#hist-cidade')?.addEventListener('change', () => {
    $('#historico-hint').textContent = '';
    loadHistoricoIntoForm();
  });

  // ---- drop zones ----
  function wireDrop(key, inputId, dropId, onAfter) {
    const drop = document.getElementById(dropId);
    const input = document.getElementById(inputId);
    if (!drop || !input) return;
    function setFile(file) {
      state.files[key] = file;
      drop.classList.add('filled');
      drop.querySelector('[data-sub]').textContent = file.name;
      if (onAfter) onAfter();
    }
    input.addEventListener('change', e => { if (e.target.files[0]) setFile(e.target.files[0]); });
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('dragover'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
    drop.addEventListener('drop', e => {
      e.preventDefault(); drop.classList.remove('dragover');
      const f = e.dataTransfer.files[0];
      if (f) setFile(f);
    });
  }
  wireDrop('geral', 'file-geral', 'drop-geral', updateGenerateEnabled);
  wireDrop('diurno', 'file-diurno', 'drop-diurno', updateGenerateEnabled);
  wireDrop('noturno', 'file-noturno', 'drop-noturno', updateGenerateEnabled);
  wireDrop('planilha', 'file-planilha', 'drop-planilha', updateGenerateEnabled);
  wireDrop('mesAnterior', 'file-mesanterior', 'drop-mesanterior', updateGenerateEnabled);
  wireDrop('planilhaSys', 'file-planilha-sys', 'drop-planilha-sys');

  // ---- histórico mensal (aba dedicada + gráfico ao vivo + extração Inlog) ----
  (function buildHistoricoMonthInputs() {
    const grid = document.getElementById('historico-months-grid');
    if (!grid) return;
    grid.innerHTML = '';
    Header.MESES.forEach((nome, i) => {
      const mes = i + 1;
      const card = document.createElement('div');
      card.className = 'hist-month-card';
      card.dataset.mesCard = String(mes);
      card.innerHTML = `
        <div class="hist-month-top">
          <label>${nome.slice(0, 3)}</label>
          <button type="button" class="hist-month-extract-btn" data-mes="${mes}" title="Extrair ${nome} direto da Inlog / Sistema LC">↻</button>
        </div>
        <input type="number" step="0.01" min="0" max="100" placeholder="—" data-mes="${mes}">
        <div class="hist-month-status" data-mes-status="${mes}">sem dado</div>
      `;
      grid.appendChild(card);

      const inp = card.querySelector('input[data-mes]');
      inp.addEventListener('input', () => {
        const hasVal = inp.value.trim() !== '';
        card.classList.toggle('has-value', hasVal);
        const stEl = card.querySelector('.hist-month-status');
        if (stEl) stEl.textContent = hasVal ? 'editado (não salvo)' : 'sem dado';
        renderHistoricoChartPreview();
      });

      const btnEx = card.querySelector('.hist-month-extract-btn');
      btnEx.addEventListener('click', () => {
        if (histExtracting) return;
        extrairHistoricoMeses([mes], true);
      });
    });
  })();
  const historicoAnoInput = document.getElementById('f-historico-ano');
  if (historicoAnoInput) historicoAnoInput.value = new Date().getFullYear();

  function renderHistoricoChartPreview() {
    const { municipio, uf } = historicoCityInfo();
    const ano = parseInt($('#f-historico-ano')?.value, 10) || new Date().getFullYear();
    const previewEl = $('#hist-chart-preview');
    if (!previewEl) return;

    const monthsData = Array(12).fill(null);
    $all('#historico-months-grid input[data-mes]').forEach(inp => {
      const m = parseInt(inp.dataset.mes, 10);
      const raw = inp.value.trim().replace(',', '.');
      if (raw !== '' && !isNaN(Number(raw))) {
        monthsData[m - 1] = Math.max(0, Math.min(100, Number(raw)));
      }
    });

    const today = new Date();
    const currentIdx = (ano === today.getFullYear()) ? today.getMonth() : -1;
    const chart = Charts.monthlyBarsSvg(monthsData, currentIdx);
    previewEl.innerHTML = chart.svg;

    const titleEl = $('#hist-chart-title');
    if (titleEl) {
      titleEl.textContent = municipio
        ? `Taxa geral de coleta por mês — ${ano} · ${municipio}/${uf}`
        : `Taxa geral de coleta por mês — ${ano}`;
    }

    const summaryEl = $('#hist-chart-summary');
    if (summaryEl) {
      const vals = monthsData.filter(v => v !== null);
      if (vals.length) {
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        summaryEl.textContent = `${vals.length}/12 meses · Média: ${avg.toFixed(1).replace('.', ',')}%`;
      } else {
        summaryEl.textContent = '0/12 meses registrados';
      }
    }
  }

  function updateHistMonthButtonsAvailability() {
    const ano = parseInt($('#f-historico-ano')?.value, 10) || new Date().getFullYear();
    const today = new Date();
    const maxMes = (ano < today.getFullYear()) ? 12 : (ano === today.getFullYear() ? today.getMonth() + 1 : 0);
    $all('#historico-months-grid .hist-month-extract-btn').forEach(btn => {
      const m = parseInt(btn.dataset.mes, 10);
      btn.disabled = histExtracting || (m > maxMes);
    });
    const btnFalt = $('#btn-hist-extrair-faltantes');
    const btnTodos = $('#btn-hist-reextrair-todos');
    if (btnFalt) btnFalt.disabled = histExtracting || (ano > today.getFullYear());
    if (btnTodos) btnTodos.disabled = histExtracting || (ano > today.getFullYear());
  }

  function loadHistoricoIntoForm() {
    const { municipio, uf } = historicoCityInfo();
    const ano = parseInt($('#f-historico-ano')?.value, 10);
    if (!municipio || !uf || !ano) {
      renderHistoricoChartPreview();
      return;
    }
    const dados = Historico.getYear(municipio, uf, ano);
    $all('#historico-months-grid input[data-mes]').forEach(inp => {
      const mes = inp.dataset.mes;
      const v = dados[mes];
      const hasVal = (v !== undefined && v !== null && v !== '');
      inp.value = hasVal ? v : '';
      const card = inp.closest('.hist-month-card');
      if (card) {
        card.classList.toggle('has-value', hasVal);
        const stEl = card.querySelector('.hist-month-status');
        if (stEl) stEl.textContent = hasVal ? 'salvo ✓' : 'sem dado';
      }
    });
    updateHistMonthButtonsAvailability();
    renderHistoricoChartPreview();
  }

  async function saveHistoricoFromForm() {
    const { municipio, uf } = historicoCityInfo();
    const ano = parseInt($('#f-historico-ano').value, 10);
    if (!municipio || !uf || !ano) {
      $('#historico-hint').textContent = 'selecione cidade e ano antes de salvar';
      return;
    }
    const dados = {};
    $all('#historico-months-grid input[data-mes]').forEach(inp => {
      const v = inp.value.trim().replace(',', '.');
      if (v !== '' && !isNaN(Number(v))) dados[inp.dataset.mes] = parseFloat(v);
    });
    try {
      await Historico.setYear(municipio, uf, ano, dados);
      loadHistoricoIntoForm();
      $('#historico-hint').textContent = `✓ histórico de ${ano} salvo no servidor para ${municipio}/${uf}`;
    } catch (err) {
      $('#historico-hint').textContent = 'erro ao salvar: ' + err.message;
    }
  }

  async function extrairHistoricoMeses(mesesArr, sobrescrever) {
    if (histExtracting) return;
    const { id, municipio, uf } = historicoCityInfo();
    const ano = parseInt($('#f-historico-ano')?.value, 10);
    const operacao = $('#hist-operacao')?.value || 'COLETA';
    if (!id || !ano) {
      $('#historico-hint').textContent = 'selecione uma cidade e um ano válidos';
      return;
    }

    histExtracting = true;
    updateHistMonthButtonsAvailability();

    const progBox = $('#hist-progress-box');
    const progBar = $('#hist-progress-bar');
    const progMsg = $('#hist-progress-msg');
    const progPct = $('#hist-progress-pct');
    const logEl = $('#log-historico');

    if (progBox) progBox.style.display = '';
    if (progBar) progBar.style.width = '4%';
    if (progPct) progPct.textContent = '4%';
    if (progMsg) progMsg.textContent = `Iniciando extração para ${municipio}/${uf} (${ano})...`;
    if (logEl) {
      logEl.innerHTML = '';
      logEl.classList.add('show');
    }
    $('#historico-hint').textContent = 'extraindo dados da Inlog / Sistema LC...';

    const renderedRes = new Set();
    try {
      const resp = await fetch('/api/fechamento/historico/extrair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cidade: id,
          ano,
          meses: mesesArr && mesesArr.length ? mesesArr : null,
          operacao,
          sobrescrever: !!sobrescrever,
        }),
      });
      const startJson = await resp.json();
      if (!resp.ok || !startJson.sucesso) {
        throw new Error(startJson.erro || 'Não foi possível iniciar a extração.');
      }

      const jobId = startJson.job_id;
      while (true) {
        await new Promise(r => setTimeout(r, 700));
        const stResp = await fetch(`/api/fechamento/status?job_id=${encodeURIComponent(jobId)}`);
        const stData = await stResp.json();
        if (!stResp.ok || !stData.sucesso) {
          throw new Error(stData.erro || 'Falha ao consultar progresso da extração.');
        }

        const p = Math.max(4, Math.min(100, stData.progresso || 0));
        if (progBar) progBar.style.width = `${p}%`;
        if (progPct) progPct.textContent = `${p}%`;
        if (progMsg) progMsg.textContent = stData.mensagem || 'Extraindo...';

        // Atualiza mês a mês em tempo real conforme os resultados chegam
        const lista = Array.isArray(stData.resultados) ? stData.resultados : [];
        let mudou = false;
        for (const item of lista) {
          const rk = `${item.mes}:${item.status}`;
          if (renderedRes.has(rk)) continue;
          renderedRes.add(rk);

          if (logEl) {
            const line = document.createElement('div');
            line.className = 'log-line ' + (item.status === 'erro' ? 'err' : 'done');
            line.innerHTML = `<span class="dot"></span><span>${item.mensagem}</span>`;
            logEl.appendChild(line);
            logEl.scrollTop = logEl.scrollHeight;
          }

          if ((item.status === 'salvo' || item.status === 'ja_salvo') && item.pct !== null && item.pct !== undefined) {
            const inp = $(`#historico-months-grid input[data-mes="${item.mes}"]`);
            if (inp) {
              inp.value = item.pct;
              const card = inp.closest('.hist-month-card');
              if (card) {
                card.classList.add('has-value');
                const stEl = card.querySelector('.hist-month-status');
                if (stEl) stEl.textContent = 'salvo ✓';
              }
              mudou = true;
            }
          }
        }
        if (mudou) renderHistoricoChartPreview();

        if (stData.status === 'CONCLUIDO') {
          await Historico.syncFromServer();
          loadHistoricoIntoForm();
          $('#historico-hint').textContent = `✓ ${stData.mensagem}`;
          break;
        }
        if (stData.status === 'ERRO') {
          throw new Error(stData.erro || stData.mensagem);
        }
      }
    } catch (err) {
      $('#historico-hint').textContent = 'erro na extração: ' + (err.message || String(err));
      if (logEl) {
        const line = document.createElement('div');
        line.className = 'log-line err';
        line.innerHTML = `<span class="dot"></span><span>${err.message || String(err)}</span>`;
        logEl.appendChild(line);
      }
    } finally {
      histExtracting = false;
      updateHistMonthButtonsAvailability();
    }
  }

  $('#btn-hist-extrair-faltantes')?.addEventListener('click', () => {
    extrairHistoricoMeses(null, false);
  });
  $('#btn-hist-reextrair-todos')?.addEventListener('click', () => {
    const ano = parseInt($('#f-historico-ano')?.value, 10) || new Date().getFullYear();
    const today = new Date();
    const maxMes = (ano < today.getFullYear()) ? 12 : (ano === today.getFullYear() ? today.getMonth() + 1 : 0);
    if (maxMes <= 0) return;
    const todos = [];
    for (let m = 1; m <= maxMes; m++) todos.push(m);
    extrairHistoricoMeses(todos, true);
  });

  historicoAnoInput?.addEventListener('input', loadHistoricoIntoForm);
  $('#btn-historico-salvar')?.addEventListener('click', saveHistoricoFromForm);

  $('#btn-historico-export')?.addEventListener('click', () => {
    try {
      const blob = new Blob([Historico.exportJson()], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `historico_mensal_backup_${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      $('#historico-hint').textContent = 'backup exportado com sucesso';
    } catch (err) {
      $('#historico-hint').textContent = 'erro ao exportar backup: ' + err.message;
    }
  });

  const btnHistoricoImport = document.getElementById('btn-historico-import');
  const fileHistoricoImport = document.getElementById('file-historico-import');
  if (btnHistoricoImport && fileHistoricoImport) {
    btnHistoricoImport.addEventListener('click', () => fileHistoricoImport.click());
    fileHistoricoImport.addEventListener('change', async e => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        await Historico.importJson(text);
        loadHistoricoIntoForm();
        $('#historico-hint').textContent = 'backup importado e salvo no servidor com sucesso';
      } catch (err) {
        $('#historico-hint').textContent = 'erro ao importar backup: ' + err.message;
      }
    });
  }

  // ---- diretoria manual (arquivos) ----
  const N_DIRETORIA = 12;
  (function buildDiretoriaRows() {
    const wrap = document.getElementById('diretoria-blocks');
    if (!wrap) return;
    for (let i = 0; i < N_DIRETORIA; i++) {
      state.diretoria.push({ nome: '', uf: '', geral: null, diurno: null, noturno: null });
      const row = document.createElement('div');
      row.className = 'dir-row';
      row.innerHTML = `
        <div class="dir-num">${i + 1}</div>
        <input type="text" class="dir-nome" placeholder="Município" data-idx="${i}">
        <input type="text" class="dir-uf" placeholder="UF" maxlength="2" data-idx="${i}">
        <label class="dir-file-label" data-idx="${i}" data-key="geral">Geral<input type="file" accept=".html,.htm"></label>
        <label class="dir-file-label" data-idx="${i}" data-key="diurno">Diurno<input type="file" accept=".html,.htm"></label>
        <label class="dir-file-label" data-idx="${i}" data-key="noturno">Noturno<input type="file" accept=".html,.htm"></label>
        <span class="dir-status"></span>
      `;
      wrap.appendChild(row);

      row.querySelector('.dir-nome').addEventListener('input', e => {
        state.diretoria[i].nome = e.target.value.trim();
        updateDiretoriaEnabled();
      });
      row.querySelector('.dir-uf').addEventListener('input', e => {
        state.diretoria[i].uf = e.target.value.trim().toUpperCase();
        updateDiretoriaEnabled();
      });
      row.querySelectorAll('.dir-file-label').forEach(label => {
        const key = label.dataset.key;
        const input = label.querySelector('input[type=file]');
        input.addEventListener('change', e => {
          const f = e.target.files[0];
          if (!f) return;
          state.diretoria[i][key] = f;
          label.classList.add('filled');
          const statusEl = row.querySelector('.dir-status');
          const parts = [];
          if (state.diretoria[i].geral) parts.push('geral');
          if (state.diretoria[i].diurno) parts.push('diurno');
          if (state.diretoria[i].noturno) parts.push('noturno');
          statusEl.textContent = parts.length ? `✓ ${parts.join(', ')}` : '';
          updateDiretoriaEnabled();
        });
      });
    }
  })();

  function updateDiretoriaEnabled() {
    const filled = state.diretoria.filter(c => c.nome && c.uf && (c.geral || (c.diurno && c.noturno)));
    const ok = filled.length >= 2;
    const btn = document.getElementById('btn-gerar-diretoria');
    const hint = document.getElementById('btn-hint-diretoria');
    if (btn) btn.disabled = !ok;
    if (hint) hint.textContent = ok ? `${filled.length} município(s) prontos` : 'preencha município/UF e envie o arquivo geral (ou diurno + noturno) de ao menos 2 cidades';
  }

  function updateGenerateEnabled() {
    const hasGeral = !!state.files.geral;
    const hasTurnos = !!state.files.diurno && !!state.files.noturno;
    const ok = (hasGeral || hasTurnos) && $('#f-municipio').value.trim().length > 0 && $('#f-uf').value.trim().length > 0;
    $('#btn-gerar').disabled = !ok;
    $('#btn-hint').textContent = ok ? '' : 'preencha município/UF e envie o arquivo geral, ou os arquivos diurno e noturno juntos';
  }
  $('#f-municipio')?.addEventListener('input', updateGenerateEnabled);
  $('#f-uf')?.addEventListener('input', updateGenerateEnabled);

  // ---- logo ----
  $('#f-logo-upload')?.addEventListener('change', e => {
    const f = e.target.files[0];
    if (f) state.logoFile = f;
  });

  async function resolveLogoSrc() {
    if (state.logoFile) {
      return await new Promise(res => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.readAsDataURL(state.logoFile);
      });
    }
    const sel = $('#f-logo-nome').value;
    if (sel === 'locar') return LOGO_LOCAR_SRC;
    return null;
  }

  // ---- log ----
  function logReset(sel) { sel = sel || '#log'; $(sel).innerHTML = ''; $(sel).classList.add('show'); }
  function logStep(msg, sel) {
    sel = sel || '#log';
    const el = document.createElement('div');
    el.className = 'log-line';
    el.innerHTML = `<span class="dot"></span><span>${msg}</span>`;
    $(sel).appendChild(el);
    return el;
  }
  function logDone(el) { el.classList.add('done'); }
  function logErr(el, msg) { el.classList.add('err'); el.querySelector('span:last-child').textContent = msg; }

  async function readRaw(file) {
    const raw = await Decrypt.decryptFile(await file.text());
    return Analyze.removeSundayRoutes(raw);
  }

  // ===================================================================
  // RENDERIZADOR UNIFICADO DE RELATÓRIO POR CIDADE (Sistema & Arquivos)
  // ===================================================================
  async function renderCityFromRaw(opts) {
    const {
      municipio, uf, geralRaw, diurnoRaw, noturnoRaw, mesAnteriorRaw,
      planilhaFile, logSel, checkSetores
    } = opts;

    let step = logStep('Calculando indicadores…', logSel);
    const geral = Analyze.analyze(geralRaw);
    const diurno = diurnoRaw ? Analyze.analyze(diurnoRaw) : null;
    const noturno = noturnoRaw ? Analyze.analyze(noturnoRaw) : null;
    const prevGeral = mesAnteriorRaw ? Analyze.analyze(mesAnteriorRaw) : null;
    logDone(step);

    if (planilhaFile) {
      step = logStep('Lendo planilha de percentuais diários…', logSel);
      try {
        const refIso = geral.periodRange ? geral.periodRange[0] : (geral.dates.length ? geral.dates[0] : null);
        const refDate = refIso ? new Date(refIso + 'T00:00:00') : new Date();
        const ctx = { year: refDate.getFullYear(), month: refDate.getMonth() + 1 };
        const sheet = await PlanilhaDiaria.read(planilhaFile, municipio, ctx);
        const mesNome = m => Header.MESES[m - 1] || '?';
        if (sheet.status === 'ok') {
          const m = PlanilhaDiaria.mergeWithPanel(geral.dates, geral.pcts, sheet, geral.periodRange, Analyze.isSundayIso);
          if (m.info.fromSheet > 0) {
            geral.dates = m.dates;
            geral.pcts = m.pcts;
            geral.pctsGps = [];
            if (!geral.periodRange) geral.nDays = geral.dates.length;
            geral.hasDaily = geral.dates.length > 0;
            geral.overall = geral.overallSeg = Analyze.dailyAverage(geral.dates, geral.pcts);
            geral.fonteDiaria = 'planilha';
            logDone(step);
            const det = [`${m.info.fromSheet} dia(s) com % da planilha`];
            if (m.info.replaced) det.push(`${m.info.replaced} no lugar do % do painel`);
            if (m.info.added.length) det.push(`${m.info.added.length} adicionado(s)`);
            step = logStep(`Planilha priorizada — aba "${sheet.sheetName}", coluna "${sheet.label}": ${det.join(' · ')}`, logSel);
            logDone(step);
          } else {
            logErr(step, `Planilha: "${sheet.label}" não tem % em seg. a sáb. dentro do período — mantendo série do sistema`);
          }
        } else {
          logErr(step, `Planilha (${sheet.status}) — mantendo série diária padrão`);
        }
      } catch (err) {
        logErr(step, 'Erro ao ler a planilha: ' + err.message);
      }
    }

    if (checkSetores) {
      const expD = parseInt($('#f-setores-diurno').value, 10);
      const expN = parseInt($('#f-setores-noturno').value, 10);
      let checkHtml = '';
      if (!isNaN(expD) && diurno) {
        const ok = expD === diurno.nSectors;
        checkHtml += `<div class="${ok ? 'ok-box' : 'warn-box'}">Setores diurno: esperado ${expD}, calculado ${diurno.nSectors} ${ok ? '✓' : '— confira o arquivo enviado'}</div>`;
      }
      if (!isNaN(expN) && noturno) {
        const ok = expN === noturno.nSectors;
        checkHtml += `<div class="${ok ? 'ok-box' : 'warn-box'}">Setores noturno: esperado ${expN}, calculado ${noturno.nSectors} ${ok ? '✓' : '— confira o arquivo enviado'}</div>`;
      }
      $('#check-result').innerHTML = checkHtml;
    }

    let mainMapSrc = null;
    if (tipo !== 'parcial') {
      step = logStep('Renderizando mapa principal…', logSel);
      mainMapSrc = Maps.renderSegmentsToDataURL(geral.feats, 900, 700, 14, { width: 1.3 });
      logDone(step);
    }

    let turnosSvg = null, turnosMapImg = null, turnosSplit = null;
    if (tipo !== 'parcial' && diurno && noturno) {
      step = logStep('Montando mapa de turnos…', logSel);
      const diurnoCodes = new Set(diurnoRaw.SEGMENTS.features.map(f => f.properties.sector));
      const noturnoCodes = new Set(noturnoRaw.SEGMENTS.features.map(f => f.properties.sector));
      if (geralRaw.SECTORS && geralRaw.SECTORS.features && geralRaw.SECTORS.features.length > 0) {
        turnosSvg = Maps.buildTurnosSvg(geralRaw.SECTORS.features, diurnoCodes, noturnoCodes);
      } else {
        turnosMapImg = Maps.renderTurnosSegmentsToDataURL(geral.feats, diurnoCodes, noturnoCodes);
      }
      turnosSplit = VehicleDist.turnosSplit(geralRaw, diurnoCodes, noturnoCodes);
      logDone(step);
    }

    let dailyBarsSvg = null, weekdayInfo = null, wdAvg = null, trendInfo = null, mainCtx = {}, comparativoBullets = null, projection = null;
    if (geral.hasDaily) {
      step = logStep('Gerando gráficos…', logSel);
      dailyBarsSvg = Charts.dailyBarsSvg(geral.dates, geral.pcts);
      wdAvg = Charts.weekdayAvg(geral.dates, geral.pcts);
      weekdayInfo = Charts.weekdaySvg(wdAvg);
      trendInfo = Charts.trendSvg(geral.dates, geral.pcts);
      logDone(step);

      step = logStep('Escrevendo destaques automáticos…', logSel);
      const bestI = trendInfo.bestI, worstI = trendInfo.worstI;
      mainCtx = { bestDay: { date: geral.dates[bestI], pct: geral.pcts[bestI] }, worstDay: { date: geral.dates[worstI], pct: geral.pcts[worstI] } };
      comparativoBullets = Narrative.comparativoHighlights(geral, trendInfo, weekdayInfo, wdAvg);
      logDone(step);

      if (tipo === 'parcial') {
        step = logStep('Calculando projeção de fechamento do mês…', logSel);
        projection = Charts.projectMonthEnd(geral);
        logDone(step);
      }
    } else {
      step = logStep('Sem série diária disponível neste intervalo — gerando indicadores consolidados', logSel);
      logDone(step);
    }
    const mainBullets = Narrative.mainHighlights(geral, mainCtx);

    step = logStep('Montando páginas do relatório…', logSel);
    const header = Header.build(tipo, geral.periodRange ? null : geral.dates, municipio, uf, geral.periodRange || geral.fallbackPeriod);
    const logoSrc = await resolveLogoSrc();
    const hasTurnos = tipo !== 'parcial' && !!(diurno && noturno);
    const hasComparativo = tipo !== 'parcial' && geral.hasDaily;
    const hasMesAnterior = tipo === 'fechamento' && !!prevGeral;

    let prevHeader = null, mesAnteriorBullets = null;
    if (hasMesAnterior) {
      prevHeader = Header.build('fechamento', prevGeral.periodRange ? null : prevGeral.dates, municipio, uf, prevGeral.periodRange || prevGeral.fallbackPeriod);
      mesAnteriorBullets = Narrative.monthComparisonHighlights(geral, prevGeral);
    }

    let historicoAno = null;
    const hasComparativoAnual = tipo === 'fechamento';
    if (hasComparativoAnual) {
      await Historico.syncFromServer();
      if (typeof geral.overall === 'number' && !isNaN(geral.overall) && geral.overall > 0) {
        await Historico.setMonth(municipio, uf, header.ano, header.mes, geral.overall);
      }
      if (hasMesAnterior && prevGeral && prevHeader && typeof prevGeral.overall === 'number' && !isNaN(prevGeral.overall) && prevGeral.overall > 0) {
        await Historico.setMonth(municipio, uf, prevHeader.ano, prevHeader.mes, prevGeral.overall);
      }
      historicoAno = Historico.getYearArray(municipio, uf, header.ano);
      loadHistoricoIntoForm();
    }

    let order;
    if (tipo === 'parcial') {
      order = ['parcial'];
    } else {
      order = ['main'];
      if (hasTurnos) order.push('turnos');
      order.push('detalhes');
      if (hasComparativo) order.push('comparativo');
      if (hasComparativoAnual) order.push('comparativoAnual');
      if (hasMesAnterior) order.push('mesAnterior');
    }
    const pageNums = { total: order.length };
    order.forEach((key, i) => pageNums[key] = i + 1);

    const ctx = {
      header, logoSrc, geral, diurno, noturno,
      mainMapSrc,
      turnosSvg, turnosMapImg, turnosSplit,
      dailyBarsSvg, weekdaySvg: weekdayInfo && weekdayInfo.svg, weekdayInfo, wdAvg, trendSvg: trendInfo && trendInfo.svg, trendInfo,
      mainBullets, comparativoBullets, projection, pageNums,
      prevGeral, prevHeader, mesAnteriorBullets, historicoAno,
    };

    const pagesHtml = [];
    if (tipo === 'parcial') {
      pagesHtml.push(Templates.pageParcial(ctx));
    } else {
      pagesHtml.push(Templates.pageMain(ctx));
      if (hasTurnos) pagesHtml.push(Templates.pageTurnos(ctx));
      pagesHtml.push(Templates.pageDetalhes(ctx));
      if (hasComparativo) pagesHtml.push(Templates.pageComparativo(ctx));
      if (hasComparativoAnual) pagesHtml.push(Templates.pageComparativoAnual(ctx));
      if (hasMesAnterior) pagesHtml.push(Templates.pageMesAnterior(ctx));
    }

    const shellClass = tipo === 'parcial' ? 'page-shell landscape' : 'page-shell';
    $('#pages').innerHTML = pagesHtml.map(html => `<div class="${shellClass}">${html}</div>`).join('');
    const dynStyle = document.getElementById('dynamic-page-css');
    if (dynStyle) dynStyle.textContent = tipo === 'parcial' ? '@page{size:A4 landscape; margin:0;}' : '@page{size:A4; margin:0;}';
    logDone(step);

    document.title = `${header.title} — ${municipio}/${uf}`;
    $('#report-wrap').classList.add('show');
    $('#report-wrap').scrollIntoView({ behavior: 'smooth' });
  }

  async function renderDiretoriaFromCities(citiesRaw, logSel) {
    let step = logStep('Calculando agregados da rede…', logSel);
    const cities = citiesRaw.map(c => ({
      nome: c.nome,
      uf: c.uf,
      g: Analyze.analyze(c.geral),
      d: c.diurno ? Analyze.analyze(c.diurno) : null,
      n: c.noturno ? Analyze.analyze(c.noturno) : null,
    }));
    const agg = Consolidado.aggregate(cities);
    logDone(step);

    step = logStep('Montando páginas do relatório consolidado…', logSel);
    const refCity = cities.find(c => c.g.hasDaily) || cities[0];
    const header = Header.build('fechamento', refCity.g.periodRange ? null : refCity.g.dates, '', '', refCity.g.periodRange || refCity.g.fallbackPeriod);
    // Garante histórico atualizado do servidor antes de consolidar a média mensal de todas as cidades
    await Historico.syncFromServer();
    // Salva automaticamente o percentual fechado de cada cidade no histórico mensal
    for (const c of cities) {
      if (c.nome && c.uf && c.g && typeof c.g.overall === 'number' && !isNaN(c.g.overall) && c.g.overall > 0) {
        await Historico.setMonth(c.nome, c.uf, header.ano, header.mes, c.g.overall);
      }
    }
    loadHistoricoIntoForm();

    // Monta comparativo mensal consolidado (média das cidades mês a mês)
    const curMonthIdx = (header.mes || 1) - 1;
    const cityRows = cities.map(c => {
      const arr = Historico.getYearArray(c.nome, c.uf, header.ano);
      if (c.g && typeof c.g.overall === 'number' && !isNaN(c.g.overall) && c.g.overall > 0 && curMonthIdx >= 0 && curMonthIdx < 12) {
        arr[curMonthIdx] = Math.round(c.g.overall * 100) / 100;
      }
      const valid = arr.filter(v => v != null && !isNaN(v));
      const avgAno = valid.length ? valid.reduce((s, v) => s + v, 0) / valid.length : null;
      return {
        label: Consolidado.label(c),
        nome: c.nome,
        uf: c.uf,
        months: arr,
        avgAno,
        curVal: (curMonthIdx >= 0 && curMonthIdx < 12) ? arr[curMonthIdx] : null,
      };
    }).sort((a, b) => {
      const va = a.curVal != null ? a.curVal : (a.avgAno != null ? a.avgAno : -1);
      const vb = b.curVal != null ? b.curVal : (b.avgAno != null ? b.avgAno : -1);
      if (vb !== va) return vb - va;
      return a.label.localeCompare(b.label, 'pt-BR');
    });

    const monthsAvg = Array(12).fill(null);
    const monthsCount = Array(12).fill(0);
    for (let m = 0; m < 12; m++) {
      const vals = cityRows.map(r => r.months[m]).filter(v => v != null && !isNaN(v));
      monthsCount[m] = vals.length;
      if (vals.length) {
        monthsAvg[m] = Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 100) / 100;
      }
    }
    const historicoRede = { ano: header.ano, monthsAvg, monthsCount, cityRows };

    const logoSrc = await resolveLogoSrc();
    const pageNums = { total: 4, main: 1, detalhes: 2, comparativoAnual: 3, planoAcao: 4 };
    const ctx = { header, logoSrc, cities, agg, historicoRede, pageNums };

    const pagesHtml = [
      Templates.pageDiretoriaMain(ctx),
      Templates.pageDiretoriaDetalhes(ctx),
      Templates.pageDiretoriaComparativoAnual(ctx),
      Templates.pageDiretoriaPlanoAcao(ctx),
    ];
    $('#pages').innerHTML = pagesHtml.map(html => `<div class="page-shell">${html}</div>`).join('');
    const dynStyle = document.getElementById('dynamic-page-css');
    if (dynStyle) dynStyle.textContent = '@page{size:A4; margin:0;}';
    logDone(step);

    document.title = `${header.title} — Consolidado Diretoria`;
    $('#report-wrap').classList.add('show');
    $('#report-wrap').scrollIntoView({ behavior: 'smooth' });
  }

  // ===================================================================
  // FLUXO MODO SISTEMA LC
  // ===================================================================
  async function processSistema() {
    const btn = $('#btn-gerar-sistema');
    const progBox = $('#sys-progress-box');
    const progBar = $('#sys-progress-bar');
    const progMsg = $('#sys-progress-msg');
    const progPct = $('#sys-progress-pct');

    btn.disabled = true;
    logReset('#log-sistema');
    progBox.style.display = '';
    progBar.style.width = '4%';
    progPct.textContent = '4%';
    progMsg.textContent = 'Iniciando processamento no servidor...';

    try {
      const payload = { tipo };
      if (tipo === 'diretoria') {
        payload.mes = $('#sys-mes-dir').value;
        payload.operacao = $('#sys-operacao-dir').value;
        payload.cidades = $all('#sys-diretoria-cidades-grid input[type="checkbox"]:checked').map(c => c.value);
        if (payload.cidades.length < 2) {
          throw new Error('Selecione pelo menos 2 municípios para o relatório consolidado.');
        }
      } else {
        payload.cidade = $('#sys-cidade').value;
        payload.mes = $('#sys-mes').value;
        payload.operacao = $('#sys-operacao').value;
        payload.incluir_mes_anterior = !!$('#sys-incluir-mes-anterior').checked;
        if (tipo === 'parcial') {
          payload.dia_inicio = parseInt($('#sys-dia-ini').value, 10) || 1;
          payload.dia_fim = parseInt($('#sys-dia-fim').value, 10) || 15;
        }
      }

      let step = logStep('Solicitando consolidação ao Sistema LC…', '#log-sistema');
      const startResp = await fetch('/api/fechamento/iniciar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const startJson = await startResp.json();
      if (!startResp.ok || !startJson.sucesso) {
        throw new Error(startJson.erro || 'Não foi possível iniciar o relatório.');
      }
      logDone(step);

      const jobId = startJson.job_id;
      let statusData = null;
      while (true) {
        await new Promise(r => setTimeout(r, 600));
        const stResp = await fetch(`/api/fechamento/status?job_id=${encodeURIComponent(jobId)}`);
        statusData = await stResp.json();
        if (!stResp.ok || !statusData.sucesso) {
          throw new Error(statusData.erro || 'Falha ao consultar status do processamento.');
        }
        const p = Math.max(4, Math.min(100, statusData.progresso || 0));
        progBar.style.width = `${p}%`;
        progPct.textContent = `${p}%`;
        progMsg.textContent = statusData.mensagem || 'Processando...';
        if (statusData.status === 'CONCLUIDO') break;
        if (statusData.status === 'ERRO') throw new Error(statusData.erro || statusData.mensagem);
      }

      step = logStep('Baixando pacote de dados consolidado…', '#log-sistema');
      const dataResp = await fetch(`/api/fechamento/dados?job_id=${encodeURIComponent(jobId)}`);
      if (!dataResp.ok) throw new Error('Falha ao baixar dados do relatório.');
      const result = await dataResp.json();
      if (!result.sucesso) throw new Error(result.erro || 'Dados inválidos recebidos.');
      logDone(step);

      if (tipo === 'diretoria') {
        await renderDiretoriaFromCities(result.cidades || [], '#log-sistema');
      } else {
        await renderCityFromRaw({
          municipio: result.municipio,
          uf: result.uf,
          geralRaw: result.geral,
          diurnoRaw: result.diurno,
          noturnoRaw: result.noturno,
          mesAnteriorRaw: result.mesAnterior,
          planilhaFile: state.files.planilhaSys,
          logSel: '#log-sistema',
          checkSetores: false,
        });
      }
    } catch (err) {
      const step = logStep('Erro', '#log-sistema');
      logErr(step, err.message || String(err));
    } finally {
      btn.disabled = false;
    }
  }

  $('#btn-gerar-sistema')?.addEventListener('click', processSistema);

  // ===================================================================
  // FLUXO MODO ARQUIVOS (.HTML / .XLSX)
  // ===================================================================
  async function processCity() {
    logReset('#log');
    $('#check-result').innerHTML = '';
    const btn = $('#btn-gerar'); btn.disabled = true;

    const municipio = $('#f-municipio').value.trim();
    const uf = $('#f-uf').value.trim().toUpperCase();

    let step;
    let geralRaw = null, diurnoRaw = null, noturnoRaw = null, mesAnteriorRaw = null;

    if (state.files.diurno) {
      step = logStep('Decriptando arquivo diurno…', '#log');
      try { diurnoRaw = await readRaw(state.files.diurno); logDone(step); }
      catch (err) { logErr(step, 'Erro ao decriptar o arquivo diurno: ' + err.message); }
    }
    if (state.files.noturno) {
      step = logStep('Decriptando arquivo noturno…', '#log');
      try { noturnoRaw = await readRaw(state.files.noturno); logDone(step); }
      catch (err) { logErr(step, 'Erro ao decriptar o arquivo noturno: ' + err.message); }
    }

    if (state.files.geral) {
      step = logStep('Decriptando arquivo geral…', '#log');
      try {
        geralRaw = await readRaw(state.files.geral);
        logDone(step);
      } catch (err) {
        logErr(step, 'Erro ao decriptar o arquivo geral: ' + err.message);
        btn.disabled = false;
        return;
      }
    } else if (diurnoRaw && noturnoRaw) {
      step = logStep('Arquivo geral não enviado — somando diurno + noturno…', '#log');
      try {
        geralRaw = Analyze.mergeDiurnoNoturno(diurnoRaw, noturnoRaw);
        logDone(step);
      } catch (err) {
        logErr(step, 'Erro ao somar diurno + noturno: ' + err.message);
        btn.disabled = false;
        return;
      }
    } else {
      step = logStep('Verificando arquivos…', '#log');
      logErr(step, 'Envie o arquivo geral, ou os arquivos diurno e noturno (ambos).');
      btn.disabled = false;
      return;
    }

    if (tipo === 'fechamento' && state.files.mesAnterior) {
      step = logStep('Decriptando arquivo geral do mês anterior…', '#log');
      try { mesAnteriorRaw = await readRaw(state.files.mesAnterior); logDone(step); }
      catch (err) { logErr(step, 'Erro ao decriptar o arquivo do mês anterior: ' + err.message); }
    }

    await renderCityFromRaw({
      municipio, uf, geralRaw, diurnoRaw, noturnoRaw, mesAnteriorRaw,
      planilhaFile: state.files.planilha,
      logSel: '#log',
      checkSetores: true,
    });
    btn.disabled = false;
  }

  $('#btn-gerar')?.addEventListener('click', () => {
    processCity().catch(err => {
      console.error(err);
      const step = logStep('Erro inesperado', '#log');
      logErr(step, err.message || String(err));
      $('#btn-gerar').disabled = false;
    });
  });

  async function processDiretoria() {
    logReset('#log-diretoria');
    const btn = $('#btn-gerar-diretoria'); btn.disabled = true;

    const filled = state.diretoria.filter(c => c.nome && c.uf && (c.geral || (c.diurno && c.noturno)));
    const citiesRaw = [];
    for (const row of filled) {
      const step = logStep(`Decriptando ${row.nome}/${row.uf}…`, '#log-diretoria');
      try {
        let diurnoRaw = null, noturnoRaw = null;
        if (row.diurno) { try { diurnoRaw = await readRaw(row.diurno); } catch (e) { } }
        if (row.noturno) { try { noturnoRaw = await readRaw(row.noturno); } catch (e) { } }
        let geralRaw;
        if (row.geral) geralRaw = await readRaw(row.geral);
        else if (diurnoRaw && noturnoRaw) geralRaw = Analyze.mergeDiurnoNoturno(diurnoRaw, noturnoRaw);
        else throw new Error('arquivo geral ausente e diurno/noturno incompletos');

        citiesRaw.push({ nome: row.nome, uf: row.uf, geral: geralRaw, diurno: diurnoRaw, noturno: noturnoRaw });
        logDone(step);
      } catch (err) {
        logErr(step, `Erro ao processar ${row.nome}/${row.uf}: ${err.message}`);
      }
    }

    if (citiesRaw.length < 2) {
      const step = logStep('Erro', '#log-diretoria');
      logErr(step, 'Pelo menos 2 municípios precisam ser processados com sucesso.');
      btn.disabled = false;
      return;
    }

    await renderDiretoriaFromCities(citiesRaw, '#log-diretoria');
    btn.disabled = false;
  }

  $('#btn-gerar-diretoria')?.addEventListener('click', () => {
    processDiretoria().catch(err => {
      console.error(err);
      const step = logStep('Erro inesperado', '#log-diretoria');
      logErr(step, err.message || String(err));
      $('#btn-gerar-diretoria').disabled = false;
    });
  });

  $('#btn-pdf')?.addEventListener('click', () => window.print());
  $('#btn-novo')?.addEventListener('click', () => {
    $('#report-wrap').classList.remove('show');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // Inicialização
  updateVisibility();
  Promise.all([loadCidadesSistema(), Historico.syncFromServer()]).then(() => {
    loadHistoricoIntoForm();
  });
})();
