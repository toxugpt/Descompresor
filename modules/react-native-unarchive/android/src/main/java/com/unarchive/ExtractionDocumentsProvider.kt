package com.unarchive

import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException
import java.util.Locale

class ExtractionDocumentsProvider : DocumentsProvider() {
  companion object {
    private const val ROOT_ID = "extracciones"
    private val roots = arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_FLAGS)
    private val documents = arrayOf(
      Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
      Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS, Document.COLUMN_SIZE
    )

    private fun observationUri(context: Context) =
      DocumentsContract.buildDocumentUri(context.packageName + ".extracciones", ROOT_ID)

    fun notifyChanged(context: Context) {
      context.contentResolver.notifyChange(observationUri(context), null)
    }
  }

  override fun onCreate() = true

  private fun root(): File {
    val parent = requireNotNull(context).filesDir.canonicalFile
    val root = File(parent, "Extracciones")
    if (root.canonicalFile != root || (!root.mkdirs() && !root.isDirectory)) {
      throw FileNotFoundException("Carpeta de extracción no disponible")
    }
    return root
  }

  private fun resolve(id: String): File {
    val root = root()
    if (id == ROOT_ID) return root
    if (!id.startsWith("$ROOT_ID/")) throw FileNotFoundException()
    val file = File(root, id.removePrefix("$ROOT_ID/"))
    if (file != file.canonicalFile || !file.path.startsWith(root.path + File.separator) || !file.exists()) {
      throw FileNotFoundException()
    }
    return file
  }

  private fun MatrixCursor.include(file: File, id: String) {
    val mime = if (file.isDirectory) Document.MIME_TYPE_DIR else
      MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT)) ?: "application/octet-stream"
    newRow().add(Document.COLUMN_DOCUMENT_ID, id)
      .add(Document.COLUMN_DISPLAY_NAME, if (id == ROOT_ID) "Descompresor" else file.name)
      .add(Document.COLUMN_MIME_TYPE, mime)
      .add(Document.COLUMN_LAST_MODIFIED, file.lastModified())
      .add(Document.COLUMN_FLAGS, 0)
      .add(Document.COLUMN_SIZE, if (file.isDirectory) null else file.length())
  }

  override fun queryRoots(projection: Array<out String>?): Cursor = MatrixCursor(projection ?: roots).apply {
    newRow().add(Root.COLUMN_ROOT_ID, ROOT_ID).add(Root.COLUMN_DOCUMENT_ID, ROOT_ID)
      .add(Root.COLUMN_TITLE, "Descompresor").add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY or Root.FLAG_SUPPORTS_IS_CHILD)
  }

  override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor =
    MatrixCursor(projection ?: documents).apply { include(resolve(documentId), documentId) }

  override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor =
    MatrixCursor(projection ?: documents).apply {
      val context = requireNotNull(context)
      setNotificationUri(context.contentResolver, observationUri(context))
      resolve(parentDocumentId).listFiles()?.sortedBy { it.name.lowercase(Locale.ROOT) }?.forEach { file ->
        if (file == file.canonicalFile) include(file, "$parentDocumentId/${file.name}")
      }
    }

  override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean =
    try {
      val parent = resolve(parentDocumentId)
      val child = resolve(documentId)
      parent.isDirectory && child.path.startsWith(parent.path + File.separator)
    } catch (error: FileNotFoundException) {
      false
    }

  override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
    if (mode != "r") throw FileNotFoundException()
    signal?.throwIfCanceled()
    val file = resolve(documentId)
    if (!file.isFile) throw FileNotFoundException()
    return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  }
}
