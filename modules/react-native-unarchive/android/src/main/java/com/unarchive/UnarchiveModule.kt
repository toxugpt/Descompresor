package com.unarchive

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.annotations.ReactModule
import net.sf.sevenzipjbinding.ArchiveFormat
import net.sf.sevenzipjbinding.ExtractAskMode
import net.sf.sevenzipjbinding.ExtractOperationResult
import net.sf.sevenzipjbinding.IArchiveExtractCallback
import net.sf.sevenzipjbinding.IArchiveOpenCallback
import net.sf.sevenzipjbinding.ICryptoGetTextPassword
import net.sf.sevenzipjbinding.ISequentialOutStream
import net.sf.sevenzipjbinding.PropID
import net.sf.sevenzipjbinding.SevenZip
import net.sf.sevenzipjbinding.SevenZipException
import net.sf.sevenzipjbinding.impl.RandomAccessFileInStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@ReactModule(name = UnarchiveModule.NAME)
class UnarchiveModule(private val context: ReactApplicationContext) : NativeUnarchiveSpec(context) {
  companion object {
    const val NAME = "Unarchive"
    private const val MAX_JS_INTEGER = 9_007_199_254_740_991L
    private const val MAX_DICTIONARY = 128L * 1024 * 1024
    private const val MAX_ENTRIES = 4096
    private val stageName = Regex("descompresor-[0-9a-f-]{36}")
    private val invalidPart = Regex("""[<>:"|?*\p{Cc}]""")
  }

  private val active = AtomicBoolean(false)
  private val cancelled = AtomicBoolean(false)
  private val executor = Executors.newSingleThreadExecutor()

  override fun getName() = NAME

  override fun cancelUnarchive(promise: Promise) {
    cancelled.set(true)
    promise.resolve(null)
  }

  private fun ensureActive() {
    if (cancelled.get()) throw SevenZipException("Extracción cancelada.")
  }

  override fun unarchive(archivePath: String, outputPath: String, maximumBytes: Double, password: String, promise: Promise) {
    if (!active.compareAndSet(false, true)) {
      promise.reject("RAR_BUSY", "Ya hay una extracción RAR en curso.")
      return
    }
    cancelled.set(false)
    executor.execute {
      val result = try {
        require(password.length <= 127 && '\u0000' !in password) { "La contraseña contiene caracteres no admitidos o es demasiado larga." }
        val cache = context.cacheDir.canonicalFile
        val archive = File(archivePath).canonicalFile
        val output = File(outputPath).canonicalFile
        val staging = output.parentFile ?: error("Carpeta temporal inválida.")
        require(archive.isFile && archive.length() in 1..MAX_JS_INTEGER &&
          archive.path.startsWith(File(cache, "DocumentPicker").path + File.separator)) {
          "Se necesita una copia local válida del archivo RAR."
        }
        require(staging.parentFile == cache && stageName.matches(staging.name) &&
          output.name == "resultado" && maximumBytes in 1.0..MAX_JS_INTEGER.toDouble() && maximumBytes % 1.0 == 0.0 && output.mkdir()) {
          "No se pudo reservar una carpeta temporal para el RAR."
        }
        Result.success(extract(archive, output, maximumBytes.toLong(), password))
      } catch (error: Exception) {
        Result.failure(error)
      } finally {
        active.set(false)
      }
      result.fold(
        onSuccess = { promise.resolve(it) },
        onFailure = { error ->
          if (error is RarPasswordException) promise.reject(error.code, error.message)
          else promise.reject("RAR_ERROR", error.message ?: "No se pudo extraer el archivo RAR.", error)
        }
      )
    }
  }

  private data class PathRecord(val path: String, val directory: Boolean, val explicit: Boolean)
  private data class OutputFile(val destination: File, val size: Long, val encrypted: Boolean)

  private class RarPasswordException(required: Boolean) : Exception() {
    override val message = if (required) "El RAR necesita una contraseña." else "La contraseña del RAR es incorrecta."
    val code = if (required) "RAR_PASSWORD_REQUIRED" else "RAR_WRONG_PASSWORD"
  }

  private fun resolvePath(root: File, name: String, directory: Boolean, paths: MutableMap<String, PathRecord>): File {
    var path = name.replace('\\', '/')
    if (directory) path = path.removeSuffix("/")
    val parts = path.split('/')
    require(parts.size <= 24 && path.toByteArray().size <= 1024 &&
      parts.none { it.isEmpty() || it == "." || it == ".." || it.endsWith('.') || it.endsWith(' ') ||
        it.toByteArray().size > 255 || invalidPart.containsMatchIn(it) }) { "El RAR contiene una ruta no admitida." }
    var key = ""
    var destination = root
    for ((index, part) in parts.withIndex()) {
      val explicit = index == parts.lastIndex
      val isDirectory = !explicit || directory
      val normalized = Normalizer.normalize(part, Normalizer.Form.NFC)
      key += "/" + normalized.uppercase(Locale.ROOT).lowercase(Locale.ROOT)
      val old = paths[key]
      require(old == null || (old.path == part && old.directory == isDirectory && !(old.explicit && explicit))) {
        "El RAR contiene rutas duplicadas o incompatibles."
      }
      paths[key] = PathRecord(part, isDirectory, explicit || old?.explicit == true)
      require(paths.size <= MAX_ENTRIES * 2) { "El RAR crea demasiadas rutas." }
      destination = File(destination, part)
    }
    require(destination.canonicalPath.startsWith(root.path + File.separator)) {
      "El destino del RAR sale de la carpeta temporal."
    }
    return destination
  }

