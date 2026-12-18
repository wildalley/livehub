package app.livehub

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** 后台播放时的前台服务：保持进程存活并在通知栏显示正在播放的房间，可一键停止。 */
class PlaybackService : Service() {
  companion object {
    private const val CHANNEL = "playback"
    private const val NOTIFICATION_ID = 7
    private const val ACTION_STOP = "app.livehub.action.STOP_PLAYBACK"

    /** 通知栏“停止”由 Activity 处理（停止播放并通知页面）。 */
    var onStopRequest: (() -> Unit)? = null

    /** 只能在前台（离开应用的瞬间）调用；被系统拒绝时返回 false。 */
    fun start(context: Context, title: String, text: String): Boolean = runCatching {
      val intent = Intent(context, PlaybackService::class.java).putExtra("title", title).putExtra("text", text)
      ContextCompat.startForegroundService(context, intent)
    }.isSuccess

    fun stop(context: Context) {
      context.stopService(Intent(context, PlaybackService::class.java))
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      onStopRequest?.invoke()
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
      return START_NOT_STICKY
    }
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL, "后台播放", NotificationManager.IMPORTANCE_LOW).apply {
          setShowBadge(false)
        }
      )
    }
    val flagsImmutable = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val open = PendingIntent.getActivity(
      this, 0,
      Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
      flagsImmutable,
    )
    val stop = PendingIntent.getService(
      this, 1, Intent(this, PlaybackService::class.java).setAction(ACTION_STOP), flagsImmutable,
    )
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_live)
      .setContentTitle(intent?.getStringExtra("title")?.takeIf { it.isNotBlank() } ?: "LiveHub 正在后台播放")
      .setContentText(intent?.getStringExtra("text") ?: "")
      .setContentIntent(open)
      .addAction(0, "停止", stop)
      .setOngoing(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .build()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    return START_NOT_STICKY
  }
}
