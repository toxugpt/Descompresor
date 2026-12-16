const test = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { extractZip, writeZip } = require('../zipArchives.js');

function arrayReader(bytes) {
  return {
    size: bytes.length,
    async readUint8Array(offset, length) {
      return bytes.slice(offset, offset + length);
    },
  };
}

async function makeZip(entries, options = {}) {
  const chunks = [];
  const output = new WritableStream({
    write(bytes) { chunks.push(Buffer.from(bytes)); },
  });
  const signal = options.signal ?? new AbortController().signal;
  await writeZip(entries, output, signal);
  return Buffer.concat(chunks);
}

async function readZip(bytes, limit, signal = new AbortController().signal) {
  const entries = new Map();
  const count = await extractZip(arrayReader(bytes), limit, signal, async ({ parts, directory }, extract) => {
    const chunks = [];
    if (!directory) await extract(async (chunk) => { chunks.push(Buffer.from(chunk)); });
    entries.set(parts.join('/'), directory ? null : Buffer.concat(chunks));
  });
  return { entries, count };
}

test('reconstruye archivos de varios bloques, archivos vacíos y carpetas vacías', async () => {
  const original = Buffer.from('Información válida.\n'.repeat(12000));
  const result = await readZip(await makeZip([
    { name: 'álbum/', source: undefined },
    { name: 'álbum/página.txt', source: arrayReader(original) },
    { name: 'álbum/vacío.txt', source: arrayReader(new Uint8Array()) },
    { name: 'carpeta vacía/' },
  ]), original.length);
  assert.equal(result.count, 2);
  assert.deepEqual(result.entries.get('álbum/página.txt'), original);
  assert.equal(result.entries.get('álbum/vacío.txt').length, 0);
  assert.equal(result.entries.get('carpeta vacía'), null);
});

test('acepta un ZIP válido sin archivos', async () => {
  const result = await readZip(await makeZip([{ name: 'carpeta/' }]), 1);
  assert.equal(result.count, 0);
  assert.equal(result.entries.get('carpeta'), null);
});

test('evita crear el archivo que excede el presupuesto de extracción', async () => {
  const zip = await makeZip([{ name: 'a.txt', source: arrayReader(Buffer.from('texto')) }]);
  let created = false;
  await assert.rejects(extractZip(arrayReader(zip), 2, new AbortController().signal, async () => {
    created = true;
  }), /límite de espacio/);
  assert.equal(created, false);
});

test('cierra el lector de un archivo al fallar una escritura', async () => {
  let closed = false;
  const source = {
    ...arrayReader(Buffer.from('entrada')),
    close() { closed = true; },
  };
  const brokenOutput = new WritableStream({
    write() { throw new Error('Disco no disponible'); },
  });
  await assert.rejects(writeZip([{ name: 'a.txt', source }], brokenOutput, new AbortController().signal), /Disco no disponible/);
  assert.equal(closed, true);
});

test('propaga la cancelación al escribir un ZIP', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(makeZip([{ name: 'archivo.txt', source: arrayReader(Buffer.from('texto')) }], {
    signal: controller.signal,
  }), { name: 'AbortError' });
});

test('rechaza un ZIP que perdió datos durante una copia', async () => {
  const zip = await makeZip([{ name: 'a.txt', source: arrayReader(Buffer.from('texto')) }]);
  await assert.rejects(readZip(zip.subarray(0, Math.floor(zip.length / 2)), 100));
});

test('extrae un ZIP64 con un presupuesto de 16 GiB', async () => {
  const { Uint8ArrayWriter, ZipWriter } = require('@zip.js/zip.js/index-native.cjs');
  const writer = new ZipWriter(new Uint8ArrayWriter(), { zip64: true });
  const original = Buffer.from('archivo de prueba');
  await writer.add('texto.txt', arrayReader(original));
  const result = await readZip(await writer.close(), 16 * 1024 ** 3);
  assert.equal(result.count, 1);
  assert.deepEqual(result.entries.get('texto.txt'), original);
});
