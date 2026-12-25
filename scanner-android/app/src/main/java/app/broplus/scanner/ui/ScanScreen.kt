package app.broplus.scanner.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.broplus.scanner.Finding
import app.broplus.scanner.ScanEngineHost
import app.broplus.scanner.ScanState

@Composable
fun ScanScreen(state: ScanState, host: ScanEngineHost) {
    var url by remember { mutableStateOf("https://") }
    var scope by remember { mutableStateOf("") }
    var authorized by remember { mutableStateOf(false) }
    val targetHost = ScanState.hostOf(url)

    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("BroPlus", fontSize = 24.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.primary)
        Text("Vulnerability scanner — authorized testing only.", fontSize = 13.sp, color = Color(0xFF9AA4B2))

        OutlinedTextField(
            value = url, onValueChange = { url = it; authorized = false },
            label = { Text("Target URL") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = scope, onValueChange = { scope = it; host.setScope(it) },
            label = { Text("Scope hosts (comma) — empty = any") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(
                checked = authorized,
                onCheckedChange = {
                    if (targetHost.isEmpty()) {
                        state.status = "Enter a full http(s) URL first."
                    } else {
                        authorized = it
                        host.authorize(targetHost, it)
                    }
                },
            )
            Text(
                if (targetHost.isEmpty()) "I'm authorized to test this host" else "I'm authorized to test $targetHost",
                fontSize = 13.sp,
            )
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { run(state, scope, host) { host.scan(url) } }, enabled = !state.running) { Text("Scan") }
            Button(
                onClick = { run(state, scope, host) { host.probe(url) } }, enabled = !state.running,
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF7A2630)),
            ) { Text("Active probe") }
            OutlinedButton(onClick = { run(state, scope, host) { host.crawl(url, 25, 2) } }, enabled = !state.running) { Text("Crawl") }
            if (state.running) OutlinedButton(onClick = { host.stopCrawl() }) { Text("Stop") }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { host.clear() }) { Text("Clear") }
        }

        Text(state.status, fontSize = 13.sp, color = Color(0xFFB9C2CF))
        HorizontalDivider(color = Color(0xFF232A33))

        LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(state.findings, key = { it.id }) { FindingRow(it) }
        }
    }
}

/** Set scope + start a scan; the button actions funnel through here so state stays tidy. */
private fun run(state: ScanState, scope: String, host: ScanEngineHost, start: () -> Unit) {
    host.setScope(scope)
    state.status = "Working…"
    start()
}

@Composable
private fun FindingRow(f: Finding) {
    var expanded by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().background(Color(0xFF151A21), RoundedCornerShape(8.dp))
            .clickable { expanded = !expanded }.padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val (bg, fg) = severityColors(f.severity)
            Text(
                f.severity.uppercase(), fontSize = 11.sp, fontWeight = FontWeight.Bold, color = fg,
                modifier = Modifier.background(bg, RoundedCornerShape(10.dp)).padding(horizontal = 8.dp, vertical = 1.dp),
            )
            Text(f.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
        }
        Text(f.url, fontSize = 11.sp, color = Color(0xFF8AA2B2), maxLines = 1, overflow = TextOverflow.Ellipsis)
        f.evidence?.let { Text(it, fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = Color(0xFFB9C2CF)) }
        Text(f.remediation, fontSize = 12.sp, color = Color(0xFF9AA4B2))
        if (expanded && !f.exploit.isNullOrEmpty()) {
            Text(
                "How to confirm & exploit (authorized testing only)", fontSize = 11.sp,
                fontWeight = FontWeight.Bold, color = Color(0xFFFFB3BD),
            )
            Text(f.exploit, fontSize = 12.sp, color = Color(0xFFCBD3DE))
        } else if (!f.exploit.isNullOrEmpty()) {
            Text("Tap for how to confirm & exploit…", fontSize = 11.sp, color = Color(0xFF6E7A88))
        }
    }
}

private fun severityColors(sev: String): Pair<Color, Color> = when (sev) {
    "high" -> Color(0xFF5A0D16) to Color(0xFFFFB3BD)
    "medium" -> Color(0xFF5A3B0D) to Color(0xFFFFD9A0)
    "low" -> Color(0xFF44470D) to Color(0xFFEEF0A0)
    else -> Color(0xFF26323A) to Color(0xFFA9C7D6)
}
