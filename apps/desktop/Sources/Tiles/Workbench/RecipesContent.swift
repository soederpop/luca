import SwiftUI
import Combine

/// `GET /recipes`: the things a person can build step by step, and the
/// scripted walkthroughs.
struct WorkbenchRecipes: Decodable, Equatable {
    /// One build a person started from a recipe.
    struct Start: Decodable, Equatable {
        let conversationId: String
        let title: String
        let messageCount: Int
        let updatedAt: String
        let updatedText: String
    }
    struct Recipe: Decodable, Equatable, Identifiable {
        let id: String
        /// The assistant the chat opens with. Never shown.
        let assistant: String
        let title: String
        let description: String
        let steps: Int
        let pieces: Int
        let started: [Start]
    }
    struct Walkthrough: Decodable, Equatable, Identifiable {
        let id: String
        let assistant: String
        let title: String
        let description: String
    }
    struct Problem: Decodable, Equatable {
        let file: String
        let error: String
    }
    let recipes: [Recipe]
    let walkthroughs: [Walkthrough]
    let errors: [Problem]
}

extension WorkbenchClient {
    func recipes() async throws -> WorkbenchRecipes {
        try await get("/recipes")
    }
}

/// `luca://<project>/recipes`: the recipes (a booklet that builds one thing
/// step by step), the builds already started, and the walkthroughs (scripted
/// guides with no model).
///
/// A recipe runs on an assistant, but it is not in the assistants list and
/// its assistant's name is never shown. `Enter` on a recipe goes on with its
/// newest build, or starts the first one. `n` always starts a new build.
@MainActor
final class RecipesContent: IndexContent {
    static let kind = TileKind(id: "luca-recipes", label: "Recipes", glyph: "book") { uri, _ in
        RecipesContent(uri: uri)
    }

    let projectId: String
    private(set) var host: WorkbenchClient?
    private var hostWatch: AnyCancellable?
    private var frameWatch: AnyCancellable?
    /// Card id to the assistant behind it.
    private(set) var assistantOf: [String: String] = [:]

    init(uri: TileURI) {
        projectId = uri.authority
        super.init(kindId: Self.kind.id, uri: uri, owner: ProjectHub.ownerId(uri.authority),
                   title: "\(ProjectHub.shared.displayName(uri.authority)) recipes")
        stateLabel = HostStatus.starting.label
    }

    override var emptyNote: String { "No recipes. A recipe is a markdown file in a manuals/ folder." }

    override func start() {
        hostWatch = WorkbenchHostWatch.watch(projectId) { [weak self] status, client in
            guard let self else { return }
            if case .failed(let line) = status { self.notice = line }
            if status != .running { self.stateLabel = status.label }
            guard client !== self.host else { return }
            self.host = client
            self.frameWatch = nil
            guard let client else { return }
            self.reload()
            // A reply saved a conversation: a build started or moved on.
            client.connect()
            self.frameWatch = client.events
                .filter { $0.type == "chat-done" || $0.type == "chat-error" }
                .debounce(for: .milliseconds(500), scheduler: DispatchQueue.main)
                .sink { [weak self] _ in self?.reload(quiet: true) }
        }
    }

    override func stop() {
        hostWatch = nil
        frameWatch = nil
        host = nil
        super.stop()
    }

    override func loadStacks() async throws -> [IndexStack] {
        guard let host else { return [] }
        let reply = try await host.recipes()
        notice = Self.problemNote(reply)
        assistantOf = Self.assistantOf(reply)
        return Self.indexStacks(reply, project: projectId)
    }

    override func performKind(_ action: String) -> Bool {
        switch action {
        case "lucaRecipes.new":
            guard let name = state.focusedCard.flatMap({ assistantOf[$0.id] }) else { Shell.shared.flash("No recipe in focus"); return true }
            Shell.shared.open(WorkbenchChat.newChat(project: projectId, assistant: name))
        case "lucaRecipes.restart":
            ProjectHub.shared.restart(projectId)
        default:
            return false
        }
        return true
    }

    nonisolated static func assistantOf(_ reply: WorkbenchRecipes) -> [String: String] {
        var out: [String: String] = [:]
        for r in reply.recipes {
            out["recipe:" + r.id] = r.assistant
            for s in r.started { out["build:" + r.id + "|" + s.conversationId] = r.assistant }
        }
        for w in reply.walkthroughs { out["walkthrough:" + w.id] = w.assistant }
        return out
    }

    /// One line for the files that could not be read, so a broken recipe is not just missing.
    nonisolated static func problemNote(_ reply: WorkbenchRecipes) -> String? {
        guard let first = reply.errors.first else { return nil }
        let name = (first.file as NSString).lastPathComponent
        let more = reply.errors.count > 1 ? " (and \(reply.errors.count - 1) more)" : ""
        return "Could not read \(name): \(first.error)\(more)"
    }

    /// Recipes, the builds started, then the walkthroughs. Pure, so it is tested.
    nonisolated static func indexStacks(_ reply: WorkbenchRecipes, project: String) -> [IndexStack] {
        let recipes = reply.recipes.map { r in
            var lines: [String] = []
            if !r.description.isEmpty { lines.append(r.description) }
            if let last = r.started.first {
                lines.append("Started \(r.started.count) time\(r.started.count == 1 ? "" : "s") · last \(last.updatedText). Enter goes on, n starts again.")
            } else {
                lines.append("Not started. Enter opens the booklet.")
            }
            // Enter goes on where the person stopped; a recipe never started opens a new build.
            let uri = r.started.first.map { WorkbenchChat.address(project: project, assistant: r.assistant, conversationId: $0.conversationId) }
                ?? WorkbenchChat.newChat(project: project, assistant: r.assistant)
            let count = "\(r.steps) step\(r.steps == 1 ? "" : "s") · \(r.pieces) piece\(r.pieces == 1 ? "" : "s")"
            let badge: String? = r.started.isEmpty ? nil : "started"
            return IndexCard(id: "recipe:" + r.id, title: r.title, subtitle: count,
                             preview: lines.joined(separator: "\n"), badge: badge, uri: uri)
        }
        var pairs: [(WorkbenchRecipes.Recipe, WorkbenchRecipes.Start)] = []
        for r in reply.recipes { for s in r.started { pairs.append((r, s)) } }
        pairs.sort { $0.1.updatedAt > $1.1.updatedAt }
        let builds: [IndexCard] = pairs.map { pair in
            let (r, s) = pair
            let preview: String? = s.title == "New conversation" ? nil : s.title
            let uri = WorkbenchChat.address(project: project, assistant: r.assistant, conversationId: s.conversationId)
            return IndexCard(id: "build:" + r.id + "|" + s.conversationId, title: r.title, subtitle: s.updatedText,
                             preview: preview, badge: "\(s.messageCount) msgs", uri: uri)
        }
        let walkthroughs = reply.walkthroughs.map { w in
            IndexCard(id: "walkthrough:" + w.id, title: w.title, subtitle: "scripted · no model",
                      preview: w.description.isEmpty ? nil : w.description, badge: nil,
                      uri: WorkbenchChat.newChat(project: project, assistant: w.assistant))
        }
        return [
            IndexStack(id: "recipes", title: "Recipes", cards: recipes, tone: "kind:recipes"),
            IndexStack(id: "builds", title: "Builds you started", cards: builds),
            IndexStack(id: "walkthroughs", title: "Walkthroughs", cards: walkthroughs),
        ]
    }
}
