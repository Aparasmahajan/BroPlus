package app.bro.browser.web

/** What a request is for; several bits when the headers don't say for sure. */
object ReqType {
    const val SCRIPT = 1; const val IMAGE = 2; const val CSS = 4; const val XHR = 8; const val FRAME = 16
    const val FONT = 32; const val MEDIA = 64; const val OTHER = 128; const val PING = 256; const val SOCKET = 512
    const val ALL = 1023
}

private const val SEPARATORS_EXCEPT = "_-.%"
private fun isSep(c: Char) = !(c.isLetterOrDigit() || c in SEPARATORS_EXCEPT)
private fun isTokenChar(c: Char) = c in 'a'..'z' || c in '0'..'9' || c == '%'
private val COMMON = setOf("http", "https", "www", "com", "net", "org", "js", "css", "html", "php", "gif", "png", "jpg")

/** Second-level suffixes under which people register names (enough to tell first from third party). */
private val SECOND_LEVEL = setOf("co", "com", "net", "org", "gov", "edu", "ac", "gob", "nic", "res", "ne", "or", "go", "gen", "firm", "ltd", "plc", "me", "nhs", "sch")

fun siteOf(host: String): String {
    val p = host.split('.')
    if (p.size <= 2 || p.last().all { it.isDigit() }) return host
    val two = p.last().length == 2 && p[p.size - 2] in SECOND_LEVEL
    return p.takeLast(if (two) 3 else 2).joinToString(".")
}

fun hostOf(url: String): String {
    val start = url.indexOf("://").let { if (it < 0) return "" else it + 3 }
    var end = start
    while (end < url.length && url[end] != '/' && url[end] != '?' && url[end] != '#') end++
    val at = url.lastIndexOf('@', end - 1)
    var h = url.substring(if (at >= start) at + 1 else start, end)
    if (!h.startsWith("[")) h = h.substringBefore(':')
    return h.lowercase()
}

private fun domainMatches(host: String, domain: String): Boolean = when {
    domain.endsWith(".*") -> { // "google.*"
        val base = domain.dropLast(2)
        val site = siteOf(host).substringBefore('.')
        site == base || host.contains("$base.") && (host.startsWith("$base.") || host.contains(".$base."))
    }
    host.length == domain.length -> host == domain
    else -> host.length > domain.length && host.endsWith(domain) && host[host.length - domain.length - 1] == '.'
}

/** One network filter that needs more than a host lookup. */
class NetFilter(
    private val pattern: String,
    private val hostAnchor: Boolean,
    private val startAnchor: Boolean,
    private val endAnchor: Boolean,
    private val types: Int,
    private val party: Int, // 0 any, 1 first, 3 third
    private val include: List<String>,
    private val exclude: List<String>,
    val important: Boolean,
    private val matchCase: Boolean,
    regex: String?,
) {
    private val re by lazy(LazyThreadSafetyMode.PUBLICATION) { regex?.let { runCatching { Regex(it, if (matchCase) setOf() else setOf(RegexOption.IGNORE_CASE)) }.getOrNull() } }
    private val isRegex = regex != null
    private val segments = if (isRegex) emptyList() else pattern.split('*').let { if (it.size > 1) it.filterIndexed { i, s -> s.isNotEmpty() || i == 0 && (hostAnchor || startAnchor) } else it }

    fun matches(url: String, raw: String, host: String, doc: String, type: Int, third: Boolean): Boolean {
        if (types and type == 0) return false
        if (party == 1 && third || party == 3 && !third) return false
        if (include.isNotEmpty() && include.none { domainMatches(doc, it) }) return false
        if (exclude.isNotEmpty() && exclude.any { domainMatches(doc, it) }) return false
        if (isRegex) return re?.containsMatchIn(raw) ?: false
        val u = if (matchCase) raw else url
        if (segments.isEmpty()) return true
        if (startAnchor) return tail(u, 0, true)
        if (hostAnchor) {
            val hs = u.indexOf("://") + 3
            var at = hs
            while (at >= hs && at < hs + host.length) {
                if (tail(u, at, true)) return true
                val dot = u.indexOf('.', at)
                if (dot < 0 || dot >= hs + host.length) return false
                at = dot + 1
            }
            return false
        }
        return tail(u, 0, false)
    }

    /** Do the segments follow one another from `from` (the first exactly there, if `fixed`)? */
    private fun tail(u: String, from: Int, fixed: Boolean): Boolean {
        var pos = from
        for ((i, s) in segments.withIndex()) {
            val last = i == segments.lastIndex
            if (i == 0 && fixed) {
                pos = at(u, pos, s)
                if (pos < 0) return false
                if (last && endAnchor && pos != u.length) return false
            } else if (last && endAnchor) {
                val start = u.length - s.length
                return (start >= pos && at(u, start, s) == u.length) || (s.endsWith('^') && start + 1 >= pos && at(u, start + 1, s) == u.length)
            } else {
                var p = pos
                var end = -1
                while (p <= u.length) {
                    end = at(u, p, s)
                    if (end >= 0) break
                    p++
                }
                if (end < 0) return false
                pos = end
            }
        }
        return true
    }

    /** End of `s` matched at `p`, or -1. `^` is a separator or the end of the address. */
    private fun at(u: String, p: Int, s: String): Int {
        var i = p
        for (k in s.indices) {
            val c = s[k]
            if (i >= u.length) return if (c == '^' && k == s.lastIndex) u.length else -1
            if (c == '^') { if (!isSep(u[i])) return -1 } else if (u[i] != c) return -1
            i++
        }
        return i
    }
}

