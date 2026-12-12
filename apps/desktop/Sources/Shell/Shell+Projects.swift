import AppKit

/// Opening a project folder: `:open-project <path>`, `Space p` and the
/// palette's project rows. A project gets a workspace of its own, named for
/// it in the status line.
extension Shell {
    /// `:open-project <path>`. With no path, the list of known projects.
    func openProject(path: String) {
        guard !path.isEmpty else { return PaletteController.shared.show(.projects) }
        // `gpubox:x` with a path ssh cannot use is a typing slip, not a local folder.
        if RemoteProject.parse(path) == nil, let colon = path.firstIndex(of: ":"), !path.hasPrefix("/"), !path.hasPrefix("~"), !path[..<colon].contains("/") {
            return flash("For a project on another machine: host:~/folder or host:/absolute/path")
        }
        switch ProjectHub.shared.remember(path: path) {
        case .success(let project): goToProject(project.id)
        case .failure(let error): flash(error.errorDescription ?? "Could not open \(path)")
        }
    }

    /// `x` in the projects tile, `:remove [project]` there: take a project
    /// out of the list. It asks about the folder first, and the first
    /// answer keeps it. The folder goes only on a second yes, and then to
    /// the Trash, never deleted outright.
    func removeProject(_ id: String) {
        guard let project = ProjectHub.shared.list.project(id) else { return flash("No known project '\(id)'") }
        let open = tiles.values.filter { $0.owner == ProjectHub.ownerId(id) }.count
        let closes = open == 0 ? "" : " (closes its \(open) open tile\(open == 1 ? "" : "s"))"
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if let why = ProjectHub.shared.list.trashRefusal(id, protected: [home, TilesPaths.root.path]) {
            return PaletteController.shared.choose("Remove \(project.label) from the list\(closes)", [
                PaletteChoice(title: "Remove from the list, keep the folder", detail: "the folder cannot be deleted from here: \(why)") { [weak self] in
                    self?.forgetProject(id, trash: false)
                },
            ])
        }
        // A path that is a link: only the link would move.
        let isLink = (try? FileManager.default.destinationOfSymbolicLink(atPath: project.path)) != nil
        PaletteController.shared.choose("Remove \(project.label) from the list\(closes). Also delete its folder from disk?", [
            PaletteChoice(title: "No, keep the folder", detail: "only the list changes: \(project.place) stays as it is") { [weak self] in
                self?.forgetProject(id, trash: false)
            },
            PaletteChoice(title: "Yes, move the folder to the Trash…", detail: "asks once more") { [weak self] in
                // The path goes last: a long one must not push the question out of view.
                let what = isLink
                    ? "Move the link to the Trash? The folder it points at stays · \(project.place)"
                    : "Move \(project.label)'s folder to the Trash, with everything in it? · \(project.place)"
                PaletteController.shared.confirm(what, yes: "Yes, move it to the Trash") { self?.forgetProject(id, trash: true) }
            },
        ])
    }

    private func forgetProject(_ id: String, trash: Bool) {
        guard let project = ProjectHub.shared.list.project(id) else { return }
        let owner = ProjectHub.ownerId(id)
        for tile in tiles.values.filter({ $0.owner == owner }).map(\.id) { close(tile) }
        ProjectHub.shared.forget(id)
        guard trash else { return flash("\(project.label) removed from the list. Its folder is untouched") }
        do {
            try FileManager.default.trashItem(at: URL(fileURLWithPath: project.path), resultingItemURL: nil)
            flash("\(project.label) removed from the list. Its folder is in the Trash")
        } catch {
            flash("\(project.label) removed from the list, but its folder did not move to the Trash: \(error.localizedDescription)")
        }
    }

