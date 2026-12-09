package app.alextran.immich.sync

import android.app.Activity
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import io.flutter.plugin.common.PluginRegistry

class MediaTrashDelegate(
  context: Context,
  private val trashRequestCode: Int = 1002,
  // (1003 is that of the media management permission)
  private val removeRequestCode: Int = 1004,
) : PluginRegistry.ActivityResultListener {
  private val ctx = context.applicationContext
  private var activityBinding: ActivityPluginBinding? = null
  private var pendingResult: ((Result<Boolean>) -> Unit)? = null
  private var pendingRemoval: Removal? = null

  private class Removal(val ids: List<String>, val toTrash: Boolean, val callback: (Result<List<String>>) -> Unit)

  companion object {
    /** Ids in one query of the media: well within SQLite's bound on the arguments of a statement */
    private const val QUERY_CHUNK = 500
  }

  private fun hasManageMediaPermission(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      MediaStore.canManageMedia(ctx)
    } else {
      false
    }
  }

  fun restoreFromTrashById(mediaId: String, type: Long, callback: (Result<Boolean>) -> Unit) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || !hasManageMediaPermission()) {
      callback(Result.failure(FlutterError("PERMISSION_DENIED", "Media permission required", null)))
      return
    }

    val id = mediaId.toLongOrNull()
    if (id == null) {
      callback(Result.failure(FlutterError("INVALID_ID", "The file id is not a valid number: $mediaId", null)))
      return
    }

    if (!isInTrash(id)) {
      callback(Result.failure(FlutterError("TRASH_NOT_FOUND", "Item with id=$id not found in trash", null)))
      return
    }

    restoreUri(ContentUris.withAppendedId(contentUriForType(type.toInt()), id), callback)
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun restoreUri(
    contentUri: Uri,
    callback: (Result<Boolean>) -> Unit,
  ) {
    val activity = activityBinding?.activity
    if (activity == null) {
      callback(Result.failure(FlutterError("NO_ACTIVITY", "Activity not available", null)))
      return
    }

    try {
      val pendingIntent = MediaStore.createTrashRequest(ctx.contentResolver, listOf(contentUri), false)
      pendingResult = callback
      activity.startIntentSenderForResult(
        pendingIntent.intentSender,
        trashRequestCode,
        null,
        0,
        0,
        0,
      )
    } catch (e: Exception) {
      pendingResult = null
      callback(
        Result.failure(
          FlutterError("TRASH_ERROR", "Error creating or starting trash request", e.toString())
        )
      )
    }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun isInTrash(id: Long): Boolean {
    val filesUri = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
    val args = Bundle().apply {
      putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "${MediaStore.Files.FileColumns._ID}=?")
      putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, arrayOf(id.toString()))
      putInt(MediaStore.QUERY_ARG_MATCH_TRASHED, MediaStore.MATCH_ONLY)
      putInt(ContentResolver.QUERY_ARG_LIMIT, 1)
    }
    return ctx.contentResolver.query(filesUri, arrayOf(MediaStore.Files.FileColumns._ID), args, null)
      ?.use { it.moveToFirst() } == true
  }

  private fun contentUriForType(type: Int): Uri =
    when (type) {
      // Same order as AssetType from Dart.
      1 -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
      2 -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
      3 -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
      else -> MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
    }

  /**
   * Removes the assets [ids] from the device (to its trash when [toTrash]) with one request of the system: it asks the
   * user once (not when the app may manage media) and removes them all, telling no progress. Their media type, which
   * the request needs, is read with one query for many of them (each asset alone took a query of its own: 2,000 kept
   * the user waiting some 20 s before the system asked). Then returns those no longer on the device (in its trash):
   * the system tells only that the user allowed it
   */
  @RequiresApi(Build.VERSION_CODES.R)
  fun removeAssets(ids: List<String>, toTrash: Boolean, callback: (Result<List<String>>) -> Unit) {
    val activity = activityBinding?.activity
    if (activity == null) {
      callback(Result.failure(FlutterError("NO_ACTIVITY", "Activity not available", null)))
      return
    }
    if (pendingRemoval != null) {
      callback(Result.failure(FlutterError("BUSY", "A removal is already waiting for the user", null)))
      return
    }
    try {
      val uris = mediaUris(ids)
      if (uris.isEmpty()) {
        callback(Result.success(ids))
        return
      }
      val request = if (toTrash) {
        MediaStore.createTrashRequest(ctx.contentResolver, uris, true)
      } else {
        MediaStore.createDeleteRequest(ctx.contentResolver, uris)
      }
      pendingRemoval = Removal(ids, toTrash, callback)
      activity.startIntentSenderForResult(request.intentSender, removeRequestCode, null, 0, 0, 0)
    } catch (e: Exception) {
      pendingRemoval = null
      callback(Result.failure(FlutterError("REMOVE_ERROR", "Error creating or starting the removal", e.toString())))
    }
  }

  /** The content URIs of the media [ids] still on the device (also those in its trash) */
  @RequiresApi(Build.VERSION_CODES.R)
  private fun mediaUris(ids: List<String>): List<Uri> {
    val uris = mutableListOf<Uri>()
    queryMedia(ids) { id, mediaType, _ ->
      val collection = when (mediaType) {
        MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        else -> MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
      }
      uris.add(ContentUris.withAppendedId(collection, id))
    }
    return uris
  }

  /** Of [ids], those no longer on the device, or in its trash when [toTrash] */
  @RequiresApi(Build.VERSION_CODES.R)
  private fun removed(ids: List<String>, toTrash: Boolean): List<String> {
    val kept = mutableSetOf<String>()
    queryMedia(ids) { id, _, isTrashed ->
      if (!(toTrash && isTrashed)) {
        kept.add(id.toString())
      }
    }
    return ids.filter { it !in kept }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun queryMedia(ids: List<String>, onRow: (id: Long, mediaType: Int, isTrashed: Boolean) -> Unit) {
    val filesUri = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
    val projection = arrayOf(
      MediaStore.Files.FileColumns._ID,
      MediaStore.Files.FileColumns.MEDIA_TYPE,
      MediaStore.MediaColumns.IS_TRASHED,
    )
    for (chunk in ids.mapNotNull { it.toLongOrNull() }.chunked(QUERY_CHUNK)) {
      val args = Bundle().apply {
        putString(
          ContentResolver.QUERY_ARG_SQL_SELECTION,
          "${MediaStore.Files.FileColumns._ID} IN (${chunk.joinToString(",") { "?" }})",
        )
        putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, chunk.map { it.toString() }.toTypedArray())
        putInt(MediaStore.QUERY_ARG_MATCH_TRASHED, MediaStore.MATCH_INCLUDE)
      }
      ctx.contentResolver.query(filesUri, projection, args, null)?.use { cursor ->
        while (cursor.moveToNext()) {
          onRow(cursor.getLong(0), cursor.getInt(1), cursor.getInt(2) == 1)
        }
      }
    }
  }

  fun onAttachedToActivity(binding: ActivityPluginBinding) {
    activityBinding = binding
    binding.addActivityResultListener(this)
  }

  fun onDetachedFromActivity() {
    failPending("ACTIVITY_DETACHED", "Activity detached before trash result")
    pendingRemoval?.let {
      pendingRemoval = null
      it.callback(Result.failure(FlutterError("ACTIVITY_DETACHED", "Activity detached before the removal ended", null)))
    }
    activityBinding?.removeActivityResultListener(this)
    activityBinding = null
  }

  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
    if (requestCode == trashRequestCode) {
      val callback = pendingResult
      pendingResult = null
      callback?.invoke(Result.success(resultCode == Activity.RESULT_OK))
      return true
    }
    if (requestCode == removeRequestCode && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val removal = pendingRemoval ?: return true
      pendingRemoval = null
      removal.callback(
        try {
          Result.success(removed(removal.ids, removal.toTrash))
        } catch (e: Exception) {
          Result.failure(FlutterError("REMOVE_ERROR", "Could not tell what was removed", e.toString()))
        }
      )
      return true
    }

    return false
  }

  private fun failPending(code: String, message: String) {
    val callback = pendingResult ?: return
    pendingResult = null
    callback(Result.failure(FlutterError(code, message, null)))
  }
}
