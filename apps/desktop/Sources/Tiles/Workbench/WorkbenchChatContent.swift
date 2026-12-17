import SwiftUI
import AppKit
import Combine
import MarkdownUI

/// A workbench chat as the tile draws it: the saved messages, and the reply
/// in flight (the user's message, the text so far, its tool calls). Socket
/// frames move it on. One reply at a time per conversation, so every frame
/// of this conversation belongs to the live turn. Pure, so it is tested.
struct WorkbenchChatTranscript: Equatable {
    struct Live: Equatable {
        var turnId: String?
        var user: String
        var text = ""
        var reasoning = ""
        var tools: [WorkbenchChatTool] = []
        var attachments: [WorkbenchChatAttachment] = []
    }

    private(set) var messages: [WorkbenchChatMessage] = []
    private(set) var live: Live?
    /// The last turn's failure, in the host's words.
    private(set) var error: String?
    private var counter = 0

    var busy: Bool { live != nil }

    /// The conversation as the host opened it.
    mutating func load(_ view: WorkbenchChatView) {
        messages = view.messages ?? []
        if let l = view.live {
            live = Live(turnId: l.turnId, user: l.user, text: l.text, reasoning: l.reasoning ?? "", tools: l.tools, attachments: l.attachments ?? [])
        } else {
            live = nil
        }
    }

    /// This tile sent a message: show it at once.
    mutating func begin(user: String, attachments: [WorkbenchChatAttachment] = []) {
        error = nil
        live = Live(turnId: nil, user: user, attachments: attachments)
    }

    /// The send failed before a turn started.
    mutating func abandon(_ why: String) {
        live = nil
        error = why
    }

    /// Apply one `chat-*` frame of this conversation.
    mutating func apply(_ frame: WorkbenchEvent) {
        switch frame.type {
        case "chat-start":
            if live == nil || live?.turnId != nil && live?.turnId != frame.turnId {
                live = Live(turnId: frame.turnId, user: frame.text ?? "", attachments: frame.attachments ?? [])
            } else {
                live?.turnId = frame.turnId
                // The host's copies have their paths in the project.
                if let saved = frame.attachments { live?.attachments = saved }
            }
            error = nil
        case "chat-delta":
            guard let text = frame.text else { return }
            if live == nil { live = Live(turnId: frame.turnId, user: "") }
            live?.text += text
        case "chat-reasoning":
            guard let text = frame.text else { return }
            if live == nil { live = Live(turnId: frame.turnId, user: "") }
            live?.reasoning += text
        case "chat-history":
            // A retry or a clear rewrote the history: the host's copy wins.
            messages = frame.messages ?? []
            error = nil
        case "chat-tool":
            guard let tool = frame.tool else { return }
            if live == nil { live = Live(turnId: frame.turnId, user: "") }
            if let i = live?.tools.firstIndex(where: { $0.id == tool.id }) { live?.tools[i] = tool } else { live?.tools.append(tool) }
        case "chat-done", "chat-error":
            let turn = live ?? Live(turnId: frame.turnId, user: "")
            if !turn.user.isEmpty || !turn.attachments.isEmpty {
                messages.append(WorkbenchChatMessage(id: nextId(), role: "user", text: turn.user, tools: [],
                                                     attachments: turn.attachments.isEmpty ? nil : turn.attachments))
            }
            let text = frame.type == "chat-done" ? (frame.text ?? turn.text) : turn.text
            if !text.isEmpty || !turn.tools.isEmpty || !turn.reasoning.isEmpty || frame.aborted == true {
                messages.append(WorkbenchChatMessage(id: nextId(), role: "assistant", text: text, tools: turn.tools, aborted: frame.aborted,
                                                     reasoning: turn.reasoning.isEmpty ? nil : turn.reasoning))
            }
            if frame.type == "chat-error" { error = frame.error ?? "The reply failed" }
            live = nil
        default:
            break
        }
    }

    private mutating func nextId() -> String {
        counter += 1
        return "local-\(counter)"
    }
}

