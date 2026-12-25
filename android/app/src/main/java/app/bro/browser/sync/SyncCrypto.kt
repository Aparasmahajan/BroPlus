package app.bro.browser.sync

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Mirror of src/main/sync/crypto.ts: gzip, then AES-256-GCM as iv(12) · ciphertext · tag(16). */
object SyncCrypto {
    const val REQUEST_AAD = "bro-sync/1 req"
    private const val MAX_PLAIN = 64 * 1024 * 1024
    private val random = SecureRandom()

    fun responseAad(requestIv: ByteArray) = "bro-sync/1 res ${hex(requestIv)}"
    fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
    fun randomBytes(n: Int) = ByteArray(n).also { random.nextBytes(it) }

    private fun hmac(key: ByteArray, data: String) =
        Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data.toByteArray()) }

    private fun sha256(vararg parts: ByteArray) = MessageDigest.getInstance("SHA-256").run { parts.forEach { update(it) }; digest() }

    fun keyId(key: ByteArray) = hex(sha256("bro-key-id".toByteArray(), key)).take(16)
    fun hashId(s: String) = hex(sha256(s.toByteArray())).take(24)
    fun discoveryProof(key: ByteArray, nonce: String, port: Int) = hex(hmac(hmac(key, "disc"), "$nonce:$port")).take(32)

    fun seal(key: ByteArray, aad: String, message: String, iv: ByteArray = randomBytes(12)): ByteArray {
        val zipped = ByteArrayOutputStream().also { o -> GZIPOutputStream(o).use { it.write(message.toByteArray()) } }.toByteArray()
        val c = cipher(Cipher.ENCRYPT_MODE, key, iv, aad)
        return iv + c.doFinal(zipped)
    }

    fun open(key: ByteArray, aad: String, data: ByteArray): String {
        require(data.size >= 28) { "message too short" }
        val c = cipher(Cipher.DECRYPT_MODE, key, data.copyOf(12), aad)
        val zipped = c.doFinal(data, 12, data.size - 12)
        val out = ByteArrayOutputStream()
        GZIPInputStream(ByteArrayInputStream(zipped)).use { gz ->
            val buf = ByteArray(16384)
            while (true) {
                val n = gz.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                require(out.size() <= MAX_PLAIN) { "message too big" }
            }
        }
        return out.toString("UTF-8")
    }

    private fun cipher(mode: Int, key: ByteArray, iv: ByteArray, aad: String) = Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(mode, SecretKeySpec(hmac(key, "enc"), "AES"), GCMParameterSpec(128, iv))
        updateAAD(aad.toByteArray())
    }
}
