'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    DEFAULT_API_BASE_URL,
    DEFAULT_TIPO_BUSQUEDA,
    DEFAULT_FECHA_INICIO,
    DEFAULT_FECHA_FIN,
    isValidIsoDate,
    buildApiUrl,
    buildRequestHeaders,
    buildRecordKey,
    parseApiResponse,
    extractPersonaAP,
    parseCliArgs
} = require('../scripts/extract_persona_ap');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sigep-ap-test-'));
}

function makeJsonResponse(body, status = 200, contentType = 'application/json; charset=utf-8') {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get(name) {
                return name.toLowerCase() === 'content-type' ? contentType : null;
            }
        },
        async json() {
            return body;
        }
    };
}

const silentLogger = {
    log() {},
    warn() {},
    error() {}
};

test('buildApiUrl matches exact requested AP endpoint with default params', () => {
    const url = buildApiUrl(DEFAULT_API_BASE_URL, {
        tipoBusqueda: DEFAULT_TIPO_BUSQUEDA,
        draw: 1,
        fechaInicio: DEFAULT_FECHA_INICIO,
        fechaFin: DEFAULT_FECHA_FIN
    });

    assert.equal(
        url,
        'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&fechaInicio=2026-08-01&fechaFin=2026-12-21'
    );
});

test('isValidIsoDate and buildApiUrl reject malformed or inverted dates', () => {
    assert.equal(isValidIsoDate('2026-08-01'), true);
    assert.equal(isValidIsoDate('2026-02-30'), false);
    assert.equal(isValidIsoDate('01-08-2026'), false);

    assert.throws(() =>
        buildApiUrl(DEFAULT_API_BASE_URL, {
            tipoBusqueda: 'AP',
            draw: 1,
            fechaInicio: '2026-12-22',
            fechaFin: '2026-12-21'
        })
    );

    assert.throws(() =>
        buildApiUrl(DEFAULT_API_BASE_URL, {
            tipoBusqueda: 'AP',
            draw: 0,
            fechaInicio: '2026-08-01',
            fechaFin: '2026-12-21'
        })
    );
});

test('buildRequestHeaders formats optional bearer and captcha tokens cleanly', () => {
    const basic = buildRequestHeaders();
    assert.equal(basic.Authorization, undefined);
    assert.equal(basic.Captcha, undefined);

    const withTokens = buildRequestHeaders({
        bearerToken: 'Bearer abc123',
        captchaToken: 'tok-xyz'
    });
    assert.equal(withTokens.Authorization, 'bearer abc123');
    assert.equal(withTokens.Captcha, 'tok-xyz');
});

test('parseApiResponse handles both nested data envelope and flat payload', () => {
    const nested = parseApiResponse({
        data: { lista: [{ id: '1' }], numRegistros: 25 }
    });
    assert.deepEqual(nested, { lista: [{ id: '1' }], numRegistros: 25 });

    const flat = parseApiResponse({
        lista: [{ id: '2' }, { id: '3' }],
        numRegistros: '2'
    });
    assert.deepEqual(flat, { lista: [{ id: '2' }, { id: '3' }], numRegistros: 2 });
});

test('buildRecordKey normalizes whitespace and casing for deduplication', () => {
    const keyA = buildRecordKey({
        id: '10',
        entidad: 572,
        razonSocial: 'QUISPE  CORANI MARLENE',
        monto: 3300
    });
    const keyB = buildRecordKey({
        id: '10',
        entidad: 572,
        razonSocial: 'quispe corani marlene',
        monto: 3300
    });
    assert.equal(keyA, keyB);
});