/// `luca://<project>/chat/<conversationId>?assistant=<name>`: a chat with
/// one of the project's assistants, run by the host with Luca's own
/// `assistant` and `conversationHistory` (`POST /chat/open|send|stop`). The
/// reply streams over the socket token by token; tool calls show as they
/// start and end. `new` as the id asks the host for a fresh conversation;
/// the tile then takes the real id, so it opens the same one after a restart.
///
/// `?say=<text>` sends that as the first message once the chat is open, then
/// drops the option (a doc tile's `c` hands the document over that way).
/// `?extends=<conversationId>&extendsAssistant=<name>` opens it as the tech
/// support chat of that conversation: the host gives it tools to change that
/// chat's added tools. `?about=<name>` opens it about an assistant: the host
/// briefs it on that assistant's files. `?aboutHelper=<registry>/<id>` opens
/// it about a helper: the host briefs it on the inspector's docs and source.
/// briefs it on that assistant's files and gives it the editor's tools.
///
/// `i` writes, `Enter` sends, `Ctrl-c` stops the reply, `h` past
/// conversations, `n` a new chat, `t` tools for this chat, `s` tech support,
/// `, i` the tool call history at the side, `, c` computer use for this chat.
/// `:say <text>` sends from the command line. `/console` as a message opens
/// a console beside the chat with `assistant` in scope.
@MainActor
final class WorkbenchChatContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-chat", label: "Chat", glyph: "bubble.left.and.text.bubble.right") { uri, _ in
        WorkbenchChatContent(uri: uri)
    }

    let assistant: String
    @Published private(set) var conversationId: String
    @Published private(set) var transcript = WorkbenchChatTranscript()
    @Published private(set) var opened: WorkbenchChatView?
    @Published private(set) var loadError: String?
    @Published var draft = ""
    /// Messages sent while a reply was still coming. The next one goes out
    /// when the reply ends; "send now" stops the reply so it goes out at once.
    @Published private(set) var queued: [String] = []
    /// Files waiting in the message box for the next message: pasted,
    /// dropped or picked (`A`). The host saves them in the project.
    @Published private(set) var pendingAttachments: [ChatAttachmentDraft] = []
    /// The tools added to this conversation only, as the host last said.
    @Published private(set) var extensions: [WorkbenchChatExtension] = []
    /// Set on a tech support chat: the chat it changes.
    let target: WorkbenchChatTarget?
    /// Set on a chat about an assistant (`?about=<name>`): the host briefs
    /// the chat on that assistant's files and gives it the tools to change them.
    let about: WorkbenchChatAbout?
    @Published private(set) var inputTick = 0
    /// This conversation's own provider, model and effort, and where the next turn goes.
    @Published private(set) var settings = WorkbenchChatSettings()
    @Published private(set) var routing: WorkbenchChatRouting?
    @Published private(set) var modelText: String?
    /// A settings change is on its way to the host.
    @Published var applyingSettings = false
    /// This conversation's computer use, as the host last said (`, c`).
    @Published var computerUse: WorkbenchChatComputerUse?
    /// The cards pinned to this conversation, as the host last said. A
    /// question of a tool call is on its tool instead (`tool.card`).
    @Published var pinnedCards: [WorkbenchChatCard] = []
    /// View preferences, for every chat tile (`, T` and `, o`).
    @Published var showThinking = WorkbenchChatContent.prefs.bool(forKey: WorkbenchChatContent.thinkingKey)
    @Published var showToolOutput = WorkbenchChatContent.prefs.object(forKey: WorkbenchChatContent.toolOutputKey) as? Bool ?? true
    /// The message `] ]` and `[ [` are on; `o` and `y m` act on it.
    @Published var cursor: String?
    /// Messages whose tool calls and thinking are open while those are hidden.
    @Published var expanded: Set<String> = []
    /// The tool call history panel at the side is open (`, i`). Per tile.
    @Published var showToolHistory = false
    private var frameWatch: AnyCancellable?
    private var openTask: Task<Void, Never>?
    private var rechecking = false
    /// Set when the chat lives inside another tile (a doc tile's chat tab):
    /// a delete calls it instead of closing the tile, which is not the chat's.
    var onDeleted: (() -> Void)?
    /// This chat's voice link, while voice is on (`, v`).
    @Published private(set) var voice: VoiceSocket?

    init(uri: TileURI) {
        assistant = uri.option("assistant") ?? ""
        conversationId = uri.id ?? "new"
        if let id = uri.option("extends"), let other = uri.option("extendsAssistant"), !id.isEmpty, !other.isEmpty {
            target = WorkbenchChatTarget(assistant: other, conversationId: id)
        } else {
            target = nil
        }
        if let name = uri.option("about"), !name.isEmpty {
            about = WorkbenchChatAbout(assistant: name)
        } else if let helper = uri.option("aboutHelper"), let address = HelperAddress(helper) {
            about = WorkbenchChatAbout(helper: .init(registry: address.registry, id: address.id))
        } else {
            about = nil
        }
        super.init(kindId: Self.kind.id, uri: uri, title: "\(uri.option("assistant") ?? "chat") · new chat")
    }

    override func makeBody() -> AnyView { AnyView(LucaChatView(model: self)) }
    override var zoomScope: ZoomScope? { .chats }

    override func hostChanged(_ client: WorkbenchClient?) {
        openTask?.cancel()
        frameWatch = nil
        guard let client else {
            if transcript.busy { transcript.abandon("The workbench host stopped during the reply") }
            voiceOff()
            return
        }
        client.connect()
        frameWatch = client.events
            .filter { $0.type.hasPrefix("chat-") }
            .sink { [weak self] frame in self?.take(frame) }
        open(client)
    }

    override func stop() {
        openTask?.cancel()
        frameWatch = nil
        voiceOff()
        super.stop()
    }

    // MARK: Voice

    /// Talk to this chat: the mic listens, each pause sends what was said,
    /// and the reply is spoken. The host does the speech work.
    func toggleVoice() {
        if voice != nil { return voiceOff() }
        guard let host else { return Shell.shared.flash("No workbench host yet") }
        guard opened != nil, conversationId != "new" else { return Shell.shared.flash("Still opening the chat") }
        guard !assistant.hasPrefix("guide:") else { return Shell.shared.flash("A guide has no voice") }
        let socket = VoiceSocket(assistant: assistant, conversationId: conversationId)
        voice = socket
        Task { [weak self] in
            await VoiceCoordinator.shared.start(socket, client: host)
            guard let self else { return }
            if !VoiceCoordinator.shared.isActive(socket) {
                self.voice = nil
                Shell.shared.flash(VoiceCoordinator.shared.lastError ?? "Voice did not start")
            }
        }
    }

    func voiceOff() {
        guard let socket = voice else { return }
        VoiceCoordinator.shared.stop(ifUsing: socket)
        voice = nil
    }

    /// Another chat took the mic, or the link dropped.
    func voiceLost() {
        if let socket = voice, !VoiceCoordinator.shared.isActive(socket) { voice = nil }
    }

    private func take(_ frame: WorkbenchEvent) {
        guard frame.assistant == assistant, frame.conversationId == conversationId, conversationId != "new" else { return }
        switch frame.type {
        case "chat-extensions":
            extensions = frame.extensions ?? []
            return
        case "chat-settings":
            settings = frame.settings ?? WorkbenchChatSettings()
            routing = frame.routing
            modelText = frame.modelText
            if let name = frame.title, !name.isEmpty { title = "\(WorkbenchChat.shownName(assistant)) · \(name)" }
            return
        case "chat-computer-use":
            computerUse = frame.computerUse
            return
        case "chat-card", "chat-card-removed":
            takeCard(frame)
            return
        case "chat-deleted":
            Shell.shared.flash("Deleted the chat")
            if let onDeleted { onDeleted() } else { Shell.shared.close(tileId) }
            return
        default:
            break
        }
        let wasBusy = transcript.busy
        transcript.apply(frame)
        refreshLabel()
        // The reply ended cleanly: the next queued message goes out. After a
        // failure the queue waits, so a broken host does not eat every message.
        if wasBusy, !transcript.busy, frame.type == "chat-done", !queued.isEmpty {
            let next = queued.removeFirst()
            if !send(next) { queued.insert(next, at: 0) }
        }
    }

    private func open(_ client: WorkbenchClient) {
        guard !assistant.isEmpty else { loadError = "This address names no assistant (?assistant=<name>)"; return }
        stateLabel = "opening"
        openTask = Task { [weak self] in
            guard let self else { return }
            do {
                let view = try await client.openChat(assistant: self.assistant, conversationId: self.conversationId, target: self.target, about: self.about)
                guard !Task.isCancelled else { return }
                if view.ok == false {
                    self.loadError = view.error ?? "Could not open the chat"
                    self.stateLabel = "error"
                    return
                }
                if let id = view.conversationId, id != self.conversationId {
                    self.conversationId = id
                    self.uri = self.uri.with(id: id)
                }
                self.extensions = view.extensions ?? []
                self.pinnedCards = view.cards ?? []
                self.loadError = nil
                self.transcript.load(view)
                self.adopt(view)
                // `?say=`: a first message the opener wrote (a doc tile's `c`), sent once.
                if let say = self.uri.option("say"), !say.isEmpty {
                    self.uri = self.uri.with(option: "say", nil)
                    Shell.shared.scheduleSave()
                    self.send(say)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.loadError = ErrorText.message(error)
                self.stateLabel = "error"
            }
        }
    }

    /// A view the host answered (open, settings, clear, rename).
    /// `transcript` also takes its messages (after a clear).
    func adopt(_ view: WorkbenchChatView, transcript reload: Bool = false) {
        if reload { transcript.load(view) }
        opened = view
        settings = view.settings ?? WorkbenchChatSettings()
        routing = view.routing
        modelText = view.modelText
        computerUse = view.computerUse
        title = "\(WorkbenchChat.shownName(assistant)) · \(view.title ?? "chat")"
        refreshLabel()
    }

    func refreshLabel() {
        if transcript.busy { stateLabel = "streaming" }
        else if transcript.error != nil { stateLabel = "failed" }
        else { stateLabel = "\(transcript.messages.count) msgs" }
    }

    // MARK: Actions

    func submit() {
        let text = draft
        let files = pendingAttachments
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty else { return }
        if files.isEmpty, magicCommand(text) { draft = ""; return }
        if opened?.readOnly != nil { return recheck() }
        if transcript.busy, !files.isEmpty {
            Shell.shared.flash("A reply is still coming. The files wait in the box; Ctrl-c stops the reply")
            return
        }
        if !files.isEmpty {
            if send(text, attachments: files) { draft = "" }
            return
        }
        if transcript.busy {
            queued.append(text)
            draft = ""
            return
        }
        if send(text) { draft = "" }
    }

    /// A read-only chat was asked to send. Ask the host again: the other app
    /// may be done, and may have added messages. The draft stays in the box
    /// until the chat takes messages, and then goes out.
    private func recheck() {
        guard let host, !rechecking else { return }
        rechecking = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.rechecking = false }
            do {
                let view = try await host.openChat(assistant: self.assistant, conversationId: self.conversationId, target: self.target, about: self.about)
                guard view.ok != false else { return Shell.shared.flash(view.error ?? "Could not open the chat") }
                self.adopt(view, transcript: true)
                if let why = view.readOnly { Shell.shared.flash(why) } else { self.submit() }
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    /// Send queued message `index` ahead of the rest. With a reply still
    /// coming it stops that reply first; the message goes out when the host
    /// confirms the stop (`chat-done`, via the queue).
    func sendNow(_ index: Int) {
        guard queued.indices.contains(index) else { return }
        let text = queued.remove(at: index)
        queued.insert(text, at: 0)
        if transcript.busy { stopReply() } else if send(text) { queued.removeFirst() }
    }

    func unqueue(_ index: Int) {
        guard queued.indices.contains(index) else { return }
        let text = queued.remove(at: index)
        if draft.isEmpty { draft = text }
    }

    /// A chat line the tile answers itself, never sent to the assistant.
    /// `/console` opens a console beside the chat whose scope has
    /// `assistant` as this chat's live instance (host session
    /// `chat-<conversationId>`). True when the line was one.
    func magicCommand(_ text: String) -> Bool {
        guard text.trimmingCharacters(in: .whitespacesAndNewlines) == "/console" else { return false }
        guard opened != nil, conversationId != "new" else { Shell.shared.flash("Still opening the chat"); return true }
        if assistant.hasPrefix("guide:") { Shell.shared.flash("A guide has no assistant to put in a console"); return true }
        let session = "chat-\(conversationId)"
        if let tile = Shell.shared.tiles.values.first(where: {
            $0.content.kindId == ConsoleContent.kind.id && $0.uri.authority == projectId && ($0.uri.id ?? "default") == session
        }) {
            Shell.shared.focusTile(tile.id)
            return true
        }
        _ = Shell.shared.open(ConsoleContent.address(project: projectId, session: session), focus: true, near: tileId, group: true)
        return true
    }

    @discardableResult
    func send(_ text: String, attachments files: [ChatAttachmentDraft] = []) -> Bool {
        if files.isEmpty, magicCommand(text) { return true }
        guard let host else { Shell.shared.flash("The workbench host is not running"); return false }
        guard opened != nil, conversationId != "new" else { Shell.shared.flash("Still opening the chat"); return false }
        guard !transcript.busy else { Shell.shared.flash("A reply is still coming. Ctrl-c stops it"); return false }
        // Shown at once by name; the host's copies replace them on chat-start.
        transcript.begin(user: text, attachments: files.map { WorkbenchChatAttachment(name: $0.name, mime: $0.mime, path: "", sizeText: $0.sizeText) })
        if !files.isEmpty { pendingAttachments.removeAll { d in files.contains(d) } }
        if transcript.messages.isEmpty {
            let first = text.split(separator: "\n").first.map(String.init) ?? text
            title = "\(WorkbenchChat.shownName(assistant)) · \(first.isEmpty ? (files.first?.name ?? "") : first)"
        }
        refreshLabel()
        let id = conversationId
        Task { [weak self] in
            var failed: String?
            do {
                let answer = try await host.sendChat(assistant: self?.assistant ?? "", conversationId: id, text: text, attachments: files)
                if answer.ok != true { failed = answer.error ?? "The send failed" }
            } catch {
                failed = ErrorText.message(error)
            }
            if let failed {
                self?.transcript.abandon(failed)
                // The files go back in the box, so a failed send loses nothing.
                if !files.isEmpty { self?.pendingAttachments.insert(contentsOf: files, at: 0) }
            }
            self?.refreshLabel()
        }
        return true
    }

    // MARK: Attachments

    /// `focus` gives the message box the keyboard (picker, drop); a paste
    /// is there already and `:attach` keeps the mode it ran in.
    func attach(_ files: [ChatAttachmentDraft], focus: Bool = true) {
        guard !files.isEmpty else { return }
        let room = max(0, Self.maxAttachments - pendingAttachments.count)
        pendingAttachments.append(contentsOf: files.prefix(room))
        if files.count > room { Shell.shared.flash("\(Self.maxAttachments) files at most per message") }
        else { Shell.shared.flash(files.count == 1 ? "Attached \(files[0].name)" : "Attached \(files.count) files") }
        if focus { inputTick += 1 }
    }

    func detach(_ id: UUID) { pendingAttachments.removeAll { $0.id == id } }

    static let maxAttachments = 20

    /// `Cmd-V` with files or pictures on the pasteboard attaches them; text pastes as text.
    override func paste(_ pasteboard: NSPasteboard) -> Bool {
        guard let files = ChatAttachments.read(pasteboard) else { return false }
        attach(files, focus: false)
        return true
    }

    func pickAttachments() {
        ChatAttachments.pick { [weak self] in self?.attach($0) }
    }

    /// Where a saved attachment is on this Mac; nil for a project on another machine.
    func attachmentURL(_ attachment: WorkbenchChatAttachment) -> URL? {
        guard !attachment.path.isEmpty, let folder = ProjectHub.shared.localFolder(projectId) else { return nil }
        return URL(fileURLWithPath: folder).appendingPathComponent(attachment.path)
    }

    /// Open a sent attachment in its own app (Preview, QuickTime).
    func openAttachment(_ attachment: WorkbenchChatAttachment) {
        guard let url = attachmentURL(attachment), FileManager.default.fileExists(atPath: url.path) else {
            return Shell.shared.flash(attachment.path.isEmpty ? "Still sending \(attachment.name)" : "\(attachment.path) is on the project's machine")
        }
        NSWorkspace.shared.open(url)
    }

    /// `:attach <path>`: a path from the project folder, absolute, or with `~`.
    private func attachPath(_ typed: String) {
        let path = (typed as NSString).expandingTildeInPath
        let url = path.hasPrefix("/") ? URL(fileURLWithPath: path)
            : URL(fileURLWithPath: ProjectHub.shared.localFolder(projectId) ?? FileManager.default.currentDirectoryPath).appendingPathComponent(path)
        guard FileManager.default.fileExists(atPath: url.path) else { return Shell.shared.flash("No file at \(url.path)") }
        if let file = ChatAttachments.load(url) { attach([file], focus: false) }
    }

    func stopReply() {
        guard let host, transcript.busy else { return Shell.shared.flash("No reply is coming") }
        let id = conversationId
        Task {
            do { try await host.stopChat(assistant: assistant, conversationId: id) } catch { Shell.shared.flash(ErrorText.message(error)) }
        }
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaChat.input": inputTick += 1
        case "lucaChat.stop": stopReply()
        case "lucaChat.history": WorkbenchChat.pickConversation(project: projectId, assistant: assistant)
        case "lucaChat.new": Shell.shared.open(WorkbenchChat.newChat(project: projectId, assistant: assistant))
        case "lucaChat.tools": chooseTools()
        case "lucaChat.support": openSupport()
        case "lucaChat.assistants": Shell.shared.focusOrOpenTool(project: projectId, tool: "assistants")
        case "lucaChat.reload": if let host { open(host) }
        case "lucaChat.restart": restartHost()
        case "lucaChat.next", "lucaChat.prev": moveCursor(action == "lucaChat.next" ? 1 : -1)
        case "lucaChat.details": toggleDetails()
        case "lucaChat.copyMessage": copyMessage()
        case "lucaChat.toolHistory": showToolHistory.toggle()
        case "lucaChat.attach": pickAttachments()
        case "lucaChat.answer": answerFromPalette()
        case "lucaChat.voice": toggleVoice()
        case "lucaChat.voiceInterrupt":
            guard voice != nil else { Shell.shared.flash("Voice is off"); return true }
            VoiceCoordinator.shared.interrupt()
        default: return performSetting(action)
        }
        return true
    }

    private func moveCursor(_ by: Int) {
        let ids = transcript.messages.map(\.id)
        guard !ids.isEmpty else { return }
        let index = cursor.flatMap { ids.firstIndex(of: $0) } ?? ids.count
        cursor = ids[min(max(index + by, 0), ids.count - 1)]
    }

    /// The message `o` and `y m` act on: the one under the cursor, else the last reply.
    private var cursorMessage: WorkbenchChatMessage? {
        transcript.messages.first { $0.id == cursor } ?? transcript.messages.last { $0.role == "assistant" }
    }

    private func toggleDetails() {
        let message = transcript.messages.first { $0.id == cursor }
            ?? transcript.messages.last { $0.role == "assistant" && (!$0.tools.isEmpty || !($0.reasoning ?? "").isEmpty) }
        guard let id = message?.id else { return Shell.shared.flash("No tool calls or thinking to open") }
        if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
    }

    private func copyMessage() {
        guard let message = cursorMessage else { return Shell.shared.flash("No message yet") }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(message.text, forType: .string)
        Shell.shared.flash("Copied the message")
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        switch verb {
        case "say":
            guard !rest.isEmpty || !pendingAttachments.isEmpty else { Shell.shared.flash("Usage: say <message>"); return true }
            send(rest, attachments: pendingAttachments)
        case "stop": stopReply()
        case "attach":
            switch rest {
            case "": pickAttachments()
            case "clear":
                pendingAttachments = []
                Shell.shared.flash("No files attached")
            default: attachPath(rest)
            }
        case "answer": rest.isEmpty ? answerFromPalette() : answerCard(text: rest)
        case "skip": skipCard()
        case "rename":
            guard !rest.isEmpty else { _ = perform("lucaChat.rename"); return true }
            rename(rest)
        case "retry": retry()
        case "clear": _ = perform("lucaChat.clear")
        case "export": _ = perform("lucaChat.export")
        case "model": rest.isEmpty ? chooseModel() : setModelText(rest)
        case "effort": rest.isEmpty ? chooseEffort() : applySettings(reasoningEffort: rest == "default" ? "" : rest)
        case "voice", "talk":
            switch rest {
            case "": toggleVoice()
            case "on": if voice == nil { toggleVoice() }
            case "off": voiceOff()
            default: Shell.shared.flash("Usage: voice [on|off]")
            }
        case "box":
            let size = KitTokens.TypeScale.md * ZoomSettings.shared.level(.chats)
            guard let height = ChatMessageBox.height(typed: rest, textSize: size) else {
                Shell.shared.flash("Usage: box <lines | auto>"); return true
            }
            Self.prefs.set(Double(height), forKey: ChatMessageBox.key)
            Shell.shared.flash(height == 0 ? "The message box grows with the text" : "The message box is \(rest.trimmingCharacters(in: .whitespaces)) lines tall in every chat")
        case "computer-use", "computer":
            switch rest {
            case "": toggleComputerUse()
            case "on": setComputerUse(true)
            case "off": setComputerUse(false)
            default: Shell.shared.flash("Usage: computer-use [on|off]")
            }
        default: return false
        }
        return true
    }
}

