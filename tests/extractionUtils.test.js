const test = require('node:test');
const assert = require('node:assert/strict');
const { EntryPaths, getArchiveExtension, getSafeFolderName } = require('../extractionUtils');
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
