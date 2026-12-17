import AppKit

/// A helper seen in one project, on its way to another (`take into…`).
struct TakeSource: Equatable {
    let project: String
    let registry: String
    let id: String
    let origin: WorkbenchOrigin?

    var title: String { "\(registry).\(id)" }

    /// Why this helper cannot be removed from its project, in one line. Nil
    /// when it is the project's own file. Pure, so it is tested.
    var removeRefusal: String? {
        guard let origin else { return "The host sent no origin for \(title). Restart it (R)." }
        switch origin.kind {
        case "own":
            return origin.file == nil ? "\(title) is registered by the project's code, not by a file. Take it out there" : nil
        case "borrowed": return "\(title) is borrowed. Stop the borrow in the plugins tile"
        case "plugin": return "\(title) comes from a plugin. Turn the plugin off in the plugins tile"
        case "home": return "\(title) is in ~/.luca, which every project loads. It is not this project's"
        default: return "\(title) is built into Luca: there is nothing to remove"
        }
    }
}

enum ChangeFailure: LocalizedError {
    case noHost(String)

    var errorDescription: String? {
        switch self {
        case .noHost(let name): "\(name) did not start, so nothing was changed"
        }
    }
}

/// `take into…`: the palette asks for the receiving project, then the way
/// (hard copy, or borrow through `luca.cli.ts`), and that project's host makes
/// the edit. Only that project is written.
extension Shell {
    /// Make edits in a project, one after the other, on its own host. The host
    /// asks before it replaces a different file; a no skips that edit. The host
    /// starts again at the end, since it loads helpers and plugins once.
    /// `done` always runs: with one line per edit made, nil when the person
    /// said no to all of them, or the error.
    func makeChanges(_ requests: [ChangeRequest], in project: String, done: (@MainActor (Result<String?, Error>) -> Void)? = nil) {
        let finish = done ?? { [weak self] result in
            switch result {
            case .success(let text): if let text { self?.flash(text) }
            case .failure(let error): self?.flash(ErrorText.message(error))
            }
        }
        let hub = ProjectHub.shared
        // Held until the end: the host must not idle out while a question waits.
        hub.acquire(project)
        hub.withClient(project) { client in
            Task { @MainActor in
                var lines: [String] = []
                var failure: Error?
                do {
                    guard let client else { throw ChangeFailure.noHost(hub.displayName(project)) }
                    for var request in requests {
                        var answer = try await client.make(request)
                        if !answer.ok, let question = answer.question {
                            guard await PaletteController.shared.answer(question, yes: "Yes") else { continue }
                            request.overwrite = .all
                            answer = try await client.make(request)
                        }
                        if let text = answer.text { lines.append(text) }
                    }
                } catch { failure = error }
                hub.release(project)
                if !lines.isEmpty { hub.restart(project) }
                let made = lines.isEmpty ? nil : lines.joined(separator: " · ")
                finish(failure.map { .failure($0) } ?? .success(made))
            }
        }
    }

    func takeInto(_ source: TakeSource, target: String? = nil, way: String? = nil) {
        guard let origin = source.origin else { return flash("The host sent no origin for \(source.title). Restart it (R).") }
        guard origin.kind != "builtin" else { return flash("\(source.title) is built into Luca: every project has it") }
        guard let target else {
            return pickTarget(excluding: source.project, prompt: "take \(source.title) into which project") { [weak self] project in
                self?.takeInto(source, target: project, way: way)
            }
        }
        guard target != source.project else { return flash("\(source.title) is in that project already") }
        // The files are on two machines: a copy needs scp, and a borrowed folder must be on the same disk.
        guard ProjectHub.shared.project(target)?.isRemote != true, ProjectHub.shared.project(source.project)?.isRemote != true else {
            return flash("Taking a helper between machines is not built yet. Both projects must be on this Mac")
        }
        guard let way else {
            let name = ProjectHub.shared.displayName(target)
            return PaletteController.shared.choose("\(source.title) into \(name): which way", [
                PaletteChoice(title: "hard copy", detail: "copy its file into \(name)'s own \(source.registry)/, with the files it imports") { [weak self] in
                    self?.takeInto(source, target: target, way: "copy")
                },
                PaletteChoice(title: "borrow through luca.cli.ts", detail: "read \(origin.dir.map { ($0 as NSString).abbreviatingWithTildeInPath } ?? "its folder") live: every \(source.registry) in it") { [weak self] in
                    self?.takeInto(source, target: target, way: "borrow")
                },
            ])
        }
        let request = way == "borrow"
            ? ChangeRequest.borrow(registry: source.registry, origin: origin)
            : ChangeRequest.copy(registry: source.registry, id: source.id, origin: origin)
        guard let request else { return flash("\(source.title) has no source file to take") }
        makeChanges([request], in: target)
    }