// MARK: - Views

struct LucaChatView: View {
    @ObservedObject var model: WorkbenchChatContent
    @EnvironmentObject private var shell: Shell
    @ObservedObject private var zoom = ZoomSettings.shared
    @FocusState private var inputFocused: Bool
    /// This tile is the simple mode chat: no settings, no ids, a send button.
    private var simple: Bool { shell.simpleChat == model.tileId }
    /// Whether the view keeps the newest content in sight. A scroll by the
    /// user turns it off unless it ends at the bottom; a new turn turns it on.
    @State private var followTail = true
    @State private var position = ScrollPosition(edge: .bottom)
    /// A sent message stays at the top of the view while its reply grows
    /// under it. The user's own scrolling ends that.
    @State private var pinTurn = false
    /// Where the newest user message and the end of its turn are, in the
    /// scroll view's space. Only their difference counts: the turn's height.
    @State private var anchorY: CGFloat?
    @State private var turnEndY: CGFloat?
    @State private var viewportHeight: CGFloat = 0
    /// The message box's height, the same in every chat (`ChatMessageBox`).
    /// 0 is automatic: the box grows with the text.
    @AppStorage(ChatMessageBox.key, store: WorkbenchChatContent.prefs) private var boxHeight: Double = 0
    @State private var tileHeight: CGFloat = 0
    /// The message field's own height now, where a drag from automatic starts.
    @State private var fieldHeight: CGFloat = 0
    @State private var boxDragStart: CGFloat?
    @State private var overBoxHandle = false
    /// Files are being dragged over the chat.
    @State private var dropping = false