    /// `Space R`: a project on another machine. Pick one of the hosts of
    /// `~/.ssh/config` (or type one), then the folder there.
    func openRemoteProject() {
        let askPath: (String) -> Void = { [weak self] host in
            PaletteController.shared.ask("folder on \(host) · ~/project or /absolute/path") { path in
                self?.openProject(path: "\(host):\(path.trimmingCharacters(in: .whitespaces))")
            }
        }
        var items = RemoteProject.configuredHosts().map { host in
            PaletteChoice(title: host, detail: "from ~/.ssh/config") { askPath(host) }
        }
        items.append(PaletteChoice(title: "another host…", detail: "user@host, or a name ssh knows") {
            PaletteController.shared.ask("ssh host") { host in askPath(host.trimmingCharacters(in: .whitespaces)) }
        })
        PaletteController.shared.choose("open a project on which machine", items)
    }

    /// Its workspace when it has one. Else a free workspace (or this one,
    /// when all nine are in use) with the project tile.
    /// A new chat with lucaPortfolio, beside the tile in focus. Its host runs
    /// in `~/.luca/portfolio` (`PortfolioProject`), which the app installs.
    func openPortfolioChat() {
        _ = open(PortfolioProject.newChat, near: focusedId)
    }

    func goToProject(_ id: String) {
        let owner = ProjectHub.ownerId(id)
        let name = ProjectHub.shared.displayName(id)
        if let home = workspace(ofOwner: owner) {
            switchWorkspace(home)
            return flash("\(name): workspace \(home + 1)")
        }
        if let free = Workspace.firstFree(in: workspaces) { switchWorkspace(free) }
        open(TileURI.luca(project: id, tool: "project"))
    }

    /// A workspace's name for the status line: the one the user gave it, else
    /// the project most of its tiles belong to. Nil for an empty one with no name.
    func workspaceLabel(_ index: Int) -> (text: String, owner: String?)? {
        let ws = workspaces[index]
        let owner = Self.mainOwner(ws.tiles.compactMap { tiles[$0]?.owner })
        return ws.label(ownerName: owner.map { Self.ownerName($0) }).map { ($0, owner) }
    }

    /// `Space W`, `:ws name`, or a right click on its number: ask for the name.
    func askWorkspaceName(_ index: Int) {
        PaletteController.shared.ask("name workspace \(index + 1)", initial: workspaces[index].name ?? "") { [weak self] text in
            self?.nameWorkspace(index, text)
        }
    }

    /// Name a workspace, or with nil go back to its project's name.
    func nameWorkspace(_ index: Int, _ typed: String?) {
        let name = typed.flatMap(Workspace.cleanName)
        workspaces[index].name = name
        scheduleSave()
        flash(name.map { "Workspace \(index + 1) is “\($0)”" } ?? "Workspace \(index + 1) has no name of its own")
    }

    /// `:ws <1-9>`, `:ws name [text]`, `:ws unname`.
    func runWorkspaceCommand(_ rest: String) {
        let (verb, text, _) = CommandCatalog.split(rest)
        switch verb {
        case "name", "rename":
            if text.isEmpty { askWorkspaceName(current) } else { nameWorkspace(current, text) }
        case "unname": nameWorkspace(current, nil)
        default:
            guard let n = Int(rest), (1...9).contains(n) else { return flash("Usage: ws <1-9> | name <text> | unname") }
            switchWorkspace(n - 1)
        }
    }

    /// The owner with the most tiles. The app's own tiles do not count. A
    /// tie goes to the name first in the alphabet, so the label is stable.
    nonisolated static func mainOwner(_ owners: [String]) -> String? {
        var counts: [String: Int] = [:]
        for id in owners where id != appOwner { counts[id, default: 0] += 1 }
        return counts.max { a, b in a.value != b.value ? a.value < b.value : a.key > b.key }?.key
    }

    /// The workspace that is this project's: the one where it has the most
    /// tiles and is the main owner.
    func workspace(ofOwner owner: String) -> Int? {
        workspaces.indices
            .filter { index in Self.mainOwner(workspaces[index].tiles.compactMap { tiles[$0]?.owner }) == owner }
            .max { a, b in count(owner, in: a) < count(owner, in: b) }
    }

