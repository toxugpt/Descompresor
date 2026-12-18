package com.unarchive

import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.os.Build
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.annotations.ReactModule
import net.sf.sevenzipjbinding.ArchiveFormat
import net.sf.sevenzipjbinding.ExtractAskMode
import net.sf.sevenzipjbinding.ExtractOperationResult
import net.sf.sevenzipjbinding.IArchiveExtractCallback
import net.sf.sevenzipjbinding.IArchiveOpenCallback
import net.sf.sevenzipjbinding.ICryptoGetTextPassword
import net.sf.sevenzipjbinding.IInArchive
import net.sf.sevenzipjbinding.IInStream
import net.sf.sevenzipjbinding.ISequentialOutStream
import net.sf.sevenzipjbinding.PropID
import net.sf.sevenzipjbinding.SevenZip
import net.sf.sevenzipjbinding.SevenZipException
import net.sf.sevenzipjbinding.impl.RandomAccessFileInStream
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

@ReactModule(name = UnarchiveModule.NAME)
class UnarchiveModule(private val context: ReactApplicationContext) : NativeUnarchiveSpec(context) {
  companion object {
    const val NAME = "Unarchive"
    private const val MAX_JS_INTEGER = 9_007_199_254_740_991L
    private const val MAX_DICTIONARY = 128L * 1024 * 1024
    private const val MAX_ENTRIES = 262_144
    private const val MAX_INDEX_PATH_BYTES = 32 * 1024 * 1024
    private const val MAX_TEXT_PREFIX = 1024L * 1024
    private val stageName = Regex("descompresor-[0-9a-f-]{36}")
    private val visibleName = Regex("En curso [0-9a-f-]{36}")
    private val invalidPart = Regex("""[<>:"|?*\p{Cc}]""")
  }

  private val active = AtomicBoolean(false)
  private val cancelled = AtomicBoolean(false)
  private val written = AtomicLong(0)
  @Volatile private var entryName = ""
  @Volatile private var completed = 0
  private val executor = Executors.newSingleThreadExecutor()
  private var previewSource: PreviewArchiveSource? = null

  override fun getName() = NAME

  override fun cancelUnarchive(promise: Promise) {
    cancelled.set(true)
    promise.resolve(null)
  }

  override fun extractionProgress(promise: Promise) {
    promise.resolve(JSONObject()
      .put("written", written.get()).put("completed", completed).put("name", entryName)
      .put("expired", ExtractionService.expired).toString())
  }

