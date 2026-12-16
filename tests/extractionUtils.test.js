const test = require('node:test');
const assert = require('node:assert/strict');
const { DISK_RESERVE_BYTES, EntryPaths, getArchiveExtension, getOutputLimit, getSafeFolderName } = require('../extractionUtils');
const appConfig = require('../app.json');

test('detecta la extensión sin distinguir mayúsculas', () => {
  assert.equal(getArchiveExtension('album.CBZ'), 'cbz');
  assert.equal(getArchiveExtension('sin-extension'), '');
});

test('genera etiquetas de carpeta válidas y breves', () => {
  assert.equal(getSafeFolderName('mi:archivo?.zip'), 'mi_archivo_');
  assert.equal(getSafeFolderName('archivo.zip'), 'archivo');
  assert.equal(getSafeFolderName('.zip'), 'extraidos');
  assert.equal(getSafeFolderName('á'.repeat(100) + '.zip').length, 50);
});

test('preserva componentes válidos y permite declarar una carpeta implícita', () => {
  const paths = new EntryPaths();
  assert.deepEqual(paths.add('álbum/página 01.png', false), ['álbum', 'página 01.png']);
  assert.deepEqual(paths.add('álbum/', true), ['álbum']);
});

test('rechaza rutas vacías y colisiones entre entradas', () => {
  const paths = new EntryPaths();
  paths.add('fotos', false);
  assert.throws(() => paths.add('fotos/imagen.jpg', false), /rutas duplicadas/);
  assert.throws(() => paths.add('FOTOS', false), /rutas duplicadas/);
  assert.throws(() => paths.add('', false), /ruta no admitida/);
});

test('limita la profundidad de carpetas', () => {
  const paths = new EntryPaths();
  assert.throws(() => paths.add(Array(25).fill('carpeta').join('/'), true), /ruta no admitida/);
});

test('habilita la carpeta de documentos en Archivos de iOS', () => {
  const fileSystemPlugin = appConfig.expo.plugins.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === 'expo-file-system'
  );
  assert.equal(fileSystemPlugin?.[1].enableFileSharing, true);
});


test('reserva espacio para el sistema y permite más de 15 GiB de salida', () => {
  const free = 17 * 1024 ** 3;
  assert.equal(getOutputLimit(free), free - DISK_RESERVE_BYTES);
  assert.ok(getOutputLimit(free) > 15 * 1024 ** 3);
  assert.throws(() => getOutputLimit(DISK_RESERVE_BYTES), /espacio libre/);
});
