package app.livehub

import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.view.Gravity
import android.view.TextureView
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.DefaultLoadControl
import org.json.JSONObject

/** Inline and fullscreen video below the transparent WebView. The WebView owns controls and chat. */
class AndroidPlayback(private val web: WebView) {
  private var player: ExoPlayer? = null
  private val prefs = web.context.getSharedPreferences("video", Context.MODE_PRIVATE)
  private var container: FrameLayout? = null
  private var layer: FrameLayout? = null
  private var direct: TextureView? = null
  private var enhanced: TextureView? = null
  private var renderer: NativeVideoRenderer? = null
  private var levels = VideoLevels("off", "off", false)
  private var gpuError = false
  private var samples = 0
  private var session = 0
  private var firstFrame = false
  private var visible = false
  private var volume = 0f
  private var lastPosition = -1L
  private var startupLimit = 5000L
  private var winner = -1
  private var startedAt = 0L
  private var stalled = 0

  private fun report(status: String) {
    val p = player
    val detail = JSONObject().put("id", session).put("status", status)
      .put("width", p?.videoSize?.width ?: 0).put("height", p?.videoSize?.height ?: 0)
      .put("winner", winner)
      .put("elapsed", android.os.SystemClock.elapsedRealtime() - startedAt)
      .put("buffer", p?.totalBufferedDuration ?: 0)
      .put("gpu", renderer?.stats).put("gpuError", gpuError)
      .put("audioHz", p?.audioFormat?.sampleRate ?: 0)
      .put("shown", p?.videoDecoderCounters?.renderedOutputBufferCount ?: 0)
      .put("dropped", p?.videoDecoderCounters?.droppedBufferCount ?: 0)
    if (status == "ready" || status == "fallback" || (status == "stats" && samples++ % 5 == 0)) {
      android.util.Log.i("LiveHub-GLES", detail.toString())
    }
    web.evaluateJavascript("window.dispatchEvent(new CustomEvent('livehub-media',{detail:$detail}))", null)
  }

  private val tick = object : Runnable {
    override fun run() {
      val p = player ?: return
      // 视频首帧可能早于音频。确认音频解码器确实提交了样本后再接管。
      if (!visible && firstFrame && (p.audioDecoderCounters?.renderedOutputBufferCount ?: 0) > 0) {
        visible = true
        report("ready")
      }
      if (!visible) {
        val elapsed = android.os.SystemClock.elapsedRealtime() - startedAt
        val incomplete = p.totalBufferedDuration == 0L || (firstFrame && p.audioFormat == null)
        if ((elapsed >= startupLimit && incomplete) || elapsed >= 9000) fail()
        else web.postDelayed(this, 100)
        return
      }
      val pos = p.currentPosition
      stalled = if (pos == lastPosition) stalled + 1 else 0
      lastPosition = pos
      if (stalled >= 9) { fail(); return }
      if (visible) report("stats")
      web.postDelayed(this, 1000)
    }
  }

  /** 是否有原生播放会话（后台播放据此决定是否保活）。 */
  val active: Boolean get() = player != null

  /** 播放器被释放时回调（后台播放中出错时用于收起通知）。 */
  var onStopped: (() -> Unit)? = null