    private var p: KitPalette { Theme.palette }
    private var messageTextSize: CGFloat { KitTokens.TypeScale.md * zoom.level(.chats) }

    private static let liveUserId = "live-user"

    /// The newest user message: the one in flight, else the last saved one.
    private var anchorId: String? {
        if let live = model.transcript.live, !live.user.isEmpty || !live.attachments.isEmpty { return Self.liveUserId }
        return model.transcript.messages.last { $0.role == "user" }?.id
    }

    /// Empty room under the last turn, so its user message can scroll to the
    /// top even while the reply is shorter than the view.
    private var tailRoom: CGFloat {
        // A marker the lazy stack let go of is far off screen: the turn is
        // taller than the view, so it needs no room.
        guard let anchorY, let turnEndY, anchorId != nil else { return 0 }
        return max(0, viewportHeight - (turnEndY - anchorY) - KitTokens.Space.s7)
    }

    private func pinToAnchor(_ proxy: ScrollViewProxy) {
        guard pinTurn, let id = anchorId else { return }
        proxy.scrollTo(id, anchor: .top)
    }

    private func trackAnchor(_ id: String) -> some ViewModifier {
        AnchorTracker(isAnchor: id == anchorId, report: { anchorY = $0 }, gone: { anchorY = nil })
    }

    /// Within this many points of the end counts as "at the bottom".
    private static let tailSlack: CGFloat = 48

