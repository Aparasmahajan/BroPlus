package app.bro.browser

import app.bro.browser.data.*
import app.bro.browser.sync.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** The phone's sync client against the desktop's own engine and server (tools/sync-server.ts, run by node). */
class SyncInteropTest {
    private lateinit var node: Process
    private lateinit var pairing: Paired
    private val dirs = ArrayList<File>()

    private inner class Phone(val id: String) {
        val dir: File = Files.createTempDirectory("bro-$id").toFile().also { dirs += it }
        var stores = Stores(dir)
        private fun journal() = JsonStore(File(dir, "sync-journal.json"), Journal.serializer(), Journal())
        var journal = journal()
        var engine = SyncEngine(journal, AppSource(stores))
        fun client() = SyncClient(engine, { DeviceInfo(id, id, "android") })
        fun sync() { pairing = client().sync(pairing) }
        val marks get() = stores.library("default").bookmarks.value.associate { it.url to it.title }
        fun restart() { stores.flush(); journal.flush(); stores = Stores(dir); journal = journal(); engine = SyncEngine(journal, AppSource(stores)) }
    }

    private fun desktop(cmd: String): String { node.outputStream.run { write("$cmd\n".toByteArray()); flush() }; return node.inputStream.bufferedLine() }
    private fun java.io.InputStream.bufferedLine(): String { val sb = StringBuilder(); while (true) { val c = read(); if (c < 0 || c == '\n'.code) return sb.toString(); sb.append(c.toChar()) } }

