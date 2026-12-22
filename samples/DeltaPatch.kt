package samples

import java.io.DataInputStream
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.zip.GZIPInputStream

/**
 * DeltaPatch.kt
 *
 * Applying an update as a patch instead of a full download.
 *
 * The APK is ~15 MB; a typical release changes a few hundred KB of it. Sending
 * the whole file again wastes a member's data and time, so the build produces a
 * patch that says "copy this byte range from the old file, then insert these new
 * bytes", and the app rebuilds the new APK locally.
 *
 * What matters here is not the diff algorithm, it is the failure behaviour:
 *
 *   1. The installed APK is never modified. The patch is applied into a temp
 *      file that only becomes the real update after its hash matches.
 *
 *   2. The patch is checked before it is trusted: the header names the hash of
 *      the base file it was built against. If the installed build is a different
 *      one, the patch is refused instead of producing a corrupt APK.
 *
 *   3. Memory is bounded. The decoder streams through a 64 KB buffer, so a
 *      15 MB result never has to fit in RAM next to the base file.
 *
 *   4. Any error deletes the partial output. A half-written APK on disk is the
 *      worst possible state: an installer would reject it, or worse, accept it.
 *
 * The format is deliberately tiny (see make-delta-patch.py for the writer):
 *
 *   gzip(
 *     magic     8 bytes  "DIFSMPL1"
 *     baseHash 32 bytes  sha256 of the file the patch was built from
 *     newHash  32 bytes  sha256 of the file this patch produces
 *     newSize   8 bytes  big-endian length of the result
 *     ops...
 *       0x00                 end of patch
 *       0x01 + long + int    copy [offset, offset + length) from the base file
 *       0x02 + int           insert the next `length` bytes literally
 *   )
 */
object DeltaPatch {

    private const val MAGIC = "DIFSMPL1"
    private const val BUFFER = 64 * 1024

    fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(BUFFER)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return hex(digest.digest())
    }

    private fun hex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    /**
     * Rebuild [target] from [base] plus [patch].
     *
     * Throws when the patch does not belong to this base, when the result does
     * not match its hash, or when the patch is malformed. In every one of those
     * cases no partial file is left behind.
     */
    fun apply(base: File, patch: File, target: File) {
        require(base.canonicalPath != target.canonicalPath) { "refusing to patch in place" }
        require(base.isFile && base.length() > 0) { "base file is missing" }

        val temp = File(target.parentFile, target.name + ".part")
        temp.delete()

        try {
            val expectedNew: ByteArray
            val expectedSize: Long

            DataInputStream(GZIPInputStream(patch.inputStream().buffered())).use { input ->
                val magic = ByteArray(MAGIC.length)
                input.readFully(magic)
                check(String(magic, Charsets.US_ASCII) == MAGIC) { "not a delta patch" }

                val expectedBase = ByteArray(32).also { input.readFully(it) }
                expectedNew = ByteArray(32).also { input.readFully(it) }
                expectedSize = input.readLong()

                // The installed build must be exactly the one this patch was
                // built from. Anything else means a different release is
                // installed and a full download has to happen instead.
                check(hex(expectedBase) == sha256(base)) {
                    "patch was built for a different base build"
                }
                check(expectedSize > 0) { "patch declares an empty result" }

                RandomAccessFile(base, "r").use { old ->
                    temp.outputStream().buffered().use { out ->
                        val buffer = ByteArray(BUFFER)
                        var written = 0L

                        while (true) {
                            val op = input.readUnsignedByte()
                            if (op == 0) break

                            val length: Int
                            when (op) {
                                1 -> {
                                    // copy: these bytes already exist in the base
                                    val offset = input.readLong()
                                    length = input.readInt()
                                    check(offset >= 0 && length > 0 && offset <= old.length() - length) {
                                        "copy range outside the base file"
                                    }
                                    old.seek(offset)
                                }
                                2 -> {
                                    // literal: bytes that are new in this release
                                    length = input.readInt()
                                    check(length > 0) { "empty literal" }
                                }
                                else -> error("unknown patch op $op")
                            }

                            check(length.toLong() <= expectedSize - written) {
                                "patch produces more bytes than declared"
                            }

                            var left = length
                            while (left > 0) {
                                val chunk = minOf(left, buffer.size)
                                if (op == 1) old.readFully(buffer, 0, chunk)
                                else input.readFully(buffer, 0, chunk)
                                out.write(buffer, 0, chunk)
                                left -= chunk
                            }
                            written += length
                        }

                        check(written == expectedSize) {
                            "patch produced $written of $expectedSize bytes"
                        }
                        check(input.read() == -1) { "trailing data after the end marker" }
                    }
                }
            }

            check(temp.length() == expectedSize) { "result size mismatch" }
            check(sha256(temp) == hex(expectedNew)) { "result hash mismatch" }

            if (!temp.renameTo(target)) {
                temp.copyTo(target, overwrite = true)
                temp.delete()
            }
        } catch (error: Exception) {
            temp.delete()
            throw error
        }
    }
}
