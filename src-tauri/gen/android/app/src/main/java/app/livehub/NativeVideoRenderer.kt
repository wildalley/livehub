package app.livehub

import android.graphics.SurfaceTexture
import android.opengl.EGL14.*
import android.opengl.EGLConfig
import android.opengl.GLES11Ext.GL_TEXTURE_EXTERNAL_OES
import android.opengl.GLES30.*
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import android.view.TextureView
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.roundToInt

data class VideoLevels(val scale: String, val motion: String, val anime: Boolean) {
  val enabled get() = scale != "off" || motion != "off"

  companion object {
    fun parse(json: JSONObject) = VideoLevels(
      json.optString("scale").takeIf { it in listOf("auto", "1.25", "1.5", "2") } ?: "off",
      json.optString("motion").takeIf { it in listOf("eco", "standard", "fine") } ?: "off",
      json.optBoolean("anime")
    )
  }
}

/** Decoder -> external OES -> two RGB frames -> motion grid -> display.
 * All EGL operations and frame ownership stay on the render thread.
 */
class NativeVideoRenderer(
  private val view: TextureView,
  initial: VideoLevels,
  private val onInput: (Surface) -> Unit,
  private val onFailure: () -> Unit
) : TextureView.SurfaceTextureListener {
  private val thread = HandlerThread("LiveHub-GLES").apply { start() }
  private val handler = Handler(thread.looper)
  private val ui = Handler(view.context.mainLooper)
  @Volatile private var closed = false
  @Volatile private var failed = false
  @Volatile var stats: JSONObject? = null
    private set

  private var display = EGL_NO_DISPLAY
  private var context = EGL_NO_CONTEXT
  private var window = EGL_NO_SURFACE
  private var input: SurfaceTexture? = null
  private var surface: Surface? = null
  private var levels = initial
  private var w = 0
  private var h = 0
  private var vw = 0
  private var vh = 0
  private var ow = 0
  private var oh = 0
  private var mw = 0
  private var mh = 0
  private var copy = 0
  private var estimate = 0
  private var output = 0
  private var external = 0
  private val images = IntArray(4)
  private val fbos = IntArray(4)
  private val matrix = FloatArray(16)
  private var current = 0
  private var dirty = true
  private var previous = 0L
  private var interval = 0.0
  private var high = false
  private var lastArrival = 0L
  private var nextArrival = 0.0
  private var middleLocation = -1
  private var historyLocation = -1
  private var transformLocation = -1
  // Conservative pressure score, measured only during interpolation.
  private var pressure = 0
  private var reducedUntil = 0L
  private var directMiddle = 0
  private var pending = false
  private var inputs = 0
  private var generated = 0
  private var late = 0
  private var skipped = 0
  private var draws = 0
  private var sample = 0L
  private var fps = 0
  private var history = false
  private val realFrame = Runnable {
    if (pending) guarded {
      pending = false
      draw(false)
    }
  }

  init { view.surfaceTextureListener = this }

  fun configure(width: Int, height: Int, next: VideoLevels) {
    handler.post {
      if (w != width || h != height || levels != next) {
        w = width
        h = height
        levels = next
        dirty = true
      }
    }
  }

  override fun onSurfaceTextureAvailable(target: SurfaceTexture, width: Int, height: Int) {
    handler.post { guarded {
      vw = width
      vh = height
      initGl(target)
    } }
  }

  override fun onSurfaceTextureSizeChanged(target: SurfaceTexture, width: Int, height: Int) {
    handler.post {
      vw = width
      vh = height
      dirty = true
    }
  }

  override fun onSurfaceTextureUpdated(target: SurfaceTexture) = Unit

  override fun onSurfaceTextureDestroyed(target: SurfaceTexture): Boolean {
    if (!closed) onFailure()
    return true
  }

  private inline fun guarded(block: () -> Unit) {
    if (closed || failed) return
    try {
      block()
    } catch (e: RuntimeException) {
      failed = true
      Log.w("LiveHub-GLES", "Switching to direct video", e)
      ui.post { if (!closed) onFailure() }
    }
  }

  fun close() {
    if (closed) return
    closed = true
    view.surfaceTextureListener = null
    handler.post {
      handler.removeCallbacks(realFrame)
      input?.setOnFrameAvailableListener(null)
      surface?.release()
      input?.release()
      if (display != EGL_NO_DISPLAY) {
        eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT)
        if (window != EGL_NO_SURFACE) eglDestroySurface(display, window)
        if (context != EGL_NO_CONTEXT) eglDestroyContext(display, context)
        eglTerminate(display)
        eglReleaseThread()
      }
      thread.quitSafely()
    }
  }

  private fun program(resource: Int): Int {
    val program = glCreateProgram()
    fun add(type: Int, source: String) {
      val shader = glCreateShader(type)
      glShaderSource(shader, source)
      glCompileShader(shader)
      val ok = IntArray(1)
      glGetShaderiv(shader, GL_COMPILE_STATUS, ok, 0)
      check(ok[0] != 0) { glGetShaderInfoLog(shader) }
      glAttachShader(program, shader)
      glDeleteShader(shader)
    }
    add(GL_VERTEX_SHADER, """#version 300 es
      out vec2 uv;
      void main() {
        uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
        gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
      }""")
    add(GL_FRAGMENT_SHADER, view.resources.openRawResource(resource).bufferedReader().use { it.readText() })
    glLinkProgram(program)
    val ok = IntArray(1)
    glGetProgramiv(program, GL_LINK_STATUS, ok, 0)
    check(ok[0] != 0) { glGetProgramInfoLog(program) }
    glUseProgram(program)
    listOf("older", "newer", "motion", "decoder").forEachIndexed { unit, name ->
      glUniform1i(glGetUniformLocation(program, name), unit)
    }
    return program
  }

  private fun initGl(target: SurfaceTexture) {
    display = eglGetDisplay(EGL_DEFAULT_DISPLAY)
    check(eglInitialize(display, null, 0, null, 0))
    val attrs = intArrayOf(EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_RENDERABLE_TYPE, 0x40,
      EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE)
    val configs = arrayOfNulls<EGLConfig>(1)
    val count = IntArray(1)
    check(eglChooseConfig(display, attrs, 0, configs, 0, 1, count, 0) && count[0] > 0)
    context = eglCreateContext(display, configs[0], EGL_NO_CONTEXT, intArrayOf(EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE), 0)
    window = eglCreateWindowSurface(display, configs[0], target, intArrayOf(EGL_NONE), 0)
    check(eglMakeCurrent(display, window, window, context))
    copy = program(R.raw.native_copy)
    estimate = program(R.raw.native_estimate)
    output = program(R.raw.native_reconstruct)
    middleLocation = glGetUniformLocation(output, "middle")
    historyLocation = glGetUniformLocation(output, "history")
    transformLocation = glGetUniformLocation(copy, "transform")
    val ids = IntArray(1)
    glGenTextures(1, ids, 0)
    external = ids[0]
    glActiveTexture(GL_TEXTURE3)
    glBindTexture(GL_TEXTURE_EXTERNAL_OES, external)
    filtering(GL_TEXTURE_EXTERNAL_OES)
    val st = SurfaceTexture(external)
    input = st
    st.setOnFrameAvailableListener({ guarded { frame(it) } }, handler)
    val decoder = Surface(st)
    surface = decoder
    ui.post { if (!closed && !failed) onInput(decoder) }
  }

  private fun filtering(target: Int) {
    glTexParameteri(target, GL_TEXTURE_MIN_FILTER, GL_LINEAR)
    glTexParameteri(target, GL_TEXTURE_MAG_FILTER, GL_LINEAR)
    glTexParameteri(target, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE)
    glTexParameteri(target, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE)
  }

  private fun allocate() {
    val block = when (levels.motion) { "eco" -> 12; "fine" -> 6; else -> 8 }
    mw = ceil(w.toDouble() / block).toInt()
    mh = ceil(h.toDouble() / block).toInt()
    val scale = when (levels.scale) {
      "auto" -> minOf(vw.toDouble()/w, vh.toDouble()/h, 2.0)
      "off" -> 1.0
      else -> levels.scale.toDouble()
    }
    val ratio = minOf(scale, 3840.0/maxOf(w,h), 2160.0/minOf(w,h)).coerceAtLeast(1.0)
    ow = (w*ratio).roundToInt()
    oh = (h*ratio).roundToInt()
    glDeleteTextures(4, images, 0)
    glDeleteFramebuffers(4, fbos, 0)
    val count = if (intermediate()) 4 else 3
    glGenTextures(count, images, 0)
    glGenFramebuffers(count, fbos, 0)
    glActiveTexture(GL_TEXTURE0)
    for (i in 0 until count) {
      val width = when (i) { 2 -> mw; 3 -> ow; else -> w }
      val height = when (i) { 2 -> mh; 3 -> oh; else -> h }
      glBindTexture(GL_TEXTURE_2D, images[i])
      filtering(GL_TEXTURE_2D)
      glTexStorage2D(GL_TEXTURE_2D, 1, GL_RGBA8, width, height)
      glBindFramebuffer(GL_FRAMEBUFFER, fbos[i])
      glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, images[i], 0)
      check(glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE)
    }
    for (program in intArrayOf(estimate, output)) {
      glUseProgram(program)
      glUniform2f(glGetUniformLocation(program,"px"), 1f/w, 1f/h)
    }
    glUseProgram(estimate)
    glUniform1i(glGetUniformLocation(estimate,"rounds"), if (levels.motion == "eco") 3 else 4)
    glUseProgram(output)
    glUniform1i(glGetUniformLocation(output,"upscale"), if (ow > w) 1 else 0)
    glUniform1i(glGetUniformLocation(output,"anime"), if (levels.anime) 1 else 0)
    check(glGetError() == GL_NO_ERROR)
    previous = 0
    nextArrival = 0.0
    high = false
    interval = 0.0
    pressure = 0
    reducedUntil = 0L
    directMiddle = 0
    inputs = 0
    late = 0
    skipped = 0
    generated = 0
    draws = 0
    fps = 0
    sample = SystemClock.elapsedRealtime()
    dirty = false
  }

  private fun intermediate() = ow > w && (ow != vw || oh != vh)

  private fun pass(program: Int, fbo: Int, width: Int, height: Int) {
    glBindFramebuffer(GL_FRAMEBUFFER, fbo)
    glViewport(0, 0, width, height)
    glUseProgram(program)
    glDrawArrays(GL_TRIANGLES, 0, 3)
  }

  private fun frame(st: SurfaceTexture) {
    val start = SystemClock.uptimeMillis()
    glActiveTexture(GL_TEXTURE3)
    st.updateTexImage()
    val stamp = st.timestamp
    if (w <= 0 || h <= 0 || vw <= 0 || vh <= 0 || (stamp != 0L && previous == stamp)) return
    if (pending) {
      handler.removeCallbacks(realFrame)
      pending = false
      late++
      pressure = minOf(12, pressure + 5)
      draw(false)
    }
    if (dirty) allocate()
    val dt = (stamp - previous) / 1e6
    // SurfaceTexture 时间戳会受显示刷新周期量化。以平滑周期判断源帧率，
    // 单个短间隔不切换模式；断流、倒序和长间隔不跨帧合成。
    val arrival = start - lastArrival
    history = previous != 0L && dt in 6.0..64.0 && arrival in 1L..70L
    previous = stamp
    lastArrival = start
    if (history) {
      interval = if (interval == 0.0) dt else interval + (dt - interval) * .12
      high = interval < (if (high) 24.0 else 22.0)
    } else if (arrival > 100 || dt < 0) {
      interval = 0.0
      high = false
    }
    val interpolate = levels.motion != "off" && history && !high && interval <= 46.0
    // 预计下一源帧到达时间，吸收回调抖动。限制相位修正，给原帧预留提交时间。
    val drift = (nextArrival - start).coerceIn(-4.0, 4.0)
    val anchor = start + if (history && nextArrival > 0) drift * .65 else 0.0
    nextArrival = anchor + interval
    if (!interpolate && levels.motion != "off" && inputs > 0 && !high) skipped++
    inputs++
    current = 1 - current
    st.getTransformMatrix(matrix)
    glUseProgram(copy)
    glUniformMatrix4fv(transformLocation, 1, false, matrix, 0)
    pass(copy, fbos[current], w, h)
    for (unit in 0..2) {
      glActiveTexture(GL_TEXTURE0 + unit)
      glBindTexture(GL_TEXTURE_2D, images[when (unit) { 0 -> 1-current; 1 -> current; else -> 2 }])
    }
    if (history && (ow > w || interpolate)) pass(estimate, fbos[2], mw, mh)
    if (pressure >= 8) {
      reducedUntil = start + 4000
      pressure = 0
    }
    draw(interpolate)
    if (interpolate) {
      // Include swap backpressure, not just CPU shader submission time.
      val work = SystemClock.uptimeMillis() - start
      pressure = if (work > interval * .42) minOf(12, pressure + 3) else maxOf(0, pressure - 1)
      pending = true
      val lead = if (start < reducedUntil || work > interval * .3) 2.5 else 1.0
      handler.postAtTime(realFrame, start + (anchor - start + interval * .5 - lead).roundToInt())
    }
  }

  private fun draw(middle: Boolean) {
    glUseProgram(output)
    glUniform1i(middleLocation, if (middle) 1 else 0)
    glUniform1i(historyLocation, if (history) 1 else 0)
    // Keep full SR for every original. Under load synthesize directly at display
    // resolution, avoiding an oversized intermediate and its extra blit.
    val direct = middle && intermediate() && ow > vw && oh > vh &&
      (SystemClock.uptimeMillis() < reducedUntil || ow.toLong() * oh >= vw.toLong() * vh * 4)
    if (direct) directMiddle++
    if (intermediate() && !direct) {
      pass(output, fbos[3], ow, oh)
      glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0)
      glBlitFramebuffer(0,0,ow,oh,0,0,vw,vh,GL_COLOR_BUFFER_BIT,GL_LINEAR)
    } else {
      pass(output, 0, vw, vh)
    }
    if (draws == 0) check(glGetError() == GL_NO_ERROR)
    check(eglSwapBuffers(display, window))
    if (middle) generated++
    draws++
    val now = SystemClock.elapsedRealtime()
    if (now - sample >= 1000 || stats == null) {
      if (now - sample >= 1000) {
        fps = (draws * 1000.0 / (now - sample)).roundToInt()
        sample = now
        draws = 0
      }
      stats = JSONObject().put("scale",levels.scale).put("motion",levels.motion)
        .put("width",ow).put("height",oh).put("fps",fps).put("inputs",inputs)
        .put("generated",generated).put("late",late).put("skipped",skipped).put("high",high).put("directMiddle",directMiddle)
    }
  }
}
