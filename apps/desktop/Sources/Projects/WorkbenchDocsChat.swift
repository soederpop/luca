import Foundation

// The host's shapes for docs, models, assistants and chat, decoded
// as sent. The host does the display work: titles, previews, field kinds,
// color slots, tool call text.

/// `GET /docs`: one stack per model, in the models file's order, `Base`
/// last as `Other`. The `docs/models/` files, when there are any, come first
/// as the `@models` stack. `notice` when the project has no collection.
struct WorkbenchDocs: Decodable, Equatable {
    struct Card: Decodable, Equatable {
        let id: String
        let title: String
        let subtitle: String
        let preview: String
        let badge: String
        let address: String
        /// For a `docs/models/` file: the model it defines.
        let model: String?
    }
    struct Stack: Decodable, Equatable {
        let id: String
        let title: String
        /// The model's color slot; -1 for `Base`.
        let slot: Int
        let count: Int
        let cards: [Card]
        /// A named tone (`kind:docs`) for a stack that is no model.
        let tone: String?
        /// The model definitions, not documents of a model.
        var isModelFiles: Bool { id == "@models" }
    }
    let rootDisplay: String
    let notice: String?
    let error: String?
    let count: Int
    let stacks: [Stack]
}

/// One frontmatter field of a model (`GET /docs/models`).
struct WorkbenchModelField: Decodable, Equatable, Identifiable {
    let name: String
    /// string, number, boolean, enum, array, date, object or value.
    let kind: String
    let typeText: String
    let required: Bool
    let `default`: String?
    let description: String?
    let options: [String]
    var id: String { name }
}

struct WorkbenchModel: Decodable, Equatable, Identifiable {
    let name: String
    let prefix: String
    let description: String
    let count: Int
    let slot: Int
    let fields: [WorkbenchModelField]
    let sections: [String]
    let relationships: [String]
    var id: String { name }
}

struct WorkbenchModels: Decodable, Equatable {
    let rootDisplay: String
    let notice: String?
    let error: String?
    let models: [WorkbenchModel]
}

/// `GET /docs/item`: the exact file, its digest (for the save), and the
/// frontmatter as fields in the model's order, then any the model does not name.
struct WorkbenchDoc: Decodable, Equatable {
    struct Field: Decodable, Equatable, Identifiable {
        let name: String
        let kind: String
        let typeText: String
        /// Nil when the doc does not set it.
        let value: String?
        let items: [String]
        let extra: Bool
        let required: Bool
        let description: String?
        var id: String { name }
    }
    let id: String
    let model: String
    let slot: Int
    let title: String
    let path: String
    let pathDisplay: String
    let file: String
    let digest: String
    let size: Int
    let sizeText: String
    let fields: [Field]
}

/// `POST /docs/save`. A 409 carries `view` with the file as it is now.
struct WorkbenchDocSaved: Decodable, Equatable {
    let ok: Bool?
    let unchanged: Bool?
    let view: WorkbenchDoc?
    let text: String?
    let error: String?
}

/// A past conversation, from `conversationHistory`.
struct WorkbenchConversation: Decodable, Equatable, Identifiable {
    let conversationId: String
    let thread: String
    let assistant: String
    let title: String
    let messageCount: Int
    let updatedAt: String
    let updatedText: String
    var id: String { assistant + "|" + conversationId }
}

/// `GET /assistants`.
struct WorkbenchAssistants: Decodable, Equatable {
    struct Assistant: Decodable, Equatable, Identifiable {
        let id: String
        let name: String
        let description: String
        let model: String?
        let provider: String?
        let modelText: String
        let toolCount: Int
        let tools: [String]
        let source: String?
        let folderDisplay: String
        let conversationCount: Int
        let lastText: String
        let slot: Int
        let error: String?
    }
    let notice: String?
    let historyDir: String
    let assistants: [Assistant]
    let recent: [WorkbenchConversation]
}

struct WorkbenchConversations: Decodable, Equatable {
    let assistant: String
    let conversations: [WorkbenchConversation]
}

