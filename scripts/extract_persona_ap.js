'use strict';

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { samplePages } = require('../sampling');

const DEFAULT_API_BASE_URL = 'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista';
const DEFAULT_TIPO_BUSQUEDA = 'AP';
const DEFAULT_FECHA_INICIO = '2026-08-01';
const DEFAULT_FECHA_FIN = '2026-12-21';
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_DELAY_MS = 1800;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 3;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates that a string is a real calendar date in YYYY-MM-DD format.
 */
function isValidIsoDate(value) {
    if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
        return false;
    }
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}

/**
 * Validates and builds the SIGEP persona/lista API URL for a given page (draw).
 */
function buildApiUrl(baseUrl, { tipoBusqueda, draw, fechaInicio, fechaFin }) {
    if (!tipoBusqueda || typeof tipoBusqueda !== 'string') {
        throw new Error('tipoBusqueda inválido: debe ser una cadena no vacía.');
    }
    if (!Number.isInteger(draw) || draw < 1) {
        throw new Error(`draw inválido: ${draw}. Debe ser un entero >= 1.`);
    }
    if (!isValidIsoDate(fechaInicio)) {
        throw new Error(`fechaInicio inválida: "${fechaInicio}". Use formato YYYY-MM-DD.`);
    }
    if (!isValidIsoDate(fechaFin)) {
        throw new Error(`fechaFin inválida: "${fechaFin}". Use formato YYYY-MM-DD.`);
    }
    if (fechaInicio > fechaFin) {
        throw new Error(`Rango de fechas inválido: fechaInicio (${fechaInicio}) > fechaFin (${fechaFin}).`);
    }

    const url = new URL(baseUrl);
    url.searchParams.set('tipoBusqueda', tipoBusqueda.trim());
    url.searchParams.set('draw', String(draw));
    url.searchParams.set('fechaInicio', fechaInicio);
    url.searchParams.set('fechaFin', fechaFin);
    return url.toString();
}

/**
 * Builds standard JSON request headers with optional externally provided auth/captcha tokens.
 */
function buildRequestHeaders({ bearerToken, captchaToken } = {}) {
    const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json; charset=utf-8'
    };

    if (bearerToken && String(bearerToken).trim()) {
        const cleanToken = String(bearerToken).trim().replace(/^bearer\s+/i, '');
        headers.Authorization = `bearer ${cleanToken}`;
    }

    if (captchaToken && String(captchaToken).trim()) {
        headers.Captcha = String(captchaToken).trim();
    }

    return headers;
}

/**
 * Computes a deterministic deduplication key for a SIGEP persona record.
 */
function buildRecordKey(record) {
    const fullName =
        record.razonSocial ||
        [record.nombres, record.primerApellido, record.segundoApellido].filter(Boolean).join(' ');

    return [
        record.id ?? '',
        record.memorandum ?? '',
        record.entidad ?? '',
        record.siglaEntidad ?? '',
        record.descUnidad ?? '',
        fullName,
        record.descCargo ?? '',
        record.descPuesto ?? '',
        record.monto ?? '',
        record.fechaIni ?? '',
        record.fechaFin ?? '',
        record.apiEstado ?? ''
    ]
        .join('|')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Parses the SIGEP API response payload (supports { data: { lista, numRegistros } } or flat object).
 */
function parseApiResponse(json) {
    if (!json || typeof json !== 'object') {
        throw new Error('Respuesta JSON vacía o con formato inesperado.');
    }

    const payload = json.data && typeof json.data === 'object' ? json.data : json;
    const lista = Array.isArray(payload.lista) ? payload.lista : [];
    const parsedTotal = Number(payload.numRegistros);
    const numRegistros = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : null;

    return { lista, numRegistros };
}

/**
 * Ensures the parent directory of a file path exists.
 */
function ensureParentDir(filePath) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

/**
 * Loads deduplication keys from an existing JSONL export file.
 */
function loadExistingKeys(outputFile) {
    const keys = new Set();
    if (!fs.existsSync(outputFile)) {
        return keys;
    }

    const content = fs.readFileSync(outputFile, 'utf8');
    const lines = content.split('\n');
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const record = JSON.parse(line);
            keys.add(buildRecordKey(record));
        } catch {
            // Skip malformed historical line without aborting resume.
        }
    }
    return keys;
}