  override fun beginBackgroundExtraction(totalBytes: Double, totalEntries: Double, promise: Promise) {
    ExtractionService.expired = false
    try {
      val intent = Intent(context, ExtractionService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
      else context.startService(intent)
      promise.resolve(null)
    } catch (error: RuntimeException) {
      promise.reject("BACKGROUND_UNAVAILABLE", "Android no pudo iniciar la extracción en segundo plano.")
    }
  }

  override fun endBackgroundExtraction(success: Boolean, promise: Promise) {
    context.stopService(Intent(context, ExtractionService::class.java))
    ExtractionService.expired = false
    promise.resolve(null)
  }

  override fun updateBackgroundProgress(percent: Double, promise: Promise) {
    if (percent.isFinite()) ExtractionService.update(context, percent.toInt().coerceIn(0, 100))
    promise.resolve(null)
  }

  override fun notifyFilesChanged(promise: Promise) {
    ExtractionDocumentsProvider.notifyChanged(context)
    promise.resolve(null)
  }

  private fun ensureActive() {
    if (cancelled.get() || ExtractionService.expired) throw SevenZipException("Extracción cancelada.")
  }

  override fun pickPreviewSource(promise: Promise) {
    promise.reject("PREVIEW_SOURCE", "Usa el selector de archivos de Android.")
  }

  override fun openPreviewSource(uri: String, promise: Promise) {
    cancelled.set(false)
    executor.execute {
      try {
        previewSource?.close()
        previewSource = null
        val source = PreviewArchiveSource.open(context, Uri.parse(uri), ::ensureActive)
        previewSource = source
        promise.resolve(source.size.toDouble())
      } catch (error: Exception) {
        promise.reject("PREVIEW_SOURCE", error.message ?: "No se pudo abrir el comprimido.", error)
      }
    }
  }

  override fun readPreviewSource(offset: Double, length: Double, promise: Promise) {
    executor.execute {
      try {
        val source = previewSource ?: error("No hay un comprimido abierto.")
        require(offset in 0.0..source.size.toDouble() && offset % 1.0 == 0.0 &&
          length in 0.0..MAX_PREVIEW_READ.toDouble() && length % 1.0 == 0.0 &&
          length <= source.size - offset) { "El comprimido referencia una posición inválida." }
        val data = source.readAt(offset.toLong(), length.toInt())
        promise.resolve(Base64.encodeToString(data, Base64.NO_WRAP))
      } catch (error: Exception) {
        promise.reject("PREVIEW_READ", error.message ?: "No se pudo leer el comprimido.", error)
      }
    }
  }

  override fun closePreviewSource(promise: Promise) {
    executor.execute {
      val source = previewSource
      previewSource = null
      try {
        source?.close()
        promise.resolve(null)
      } catch (error: Exception) {
        promise.reject("PREVIEW_CLOSE", "No se pudo cerrar el archivo temporal.")
      }
    }
  }

  private fun runArchive(archivePath: String, password: String, promise: Promise, run: (IInArchive) -> Any) {
    if (!active.compareAndSet(false, true)) {
      promise.reject("RAR_BUSY", "Ya hay una operación RAR en curso.")
      return
    }
    cancelled.set(false)
    written.set(0)
    entryName = ""
    completed = 0
    executor.execute {
      val result = try {
        require(password.length <= 127 && '\u0000' !in password) { "La contraseña contiene caracteres no admitidos o es demasiado larga." }
        val value = if (archivePath == PREVIEW_SESSION) {
          val input = previewSource ?: error("No hay un comprimido abierto.")
          withArchive(input, password, run)
        } else {
          val cache = context.cacheDir.canonicalFile
          val source = File(archivePath).canonicalFile
          require(source.isFile && source.length() in 1..MAX_JS_INTEGER &&
            source.path.startsWith(File(cache, "DocumentPicker").path + File.separator)) {
            "Se necesita una copia local válida del archivo RAR."
          }
          RandomAccessFile(source, "r").use { file ->
            withArchive(RandomAccessFileInStream(file), password, run)
          }
        }
        Result.success(value)
      } catch (error: Exception) {
        Result.failure(error)
      } finally {
        active.set(false)
      }
      result.fold(
        onSuccess = { promise.resolve(it) },
        onFailure = { error ->
          if (error is RarPasswordException) promise.reject(error.code, error.message)
          else promise.reject("RAR_ERROR", error.message ?: "No se pudo procesar el archivo RAR.", error)
        }
      )
    }
  }

  override fun inspect(archivePath: String, password: String, promise: Promise) =
    runArchive(archivePath, password, promise) { archive ->
      val result = JSONArray()
      val solid = runCatching { archive.getArchiveProperty(PropID.SOLID) as? Boolean }.getOrNull()
      visitEntries(archive, checkDictionaries = false) { entry ->
        result.put(JSONObject().put("id", entry.index).put("name", entry.path)
          .put("directory", entry.directory).put("size", entry.size).put("encrypted", entry.encrypted).put("solid", solid))
      }
      result.toString()
    }

  override fun summarizeRar(archivePath: String, password: String, promise: Promise) =
    runArchive(archivePath, password, promise) { archive ->
      checkArchiveIndex(archive)
      var entries = 0
      var total = 0L
      visitEntries(archive, checkDictionaries = true) { entry ->
        if (entry.encrypted && !entry.directory && password.isEmpty()) throw RarPasswordException(required = true)
        require(entry.size <= MAX_JS_INTEGER - total) { "El tamaño total del RAR no se puede representar." }
        total += entry.size
        entries++
      }
      JSONObject().put("entries", entries).put("total", total).toString()
    }

  override fun verifyRar(archivePath: String, password: String, promise: Promise) =
    runArchive(archivePath, password, promise) { archive ->
      checkArchiveIndex(archive)
      extract(archive, readEntries(archive), null, null, MAX_JS_INTEGER, password, 0)
    }

  override fun verifyRarEntry(archivePath: String, password: String, entryIndex: Double, promise: Promise) =
    runArchive(archivePath, password, promise) { archive ->
      val entry = selectedEntry(archive, entryIndex)
      require(entry.encrypted) { "No se encontró la entrada cifrada del RAR." }
      extract(archive, listOf(entry), null, null, MAX_JS_INTEGER, password, 0)
    }

  override fun privateVaultPath(promise: Promise) {
    try {
      val vault = File(context.filesDir, "DescompresorVault")
      makeDirectory(vault)
      promise.resolve(android.net.Uri.fromFile(vault).toString())
    } catch (error: Exception) {
      promise.reject("VAULT_PATH", "No se pudo abrir la bóveda.", error)
    }
  }

  override fun protectVaultContents(path: String, promise: Promise) {
    val root = File(context.filesDir, "DescompresorVault").canonicalFile
    val folder = File(path).canonicalFile
    if (folder.parentFile == root && folder.name.startsWith(".en-curso-") && folder.isDirectory) {
      promise.resolve(null)
    } else {
      promise.reject("VAULT_PATH", "Carpeta temporal de la bóveda no válida.")
    }
  }

  override fun unarchive(archivePath: String, outputPath: String, maximumBytes: Double, password: String,
                         entryIndex: Double, visiblePath: String, prefixBytes: Double, promise: Promise) =
    runArchive(archivePath, password, promise) { archive ->
      val preview = entryIndex >= 0
      require(prefixBytes in 0.0..MAX_TEXT_PREFIX.toDouble() && prefixBytes % 1.0 == 0.0 &&
        (prefixBytes == 0.0 || (preview && visiblePath.isEmpty()))) { "El extracto solicitado no es válido." }
      val cache = context.cacheDir.canonicalFile
      val output = File(outputPath).canonicalFile
      val staging = output.parentFile ?: error("Carpeta temporal inválida.")
      require(staging.parentFile == cache && stageName.matches(staging.name) &&
        output.name == "resultado" && maximumBytes in 1.0..MAX_JS_INTEGER.toDouble() &&
        maximumBytes % 1.0 == 0.0 && entryIndex >= -1.0 && entryIndex < MAX_ENTRIES && entryIndex % 1.0 == 0.0 &&
        output.mkdir()) { "No se pudo reservar una carpeta temporal para el RAR." }
      val visible = if (visiblePath.isEmpty()) null else File(visiblePath).canonicalFile.also {
        val root = File(context.filesDir, "Extracciones").canonicalFile
        require(root.parentFile == context.filesDir.canonicalFile && it.isDirectory &&
          it.parentFile == root && visibleName.matches(it.name)) { "La carpeta visible no es válida." }
      }
      val selected = if (preview) listOf(selectedEntry(archive, entryIndex)) else readEntries(archive)
      extract(archive, selected, output, visible, maximumBytes.toLong(), password, prefixBytes.toLong())
    }

  private data class PathRecord(val path: String, val directory: Boolean, val explicit: Boolean)
  private data class Entry(val index: Int, val path: String, val directory: Boolean, val size: Long, val encrypted: Boolean)

  private class ArchivePaths {
    val records = mutableMapOf<String, PathRecord>()
    var keyBytes = 0
  }

  private class RarPasswordException(required: Boolean) : Exception() {
    override val message = if (required) "El RAR necesita una contraseña." else "La contraseña del RAR es incorrecta."
    val code = if (required) "RAR_PASSWORD_REQUIRED" else "RAR_WRONG_PASSWORD"
  }

  private fun validatePath(name: String, directory: Boolean, paths: ArchivePaths): String {
    val normalizedPath = name.replace('\\', '/')
    val path = if (directory) normalizedPath.removeSuffix("/") else normalizedPath
    val parts = path.split('/')
    require(parts.size <= 24 && path.toByteArray().size <= 1024 &&
      parts.none { it.isEmpty() || it == "." || it == ".." || it.endsWith('.') || it.endsWith(' ') ||
        it.toByteArray().size > 255 || invalidPart.containsMatchIn(it) }) { "El RAR contiene una ruta no admitida." }
    var key = ""
    for ((index, part) in parts.withIndex()) {
      val explicit = index == parts.lastIndex
      val isDirectory = !explicit || directory
      val normalized = Normalizer.normalize(part, Normalizer.Form.NFC)
      key += "/" + normalized.uppercase(Locale.ROOT).lowercase(Locale.ROOT)
      val old = paths.records[key]
      require(old == null || (old.path == part && old.directory == isDirectory && !(old.explicit && explicit))) {
        "El RAR contiene rutas duplicadas o incompatibles."
      }
      if (old == null) {
        paths.keyBytes += key.length * Char.SIZE_BYTES
        require(paths.records.size < MAX_ENTRIES * 2 && paths.keyBytes <= MAX_INDEX_PATH_BYTES) {
          "Las rutas del RAR superan el espacio disponible para su índice."
        }
      }
      if (old == null || explicit) paths.records[key] = PathRecord(part, isDirectory, explicit)
    }
    return path
  }

  private fun contained(root: File, path: String): File {
    val destination = File(root, path)
    require(destination.canonicalFile == destination && destination.path.startsWith(root.path + File.separator)) {
      "El destino del RAR sale de la carpeta de extracción."
    }
    return destination
  }

  private fun <T> withArchive(input: IInStream, password: String, run: (IInArchive) -> T): T {
    input.seek(0, IInStream.SEEK_SET)
    val signature = ByteArray(8)
    require(input.read(signature) == signature.size) { "El contenido no es un archivo RAR." }
    val prefix = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)
    require(signature.copyOf(prefix.size).contentEquals(prefix)) { "El contenido no es un archivo RAR." }
    val format = when {
      signature[6] == 0.toByte() -> ArchiveFormat.RAR
      signature[6] == 1.toByte() && signature[7] == 0.toByte() -> ArchiveFormat.RAR5
      else -> error("El contenido no es un archivo RAR.")
    }
    input.seek(0, IInStream.SEEK_SET)
    var openingAskedForPassword = false
    val archive = try {
      SevenZip.openInArchive(format, input,
        object : IArchiveOpenCallback, ICryptoGetTextPassword {
          override fun setTotal(files: Long?, bytes: Long?) = Unit
          override fun setCompleted(files: Long?, bytes: Long?) = ensureActive()
          override fun cryptoGetTextPassword(): String {
            ensureActive()
            openingAskedForPassword = true
            if (password.isEmpty()) throw SevenZipException("El RAR necesita una contraseña.")
            return password
          }
        })
    } catch (error: SevenZipException) {
      if (openingAskedForPassword && !cancelled.get()) throw RarPasswordException(password.isEmpty())
      throw error
    }
    try {
      return run(archive)
    } finally {
      archive.close()
    }
  }