    private static func atBottom(_ geo: ScrollGeometry) -> Bool {
        geo.contentOffset.y + geo.containerSize.height >= geo.contentSize.height - tailSlack
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if !simple { LucaChatSettingsStrip(model: model) }
            if let voice = model.voice {
                LucaChatVoiceBar(model: model, socket: voice, audio: VoiceCoordinator.shared)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: KitTokens.Space.s7) {
                        WorkbenchHostLine(status: model.hostStatus)
                        if let error = model.loadError {
                            Text(error).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm)).foregroundStyle(p.bad.color)
                        }
                        if let why = model.opened?.readOnly {
                            Label(why, systemImage: "lock.fill")
                                .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                                .foregroundStyle(p.warn.color)
                        }
                        if model.opened != nil, model.transcript.messages.isEmpty, model.transcript.live == nil {
                            Text(simple
                                 ? "Tell \(model.assistant) what you want to make. It builds it in this project and can draw on a canvas beside this chat."
                                 : "Say something to \(model.assistant). Replies stream here, with each tool call as it happens.")
                                .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                                .foregroundStyle(p.textMuted.color)
                        }
                        ForEach(model.transcript.messages) { message in
                            ChatBubble(role: message.role, who: message.role == "user" ? "You" : model.assistant,
                                       text: message.text, reasoning: message.reasoning ?? "", tools: message.tools,
                                       streaming: false, aborted: message.aborted == true,
                                       showThinking: model.showThinking || model.expanded.contains(message.id),
                                       showToolOutput: (model.showToolOutput && !simple) || model.expanded.contains(message.id),
                                       selected: model.cursor == message.id, attachments: message.attachments ?? [],
                                       attachmentURL: model.attachmentURL, onAttachment: model.openAttachment, onCard: model.reply)
                                .modifier(trackAnchor(message.id))
                                .id(message.id)
                        }
                        if let live = model.transcript.live {
                            if !live.user.isEmpty || !live.attachments.isEmpty {
                                ChatBubble(role: "user", who: "You", text: live.user, reasoning: "", tools: [], streaming: false, aborted: false,
                                           showThinking: false, showToolOutput: false, selected: false, attachments: live.attachments,
                                           attachmentURL: model.attachmentURL, onAttachment: model.openAttachment)
                                    .modifier(trackAnchor(Self.liveUserId))
                                    .id(Self.liveUserId)
                            }
                            ChatBubble(role: "assistant", who: model.assistant, text: live.text, reasoning: live.reasoning, tools: live.tools,
                                       streaming: true, aborted: false, showThinking: model.showThinking, showToolOutput: model.showToolOutput && !simple,
                                       selected: false, onCard: model.reply)
                        }
                        if let error = model.transcript.error {
                            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(p.bad.color)
                                Text(error).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm)).foregroundStyle(p.bad.color).textSelection(.enabled)
                                Button { model.retry() } label: {
                                    Text("retry").font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold)).foregroundStyle(p.accent.color)
                                }
                                .buttonStyle(.plain)
                                BoundKey(action: "lucaChat.retry", tint: p.accent.color, withKeysView: true)
                            }
                        }
                        Color.clear.frame(height: 1)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).minY } action: { turnEndY = $0 }
                            .onDisappear { turnEndY = nil }
                        Color.clear.frame(height: tailRoom)
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(.horizontal, KitTokens.Space.s7)
                    .padding(.vertical, KitTokens.Space.s7)
                    .frame(maxWidth: 900, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .scrollPosition($position)
                // Follow the content's height, not the transcript: the transcript
                // changes before the new text is laid out, so a scroll then lands
                // short of the real end while a reply streams.
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in
                    if pinTurn { pinToAnchor(proxy) } else if followTail { position.scrollTo(edge: .bottom) }
                }
                .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { _, height in
                    viewportHeight = height
                }
                // Only the user's own scrolling takes control away; it gives it
                // back when they scroll to the bottom again.
                .onScrollPhaseChange { _, phase, context in
                    switch phase {
                    case .tracking, .interacting:
                        followTail = false
                        pinTurn = false
                    case .idle, .decelerating:
                        if !followTail, !pinTurn { followTail = Self.atBottom(context.geometry) }
                    default:
                        break
                    }
                }
                // A sent message goes to the top; its reply fills in below it.
                // The room under the turn is measured after layout, so pin
                // again on the next turn of the run loop.
                .onChange(of: model.transcript.busy) { _, busy in
                    if busy {
                        followTail = false
                        pinTurn = true
                        DispatchQueue.main.async { pinToAnchor(proxy) }
                    }
                }
                .onChange(of: tailRoom) { _, _ in
                    if pinTurn { pinToAnchor(proxy) }
                }
                .onChange(of: model.cursor) { _, id in
                    if let id {
                        followTail = false
                        pinTurn = false
                        withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(id, anchor: .center) }
                    }
                }
            }
            if let tool = runningTool {
                RunningToolStrip(assistant: model.assistant, tool: tool)
            }
            if !model.pinnedCards.isEmpty {
                VStack(spacing: KitTokens.Space.s3) {
                    ForEach(model.pinnedCards) { card in
                        ChatCardView(card: card) { model.reply(card, $0) }
                    }
                }
                .padding(.horizontal, KitTokens.Space.s7)
                .padding(.vertical, KitTokens.Space.s4)
                .frame(maxWidth: 900)
            }
            input
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tileHeight = $0 }
        // Files or pictures dropped anywhere on the chat wait in the message box.
        .onDrop(of: [.fileURL, .image], isTargeted: $dropping) { providers in
            ChatAttachments.read(providers) { model.attach($0) }
            return true
        }
        .overlay {
            if dropping {
                RoundedRectangle(cornerRadius: KitTokens.Radius.lg)
                    .stroke(p.accent.color, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).fill(p.accent.color.opacity(0.06)))
                    .overlay(Text("Drop to attach").font(WorkbenchStyle.ui(KitTokens.TypeScale.md, weight: .semibold)).foregroundStyle(p.accent.color))
                    .padding(KitTokens.Space.s4)
                    .allowsHitTesting(false)
            }
        }
        .modifier(ToolHistorySide(model: model))
        .background(p.surface.color)
        .onChange(of: model.inputTick) { _, _ in inputFocused = true }
    }

    /// The call the live reply is waiting on, if any: the newest one still running.
    private var runningTool: WorkbenchChatTool? {
        model.transcript.live?.tools.last { $0.status == "running" }
    }

    private var header: some View {
        let color = WorkbenchStyle.roleColor("assistant")
        return HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
            Circle().fill(color).frame(width: 9, height: 9)
            Text(model.assistant)
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.md, weight: .semibold))
                .foregroundStyle(p.text.color)
            if let title = model.opened?.title, title != "New conversation" {
                Text(title)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                    .foregroundStyle(p.textMuted.color)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            if let target = model.target {
                WorkbenchTag(text: "support for \(target.assistant)", color: p.info.color)
            }
            if let about = model.about ?? model.opened?.about {
                if let name = about.assistant {
                    Button { _ = Shell.shared.open(AssistantEditorContent.address(project: model.projectId, assistant: name), near: model.tileId) } label: {
                        WorkbenchTag(text: "building \(name)", color: WorkbenchStyle.thingColor("assistants"))
                    }
                    .buttonStyle(.plain)
                    .help("The assistant this chat builds. Click for its editor.")
                }
                if let helper = about.helper {
                    Button { Shell.shared.openOrFocus(HelperContent.address(project: model.projectId, registry: helper.registry, id: helper.id)) } label: {
                        WorkbenchTag(text: "about \(helper.title)", color: WorkbenchStyle.thingColor(helper.registry))
                    }
                    .buttonStyle(.plain)
                    .help("The helper this chat is about. Click for its inspector.")
                }
            }
            Spacer(minLength: KitTokens.Space.s4)
            if model.transcript.busy {
                Button { model.stopReply() } label: {
                    HStack(spacing: KitTokens.Space.s2) {
                        ProgressView().controlSize(.mini)
                        Text("streaming").foregroundStyle(WorkbenchStyle.toolStateColor("running"))
                        Image(systemName: "stop.circle.fill").foregroundStyle(p.bad.color)
                        BoundKey(action: "lucaChat.stop", tint: p.bad.color, withKeysView: true)
                    }
                    .font(WorkbenchStyle.caption())
                    .padding(.horizontal, KitTokens.Space.s4)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(p.bad.color.opacity(0.08)))
                    .overlay(Capsule().stroke(p.bad.color.opacity(0.25), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .help("Stop the reply (Ctrl-c)")
                .keyBadge("lucaChat.stop")
            }
            if !simple {
                Text(model.conversationId)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textFaint.color)
                    .textSelection(.enabled)
            }
        }
        .padding(.horizontal, KitTokens.Space.s7)
        .padding(.vertical, KitTokens.Space.s4)
    }

    private var input: some View {
        VStack(spacing: KitTokens.Space.s3) {
            ForEach(Array(model.queued.enumerated()), id: \.offset) { index, text in
                queuedRow(index, text)
            }
            if !model.pendingAttachments.isEmpty {
                ChatAttachmentTray(files: model.pendingAttachments, remove: model.detach)
            }
            if simple {
                HStack(alignment: .bottom, spacing: KitTokens.Space.s4) {
                    composer
                    sendButton
                }
            } else {
                composer
            }
        }
        .padding(.horizontal, KitTokens.Space.s7)
        .padding(.vertical, KitTokens.Space.s6)
        .overlay(alignment: .top) { boxHandle }
    }

    /// The rule over the message box. A drag sets the box's height; a
    /// double click gives it back to the text.
    private var boxHandle: some View {
        let live = overBoxHandle || boxDragStart != nil
        return Rectangle()
            .fill(live ? p.accent.color.opacity(0.7) : p.border.color)
            .frame(height: live ? 2 : 1)
            .frame(maxWidth: .infinity)
            .frame(height: 9)
            .contentShape(Rectangle())
            // The rule sits on the box's top edge; the hit area is 4 points each side of it.
            .offset(y: -4)
            .pointerStyle(.rowResize)
            .onHover { overBoxHandle = $0 }
            // Global space: the handle moves with the box it resizes.
            .gesture(DragGesture(minimumDistance: 2, coordinateSpace: .global)
                .onChanged { drag in
                    let start = boxDragStart ?? max(ChatMessageBox.shown(height: boxHeight, tile: tileHeight), fieldHeight)
                    boxDragStart = start
                    boxHeight = ChatMessageBox.height(start: start, drag: drag.translation.height, tile: tileHeight, textSize: messageTextSize)
                }
                .onEnded { _ in boxDragStart = nil })
            .onTapGesture(count: 2) { boxHeight = 0 }
            // A drag that starts on a tile out of focus resizes at once,
            // instead of only giving the tile the keyboard.
            .allowsWindowActivationEvents(true)
            .help("Drag to change the message box's height. Double-click and it grows with the text again.")
    }

    /// A message waiting for the reply to end. "send now" stops the reply so
    /// this one goes out first; the x takes it back into the draft.
    private func queuedRow(_ index: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
            Image(systemName: "clock").foregroundStyle(p.textFaint.color).font(WorkbenchStyle.caption())
            Text(text)
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                .foregroundStyle(p.textBody.color)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button { model.sendNow(index) } label: {
                Text(model.transcript.busy ? "send now" : "send")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(p.accent.color)
            }
            .buttonStyle(.plain)
            .help(model.transcript.busy ? "Stop the reply and send this message" : "Send this message")
            Button { model.unqueue(index) } label: {
                Image(systemName: "xmark").font(WorkbenchStyle.caption()).foregroundStyle(p.textFaint.color)
            }
            .buttonStyle(.plain)
            .help("Take it back into the draft")
        }
        .padding(.horizontal, KitTokens.Space.s6)
        .padding(.vertical, KitTokens.Space.s3)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.raised.color.opacity(0.6)))
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(p.border.color, lineWidth: 1))
    }

    private var placeholder: String {
        if simple { return model.transcript.busy ? "A reply is coming. You can type the next message." : "Type a message, then press Enter" }
        if model.transcript.busy { return "a reply is coming; Enter queues the message" }
        if model.opened?.readOnly != nil { return "read-only for now; Enter checks again, then sends" }
        if !model.pendingAttachments.isEmpty { return "say something about the files, or Enter sends them as they are" }
        return "message \(model.assistant); Enter sends, Shift-Return adds a line, Cmd-V pastes pictures"
    }

    /// Simple mode's button beside the message box: send, or stop the
    /// reply while one is coming and nothing is typed.
    private var sendButton: some View {
        let stops = model.transcript.busy && model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return Button { if stops { model.stopReply() } else { model.submit() } } label: {
            Image(systemName: stops ? "stop.circle.fill" : "arrow.up.circle.fill")
                .font(.system(size: 28))
                .foregroundStyle(stops ? p.bad.color : p.accent.color)
        }
        .buttonStyle(.plain)
        .help(stops ? "Stop the reply" : "Send the message")
    }

    private var composer: some View {
        let box = ChatMessageBox.shown(height: boxHeight, tile: tileHeight)
        let field = TextField(placeholder, text: $model.draft, axis: .vertical)
            .textFieldStyle(.plain)
            .font(WorkbenchStyle.ui(messageTextSize))
            .foregroundStyle(p.text.color)
            .lineLimit(1...ChatMessageBox.maxLines(height: box, textSize: messageTextSize))
            // A vertical TextField only wraps when its width is pinned; without
            // this it grows sideways when the tile is narrow (a canvas beside it).
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .focused($inputFocused)
            .onSubmit { model.submit() }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fieldHeight = $0 }
            .keyBadge("lucaChat.input")
            .hintTarget("lucaChat.input", in: model.hints) { _ = model.perform("lucaChat.input") }
        return HStack(alignment: .top, spacing: KitTokens.Space.s4) {
            field
            Button { model.pickAttachments() } label: {
                Image(systemName: "paperclip")
                    .font(.system(size: messageTextSize))
                    .foregroundStyle(model.pendingAttachments.isEmpty ? p.textFaint.color : p.accent.color)
            }
            .buttonStyle(.plain)
            .help("Attach files. You can also paste pictures (Cmd-V) or drop files on the chat.")
            .keyBadge("lucaChat.attach")
        }
            // A height the user set: the field stays at the top, and a click
            // in the room under it still gives it the keyboard.
            .frame(minHeight: box > 0 ? box : nil, alignment: .topLeading)
            .background { Color.clear.contentShape(Rectangle()).onTapGesture { inputFocused = true } }
            .padding(.horizontal, KitTokens.Space.s6)
            .padding(.vertical, KitTokens.Space.s5)
            .background(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).fill(p.inset.color))
            .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg)
                .stroke(inputFocused ? p.accent.color.opacity(0.7) : p.border.color, lineWidth: inputFocused ? 1.5 : 1))
    }
}