/**
 * Loads previous extraction status if available.
 */
function loadStatus(statusFile) {
    if (!fs.existsSync(statusFile)) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Persists extraction progress to status JSON file.
 */
function saveStatus(statusFile, state) {
    ensureParentDir(statusFile);
    const payload = {
        updatedAt: new Date().toISOString(),
        ...state
    };
    fs.writeFileSync(statusFile, JSON.stringify(payload, null, 2), 'utf8');
}

/**
 * Fetches a single page from the SIGEP API without bypassing auth or CAPTCHA controls.
 */
async function fetchPage(url, headers, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch no disponible en este runtime de Node.js (requiere Node >= 18).');
    }

    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;

    const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal
    });

    if (response.status === 401 || response.status === 403) {
        return {
            ok: false,
            status: response.status,
            blocked: true,
            retryable: false,
            error: `HTTP ${response.status}: acceso rechazado por el servidor (requiere autorización o verificación CAPTCHA válida).`
        };
    }

    if (!response.ok) {
        return {
            ok: false,
            status: response.status,
            blocked: false,
            retryable: response.status === 429 || response.status >= 500,
            error: `HTTP ${response.status} al consultar ${url}`
        };
    }

    const contentType = (response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-type')
        : '') || '';

    if (contentType && !contentType.toLowerCase().includes('json')) {
        return {
            ok: false,
            status: response.status,
            blocked: true,
            retryable: false,
            error: `Respuesta no-JSON (${contentType}): el recurso puede estar protegido por una verificación anti-bot o sesión web.`
        };
    }

    const json = await response.json();
    const { lista, numRegistros } = parseApiResponse(json);

    return {
        ok: true,
        status: response.status,
        lista,
        numRegistros
    };
}

/**
 * Appends only unseen records to the JSONL output file and returns count added.
 */
function persistNewRecords(outputFile, records, existingKeys) {
    let newCount = 0;
    let chunk = '';

    for (const record of records) {
        const key = buildRecordKey(record);
        if (!existingKeys.has(key)) {
            existingKeys.add(key);
            chunk += JSON.stringify(record) + '\n';
            newCount++;
        }
    }

    if (chunk.length > 0) {
        ensureParentDir(outputFile);
        fs.appendFileSync(outputFile, chunk, 'utf8');
    }

    return newCount;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetches a page with bounded retry for transient network / 5xx / 429 failures.
 */
async function fetchPageWithRetry(url, headers, { fetchImpl, timeoutMs, maxRetries, retryDelayMs, sleepFn, logger }) {
    let lastResult = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const result = await fetchPage(url, headers, { fetchImpl, timeoutMs });
            if (result.ok || result.blocked || !result.retryable) {
                return result;
            }
            lastResult = result;
            logger.warn(`[Extractor AP] Intento ${attempt}/${maxRetries} fallido (${result.error}).`);
        } catch (err) {
            lastResult = {
                ok: false,
                status: 0,
                blocked: false,
                retryable: true,
                error: err.message || String(err)
            };
            logger.warn(`[Extractor AP] Error de red intento ${attempt}/${maxRetries}: ${lastResult.error}`);
        }

        if (attempt < maxRetries) {
            await sleepFn(retryDelayMs * attempt);
        }
    }

    return lastResult;
}

/**
 * Runs paginated extraction from the SIGEP persona/lista API.
 */
