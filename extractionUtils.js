/** @param {string} name */
function getArchiveExtension(name) {
  const match = name.match(/\.([^.]+)$/);
  return match ? match[1].toLowerCase() : '';
}

/** @param {string} name */
function getSafeFolderName(name) {
  const archiveBaseName = name.replace(/\.[^.]+$/, '');
  return archiveBaseName.replace(/[\\/:*?"<>|]/g, '_') || 'extraidos';
}

/** @param {string} name */
function sanitizeZipEntryName(name) {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
}

/**
 * @param {{list(): any[], exists: boolean, uri: string}} directory
 * @param {new (...args: any[]) => any} DirectoryClass
 */
function countExtractedFiles(directory, DirectoryClass) {
  let count = 0;

  for (const item of directory.list()) {
    if (item instanceof DirectoryClass) {
      count += countExtractedFiles(item, DirectoryClass);
    } else {
      count += 1;
    }
  }

  return count;
}

/**
 * @param {{list(): any[], exists: boolean, uri: string}} directory
 * @param {new (...args: any[]) => any} DirectoryClass
 */
function verifyExtractionDirectory(directory, DirectoryClass) {
  if (!directory.exists) {
    throw new Error(`No se creó la carpeta de extracción: ${directory.uri}`);
  }

  const fileCount = countExtractedFiles(directory, DirectoryClass);
  if (fileCount === 0) {
    throw new Error(`La carpeta de extracción está vacía: ${directory.uri}`);
  }

  return fileCount;
}

module.exports = {
  countExtractedFiles,
  getArchiveExtension,
  getSafeFolderName,
  sanitizeZipEntryName,
  verifyExtractionDirectory,
};