  private fun checkArchiveIndex(archive: IInArchive) {
    // A damaged header can yield zero items while opening still reports success.
    val errors = (archive.getArchiveProperty(PropID.ERROR_FLAGS) as? Number)?.toLong() ?: 0L
    require(errors == 0L) { "El índice del RAR está dañado o incompleto." }
  }

  private fun visitEntries(archive: IInArchive, checkDictionaries: Boolean, visit: (Entry) -> Unit) {
    val count = archive.numberOfItems
    require(count in 0..MAX_ENTRIES) { "El RAR supera el máximo de 262.144 entradas admitidas." }
    val paths = ArchivePaths()
    for (index in 0 until count) {
      ensureActive()
      if (checkDictionaries) checkDictionary((archive.getProperty(index, PropID.DICTIONARY_SIZE) as? Number)?.toLong())
      visit(readEntry(archive, index, paths))
    }
  }

  private fun readEntries(archive: IInArchive): List<Entry> = buildList {
    visitEntries(archive, checkDictionaries = true) { add(it) }
  }

  private fun selectedEntry(archive: IInArchive, index: Double): Entry {
    require(index >= 0 && index < minOf(archive.numberOfItems, MAX_ENTRIES) && index % 1.0 == 0.0) {
      "No se encontró el archivo en el RAR."
    }
    return readEntry(archive, index.toInt(), ArchivePaths()).also {
      require(!it.directory) { "No se encontró el archivo en el RAR." }
    }
  }

