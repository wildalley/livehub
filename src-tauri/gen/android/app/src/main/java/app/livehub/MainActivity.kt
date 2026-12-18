package app.livehub

import android.content.pm.ActivityInfo
import android.net.Uri
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

class MainActivity : TauriActivity() {
  private var chat: DouyinChat? = null
  private var playback: AndroidPlayback? = null
  private var previousOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
  private var previousBarsBehavior = 0
  private lateinit var fullscreenBack: OnBackPressedCallback

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return

    chat = DouyinChat(webView)
    playback = AndroidPlayback(webView)
    fullscreenBack = object : OnBackPressedCallback(false) {
      override fun handleOnBackPressed() {
        setFullscreen(false)
        webView.evaluateJavascript("window.dispatchEvent(new Event('livehub-exit-fullscreen'))", null)
      }
    }
    onBackPressedDispatcher.addCallback(this, fullscreenBack)

    // 本地服务端口由 Rust 动态分配，只接受当前本地主页面的消息。
    WebViewCompat.addWebMessageListener(webView, "LiveHubFullscreen", setOf("*")) {
      view, message, origin, mainFrame, _ ->
      if (!mainFrame || origin.scheme != "http" || origin.host != "127.0.0.1") return@addWebMessageListener
      val page = Uri.parse(view.url ?: return@addWebMessageListener)
      if (page.scheme != origin.scheme || page.authority != origin.authority || page.path != "/") {
        return@addWebMessageListener
      }
      val command = message.data ?: return@addWebMessageListener
      if (command.startsWith("{")) {
        val data = runCatching { org.json.JSONObject(command) }.getOrNull()
        if (data != null) {
          when (data.optString("action")) {
            "chatStart", "chatStop" -> chat?.command(data)
            else -> playback?.command(data, origin)
          }
        }
      }
      when (command) {
        "enter" -> setFullscreen(true)
        "exit" -> setFullscreen(false)
      }
    }
  }

  override fun onStop() {
    chat?.stop()
    playback?.stop()
    super.onStop()
  }

  override fun onDestroy() {
    chat?.stop()
    playback?.stop()
    playback = null
    super.onDestroy()
  }

  private fun setFullscreen(active: Boolean) {
    if (fullscreenBack.isEnabled == active) return
    fullscreenBack.isEnabled = active
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    if (active) {
      previousOrientation = requestedOrientation
      previousBarsBehavior = controller.systemBarsBehavior
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.systemBars())
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    } else {
      controller.show(WindowInsetsCompat.Type.systemBars())
      controller.systemBarsBehavior = previousBarsBehavior
      requestedOrientation = previousOrientation
    }
  }
}
