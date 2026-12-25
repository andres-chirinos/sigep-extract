'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
    resolveApiErrorMessage,
    fetchApiPage
} = require('../scripts/extract_persona_ap');

const EXPECTED_ENTITIES_CSV =
    '124,512,821,594,209,5551,291,283,383,376,585,374,382,387,342,163,119,201,650,3101,311,312,314,315,309,347,313,380,169,310,385,203,190,348,951,950,526,578,5501,422,424,423,417,418,249,349,171,248,371,242,384,137,112,375,718,620,188,134,149,95,109,680,548,411,247,517,682,580,5550,392,377,265,272,267,266,268,273,269,271,270,155,197,117,866,5602,586,599,582,5503,584,5150,601,572,589,523,592,5650,5504,591,587,802,520,633,2327,2350,2302,2352,2353,2328,2312,2355,2316,2314,2303,2321,2358,2345,2317,2341,2359,2301,2315,2339,514';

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

test('DEFAULT_ENTIDADES matches exact requested entity list and order', () => {
    assert.equal(DEFAULT_ENTIDADES.join(','), EXPECTED_ENTITIES_CSV);
    assert.equal(DEFAULT_ENTIDADES.length, 124);
});

test('buildApiUrl produces exact requested AP entity endpoint URL', () => {
    const url = buildApiUrl(API_BASE_URL, {
        tipoBusqueda: DEFAULT_TIPO_BUSQUEDA,
        draw: 1,
        entidadBusqueda: DEFAULT_ENTIDADES[0],
        tipoEntidadBusqueda: DEFAULT_TIPO_ENTIDAD_BUSQUEDA,
        fechaInicio: DEFAULT_FECHA_INICIO,
        fechaFin: DEFAULT_FECHA_FIN
    });

    assert.equal(
        url,
        'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&entidadBusqueda=124&tipoEntidadBusqueda=&fechaInicio=2026-08-01&fechaFin=2026-12-31'
    );
});

test('isValidIsoDate and buildApiUrl reject invalid dates, missing entity, or invalid draw', () => {
    assert.equal(isValidIsoDate('2026-12-31'), true);
    assert.equal(isValidIsoDate('2026-02-30'), false);

    assert.throws(() =>
        buildApiUrl(API_BASE_URL, {
            tipoBusqueda: 'AP',
            draw: 1,
            entidadBusqueda: '',
            fechaInicio: '2026-08-01',
            fechaFin: '2026-12-31'
        })
    );
    assert.throws(() =>
        buildApiUrl(API_BASE_URL, {
            tipoBusqueda: 'AP',
            draw: 1,
            entidadBusqueda: 124,
            fechaInicio: '2026-12-31',
            fechaFin: '2026-08-01'
        })
    );
    assert.throws(() => buildApiUrl(API_BASE_URL, { draw: 0, entidadBusqueda: 124 }));
});

test('resolveTotalPagesForEntity computes pages accurately including partial last page', () => {
    assert.equal(resolveTotalPagesForEntity(0, 0, null, 10), 0);
    assert.equal(resolveTotalPagesForEntity(7, 7, null, 10), 1);
    assert.equal(resolveTotalPagesForEntity(20, 10, null, 10), 2);
    // Partial last page (3 rows of 23 total) must stay 3 pages, not jump to 8
    assert.equal(resolveTotalPagesForEntity(23, 3, null, 10), 3);
    // Respects maxPagesPerEntity cap
    assert.equal(resolveTotalPagesForEntity(250, 10, 5, 10), 5);
    assert.equal(resolveTotalPagesForEntity(23, 10, 5, 10), 3);
});

test('parseConfigInput supports 1-based entity index and #code lookup', () => {
    const defaults = {
        startEntityIndex: 0,
        startPage: 1,
        maxPagesPerEntity: null,
        fechaInicio: '2026-08-01',
        fechaFin: '2026-12-31'
    };

    const byIndex = parseConfigInput('10, 2, 5, 2026-09-01, 2026-10-15', defaults, DEFAULT_ENTIDADES);
    assert.deepEqual(byIndex, {
        startEntityIndex: 9,
        startPage: 2,
        maxPagesPerEntity: 5,
        fechaInicio: '2026-09-01',
        fechaFin: '2026-10-15'
    });

    const byCode = parseConfigInput('#572, 3, auto', defaults, DEFAULT_ENTIDADES);
    assert.equal(byCode.startEntityIndex, DEFAULT_ENTIDADES.indexOf(572));
    assert.equal(byCode.startPage, 3);
    assert.equal(byCode.maxPagesPerEntity, null);
});

test('generateUniqueId and stripInternalFields preserve original SIGEP id', () => {
    const rec = {
        id: '241052',
        memorandum: 11453,
        entidad: 572,
        razonSocial: 'QUISPE  CORANI MARLENE',
        monto: 3300
    };
    const key1 = generateUniqueId(rec);
    const key2 = generateUniqueId({ ...rec, razonSocial: 'quispe corani marlene' });
    assert.equal(key1, key2);

    const cleaned = stripInternalFields({ ...rec, _dedupId: key1 });
    assert.equal(cleaned.id, '241052');
    assert.equal('_dedupId' in cleaned, false);
});