  private fun readEntry(archive: IInArchive, index: Int, paths: ArchivePaths): Entry {
    val directory = archive.getProperty(index, PropID.IS_FOLDER) == true
    val name = archive.getProperty(index, PropID.PATH) as? String ?: error("El RAR contiene una entrada sin nombre.")
    val type = ((archive.getProperty(index, PropID.POSIX_ATTRIB) as? Number)?.toInt() ?: 0) and 0xF000
    require((type == 0 || type == if (directory) 0x4000 else 0x8000) &&
      listOf(PropID.SYM_LINK, PropID.HARD_LINK, PropID.COPY_LINK).none {
        (archive.getProperty(index, it) as? String)?.isNotEmpty() == true
      }) { "El RAR contiene enlaces o archivos especiales." }
    val encrypted = archive.getProperty(index, PropID.ENCRYPTED) == true
    val size = if (directory) 0 else (archive.getProperty(index, PropID.SIZE) as? Number)?.toLong()
      ?: error("El RAR contiene una entrada sin tamaño.")
    require(size in 0..MAX_JS_INTEGER) { "Una entrada del RAR tiene un tamaño inválido." }
    return Entry(index, validatePath(name, directory, paths), directory, size, encrypted)
  }

  private fun checkDictionary(dictionary: Long?) {
    require(dictionary == null || dictionary in 0..MAX_DICTIONARY) { "El diccionario del RAR es demasiado grande." }
  }

