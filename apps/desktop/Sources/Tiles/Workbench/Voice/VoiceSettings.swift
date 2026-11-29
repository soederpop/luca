import Foundation
import Yams

/// The `voice:` section of `~/.luca/desktop/settings.yml`:
///
///     voice:
///       stt: whisper        # a model-providers.yml id, openai, or whisper-cli[:model]
///       tts: kokoro         # a model-providers.yml id, openai, elevenlabs, voicebox
///       voice: af_heart
///       language: en
///       bargeIn: auto       # auto (on with headphones), on, off
///
/// Every field is optional: the host picks its own defaults. The app only
/// passes them on, in the `/voice` socket's query.
struct VoiceSettings: Equatable {
    enum BargeIn: String { case auto, on, off }

    var stt: String?
    var tts: String?
    var voice: String?
    var language: String?
    var bargeIn: BargeIn = .auto

    static func parse(_ yaml: String?) -> VoiceSettings {
        guard let yaml, let root = (try? Yams.load(yaml: yaml)) as? [String: Any],
              let section = root["voice"] as? [String: Any] else { return VoiceSettings() }
        func text(_ key: String) -> String? {
            if let s = section[key] as? String { return s.isEmpty ? nil : s }
            if let n = section[key] as? NSNumber { return n.stringValue }
            return nil
        }
        var out = VoiceSettings(stt: text("stt"), tts: text("tts"), voice: text("voice"), language: text("language"))
        if let b = section["bargeIn"] as? Bool { out.bargeIn = b ? .on : .off }
        else if let s = text("bargeIn"), let b = BargeIn(rawValue: s.lowercased()) { out.bargeIn = b }
        return out
    }

    /// The settings file as it is now.
    @MainActor static func load() -> VoiceSettings {
        parse(try? String(contentsOf: ProjectHub.settings, encoding: .utf8))
    }

    /// The `/voice` socket's query for one chat.
    func queryItems(assistant: String, conversationId: String) -> [URLQueryItem] {
        var items = [URLQueryItem(name: "assistant", value: assistant), URLQueryItem(name: "conversationId", value: conversationId)]
        for (name, value) in [("stt", stt), ("tts", tts), ("voice", voice), ("language", language)] {
            if let value { items.append(URLQueryItem(name: name, value: value)) }
        }
        return items
    }
}
