package app.broplus.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The scanner asset the app ships (assets/scanner.js — the same TypeScript engine the desktop uses)
 * run in Node against a planted-issue server. Proves the detection logic and the authorization gate
 * without an emulator. The WebView bridge + Compose UI are verified on a device separately.
 */
class ScannerLogicTest {
    @Test
    fun `the bundled engine finds planted vulnerabilities and enforces authorization`() {
        val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "esbuild.mjs").exists() }
        val build = ProcessBuilder("node", "esbuild.mjs", "--scanner-android").directory(root).inheritIO().start()
        assertEquals("bundle build failed", 0, build.waitFor())

        val bundle = File(root, "scanner-android/app/src/main/assets/scanner.js")
        assertTrue("missing bundle", bundle.exists())
        val harness = File(root, "scanner-android/tools/scan-harness.mjs")
        val proc = ProcessBuilder("node", harness.path, bundle.path).directory(root).redirectErrorStream(true).start()
        val out = proc.inputStream.bufferedReader().readText()
        assertEquals("harness exit\n$out", 0, proc.waitFor())

        val line = out.lineSequence().first { it.startsWith("RESULT:") }.removePrefix("RESULT:")
        assertTrue("not refused before authorization: $line", line.contains("\"refusedBeforeAuth\":true"))
        for (check in listOf("missing-csp", "vulnerable-library", "reflected-xss", "sql-injection", "open-redirect")) {
            assertTrue("missing $check in $line", line.contains("\"$check\""))
        }
    }
}