async function extractPersonaAP(options, deps = {}) {
    const {
        baseUrl = DEFAULT_API_BASE_URL,
        tipoBusqueda = DEFAULT_TIPO_BUSQUEDA,
        fechaInicio = DEFAULT_FECHA_INICIO,
        fechaFin = DEFAULT_FECHA_FIN,
        startPage = 1,
        endPage = null,
        step = 1,
        sampleSize = 0,
        seed = null,
        batchSize = DEFAULT_BATCH_SIZE,
        delayMs = DEFAULT_DELAY_MS,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxRetries = DEFAULT_MAX_RETRIES,
        retryDelayMs = 2000,
        outputFile = path.join(__dirname, '..', 'data', 'sigep_ap_export.jsonl'),
        statusFile = path.join(__dirname, '..', 'data', 'status_ap.json'),
        bearerToken = '',
        captchaToken = '',
        resume = true,
        startPageExplicit = false
    } = options;

    const fetchImpl = deps.fetchImpl || globalThis.fetch;
    const sleepFn = deps.sleepFn || defaultSleep;
    const logger = deps.logger || console;
    const shouldStop = deps.shouldStop || (() => false);

    // Validate configuration upfront before any I/O.
    buildApiUrl(baseUrl, { tipoBusqueda, draw: startPage, fechaInicio, fechaFin });
    if (endPage !== null && (!Number.isInteger(endPage) || endPage < startPage)) {
        throw new Error(`endPage inválido: ${endPage}. Debe ser un entero >= startPage (${startPage}).`);
    }
    if (!Number.isInteger(step) || step < 1) {
        throw new Error(`step inválido: ${step}. Debe ser un entero >= 1.`);
    }
    if (!Number.isInteger(sampleSize) || sampleSize < 0) {
        throw new Error(`sampleSize inválido: ${sampleSize}. Debe ser un entero >= 0.`);
    }

    const existingKeys = loadExistingKeys(outputFile);
    const prevStatus = resume ? loadStatus(statusFile) : null;

    let effectiveStartPage = startPage;
    if (
        prevStatus &&
        !startPageExplicit &&
        prevStatus.status !== 'COMPLETED' &&
        prevStatus.tipoBusqueda === tipoBusqueda &&
        prevStatus.fechaInicio === fechaInicio &&
        prevStatus.fechaFin === fechaFin &&
        Number.isInteger(prevStatus.nextPage) &&
        prevStatus.nextPage >= 1
    ) {
        effectiveStartPage = prevStatus.nextPage;
        logger.log(`[Extractor AP] Reanudando desde página ${effectiveStartPage} (status previo).`);
    }

    const headers = buildRequestHeaders({ bearerToken, captchaToken });

    let totalRecords = (prevStatus && Number.isFinite(prevStatus.totalRecords)) ? prevStatus.totalRecords : null;
    let resolvedEndPage = endPage;
    let pagesProcessed = 0;
    let newRecordsSaved = 0;
    let lastPage = effectiveStartPage;
    let finalStatus = 'COMPLETED';
    let stopReason = null;

    const writeProgress = (status, nextPage) => {
        saveStatus(statusFile, {
            tipoBusqueda,
            fechaInicio,
            fechaFin,
            currentPage: lastPage,
            nextPage,
            startPage: effectiveStartPage,
            endPage: resolvedEndPage,
            step,
            sampleSize,
            totalSaved: existingKeys.size,
            totalRecords,
            pagesProcessed,
            status,
            stopReason
        });
    };

    const processSinglePage = async (pageNum) => {
        const url = buildApiUrl(baseUrl, { tipoBusqueda, draw: pageNum, fechaInicio, fechaFin });
        const result = await fetchPageWithRetry(url, headers, {
            fetchImpl,
            timeoutMs,
            maxRetries,
            retryDelayMs,
            sleepFn,
            logger
        });

        if (!result || !result.ok) {
            finalStatus = result && result.blocked ? 'BLOCKED' : 'FAILED';
            stopReason = result ? result.error : 'Error desconocido al consultar API.';
            lastPage = pageNum;
            writeProgress(finalStatus, pageNum);
            return { continueRun: false, result };
        }

        if (result.numRegistros !== null) {
            totalRecords = result.numRegistros;
        }

        const added = persistNewRecords(outputFile, result.lista, existingKeys);
        newRecordsSaved += added;
        pagesProcessed++;
        lastPage = pageNum;

        logger.log(
            `[Extractor AP] Pág ${pageNum} | recibidos=${result.lista.length} | nuevos=+${added} | total=${existingKeys.size}`
        );

        return { continueRun: true, result };
    };

    if (resolvedEndPage !== null && effectiveStartPage > resolvedEndPage) {
        logger.log(`[Extractor AP] Rango ya completado (nextPage=${effectiveStartPage} > endPage=${resolvedEndPage}).`);
        writeProgress('COMPLETED', effectiveStartPage);
        return buildSummary();
    }

    // Build page queue: if endPage is unknown, discover total pages from the first page.
    let remainingQueue = [];
    if (resolvedEndPage === null) {
        if (shouldStop()) {
            finalStatus = 'PAUSED';
            writeProgress(finalStatus, effectiveStartPage);
            return buildSummary();
        }

        const firstOutcome = await processSinglePage(effectiveStartPage);
        if (!firstOutcome.continueRun) {
            return buildSummary();
        }

        const pageSize = firstOutcome.result.lista.length > 0 ? firstOutcome.result.lista.length : batchSize;
        if (totalRecords !== null && pageSize > 0) {
            resolvedEndPage = Math.max(effectiveStartPage, Math.ceil(totalRecords / pageSize));
        } else {
            resolvedEndPage = effectiveStartPage;
        }

        const nextStart = effectiveStartPage + step;
        if (nextStart <= resolvedEndPage) {
            const remainingSample = sampleSize > 0 ? Math.max(0, sampleSize - 1) : 0;
            if (sampleSize === 0 || remainingSample > 0) {
                remainingQueue = samplePages(nextStart, resolvedEndPage, step, remainingSample, seed);
            }
        }

        writeProgress('RUNNING', remainingQueue.length > 0 ? remainingQueue[0] : resolvedEndPage);
    } else {
        remainingQueue = samplePages(effectiveStartPage, resolvedEndPage, step, sampleSize, seed);
        writeProgress('RUNNING', remainingQueue.length > 0 ? remainingQueue[0] : effectiveStartPage);
    }

    for (let i = 0; i < remainingQueue.length; i++) {
        if (shouldStop()) {
            finalStatus = 'PAUSED';
            writeProgress(finalStatus, remainingQueue[i]);
            return buildSummary();
        }

        if (pagesProcessed > 0 && delayMs > 0) {
            await sleepFn(delayMs);
        }

        const pageNum = remainingQueue[i];
        const outcome = await processSinglePage(pageNum);
        if (!outcome.continueRun) {
            return buildSummary();
        }

        const nextPage = i + 1 < remainingQueue.length ? remainingQueue[i + 1] : pageNum + step;
        writeProgress('RUNNING', nextPage);

        // Stop early on sequential scan if API returns an empty page.
        if (sampleSize === 0 && outcome.result.lista.length === 0) {
            logger.log(`[Extractor AP] Página ${pageNum} sin registros. Finalizando extracción.`);
            break;
        }
    }

    writeProgress(finalStatus, lastPage + step);
    return buildSummary();

    function buildSummary() {
        return {
            status: finalStatus,
            stopReason,
            tipoBusqueda,
            fechaInicio,
            fechaFin,
            startPage: effectiveStartPage,
            endPage: resolvedEndPage,
            lastPage,
            pagesProcessed,
            newRecordsSaved,
            totalSaved: existingKeys.size,
            totalRecords,
            outputFile,
            statusFile
        };
    }
}