/** ABP / uBlock Origin list syntax → fast lookups. Immutable once built, so any thread may ask. */
class FilterEngine private constructor(b: Builder) {
    private val blockHosts: Set<String> = b.blockHosts
    private val blocks = b.blocks
    private val allows = b.allows
    private val pageAllows = b.pageAllows
    private val genericHideOff = b.genericHideOff
    private val generic: Map<String, List<String>> = b.generic
    private val genericAlways: List<String> = b.genericAlways
    private val specific: Map<String, List<String>> = b.specific
    private val unhide: Map<String, Set<String>> = b.unhide
    private val unhideAll: Set<String> = b.unhideAll
    val size = b.count

    class Index {
        private val byToken = HashMap<String, MutableList<NetFilter>>()
        private val rest = ArrayList<NetFilter>()
        fun add(token: String?, f: NetFilter) { if (token == null) rest += f else byToken.getOrPut(token) { ArrayList(1) } += f }
        inline fun any(tokens: List<String>, test: (NetFilter) -> Boolean): Boolean {
            for (t in tokens) lookup(t)?.let { l -> for (f in l) if (test(f)) return true }
            for (f in others()) if (test(f)) return true
            return false
        }
        fun lookup(t: String): List<NetFilter>? = byToken[t]
        fun others(): List<NetFilter> = rest
    }

    fun shouldBlock(rawUrl: String, docHost: String, type: Int): Boolean {
        val url = rawUrl.lowercase()
        val host = hostOf(url)
        if (host.isEmpty()) return false
        val third = siteOf(host) != siteOf(docHost)
        val tokens = tokens(url)
        var important = false
        val blocked = blocks.any(tokens) { f -> f.matches(url, rawUrl, host, docHost, type, third).also { if (it && f.important) important = true } } || hostBlocked(host)
        if (!blocked) return false
        if (important) return true
        return !allows.any(tokens) { it.matches(url, rawUrl, host, docHost, type, third) }
    }

    /** `@@||site^$document`: leave this whole page alone. */
    fun pageAllowed(pageUrl: String): Boolean {
        val url = pageUrl.lowercase()
        val host = hostOf(url)
        return pageAllows.any(tokens(url)) { it.matches(url, pageUrl, host, host, ReqType.ALL, false) }
    }

    private fun hostBlocked(host: String): Boolean {
        var h = host
        while (true) {
            if (h in blockHosts) return true
            val dot = h.indexOf('.')
            if (dot < 0) return false
            h = h.substring(dot + 1)
        }
    }

    private fun parents(host: String): List<String> = buildList {
        var h = host
        while (true) {
            add(h)
            val dot = h.indexOf('.')
            if (dot < 0) break
            h = h.substring(dot + 1)
        }
        add(siteOf(host).substringBefore('.') + ".*")
    }

    private fun unhidden(host: String): Set<String> = parents(host).flatMapTo(HashSet(unhideAll)) { unhide[it].orEmpty() }

    /** Selectors to hide on this site straight away. */
    fun cosmetics(host: String): List<String> {
        val not = unhidden(host)
        val out = LinkedHashSet<String>()
        for (d in parents(host)) specific[d]?.let(out::addAll)
        if (!genericOff(host)) out.addAll(genericAlways)
        return out.filter { it !in not }
    }

    /** Selectors for the class names / ids that turned up in the page (".x", "#y"). */
    fun cosmeticsFor(host: String, names: List<String>): List<String> {
        if (genericOff(host)) return emptyList()
        val found = names.flatMap { generic[it].orEmpty() }
        if (found.isEmpty()) return found
        val not = unhidden(host)
        return found.filter { it !in not }
    }

    private fun genericOff(host: String): Boolean {
        val url = "https://$host/"
        return genericHideOff.any(tokens(url)) { it.matches(url, url, host, host, ReqType.ALL, false) }
    }

