const MAX_ENTRIES = 4096;
const MAX_PREVIEW_ENTRIES = 16384;
const TEXT_PREVIEW_BYTES = 1024 * 1024;
const MAX_PATH_DEPTH = 24;
const MAX_PATH_BYTES = 1024;
const CHUNK_BYTES = 64 * 1024;
const DISK_RESERVE_BYTES = 32 * 1024 * 1024;

const invalidPathCharacters = /[<>:"|?*]|\p{Cc}/u;

/** @param {string} name */
function getArchiveExtension(name) {
  const match = name.match(/\.([^.]+)$/);
  return match ? match[1].toLowerCase() : '';
}

/** @param {string} name */
function getSafeFileName(name) {
  return Array.from(name.normalize('NFC'))
    .map((character) => /[\\/]/.test(character) || invalidPathCharacters.test(character) ? '_' : character)
    .slice(0, 50)
    .join('')
    .replace(/^[.\s]+|[.\s]+$/g, '') || 'archivo';
}

/** @param {string} name */
function getSafeFolderName(name) {
  const base = name.replace(/\.[^.]+$/, '');
  return /^[.\s]*$/.test(base) ? 'extraidos' : getSafeFileName(base);
}

/**
 * Validates components before joining them to a private, freshly created directory.
 * @param {string} name
 * @param {boolean} directory
 */
function getEntryPath(name, directory) {
  const path = name.replace(/\\/g, '/');
  const parts = (directory && path.endsWith('/') ? path.slice(0, -1) : path).split('/');
  const encoder = new TextEncoder();
  if (
    parts.length > MAX_PATH_DEPTH ||
    encoder.encode(path).length > MAX_PATH_BYTES ||
    parts.some((part) =>
      !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
      invalidPathCharacters.test(part) || encoder.encode(part).length > 255
    )
  ) {
    throw new Error('El archivo contiene una ruta no admitida.');
  }
  return parts;
}

/** @param {string} component */
function pathKey(component) {
  return component.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

class EntryPaths {
  /** @param {number} [maxEntries] */
  constructor(maxEntries = MAX_ENTRIES) {
    this.maxEntries = maxEntries;
    /** @type {Map<string, {original: string, directory: boolean, explicit: boolean}>} */
    this.entries = new Map();
    this.count = 0;
  }

  /** @param {string} name @param {boolean} directory */
  add(name, directory) {
    if (++this.count > this.maxEntries) throw new Error('El archivo contiene demasiadas entradas.');
    const parts = getEntryPath(name, directory);
    let key = '';
    for (const [index, original] of parts.entries()) {
      key += '/' + pathKey(original);
      const explicit = index === parts.length - 1;
      const isDirectory = !explicit || directory;
      const previous = this.entries.get(key);
      if (previous && (
        previous.original !== original || previous.directory !== isDirectory ||
        (previous.explicit && explicit)
      )) {
        throw new Error('El archivo contiene rutas duplicadas o incompatibles.');
      }
      this.entries.set(key, { original, directory: isDirectory, explicit: explicit || !!previous?.explicit });
      if (this.entries.size > this.maxEntries * 2) throw new Error('El archivo crea demasiadas rutas.');
    }
    return parts;
  }
}

/** @param {number} size @param {number} maximum @param {string} message */
function checkSize(size, maximum, message) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maximum) throw new Error(message);
}

/** @param {number} freeBytes */
function getOutputLimit(freeBytes) {
  if (!Number.isSafeInteger(freeBytes) || freeBytes <= DISK_RESERVE_BYTES) {
    throw new Error('No hay suficiente espacio libre.');
  }
  return freeBytes - DISK_RESERVE_BYTES;
}

module.exports = {
  CHUNK_BYTES,
  DISK_RESERVE_BYTES,
  EntryPaths,
  MAX_ENTRIES,
  MAX_PREVIEW_ENTRIES,
  TEXT_PREVIEW_BYTES,
  checkSize,
  getArchiveExtension,
  getOutputLimit,
  getSafeFileName,
  getSafeFolderName,
};
