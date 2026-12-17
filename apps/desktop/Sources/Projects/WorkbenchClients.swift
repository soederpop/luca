import Foundation

/// `GET /clients`: the client classes of the project's registry, and the
/// instances the clients tile lists (`src/workbench/clients.ts`).
struct WorkbenchClients: Decodable, Equatable {
    struct Option: Decodable, Equatable {
        let name: String
        let type: String
        let description: String
    }

    struct Kind: Decodable, Equatable {
        let id: String
        /// `clients.rest`.
        let title: String
        let summary: String
        let options: [Option]
        /// What the create prompt says.
        let optionsHint: String
        /// A rest client: its calls log as HTTP, and the tile can send raw requests.
        let rest: Bool
        /// `helper/clients/rest`: the inspector tile.
        let address: String
        let instances: Int
        var origin: WorkbenchOrigin? = nil
    }

    struct Instance: Decodable, Equatable {
        let key: String
        let id: String
        /// `rest api.example.com`.
        let title: String
        let baseURL: String?
        let rest: Bool
        /// `workbench` (made in the tile) or `project` (the project's code made it).
        let by: String
        let optionsText: String
        let calls: Int
        let failures: Int
        let lastStatus: Int?
        let lastAt: Double?
        let address: String
    }

    let kinds: [Kind]
    let instances: [Instance]
    let text: String
}

/// A body, a query or a result, shaped by the host: text, and a tree when it is an object.
struct WorkbenchClientPayload: Decodable, Equatable {
    /// `json`, `text` or `empty`.
    let kind: String
    let text: String
    let tree: WorkbenchTreeNode?
}

/// One call in a client's log. `http` for a rest client's request; `event`
/// for any other event a client emitted. Redacted by the host.
struct WorkbenchClientLogEntry: Decodable, Equatable, Identifiable {
    let id: String
    let kind: String
    let at: Double
    let ok: Bool
    let pending: Bool
    var method: String? = nil
    var url: String? = nil
    var fullUrl: String? = nil
    var status: Int? = nil
    var statusText: String? = nil
    /// `2xx` … `5xx`, `cache`, `error`, `pending`.
    var statusClass: String? = nil
    var ms: Int? = nil
    var cached: Bool? = nil
    var error: String? = nil
    var requestHeaders: [WorkbenchResponse.Header]? = nil
    var params: WorkbenchClientPayload? = nil
    var body: WorkbenchClientPayload? = nil
    var responseHeaders: [WorkbenchResponse.Header]? = nil
    var response: WorkbenchClientPayload? = nil
    /// HTTP entries: the request as a line the send prompt reads back.
    var line: String? = nil
    /// Event entries: the event's name and its arguments as text.
    var name: String? = nil
    var text: String? = nil
}

/// `GET /clients/<key>`: one instance, its methods and its call log, newest first.
struct WorkbenchClientDetail: Decodable, Equatable {
    let instance: WorkbenchClients.Instance
    let summary: String
    let methods: [WorkbenchHelper.Method]
    var log: [WorkbenchClientLogEntry]
    /// The console scope where `api` is this instance.
    let consoleSession: String
}

/// `POST /clients/<key>/call`: a named method's answer.
struct WorkbenchClientCallResult: Decodable, Equatable {
    let ok: Bool
    let call: String?
    let result: WorkbenchClientPayload?
    let error: String?
    let ms: Int?
}

/// `POST /clients/openapi/inspect`: what an OpenAPI spec offers.
struct WorkbenchAPISpec: Decodable, Equatable {
    struct Call: Decodable, Equatable, Identifiable {
        /// `GET /pets/{petId}`.
        let id: String
        let method: String
        let path: String
        /// The method it becomes, unless renamed.
        let name: String
        let summary: String
        let group: String
        let deprecated: Bool
    }

    /// The address as the host completed it.
    let url: String
    let title: String
    let version: String
    let description: String
    /// Empty when the spec names no server.
    let baseURL: String
    let suggestedName: String
    /// In group order, as drawn.
    let calls: [Call]
    let text: String
}

/// A new client to preview or write (`POST /clients/openapi/preview|apply`).
struct WorkbenchNewClientRequest: Encodable, Equatable {
    var url: String
    var name: String
    var baseURL: String
    /// Call ids.
    var calls: [String]
    /// Method names by call id, for the renamed ones.
    var names: [String: String]
    /// The person said yes to replacing the file that is there.
    var overwrite = false
}

/// The file a new client would be, for the code view.
struct WorkbenchNewClient: Decodable, Equatable {
    struct Method: Decodable, Equatable {
        let id: String
        let name: String
        let signature: String
    }

    /// As shown: `shop/clients/bike-shop.ts`.
    let file: String
    let blocked: String?
    let notes: [String]
    /// The registry id: `bikeShop`.
    let id: String
    let code: String
    let methods: [Method]
    let env: [String]
}

/// The answer to a write: the instance to open, or a restart when the file
/// replaced a loaded client. Not `ok`: nothing was written, and `question`
/// asks whether to replace the file that is there.
struct WorkbenchNewClientWritten: Decodable, Equatable {
    let ok: Bool
    let key: String?
    let restart: Bool?
    let text: String?
    let question: String?
}

extension WorkbenchClient {
    /// Read an OpenAPI spec. `again` fetches it a second time.
    func inspectSpec(_ url: String, again: Bool = false) async throws -> WorkbenchAPISpec {
        struct Body: Encodable { let url: String; let again: Bool }
        return try await post("/clients/openapi/inspect", Body(url: url, again: again))
    }

    func previewNewClient(_ request: WorkbenchNewClientRequest) async throws -> WorkbenchNewClient {
        try await post("/clients/openapi/preview", request)
    }

    func writeNewClient(_ request: WorkbenchNewClientRequest) async throws -> WorkbenchNewClientWritten {
        try await post("/clients/openapi/apply", request)
    }

    func clients() async throws -> WorkbenchClients {
        try await get("/clients")
    }

    /// Make a client. `options` is what the user typed; the host reads it.
    func createClient(_ id: String, options: String) async throws -> WorkbenchClients.Instance {
        struct Body: Encodable { let id: String; let options: String }
        struct Answer: Decodable { let instance: WorkbenchClients.Instance }
        let answer: Answer = try await post("/clients/create", Body(id: id, options: options))
        return answer.instance
    }

    func clientDetail(_ key: String) async throws -> WorkbenchClientDetail {
        try await get(Self.path("clients", key))
    }

    func removeClient(_ key: String) async throws {
        _ = try await request("POST", Self.path("clients", key, "remove"), body: Data("{}".utf8))
    }

    func clearClientLog(_ key: String) async throws {
        _ = try await request("POST", Self.path("clients", key, "clear"), body: Data("{}".utf8))
    }

    func callClient(_ key: String, method: String, args: String) async throws -> WorkbenchClientCallResult {
        struct Body: Encodable { let method: String; let args: String }
        return try await post(Self.path("clients", key, "call"), Body(method: method, args: args))
    }

    /// Send a request as the user typed it (`POST /bikes {"color":"red"}`);
    /// the host reads the line. Throws `WorkbenchError.http(409, …)` when it
    /// would change data off this Mac and `confirmed` is false.
    func sendClient(_ key: String, line: String, confirmed: Bool) async throws {
        struct Body: Encodable { let line: String; let confirmed: Bool }
        struct Answer: Decodable { let ok: Bool; let error: String? }
        let answer: Answer = try await post(Self.path("clients", key, "send"), Body(line: line, confirmed: confirmed))
        if !answer.ok { throw WorkbenchError.http(500, answer.error ?? "The request failed") }
    }
}