    private func count(_ owner: String, in index: Int) -> Int {
        workspaces[index].tiles.filter { tiles[$0]?.owner == owner }.count
    }

    /// `Space f`, `:file`: the project's files in the palette (`GET /files`);
    /// one opens in a file tile. With no host yet, the palette asks for a path.
    func pickFile(in project: String) {
        guard let host = ProjectHub.shared.client(project) else {
            PaletteController.shared.ask("file in \(ProjectHub.shared.displayName(project)) (a path in the folder)") { [weak self] path in
                self?.openOrFocus(FileContent.address(project: project, path: path))
            }
            return
        }
        Task { [weak self] in
            do {
                let list = try await host.files()
                guard !list.files.isEmpty || !list.quiet.isEmpty else { self?.flash("No files in this project"); return }
                let choice = { (path: String, when: [String]) in
                    PaletteChoice(title: (path as NSString).lastPathComponent, detail: path, onlyWhenTyped: when,
                                  penalty: Self.fileDepthPenalty(path)) { [weak self] in
                        self?.openOrFocus(FileContent.address(project: project, path: path))
                    }
                }
                let count = list.files.count + list.quiet.count
                // Shallow files first, also before anything is typed.
                let byDepth = { (paths: [String]) in paths.enumerated()
                    .sorted { (Self.fileDepthPenalty($0.element), $0.offset) < (Self.fileDepthPenalty($1.element), $1.offset) }
                    .map(\.element) }
                PaletteController.shared.choose("open a file" + (list.truncated ? " (first \(count))" : ""),
                                                byDepth(list.files).map { choice($0, []) } + byDepth(list.quiet).map { choice($0, list.quietWhen) })
            } catch {
                self?.flash(ErrorText.message(error))
            }
        }
    }

    /// Ranks a root file above an equal match deeper in the tree
    /// (`README.md` before `docs/a/README.md`). 10 a folder level.
    nonisolated static func fileDepthPenalty(_ path: String) -> Int {
        path.split(separator: "/").count.advanced(by: -1) * 10
    }

    /// `Space g`, `:page`: a path on the project's `luca serve`, or a full URL.
    func askPage(in project: String) {
        PaletteController.shared.ask("web page: a path on luca serve (/health) or a URL") { [weak self] typed in
            self?.openOrFocus(PageContent.address(project: project, typed: typed))
        }
    }
}

extension Shell {
    /// Focus the tile at this address if one is open, else open it.
    func openOrFocus(_ uri: TileURI) {
        if let open = tiles.values.first(where: { $0.uri == uri }) { focusTile(open.id) } else { self.open(uri) }
    }

    /// An assistant asked for a canvas: open it grouped with the chat that
    /// asked, on that chat's workspace (not the one in view): right of a
    /// wide chat, above a tall one. The keyboard stays where it is. An open
    /// canvas stays as it is.
    func showCanvas(_ uri: TileURI, chat conversationId: String?) {
        showBesideChat(uri, chat: conversationId, replacesSimpleCanvas: true)
    }

