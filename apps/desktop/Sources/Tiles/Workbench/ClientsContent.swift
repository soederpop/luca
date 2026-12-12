import SwiftUI
import Combine

/// `luca://<project>/clients`: the clients of the project's `clients`
/// registry, and the instances in use. An instance made here lives in the
/// host's container, so the console and the inspector see the same one.
/// Instances the project's own code made show too.
///
/// `j`/`k` move over the instances, then the registry. `n` makes a client
/// of the one in focus (it asks for options: a base URL for a rest client).
/// `N` creates a new client class: from an OpenAPI spec, or a blank one.
/// `Enter` opens an instance's workbench, or makes one of a registry row.
/// `o` the inspector, `x` takes an instance off the list.
/// `:new <client> [options]`, `:remove`.
@MainActor
final class ClientsContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-clients", label: "Clients", glyph: "network") { uri, _ in
        ClientsContent(uri: uri)
    }

    /// What `j` and `k` move over: an instance, or a client of the registry.
    enum Row: Equatable {
        case instance(WorkbenchClients.Instance)
        case kind(WorkbenchClients.Kind)
    }

    /// Instances first: what is in use is what you act on. Pure, so it is tested.
    nonisolated static func rows(_ view: WorkbenchClients) -> [Row] {
        view.instances.map(Row.instance) + view.kinds.map(Row.kind)
    }

    /// The same row after a reload: the instance by key, the client by id.
    nonisolated static func same(_ a: Row, _ b: Row) -> Bool {
        switch (a, b) {
        case (.instance(let x), .instance(let y)): return x.key == y.key
        case (.kind(let x), .kind(let y)): return x.id == y.id
        default: return false
        }
    }

    @Published private(set) var view: WorkbenchClients?
    @Published private(set) var error: String?
    @Published private(set) var cursor = 0
    private var task: Task<Void, Never>?
    private var frames: AnyCancellable?

    init(uri: TileURI) {
        super.init(kindId: Self.kind.id, uri: uri, title: "\(ProjectHub.shared.displayName(uri.authority)) clients")
    }

    override func makeBody() -> AnyView { AnyView(ClientsView(model: self)) }

    var rows: [Row] { view.map(Self.rows) ?? [] }
    var focused: Row? { rows.indices.contains(cursor) ? rows[cursor] : nil }

    override func hostChanged(_ client: WorkbenchClient?) {
        frames = client?.events.filter { $0.type == "clients" }.sink { [weak self] _ in self?.reload(quiet: true) }
        if client != nil { reload() } else { task?.cancel(); view = nil }
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaClients.down": select(cursor + 1)
        case "lucaClients.up": select(cursor - 1)
        case "lucaClients.new": newFocused()
        case "lucaClients.create": createClass()
        case "lucaClients.open": openFocused()
        case "lucaClients.inspect": inspectFocused()
        case "lucaClients.remove": removeFocused()
        case "lucaClients.reload": reload()
        case "lucaClients.restart": restartHost()
        default: return false
        }
        return true
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        switch verb {
        case "new":
            let parts = rest.split(separator: " ", maxSplits: 1).map(String.init)
            guard let id = parts.first else { Shell.shared.flash("Usage: new <client> [options]"); return true }
            create(id, options: parts.count > 1 ? parts[1] : "")
        case "remove":
            removeFocused()
        default: return false
        }
        return true
    }

    func select(_ index: Int) {
        guard !rows.isEmpty else { cursor = 0; return }
        cursor = min(max(0, index), rows.count - 1)
    }

    func select(_ row: Row) {
        if let index = rows.firstIndex(where: { Self.same($0, row) }) { cursor = index }
    }

    /// `N`: a new client class for the project, from an OpenAPI spec or an empty one to fill in.
    func createClass() {
        PaletteController.shared.choose("create a new client in \(ProjectHub.shared.displayName(projectId))", [
            PaletteChoice(title: "From an OpenAPI spec", detail: "point at its URL and pick the calls that become methods") { [weak self] in self?.askSpec() },
            PaletteChoice(title: "Blank client", detail: "an empty class to fill in") { [weak self] in
                guard let self else { return }
                Shell.shared.scaffold(in: self.projectId, type: "client")
            },
        ])
    }

    func askSpec() {
        PaletteController.shared.ask("address of an OpenAPI spec (URL, or a file of this project)") { [weak self] text in
            guard let self else { return }
            Shell.shared.open(NewClientContent.address(project: self.projectId, url: text.trimmingCharacters(in: .whitespaces)), near: self.tileId)
        }
    }

    /// `n`: a new instance of the client in focus, or of the instance's class.
    func newFocused() {
        switch focused {
        case .kind(let kind): askCreate(kind)
        case .instance(let instance):
            if let kind = view?.kinds.first(where: { $0.id == instance.id }) { askCreate(kind) }
        case nil: Shell.shared.flash("No client in focus")
        }
    }

    func askCreate(_ kind: WorkbenchClients.Kind) {
        select(.kind(kind))
        PaletteController.shared.ask("new \(kind.id) · \(kind.optionsHint)") { [weak self] text in
            self?.create(kind.id, options: text)
        }
    }

    func create(_ id: String, options: String) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                let made = try await host.createClient(id, options: options)
                Shell.shared.flash("Made \(made.title)")
                self?.reload(quiet: true, focusKey: made.key)
                self?.open(made)
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    /// `Enter`: an instance opens its workbench; a registry row asks to make one.
    func openFocused() {
        switch focused {
        case .instance(let instance): open(instance)
        case .kind(let kind): askCreate(kind)
        case nil: Shell.shared.flash("No client in focus")
        }
    }

    func open(_ instance: WorkbenchClients.Instance) {
        Shell.shared.openOrFocus(ClientContent.address(project: projectId, key: instance.key))
    }

    func inspectFocused() {
        switch focused {
        case .instance(let instance): inspect(instance.id)
        case .kind(let kind): inspect(kind.id)
        case nil: Shell.shared.flash("No client in focus")
        }
    }

    func inspect(_ id: String) {
        Shell.shared.openOrFocus(TileURI.luca(project: projectId, tool: "helper", id: "clients/\(id)"))
    }

    func removeFocused() {
        guard case .instance(let instance) = focused else { return Shell.shared.flash("No client instance in focus") }
        remove(instance)
    }

    func remove(_ instance: WorkbenchClients.Instance) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                try await host.removeClient(instance.key)
                Shell.shared.flash("Took \(instance.title) off the list")
                self?.reload(quiet: true)
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    func reload(quiet: Bool = false, focusKey: String? = nil) {
        guard let host else { return }
        task?.cancel()
        if !quiet { stateLabel = view == nil ? "loading" : "updating" }
        let kept = focused
        task = Task { [weak self] in
            do {
                let view = try await host.clients()
                guard let self, !Task.isCancelled else { return }
                self.view = view
                self.error = nil
                let rows = Self.rows(view)
                if let focusKey, let index = rows.firstIndex(where: { if case .instance(let i) = $0 { return i.key == focusKey }; return false }) {
                    self.cursor = index
                } else if let kept, let index = rows.firstIndex(where: { Self.same($0, kept) }) {
                    self.cursor = index
                } else {
                    self.select(self.cursor)
                }
                self.stateLabel = view.text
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
        super.stop()
    }
}

struct ClientsView: View {
    @ObservedObject var model: ClientsContent

    private var p: KitPalette { Theme.palette }
    private var tint: Color { WorkbenchStyle.thingColor("clients") }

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
                        inUse(view)
                        registry(view)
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
            ThingGlyph(symbol: "network", color: tint, size: 44)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                Text("Clients").font(WorkbenchStyle.title).foregroundStyle(p.text.color)
                Text("Make a client, send it requests, and watch every call it makes. Secrets in headers and bodies show as [redacted].")
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            ClientButton(title: "Create a client", symbol: "plus", color: tint, filled: true) { model.createClass() }
                .fixedSize()
                .keyBadge("lucaClients.create")
        }
    }

    private func inUse(_ view: WorkbenchClients) -> some View {
        WorkbenchSection(title: "In use", count: view.instances.count, color: p.good.color) {
            if view.instances.isEmpty {
                Text("No client is in use. Pick one below and press n to use it, or N to create a new one.")
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textFaint.color)
                    .padding(.vertical, KitTokens.Space.s3)
            }
            ForEach(Array(view.instances.enumerated()), id: \.element.key) { index, instance in
                ClientInstanceCard(instance: instance, focused: model.cursor == index, tint: tint,
                                   onOpen: { model.open(instance) },
                                   onRemove: { model.remove(instance) })
                    .id(index)
                    .onTapGesture { model.select(.instance(instance)) }
                    .onTapGesture(count: 2) { model.open(instance) }
            }
        }
    }

    private func registry(_ view: WorkbenchClients) -> some View {
        WorkbenchSection(title: "In the registry", count: view.kinds.count, color: tint) {
            ForEach(Array(view.kinds.enumerated()), id: \.element.id) { index, kind in
                let row = view.instances.count + index
                ClientKindCard(kind: kind, focused: model.cursor == row, tint: tint,
                               onNew: { model.askCreate(kind) })
                    .id(row)
                    .onTapGesture { model.select(.kind(kind)) }
                    .onTapGesture(count: 2) { model.inspect(kind.id) }
            }
        }
    }
}

