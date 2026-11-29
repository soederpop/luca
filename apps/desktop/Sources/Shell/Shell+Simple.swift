import AppKit

/// Simple mode: one chat, full screen on a workspace of its own, and the
/// canvas its assistant draws on beside it. No keys to learn: the keys
/// panel is away, the status line is three buttons, and a letter typed
/// anywhere goes to the message box.
///
/// It belongs to one workspace (the one that holds `simpleChat`). Every
/// other workspace is the full workbench as before.
extension Shell {
    /// `:simple`, the View menu and the bar's button.
    func toggleSimple() {
        if simple { leaveSimple() } else { enterSimple() }
    }

    func enterSimple() {
        // Already set up on another workspace: go back to it.
        if let id = simpleChat, let ws = workspaceIndex(of: id) {
            if ws != current { switchWorkspace(ws) }
            focusSimpleChat()
            return
        }
        // A chat in focus becomes the simple chat, with its group.
        if let tile = focusedTile, tile.content is WorkbenchChatContent { return startSimple(chat: tile.id) }
        withProject("simple mode in which project") { [weak self] project in self?.openSimpleChat(project: project) }
    }

    func leaveSimple() {
        guard simpleChat != nil else { return flash("Simple mode is off") }
        simpleChat = nil
        KeysPanelController.shared.update()
        applyLayout(animated: true)
        flash("Full workbench. :simple goes back to simple mode")
        scheduleSave()
    }

    /// A fresh conversation with the same assistant, in the simple chat's
    /// place. Its canvas stays.
    func simpleNewChat() {
        guard let id = simpleChat, let chat = tiles[id]?.content as? WorkbenchChatContent else { return }
        // `replace` moves `simpleChat` to the new tile.
        replace(id, with: WorkbenchChat.newChat(project: chat.projectId, assistant: chat.assistant))
        focusSimpleChat()
    }

    /// Ask the project's host who can chat, then open the chat on a free workspace.
    private func openSimpleChat(project: String) {
        flash("Starting simple mode")
        ProjectHub.shared.withClient(project) { [weak self] client in
            guard let self else { return }
            guard let client else { return self.flash("The project's host did not start") }
            Task { @MainActor in
                do {
                    let reply = try await client.assistants()
                    let names = reply.assistants.map(\.name)
                    if let name = SimpleMode.assistant(from: names) {
                        self.openSimple(WorkbenchChat.newChat(project: project, assistant: name))
                    } else if names.isEmpty {
                        self.flash(reply.notice ?? "This project has no assistant to chat with")
                    } else {
                        PaletteController.shared.choose("simple mode with", reply.assistants.map { a in
                            PaletteChoice(title: a.name, detail: a.description) {
                                self.openSimple(WorkbenchChat.newChat(project: project, assistant: a.name))
                            }
                        })
                    }
                } catch {
                    self.flash(ErrorText.message(error))
                }
            }
        }
    }

    private func openSimple(_ uri: TileURI) {
        guard let target = workspace.isEmpty ? current : workspaces.indices.first(where: { workspaces[$0].isEmpty }) else {
            return flash("Simple mode needs an empty workspace. Close the tiles of one first")
        }
        // An empty workspace has no tree to build: the first tile is its leaf.
        workspaces[target].mode = .organized
        guard let id = open(uri, workspace: target, focus: false) else { return }
        startSimple(chat: id)
    }

    /// Make the chat tile `id` the simple chat: alone (with its group) on
    /// an organized workspace, in view, with the keyboard in its message box.
    private func startSimple(chat id: UUID) {
        guard let from = workspaceIndex(of: id) else { return }
        var target = from
        if Set(workspaces[from].tiles) != Set(workspaces[from].members(of: id)) {
            guard let empty = workspaces.indices.first(where: { workspaces[$0].isEmpty }) else {
                return flash("Simple mode needs an empty workspace. Close the tiles of one first")
            }
            if from != current { switchWorkspace(from) }
            send(id, to: empty)
            target = empty
        }
        // Set before the area is asked for: a simple workspace leaves no room for the keys panel.
        simpleChat = id
        if workspaces[target].mode == .free {
            workspaces[target].toggleMode(in: organizedArea(for: target), gap: Self.gap)
        }
        if target == current { applyLayout(animated: true) } else { switchWorkspace(target) }
        KeysPanelController.shared.update()
        focusSimpleChat()
        flash("Simple mode. \"Full workbench\" goes back")
        scheduleSave()
    }

