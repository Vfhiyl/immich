package app.alextran.immich

import android.content.Context
import io.flutter.embedding.engine.FlutterEngine

/** Nothing outside debug builds (see src/debug) */
object DebugHooks {
  @Suppress("UNUSED_PARAMETER")
  fun attach(context: Context, flutterEngine: FlutterEngine) {}
}
