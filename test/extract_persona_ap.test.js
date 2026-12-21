'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    API_BASE_URL,
    DEFAULT_TIPO_BUSQUEDA,
    DEFAULT_FECHA_INICIO,
    DEFAULT_FECHA_FIN,
    formatTime,
    isValidIsoDate,
    buildApiUrl,
    generateUniqueId,
    parseApiResponse,
    parseConfigInput,
    sampleItems,
    stripInternalFields,
    buildSessionHeaders,
    fetchApiPage
} = require('../scripts/extract_persona_ap');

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

test('buildApiUrl produces exact requested AP endpoint URL by default', () => {
    const url = buildApiUrl(API_BASE_URL, {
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

test('isValidIsoDate and buildApiUrl reject invalid dates or page numbers', () => {
    assert.equal(isValidIsoDate('2026-08-01'), true);
    assert.equal(isValidIsoDate('2026-02-30'), false);
    assert.equal(isValidIsoDate('2026/08/01'), false);

    assert.throws(() =>
        buildApiUrl(API_BASE_URL, {
            tipoBusqueda: 'AP',
            draw: 1,
            fechaInicio: '2026-12-22',
            fechaFin: '2026-12-21'
        })
    );
    assert.throws(() => buildApiUrl(API_BASE_URL, { draw: 0 }));
});

test('parseConfigInput parses prompt values and falls back safely', () => {
    const defaults = {
        startPage: 1,
        endPage: null,
        step: 1,
        fechaInicio: '2026-08-01',
        fechaFin: '2026-12-21'
    };

    assert.deepEqual(parseConfigInput('5, 50, 2, 2026-09-01, 2026-10-15', defaults), {
        startPage: 5,
        endPage: 50,
        step: 2,
        fechaInicio: '2026-09-01',
        fechaFin: '2026-10-15'
    });

    assert.deepEqual(parseConfigInput('3, auto, 1', defaults), {
        startPage: 3,
        endPage: null,
        step: 1,
        fechaInicio: '2026-08-01',
        fechaFin: '2026-12-21'
    });

    // Inverted dates revert to defaults
    const inverted = parseConfigInput('1, auto, 1, 2026-12-25, 2026-12-01', defaults);
    assert.equal(inverted.fechaInicio, '2026-08-01');
    assert.equal(inverted.fechaFin, '2026-12-21');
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

test('fetchApiPage parses 200 JSON and flags 401/403 or HTML for manual user verification', async () => {
    const okRes = await fetchApiPage(
        'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&fechaInicio=2026-08-01&fechaFin=2026-12-21',
        buildSessionHeaders('tok'),
        async () => makeJsonResponse({ data: { lista: [{ id: '1' }], numRegistros: 10 } }, 200)
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.lista.length, 1);
    assert.equal(okRes.numRegistros, 10);

    const authBlocked = await fetchApiPage(
        'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&fechaInicio=2026-08-01&fechaFin=2026-12-21',
        buildSessionHeaders(''),
        async () => makeJsonResponse({ error: 'unauthorized' }, 401)
    );
    assert.equal(authBlocked.ok, false);
    assert.equal(authBlocked.needsUserAction, true);

    const htmlBlocked = await fetchApiPage(
        'https://sigep.gob.bo/rsportaltransparencia/api/v1/persona/lista?tipoBusqueda=AP&draw=1&fechaInicio=2026-08-01&fechaFin=2026-12-21',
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