    private func focusSimpleChat() {
        guard let id = simpleChat, let tile = tiles[id] else { return }
        focusTile(id)
        _ = tile.content.perform("lucaChat.input")
    }

    /// Simple mode shows one canvas: a new one takes the place of the one
    /// beside the simple chat. True when it did. The keyboard stays in the chat.
    func replaceSimpleCanvas(with uri: TileURI, chat: UUID) -> Bool {
        guard chat == simpleChat, let ws = workspaceIndex(of: chat),
              let old = workspaces[ws].members(of: chat).first(where: { tiles[$0]?.content.kindId == CanvasContent.kind.id }) else { return false }
        let hadFocus = focusedId
        replace(old, with: uri)
        if ws == current, let hadFocus, hadFocus != old, tiles[hadFocus] != nil { focusTile(hadFocus) }
        return true
    }

    /// A key in simple mode. Nil lets the app's own router have it; else
    /// the answer for `handle` (true: used, false: the window gets it).
    func handleSimple(_ stroke: KeyStroke, characters: String?) -> Bool? {
        let chat = focusedTile?.content as? WorkbenchChatContent
        switch SimpleKeys.route(stroke, mode: mode, onChat: chat != nil) {
        case .app:
            return nil
        case .pass:
            return false
        case .swallow:
            return true
        case .stop:
            let running = chat ?? simpleChat.flatMap { tiles[$0]?.content as? WorkbenchChatContent }
            if let running, running.transcript.busy { running.stopReply() }
            return true
        case .focusInput:
            focusSimpleChat()
            return true
        case .type:
            guard let chat, let tile = focusedTile else { return false }
            // The message box takes the keyboard now, so this same key
            // lands in it as typed.
            if giveKeyboardToMessageBox(of: tile) {
                setMode(.insert)
                return false
            }
            chat.draft += characters ?? ""
            _ = chat.perform("lucaChat.input")
            return true
        }
    }

    /// Put the caret at the end of the chat's message box. False when the
    /// box is not in the window yet.
    private func giveKeyboardToMessageBox(of tile: Tile) -> Bool {
        guard let window = tile.controller?.window,
              let field = Self.textFields(in: window.contentView).last,
              window.makeFirstResponder(field) else { return false }
        // A field that takes the keyboard selects its text; the key would replace the draft.
        if let editor = field.currentEditor() {
            editor.selectedRange = NSRange(location: editor.string.utf16.count, length: 0)
        }
        return true
    }

    private static func textFields(in view: NSView?) -> [NSTextField] {
        guard let view, !view.isHidden else { return [] }
        var found: [NSTextField] = []
        if let field = view as? NSTextField, field.isEditable { found.append(field) }
        for sub in view.subviews { found += textFields(in: sub) }
        return found
    }
}

/// Which assistant simple mode talks to. Pure, so it is tested.
enum SimpleMode {
    /// lucaArchitect builds things in the project, so it comes first; else
    /// the project's only assistant. Nil when the human has to pick.
    /// Guides are scripts, not assistants.
    static func assistant(from names: [String]) -> String? {
        let real = names.filter { !$0.hasPrefix("guide:") }
        if real.contains("lucaArchitect") { return "lucaArchitect" }
        return real.count == 1 ? real[0] : nil
    }
}

/// What a key does in simple mode. Pure, so it is tested.
enum SimpleKeys {
    enum Route: Equatable {
        /// The app's own router has it (`Mod` and `Cmd` keys, a text field's typing).
        case app
        /// Text with no field in focus: it goes to the chat's message box.
        case type
        /// Enter with no field in focus: the message box takes the keyboard.
        case focusInput
        /// `Esc`: stop a reply that is coming. It never leaves the message box.
        case stop
        /// The window gets it (a page in a canvas).
        case pass
        case swallow
    }

    static func route(_ stroke: KeyStroke, mode: InputMode, onChat: Bool) -> Route {
        // The palette, hints and resize have their own keys.
        guard mode == .normal || mode == .insert else { return .app }
        if stroke == KeyRouter.escape { return .stop }
        // A text field has the keyboard: it types.
        guard mode == .normal else { return .app }
        if stroke.cmd || stroke.ctrl || stroke.mod { return .app }
        // No single-letter keys here: on a canvas the page gets them.
        guard onChat else { return .pass }
        if stroke.key == "Enter" { return .focusInput }
        return isText(stroke) ? .type : .swallow
    }

    static func isText(_ stroke: KeyStroke) -> Bool {
        stroke.key.count == 1 || stroke.key == "Space"
    }
}