  /** 后台播放：只保留音频，关闭视频解码和画质增强；回到前台后恢复。 */
  fun setBackground(on: Boolean) {
    val p = player ?: return
    if (on) restoreDirect()
    p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
      .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, on)
      .build()
    p.setWakeMode(if (on) C.WAKE_MODE_NETWORK else C.WAKE_MODE_NONE)
    if (!on && visible) applyLevels()
  }

  fun stop() {
    web.removeCallbacks(tick)
    val p = player
    player = null
    if (p != null) onStopped?.invoke()
    p?.release()
    releaseRenderer()
    direct = null
    gpuError = false
    container?.let { (it.parent as? ViewGroup)?.removeView(it) }
    container = null
    layer = null
    firstFrame = false
    visible = false
    stalled = 0
    lastPosition = -1L
  }

  fun fail() {
    report("fallback")
    stop()
  }

  fun command(data: JSONObject, origin: Uri) {
    when (data.optString("action")) {
      "saveLevels" -> {
        val saved = data.optJSONObject("saved") ?: return
        val level = VideoLevels.parse(saved)
        val profile = saved.optString("profile")
        if (profile !in listOf("low", "balanced", "quality", "smooth", "anime", "ultra")) return
        prefs.edit().putString("profile", profile).putString("scale", level.scale)
          .putString("motion", level.motion).apply()
        return
      }
      "readLevels" -> {
        val saved = JSONObject()
        for (key in listOf("profile", "scale", "motion")) saved.put(key, prefs.getString(key, null))
        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('livehub-levels',{detail:$saved}))", null)
        return
      }
    }
    val id = data.optInt("id")
    if (data.optString("action") == "play") {
      stop()
      session = id
      val uri = Uri.parse(data.optString("url"))
      if (uri.scheme != origin.scheme || uri.authority != origin.authority || uri.path != "/stream") {
        fail()
        return
      }
      volume = data.optDouble("volume", 0.0).toFloat().coerceIn(0f, 1f)
      runCatching { play(uri, data.optString("kind") == "hls", data) }.onFailure { fail() }
      return
    }
    if (id != session) return
    when (data.optString("action")) {
      "stop" -> stop()
      "rect" -> position(data)
      "levels" -> if (visible) {
        levels = VideoLevels.parse(data.optJSONObject("levels") ?: return)
        gpuError = false
        applyLevels()
      }
      "volume" -> {
        volume = data.optDouble("volume", 0.0).toFloat().coerceIn(0f, 1f)
        if (visible) player?.volume = volume
      }
    }
  }

  private fun releaseRenderer() {
    renderer?.close()
    renderer = null
    enhanced?.let { layer?.removeView(it) }
    enhanced = null
  }

  private fun restoreDirect() {
    val p = player ?: return
    direct?.let { p.setVideoTextureView(it) }
    releaseRenderer()
  }

  private fun applyLevels() {
    val p = player ?: return
    val texture = direct ?: return
    val box = layer ?: return
    if (!levels.enabled) {
      if (renderer != null) restoreDirect()
      return
    }
    if (renderer == null) {
      val target = TextureView(web.context)
      enhanced = target
      target.isOpaque = false
      val gpu = NativeVideoRenderer(target, levels, { surface ->
        if (player === p && enhanced === target) p.setVideoSurface(surface)
      }, {
        if (player === p && enhanced === target) {
          gpuError = true
          restoreDirect()
        }
      })
      renderer = gpu
      val lp = texture.layoutParams
      box.addView(target, FrameLayout.LayoutParams(lp.width, lp.height, Gravity.CENTER))
    }
    renderer?.configure(p.videoSize.width, p.videoSize.height, levels)
  }

  // The WebView and container are siblings. Move the stage without resizing its
  // decoder textures on scroll. Alpha keeps the surface alive on other tabs.
  private fun position(data: JSONObject) {
    val box = layer ?: return
    val rect = data.optJSONObject("rect") ?: return
    box.alpha = if (rect.optBoolean("visible")) 1f else 0f
    val factor = web.width.toFloat() / rect.optInt("viewport", 1).coerceAtLeast(1)
    val w = (rect.optDouble("width", 0.0) * factor).toInt().coerceIn(1, web.width.coerceAtLeast(1))
    val h = (rect.optDouble("height", 0.0) * factor).toInt().coerceIn(1, web.height.coerceAtLeast(1))
    box.translationX = web.x + rect.optInt("x") * factor
    box.translationY = web.y + rect.optInt("y") * factor
    if (box.layoutParams.width != w || box.layoutParams.height != h) {
      box.layoutParams = FrameLayout.LayoutParams(w, h, Gravity.TOP or Gravity.LEFT)
    }
  }

  private fun play(uri: Uri, hls: Boolean, data: JSONObject) {
    val parent = web.parent as ViewGroup
    val box = FrameLayout(web.context)
    layer = box
    box.setBackgroundColor(Color.BLACK)
    val texture = TextureView(web.context)
    direct = texture
    box.addView(texture, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
    val host = FrameLayout(web.context)
    container = host
    host.addView(box, FrameLayout.LayoutParams(-1, -1))
    parent.addView(host, parent.indexOfChild(web), ViewGroup.LayoutParams(-1, -1))
    position(data)
    web.setBackgroundColor(Color.TRANSPARENT)
    // 直播源可能只预送一个短 GOP，起播及再缓冲无需等满数秒。
    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(6000, 18000, 850, 1500)
      .build()
    winner = -1
    val builder = ExoPlayer.Builder(web.context).setLoadControl(loadControl)
    if (uri.getQueryParameter("bili_alt1") != null) {
      val owner = session
      val factory = DefaultHttpDataSource.Factory().setTransferListener(object : TransferListener {
        override fun onTransferInitializing(source: DataSource, spec: DataSpec, network: Boolean) = Unit
        override fun onBytesTransferred(source: DataSource, spec: DataSpec, network: Boolean, bytes: Int) = Unit
        override fun onTransferEnd(source: DataSource, spec: DataSpec, network: Boolean) = Unit
        override fun onTransferStart(source: DataSource, spec: DataSpec, network: Boolean) {
          val index = source.responseHeaders.entries.firstOrNull { it.key.equals("x-livehub-line", true) }
            ?.value?.firstOrNull()?.toIntOrNull() ?: return
          web.post { if (owner == session) winner = index }
        }
      })
      builder.setMediaSourceFactory(DefaultMediaSourceFactory(factory))
    }
    val p = builder.build()
    player = p
    fun fit(size: VideoSize) {
      if (size.width <= 0 || size.height <= 0 || box.width == 0 || box.height == 0) return
      val ratio = size.width * size.pixelWidthHeightRatio / size.height
      val w = minOf(box.width, (box.height * ratio).toInt())
      texture.layoutParams = FrameLayout.LayoutParams(w, (w / ratio).toInt(), Gravity.CENTER)
      enhanced?.layoutParams = FrameLayout.LayoutParams(w, (w / ratio).toInt(), Gravity.CENTER)
      renderer?.configure(size.width, size.height, levels)
    }
    box.addOnLayoutChangeListener { _, l, t, r, b, ol, ot, oright, ob ->
      if (p === player && (r-l != oright-ol || b-t != ob-ot)) fit(p.videoSize)
    }
    p.addListener(object : Player.Listener {
      override fun onVideoSizeChanged(size: VideoSize) { if (p === player) fit(size) }
      override fun onRenderedFirstFrame() {
        if (p === player) firstFrame = true
      }
      override fun onPlayerError(error: PlaybackException) { if (p === player) {
          android.util.Log.w("LiveHub-GLES", "Playback error ${error.errorCode}")
          fail()
        } }
      override fun onPlaybackStateChanged(state: Int) {
        if (p === player && state == Player.STATE_ENDED) fail()
      }
    })
    p.volume = 0f
    p.setVideoTextureView(texture)
    val source = if (hls) uri else uri.buildUpon().appendQueryParameter("native_flv", "1").build()
    val item = MediaItem.Builder().setUri(source)
    if (hls) item.setMimeType("application/x-mpegURL")
    p.setMediaItem(item.build())
    p.prepare()
    startupLimit = if (data.optBoolean("fastFailover")) 2000L else 5000L
    startedAt = android.os.SystemClock.elapsedRealtime()
    p.play()
    web.postDelayed(tick, 100)
  }
}
