package app.livehub

import android.Manifest
import android.app.PictureInPictureParams
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Rational
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var chat: DouyinChat? = null
  private var playback: AndroidPlayback? = null
  private var previousOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
  private var previousBarsBehavior = 0
  private lateinit var fullscreenBack: OnBackPressedCallback
  private var pageView: WebView? = null

  // 页面同步过来的播放状态与开关（后台播放 / 小窗默认都关闭）
  private var playing = false
  private var bgPlay = false
  private var pipPref = false
  private var roomTitle = ""
  private var roomText = ""
  private var ratio = Rational(16, 9)
  private var inBackground = false

  private val pipSupported: Boolean
    get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)

  private fun dispatch(name: String, detail: JSONObject) {
    pageView?.evaluateJavascript("window.dispatchEvent(new CustomEvent('$name',{detail:$detail}))", null)
  }

  /** 页面每次播放状态或开关变化时同步一次。 */
  private fun applyAppState(data: JSONObject) {
    playing = data.optBoolean("playing")
    bgPlay = data.optBoolean("bgPlay")
    pipPref = data.optBoolean("pip")
    roomTitle = data.optString("title").take(120)
    roomText = data.optString("text").take(120)
    val w = data.optDouble("ratio", 16.0 / 9.0)
    // 系统只接受 1:2.39 到 2.39:1 之间的小窗比例
    val clamped = if (w.isFinite() && w > 0) w.coerceIn(1 / 2.39 + 0.001, 2.39 - 0.001) else 16.0 / 9.0
    ratio = Rational((clamped * 1000).toInt(), 1000)
    updatePipParams()
    dispatch("livehub-app-caps", JSONObject().put("pip", pipSupported))
  }

  private fun pipParams(): PictureInPictureParams? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
    val builder = PictureInPictureParams.Builder().setAspectRatio(ratio)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setAutoEnterEnabled(pipPref && playing).setSeamlessResizeEnabled(false)
    }
    return builder.build()
  }

  private fun updatePipParams() {
    if (!pipSupported) return
    runCatching { pipParams()?.let { setPictureInPictureParams(it) } }
  }

  private fun enterPip() {
    if (!pipSupported || !playing) return
    runCatching { pipParams()?.let { enterPictureInPictureMode(it) } }
  }

  private fun requestNotifyPermission() {
    if (Build.VERSION.SDK_INT < 33) return
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED) return
    ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 41)
  }

  private fun updateMessage(text: String) {
    dispatch("livehub-update", JSONObject().put("message", text))
  }

  private val installPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
      updateMessage("尚未允许 LiveHub 安装应用。可再次点击安装并授权。")
    } else {
      installUpdate()
    }
  }

  // 只接受 Rust 更新器写入私有缓存的固定文件，页面不能指定地址或安装包路径。
  @Suppress("DEPRECATION")
  private fun verifyUpdate(apk: File) {
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
      else PackageManager.GET_SIGNATURES
    fun signers(info: PackageInfo) = if (Build.VERSION.SDK_INT >= 28)
      info.signingInfo?.apkContentsSigners?.toSet() else info.signatures?.toSet()
    val installed = packageManager.getPackageInfo(packageName, flags)
    val update = packageManager.getPackageArchiveInfo(apk.absolutePath, flags)
      ?: error("无法读取更新包，请重新检查更新并下载。")
    check(update.packageName == packageName &&
      PackageInfoCompat.getLongVersionCode(update) > PackageInfoCompat.getLongVersionCode(installed)) {
      "更新包与当前应用不匹配或版本过低。"
    }
    val installedSigners = signers(installed)
    check(!installedSigners.isNullOrEmpty() && installedSigners == signers(update)) { "安装包签名与当前应用不一致。" }
  }

  private fun installUpdate() {
    lifecycleScope.launch {
      try {
        val apk = File(cacheDir, "livehub-update.apk")
        withContext(Dispatchers.IO) { verifyUpdate(apk) }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
          updateMessage("请在系统设置中允许 LiveHub 安装应用，然后返回继续安装。")
          installPermission.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
          return@launch
        }
        val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", apk)
        startActivity(Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, "application/vnd.android.package-archive")
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        })
        updateMessage("请在系统安装器中确认更新。如已取消，可再次点击安装。")
      } catch (e: Exception) {
        updateMessage("无法安装更新：" + (e.message ?: "请检查系统安装权限。"))
      }
    }
  }

  /** 离开应用：开着后台播放且正在播放时转为纯音频并启动前台服务，否则照旧停止原生播放。 */
  private fun goBackground() {
    if (inBackground || isChangingConfigurations) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode) return
    inBackground = true
    chat?.stop()
    if (bgPlay && playing && PlaybackService.start(this, roomTitle, roomText)) {
      playback?.setBackground(true)
    } else {
      playback?.stop()
    }
  }

  private fun goForeground() {
    if (!inBackground) return
    inBackground = false
    PlaybackService.stop(this)
    playback?.setBackground(false)
  }

  // 多设备配对扫码（ZXing，无需 Google Play 服务）；取消扫码时不回传任何内容。
  private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
    val text = result.contents ?: return@registerForActivityResult
    val detail = JSONObject().put("text", text).toString()
    pageView?.evaluateJavascript(
      "window.dispatchEvent(new CustomEvent('livehub-scan',{detail:$detail}))", null
    )
  }

  private fun startScan() {
    val options = ScanOptions()
      .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
      .setPrompt("扫描另一台设备上的 LiveHub 配对二维码")
      .setBeepEnabled(false)
      .setOrientationLocked(false)
    scanLauncher.launch(options)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    pageView = webView
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return

    chat = DouyinChat(webView)
    playback = AndroidPlayback(webView).also { player ->
      // 后台播放时原生播放器出错释放：收起通知，回到前台由页面重新起播
      player.onStopped = { if (inBackground) PlaybackService.stop(this) }
    }
    PlaybackService.onStopRequest = {
      runOnUiThread {
        playback?.stop()
        dispatch("livehub-bg-stop", JSONObject())
      }
    }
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
            "scanQr" -> startScan()
            "installUpdate" -> installUpdate()
            "appState" -> applyAppState(data)
            "enterPip" -> enterPip()
            "requestNotify" -> requestNotifyPermission()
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

  // 在 onPause 里启动前台服务：此时 Activity 仍在前台，Android 12+ 允许启动
  override fun onPause() {
    super.onPause()
    if (isFinishing) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode) return
    if (bgPlay && playing) goBackground()
  }

  override fun onStop() {
    goBackground()
    super.onStop()
  }

  override fun onResume() {
    super.onResume()
    goForeground()
  }

  override fun onStart() {
    super.onStart()
    goForeground()
  }

  // Android 8–11 没有自动进入小窗，按 Home 时手动进入
  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && pipPref && playing) enterPip()
  }

  override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    // 小窗被划走或点了关闭：Activity 停在 CREATED，页面据此停止播放
    val closed = !isInPictureInPictureMode && lifecycle.currentState == Lifecycle.State.CREATED
    dispatch("livehub-pip", JSONObject().put("active", isInPictureInPictureMode).put("closed", closed))
    if (closed) {
      playing = false
      playback?.stop()
      chat?.stop()
    }
  }

  override fun onDestroy() {
    PlaybackService.onStopRequest = null
    PlaybackService.stop(this)
    chat?.stop()
    playback?.stop()
    playback = null
    pageView = null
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
