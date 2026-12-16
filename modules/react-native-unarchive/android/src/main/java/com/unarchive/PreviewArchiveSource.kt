package com.unarchive

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import net.sf.sevenzipjbinding.IInStream
import net.sf.sevenzipjbinding.SevenZipException
import java.io.Closeable
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.nio.ByteBuffer
import java.util.UUID

internal const val PREVIEW_SESSION = "preview-session"
internal const val MAX_PREVIEW_READ = 256 * 1024
private const val DISK_RESERVE_BYTES = 32L * 1024 * 1024
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

internal class PreviewArchiveSource private constructor(
  private val input: FileInputStream,
  val size: Long,
  private val copy: File? = null,
) : IInStream, Closeable {
  private val channel = input.channel

  companion object {
    fun open(context: Context, uri: Uri, checkActive: () -> Unit): PreviewArchiveSource {
      require(uri.scheme == "content") { "Usa el selector de archivos de Android." }
      val descriptor = try {
        context.contentResolver.openFileDescriptor(uri, "r")
      } catch (_: FileNotFoundException) {
        null
      }
      if (descriptor != null) {
        val direct = ParcelFileDescriptor.AutoCloseInputStream(descriptor)
        try {
          val size = direct.channel.size()
          direct.channel.position(0)
          if (size in 1..MAX_SAFE_INTEGER) return PreviewArchiveSource(direct, size)
        } catch (_: IOException) {
          // Some providers expose only a sequential stream.
        }
        direct.close()
      }

      val root = File(context.cacheDir, "DocumentPicker")
      require(root.mkdirs() || root.isDirectory) { "No se pudo preparar la caché." }
      val target = File(root, "preview-${UUID.randomUUID()}")
      require(target.createNewFile()) { "No se pudo reservar el archivo temporal." }
      try {
        var remaining = root.usableSpace - DISK_RESERVE_BYTES
        val source = context.contentResolver.openInputStream(uri)
          ?: throw IOException("El proveedor no pudo abrir el archivo.")
        source.use { stream ->
          target.outputStream().use { output ->
            val block = ByteArray(MAX_PREVIEW_READ)
            while (true) {
              checkActive()
              val count = stream.read(block)
              if (count < 0) break
              require(count <= remaining) { "Hace falta espacio libre para abrir este archivo desde su proveedor." }
              output.write(block, 0, count)
              remaining -= count
            }
          }
        }
        val size = target.length()
        require(size in 1..MAX_SAFE_INTEGER) { "El comprimido está vacío o su tamaño no es válido." }
        return PreviewArchiveSource(FileInputStream(target), size, target)
      } catch (error: Exception) {
        target.delete()
        throw error
      }
    }
  }

  fun readAt(position: Long, length: Int): ByteArray {
    val result = ByteArray(length)
    val buffer = ByteBuffer.wrap(result)
    var offset = position
    while (buffer.hasRemaining()) {
      val count = channel.read(buffer, offset)
      if (count <= 0) throw IOException("La lectura del archivo quedó incompleta.")
      offset += count
    }
    return result
  }

  override fun read(data: ByteArray): Int = try {
    channel.read(ByteBuffer.wrap(data)).coerceAtLeast(0)
  } catch (error: IOException) {
    throw SevenZipException("No se pudo leer el RAR.", error)
  }

  override fun seek(offset: Long, origin: Int): Long = try {
    val start = when (origin) {
      IInStream.SEEK_SET -> 0L
      IInStream.SEEK_CUR -> channel.position()
      IInStream.SEEK_END -> size
      else -> throw IOException("Posición inválida.")
    }
    val position = Math.addExact(start, offset)
    if (position < 0) throw IOException("Posición inválida.")
    channel.position(position)
    position
  } catch (error: IOException) {
    throw SevenZipException("No se pudo buscar en el RAR.", error)
  } catch (error: ArithmeticException) {
    throw SevenZipException("Posición inválida en el RAR.", error)
  }

  override fun close() {
    try {
      input.close()
    } finally {
      copy?.delete()
    }
  }
}