/// Puts the tool call history panel at the chat's right side when it is open.
private struct ToolHistorySide: ViewModifier {
    @ObservedObject var model: WorkbenchChatContent

    @State private var width: CGFloat = 0

    /// 380 points, but never more than 45% of a narrow tile (or less than 240).
    private var panelWidth: CGFloat { min(380, max(240, width * 0.45)) }

    func body(content: Content) -> some View {
        HStack(spacing: 0) {
            content
            if model.showToolHistory {
                ChatToolHistoryPanel(model: model, width: panelWidth)
                    .transition(.move(edge: .trailing))
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .animation(.easeOut(duration: 0.15), value: model.showToolHistory)
    }
}

/// The row under a chat's header: what this conversation runs on and what
/// the transcript shows. Each chip is a button and names its key. A chip
/// in a stronger tint is this chat's own choice, over the assistant's.
struct LucaChatSettingsStrip: View {
    @ObservedObject var model: WorkbenchChatContent

    private var p: KitPalette { Theme.palette }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: KitTokens.Space.s3) {
                // First in the strip: a chat that controls this Mac says so without a scroll.
                if let computer = model.computerUse, computer.enabled {
                    chip("computer", computer.label, color: WorkbenchStyle.toneColor(computer.tone) ?? p.textMuted.color, strong: true,
                         action: "lucaChat.computerUse") {
                        model.toggleComputerUse()
                    }
                    .help(computer.text)
                }
                let ownModel = !(model.settings.provider ?? "").isEmpty || !(model.settings.model ?? "").isEmpty
                chip("model", model.modelText ?? "…", color: p.syntax.function.color, strong: ownModel, action: "lucaChat.set.model") {
                    model.chooseModel()
                }
                chip("effort", model.effortText, color: p.syntax.number.color, strong: !(model.settings.reasoningEffort ?? "").isEmpty,
                     action: "lucaChat.set.model") {
                    model.chooseEffort()
                }
                chip("thinking", model.showThinking ? "shown" : "hidden", color: p.info.color, strong: model.showThinking,
                     action: "lucaChat.set.thinking") {
                    model.toggleThinking()
                }
                chip("tool output", model.showToolOutput ? "shown" : "hidden", color: WorkbenchStyle.roleColor("tool"), strong: model.showToolOutput,
                     action: "lucaChat.set.toolOutput") {
                    model.toggleToolOutput()
                }
                chip("tool calls", model.showToolHistory ? "open" : "inspect", color: WorkbenchStyle.roleColor("tool"), strong: model.showToolHistory,
                     action: "lucaChat.toolHistory") {
                    _ = model.perform("lucaChat.toolHistory")
                }
                if let tools = model.opened?.tools, !tools.isEmpty {
                    chip("tools", "\(tools.count) built in", color: p.good.color, strong: false, action: nil) {}
                        .help(tools.joined(separator: ", "))
                }
                ForEach(model.extensions, id: \.feature) { entry in
                    chip("+", entry.label, color: p.accent.color, strong: true, action: nil) { model.configure(entry.feature) }
                        .help(entry.description ?? (entry.only?.joined(separator: ", ") ?? "all its tools"))
                }
                Button { _ = model.perform("lucaChat.tools") } label: {
                    HStack(spacing: KitTokens.Space.s2) {
                        Image(systemName: "plus.circle").foregroundStyle(p.accent.color)
                        Text("add tools").font(WorkbenchStyle.caption()).foregroundStyle(p.textMuted.color)
                        BoundKey(action: "lucaChat.tools", tint: p.accent.color, withKeysView: true)
                    }
                }
                .buttonStyle(.plain)
                if model.applyingSettings { ProgressView().controlSize(.mini) }
            }
            .padding(.horizontal, KitTokens.Space.s7)
            .padding(.vertical, KitTokens.Space.s3)
        }
        .background(p.raised.color.opacity(0.6))
        .overlay(alignment: .top) { Rectangle().fill(p.border.color).frame(height: 1) }
        .overlay(alignment: .bottom) { Rectangle().fill(p.border.color).frame(height: 1) }
    }

    private func chip(_ label: String, _ value: String, color: Color, strong: Bool, action: String?, tap: @escaping () -> Void) -> some View {
        Button(action: tap) {
            HStack(spacing: KitTokens.Space.s2) {
                Text(label).foregroundStyle(p.textFaint.color)
                Text(value).foregroundStyle(strong ? color : p.textBody.color).lineLimit(1)
                if let action { BoundKey(action: action, tint: color, withKeysView: true) }
            }
            .font(WorkbenchStyle.caption())
            .padding(.horizontal, KitTokens.Space.s4)
            .padding(.vertical, 3)
            .background(Capsule().fill(color.opacity(strong ? 0.16 : 0.07)))
            .overlay(Capsule().stroke(color.opacity(strong ? 0.35 : 0.18), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

/// One message: who wrote it in their color, its thinking, the tool calls
/// of the turn, then the text as markdown. A user message sits on a soft
/// accent card. With tool output hidden each call is one line.
private struct ChatBubble: View {
    let role: String
    let who: String
    let text: String
    let reasoning: String
    let tools: [WorkbenchChatTool]
    let streaming: Bool
    let aborted: Bool
    let showThinking: Bool
    let showToolOutput: Bool
    let selected: Bool
    /// Files the person attached to this message.
    var attachments: [WorkbenchChatAttachment] = []
    var attachmentURL: (WorkbenchChatAttachment) -> URL? = { _ in nil }
    var onAttachment: (WorkbenchChatAttachment) -> Void = { _ in }
    /// What the person did with a question card of this message.
    var onCard: (WorkbenchChatCard, ChatCardReply) -> Void = { _, _ in }
    /// The chats' zoom sizes the message text; names and tool rows stay.
    @ObservedObject private var zoom = ZoomSettings.shared

    private var p: KitPalette { Theme.palette }
    private var color: Color { WorkbenchStyle.roleColor(role) }

    var body: some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                Circle().fill(color).frame(width: 7, height: 7)
                Text(who)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(color)
                if streaming {
                    ProgressView().controlSize(.mini)
                }
                if aborted {
                    WorkbenchTag(text: "stopped", color: p.warn.color)
                }
                if !showThinking, !reasoning.isEmpty {
                    Text("thought \(reasoning.split(separator: " ").count) words")
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.textFaint.color)
                }
            }
            VStack(alignment: .leading, spacing: KitTokens.Space.s5) {
                if !attachments.isEmpty {
                    ChatAttachmentChips(attachments: attachments, url: attachmentURL, open: onAttachment)
                }
                if showThinking, !reasoning.isEmpty {
                    ThinkingBox(reasoning: reasoning)
                }
                // A question is a card whatever else is hidden: it is for the person, not a log line.
                if showToolOutput {
                    ForEach(tools) { tool in
                        if let card = tool.card { ChatCardView(card: card) { onCard(card, $0) } } else { ToolCallCard(tool: tool) }
                    }
                } else if !tools.isEmpty {
                    VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                        ForEach(tools) { tool in
                            if let card = tool.card { ChatCardView(card: card) { onCard(card, $0) } } else { ToolCallLine(tool: tool) }
                        }
                    }
                }
                if !text.isEmpty {
                    Markdown(streaming ? text + " ▍" : text)
                        .tilesMarkdown(zoom: zoom.level(.chats))
                        .textSelection(.enabled)
                } else if streaming, tools.isEmpty {
                    Text(reasoning.isEmpty || showThinking ? "thinking…" : "thinking… (\(reasoning.split(separator: " ").count) words)")
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm)).foregroundStyle(p.textFaint.color)
                }
            }
            .padding(.horizontal, KitTokens.Space.s6)
            .padding(.vertical, KitTokens.Space.s5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).fill(role == "user" ? color.opacity(0.09) : p.raised.color))
            .overlay(alignment: .leading) {
                UnevenRoundedRectangle(topLeadingRadius: KitTokens.Radius.lg, bottomLeadingRadius: KitTokens.Radius.lg)
                    .fill(color.opacity(0.8))
                    .frame(width: 3)
            }
            .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg)
                .stroke(selected ? p.accent.color.opacity(0.8) : p.border.color.opacity(role == "user" ? 0.4 : 1), lineWidth: selected ? 1.5 : 1))
        }
    }
}

