import SwiftUI
import Combine

/// `luca://<project>/chat-services`: the chat service instances
/// (`container.server('chatService')`) the workbench host runs for this
/// project. Each one offers a picked list of the project's assistants on its
/// own port. The host starts and stops them inside its own container
/// (`/chat-services`, `/chat-services/start`, `/chat-services/<key>/stop`,
/// `/chat-services/<key>/sessions`), and stops them all when it closes.
///
/// `j`/`k` move over the instances. `s` starts one: the palette asks which
/// assistants, which is the default, then shows what it will start (port,
/// token, isolation; each row changes one). `x` stops the instance in
/// focus, `c` copies its URL, `w` its WebSocket URL, `Enter` shows its live
/// sessions, `e` opens the example chat page the instance serves at its
/// root (a one-file frontend, `src/servers/chat-service/ui.html`) beside the
/// tile. `:start [assistants…] [default=] [port=] [token=]
/// [isolation=]`, `:stop [port | key | all]`, `:copy [ws]`, `:sessions`,
/// `:example [port | key]`.
@MainActor
final class ChatServicesContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-chat-services", label: "Chat services", glyph: "bubble.left.and.bubble.right") { uri, _ in
        ChatServicesContent(uri: uri)
    }

    /// What `:start` says. Pure, so it is tested.
    enum StartLine: Equatable {
        /// Nothing typed: ask in the palette.
        case ask
        case start(WorkbenchChatServiceStart)
        case problem(String)
    }

    /// `alpha beta default=beta port=4500 token=s3 isolation=inline`: bare
    /// words (commas too) are assistants, `name=value` the rest. The host
    /// checks the names.
    nonisolated static func startLine(_ rest: String) -> StartLine {
        let words = rest.split(whereSeparator: { $0 == " " || $0 == "," }).map(String.init)
        guard !words.isEmpty else { return .ask }
        var start = WorkbenchChatServiceStart(assistants: [], defaultAssistant: "")
        for word in words {
            guard let eq = word.firstIndex(of: "=") else {
                if !start.assistants.contains(word) { start.assistants.append(word) }
                continue
            }
            let name = String(word[..<eq])
            let value = String(word[word.index(after: eq)...])
            switch name {
            case "default": start.defaultAssistant = value
            case "port":
                guard let port = Int(value), (1...65535).contains(port) else { return .problem("The port is a number from 1 to 65535") }
                start.port = port
            case "token": start.token = value.isEmpty ? nil : value
            case "isolation":
                guard value == "inline" || value == "process" else { return .problem("isolation is inline or process") }
                start.isolation = value
            default: return .problem("Cannot read \(word). Use default=, port=, token= or isolation=")
            }
        }
        guard !start.assistants.isEmpty else { return .problem("Name at least one assistant") }
        if start.defaultAssistant.isEmpty { start.defaultAssistant = start.assistants[0] }
        guard start.assistants.contains(start.defaultAssistant) else {
            return .problem("The default \(start.defaultAssistant) is not one of " + start.assistants.joined(separator: ", "))
        }
        return .start(start)
    }

    /// The instance `:stop 4410` or `:stop <key>` means: by port, by key, or
    /// by the start of a key when only one has it. Pure, so it is tested.
    nonisolated static func match(_ text: String, in instances: [WorkbenchChatServices.Instance]) -> WorkbenchChatServices.Instance? {
        let word = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ":", with: "")
        guard !word.isEmpty else { return nil }
        if let port = Int(word), let hit = instances.first(where: { $0.port == port }) { return hit }
        if let hit = instances.first(where: { $0.key == word }) { return hit }
        let starts = instances.filter { $0.key.hasPrefix(word) }
        return starts.count == 1 ? starts[0] : nil
    }

    /// What a start will do, as one line: for the palette's review row.
    nonisolated static func summary(_ start: WorkbenchChatServiceStart) -> String {
        var parts = [start.assistants.joined(separator: ", ")]
        if start.assistants.count > 1 { parts.append("default \(start.defaultAssistant)") }
        parts.append(start.port.map { "port \($0)" } ?? "a free port")
        parts.append(start.isolation)
        parts.append(start.token == nil ? "no token" : "token set")
        return parts.joined(separator: " · ")
    }

    @Published private(set) var view: WorkbenchChatServices?
    @Published private(set) var error: String?
    @Published private(set) var cursor = 0
    /// The instance whose sessions show, by key.
    @Published private(set) var sessionsKey: String?
    @Published private(set) var sessions: WorkbenchChatServiceSessions?
    private var task: Task<Void, Never>?
    private var sessionsTask: Task<Void, Never>?
    private var poll: Task<Void, Never>?
    private var frames: AnyCancellable?

    init(uri: TileURI) {
        super.init(kindId: Self.kind.id, uri: uri, title: "\(ProjectHub.shared.displayName(uri.authority)) chat services")
    }

    override func makeBody() -> AnyView { AnyView(ChatServicesView(model: self)) }

    var instances: [WorkbenchChatServices.Instance] { view?.instances ?? [] }
    var focused: WorkbenchChatServices.Instance? { instances.indices.contains(cursor) ? instances[cursor] : nil }

    override func hostChanged(_ client: WorkbenchClient?) {
        frames = client?.events.filter { $0.type == "chat-services" }.sink { [weak self] _ in self?.reload(quiet: true) }
        if client != nil {
            reload()
        } else {
            task?.cancel()
            view = nil
            closeSessions()
        }
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaChatServices.down": select(cursor + 1)
        case "lucaChatServices.up": select(cursor - 1)
        case "lucaChatServices.start": startFlow()
        case "lucaChatServices.stop": stopFocused()
        case "lucaChatServices.copy": copyFocused(ws: false)
        case "lucaChatServices.copyWs": copyFocused(ws: true)
        case "lucaChatServices.sessions": toggleSessions()
        case "lucaChatServices.example": openExample()
        case "lucaChatServices.reload": reload()
        case "lucaChatServices.restart": restartHost()
        default: return false
        }
        return true
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        switch verb {
        case "start":
            switch Self.startLine(rest) {
            case .ask: startFlow()
            case .start(let start): self.start(start)
            case .problem(let text): Shell.shared.flash(text)
            }
        case "stop":
            if rest == "all" {
                guard !instances.isEmpty else { Shell.shared.flash("No chat service is running"); return true }
                for instance in instances { stop(instance) }
            } else if rest.isEmpty {
                stopFocused()
            } else if let instance = Self.match(rest, in: instances) {
                stop(instance)
            } else {
                Shell.shared.flash("No chat service on \(rest). Give a port or a key")
            }
        case "copy":
            copyFocused(ws: rest == "ws")
        case "sessions":
            if rest.isEmpty {
                toggleSessions()
            } else if let instance = Self.match(rest, in: instances) {
                select(instance)
                showSessions(instance)
            } else {
                Shell.shared.flash("No chat service on \(rest). Give a port or a key")
            }
        case "example":
            if rest.isEmpty {
                openExample()
            } else if let instance = Self.match(rest, in: instances) {
                openExample(instance)
            } else {
                Shell.shared.flash("No chat service on \(rest). Give a port or a key")
            }
        default: return false
        }
        return true
    }

    func select(_ index: Int) {
        guard !instances.isEmpty else { cursor = 0; return }
        cursor = min(max(0, index), instances.count - 1)
    }

    func select(_ instance: WorkbenchChatServices.Instance) {
        if let index = instances.firstIndex(where: { $0.key == instance.key }) { cursor = index }
    }

    // MARK: Start

    /// `s`: which assistants, which is the default, then the review list.
    func startFlow() {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                let list = try await host.assistants()
                // A guide is a scripted chat of the workbench, not an assistant a chat server can open.
                let names = list.assistants.filter { $0.error == nil && !$0.name.hasPrefix("guide:") }
                guard let self else { return }
                guard !names.isEmpty else { return Shell.shared.flash(list.notice ?? "This project has no assistants. :scaffold assistant <name> makes one") }
                self.pickAssistants(names, chosen: names.count == 1 ? [names[0].name] : [])
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    /// A pick list that stays up: each row ticks an assistant; the first row goes on.
    private func pickAssistants(_ all: [WorkbenchAssistants.Assistant], chosen: [String]) {
        let next = chosen.isEmpty ? "tick at least one below" : chosen.joined(separator: ", ")
        var rows = [PaletteChoice(title: "Next", detail: next) { [weak self] in
            guard let self else { return }
            guard !chosen.isEmpty else {
                Shell.shared.flash("Pick at least one assistant")
                return self.pickAssistants(all, chosen: chosen)
            }
            // The order of the project's list, not of the ticks.
            let ordered = all.map(\.name).filter(chosen.contains)
            let isolation = self.view?.defaultIsolation ?? "process"
            let start = WorkbenchChatServiceStart(assistants: ordered, defaultAssistant: ordered[0], isolation: isolation)
            if ordered.count > 1 { self.pickDefault(start) } else { self.review(start) }
        }]
        for assistant in all {
            let on = chosen.contains(assistant.name)
            let detail = assistant.description.isEmpty ? assistant.modelText : assistant.description
            rows.append(PaletteChoice(title: (on ? "☑ " : "☐ ") + assistant.name, detail: detail) { [weak self] in
                let next = on ? chosen.filter { $0 != assistant.name } : chosen + [assistant.name]
                self?.pickAssistants(all, chosen: next)
            })
        }
        PaletteController.shared.choose("assistants of the new chat service · Enter ticks one · Next when done", rows)
    }

    private func pickDefault(_ start: WorkbenchChatServiceStart) {
        PaletteController.shared.choose("default assistant: the one a client gets when it names none", start.assistants.map { name in
            PaletteChoice(title: name, detail: name == start.defaultAssistant ? "the default now" : "") { [weak self] in
                var next = start
                next.defaultAssistant = name
                self?.review(next)
            }
        })
    }

    /// What will start. The first row starts it; each other row changes one thing and comes back.
    private func review(_ start: WorkbenchChatServiceStart) {
        var rows = [PaletteChoice(title: "Start", detail: Self.summary(start)) { [weak self] in self?.start(start) }]
        rows.append(PaletteChoice(title: "Port: " + (start.port.map(String.init) ?? "a free one"), detail: "type a port, or free") { [weak self] in
            PaletteController.shared.ask("port of the chat service (a number, or free)", initial: start.port.map(String.init) ?? "") { text in
                var next = start
                if text == "free" || text == "0" {
                    next.port = nil
                } else if let port = Int(text), (1...65535).contains(port) {
                    next.port = port
                } else {
                    Shell.shared.flash("The port is a number from 1 to 65535")
                }
                self?.review(next)
            }
        })
        rows.append(PaletteChoice(title: "Token: " + (start.token == nil ? "none" : "set"), detail: "clients must send it; type none for no token") { [weak self] in
            PaletteController.shared.ask("token of the chat service (or none)", secret: true) { text in
                var next = start
                next.token = text == "none" ? nil : text
                self?.review(next)
            }
        })
        let other = start.isolation == "process" ? "inline" : "process"
        let what = start.isolation == "process" ? "each session's assistant in its own process" : "every session's assistant inside the workbench host"
        rows.append(PaletteChoice(title: "Isolation: " + start.isolation, detail: "\(what) · Enter for \(other)") { [weak self] in
            var next = start
            next.isolation = other
            self?.review(next)
        })
        if start.assistants.count > 1 {
            rows.append(PaletteChoice(title: "Default: " + start.defaultAssistant, detail: "pick another") { [weak self] in self?.pickDefault(start) })
        }
        PaletteController.shared.choose("new chat service", rows)
    }

    func start(_ start: WorkbenchChatServiceStart) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                let started = try await host.startChatService(start)
                Shell.shared.flash("Starting a chat service for " + started.assistants.joined(separator: ", "))
                self?.reload(quiet: true, focusKey: started.key)
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    // MARK: Stop, copy

    func stopFocused() {
        guard let instance = focused else { return Shell.shared.flash("No chat service in focus") }
        stop(instance)
    }

    func stop(_ instance: WorkbenchChatServices.Instance) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                try await host.stopChatService(instance.key)
                Shell.shared.flash(instance.status == "failed" ? "Cleared the failed chat service" : "Stopped \(instance.title)")
                if self?.sessionsKey == instance.key { self?.closeSessions() }
                self?.reload(quiet: true)
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    func copyFocused(ws: Bool) {
        guard let instance = focused else { return Shell.shared.flash("No chat service in focus") }
        copy(instance, ws: ws)
    }

    func copy(_ instance: WorkbenchChatServices.Instance, ws: Bool) {
        guard let text = ws ? instance.wsUrl : instance.url else { return Shell.shared.flash("\(instance.title) is not listening") }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        Shell.shared.flash("Copied \(text)")
    }

    // MARK: Example page

    /// `e`: the example chat page of the instance in focus, as a page tile beside this one.
    func openExample() {
        guard let instance = focused else { return Shell.shared.flash("No chat service in focus. Press s to start one") }
        openExample(instance)
    }

    func openExample(_ instance: WorkbenchChatServices.Instance) {
        guard let url = instance.exampleUrl else {
            return Shell.shared.flash(instance.url == nil ? "\(instance.title) is not listening" : "This luca's chat services have no example page")
        }
        Shell.shared.open(TileURI.luca(project: projectId, tool: "page", id: url), near: tileId, group: true)
    }

    // MARK: Sessions

    /// `Enter`: the sessions of the instance in focus, or close them.
    func toggleSessions() {
        guard let instance = focused else { return Shell.shared.flash("No chat service in focus") }
        if sessionsKey == instance.key { closeSessions() } else { showSessions(instance) }
    }

    func showSessions(_ instance: WorkbenchChatServices.Instance) {
        sessionsKey = instance.key
        sessions = nil
        loadSessions()
        // A second socket on a session changes no count the host hears of: ask now and then.
        poll?.cancel()
        poll = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled else { return }
                self?.loadSessions()
            }
        }
    }

    func closeSessions() {
        poll?.cancel()
        poll = nil
        sessionsTask?.cancel()
        sessionsKey = nil
        sessions = nil
    }

    private func loadSessions() {
        guard let host, let key = sessionsKey else { return }
        sessionsTask?.cancel()
        sessionsTask = Task { [weak self] in
            let answer = try? await host.chatServiceSessions(key)
            guard let self, !Task.isCancelled, self.sessionsKey == key else { return }
            // Gone (stopped from elsewhere): the panel closes with it.
            if let answer { self.sessions = answer } else if !self.instances.contains(where: { $0.key == key }) { self.closeSessions() }
        }
    }

    // MARK: Load

    func reload(quiet: Bool = false, focusKey: String? = nil) {
        guard let host else { return }
        task?.cancel()
        if !quiet { stateLabel = view == nil ? "loading" : "updating" }
        // Keep focus on the same instance when rows come and go above it.
        let kept = focused?.key
        task = Task { [weak self] in
            do {
                let view = try await host.chatServices()
                guard let self, !Task.isCancelled else { return }
                self.view = view
                self.error = nil
                if let key = focusKey ?? kept, let index = view.instances.firstIndex(where: { $0.key == key }) {
                    self.cursor = index
                } else {
                    self.select(self.cursor)
                }
                self.stateLabel = view.text
                if let open = self.sessionsKey {
                    if view.instances.contains(where: { $0.key == open }) { self.loadSessions() } else { self.closeSessions() }
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                self.error = ErrorText.message(error)
                self.stateLabel = "error"
            }
        }
    }

    override func stop() {
        task?.cancel()
        frames = nil
        poll?.cancel()
        sessionsTask?.cancel()
        super.stop()
    }
}

