package app.alextran.immich.background

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import app.alextran.immich.MainActivity
import app.alextran.immich.R

/**
 * The state of the backup in the notification bar. One notification while a backup runs, whichever runs it: the
 * foreground work of [BackgroundWorker], the job of [UserUploadJobService], or the app while it is open (a plain
 * notification then). The user cannot dismiss it while the backup runs; on Android 14 and later the system lets the
 * user dismiss even such notifications, and it shows again with the next update. When the backup ends, another one
 * the user can dismiss tells how it ended.
 */
object BackupNotifications {
  const val CHANNEL_ID = "immich::background_worker::notif"

  /** The notification of a running backup, of the background work and of the job alike */
  const val RUNNING_ID = 100

  /** How the last backup ended */
  private const val ENDED_ID = 102

  /** The last notification of a running backup the app showed, for the job to start with */
  @Volatile
  var running: Notification? = null
    private set

  /** The process may have died with a running backup's plain notification shown: cleared once per process */
  @Volatile
  private var cleared = false

  private fun manager(ctx: Context): NotificationManager = ctx.getSystemService(NotificationManager::class.java)

  fun createChannel(ctx: Context) {
    manager(ctx).createNotificationChannel(
      NotificationChannel(
        CHANNEL_ID,
        ctx.getString(R.string.background_worker_notification_channel_name),
        NotificationManager.IMPORTANCE_LOW
      )
    )
  }

  private fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
    ctx,
    0,
    Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
  )

  /** A notification of a running backup: [max] 0 shows no bar, a negative one a bar that does not tell how far */
  fun buildRunning(ctx: Context, title: String, body: String, progress: Int = 0, max: Int = -1): Notification {
    val builder = NotificationCompat.Builder(ctx, CHANNEL_ID)
      .setSmallIcon(R.drawable.notification_icon)
      .setContentTitle(title)
      .setContentText(body)
      .setTicker(title)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setContentIntent(openApp(ctx))
      // shown at once also as the notification of foreground work (else delayed up to 10 s since Android 12)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    if (max != 0) {
      builder.setProgress(maxOf(max, 0), progress.coerceIn(0, maxOf(max, 0)), max < 0)
    }
    return builder.build()
  }

  fun showRunning(ctx: Context, notification: Notification) {
    createChannel(ctx)
    running = notification
    val manager = manager(ctx)
    manager.cancel(ENDED_ID)
    // the job's notification is updated through the job; that of the foreground work, as any other, by its id
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !UserUploadJobService.update(notification)) {
      manager.notify(RUNNING_ID, notification)
    }
  }

  fun showEnded(ctx: Context, title: String, body: String) {
    createChannel(ctx)
    dismissRunning(ctx)
    val notification = NotificationCompat.Builder(ctx, CHANNEL_ID)
      .setSmallIcon(R.drawable.notification_icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setOnlyAlertOnce(true)
      .setAutoCancel(true)
      .setContentIntent(openApp(ctx))
      .build()
    manager(ctx).notify(ENDED_ID, notification)
  }

  /**
   * Removes the plain notification of a running backup; those of the foreground work and of the job go when they
   * end, and a running backup that runs in them shows again with its next update
   */
  fun dismissRunning(ctx: Context) {
    running = null
    if (!BackgroundWorker.isRunning && !UserUploadJobService.isRunning) {
      manager(ctx).cancel(RUNNING_ID)
    }
  }

  /** Called as the app's engines start: a running backup's notification left by a process that died is removed */
  fun clearStale(ctx: Context) {
    if (!cleared) {
      cleared = true
      dismissRunning(ctx)
    }
  }
}

class BackupNotificationApiImpl(context: Context) : BackupNotificationApi {
  private val ctx: Context = context.applicationContext

  init {
    BackupNotifications.clearStale(ctx)
  }

  override fun showRunning(title: String, body: String, progress: Long, max: Long) {
    BackupNotifications.showRunning(
      ctx,
      BackupNotifications.buildRunning(ctx, title, body, progress.toInt(), max.toInt())
    )
  }

  override fun showEnded(title: String, body: String) = BackupNotifications.showEnded(ctx, title, body)

  override fun dismissRunning() = BackupNotifications.dismissRunning(ctx)
}