/// One tool call as the host shapes it: the arguments and the result as text.
struct WorkbenchChatTool: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let argsText: String
    /// running, done or failed.
    let status: String
    let resultText: String?
    let ms: Int?
    /// Characters in the whole result; the host sends at most 4 000 of them in `resultText`. Older hosts send none.
    var resultSize: Int? = nil
    /// Why the assistant made the call, in its own words (evalCode's `purpose`). Older hosts send none.
    var purpose: String? = nil
    /// What it said it expects back (evalCode's `expectation`).
    var expectation: String? = nil
    /// The question card of an `askUser` call, drawn in place of the call.
    var card: WorkbenchChatCard? = nil
}

/// A card in a chat, drawn block by block as the host sends it
/// (`src/workbench/cards.ts`). The app knows no card by name: the host
/// decides what a card shows, checks the answer and writes the settled card.
struct WorkbenchChatCard: Decodable, Equatable, Identifiable {
    struct Option: Decodable, Equatable {
        let value: String
        let label: String
        var detail: String? = nil
        var recommended: Bool? = nil
    }
    struct Row: Decodable, Equatable {
        let label: String
        let value: String
    }
    struct Button: Decodable, Equatable {
        let value: String
        let label: String
        var tone: String? = nil
    }
    /// One block. `type` is text, fields, status, choice, input or buttons;
    /// only that type's fields are set.
    struct Block: Decodable, Equatable {
        let type: String
        /// choice, input: the key of this block in the answer's values.
        var id: String? = nil
        /// text: markdown. status: its line.
        var text: String? = nil
        var rows: [Row]? = nil
        /// status: a `WorkbenchStyle.toneColor` name.
        var tone: String? = nil
        /// status: 0 to 1.
        var progress: Double? = nil
        var label: String? = nil
        var options: [Option]? = nil
        var multiple: Bool? = nil
        /// choice: a text field for an answer that is no option (`<id>.other`).
        var other: Bool? = nil
        /// choice: a click on an option sends the card.
        var submit: Bool? = nil
        var placeholder: String? = nil
        var secret: Bool? = nil
        var multiline: Bool? = nil
        var buttons: [Button]? = nil

        var isField: Bool { type == "choice" || type == "input" }
    }

    let id: String
    var title: String? = nil
    var chip: String? = nil
    let blocks: [Block]
    /// open (its buttons work, nothing waits), waiting (a tool call waits
    /// for the answer), answered or cancelled (settled, read only).
    let status: String
    var answerText: String? = nil

    var waits: Bool { status == "waiting" }
    /// Its fields and buttons take input.
    var isLive: Bool { status == "waiting" || status == "open" }
}

/// What the person put into a live card's fields, before it is sent. The
/// host checks it; this only collects. Pure, so it is tested.
struct ChatCardForm: Equatable {
    private(set) var picked: [String: [String]] = [:]
    var texts: [String: String] = [:]

    /// A multiple choice starts with its recommended options picked.
    init(_ card: WorkbenchChatCard) {
        for block in card.blocks where block.type == "choice" && block.multiple == true {
            guard let id = block.id else { continue }
            let marked = (block.options ?? []).filter { $0.recommended == true }.map(\.value)
            if !marked.isEmpty { picked[id] = marked }
        }
    }

    func isPicked(_ block: WorkbenchChatCard.Block, _ value: String) -> Bool {
        picked[block.id ?? ""]?.contains(value) ?? false
    }

    /// A click on an option: a multiple choice toggles it, a single one takes it alone.
    mutating func pick(_ block: WorkbenchChatCard.Block, _ value: String) {
        guard let id = block.id else { return }
        guard block.multiple == true else { picked[id] = [value]; return }
        var list = picked[id] ?? []
        if let i = list.firstIndex(of: value) { list.remove(at: i) } else { list.append(value) }
        picked[id] = list.isEmpty ? nil : list
    }