function parsePositiveInt(value, name) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Opción ${name} inválida: "${value}". Debe ser un entero >= 1.`);
    }
    return parsed;
}

function parseNonNegativeInt(value, name) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Opción ${name} inválida: "${value}". Debe ser un entero >= 0.`);
    }
    return parsed;
}

/**
 * Parses CLI arguments and environment variables into extractor options.
 */
function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
    const { values } = parseArgs({
        args: argv,
        options: {
            help: { type: 'boolean', short: 'h', default: false },
            'dry-run': { type: 'boolean', default: false },
            'no-resume': { type: 'boolean', default: false },
            'base-url': { type: 'string' },
            'tipo-busqueda': { type: 'string' },
            'fecha-inicio': { type: 'string' },
            'fecha-fin': { type: 'string' },
            'start-page': { type: 'string' },
            'end-page': { type: 'string' },
            step: { type: 'string' },
            'sample-size': { type: 'string' },
            seed: { type: 'string' },
            delay: { type: 'string' },
            timeout: { type: 'string' },
            'max-retries': { type: 'string' },
            output: { type: 'string', short: 'o' },
            status: { type: 'string' },
            'bearer-token': { type: 'string' },
            'captcha-token': { type: 'string' }
        },
        strict: true
    });

    const startPageRaw = values['start-page'] ?? env.START_PAGE;
    const endPageRaw = values['end-page'] ?? env.END_PAGE;
    const stepRaw = values.step ?? env.PAGE_STEP;
    const sampleSizeRaw = values['sample-size'] ?? env.SAMPLE_SIZE;
    const seedRaw = values.seed ?? env.SAMPLE_SEED;
    const delayRaw = values.delay ?? env.DELAY_BETWEEN_PAGES;
    const timeoutRaw = values.timeout ?? env.REQUEST_TIMEOUT_MS;
    const maxRetriesRaw = values['max-retries'] ?? env.MAX_RETRIES;

    let seed = null;
    if (seedRaw !== undefined && seedRaw !== '') {
        seed = Number(seedRaw);
        if (!Number.isFinite(seed)) {
            throw new Error(`Opción seed inválida: "${seedRaw}". Debe ser un número válido.`);
        }
    }

    return {
        help: values.help,
        dryRun: values['dry-run'],
        resume: !values['no-resume'],
        baseUrl: values['base-url'] || env.SIGEP_API_BASE_URL || DEFAULT_API_BASE_URL,
        tipoBusqueda: values['tipo-busqueda'] || env.TIPO_BUSQUEDA || DEFAULT_TIPO_BUSQUEDA,
        fechaInicio: values['fecha-inicio'] || env.FECHA_INICIO || DEFAULT_FECHA_INICIO,
        fechaFin: values['fecha-fin'] || env.FECHA_FIN || DEFAULT_FECHA_FIN,
        startPage: startPageRaw ? parsePositiveInt(startPageRaw, 'start-page') : 1,
        startPageExplicit: Boolean(values['start-page'] || env.START_PAGE),
        endPage: endPageRaw ? parsePositiveInt(endPageRaw, 'end-page') : null,
        step: stepRaw ? parsePositiveInt(stepRaw, 'step') : 1,
        sampleSize: sampleSizeRaw ? parseNonNegativeInt(sampleSizeRaw, 'sample-size') : 0,
        seed,
        delayMs: delayRaw !== undefined && delayRaw !== '' ? parseNonNegativeInt(delayRaw, 'delay') : DEFAULT_DELAY_MS,
        timeoutMs: timeoutRaw ? parsePositiveInt(timeoutRaw, 'timeout') : DEFAULT_TIMEOUT_MS,
        maxRetries: maxRetriesRaw ? parsePositiveInt(maxRetriesRaw, 'max-retries') : DEFAULT_MAX_RETRIES,
        outputFile: values.output || env.OUTPUT_FILE || path.join(__dirname, '..', 'data', 'sigep_ap_export.jsonl'),
        statusFile: values.status || env.STATUS_FILE || path.join(__dirname, '..', 'data', 'status_ap.json'),
        bearerToken: values['bearer-token'] || env.SIGEP_BEARER_TOKEN || '',
        captchaToken: values['captcha-token'] || env.SIGEP_CAPTCHA_TOKEN || ''
    };
}

