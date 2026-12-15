const test = require('node:test');
const assert = require('node:assert/strict');

const {
  countExtractedFiles,
  getArchiveExtension,
  getSafeFolderName,
  sanitizeZipEntryName,
  verifyExtractionDirectory,
} = require('../extractionUtils');
const appConfig = require('../app.json');

class FakeDirectory {
  constructor(name, items = [], exists = true) {
    this.name = name;
    this.items = items;
    this.exists = exists;
    this.uri = `file:///Documents/${name}`;
  }

  list() {
    return this.items;
  }
}

test('detecta formatos de archivo sin distinguir mayúsculas', () => {
  assert.equal(getArchiveExtension('album.CBZ'), 'cbz');
  assert.equal(getArchiveExtension('sin-extension'), '');
});

test('crea nombres de carpeta seguros', () => {
  assert.equal(getSafeFolderName('mi:archivo?.zip'), 'mi_archivo_');
  assert.equal(getSafeFolderName('archivo.zip'), 'archivo');
  assert.equal(getSafeFolderName('.zip'), 'extraidos');
});

test('normaliza rutas internas y elimina componentes inseguros', () => {
  assert.equal(
    sanitizeZipEntryName('folder\\..\\image.png'),
    'folder/image.png'
  );
  assert.equal(sanitizeZipEntryName('/../secret.txt'), 'secret.txt');
});

test('cuenta archivos en carpetas anidadas', () => {
  const nested = new FakeDirectory('nested', [{ name: 'b.txt' }]);
  const root = new FakeDirectory('root', [{ name: 'a.txt' }, nested]);

  assert.equal(countExtractedFiles(root, FakeDirectory), 2);
});

test('verifica que la carpeta existe y contiene archivos', () => {
  const directory = new FakeDirectory('root', [{ name: 'archivo.txt' }]);

  assert.equal(verifyExtractionDirectory(directory, FakeDirectory), 1);
  assert.throws(
    () => verifyExtractionDirectory(new FakeDirectory('empty', []), FakeDirectory),
    /está vacía/
  );
  assert.throws(
    () =>
      verifyExtractionDirectory(
        new FakeDirectory('missing', [{ name: 'archivo.txt' }], false),
        FakeDirectory
      ),
    /No se creó/
  );
});

test('habilita la carpeta de documentos en Archivos de iOS', () => {
  const fileSystemPlugin = appConfig.expo.plugins.find(
    (plugin) =>
      Array.isArray(plugin) && plugin[0] === 'expo-file-system'
  );

  assert.ok(fileSystemPlugin);
  assert.equal(fileSystemPlugin[1].enableFileSharing, true);
});