struct ChatServicesView: View {
    @ObservedObject var model: ChatServicesContent

    private var p: KitPalette { Theme.palette }
    private var tint: Color { WorkbenchStyle.thingColor("assistants") }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.section) {
                    WorkbenchHostLine(status: model.hostStatus)
                    if let error = model.error {
                        WorkbenchCard(tint: p.bad.color) {
                            Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
                        }
                    }
                    if let view = model.view {
                        header
                        if let notice = view.notice {
                            WorkbenchCard(tint: p.warn.color) {
                                Text(notice).font(WorkbenchStyle.body).foregroundStyle(p.warn.color)
                                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                            }
                        }
                        running(view)
                    } else if model.hostStatus == .running, model.error == nil {
                        ProgressView().controlSize(.small)
                    }
                }
                .padding(.horizontal, WorkbenchStyle.Gap.page)
                .padding(.vertical, WorkbenchStyle.Gap.page - KitTokens.Space.s2)
                .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: model.cursor) { _, index in
                withAnimation(.easeOut(duration: KitTokens.Motion.fast)) { proxy.scrollTo(index) }
            }
        }
        .background(p.surface.color)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s5) {
            ThingGlyph(symbol: "bubble.left.and.bubble.right", color: tint, size: 44)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                Text("Chat services").font(WorkbenchStyle.title).foregroundStyle(p.text.color)
                Text("Each one serves the assistants you pick to chat clients, on its own port. They run inside this workbench, listen on this Mac only, and stop with it.")
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: KitTokens.Space.s4)
            ChatServiceButton(title: "Start one", symbol: "play.fill", color: p.good.color, filled: true) { model.startFlow() }
                .keyBadge("lucaChatServices.start")
        }
    }

    private func running(_ view: WorkbenchChatServices) -> some View {
        WorkbenchSection(title: "Running", count: view.instances.count, color: p.good.color) {
            if view.instances.isEmpty {
                Text("Nothing is running. Press s to start a chat service: pick its assistants, then its port, token and isolation.")
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textFaint.color)
                    .padding(.vertical, KitTokens.Space.s3)
            }
            ForEach(Array(view.instances.enumerated()), id: \.element.key) { index, instance in
                ChatServiceCard(instance: instance, focused: model.cursor == index, tint: tint,
                                sessions: model.sessionsKey == instance.key ? .some(model.sessions) : nil,
                                onStop: { model.stop(instance) },
                                onCopy: { model.copy(instance, ws: false) },
                                onCopyWs: { model.copy(instance, ws: true) },
                                onExample: { model.select(instance); model.openExample(instance) },
                                onSessions: { model.select(instance); model.toggleSessions() })
                    .id(index)
                    .onTapGesture { model.select(instance) }
            }
        }
    }
}

