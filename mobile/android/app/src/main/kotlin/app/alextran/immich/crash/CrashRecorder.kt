package app.alextran.immich.crash

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Process
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.edit
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

private const val FOLDER = "crash-reports"
private const val PREFS = "immich.crash_reports"
private const val PREFS_LAST_EXIT = "last_exit_timestamp"
private const val MAX_DETAILS = 64 * 1024
// exits older than this are not reported when none was reported before (e.g. the first run of this version)
private const val FIRST_LOOK_BACK_MS = 30L * 24 * 60 * 60 * 1000
// a Java crash and the exit of its process: the exception is written just before the process dies
private const val JAVA_EXIT_BEFORE_MS = 60_000L
private const val JAVA_EXIT_AFTER_MS = 5_000L

/**
 * How earlier runs of the app ended badly, for the app's log (which keeps only what Dart logs): uncaught Java
 * exceptions, written by a handler as the process dies; native crashes, ANRs and kills by the system, which Android
 * records (ApplicationExitInfo, Android 11+), with the tombstone of a native crash (Android 12+) and the threads of an
 * ANR. Android records no stack of a Java crash, hence the handler; a Java crash it records is matched to the file of
 * the handler by its process and time, and reported once.
 */
object CrashRecorder {
  /** Records the uncaught Java exceptions of this process, then lets them end it as before */
  fun install(context: Context) {
    val folder = File(context.filesDir, FOLDER)
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        folder.mkdirs()
        val now = System.currentTimeMillis()
        val stack = StringWriter().also { error.printStackTrace(PrintWriter(it)) }.toString()
        File(folder, "java-$now-${Process.myPid()}.txt")
          .writeText("$now\n${Process.myPid()}\n${thread.name}\n${stack.take(MAX_DETAILS)}")
      } catch (_: Throwable) {
        // the process dies anyway
      }
      previous?.uncaughtException(thread, error)
    }
  }

  /** The reports since this was last called, the oldest first; each is reported once */
  fun takeReports(context: Context): List<CrashReport> {
    val javaCrashes = readJavaCrashes(File(context.filesDir, FOLDER))
    val reports = mutableListOf<CrashReport>()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      reports += readExits(context, javaCrashes)
    }
    // those Android did not record (before Android 11, or not matched)
    reports += javaCrashes.filter { !it.matched }.map { it.toReport() }
    javaCrashes.forEach { it.file.delete() }
    return reports.sortedBy { it.timestamp }
  }

  private class JavaCrash(val file: File, val timestamp: Long, val pid: Int, val thread: String, val stack: String) {
    var matched = false

    fun toReport() = CrashReport(
      kind = "java",
      timestamp = timestamp,
      title = "The app crashed: ${stack.lineSequence().firstOrNull()?.trim().orEmpty()}",
      details = "Thread: $thread\n$stack",
    )
  }

  private fun readJavaCrashes(folder: File): List<JavaCrash> =
    folder.listFiles { file -> file.name.startsWith("java-") }.orEmpty().mapNotNull { file ->
      try {
        val lines = file.readText().split('\n', limit = 4)
        JavaCrash(file, lines[0].toLong(), lines[1].toInt(), lines[2], lines.getOrElse(3) { "" })
      } catch (_: Exception) {
        file.delete()
        null
      }
    }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun readExits(context: Context, javaCrashes: List<JavaCrash>): List<CrashReport> {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val after = prefs.getLong(PREFS_LAST_EXIT, System.currentTimeMillis() - FIRST_LOOK_BACK_MS)
    val activityManager = context.getSystemService(ActivityManager::class.java)
    val exits = try {
      activityManager.getHistoricalProcessExitReasons(context.packageName, 0, 0)
    } catch (_: Exception) {
      emptyList()
    }
    val newer = exits.filter { it.timestamp > after }
    newer.maxOfOrNull { it.timestamp }?.let { latest -> prefs.edit { putLong(PREFS_LAST_EXIT, latest) } }

    return newer.mapNotNull { exit ->
      when (exit.reason) {
        ApplicationExitInfo.REASON_CRASH -> {
          val java = javaCrashes.firstOrNull { crash ->
            !crash.matched && crash.pid == exit.pid &&
              crash.timestamp in (exit.timestamp - JAVA_EXIT_BEFORE_MS)..(exit.timestamp + JAVA_EXIT_AFTER_MS)
          }
          java?.matched = true
          java?.toReport()?.copy(timestamp = exit.timestamp)
            ?: report(exit, "java", "The app crashed with a Java exception (its stack was not recorded)", "")
        }

        ApplicationExitInfo.REASON_CRASH_NATIVE -> {
          val trace = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) readTrace(exit) else null
          val tombstone = trace?.let(Tombstone::parse)
          report(
            exit,
            "native",
            "The app crashed in native code" + (tombstone?.summary?.let { ": $it" } ?: ""),
            tombstone?.details
              ?: if (trace == null) "No tombstone: the system kept none (Android 12+), or a newer crash replaced it"
              else "The tombstone (${trace.size} bytes) could not be read",
          )
        }

        ApplicationExitInfo.REASON_ANR -> {
          val trace = readTrace(exit)?.toString(Charsets.UTF_8)
          report(exit, "anr", "The app stopped responding (ANR)", trace?.let(::mainThreadOf) ?: "")
        }

        ApplicationExitInfo.REASON_LOW_MEMORY ->
          report(exit, "low-memory", "The system ended the app as memory ran low", "")

        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE ->
          report(exit, "killed", "The system ended the app as it used too many resources", "")

        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE ->
          report(exit, "killed", "The app failed to start", "")

        // killed by a signal while the user saw it (not the kills of cached apps): out of memory on devices that do not
        // tell low memory kills apart
        ApplicationExitInfo.REASON_SIGNALED ->
          if (exit.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_PERCEPTIBLE) {
            report(exit, "killed", "The system ended the app (signal ${exit.status})", "")
          } else {
            null
          }

        else -> null
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun report(exit: ApplicationExitInfo, kind: String, title: String, details: String): CrashReport {
    val memory = "Memory: ${exit.pss / 1024} MiB PSS, ${exit.rss / 1024} MiB RSS (sampled before)"
    val description = exit.description?.let { "System: $it\n" } ?: ""
    return CrashReport(
      kind = kind,
      timestamp = exit.timestamp,
      title = title,
      details = "$description$memory\nProcess: ${exit.processName} (${exit.pid})\n$details".trimEnd().take(MAX_DETAILS),
    )
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun readTrace(exit: ApplicationExitInfo): ByteArray? =
    try {
      // the call itself throws when the trace is gone (a ring buffer the system shares)
      exit.traceInputStream?.use { it.readBytes() }
    } catch (e: Exception) {
      Log.w("CrashRecorder", "The trace of exit ${exit.pid} could not be read", e)
      null
    }

  /** Of the threads an ANR dumped, the header and the main thread, which is what did not respond */
  internal fun mainThreadOf(trace: String): String {
    val lines = trace.lines()
    val header = lines.takeWhile { !it.startsWith("\"") }.take(20)
    val start = lines.indexOfFirst { it.startsWith("\"main\"") }
    val main = if (start < 0) emptyList() else lines.drop(start).takeWhile { it.isNotBlank() }
    return (header + "" + main).joinToString("\n")
  }
}

class CrashReportApiImpl(private val context: Context) : CrashReportApi {
  override fun takeCrashReports(): List<CrashReport> = CrashRecorder.takeReports(context)
}