    /// Remove one of a project's own helpers: its file goes to the Trash.
    func removeHelper(_ source: TakeSource?) {
        guard let source else { return flash("No helper in focus") }
        if let refusal = source.removeRefusal { return flash(refusal) }
        guard let origin = source.origin, let request = ChangeRequest.remove(registry: source.registry, id: source.id, origin: origin) else { return }
        makeChanges([request], in: source.project)
    }

    /// `:take <project> [copy|borrow]` in a registry or helper tile.
    func takeCommand(_ source: TakeSource?, _ rest: String) {
        guard let source else { return flash("No helper in focus") }
        let words = rest.split(separator: " ").map(String.init)
        guard let first = words.first else { return takeInto(source) }
        let known = ProjectHub.shared.recent
        guard let project = known.first(where: { $0.id == first || $0.label == first }) else {
            return flash("No known project '\(first)'. Open it with :open-project <path>")
        }
        let way = words.count > 1 ? (words[1] == "borrow" ? "borrow" : "copy") : nil
        takeInto(source, target: project.id, way: way)
    }

    /// Known projects but one, and `another folder…`, which asks for a path
    /// and remembers it.
    func pickTarget(excluding: String?, prompt: String, _ run: @escaping (String) -> Void) {
        var items = ProjectHub.shared.recent.filter { $0.id != excluding && !$0.isRemote }.map { project in
            PaletteChoice(title: project.label, detail: project.place) { run(project.id) }
        }
        items.append(PaletteChoice(title: "another folder…", detail: "type the path of a Luca project") { [weak self] in
            PaletteController.shared.ask("path of the project folder") { path in
                switch ProjectHub.shared.remember(path: path) {
                case .success(let project): run(project.id)
                case .failure(let error): self?.flash(error.errorDescription ?? "Could not open \(path)")
                }
            }
        })
        PaletteController.shared.choose(prompt, items)
    }

    /// Focus a tool of a project that is open already (any options), else
    /// open it with these options.
    func focusOrOpenTool(project: String, tool: String, options: [TileURI.Option] = []) {
        if let open = tiles.values.first(where: { $0.uri.project == project && $0.uri.kind == tool && $0.uri.id == nil }) {
            return focusTile(open.id)
        }
        open(TileURI.luca(project: project, tool: tool, options: options))
    }

    /// `Space h`: this project's endpoints and its server.
    func openEndpoints() {
        withProject("endpoints of which project") { [weak self] project in
            self?.focusOrOpenTool(project: project, tool: "endpoints")
        }
    }

    /// `Space o`, `Space d`, `Space D`, `Space c`, `Space t`: one of this project's tools, focused
    /// when it is open.
    func openProjectTool(_ tool: String, prompt: String) {
        withProject(prompt) { [weak self] project in
            self?.focusOrOpenTool(project: project, tool: tool)
        }
    }

    /// `Space b`: this project's plugins and borrowed folders.
    func openPlugins() {
        withProject("plugins of which project") { [weak self] project in
            self?.focusOrOpenTool(project: project, tool: "plugins")
        }
    }
}
