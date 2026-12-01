import Foundation
import WebKit

/// What a canvas page may reach: its host on loopback, other loopback
/// servers, Tailscale (`*.ts.net` and `100.64.0.0/10`), and unpkg. Nothing
/// else loads, whatever the page's code does.
///
/// The host's CSP header says the same; this content rule list is the layer
/// the page cannot touch. WebKit's `url-filter` has no `|`, so each host is
/// its own rule.
///
/// A project can allow more HTTPS hosts for a canvas (an assistant's
/// `config.canvas.allowDomains`). The host decides and sends them as
/// ready-made patterns (`allowPatterns`); this side only adds them, and
/// takes nothing but `^https://` patterns.
enum CanvasLockdown {
    static let identifier = "luca-canvas-v1"

    /// Host patterns, each after `^<scheme>://`.
    static let hostPatterns: [String] = [
        #"127\.0\.0\.1[:/]"#,
        #"localhost[:/]"#,
        #"\[::1\][:/]"#,
        #"[^/]*\.ts\.net[:/]"#,
        // 100.64.0.0/10, the Tailscale range, in parts.
        #"100\.6[4-9]\.[0-9]+\.[0-9]+[:/]"#,
        #"100\.[7-9][0-9]\.[0-9]+\.[0-9]+[:/]"#,
        #"100\.1[01][0-9]\.[0-9]+\.[0-9]+[:/]"#,
        #"100\.12[0-7]\.[0-9]+\.[0-9]+[:/]"#,
    ]

    /// Every allowed URL start, as a regular expression.
    static var allowedPatterns: [String] { allowedPatterns(extra: []) }

    /// The host's patterns this side takes: HTTPS starts only, no `|`. Pure.
    static func usable(_ extra: [String]) -> [String] {
        var out: [String] = []
        for pattern in extra where pattern.hasPrefix("^https://") && !pattern.contains("|") && !out.contains(pattern) {
            out.append(pattern)
        }
        return out
    }

    /// The fixed starts plus a canvas's own allowed hosts. Pure.
    static func allowedPatterns(extra: [String]) -> [String] {
        var out: [String] = []
        for host in hostPatterns {
            out.append("^https?://" + host)
            out.append("^wss?://" + host)
        }
        out.append(#"^https://unpkg\.com/"#)
        out.append("^data:")
        out.append("^blob:")
        out.append("^about:")
        return out + usable(extra)
    }

    /// The rule list: block everything, then let the allowed starts through.
    static var rulesJSON: String { rulesJSON(extra: []) }

    static func rulesJSON(extra: [String]) -> String {
        var rules: [[String: Any]] = [["trigger": ["url-filter": ".*"], "action": ["type": "block"]]]
        for pattern in allowedPatterns(extra: extra) {
            rules.append(["trigger": ["url-filter": pattern], "action": ["type": "ignore-previous-rules"]])
        }
        let data = (try? JSONSerialization.data(withJSONObject: rules, options: [.sortedKeys])) ?? Data("[]".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    /// The same check in Swift, for frame navigations. Pure.
    static func allows(_ url: URL) -> Bool { allows(url, extra: []) }

    static func allows(_ url: URL, extra: [String]) -> Bool {
        let text = url.absoluteString
        return allowedPatterns(extra: extra).contains { text.range(of: $0, options: .regularExpression) != nil }
    }

    /// The rule list's id: the fixed one, or that plus a hash of the extra
    /// patterns, so each set of hosts is its own compiled list. Pure.
    static func identifier(extra: [String]) -> String {
        let use = usable(extra)
        guard !use.isEmpty else { return identifier }
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in use.joined(separator: "\n").utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
        return "\(identifier)-\(String(hash, radix: 16))"
    }

    @MainActor private static var compiled: [String: WKContentRuleList] = [:]
    @MainActor private static var compiling: [String: Task<WKContentRuleList, Error>] = [:]

    /// The compiled rule list for a set of extra patterns, made once per run.
    @MainActor
    static func ruleList(extra: [String] = []) async throws -> WKContentRuleList {
        let id = identifier(extra: extra)
        if let list = compiled[id] { return list }
        if let task = compiling[id] { return try await task.value }
        let json = rulesJSON(extra: extra)
        let task = Task { @MainActor () throws -> WKContentRuleList in
            guard let store = WKContentRuleListStore.default() else { throw CanvasError.noRuleStore }
            return try await withCheckedThrowingContinuation { (done: CheckedContinuation<WKContentRuleList, Error>) in
                store.compileContentRuleList(forIdentifier: id, encodedContentRuleList: json) { list, error in
                    if let list { done.resume(returning: list) } else { done.resume(throwing: error ?? CanvasError.noRuleStore) }
                }
            }
        }
        compiling[id] = task
        defer { compiling[id] = nil }
        let list = try await task.value
        compiled[id] = list
        return list
    }
}

enum CanvasError: LocalizedError {
    case noRuleStore
    var errorDescription: String? { "WebKit could not compile the canvas lockdown rules" }
}