/// One action on a card: a word in a capsule of its color.
private struct ChatServiceButton: View {
    let title: String
    let symbol: String
    let color: Color
    var filled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                .foregroundStyle(filled ? Theme.palette.accentOn.color : color)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, KitTokens.Space.s5)
                .padding(.vertical, KitTokens.Space.s3)
                .background(Capsule().fill(filled ? color : color.opacity(0.14)))
                .overlay(Capsule().stroke(color.opacity(filled ? 0 : 0.5)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

private struct ChatServiceCard: View {
    let instance: WorkbenchChatServices.Instance
    let focused: Bool
    let tint: Color
    /// Nil: the sessions are closed. `.some(nil)`: open and loading.
    let sessions: WorkbenchChatServiceSessions??
    let onStop: () -> Void
    let onCopy: () -> Void
    let onCopyWs: () -> Void
    let onExample: () -> Void
    let onSessions: () -> Void

    private var p: KitPalette { Theme.palette }

    private var color: Color {
        switch instance.status {
        case "listening": return p.good.color
        case "starting": return p.info.color
        case "failed": return p.bad.color
        default: return p.textFaint.color
        }
    }

    var body: some View {
        WorkbenchCard(tint: color) {
            VStack(alignment: .leading, spacing: KitTokens.Space.s5) {
                HStack(alignment: .center, spacing: KitTokens.Space.s5) {
                    if instance.status == "starting" {
                        ProgressView().controlSize(.small).frame(width: 14)
                    } else {
                        Circle().fill(color).frame(width: 12, height: 12)
                            .overlay(Circle().stroke(color.opacity(0.35), lineWidth: 5))
                    }
                    Text(instance.title)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.lg, weight: .semibold))
                        .foregroundStyle(p.text.color)
                    WorkbenchTag(text: instance.status, color: color)
                    WorkbenchTag(text: instance.isolation, color: p.syntax.type.color)
                    WorkbenchTag(text: instance.hasToken ? "token" : "no token", color: instance.hasToken ? p.warn.color : p.textFaint.color)
                    Spacer(minLength: 0)
                }
                HStack(alignment: .center, spacing: KitTokens.Space.s5) {
                    if instance.url != nil {
                        if instance.exampleUrl != nil {
                            ChatServiceButton(title: "Example app", symbol: "macwindow", color: p.accent.color, action: onExample)
                                .modifier(ChatServiceFocusedKey(action: "lucaChatServices.example", on: focused))
                        }
                        ChatServiceButton(title: "Sessions", symbol: "person.2", color: tint, action: onSessions)
                            .modifier(ChatServiceFocusedKey(action: "lucaChatServices.sessions", on: focused))
                        ChatServiceButton(title: "Copy URL", symbol: "doc.on.doc", color: p.info.color, action: onCopy)
                            .modifier(ChatServiceFocusedKey(action: "lucaChatServices.copy", on: focused))
                    }
                    ChatServiceButton(title: instance.status == "failed" ? "Clear" : "Stop",
                                      symbol: instance.status == "failed" ? "xmark" : "stop.fill", color: p.bad.color, action: onStop)
                        .modifier(ChatServiceFocusedKey(action: "lucaChatServices.stop", on: focused))
                    Spacer(minLength: 0)
                }
                if let url = instance.url {
                    address("url", url, key: nil, action: onCopy)
                }
                if let ws = instance.wsUrl {
                    address("ws", ws, key: "lucaChatServices.copyWs", action: onCopyWs)
                }
                if let error = instance.error {
                    Text(error)
                        .font(WorkbenchStyle.body)
                        .foregroundStyle(p.bad.color)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                HStack(alignment: .center, spacing: KitTokens.Space.s3) {
                    Text("assistants")
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.textFaint.color)
                    ForEach(instance.assistants, id: \.self) { name in
                        WorkbenchTag(text: name == instance.defaultAssistant ? "\(name) · default" : name, color: tint)
                    }
                    Spacer(minLength: 0)
                }
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s6) {
                    count("sessions", instance.sessions)
                    count("connections", instance.connections)
                    count("running turns", instance.runningTurns)
                    Spacer(minLength: 0)
                }
                if let sessions { sessionList(sessions) }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).stroke(focused ? color : .clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }

    private func address(_ label: String, _ text: String, key: String?, action: @escaping () -> Void) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
            Text(label)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                .foregroundStyle(p.textFaint.color)
                .fixedSize()
                .frame(width: 34, alignment: .leading)
            Text(text)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.sm))
                .foregroundStyle(p.info.color)
                .textSelection(.enabled)
            if let key, focused {
                Button(action: action) {
                    Text("copy").font(WorkbenchStyle.caption()).foregroundStyle(p.textMuted.color)
                }
                .buttonStyle(.plain)
                .keyBadge(key)
            }
            Spacer(minLength: 0)
        }
    }

    private func count(_ name: String, _ value: Int) -> some View {
        (Text(name + " ").foregroundColor(p.textFaint.color) + Text(String(value)).foregroundColor(value > 0 ? WorkbenchStyle.keyColor : p.textMuted.color))
            .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
            .lineLimit(1)
    }

    private func sessionList(_ sessions: WorkbenchChatServiceSessions?) -> some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
            Text(sessions?.text ?? "reading the sessions…")
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                .foregroundStyle(p.textMuted.color)
            ForEach(sessions?.sessions ?? [], id: \.sessionId) { session in
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                    Circle().fill(session.status == "running" ? p.info.color : p.textFaint.color).frame(width: 7, height: 7)
                    Text(session.sessionId)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                        .foregroundStyle(WorkbenchStyle.keyColor)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(width: 290, alignment: .leading)
                        .textSelection(.enabled)
                    Text(session.assistant)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                        .foregroundStyle(tint)
                        .frame(width: 130, alignment: .leading)
                        .lineLimit(1)
                    Text(session.status)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                        .foregroundStyle(session.status == "running" ? p.info.color : p.textMuted.color)
                        .frame(width: 60, alignment: .leading)
                    Text("\(session.subscribers) " + (session.subscribers == 1 ? "subscriber" : "subscribers"))
                        .font(WorkbenchStyle.meta)
                        .foregroundStyle(p.textMuted.color)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(KitTokens.Space.s5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color.opacity(0.7)))
    }
}

/// The key badge only on the card in focus: the key acts on that one.
private struct ChatServiceFocusedKey: ViewModifier {
    let action: String
    let on: Bool
    func body(content: Content) -> some View {
        if on { content.keyBadge(action) } else { content }
    }
}