function printUsage() {
    console.log(`Uso: node scripts/extract_persona_ap.js [opciones]

Extrae registros paginados desde la API SIGEP persona/lista (por defecto tipoBusqueda=AP).

Opciones:
  --fecha-inicio <YYYY-MM-DD>  Fecha inicio (defecto: ${DEFAULT_FECHA_INICIO})
  --fecha-fin <YYYY-MM-DD>     Fecha fin (defecto: ${DEFAULT_FECHA_FIN})
  --tipo-busqueda <codigo>     Tipo búsqueda API (defecto: ${DEFAULT_TIPO_BUSQUEDA})
  --start-page <n>             Página inicial / draw (defecto: 1)
  --end-page <n>               Página final (opcional; por defecto se calcula con numRegistros)
  --step <n>                   Salto entre páginas (defecto: 1)
  --sample-size <n>            Muestreo aleatorio de páginas (0 = todas)
  --seed <n>                   Semilla para muestreo reproducible
  --delay <ms>                 Espera entre páginas en ms (defecto: ${DEFAULT_DELAY_MS})
  --timeout <ms>               Timeout HTTP por petición en ms (defecto: ${DEFAULT_TIMEOUT_MS})
  --max-retries <n>            Reintentos ante errores transitorios (defecto: ${DEFAULT_MAX_RETRIES})
  -o, --output <ruta>          Archivo JSONL de salida (defecto: data/sigep_ap_export.jsonl)
  --status <ruta>              Archivo JSON de estado (defecto: data/status_ap.json)
  --bearer-token <token>       Token Bearer opcional (o env SIGEP_BEARER_TOKEN)
  --captcha-token <token>      Token Captcha opcional (o env SIGEP_CAPTCHA_TOKEN)
  --no-resume                  Ignora el estado previo guardado
  --dry-run                    Muestra URL y configuración sin realizar peticiones HTTP
  -h, --help                   Muestra esta ayuda`);
}

