package app.alextran.immich.crash

/**
 * What a native crash's tombstone tells (the protobuf of debuggerd, system/core/debuggerd/proto/tombstone.proto, which
 * Android gives through ApplicationExitInfo from Android 12): the signal, the abort message, the cause, and the
 * backtrace of the thread that crashed. Read with a minimal protobuf reader: only these fields, by their numbers.
 */
class Tombstone private constructor(
  val signal: String?,
  val faultAddress: Long?,
  val abortMessage: String?,
  val causes: List<String>,
  val threadName: String?,
  val backtrace: List<String>,
) {
  /** One line: the signal and why */
  val summary: String
    get() = listOfNotNull(signal, abortMessage ?: causes.firstOrNull()).joinToString(", ")

  val details: String
    get() = buildString {
      signal?.let { append("Signal: $it") }
      faultAddress?.let { append(", fault address 0x${it.toString(16)}") }
      append('\n')
      abortMessage?.let { append("Abort message: $it\n") }
      causes.forEach { append("Cause: $it\n") }
      threadName?.let { append("Thread: $it\n") }
      backtrace.forEach { append(it).append('\n') }
    }.trimEnd()

  companion object {
    // Tombstone
    private const val TID = 6
    private const val SIGNAL_INFO = 10
    private const val ABORT_MESSAGE = 14
    private const val CAUSES = 15
    private const val THREADS = 16

    // Signal
    private const val SIGNAL_NUMBER = 1
    private const val SIGNAL_NAME = 2
    private const val SIGNAL_CODE_NAME = 4
    private const val HAS_FAULT_ADDRESS = 8
    private const val FAULT_ADDRESS = 9

    // Cause
    private const val HUMAN_READABLE = 1

    // map<uint32, Thread> entry
    private const val KEY = 1
    private const val VALUE = 2

    // Thread
    private const val THREAD_NAME = 2
    private const val BACKTRACE = 4

    // BacktraceFrame
    private const val REL_PC = 1
    private const val FUNCTION_NAME = 4
    private const val FUNCTION_OFFSET = 5
    private const val FILE_NAME = 6

    private const val MAX_FRAMES = 64

    /** The tombstone, or null for what is not one */
    fun parse(bytes: ByteArray): Tombstone? = try {
      read(bytes)
    } catch (_: Exception) {
      null
    }

    private fun read(bytes: ByteArray): Tombstone {
      var tid = 0L
      var signal: String? = null
      var faultAddress: Long? = null
      var abortMessage: String? = null
      val causes = mutableListOf<String>()
      val threads = mutableMapOf<Long, ByteArray>()

      ProtoReader(bytes).forEach { field, value ->
        when (field) {
          TID -> tid = value as Long
          ABORT_MESSAGE -> abortMessage = (value as ByteArray).decodeToString().ifBlank { null }
          CAUSES -> ProtoReader(value as ByteArray).forEach { causeField, causeValue ->
            if (causeField == HUMAN_READABLE) causes += (causeValue as ByteArray).decodeToString()
          }

          SIGNAL_INFO -> {
            var number = 0L
            var name: String? = null
            var codeName: String? = null
            var hasFaultAddress = false
            var address = 0L
            ProtoReader(value as ByteArray).forEach { signalField, signalValue ->
              when (signalField) {
                SIGNAL_NUMBER -> number = signalValue as Long
                SIGNAL_NAME -> name = (signalValue as ByteArray).decodeToString()
                SIGNAL_CODE_NAME -> codeName = (signalValue as ByteArray).decodeToString()
                HAS_FAULT_ADDRESS -> hasFaultAddress = signalValue as Long != 0L
                FAULT_ADDRESS -> address = signalValue as Long
              }
            }
            signal = listOfNotNull(name ?: "signal $number", codeName?.let { "($it)" }).joinToString(" ")
            if (hasFaultAddress) faultAddress = address
          }

          THREADS -> {
            var key = 0L
            var thread: ByteArray? = null
            ProtoReader(value as ByteArray).forEach { entryField, entryValue ->
              when (entryField) {
                KEY -> key = entryValue as Long
                VALUE -> thread = entryValue as ByteArray
              }
            }
            thread?.let { threads[key] = it }
          }
        }
      }

      // the thread that crashed
      var threadName: String? = null
      val backtrace = mutableListOf<String>()
      threads[tid]?.let { thread ->
        ProtoReader(thread).forEach { field, value ->
          when (field) {
            THREAD_NAME -> threadName = (value as ByteArray).decodeToString()
            BACKTRACE -> if (backtrace.size < MAX_FRAMES) backtrace += frame(backtrace.size, value as ByteArray)
          }
        }
      }
      return Tombstone(signal, faultAddress, abortMessage, causes, threadName, backtrace)
    }

    private fun frame(index: Int, bytes: ByteArray): String {
      var relPc = 0L
      var function: String? = null
      var offset = 0L
      var file: String? = null
      ProtoReader(bytes).forEach { field, value ->
        when (field) {
          REL_PC -> relPc = value as Long
          FUNCTION_NAME -> function = (value as ByteArray).decodeToString()
          FUNCTION_OFFSET -> offset = value as Long
          FILE_NAME -> file = (value as ByteArray).decodeToString()
        }
      }
      val symbol = function?.takeIf { it.isNotEmpty() }?.let { " ($it+$offset)" } ?: ""
      return "#%02d pc %016x  %s%s".format(index, relPc, file ?: "?", symbol)
    }
  }
}

/** Reads the fields of a protobuf message: varints and fixed numbers as Long, length-delimited fields as bytes */
internal class ProtoReader(private val bytes: ByteArray) {
  private var position = 0

  fun forEach(action: (field: Int, value: Any) -> Unit) {
    while (position < bytes.size) {
      val tag = varint()
      val field = (tag ushr 3).toInt()
      val value: Any = when ((tag and 7).toInt()) {
        0 -> varint()
        1 -> fixed(8)
        2 -> {
          val length = varint().toInt()
          require(length >= 0 && position + length <= bytes.size) { "Truncated field $field" }
          bytes.copyOfRange(position, position + length).also { position += length }
        }

        5 -> fixed(4)
        else -> throw IllegalArgumentException("Unsupported wire type in field $field")
      }
      action(field, value)
    }
  }

  private fun varint(): Long {
    var result = 0L
    var shift = 0
    while (true) {
      require(position < bytes.size && shift < 64) { "Truncated varint" }
      val byte = bytes[position++].toInt()
      result = result or ((byte and 0x7f).toLong() shl shift)
      if (byte and 0x80 == 0) return result
      shift += 7
    }
  }

  private fun fixed(size: Int): Long {
    require(position + size <= bytes.size) { "Truncated fixed field" }
    var result = 0L
    for (index in 0 until size) result = result or ((bytes[position + index].toLong() and 0xff) shl (8 * index))
    position += size
    return result
  }
}