test('extractPersonaAP paginates automatically via numRegistros and deduplicates records', async () => {
    const tmpDir = makeTempDir();
    const outputFile = path.join(tmpDir, 'ap.jsonl');
    const statusFile = path.join(tmpDir, 'status.json');
    const requestedUrls = [];

    const pages = {
        1: { data: { numRegistros: 4, lista: [{ id: '1', nombres: 'ANA' }, { id: '2', nombres: 'LUIS' }] } },
        2: { data: { numRegistros: 4, lista: [{ id: '2', nombres: 'LUIS' }, { id: '3', nombres: 'SOL' }] } }
    };

    const fetchImpl = async (url) => {
        requestedUrls.push(url);
        const draw = Number(new URL(url).searchParams.get('draw'));
        return makeJsonResponse(pages[draw]);
    };

    try {
        const summary = await extractPersonaAP(
            {
                outputFile,
                statusFile,
                delayMs: 0,
                resume: false
            },
            { fetchImpl, sleepFn: async () => {}, logger: silentLogger }
        );

        assert.equal(summary.status, 'COMPLETED');
        assert.equal(summary.pagesProcessed, 2);
        assert.equal(summary.newRecordsSaved, 3);
        assert.equal(summary.totalSaved, 3);
        assert.equal(summary.endPage, 2);
        assert.equal(requestedUrls.length, 2);
        assert.equal(
            requestedUrls[0],
            'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&fechaInicio=2026-08-01&fechaFin=2026-12-21'
        );

        const lines = fs.readFileSync(outputFile, 'utf8').trim().split('\n');
        assert.equal(lines.length, 3);

        const savedStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.equal(savedStatus.status, 'COMPLETED');
        assert.equal(savedStatus.totalSaved, 3);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('extractPersonaAP stops immediately with BLOCKED status on HTTP 401/403', async () => {
    const tmpDir = makeTempDir();
    const outputFile = path.join(tmpDir, 'ap.jsonl');
    const statusFile = path.join(tmpDir, 'status.json');
    let attempts = 0;

    const fetchImpl = async () => {
        attempts++;
        return makeJsonResponse({ message: 'Unauthorized' }, 401);
    };

    try {
        const summary = await extractPersonaAP(
            { outputFile, statusFile, delayMs: 0, maxRetries: 3, resume: false },
            { fetchImpl, sleepFn: async () => {}, logger: silentLogger }
        );

        assert.equal(summary.status, 'BLOCKED');
        assert.equal(attempts, 1);
        assert.match(summary.stopReason, /HTTP 401/);

        const savedStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.equal(savedStatus.status, 'BLOCKED');
        assert.equal(savedStatus.nextPage, 1);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('extractPersonaAP retries transient 503 errors and resumes from saved status', async () => {
    const tmpDir = makeTempDir();
    const outputFile = path.join(tmpDir, 'ap.jsonl');
    const statusFile = path.join(tmpDir, 'status.json');

    // Simulate prior partial run
    fs.writeFileSync(outputFile, JSON.stringify({ id: '1', nombres: 'ANA' }) + '\n', 'utf8');
    fs.writeFileSync(
        statusFile,
        JSON.stringify({
            tipoBusqueda: DEFAULT_TIPO_BUSQUEDA,
            fechaInicio: DEFAULT_FECHA_INICIO,
            fechaFin: DEFAULT_FECHA_FIN,
            nextPage: 2,
            status: 'PAUSED'
        }),
        'utf8'
    );

    let callCount = 0;
    const requestedDraws = [];
    const fetchImpl = async (url) => {
        callCount++;
        const draw = Number(new URL(url).searchParams.get('draw'));
        requestedDraws.push(draw);
        if (callCount === 1) {
            return makeJsonResponse({ error: 'busy' }, 503);
        }
        return makeJsonResponse({
            data: { numRegistros: 2, lista: [{ id: '2', nombres: 'LUIS' }] }
        });
    };

    try {
        const summary = await extractPersonaAP(
            { outputFile, statusFile, endPage: 2, delayMs: 0, retryDelayMs: 0, resume: true },
            { fetchImpl, sleepFn: async () => {}, logger: silentLogger }
        );

        assert.equal(summary.status, 'COMPLETED');
        assert.deepEqual(requestedDraws, [2, 2]);
        assert.equal(summary.newRecordsSaved, 1);
        assert.equal(summary.totalSaved, 2);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('parseCliArgs parses flags and falls back to defaults', () => {
    const defaults = parseCliArgs([], {});
    assert.equal(defaults.tipoBusqueda, 'AP');
    assert.equal(defaults.fechaInicio, '2026-08-01');
    assert.equal(defaults.fechaFin, '2026-12-21');
    assert.equal(defaults.startPage, 1);
    assert.equal(defaults.endPage, null);

    const custom = parseCliArgs(
        ['--fecha-inicio', '2026-09-01', '--fecha-fin', '2026-10-01', '--start-page', '3', '--end-page', '5', '--dry-run'],
        {}
    );
    assert.equal(custom.fechaInicio, '2026-09-01');
    assert.equal(custom.fechaFin, '2026-10-01');
    assert.equal(custom.startPage, 3);
    assert.equal(custom.endPage, 5);
    assert.equal(custom.dryRun, true);
    assert.equal(custom.startPageExplicit, true);
});