    @Before fun start() {
        val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "esbuild.mjs").exists() }
        val out = File(Files.createTempDirectory("bro-sync").toFile().also { dirs += it }, "server.cjs")
        val build = ProcessBuilder(File(root, "node_modules/.bin/esbuild").path, File(root, "android/tools/sync-server.ts").path, "--bundle", "--platform=node", "--format=cjs", "--outfile=$out", "--log-level=error").inheritIO().start()
        assertEquals(0, build.waitFor())
        node = ProcessBuilder("node", out.path).redirectError(ProcessBuilder.Redirect.INHERIT).start()
        val link = Regex("\"link\":\"([^\"]+)\"").find(node.inputStream.bufferedLine())!!.groupValues[1]
        pairing = parsePairingLink(link)!!
    }

    @After fun stop() { node.destroy(); dirs.forEach { it.deleteRecursively() } }

    @Test fun `first sync combines both sides, then edits and deletions travel`() {
        desktop("add https://desk.example/ From desktop")
        val p = Phone("phone-one")
        p.stores.library("default").toggleBookmark("https://phone.example/", "From phone")
        p.sync()
        assertEquals(setOf("https://desk.example/", "https://phone.example/"), p.marks.keys)
        assertTrue(desktop("dump").contains("From phone"))

        p.stores.library("default").renameBookmark("https://desk.example/", "Renamed on phone")
        p.sync()
        assertTrue(desktop("dump").contains("Renamed on phone"))

        desktop("del https://phone.example/")
        p.sync()
        assertEquals(setOf("https://desk.example/"), p.marks.keys)

        p.stores.library("default").removeBookmark("https://desk.example/")
        p.sync()
        assertTrue(desktop("dump").contains("\"marks\":[]"))
    }

    @Test fun `offline changes wait, survive a restart, and nothing is resent`() {
        val p = Phone("phone-one")
        p.sync()
        p.stores.library("default").addVisit("https://a.example/ünï?q=1&b=2", "Ünïcode \"title\" 漢字")
        p.engine.refresh()
        p.restart()
        assertEquals(1, p.engine.outgoing().count { it.k.startsWith("hi/") })
        p.sync()
        assertTrue(desktop("dump").contains("漢字".toByteArray().map { it.toInt().and(255).toChar() }.joinToString("")))
        assertTrue(p.engine.outgoing().isEmpty())
        p.restart()
        assertTrue(p.engine.outgoing().isEmpty())
    }

    @Test fun `two phones stay in step through the desktop`() {
        val a = Phone("phone-one"); val b = Phone("phone-two")
        a.stores.library("default").toggleBookmark("https://a.example/", "A")
        a.sync(); b.sync()
        assertEquals("A", b.marks["https://a.example/"])
        b.stores.saveSession("Trip", listOf(SessionTab("https://b.example/", "B", favicon = "data:image/png;base64,xx")))
        b.stores.createProfile("Work", "#16a34a").let { b.stores.library(it.id).toggleBookmark("https://work.example/", "W") }
        b.sync(); a.sync()
        assertEquals("Trip", a.stores.sessions.value.single().name)
        assertNull(a.stores.sessions.value.single().tabs.single().favicon)
        assertNotNull(b.stores.sessions.value.single().tabs.single().favicon)
        val work = a.stores.profiles.value.profiles.single { it.name == "Work" }
        assertEquals("W", a.stores.library(work.id).bookmarks.value.single().title)
        // Removing a profile on one phone leaves the others alone, and it stays removed.
        a.stores.removeProfile(work.id)
        a.sync(); b.sync(); a.sync()
        assertEquals(1, a.stores.profiles.value.profiles.size)
        assertEquals(1, b.stores.library(work.id).bookmarks.value.size)
    }

    @Test fun `a damaged file on the phone is refilled, not spread as deletions`() {
        val p = Phone("phone-one")
        repeat(5) { p.stores.library("default").toggleBookmark("https://x$it.example/", "x$it") }
        p.sync(); p.stores.flush(); p.journal.flush()
        File(p.dir, "bookmarks.json").writeText("{ broken")
        p.stores = Stores(p.dir)
        val j = JsonStore(File(p.dir, "sync-journal.json"), Journal.serializer(), Journal())
        p.engine = SyncEngine(j, AppSource(p.stores))
        assertEquals(0, p.marks.size)
        p.sync()
        assertEquals(5, p.marks.size)
        assertTrue(desktop("dump").contains("https://x4.example/"))
    }

    @Test fun `default settings on a new phone never replace the computer's`() {
        val old = Phone("phone-one")
        old.stores.setSearch(old.stores.search.value.copy(defaultKeyword = "ddg"))
        old.sync()
        val new = Phone("phone-two")
        new.sync()
        assertEquals("ddg", new.stores.search.value.defaultKeyword)
        new.stores.setSearch(new.stores.search.value.copy(defaultKeyword = "brave"))
        new.sync(); old.sync()
        assertEquals("brave", old.stores.search.value.defaultKeyword)
    }

    @Test fun `open tabs and sent pages arrive`() {
        desktop("tab https://open.example/ Open there")
        desktop("send https://sent.example/ phone-one")
        val p = Phone("phone-one")
        p.sync()
        assertEquals("https://open.example/", fromJson(DeviceTabs.serializer(), p.engine.stored("tb/").values.single())!!.tabs.single().url)
        assertEquals("https://sent.example/", fromJson(SentTab.serializer(), p.engine.stored("sd/").values.single())!!.url)
    }

    @Test fun `a computer that moved is found again, a wrong key is refused`() {
        val p = Phone("phone-one")
        pairing = pairing.copy(hosts = listOf("0.0.0.1", "127.0.0.1")) // an unreachable first address is skipped
        p.sync()
        assertEquals("127.0.0.1", pairing.hosts.first())
        val wrong = pairing.copy(key = java.util.Base64.getEncoder().encodeToString(ByteArray(32)))
        assertThrows(NotPairedException::class.java) { p.client().sync(wrong) }
    }

    @Test fun `pairing links are checked`() {
        assertNull(parsePairingLink("https://example.com"))
        assertNull(parsePairingLink("bro://pair?v=1&h=1.2.3.4&p=47800&k=short&i=x&n=y"))
        assertNull(parsePairingLink("bro://pair?v=2&h=1.2.3.4&p=47800&k=${"A".repeat(43)}&i=x&n=y"))
        assertEquals("My PC", parsePairingLink("bro://pair?v=1&h=1.2.3.4&p=47800&k=${"A".repeat(43)}&i=x&n=My+PC")!!.name)
    }
}
