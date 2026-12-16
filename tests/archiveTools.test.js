const test = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { randomBytes } = require('node:crypto');
const { ZipReader, Uint8ArrayReader } = require('@zip.js/zip.js/index-native.cjs');
const {
  SplitDataWriter, inspectZip, previewZipEntry, recoverZip, verifyZip, writeZip,
} = require('../zipArchives.js');
const { orderZipVolumes } = require('../zipVolumes.js');
const { webDavArchive } = require('../rangeArchive.js');
const { parseWifiRequest, privateWifiAddress } = require('../wifiProtocol.js');

function reader(bytes) {
  return { size: bytes.length, async readUint8Array(offset, length) { return bytes.subarray(offset, offset + length); } };
}

async function makeZip(entries, options) {
  const chunks = [];
  await writeZip(entries, new WritableStream({
    write(bytes) { chunks.push(Buffer.from(bytes)); },
  }), new AbortController().signal, undefined, options);
  return Buffer.concat(chunks);
}

test('ZIP AES-256 admite contraseña, verificación y extracto autenticado de texto', async () => {
  const content = Buffer.from('Texto privado. '.repeat(5000));
  const password = 'Frase-segura-para-este-ZIP';
  const zip = await makeZip([{ name: 'texto.txt', source: reader(content) }], { password });
  const externalReader = new ZipReader(new Uint8ArrayReader(zip));
  const [entry] = await externalReader.getEntries();
  assert.equal(entry.encrypted, true);
  assert.equal(entry.extraFieldAES.strength, 3);
  assert.equal(entry.zipCrypto, false);
  await externalReader.close();

  const signal = new AbortController().signal;
  assert.equal((await inspectZip(reader(zip), signal))[0].encrypted, true);
  await assert.rejects(verifyZip(reader(zip), signal, ''), { code: 'ZIP_PASSWORD_REQUIRED' });
  await assert.rejects(verifyZip(reader(zip), signal, 'otra contraseña'), { code: 'ZIP_WRONG_PASSWORD' });
  assert.equal(await verifyZip(reader(zip), signal, password), 1);

  const chunks = [];
  await previewZipEntry(reader(zip), 0, 60, signal, async (chunk) => chunks.push(Buffer.from(chunk)), 60, password);
  assert.deepEqual(Buffer.concat(chunks), content.subarray(0, 60));
  const payload = entry.offset + 30 + zip.readUInt16LE(entry.offset + 26) + zip.readUInt16LE(entry.offset + 28);
  zip[payload + entry.compressedSize - 1] ^= 0x80;
  await assert.rejects(previewZipEntry(reader(zip), 0, 60, signal, async () => {}, 60, password));
});

test('crea volúmenes ZIP estándar y verifica el archivo a través de varios discos', async () => {
  const parts = [];
  async function* volumes() {
    while (true) {
      const current = [];
      parts.push(current);
      yield new WritableStream({ write(bytes) { current.push(Buffer.from(bytes)); } });
    }
  }
  const signal = new AbortController().signal;
  const content = randomBytes(30000);
  const split = new SplitDataWriter(volumes(), 8192);
  await writeZip([{ name: 'archivo.bin', source: reader(content) }], split, signal, undefined, { level: 1 });
  const sizes = parts.map((part) => Buffer.concat(part));
  assert.equal(sizes.length, 4);
  assert.ok(sizes.every((part) => part.length <= 8192));
  assert.equal(sizes[0].readUInt32LE(0), 0x08074b50);
  assert.equal(await verifyZip(sizes.map(reader), signal, ''), 1);
  assert.deepEqual(orderZipVolumes([
    { name: 'archivo.z03' }, { name: 'archivo.zip' }, { name: 'archivo.z01' }, { name: 'archivo.z02' },
  ]).map(({ name }) => name), ['archivo.z01', 'archivo.z02', 'archivo.z03', 'archivo.zip']);
  assert.throws(() => orderZipVolumes([{ name: 'archivo.zip' }, { name: 'archivo.z02' }]), /faltan partes/);
  assert.throws(() => orderZipVolumes([{ name: 'archivo.zip' }, { name: 'otra.z01' }]), /mismo ZIP/);
});

