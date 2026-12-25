package app.bro.browser.sync

import app.bro.browser.data.BroJson
import kotlinx.serialization.Serializable
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.util.Base64

@Serializable data class DeviceInfo(val id: String, val name: String, val platform: String)

@Serializable
data class SyncRequest(val v: Int = 1, val dev: DeviceInfo, val epoch: String, val since: Long, val recs: List<SyncRecord>, val bye: Boolean? = null)

@Serializable
data class SyncResponse(
    val v: Int = 1, val srv: DeviceInfo? = null, val epoch: String = "", val seq: Long = 0, val now: Long = 0,
    val reset: Boolean = false, val recs: List<SyncRecord> = emptyList(), val bye: Boolean = false,
)

/** The computer this phone is paired with. */
@Serializable
data class Paired(val hosts: List<String>, val port: Int, val key: String, val serverId: String, val name: String, val lastSync: Long = 0) {
    val keyBytes: ByteArray get() = Base64.getDecoder().decode(key)
}

/** The computer answered but doesn't know our key: it was removed there. */
class NotPairedException : IOException("This phone was removed on the computer")

private val HOST = Regex("[0-9A-Za-z.:-]{1,64}")

/** bro://pair?v=1&h=…&p=…&k=…&i=…&n=… as shown on the desktop; null if it isn't one. */
fun parsePairingLink(link: String): Paired? = runCatching {
    val uri = URI(link.trim())
    if (uri.scheme != "bro" || uri.host != "pair") return null
    val q = uri.rawQuery.split('&').associate { it.substringBefore('=') to URLDecoder.decode(it.substringAfter('='), "UTF-8") }
    val key = Base64.getUrlDecoder().decode(q["k"]!!)
    val hosts = q["h"].orEmpty().split(',').filter { HOST.matches(it) }
    val port = q["p"]!!.toInt()
    if (q["v"] != "1" || key.size != 32 || port !in 1..65535) return null
    Paired(hosts, port, Base64.getEncoder().encodeToString(key), q["i"].orEmpty(), q["n"].orEmpty().take(60).ifBlank { "Computer" })
}.getOrNull()

class SyncClient(private val engine: SyncEngine, private val me: () -> DeviceInfo, private val clock: () -> Long = System::currentTimeMillis) {

    /** One full sync. Returns the pairing with the address that worked first in line. */
    @Synchronized
    fun sync(p: Paired): Paired {
        var pairing = p
        repeat(3) {
            val sent = engine.outgoing()
            val t0 = clock()
            val (res, used) = call(pairing, SyncRequest(dev = me(), epoch = engine.epoch, since = engine.since, recs = sent))
            pairing = used
            val offset = res.now - (t0 + clock()) / 2
            if (res.reset) {
                engine.reset(res.epoch, offset)
            } else {
                engine.accept(sent, res.recs, res.seq, offset)
                return pairing.copy(name = res.srv?.name ?: pairing.name, lastSync = clock())
            }
        }
        throw IOException("The computer keeps starting over")
    }

    /** Tell the computer to forget this phone. */
    fun leave(p: Paired) { call(p, SyncRequest(dev = me(), epoch = "", since = 0, recs = emptyList(), bye = true)) }

    private fun call(p: Paired, req: SyncRequest): Pair<SyncResponse, Paired> {
        val body = SyncCrypto.seal(p.keyBytes, SyncCrypto.REQUEST_AAD, BroJson.encodeToString(SyncRequest.serializer(), req))
        var last: IOException = IOException("No address for the computer")
        for (host in p.hosts) {
            try {
                return post(host, p.port, p, body) to p.copy(hosts = listOf(host) + (p.hosts - host))
            } catch (e: IOException) {
                if (last !is NotPairedException) last = e
            }
        }
        // Its address changed? Ask the network.
        val (host, port) = discover(p) ?: throw last
        return post(host, port, p, body) to p.copy(hosts = (listOf(host) + (p.hosts - host)).take(6), port = port)
    }

    private fun post(host: String, port: Int, p: Paired, body: ByteArray): SyncResponse {
        val c = URL("http", host, port, "/v1/sync").openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 2500
            c.readTimeout = 20_000
            c.doOutput = true
            c.instanceFollowRedirects = false
            c.setFixedLengthStreamingMode(body.size)
            c.setRequestProperty("X-Bro-Key", SyncCrypto.keyId(p.keyBytes))
            c.setRequestProperty("Content-Type", "application/octet-stream")
            c.outputStream.use { it.write(body) }
            when (val code = c.responseCode) {
                200 -> Unit
                404 -> throw NotPairedException()
                else -> throw IOException("The computer answered $code")
            }
            val data = c.inputStream.use { it.readBytes() }
            val json = try {
                SyncCrypto.open(p.keyBytes, SyncCrypto.responseAad(body.copyOf(12)), data)
            } catch (e: Exception) {
                throw IOException("The answer wasn’t from the paired computer", e)
            }
            return BroJson.decodeFromString(SyncResponse.serializer(), json)
        } catch (e: IllegalArgumentException) {
            throw IOException("Unreadable answer", e)
        } finally {
            c.disconnect()
        }
    }

    /** Broadcast "where are you?"; only the paired computer can answer with a valid proof. */
    private fun discover(p: Paired): Pair<String, Int>? = runCatching {
        val nonce = SyncCrypto.hex(SyncCrypto.randomBytes(16))
        val ask = "BRO?${SyncCrypto.keyId(p.keyBytes)}$nonce".toByteArray()
        DatagramSocket().use { s ->
            s.broadcast = true
            s.soTimeout = 400
            val targets = NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.interfaceAddresses }.mapNotNull { it.broadcast } + InetAddress.getByName("255.255.255.255")
            repeat(3) {
                for (t in targets.distinct()) for (port in p.port..p.port + 3) runCatching { s.send(DatagramPacket(ask, ask.size, t, port)) }
                val until = System.nanoTime() + 700_000_000
                while (System.nanoTime() < until) {
                    val buf = DatagramPacket(ByteArray(256), 256)
                    if (runCatching { s.receive(buf) }.isFailure) break
                    val parts = String(buf.data, 0, buf.length, Charsets.ISO_8859_1).removePrefix("BRO!").split(':')
                    val port = parts.getOrNull(1)?.toIntOrNull() ?: continue
                    if (parts[0] == nonce && parts.getOrNull(2) == SyncCrypto.discoveryProof(p.keyBytes, nonce, port)) {
                        return@runCatching buf.address.hostAddress!! to port
                    }
                }
            }
            null
        }
    }.getOrNull()
}
