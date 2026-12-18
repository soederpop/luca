import Foundation

/// Where a helper comes from, as the host works it out: `own`, `borrowed`,
/// `plugin`, `home` (`~/.luca`) or `builtin`. `tag` and `label` are drawn as sent.
struct WorkbenchOrigin: Decodable, Equatable {
    let kind: String
    let tag: String
    let label: String
    let file: String?
    let dir: String?
    let root: String?
    let plugin: String?
}

/// What the host did with a `ChangeRequest`: made it (`ok`, with one line
/// that says so), or a `question` to ask before it replaces something.
struct WorkbenchChangeAnswer: Decodable, Equatable {
    let ok: Bool
    let op: String
    let restart: Bool?
    let text: String?
    let question: String?
}

/// `GET /plugins`.
struct WorkbenchPlugins: Decodable, Equatable {
    struct Adds: Decodable, Equatable {
        let type: String
        let names: [String]
    }

    struct Plugin: Decodable, Equatable, Identifiable {
        let name: String
        let path: String
        let display: String
        let link: Bool
        let target: String
        let isThisProject: Bool
        let entry: String?
        let on: Bool
        /// The file that turns it on: `luca.yml` (committed) or `.env` (private). Nil when off.
        let source: String?
        let loaded: Bool
        /// Why it threw when the host started. Optional so an older host still decodes.
        let error: String?
        let entryValue: String
        let adds: [Adds]
        let addsText: String
        var id: String { name }
    }

    struct Missing: Decodable, Equatable, Identifiable {
        let entry: String
        let source: String
        let resolved: String?
        let note: String
        var id: String { entry }
    }

    struct Borrowed: Decodable, Equatable, Identifiable {
        let id: String
        let type: String
        let directory: String
        let display: String
        let exists: Bool
        let helpers: [String]
    }

    struct Listed: Decodable, Equatable {
        let entry: String
        let source: String
    }

    /// The plugins the project's files name now, in load order.
    let listed: [Listed]
    /// Why `luca.yml` is not used, when it does not parse.
    let problem: String?
    let pluginsDir: String
    let pluginsDirIsDefault: Bool
    let loaded: [String]
    let plugins: [Plugin]
    let missing: [Missing]
    let cliFile: String
    let cliExists: Bool
    let borrowed: [Borrowed]
}

/// An edit to ask the host for. The host makes it at once, or answers with a
/// question; a yes sends it again with `overwrite`. Pure, so it is tested.
struct ChangeRequest: Equatable, Encodable {
    enum Overwrite: Equatable, Encodable {
        case no
        /// The person said yes to the host's question.
        case all
        /// Yes to replacing just these files.
        case files([String])

        func encode(to encoder: Encoder) throws {
            var out = encoder.singleValueContainer()
            switch self {
            case .no: try out.encode(false)
            case .all: try out.encode(true)
            case .files(let paths): try out.encode(paths)
            }
        }
    }

    /// `borrow` (ops copy, borrow, unborrow, remove) or `plugins` (ops on, off, private, shared, link).
    var route: String
    var op: String
    var registry: String?
    var id: String?
    var file: String?
    var root: String?
    var dir: String?
    var name: String?
    var entry: String?
    var folder: String?
    var overwrite = Overwrite.no

    private enum CodingKeys: String, CodingKey {
        case op, registry, id, file, root, dir, name, entry, folder, overwrite
    }

    /// A hard copy of a helper, from its origin. Nil when it has no source file.
    static func copy(registry: String, id: String, origin: WorkbenchOrigin) -> ChangeRequest? {
        guard origin.kind != "builtin", let file = origin.file, let root = origin.root else { return nil }
        return ChangeRequest(route: "borrow", op: "copy", registry: registry, id: id, file: file, root: root)
    }

    /// Take one of the project's own helpers out. The request names only the
    /// helper: the host finds the file. Nil for a helper that is not the
    /// project's own file.
    static func remove(registry: String, id: String, origin: WorkbenchOrigin) -> ChangeRequest? {
        guard origin.kind == "own", origin.file != nil else { return nil }
        return ChangeRequest(route: "borrow", op: "remove", registry: registry, id: id)
    }

    /// A borrow of the folder a helper lives in.
    static func borrow(registry: String, origin: WorkbenchOrigin) -> ChangeRequest? {
        guard origin.kind != "builtin", let dir = origin.dir else { return nil }
        return ChangeRequest(route: "borrow", op: "borrow", registry: registry, dir: dir)
    }
}

extension WorkbenchClient {
    func make(_ change: ChangeRequest) async throws -> WorkbenchChangeAnswer {
        try await post("/\(change.route)", change)
    }

    func plugins() async throws -> WorkbenchPlugins {
        try await get("/plugins")
    }
}