test('detecta corrupción y recupera solo entradas cuyo contenido sigue íntegro', async () => {
  const zip = await makeZip([
    { name: 'dañado.txt', source: reader(Buffer.from('hay que comprobar el CRC')) },
    { name: 'conservar.txt', source: reader(Buffer.from('este archivo sigue válido')) },
  ], { level: 0 });
  const damagedOffset = zip.indexOf('hay que comprobar el CRC');
  assert.ok(damagedOffset > 0);
  zip[damagedOffset] ^= 0x80;
  const signal = new AbortController().signal;
  await assert.rejects(verifyZip(reader(zip), signal, ''));
  const published = [];
  const result = await recoverZip(reader(zip), 1000, signal, '', async ({ parts }, extract) => {
    const chunks = [];
    if (await extract(async (chunk) => chunks.push(Buffer.from(chunk)))) {
      published.push([parts.join('/'), Buffer.concat(chunks).toString()]);
    }
  });
  assert.deepEqual(result, { recovered: 1, skipped: 1 });
  assert.deepEqual(published, [['conservar.txt', 'este archivo sigue válido']]);
});

test('WebDAV consulta rangos limitados y detecta cambios de versión', async () => {
  const mib = 1024 ** 2;
  const content = Buffer.alloc(4 * mib, 0x41);
  const ranges = [];
  let etag = '"primera-version"';
  const asset = webDavArchive(async (_url, options) => {
    const { Range, Authorization } = options.headers;
    assert.equal(Authorization, 'Basic ' + Buffer.from('usuario:secreto').toString('base64'));
    assert.equal(options.redirect, 'error');
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(Range).map(Number);
    ranges.push([start, end]);
    return new Response(content.subarray(start, end + 1), { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${content.length}`, ETag: etag,
    } });
  }, 'https://webdav.example/backup.zip', { user: 'usuario', password: 'secreto' });
  const remote = await asset.openReader(new AbortController().signal);
  assert.equal(remote.size, content.length);
  assert.deepEqual(await remote.readUint8Array(2 * mib + 5, 2), new Uint8Array([0x41, 0x41]));
  await remote.readUint8Array(2 * mib + 6, 2);
  assert.deepEqual(ranges, [[0, 0], [2 * mib, 3 * mib - 1]]);
  etag = '"otra-version"';
  await assert.rejects(remote.readUint8Array(0, 60), /cambió/);
});

test('WebDAV cancela un servidor que intenta devolver el archivo entero', async () => {
  let canceled = false;
  const asset = webDavArchive(async () => new Response(new ReadableStream({
    cancel() { canceled = true; },
  }), { status: 200 }), 'https://webdav.example/backup.zip', {});
  await assert.rejects(asset.openReader(new AbortController().signal), /rangos HTTP/);
  assert.equal(canceled, true);
  assert.throws(() => webDavArchive(fetch, 'http://webdav.example/backup.zip', {}), /HTTPS/);
});

test('el servidor Wi-Fi limita las solicitudes a transferencias de longitud conocida', () => {
  const request = (value) => parseWifiRequest(new TextEncoder().encode(value));
  assert.equal(request('PUT /a1b2/archivo HTTP/1.1\r\nHost: 192.168.1.82:3210\r\nContent-Length: 25000000').size, 25_000_000);
  assert.throws(() => request('PUT /a1b2/archivo HTTP/1.1\r\nContent-Length: 2\r\ncontent-length: 8'), /duplicada/);
  assert.throws(() => request('PUT /a1b2/archivo HTTP/1.1\r\nTransfer-Encoding: chunked'), /no admitido/);
  assert.equal(privateWifiAddress('172.21.1.2'), true);
  assert.equal(privateWifiAddress('192.168.1.82'), true);
  assert.equal(privateWifiAddress('172.32.1.2'), false);
  assert.equal(privateWifiAddress('192.168.1.300'), false);
});

test('verifica un ZIP con cifrado ZipCrypto heredado', async () => {
  const { Uint8ArrayWriter, ZipWriter } = require('@zip.js/zip.js/index-native.cjs');
  const writer = new ZipWriter(new Uint8ArrayWriter(), { password: 'legacy', zipCrypto: true });
  await writer.add('archivo.txt', reader(Buffer.from('datos del ZIP heredado')));
  const archive = reader(await writer.close());
  const signal = new AbortController().signal;
  await assert.rejects(verifyZip(archive, signal, ''), { code: 'ZIP_PASSWORD_REQUIRED' });
  assert.equal(await verifyZip(archive, signal, 'legacy'), 1);
});
