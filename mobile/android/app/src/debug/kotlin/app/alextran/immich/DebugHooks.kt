package app.alextran.immich

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Handler
import android.os.Looper
import android.os.Process
import androidx.core.content.ContextCompat
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Ways to make a debug build crash, to test that the next start records it in the app's log (CrashRecorder):
 *
 *   adb shell am broadcast -a app.alextran.immich.debug.CRASH --es kind java|native|anr|dart [-f 0x10000000]
 *
 * java: an uncaught exception on the main thread; native: SIGSEGV; anr: the main thread blocked in the receiver (a
 * foreground broadcast, -f 0x10000000, is an ANR after 10 seconds); dart: an uncaught error in Dart. Release builds
 * have none of this (src/release).
 */
object DebugHooks {
  private const val ACTION = "app.alextran.immich.debug.CRASH"
  private var receiver: BroadcastReceiver? = null

  fun attach(context: Context, flutterEngine: FlutterEngine) {
    val channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "immich/debug")
    val app = context.applicationContext
    receiver?.let { app.unregisterReceiver(it) }
    receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        when (intent.getStringExtra("kind")) {
          "java" -> Handler(Looper.getMainLooper()).post { throw IllegalStateException("Test of a Java crash") }
          "native" -> Process.sendSignal(Process.myPid(), 11)
          "anr" -> Thread.sleep(30_000)
          "dart" -> channel.invokeMethod("crash", null)
        }
      }
    }.also { ContextCompat.registerReceiver(app, it, IntentFilter(ACTION), ContextCompat.RECEIVER_EXPORTED) }
  }
}