  private fun makeDirectory(directory: File) {
    require(directory.mkdirs() || directory.isDirectory) { "No se pudo crear una carpeta del RAR." }
  }

  private fun extract(archive: IInArchive, entries: List<Entry>, output: File?, visible: File?, limit: Long, password: String, prefixBytes: Long): Int {
    val requestedPrefix = if (prefixBytes > 0) entries.single().takeIf { prefixBytes < it.size } else null
    var declared = 0L
    val files = linkedMapOf<Int, Entry>()
    for (entry in entries) {
      ensureActive()
      if (entry.encrypted && password.isEmpty()) throw RarPasswordException(required = true)
      checkDictionary((archive.getProperty(entry.index, PropID.DICTIONARY_SIZE) as? Number)?.toLong())
      val byteCount = if (requestedPrefix != null) prefixBytes else entry.size
      require(byteCount in 0..(limit - declared)) { "La extracción supera el límite de espacio disponible." }
      declared += byteCount
      if (entry.directory) {
        (visible ?: output)?.let { makeDirectory(contained(it, entry.path)) }
        completed++
      } else {
        files[entry.index] = entry
      }
    }
    if (visible != null) ExtractionDocumentsProvider.notifyChanged(context)
    if (files.isEmpty()) return 0
    var processed = 0
    var entryBytes = 0L
    var storedBytes = 0L
    var current: Entry? = null
    var stream: FileOutputStream? = null
    var passwordRejected = false
    var prefixReached = false
    var lastPercent = -1
    try {
      archive.extract(files.keys.toIntArray(), false, object : IArchiveExtractCallback, ICryptoGetTextPassword {
        override fun cryptoGetTextPassword(): String {
          ensureActive()
          if (password.isEmpty()) {
            passwordRejected = true
            throw SevenZipException("El RAR necesita una contraseña.")
          }
          return password
        }

        override fun setTotal(total: Long) = Unit
        override fun setCompleted(complete: Long) = ensureActive()
        override fun prepareOperation(mode: ExtractAskMode) = Unit

        override fun getStream(index: Int, mode: ExtractAskMode): ISequentialOutStream? {
          ensureActive()
          if (mode != ExtractAskMode.EXTRACT) return null
          val entry = files[index] ?: throw SevenZipException("El RAR devolvió una entrada inesperada.")
          if (current != null) throw SevenZipException("Hay una escritura RAR pendiente.")
          val outputStream = output?.let {
            val destination = contained(it, entry.path)
            makeDirectory(destination.parentFile ?: it)
            if (!destination.createNewFile()) throw SevenZipException("El destino ya existe.")
            FileOutputStream(destination)
          }
          stream = outputStream
          current = entry
          entryName = entry.path
          entryBytes = 0
          storedBytes = 0
          return ISequentialOutStream { data ->
            ensureActive()
            val count = if (requestedPrefix != null) minOf(data.size.toLong(), prefixBytes - storedBytes).toInt() else data.size
            if (data.size.toLong() > entry.size - entryBytes || count.toLong() > limit - written.get()) {
              throw SevenZipException("El tamaño real del RAR excede el límite permitido.")
            }
            outputStream?.write(data, 0, count)
            entryBytes += data.size
            storedBytes += count
            val bytes = written.addAndGet(count.toLong())
            // Encrypted entries still reach the checksum so a bad password cannot produce a preview.
            if (requestedPrefix != null && storedBytes == prefixBytes && !entry.encrypted) {
              prefixReached = true
              throw SevenZipException("Extracto listo.")
            }
            if (visible != null && declared > 0) {
              val percent = (bytes.toDouble() / declared * 100).toInt().coerceIn(0, 99)
              if (lastPercent != percent) {
                lastPercent = percent
                ExtractionService.update(context, percent)
              }
            }
            data.size
          }
        }

        override fun setOperationResult(result: ExtractOperationResult) {
          val entry = current
          stream?.close()
          stream = null
          current = null
          if (result == ExtractOperationResult.WRONG_PASSWORD ||
            (entry?.encrypted == true && (result == ExtractOperationResult.CRCERROR || result == ExtractOperationResult.DATAERROR))) {
            passwordRejected = true
            throw SevenZipException("La contraseña del RAR es incorrecta.")
          }
          if (result != ExtractOperationResult.OK || (entry != null && entryBytes != entry.size)) {
            throw SevenZipException("Una entrada RAR está dañada o incompleta.")
          }
          if (entry != null) {
            if (visible != null) {
              val destination = contained(visible, entry.path)
              makeDirectory(destination.parentFile ?: visible)
              Files.move(contained(checkNotNull(output), entry.path).toPath(), destination.toPath())
              ExtractionDocumentsProvider.notifyChanged(context)
            }
            processed++
            completed++
          }
        }
      })
    } catch (error: SevenZipException) {
      if (prefixReached && !cancelled.get()) return 1
      if (passwordRejected && !cancelled.get()) throw RarPasswordException(password.isEmpty())
      throw error
    } finally {
      stream?.close()
    }
    ensureActive()
    require(processed == files.size && written.get() == declared) { "La extracción RAR quedó incompleta." }
    return processed
  }
}