    /// Open a tile an assistant asked for (a canvas, a run) grouped with
    /// the chat that asked, or on that chat's workspace when its tile is
    /// gone (`ChatPlace`). `replacesSimpleCanvas`: in simple mode it takes
    /// the simple chat's canvas's place.
    func showBesideChat(_ uri: TileURI, chat conversationId: String?, replacesSimpleCanvas: Bool = false) {
        guard !tiles.values.contains(where: { $0.uri == uri }) else { return }
        // In the order of the workspaces: `tiles` has no order.
        let chats: [ChatPlace.Chat] = workspaces.indices.flatMap { index in
            workspaces[index].tiles.compactMap { id in
                guard let tile = tiles[id], tile.uri.project == uri.project,
                      let chat = tile.content as? WorkbenchChatContent else { return nil }
                return ChatPlace.Chat(id: id, conversation: chat.conversationId, workspace: index)
            }
        }
        let place = ChatPlace.pick(
            conversation: conversationId, chats: chats, focused: focusedId, current: current,
            left: conversationId.flatMap { chatHomes[ChatPlace.key(project: uri.project, conversation: $0)] },
            projectHome: workspace(ofOwner: Self.owner(of: uri))
        )
        switch place {
        case .beside(let chat):
            // Simple mode keeps one canvas: the new one takes the old one's place.
            if replacesSimpleCanvas, replaceSimpleCanvas(with: uri, chat: chat) { return }
            open(uri, focus: false, near: chat, group: true, onTop: true)
        case .on(let index):
            let focused = workspaces[index].focused
            open(uri, workspace: index, focus: false)
            if let focused { workspaces[index].focused = focused }
        }
    }

    /// A chat tile is going away. Its reply may still run on the host: what
    /// it opens later goes to the workspace the chat was on.
    func rememberChatHome(_ tile: Tile, workspace index: Int) {
        guard let chat = tile.content as? WorkbenchChatContent, chat.conversationId != "new" else { return }
        chatHomes[ChatPlace.key(project: tile.uri.project, conversation: chat.conversationId)] = index
    }

    /// lucaPortfolio sent copies to review: remember the receiving project
    /// (it may be one the app never opened), then one change tile per
    /// helper beside the lucaPortfolio chat. The keyboard stays where it is.
    func showReview(_ review: PortfolioReview) {
        // The portfolio sends real paths; a known project may be listed through a symlink.
        let real = URL(fileURLWithPath: review.target).resolvingSymlinksInPath().path
        let known = ProjectHub.shared.recent.first { !$0.isRemote && URL(fileURLWithPath: $0.path).resolvingSymlinksInPath().path == real }
        switch known.map({ .success($0) }) ?? ProjectHub.shared.remember(path: review.target) {
        case .failure(let error):
            flash(error.errorDescription ?? "Could not open \(review.target)")
        case .success(let project):
            let uris = review.changes
                .map { TileURI.luca(project: project.id, tool: "change", options: $0.options) }
                .filter { uri in !tiles.values.contains { $0.uri == uri } }
            guard !uris.isEmpty else { return }
            // Beside the lucaPortfolio chat, wherever the keyboard is now.
            let isChat = { (id: UUID) in self.tiles[id].map { $0.uri.project == PortfolioProject.id && $0.uri.kind == "chat" } ?? false }
            let chat = focusedId.flatMap { isChat($0) ? $0 : nil }
                ?? workspace.tiles.first(where: isChat)
                ?? tiles.keys.first(where: isChat)
            if let near = chat ?? focusedId { openBeside(uris, near: near) } else { uris.forEach { open($0) } }
        }
    }

    /// `Space r`: this project's registry. The project is the focused
    /// tile's, else the one this workspace shows; with neither, the
    /// palette asks which known project.
    func openRegistry() {
        withProject("registry of which project") { [weak self] project in
            self?.openOrFocus(TileURI.luca(project: project, tool: "registry"))
        }
    }

    /// `Space e`: this project's console.
    func openConsole() {
        withProject("console of which project") { [weak self] project in
            self?.openOrFocus(TileURI.luca(project: project, tool: "console"))
        }
    }

    /// `Space x`: the palette lists the project's commands; one opens its
    /// command tile. With no host running yet, the registry opens on its
    /// commands stack (which starts the host).
    func pickCommand() {
        withProject("run a command of which project") { [weak self] project in
            self?.pickCommand(in: project)
        }
    }