/// A message's thinking, at most `cap` points tall. Longer thinking scrolls
/// inside the box and stays on its newest line while it streams, so a long
/// think never pushes the reply out of the transcript.
private struct ThinkingBox: View {
    let reasoning: String
    @State private var textHeight: CGFloat = 0

    private static let cap: CGFloat = 220
    private var p: KitPalette { Theme.palette }

    var body: some View {
        ScrollView(.vertical) {
            Text(reasoning)
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                .italic()
                .foregroundStyle(p.textMuted.color)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { textHeight = $0 }
        }
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(max(textHeight, 1), Self.cap))
        .padding(.leading, KitTokens.Space.s5)
        .overlay(alignment: .leading) { Rectangle().fill(p.info.color.opacity(0.5)).frame(width: 2) }
    }
}

/// Reports where the view's top is, in the scroll view's space, while it is
/// the anchor of the chat's newest turn.
private struct AnchorTracker: ViewModifier {
    let isAnchor: Bool
    let report: (CGFloat) -> Void
    let gone: () -> Void

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).minY } action: { y in
                if isAnchor { report(y) }
            }
            .onDisappear { if isAnchor { gone() } }
    }
}

/// The call in flight, pinned just above the input so the user always sees
/// what the assistant is doing and why, wherever the transcript is scrolled.
private struct RunningToolStrip: View {
    let assistant: String
    let tool: WorkbenchChatTool

