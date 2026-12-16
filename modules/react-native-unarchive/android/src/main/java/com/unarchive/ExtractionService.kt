package com.unarchive

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder

class ExtractionService : Service() {
  companion object {
    private const val CHANNEL = "descompresor-extraction"
    private const val NOTIFICATION = 8021
    @Volatile private var running = false
    @Volatile var expired = false

    private fun notification(context: Context, percent: Int?): Notification {
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(context, CHANNEL)
        else Notification.Builder(context)
      builder.setContentTitle("Descompresor")
        .setContentText(if (percent == null) "Preparando extracción…" else "Extracción en curso · $percent%")
        .setSmallIcon(android.R.drawable.stat_sys_download)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setProgress(100, percent ?: 0, percent == null)
      context.packageManager.getLaunchIntentForPackage(context.packageName)?.let { intent ->
        builder.setContentIntent(PendingIntent.getActivity(context, 0, intent,
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
      }
      return builder.build()
    }

    fun update(context: Context, percent: Int) {
      if (running) context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(context, percent))
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "Extracción de archivos", NotificationManager.IMPORTANCE_LOW))
    }
    startForeground(NOTIFICATION, notification(this, null))
    running = true
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    expired = true
    stopSelf(startId)
  }

  override fun onDestroy() {
    running = false
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null
}
