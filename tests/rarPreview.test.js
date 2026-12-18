const test = require('node:test');
const assert = require('node:assert/strict');
const { readRarPreviewIndex } = require('../rarPreview');

const required = () => Object.assign(new Error('Contraseña necesaria.'), { code: 'RAR_PASSWORD_REQUIRED' });
const incorrect = () => Object.assign(new Error('Contraseña incorrecta.'), { code: 'RAR_WRONG_PASSWORD' });
const protectedEntry = (id, size, solid = false) => ({ id, size, solid, directory: false, encrypted: true });

test('oculta el índice de un RAR con nombres visibles hasta validar su contraseña', async () => {
  const index = [protectedEntry(0, 3 * 1024 ** 3), protectedEntry(1, 200), protectedEntry(2, 0)];
  const calls = [];
  const inspect = async (password) => {
    assert.equal(password, '');
    return index;
  };
  const verify = async (id, password) => {
    calls.push(id);
    if (password !== 'correcta') throw incorrect();
    return 1;
  };

  await assert.rejects(readRarPreviewIndex(inspect, verify, ''), { code: 'RAR_PASSWORD_REQUIRED' });
  assert.deepEqual(calls, []);
  await assert.rejects(readRarPreviewIndex(inspect, verify, 'otra'), { code: 'RAR_WRONG_PASSWORD' });
  assert.equal(await readRarPreviewIndex(inspect, verify, 'correcta'), index);
  assert.deepEqual(calls, [1, 1]);
});

test('valida la primera entrada cifrada con datos en un RAR sólido', async () => {
  const index = [protectedEntry(0, 5, true), protectedEntry(1, 1, true)];
  assert.equal(await readRarPreviewIndex(async () => index, async (id) => {
    assert.equal(id, 0);
    return 1;
  }, 'correcta'), index);
});

test('los encabezados cifrados se comprueban al leer el índice', async () => {
  const index = [protectedEntry(0, 9 * 1024 ** 3)];
  const inspect = async (password) => {
    if (!password) throw required();
    if (password !== 'correcta') throw incorrect();
    return index;
  };
  const verify = async () => assert.fail('Leer encabezados cifrados ya valida la contraseña');

  await assert.rejects(readRarPreviewIndex(inspect, verify, ''), { code: 'RAR_PASSWORD_REQUIRED' });
  await assert.rejects(readRarPreviewIndex(inspect, verify, 'otra'), { code: 'RAR_WRONG_PASSWORD' });
  assert.equal(await readRarPreviewIndex(inspect, verify, 'correcta'), index);
});

test('un RAR sin cifrado muestra su índice sin solicitar contraseña', async () => {
  const index = [{ id: 0, size: 20, directory: false, encrypted: false }];
  assert.equal(await readRarPreviewIndex(async () => index, async () => {
    assert.fail('No hay entradas cifradas que comprobar');
  }, ''), index);
});