/// One action on a card: a word in a capsule of its color.
struct ClientButton: View {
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
                .padding(.horizontal, KitTokens.Space.s5)
                .padding(.vertical, KitTokens.Space.s3)
                .background(Capsule().fill(filled ? color : color.opacity(0.14)))
                .overlay(Capsule().stroke(color.opacity(filled ? 0 : 0.5)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

/// The key badge only on the card in focus: the key acts on that one.
struct ClientFocusedKey: ViewModifier {
    let action: String
    let on: Bool
    func body(content: Content) -> some View {
        if on { content.keyBadge(action) } else { content }
    }
}

private struct ClientInstanceCard: View {
    let instance: WorkbenchClients.Instance
    let focused: Bool
    let tint: Color
    let onOpen: () -> Void
    let onRemove: () -> Void

    private var p: KitPalette { Theme.palette }

    private var statusTone: Color {
        guard let status = instance.lastStatus else { return p.textFaint.color }
        return WorkbenchStyle.color(.status("\(status / 100)xx"))
    }

    var body: some View {
        WorkbenchCard(tint: tint) {
            VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
                HStack(alignment: .center, spacing: KitTokens.Space.s5) {
                    Text(instance.title)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.lg, weight: .semibold))
                        .foregroundStyle(p.text.color)
                    if instance.by == "project" { WorkbenchTag(text: "made by the project", color: p.syntax.type.color) }
                    if let status = instance.lastStatus { WorkbenchTag(text: "last \(status)", color: statusTone) }
                    Spacer(minLength: KitTokens.Space.s4)
                    ClientButton(title: "Open", symbol: "arrow.up.forward.square", color: tint, filled: focused, action: onOpen)
                        .modifier(ClientFocusedKey(action: "lucaClients.open", on: focused))
                    ClientButton(title: "Remove", symbol: "xmark", color: p.bad.color, action: onRemove)
                        .modifier(ClientFocusedKey(action: "lucaClients.remove", on: focused))
                }
                if let baseURL = instance.baseURL, baseURL != "/" {
                    Text(baseURL)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.sm))
                        .foregroundStyle(p.info.color)
                        .textSelection(.enabled)
                }
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s6) {
                    Text("\(instance.calls) calls")
                        .font(WorkbenchStyle.meta)
                        .foregroundStyle(p.textMuted.color)
                    if instance.failures > 0 {
                        Text("\(instance.failures) failed")
                            .font(WorkbenchStyle.meta)
                            .foregroundStyle(p.bad.color)
                    }
                    Text(instance.optionsText)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.textFaint.color)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).stroke(focused ? tint : .clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }
}

