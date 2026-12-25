(function (globalScope) {
    'use strict';

    // ==========================================
    // CONFIGURACIÓN Y CONSTANTES
    // ==========================================
    const DB_NAME = 'sigep_ap_extractor_db';
    const STORE_NAME = 'records';
    const PROGRESS_STORAGE_KEY = 'sigep_ap_entities_progress_v1';
    const API_BASE_URL = 'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista';
    const DEFAULT_TIPO_BUSQUEDA = 'AP';
    const DEFAULT_TIPO_ENTIDAD_BUSQUEDA = '';
    const DEFAULT_FECHA_INICIO = '2026-08-01';
    const DEFAULT_FECHA_FIN = '2026-12-31';
    const DEFAULT_BATCH_SIZE = 10;
    const MIN_PAGE_DELAY = 1500; // ms mínimo entre páginas
    const MAX_PAGE_DELAY = 2600; // ms máximo (jitter humano)
    const REQUEST_TIMEOUT = 120000; // ms de espera máxima por petición HTTP
    const TURNSTILE_SITEKEY = '0x4AAAAAACHbHIeBTaDEpzYc';
    const TURNSTILE_TIMEOUT = 15000; // ms de espera máxima para resolver Turnstile
    const MAX_PAGE_RETRIES = 5; // reintentos ante fallos transitorios antes de pausar
    const MAX_RECOVERY_CYCLES = 3; // reinicios automáticos extra tras agotar reintentos
    const AUTO_DOWNLOAD_INTERVAL = 3000; // descarga snapshot cada N registros
    const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

    const DEFAULT_ENTIDADES = [
        124, 512, 821, 594, 209, 5551, 291, 283, 383, 376,
        585, 374, 382, 387, 342, 163, 119, 201, 650, 3101,
        311, 312, 314, 315, 309, 347, 313, 380, 169, 310,
        385, 203, 190, 348, 951, 950, 526, 578, 5501, 422,
        424, 423, 417, 418, 249, 349, 171, 248, 371, 242,
        384, 137, 112, 375, 718, 620, 188, 134, 149, 95,
        109, 680, 548, 411, 247, 517, 682, 580, 5550, 392,
        377, 265, 272, 267, 266, 268, 273, 269, 271, 270,
        155, 197, 117, 866, 5602, 586, 599, 582, 5503, 584,
        5150, 601, 572, 589, 523, 592, 5650, 5504, 591, 587,
        802, 520, 633, 2327, 2350, 2302, 2352, 2353, 2328, 2312,
        2355, 2316, 2314, 2303, 2321, 2358, 2345, 2317, 2341, 2359,
        2301, 2315, 2339, 514
    ];

    // ==========================================
    // UTILIDADES: TIEMPO, VALIDACIÓN Y URL
    // ==========================================
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const randomDelay = (min, max) => sleep(Math.floor(Math.random() * (max - min + 1)) + min);

    const formatTime = (ms) => {
        if (!ms || ms < 0 || !isFinite(ms)) return '--';
        const totalSecs = Math.floor(ms / 1000);
        const h = Math.floor(totalSecs / 3600);
        const m = Math.floor((totalSecs % 3600) / 60);
        const s = totalSecs % 60;
        if (h > 0) return `${h}h ${m}m ${s}s`;
        if (m > 0) return `${m}m ${s}s`;
        return `${s}s`;
    };

    const isValidIsoDate = (value) => {
        if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
        const [year, month, day] = value.split('-').map(Number);
        const date = new Date(Date.UTC(year, month - 1, day));
        return (
            date.getUTCFullYear() === year &&
            date.getUTCMonth() === month - 1 &&
            date.getUTCDate() === day
        );
    };

    const buildApiUrl = (
        baseUrl = API_BASE_URL,
        {
            tipoBusqueda = DEFAULT_TIPO_BUSQUEDA,
            draw = 1,
            entidadBusqueda = '',
            tipoEntidadBusqueda = DEFAULT_TIPO_ENTIDAD_BUSQUEDA,
            fechaInicio = DEFAULT_FECHA_INICIO,
            fechaFin = DEFAULT_FECHA_FIN
        } = {}
    ) => {
        if (!tipoBusqueda || typeof tipoBusqueda !== 'string') {
            throw new Error('tipoBusqueda inválido.');
        }
        if (!Number.isInteger(draw) || draw < 1) {
            throw new Error(`draw inválido: ${draw}`);
        }
        if (entidadBusqueda === null || entidadBusqueda === undefined || String(entidadBusqueda).trim() === '') {
            throw new Error('entidadBusqueda es requerido.');
        }
        if (!isValidIsoDate(fechaInicio) || !isValidIsoDate(fechaFin) || fechaInicio > fechaFin) {
            throw new Error(`Rango de fechas inválido: ${fechaInicio} -> ${fechaFin}`);
        }

        const url = new URL(baseUrl);
        url.searchParams.set('tipoBusqueda', tipoBusqueda.trim());
        url.searchParams.set('draw', String(draw));
        url.searchParams.set('entidadBusqueda', String(entidadBusqueda).trim());
        url.searchParams.set('tipoEntidadBusqueda', String(tipoEntidadBusqueda ?? ''));
        url.searchParams.set('fechaInicio', fechaInicio);
        url.searchParams.set('fechaFin', fechaFin);
        return url.toString();
    };

    // Hash exhaustivo para deduplicar cada registro de la API sin perder su campo `id` original
    const generateUniqueId = (r) => {
        const fullName =
            r.razonSocial ||
            [r.nombres, r.primerApellido, r.segundoApellido].filter(Boolean).join(' ');
        return [
            r.id ?? '',
            r.memorandum ?? '',
            r.entidad ?? '',
            r.siglaEntidad ?? '',
            r.descUnidad ?? '',
            fullName,
            r.descCargo ?? '',
            r.descPuesto ?? '',
            r.monto ?? '',
            r.fechaIni ?? '',
            r.fechaFin ?? '',
            r.apiEstado ?? ''
        ]
            .join('|')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .trim();
    };

    const parseApiResponse = (json) => {
        if (!json || typeof json !== 'object') {
            throw new Error('Respuesta JSON vacía o inválida.');
        }
        const payload = json.data && typeof json.data === 'object' ? json.data : json;
        const lista = Array.isArray(payload.lista) ? payload.lista : [];
        const parsedTotal = Number(payload.numRegistros);
        const numRegistros = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : null;
        return { lista, numRegistros };
    };

    const resolveTotalPagesForEntity = (numRegistros, receivedCount, maxPagesPerEntity, batchSize = DEFAULT_BATCH_SIZE) => {
        if (numRegistros === 0 || receivedCount === 0) {
            return 0;
        }
        let calculated = null;
        if (numRegistros !== null) {
            const effectivePageSize = batchSize > 0 ? batchSize : DEFAULT_BATCH_SIZE;
            calculated = Math.ceil(numRegistros / effectivePageSize);
        }
        if (maxPagesPerEntity !== null && maxPagesPerEntity !== undefined) {
            return calculated !== null ? Math.min(calculated, maxPagesPerEntity) : maxPagesPerEntity;
        }
        return calculated;
    };

    const parseConfigInput = (inputVal, defaults, entidades = DEFAULT_ENTIDADES) => {
        const config = { ...defaults };
        if (inputVal === null || inputVal === undefined || String(inputVal).trim() === '') {
            return config;
        }

        const parts = String(inputVal).split(',').map((s) => s.trim());

        // 1) Índice de entidad (1..N) o código con prefijo `#` (ej. #572)
        if (parts[0]) {
            if (parts[0].startsWith('#')) {
                const code = parseInt(parts[0].slice(1), 10);
                const idx = entidades.indexOf(code);
                if (idx !== -1) {
                    config.startEntityIndex = idx;
                }
            } else {
                const oneBased = parseInt(parts[0], 10);
                if (!isNaN(oneBased) && oneBased >= 1 && oneBased <= entidades.length) {
                    config.startEntityIndex = oneBased - 1;
                }
            }
        }

        // 2) Página inicial para la primera entidad
        if (parts[1]) {
            const startPage = parseInt(parts[1], 10);
            if (!isNaN(startPage) && startPage >= 1) {
                config.startPage = startPage;
            }
        }

        // 3) Máximo de páginas por entidad (`auto` = todas según numRegistros)
        if (parts[2]) {
            if (parts[2].toLowerCase() === 'auto') {
                config.maxPagesPerEntity = null;
            } else {
                const maxPages = parseInt(parts[2], 10);
                if (!isNaN(maxPages) && maxPages >= 1) {
                    config.maxPagesPerEntity = maxPages;
                }
            }
        }

        // 4) fechaInicio
        if (parts[3] && isValidIsoDate(parts[3])) {
            config.fechaInicio = parts[3];
        }

        // 5) fechaFin
        if (parts[4] && isValidIsoDate(parts[4])) {
            config.fechaFin = parts[4];
        }

        if (config.fechaInicio > config.fechaFin) {
            config.fechaInicio = defaults.fechaInicio;
            config.fechaFin = defaults.fechaFin;
        }

        return config;
    };

    const normalizeRuntimeConfig = (raw = {}, defaults = {}) => {
        const merged = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
        const entidades = Array.isArray(merged.entidades) && merged.entidades.length > 0 ? merged.entidades : defaults.entidades;
        let startEntityIndex = Number.isInteger(merged.startEntityIndex) ? merged.startEntityIndex : defaults.startEntityIndex;
        if (merged.startEntityCode !== undefined && merged.startEntityCode !== null && merged.startEntityCode !== '') {
            const codeIdx = entidades.indexOf(Number(merged.startEntityCode));
            if (codeIdx !== -1) startEntityIndex = codeIdx;
        }
        if (startEntityIndex < 0 || startEntityIndex >= entidades.length) startEntityIndex = defaults.startEntityIndex;

        const startPage = Number.isInteger(merged.startPage) && merged.startPage >= 1 ? merged.startPage : defaults.startPage;
        const maxPagesPerEntity =
            merged.maxPagesPerEntity === null || merged.maxPagesPerEntity === undefined || merged.maxPagesPerEntity === 'auto'
                ? null
                : (Number.isInteger(merged.maxPagesPerEntity) && merged.maxPagesPerEntity >= 1 ? merged.maxPagesPerEntity : defaults.maxPagesPerEntity);

        const fechaInicio = isValidIsoDate(merged.fechaInicio) ? merged.fechaInicio : defaults.fechaInicio;
        const fechaFin = isValidIsoDate(merged.fechaFin) ? merged.fechaFin : defaults.fechaFin;

        return {
            ...merged,
            entidades,
            startEntityIndex,
            startPage,
            maxPagesPerEntity,
            fechaInicio: fechaInicio <= fechaFin ? fechaInicio : defaults.fechaInicio,
            fechaFin: fechaInicio <= fechaFin ? fechaFin : defaults.fechaFin,
            resumeFromSavedProgress: merged.resumeFromSavedProgress !== false,
            useExistingIndexedDB: merged.useExistingIndexedDB !== false,
            promptForConfig: merged.promptForConfig !== false
        };
    };

    const sampleItems = (allItems, sampleSize = 100, rng = Math.random) => {
        const k = Math.max(0, Math.min(sampleSize, allItems.length));
        const pool = [...allItems];
        const sample = [];
        for (let i = 0; i < k; i++) {
            const j = i + Math.floor(rng() * (pool.length - i));
            const temp = pool[i];
            pool[i] = pool[j];
            pool[j] = temp;
            sample.push(pool[i]);
        }
        return sample;
    };

    const stripInternalFields = (record) => {
        const cleanObj = { ...record };
        delete cleanObj._dedupId;
        return cleanObj;
    };

    const buildSessionHeaders = (accessToken, captchaToken) => {
        const headers = {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json; charset=utf-8'
        };
        if (accessToken && String(accessToken).trim()) {
            const clean = String(accessToken).trim().replace(/^bearer\s+/i, '');
            headers.Authorization = `bearer ${clean}`;
        }
        if (captchaToken && String(captchaToken).trim()) {
            headers.Captcha = String(captchaToken).trim();
        }
        return headers;
    };

    const getTurnstileToken = (turnstile = globalScope.turnstile, timeoutMs = TURNSTILE_TIMEOUT, sitekey = TURNSTILE_SITEKEY) => {
        if (!turnstile || typeof turnstile.render !== 'function') {
            return Promise.resolve({ token: '', error: 'turnstile-no-disponible' });
        }
        if (typeof document === 'undefined') {
            return Promise.resolve({ token: '', error: 'sin-document' });
        }

        return new Promise((resolve) => {
            const container = document.createElement('div');
            container.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:999998;';
            document.body.appendChild(container);
            let widgetId = null;
            let settled = false;

            const cleanup = () => {
                clearTimeout(timer);
                if (widgetId !== null && typeof turnstile.remove === 'function') {
                    try {
                        turnstile.remove(widgetId);
                    } catch {}
                }
                if (container.parentNode) container.parentNode.removeChild(container);
            };
            const finish = (token, error) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve({ token: token || '', error: error || null });
            };
            const timer = setTimeout(() => finish('', 'timeout'), timeoutMs);

            try {
                widgetId = turnstile.render(container, {
                    sitekey,
                    callback: (token) => finish(token || '', token ? null : 'token-vacio'),
                    'error-callback': (err) => finish('', `turnstile-error:${err || 'unknown'}`),
                    'expired-callback': () => finish('', 'expired'),
                    'timeout-callback': () => finish('', 'turnstile-timeout')
                });
            } catch (e) {
                finish('', `render-exception:${e && e.message ? e.message : e}`);
            }
        });
    };

    const resolveApiErrorMessage = (json) => {
        const errores = json && json.data && json.data.errores;
        if (Array.isArray(errores) && errores.length > 0) {
            return errores.map((e) => e.mensaje || e.causa || 'Error desconocido').join('; ');
        }
        return null;
    };

    const fetchApiPage = async (url, headers, fetchImpl = globalScope.fetch, timeoutMs = REQUEST_TIMEOUT) => {
        let timedOut = false;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller
            ? setTimeout(() => {
                  timedOut = true;
                  controller.abort();
              }, timeoutMs)
            : null;

        try {
            const response = await fetchImpl(url, {
                method: 'GET',
                headers,
                credentials: 'same-origin',
                cache: 'no-store',
                signal: controller ? controller.signal : undefined
            });

            if (response.status === 401 || response.status === 403) {
                return {
                    ok: false,
                    status: response.status,
                    needsUserAction: true,
                    error: `HTTP ${response.status} (sesión expirada o verificación requerida)`
                };
            }

            if (!response.ok) {
                let apiMessage = null;
                try {
                    apiMessage = resolveApiErrorMessage(await response.json());
                } catch {}
                const tokenMissing = apiMessage && /token/i.test(apiMessage);
                return {
                    ok: false,
                    status: response.status,
                    needsUserAction: tokenMissing,
                    error: `HTTP ${response.status}${apiMessage ? ` (${apiMessage})` : ''}`
                };
            }

            const contentType =
                (response.headers && typeof response.headers.get === 'function'
                    ? response.headers.get('content-type')
                    : '') || '';

            if (contentType && !contentType.toLowerCase().includes('json')) {
                return {
                    ok: false,
                    status: response.status,
                    needsUserAction: true,
                    error: `Respuesta no-JSON (${contentType}): complete verificación en la página.`
                };
            }

            const json = await response.json();
            const { lista, numRegistros } = parseApiResponse(json);
            return { ok: true, status: response.status, lista, numRegistros };
        } catch (err) {
            if (err && err.name === 'AbortError' && timedOut) {
                return {
                    ok: false,
                    status: 0,
                    needsUserAction: false,
                    error: `Timeout tras ${timeoutMs / 1000}s esperando la API`
                };
            }
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    // Exportar utilidades si se importa en entorno Node (tests)
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            DB_NAME,
            STORE_NAME,
            API_BASE_URL,
            DEFAULT_TIPO_BUSQUEDA,
            DEFAULT_TIPO_ENTIDAD_BUSQUEDA,
            DEFAULT_FECHA_INICIO,
            DEFAULT_FECHA_FIN,
            DEFAULT_ENTIDADES,
            formatTime,
            isValidIsoDate,
            buildApiUrl,
            generateUniqueId,
            parseApiResponse,
            resolveTotalPagesForEntity,
            parseConfigInput,
            sampleItems,
            stripInternalFields,
            buildSessionHeaders,
            getTurnstileToken,
            resolveApiErrorMessage,
            fetchApiPage
        };
    }

    // Ejecutar únicamente en navegador (consola DevTools)
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return;
    }

    // ==========================================
    // PERSISTENCIA ROBUSTA (IndexedDB + Progreso)
    // ==========================================
    const initDB = () => {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, 1);
            request.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: '_dedupId' });
                }
            };
            request.onsuccess = (e) => resolve(e.target.result);
            request.onerror = (e) => reject(e.target.error);
        });
    };

    const loadAllRecordsFromDB = (db) => {
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    };

    const saveRecordsToDB = (db, records) => {
        return new Promise((resolve, reject) => {
            if (!records || records.length === 0) return resolve();
            const tx = db.transaction([STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            records.forEach((rec) => {
                store.put(rec);
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    };

    const loadSavedProgress = () => {
        try {
            const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    };

    const saveProgress = (progress) => {
        try {
            localStorage.setItem(
                PROGRESS_STORAGE_KEY,
                JSON.stringify({ updatedAt: new Date().toISOString(), ...progress })
            );
        } catch {
            // Ignorar si localStorage no está disponible o lleno
        }
    };

    // ==========================================
    // DESCARGA DE ARCHIVOS (JSONL)
    // ==========================================
    const downloadJsonlBlob = (items, fileNamePrefix) => {
        const jsonlContent = items.map((obj) => JSON.stringify(stripInternalFields(obj))).join('\n');
        const blob = new Blob([jsonlContent], { type: 'application/jsonlines+json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${fileNamePrefix}_${items.length}_${Date.now()}.jsonl`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    window.descargarAvanceJSONL = function (fileNamePrefix = 'sigep_ap_avance') {
        const dataArray = Array.from(window.sigepDataMap ? window.sigepDataMap.values() : []);
        if (dataArray.length === 0) {
            console.warn('⚠️ No hay registros para descargar.');
            alert('No hay registros recopilados todavía.');
            return;
        }

        downloadJsonlBlob(dataArray, fileNamePrefix);
        console.log(`💾 Archivo JSONL descargado con ${dataArray.length} registros.`);
    };

    // ==========================================
    // MUESTREO ALEATORIO SIMPLE (MAS)
    // ==========================================
    window.muestrearRegistros = function (sampleSize = 100, download = true) {
        const allItems = Array.from(window.sigepDataMap ? window.sigepDataMap.values() : []);
        if (allItems.length === 0) {
            console.warn('⚠️ No hay registros en memoria para muestrear.');
            alert('No hay registros para muestrear.');
            return [];
        }

        const sample = sampleItems(allItems, sampleSize);
        console.log(
            `🎲 [Muestreo MAS] ${sample.length} registros seleccionados de una población de ${allItems.length} (${((sample.length / allItems.length) * 100).toFixed(2)}%).`
        );

        if (download && sample.length > 0) {
            downloadJsonlBlob(sample, 'sigep_ap_muestra');
        }
        return sample;
    };

    // ==========================================
    // INTERFAZ FLOTANTE (HUD)
    // ==========================================
    const syncPauseButton = () => {
        const btn = document.getElementById('hud-btn-pause');
        if (!btn) return;
        btn.innerText = window.__sigepScrapingPaused ? '▶️ Reanudar' : '⏸️ Pausar';
        btn.style.background = window.__sigepScrapingPaused ? '#16a34a' : '#475569';
    };

    const createOrUpdateHUD = () => {
        let hud = document.getElementById('sigep-hud');
        if (!hud) {
            hud = document.createElement('div');
            hud.id = 'sigep-hud';
            hud.style.cssText = `
                position: fixed;
                bottom: 20px;
                right: 20px;
                z-index: 999999;
                background: #1e293b;
                color: #f8fafc;
                padding: 14px 18px;
                border-radius: 12px;
                box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4), 0 8px 10px -6px rgba(0, 0, 0, 0.3);
                font-family: system-ui, -apple-system, sans-serif;
                font-size: 13px;
                width: 350px;
                border: 1px solid #334155;
            `;
            hud.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                    <strong style="color:#38bdf8; font-size:14px;">🏛️ SIGEP Extractor AP</strong>
                    <span id="hud-status-badge" style="background:#0284c7; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:bold;">Iniciando</span>
                </div>
                <div style="margin-bottom:4px; display:flex; justify-content:space-between;">
                    <span>Registros acumulados:</span>
                    <strong id="hud-records" style="color:#4ade80;">0</strong>
                </div>
                <div style="margin-bottom:4px; display:flex; justify-content:space-between;">
                    <span>Entidad actual:</span>
                    <strong id="hud-entity">--</strong>
                </div>
                <div style="margin-bottom:4px; display:flex; justify-content:space-between;">
                    <span>Página / Total entidad:</span>
                    <strong id="hud-page">1 / --</strong>
                </div>
                <div style="margin-bottom:4px; display:flex; justify-content:space-between;">
                    <span>Tiempo estimado (ETA):</span>
                    <strong id="hud-eta">Calculando...</strong>
                </div>
                <div style="margin-bottom:10px; font-size:11px; color:#94a3b8; word-break:break-word;" id="hud-detail">
                    Iniciando extractor API por entidades (tipoBusqueda=AP)...
                </div>
                <div style="display:flex; gap:6px;">
                    <button id="hud-btn-pause" style="flex:1; background:#475569; border:none; color:white; padding:6px; border-radius:6px; cursor:pointer; font-size:12px; font-weight:bold;">⏸️ Pausar</button>
                    <button id="hud-btn-download" style="flex:1; background:#0284c7; border:none; color:white; padding:6px; border-radius:6px; cursor:pointer; font-size:12px; font-weight:bold;">💾 Descargar</button>
                    <button id="hud-btn-stop" style="background:#dc2626; border:none; color:white; padding:6px 10px; border-radius:6px; cursor:pointer; font-size:12px; font-weight:bold;">⏹️</button>
                </div>
            `;
            document.body.appendChild(hud);

            document.getElementById('hud-btn-pause').onclick = () => {
                window.__sigepScrapingPaused = !window.__sigepScrapingPaused;
                syncPauseButton();
                console.log(
                    window.__sigepScrapingPaused
                        ? '⏸️ Extracción pausada por usuario.'
                        : '▶️ Extracción reanudada.'
                );
            };

            document.getElementById('hud-btn-download').onclick = () => {
                window.descargarAvanceJSONL();
            };

            document.getElementById('hud-btn-stop').onclick = () => {
                if (confirm('¿Deseas detener la extracción y descargar los datos actuales?')) {
                    window.__sigepScrapingActive = false;
                    window.descargarAvanceJSONL();
                }
            };
        }
        return hud;
    };

    const updateHUD = (data) => {
        createOrUpdateHUD();
        if (data.records !== undefined) {
            document.getElementById('hud-records').innerText = data.records.toLocaleString();
        }
        if (data.entity !== undefined) {
            const el = document.getElementById('hud-entity');
            if (el) el.innerText = data.entity;
        }
        if (data.page !== undefined) {
            document.getElementById('hud-page').innerText = `${data.page} / ${data.totalPages ?? '--'}`;
        }
        if (data.eta !== undefined) {
            document.getElementById('hud-eta').innerText = data.eta;
        }
        if (data.status !== undefined) {
            document.getElementById('hud-status-badge').innerText = data.status;
        }
        if (data.detail !== undefined) {
            document.getElementById('hud-detail').innerText = data.detail;
        }
        syncPauseButton();
    };

    // ==========================================
    // EJECUCIÓN PRINCIPAL (NAVEGADOR)
    // ==========================================
    (async function runBrowserExtractor() {
        const runtimeDefaults = {
            entidades: [...DEFAULT_ENTIDADES],
            tipoBusqueda: DEFAULT_TIPO_BUSQUEDA,
            tipoEntidadBusqueda: DEFAULT_TIPO_ENTIDAD_BUSQUEDA,
            fechaInicio: DEFAULT_FECHA_INICIO,
            fechaFin: DEFAULT_FECHA_FIN,
            turnstileSitekey: TURNSTILE_SITEKEY,
            startEntityIndex: 0,
            startEntityCode: null,
            startPage: 1,
            maxPagesPerEntity: null,
            resumeFromSavedProgress: true,
            useExistingIndexedDB: true,
            promptForConfig: true,
            batchSize: DEFAULT_BATCH_SIZE,
            minPageDelayMs: MIN_PAGE_DELAY,
            maxPageDelayMs: MAX_PAGE_DELAY,
            requestTimeoutMs: REQUEST_TIMEOUT,
            turnstileTimeoutMs: TURNSTILE_TIMEOUT,
            maxPageRetries: MAX_PAGE_RETRIES,
            maxRecoveryCycles: MAX_RECOVERY_CYCLES,
            autoDownloadInterval: AUTO_DOWNLOAD_INTERVAL
        };

        const fileConfig = normalizeRuntimeConfig(globalScope.SIGEP_AP_CONFIG || {}, runtimeDefaults);
        const entidades = [...fileConfig.entidades];

        console.log(
            `🚀 Iniciando SIGEP Extractor AP (${entidades.length} entidades, ${fileConfig.fechaInicio}..${fileConfig.fechaFin})...`
        );
        createOrUpdateHUD();

        // 1. Inicializar IndexedDB y cargar progreso previo
        const db = await initDB();
        const storedList = fileConfig.useExistingIndexedDB ? await loadAllRecordsFromDB(db) : [];

        window.sigepDataMap = new Map();
        storedList.forEach((item) => {
            const dedupId = item._dedupId || generateUniqueId(item);
            item._dedupId = dedupId;
            window.sigepDataMap.set(dedupId, item);
        });

        console.log(
            `📂 Base de datos ${fileConfig.useExistingIndexedDB ? 'cargada' : 'omitida por configuración'} con ${window.sigepDataMap.size} registros previos.`
        );

        const savedProgress = fileConfig.resumeFromSavedProgress ? loadSavedProgress() : null;
        const suggestedEntityIdx =
            savedProgress &&
            Number.isInteger(savedProgress.entityIndex) &&
            savedProgress.entityIndex >= 0 &&
            savedProgress.entityIndex < entidades.length
                ? savedProgress.entityIndex
                : fileConfig.startEntityIndex;
        const suggestedStartPage =
            savedProgress && Number.isInteger(savedProgress.page) && savedProgress.page >= 1
                ? savedProgress.page
                : fileConfig.startPage;

        const defaultConfig = {
            startEntityIndex: suggestedEntityIdx,
            startPage: suggestedStartPage,
            maxPagesPerEntity: fileConfig.maxPagesPerEntity,
            fechaInicio: (savedProgress && isValidIsoDate(savedProgress.fechaInicio) && savedProgress.fechaInicio) || fileConfig.fechaInicio,
            fechaFin: (savedProgress && isValidIsoDate(savedProgress.fechaFin) && savedProgress.fechaFin) || fileConfig.fechaFin
        };

        // 2. Configuración interactiva (modal con auto-aceptación)
        let config = defaultConfig;
        if (fileConfig.promptForConfig) {
            try {
                const suggestedCode = entidades[defaultConfig.startEntityIndex];
                const suggestedValue = `${defaultConfig.startEntityIndex + 1}, ${defaultConfig.startPage}, ${defaultConfig.maxPagesPerEntity ?? 'auto'}, ${defaultConfig.fechaInicio}, ${defaultConfig.fechaFin}`;
                const timeoutMs = 60000;

                const inputVal = await new Promise((resolve) => {
                    const existing = document.getElementById('sigep-config-modal');
                    if (existing) existing.remove();
                    const overlay = document.createElement('div');
                    overlay.id = 'sigep-config-modal';
                    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000000;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;';
                    overlay.innerHTML = ''
                        + '<div style="background:#0f172a;color:#f8fafc;padding:20px 22px;border-radius:14px;border:1px solid #334155;width:min(560px,92vw);box-shadow:0 20px 40px rgba(0,0,0,.45);">'
                        + `<div style="font-weight:700;color:#38bdf8;font-size:16px;margin-bottom:8px;">SIGEP Extractor AP (${entidades.length} entidades)</div>`
                        + `<div style="font-size:12px;color:#cbd5e1;line-height:1.45;margin-bottom:10px;">Registros en BD local: <strong>${window.sigepDataMap.size.toLocaleString()}</strong><br>Formato: <code>indiceEntidad(1-${entidades.length} o #codigo), pagInicio, maxPagPorEntidad, fechaInicio, fechaFin</code><br>Sugerido: #${defaultConfig.startEntityIndex + 1} (entidad ${suggestedCode}), pág ${defaultConfig.startPage}</div>`
                        + `<input id="sigep-config-input" value="${suggestedValue}" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f8fafc;font-size:13px;margin-bottom:12px;" />`
                        + '<div style="display:flex;gap:8px;align-items:center;">'
                        + '<button id="sigep-config-ok" style="background:#0284c7;border:none;color:white;padding:8px 14px;border-radius:8px;font-weight:700;cursor:pointer;">Continuar</button>'
                        + '<span id="sigep-config-timer" style="font-size:12px;color:#94a3b8;">Se aceptará automáticamente en 60s</span>'
                        + '</div></div>';
                    document.body.appendChild(overlay);
                    const input = document.getElementById('sigep-config-input');
                    const timerEl = document.getElementById('sigep-config-timer');
                    let remaining = 60;
                    let done = false;
                    const finish = (val) => { if (done) return; done = true; clearInterval(iv); overlay.remove(); resolve(val); };
                    document.getElementById('sigep-config-ok').onclick = () => finish(input.value);
                    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(input.value); });
                    input.focus(); input.select();
                    const iv = setInterval(() => {
                        remaining -= 1;
                        if (remaining <= 0) { console.warn('⚠️ Sin respuesta en 60s; se usará la configuración mostrada.'); finish(input.value || suggestedValue); return; }
                        timerEl.textContent = `Se aceptará automáticamente en ${remaining}s`;
                    }, 1000);
                });
                config = parseConfigInput(inputVal, defaultConfig, entidades);
            } catch {
                console.warn('⚠️ No se pudo mostrar configuración interactiva, usando configuración por defecto.');
            }
        } else {
            console.log('⚙️ Configuración cargada desde archivo/global (sin prompt).');
        }

        console.log(
            `🎯 Configuración: Entidad inicial=${config.startEntityIndex + 1}/${entidades.length} (cód ${entidades[config.startEntityIndex]}), Pág inicial=${config.startPage}, Máx págs/entidad=${config.maxPagesPerEntity ?? 'auto'}, Fechas=${config.fechaInicio}..${config.fechaFin}`
        );

        // Aplicar overrides runtime
        const tipoBusqueda = fileConfig.tipoBusqueda || DEFAULT_TIPO_BUSQUEDA;
        const tipoEntidadBusqueda = fileConfig.tipoEntidadBusqueda ?? DEFAULT_TIPO_ENTIDAD_BUSQUEDA;
        const batchSize = fileConfig.batchSize;
        const minPageDelayMs = fileConfig.minPageDelayMs;
        const maxPageDelayMs = fileConfig.maxPageDelayMs;
        const requestTimeoutMs = fileConfig.requestTimeoutMs;
        const turnstileTimeoutMs = fileConfig.turnstileTimeoutMs;
        const turnstileSitekey = fileConfig.turnstileSitekey || TURNSTILE_SITEKEY;
        const maxPageRetries = fileConfig.maxPageRetries;
        const maxRecoveryCycles = fileConfig.maxRecoveryCycles;
        const autoDownloadInterval = fileConfig.autoDownloadInterval;

        // 3. Bucle principal: iterar entidades y paginar cada una
        window.__sigepScrapingActive = true;
        window.__sigepScrapingPaused = false;

        const sessionStartTime = Date.now();
        let lastAutoDownloadCount = window.sigepDataMap.size;
        let entitiesProcessedThisRun = 0;

        for (let entityIdx = config.startEntityIndex; entityIdx < entidades.length; entityIdx++) {
            if (!window.__sigepScrapingActive) break;

            const entidadCode = entidades[entityIdx];
            const entityLabel = `${entidadCode} (${entityIdx + 1}/${entidades.length})`;
            let currentPage = entityIdx === config.startEntityIndex ? config.startPage : 1;
            let entityTotalPages = config.maxPagesPerEntity;
            let entityBatchSize = batchSize;
            let entityRecordsAdded = 0;
            let entityHaltedOnError = false;

            console.log(`🏢 [Entidad ${entityIdx + 1}/${entidades.length}] Iniciando entidadBusqueda=${entidadCode} desde draw=${currentPage}...`);

            while (window.__sigepScrapingActive) {
                if (entityTotalPages !== null && currentPage > entityTotalPages) {
                    break;
                }

                // Pausa interactiva desde el HUD
                while (window.__sigepScrapingPaused && window.__sigepScrapingActive) {
                    updateHUD({
                        entity: entityLabel,
                        page: currentPage,
                        totalPages: entityTotalPages ?? '--',
                        status: 'Pausado',
                        detail: 'Haga clic en "Reanudar" cuando esté listo.'
                    });
                    await sleep(1000);
                }
                if (!window.__sigepScrapingActive) break;

                const url = buildApiUrl(API_BASE_URL, {
                    tipoBusqueda,
                    draw: currentPage,
                    entidadBusqueda: entidadCode,
                    tipoEntidadBusqueda,
                    fechaInicio: config.fechaInicio,
                    fechaFin: config.fechaFin
                });

            let pageSucceeded = false;
            let retryAttempt = 0;
            let recoveryCycles = 0;

                while (!pageSucceeded && retryAttempt < maxPageRetries && window.__sigepScrapingActive) {
                    retryAttempt++;
                    updateHUD({
                        records: window.sigepDataMap.size,
                        entity: entityLabel,
                        page: currentPage,
                        totalPages: entityTotalPages ?? '--',
                        status: retryAttempt > 1 ? `Reintento ${retryAttempt}` : 'Cargando',
                        detail: `Entidad ${entidadCode} | draw=${currentPage} (${config.fechaInicio}..${config.fechaFin})`
                    });

                    try {
                        const accessToken = sessionStorage.getItem('ps_accessToken') || '';
                        const turnstileResult = await getTurnstileToken(window.turnstile, turnstileTimeoutMs, turnstileSitekey);
                        const captchaToken = window.__sigepCaptchaToken || turnstileResult.token;
                        if (!captchaToken) {
                            window.__sigepScrapingPaused = true;
                            updateHUD({
                                entity: entityLabel,
                                page: currentPage,
                                totalPages: entityTotalPages ?? '--',
                                status: 'Verificación',
                                detail: 'No se pudo generar el token CAPTCHA. Complete la verificación en la página y pulse Reanudar.'
                            });
                            console.warn(`⚠️ No se pudo obtener token de Turnstile (${turnstileResult.error}); configure window.__sigepCaptchaToken manualmente.`);
                            while (window.__sigepScrapingPaused && window.__sigepScrapingActive) {
                                await sleep(1000);
                            }
                            retryAttempt = 0;
                            continue;
                        }
                        const headers = buildSessionHeaders(accessToken, captchaToken);
                        const result = await fetchApiPage(url, headers, window.fetch.bind(window), requestTimeoutMs);

                        if (result.ok) {
                            if (currentPage === 1 && result.lista.length >= batchSize) {
                                entityBatchSize = result.lista.length;
                            }

                            const resolved = resolveTotalPagesForEntity(
                                result.numRegistros,
                                result.lista.length,
                                config.maxPagesPerEntity,
                                entityBatchSize
                            );
                            if (resolved !== null) {
                                entityTotalPages = resolved;
                            }

                            const newlyAdded = [];
                            result.lista.forEach((raw) => {
                                const dedupId = generateUniqueId(raw);
                                if (!window.sigepDataMap.has(dedupId)) {
                                    const rec = { ...raw, _dedupId: dedupId };
                                    window.sigepDataMap.set(dedupId, rec);
                                    newlyAdded.push(rec);
                                }
                            });

                            if (newlyAdded.length > 0) {
                                await saveRecordsToDB(db, newlyAdded);
                                entityRecordsAdded += newlyAdded.length;
                            }

                            const currentTotal = window.sigepDataMap.size;
                            const remainingEntities = Math.max(0, entidades.length - (entityIdx + 1));
                            let etaStr = '--';
                            if (entitiesProcessedThisRun > 0) {
                                const msPerEntity = (Date.now() - sessionStartTime) / entitiesProcessedThisRun;
                                etaStr = formatTime(remainingEntities * msPerEntity);
                            }

                            saveProgress({
                                entityIndex: entityIdx,
                                entityCode: entidadCode,
                                page: currentPage + 1,
                                fechaInicio: config.fechaInicio,
                                fechaFin: config.fechaFin
                            });

                            updateHUD({
                                records: currentTotal,
                                entity: entityLabel,
                                page: currentPage,
                                totalPages: entityTotalPages ?? '--',
                                eta: etaStr,
                                status: 'Extrayendo',
                                detail: `Entidad ${entidadCode}: +${newlyAdded.length} nuevos (pág ${currentPage}/${entityTotalPages ?? '--'}). Total: ${currentTotal.toLocaleString()}`
                            });

                            console.log(
                                `✅ Entidad ${entidadCode} (${entityIdx + 1}/${entidades.length}) | Pág ${currentPage}/${entityTotalPages ?? '--'} | recibidos=${result.lista.length} | +${newlyAdded.length} nuevos | Total: ${currentTotal}`
                            );

                            if (currentTotal - lastAutoDownloadCount >= autoDownloadInterval) {
                                console.log(`💾 Guardado automático de seguridad (${currentTotal} registros)...`);
                                window.descargarAvanceJSONL('sigep_ap_seguridad');
                                lastAutoDownloadCount = currentTotal;
                            }

                            pageSucceeded = true;

                            if (result.lista.length === 0 || (entityTotalPages !== null && currentPage >= entityTotalPages)) {
                                break;
                            }
                        } else if (result.needsUserAction) {
                            console.warn(
                                `⚠️ ${result.error} en entidad ${entidadCode} pág ${currentPage}. Pausando para intervención manual.`
                            );
                            window.__sigepScrapingPaused = true;
                            updateHUD({
                                entity: entityLabel,
                                page: currentPage,
                                totalPages: entityTotalPages ?? '--',
                                status: 'Verificación',
                                detail: `${result.error}. Verifica sesión/CAPTCHA en la página y pulsa Reanudar.`
                            });
                            while (window.__sigepScrapingPaused && window.__sigepScrapingActive) {
                                await sleep(1000);
                            }
                            retryAttempt = 0;
                        } else {
                            console.warn(
                                `⚠️ Error ${result.error} en entidad ${entidadCode} pág ${currentPage} (intento ${retryAttempt}/${maxPageRetries}).`
                            );
                            await sleep(2000 * retryAttempt);
                        }
                    } catch (err) {
                        console.warn(
                            `⚠️ Excepción en entidad ${entidadCode} pág ${currentPage} (intento ${retryAttempt}/${maxPageRetries}):`,
                            err
                        );
                        await sleep(2000 * retryAttempt);
                    }
                }

                if (!pageSucceeded) {
                    if (recoveryCycles < maxRecoveryCycles && window.__sigepScrapingActive) {
                        recoveryCycles++;
                        console.warn(
                            `❌ No se pudo consultar entidad ${entidadCode} pág ${currentPage} tras ${maxPageRetries} intentos. Reiniciando ciclo ${recoveryCycles}/${maxRecoveryCycles}...`
                        );
                        updateHUD({
                            entity: entityLabel,
                            page: currentPage,
                            totalPages: entityTotalPages ?? '--',
                            status: 'Reiniciando',
                            detail: `Entidad ${entidadCode} pág ${currentPage}: ciclo ${recoveryCycles}/${maxRecoveryCycles}.`
                        });
                        await sleep(2000 * recoveryCycles);
                        retryAttempt = 0;
                        continue;
                    }

                    console.error(
                        `❌ No se pudo consultar entidad ${entidadCode} pág ${currentPage} tras ${maxPageRetries} intentos y ${maxRecoveryCycles} reinicios. Pausando.`
                    );
                    entityHaltedOnError = true;
                    updateHUD({
                        entity: entityLabel,
                        page: currentPage,
                        totalPages: entityTotalPages ?? '--',
                        status: 'Pausado',
                        detail: `Pausado en entidad ${entidadCode} pág ${currentPage}. Revise sesión/CAPTCHA y pulse Reanudar.`
                    });
                    window.__sigepScrapingPaused = true;
                    while (window.__sigepScrapingPaused && window.__sigepScrapingActive) {
                        await sleep(1000);
                    }
                    retryAttempt = 0;
                    recoveryCycles = 0;
                    continue;
                }

                if (!window.__sigepScrapingActive) break;

                if (entityTotalPages !== null && currentPage >= entityTotalPages) {
                    break;
                }

                currentPage++;
                await randomDelay(minPageDelayMs, maxPageDelayMs);
            }

            if (entityHaltedOnError || !window.__sigepScrapingActive) break;

            entitiesProcessedThisRun++;
            console.log(
                `🏁 Entidad ${entidadCode} (${entityIdx + 1}/${entidades.length}) completada (+${entityRecordsAdded} nuevos).`
            );

            // Guardar avance apuntando a la siguiente entidad
            saveProgress({
                entityIndex: entityIdx + 1 < entidades.length ? entityIdx + 1 : 0,
                entityCode: entidades[entityIdx + 1] ?? entidades[0],
                page: 1,
                fechaInicio: config.fechaInicio,
                fechaFin: config.fechaFin
            });

            if (entityIdx + 1 < entidades.length) {
                await randomDelay(minPageDelayMs, maxPageDelayMs);
            }
        }

        console.log('🎉 Extracción por entidades finalizada.');
        updateHUD({
            status: 'Completado',
            detail: `Finalizado con ${window.sigepDataMap.size.toLocaleString()} registros.`
        });
        if (window.sigepDataMap.size > 0) {
            window.descargarAvanceJSONL('sigep_ap_completo');
        }
    })().catch((err) => {
        console.error('❌ Error crítico en SIGEP Extractor AP:', err);
    });
})(typeof globalThis !== 'undefined' ? globalThis : this);