    class Builder {
        internal val blockHosts = HashSet<String>()
        internal val blocks = Index()
        internal val allows = Index()
        internal val pageAllows = Index()
        internal val genericHideOff = Index()
        internal val generic = HashMap<String, MutableList<String>>()
        internal val genericAlways = ArrayList<String>()
        internal val specific = HashMap<String, MutableList<String>>()
        internal val unhide = HashMap<String, MutableSet<String>>()
        internal val unhideAll = HashSet<String>()
        internal var count = 0
        private val bad = HashSet<String>()

        /** Add whole lists; `$badfilter` lines in any of them switch the filter they name off. */
        fun addAll(lists: List<Sequence<String>>): Builder {
            val network = ArrayList<String>()
            for (list in lists) {
                val skip = ArrayDeque<Boolean>()
                for (raw in list) {
                    val line = raw.trim()
                    if (line.startsWith("!#")) {
                        when {
                            line.startsWith("!#if") -> skip.addLast(!condition(line.substring(4).trim()))
                            line.startsWith("!#else") && skip.isNotEmpty() -> skip.addLast(!skip.removeLast())
                            line.startsWith("!#endif") -> skip.removeLastOrNull()
                        }
                        continue
                    }
                    if (line.isEmpty() || line[0] == '!' || line[0] == '[' || skip.any { it }) continue
                    if (cosmetic(line)) continue
                    if (line.contains("badfilter")) bad += line.replace(Regex("[,$]badfilter$"), "").replace("badfilter,", "") else network += line
                }
            }
            for (l in network) if (l !in bad) network(l)
            return this
        }

        fun build() = FilterEngine(this)

        private fun condition(expr: String): Boolean = expr.trim('(', ')').split("||").any { or ->
            or.split("&&").all { t ->
                val name = t.trim().trim('(', ')')
                if (name.startsWith("!")) !known(name.drop(1)) else known(name)
            }
        }
        private fun known(n: String) = n == "env_chromium" || n == "env_mobile" || n == "true"

        /** True if the line is a cosmetic (or scriptlet, HTML…) filter, used or not. */
        private fun cosmetic(line: String): Boolean {
            val m = MARK.find(line) ?: return false
            if (m.range.first > 0 && line[0] == '/' ) return false // a regex network filter
            val kind = m.value
            val selector = line.substring(m.range.last + 1).trim()
            if (kind != "##" && kind != "#@#") return true // procedural, snippets, CSS injection
            if (selector.isEmpty() || selector.startsWith("+js") || selector.startsWith("^") || PROCEDURAL.containsMatchIn(selector)) return true
            val domains = line.substring(0, m.range.first).lowercase().split(',').filter { it.isNotBlank() }
            if (kind == "#@#") {
                if (domains.isEmpty()) unhideAll += selector else for (d in domains) unhide.getOrPut(d) { HashSet(2) } += selector
                return true
            }
            count++
            val on = domains.filter { !it.startsWith("~") }
            for (d in domains) if (d.startsWith("~")) unhide.getOrPut(d.drop(1)) { HashSet(2) } += selector
            if (on.isNotEmpty()) for (d in on) specific.getOrPut(d) { ArrayList(1) } += selector
            else {
                val key = SIMPLE.find(selector)?.value
                if (key != null && !selector.contains(',')) generic.getOrPut(key) { ArrayList(1) } += selector else genericAlways += selector
            }
            return true
        }

