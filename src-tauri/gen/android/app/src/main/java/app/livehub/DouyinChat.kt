package app.livehub

import android.webkit.*
import org.json.JSONObject

/** Read only public chat rows. This WebView has no app bridge and must not play a second stream. */
class DouyinChat(private val app: WebView) {
  private var page: WebView? = null
  private var session = 0
  private val home = "https://live.douyin.com/"

  fun stop() {
    app.removeCallbacks(poll)
    page?.stopLoading()
    page?.destroy()
    page = null
  }

  fun command(data: JSONObject) {
    val id = data.optInt("id")
    if (data.optString("action") == "chatStop") {
      if (id == session) stop()
      return
    }
    val room = data.optString("room")
    if (!room.matches(Regex("[0-9]{1,20}"))) return
    stop()
    session = id
    val view = WebView(app.context)
    page = view
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      blockNetworkImage = true
      allowFileAccess = false
      allowContentAccess = false
      mediaPlaybackRequiresUserGesture = true
      userAgentString = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
    }
    view.setInitialScale(100)
    view.layout(0, 0, 1280, 600)
    view.webViewClient = object : WebViewClient() {
      @Volatile private var warming = true
      override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) = true
      override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? {
        val u = r.url
        val host = u.host.orEmpty()
        val path = u.path.orEmpty()
        if (u.scheme != "https" || host == "localhost" || host == "127.0.0.1" ||
            host.startsWith("pull-") || path.endsWith(".flv") || path.endsWith(".m3u8") ||
            path.endsWith(".mp4") || path.endsWith(".ts") || path.endsWith(".woff2")) {
          return WebResourceResponse("text/plain", "UTF-8", null)
        }
        return null
      }
      override fun onPageFinished(v: WebView, url: String) {
        if (page === v && warming && url == home) {
          warming = false
          v.loadUrl(home + room)
        }
      }
    }
    view.loadUrl(home)
    app.postDelayed(poll, 1000)
  }

  private val poll = object : Runnable {
    override fun run() {
      val v = page ?: return
      v.evaluateJavascript(READ) { raw ->
        if (page !== v) return@evaluateJavascript
        val result = if (raw == "null") null else runCatching { JSONObject(raw) }.getOrNull()
        val rows = result?.optJSONArray("rows")
        if (rows != null && rows.length() in 1..50 && raw.length < 64000 && app.url?.startsWith("http://127.0.0.1:") == true) {
          val event = JSONObject().put("id", session).put("rows", rows)
          app.evaluateJavascript("window.dispatchEvent(new CustomEvent('livehub-chat',{detail:$event}))", null)
        }
        app.postDelayed(this, 650)
      }
    }
  }

  companion object {
    private const val READ = """(function(){
      if(location.hostname!=='live.douyin.com'||!document.body)return null;
      if(!window.liveHubFeed){
        const pending=[],seen=new WeakMap();
        const selector='.webcast-chatroom___item-wrapper,[data-e2e="chatroom-chat"]';
        function read(el){
          const s=el.textContent.trim();
          if(!s||seen.get(el)===s)return;
          seen.set(el,s);
          // 仅根据平台结构识别，普通聊天中自报金额、写“送出”不作为付费凭证。
          const paid=el.closest('[data-e2e="paid-chat"],[data-e2e="super-chat"],[class*="webcast-chatroom___paid"]');
          const gift=el.closest('[data-e2e="chatroom-gift"],[class*="webcast-chatroom___gift"]')||
            el.querySelector('[class*="webcast-chatroom___gift"]');
          let i=s.search(/[：:]/);
          if(i<0 && gift)i=s.indexOf('送出');
          if(i<1||i>70)return;
          const text=s.slice(i).replace(/^[：:]/,'').trim().slice(0,300);
          if(!text)return;
          if(pending.length===50)pending.shift();
          pending.push([s.slice(0,i),text,paid?'paid':gift?'gift':'',el.dataset.msgId||'']);
        }
        const root=document.querySelector('.webcast-chatroom') || document.querySelector(selector)?.parentElement?.parentElement;
        if(!root)return null;
        root.querySelectorAll(selector).forEach(read);
        new MutationObserver(changes=>{
          for(const change of changes){
            const parent=(change.target.nodeType===1?change.target:change.target.parentElement)?.closest(selector);
            if(parent)read(parent);
            for(const node of change.addedNodes){
              if(node.nodeType!==1)continue;
              if(node.matches(selector))read(node);
              else node.querySelectorAll(selector).forEach(read);
            }
          }
        }).observe(root,{childList:true,subtree:true,characterData:true});
        window.liveHubFeed={root,pending};
      }
      const feed=window.liveHubFeed;
      if(!feed.root.isConnected)delete window.liveHubFeed;
      return feed.pending.length?{rows:feed.pending.splice(0)}:null;
    })()"""
  }
}