    private var p: KitPalette { Theme.palette }

    private var headline: String {
        if tool.card?.waits == true { return "\(assistant) waits for your answer" }
        return tool.name == "evalCode" ? "\(assistant) is running code…" : "\(assistant) is running \(tool.name)…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                ProgressView().controlSize(.mini)
                Text(headline)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(WorkbenchStyle.toolStateColor("running"))
            }
            if let purpose = tool.purpose {
                Text(purpose)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .medium))
                    .foregroundStyle(p.textBody.color)
                    .textSelection(.enabled)
                    .lineLimit(4)
            }
            if let expectation = tool.expectation {
                Text("expects: \(expectation)")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .textSelection(.enabled)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, KitTokens.Space.s7)
        .padding(.vertical, KitTokens.Space.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.accent.color.opacity(0.08))
        .overlay(alignment: .top) { Rectangle().fill(p.border.color).frame(height: 1) }
    }
}

/// A tool call in one line, for when tool output is hidden. A call that
/// declared its purpose keeps that purpose on the line: the user asked to
/// always see why the assistant is running code, whatever else is hidden.
private struct ToolCallLine: View {
    let tool: WorkbenchChatTool

    private var p: KitPalette { Theme.palette }

    var body: some View {
        let state = WorkbenchStyle.toolStateColor(tool.status)
        VStack(alignment: .leading, spacing: KitTokens.Space.s1) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                if tool.status == "running" { ProgressView().controlSize(.mini) }
                else {
                    Image(systemName: tool.status == "failed" ? "xmark.circle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(state)
                }
                Text(tool.name)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(WorkbenchStyle.roleColor("tool"))
                if let purpose = tool.purpose {
                    Text(purpose)
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .medium))
                        .foregroundStyle(p.textBody.color)
                        .textSelection(.enabled)
                }
                if let ms = tool.ms {
                    Text(ms < 1000 ? "\(ms) ms" : String(format: "%.1f s", Double(ms) / 1000))
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.textFaint.color)
                }
            }
            if let expectation = tool.expectation {
                Text("expects: \(expectation)")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .textSelection(.enabled)
                    .padding(.leading, KitTokens.Space.s6)
            }
        }
    }
}

/// What the assistant said a call is for. The purpose reads as a sentence
/// in the body font (it is the assistant talking, not code) on an accent
/// strip; the expectation sits under it, muted. Both are optional, and a
/// tool that declares neither shows nothing here.
private struct ToolIntent: View {
    let purpose: String?
    let expectation: String?

    private var p: KitPalette { Theme.palette }

    var body: some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            if let purpose {
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                    Image(systemName: "text.quote")
                        .font(.system(size: 10))
                        .foregroundStyle(p.accent.color)
                    Text(purpose)
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .medium))
                        .foregroundStyle(p.textBody.color)
                        .textSelection(.enabled)
                }
            }
            if let expectation {
                Text("expects: \(expectation)")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .textSelection(.enabled)
                    .padding(.leading, purpose == nil ? 0 : KitTokens.Space.s6)
            }
        }
        .padding(.horizontal, KitTokens.Space.s4)
        .padding(.vertical, KitTokens.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.sm).fill(p.accent.color.opacity(0.08)))
    }
}

/// One tool call: its name in the tool color, its state, the arguments and
/// the result in the code font. A long result opens on a click.
private struct ToolCallCard: View {
    let tool: WorkbenchChatTool
    @State private var open = false

    private var p: KitPalette { Theme.palette }

    var body: some View {
        let state = WorkbenchStyle.toolStateColor(tool.status)
        VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                Image(systemName: "wrench.and.screwdriver.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(WorkbenchStyle.roleColor("tool"))
                Text(tool.name)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold))
                    .foregroundStyle(WorkbenchStyle.roleColor("tool"))
                Spacer(minLength: KitTokens.Space.s4)
                if tool.status == "running" { ProgressView().controlSize(.mini) }
                WorkbenchTag(text: tool.status, color: state)
                if let ms = tool.ms {
                    Text(ms < 1000 ? "\(ms) ms" : String(format: "%.1f s", Double(ms) / 1000))
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.textFaint.color)
                }
            }
            if tool.purpose != nil || tool.expectation != nil {
                ToolIntent(purpose: tool.purpose, expectation: tool.expectation)
            }
            if !tool.argsText.isEmpty, tool.argsText != "{}" {
                Text(tool.argsText)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .textSelection(.enabled)
                    .lineLimit(open ? nil : 6)
            }
            if let result = tool.resultText, !result.isEmpty {
                Text(result)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                    .foregroundStyle(tool.status == "failed" ? p.bad.color : p.textBody.color)
                    .textSelection(.enabled)
                    .lineLimit(open ? nil : 8)
                    .padding(KitTokens.Space.s4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(state.opacity(0.07)))
            }
        }
        .padding(.horizontal, KitTokens.Space.s5)
        .padding(.vertical, KitTokens.Space.s4)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: KitTokens.Radius.md, bottomLeadingRadius: KitTokens.Radius.md)
                .fill(state)
                .frame(width: 3)
        }
        .contentShape(Rectangle())
        .onTapGesture { open.toggle() }
    }
}