  private fun extract(source: File, output: File, limit: Long, password: String): Int {
    RandomAccessFile(source, "r").use { file ->
      val signature = ByteArray(8).also(file::readFully)
      val prefix = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)
      require(signature.copyOf(prefix.size).contentEquals(prefix)) { "El contenido no es un archivo RAR." }
      val format = when {
        signature[6] == 0.toByte() -> ArchiveFormat.RAR
        signature[6] == 1.toByte() && signature[7] == 0.toByte() -> ArchiveFormat.RAR5
        else -> error("El contenido no es un archivo RAR.")
      }
      file.seek(0)
      var openingAskedForPassword = false
      val archive = try {
        SevenZip.openInArchive(format, RandomAccessFileInStream(file),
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
        val entries = archive.numberOfItems
        require(entries in 0..MAX_ENTRIES) { "El RAR contiene demasiadas entradas." }
        val paths = mutableMapOf<String, PathRecord>()
        val files = linkedMapOf<Int, OutputFile>()
        var declared = 0L
        for (index in 0 until entries) {
          ensureActive()
          val directory = archive.getProperty(index, PropID.IS_FOLDER) == true
          val name = archive.getProperty(index, PropID.PATH) as? String ?: error("El RAR contiene una entrada sin nombre.")
          val dictionary = (archive.getProperty(index, PropID.DICTIONARY_SIZE) as? Number)?.toLong()
          require(dictionary == null || dictionary in 0..MAX_DICTIONARY) { "El diccionario del RAR es demasiado grande." }
          val type = ((archive.getProperty(index, PropID.POSIX_ATTRIB) as? Number)?.toInt() ?: 0) and 0xF000
          require((type == 0 || type == if (directory) 0x4000 else 0x8000) &&
            listOf(PropID.SYM_LINK, PropID.HARD_LINK, PropID.COPY_LINK).none {
              (archive.getProperty(index, it) as? String)?.isNotEmpty() == true
            }) { "El RAR contiene enlaces o archivos especiales." }
          val encrypted = archive.getProperty(index, PropID.ENCRYPTED) == true
          if (encrypted && password.isEmpty()) throw RarPasswordException(required = true)
          val destination = resolvePath(output, name, directory, paths)
          if (directory) {
            require(destination.mkdirs() || destination.isDirectory) { "No se pudo crear una carpeta del RAR." }
          } else {
            val size = (archive.getProperty(index, PropID.SIZE) as? Number)?.toLong()
              ?: error("El RAR contiene una entrada sin tamaño.")
            require(size in 0..(limit - declared)) { "La extracción supera el límite de espacio disponible." }
            declared += size
            files[index] = OutputFile(destination, size, encrypted)
          }
        }
        if (files.isEmpty()) return 0
        var processed = 0
        var total = 0L
        var written = 0L
        var expected: Long? = null
        var stream: FileOutputStream? = null
        var encrypted = false
        var passwordRejected = false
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
              if (stream != null) throw SevenZipException("Hay una escritura RAR pendiente.")
              entry.destination.parentFile?.mkdirs()
              if (!entry.destination.createNewFile()) throw SevenZipException("El destino ya existe.")
              val outputStream = FileOutputStream(entry.destination)
              stream = outputStream
              expected = entry.size
              encrypted = entry.encrypted
              written = 0
              return ISequentialOutStream { data ->
                ensureActive()
                val remaining = entry.size - written
                if (data.size.toLong() > remaining || data.size.toLong() > limit - total) {
                  throw SevenZipException("El tamaño real del RAR excede el límite permitido.")
                }
                outputStream.write(data)
                written += data.size
                total += data.size
                data.size
              }
            }

            override fun setOperationResult(result: ExtractOperationResult) {
              val size = expected
              stream?.close()
              stream = null
              expected = null
              if (result == ExtractOperationResult.WRONG_PASSWORD ||
                (encrypted && (result == ExtractOperationResult.CRCERROR || result == ExtractOperationResult.DATAERROR))) {
                passwordRejected = true
                throw SevenZipException("La contraseña del RAR es incorrecta.")
              }
              if (result != ExtractOperationResult.OK || (size != null && written != size)) {
                throw SevenZipException("Una entrada RAR está dañada o incompleta.")
              }
              if (size != null) processed++
            }
          })
        } catch (error: SevenZipException) {
          if (passwordRejected && !cancelled.get()) throw RarPasswordException(password.isEmpty())
          throw error
        } finally {
          stream?.close()
        }
        ensureActive()
        require(processed == files.size && total == declared) { "La extracción RAR quedó incompleta." }
        return processed
      } finally {
        archive.close()
      }
    }
  }
}