    func pickCommand(in project: String) {
        guard let host = ProjectHub.shared.client(project) else {
            openOrFocus(TileURI.luca(project: project, tool: "registry", options: [.init(name: "stack", value: "commands")]))
            return flash("Starting the host: pick a command in the registry")
        }
        Task { [weak self] in
            do {
                let reply = try await host.registries()
                let cards = reply.stacks.first { $0.id == "commands" }?.cards ?? []
                guard !cards.isEmpty else { self?.flash("This project has no commands"); return }
                PaletteController.shared.choose("run a command", cards.map { card in
                    PaletteChoice(title: card.title, detail: [card.badge, card.subtitle.isEmpty ? nil : card.subtitle].compactMap { $0 }.joined(separator: " · ")) { [weak self] in
                        guard let uri = TileURI(TileURI.lucaScheme + project + "/" + card.address) else { return }
                        self?.openOrFocus(uri)
                    }
                })
            } catch {
                self?.flash(ErrorText.message(error))
            }
        }
    }

    /// The project a project key means (`ProjectPick`); with none, the
    /// palette asks which known project.
    /// The project a command means without asking: the focused tile's, else
    /// the one project of the workspace, else the only project known.
    var impliedProject: String? {
        let here = workspaces[current].tiles.compactMap { tiles[$0]?.uri }
        if let project = ProjectPick.current(focused: focusedTile?.uri, workspace: here) { return project }
        let known = ProjectHub.shared.recent
        return known.count == 1 ? known[0].id : nil
    }

    func withProject(_ prompt: String, _ run: @escaping (String) -> Void) {
        let here = workspaces[current].tiles.compactMap { tiles[$0]?.uri }
        if let project = ProjectPick.current(focused: focusedTile?.uri, workspace: here) { return run(project) }
        let known = ProjectHub.shared.recent
        guard !known.isEmpty else { return flash("No projects yet. Open one with :open-project <path>") }
        PaletteController.shared.choose(prompt, known.map { project in
            PaletteChoice(title: project.label, detail: project.path) { run(project.id) }
        })
    }
}

/// Which project a project key means. Pure, so it is tested.
enum ProjectPick {
    /// The focused tile's project; else the only project this workspace's
    /// tiles show. Nil when there is none, or more than one to choose from.
    static func current(focused: TileURI?, workspace: [TileURI]) -> String? {
        if let project = focused?.project { return project }
        var seen: [String] = []
        for uri in workspace { if let p = uri.project, !seen.contains(p) { seen.append(p) } }
        return seen.count == 1 ? seen[0] : nil
    }
}

/// Where a tile an assistant asked for opens. Pure.
enum ChatPlace: Equatable {
    /// Grouped with this chat tile.
    case beside(UUID)
    /// Alone on this workspace.
    case on(Int)

    /// An open chat tile of the project.
    struct Chat {
        let id: UUID
        let conversation: String
        let workspace: Int
    }

    static func key(project: String?, conversation: String) -> String {
        "\(project ?? "")|\(conversation)"
    }

    /// The chat that asked, if its tile is open. A named chat never follows
    /// the user: with no tile it is the workspace its tile `left`, else the
    /// project's. `current` is last, for a project with no tile anywhere.
    static func pick(conversation: String?, chats: [Chat], focused: UUID?, current: Int, left: Int?, projectHome: Int?) -> ChatPlace {
        if let conversation {
            let open = chats.filter { $0.conversation == conversation }
            if let chat = open.first(where: { $0.workspace == current }) ?? open.first { return .beside(chat.id) }
            if let left { return .on(left) }
            // A guide or a manual asks while its new chat opens: that tile does not know its id yet.
            let opening = chats.filter { $0.conversation == "new" }
            if let chat = opening.first(where: { $0.id == focused }) ?? opening.first(where: { $0.workspace == current }) ?? opening.first { return .beside(chat.id) }
            return .on(projectHome ?? current)
        }
        // No chat named: the project's chat in focus, one in view, then one anywhere.
        let chat = chats.first { $0.id == focused } ?? chats.first { $0.workspace == current } ?? chats.first
        return chat.map { .beside($0.id) } ?? .on(projectHome ?? current)
    }
}