        private fun network(lineIn: String) {
            var line = lineIn
            val allow = line.startsWith("@@")
            if (allow) line = line.drop(2)
            var types = 0
            var not = 0
            var party = 0
            var important = false
            var matchCase = false
            var page = false
            var ghide = false
            val include = ArrayList<String>(0)
            val exclude = ArrayList<String>(0)

            // Where the options start. In "/regex$/$script,ipaddress=/^1\.2$/" only the "/$" before a
            // word counts: taking the whole line for a regex would make its "|" match nearly everything.
            val regexEnd = if (line.startsWith("/")) REGEX_OPTIONS.find(line, 1)?.range?.first else null
            val dollar = if (regexEnd != null) regexEnd + 1 else if (line.startsWith("/") && line.endsWith("/") && line.length > 2) -1 else line.lastIndexOf('$')
            if (dollar >= 0 && dollar < line.length - 1 && (regexEnd != null || !line.substring(dollar + 1).contains('/'))) {
                for (o in line.substring(dollar + 1).split(',')) {
                    val opt = o.trim().lowercase()
                    val name = opt.removePrefix("~").substringBefore('=')
                    val neg = opt.startsWith("~")
                    val bit = when (name) {
                        "script" -> ReqType.SCRIPT
                        "image" -> ReqType.IMAGE
                        "stylesheet", "css" -> ReqType.CSS
                        "xmlhttprequest", "xhr" -> ReqType.XHR
                        "subdocument", "frame" -> ReqType.FRAME
                        "font" -> ReqType.FONT
                        "media" -> ReqType.MEDIA
                        "other", "object" -> ReqType.OTHER
                        "ping", "beacon" -> ReqType.PING
                        "websocket" -> ReqType.SOCKET
                        "all" -> ReqType.ALL
                        else -> 0
                    }
                    when {
                        bit != 0 -> if (neg) not = not or bit else types = types or bit
                        name == "third-party" || name == "3p" || name == "strict3p" -> party = if (neg) 1 else 3
                        name == "first-party" || name == "1p" || name == "strict1p" -> party = if (neg) 3 else 1
                        name == "domain" || name == "from" -> for (d in opt.substringAfter('=').split('|')) if (d.startsWith("~")) exclude += d.drop(1) else if (d.isNotEmpty()) include += d
                        name == "important" -> important = true
                        name == "match-case" -> matchCase = true
                        name == "document" || name == "doc" -> if (allow) page = true else if (types == 0) return
                        name == "generichide" || name == "ghide" || name == "elemhide" || name == "ehide" -> if (allow) ghide = true else return
                        name == "redirect" || name == "empty" || name == "mp4" || name == "_" || name.isEmpty() -> Unit
                        else -> return // csp, removeparam, popup…: nothing WebView lets us do
                    }
                }
                line = line.substring(0, dollar)
            }
            if (types == 0) types = ReqType.ALL and not.inv()
            if (line.isEmpty() && include.isEmpty()) return
            count++

            val target = when { page -> pageAllows; ghide -> genericHideOff; allow -> allows; else -> blocks }
            if (line.length > 2 && line.startsWith("/") && line.endsWith("/")) {
                target.add(null, NetFilter("", false, false, false, types, party, include, exclude, important, matchCase, line.substring(1, line.length - 1)))
                return
            }
            val hostAnchor = line.startsWith("||")
            if (target === blocks && hostAnchor && !important && types == ReqType.ALL && party == 0 && include.isEmpty() && exclude.isEmpty()) {
                val h = line.substring(2).removeSuffix("^")
                if (line.endsWith("^") && h.isNotEmpty() && h.all { it.isLetterOrDigit() || it == '.' || it == '-' }) {
                    blockHosts += h.lowercase()
                    return
                }
            }
            if (hostAnchor) line = line.drop(2)
            val startAnchor = !hostAnchor && line.startsWith("|")
            if (startAnchor) line = line.drop(1)
            val endAnchor = line.endsWith("|")
            if (endAnchor) line = line.dropLast(1)
            if (!hostAnchor && !startAnchor) line = line.trimStart('*')
            if (!endAnchor) line = line.trimEnd('*')
            val pattern = if (matchCase) line else line.lowercase()
            target.add(
                bestToken(pattern.lowercase(), hostAnchor || startAnchor, endAnchor),
                NetFilter(pattern, hostAnchor, startAnchor, endAnchor, types, party, include, exclude, important, matchCase, null),
            )
        }

        /** The longest word every matching address must contain whole. */
        private fun bestToken(p: String, fixedStart: Boolean, fixedEnd: Boolean): String? {
            var best: String? = null
            var i = 0
            while (i < p.length) {
                if (!isTokenChar(p[i])) { i++; continue }
                val s = i
                while (i < p.length && isTokenChar(p[i])) i++
                val left = if (s == 0) fixedStart else p[s - 1] != '*'
                val right = if (i == p.length) fixedEnd else p[i] != '*'
                val t = p.substring(s, i)
                if (left && right && t.length > 1 && t !in COMMON && t.length > (best?.length ?: 0)) best = t
            }
            return best
        }
    }

    companion object {
        private val MARK = Regex("#@?[?$%]?#|#@?\\$\\?#")
        private val REGEX_OPTIONS = Regex("(?<!\\\\)/\\$(?=~?[a-z0-9_-]+(?:[=,]|$))")
        private val PROCEDURAL = Regex(":(has-text|contains|upward|remove|remove-attr|remove-class|matches-[a-z-]+|xpath|style|nth-ancestor|min-text-length|watch-attr|others|if|if-not|-abp-[a-z-]+)\\b|^\\{|\\{.*\\}")
        private val SIMPLE = Regex("^[.#][A-Za-z_][\\w-]*")

        fun tokens(url: String): List<String> {
            val out = ArrayList<String>(24)
            var i = 0
            while (i < url.length) {
                if (!isTokenChar(url[i])) { i++; continue }
                val s = i
                while (i < url.length && isTokenChar(url[i])) i++
                if (i - s > 1) out += url.substring(s, i)
            }
            return out
        }
    }
}