private struct ClientKindCard: View {
    let kind: WorkbenchClients.Kind
    let focused: Bool
    let tint: Color
    let onNew: () -> Void

    private var p: KitPalette { Theme.palette }

    var body: some View {
        WorkbenchCard {
            VStack(alignment: .leading, spacing: KitTokens.Space.s5) {
                HStack(alignment: .center, spacing: KitTokens.Space.s5) {
                    ThingGlyph(symbol: "network", color: tint, size: 36)
                    VStack(alignment: .leading, spacing: KitTokens.Space.s1) {
                        HStack(spacing: KitTokens.Space.s4) {
                            Text(kind.id)
                                .font(WorkbenchStyle.code(KitTokens.TypeScale.md, weight: .semibold))
                                .foregroundStyle(p.text.color)
                            if kind.rest { WorkbenchTag(text: "HTTP", color: p.info.color) }
                            if let origin = kind.origin { WorkbenchTag(text: origin.tag, color: WorkbenchStyle.originColor(origin.kind)) }
                            if kind.instances > 0 { WorkbenchTag(text: "\(kind.instances) in use", color: p.good.color) }
                        }
                        if !kind.summary.isEmpty {
                            docProse(kind.summary)
                                .font(WorkbenchStyle.body)
                                .foregroundStyle(p.textMuted.color)
                                .lineLimit(focused ? 4 : 2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: KitTokens.Space.s4)
                    ClientButton(title: "Use", symbol: "play.fill", color: p.good.color, filled: focused, action: onNew)
                        .modifier(ClientFocusedKey(action: "lucaClients.new", on: focused))
                }
                if focused, !kind.options.isEmpty {
                    VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                        ForEach(kind.options, id: \.name) { option in
                            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                                Text(option.name)
                                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                                    .foregroundStyle(WorkbenchStyle.keyColor)
                                    .frame(width: 190, alignment: .leading)
                                Text(option.type)
                                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                                    .foregroundStyle(WorkbenchStyle.typeNameColor(option.type))
                                    .frame(width: 90, alignment: .leading)
                                Text(option.description)
                                    .font(WorkbenchStyle.meta)
                                    .foregroundStyle(p.textMuted.color)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .padding(KitTokens.Space.s5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color.opacity(0.7)))
                }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).stroke(focused ? tint : .clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }
}