test('parseApiResponse supports nested data envelope and flat payloads', () => {
    assert.deepEqual(parseApiResponse({ data: { lista: [{ id: '1' }], numRegistros: 120 } }), {
        lista: [{ id: '1' }],
        numRegistros: 120
    });
    assert.deepEqual(parseApiResponse({ lista: [{ id: '2' }], numRegistros: '15' }), {
        lista: [{ id: '2' }],
        numRegistros: 15
    });
});

test('sampleItems selects k unique items without mutating input', () => {
    const input = [1, 2, 3, 4, 5];
    const sample = sampleItems(input, 3, () => 0);
    assert.deepEqual(input, [1, 2, 3, 4, 5]);
    assert.equal(sample.length, 3);
    assert.equal(new Set(sample).size, 3);
});

test('buildSessionHeaders attaches bearer and optional captcha cleanly', () => {
    const headers = buildSessionHeaders('Bearer my-token', 'cap-1');
    assert.equal(headers.Authorization, 'bearer my-token');
    assert.equal(headers.Captcha, 'cap-1');

    const empty = buildSessionHeaders('', '');
    assert.equal(empty.Authorization, undefined);
    assert.equal(empty.Captcha, undefined);
});

test('resolveApiErrorMessage extracts SIGEP error messages from 500 payloads', () => {
    const body = {
        data: {
            errores: [{ mensaje: 'No se ha enviado el token al servicio', causa: 'El servicio requiere token' }]
        }
    };
    assert.equal(resolveApiErrorMessage(body), 'No se ha enviado el token al servicio');
    assert.equal(resolveApiErrorMessage({ data: {} }), null);
});

test('fetchApiPage flags token-related 500 responses for manual verification', async () => {
    const testUrl = buildApiUrl(API_BASE_URL, { entidadBusqueda: 124, draw: 1 });
    const body = {
        data: {
            errores: [{ mensaje: 'No se ha enviado el token al servicio', causa: 'El servicio requiere token' }]
        }
    };

    const tokenError = await fetchApiPage(
        testUrl,
        buildSessionHeaders('tok'),
        async () => makeJsonResponse(body, 500)
    );
    assert.equal(tokenError.ok, false);
    assert.equal(tokenError.status, 500);
    assert.equal(tokenError.needsUserAction, true);
    assert.match(tokenError.error, /No se ha enviado el token al servicio/);
});

test('fetchApiPage reports API timeouts without propagating AbortError', async () => {
    const testUrl = buildApiUrl(API_BASE_URL, { entidadBusqueda: 124, draw: 1 });
    const originalSetTimeout = globalThis.setTimeout;
    const originalAbortController = globalThis.AbortController;
    globalThis.setTimeout = (fn) => {
        fn();
        return 1;
    };
    globalThis.AbortController = class {
        constructor() {
            this.signal = { addEventListener() {}, removeEventListener() {} };
        }
        abort() {}
    };

    let timeoutError;
    try {
        timeoutError = await fetchApiPage(testUrl, buildSessionHeaders('tok'), async () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            throw err;
        });
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.AbortController = originalAbortController;
    }

    assert.equal(timeoutError.ok, false);
    assert.equal(timeoutError.status, 0);
    assert.equal(timeoutError.needsUserAction, false);
    assert.match(timeoutError.error, /Timeout/);
});

test('fetchApiPage parses 200 JSON and flags 401/403 or HTML for manual user verification', async () => {
    const testUrl = buildApiUrl(API_BASE_URL, { entidadBusqueda: 124, draw: 1 });

    const okRes = await fetchApiPage(
        testUrl,
        buildSessionHeaders('tok'),
        async () => makeJsonResponse({ data: { lista: [{ id: '1' }], numRegistros: 10 } }, 200)
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.lista.length, 1);
    assert.equal(okRes.numRegistros, 10);

    const authBlocked = await fetchApiPage(
        testUrl,
        buildSessionHeaders(''),
        async () => makeJsonResponse({ error: 'unauthorized' }, 401)
    );
    assert.equal(authBlocked.ok, false);
    assert.equal(authBlocked.needsUserAction, true);

    const htmlBlocked = await fetchApiPage(
        testUrl,
        buildSessionHeaders('tok'),
        async () => makeJsonResponse('<html>challenge</html>', 200, 'text/html')
    );
    assert.equal(htmlBlocked.ok, false);
    assert.equal(htmlBlocked.needsUserAction, true);
});

test('formatTime formats seconds, minutes, and hours cleanly', () => {
    assert.equal(formatTime(45000), '45s');
    assert.equal(formatTime(125000), '2m 5s');
    assert.equal(formatTime(3665000), '1h 1m 5s');
    assert.equal(formatTime(-1), '--');
});