    /// A typed answer to a single choice stands alone.
    mutating func clearPicks(_ block: WorkbenchChatCard.Block) {
        if let id = block.id { picked[id] = nil }
    }

    /// The answer's values: the picks per choice, a choice's free text as
    /// `<id>.other`, an input's text under its id. Empty ones are left out.
    func values(_ card: WorkbenchChatCard) -> [String: [String]] {
        var out: [String: [String]] = [:]
        for block in card.blocks {
            guard let id = block.id else { continue }
            if block.type == "choice" {
                if let list = picked[id], !list.isEmpty { out[id] = list }
                let other = (texts["\(id).other"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if block.other == true, !other.isEmpty { out["\(id).other"] = [other] }
            } else if block.type == "input" {
                let text = (texts[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { out[id] = [text] }
            }
        }
        return out
    }
}

/// `POST /chat/card`: the host took the answer, or says in one line why not.
struct WorkbenchChatCardAnswered: Decodable, Equatable {
    let ok: Bool?
    var error: String? = nil
    var cancelled: Bool? = nil
}

struct WorkbenchChatMessage: Decodable, Equatable, Identifiable {
    let id: String
    /// user or assistant.
    let role: String
    let text: String
    let tools: [WorkbenchChatTool]
    var aborted: Bool? = nil
    /// What the model thought on the way, as streamed. The host never saves
    /// it, so only turns this tile saw have it.
    var reasoning: String? = nil
    /// Files the person attached (user messages only).
    var attachments: [WorkbenchChatAttachment]? = nil
}

/// A file attached to a chat message, as the host saved it. `path` is from
/// the project folder (`.luca/attachments/<conversationId>/…`).
struct WorkbenchChatAttachment: Codable, Equatable, Hashable {
    let name: String
    let mime: String
    let path: String
    var sizeText: String? = nil
    /// The model saw it as a picture, not only as a path.
    var inline: Bool? = nil

    var isImage: Bool { mime.hasPrefix("image/") }
    var isVideo: Bool { mime.hasPrefix("video/") }
}

/// A conversation's own provider, model and effort (`settings`), and where
/// the next turn goes with them (`routing`). Empty means the assistant's own.
struct WorkbenchChatSettings: Codable, Equatable {
    var provider: String? = nil
    var model: String? = nil
    var reasoningEffort: String? = nil

    var isEmpty: Bool { (provider ?? "").isEmpty && (model ?? "").isEmpty && (reasoningEffort ?? "").isEmpty }
}

struct WorkbenchChatRouting: Codable, Equatable {
    var provider: String
    var model: String
    var reasoningEffort: String
}

/// `GET /chat/models`: the picker's rows.
struct WorkbenchChatModels: Decodable, Equatable {
    struct Own: Decodable, Equatable { let provider: String; let model: String; let text: String }
    struct Choice: Decodable, Equatable {
        let provider: String
        let model: String
        let title: String
        let detail: String
        let ready: Bool
    }
    let settings: WorkbenchChatSettings
    let routing: WorkbenchChatRouting
    let own: Own
    let efforts: [String]
    let choices: [Choice]
}

/// `GET /chat/export`: the conversation as a markdown file.
struct WorkbenchChatExport: Decodable, Equatable {
    let title: String
    let filename: String
    let markdown: String
}

struct WorkbenchChatDeleted: Decodable, Equatable {
    let ok: Bool?
    var error: String? = nil
}

/// `POST /chat/open`: the conversation as saved, and the reply in flight if any.
struct WorkbenchChatView: Decodable, Equatable {
    struct Live: Decodable, Equatable {
        let turnId: String
        let user: String
        let text: String
        let tools: [WorkbenchChatTool]
        var reasoning: String? = nil
        var attachments: [WorkbenchChatAttachment]? = nil
    }
    let ok: Bool?
    let error: String?
    let assistant: String?
    let conversationId: String?
    let thread: String?
    let title: String?
    let modelText: String?
    let tools: [String]?
    let messages: [WorkbenchChatMessage]?
    let busy: Bool?
    let live: Live?
    /// The cards pinned to this conversation (not the questions of tool calls).
    var cards: [WorkbenchChatCard]? = nil
    /// The tools added to this conversation only.
    var extensions: [WorkbenchChatExtension]? = nil
    /// Set on a tech support chat: the chat it may change.
    var target: WorkbenchChatTarget? = nil
    /// Set on a chat about an assistant: the one it builds.
    var about: WorkbenchChatAbout? = nil
    var settings: WorkbenchChatSettings? = nil
    var routing: WorkbenchChatRouting? = nil
    /// This conversation's computer use. Nil from a host that has none.
    var computerUse: WorkbenchChatComputerUse? = nil
    /// Why this chat takes no message now: the project's own app may be
    /// writing it. Nil when it takes one.
    var readOnly: String? = nil
}

/// One conversation's computer use (its own cua-driver), drawn as sent.
struct WorkbenchChatComputerUse: Decodable, Equatable {
    /// This chat asked for it.
    let enabled: Bool
    /// `off`, `connecting`, `connected` or `failed`.
    let status: String
    let toolCount: Int
    let error: String?
    /// The chip's few words: `on · 24 tools`.
    let label: String
    /// The chip's color: a `WorkbenchStyle.toneColor` name.
    let tone: String
    /// One line that says what the state means.
    let text: String
}

struct WorkbenchChatTarget: Codable, Equatable {
    let assistant: String
    let conversationId: String
}

/// The assistant a chat builds, when it was opened about one (`?about=`).
/// What a chat is about: an assistant (the editor's brief and tools) or a
/// helper (the inspector's brief). One or the other is set.
struct WorkbenchChatAbout: Codable, Equatable {
    struct Helper: Codable, Equatable {
        let registry: String
        let id: String
        /// `features.fs`.
        var title: String { "\(registry).\(id)" }
    }
    var assistant: String? = nil
    var helper: Helper? = nil
}

/// One set of tools added to a single conversation: a container feature
/// (all its tools, or `only` some), held to `folder` when set, made with
/// `options`. An invented set carries its `source`; the view's copy only
/// says `invented`.
struct WorkbenchChatExtension: Codable, Equatable {
    var feature: String
    var only: [String]? = nil
    var options: [String: JSONValue]? = nil
    var folder: String? = nil
    var source: String? = nil
    var description: String? = nil
    var invented: Bool? = nil

    var isInvented: Bool { source != nil || invented == true }

    /// A copy with one setting changed; nil or an empty value removes it.
    func with(only: [String]?) -> Self { var c = self; c.only = (only?.isEmpty ?? true) ? nil : only; return c }
    func with(folder: String?) -> Self { var c = self; c.folder = (folder?.isEmpty ?? true) ? nil : folder; return c }
    func with(option name: String, _ value: JSONValue?) -> Self {
        var c = self
        var options = c.options ?? [:]
        options[name] = value
        c.options = options.isEmpty ? nil : options
        return c
    }

    /// The text on the chat's header chip.
    var label: String {
        var text = feature
        if let only, !only.isEmpty { text += " · \(only.count) tool\(only.count == 1 ? "" : "s")" }
        if folder != nil { text += " · folder" }
        return text
    }
}

/// `GET /chat/extensions`: the features that have tools, and the list the conversation has.
struct WorkbenchChatExtensions: Decodable, Equatable {
    struct Feature: Decodable, Equatable {
        struct Tool: Decodable, Equatable {
            let name: String
            let description: String
            var builtIn: Bool? = nil
        }
        struct Option: Decodable, Equatable {
            let name: String
            let type: String
            let description: String
            var `default`: JSONValue? = nil
            var `enum`: [String]? = nil
            var minimum: Double? = nil
            var maximum: Double? = nil

            /// Typed text as this option's value, or nil when it does not fit.
            func parse(_ text: String) -> JSONValue? {
                let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                switch type {
                case "boolean":
                    if ["true", "yes", "on"].contains(t.lowercased()) { return .bool(true) }
                    if ["false", "no", "off"].contains(t.lowercased()) { return .bool(false) }
                    return nil
                case "integer", "number":
                    guard let n = Double(t), type == "number" || n.rounded() == n else { return nil }
                    if let minimum, n < minimum { return nil }
                    if let maximum, n > maximum { return nil }
                    return .number(n)
                default:
                    if let values = self.enum, !values.contains(t) { return nil }
                    return t.isEmpty ? nil : .string(t)
                }
            }
        }
        let name: String
        let description: String
        /// `all` when the assistant has every tool already, `some` for part.
        var builtIn: String? = nil
        let tools: [Tool]
        let options: [Option]

        var isBuiltIn: Bool { builtIn == "all" }
    }
    let features: [Feature]
    let extensions: [WorkbenchChatExtension]
}

struct WorkbenchChatExtensionsSaved: Decodable, Equatable {
    let ok: Bool?
    var extensions: [WorkbenchChatExtension]? = nil
    var error: String? = nil
}

struct WorkbenchChatSent: Decodable, Equatable {
    let ok: Bool?
    let turnId: String?
    let error: String?
}

/// `POST /docs/create`: the document made.
struct WorkbenchDocCreated: Decodable, Equatable {
    let ok: Bool
    let id: String
    let model: String
    let pathDisplay: String
    let text: String
}

extension WorkbenchClient {
    func docs() async throws -> WorkbenchDocs {
        try await get("/docs")
    }

    /// A new document of a model, named from its title; `Base` or empty for none.
    func createDoc(model: String, title: String) async throws -> WorkbenchDocCreated {
        struct Body: Encodable { let model: String; let title: String }
        return try await post("/docs/create", Body(model: model, title: title))
    }

    func models() async throws -> WorkbenchModels {
        try await get("/docs/models")
    }

    func doc(_ id: String) async throws -> WorkbenchDoc {
        var c = URLComponents()
        c.path = "/docs/item"
        c.queryItems = [URLQueryItem(name: "id", value: id)]
        return try await get(c.string ?? "/docs/item")
    }

    /// Save the whole file. Throws `WorkbenchDocConflict` when the file on
    /// disk is no longer the one with `digest`.
    func saveDoc(id: String, text: String, digest: String) async throws -> WorkbenchDocSaved {
        struct Body: Encodable { let id: String; let text: String; let digest: String }
        do {
            return try await post("/docs/save", Body(id: id, text: text, digest: digest))
        } catch WorkbenchError.http(409, _) {
            // The answer carries the file as it is now: read it again.
            throw WorkbenchDocConflict(current: try? await doc(id))
        }
    }

    func assistants() async throws -> WorkbenchAssistants {
        try await get("/assistants")
    }

    func conversations(assistant: String) async throws -> WorkbenchConversations {
        try await get(Self.path("assistants", assistant, "conversations"))
    }

    /// Open a conversation; `new` (or empty) starts a fresh one and the answer names it.
    /// `target` opens it as the tech support chat of another conversation.
    func openChat(assistant: String, conversationId: String, target: WorkbenchChatTarget? = nil, about: WorkbenchChatAbout? = nil) async throws -> WorkbenchChatView {
        struct Body: Encodable { let assistant: String; let conversationId: String; let target: WorkbenchChatTarget?; let about: WorkbenchChatAbout? }
        return try await post("/chat/open", Body(assistant: assistant, conversationId: conversationId, target: target, about: about))
    }

    func chatExtensions(assistant: String, conversationId: String) async throws -> WorkbenchChatExtensions {
        var c = URLComponents()
        c.path = "/chat/extensions"
        c.queryItems = [URLQueryItem(name: "assistant", value: assistant), URLQueryItem(name: "conversationId", value: conversationId)]
        return try await get(c.string ?? "/chat/extensions")
    }

    /// Replace the conversation's list. The host checks each entry builds; `ok: false` says why not.
    func setChatExtensions(assistant: String, conversationId: String, extensions: [WorkbenchChatExtension]) async throws -> WorkbenchChatExtensionsSaved {
        struct Body: Encodable { let assistant: String; let conversationId: String; let extensions: [WorkbenchChatExtension] }
        return try await post("/chat/extensions", Body(assistant: assistant, conversationId: conversationId, extensions: extensions))
    }

    func sendChat(assistant: String, conversationId: String, text: String, attachments: [ChatAttachmentDraft] = []) async throws -> WorkbenchChatSent {
        guard !attachments.isEmpty else {
            return try await post("/chat/send", ["assistant": assistant, "conversationId": conversationId, "text": text])
        }
        struct File: Encodable { let name: String; let mime: String; let data: String }
        struct Body: Encodable { let assistant: String; let conversationId: String; let text: String; let attachments: [File] }
        let files = attachments.map { File(name: $0.name, mime: $0.mime, data: $0.data.base64EncodedString()) }
        return try await post("/chat/send", Body(assistant: assistant, conversationId: conversationId, text: text, attachments: files))
    }

    /// Answer a card: its `action` and `values`, one line of `text` (an
    /// option's number or label, or a free answer), or `cancel` to skip it.
    /// No `cardId` means the card that waits. A refusal throws with the
    /// host's words.
    func answerChatCard(assistant: String, conversationId: String, cardId: String? = nil, action: String? = nil,
                        values: [String: [String]]? = nil, text: String? = nil, cancel: Bool? = nil) async throws -> WorkbenchChatCardAnswered {
        struct Body: Encodable {
            let assistant: String; let conversationId: String; let cardId: String?; let action: String?
            let values: [String: [String]]?; let text: String?; let cancel: Bool?
        }
        return try await post("/chat/card", Body(assistant: assistant, conversationId: conversationId, cardId: cardId, action: action, values: values, text: text, cancel: cancel))
    }

    func chatModels(assistant: String, conversationId: String) async throws -> WorkbenchChatModels {
        try await get(Self.chatQuery("/chat/models", assistant, conversationId))
    }

    func exportChat(assistant: String, conversationId: String) async throws -> WorkbenchChatExport {
        try await get(Self.chatQuery("/chat/export", assistant, conversationId))
    }

    /// Change this conversation's provider, model or effort. A nil field is
    /// left as it is; an empty one goes back to the assistant's own. Answers
    /// the conversation as it now is, or `ok: false` with the reason.
    func setChatSettings(assistant: String, conversationId: String, provider: String? = nil, model: String? = nil, reasoningEffort: String? = nil) async throws -> WorkbenchChatView {
        struct Body: Encodable { let assistant: String; let conversationId: String; let provider: String?; let model: String?; let reasoningEffort: String? }
        return try await chatPost("/chat/settings", Body(assistant: assistant, conversationId: conversationId, provider: provider, model: model, reasoningEffort: reasoningEffort))
    }

    /// Turn computer use on or off for this conversation. Answers the
    /// conversation as it now is; a refusal (the machine switch is off, a
    /// reply is running) throws with the host's words.
    func setChatComputerUse(assistant: String, conversationId: String, enabled: Bool) async throws -> WorkbenchChatView {
        struct Body: Encodable { let assistant: String; let conversationId: String; let enabled: Bool }
        return try await chatPost("/chat/computer-use", Body(assistant: assistant, conversationId: conversationId, enabled: enabled))
    }

    /// Run the last turn again. It streams as a new turn.
    func retryChat(assistant: String, conversationId: String) async throws -> WorkbenchChatSent {
        try await chatPost("/chat/retry", ["assistant": assistant, "conversationId": conversationId])
    }

    func clearChat(assistant: String, conversationId: String) async throws -> WorkbenchChatView {
        try await chatPost("/chat/clear", ["assistant": assistant, "conversationId": conversationId])
    }

    func renameChat(assistant: String, conversationId: String, title: String) async throws -> WorkbenchChatView {
        try await chatPost("/chat/rename", ["assistant": assistant, "conversationId": conversationId, "title": title])
    }

    func deleteChat(assistant: String, conversationId: String) async throws -> WorkbenchChatDeleted {
        try await chatPost("/chat/delete", ["assistant": assistant, "conversationId": conversationId])
    }

    /// A refusal (409 while a reply runs, 400 for a bad value) throws;
    /// `ErrorText.message` reads the host's own words from it.
    private func chatPost<B: Encodable, T: Decodable>(_ path: String, _ body: B) async throws -> T {
        try await post(path, body)
    }

    private static func chatQuery(_ path: String, _ assistant: String, _ conversationId: String) -> String {
        var c = URLComponents()
        c.path = path
        c.queryItems = [URLQueryItem(name: "assistant", value: assistant), URLQueryItem(name: "conversationId", value: conversationId)]
        return c.string ?? path
    }

    func stopChat(assistant: String, conversationId: String) async throws {
        _ = try await request("POST", "/chat/stop", body: try JSONEncoder().encode(["assistant": assistant, "conversationId": conversationId]))
    }
}

/// The file changed on disk since it was loaded. `current` is the file now.
struct WorkbenchDocConflict: Error {
    let current: WorkbenchDoc?
}

// MARK: - Files in the project folder (the file tile)

/// `GET /files`: the project's files, relative, for the picker.
struct WorkbenchFiles: Decodable, Equatable {
    let files: [String]
    /// Listed only when the query has one of `quietWhen` in it (installed skills). An older host sends neither.
    var quiet: [String] = []
    var quietWhen: [String] = []
    let truncated: Bool

    private enum CodingKeys: String, CodingKey { case files, quiet, quietWhen, truncated }
    init(files: [String], quiet: [String] = [], quietWhen: [String] = [], truncated: Bool) {
        self.files = files; self.quiet = quiet; self.quietWhen = quietWhen; self.truncated = truncated
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        files = try c.decode([String].self, forKey: .files)
        quiet = try c.decodeIfPresent([String].self, forKey: .quiet) ?? []
        quietWhen = try c.decodeIfPresent([String].self, forKey: .quietWhen) ?? []
        truncated = try c.decode(Bool.self, forKey: .truncated)
    }
}

extension WorkbenchClient {
    func files() async throws -> WorkbenchFiles {
        try await get("/files")
    }

    /// `GET /file?path=`: the file in a doc's shape (no model, no fields).
    func file(_ path: String) async throws -> WorkbenchDoc {
        var c = URLComponents()
        c.path = "/file"
        c.queryItems = [URLQueryItem(name: "path", value: path)]
        return try await get(c.string ?? "/file")
    }

    /// Save the whole file. Throws `WorkbenchDocConflict` when the file on
    /// disk is no longer the one with `digest`.
    func saveFile(path: String, text: String, digest: String) async throws -> WorkbenchDocSaved {
        struct Body: Encodable { let path: String; let text: String; let digest: String }
        do {
            return try await post("/file/save", Body(path: path, text: text, digest: digest))
        } catch WorkbenchError.http(409, _) {
            throw WorkbenchDocConflict(current: try? await file(path))
        }
    }
}

// MARK: - The assistant editor (`luca://<project>/assistant/<name>`)

/// `GET /assistant/<name>`: one assistant's folder as the editor draws it.
struct WorkbenchAssistantEditor: Decodable, Equatable {
    struct File: Decodable, Equatable, Identifiable {
        let path: String
        /// `definition` (CORE.md, ABOUT.md, tools.ts, hooks.ts, voice.yml), `skill`, `guide` or `other`.
        let kind: String
        let language: String
        let present: Bool
        let size: Int
        let sizeText: String
        var id: String { path }
        var isMarkdown: Bool { language == "markdown" }
    }
    struct Hook: Decodable, Equatable, Identifiable {
        let name: String
        /// `lifecycle` or `event`.
        let kind: String
        let params: String
        let description: String
        var returns: String? = nil
        let present: Bool
        var line: Int? = nil
        var id: String { name }
    }
    struct Provider: Decodable, Equatable, Identifiable {
        struct Tool: Decodable, Equatable { let name: String; let description: String }
        let name: String
        let description: String
        let tools: [Tool]
        let used: Bool
        var only: [String]? = nil
        var id: String { name }
    }
    struct Use: Decodable, Equatable {
        let feature: String?
        var only: [String]? = nil
        let text: String
        let line: Int
    }
    let name: String
    let folder: String
    let folderDisplay: String
    /// `project`, `home`, `extra` (a plugin) or `registered`.
    let source: String
    let editable: Bool
    let readOnly: String?
    let description: String
    let modelText: String
    let tools: [String]
    let ownTools: [String]
    let use: [Use]
    let files: [File]
    let hooks: [Hook]
    let providers: [Provider]
    let history: [String]
    let shadows: [String]
    let error: String?
}

/// `POST /assistant/<name>/edit`: the text with a hook stub or a `use` entry added.
struct WorkbenchAssistantEdit: Decodable, Equatable {
    let ok: Bool?
    let text: String?
    let line: Int?
    let error: String?
}

/// `POST /assistant/<name>/copy`.
struct WorkbenchAssistantCopied: Decodable, Equatable {
    let ok: Bool?
    let folder: String?
    let folderDisplay: String?
    let text: String?
    let error: String?
}

/// A save the host refused because the file does not load (422): the text stays in the editor.
struct WorkbenchAssistantParseError: Error {
    let message: String
}

/// A save the host refused because the assistant is read only (403).
struct WorkbenchAssistantReadOnly: Error {
    let message: String
}

extension WorkbenchClient {
    func assistantEditor(_ name: String) async throws -> WorkbenchAssistantEditor {
        try await get(Self.path("assistant", name))
    }

    /// `GET /assistant/<name>/file?path=`: one file of the folder, in a doc's shape.
    func assistantFile(_ name: String, path: String) async throws -> WorkbenchDoc {
        var c = URLComponents()
        c.path = Self.path("assistant", name, "file")
        c.queryItems = [URLQueryItem(name: "path", value: path)]
        return try await get(c.string ?? c.path)
    }

    /// Save the whole file. Throws `WorkbenchDocConflict` (409), `WorkbenchAssistantParseError` (422) or `WorkbenchAssistantReadOnly` (403).
    func saveAssistantFile(_ name: String, path: String, text: String, digest: String) async throws -> WorkbenchDocSaved {
        struct Body: Encodable { let path: String; let text: String; let digest: String }
        do {
            return try await post(Self.path("assistant", name, "file", "save"), Body(path: path, text: text, digest: digest))
        } catch WorkbenchError.http(409, _) {
            throw WorkbenchDocConflict(current: try? await assistantFile(name, path: path))
        } catch WorkbenchError.http(422, let message) {
            throw WorkbenchAssistantParseError(message: message)
        } catch WorkbenchError.http(403, let message) {
            throw WorkbenchAssistantReadOnly(message: message)
        }
    }

    /// A pure edit of `text`: `op` `hook` with `hook`, or `use` with `feature`, `only`, `remove`.
    func editAssistantText(_ name: String, op: String, text: String, hook: String? = nil, feature: String? = nil, only: [String]? = nil, remove: Bool = false) async throws -> WorkbenchAssistantEdit {
        struct Body: Encodable { let op: String; let text: String; let hook: String?; let feature: String?; let only: [String]?; let remove: Bool }
        return try await post(Self.path("assistant", name, "edit"), Body(op: op, text: text, hook: hook, feature: feature, only: only, remove: remove))
    }

    func copyAssistant(_ name: String) async throws -> WorkbenchAssistantCopied {
        try await post(Self.path("assistant", name, "copy"), [String: String]())
    }

    func rollbackAssistantFile(_ name: String, path: String) async throws -> WorkbenchDocSaved {
        try await post(Self.path("assistant", name, "rollback"), ["path": path])
    }
}
