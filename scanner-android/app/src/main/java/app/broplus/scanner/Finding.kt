package app.broplus.scanner

import kotlinx.serialization.Serializable

/** One finding, mirroring the shared TypeScript Finding the engine emits as JSON. */
@Serializable
data class Finding(
    val id: String,
    val check: String,
    val severity: String,
    val title: String,
    val url: String,
    val evidence: String? = null,
    val remediation: String,
)
