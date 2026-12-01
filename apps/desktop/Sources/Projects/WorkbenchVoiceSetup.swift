import Foundation

/// `GET /voice/setup`: the speech engines this machine has, which ones a
/// chat uses, and how to get the rest. The host reads it all from the
/// `voiceProviders` feature; the app draws it as sent.
struct WorkbenchVoiceSetup: Decodable, Equatable {
    struct Engine: Decodable, Equatable, Identifiable {
        /// The spec a chat names: `kokoro`, `elevenlabs`, `whisper-cli`.
        let id: String
        /// `stt` or `tts`.
        let kind: String
        let label: String
        /// `openai-audio`, `whisper-cli`, `elevenlabs`, `voicebox`, `telnyx`.
        let engine: String
        let `where`: String
        /// `ready`, `needs key`, `not running`, `not installed`.
        let status: String
        let statusText: String
        /// Declared in the machine's model-providers.yml: it can be removed.
        let configured: Bool
        /// The key the tile can save for it.
        let keyEnv: String?
        /// The guide that says how to get it.
        let guide: String?
        /// `stt:kokoro`: the same id can be both kinds.
        var key: String { "\(kind):\(id)" }
    }
    struct Guide: Decodable, Equatable, Identifiable {
        struct Link: Decodable, Equatable {
            let title: String
            let url: String
        }
        let id: String
        let kinds: [String]
        let label: String
        let summary: String
        /// `key`, `server`, `app`, `install`.
        let needs: String
        let keyEnv: String?
        let link: Link
        let command: String?
        /// A `TerminalContent.startCommands` name that installs it.
        let terminal: String?
        /// One of its engines runs now.
        let ready: Bool
    }
    struct Preferences: Decodable, Equatable {
        var stt: String? = nil
        var tts: String? = nil
        var voice: String? = nil
        var language: String? = nil
    }
    struct Active: Decodable, Equatable {
        let stt: String?
        let tts: String?
        let voice: String?
    }

    let preferences: Preferences
    let active: Active
    let engines: [Engine]
    let guides: [Guide]
    let configFile: String
    let preferencesFile: String

    func engines(_ kind: String) -> [Engine] { engines.filter { $0.kind == kind } }
}

/// The answer to every voice setup write.
struct WorkbenchVoiceChange: Decodable {
    let view: WorkbenchVoiceSetup
    var file: String? = nil
    var id: String? = nil
}

/// `POST /voice/sample`: a spoken line as WAV.
struct WorkbenchVoiceSample: Decodable {
    let engine: String
    let voice: String
    let ms: Int
    /// Base64 WAV.
    let wav: String
}

/// `GET /voice/voices?tts=`.
struct WorkbenchVoiceList: Decodable {
    struct Voice: Decodable, Equatable {
        let id: String
        let label: String
    }
    let voices: [Voice]
    var error: String? = nil
}

extension WorkbenchClient {
    func voiceSetup() async throws -> WorkbenchVoiceSetup { try await get("/voice/setup") }

    func voiceVoices(tts: String) async throws -> WorkbenchVoiceList {
        let query = tts.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? tts
        return try await get("/voice/voices?tts=\(query)")
    }

    /// Fields left out stay; an empty string goes back to the default.
    func voiceChoose(_ changes: [String: String]) async throws -> WorkbenchVoiceChange {
        try await post("/voice/choose", changes)
    }

    /// The key goes to the host once, over localhost. The answer never has it.
    func voiceSetKey(engine: String, value: String) async throws -> WorkbenchVoiceChange {
        try await post("/voice/key", ["engine": engine, "value": value])
    }

    func voiceAddServer(_ fields: [String: String]) async throws -> WorkbenchVoiceChange {
        try await post("/voice/add", fields)
    }

    func voiceRemove(id: String) async throws -> WorkbenchVoiceChange {
        try await post("/voice/remove", ["id": id])
    }

    func voiceSample(tts: String?, voice: String?) async throws -> WorkbenchVoiceSample {
        var body: [String: String] = [:]
        if let tts { body["tts"] = tts }
        if let voice { body["voice"] = voice }
        return try await post("/voice/sample", body)
    }
}