async function runCli() {
    const config = parseCliArgs();

    if (config.help) {
        printUsage();
        return;
    }

    const firstUrl = buildApiUrl(config.baseUrl, {
        tipoBusqueda: config.tipoBusqueda,
        draw: config.startPage,
        fechaInicio: config.fechaInicio,
        fechaFin: config.fechaFin
    });

    if (config.dryRun) {
        console.log('[Extractor AP] Modo dry-run:');
        console.log(`  URL inicial : ${firstUrl}`);
        console.log(`  Salida JSONL: ${config.outputFile}`);
        console.log(`  Estado JSON : ${config.statusFile}`);
        console.log(`  Rango págs  : ${config.startPage} -> ${config.endPage ?? 'auto (numRegistros)'} (step=${config.step}, sample=${config.sampleSize})`);
        return;
    }

    let stopping = false;
    const onSignal = (signal) => {
        if (stopping) return;
        stopping = true;
        console.log(`\n[Extractor AP] Señal ${signal} recibida. Pausando de forma segura...`);
    };

    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));

    const summary = await extractPersonaAP(config, {
        shouldStop: () => stopping
    });

    console.log(`[Extractor AP] Finalizado (${summary.status}) | Páginas: ${summary.pagesProcessed} | Nuevos: ${summary.newRecordsSaved} | Acumulado: ${summary.totalSaved}`);
    if (summary.stopReason) {
        console.error(`[Extractor AP] Motivo de detención: ${summary.stopReason}`);
        process.exitCode = 1;
    }
}

if (require.main === module) {
    runCli().catch((err) => {
        console.error(`[Extractor AP] Error fatal: ${err.message}`);
        process.exit(1);
    });
}

module.exports = {
    DEFAULT_API_BASE_URL,
    DEFAULT_TIPO_BUSQUEDA,
    DEFAULT_FECHA_INICIO,
    DEFAULT_FECHA_FIN,
    isValidIsoDate,
    buildApiUrl,
    buildRequestHeaders,
    buildRecordKey,
    parseApiResponse,
    loadExistingKeys,
    loadStatus,
    saveStatus,
    fetchPage,
    persistNewRecords,
    extractPersonaAP,
    parseCliArgs
};
