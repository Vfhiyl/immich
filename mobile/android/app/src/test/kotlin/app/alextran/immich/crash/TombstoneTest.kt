package app.alextran.immich.crash

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

/** Writes protobuf fields, for tombstones as debuggerd writes them (tombstone.proto) */
private class Proto {
  private val out = ByteArrayOutputStream()

  private fun varint(value: Long) {
    var rest = value
    while (rest and 0x7fL.inv() != 0L) {
      out.write(((rest and 0x7f) or 0x80).toInt())
      rest = rest ushr 7
    }
    out.write(rest.toInt())
  }

  fun int(field: Int, value: Long) = apply {
    varint((field shl 3).toLong())
    varint(value)
  }

  fun bytes(field: Int, value: ByteArray) = apply {
    varint(((field shl 3) or 2).toLong())
    varint(value.size.toLong())
    out.write(value)
  }

  fun string(field: Int, value: String) = bytes(field, value.toByteArray())
  fun message(field: Int, value: Proto) = bytes(field, value.toByteArray())
  fun toByteArray(): ByteArray = out.toByteArray()
}

private fun frame(relPc: Long, file: String, function: String? = null, offset: Long = 0) =
  Proto().int(1, relPc).string(6, file).apply {
    if (function != null) string(4, function).int(5, offset)
  }

private fun thread(name: String, vararg frames: Proto) =
  Proto().int(1, 1).string(2, name).apply { frames.forEach { message(4, it) } }

class TombstoneTest {
  @Test
  fun `tells the signal, the abort message, and the backtrace of the thread that crashed`() {
    val bytes = Proto()
      .int(5, 4242)
      .int(6, 4250)
      .message(10, Proto().int(1, 6).string(2, "SIGABRT").int(3, -1).string(4, "SI_TKILL"))
      .string(14, "JNI ERROR (app bug): global reference table overflow (max=51200)")
      .message(16, Proto().int(1, 4242).message(2, thread("main", frame(0x10, "/system/lib64/libc.so"))))
      .message(
        16,
        Proto().int(1, 4250).message(
          2,
          thread(
            "DartWorker",
            frame(0x5c2a4, "/apex/com.android.runtime/lib64/bionic/libc.so", "abort", 164),
            frame(0x6d1b0, "/apex/com.android.art/lib64/libart.so", "art::JavaVMExt::AddGlobalRef", 96),
          ),
        ),
      )
      .toByteArray()

    val tombstone = Tombstone.parse(bytes)!!

    assertEquals(
      "SIGABRT (SI_TKILL), JNI ERROR (app bug): global reference table overflow (max=51200)",
      tombstone.summary,
    )
    val lines = tombstone.details.lines()
    assertEquals("Signal: SIGABRT (SI_TKILL)", lines[0])
    assertTrue(lines.contains("Thread: DartWorker"))
    assertTrue(lines.contains("#00 pc 000000000005c2a4  /apex/com.android.runtime/lib64/bionic/libc.so (abort+164)"))
    assertTrue(
      lines.contains(
        "#01 pc 000000000006d1b0  /apex/com.android.art/lib64/libart.so (art::JavaVMExt::AddGlobalRef+96)",
      ),
    )
    // not the backtraces of the other threads
    assertTrue(lines.none { it.contains("/system/lib64/libc.so") })
  }

  @Test
  fun `tells the fault address and the cause of a segmentation fault`() {
    val bytes = Proto()
      .int(6, 7)
      .message(10, Proto().int(1, 11).string(2, "SIGSEGV").string(4, "SEGV_MAPERR").int(8, 1).int(9, 0x18))
      .message(15, Proto().string(1, "null pointer dereference"))
      .message(16, Proto().int(1, 7).message(2, thread("main", frame(0x1234, "libimmich_region.so"))))
      .toByteArray()

    val tombstone = Tombstone.parse(bytes)!!

    assertEquals("SIGSEGV (SEGV_MAPERR), null pointer dereference", tombstone.summary)
    assertTrue(tombstone.details.startsWith("Signal: SIGSEGV (SEGV_MAPERR), fault address 0x18"))
    assertTrue(tombstone.details.contains("#00 pc 0000000000001234  libimmich_region.so"))
  }

  @Test
  fun `is null for what is not a tombstone`() {
    assertNull(Tombstone.parse(byteArrayOf(0x0a, 0x7f)))
    assertNull(Tombstone.parse(byteArrayOf(0x0f)))
  }

  @Test
  fun `takes the header and the main thread of the threads an ANR dumped`() {
    val trace = """
      ----- pid 4242 at 2026-11-29 10:00:00 -----
      Cmd line: app.alextran.immich

      "Signal Catcher" daemon prio=10 tid=7 Runnable
        at nothing

      "main" prio=5 tid=1 Sleeping
        at java.lang.Thread.sleep(Native method)
        at app.alextran.immich.DebugHooks${'$'}attach${'$'}1.onReceive(DebugHooks.kt:40)

      "FinalizerDaemon" daemon prio=5 tid=9 Waiting
    """.trimIndent()

    val main = CrashRecorder.mainThreadOf(trace)

    assertTrue(main.startsWith("----- pid 4242"))
    assertTrue(main.contains("\"main\" prio=5 tid=1 Sleeping"))
    assertTrue(main.contains("DebugHooks"))
    assertTrue(!main.contains("Signal Catcher") && !main.contains("FinalizerDaemon"))
  }
}
