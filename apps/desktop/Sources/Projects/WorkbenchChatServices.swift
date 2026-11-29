import Foundation

/// `GET /chat-services`: the chat service instances the workbench host runs
/// for this project (`src/workbench/chat-services.ts`).
struct WorkbenchChatServices: Decodable, Equatable {
    struct Instance: Decodable, Equatable {
        let key: String
        /// `chat :4410`.
        let title: String
        /// `starting`, `listening`, `stopped`, `failed`.
        let status: String
        let port: Int?
        let host: String
        /// `http://127.0.0.1:4410`: a chatService client's `baseURL`.
        let url: String?
        /// `ws://127.0.0.1:4410/api/chat/ws`.
        let wsUrl: String?
        let healthUrl: String?
        /// `http://127.0.0.1:4410/`: the example chat page the instance serves.
        /// Nil from a host that has none.
        let exampleUrl: String?
        /// The assistants this instance offers.
        let assistants: [String]
        let defaultAssistant: String
        /// `inline` or `process`.
        let isolation: String
        /// A token is set. The host never sends its value.
        let hasToken: Bool
        let sessions: Int
        let connections: Int
        let runningTurns: Int
        let error: String?
    }
    let instances: [Instance]
    let isolations: [String]
    let defaultIsolation: String
    /// One line when the project's luca lacks an option the tile sets.
    let notice: String?
    let text: String
}

/// `GET /chat-services/<key>/sessions`: the sessions one instance holds now.
struct WorkbenchChatServiceSessions: Decodable, Equatable {
    struct Session: Decodable, Equatable {
        let sessionId: String
        let assistant: String
        /// `idle` or `running`.
        let status: String
        let subscribers: Int
    }
    let key: String
    let title: String
    let sessions: [Session]
    let text: String
}

/// What `POST /chat-services/start` takes. Nil fields are left to the host:
/// a free port, no token.
struct WorkbenchChatServiceStart: Encodable, Equatable {
    var assistants: [String]
    var defaultAssistant: String
    var port: Int? = nil
    var token: String? = nil
    var isolation: String = "process"
}

extension WorkbenchClient {
    func chatServices() async throws -> WorkbenchChatServices {
        try await get("/chat-services")
    }

    /// Start a chat service. The answer is the new instance, still starting.
    func startChatService(_ start: WorkbenchChatServiceStart) async throws -> WorkbenchChatServices.Instance {
        struct Answer: Decodable { let instance: WorkbenchChatServices.Instance }
        let answer: Answer = try await post("/chat-services/start", start)
        return answer.instance
    }

    func stopChatService(_ key: String) async throws {
        _ = try await request("POST", Self.path("chat-services", key, "stop"), body: Data("{}".utf8))
    }

    func chatServiceSessions(_ key: String) async throws -> WorkbenchChatServiceSessions {
        try await get(Self.path("chat-services", key, "sessions"))
    }
}
